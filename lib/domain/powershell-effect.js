/**
 * Effect evaluation for PowerShell (`pwsh`) commands.
 *
 * The POSIX shell reader cannot classify PowerShell cmdlets (`Set-Content`), call-operator
 * invocations (`& python -c …`) or here-strings (`@'…'@ | python -`). This module reads the
 * command structurally enough to answer the same question as `evaluateShellCommand`:
 * does this command mutate a protected path or run a mutating git operation?
 *
 * Unknown mutating cmdlets fail closed; read-only cmdlets (`Get-*`, `Select-*`, `Test-Path`,
 * `Write-Host`, `Set-Location`) stay allowed so read-only investigation keeps working.
 */
import { CODE_FILE_RE } from './write-markers.js';
import { classifyGitInvocation } from './git-spec.js';
import { evaluateInlineScript } from './command-effect.js';
const ALLOW = { ok: true };
const deny = (kind, detail) => ({ ok: false, kind, detail });
/** Cmdlets that write to the filesystem. Targets come from -Path/-LiteralPath/-Destination. */
const WRITE_CMDLETS = new Set([
    'set-content', 'add-content', 'out-file', 'clear-content', 'new-item', 'remove-item',
    'move-item', 'copy-item', 'rename-item', 'set-item', 'set-itemproperty', 'new-itemproperty',
    'remove-itemproperty', 'clear-item', 'expand-archive', 'compress-archive', 'export-csv',
    'export-clixml', 'set-acl', 'new-symboliclink', 'new-hardlink', 'new-junction',
]);
/** Cmdlets whose name prefix implies mutation even when not enumerated above. */
const MUTATING_CMDLET_RE = /^(?:set|new|remove|add|clear|rename|move|copy|out|export|import|start|stop|restart|install|uninstall|update|register|unregister|enable|disable|restore|save|write)-/i;
const READ_ONLY_CMDLETS = new Set([
    'get-content', 'get-childitem', 'get-item', 'get-itemproperty', 'get-location', 'get-command',
    'get-process', 'get-service', 'get-variable', 'get-help', 'get-member', 'get-date', 'get-filehash',
    'select-string', 'select-object', 'where-object', 'foreach-object', 'sort-object', 'format-table',
    'format-list', 'measure-object', 'convertto-json', 'convertfrom-json', 'test-path', 'write-host',
    'write-output', 'write-verbose', 'write-warning', 'write-error', 'set-location', 'push-location',
    'pop-location', 'join-path', 'split-path', 'resolve-path', 'out-string', 'out-null', 'echo', 'dir', 'ls', 'cat', 'type',
]);
/** PowerShell aliases for mutating cmdlets; targets are positional. */
const WRITE_ALIASES = new Set(['mkdir', 'md', 'rm', 'del', 'erase', 'rd', 'rmdir', 'mv', 'move', 'cp', 'copy', 'ren', 'rename', 'ni', 'sc', 'ac', 'clc', 'tee']);
const INTERPRETERS = new Set(['python', 'python3', 'python.exe', 'py', 'node', 'node.exe', 'php', 'php.exe', 'ruby', 'perl', 'perl.exe']);
const GOFMT = new Set(['gofmt', 'gofmt.exe']);
const GIT = new Set(['git', 'git.exe']);
function baseName(value) {
    const normalized = value.replace(/\\/g, '/');
    const name = normalized.slice(normalized.lastIndexOf('/') + 1);
    return name.toLowerCase();
}
function normalizePath(value) {
    let path = value.replace(/\\/g, '/');
    const drive = /^[A-Za-z]:/.exec(path);
    const prefix = drive ? path.slice(0, 2) : '';
    if (drive)
        path = path.slice(2);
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
    return prefix + (absolute ? '/' : '') + out.join('/');
}
function resolvePath(cwd, target) {
    const normalizedTarget = normalizePath(target);
    if (/^[A-Za-z]:\//.test(normalizedTarget) || normalizedTarget.startsWith('/'))
        return normalizedTarget;
    return normalizePath(cwd.replace(/\\/g, '/').replace(/\/+$/, '') + '/' + normalizedTarget);
}
function isInsideRoot(path, root) {
    const normalizedPath = normalizePath(path);
    const normalizedRoot = normalizePath(root).replace(/\/+$/, '');
    if (!normalizedRoot || normalizedRoot === '/')
        return true;
    const left = normalizedPath.toLowerCase();
    const right = normalizedRoot.toLowerCase();
    return left === right || left.startsWith(right + '/');
}
function checkTarget(target, policy, cwd) {
    if (!target.trim() || /[$`]|^~|^[A-Za-z]:\\?\$/.test(target))
        return deny('write-unknown', 'unresolved PowerShell write target');
    const resolved = resolvePath(cwd, target);
    if (policy.canWriteTarget)
        return policy.canWriteTarget(resolved, cwd) ? null : deny('write', target);
    const roots = [policy.repoRoot, ...(policy.repoRoots ?? [])].filter(Boolean);
    const protectedPath = !roots.length || roots.some(root => isInsideRoot(resolved, root));
    if (policy.writeScope === 'strict' || protectedPath || CODE_FILE_RE.test(resolved))
        return deny('write', target);
    return null;
}
function tokenize(statement) {
    const words = [];
    let i = 0;
    while (i < statement.length) {
        const ch = statement[i];
        if (/\s/.test(ch)) {
            i++;
            continue;
        }
        let buf = '';
        let dynamic = false;
        let quote = null;
        while (i < statement.length) {
            const c = statement[i];
            if (quote === "'") {
                if (c === "'") {
                    quote = null;
                    i++;
                    continue;
                }
                buf += c;
                i++;
                continue;
            }
            if (quote === '"') {
                if (c === '"') {
                    quote = null;
                    i++;
                    continue;
                }
                if (c === '`' && i + 1 < statement.length) {
                    buf += statement[i + 1];
                    i += 2;
                    continue;
                }
                if (c === '$')
                    dynamic = true;
                buf += c;
                i++;
                continue;
            }
            if (c === "'" || c === '"') {
                quote = c;
                i++;
                continue;
            }
            if (c === '`' && i + 1 < statement.length) {
                buf += statement[i + 1];
                i += 2;
                continue;
            }
            if (/\s/.test(c))
                break;
            if (c === '$')
                dynamic = true;
            buf += c;
            i++;
        }
        const here = /^__HERESTRING_(\d+)__$/.exec(buf);
        words.push(here ? { value: buf, dynamic: false, hereString: here[1] } : { value: buf, dynamic });
    }
    return words;
}
/** Replace here-strings with placeholders and return bodies; keeps pipeline boundaries visible. */
function extractHereStrings(command) {
    const bodies = [];
    let text = command;
    const pattern = /@(['"])\r?\n([\s\S]*?)\r?\n\1@/g;
    text = text.replace(pattern, (_match, _quote, body) => {
        bodies.push(body);
        return `__HERESTRING_${bodies.length - 1}__`;
    });
    return { text, bodies };
}
function splitStatements(command) {
    const statements = [];
    let current = '';
    let quote = null;
    for (let i = 0; i < command.length; i++) {
        const ch = command[i];
        if (quote) {
            current += ch;
            if (ch === quote)
                quote = null;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            current += ch;
            continue;
        }
        if (ch === ';' || ch === '\n' || ch === '|') {
            if (ch === '|' && command[i + 1] === '|') {
                i++;
            }
            statements.push(current);
            current = '';
            continue;
        }
        current += ch;
    }
    statements.push(current);
    return statements.map(s => s.trim()).filter(Boolean);
}
function optionValues(words, names) {
    const values = [];
    for (let i = 1; i < words.length; i++) {
        const word = words[i];
        const lower = word.value.toLowerCase();
        if (names.includes(lower)) {
            if (words[i + 1])
                values.push(words[i + 1]);
            i++;
            continue;
        }
        const eq = lower.indexOf('=');
        if (eq > 0 && names.includes(lower.slice(0, eq))) {
            values.push({ value: word.value.slice(eq + 1), dynamic: word.dynamic });
        }
    }
    return values;
}
/** Positional arguments, skipping option names and the values of options that take one. */
function positionalValues(words, valueOptions, flagOptions = []) {
    const values = [];
    for (let i = 1; i < words.length; i++) {
        const word = words[i];
        const lower = word.value.toLowerCase();
        if (valueOptions.includes(lower)) {
            i++;
            continue;
        }
        if (flagOptions.includes(lower) || lower.startsWith('-'))
            continue;
        values.push(word);
    }
    return values;
}
function checkRedirections(statement, policy, cwd) {
    // Scan with quote state: `>` inside literals is data, a real redirect may target a quoted path.
    let quote = null;
    for (let i = 0; i < statement.length; i++) {
        const ch = statement[i];
        if (quote) {
            if (ch === quote)
                quote = null;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            continue;
        }
        if (ch !== '>')
            continue;
        // `>>`, `2>`, `*>`, `2>&1`
        if (statement[i + 1] === '>')
            i++;
        let j = i + 1;
        while (j < statement.length && /\s/.test(statement[j]))
            j++;
        if (j >= statement.length)
            continue;
        let target = '';
        const next = statement[j];
        if (next === "'" || next === '"') {
            const end = statement.indexOf(next, j + 1);
            if (end < 0)
                return deny('write-unknown', 'unterminated PowerShell redirect target');
            target = statement.slice(j + 1, end);
            i = end;
        }
        else {
            while (j < statement.length && !/[\s;|]/.test(statement[j])) {
                target += statement[j];
                j++;
            }
            i = j - 1;
        }
        if (!target || target.startsWith('&') || target.toLowerCase() === '$null')
            continue;
        const verdict = checkTarget(target, policy, cwd);
        if (verdict)
            return verdict;
    }
    return null;
}
function checkInline(interpreter, words, hereString, policy, cwd) {
    const lower = words.map(w => w.value.toLowerCase());
    const codeIndex = lower.findIndex((value, index) => index > 0 && ['-c', '-e', '--eval', '-p', '--print', '-pe', '-ne'].includes(value));
    let code = codeIndex >= 0 ? words[codeIndex + 1]?.value : undefined;
    if (!code && hereString !== undefined)
        code = hereString;
    if (!code && words.some(w => w.value === '-'))
        code = hereString;
    if (!code)
        return null;
    const verdict = evaluateInlineScript(code, { ...policy, cwd });
    return verdict.ok ? null : verdict;
}
function checkPowerShellStatement(words, policy, cwd, hereString) {
    // Call operator: `& 'C:\tools\python.exe' -c …`
    let index = 0;
    if (words[index]?.value === '&')
        index++;
    const argv = words.slice(index);
    if (!argv.length)
        return { verdict: null };
    const headRaw = argv[0];
    const head = baseName(headRaw.value);
    const lowerHead = headRaw.value.toLowerCase();
    if (['set-location', 'cd', 'chdir', 'push-location', 'sl'].includes(lowerHead)) {
        const target = argv[1];
        if (!target || target.dynamic || /^[-~]/.test(target.value))
            return { verdict: null, cwd: '' };
        return { verdict: null, cwd: resolvePath(cwd, target.value) };
    }
    if (READ_ONLY_CMDLETS.has(lowerHead))
        return { verdict: null };
    if (lowerHead === 'invoke-expression' || lowerHead === 'iex')
        return { verdict: deny('opaque', 'PowerShell Invoke-Expression cannot be classified') };
    if (WRITE_CMDLETS.has(lowerHead)) {
        const targets = optionValues(argv, ['-path', '-literalpath', '-destination', '-filepath', '-outfile', '-file']);
        if (!targets.length) {
            // Positional form: `Remove-Item -Recurse -Force a.ts` / `Set-Content a.ts -Value x`.
            const valueFlags = ['-value', '-encoding', '-filter', '-include', '-exclude', '-erroraction', '-stream', '-delimiter', '-width'];
            const positional = positionalValues(argv, valueFlags);
            const knownFlag = ['-force', '-recurse', '-confirm', '-whatif', '-passthru', '-append', '-nonewline'];
            if (positional.length)
                targets.push(...positional.filter(w => !knownFlag.includes(w.value.toLowerCase())));
        }
        if (!targets.length)
            return { verdict: deny('write-unknown', `PowerShell ${headRaw.value} target unknown`) };
        for (const target of targets) {
            if (target.dynamic)
                return { verdict: deny('write-unknown', 'PowerShell write target unknown') };
            const verdict = checkTarget(target.value, policy, cwd);
            if (verdict)
                return { verdict };
        }
        return { verdict: null };
    }
    if (WRITE_ALIASES.has(lowerHead)) {
        const targets = positionalValues(argv, ['-value', '-encoding', '-erroraction']);
        if (!targets.length)
            return { verdict: deny('write-unknown', `PowerShell ${headRaw.value} target unknown`) };
        for (const target of targets) {
            if (target.dynamic)
                return { verdict: deny('write-unknown', 'PowerShell write target unknown') };
            const verdict = checkTarget(target.value, policy, cwd);
            if (verdict)
                return { verdict };
        }
        return { verdict: null };
    }
    if (lowerHead === 'invoke-webrequest' || lowerHead === 'iwr' || lowerHead === 'invoke-restmethod') {
        const targets = optionValues(argv, ['-outfile']);
        for (const target of targets) {
            if (target.dynamic)
                return { verdict: deny('write-unknown', 'PowerShell download target unknown') };
            const verdict = checkTarget(target.value, policy, cwd);
            if (verdict)
                return { verdict };
        }
        return { verdict: null };
    }
    if (MUTATING_CMDLET_RE.test(lowerHead))
        return { verdict: deny('write-unknown', `PowerShell cmdlet ${headRaw.value} cannot be classified`) };
    if (GIT.has(head)) {
        if (policy.git === 'all')
            return { verdict: null };
        const gitArgv = argv.map(w => w.value);
        const verdict = classifyGitInvocation(gitArgv, { allowWorktreeAdd: policy.allowWorktreeAdd || policy.planWorktreeAdd, reviewOnly: policy.reviewOnly });
        if (verdict.writeOutput)
            return { verdict: deny('git-output', 'git output option') };
        if (verdict.cls !== 'read')
            return { verdict: deny('git', 'git ' + (verdict.verb ?? '?') + ' is not read-only') };
        if (verdict.verb === 'worktree' && gitArgv.includes('add')) {
            const rest = gitArgv.slice(3);
            const valueOpts = ['-b', '-B', '--reason'];
            const flagOpts = ['-f', '--force', '--detach', '--checkout', '--no-checkout', '--lock', '--quiet', '--orphan', '--guess-remote', '--no-guess-remote', '--track', '--no-track', '--verbose'];
            const positions = [];
            for (let i = 0; i < rest.length; i++) {
                const token = rest[i];
                if (token.startsWith('-') && token !== '-') {
                    if (valueOpts.includes(token)) {
                        i++;
                        continue;
                    }
                    if (flagOpts.includes(token) || token.startsWith('--reason='))
                        continue;
                    positions.length = 0;
                    break;
                }
                positions.push(token);
            }
            const allowed = policy.planWorktreeAdd || (policy.allowWorktreeAdd && positions.length > 0 && positions.every((value) => isInsideRoot(resolvePath(cwd, value), policy.repoRoot)));
            if (!allowed)
                return { verdict: deny('write', 'worktree add outside workspace') };
        }
        return { verdict: null };
    }
    if (GOFMT.has(head)) {
        if (argv.some(w => w.value === '-w'))
            return { verdict: deny('write', 'gofmt -w rewrites files') };
        return { verdict: null };
    }
    if (INTERPRETERS.has(head))
        return { verdict: checkInline(head, argv, hereString, policy, cwd) };
    if (head === 'go' || head === 'go.exe') {
        const sub = argv[1]?.value.toLowerCase();
        if (sub === 'fmt')
            return { verdict: deny('write', 'go fmt rewrites files') };
        return { verdict: null };
    }
    if (head === 'cmd' || head === 'cmd.exe') {
        const commandIndex = argv.findIndex(w => w.value.toLowerCase() === '/c' || w.value.toLowerCase() === '/k');
        if (commandIndex >= 0 && argv[commandIndex + 1]) {
            return { verdict: evaluatePowerShellCommand(argv.slice(commandIndex + 1).map(w => w.value).join(' '), { ...policy, cwd }) };
        }
        return { verdict: null };
    }
    if (head === 'pwsh' || head === 'pwsh.exe' || head === 'powershell' || head === 'powershell.exe') {
        const commandIndex = argv.findIndex(w => w.value.toLowerCase() === '-command' || w.value.toLowerCase() === '-c');
        if (commandIndex >= 0 && argv[commandIndex + 1]) {
            return { verdict: evaluatePowerShellCommand(argv.slice(commandIndex + 1).map(w => w.value).join(' '), { ...policy, cwd }) };
        }
        return { verdict: deny('opaque', 'PowerShell child process cannot be classified') };
    }
    return { verdict: null };
}
export function evaluatePowerShellCommand(command, policy) {
    const { text, bodies } = extractHereStrings(command);
    // .NET static write APIs and dynamic type construction bypass cmdlet names: fail closed.
    if (/\[\s*(?:System\.)?(?:IO\.)?(?:File|Directory|StreamWriter|StreamReader|FileStream)\s*\]\s*::|::\s*(?:WriteAll\w*|AppendAll\w*|Delete|Move|Copy|Create|Open\w*)\s*\(/i.test(text)
        || /\b(?:New-Object|new-object)\b[^\n]*(?:System\.IO|StreamWriter|FileStream)/i.test(text)
        || /\bAdd-Type\b/i.test(text)) {
        return deny('write-unknown', 'PowerShell .NET file API cannot be classified');
    }
    const statements = splitStatements(text);
    let cwd = policy.cwd;
    let previousHereString;
    for (const statement of statements) {
        const words = tokenize(statement);
        if (!words.length)
            continue;
        const redirect = checkRedirections(statement, policy, cwd);
        if (redirect)
            return redirect;
        // Script blocks (`& { … }`, `ForEach-Object { … }`) run inner statements: evaluate them.
        for (const inner of extractScriptBlocks(statement)) {
            const nested = evaluatePowerShellCommand(inner, { ...policy, cwd });
            if (!nested.ok)
                return nested;
        }
        if (words.length === 1 && words[0].hereString !== undefined) {
            previousHereString = bodies[Number(words[0].hereString)] ?? '';
            continue;
        }
        const result = checkPowerShellStatement(words, policy, cwd, previousHereString);
        previousHereString = undefined;
        if (result.verdict && !result.verdict.ok)
            return result.verdict;
        if (result.cwd !== undefined)
            cwd = result.cwd;
    }
    return ALLOW;
}
/** Balanced `{ … }` bodies outside quotes. */
function extractScriptBlocks(statement) {
    const blocks = [];
    let quote = null;
    let depth = 0;
    let start = -1;
    for (let i = 0; i < statement.length; i++) {
        const ch = statement[i];
        if (quote) {
            if (ch === quote)
                quote = null;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            continue;
        }
        if (ch === '{') {
            if (depth === 0)
                start = i + 1;
            depth++;
            continue;
        }
        if (ch === '}' && depth > 0) {
            depth--;
            if (depth === 0 && start >= 0) {
                blocks.push(statement.slice(start, i));
                start = -1;
            }
        }
    }
    return blocks;
}
