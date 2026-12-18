/**
 * A small POSIX-shell reader for the guard layer.
 *
 * The old guards classified raw command strings with regular expressions: `sed -n … -session…`
 * matched the `sed -i` rule, `depth>6` matched a redirect and quoted `git` matched a git command.
 * This module turns a command into structured words, redirections and command substitutions.
 * It never executes anything; readers turn the structure into effects in command-effect.ts.
 *
 * Scope: enough shell grammar for guard classification (quotes, escapes, separators, redirects,
 * simple heredocs, command substitutions). Unknown syntax stays visible to the caller as dynamic words.
 */
export interface ShellWord {
    value: string;
    dynamic: boolean;
}
export interface ShellRedirect {
    fd: number | null;
    op: string;
    target: string;
    dynamic: boolean;
}
export interface ShellAssignment {
    name: string;
    value: string;
    dynamic: boolean;
}
export interface ShellStep {
    raw: string;
    argv: ShellWord[];
    redirects: ShellRedirect[];
    assignments: ShellAssignment[];
    heredocs: string[];
    substitutions: string[];
}
export interface ShellProgram {
    steps: ShellStep[];
    substitutions: string[];
    heredocs: string[];
}
export declare function parseShellProgram(command: string): ShellProgram;
/** Expand the $NAME references this guard can know from simple assignments; leave the rest intact. */
export declare function expandWord(word: ShellWord, vars: Map<string, string>): ShellWord;
