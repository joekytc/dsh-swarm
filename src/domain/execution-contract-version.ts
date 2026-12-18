import { canonicalDigest } from './execution-contract.js';
import { isPathInside } from './path-containment.js';

/** Every writable chain runs the V2 execution contract; there is no second mode. */

export type V2AdmissionMode = 'closed' | 'acceptance' | 'open';

export const V2_ACCEPTANCE_TTL_MS = 15 * 60 * 1000;
export const V2_READINESS_MAX_AGE_MS = 5 * 60 * 1000;

export interface V2PolicyRef {
  id: string;
  revision: number;
  digest: string;
}

export interface V2ChecklistIdentity {
  ref: string;
  digest: string;
}

export interface V2AcceptanceRequestBinding {
  sessionId: string;
  repoDir: string;
  workspaceDir: string;
  checklistIdentity: V2ChecklistIdentity;
  requestText: string;
  policyRef: V2PolicyRef;
  policyDigest: string;
  approvalDigest: string;
  artifactIdentity: string;
}

export interface V2ChainAcceptanceReceipt {
  version: 1;
  kind: 'v2-chain-acceptance';
  requestId: string;
  binding: V2AcceptanceRequestBinding;
  decision: 'approved';
  source: 'userQuestions';
  answeredAt: number;
}

export interface V2AcceptanceBinding extends V2AcceptanceRequestBinding {
  requestId: string;
  receiptDigest: string;
  receiptRef: { path: string; sha256: string; mediaType: string; complete: boolean };
  expiresAt: number;
}

export interface V2ReadinessBinding {
  policyDigest: string;
  approvalDigest: string;
  artifactIdentity: string;
  currentArtifactDigest: string;
  checkedAt: number;
  expiresAt: number;
  complete: boolean;
  missingCapabilities: readonly string[];
}

export interface V2AdmissionContext {
  mode: V2AdmissionMode;
  ownerSessionId: string;
  acceptance: V2AcceptanceBinding | null;
  readiness: V2ReadinessBinding | null;
  expectedRepoDir: string;
  expectedPolicyDigest: string;
  expectedPolicyRefDigest: string;
  expectedApprovalDigest: string;
  expectedArtifactIdentity: string;
  expectedChecklistIdentityDigest: string | null;
  expectedAcceptanceRequestId: string | null;
}

export interface V2ReadinessRequest {
  ownerSessionId: string;
  repoDir: string;
  policyDigest: string;
  approvalDigest: string;
  artifactIdentity: string;
  requestedAt: number;
}

export type V2AdmissionDecision =
  | { ok: true; mode: Exclude<V2AdmissionMode, 'closed'> }
  | {
      ok: false;
      kind: 'technical-fault';
      code:
        | 'execution-contract-v2-closed'
        | 'execution-contract-v2-acceptance-required'
        | 'execution-contract-v2-readiness-required';
    };

const trustedAdmissionContexts = new WeakSet<object>();

/** Issue an immutable, in-memory context only after its trusted evidence source has been checked. */
export function createV2AdmissionContext(context: V2AdmissionContext): V2AdmissionContext {
  if (!['closed', 'acceptance', 'open'].includes(context.mode)) {
    throw new Error('unsupported execution-contract-v2 admission mode');
  }
  const acceptance = context.acceptance ? Object.freeze({
    ...context.acceptance,
    checklistIdentity: Object.freeze({ ...context.acceptance.checklistIdentity }),
    policyRef: Object.freeze({ ...context.acceptance.policyRef }),
    receiptRef: Object.freeze({ ...context.acceptance.receiptRef }),
  }) : null;
  const readiness = context.readiness
    ? Object.freeze({ ...context.readiness, missingCapabilities: Object.freeze([...context.readiness.missingCapabilities]) })
    : null;
  const issued = Object.freeze({ ...context, acceptance, readiness });
  trustedAdmissionContexts.add(issued);
  return issued;
}

/** Plain caller JSON cannot stand in for a route-issued admission context. */
export function isTrustedV2AdmissionContext(value: unknown): value is V2AdmissionContext {
  return typeof value === 'object' && value !== null && trustedAdmissionContexts.has(value);
}

/** Read paths (projection, audit) must tolerate historical chains; action paths must not. */
export function isV2ExecutionContract(marker: unknown): boolean {
  return marker === 2;
}

/**
 * The single writability predicate: a chain without the V2 execution contract is
 * replayable history. Every gate that refuses a write, a dispatch or a role tool
 * asks this function instead of comparing the marker itself, so the rule cannot
 * drift between the domain, the dispatcher and the HTTP bridge.
 */
export function isHistoricalChain(chain: { executionContractVersion?: 2 | null } | null | undefined): boolean {
  return !!chain && chain.executionContractVersion !== 2;
}

