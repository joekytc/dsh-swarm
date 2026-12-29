import { isAbsoluteLocalPath, lexicalCanonicalizePath, localPathComparisonKey, localPathSegments } from './path-containment.js';
import { canonicalDigest, validateBranchSemantics } from './execution-contract.js';
function withPath(check, pathOf) {
    return Object.assign(check, { pathOf });
}
const fieldPath = (path, key) => path ? `${path}.${key}` : key;
const text = value => typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
const bool = value => typeof value === 'boolean';
const nullable = (check) => withPath(value => value === null || check(value), (value, path) => value === null || check(value) ? null : check.pathOf?.(value, path) ?? path);
const list = (check) => withPath(value => Array.isArray(value) && value.every(check), (value, path) => {
    if (!Array.isArray(value))
        return path || '$';
    for (let i = 0; i < value.length; i++) {
        if (!check(value[i])) {
            const itemPath = `${path}[${i}]`;
            return check.pathOf?.(value[i], itemPath) ?? itemPath;
        }
    }
    return null;
});
const strings = list(text);
const relative = value => text(value) && typeof value === 'string' && !value.startsWith('/') && !value.includes('\\') && !/^[a-zA-Z]:/.test(value) && value.split('/').every(part => part !== '..' && part !== '');
const file = value => relative(value) && value !== '.' && typeof value === 'string' && !value.split('/').includes('.');
const absolute = value => text(value) && isAbsoluteLocalPath(value);
const executionMode = value => value === 'checkout' || value === 'in-repo-worktree';
// Evidence-style refs (`spec:…`, `policy:…`, `sc_2_mx…:testing`, `… sha256:…`) name a
// fact, not a file. A ref that carries whitespace is prose, never a path. Both are
// skipped here so the plan never demands an artifact for a file that cannot exist.
const executionSourceScheme = /^[a-zA-Z][a-zA-Z0-9+._-]*:/;
const executionSourceWhitespace = /\s/;
// A plan written from the chain workspace may qualify a source path with the
// selected repository's directory name (e.g. `repo-a/package.json`). Execution
// resolves every source against that repository's delivery worktree root, so the
// qualifier is stripped when it names the selected binding. Callers pass the
// repoDir of the item's approved repository binding.
function repoSourcePrefix(repoDir) {
    if (!repoDir)
        return null;
    const trimmed = localPathSegments(repoDir).replace(/\/+$/, '');
    const name = trimmed.slice(trimmed.lastIndexOf('/') + 1);
    return name && name !== '.' && name !== '..' ? name + '/' : null;
}
function sourceCandidate(ref) {
    const value = ref.trim();
    if (!value || executionSourceWhitespace.test(value))
        return null;
    const path = value.split('#', 1)[0] ?? '';
    if (executionSourceScheme.test(path) && !/^[^:/]+[.][^:/]+:[0-9]+(?:-[0-9]+)?$/.test(path))
        return null;
    return path.replace(/:[0-9]+(?:-[0-9]+)?$/, '');
}
export function executionSourceIssue(ref, repos, selected) {
    const path = sourceCandidate(ref);
    if (path === null)
        return null;
    if (!file(path) || path.includes(String.fromCharCode(0)))
        return 'invalid-path';
    const matches = repos.flatMap((repo, index) => {
        const prefix = repoSourcePrefix(repo);
        return prefix && path.startsWith(prefix) ? [index] : [];
    });
    if (matches.length > 1)
        return 'ambiguous-repository';
    return matches.length && matches[0] !== selected ? 'wrong-repository' : null;
}
export function canonicalExecutionSourceRefs(refs, repoDir) {
    const prefix = repoSourcePrefix(repoDir);
    const canonical = [];
    for (const ref of refs) {
        if (typeof ref !== 'string')
            continue;
        let path = sourceCandidate(ref);
        if (!path)
            continue;
        if (prefix && path.startsWith(prefix))
            path = path.slice(prefix.length);
        if (file(path) && !canonical.includes(path))
            canonical.push(path);
    }
    return canonical;
}
function shape(fields) {
    return withPath(value => {
        if (value === null || typeof value !== 'object' || Array.isArray(value))
            return false;
        const record = value;
        return Object.keys(record).length === Object.keys(fields).length && Object.entries(fields).every(([key, check]) => Object.hasOwn(record, key) && check(record[key]));
    }, (value, path) => {
        if (value === null || typeof value !== 'object' || Array.isArray(value))
            return path || '$';
        const record = value;
        const extra = Object.keys(record).find(key => !Object.hasOwn(fields, key));
        if (extra !== undefined)
            return fieldPath(path, extra);
        const missing = Object.keys(fields).find(key => !Object.hasOwn(record, key));
        if (missing !== undefined)
            return fieldPath(path, missing);
        for (const [key, check] of Object.entries(fields)) {
            if (!check(record[key])) {
                const childPath = fieldPath(path, key);
                return check.pathOf?.(record[key], childPath) ?? childPath;
            }
        }
        return null;
    });
}
const method = value => typeof value === 'string' && ['automated', 'docs-only', 'approved-gap'].includes(value);
const grant = shape({ name: text, requestedRange: text, scope: value => value === 'project-dev' || value === 'project-prod', installDir: relative });
const repoBinding = withPath(value => {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        return false;
    const record = value;
    const keys = Object.keys(record);
    return keys.every(key => ['repoDir', 'commonGitDir', 'baselineSha', 'targetBranch', 'baseBranch', 'mergeTarget', 'executionDir', 'executionMode', 'worktreeName'].includes(key))
        && Object.hasOwn(record, 'repoDir') && absolute(record.repoDir)
        && Object.hasOwn(record, 'commonGitDir') && nullable(absolute)(record.commonGitDir)
        && Object.hasOwn(record, 'baselineSha') && nullable(text)(record.baselineSha)
        && Object.hasOwn(record, 'targetBranch') && text(record.targetBranch)
        && (!Object.hasOwn(record, 'baseBranch') || text(record.baseBranch))
        && (!Object.hasOwn(record, 'mergeTarget') || nullable(text)(record.mergeTarget))
        && (!Object.hasOwn(record, 'executionDir') || absolute(record.executionDir))
        && (!Object.hasOwn(record, 'executionMode') || executionMode(record.executionMode))
        && (!Object.hasOwn(record, 'worktreeName') || (text(record.worktreeName) && /^[A-Za-z0-9._-]+$/.test(String(record.worktreeName))));
}, (value, path) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        return path || '$';
    const record = value;
    const extra = Object.keys(record).find(key => !['repoDir', 'commonGitDir', 'baselineSha', 'targetBranch', 'baseBranch', 'mergeTarget', 'executionDir', 'executionMode', 'worktreeName'].includes(key));
    if (extra)
        return fieldPath(path, extra);
    if (!Object.hasOwn(record, 'repoDir'))
        return fieldPath(path, 'repoDir');
    if (!absolute(record.repoDir))
        return fieldPath(path, 'repoDir');
    if (!Object.hasOwn(record, 'commonGitDir') || !nullable(absolute)(record.commonGitDir))
        return fieldPath(path, 'commonGitDir');
    if (!Object.hasOwn(record, 'baselineSha') || !nullable(text)(record.baselineSha))
        return fieldPath(path, 'baselineSha');
    if (!Object.hasOwn(record, 'targetBranch') || !text(record.targetBranch))
        return fieldPath(path, 'targetBranch');
    if (Object.hasOwn(record, 'baseBranch') && !text(record.baseBranch))
        return fieldPath(path, 'baseBranch');
    if (Object.hasOwn(record, 'mergeTarget') && !nullable(text)(record.mergeTarget))
        return fieldPath(path, 'mergeTarget');
    if (Object.hasOwn(record, 'executionDir') && !absolute(record.executionDir))
        return fieldPath(path, 'executionDir');
    if (Object.hasOwn(record, 'executionMode') && !executionMode(record.executionMode))
        return fieldPath(path, 'executionMode');
    if (Object.hasOwn(record, 'worktreeName') && (!text(record.worktreeName) || !/^[A-Za-z0-9._-]+$/.test(String(record.worktreeName))))
        return fieldPath(path, 'worktreeName');
    return null;
});
const nonNegativeInteger = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const checkPackageDir = value => value === '.' || (typeof value === 'string'
    && value.startsWith('./') && file(value.slice(2)) && /^[a-zA-Z0-9_./-]+$/.test(value)
    && !value.split('/').includes('...'));
