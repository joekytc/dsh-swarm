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
function stripHeredocs(command) {
    const lines = command.split('\n');
    const bodies = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const marked = /<<-?\s*(?:'([^']*)'|"([^"]*)"|([^\s;|&<>]+))/.exec(line);
        if (!marked)
            continue;
        const delimiter = marked[1] ?? marked[2] ?? marked[3] ?? '';
        if (!delimiter)
            continue;
        let body = '';
        let j = i + 1;
        for (; j < lines.length; j++) {
            if (lines[j].trim() === delimiter)
                break;
            body += lines[j] + '\n';
        }
        if (j < lines.length) {
            bodies.push(body);
            lines[i] = line.replace(marked[0], '<<' + (bodies.length - 1));
            for (let k = i + 1; k <= j; k++)
                lines[k] = '';
            i = j;
        }
    }
    return { text: lines.join('\n'), bodies };
}
function scanTokens(command, substitutions) {
    const tokens = [];
    const recordSub = (value) => {
        substitutions.push(value);
        tokens.push({ kind: 'sub', value });
    };
    let i = 0;
    let word = null;
    const ensure = () => (word ??= { value: '', dynamic: false });
    const flush = () => { if (word) {
        tokens.push({ kind: 'word', value: word.value, dynamic: word.dynamic });
        word = null;
    } };
    const readDollarParen = () => {
        // command[i] === '$' and command[i+1] === '('
        let depth = 1;
        let k = i + 2;
        let inner = '';
        while (k < command.length && depth > 0) {
            const ch = command[k];
            if (ch === '(')
                depth++;
            if (ch === ')') {
                depth--;
                if (depth === 0)
                    break;
            }
            inner += ch;
            k++;
        }
        i = depth === 0 ? k + 1 : command.length;
        return inner;
    };
    const readBacktick = () => {
        let k = i + 1;
        let inner = '';
        while (k < command.length && command[k] !== '`') {
            inner += command[k];
            k++;
        }
        i = k < command.length ? k + 1 : command.length;
        return inner;
    };
    while (i < command.length) {
        const c = command[i];
        if (c === '\\' && command[i + 1] === '\n') {
            i += 2;
            continue;
        }
        if (c === ' ' || c === '\t' || c === '\r') {
            flush();
            i++;
            continue;
        }
        if (c === '\n' || c === ';') {
            flush();
            tokens.push({ kind: 'op', value: ';' });
            i++;
            continue;
        }
        if (c === '|') {
            flush();
            if (command[i + 1] === '|') {
                tokens.push({ kind: 'op', value: '||' });
                i += 2;
            }
            else {
                tokens.push({ kind: 'op', value: '|' });
                i++;
            }
            continue;
        }
        if (c === '&') {
            flush();
            if (command[i + 1] === '&') {
                tokens.push({ kind: 'op', value: '&&' });
                i += 2;
                continue;
            }
            if (command[i + 1] === '>') {
                tokens.push({ kind: 'redir', op: '&>', fd: null });
                i += 2;
                continue;
            }
            tokens.push({ kind: 'op', value: '&' });
            i++;
            continue;
        }
        if ((c === '<' || c === '>') && command[i + 1] === '(') {
            const inner = readDollarParen();
            recordSub(inner);
            const w = ensure();
            w.dynamic = true;
            w.value += c + '(' + inner + ')';
            continue;
        }
        if (c === '>' || c === '<') {
            let fd = null;
            const numericWord = word;
            if (numericWord && /^\d+$/.test(numericWord.value) && !numericWord.dynamic) {
                fd = Number(numericWord.value);
                word = null;
            }
            else
                flush();
            let op;
            if (c === '>') {
                if (command[i + 1] === '>') {
                    op = '>>';
                    i += 2;
                }
                else if (command[i + 1] === '|') {
                    op = '>|';
                    i += 2;
                }
                else if (command[i + 1] === '&') {
                    op = '>&';
                    i += 2;
                }
                else {
                    op = '>';
                    i++;
                }
            }
            else {
                if (command[i + 1] === '<' && command[i + 2] === '<') {
                    op = '<<<';
                    i += 3;
                }
                else if (command[i + 1] === '<') {
                    op = '<<';
                    i += 2;
                }
                else if (command[i + 1] === '&') {
                    op = '<&';
                    i += 2;
                }
                else if (command[i + 1] === '>') {
                    op = '<>';
                    i += 2;
                }
                else {
                    op = '<';
                    i++;
                }
            }
            tokens.push({ kind: 'redir', op, fd });
            continue;
        }
        if (c === "'") {
            let k = i + 1;
            let buf = '';
            while (k < command.length && command[k] !== "'") {
                buf += command[k];
                k++;
            }
            const w = ensure();
            w.value += buf;
            i = k < command.length ? k + 1 : command.length;
            continue;
        }
        if (c === '"') {
            let k = i + 1;
            let buf = '';
            const w = ensure();
            while (k < command.length) {
                const d = command[k];
                if (d === '\\' && k + 1 < command.length) {
                    const next = command[k + 1];
                    if (next === '\n') {
                        k += 2;
                        continue;
                    }
                    if (next === '"' || next === '$' || next === '`' || next === '\\') {
                        buf += next;
                        k += 2;
                        continue;
                    }
                    buf += d;
                    k++;
                    continue;
                }
                if (d === '"') {
                    k++;
                    break;
                }
                if (d === '$' && command[k + 1] === '(') {
                    i = k;
                    const inner = readDollarParen();
                    recordSub(inner);
                    w.dynamic = true;
                    buf += '$(' + inner + ')';
                    k = i;
                    continue;
                }
                if (d === '`') {
                    i = k;
                    const inner = readBacktick();
                    recordSub(inner);
                    w.dynamic = true;
                    buf += '`' + inner + '`';
                    k = i;
                    continue;
                }
                if (d === '$') {
                    w.dynamic = true;
                }
                buf += d;
                k++;
            }
            w.value += buf;
            i = k;
            continue;
        }
        if (c === '`') {
            const inner = readBacktick();
            recordSub(inner);
            const w = ensure();
            w.dynamic = true;
            w.value += '`' + inner + '`';
            continue;
        }
        if (c === '$' && command[i + 1] === '(') {
            const inner = readDollarParen();
            recordSub(inner);
            const w = ensure();
            w.dynamic = true;
            w.value += '$(' + inner + ')';
            continue;
        }
        if (c === '\\' && i + 1 < command.length) {
            const w = ensure();
            w.value += command[i + 1];
            i += 2;
            continue;
        }
        const w = ensure();
        if (c === '$')
            w.dynamic = true;
        w.value += c;
        i++;
    }
    flush();
    return tokens;
}
export function parseShellProgram(command) {
    const stripped = stripHeredocs(command);
    const substitutions = [];
    const tokens = scanTokens(stripped.text, substitutions);
    const steps = [];
    let cur = { parts: [], argv: [], redirects: [], assignments: [] };
    let pendingRedir = null;
    let stepSubs = [];
    let stepDocs = [];
    const finish = () => {
        if (cur.argv.length || cur.redirects.length || cur.assignments.length) {
            steps.push({ raw: cur.parts.join(' '), argv: cur.argv, redirects: cur.redirects, assignments: cur.assignments, heredocs: stepDocs, substitutions: stepSubs });
        }
        stepSubs = [];
        stepDocs = [];
        cur = { parts: [], argv: [], redirects: [], assignments: [] };
    };
    for (let k = 0; k < tokens.length; k++) {
        const t = tokens[k];
        if (t.kind === 'sub') {
            stepSubs.push(t.value);
            continue;
        }
        if (t.kind === 'op') {
            finish();
            pendingRedir = null;
            continue;
        }
        if (t.kind === 'redir') {
            pendingRedir = t;
            continue;
        }
        // word
        if (pendingRedir) {
            const r = pendingRedir;
            if (r.op === '<<')
                stepDocs.push(stripped.bodies[Number(t.value)] ?? '');
            if (r.op === '<<<')
                stepDocs.push(t.value);
            cur.redirects.push({ fd: r.fd, op: r.op, target: t.value, dynamic: t.dynamic });
            cur.parts.push(r.op + t.value);
            pendingRedir = null;
            continue;
        }
        cur.argv.push({ value: t.value, dynamic: t.dynamic });
        cur.parts.push(t.value);
    }
    finish();
    // Pull leading NAME=value words into assignments (bash allows them before the command).
    for (const step of steps) {
        while (step.argv.length) {
            const w = step.argv[0];
            const eq = w.value.indexOf('=');
            if (eq <= 0)
                break;
            const name = w.value.slice(0, eq);
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
                break;
            step.assignments.push({ name, value: w.value.slice(eq + 1), dynamic: w.dynamic });
            step.argv.shift();
        }
    }
    return { steps, substitutions, heredocs: stripped.bodies };
}
/** Expand the $NAME references this guard can know from simple assignments; leave the rest intact. */
export function expandWord(word, vars) {
    if (!word.dynamic)
        return word;
    let value = word.value;
    let dynamic = word.dynamic;
    value = value.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (all, name) => {
        if (vars.has(name))
            return vars.get(name);
        dynamic = true;
        return all;
    });
    return { value, dynamic };
}
