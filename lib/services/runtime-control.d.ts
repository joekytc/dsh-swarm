import { KanbanService } from '../domain/kanban-service.js';
import { type ApprovalReceipt } from '../domain/execution-contract.js';
import type { ContinueRuntimeInput, ContinueRuntimeResult, RuntimeBlockedDispositionControl, RuntimeBlockedDispositionInput, RuntimeBlockedDispositionResult, RuntimePolicySnapshot, RuntimeTarget } from '../domain/runtime-execution.js';
import type { RuntimeQuiescenceHost } from './runtime-host-quiescence.js';
import type { RuntimeUserInputProof } from './runtime-user-input.js';
export type RevisionApprovalControlResult = {
    ok: true;
    control: RuntimeBlockedDispositionControl;
} | {
    ok: false;
    code: 'unavailable' | 'stale-block' | 'activity-unknown' | 'permission-denied';
    detail: string;
};
/** Server-owned control entry points. Authority objects never cross a tool schema or HTTP body. */
export declare class RuntimeControlService {
    private readonly kanban;
    private readonly continuationFlights;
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
    continueFromBoard(input: ContinueRuntimeInput, host: RuntimeQuiescenceHost): Promise<ContinueRuntimeResult>;
    private continueFromBoardOnce;
    continueFromMainUser(proof: RuntimeUserInputProof, host: RuntimeQuiescenceHost): Promise<ContinueRuntimeResult>;
    continueFromRoleUser(input: {
        sessionId: string;
        rpcId: string;
        messageId: string;
        target: RuntimeTarget;
        expectedInterruptionId: string;
        continuationNote?: string;
    }, host: RuntimeQuiescenceHost): Promise<ContinueRuntimeResult>;
    private continueFromRoleUserOnce;
    private continueFromMainUserOnce;
    /**
     * Stop the previous Host activity before a new round may open.
     *
     * The interrupted attempt's own Agent is the only thing that can still be
     * running for this target. It is stopped and its evidence recorded; a task
     * that never launched anything is recorded as such. Any doubt stays
     * fail-closed: the card keeps its interruption and the human decides.
     */
    private quiesceForContinuation;
    applyBlockedDispositionFromBoard(input: RuntimeBlockedDispositionInput, peerIdInput: string, host: RuntimeQuiescenceHost): Promise<RuntimeBlockedDispositionResult>;
    /** Prepare a private unblock authority only after exact Ask Me approval and Host quiescence. */
    prepareRevisionApproval(candidateIdInput: string, approval: ApprovalReceipt, host: RuntimeQuiescenceHost): Promise<RevisionApprovalControlResult>;
    private continueWithAuthority;
    private withContinuationFlight;
}
/** One control adapter per KanbanService keeps the private authority registry stable across routes. */
export declare function runtimeControlFor(kanban: KanbanService): RuntimeControlService;
