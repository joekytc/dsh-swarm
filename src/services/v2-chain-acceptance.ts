import {
  canonicalDigest,
  type ArtifactRef,
  type ContractArtifactStore,
} from '../domain/execution-contract.js';
import {
  V2_ACCEPTANCE_TTL_MS,
  v2AcceptanceRequestId,
  type V2AcceptanceBinding,
  type V2AcceptanceRequestBinding,
  type V2ChainAcceptanceReceipt,
} from '../domain/execution-contract-version.js';
import type { V2AcceptanceJournalRecord } from '../domain/planning-journal.js';
import { matchesPlanningStart, type PlanningStartProof } from './planning-start-confirmation.js';

export interface V2AcceptanceJournal {
  readV2AcceptanceRequest(requestId: string): Promise<V2AcceptanceJournalRecord | null>;
  registerV2AcceptanceRequest(requestId: string, binding: V2AcceptanceRequestBinding): Promise<V2AcceptanceJournalRecord>;
  recordV2AcceptanceDecision(requestId: string, receipt: V2ChainAcceptanceReceipt): Promise<V2AcceptanceJournalRecord>;
  latestV2AcceptanceRequest(binding: V2AcceptanceRequestBinding): Promise<V2AcceptanceJournalRecord | null>;
  isV2AcceptanceConsumed(requestId: string): boolean;
}

export interface V2AcceptanceUserQuestions {
  ask(request: {
    agent?: unknown;
    signal?: AbortSignal;
    questions: Array<{
      id: 'v2-chain-acceptance';
      header: string;
      question: string;
      detail: string;
      options: Array<{ label: string }>;
    }>;
  }): Promise<{ answers?: Array<{ id: string; selected?: string[]; custom?: unknown }> }>;
}

export type V2ChainAcceptanceResult =
  | { ok: true; binding: V2AcceptanceBinding; receipt: V2ChainAcceptanceReceipt }
  | { ok: false; reason: 'service-unavailable' | 'declined' | 'invalid-answer' | 'timeout' | 'cancelled' | 'journal-unavailable' | 'journal-invalid' | 'artifact-store-unavailable' | 'artifact-store-failed' | 'start-approval-expired' }
  | { ok: false; reason: 'custom'; userFeedback: string };

const ACCEPTANCE_QUESTION_TIMEOUT_MS = 120_000;

function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const own = Reflect.ownKeys(value);
  return own.length === keys.length && own.every(key => typeof key === 'string' && keys.includes(key)
    && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value'));
}

function artifactRef(value: unknown): value is ArtifactRef {
  return exact(value, ['path', 'sha256', 'mediaType', 'complete'])
    && typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.sha256)
    && value.path === `objects/${value.sha256}.json` && value.mediaType === 'application/json' && value.complete === true;
}

function validReceipt(value: unknown, binding: V2AcceptanceRequestBinding, requestId: string): value is V2ChainAcceptanceReceipt {
  return exact(value, ['version', 'kind', 'requestId', 'binding', 'decision', 'source', 'answeredAt'])
    && value.version === 1 && value.kind === 'v2-chain-acceptance' && value.requestId === requestId
    && exact(value.binding, ['sessionId', 'repoDir', 'workspaceDir', 'checklistIdentity', 'requestText', 'policyRef', 'policyDigest', 'approvalDigest', 'artifactIdentity'])
    && canonicalDigest(value.binding) === canonicalDigest(binding)
    && value.decision === 'approved' && value.source === 'userQuestions'
    && typeof value.answeredAt === 'number' && Number.isFinite(value.answeredAt) && value.answeredAt >= 0;
}

/** Re-read and bind an acceptance artifact to the exact persisted request. */
export async function verifyV2ChainAcceptanceArtifact(
  store: ContractArtifactStore | undefined,
  ref: unknown,
  binding: V2AcceptanceRequestBinding,
  requestId: string,
): Promise<{ ok: true; ref: ArtifactRef; receipt: V2ChainAcceptanceReceipt } | { ok: false; reason: 'store-unavailable' | 'artifact-unavailable' | 'invalid-artifact' }> {
  if (!store || typeof store.readJson !== 'function') return { ok: false, reason: 'store-unavailable' };
  if (!artifactRef(ref)) return { ok: false, reason: 'invalid-artifact' };
  try {
    const artifact = await store.readJson(ref);
    if (canonicalDigest(artifact) !== ref.sha256 || !exact(artifact, ['version', 'kind', 'receipt'])
      || artifact.version !== 1 || artifact.kind !== 'v2-chain-acceptance'
      || !validReceipt(artifact.receipt, binding, requestId)) return { ok: false, reason: 'invalid-artifact' };
    return { ok: true, ref: structuredClone(ref), receipt: structuredClone(artifact.receipt) as V2ChainAcceptanceReceipt };
  } catch {
    return { ok: false, reason: 'artifact-unavailable' };
  }
}

