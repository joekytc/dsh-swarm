// src/domain/tdd-command.ts
/** 命令 argv 化（零 IO）：把 D 声明的测试命令拆成 { bin, args }。
 * 语法约束**不是安全白名单**：执行走宿主沙箱会话（有 ToolGuard/沙箱/会话审计），本层只核命令形态。 */
/** shell 元字符与重定向：出现即无法视为单条 argv 命令（可核验性，非安全边界）。
 * 多步命令请写进项目脚本（如 `make test-all`）后以单条 argv 命令声明。 */
const SHELL_META_RE = /[;|&<>`$(){}]/;
/** 命令 argv 化：拒绝 shell 元字符/重定向与换行，产出 { bin, args }（仅用于可核验性判定，不执行）。 */
export function parseArgvCommand(cmd) {
    const raw = typeof cmd === 'string' ? cmd.trim() : '';
    if (!raw)
        return { ok: false, reason: '命令为空：须声明 argv 形式的单条命令（如 `go test ./...`）' };
    if (/[\n\r]/.test(raw))
        return { ok: false, reason: '命令含换行：须为 argv 形式的单条命令' };
    const hit = SHELL_META_RE.exec(raw);
    if (hit)
        return { ok: false, reason: `含 shell 构造 '${hit[0]}'，无法与会话日志逐字对账——拆成单条 argv 命令（多步写成项目脚本后以单条命令声明）` };
    const tokens = tokenize(raw);
    if ('reason' in tokens)
        return { ok: false, reason: tokens.reason };
    return { ok: true, bin: tokens.tokens[0], args: tokens.tokens.slice(1) };
}
/** 空白切分（支持单/双引号包裹的分组参数，不做转义展开）。 */
function tokenize(cmd) {
    const out = [];
    let cur = '';
    let quote = null;
    let started = false;
    for (const ch of cmd) {
        if (quote !== null) {
            if (ch === quote)
                quote = null;
            else
                cur += ch;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            started = true;
            continue;
        }
        if (/\s/.test(ch)) {
            if (started) {
                out.push(cur);
                cur = '';
                started = false;
            }
            continue;
        }
        cur += ch;
        started = true;
    }
    if (quote !== null)
        return { reason: `命令引号未闭合（${quote}）` };
    if (started)
        out.push(cur);
    if (out.length === 0)
        return { reason: '命令为空：须声明 argv 形式的单条命令' };
    return { tokens: out };
}
