/**
 * Git invocation semantics for the guard layer (one source of truth).
 *
 * Before this module every guard carried its own verb set / dual-verb regex: one read semantic lived
 * in four places and drifted (git branch --list master was allowed in P but denied in swarm).
 * The table below answers one question for any parsed git argv: read, mutate, or unknown (fail-closed).
 */
const READ_VERBS = new Set([
    'status', 'log', 'show', 'diff', 'rev-parse', 'rev-list', 'merge-base', 'ls-files', 'ls-tree',
    'grep', 'blame', 'describe', 'shortlog', 'help', 'version', 'count-objects', 'fsck',
    'cat-file', 'for-each-ref', 'name-rev', 'show-ref', 'check-ignore', 'check-attr', 'ls-remote',
    'diff-tree', 'diff-files', 'diff-index', 'whatchanged', 'verify-commit', 'rev-parse',
    'clone', 'fetch', 'var',
]);
const MUTATION_VERBS = new Set([
    'push', 'merge', 'rebase', 'revert', 'cherry-pick', 'filter-branch', 'filter-repo', 'replace',
    'init', 'reset', 'restore', 'clean', 'commit', 'add', 'am', 'apply', 'mv', 'rm',
    'gc', 'prune', 'repack', 'bisect',
    'update-ref', 'update-index', 'commit-tree', 'write-tree', 'checkout-index',
    'submodule', 'fetch-pack', 'receive-pack', 'send-pack', 'symbolic-ref',
]);
const DUAL_READ_FLAGS = new Set(['-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '--no-color', '--color', '--no-column', '--column', '--show-current', '--quiet', '--no-abbrev']);
const DUAL_ARG_FLAGS = new Set(['--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--sort', '--format', '--since', '--until', '--exclude']);
const DUAL_MUTATION_FLAGS = new Set(['-d', '-D', '-m', '-M', '-c', '-C', '--delete', '--move', '--copy', '--edit-description', '--set-upstream-to', '--unset-upstream', '--track', '--no-track', '-f', '--force', '--create-reflog']);
function splitFlag(arg) {
    const eq = arg.indexOf('=');
    return eq < 0 ? [arg, null] : [arg.slice(0, eq), arg.slice(eq + 1)];
}
/** Read forms of dual-verb git subcommands. Return read | mutate; no unknown for a recognized dual verb. */
function classifyDualVerb(verb, args) {
    const first = args[0] ?? '';
    switch (verb) {
        case 'branch': {
            let readSelector = false;
            let needValue = false;
            for (const a of args) {
                if (needValue && !a.startsWith('-')) {
                    needValue = false;
                    continue;
                }
                needValue = false;
                if (a === '--')
                    return readSelector || a === args.at(-1) ? 'read' : 'mutate';
                if (a.startsWith('-')) {
                    const [flag, value] = splitFlag(a);
                    if (DUAL_MUTATION_FLAGS.has(flag))
                        return 'mutate';
                    if (flag === '-l' || flag === '--list' || flag === '--contains' || flag === '--no-contains' || flag === '--merged' || flag === '--no-merged' || flag === '--points-at')
                        readSelector = true;
                    if (DUAL_ARG_FLAGS.has(flag) && value === null)
                        needValue = true;
                    if (DUAL_READ_FLAGS.has(flag) || DUAL_ARG_FLAGS.has(flag))
                        continue;
                    if (flag === '-l' || flag === '--list')
                        continue;
                    return 'mutate';
                }
                // positional: only a filter value for a read selector (--list feat/*, --contains HEAD)
                if (!readSelector)
                    return 'mutate';
            }
            return 'read';
        }
        case 'tag': {
            let listMode = false;
            let consumed = false;
            for (const a of args) {
                if (!a.startsWith('-')) {
                    if (!listMode || consumed)
                        return 'mutate';
                    consumed = true;
                    continue;
                }
                const [flag] = splitFlag(a);
                if (flag === '-l' || flag === '--list') {
                    listMode = true;
                    continue;
                }
                if (flag === '-n' || flag === '--contains' || flag === '--merged' || flag === '--no-merged' || flag === '--points-at' || flag === '--sort' || flag === '--format')
                    continue;
                if (DUAL_MUTATION_FLAGS.has(flag))
                    return 'mutate';
                return 'mutate';
            }
            return 'read';
        }
        case 'stash': return ['list', 'show', 'find'].includes(first) ? 'read' : 'mutate';
        case 'remote': {
            const action = args.find(arg => arg !== '-v' && arg !== '--verbose');
            if (!action || action === 'get-url' || action === 'show')
                return 'read';
            return 'mutate';
        }
        case 'worktree': return args.length === 0 || first === 'list' ? 'read' : 'unknown';
        case 'config': {
            const readFlag = args.some((a) => /^(?:--get|--get-all|--get-regexp|--list|-l)(?:=|$)/.test(a));
            const writeFlag = args.some((a) => /^(?:--unset|--unset-all|--add|--replace-all|--rename-section|--remove-section|--edit|-e)(?:\s|=|$)/.test(a));
            if (writeFlag)
                return 'mutate';
            if (!readFlag)
                return 'mutate';
            return 'read';
        }
        case 'reflog': return args.length === 0 || first === 'show' ? 'read' : (['delete', 'expire', 'drop', 'write'].includes(first) ? 'mutate' : 'read');
        case 'notes': return args.length === 0 || first === 'list' || first === 'show' ? 'read' : 'mutate';
        case 'checkout':
        case 'switch': {
            const positional = args.filter(arg => arg !== '-q' && arg !== '--quiet');
            return positional.length === 1 && !positional[0].startsWith('-') ? 'read' : 'mutate';
        }
        default: return 'unknown';
    }
}
function hasWriteOutputOption(verb, args) {
    const separator = args.indexOf('--');
    if (separator >= 0)
        args = args.slice(0, separator);
    if (verb === 'fsck' && args.includes('--lost-found'))
        return true;
    if (!['log', 'show', 'diff', 'diff-tree', 'diff-files', 'diff-index', 'whatchanged', 'stash'].includes(verb))
        return false;
    return args.some((a) => a === '--output' || a.startsWith('--output=') || a === '-o' || (a.startsWith('-o') && a.length > 2));
}
/** Parse global options of an argv beginning with git into verb, subcommand args and `-C` directories. */
export function parseGitInvocation(argv) {
    let i = 1;
    const config = [];
    const chdirs = [];
    const prefix = [];
    let dangerConfig = false;
    while (i < argv.length) {
        const a = argv[i];
        if (a === '-C' || a === '-c' || a === '--git-dir' || a === '--work-tree' || a === '--namespace') {
            const value = argv[i + 1] ?? '';
            if (a === '-C')
                chdirs.push(value);
            if (a === '-c') {
                config.push(value);
                if (/^\s*alias\./i.test(value) || (/core\.fsmonitor/i.test(value) && !/=(?:false|0)\s*$/i.test(value)))
                    dangerConfig = true;
            }
            prefix.push(a, value);
            i += 2;
            continue;
        }
        if (a.startsWith('-C') && a.length > 2) {
            chdirs.push(a.slice(2));
            prefix.push(a);
            i++;
            continue;
        }
        if (a.startsWith('--git-dir=') || a.startsWith('--work-tree=') || a.startsWith('--namespace=')) {
            prefix.push(a);
            i++;
            continue;
        }
        if (a === '--no-pager' || a === '-p' || a === '-v' || a === '--bare' || a === '--literal-pathspecs' || a === '--no-replace-objects') {
            prefix.push(a);
            i++;
            continue;
        }
        break;
    }
    const verb = argv[i] ?? null;
    return { verb, args: verb ? argv.slice(i + 1) : [], prefix, config, chdirs, dangerConfig };
}
/** Positional path/commit-ish arguments of `worktree add`; null when options are unknown or incomplete. */
export function worktreeAddPaths(worktreeArgs) {
    if (worktreeArgs[0] !== 'add')
        return null;
    const valueOpts = new Set(['-b', '-B', '--reason']);
    const flagOpts = new Set(['-f', '--force', '--detach', '--checkout', '--no-checkout', '--lock', '--quiet', '--orphan', '--guess-remote', '--no-guess-remote', '--track', '--no-track', '--verbose']);
    const positions = [];
    for (let i = 1; i < worktreeArgs.length; i++) {
        const token = worktreeArgs[i];
        if (token === '--') {
            positions.push(...worktreeArgs.slice(i + 1));
            break;
        }
        if (token.startsWith('-') && token !== '-') {
            if (valueOpts.has(token)) {
                if (i + 1 >= worktreeArgs.length)
                    return null;
                i++;
                continue;
            }
            if (flagOpts.has(token) || token.startsWith('--reason='))
                continue;
            return null;
        }
        positions.push(token);
    }
    return positions;
}
/** Parse an argv (already word-expanded) beginning with git and classify it. */
export function classifyGitInvocation(argv, opts = {}) {
    if (!argv.length)
        return { cls: 'unknown', verb: null, writeOutput: false, detail: 'empty git invocation' };
    const { verb, args: rest, dangerConfig } = parseGitInvocation(argv);
    if (!verb)
        return { cls: 'unknown', verb: null, writeOutput: false, detail: 'git without verb' };
    if (dangerConfig)
        return { cls: 'mutate', verb, writeOutput: false, detail: 'git config side effect' };
    if (hasWriteOutputOption(verb, rest))
        return { cls: 'mutate', verb, writeOutput: true };
    // Bare branch switches and network operations are reserved for exploratory sessions.
    if (opts.reviewOnly && ['clone', 'fetch', 'checkout', 'switch'].includes(verb)) {
        return { cls: 'mutate', verb, writeOutput: false };
    }
    if (READ_VERBS.has(verb))
        return { cls: 'read', verb, writeOutput: false };
    if (MUTATION_VERBS.has(verb))
        return { cls: 'mutate', verb, writeOutput: false };
    const dual = classifyDualVerb(verb, rest);
    if (dual !== 'unknown')
        return { cls: dual, verb, writeOutput: false };
    if (verb === 'worktree' && rest[0] === 'add')
        return { cls: opts.allowWorktreeAdd ? 'read' : 'unknown', verb, writeOutput: false };
    return { cls: 'unknown', verb, writeOutput: false };
}
/** Protect repository checks without interpreting paths, messages or quoted examples as options. */
export function skipsGitHooks(argv, disabled) {
    const { verb, config, args } = parseGitInvocation(argv);
    if (verb === 'config') {
        if (args.some(arg => /^(?:--get(?:-all|-regexp)?|--list|-l|get|list)$/.test(arg)))
            return false;
        const key = args.findIndex(arg => arg.toLowerCase() === 'core.hookspath');
        return key >= 0 && (key < args.length - 1 || args.some(arg => /^(?:--)?unset(?:-all)?$/.test(arg)));
    }
    if (!verb || !['commit', 'merge', 'push', 'rebase', 'cherry-pick'].includes(verb))
        return false;
    if (disabled || config.some(value => /^core\.hookspath\s*=/i.test(value)))
        return true;
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--')
            break;
        if (arg === '--no-verify')
            return true;
        if (verb === 'commit' && /^-[aqvseion]*n/.test(arg))
            return true;
        if (['-m', '--message', '-F', '--file', '-C', '-c', '--author', '--date', '--trailer'].includes(arg))
            i++;
    }
    return false;
}
