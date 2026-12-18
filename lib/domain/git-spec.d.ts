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
}
export interface GitVerdict {
    cls: GitClass;
    verb: string | null;
    writeOutput: boolean;
    detail?: string;
}
/** Parse an argv (already word-expanded) beginning with git and classify it. */
export declare function classifyGitInvocation(argv: string[], opts?: {
    allowWorktreeAdd?: boolean;
    reviewOnly?: boolean;
}): GitVerdict;
export declare function gitVerbFromArgv(argv: string[]): string | null;
