/**
 * Git invocation semantics for the guard layer (one source of truth).
 *
 * Before this module every guard carried its own verb set / dual-verb regex: one read semantic lived
 * in four places and drifted (git branch --list master was allowed in P but denied in swarm).
 * The table below answers one question for any parsed git argv: read, mutate, or unknown (fail-closed).
 */
export type GitClass = 'read' | 'mutate' | 'unknown';
export interface GitInvocation {
    verb: string | null;
    args: string[];
    prefix: string[];
    config: string[];
    chdirs: string[];
    dangerConfig: boolean;
}
export interface GitVerdict {
    cls: GitClass;
    verb: string | null;
    writeOutput: boolean;
    detail?: string;
}
/** Parse global options of an argv beginning with git into verb, subcommand args and `-C` directories. */
export declare function parseGitInvocation(argv: string[]): GitInvocation;
/** Positional path/commit-ish arguments of `worktree add`; null when options are unknown or incomplete. */
export declare function worktreeAddPaths(worktreeArgs: readonly string[]): string[] | null;
/** Parse an argv (already word-expanded) beginning with git and classify it. */
export declare function classifyGitInvocation(argv: string[], opts?: {
    allowWorktreeAdd?: boolean;
    reviewOnly?: boolean;
}): GitVerdict;
/** Protect repository checks without interpreting paths, messages or quoted examples as options. */
export declare function skipsGitHooks(argv: string[], disabled: boolean): boolean;
