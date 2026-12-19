import { canonicalDigest } from './execution-contract.js';
import { currentReviewDeliveryCommit } from './current-review-evidence.js';
import { contractW3PublicationBlockers } from './review-target.js';
import { isReplacedTask } from './task-parents.js';
function sameRef(left, right) {
    return left.id === right.id && left.revision === right.revision && left.digest === right.digest;
}
/** A superseded delivery cannot be treated as the final reviewed delivery. */
export function hasDeliverySuccessor(state, chainId, parent) {
    return [...state.tasks.values()].some(task => {
        if (task.chainId !== chainId || task.assignee !== 'd' || task.mode !== 'execute')
            return false;
        const seen = new Set();
        let next = task.reworkOfTaskId;
        while (next && !seen.has(next)) {
            if (next === parent.id)
                return task.status !== 'archived' || parent.reviewStatus !== 'waived';
            seen.add(next);
            next = state.tasks.get(next)?.reworkOfTaskId ?? null;
        }
        return false;
    });
}
/**
 * Select the single final D for a W3 task.
 *
 * A D rework chain leaves the root D and the rework D both terminal, so the
 * plain parent resolver returns two D parents and the publication gate refuses
 * the W3. The final D is the one that carries an accepted delivery review for
 * the current policy and plan. No accepted review, or more than one candidate,
 * fails closed instead of guessing.
 */
export function selectFinalDParent(state, chainId, candidateDTaskIds) {
    const contracts = state.contracts;
    const active = contracts?.active.get(chainId);
    const policyRef = active?.policyRef;
    const planRef = active?.planRef;
    if (!contracts || !policyRef || !planRef) {
        return { ok: false, reason: 'active contract is unavailable' };
    }
    if ([...state.tasks.values()].some(task => task.chainId === chainId && task.assignee === 'd'
        && task.mode === 'execute' && !isReplacedTask(task) && task.status !== 'done' && task.status !== 'archived')) {
        return { ok: false, reason: 'D delivery is still in progress' };
    }
    // The chain has one canonical final delivery. A caller may bind a narrower
    // candidate set (for example the parents recorded on a W3 card), but that
    // set can only confirm the canonical choice; it can never substitute an
    // older or ambiguous D.
    const dParents = [...state.tasks.values()]
        .filter((parent) => parent?.chainId === chainId && parent.assignee === 'd' && parent.mode === 'execute'
        && parent.status === 'done' && !isReplacedTask(parent));
    if (dParents.length === 0)
        return { ok: false, reason: 'W3 requires a D parent' };
    // A D card that was replaced in the delivery lineage is not a candidate:
    // its rework is. The filter runs before the review count, otherwise the
    // original and its rework would both count as accepted and the W3 parent
    // selection would refuse the chain.
    const currentDParents = dParents.filter(parent => !hasDeliverySuccessor(state, chainId, parent));
    if (currentDParents.length === 0)
        return { ok: false, reason: 'W3 requires a D parent' };
    const reviews = [...contracts.reviews.values()];
    const candidateIds = new Set(currentDParents.map(parent => parent.id));
    const candidateReviews = reviews.filter(record => record.reasonKind === 'accepted'
        && record.target.kind === 'delivery' && candidateIds.has(record.target.taskId)
        && sameRef(record.target.policyRef, policyRef) && sameRef(record.target.planRef, planRef));
    if (candidateReviews.length > 1)
        return { ok: false, reason: 'multiple D parents have accepted delivery reviews' };
    const accepted = currentDParents.filter(parent => {
        const matching = reviews.filter(record => record.reasonKind === 'accepted'
            && record.target.kind === 'delivery'
            && record.target.taskId === parent.id
            && sameRef(record.target.policyRef, policyRef)
            && sameRef(record.target.planRef, planRef));
        if (matching.length !== 1)
            return false;
        const record = matching[0];
        const dt = state.tasks.get(record.reviewTaskId);
        if (!dt || dt.chainId !== chainId || dt.assignee !== 'dt' || dt.mode !== 'review-impl'
            || dt.status !== 'done' || (dt.reworkOfTaskId ?? (dt.parents.length === 1 ? dt.parents[0] : null)) !== parent.id
            || !record.result?.complete)
            return false;
        const probeId = `w3-selection:${parent.id}`;
        if (state.tasks.has(probeId))
            return false;
        const probe = { ...parent, id: probeId, assignee: 'w', mode: 'kb', parents: [parent.id] };
        const probeState = { ...state, tasks: new Map(state.tasks).set(probeId, probe) };
        // The probe asks whether the D/DT lineage and the accepted review hold up.
        // Artifact readability needs a trusted artifact reader, which the probe does
        // not have: the publication path enforces it, so it is not a blocker here.
        const blockers = contractW3PublicationBlockers(probeState, probeId, 'enforced-by-caller');
        if (blockers.length !== 0)
            return false;
        const commit = currentReviewDeliveryCommit(state, chainId, parent.id, policyRef, planRef);
        if (!commit || record.target.kind !== 'delivery' || record.target.codeDigest !== commit)
            return false;
        const events = state.events.filter(event => event.chainId === chainId && event.taskId === dt.id
            && event.kind === 'contract/review-recorded');
        const payload = events[0]?.payload;
        return events.length === 1 && payload?.review != null
            && canonicalDigest(payload.review) === canonicalDigest(record);
    });
    if (accepted.length === 0) {
        return { ok: false, reason: 'no D parent has an accepted delivery review' };
    }
    if (accepted.length > 1) {
        return { ok: false, reason: 'multiple D parents have accepted delivery reviews' };
    }
    const finalD = accepted[0];
    if (candidateDTaskIds !== undefined && !candidateDTaskIds.includes(finalD.id)) {
        return { ok: false, reason: 'the selected final D is not bound to the requested delivery parents' };
    }
    return { ok: true, finalD };
}
/** Replace the W3 D parents with only the accepted final D; other parents are kept. */
export function w3ParentsWithFinalD(state, chainId, candidateDTaskIds) {
    const selected = selectFinalDParent(state, chainId, candidateDTaskIds);
    if (!selected.ok)
        return selected;
    const finalDId = selected.finalD.id;
    const parents = candidateDTaskIds.filter(parentId => {
        const parent = state.tasks.get(parentId);
        if (!parent)
            return true;
        if (parent.assignee !== 'd' || parent.mode !== 'execute')
            return true;
        return parentId === finalDId;
    });
    return { ok: true, parents };
}
