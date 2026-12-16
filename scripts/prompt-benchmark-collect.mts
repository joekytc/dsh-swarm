/**
 * Prompt benchmark collector — read-only extraction of real chain evidence.
 *
 * Sources (all read-only, no token files touched):
 *   - ~/.dsh/sessions/**\/*session*.jsonl.zstd  → delivered prompts, per-call usage and
 *     tool-layer outcomes (tool/call + tool/result), including the V orchestration session
 *   - ~/.dsh/storages/kanban/dispatcher.log      → [prompt-usage] per task/role/round
 *   - ~/.dsh/storages/kanban/events.jsonl        → quality events (completed/blocked/rework)
 *
 * Output a JSON artifact that prompt-benchmark-report.mts consumes. Nothing here mutates DSH state.
 *
 * Usage:
 *   vite-node scripts/prompt-benchmark-collect.mts --chain=ch_xxx --out=benchmarks/run.json
 *   vite-node scripts/prompt-benchmark-collect.mts --task=t_xxx --out=benchmarks/task.json
 *   vite-node scripts/prompt-benchmark-collect.mts --from=2026-12-15T10:00:00 --to=2026-12-15T11:30:00 --out=benchmarks/window.json
 *   vite-node scripts/prompt-benchmark-collect.mts --baseline --pre-only --out=benchmarks/pre-060-baseline.json
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh');
const SESSIONS_ROOT = join(DSH_HOME, 'sessions');
const STORAGE = join(DSH_HOME, 'storages', 'kanban');
const DISPATCHER_LOG = join(STORAGE, 'dispatcher.log');
const EVENTS_LOG = join(STORAGE, 'events.jsonl');

interface Args {
  chain?: string;
  task?: string;
  from?: string;
  to?: string;
  baseline: boolean;
  preOnly: boolean;
  out: string;
  limit: number;
}

const NEW_HEADINGS = ['## 本轮任务', '## 规则', '## 交付', '## 依据与审计'];

function parseArgs(argv: string[]): Args {
  const get = (name: string): string | undefined => {
    const flag = argv.find(a => a.startsWith(`--${name}=`));
    return flag ? flag.slice(name.length + 3) : undefined;
  };
  return {
    chain: get('chain'), task: get('task'), from: get('from'), to: get('to'),
    baseline: argv.includes('--baseline'),
    preOnly: argv.includes('--pre-only'),
    out: get('out') ?? 'benchmarks/collect.json',
    limit: Number(get('limit') ?? '500') || 500,
  };
}

function parseLocal(s: string | undefined): number {
  if (!s) return 0;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}

/**
 * 采集范围（session 与 [prompt-usage] 共用同一套范围语义）。
 *
 * 链范围按 task id 收口，编排会话按 chain id 收口——两者都必须进样本，
 * 否则 V 编排的体量与 JSON 占比会整段掉出统计（§10.2-3）。
 */
export interface SessionScope {
  chain?: string;
  task?: string;
  taskIds: string[];
}

function walkKbnSessions(): string[] {
  if (!existsSync(SESSIONS_ROOT)) return [];
  const out: string[] = [];
  const visit = (dir: string, depth: number): void => {
    if (depth > 6) return;
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) {
        visit(p, depth + 1);
      } else if (/^session.*\.jsonl\.zstd$/.test(name) && basename(dir).startsWith('kbn-')) {
        out.push(p);
      }
    }
  };
  visit(SESSIONS_ROOT, 0);
  return out.sort();
}