function digest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function exactKeys(value: object, keys: readonly string[]): boolean {
  const own = Reflect.ownKeys(value);
  return own.length === keys.length && own.every(key => typeof key === 'string' && keys.includes(key)
    && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value'));
}

export function v2AcceptanceRequestId(binding: V2AcceptanceRequestBinding, previousRequestId?: string): string {
  return previousRequestId
    ? canonicalDigest({ kind: 'v2-chain-acceptance-renewal', binding, previousRequestId })
    : canonicalDigest({ kind: 'v2-chain-acceptance-request', binding });
}

export function isV2AcceptanceBinding(value: unknown): value is V2AcceptanceBinding {
  if (!plainRecord(value) || !exactKeys(value, [
    'sessionId', 'repoDir', 'workspaceDir', 'checklistIdentity', 'requestText', 'policyRef',
    'policyDigest', 'approvalDigest', 'artifactIdentity', 'requestId', 'receiptDigest', 'receiptRef', 'expiresAt',
  ])) return false;
  const binding = value as unknown as V2AcceptanceBinding;
  if (!plainRecord(binding.checklistIdentity) || !exactKeys(binding.checklistIdentity, ['ref', 'digest'])
    || !plainRecord(binding.policyRef) || !exactKeys(binding.policyRef, ['id', 'revision', 'digest'])
    || !plainRecord(binding.receiptRef) || !exactKeys(binding.receiptRef, ['path', 'sha256', 'mediaType', 'complete'])) return false;
  return typeof binding.sessionId === 'string' && binding.sessionId.trim().length > 0
    && typeof binding.repoDir === 'string' && binding.repoDir.startsWith('/')
    && isPathInside(binding.repoDir, binding.workspaceDir)
    && typeof binding.checklistIdentity.ref === 'string' && binding.checklistIdentity.ref.trim().length > 0
    && digest(binding.checklistIdentity.digest)
    && typeof binding.requestText === 'string'
    && typeof binding.policyRef.id === 'string' && binding.policyRef.id.trim().length > 0
    && Number.isSafeInteger(binding.policyRef.revision) && binding.policyRef.revision > 0
    && digest(binding.policyRef.digest) && binding.policyRef.digest === binding.policyDigest
    && digest(binding.policyDigest) && digest(binding.approvalDigest) && digest(binding.artifactIdentity)
    && digest(binding.requestId)
    && digest(binding.receiptDigest) && binding.receiptRef.sha256 === binding.receiptDigest
    && binding.receiptRef.path === `objects/${binding.receiptDigest}.json`
    && binding.receiptRef.mediaType === 'application/json' && binding.receiptRef.complete === true
    && typeof binding.expiresAt === 'number' && Number.isFinite(binding.expiresAt);
}

function validAcceptance(value: unknown, context: V2AdmissionContext, now: number): boolean {
  if (!isV2AcceptanceBinding(value)) return false;
  const acceptance = value as unknown as V2AcceptanceBinding;
  return acceptance.sessionId === context.ownerSessionId
    && acceptance.repoDir === context.expectedRepoDir
    && isPathInside(context.expectedRepoDir, acceptance.workspaceDir)
    && acceptance.policyDigest === context.expectedPolicyDigest
    && acceptance.approvalDigest === context.expectedApprovalDigest
    && acceptance.artifactIdentity === context.expectedArtifactIdentity
    && acceptance.requestId === context.expectedAcceptanceRequestId
    && context.expectedAcceptanceRequestId !== null
    && canonicalDigest(acceptance.checklistIdentity) === context.expectedChecklistIdentityDigest
    && canonicalDigest(acceptance.policyRef) === context.expectedPolicyRefDigest
    && digest(acceptance.policyDigest)
    && digest(acceptance.approvalDigest)
    && digest(acceptance.artifactIdentity)
    && typeof acceptance.expiresAt === 'number'
    && Number.isFinite(acceptance.expiresAt)
    && acceptance.expiresAt > now;
}

function validReadiness(value: unknown, context: V2AdmissionContext, now: number): boolean {
  if (!plainRecord(value)) return false;
  const readiness = value as unknown as V2ReadinessBinding;
  if (!Array.isArray(readiness.missingCapabilities)
    || readiness.missingCapabilities.some(capability => typeof capability !== 'string')) return false;
  return readiness.complete === true
    && readiness.missingCapabilities.length === 0
    && readiness.policyDigest === context.expectedPolicyDigest
    && readiness.approvalDigest === context.expectedApprovalDigest
    && readiness.artifactIdentity === context.expectedArtifactIdentity
    && readiness.currentArtifactDigest === context.expectedArtifactIdentity
    && digest(readiness.policyDigest)
    && digest(readiness.approvalDigest)
    && digest(readiness.artifactIdentity)
    && typeof readiness.checkedAt === 'number'
    && Number.isFinite(readiness.checkedAt)
    && readiness.checkedAt <= now
    && now - readiness.checkedAt <= V2_READINESS_MAX_AGE_MS
    && typeof readiness.expiresAt === 'number'
    && Number.isFinite(readiness.expiresAt)
    && readiness.expiresAt > now
    && readiness.expiresAt > readiness.checkedAt;
}

export function decideV2Admission(context: V2AdmissionContext, now = Date.now()): V2AdmissionDecision {
  if (context.mode === 'closed') {
    return { ok: false, kind: 'technical-fault', code: 'execution-contract-v2-closed' };
  }
  if (context.mode === 'acceptance') {
    return validAcceptance(context.acceptance, context, now)
      ? { ok: true, mode: 'acceptance' }
      : { ok: false, kind: 'technical-fault', code: 'execution-contract-v2-acceptance-required' };
  }
  if (context.mode === 'open') {
    return validReadiness(context.readiness, context, now)
      ? { ok: true, mode: 'open' }
      : { ok: false, kind: 'technical-fault', code: 'execution-contract-v2-readiness-required' };
  }
  throw new Error('unsupported execution-contract-v2 admission mode');
}
