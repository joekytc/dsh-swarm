import type {
  ArtifactRef,
  ContractArtifactStore,
  ContractReviewRecord,
  ContractReviewResult,
  OperationResult,
  RunRecord,
} from './execution-contract.js';
import { canonicalDigest, certifiesAssessmentCategory, isPlanReviewResult } from './execution-contract.js';
import { validateReviewReferences, type ReviewReferenceIndex } from './delivery-contract.js';
import { validateReviewEvidence } from './review-evidence.js';
import type { BoardState, Handoff, Task } from './types.js';
import type { RoleDeliveryContext } from './role-contract.js';
import { validateContractReview } from './review-result-validation.js';
import {
  currentReviewDeliveryCommit,
  normalizedReviewCodeDigest,
  reviewDeliveryCommit,
  selectCurrentReviewEvidence,
} from './current-review-evidence.js';
import { codeStateInputDigest } from '../services/contract-execution.js';

export interface ReviewCompletionInput {
  task: Task;
  state: BoardState;
  handoff: Handoff;
  artifacts: ContractArtifactStore | null;
  resolveContext(task: Task, state: BoardState): RoleDeliveryContext | null;
  resolveTarget(state: BoardState, task: Task): unknown;
}

export interface PreparedReviewCompletion {
  review: ContractReviewResult;
  result: ArtifactRef;
  record: ContractReviewRecord;
}

