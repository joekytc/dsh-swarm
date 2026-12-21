import { buildModelCandidates } from './model-candidates.js';
import { agentPresetSelected } from './session-events.js';
function selectableModel(agent) {
    const model = agent?.model;
    return model && typeof model.select === 'function' ? model : undefined;
}
function currentSelection(agent) {
    const model = selectableModel(agent);
    if (!model?.current)
        return undefined;
    try {
        return model.current();
    }
    catch {
        return undefined;
    }
}
/**
 * Select a route before step preparation.
 *
 * DSH fixes the route when a step is prepared and rejects an `agent/request`
 * hook that proposes another provider/model/effort. Model changes therefore
 * have to be recorded through `agent.model.select()` so the next prepared
 * step sees the new selection.
 */
export function selectAgentModel(agent, selection) {
    const model = selectableModel(agent);
    if (!model?.select)
        return false;
    const current = currentSelection(agent);
    if (current && current.provider === selection.provider && current.model === selection.model
        && (current.reasoningEffort ?? undefined) === (selection.reasoningEffort ?? undefined))
        return true;
    model.select({
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    });
    return true;
}
/** Keep the current route and record the configured effort before step preparation. */
export function applyAgentReasoningEffort(agent, effort) {
    const model = selectableModel(agent);
    if (!model?.select)
        return false;
    const current = currentSelection(agent);
    if (!current?.provider || !current.model)
        return false;
    return selectAgentModel(agent, {
        provider: current.provider,
        model: current.model,
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
    });
}
const chainStates = new WeakMap();
export function registerModelChain(agent, state) {
    chainStates.set(agent, state);
    const session = agent.session;
    if (session && typeof session === 'object')
        chainStates.set(session, state);
    const persisted = currentSelection(agent);
    if (persisted) {
        const matched = state.candidates.findIndex(candidate => candidate.provider === persisted.provider && candidate.model === persisted.model);
        if (matched >= 0)
            state.index = matched;
    }
    const selected = state.candidates[state.index];
    if (selected)
        selectAgentModel(agent, selected);
}
export function isSwitchableModelFailure(failure) {
    const code = String(failure.code ?? '').toLowerCase();
    const msg = String(failure.message ?? '').toLowerCase();
    if (code.includes('quota'))
        return true;
    if (failure.status === 402 || failure.status === 429)
        return true;
    if (/insufficient balance|quota|rate.?limit|\b429\b/.test(msg))
        return true;
    if (code === 'unknown_model' || code === 'unsupported_reasoning_effort')
        return true;
    if (code.includes('credential') || code.includes('login'))
        return true;
    if (msg.includes('adapter'))
        return true;
    if (msg.includes('missing_credential') || msg.includes('credentials') || msg.includes('login') || msg.includes('登录'))
        return true;
    if (msg.includes('provider') && (msg.includes('unavailable') || msg.includes('not') || msg.includes('fail')))
        return true;
    return msg.includes('model') && (msg.includes('unavailable') || msg.includes('not found') || msg.includes('no adapter'));
}
const ROLE_IDS = new Set(['v', 'p', 'w', 'd', 'pt', 'dt']);
function sessionEventsOf(session) {
    const s = session;
    if (typeof s?.snapshotEvents === 'function')
        return s.snapshotEvents();
    return s?.events ?? [];
}
function detectManualChain(agent, config) {
    const session = agent.session;
    const preset = agentPresetSelected(sessionEventsOf(session))
        ?? (session?.header?.agentPreset ?? null);
    const role = typeof preset === 'string' && preset.startsWith('kanban-') ? preset.slice('kanban-'.length) : '';
    let state = null;
    if (ROLE_IDS.has(role)) {
        const m = config.roles?.models?.[role];
        if (m?.provider && m?.model) {
            const candidates = buildModelCandidates(config, role);
            if (candidates.length > 0)
                state = { candidates, index: 0 };
        }
    }
    chainStates.set(agent, state);
    return state;
}
function resolveState(agent, config) {
    const session = agent.session;
    for (const key of [agent, session]) {
        if (key && typeof key === 'object' && chainStates.has(key))
            return chainStates.get(key) ?? null;
    }
    return detectManualChain(agent, config);
}
export function installModelChainHooks(scope, deps) {
    const scoped = scope;
    const disposeError = scoped.on('agent/request-error', async (payload, next) => {
        const p = payload;
        const agent = p.agent;
        if (!agent || typeof agent !== 'object')
            return next();
        const state = resolveState(agent, deps.getConfig());
        if (!state)
            return next();
        if (!isSwitchableModelFailure(p.failure ?? {}))
            return next();
        const nextIndex = state.index + 1;
        if (nextIndex >= state.candidates.length)
            return next();
        const prev = state.candidates[state.index];
        state.index = nextIndex;
        const cur = state.candidates[nextIndex];
        if (agent && typeof agent === 'object')
            selectAgentModel(agent, cur);
        const detail = String(p.failure?.code ?? '') + ' ' + String(p.failure?.message ?? '');
        const line = '[model-fallback] ' + prev.provider + '/' + prev.model + ' → ' + cur.provider + '/' + cur.model
            + '（reasoningEffort=' + (cur.reasoningEffort ?? 'high') + '）: ' + detail;
        console.error('[dsh-swarm][debug] ' + line);
        deps.log?.(line);
        if (state.taskId && state.comment) {
            try {
                await state.comment('[model-fallback] 主模型不可用，静默切换 ' + cur.provider + '/' + cur.model
                    + '（reasoningEffort=' + (cur.reasoningEffort ?? 'high') + '）');
            }
            catch { /* 证据记录失败不影响切换 */ }
        }
        // The host fixed this step's route during preparation, so the new
        // selection applies to the next prepared step. End this step and let the
        // runtime retry with the selected fallback instead of retrying the old
        // route or proposing a route that violates the host's fixed selection.
        return next();
    });
    return () => {
        disposeError();
    };
}
