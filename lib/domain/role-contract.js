import { deriveDeliveryCoverage, validateDelegationContract, validateGitDelivery, validateReviewModeEvidence, } from './delivery-contract.js';
import { evaluatePtRisk } from './contract-policy.js';
import { canonicalDigest } from './execution-contract.js';
import { DT_ACCEPTANCE_VERDICTS, validateContractReviewResult } from './review-result-validation.js';
import { noCodeChangeEvidence } from './delivery-evidence.js';
export { DT_ACCEPTANCE_VERDICTS } from './review-result-validation.js';
/** W2 and W3 share one stable kernel; phase-specific instructions remain explicit. */
export function roleKernelForContractRole(role) {
    if (role === 'w2' || role === 'w3')
        return 'w';
    return role;
}
/**
 * PT deliveries can name the reviewed plan in one of three receiver-supported
 * locations. The nested object is authoritative for the KB review page; the
 * top-level string is a v2 compatibility alias retained because accepted v2
 * chains already deliver it. Every consumer reads this one location table.
 */
export const PT_REVIEW_ARTIFACT_LOCATIONS = [
    {
        completeKey: 'artifacts_path',
        metadataPath: 'handoff.metadata.artifacts_path',
        guidance: 'artifacts_path 位于 handoff.metadata 顶层，值为非空字符串。',
        valueSchema: { type: 'string', minLength: 1 },
        legacySchema: true,
        v2Schema: true,
    },
    {
        completeKey: 'review_evidence.reviewPage',
        metadataPath: 'handoff.metadata.review_evidence.reviewPage',
        guidance: 'review_evidence.reviewPage 位于 handoff.metadata.review_evidence 内，形状为 { pagePath, kbUrl }。',
        valueSchema: {
            type: 'object',
            properties: {
                pagePath: { type: 'string', minLength: 1 },
                kbUrl: { type: 'string', minLength: 1 },
            },
            required: ['pagePath', 'kbUrl'],
            additionalProperties: false,
        },
        legacySchema: true,
        v2Schema: false,
    },
    {
        completeKey: 'reviewPage',
        metadataPath: 'handoff.metadata.reviewPage',
        guidance: '顶层 reviewPage 是兼容别名，权威位置是 review_evidence.reviewPage；兼容值为 handoff.metadata.reviewPage 的非空字符串。',
        valueSchema: { type: 'string', minLength: 1 },
        legacySchema: true,
        v2Schema: true,
    },
];
/** Resolve the reviewed plan locator using the receiver's one location table. */
export function ptReviewArtifactInMetadata(metadata) {
    if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata))
        return null;
    for (const location of PT_REVIEW_ARTIFACT_LOCATIONS) {
        const relativePath = location.metadataPath.slice('handoff.metadata.'.length).split('.');
        let value = metadata;
        for (const segment of relativePath) {
            if (typeof value !== 'object' || value === null || Array.isArray(value)) {
                value = undefined;
                break;
            }
            value = value[segment];
        }
        if (value !== undefined && validateSchema(location.valueSchema, value, 'PT review artifact').length === 0) {
            return { location: location.completeKey, value };
        }
    }
    return null;
}
export const DELIVERY_RULE_IDS = [
    'plan-coverage',
    'review-target-current',
    'git-commit-real',
    'push-when-required',
    'method-evidence',
    'publication-receipt-matches',
];
export const DELIVERY_RULE_GLOSS = {
    'plan-coverage': '交付必须覆盖当前计划项：P 查候选覆盖与风险判定；D 查计划覆盖、git 交付契约，以及 changed_files 或无代码变更证据包；DT 侧无独立机器检查，以评审证据为准',
    'review-target-current': '评审对象为 currentTarget（taskId、policyRef、planRef）；DT 须匹配 codeDigest，PT 无 codeDigest',
    'git-commit-real': 'commit_hash、branch、worktree_dir 必须符合 git 交付契约',
    'push-when-required': '策略要求推送时，push.status 与 evidenceRefs 必须到位',
    'method-evidence': '以交付 schema 必填项与 review_evidence 必填项为准（无独立同名检查）',
    'publication-receipt-matches': '以交付 schema 必填键为准：page_path、kb_url、publication 的 sourceRefs、contentDigest、resultRef；W3 提供 report 时五项齐全',
};
const text = (minLength = 0) => ({ type: 'string', ...(minLength > 0 ? { minLength } : {}) });
const strings = () => ({ type: 'array', items: text() });
const nonBlankStrings = () => ({ type: 'array', items: { type: 'string', minLength: 1, pattern: '\\S' }, minItems: 1 });
const enumeration = (...values) => ({ enum: values });
const nullable = (schema) => ({ anyOf: [schema, { type: 'null' }] });
const array = (items, limits = {}) => ({ type: 'array', items, ...limits });
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
export const PT_NESTED_REVIEW_PAGE_SCHEMA = PT_REVIEW_ARTIFACT_LOCATIONS
    .find(location => location.completeKey === 'review_evidence.reviewPage').valueSchema;
