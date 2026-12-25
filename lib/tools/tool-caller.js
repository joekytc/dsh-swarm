import { activeSessionPresetOf } from '../dispatcher/session-preset.js';
import { isMainSessionActivated } from './main-session-activation.js';
/** Resolve the executing agent's current mode. Missing/unknown identities fail closed. */
export function resolveCaller(exec, boundTaskId, ctx) {
    const agent = exec.agent;
    if (!agent || typeof agent !== 'object' || !agent.session?.header) {
        throw new Error('permission denied: unresolved tool caller (missing exec.agent session)');
    }
    const preset = activeSessionPresetOf(ctx ?? agent.ctx, agent);
    let actor;
    if (preset === 'swarm' || preset === 'ptc' || isMainSessionActivated(agent)) {
        const { origin, delegationDepth } = agent.session.header;
        if (origin === 'subagent' || (delegationDepth !== undefined && delegationDepth !== 0)) {
            throw new Error('permission denied: main-session authority requires a top-level session');
        }
        actor = 'human';
    }
    else if (preset === 'dt')
        actor = 'dt';
    else {
        const role = preset.startsWith('kanban-') ? preset.slice('kanban-'.length) : '';
        if (role !== 'p' && role !== 'pt' && role !== 'dt' && role !== 'w' && role !== 'd' && role !== 'v') {
            throw new Error(`permission denied: unknown tool caller preset '${preset}' — use swarm for main-session planning tools`);
        }
        actor = role;
    }
    return { actor, boundTaskId };
}
