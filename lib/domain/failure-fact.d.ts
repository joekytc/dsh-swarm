/**
 * The eight failure facts, with their source and confidence.
 *
 * The approved rule is that a failure fact records where it came from and how
 * sure the system is, and that a role which blocks its own card may not
 * present itself as a machine-proven fact. One category never decides the
 * whole state on its own: the disposition follows from the fact.
 */
export type FailureFactCategory = 'correctable-input' | 'contract-evidence-missing' | 'real-quality-failure' | 'environment-unavailable' | 'runtime-assembly' | 'session-protocol' | 'permission-denied' | 'unknown';
/** Where the fact came from. */
export type FailureFactSource = 'system' | 'host' | 'gate' | 'tool' | 'role-report' | 'watchdog';
export type FailureConfidence = 'verified' | 'reported' | 'unknown';
/** What the failure means for the card. */
export type FailureDisposition = 'correctable' | 'blocked' | 'interrupted';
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
export declare function normalizeRoleReportedFact(fact: FailureFact): FailureFact;
/**
 * The disposition a failure fact implies.
 *
 * A correctable fact stays on the running card, a real obstacle blocks it and
 * a run or infrastructure failure interrupts it. The category alone never
 * decides: the source and confidence decide whether the fact was proven.
 */
export declare function dispositionOf(fact: FailureFact): FailureDisposition;
