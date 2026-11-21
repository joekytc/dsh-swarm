import type { Ref, RunAssessment, RunRecord } from './execution-contract.js';
import type { BoardState } from './types.js';

const CURRENT_EVIDENCE_CATEGORIES = new Set<RunAssessment['category']>([
  'satisfied',
]);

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
    const applicable = itemRuns.flatMap(run => {
      const assessments = [...contracts.assessments.values()]
        .filter(assessment => assessment.runId === run.id
          && assessment.authorSessionId === run.sessionId
          && (assessment.producer !== 'agent-analysis'
            || assessment.authorTaskId === run.taskId)
          && CURRENT_EVIDENCE_CATEGORIES.has(assessment.category));
      return assessments.map(assessment => ({ run, assessment }));
    });
    // More than one applicable digest is ambiguous. Runs with the same digest
    // are equivalent evidence and do not create a second current target.
    const applicableDigests = new Set(applicable.map(value => value.run.after.inputDigest));
    if (applicableDigests.size > 1) return null;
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
  return selected
    ? [...new Set(selected.runs.map(run => run.after.inputDigest))]
    : [];
}