function fail<T = never>(
  kind: Extract<OperationResult<T>, { ok: false }>['kind'],
  code: string,
  paths: readonly string[],
  nextAction: string,
): OperationResult<T> {
  return { ok: false, kind, code, paths, evidenceRefs: [], nextAction };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function reviewReasonKind(review: ContractReviewResult): ContractReviewRecord['reasonKind'] {
  if (isPlanReviewResult(review)) {
    return review.verdict === 'pass' ? 'accepted'
      : review.verdict === 'fail' ? 'plan-failure' : 'evidence-supplement';
  }
  if (review.acceptance === 'accepted' || review.acceptance === 'accepted-with-approved-gaps') {
    return 'accepted';
  }
  if (review.acceptance === 'rejected') return 'implementation-failure';
  if (review.acceptance === 'method-revision-required') return 'method-revision';
  return 'evidence-supplement';
}

/** A referenced DT recheck remains evidence only while its output is readable and intact. */
export async function verifyReferencedRecheckOutputs(
  state: BoardState, reviewTaskId: string, evidenceRefs: readonly string[], artifacts: ContractArtifactStore | null,
): Promise<boolean> {
  const referencedAssessments = new Set([...(state.contracts?.assessments.values() ?? [])]
    .filter(assessment => evidenceRefs.includes(assessment.id)).map(assessment => assessment.runId));
  const runs = [...(state.contracts?.runs.values() ?? [])].filter(run => run.origin === 'dt-recheck'
    && run.taskId === reviewTaskId && (referencedAssessments.has(run.id)
      || evidenceRefs.some(ref => ref === run.id || ref === `run:${run.id}`
        || ref === `${run.id}:stdout` || ref === `${run.id}:stderr`)));
  if (runs.length === 0) return true;
  if (!artifacts?.verifyOutput) return false;
  try {
    for (const run of runs) {
      if (!await artifacts.verifyOutput(run.id, 'stdout', run.stdout)
        || !await artifacts.verifyOutput(run.id, 'stderr', run.stderr)) return false;
    }
    return true;
  } catch { return false; }
}

export function availableReviewReferences(
  state: BoardState,
  task: Task,
  context: RoleDeliveryContext,
  verdict: unknown,
): OperationResult<{
  evidenceRefs: readonly string[];
  approvedGapIds: readonly string[];
  requirementRefs: readonly string[];
}> {
  const contracts = state.contracts;
  const active = contracts?.active.get(task.chainId);
  if (!contracts?.reviews || !context.currentTarget) {
    return fail('needs-evidence', 'current-review-references-unavailable', ['evidenceRefs'],
      'Restore the current policy, plan, and review target before completing the review');
  }
  const target = context.currentTarget;
  if (task.assignee === 'dt' && !active?.planRef) {
    return fail('needs-evidence', 'current-review-references-unavailable', ['evidenceRefs'],
      'Restore the active plan and recorded run evidence before completing the review');
  }
  const plan = contracts.plans.get(`${target.planRef.id}:${target.planRef.revision}`);
  const policy = contracts.policies.get(`${target.policyRef.id}:${target.policyRef.revision}`);
  if (!plan || !policy) {
    return fail('needs-evidence', 'current-review-references-unavailable', ['evidenceRefs'],
      'Restore the active policy and adopted plan before completing the review');
  }
  if (task.assignee === 'pt') {
    const proposal = contracts.planProposals.get(`${target.planRef.id}:${target.planRef.revision}`);
    const evidenceRefs = new Set<string>();
    if (Array.isArray(policy.sourceRefs)) {
      for (const ref of policy.sourceRefs) evidenceRefs.add(`source:${ref}`);
    }
    if (Array.isArray(plan.sourceRefs)) {
      for (const ref of plan.sourceRefs) evidenceRefs.add(`source:${ref}`);
    }
    if (Array.isArray(proposal?.plan.sourceRefs)) {
      for (const ref of proposal.plan.sourceRefs) evidenceRefs.add(`source:${ref}`);
    }
    for (const artifact of plan.body.artifactRefs) {
      evidenceRefs.add(`artifact:${artifact.sha256}`);
    }
    for (const artifact of proposal?.plan.body.artifactRefs ?? []) {
      evidenceRefs.add(`artifact:${artifact.sha256}`);
    }
    for (const ref of plan.sourceRefs) evidenceRefs.add(ref);
    for (const ref of proposal?.plan.sourceRefs ?? []) evidenceRefs.add(ref);
    return {
      ok: true,
      value: {
        evidenceRefs: [...evidenceRefs],
        approvedGapIds: policy.body.gaps.map(gap => gap.id),
        requirementRefs: [...new Set(plan.body.items.flatMap(item => item.targetIds))],
      },
    };
  }
  const selected = selectCurrentReviewEvidence(
    state,
    task.chainId,
    target.taskId,
    target.policyRef,
    target.planRef,
  );
  const docsOnly = !!plan.body.items.length && plan.body.items.every(item => item.method === 'docs-only');
  if (docsOnly && typeof target.codeDigest === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(target.codeDigest)) {
    const metadata = state.handoffs.get(target.taskId)?.metadata;
    if (currentReviewDeliveryCommit(state, task.chainId, target.taskId, target.policyRef, target.planRef) !== target.codeDigest) {
      return fail('needs-evidence', 'current-review-evidence-unavailable', ['evidenceRefs'],
        'Restore the recorded docs-only commit digest before completing the review');
    }
    const evidenceRefs = new Set<string>();
    const commits = new Map(plan.body.items.map(item => [item.id, reviewDeliveryCommit(metadata, item.repoIndex ?? 0)]));
    for (const value of state.events) {
      if (value.chainId !== task.chainId || value.kind !== 'contract/docs-verified') continue;
      const verification = value.payload['verification'];
      if (!isRecord(verification) || verification['taskId'] !== target.taskId || verification['category'] !== 'satisfied') continue;
      const itemId = verification['itemId'];
      if (typeof itemId === 'string' && commits.has(itemId) && verification['commitHash'] === commits.get(itemId)) {
        evidenceRefs.add('docs-verification:' + itemId);
      }
    }
    if (evidenceRefs.size !== commits.size) {
      return fail('needs-evidence', 'current-review-evidence-unavailable', ['evidenceRefs'],
        'Restore the current docs verification evidence before completing the review');
    }
    return {
      ok: true,
      value: {
        evidenceRefs: [...evidenceRefs],
        approvedGapIds: policy.body.gaps.map(gap => gap.id),
        requirementRefs: [...new Set(plan.body.items.flatMap(item => item.targetIds))],
      },
    };
  }
  if (!selected || typeof target.codeDigest !== 'string'
    || currentReviewDeliveryCommit(state, task.chainId, target.taskId, target.policyRef, target.planRef) !== target.codeDigest) {
    return fail('needs-evidence', 'current-review-evidence-unavailable', ['evidenceRefs'],
      'Restore the current recorded run evidence before completing the review');
  }
  const evidenceRefs = new Set<string>();
  for (const run of selected.runs) {
    evidenceRefs.add(`run:${run.id}`);
  }
  for (const assessment of selected.assessments) {
    evidenceRefs.add(assessment.id);
  }
  if (verdict !== 'fail') {
    const latestRechecks = new Map<string, RunRecord>();
    for (const run of contracts.runs.values()) {
      const item = plan.body.items.find(value => value.id === run.itemId && value.method === 'automated');
      const deliveryCommit = item ? reviewDeliveryCommit(state.handoffs.get(target.taskId)?.metadata as Record<string, unknown> | undefined,
        item.repoIndex ?? 0) : null;
      if (run.origin === 'dt-recheck' && run.taskId === task.id && run.sessionId === task.sessionId
        && run.chainId === task.chainId && canonicalDigest(run.policyRef) === canonicalDigest(target.policyRef)
        && canonicalDigest(run.planRef) === canonicalDigest(target.planRef) && item && deliveryCommit
        && canonicalDigest(run.obligationIds) === canonicalDigest(item.obligationIds)
        && run.before.headSha === deliveryCommit && run.after.headSha === deliveryCommit
        && selected.runs.some(baseline => baseline.itemId === run.itemId
          && canonicalDigest(run.after.repo) === canonicalDigest(baseline.after.repo)
          && run.after.worktreeDir === baseline.after.worktreeDir && run.after.branch === baseline.after.branch)
        && validateCurrentReviewCodeState(run, normalizedReviewCodeDigest(run.after)).length === 0) {
        latestRechecks.set(run.itemId, run);
      }
    }
    if ([...latestRechecks.values()].some(run => {
      const assessments = [...contracts.assessments.values()].filter(assessment =>
        assessment.runId === run.id && assessment.producer === 'system-adapter'
        && assessment.authorSessionId === run.sessionId);
      const verificationType = plan.body.items.find(value => value.id === run.itemId)?.verificationType;
      return !assessments.some(assessment => certifiesAssessmentCategory(verificationType, assessment.category))
        || assessments.some(assessment => assessment.category === 'true-test-failure' || assessment.category === 'stale');
    })) {
      return fail('needs-evidence', 'current-review-recheck-failed', ['evidenceRefs'],
        'Resolve the current DT recheck failure before accepting this delivery');
    }
  }
  for (const run of contracts.runs.values()) {
    const item = plan.body.items.find(value => value.id === run.itemId);
    const baselines = selected.runs.filter(value => value.itemId === run.itemId);
    const deliveryCommit = item ? reviewDeliveryCommit(state.handoffs.get(target.taskId)?.metadata as Record<string, unknown> | undefined,
      item.repoIndex ?? 0) : null;
    if (run.origin !== 'dt-recheck' || run.taskId !== task.id || run.sessionId !== task.sessionId
      || run.chainId !== task.chainId || canonicalDigest(run.policyRef) !== canonicalDigest(target.policyRef)
      || canonicalDigest(run.planRef) !== canonicalDigest(target.planRef)
      || !item || item.method !== 'automated'
      || canonicalDigest(run.obligationIds) !== canonicalDigest(item.obligationIds)
      || !deliveryCommit || run.before.headSha !== deliveryCommit
      || run.after.headSha !== deliveryCommit
      || !baselines.some(baseline => validateCurrentReviewCodeState(run, normalizedReviewCodeDigest(baseline.after)).length === 0)) continue;
    const assessments = [...contracts.assessments.values()].filter(value =>
      value.runId === run.id && value.authorSessionId === run.sessionId && value.producer === 'system-adapter');
    if (assessments.some(value => value.category === 'stale'
      || (verdict !== 'fail' && value.category === 'true-test-failure'))) continue;
    const allowed = assessments.filter(value => certifiesAssessmentCategory(item.verificationType, value.category)
      || (verdict === 'fail' && value.category === 'true-test-failure'));
    if (allowed.length === 0) continue;
    evidenceRefs.add(run.id);
    evidenceRefs.add(`run:${run.id}`);
    for (const assessment of allowed) {
      evidenceRefs.add(assessment.id);
      for (const evidence of assessment.evidenceRefs) {
        const expected = evidence.id === `${run.id}:stdout` ? run.stdout
          : evidence.id === `${run.id}:stderr` ? run.stderr : null;
        if (expected?.complete && canonicalDigest(evidence.artifact) === canonicalDigest(expected)) {
          evidenceRefs.add(evidence.id);
        }
      }
    }
  }
  return {
    ok: true,
    value: {
      evidenceRefs: [...evidenceRefs],
      approvedGapIds: policy.body.gaps.map(gap => gap.id),
      requirementRefs: [...new Set(plan.body.items.flatMap(item => item.targetIds))],
    },
  };
}

/**
 * The one judgment for "is this review reference inside the current evidence index?".
 *
 * Both the read-only dryRun preflight and the formal completion path resolve
 * their references through this function, so a dryRun that passes cannot be
 * refused later for a reference outside the index (2026-12-15 plan 3.2). The
 * membership rule itself lives in validateReviewReferences; no caller may
 * re-implement it.
 */
export function validateReviewReferenceIndex(
  review: { evidenceRefs: unknown; gaps: unknown; issues: unknown },
  available: ReviewReferenceIndex,
): OperationResult<ReviewReferenceIndex> {
  const errors = validateReviewReferences(review, available);
  if (errors.length > 0) {
    return fail('correctable', 'invalid-review-references', errors,
      'Reference only current recorded runs, approved gaps, and planned requirements');
  }
  return { ok: true, value: available };
}

function reviewCommands(state: BoardState, planRef: { id: string; revision: number }, runs: readonly RunRecord[],
  verdict: unknown, refs: unknown): OperationResult<RunRecord[]> {
  const plan = state.contracts?.plans.get(planRef.id + ':' + planRef.revision);
  const commands = runs.filter(run => plan?.body.items.find(item => item.id === run.itemId)?.verificationType === 'command');
  const missing = commands.map(run => 'run:' + run.id).filter(ref => !Array.isArray(refs) || !refs.includes(ref));
  if (verdict === 'pass' && missing.length) {
    return fail('needs-evidence', 'command-review-evidence-missing', ['evidenceRefs'],
      'Review the output, scope and expected assertions before citing each missing command run: ' + missing.join(', '));
  }
  return { ok: true, value: commands };
}

/**
 * The read-only review reference check: resolve the current evidence index for
 * this review and decide whether every submitted reference is inside it.
 *
 * It performs no write: no event, no task state change, no artifact. The
 * formal completion path uses the same judgment (see
 * prepareContractReviewCompletion), so both paths agree on what
 * "available" means.
 */
export function checkReviewReferenceIndex(input: {
  task: Task;
  state: BoardState;
  handoff: Handoff;
  context: RoleDeliveryContext | null;
}): OperationResult<ReviewReferenceIndex> {
  const { task, state, handoff, context } = input;
  if (!context) {
    return fail('needs-evidence', 'current-review-context-unavailable', ['target'],
      'Restore the trusted active policy, adopted plan, completed D and current run binding');
  }
  const raw = handoff.metadata?.['review_evidence'];
  if (!isRecord(raw)) {
    return fail('correctable', 'invalid-review-result', ['review_evidence'],
      'Provide the canonical ReviewResult under review_evidence');
  }
  const available = availableReviewReferences(state, task, context, raw['verdict']);
  if (!available.ok) return available;
  const target = context.currentTarget;
  if (task.assignee === 'dt' && target && raw['verdict'] === 'pass') {
    const selected = selectCurrentReviewEvidence(state, task.chainId, target.taskId, target.policyRef, target.planRef);
    const commands = reviewCommands(state, target.planRef, selected?.runs ?? [], raw['verdict'], raw['evidenceRefs']);
    if (!commands.ok) return commands;
  }
  return validateReviewReferenceIndex(
    { evidenceRefs: raw['evidenceRefs'], gaps: raw['gaps'], issues: raw['issues'] },
    available.value,
  );
}

export function validateCurrentReviewCodeState(
  run: RunRecord,
  expectedDigest: string,
): string[] {
  const errors: string[] = [];
  for (const [name, code] of [['before', run.before], ['after', run.after]] as const) {
    if (code.inputCoverage !== 'complete'
      || code.inputs.length === 0
      || code.inputs.some(input => !input.complete)) {
      errors.push(`run.${name}.inputs`);
    }
    if (code.inputDigest !== codeStateInputDigest(code)) {
      errors.push(`run.${name}.inputDigest`);
    }
  }
  if (run.before.inputDigest !== run.after.inputDigest
    || canonicalDigest(run.before.inputs) !== canonicalDigest(run.after.inputs)) {
    errors.push('run.inputBinding');
  }
  if (typeof run.before.headSha !== 'string'
    || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(run.before.headSha)
    || run.before.headSha !== run.after.headSha) {
    errors.push('run.commitBinding');
  }
  if (run.after.inputDigest !== expectedDigest && normalizedReviewCodeDigest(run.after) !== expectedDigest) {
    errors.push('target.codeDigest');
  }
  return errors;
}

/**
 * Validates one DT completion against persisted contract facts and stores its immutable result.
 * Artifact persistence occurs before event admission; this function never emits events itself.
 */
export async function prepareContractReviewCompletion(
  input: ReviewCompletionInput,
): Promise<OperationResult<PreparedReviewCompletion>> {
  const { task, state, handoff, artifacts } = input;
  if ((task.assignee !== 'pt' || task.mode !== 'review-plan')
    && (task.assignee !== 'dt' || task.mode !== 'review-impl')) {
    return fail('correctable', 'review-task-required', ['task'],
      'Use the contract review completion path only from a PT or DT review task');
  }
  if (state.chains.get(task.chainId)?.executionContractVersion !== 2) {
    return fail('correctable', 'contract-v2-required', ['executionContractVersion'],
      'Use the legacy review path for a v1 chain');
  }
  const target = input.resolveTarget(state, task);
  if (!isRecord(target) || !Object.hasOwn(target, 'target')) {
    const isPt = task.assignee === 'pt';
    return fail(
      'needs-evidence',
      'current-review-target-unavailable',
      isRecord(target) && Array.isArray(target['paths'])
        ? target['paths'].filter((path): path is string => typeof path === 'string')
        : ['target'],
      isPt
        ? 'Resolve the current P plan proposal for this chain: a completed P task with exactly one matching plan proposal and trusted policy reference'
        : 'Resolve exactly one completed same-chain D with one current code digest',
    );
  }
  const context = input.resolveContext(task, state);
  if (!context) {
    return fail('needs-evidence', 'current-review-context-unavailable', ['target'],
      'Restore the trusted active policy, adopted plan, completed D and current run binding');
  }
  const validation = validateReviewEvidence(task.assignee, handoff, { context });
  if (validation.length > 0) {
    return fail('correctable', 'invalid-review-result', validation,
      'Correct review_evidence to match the canonical v2 ReviewResult and current target');
  }
  const raw = handoff.metadata?.['review_evidence'];
  if (!isRecord(raw)) {
    return fail('correctable', 'invalid-review-result', ['review_evidence'],
      'Provide the canonical ReviewResult under review_evidence');
  }
  const review = raw as unknown as ContractReviewResult;
  if (canonicalDigest(review.target) !== canonicalDigest(target['target'])) {
    return fail('correctable', 'review-target-stale', ['target'],
      'review_evidence.target does not match the current delivery binding');
  }
  const canonical = validateContractReview(review, target['target'] as never);
  if (!canonical.ok) {
    return fail('correctable', 'invalid-review-result', canonical.paths,
      'Correct review_evidence to match the canonical v2 ReviewResult and current target');
  }
  const references = availableReviewReferences(state, task, context, review.verdict);
  if (!references.ok) return references;
  if (review.target.kind === 'delivery') {
    const selectedForCodeState = selectCurrentReviewEvidence(
      state,
      task.chainId,
      review.target.taskId,
      review.target.policyRef,
      review.target.planRef,
    );
    const targetPlan = state.contracts?.plans.get(`${review.target.planRef.id}:${review.target.planRef.revision}`);
    const docsOnlyTarget = !!targetPlan?.body.items.length
      && targetPlan.body.items.every(item => item.method === 'docs-only');
    const commands = reviewCommands(state, review.target.planRef, selectedForCodeState?.runs ?? [], review.verdict, review.evidenceRefs);
    if (!commands.ok) return commands;
    const commandRuns = commands.value;
    if (commandRuns.length > 0) {
      if (!artifacts?.verifyOutput) {
        return fail('needs-evidence', 'command-output-unavailable', ['evidenceRefs'], 'Restore the bound command output reader before completing DT');
      }
      try {
        for (const run of commandRuns) {
          if (!await artifacts.verifyOutput(run.id, 'stdout', run.stdout)
            || !await artifacts.verifyOutput(run.id, 'stderr', run.stderr)) {
            return fail('needs-evidence', 'command-output-unavailable', ['evidenceRefs'], 'Restore the exact bound command output before completing DT');
          }
        }
      } catch {
        return fail('needs-evidence', 'command-output-unavailable', ['evidenceRefs'], 'Restore the exact bound command output before completing DT');
      }
    }
    for (const run of docsOnlyTarget ? [] : selectedForCodeState?.runs ?? []) {
      const errors = validateCurrentReviewCodeState(run, normalizedReviewCodeDigest(run.after));
      if (errors.length > 0) {
        return fail('correctable', 'current-review-evidence-invalid', errors,
          'Restore the exact current CodeState and run binding before completing DT');
      }
    }
  }
  // The same judgment the read-only dryRun preflight uses: one source for
  // "is this reference inside the current evidence index?".
  const referenceCheck = validateReviewReferenceIndex({
    evidenceRefs: review.evidenceRefs,
    gaps: review.gaps,
    issues: review.issues,
  }, references.value);
  if (!referenceCheck.ok) return referenceCheck;

  if (review.target.kind === 'delivery'
    && !await verifyReferencedRecheckOutputs(state, task.id, review.evidenceRefs, artifacts)) {
    return fail('needs-evidence', 'review-run-output-unavailable', ['evidenceRefs'],
      'Restore the referenced DT recheck output before completing the review');
  }

  if (!artifacts) {
    return fail('technical-fault', 'review-artifact-store-unavailable', ['artifacts'],
      'Inject a reviewed contract artifact store before completing review');
  }
  const result = await artifacts.putJson(review);
  if (!result.complete || result.mediaType !== 'application/json'
    || !/^[a-f0-9]{64}$/.test(result.sha256)) {
    return fail('technical-fault', 'review-artifact-invalid', ['result'],
      'Restore a content-addressed review artifact store before completing DT');
  }
  const stored = await artifacts.readJson(result);
  if (canonicalDigest(stored) !== result.sha256
    || canonicalDigest(stored) !== canonicalDigest(review)) {
    return fail('technical-fault', 'review-artifact-integrity-failed', ['result'],
      'Re-store the exact canonical ReviewResult before completing DT');
  }
  const record: ContractReviewRecord = {
    reviewTaskId: task.id,
    target: review.target,
    result,
    reasonKind: reviewReasonKind(review),
  };
  return { ok: true, value: { review, result, record } };
}
