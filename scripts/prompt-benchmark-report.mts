/**
 * Prompt benchmark report — compares collected artifacts across three classes:
 *   1. token economy   — input / cached / out per call and per round
 *   2. prompt hygiene  — delivered prompt chars, machine share, JSON fragments, stale headings
 *   3. quality         — task events **and tool-layer failures read from the transcript**
 *
 * Every number comes from prompt-benchmark-collect.mts artifacts (real sessions/events/log).
 * The report refuses to claim a "gain" when the baseline has no comparable metric.
 *
 * 质量口径（§3.6 / §10.2-1）：工具层失败必须单列。
 * 任务事件（task/completion-rejected）只记录「写事件之前没被拒」的完成失败，
 * 工具层拒绝发生在写事件之前，根本不进 events——只看 events 会得出
 * 「completion rejected 0 / one-pass rate 100%」的假结论。
 * 所以 completionToolFailures / toolErrorRate 一律从 session transcript 读。
 *
 * Usage:
 *   vite-node scripts/prompt-benchmark-report.mts --run=benchmarks/run.json [--baseline=benchmarks/pre.json] [--out=docs/bench.md]
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export interface Artifact {
  schema: string;
  generatedAt: string;
  filter: { from: string; to: string; chain?: string; task?: string; baseline: boolean };
  sessions: Array<{
    sessionId: string; taskIds: string[]; createdAt: number;
    prompts: Array<{ seq: number; role: string; chars: number; bytes: number; head: string; text: string }>;
    usage: Array<{ seq: number; input: number; out: number; cached: number | null; cacheWrite: number | null }>;
    toolNames: string[];
    completionCalls: number;
    role?: string;
    chainId?: string;
    toolCalls?: number;
    toolErrors?: number;
    completionToolFailures?: number;
    completionPreflightFailures?: number;
  }>;
  promptUsage: Array<{
    task: string; role: string; round: string; promptChars: number; promptBytes: number;
    calls: number; input: number; cached: number | null; out: number; cacheReadSamples: number; timestamp: string;
  }>;
  events: Array<{ chainId: string; taskId: string; kind: string; time: number }>;
  warnings: string[];
}

function parseArgs(argv: string[]): { run: string; baseline?: string; out: string } {
  const get = (name: string): string | undefined => {
    const f = argv.find(a => a.startsWith(`--${name}=`));
    return f ? f.slice(name.length + 3) : undefined;
  };
  if (!get('run')) {
    console.error('usage: vite-node scripts/prompt-benchmark-report.mts --run=<artifact.json> [--baseline=<artifact.json>] [--out=<report.md>]');
    process.exit(2);
  }
  return { run: get('run')!, baseline: get('baseline'), out: get('out') ?? 'benchmarks/report.md' };
}

export function readArtifact(path: string): Artifact {
  const a = JSON.parse(readFileSync(path, 'utf8')) as Artifact;
  if (a.schema !== 'prompt-benchmark-collect/v1') throw new Error(`unsupported schema in ${path}: ${a.schema}`);
  return a;
}

const JSON_FRAGMENT = /\{[^{}]*"[A-Za-z_][^"]*"\s*:[^{}]*\}/g;
const PROV_MARKER = /\[sourceRefs: [^\]]*\]|\[source fields: [^\]]*\]|<prov refs="\d+" \/>/g;
const IDENTITY_LINE = /^- (?:identity: |[a-z0-9]+ · )/;
const PURE_REF_LINE = /^(?:引用：|有效引用（去重）：|- (?:task|approval|analysis|policy|plan)[^ ]* \[)/;
const NEW_HEADINGS = ['## 本轮任务', '## 规则', '## 交付', '## 依据与审计'];
const STALE_MARKERS = ['不可复制', '## 任务上下文', 'Worker task body headings', 'sourceField=', 'MATRIX_NAVIGATION_CUES', 'rewake-nonce'];

function machineOf(text: string): { jsonChars: number; prov: number; machineShare: number; maxLine: number } {
  const lines = text.split('\n');
  let jsonChars = 0, machineChars = 0, prov = 0, maxLine = 0;
  for (const line of lines) {
    maxLine = Math.max(maxLine, line.length);
    const json = [...line.matchAll(JSON_FRAGMENT)];
    for (const h of json) jsonChars += h[0].length;
    const markers = [...json, ...line.matchAll(PROV_MARKER)];
    prov += [...line.matchAll(PROV_MARKER)].length;
    if (IDENTITY_LINE.test(line) || PURE_REF_LINE.test(line)) { machineChars += line.length + 1; continue; }
    let end = 0;
    for (const h of markers) {
      const e = h.index + h[0].length;
      machineChars += Math.max(0, e - Math.max(end, h.index));
      end = Math.max(end, e);
    }
  }
  return { jsonChars, prov, machineShare: text.length ? machineChars / text.length : 0, maxLine };
}

/** 一类 session 的工具层统计（task / orchestration 分开报，避免 V 稀释任务口径）。 */
export interface ToolLayerClass {
  sessions: number;
  toolCalls: number;
  toolErrors: number;
  toolErrorRate: number | null;
  completionCalls: number;
  /** 工具层失败：仅 isError=true。 */
  completionToolFailures: number;
  /** 预检拒绝：isError=false 但返回体 ok=false。 */
  completionPreflightFailures: number;
  /** 工具层失败 + 预检拒绝 = 完成阶段总失败次数。 */
  completionFailuresTotal: number;
  completionToolFailureRate: number | null;
  maxPromptChars: number | null;
  /** 该类 session 的 user prompt 总字符。 */
  promptChars: number;
  /** 该类 session 的 JSON fragment 字符总量。 */
  jsonChars: number;
  /** JSON fragment 占该类 prompt 字符的比例（§5.3 的量化抓手）。 */
  jsonShare: number | null;
}