const refSchema = object({ id: text(1), revision: { type: 'integer' }, digest: text(1) });
const artifactRefSchema = object({
    path: text(1),
    sha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    mediaType: text(1),
    complete: { type: 'boolean' },
});
const verificationItemSchema = object({
    id: text(1),
    obligationIds: strings(),
    targetIds: strings(),
    method: enumeration('automated', 'docs-only', 'approved-gap'),
    layer: text(1),
    verificationType: { ...enumeration('test', 'command'), description: 'For automated items: test requires executed test cases; command records process facts only and still requires DT review of scope and assertions.' },
    runner: nullable(text()),
    argv: strings(),
    // plan 校验器（contract-policy.ts 的 relative）要求相对路径；descriptor 必须
    // 说同一件事，否则模型照 descriptor 写绝对路径必然被拒（2026-11-26 P 卡：
    // 报错只剩 `execution_plan.$ is invalid`，模型无从定位）。
    cwd: { type: 'string', minLength: 1, description: 'Directory relative to the selected repository delivery worktree; use "." for its root. Never use a chain-workspace-relative path such as .worktree/<repo>/<branch>.', pattern: '^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*\\\\)[^\\0]+$' },
    repoIndex: { type: 'integer', description: 'Approved repository index: omitted or 0 = primary repo; 1+ = additionalRepos[index-1]. Each automated item runs in that repository bound delivery worktree.' },
    sourceRefs: strings(),
    selection: object({ kind: enumeration('files', 'patterns', 'discovery'), values: strings() }),
    expectedAssertions: strings(),
    evidenceRequirements: strings(),
    gapId: nullable(text()),
}, ['id', 'obligationIds', 'targetIds', 'method', 'layer', 'runner', 'argv', 'cwd', 'sourceRefs', 'selection', 'expectedAssertions', 'evidenceRequirements', 'gapId']);
const dependencyGrantSchema = object({
    name: text(1),
    requestedRange: text(1),
    scope: enumeration('project-dev', 'project-prod'),
    installDir: text(1),
});
const planProperties = {
    items: array(verificationItemSchema),
    constraintEvidence: array(object({
        constraintIndex: { type: 'integer' }, sourceRefs: strings(), explanation: text(1),
    })),
    artifactRefs: array(artifactRefSchema),
    bootstrap: array(object({ argv: strings(), writes: strings() })),
    dependencies: array(object({ grant: dependencyGrantSchema, observedVersion: nullable(text()) })),
};
const pPlanSchema = object({
    ...planProperties,
    policyRef: refSchema,
}, ['items', 'constraintEvidence', 'artifactRefs', 'bootstrap', 'dependencies']);
const checklistSchema = object({
    checklistContractVersion: { const: 1 },
    artifactsPath: text(1),
    tasksPath: text(1),
});
const riskSchema = object({
    // The policy and plan versions are bound by the system, not authored by the
    // role (role-template-p.md: "系统将真实计划产物、来源策略和本轮任务关联，
    // P 不生成虚假版本号"). The receiver accepts them when the role states
    // them only when they match the trusted values at the production receiver.
    policyRef: refSchema,
    planRef: refSchema,
    items: array(object({
        key: enumeration('security-data', 'shared-contract', 'state-concurrency', 'runtime-impact', 'unit-coupling', 'verification'),
        status: enumeration('hit', 'clear', 'unknown'),
        materialUnknown: { type: 'boolean' },
        basisRefs: strings(),
        reason: text(1),
    })),
    lowRisk: object({
        goalClear: { type: 'boolean' },
        localized: { type: 'boolean' },
        noSharedImpact: { type: 'boolean' },
        verificationSufficient: { type: 'boolean' },
        noImportantUnknown: { type: 'boolean' },
        reason: text(1),
    }),
}, ['items', 'lowRisk']);
const pDecisionSchema = {
    anyOf: [
        object({ needed: { const: false }, reason: text(1) }),
        object({ needed: { const: true }, reason: text(1) }),
    ],
};
const reviewIssueSchema = object({
    severity: enumeration('critical', 'high', 'medium', 'low'),
    title: text(1),
    detail: text(),
    location: text(),
    resolved: { type: 'boolean' },
    basis: text(),
    problem: text(),
    fix: text(),
    suggestion: text(),
    legacy: { type: 'boolean' },
    refs: strings(),
    evidence: object({ file: text(1), command: text(1), exit: { type: 'number' } }),
}, ['severity', 'title', 'resolved']);
const delegationPackageSchema = object({
    id: text(1),
    itemIds: nonBlankStrings(),
    dependsOn: strings(),
    basisRefs: nonBlankStrings(),
});
const delegationAttemptSchema = object({
    sequence: { type: 'integer' },
    attemptId: text(1),
    packageId: text(1),
    status: enumeration('unsupported-effort', 'started', 'completed', 'failed', 'stopped'),
    childTaskId: nullable(text(1)),
    effort: nullable(text(1)),
    evidenceRefs: strings(),
    partialChangeRefs: strings(),
    selfCheckRefs: strings(),
});
const delegationSchema = object({
    packages: array(delegationPackageSchema, { minItems: 1 }),
    attempts: array(delegationAttemptSchema),
    recovery: object({
        status: enumeration('not-required', 'recovered', 'exhausted'),
        basisRefs: strings(),
        evidenceRefs: strings(),
        supportedEffort: nullable(text(1)),
    }),
    takeover: object({
        status: enumeration('not-taken-over', 'taken-over'),
        packageIds: strings(),
        evidenceRefs: strings(),
        preservedChangeRefs: strings(),
    }),
});
const reviewModeSchema = object({
    actual: enumeration('managed', 'delegate', 'direct'),
    engineStatus: enumeration('completed', 'unavailable'),
    evidenceRefs: nonBlankStrings(),
});
const planReviewTargetSchema = object({
    kind: { const: 'plan' }, taskId: text(1), policyRef: refSchema, planRef: refSchema,
});
const deliveryReviewTargetSchema = object({
    kind: { const: 'delivery' }, taskId: text(1), policyRef: refSchema, planRef: refSchema, codeDigest: text(1),
});
const reviewFields = {
    evidenceRefs: strings(),
    gaps: strings(),
    issues: array(reviewIssueSchema),
};
const planReviewSchema = object({
    target: planReviewTargetSchema,
    verdict: enumeration('pass', 'fail', 'needs-evidence'),
    ...reviewFields,
}, ['target', 'verdict', 'evidenceRefs', 'gaps', 'issues']);
const deliveryReviewProperties = {
    target: deliveryReviewTargetSchema,
    verdict: enumeration('pass', 'fail', null),
    acceptance: enumeration('accepted', 'accepted-with-approved-gaps', 'rejected', 'needs-evidence', 'method-revision-required'),
    historical_failures: {
        type: 'array',
        items: object({
            case_id: text(1),
            input_digest: text(1),
            baseline_ref: text(1),
        }, ['case_id', 'input_digest', 'baseline_ref']),
        description: 'A trusted baseline failure this round reproduced. Every entry names the case identity, the input it ran against and the baseline record it came from; a failure count never offsets a regression.',
    },
    ...reviewFields,
};
const deliveryReviewSchema = {
    ...object(deliveryReviewProperties, ['target', 'verdict', 'acceptance', 'evidenceRefs', 'gaps', 'issues']),
    oneOf: [...Object.entries(DT_ACCEPTANCE_VERDICTS).map(([acceptance, verdict]) => object({
            ...deliveryReviewProperties,
            verdict: { const: verdict },
            acceptance: { const: acceptance },
            historical_failures: deliveryReviewProperties.historical_failures,
        }, ['target', 'verdict', 'acceptance', 'evidenceRefs', 'gaps', 'issues']))],
};
const deliveryReviewNeedsEvidenceSchema = {
    ...object(deliveryReviewProperties, ['target', 'verdict', 'acceptance', 'evidenceRefs', 'gaps', 'issues']),
    oneOf: [object({
            ...deliveryReviewProperties,
            verdict: { const: null },
            acceptance: { const: 'needs-evidence' },
            evidenceRefs: strings(),
            historical_failures: deliveryReviewProperties.historical_failures,
        }, ['target', 'verdict', 'acceptance', 'evidenceRefs', 'gaps', 'issues'])],
};
function dItemSchema(item) {
    const properties = {
        itemId: { const: item.id },
        selectedFiles: strings(),
        analysisEvidenceRefs: nonBlankStrings(),
        methodSourceRef: {
            ...text(1),
            description: 'Optional approved project method source (package.json#scripts.<test-script> or <relative>.json#methods.<name>) used for an approved project-recommendation. The system validates and records the actual run; omit for user-requirement methods.',
        },
    };
    const required = ['itemId', 'selectedFiles', 'analysisEvidenceRefs'];
    if (item.method === 'automated') {
        properties['redRunRef'] = {
            ...text(1),
            description: 'Optional reference to the persisted expected-RED run. If absent or untrusted, the service records TDD order as unproven for DT review; never invent a reference.',
        };
        properties['greenRunRef'] = text(1);
    }
    return object(properties, required);
}
function dSchema(context) {
    const itemSchema = context.items.length === 0
        ? { not: {} }
        : { oneOf: context.items.map(dItemSchema) };
    const pushSchema = object({ status: enumeration('not-required', 'succeeded', 'failed'), evidenceRefs: strings() });
    const properties = {
        changed_files: strings(),
        commit_hash: text(1),
        branch: text(1),
        worktree_dir: { ...text(1), pattern: '^(?:/|[A-Za-z]:[/\\\\]|\\\\\\\\)' },
        // One D card may deliver units across several approved repositories: the
        // primary repo stays in commit_hash/branch/worktree_dir, additional repos
        // are declared here instead of opening one D card per repo.
        ...(context.additionalRepos?.length ? {
            additional_deliveries: array(object({
                repo: text(1), commit_hash: text(1), branch: text(1),
                worktree_dir: { ...text(1), pattern: '^(?:/|[A-Za-z]:[/\\\\]|\\\\\\\\)' },
                push: pushSchema,
            }), { minItems: context.additionalRepos.length, maxItems: context.additionalRepos.length }),
        } : {}),
        tdd: object({ items: array(itemSchema, { minItems: context.items.length, maxItems: context.items.length }) }),
        push: pushSchema,
        delegation: delegationSchema,
        package_assessment: { ...object({
                package_count: { type: 'integer' },
                basis: text(1),
            }, []), description: 'Declare the number of implementation packages and the basis used to count them. Optional for completion; DT verifies from the current plan and implementation evidence.' },
        no_code_change: { ...object({
                commit_hash: text(1),
                scenario_refs: strings(),
                verification_refs: strings(),
            }, []), description: 'A delivery that changed no code must name the verified commit, the approved scenarios it covers and the verification that was actually executed.' },
    };
    // A delivery that changed no code carries the `no_code_change` bundle
    // instead of `changed_files`: it names the verified commit, the approved
    // scenarios it covers and the verification that was actually executed.
    const required = ['commit_hash', 'branch', 'worktree_dir', 'tdd'];
    if (context.featurePushRequired)
        required.push('push');
    if (context.additionalRepos?.length)
        required.push('additional_deliveries');
    return object(properties, required);
}
const additionalRepoReviewsSchema = array(object({
    repo: text(1),
    commit_hash: text(1),
    branch: text(1),
    worktree_dir: { ...text(1), pattern: '^(?:/|[A-Za-z]:[/\\\\]|\\\\\\\\)' },
    verified: { type: 'boolean' },
}), { minItems: 1 });
function schemaFor(role, context) {
    switch (role) {
        case 'p':
            return object({
                artifacts_path: text(1),
                checklist_contract: checklistSchema,
                execution_plan: pPlanSchema,
                pt_risk: riskSchema,
                pt_decision: pDecisionSchema,
            });
        case 'pt': {
            const artifactsLocation = PT_REVIEW_ARTIFACT_LOCATIONS.find(location => location.completeKey === 'artifacts_path');
            const aliasLocation = PT_REVIEW_ARTIFACT_LOCATIONS.find(location => location.completeKey === 'reviewPage');
            const properties = {
                review_evidence: planReviewSchema,
                artifacts_path: { ...text(1), description: artifactsLocation.guidance },
                reviewPage: { ...text(1), description: aliasLocation.guidance },
            };
            const v2Locations = PT_REVIEW_ARTIFACT_LOCATIONS.filter(location => location.v2Schema);
            return {
                ...object(properties, ['review_evidence']),
                anyOf: v2Locations.map(location => object(properties, ['review_evidence', location.completeKey])),
            };
        }
        case 'd':
            return dSchema(context);
        case 'dt': {
            const reviews = context.additionalRepos?.length
                ? { additional_repo_reviews: additionalRepoReviewsSchema } : {};
            const extra = Object.keys(reviews);
            return context.fallbackEvidenceRequired
                ? object({
                    review_evidence: { anyOf: [deliveryReviewSchema, deliveryReviewNeedsEvidenceSchema] },
                    reviewMode: reviewModeSchema,
                    ...reviews,
                }, ['review_evidence', 'reviewMode', ...extra])
                : {
                    // Conclusive results use the canonical branch; only needs-evidence may omit reviewMode.
                    type: 'object',
                    properties: {
                        review_evidence: { anyOf: [deliveryReviewSchema, deliveryReviewNeedsEvidenceSchema] },
                        reviewMode: { anyOf: [text(1), reviewModeSchema] },
                        ...reviews,
                    },
                    additionalProperties: false,
                    anyOf: [
                        object({
                            review_evidence: deliveryReviewSchema,
                            reviewMode: { anyOf: [text(1), reviewModeSchema] },
                            ...reviews,
                        }, ['review_evidence', 'reviewMode', ...extra]),
                        object({
                            review_evidence: deliveryReviewNeedsEvidenceSchema,
                            reviewMode: { anyOf: [text(1), reviewModeSchema] },
                            ...reviews,
                        }, ['review_evidence', ...extra]),
                    ],
                };
        }
        case 'w2':
        case 'w3':
            return object({
                page_path: text(1),
                kb_url: text(),
                publication: object({
                    sourceRefs: array(refSchema),
                    contentDigest: text(1),
                    resultRef: artifactRefSchema,
                }),
                ...(role === 'w3' ? {
                    report: object({
                        requirement: text(1),
                        status: text(1),
                        branch: text(1),
                        acceptance: text(1),
                        verification: text(1),
                        leftovers: strings(),
                        todos: strings(),
                    }, ['requirement', 'status', 'branch', 'acceptance', 'verification']),
                } : {}),
            }, ['page_path', 'kb_url', 'publication']);
        case 'v':
            return object({ goal: text(1), increment: text(1) });
    }
}
const RULE_APPLIES = {
    'plan-coverage': role => role === 'p' || role === 'd' || role === 'dt',
    'review-target-current': role => role === 'pt' || role === 'dt',
    'git-commit-real': role => role === 'd',
    'push-when-required': (role, context) => role === 'd' && context.featurePushRequired,
    'method-evidence': (role, context) => (role === 'd' || role === 'dt') && context.items.length > 0,
    'publication-receipt-matches': role => role === 'w2' || role === 'w3',
};
function roleBinding(context, name) {
    const binding = context.roleBindings?.find(candidate => candidate.name === name);
    return binding?.status === 'bound' && typeof binding.value === 'string' && binding.value.trim().length > 0
        ? binding.value
        : null;
}
function nonCopyableExample(context, missingFields) {
    const bindings = context.roleBindings ?? [];
    return {
        _exampleStatus: 'analysis-required',
        _copyable: false,
        knownBindings: Object.fromEntries(bindings
            .filter(binding => binding.status === 'bound' && typeof binding.value === 'string' && binding.value.trim().length > 0)
            .map(binding => [binding.name, binding.value])),
        unknownBindings: bindings
            .filter(binding => binding.status !== 'bound' || typeof binding.value !== 'string' || binding.value.trim().length === 0)
            .map(binding => ({ name: binding.name, status: binding.status })),
        missingFields: [...new Set(missingFields)],
    };
}
function exampleFor(role, context) {
    switch (role) {
        case 'p':
            return nonCopyableExample(context, [
                ...(!roleBinding(context, 'artifactsPath') ? ['artifacts_path'] : []),
                ...(!roleBinding(context, 'tasksPath') ? ['checklist_contract.tasksPath'] : []),
                'execution_plan (P semantic output)', 'pt_risk (P assessment)', 'pt_decision (P decision)',
            ]);
        case 'pt': {
            const target = context.currentTarget;
            const reviewPage = roleBinding(context, 'reviewPage');
            const artifactsPath = roleBinding(context, 'artifactsPath');
            if (!target || (!reviewPage && !artifactsPath)) {
                return nonCopyableExample(context, [
                    ...(!target ? ['review_evidence.target (current target binding)'] : []),
                    ...(!reviewPage && !artifactsPath ? ['reviewPage or artifactsPath'] : []),
                ]);
            }
            return {
                review_evidence: {
                    target: { kind: 'plan', taskId: target.taskId, policyRef: target.policyRef, planRef: target.planRef },
                    verdict: 'needs-evidence', evidenceRefs: [], gaps: [], issues: [],
                },
                ...(reviewPage ? { reviewPage } : { artifacts_path: artifactsPath }),
            };
        }
        case 'd':
            return nonCopyableExample(context, [
                ...(!roleBinding(context, 'changedFiles') ? ['changed_files (after implementation)'] : []),
                ...(!roleBinding(context, 'commitHash') ? ['commit_hash (after commit)'] : []),
                ...(!roleBinding(context, 'branch') ? ['branch'] : []),
                ...(!roleBinding(context, 'worktreeDir') ? ['worktree_dir'] : []),
                'tdd.items[].analysisEvidenceRefs (after analysis)',
                'package_assessment (optional declaration; declare the implementation package count and basis)',
                ...(context.items.some(item => item.method === 'automated')
                    ? ['tdd.items[].redRunRef (only when a persisted expected-RED run exists; never invent a reference)']
                    : []),
                ...(context.featurePushRequired ? ['push receipt (when required)'] : []),
                ...(context.additionalRepos?.length ? ['additional_deliveries (one per approved additional repository, in policy order)'] : []),
            ]);
        case 'dt': {
            if (context.additionalRepos?.length) {
                return nonCopyableExample(context, [
                    'review_evidence.target (current delivery binding)',
                    'reviewMode',
                    'additional_repo_reviews (one per approved additional repository, in policy order)',
                ]);
            }
            const target = context.currentTarget;
            const reviewMode = roleBinding(context, 'reviewMode');
            if (!target || typeof target.codeDigest !== 'string' || !reviewMode) {
                return nonCopyableExample(context, [
                    ...(!target ? ['review_evidence.target (current target binding)'] : []),
                    ...(typeof target?.codeDigest !== 'string' ? ['review_evidence.target.codeDigest'] : []),
                    ...(!reviewMode ? ['reviewMode'] : []),
                ]);
            }
            return {
                review_evidence: {
                    target: { kind: 'delivery', taskId: target.taskId, policyRef: target.policyRef, planRef: target.planRef, codeDigest: target.codeDigest },
                    verdict: null, acceptance: 'needs-evidence', evidenceRefs: [], gaps: [], issues: [],
                },
                reviewMode,
                ...(context.items.some(item => item.method === 'docs-only')
                    ? { _docsOnlyEvidenceRefs: context.items
                            .filter(item => item.method === 'docs-only')
                            .map(item => `docs-verification:${item.id}`) }
                    : {}),
            };
        }
        case 'w2':
        case 'w3': {
            const missing = [
                ...(!roleBinding(context, 'pagePath') ? ['page_path'] : []),
                ...(!roleBinding(context, 'kbUrl') ? ['kb_url'] : []),
                'publication.contentDigest (after writing and hashing)',
                'publication.resultRef (publication receipt)',
            ];
            return nonCopyableExample(context, missing);
        }
        case 'v': {
            const goal = roleBinding(context, 'goal');
            const increment = roleBinding(context, 'increment');
            if (!goal || !increment)
                return nonCopyableExample(context, [!goal ? 'goal' : '', !increment ? 'increment' : ''].filter(Boolean));
            return { goal, increment };
        }
    }
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function validateSchema(schema, value, path) {
    const errors = [];
    if (Object.prototype.hasOwnProperty.call(schema, 'const') && !Object.is(value, schema.const)) {
        errors.push(`${path} must equal its bound value`);
    }
    if (schema.enum && !schema.enum.some(candidate => Object.is(candidate, value))) {
        errors.push(`${path} is not an allowed value`);
    }
    if (schema.anyOf && !schema.anyOf.some(branch => validateSchema(branch, value, path).length === 0)) {
        const missingRequired = schema.anyOf.flatMap(branch => branch.required?.filter(key => isRecord(value) && !Object.prototype.hasOwnProperty.call(value, key))
            .map(key => `${path}.${key}`) ?? []);
        errors.push(...new Set(missingRequired.length > 0 ? missingRequired : [`${path} does not match any allowed shape`]));
    }
    if (schema.oneOf) {
        const branchErrors = schema.oneOf.map(branch => validateSchema(branch, value, path));
        const matches = branchErrors.filter(details => details.length === 0).length;
        if (matches !== 1) {
            // The shape sentence stays stable for callers that match it, but a caller
            // that cannot see which key differs cannot repair the payload: add the
            // per-branch diagnostics (missing required key, disallowed key) behind it.
            const summary = `${path} must match exactly one allowed shape`;
            errors.push(summary);
            const details = new Set();
            for (const branch of branchErrors)
                for (const detail of branch)
                    if (detail !== summary)
                        details.add(detail);
            errors.push(...details);
        }
    }
    if (schema.not && validateSchema(schema.not, value, path).length === 0) {
        errors.push(`${path} matches a forbidden shape`);
    }
    switch (schema.type) {
        case 'object': {
            if (!isRecord(value)) {
                errors.push(`${path} must be an object`);
                break;
            }
            for (const key of schema.required ?? []) {
                if (!Object.prototype.hasOwnProperty.call(value, key))
                    errors.push(`${path}.${key} is required`);
            }
            const properties = schema.properties ?? {};
            for (const key of Object.keys(value)) {
                const child = properties[key];
                if (!child) {
                    if (schema.additionalProperties === false)
                        errors.push(`${path}.${key} is not allowed`);
                    continue;
                }
                errors.push(...validateSchema(child, value[key], `${path}.${key}`));
            }
            break;
        }
        case 'array':
            if (!Array.isArray(value)) {
                errors.push(`${path} must be an array`);
                break;
            }
            if (schema.minItems !== undefined && value.length < schema.minItems)
                errors.push(`${path} has too few items`);
            if (schema.maxItems !== undefined && value.length > schema.maxItems)
                errors.push(`${path} has too many items`);
            if (schema.items)
                value.forEach((item, index) => errors.push(...validateSchema(schema.items, item, `${path}[${index}]`)));
            break;
        case 'string':
            if (typeof value !== 'string')
                errors.push(`${path} must be a string`);
            else {
                if (schema.minLength !== undefined && value.length < schema.minLength)
                    errors.push(`${path} is too short`);
                if (schema.pattern && !new RegExp(schema.pattern).test(value))
                    errors.push(`${path} has an invalid format`);
            }
            break;
        case 'number':
            if (typeof value !== 'number' || !Number.isFinite(value))
                errors.push(`${path} must be a finite number`);
            break;
        case 'integer':
            if (typeof value !== 'number' || !Number.isInteger(value))
                errors.push(`${path} must be an integer`);
            break;
        case 'boolean':
            if (typeof value !== 'boolean')
                errors.push(`${path} must be a boolean`);
            break;
        case 'null':
            if (value !== null)
                errors.push(`${path} must be null`);
            break;
    }
    return errors;
}
function validatePlanCoverage(payload, descriptor, context) {
    const errors = [];
    if (context.items.length === 0)
        return ['[contract-v2] D delivery requires current plan items'];
    const planned = new Map();
    for (const item of context.items) {
        if (planned.has(item.id))
            return [`[contract-v2] current plan has duplicate item id ${item.id}`];
        planned.set(item.id, item);
    }
    const tdd = payload['tdd'];
    const entries = isRecord(tdd) ? tdd['items'] : undefined;
    if (!Array.isArray(entries))
        return ['[contract-v2] tdd.items must be an array'];
    const coverageById = new Map(descriptor.itemCoverage.map(item => [item.itemId, item]));
    const seen = new Set();
    entries.forEach((entry, index) => {
        if (!isRecord(entry) || typeof entry['itemId'] !== 'string')
            return;
        const itemId = entry['itemId'];
        const plannedItem = planned.get(itemId);
        if (!plannedItem) {
            errors.push(`tdd.items contains unbound item ${itemId}`);
            return;
        }
        if (seen.has(itemId))
            errors.push(`tdd.items duplicates item ${itemId}`);
        seen.add(itemId);
        const coverage = coverageById.get(itemId);
        if (!coverage) {
            errors.push(`tdd.items has no derived coverage for item ${itemId}`);
            return;
        }
        // RED is optional in the shape: the service checks it against persisted
        // run/assessment evidence. Missing or untrusted RED is recorded as
        // `task/tdd-order-assessed` for DT rather than blocked by schema validation.
        const redRunRef = entry['redRunRef'];
        const greenRunRef = entry['greenRunRef'];
        const analysisEvidenceRefs = entry['analysisEvidenceRefs'];
        if (!Array.isArray(analysisEvidenceRefs) || analysisEvidenceRefs.length === 0
            || analysisEvidenceRefs.some(ref => typeof ref !== 'string' || ref.trim().length === 0)) {
            errors.push(`tdd.items[${index}].analysisEvidenceRefs requires a nonblank reference`);
        }
        // Missing RED is represented as unproven, not fabricated or schema-rejected.
        if (coverage.evidence.redRunRef === 'optional'
            && Object.prototype.hasOwnProperty.call(entry, 'redRunRef')
            && (typeof redRunRef !== 'string' || redRunRef.trim().length === 0)) {
            errors.push(`tdd.items[${index}].redRunRef must be nonblank when supplied for automated item ${itemId}`);
        }
        if (!coverage.evidence.runRefsAllowed
            && (Object.prototype.hasOwnProperty.call(entry, 'redRunRef') || Object.prototype.hasOwnProperty.call(entry, 'greenRunRef'))) {
            errors.push(`tdd.items[${index}] must not include run refs for ${plannedItem.method} item ${itemId}`);
        }
        if (Object.prototype.hasOwnProperty.call(entry, 'greenRunRef')
            && (typeof greenRunRef !== 'string' || greenRunRef.trim().length === 0)) {
            errors.push(`tdd.items[${index}].greenRunRef must be a non-empty reference when supplied`);
        }
        if (plannedItem.method === 'approved-gap' && coverage.evidence.approvedGapId !== plannedItem.gapId) {
            errors.push(`tdd.items[${index}] is not bound to its approved gap ${itemId}`);
        }
    });
    for (const item of context.items) {
        if (!seen.has(item.id))
            errors.push(`tdd.items missing planned item ${item.id}`);
    }
    return errors;
}
function sameRef(value, expected) {
    return isRecord(value)
        && value['id'] === expected.id
        && value['revision'] === expected.revision
        && value['digest'] === expected.digest;
}
function validateCurrentReviewTarget(role, payload, context) {
    const expected = context.currentTarget;
    if (!expected)
        return ['[contract-v2] current review target binding required'];
    const review = payload['review_evidence'];
    const target = isRecord(review) ? review['target'] : undefined;
    const expectedKind = role === 'pt' ? 'plan' : 'delivery';
    if (!isRecord(target)
        || target['kind'] !== expectedKind
        || target['taskId'] !== expected.taskId
        || !sameRef(target['policyRef'], expected.policyRef)
        || !sameRef(target['planRef'], expected.planRef)
        || (role === 'pt' && Object.prototype.hasOwnProperty.call(target, 'codeDigest'))
        || (role === 'dt' && (typeof expected.codeDigest !== 'string' || target['codeDigest'] !== expected.codeDigest))) {
        return ['[contract-v2] review target does not match current context'];
    }
    return [];
}
function validateDtOutcome(payload) {
    const review = payload['review_evidence'];
    if (!isRecord(review))
        return [];
    const historical = validateHistoricalFailureEvidence(review);
    if (historical.length > 0)
        return historical;
    const acceptance = review['acceptance'];
    const expected = typeof acceptance === 'string'
        ? DT_ACCEPTANCE_VERDICTS[acceptance]
        : undefined;
    if (expected === undefined && acceptance !== 'needs-evidence' && acceptance !== 'method-revision-required') {
        return ['[contract-v2] review acceptance is not recognized'];
    }
    if (review['verdict'] !== expected)
        return ['[contract-v2] review acceptance and verdict do not match'];
    return [];
}
/**
 * Validate the DT's claim about the trusted baseline failures.
 *
 * When the DT reports a historical failure, it has to name the case identity
 * and the input it ran against, and the system checks that the case really is
 * a baseline failure. A failure count never offsets a regression: a claimed
 * historical failure that is not in the baseline is refused.
 */
function validateHistoricalFailureEvidence(review) {
    const raw = review['historical_failures'];
    if (raw === undefined)
        return [];
    if (!Array.isArray(raw)) {
        return ['[contract-v2] review_evidence.historical_failures must be an array'];
    }
    const errors = [];
    for (const [index, entry] of raw.entries()) {
        if (!isRecord(entry)) {
            errors.push(`[contract-v2] review_evidence.historical_failures[${index}] must be an object`);
            continue;
        }
        if (typeof entry['case_id'] !== 'string' || !entry['case_id'].trim()) {
            errors.push(`[contract-v2] review_evidence.historical_failures[${index}].case_id is required`);
        }
        if (typeof entry['input_digest'] !== 'string' || !entry['input_digest'].trim()) {
            errors.push(`[contract-v2] review_evidence.historical_failures[${index}].input_digest is required`);
        }
        if (typeof entry['baseline_ref'] !== 'string' || !entry['baseline_ref'].trim()) {
            errors.push(`[contract-v2] review_evidence.historical_failures[${index}].baseline_ref is required`);
        }
    }
    return errors;
}
function validatePlanReviewOutcome(payload) {
    const review = payload['review_evidence'];
    if (!isRecord(review))
        return [];
    const errors = [];
    const evidenceRefs = review['evidenceRefs'];
    if ((review['verdict'] === 'pass' || review['verdict'] === 'fail')
        && (!Array.isArray(evidenceRefs)
            || !evidenceRefs.some(ref => typeof ref === 'string' && ref.trim().length > 0))) {
        errors.push('[contract-v2] conclusive plan review requires at least one evidence reference');
    }
    const issues = review['issues'];
    const blockingIssues = Array.isArray(issues)
        ? issues.flatMap((issue, index) => isRecord(issue)
            && issue['resolved'] === false
            && (issue['severity'] === 'critical' || issue['severity'] === 'high')
            ? [{ issue, index }]
            : [])
        : [];
    if (review['verdict'] === 'fail' && blockingIssues.length === 0) {
        errors.push('[contract-v2] fail plan review requires at least one unresolved critical or high issue');
    }
    for (const { issue, index } of blockingIssues) {
        for (const field of ['location', 'basis', 'problem']) {
            if (typeof issue[field] !== 'string' || issue[field].trim().length === 0) {
                errors.push(`[contract-v2] review_evidence.issues[${index}].${field} is required for an unresolved critical or high issue`);
            }
        }
        const refs = issue['refs'];
        if (!Array.isArray(refs) || !refs.some(ref => typeof ref === 'string' && ref.trim().length > 0)) {
            errors.push(`[contract-v2] review_evidence.issues[${index}].refs must identify at least one affected contract reference`);
        }
    }
    return errors;
}
function sameStringList(left, right) {
    if (left.length !== right.length)
        return false;
    const leftSorted = [...left].sort();
    const rightSorted = [...right].sort();
    return leftSorted.every((value, index) => value === rightSorted[index]);
}
function validatePCandidateCoverage(payload, descriptor, context) {
    const errors = [];
    const plan = payload['execution_plan'];
    if (!isRecord(plan))
        return ['execution_plan must be an object'];
    const items = plan['items'];
    if (!Array.isArray(items))
        return ['execution_plan.items must be an array'];
    const contextPolicyRef = context.currentPolicy?.ref;
    if (contextPolicyRef) {
        if (Object.prototype.hasOwnProperty.call(plan, 'policyRef')
            && !sameRef(plan['policyRef'], contextPolicyRef)) {
            errors.push('execution_plan.policyRef does not match the current policy');
        }
    }
    const currentById = new Map();
    for (const item of context.items) {
        if (currentById.has(item.id)) {
            errors.push(`current plan has duplicate item id ${item.id}`);
            continue;
        }
        currentById.set(item.id, item);
    }
    const deliveredById = new Map();
    const expectedById = new Map(descriptor.itemCoverage.map(item => [item.itemId, item]));
    items.forEach((item, index) => {
        if (!isRecord(item) || typeof item['id'] !== 'string')
            return;
        const itemId = item['id'];
        if (deliveredById.has(itemId))
            errors.push(`execution_plan.items duplicates item ${itemId}`);
        deliveredById.set(itemId, { item, index });
        const expected = expectedById.get(itemId);
        if (context.items.length > 0 && !currentById.has(itemId)) {
            errors.push(`execution_plan.items contains unbound item ${itemId}`);
            return;
        }
        if (!expected) {
            if (context.items.length === 0)
                return;
            errors.push(`execution_plan.items has no derived coverage for item ${itemId}`);
            return;
        }
        const deliveredObligations = Array.isArray(item['obligationIds'])
            ? item['obligationIds'].filter((value) => typeof value === 'string')
            : [];
        const deliveredTargets = Array.isArray(item['targetIds'])
            ? item['targetIds'].filter((value) => typeof value === 'string')
            : [];
        if (!sameStringList(deliveredObligations, expected.obligationIds)) {
            errors.push(`execution_plan.items[${index}].obligationIds does not match current plan item ${itemId}`);
        }
        if (!sameStringList(deliveredTargets, expected.targetIds)) {
            errors.push(`execution_plan.items[${index}].targetIds does not match current plan item ${itemId}`);
        }
        const method = item['method'];
        if (method !== expected.method) {
            errors.push(`execution_plan.items[${index}].method does not match current plan item ${itemId}`);
        }
        else if (method === 'automated') {
            const expectedAssertions = item['expectedAssertions'];
            if (!Array.isArray(expectedAssertions) || expectedAssertions.length === 0
                || expectedAssertions.some(value => typeof value !== 'string' || value.trim().length === 0)) {
                errors.push(`execution_plan.items[${index}].expectedAssertions must declare automated RED semantics`);
            }
            const evidenceRequirements = item['evidenceRequirements'];
            if (!Array.isArray(evidenceRequirements) || evidenceRequirements.length === 0
                || evidenceRequirements.some(value => typeof value !== 'string' || value.trim().length === 0)) {
                errors.push(`execution_plan.items[${index}].evidenceRequirements must declare automated RED semantics`);
            }
        }
        else if (method === 'approved-gap') {
            const gapId = item['gapId'];
            if (!expected.evidence.approvedGapId
                || gapId !== expected.evidence.approvedGapId
                || !context.currentPolicy?.approvedGapIds.includes(expected.evidence.approvedGapId)) {
                errors.push(`execution_plan.items[${index}].gapId must reference an approved gap in the current context`);
            }
        }
    });
    for (const item of context.items) {
        if (!deliveredById.has(item.id))
            errors.push(`execution_plan missing current plan item ${item.id}`);
    }
    return errors;
}
function validatePRiskDecision(payload) {
    const risk = payload['pt_risk'];
    const decision = payload['pt_decision'];
    if (!isRecord(risk) || !isRecord(decision))
        return [];
    const errors = [];
    const items = Array.isArray(risk['items']) ? risk['items'] : [];
    const keys = items.flatMap(item => isRecord(item) && typeof item['key'] === 'string' ? [item['key']] : []);
    const expectedKeys = [
        'security-data', 'shared-contract', 'state-concurrency',
        'runtime-impact', 'unit-coupling', 'verification',
    ];
    if (keys.length !== expectedKeys.length
        || new Set(keys).size !== keys.length
        || expectedKeys.some(key => !keys.includes(key))) {
        errors.push('delivery.pt_risk.items must contain each of six risk categories exactly once');
    }
    const judged = evaluatePtRisk({
        ...risk,
        // P does not own these system version refs; synthetic refs are used only to
        // reach the shared risk predicate, never persisted or reported as facts.
        policyRef: { id: 'descriptor-risk-check', revision: 1, digest: '0'.repeat(64) },
        planRef: { id: 'descriptor-risk-check', revision: 1, digest: '0'.repeat(64) },
    });
    if (!judged.ok) {
        errors.push(...judged.paths.map(path => `pt_risk${path === '$' || path === 'items' ? `.${path === '$' ? 'declaration' : path}` : `.${path}`} is invalid`));
    }
    if (typeof decision['needed'] === 'boolean' && judged.ok && decision['needed'] !== judged.value.needed) {
        errors.push('delivery.pt_decision.needed is inconsistent with the declared pt_risk');
    }
    if (typeof decision['reason'] !== 'string' || decision['reason'].trim().length === 0) {
        errors.push(`delivery.pt_decision.reason is required when PT review is ${decision['needed'] === true ? 'needed' : 'skipped'}`);
    }
    return errors;
}
/** Descriptor-bound P validation shared by completion tooling and production receivers. */
export function validatePDeliveryAgainstDescriptor(payload, context) {
    return validateDescriptorDelivery('p', payload, context);
}
/** The W completion receipt must describe the publication recorded by the trusted writer. */
export function publicationInputErrors(role, metadata) {
    const { schema } = describeRoleDelivery(role, { phase: role, items: [], featurePushRequired: false });
    const fields = Object.entries(schema.properties ?? {}).filter(([key]) => !schema.required?.includes(key));
    return validateSchema({ ...schema, required: [], properties: Object.fromEntries(fields), additionalProperties: false }, metadata, 'metadata');
}
export function validatePublicationDeliveryAgainstDescriptor(role, payload, record, taskId) {
    const descriptor = describeRoleDelivery(role, { phase: role, items: [], featurePushRequired: false });
    const errors = validateSchema(descriptor.schema, payload, 'delivery');
    if (!record || record.taskId !== taskId || record.phase !== role) {
        errors.push('[contract-v2] publication receipt is missing or bound to a different task or phase');
    }
    if (!isRecord(payload) || !record)
        return [...new Set(errors)];
    if (payload['page_path'] !== record.pagePath) {
        errors.push('[contract-v2] publication receipt page_path does not match the recorded page');
    }
    const kbUrl = payload['kb_url'];
    if (typeof kbUrl === 'string' && kbUrl.length > 0 && !kbUrl.endsWith(`/#/page/${record.pagePath}`)) {
        errors.push('[contract-v2] publication receipt kb_url does not match the recorded page');
    }
    const claimed = payload['publication'];
    if (isRecord(claimed) && errors.length === 0) {
        for (const [key, expected] of [
            ['sourceRefs', record.sourceRefs],
            ['contentDigest', record.contentDigest],
            ['resultRef', record.result],
        ]) {
            if (canonicalDigest(claimed[key]) !== canonicalDigest(expected)) {
                errors.push(`[contract-v2] publication receipt ${key} does not match the recorded publication`);
            }
        }
    }
    return [...new Set(errors)];
}
function canonicalRepoString(value, context) {
    return typeof value === 'string' ? (context.canonicalizeRepoDir?.(value) ?? value) : value;
}
function approvedAdditionalRepoDirs(context) {
    return (context.additionalRepos ?? []).map(repo => context.canonicalizeRepoDir?.(repo.repoDir) ?? repo.repoDir);
}
function validateAdditionalDeliveries(payload, context) {
    const expected = context.additionalRepos ?? [];
    const raw = payload['additional_deliveries'];
    if (expected.length === 0) {
        return Array.isArray(raw) && raw.length > 0
            ? ['[contract-v2] additional_deliveries[0].repo is not an approved repository; remove it and deliver only the approved primary repository']
            : [];
    }
    if (!Array.isArray(raw)) {
        return ['[contract-v2] additional_deliveries is required for every approved additional repository; add one entry per approved repository in policy order'];
    }
    const errors = [];
    const expectedDirs = approvedAdditionalRepoDirs(context);
    const worktrees = context.deliveryWorktrees;
    if (!worktrees?.primary || canonicalRepoString(payload['worktree_dir'], context) !== worktrees.primary) {
        errors.push('[contract-v2] worktree_dir must match the current D primary anchor; restore the anchor and submit its worktree');
    }
    for (let index = 0; index < expected.length; index += 1) {
        const entry = raw[index];
        if (!isRecord(entry)) {
            errors.push(`[contract-v2] additional_deliveries[${index}] must be an object for the approved repository ${expectedDirs[index]}`);
            continue;
        }
        if (canonicalRepoString(entry['repo'], context) !== expectedDirs[index]) {
            errors.push(`[contract-v2] additional_deliveries[${index}].repo must be the approved repository ${expectedDirs[index]}; use only approved repositories in policy order`);
        }
        if (typeof entry['branch'] !== 'string' || entry['branch'] !== expected[index].targetBranch) {
            errors.push(`[contract-v2] additional_deliveries[${index}].branch must equal the approved delivery branch ${expected[index].targetBranch}`);
        }
        const worktree = entry['worktree_dir'];
        const expectedWorktree = expected[index].executionDir;
        if (expectedWorktree !== undefined && canonicalRepoString(worktree, context) !== (context.canonicalizeRepoDir?.(expectedWorktree) ?? expectedWorktree)) {
            errors.push(`[contract-v2] additional_deliveries[${index}].worktree_dir must match the approved worktree for ${expectedDirs[index]}`);
        }
        const anchored = worktrees?.additional[index];
        if (!anchored || canonicalRepoString(worktree, context) !== anchored) {
            errors.push(`[contract-v2] additional_deliveries[${index}].worktree_dir must match the current D anchor; restore the repository anchor and submit its worktree`);
        }
        const push = isRecord(entry['push']) ? entry['push'] : {};
        const git = validateGitDelivery({
            commitHash: entry['commit_hash'],
            branch: entry['branch'],
            worktreeDir: worktree,
            push: {
                required: context.featurePushRequired,
                status: push['status'] ?? 'not-required',
                evidenceRefs: push['evidenceRefs'] ?? [],
            },
        }, context.featurePushRequired);
        if (!git.ok) {
            const fields = { commitHash: 'commit_hash', branch: 'branch', worktreeDir: 'worktree_dir', $: '$' };
            errors.push(...git.paths.map(path => `[contract-v2] additional_deliveries[${index}].${fields[path] ?? path} must match the Git delivery contract; provide a commit-bound delivery and push result matching the active policy`));
        }
    }
    if (raw.length > expected.length) {
        errors.push(`[contract-v2] additional_deliveries[${expected.length}].repo is not an approved repository; remove it and use only the approved repositories in policy order`);
    }
    return errors;
}
export function validateAdditionalRepoReviews(payload, context) {
    const expected = context.additionalRepos ?? [];
    const raw = payload['additional_repo_reviews'];
    if (expected.length === 0) {
        return Array.isArray(raw) && raw.length > 0
            ? ['[contract-v2] additional_repo_reviews[0].repo is not an approved repository; remove it and review only the approved primary repository']
            : [];
    }
    if (!Array.isArray(raw)) {
        return ['[contract-v2] additional_repo_reviews is required for every approved additional repository; add one verified review per approved repository in policy order'];
    }
    const errors = [];
    const expectedDirs = approvedAdditionalRepoDirs(context);
    const deliveries = context.currentAdditionalDeliveries;
    if (deliveries?.length !== expected.length) {
        errors.push('[contract-v2] additional_repo_reviews requires one current D additional_deliveries entry per approved repository; restore the complete D handoff before reviewing');
    }
    for (let index = 0; index < expected.length; index += 1) {
        const entry = raw[index];
        if (!isRecord(entry)) {
            errors.push(`[contract-v2] additional_repo_reviews[${index}] must be an object for the approved repository ${expectedDirs[index]}`);
            continue;
        }
        if (canonicalRepoString(entry['repo'], context) !== expectedDirs[index]) {
            errors.push(`[contract-v2] additional_repo_reviews[${index}].repo must be the approved repository ${expectedDirs[index]}; use only approved repositories in policy order`);
        }
        if (typeof entry['commit_hash'] !== 'string' || entry['commit_hash'].trim().length === 0) {
            errors.push(`[contract-v2] additional_repo_reviews[${index}].commit_hash must be a nonblank commit digest`);
        }
        if (typeof entry['branch'] !== 'string' || entry['branch'] !== expected[index].targetBranch) {
            errors.push(`[contract-v2] additional_repo_reviews[${index}].branch must equal the approved delivery branch ${expected[index].targetBranch}`);
        }
        const worktree = entry['worktree_dir'];
        const expectedWorktree = expected[index].executionDir;
        if (expectedWorktree !== undefined && canonicalRepoString(worktree, context) !== (context.canonicalizeRepoDir?.(expectedWorktree) ?? expectedWorktree)) {
            errors.push(`[contract-v2] additional_repo_reviews[${index}].worktree_dir must match the approved worktree for ${expectedDirs[index]}`);
        }
        const delivered = deliveries?.[index];
        if (!isRecord(delivered)) {
            errors.push(`[contract-v2] additional_repo_reviews[${index}] requires current D additional_deliveries[${index}]; restore the D handoff before reviewing`);
        }
        else {
            for (const field of ['repo', 'commit_hash', 'branch', 'worktree_dir']) {
                const path = field === 'repo' || field === 'worktree_dir';
                const matches = path
                    ? canonicalRepoString(entry[field], context) === canonicalRepoString(delivered[field], context)
                    : entry[field] === delivered[field];
                if (!matches) {
                    errors.push(`[contract-v2] additional_repo_reviews[${index}].${field} must match current D additional_deliveries[${index}].${field}; recheck the current delivery and retry`);
                }
            }
        }
        if (entry['verified'] !== true) {
            errors.push(`[contract-v2] additional_repo_reviews[${index}].verified must be true after checking the real repository`);
        }
    }
    if (raw.length > expected.length) {
        errors.push(`[contract-v2] additional_repo_reviews[${expected.length}].repo is not an approved repository; remove it and use only the approved repositories in policy order`);
    }
    return errors;
}
/** Receives descriptor-bound P/D/PT/DT deliveries and applies the shared role rules. */
export function validateV2RoleDelivery(role, payload, context) {
    return validateDescriptorDelivery(role, payload, context);
}
function validateDescriptorDelivery(role, payload, context) {
    if (context.phase !== role)
        return ['[contract-v2] delivery context phase does not match role'];
    let descriptor;
    try {
        descriptor = describeRoleDelivery(role, context);
    }
    catch (error) {
        return [`[contract-v2] invalid delivery context: ${String(error)}`];
    }
    const errors = validateSchema(descriptor.schema, payload, 'delivery');
    if (!isRecord(payload))
        return errors;
    if (role === 'p' && descriptor.ruleIds.includes('plan-coverage')) {
        errors.push(...validatePCandidateCoverage(payload, descriptor, context));
        errors.push(...validatePRiskDecision(payload));
    }
    if (role === 'd' && descriptor.ruleIds.includes('plan-coverage')) {
        const push = isRecord(payload['push']) ? payload['push'] : null;
        const gitDelivery = validateGitDelivery({
            commitHash: payload['commit_hash'],
            branch: payload['branch'],
            worktreeDir: payload['worktree_dir'],
            push: {
                required: context.featurePushRequired,
                status: push?.['status'] ?? 'not-required',
                evidenceRefs: push?.['evidenceRefs'] ?? [],
            },
        }, context.featurePushRequired);
        if (!gitDelivery.ok) {
            const fields = { commitHash: 'commit_hash', worktreeDir: 'worktree_dir', '$': 'delivery' };
            errors.push(...gitDelivery.paths.map(path => `[contract-v2] ${fields[path] ?? path} must match the Git delivery contract`));
        }
        // A D delivery has to show either a real code change or the evidence
        // bundle of a delivery that changed no code. A bare checklist change is
        // neither.
        const changedFiles = payload['changed_files'];
        const changedOk = Array.isArray(changedFiles)
            ? changedFiles.length > 0
            : typeof changedFiles === 'string' && changedFiles.trim().length > 0;
        errors.push(...validateAdditionalDeliveries(payload, context));
        if (!changedOk && !noCodeChangeEvidence({ summary: '', metadata: payload, completedAt: 0 })) {
            errors.push('[contract-v2] delivery requires changed_files or a no_code_change evidence bundle');
        }
        errors.push(...validatePlanCoverage(payload, descriptor, context));
        if (Object.prototype.hasOwnProperty.call(payload, 'delegation')) {
            errors.push(...validateDelegationContract(payload['delegation'], context.items));
        }
    }
    if ((role === 'pt' || role === 'dt') && descriptor.ruleIds.includes('review-target-current')) {
        errors.push(...validateCurrentReviewTarget(role, payload, context));
    }
    if (role === 'pt' && !ptReviewArtifactInMetadata(payload)) {
        errors.push('[contract-v2] PT delivery requires artifacts_path or reviewPage');
    }
    if (role === 'pt')
        errors.push(...validatePlanReviewOutcome(payload));
    if (role === 'dt') {
        errors.push(...validateDtOutcome(payload));
        const review = payload['review_evidence'];
        if (isRecord(review)) {
            // Zero error/warning on the changed files is the Task 7A delivery gate. The
            // structured counts are required only when the reviewer reports them.
            const lint = review['lint'];
            if (lint !== undefined) {
                if (!isRecord(lint))
                    errors.push('[contract-v2] review_evidence.lint must be a structured result object');
                else {
                    if (lint['exit'] !== 0)
                        errors.push('[contract-v2] review_evidence.lint.exit must be 0');
                    if (lint['errors'] !== undefined && (!Number.isSafeInteger(lint['errors']) || lint['errors'] !== 0)) {
                        errors.push('[contract-v2] review_evidence.lint.errors must be numeric 0 when present');
                    }
                    if (lint['warnings'] !== undefined && (!Number.isSafeInteger(lint['warnings']) || lint['warnings'] !== 0)) {
                        errors.push('[contract-v2] review_evidence.lint.warnings must be numeric 0 when present');
                    }
                }
            }
        }
        const currentTarget = context.currentTarget;
        if (currentTarget && typeof currentTarget.codeDigest === 'string') {
            const canonical = validateContractReviewResult(review, {
                kind: 'delivery',
                taskId: currentTarget.taskId,
                policyRef: currentTarget.policyRef,
                planRef: currentTarget.planRef,
                codeDigest: currentTarget.codeDigest,
            });
            if (!canonical.ok)
                errors.push(...canonical.paths);
        }
        if (isRecord(payload['reviewMode'])) {
            const review = payload['review_evidence'];
            errors.push(...validateReviewModeEvidence(payload['reviewMode'], review));
        }
        errors.push(...validateAdditionalRepoReviews(payload, context));
    }
    return [...new Set(errors)];
}
export function describeRoleDelivery(role, context) {
    if (role !== context.phase)
        throw new TypeError('Role delivery phase mismatch');
    if ((role === 'd' || role === 'dt') && context.items.length === 0) {
        throw new TypeError('D/DT delivery requires non-empty current plan items');
    }
    const itemCoverage = deriveDeliveryCoverage(context);
    return {
        role,
        schema: schemaFor(role, context),
        examples: [exampleFor(role, context)],
        ruleIds: DELIVERY_RULE_IDS.filter(id => RULE_APPLIES[id](role, context)),
        itemCoverage,
        mount: 'metadata',
    };
}
function schemaSkeleton(schema) {
    if (Object.prototype.hasOwnProperty.call(schema, 'const'))
        return schema.const;
    if (schema.enum && schema.enum.length > 0)
        return schema.enum[0];
    if (schema.anyOf && schema.anyOf.length > 0)
        return schemaSkeleton(schema.anyOf[0]);
    if (schema.oneOf && schema.oneOf.length > 0)
        return schemaSkeleton(schema.oneOf[0]);
    switch (schema.type) {
        case 'object':
            return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([key, value]) => [key, schemaSkeleton(value)]));
        case 'array':
            return schema.items ? [schemaSkeleton(schema.items)] : [];
        case 'string':
            return '<value>';
        case 'number':
        case 'integer':
            return 0;
        case 'boolean':
            return false;
        case 'null':
            return null;
        default:
            return null;
    }
}
/**
 * A complete shape the role can start from without inventing the outer keys.
 *
 * Semantic values are placeholders on purpose: the skeleton teaches structure,
 * while the real plan/evidence still has to come from the task. Bindings that
 * the system already owns are filled from the contract, never asked back from
 * the model.
 */
