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
