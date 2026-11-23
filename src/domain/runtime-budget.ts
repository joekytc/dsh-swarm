import type {
  BoundRuntimeToolResult,
  BoundRuntimeToolUse,
  RuntimeIdentity,
  RuntimePolicySnapshot,
  RuntimeTarget,
} from './runtime-execution.js';
import { runtimeTargetKey } from './runtime-execution.js';

export const DEFAULT_RUNTIME_POLICY: RuntimePolicySnapshot = Object.freeze({
  maxAttemptsPerRound: 3,
  maxCallsPerToolPerRound: 20,
  unchangedFailureLimit: 3,
  closeoutReminders: 1,
  maxTrueGreenFailures: 5,
  maxReworksPerRole: Object.freeze({ pt: 3, dt: 3 }),
  probeTimeoutMs: 5_000,
  launchTimeoutMs: 60_000,
  retryDelaysMs: Object.freeze([5_000, 10_000]) as unknown as number[],
  heartbeat: Object.freeze({
    minIntervalMs: 60_000,
    maxCountedCalls: 240,
    maxTotalCalls: 15_000,
  }),
});

const RUNTIME_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'kanban_show', 'kanban_chain', 'kanban_list', 'spec_card_view', 'wiki_read', 'wiki_search',
  'read', 'glob', 'grep', 'ls', 'find', 'ocr_review',
]);

/** Exact reviewed tool names only; new tools default to the ordinary round cap. */
export function runtimeToolCounterClass(toolName: string): BoundRuntimeToolUse['use']['counterClass'] {
  if (toolName === 'kanban_heartbeat') return 'heartbeat';
  if (RUNTIME_READ_ONLY_TOOLS.has(toolName)) return 'read-only';
  return 'ordinary';
}

function sameTarget(left: RuntimeTarget, right: RuntimeTarget): boolean {
  return runtimeTargetKey(left) === runtimeTargetKey(right);
}

export function countToolUses(
  uses: ReadonlyMap<string, BoundRuntimeToolUse> | Iterable<BoundRuntimeToolUse>,
  target: RuntimeTarget,
  roundId: string,
  toolName: string,
): number {
  let count = 0;
  for (const entry of uses instanceof Map ? uses.values() : uses) {
    if (entry.use.counterClass === 'ordinary'
      && entry.identity.roundId === roundId
      && entry.use.tool === toolName
      && sameTarget(entry.identity.target, target)) count++;
  }
  return count;
}

export function isToolCallAllowed(
  policy: RuntimePolicySnapshot,
  usedCalls: number,
  counterClass: BoundRuntimeToolUse['use']['counterClass'],
): boolean {
  if (!Number.isSafeInteger(usedCalls) || usedCalls < 0) return false;
  if (counterClass !== 'ordinary') return true;
  return usedCalls < policy.maxCallsPerToolPerRound;
}

export function isRuntimeAttemptAllowed(policy: RuntimePolicySnapshot, ordinal: number): boolean {
  return Number.isSafeInteger(ordinal) && ordinal >= 1 && ordinal <= policy.maxAttemptsPerRound;
}

export function countUnchangedFailures(
  uses: ReadonlyMap<string, BoundRuntimeToolUse>,
  results: ReadonlyMap<string, BoundRuntimeToolResult>,
  identity: RuntimeIdentity,
  toolName: string,
  signatureDigest: string,
  contextDigest: string,
  stableCode: string,
): number {
  let count = 0;
  for (const entry of uses.values()) {
    if (entry.identity.roundId !== identity.roundId
      || entry.identity.attemptId !== identity.attemptId
      || !sameTarget(entry.identity.target, identity.target)
      || entry.use.tool !== toolName
      || entry.use.signatureDigest !== signatureDigest
      || entry.use.contextDigest !== contextDigest) continue;
    const prefix = JSON.stringify([runtimeTargetKey(identity.target), identity.roundId, identity.attemptId, identity.sessionId, entry.use.callId]);
    const result = results.get(JSON.stringify([prefix, 'final']));
    if (result?.result.outcome === 'failure' && result.result.stableCode === stableCode) count++;
  }
  return count;
}
