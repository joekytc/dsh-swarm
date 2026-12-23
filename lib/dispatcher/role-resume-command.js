import { taskIdFromRoleSessionId } from '../domain/session-rotation.js';
import { runtimeControlFor } from '../services/runtime-control.js';
/** Stable scoped identity for the role-card `/resume` command definition. */
export const ROLE_RESUME_DEFINITION_ID = 'dsh-swarm/resume:v1';
export const ROLE_RESUME_COMMAND_NAME = 'resume';
/** Parse the optional text after `/resume`; separators and outer spaces are not part of the description. */
export function parseRoleResumeDescription(rawInput) {
    if (typeof rawInput !== 'string')
        return { ok: false };
    const description = rawInput.trim();
    return description.length > 0 ? { ok: true, description } : { ok: true };
}
function resolveCommands(agentCtx) {
    if (!agentCtx || typeof agentCtx !== 'object')
        return undefined;
    const getter = agentCtx.get;
    if (typeof getter !== 'function')
        return undefined;
    try {
        const service = getter.call(agentCtx, 'commands');
        return service && typeof service.register === 'function' ? service : undefined;
    }
    catch {
        return undefined;
    }
}
function invocationSessionId(agent) {
    if (!agent || typeof agent !== 'object')
        return '';
    const value = agent;
    const id = value.session?.header?.id ?? value.id;
    return typeof id === 'string' ? id.trim() : '';
}
function quiescenceHostOf(ctx) {
    const get = (name) => {
        try {
            const service = ctx.get(name);
            return service;
        }
        catch {
            return undefined;
        }
    };
    return {
        agents: get('agents'),
        terminals: get('terminals'),
        jobs: get('jobs'),
        subagents: get('subagents'),
    };
}
function formatFailure(result) {
    return `${result.code}: ${result.detail}`;
}
function formatSuccess(taskId, result) {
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
export function installRoleResumeCommand(args) {
    const commands = resolveCommands(args.agentCtx);
    if (!commands)
        return false;
    const existing = (() => {
        if (typeof commands.find !== 'function')
            return undefined;
        try {
            return commands.find(args.agent, ROLE_RESUME_COMMAND_NAME);
        }
        catch {
            return undefined;
        }
    })();
    if (existing?.definitionId === ROLE_RESUME_DEFINITION_ID)
        return false;
    const definition = buildRoleResumeDefinition(args);
    try {
        const dispose = commands.register(definition);
        if (typeof dispose === 'function' && typeof args.ctx.effect === 'function') {
            args.ctx.effect(() => dispose);
        }
        return true;
    }
    catch (error) {
        const after = (() => {
            if (typeof commands.find !== 'function')
                return undefined;
            try {
                return commands.find(args.agent, ROLE_RESUME_COMMAND_NAME);
            }
            catch {
                return undefined;
            }
        })();
        if (after?.definitionId === ROLE_RESUME_DEFINITION_ID)
            return false;
        throw error;
    }
}
function agentCtxOf(agent) {
    return agent && typeof agent === 'object' ? agent.ctx : undefined;
}
/** Resolve the owning task only when this exact session incarnation is bound to it. */
export function roleResumeTaskForSession(kanban, sessionId) {
    if (typeof sessionId !== 'string' || !sessionId.trim())
        return null;
    const taskId = taskIdFromRoleSessionId(sessionId);
    if (!taskId)
        return null;
    const task = kanban.snapshotSync().tasks.get(taskId);
    if (!task)
        return null;
    return task.sessionId === sessionId || task.resumeSessionId === sessionId ? taskId : null;
}
/**
 * Keep `/resume` available on every live task-role session, including sessions
 * the Host resumes for the UI after a restart (those run only the preset mount,
 * not `createTaskSetup`). The command still derives the task and every check
 * from persisted state and the Host-minted command identity.
 */
export function registerRoleResumeCommands(args) {
    const listeners = args.ctx;
    if (typeof listeners.on !== 'function')
        return () => { };
    const disposers = new Map();
    const install = (agent) => {
        if (!agent || typeof agent !== 'object' || disposers.has(agent))
            return;
        const sessionId = invocationSessionId(agent);
        let taskId;
        try {
            taskId = roleResumeTaskForSession(args.kanban, sessionId);
        }
        catch {
            taskId = null;
        }
        if (!taskId)
            return;
        const agentCtx = agentCtxOf(agent);
        const commands = resolveCommands(agentCtx);
        if (!commands || typeof commands.register !== 'function')
            return;
        const existing = (() => {
            if (typeof commands.find !== 'function')
                return undefined;
            try {
                return commands.find(agent, ROLE_RESUME_COMMAND_NAME);
            }
            catch {
                return undefined;
            }
        })();
        if (existing?.definitionId === ROLE_RESUME_DEFINITION_ID)
            return;
        const definition = buildRoleResumeDefinition({ agent, taskId, kanban: args.kanban, ctx: args.ctx });
        try {
            const disposer = commands.register(definition);
            disposers.set(agent, typeof disposer === 'function' ? disposer : () => { });
        }
        catch (error) {
            const after = (() => {
                if (typeof commands.find !== 'function')
                    return undefined;
                try {
                    return commands.find(agent, ROLE_RESUME_COMMAND_NAME);
                }
                catch {
                    return undefined;
                }
            })();
            if (after?.definitionId !== ROLE_RESUME_DEFINITION_ID) {
                console.warn('[dsh-swarm] role /resume registration failed for session ' + sessionId + ': ' + String(error));
            }
        }
    };
    const disposeAgent = (agent) => {
        if (!agent || typeof agent !== 'object')
            return;
        const dispose = disposers.get(agent);
        disposers.delete(agent);
        try {
            dispose?.();
        }
        catch { /* agent scope teardown already released the registration */ }
    };
    const listenerDisposers = [];
    const createdDispose = listeners.on('agent/created', (payload) => {
        install(payload?.agent);
        return undefined;
    });
    if (typeof createdDispose === 'function')
        listenerDisposers.push(createdDispose);
    const disposedDispose = listeners.on('agent/disposed', (payload) => {
        disposeAgent(payload?.agent);
        return undefined;
    });
    if (typeof disposedDispose === 'function')
        listenerDisposers.push(disposedDispose);
    const liveAgents = args.ctx.get?.('agents');
    if (typeof liveAgents?.list === 'function') {
        try {
            for (const agent of liveAgents.list())
                install(agent);
        }
        catch { /* inventory unavailable at wiring */ }
    }
    const cleanup = () => {
        for (const agent of [...disposers.keys()])
            disposeAgent(agent);
        for (const dispose of listenerDisposers.splice(0)) {
            try {
                dispose();
            }
            catch { /* context already disposed the listener */ }
        }
    };
    return cleanup;
}
function buildRoleResumeDefinition(args) {
    return {
        definitionId: ROLE_RESUME_DEFINITION_ID,
        name: ROLE_RESUME_COMMAND_NAME,
        description: '恢复当前任务卡：中断时继续执行，阻塞时按原门禁解除阻塞并继续。',
        input: { hint: '[描述]' },
        handler: async (invocation) => {
            const commandId = typeof invocation?.commandId === 'string' ? invocation.commandId.trim() : '';
            if (!commandId)
                return { kind: 'error', text: '/resume 缺少宿主的命令回执，未执行恢复。' };
            const sessionId = invocationSessionId(invocation?.agent ?? args.agent);
            if (!sessionId)
                return { kind: 'error', text: '/resume 只能在绑定的任务卡会话中使用：当前会话身份不可用。' };
            const parsed = parseRoleResumeDescription(invocation?.rawInput);
            if (!parsed.ok)
                return { kind: 'error', text: '/resume 的可选描述必须是文本。' };
            let result;
            try {
                result = await runtimeControlFor(args.kanban).resumeFromRoleCommand({
                    sessionId,
                    taskId: args.taskId,
                    commandId,
                    ...(parsed.description === undefined ? {} : { continuationNote: parsed.description }),
                }, quiescenceHostOf(args.ctx));
            }
            catch (error) {
                return { kind: 'error', text: '/resume 执行失败：' + String(error instanceof Error ? error.message : error) };
            }
            if (!result.ok)
                return { kind: 'error', text: formatFailure(result) };
            return { kind: 'success', text: formatSuccess(args.taskId, result) };
        },
    };
}
