import { canonicalDigest, type PlanBody, type PolicyBody, type Versioned } from '../../src/domain/execution-contract.js';
import { contractFixture } from './contract-fixtures.js';
import type {
  ApprovalReceipt, ArtifactRef, RecoveryCheckpoint, Ref, RevisionCandidateRecord,
  TechnicalRecoveryRecord,
} from '../../src/domain/execution-contract.js';

export interface RevisionRequest {
  requestId: string;
  chainId: string;
  taskId: string;
  candidate: RevisionCandidateRecord;
  oldRefs: { policyRef: Ref; planRef: Ref };
  codeDigest: string;
}

export interface CandidateAmendment {
  candidateDigest: string;
  policy: Versioned<PolicyBody>;
  plan: Versioned<PlanBody>;
}

export interface RecoveryActivation {
  requestId: string;
  chainId: string;
  taskId: string;
  candidateRef: Ref;
  policyRef: Ref;
  planRef: Ref;
}

export type ActivationObservation =
  | { kind: 'not-claimed' }
  | { kind: 'claimed'; activation: RecoveryActivation }
  | { kind: 'unknown'; evidenceRef: string | null };

export interface RecoverySnapshot {
  revision: number;
  chainId: string;
  caller: { chainId: string; taskId: string; role: 'd' | 'dt' | 'user' } | null;
  taskStatus: 'running' | 'blocked' | 'ready' | 'done';
  active: { policyRef: Ref; planRef: Ref };
  codeDigest: string;
  candidates: Map<string, RevisionCandidateRecord>;
  requests: Map<string, RevisionRequest>;
  amendments: Map<string, CandidateAmendment>;
  approvals: Map<string, ApprovalReceipt>;
  consumedApprovals: Map<string, string>;
  checkpoints: Map<string, RecoveryCheckpoint>;
  technicalRecoveries: Map<string, TechnicalRecoveryRecord>;
  budgetCount: number;
}

export type RecoveryMutation =
  | { kind: 'request'; request: RevisionRequest; checkpoint: RecoveryCheckpoint }
  | { kind: 'approval'; requestId: string; approval: ApprovalReceipt; amendment: CandidateAmendment; checkpoint: RecoveryCheckpoint }
  | { kind: 'rebound'; requestId: string; policyRef: Ref; planRef: Ref; checkpoint: RecoveryCheckpoint }
  | { kind: 'ready'; requestId: string; checkpoint: RecoveryCheckpoint }
  | { kind: 'activated'; requestId: string; checkpoint: RecoveryCheckpoint }
  | { kind: 'activation-failed'; requestId: string; checkpoint: RecoveryCheckpoint };

export interface RecoveryTestPorts {
  load(): Promise<RecoverySnapshot>;
  resolveAmendment(candidate: RevisionCandidateRecord): Promise<CandidateAmendment | null>;
  compareAndSwap(expectedRevision: number, mutation: RecoveryMutation): Promise<boolean>;
  recordTechnicalRecovery(expectedRevision: number, record: TechnicalRecoveryRecord): Promise<boolean>;
  readActivationStatus(request: RecoveryActivation): Promise<ActivationObservation>;
  activate(request: RecoveryActivation, signal?: AbortSignal): Promise<{ claimed: boolean; errorRef?: string; pending?: boolean }>;
}

const hash = (value: unknown): string => canonicalDigest(value);
const ref = (id: string, revision: number, digest: string): Ref => ({ id, revision, digest });
const artifact: ArtifactRef = {
  path: 'candidates/revision-1.json',
  sha256: hash({ candidate: 'revision-1' }),
  mediaType: 'application/json',
  complete: true,
};