export interface Metrics {
  sessions: number;
  taskSessions: number | null;
  orchestrationSessions: number | null;
  calls: number;
  inputTotal: number;
  outTotal: number;
  cachedTotal: number;
  cacheCallSamples: number;
  cacheHitRatio: number | null;
  firstPromptChars: number[];
  machineShare: number[];
  jsonChars: number;
  maxLine: number;
  /** 全部 session 的 user prompt 最大字符数。 */
  maxPromptChars: number | null;
  newHeadingSessions: number;
  staleMarkerSessions: number;
  completionCalls: number;
  rejected: number;
  blocked: number;
  completed: number;
  created: number;
  /** 工具层口径：全部 session 合计；null 表示该 artifact 未采集工具层数据。 */
  toolCalls: number | null;
  toolErrors: number | null;
  toolErrorRate: number | null;
  completionToolFailures: number | null;
  completionPreflightFailures: number | null;
  completionFailuresTotal: number | null;
  completionToolFailureRate: number | null;
  /** 工具层口径：按 session 角色分组。 */
  byClass: Record<'task' | 'orchestration', ToolLayerClass>;
}

function emptyClass(): ToolLayerClass {
  return {
    sessions: 0, toolCalls: 0, toolErrors: 0, toolErrorRate: null,
    completionCalls: 0, completionToolFailures: 0, completionPreflightFailures: 0,
    completionFailuresTotal: 0, completionToolFailureRate: null,
    maxPromptChars: null,
    promptChars: 0, jsonChars: 0, jsonShare: null,
  };
}

function rate(errors: number, total: number): number | null {
  return total > 0 ? errors / total : null;
}

