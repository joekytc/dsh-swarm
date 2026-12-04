import type { BoundRuntimeToolResult, BoundRuntimeToolUse, RuntimeIdentity, RuntimePolicySnapshot, RuntimeTarget } from './runtime-execution.js';
export declare const DEFAULT_RUNTIME_POLICY: RuntimePolicySnapshot;
/**
 * Exact reviewed tool names only; new tools default to the ordinary round cap.
 *
 * `dryRun` is a read-only probe, not a submission: it never advances the task
 * (preflightCompletion with recordRejection:false). Counting it as closeout
 * made every diagnostic probe spend the same budget as a real submission, so a
 * model that probed its payload could exhaust the budget before it ever
 * submitted (2026-11-26 P card: 15 dryRun calls, 1 real submission).
 */
export declare function runtimeToolCounterClass(toolName: string, args?: Readonly<Record<string, unknown>> | null): BoundRuntimeToolUse['use']['counterClass'];
export declare function countToolUses(uses: ReadonlyMap<string, BoundRuntimeToolUse> | Iterable<BoundRuntimeToolUse>, target: RuntimeTarget, roundId: string, toolName: string, counterClass?: BoundRuntimeToolUse['use']['counterClass']): number;
export declare function isToolCallAllowed(policy: RuntimePolicySnapshot, usedCalls: number, counterClass: BoundRuntimeToolUse['use']['counterClass']): boolean;
export declare function isRuntimeAttemptAllowed(policy: RuntimePolicySnapshot, ordinal: number): boolean;
export declare function countUnchangedFailures(uses: ReadonlyMap<string, BoundRuntimeToolUse>, results: ReadonlyMap<string, BoundRuntimeToolResult>, identity: RuntimeIdentity, toolName: string, signatureDigest: string, contextDigest: string, stableCode: string): number;
