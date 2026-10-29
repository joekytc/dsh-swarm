import { tddPlanSha256, validateTddPlan, type TddPlanV1 } from '../domain/tdd-plan.js';
import { randomUUID } from 'node:crypto';
import { canonicalDigest, type ApprovalReceipt, type ArtifactRef, type ContractArtifactStore, type PolicyBody, type Versioned } from '../domain/execution-contract.js';
import { validatePolicy } from '../domain/contract-policy.js';
import { readRunnerScanArtifact, type RunnerScanArtifactRecord } from './tdd-plan-preflight.js';
export type TddPlanConfirmationContext =
  | { kind: 'checklist'; sessionId: string; repoDir: string; evidence: string[] }
  | { kind: 'spec-card'; chainId: string; specCardId: string; revision: number };
export type TddPlanConfirmationRequest = { plan: TddPlanV1; context: TddPlanConfirmationContext };
export type TddPlanConfirmationResult =
  | { ok: true; planSha256: string; context: TddPlanConfirmationContext }
  | { ok: false; reason: 'service-unavailable' | 'declined' | 'timeout' | 'cancelled' | 'invalid-answer' };
/** Optional capability seam mirrors dsh-user-questions' agent-scoped request and cancellation contract. */
export type UserQuestionsLike = {
  ask(req: { agent?: unknown; signal?: AbortSignal; questions: Array<{ id: string; header: string; question: string; detail?: string; options?: Array<{ label: string; description?: string }> }> }):
    Promise<{ answers: Array<{ id: string; selected: string[]; custom?: string }> }>;
};

export interface PlanningPolicyApprovalRequest {
  userQuestions?: UserQuestionsLike;
  artifactStore?: ContractArtifactStore;
  /** Untrusted P/user proposal. It is validated and shown verbatim before any receipt is made. */
  policyCandidate: unknown;
  context: { sessionId: string; repoDir: string };
  /** Constructed by the server from the saved checklist; never supplied inside the candidate. */
  sourceRefs: readonly string[];
  /** Optional read-back-verified RunnerScan artifact; its ref is included in the stored approval bundle. */
  runnerScanRef?: ArtifactRef;
  /** Impact facts shown with the exact candidate; they do not change the candidate digest. */
  impact?: unknown;
  execution?: { agent?: unknown; signal?: AbortSignal };
}

export type PlanningPolicyApprovalResult =
  | { ok: true; policy: Versioned<PolicyBody>; receipt: ApprovalReceipt; approvalRef: string }
  | { ok: false; reason: 'service-unavailable' | 'artifact-store-unavailable' | 'caller-unresolved' | 'invalid-candidate' | 'declined' | 'timeout' | 'cancelled' | 'invalid-answer' | 'store-failed' };

const exactPlainObject = (value: unknown, keys: readonly string[]): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const ownKeys = Reflect.ownKeys(value);
  return ownKeys.every(key => typeof key === 'string') && ownKeys.length === keys.length && keys.every(key => Object.hasOwn(value, key));
};

function approvalArtifactRef(raw: unknown): ArtifactRef | null {
  if (!exactPlainObject(raw, ['path', 'sha256', 'mediaType', 'complete'])) return null;
  const ref = raw as unknown as ArtifactRef;
  return typeof ref.path === 'string' && ref.path.length > 0 && /^[a-f0-9]{64}$/.test(ref.sha256)
    && typeof ref.mediaType === 'string' && ref.mediaType.length > 0 && typeof ref.complete === 'boolean'
    ? ref : null;
}

function parseApprovalRef(raw: unknown): ArtifactRef | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    const ref = approvalArtifactRef(parsed);
    return ref && JSON.stringify(ref) === raw ? ref : null;
  } catch { return null; }
}

/** Creates a planning receipt only after the injected question service returns the exact affirmative answer.
 * The approval ref is an opaque serialization of the injected store's ArtifactRef; no filesystem layout is assumed. */
