import type { BoardState, Role, Task, TaskMode } from './types.js';
import { reviewDeliveryTarget } from './current-review-evidence.js';
import {
  canonicalDigest, type GreenFailureEntry, type RepoBinding, type ReviewTarget, type RunRecord,
} from './execution-contract.js';
import { countGreenWindowTrueFailures } from './contract-budget.js';
import { approvedRepoBindings, matchesApprovedRepoBaseline } from './contract-policy.js';
import { validateDeliveryReviewTargetShape, validatePlanReviewTargetShape } from './review-target.js';

export const RUNTIME_EVENT_KINDS = [
  'runtime/adopted',
  'runtime/policy-upgraded',
  'runtime/round-opened',
  'runtime/phase-card-created',
  'runtime/attempt-reserved',
  'runtime/delivery-anchor-bound',
  'runtime/attempt-started',
  'runtime/attempt-ended',
  'runtime/retry-scheduled',
  'runtime/retry-cancelled',
  'runtime/interrupted',
  'runtime/continue-requested',
  'runtime/tool-used',
  'runtime/tool-result',
  'runtime/tool-finalized',
  'runtime/launch-prepared',
  'runtime/launch-observed',
  'runtime/quality-extension-granted',
  'runtime/quality-run-bound',
  'runtime/dt-recheck-run-bound',
  'runtime/rework-bound',
  'runtime/completion-intent',
  'runtime/finalization-pending',
  'runtime/finalization-settled',
] as const;

export type RuntimeEventKind = typeof RUNTIME_EVENT_KINDS[number];
export type RuntimeTaskStatus = 'todo' | 'ready' | 'running' | 'interrupted' | 'blocked' | 'done' | 'archived';
export type RuntimePhase = 'p' | 'pt' | 'w2' | 'd' | 'dt' | 'w3';
export type RuntimeFailureCategory =
  | 'correctable-input'
  | 'contract-evidence-missing'
  | 'real-quality-failure'
  | 'environment-unavailable'
  | 'runtime-assembly'
  | 'session-protocol'
  | 'permission-denied'
  | 'unknown';
export type RuntimeStopCode =
  | 'user-cancelled'
  | 'host-interrupted'
  | 'model-unavailable'
  | 'runtime-unavailable'
  | 'configuration-invalid'
  | 'activity-unknown'
  | 'closeout-missing'
  | 'runtime-limit'
  | 'tool-limit'
  | 'green-limit'
  | 'rework-limit'
  | 'unknown';

export interface RuntimeTargetTask {
  kind: 'task';
  chainId: string;
  taskId: string;
}

export interface RuntimeTargetOrchestration {
  kind: 'orchestration';
  chainId: string;
  phase: RuntimePhase;
}

export type RuntimeTarget = RuntimeTargetTask | RuntimeTargetOrchestration;

export interface RuntimeIdentity {
  target: RuntimeTarget;
  roundId: string;
  attemptId: string;
  sessionId: string;
}

/** Pure receipt created by a trusted control adapter; never accepted from tool arguments. */
export interface RuntimeControlReceipt {
  controlId: string;
  origin: 'board' | 'main-user' | 'role-user' | 'role-command' | 'blocked-disposition';
  action: 'continue-runtime' | 'unblock-task' | 'cancel-runtime' | 'release-waived-gate';
  ownerSessionId: string;
  messageId?: string;
  rpcId?: string;
  /** Host-minted slash-command execution id for a bound role task session. */
  commandId?: string;
  /** Idempotency key of the persisted continuation request. */
  requestId?: string;
  target: RuntimeTarget;
  expectedInterruptionId: string;
  qualityScope: string[];
  /** Proof that the previous Host activity was stopped before this round opened. */
  quiescence: RuntimeBlockedDispositionQuiescence;
}

export interface RuntimeActivationContext {
  roleContextDigest: string;
  taskFactsDigest: string;
  contractRefs: string[];
  reviewTarget?: ReviewTarget;
}

export interface RuntimePolicySnapshot {
  /** Present only on chains adopted with the D worktree-anchor execution protocol. */
  deliveryAnchorVersion?: 1;
  /** Present only on chains whose blocked tasks use unique V2 disposition epochs. */
  blockedDispositionVersion?: 1;
  /** New chains require a persisted, blocker-specific resolution proof. */
  blockedConditionVersion?: 1;
  maxAttemptsPerRound: number;
  maxCallsPerToolPerRound: number;
  unchangedFailureLimit: number;
  closeoutReminders: number;
  maxTrueGreenFailures: number;
  maxReworksPerRole: { pt: number; dt: number };
  probeTimeoutMs: number;
  launchTimeoutMs: number;
  retryDelaysMs: number[];
  heartbeat: { minIntervalMs: number; maxCountedCalls: number; maxTotalCalls: number };
}

export interface PhaseCardAdmission {
  admissionId: string;
  identity: RuntimeIdentity;
  expectedAssignee: Role | 'w';
  expectedMode: TaskMode;
  canonicalParentIds: string[];
  phaseRevision: number;
  acceptanceCandidateDigest: string | null;
  acceptanceRound: number | null;
}

export interface RuntimeBlockEpoch {
  id: string;
  identity: RuntimeIdentity | null;
  reasonDigest: string;
}

export type RuntimeBlockedDisposition = 'continue' | 'external-fixed' | 'redirect' | 'abandon';

interface RuntimeHostQuiescenceEvidenceBase {
  sessionId: string;
  agentId: string;
  /** Whether the previous Agent still existed when the Host inventory was checked. */
  agentPresence?: 'present' | 'absent';
  liveDescendantAgentIds: string[];
  stoppedJobIds?: string[];
  terminalSessionIds: string[];
  inactiveOneShotDescendantIds: string[];
}

export type RuntimeHostQuiescenceEvidence = RuntimeHostQuiescenceEvidenceBase & {
  drainedContinuableChildIds: string[];
};

export type RuntimeBlockedDispositionQuiescence =
  | { kind: 'host-agent'; evidence: RuntimeHostQuiescenceEvidence }
  | { kind: 'never-launched'; sessionId: string; attemptCount: 0; launchCount: 0 };

export interface RuntimeBlockedDispositionInput {
  requestId: string;
  taskId: string;
  expectedBlockEpochId: string;
  disposition: RuntimeBlockedDisposition;
  reason: string;
}

/** Only RuntimeControlService can mint this object; KanbanService verifies object identity. */
export interface RuntimeOcrCondition {
  kind: 'ocr-preflight-available';
  binding: {
    identity: RuntimeIdentity;
    endedSeq: number;
    blockedSeq: number;
    cwd: string;
    factsDigest: string;
  };
  version: string;
  binPath: string;
  checkedAt: number;
}

/** Resolution proof for a watchdog stale-reclaim block: no external condition
 *  can be re-probed; the exact block epoch and settled runtime owner are the
 *  proof, and Host quiescence is attached to the disposition control. */
export interface RuntimeStaleReclaimCondition {
  kind: 'runtime-stale-reclaimed';
  binding: {
    blockSeq: number;
    identity: RuntimeIdentity;
    reasonDigest: string;
  };
  checkedAt: number;
}

export interface RuntimeEnvironmentContinuationCondition {
  kind: 'runtime-environment-continue-requested';
  binding: {
    blockSeq: number;
    identity: RuntimeIdentity | null;
    reasonDigest: string;
  };
  checkedAt: number;
}

/** Resolution proof for a correctable-exhausted blocker: the same completion
 *  preflight that rejected the card now passes on the same handoff facts. */
export interface RuntimeChecklistRecheckCondition {
  kind: 'runtime-checklist-recheck-resolved';
  binding: {
    blockSeq: number;
    reasonDigest: string;
    handoffDigest: string;
  };
  checkedAt: number;
}

export type RuntimeBlockedDispositionCondition = RuntimeOcrCondition | RuntimeStaleReclaimCondition
  | RuntimeEnvironmentContinuationCondition | RuntimeChecklistRecheckCondition
  | RuntimeReviewConclusionVoidCondition | RuntimeAuthorDispositionCondition
  | RuntimeBudgetWindowCondition;

/** Resolution proof for a review-conclusion blocker: the recorded review
 *  conclusion no longer satisfies the current acceptance rules, so it cannot
 *  hold the reviewer card. The reviewer delivers a fresh conclusion instead. */
/** Resolution proof for a card an agent or a human blocked on its own
 *  judgment. No system fact has to be re-proved; the human disposition is the
 *  proof and the completion gate still guards the delivery. */
export interface RuntimeAuthorDispositionCondition {
  kind: 'runtime-author-disposition-release';
  binding: {
    blockSeq: number;
    reasonDigest: string;
  };
  checkedAt: number;
}

/** Resolution proof for an exhausted retry or gate budget. The release opens
 *  the next finite window; the quality budget stays untouched. */
export interface RuntimeBudgetWindowCondition {
  kind: 'runtime-budget-window-release';
  binding: {
    blockSeq: number;
    reasonDigest: string;
  };
  checkedAt: number;
}

export interface RuntimeReviewConclusionVoidCondition {
  kind: 'runtime-review-conclusion-void';
  binding: {
    blockSeq: number;
    reasonDigest: string;
  };
  checkedAt: number;
}

export interface RuntimeRevisionApprovalProof {
  candidateId: string;
  candidateRef: { id: string; revision: number; digest: string };
  approvalId: string;
  approvalDigest: string;
  sourcePolicyRef: { id: string; revision: number; digest: string };
  sourcePlanRef: { id: string; revision: number; digest: string };
  codeDigest: string;
}

export interface RuntimeBlockedDispositionControl extends RuntimeBlockedDispositionInput {
  /** Absent only in historical disposition receipts predating condition proof. */
  condition?: RuntimeBlockedDispositionCondition;
  /** Present only for a persisted, exact user-approved D plan amendment. */
  revisionApproval?: RuntimeRevisionApprovalProof;
  target: RuntimeTargetTask;
  blockEpochId: string;
  previousIdentity: RuntimeIdentity | null;
  ownerSessionId: string;
  peerId: string;
  controlRef: string;
  actionDigest: string;
  quiescence: RuntimeBlockedDispositionQuiescence;
}

export interface RuntimeBlockedDispositionReceipt extends RuntimeBlockedDispositionControl {
  blockedSeq: number;
  previousRoundId: string | null;
  roundId: string;
  reasonDigest: string;
  quiescenceDigest: string;
}

export function runtimeBlockedDispositionActionDigest(input: Pick<RuntimeBlockedDispositionControl,
  'requestId' | 'target' | 'blockEpochId' | 'disposition' | 'reason' | 'peerId' | 'revisionApproval'>): string {
  return canonicalDigest({
    requestId: input.requestId,
    target: input.target,
    blockEpochId: input.blockEpochId,
    disposition: input.disposition,
    reason: input.reason,
    peerId: input.peerId,
    ...(input.revisionApproval ? { revisionApproval: input.revisionApproval } : {}),
  });
}

export function runtimeBlockedDispositionQuiescenceDigest(quiescence: RuntimeBlockedDispositionQuiescence): string {
  return canonicalDigest(quiescence);
}

