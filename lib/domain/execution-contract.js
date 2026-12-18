import { sha256Utf8 } from './tdd-plan-fingerprint.js';
/** Interpret absent legacy values without mutating a persisted binding. */
export function validateBranchSemantics(branches) {
    if (branches.baseBranch !== undefined && branches.baseBranch !== branches.targetBranch && branches.mergeTarget === undefined) {
        return { code: 'branch-semantics-incomplete', nextAction: 'When baseBranch differs from targetBranch, explicitly provide mergeTarget or null and retry.' };
    }
    if (branches.mergeTarget === 'main' || branches.mergeTarget === 'master') {
        return { code: 'protected-merge-target', nextAction: 'Protected main/master mergeTarget requires manual review; select another mergeTarget or null and retry.' };
    }
    return null;
}
/**
 * The assessment categories that certify one adopted verification item.
 *
 * A `command` item records process facts only, so its assessment is
 * `command-completed`; a `test` item keeps the stricter `satisfied`
 * requirement that the runner report names the executed cases. An item that
 * declares no type is certified by either category: the plan predates the
 * explicit field, so the system cannot know in advance whether the runner
 * prints a case report, and refusing the process-fact category would make
 * such an item unverifiable forever.
 */
export function expectedAssessmentCategories(verificationType) {
    if (verificationType === 'command')
        return ['command-completed'];
    if (verificationType === 'test')
        return ['satisfied'];
    return ['satisfied', 'command-completed'];
}
/**
 * The assessment category that certifies one adopted verification item.
 *
 * Prefer {@link expectedAssessmentCategories}: an untyped item accepts either
 * certifying category, so a single-value comparison rejects valid evidence.
 */
export function expectedAssessmentCategory(verificationType) {
    return verificationType === 'command' ? 'command-completed' : 'satisfied';
}
/** Whether one assessment category certifies the item's declared verification type. */
export function certifiesAssessmentCategory(verificationType, category) {
    return expectedAssessmentCategories(verificationType).includes(category);
}
export function isDeliveryReviewResult(review) {
    return review.target.kind === 'delivery';
}
export function isPlanReviewResult(review) {
    return review.target.kind === 'plan';
}
export function canonicalDigest(value) {
    const ancestors = new Set();
    function encode(input) {
        if (input === null)
            return 'null';
        if (typeof input === 'string' || typeof input === 'boolean')
            return JSON.stringify(input);
        if (typeof input === 'number' && Number.isFinite(input))
            return JSON.stringify(input);
        if (typeof input !== 'object')
            throw new TypeError('Expected a JSON value');
        if (ancestors.has(input))
            throw new TypeError('Cyclic JSON value');
        const prototype = Object.getPrototypeOf(input);
        if (!Array.isArray(input) && prototype !== Object.prototype && prototype !== null)
            throw new TypeError('Expected a plain JSON object');
        ancestors.add(input);
        try {
            if (Array.isArray(input)) {
                if (Reflect.ownKeys(input).length !== input.length + 1)
                    throw new TypeError('Invalid JSON array properties');
                return '[' + Array.from({ length: input.length }, (_, i) => {
                    if (!Object.hasOwn(input, i))
                        throw new TypeError('Sparse JSON array');
                    return encode(input[i]);
                }).join(',') + ']';
            }
            const keys = Reflect.ownKeys(input);
            if (keys.some(key => typeof key !== 'string'))
                throw new TypeError('Invalid JSON object key');
            return '{' + keys.sort().map(key => {
                const descriptor = Object.getOwnPropertyDescriptor(input, key);
                if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value'))
                    throw new TypeError('Invalid JSON property');
                return JSON.stringify(key) + ':' + encode(descriptor.value);
            }).join(',') + '}';
        }
        finally {
            ancestors.delete(input);
        }
    }
    return sha256Utf8(encode(value));
}
