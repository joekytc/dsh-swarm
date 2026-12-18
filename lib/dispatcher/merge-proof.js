// src/dispatcher/merge-proof.ts
// 收尾证明：把一次链的交付绑定（W3 发布、DT 评审、交付提交、远端身份）固定成可复算的摘要，
// 并在重启恢复时重新读取评审产物与发布页面，确认事实未变。
import { existsSync } from 'node:fs';
import { canonicalDigest } from '../domain/execution-contract.js';
import { closeoutBinding, closeoutMode, resolveContract, resolveApprovedRepoBranchSemantics } from '../domain/contract-policy.js';
import { deliveryAnchorForRepo } from '../domain/runtime-execution.js';
import { resolveReviewDeliveryContext } from './contract-view.js';
import { validateAdditionalRepoReviews } from '../domain/role-contract.js';
import { publicationBodyDigests } from '../domain/publication-body.js';
import { validateContractReviewResult } from '../domain/review-result-validation.js';
import { selectFinalDParent } from '../domain/w3-parent-selection.js';
import { sha256Utf8 } from '../domain/tdd-plan-fingerprint.js';
import { realGitRun, safeRun, samePath } from './merge-git.js';
import { resolveCloseoutInputs } from './merge-gate.js';
export function closeoutAuditProof(state, chainId) {
    const publications = [...state.tasks.values()].filter(task => task.chainId === chainId && task.status === 'done'
        && task.assignee === 'w' && task.mode === 'kb' && state.contracts?.publications.get(task.id)?.phase === 'w3');
    if (publications.length !== 1)
        return null;
    const w3 = publications[0];
    const selected = selectFinalDParent(state, chainId, w3.parents);
    if (!selected.ok)
        return null;
    const task = selected.finalD;
    const resolved = resolveCloseoutInputs(task, state);
    if (resolved.kind === 'rejected')
        return null;
    const active = state.contracts?.active.get(chainId);
    const publication = state.contracts?.publications.get(w3.id);
    if (!active || !publication)
        return null;
    const reviews = [...(state.contracts?.reviews.values() ?? [])].filter(review => review.reasonKind === 'accepted' && review.target.kind === 'delivery' && review.target.taskId === task.id);
    if (reviews.length !== 1)
        return null;
    try {
        const ordered = resolveApprovedRepoBranchSemantics(state, chainId);
        if (resolved.inputs.length !== ordered.length)
            return null;
        const dt = state.tasks.get(reviews[0].reviewTaskId);
        const reviewed = dt && state.handoffs.get(dt.id)?.metadata;
        if (ordered.length > 1) {
            const context = dt && resolveReviewDeliveryContext(state, dt, 'dt');
            if (!context || !reviewed || context.currentTarget?.taskId !== task.id
                || validateAdditionalRepoReviews(reviewed, context).length)
                return null;
        }
        const bindings = [];
        for (const [index, input] of resolved.inputs.entries()) {
            const branches = ordered[index];
            const anchor = deliveryAnchorForRepo(state.runtime, task.id, input.repoDir, samePath);
            if (!branches || !input.deliveryCommit || !input.worktreeDir || !anchor
                || !samePath(branches.repoDir, input.repoDir) || !samePath(anchor.repoDir, input.repoDir)
                || !samePath(anchor.worktreeDir, input.worktreeDir) || anchor.branch !== input.featureBranch)
                return null;
            let originDigest = sha256Utf8('dsh-swarm:deliver-only');
            if (branches.mergeTarget !== null) {
                const origin = safeRun(realGitRun, ['remote', 'get-url', 'origin'], input.repoDir);
                if (!origin || safeRun(realGitRun, ['remote', 'get-url', '--push', 'origin'], input.repoDir) !== origin)
                    return null;
                originDigest = sha256Utf8(origin);
            }
            bindings.push(closeoutBinding(anchor.repoDir, input.worktreeDir, input.deliveryCommit, originDigest, branches, input.featureBranch));
        }
        const identity = { chainId, taskId: task.id, publicationTaskId: w3.id };
        const scope = bindings.length > 1 ? { bindings, reviews: reviewed?.['additional_repo_reviews'] } : {};
        const proofs = bindings.map(binding => ({ ...identity, binding,
            evidenceDigest: canonicalDigest({ ...identity, binding, active, review: reviews[0], publication,
                handoff: state.handoffs.get(task.id), ...scope }),
        }));
        const [primary, ...additional] = proofs;
        if (!primary)
            return null;
        return additional.length ? { ...primary, additional } : primary;
    }
    catch {
        return null;
    }
}
export async function verifyCloseoutAuditRecovery(state, taskId, readPage, readReview) {
    const task = state.tasks.get(taskId);
    if (!task)
        return false;
    const proof = closeoutAuditProof(state, task.chainId);
    if (!proof || proof.publicationTaskId !== taskId)
        return false;
    const contract = state.contracts ? resolveContract(state.contracts, task.chainId) : null;
    if (!contract?.ok)
        return false;
    try {
        const reviews = [...(state.contracts?.reviews.values() ?? [])].filter(review => review.reasonKind === 'accepted' && review.target.kind === 'delivery' && review.target.taskId === proof.taskId);
        if (reviews.length !== 1 || !await verifyCloseoutReviewArtifact(reviews[0], readReview))
            return false;
        const publication = state.contracts?.publications.get(taskId);
        if (!publication)
            return false;
        const page = await readPage(publication.pagePath);
        if (page.path !== publication.pagePath)
            return false;
        if (!publicationBodyDigests(page.rawMd).includes(publication.contentDigest))
            return false;
        const ordered = resolveApprovedRepoBranchSemantics(state, task.chainId);
        return [proof, ...(proof.additional ?? [])].every((item, index) => {
            const branches = ordered[index];
            return !!branches && verifyRepoRecovery(state, item, branches, contract.value.policy.body.featurePushRequired);
        });
    }
    catch {
        return false;
    }
}
function verifyRepoRecovery(state, proof, branches, pushRequired) {
    const separateWorktree = !samePath(proof.binding.worktreeDir, proof.binding.repoDir);
    const mode = closeoutMode(branches, separateWorktree);
    const deliverOnly = mode === 'deliver-only';
    const merging = mode === 'merge';
    const pending = state.chains.get(proof.chainId)?.status === 'awaiting-merge-confirm'
        && resolveApprovedRepoBranchSemantics(state, proof.chainId).length > 1;
    const localOnly = deliverOnly || (!merging && !pushRequired);
    const binding = JSON.stringify(proof.binding);
    const audit = state.events.find(event => event.chainId === proof.chainId && event.taskId === proof.taskId
        && event.author === 'system' && event.kind === 'chain/closeout-stage' && event.payload['stage'] === 'audit-verified'
        && event.payload['evidenceDigest'] === proof.evidenceDigest && JSON.stringify(event.payload['binding']) === binding);
    if (!audit)
        return false;
    const recorded = state.events.some(event => event.seq > audit.seq && event.chainId === proof.chainId
        && event.taskId === proof.taskId && event.author === 'system' && event.kind === 'chain/closeout-stage'
        && event.payload['stage'] === (localOnly ? 'workspace-synced' : 'remote-verified')
        && JSON.stringify(event.payload['binding']) === binding);
    // W3 may need the original audit after one checkout was removed. Pending
    // siblings must still prove the exact live delivery; this is not a receipt.
    const live = pending && existsSync(proof.binding.worktreeDir);
    if (!recorded && !live)
        return false;
    const retained = merging && separateWorktree && existsSync(proof.binding.worktreeDir);
    if (retained && !pending && !state.events.some(event => event.seq > audit.seq && event.chainId === proof.chainId
        && event.taskId === proof.taskId && event.author === 'system' && event.kind === 'chain/closeout-stage'
        && event.payload['stage'] === 'workspace-synced' && JSON.stringify(event.payload['binding']) === binding))
        return false;
    try {
        if (deliverOnly || live || retained) {
            const head = safeRun(realGitRun, ['rev-parse', '--verify', 'HEAD^{commit}'], proof.binding.worktreeDir);
            const branch = safeRun(realGitRun, ['branch', '--show-current'], proof.binding.worktreeDir);
            const dirty = safeRun(realGitRun, ['status', '--porcelain=v1', '--untracked-files=no'], proof.binding.worktreeDir);
            if (head !== proof.binding.deliveryCommit || branch !== proof.binding.featureBranch || dirty)
                return false;
            if (deliverOnly || !recorded)
                return true;
        }
        const origin = safeRun(realGitRun, ['remote', 'get-url', 'origin'], proof.binding.repoDir);
        if (sha256Utf8(origin) !== proof.binding.originDigest)
            return false;
        if (localOnly) {
            safeRun(realGitRun, ['merge-base', '--is-ancestor', proof.binding.deliveryCommit,
                `refs/heads/${branches.mergeTarget}`], proof.binding.repoDir);
            return true;
        }
        const mergeTarget = branches.mergeTarget;
        if (!mergeTarget)
            return false;
        const remote = safeRun(realGitRun, ['ls-remote', '--heads', origin, `refs/heads/${mergeTarget}`], proof.binding.repoDir);
        const [remoteSha, remoteRef] = remote.split(/\s+/);
        if (!remoteSha || !/^[a-f0-9]{40}([a-f0-9]{24})?$/i.test(remoteSha)
            || remoteRef !== `refs/heads/${mergeTarget}`)
            return false;
        safeRun(realGitRun, ['merge-base', '--is-ancestor', proof.binding.deliveryCommit, remoteSha], proof.binding.repoDir);
        return true;
    }
    catch {
        return false;
    }
}
export async function verifyCloseoutReviewArtifact(review, readReview) {
    if (review.reasonKind !== 'accepted' || review.target.kind !== 'delivery' || !review.result?.complete)
        return false;
    try {
        const artifact = await readReview(review.result);
        if (canonicalDigest(artifact) !== review.result.sha256)
            return false;
        const result = validateContractReviewResult(artifact, review.target);
        return result.ok && (result.value.acceptance === 'accepted' || result.value.acceptance === 'accepted-with-approved-gaps');
    }
    catch {
        return false;
    }
}
