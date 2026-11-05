// src/domain/failure-fact.ts
/**
 * The eight failure facts, with their source and confidence.
 *
 * The approved rule is that a failure fact records where it came from and how
 * sure the system is, and that a role which blocks its own card may not
 * present itself as a machine-proven fact. One category never decides the
 * whole state on its own: the disposition follows from the fact.
 */
/**
 * A role that reports its own failure is never a machine-proven fact.
 *
 * The category stays the same — the fact is still real — but the confidence
 * drops to `reported` and the disposition becomes `correctable`, because a
 * role-reported failure is the role's own statement, not a system verdict.
 */
export function normalizeRoleReportedFact(fact) {
    if (fact.source !== 'role-report')
        return fact;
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
export function dispositionOf(fact) {
    if (fact.source === 'role-report')
        return 'correctable';
    if (fact.confidence === 'unknown')
        return 'interrupted';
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
