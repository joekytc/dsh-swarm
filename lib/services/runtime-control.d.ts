import { KanbanService } from '../domain/kanban-service.js';
import type { ContinueRuntimeInput, ContinueRuntimeResult, RuntimeBlockedDispositionInput, RuntimeBlockedDispositionResult } from '../domain/runtime-execution.js';
import type { RuntimeQuiescenceHost } from './runtime-host-quiescence.js';
import type { RuntimeUserInputProof } from './runtime-user-input.js';
/** Server-owned control entry points. Authority objects never cross a tool schema or HTTP body. */
export declare class RuntimeControlService {
    private readonly kanban;
    constructor(kanban: KanbanService);
    continueFromBoard(input: ContinueRuntimeInput): Promise<ContinueRuntimeResult>;
    continueFromMainUser(proof: RuntimeUserInputProof): Promise<ContinueRuntimeResult>;
    applyBlockedDispositionFromBoard(input: RuntimeBlockedDispositionInput, peerIdInput: string, host: RuntimeQuiescenceHost): Promise<RuntimeBlockedDispositionResult>;
    private continueWithAuthority;
}
/** One control adapter per KanbanService keeps the private authority registry stable across routes. */
export declare function runtimeControlFor(kanban: KanbanService): RuntimeControlService;
