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
  maxCallsPerToolPerRound: 50,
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
  'kanban_show', 'kanban_chain', 'kanban_list', 'kanban_completion_descriptor',
  'spec_card_view', 'wiki_read', 'wiki_search',
  'ocr_review',
]);

const HOST_OWNED_TOOLS: ReadonlySet<string> = new Set([
  'read', 'write', 'edit', 'bash', 'pwsh', 'glob', 'grep', 'ls', 'find', 'todo_write', 'working_directory',
  'create_worktree', 'job_list', 'job_output', 'job_kill', 'subagent', 'subagent_fork', 'list_agents',
]);

/**
 * Exact reviewed tool names only; new tools default to the ordinary round cap.
 *
 * `dryRun` is a read-only probe, not a submission: it never advances the task
 * (preflightCompletion with recordRejection:false). Counting it as closeout
 * made every diagnostic probe spend the same budget as a real submission, so a
 * model that probed its payload could exhaust the budget before it ever
 * submitted (2026-11-26 P card: 15 dryRun calls, 1 real submission).
 */
export function runtimeToolCounterClass(
  toolName: string,
  args?: Readonly<Record<string, unknown>> | null,
): BoundRuntimeToolUse['use']['counterClass'] {
  if (toolName === 'kanban_complete') {
    return args?.['dryRun'] === true ? 'read-only' : 'closeout';
  }
  if (toolName === 'kanban_heartbeat') return 'heartbeat';
  if (RUNTIME_READ_ONLY_TOOLS.has(toolName)) return 'read-only';
  if (HOST_OWNED_TOOLS.has(toolName)) return 'host-owned';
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
  counterClass: BoundRuntimeToolUse['use']['counterClass'] = 'ordinary',
): number {
  let count = 0;
  for (const entry of uses instanceof Map ? uses.values() : uses) {
    if (entry.use.counterClass === counterClass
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
  if (counterClass !== 'ordinary' && counterClass !== 'closeout') return true;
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
