/**
 * Prompt benchmark collector — read-only extraction of real chain evidence.
 *
 * Sources (all read-only, no token files touched):
 *   - ~/.dsh/sessions/**\/kbn-*\/session*.jsonl.zstd  → delivered prompts + per-call usage
 *   - ~/.dsh/storages/kanban/dispatcher.log           → [prompt-usage] per task/role/round
 *   - ~/.dsh/storages/kanban/events.jsonl             → quality events (completed/blocked/rework)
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

interface SessionRecord {
  source: string;
  sessionId: string;
  cwd: string;
  createdAt: number;
  fileMtime: number;
  taskIds: string[];
  prompts: DeliveredPrompt[];
  usage: CallUsage[];
  toolNames: string[];
  completionCalls: number;
}

function extractTaskId(text: string): string | undefined {
  const m = /# Task (t_[a-zA-Z0-9_]+):/.exec(text);
  return m ? m[1] : undefined;
}

function collectSession(file: string): SessionRecord | null {
  const lines = readZstdLines(file);
  if (lines.length === 0) return null;
  let sessionId = basename(dirname(file));
  let cwd = '';
  let createdAt = 0;
  const taskIds = new Set<string>();
  const prompts: DeliveredPrompt[] = [];
  const usage: CallUsage[] = [];
  const toolNames: string[] = [];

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
        ? (data['content'] as unknown[] | undefined)
        : ((data['inserted'] as Array<Record<string, unknown>> | undefined) ?? []).flatMap(i => (i['content'] as unknown[] | undefined) ?? []);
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
      const content = data['content'] as unknown[] | undefined;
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
      if (name) toolNames.push(name);
    }
  }

  if (prompts.length === 0 && usage.length === 0) return null;
  let fileMtime = 0;
  try { fileMtime = statSync(file).mtimeMs; } catch { /* ignore */ }
  return {
    source: file, sessionId, cwd, createdAt, fileMtime,
    taskIds: [...taskIds], prompts, usage, toolNames,
    completionCalls: toolNames.filter(n => n === 'kanban_complete').length,
  };
}

interface PromptUsageLine {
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

function collectPromptUsage(from: number, to: number, chain: string | undefined, task: string | undefined): PromptUsageLine[] {
  if (!existsSync(DISPATCHER_LOG)) return [];
  const out: PromptUsageLine[] = [];
  for (const line of readFileSync(DISPATCHER_LOG, 'utf8').split('\n')) {
    if (!line.includes('[prompt-usage]')) continue;
    const tsMatch = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z)/.exec(line);
    const t = tsMatch ? Date.parse(tsMatch[1]) : 0;
    if (from && t < from) continue;
    if (to && t > to) continue;
    const num = (k: string): number => {
      const m = new RegExp(`${k}=(\\d+)`).exec(line);
      return m ? Number(m[1]) : 0;
    };
    const str = (k: string): string => {
      const m = new RegExp(`${k}=([^ ]+)`).exec(line);
      return m ? m[1] : '';
    };
    const taskId = str('task');
    if (task && taskId !== task) continue;
    if (chain) {
      // chain filter applied later via events.jsonl mapping; keep all here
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
  return out;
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

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const from = parseLocal(args.from);
  const to = args.to ? parseLocal(args.to) + 24 * 3600 * 1000 : 0; // inclusive local day end
  const warnings: string[] = [];

  let sessions: SessionRecord[] = [];
  const allFiles = walkKbnSessions();
  let selectedFiles = allFiles;

  if (args.chain || args.task) {
    // Chain/task filter needs events mapping first; collect sessions whose text mentions the task id.
    const events = collectEvents(0, 0, args.chain, args.task);
    const taskIds = new Set(events.map(e => e.taskId).filter(Boolean));
    if (args.task) taskIds.add(args.task);
    selectedFiles = allFiles.filter(f => {
      const dir = basename(dirname(f));
      for (const t of taskIds) if (dir.includes(t)) return true;
      return false;
    });
    if (selectedFiles.length === 0) {
      // fallback: scan text for task id
      selectedFiles = allFiles.filter(f => {
        const text = readZstdLines(f).slice(0, 30).join('\n');
        for (const t of taskIds) if (text.includes(t)) return true;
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
    const ids = new Set<string>();
    if (args.task) ids.add(args.task);
    if (args.chain) {
      for (const e of collectEvents(0, 0, args.chain, undefined)) if (e.taskId) ids.add(e.taskId);
    }
    sessions = sessions.filter(s =>
      s.taskIds.some(t => ids.has(t)) ||
      s.prompts.some(p => [...ids].some(id => p.text.includes(id)))
    );
  }

  const promptUsage = collectPromptUsage(from, to, args.chain, args.task);
  const events = collectEvents(from, to, args.chain, args.task);

  if (promptUsage.length === 0) {
    warnings.push('no [prompt-usage] lines matched: either no 0.6.0 real-chain dispatch in window, or window too narrow');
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
    prompts: sessions.reduce((n, s) => n + s.prompts.length, 0),
    calls: sessions.reduce((n, s) => n + s.usage.length, 0),
    promptUsageLines: promptUsage.length,
    events: events.length,
    warnings,
  }, null, 2));
}

main();
