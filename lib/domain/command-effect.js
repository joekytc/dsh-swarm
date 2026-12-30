/**
 * Capability-based shell effect evaluation for guard builders.
 *
 * One pure function reads a parsed shell program and a protection policy and answers allow / deny.
 * No regular-expression classification of raw command text remains on the guard path: quotes,
 * escapes, subshells and redirections are read structurally by shell-ir.ts, and git semantics
 * come from the single table in git-spec.ts.
 */
import { CODE_FILE_RE, CODE_WRITE_RE, DIRECT_WRITE_TOOLS } from './write-markers.js';
import { skipsGitHooks, classifyGitInvocation, parseGitInvocation, worktreeAddPaths } from './git-spec.js';
import { expandWord, parseShellProgram } from './shell-ir.js';
const ALLOW = { ok: true };
const deny = (kind, detail) => ({ ok: false, kind, detail });
const WRITE_VERBS = new Set(['touch', 'mkdir', 'rm', 'rmdir', 'mv', 'cp', 'tee', 'truncate', 'install', 'ln', 'dd', 'chmod', 'chown', 'make', 'cmake']);
const PACKAGE_MUTATION = /^(?:pnpm|npm|yarn|bun)$/;
const PACKAGE_MUTATION_SUBCOMMANDS = new Set(['add', 'install', 'i', 'remove', 'uninstall', 'update', 'link']);
function baseName(value) { return value.slice(value.lastIndexOf('/') + 1); }
function isDrivePath(value) {
    return /^[A-Za-z]:[\\/]/.test(value);
}
function normalizeAbsolute(path) {
    if (isDrivePath(path)) {
        const normalized = path.replace(/\\/g, '/');
        const prefix = normalized.slice(0, 2);
        const out = [];
        for (const part of normalized.slice(2).split('/')) {
            if (!part || part === '.')
                continue;
            if (part === '..') {
                if (out.length && out[out.length - 1] !== '..')
                    out.pop();
                continue;
            }
            out.push(part);
        }
        return prefix + '/' + out.join('/');
    }
    const absolute = path.startsWith('/');
    const out = [];
    for (const part of path.split('/')) {
        if (!part || part === '.')
            continue;
        if (part === '..') {
            if (out.length && out[out.length - 1] !== '..')
                out.pop();
            else if (!absolute)
                out.push('..');
        }
        else
            out.push(part);
    }
    return (absolute ? '/' : '') + out.join('/');
}
function resolvePath(cwd, target) {
    if (isDrivePath(target))
        return normalizeAbsolute(target);
    if (target.startsWith('/'))
        return normalizeAbsolute(target);
    if (isDrivePath(cwd))
        return normalizeAbsolute(cwd.replace(/\\/g, '/').replace(/\/+$/, '') + '/' + target.replace(/\\/g, '/'));
    return normalizeAbsolute(cwd.replace(/\/+$/, '') + '/' + target);
}
function isWithinRoot(resolved, root, allowEqual = true) {
    const cleanRoot = root.replace(/\/+$/, '');
    if (!cleanRoot)
        return false;
    if (cleanRoot === '/')
        return resolved.startsWith('/');
    const win = isDrivePath(cleanRoot) || isDrivePath(resolved);
    const left = win ? resolved.toLowerCase() : resolved;
    const right = win ? cleanRoot.toLowerCase() : cleanRoot;
    return (allowEqual && left === right) || left.startsWith(right + '/');
}
function checkWriteTarget(target, policy, cwd = policy.cwd) {
    if (!target.trim() || /[$`]|^~|[<>]\(/.test(target) || (!target.startsWith('/') && !isDrivePath(target) && !cwd)) {
        return deny('write-unknown', 'unresolved write target');
    }
    if (policy.canWriteTarget)
        return policy.canWriteTarget(target, cwd) ? null : deny('write', target);
    const resolved = resolvePath(cwd, target);
    const roots = [policy.repoRoot, ...(policy.repoRoots ?? [])].filter(Boolean).map(normalizeAbsolute);
    const protectedPath = !roots.length || roots.some(root => isWithinRoot(resolved, root));
    return policy.writeScope === 'strict' || protectedPath || CODE_FILE_RE.test(resolved) ? deny('write', target) : null;
}
function worktreeAddAllowed(argv, ctx) {
    const { policy } = ctx;
    if (!ctx.cwd || !policy.repoRoot || policy.repoRoot === '/')
        return false;
    const parsed = parseGitInvocation(argv);
    const positions = worktreeAddPaths(parsed.args);
    if (!positions || !positions.length)
        return false;
    let baseCwd = ctx.cwd;
    for (const dir of parsed.chdirs) {
        if (!dir || /[~$]/.test(dir))
            return false;
        baseCwd = resolvePath(baseCwd, dir);
    }
    const root = normalizeAbsolute(policy.repoRoot).replace(/\/+$/, '');
    const normalizedBase = normalizeAbsolute(baseCwd).replace(/\/+$/, '');
    if (!isWithinRoot(normalizedBase, root))
        return false;
    return positions.every(p => !/^[~$]/.test(p) && isWithinRoot(resolvePath(baseCwd, p), root, false));
}
function checkProgram(command, ctx) {
    if (ctx.depth > 8)
        return deny('opaque', 'recursion limit');
    const program = parseShellProgram(command);
    for (const step of program.steps) {
        for (const sub of step.substitutions) {
            const v = checkProgram(sub, { ...ctx, vars: new Map(ctx.vars), depth: ctx.depth + 1 });
            if (!v.ok)
                return v;
        }
        const redirect = checkRedirects(step, ctx);
        if (redirect)
            return redirect;
        const rawWords = step.argv.map(w => expandWord(w, ctx.vars));
        const words = rawWords.map(w => w.value);
        if (!words.length) {
            for (const assignment of step.assignments)
                ctx.vars.set(assignment.name, expandWord(assignment, ctx.vars).value);
            continue;
        }
        const head = baseName(words[0]);
        if (head === 'cd') {
            const target = words[1] === '--' ? words[2] : words[1];
            ctx.cwd = !target || /^[-~]|[$`]/.test(target) || (!ctx.cwd && !target.startsWith('/')) ? '' : resolvePath(ctx.cwd, target);
            continue;
        }
        if (head === 'for' && words[1] && words[2] === 'in') {
            // Decimal loop indices do not change directory boundaries or extensions.
            if (words.length > 3 && words.slice(3).every(v => /^\d+$/.test(v)))
                ctx.vars.set(words[1], '0');
            else
                ctx.vars.delete(words[1]);
            continue;
        }
        const v = checkWords(rawWords, ctx, step.heredocs);
        if (v && !v.ok)
            return v;
    }
    return ALLOW;
}
function checkRedirects(step, ctx) {
    for (const r of step.redirects) {
        if (!['>', '>>', '>|', '&>', '&>>', '<>', '>&'].includes(r.op))
            continue;
        const target = expandWord({ value: r.target, dynamic: r.dynamic }, ctx.vars).value;
        if (r.op === '>&' && /^(?:[0-9]+|-)$/.test(target))
            continue;
        if (r.fd === 2 && (target === '/dev/null' || (ctx.policy.allowStderrLogAppend && r.op === '>>' && /^[\w.-]+\.log$/.test(target))))
            continue;
        const verdict = checkWriteTarget(target, ctx.policy, ctx.cwd);
        if (verdict)
            return verdict;
    }
    return null;
}
function commandStart(words, onDirectory) {
    let i = 0;
    const base = (v) => baseName(v);
    // unwrap common command wrappers
    while (i < words.length) {
        const b = base(words[i]);
        if (b === 'rtk') {
            i++;
            if (words[i] === 'proxy')
                i++;
            continue;
        }
        if (['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{', 'exec'].includes(b)) {
            i++;
            continue;
        }
        if (b === 'command' || b === 'builtin' || b === 'nohup' || b === 'nice') {
            i++;
            continue;
        }
        if (b === 'env') {
            i++;
            while (i < words.length) {
                const arg = words[i];
                if (arg === '-C' || arg === '--chdir' || arg.startsWith('--chdir=')) {
                    const dir = arg.startsWith('--chdir=') ? arg.slice(8) : words[++i];
                    onDirectory?.(dir);
                }
                else if (arg === '-u' || arg === '--unset')
                    i++;
                else if (!arg.startsWith('-') && !arg.includes('='))
                    break;
                i++;
            }
            continue;
        }
        if (b === 'timeout') {
            i++;
            while (i < words.length && (words[i].startsWith('-') || /^\d+[smhd]?$/.test(words[i])))
                i++;
            continue;
        }
        if (b === 'sudo') {
            i++;
            while (i < words.length && words[i].startsWith('-'))
                i++;
            continue;
        }
        break;
    }
    return i;
}
/** D may execute normal shell writes. Inspect only actual Git hook overrides. */
export function shellSkipsGitHooks(command, depth = 0, disabled = false) {
    if (depth > 8)
        return false;
    const vars = new Map();
    const program = parseShellProgram(command);
    for (const step of program.steps) {
        if (step.substitutions.some(sub => shellSkipsGitHooks(sub, depth + 1, disabled)))
            return true;
        const words = step.argv.map(word => expandWord(word, vars).value);
        for (const assignment of step.assignments) {
            if (!words.length)
                vars.set(assignment.name, expandWord(assignment, vars).value);
        }
        if (!words.length || words[0] === 'export') {
            if (words[0] === 'export') {
                for (const word of words.slice(1)) {
                    if (word.startsWith('HUSKY='))
                        vars.set('HUSKY', word.slice(6));
                }
            }
            continue;
        }
        const offset = commandStart(words);
        const argv = words.slice(offset);
        const head = baseName(argv[0] ?? '');
        const skip = disabled || vars.get('HUSKY') === '0' || words.slice(0, offset).includes('HUSKY=0')
            || step.assignments.some(a => a.name === 'HUSKY' && a.value === '0');
        if ((head === 'git' || head === 'git.exe') && skipsGitHooks(argv, skip))
            return true;
        if (['bash', 'sh', 'zsh', 'dash'].includes(head)) {
            const flag = argv.findIndex(arg => /^-[a-z]*c[a-z]*$/.test(arg));
            if (flag > 0 && argv[flag + 1] && shellSkipsGitHooks(argv[flag + 1], depth + 1, skip))
                return true;
        }
    }
    return false;
}
function checkWords(rawWords, ctx, heredocs) {
    const words = rawWords.map((w) => w.value);
    const i = commandStart(words, dir => {
        ctx = { ...ctx, cwd: dir && !/[$~]/.test(dir) ? resolvePath(ctx.cwd, dir) : '' };
    });
    const argv = words.slice(i);
    if (!argv.length)
        return null;
    const head = baseName(argv[0]);
    const rawHead = rawWords[i];
    if (rawHead.dynamic && (head.includes('$') || head.includes('`')))
        return deny('opaque', 'dynamic command head');
    if (head === 'eval') {
        const rest = argv.slice(1).join(' ');
        return rest ? checkProgram(rest, { ...ctx, depth: ctx.depth + 1 }) : null;
    }
    if (head === 'bash' || head === 'sh' || head === 'zsh' || head === 'dash') {
        const cIndex = argv.findIndex((a) => a === '-c' || a === '-lc' || a === '-ec' || /^-[a-z]*c[a-z]*$/.test(a));
        if (cIndex >= 0 && argv[cIndex + 1]) {
            if (ctx.policy.interpreterInlineIsWrite)
                return deny('write', 'interpreter inline invocation');
            return checkProgram(argv[cIndex + 1], { ...ctx, depth: ctx.depth + 1 });
        }
        if (heredocs.length)
            return checkProgram(heredocs[0], { ...ctx, depth: ctx.depth + 1 });
        return null;
    }
    if (head === 'perl' && argv.some((a) => /^-[A-Za-z]*i[A-Za-z]*$/.test(a)))
        return checkInPlaceEditor(head, argv, ctx);
    if (head === 'node' || head === 'python' || head === 'python3' || head === 'perl' || head === 'ruby' || head === 'php') {
        const codeIndex = argv.findIndex((a) => a === '-e' || a === '-c' || a === '-pe' || a === '-ne' || a === '--eval' || (head === 'node' && (a === '-p' || a === '--print')));
        const code = codeIndex >= 0 ? argv[codeIndex + 1] ?? '' : (heredocs[0] ?? '');
        if (code) {
            const effect = checkInlineCode(code, ctx, { slashComments: head === 'node' || head === 'php' });
            if (effect)
                return effect;
            if (ctx.policy.interpreterInlineIsWrite)
                return deny('write', 'interpreter inline invocation');
            return null;
        }
    }
    if (head === 'git' || /\/git$/.test(argv[0])) {
        if (ctx.policy.git === 'all')
            return null;
        return checkGit(argv, ctx, rawWords.slice(i).map((w) => w.dynamic));
    }
    if (head === 'xargs') {
        let j = 1;
        while (j < argv.length && argv[j].startsWith('-'))
            j += /^-(?:n|P|I|L|s|d)$/.test(argv[j]) ? 2 : 1;
        return j < argv.length ? checkWords([{ value: argv[j], dynamic: false }, ...argv.slice(j + 1).map((value) => ({ value, dynamic: false }))], ctx, []) : null;
    }
    if (head === 'find') {
        if (argv.includes('-delete') || argv.some(arg => /^-f(?:print0?|printf|ls)$/.test(arg)))
            return deny('write-unknown', 'find mutation');
        for (let j = 0; j < argv.length; j++)
            if (argv[j] === '-exec' || argv[j] === '-execdir') {
                const sub = argv.slice(j + 1).filter((a) => a !== ';' && a !== '+');
                if (sub.length)
                    return checkWords(sub.map((value) => ({ value, dynamic: false })), ctx, []);
            }
        return null;
    }
    if (PACKAGE_MUTATION.test(head) && argv.slice(1).some((a) => PACKAGE_MUTATION_SUBCOMMANDS.has(a))) {
        return deny('write-unknown', 'package manager mutation');
    }
    if (WRITE_VERBS.has(head))
        return checkWriteVerb(head, argv, ctx);
    if (head === 'sed' || head === 'perl' || head === 'awk')
        return checkInPlaceEditor(head, argv, ctx);
    return null;
}
/** Mask string literals without letting comments, apostrophes or unterminated quotes swallow code. */
function maskInlineLiterals(code, literals, opts = {}) {
    const slashComments = opts.slashComments ?? true;
    let out = '';
    let i = 0;
    while (i < code.length) {
        const ch = code[i];
        const prev = i > 0 ? code[i - 1] : '\n';
        if ((ch === '#' && (i === 0 || /\s/.test(prev) || prev === ';')) || (slashComments && ch === '/' && code[i + 1] === '/' && (i === 0 || /[\s;({]/.test(prev)))) {
            while (i < code.length && code[i] !== '\n')
                i++;
            continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
            const start = i;
            if (ch !== '`' && code[i + 1] === ch && code[i + 2] === ch) {
                let k = i + 3;
                let content = '';
                let closed = false;
                while (k < code.length) {
                    if (code[k] === '\\' && k + 1 < code.length) {
                        content += code[k] + code[k + 1];
                        k += 2;
                        continue;
                    }
                    if (code[k] === ch && code[k + 1] === ch && code[k + 2] === ch) {
                        closed = true;
                        k += 3;
                        break;
                    }
                    content += code[k];
                    k++;
                }
                if (closed) {
                    const key = '@' + start;
                    literals.set(key, content);
                    out += key;
                    i = k;
                    continue;
                }
                out += code.slice(start, k);
                i = k;
                continue;
            }
            let k = i + 1;
            let content = '';
            let closed = false;
            while (k < code.length) {
                const c = code[k];
                if (c === '\n' && ch !== '`')
                    break;
                if (c === '\\' && k + 1 < code.length) {
                    content += code[k] + code[k + 1];
                    k += 2;
                    continue;
                }
                if (c === ch) {
                    closed = true;
                    k++;
                    break;
                }
                content += c;
                k++;
            }
            if (closed) {
                const key = '@' + start;
                literals.set(key, content);
                out += key;
                i = k;
                continue;
            }
            out += code.slice(start, k);
            i = k;
            continue;
        }
        out += ch;
        i++;
    }
    return out;
}
/** Keep string contents out of API matching. Restore only literal arguments to executable calls. */
function checkInlineCode(code, ctx, opts = {}) {
    const literals = new Map();
    const masked = maskInlineLiterals(code, literals, opts);
    const nested = { ...ctx, vars: new Map(ctx.vars), depth: ctx.depth + 1 };
    for (const call of masked.matchAll(/\btools\.(\w+)\s*\(\s*([^)]*)/g)) {
        const name = call[1];
        if (!DIRECT_WRITE_TOOLS.has(name) && name !== 'bash')
            continue;
        const args = call[2];
        const field = (key) => literals.get(args.match(new RegExp('\\b' + key + '\\s*:\\s*(@\\d+)\\s*(?=[,}])'))?.[1] ?? '');
        if (name === 'bash') {
            const command = field('command');
            const dir = field('workdir');
            if (!command || (!dir && /\bworkdir\b/.test(args)))
                return deny('opaque', 'unknown nested command');
            const verdict = checkProgram(command, { ...nested, cwd: dir ? resolvePath(ctx.cwd, dir) : ctx.cwd });
            if (!verdict.ok)
                return verdict;
        }
        else {
            const target = field('file_path');
            if (!target || (name !== 'write' && name !== 'edit'))
                return deny('write-unknown', 'unknown nested target');
            const verdict = checkWriteTarget(target, ctx.policy, ctx.cwd);
            if (verdict)
                return verdict;
        }
    }
    for (const call of masked.matchAll(/\b(execSync|exec|system|popen|execFileSync|execFile|spawnSync|spawn|run|call|check_call|check_output|Popen)\s*\(\s*(\[?)([^\])]*)(?:\]|\))/g)) {
        const argv = call[3].replace('[', '').split(',').map(token => literals.get(token.trim()));
        const first = argv[0];
        if (!first) {
            if (/^(execSync|execFileSync|execFile|spawnSync|spawn|system|popen|check_output|check_call|Popen)$/.test(call[1])) {
                // A constant concatenated executable in an otherwise literal argv is still classifiable.
                const name = call[3].split(',')[0].trim();
                const assignment = masked.matchAll(/\b([a-zA-Z_]\w*)\s*=\s*(@\d+(?:\s*\+\s*@\d+)*)\s*;/g);
                const matches = [...assignment].filter(m => m[1] === name);
                if (matches.length !== 1)
                    return deny('opaque', 'unknown inline executable');
                argv[0] = matches[0][2].split(/\s*\+\s*/).map(key => literals.get(key)).join('');
            }
            else
                continue;
        }
        const executable = argv[0];
        if (!call[2] && (/^(execSync|exec|system|popen)$/.test(call[1]) || /\bshell\s*=\s*True/.test(call[3]))) {
            const verdict = checkProgram(executable, nested);
            if (!verdict.ok)
                return verdict;
        }
        else if (baseName(executable) === 'git') {
            if (argv.includes(undefined))
                return deny('git', 'unknown inline git argument');
            const verdict = checkGit(argv, ctx);
            if (verdict)
                return verdict;
        }
        else if (['sh', 'bash', 'zsh', 'dash'].includes(baseName(executable)) || WRITE_VERBS.has(baseName(executable))) {
            const verdict = checkWords(argv.map(value => ({ value: value ?? '$unknown', dynamic: value === undefined })), nested, []);
            if (verdict && !verdict.ok)
                return verdict;
        }
    }
    // Only simple literal assignments can establish a path. A later reassignment invalidates it.
    const paths = new Map(literals);
    for (const m of masked.matchAll(/\b([a-zA-Z_]\w*)\s*=(?!=)\s*([^;\n]+)/g)) {
        const literal = literals.get(m[2].trim());
        if (literal && !paths.has(m[1]))
            paths.set(m[1], literal);
        else
            paths.set(m[1], '');
    }
    for (const m of masked.matchAll(/\b([\w.]+)\s*\((?=\s*([^,()\n]*)(?:,\s*(?:mode\s*=\s*)?([^,()\n]*))?)/g)) {
        const api = m[1].split('.').at(-1);
        if (m[1].startsWith('tools.'))
            continue;
        if (api === 'open' || api === 'openSync') {
            if (!m[3])
                continue;
            const mode = literals.get(m[3].trim());
            if (mode && /^r[bt]?$/.test(mode))
                continue;
        }
        else if (!CODE_WRITE_RE.test('.' + m[1] + '(') && !/^(?:copyFile|copyFileSync|rename|cp|rmdir|rmdirSync|truncate|truncateSync|chmod|chmodSync|touch)$/.test(api))
            continue;
        if (!/^(?:open|openSync|writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|unlinkSync|unlink|rmSync|rm|mkdirSync|mkdir|rmdir|rmdirSync|truncate|truncateSync|chmod|chmodSync|remove)$/.test(api)) {
            return deny('write-unknown', 'inline write target unknown');
        }
        const target = paths.get(m[2].trim());
        if (!target || target.includes('\\'))
            return deny('write-unknown', 'inline write target unknown');
        const verdict = checkWriteTarget(target, ctx.policy, ctx.cwd);
        if (verdict)
            return verdict;
    }
    return null;
}
function checkGit(argv, ctx, dynamicFlags = []) {
    const { policy } = ctx;
    const verdict = classifyGitInvocation(argv, {
        allowWorktreeAdd: policy.allowWorktreeAdd || policy.planWorktreeAdd,
        reviewOnly: policy.reviewOnly,
    });
    if (verdict.writeOutput)
        return deny('git-output', 'git output option');
    if (verdict.cls !== 'read')
        return deny('git', 'git ' + (verdict.verb ?? '?') + ' is not read-only');
    if (verdict.verb === 'worktree' && parseGitInvocation(argv).args[0] === 'add') {
        if (dynamicFlags.some(Boolean) || !(policy.planWorktreeAdd || worktreeAddAllowed(argv, ctx))) {
            return deny('write', 'worktree add outside workspace');
        }
    }
    return null;
}
function checkWriteVerb(head, argv, ctx) {
    const targets = [];
    if (head === 'dd') {
        for (const a of argv.slice(1))
            if (a.startsWith('of='))
                targets.push(a.slice(3));
    }
    else if (head === 'make' || head === 'cmake') {
        return deny('write-unknown', 'build output unknown');
    }
    else {
        let options = true;
        for (let i = 1; i < argv.length; i++) {
            const a = argv[i];
            if (options && a === '--') {
                options = false;
                continue;
            }
            if (options && a.startsWith('-')) {
                if ((head === 'truncate' && a === '-s') || (head === 'mkdir' && a === '-m') || (head === 'touch' && a === '-t'))
                    i++;
                if (a.startsWith('--target-directory='))
                    targets.push(a.slice(a.indexOf('=') + 1));
                if (a.startsWith('-t') && a.length > 2 && ['cp', 'mv', 'ln', 'install'].includes(head))
                    targets.push(a.slice(2));
                continue;
            }
            targets.push(a);
        }
    }
    if (!targets.length)
        return deny('write-unknown', 'write target unknown');
    for (const t of targets) {
        const v = checkWriteTarget(t, ctx.policy, ctx.cwd);
        if (v)
            return v;
    }
    return null;
}
function checkInPlaceEditor(head, argv, ctx) {
    if (!argv.slice(1).some(a => /^--in-place(?:=|$)/.test(a) || /^-[a-zA-Z]*i/.test(a)))
        return null;
    const operands = argv.slice(1).filter(a => !a.startsWith('-'));
    if (head === 'awk' && operands[0] === 'inplace')
        operands.shift();
    if (head === 'sed' && operands[0] === '')
        operands.shift();
    const targets = operands.slice(1);
    if (!targets.length)
        return deny('write-unknown', 'in-place target unknown');
    for (const target of targets) {
        const verdict = checkWriteTarget(target, ctx.policy, ctx.cwd);
        if (verdict)
            return verdict;
    }
    return null;
}
export function evaluateShellCommand(command, policy) {
    return checkProgram(command, { policy, cwd: policy.cwd, vars: new Map(), depth: 0 });
}
export function evaluateInlineScript(code, policy, opts = {}) {
    return checkInlineCode(code, { policy, cwd: policy.cwd, vars: new Map(), depth: 0 }, opts) ?? ALLOW;
}
