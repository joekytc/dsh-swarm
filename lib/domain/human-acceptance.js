// src/domain/human-acceptance.ts
import { canonicalDigest } from './execution-contract.js';
export function acceptanceIssuesActionDigest(input) {
    const issues = input.issues.map(issue => [issue.ref, issue.detail])
        .sort((left, right) => left[0] === right[0] ? left[1].localeCompare(right[1]) : left[0].localeCompare(right[0]));
    return canonicalDigest({ kind: 'issues', chainId: input.chainId, round: input.round,
        candidateDigest: input.candidateDigest, issues });
}
export function acceptancePassActionDigest(input) {
    const results = input.results.map(result => ({
        ref: result.ref, status: result.status, detail: result.detail,
        evidenceRefs: [...result.evidenceRefs].sort(),
    })).sort((left, right) => left.ref.localeCompare(right.ref));
    return canonicalDigest({ kind: 'pass', chainId: input.chainId, round: input.round,
        candidateDigest: input.candidateDigest, results });
}
export function validAcceptanceHumanSource(source, action, expectedActionDigest) {
    if (!source || typeof source !== 'object' || Array.isArray(source))
        return false;
    const record = source;
    if (record['actionDigest'] !== expectedActionDigest)
        return false;
    if (record['kind'] === 'host-connection') {
        return typeof record['peerId'] === 'string' && record['peerId'].trim().length > 0
            && typeof record['requestId'] === 'string' && record['requestId'].trim().length > 0;
    }
    const expectedQuestion = action === 'issues'
        ? { questionId: 'human-acceptance-issues', selected: '提交这一批问题' }
        : { questionId: 'human-acceptance-pass', selected: '确认通过' };
    return record['kind'] === 'userQuestions'
        && record['questionId'] === expectedQuestion.questionId
        && record['selected'] === expectedQuestion.selected;
}
/** The only actor kind that can advance a human acceptance state. */
export const HUMAN_ACCEPTANCE_ACTOR = 'human';
export function isHumanAcceptanceActor(actor) {
    return actor === HUMAN_ACCEPTANCE_ACTOR;
}
export function decideAcceptanceOutcome(input) {
    if (!isHumanAcceptanceActor(input.actor)) {
        return {
            kind: 'rejected',
            reason: 'acceptance can only be recorded by a verified human actor',
        };
    }
    const byRef = new Map(input.results.map(result => [result.ref, result]));
    const failedRefs = input.candidate.scenarios
        .filter(scenario => byRef.get(scenario.ref)?.status === 'failed')
        .map(scenario => scenario.ref);
    if (failedRefs.length > 0) {
        return {
            kind: 'failed',
            failedRefs,
            reason: 'the human reported problems in ' + failedRefs.join(', '),
        };
    }
    const pendingRefs = input.candidate.scenarios
        .filter(scenario => scenario.mandatory)
        .filter(scenario => {
        const status = byRef.get(scenario.ref)?.status;
        return status !== 'passed';
    })
        .map(scenario => scenario.ref);
    if (pendingRefs.length > 0) {
        return {
            kind: 'waiting',
            pendingRefs,
            reason: 'the mandatory scenarios ' + pendingRefs.join(', ') + ' are not confirmed yet',
        };
    }
    return {
        kind: 'accepted',
        acceptance: {
            chainId: input.candidate.chainId,
            round: input.candidate.round,
            candidateDigest: input.candidate.candidateDigest,
            results: [...input.results],
            acceptedBy: input.actor,
            acceptedAt: input.at,
        },
    };
}
/**
 * Decide whether a recorded acceptance still applies to a candidate.
 *
 * An acceptance is bound to one candidate digest. When the candidate changed,
 * the acceptance no longer applies; the scenarios that the system can prove
 * are unaffected may be carried over by the caller, everything else has to be
 * verified again.
 */
export function acceptanceAppliesTo(acceptance, candidate) {
    return acceptance.chainId === candidate.chainId
        && acceptance.round === candidate.round
        && acceptance.candidateDigest === candidate.candidateDigest;
}
/** The scenarios that must be verified again after a candidate change. */
export function scenariosRequiringReverification(previous, candidate) {
    const byRef = new Map(previous.map(result => [result.ref, result]));
    return candidate.scenarios
        .filter(scenario => byRef.get(scenario.ref)?.status !== 'passed')
        .map(scenario => scenario.ref);
}
/**
 * Build the issue batch for one explicit human submission.
 *
 * The batch id is derived from the chain, round and candidate, so a repeated
 * submission of the same batch is idempotent, and two different batches in
 * the same round are refused rather than silently merged.
 */
export function acceptanceBatchId(input) {
    // The issues belong in the batch identity: two different problem batches in
    // the same round are two different batches and must never be merged.
    const issueDigest = JSON.stringify(input.issues
        .map(issue => [issue.ref, issue.detail])
        .sort((left, right) => (left[0] === right[0]
        ? left[1].localeCompare(right[1])
        : left[0].localeCompare(right[0]))));
    return `acceptance-batch:${input.chainId}:${input.round}:${input.candidateDigest}:${issueDigest}`;
}
/**
 * Validate one explicit issue submission.
 *
 * A submission with no issues is not a failure batch: it is a legal "nothing
 * to report" and must not create a rework card.
 */
export function validateIssueSubmission(input) {
    if (!input.chainId.trim())
        return { ok: false, reason: 'acceptance submission requires a chain' };
    if (!Number.isSafeInteger(input.round) || input.round < 1) {
        return { ok: false, reason: 'acceptance submission requires a positive round' };
    }
    if (!input.candidateDigest.trim()) {
        return { ok: false, reason: 'acceptance submission requires a candidate digest' };
    }
    for (const issue of input.issues) {
        if (!issue.ref.trim())
            return { ok: false, reason: 'each acceptance issue requires a scenario ref' };
        if (!issue.detail.trim())
            return { ok: false, reason: 'each acceptance issue requires a detail' };
        if (input.scenarioRefs.length > 0 && !input.scenarioRefs.includes(issue.ref)) {
            return { ok: false, reason: `acceptance issue ${issue.ref} is not an approved scenario` };
        }
    }
    return { ok: true };
}
/**
 * The approved mandatory targets that include any non-automated verification.
 *
 * A target may have both automated and human requirements at different
 * layers. Automated coverage does not erase an approved docs-only or approved
 * gap requirement for the same target. The policy's verification methods are
 * approval-bound and shared by the service gate, phase model and orchestrator.
 */
export function humanAcceptanceScenariosOf(input) {
    const manual = new Set(input.policy.body.verificationRequirements
        .filter((requirement) => requirement.method !== 'automated')
        .map((requirement) => requirement.targetId));
    return input.policy.body.targets
        .filter((target) => target.mandatory && manual.has(target.id))
        .map((target) => ({ ref: target.id, expected: target.text }));
}
