import type { Context } from '@deepseek-ai/cordis';
import type { KanbanService } from '../domain/kanban-service.js';
/** Stable scoped identity for the role-card `/resume` command definition. */
export declare const ROLE_RESUME_DEFINITION_ID = "dsh-swarm/resume:v1";
export declare const ROLE_RESUME_COMMAND_NAME = "resume";
/** Parse the optional text after `/resume`; separators and outer spaces are not part of the description. */
export declare function parseRoleResumeDescription(rawInput: unknown): {
    ok: true;
    description?: string;
} | {
    ok: false;
};
/**
 * Register the scoped `/resume` command on one task-role agent.
 *
 * Command handlers run in the agent scope without a model turn. The handler
 * only accepts the host-minted commandId and the optional description; the
 * target task/session, interruption or block epoch, and Host quiescence proof
 * are all derived server-side by RuntimeControlService.
 */
export declare function installRoleResumeCommand(args: {
    agentCtx: unknown;
    agent: unknown;
    taskId: string;
    kanban: KanbanService;
    ctx: Context;
}): boolean;
/** Resolve the owning task only when this exact session incarnation is bound to it. */
export declare function roleResumeTaskForSession(kanban: KanbanService, sessionId: string | null | undefined): string | null;
/**
 * Keep `/resume` available on every live task-role session, including sessions
 * the Host resumes for the UI after a restart (those run only the preset mount,
 * not `createTaskSetup`). The command still derives the task and every check
 * from persisted state and the Host-minted command identity.
 */
export declare function registerRoleResumeCommands(args: {
    ctx: Context;
    kanban: KanbanService;
}): () => void;
