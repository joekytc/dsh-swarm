/**
 * Prompt benchmark report — compares collected artifacts across three classes:
 *   1. token economy   — input / cached / out per call and per round
 *   2. prompt hygiene  — delivered prompt chars, machine share, JSON fragments, stale headings
 *   3. quality         — completion-rejected / blocked / rework / completion rate
 *
 * Every number comes from prompt-benchmark-collect.mts artifacts (real sessions/events/log).
 * The report refuses to claim a "gain" when the baseline has no comparable metric.
 *
 * Usage:
 *   vite-node scripts/prompt-benchmark-report.mts --run=benchmarks/run.json [--baseline=benchmarks/pre.json] [--out=docs/bench.md]
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

interface Artifact {
  schema: string;
  generatedAt: string;
  filter: { from: string; to: string; chain?: string; task?: string; baseline: boolean };
  sessions: Array<{
    sessionId: string; taskIds: string[]; createdAt: number;
    prompts: Array<{ seq: number; role: string; chars: number; bytes: number; head: string; text: string }>;
    usage: Array<{ seq: number; input: number; out: number; cached: number | null; cacheWrite: number | null }>;
    toolNames: string[]; completionCalls: number;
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

function readArtifact(path: string): Artifact {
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

interface Metrics {
  sessions: number;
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
  newHeadingSessions: number;
  staleMarkerSessions: number;
  completionCalls: number;
  rejected: number;
  blocked: number;
  completed: number;
  created: number;
}

function compute(a: Artifact): Metrics {
  let calls = 0, inputTotal = 0, outTotal = 0, cachedTotal = 0, cacheCallSamples = 0;
  for (const s of a.sessions) {
    for (const u of s.usage) {
      calls++; inputTotal += u.input; outTotal += u.out;
      if (u.cached !== null) { cachedTotal += u.cached; cacheCallSamples++; }
    }
  }
  const firstPromptChars = a.sessions.map(s => s.prompts.find(p => p.role === 'user')?.chars ?? 0).filter(n => n > 0);
  let jsonChars = 0, maxLine = 0, newHeadingSessions = 0, staleMarkerSessions = 0;
  const machineShare: number[] = [];
  for (const s of a.sessions) {
    for (const p of s.prompts) {
      if (p.role !== 'user') continue;
      const m = machineOf(p.text);
      jsonChars += m.jsonChars;
      maxLine = Math.max(maxLine, m.maxLine);
      machineShare.push(m.machineShare);
      if (NEW_HEADINGS.some(h => p.text.includes(h))) newHeadingSessions++;
      if (STALE_MARKERS.some(h => p.text.includes(h))) staleMarkerSessions++;
    }
  }
  const count = (kind: string): number => a.events.filter(e => e.kind === kind).length;
  return {
    sessions: a.sessions.length, calls, inputTotal, outTotal, cachedTotal, cacheCallSamples,
    cacheHitRatio: cacheCallSamples ? cachedTotal / (cachedTotal + inputTotal) : null,
    firstPromptChars, machineShare, jsonChars, maxLine,
    newHeadingSessions, staleMarkerSessions,
    completionCalls: a.sessions.reduce((n, s) => n + s.completionCalls, 0),
    rejected: count('task/completion-rejected'), blocked: count('task/blocked'),
    completed: count('task/completed'), created: count('task/created'),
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

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const run = readArtifact(args.run);
  const baseline = args.baseline ? readArtifact(args.baseline) : undefined;
  const rm = compute(run);
  const bm = baseline ? compute(baseline) : undefined;

  const L: string[] = [];
  L.push('# Prompt benchmark report');
  L.push('');
  L.push(`Generated: ${new Date().toISOString()}`);
  L.push(`Run artifact: \`${args.run}\` (${run.filter.chain ?? run.filter.task ?? 'window'}, ${run.generatedAt})`);
  L.push(`Baseline artifact: ${baseline ? `\`${args.baseline}\` (${baseline.generatedAt})` : 'none — gains are **not** claimed'}`);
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
  L.push('## 1. Token economy (absolute totals — sample-size dependent, NOT gain evidence)');
  L.push('');
  L.push('| metric | run | baseline | delta |');
  L.push('|---|---:|---:|---:|');
  const rows: Array<[string, number | null, number | null]> = [
    ['sessions', rm.sessions, bm?.sessions ?? null],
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
    ['first prompt chars (median)', median(rm.firstPromptChars), bm ? median(bm.firstPromptChars) : null],
    ['machine share (median)', median(rm.machineShare), bm ? median(bm.machineShare) : null],
    ['machine share (max)', rm.machineShare.length ? Math.max(...rm.machineShare) : null, bm?.machineShare.length ? Math.max(...bm.machineShare) : null],
    ['JSON fragment chars (total)', rm.jsonChars, bm?.jsonChars ?? null],
    ['max line chars', rm.maxLine, bm?.maxLine ?? null],
    ['sessions with new four headings', rm.newHeadingSessions, bm?.newHeadingSessions ?? null],
    ['sessions with stale markers', rm.staleMarkerSessions, bm?.staleMarkerSessions ?? null],
  ];
  for (const [name, r, b] of hy) {
    if (name.startsWith('machine share')) L.push(`| ${name} | ${pct(r)} | ${pct(b)} | ${delta(r, b)} |`);
    else L.push(`| ${name} | ${fmt(r)} | ${fmt(b)} | ${delta(r, b)} |`);
  }
  L.push('');
  L.push('## 3. Quality (kanban events)');
  L.push('');
  L.push('| metric | run | baseline | delta |');
  L.push('|---|---:|---:|---:|');
  const q: Array<[string, number | null, number | null]> = [
    ['tasks created', rm.created, bm?.created ?? null],
    ['tasks completed', rm.completed, bm?.completed ?? null],
    ['completion rejected', rm.rejected, bm?.rejected ?? null],
    ['blocked', rm.blocked, bm?.blocked ?? null],
    ['kanban_complete calls', rm.completionCalls, bm?.completionCalls ?? null],
    ['one-pass rate (completed/created)', rm.created ? rm.completed / rm.created : null, bm?.created ? bm.completed / bm.created : null],
  ];
  for (const [name, r, b] of q) {
    if (name.startsWith('one-pass')) L.push(`| ${name} | ${pct(r)} | ${pct(b)} | ${delta(r, b)} |`);
    else L.push(`| ${name} | ${fmt(r)} | ${fmt(b)} | ${delta(r, b)} |`);
  }
  L.push('');
  L.push('## Source warnings');
  L.push('');
  for (const w of [...run.warnings, ...(baseline?.warnings ?? [])]) L.push(`- ${w}`);
  if (!run.warnings.length && !baseline?.warnings.length) L.push('- none');

  const out = resolve(args.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, L.join('\n') + '\n', 'utf8');
  console.log(JSON.stringify({
    out, runSessions: rm.sessions, baselineSessions: bm?.sessions ?? 0,
    comparability: baseline ? (comparable ? 'sample-matched-parity-unverified' : 'sample-mismatched-token-deltas-confounded') : 'no-baseline',
    gainClaimedFor: comparable ? 'structural-metrics-only' : 'none',
  }, null, 2));
}

main();
