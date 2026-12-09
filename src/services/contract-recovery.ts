import type {
  ApprovalReceipt, PlanBody, PolicyBody, RecoveryCheckpoint, Ref, RevisionCandidateRecord, TechnicalRecoveryRecord, Versioned,
} from '../domain/execution-contract.js';
import type { OperationResult } from '../domain/execution-contract.js';
import { canonicalDigest } from '../domain/execution-contract.js';
import { validatePlan, validatePolicy } from '../domain/contract-policy.js';

export interface RecoveryRequest {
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
  requests: Map<string, RecoveryRequest>;
  amendments: Map<string, CandidateAmendment>;
  approvals: Map<string, ApprovalReceipt>;
  /** Approval id -> canonical digest of the exact consumed ApprovalReceipt. */
  consumedApprovals: Map<string, string>;
  checkpoints: Map<string, RecoveryCheckpoint>;
  technicalRecoveries: Map<string, TechnicalRecoveryRecord>;
  budgetCount: number;
}

export type RecoveryMutation =
  | { kind: 'request'; request: RecoveryRequest; checkpoint: RecoveryCheckpoint }
  | { kind: 'approval'; requestId: string; approval: ApprovalReceipt; amendment: CandidateAmendment; checkpoint: RecoveryCheckpoint }
  | { kind: 'rebound'; requestId: string; policyRef: Ref; planRef: Ref; checkpoint: RecoveryCheckpoint }
  | { kind: 'ready'; requestId: string; checkpoint: RecoveryCheckpoint }
  | { kind: 'activated'; requestId: string; checkpoint: RecoveryCheckpoint }
  | { kind: 'activation-failed'; requestId: string; checkpoint: RecoveryCheckpoint };

export interface ContractRecoveryPorts {
  load(): Promise<RecoverySnapshot>;
  resolveAmendment(candidate: RevisionCandidateRecord): Promise<CandidateAmendment | null>;
  compareAndSwap(expectedRevision: number, mutation: RecoveryMutation): Promise<boolean>;
  recordTechnicalRecovery(expectedRevision: number, record: TechnicalRecoveryRecord): Promise<boolean>;
  readActivationStatus(request: RecoveryActivation): Promise<ActivationObservation>;
  /** The host adapter must use requestId as its durable activation idempotency key. */
  activate(request: RecoveryActivation, signal?: AbortSignal): Promise<RecoveryActivationResult>;
}

export type RecoveryActivationResult =
  | { claimed: true }
  | { claimed: false; errorRef?: string; pending?: boolean };

type RecoveryService = {
  requestFromD(candidate: RevisionCandidateRecord): Promise<OperationResult<RecoveryCheckpoint>>;
  approveAndResume(candidateId: string, receipt: ApprovalReceipt | null, signal?: AbortSignal): Promise<OperationResult<RecoveryCheckpoint>>;
  checkpoint(candidateId: string): Promise<RecoveryCheckpoint | null>;
  recordTechnicalFailure(record: TechnicalRecoveryRecord): Promise<OperationResult<TechnicalRecoveryRecord>>;
};

const same = (left: unknown, right: unknown): boolean => {
  try { return canonicalDigest(left) === canonicalDigest(right); } catch { return false; }
};
const consumedReceiptMatches = (state: RecoverySnapshot, receipt: ApprovalReceipt): boolean =>
  state.consumedApprovals.get(receipt.id) === canonicalDigest(receipt);

function exactObject(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const entries = Object.entries(Object.getOwnPropertyDescriptors(value));
  return Object.keys(value).sort().join(',') === [...keys].sort().join(',')
    && entries.every(([, descriptor]) => descriptor.enumerable && Object.hasOwn(descriptor, 'value'));
}

const text = (value: unknown): value is string => typeof value === 'string'
  && value.length > 0 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function validRef(value: unknown): value is Ref {
  return exactObject(value, ['id', 'revision', 'digest'])
    && text(value.id) && Number.isSafeInteger(value.revision) && Number(value.revision) > 0
    && digest(value.digest);
}

