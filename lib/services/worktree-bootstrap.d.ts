import type { RepoBinding } from '../domain/execution-contract.js';
/** The exact approved worktree path; checkout has no separate worktree. */
export declare function approvedWorktreePath(binding: RepoBinding): string | undefined;
/** Read-only migration plan; only registered, clean linked worktrees are candidates. */
export declare function planWorktreeMoves(bindings: readonly RepoBinding[], workspaceDir: string, signal?: AbortSignal): Promise<Record<string, string>>;
/** Bootstrap only the exact approved paths, after the caller's admission checks. */
export declare function bootstrapDeliveryWorktrees(bindings: readonly RepoBinding[], workspaceDir: string, signal?: AbortSignal, approvedMoves?: Readonly<Record<string, string>>): Promise<void>;
