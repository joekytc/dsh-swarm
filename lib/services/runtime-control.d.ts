import { KanbanService } from '../domain/kanban-service.js';
import { type ApprovalReceipt } from '../domain/execution-contract.js';
import type { ContinueRuntimeInput, ContinueRuntimeResult, RuntimeBlockedDispositionControl, RuntimeBlockedDispositionInput, RuntimeBlockedDispositionQuiescence, RuntimeBlockedDispositionResult, RuntimePolicySnapshot, RuntimeTarget } from '../domain/runtime-execution.js';
import type { RuntimeQuiescenceHost } from './runtime-host-quiescence.js';
import type { RuntimeUserInputProof } from './runtime-user-input.js';
import type { Actor } from '../domain/permissions.js';
import type { KanbanEvent } from '../domain/types.js';
export type RoleResumeCommandResult = {
    ok: true;
    kind: 'continued' | 'unblocked';
    roundId: string;
    delivery: 'dispatch' | 'adopt-live-input' | 'already-active';
} | {
    ok: false;
    code: string;
    detail: string;
};
export type RevisionApprovalControlResult = {
    ok: true;
    control: RuntimeBlockedDispositionControl;
} | {
    ok: false;
    code: 'unavailable' | 'stale-block' | 'activity-unknown' | 'permission-denied';
    detail: string;
};
export declare const inventoryUnavailable: Readonly<{
    readonly ok: false;
    readonly code: "activity-unknown";
    readonly detail: "Host Agent inventory is unavailable";
}>;
/** Durable session storage surface used to prove an old incarnation is unrecoverable. */
export interface SessionStorageProbe {
    stat(id: unknown): Promise<{
        header: {
            id: string;
            cwd?: string | null;
        };
    } | undefined>;
}
export type RotateSessionResult = {
    ok: true;
    sessionId: string;
    roundId: string;
    delivery: 'dispatch' | 'already-active';
} | {
    ok: false;
    code: 'ambiguous-target' | 'permission-denied' | 'unavailable' | 'activity-unknown' | 'stale-interruption' | 'stale-session' | 'session-recoverable';
    detail: string;
};
/** Server-owned control entry points. Authority objects never cross a tool schema or HTTP body. */
export declare class RuntimeControlService {
    private readonly kanban;
    private readonly continuationFlights;
    private readonly roleResumeFlights;
    /** Optional session storage root; production uses the DSH default. */
    sessionsRoot?: string;
    /** Optional working directory hint used to locate the session storage bucket. */
    sessionCwdHint?: string;
    constructor(kanban: KanbanService);
    /** Human board entry for the audited old-chain policy upgrade. */
    upgradePolicyFromBoard(input: {
        chainId: string;
        requestId: string;
        expectedPolicyDigest: string;
        expectedInterruptionId?: string;
        reason: string;
        policySnapshot: RuntimePolicySnapshot;
    }): Promise<RuntimePolicySnapshot>;
    /**
     * Commit a human review waiver and release the phase gate it owns.
     *
     * The waiver disposes exactly one review lineage and never grants a new
     * quality window. When that phase still carries the rework-limit gate of
     * the waived lineage, the release needs the Host to prove the interrupted
     * attempt is stopped; only then does the service open the fresh round that
     * lets the next V turn bind a new attempt. A gate the waiver does not own
     * is left untouched.
     */
    waiveReviewWithGateRelease(input: {
        reviewTaskId: string;
        targetTaskId: string;
        reason: string;
        actor: Actor;
    }, host?: RuntimeQuiescenceHost): Promise<KanbanEvent>;
    continueFromBoard(input: ContinueRuntimeInput, host: RuntimeQuiescenceHost): Promise<ContinueRuntimeResult>;
    /**
     * Human-confirmed recovery of a card whose session incarnation is gone.
     *
     * The old session must be proven unrecoverable by durable storage (absent,
     * or bound to another cwd), the old Agent must not be live and its attempt
     * must be settled. Only then does the same card rotate to the next session
     * incarnation and open a fresh round. Card identity, parents and phase
     * receipts stay untouched; the old session id and receipts stay in history.
     */
    rotateSessionFromBoard(input: {
        requestId: string;
        taskId: string;
        reason: string;
    }, host: RuntimeQuiescenceHost, sessionProbe?: SessionStorageProbe): Promise<RotateSessionResult>;
    /**
     * Automatic recovery of a card whose stored session is proven gone.
     *
     * This is deliberately narrower than the board action: only a session-missing
     * interruption is eligible, the old session must be absent, no live Agent
     * may own it, and the old attempt must already be settled. Any uncertainty
     * stays with the board action instead of creating a second incarnation.
     */
    rotateSessionFromAutoRecovery(input: {
        requestId: string;
        taskId: string;
        reason: string;
    }, host: RuntimeQuiescenceHost, sessionProbe?: SessionStorageProbe): Promise<RotateSessionResult>;
    private rotateSession;
    private continueFromBoardOnce;
    continueFromMainUser(proof: RuntimeUserInputProof, host: RuntimeQuiescenceHost): Promise<ContinueRuntimeResult>;
    /** The retired natural-language role entry is fail-closed; use the scoped /resume command. */
    continueFromRoleUser(_input: unknown, _host?: RuntimeQuiescenceHost): Promise<ContinueRuntimeResult>;
    /**
     * Apply one host-minted `/resume [description]` command to its bound card.
     *
     * Target, current interruption and block epoch are derived from persisted
     * state. Interrupted cards use the same Host-quiescence continue gate as the
     * board; blocked cards use the same condition-checked disposition as the
     * board. The deterministic requestId (`role-command:<session>:<commandId>`)
     * makes both paths idempotent and replayable after restart.
     */
    resumeFromRoleCommand(input: {
        sessionId: string;
        taskId: string;
        commandId: string;
        continuationNote?: string;
    }, host: RuntimeQuiescenceHost): Promise<RoleResumeCommandResult>;
    private resumeFromRoleCommandOnce;
    private continueFromMainUserOnce;
    /**
     * Stop the previous Host activity before a new round may open.
     *
     * The interrupted attempt's own Agent is the only thing that can still be
     * running for this target. It is stopped and its evidence recorded; a task
     * that never launched anything is recorded as such. Any doubt stays
     * fail-closed: the card keeps its interruption and the human decides.
     */
    quiesceForContinuation(target: RuntimeTarget, expectedInterruptionId: string, host: RuntimeQuiescenceHost): Promise<{
        ok: true;
        evidence: RuntimeBlockedDispositionQuiescence;
    } | {
        ok: false;
        code: 'activity-unknown' | 'unavailable' | 'stale-interruption';
        detail: string;
    }>;
    applyBlockedDispositionFromBoard(input: RuntimeBlockedDispositionInput, peerIdInput: string, host: RuntimeQuiescenceHost): Promise<RuntimeBlockedDispositionResult>;
    /** Prepare a private unblock authority only after exact Ask Me approval and Host quiescence. */
    prepareRevisionApproval(candidateIdInput: string, approval: ApprovalReceipt, host: RuntimeQuiescenceHost): Promise<RevisionApprovalControlResult>;
    private continueWithAuthority;
    private withContinuationFlight;
    private withRoleResumeFlight;
}
/** One control adapter per KanbanService keeps the private authority registry stable across routes. */
export declare function runtimeControlFor(kanban: KanbanService): RuntimeControlService;