export function recoveryFixture() {
  const chainId = 'chain-recovery';
  const taskId = 'task-d-recovery';
  const base = contractFixture();
  const policy = structuredClone(base.policy);
  const plan = structuredClone(base.plan);
  const policyRef = policy.ref;
  const planRef = plan.ref;
  const nextPolicyRef = policy.ref;
  const nextPlanBody: PlanBody = {
    ...plan.body,
    items: [{ ...plan.body.items[0]!, argv: [...plan.body.items[0]!.argv, '--recovery'] }],
  };
  const nextPlanRef = ref(plan.ref.id, plan.ref.revision + 1, canonicalDigest(nextPlanBody));
  const nextPlan: Versioned<PlanBody> = {
    ref: nextPlanRef, body: nextPlanBody, previous: plan.ref,
    sourceRefs: [`artifact:${artifact.sha256}`],
  };
  const codeDigest = hash({ source: 'before' });
  const candidate: RevisionCandidateRecord = {
    id: 'candidate-revision-1',
    ref: ref('candidate-revision-1', 1, hash({ amendment: 'exact' })),
    artifact,
    requestingTaskId: taskId,
    policyRef,
    planRef,
    codeDigest,
  };
  const approval: ApprovalReceipt = {
    id: 'approval-revision-1',
    requestId: 'approval-request-revision-1',
    candidateDigest: candidate.ref.digest,
    context: { kind: 'amendment', chainId, taskId, policyRef, planRef, codeDigest },
    decision: 'approved',
    source: 'userQuestions',
    answeredAt: 100,
  };
  const initial: RecoverySnapshot = {
    revision: 0,
    chainId,
    caller: { chainId, taskId, role: 'd' },
    taskStatus: 'running',
    active: { policyRef, planRef },
    codeDigest,
    candidates: new Map([[candidate.id, structuredClone(candidate)]]),
    requests: new Map(),
    amendments: new Map([[candidate.id, {
      candidateDigest: candidate.ref.digest,
      policy,
      plan: nextPlan,
    }]]),
    approvals: new Map(),
    consumedApprovals: new Map(),
    checkpoints: new Map(),
    technicalRecoveries: new Map(),
    budgetCount: 2,
  };
  let state = initial;
  let activation: { claimed: boolean; errorRef?: string; pending?: boolean } = { claimed: true };
  let activationCalls = 0;
  let activationEffects = 0;
  let activationStatusOverride: ActivationObservation | null = null;
  let failNextActivationCheckpoint = false;
  let activationStatusReads = 0;
  const activationStatusByRequest = new Map<string, RecoveryActivation>();
  const activationResults = new Map<string, { claimed: boolean; errorRef?: string; pending?: boolean }>();
  let afterMutation: ((mutation: RecoveryMutation) => void) | null = null;
  const history: RecoveryMutation[] = [];
  const technicalHistory: TechnicalRecoveryRecord[] = [];
  const activationRequests: RecoveryActivation[] = [];
  const activationStatusRequests: RecoveryActivation[] = [];
  const ports: RecoveryTestPorts = {
    async load() { return structuredClone(state); },
    async resolveAmendment(value) {
      const amendment = state.amendments.get(value.id);
      return amendment ? structuredClone(amendment) : null;
    },
    async compareAndSwap(expectedRevision, mutation) {
      if (expectedRevision !== state.revision) return false;
      if (mutation.kind === 'activated' && failNextActivationCheckpoint) {
        failNextActivationCheckpoint = false;
        return false;
      }
      const next = structuredClone(state);
      if (mutation.kind === 'request') {
        const prior = next.requests.get(mutation.request.candidate.id);
        if (prior) return hash(prior) === hash(mutation.request);
        if (next.taskStatus !== 'running' || next.caller?.role !== 'd') return false;
        next.requests.set(mutation.request.candidate.id, structuredClone(mutation.request));
        next.candidates.set(mutation.request.candidate.id, structuredClone(mutation.request.candidate));
        next.checkpoints.set(mutation.checkpoint.requestId, structuredClone(mutation.checkpoint));
        next.taskStatus = 'blocked';
      } else {
        const request = [...next.requests.values()].find(value => value.requestId === mutation.requestId);
        if (!request) return false;
        const prior = next.checkpoints.get(mutation.requestId);
        if (prior && prior.step === mutation.checkpoint.step) return hash(prior) === hash(mutation.checkpoint);
        if (mutation.kind === 'approval') {
          if (prior?.step !== 'requested' || next.consumedApprovals.has(mutation.approval.id)) return false;
          next.approvals.set(mutation.approval.id, structuredClone(mutation.approval));
          next.consumedApprovals.set(mutation.approval.id, canonicalDigest(mutation.approval));
          next.active = { policyRef: structuredClone(mutation.amendment.policy.ref), planRef: structuredClone(mutation.amendment.plan.ref) };
        } else if (mutation.kind === 'rebound') {
          if (prior?.step !== 'approved') return false;
          if (hash(next.active) !== hash({ policyRef: mutation.policyRef, planRef: mutation.planRef })) return false;
          next.taskStatus = 'ready';
        } else if (mutation.kind === 'ready') {
          if (prior?.step !== 'rebound' || next.taskStatus !== 'ready') return false;
        } else if (mutation.kind === 'activated') {
          if (prior?.step !== 'ready' || next.taskStatus !== 'ready') return false;
          next.taskStatus = 'running';
        } else if (mutation.kind === 'activation-failed') {
          if (prior?.step !== 'ready' || next.taskStatus !== 'ready') return false;
        }
        next.checkpoints.set(mutation.requestId, structuredClone(mutation.checkpoint));
      }
      next.revision += 1;
      history.push(structuredClone(mutation));
      state = next;
      afterMutation?.(structuredClone(mutation));
      return true;
    },
    async recordTechnicalRecovery(expectedRevision, record) {
      if (expectedRevision !== state.revision) return false;
      const prior = state.technicalRecoveries.get(record.rootId);
      if (prior && hash(prior) === hash(record)) return true;
      const technicalRecoveries = new Map(state.technicalRecoveries);
      technicalRecoveries.set(record.rootId, structuredClone(record));
      state = { ...state, revision: state.revision + 1, technicalRecoveries };
      technicalHistory.push(structuredClone(record));
      return true;
    },
    async readActivationStatus(request) {
      activationStatusReads += 1;
      activationStatusRequests.push(structuredClone(request));
      if (activationStatusOverride) return structuredClone(activationStatusOverride);
      const active = activationStatusByRequest.get(request.requestId);
      return active ? { kind: 'claimed', activation: structuredClone(active) } : { kind: 'not-claimed' };
    },
    async activate(request, signal) {
      activationCalls += 1;
      activationRequests.push(structuredClone(request));
      if (signal?.aborted) return { claimed: false, errorRef: 'activation-cancelled' };
      const prior = activationResults.get(request.requestId);
      if (prior) return structuredClone(prior);
      const result = structuredClone(activation);
      activationResults.set(request.requestId, result);
      if (result.claimed) {
        activationEffects += 1;
        activationStatusByRequest.set(request.requestId, structuredClone(request));
      }
      return result;
    },
  };

  return {
    chainId, taskId, policyRef, planRef, nextPolicyRef, nextPlanRef,
    codeDigest, candidate, approval, ports, history, technicalHistory, activationRequests, activationStatusRequests,
    get state() { return structuredClone(state); },
    setCaller(value: RecoverySnapshot['caller']) { state = { ...state, caller: value }; },
    setTaskStatus(value: RecoverySnapshot['taskStatus']) { state = { ...state, taskStatus: value }; },
    setActive(value: RecoverySnapshot['active']) { state = { ...state, active: structuredClone(value) }; },
    setCodeDigest(value: string) { state = { ...state, codeDigest: value }; },
    setCandidate(value: RevisionCandidateRecord) {
      const candidates = new Map(state.candidates);
      candidates.set(value.id, structuredClone(value));
      state = { ...state, candidates };
    },
    setAmendment(candidateId: string, amendment: CandidateAmendment | null) {
      const amendments = new Map(state.amendments);
      if (amendment) amendments.set(candidateId, structuredClone(amendment));
      else amendments.delete(candidateId);
      state = { ...state, amendments };
    },
    setActivation(value: { claimed: boolean; errorRef?: string; pending?: boolean }) { activation = structuredClone(value); },
    setActivationStatus(value: ActivationObservation | null) { activationStatusOverride = value ? structuredClone(value) : null; },
    failNextActivationCheckpoint() { failNextActivationCheckpoint = true; },
    setCheckpoint(candidateId: string, value: RecoveryCheckpoint | null) {
      const checkpoints = new Map(state.checkpoints);
      const key = `revision:${candidateId}`;
      if (value) checkpoints.set(key, structuredClone(value));
      else checkpoints.delete(key);
      state = { ...state, checkpoints };
    },
    setAfterMutation(hook: ((mutation: RecoveryMutation) => void) | null) { afterMutation = hook; },
    get activationCalls() { return activationCalls; },
    get activationEffects() { return activationEffects; },
    get activationStatusReads() { return activationStatusReads; },
  };
}

