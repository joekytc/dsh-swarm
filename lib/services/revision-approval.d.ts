import type { Context } from '@deepseek-ai/cordis';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import type { KanbanProvider } from './kanban-provider.js';
import { type ContractArtifactStore } from '../domain/execution-contract.js';
/** Both entry points use the same archived proposal, human answer and recovery checks. */
export declare function createRevisionApproval(ctx: Context, provider: KanbanProvider, artifacts?: ContractArtifactStore): (candidateId: string, exec: {
    agent: unknown;
    signal?: AbortSignal;
}, isCurrent?: () => boolean) => Promise<JsonValue>;
