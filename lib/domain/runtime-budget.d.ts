import type { BoundRuntimeToolResult, BoundRuntimeToolUse, RuntimeIdentity, RuntimePolicySnapshot, RuntimeTarget } from './runtime-execution.js';
export declare const DEFAULT_RUNTIME_POLICY: RuntimePolicySnapshot;
/** Exact reviewed tool names only; new tools default to the ordinary round cap. */
export declare function runtimeToolCounterClass(toolName: string): BoundRuntimeToolUse['use']['counterClass'];
export declare function countToolUses(uses: ReadonlyMap<string, BoundRuntimeToolUse> | Iterable<BoundRuntimeToolUse>, target: RuntimeTarget, roundId: string, toolName: string, counterClass?: BoundRuntimeToolUse['use']['counterClass']): number;
export declare function isToolCallAllowed(policy: RuntimePolicySnapshot, usedCalls: number, counterClass: BoundRuntimeToolUse['use']['counterClass']): boolean;
export declare function isRuntimeAttemptAllowed(policy: RuntimePolicySnapshot, ordinal: number): boolean;
export declare function countUnchangedFailures(uses: ReadonlyMap<string, BoundRuntimeToolUse>, results: ReadonlyMap<string, BoundRuntimeToolResult>, identity: RuntimeIdentity, toolName: string, signatureDigest: string, contextDigest: string, stableCode: string): number;
