import { createHash } from 'node:crypto';
import { ToolArgsError, validateJsonSchemaValue, type ToolDefinition } from '@deepseek-ai/dsh-tools';

const MAX_CALLS_PER_SIGNATURE = 50;
const MAX_CALLS_PER_TOOL = 50;

/**
 * Exemption list for tools that carry a protocol-required liveness action.
 *
 * The exemption basis is "this tool carries the protocol-required keep-alive action",
 * NOT "its arguments happen to be constant". Constant arguments are only the signal that
 * lets us recognize such a tool: `kanban_heartbeat` carries taskId only, so every call
 * has the same signature and the per-signature limit would reject the 4th heartbeat of
 * a perfectly legal long task.
 *
 * Constant arguments alone do NOT justify an exemption. `kanban_show` and `kanban_chain`
 * are also constant-argument tools, so they stay under the ordinary per-signature
 * ceiling: a model stuck inspecting the same card still trips it. The locked ceiling is
 * 50 for every plugin-owned tool, so a legal closeout correction sequence is not
 * mistaken for a runaway loop; `kanban_complete` still trips on a verbatim retry of the
 * same failing write.
 *
 * Budget derivation (2026-10-29 round 2). The heartbeat's only effect on the board is
 * appending a timestamp to `task.heartbeats` (src/domain/kanban-service.ts), and the
 * watchdog only reads `heartbeats.at(-1)` to decide that a running task went stale
 * (src/dispatcher/watchdog.ts). Redundant heartbeats are therefore functionally
 * redundant — the correct model is a RATE limit, not a raw call-count limit.
 *
 * `heartbeatIntervalSeconds` (default 300) is the watchdog POLL interval, NOT the
 * heartbeat production rate; nothing in the runtime constrains how often a model emits a
 * heartbeat. Measured on the real chain (ch_1_mvt6kobf / t_8_mvt6xuax, 35 within-task
 * intervals): min 3.335s, p25 4.675s, median 12.395s, p75 44.11s. A pure call-count
 * budget therefore has to assume the fastest observed cadence to stay safe, and
 * 14400s / 3.335s = 4318 calls would be needed to cover one stale window — a count-only
 * budget is the wrong shape (and 100 calls covered just 2.3%–9.2% of the window,
 * truncating legal long tasks at the very same code path).
 *
 * Instead, only count a heartbeat when at least HEARTBEAT_MIN_INTERVAL_MS has passed
 * since the last counted one. Heartbeats inside that window still execute — they are
 * free — so the model's cadence can never be what reclaims the task. The counted
 * budget then bounds a single session to HEARTBEAT_MAX_COUNTED_CALLS counted heartbeats,
 * and with MIN_INTERVAL = 60s a 240-call budget spans 240 * 60s = 14400s, exactly the
 * default `staleTimeoutSeconds` reclaim window: a legal long task is never reclaimed
 * by the guard, while a runaway model still hits a finite ceiling.
 *
 * Rate gating alone would leave the TOTAL number of heartbeat executions unbounded
 * (inside one stale window a model could emit thousands of sub-interval heartbeats,
 * each writing a persistent event and each triggering a full event-log re-read), so a
 * total-call backstop bounds that cost. HEARTBEAT_MAX_TOTAL_CALLS is derived from the
 * same reclaim window at one call per second (14400s * 1 = 14400, rounded up), which is
 * ~7x the fastest cadence ever observed (3.335s) — so it cannot truncate a legal task,
 * while a runaway model still terminates. This ceiling is a COST boundary, not a safety
 * boundary: the safety property is the rate limit above.
 */
const HEARTBEAT_MIN_INTERVAL_MS = 60_000;
const HEARTBEAT_MAX_COUNTED_CALLS = 240;
const HEARTBEAT_MAX_TOTAL_CALLS = 15_000;

