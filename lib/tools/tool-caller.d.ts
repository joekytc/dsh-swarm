import type { Actor } from '../domain/permissions.js';
import { type PresetCtxLike } from '../dispatcher/session-preset.js';
/** Narrow ToolRunContext surface; task binding belongs to the factory closure. */
export interface ToolExecContext {
    agent?: unknown;
    signal?: AbortSignal;
    callId?: string;
}
export interface ToolCaller {
    actor: Actor;
    boundTaskId?: string;
}
export type GetToolCaller = (exec?: ToolExecContext) => ToolCaller;
/** Resolve the executing agent's current mode. Missing/unknown identities fail closed. */
export declare function resolveCaller(exec: ToolExecContext, boundTaskId?: string, ctx?: PresetCtxLike): ToolCaller;
