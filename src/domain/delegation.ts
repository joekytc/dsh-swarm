// src/domain/delegation.ts
/** D 交卡 delegation 留痕的纯函数解析与呈现（零 IO、零 DSH 依赖）。
 * 只留痕不阻断：DT 评审时核对父卡（首评卡父卡=D 交卡，复审卡父卡=D 返工卡）声明的
 * delegation，产出 review/evidence-check 汇总条目供人工抽查，不改评审 verdict、不抛错。
 * schema 单点封装：delegation 形态调整只改 parseDelegation。 */

/** D 交卡声明的派工规模：实现包数与派出的子代理数，可选说明原因。 */
export interface DelegationTrace { packages: number; subagents: number; reason?: string }

/** delegation 结构校验（非负有限数）。非法或缺字段 → null（宁纵勿枉，不猜）。 */
export function parseDelegation(raw: unknown): DelegationTrace | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const packages = r['packages'];
  const subagents = r['subagents'];
  if (typeof packages !== 'number' || !Number.isFinite(packages) || packages < 0) return null;
  if (typeof subagents !== 'number' || !Number.isFinite(subagents) || subagents < 0) return null;
  const reason = typeof r['reason'] === 'string' && r['reason'].trim() ? r['reason'] : undefined;
  return reason === undefined ? { packages, subagents } : { packages, subagents, reason };
}

/** 父卡 delegation → 留痕条目（无任何可解析项 → 空数组，与既有 hook「静默不 emit」行为兼容）。
 *  state 沿用四态词（client/timeline-model.ts 与 README 按四态消费，不得新增态名）。本处借用的 differs
 *  仅表示「判定多包但未派子代理」，与证据不符语义不同，仅供人工抽查；detail 统一加 `delegation: ` 语义前缀。 */
export function delegationTraceResults(
  parents: ReadonlyArray<{ taskId: string; metadata: Record<string, unknown> }>,
): Array<{ title: string; severity: string; state: string; detail: string }> {
  const out: Array<{ title: string; severity: string; state: string; detail: string }> = [];
  for (const parent of parents) {
    const trace = parseDelegation(parent.metadata?.['delegation']);
    if (!trace) continue;
    const title = `子代理留痕（${parent.taskId}）`;
    const counts = `packages=${trace.packages}, subagents=${trace.subagents}`;
    if (trace.packages >= 2 && trace.subagents === 0) {
      out.push({ title, severity: 'info', state: 'differs', detail: `delegation: 判定多包但未派子代理，供人工抽查（不阻断）；${counts}` });
    } else if (trace.packages >= 2) {
      out.push({ title, severity: 'info', state: 'matches', detail: `delegation: 多包且已派子代理；${counts}` });
    } else if (trace.packages === 1) {
      out.push({ title, severity: 'info', state: 'matches', detail: `delegation: 单实现包，可亲自实现${trace.reason ? `：${trace.reason}` : ''}；${counts}` });
    } else {
      out.push({ title, severity: 'info', state: 'matches', detail: `delegation: 包数未达多包判定，可亲自实现；${counts}` });
    }
  }
  return out;
}