export function compute(a: Artifact): Metrics {
  let calls = 0, inputTotal = 0, outTotal = 0, cachedTotal = 0, cacheCallSamples = 0;
  for (const s of a.sessions) {
    for (const u of s.usage) {
      calls++; inputTotal += u.input; outTotal += u.out;
      if (u.cached !== null) { cachedTotal += u.cached; cacheCallSamples++; }
    }
  }
  const firstPromptChars = a.sessions.map(s => s.prompts.find(p => p.role === 'user')?.chars ?? 0).filter(n => n > 0);
  let jsonChars = 0, maxLine = 0, newHeadingSessions = 0, staleMarkerSessions = 0;
  let maxPromptChars = 0;
  const machineShare: number[] = [];
  const byClass: Record<'task' | 'orchestration', ToolLayerClass> = {
    task: emptyClass(),
    orchestration: emptyClass(),
  };
  let toolCalls = 0, toolErrors = 0, completionCalls = 0, completionToolFailures = 0;
  let completionPreflightFailures = 0;
  let taskSessions = 0, orchestrationSessions = 0;
  // 老 artifact 没有这些字段：报告必须显示 n/a，不能把「没采」说成「0 次」。
  const hasToolData = a.sessions.length > 0 && a.sessions.every(s =>
    typeof s.toolCalls === 'number' && typeof s.toolErrors === 'number' && typeof s.completionToolFailures === 'number');
  let hasRoleData = false;
  const hasPreflightData = a.sessions.every(s => typeof s.completionPreflightFailures === 'number');
  for (const s of a.sessions) {
    const isOrchestration = s.role === 'orchestration';
    const bucket = isOrchestration ? byClass.orchestration : byClass.task;
    if (typeof s.role === 'string') hasRoleData = true;
    if (isOrchestration) orchestrationSessions++; else taskSessions++;
    bucket.sessions++;
    const sCalls = s.toolCalls ?? 0;
    const sErrors = s.toolErrors ?? 0;
    const sCompletion = s.completionCalls ?? 0;
    const sCompletionFailures = s.completionToolFailures ?? 0;
    const sPreflightFailures = s.completionPreflightFailures ?? 0;
    toolCalls += sCalls; toolErrors += sErrors;
    completionCalls += sCompletion; completionToolFailures += sCompletionFailures;
    completionPreflightFailures += sPreflightFailures;
    bucket.toolCalls += sCalls; bucket.toolErrors += sErrors;
    bucket.completionCalls += sCompletion; bucket.completionToolFailures += sCompletionFailures;
    bucket.completionPreflightFailures += sPreflightFailures;
    for (const p of s.prompts) {
      if (p.role !== 'user') continue;
      const m = machineOf(p.text);
      jsonChars += m.jsonChars;
      maxLine = Math.max(maxLine, m.maxLine);
      machineShare.push(m.machineShare);
      if (NEW_HEADINGS.some(h => p.text.includes(h))) newHeadingSessions++;
      if (STALE_MARKERS.some(h => p.text.includes(h))) staleMarkerSessions++;
      bucket.maxPromptChars = Math.max(bucket.maxPromptChars ?? 0, p.chars);
      bucket.promptChars += p.chars;
      bucket.jsonChars += m.jsonChars;
      maxPromptChars = Math.max(maxPromptChars, p.chars);
    }
  }
  for (const bucket of [byClass.task, byClass.orchestration]) {
    bucket.toolErrorRate = rate(bucket.toolErrors, bucket.toolCalls);
    bucket.completionFailuresTotal = bucket.completionToolFailures + bucket.completionPreflightFailures;
    bucket.completionToolFailureRate = rate(bucket.completionFailuresTotal, bucket.completionCalls);
    bucket.jsonShare = bucket.promptChars > 0 ? bucket.jsonChars / bucket.promptChars : null;
  }
  const count = (kind: string): number => a.events.filter(e => e.kind === kind).length;
  return {
    sessions: a.sessions.length,
    calls, inputTotal, outTotal, cachedTotal, cacheCallSamples,
    cacheHitRatio: cacheCallSamples ? cachedTotal / (cachedTotal + inputTotal) : null,
    firstPromptChars, machineShare, jsonChars, maxLine,
    maxPromptChars: maxPromptChars > 0 ? maxPromptChars : null,
    newHeadingSessions, staleMarkerSessions,
    completionCalls,
    rejected: count('task/completion-rejected'), blocked: count('task/blocked'),
    completed: count('task/completed'), created: count('task/created'),
    toolCalls: hasToolData ? toolCalls : null,
    toolErrors: hasToolData ? toolErrors : null,
    toolErrorRate: hasToolData ? rate(toolErrors, toolCalls) : null,
    completionToolFailures: hasToolData ? completionToolFailures : null,
    completionPreflightFailures: hasToolData && hasPreflightData ? completionPreflightFailures : null,
    completionFailuresTotal: hasToolData && hasPreflightData
      ? completionToolFailures + completionPreflightFailures
      : null,
    completionToolFailureRate: hasToolData && hasPreflightData
      ? rate(completionToolFailures + completionPreflightFailures, completionCalls)
      : (hasToolData ? rate(completionToolFailures, completionCalls) : null),
    orchestrationSessions: hasRoleData ? orchestrationSessions : null,
    taskSessions: hasRoleData ? taskSessions : null,
    byClass,
  };
}

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

