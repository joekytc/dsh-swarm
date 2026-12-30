import { pendingRevision } from '../domain/block-recovery.js';
import { queueCardRevision } from '../services/card-revision-approval.js';
import type { Context } from '@deepseek-ai/cordis';
import type { KanbanService } from '../domain/kanban-service.js';
import { runtimeControlFor, type RoleResumeCommandResult } from '../services/runtime-control.js';
import type { RuntimeQuiescenceHost } from '../services/runtime-host-quiescence.js';
import { hostSessionId } from '../domain/session-rotation.js';

/** Stable scoped identity for the role-card `/resume` command definition. */
export const ROLE_RESUME_DEFINITION_ID = 'dsh-swarm/resume:v1';
export const ROLE_RESUME_COMMAND_NAME = 'resume';

interface ResumeCommandInvocation {
  readonly commandId: string;
  readonly agent: unknown;
  readonly rawInput: string;
  readonly signal?: AbortSignal;
}

type ResumeCommandOutcome =
  | { readonly kind: 'success'; readonly text?: string }
  | { readonly kind: 'error'; readonly text: string };

interface ResumeCommandDefinition {
  readonly definitionId: string;
  readonly name: string;
  readonly description: string;
  readonly input: { readonly hint: string };
  readonly handler: (invocation: ResumeCommandInvocation) => ResumeCommandOutcome | Promise<ResumeCommandOutcome>;
}

interface ScopedCommandService {
  register(definition: ResumeCommandDefinition): unknown;
  find?(agent: unknown, name: string): { definitionId?: unknown } | undefined;
}

/** Parse the optional text after `/resume`; separators and outer spaces are not part of the description. */
export function parseRoleResumeDescription(rawInput: unknown): { ok: true; description?: string } | { ok: false } {
  if (typeof rawInput !== 'string') return { ok: false };
  const description = rawInput.trim();
  return description.length > 0 ? { ok: true, description } : { ok: true };
}

function resolveCommands(agentCtx: unknown): ScopedCommandService | undefined {
  if (!agentCtx || typeof agentCtx !== 'object') return undefined;
  const getter = (agentCtx as { get?: (name: string) => unknown }).get;
  if (typeof getter !== 'function') return undefined;
  try {
    const service = getter.call(agentCtx, 'commands') as Partial<ScopedCommandService> | undefined;
    return service && typeof service.register === 'function' ? service as ScopedCommandService : undefined;
  } catch {
    return undefined;
  }
}

function invocationSessionId(agent: unknown): string {
  if (!agent || typeof agent !== 'object') return '';
  const value = agent as { id?: unknown; session?: { header?: { id?: unknown } } };
  const id = value.session?.header?.id ?? value.id;
  return typeof id === 'string' ? id.trim() : '';
}

function quiescenceHostOf(ctx: Context): RuntimeQuiescenceHost {
  const get = (name: string): unknown => {
    try {
      const service = ctx.get(name);
      return service;
    } catch {
      return undefined;
    }
  };
  return {
    agents: get('agents') as RuntimeQuiescenceHost['agents'],
    terminals: get('terminals') as RuntimeQuiescenceHost['terminals'],
    jobs: get('jobs') as RuntimeQuiescenceHost['jobs'],
    subagents: get('subagents') as RuntimeQuiescenceHost['subagents'],
  };
}

function formatFailure(result: Extract<RoleResumeCommandResult, { ok: false }>): string {
  return `${result.code}: ${result.detail}`;
}

function formatSuccess(taskId: string, result: Extract<RoleResumeCommandResult, { ok: true }>): string {
  if (result.kind === 'unblocked') {
    return result.delivery === 'already-active'
      ? `任务 ${taskId} 的阻塞已解除，恢复轮次为 ${result.roundId}。`
      : `已通过 /resume 解除任务 ${taskId} 的阻塞并开启恢复轮次 ${result.roundId}。`;
  }
  return result.delivery === 'already-active'
    ? `任务 ${taskId} 的恢复请求已生效，恢复轮次为 ${result.roundId}。`
    : `已通过 /resume 继续任务 ${taskId}，恢复轮次为 ${result.roundId}。`;
}

/**
 * Register the scoped `/resume` command on one task-role agent.
 *
 * Command handlers run in the agent scope without a model turn. The handler
 * only accepts the host-minted commandId and the optional description; the
 * target task/session, interruption or block epoch, and Host quiescence proof
 * are all derived server-side by RuntimeControlService.
 */
