import { createHash } from 'node:crypto';
import { ToolArgsError, type ToolDefinition } from '@deepseek-ai/dsh-tools';

const MAX_CALLS_PER_SIGNATURE = 3;
const MAX_CALLS_PER_TOOL = 10;

interface SignatureCalls {
  count: number;
  lastError?: string;
  limitOutcome?: Promise<ToolCallLimitOutcome>;
}

interface ToolCalls {
  count: number;
  lastError?: string;
  signatures: Map<string, SignatureCalls>;
  limitOutcome?: Promise<ToolCallLimitOutcome>;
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
  /** Blocks a still-running bound task after a call limit is exceeded. */
  taskId?: string;
  /** Reads the durable task recovery epoch so unblock resets budgets even while the session is idle. */
  getTaskUnblockSeq?: () => Promise<number>;
  onLimit?: (reason: string) => Promise<ToolCallLimitOutcome>;
}

const callsBySession = new Map<string, SessionCalls>();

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
    toolCalls = { count: 0, signatures: new Map() };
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

async function handleLimit(
  toolName: string,
  kind: 'signature' | 'tool',
  sessionCalls: SessionCalls,
  toolCalls: ToolCalls,
  signatureCalls: SignatureCalls | undefined,
  options: ToolCallGuardOptions,
): Promise<never> {
  const limitMessage = kind === 'signature'
    ? `同一工具与同一组参数最多调用 ${MAX_CALLS_PER_SIGNATURE} 次（含首次调用）；${toolName} 已达到 3 次上限。`
    : `每个工具在单个会话最多调用 ${MAX_CALLS_PER_TOOL} 次（含参数变化）；${toolName} 已达到 10 次上限。`;
  const latestError = (kind === 'signature' ? signatureCalls?.lastError : toolCalls.lastError);
  const previousError = latestError
    ? `最近一次真实工具错误：${latestError}`
    : '前序调用未返回可识别的错误字段；请先核对其实际返回结果。';
  const blockReason = `[tool-call-limit] ${limitMessage} ${previousError} 超限调用未执行。`;
  const sessionGuide = kind === 'tool'
    ? '人工恢复后，该会话开启新的执行轮次并重置本轮 3/10 计数；等待恢复后再继续。'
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
    `${limitMessage} 本次调用未执行。${previousError}\n${outcome.message}${sessionGuide ? `\n${sessionGuide}` : ''}\n`
    + (outcome.blocked
      ? '请用 kanban_comment 向用户转述上述真实错误和修正字段/操作，再等待任务级恢复。'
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
      let toolCalls: ToolCalls | undefined;
      let signatureCalls: SignatureCalls | undefined;
      let sessionCalls: SessionCalls | undefined;

      if (sessionId) {
        sessionCalls = sessionCallsFor(sessionId);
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
            + '请用 kanban_comment 向用户转述真实错误和所需操作，然后等待任务级恢复。',
          );
        }
        toolCalls = callsFor(sessionCalls, toolName);
        const signature = signatureOf(args);
        const knownSignature = toolCalls.signatures.get(signature);
        if (knownSignature?.count !== undefined && knownSignature.count >= MAX_CALLS_PER_SIGNATURE) {
          await handleLimit(toolName, 'signature', sessionCalls, toolCalls, knownSignature, options);
        }
        if (toolCalls.count >= MAX_CALLS_PER_TOOL) {
          await handleLimit(toolName, 'tool', sessionCalls, toolCalls, knownSignature, options);
        }
        signatureCalls = knownSignature ?? { count: 0 };
        if (!knownSignature) toolCalls.signatures.set(signature, signatureCalls);
        signatureCalls.count += 1;
        toolCalls.count += 1;
      }

      try {
        const result = await originalExecute.call(definition, args, exec);
        if (toolCalls && signatureCalls) recordOutcome(toolCalls, signatureCalls, resultErrorText(result));
        return result;
      } catch (error) {
        const detail = errorText(error).slice(0, 1500);
        if (toolCalls && signatureCalls) recordOutcome(toolCalls, signatureCalls, detail);
        if (error instanceof ToolArgsError) {
          throw new ToolArgsError([
            ...error.violations,
            '本次调用未执行。请按上述字段路径修正对应参数后重新调用；不要原样重复相同参数。',
          ]);
        }
        throw error;
      }
    },
  };
}