function fmt(n: number | null | undefined): string {
  return n === null || n === undefined ? 'n/a' : String(n);
}

function pct(n: number | null): string {
  return n === null ? 'n/a' : (n * 100).toFixed(1) + '%';
}

function delta(run: number | null, base: number | null): string {
  if (run === null || base === null || base === 0) return 'n/a';
  const d = ((run - base) / base) * 100;
  return `${d >= 0 ? '+' : ''}${d.toFixed(1)}%`;
}

/**
 * 告警按 artifact 分组并说清范围。
 *
 * 旧文案「no [prompt-usage] lines matched」是一个全局断言式的说法：baseline 的
 * 范围里没有 [prompt-usage] 行，报告却把两个 artifact 的告警并排显示，读起来
 * 就像「整个日志没有数据」，与 run artifact 里真实存在的 promptUsage 行矛盾。
 * 这里把旧文案归一成范围化的表述，新文案原样保留。
 */
export function scopedWarnings(label: string, warnings: string[], promptUsageRows: number): string[] {
  const out: string[] = [];
  for (const w of warnings) {
    if (w.includes('[prompt-usage]')) {
      // 该 artifact 自己就有 promptUsage 行时，这条告警与数据矛盾，直接丢弃
      // （§10.2-4：不得当「无数据」依据）。
      if (promptUsageRows > 0) continue;
      out.push(`${label}: dispatcher.log [prompt-usage] 行在本范围内为 0（范围口径，非「日志无数据」断言）`);
      continue;
    }
    out.push(`${label}: ${w}`);
  }
  return out;
}

