/** D 交卡 delegation 留痕的纯函数解析与呈现（零 IO、零 DSH 依赖）。
 * 只留痕不阻断：DT 评审时核对父卡（首评卡父卡=D 交卡，复审卡父卡=D 返工卡）声明的
 * delegation，产出 review/evidence-check 汇总条目供人工抽查，不改评审 verdict、不抛错。
 * schema 单点封装：delegation 形态调整只改 parseDelegation。 */
/** D 交卡声明的派工规模：实现包数与派出的子代理数，可选说明原因。 */
export interface DelegationTrace {
    packages: number;
    subagents: number;
    reason?: string;
}
/** delegation 结构校验（非负有限数）。非法或缺字段 → null（宁纵勿枉，不猜）。 */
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
