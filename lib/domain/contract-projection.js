import { canonicalDigest } from './execution-contract.js';
import { acceptedVerificationExit, approvedRepoBindings, resolveContract, validatePolicy, validatePlan, verifiedItemScope } from './contract-policy.js';
import { validProjectMethodSourceRef } from './project-method.js';
export function emptyContractIndex() {
    return { revisionRequests: new Map(), planProposals: new Map(), planAdoptions: new Map(), revisionApprovals: new Map(), policies: new Map(), plans: new Map(), approvals: new Map(), policyApprovals: new Map(), active: new Map(), runs: new Map(), assessments: new Map(), docsVerifications: new Map(), consumedApprovals: new Map(), failureLedger: new Map(), budgetLimits: new Map(), obligationBindings: new Map(), revisionCandidates: new Map(), recoveries: new Map(), reviews: new Map(), publications: new Map(), pendingRuns: new Map(), pendingPublications: new Map(), technicalRecoveries: new Map() };
}
/**
 * Copy-on-write contract index.
 *
 * The reducer used to deep-clone the whole index on every contract event,
 * which dominated the projection cost. It now copies every map, so a later
 * revision can never mutate an earlier one, and shares the stored records:
 * a record is replaced by a new one, never rewritten in place. No code in
 * this repository rewrites a contract index record in place, and the golden
 * digests in tests/domain/contract-projection-golden.test.ts pin the projected
 * content of a replayed event sequence.
 */
function copyIndex(index) {
    return {
        ...index,
        revisionRequests: new Map(index.revisionRequests),
        planProposals: new Map(index.planProposals),
        planAdoptions: new Map(index.planAdoptions),
        revisionApprovals: new Map(index.revisionApprovals),
        policies: new Map(index.policies),
        plans: new Map(index.plans),
        approvals: new Map(index.approvals),
        policyApprovals: new Map(index.policyApprovals),
        active: new Map(index.active),
        runs: new Map(index.runs),
        assessments: new Map(index.assessments),
        docsVerifications: new Map(index.docsVerifications),
        consumedApprovals: new Map(index.consumedApprovals),
        failureLedger: new Map(index.failureLedger),
        budgetLimits: new Map(index.budgetLimits),
        obligationBindings: new Map(index.obligationBindings),
        revisionCandidates: new Map(index.revisionCandidates),
        recoveries: new Map(index.recoveries),
        reviews: new Map(index.reviews),
        publications: new Map(index.publications),
        pendingRuns: new Map(index.pendingRuns),
        pendingPublications: new Map(index.pendingPublications),
        technicalRecoveries: new Map(index.technicalRecoveries),
    };
}
function exact(value, keys) {
    if (Object.keys(value).sort().join(',') !== keys.split(',').sort().join(','))
        throw new Error('Unexpected contract fields');
}
function requireValid(valid) { if (!valid)
    throw new Error('Invalid contract event'); }
