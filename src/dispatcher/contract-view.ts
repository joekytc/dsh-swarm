import { isAbsolute, relative, resolve, sep } from 'node:path';
import { resolveContract } from '../domain/contract-policy.js';
import { emptyContractIndex } from '../domain/contract-projection.js';
import { canonicalDigest } from '../domain/execution-contract.js';
import {
  currentReviewEvidenceDigests,
  selectCurrentReviewEvidence,
} from '../domain/current-review-evidence.js';
import { codeStateInputDigest } from '../services/contract-execution.js';
import type {
  ContractIndex,
  ContractReviewRecord,
  PlanProposalRecord,
  PlanBody,
  PolicyBody,
  Ref,
  RunAssessment,
  RunRecord,
  ReviewTarget,
} from '../domain/execution-contract.js';
import type {
  ContentEntry,
  RoleContractBinding,
  RoleContractIssue,
  RoleContractRecovery,
  RoleContractRole,
  RoleContractView,
  RoleDeliveryContext,
} from '../domain/role-contract.js';
import { ptReviewArtifactInMetadata } from '../domain/role-contract.js';
import type { BoardState, KanbanEvent, Task } from '../domain/types.js';
import { runtimeTargetKey } from '../domain/runtime-execution.js';
import { renderContractBody } from './contract-body-render.js';

export interface ContractViewFailure {
  ok: false;
  code: string;
  paths: readonly string[];
  message: string;
}

export interface ContractViewSuccess {
  ok: true;
  view: RoleContractView;
}

export type ContractViewResult = ContractViewSuccess | ContractViewFailure;

function fail(code: string, paths: readonly string[], message: string): ContractViewFailure {
  return { ok: false, code, paths, message };
}

/** Incomplete legacy projections are absence of evidence, never fabricated successful fields. */
function persistedContractIndex(state: BoardState): ContractIndex {
  const candidate = state.contracts as Partial<ContractIndex> | undefined;
  if (!candidate) return emptyContractIndex();
  const base = emptyContractIndex();
  return {
    ...base,
    ...candidate,
    revisionRequests: candidate.revisionRequests instanceof Map ? candidate.revisionRequests : base.revisionRequests,
    planProposals: candidate.planProposals instanceof Map ? candidate.planProposals : base.planProposals,
    planAdoptions: candidate.planAdoptions instanceof Map ? candidate.planAdoptions : base.planAdoptions,
    revisionApprovals: candidate.revisionApprovals instanceof Map ? candidate.revisionApprovals : base.revisionApprovals,
    policies: candidate.policies instanceof Map ? candidate.policies : base.policies,
    plans: candidate.plans instanceof Map ? candidate.plans : base.plans,
    approvals: candidate.approvals instanceof Map ? candidate.approvals : base.approvals,
    active: candidate.active instanceof Map ? candidate.active : base.active,
    runs: candidate.runs instanceof Map ? candidate.runs : base.runs,
    assessments: candidate.assessments instanceof Map ? candidate.assessments : base.assessments,
    consumedApprovals: candidate.consumedApprovals instanceof Map ? candidate.consumedApprovals : base.consumedApprovals,
    failureLedger: candidate.failureLedger instanceof Map ? candidate.failureLedger : base.failureLedger,
    budgetLimits: candidate.budgetLimits instanceof Map ? candidate.budgetLimits : base.budgetLimits,
    obligationBindings: candidate.obligationBindings instanceof Map ? candidate.obligationBindings : base.obligationBindings,
    revisionCandidates: candidate.revisionCandidates instanceof Map ? candidate.revisionCandidates : base.revisionCandidates,
    recoveries: candidate.recoveries instanceof Map ? candidate.recoveries : base.recoveries,
    reviews: candidate.reviews instanceof Map ? candidate.reviews : base.reviews,
    publications: candidate.publications instanceof Map ? candidate.publications : base.publications,
    pendingRuns: candidate.pendingRuns instanceof Map ? candidate.pendingRuns : base.pendingRuns,
    pendingPublications: candidate.pendingPublications instanceof Map ? candidate.pendingPublications : base.pendingPublications,
    technicalRecoveries: candidate.technicalRecoveries instanceof Map ? candidate.technicalRecoveries : base.technicalRecoveries,
  };
}

/** Read a trusted review context without mutating projected task state. */
export function resolveReviewDeliveryContext(
  state: BoardState,
  task: Task,
  role: 'pt' | 'dt',
): RoleDeliveryContext | null {
  const contracts = persistedContractIndex(state);
  const current = resolveCurrentReviewTarget(state, task, role);
  if (!('target' in current)) {
    return null;
  }
  if (role === 'pt' && current.target.kind !== 'plan') return null;
  if (role === 'dt' && current.target.kind !== 'delivery') return null;
  const planKey = `${current.target.planRef.id}:${current.target.planRef.revision}`;
  const plan = contracts.plans.get(planKey);
  const policyKey = `${current.target.policyRef.id}:${current.target.policyRef.revision}`;
  const policy = contracts.policies.get(policyKey);
  if (!plan || !policy) return null;
  return {
    phase: role,
    items: plan.body.items,
    featurePushRequired: policy.body.featurePushRequired,
    currentTarget: {
      taskId: current.target.taskId,
      policyRef: current.target.policyRef,
      planRef: current.target.planRef,
      codeDigest: current.target.kind === 'delivery' ? current.target.codeDigest : null,
    },
  };
}

/**
 * The D delivery context for the shared role contract.
 *
 * The D receiver must validate its delivery against the same descriptor the
 * prompt was rendered from, so the items, the push requirement and the
 * fallback-evidence requirement all come from the persisted active contract —
 * never from the delivery itself.
 */
export function resolveDeliveryContractContext(
  state: BoardState,
  task: Task,
): RoleDeliveryContext | null {
  const contracts = persistedContractIndex(state);
  const resolved = resolveContract(contracts, task.chainId);
  if (!resolved.ok) return null;
  const fallbackRequired = contracts?.technicalRecoveries.has(task.chainId) ? true : undefined;
  return {
    phase: 'd',
    items: resolved.value.plan?.body.items ?? [],
    featurePushRequired: resolved.value.policy.body.featurePushRequired,
    ...(fallbackRequired ? { fallbackEvidenceRequired: true as const } : {}),
  };
}

function roleForTask(state: BoardState, task: Task): RoleContractRole {
  if (task.assignee === 'w') return task.mode === 'kb' && isW3(state, task) ? 'w3' : 'w2';
  return task.assignee;
}

function isW3(state: BoardState, task: Task): boolean {
  if (state.contracts?.publications instanceof Map
    && state.contracts.publications.get(task.id)?.phase === 'w3') return true;
  const parentTasks = task.parents.map(parentId => state.tasks.get(parentId));
  if (parentTasks.some(parent => parent?.assignee === 'd' || parent?.assignee === 'dt')) return true;
  const created = state.events.findIndex(event =>
    event.chainId === task.chainId && event.taskId === task.id && event.kind === 'task/created');
  if (created < 0) return false;
  return state.events.slice(0, created).some(event => {
    if (event.chainId !== task.chainId || event.kind !== 'task/completed' || !event.taskId) return false;
    const completed = state.tasks.get(event.taskId);
    return completed?.assignee === 'd' && completed.mode === 'execute';
  });
}