interface ToolLimitPolicy {
  /** Skips the per-signature limit; only meaningful for tools with constant arguments. */
  skipSignatureLimit: boolean;
  /**
   * Per-session total call budget for this tool. When `minIntervalMs` is set, the budget
   * counts only calls that arrive at least that long after the previous counted call.
   */
  maxCallsPerTool: number;
  /** Minimum spacing between counted calls; undefined means every call counts. */
  minIntervalMs?: number;
  /**
   * Absolute ceiling on executions in one session, independent of the counted budget.
   * Undefined means the counted budget is also the only ceiling.
   */
  maxTotalCalls?: number;
}

/**
 * Explicit exemption list. Kept as data (not scattered conditionals) so the set of
 * exempt tools stays auditable and can be extended without touching the guard flow.
 * Every entry must document why the tool carries a protocol-required action that the
 * per-signature limit would wrongly reject; "constant arguments" is not a sufficient reason.
 */
const TOOL_LIMIT_POLICIES: Record<string, ToolLimitPolicy> = {
  planning_checklist_save: { skipSignatureLimit: false, maxCallsPerTool: 30 },
  kanban_heartbeat: {
    skipSignatureLimit: true,
    maxCallsPerTool: HEARTBEAT_MAX_COUNTED_CALLS,
    minIntervalMs: HEARTBEAT_MIN_INTERVAL_MS,
    maxTotalCalls: HEARTBEAT_MAX_TOTAL_CALLS,
  },
};

const DEFAULT_TOOL_LIMIT_POLICY: ToolLimitPolicy = {
  skipSignatureLimit: false,
  maxCallsPerTool: MAX_CALLS_PER_TOOL,
};

const DSH_NATIVE_TOOL_RE = /^(?:read|write|edit|bash|pwsh|glob|grep|ls|find|todo_write|working_directory|create_worktree|job_list|job_output|job_kill|subagent|subagent_fork|list_agents)$/;

/** Host-supplied tools are governed by DSH harness, not by dsh-swarm's protocol-loop guard. */
function isDshNativeTool(toolName: string): boolean {
  return DSH_NATIVE_TOOL_RE.test(toolName);
}

function limitPolicyFor(toolName: string): ToolLimitPolicy {
  return TOOL_LIMIT_POLICIES[toolName] ?? DEFAULT_TOOL_LIMIT_POLICY;
}

interface SignatureCalls {
  count: number;
  lastError?: string;
  limitOutcome?: Promise<ToolCallLimitOutcome>;
}

interface ToolCalls {
  /** Total calls observed for this tool in this session. */
  count: number;
  /**
   * Calls that consumed the tool budget. Equals `count` for plain tools; for rate-limited
   * tools only the calls spaced at least `minIntervalMs` apart are counted here.
   */
  budgetCount: number;
  lastError?: string;
  recoveryAttempt?: { digest?: string };
  schemaFingerprint?: string;
  schemaStreak?: number;
  schemaRejected?: number;
  signatures: Map<string, SignatureCalls>;
  limitOutcome?: Promise<ToolCallLimitOutcome>;
  /** Timestamp of the last call that consumed the budget (rate-limited policies only). */
  lastCountedAt?: number;
}

interface SessionCalls {
  tools: Map<string, ToolCalls>;
  lastUnblockSeqByTask: Map<string, number>;
  blockedTask?: { taskId: string; reason: string; confirmed: boolean };
}

export interface ToolCallLimitOutcome {
  blocked: boolean;
  message: string;
}

export interface ToolCallGuardOptions {
  /** New V2 executions are counted by the persisted runtime round at tools/execute. */
  runtimeManaged?: boolean;
  /** Blocks a still-running bound task after a call limit is exceeded. */
  taskId?: string;
  /** Reads the durable task recovery epoch so unblock resets budgets even while the session is idle. */
  getTaskUnblockSeq?: () => Promise<number>;
  onLimit?: (reason: string) => Promise<ToolCallLimitOutcome>;
}

const callsBySession = new Map<string, SessionCalls>();
const planningQueues = new Map<string, Promise<void>>();