export async function requestPlanningPolicyApproval(request: PlanningPolicyApprovalRequest): Promise<PlanningPolicyApprovalResult> {
  const { userQuestions, artifactStore, execution } = request;
  if (typeof userQuestions?.ask !== 'function') return { ok: false, reason: 'service-unavailable' };
  if (!artifactStore || typeof artifactStore.putJson !== 'function' || typeof artifactStore.readJson !== 'function') return { ok: false, reason: 'artifact-store-unavailable' };
  if (!execution?.agent) return { ok: false, reason: 'caller-unresolved' };
  if (execution.signal?.aborted) return { ok: false, reason: 'cancelled' };
  const checked = validatePolicy(request.policyCandidate);
  if (!checked.ok || checked.value.repo.repoDir !== request.context.repoDir
    || !request.context.sessionId.trim() || !request.context.repoDir.trim()
    || !Array.isArray(request.sourceRefs) || request.sourceRefs.some(ref => typeof ref !== 'string' || !ref.trim())) {
    return { ok: false, reason: 'invalid-candidate' };
  }
  let candidateDigest: string;
  try { candidateDigest = canonicalDigest(checked.value); } catch { return { ok: false, reason: 'invalid-candidate' }; }
  const requestId = randomUUID();
  const controller = new AbortController();
  let timedOut = false;
  const cancel = () => controller.abort(execution.signal?.reason);
  execution.signal?.addEventListener('abort', cancel, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let answered = false;
  try {
    timer = setTimeout(() => { timedOut = true; controller.abort(new Error('Planning policy approval timed out')); }, 120_000);
    const response = await userQuestions.ask({ agent: execution.agent, signal: controller.signal, questions: [{
      id: 'planning-policy-approval', header: '执行策略确认',
      question: '是否批准下面这份精确执行策略？拒绝、取消或超时都不会保存策略或建链。',
      detail: JSON.stringify({ policyCandidate: checked.value, candidateDigest, context: request.context, impact: request.impact ?? null }, null, 2),
      options: [{ label: '批准该执行策略' }, { label: '取消并保持阻塞' }],
    }] });
    answered = true;
    if (controller.signal.aborted) return { ok: false, reason: timedOut ? 'timeout' : 'cancelled' };
    const answers = response?.answers;
    if (!Array.isArray(answers) || answers.length !== 1) return { ok: false, reason: 'invalid-answer' };
    const answer = answers[0];
    if (!answer || answer.id !== 'planning-policy-approval' || !Array.isArray(answer.selected)
      || answer.selected.length !== 1 || answer.custom !== undefined) return { ok: false, reason: 'invalid-answer' };
    if (answer.selected[0] === '取消并保持阻塞') return { ok: false, reason: 'declined' };
    if (answer.selected[0] !== '批准该执行策略') return { ok: false, reason: 'invalid-answer' };

    const receipt: ApprovalReceipt = {
      id: randomUUID(), requestId, candidateDigest,
      context: { kind: 'planning', sessionId: request.context.sessionId, repoDir: request.context.repoDir },
      decision: 'approved', source: 'userQuestions', answeredAt: Date.now(),
    };
    const approvalArtifact = {
      version: 1 as const, kind: 'planning-policy-approval' as const, receipt,
      runnerScanRef: request.runnerScanRef ?? null,
      runnerScanDigest: request.runnerScanRef?.sha256 ?? null,
    };
    const ref = approvalArtifactRef(await artifactStore.putJson(approvalArtifact));
    if (!ref || ref.complete !== true || ref.mediaType !== 'application/json') return { ok: false, reason: 'store-failed' };
    const readBack = await artifactStore.readJson(ref);
    if (ref.sha256 !== canonicalDigest(approvalArtifact) || canonicalDigest(readBack) !== canonicalDigest(approvalArtifact)) return { ok: false, reason: 'store-failed' };
    const policy: Versioned<PolicyBody> = {
      ref: { id: randomUUID(), revision: 1, digest: candidateDigest },
      body: structuredClone(checked.value), previous: null,
      sourceRefs: [...new Set([...request.sourceRefs, receipt.id])],
    };
    return { ok: true, policy, receipt, approvalRef: JSON.stringify(ref) };
  } catch {
    return { ok: false, reason: controller.signal.aborted ? (timedOut ? 'timeout' : 'cancelled') : answered ? 'store-failed' : 'service-unavailable' };
  } finally {
    if (timer) clearTimeout(timer);
    execution.signal?.removeEventListener('abort', cancel);
  }
}

/** Reads the receipt through the injected abstraction and binds it to the exact policy, session, repository and source set. */
export async function verifyPlanningPolicyApproval(
  artifactStore: ContractArtifactStore | undefined,
  contract: unknown,
  context: { sessionId: string; repoDir: string },
  allowedSourceRefs: ReadonlySet<string>,
  expectedRunnerScan?: { ref: ArtifactRef; context: { repoDir: string; targetBranch?: string | null; baselineSha?: string | null } },
): Promise<{ ok: true; policy: Versioned<PolicyBody>; receipt: ApprovalReceipt; runnerScanArtifact?: { ref: ArtifactRef; record: RunnerScanArtifactRecord } } | { ok: false; reason: 'store-unavailable' | 'invalid-contract' | 'receipt-unavailable' }> {
  if (!artifactStore || typeof artifactStore.readJson !== 'function') return { ok: false, reason: 'store-unavailable' };
  if (!exactPlainObject(contract, ['version', 'policy', 'approvalRef']) || contract.version !== 2
    || !exactPlainObject(contract.policy, ['ref', 'body', 'previous', 'sourceRefs'])) return { ok: false, reason: 'invalid-contract' };
  const policy = contract.policy as unknown as Versioned<PolicyBody>;
  const ref = parseApprovalRef(contract.approvalRef);
  if (!ref || ref.complete !== true || ref.mediaType !== 'application/json'
    || !exactPlainObject(policy.ref, ['id', 'revision', 'digest']) || typeof policy.ref.id !== 'string'
    || !Number.isInteger(policy.ref.revision) || policy.ref.revision !== 1 || typeof policy.ref.digest !== 'string'
    || !validatePolicy(policy.body).ok || policy.body.repo.repoDir !== context.repoDir
    || policy.previous !== null || canonicalDigest(policy.body) !== policy.ref.digest
    || !Array.isArray(policy.sourceRefs) || policy.sourceRefs.some(source => typeof source !== 'string' || !source.trim())) {
    return { ok: false, reason: 'invalid-contract' };
  }
  let approvalArtifact: unknown;
  try { approvalArtifact = await artifactStore.readJson(ref); } catch { return { ok: false, reason: 'receipt-unavailable' }; }
  if (canonicalDigest(approvalArtifact) !== ref.sha256
    || !exactPlainObject(approvalArtifact, ['version', 'kind', 'receipt', 'runnerScanRef', 'runnerScanDigest'])
    || approvalArtifact.version !== 1 || approvalArtifact.kind !== 'planning-policy-approval') return { ok: false, reason: 'invalid-contract' };
  let runnerScanArtifact: { ref: ArtifactRef; record: RunnerScanArtifactRecord } | undefined;
  const effectiveSourceRefs = new Set(allowedSourceRefs);
  if (expectedRunnerScan) {
    if (!approvalArtifactRef(approvalArtifact.runnerScanRef)
      || canonicalDigest(approvalArtifact.runnerScanRef) !== canonicalDigest(expectedRunnerScan.ref)
      || approvalArtifact.runnerScanDigest !== expectedRunnerScan.ref.sha256) return { ok: false, reason: 'invalid-contract' };
    const storedScan = await readRunnerScanArtifact(artifactStore, expectedRunnerScan.ref, expectedRunnerScan.context);
    if (!storedScan.ok) return { ok: false, reason: storedScan.reason === 'store-unavailable' ? 'store-unavailable' : 'receipt-unavailable' };
    runnerScanArtifact = { ref: storedScan.ref, record: storedScan.record };
    effectiveSourceRefs.add(`runnerScan:${storedScan.ref.sha256}`);
    for (const source of storedScan.record.sourceRefs) effectiveSourceRefs.add(source);
    if (!policy.sourceRefs.includes(`runnerScan:${storedScan.ref.sha256}`)
      || storedScan.record.sourceRefs.some(source => !policy.sourceRefs.includes(source))) return { ok: false, reason: 'invalid-contract' };
  } else if (approvalArtifact.runnerScanRef !== null || approvalArtifact.runnerScanDigest !== null) {
    return { ok: false, reason: 'invalid-contract' };
  }
  const receipt: unknown = approvalArtifact.receipt;
  if (!exactPlainObject(receipt, ['id', 'requestId', 'candidateDigest', 'context', 'decision', 'source', 'answeredAt'])
    || typeof receipt.id !== 'string' || !receipt.id.trim() || typeof receipt.requestId !== 'string' || !receipt.requestId.trim()
    || receipt.candidateDigest !== policy.ref.digest || receipt.decision !== 'approved' || receipt.source !== 'userQuestions'
    || typeof receipt.answeredAt !== 'number' || !Number.isFinite(receipt.answeredAt) || receipt.answeredAt < 0
    || !exactPlainObject(receipt.context, ['kind', 'sessionId', 'repoDir']) || receipt.context.kind !== 'planning'
    || receipt.context.sessionId !== context.sessionId || receipt.context.repoDir !== context.repoDir
    || !policy.sourceRefs.includes(receipt.id as string)
    || policy.sourceRefs.some(source => source !== receipt.id && !effectiveSourceRefs.has(source))) {
    return { ok: false, reason: 'invalid-contract' };
  }
  return { ok: true, policy: structuredClone(policy), receipt: structuredClone(receipt) as ApprovalReceipt, ...(runnerScanArtifact ? { runnerScanArtifact } : {}) };
}
/** One response, scoped to this immutable candidate; no approval token is retained. */
export async function requestTddPlanConfirmation(userQuestions: UserQuestionsLike | undefined, request: TddPlanConfirmationRequest, execution?: { agent?: unknown; signal?: AbortSignal }): Promise<TddPlanConfirmationResult> {
  if (!userQuestions) return { ok: false, reason: 'service-unavailable' };
  if (execution?.signal?.aborted) return { ok: false, reason: 'cancelled' };
  const checked = validateTddPlan(request.plan);
  if (!checked.ok) return { ok: false, reason: 'invalid-answer' };
  const plan = checked.value;
  const context = structuredClone(request.context);
  const planSha256 = tddPlanSha256(plan);
  const controller = new AbortController();
  let timedOut = false;
  const cancel = () => controller.abort(execution?.signal?.reason);
  execution?.signal?.addEventListener('abort', cancel, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    timer = setTimeout(() => { timedOut = true; controller.abort(new Error('TDD confirmation timed out')); }, 120_000);
    // Await the cooperative answerer through abort so its pending UI request is released before returning.
    const response = await userQuestions.ask({ agent: execution?.agent, signal: controller.signal, questions: [{ id: 'tdd-plan-approval', header: 'TDD 计划确认',
        question: '是否批准下面这一份精确的 TDD 计划？取消或超时后保持阻塞；请解决问题后重新发起确认。',
        detail: JSON.stringify({ plan, planSha256, context }, null, 2),
        options: [{ label: '批准本次修订' }, { label: '取消并保持阻塞' }],
      }] });
    if (controller.signal.aborted) return { ok: false, reason: timedOut ? 'timeout' : 'cancelled' };
    const answers = response?.answers;
    if (!Array.isArray(answers) || answers.length !== 1) return { ok: false, reason: 'invalid-answer' };
    const answer = answers[0];
    if (!answer || answer.id !== 'tdd-plan-approval' || !Array.isArray(answer.selected) || answer.selected.length !== 1 || answer.custom) return { ok: false, reason: 'invalid-answer' };
    if (answer.selected[0] === '取消并保持阻塞') return { ok: false, reason: 'declined' };
    if (answer.selected[0] !== '批准本次修订') return { ok: false, reason: 'invalid-answer' };
    return { ok: true, planSha256, context };
  } catch { return { ok: false, reason: controller.signal.aborted ? (timedOut ? 'timeout' : 'cancelled') : 'service-unavailable' }; }
  finally {
    if (timer) clearTimeout(timer);
    execution?.signal?.removeEventListener('abort', cancel);
  }
}