function readZstdLines(file: string): string[] {
  try {
    return execFileSync('zstd', ['-dc', file], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
      .split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

interface CallUsage {
  seq: number;
  input: number;
  out: number;
  cached: number | null;
  cacheWrite: number | null;
}

interface DeliveredPrompt {
  seq: number;
  role: 'user' | 'system';
  chars: number;
  bytes: number;
  head: string;
  text: string;
}

/** session 角色：编排会话（V）与任务会话（P/W2/D/DT/W3）。 */
export type SessionRole = 'task' | 'orchestration';

export interface SessionRecord {
  source: string;
  sessionId: string;
  cwd: string;
  createdAt: number;
  fileMtime: number;
  role: SessionRole;
  chainId: string;
  taskIds: string[];
  prompts: DeliveredPrompt[];
  usage: CallUsage[];
  toolNames: string[];
  /** transcript 里的 tool/call 总数（工具调用总数口径）。 */
  toolCalls: number;
  /** transcript 里 isError=true 的 tool/result 数（工具错误数口径）。 */
  toolErrors: number;
  completionCalls: number;
  /** kanban_complete 的工具层失败次数：仅 isError=true（工具直接拒绝，schema/护栏/路径）。 */
  completionToolFailures: number;
  /** kanban_complete 的预检拒绝次数：isError=false 但返回体 ok=false（校验层拒绝）。 */
  completionPreflightFailures: number;
}

function extractTaskId(text: string): string | undefined {
  const m = /# Task (t_[a-zA-Z0-9_]+):/.exec(text);
  return m ? m[1] : undefined;
}

/** 目录名里的链 id：kbn-<chainId> / kbn-v-<chainId>。 */
function chainIdFromDir(dirName: string): string {
  const m = /kbn-(?:v-)?(ch_[a-zA-Z0-9_]+)/.exec(dirName);
  return m ? m[1] : '';
}

function roleFromDir(dirName: string): SessionRole {
  return /^kbn-v-/.test(dirName) ? 'orchestration' : 'task';
}

/** tool/result 的文本内容（tool 消息体是 content 数组）。 */
function resultText(message: Record<string, unknown>): string {
  const content = message['content'];
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map(block => (block && typeof block === 'object' ? String((block as Record<string, unknown>)['text'] ?? '') : ''))
    .join('\n');
}

/**
 * 完成阶段的两种失败必须分开判，不能混成一个计数：
 *
 * - 工具层失败（isError=true）：工具本身拒绝执行（schema 非法、护栏拒绝、路径不存在）。
 * - 预检拒绝（isError=false 但返回体 ok=false）：工具执行了，校验层拒绝
 *   （dryRun/preflight 的 errors 列表）。
 *
 * toolErrorRate 只用严格的 isError 口径；预检拒绝单列。
 * 只读事件（task/completion-rejected）看不到这两类失败——拒绝发生在写事件之前，
 * 所以必须从 transcript 统计，否则会得出「一次通过率 100%」的假结论。
 */
export function toolResultPreflightRejected(message: Record<string, unknown>): boolean {
  if (message['isError'] === true) return false;
  const text = resultText(message).trim();
  if (!text.startsWith('{')) return false;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    return parsed['ok'] === false;
  } catch {
    return false;
  }
}

/**
 * 从 transcript 行解析一个 session 的全部证据。纯函数，便于用构造样本做反向验证。
 */
export function parseSessionLines(lines: string[], source: string): SessionRecord | null {
  if (lines.length === 0) return null;
  const dirName = basename(dirname(source));
  let sessionId = dirName;
  let cwd = '';
  let createdAt = 0;
  const taskIds = new Set<string>();
  const prompts: DeliveredPrompt[] = [];
  const usage: CallUsage[] = [];
  const toolNames: string[] = [];
  const toolNameByCallId = new Map<string, string>();
  let toolCalls = 0;
  let toolErrors = 0;
  let completionCalls = 0;
  let completionToolFailures = 0;
  let completionPreflightFailures = 0;

  for (const line of lines) {
    let ev: Record<string, unknown>;
    try { ev = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    const type = ev['type'] as string | undefined;
    const data = (ev['data'] ?? {}) as Record<string, unknown>;
    const seq = Number(ev['seq'] ?? data['seq'] ?? 0) || 0;

    if (type === 'session') {
      sessionId = String(ev['id'] ?? sessionId);
      cwd = String(ev['cwd'] ?? '');
      createdAt = Number(ev['createdAt'] ?? 0) || 0;
      continue;
    }
    if (type === 'user/message' || type === 'agent/inbox/spliced') {
      const content = type === 'user/message'
        ? (data['content'] as Array<Record<string, unknown>> | undefined)
        : ((data['inserted'] as Array<Record<string, unknown>> | undefined) ?? []).flatMap(i => (i['content'] as Array<Record<string, unknown>> | undefined) ?? []);
      if (!Array.isArray(content)) continue;
      const text = content.filter((b): b is Record<string, unknown> => !!b && typeof b === 'object' && b['type'] === 'text')
        .map(b => String(b['text'] ?? '')).join('\n');
      if (!text) continue;
      const task = extractTaskId(text);
      if (task) taskIds.add(task);
      prompts.push({
        seq, role: 'user', chars: text.length,
        bytes: Buffer.byteLength(text, 'utf8'), head: text.slice(0, 100), text,
      });
      continue;
    }
    if (type === 'system/message') {
      const content = data['content'] as Array<Record<string, unknown>> | undefined;
      if (!Array.isArray(content)) continue;
      const text = content.filter((b): b is Record<string, unknown> => !!b && typeof b === 'object' && b['type'] === 'text')
        .map(b => String(b['text'] ?? '')).join('\n');
      if (text) prompts.push({ seq, role: 'system', chars: text.length, bytes: Buffer.byteLength(text, 'utf8'), head: text.slice(0, 100), text });
      continue;
    }
    if (type === 'assistant/message') {
      const u = (data['usage'] ?? ev['usage']) as Record<string, unknown> | undefined;
      if (!u) continue;
      const input = Number(u['inputTokens']);
      const out = Number(u['outputTokens']);
      if (!Number.isFinite(input) || !Number.isFinite(out)) continue;
      const cachedRaw = u['cacheReadTokens'];
      const writeRaw = u['cacheWriteTokens'];
      usage.push({
        seq, input, out,
        cached: typeof cachedRaw === 'number' && Number.isFinite(cachedRaw) ? cachedRaw : null,
        cacheWrite: typeof writeRaw === 'number' && Number.isFinite(writeRaw) ? writeRaw : null,
      });
      continue;
    }
    if (type === 'tool/call') {
      const name = String(data['name'] ?? data['toolName'] ?? '');
      const callId = String(data['callId'] ?? data['id'] ?? '');
      if (name) toolNames.push(name);
      if (callId) toolNameByCallId.set(callId, name);
      toolCalls++;
      if (name === 'kanban_complete') completionCalls++;
      continue;
    }
    if (type === 'tool/result') {
      const message = (data['message'] ?? {}) as Record<string, unknown>;
      const callId = String(message['toolCallId'] ?? data['toolCallId'] ?? '');
      const name = toolNameByCallId.get(callId) ?? '';
      const isError = message['isError'] === true || data['isError'] === true;
      if (isError) {
        toolErrors++;
        if (name === 'kanban_complete') completionToolFailures++;
      } else if (name === 'kanban_complete' && toolResultPreflightRejected(message)) {
        completionPreflightFailures++;
      }
      continue;
    }
  }

  if (prompts.length === 0 && usage.length === 0) return null;
  let fileMtime = 0;
  try { fileMtime = statSync(source).mtimeMs; } catch { /* ignore */ }
  return {
    source, sessionId, cwd, createdAt, fileMtime,
    role: roleFromDir(dirName),
    chainId: chainIdFromDir(dirName),
    taskIds: [...taskIds], prompts, usage, toolNames,
    toolCalls, toolErrors, completionCalls, completionToolFailures, completionPreflightFailures,
  };
}

function collectSession(file: string): SessionRecord | null {
  return parseSessionLines(readZstdLines(file), file);
}

/**
 * 范围匹配：目录名**精确相等**才入样本。
 *
 * 目录命名：任务会话 = kbn-<taskId>；编排会话 = kbn-v-<chainId>（旧链用 kbn-<chainId>）。
 * 旧口径用 includes 匹配链 id，会把同前缀的别的链一起收进来（样本污染），
 * 精确相等是唯一正确口径；V 编排会话仍按链 id 命中，不掉出统计（§10.2-3）。
 */
export function sessionMatchesScope(dirName: string, scope: SessionScope): boolean {
  if (scope.task && dirName === 'kbn-' + scope.task) return true;
  if (scope.chain && (dirName === 'kbn-v-' + scope.chain || dirName === 'kbn-' + scope.chain)) return true;
  return scope.taskIds.some(id => !!id && dirName === 'kbn-' + id);
}

export interface PromptUsageLine {
  task: string;
  role: string;
  round: string;
  promptChars: number;
  promptBytes: number;
  calls: number;
  input: number;
  cached: number | null;
  out: number;
  cacheReadSamples: number;
  timestamp: string;
}

export interface PromptUsageScope {
  chain?: string;
  task?: string;
  taskIds: string[];
  from: number;
  to: number;
}

/**
 * 从 dispatcher.log 取 [prompt-usage] 行。
 *
 * 范围优先于时间窗：链/任务范围命中时不再按时间窗二次过滤，
 * 否则链内 dispatch 与窗口边界不一致时会把本该有的行整段滤空，
 * 产出「日志里有数据却报无数据」的假告警。
 */
export function selectPromptUsageLines(
  logText: string,
  scope: PromptUsageScope,
): { lines: PromptUsageLine[]; totalInLog: number } {
  const out: PromptUsageLine[] = [];
  let totalInLog = 0;
  for (const line of logText.split('\n')) {
    if (!line.includes('[prompt-usage]')) continue;
    totalInLog++;
    const tsMatch = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z)/.exec(line);
    const t = tsMatch ? Date.parse(tsMatch[1]) : 0;
    const num = (k: string): number => {
      const m = new RegExp(`${k}=([0-9]+)`).exec(line);
      return m ? Number(m[1]) : 0;
    };
    const str = (k: string): string => {
      const m = new RegExp(`${k}=([^ ]+)`).exec(line);
      return m ? m[1] : '';
    };
    const taskId = str('task');
    if (scope.task) {
      if (taskId !== scope.task) continue;
    } else if (scope.chain) {
      if (!scope.taskIds.includes(taskId)) continue;
    } else {
      if (scope.from && t < scope.from) continue;
      if (scope.to && t > scope.to) continue;
    }
    const cachedRaw = new RegExp('cached=(\\d+)').exec(line);
    out.push({
      task: taskId, role: str('role'), round: str('round'),
      promptChars: num('promptChars'), promptBytes: num('promptBytes'),
      calls: num('calls'), input: num('input'),
      cached: cachedRaw ? Number(cachedRaw[1]) : null,
      out: num('out'),
      cacheReadSamples: num('cacheReadSamples'),
      timestamp: tsMatch ? tsMatch[1] : '',
    });
  }
  return { lines: out, totalInLog };
}

function collectPromptUsage(scope: PromptUsageScope): { lines: PromptUsageLine[]; totalInLog: number } {
  if (!existsSync(DISPATCHER_LOG)) return { lines: [], totalInLog: 0 };
  try {
    return selectPromptUsageLines(readFileSync(DISPATCHER_LOG, 'utf8'), scope);
  } catch {
    return { lines: [], totalInLog: 0 };
  }
}

interface QualityEvent {
  chainId: string;
  taskId: string;
  kind: string;
  time: number;
}

function collectEvents(from: number, to: number, chain: string | undefined, task: string | undefined): QualityEvent[] {
  if (!existsSync(EVENTS_LOG)) return [];
  const out: QualityEvent[] = [];
  const QUALITY = /^task\/(created|claimed|completed|blocked|unblocked|completion-rejected|session-created)$/;
  for (const line of readFileSync(EVENTS_LOG, 'utf8').split('\n')) {
    if (!line) continue;
    const kindMatch = /"kind":"(task\/[a-z-]+)"/.exec(line);
    if (!kindMatch || !QUALITY.test(kindMatch[1])) continue;
    const chainMatch = /"chainId":"([^"]+)"/.exec(line);
    const taskMatch = /"taskId":"([^"]+)"/.exec(line);
    const timeMatch = /"time":(\d+)/.exec(line) ?? /"timestamp":(\d+)/.exec(line);
    const t = timeMatch ? Number(timeMatch[1]) : 0;
    if (from && t < from) continue;
    if (to && t > to) continue;
    const c = chainMatch ? chainMatch[1] : '';
    const tk = taskMatch ? taskMatch[1] : '';
    if (chain && c !== chain) continue;
    if (task && tk !== task) continue;
    out.push({ chainId: c, taskId: tk, kind: kindMatch[1], time: t });
  }
  return out;
}

