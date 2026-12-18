// src/dispatcher/merge-gate.ts
// 合入编排：解析合入输入 → 校验与合入推送 → 同步与清理收尾。
// Git 原语在 merge-git.ts，收尾锁在 merge-lock.ts，收尾证明在 merge-proof.ts，工作区活动判定在 merge-activity.ts。
import { existsSync, mkdtempSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { isSafeBranchName } from '../domain/branch-name.js';
import { canonicalDigest } from '../domain/execution-contract.js';
import { deliveryAnchorForRepo } from '../domain/runtime-execution.js';
import { selectFinalDParent } from '../domain/w3-parent-selection.js';
import { sha256Utf8 } from '../domain/tdd-plan-fingerprint.js';
import { canonicalizeAuthorizationPath, resolveApprovedBranchSemantics, resolveTargetRepoDir } from './target-repo.js';
import { closeoutBinding, closeoutMode, resolveApprovedRepoBranchSemantics, resolveApprovedRepoBindings, validatePolicy } from '../domain/contract-policy.js';
import { branchCheckedOut, branchIsSafe, commonGitDir, pathOverlaps, realGitRun, redactGitError, remoteBranchExists, safeRun, samePath, statusPaths, worktreeEntries, } from './merge-git.js';
import { acquireCloseoutLock, resolveApprovedRepoRoot } from './merge-lock.js';
export const MERGE_DONE_PREFIX = '[merge-done]';
export const MERGE_SKIP_PREFIX = '[merge-skip]';
export const MERGE_FAILED_PREFIX = '[merge-failed]';
export const MERGE_CLEANUP_FAILED_PREFIX = '[merge-cleanup-failed]';
export const FF_CONFLICT_PREFIX = '[ff-conflict]';
function closeoutComment(kanban, task, repoDir, body) {
    return kanban.comment(task.id, body + '; repository=' + repoDir + '; inspect the repository, restore the approved state and retry.', 'system');
}
/**
 * 从 D(execute) 终态卡解析合入输入；不完整输入不能被当成免合入链。
 * V2 是唯一分支权威：目标分支只来自已批准 policy，greenfield 只来自已批准规格卡事实；
 * 规格卡字段是规划期值、D 卡正文是模型自报，都不能成为第二个来源。
 */
function resolveMergeInputUnchecked(dTask, state) {
    const target = resolveTargetRepoDir(dTask, state);
    if (target.kind !== 'resolved' || !existsSync(resolve(target.repoDir)))
        return null;
    const repoDir = target.repoDir;
    const chain = state.chains.get(dTask.chainId);
    const card = chain?.specCardId ? state.specCards.get(chain.specCardId) : undefined;
    const branches = resolveApprovedBranchSemantics(state, dTask.chainId);
    const targetBranch = branches?.targetBranch ?? null;
    const metadata = state.handoffs.get(dTask.id)?.metadata;
    // The delivery anchor is the only authority for the branch and the directory a
    // delivery was made on. The model-reported values stay a cross-check: when they
    // contradict the anchor, neither value can be trusted and the input stays
    // unresolved instead of silently preferring the model's word.
    const anchor = deliveryAnchorForRepo(state.runtime, dTask.id, repoDir, samePath);
    const anchorBranch = String(anchor?.branch ?? '').trim();
    const handoffBranch = String(metadata?.['branch'] ?? '').trim();
    if (chain?.executionContractVersion === 2 && (!anchorBranch || !anchor?.worktreeDir))
        return null;
    if (anchorBranch && handoffBranch && anchorBranch !== handoffBranch)
        return null;
    const featureBranch = anchorBranch || handoffBranch;
    if (!targetBranch || !featureBranch || !isSafeBranchName(targetBranch) || !isSafeBranchName(featureBranch))
        return null;
    if (branches?.explicit && featureBranch !== branches.targetBranch)
        return null;
    const anchorWorktree = String(anchor?.worktreeDir ?? '').trim();
    const handoffWorktree = typeof metadata?.['worktree_dir'] === 'string' ? metadata['worktree_dir'].trim() : '';
    if (anchorWorktree && handoffWorktree && !samePath(anchorWorktree, handoffWorktree))
        return null;
    const worktree = anchorWorktree || handoffWorktree;
    const commit = metadata?.['commit_hash'];
    return {
        repoDir,
        targetBranch,
        mergeTarget: branches ? branches.mergeTarget : targetBranch,
        featureBranch,
        ...(typeof commit === 'string' && /^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(commit) ? { deliveryCommit: commit } : {}),
        greenfield: card?.greenfield === true,
        ...(worktree ? { worktreeDir: worktree } : {}),
    };
}
/** Explain marker conflicts using the approved policy, never the card body as authority. */
export function resolveMergeInputDetailed(dTask, state) {
    const branches = resolveApprovedBranchSemantics(state, dTask.chainId);
    if (branches?.explicit) {
        for (const [name, expected] of [['TARGET_BRANCH', branches.targetBranch], ['BASE_BRANCH', branches.baseBranch], ['MERGE_TARGET', branches.mergeTarget ?? 'none']]) {
            const pattern = new RegExp('^[\\t ]*' + name + '[\\t ]*=[\\t ]*([^\\r\\n]*)$', 'gm');
            const markers = [...(dTask.body ?? '').matchAll(pattern)].map(match => match[1].trim());
            if (markers.length > 1 || (markers.length === 1 && markers[0] !== expected)) {
                return { problem: name + ' marker must match the approved policy: expected ' + JSON.stringify(expected) + ', received ' + JSON.stringify(markers) + '; correct the marker and retry.' };
            }
        }
    }
    const input = resolveMergeInputUnchecked(dTask, state);
    return input ? { input } : { problem: mergeInputProblem(dTask, state) };
}
export function resolveMergeInput(dTask, state) {
    const result = resolveMergeInputDetailed(dTask, state);
    return 'input' in result ? result.input : null;
}
function closeoutBranches(state, task, deliveryBranch, repoDir) {
    const ordered = resolveApprovedRepoBranchSemantics(state, task.chainId);
    const match = ordered.find(repo => samePath(repo.repoDir, repoDir));
    if (!match && ordered.length)
        throw new Error('Missing approved repository binding for ' + repoDir + '; restore the policy and retry.');
    return match ?? { targetBranch: deliveryBranch, baseBranch: deliveryBranch, mergeTarget: deliveryBranch, explicit: false };
}
function approvedPolicyForRepo(state, chainId, repoDir) {
    const active = state.contracts?.active.get(chainId);
    if (!active)
        return undefined;
    const policy = state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`);
    if (!policy || canonicalDigest(policy.ref) !== canonicalDigest(active.policyRef)
        || canonicalDigest(policy.body) !== policy.ref.digest)
        return undefined;
    const binding = resolveApprovedRepoBindings(state, chainId).find(candidate => samePath(candidate.repoDir, repoDir));
    return binding ? { policy, binding } : undefined;
}
/**
 * Ordered closeout inputs: the primary input stays on the existing resolver;
 * additional repositories are read only from T5 validated D handoff entries
 * and must match an approved binding index by index.
 */
export function resolveCloseoutInputs(dTask, state) {
    const primary = resolveMergeInputDetailed(dTask, state);
    if ('problem' in primary)
        return { kind: 'rejected', reason: primary.problem };
    const bindings = resolveApprovedRepoBindings(state, dTask.chainId).slice(1);
    if (bindings.length === 0)
        return { kind: 'resolved', inputs: [primary.input] };
    if (!approvedPolicyForRepo(state, dTask.chainId, primary.input.repoDir) || !primary.input.deliveryCommit) {
        return { kind: 'rejected', reason: primary.input.repoDir + ': restore the approved policy and primary delivery commit before retrying.' };
    }
    const semantics = resolveApprovedRepoBranchSemantics(state, dTask.chainId).slice(1);
    const seen = new Set([primary.input.repoDir]);
    const raw = state.handoffs.get(dTask.id)?.metadata?.['additional_deliveries'];
    if (!Array.isArray(raw) || raw.length !== bindings.length) {
        return { kind: 'rejected', reason: `additional_deliveries must contain one entry per approved additional repository (expected ${bindings.length}); restore the D handoff and retry.` };
    }
    const inputs = [primary.input];
    for (const [index, binding] of bindings.entries()) {
        const expected = semantics[index];
        const entry = raw[index];
        if (!expected || expected.repoDir !== binding.repoDir || !entry || typeof entry !== 'object' || Array.isArray(entry)) {
            return { kind: 'rejected', reason: `additional_deliveries[${index}] is missing for approved repository ${binding.repoDir}; restore the D handoff and retry.` };
        }
        const record = entry;
        const repo = typeof record['repo'] === 'string' ? record['repo'].trim() : '';
        const commit = typeof record['commit_hash'] === 'string' ? record['commit_hash'].trim() : '';
        const branch = typeof record['branch'] === 'string' ? record['branch'].trim() : '';
        const declaredWorktree = typeof record['worktree_dir'] === 'string' ? record['worktree_dir'].trim() : '';
        if (!isAbsolute(repo) || !isAbsolute(declaredWorktree) || !commit || !/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(commit)
            || !branch || branch !== expected.targetBranch || !declaredWorktree) {
            return { kind: 'rejected', reason: `additional_deliveries[${index}] must identify approved repository ${binding.repoDir} with branch ${expected.targetBranch}, a worktree and a valid commit; restore the D handoff and retry.` };
        }
        let canonicalRepo = '';
        try {
            canonicalRepo = canonicalizeAuthorizationPath(repo);
        }
        catch {
            return { kind: 'rejected', reason: `additional_deliveries[${index}].repo cannot be resolved; restore the approved repository path and retry.` };
        }
        if (seen.has(canonicalRepo) || !samePath(canonicalRepo, binding.repoDir)) {
            return { kind: 'rejected', reason: `additional_deliveries[${index}].repo is not approved repository ${binding.repoDir}; restore the D handoff in policy order and retry.` };
        }
        seen.add(canonicalRepo);
        const anchor = deliveryAnchorForRepo(state.runtime, dTask.id, binding.repoDir, samePath);
        if (!anchor || anchor.chainId !== dTask.chainId || anchor.taskId !== dTask.id
            || anchor.branch !== expected.targetBranch || !anchor.worktreeDir
            || !samePath(anchor.worktreeDir, declaredWorktree)) {
            return { kind: 'rejected', reason: `additional_deliveries[${index}] has no delivery anchor for ${binding.repoDir} and ${expected.targetBranch}; restore the approved worktree and retry.` };
        }
        inputs.push({
            repoDir: binding.repoDir,
            targetBranch: expected.targetBranch,
            mergeTarget: expected.mergeTarget,
            featureBranch: expected.targetBranch,
            deliveryCommit: commit,
            greenfield: primary.input.greenfield,
            worktreeDir: anchor.worktreeDir,
        });
    }
    return { kind: 'resolved', inputs };
}
function repoStages(state, task, repoDir) {
    return state.events.filter(event => event.chainId === task.chainId && event.taskId === task.id
        && event.author === 'system' && event.kind === 'chain/closeout-stage'
        && event.payload['binding']?.repoDir === repoDir);
}
function closeoutHistory(state, task, binding) {
    const stages = repoStages(state, task, binding.repoDir);
    const audit = [...stages].reverse().find(event => event.payload['stage'] === 'audit-verified');
    const digest = canonicalDigest(binding);
    if (audit && canonicalDigest(audit.payload['binding']) !== digest) {
        throw new Error('The delivery or origin differs from the latest audit; restore the approved binding and retry.');
    }
    const intents = stages.filter(event => event.payload['stage'] === 'intent');
    if (intents.some(event => canonicalDigest(event.payload['binding']) !== digest)) {
        throw new Error('The recorded closeout intent differs from the approved delivery or origin; restore it and retry.');
    }
    return {
        hasIntent: intents.length > 0,
        verified: stages.some(event => event.payload['stage'] === 'remote-verified'
            && canonicalDigest(event.payload['binding']) === digest),
    };
}
/** Only a finished cleanup can skip execution. Remote verification alone precedes synchronization. */
function alreadyClosedOut(state, task, input, git) {
    if (!input.mergeTarget || !input.deliveryCommit || !input.worktreeDir || existsSync(input.worktreeDir))
        return false;
    const anchor = deliveryAnchorForRepo(state.runtime, task.id, input.repoDir, samePath);
    if (!anchor)
        return false;
    const stages = repoStages(state, task, anchor.repoDir);
    if (!stages.some(e => e.payload['stage'] === 'cleanup-completed'))
        return false;
    const origin = safeRun(git, ['remote', 'get-url', 'origin'], input.repoDir);
    if (!origin || safeRun(git, ['remote', 'get-url', '--push', 'origin'], input.repoDir) !== origin)
        return false;
    const branches = closeoutBranches(state, task, input.targetBranch, input.repoDir);
    const binding = closeoutBinding(anchor.repoDir, input.worktreeDir, input.deliveryCommit, sha256Utf8(origin), branches, input.featureBranch);
    const required = ['intent', 'remote-verified', 'workspace-synced', 'cleanup-completed'];
    for (const event of stages) {
        if (canonicalDigest(event.payload['binding']) !== canonicalDigest(binding))
            return false;
        if (event.payload['stage'] === required[0])
            required.shift();
    }
    if (required.length)
        return false;
    const tip = remoteBranchSha(git, input.repoDir, input.mergeTarget, origin);
    return !!tip && isAncestor(git, input.deliveryCommit, tip, input.repoDir);
}
/** Close out each approved repository independently; one failure never hides the others. */
export async function runRepoCloseouts(kanban, state, dTask, resolution, executeMerge, git = realGitRun, verifyWorktreeIdle) {
    if (state.chains.get(dTask.chainId)?.status !== 'awaiting-merge-confirm')
        return 'skipped';
    const current = resolveCloseoutInputs(dTask, state);
    const paths = resolveApprovedRepoBindings(state, dTask.chainId).map(repo => repo.repoDir).join(', ');
    if (resolution.kind === 'rejected' || current.kind === 'rejected'
        || canonicalDigest(resolution.inputs) !== canonicalDigest(current.inputs)) {
        const reason = current.kind === 'rejected' ? current.reason : 'Closeout inputs differ from the approved deliveries';
        await kanban.comment(dTask.id, MERGE_FAILED_PREFIX + ' ' + paths + ': ' + reason + '; restore the approved evidence and retry.', 'system');
        return 'failed';
    }
    const confirmed = canonicalDigest(resolution.inputs);
    const active = canonicalDigest(state.contracts?.active.get(dTask.chainId) ?? null);
    const confirmedTask = (snapshot) => {
        const task = snapshot.tasks.get(dTask.id);
        if (!task || task.chainId !== dTask.chainId || task.status !== 'done'
            || snapshot.chains.get(dTask.chainId)?.status !== 'awaiting-merge-confirm'
            || canonicalDigest(snapshot.contracts?.active.get(dTask.chainId) ?? null) !== active)
            return undefined;
        const fresh = resolveCloseoutInputs(task, snapshot);
        return fresh.kind === 'resolved' && canonicalDigest(fresh.inputs) === confirmed ? task : undefined;
    };
    let anyFailed = false;
    for (const input of resolution.inputs) {
        let release;
        let result = 'failed';
        try {
            const repoRoot = resolveApprovedRepoRoot(input.repoDir);
            release = acquireCloseoutLock(repoRoot);
            const snapshot = await kanban.snapshot();
            const task = confirmedTask(snapshot);
            if (!task)
                throw new Error('Chain or confirmed delivery changed before repository closeout');
            result = alreadyClosedOut(snapshot, task, input, git) ? 'merged'
                : await executeMerge(kanban, snapshot, task, input, git, verifyWorktreeIdle, false);
        }
        catch (error) {
            result = 'failed';
            await kanban.comment(dTask.id, `${MERGE_FAILED_PREFIX} repository ${input.repoDir} closeout could not start: ${redactGitError(error)}; restore the approved delivery and retry.`, 'system');
        }
        finally {
            if (release) {
                try {
                    release();
                }
                catch (error) {
                    await kanban.comment(dTask.id, `${MERGE_CLEANUP_FAILED_PREFIX} repository ${input.repoDir} closeout lock was preserved and must be inspected before the next closeout: ${redactGitError(error)}`, 'system');
                }
            }
        }
        if (result !== 'merged') {
            anyFailed = true;
            await kanban.comment(dTask.id, `${MERGE_FAILED_PREFIX} repository ${input.repoDir} was not closed out; inspect the failure above, restore that repository's approved delivery evidence, and retry.`, 'system');
        }
    }
    if (anyFailed)
        return 'failed';
    const snapshot = await kanban.snapshot();
    if (!confirmedTask(snapshot)) {
        await kanban.comment(dTask.id, MERGE_FAILED_PREFIX + ' ' + paths + ': confirmed delivery changed before completion; restore the approved evidence and retry.', 'system');
        return 'failed';
    }
    await kanban.completeChainMerge(dTask.chainId);
    return 'merged';
}
export function isCheckoutBoundDelivery(input) {
    if (!input.worktreeDir)
        return false;
    return samePath(input.worktreeDir, input.repoDir);
}
function remoteBranchSha(git, repoDir, branch, remote) {
    const output = safeRun(git, ['ls-remote', '--heads', remote, `refs/heads/${branch}`], repoDir).trim();
    if (!output)
        return null;
    const [sha, ref] = output.split(/\s+/);
    if (!sha || ref !== `refs/heads/${branch}`)
        return null;
    return /^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(sha) ? sha : null;
}
function isAncestor(git, ancestor, descendant, repoDir) {
    try {
        safeRun(git, ['merge-base', '--is-ancestor', ancestor, descendant], repoDir);
        return true;
    }
    catch {
        return false;
    }
}
async function runCheckoutBoundCloseout(kanban, state, dTask, input, git, finalizeChain = true) {
    const { repoDir, targetBranch, mergeTarget } = input;
    if (mergeTarget === null)
        return 'failed';
    const deliveryCommit = input.deliveryCommit;
    const fail = async (detail) => {
        await closeoutComment(kanban, dTask, input.repoDir, `${MERGE_FAILED_PREFIX} ${detail}`);
        return 'failed';
    };
    if (!isAbsolute(repoDir) || !existsSync(repoDir))
        return fail('TARGET_REPO must be an existing absolute directory');
    if (!branchIsSafe(git, targetBranch, repoDir))
        return fail('TARGET_BRANCH is missing or invalid');
    const branches = closeoutBranches(state, dTask, targetBranch, repoDir);
    if (!branches.explicit && (targetBranch === 'main' || targetBranch === 'master')) {
        return fail('protected target branch requires a supported review-based merge path');
    }
    if (mergeTarget === 'main' || mergeTarget === 'master') {
        return fail('protected merge target requires a supported review-based merge path');
    }
    if (input.featureBranch !== targetBranch)
        return fail('checkout-bound delivery must use the approved target branch');
    try {
        if (!samePath(safeRun(git, ['rev-parse', '--show-toplevel'], repoDir), repoDir)) {
            return fail('TARGET_REPO does not resolve to the Git repository root');
        }
    }
    catch (error) {
        return fail(`TARGET_REPO is not a Git repository root: ${redactGitError(error)}`);
    }
    const approved = approvedPolicyForRepo(state, dTask.chainId, repoDir);
    if (!approved || approved.binding.targetBranch !== targetBranch) {
        return fail('approved delivery policy is unavailable or does not match the target');
    }
    const policy = approved.policy;
    if (!deliveryCommit || !/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(deliveryCommit)) {
        return fail('checkout-bound closeout found no valid D delivery commit; no merge was attempted');
    }
    const anchor = deliveryAnchorForRepo(state.runtime, dTask.id, repoDir, samePath);
    if (!anchor || anchor.chainId !== dTask.chainId || anchor.taskId !== dTask.id
        || anchor.branch !== targetBranch
        || !samePath(anchor.repoDir, repoDir) || !input.worktreeDir || !samePath(anchor.worktreeDir, input.worktreeDir)) {
        return fail('checkout-bound closeout found no delivery anchor binding this delivery to the approved repository and target branch');
    }
    try {
        safeRun(git, ['merge-base', '--is-ancestor', deliveryCommit, `refs/heads/${targetBranch}`], repoDir);
    }
    catch (error) {
        return fail(`the delivered commit is not contained in refs/heads/${targetBranch}: ${redactGitError(error)}; no merge was attempted and the delivery stays accepted`);
    }
    let originUrl = '';
    try {
        originUrl = safeRun(git, ['remote', 'get-url', 'origin'], repoDir).trim();
        if (!originUrl)
            return fail('origin remote is required for the confirmed closeout');
        const pushUrl = safeRun(git, ['remote', 'get-url', '--push', 'origin'], repoDir).trim();
        if (pushUrl !== originUrl)
            return fail('origin fetch and push destinations differ; manual inspection is required');
    }
    catch (error) {
        return fail(`origin remote could not be resolved: ${redactGitError(error)}`);
    }
    const bound = { ...input, originDigest: sha256Utf8(originUrl) };
    try {
        if (!input.worktreeDir || !bound.originDigest)
            return fail('Approved delivery binding is incomplete; restore it and retry.');
        const binding = closeoutBinding(anchor.repoDir, input.worktreeDir, deliveryCommit, bound.originDigest, branches, input.featureBranch);
        const history = closeoutHistory(state, dTask, binding);
        if (!history.hasIntent)
            await recordStage(kanban, state, dTask, bound, 'intent');
        if (!policy.body.featurePushRequired && mergeTarget === targetBranch) {
            const current = await kanban.snapshot();
            const alreadyRecorded = current.events.some(event => event.chainId === dTask.chainId && event.taskId === dTask.id
                && event.author === 'system' && event.kind === 'chain/closeout-stage'
                && event.payload['stage'] === 'workspace-synced' && JSON.stringify(event.payload['binding']) === JSON.stringify(binding));
            if (!alreadyRecorded)
                await recordStage(kanban, current, dTask, bound, 'workspace-synced');
            if (finalizeChain && (await kanban.snapshot()).chains.get(dTask.chainId)?.status === 'awaiting-merge-confirm') {
                await kanban.completeChainMerge(dTask.chainId);
            }
            return 'merged';
        }
        const remoteSha = remoteBranchSha(git, repoDir, mergeTarget, originUrl);
        if (remoteSha) {
            try {
                safeRun(git, ['cat-file', '-e', `${remoteSha}^{commit}`], repoDir);
            }
            catch {
                return fail('remote target commit is unavailable locally; synchronize repository facts before retrying');
            }
        }
        if (!remoteSha || !isAncestor(git, deliveryCommit, remoteSha, repoDir)) {
            if (history.verified || hasMergeDone(state, dTask, input)) {
                return fail('Previously verified delivery is no longer present on the remote target; inspect and restore it before retrying.');
            }
            if (mergeTarget !== targetBranch)
                return fail('Remote merge target changed during verification; refresh the repository and retry.');
            const targetTip = safeRun(git, ['rev-parse', `refs/heads/${mergeTarget}^{commit}`], repoDir);
            if (targetTip !== deliveryCommit) {
                return fail('target branch moved beyond the accepted delivery; inspect and publish it before retrying');
            }
            safeRun(git, ['push', originUrl, `${deliveryCommit}:refs/heads/${mergeTarget}`], repoDir);
        }
        const publishedSha = remoteBranchSha(git, repoDir, mergeTarget, originUrl);
        if (!publishedSha) {
            return fail(`origin does not expose refs/heads/${mergeTarget} after the closeout push; the delivery stays accepted`);
        }
        if (!isAncestor(git, deliveryCommit, publishedSha, repoDir)) {
            return fail(`origin does not contain the delivered commit after the closeout push; the delivery stays accepted`);
        }
        await recordStage(kanban, await kanban.snapshot(), dTask, bound, 'remote-verified');
        if (!finalizeChain && mergeTarget !== targetBranch) {
            if (!await fastForwardMainWorktree(kanban, dTask, bound, git))
                return 'failed';
            await recordStage(kanban, await kanban.snapshot(), dTask, bound, 'workspace-synced');
        }
        if (!hasMergeDone(state, dTask, input)) {
            await kanban.comment(dTask.id, `${MERGE_DONE_PREFIX} delivery verified at origin; hash=${deliveryCommit}; repo=${JSON.stringify(input.repoDir)}`, 'system');
        }
        if (finalizeChain && (await kanban.snapshot()).chains.get(dTask.chainId)?.status === 'awaiting-merge-confirm') {
            await kanban.completeChainMerge(dTask.chainId);
        }
        return 'merged';
    }
    catch (error) {
        return fail(`checkout-bound closeout failed: ${redactGitError(error)}; the delivery stays accepted and no merge was performed`);
    }
}
/** 幂等判定只信刚从 origin 获取的远端祖先关系；本地祖先关系不算已合入。 */
export function isAlreadyMerged(repoDir, targetBranch, featureBranch, git) {
    try {
        safeRun(git, ['merge-base', '--is-ancestor', featureBranch, `origin/${targetBranch}`], repoDir);
        return true;
    }
    catch {
        return false;
    }
}
function localBranchExists(git, repoDir, branch) {
    try {
        safeRun(git, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repoDir);
        return true;
    }
    catch {
        return false;
    }
}
function fetchRemoteBranch(git, repoDir, branch, remote) {
    safeRun(git, ['fetch', remote, `+refs/heads/${branch}:refs/remotes/origin/${branch}`], repoDir);
}
/** 确认工作区确实注册在目标仓库下；外部 Git 目录或未注册路径一律视为不可清理。 */
function registeredWorktree(repoDir, worktreeDir, git) {
    if (!isAbsolute(worktreeDir) || !existsSync(worktreeDir))
        return undefined;
    if (commonGitDir(repoDir, git) !== commonGitDir(worktreeDir, git))
        return undefined;
    return worktreeEntries(safeRun(git, ['worktree', 'list', '--porcelain'], repoDir))
        .find((entry) => samePath(entry.path, worktreeDir));
}
function hasMergeDone(state, task, input) {
    const multi = resolveApprovedRepoBindings(state, task.chainId).length > 1;
    return state.events.some(event => event.chainId === task.chainId && event.taskId === task.id &&
        event.kind === 'task/commented' && event.author === 'system' && String(event.payload['body'] ?? '').startsWith(MERGE_DONE_PREFIX)
        && (!multi || String(event.payload['body']).endsWith('; repo=' + JSON.stringify(input.repoDir))));
}
async function fastForwardMainWorktree(kanban, dTask, input, git) {
    const syncBranch = input.mergeTarget;
    if (syncBranch === null)
        return false;
    try {
        const currentBranch = safeRun(git, ['branch', '--show-current'], input.repoDir);
        if (currentBranch !== syncBranch)
            return true;
        const targetSha = safeRun(git, ['rev-parse', `origin/${syncBranch}`], input.repoDir);
        const incoming = safeRun(git, ['diff', '--name-only', '-z', 'HEAD', targetSha], input.repoDir)
            .split('\0').filter(Boolean);
        const dirty = statusPaths(safeRun(git, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching'], input.repoDir));
        const conflicts = dirty.filter((path) => incoming.some((remotePath) => pathOverlaps(path, remotePath)));
        if (conflicts.length) {
            await closeoutComment(kanban, dTask, input.repoDir, `${FF_CONFLICT_PREFIX} main worktree has local changes on incoming paths: ${conflicts.join(', ')}; files preserved; fast-forward skipped`);
            return false;
        }
        // Pin the inspected commit and let Git reject ignored files created after the preflight.
        safeRun(git, ['merge', '--ff-only', '--no-overwrite-ignore', targetSha], input.repoDir);
        return true;
    }
    catch (error) {
        await closeoutComment(kanban, dTask, input.repoDir, `${FF_CONFLICT_PREFIX} fast-forward failed: ${redactGitError(error)}; main worktree left unchanged`);
        return false;
    }
}
async function removeFeatureWorktree(kanban, dTask, input, git) {
    const path = input.worktreeDir;
    if (!path) {
        await closeoutComment(kanban, dTask, input.repoDir, `${MERGE_CLEANUP_FAILED_PREFIX} D handoff has no worktree_dir; feature branch was kept`);
        return false;
    }
    try {
        if (!isAbsolute(path))
            throw new Error('D worktree path is not absolute');
        if (!existsSync(path)) {
            const registered = worktreeEntries(safeRun(git, ['worktree', 'list', '--porcelain'], input.repoDir))
                .some((entry) => samePath(entry.path, path));
            if (registered)
                throw new Error('missing worktree is still registered; manual inspection is required');
            return true;
        }
        if (samePath(path, input.repoDir)) {
            throw new Error('D worktree path is missing, non-absolute, or points at the repository root');
        }
        const entry = registeredWorktree(input.repoDir, path, git);
        if (!entry || entry.branch !== `refs/heads/${input.featureBranch}`) {
            throw new Error('D worktree is not registered in the target repository at the declared feature branch');
        }
        const actualBranch = safeRun(git, ['rev-parse', '--abbrev-ref', 'HEAD'], path);
        if (actualBranch !== input.featureBranch)
            throw new Error('D worktree checked-out branch does not match the declared feature branch');
        const dirty = safeRun(git, ['status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching'], path);
        if (dirty)
            throw new Error('D worktree contains modified, untracked or ignored files; preserved at ' + path);
        safeRun(git, ['worktree', 'remove', path], input.repoDir);
        if (existsSync(path))
            throw new Error('Git reported worktree removal but the directory still exists at ' + path);
        return true;
    }
    catch (error) {
        await closeoutComment(kanban, dTask, input.repoDir, `${MERGE_CLEANUP_FAILED_PREFIX} feature worktree preserved: ${redactGitError(error)}`);
        return false;
    }
}
function removeTemporaryWorktree(repoDir, tempRoot, tempPath, git) {
    try {
        if (tempPath && existsSync(tempPath)) {
            const entry = registeredWorktree(repoDir, tempPath, git);
            if (!entry)
                throw new Error('temporary checkout is not registered under target repository');
            safeRun(git, ['worktree', 'remove', tempPath], repoDir);
            if (existsSync(tempPath))
                throw new Error('temporary worktree directory remains at ' + tempPath);
        }
        if (existsSync(tempRoot))
            rmdirSync(tempRoot);
        return null;
    }
    catch (error) {
        return redactGitError(error) + (tempPath ? ` (temporary worktree: ${tempPath})` : '');
    }
}
async function completeVerifiedMerge(kanban, state, dTask, input, hash) {
    await recordStage(kanban, state, dTask, input, 'remote-verified');
    if (!hasMergeDone(state, dTask, input)) {
        await kanban.comment(dTask.id, `${MERGE_DONE_PREFIX} delivery verified at origin; hash=${hash}; repo=${JSON.stringify(input.repoDir)}`, 'system');
    }
}
async function recordStage(kanban, state, dTask, input, stage) {
    if (!input.worktreeDir || !input.deliveryCommit || !input.originDigest)
        throw new Error('closeout binding is incomplete');
    const branches = closeoutBranches(state, dTask, input.targetBranch, input.repoDir);
    const anchor = state.runtime ? deliveryAnchorForRepo(state.runtime, dTask.id, input.repoDir, samePath) : undefined;
    const binding = closeoutBinding(anchor?.repoDir ?? input.repoDir, input.worktreeDir, input.deliveryCommit, input.originDigest, branches, input.featureBranch);
    const stages = repoStages(state, dTask, binding.repoDir);
    const history = resolveApprovedRepoBindings(state, dTask.chainId).length > 1 ? stages : stages.slice(-1);
    const existing = history.some(event => event.payload['stage'] === stage
        && canonicalDigest(event.payload['binding']) === canonicalDigest(binding));
    if (!existing)
        await kanban.recordCloseoutStage(dTask.chainId, dTask.id, stage, binding);
}
/**
 * 临时 worktree 合并 feature，推送 origin 并以远端祖先关系验收；
 * repo/target/feature 元数据或合并、推送、远端验收失败时保持 awaiting，不自动重试；D worktree 清理失败只留警告。
 */
export async function runMergeGate(kanban, state, dTask, rawInput, git = realGitRun, verifyWorktreeIdle, finalizeChain = true) {
    if (state.chains.get(dTask.chainId)?.executionContractVersion !== 2)
        return 'skipped';
    let input = 'mergeTarget' in rawInput ? rawInput : { ...rawInput, mergeTarget: rawInput.targetBranch };
    const { repoDir, featureBranch } = input;
    const approvedRepos = resolveApprovedRepoBindings(state, dTask.chainId);
    if (approvedRepos.length && !approvedRepos.some(binding => samePath(binding.repoDir, input.repoDir))) {
        await closeoutComment(kanban, dTask, input.repoDir, MERGE_FAILED_PREFIX + ' ' + repoDir + ': restore the approved repository before retrying.');
        return 'failed';
    }
    const branches = closeoutBranches(state, dTask, input.targetBranch, input.repoDir);
    if ((!branches || !branches.explicit) && (input.mergeTarget === 'main' || input.mergeTarget === 'master')) {
        await closeoutComment(kanban, dTask, input.repoDir, `${MERGE_FAILED_PREFIX} protected target branch requires a supported review-based merge path`);
        return 'failed';
    }
    if (branches && (input.targetBranch !== branches.targetBranch || input.mergeTarget !== branches.mergeTarget
        || (branches.explicit && !('mergeTarget' in rawInput)))) {
        await closeoutComment(kanban, dTask, input.repoDir, `${MERGE_FAILED_PREFIX} merge-target-drift: approved delivery branch is ${branches.targetBranch} and approved mergeTarget is ${branches.mergeTarget ?? 'none'}; restore the approved values and retry.`);
        return 'failed';
    }
    const rootCheckout = isCheckoutBoundDelivery(input);
    const mode = closeoutMode(branches, !rootCheckout);
    if (mode === 'deliver-only') {
        const fail = async (detail) => {
            await closeoutComment(kanban, dTask, input.repoDir, MERGE_FAILED_PREFIX + ' ' + detail);
            return 'failed';
        };
        const approved = approvedPolicyForRepo(state, dTask.chainId, repoDir);
        if (!approved || featureBranch !== branches.targetBranch)
            return fail('Approved deliver-only policy does not match the delivery; restore it and retry.');
        const validPolicy = validatePolicy(approved.policy.body);
        if (!validPolicy.ok)
            return fail(validPolicy.code + ': ' + validPolicy.nextAction);
        const commit = input.deliveryCommit;
        if (!commit || !/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(commit))
            return fail('D delivery commit is missing or invalid; provide the accepted commit and retry.');
        const anchor = deliveryAnchorForRepo(state.runtime, dTask.id, repoDir, samePath);
        if (!input.worktreeDir || !anchor || anchor.chainId !== dTask.chainId || anchor.taskId !== dTask.id
            || !samePath(anchor.repoDir, repoDir) || !samePath(anchor.worktreeDir, input.worktreeDir)
            || anchor.branch !== branches.targetBranch)
            return fail('D delivery anchor does not match the approved branch and worktree; restore the anchor and retry.');
        try {
            if (verifyWorktreeIdle && !await verifyWorktreeIdle(dTask, input.worktreeDir))
                return fail('Delivery worktree remains active; stop work and retry.');
            const head = safeRun(git, ['rev-parse', '--verify', 'HEAD^{commit}'], input.worktreeDir);
            const branch = safeRun(git, ['branch', '--show-current'], input.worktreeDir);
            const dirty = safeRun(git, ['status', '--porcelain=v1', '--untracked-files=no'], input.worktreeDir);
            if (head !== commit || branch !== branches.targetBranch || dirty)
                return fail('Delivery worktree must hold the accepted commit on the approved branch with no tracked changes; restore it and retry.');
            const binding = closeoutBinding(anchor.repoDir, input.worktreeDir, commit, sha256Utf8('dsh-swarm:deliver-only'), branches, featureBranch);
            const history = closeoutHistory(state, dTask, binding);
            if (!history.hasIntent)
                await kanban.recordCloseoutStage(dTask.chainId, dTask.id, 'intent', binding);
            const current = await kanban.snapshot();
            if (!current.events.some(event => event.chainId === dTask.chainId && event.taskId === dTask.id
                && event.author === 'system' && event.kind === 'chain/closeout-stage' && event.payload['stage'] === 'workspace-synced'
                && JSON.stringify(event.payload['binding']) === JSON.stringify(binding)))
                await kanban.recordCloseoutStage(dTask.chainId, dTask.id, 'workspace-synced', binding);
            if (finalizeChain && (await kanban.snapshot()).chains.get(dTask.chainId)?.status === 'awaiting-merge-confirm')
                await kanban.completeChainMerge(dTask.chainId);
            return 'merged';
        }
        catch (error) {
            return fail('Delivery evidence verification failed: ' + redactGitError(error) + '; restore the delivery and retry.');
        }
    }
    if (input.mergeTarget === null) {
        await closeoutComment(kanban, dTask, input.repoDir, MERGE_FAILED_PREFIX + ' Approved merge target is unavailable; restore the policy and retry.');
        return 'failed';
    }
    if (mode === 'publish')
        return runCheckoutBoundCloseout(kanban, state, dTask, input, git, finalizeChain);
    if (branches.explicit && (input.mergeTarget === 'main' || input.mergeTarget === 'master')) {
        await closeoutComment(kanban, dTask, input.repoDir, MERGE_FAILED_PREFIX + ' protected merge target requires a supported review-based merge path; select another target for ' + repoDir + ' and retry.');
        return 'failed';
    }
    const targetBranch = input.mergeTarget;
    // 阶段一：输入校验。分支、提交、交付锚点、远端身份与既有收尾意图必须一致。
    let tempRoot = '';
    let tempPath = null;
    let initialTargetSha = null;
    let mergedTargetSha = null;
    let rollbackTargetRef = false;
    let verified = false;
    let pushAttempted = false;
    let result = 'failed';
    let failure = '';
    try {
        if (!isAbsolute(repoDir) || !existsSync(repoDir))
            throw new Error('TARGET_REPO must be an existing absolute directory');
        if (!branchIsSafe(git, targetBranch, repoDir))
            throw new Error('TARGET_BRANCH is missing or invalid; choose a valid branch before retrying');
        if (targetBranch === 'main' || targetBranch === 'master')
            throw new Error('protected target branch requires a supported review-based merge path');
        if (!branchIsSafe(git, featureBranch, repoDir))
            throw new Error('D feature branch metadata is missing or invalid; repair the handoff before retrying');
        if (targetBranch === featureBranch)
            throw new Error('target and feature branches must be distinct');
        if (!input.deliveryCommit || !/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(input.deliveryCommit)) {
            throw new Error('D delivery commit is missing or invalid');
        }
        const deliveryCommit = input.deliveryCommit;
        const repoRoot = safeRun(git, ['rev-parse', '--show-toplevel'], repoDir);
        if (!samePath(repoRoot, repoDir))
            throw new Error('TARGET_REPO does not resolve to the Git repository root');
        const anchor = state.runtime ? deliveryAnchorForRepo(state.runtime, dTask.id, repoDir, samePath) : undefined;
        if (!anchor || anchor.chainId !== dTask.chainId || anchor.taskId !== dTask.id
            || anchor.branch !== featureBranch || !input.worktreeDir
            || !samePath(anchor.repoDir, repoDir)
            || !samePath(anchor.worktreeDir, input.worktreeDir)) {
            throw new Error('D delivery anchor does not match the approved repository and worktree');
        }
        // A delivery made in the repository root must never be removed. An already
        // published delivery can be verified without preparing a merge checkout.
        if (rootCheckout && deliveryCommit && approvedPolicyForRepo(state, dTask.chainId, repoDir)?.policy.body.featurePushRequired) {
            const remote = safeRun(git, ['remote', 'get-url', 'origin'], repoDir);
            const tip = remoteBranchSha(git, repoDir, targetBranch, remote);
            if (tip && isAncestor(git, deliveryCommit, tip, repoDir)) {
                return runCheckoutBoundCloseout(kanban, state, dTask, input, git, finalizeChain);
            }
        }
        // 推送前先确认工作区可安全处理：无法证明无活动时在推送前停止，
        // 避免出现"远端已合入但报告失败"的误导状态。
        if (existsSync(input.worktreeDir) && (!verifyWorktreeIdle || !await verifyWorktreeIdle(dTask, input.worktreeDir))) {
            throw new Error('host worktree activity could not be verified; merge and cleanup are held');
        }
        const originUrl = safeRun(git, ['remote', 'get-url', 'origin'], repoDir);
        if (!originUrl.trim())
            throw new Error('origin remote is required for the confirmed merge');
        const pushUrl = safeRun(git, ['remote', 'get-url', '--push', 'origin'], repoDir);
        if (pushUrl !== originUrl)
            throw new Error('origin fetch and push destinations differ; manual inspection is required');
        const originDigest = sha256Utf8(originUrl);
        const binding = closeoutBinding(anchor.repoDir, input.worktreeDir, deliveryCommit, originDigest, branches, featureBranch);
        input = { ...input, originDigest };
        const history = closeoutHistory(state, dTask, binding);
        if (!existsSync(anchor.worktreeDir) && (!history.hasIntent || !history.verified)) {
            throw new Error('missing D worktree has no persisted remote verification');
        }
        const featureExists = localBranchExists(git, repoDir, featureBranch);
        if (!featureExists && !hasMergeDone(state, dTask, input)) {
            throw new Error('D feature branch is missing before merge was recorded');
        }
        if (featureExists && safeRun(git, ['rev-parse', `refs/heads/${featureBranch}^{commit}`], repoDir) !== input.deliveryCommit) {
            throw new Error('D feature branch no longer points to the delivered commit');
        }
        if (!history.hasIntent)
            await recordStage(kanban, state, dTask, input, 'intent');
        const remoteTargetExists = remoteBranchExists(git, repoDir, targetBranch, originUrl);
        if (remoteTargetExists)
            fetchRemoteBranch(git, repoDir, targetBranch, originUrl);
        if ((history.verified || hasMergeDone(state, dTask, input))
            && (!remoteTargetExists || !isAlreadyMerged(repoDir, targetBranch, deliveryCommit, git))) {
            throw new Error('previously verified delivery is no longer present on the remote target; manual inspection is required');
        }
        // 阶段二：合入与推送。
        const localTargetExists = localBranchExists(git, repoDir, targetBranch);
        const targetExists = remoteTargetExists || localTargetExists;
        if (input.greenfield && !remoteTargetExists) {
            const featureSha = deliveryCommit;
            if (!localTargetExists)
                safeRun(git, ['branch', targetBranch, featureSha], repoDir);
            else if (safeRun(git, ['rev-parse', `refs/heads/${targetBranch}`], repoDir) !== featureSha) {
                throw new Error(`greenfield target ${targetBranch} exists locally without origin and does not match the feature branch`);
            }
            const hash = featureSha;
            pushAttempted = true;
            safeRun(git, ['push', originUrl, `${featureSha}:refs/heads/${targetBranch}`], repoDir);
            fetchRemoteBranch(git, repoDir, targetBranch, originUrl);
            safeRun(git, ['merge-base', '--is-ancestor', featureSha, `origin/${targetBranch}`], repoDir);
            verified = true;
            await completeVerifiedMerge(kanban, state, dTask, input, hash);
            result = 'merged';
        }
        else {
            if (!targetExists)
                throw new Error(`target branch ${targetBranch} is absent locally and on origin`);
            if (remoteTargetExists && isAlreadyMerged(repoDir, targetBranch, deliveryCommit, git)) {
                const hash = safeRun(git, ['rev-parse', `origin/${targetBranch}`], repoDir);
                await completeVerifiedMerge(kanban, state, dTask, input, hash);
                result = state.chains.get(dTask.chainId)?.status === 'awaiting-merge-confirm' ? 'merged' : 'skipped';
                verified = true;
            }
            else {
                if (!localTargetExists)
                    safeRun(git, ['branch', targetBranch, `origin/${targetBranch}`], repoDir);
                const targetIsCheckedOut = branchCheckedOut(git, repoDir, targetBranch);
                const targetSha = safeRun(git, ['rev-parse', `refs/heads/${targetBranch}`], repoDir);
                if (!targetIsCheckedOut) {
                    const localAtRemote = (() => {
                        try {
                            safeRun(git, ['merge-base', '--is-ancestor', `refs/heads/${targetBranch}`, `origin/${targetBranch}`], repoDir);
                            return true;
                        }
                        catch {
                            return false;
                        }
                    })();
                    const remoteAtLocal = (() => {
                        try {
                            safeRun(git, ['merge-base', '--is-ancestor', `origin/${targetBranch}`, `refs/heads/${targetBranch}`], repoDir);
                            return true;
                        }
                        catch {
                            return false;
                        }
                    })();
                    if (!localAtRemote && remoteAtLocal)
                        throw new Error(`local target branch ${targetBranch} contains unpublished commits; review or synchronize it before confirming`);
                    if (!localAtRemote && !remoteAtLocal)
                        throw new Error(`local and origin/${targetBranch} have diverged; synchronize the target branch before confirming`);
                }
                initialTargetSha = targetSha;
                rollbackTargetRef = !targetIsCheckedOut;
                tempRoot = mkdtempSync(join(tmpdir(), 'dsh-swarm-merge-'));
                tempPath = join(tempRoot, 'target');
                if (targetIsCheckedOut)
                    safeRun(git, ['worktree', 'add', '--detach', tempPath, `origin/${targetBranch}`], repoDir);
                else {
                    safeRun(git, ['worktree', 'add', tempPath, targetBranch], repoDir);
                    safeRun(git, ['merge', '--ff-only', `origin/${targetBranch}`], tempPath);
                }
                safeRun(git, ['merge', '--no-ff', deliveryCommit, '-m', `[AI-GEN] merge ${featureBranch} into ${targetBranch} after DT pass`], tempPath);
                mergedTargetSha = safeRun(git, ['rev-parse', 'HEAD'], tempPath);
                pushAttempted = true;
                safeRun(git, ['push', originUrl, `HEAD:refs/heads/${targetBranch}`], tempPath);
                fetchRemoteBranch(git, repoDir, targetBranch, originUrl);
                safeRun(git, ['merge-base', '--is-ancestor', deliveryCommit, `origin/${targetBranch}`], repoDir);
                verified = true;
                await completeVerifiedMerge(kanban, state, dTask, input, mergedTargetSha);
                result = 'merged';
            }
        }
    }
    catch (error) {
        failure = redactGitError(error);
        result = 'failed';
        if (pushAttempted && !verified) {
            try {
                await recordStage(kanban, await kanban.snapshot(), dTask, input, 'remote-uncertain');
            }
            catch (stageError) {
                failure += `; unable to record uncertain remote result: ${redactGitError(stageError)}`;
            }
        }
    }
    finally {
        if (tempRoot) {
            const cleanupError = removeTemporaryWorktree(repoDir, tempRoot, tempPath, git);
            if (cleanupError && verified) {
                await closeoutComment(kanban, dTask, input.repoDir, `${MERGE_CLEANUP_FAILED_PREFIX} temporary merge worktree preserved: ${cleanupError}`);
                result = 'failed';
            }
            else if (cleanupError && !failure) {
                failure = cleanupError;
                result = 'failed';
            }
        }
        if (!verified && rollbackTargetRef && initialTargetSha && mergedTargetSha && tempPath && !existsSync(tempPath)) {
            try {
                safeRun(git, ['update-ref', `refs/heads/${targetBranch}`, initialTargetSha, mergedTargetSha], repoDir);
            }
            catch (error) {
                failure += `; target ref rollback failed: ${redactGitError(error)}`;
            }
        }
    }
    if (result === 'failed') {
        const tempNote = tempPath && existsSync(tempPath) ? `; temporary worktree preserved at ${tempPath}` : '';
        await closeoutComment(kanban, dTask, input.repoDir, `${MERGE_FAILED_PREFIX} merge ${featureBranch} → ${targetBranch} failed: ${failure || 'remote verification failed'}${tempNote}`);
        return 'failed';
    }
    if (result === 'merged') {
        // 阶段三：同步与清理收尾。
        if (!await fastForwardMainWorktree(kanban, dTask, input, git))
            return 'failed';
        await recordStage(kanban, await kanban.snapshot(), dTask, input, 'workspace-synced');
        const current = await kanban.snapshot();
        if ([...current.runtime.attempts.values()].some(attempt => attempt.identity.target.kind === 'task' && attempt.identity.target.taskId === dTask.id && attempt.status !== 'settled')) {
            await closeoutComment(kanban, dTask, input.repoDir, `${MERGE_CLEANUP_FAILED_PREFIX} delivery attempt is not settled; feature worktree preserved`);
            return 'failed';
        }
        if (input.worktreeDir && existsSync(input.worktreeDir)
            && (!verifyWorktreeIdle || !await verifyWorktreeIdle(dTask, input.worktreeDir))) {
            await closeoutComment(kanban, dTask, input.repoDir, `${MERGE_CLEANUP_FAILED_PREFIX} host worktree activity could not be verified; feature worktree preserved`);
            return 'failed';
        }
        // 清理是内务：合入已在远端验收、工作区已同步。临时 worktree 里若还有未跟踪产物
        // （P 清单副本等），只保留现场并留痕，不再把已完成的合入挂成未完成。
        const removed = !rootCheckout && await removeFeatureWorktree(kanban, dTask, input, git);
        if (removed) {
            try {
                if (localBranchExists(git, repoDir, featureBranch)) {
                    if (branchCheckedOut(git, repoDir, featureBranch)
                        || safeRun(git, ['rev-parse', `refs/heads/${featureBranch}^{commit}`], repoDir) !== input.deliveryCommit) {
                        throw new Error('feature branch is checked out or no longer points to the delivered commit');
                    }
                    safeRun(git, ['branch', '-d', featureBranch], repoDir);
                }
            }
            catch (error) {
                await closeoutComment(kanban, dTask, input.repoDir, `${MERGE_CLEANUP_FAILED_PREFIX} feature branch preserved: ${redactGitError(error)}`);
            }
            await recordStage(kanban, await kanban.snapshot(), dTask, input, 'cleanup-completed');
        }
        if (finalizeChain && (await kanban.snapshot()).chains.get(dTask.chainId)?.status === 'awaiting-merge-confirm') {
            await kanban.completeChainMerge(dTask.chainId);
        }
    }
    return result;
}
function mergeInputProblem(dTask, state) {
    const targetRepo = resolveTargetRepoDir(dTask, state);
    if (targetRepo.kind === 'rejected')
        return targetRepo.reason;
    if (!existsSync(resolve(targetRepo.repoDir)))
        return `Approved TARGET_REPO does not exist: ${targetRepo.repoDir}; rebuild the chain with a fresh /openspec and approve one valid file-prefetch repository target`;
    const chain = state.chains.get(dTask.chainId);
    const card = chain?.specCardId ? state.specCards.get(chain.specCardId) : undefined;
    if (chain?.executionContractVersion === 2 && !resolveApprovedBranchSemantics(state, dTask.chainId)) {
        // v2 的唯一分支权威是已批准 policy；缺失时修 D 卡没有意义。
        return 'the approved policy target branch cannot be resolved; repair the persisted contract binding (not the D card body) before retrying';
    }
    const target = chain?.executionContractVersion === 2
        ? resolveApprovedBranchSemantics(state, dTask.chainId)?.targetBranch ?? ''
        : typeof card?.targetBranch === 'string' && card.targetBranch.trim()
            ? card.targetBranch.trim() : dTask.body?.match(/TARGET_BRANCH\s*=\s*(\S+)/)?.[1] ?? '';
    if (!target)
        return 'TARGET_BRANCH is missing; confirm the target branch in planning and repair the D card';
    if (!isSafeBranchName(target))
        return `TARGET_BRANCH is invalid: ${target}`;
    const branch = String(state.handoffs.get(dTask.id)?.metadata['branch'] ?? '').trim();
    if (!branch)
        return 'D feature branch metadata is missing; repair the handoff before retrying';
    if (!isSafeBranchName(branch))
        return `D feature branch metadata is invalid: ${branch}`;
    return 'merge input could not be resolved; repair TARGET_REPO, TARGET_BRANCH, or feature branch metadata';
}
/** 同一条链的合入在本进程内只允许一个在途任务。 */
const activeMerges = new Map();
export function mergeDAfterReview(kanban, chainId, verifyWorktreeIdle, executeMerge = runMergeGate) {
    const existing = activeMerges.get(chainId);
    if (existing)
        return existing;
    const pending = mergeDAfterReviewOnce(kanban, chainId, executeMerge, verifyWorktreeIdle);
    activeMerges.set(chainId, pending);
    void pending.finally(() => {
        if (activeMerges.get(chainId) === pending)
            activeMerges.delete(chainId);
    }).catch(() => undefined);
    return pending;
}
async function mergeDAfterReviewOnce(kanban, chainId, executeMerge, verifyWorktreeIdle) {
    const state = await kanban.snapshot();
    const w3Tasks = [...state.tasks.values()].filter(task => task.chainId === chainId && task.assignee === 'w' && task.mode === 'kb' && task.status === 'done'
        && state.contracts?.publications.get(task.id)?.phase === 'w3');
    if (w3Tasks.length !== 1)
        return 'failed';
    const selected = selectFinalDParent(state, chainId, w3Tasks[0].parents);
    if (!selected.ok)
        return 'failed';
    const dTask = selected.finalD;
    const resolved = resolveCloseoutInputs(dTask, state);
    return runRepoCloseouts(kanban, state, dTask, resolved, executeMerge, realGitRun, verifyWorktreeIdle);
}
function logLine(file, message) {
    try {
        writeFileSync(file, new Date().toISOString() + ' ' + redactGitError(message) + '\n', { flag: 'a' });
    }
    catch { /* 日志仅用于观测 */ }
}
/** 启动时回报等待收尾的链；是否重放收尾由收尾阶段留痕决定。 */
export async function reconcilePendingMerges(_kanban, state, logFile) {
    const pending = [];
    for (const [chainId, chain] of state.chains) {
        if (chain.status !== 'awaiting-merge-confirm')
            continue;
        pending.push(chainId);
        logLine(logFile, `[merge-reconcile] chain=${chainId} is awaiting closeout`);
    }
    return pending;
}
