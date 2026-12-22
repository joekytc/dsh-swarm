import { runtimeAttemptKey, validateRuntimeIdentity } from '../domain/runtime-execution.js';
const REGISTRY_KEY = '__dshSwarmRuntimeIdentityRegistry';
function registry() {
    const global = globalThis;
    const existing = global[REGISTRY_KEY];
    if (existing instanceof WeakMap)
        return existing;
    const created = new WeakMap();
    global[REGISTRY_KEY] = created;
    return created;
}
function requireAgent(agent) {
    if ((typeof agent !== 'object' && typeof agent !== 'function') || agent === null) {
        throw new Error('runtime identity binding requires an Agent object');
    }
}
function sameIdentity(left, right) {
    return runtimeAttemptKey(left) === runtimeAttemptKey(right);
}
/**
 * Bind one exact Agent incarnation to the currently reserved task attempt.
 *
 * Rebinding a different identity on the same Agent requires either verified
 * Host quiescence of the previous attempt, or an explicit statement that the
 * previous attempt is already terminal (`priorAttemptTerminal`). A settled
 * attempt has nothing left running under it, so the fence is unnecessary and
 * was what turned a live session into a permanently rejected one
 * (2026-11-26 P card: attempt settled, session alive, 68 tool calls rejected
 * as stale). A live attempt still requires quiescence, because its work may
 * genuinely still be running and its late calls must not be attributed to the
 * new attempt.
 */
export function bindRuntimeIdentity(agent, identityInput, opts = {}) {
    requireAgent(agent);
    const identity = validateRuntimeIdentity(identityInput);
    const map = registry();
    const current = map.get(agent);
    if (!current) {
        map.set(agent, { identity, generation: 1, quiesced: false, callIdentities: new Map() });
        return 1;
    }
    if (current.identity && sameIdentity(current.identity, identity)) {
        if (current.quiesced)
            throw new Error('runtime identity was already quiesced and cannot be reactivated');
        return current.generation;
    }
    if (!current.quiesced && opts.priorAttemptTerminal !== true) {
        throw new Error('runtime identity rebind requires verified Host quiescence of the previous attempt');
    }
    const generation = current.generation + 1;
    map.set(agent, { ...current, identity, generation, quiesced: false });
    current.onAttemptChange?.(identity);
    return generation;
}
/** True once this Agent incarnation has used the identity-aware runner setup, including while quiesced. */
export function hasRuntimeIdentityBinding(agent) {
    requireAgent(agent);
    return registry().has(agent);
}
/** Resolve the mutable identity for existing Agent hooks; null means the Agent is fenced. */
export function runtimeIdentityForAgent(agent, fallback) {
    requireAgent(agent);
    const current = registry().get(agent);
    if (current)
        return current.identity && !current.quiesced ? structuredClone(current.identity) : null;
    return fallback ? validateRuntimeIdentity(fallback) : null;
}
/** Observe identity changes on this Agent incarnation without widening tool-call authority. */
export function onRuntimeIdentityChange(agent, listener) {
    requireAgent(agent);
    const state = registry().get(agent);
    if (!state)
        throw new Error('runtime identity binding is required before observing changes');
    const previous = state.onAttemptChange;
    let current;
    current = identity => {
        if (state.onAttemptChange === current)
            listener(identity);
    };
    state.onAttemptChange = current;
    return () => {
        const state = registry().get(agent);
        if (state?.onAttemptChange !== current)
            return;
        state.onAttemptChange = previous;
    };
}
/** Called only after cancel + whenIdle + child/terminal checks succeed for this same Agent. */
export function markRuntimeAgentQuiescent(agent, identityInput) {
    requireAgent(agent);
    const identity = validateRuntimeIdentity(identityInput);
    const current = registry().get(agent);
    if (!current?.identity || !sameIdentity(current.identity, identity))
        return false;
    if (current.quiesced)
        return true;
    registry().set(agent, { ...current, quiesced: true });
    current.onAttemptChange?.(null);
    return true;
}
/** True when this Agent has already moved beyond the supplied older attempt. */
export function isRuntimeAgentBeyondAttempt(agent, identityInput) {
    requireAgent(agent);
    const identity = validateRuntimeIdentity(identityInput);
    const current = registry().get(agent);
    return !!current?.identity && !sameIdentity(current.identity, identity) && !current.quiesced;
}
/** True when this Agent incarnation has no in-memory binding after a plugin reload. */
export function hasNoRuntimeIdentityBinding(agent) {
    requireAgent(agent);
    return !registry().has(agent);
}
/** An old run's finally block may clear only its own generation, never a later binding. */
export function clearRuntimeIdentityForAgent(agent, identityInput, generation) {
    requireAgent(agent);
    const identity = validateRuntimeIdentity(identityInput);
    const current = registry().get(agent);
    if (!current?.identity || current.quiesced || current.generation !== generation || !sameIdentity(current.identity, identity))
        return false;
    registry().set(agent, { ...current, identity: null, quiesced: false });
    current.onAttemptChange?.(null);
    return true;
}
/** Freeze call ownership at admission so late result events remain bound to the attempt that admitted them. */
export function bindRuntimeToolCall(agent, callId, identityInput) {
    requireAgent(agent);
    if (typeof callId !== 'string' || !callId.trim())
        throw new Error('runtime tool call id is required');
    const identity = validateRuntimeIdentity(identityInput);
    const current = registry().get(agent);
    if (!current?.identity || current.quiesced || !sameIdentity(current.identity, identity)) {
        throw new Error('runtime tool call identity is not the Agent current attempt');
    }
    const existing = current.callIdentities.get(callId);
    if (existing && !sameIdentity(existing, identity))
        throw new Error('runtime callId crossed attempt identities');
    current.callIdentities.set(callId, identity);
}
export function runtimeIdentityForToolCall(agent, callId) {
    requireAgent(agent);
    const identity = registry().get(agent)?.callIdentities.get(callId);
    return identity ? structuredClone(identity) : null;
}
export function clearRuntimeToolCall(agent, callId, identityInput) {
    requireAgent(agent);
    const identity = validateRuntimeIdentity(identityInput);
    const current = registry().get(agent);
    const existing = current?.callIdentities.get(callId);
    if (!current || !existing || !sameIdentity(existing, identity))
        return false;
    current.callIdentities.delete(callId);
    return true;
}