function validCandidate(value: unknown): value is RevisionCandidateRecord {
  return exactObject(value, ['id', 'ref', 'artifact', 'requestingTaskId', 'policyRef', 'planRef', 'codeDigest'])
    && text(value.id) && validRef(value.ref) && value.ref.id === value.id
    && exactObject(value.artifact, ['path', 'sha256', 'mediaType', 'complete'])
    && text(value.artifact.path) && digest(value.artifact.sha256)
    && text(value.artifact.mediaType) && value.artifact.complete === true
    && text(value.requestingTaskId) && validRef(value.policyRef) && validRef(value.planRef)
    && digest(value.codeDigest);
}

function validReceipt(value: unknown, request: RecoveryRequest): value is ApprovalReceipt {
  if (!exactObject(value, ['id', 'requestId', 'candidateDigest', 'context', 'decision', 'source', 'answeredAt'])
    || !text(value.id) || !text(value.requestId) || !digest(value.candidateDigest)
    || value.decision !== 'approved' || value.source !== 'userQuestions'
    || typeof value.answeredAt !== 'number' || !Number.isFinite(value.answeredAt) || value.answeredAt < 0
    || !exactObject(value.context, ['kind', 'chainId', 'taskId', 'policyRef', 'planRef', 'codeDigest'])) return false;
  const context = value.context;
  return context.kind === 'amendment'
    && context.chainId === request.chainId
    && context.taskId === request.taskId
    && same(context.policyRef, request.oldRefs.policyRef)
    && same(context.planRef, request.oldRefs.planRef)
    && context.codeDigest === request.codeDigest
    && value.candidateDigest === request.candidate.ref.digest;
}

function validAmendment(value: unknown, request: RecoveryRequest): value is CandidateAmendment {
  if (!exactObject(value, ['candidateDigest', 'policy', 'plan'])
    || value.candidateDigest !== request.candidate.ref.digest
    || !exactObject(value.policy, ['ref', 'body', 'previous', 'sourceRefs'])
    || !exactObject(value.plan, ['ref', 'body', 'previous', 'sourceRefs'])) return false;
  const policy = value.policy as Versioned<PolicyBody>;
  const plan = value.plan as Versioned<PlanBody>;
  const oldPolicy = request.oldRefs.policyRef;
  const oldPlan = request.oldRefs.planRef;
  if (!validRef(policy.ref) || !validRef(plan.ref)
    || !Array.isArray(policy.sourceRefs) || !policy.sourceRefs.every(text)
    || !Array.isArray(plan.sourceRefs) || !plan.sourceRefs.every(text)
    || canonicalDigest(policy.body) !== policy.ref.digest
    || canonicalDigest(plan.body) !== plan.ref.digest
    || !validatePolicy(policy.body).ok) return false;
  const policyContinues = same(policy.ref, oldPolicy)
    || (policy.ref.id === oldPolicy.id && policy.ref.revision === oldPolicy.revision + 1 && same(policy.previous, oldPolicy));
  const planContinues = plan.ref.id === oldPlan.id && plan.ref.revision === oldPlan.revision + 1
    && same(plan.previous, oldPlan);
  return policyContinues && planContinues
    && same(plan.body.policyRef, policy.ref)
    && validatePlan(plan.body, policy).ok;
}

function resultFailure<T = RecoveryCheckpoint>(
  kind: Extract<OperationResult<unknown>, { ok: false }>['kind'],
  code: string,
  nextAction: string,
  evidenceRefs: readonly string[] = [],
): OperationResult<T> {
  return { ok: false, kind, code, paths: ['recovery'], evidenceRefs, nextAction };
}

function validTechnicalRecovery(value: unknown): value is TechnicalRecoveryRecord {
  return exactObject(value, ['rootId', 'taskId', 'operation', 'attempt', 'limit', 'progressDigest', 'state', 'basisRefs', 'lastErrorRef'])
    && text(value.rootId) && text(value.taskId)
    && ['execution', 'publication', 'delegation', 'review-engine'].includes(String(value.operation))
    && Number.isSafeInteger(value.attempt) && Number(value.attempt) > 0
    && Number.isSafeInteger(value.limit) && Number(value.limit) > 0 && Number(value.attempt) <= Number(value.limit)
    && digest(value.progressDigest)
    && ['pending', 'recovered', 'exhausted'].includes(String(value.state))
    && Array.isArray(value.basisRefs) && value.basisRefs.length > 0
    && value.basisRefs.every(text) && new Set(value.basisRefs).size === value.basisRefs.length
    && (value.lastErrorRef === null || text(value.lastErrorRef))
    && (value.state !== 'exhausted' || value.attempt === value.limit)
    && (value.state !== 'pending' || value.lastErrorRef !== null);
}

