/**
 * One place that decides how a blocked card can be released.
 *
 * The blocked-disposition protocol is fail-closed: a human release needs a
 * proof that the condition behind the block is resolved. Every block reason
 * the service can produce therefore needs a recovery kind, otherwise the card
 * can never leave `blocked`. This module is the single source for that
 * mapping; the runtime control, the human-facing diagnosis and the failure
 * classification all read it instead of repeating their own patterns.
 */
import type { BoardState, KanbanEvent, Task } from './types.js';
export type BlockRecoveryKind = 'runtime-stale-reclaimed' | 'runtime-environment-continue-requested' | 'runtime-checklist-recheck-resolved' | 'runtime-review-conclusion-void' | 'runtime-author-disposition-release' | 'runtime-budget-window-release' | 'ocr-preflight-available' | 'unsupported';
/** The recovery kind of one blocked card. */
export declare function classifyBlockRecovery(reason: string, author: string): BlockRecoveryKind;
/** Map the signed machine code to one recovery kind; free text is legacy-only fallback. */
export declare function classifyRecoveryFact(code: string, reason: string, author: string): BlockRecoveryKind;
export interface PendingRevisionFact {
    candidateId: string;
    candidateDigest: string;
    chainId: string;
    taskId: string;
}
export declare function pendingRevisions(state: Pick<BoardState, 'events'>): PendingRevisionFact[];
export declare function revisionApprovalGuidance(candidateId: string): string;
export declare function pendingRevision(state: BoardState, task: Task): string | null;
export declare function pendingRevisionFacts(state: Pick<BoardState, 'events'>, chainId?: string, taskId?: string): PendingRevisionFact[];
/** Locate the exact task/blocked event atomically emitted with one revision request. */
export declare function revisionRequestBlockEvent(state: BoardState, candidateId: string): KanbanEvent | null;
/** A recheck may be offered before its live probe succeeds. It grants no authority. */
export declare function recoveryAdapter(state: BoardState, task: Task, block: KanbanEvent): BlockRecoveryKind;
export interface BlockDiagnosis {
    category: string;
    owner: string;
}
/** The human-facing category and owner of one blocked card. */
export declare function classifyBlockDiagnosis(reason: string): BlockDiagnosis;