function scenarioFor(task: Task, state: BoardState, resumeOverride?: boolean): RoleContractView['scenario'] {
  const reworkParent = task.parents
    .map(parentId => state.tasks.get(parentId))
    .find(parent => parent?.reworkOfTaskId || parent?.reworkReviewTaskId);
  const rework = Boolean(task.reworkOfTaskId || task.reworkReviewTaskId || reworkParent);
  const recoveryHistory = Boolean(task.replacementOfTaskId) || state.events.some(event =>
    event.taskId === task.id
    && (event.kind === 'task/blocked' || event.kind === 'task/failed' || event.kind === 'runtime/continue-requested'));
  if (resumeOverride !== undefined) {
    // A claim alone starts the first prompt; an earlier stop remains a recovery
    // scenario even when the durable model session must be created afresh.
    return resumeOverride || recoveryHistory ? 'resume' : rework ? 'rework' : 'initial';
  }

  const priorClaim = state.events.some(event =>
    event.taskId === task.id
    && (event.kind === 'task/claimed' || event.kind === 'task/blocked' || event.kind === 'task/failed'));
  if (priorClaim) return 'resume';
  return rework ? 'rework' : 'initial';
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function entry(
  id: string,
  value: string,
  sourceRefs: readonly string[],
  producer: ContentEntry['producer'],
  status: ContentEntry['status'] = 'current',
): ContentEntry {
  return { id, text: value, sourceRefs, producer, status };
}

function dPlanObligationFacts(
  state: BoardState,
  task: Task,
  scenario: RoleContractView['scenario'],
  policy: { ref: Ref; body: PolicyBody; sourceRefs: readonly string[] },
  plan: { ref: Ref; body: PlanBody; sourceRefs: readonly string[] } | null,
  contracts: ContractIndex,
): { basis: ContentEntry[]; bindings: RoleContractBinding[] } {
  if (!plan) return { basis: [], bindings: [] };
  const items = plan.body.items;
  const duplicateIds = new Set<string>();
  const seenIds = new Set<string>();
  for (const item of items) {
    if (seenIds.has(item.id)) duplicateIds.add(item.id);
    seenIds.add(item.id);
  }
  const latestTaskEvent = (kinds: ReadonlySet<string>) => state.events
    .filter(event => event.chainId === task.chainId && event.taskId === task.id && kinds.has(event.kind))
    .at(-1);
  const boundary = scenario === 'resume'
    ? latestTaskEvent(new Set(['task/claimed', 'runtime/continue-requested']))
    : latestTaskEvent(new Set(['task/created']));
  const planRefValue = `${plan.ref.id}@${plan.ref.revision}:${plan.ref.digest}`;
  const basis: ContentEntry[] = [];
  const bindings: RoleContractBinding[] = [];

  for (const item of items) {
    const verificationRequirements = policy.body.verificationRequirements.filter(value =>
      item.targetIds.includes(value.targetId));
    const exactCoverage = !duplicateIds.has(item.id)
      && item.targetIds.length > 0
      && item.targetIds.every(targetId => policy.body.targets.some(target => target.id === targetId))
      && verificationRequirements.length > 0
      && item.targetIds.every(targetId => verificationRequirements.some(value =>
        value.targetId === targetId && value.method === item.method))
      && verificationRequirements.every(value => value.method === item.method);
    const coverageText = `plan-item-coverage item=${item.id}; method=${item.method}; `
      + `obligationIds=${item.obligationIds.join(',')}; targetIds=${item.targetIds.join(',')}; `
      + `verificationRequirements=${JSON.stringify(verificationRequirements)}; tdd.items coverage=required`;
    basis.push(entry(
      `plan-item-coverage:${item.id}`,
      exactCoverage ? coverageText : `${coverageText}; status=unknown (unbound or inconsistent current plan item)`,
      [...plan.sourceRefs, ...policy.sourceRefs, `plan:${planRefValue}`],
      'system',
      exactCoverage ? 'current' : 'unknown',
    ));
    bindings.push({
      name: `planItemCoverage:${item.id}`,
      status: exactCoverage ? 'bound' : 'unknown',
      value: exactCoverage ? coverageText : `${coverageText}; unknown`,
    });

    const eligibleRuns = boundary
      ? [...contracts.runs.values()].filter(run => {
          if (run.chainId !== task.chainId || run.taskId !== task.id || run.sessionId !== task.sessionId
            || run.origin !== 'red-capture' || run.itemId !== item.id
            || run.policyRef.id !== policy.ref.id || run.policyRef.revision !== policy.ref.revision
            || run.policyRef.digest !== policy.ref.digest
            || run.planRef.id !== plan.ref.id || run.planRef.revision !== plan.ref.revision
            || run.planRef.digest !== plan.ref.digest
            || !item.obligationIds.every(id => run.obligationIds.includes(id))) return false;
          const recorded = state.events.find(event => event.kind === 'contract/run-recorded'
            && event.chainId === task.chainId && event.taskId === task.id
            && (event.payload['run'] as RunRecord | undefined)?.id === run.id);
          const assessments = [...contracts.assessments.values()].filter(value => value.runId === run.id);
          const assessment = assessments.length === 1 ? assessments[0] : undefined;
          const assessmentEvents = assessment ? state.events.filter(event => event.kind === 'contract/run-assessed'
            && event.chainId === task.chainId
            && (event.payload['assessment'] as RunAssessment | undefined)?.id === assessment.id
            && (event.payload['assessment'] as RunAssessment | undefined)?.runId === run.id) : [];
          const assessed = assessmentEvents.length === 1 ? assessmentEvents[0] : undefined;
          return Boolean(recorded && recorded.seq > boundary.seq && assessed && assessed.seq > recorded.seq
            && assessment?.category === 'expected-red' && assessment.producer === 'system-adapter'
            && assessment.authorTaskId === null && assessment.authorSessionId === run.sessionId
            && run.process.exitCode !== 0 && !run.process.timedOut && !run.process.aborted
            && run.process.signal === null && run.process.infrastructureError === null);
        })
      : [];
    const assessmentByRun = eligibleRuns.map(run => ({
      run,
      assessment: [...contracts.assessments.values()].find(value => value.runId === run.id)!,
    }));
    const matching = assessmentByRun.filter(value => value.run.obligationIds.some(id => item.obligationIds.includes(id)));
    const unique = matching.length === 1;
    const executionText = unique
      ? `execution-obligation item=${item.id}; run=${matching[0]!.run.id}; assessment=${matching[0]!.assessment.id}; `
        + `category=${matching[0]!.assessment.category}; plan=${planRefValue}; `
        + `codeDigest=${matching[0]!.run.after.inputDigest}`
      : `execution-obligation item=${item.id}; unknown (no exact persisted current-task RED run and assessment for active plan ${planRefValue})`;
    if (unique) {
      const selected = matching[0]!;
      const runEvent = state.events.find(event => event.kind === 'contract/run-recorded'
        && (event.payload['run'] as RunRecord | undefined)?.id === selected.run.id)!;
      const assessmentEvent = state.events.find(event => event.kind === 'contract/run-assessed'
        && (event.payload['assessment'] as RunAssessment | undefined)?.id === selected.assessment.id)!;
      basis.push(entry(
        `execution-obligation:${item.id}:${selected.run.id}`,
        executionText,
        [`task:${task.id}`, `plan:${planRefValue}`, `run:${selected.run.id}`,
          `assessment:${selected.assessment.id}`, `event:${runEvent.seq}`, `event:${assessmentEvent.seq}`],
        'system',
      ));
    }
    bindings.push({
      name: `executionObligation:${item.id}`,
      status: unique ? 'bound' : 'unknown',
      value: executionText,
    });
  }
  return { basis, bindings };
}

/**
 * The contract read path decides whether the authoritative body may be
 * summarized or has to stay inline.
 *
 * `kanban_get_execution_contract` returns the whole persisted contract
 * (approved policy, adopted plan, runs, assessments) for the bound task, but
 * it is installed for D and DT only. For every other role no tool exposes
 * the plan or policy body, so the prompt must keep the body inline: a
 * summary would hide execution facts that the role cannot read anywhere else.
 */
const CONTRACT_READ_PATH_ROLES: ReadonlySet<RoleContractRole> = new Set<RoleContractRole>(['d', 'dt']);
const CONTRACT_READ_PATH_TOOL = 'kanban_get_execution_contract';

function countOf(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

function idsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(item => (isRecord(item) && typeof item['id'] === 'string' ? item['id'] : null))
    .filter((id): id is string => typeof id === 'string');
}

/** Counts that the body summary keeps so the model can size the record. */
function contractCounts(body: unknown): string {
  if (!isRecord(body)) return '';
  const items = countOf(body['items']);
  const artifactRefs = countOf(body['artifactRefs']);
  const constraintEvidence = countOf(body['constraintEvidence']);
  if (items === 0 && artifactRefs === 0 && constraintEvidence === 0) return '';
  return `items=${items}; artifactRefs=${artifactRefs}; constraintEvidence=${constraintEvidence};`;
}

/**
 * A summary of the authoritative body: the identifiers, the scope ids and
 * the counts. The values behind them stay reachable through the read path.
 */
function contractSummary(body: unknown): string {
  if (!isRecord(body)) return '';
  const parts: string[] = [];
  const repo = body['repo'];
  if (isRecord(repo)) {
    parts.push(`repo=${String(repo['repoDir'] ?? 'unknown')}; baselineSha=${String(repo['baselineSha'] ?? 'unknown')}; targetBranch=${String(repo['targetBranch'] ?? 'unknown')}`);
  }
  const targetIds = idsOf(body['targets']);
  if (targetIds.length > 0) parts.push(`targets=${targetIds.join(',')}`);
  parts.push(`verificationRequirements=${countOf(body['verificationRequirements'])}`);
  parts.push(`runnerConstraints=${countOf(body['runnerConstraints'])}`);
  const kinds = body['runnerConstraintKinds'];
  if (Array.isArray(kinds) && kinds.length > 0) parts.push(`runnerConstraintKinds=${kinds.join(',')}`);
  parts.push(`dependencyGrants=${countOf(body['dependencyGrants'])}`);
  parts.push(`environmentEffects=${countOf(body['environmentEffects'])}`);
  parts.push(`exactFiles=${countOf(body['exactFiles'])}`);
  parts.push(`gaps=${countOf(body['gaps'])}`);
  if (typeof body['featurePushRequired'] === 'boolean') {
    parts.push(`featurePushRequired=${String(body['featurePushRequired'])}`);
  }
  const itemIds = idsOf(body['items']);
  if (itemIds.length > 0) parts.push(`itemIds=${itemIds.join(',')}`);
  const policyRef = body['policyRef'];
  if (isRecord(policyRef)) {
    parts.push(`policyRef=${String(policyRef['id'] ?? 'unknown')}@${String(policyRef['revision'] ?? 'unknown')}:${String(policyRef['digest'] ?? 'unknown')}`);
  }
  return parts.join('; ');
}

/**
 * The single authoritative rendering of a contract body for one role.
 *
 * Roles with a read path get a summary plus the tool name; roles without one
 * get the complete body in the compact, field-by-field rendering.
 */
export function renderContractBasisBody(
  role: RoleContractRole,
  body: unknown,
  options: { extra?: string } = {},
): string {
  const counts = contractCounts(body);
  const countPart = counts ? counts + ' ' : '';
  const extra = options.extra ? ' ' + options.extra : '';
  if (CONTRACT_READ_PATH_ROLES.has(role)) {
    return `${countPart}summary=${contractSummary(body)};${extra} full body: call ${CONTRACT_READ_PATH_TOOL} (approved policy, adopted plan, runs and assessments)`;
  }
  return `${countPart}body=${renderContractBody(body)}${extra}`;
}

function sameRef(left: unknown, right: unknown): boolean {
  return isRecord(left) && isRecord(right)
    && Object.keys(left).sort().join(',') === 'digest,id,revision'
    && Object.keys(right).sort().join(',') === 'digest,id,revision'
    && typeof left['id'] === 'string' && typeof left['revision'] === 'number' && typeof left['digest'] === 'string'
    && left['id'] === right['id'] && left['revision'] === right['revision'] && left['digest'] === right['digest'];
}

export function resolveCurrentReviewTarget(
  state: BoardState,
  task: Task,
  role: 'pt' | 'dt',
): { target: ReviewTarget; refs: readonly string[] } | ContractViewFailure {
  const contracts = persistedContractIndex(state);
  if (!contracts) return fail('contract-index-missing', ['contracts'], 'Persisted contract index is unavailable');
  const active = contracts.active.get(task.chainId);
  if (!active) {
    return fail('active-contract-unavailable', ['active'], 'The approved active policy is unavailable');
  }
  if (role === 'pt' && !active.planRef) {
    const source = task.reworkOfTaskId
      ? state.tasks.get(task.reworkOfTaskId)
      : task.parents.length === 1
        ? state.tasks.get(task.parents[0]!)
        : undefined;
    const proposals = [...contracts.planProposals.values()].filter(value =>
      value.chainId === task.chainId && value.producerTaskId === source?.id);
    if (proposals.length === 1 && source?.status === 'done'
      && source.assignee === 'p' && source.mode === 'openspec') {
      const proposed = proposals[0]!;
      return {
        target: {
          kind: 'plan',
          taskId: proposed.producerTaskId,
          policyRef: proposed.plan.body.policyRef,
          planRef: proposed.plan.ref,
        },
        refs: [proposed.plan.body.policyRef.id, proposed.plan.ref.id],
      };
    }
    return fail('active-plan-adoption-required', ['planRef'], 'PT/DT requires an adopted plan');
  }
  if (!active.planRef) {
    return fail('active-plan-adoption-required', ['planRef'], 'PT/DT requires an adopted plan');
  }
  const resolved = resolveContract(contracts, task.chainId);
  if (!resolved.ok && role === 'dt') {
    return fail('active-contract-unavailable', resolved.paths, 'The approved active policy and adopted plan are unavailable');
  }
  if (role === 'pt') {
    const source = task.reworkOfTaskId
      ? state.tasks.get(task.reworkOfTaskId)
      : task.parents.length === 1
        ? state.tasks.get(task.parents[0]!)
        : undefined;
    const producer = source?.id;
    const proposed = [...contracts.planProposals.values()].find(value =>
      value.chainId === task.chainId && sameRef(value.plan.ref, active.planRef));
    if (!proposed || proposed.producerTaskId !== producer) {
      return fail('plan-producer-mismatch', ['planRef'], 'The current plan is not bound to this PT task');
    }
    const planRef = proposed.plan.ref;
    const policyRef = proposed.plan.body.policyRef;
    return {
      target: { kind: 'plan', taskId: proposed.producerTaskId, policyRef, planRef },
      refs: [policyRef.id, planRef.id],
    };
  }
  if (!resolved.ok) {
    return fail('active-contract-unavailable', resolved.paths, 'The approved active policy and adopted plan are unavailable');
  }
  const policyRef = resolved.value.policy.ref;
  const planRef = resolved.value.plan!.ref;

  const sourceD = task.reworkOfTaskId
    ? state.tasks.get(task.reworkOfTaskId)
    : task.parents.length === 1
      ? state.tasks.get(task.parents[0]!)
      : undefined;
  if (!sourceD || sourceD.chainId !== task.chainId || sourceD.assignee !== 'd'
    || sourceD.mode !== 'execute' || sourceD.status !== 'done') {
    return fail('delivery-target-unavailable', ['taskId'], 'DT requires one completed same-chain D parent');
  }
  const selected = selectCurrentReviewEvidence(
    state,
    task.chainId,
    sourceD.id,
    policyRef,
    planRef,
  );
  const afterDigests = currentReviewEvidenceDigests(selected);
  if (afterDigests.length !== 1) {
    return fail('delivery-code-digest-unavailable', ['codeDigest'], 'DT requires a unique current code digest from recorded runs');
  }
  for (const run of selected!.runs) {
    for (const code of [run.before, run.after]) {
      if (code.inputCoverage !== 'complete'
        || code.inputs.length === 0
        || code.inputs.some(input => !input.complete)
        || code.inputDigest !== codeStateInputDigest(code)) {
        return fail(
          'delivery-code-digest-unavailable',
          ['codeDigest'],
          'DT requires complete current CodeState evidence for every automated item',
        );
      }
    }
    if (run.before.inputDigest !== run.after.inputDigest
      || canonicalDigest(run.before.inputs) !== canonicalDigest(run.after.inputs)) {
      return fail(
        'delivery-code-digest-unavailable',
        ['codeDigest'],
        'DT current run inputs changed during execution',
      );
    }
  }
  return {
    target: { kind: 'delivery', taskId: sourceD.id, policyRef, planRef, codeDigest: afterDigests[0]! },
    refs: [sourceD.id, policyRef.id, planRef.id],
  };
}

function planProposalForReviewTarget(
  contracts: ContractIndex,
  chainId: string,
  target: Extract<ReviewTarget, { kind: 'plan' }>,
): PlanProposalRecord | null {
  const proposals = [...contracts.planProposals.values()].filter(proposal =>
    proposal.chainId === chainId
    && proposal.producerTaskId === target.taskId
    && sameRef(proposal.plan.ref, target.planRef)
    && sameRef(proposal.plan.body.policyRef, target.policyRef));
  return proposals.length === 1 ? proposals[0]! : null;
}

/** Resolve a same-chain P rework lineage without guessing through missing links. */
function verifiedPLineageRoot(state: BoardState, source: Task, chainId: string): Task | null {
  const visited = new Set<string>();
  let current: Task | undefined = source;
  while (current) {
    if (current.chainId !== chainId || current.assignee !== 'p' || current.mode !== 'openspec' || visited.has(current.id)) return null;
    visited.add(current.id);
    if (!current.reworkOfTaskId) return current;
    current = state.tasks.get(current.reworkOfTaskId);
  }
  return null;
}

/** Verify completion before the required boundary and any archive after rework creation. */
function completedBefore(state: BoardState, task: Task, boundary: KanbanEvent | undefined, reworkCreated: KanbanEvent | undefined): boolean {
  if (!boundary || !reworkCreated || (task.status !== 'done' && task.status !== 'archived')) return false;
  const completed = state.events.some(event => event.chainId === task.chainId && event.taskId === task.id
    && event.kind === 'task/completed' && event.seq < boundary.seq);
  if (!completed) return false;
  return task.status === 'done' || state.events.some(event => event.chainId === task.chainId && event.taskId === task.id
    && event.kind === 'task/archived' && event.seq > reworkCreated.seq);
}

function deliveryContext(
  state: BoardState,
  task: Task,
  role: RoleContractRole,
  reviewTargetOverride?: ReturnType<typeof resolveCurrentReviewTarget>,
  proposedPlan?: PlanProposalRecord | null,
): RoleDeliveryContext | ContractViewFailure {
  const contracts = persistedContractIndex(state);
  const resolved = resolveContract(contracts, task.chainId);
  if (!resolved.ok) return fail('active-contract-unavailable', resolved.paths, 'Current approved contract is unavailable');
  const fallbackRequired = contracts?.technicalRecoveries.has(task.chainId) ? true : undefined;
  const base: RoleDeliveryContext = {
    phase: role,
    items: resolved.value.plan?.body.items ?? [],
    featurePushRequired: resolved.value.policy.body.featurePushRequired,
    ...(fallbackRequired ? { fallbackEvidenceRequired: true as const } : {}),
  };
  if (role === 'pt' || role === 'dt') {
    const current = reviewTargetOverride ?? resolveCurrentReviewTarget(state, task, role);
    if (!('target' in current)) return current;
    if (role === 'pt' && current.target.kind !== 'plan') {
      return fail('review-target-kind-mismatch', ['taskId'], 'PT requires a plan review target');
    }
    if (role === 'pt' && !proposedPlan) {
      return fail('review-plan-proposal-unavailable', ['planRef'], 'PT requires the exact persisted plan proposal');
    }
    if (role === 'dt' && current.target.kind !== 'delivery') {
      return fail('review-target-kind-mismatch', ['taskId'], 'DT requires a delivery review target');
    }
    const deliveryContext: RoleDeliveryContext = {
      ...base,
      ...(role === 'pt' && proposedPlan ? { items: proposedPlan.plan.body.items } : {}),
      currentTarget: {
        taskId: current.target.taskId,
        policyRef: current.target.policyRef,
        planRef: current.target.planRef,
        codeDigest: current.target.kind === 'delivery' ? current.target.codeDigest : null,
      },
      ...(role === 'dt' && current.target.kind === 'delivery' ? {
        packageAssessmentCheck: (() => {
          const sourceTask = current.target.taskId;
          const handoff = state.handoffs.get(sourceTask);
          const raw = handoff?.metadata['package_assessment'];
          const valid = isRecord(raw) && Number.isInteger(raw['package_count'])
            && (raw['package_count'] as number) >= 0 && text(raw['basis']) !== null;
          const completionEvent = state.events.find(event => event.kind === 'task/completed' && event.taskId === sourceTask);
          return {
            count: valid ? raw['package_count'] as number : null,
            basis: valid ? text(raw['basis']) : null,
            sourceRefs: [
              `task:${sourceTask}`,
              ...(completionEvent ? [`event:${completionEvent.seq}`] : []),
              `plan:${current.target.planRef.id}@${current.target.planRef.revision}:${current.target.planRef.digest}`,
            ],
          };
        })(),
      } : {}),
    };
    return deliveryContext;
  }
  return base;
}

function latestBlocked(state: BoardState, taskId: string): KanbanEvent | undefined {
  return state.events.filter(event => event.taskId === taskId && event.kind === 'task/blocked').at(-1);
}

function latestUnblocked(state: BoardState, taskId: string): KanbanEvent | undefined {
  return state.events.filter(event => event.taskId === taskId && event.kind === 'task/unblocked').at(-1);
}

/**
 * The recovery facts of one card.
 *
 * The recovery section of the role contract reads this one projection, so
 * the prompt, the board and the conversation cannot disagree about what the
 * recovery carried.
 */
export function resolveRecoveryFacts(state: BoardState, task: Task, currentIssueRefs: readonly string[] = []): readonly RoleContractRecovery[] {
  const contracts = persistedContractIndex(state);
  if (!contracts) return [];
  // The latest continuation request of this card carries the optional human
  // note. It is a note, not an authorization: it stays separate from the
  // system stop reason, the recovery checkpoint and the approved contract.
  const continuation = [...state.runtime.continueReceipts.values()]
    .filter(receipt => receipt.target.kind === 'task'
      && receipt.target.chainId === task.chainId && receipt.target.taskId === task.id)
    .at(-1) ?? null;
  const continuationNote = continuation?.continuationNote?.trim() ? continuation.continuationNote : null;
  const target = { kind: 'task' as const, chainId: task.chainId, taskId: task.id };
  const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
  const currentInterruptionId = current?.interruptionId;
  const latestReceipt = [...state.runtime.continueReceipts.values()]
    .filter(receipt => receipt.target.kind === 'task'
      && receipt.target.chainId === task.chainId && receipt.target.taskId === task.id)
    .at(-1);
  const interrupted = state.runtime.interruptions.get(
    currentInterruptionId
      ?? (latestReceipt && current && latestReceipt.roundId === current.roundId
        ? latestReceipt.expectedInterruptionId : ''),
  );
  const runtimeInterruption = interrupted
    && interrupted.target.kind === 'task'
    && interrupted.target.chainId === task.chainId
    && interrupted.target.taskId === task.id
    ? {
        id: interrupted.id,
        code: interrupted.code,
        category: interrupted.category,
        detail: interrupted.detail,
        scope: currentInterruptionId ? 'current' as const : 'previous' as const,
      }
    : null;
  const currentInterruption = runtimeInterruption?.scope === 'current' ? runtimeInterruption : null;
  const legalContinuation = latestReceipt
    && latestReceipt.roundId === current?.roundId
    && runtimeInterruption?.scope === 'previous'
    && runtimeInterruption.id === latestReceipt.expectedInterruptionId
    ? latestReceipt : null;
  const boundCheckpoints = [...contracts.recoveries.values()].filter(value => value.taskId === task.id);
  const activeCheckpoint = boundCheckpoints.filter(value =>
    value.step === 'requested' || value.step === 'approved' || value.step === 'rebound' || value.step === 'ready').at(-1);
  const revisionCheckpoint = activeCheckpoint ?? boundCheckpoints.at(-1) ?? null;
  const selectedCheckpoint = currentInterruption
      ? {
          checkpoint: `interruption:${currentInterruption.id}`,
          nextAction: 'Continue from the recorded current runtime interruption.',
          sourceRefs: [
            ...state.events
              .filter(event => event.chainId === task.chainId && event.taskId === task.id
                && event.kind === 'runtime/interrupted'
                && event.payload['id'] === currentInterruption.id)
              .map(event => `event:${event.seq}`),
            `interruption:${currentInterruption.id}`,
          ],
        }
      : revisionCheckpoint
        ? {
            checkpoint: revisionCheckpoint.step,
            nextAction: 'Continue from the persisted recovery checkpoint.',
            sourceRefs: [`recovery:${revisionCheckpoint.requestId}`],
          }
      : legalContinuation
        ? {
            checkpoint: `continue:${legalContinuation.requestId}`,
            nextAction: 'Continue from the granted continuation receipt.',
            sourceRefs: [
              ...state.events
                .filter(event => event.chainId === task.chainId && event.taskId === task.id
                  && ((event.kind === 'runtime/interrupted'
                    && event.payload['id'] === legalContinuation.expectedInterruptionId)
                    || (event.kind === 'runtime/continue-requested'
                      && event.payload['requestId'] === legalContinuation.requestId)))
                .map(event => `event:${event.seq}`),
              `continue:${legalContinuation.requestId}`,
            ],
          }
        : null;
  const block = latestBlocked(state, task.id);
  const unblock = latestUnblocked(state, task.id);
  const recoveryStatusEvent = state.events
    .filter(event => event.chainId === task.chainId && event.taskId === task.id
      && (event.kind === 'task/blocked' || event.kind === 'task/failed' || event.kind === 'task/unblocked'))
    .at(-1);
  const replacementSource = task.replacementOfTaskId ? state.tasks.get(task.replacementOfTaskId) ?? null : null;
  const replacementArchive = replacementSource
    ? state.events.filter(event => event.taskId === replacementSource.id && event.kind === 'task/archived'
      && event.payload['replacedByTaskId'] === task.id).at(-1) ?? null
    : null;
  const replacementSourceBlock = replacementSource
    ? state.events.filter(event => event.taskId === replacementSource.id && event.kind === 'task/blocked').at(-1) ?? null
    : null;
  const blockEvents = state.events.filter(event => event.taskId === task.id && event.kind === 'task/blocked');
  const unblockEvents = state.events.filter(event => event.taskId === task.id && event.kind === 'task/unblocked');
  const userComments = state.events.filter(event =>
    event.taskId === task.id && event.kind === 'task/commented'
    && block && event.seq > block.seq && (event.author === 'human' || event.author === 'system'));
  const userText = userComments.map(event => text(event.payload['body'])).filter((value): value is string => Boolean(value));
  const rawDisposition = unblock?.payload['disposition'] ?? replacementArchive?.payload['disposition'];
  const disposition = rawDisposition === 'continue' || rawDisposition === 'external-fixed' || rawDisposition === 'redirect' || rawDisposition === 'abandon'
    ? rawDisposition : null;
  const diagnosis = block?.payload['diagnosis'];
  const failedChecks = diagnosis && typeof diagnosis === 'object' && !Array.isArray(diagnosis)
    && Array.isArray((diagnosis as Record<string, unknown>)['failedChecks'])
    ? ((diagnosis as Record<string, unknown>)['failedChecks'] as unknown[]).map(String) : [];
  const category = typeof block?.payload['category'] === 'string' ? String(block.payload['category']) : 'unknown';
  const owner = typeof block?.payload['owner'] === 'string' ? String(block.payload['owner']) : 'unknown';
  return [{
    status: recoveryStatusEvent?.kind === 'task/blocked' ? 'blocked'
      : recoveryStatusEvent?.kind === 'task/failed' ? 'failed'
        : recoveryStatusEvent?.kind === 'task/unblocked' ? 'unblocked' : 'unknown',
    checkpoint: selectedCheckpoint?.checkpoint ?? null,
    nextAction: selectedCheckpoint
      ? selectedCheckpoint.nextAction
      : userText.length > 0
        ? 'Apply the latest user recovery direction and recheck the current contract binding.'
        : 'Inspect the current task state before repeating any action.',
    userComment: userText.length > 0 ? userText.join('\n') : block ? text(block.payload['reason'])
      : replacementArchive ? text(replacementArchive.payload['reason']) : null,
    // The human continuation note is reported as its own field. It never
    // replaces the user comment, the block reason or the approved contract.
    continuationNote,
    ...(runtimeInterruption ? { runtimeInterruption } : {}),
    blockReason: block ? text(block.payload['reason'])
      : replacementArchive ? text(replacementArchive.payload['blockReason']) : null,
    unblockReason: unblock ? text(unblock.payload['reason']) : null,
    disposition,
    blockDiagnosis: block ? {
      category, owner, blockCount: blockEvents.length, unblockCount: unblockEvents.length, failedChecks,
    } : replacementArchive ? {
      category: 'abandoned-and-rebuilt', owner: 'human-decision', blockCount: blockEvents.length,
      unblockCount: unblockEvents.length, failedChecks: [],
    } : null,
    sourceRefs: [
      ...(block ? [`event:${block.seq}`] : []),
      ...userComments.map(event => `event:${event.seq}`),
      ...(unblock ? [`event:${unblock.seq}`] : []),
      ...(replacementArchive ? [`event:${replacementArchive.seq}`] : []),
      ...(replacementSourceBlock ? [`event:${replacementSourceBlock.seq}`] : []),
      ...(selectedCheckpoint?.sourceRefs ?? []),
    ],
    currentIssueRefs,
  }];
}

function currentIssues(
  state: BoardState,
  task: Task,
  acceptedReviewTaskId?: string,
): { issues: RoleContractIssue[]; revisions: RoleContractView['revisions'] } {
  // A rework review card points at the rework task, and the rework task points
  // at the failed review. The open issues of that review are the rework duty,
  // so the chain has to be followed instead of read off the review card only.
  const reworkParent = task.parents
    .map(parentId => state.tasks.get(parentId))
    .find(parent => parent?.reworkOfTaskId || parent?.reworkReviewTaskId);
  const reviewTaskId = task.reworkReviewTaskId ?? reworkParent?.reworkReviewTaskId;
  const review = reviewTaskId ? state.tasks.get(reviewTaskId) : undefined;
  const handoff = review ? state.handoffs.get(review.id) : undefined;
  const reviewEvidence = handoff?.metadata['review_evidence'];
  const rawIssues = reviewEvidence && typeof reviewEvidence === 'object' && !Array.isArray(reviewEvidence)
    ? (reviewEvidence as Record<string, unknown>)['issues']
    : undefined;
  const issues = Array.isArray(rawIssues) ? rawIssues.flatMap((raw, index): RoleContractIssue[] => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
    const value = raw as Record<string, unknown>;
    const reference = Array.isArray(value['refs']) && typeof value['refs'][0] === 'string'
      ? value['refs'][0]
      : `review-${review!.id}-${index}`;
    return [{
      ref: reference,
      status: value['resolved'] === true ? 'resolved' : value['resolved'] === false ? 'open' : 'unknown',
      ...(text(value['title']) ? { title: text(value['title'])! } : {}),
      ...(text(value['location']) ? { location: text(value['location'])! } : {}),
      text: text(value['problem']) ?? text(value['detail']) ?? undefined,
      criterion: text(value['basis']) ?? undefined,
      suggestion: text(value['suggestion']) ?? text(value['fix']) ?? undefined,
      sourceRefs: review ? [`task:${review.id}`] : [],
    }];
  }) : [];
  const revisions = roleForTask(state, task) === 'w3'
    ? {
        active: acceptedReviewTaskId
          ? [entry(`revision:${acceptedReviewTaskId}`, 'Current review guidance is bound to this rework.', [`task:${acceptedReviewTaskId}`], 'system')]
          : [],
        pending: [],
      }
    : task.reworkOfTaskId || reworkParent
    ? {
        active: review?.id
          ? [entry(`revision:${review.id}`, 'Current review guidance is bound to this rework.', [`task:${review.id}`], 'system')]
          : [],
        pending: [],
      }
    : { active: [], pending: [] };
  return { issues, revisions };
}

