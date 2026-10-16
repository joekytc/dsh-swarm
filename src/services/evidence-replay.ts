// src/services/evidence-replay.ts
/** DT 评审证据三级核验编排（PR2）：L1 缺证标记 → L2 纸面核对（零执行）→ L3 重放（默认关，非沙箱）。
 * 非阻塞：任何结果只返回留痕数据，不改 verdict、不 throw。
 * 2026-10-16：kanban_complete 闸已零执行（gate-runner 退役），执行器只服务本文件的 L3 证据重放
 * （`evidenceReplay.enabled` 默认关，且命令须过 allowPrefixes 白名单）——**与闸链路无关**。 */
import { spawn } from 'node:child_process';
import { isAllowedCommand, paperCheck, parseIssueEvidence, type EvidenceState } from '../domain/evidence-check.js';

export interface EvidenceCheckResult { title: string; severity: string; state: EvidenceState; detail: string }

/** 重放执行目标（仅证据重放使用；闸零执行，不再有 GateCommand 语义）。 */
interface ReplayCommand { command: string; cwd: string }
interface ReplayResult { command: string; exitCode: number | null; durationMs: number; output: string; truncated: boolean; timedOut?: boolean }
interface ReplayReport { ok: boolean; results: ReplayResult[]; failure?: { command: string; code: 'NONZERO' | 'TIMEOUT' | 'FORBIDDEN' | 'SPAWN_FAIL'; detail: string } }

const MAX_OUTPUT = 256 * 1024;
/** exit 后 close 迟迟不触发（如整组击杀失败、孙进程仍持管道）时的兜底 resolve 宽限 */
const EXIT_GRACE_MS = 1000;

/** 单条重放命令执行（spawn bash -c，超时按进程组 SIGKILL、输出截断）。 */
function runReplayCommand(cmd: ReplayCommand, timeoutMs: number): Promise<ReplayResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn('bash', ['-c', cmd.command], {
      cwd: cmd.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32', // 独立进程组：超时按组 SIGKILL，防孙进程持管道挂死
    });
    let out = '';
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let exitGrace: ReturnType<typeof setTimeout> | undefined;
    const finish = (exitCode: number | null, output: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (exitGrace !== undefined) clearTimeout(exitGrace);
      resolve({ command: cmd.command, exitCode, durationMs: Date.now() - started, output, truncated, timedOut });
    };
    const killGroup = () => {
      if (child.pid === undefined) { child.kill('SIGKILL'); return; }
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeoutMs);
    const collect = (chunk: Buffer) => {
      if (out.length >= MAX_OUTPUT) { truncated = true; return; }
      out += chunk.toString('utf8');
      if (out.length > MAX_OUTPUT) { out = out.slice(0, MAX_OUTPUT); truncated = true; }
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', (err) => { finish(null, String(err)); });
    child.on('exit', (code) => { exitGrace = setTimeout(() => finish(code, out), EXIT_GRACE_MS); });
    child.on('close', (code) => { finish(code, out); });
  });
}

/** 串行执行（任一失败即返回，后续不再执行）。 */
async function runReplayCommands(
  commands: ReplayCommand[],
  cfg: { timeoutMs: number; forbidden: string[] },
  run: typeof runReplayCommand = runReplayCommand,
): Promise<ReplayReport> {
  const results: ReplayResult[] = [];
  for (const cmd of commands) {
    if (cfg.forbidden.some((f) => cmd.command.includes(f))) {
      return { ok: false, results, failure: { command: cmd.command, code: 'FORBIDDEN', detail: '黑名单命中（纵深防御，不执行）' } };
    }
    const r = await run(cmd, cfg.timeoutMs);
    results.push({ command: r.command, exitCode: r.exitCode, durationMs: r.durationMs, output: r.output, truncated: r.truncated });
    if (r.timedOut) return { ok: false, results, failure: { command: r.command, code: 'TIMEOUT', detail: `超时（${cfg.timeoutMs}ms）` } };
    if (r.exitCode === null) return { ok: false, results, failure: { command: r.command, code: 'SPAWN_FAIL', detail: r.output } };
    if (r.exitCode !== 0) return { ok: false, results, failure: { command: r.command, code: 'NONZERO', detail: `退出码 ${r.exitCode}` } };
  }
  return { ok: true, results };
}