function validTechnicalTransition(previous: TechnicalRecoveryRecord | undefined, next: TechnicalRecoveryRecord): boolean {
  if (!previous) return next.attempt === 1 && next.state === 'pending';
  if (previous.rootId !== next.rootId || previous.taskId !== next.taskId
    || previous.operation !== next.operation || previous.limit !== next.limit) return false;
  if (same(previous, next)) return true;
  if (previous.attempt === next.attempt) {
    return previous.state === 'pending'
      && previous.progressDigest === next.progressDigest
      && previous.lastErrorRef === next.lastErrorRef
      && same(previous.basisRefs, next.basisRefs)
      && (next.state === 'recovered' || (next.state === 'exhausted' && next.attempt === next.limit));
  }
  return previous.state === 'pending'
    && previous.attempt < previous.limit
    && next.attempt === previous.attempt + 1
    && next.state === 'pending'
    && next.progressDigest !== previous.progressDigest
    && next.lastErrorRef !== null
    && previous.basisRefs.every(ref => next.basisRefs.includes(ref));
}

function checkpointFor(request: RecoveryRequest, step: RecoveryCheckpoint['step'], errorRef: string | null = null): RecoveryCheckpoint {
  return { requestId: request.requestId, taskId: request.taskId, step, candidateRef: request.candidate.ref, errorRef };
}

function validRequest(state: RecoverySnapshot, candidateId: string, value: unknown): value is RecoveryRequest {
  if (!exactObject(value, ['requestId', 'chainId', 'taskId', 'candidate', 'oldRefs', 'codeDigest'])
    || !validCandidate(value.candidate) || value.candidate.id !== candidateId
    || !text(value.requestId) || value.requestId !== `revision:${candidateId}`
    || !text(value.chainId) || value.chainId !== state.chainId
    || !text(value.taskId) || value.taskId !== value.candidate.requestingTaskId
    || !exactObject(value.oldRefs, ['policyRef', 'planRef'])
    || !validRef(value.oldRefs.policyRef) || !validRef(value.oldRefs.planRef)
    || !digest(value.codeDigest) || value.codeDigest !== value.candidate.codeDigest) return false;
  return same(value.oldRefs, { policyRef: value.candidate.policyRef, planRef: value.candidate.planRef })
    && same(state.candidates.get(candidateId), value.candidate);
}

function validCheckpoint(value: unknown, request: RecoveryRequest): value is RecoveryCheckpoint {
  if (!exactObject(value, ['requestId', 'taskId', 'step', 'candidateRef', 'errorRef'])
    || value.requestId !== request.requestId || value.taskId !== request.taskId
    || !['requested', 'approved', 'rebound', 'ready', 'activated', 'activation-failed'].includes(String(value.step))
    || !validRef(value.candidateRef) || !same(value.candidateRef, request.candidate.ref)) return false;
  return value.step === 'activation-failed' ? text(value.errorRef) : value.errorRef === null;
}

function validRecoveryActivation(value: unknown): value is RecoveryActivation {
  return exactObject(value, ['requestId', 'chainId', 'taskId', 'candidateRef', 'policyRef', 'planRef'])
    && text(value.requestId) && text(value.chainId) && text(value.taskId)
    && validRef(value.candidateRef) && validRef(value.policyRef) && validRef(value.planRef);
}

function validActivationObservation(value: unknown): value is ActivationObservation {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('kind' in value)) return false;
  const observation = value as { kind?: unknown; activation?: unknown; evidenceRef?: unknown };
  if (observation.kind === 'not-claimed') return exactObject(value, ['kind']);
  if (observation.kind === 'claimed') return exactObject(value, ['kind', 'activation']) && validRecoveryActivation(observation.activation);
  return observation.kind === 'unknown'
    && exactObject(value, ['kind', 'evidenceRef'])
    && (observation.evidenceRef === null || text(observation.evidenceRef));
}

