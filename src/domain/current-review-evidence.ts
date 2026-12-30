import { canonicalDigest, certifiesAssessmentCategory, type CodeState, type Ref, type RunAssessment, type RunRecord } from './execution-contract.js';
import { approvedRepoBindings } from './contract-policy.js';
import type { BoardState, Task } from './types.js';
import type { ContractIndex } from './execution-contract.js';

export type ReviewDeliveryTarget = Readonly<{ commit: string; worktree: string; branch: string }>;

export function reviewOutputRestricted(item: { verificationType?: 'test' | 'command' } | undefined): boolean {
  return item?.verificationType === 'test';
}

function reviewDeliveryRecord(
  metadata: Record<string, unknown> | undefined,
  repoIndex: number,
): Record<string, unknown> | undefined {
  if (repoIndex === 0) return metadata;
  const entries = metadata?.['additional_deliveries'];
  const value = Array.isArray(entries) ? entries[repoIndex - 1] : undefined;
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
}

export function reviewDeliveryCommit(
  metadata: Record<string, unknown> | undefined,
  repoIndex: number,
): string | null {
  const commit = reviewDeliveryRecord(metadata, repoIndex)?.['commit_hash'];
  return typeof commit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit) ? commit : null;
}

/** Resolve one repository's complete delivered checkout from the canonical D handoff. */
export function reviewDeliveryTarget(
  metadata: Record<string, unknown> | undefined,
  repoIndex: number,
): ReviewDeliveryTarget | null {
  const value = reviewDeliveryRecord(metadata, repoIndex);
  const commit = reviewDeliveryCommit(metadata, repoIndex);
  const worktree = value?.['worktree_dir'];
  const branch = value?.['branch'];
  return commit && typeof worktree === 'string' && worktree.length > 0
    && typeof branch === 'string' && branch.length > 0
    ? { commit, worktree, branch } : null;
}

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

/** Proven executions only. Never grant current GREEN credit or infer edit order from RED. */
export function redExecutionHistory(index: ContractIndex, chainId: string, taskId: string, policy: Ref, plan: Ref) {
  const facts = [];
  for (const assessment of index.assessments.values()) {
    if (assessment.category !== 'expected-red' || assessment.producer !== 'system-adapter') continue;
    const run = index.runs.get(assessment.runId);
    if (!run || run.origin !== 'red-capture' || run.chainId !== chainId || run.taskId !== taskId
      || run.sessionId !== assessment.authorSessionId) continue;
    facts.push({ runId: run.id, itemId: run.itemId, plan: run.planRef, policy: run.policyRef,
      sameContract: sameRef(run.planRef, plan) && sameRef(run.policyRef, policy) });
  }
  return facts;
}

export function redExecutionSummary(rows: ReturnType<typeof redExecutionHistory>): string {
  if (!rows.length) return '';
  const lines = rows.map(row => row.itemId + '@plan' + row.plan.revision + ' ' + row.runId
    + (row.sameContract ? '（同版本）' : '（历史版本，仅追溯）'));
  return '已留存 expected-red：' + lines.join('、') + '。仅证明执行，不能证明早于实现或抵扣当前验证。';
}

export function latestGreenEvidence(
  contracts: ContractIndex, task: Task, policyRef: Ref, planRef: Ref,
) {
  const latest = new Map<string, { run: RunRecord; assessment?: RunAssessment; stale: boolean }>();
  const policyDigest = canonicalDigest(policyRef);
  const planDigest = canonicalDigest(planRef);
  for (const run of contracts.runs.values()) {
    if (run.chainId === task.chainId && run.taskId === task.id && run.origin === 'd-gate'
      && canonicalDigest(run.policyRef) === policyDigest && canonicalDigest(run.planRef) === planDigest) {
      latest.set(run.itemId, { run, stale: false });
    }
  }
  for (const assessment of contracts.assessments.values()) {
    const run = contracts.runs.get(assessment.runId);
    const evidence = run && latest.get(run.itemId);
    if (!evidence || evidence.run.id !== assessment.runId) continue;
    evidence.stale ||= assessment.category === 'stale';
    evidence.assessment = assessment;
  }
  return latest;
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
  const metadata = handoff?.metadata as Record<string, unknown> | undefined;
  if (handoff && !reviewDeliveryCommit(metadata, 0)) return null;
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
    const deliveryCommit = handoff ? reviewDeliveryCommit(metadata, item.repoIndex ?? 0) : null;
    if (handoff && (!deliveryCommit || latest.before.headSha !== deliveryCommit || latest.after.headSha !== deliveryCommit)) return null;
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
  const metadata = handoff?.metadata as Record<string, unknown> | undefined;
  const primary = reviewDeliveryTarget(metadata, 0);
  if (!primary) return null;
  const policy = state.contracts?.policies.get(`${policyRef.id}:${policyRef.revision}`);
  if (!policy || !sameRef(policy.ref, policyRef)) return null;
  const plan = state.contracts?.plans.get(`${planRef.id}:${planRef.revision}`);
  if (!plan || !sameRef(plan.ref, planRef)) return null;
  const bindings = approvedRepoBindings(policy.body);
  if (plan.body.items.length > 0 && plan.body.items.every(item => item.method === 'docs-only')) {
    const records = [...state.contracts!.docsVerifications.values()];
    return plan.body.items.every(item => {
      const delivery = reviewDeliveryTarget(metadata, item.repoIndex ?? 0);
      return delivery && records.some(record => record.chainId === chainId
        && record.taskId === taskId && record.sessionId === task.sessionId && record.itemId === item.id
        && record.category === 'satisfied' && record.commitHash === delivery.commit
        && sameRef(record.policyRef, policyRef) && sameRef(record.planRef, planRef));
    }) ? primary.commit : null;
  }
  const selected = selectCurrentReviewEvidence(state, chainId, taskId, policyRef, planRef);
  if (!selected || selected.runs.length === 0) return null;
  for (const run of selected.runs) {
    const item = plan.body.items.find(value => value.id === run.itemId);
    const repoIndex = item?.repoIndex ?? 0;
    const expectedRepo = bindings[repoIndex];
    const delivery = reviewDeliveryTarget(metadata, repoIndex);
    if (!item || !expectedRepo || !delivery) return null;
    for (const code of [run.before, run.after]) {
      const digest = canonicalDigest({ repo: code.repo, worktreeDir: code.worktreeDir,
        branch: code.branch, inputs: code.inputs, inputCoverage: code.inputCoverage });
      if (code.headSha !== delivery.commit || code.inputCoverage !== 'complete' || code.inputs.length === 0
        || code.inputs.some(input => !input.complete) || digest !== code.inputDigest
        || canonicalDigest(code.repo) !== canonicalDigest(expectedRepo)
        || code.worktreeDir !== delivery.worktree || code.branch !== delivery.branch) return null;
    }
    if (run.before.inputDigest !== run.after.inputDigest
      || canonicalDigest(run.before.inputs) !== canonicalDigest(run.after.inputs)) return null;
  }
  return primary.commit;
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

