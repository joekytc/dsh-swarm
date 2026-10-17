// src/services/evidence-replay.ts
/** DT 评审证据三级核验编排（PR2）：L1 缺证标记 → L2 纸面核对（零执行）→ L3 重放（默认关，非沙箱）。
 * 非阻塞：任何结果只返回留痕数据，不改 verdict、不 throw。
 * 2026-10-17 E9：L3 重放**与执行闸共用一套执行器**（`shell-runner.runTddCommand` + 宿主 ShellExecutor），
 * 本文件不再自建 spawn（原 runReplayCommand/runReplayCommands 已删）；执行器不可用（`exec === null`）或
 * 判 env（环境类）→ `could-not-replay` 留痕，不阻断。
 * replay 特有安全门（allowPrefixes 前缀白名单 + forbidden 子串黑名单）留在本层**先校验**，不下沉到执行器
 * （执行器只管执行，白名单是重放路径自己的授权面）。 */
import { isAllowedCommand, paperCheck, parseIssueEvidence, type EvidenceState } from '../domain/evidence-check.js';
import { runTddCommand, type ShellRunExec, type ShellRunOutcome } from './shell-runner.js';

export interface EvidenceCheckResult { title: string; severity: string; state: EvidenceState; detail: string }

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
  /** 注入执行器（shell-runner 的 ShellRunExec，生产由 `shellExecFrom(ctx)` 提供）；null/缺省=不可用。 */
  exec?: ShellRunExec | null;
}

export async function checkIssueEvidence(input: { issues: unknown } & ReplayCfg): Promise<EvidenceCheckResult[]> {
  const list = Array.isArray(input.issues) ? (input.issues as unknown[]) : [];
  const forbidden = input.forbidden ?? ['rm -rf /', 'git push'];
  const out: EvidenceCheckResult[] = [];
  const replayResults = new Map<string, ShellRunOutcome>();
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
    if (forbidden.some((f) => ev.command.includes(f))) {
      out.push({ title, severity, state: 'could-not-replay', detail: `replay FORBIDDEN: 黑名单命中（纵深防御，不执行）— needs-human` });
      continue;
    }
    if (!input.worktreeDir) {
      out.push({ title, severity, state: 'could-not-replay', detail: 'no target worktree resolved' });
      continue;
    }
    if (!input.exec) {
      out.push({ title, severity, state: 'could-not-replay', detail: 'replay executor unavailable（宿主 shell 执行器不可用）— needs-human' });
      continue;
    }
    const replayKey = JSON.stringify([input.worktreeDir, ev.command]);
    let run = replayResults.get(replayKey);
    if (!run) {
      run = await runTddCommand(
        { exec: input.exec, timeoutMs: input.timeoutMs },
        { command: ev.command, workdir: input.worktreeDir },
      );
      replayResults.set(replayKey, run);
    }
    // 环境类（超时、无退出码且无信号、执行器基础设施异常）≠ 假证据——归 could-not-replay；
    // 命令找不到等非零退出仍是真实执行结果，与声明不符时判 differs。
    if (run.kind === 'env') {
      out.push({ title, severity, state: 'could-not-replay', detail: `replay env（timedOut=${run.timedOut}）: ${run.reason} — needs-human` });
      continue;
    }
    out.push(!run.signal && run.exitCode !== null && run.exitCode === ev.exit
      ? { title, severity, state: 'matches', detail: `replay confirmed exit ${run.exitCode}` }
      : { title, severity, state: 'differs', detail: run.signal
        ? `replay terminated by signal ${run.signal} (exit=${run.exitCode}); claimed ${ev.exit} — 假证据疑点，needs-human`
        : `replay exit=${run.exitCode} ≠ claimed ${ev.exit} — 假证据疑点，needs-human` });
  }
  return out;
}
