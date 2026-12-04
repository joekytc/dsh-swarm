// src/domain/failure-fact.ts
/**
 * The eight failure facts, with their source and confidence.
 *
 * The approved rule is that a failure fact records where it came from and how
 * sure the system is, and that a role which blocks its own card may not
 * present itself as a machine-proven fact. One category never decides the
 * whole state on its own: the disposition follows from the fact.
 */

export type FailureFactCategory =
  | 'correctable-input'
  | 'contract-evidence-missing'
  | 'real-quality-failure'
  | 'environment-unavailable'
  | 'runtime-assembly'
  | 'session-protocol'
  | 'permission-denied'
  | 'unknown';

/** Where the fact came from. */
export type FailureFactSource =
  | 'system'        // a system check produced it
  | 'host'         // the host reported it
  | 'gate'         // an execution gate produced it
  | 'tool'         // a tool result produced it
  | 'role-report'   // the role reported it
  | 'watchdog';     // the watchdog produced it

export type FailureConfidence = 'verified' | 'reported' | 'unknown';

/** What the failure means for the card. */
export type FailureDisposition =
  | 'correctable'   // the role can fix it and retry on the same card
  | 'blocked'       // a real obstacle that needs a human disposition
  | 'interrupted';  // a run or infrastructure failure; the card keeps its work

export interface FailureFact {
  category: FailureFactCategory;
  source: FailureFactSource;
  confidence: FailureConfidence;
  disposition: FailureDisposition;
  /** The machine-readable code of the failure. */
  code: string;
  /** What is missing. */
  detail: string;
  /** Who can supply it. */
  owner: 'agent' | 'human-decision' | 'human-env' | 'upstream' | 'unknown';
  /** Where the user can supply it. */
  supplyAt: string;
  /** How to continue afterwards. */
  nextAction: string;
}

/**
 * A role that reports its own failure is never a machine-proven fact.
 *
 * The category stays the same — the fact is still real — but the confidence
 * drops to `reported` and the disposition becomes `correctable`, because a
 * role-reported failure is the role's own statement, not a system verdict.
 */
export function normalizeRoleReportedFact(fact: FailureFact): FailureFact {
  if (fact.source !== 'role-report') return fact;
  return {
    ...fact,
    confidence: 'reported',
    disposition: 'correctable',
  };
}

/**
 * The disposition a failure fact implies.
 *
 * A correctable fact stays on the running card, a real obstacle blocks it and
 * a run or infrastructure failure interrupts it. The category alone never
 * decides: the source and confidence decide whether the fact was proven.
 */
export function dispositionOf(fact: FailureFact): FailureDisposition {
  if (fact.source === 'role-report') return 'correctable';
  if (fact.confidence === 'unknown') return 'interrupted';
  switch (fact.category) {
    case 'correctable-input':
      return 'correctable';
    case 'contract-evidence-missing':
      return 'correctable';
    case 'real-quality-failure':
      return 'blocked';
    case 'environment-unavailable':
      return 'interrupted';
    case 'runtime-assembly':
      return 'interrupted';
    case 'session-protocol':
      return 'interrupted';
    case 'permission-denied':
      return 'blocked';
    case 'unknown':
      return 'interrupted';
  }
}