function sessionIdFrom(exec: unknown): string | undefined {
  const context = exec as { agent?: { session?: { header?: { id?: unknown } } } } | undefined;
  const id = context?.agent?.session?.header?.id;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

function canonicalJson(value: unknown, seen = new WeakSet<object>()): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? String(value);
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  let serialized: string;
  if (Array.isArray(value)) {
    serialized = `[${Array.from(value, (item) => canonicalJson(item, seen)).join(',')}]`;
  } else {
    const record = value as Record<string, unknown>;
    serialized = `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key], seen)}`).join(',')}}`;
  }
  seen.delete(value);
  return serialized;
}

function signatureOf(args: unknown): string {
  return createHash('sha256').update(canonicalJson(args)).digest('hex');
}

export function toolArgsDigest(args: unknown): string {
  return signatureOf(args);
}

function sessionCallsFor(sessionId: string): SessionCalls {
  let sessionCalls = callsBySession.get(sessionId);
  if (!sessionCalls) {
    sessionCalls = { tools: new Map(), lastUnblockSeqByTask: new Map() };
    callsBySession.set(sessionId, sessionCalls);
  }
  return sessionCalls;
}

function callsFor(sessionCalls: SessionCalls, toolName: string): ToolCalls {
  let toolCalls = sessionCalls.tools.get(toolName);
  if (!toolCalls) {
    toolCalls = { count: 0, budgetCount: 0, signatures: new Map() };
    sessionCalls.tools.set(toolName, toolCalls);
  }
  return toolCalls;
}

export function clearToolCallSession(sessionId: string): void {
  callsBySession.delete(sessionId);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resultErrorText(result: unknown): string | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined;
  const value = result as Record<string, unknown>;
  if (typeof value.error !== 'string' || value.error.length === 0) return undefined;
  const parts = [value.error, value.guidance].filter((part): part is string => typeof part === 'string' && part.length > 0);
  return parts.length > 0 ? parts.join(' | ') : undefined;
}

function recordOutcome(toolCalls: ToolCalls, signatureCalls: SignatureCalls, error?: string): void {
  toolCalls.lastError = error;
  signatureCalls.lastError = error;
}

const REPEAT_HINT = '同一失败事实再次出现，停止重复尝试。按恢复指引核对当前状态，修正所列问题或满足重试条件后再继续。';

// Compare only completed observations. A newer attempt supersedes any pending one.
function observeRecovery(calls: ToolCalls, scope: unknown, options: ToolCallGuardOptions) {
  const previous = calls.recoveryAttempt?.digest;
  const attempt: { digest?: string } = {};
  calls.recoveryAttempt = attempt;
  return async (fact: unknown) => {
    let epoch: number | undefined;
    if (options.runtimeManaged && options.getTaskUnblockSeq) {
      try { epoch = await options.getTaskUnblockSeq(); }
      catch { return false; }
      if (!Number.isSafeInteger(epoch)) return false;
    }
    if (calls.recoveryAttempt !== attempt) return false;
    attempt.digest = signatureOf([scope, epoch, fact]);
    return attempt.digest === previous;
  };
}

async function handleLimit(
  toolName: string,
  kind: 'signature' | 'tool',
  sessionCalls: SessionCalls,
  toolCalls: ToolCalls,
  signatureCalls: SignatureCalls | undefined,
  options: ToolCallGuardOptions,
  policy: ToolLimitPolicy,
  ceiling: 'counted' | 'total' = 'counted',
): Promise<never> {
  const limitMessage = kind === 'signature'
    ? `同一工具与同一组参数最多调用 ${MAX_CALLS_PER_SIGNATURE} 次（含首次调用）；${toolName} 已达到 ${MAX_CALLS_PER_SIGNATURE} 次上限。`
    : `每个工具在单个会话最多调用 ${policy.maxCallsPerTool} 次（含参数变化）；${toolName} 已达到 ${policy.maxCallsPerTool} 次上限。`;
  const budgetKind = policy.minIntervalMs === undefined
    ? ''
    : `按每 ${Math.round(policy.minIntervalMs / 1000)} 秒至多计 1 次的速率计费`;
  const toolLimitMessage = kind !== 'tool'
    ? limitMessage
    : ceiling === 'total'
      ? `每个工具在单个会话最多执行 ${policy.maxTotalCalls} 次；${toolName} 已达到该总量上限。`
      : budgetKind
        ? `${limitMessage}（${budgetKind}）`
        : limitMessage;
  const latestError = (kind === 'signature' ? signatureCalls?.lastError : toolCalls.lastError);
  const previousError = latestError
    ? `最近一次真实工具错误：${latestError}`
    : '前序调用未返回可识别的错误字段；请先核对其实际返回结果。';
  const blockReason = `[tool-call-limit] ${toolLimitMessage} ${previousError} 超限调用未执行。`;
  const sessionGuide = kind === 'tool' && !options.taskId
    ? '当前会话预算已用尽；请结束当前 agent 会话并新建会话，再继续处理。'
    : kind === 'tool'
    ? ceiling === 'total'
      ? `人工恢复后，该会话开启新的执行轮次并重置本轮计数（总量上限 ${policy.maxTotalCalls} 次）；等待恢复后再继续。`
      : `人工恢复后，该会话开启新的执行轮次并重置本轮计数（上限 ${policy.maxCallsPerTool} 次）；等待恢复后再继续。`
    : '';
  const slot = kind === 'signature' ? signatureCalls! : toolCalls;
  const createdLatch = Boolean(options.taskId && !sessionCalls.blockedTask);
  const blockedTask = sessionCalls.blockedTask ?? (options.taskId
    ? { taskId: options.taskId, reason: blockReason, confirmed: false }
    : undefined);
  if (createdLatch && blockedTask) sessionCalls.blockedTask = blockedTask;
  if (!slot.limitOutcome) {
    slot.limitOutcome = (async () => {
      if (!options.onLimit) return { blocked: false, message: '当前会话没有绑定看板任务，未更改任务状态。' };
      try { return await options.onLimit(blockReason); }
      catch (error) { return { blocked: false, message: `自动阻塞任务失败：${errorText(error)}` }; }
    })();
  }
  const outcome = await slot.limitOutcome;
  if (outcome.blocked && blockedTask && sessionCalls.blockedTask === blockedTask) blockedTask.confirmed = true;
  if (createdLatch && blockedTask && !outcome.blocked && sessionCalls.blockedTask === blockedTask) {
    sessionCalls.blockedTask = undefined;
  }
  throw new Error(
    `${toolLimitMessage} 本次调用未执行。${previousError}\n${outcome.message}${sessionGuide ? `\n${sessionGuide}` : ''}\n`
    + (outcome.blocked
      ? '请用 kanban_comment 向用户转述上述真实错误和修正字段/操作，再等待任务级恢复（用户可在本卡会话输入 /resume 附描述恢复）。'
      : '停止原样重试；按上述真实错误修正参数，或将原因和所需操作转告用户。'),
  );
}

/** Wrap a dsh-swarm-owned definition so all execution paths share session-local limits. */
export function guardToolDefinition(definition: ToolDefinition, options: ToolCallGuardOptions = {}): ToolDefinition {
  const originalExecute = definition.execute;
  return {
    ...definition,
    async execute(args, exec) {
      const sessionId = sessionIdFrom(exec);
      const toolName = definition.name;
      let release: (() => void) | undefined;
      let tail: Promise<void> | undefined;
      if (sessionId && toolName === 'planning_checklist_save') {
        const previous = planningQueues.get(sessionId) ?? Promise.resolve();
        const next = new Promise<void>(resolve => { release = resolve; });
        tail = previous.then(() => next);
        planningQueues.set(sessionId, tail);
        await previous;
      }
      try {
      if (exec?.signal?.aborted) throw new Error('Tool call aborted before execution');
      let toolCalls: ToolCalls | undefined;
      let signatureCalls: SignatureCalls | undefined;
      let sessionCalls: SessionCalls | undefined;
      let schemaFingerprint: string | undefined;

      if (sessionId && !options.runtimeManaged && !isDshNativeTool(toolName)) {
        sessionCalls = sessionCallsFor(sessionId);
        const policy = limitPolicyFor(toolName);
        if (options.taskId && options.getTaskUnblockSeq) {
          try {
            const unblockSeq = await options.getTaskUnblockSeq();
            if (!Number.isSafeInteger(unblockSeq)) throw new Error('invalid task unblock sequence');
            const previousUnblockSeq = sessionCalls.lastUnblockSeqByTask.get(options.taskId);
            if (previousUnblockSeq !== undefined && unblockSeq > previousUnblockSeq) {
              if (sessionCalls.blockedTask?.taskId === options.taskId) sessionCalls.blockedTask = undefined;
              sessionCalls.tools.clear();
            }
            if (previousUnblockSeq === undefined || unblockSeq > previousUnblockSeq) {
              sessionCalls.lastUnblockSeqByTask.set(options.taskId, unblockSeq);
            }
          } catch { /* task-state lookup failure keeps the session fail-closed */ }
        }
        if (sessionCalls.blockedTask && toolName !== 'kanban_comment') {
          throw new Error(
            `当前任务 ${sessionCalls.blockedTask.taskId} 已因工具调用超限暂停：${sessionCalls.blockedTask.reason}`
            + `\n${toolName} 本次未执行。`
            + '请用 kanban_comment 向用户转述真实错误和所需操作，然后等待任务级恢复（用户可在本卡会话输入 /resume 附描述恢复）。',
          );
        }
        toolCalls = callsFor(sessionCalls, toolName);
        if (toolName === 'planning_checklist_save') {
          const violations = validateJsonSchemaValue(definition.parameters, args, '');
          // Only identify documented path/type, enum and required-property violations. Unknown
          // diagnostics remain subject to the ordinary signature and cost limits.
          const keys = violations.map(v => {
            const enumMatch = /^"([^"]+)" must be one of \[.*\]$/.exec(v);
            if (enumMatch) return `enum:${enumMatch[1]}`;
            if (/^missing required property "[^"]+"$/.test(v)
              || /^"[^"]+" must be (an object|an array|a string|a number|an integer|a boolean|null)$/.test(v)) return v;
            return undefined;
          });
          schemaFingerprint = keys.length && keys.every(k => k !== undefined) ? JSON.stringify(keys.sort()) : undefined;
          if (schemaFingerprint && schemaFingerprint === toolCalls.schemaFingerprint && (toolCalls.schemaStreak ?? 0) >= 3) {
            toolCalls.schemaRejected = (toolCalls.schemaRejected ?? 0) + 1;
            throw new ToolArgsError([...violations, `相同参数结构错误连续 3 次；请修正所列字段，本次调用未执行（本会话第 ${toolCalls.schemaRejected} 次拦截）。`]);
          }
        }
        const signature = signatureOf(args);
        const knownSignature = toolCalls.signatures.get(signature);
        if (
          !policy.skipSignatureLimit
          && knownSignature?.count !== undefined
          && knownSignature.count >= MAX_CALLS_PER_SIGNATURE
        ) {
          await handleLimit(toolName, 'signature', sessionCalls, toolCalls, knownSignature, options, policy);
        }
        // Rate-limited tools count a call only when the minimum interval since the last
        // counted call has elapsed. Calls inside the window still execute (they are free),
        // so the model's own cadence can never be what trips the budget.
        const now = Date.now();
        const countsAgainstBudget = policy.minIntervalMs === undefined
          || toolCalls.lastCountedAt === undefined
          || now - toolCalls.lastCountedAt >= policy.minIntervalMs;
        if (countsAgainstBudget && toolCalls.budgetCount >= policy.maxCallsPerTool) {
          await handleLimit(toolName, 'tool', sessionCalls, toolCalls, knownSignature, options, policy);
        }
        // Absolute cost ceiling: bounds total executions even when the rate limit lets
        // uncounted calls through. Kept separate from the counted budget so the two
        // ceilings stay independently auditable.
        if (policy.maxTotalCalls !== undefined && toolCalls.count >= policy.maxTotalCalls) {
          await handleLimit(toolName, 'tool', sessionCalls, toolCalls, knownSignature, options, policy, 'total');
        }
        signatureCalls = knownSignature ?? { count: 0 };
        if (!knownSignature) toolCalls.signatures.set(signature, signatureCalls);
        if (toolName !== 'planning_checklist_save') signatureCalls.count += 1;
        toolCalls.count += 1;
        if (countsAgainstBudget) {
          toolCalls.budgetCount += 1;
          toolCalls.lastCountedAt = now;
        }
      }

      if (exec?.signal?.aborted) throw new Error('Tool call aborted before execution');
      const target = (args as { taskId?: unknown } | null)?.taskId;
      const observe = sessionId && toolName.startsWith('kanban_') && (options.taskId || target)
        ? observeRecovery(toolCalls ?? callsFor(sessionCallsFor(sessionId), toolName), [options.taskId, target], options)
        : undefined;
      try {
        const result = await originalExecute.call(definition, args, exec);
        if (toolCalls && signatureCalls) {
          recordOutcome(toolCalls, signatureCalls, resultErrorText(result));
          if (toolName === 'planning_checklist_save') {
            signatureCalls.count = resultErrorText(result) ? signatureCalls.count + 1 : 0;
            toolCalls.schemaFingerprint = undefined; toolCalls.schemaStreak = 0;
          }
        }
        if (observe && !exec?.signal?.aborted && result && typeof result === 'object' && !Array.isArray(result)
          && 'ok' in result && result.ok === false && 'errors' in result && Array.isArray(result.errors)
          && result.errors.length && 'recovery' in result) {
          const recovery = result.recovery;
          if (recovery && typeof recovery === 'object' && !Array.isArray(recovery)
            && 'code' in recovery && typeof recovery.code === 'string'
            && 'nextAction' in recovery && typeof recovery.nextAction === 'string'
            && await observe(result)) {
            return { ...result, recovery: { ...recovery, nextAction: recovery.nextAction + ' ' + REPEAT_HINT } };
          }
        }
        return result;
      } catch (error) {
        const detail = errorText(error).slice(0, 1500);
        if (toolCalls && signatureCalls) {
          recordOutcome(toolCalls, signatureCalls, detail);
          if (toolName === 'planning_checklist_save') {
            signatureCalls.count += 1;
            const fingerprint = error instanceof ToolArgsError ? schemaFingerprint : undefined;
            toolCalls.schemaStreak = fingerprint ? (fingerprint === toolCalls.schemaFingerprint ? (toolCalls.schemaStreak ?? 0) + 1 : 1) : 0;
            toolCalls.schemaFingerprint = fingerprint;
          }
        }
        if (error instanceof ToolArgsError) {
          throw new ToolArgsError([
            ...error.violations,
            '本次调用未执行。请按上述字段路径修正对应参数后重新调用；不要原样重复相同参数。',
          ]);
        }
        if (observe && !exec?.signal?.aborted && error instanceof Error) {
          const marker = /\[recovery:[A-Za-z][\w-]*\]/;
          if (marker.test(error.message) && error.message.replace(marker, '').trim() && await observe(error.message)) {
            throw new Error(error.message + '\n' + REPEAT_HINT, { cause: error });
          }
        }
        throw error;
      }
      } finally {
        release?.();
        if (sessionId && tail && planningQueues.get(sessionId) === tail) planningQueues.delete(sessionId);
      }
    },
  };
}