function consumedApprovalMatches(index, id, receipt = index.approvals.get(id)) {
    return !!receipt && receipt.id === id && index.consumedApprovals.get(id) === canonicalDigest(receipt);
}
// Caller authorization belongs to the service; this reducer checks immutable associations.
export function applyContractEvent(index, event, historicalDebit = false) {
    canonicalDigest(event);
    if (event.type === 'contract/docs-verified') {
        exact(event, 'type,chainId,verification');
        const verification = event.verification;
        exact(verification, 'id,chainId,taskId,sessionId,policyRef,planRef,itemId,category,changedFiles,approvedFiles,expectedAssertions,commitHash,baseSha,evidenceRefs,explanation');
        const text = (value) => typeof value === 'string' && value.trim().length > 0;
        requireValid([verification.id, verification.chainId, verification.taskId, verification.sessionId,
            verification.itemId, verification.commitHash, verification.baseSha, verification.explanation].every(text));
        requireValid(event.chainId === verification.chainId);
        requireValid(['satisfied', 'scope-violation', 'unverifiable'].includes(verification.category));
        requireValid(verification.changedFiles.every(text) && verification.approvedFiles.every(text));
        requireValid(verification.expectedAssertions.every(text));
        requireValid(verification.evidenceRefs.every(text) && new Set(verification.evidenceRefs).size === verification.evidenceRefs.length);
        const active = index.active.get(event.chainId);
        requireValid(!!active && canonicalDigest(active.policyRef) === canonicalDigest(verification.policyRef)
            && canonicalDigest(active.planRef) === canonicalDigest(verification.planRef));
        const plan = index.plans.get(`${verification.planRef.id}:${verification.planRef.revision}`);
        const item = plan?.body.items.find(value => value.id === verification.itemId);
        requireValid(!!plan && !!item && item.method === 'docs-only'
            && canonicalDigest(plan.body.policyRef) === canonicalDigest(verification.policyRef));
        const prior = index.docsVerifications.get(verification.id);
        if (prior) {
            requireValid(canonicalDigest(prior) === canonicalDigest(verification));
            return copyIndex(index);
        }
        const next = copyIndex(index);
        next.docsVerifications.set(verification.id, structuredClone(verification));
        return next;
    }
    if (event.type === 'contract/run-assessed') {
        exact(event, 'type,chainId,assessment');
        const a = event.assessment;
        exact(a, 'id,runId,category,producer,failureObligationIds,authorTaskId,authorSessionId,caseCount,observedFiles,evidenceRefs,explanation');
        const text = (value) => typeof value === 'string' && value.trim().length > 0;
        const strings = (value) => Array.isArray(value) && value.every(text);
        requireValid([event.chainId, a.id, a.runId, a.authorSessionId, a.explanation].every(text));
        requireValid(typeof a.category === 'string' && ['satisfied', 'command-completed', 'true-test-failure', 'expected-red', 'infrastructure', 'zero-tests', 'stale', 'unknown'].includes(a.category));
        requireValid(typeof a.producer === 'string' && ['system-adapter', 'agent-analysis'].includes(a.producer));
        requireValid(a.authorTaskId === null || text(a.authorTaskId));
        requireValid(a.producer !== 'system-adapter' || a.authorTaskId === null);
        requireValid(a.producer !== 'agent-analysis' || text(a.authorTaskId));
        requireValid(a.caseCount === null || (Number.isSafeInteger(a.caseCount) && a.caseCount >= 0));
        requireValid(a.observedFiles === null || strings(a.observedFiles));
        requireValid(strings(a.failureObligationIds) && new Set(a.failureObligationIds).size === a.failureObligationIds.length && Array.isArray(a.evidenceRefs));
        for (const evidence of a.evidenceRefs) {
            exact(evidence, 'id,artifact');
            exact(evidence.artifact, 'path,sha256,mediaType,complete');
            requireValid(text(evidence.id) && text(evidence.artifact.path) && text(evidence.artifact.mediaType) && typeof evidence.artifact.sha256 === 'string' && /^[a-f0-9]{64}$/.test(evidence.artifact.sha256) && typeof evidence.artifact.complete === 'boolean');
        }
        const run = index.runs.get(a.runId);
        requireValid(!!run && run.chainId === event.chainId);
        const scopedPolicy = index.policies.get(`${run.policyRef.id}:${run.policyRef.revision}`);
        const scopedItem = index.plans.get(`${run.planRef.id}:${run.planRef.revision}`)?.body.items.find(value => value.id === run.itemId);
        if (a.category === 'satisfied' && scopedPolicy && scopedItem && verifiedItemScope(scopedItem, scopedPolicy.body)) {
            requireValid(a.producer === 'system-adapter' && a.authorSessionId === run.sessionId && (a.caseCount ?? 0) > 0
                && acceptedVerificationExit(run, a, scopedItem, scopedPolicy.body)
                && run.process.signal === null && !run.process.timedOut && !run.process.aborted && run.process.infrastructureError === null
                && run.stdout.complete && run.stderr.complete && run.before.inputCoverage === 'complete'
                && canonicalDigest(run.before) === canonicalDigest(run.after));
        }
        if (a.category === 'command-completed') {
            const item = index.plans.get(`${run.planRef.id}:${run.planRef.revision}`)?.body.items.find(value => value.id === run.itemId);
            requireValid(item?.verificationType !== 'test' && run.origin !== 'red-capture'
                && run.process.exitCode === 0 && run.process.signal === null && !run.process.timedOut
                && !run.process.aborted && run.process.infrastructureError === null
                && run.stdout.complete && run.stderr.complete && a.producer === 'system-adapter' && a.caseCount === null
                && run.before.inputCoverage === 'complete' && run.after.inputCoverage === 'complete'
                && canonicalDigest(run.before) === canonicalDigest(run.after));
        }
        if (a.category === 'true-test-failure') {
            requireValid((run.origin === 'd-gate' || run.origin === 'dt-recheck') && a.evidenceRefs.length > 0);
            const binding = index.obligationBindings.get(`${event.chainId}:${run.planRef.id}:${run.planRef.revision}:${run.itemId}`);
            requireValid(a.failureObligationIds.length > 0 && a.failureObligationIds.every(id => run.obligationIds.includes(id) && !!binding?.obligationIds.includes(id)));
        }
        else
            requireValid(a.failureObligationIds.length === 0);
        const prior = index.assessments.get(a.id);
        if (prior) {
            requireValid(canonicalDigest(prior) === canonicalDigest(a));
            return copyIndex(index);
        }
        const next = copyIndex(index);
        next.assessments.set(a.id, structuredClone(a));
        return next;
    }
    if (event.type === 'contract/failure-ledger-recorded') {
        exact(event, 'type,chainId,entry');
        const entry = event.entry;
        exact(entry, 'id,chainId,obligationId,runId,action,debitId,assessmentId,basisRefs,correctionApprovalId');
        const text = (value) => typeof value === 'string' && value.trim().length > 0;
        const strings = (value) => Array.isArray(value) && value.every(text);
        requireValid([event.chainId, entry.id, entry.chainId, entry.obligationId, entry.runId, entry.assessmentId].every(text));
        requireValid(event.chainId === entry.chainId && (entry.action === 'debit' || entry.action === 'void'));
        requireValid(Array.isArray(entry.basisRefs) && entry.basisRefs.length > 0 && strings(entry.basisRefs) && new Set(entry.basisRefs).size === entry.basisRefs.length);
        requireValid(entry.correctionApprovalId === null || text(entry.correctionApprovalId));
        const prior = index.failureLedger.get(entry.id);
        if (prior) {
            requireValid(canonicalDigest(prior) === canonicalDigest(entry));
            return copyIndex(index);
        }
        if (entry.action === 'debit') {
            requireValid(entry.debitId === null && entry.correctionApprovalId === null);
            const run = index.runs.get(entry.runId);
            const assessment = index.assessments.get(entry.assessmentId);
            requireValid(!!run && run.id === entry.runId && run.chainId === event.chainId && run.origin === 'd-gate');
            requireValid(run.process.exitCode !== null && run.process.exitCode !== 0 && run.process.signal === null && !run.process.timedOut && !run.process.aborted && run.process.infrastructureError === null);
            requireValid(canonicalDigest(run.before) === canonicalDigest(run.after) && run.before.inputCoverage === 'complete' && run.before.inputs.every(input => input.complete));
            const active = index.active.get(event.chainId);
            requireValid(historicalDebit || (!!active && canonicalDigest(active.policyRef) === canonicalDigest(run.policyRef) && canonicalDigest(active.planRef) === canonicalDigest(run.planRef)));
            const plan = index.plans.get(`${run.planRef.id}:${run.planRef.revision}`);
            const item = plan?.body.items.find(value => value.id === run.itemId);
            requireValid(!!plan && canonicalDigest(plan.ref) === canonicalDigest(run.planRef) && canonicalDigest(plan.body.policyRef) === canonicalDigest(run.policyRef));
            requireValid(!!item && item.method === 'automated' && canonicalDigest(item.obligationIds) === canonicalDigest(run.obligationIds));
            requireValid(!!assessment && assessment.id === entry.assessmentId && assessment.runId === run.id && assessment.category === 'true-test-failure' && assessment.caseCount !== 0);
            requireValid(assessment.failureObligationIds.length > 0 && new Set(assessment.failureObligationIds).size === assessment.failureObligationIds.length);
            const binding = index.obligationBindings.get(`${event.chainId}:${run.planRef.id}:${run.planRef.revision}:${run.itemId}`);
            requireValid(!!binding && binding.itemId === run.itemId && binding.basisRefs.length > 0 && binding.basisRefs.every(text));
            requireValid(assessment.failureObligationIds.every(id => run.obligationIds.includes(id) && binding.obligationIds.includes(id)));
            requireValid(run.obligationIds.includes(entry.obligationId) && assessment.failureObligationIds.includes(entry.obligationId));
            requireValid(assessment.evidenceRefs.length > 0);
            requireValid(new Set(assessment.evidenceRefs.map(value => value.id)).size === assessment.evidenceRefs.length);
            const evidenceById = new Map(assessment.evidenceRefs.map(value => [value.id, value]));
            requireValid(entry.basisRefs.every(ref => evidenceById.get(ref)?.artifact.complete === true));
            const limit = index.budgetLimits.get(`${event.chainId}:${entry.obligationId}`);
            requireValid(Number.isSafeInteger(limit) && limit > 0);
            requireValid(![...index.failureLedger.values()].some(value => value.action === 'debit' && value.chainId === event.chainId && value.obligationId === entry.obligationId && value.runId === run.id));
            // Producer/task/session fields preserve provenance only; the service must authenticate the actual caller and current workspace.
            const next = copyIndex(index);
            next.failureLedger.set(entry.id, structuredClone(entry));
            return next;
        }
        requireValid(entry.debitId !== null && text(entry.debitId));
        const debit = index.failureLedger.get(entry.debitId);
        requireValid(!!debit && debit.id === entry.debitId && debit.action === 'debit' && debit.debitId === null);
        requireValid(debit.chainId === event.chainId && debit.obligationId === entry.obligationId);
        requireValid(![...index.failureLedger.values()].some(value => value.action === 'void' && value.debitId === entry.debitId));
        if (entry.correctionApprovalId !== null) {
            const approval = index.approvals.get(entry.correctionApprovalId);
            requireValid(!!approval && approval.id === entry.correctionApprovalId && consumedApprovalMatches(index, approval.id, approval));
            requireValid(approval.decision === 'approved' && approval.source === 'userQuestions');
            if (approval.context.kind !== 'budget-correction')
                throw new Error('Invalid budget-correction context');
            requireValid(approval.context.chainId === event.chainId && approval.context.obligationId === entry.obligationId && approval.context.debitIds.includes(entry.debitId));
        }
        // A null approval ID is only the deterministic-correction projection shape. It does not authenticate an actor or justify a semantic override.
        const next = copyIndex(index);
        next.failureLedger.set(entry.id, structuredClone(entry));
        return next;
    }
    if (event.type === 'contract/run-recorded' || event.type === 'contract/run-reconciled') {
        const reconciled = event.type === 'contract/run-reconciled';
        exact(event, 'type,chainId,run' + (reconciled ? ',reconciliation' : ''));
        const run = event.run;
        exact(run, 'id,requestId,chainId,taskId,sessionId,policyRef,planRef,itemId,obligationIds,origin,argv,cwd,before,after,startedAt,endedAt,process,stdout,stderr');
        const text = (value) => typeof value === 'string' && value.trim().length > 0;
        const same = (a, b) => canonicalDigest(a) === canonicalDigest(b);
        requireValid([run.id, run.requestId, run.chainId, run.taskId, run.sessionId].every(text) && event.chainId === run.chainId);
        const prior = index.runs.get(run.id);
        if (prior) {
            requireValid(same(prior, run));
            return copyIndex(index);
        }
        requireValid(![...index.runs.values()].some(value => value.requestId === run.requestId));
        const pending = index.pendingRuns.get(run.requestId);
        requireValid(!!pending && (reconciled ? pending.state === 'interrupted' : pending.state === 'running'));
        const resolved = pending.request;
        const request = resolved.request;
        requireValid(run.chainId === request.chainId && run.taskId === request.taskId && run.itemId === request.itemId && run.origin === request.origin);
        requireValid(same(run.policyRef, request.expectedPolicyRef) && same(run.planRef, request.expectedPlanRef) && same(run.argv, resolved.argv) && run.cwd === resolved.cwd && same(run.before, pending.before));
        const plan = [...index.plans.values()].find(value => same(value.ref, run.planRef));
        const item = plan?.body.items.find(value => value.id === run.itemId);
        requireValid(!!item && same(run.obligationIds, item.obligationIds));
        const after = run.after;
        exact(after, 'repo,worktreeDir,branch,headSha,inputDigest,inputs,inputCoverage');
        requireValid(same(after.repo, run.before.repo) && after.worktreeDir === run.before.worktreeDir && after.branch === run.before.branch);
        requireValid((after.headSha === null || text(after.headSha)) && typeof after.inputDigest === 'string' && /^[a-f0-9]{64}$/.test(after.inputDigest) && ['complete', 'partial'].includes(after.inputCoverage) && Array.isArray(after.inputs));
        for (const artifact of [run.stdout, run.stderr, ...after.inputs]) {
            exact(artifact, 'path,sha256,mediaType,complete');
            requireValid(text(artifact.path) && text(artifact.mediaType) && typeof artifact.sha256 === 'string' && /^[a-f0-9]{64}$/.test(artifact.sha256) && typeof artifact.complete === 'boolean');
        }
        requireValid(Number.isFinite(run.startedAt) && run.startedAt >= pending.requestedAt && Number.isFinite(run.endedAt) && run.endedAt >= run.startedAt);
        exact(run.process, 'exitCode,signal,timedOut,aborted,infrastructureError');
        requireValid((run.process.exitCode === null || Number.isSafeInteger(run.process.exitCode)) && [run.process.signal, run.process.infrastructureError].every(value => value === null || text(value)) && typeof run.process.timedOut === 'boolean' && typeof run.process.aborted === 'boolean');
        if (reconciled) {
            const reconciliation = event.reconciliation;
            exact(reconciliation, 'requestId,runtimeIdentity,windowIds,runId,source,evidence,observedAt');
            // The pure projection proves event shape and original pending/request binding;
            // the service-side reconciliation entry re-checks current runtime projection identity.
            requireValid(reconciliation.requestId === run.requestId && reconciliation.runId === run.id);
            requireValid((reconciliation.source === 'host-result' || reconciliation.source === 'host-observation-lost')
                && Number.isSafeInteger(reconciliation.observedAt)
                && reconciliation.observedAt >= run.startedAt && reconciliation.observedAt <= run.endedAt + 5);
            requireValid(reconciliation.runtimeIdentity.target.kind === 'task');
            requireValid(Array.isArray(reconciliation.windowIds) && (run.origin === 'dt-recheck' ? reconciliation.windowIds.length === 0 : reconciliation.windowIds.length > 0)
                && reconciliation.windowIds.every(id => text(id)));
            requireValid(Array.isArray(reconciliation.evidence) && reconciliation.evidence.length === 2
                && new Set(reconciliation.evidence.map(evidence => evidence.id)).size === 2
                && reconciliation.evidence.every(evidence => {
                    exact(evidence, 'id,kind,artifact');
                    return ['stdout', 'stderr'].includes(evidence.kind)
                        && same(evidence.artifact, evidence.kind === 'stdout' ? run.stdout : run.stderr);
                }));
        }
        // Pending intent remains historical; the durable run identifies completion by requestId.
        const next = copyIndex(index);
        next.runs.set(run.id, structuredClone(run));
        return next;
    }
    if (event.type === 'contract/run-requested' || event.type === 'contract/run-checkpoint') {
        const checkpoint = event.type === 'contract/run-checkpoint';
        exact(event, checkpoint ? 'type,chainId,pending' : 'type,chainId,request,before,requestedAt,effectiveTimeoutMs');
        const pending = event.type === 'contract/run-checkpoint' ? event.pending : { request: event.request, before: event.before, requestedAt: event.requestedAt, effectiveTimeoutMs: event.effectiveTimeoutMs, state: 'requested' };
        exact(pending, 'request,before,requestedAt,effectiveTimeoutMs,state');
        const resolved = pending.request;
        const request = resolved.request;
        const text = (value) => typeof value === 'string' && value.trim().length > 0;
        const digest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
        const strings = (value) => Array.isArray(value) && value.every(text);
        exact(resolved, Object.hasOwn(resolved, 'runner')
            ? 'request,argv,cwd,command,sourceArtifacts,selectedFiles,environmentRef,runner'
            : 'request,argv,cwd,command,sourceArtifacts,selectedFiles,environmentRef');
        if (Object.hasOwn(resolved, 'runner'))
            requireValid(text(resolved.runner) && Object.hasOwn(request, 'methodSourceRef'));
        exact(request, Object.hasOwn(request, 'methodSourceRef')
            ? 'requestId,chainId,taskId,itemId,origin,expectedPolicyRef,expectedPlanRef,selectedFiles,methodSourceRef'
            : 'requestId,chainId,taskId,itemId,origin,expectedPolicyRef,expectedPlanRef,selectedFiles');
        requireValid([request.requestId, request.chainId, request.taskId, request.itemId, resolved.cwd, resolved.command].every(text));
        requireValid(event.chainId === request.chainId && ['d-gate', 'red-capture', 'dt-recheck'].includes(request.origin));
        if (Object.hasOwn(request, 'methodSourceRef')) {
            requireValid(validProjectMethodSourceRef(request.methodSourceRef));
        }
        for (const ref of [request.expectedPolicyRef, request.expectedPlanRef]) {
            exact(ref, 'id,revision,digest');
            requireValid(text(ref.id) && Number.isSafeInteger(ref.revision) && ref.revision > 0 && digest(ref.digest));
        }
        requireValid(strings(resolved.argv) && resolved.argv.length > 0 && strings(resolved.selectedFiles) && strings(request.selectedFiles));
        requireValid(Array.isArray(resolved.sourceArtifacts) && Array.isArray(pending.before.inputs));
        for (const artifact of [...resolved.sourceArtifacts, resolved.environmentRef, ...pending.before.inputs]) {
            exact(artifact, 'path,sha256,mediaType,complete');
            requireValid(text(artifact.path) && text(artifact.mediaType) && digest(artifact.sha256) && typeof artifact.complete === 'boolean');
        }
        const before = pending.before;
        exact(before, 'repo,worktreeDir,branch,headSha,inputDigest,inputs,inputCoverage');
        exact(before.repo, ['repoDir', 'commonGitDir', 'baselineSha', 'targetBranch',
            ...['baseBranch', 'mergeTarget', 'executionDir', 'executionMode', 'worktreeName'].filter(key => Object.hasOwn(before.repo, key))].join(','));
        requireValid([before.worktreeDir, before.branch, before.repo.repoDir, before.repo.targetBranch].every(text) && digest(before.inputDigest));
        requireValid([before.headSha, before.repo.commonGitDir, before.repo.baselineSha].every(value => value === null || text(value)) && ['complete', 'partial'].includes(before.inputCoverage));
        requireValid(Number.isFinite(pending.requestedAt) && pending.requestedAt >= 0 && Number.isSafeInteger(pending.effectiveTimeoutMs) && pending.effectiveTimeoutMs > 0);
        requireValid(['requested', 'running', 'interrupted'].includes(pending.state));
        const prior = index.pendingRuns.get(request.requestId);
        if (prior) {
            requireValid(canonicalDigest({ ...prior, state: 'requested' }) === canonicalDigest({ ...pending, state: 'requested' }));
            if (!checkpoint || prior.state === pending.state)
                return copyIndex(index);
            requireValid(![...index.runs.values()].some(run => run.requestId === request.requestId));
            requireValid((prior.state === 'requested' && ['running', 'interrupted'].includes(pending.state)) || (prior.state === 'running' && pending.state === 'interrupted'));
        }
        else {
            requireValid(!checkpoint);
            const active = index.active.get(event.chainId);
            requireValid(!!active && canonicalDigest(active.policyRef) === canonicalDigest(request.expectedPolicyRef) && canonicalDigest(active.planRef) === canonicalDigest(request.expectedPlanRef));
            const policy = [...index.policies.values()].find(value => canonicalDigest(value.ref) === canonicalDigest(request.expectedPolicyRef));
            const plan = [...index.plans.values()].find(value => canonicalDigest(value.ref) === canonicalDigest(request.expectedPlanRef));
            const requestedItem = plan?.body.items.find(item => item.id === request.itemId);
            const expectedRepo = policy ? approvedRepoBindings(policy.body)[requestedItem?.repoIndex ?? 0] : undefined;
            requireValid(!!policy && !!plan && !!requestedItem && requestedItem.method === 'automated' && !!expectedRepo && canonicalDigest(expectedRepo) === canonicalDigest(before.repo) && canonicalDigest(plan.body.policyRef) === canonicalDigest(policy.ref));
            if (Object.hasOwn(request, 'methodSourceRef')) {
                requireValid(policy.sourceRefs.includes(request.methodSourceRef)
                    && policy.body.runnerConstraints.some((_, index) => policy.body.runnerConstraintKinds?.[index] === 'project-recommendation'));
            }
        }
        const next = copyIndex(index);
        next.pendingRuns.set(request.requestId, structuredClone(pending));
        return next;
    }
    if (event.type === 'contract/revision-requested') {
        exact(event, 'type,chainId,taskId,candidate,oldRefs,codeDigest');
        const candidate = event.candidate;
        exact(candidate, 'id,ref,artifact,requestingTaskId,policyRef,planRef,codeDigest');
        exact(event.oldRefs, 'policyRef,planRef');
        const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
        const digest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
        for (const ref of [candidate.ref, candidate.policyRef, candidate.planRef, event.oldRefs.policyRef, event.oldRefs.planRef]) {
            exact(ref, 'id,revision,digest');
            requireValid(nonempty(ref.id) && Number.isSafeInteger(ref.revision) && ref.revision > 0 && digest(ref.digest));
        }
        exact(candidate.artifact, 'path,sha256,mediaType,complete');
        requireValid(nonempty(event.chainId) && nonempty(event.taskId) && nonempty(candidate.id));
        requireValid(nonempty(candidate.artifact.path) && nonempty(candidate.artifact.mediaType) && digest(candidate.artifact.sha256) && candidate.artifact.complete === true);
        requireValid(digest(event.codeDigest) && candidate.codeDigest === event.codeDigest && candidate.requestingTaskId === event.taskId);
        requireValid(canonicalDigest(candidate.policyRef) === canonicalDigest(event.oldRefs.policyRef) && canonicalDigest(candidate.planRef) === canonicalDigest(event.oldRefs.planRef));
        const prior = index.revisionRequests.get(candidate.id);
        if (prior) {
            requireValid(canonicalDigest(prior) === canonicalDigest(event));
            return copyIndex(index);
        }
        const active = index.active.get(event.chainId);
        requireValid(!!active && canonicalDigest(active) === canonicalDigest(event.oldRefs));
        requireValid(!index.revisionCandidates.has(candidate.id));
        requireValid(![...index.revisionCandidates.values()].some(value => value.ref.id === candidate.ref.id && value.ref.revision === candidate.ref.revision));
        const next = copyIndex(index);
        next.revisionRequests.set(candidate.id, structuredClone(event));
        next.revisionCandidates.set(candidate.id, structuredClone(candidate));
        return next;
    }
    if (event.type === 'contract/plan-proposed') {
        exact(event, 'type,chainId,plan,producerTaskId');
        const active = index.active.get(event.chainId);
        const plan = event.plan;
        exact(plan, 'ref,body,previous,sourceRefs');
        exact(plan.ref, 'id,revision,digest');
        requireValid(typeof plan.ref.id === 'string' && plan.ref.id.length > 0 && Number.isSafeInteger(plan.ref.revision) && plan.ref.revision > 0 && typeof plan.ref.digest === 'string' && /^[a-f0-9]{64}$/.test(plan.ref.digest));
        const key = `${plan.ref.id}:${plan.ref.revision}`;
        const identity = index.planProposals.get(key);
        if (identity) {
            requireValid(canonicalDigest(identity) === canonicalDigest(event));
            return copyIndex(index);
        }
        requireValid(!!active && typeof event.producerTaskId === 'string' && event.producerTaskId.trim().length > 0);
        const policy = index.policies.get(`${plan.body.policyRef.id}:${plan.body.policyRef.revision}`);
        const current = canonicalDigest(plan.body.policyRef) === canonicalDigest(active.policyRef);
        const amendment = !!policy && policy.sourceRefs.some(id => { const receipt = index.approvals.get(id); return receipt?.context.kind === 'amendment' && receipt.context.chainId === event.chainId && !index.consumedApprovals.has(id) && canonicalDigest({ policyRef: receipt.context.policyRef, planRef: receipt.context.planRef }) === canonicalDigest(active); });
        requireValid(!!policy && canonicalDigest(policy.ref) === canonicalDigest(plan.body.policyRef) && (current || amendment));
        requireValid(typeof plan.ref.id === 'string' && plan.ref.id.length > 0 && Number.isInteger(plan.ref.revision) && plan.ref.revision > 0);
        requireValid(canonicalDigest(plan.body) === plan.ref.digest && validatePlan(plan.body, policy).ok);
        requireValid(Array.isArray(plan.sourceRefs) && plan.sourceRefs.length > 0 && plan.sourceRefs.every(value => typeof value === 'string' && value.length > 0));
        if (plan.previous === null)
            requireValid(plan.ref.revision === 1);
        else {
            exact(plan.previous, 'id,revision,digest');
            const previous = index.plans.get(`${plan.previous.id}:${plan.previous.revision}`);
            requireValid(!!previous && canonicalDigest(previous.ref) === canonicalDigest(plan.previous) && plan.ref.id === plan.previous.id && plan.ref.revision === plan.previous.revision + 1);
        }
        const old = index.plans.get(key);
        if (old)
            requireValid(canonicalDigest(old) === canonicalDigest(plan));
        const next = copyIndex(index);
        next.plans.set(key, structuredClone(plan));
        next.planProposals.set(key, structuredClone(event));
        return next;
    }
    if (event.type === 'contract/revision-approved') {
        exact(event, 'type,chainId,candidateRef,approval,newPolicyRef,newPlanRef');
        for (const ref of [event.candidateRef, event.newPolicyRef, event.newPlanRef])
            exact(ref, 'id,revision,digest');
        const receipt = event.approval;
        exact(receipt, 'id,requestId,candidateDigest,context,decision,source,answeredAt');
        requireValid(receipt.context.kind === 'amendment');
        if (receipt.context.kind !== 'amendment')
            throw new Error('Invalid amendment context');
        exact(receipt.context, 'kind,chainId,taskId,policyRef,planRef,codeDigest');
        const request = [...index.revisionRequests.values()].find(value => value.chainId === event.chainId && canonicalDigest(value.candidate.ref) === canonicalDigest(event.candidateRef));
        requireValid(!!request);
        requireValid(canonicalDigest(receipt.context) === canonicalDigest({ kind: 'amendment', chainId: event.chainId, taskId: request.taskId, ...request.oldRefs, codeDigest: request.codeDigest }));
        requireValid(receipt.candidateDigest === event.candidateRef.digest && receipt.source === 'userQuestions' && receipt.decision === 'approved' && Number.isFinite(receipt.answeredAt) && receipt.answeredAt >= 0);
        requireValid([receipt.id, receipt.requestId].every(value => typeof value === 'string' && value.trim().length > 0));
        const binding = { chainId: event.chainId, candidateRef: event.candidateRef, approvalId: receipt.id, newPolicyRef: event.newPolicyRef, newPlanRef: event.newPlanRef };
        const prior = index.revisionApprovals.get(request.candidate.id);
        if (prior) {
            requireValid(canonicalDigest(prior) === canonicalDigest(binding) && canonicalDigest(index.approvals.get(receipt.id)) === canonicalDigest(receipt) && consumedApprovalMatches(index, receipt.id, receipt));
            return copyIndex(index);
        }
        requireValid(canonicalDigest(index.active.get(event.chainId)) === canonicalDigest(request.oldRefs));
        requireValid(!index.consumedApprovals.has(receipt.id));
        const stored = index.approvals.get(receipt.id);
        if (stored)
            requireValid(canonicalDigest(stored) === canonicalDigest(receipt));
        requireValid(![...index.approvals.values()].some(value => value.id !== receipt.id && value.requestId === receipt.requestId));
        const plan = index.planProposals.get(`${event.newPlanRef.id}:${event.newPlanRef.revision}`);
        requireValid(!!plan && plan.chainId === event.chainId && canonicalDigest(plan.plan.ref) === canonicalDigest(event.newPlanRef) && canonicalDigest(plan.plan.body.policyRef) === canonicalDigest(event.newPolicyRef));
        requireValid(canonicalDigest(plan.plan.previous) === canonicalDigest(request.oldRefs.planRef));
        const policy = index.policies.get(`${event.newPolicyRef.id}:${event.newPolicyRef.revision}`);
        requireValid(!!policy && canonicalDigest(policy.ref) === canonicalDigest(event.newPolicyRef));
        if (canonicalDigest(event.newPolicyRef) !== canonicalDigest(request.oldRefs.policyRef))
            requireValid(canonicalDigest(policy.previous) === canonicalDigest(request.oldRefs.policyRef) && policy.sourceRefs.includes(receipt.id) && !!stored);
        const next = copyIndex(index);
        next.approvals.set(receipt.id, structuredClone(receipt));
        next.consumedApprovals.set(receipt.id, canonicalDigest(receipt));
        next.revisionApprovals.set(request.candidate.id, structuredClone(binding));
        return next;
    }
    if (event.type === 'contract/failure-correction-approved') {
        exact(event, 'type,chainId,approval,debitIds');
        const approval = event.approval;
        exact(approval, 'id,requestId,candidateDigest,context,decision,source,answeredAt');
        requireValid(approval.context.kind === 'budget-correction');
        if (approval.context.kind !== 'budget-correction')
            throw new Error('Invalid budget-correction context');
        const context = approval.context;
        exact(context, 'kind,chainId,obligationId,debitIds');
        const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
        const digest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
        const stringList = (value) => Array.isArray(value) && value.every(nonempty);
        requireValid([event.chainId, context.chainId, context.obligationId, approval.id, approval.requestId].every(nonempty));
        requireValid(context.chainId === event.chainId);
        requireValid(stringList(event.debitIds) && event.debitIds.length > 0 && new Set(event.debitIds).size === event.debitIds.length);
        requireValid(stringList(context.debitIds) && canonicalDigest(context.debitIds) === canonicalDigest(event.debitIds));
        requireValid(digest(approval.candidateDigest));
        requireValid(approval.decision === 'approved' && approval.source === 'userQuestions' && Number.isFinite(approval.answeredAt) && approval.answeredAt >= 0);
        const prior = index.approvals.get(approval.id);
        if (prior) {
            requireValid(canonicalDigest(prior) === canonicalDigest(approval) && consumedApprovalMatches(index, approval.id, approval));
            return copyIndex(index);
        }
        requireValid(!index.consumedApprovals.has(approval.id));
        requireValid(![...index.approvals.values()].some(value => value.id === approval.id || value.requestId === approval.requestId));
        const voided = new Set([...index.failureLedger.values()].filter(value => value.action === 'void').map(value => value.debitId));
        for (const debitId of event.debitIds) {
            const debit = index.failureLedger.get(debitId);
            requireValid(!!debit && debit.id === debitId && debit.action === 'debit' && debit.debitId === null);
            requireValid(debit.chainId === event.chainId && debit.obligationId === context.obligationId && !voided.has(debitId));
            const run = index.runs.get(debit.runId);
            const assessment = index.assessments.get(debit.assessmentId);
            requireValid(!!run && run.id === debit.runId && run.chainId === event.chainId && run.origin === 'd-gate');
            requireValid(!!assessment && assessment.id === debit.assessmentId && assessment.runId === run.id && assessment.category === 'true-test-failure');
            const binding = index.obligationBindings.get(`${event.chainId}:${run.planRef.id}:${run.planRef.revision}:${run.itemId}`);
            requireValid(!!binding && binding.itemId === run.itemId && Array.isArray(binding.obligationIds) && Array.isArray(binding.basisRefs) && binding.basisRefs.length > 0 && binding.basisRefs.every(nonempty));
            requireValid(assessment.failureObligationIds.length > 0 && assessment.failureObligationIds.every(id => run.obligationIds.includes(id) && binding.obligationIds.includes(id)));
            requireValid(run.obligationIds.includes(context.obligationId) && assessment.failureObligationIds.includes(context.obligationId) && assessment.evidenceRefs.length > 0);
        }
        const selectedDebits = new Set(event.debitIds);
        requireValid(![...index.approvals.values()].some(value => value.context.kind === 'budget-correction' && value.context.chainId === event.chainId && value.context.obligationId === context.obligationId && value.context.debitIds.some(id => selectedDebits.has(id))));
        const next = copyIndex(index);
        next.approvals.set(approval.id, structuredClone(approval));
        next.consumedApprovals.set(approval.id, canonicalDigest(approval));
        return next;
    }
    if (event.type === 'contract/plan-adopted') {
        exact(event, 'type,chainId,planRef,expectedPolicyRef,expectedPlanRef,basisRefs,budgetSnapshot,obligationBindings');
        exact(event.planRef, 'id,revision,digest');
        exact(event.expectedPolicyRef, 'id,revision,digest');
        if (event.expectedPlanRef !== null)
            exact(event.expectedPlanRef, 'id,revision,digest');
        const proposalKey = `${event.planRef.id}:${event.planRef.revision}`;
        const proposal = index.planProposals.get(proposalKey);
        requireValid(!!proposal && proposal.chainId === event.chainId && canonicalDigest(proposal.plan.ref) === canonicalDigest(event.planRef));
        const adoptionKey = JSON.stringify([event.chainId, event.planRef.id, event.planRef.revision]);
        const priorAdoption = index.planAdoptions.get(adoptionKey);
        if (priorAdoption) {
            requireValid(canonicalDigest(priorAdoption) === canonicalDigest(event));
            return copyIndex(index);
        }
        const active = index.active.get(event.chainId);
        const plan = index.plans.get(`${event.planRef.id}:${event.planRef.revision}`);
        requireValid(!!active && !!plan && canonicalDigest(plan.ref) === canonicalDigest(event.planRef));
        requireValid(canonicalDigest(active.policyRef) === canonicalDigest(event.expectedPolicyRef));
        const revision = [...index.revisionApprovals.values()].find(value => value.chainId === event.chainId && canonicalDigest(value.newPlanRef) === canonicalDigest(event.planRef) && canonicalDigest(value.newPolicyRef) === canonicalDigest(plan.body.policyRef));
        if (plan.previous !== null) {
            requireValid(!!revision);
            const receipt = index.approvals.get(revision.approvalId);
            requireValid(!!receipt && consumedApprovalMatches(index, receipt.id, receipt) && receipt.context.kind === 'amendment');
            if (receipt.context.kind === 'amendment')
                requireValid(canonicalDigest(active) === canonicalDigest({ policyRef: receipt.context.policyRef, planRef: receipt.context.planRef }));
        }
        else
            requireValid(active.planRef === null && canonicalDigest(plan.body.policyRef) === canonicalDigest(active.policyRef));
        requireValid(Array.isArray(event.basisRefs) && event.basisRefs.length > 0 && event.basisRefs.every(value => typeof value === 'string' && value.length > 0));
        const replay = canonicalDigest(active.planRef) === canonicalDigest(event.planRef);
        if (!replay)
            requireValid(canonicalDigest(active.planRef) === canonicalDigest(event.expectedPlanRef));
        requireValid(Array.isArray(event.obligationBindings) && event.obligationBindings.length === plan.body.items.length);
        requireValid(new Set(event.obligationBindings.map(value => value.itemId)).size === event.obligationBindings.length);
        const obligations = new Set(plan.body.items.flatMap(item => [...item.obligationIds]));
        requireValid(event.budgetSnapshot !== null && typeof event.budgetSnapshot === 'object' && !Array.isArray(event.budgetSnapshot));
        requireValid(Object.keys(event.budgetSnapshot).length === obligations.size && Object.entries(event.budgetSnapshot).every(([id, limit]) => obligations.has(id) && Number.isSafeInteger(limit) && limit > 0));
        const next = copyIndex(index);
        for (const binding of event.obligationBindings) {
            exact(binding, 'itemId,obligationIds,basisRefs');
            const item = plan.body.items.find(value => value.id === binding.itemId);
            requireValid(!!item && canonicalDigest(item.obligationIds) === canonicalDigest(binding.obligationIds));
            requireValid(Array.isArray(binding.basisRefs) && binding.basisRefs.length > 0 && binding.basisRefs.every(value => typeof value === 'string' && value.length > 0));
            const key = `${event.chainId}:${event.planRef.id}:${event.planRef.revision}:${binding.itemId}`;
            const old = index.obligationBindings.get(key);
            if (old)
                requireValid(canonicalDigest(old) === canonicalDigest(binding));
            else
                requireValid(!replay);
            next.obligationBindings.set(key, structuredClone(binding));
        }
        for (const [id, limit] of Object.entries(event.budgetSnapshot)) {
            const key = `${event.chainId}:${id}`;
            const old = index.budgetLimits.get(key);
            if (old !== undefined)
                requireValid(old === limit);
            else
                requireValid(!replay);
            next.budgetLimits.set(key, limit);
        }
        next.planAdoptions.set(adoptionKey, structuredClone(event));
        next.active.set(event.chainId, { policyRef: structuredClone(plan.body.policyRef), planRef: structuredClone(event.planRef) });
        return next;
    }
    if (event.type === 'contract/technical-recovery-recorded') {
        exact(event, 'type,chainId,recovery');
        const recovery = event.recovery;
        exact(recovery, 'rootId,taskId,operation,attempt,limit,progressDigest,state,basisRefs,lastErrorRef');
        const reference = (value) => typeof value === 'string'
            && value.length > 0 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
        requireValid(reference(event.chainId) && reference(recovery.rootId) && reference(recovery.taskId));
        requireValid(['execution', 'publication', 'delegation', 'review-engine'].includes(recovery.operation));
        requireValid(['pending', 'recovered', 'exhausted'].includes(recovery.state));
        requireValid(Number.isSafeInteger(recovery.attempt) && recovery.attempt > 0);
        requireValid(Number.isSafeInteger(recovery.limit) && recovery.limit > 0 && recovery.attempt <= recovery.limit);
        requireValid(typeof recovery.progressDigest === 'string' && /^[a-f0-9]{64}$/.test(recovery.progressDigest));
        requireValid(Array.isArray(recovery.basisRefs) && recovery.basisRefs.length > 0
            && recovery.basisRefs.every(reference) && new Set(recovery.basisRefs).size === recovery.basisRefs.length);
        requireValid(recovery.lastErrorRef === null || reference(recovery.lastErrorRef));
        requireValid(recovery.state !== 'exhausted' || (recovery.attempt === recovery.limit && recovery.lastErrorRef !== null));
        const previous = index.technicalRecoveries.get(recovery.rootId);
        if (previous) {
            if (canonicalDigest(previous) === canonicalDigest(recovery))
                return copyIndex(index);
            requireValid(previous.rootId === recovery.rootId && previous.operation === recovery.operation && previous.limit === recovery.limit);
            if (previous.progressDigest !== recovery.progressDigest) {
                // Service must derive this digest from newly verified facts/capabilities; the pure reducer can only enforce its shape and transition.
                requireValid(previous.state !== 'pending' && recovery.state === 'pending' && recovery.attempt === 1);
            }
            else {
                requireValid(previous.state === 'pending');
                if (recovery.attempt === previous.attempt) {
                    requireValid(recovery.state === 'recovered'
                        || (recovery.state === 'exhausted' && recovery.attempt === recovery.limit));
                }
                else {
                    requireValid(previous.attempt < previous.limit && recovery.attempt === previous.attempt + 1
                        && recovery.state === 'pending' && recovery.lastErrorRef !== null);
                }
            }
        }
        else {
            requireValid(recovery.attempt === 1 && recovery.state === 'pending');
        }
        const next = copyIndex(index);
        next.technicalRecoveries.set(recovery.rootId, structuredClone(recovery));
        return next;
    }
    if (event.type === 'contract/recovery-checkpoint') {
        exact(event, 'type,chainId,checkpoint');
        const checkpoint = event.checkpoint;
        exact(checkpoint, 'requestId,taskId,step,candidateRef,errorRef');
        const reference = (value) => typeof value === 'string'
            && value.length > 0 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
        const digest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
        requireValid(reference(event.chainId) && reference(checkpoint.requestId) && reference(checkpoint.taskId));
        exact(checkpoint.candidateRef, 'id,revision,digest');
        requireValid(reference(checkpoint.candidateRef.id) && Number.isSafeInteger(checkpoint.candidateRef.revision)
            && checkpoint.candidateRef.revision > 0 && digest(checkpoint.candidateRef.digest));
        requireValid(['requested', 'approved', 'rebound', 'ready', 'activated', 'activation-failed'].includes(checkpoint.step));
        requireValid(checkpoint.step === 'activation-failed' ? reference(checkpoint.errorRef) : checkpoint.errorRef === null);
        const requests = [...index.revisionRequests.values()].filter(value => value.chainId === event.chainId
            && value.taskId === checkpoint.taskId && canonicalDigest(value.candidate.ref) === canonicalDigest(checkpoint.candidateRef));
        requireValid(requests.length === 1);
        const request = requests[0];
        const candidate = index.revisionCandidates.get(request.candidate.id);
        requireValid(!!candidate && canonicalDigest(candidate) === canonicalDigest(request.candidate)
            && candidate.requestingTaskId === request.taskId);
        const previous = index.recoveries.get(checkpoint.requestId);
        if (previous) {
            if (canonicalDigest(previous) === canonicalDigest(checkpoint))
                return copyIndex(index);
            requireValid(previous.taskId === checkpoint.taskId
                && canonicalDigest(previous.candidateRef) === canonicalDigest(checkpoint.candidateRef));
            const nextStep = {
                requested: ['approved'], approved: ['rebound'], rebound: ['ready'],
                ready: ['activated', 'activation-failed'], activated: [], 'activation-failed': [],
            };
            requireValid(nextStep[previous.step]?.includes(checkpoint.step) === true);
        }
        else
            requireValid(checkpoint.step === 'requested');
        const binding = checkpoint.step === 'requested' ? undefined : index.revisionApprovals.get(request.candidate.id);
        if (checkpoint.step !== 'requested') {
            if (!binding)
                throw new Error('Invalid contract event');
            exact(binding, 'chainId,candidateRef,approvalId,newPolicyRef,newPlanRef');
            requireValid(binding.chainId === event.chainId && reference(binding.approvalId)
                && canonicalDigest(binding.candidateRef) === canonicalDigest(checkpoint.candidateRef));
            for (const ref of [binding.newPolicyRef, binding.newPlanRef]) {
                exact(ref, 'id,revision,digest');
                requireValid(reference(ref.id) && Number.isSafeInteger(ref.revision) && ref.revision > 0 && digest(ref.digest));
            }
            const receipt = index.approvals.get(binding.approvalId);
            if (!receipt || receipt.id !== binding.approvalId || !consumedApprovalMatches(index, binding.approvalId, receipt))
                throw new Error('Invalid contract event');
            exact(receipt, 'id,requestId,candidateDigest,context,decision,source,answeredAt');
            if (receipt.context.kind !== 'amendment')
                throw new Error('Invalid contract event');
            exact(receipt.context, 'kind,chainId,taskId,policyRef,planRef,codeDigest');
            requireValid(receipt.context.chainId === event.chainId && receipt.context.taskId === request.taskId
                && canonicalDigest(receipt.context.policyRef) === canonicalDigest(request.oldRefs.policyRef)
                && canonicalDigest(receipt.context.planRef) === canonicalDigest(request.oldRefs.planRef)
                && receipt.context.codeDigest === request.codeDigest && receipt.candidateDigest === checkpoint.candidateRef.digest
                && receipt.decision === 'approved' && receipt.source === 'userQuestions'
                && Number.isFinite(receipt.answeredAt) && receipt.answeredAt >= 0);
            const policy = index.policies.get(`${binding.newPolicyRef.id}:${binding.newPolicyRef.revision}`);
            const plan = index.plans.get(`${binding.newPlanRef.id}:${binding.newPlanRef.revision}`);
            requireValid(!!policy && canonicalDigest(policy.ref) === canonicalDigest(binding.newPolicyRef)
                && !!plan && canonicalDigest(plan.ref) === canonicalDigest(binding.newPlanRef)
                && canonicalDigest(plan.body.policyRef) === canonicalDigest(binding.newPolicyRef)
                && canonicalDigest(plan.previous) === canonicalDigest(request.oldRefs.planRef));
        }
        if (checkpoint.step === 'rebound' || checkpoint.step === 'ready' || checkpoint.step === 'activated') {
            const active = index.active.get(event.chainId);
            requireValid(!!active && canonicalDigest(active.policyRef) === canonicalDigest(binding.newPolicyRef)
                && canonicalDigest(active.planRef) === canonicalDigest(binding.newPlanRef));
        }
        // The service must verify the real host result before emitting `activated`; this projection stores only the checkpoint.
        const next = copyIndex(index);
        next.recoveries.set(checkpoint.requestId, structuredClone(checkpoint));
        return next;
    }
    if (event.type === 'contract/publication-checkpoint') {
        exact(event, 'type,chainId,publication');
        const publication = event.publication;
        exact(publication, 'requestId,taskId,phase,sourceRefs,pagePath,contentDigest,step,result');
        const text = (value) => typeof value === 'string'
            && value.length > 0 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
        const digest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
        requireValid(text(event.chainId) && text(publication.requestId) && text(publication.taskId)
            && (publication.phase === 'w2' || publication.phase === 'w3')
            && text(publication.pagePath) && digest(publication.contentDigest)
            && ['requested', 'written', 'verified', 'uncertain'].includes(publication.step));
        requireValid(Array.isArray(publication.sourceRefs) && publication.sourceRefs.length > 0);
        for (const ref of publication.sourceRefs) {
            exact(ref, 'id,revision,digest');
            requireValid(text(ref.id) && Number.isSafeInteger(ref.revision) && ref.revision > 0 && digest(ref.digest));
        }
        const sourceRefKeys = publication.sourceRefs.map(ref => canonicalDigest({ id: ref.id, revision: ref.revision }));
        requireValid(new Set(sourceRefKeys).size === publication.sourceRefs.length);
        if (publication.result !== null) {
            exact(publication.result, 'path,sha256,mediaType,complete');
            requireValid(text(publication.result.path) && digest(publication.result.sha256)
                && text(publication.result.mediaType) && typeof publication.result.complete === 'boolean');
        }
        requireValid(publication.step !== 'requested' || publication.result === null);
        requireValid(publication.step !== 'written' || publication.result !== null);
        requireValid(publication.step !== 'verified' || publication.result?.complete === true);
        const prior = index.pendingPublications.get(publication.requestId);
        if (prior) {
            if (canonicalDigest(prior) === canonicalDigest(publication))
                return copyIndex(index);
            const sameIdentity = prior.requestId === publication.requestId && prior.taskId === publication.taskId
                && prior.phase === publication.phase && prior.pagePath === publication.pagePath
                && canonicalDigest(prior.sourceRefs) === canonicalDigest(publication.sourceRefs)
                && prior.contentDigest === publication.contentDigest;
            requireValid(sameIdentity && ((prior.step === 'requested' && (publication.step === 'written' || publication.step === 'uncertain'))
                || (prior.step === 'written' && (publication.step === 'verified' || publication.step === 'uncertain'))
                || (prior.step === 'uncertain' && publication.step === 'verified')));
        }
        else {
            requireValid(publication.step === 'requested');
        }
        const next = copyIndex(index);
        next.pendingPublications.set(publication.requestId, structuredClone(publication));
        return next;
    }
    if (event.type === 'contract/publication-recorded') {
        exact(event, 'type,chainId,publication');
        const publication = event.publication;
        exact(publication, 'taskId,phase,sourceRefs,pagePath,contentDigest,result');
        const text = (value) => typeof value === 'string'
            && value.length > 0 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
        const digest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
        requireValid(text(event.chainId) && text(publication.taskId)
            && (publication.phase === 'w2' || publication.phase === 'w3')
            && text(publication.pagePath) && digest(publication.contentDigest));
        requireValid(Array.isArray(publication.sourceRefs) && publication.sourceRefs.length > 0);
        for (const ref of publication.sourceRefs) {
            exact(ref, 'id,revision,digest');
            requireValid(text(ref.id) && Number.isSafeInteger(ref.revision) && ref.revision > 0 && digest(ref.digest));
        }
        const sourceRefKeys = publication.sourceRefs.map(ref => canonicalDigest({ id: ref.id, revision: ref.revision }));
        requireValid(new Set(sourceRefKeys).size === publication.sourceRefs.length);
        exact(publication.result, 'path,sha256,mediaType,complete');
        requireValid(text(publication.result.path) && digest(publication.result.sha256)
            && text(publication.result.mediaType) && publication.result.complete === true);
        const prior = index.publications.get(publication.taskId);
        if (prior) {
            requireValid(canonicalDigest(prior) === canonicalDigest(publication));
            return copyIndex(index);
        }
        const matches = [...index.pendingPublications.values()].filter(pending => pending.step === 'verified'
            && pending.taskId === publication.taskId && pending.phase === publication.phase
            && canonicalDigest(pending.sourceRefs) === canonicalDigest(publication.sourceRefs)
            && pending.pagePath === publication.pagePath && pending.contentDigest === publication.contentDigest
            && canonicalDigest(pending.result) === canonicalDigest(publication.result));
        requireValid(matches.length === 1);
        const next = copyIndex(index);
        next.publications.set(publication.taskId, structuredClone(publication));
        return next;
    }
    if (event.type === 'contract/review-recorded') {
        exact(event, 'type,chainId,review');
        const review = event.review;
        exact(review, 'reviewTaskId,target,result,reasonKind');
        const reference = (value) => typeof value === 'string'
            && value.length > 0 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
        const digest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
        requireValid(reference(event.chainId) && reference(review.reviewTaskId));
        const target = review.target;
        if (target.kind === 'plan')
            exact(target, 'kind,taskId,policyRef,planRef');
        else if (target.kind === 'delivery')
            exact(target, 'kind,taskId,policyRef,planRef,codeDigest');
        else
            throw new Error('Invalid review target');
        requireValid(reference(target.taskId));
        for (const ref of [target.policyRef, target.planRef]) {
            exact(ref, 'id,revision,digest');
            requireValid(reference(ref.id) && Number.isSafeInteger(ref.revision) && ref.revision > 0 && digest(ref.digest));
        }
        requireValid(['plan-failure', 'implementation-failure', 'method-revision', 'evidence-supplement', 'technical-recovery', 'accepted'].includes(review.reasonKind));
        if (target.kind === 'delivery') {
            requireValid(typeof target.codeDigest === 'string'
                && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(target.codeDigest));
        }
        const current = resolveContract(index, event.chainId);
        if (!current.ok)
            throw new Error('Review target is not bound to an active contract');
        let reviewPolicy = current.value.policy;
        let proposal;
        if (target.kind === 'plan') {
            const key = `${target.planRef.id}:${target.planRef.revision}`;
            proposal = index.planProposals.get(key);
            requireValid(!!proposal && proposal.type === 'contract/plan-proposed'
                && proposal.chainId === event.chainId && proposal.producerTaskId === target.taskId);
            exact(proposal, 'type,chainId,plan,producerTaskId');
            exact(proposal.plan, 'ref,body,previous,sourceRefs');
            exact(proposal.plan.ref, 'id,revision,digest');
            requireValid(canonicalDigest(proposal.plan.ref) === canonicalDigest(target.planRef)
                && canonicalDigest(proposal.plan.body.policyRef) === canonicalDigest(target.policyRef)
                && canonicalDigest(proposal.plan.body) === proposal.plan.ref.digest);
        }
        if (canonicalDigest(current.value.policy.ref) !== canonicalDigest(target.policyRef)) {
            requireValid(target.kind === 'plan' && !!proposal);
            const candidatePolicy = index.policies.get(`${target.policyRef.id}:${target.policyRef.revision}`);
            requireValid(!!candidatePolicy);
            exact(candidatePolicy, 'ref,body,previous,sourceRefs');
            exact(candidatePolicy.ref, 'id,revision,digest');
            requireValid(canonicalDigest(candidatePolicy.ref) === canonicalDigest(target.policyRef)
                && canonicalDigest(candidatePolicy.body) === candidatePolicy.ref.digest && validatePolicy(candidatePolicy.body).ok);
            const previousPolicy = candidatePolicy.previous;
            if (previousPolicy === null)
                throw new Error('Invalid amendment policy predecessor');
            exact(previousPolicy, 'id,revision,digest');
            requireValid(Array.isArray(candidatePolicy.sourceRefs) && candidatePolicy.sourceRefs.length > 0
                && candidatePolicy.sourceRefs.every(reference) && new Set(candidatePolicy.sourceRefs).size === candidatePolicy.sourceRefs.length);
            const active = index.active.get(event.chainId);
            requireValid(!!active);
            let approvedAmendmentCount = 0;
            for (const sourceRef of candidatePolicy.sourceRefs) {
                const receipt = index.approvals.get(sourceRef);
                if (!receipt || receipt.id !== sourceRef || receipt.context.kind !== 'amendment')
                    continue;
                exact(receipt, 'id,requestId,candidateDigest,context,decision,source,answeredAt');
                exact(receipt.context, 'kind,chainId,taskId,policyRef,planRef,codeDigest');
                exact(receipt.context.policyRef, 'id,revision,digest');
                exact(receipt.context.planRef, 'id,revision,digest');
                const context = receipt.context;
                const requests = [...index.revisionRequests.values()].filter(request => request.chainId === event.chainId
                    && request.taskId === context.taskId && request.taskId === target.taskId
                    && request.candidate.requestingTaskId === request.taskId && request.candidate.ref.digest === receipt.candidateDigest
                    && request.codeDigest === context.codeDigest
                    && canonicalDigest(request.oldRefs) === canonicalDigest({ policyRef: context.policyRef, planRef: context.planRef }));
                if (requests.length !== 1 || context.chainId !== event.chainId
                    || canonicalDigest(active) !== canonicalDigest({ policyRef: context.policyRef, planRef: context.planRef })
                    || canonicalDigest(previousPolicy) !== canonicalDigest(context.policyRef)
                    || canonicalDigest(proposal.plan.previous) !== canonicalDigest(requests[0].oldRefs.planRef)
                    || candidatePolicy.ref.id !== context.policyRef.id
                    || candidatePolicy.ref.revision !== context.policyRef.revision + 1
                    || receipt.source !== 'userQuestions' || receipt.decision !== 'approved'
                    || !digest(receipt.candidateDigest) || !reference(receipt.requestId) || !reference(context.taskId)
                    || !Number.isFinite(receipt.answeredAt) || receipt.answeredAt < 0)
                    continue;
                const revisionApplied = [...index.revisionApprovals.values()].some(binding => binding.chainId === event.chainId
                    && binding.approvalId === receipt.id
                    && canonicalDigest(binding.candidateRef) === canonicalDigest(requests[0].candidate.ref)
                    && canonicalDigest(binding.newPolicyRef) === canonicalDigest(candidatePolicy.ref)
                    && canonicalDigest(binding.newPlanRef) === canonicalDigest(target.planRef));
                if (index.consumedApprovals.has(receipt.id)) {
                    requireValid(consumedApprovalMatches(index, receipt.id, receipt));
                    if (!revisionApplied)
                        continue;
                }
                approvedAmendmentCount++;
            }
            requireValid(approvedAmendmentCount === 1);
            reviewPolicy = candidatePolicy;
        }
        if (target.kind === 'plan') {
            requireValid(!!proposal && validatePlan(proposal.plan.body, reviewPolicy).ok);
            const stored = [...index.plans.values()].find(value => canonicalDigest(value.ref) === canonicalDigest(target.planRef));
            requireValid(!!stored && canonicalDigest(stored) === canonicalDigest(proposal.plan));
            if (canonicalDigest(current.value.policy.ref) === canonicalDigest(target.policyRef)) {
                const requests = [...index.revisionRequests.values()].filter(request => request.chainId === event.chainId
                    && request.taskId === proposal.producerTaskId);
                const targetBindings = [...index.revisionApprovals.values()].filter(binding => binding.chainId === event.chainId
                    && canonicalDigest(binding.newPolicyRef) === canonicalDigest(target.policyRef)
                    && canonicalDigest(binding.newPlanRef) === canonicalDigest(target.planRef));
                if (requests.length === 0) {
                    requireValid(targetBindings.length === 0);
                }
                else {
                    const approvedRequests = requests.filter(request => {
                        const binding = index.revisionApprovals.get(request.candidate.id);
                        const receipt = binding && index.approvals.get(binding.approvalId);
                        return !!binding && binding.chainId === event.chainId
                            && canonicalDigest(binding.candidateRef) === canonicalDigest(request.candidate.ref)
                            && canonicalDigest(binding.newPolicyRef) === canonicalDigest(target.policyRef)
                            && canonicalDigest(binding.newPlanRef) === canonicalDigest(target.planRef)
                            && canonicalDigest(index.active.get(event.chainId)) === canonicalDigest(request.oldRefs)
                            && request.candidate.requestingTaskId === request.taskId
                            && !!receipt && receipt.id === binding.approvalId && consumedApprovalMatches(index, receipt.id, receipt)
                            && receipt.source === 'userQuestions' && receipt.decision === 'approved'
                            && receipt.candidateDigest === request.candidate.ref.digest
                            && receipt.context.kind === 'amendment'
                            && canonicalDigest(receipt.context) === canonicalDigest({
                                kind: 'amendment', chainId: request.chainId, taskId: request.taskId,
                                policyRef: request.oldRefs.policyRef, planRef: request.oldRefs.planRef, codeDigest: request.codeDigest,
                            })
                            && canonicalDigest(proposal.plan.previous) === canonicalDigest(request.oldRefs.planRef);
                    });
                    requireValid(approvedRequests.length === 1 && targetBindings.length === 1);
                }
            }
        }
        else {
            requireValid(!!current.value.plan && canonicalDigest(current.value.plan.ref) === canonicalDigest(target.planRef));
        }
        exact(review.result, 'path,sha256,mediaType,complete');
        requireValid(reference(review.result.path) && digest(review.result.sha256)
            && reference(review.result.mediaType) && typeof review.result.complete === 'boolean');
        const prior = index.reviews.get(review.reviewTaskId);
        if (prior) {
            requireValid(canonicalDigest(prior) === canonicalDigest(review));
            return copyIndex(index);
        }
        const next = copyIndex(index);
        next.reviews.set(review.reviewTaskId, structuredClone(review));
        return next;
    }
    if (event.type === 'contract/policy-delta-approved') {
        exact(event, 'type,chainId,policy,approval,approvalRef,deltaDigest');
        const { policy, approval } = event;
        exact(policy, 'ref,body,previous,sourceRefs');
        exact(policy.ref, 'id,revision,digest');
        exact(approval, 'id,requestId,candidateDigest,context,decision,source,answeredAt');
        requireValid(typeof event.chainId === 'string' && event.chainId.trim().length > 0);
        exact(approval.context, 'kind,sessionId,repoDir');
        requireValid(approval.context.kind === 'planning' && approval.context.sessionId.trim().length > 0
            && approval.context.repoDir === policy.body.repo.repoDir);
        requireValid(typeof approval.id === 'string' && approval.id.trim().length > 0
            && typeof approval.requestId === 'string' && approval.requestId.trim().length > 0
            && approval.source === 'userMessage' && approval.decision === 'approved'
            && Number.isFinite(approval.answeredAt) && approval.answeredAt >= 0);
        requireValid(policy.previous === null && policy.ref.revision === 1
            && typeof policy.ref.id === 'string' && policy.ref.id.trim().length > 0
            && validatePolicy(policy.body).ok && canonicalDigest(policy.body) === policy.ref.digest
            && approval.candidateDigest === policy.ref.digest
            && Array.isArray(policy.sourceRefs) && policy.sourceRefs.includes(approval.id)
            && policy.sourceRefs.every(value => typeof value === 'string' && value.trim().length > 0)
            && new Set(policy.sourceRefs).size === policy.sourceRefs.length);
        requireValid(typeof event.deltaDigest === 'string' && /^[a-f0-9]{64}$/.test(event.deltaDigest));
        let approvalRef;
        try {
            approvalRef = JSON.parse(event.approvalRef);
        }
        catch {
            approvalRef = null;
        }
        requireValid(typeof event.approvalRef === 'string' && !!approvalRef && typeof approvalRef === 'object' && !Array.isArray(approvalRef));
        const ref = approvalRef;
        exact(ref, 'path,sha256,mediaType,complete');
        requireValid(typeof ref.path === 'string' && ref.path.trim().length > 0
            && typeof ref.sha256 === 'string' && /^[a-f0-9]{64}$/.test(ref.sha256)
            && ref.mediaType === 'application/json' && ref.complete === true);
        const key = `${policy.ref.id}:${policy.ref.revision}`;
        const prior = index.policyApprovals.get(approval.id);
        if (prior) {
            requireValid(canonicalDigest(prior) === canonicalDigest(event));
            return copyIndex(index);
        }
        requireValid(!index.approvals.has(approval.id)
            && ![...index.approvals.values()].some(value => value.requestId === approval.requestId)
            && ![...index.policyApprovals.values()].some(value => value.approval.id === approval.id || value.approval.requestId === approval.requestId)
            && !index.policies.has(key) && !index.active.has(event.chainId));
        const next = copyIndex(index);
        next.policies.set(key, structuredClone(policy));
        next.policyApprovals.set(approval.id, structuredClone(event));
        next.active.set(event.chainId, { policyRef: structuredClone(policy.ref), planRef: null });
        return next;
    }
    if (event.type !== 'contract/policy-approved')
        throw new Error('Unsupported contract event');
    exact(event, 'type,chainId,policy,approval');
    const { policy, approval } = event;
    if (approval.context.kind === 'amendment') {
        exact(policy, 'ref,body,previous,sourceRefs');
        exact(policy.ref, 'id,revision,digest');
        exact(approval, 'id,requestId,candidateDigest,context,decision,source,answeredAt');
        exact(approval.context, 'kind,chainId,taskId,policyRef,planRef,codeDigest');
        const context = approval.context;
        const requests = [...index.revisionRequests.values()].filter(value => value.chainId === event.chainId && value.taskId === context.taskId && value.candidate.ref.digest === approval.candidateDigest && value.codeDigest === context.codeDigest && canonicalDigest(value.oldRefs) === canonicalDigest({ policyRef: context.policyRef, planRef: context.planRef }));
        requireValid(requests.length === 1 && context.chainId === event.chainId);
        requireValid(canonicalDigest(index.active.get(event.chainId)) === canonicalDigest(requests[0].oldRefs));
        requireValid(approval.source === 'userQuestions' && approval.decision === 'approved' && Number.isFinite(approval.answeredAt) && approval.answeredAt >= 0);
        requireValid([approval.id, approval.requestId].every(value => typeof value === 'string' && value.trim().length > 0));
        requireValid(validatePolicy(policy.body).ok && canonicalDigest(policy.body) === policy.ref.digest);
        requireValid(canonicalDigest(policy.previous) === canonicalDigest(context.policyRef) && policy.ref.id === context.policyRef.id && policy.ref.revision === context.policyRef.revision + 1);
        requireValid(Array.isArray(policy.sourceRefs) && policy.sourceRefs.includes(approval.id) && policy.sourceRefs.every(value => typeof value === 'string' && value.length > 0));
        const key = `${policy.ref.id}:${policy.ref.revision}`;
        const prior = index.policies.get(key);
        if (prior) {
            requireValid(canonicalDigest(prior) === canonicalDigest(policy) && canonicalDigest(index.approvals.get(approval.id)) === canonicalDigest(approval));
            return copyIndex(index);
        }
        requireValid(!index.consumedApprovals.has(approval.id) && !index.approvals.has(approval.id) && ![...index.approvals.values()].some(value => value.requestId === approval.requestId));
        const next = copyIndex(index);
        next.policies.set(key, structuredClone(policy));
        next.approvals.set(approval.id, structuredClone(approval));
        return next;
    }
    exact(policy, 'ref,body,previous,sourceRefs');
    exact(policy.ref, 'id,revision,digest');
    exact(approval, 'id,requestId,candidateDigest,context,decision,source,answeredAt');
    requireValid(approval.context.kind === 'planning');
    exact(approval.context, 'kind,sessionId,repoDir');
    requireValid(typeof event.chainId === 'string' && event.chainId.trim().length > 0);
    requireValid(validatePolicy(policy.body).ok && policy.previous === null);
    requireValid(typeof policy.ref.id === 'string' && policy.ref.id.length > 0 && policy.ref.revision === 1);
    requireValid(canonicalDigest(policy.body) === policy.ref.digest && approval.candidateDigest === policy.ref.digest);
    requireValid(approval.source === 'userQuestions' && approval.decision === 'approved' && Number.isFinite(approval.answeredAt) && approval.answeredAt >= 0);
    requireValid([approval.id, approval.requestId].every(value => typeof value === 'string' && value.trim().length > 0));
    if (approval.context.kind !== 'planning')
        throw new Error('Invalid approval context');
    requireValid(approval.context.repoDir === policy.body.repo.repoDir && typeof approval.context.sessionId === 'string' && approval.context.sessionId.trim().length > 0);
    requireValid(Array.isArray(policy.sourceRefs) && policy.sourceRefs.every(value => typeof value === 'string' && value.length > 0) && policy.sourceRefs.includes(approval.id));
    const key = `${policy.ref.id}:${policy.ref.revision}`;
    const existing = index.active.get(event.chainId);
    if (existing) {
        requireValid(canonicalDigest(existing.policyRef) === canonicalDigest(policy.ref) && canonicalDigest(index.policies.get(key)) === canonicalDigest(policy) && canonicalDigest(index.approvals.get(approval.id)) === canonicalDigest(approval));
        return copyIndex(index);
    }
    requireValid(!index.consumedApprovals.has(approval.id) && !index.approvals.has(approval.id));
    requireValid(![...index.approvals.values()].some(value => value.requestId === approval.requestId));
    requireValid(!index.policies.has(key));
    const next = copyIndex(index);
    next.policies.set(key, structuredClone(policy));
    next.approvals.set(approval.id, structuredClone(approval));
    next.consumedApprovals.set(approval.id, canonicalDigest(approval));
    next.active.set(event.chainId, { policyRef: structuredClone(policy.ref), planRef: null });
    return next;
}
