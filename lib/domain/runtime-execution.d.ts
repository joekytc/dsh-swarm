import type { BoardState, Role, Task, TaskMode } from './types.js';
import { type GreenFailureEntry, type RepoBinding, type ReviewTarget, type RunRecord } from './execution-contract.js';
export declare const RUNTIME_EVENT_KINDS: readonly ["runtime/adopted", "runtime/policy-upgraded", "runtime/round-opened", "runtime/phase-card-created", "runtime/attempt-reserved", "runtime/delivery-anchor-bound", "runtime/attempt-started", "runtime/attempt-ended", "runtime/retry-scheduled", "runtime/retry-cancelled", "runtime/interrupted", "runtime/continue-requested", "runtime/tool-used", "runtime/tool-result", "runtime/tool-finalized", "runtime/launch-prepared", "runtime/launch-observed", "runtime/quality-extension-granted", "runtime/quality-run-bound", "runtime/dt-recheck-run-bound", "runtime/rework-bound", "runtime/completion-intent", "runtime/finalization-pending", "runtime/finalization-settled"];
export type RuntimeEventKind = typeof RUNTIME_EVENT_KINDS[number];
export type RuntimeTaskStatus = 'todo' | 'ready' | 'running' | 'interrupted' | 'blocked' | 'done' | 'archived';
export type RuntimePhase = 'p' | 'pt' | 'w2' | 'd' | 'dt' | 'w3';
export type RuntimeFailureCategory = 'correctable-input' | 'contract-evidence-missing' | 'real-quality-failure' | 'environment-unavailable' | 'runtime-assembly' | 'session-protocol' | 'permission-denied' | 'unknown';
export type RuntimeStopCode = 'user-cancelled' | 'host-interrupted' | 'model-unavailable' | 'runtime-unavailable' | 'configuration-invalid' | 'activity-unknown' | 'closeout-missing' | 'runtime-limit' | 'tool-limit' | 'green-limit' | 'rework-limit' | 'unknown';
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
    maxReworksPerRole: {
        pt: number;
        dt: number;
    };
    probeTimeoutMs: number;
    launchTimeoutMs: number;
    retryDelaysMs: number[];
    heartbeat: {
        minIntervalMs: number;
        maxCountedCalls: number;
        maxTotalCalls: number;
    };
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
export type RuntimeBlockedDispositionQuiescence = {
    kind: 'host-agent';
    evidence: RuntimeHostQuiescenceEvidence;
} | {
    kind: 'never-launched';
    sessionId: string;
    attemptCount: 0;
    launchCount: 0;
};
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
export type RuntimeBlockedDispositionCondition = RuntimeOcrCondition | RuntimeStaleReclaimCondition | RuntimeEnvironmentContinuationCondition | RuntimeChecklistRecheckCondition | RuntimeReviewConclusionVoidCondition | RuntimeAuthorDispositionCondition | RuntimeBudgetWindowCondition;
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
    candidateRef: {
        id: string;
        revision: number;
        digest: string;
    };
    approvalId: string;
    approvalDigest: string;
    sourcePolicyRef: {
        id: string;
        revision: number;
        digest: string;
    };
    sourcePlanRef: {
        id: string;
        revision: number;
        digest: string;
    };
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
export declare function runtimeBlockedDispositionActionDigest(input: Pick<RuntimeBlockedDispositionControl, 'requestId' | 'target' | 'blockEpochId' | 'disposition' | 'reason' | 'peerId' | 'revisionApproval'>): string;
export declare function runtimeBlockedDispositionQuiescenceDigest(quiescence: RuntimeBlockedDispositionQuiescence): string;
export type RuntimeBlockedDispositionResult = {
    ok: true;
    roundId: string;
    disposition: RuntimeBlockedDisposition;
} | {
    ok: false;
    code: 'stale-block' | 'activity-unknown' | 'condition-unverified' | 'unsupported-disposition' | 'unavailable' | 'permission-denied' | 'ambiguous-target';
    detail: string;
};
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
export type ContinueRuntimeResult = {
    ok: true;
    roundId: string;
    delivery: 'dispatch' | 'adopt-live-input' | 'already-active';
} | {
    ok: false;
    code: 'historical-target' | 'terminal-target' | 'real-blocker' | 'activity-unknown' | 'unavailable' | 'ambiguous-target' | 'permission-denied' | 'stale-interruption';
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
export type RuntimeToolUseAdmission = {
    allowed: true;
} | {
    allowed: false;
    code: 'duplicate-call' | 'stale-attempt' | 'tool-limit' | 'unchanged-failure-limit';
    detail: string;
};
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
    scope: {
        kind: 'green';
        obligationId: string;
    } | {
        kind: 'rework';
        role: 'pt' | 'dt';
        reviewRootId: string;
    };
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
export declare function deliveryAnchorsForTask(runtime: Pick<RuntimeIndex, 'deliveryAnchors'>, taskId: string): readonly RuntimeDeliveryAnchor[];
export declare function deliveryAnchorForRepo(runtime: Pick<RuntimeIndex, 'deliveryAnchors'>, taskId: string, repoDir: string, sameRepo?: (left: string, right: string) => boolean): RuntimeDeliveryAnchor | undefined;
export declare function missingApprovedDeliveryAnchorRepoDirs(anchors: readonly RuntimeDeliveryAnchor[], approvedRepoDirs: readonly string[]): string[];
export type DeliveryAnchorSetIssue = {
    code: 'anchor-missing-for-repo';
    missingRepoDirs: string[];
    message: string;
} | {
    code: 'anchor-set-binding-mismatch';
    missingRepoDirs: [];
    message: string;
};
/** Validate the persisted anchor set against the task binding and every approved repository. */
export declare function deliveryAnchorSetIssue(input: {
    anchors: readonly RuntimeDeliveryAnchor[];
    chainId: string;
    taskId: string;
    approvedRepoDirs: readonly string[];
    target?: RuntimeTarget;
    sessionId?: string;
}): DeliveryAnchorSetIssue | null;
/** Resolve all multi-repository sources before binding any rework anchor. Replay uses the same evidence as dispatch. */
export declare function resolveReworkSources(state: Pick<BoardState, 'tasks' | 'runtime' | 'handoffs'>, chainId: string, sourceTaskId: string, bindings: readonly RepoBinding[], candidate?: RuntimeDeliveryAnchor): ReadonlyMap<string, {
    anchor: RuntimeDeliveryAnchor;
    commit: string;
}>;
/** Validate the approved repository/base binding of one persisted delivery anchor. */
export declare function deliveryAnchorSourceIssue(state: Pick<BoardState, 'tasks' | 'runtime' | 'handoffs' | 'contracts'>, task: Task, anchor: RuntimeDeliveryAnchor): string | null;
export declare function emptyRuntimeIndex(): RuntimeIndex;
export declare function runtimeIndexToWire(index: RuntimeIndex): RuntimeIndexWire;
export declare function runtimeIndexFromWire(wire: RuntimeIndexWire): RuntimeIndex;
export declare function isRuntimeEventKind(kind: unknown): kind is RuntimeEventKind;
export declare function isPlainRecord(value: unknown): value is Record<string, unknown>;
export declare function validateRuntimeTarget(value: unknown, label?: string): RuntimeTarget;
export declare function validateRuntimeIdentity(value: unknown, label?: string): RuntimeIdentity;
export declare function validateRuntimePolicySnapshot(value: unknown): RuntimePolicySnapshot;
export interface RuntimeEventEnvelope {
    kind: string;
    chainId: string;
    taskId: string | null;
    payload: unknown;
}
export declare function assertRuntimeEvent(envelope: RuntimeEventEnvelope): asserts envelope is RuntimeEventEnvelope & {
    kind: RuntimeEventKind;
    payload: Record<string, unknown>;
};
export declare function runtimeTargetKey(target: RuntimeTarget): string;
export declare function nextAttemptOrdinal(runtime: RuntimeIndex, targetKey: string, roundId: string): number;
export declare function currentRuntimeRetry(runtime: RuntimeIndex, target: RuntimeTarget): RuntimeRetrySchedule | undefined;
export interface RuntimeAutoRecovery {
    target: RuntimeTargetTask;
    interruptionId: string;
    requestId: string;
    autoCount: number;
}
/** Decide only from persisted runtime facts whether a system-managed interruption should continue itself. */
export declare function hasTaskRuntimeHistory(state: BoardState, task: Task): boolean;
export declare function canCheckEmptyRound(state: BoardState, task: Task, stop: RuntimeInterruption): boolean;
/** A resumed orchestration round can hit a gate before any V turn launches an attempt.
 *  It is safe to close only when this round has no attempt/launch, the round was
 *  opened by a trusted continuation, and that continuation recorded Host quiescence. */
export declare function canCheckEmptyOrchestrationRound(state: BoardState, target: RuntimeTarget, stop: RuntimeInterruption): boolean;
export declare function runtimeOrchestrationPhaseOrder(phase: RuntimePhase): number;
/** The latest orchestration round persisted for one chain. Phase advancement is a
 *  durable round event, so every surface can agree on which stage still owns a gate. */
export declare function latestRuntimeOrchestrationPhase(state: BoardState, chainId: string): RuntimePhase | null;
export declare function runtimeOrchestrationTargetIsCurrent(state: BoardState, target: RuntimeTargetOrchestration): boolean;
/** A persisted interruption can only be superseded after its attempt has settled. */
export declare function runtimeCurrentAttemptSettledOrAbsent(state: BoardState, current: RuntimeCurrentTarget): boolean;
export declare function activeRuntimeQualityContract(state: BoardState, chainId: string): {
    policyRefKey: string;
    planRefKey: string;
    plan: NonNullable<ReturnType<NonNullable<BoardState['contracts']>['plans']['get']>>;
} | null;
/** One active-contract GREEN window for an obligation, choosing the newest finite grant. */
export declare function currentRuntimeGreenQualityWindow(state: BoardState, chainId: string, obligationId: string): RuntimeQualityWindow | undefined;
/** True failures charged to one finite GREEN window, never to an earlier exhausted window. */
export declare function countRuntimeGreenWindowFailures(state: BoardState, window: RuntimeQualityWindow, entries?: readonly GreenFailureEntry[]): number;
/** Bindings reserve capacity until their run has a durable assessment or debit. */
export declare function countRuntimeGreenWindowReservations(state: BoardState, window: RuntimeQualityWindow): number;
/** The finite window bound to an already-executed GREEN request, if any. */
export declare function runtimeGreenWindowForRun(state: BoardState, run: RunRecord, obligationId: string): RuntimeQualityWindow | undefined;
/** The one contract-scoped window query for a review lineage. */
export declare function currentRuntimeReworkQualityWindow(state: BoardState, chainId: string, role: 'pt' | 'dt', reviewRootId: string): RuntimeQualityWindow | undefined;
export declare function runtimeReworkWindowUsage(state: BoardState, windowId: string, reviewRootId?: string): number;
export declare function isVoidReviewTask(task: Pick<Task, 'id' | 'mode' | 'status'>, events: ReadonlyArray<{
    taskId: string | null;
    kind: string;
}>): boolean;
/** Exhausted automated GREEN obligations under the current active contract. */
export declare function runtimeExhaustedGreenWindows(state: BoardState, chainId: string): Array<{
    obligationId: string;
    windowId: string;
}>;
export type RuntimeLimitGateState = {
    status: 'active';
    scope: string[];
} | {
    status: 'superseded';
    scope: [];
} | {
    status: 'invalid';
    scope: [];
};
/** Classify a persisted limit gate against the current contract and its own source windows. */
export declare function runtimeLimitGateState(state: BoardState, target: RuntimeTarget, interruption: RuntimeInterruption | undefined): RuntimeLimitGateState;
/** Derive the exact finite-window scope an interruption may grant on continuation. */
export declare function runtimeQualityScopeForInterruption(state: BoardState, target: RuntimeTarget, interruption: RuntimeInterruption | undefined): string[];
export declare function runtimeContinuationWindowReady(state: BoardState, target: RuntimeTarget, interruption: RuntimeInterruption): boolean;
/** A completed latest review card may carry the current phase's rework gate. The
 *  card stays immutable; this one projection owns both the UI action and the
 *  archive guard. */
export declare function runtimeTerminalReviewGate(state: BoardState, task: Task): {
    target: RuntimeTargetOrchestration;
    stop: RuntimeInterruption;
} | null;
/**
 * The one phase gate a human review waiver may release.
 *
 * A waiver is a human disposition of one review lineage, not a budget grant.
 * It may only release the rework-limit interruption that belongs to the very
 * lineage and role the waiver names, and only once the interrupted attempt
 * has settled. Any other interruption on that phase (a newer one, a
 * different code, another lineage) is not the waiver's to touch.
 */
export declare function runtimeWaiverReleaseGate(state: BoardState, target: RuntimeTargetOrchestration, role: 'pt' | 'dt', reviewRootId: string): {
    target: RuntimeTargetOrchestration;
    interruption: RuntimeInterruption;
} | null;
/**
 * The one Host-quiescence rule every continuation path shares.
 *
 * A new round may only open when the previous Host activity is proven gone:
 * a live attempt must have settled, an unknown-confidence stop must be bound
 * to that attempt's own Agent, and a round that never launched must prove it.
 * The rule returns the reason a continuation must stay fail-closed, or null
 * when the continuation may proceed.
 */
export declare function runtimeContinuationQuiescenceIssue(state: BoardState, target: RuntimeTarget, interruption: RuntimeInterruption, quiescence: RuntimeBlockedDispositionQuiescence): string | null;
export declare function runtimeAutoRecoveryDue(state: BoardState, task: Task, now: number): RuntimeAutoRecovery | null;
export declare function runtimeAttemptKey(identity: RuntimeIdentity): string;
export declare function runtimeToolUseKey(identity: RuntimeIdentity, callId: string): string;
export declare function copyRuntimePolicy(policy: RuntimePolicySnapshot): RuntimePolicySnapshot;
export {};