const verificationScope = value => {
    if (!value || typeof value !== 'object')
        return false;
    const kind = value['kind'];
    const binding = { kind: (input) => input === kind, repoIndex: nonNegativeInteger,
        cwd: (input) => input === '.' || file(input) };
    if (kind === 'files')
        return shape({ ...binding, files: list(file) })(value);
    if (kind === 'go-packages')
        return shape({ ...binding, packages: list(checkPackageDir) })(value);
    return kind === 'repository' && shape({ ...binding, constraintIndex: nonNegativeInteger })(value);
};
const baseVerificationRequirement = { targetId: text, layer: text, method, gapId: nullable(text) };
const verificationRequirement = value => value !== null && typeof value === 'object' && Object.hasOwn(value, 'scope')
    ? shape({ ...baseVerificationRequirement, scope: verificationScope })(value)
    : shape(baseVerificationRequirement)(value);
const policyFields = {
    repo: repoBinding,
    targets: list(shape({ id: text, text, mandatory: bool })), runnerConstraints: strings,
    dependencyGrants: list(grant), environmentEffects: strings,
    verificationRequirements: list(verificationRequirement),
    exactFiles: list(file), gaps: list(shape({ id: text, targetIds: strings, reason: text, alternatives: strings, remainingRisk: text, environment: strings })),
    featurePushRequired: bool,
};
function policyShapeErrorPath(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        return '$';
    const record = value;
    const fields = {
        ...policyFields,
        ...(Object.hasOwn(record, 'strictRedAudit') ? { strictRedAudit: bool } : {}),
        ...(Object.hasOwn(record, 'runnerConstraintKinds') ? {
            runnerConstraintKinds: list(value => value === 'project-recommendation' || value === 'user-requirement'),
        } : {}),
        ...(Object.hasOwn(record, 'additionalRepos') ? { additionalRepos: list(repoBinding) } : {}),
    };
    const check = shape(fields);
    if (check(value))
        return null;
    return check.pathOf?.(value, '') ?? '$';
}
function invalid(path, nextAction = 'Correct the policy structure or explicit references') {
    return { ok: false, kind: 'correctable', code: 'invalid-policy', paths: [path], evidenceRefs: [], nextAction };
}
function canonicalJsonIssue(value, path = '', ancestors = new Set()) {
    const at = path || '$';
    if (value === null || typeof value === 'string' || typeof value === 'boolean')
        return null;
    if (typeof value === 'number')
        return Number.isFinite(value) ? null : { path: at, reason: 'Non-finite number is not a JSON value' };
    if (typeof value !== 'object') {
        const kind = value === undefined ? 'Undefined' : typeof value === 'function' ? 'Function'
            : typeof value === 'symbol' ? 'Symbol' : typeof value === 'bigint' ? 'BigInt' : 'Value';
        return { path: at, reason: `${kind} is not a JSON value` };
    }
    try {
        if (ancestors.has(value))
            return { path: at, reason: 'Cyclic JSON value' };
        const array = Array.isArray(value);
        const prototype = Object.getPrototypeOf(value);
        if (!array && prototype !== Object.prototype && prototype !== null)
            return { path: at, reason: 'Expected a plain JSON object' };
        ancestors.add(value);
        try {
            const keys = Reflect.ownKeys(value);
            if (array) {
                const items = value;
                if (keys.length !== items.length + 1)
                    return { path: at, reason: 'Invalid JSON array properties' };
                for (let index = 0; index < items.length; index++) {
                    const itemPath = `${path}[${index}]`;
                    if (!Object.hasOwn(items, index))
                        return { path: itemPath, reason: 'Sparse JSON array' };
                    const descriptor = Object.getOwnPropertyDescriptor(items, String(index));
                    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value'))
                        return { path: itemPath, reason: 'Invalid JSON property' };
                    const nested = canonicalJsonIssue(descriptor.value, itemPath, ancestors);
                    if (nested)
                        return nested;
                }
                return null;
            }
            if (keys.some(key => typeof key !== 'string'))
                return { path: at, reason: 'Invalid JSON object key' };
            for (const key of keys.sort()) {
                const childPath = path ? `${path}.${key}` : key;
                const descriptor = Object.getOwnPropertyDescriptor(value, key);
                if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value'))
                    return { path: childPath, reason: 'Invalid JSON property' };
                const nested = canonicalJsonIssue(descriptor.value, childPath, ancestors);
                if (nested)
                    return nested;
            }
            return null;
        }
        finally {
            ancestors.delete(value);
        }
    }
    catch {
        return { path: at, reason: 'Could not inspect JSON structure safely' };
    }
}
const unique = (values) => new Set(values).size === values.length;
export function validatePolicy(raw) {
    const jsonIssue = canonicalJsonIssue(raw);
    if (jsonIssue)
        return invalid(jsonIssue.path, `${jsonIssue.reason} at ${jsonIssue.path}; replace it with a plain JSON value.`);
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
        return invalid('$', 'Expected a plain PolicyBody object at $; provide an object with the required policy fields.');
    try {
        canonicalDigest(raw);
    }
    catch {
        return invalid('$', 'Policy cannot be canonicalized safely at $; provide plain JSON fields only.');
    }
    let shapeErrorPath;
    try {
        shapeErrorPath = policyShapeErrorPath(raw);
    }
    catch {
        return invalid('$', 'Policy fields could not be inspected safely at $.');
    }
    if (shapeErrorPath !== null)
        return invalid(shapeErrorPath);
    const policy = raw;
    const allBindings = approvedRepoBindings(policy);
    const seenRepos = new Set();
    let duplicateIndex = -1;
    for (const [index, repo] of allBindings.entries()) {
        const repoKey = localPathComparisonKey(repo.repoDir);
        if (duplicateIndex === -1 && seenRepos.has(repoKey))
            duplicateIndex = index;
        seenRepos.add(repoKey);
        const path = index === 0 ? 'repo' : `additionalRepos[${index - 1}]`;
        const issue = validateBranchSemantics(repo);
        if (issue)
            return { ok: false, kind: 'correctable', code: issue.code, paths: [path], evidenceRefs: [], nextAction: issue.nextAction };
        if (repo.mergeTarget === null && policy.featurePushRequired) {
            return { ok: false, kind: 'correctable', code: 'merge-target-push-conflict', paths: [path], evidenceRefs: [], nextAction: 'A null mergeTarget requires no push; set mergeTarget to a branch or featurePushRequired to false, then retry.' };
        }
    }
    if (duplicateIndex > 0) {
        return { ok: false, kind: 'correctable', code: 'invalid-policy', paths: [`additionalRepos[${duplicateIndex - 1}].repoDir`], evidenceRefs: [], nextAction: 'Approved repository bindings must be unique and must not repeat the primary repository; remove the duplicate and retry.' };
    }
    if (policy.runnerConstraintKinds && policy.runnerConstraintKinds.length !== policy.runnerConstraints.length) {
        return invalid('runnerConstraintKinds', 'Classify every runner constraint exactly once.');
    }
    const targets = new Set(policy.targets.map(target => target.id));
    if (!targets.size || targets.size !== policy.targets.length)
        return invalid('targets');
    if (!unique(policy.gaps.map(gap => gap.id)))
        return invalid('gaps');
    if (!unique(policy.exactFiles))
        return invalid('exactFiles');
    if (!unique(policy.dependencyGrants.map(value => canonicalDigest(value))))
        return invalid('dependencyGrants');
    for (const gap of policy.gaps) {
        if (!gap.targetIds.length || !unique(gap.targetIds) || gap.targetIds.some(id => !targets.has(id)))
            return invalid('gaps');
    }
    if (!unique(policy.verificationRequirements.map(value => canonicalDigest(value))))
        return invalid('verificationRequirements');
    for (const requirement of policy.verificationRequirements) {
        if (!targets.has(requirement.targetId))
            return invalid('verificationRequirements');
        const scope = requirement.scope;
        if (scope) {
            if (requirement.method !== 'automated' || scope.repoIndex >= allBindings.length)
                return invalid('verificationRequirements.scope');
            if (scope.kind === 'repository') {
                if (policy.runnerConstraintKinds?.[scope.constraintIndex] !== 'user-requirement')
                    return invalid('verificationRequirements.scope.constraintIndex');
            }
            else {
                const targets = scope.kind === 'files' ? scope.files : scope.packages;
                if (!targets.length || !unique(targets))
                    return invalid('verificationRequirements.scope');
            }
        }
        if (requirement.method === 'approved-gap') {
            const gap = policy.gaps.find(value => value.id === requirement.gapId);
            if (!gap || !gap.targetIds.includes(requirement.targetId))
                return invalid('verificationRequirements');
        }
        else if (requirement.gapId !== null)
            return invalid('verificationRequirements');
    }
    if (policy.targets.some(target => target.mandatory && !policy.verificationRequirements.some(requirement => requirement.targetId === target.id)))
        return invalid('verificationRequirements');
    return { ok: true, value: policy };
}
const refShape = shape({ id: text, revision: value => Number.isInteger(value) && Number(value) > 0, digest: value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) });
const artifactShape = shape({ path: text, sha256: value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value), mediaType: text, complete: bool });
const itemFields = { id: text, obligationIds: strings, targetIds: strings, method, layer: text, runner: nullable(text), argv: list(value => typeof value === 'string' && !value.includes('\0')), cwd: relative, sourceRefs: strings, selection: shape({ kind: value => value === 'files' || value === 'patterns' || value === 'discovery', values: strings }), expectedAssertions: strings, evidenceRequirements: strings, gapId: nullable(text) };
const itemShape = withPath(value => {
    const record = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    return shape({ ...itemFields, ...(record && Object.hasOwn(record, 'verificationType') ? { verificationType: value => value === 'test' || value === 'command' } : {}),
        ...(record && Object.hasOwn(record, 'repoIndex') ? { repoIndex: value => Number.isSafeInteger(value) && Number(value) >= 0 } : {}) })(value);
}, (value, path) => {
    const record = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    const check = shape({ ...itemFields, ...(record && Object.hasOwn(record, 'verificationType') ? { verificationType: value => value === 'test' || value === 'command' } : {}),
        ...(record && Object.hasOwn(record, 'repoIndex') ? { repoIndex: value => Number.isSafeInteger(value) && Number(value) >= 0 } : {}) });
    return check.pathOf?.(value, path) ?? path;
});
const planShape = shape({ policyRef: refShape, items: list(itemShape), constraintEvidence: list(shape({ constraintIndex: value => Number.isInteger(value) && Number(value) >= 0, sourceRefs: strings, explanation: text })), artifactRefs: list(artifactShape), bootstrap: list(shape({ argv: strings, writes: list(relative) })), dependencies: list(shape({ grant, observedVersion: nullable(text) })) });
function planError(path, kind = 'correctable') {
    return { ok: false, kind, code: 'invalid-plan', paths: [path], evidenceRefs: [], nextAction: kind === 'needs-evidence' ? 'Provide the missing analysis sources' : 'Correct the plan against the approved policy' };
}
export function validatePlan(raw, policy) {
    try {
        canonicalDigest(raw);
    }
    catch {
        return planError('$');
    }
    // Report the exact failing field instead of `$`: a bare `$` left the model with
    // no way to locate a real content error (2026-11-26 P card: an absolute
    // `items[0].cwd` was reported as `execution_plan.$ is invalid`).
    if (!planShape(raw))
        return planError(planShape.pathOf?.(raw, '') || '$');
    const plan = raw;
    if (canonicalDigest(plan.policyRef) !== canonicalDigest(policy.ref))
        return planError('policyRef');
    if (!validatePolicy(policy.body).ok)
        return planError('policy');
    if (!unique(plan.items.map(item => item.id)))
        return planError('items');
    if (!unique(plan.constraintEvidence.map(value => String(value.constraintIndex))))
        return planError('constraintEvidence');
    for (const [index, evidence] of plan.constraintEvidence.entries()) {
        if (evidence.constraintIndex >= policy.body.runnerConstraints.length)
            return planError(`constraintEvidence[${index}].constraintIndex`);
        if (!evidence.sourceRefs.length)
            return planError(`constraintEvidence[${index}].sourceRefs`, 'needs-evidence');
    }
    if (policy.body.runnerConstraints.some((_, i) => !plan.constraintEvidence.some(value => value.constraintIndex === i)))
        return planError('constraintEvidence', 'needs-evidence');
    for (const dependency of plan.dependencies) {
        if (!policy.body.dependencyGrants.some(value => canonicalDigest(value) === canonicalDigest(dependency.grant)))
            return planError('dependencies', 'needs-approval');
    }
    for (const [itemIndex, item] of plan.items.entries()) {
        if (!item.targetIds.length || !unique(item.targetIds) || !item.obligationIds.length || !unique(item.obligationIds))
            return planError('items');
        if (!item.sourceRefs.length || !item.expectedAssertions.length || !item.evidenceRequirements.length)
            return planError('items', 'needs-evidence');
        if (item.method === 'automated' && (!item.runner || !item.argv.length))
            return planError('items');
        if (item.verificationType !== undefined && item.method !== 'automated')
            return planError(`items[${itemIndex}].verificationType`);
        if ((item.repoIndex ?? 0) >= approvedRepoBindings(policy.body).length)
            return planError('items[' + itemIndex + '].repoIndex');
        const repos = approvedRepoBindings(policy.body).map(binding => binding.repoDir);
        for (const [index, ref] of item.sourceRefs.entries()) {
            const issue = executionSourceIssue(ref, repos, item.repoIndex ?? 0);
            if (issue)
                return { ok: false, kind: 'correctable', code: 'invalid-plan',
                    paths: ['items[' + itemIndex + '].sourceRefs[' + index + ']'], evidenceRefs: [],
                    nextAction: issue + ': use an unambiguous relative path inside repoIndex=' + (item.repoIndex ?? 0) };
        }
        if (item.argv.some(arg => /\{testFiles?\}/.test(arg) && arg !== '{testFile}' && arg !== '{testFiles}'))
            return planError('items.argv');
        if (item.selection.kind === 'files' && (!item.selection.values.length || item.selection.values.some(value => !file(value))))
            return planError(`items[${itemIndex}].selection`);
        if (item.selection.values.some(value => !relative(value)))
            return planError(`items[${itemIndex}].selection`);
        for (const [targetIndex, targetId] of item.targetIds.entries()) {
            if (!policy.body.verificationRequirements.some(value => value.targetId === targetId && value.layer === item.layer && value.method === item.method && value.gapId === item.gapId)) {
                const allowed = policy.body.verificationRequirements.map(value => value.targetId);
                const forTarget = policy.body.verificationRequirements.filter(value => value.targetId === targetId);
                const mismatch = forTarget.length === 0 ? `targetIds[${targetIndex}]`
                    : !forTarget.some(value => value.layer === item.layer) ? 'layer'
                        : !forTarget.some(value => value.layer === item.layer && value.method === item.method) ? 'method'
                            : 'gapId';
                return { ok: false, kind: 'correctable', code: 'invalid-plan',
                    paths: [`items[${itemIndex}].${mismatch}`], evidenceRefs: [],
                    nextAction: `Use an approved target and its required layer/method/gap. Approved targets: ${[...new Set(allowed)].join(', ').slice(0, 500)}` };
            }
        }
    }
    for (const requirement of policy.body.verificationRequirements) {
        if (!plan.items.some(item => item.targetIds.includes(requirement.targetId) && item.layer === requirement.layer && item.method === requirement.method && item.gapId === requirement.gapId))
            return planError('items');
    }
    for (const path of policy.body.exactFiles) {
        if (!plan.items.some(item => item.selection.kind === 'files' && item.selection.values.includes(path)))
            return planError('items.selection');
    }
    return verificationScopeIssue(plan, policy.body) ?? { ok: true, value: plan };
}
// New proposals must be executable; replay still accepts the historical plan shape.
export function validateProposedPlan(raw, policy) {
    const validated = validatePlan(raw, policy);
    if (!validated.ok)
        return validated;
    const issue = greenSelectionIssue(validated.value.items, policy.body);
    if (!issue)
        return validated;
    return { ok: false, kind: 'correctable', code: 'invalid-plan', paths: [`items[${issue.index}].${issue.field}`],
        evidenceRefs: [], nextAction: issue.nextAction };
}
export function verificationScopeIssue(plan, policy) {
    const used = new Set();
    const usedObligations = new Set();
    for (const [index, requirement] of policy.verificationRequirements.entries()) {
        const scope = requirement.scope;
        if (!scope)
            continue;
        const matched = plan.items.filter(item => item.targetIds.includes(requirement.targetId)
            && item.layer === requirement.layer && item.method === requirement.method
            && matchesVerificationScope(item, scope, policy));
        const item = matched[0];
        if (matched.length !== 1 || !item || used.has(item.id) || usedObligations.has(item.obligationIds[0])
            || plan.items.some(other => other.id !== item.id && other.obligationIds.includes(item.obligationIds[0]))) {
            return { ok: false, kind: 'correctable', code: 'verification-scope-mismatch',
                paths: [`policy.verificationRequirements[${index}].scope`], evidenceRefs: [],
                nextAction: 'Bind the approved repository, directory and targets to a dedicated plan item. Request an approved scope change if the targets must change.' };
        }
        used.add(item.id);
        usedObligations.add(item.obligationIds[0]);
    }
    if (policy.verificationRequirements.some(requirement => requirement.scope)) {
        const extra = plan.items.find(item => item.method === 'automated' && !used.has(item.id)
            && item.targetIds.some(target => policy.verificationRequirements.some(requirement => requirement.scope
                && requirement.targetId === target && requirement.layer === item.layer && requirement.method === item.method)));
        if (extra)
            return { ok: false, kind: 'correctable', code: 'verification-scope-mismatch',
                paths: [`items.${extra.id}.argv`], evidenceRefs: [],
                nextAction: 'Use only the bound scope and methods for the affected target. Submit a scope amendment if another check is required.' };
    }
    return null;
}
function matchesVerificationScope(item, scope, policy) {
    if ((item.repoIndex ?? 0) !== scope.repoIndex || item.cwd !== scope.cwd
        || item.targetIds.length !== 1 || item.obligationIds.length !== 1)
        return false;
    if (scope.kind === 'repository') {
        const supportedTest = canonicalDigest(item.argv) === canonicalDigest(['vitest', 'run']) && item.runner === 'vitest'
            || canonicalDigest(item.argv) === canonicalDigest(['go', 'test', '-json', './...']) && item.runner === 'go';
        return item.verificationType === 'test' && supportedTest
            && hasBoundArgv(item, [policy.runnerConstraints[scope.constraintIndex]]);
    }
    if (item.verificationType !== 'test')
        return false;
    if (scope.kind === 'go-packages') {
        return item.runner === 'go' && item.selection.kind === 'files'
            && item.selection.values.includes(scope.cwd === '.' ? 'go.mod' : scope.cwd + '/go.mod')
            && canonicalDigest(item.argv) === canonicalDigest(['go', 'test', '-json', ...scope.packages]);
    }
    const targets = scope.files.map(path => scope.cwd === '.' ? path : (path.startsWith(scope.cwd + '/') ? path.slice(scope.cwd.length + 1) : ''));
    return targets.every(path => path && !path.startsWith('-')) && item.runner === 'vitest' && item.selection.kind === 'files'
        && scope.files.every(path => item.selection.values.includes(path))
        && canonicalDigest(item.argv) === canonicalDigest(['vitest', 'run', ...targets]);
}
export function verifiedItemScope(item, policy) {
    return policy.verificationRequirements.find(requirement => requirement.scope
        && item.targetIds.includes(requirement.targetId) && requirement.layer === item.layer
        && requirement.method === item.method && matchesVerificationScope(item, requirement.scope, policy))?.scope;
}
/** Scoped nonzero passes are issued only for complete Vitest files with out-of-scope assertion failures. */
export function scopeNotice(assessment) {
    if (assessment?.producer !== 'system-adapter')
        return null;
    return / Outside-scope assertion failures for final summary: (.*)\.$/.exec(assessment.explanation)?.[1] ?? null;
}
export function acceptedVerificationExit(run, assessment, item, policy) {
    if (run.process.exitCode === 0)
        return true;
    const scope = verifiedItemScope(item, policy);
    return scope?.kind === 'files' && run.process.exitCode === 1 && assessment.category === 'satisfied'
        && assessment.producer === 'system-adapter' && (assessment.caseCount ?? 0) > 0
        && canonicalDigest(assessment.observedFiles) === canonicalDigest(scope.files) && scopeNotice(assessment) !== null;
}
export function commandSelectionFiles(items, repoIndex = 0) {
    return [...new Set(items.flatMap(item => (item.repoIndex ?? 0) === repoIndex
            && item.method === 'automated' && item.selection.kind === 'files' ? item.selection.values : []))].sort();
}
export function repositorySnapshotFiles(items, policy, repoIndex) {
    const refs = items.filter(item => (item.repoIndex ?? 0) === repoIndex).flatMap(item => item.sourceRefs);
    return [...canonicalExecutionSourceRefs(refs, approvedRepoBindings(policy)[repoIndex]?.repoDir),
        ...(repoIndex === 0 ? policy.exactFiles : [])];
}
export function greenSelectionIssue(items, policy, itemId) {
    for (const [index, item] of items.entries()) {
        if (item.method !== 'automated' || (itemId !== undefined && item.id !== itemId))
            continue;
        const mode = greenSelectionMode(item);
        if (mode === 'invalid')
            return { index, id: item.id, field: 'selection', code: 'green-selection-empty-pattern',
                nextAction: 'Request a plan correction with non-empty approved patterns. Empty discovery requires a complete independent command without file placeholders.' };
        if (mode === 'command' && policy) {
            const required = policy.runnerConstraints.filter((_, position) => policy.runnerConstraintKinds?.[position] !== 'project-recommendation');
            if (required.length && !hasBoundArgv(item, required))
                return {
                    index, id: item.id, field: 'argv', code: 'green-command-not-approved',
                    nextAction: 'Use the exact runner and command bound by the required policy. Ask the owner to review any change of verification scope.',
                };
        }
        if (mode === 'command' && policy && !commandSelectionFiles(items, item.repoIndex).length
            && !repositorySnapshotFiles(items, policy, item.repoIndex ?? 0).length) {
            return { index, id: item.id, field: 'sourceRefs', code: 'green-selection-unbound',
                nextAction: `Bind a real source path or automated files selection in repoIndex=${item.repoIndex ?? 0}. For an adopted plan, request a scope amendment via kanban_request_tdd_revision with recorded D evidence, or report missing evidence to the owner. Retry after adoption.` };
        }
    }
    return null;
}
function executionDirectory(worktreeDir, cwd) {
    return lexicalCanonicalizePath(`${worktreeDir}/${cwd}`);
}
const sameRef = (left, right) => left.id === right.id && left.revision === right.revision && left.digest === right.digest;
export function resolveContract(index, chainId) {
    const active = index.active.get(chainId);
    if (!active)
        return planError('active', 'needs-evidence');
    const policy = [...index.policies.values()].find(value => sameRef(value.ref, active.policyRef));
    if (!policy || !refShape(policy.ref) || canonicalDigest(policy.body) !== policy.ref.digest)
        return planError('policyRef', 'needs-evidence');
    if (!validatePolicy(policy.body).ok)
        return planError('policy');
    // Policy sources reference consumed approval IDs, whose candidate digest binds the policy body.
    const approved = policy.sourceRefs.some(id => {
        const receipt = index.approvals.get(id);
        if (receipt && receipt.id === id && index.consumedApprovals.get(id) === canonicalDigest(receipt)
            && receipt.source === 'userQuestions' && receipt.decision === 'approved'
            && receipt.candidateDigest === policy.ref.digest && receipt.context.kind === 'planning'
            && receipt.context.repoDir === policy.body.repo.repoDir)
            return true;
        const chatEvidence = index.policyApprovals.get(id);
        return !!chatEvidence && chatEvidence.approval.id === id
            && canonicalDigest(chatEvidence.policy.ref) === canonicalDigest(policy.ref)
            && canonicalDigest(chatEvidence.policy.body) === canonicalDigest(policy.body)
            && chatEvidence.approval.candidateDigest === policy.ref.digest
            && chatEvidence.approval.context.kind === 'planning'
            && chatEvidence.approval.context.repoDir === policy.body.repo.repoDir
            && chatEvidence.approval.source === 'userMessage' && chatEvidence.approval.decision === 'approved';
    });
    const revisionApproved = [...index.revisionApprovals.values()].some(binding => {
        if (binding.chainId !== chainId || !active.planRef || !sameRef(binding.newPolicyRef, active.policyRef) || !sameRef(binding.newPlanRef, active.planRef))
            return false;
        const receipt = index.approvals.get(binding.approvalId);
        return refShape(binding.candidateRef) && !!receipt && receipt.id === binding.approvalId && index.consumedApprovals.get(receipt.id) === canonicalDigest(receipt)
            && receipt.source === 'userQuestions' && receipt.decision === 'approved' && receipt.context.kind === 'amendment'
            && receipt.context.chainId === chainId && receipt.candidateDigest === binding.candidateRef.digest;
    });
    if (!approved && !revisionApproved)
        return planError('policy.sourceRefs', 'needs-evidence');
    if (active.planRef === null)
        return { ok: true, value: { chainId, policy, plan: null } };
    const plan = [...index.plans.values()].find(value => sameRef(value.ref, active.planRef));
    if (!plan || !refShape(plan.ref) || canonicalDigest(plan.body) !== plan.ref.digest)
        return planError('planRef', 'needs-evidence');
    const validation = validatePlan(plan.body, policy);
    if (!validation.ok)
        return validation;
    return { ok: true, value: { chainId, policy, plan } };
}
/** The ordered repository bindings approved by one policy body. */
export function approvedRepoBindings(body) {
    return [body.repo, ...(body.additionalRepos ?? [])];
}
/** The ordered repository bindings approved by the active policy of a chain. */
export function resolveApprovedRepoBindings(state, chainId) {
    const active = state.contracts?.active.get(chainId);
    if (!active)
        return [];
    const policy = state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`);
    return policy ? approvedRepoBindings(policy.body) : [];
}
/** A delivery baseline is authorized only when repoDir and baseSha hit the same approved binding. */
export function matchesApprovedRepoBaseline(body, repoDir, baseSha) {
    return body !== undefined
        && approvedRepoBindings(body).some(binding => binding.repoDir === repoDir && binding.baselineSha === baseSha);
}
/** One branch interpretation for approval display, execution and recovery. */
export function branchSemanticsOf(repo) {
    if (!repo || typeof repo.targetBranch !== 'string' || !repo.targetBranch.trim())
        return undefined;
    const targetBranch = repo.targetBranch.trim();
    return { targetBranch, baseBranch: repo.baseBranch?.trim() ?? targetBranch,
        mergeTarget: repo.mergeTarget === undefined ? targetBranch : repo.mergeTarget?.trim() ?? null,
        explicit: repo.baseBranch !== undefined || repo.mergeTarget !== undefined };
}
/**
 * The approved target branch of a chain.
 *
 * On a v2 chain the active policy's RepoBinding is the only branch authority
 * (the master plan defines `repo.targetBranch` there); the spec card field is
 * a planning-era value and the D body text is model-authored, so neither may
 * become a second source. A v1 chain keeps the spec card field.
 */
export function resolveChainBranchSemantics(input) {
    if (input.chainVersion === 2) {
        const active = input.contracts?.active.get(input.chainId);
        if (!active)
            return undefined;
        const repo = input.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`)?.body.repo;
        return branchSemanticsOf(repo);
    }
    const targetBranch = input.specCardTargetBranch?.trim();
    return targetBranch ? { targetBranch, baseBranch: targetBranch, mergeTarget: targetBranch, explicit: false } : undefined;
}
/** The ordered branch semantics of every approved binding, derived from the same RepoBinding authority. */
export function resolveApprovedRepoBranchSemantics(state, chainId) {
    const resolved = [];
    for (const repo of resolveApprovedRepoBindings(state, chainId)) {
        const semantics = branchSemanticsOf(repo);
        if (semantics)
            resolved.push({ repoDir: repo.repoDir, ...semantics });
    }
    return resolved;
}
export function resolveChainTargetBranch(input) {
    return resolveChainBranchSemantics(input)?.targetBranch ?? null;
}
/** Explicit delivery semantics are independent of the checkout location. */
export function closeoutMode(branches, separateWorktree) {
    if (branches.mergeTarget === null)
        return 'deliver-only';
    const merge = branches.explicit ? branches.mergeTarget !== branches.targetBranch : separateWorktree;
    return merge ? 'merge' : 'publish';
}
/** Derive the closeout binding without changing historical legacy event shape. */
export function closeoutBinding(repoDir, worktreeDir, deliveryCommit, originDigest, branches, legacyFeatureBranch) {
    return { repoDir, targetBranch: branches.targetBranch, featureBranch: branches.explicit ? branches.targetBranch : legacyFeatureBranch, worktreeDir, deliveryCommit, originDigest };
}
const LAUNCHER_BINARIES = new Set([
    'npm', 'pnpm', 'yarn', 'bun', 'npx', 'pnpx', 'bunx', 'corepack',
]);
/** The argv actually executed: the declared runner followed by its arguments. */
export function executionArgv(runner, argv) {
    if (!runner || argv.length === 0)
        return [...argv];
    const head = argv[0];
    if (head === runner)
        return [...argv];
    if (LAUNCHER_BINARIES.has(head) || head.includes('/') || head.includes('\\'))
        return [...argv];
    return [runner, ...argv];
}
/** Empty discovery denotes a complete, file-independent command only. */
export function greenSelectionMode(item) {
    if (item.selection.kind === 'files')
        return 'files';
    if (item.selection.values.length)
        return 'patterns';
    if (item.selection.kind === 'discovery' && item.method === 'automated' && item.verificationType === 'command'
        && item.argv[0]?.trim() && !item.argv[0].trimStart().startsWith('-')
        && !(item.argv.length === 1 && item.argv[0] === item.runner)
        && !item.argv.some(arg => /\{testFiles?\}/.test(arg)))
        return 'command';
    return 'invalid';
}
// The planning policy explicitly records the full argv independently of
// the human-readable runner label. Match before expanding file arguments.
function hasBoundArgv(item, constraints) {
    const prefix = 'runner=' + item.runner + '; source=';
    const suffix = '; command=' + JSON.stringify(item.argv);
    return constraints.some(rule => rule.startsWith(prefix) && rule.endsWith(suffix)
        && rule.length > prefix.length + suffix.length);
}
export function planExecutionArgv(item, policy, expanded = item.argv) {
    if (hasBoundArgv(item, policy.runnerConstraints) || greenSelectionMode(item) === 'command'
        || verifiedItemScope(item, policy))
        return [...expanded];
    const selectedTestFiles = item.verificationType === 'test' && item.selection.kind === 'files'
        && !expanded.some(arg => /\{testFiles?\}/.test(arg))
        ? item.selection.values.filter(file => !expanded.includes(file))
        : [];
    const scoped = [...expanded, ...selectedTestFiles];
    return executionArgv(item.runner, scoped);
}
/** The approved argv forms of one plan item: the declared tokens and the executed form. */
export function approvedArgvForms(item, policy) {
    const forms = [planExecutionArgv(item, policy)];
    if (canonicalDigest(forms[0]) !== canonicalDigest(item.argv))
        forms.push([...item.argv]);
    return forms;
}
export function evidenceApplicability(run, current, code) {
    if (run.chainId !== current.chainId || !current.plan || !sameRef(run.policyRef, current.policy.ref) || !sameRef(run.planRef, current.plan.ref))
        return 'stale';
    const item = current.plan.body.items.find(value => value.id === run.itemId);
    if (!item || canonicalDigest(item.obligationIds) !== canonicalDigest(run.obligationIds))
        return 'stale';
    if (!relative(item.cwd) || executionDirectory(code.worktreeDir, item.cwd) !== localPathSegments(run.cwd))
        return 'stale';
    const dynamic = item.argv.some(arg => arg === '{testFile}' || arg === '{testFiles}');
    if (!dynamic && !approvedArgvForms(item, current.policy.body).some(form => canonicalDigest(form) === canonicalDigest(run.argv)))
        return 'stale';
    if (run.before.inputDigest !== run.after.inputDigest || canonicalDigest(run.before.inputs) !== canonicalDigest(run.after.inputs))
        return 'stale';
    const identity = (state) => canonicalDigest({ repo: state.repo, worktreeDir: state.worktreeDir, branch: state.branch });
    const expectedRepo = approvedRepoBindings(current.policy.body)[item.repoIndex ?? 0];
    if (!expectedRepo || identity(run.before) !== identity(run.after) || identity(run.after) !== identity(code) || canonicalDigest(code.repo) !== canonicalDigest(expectedRepo))
        return 'stale';
    if ([run.before, run.after, code].some(value => value.inputCoverage !== 'complete' || value.inputs.some(input => !input.complete)))
        return 'needs-analysis';
    if (code.inputDigest !== run.after.inputDigest || canonicalDigest(code.inputs) !== canonicalDigest(run.after.inputs))
        return 'needs-analysis';
    if (dynamic)
        return 'needs-analysis';
    return 'applicable';
}
/** The risk categories every P declaration must cover exactly once. */
export const PT_RISK_KEYS = [
    'security-data', 'shared-contract', 'state-concurrency',
    'runtime-impact', 'unit-coupling', 'verification',
];
const riskItemShape = shape({
    key: value => typeof value === 'string' && PT_RISK_KEYS.includes(value),
    status: value => value === 'hit' || value === 'clear' || value === 'unknown',
    materialUnknown: bool,
    basisRefs: list(value => typeof value === 'string'),
    reason: text,
});
const lowRiskShape = shape({
    goalClear: bool,
    localized: bool,
    noSharedImpact: bool,
    verificationSufficient: bool,
    noImportantUnknown: bool,
    reason: text,
});
const riskInputShape = shape({
    policyRef: refShape,
    planRef: refShape,
    items: list(riskItemShape),
    lowRisk: lowRiskShape,
});
function riskInputError(path, kind = 'correctable') {
    return {
        ok: false,
        kind,
        code: kind === 'needs-evidence' ? 'missing-risk-basis' : 'invalid-pt-risk',
        paths: [path],
        evidenceRefs: [],
        nextAction: kind === 'needs-evidence'
            ? 'Add non-empty evidence references for each declared risk category'
            : 'Correct the PT risk declaration and its version references',
    };
}
export function evaluatePtRisk(input) {
    try {
        canonicalDigest(input);
    }
    catch {
        return riskInputError('$');
    }
    // The category coverage is judged before the shape: a declaration that does
    // not name every category once is incomplete whatever else it declares, and
    // the descriptor reports that one verdict instead of a shape error.
    const rawItems = input && typeof input === 'object' && Array.isArray(input.items) ? input.items : [];
    const rawKeys = rawItems.flatMap(item => item && typeof item === 'object' && !Array.isArray(item)
        && typeof item.key === 'string' ? [item.key] : []);
    if (rawKeys.length !== PT_RISK_KEYS.length || new Set(rawKeys).size !== rawKeys.length
        || PT_RISK_KEYS.some(key => !rawKeys.includes(key))) {
        return riskInputError('items');
    }
    if (!riskInputShape(input))
        return riskInputError('$');
    const declared = input;
    for (const [index, item] of declared.items.entries()) {
        if (!item.basisRefs.length || item.basisRefs.some(ref => !text(ref))) {
            return riskInputError(`items[${index}].basisRefs`, 'needs-evidence');
        }
        if (item.materialUnknown && item.status !== 'unknown') {
            return riskInputError(`items[${index}].materialUnknown`);
        }
    }
    const hasMaterialUnknown = declared.items.some(item => item.status === 'unknown' && item.materialUnknown);
    if (declared.lowRisk.noImportantUnknown !== !hasMaterialUnknown) {
        return riskInputError('lowRisk.noImportantUnknown');
    }
    const hasHit = declared.items.some(item => item.status === 'hit');
    const lowRiskSatisfied = declared.lowRisk.goalClear
        && declared.lowRisk.localized
        && declared.lowRisk.noSharedImpact
        && declared.lowRisk.verificationSufficient
        && declared.lowRisk.noImportantUnknown;
    const needed = hasHit || hasMaterialUnknown || !lowRiskSatisfied;
    const declaredReasons = declared.items
        .filter(item => item.status === 'hit' || item.materialUnknown)
        .map(item => `${item.key}: ${item.reason}`);
    if (!lowRiskSatisfied)
        declaredReasons.push(declared.lowRisk.reason);
    const reason = needed
        ? `PT is required by the declared risks or incomplete low-risk criteria: ${declaredReasons.join(' | ')}`
        : `PT may be skipped because no hit or material unknown is declared and all low-risk criteria are satisfied: ${declared.lowRisk.reason}`;
    return {
        ok: true,
        value: { needed, reason, policyRef: declared.policyRef, planRef: declared.planRef },
    };
}
