import type { BoardState } from '../domain/types.js';
/** Copy the approved P checklist only after every D delivery anchor is bound. */
export declare function seedDeliveryChecklists(input: {
    state: BoardState;
    chainId: string;
    worktreeDirs: readonly string[];
    signal?: AbortSignal;
}): Promise<void>;
