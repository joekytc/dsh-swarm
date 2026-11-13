/**
 * The single authority that maps a signed failure fact to the event kind the
 * system is allowed to persist. A category never decides the state on its own:
 * the disposition does. Keeping this mapping in one module prevents a second
 * set of regex/string rules from quietly writing task/blocked for a plugin,
 * model or restart failure.
 */
import { type FailureFact, type FailureFactCategory } from './failure-fact.js';
import type { RuntimeInterruption, RuntimeStopCode } from './runtime-execution.js';
export type FailureEventKind = 'task/completion-rejected' | 'runtime/interrupted' | 'task/blocked';
export declare function failureEventKind(fact: FailureFact): FailureEventKind;
/** Only a real requirement-side obstacle may be written as task/blocked. */
export declare function assertRealBlock(fact: FailureFact): void;
/** A signed fact carries no runtime stop code; derive one from its category. */
export declare function interruptionCodeOf(fact: FailureFact): RuntimeStopCode;
/** 'system' is not a legal runtime/interrupted source; a system check is a gate. */
export declare function interruptionSourceOf(fact: FailureFact): RuntimeInterruption['source'];
/**
 * Build the fact a completion check signs before it writes any state event.
 * The write site supplies the category explicitly; the disposition is derived
 * by dispositionOf(), never from a reason regex or a free-form string.
 */
export declare function signedFailureFact(category: FailureFactCategory, code: string, detail: string, nextAction?: string): FailureFact;