interface Artifact {
  schema: 'prompt-benchmark-collect/v1';
  generatedAt: string;
  args: Args;
  filter: { from: string; to: string; chain?: string; task?: string; baseline: boolean };
  sessions: SessionRecord[];
  promptUsage: PromptUsageLine[];
  events: QualityEvent[];
  warnings: string[];
}

function scopeLabel(args: Args): string {
  if (args.task) return `task=${args.task}`;
  if (args.chain) return `chain=${args.chain}`;
  if (args.from || args.to) return `window=${args.from ?? '-'}..${args.to ?? '-'}`;
  return 'baseline (all sessions)';
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const from = parseLocal(args.from);
  const to = args.to ? parseLocal(args.to) + 24 * 3600 * 1000 : 0; // inclusive local day end
  const warnings: string[] = [];

  let sessions: SessionRecord[] = [];
  const allFiles = walkKbnSessions();
  let selectedFiles = allFiles;

  // 链/任务范围：先算出链内任务 id（编排会话按 chain id 命中）。
  let chainTaskIds: string[] = [];
  if (args.chain || args.task) {
    const events = collectEvents(0, 0, args.chain, args.task);
    const taskIds = new Set<string>(events.map(e => e.taskId).filter(Boolean));
    if (args.task) taskIds.add(args.task);
    chainTaskIds = [...taskIds];
    const scope: SessionScope = { chain: args.chain, task: args.task, taskIds: chainTaskIds };
    selectedFiles = allFiles.filter(f => sessionMatchesScope(basename(dirname(f)), scope));
    if (selectedFiles.length === 0) {
      // fallback: scan text for task id or chain id
      selectedFiles = allFiles.filter(f => {
        const text = readZstdLines(f).slice(0, 30).join('\n');
        for (const t of chainTaskIds) if (text.includes(t)) return true;
        if (args.chain && text.includes(args.chain)) return true;
        return false;
      });
    }
  } else if (from || to) {
    selectedFiles = allFiles.filter(f => {
      let mt = 0;
      try { mt = statSync(f).mtimeMs; } catch { return false; }
      return (!from || mt >= from) && (!to || mt <= to);
    });
  } else if (args.baseline) {
    selectedFiles = allFiles;
  } else {
    warnings.push('no --chain/--task/--from/--baseline given; only latest N sessions collected');
    selectedFiles = allFiles.slice(-args.limit);
  }
  if (selectedFiles.length > args.limit) {
    warnings.push(`session limit ${args.limit} applied (${selectedFiles.length} matched)`);
    selectedFiles = selectedFiles.slice(0, args.limit);
  }

  for (const file of selectedFiles) {
    const rec = collectSession(file);
    if (!rec) continue;
    if (args.preOnly) {
      const hasNew = rec.prompts.some(p => p.role === 'user' && NEW_HEADINGS.some(h => p.text.includes(h)));
      if (hasNew) continue; // exclude post-refactor sessions from an optimization baseline
    }
    sessions.push(rec);
  }

  // chain/task filter on collected sessions by prompt text
  if (args.chain || args.task) {
    const ids = new Set<string>(chainTaskIds);
    if (args.task) ids.add(args.task);
    sessions = sessions.filter(s =>
      s.taskIds.some(t => ids.has(t)) ||
      s.prompts.some(p => [...ids].some(id => p.text.includes(id))) ||
      (args.chain ? s.chainId === args.chain : false)
    );
  }

  const promptUsageResult = collectPromptUsage({
    chain: args.chain, task: args.task, taskIds: chainTaskIds, from, to,
  });
  const promptUsage = promptUsageResult.lines;
  const events = collectEvents(from, to, args.chain, args.task);

  if (promptUsage.length === 0) {
    // 只在「本次范围真的没有」时告警，并说清是范围空还是日志空。
    // 旧文案「no [prompt-usage] lines matched」会与 artifact 里真实存在的
    // promptUsage 行矛盾（§10.2-4），必须换成范围化的表述。
    if (promptUsageResult.totalInLog === 0) {
      warnings.push(`dispatcher.log holds no [prompt-usage] lines: this DSH home recorded no real-chain dispatch yet (scope: ${scopeLabel(args)})`);
    } else {
      warnings.push(`dispatcher.log holds ${promptUsageResult.totalInLog} [prompt-usage] lines, none inside this scope (scope: ${scopeLabel(args)})`);
    }
  }

  const artifact: Artifact = {
    schema: 'prompt-benchmark-collect/v1',
    generatedAt: new Date().toISOString(),
    args,
    filter: {
      from: from ? new Date(from).toISOString() : '',
      to: to ? new Date(to).toISOString() : '',
      chain: args.chain, task: args.task, baseline: args.baseline,
    },
    sessions, promptUsage, events, warnings,
  };

  const outPath = resolve(args.out);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(artifact, null, 2), 'utf8');
  console.log(JSON.stringify({
    out: outPath,
    sessions: sessions.length,
    orchestrationSessions: sessions.filter(s => s.role === 'orchestration').length,
    prompts: sessions.reduce((n, s) => n + s.prompts.length, 0),
    calls: sessions.reduce((n, s) => n + s.usage.length, 0),
    toolCalls: sessions.reduce((n, s) => n + s.toolCalls, 0),
    toolErrors: sessions.reduce((n, s) => n + s.toolErrors, 0),
    completionCalls: sessions.reduce((n, s) => n + s.completionCalls, 0),
    completionToolFailures: sessions.reduce((n, s) => n + s.completionToolFailures, 0),
    completionPreflightFailures: sessions.reduce((n, s) => n + s.completionPreflightFailures, 0),
    promptUsageLines: promptUsage.length,
    events: events.length,
    warnings,
  }, null, 2));
}

/*
 * 只在作为 CLI 运行时执行。vitest 会设 VITEST=true，vite-node 不设——
 * 与 scripts/prompt-budget-check.mts 用同一套分流，避免导入即跑 CLI。
 */
function isDirectRun(): boolean {
  if (process.env['VITEST'] === 'true') return false;
  return true;
}

if (isDirectRun()) {
  main();
}