export type RuntimeBlockedDispositionResult =
  | { ok: true; roundId: string; disposition: RuntimeBlockedDisposition }
  | { ok: false; code: 'stale-block' | 'activity-unknown' | 'condition-unverified' | 'unsupported-disposition' | 'unavailable' | 'permission-denied' | 'ambiguous-target'; detail: string };

export interface RuntimeInterruption {
  id: string;
  identity: RuntimeIdentity | null;
  target: RuntimeTarget;
  code: RuntimeStopCode;
  category: RuntimeFailureCategory;
  source: 'host' | 'gate' | 'tool' | 'role-report' | 'watchdog';
  confidence: 'verified' | 'reported' | 'unknown';
  detail: string;
  evidenceRefs: string[];
}

export interface ContinueRuntimeInput {
  requestId: string;
  target: RuntimeTarget;
  expectedInterruptionId: string;
  continuationNote?: string;
}

export type ContinueRuntimeResult =
  | { ok: true; roundId: string; delivery: 'dispatch' | 'adopt-live-input' | 'already-active' }
  | {
      ok: false;
      code: 'historical-target' | 'terminal-target' | 'real-blocker' | 'activity-unknown'
        | 'unavailable' | 'ambiguous-target' | 'permission-denied' | 'stale-interruption';
      detail: string;
    };

export interface RuntimeToolUse {
  callId: string;
  tool: string;
  signatureDigest: string;
  contextDigest: string;
  counterClass: 'ordinary' | 'closeout' | 'read-only' | 'heartbeat' | 'host-owned';
  /** Diagnostic-only invocation (kanban_complete dryRun); never advances the task. */
  dryRun?: boolean;
}

export interface RuntimeToolResult {
  callId: string;
  stage: 'dispatch' | 'final';
  outcome: 'success' | 'failure' | 'cancelled' | 'unknown';
  stableCode: string | null;
  evidenceRefs: string[];
}

export type RuntimeToolUseAdmission =
  | { allowed: true }
  | { allowed: false; code: 'duplicate-call' | 'stale-attempt' | 'tool-limit' | 'unchanged-failure-limit'; detail: string };

export interface RuntimeRound {
  id: string;
  target: RuntimeTarget;
  previousRoundId: string | null;
  cause: 'initial' | 'continue' | 'blocked-disposition';
  controlRef: string;
  policySnapshot: RuntimePolicySnapshot;
  openedAt: number;
}

export interface RuntimeAttempt {
  identity: RuntimeIdentity;
  ordinal: number;
  launchRequestId: string | null;
  status: 'reserved' | 'active' | 'settled';
  turn: number | null;
  step: number | null;
  outcome: 'success' | 'failure' | 'cancelled' | 'unknown' | null;
  failure: Record<string, unknown> | null;
  roleContextDigest?: string;
  taskFactsDigest?: string;
  contractRefs?: string[];
  reviewTarget?: ReviewTarget;
}

export interface RuntimeRetrySchedule {
  target: RuntimeTarget;
  roundId: string;
  previousAttemptId: string;
  nextOrdinal: number;
  notBefore: number;
  causeRefs: string[];
  cancelled: boolean;
}

export interface RuntimeCurrentTarget {
  target: RuntimeTarget;
  roundId: string;
  attemptId: string | null;
  interruptionId: string | null;
}

export interface RuntimeContinueReceipt {
  requestId: string;
  target: RuntimeTarget;
  expectedInterruptionId: string;
  controlRef: string;
  sourceKind: 'board' | 'main-user' | 'role-user' | 'role-command' | 'blocked-disposition';
  roundId: string | null;
  qualityScope: string[];
  continuationNote?: string;
  /** Proof that the previous Host activity was stopped before this round opened. */
  quiescence?: RuntimeBlockedDispositionQuiescence;
}

export interface BoundRuntimeToolUse {
  identity: RuntimeIdentity;
  use: RuntimeToolUse;
  recordedAt?: number;
}

export interface BoundRuntimeToolResult {
  identity: RuntimeIdentity;
  result: RuntimeToolResult;
}

export interface RuntimeLaunch {
  identity: RuntimeIdentity;
  launchRequestId: string;
  messageId: string;
  contentRef: string;
  contentDigest: string;
  notBefore: number;
  status: 'prepared' | 'queued' | 'claimed' | 'activated' | 'rejected' | 'unknown';
  evidenceRefs: string[];
}

export interface RuntimeQualityWindow {
  id: string;
  chainId: string;
  scope: { kind: 'green'; obligationId: string } | { kind: 'rework'; role: 'pt' | 'dt'; reviewRootId: string };
  grantRef: string;
  policyRef: string;
  planRef: string;
  limit: number;
  startingSeq: number;
  createdByControlId: string;
}

export interface RuntimeQualityRunBinding {
  runId: string;
  windowIds: string[];
  identity: RuntimeIdentity;
}

export interface RuntimeDtRecheckRunBinding {
  runId: string;
  deliveryTaskId: string;
  identity: RuntimeIdentity;
}

export interface RuntimeReworkBinding {
  reworkTaskId: string;
  windowId: string;
  reviewRootId: string;
}

export interface RuntimeCompletionIntent {
  requestId: string;
  identity: RuntimeIdentity;
  actor: string;
  contentRef: string;
  digest: string;
  contractRefs: string[];
}

export interface RuntimeFinalization {
  operationKey: string;
  completionRequestId: string;
  kind: string;
  target: RuntimeTarget;
  evidenceRefs: string[];
  result: 'pending' | 'success' | 'failed' | 'unknown';
}

export interface RuntimePhaseCardReceipt {
  target: RuntimeTargetOrchestration;
  admissionId: string;
  phaseRevision: number;
  createRequestId: string;
  callId: string;
  taskId: string;
  assignee: string;
  mode: string;
  parentTaskIds: string[];
  /** Candidate version used to admit W3; absent only on historical receipts. */
  acceptanceCandidateDigest?: string | null;
  /** Human acceptance epoch paired with the candidate; absent only historically. */
  acceptanceRound?: number | null;
}

export interface RuntimeDeliveryAnchorInput {
  path: string;
  status: string;
  sha256: string | null;
}

/** System-bound state captured before a newly adopted V2 D task can execute tools. */
export interface RuntimeDeliveryAnchor {
  identity: RuntimeIdentity;
  chainId: string;
  taskId: string;
  repoDir: string;
  commonGitDir: string;
  worktreeDir: string;
  branch: string;
  baseSha: string;
  sourceTaskId: string | null;
  initialStatusSha256: string;
  initialFiles: RuntimeDeliveryAnchorInput[];
  /** Optional mode added after the original checkout-only anchor contract. */
  executionMode?: 'checkout' | 'in-repo-worktree';
}

export interface RuntimeIndex {
  adoptedChains: Map<string, RuntimePolicySnapshot>;
  rounds: Map<string, RuntimeRound>;
  attempts: Map<string, RuntimeAttempt>;
  retrySchedules: Map<string, RuntimeRetrySchedule>;
  currentByTarget: Map<string, RuntimeCurrentTarget>;
  interruptions: Map<string, RuntimeInterruption>;
  continueReceipts: Map<string, RuntimeContinueReceipt>;
  phaseCards: Map<string, RuntimePhaseCardReceipt>;
  /** Anchors for one D task, ordered by the approved repository binding order. */
  deliveryAnchors: Map<string, readonly RuntimeDeliveryAnchor[]>;
  toolUses: Map<string, BoundRuntimeToolUse>;
  toolResults: Map<string, BoundRuntimeToolResult>;
  launches: Map<string, RuntimeLaunch>;
  qualityWindows: Map<string, RuntimeQualityWindow>;
  qualityRunBindings: Map<string, RuntimeQualityRunBinding>;
  dtRecheckRunBindings: Map<string, RuntimeDtRecheckRunBinding>;
  reworkBindings: Map<string, RuntimeReworkBinding>;
  completionIntents: Map<string, RuntimeCompletionIntent>;
  finalization: Map<string, RuntimeFinalization>;
}

type RuntimeIndexWireMap = {
  [Key in Exclude<keyof RuntimeIndex, 'deliveryAnchors'>]: RuntimeIndex[Key] extends Map<string, infer Value> ? Array<[string, Value]> : never;
};

export type RuntimeIndexWire = RuntimeIndexWireMap & {
  /**
   * Current wire protocol: one per-task anchor array. Legacy snapshots may still
   * carry a single anchor object for a task; runtimeIndexFromWire normalizes it.
   */
  deliveryAnchors: Array<[string, readonly RuntimeDeliveryAnchor[] | RuntimeDeliveryAnchor]>;
};

export function deliveryAnchorsForTask(
  runtime: Pick<RuntimeIndex, 'deliveryAnchors'>,
  taskId: string,
): readonly RuntimeDeliveryAnchor[] {
  const stored: unknown = runtime.deliveryAnchors.get(taskId);
  if (stored === undefined) return [];
  return Array.isArray(stored) ? stored as readonly RuntimeDeliveryAnchor[] : [stored as RuntimeDeliveryAnchor];
}

export function deliveryAnchorForRepo(
  runtime: Pick<RuntimeIndex, 'deliveryAnchors'>,
  taskId: string,
  repoDir: string,
  sameRepo: (left: string, right: string) => boolean = (left, right) => left === right,
): RuntimeDeliveryAnchor | undefined {
  const anchors = deliveryAnchorsForTask(runtime, taskId);
  const exact = anchors.find(anchor => typeof anchor.repoDir === 'string' && typeof repoDir === 'string' && sameRepo(anchor.repoDir, repoDir));
  if (exact) return exact;
  // Legacy single-anchor snapshots and pre-per-repo fixtures may omit repoDir.
  return anchors.length === 1 && !anchors[0]!.repoDir ? anchors[0] : undefined;
}

export function missingApprovedDeliveryAnchorRepoDirs(
  anchors: readonly RuntimeDeliveryAnchor[],
  approvedRepoDirs: readonly string[],
): string[] {
  return approvedRepoDirs.filter(repoDir => !anchors.some(anchor => anchor.repoDir === repoDir));
}

export type DeliveryAnchorSetIssue =
  | { code: 'anchor-missing-for-repo'; missingRepoDirs: string[]; message: string }
  | { code: 'anchor-set-binding-mismatch'; missingRepoDirs: []; message: string };

/** Validate the persisted anchor set against the task binding and every approved repository. */
export function deliveryAnchorSetIssue(input: {
  anchors: readonly RuntimeDeliveryAnchor[];
  chainId: string;
  taskId: string;
  approvedRepoDirs: readonly string[];
  target?: RuntimeTarget;
  sessionId?: string;
}): DeliveryAnchorSetIssue | null {
  const mismatch = input.anchors.length === 0 || input.anchors.some(anchor =>
    anchor.chainId !== input.chainId || anchor.taskId !== input.taskId
    || anchor.identity.target.kind !== 'task' || anchor.identity.target.chainId !== input.chainId
    || anchor.identity.target.taskId !== input.taskId
    || (input.target !== undefined && runtimeTargetKey(anchor.identity.target) !== runtimeTargetKey(input.target))
    || (input.sessionId !== undefined && anchor.identity.sessionId !== input.sessionId));
  if (mismatch) {
    return {
      code: 'anchor-set-binding-mismatch', missingRepoDirs: [],
      message: 'the persisted delivery worktree anchor set does not bind this exact task attempt',
    };
  }
  const missingRepoDirs = missingApprovedDeliveryAnchorRepoDirs(input.anchors, input.approvedRepoDirs);
  if (missingRepoDirs.length > 0) {
    return {
      code: 'anchor-missing-for-repo', missingRepoDirs,
      message: `[anchor-missing-for-repo]: every approved repository requires a persisted delivery worktree anchor before the D attempt can proceed (missing: ${missingRepoDirs.join(', ')}). Bind a delivery worktree anchor for each approved repository, then retry.`,
    };
  }
  return null;
}

