import type { KanbanConfig } from '../config.js';
import { type AgentModelOptions } from './model-candidates.js';
export interface ModelChainState {
    candidates: AgentModelOptions[];
    index: number;
    taskId?: string;
    comment?: (body: string) => Promise<void>;
}
export interface SelectableAgentModel {
    current?: () => Readonly<{
        provider: string;
        model: string;
        reasoningEffort?: string;
    }> | undefined;
    select?: (selection: Readonly<{
        provider: string;
        model: string;
        reasoningEffort?: string;
    }>) => void;
}
/**
 * Select a route before step preparation.
 *
 * DSH fixes the route when a step is prepared and rejects an `agent/request`
 * hook that proposes another provider/model/effort. Model changes therefore
 * have to be recorded through `agent.model.select()` so the next prepared
 * step sees the new selection.
 */
export declare function selectAgentModel(agent: object | undefined, selection: {
    provider: string;
    model: string;
    reasoningEffort?: string;
}): boolean;
/** Keep the current route and record the configured effort before step preparation. */
export declare function applyAgentReasoningEffort(agent: object | undefined, effort: string | undefined): boolean;
export declare function registerModelChain(agent: object, state: ModelChainState): void;
export declare function isSwitchableModelFailure(failure: {
    code?: string;
    message?: string;
    status?: number;
}): boolean;
export interface ModelChainHookDeps {
    getConfig: () => KanbanConfig;
    log?: (line: string) => void;
}
export declare function installModelChainHooks(scope: unknown, deps: ModelChainHookDeps): () => void;
