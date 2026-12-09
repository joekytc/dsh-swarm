import type { KanbanService } from '../domain/kanban-service.js';
import type { ArtifactRef, ContractExecution } from '../domain/execution-contract.js';
import type { GetToolCaller, ToolCaller } from './tool-caller.js';
export interface ContractExecutionFactoryInput {
    taskId: string;
    sessionId: string;
    agentCwd: string | null;
    action: 'red-capture' | 'd-gate' | 'dt-recheck';
}
export interface ContractToolDeps {
    kanban: KanbanService;
    getCaller: GetToolCaller;
    executionFor?: (input: ContractExecutionFactoryInput) => ContractExecution | Promise<ContractExecution>;
    createRequestId?: () => string;
    onRevisionRequested?: (notice: {
        chainId: string;
        taskId: string;
        candidateId: string;
    }) => boolean | Promise<boolean>;
    readRunOutput?: (input: {
        runId: string;
        stream: 'stdout' | 'stderr';
        ref: ArtifactRef;
        caller: ToolCaller;
    }) => Promise<string>;
}
export declare function buildContractTools(deps: ContractToolDeps): import("@deepseek-ai/dsh-tools").ToolDefinition[];