export function installRoleResumeCommand(args: {
  agentCtx: unknown;
  agent: unknown;
  taskId: string;
  kanban: KanbanService;
  ctx: Context;
}): boolean {
  const commands = resolveCommands(args.agentCtx);
  if (!commands) return false;
  const existing = (() => {
    if (typeof commands.find !== 'function') return undefined;
    try { return commands.find(args.agent, ROLE_RESUME_COMMAND_NAME); } catch { return undefined; }
  })();
  if (existing?.definitionId === ROLE_RESUME_DEFINITION_ID) return false;
  const definition = buildRoleResumeDefinition(args);
  try {
    const dispose = commands.register(definition);
    if (typeof dispose === 'function' && typeof (args.ctx as unknown as { effect?: unknown }).effect === 'function') {
      (args.ctx as unknown as { effect(run: () => () => void): unknown }).effect(() => dispose as () => void);
    }
    return true;
  } catch (error) {
    const after = (() => {
      if (typeof commands.find !== 'function') return undefined;
      try { return commands.find(args.agent, ROLE_RESUME_COMMAND_NAME); } catch { return undefined; }
    })();
    if (after?.definitionId === ROLE_RESUME_DEFINITION_ID) return false;
    throw error;
  }
}

function agentCtxOf(agent: unknown): unknown {
  return agent && typeof agent === 'object' ? (agent as { ctx?: unknown }).ctx : undefined;
}

/** Resolve the owning task only when this exact session incarnation is bound to it. */
export function roleResumeTaskForSession(
  kanban: KanbanService,
  sessionId: string | null | undefined,
): string | null {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return null;
  const target = hostSessionId(sessionId);
  if (!target) return null;
  const state = kanban.snapshotSync();
  const matches = [...state.tasks.values()].filter(task =>
    hostSessionId(task.sessionId) === target || hostSessionId(task.resumeSessionId) === target);
  return matches.length === 1 ? matches[0]!.id : null;
}

/**
 * Keep `/resume` available on every live task-role session, including sessions
 * the Host resumes for the UI after a restart (those run only the preset mount,
 * not `createTaskSetup`). The command still derives the task and every check
 * from persisted state and the Host-minted command identity.
 */
export function registerRoleResumeCommands(args: {
  ctx: Context;
  kanban: KanbanService;
}): () => void {
  const listeners = args.ctx as unknown as {
    on?(name: string, listener: (...values: unknown[]) => unknown): unknown;
    effect?(run: () => () => void): () => void;
  };
  if (typeof listeners.on !== 'function') return () => {};
  const disposers = new Map<object, () => void>();
  const pendingAgents = new Set<object>();
  const retryAttempts = new Map<object, number>();
  const MAX_INSTALL_RETRIES = 3;
  const install = (agent: unknown): void => {
    if (!agent || typeof agent !== 'object' || disposers.has(agent)) return;
    const agentObject = agent as object;
    const sessionId = invocationSessionId(agent);
    let taskId: string | null = null;
    let readFailed = false;
    try { taskId = roleResumeTaskForSession(args.kanban, sessionId); } catch { readFailed = true; }
    if (!taskId) {
      // A transient projection read failure must not permanently remove the
      // legal /resume entry from a live role session. Keep the candidate for
      // bounded lifecycle retries; a definite no-match is not retried.
      if (readFailed && sessionId && (retryAttempts.get(agentObject) ?? 0) < MAX_INSTALL_RETRIES) {
        pendingAgents.add(agentObject);
      }
      return;
    }
    const agentCtx = agentCtxOf(agent);
    const commands = resolveCommands(agentCtx);
    if (!commands || typeof commands.register !== 'function') return;
    const existing = (() => {
      if (typeof commands.find !== 'function') return undefined;
      try { return commands.find(agent, ROLE_RESUME_COMMAND_NAME); } catch { return undefined; }
    })();
    if (existing?.definitionId === ROLE_RESUME_DEFINITION_ID) {
      pendingAgents.delete(agentObject);
      retryAttempts.delete(agentObject);
      return;
    }
    const definition = buildRoleResumeDefinition({ agent, taskId, kanban: args.kanban, ctx: args.ctx });
    try {
      const disposer = commands.register(definition);
      disposers.set(agent, typeof disposer === 'function' ? disposer as () => void : () => {});
      pendingAgents.delete(agentObject);
      retryAttempts.delete(agentObject);
    } catch (error) {
      const after = (() => {
        if (typeof commands.find !== 'function') return undefined;
        try { return commands.find(agent, ROLE_RESUME_COMMAND_NAME); } catch { return undefined; }
      })();
      if (after?.definitionId !== ROLE_RESUME_DEFINITION_ID) {
        console.warn('[dsh-swarm] role /resume registration failed for session ' + sessionId + ': ' + String(error));
      }
    }
  };
  const disposeAgent = (agent: unknown): void => {
    if (!agent || typeof agent !== 'object') return;
    const dispose = disposers.get(agent);
    disposers.delete(agent);
    pendingAgents.delete(agent);
    retryAttempts.delete(agent);
    try { dispose?.(); } catch { /* agent scope teardown already released the registration */ }
  };
  const retryPending = (agent: unknown): void => {
    if (!agent || typeof agent !== 'object' || !pendingAgents.has(agent)) return;
    const attempts = (retryAttempts.get(agent) ?? 0) + 1;
    retryAttempts.set(agent, attempts);
    pendingAgents.delete(agent);
    install(agent);
    if (!disposers.has(agent) && (retryAttempts.get(agent) ?? 0) >= MAX_INSTALL_RETRIES) {
      pendingAgents.delete(agent);
      retryAttempts.delete(agent);
    }
  };
  const listenerDisposers: Array<() => void> = [];
  const createdDispose = listeners.on('agent/created', (payload) => {
    install((payload as { agent?: unknown } | undefined)?.agent);
    return undefined;
  });
  if (typeof createdDispose === 'function') listenerDisposers.push(createdDispose as () => void);
  for (const eventName of ['agent/status', 'agent/inbox/inserted'] as const) {
    const dispose = listeners.on(eventName, (payload) => {
      retryPending((payload as { agent?: unknown } | undefined)?.agent);
      return undefined;
    });
    if (typeof dispose === 'function') listenerDisposers.push(dispose as () => void);
  }
  const disposedDispose = listeners.on('agent/disposed', (payload) => {
    disposeAgent((payload as { agent?: unknown } | undefined)?.agent);
    return undefined;
  });
  if (typeof disposedDispose === 'function') listenerDisposers.push(disposedDispose as () => void);
  const liveAgents = (args.ctx as unknown as { get?(name: string): unknown }).get?.('agents') as
    { list?(): unknown[] } | undefined;
  if (typeof liveAgents?.list === 'function') {
    try { for (const agent of liveAgents.list()) install(agent); } catch { /* inventory unavailable at wiring */ }
  }
  const cleanup = (): void => {
    for (const agent of [...disposers.keys()]) disposeAgent(agent);
    for (const dispose of listenerDisposers.splice(0)) {
      try { dispose(); } catch { /* context already disposed the listener */ }
    }
  };
  return cleanup;
}