function activationFor(request: RecoveryRequest, amendment: CandidateAmendment): RecoveryActivation {
  return {
    requestId: request.requestId, chainId: request.chainId, taskId: request.taskId,
    candidateRef: request.candidate.ref, policyRef: amendment.policy.ref, planRef: amendment.plan.ref,
  };
}

function contextMatchesRequest(state: RecoverySnapshot, request: RecoveryRequest, step: RecoveryCheckpoint['step'], amendment?: CandidateAmendment): boolean {
  const rebound = ['approved', 'rebound', 'ready', 'activated', 'activation-failed'].includes(step);
  const expected = rebound && amendment
    ? { policyRef: amendment.policy.ref, planRef: amendment.plan.ref }
    : request.oldRefs;
  return state.chainId === request.chainId
    && same(state.active, expected)
    && state.codeDigest === request.codeDigest;
}

function authorizedD(state: RecoverySnapshot, candidate: RevisionCandidateRecord): boolean {
  return state.caller?.role === 'd'
    && state.caller.chainId === state.chainId
    && state.caller.taskId === candidate.requestingTaskId
    && state.chainId.length > 0;
}

function cancelled(): OperationResult<RecoveryCheckpoint> {
  return resultFailure('needs-approval', 'recovery-cancelled', 'Keep the task blocked and resume only with a current explicit approval');
}

