import type { KanbanService } from '../domain/kanban-service.js';
import type { RuntimeBlockedDispositionControl } from '../domain/runtime-execution.js';
import type { ContractRecoveryPorts, RecoveryActivation, RecoveryActivationResult } from './contract-recovery.js';
/**
 * The production adapter for the contract recovery ports.
 *
 * Everything the recovery service reads or writes comes from the persisted
 * contract index and the event store — the adapter never fabricates a
 * snapshot. The activation port is deliberately honest: when no host
 * activation is wired, it reports "not claimed" instead of faking a running
 * task, and the recovery service keeps the durable checkpoint for a retry.
 */
export interface ContractRecoveryPortDeps {
    kanban: KanbanService;
    chainId: string;
    /** The D or DT task the recovery is bound to. */
    taskId: string;
    /** The role that may request a revision for this task. */
    role: 'd' | 'dt' | 'user';
    /** The durable activation entry point, when the host provides one. */
    activate?: (request: RecoveryActivation, signal?: AbortSignal) => Promise<RecoveryActivationResult>;
    /** RuntimeControlService proof for an exact Ask Me-approved V2 D plan amendment. */
    runtimeDispositionControl?: RuntimeBlockedDispositionControl;
}
/** Build the production ports over the real KanbanService and its event log. */
export declare function createContractRecoveryPorts(deps: ContractRecoveryPortDeps): ContractRecoveryPorts;