function journalFailure(error: unknown): 'journal-unavailable' | 'journal-invalid' {
  return error instanceof Error && error.message.includes('journal-unavailable') ? 'journal-unavailable' : 'journal-invalid';
}

/** Ask the actual main-session user, durably record the decision, then write and verify its immutable artifact. */
export async function requestV2ChainAcceptance(input: {
  journal: V2AcceptanceJournal;
  artifactStore?: ContractArtifactStore;
  userQuestions?: V2AcceptanceUserQuestions;
  binding: V2AcceptanceRequestBinding;
  execution?: { agent?: unknown; signal?: AbortSignal };
  /** Human-readable per-repository display for the approval card; never persisted in the binding or receipt. */
  repositoryDetails?: readonly string[];
  /** Issued only after an actual combined checklist/start decision is read-back verified. */
  startApproval?: PlanningStartProof;
}): Promise<V2ChainAcceptanceResult> {
  const cancelled = () => input.execution?.signal?.aborted === true;
  if (cancelled()) return { ok: false, reason: 'cancelled' };
  if (input.startApproval && !matchesPlanningStart(input.startApproval, input.binding)) return { ok: false, reason: 'journal-invalid' };

  let previous: V2AcceptanceJournalRecord | null = null;
  try {
    previous = await input.journal.latestV2AcceptanceRequest(input.binding);
  } catch (error) {
    return { ok: false, reason: journalFailure(error) };
  }
  if (cancelled()) return { ok: false, reason: 'cancelled' };
  const previousExpired = previous?.receipt && previous.receipt.answeredAt + V2_ACCEPTANCE_TTL_MS <= Date.now()
    && !input.journal.isV2AcceptanceConsumed(previous.requestId);
  const requestId = previousExpired
    ? v2AcceptanceRequestId(input.binding, previous!.requestId)
    : previous?.requestId ?? v2AcceptanceRequestId(input.binding);

  let record: V2AcceptanceJournalRecord;
  try {
    record = await input.journal.readV2AcceptanceRequest(requestId)
      ?? await input.journal.registerV2AcceptanceRequest(requestId, input.binding);
    if (cancelled()) return { ok: false, reason: 'cancelled' };
    if (canonicalDigest(record.binding) !== canonicalDigest(input.binding)) return { ok: false, reason: 'journal-invalid' };
  } catch (error) {
    return { ok: false, reason: journalFailure(error) };
  }

  let receipt = record.receipt;
  if (!receipt && input.startApproval) {
    if (input.startApproval.answeredAt + V2_ACCEPTANCE_TTL_MS <= Date.now()) return { ok: false, reason: 'start-approval-expired' };
    receipt = { version: 1, kind: 'v2-chain-acceptance', requestId, binding: structuredClone(input.binding),
      decision: 'approved', source: 'userQuestions', answeredAt: input.startApproval.answeredAt };
    try { record = await input.journal.recordV2AcceptanceDecision(requestId, receipt); receipt = record.receipt; }
    catch (error) { return { ok: false, reason: journalFailure(error) }; }
  }
  if (!receipt) {
    if (!input.userQuestions || typeof input.userQuestions.ask !== 'function') return { ok: false, reason: 'service-unavailable' };
    if (!input.execution?.agent || typeof input.execution.agent !== 'object') return { ok: false, reason: 'service-unavailable' };
    const controller = new AbortController();
    let interrupted: 'timeout' | 'cancelled' | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => { interrupted = 'cancelled'; controller.abort(input.execution?.signal?.reason); };
    if (input.execution?.signal) input.execution.signal.addEventListener('abort', cancel, { once: true });
    if (input.execution?.signal?.aborted) cancel();
    try {
      if (controller.signal.aborted) return { ok: false, reason: interrupted ?? 'cancelled' };
      timer = setTimeout(() => { interrupted = 'timeout'; controller.abort(new Error('Acceptance confirmation timed out')); }, ACCEPTANCE_QUESTION_TIMEOUT_MS);
      const interruptedPromise = new Promise<never>((_resolve, reject) => {
        const abort = () => reject(new Error(interrupted ?? 'cancelled'));
        if (controller.signal.aborted) abort();
        else controller.signal.addEventListener('abort', abort, { once: true });
      });
      const response = await Promise.race([
        input.userQuestions.ask({
          agent: input.execution?.agent,
          signal: controller.signal,
          questions: [{
            id: 'v2-chain-acceptance',
            header: '受控验收链确认',
            question: '是否批准创建下面这一条精确的 v2 验收链？此决定只适用于所列工作区、清单和执行策略。',
            detail: JSON.stringify({
              requestId, ...input.binding,
              ...(input.repositoryDetails?.length ? { repositoryDetails: input.repositoryDetails } : {}),
            }, null, 2),
            options: [{ label: '确认创建本次受控验收链' }, { label: '拒绝并保持关闭' }],
          }],
        }),
        interruptedPromise,
      ]);
      if (controller.signal.aborted) return { ok: false, reason: interrupted ?? 'cancelled' };
      const answers = response?.answers;
      if (!Array.isArray(answers) || answers.length !== 1) return { ok: false, reason: 'invalid-answer' };
      const answer = answers[0];
      if (!answer || Object.keys(answer).some(key => !['id', 'selected', 'custom'].includes(key))
        || answer.id !== 'v2-chain-acceptance' || !Array.isArray(answer.selected)
        || answer.selected.length !== 1) return { ok: false, reason: 'invalid-answer' };
      if (typeof answer.custom === 'string' && answer.custom.trim()) return { ok: false, reason: 'custom', userFeedback: answer.custom };
      if (answer.selected[0] === '拒绝并保持关闭') return { ok: false, reason: 'declined' };
      if (answer.selected[0] !== '确认创建本次受控验收链') return { ok: false, reason: 'invalid-answer' };
      receipt = {
        version: 1,
        kind: 'v2-chain-acceptance',
        requestId,
        binding: structuredClone(input.binding),
        decision: 'approved',
        source: 'userQuestions',
        answeredAt: Date.now(),
      };
      try {
        record = await input.journal.recordV2AcceptanceDecision(requestId, receipt);
        if (cancelled()) return { ok: false, reason: 'cancelled' };
      } catch (error) {
        return { ok: false, reason: journalFailure(error) };
      }
      receipt = record.receipt;
    } catch {
      return { ok: false, reason: interrupted ?? 'service-unavailable' };
    } finally {
      if (timer) clearTimeout(timer);
      input.execution?.signal?.removeEventListener('abort', cancel);
    }
  }
  if (!receipt || !validReceipt(receipt, input.binding, requestId)) return { ok: false, reason: 'journal-invalid' };
  if (cancelled()) return { ok: false, reason: 'cancelled' };
  if (!input.artifactStore || typeof input.artifactStore.putJson !== 'function' || typeof input.artifactStore.readJson !== 'function') {
    return { ok: false, reason: 'artifact-store-unavailable' };
  }

  const artifact = { version: 1 as const, kind: 'v2-chain-acceptance' as const, receipt };
  try {
    const ref = await input.artifactStore.putJson(artifact);
    if (cancelled()) return { ok: false, reason: 'cancelled' };
    const digest = canonicalDigest(artifact);
    if (!artifactRef(ref) || ref.sha256 !== digest) return { ok: false, reason: 'artifact-store-failed' };
    const verified = await verifyV2ChainAcceptanceArtifact(input.artifactStore, ref, input.binding, requestId);
    if (cancelled()) return { ok: false, reason: 'cancelled' };
    if (!verified.ok) return { ok: false, reason: 'artifact-store-failed' };
    return {
      ok: true,
      receipt: verified.receipt,
      binding: {
        ...input.binding,
        requestId,
        receiptDigest: ref.sha256,
        receiptRef: ref,
        expiresAt: receipt.answeredAt + V2_ACCEPTANCE_TTL_MS,
      },
    };
  } catch {
    return { ok: false, reason: 'artifact-store-failed' };
  }
}