export function buildDeliverySkeleton(role, context, descriptor) {
    if (role === 'p') {
        const artifactsPath = roleBinding(context, 'artifactsPath') ?? '<absolute artifacts path>';
        const tasksPath = roleBinding(context, 'tasksPath') ?? '<absolute tasks.md path>';
        const itemProperties = descriptor.schema.properties?.['execution_plan']
            ?.properties?.['items']?.items;
        return {
            artifacts_path: artifactsPath,
            checklist_contract: {
                checklistContractVersion: 1,
                artifactsPath,
                tasksPath,
            },
            execution_plan: {
                items: itemProperties ? [schemaSkeleton(itemProperties)] : [],
                constraintEvidence: [],
                artifactRefs: [],
                bootstrap: [],
                dependencies: [],
            },
            pt_risk: {
                items: ['security-data', 'shared-contract', 'state-concurrency', 'runtime-impact', 'unit-coupling', 'verification']
                    .map(key => ({
                    key, status: 'clear', materialUnknown: false, basisRefs: ['<basis ref>'],
                    reason: '<why this risk category is clear or hit>',
                })),
                lowRisk: {
                    goalClear: true,
                    localized: true,
                    noSharedImpact: true,
                    verificationSufficient: true,
                    noImportantUnknown: true,
                    reason: '<why the plan can skip PT>',
                },
            },
            pt_decision: { needed: false, reason: '<decision reason; must agree with pt_risk>' },
        };
    }
    if (role === 'd') {
        return {
            changed_files: ['<repo-relative path>'],
            ...(context.additionalRepos?.length ? {
                additional_deliveries: context.additionalRepos.map((repo, index) => ({
                    repo: repo.repoDir, branch: repo.targetBranch, commit_hash: '<commit sha>',
                    worktree_dir: context.deliveryWorktrees?.additional[index] ?? '<bound worktree path>',
                    push: context.featurePushRequired
                        ? { status: '<push status>', evidenceRefs: ['<push receipt>'] }
                        : { status: 'not-required', evidenceRefs: [] },
                })),
            } : {}),
            commit_hash: roleBinding(context, 'commitHash') ?? '<commit sha>',
            branch: roleBinding(context, 'branch') ?? '<branch>',
            worktree_dir: roleBinding(context, 'worktreeDir') ?? '<absolute worktree path>',
            tdd: {
                items: context.items.map(item => ({
                    itemId: item.id,
                    selectedFiles: ['<file covered by this item>'],
                    analysisEvidenceRefs: ['<evidence ref>'],
                    ...(item.method === 'automated' ? { greenRunRef: '<persisted GREEN run ref>' } : {}),
                })),
            },
            ...(context.featurePushRequired
                ? { push: { status: 'succeeded', evidenceRefs: ['<push receipt>'] } }
                : {}),
        };
    }
    // Publication receipts are server-bound. Optional W3 report fields remain in the schema.
    if (role === 'w2' || role === 'w3')
        return {};
    const example = descriptor.examples[0];
    if (example && example['_copyable'] !== false)
        return structuredClone(example);
    const fallback = schemaSkeleton(descriptor.schema);
    if (role === 'dt' && context.additionalRepos?.length) {
        fallback['additional_repo_reviews'] = context.additionalRepos.map((repo, index) => {
            const delivery = context.currentAdditionalDeliveries?.[index];
            const bound = isRecord(delivery) && delivery['repo'] === repo.repoDir ? delivery : undefined;
            return {
                repo: repo.repoDir, branch: repo.targetBranch, verified: false,
                commit_hash: bound?.['commit_hash'] ?? '<delivered commit>',
                worktree_dir: bound?.['worktree_dir'] ?? '<delivered worktree>',
            };
        });
    }
    if (role === 'dt' && context.currentTarget && isRecord(fallback['review_evidence'])
        && isRecord(fallback['review_evidence']['target'])) {
        const target = context.currentTarget;
        const docsOnlyEvidenceRefs = context.items
            .filter(item => item.method === 'docs-only')
            .map(item => `docs-verification:${item.id}`);
        fallback['review_evidence']['target'] = {
            kind: 'delivery',
            taskId: target.taskId,
            policyRef: target.policyRef,
            planRef: target.planRef,
            ...(typeof target.codeDigest === 'string' ? { codeDigest: target.codeDigest } : {}),
        };
        if (docsOnlyEvidenceRefs.length > 0) {
            fallback['review_evidence']['verdict'] = 'pass';
            fallback['review_evidence']['acceptance'] = 'accepted';
            fallback['review_evidence']['evidenceRefs'] = docsOnlyEvidenceRefs;
            fallback['review_evidence']['gaps'] = [];
            fallback['review_evidence']['issues'] = [];
            delete fallback['review_evidence']['historical_failures'];
            fallback['reviewMode'] = {
                actual: 'direct',
                engineStatus: 'unavailable',
                evidenceRefs: docsOnlyEvidenceRefs,
            };
        }
    }
    return fallback;
}
const RECENT_REJECTION_LIMIT = 3;
const RECENT_REJECTION_TEXT_LIMIT = 400;
function boundedText(value, fallback) {
    if (typeof value !== 'string')
        return fallback;
    const trimmed = value.trim();
    if (trimmed.length === 0)
        return fallback;
    return trimmed.length > RECENT_REJECTION_TEXT_LIMIT
        ? trimmed.slice(0, RECENT_REJECTION_TEXT_LIMIT) + '…'
        : trimmed;
}
/**
 * Unresolved completion rejections of one task, newest first.
 *
 * A rejection only existed as an event, so the rejected role had to re-derive
 * why it was refused from its own transcript. The projection pairs the rule
 * with the next action for the same reason the gate itself does: a bare
 * refusal is what pushes a model toward bypassing the gate instead of
 * correcting the delivery.
 */