/** Resolve all multi-repository sources before binding any rework anchor. Replay uses the same evidence as dispatch. */
export function resolveReworkSources(
  state: Pick<BoardState, 'tasks' | 'runtime' | 'handoffs'>, chainId: string, sourceTaskId: string,
  bindings: readonly RepoBinding[], candidate?: RuntimeDeliveryAnchor,
): ReadonlyMap<string, { anchor: RuntimeDeliveryAnchor; commit: string }> {
  const invalid = (reason: string) => new Error('[rework-source] ' + reason + '; restore the completed D handoff and anchors in approved repository order, then retry');
  const task = state.tasks.get(sourceTaskId);
  if (!task || task.id !== sourceTaskId || task.chainId !== chainId || task.assignee !== 'd' || task.mode !== 'execute' || task.status !== 'done') {
    throw invalid('expected a completed source D task in the same chain');
  }
  const metadata = state.handoffs.get(sourceTaskId)?.metadata;
  const extras = metadata?.['additional_deliveries'];
  if (!Array.isArray(extras) || extras.length !== bindings.length - 1) throw invalid('additional_deliveries must cover each additional repository exactly once');
  const anchors = deliveryAnchorsForTask(state.runtime, sourceTaskId);
  const issue = deliveryAnchorSetIssue({ anchors, chainId, taskId: sourceTaskId, approvedRepoDirs: bindings.map(binding => binding.repoDir) });
  if (issue || anchors.length !== bindings.length) throw invalid(issue?.message ?? 'source anchor count differs from the approved repository count');
  const sources = new Map<string, { anchor: RuntimeDeliveryAnchor; commit: string }>();
  for (const [index, binding] of bindings.entries()) {
    const anchor = anchors[index]!;
    const delivery = reviewDeliveryTarget(metadata, index);
    const extra: unknown = extras[index - 1];
    if (!delivery || anchor.repoDir !== binding.repoDir || sources.has(binding.repoDir)
      || (index > 0 && (!isPlainRecord(extra) || extra['repo'] !== binding.repoDir))
      || anchor.branch !== binding.targetBranch || delivery.branch !== anchor.branch
      || delivery.worktree !== anchor.worktreeDir
      || (binding.executionDir !== undefined && binding.executionDir !== anchor.worktreeDir)) {
      throw invalid('source delivery or anchor mismatch at repository ' + index + ': ' + binding.repoDir);
    }
    sources.set(binding.repoDir, { anchor, commit: delivery.commit });
  }
  if (candidate) {
    const source = sources.get(candidate.repoDir);
    if (!source || candidate.sourceTaskId !== sourceTaskId || candidate.baseSha !== source.commit
      || candidate.worktreeDir !== source.anchor.worktreeDir || candidate.branch !== source.anchor.branch
      || candidate.commonGitDir !== source.anchor.commonGitDir) {
      throw invalid('rework anchor must inherit the source commit, branch and checkout for ' + candidate.repoDir);
    }
  }
  return sources;
}

