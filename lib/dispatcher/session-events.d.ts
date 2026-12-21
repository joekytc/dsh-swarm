/**
 * 会话事件条目统一读取助手：
 * 0.1.2（DSH-0.1.2-A4-03）起 Session.events getter 已移除——宿主新读取面是
 * `session.seq`（日志长度）+ `session.snapshotEvents(fromSeq?, toSeqExclusive?)`。
 * 事件条目形态（落盘与快照一致）为 { type, seq, time, data: { ... } }（append 时
 * name/arguments 位于 e.data 下而非顶层）。
 * 本助手兼容两种形态（顶层展开 / data 嵌套），供 v-orchestrator / agent-runner / chain-auditor
 * 等所有消费点使用（先 snapshotEvents()、无则回退 events、再 []），避免逐个踩 `e.name 取不到` 的坑。
 */
/** 取事件类型（如 'tool/call'）。 */
export declare function eventType(e: {
    type?: unknown;
    data?: {
        type?: unknown;
    };
}): string | undefined;
/** 取工具调用名（如 'kanban_complete' / 'bash' / 'kanban_create'）。 */
export declare function toolName(e: unknown): string | undefined;
/** 取工具调用参数对象（兼容 JSON 字符串 / 对象两种落盘形态）。 */
export declare function toolArgs(e: unknown): Record<string, unknown>;
/** Why a tool call did not produce the expected effect.
 *  A session can fail a step in different ways and they need different
 *  owners: the tool refused (the server answered), the model never called it
 *  (sampling noise), or the outcome cannot be read. */
export type ToolCallOutcome = {
    kind: 'tool-rejected';
    failures: {
        name: string;
        detail: string;
    }[];
} | {
    kind: 'no-tool-call';
} | {
    kind: 'unknown';
};
/** Why the stage card was not created.
 *  Each cause has a different owner: a missing parent delivery waits for the
 *  fact to arrive, a refused tool is a server answer, a missing call is
 *  sampling noise, a missing session is a host fault and an unreadable
 *  receipt means the card may already exist and has to be reconciled. */
export type CreateFailureCause = {
    kind: 'parent-not-delivered';
    detail: string;
} | {
    kind: 'no-session';
    detail: string;
} | {
    kind: 'host-session-mismatch';
    detail: string;
} | {
    kind: 'runtime-error';
    detail: string;
} | {
    kind: 'tool-rejected';
    detail: string;
} | {
    kind: 'no-tool-call';
    detail: string;
} | {
    kind: 'receipt-unknown';
    detail: string;
};
/** Name the single reason a stage card was not created.
 *
 *  The retry budget is unchanged; only the diagnosis becomes specific, so
 *  the responsible party can be named instead of guessing. */
export declare function classifyCreateFailure(input: {
    hasSession: boolean;
    outcome: ToolCallOutcome;
    turnError?: {
        code?: string | null;
        message?: string | null;
    } | null;
}): CreateFailureCause;
/** Classify how the named tools behaved in one session.
 *  Only the named tools count: a session may call other tools successfully
 *  while the step's own tool was never reached. */
export declare function toolCallOutcome(events: readonly unknown[], names: ReadonlySet<string>): ToolCallOutcome;
/** run_code 派发子调用事件名（start 与完成两种）新旧宿主双名集合：
 *  旧宿主会话落盘为 tool/code-dispatch-start / tool/code-dispatch；
 *  宿主 V3+ 会话格式改名为 tool/ptc-dispatch-start / tool/ptc-dispatch。
 *  消费方（链审计器按派发子调用判定 run_code 实际写行为）双名等价命中，勿散落硬编码。 */
export declare const RUN_CODE_DISPATCH_EVENT_TYPES: ReadonlySet<string>;
/** 该事件是否为 run_code 派发子调用事件（start 或完成，新旧事件名皆认）。 */
export declare function isRunCodeDispatchEvent(e: unknown): boolean;
/** 取 assistant 消息的网关缓存回放标记（replayState.response.responseModel，如 'from-cache'）。
 *  非 assistant/message 或无标记返回 null。2026-09-04：远程网关回复缓存整包回放时由 SSE
 *  id/model 字段透传（dsh 纯透传），插件侧据此识别缓存劫持零产出。兼容落盘（data.message）
 *  与 live 内存（顶层 message）两种形态。 */
export declare function replayModel(e: unknown): string | null;
/** 网关合成拒答/缓存回放标记集（usage 全 0，非真实模型输出）：
 *  - from-cache：Higress 语义缓存命中（网关侧可用请求头 x-higress-skip-ai-cache: on 跳过，2026-09-22 网关团队确认）
 *  - from-security-guard：安全护栏合成拒答（销服一体 W2 卡会话 5 例实证，responseId 可供网关审计）
 *  角色会话拿到合成文本会当结论空闲退出（protocol_violation 源头之一），必须识别。 */
export declare const GUARD_SYNTH_REPLAY_MODELS: ReadonlySet<string>;
/** 该事件是否为网关合成拒答/缓存回放的 assistant 消息（判定与标记集单一事实源）。 */
export declare function isGuardSynthesizedReply(e: unknown): boolean;
/** turn/end 结束原因（区分「环境错误秒退」与「角色正常收敛」的单一读取点）：
 *  落盘形态 {"type":"turn/end","seq":N,"data":{"turn":T,"reason":{"kind":"completed"} |
 *  {"kind":"error","error":{"code":"UNKNOWN_MODEL","message":"…"}}}}；
 *  live 顶层展开形态经顶层 turn/reason 兜底兼容。非 turn/end 或 reason 不可读 → null。 */
export interface TurnEndInfo {
    turn: number;
    kind: string;
    code: string | null;
    message: string | null;
    cancellationSource?: string;
}
export declare function turnEndOf(e: unknown): TurnEndInfo | null;
/** 会话内最后一次 agent-preset/selected 的 preset id（如 'kanban-w'）；无该事件返回 null。 */
export declare function agentPresetSelected(events: ReadonlyArray<unknown>): string | null;
/** 本轮增量（seq > fromSeq）内最后一轮 turn/end——拒答重试会产生第二轮，取 seq 最大者。
 *  无 turn/end（测试桩/宿主变体）→ null，调用方按「无轮信息」回退原判据，不改变既有行为。 */
export declare function lastTurnEnd(events: ReadonlyArray<unknown>, fromSeq: number): TurnEndInfo | null;
/** 单次模型调用累计的 token 用量。宿主 TokenUsage 口径（dsh-llm）：
 *  `inputTokens` 只计**未缓存**输入，缓存命中单列 `cacheReadTokens`/`cacheWriteTokens`，
 *  三者互斥：已报告输入量 = input + cached + cacheWrite。
 *  样本数区分未报告、部分报告和全部报告；网关合成回复不计入模型样本。 */
export interface TurnUsage {
    calls: number;
    input: number;
    cached: number;
    cacheWrite: number;
    out: number;
    cacheReadSamples: number;
    cacheWriteSamples: number;
}
/** 汇总 seq > fromSeq 的 assistant/message 用量（本轮增量）。
 *  无 usage 的宿主/测试桩返回 calls=0 且各字段 0，调用方据此判定「无采样」而不是当 0 命中。 */
export declare function sumTurnUsage(events: ReadonlyArray<unknown>, fromSeq: number): TurnUsage;
