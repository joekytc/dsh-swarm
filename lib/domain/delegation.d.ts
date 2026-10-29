/** D 交卡 delegation 留痕的纯函数解析、严格校验与呈现（零 IO、零 DSH 依赖）。
 * 两层校验：L1 工具层 schema（kanban-tools.ts 声明 delegation 对象形态，结构错在工具边界被拒），
 * L2 领域层 validateDelegation（本文件：值域/语义，含 schema 无法表达的非负下界与未声明键）。
 * 语义：delegation 可选——D 卡不带它 → 缺省合法；一旦提供即严格校验（fail-closed，不静默忽略）。
 * 留痕只留痕不阻断：DT 评审时核对父卡声明的 delegation，产出 review/evidence-check 汇总条目
 * 供人工抽查，不改评审 verdict、不抛错。
 * schema 单点封装：delegation 形态调整只改 validateDelegation（parseDelegation 复用其裁决）。 */
/** D 交卡声明的派工规模：实现包数与派出的子代理数，可选说明原因。 */
export interface DelegationTrace {
    packages: number;
    subagents: number;
    reason?: string;
}
/** 允许的 delegation 键（未声明键一律打回，与工具层 additionalProperties:false 对齐）。 */
export declare const DELEGATION_KEYS: readonly ["packages", "subagents", "reason"];
/** delegation 严格校验：返回违规清单（空数组 = 合法）。
 *  非对象 / 缺必填键 / 非整数或负数 / reason 非非空字符串 / 未声明键 —— 每条错误带字段路径与期望/实际。 */
export declare function validateDelegation(raw: unknown): string[];
/** delegation 结构校验（复用 validateDelegation 裁决）。非法/缺字段 → null（不猜）。 */
export declare function parseDelegation(raw: unknown): DelegationTrace | null;
/** 父卡 delegation → 留痕条目（无任何可解析项 → 空数组，与既有 hook「静默不 emit」行为兼容）。
 *  state 沿用四态词（client/timeline-model.ts 与 README 按四态消费，不得新增态名）。本处借用的 differs
 *  仅表示「判定多包但未派子代理」，与证据不符语义不同，仅供人工抽查；detail 统一加 `delegation: ` 语义前缀。 */
export declare function delegationTraceResults(parents: ReadonlyArray<{
    taskId: string;
    metadata: Record<string, unknown>;
}>): Array<{
    title: string;
    severity: string;
    state: string;
    detail: string;
}>;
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
export declare function parseDelegationT12(raw: unknown): DelegationT12Summary | null;
/**
 * The DT review trace for a v2 D delivery.
 *
 * Still trace-only: the accept/reject judgement belongs to the D completion
 * receiver and the DT review itself. This entry exists so a reviewer can see
 * the declared package boundaries, how many child agents actually completed,
 * and whether D took over — never to fabricate a verdict.
 */
export declare function delegationT12TraceResults(parents: ReadonlyArray<{
    taskId: string;
    metadata: Record<string, unknown>;
}>): Array<{
    title: string;
    severity: string;
    state: string;
    detail: string;
}>;