function pathBinding(value: unknown): RoleContractBinding {
  const resolved = text(value);
  return resolved
    ? { name: 'pagePath', status: 'bound', value: resolved }
    : { name: 'pagePath', status: 'missing' };
}

function ptArtifactPathBinding(
  state: BoardState,
  producerTaskId: string,
): RoleContractBinding | ContractViewFailure {
  const handoff = state.handoffs.get(producerTaskId);
  if (!handoff) {
    return { name: 'artifactsPath', status: 'missing' };
  }
  if (handoff.metadata['artifacts_path'] !== undefined
    && (typeof handoff.metadata['artifacts_path'] !== 'string'
      || handoff.metadata['artifacts_path'].trim().length === 0)) {
    return fail('pt-review-artifact-path-invalid', ['artifacts_path'], 'PT review artifacts_path must be a nonempty absolute path');
  }
  const location = ptReviewArtifactInMetadata(handoff.metadata);
  if (!location || location.location !== 'artifacts_path' || typeof location.value !== 'string') {
    return { name: 'artifactsPath', status: 'missing' };
  }
  const candidate = location.value;
  if (!candidate || candidate.trim() !== candidate || candidate.includes('\0')
    || !isAbsolute(candidate) || resolve(candidate) !== candidate) {
    return fail('pt-review-artifact-path-invalid', ['artifacts_path'], 'PT review artifacts_path must be a normalized absolute path');
  }
  const producer = state.tasks.get(producerTaskId);
  const workspace = producer ? state.chains.get(producer.chainId)?.workspaceDir : null;
  if (!workspace || !isAbsolute(workspace)) {
    return fail('pt-review-artifact-workspace-invalid', ['workspaceDir'], 'PT review artifact containment requires an absolute chain workspace');
  }
  const relation = relative(resolve(workspace), candidate);
  if (!relation || relation === '..' || relation.startsWith(`..${sep}`) || isAbsolute(relation)) {
    return fail('pt-review-artifact-path-invalid', ['artifacts_path'], 'PT review artifacts_path must remain inside the chain workspace');
  }
  return { name: 'artifactsPath', status: 'bound', value: candidate };
}

