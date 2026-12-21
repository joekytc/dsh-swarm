import type { ContractArtifactStore, ContractExecution, RunRecord } from '../domain/execution-contract.js';
import { type KanbanService } from '../domain/kanban-service.js';
import { type ManagedContractExecution } from './contract-execution.js';
export interface ContractProductionInput {
    taskId: string;
    sessionId: string;
    agentCwd: string | null;
    action: 'red-capture' | 'd-gate' | 'dt-recheck';
}
export interface ContractProductionDeps {
    service: KanbanService;
    ctx: {
        get(name: string): unknown;
    };
    artifacts?: ContractArtifactStore;
    timeoutMs(): number;
}
export interface ContractProductionExecution extends ContractExecution {
    verifyCurrentInputs(run: RunRecord): Promise<boolean>;
    /** Verify the recorded input bytes still match the anchored D worktree before applying a revision. */
    verifyRevisionSnapshot(run: RunRecord): Promise<boolean>;
    /** Replay the run's controlled inputs after D has completed, for the downstream DT review boundary. */
    verifyCurrentDeliveryInputs(run: RunRecord): Promise<boolean>;
    /** Prove the completed D delivery still matches the exact run snapshot without requiring a running task. */
    verifyCompletionSnapshot(run: RunRecord, signal?: AbortSignal): Promise<boolean>;
    /** Settle an interrupted host execution from trusted facts without rerunning it. */
    reconcileInterruptedRun: ManagedContractExecution['reconcileInterruptedRun'];
    /** Close an interrupted pending run when host observation is lost; never certifies a result. */
    closeInterruptedRun: ManagedContractExecution['closeInterruptedRun'];
    dispose(): Promise<void>;
}
export declare function createContractProductionExecution(deps: ContractProductionDeps, input: ContractProductionInput): Promise<ContractProductionExecution>;