export function renderReport(run: Artifact, baseline: Artifact | undefined, args: { run: string; baseline?: string }): string {
  const rm = compute(run);
  const bm = baseline ? compute(baseline) : undefined;

  const L: string[] = [];
  L.push('# Prompt benchmark report');
  L.push('');
  L.push(`Generated: ${new Date().toISOString()}`);
  L.push('Run artifact: `' + args.run + '` (' + (run.filter.chain ?? run.filter.task ?? 'window') + ', ' + run.generatedAt + ')');
  const baselineLabel = baseline
    ? '`' + args.baseline + '` (' + baseline.generatedAt + ')'
    : 'none — gains are **not** claimed';
  L.push('Baseline artifact: ' + baselineLabel);
  L.push('');
  L.push('## Caveat on attribution');
  L.push('');
  L.push('`cached>0` proves a cache hit on historical requests; it does **not** prove that the L1 upward move caused the saving. No A/B with identical demand/model/effort → all multipliers stay "estimated". Do not report 100×.');
  L.push('');
  const comparable = !!(baseline && rm.sessions === bm?.sessions && rm.calls === bm?.calls);
  L.push(`**Comparability**: ${baseline
    ? comparable
      ? 'sample sizes match — but demand/model/reasoning-effort parity is NOT verified; only structural metrics are cross-demand comparable'
      : '**sample sizes differ** (run ' + rm.sessions + ' sessions/' + rm.calls + ' calls vs baseline ' + bm?.sessions + '/' + bm?.calls + ') — **all absolute token deltas below are confounded by sample size and MUST NOT be read as optimization effect**'
    : 'no baseline'}`);
  L.push('');
  L.push('Structural metrics (machine share / JSON chars / heading adoption / stale-marker absence) are per-prompt and cross-demand comparable. Token totals are NOT: they scale with session count, task complexity and model. Use them only as capacity context, never as gain evidence.');
  L.push('');
  L.push('`first action message chars` is the first user message only (the action line such as `## 续跑`). It is **not** the whole delivered prompt: the system prompt, the system-reminder and the retained card snapshot are measured separately (task session max prompt chars / orchestration max prompt chars).');
  L.push('');
  L.push(`Sample coverage: ${rm.sessions} sessions = ${rm.taskSessions} task sessions + ${rm.orchestrationSessions} orchestration session(s). Orchestration sessions carry the V prompt (largest single prompt in a chain); excluding them hides its volume and its JSON share.`);
  L.push('');
  L.push('## 1. Token economy (absolute totals — sample-size dependent, NOT gain evidence)');
  L.push('');
  L.push('| metric | run | baseline | delta |');
  L.push('|---|---:|---:|---:|');
  const rows: Array<[string, number | null, number | null]> = [
    ['sessions', rm.sessions, bm?.sessions ?? null],
    ['orchestration sessions', rm.orchestrationSessions, bm?.orchestrationSessions ?? null],
    ['model calls', rm.calls, bm?.calls ?? null],
    ['input tokens (total)', rm.inputTotal, bm?.inputTotal ?? null],
    ['output tokens (total)', rm.outTotal, bm?.outTotal ?? null],
    ['cache-read tokens (total)', rm.cachedTotal, bm?.cachedTotal ?? null],
    ['cache-read samples', rm.cacheCallSamples, bm?.cacheCallSamples ?? null],
    ['cache hit ratio', rm.cacheHitRatio, bm?.cacheHitRatio ?? null],
    ['input per call (total/call)', rm.calls ? Math.round(rm.inputTotal / rm.calls) : null, bm?.calls ? Math.round(bm.inputTotal / bm.calls) : null],
  ];
  for (const [name, r, b] of rows) {
    if (name === 'cache hit ratio') L.push(`| ${name} | ${pct(r)} | ${pct(b)} | ${delta(r, b)} |`);
    else L.push(`| ${name} | ${fmt(r)} | ${fmt(b)} | ${delta(r, b)} |`);
  }
  L.push('');
  L.push('## 2. Prompt hygiene (delivered user messages)');
  L.push('');
  L.push('| metric | run | baseline | delta |');
  L.push('|---|---:|---:|---:|');
  const hy: Array<[string, number | null, number | null]> = [
    ['first action message chars (median)', median(rm.firstPromptChars), bm ? median(bm.firstPromptChars) : null],
    ['machine share (median)', median(rm.machineShare), bm ? median(bm.machineShare) : null],
    ['machine share (max)', rm.machineShare.length ? Math.max(...rm.machineShare) : null, bm?.machineShare.length ? Math.max(...bm.machineShare) : null],
    ['JSON fragment chars (total)', rm.jsonChars, bm?.jsonChars ?? null],
    ['max line chars', rm.maxLine, bm?.maxLine ?? null],
    ['task sessions max prompt chars', rm.byClass.task.maxPromptChars, bm?.byClass.task.maxPromptChars ?? null],
    ['orchestration max prompt chars', rm.byClass.orchestration.maxPromptChars, bm?.byClass.orchestration.maxPromptChars ?? null],
    ['sessions with new four headings', rm.newHeadingSessions, bm?.newHeadingSessions ?? null],
    ['sessions with stale markers', rm.staleMarkerSessions, bm?.staleMarkerSessions ?? null],
  ];
  for (const [name, r, b] of hy) {
    if (name.startsWith('machine share')) L.push(`| ${name} | ${pct(r)} | ${pct(b)} | ${delta(r, b)} |`);
    else L.push(`| ${name} | ${fmt(r)} | ${fmt(b)} | ${delta(r, b)} |`);
  }
  L.push('');
  L.push('## 3. Quality (task events + tool-layer outcomes read from the session transcript)');
  L.push('');
  L.push('Tool-layer failures are read from the transcript (`tool/call` + `tool/result`): a rejected tool call never reaches the kanban event log, so `task/completion-rejected` alone understates them. `completed/created` is a task completion ratio — it is **not** a one-pass rate.');
  L.push('');
  L.push('| metric | run | baseline | delta |');
  L.push('|---|---:|---:|---:|');
  const q: Array<[string, number | null, number | null]> = [
    ['tasks created', rm.created, bm?.created ?? null],
    ['tasks completed', rm.completed, bm?.completed ?? null],
    ['completion rejected (events)', rm.rejected, bm?.rejected ?? null],
    ['blocked', rm.blocked, bm?.blocked ?? null],
    ['kanban_complete calls (transcript)', rm.completionCalls, bm?.completionCalls ?? null],
    ['completionToolFailures (tool-layer, isError=true)', rm.completionToolFailures, bm?.completionToolFailures ?? null],
    ['completionPreflightFailures (ok=false, isError=false)', rm.completionPreflightFailures, bm?.completionPreflightFailures ?? null],
    ['completion failures total (tool-layer + preflight)', rm.completionFailuresTotal, bm?.completionFailuresTotal ?? null],
    ['completion failure rate (total / kanban_complete calls)', rm.completionToolFailureRate, bm?.completionToolFailureRate ?? null],
    ['tool calls (transcript)', rm.toolCalls, bm?.toolCalls ?? null],
    ['tool errors (transcript, isError)', rm.toolErrors, bm?.toolErrors ?? null],
    ['toolErrorRate (tool errors / tool calls)', rm.toolErrorRate, bm?.toolErrorRate ?? null],
    ['task completion ratio (completed/created, not a one-pass rate)', rm.created ? rm.completed / rm.created : null, bm?.created ? bm.completed / bm.created : null],
  ];
  for (const [name, r, b] of q) {
    if (/rate|ratio/i.test(name)) L.push(`| ${name} | ${pct(r)} | ${pct(b)} | ${delta(r, b)} |`);
    else L.push(`| ${name} | ${fmt(r)} | ${fmt(b)} | ${delta(r, b)} |`);
  }
  L.push('');
  if (rm.completionFailuresTotal === null) {
    L.push('Transcript breakdown: n/a (incomplete tool or preflight data).');
  } else {
  L.push('### 3.1 Tool-layer breakdown by session class');
  L.push('');
  L.push('| class | sessions | tool calls | tool errors | toolErrorRate | kanban_complete calls | completionToolFailures (isError) | completionPreflightFailures (ok=false) | completion failures total | completion failure rate | max prompt chars |');
  L.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const [name, bucket] of [['task sessions', rm.byClass.task], ['orchestration sessions', rm.byClass.orchestration]] as const) {
    L.push(`| ${name} | ${bucket.sessions} | ${bucket.toolCalls} | ${bucket.toolErrors} | ${pct(bucket.toolErrorRate)} | ${bucket.completionCalls} | ${bucket.completionToolFailures} | ${bucket.completionPreflightFailures} | ${bucket.completionFailuresTotal} | ${pct(bucket.completionToolFailureRate)} | ${fmt(bucket.maxPromptChars)} |`);
  }
  L.push('');
  L.push('`completionToolFailures` counts only `isError=true` tool results (the tool itself refused). `completionPreflightFailures` counts `isError=false` results whose payload is `ok=false` (the validation layer refused). The completion failure rate is `(tool-layer + preflight) / kanban_complete calls`; `toolErrorRate` is strictly `isError / tool calls`.');
  L.push('');
  L.push('### 3.2 Sample scope: five role cards vs five cards + V orchestration');
  L.push('');
  L.push('The five-card reference chain comprises P/W2/D/DT/W3. Counts reflect the selected sessions.');
  L.push('');
  L.push('| scope | sessions | tool calls | tool errors | toolErrorRate | kanban_complete calls | completionToolFailures | completionPreflightFailures | completion failures total | completion failure rate | max prompt chars | JSON share |');
  L.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  const scopeRows: Array<[string, ToolLayerClass]> = [
    ['five role cards only', rm.byClass.task],
    ['five role cards + V', {
      ...rm.byClass.task,
      sessions: rm.sessions,
      toolCalls: rm.toolCalls ?? rm.byClass.task.toolCalls,
      toolErrors: rm.toolErrors ?? rm.byClass.task.toolErrors,
      toolErrorRate: rm.toolErrorRate,
      completionCalls: rm.completionCalls,
      completionToolFailures: rm.completionToolFailures ?? rm.byClass.task.completionToolFailures,
      completionPreflightFailures: rm.completionPreflightFailures ?? rm.byClass.task.completionPreflightFailures,
      completionFailuresTotal: rm.completionFailuresTotal ?? rm.byClass.task.completionFailuresTotal,
      completionToolFailureRate: rm.completionToolFailureRate,
      maxPromptChars: rm.maxPromptChars,
      promptChars: rm.byClass.task.promptChars + rm.byClass.orchestration.promptChars,
      jsonChars: rm.byClass.task.jsonChars + rm.byClass.orchestration.jsonChars,
      jsonShare: (rm.byClass.task.promptChars + rm.byClass.orchestration.promptChars) > 0
        ? (rm.byClass.task.jsonChars + rm.byClass.orchestration.jsonChars)
          / (rm.byClass.task.promptChars + rm.byClass.orchestration.promptChars)
        : null,
    }],
  ];
  for (const [name, bucket] of scopeRows) {
    L.push(`| ${name} | ${bucket.sessions} | ${bucket.toolCalls} | ${bucket.toolErrors} | ${pct(bucket.toolErrorRate)} | ${bucket.completionCalls} | ${bucket.completionToolFailures} | ${bucket.completionPreflightFailures} | ${bucket.completionFailuresTotal} | ${pct(bucket.completionToolFailureRate)} | ${fmt(bucket.maxPromptChars)} | ${pct(bucket.jsonShare)} |`);
  }
  L.push('');
  L.push(`V orchestration prompt volume: ${rm.byClass.orchestration.sessions} session(s), max prompt ${fmt(rm.byClass.orchestration.maxPromptChars)} chars, JSON share ${pct(rm.byClass.orchestration.jsonShare)}. §5.3 uses this ratio to decide whether the V JSON projection is worth building.`);
  L.push('');
  }
  L.push('## Source warnings');
  L.push('');
  L.push('Warnings are scope-local: a warning attached to the baseline artifact says nothing about the run artifact.');
  L.push('');
  const runWarnings = scopedWarnings('run artifact', run.warnings, run.promptUsage.length);
  const baselineWarnings = baseline ? scopedWarnings('baseline artifact', baseline.warnings, baseline.promptUsage.length) : [];
  for (const w of runWarnings) L.push(`- ${w}`);
  for (const w of baselineWarnings) L.push(`- ${w}`);
  if (!runWarnings.length && !baselineWarnings.length) L.push('- none');
  L.push('');
  return L.join('\n') + '\n';
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const run = readArtifact(args.run);
  const baseline = args.baseline ? readArtifact(args.baseline) : undefined;
  const rm = compute(run);
  const bm = baseline ? compute(baseline) : undefined;

  const out = resolve(args.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, renderReport(run, baseline, args), 'utf8');
  console.log(JSON.stringify({
    out,
    runSessions: rm.sessions,
    orchestrationSessions: rm.orchestrationSessions,
    baselineSessions: bm?.sessions ?? 0,
    toolCalls: rm.toolCalls,
    toolErrors: rm.toolErrors,
    toolErrorRate: rm.toolErrorRate,
    completionCalls: rm.completionCalls,
    completionToolFailures: rm.completionToolFailures,
    completionPreflightFailures: rm.completionPreflightFailures,
    completionFailuresTotal: rm.completionFailuresTotal,
    completionFailureRate: rm.completionToolFailureRate,
    comparability: baseline
      ? (rm.sessions === bm?.sessions && rm.calls === bm?.calls ? 'sample-matched-parity-unverified' : 'sample-mismatched-token-deltas-confounded')
      : 'no-baseline',
    gainClaimedFor: baseline && rm.sessions === bm?.sessions && rm.calls === bm?.calls ? 'structural-metrics-only' : 'none',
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