function artifactReviewEntry(record: ContractReviewRecord): ContentEntry {
  return entry(
    `review:${record.reviewTaskId}`,
    `accepted review ${record.reviewTaskId}`,
    [record.reviewTaskId, record.result.path],
    'system',
  );
}

function resolveW3AcceptedDelivery(
  state: BoardState,
  task: Task,
  contracts: ContractIndex,
  policyRef: Ref,
  planRef: Ref,
): { review: ContractReviewRecord; refs: string[] } | ContractViewFailure | null {
  const dParents = task.parents
    .map(parentId => state.tasks.get(parentId))
    .filter((parent): parent is Task => parent?.assignee === 'd');
  if (dParents.length === 0) {
    return fail('w3-final-delivery-required', ['parents'], 'W3 requires a final D parent');
  }
  if (dParents.length > 1) {
    return fail('w3-final-delivery-ambiguous', ['parents'], 'W3 requires exactly one final D parent');
  }
  const finalD = dParents[0]!;
  if (finalD.chainId !== task.chainId) {
    return fail('w3-final-delivery-cross-chain', ['parents'], 'W3 final D belongs to a different chain');
  }
  if (finalD.mode !== 'execute' || finalD.status !== 'done') {
    return fail('w3-final-delivery-incomplete', ['parents'], 'W3 final D must be a completed execute task');
  }
  const selected = selectCurrentReviewEvidence(
    state,
    task.chainId,
    finalD.id,
    policyRef,
    planRef,
  );
  const afterDigests = currentReviewEvidenceDigests(selected);
  if (afterDigests.length > 1) {
    return fail('w3-delivery-code-digest-ambiguous', ['codeDigest'], 'W3 final D has multiple current code digests');
  }
  if (afterDigests.length === 0) return null;
  const codeDigest = afterDigests[0]!;
  const matching: ContractReviewRecord[] = [];
  for (const record of contracts.reviews.values()) {
    if (record.reasonKind !== 'accepted' || record.target.kind !== 'delivery') continue;
    if (record.target.taskId !== finalD.id
      || !sameRef(record.target.policyRef, policyRef)
      || !sameRef(record.target.planRef, planRef)
      || record.target.codeDigest !== codeDigest) continue;
    const reviewer = state.tasks.get(record.reviewTaskId);
    if (!reviewer || reviewer.chainId !== task.chainId
      || reviewer.assignee !== 'dt' || reviewer.mode !== 'review-impl') {
      return fail('w3-review-invalid', ['reviews'], 'W3 current accepted review is not a readable DT review');
    }
    if (reviewer.status !== 'done') {
      return fail('w3-review-incomplete', ['reviews'], 'W3 current accepted DT review task is not complete');
    }
    const reviewerTarget = reviewer.reworkOfTaskId
      ? state.tasks.get(reviewer.reworkOfTaskId)
      : reviewer.parents.length === 1
        ? state.tasks.get(reviewer.parents[0]!)
        : undefined;
    if (reviewerTarget?.id !== finalD.id) {
      return fail('w3-review-target-mismatch', ['reviews'], 'W3 accepted DT review is not bound to the final D');
    }
    matching.push(record);
  }
  if (matching.length > 1) {
    return fail('w3-review-ambiguous', ['reviews'], 'Multiple accepted DT reviews match the current final D');
  }
  const review = matching[0];
  if (!review) return null;
  const eventRefs = state.events
    .filter(event => event.chainId === task.chainId
      && event.kind === 'contract/review-recorded'
      && isRecord(event.payload)
      && isRecord(event.payload['review'])
      && event.payload['review']['reviewTaskId'] === review.reviewTaskId
      && event.payload['review']['reasonKind'] === 'accepted')
    .map(event => `event:${event.seq}`);
  return { review, refs: [`task:${review.reviewTaskId}`, ...eventRefs] };
}

