import { canonicalDigest, type ArtifactRef } from './execution-contract.js';
import { v2AcceptanceRequestId, type V2AcceptanceRequestBinding, type V2ChainAcceptanceReceipt } from './execution-contract-version.js';
import { isAbsoluteLocalPath, isPathInside, lexicalCanonicalizePath, localPathSegments } from './path-containment.js';

export interface PlanningFactsScope {
  sessionId: string;
  repoDir: string;
  generation: string;
}
export interface PlanningFactsRecord { scope: PlanningFactsScope; refs: ArtifactRef[] }

export interface PlanningScope {
  sessionId: string;
  repoDir: string;
  targetBranch: string | null;
  baselineSha: string | null;
}
export interface PlanningApprovalBinding {
  approvalRef: string;
  policyDigest: string;
  checklistArtifact: ArtifactRef;
}
export interface PlanningWriteIntent {
  targetRef: string;
  contentDigest: string;
  checklistArtifact: ArtifactRef;
}
export interface PendingRunnerScan {
  scope: PlanningScope;
  ref: ArtifactRef;
  approval: PlanningApprovalBinding | null;
  savedRef: string | null;
  writeIntent: PlanningWriteIntent | null;
}
type PlanningJournalEnvelope<K extends string, P> = {
  seq: number; chainId: null; taskId: null; author: 'system'; at: number; kind: K; payload: P;
};
export type PlanningJournalEvent =
  | PlanningJournalEnvelope<'planning/facts-begun', { scope: PlanningFactsScope }>
  | PlanningJournalEnvelope<'planning/facts-recorded', { scope: PlanningFactsScope; ref: ArtifactRef }>
  | PlanningJournalEnvelope<'planning/scan-recorded', { scope: PlanningScope; ref: ArtifactRef }>
  | PlanningJournalEnvelope<'planning/scan-approved', { scope: PlanningScope; ref: ArtifactRef; approval: PlanningApprovalBinding }>
  | PlanningJournalEnvelope<'planning/write-intended', { scope: PlanningScope; ref: ArtifactRef; intent: PlanningWriteIntent }>
  | PlanningJournalEnvelope<'planning/scan-consumed', { scope: PlanningScope; ref: ArtifactRef; approvalRef: string; savedRef: string; checklistArtifact: ArtifactRef }>
  | PlanningJournalEnvelope<'planning/acceptance-requested', { requestId: string; binding: V2AcceptanceRequestBinding }>
  | PlanningJournalEnvelope<'planning/acceptance-decided', { requestId: string; receipt: V2ChainAcceptanceReceipt }>;
export type PlanningJournalInput = PlanningJournalEvent extends infer E ? E extends PlanningJournalEvent ? Omit<E, 'seq'> : never : never;

export interface V2AcceptanceJournalRecord {
  requestId: string;
  binding: V2AcceptanceRequestBinding;
  receipt: V2ChainAcceptanceReceipt | null;
}

function exact(raw: unknown, keys: readonly string[]): raw is Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.getPrototypeOf(raw) !== Object.prototype) return false;
  const own = Reflect.ownKeys(raw);
  return own.length === keys.length && own.every(key => typeof key === 'string' && keys.includes(key)
    && Object.hasOwn(Object.getOwnPropertyDescriptor(raw, key)!, 'value'));
}
const text = (raw: unknown): raw is string => typeof raw === 'string' && raw.trim().length > 0 && raw === raw.trim() && !/[\u0000-\u001f]/.test(raw);
const hash = (raw: unknown): raw is string => typeof raw === 'string' && /^[a-f0-9]{64}$/.test(raw);
export function validPlanningScope(raw: unknown): raw is PlanningScope {
  return exact(raw, ['sessionId', 'repoDir', 'targetBranch', 'baselineSha']) && text(raw.sessionId)
    && raw.sessionId !== 'session_main' && text(raw.repoDir) && isAbsoluteLocalPath(raw.repoDir)
    && (raw.targetBranch === null || text(raw.targetBranch)) && (raw.baselineSha === null || text(raw.baselineSha));
}
export function validScanRef(raw: unknown): raw is ArtifactRef {
  return exact(raw, ['path', 'sha256', 'mediaType', 'complete']) && hash(raw.sha256)
    && raw.path === `objects/${raw.sha256}.json` && raw.mediaType === 'application/json' && raw.complete === true;
}