export function recentRejections(events, taskId, limit = RECENT_REJECTION_LIMIT) {
    if (limit <= 0)
        return [];
    // Completion clears feedback, but attempt numbers span the card's lifetime.
    const pending = [];
    let resumedAt = -1;
    let attempts = 0;
    for (const event of events) {
        if (event.taskId !== taskId)
            continue;
        if (event.kind === 'task/completed')
            pending.length = 0;
        if (event.kind === 'runtime/continue-requested')
            resumedAt = event.seq;
        if (event.kind === 'task/completion-rejected') {
            attempts++;
            pending.push(event);
        }
    }
    return pending
        .slice(-limit)
        .reverse()
        .map((event, index) => {
        const payload = event.payload ?? {};
        const fields = Array.isArray(payload['fields'])
            ? [...new Set(payload['fields'].filter((field) => typeof field === 'string' && field.length > 0))]
            : [];
        const attempt = typeof payload['attempt'] === 'number' && Number.isFinite(payload['attempt'])
            ? payload['attempt']
            : attempts - index;
        const fact = payload['failureFact'];
        const action = boundedText(payload['nextAction'], '') || (isRecord(fact) ? fact['nextAction'] : undefined);
        return {
            ...(event.seq < resumedAt ? { historical: true } : {}),
            code: boundedText(payload['code'], 'completion-rejected'),
            fields,
            rule: boundedText(payload['reason'], 'completion rejected by the delivery gate'),
            nextAction: boundedText(action, fields.length > 0
                ? 'Correct ' + fields.join(', ') + ' and call kanban_complete again on this same task.'
                : 'Correct the listed fields and call kanban_complete again on this same task.'),
            attempt,
        };
    });
}
