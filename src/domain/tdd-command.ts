// src/domain/tdd-command.ts
/** TDD 声明核验纯函数（零 IO）：命令 argv 化 + source 出处锚 + 会话日志实跑匹配。
 * 2026-10-16 判据层语言无关化：闸**不再执行任何命令**（不 spawn、不超时、不截断输出），
 * 只做三重机械核验——
 *  ① 命令语法可核验（argv 形式单条命令才能与会话日志里的 bash 调用逐字对账）；
 *  ② source 事实锚成立（命令必须落在项目文件里，挡住凭空捏造命令）；
 *  ③ 会话日志实跑（宿主落盘的事件流，D 不能直接改）。
 * 语法约束**不是安全白名单**：闸不执行，故不禁止 npx/flutter/xcodebuild 等入口（它们在 D 自己的
 * 沙箱会话里跑，有 ToolGuard/沙箱/会话审计），闸只核"确实跑过且没失败"。 */
import { isAbsolute, join } from 'node:path';
import { eventType, toolArgs, toolName } from '../dispatcher/session-events.js';

/** shell 元字符与重定向：出现即无法与会话日志里的单条 bash 调用逐字对账（可核验性，非安全边界）。
 * 多步命令请写进项目脚本（如 `make test-all`）后以单条 argv 命令声明。 */
