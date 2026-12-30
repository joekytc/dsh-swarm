/**
 * Capability-based shell effect evaluation for guard builders.
 *
 * One pure function reads a parsed shell program and a protection policy and answers allow / deny.
 * No regular-expression classification of raw command text remains on the guard path: quotes,
 * escapes, subshells and redirections are read structurally by shell-ir.ts, and git semantics
 * come from the single table in git-spec.ts.
 */
export type ShellWriteScope = 'strict' | 'repo-code';
export interface ShellGuardPolicy {
    /** The session working directory (may change with cd inside the command). */
    cwd: string;
    repoRoot: string;
    /** Additional protected delivery roots, independent of the effective cwd. */
    repoRoots?: readonly string[];
    writeScope: ShellWriteScope;
    /** 'all' disables git arbitration (caller handles it separately). */
    git: 'read-only' | 'all';
    /** P7: allow `git worktree add <path inside repoRoot>` in the swarm main session. */
    allowWorktreeAdd?: boolean;
    /** Restrict attached reviewers and planners to queries. */
    reviewOnly?: boolean;
    /** Planning sessions retain their existing worktree preparation operation. */
    planWorktreeAdd?: boolean;
    /** P permits appending diagnostic stderr to a local log basename. */
    allowStderrLogAppend?: boolean;
    /** The role layer may supply a canonical filesystem check for every target. */
    canWriteTarget?: (target: string, cwd: string) => boolean;
    /** Legacy strict read-only guard: any interpreter -e/-c invocation counts as write intent. */
    interpreterInlineIsWrite?: boolean;
}
export interface ShellGuardVerdict {
    ok: boolean;
    kind?: 'git' | 'git-output' | 'write' | 'write-unknown' | 'opaque';
    detail?: string;
}
/** D may execute normal shell writes. Inspect only actual Git hook overrides. */
export declare function shellSkipsGitHooks(command: string, depth?: number, disabled?: boolean): boolean;
export declare function evaluateShellCommand(command: string, policy: ShellGuardPolicy): ShellGuardVerdict;
export declare function evaluateInlineScript(code: string, policy: ShellGuardPolicy, opts?: {
    slashComments?: boolean;
}): ShellGuardVerdict;