/** Validate the approved repository/base binding of one persisted delivery anchor. */
export function deliveryAnchorSourceIssue(
  state: Pick<BoardState, 'tasks' | 'runtime' | 'handoffs' | 'contracts'>,
  task: Task,
  anchor: RuntimeDeliveryAnchor,
): string | null {
  const active = state.contracts?.active.get(task.chainId);
  const policy = active ? state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`) : undefined;
  const bindings = policy ? approvedRepoBindings(policy.body) : [];
  if (anchor.sourceTaskId && bindings.length > 1) {
    resolveReworkSources(state, task.chainId, anchor.sourceTaskId, bindings, anchor);
    return null;
  }
  if (anchor.sourceTaskId) {
    const source = state.tasks.get(anchor.sourceTaskId);
    const metadata = source ? state.handoffs.get(source.id)?.metadata : undefined;
    if (!source || source.chainId !== task.chainId || source.assignee !== 'd' || source.mode !== 'execute'
      || source.status !== 'done' || metadata?.['commit_hash'] !== anchor.baseSha) {
      return 'rework delivery anchor must use the completed source D commit';
    }
    return null;
  }
  return matchesApprovedRepoBaseline(policy?.body, anchor.repoDir, anchor.baseSha)
    ? null
    : 'initial delivery anchor must use the approved repository baseline; bind repoDir and baseSha from the same approved policy binding, then retry';
}

export function emptyRuntimeIndex(): RuntimeIndex {
  return {
    adoptedChains: new Map(),
    rounds: new Map(),
    attempts: new Map(),
    retrySchedules: new Map(),
    currentByTarget: new Map(),
    interruptions: new Map(),
    continueReceipts: new Map(),
    phaseCards: new Map(),
    deliveryAnchors: new Map(),
    toolUses: new Map(),
    toolResults: new Map(),
    launches: new Map(),
    qualityWindows: new Map(),
    qualityRunBindings: new Map(),
    dtRecheckRunBindings: new Map(),
    reworkBindings: new Map(),
    completionIntents: new Map(),
    finalization: new Map(),
  };
}

export function runtimeIndexToWire(index: RuntimeIndex): RuntimeIndexWire {
  return {
    adoptedChains: [...index.adoptedChains],
    rounds: [...index.rounds],
    attempts: [...index.attempts],
    retrySchedules: [...index.retrySchedules],
    currentByTarget: [...index.currentByTarget],
    interruptions: [...index.interruptions],
    continueReceipts: [...index.continueReceipts],
    phaseCards: [...index.phaseCards],
    // The wire shape carries per-task arrays; legacy single-object entries are upgraded.
    deliveryAnchors: [...index.deliveryAnchors.keys()].map(taskId =>
      [taskId, deliveryAnchorsForTask(index, taskId)] as [string, readonly RuntimeDeliveryAnchor[]]),
    toolUses: [...index.toolUses],
    toolResults: [...index.toolResults],
    launches: [...index.launches],
    qualityWindows: [...index.qualityWindows],
    qualityRunBindings: [...index.qualityRunBindings],
    dtRecheckRunBindings: [...index.dtRecheckRunBindings],
    reworkBindings: [...index.reworkBindings],
    completionIntents: [...index.completionIntents],
    finalization: [...index.finalization],
  };
}

export function runtimeIndexFromWire(wire: RuntimeIndexWire): RuntimeIndex {
  const deliveryAnchors = new Map<string, readonly RuntimeDeliveryAnchor[]>();
  for (const [taskId, value] of wire.deliveryAnchors ?? []) {
    const anchors: readonly RuntimeDeliveryAnchor[] = Array.isArray(value)
      ? value as readonly RuntimeDeliveryAnchor[]
      : [value as RuntimeDeliveryAnchor];
    deliveryAnchors.set(taskId, anchors);
  }
  return {
    adoptedChains: new Map(wire.adoptedChains),
    rounds: new Map(wire.rounds),
    attempts: new Map(wire.attempts),
    retrySchedules: new Map(wire.retrySchedules),
    currentByTarget: new Map(wire.currentByTarget),
    interruptions: new Map(wire.interruptions),
    continueReceipts: new Map(wire.continueReceipts),
    phaseCards: new Map(wire.phaseCards),
    deliveryAnchors,
    toolUses: new Map(wire.toolUses),
    toolResults: new Map(wire.toolResults),
    launches: new Map(wire.launches),
    qualityWindows: new Map(wire.qualityWindows),
    qualityRunBindings: new Map(wire.qualityRunBindings),
    dtRecheckRunBindings: new Map(wire.dtRecheckRunBindings ?? []),
    reworkBindings: new Map(wire.reworkBindings),
    completionIntents: new Map(wire.completionIntents),
    finalization: new Map(wire.finalization),
  };
}

const PAYLOAD_FIELDS: Record<RuntimeEventKind, { required: string[]; optional?: string[] }> = {
  'runtime/adopted': { required: ['version', 'policySnapshot'] },
  'runtime/policy-upgraded': {
    required: ['previousPolicySnapshot', 'policySnapshot', 'reason', 'requestId'],
    optional: ['interruptionId'],
  },
  'runtime/round-opened': { required: ['target', 'roundId', 'previousRoundId', 'cause', 'controlRef', 'policySnapshot'] },
  'runtime/phase-card-created': { required: ['target', 'admissionId', 'phaseRevision', 'createRequestId', 'callId', 'taskId', 'assignee', 'mode', 'parentTaskIds'], optional: ['acceptanceCandidateDigest', 'acceptanceRound'] },
  'runtime/attempt-reserved': { required: ['identity', 'ordinal', 'launchRequestId'] },
  'runtime/delivery-anchor-bound': { required: ['identity', 'chainId', 'taskId', 'repoDir', 'commonGitDir', 'worktreeDir', 'branch', 'baseSha', 'sourceTaskId', 'initialStatusSha256', 'initialFiles'], optional: ['executionMode'] },
  'runtime/attempt-started': { required: ['identity', 'turn', 'step', 'sessionStartSeq', 'roleContextDigest', 'taskFactsDigest', 'contractRefs'], optional: ['reviewTarget'] },
  'runtime/attempt-ended': { required: ['identity', 'outcome', 'failure', 'evidenceRefs'] },
  'runtime/retry-scheduled': { required: ['target', 'roundId', 'previousAttemptId', 'nextOrdinal', 'notBefore', 'causeRefs'] },
  'runtime/retry-cancelled': { required: ['target', 'roundId', 'scheduledOrdinal'], optional: ['controlRef', 'hostCauseRef'] },
  'runtime/interrupted': { required: ['id', 'identity', 'target', 'code', 'category', 'source', 'confidence', 'detail', 'evidenceRefs'] },
  'runtime/continue-requested': { required: ['requestId', 'target', 'expectedInterruptionId', 'controlRef', 'sourceKind'], optional: ['continuationNote', 'qualityScope', 'quiescence'] },
  'runtime/tool-used': {
    required: ['identity', 'callId', 'tool', 'signatureDigest', 'contextDigest', 'counterClass'],
    optional: ['dryRun'],
  },
  'runtime/tool-result': { required: ['identity', 'callId', 'stage', 'outcome', 'stableCode', 'evidenceRefs'] },
  'runtime/tool-finalized': { required: ['identity', 'callId', 'finalResult', 'evidenceRefs'] },
  'runtime/launch-prepared': { required: ['identity', 'launchRequestId', 'messageId', 'contentRef', 'contentDigest', 'notBefore'] },
  'runtime/launch-observed': { required: ['launchRequestId', 'status', 'evidenceRefs'] },
  'runtime/quality-extension-granted': { required: ['window', 'controlRef', 'expectedContractRefs'] },
  'runtime/quality-run-bound': { required: ['runId', 'windowIds', 'identity'] },
  'runtime/dt-recheck-run-bound': { required: ['runId', 'deliveryTaskId', 'identity'] },
  'runtime/rework-bound': { required: ['reworkTaskId', 'windowId', 'reviewRootId'] },
  'runtime/completion-intent': { required: ['requestId', 'identity', 'actor', 'contentRef', 'digest', 'contractRefs'] },
  'runtime/finalization-pending': { required: ['completionRequestId', 'operationKey', 'kind', 'target', 'evidenceRefs'] },
  'runtime/finalization-settled': { required: ['operationKey', 'result', 'evidenceRefs'] },
};

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw new Error(`runtime schema: ${label} must be a plain object`);
  }
  return value as Record<string, unknown>;
}

function strictKeys(value: Record<string, unknown>, allowed: readonly string[], required: readonly string[], label: string): void {
  for (const key of required) {
    if (!Object.hasOwn(value, key)) throw new Error(`runtime schema: ${label} is missing ${key}`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`runtime schema: unexpected ${label} key ${key}`);
  }
}

function nonEmptyString(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`runtime schema: ${label} must be a non-empty string`);
}

function safeInteger(value: unknown, label: string, minimum = 0): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) throw new Error(`runtime schema: ${label} must be an integer >= ${minimum}`);
}

function stringArray(value: unknown, label: string): asserts value is string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || item.trim().length === 0)) {
    throw new Error(`runtime schema: ${label} must be an array of non-empty strings`);
  }
}

function digest(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !/^[a-f\d]{64}$/i.test(value)) throw new Error(`runtime schema: ${label} must be a SHA-256 digest`);
}

export function isRuntimeEventKind(kind: unknown): kind is RuntimeEventKind {
  return typeof kind === 'string' && (RUNTIME_EVENT_KINDS as readonly string[]).includes(kind);
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

export function validateRuntimeTarget(value: unknown, label = 'target'): RuntimeTarget {
  const target = record(value, label);
  if (target['kind'] === 'task') {
    strictKeys(target, ['kind', 'chainId', 'taskId'], ['kind', 'chainId', 'taskId'], label);
    nonEmptyString(target['chainId'], `${label}.chainId`);
    nonEmptyString(target['taskId'], `${label}.taskId`);
    return target as unknown as RuntimeTargetTask;
  }
  if (target['kind'] === 'orchestration') {
    strictKeys(target, ['kind', 'chainId', 'phase'], ['kind', 'chainId', 'phase'], label);
    nonEmptyString(target['chainId'], `${label}.chainId`);
    if (!['p', 'pt', 'w2', 'd', 'dt', 'w3'].includes(String(target['phase']))) {
      throw new Error(`runtime schema: invalid ${label}.phase`);
    }
    return target as unknown as RuntimeTargetOrchestration;
  }
  throw new Error(`runtime schema: invalid ${label}.kind`);
}

export function validateRuntimeIdentity(value: unknown, label = 'identity'): RuntimeIdentity {
  const identity = record(value, label);
  strictKeys(identity, ['target', 'roundId', 'attemptId', 'sessionId'], ['target', 'roundId', 'attemptId', 'sessionId'], label);
  validateRuntimeTarget(identity['target'], `${label}.target`);
  nonEmptyString(identity['roundId'], `${label}.roundId`);
  nonEmptyString(identity['attemptId'], `${label}.attemptId`);
  nonEmptyString(identity['sessionId'], `${label}.sessionId`);
  return identity as unknown as RuntimeIdentity;
}

export function validateRuntimePolicySnapshot(value: unknown): RuntimePolicySnapshot {
  const policy = record(value, 'policySnapshot');
  const fields = [
    'maxAttemptsPerRound', 'maxCallsPerToolPerRound', 'unchangedFailureLimit', 'closeoutReminders',
    'maxTrueGreenFailures', 'maxReworksPerRole', 'probeTimeoutMs', 'launchTimeoutMs', 'retryDelaysMs', 'heartbeat',
  ];
  strictKeys(policy, [...fields, 'deliveryAnchorVersion', 'blockedDispositionVersion', 'blockedConditionVersion'], fields, 'policySnapshot');
  if (Object.hasOwn(policy, 'deliveryAnchorVersion') && policy['deliveryAnchorVersion'] !== 1) {
    throw new Error('runtime schema: unsupported delivery anchor version');
  }
  if (Object.hasOwn(policy, 'blockedDispositionVersion') && policy['blockedDispositionVersion'] !== 1) {
    throw new Error('runtime schema: unsupported blocked disposition version');
  }
  if (Object.hasOwn(policy, 'blockedConditionVersion') && (policy['blockedConditionVersion'] !== 1 || policy['blockedDispositionVersion'] !== 1)) {
    throw new Error('runtime schema: unsupported blocked condition version');
  }
  for (const key of [
    'maxAttemptsPerRound', 'maxCallsPerToolPerRound', 'unchangedFailureLimit',
    'maxTrueGreenFailures', 'probeTimeoutMs', 'launchTimeoutMs',
  ]) safeInteger(policy[key], `policySnapshot.${key}`, 1);
  safeInteger(policy['closeoutReminders'], 'policySnapshot.closeoutReminders');
  const reworks = record(policy['maxReworksPerRole'], 'policySnapshot.maxReworksPerRole');
  strictKeys(reworks, ['pt', 'dt'], ['pt', 'dt'], 'maxReworksPerRole');
  safeInteger(reworks['pt'], 'maxReworksPerRole.pt', 1);
  safeInteger(reworks['dt'], 'maxReworksPerRole.dt', 1);
  if (!Array.isArray(policy['retryDelaysMs']) || policy['retryDelaysMs'].some(delay => !Number.isSafeInteger(delay) || delay < 0)) {
    throw new Error('runtime schema: policySnapshot.retryDelaysMs must contain non-negative integers');
  }
  const heartbeat = record(policy['heartbeat'], 'policySnapshot.heartbeat');
  strictKeys(heartbeat, ['minIntervalMs', 'maxCountedCalls', 'maxTotalCalls'],
    ['minIntervalMs', 'maxCountedCalls', 'maxTotalCalls'], 'policySnapshot.heartbeat');
  safeInteger(heartbeat['minIntervalMs'], 'heartbeat.minIntervalMs', 1);
  safeInteger(heartbeat['maxCountedCalls'], 'heartbeat.maxCountedCalls', 1);
  safeInteger(heartbeat['maxTotalCalls'], 'heartbeat.maxTotalCalls', 1);
  return policy as unknown as RuntimePolicySnapshot;
}

function validateWindow(value: unknown): RuntimeQualityWindow {
  const window = record(value, 'quality window');
  strictKeys(window, ['id', 'chainId', 'scope', 'grantRef', 'policyRef', 'planRef', 'limit', 'startingSeq', 'createdByControlId'],
    ['id', 'chainId', 'scope', 'grantRef', 'policyRef', 'planRef', 'limit', 'startingSeq', 'createdByControlId'], 'quality window');
  for (const key of ['id', 'chainId', 'grantRef', 'policyRef', 'planRef', 'createdByControlId']) {
    nonEmptyString(window[key], `quality window.${key}`);
  }
  safeInteger(window['limit'], 'quality window.limit', 1);
  safeInteger(window['startingSeq'], 'quality window.startingSeq');
  const scope = record(window['scope'], 'quality window.scope');
  if (scope['kind'] === 'green') {
    strictKeys(scope, ['kind', 'obligationId'], ['kind', 'obligationId'], 'green quality scope');
    nonEmptyString(scope['obligationId'], 'quality window.scope.obligationId');
  } else if (scope['kind'] === 'rework') {
    strictKeys(scope, ['kind', 'role', 'reviewRootId'], ['kind', 'role', 'reviewRootId'], 'rework quality scope');
    if (scope['role'] !== 'pt' && scope['role'] !== 'dt') throw new Error('runtime schema: invalid rework quality role');
    nonEmptyString(scope['reviewRootId'], 'quality window.scope.reviewRootId');
  } else {
    throw new Error('runtime schema: invalid quality window scope');
  }
  return window as unknown as RuntimeQualityWindow;
}

export interface RuntimeEventEnvelope {
  kind: string;
  chainId: string;
  taskId: string | null;
  payload: unknown;
}

export function assertRuntimeEvent(envelope: RuntimeEventEnvelope): asserts envelope is RuntimeEventEnvelope & { kind: RuntimeEventKind; payload: Record<string, unknown> } {
  if (!isRuntimeEventKind(envelope.kind)) return;
  const schema = PAYLOAD_FIELDS[envelope.kind];
  const payload = record(envelope.payload, envelope.kind);
  strictKeys(payload, [...schema.required, ...(schema.optional ?? [])], schema.required, envelope.kind);
  if (envelope.kind === 'runtime/adopted') {
    if (payload['version'] !== 1) throw new Error('runtime schema: unsupported runtime protocol version');
    validateRuntimePolicySnapshot(payload['policySnapshot']);
    if (envelope.taskId !== null) throw new Error('runtime schema: runtime/adopted must be chain-scoped');
    return;
  }
  if (envelope.kind === 'runtime/policy-upgraded') {
    validateRuntimePolicySnapshot(payload['previousPolicySnapshot']);
    validateRuntimePolicySnapshot(payload['policySnapshot']);
    nonEmptyString(payload['reason'], 'policy upgrade reason');
    nonEmptyString(payload['requestId'], 'policy upgrade requestId');
    if (Object.hasOwn(payload, 'interruptionId')) nonEmptyString(payload['interruptionId'], 'policy upgrade interruptionId');
    if (envelope.taskId !== null) throw new Error('runtime schema: runtime/policy-upgraded must be chain-scoped');
    return;
  }

  const validateTarget = (targetValue: unknown): RuntimeTarget => {
    const target = validateRuntimeTarget(targetValue);
    if (target.chainId !== envelope.chainId) throw new Error('runtime schema: target chainId mismatch');
    if (target.kind === 'task' ? envelope.taskId !== target.taskId
      : envelope.kind !== 'runtime/phase-card-created' && envelope.taskId !== null) {
      throw new Error('runtime schema: event taskId does not match its target');
    }
    return target;
  };
  const validateIdentity = (identityValue: unknown): RuntimeIdentity => {
    const identity = validateRuntimeIdentity(identityValue);
    validateTarget(identity.target);
    return identity;
  };

  switch (envelope.kind) {
    case 'runtime/round-opened':
      validateTarget(payload['target']);
      nonEmptyString(payload['roundId'], 'roundId');
      if (payload['previousRoundId'] !== null) nonEmptyString(payload['previousRoundId'], 'previousRoundId');
      if (!['initial', 'continue', 'blocked-disposition'].includes(String(payload['cause']))) throw new Error('runtime schema: invalid round cause');
      nonEmptyString(payload['controlRef'], 'controlRef');
      validateRuntimePolicySnapshot(payload['policySnapshot']);
      break;
    case 'runtime/phase-card-created': {
      const target = validateTarget(payload['target']);
      if (target.kind !== 'orchestration') throw new Error('runtime schema: phase-card-created requires an orchestration target');
      for (const key of ['admissionId', 'createRequestId', 'callId', 'taskId', 'assignee', 'mode']) nonEmptyString(payload[key], key);
      safeInteger(payload['phaseRevision'], 'phaseRevision');
      stringArray(payload['parentTaskIds'], 'parentTaskIds');
      if (new Set(payload['parentTaskIds'] as string[]).size !== (payload['parentTaskIds'] as string[]).length) {
        throw new Error('runtime schema: duplicate parentTaskIds');
      }
      const hasAcceptanceDigest = Object.hasOwn(payload, 'acceptanceCandidateDigest');
      const hasAcceptanceRound = Object.hasOwn(payload, 'acceptanceRound');
      if (hasAcceptanceDigest !== hasAcceptanceRound) {
        throw new Error('runtime schema: acceptance candidate digest and round must be bound together');
      }
      if (hasAcceptanceDigest) {
        const candidateDigest = payload['acceptanceCandidateDigest'];
        const acceptanceRound = payload['acceptanceRound'];
        if ((candidateDigest === null) !== (acceptanceRound === null)) {
          throw new Error('runtime schema: acceptance candidate digest and round nullability must match');
        }
        if (candidateDigest !== null) digest(candidateDigest, 'acceptanceCandidateDigest');
        if (acceptanceRound !== null) safeInteger(acceptanceRound, 'acceptanceRound', 1);
      }
      if (payload['taskId'] !== envelope.taskId) throw new Error('runtime schema: phase-card-created taskId mismatch');
      break;
    }
    case 'runtime/attempt-reserved': {
      validateIdentity(payload['identity']);
      safeInteger(payload['ordinal'], 'ordinal', 1);
      nonEmptyString(payload['launchRequestId'], 'launchRequestId');
      break;
    }
    case 'runtime/delivery-anchor-bound': {
      const identity = validateIdentity(payload['identity']);
      if (identity.target.kind !== 'task') throw new Error('runtime schema: delivery anchor requires a task identity');
      if (payload['executionMode'] !== undefined && payload['executionMode'] !== 'checkout' && payload['executionMode'] !== 'in-repo-worktree') {
        throw new Error('runtime schema: delivery anchor executionMode is invalid');
      }
      for (const key of ['repoDir', 'commonGitDir', 'worktreeDir', 'branch']) nonEmptyString(payload[key], key);
      if (typeof payload['baseSha'] !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(payload['baseSha'])) {
        throw new Error('runtime schema: delivery anchor baseSha must be a Git commit id');
      }
      if (payload['sourceTaskId'] !== null) nonEmptyString(payload['sourceTaskId'], 'sourceTaskId');
      digest(payload['initialStatusSha256'], 'initialStatusSha256');
      if (!Array.isArray(payload['initialFiles'])) throw new Error('runtime schema: initialFiles must be an array');
      const paths = new Set<string>();
      for (const raw of payload['initialFiles']) {
        const file = record(raw, 'delivery anchor input');
        strictKeys(file, ['path', 'status', 'sha256'], ['path', 'status', 'sha256'], 'delivery anchor input');
        nonEmptyString(file['path'], 'initialFiles.path');
        if ((file['path'] as string).startsWith('/') || (file['path'] as string).split('/').includes('..')) {
          throw new Error('runtime schema: initialFiles.path must be repository-relative');
        }
        if (paths.has(file['path'] as string)) throw new Error('runtime schema: duplicate initialFiles.path');
        paths.add(file['path'] as string);
        if (typeof file['status'] !== 'string' || !/^[ MADRCU?!]{2}$/.test(file['status'])) {
          throw new Error('runtime schema: invalid initialFiles.status');
        }
        if (file['sha256'] !== null) digest(file['sha256'], 'initialFiles.sha256');
      }
      break;
    }
    case 'runtime/attempt-started': {
      validateIdentity(payload['identity']);
      for (const key of ['turn', 'step', 'sessionStartSeq']) safeInteger(payload[key], key);
      digest(payload['roleContextDigest'], 'roleContextDigest');
      digest(payload['taskFactsDigest'], 'taskFactsDigest');
      stringArray(payload['contractRefs'], 'contractRefs');
      if (payload['reviewTarget'] !== undefined) {
        const target = payload['reviewTarget'];
        const errors = isPlainRecord(target) && target['kind'] === 'plan'
          ? validatePlanReviewTargetShape(target)
          : validateDeliveryReviewTargetShape(target);
        if (errors.length > 0) throw new Error('runtime schema: invalid review target');
      }
      break;
    }
    case 'runtime/attempt-ended':
      validateIdentity(payload['identity']);
      if (!['success', 'failure', 'cancelled', 'unknown'].includes(String(payload['outcome']))) throw new Error('runtime schema: invalid attempt outcome');
      if (payload['failure'] !== null) {
        const failure = record(payload['failure'], 'failure');
        strictKeys(failure, ['code', 'category', 'detail', 'blocker'], ['code', 'category', 'detail'], 'failure');
        nonEmptyString(failure['code'], 'failure.code');
        nonEmptyString(failure['category'], 'failure.category');
        nonEmptyString(failure['detail'], 'failure.detail');
        if (failure['blocker'] !== undefined) {
          const blocker = record(failure['blocker'], 'failure.blocker');
          strictKeys(blocker, ['kind', 'cwd'], ['kind', 'cwd'], 'failure.blocker');
          if (blocker['kind'] !== 'ocr-preflight-unavailable' || failure['code'] !== 'real-blocker'
            || failure['category'] !== 'environment-unavailable' || payload['outcome'] !== 'failure') {
            throw new Error('runtime schema: invalid OCR preflight blocker');
          }
          nonEmptyString(blocker['cwd'], 'failure.blocker.cwd');
        }
      }
      stringArray(payload['evidenceRefs'], 'evidenceRefs');
      break;
    case 'runtime/retry-scheduled':
      validateTarget(payload['target']);
      for (const key of ['roundId', 'previousAttemptId']) nonEmptyString(payload[key], key);
      safeInteger(payload['nextOrdinal'], 'nextOrdinal', 1);
      safeInteger(payload['notBefore'], 'notBefore');
      stringArray(payload['causeRefs'], 'causeRefs');
      break;
    case 'runtime/retry-cancelled':
      validateTarget(payload['target']);
      nonEmptyString(payload['roundId'], 'roundId');
      safeInteger(payload['scheduledOrdinal'], 'scheduledOrdinal', 1);
      if ((payload['controlRef'] === undefined) === (payload['hostCauseRef'] === undefined)) {
        throw new Error('runtime schema: retry-cancelled requires exactly one controlRef or hostCauseRef');
      }
      if (payload['controlRef'] !== undefined) nonEmptyString(payload['controlRef'], 'controlRef');
      if (payload['hostCauseRef'] !== undefined) nonEmptyString(payload['hostCauseRef'], 'hostCauseRef');
      break;
    case 'runtime/interrupted': {
      const target = validateTarget(payload['target']);
      if (payload['identity'] !== null) {
        const identity = validateIdentity(payload['identity']);
        if (JSON.stringify(identity.target) !== JSON.stringify(target)) throw new Error('runtime schema: interruption identity target mismatch');
      }
      nonEmptyString(payload['id'], 'interruption id');
      if (!['user-cancelled', 'host-interrupted', 'model-unavailable', 'runtime-unavailable', 'configuration-invalid', 'activity-unknown', 'closeout-missing', 'runtime-limit', 'tool-limit', 'green-limit', 'rework-limit', 'unknown'].includes(String(payload['code']))) {
        throw new Error('runtime schema: invalid interruption code');
      }
      if (!['correctable-input', 'contract-evidence-missing', 'real-quality-failure', 'environment-unavailable', 'runtime-assembly', 'session-protocol', 'permission-denied', 'unknown'].includes(String(payload['category']))) {
        throw new Error('runtime schema: invalid interruption category');
      }
      if (!['host', 'gate', 'tool', 'role-report', 'watchdog'].includes(String(payload['source']))) throw new Error('runtime schema: invalid interruption source');
      if (!['verified', 'reported', 'unknown'].includes(String(payload['confidence']))) throw new Error('runtime schema: invalid interruption confidence');
      nonEmptyString(payload['detail'], 'interruption detail');
      stringArray(payload['evidenceRefs'], 'evidenceRefs');
      break;
    }
    case 'runtime/continue-requested':
      validateTarget(payload['target']);
      for (const key of ['requestId', 'expectedInterruptionId', 'controlRef']) nonEmptyString(payload[key], key);
      if (!['board', 'main-user', 'role-user', 'role-command', 'blocked-disposition'].includes(String(payload['sourceKind']))) throw new Error('runtime schema: invalid continue sourceKind');
      if (payload['continuationNote'] !== undefined && typeof payload['continuationNote'] !== 'string') throw new Error('runtime schema: continuationNote must be a string');
      if (payload['qualityScope'] !== undefined) stringArray(payload['qualityScope'], 'qualityScope');
      break;
    case 'runtime/tool-used':
      validateIdentity(payload['identity']);
      for (const key of ['callId', 'tool']) nonEmptyString(payload[key], key);
      digest(payload['signatureDigest'], 'signatureDigest');
      digest(payload['contextDigest'], 'contextDigest');
      if (!['ordinary', 'closeout', 'read-only', 'heartbeat', 'host-owned'].includes(String(payload['counterClass']))) throw new Error('runtime schema: invalid counterClass');
      if (payload['dryRun'] !== undefined && typeof payload['dryRun'] !== 'boolean') throw new Error('runtime schema: dryRun must be a boolean');
      break;
    case 'runtime/tool-result':
      validateIdentity(payload['identity']);
      nonEmptyString(payload['callId'], 'callId');
      if (payload['stage'] !== 'dispatch' && payload['stage'] !== 'final') throw new Error('runtime schema: invalid tool result stage');
      if (!['success', 'failure', 'cancelled', 'unknown'].includes(String(payload['outcome']))) throw new Error('runtime schema: invalid tool result outcome');
      if (payload['stableCode'] !== null) nonEmptyString(payload['stableCode'], 'stableCode');
      stringArray(payload['evidenceRefs'], 'evidenceRefs');
      break;
    case 'runtime/tool-finalized': {
      validateIdentity(payload['identity']);
      nonEmptyString(payload['callId'], 'callId');
      const result = record(payload['finalResult'], 'finalResult');
      strictKeys(result, ['outcome', 'stableCode'], ['outcome', 'stableCode'], 'finalResult');
      if (!['success', 'failure', 'cancelled', 'unknown'].includes(String(result['outcome']))) throw new Error('runtime schema: invalid final tool outcome');
      if (result['stableCode'] !== null) nonEmptyString(result['stableCode'], 'finalResult.stableCode');
      stringArray(payload['evidenceRefs'], 'evidenceRefs');
      break;
    }
    case 'runtime/launch-prepared':
      validateIdentity(payload['identity']);
      for (const key of ['launchRequestId', 'messageId', 'contentRef']) nonEmptyString(payload[key], key);
      digest(payload['contentDigest'], 'contentDigest');
      safeInteger(payload['notBefore'], 'notBefore');
      break;
    case 'runtime/launch-observed':
      nonEmptyString(payload['launchRequestId'], 'launchRequestId');
      if (!['queued', 'claimed', 'activated', 'rejected', 'unknown'].includes(String(payload['status']))) throw new Error('runtime schema: invalid launch status');
      stringArray(payload['evidenceRefs'], 'evidenceRefs');
      break;
    case 'runtime/quality-extension-granted':
      validateWindow(payload['window']);
      nonEmptyString(payload['controlRef'], 'controlRef');
      stringArray(payload['expectedContractRefs'], 'expectedContractRefs');
      break;
    case 'runtime/quality-run-bound':
      nonEmptyString(payload['runId'], 'runId');
      stringArray(payload['windowIds'], 'windowIds');
      validateIdentity(payload['identity']);
      break;
    case 'runtime/dt-recheck-run-bound':
      nonEmptyString(payload['runId'], 'runId');
      nonEmptyString(payload['deliveryTaskId'], 'deliveryTaskId');
      validateIdentity(payload['identity']);
      break;
    case 'runtime/rework-bound':
      for (const key of ['reworkTaskId', 'windowId', 'reviewRootId']) nonEmptyString(payload[key], key);
      break;
    case 'runtime/completion-intent':
      nonEmptyString(payload['requestId'], 'requestId');
      validateIdentity(payload['identity']);
      for (const key of ['actor', 'contentRef']) nonEmptyString(payload[key], key);
      digest(payload['digest'], 'digest');
      stringArray(payload['contractRefs'], 'contractRefs');
      break;
    case 'runtime/finalization-pending':
      for (const key of ['completionRequestId', 'operationKey', 'kind']) nonEmptyString(payload[key], key);
      validateTarget(payload['target']);
      stringArray(payload['evidenceRefs'], 'evidenceRefs');
      break;
    case 'runtime/finalization-settled':
      nonEmptyString(payload['operationKey'], 'operationKey');
      if (!['success', 'failed', 'unknown'].includes(String(payload['result']))) throw new Error('runtime schema: invalid finalization result');
      stringArray(payload['evidenceRefs'], 'evidenceRefs');
      break;
    default:
      throw new Error('runtime schema: unsupported event kind');
  }
}

export function runtimeTargetKey(target: RuntimeTarget): string {
  validateRuntimeTarget(target);
  return target.kind === 'task'
    ? JSON.stringify(['task', target.chainId, target.taskId])
    : JSON.stringify(['orchestration', target.chainId, target.phase]);
}

export function nextAttemptOrdinal(runtime: RuntimeIndex, targetKey: string, roundId: string): number {
  let ordinal = 1;
  for (const attempt of runtime.attempts.values()) {
    if (attempt.identity.roundId === roundId && runtimeTargetKey(attempt.identity.target) === targetKey) ordinal++;
  }
  return ordinal;
}

export function currentRuntimeRetry(runtime: RuntimeIndex, target: RuntimeTarget): RuntimeRetrySchedule | undefined {
  const targetKey = runtimeTargetKey(target);
  const current = runtime.currentByTarget.get(targetKey);
  if (!current || current.attemptId || current.interruptionId) return undefined;
  const ordinal = nextAttemptOrdinal(runtime, targetKey, current.roundId);
  return runtime.retrySchedules.get(JSON.stringify([targetKey, current.roundId, ordinal]));
}

const AUTO_RECOVERY_CODES: ReadonlySet<RuntimeStopCode> = new Set([
  'runtime-unavailable', 'closeout-missing', 'host-interrupted', 'unknown',
]);
const AUTO_RECOVERY_CATEGORIES: ReadonlySet<RuntimeFailureCategory> = new Set([
  'environment-unavailable', 'runtime-assembly', 'session-protocol',
]);
/**
 * Persistent configuration / workspace / session-binding failures cannot
 * become recoverable merely by opening another round. Re-dispatching them
 * would consume the finite recovery budget while the named condition is
 * unchanged. Keep them visible as interruptions for an explicit fix and
 * continuation instead of silently retrying them.
 */
const PERSISTENT_PREFLIGHT_FAILURE = /^(?:workspace-unknown|target-repo-(?:path-unresolved|chain-unavailable|spec-card-not-approved|attachment-(?:missing|ambiguous|path-invalid|order-mismatch)|policy-repository-missing|marker-(?:missing|ambiguous|path-invalid|mismatch|count-mismatch)|outside-workspace)|repo-outside-workspace|session-identity-unknown(?!: persistence stat failed)|session-persistence-unavailable|session-admission-unsupported|delivery-anchor-(?:storage-unavailable|admission-unsupported))\b/;

export interface RuntimeAutoRecovery {
  target: RuntimeTargetTask;
  interruptionId: string;
  requestId: string;
  autoCount: number;
}

/** Decide only from persisted runtime facts whether a system-managed interruption should continue itself. */
// An empty current slot does not erase earlier attempts or session receipts.
export function hasTaskRuntimeHistory(state: BoardState, task: Task): boolean {
  const key = runtimeTargetKey({ kind: 'task', taskId: task.id, chainId: task.chainId });
  if (state.runtime.currentByTarget.get(key)?.attemptId) return true;
  for (const collection of [state.runtime.attempts, state.runtime.launches]) {
    for (const value of collection.values()) if (runtimeTargetKey(value.identity.target) === key) return true;
  }
  return state.events.some(event => event.taskId === task.id && (event.kind === 'task/session-created' || event.kind === 'task/claimed'));
}

export function canCheckEmptyRound(state: BoardState, task: Task, stop: RuntimeInterruption): boolean {
  return !stop.identity && stop.confidence === 'verified' && stop.target.kind === 'task'
    && stop.target.taskId === task.id && stop.target.chainId === task.chainId
    && state.runtime.currentByTarget.get(runtimeTargetKey(stop.target))?.interruptionId === stop.id
    && !task.resumeSessionId && task.sessionId === 'kbn-' + task.id
    && !hasTaskRuntimeHistory(state, task);
}

/** A resumed orchestration round can hit a gate before any V turn launches an attempt.
 *  It is safe to close only when this round has no attempt/launch, the round was
 *  opened by a trusted continuation, and that continuation recorded Host quiescence. */
export function canCheckEmptyOrchestrationRound(
  state: BoardState,
  target: RuntimeTarget,
  stop: RuntimeInterruption,
): boolean {
  if (target.kind !== 'orchestration' || stop.identity !== null
    || stop.confidence !== 'verified' || runtimeTargetKey(stop.target) !== runtimeTargetKey(target)) return false;
  const key = runtimeTargetKey(target);
  const current = state.runtime.currentByTarget.get(key);
  if (!current || current.interruptionId !== stop.id || current.attemptId !== null) return false;
  const roundId = current.roundId;
  if ([...state.runtime.attempts.values()].some(attempt =>
    runtimeTargetKey(attempt.identity.target) === key && attempt.identity.roundId === roundId)) return false;
  if ([...state.runtime.launches.values()].some(launch =>
    runtimeTargetKey(launch.identity.target) === key && launch.identity.roundId === roundId)) return false;
  return [...state.runtime.continueReceipts.values()].some(receipt =>
    receipt.roundId === roundId && runtimeTargetKey(receipt.target) === key
    && receipt.quiescence !== undefined);
}

const RUNTIME_ORCHESTRATION_PHASES: readonly RuntimePhase[] = ['p', 'pt', 'w2', 'd', 'dt', 'w3'];

export function runtimeOrchestrationPhaseOrder(phase: RuntimePhase): number {
  return RUNTIME_ORCHESTRATION_PHASES.indexOf(phase);
}

/** The latest orchestration round persisted for one chain. Phase advancement is a
 *  durable round event, so every surface can agree on which stage still owns a gate. */
export function latestRuntimeOrchestrationPhase(state: BoardState, chainId: string): RuntimePhase | null {
  for (let index = state.events.length - 1; index >= 0; index--) {
    const event = state.events[index]!;
    if (event.chainId !== chainId || event.kind !== 'runtime/round-opened') continue;
    const target = event.payload['target'];
    if (!isPlainRecord(target) || target['kind'] !== 'orchestration' || target['chainId'] !== chainId) continue;
    const phase = target['phase'];
    if (typeof phase === 'string' && RUNTIME_ORCHESTRATION_PHASES.includes(phase as RuntimePhase)) {
      return phase as RuntimePhase;
    }
  }
  return null;
}

export function runtimeOrchestrationTargetIsCurrent(
  state: BoardState,
  target: RuntimeTargetOrchestration,
): boolean {
  return latestRuntimeOrchestrationPhase(state, target.chainId) === target.phase;
}

/** A persisted interruption can only be superseded after its attempt has settled. */
export function runtimeCurrentAttemptSettledOrAbsent(
  state: BoardState,
  current: RuntimeCurrentTarget,
): boolean {
  if (current.attemptId === null) return true;
  const targetKey = runtimeTargetKey(current.target);
  return [...state.runtime.attempts.values()].some(attempt =>
    runtimeTargetKey(attempt.identity.target) === targetKey
    && attempt.identity.roundId === current.roundId
    && attempt.identity.attemptId === current.attemptId
    && attempt.status === 'settled');
}

export function activeRuntimeQualityContract(state: BoardState, chainId: string): {
  policyRefKey: string;
  planRefKey: string;
  plan: NonNullable<ReturnType<NonNullable<BoardState['contracts']>['plans']['get']>>;
} | null {
  const active = state.contracts?.active.get(chainId);
  const policyRef = active?.policyRef;
  const planRef = active?.planRef;
  const plan = planRef ? state.contracts?.plans.get(`${planRef.id}:${planRef.revision}`) : undefined;
  if (!policyRef || !planRef || !plan || canonicalDigest(plan.ref) !== canonicalDigest(planRef)) return null;
  return {
    policyRefKey: `${policyRef.id}@${policyRef.revision}:${policyRef.digest}`,
    planRefKey: `${planRef.id}@${planRef.revision}:${planRef.digest}`,
    plan,
  };
}

/** One active-contract GREEN window for an obligation, choosing the newest finite grant. */
export function currentRuntimeGreenQualityWindow(
  state: BoardState,
  chainId: string,
  obligationId: string,
): RuntimeQualityWindow | undefined {
  const approved = activeRuntimeQualityContract(state, chainId);
  if (!approved) return undefined;
  return [...state.runtime.qualityWindows.values()]
    .filter(window => window.chainId === chainId && window.scope.kind === 'green'
      && window.scope.obligationId === obligationId
      && window.policyRef === approved.policyRefKey && window.planRef === approved.planRefKey)
    .sort((left, right) => right.startingSeq - left.startingSeq)[0];
}

/** True failures charged to one finite GREEN window, never to an earlier exhausted window. */
export function countRuntimeGreenWindowFailures(
  state: BoardState,
  window: RuntimeQualityWindow,
  entries: readonly GreenFailureEntry[] = [
    ...(state.contracts?.failureLedger.values() ?? []),
  ],
): number {
  if (window.scope.kind !== 'green') return 0;
  const obligationId = window.scope.obligationId;
  const windowRunRequests = new Set([...state.runtime.qualityRunBindings.values()]
    .filter(binding => binding.windowIds.includes(window.id))
    .map(binding => binding.runId));
  const windowRunIds = new Set([...(state.contracts?.runs.values() ?? [])]
    .filter(run => windowRunRequests.has(run.requestId))
    .map(run => run.id));
  return countGreenWindowTrueFailures(entries, window.chainId, obligationId, windowRunIds);
}

/** Bindings reserve capacity until their run has a durable assessment or debit. */
export function countRuntimeGreenWindowReservations(
  state: BoardState,
  window: RuntimeQualityWindow,
): number {
  const contracts = state.contracts;
  if (!contracts || window.scope.kind !== 'green') return 0;
  const runsByRequest = new Map([...contracts.runs.values()].map(run => [run.requestId, run]));
  const assessmentsByRun = new Map([...contracts.assessments.values()].map(assessment => [assessment.runId, assessment]));
  const debited = new Set([...contracts.failureLedger.values()]
    .filter(entry => entry.action === 'debit')
    .map(entry => JSON.stringify([entry.runId, entry.obligationId])));
  let count = 0;
  for (const binding of state.runtime.qualityRunBindings.values()) {
    if (!binding.windowIds.includes(window.id)) continue;
    const request = contracts.pendingRuns.get(binding.runId)?.request.request;
    const run = runsByRequest.get(binding.runId);
    if ((request?.origin ?? run?.origin) !== 'd-gate') continue;
    if (!run) {
      count++;
      continue;
    }
    const assessment = assessmentsByRun.get(run.id);
    if (!assessment) {
      count++;
      continue;
    }
    if (assessment.failureObligationIds.includes(window.scope.obligationId)
      && !debited.has(JSON.stringify([run.id, window.scope.obligationId]))) count++;
  }
  return count;
}

/** The finite window bound to an already-executed GREEN request, if any. */
export function runtimeGreenWindowForRun(
  state: BoardState,
  run: RunRecord,
  obligationId: string,
): RuntimeQualityWindow | undefined {
  const binding = state.runtime.qualityRunBindings.get(run.requestId);
  if (!binding || binding.identity.target.kind !== 'task' || binding.identity.target.taskId !== run.taskId
    || binding.identity.target.chainId !== run.chainId || binding.identity.sessionId !== run.sessionId) return undefined;
  return binding.windowIds.map(id => state.runtime.qualityWindows.get(id))
    .find((window): window is RuntimeQualityWindow => !!window && window.chainId === run.chainId
      && window.scope.kind === 'green' && window.scope.obligationId === obligationId
      && window.policyRef === `${run.policyRef.id}@${run.policyRef.revision}:${run.policyRef.digest}`
      && window.planRef === `${run.planRef.id}@${run.planRef.revision}:${run.planRef.digest}`);
}

/** The one contract-scoped window query for a review lineage. */
export function currentRuntimeReworkQualityWindow(
  state: BoardState,
  chainId: string,
  role: 'pt' | 'dt',
  reviewRootId: string,
): RuntimeQualityWindow | undefined {
  const approved = activeRuntimeQualityContract(state, chainId);
  if (!approved) return undefined;
  return [...state.runtime.qualityWindows.values()]
    .filter(window => window.chainId === chainId && window.scope.kind === 'rework'
      && window.scope.role === role && window.scope.reviewRootId === reviewRootId
      && window.policyRef === approved.policyRefKey && window.planRef === approved.planRefKey)
    .sort((left, right) => right.startingSeq - left.startingSeq)[0];
}

export function runtimeReworkWindowUsage(
  state: BoardState,
  windowId: string,
  reviewRootId?: string,
): number {
  return [...state.runtime.reworkBindings.values()].filter(binding =>
    binding.windowId === windowId
    && (reviewRootId === undefined || binding.reviewRootId === reviewRootId)).length;
}

export function isVoidReviewTask(
  task: Pick<Task, 'id' | 'mode' | 'status'>,
  events: ReadonlyArray<{ taskId: string | null; kind: string }>,
): boolean {
  if (task.status !== 'archived') return false;
  if (task.mode !== 'review-plan' && task.mode !== 'review-impl') return false;
  return !events.some(event => event.taskId === task.id
    && (event.kind === 'review/passed' || event.kind === 'review/failed' || event.kind === 'review/gave-up'));
}

/** Exhausted automated GREEN obligations under the current active contract. */
export function runtimeExhaustedGreenWindows(
  state: BoardState,
  chainId: string,
): Array<{ obligationId: string; windowId: string }> {
  const approved = activeRuntimeQualityContract(state, chainId);
  if (!approved) return [];
  const obligations = [...new Set(approved.plan.body.items
    .filter(item => item.method === 'automated').flatMap(item => item.obligationIds))].sort();
  const exhausted: Array<{ obligationId: string; windowId: string }> = [];
  for (const obligationId of obligations) {
    const window = currentRuntimeGreenQualityWindow(state, chainId, obligationId);
    if (window && window.limit > 0 && countRuntimeGreenWindowFailures(state, window) >= window.limit) {
      exhausted.push({ obligationId, windowId: window.id });
    }
  }
  return exhausted;
}

export type RuntimeLimitGateState =
  | { status: 'active'; scope: string[] }
  | { status: 'superseded'; scope: [] }
  | { status: 'invalid'; scope: [] };

function limitSourceWindowIds(interruption: RuntimeInterruption): string[] | null | undefined {
  const ids = interruption.evidenceRefs
    .filter(ref => ref.startsWith('quality-window:'))
    .map(ref => ref.slice('quality-window:'.length));
  if (ids.length === 0) return undefined;
  if (ids.some(id => !id.trim()) || new Set(ids).size !== ids.length) return null;
  return ids;
}

function explicitLimitSourceWindows(
  state: BoardState,
  chainId: string,
  interruption: RuntimeInterruption,
): RuntimeQualityWindow[] | null | undefined {
  const ids = limitSourceWindowIds(interruption);
  if (ids === undefined || ids === null) return ids;
  const windows = ids.map(id => state.runtime.qualityWindows.get(id));
  if (windows.some(window => !window || window.chainId !== chainId)) return null;
  const resolved = windows as RuntimeQualityWindow[];
  if (!resolved.every(window => window.policyRef === resolved[0]!.policyRef
    && window.planRef === resolved[0]!.planRef)) return null;
  return resolved;
}

function activeExhaustedGreenScope(
  state: BoardState,
  chainId: string,
  obligations: readonly string[],
): string[] | null {
  const scope: string[] = [];
  for (const obligationId of obligations) {
    const window = currentRuntimeGreenQualityWindow(state, chainId, obligationId);
    if (!window) return null;
    if (window.limit > 0 && countRuntimeGreenWindowFailures(state, window) >= window.limit) {
      scope.push(obligationId);
    }
  }
  return [...new Set(scope)].sort();
}

/** Classify a persisted limit gate against the current contract and its own source windows. */
export function runtimeLimitGateState(
  state: BoardState,
  target: RuntimeTarget,
  interruption: RuntimeInterruption | undefined,
): RuntimeLimitGateState {
  const invalid: RuntimeLimitGateState = { status: 'invalid', scope: [] };
  if (!interruption || runtimeTargetKey(interruption.target) !== runtimeTargetKey(target)) return invalid;
  if (target.kind === 'orchestration' && !runtimeOrchestrationTargetIsCurrent(state, target)) return invalid;
  const approved = activeRuntimeQualityContract(state, target.chainId);
  if (!approved) return invalid;
  const explicit = explicitLimitSourceWindows(state, target.chainId, interruption);
  if (explicit === null) return invalid;

  if (interruption.code === 'green-limit') {
    if (target.kind !== 'task') return invalid;
    const task = state.tasks.get(target.taskId);
    if (!task || task.chainId !== target.chainId || task.assignee !== 'd' || task.mode !== 'execute') return invalid;
    const activeObligations = new Set(approved.plan.body.items.filter(item => item.method === 'automated')
      .flatMap(item => item.obligationIds));
    if (explicit !== undefined) {
      if (explicit.some(window => window.scope.kind !== 'green')) return invalid;
      const superseded = explicit[0]!.policyRef !== approved.policyRefKey
        || explicit[0]!.planRef !== approved.planRefKey;
      if (superseded) {
        const obligations = [...new Set(explicit.flatMap(window => window.scope.kind === 'green'
          ? [window.scope.obligationId] : []))].filter(id => activeObligations.has(id));
        const currentScope = activeExhaustedGreenScope(state, target.chainId, obligations);
        return currentScope && currentScope.length
          ? { status: 'active', scope: currentScope }
          : { status: 'superseded', scope: [] };
      }
      const scope: string[] = [];
      for (const window of explicit) {
        if (window.scope.kind !== 'green') return invalid;
        const obligationId = window.scope.obligationId;
        const current = currentRuntimeGreenQualityWindow(state, target.chainId, obligationId);
        if (!current || current.id !== window.id || window.limit <= 0
          || countRuntimeGreenWindowFailures(state, window) < window.limit) continue;
        scope.push(obligationId);
      }
      return scope.length
        ? { status: 'active', scope: [...new Set(scope)].sort() }
        : { status: 'superseded', scope: [] };
    }

    // Legacy V2 interruptions predating quality-window evidence still carry
    // exact obligation refs (or were created by the old completeTask path).
    // Never treat empty evidence as a grant: derive only from the active
    // contract's persisted windows and their real failure counts.
    const obligationRefs = interruption.evidenceRefs
      .filter(ref => ref.startsWith('quality-obligation:'))
      .map(ref => ref.slice('quality-obligation:'.length));
    if (obligationRefs.length === 0
      || obligationRefs.some(id => !id.trim())
      || new Set(obligationRefs).size !== obligationRefs.length) return invalid;
    const candidates = [...new Set(obligationRefs.filter(id => activeObligations.has(id)))].sort();
    if (candidates.length === 0) return { status: 'superseded', scope: [] };
    const currentScope = activeExhaustedGreenScope(state, target.chainId, candidates);
    if (!currentScope) return invalid;
    return currentScope.length
      ? { status: 'active', scope: currentScope }
      : { status: 'superseded', scope: [] };
  }

  if (interruption.code === 'rework-limit') {
    const rootRef = interruption.evidenceRefs.find(ref => ref.startsWith('rework-root:'));
    const roleRef = interruption.evidenceRefs.find(ref => ref.startsWith('rework-role:'));
    const rootId = rootRef?.slice('rework-root:'.length).trim();
    const role = roleRef?.slice('rework-role:'.length);
    if (!rootId || (role !== 'pt' && role !== 'dt')) return invalid;
    if (target.kind === 'task') {
      const task = state.tasks.get(target.taskId);
      if (!task || task.chainId !== target.chainId
        || task.assignee !== role || task.mode !== (role === 'pt' ? 'review-plan' : 'review-impl')) return invalid;
    } else if (target.phase !== role) return invalid;
    const policy = state.runtime.adoptedChains.get(target.chainId);
    const limit = policy?.maxReworksPerRole[role];
    if (!policy || !Number.isSafeInteger(limit) || limit! <= 0) return invalid;
    const scope = [`rework-role:${role}`, `rework-root:${rootId}`].sort();
    const current = currentRuntimeReworkQualityWindow(state, target.chainId, role, rootId);

    if (explicit !== undefined) {
      if (explicit.length !== 1) return invalid;
      const window = explicit[0]!;
      if (window.scope.kind !== 'rework' || window.scope.role !== role
        || window.scope.reviewRootId !== rootId) return invalid;
      const superseded = window.policyRef !== approved.policyRefKey || window.planRef !== approved.planRefKey;
      if (superseded) {
        return current && current.limit === limit
          && runtimeReworkWindowUsage(state, current.id, rootId) >= current.limit
          ? { status: 'active', scope }
          : { status: 'superseded', scope: [] };
      }
      if (!current || current.id !== window.id || current.limit !== limit) {
        return { status: 'superseded', scope: [] };
      }
      return runtimeReworkWindowUsage(state, window.id, rootId) >= window.limit
        ? { status: 'active', scope }
        : { status: 'superseded', scope: [] };
    }

    // Legacy V2 interruptions predating quality-window evidence still carry
    // the exact lineage and role. Derive continuation only from the active
    // contract's persisted window: an exhausted current window grants the
    // next finite window, a replaced window is historical, and a lineage with
    // no persisted window cannot manufacture a budget grant.
    if (current) {
      return current.limit === limit
        && runtimeReworkWindowUsage(state, current.id, rootId) >= current.limit
        ? { status: 'active', scope }
        : { status: 'superseded', scope: [] };
    }
    const historical = [...state.runtime.qualityWindows.values()].some(window =>
      window.chainId === target.chainId && window.scope.kind === 'rework'
      && window.scope.role === role && window.scope.reviewRootId === rootId);
    return historical ? { status: 'superseded', scope: [] } : invalid;
  }
  return invalid;
}

/** Derive the exact finite-window scope an interruption may grant on continuation. */
export function runtimeQualityScopeForInterruption(
  state: BoardState,
  target: RuntimeTarget,
  interruption: RuntimeInterruption | undefined,
): string[] {
  if (!interruption || runtimeTargetKey(interruption.target) !== runtimeTargetKey(target)) return [];
  if (interruption.code === 'green-limit' || interruption.code === 'rework-limit') {
    return runtimeLimitGateState(state, target, interruption).scope;
  }
  return [];
}

export function runtimeContinuationWindowReady(
  state: BoardState,
  target: RuntimeTarget,
  interruption: RuntimeInterruption,
): boolean {
  if (interruption.code === 'green-limit' || interruption.code === 'rework-limit') {
    return runtimeLimitGateState(state, target, interruption).status !== 'invalid';
  }
  return true;
}

/** A completed latest review card may carry the current phase's rework gate. The
 *  card stays immutable; this one projection owns both the UI action and the
 *  archive guard. */
export function runtimeTerminalReviewGate(
  state: BoardState,
  task: Task,
): { target: RuntimeTargetOrchestration; stop: RuntimeInterruption } | null {
  if (task.status !== 'done') return null;
  const chain = state.chains.get(task.chainId);
  // A chain-level block must not erase the phase gate that protects this
  // immutable review card from being archived before the gate is resolved.
  if (!chain || (chain.status !== 'executing' && chain.status !== 'blocked')) return null;
  const phase = task.assignee === 'pt' && task.mode === 'review-plan' ? 'pt'
    : task.assignee === 'dt' && task.mode === 'review-impl' ? 'dt'
      : null;
  if (!phase) return null;
  const latest = [...state.tasks.values()]
    .filter(candidate => candidate.chainId === task.chainId
      && candidate.assignee === task.assignee && candidate.mode === task.mode
      && !isVoidReviewTask(candidate, state.events))
    .at(-1);
  if (latest?.id !== task.id) return null;
  const target: RuntimeTargetOrchestration = { kind: 'orchestration', chainId: task.chainId, phase };
  if (!runtimeOrchestrationTargetIsCurrent(state, target)) return null;
  const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
  const stop = current?.interruptionId ? state.runtime.interruptions.get(current.interruptionId) : undefined;
  if (!stop || stop.code !== 'rework-limit'
    || runtimeTargetKey(stop.target) !== runtimeTargetKey(target)
    || !stop.evidenceRefs.includes(`rework-role:${phase}`)
    || (!stop.identity && !canCheckEmptyOrchestrationRound(state, target, stop))
    || !runtimeContinuationWindowReady(state, target, stop)) return null;
  return { target, stop };
}

/**
 * The one phase gate a human review waiver may release.
 *
 * A waiver is a human disposition of one review lineage, not a budget grant.
 * It may only release the rework-limit interruption that belongs to the very
 * lineage and role the waiver names, and only once the interrupted attempt
 * has settled. Any other interruption on that phase (a newer one, a
 * different code, another lineage) is not the waiver's to touch.
 */
export function runtimeWaiverReleaseGate(
  state: BoardState,
  target: RuntimeTargetOrchestration,
  role: 'pt' | 'dt',
  reviewRootId: string,
): { target: RuntimeTargetOrchestration; interruption: RuntimeInterruption } | null {
  if (!reviewRootId) return null;
  const targetKey = runtimeTargetKey(target);
  const current = state.runtime.currentByTarget.get(targetKey);
  if (!current?.interruptionId) return null;
  const interruption = state.runtime.interruptions.get(current.interruptionId);
  if (!interruption || runtimeTargetKey(interruption.target) !== targetKey) return null;
  if (interruption.code !== 'rework-limit' || interruption.category !== 'real-quality-failure') return null;
  if (!interruption.evidenceRefs.includes(`rework-role:${role}`)) return null;
  if (!interruption.evidenceRefs.includes(`rework-root:${reviewRootId}`)) return null;
  if (!runtimeCurrentAttemptSettledOrAbsent(state, current)) return null;
  return { target, interruption };
}

/**
 * The one Host-quiescence rule every continuation path shares.
 *
 * A new round may only open when the previous Host activity is proven gone:
 * a live attempt must have settled, an unknown-confidence stop must be bound
 * to that attempt's own Agent, and a round that never launched must prove it.
 * The rule returns the reason a continuation must stay fail-closed, or null
 * when the continuation may proceed.
 */
export function runtimeContinuationQuiescenceIssue(
  state: BoardState,
  target: RuntimeTarget,
  interruption: RuntimeInterruption,
  quiescence: RuntimeBlockedDispositionQuiescence,
): string | null {
  const targetKey = runtimeTargetKey(target);
  if (!interruption.identity) {
    if (target.kind === 'task') {
      const task = state.tasks.get(target.taskId);
      if (!task || !canCheckEmptyRound(state, task, interruption)
        || quiescence.kind !== 'never-launched' || quiescence.sessionId !== task.sessionId) {
        return 'Reconcile the current attempt and host session before retrying.';
      }
    } else {
      const evidence = quiescence.kind === 'host-agent' ? quiescence.evidence : undefined;
      const priorAttempt = evidence
        ? [...state.runtime.attempts.values()].find(attempt =>
          runtimeTargetKey(attempt.identity.target) === targetKey
          && attempt.status === 'settled'
          && attempt.identity.sessionId === evidence.sessionId)
        : undefined;
      if (!canCheckEmptyOrchestrationRound(state, target, interruption) || !priorAttempt) {
        return 'Reconcile the current attempt and host session before retrying.';
      }
    }
  }
  if (interruption.confidence === 'unknown' && (
    !interruption.identity
    || quiescence.kind !== 'host-agent'
    || quiescence.evidence.sessionId !== interruption.identity.sessionId
    || quiescence.evidence.agentId !== interruption.identity.sessionId
    || quiescence.evidence.liveDescendantAgentIds.length > 0
  )) {
    return 'runtime activity could not be verified; continuation is held fail-closed';
  }
  if (interruption.identity) {
    const attempt = state.runtime.attempts.get(runtimeAttemptKey(interruption.identity));
    if (!attempt || attempt.status !== 'settled') return 'the interrupted attempt has not settled';
  }
  return null;
}

export function runtimeAutoRecoveryDue(state: BoardState, task: Task, now: number): RuntimeAutoRecovery | null {
  if (task.status !== 'interrupted') return null;
  const chain = state.chains.get(task.chainId);
  if (!chain || chain.executionContractVersion !== 2 || chain.status !== 'executing') return null;
  const policy = state.runtime.adoptedChains.get(task.chainId);
  if (!policy) return null;
  const target: RuntimeTargetTask = { kind: 'task', chainId: task.chainId, taskId: task.id };
  const targetKey = runtimeTargetKey(target);
  const current = state.runtime.currentByTarget.get(targetKey);
  const interruption = current?.interruptionId ? state.runtime.interruptions.get(current.interruptionId) : undefined;
  const sessionMissing = interruption?.code === 'activity-unknown'
    && interruption.category === 'session-protocol'
    && interruption.detail.startsWith('session-missing:')
    && !!interruption.identity && interruption.identity.sessionId === task.sessionId;
  if (!interruption || (!interruption.identity && !canCheckEmptyRound(state, task, interruption))
    || (!AUTO_RECOVERY_CODES.has(interruption.code) && !sessionMissing)
    || !AUTO_RECOVERY_CATEGORIES.has(interruption.category)
    || (interruption.code === 'unknown' && interruption.category === 'session-protocol')
    || PERSISTENT_PREFLIGHT_FAILURE.test(interruption.detail)
    || /(?:permission[-_ ]?denied|unauthori[sz]ed|approval|authorization|未授权|授权|审批|豁免|预算|budget)/i.test(interruption.detail)
    || /(?:runtime-green-run-slots-reserved|green-request-unresolved)/.test(interruption.detail)) return null;
  const autoCount = [...state.runtime.continueReceipts.values()].filter(receipt =>
    receipt.requestId.startsWith('auto:') && runtimeTargetKey(receipt.target) === targetKey).length;
  if (autoCount >= policy.maxAttemptsPerRound) return null;
  const event = state.events.findLast(entry => entry.kind === 'runtime/interrupted'
    && entry.taskId === task.id && entry.payload['id'] === interruption.id);
  if (!event || now < event.at + (policy.retryDelaysMs[autoCount] ?? 0)) return null;
  return { target, interruptionId: interruption.id, requestId: `auto:${interruption.id}`, autoCount };
}

export function runtimeAttemptKey(identity: RuntimeIdentity): string {
  validateRuntimeIdentity(identity);
  return JSON.stringify([runtimeTargetKey(identity.target), identity.roundId, identity.attemptId, identity.sessionId]);
}

export function runtimeToolUseKey(identity: RuntimeIdentity, callId: string): string {
  validateRuntimeIdentity(identity);
  nonEmptyString(callId, 'callId');
  return JSON.stringify([runtimeTargetKey(identity.target), identity.roundId, identity.attemptId, identity.sessionId, callId]);
}

export function copyRuntimePolicy(policy: RuntimePolicySnapshot): RuntimePolicySnapshot {
  validateRuntimePolicySnapshot(policy);
  return {
    ...policy,
    maxReworksPerRole: { ...policy.maxReworksPerRole },
    retryDelaysMs: [...policy.retryDelaysMs],
    heartbeat: { ...policy.heartbeat },
  };
}