/** Resolve a role view from persisted state. All accepted facts are read from ContractIndex. */
export function resolveRoleContractView(state: BoardState, task: Task, resumeOverride?: boolean): ContractViewResult {
  const taskChain = state.chains.get(task.chainId);
  if (!taskChain) return fail('missing-chain', ['chainId'], 'Task chain binding is missing');
  if (taskChain.executionContractVersion !== 2) {
    return fail('execution-contract-v2-required', ['executionContractVersion'], 'Role contract v2 view requires a v2 chain');
  }
  if (task.chainId !== taskChain.id) return fail('cross-chain-task', ['chainId'], 'Task belongs to a different chain');
  const contracts = persistedContractIndex(state);
  const resolved = resolveContract(contracts, task.chainId);
  if (!resolved.ok) {
    return fail('active-contract-unavailable', resolved.paths, 'The approved active contract is unavailable');
  }
  const role = roleForTask(state, task);
  if (role === 'w2' && !resolved.value.plan) {
    return fail('active-plan-adoption-required', ['planRef'], 'W2 requires the exact adopted active plan');
  }
  const reviewTarget = role === 'pt' || role === 'dt' ? resolveCurrentReviewTarget(state, task, role) : null;
  if (reviewTarget && 'ok' in reviewTarget) return reviewTarget;
  const proposedPlan = role === 'pt' && reviewTarget && 'target' in reviewTarget
    && reviewTarget.target.kind === 'plan'
    ? planProposalForReviewTarget(contracts, task.chainId, reviewTarget.target)
    : null;
  if (role === 'pt' && !proposedPlan) {
    return fail('review-plan-proposal-unavailable', ['planRef'], 'PT requires the exact persisted plan proposal');
  }
  const dtTarget = role === 'dt' && reviewTarget && 'target' in reviewTarget
    && reviewTarget.target.kind === 'delivery' ? reviewTarget.target : null;
  const dtSelectedEvidence = dtTarget && resolved.value.plan
    ? selectCurrentReviewEvidence(
      state, task.chainId, dtTarget.taskId, resolved.value.policy.ref, resolved.value.plan.ref,
    )
    : null;
  const dtExecutionEntries: ContentEntry[] = dtTarget && dtSelectedEvidence
    ? dtSelectedEvidence.runs.map(run => {
      const pending = contracts?.pendingRuns.get(run.requestId)?.request;
      const item = resolved.value.plan?.body.items.find(value => value.id === run.itemId);
      const assessment = dtSelectedEvidence.assessments.find(value => value.runId === run.id);
      const methodSourceRef = pending?.request.methodSourceRef ?? null;
      const runner = pending?.runner ?? item?.runner ?? 'unrecorded';
      const runnerBasis = pending?.runner ? 'project method' : item?.runner ? 'approved plan' : 'unrecorded';
      return entry(
        `execution:${run.id}`,
        `D verified run item=${run.itemId}; actualRunner=${runner} (${runnerBasis}); methodSourceRef=${methodSourceRef ?? 'approved plan'}; `
          + `argv=${JSON.stringify([...run.argv])}; cwd=${run.cwd}; exitCode=${run.process.exitCode}; signal=${run.process.signal ?? 'none'}; `
          + `timedOut=${run.process.timedOut}; assessment=${assessment?.category ?? 'missing'}; cases=${assessment?.caseCount ?? 'unknown'}; `
          + `observedFiles=${JSON.stringify(assessment?.observedFiles ?? [])}; stdout=${run.stdout.path}@${run.stdout.sha256}; stderr=${run.stderr.path}@${run.stderr.sha256}`,
        [
          `task:${dtTarget.taskId}`,
          `plan:${run.planRef.id}@${run.planRef.revision}:${run.planRef.digest}`,
          `policy:${run.policyRef.id}@${run.policyRef.revision}:${run.policyRef.digest}`,
          `run:${run.id}`,
          ...(assessment ? [`assessment:${assessment.id}`, ...assessment.evidenceRefs.map(value => value.id)] : []),
          ...(methodSourceRef ? [methodSourceRef] : []),
        ],
        'system',
      );
    })
    : [];
  const context = deliveryContext(state, task, role, reviewTarget ?? undefined, proposedPlan);
  if ('ok' in context) return context;
  const acceptedDelivery = role === 'w3' && resolved.value.plan
    ? resolveW3AcceptedDelivery(
        state,
        task,
        contracts,
        resolved.value.policy.ref,
        resolved.value.plan.ref,
      )
    : null;
  if (acceptedDelivery && 'ok' in acceptedDelivery) return acceptedDelivery;
  const issuesAndRevisions = currentIssues(
    state,
    task,
    role === 'w3' && acceptedDelivery && 'review' in acceptedDelivery
      ? acceptedDelivery.review.reviewTaskId
      : undefined,
  );
  const currentIssueRefs = issuesAndRevisions.issues
    .filter(issue => issue.status === 'open' || issue.status === 'unknown')
    .map(issue => issue.ref);
  const acceptedReviews = acceptedDelivery ? [artifactReviewEntry(acceptedDelivery.review)] : [];
  const tddOrderAssessment = (() => {
    if (role !== 'dt' || !reviewTarget || !('target' in reviewTarget)
      || reviewTarget.target.kind !== 'delivery') return null;
    const sourceTaskId = reviewTarget.target.taskId;
    const handoff = state.handoffs.get(sourceTaskId);
    const metadata = handoff?.metadata ?? {};
    const commitHash = text(metadata['commit_hash']);
    const branch = text(metadata['branch']);
    const worktreeDir = text(metadata['worktree_dir']);
    if (!commitHash || !branch || !worktreeDir) return null;
    const assessment = state.events.filter(event => event.taskId === sourceTaskId
      && event.kind === 'task/tdd-order-assessed').at(-1);
    if (!assessment) return null;
    const payload = assessment.payload;
    const unprovenItemIds = payload['unprovenItemIds'];
    if (!Array.isArray(unprovenItemIds) || !unprovenItemIds.every(value => typeof value === 'string')
      || unprovenItemIds.length === 0
      || payload['commitHash'] !== commitHash || payload['branch'] !== branch
      || payload['worktreeDir'] !== worktreeDir
      || !sameRef(payload['policyRef'], reviewTarget.target.policyRef)
      || !sameRef(payload['planRef'], reviewTarget.target.planRef)) return null;
    return entry(
      `tdd-order-unproven:${sourceTaskId}:${commitHash}`,
      `TDD顺序未证实：条目 ${JSON.stringify(unprovenItemIds)} 没有可信的预期 RED 运行记录；核查实际测试历史，不得把缺日志当成 RED 通过或事后补造证据。`,
      [`event:${assessment.seq}`, `task:${sourceTaskId}`, `plan:${reviewTarget.target.planRef.id}`],
      'system',
    );
  })();
  const dPlanFacts = role === 'd'
    ? dPlanObligationFacts(state, task, scenarioFor(task, state, resumeOverride),
      resolved.value.policy, resolved.value.plan, contracts)
    : { basis: [], bindings: [] };
  const bindings: RoleContractBinding[] = [
    { name: 'activePolicy', status: 'bound', value: `${resolved.value.policy.ref.id}@${resolved.value.policy.ref.revision}:${resolved.value.policy.ref.digest}` },
    { name: 'activePlan', status: resolved.value.plan ? 'bound' : 'missing', ...(resolved.value.plan ? { value: `${resolved.value.plan.ref.id}@${resolved.value.plan.ref.revision}:${resolved.value.plan.ref.digest}` } : {}) },
    ...dPlanFacts.bindings,
  ];
  const approvedRevisionBasis: ContentEntry | null = (role === 'd' || role === 'dt') && resolved.value.plan
    ? (() => {
      const contracts = state.contracts;
      const binding = [...(contracts?.revisionApprovals.values() ?? [])].find(value => value.chainId === task.chainId
        && canonicalDigest(value.newPolicyRef) === canonicalDigest(resolved.value.policy.ref)
        && canonicalDigest(value.newPlanRef) === canonicalDigest(resolved.value.plan!.ref));
      if (!binding || !contracts) return null;
      const request = contracts.revisionRequests.get(binding.candidateRef.id);
      const approval = contracts.approvals.get(binding.approvalId);
      const approvalEvent = state.events.findLast(event => event.kind === 'contract/revision-approved'
        && event.chainId === task.chainId
        && canonicalDigest(event.payload['candidateRef']) === canonicalDigest(binding.candidateRef));
      const unblockEvent = request ? state.events.findLast(event => event.kind === 'task/unblocked'
        && event.taskId === request.taskId
        && isRecord(event.payload['runtimeDisposition'])
        && isRecord(event.payload['runtimeDisposition']['revisionApproval'])
        && event.payload['runtimeDisposition']['revisionApproval']['candidateId'] === request.candidate.id) : undefined;
      const disposition = unblockEvent && isRecord(unblockEvent.payload['runtimeDisposition'])
        ? unblockEvent.payload['runtimeDisposition'] : undefined;
      const proof = disposition && isRecord(disposition['revisionApproval']) ? disposition['revisionApproval'] : undefined;
      if (!request || !approval || approval.source !== 'userQuestions' || approval.context.kind !== 'amendment'
        || !approvalEvent || !unblockEvent || !disposition || !proof
        || request.candidate.id !== binding.candidateRef.id
        || canonicalDigest(request.candidate.ref) !== canonicalDigest(binding.candidateRef)
        || proof['approvalId'] !== approval.id || proof['approvalDigest'] !== canonicalDigest(approval)) return null;
      const oldPlanRef = request.oldRefs.planRef;
      const oldPolicyRef = request.oldRefs.policyRef;
      const candidateArtifact = request.candidate.artifact;
      const quiescence = disposition['quiescence'];
      const quiescenceLabel = isRecord(quiescence) && quiescence['kind'] === 'host-agent'
        && isRecord(quiescence['evidence'])
        ? `stoppedSession=${String(quiescence['evidence']['sessionId'])}`
        : isRecord(quiescence) && quiescence['kind'] === 'never-launched' ? 'hostSession=never-launched' : 'hostStop=unknown';
      const refLabel = (ref: Ref) => `${ref.id}@${ref.revision}:${ref.digest}`;
      return entry(
        `approved-plan-revision:${request.candidate.id}`,
        `原 D 卡计划修订已获 Ask Me 明确批准并应用；same task=${request.taskId}; approval=${approval.id} (userQuestions); old policy/plan=${refLabel(oldPolicyRef)} / ${refLabel(oldPlanRef)}; active policy/plan=${refLabel(resolved.value.policy.ref)} / ${refLabel(resolved.value.plan!.ref)}; candidate=${request.candidate.ref.digest}; codeDigest=${request.codeDigest}; ${quiescenceLabel}; new runtime round=${String(disposition['roundId'])}; archived evidence=${candidateArtifact.path} sha256=${candidateArtifact.sha256}. 当前批准目标=${JSON.stringify(resolved.value.policy.body.targets)}; 验证要求=${JSON.stringify(resolved.value.policy.body.verificationRequirements)}; 依赖授权=${JSON.stringify(resolved.value.policy.body.dependencyGrants)}; 环境影响=${JSON.stringify(resolved.value.policy.body.environmentEffects)}; 生效计划=${JSON.stringify(resolved.value.plan!.body)}。以当前生效计划继续，不创建新 D 卡。`,
        [
          `task:${request.taskId}`, `policy:${oldPolicyRef.id}@${oldPolicyRef.revision}`,
          `plan:${oldPlanRef.id}@${oldPlanRef.revision}`, `approval:${approval.id}`,
          `candidate:${candidateArtifact.path}#${candidateArtifact.sha256}`,
          `event:${approvalEvent.seq}`, `event:${unblockEvent.seq}`,
        ],
        'system',
      );
    })()
    : null;
  if (role === 'd') {
    bindings.push(
      { name: 'targetBranch', status: 'bound', value: resolved.value.policy.body.repo.targetBranch },
      { name: 'repoDir', status: 'bound', value: resolved.value.policy.body.repo.repoDir },
    );
    // greenfield 是已批准规格卡上的仓库事实：系统据此注入 D 卡 GREENFIELD=1，
    // merge-gate 据此建立首合入基线；模型不自行声明。
    const approvedCard = taskChain.specCardId ? state.specCards.get(taskChain.specCardId) : undefined;
    bindings.push({
      name: 'greenfield',
      status: 'bound',
      value: approvedCard?.greenfield === true ? 'true' : 'false',
    });
  }
  if (role === 'dt') {
    // The DT has to review the exact code state the current review target
    // names. The code digest and the checkout identity come from the same
    // current run evidence, so the prompt and the receiver stay on one source.
    const code = dtSelectedEvidence?.runs[0]?.after;
    bindings.push(
      { name: 'repoDir', status: 'bound', value: resolved.value.policy.body.repo.repoDir },
      { name: 'targetBranch', status: 'bound', value: resolved.value.policy.body.repo.targetBranch },
      { name: 'worktreeDir', status: code ? 'bound' : 'missing', ...(code ? { value: code.worktreeDir } : {}) },
      { name: 'branch', status: code ? 'bound' : 'missing', ...(code ? { value: code.branch } : {}) },
      { name: 'commitHash', status: code?.headSha ? 'bound' : 'missing', ...(code?.headSha ? { value: code.headSha } : {}) },
    );
  }
  if (role === 'pt' && reviewTarget && 'target' in reviewTarget) {
    const artifact = ptArtifactPathBinding(state, reviewTarget.target.taskId);
    if ('ok' in artifact) return artifact;
    bindings.push(artifact);
  }
  // greenfield 的角色义务归权威侧：批准事实为真时，系统把建仓前置写进合同视图，
  // 角色照此执行；marker 由工具按同一事实注入，角色不自行书写。
  const greenfieldBasis = role === 'd' && state.specCards.get(taskChain.specCardId ?? '')?.greenfield === true
    ? [entry(
      'binding:greenfield',
      'greenfield 目标（已批准事实）：目标目录可能尚不存在，先 mkdir -p 目标目录 → git init -b main → 写 .gitignore/README → '
      + 'git add + commit 初始提交（tdd 声明用 { skipped: { reason: "greenfield scaffold" } }）→ 再按既有 git worktree/branch → 改代码 → commit → push(feature) 流程；'
      + 'D 卡正文的 GREENFIELD=1 由系统按本绑定注入，不要自行书写或改写；目标目录已有 .git 时跳过建仓前置并在完成摘要注明声明与事实不符。',
      [`spec:${taskChain.specCardId}`],
      'system',
    )]
    : [];
  // The pending publication projection is keyed by requestId, not by taskId.
  // A resumed publication still knows its page path and step from it, so the
  // W3 does not have to re-derive them or publish blind.
  const publicationEvent = role === 'w2' || role === 'w3'
    ? [...state.events].reverse().find(event => event.chainId === task.chainId && event.taskId === task.id
      && (event.kind === 'contract/publication-checkpoint' || event.kind === 'contract/publication-recorded'))
    : undefined;
  const eventPublication = publicationEvent && isRecord(publicationEvent.payload['publication'])
    ? publicationEvent.payload['publication'] : null;
  const requestId = text(eventPublication?.['requestId']);
  const pendingPublication = publicationEvent?.kind === 'contract/publication-checkpoint' && requestId
    ? state.contracts?.pendingPublications.get(requestId) : undefined;
  const matchingPending = pendingPublication && pendingPublication.taskId === task.id && pendingPublication.phase === role
    ? pendingPublication : undefined;
  const recordedPublication = publicationEvent?.kind === 'contract/publication-recorded'
    ? state.contracts?.publications.get(task.id) : undefined;
  const matchingRecorded = recordedPublication?.phase === role ? recordedPublication : undefined;
  if (role === 'w2' || role === 'w3') {
    const page = matchingPending?.pagePath ?? matchingRecorded?.pagePath
      ?? state.handoffs.get(task.parents[0] ?? '')?.metadata['page_path'];
    bindings.push(pathBinding(page));
  }
  if (role === 'w3') {
    const accepted = acceptedDelivery && 'review' in acceptedDelivery ? acceptedDelivery.review : null;
    bindings.push({
      name: 'acceptedReview',
      status: accepted ? 'bound' : 'missing',
      ...(accepted ? { value: `review:${accepted.reviewTaskId}` } : {}),
    });
  }
  if (role === 'w2' || role === 'w3') {
    const checkpoint = matchingPending
      ? `${matchingPending.step}:${matchingPending.contentDigest}`
      : matchingRecorded ? `verified:${matchingRecorded.contentDigest}` : null;
    bindings.push({ name: 'publicationCheckpoint', status: checkpoint ? 'bound' : 'missing',
      ...(checkpoint ? { value: checkpoint } : {}) });
    const writtenEvent = matchingPending && [...state.events].reverse().find(event => {
      if (event.chainId !== task.chainId || event.taskId !== task.id || event.kind !== 'contract/publication-checkpoint') return false;
      const value = event.payload['publication'];
      return isRecord(value) && value['requestId'] === matchingPending.requestId
        && value['taskId'] === task.id && value['phase'] === role && value['step'] === 'written'
        && value['pagePath'] === matchingPending.pagePath && value['contentDigest'] === matchingPending.contentDigest
        && canonicalDigest(value['sourceRefs']) === canonicalDigest(matchingPending.sourceRefs);
    });
    const written = writtenEvent && isRecord(writtenEvent.payload['publication'])
      && isRecord(writtenEvent.payload['publication']['result']) ? writtenEvent.payload['publication']['result'] : null;
    const durableResult = matchingPending && written && written['path'] === matchingPending.pagePath
      && written['sha256'] === matchingPending.contentDigest && written['complete'] === true ? written : null;
    const result = matchingPending?.step === 'uncertain' ? durableResult : matchingPending?.result;
    if (result) bindings.push({ name: 'publicationResult', status: 'bound',
      value: `path=${result['path']}; sha256=${result['sha256']}; complete=${result['complete']}` });
    if (matchingPending?.step === 'uncertain' && matchingPending.result) {
      bindings.push({ name: 'publicationDiagnostic', status: 'bound',
        value: `path=${matchingPending.result.path}; sha256=${matchingPending.result.sha256}; complete=${matchingPending.result.complete}` });
    }
  }
  if (reviewTarget && 'target' in reviewTarget) {
    // The label names the review kind and target task. The exact versioned refs
    // stay in `deliveryContext.currentTarget`, which is what the PT/DT receiver
    // validates against; the binding is a prompt label, not the authority.
    bindings.push({
      name: 'reviewTarget',
      status: 'bound',
      value: `${reviewTarget.target.kind}:${reviewTarget.target.taskId}`,
    });
  }
  const reworkReviewTask = role === 'p' && task.reworkReviewTaskId
    ? state.tasks.get(task.reworkReviewTaskId) : undefined;
  const reworkReview = reworkReviewTask ? contracts.reviews.get(reworkReviewTask.id) : undefined;
  const reworkSource = task.reworkOfTaskId ? state.tasks.get(task.reworkOfTaskId) : undefined;
  const reviewedTaskId = reworkReviewTask?.reworkOfTaskId ?? reworkReviewTask?.parents[0];
  const reworkRoot = reworkSource ? verifiedPLineageRoot(state, reworkSource, task.chainId) : null;
  const lastReviewEvent = reworkReviewTask && [...state.events].reverse().find(event => event.taskId === reworkReviewTask.id
    && (event.kind === 'review/passed' || event.kind === 'review/failed' || event.kind === 'review/gave-up' || event.kind === 'review/waived'));
  const reworkCreated = !task.replacementOfTaskId
    ? state.events.find(event => event.taskId === task.id && event.kind === 'task/created') : undefined;
  const validReworkReview = reworkReviewTask?.chainId === task.chainId
    && reworkReviewTask.assignee === 'pt' && reworkReviewTask.mode === 'review-plan' && completedBefore(state, reworkReviewTask, reworkCreated, reworkCreated)
    && reworkReview?.reviewTaskId === reworkReviewTask.id && reworkReview.reasonKind === 'plan-failure'
    && reworkReview.result.complete === true && reworkReview.target.kind === 'plan'
    && reworkSource?.chainId === task.chainId && reworkSource.assignee === 'p' && reworkSource.mode === 'openspec' && completedBefore(state, reworkSource, lastReviewEvent, reworkCreated)
    && reworkSource.id === reworkReview.target.taskId && reviewedTaskId === reworkSource.id
    && !!reworkRoot && lastReviewEvent?.kind === 'review/failed' && lastReviewEvent.chainId === task.chainId
    && lastReviewEvent.author === 'system' && lastReviewEvent.payload['reviewTaskId'] === reworkReviewTask.id
    && lastReviewEvent.payload['targetTaskId'] === reworkRoot.id
    && reworkCreated?.chainId === task.chainId && reworkCreated.author === 'system' && reworkCreated.seq > lastReviewEvent.seq
    && reworkCreated.payload['reworkOfTaskId'] === reworkSource.id && reworkCreated.payload['reworkReviewTaskId'] === reworkReviewTask.id;
  const reworkProposal = validReworkReview && reworkReview?.target.kind === 'plan'
    ? planProposalForReviewTarget(contracts, task.chainId, reworkReview.target) : null;
  const view: RoleContractView = {
    role,
    scenario: scenarioFor(task, state, resumeOverride),
    chainId: task.chainId,
    taskId: task.id,
    contractVersion: 'v2',
    task: [entry(`task:${task.id}:title`, task.title, [`task:${task.id}`], 'system')],
    basis: [
      entry(
        `policy:${resolved.value.policy.ref.id}`,
        ['p', 'pt', 'w2', 'd', 'dt', 'w3'].includes(role)
          ? `Approved active policy ref=${resolved.value.policy.ref.id}@${resolved.value.policy.ref.revision} digest=${resolved.value.policy.ref.digest}; `
            + renderContractBasisBody(role, resolved.value.policy.body, {
              extra: (role === 'd' || role === 'dt') && !resolved.value.policy.body.runnerConstraintKinds
                ? resolved.value.policy.body.runnerConstraints.map((_, index) => `runnerConstraintEffectiveKinds[${index}]=user-requirement (default)`).join(' ')
                : '',
            })
          : 'Approved active policy',
        resolved.value.policy.sourceRefs,
        'user',
      ),
      ...(role === 'pt' && proposedPlan
        ? [entry(
          `plan:${proposedPlan.plan.ref.id}`,
          `Proposed plan (not yet adopted) ref=${proposedPlan.plan.ref.id}@${proposedPlan.plan.ref.revision} digest=${proposedPlan.plan.ref.digest}; `
            + renderContractBasisBody(role, proposedPlan.plan.body),
          [`task:${proposedPlan.producerTaskId}`, `policy:${proposedPlan.plan.body.policyRef.id}`, `plan:${proposedPlan.plan.ref.id}`],
          'agent',
        )]
        : resolved.value.plan
          ? [entry(
            `plan:${resolved.value.plan.ref.id}`,
            ['p', 'w2', 'd', 'dt', 'w3'].includes(role)
              ? `Adopted active plan ref=${resolved.value.plan.ref.id}@${resolved.value.plan.ref.revision} digest=${resolved.value.plan.ref.digest}; `
                + renderContractBasisBody(role, resolved.value.plan.body)
              : 'Adopted active plan',
            resolved.value.plan.sourceRefs,
            'agent',
          )]
          : []),
      ...(role === 'p' && task.reworkReviewTaskId ? [reworkProposal
        ? entry(
          `reviewed-proposal:${reworkProposal.plan.ref.id}`,
          resolved.value.plan && sameRef(reworkProposal.plan.ref, resolved.value.plan.ref)
            ? `Proposal reviewed by linked PT ref=${reworkProposal.plan.ref.id}@${reworkProposal.plan.ref.revision} digest=${reworkProposal.plan.ref.digest}; same as current adopted plan above`
            : `Proposal reviewed by linked PT (not asserted as active) ref=${reworkProposal.plan.ref.id}@${reworkProposal.plan.ref.revision} digest=${reworkProposal.plan.ref.digest}; `
              + renderContractBasisBody(role, reworkProposal.plan.body),
          [`task:${reworkProposal.producerTaskId}`, `task:${task.reworkReviewTaskId}`, ...reworkProposal.plan.sourceRefs],
          'system',
        )
        : entry('reviewed-proposal:unknown', 'Reviewed proposal=unknown; current rework review target could not be resolved; do not guess.', [`task:${task.reworkReviewTaskId}`], 'system', 'unknown')]
        : []),
      ...greenfieldBasis,
      ...(tddOrderAssessment ? [tddOrderAssessment] : []),
      ...dPlanFacts.basis,
    ],
    delivery: role === 'dt' ? dtExecutionEntries : role === 'w3' ? acceptedReviews : [],
    upstream: task.parents.flatMap(parentId => {
      const parent = state.tasks.get(parentId);
      return parent ? [entry(`task:${parent.id}`, `${parent.assignee}/${parent.mode}: ${parent.title}`, [`task:${parent.id}`], 'system')] : [];
    }),
    references: [
      resolved.value.policy.ref.id,
      ...(resolved.value.plan ? [resolved.value.plan.ref.id] : []),
      ...(reviewTarget && 'refs' in reviewTarget ? reviewTarget.refs : []),
      ...(acceptedDelivery?.refs ?? []),
      `task:${task.id}`,
    ],
    issues: issuesAndRevisions.issues,
    bindings,
    errorRoutes: [
      { condition: 'missing-binding', reasonCode: 'contract-context-unavailable', owner: 'system', machineCheck: 'bindings.noneMissing', nextAction: '如实报告当前缺失的绑定事实，不要自行决定状态；状态由服务端判定' },
      { condition: 'stale-target', reasonCode: 'review-target-stale', owner: 'system', machineCheck: 'reviewTarget.current', nextAction: '重读当前计划与交付绑定，如实报告当前事实，不要自行决定状态；状态由服务端判定' },
      // 执行事实只由系统闸记录证明：合同里的 runs/assessments 是唯一执行证据来源，
      // 角色自报的退出码、测试数或 handoff 摘要都不是命令已运行的证明。
      ...((role === 'd' || role === 'dt')
        ? [{
            condition: 'execution-evidence-unavailable',
            reasonCode: 'execution-evidence-unavailable',
            owner: 'system' as const,
            machineCheck: 'contractRunsOrAssessments.recorded',
            nextAction: '只有系统闸记录（contract runs/assessments）能证明命令已运行；如实报告当前事实，不要自行决定状态；不以自报退出码、测试数或 handoff 摘要充当执行证明',
          }]
        : []),
      ...(role === 'dt'
        ? [{
            condition: 'target-branch-unresolved',
            reasonCode: 'target-branch-unresolved',
            owner: 'human-decision' as const,
            machineCheck: 'approvedTargetBranch.bound',
            nextAction: '当前目标未解析出已批准分支，如实报告并请求人工补充分支，不要自行决定状态；不得猜测',
          }]
        : []),
      ...(role === 'w3'
        ? [{ condition: 'publication-blocked', reasonCode: 'publication-blocked', owner: 'system' as const, machineCheck: 'acceptedReviewAndPublicationCheckpoint.durable', nextAction: '缺 accepted contract D/DT review 或 durable publication checkpoint 时如实报告当前事实，不要自行决定状态；状态由服务端判定' }]
        : []),
    ],
    recovery: scenarioFor(task, state, resumeOverride) === 'resume' || task.replacementOfTaskId
      ? resolveRecoveryFacts(state, task, currentIssueRefs)[0] ?? null : null,
    revisions: {
      ...issuesAndRevisions.revisions,
      active: [
        ...issuesAndRevisions.revisions.active,
        ...(approvedRevisionBasis ? [approvedRevisionBasis] : []),
      ],
    },
    deliveryContext: context,
  };
  return { ok: true, view };
}

