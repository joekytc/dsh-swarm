import type { Context } from '@deepseek-ai/cordis';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import type { KanbanProvider } from './kanban-provider.js';
import { type ApprovalReceipt, type ContractArtifactStore } from '../domain/execution-contract.js';
interface RevisionExec {
    agent: unknown;
    signal?: AbortSignal;
}
export type RevisionPresentationResult = {
    ok: true;
    candidateId: string;
    taskId: string;
    chainId: string;
    receipt: ApprovalReceipt;
    /** True when this presentation created the receipt; false when reusing an already persisted one. */
    needsPrepare: boolean;
} | {
    ok: false;
    code: string;
    guidance?: string;
};
export interface RevisionReviewer {
    (candidateId: string, exec: RevisionExec, isCurrent?: () => boolean): Promise<JsonValue>;
    present(candidateId: string, exec: RevisionExec, isCurrent?: () => boolean): Promise<RevisionPresentationResult>;
    apply(candidateId: string, presentation: Extract<RevisionPresentationResult, {
        ok: true;
    }>, exec: RevisionExec, isCurrent?: () => boolean): Promise<JsonValue>;
}
/**
 * Both entry points use the same archived proposal, human answer and recovery checks.
 *
 * `present` only validates and collects the human answer; `apply` performs the
 * host quiescence, snapshot check and resume. Splitting them lets the D card
 * ask while its requesting turn is still active (Mira only renders
 * user-questions during an active turn and clears them on turn end) and apply
 * the answer once that turn has ended.
 */
export declare function createRevisionApproval(ctx: Context, provider: KanbanProvider, artifacts?: ContractArtifactStore): RevisionReviewer;
export {};