export function createContractRecovery(ports: ContractRecoveryPorts): RecoveryService {
  async function requestFromD(candidate: RevisionCandidateRecord): Promise<OperationResult<RecoveryCheckpoint>> {
    try {
      if (!validCandidate(candidate)) return resultFailure('correctable', 'invalid-revision-candidate', 'Provide a complete revision candidate with references only');
      const state = await ports.load();
      if (!authorizedD(state, candidate)) return resultFailure('correctable', 'caller-not-bound-d', 'Request revision from the D task bound to this chain');
      const storedCandidate = state.candidates.get(candidate.id);
      if (!storedCandidate || !same(storedCandidate, candidate)) return resultFailure('needs-evidence', 'candidate-not-current', 'Reload the stored candidate and its source evidence');

      const requestId = `revision:${candidate.id}`;
      const existing = state.requests.get(candidate.id);
      if (existing) {
        if (!validRequest(state, candidate.id, existing) || !same(existing.candidate, candidate)) {
          return resultFailure('needs-evidence', 'candidate-id-content-conflict', 'Create a new candidate ID with complete current evidence');
        }
        const checkpoint = state.checkpoints.get(requestId);
        if (!validCheckpoint(checkpoint, existing)) {
          return resultFailure('needs-evidence', 'requested-checkpoint-invalid', 'Restore the exact candidate-linked request checkpoint before resuming');
        }
        return { ok: true, value: structuredClone(checkpoint) };
      }
      if (state.taskStatus !== 'running') return resultFailure('correctable', 'd-task-not-running', 'Only the active D task can request a formal plan amendment');
      if (!same(state.active, { policyRef: candidate.policyRef, planRef: candidate.planRef })
        || state.codeDigest !== candidate.codeDigest) {
        return resultFailure('needs-evidence', 'candidate-context-stale', 'Rebuild the candidate from current policy, plan, and code evidence');
      }

      const request: RecoveryRequest = {
        requestId, chainId: state.chainId, taskId: candidate.requestingTaskId,
        candidate: structuredClone(candidate), oldRefs: structuredClone(state.active), codeDigest: state.codeDigest,
      };
      const checkpoint = checkpointFor(request, 'requested');
      const committed = await ports.compareAndSwap(state.revision, { kind: 'request', request, checkpoint });
      if (!committed) {
        const latest = await ports.load();
        const prior = latest.requests.get(candidate.id);
        const priorCheckpoint = latest.checkpoints.get(requestId);
        if (prior && validRequest(latest, candidate.id, prior) && same(prior, request)
          && validCheckpoint(priorCheckpoint, prior)) return { ok: true, value: structuredClone(priorCheckpoint) };
        return resultFailure('technical-fault', 'request-cas-conflict', 'Reload the chain and retry the same candidate ID');
      }
      return { ok: true, value: checkpoint };
    } catch {
      return resultFailure('technical-fault', 'request-storage-failed', 'Keep D blocked and recover the durable revision request');
    }
  }

  async function observeActivation(request: RecoveryActivation): Promise<ActivationObservation | null> {
    try {
      const observation = await ports.readActivationStatus(request);
      return validActivationObservation(observation) ? observation : null;
    } catch {
      return null;
    }
  }

  async function persistActivated(
    request: RecoveryRequest,
    receipt: ApprovalReceipt,
    amendment: CandidateAmendment,
  ): Promise<OperationResult<RecoveryCheckpoint>> {
    const state = await ports.load();
    const storedRequest = state.requests.get(request.candidate.id);
    const checkpoint = state.checkpoints.get(request.requestId);
    if (!validRequest(state, request.candidate.id, storedRequest) || !same(storedRequest, request)
      || !validCheckpoint(checkpoint, request)
      || !same(state.approvals.get(receipt.id), receipt) || !consumedReceiptMatches(state, receipt)
      || !contextMatchesRequest(state, request, checkpoint.step, amendment)) {
      return resultFailure('needs-evidence', 'activation-context-changed', 'Reconcile the actual claim with the current request, approval, task, and contract refs');
    }
    if (checkpoint.step === 'activated') {
      const expectedActivation = activationFor(request, amendment);
      const observation = await observeActivation(expectedActivation);
      if (observation?.kind === 'claimed' && same(observation.activation, expectedActivation)) {
        return { ok: true, value: structuredClone(checkpoint) };
      }
      return resultFailure('needs-evidence', 'activated-task-state-mismatch', 'Reconcile the persisted activation checkpoint with the durable claim and subsequent task events');
    }
    if (checkpoint.step !== 'ready' || (state.taskStatus !== 'ready' && state.taskStatus !== 'running')) {
      return resultFailure('needs-evidence', 'activation-not-ready', 'Keep the task stopped until its actual claim and ready checkpoint agree');
    }
    const next = checkpointFor(request, 'activated');
    const committed = await ports.compareAndSwap(state.revision, { kind: 'activated', requestId: request.requestId, checkpoint: next });
    if (committed) return { ok: true, value: next };

    const latest = await ports.load();
    const latestRequest = latest.requests.get(request.candidate.id);
    const latestCheckpoint = latest.checkpoints.get(request.requestId);
    if (validRequest(latest, request.candidate.id, latestRequest) && same(latestRequest, request)
      && validCheckpoint(latestCheckpoint, request) && latestCheckpoint.step === 'activated'
      && latest.taskStatus === 'running' && same(latest.approvals.get(receipt.id), receipt)
      && consumedReceiptMatches(latest, receipt)
      && contextMatchesRequest(latest, request, 'activated', amendment)) {
      return { ok: true, value: structuredClone(latestCheckpoint) };
    }
    return resultFailure('technical-fault', 'activation-checkpoint-conflict', 'Claim may already exist; read actual activation status before any retry');
  }

  async function approveAndResume(
    candidateId: string,
    receipt: ApprovalReceipt | null,
    signal?: AbortSignal,
  ): Promise<OperationResult<RecoveryCheckpoint>> {
    const requestId = `revision:${candidateId}`;
    try {
      if (signal?.aborted) return cancelled();
      let state = await ports.load();
      const request = state.requests.get(candidateId);
      if (!validRequest(state, candidateId, request) || request.requestId !== requestId) {
        return resultFailure('needs-evidence', 'revision-request-invalid', 'Restore the exact D request, candidate, and chain/task binding');
      }
      let checkpoint = state.checkpoints.get(requestId);
      if (!validCheckpoint(checkpoint, request)) {
        return resultFailure('needs-evidence', 'recovery-checkpoint-invalid', 'Restore the exact request/task/candidate-linked durable checkpoint');
      }
      const amendment = await ports.resolveAmendment(request.candidate);
      if (!validAmendment(amendment, request)) return resultFailure('needs-evidence', 'candidate-amendment-invalid', 'Rebuild the complete candidate policy and plan artifacts');

      const storedReceipts = [...state.approvals.entries()]
        .filter(([id, value]) => id === value.id && validReceipt(value, request))
        .map(([, value]) => value);
      if (storedReceipts.length > 1) return resultFailure('needs-evidence', 'multiple-candidate-approvals', 'Reconcile duplicate approval records before recovery');
      let storedReceipt: ApprovalReceipt | undefined = storedReceipts[0];
      if (storedReceipt && !consumedReceiptMatches(state, storedReceipt)) {
        return resultFailure('needs-evidence', 'approval-not-consumed', 'Reconcile the approval record before continuing recovery');
      }
      if (storedReceipt && receipt && !same(storedReceipt, receipt)) {
        return resultFailure('needs-approval', 'approval-receipt-conflict', 'Use the original approval receipt or submit a new candidate');
      }
      if (checkpoint.step !== 'requested' && !storedReceipt) {
        return resultFailure('needs-evidence', 'approval-record-missing', 'Restore the original consumed approval before resuming');
      }
      if (checkpoint.step === 'activated') {
        if (!contextMatchesRequest(state, request, checkpoint.step, amendment)) {
          return resultFailure('needs-evidence', 'recovery-context-stale', 'Reconcile changed code or contract context before reporting activation');
        }
        const expectedActivation = activationFor(request, amendment);
        const observation = await observeActivation(expectedActivation);
        if (!observation) return resultFailure('needs-evidence', 'activation-status-unavailable', 'Read and verify the actual claim before accepting the activated checkpoint');
        if (observation.kind === 'unknown') {
          return resultFailure('needs-evidence', 'activation-status-unknown', 'Keep the checkpoint unresolved until the task claim can be read', observation.evidenceRef ? [observation.evidenceRef] : []);
        }
        if (observation.kind !== 'claimed' || !same(observation.activation, expectedActivation)) {
          return resultFailure('needs-evidence', 'activated-state-unconfirmed', 'Reconcile the checkpoint with the exact task/session activation');
        }
        return { ok: true, value: structuredClone(checkpoint) };
      }
      if (checkpoint.step === 'activation-failed') {
        if (!contextMatchesRequest(state, request, checkpoint.step, amendment)) {
          return resultFailure('needs-evidence', 'recovery-context-stale', 'Reconcile changed code or contract context before retrying activation');
        }
        return resultFailure('technical-fault', 'activation-failed', 'Recover the actual task claim before recording a new activation attempt', [checkpoint.errorRef ?? '']);
      }
      if (!storedReceipt) {
        if (!receipt) return resultFailure('needs-approval', 'approval-required', 'Keep the task blocked until the main session approves this exact candidate');
        if (!validReceipt(receipt, request)) return resultFailure('needs-approval', 'approval-context-mismatch', 'Request approval again for the exact chain, task, policy, plan, code, and candidate');
        if (!contextMatchesRequest(state, request, checkpoint.step)) return resultFailure('needs-evidence', 'approval-context-stale', 'Rebuild the candidate after policy, plan, or code changes');
        if ([...state.approvals.values()].some(value => value.requestId === receipt.requestId && value.id !== receipt.id)) {
          return resultFailure('needs-approval', 'approval-request-id-reused', 'Request a unique approval receipt for this exact candidate');
        }
        if (signal?.aborted) return cancelled();
        const next = checkpointFor(request, 'approved');
        const committed = await ports.compareAndSwap(state.revision, {
          kind: 'approval', requestId, approval: structuredClone(receipt),
          amendment, checkpoint: next,
        });
        if (!committed) {
          state = await ports.load();
          const racedRequest = state.requests.get(candidateId);
          const raced = state.approvals.get(receipt.id);
          const racedCheckpoint = state.checkpoints.get(requestId);
          if (!validRequest(state, candidateId, racedRequest) || !same(racedRequest, request)
            || !raced || !same(raced, receipt) || !consumedReceiptMatches(state, receipt)
            || !validCheckpoint(racedCheckpoint, request) || racedCheckpoint.step !== 'approved') {
            return resultFailure('technical-fault', 'approval-cas-conflict', 'Reload the chain and reconcile the approval event before retrying');
          }
        } else state = await ports.load();
        const approvedCheckpoint = state.checkpoints.get(requestId);
        if (!validCheckpoint(approvedCheckpoint, request)) {
          return resultFailure('needs-evidence', 'approved-checkpoint-invalid', 'Reconcile the persisted approval and its exact recovery checkpoint');
        }
        checkpoint = approvedCheckpoint;
        storedReceipt = state.approvals.get(receipt.id);
      }

      if (!storedReceipt || !consumedReceiptMatches(state, storedReceipt)) {
        return resultFailure('needs-evidence', 'approval-record-missing', 'Reconcile the consumed approval record before rebinding');
      }

      while (checkpoint.step !== 'activated') {
        if (signal?.aborted) return cancelled();
        state = await ports.load();
        const currentRequest = state.requests.get(candidateId);
        const currentCheckpoint = state.checkpoints.get(requestId);
        if (!validRequest(state, candidateId, currentRequest) || !same(currentRequest, request)
          || !validCheckpoint(currentCheckpoint, request)) {
          return resultFailure('needs-evidence', 'recovery-binding-invalid', 'Keep the task stopped and restore the exact persisted request/checkpoint binding');
        }
        checkpoint = currentCheckpoint;
        if (checkpoint.step === 'activation-failed') {
          return resultFailure('technical-fault', 'activation-failed', 'Recover the actual task claim before recording a new activation attempt', [checkpoint.errorRef ?? '']);
        }
        if (!contextMatchesRequest(state, request, checkpoint.step, amendment)) {
          return resultFailure('needs-evidence', 'recovery-context-stale', 'Keep the task stopped and rebuild the candidate from current policy, plan, and code evidence');
        }
        if (!same(state.approvals.get(storedReceipt.id), storedReceipt) || !consumedReceiptMatches(state, storedReceipt)) {
          return resultFailure('needs-evidence', 'approval-record-changed', 'Reconcile the original consumed approval before resuming');
        }

        if (checkpoint.step === 'approved') {
          const next = checkpointFor(request, 'rebound');
          const committed = await ports.compareAndSwap(state.revision, {
            kind: 'rebound', requestId, policyRef: amendment.policy.ref, planRef: amendment.plan.ref, checkpoint: next,
          });
          if (!committed) return resultFailure('technical-fault', 'rebind-cas-conflict', 'Reload the active contract and retry the same recovery request');
          continue;
        }
        if (checkpoint.step === 'rebound') {
          if (state.taskStatus !== 'ready') return resultFailure('needs-evidence', 'task-state-changed', 'Reconcile the rebound task before recording readiness or activating it');
          const next = checkpointFor(request, 'ready');
          const committed = await ports.compareAndSwap(state.revision, { kind: 'ready', requestId, checkpoint: next });
          if (!committed) return resultFailure('technical-fault', 'ready-cas-conflict', 'Reload the task and retry the same recovery request');
          continue;
        }
        if (checkpoint.step === 'ready') {
          if (state.taskStatus !== 'ready' && state.taskStatus !== 'running') return resultFailure('needs-evidence', 'task-not-ready', 'Reconcile the task state before activation');
          const expectedActivation = activationFor(request, amendment);
          const beforeActivation = await observeActivation(expectedActivation);
          if (!beforeActivation) return resultFailure('needs-evidence', 'activation-status-unavailable', 'Do not activate until the current task/session claim state is readable');
          if (beforeActivation.kind === 'unknown') {
            return resultFailure('needs-evidence', 'activation-status-unknown', 'Do not activate while the current task/session claim state is unknown', beforeActivation.evidenceRef ? [beforeActivation.evidenceRef] : []);
          }
          if (beforeActivation.kind === 'claimed') {
            if (!same(beforeActivation.activation, expectedActivation)) {
              return resultFailure('needs-evidence', 'activation-binding-mismatch', 'The observed claim belongs to a different request or contract binding');
            }
            return persistActivated(request, storedReceipt, amendment);
          }
          if (state.taskStatus !== 'ready') return resultFailure('needs-evidence', 'activation-status-conflict', 'The task is running but the activation port reports no claim');
          if (signal?.aborted) return cancelled();

          let activation: RecoveryActivationResult;
          try {
            activation = await ports.activate(expectedActivation, signal);
          }
          catch (error) {
            const errorText = error instanceof Error ? `${error.name}:${error.message}` : String(error);
            activation = { claimed: false, errorRef: `activation-error:${canonicalDigest(errorText)}` };
          }
          const afterActivation = await observeActivation(expectedActivation);
          if (!afterActivation) return resultFailure('needs-evidence', 'activation-status-unavailable', 'The activation result is ambiguous; read the current task/session claim before retrying');
          if (afterActivation.kind === 'unknown') {
            return resultFailure('needs-evidence', 'activation-status-unknown', 'The activation result is ambiguous; keep the task unresolved until the claim can be read', afterActivation.evidenceRef ? [afterActivation.evidenceRef] : []);
          }
          if (afterActivation.kind === 'claimed') {
            if (!same(afterActivation.activation, expectedActivation)) {
              return resultFailure('needs-evidence', 'activation-binding-mismatch', 'The observed claim belongs to a different request or contract binding');
            }
            return persistActivated(request, storedReceipt, amendment);
          }
          if (activation.claimed) {
            return resultFailure('needs-evidence', 'activation-result-conflict', 'The activation call reported a claim but the status port could not confirm it');
          }

          if (activation.pending === true) {
            return resultFailure('technical-fault', 'activation-pending',
              'The approval is persisted and the task remains ready; retry recovery after the dispatcher claim is observed',
              activation.errorRef ? [activation.errorRef] : []);
          }

          state = await ports.load();
          const latestRequest = state.requests.get(candidateId);
          const latestCheckpoint = state.checkpoints.get(requestId);
          if (!validRequest(state, candidateId, latestRequest) || !same(latestRequest, request)
            || !validCheckpoint(latestCheckpoint, request) || latestCheckpoint.step !== 'ready'
            || !same(state.approvals.get(storedReceipt.id), storedReceipt) || !consumedReceiptMatches(state, storedReceipt)
            || state.taskStatus !== 'ready' || !contextMatchesRequest(state, request, 'ready', amendment)) {
            return resultFailure('needs-evidence', 'activation-context-changed', 'Keep the task non-running and reconcile the claim against current task and contract state');
          }
          const errorRef = activation.errorRef && text(activation.errorRef) ? activation.errorRef : 'activation-not-claimed';
          const next = checkpointFor(request, 'activation-failed', errorRef);
          const committed = await ports.compareAndSwap(state.revision, { kind: 'activation-failed', requestId, checkpoint: next });
          if (!committed) return resultFailure('technical-fault', 'activation-failure-checkpoint-conflict', 'Reconcile the actual activation result before retrying');
          return resultFailure('technical-fault', 'activation-failed', 'Recover the actual task claim; the task remains non-running', [errorRef]);
        }
        return resultFailure('needs-evidence', 'invalid-recovery-step', 'Restore a valid durable recovery checkpoint before continuing');
      }
      return { ok: true, value: structuredClone(checkpoint) };
    } catch {
      return resultFailure('technical-fault', 'recovery-storage-failed', 'Keep the task non-running and resume from its last durable checkpoint');
    }
  }

  async function recordTechnicalFailure(record: TechnicalRecoveryRecord): Promise<OperationResult<TechnicalRecoveryRecord>> {
    try {
      if (!validTechnicalRecovery(record)) {
        return resultFailure('correctable', 'invalid-technical-recovery', 'Record a bounded technical failure with stable root and source references');
      }
      const state = await ports.load();
      const previous = state.technicalRecoveries.get(record.rootId);
      if (!validTechnicalTransition(previous, record)) {
        return resultFailure('needs-evidence', 'technical-recovery-root-or-progress-mismatch', 'Keep the original root and attempt count until new evidence proves progress');
      }
      if (previous && same(previous, record)) return { ok: true, value: structuredClone(previous) };
      const committed = await ports.recordTechnicalRecovery(state.revision, structuredClone(record));
      if (!committed) {
        const latest = await ports.load();
        const applied = latest.technicalRecoveries.get(record.rootId);
        if (applied && same(applied, record)) return { ok: true, value: structuredClone(applied) };
        return resultFailure('technical-fault', 'technical-recovery-cas-conflict', 'Reload the same technical root and reconcile its persisted attempt');
      }
      return { ok: true, value: structuredClone(record) };
    } catch {
      return resultFailure('technical-fault', 'technical-recovery-storage-failed', 'Preserve the root cause and retry from its durable recovery record');
    }
  }

  return {
    requestFromD,
    approveAndResume,
    async checkpoint(candidateId: string) {
      const state = await ports.load();
      return structuredClone(state.checkpoints.get(`revision:${candidateId}`) ?? null);
    },
    recordTechnicalFailure,
  };
}
