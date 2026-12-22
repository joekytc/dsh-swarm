// src/dispatcher/session-events.ts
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
export function eventType(e: { type?: unknown; data?: { type?: unknown } }): string | undefined {
  const t = e?.type ?? e?.data?.type;
  return typeof t === 'string' ? t : undefined;
}

/** 取工具调用名（如 'kanban_complete' / 'bash' / 'kanban_create'）。 */
export function toolName(e: unknown): string | undefined {
  const rec = e as { name?: unknown; data?: { name?: unknown } } | null;
  const n = rec?.name ?? rec?.data?.name;
  return typeof n === 'string' ? n : undefined;
}

/** 取工具调用参数对象（兼容 JSON 字符串 / 对象两种落盘形态）。 */
export function toolArgs(e: unknown): Record<string, unknown> {
  const rec = e as { arguments?: unknown; data?: { arguments?: unknown } } | null;
  const a = rec?.arguments ?? rec?.data?.arguments;
  if (a && typeof a === 'object') return a as Record<string, unknown>;
  if (typeof a === 'string') {
    try { return JSON.parse(a) as Record<string, unknown>; } catch { return {}; }
  }
  return {};
}

/** Why a tool call did not produce the expected effect.
 *  A session can fail a step in different ways and they need different
 *  owners: the tool refused (the server answered), the model never called it
 *  (sampling noise), or the outcome cannot be read. */
export type ToolCallOutcome =
  | { kind: 'tool-rejected'; failures: { name: string; detail: string }[] }
  | { kind: 'no-tool-call' }
  | { kind: 'unknown' };

/** Why the stage card was not created.
 *  Each cause has a different owner: a missing parent delivery waits for the
 *  fact to arrive, a refused tool is a server answer, a missing call is
 *  sampling noise, a missing session is a host fault and an unreadable
 *  receipt means the card may already exist and has to be reconciled. */
export type CreateFailureCause =
  | { kind: 'parent-not-delivered'; detail: string }
  | { kind: 'no-session'; detail: string }
  | { kind: 'host-session-mismatch'; detail: string }
  | { kind: 'runtime-error'; detail: string }
  | { kind: 'tool-rejected'; detail: string }
  | { kind: 'no-tool-call'; detail: string }
  | { kind: 'receipt-unknown'; detail: string };

/** The phase card admission refuses the card when its parent delivery is not
 *  accepted yet. That is a missing fact, not a malformed model request. */
const PHASE_ADMISSION_DETAIL = /phase card admission|admission is ambiguous/;

/** Name the single reason a stage card was not created.
 *
 *  The retry budget is unchanged; only the diagnosis becomes specific, so
 *  the responsible party can be named instead of guessing. */
export function classifyCreateFailure(input: {
  hasSession: boolean;
  outcome: ToolCallOutcome;
  turnError?: { code?: string | null; message?: string | null } | null;
}): CreateFailureCause {
  const turnMessage = input.turnError ? String(input.turnError.message ?? '').trim() : '';
  if (!input.hasSession) {
    return {
      kind: 'no-session',
      detail: '建卡会话未建立（宿主未返回可用会话），属宿主侧故障' + (turnMessage ? '：' + turnMessage : ''),
    };
  }
  if (/orchestration runtime attempt belongs to a different host session|orchestration pre-step session identity mismatch|orchestration host returned (?:no usable session header|session )/i.test(turnMessage)) {
    return {
      kind: 'host-session-mismatch',
      detail: `V 编排会话与当前 runtime attempt 绑定的宿主会话不一致：${turnMessage}`,
    };
  }
  if (input.outcome.kind === 'tool-rejected') {
    const detail = input.outcome.failures.map(failure => `${failure.name}: ${failure.detail}`).join('; ');
    if (PHASE_ADMISSION_DETAIL.test(detail)) {
      return { kind: 'parent-not-delivered', detail: `父交付未就绪，建卡准入被拒：${detail}` };
    }
    return { kind: 'tool-rejected', detail: `建卡工具被拒绝：${detail}` };
  }
  if (input.outcome.kind === 'no-tool-call') {
    if (turnMessage) {
      return { kind: 'runtime-error', detail: `V 本轮执行异常：${turnMessage}` };
    }
    return { kind: 'no-tool-call', detail: '模型本轮未调用建卡工具（仅输出文本）' };
  }
  return { kind: 'receipt-unknown', detail: '建卡已调用但回执无法从会话事件中判定（可能已提交，须先查账再重试）' };
}