/**
 * A W3 stop contract is still renderable when the approved ContractIndex is absent.
 * This path states that publication and accepted-review facts are unavailable; it
 * does not synthesize a plan, review, or successful publication.
 */
export function resolveW3StopContractView(state: BoardState, task: Task, resumeOverride?: boolean): ContractViewResult {
  const chain = state.chains.get(task.chainId);
  if (!chain || chain.executionContractVersion !== 2) {
    return fail('execution-contract-v2-required', ['executionContractVersion'], 'W3 stop contract requires a v2 chain');
  }
  const parentKinds = task.parents.map(id => state.tasks.get(id)?.assignee).filter(Boolean);
  const completedParentIsD = task.parents.some(id => {
    const parent = state.tasks.get(id);
    return parent?.assignee === 'd' && parent.mode === 'execute' && parent.status === 'done';
  });
  const terminalEvent = state.events.some(event =>
    event.chainId === task.chainId && event.taskId === task.id
    && (event.kind === 'task/completed' || event.kind === 'task/blocked' || event.kind === 'task/failed'));
  if (task.assignee !== 'w' || task.mode !== 'kb'
    || (!completedParentIsD && !terminalEvent && parentKinds.length > 0
      && parentKinds.every(kind => kind !== 'd' && kind !== 'dt'))) {
    return fail('w3-task-required', ['taskId'], 'W3 stop contract requires a terminal publication task');
  }
  const context: RoleDeliveryContext = { phase: 'w3', items: [], featurePushRequired: false };
  const taskEntry = entry(`task:${task.id}:title`, task.title, [`task:${task.id}`], 'system');
  const blockedText = 'W3 publication fail-closed';
  const blocked = entry('publication-stop', blockedText, [`task:${task.id}`], 'system');
  const legacyStop = entry(
    'publication-stop-details',
    '旧 review/passed 不能替代 accepted contract D/DT review；缺少持久 checkpoint 时保留 blocked/uncertain。',
    [`task:${task.id}`],
    'system',
  );
  return {
    ok: true,
    view: {
      role: 'w3',
      scenario: scenarioFor(task, state, resumeOverride),
      chainId: task.chainId,
      taskId: task.id,
      contractVersion: 'v2',
      task: [taskEntry],
      basis: [blocked, legacyStop],
      delivery: [blocked, legacyStop],
      upstream: [],
      references: [`task:${task.id}`],
      issues: [],
      bindings: [
        { name: 'activePolicy', status: 'missing' },
        { name: 'activePlan', status: 'missing' },
        { name: 'acceptedReview', status: 'missing' },
        { name: 'publicationCheckpoint', status: 'missing' },
      ],
      errorRoutes: [{ condition: 'publication-blocked', reasonCode: 'publication-blocked', owner: 'system', machineCheck: 'acceptedReviewAndPublicationCheckpoint.durable', nextAction: '保持当前事实，等待 accepted contract review 与 durable publication checkpoint；状态由服务端判定' }],
    recovery: scenarioFor(task, state, resumeOverride) === 'resume' || task.replacementOfTaskId
      ? resolveRecoveryFacts(state, task)[0] ?? null : null,
      revisions: { active: [], pending: [] },
      deliveryContext: context,
    },
  };
}
