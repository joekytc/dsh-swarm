// src/domain/failure-write.ts
/**
 * The single authority that maps a signed failure fact to the event kind the
 * system is allowed to persist. A category never decides the state on its own:
 * the disposition does. Keeping this mapping in one module prevents a second
 * set of regex/string rules from quietly writing task/blocked for a plugin,
 * model or restart failure.
 */
import { dispositionOf, type FailureFact, type FailureFactCategory } from './failure-fact.js';
import type { RuntimeInterruption, RuntimeStopCode } from './runtime-execution.js';

export type FailureEventKind = 'task/completion-rejected' | 'runtime/interrupted' | 'task/blocked';

export function failureEventKind(fact: FailureFact): FailureEventKind {
  switch (fact.disposition) {
    case 'correctable': return 'task/completion-rejected';
    case 'interrupted': return 'runtime/interrupted';
    case 'blocked': return 'task/blocked';
  }
}

/** Only a real requirement-side obstacle may be written as task/blocked. */
export function assertRealBlock(fact: FailureFact): void {
  if (fact.disposition !== 'blocked') {
    throw new Error('failure fact is not a real block: disposition=' + fact.disposition
      + '; category=' + fact.category + '; code=' + fact.code);
  }
}

/** A signed fact carries no runtime stop code; derive one from its category. */
export function interruptionCodeOf(fact: FailureFact): RuntimeStopCode {
  switch (fact.category) {
    case 'environment-unavailable': return 'model-unavailable';
    case 'runtime-assembly': return 'runtime-unavailable';
    case 'session-protocol': return 'host-interrupted';
    default: return 'unknown';
  }
}

/** 'system' is not a legal runtime/interrupted source; a system check is a gate. */
export function interruptionSourceOf(fact: FailureFact): RuntimeInterruption['source'] {
  return fact.source === 'system' ? 'gate' : fact.source;
}

function ownerOf(category: FailureFactCategory): FailureFact['owner'] {
  switch (category) {
    case 'correctable-input':
    case 'contract-evidence-missing': return 'agent';
    case 'environment-unavailable':
    case 'session-protocol': return 'human-env';
    case 'permission-denied': return 'human-decision';
    default: return 'unknown';
  }
}

function defaultNextAction(disposition: FailureFact['disposition']): string {
  return disposition === 'correctable'
    ? 'Correct the listed fields and call kanban_complete again on this same task.'
    : 'Resume the same card after the runtime condition is restored; no work is discarded.';
}

/**
 * Build the fact a completion check signs before it writes any state event.
 * The write site supplies the category explicitly; the disposition is derived
 * by dispositionOf(), never from a reason regex or a free-form string.
 */
export function signedFailureFact(
  category: FailureFactCategory,
  code: string,
  detail: string,
  nextAction?: string,
): FailureFact {
  const owner = ownerOf(category);
  const probe: FailureFact = {
    category, source: 'system', confidence: 'verified', disposition: 'interrupted',
    code, detail, owner, supplyAt: 'the kanban_complete request', nextAction: '',
  };
  const disposition = dispositionOf(probe);
  return {
    ...probe,
    disposition,
    nextAction: nextAction ?? defaultNextAction(disposition),
  };
}