export function projectPlanningFactsJournal(events: readonly PlanningJournalEvent[]): Map<string, PlanningFactsRecord> {
  const records = new Map<string, PlanningFactsRecord>();
  const generations = new Set<string>();
  for (const event of events) {
    if (event.kind !== 'planning/facts-begun' && event.kind !== 'planning/facts-recorded') continue;
    const payload = event.payload;
    const scope = payload?.scope;
    if (event.chainId !== null || event.taskId !== null || event.author !== 'system' || !Number.isFinite(event.at)
      || !exact(scope, ['sessionId', 'repoDir', 'generation']) || !text(scope.sessionId) || scope.sessionId === 'session_main'
      || !text(scope.generation) || !text(scope.repoDir) || !isAbsoluteLocalPath(scope.repoDir)
      || lexicalCanonicalizePath(scope.repoDir) !== localPathSegments(scope.repoDir)) {
      throw new Error('[planning-facts-corrupt] Invalid facts event scope');
    }
    if (event.kind === 'planning/facts-begun') {
      if (!exact(payload, ['scope']) || generations.has(scope.generation)) throw new Error('[planning-facts-corrupt] Reused planning generation');
      generations.add(scope.generation);
      records.set(scope.sessionId, { scope, refs: [] });
      continue;
    }
    const recorded = event.payload as { scope: PlanningFactsScope; ref: ArtifactRef };
    const prior = records.get(scope.sessionId);
    if (!exact(recorded, ['scope', 'ref']) || !validScanRef(recorded.ref) || !prior
      || canonicalDigest(prior.scope) !== canonicalDigest(scope)
      || prior.refs.some(ref => canonicalDigest(ref) === canonicalDigest(recorded.ref))) {
      throw new Error('[planning-facts-corrupt] Invalid, stale or duplicate facts reference');
    }
    prior.refs.push(recorded.ref);
  }
  return records;
}
export function planningScopeKey(scope: PlanningScope): string {
  if (!validPlanningScope(scope)) throw new Error('[runner-scan-pending-context] Invalid authenticated planning scope');
  return canonicalDigest(scope);
}

function validV2AcceptanceBinding(raw: unknown): raw is V2AcceptanceRequestBinding {
  if (!exact(raw, ['sessionId', 'repoDir', 'workspaceDir', 'checklistIdentity', 'requestText', 'policyRef', 'policyDigest', 'approvalDigest', 'artifactIdentity'])
    || !text(raw.sessionId) || !text(raw.repoDir) || !isAbsoluteLocalPath(raw.repoDir)
    || !text(raw.workspaceDir) || !isPathInside(raw.repoDir, raw.workspaceDir)
    || !exact(raw.checklistIdentity, ['ref', 'digest']) || !text(raw.checklistIdentity.ref) || !hash(raw.checklistIdentity.digest)
    || typeof raw.requestText !== 'string' || !exact(raw.policyRef, ['id', 'revision', 'digest'])
    || !text(raw.policyRef.id) || typeof raw.policyRef.revision !== 'number' || !Number.isSafeInteger(raw.policyRef.revision) || raw.policyRef.revision <= 0
    || !hash(raw.policyRef.digest) || raw.policyRef.digest !== raw.policyDigest
    || !hash(raw.policyDigest) || !hash(raw.approvalDigest) || !hash(raw.artifactIdentity)) return false;
  return true;
}

export function projectV2AcceptanceJournal(events: readonly PlanningJournalEvent[]): Map<string, V2AcceptanceJournalRecord> {
  const records = new Map<string, V2AcceptanceJournalRecord>();
  for (const event of events) {
    if (event.kind !== 'planning/acceptance-requested' && event.kind !== 'planning/acceptance-decided') continue;
    if (event.chainId !== null || event.taskId !== null || event.author !== 'system' || !Number.isFinite(event.at)) {
      throw new Error('[v2-acceptance-journal-corrupt] Invalid acceptance event envelope');
    }
    if (event.kind === 'planning/acceptance-requested') {
      const payload = event.payload;
      if (!exact(payload, ['requestId', 'binding']) || !hash(payload.requestId) || !validV2AcceptanceBinding(payload.binding)) {
        throw new Error('[v2-acceptance-journal-corrupt] Invalid acceptance request binding');
      }
      const sameTarget = [...records.values()].filter(value =>
        canonicalDigest(value.binding) === canonicalDigest(payload.binding));
      const latest = sameTarget.at(-1);
      const expectedId = v2AcceptanceRequestId(payload.binding, latest?.requestId);
      const prior = records.get(payload.requestId);
      if (!prior && payload.requestId !== expectedId) {
        throw new Error('[v2-acceptance-journal-corrupt] Invalid acceptance request succession');
      }
      if (prior && canonicalDigest(prior.binding) !== canonicalDigest(payload.binding)) {
        throw new Error('[v2-acceptance-journal-conflict] Request ID is already bound to a different target');
      }
      if (!prior) records.set(payload.requestId, { requestId: payload.requestId, binding: payload.binding, receipt: null });
      continue;
    }
    const payload = event.payload;
    if (!exact(payload, ['requestId', 'receipt']) || !hash(payload.requestId)) {
      throw new Error('[v2-acceptance-journal-corrupt] Invalid acceptance receipt event');
    }
    const prior = records.get(payload.requestId);
    const receipt = payload.receipt;
    if (!prior || !exact(receipt, ['version', 'kind', 'requestId', 'binding', 'decision', 'source', 'answeredAt'])
      || receipt.version !== 1 || receipt.kind !== 'v2-chain-acceptance' || receipt.requestId !== payload.requestId
      || !validV2AcceptanceBinding(receipt.binding) || canonicalDigest(receipt.binding) !== canonicalDigest(prior.binding)
      || receipt.decision !== 'approved' || receipt.source !== 'userQuestions'
      || typeof receipt.answeredAt !== 'number' || !Number.isFinite(receipt.answeredAt) || receipt.answeredAt < 0) {
      throw new Error('[v2-acceptance-journal-corrupt] Acceptance receipt does not match its request');
    }
    if (prior.receipt && canonicalDigest(prior.receipt) !== canonicalDigest(receipt)) {
      throw new Error('[v2-acceptance-journal-conflict] Acceptance request has conflicting decisions');
    }
    records.set(payload.requestId, { ...prior, receipt: receipt as unknown as V2ChainAcceptanceReceipt });
  }
  return records;
}