/** 沿父链找最近 execute 卡的 worktree_dir（重放 cwd=被评审代码所在处）。 */
export function resolveTargetWorktree(parents: Array<{ assignee: string; mode: string; metadata?: Record<string, unknown> }>): string | null {
  for (const p of parents) {
    if (p.assignee === 'd' && p.mode === 'execute') {
      const wt = p.metadata?.['worktree_dir'];
      if (typeof wt === 'string' && wt.trim()) return wt;
    }
  }
  return null;
}

interface ReplayCfg {
  replayEnabled: boolean;
  timeoutMs: number;
  allowPrefixes: string[];
  /** 黑名单子串预检（沿用 gates.forbidden 纵深，评审 Important：不得清空）。 */
  forbidden?: string[];
  worktreeDir: string | null;
  readFile: (p: string) => Promise<string | null>;
  run?: typeof runReplayCommand;
}

export async function checkIssueEvidence(input: { issues: unknown } & ReplayCfg): Promise<EvidenceCheckResult[]> {
  const list = Array.isArray(input.issues) ? (input.issues as unknown[]) : [];
  const forbidden = input.forbidden ?? ['rm -rf /', 'git push'];
  const out: EvidenceCheckResult[] = [];
  for (const rawIssue of list) {
    // 评审 Important：per-issue 容错——被核验者塞 null/标量元素不得让整批核验无痕消失
    if (typeof rawIssue !== 'object' || rawIssue === null) {
      out.push({ title: '(invalid issue entry)', severity: 'unknown', state: 'could-not-replay', detail: 'issues 数组含非对象元素 — needs-human 核对' });
      continue;
    }
    const issue = rawIssue as Record<string, unknown>;
    const title = String(issue['title'] ?? '(untitled)');
    const severity = String(issue['severity'] ?? 'low');
    const ev = parseIssueEvidence(issue['evidence']);
    if (!ev) {
      const serious = severity === 'critical' || severity === 'high';
      out.push(serious
        ? { title, severity, state: 'could-not-replay', detail: 'no evidence provided (critical/high) — needs-human 核对' }
        : { title, severity, state: 'not-provided', detail: 'no evidence attached' });
      continue;
    }
    // L2 纸面核对（零执行）
    let content: string | null = null;
    try { content = await input.readFile(ev.file); } catch { content = null; }
    const paper = paperCheck(content, ev.exit);
    if (paper === 'matches') { out.push({ title, severity, state: 'matches', detail: `paper check ok: ${ev.file}` }); continue; }
    // L3 重放（对不上才动用；默认关）
    if (!input.replayEnabled) {
      out.push({ title, severity, state: 'could-not-replay', detail: `paper ${paper}; replay disabled by config — needs-human` });
      continue;
    }
    if (!isAllowedCommand(ev.command, input.allowPrefixes)) {
      out.push({ title, severity, state: 'could-not-replay', detail: `command not allowlisted: ${ev.command}` });
      continue;
    }
    if (!input.worktreeDir) {
      out.push({ title, severity, state: 'could-not-replay', detail: 'no target worktree resolved' });
      continue;
    }
    const cmd: ReplayCommand = { command: ev.command, cwd: input.worktreeDir };
    const report: ReplayReport = await runReplayCommands([cmd], { timeoutMs: input.timeoutMs, forbidden }, input.run);
    // 评审 Important：TIMEOUT/SPAWN_FAIL/FORBIDDEN ≠ 假证据——超时/派生失败/黑名单命中落 could-not-replay，
    // 仅真实执行（含非零退出）与声明不符才判 differs（四态语义准确性）
    if (report.failure && report.failure.code !== 'NONZERO') {
      out.push({ title, severity, state: 'could-not-replay', detail: `replay ${report.failure.code}: ${report.failure.detail} — needs-human` });
      continue;
    }
    const rerun = report.results.at(-1)?.exitCode;
    out.push(rerun !== null && rerun === ev.exit
      ? { title, severity, state: 'matches', detail: `replay confirmed exit ${rerun}` }
      : { title, severity, state: 'differs', detail: `replay exit=${rerun} ≠ claimed ${ev.exit} — 假证据疑点，needs-human` });
  }
  return out;
}