const SHELL_META_RE = /[;|&<>`$(){}]/;

/** 会话结果里的失败标记（H2 实证）：`tool/result` 无结构化 exitCode 字段，退出码只以文本
 *  `[exit code: N]` 出现且**仅失败时出现**；成功输出无该标记。 */
const FAIL_MARK_RE = /\[exit code:\s*[1-9]\d*\]/;

export type ParseArgvResult = { ok: true; bin: string; args: string[] } | { ok: false; reason: string };

/** 命令 argv 化：拒绝 shell 元字符/重定向与换行，产出 { bin, args }（仅用于可核验性判定，不执行）。 */
export function parseArgvCommand(cmd: string): ParseArgvResult {
  const raw = typeof cmd === 'string' ? cmd.trim() : '';
  if (!raw) return { ok: false, reason: '命令为空：须声明 argv 形式的单条命令（如 `go test ./...`）' };
  if (/[\n\r]/.test(raw)) return { ok: false, reason: '命令含换行：须为 argv 形式的单条命令' };
  const hit = SHELL_META_RE.exec(raw);
  if (hit)
    return { ok: false, reason: `含 shell 构造 '${hit[0]}'，无法与会话日志逐字对账——拆成单条 argv 命令（多步写成项目脚本后以单条命令声明）` };
  const tokens = tokenize(raw);
  if ('reason' in tokens) return { ok: false, reason: tokens.reason };
  return { ok: true, bin: tokens.tokens[0]!, args: tokens.tokens.slice(1) };
}

/** 空白切分（支持单/双引号包裹的分组参数，不做转义展开）。 */
function tokenize(cmd: string): { tokens: string[] } | { reason: string } {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let started = false;
  for (const ch of cmd) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; started = true; continue; }
    if (/\s/.test(ch)) {
      if (started) { out.push(cur); cur = ''; started = false; }
      continue;
    }
    cur += ch;
    started = true;
  }
  if (quote !== null) return { reason: `命令引号未闭合（${quote}）` };
  if (started) out.push(cur);
  if (out.length === 0) return { reason: '命令为空：须声明 argv 形式的单条命令' };
  return { tokens: out };
}

export interface SourceCheck { ok: boolean; reason?: string }

/** source 锚核验：`<worktree 内相对路径>#<锚>` 路径安全 + 文件可读 + 文中含命令/脚本名/锚段。
 * 失败 reason 带期望路径与实际（便于 agent 一轮自纠）。readFile 返回 null 表示不可读。 */
export async function checkCommandSource(
  worktreeDir: string,
  source: string,
  command: string,
  readFile: (p: string) => Promise<string | null>,
): Promise<SourceCheck> {
  const raw = typeof source === 'string' ? source.trim() : '';
  const hash = raw.lastIndexOf('#');
  const rel = hash > 0 ? raw.slice(0, hash).trim() : '';
  const anchor = hash > 0 ? raw.slice(hash + 1).trim() : '';
  if (!rel || !anchor)
    return { ok: false, reason: `source 格式非法（期望 '<worktree 内相对路径>#<锚>'，如 'Makefile#test'）：实际 '${raw}'` };
  if (!isSafeRelativePath(rel))
    return { ok: false, reason: `source 路径非法（须 worktree 内相对路径，且不含 '..' 段/不以 '-' 开头）：实际 '${rel}'` };
  const abs = join(worktreeDir, rel);
  let content: string | null = null;
  try { content = await readFile(abs); } catch { content = null; }
  if (content === null)
    return { ok: false, reason: `source 文件不可读：期望 ${abs}（worktree ${worktreeDir} 内的 '${rel}'）——确认该文件已随实施提交进 worktree` };
  const parsed = parseArgvCommand(command);
  const bin = parsed.ok ? parsed.bin : '';
  const needles = [command, bin, anchor, anchorTail(anchor)];
  const body = content;
  const collapsed = collapse(body);
  for (const n of needles) {
    const needle = n.trim();
    if (!needle) continue;
    if (body.includes(needle) || collapsed.includes(collapse(needle))) return { ok: true };
  }
  return { ok: false, reason: `source 锚不成立：${abs} 中未找到命令 '${command}'、脚本名 '${bin}' 或锚 '${anchor}'` };
}

/** 相对路径安全：拒绝绝对路径、'..' 段、以 '-' 开头（防旗标注入）、空段。 */
function isSafeRelativePath(p: string): boolean {
  if (!p || isAbsolute(p) || p.startsWith('-')) return false;
  return !p.split(/[/\\]/).some((seg) => seg === '..');
}

/** 锚段尾：`scripts.test` → `test`（package.json / Makefile 目标等锚写法不一，取尾段兜底匹配）。 */
function anchorTail(anchor: string): string {
  const m = /[^./:\s]+$/.exec(anchor);
  const tail = m ? m[0] : '';
  return tail !== anchor && tail.length >= 2 ? tail : '';
}

/** 空白折叠（命令串与文件文本的空白差异不应造成锚失败）。 */
function collapse(s: string): string { return s.replace(/\s+/g, ' ').trim(); }

export interface SessionMatch { state: 'hit-ok' | 'hit-failed' | 'none'; callId?: string; seq?: number; note?: string }

/** 会话事件里找该命令的 bash 调用并按 H2 判定结果：
 *  - 命中多条取**最后一条调用**（实测同命令会多跑：先失败后成功）；
 *  - 成功 = `isError !== true` 且结果文本不含 `[exit code: 非0]`（日志无结构化 exitCode 字段，不去找它）；
 *  - 仅有调用无结果（后台任务/结果缺失）→ 保守判 `hit-failed`（不把不可证当通过）。 */
export function matchSessionRun(events: ReadonlyArray<unknown>, command: string): SessionMatch {
  const want = typeof command === 'string' ? command.trim() : '';
  if (!want) return { state: 'none', note: 'empty command' };
  const calls: Array<{ callId: string | undefined; seq: number }> = [];
  const results = new Map<string, { failed: boolean; seq: number }>();
  for (const e of events) {
    const t = eventType(e as { type?: unknown; data?: { type?: unknown } });
    if (t === 'tool/call') {
      if (toolName(e) !== 'bash') continue;
      const args = toolArgs(e);
      const called = typeof args['command'] === 'string' ? (args['command'] as string).trim() : '';
      if (called !== want) continue;
      calls.push({ callId: callIdOf(e), seq: seqOf(e) });
    } else if (t === 'tool/result') {
      const id = callIdOf(e);
      if (!id) continue;
      results.set(id, { failed: resultFailed(e), seq: seqOf(e) });
    }
  }
  if (calls.length === 0) return { state: 'none' };
  const last = calls[calls.length - 1]!;
  const result = last.callId ? results.get(last.callId) : undefined;
  if (!result)
    return { state: 'hit-failed', callId: last.callId, seq: last.seq, note: '仅有调用、无结果事件（后台任务或结果缺失），保守判为未通过' };
  if (result.failed)
    return { state: 'hit-failed', callId: last.callId, seq: last.seq, note: `结果带失败标记（result seq ${result.seq}）` };
  return { state: 'hit-ok', callId: last.callId, seq: last.seq, note: `result seq ${result.seq}` };
}

/** 结果失败判定（H2）：isError===true 或文本含 `[exit code: 非0]`。 */
function resultFailed(e: unknown): boolean {
  return isErrorFlag(e) || FAIL_MARK_RE.test(resultText(e));
}

function isErrorFlag(e: unknown): boolean {
  const rec = e as { isError?: unknown; data?: { isError?: unknown; message?: { isError?: unknown } } } | null;
  return rec?.isError === true || rec?.data?.isError === true || rec?.data?.message?.isError === true;
}

/** 结果文本：content[].text 拼接（兼容 content 为纯字符串数组的旧形态）。 */
function resultText(e: unknown): string {
  const rec = e as { content?: unknown; message?: { content?: unknown }; data?: { content?: unknown; message?: { content?: unknown } } } | null;
  const content = rec?.data?.message?.content ?? rec?.message?.content ?? rec?.data?.content ?? rec?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (typeof part === 'string' ? part : String((part as { text?: unknown })?.text ?? '')))
    .join('\n');
}

/** 调用 id：tool/call 落 data.callId，tool/result 落 data.message.toolCallId（兼容顶层与 data 形态）。 */
function callIdOf(e: unknown): string | undefined {
  const rec = e as {
    callId?: unknown; toolCallId?: unknown;
    message?: { callId?: unknown; toolCallId?: unknown };
    data?: { callId?: unknown; toolCallId?: unknown; message?: { callId?: unknown; toolCallId?: unknown } };
  } | null;
  const id = rec?.data?.message?.toolCallId ?? rec?.data?.toolCallId ?? rec?.data?.callId
    ?? rec?.data?.message?.callId ?? rec?.message?.toolCallId ?? rec?.message?.callId
    ?? rec?.toolCallId ?? rec?.callId;
  return typeof id === 'string' && id ? id : undefined;
}

function seqOf(e: unknown): number {
  const rec = e as { seq?: unknown; data?: { seq?: unknown } } | null;
  return Number(rec?.seq ?? rec?.data?.seq) || 0;
}
