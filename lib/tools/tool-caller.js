import { sessionPresetOf } from '../dispatcher/session-preset.js';
/** Resolve the executing agent's current mode. Missing/unknown identities fail closed. */
export function resolveCaller(exec, boundTaskId, ctx) {
    const agent = exec.agent;
    if (!agent || typeof agent !== 'object' || !agent.session?.header) {
        throw new Error('permission denied: unresolved tool caller (missing exec.agent session)');
    }
    const preset = sessionPresetOf(ctx ?? agent.ctx, agent);
    let actor;
    if (preset === '' || preset === 'swarm' || preset === 'ptc')
        actor = 'human';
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
