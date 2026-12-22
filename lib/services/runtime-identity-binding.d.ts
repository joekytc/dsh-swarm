import type { RuntimeIdentity } from '../domain/runtime-execution.js';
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
export declare function bindRuntimeIdentity(agent: object, identityInput: RuntimeIdentity, opts?: {
    priorAttemptTerminal?: boolean;
}): number;
/** True once this Agent incarnation has used the identity-aware runner setup, including while quiesced. */
export declare function hasRuntimeIdentityBinding(agent: object): boolean;
/** Resolve the mutable identity for existing Agent hooks; null means the Agent is fenced. */
export declare function runtimeIdentityForAgent(agent: object, fallback?: RuntimeIdentity): RuntimeIdentity | null;
/** Observe identity changes on this Agent incarnation without widening tool-call authority. */
export declare function onRuntimeIdentityChange(agent: object, listener: (identity: RuntimeIdentity | null) => void): () => void;
/** Called only after cancel + whenIdle + child/terminal checks succeed for this same Agent. */
export declare function markRuntimeAgentQuiescent(agent: object, identityInput: RuntimeIdentity): boolean;
/** True when this Agent has already moved beyond the supplied older attempt. */
export declare function isRuntimeAgentBeyondAttempt(agent: object, identityInput: RuntimeIdentity): boolean;
/** True when this Agent incarnation has no in-memory binding after a plugin reload. */
export declare function hasNoRuntimeIdentityBinding(agent: object): boolean;
/** An old run's finally block may clear only its own generation, never a later binding. */
export declare function clearRuntimeIdentityForAgent(agent: object, identityInput: RuntimeIdentity, generation: number): boolean;
/** Freeze call ownership at admission so late result events remain bound to the attempt that admitted them. */
export declare function bindRuntimeToolCall(agent: object, callId: string, identityInput: RuntimeIdentity): void;
export declare function runtimeIdentityForToolCall(agent: object, callId: string): RuntimeIdentity | null;
export declare function clearRuntimeToolCall(agent: object, callId: string, identityInput: RuntimeIdentity): boolean;
