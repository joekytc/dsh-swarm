import type { Actor } from '../domain/permissions.js';
import { sessionPresetOf, type PresetCtxLike } from '../dispatcher/session-preset.js';

/** Narrow ToolRunContext surface; task binding belongs to the factory closure. */
export interface ToolExecContext { agent?: unknown; signal?: AbortSignal }
export interface ToolCaller { actor: Actor; boundTaskId?: string }
export type GetToolCaller = (exec?: ToolExecContext) => ToolCaller;

/** Resolve the executing agent's current mode. Missing/unknown identities fail closed. */
export function resolveCaller(exec: ToolExecContext, boundTaskId?: string, ctx?: PresetCtxLike): ToolCaller {
  const agent = exec.agent as { ctx?: unknown; session?: { header?: unknown } } | undefined;
  if (!agent || typeof agent !== 'object' || !agent.session?.header) {
    throw new Error('permission denied: unresolved tool caller (missing exec.agent session)');
  }
  const preset = sessionPresetOf(ctx ?? agent.ctx as PresetCtxLike | undefined, agent);
  let actor: Actor;
  if (preset === '' || preset === 'swarm' || preset === 'ptc') actor = 'human';
  else if (preset === 'dt') actor = 'dt';
  else {
    const role = preset.startsWith('kanban-') ? preset.slice('kanban-'.length) : '';
    if (role !== 'p' && role !== 'pt' && role !== 'dt' && role !== 'w' && role !== 'd' && role !== 'v') {
      throw new Error(`permission denied: unknown tool caller preset '${preset}' — use swarm for main-session planning tools`);
    }
    actor = role;
  }
  return { actor, boundTaskId };
}
