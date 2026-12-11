// src/domain/delegation.ts
/** D 交卡 delegation 留痕的纯函数解析与呈现（零 IO、零 DSH 依赖）。
 *  形状固定为总计划 v1.1 T12 的 packages/attempts/recovery/takeover；
 *  结构由共享 role contract 校验，本文件只读取计数供 DT 评审人工抽查，不产出 verdict。 */

/** D 交卡 delegation 的 T12 形状摘要。 */
export interface DelegationT12Summary {
  packageCount: number;
  completedAttempts: number;
  takeover: boolean;
}

/**
 * Read the T12 delegation shape without judging it.
 *
 * The shape itself is validated by the shared role contract at the D completion
 * receiver; this reader only extracts the counts the non-blocking review trace
 * needs. A malformed delegation yields null rather than a guessed value.
 */
export function parseDelegationT12(raw: unknown): DelegationT12Summary | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (!Array.isArray(value['packages'])) return null;
  const attempts = value['attempts'];
  if (!Array.isArray(attempts)) return null;
  const takeover = value['takeover'];
  const takeoverStatus = typeof takeover === 'object' && takeover !== null && !Array.isArray(takeover)
    ? (takeover as Record<string, unknown>)['status'] : undefined;
  if (takeoverStatus !== 'not-taken-over' && takeoverStatus !== 'taken-over') return null;
  const completedAttempts = attempts.filter(entry =>
    typeof entry === 'object' && entry !== null && !Array.isArray(entry)
    && (entry as Record<string, unknown>)['status'] === 'completed').length;
  return {
    packageCount: value['packages'].length,
    completedAttempts,
    takeover: takeoverStatus === 'taken-over',
  };
}

/**
 * The DT review trace for a v2 D delivery.
 *
 * Still trace-only: the accept/reject judgement belongs to the D completion
 * receiver and the DT review itself. This entry exists so a reviewer can see
 * the declared package boundaries, how many child agents actually completed,
 * and whether D took over — never to fabricate a verdict.
 */
export function delegationT12TraceResults(
  parents: ReadonlyArray<{ taskId: string; metadata: Record<string, unknown> }>,
): Array<{ title: string; severity: string; state: string; detail: string }> {
  const out: Array<{ title: string; severity: string; state: string; detail: string }> = [];
  for (const parent of parents) {
    const summary = parseDelegationT12(parent.metadata?.['delegation']);
    if (!summary) continue;
    const title = `子代理留痕（${parent.taskId}）`;
    const counts = `packages=${summary.packageCount}, completedAttempts=${summary.completedAttempts}, takeover=${summary.takeover}`;
    if (summary.packageCount >= 2 && summary.completedAttempts === 0 && !summary.takeover) {
      out.push({ title, severity: 'info', state: 'differs', detail: `delegation: 判定多包但无完成的子代理且无接手记录，供人工抽查（不阻断）；${counts}` });
    } else if (summary.takeover) {
      out.push({ title, severity: 'info', state: 'matches', detail: `delegation: 由 D 接手未完成包；${counts}` });
    } else if (summary.packageCount >= 2) {
      out.push({ title, severity: 'info', state: 'matches', detail: `delegation: 多包且有完成的子代理；${counts}` });
    } else {
      out.push({ title, severity: 'info', state: 'matches', detail: `delegation: 单实现包，可亲自实现；${counts}` });
    }
  }
  return out;
}
