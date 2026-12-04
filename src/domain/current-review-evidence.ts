import { canonicalDigest, type CodeState, type Ref, type RunAssessment, type RunRecord } from './execution-contract.js';
import type { BoardState } from './types.js';

const CURRENT_EVIDENCE_CATEGORIES = new Set<RunAssessment['category']>([
  'satisfied',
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
    && (!handoff || (run.before.headSha === deliveredCommit && run.after.headSha === deliveredCommit))
    && sameRef(run.policyRef, policyRef)
    && sameRef(run.planRef, planRef));
  const selectedRuns: RunRecord[] = [];
  const selectedAssessments: RunAssessment[] = [];
  for (const item of automated) {
    const itemRuns = runs
      .filter(run => run.itemId === item.id
        && run.obligationIds.length === item.obligationIds.length
        && run.obligationIds.every((id, index) => id === item.obligationIds[index]));
    const applicable = itemRuns.flatMap(run => {
      const runAssessments = [...contracts.assessments.values()].filter(assessment => assessment.runId === run.id);
      if (runAssessments.some(assessment => assessment.category === 'stale')) return [];
      const assessments = runAssessments
        .filter(assessment => assessment.authorSessionId === run.sessionId
          && (assessment.producer !== 'agent-analysis'
            || assessment.authorTaskId === run.taskId)
          && CURRENT_EVIDENCE_CATEGORIES.has(assessment.category));
      return assessments.map(assessment => ({ run, assessment }));
    });
    // More than one applicable digest is ambiguous. Runs with the same digest
    // are equivalent evidence and do not create a second current target.
    const applicableRuns = applicable.map(value => value.run);
    if (currentReviewEvidenceDigests({ runs: applicableRuns, assessments: [] }).length !== 1) return null;
    if (applicable.length === 0) return null;
    for (const selected of applicable) {
      selectedRuns.push(selected.run);
      selectedAssessments.push(selected.assessment);
    }
  }
  return { runs: selectedRuns, assessments: selectedAssessments };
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