function dataFieldOf(e: unknown, key: string): unknown {
  const obj = (e ?? {}) as Record<string, unknown>;
  if (obj[key] !== undefined) return obj[key];
  const data = obj['data'] as Record<string, unknown> | undefined;
  return data?.[key];
}

function errorDetailOf(error: unknown): string {
  if (typeof error === 'string') return error.trim();
  if (!error || typeof error !== 'object') return '';
  const rec = error as Record<string, unknown>;
  for (const key of ['message', 'reason', 'code']) {
    const value = rec[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  const info = rec['info'];
  return info && typeof info === 'object' ? errorDetailOf(info) : '';
}

function toolResultDetail(e: unknown): string {
  const message = (dataFieldOf(e, 'message') ?? {}) as Record<string, unknown>;
  const error = message['error'] ?? dataFieldOf(e, 'error');
  if (typeof error === 'string' && error.trim()) return error.trim().slice(0, 200);
  const content = message['content'];
  let contentText = '';
  if (Array.isArray(content)) {
    contentText = content.map(entry => (entry && typeof entry === 'object'
      ? String((entry as Record<string, unknown>)['text'] ?? '') : '')).filter(Boolean).join(' ').trim();
  }
  const detail = contentText || errorDetailOf(error);
  return detail ? detail.slice(0, 200) : '工具返回失败';
}

/** Classify how the named tools behaved in one session.
 *  Only the named tools count: a session may call other tools successfully
 *  while the step's own tool was never reached. */
export function toolCallOutcome(events: readonly unknown[], names: ReadonlySet<string>): ToolCallOutcome {
  const calledNames = new Set<string>();
  const nameByCallId = new Map<string, string>();
  for (const ev of events) {
    const type = eventType(ev as never);
    if (type !== 'tool/call' && type !== 'tool-call') continue;
    const name = toolName(ev) ?? '';
    if (!names.has(name)) continue;
    calledNames.add(name);
    const callId = String(dataFieldOf(ev, 'callId') ?? '');
    if (callId) nameByCallId.set(callId, name);
  }
  const failures: { name: string; detail: string }[] = [];
  for (const ev of events) {
    if (eventType(ev as never) !== 'tool/result') continue;
    const data = (ev ?? {}) as Record<string, unknown>;
    const message = (data['message']
      ?? (data['data'] as Record<string, unknown> | undefined)?.['message']) as Record<string, unknown> | undefined;
    const callId = String(message?.['toolCallId'] ?? dataFieldOf(ev, 'callId') ?? '');
    const name = callId ? (nameByCallId.get(callId) ?? '') : String(dataFieldOf(ev, 'name') ?? '');
    if (!name || !names.has(name)) continue;
    const dataError = dataFieldOf(ev, 'error');
    const messageError = message?.['error'];
    const hasError = (value: unknown) => value !== undefined && value !== null && value !== ''
      && !(typeof value === 'object' && Object.keys(value as object).length === 0);
    const failed = message?.['isError'] === true || dataFieldOf(ev, 'isError') === true
      || hasError(messageError) || hasError(dataError);
    if (failed) failures.push({ name, detail: toolResultDetail(ev) });
  }
  if (failures.length > 0) return { kind: 'tool-rejected', failures };
  if (calledNames.size === 0) return { kind: 'no-tool-call' };
  return { kind: 'unknown' };
}

/** run_code 派发子调用事件名（start 与完成两种）新旧宿主双名集合：
 *  旧宿主会话落盘为 tool/code-dispatch-start / tool/code-dispatch；
 *  宿主 V3+ 会话格式改名为 tool/ptc-dispatch-start / tool/ptc-dispatch。
 *  消费方（链审计器按派发子调用判定 run_code 实际写行为）双名等价命中，勿散落硬编码。 */
export const RUN_CODE_DISPATCH_EVENT_TYPES: ReadonlySet<string> = new Set([
  'tool/code-dispatch-start',
  'tool/code-dispatch',
  'tool/ptc-dispatch-start',
  'tool/ptc-dispatch',
]);

/** 该事件是否为 run_code 派发子调用事件（start 或完成，新旧事件名皆认）。 */
export function isRunCodeDispatchEvent(e: unknown): boolean {
  const t = eventType(e as { type?: unknown; data?: { type?: unknown } });
  return t !== undefined && RUN_CODE_DISPATCH_EVENT_TYPES.has(t);
}

/** 取 assistant 消息的网关缓存回放标记（replayState.response.responseModel，如 'from-cache'）。
 *  非 assistant/message 或无标记返回 null。2026-09-04：远程网关回复缓存整包回放时由 SSE
 *  id/model 字段透传（dsh 纯透传），插件侧据此识别缓存劫持零产出。兼容落盘（data.message）
 *  与 live 内存（顶层 message）两种形态。 */
export function replayModel(e: unknown): string | null {
  const rec = e as { message?: { source?: { replayState?: { response?: { responseModel?: unknown } } } }; data?: { message?: { source?: { replayState?: { response?: { responseModel?: unknown } } } } } } | null;
  const m = rec?.data?.message?.source?.replayState?.response?.responseModel
    ?? rec?.message?.source?.replayState?.response?.responseModel;
  return typeof m === 'string' ? m : null;
}

/** 网关合成拒答/缓存回放标记集（usage 全 0，非真实模型输出）：
 *  - from-cache：Higress 语义缓存命中（网关侧可用请求头 x-higress-skip-ai-cache: on 跳过，2026-09-22 网关团队确认）
 *  - from-security-guard：安全护栏合成拒答（销服一体 W2 卡会话 5 例实证，responseId 可供网关审计）
 *  角色会话拿到合成文本会当结论空闲退出（protocol_violation 源头之一），必须识别。 */
export const GUARD_SYNTH_REPLAY_MODELS: ReadonlySet<string> = new Set(['from-cache', 'from-security-guard']);

/** 该事件是否为网关合成拒答/缓存回放的 assistant 消息（判定与标记集单一事实源）。 */
export function isGuardSynthesizedReply(e: unknown): boolean {
  const m = replayModel(e);
  return m !== null && GUARD_SYNTH_REPLAY_MODELS.has(m);
}

/** turn/end 结束原因（区分「环境错误秒退」与「角色正常收敛」的单一读取点）：
 *  落盘形态 {"type":"turn/end","seq":N,"data":{"turn":T,"reason":{"kind":"completed"} |
 *  {"kind":"error","error":{"code":"UNKNOWN_MODEL","message":"…"}}}}；
 *  live 顶层展开形态经顶层 turn/reason 兜底兼容。非 turn/end 或 reason 不可读 → null。 */
export interface TurnEndInfo { turn: number; kind: string; code: string | null; message: string | null; cancellationSource?: string }

export function turnEndOf(e: unknown): TurnEndInfo | null {
  const rec = e as {
    type?: unknown;
    data?: { type?: unknown; turn?: unknown; reason?: { kind?: unknown; reason?: { kind?: unknown }; error?: { code?: unknown; message?: unknown } } };
    turn?: unknown;
    reason?: { kind?: unknown; reason?: { kind?: unknown }; error?: { code?: unknown; message?: unknown } };
  } | null;
  const t = rec?.type ?? rec?.data?.type;
  if (t !== 'turn/end') return null;
  const reason = rec?.data?.reason ?? rec?.reason;
  const kind = typeof reason?.kind === 'string' ? reason.kind : null;
  if (!kind) return null;
  return {
    turn: Number(rec?.data?.turn ?? rec?.turn) || 0,
    kind,
    code: typeof reason?.error?.code === 'string' ? reason.error.code : null,
    message: typeof reason?.error?.message === 'string' ? reason.error.message : null,
    ...(kind === 'aborted' && typeof reason?.reason?.kind === 'string'
      ? { cancellationSource: reason.reason.kind } : {}),
  };
}

/** 会话内最后一次 agent-preset/selected 的 preset id（如 'kanban-w'）；无该事件返回 null。 */
export function agentPresetSelected(events: ReadonlyArray<unknown>): string | null {
  let found: string | null = null;
  for (const e of events) {
    if (eventType(e as { type?: unknown; data?: { type?: unknown } }) !== 'agent-preset/selected') continue;
    const rec = e as { agentPreset?: unknown; data?: { agentPreset?: unknown } } | null;
    const p = rec?.agentPreset ?? rec?.data?.agentPreset;
    if (typeof p === 'string') found = p;
  }
  return found;
}

/** 本轮增量（seq > fromSeq）内最后一轮 turn/end——拒答重试会产生第二轮，取 seq 最大者。
 *  无 turn/end（测试桩/宿主变体）→ null，调用方按「无轮信息」回退原判据，不改变既有行为。 */
export function lastTurnEnd(events: ReadonlyArray<unknown>, fromSeq: number): TurnEndInfo | null {
  let best: TurnEndInfo | null = null;
  let bestSeq = -1;
  for (const e of events) {
    const rec = e as { seq?: unknown; data?: { seq?: unknown } } | null;
    const seq = Number(rec?.seq ?? rec?.data?.seq) || 0;
    if (seq <= fromSeq) continue;
    const info = turnEndOf(e);
    if (info && seq >= bestSeq) { best = info; bestSeq = seq; }
  }
  return best;
}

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

/** 取 assistant/message 的 usage 对象（兼容落盘 `data.usage` 与 live 顶层 `usage` 两种形态）。 */
function usageOf(e: unknown): { input: number; cached: number | null; cacheWrite: number | null; out: number } | null {
  const rec = e as {
    usage?: Record<string, unknown>; data?: { usage?: Record<string, unknown> };
  } | null;
  const u = rec?.data?.usage ?? rec?.usage;
  if (!u || typeof u !== 'object') return null;
  const count = (v: unknown): number | null => typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;
  const input = count(u['inputTokens']);
  const out = count(u['outputTokens']);
  if (input === null || out === null) return null;
  return { input, out, cached: count(u['cacheReadTokens']), cacheWrite: count(u['cacheWriteTokens']) };
}

/** 汇总 seq > fromSeq 的 assistant/message 用量（本轮增量）。
 *  无 usage 的宿主/测试桩返回 calls=0 且各字段 0，调用方据此判定「无采样」而不是当 0 命中。 */
export function sumTurnUsage(events: ReadonlyArray<unknown>, fromSeq: number): TurnUsage {
  const total: TurnUsage = { calls: 0, input: 0, cached: 0, cacheWrite: 0, out: 0, cacheReadSamples: 0, cacheWriteSamples: 0 };
  for (const e of events) {
    if (eventType(e as { type?: unknown; data?: { type?: unknown } }) !== 'assistant/message') continue;
    const rec = e as { seq?: unknown; data?: { seq?: unknown } } | null;
    const seq = Number(rec?.seq ?? rec?.data?.seq) || 0;
    if (seq <= fromSeq || isGuardSynthesizedReply(e)) continue;
    const u = usageOf(e);
    if (!u) continue;
    total.calls += 1;
    total.input += u.input;
    if (u.cached !== null) {
      total.cached += u.cached;
      total.cacheReadSamples += 1;
    }
    if (u.cacheWrite !== null) {
      total.cacheWrite += u.cacheWrite;
      total.cacheWriteSamples += 1;
    }
    total.out += u.out;
  }
  return total;
}
