import { isHumanAcceptanceActor } from './human-acceptance.js';
export function emptyAcceptanceIndex() {
    return {
        candidates: new Map(), drafts: new Map(), acceptances: new Map(), batches: new Map(),
        confirmations: new Map(),
    };
}
function record(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function requireText(value, label) {
    if (typeof value !== 'string' || !value.trim()) {
        throw new Error('acceptance projection: ' + label + ' must be a non-empty string');
    }
    return value;
}
function requireRound(value) {
    if (!Number.isSafeInteger(value) || value < 1) {
        throw new Error('acceptance projection: round must be a positive integer');
    }
    return value;
}
function readCandidate(value) {
    if (!record(value))
        throw new Error('acceptance projection: malformed candidate');
    const scenarios = value['scenarios'];
    if (!Array.isArray(scenarios))
        throw new Error('acceptance projection: candidate scenarios must be an array');
    return {
        chainId: requireText(value['chainId'], 'candidate.chainId'),
        round: requireRound(value['round']),
        candidateDigest: requireText(value['candidateDigest'], 'candidate.candidateDigest'),
        finalDTaskId: requireText(value['finalDTaskId'], 'candidate.finalDTaskId'),
        dtReviewTaskId: requireText(value['dtReviewTaskId'], 'candidate.dtReviewTaskId'),
        ...(typeof value['codeDigest'] === 'string' && value['codeDigest'].trim()
            ? { codeDigest: value['codeDigest'] } : {}),
        contractRefs: Array.isArray(value['contractRefs'])
            ? value['contractRefs'].filter((ref) => typeof ref === 'string')
            : [],
        scenarios: scenarios.map((scenario) => {
            if (!record(scenario))
                throw new Error('acceptance projection: malformed scenario');
            return {
                ref: requireText(scenario['ref'], 'scenario.ref'),
                expected: requireText(scenario['expected'], 'scenario.expected'),
                operation: requireText(scenario['operation'], 'scenario.operation'),
                mandatory: scenario['mandatory'] === true,
            };
        }),
    };
}
function readHumanSource(value) {
    if (!record(value) || typeof value['actionDigest'] !== 'string' || !/^[a-f0-9]{64}$/i.test(value['actionDigest'])) {
        throw new Error('acceptance projection: malformed human source proof');
    }
    if (value['kind'] === 'userQuestions'
        && typeof value['questionId'] === 'string' && typeof value['selected'] === 'string') {
        return {
            kind: 'userQuestions', questionId: value['questionId'],
            selected: value['selected'], actionDigest: value['actionDigest'],
        };
    }
    if (value['kind'] === 'host-connection'
        && typeof value['peerId'] === 'string' && typeof value['requestId'] === 'string') {
        return {
            kind: 'host-connection', peerId: requireText(value['peerId'], 'source.peerId'),
            requestId: requireText(value['requestId'], 'source.requestId'), actionDigest: value['actionDigest'],
        };
    }
    throw new Error('acceptance projection: malformed human source proof');
}
function readDraft(value) {
    if (!record(value))
        throw new Error('acceptance projection: malformed draft');
    const results = value['results'];
    return {
        chainId: requireText(value['chainId'], 'draft.chainId'),
        round: requireRound(value['round']),
        candidateDigest: requireText(value['candidateDigest'], 'draft.candidateDigest'),
        notes: Array.isArray(value['notes'])
            ? value['notes'].filter((note) => typeof note === 'string')
            : [],
        issues: Array.isArray(value['issues']) ? value['issues'].flatMap(issue => record(issue) && typeof issue['ref'] === 'string' && typeof issue['detail'] === 'string'
            ? [{ ref: issue['ref'], detail: issue['detail'] }] : []) : [],
        results: Array.isArray(results) ? results : [],
        updatedAt: typeof value['updatedAt'] === 'number' ? value['updatedAt'] : 0,
    };
}
function readBatch(value) {
    if (!record(value))
        throw new Error('acceptance projection: malformed batch');
    const issues = value['issues'];
    if (!Array.isArray(issues))
        throw new Error('acceptance projection: batch issues must be an array');
    return {
        batchId: requireText(value['batchId'], 'batch.batchId'),
        chainId: requireText(value['chainId'], 'batch.chainId'),
        round: requireRound(value['round']),
        candidateDigest: requireText(value['candidateDigest'], 'batch.candidateDigest'),
        issues: issues.map((issue) => {
            if (!record(issue))
                throw new Error('acceptance projection: malformed batch issue');
            return {
                ref: requireText(issue['ref'], 'issue.ref'),
                detail: requireText(issue['detail'], 'issue.detail'),
            };
        }),
        reworkTaskId: requireText(value['reworkTaskId'], 'batch.reworkTaskId'),
        reReviewTaskId: requireText(value['reReviewTaskId'], 'batch.reReviewTaskId'),
        submittedBy: requireText(value['submittedBy'], 'batch.submittedBy'),
        submittedAt: typeof value['submittedAt'] === 'number' ? value['submittedAt'] : 0,
        ...(value['source'] === undefined ? {} : { source: readHumanSource(value['source']) }),
        // A batch is closed when the rework it created was accepted again.
        closedAt: typeof value['closedAt'] === 'number' ? value['closedAt'] : null,
    };
}
function readAcceptance(value) {
    if (!record(value))
        throw new Error('acceptance projection: malformed acceptance');
    const results = value['results'];
    if (!Array.isArray(results))
        throw new Error('acceptance projection: acceptance results must be an array');
    return {
        chainId: requireText(value['chainId'], 'acceptance.chainId'),
        round: requireRound(value['round']),
        candidateDigest: requireText(value['candidateDigest'], 'acceptance.candidateDigest'),
        results: results,
        acceptedBy: requireText(value['acceptedBy'], 'acceptance.acceptedBy'),
        acceptedAt: typeof value['acceptedAt'] === 'number' ? value['acceptedAt'] : 0,
        ...(value['source'] === undefined ? {} : { source: readHumanSource(value['source']) }),
    };
}
/**
 * Apply one acceptance event to the index.
 *
 * Only a verified human actor may submit a batch or record an acceptance; a
 * model claiming the user passed is not a credential and is refused here.
 */
export function applyAcceptanceEvent(index, event) {
    const next = index
        ? {
            candidates: new Map(index.candidates),
            drafts: new Map(index.drafts),
            acceptances: new Map(index.acceptances),
            batches: new Map(index.batches),
            confirmations: new Map(index.confirmations ?? []),
        }
        : emptyAcceptanceIndex();
    const payload = event.payload ?? {};
    switch (event.kind) {
        case 'acceptance/requested': {
            const candidate = readCandidate(payload['candidate']);
            const prior = next.candidates.get(event.chainId);
            if (prior && candidate.round < prior.round) {
                throw new Error('acceptance projection: candidate round rollback');
            }
            if (prior && candidate.round === prior.round
                && (candidate.candidateDigest !== prior.candidateDigest
                    || JSON.stringify(candidate) !== JSON.stringify(prior))) {
                throw new Error('acceptance projection: conflicting candidate in the same round');
            }
            next.candidates.set(event.chainId, candidate);
            break;
        }
        case 'acceptance/draft-saved': {
            next.drafts.set(event.chainId, readDraft(payload['draft']));
            break;
        }
        case 'acceptance/submitted':
        case 'acceptance/failed': {
            if (!isHumanAcceptanceActor(event.author)) {
                throw new Error('acceptance projection: an acceptance submission requires a verified human actor');
            }
            const batch = readBatch(payload['batch']);
            const prior = next.batches.get(event.chainId) ?? [];
            if (prior.some(existing => existing.batchId === batch.batchId)) {
                // The same batch is idempotent: a repeated submission changes nothing.
                if (canonicalBatchDigest(prior.find(existing => existing.batchId === batch.batchId)) === canonicalBatchDigest(batch)) {
                    break;
                }
                throw new Error('acceptance projection: a batch replay does not match the persisted batch');
            }
            next.batches.set(event.chainId, [...prior, batch]);
            break;
        }
        case 'acceptance/confirmation-granted': {
            // The human confirmation for one exact candidate. It is the human proof
            // for the acceptance: the board has to present it back.
            if (!isHumanAcceptanceActor(event.author)) {
                throw new Error('acceptance projection: a confirmation requires a verified human actor');
            }
            const chainId = String(payload['chainId'] ?? event.chainId);
            const round = Number(payload['round']);
            const candidateDigest = String(payload['candidateDigest'] ?? '');
            const confirmation = String(payload['confirmation'] ?? '');
            if (!Number.isSafeInteger(round) || !candidateDigest || !confirmation) {
                throw new Error('acceptance projection: a confirmation needs a round, a candidate and a value');
            }
            const source = payload['source'] === undefined ? undefined : readHumanSource(payload['source']);
            const prior = next.confirmations?.get(chainId) ?? [];
            next.confirmations = new Map(next.confirmations ?? []);
            next.confirmations.set(chainId, [...prior, {
                    chainId, round, candidateDigest, confirmation, ...(source ? { source } : {}),
                }]);
            break;
        }
        case 'acceptance/batch-closed': {
            // The rework of this batch was accepted again: the batch is closed.
            const batchId = String(payload['batchId'] ?? '');
            const prior = next.batches.get(event.chainId) ?? [];
            const batch = prior.find(existing => existing.batchId === batchId);
            if (!batch)
                throw new Error('acceptance projection: a batch close references an unknown batch');
            if (batch.closedAt !== undefined && batch.closedAt !== null) {
                // A repeated close is idempotent.
                break;
            }
            const closedAt = Number(payload['closedAt']);
            if (!Number.isFinite(closedAt))
                throw new Error('acceptance projection: a batch close needs a closedAt');
            next.batches.set(event.chainId, prior.map(existing => existing.batchId === batchId ? { ...existing, closedAt } : existing));
            break;
        }
        case 'acceptance/passed': {
            if (!isHumanAcceptanceActor(event.author)) {
                throw new Error('acceptance projection: an acceptance requires a verified human actor');
            }
            const acceptance = readAcceptance(payload['acceptance']);
            const candidate = next.candidates.get(event.chainId);
            if (!candidate) {
                throw new Error('acceptance projection: an acceptance requires a requested candidate');
            }
            if (candidate.candidateDigest !== acceptance.candidateDigest
                || candidate.round !== acceptance.round) {
                throw new Error('acceptance projection: the acceptance does not match the current candidate');
            }
            next.acceptances.set(event.chainId, acceptance);
            break;
        }
        default:
            break;
    }
    return next;
}
function canonicalBatchDigest(batch) {
    return JSON.stringify({
        batchId: batch.batchId,
        round: batch.round,
        candidateDigest: batch.candidateDigest,
        issues: batch.issues.map(issue => [issue.ref, issue.detail]),
        reworkTaskId: batch.reworkTaskId,
        reReviewTaskId: batch.reReviewTaskId,
        source: batch.source ?? null,
    });
}