function buildRoleResumeDefinition(args: {
  agent: unknown;
  taskId: string;
  kanban: KanbanService;
  ctx: Context;
}): ResumeCommandDefinition {
  return {
    definitionId: ROLE_RESUME_DEFINITION_ID,
    name: ROLE_RESUME_COMMAND_NAME,
    description: '恢复当前任务卡：中断时继续执行，待修订审批时重开 Ask Me，其他阻塞按原门禁恢复。',
    input: { hint: '[描述]' },
    handler: async (invocation) => {
      const commandId = typeof invocation?.commandId === 'string' ? invocation.commandId.trim() : '';
      if (!commandId) return { kind: 'error', text: '/resume 缺少宿主的命令回执，未执行恢复。' };
      const sessionId = invocationSessionId(invocation?.agent ?? args.agent);
      if (!sessionId) return { kind: 'error', text: '/resume 只能在绑定的任务卡会话中使用：当前会话身份不可用。' };
      const parsed = parseRoleResumeDescription(invocation?.rawInput);
      if (!parsed.ok) return { kind: 'error', text: '/resume 的可选描述必须是文本。' };
      let result: RoleResumeCommandResult;
      try {
        const state = args.kanban.snapshotSync();
        const task = state.tasks.get(args.taskId);
        const candidate = task && pendingRevision(state, task);
        if (task && candidate && state.chains.get(task.chainId)?.status === 'executing') {
          if (invocation.signal?.aborted || hostSessionId(sessionId) !== hostSessionId(task.sessionId)
            || !queueCardRevision(args.kanban, task.id, candidate, invocation.agent ?? args.agent)) {
            return { kind: 'error', text: '无法打开审批，请重新打开原 D 卡会话，再输入 /resume。' };
          }
          return { kind: 'success', text: '已请求在本卡打开 Ask Me。仅在你批准且系统核验成功后继续。' };
        }
        result = await runtimeControlFor(args.kanban).resumeFromRoleCommand({
          sessionId,
          taskId: args.taskId,
          commandId,
          ...(parsed.description === undefined ? {} : { continuationNote: parsed.description }),
        }, quiescenceHostOf(args.ctx));
      } catch (error) {
        return { kind: 'error', text: '/resume 执行失败：' + String(error instanceof Error ? error.message : error) };
      }
      if (!result.ok) return { kind: 'error', text: formatFailure(result) };
      return { kind: 'success', text: formatSuccess(args.taskId, result) };
    },
  };
}
