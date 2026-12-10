/**
 * bash 写意图判定：把「是否写」与「写到哪」分开。
 *
 * 2026-11-26 P 卡事故（README 徽章任务）三处误判：
 *  - heredoc 正文 / 引号内的 `>` 不是重定向（`<!-- dsh-task:1.1 -->` 被当重定向）；
 *  - `node -e` 只读探查被当写意图；
 *  - 目标解析不出时被断言「改了源码」，而事实只是「无法确认」。
 */
import { isAbsolute, resolve } from 'node:path';
import { homedir } from 'node:os';
const WRITE_VERBS = 'touch|mkdir|rm|rmdir|mv|cp|tee|truncate|install|ln|dd|chmod|chown|make|cmake';
const WRITE_API = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|unlinkSync|rmSync|mkdirSync|renameSync|cpSync|copyFileSync|writeSync|ftruncateSync|ftruncate|write_text|write_bytes)\s*\(|\bopen(?:Sync)?\s*\([^)]*,\s*['"][wa]/;
const WRITE_INTENT = new RegExp(`(?:\\b(?:${WRITE_VERBS})\\b|\\b(?:sed|perl|awk)\\b[^;&|]*-[A-Za-z]*i[A-Za-z]*\\b|(?<!2)(?<!>)>>?)`);
/** 摘掉 heredoc 正文并把引号内容置空——只用于判「是否写」，不用于取目标。 */
function codeView(command) {
    const out = [];
    let delimiter = null;
    for (const line of command.split('\n')) {
        if (delimiter !== null) {
            if (line.trim() === delimiter)
                delimiter = null;
            out.push('');
            continue;
        }
        out.push(line);
        const marker = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/.exec(line);
        if (marker)
            delimiter = marker[1];
    }
    const text = out.join('\n');
    // 双引号内含命令替换时保留原文：其中可能有真实重定向。
    if (/\$\(|`/.test(text))
        return text.replace(/'[^']*'/g, (s) => ' '.repeat(s.length));
    return text
        .replace(/'[^']*'/g, (s) => ' '.repeat(s.length))
        .replace(/"(?:[^"\\]|\\.)*"/g, (s) => ' '.repeat(s.length));
}
/** 命令的有效工作目录：最后一个 cd 目标。 */
export function effectiveCommandCwd(command, fallback) {
    let cwd = fallback;
    for (const match of command.matchAll(/(?:^|&&|\|\||[;\n])\s*cd\s+(['"]?)([^'"\s;&|]+)\1/g)) {
        const target = match[2];
        if (target === '-')
            continue;
        const expanded = target === '~' || target.startsWith('~/') ? homedir() + target.slice(1) : target;
        cwd = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
    }
    return cwd;
}
/** 从命令原文提取写目标；引号外壳剥一层，相对路径保持原样。 */
function writeTargets(command) {
    const targets = [];
    const unquote = (token) => {
        const quote = token[0];
        return token.length >= 2 && (quote === "'" || quote === '"') && token.at(-1) === quote
            ? token.slice(1, -1) : token;
    };
    for (const match of command.matchAll(/(?<!2)(?<!>)>>?\s*([^\s;&|<>]+)/g))
        targets.push(unquote(match[1]));
    for (const match of command.matchAll(new RegExp(`\\b(?:${WRITE_VERBS})\\b([^;&|<>]*)`, 'g'))) {
        for (const token of match[1].split(/\s+/)) {
            if (token && !token.startsWith('-'))
                targets.push(unquote(token));
        }
    }
    for (const match of command.matchAll(/\b(?:sed|perl|awk)\b([^;&|]*)/g)) {
        const rest = match[1];
        if (!/(?:^|\s)-[A-Za-z]*i[A-Za-z]*(?:\s|$)/.test(rest))
            continue;
        const args = rest.split(/\s+/).filter((token) => token && !token.startsWith('-'));
        if (args.length > 1)
            targets.push(unquote(args.at(-1)));
    }
    for (const match of command.matchAll(/\b(?:writeFileSync|appendFileSync|write_text|write_bytes|createWriteStream)\s*\(\s*(['"`])([^'"`]+)\1/g)) {
        targets.push(match[2]);
    }
    for (const match of command.matchAll(/\bopen(?:Sync)?\s*\(\s*(['"])([^'"]+)\1\s*,\s*(['"])[wa]/g)) {
        targets.push(match[2]);
    }
    return targets;
}
export function analyzeBashWrite(command) {
    if (!command.trim())
        return { isWrite: false, targets: [] };
    const isWrite = WRITE_INTENT.test(codeView(command)) || WRITE_API.test(command);
    return { isWrite, targets: isWrite ? writeTargets(command) : [] };
}
