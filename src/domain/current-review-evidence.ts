import { canonicalDigest, certifiesAssessmentCategory, type CodeState, type Ref, type RunAssessment, type RunRecord } from './execution-contract.js';
import type { BoardState } from './types.js';

const CURRENT_EVIDENCE_CATEGORIES = new Set<RunAssessment['category']>([
  'satisfied',
  'command-completed',
]);

export function normalizedReviewCodeDigest(code: CodeState): string {
  const inputs = [...code.inputs].sort((left, right) => {
    const leftKey = canonicalDigest(left);
    const rightKey = canonicalDigest(right);
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  return canonicalDigest({
    repo: code.repo, worktreeDir: code.worktreeDir, branch: code.branch,
    inputs, inputCoverage: code.inputCoverage,
  });
}

/** The latest persisted run in event order is a recorded fact, not a live filesystem proof. */
export function latestRecordedCodeDigest(state: BoardState, taskId: string): string | null {
  const event = state.events.findLast(value => value.taskId === taskId
    && (value.kind === 'contract/run-recorded' || value.kind === 'contract/run-reconciled'));
  const run = event?.payload['run'];
  if (!run || typeof run !== 'object' || Array.isArray(run)) return null;
  const id = (run as { id?: unknown }).id;
  if (typeof id !== 'string') return null;
  const recorded = state.contracts?.runs.get(id);
  return recorded?.taskId === taskId ? recorded.after.inputDigest : null;
}

function sameRef(left: Ref, right: Ref): boolean {
  return left.id === right.id
    && left.revision === right.revision
    && left.digest === right.digest;
}

/**
 * Selects the latest applicable assessment for each active automated item.
 * Historical failures remain durable, but only current execution evidence may
 * define the delivery target.
 */
export function selectCurrentReviewEvidence(
  state: BoardState,
  chainId: string,
  taskId: string,
  policyRef: Ref,
  planRef: Ref,
): { runs: readonly RunRecord[]; assessments: readonly RunAssessment[] } | null {
  const contracts = state.contracts;
  const plan = contracts?.plans.get(`${planRef.id}:${planRef.revision}`);
  if (!contracts || !plan) return null;
  const handoff = state.handoffs?.get(taskId);
  const deliveredCommit = handoff?.metadata?.['commit_hash'];
  if (handoff && (typeof deliveredCommit !== 'string'
    || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(deliveredCommit))) return null;
  const automated = plan.body.items.filter(item => item.method === 'automated');
  if (automated.length === 0) return null;

  const runs = [...contracts.runs.values()].filter(run =>
    run.chainId === chainId
    && run.taskId === taskId
    && run.origin === 'd-gate'
    && sameRef(run.policyRef, policyRef)
    && sameRef(run.planRef, planRef));
  const selectedRuns: RunRecord[] = [];
  const selectedAssessments: RunAssessment[] = [];
  for (const item of automated) {
    const itemRuns = runs
      .filter(run => run.itemId === item.id
        && run.obligationIds.length === item.obligationIds.length
        && run.obligationIds.every((id, index) => id === item.obligationIds[index]));
    const latest = itemRuns.at(-1);
    if (!latest) return null;
    if (handoff && (latest.before.headSha !== deliveredCommit || latest.after.headSha !== deliveredCommit)) return null;
    const assessments = [...contracts.assessments.values()].filter(assessment => assessment.runId === latest.id
      && assessment.authorSessionId === latest.sessionId
      && (assessment.producer !== 'agent-analysis' || assessment.authorTaskId === latest.taskId));
    const assessment = assessments.at(-1);
    if (!assessment || !CURRENT_EVIDENCE_CATEGORIES.has(assessment.category)
      || !certifiesAssessmentCategory(item.verificationType, assessment.category)) return null;
    selectedRuns.push(latest);
    selectedAssessments.push(assessment);
  }
  return { runs: selectedRuns, assessments: selectedAssessments };
}

/** Resolve the delivered commit while keeping every run's input evidence independent. */
export function currentReviewDeliveryCommit(
  state: BoardState, chainId: string, taskId: string, policyRef: Ref, planRef: Ref,
): string | null {
  const task = state.tasks.get(taskId);
  const active = state.contracts?.active.get(chainId);
  if (!task || task.chainId !== chainId || task.assignee !== 'd' || task.mode !== 'execute'
    || task.status !== 'done' || !active?.planRef || !sameRef(active.policyRef, policyRef)
    || !sameRef(active.planRef, planRef)) return null;
  const handoff = state.handoffs.get(taskId);
  const commit = handoff?.metadata?.['commit_hash'];
  if (typeof commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit)) return null;
  const policy = state.contracts?.policies.get(`${policyRef.id}:${policyRef.revision}`);
  if (!policy || !sameRef(policy.ref, policyRef)) return null;
  const worktree = handoff?.metadata?.['worktree_dir'];
  const branch = handoff?.metadata?.['branch'];
  if (typeof worktree !== 'string' || !worktree || typeof branch !== 'string' || !branch) return null;
  const plan = state.contracts?.plans.get(`${planRef.id}:${planRef.revision}`);
  if (!plan || !sameRef(plan.ref, planRef)) return null;
  if (plan.body.items.length > 0 && plan.body.items.every(item => item.method === 'docs-only')) {
    const records = [...state.contracts!.docsVerifications.values()];
    return plan.body.items.every(item => records.some(record => record.chainId === chainId
      && record.taskId === taskId && record.sessionId === task.sessionId && record.itemId === item.id
      && record.category === 'satisfied' && record.commitHash === commit
      && sameRef(record.policyRef, policyRef) && sameRef(record.planRef, planRef))) ? commit : null;
  }
  const selected = selectCurrentReviewEvidence(state, chainId, taskId, policyRef, planRef);
  if (!selected || selected.runs.length === 0) return null;
  const first = selected.runs[0]!.before;
  for (const run of selected.runs) {
    for (const code of [run.before, run.after]) {
      const digest = canonicalDigest({ repo: code.repo, worktreeDir: code.worktreeDir,
        branch: code.branch, inputs: code.inputs, inputCoverage: code.inputCoverage });
      if (code.headSha !== commit || code.inputCoverage !== 'complete' || code.inputs.length === 0
        || code.inputs.some(input => !input.complete) || digest !== code.inputDigest
        || canonicalDigest(code.repo) !== canonicalDigest(policy.body.repo)
        || code.worktreeDir !== first.worktreeDir || code.branch !== first.branch
        || code.worktreeDir !== worktree || code.branch !== branch) return null;
    }
    if (run.before.inputDigest !== run.after.inputDigest
      || canonicalDigest(run.before.inputs) !== canonicalDigest(run.after.inputs)) return null;
  }
  return commit;
}

export function currentReviewEvidenceDigests(
  selected: ReturnType<typeof selectCurrentReviewEvidence>,
): readonly string[] {
  if (!selected) return [];
  const recorded = [...new Set(selected.runs.map(run => run.after.inputDigest))];
  const commits = new Set(selected.runs.flatMap(run => [run.before.headSha, run.after.headSha]));
  if (commits.size !== 1 || [...commits].some(commit =>
    typeof commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit))) {
    return recorded.length > 1 ? recorded : [];
  }
  if (recorded.length <= 1) return recorded;
  return [...new Set(selected.runs.map(run => normalizedReviewCodeDigest(run.after)))];
}