export function projectPlanningJournal(events: readonly PlanningJournalEvent[]): Map<string, PendingRunnerScan> {
  projectV2AcceptanceJournal(events);
  projectPlanningFactsJournal(events);
  const records = new Map<string, PendingRunnerScan>();
  let seq = 0;
  for (const event of events) {
    if (!exact(event, ['seq', 'chainId', 'taskId', 'author', 'at', 'kind', 'payload']) || event.seq !== seq++
      || event.chainId !== null || event.taskId !== null || event.author !== 'system' || !Number.isFinite(event.at)) {
      throw new Error('[runner-scan-pending-corrupt] Invalid planning event envelope');
    }
    if (event.kind === 'planning/acceptance-requested' || event.kind === 'planning/acceptance-decided'
      || event.kind === 'planning/facts-begun' || event.kind === 'planning/facts-recorded') continue;
    const payload = event.payload;
    if (!validPlanningScope(payload?.scope) || !validScanRef(payload?.ref)) throw new Error('[runner-scan-pending-corrupt] Invalid planning scope or artifact reference');
    const key = planningScopeKey(payload.scope);
    const prior = records.get(key);
    if (event.kind === 'planning/scan-recorded') {
      if (!exact(payload, ['scope', 'ref']) || (prior && canonicalDigest(prior.ref) !== canonicalDigest(payload.ref))) throw new Error('[runner-scan-pending-ref-conflict] Observation cannot be replaced');
      if (!prior) records.set(key, { scope: payload.scope, ref: payload.ref, approval: null, savedRef: null, writeIntent: null });
    } else if (event.kind === 'planning/scan-approved') {
      const payload = event.payload;
      if (!exact(payload, ['scope', 'ref', 'approval']) || !prior || canonicalDigest(prior.ref) !== canonicalDigest(payload.ref)
        || !exact(payload.approval, ['approvalRef', 'policyDigest', 'checklistArtifact']) || !text(payload.approval.approvalRef)
        || !hash(payload.approval.policyDigest) || !validScanRef(payload.approval.checklistArtifact)
        || (prior.approval && canonicalDigest(prior.approval) !== canonicalDigest(payload.approval))) throw new Error('[runner-scan-pending-invalid] Approval binding conflict');
      records.set(key, { ...prior, approval: payload.approval });
    } else if (event.kind === 'planning/write-intended') {
      const payload = event.payload;
      if (!exact(payload, ['scope', 'ref', 'intent']) || !prior?.approval
        || canonicalDigest(prior.ref) !== canonicalDigest(payload.ref)
        || !exact(payload.intent, ['targetRef', 'contentDigest', 'checklistArtifact'])
        || !text(payload.intent.targetRef) || !hash(payload.intent.contentDigest) || !validScanRef(payload.intent.checklistArtifact)
        || canonicalDigest(payload.intent.checklistArtifact) !== canonicalDigest(prior.approval.checklistArtifact)
        || (prior.writeIntent && canonicalDigest(prior.writeIntent) !== canonicalDigest(payload.intent))
        || (prior.savedRef && prior.savedRef !== payload.intent.targetRef)) throw new Error('[runner-scan-pending-invalid] Write intent binding conflict');
      records.set(key, { ...prior, writeIntent: payload.intent });
    } else if (event.kind === 'planning/scan-consumed') {
      const payload = event.payload;
      if (!exact(payload, ['scope', 'ref', 'approvalRef', 'savedRef', 'checklistArtifact']) || !prior?.approval
        || canonicalDigest(prior.ref) !== canonicalDigest(payload.ref) || prior.approval.approvalRef !== payload.approvalRef
        || !validScanRef(payload.checklistArtifact) || canonicalDigest(payload.checklistArtifact) !== canonicalDigest(prior.approval.checklistArtifact)
        || !prior.writeIntent || prior.writeIntent.targetRef !== payload.savedRef
        || !text(payload.savedRef) || (prior.savedRef && prior.savedRef !== payload.savedRef)) throw new Error('[runner-scan-pending-invalid] Consumption binding conflict');
      records.set(key, { ...prior, savedRef: payload.savedRef });
    } else throw new Error('[runner-scan-pending-corrupt] Unknown planning event');
  }
  return records;
}
