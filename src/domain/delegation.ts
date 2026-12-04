// src/domain/delegation.ts
/** D 交卡 delegation 留痕的纯函数解析、严格校验与呈现（零 IO、零 DSH 依赖）。
 * 两层校验：L1 工具层 schema（kanban-tools.ts 声明 delegation 对象形态，结构错在工具边界被拒），
 * L2 领域层 validateDelegation（本文件：值域/语义，含 schema 无法表达的非负下界与未声明键）。
 * 语义：delegation 可选——D 卡不带它 → 缺省合法；一旦提供即严格校验（fail-closed，不静默忽略）。
 * 留痕只留痕不阻断：DT 评审时核对父卡声明的 delegation，产出 review/evidence-check 汇总条目
 * 供人工抽查，不改评审 verdict、不抛错。
 * schema 单点封装：delegation 形态调整只改 validateDelegation（parseDelegation 复用其裁决）。 */

/** D 交卡声明的派工规模：实现包数与派出的子代理数，可选说明原因。 */
export interface DelegationTrace { packages: number; subagents: number; reason?: string }

/** 允许的 delegation 键（未声明键一律打回，与工具层 additionalProperties:false 对齐）。 */
export const DELEGATION_KEYS = ['packages', 'subagents', 'reason'] as const;

/** 值的类型描述（用于错误文案，区分 null/array 与原始 typeof）。 */
function describeType(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

/** 值的「类型 值」描述（供期望/实际对照，NaN/Infinity 亦可读）。 */
function describeValue(v: unknown): string {
  if (typeof v === 'string') return `string ${JSON.stringify(v)}`;
  if (typeof v === 'number') return `number ${String(v)}`;
  return describeType(v);
}

/** delegation 严格校验：返回违规清单（空数组 = 合法）。
 *  非对象 / 缺必填键 / 非整数或负数 / reason 非非空字符串 / 未声明键 —— 每条错误带字段路径与期望/实际。 */
export function validateDelegation(raw: unknown): string[] {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return [`delegation must be an object (got ${describeType(raw)})`];
  }
  const r = raw as Record<string, unknown>;
  const errs: string[] = [];
  for (const key of ['packages', 'subagents'] as const) {
    if (!(key in r)) { errs.push(`missing required property "delegation.${key}"`); continue; }
    const v = r[key];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
      errs.push(`delegation.${key} must be a non-negative integer (got ${describeValue(v)})`);
    }
  }
  if ('reason' in r) {
    const reason = r['reason'];
    if (typeof reason !== 'string' || !reason.trim()) {
      errs.push(`delegation.reason must be a non-empty string when present (got ${describeValue(reason)})`);
    }
  }
  for (const key of Object.keys(r)) {
    if (!(DELEGATION_KEYS as readonly string[]).includes(key)) {
      errs.push(`"delegation.${key}" is not a declared property (allowed: ${DELEGATION_KEYS.join(', ')})`);
    }
  }
  return errs;
}

/** delegation 结构校验（复用 validateDelegation 裁决）。非法/缺字段 → null（不猜）。 */
export function parseDelegation(raw: unknown): DelegationTrace | null {
  if (validateDelegation(raw).length > 0) return null;
  const r = raw as Record<string, unknown>;
  const packages = r['packages'] as number;
  const subagents = r['subagents'] as number;
  const reason = typeof r['reason'] === 'string' ? r['reason'] : undefined;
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

/** D 交卡 delegation 的 T12 形状摘要（总计划 v1.1 T12：packages/attempts/recovery/takeover）。 */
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
