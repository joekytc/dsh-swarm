// src/domain/run-verdict.ts
/** Classify execution facts without trusting process output as infrastructure evidence.
 * Timeout or no exit/no signal means env; signals and every nonzero exit mean fail.
 * Output only supplements exit 0 with explicit failure markers. Executor rejection is
 * classified as env by the IO runner, which owns that infrastructure boundary. */

export type RunVerdictKind = 'pass' | 'fail' | 'env';

/** 一次执行的事实（与执行器实现无关）。 */
export interface RunFacts {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  /** stdout + stderr 合并后的输出文本（越完整越好；判据只看失败/环境标记）。 */
  output: string;
}

export interface RunVerdict { kind: RunVerdictKind; reason: string }

/** 失败标记（严格形态）：命中即视为"输出里有明确错误"。**只用于 `exitCode === 0` 的补充判据**
 *  （退出码非 0 时由退出码裁决），避免同一事实双重计数。
 *  形态刻意收窄，`0 failed` / `no errors` 天然不命中（`[1-9]\d*\s+failed\b` 排除 0 计数；
 *  `\b(?:FAIL|FAILED|Fatal)\b` 大小写敏感且不命中小写 `failed`/`errors`），
 *  故**不再需要"整行丢弃"的排除规则**——那种粗做法会把 `Tests  1 failed | 0 errors` 整行丢掉导致漏判。 */
export const RUN_FAIL_MARK_RE = /\[exit code:\s*[1-9]\d*\]|\b(?:FAIL|FAILED|Fatal)\b|[1-9]\d*\s+failed\b|^\s*(?:Error|error|AssertionError|panic|not ok)\b|✗/m;

/** Diagnostic text matcher retained for consumers; never used to classify infrastructure. */
export const RUN_ENV_MARK_RE = /command not found|(?:^|\s)(?:bash|sh|dash|zsh|ksh|env|exec)(?:\[\d+\])?:\s*\S[^\n]*no such file or directory/im;

/** 判据（顺序即优先级，见文件头）：超时 → 任意 signal → 无退出码且无 signal → 退出码非 0 → 退出码 0 的输出标记。 */
export function classifyRunVerdict(facts: RunFacts): RunVerdict {
  if (facts.timedOut === true)
    return { kind: 'env', reason: '命令超时被杀（环境类：不计 D 的账）' };
  const output = typeof facts.output === 'string' ? facts.output : '';
  if (facts.signal)
    return { kind: 'fail', reason: `进程被信号杀死：${facts.signal}` };
  if (facts.exitCode === null) {
    return { kind: 'env', reason: '执行器未返回结果（既无退出码也无信号，非 D 的错）——不计 D 的账' };
  }
  if (facts.exitCode !== 0) {
    return { kind: 'fail', reason: `退出码非 0：${facts.exitCode}` };
  }
  // 退出码 0 的补充判据：专抓"退出码 0 但输出有明确错误"（仅在 exit 0 时使用）
  const failHit = RUN_FAIL_MARK_RE.exec(output);
  if (failHit)
    return { kind: 'fail', reason: `退出码 0 但输出命中失败标记 '${failHit[0]}'` };
  return { kind: 'pass', reason: '退出码 0 且输出无失败标记' };
}
