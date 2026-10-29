// src/dispatcher/merge-gate.ts
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { isSafeBranchName } from '../domain/gate-policy.js';
import { resolveApprovedTargetBranch, resolveTargetRepoDir } from './target-repo.js';
export const MERGE_DONE_PREFIX = '[merge-done]';
export const MERGE_SKIP_PREFIX = '[merge-skip]';
export const MERGE_FAILED_PREFIX = '[merge-failed]';
export const MERGE_CLEANUP_FAILED_PREFIX = '[merge-cleanup-failed]';
export const FF_CONFLICT_PREFIX = '[ff-conflict]';
/** 真实 Git 执行器：不经 shell，所有命令最多运行 60 秒。 */
export function realGitRun(args, cwd) {
    const output = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
    return args.includes('-z') ? output : output.trim();
}
/** 日志与用户评论不保留 URL userinfo、token、密码或授权头。 */
export function redactGitError(error) {
    return String(error)
        .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+(?::[^\s/@]*)?@/gi, '$1[redacted]@')
        .replace(/(authorization|password|passwd|token|secret|credential|api[_-]?key)(\s*[:=]\s*)[^\s,;]+/gi, '$1$2[redacted]')
        .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g, '[redacted]');
}
function safeRun(git, args, cwd) {
    try {
        return git(args, cwd);
    }
    catch (error) {
        throw new Error(redactGitError(error));
    }
}
function branchIsSafe(git, branch, cwd) {
    if (!isSafeBranchName(branch))
        return false;
    try {
        safeRun(git, ['check-ref-format', '--branch', branch], cwd);
        return true;
    }
    catch {
        return false;
    }
}
/** 从 D(execute) 终态卡解析合入输入；不完整输入不能被当成免合入链。 */
export function resolveMergeInput(dTask, state, _fallbackRepo) {
    const target = resolveTargetRepoDir(dTask, state);
    if (target.kind !== 'resolved' || !existsSync(resolve(target.repoDir)))
        return null;
    const repoDir = target.repoDir;
    const chain = state.chains.get(dTask.chainId);
    const card = chain?.specCardId ? state.specCards.get(chain.specCardId) : undefined;
    const isV2 = chain?.executionContractVersion === 2;
    // v2 执行合同只有一个分支权威：已批准 policy 的 RepoBinding。规格卡字段是规划期值，
    // D 卡 body 文本是模型自报，二者都不能在 v2 链上另立来源；权威不可得时直接不可合入。
    // v1 链保留规格卡 → body 的原有回落。
    const approvedBranch = resolveApprovedTargetBranch(state, dTask.chainId);
    const targetBranch = isV2
        ? approvedBranch
        : approvedBranch ?? dTask.body?.match(/TARGET_BRANCH\s*=\s*(\S+)/)?.[1] ?? null;
    const metadata = state.handoffs.get(dTask.id)?.metadata;
    const featureBranch = String(metadata?.['branch'] ?? '').trim();
    if (!targetBranch || !featureBranch || !isSafeBranchName(targetBranch) || !isSafeBranchName(featureBranch))
        return null;
    const worktree = metadata?.['worktree_dir'];
    return {
        repoDir,
        targetBranch,
        featureBranch,
        // v2 链的 greenfield 只认已批准规格卡上的仓库事实；body marker 是模型自报，
        // 不能据此改变合入语义。v1 链保留原有 body marker 行为。
        greenfield: isV2
            ? card?.greenfield === true
            : /GREENFIELD\s*=\s*1/.test(dTask.body ?? ''),
        ...(typeof worktree === 'string' && worktree.trim() ? { worktreeDir: worktree.trim() } : {}),
    };
}
function hasSystemMergeDone(state, dTaskId) {
    return state.events.some((event) => event.taskId === dTaskId && event.kind === 'task/commented' && event.author === 'system' &&
        String(event.payload['body'] ?? '').startsWith(MERGE_DONE_PREFIX));
}
/** 幂等判定只信可信 [merge-done] 留痕或刚从 origin 获取的远端祖先关系。 */
export function isAlreadyMerged(state, dTaskId, repoDir, targetBranch, featureBranch, git) {
    if (hasSystemMergeDone(state, dTaskId))
        return true;
    try {
        safeRun(git, ['merge-base', '--is-ancestor', featureBranch, `origin/${targetBranch}`], repoDir);
        return true;
    }
    catch {
        return false;
    }
}
/** 该链最近 DT pass 是否收敛闸降级（payload.evidence.downgraded）。 */
function lastDtPassDowngraded(state, chainId) {
    const passed = [...state.events]
        .filter((event) => event.kind === 'review/passed')
        .map((event) => ({ event, reviewTask: state.tasks.get(String(event.payload['reviewTaskId'] ?? '')) }))
        .filter(({ reviewTask }) => !!reviewTask && reviewTask.chainId === chainId && reviewTask.assignee === 'dt' && reviewTask.mode === 'review-impl')
        .at(-1);
    const evidence = passed?.event.payload['evidence'];
    return !!evidence?.downgraded;
}
function worktreeEntries(output) {
    return output.trim().split(/\n\s*\n/).filter(Boolean).map((block) => {
        const entry = { path: '' };
        for (const line of block.split('\n')) {
            if (line.startsWith('worktree '))
                entry.path = line.slice('worktree '.length);
            else if (line.startsWith('HEAD '))
                entry.head = line.slice('HEAD '.length);
            else if (line.startsWith('branch '))
                entry.branch = line.slice('branch '.length);
        }
        return entry;
    }).filter((entry) => entry.path.length > 0);
}
function canonical(path) {
    return realpathSync(path);
}
function commonGitDir(path, git) {
    const common = safeRun(git, ['rev-parse', '--git-common-dir'], path);
    return canonical(resolve(path, common));
}
function registeredWorktree(repoDir, worktreeDir, git) {
    if (!isAbsolute(worktreeDir) || !existsSync(worktreeDir))
        return undefined;
    const requested = canonical(worktreeDir);
    const repoCommon = commonGitDir(repoDir, git);
    const worktreeCommon = commonGitDir(worktreeDir, git);
    if (repoCommon !== worktreeCommon)
        return undefined;
    return worktreeEntries(safeRun(git, ['worktree', 'list', '--porcelain'], repoDir))
        .find((entry) => canonical(entry.path) === requested);
}
function remoteBranchExists(git, repoDir, branch) {
    return safeRun(git, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], repoDir).trim().length > 0;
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
function fetchRemoteBranch(git, repoDir, branch) {
    safeRun(git, ['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], repoDir);
}
function branchCheckedOut(git, repoDir, branch) {
    return worktreeEntries(safeRun(git, ['worktree', 'list', '--porcelain'], repoDir))
        .some((entry) => entry.branch === `refs/heads/${branch}`);
}
function hasMergeDoneForChain(state, chainId, dTaskId) {
    return state.events.some((event) => event.chainId === chainId && event.taskId === dTaskId &&
        event.kind === 'task/commented' && event.author === 'system' && String(event.payload['body'] ?? '').startsWith(MERGE_DONE_PREFIX));
}
function statusPaths(status) {
    const entries = status.split('\0');
    const paths = [];
    for (let index = 0; index < entries.length; index++) {
        const entry = entries[index];
        if (!entry)
            continue;
        paths.push(entry.slice(3));
        if (/[RC]/.test(entry.slice(0, 2))) {
            const original = entries[++index];
            if (original)
                paths.push(original);
        }
    }
    return paths;
}
function pathOverlaps(a, b) {
    const left = a.replace(/\\/g, '/').replace(/\/$/, '');
    const right = b.replace(/\\/g, '/').replace(/\/$/, '');
    return left === right || left.startsWith(right + '/') || right.startsWith(left + '/');
}
async function fastForwardMainWorktree(kanban, dTask, input, git) {
    try {
        const currentBranch = safeRun(git, ['branch', '--show-current'], input.repoDir);
        if (currentBranch !== input.targetBranch)
            return;
        const targetSha = safeRun(git, ['rev-parse', `origin/${input.targetBranch}`], input.repoDir);
        const incoming = safeRun(git, ['diff', '--name-only', '-z', 'HEAD', targetSha], input.repoDir)
            .split('\0').filter(Boolean);
        const dirty = statusPaths(safeRun(git, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching'], input.repoDir));
        const conflicts = dirty.filter((path) => incoming.some((remotePath) => pathOverlaps(path, remotePath)));
        if (conflicts.length) {
            await kanban.comment(dTask.id, `${FF_CONFLICT_PREFIX} main worktree has local changes on incoming paths: ${conflicts.join(', ')}; files preserved; fast-forward skipped`, 'system');
            return;
        }
        // Pin the inspected commit and let Git reject ignored files created after the preflight.
        safeRun(git, ['merge', '--ff-only', '--no-overwrite-ignore', targetSha], input.repoDir);
    }
    catch (error) {
        await kanban.comment(dTask.id, `${FF_CONFLICT_PREFIX} fast-forward failed: ${redactGitError(error)}; main worktree left unchanged`, 'system');
    }
}
async function removeFeatureWorktree(kanban, dTask, input, git) {
    const path = input.worktreeDir;
    if (!path) {
        await kanban.comment(dTask.id, `${MERGE_CLEANUP_FAILED_PREFIX} D handoff has no worktree_dir; feature branch was kept`, 'system');
        return;
    }
    try {
        if (!isAbsolute(path) || !existsSync(path) || canonical(path) === canonical(input.repoDir)) {
            throw new Error('D worktree path is missing, non-absolute, or points at the repository root');
        }
        const entry = registeredWorktree(input.repoDir, path, git);
        if (!entry || entry.branch !== `refs/heads/${input.featureBranch}`) {
            throw new Error('D worktree is not registered in the target repository at the declared feature branch');
        }
        const actualBranch = safeRun(git, ['rev-parse', '--abbrev-ref', 'HEAD'], path);
        if (actualBranch !== input.featureBranch)
            throw new Error('D worktree checked-out branch does not match the declared feature branch');
        const dirty = safeRun(git, ['status', '--porcelain=v1', '--untracked-files=all'], path);
        if (dirty)
            throw new Error('D worktree contains modified or untracked files; preserved at ' + path);
        safeRun(git, ['worktree', 'remove', path], input.repoDir);
        if (existsSync(path))
            throw new Error('Git reported worktree removal but the directory still exists at ' + path);
    }
    catch (error) {
        await kanban.comment(dTask.id, `${MERGE_CLEANUP_FAILED_PREFIX} feature worktree preserved: ${redactGitError(error)}`, 'system');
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
async function completeVerifiedMerge(kanban, state, dTask, hash, suffix) {
    await kanban.comment(dTask.id, `${MERGE_DONE_PREFIX} feature branch verified at origin; hash=${hash}${suffix}`, 'system');
    if (state.chains.get(dTask.chainId)?.status === 'awaiting-merge-confirm')
        await kanban.completeChainMerge(dTask.chainId);
}
/**
 * 仅在人工确认后调用。临时 worktree 合并 feature，推送 origin 并以远端祖先关系验收；
 * repo/target/feature 元数据或合并、推送、远端验收失败时保持 awaiting，不自动重试；D worktree 清理失败只留警告。
 */
export async function runMergeGate(kanban, state, dTask, input, git = realGitRun) {
    let tempRoot = '';
    let tempPath = null;
    let initialTargetSha = null;
    let mergedTargetSha = null;
    let rollbackTargetRef = false;
    let verified = false;
    let result = 'failed';
    let failure = '';
    const { repoDir, targetBranch, featureBranch } = input;
    const suffix = lastDtPassDowngraded(state, dTask.chainId) ? '（verdict=downgraded pass，收敛闸降级通过后合入）' : '';
    try {
        if (!isAbsolute(repoDir) || !existsSync(repoDir))
            throw new Error('TARGET_REPO must be an existing absolute directory');
        if (!branchIsSafe(git, targetBranch, repoDir))
            throw new Error('TARGET_BRANCH is missing or invalid; choose a valid branch before retrying');
        if (!branchIsSafe(git, featureBranch, repoDir))
            throw new Error('D feature branch metadata is missing or invalid; repair the handoff before retrying');
        const repoRoot = safeRun(git, ['rev-parse', '--show-toplevel'], repoDir);
        if (canonical(repoRoot) !== canonical(repoDir))
            throw new Error('TARGET_REPO does not resolve to the Git repository root');
        const originUrl = safeRun(git, ['remote', 'get-url', 'origin'], repoDir);
        if (!originUrl.trim())
            throw new Error('origin remote is required for the confirmed merge');
        safeRun(git, ['show-ref', '--verify', '--quiet', `refs/heads/${featureBranch}`], repoDir);
        const remoteTargetExists = remoteBranchExists(git, repoDir, targetBranch);
        if (remoteTargetExists)
            fetchRemoteBranch(git, repoDir, targetBranch);
        const localTargetExists = localBranchExists(git, repoDir, targetBranch);
        const targetExists = remoteTargetExists || localTargetExists;
        if (input.greenfield && !remoteTargetExists) {
            const featureSha = safeRun(git, ['rev-parse', featureBranch], repoDir);
            if (!localTargetExists)
                safeRun(git, ['branch', targetBranch, featureBranch], repoDir);
            else if (safeRun(git, ['rev-parse', `refs/heads/${targetBranch}`], repoDir) !== featureSha) {
                throw new Error(`greenfield target ${targetBranch} exists locally without origin and does not match the feature branch`);
            }
            const hash = safeRun(git, ['rev-parse', featureBranch], repoDir);
            safeRun(git, ['push', '-u', 'origin', `${targetBranch}:refs/heads/${targetBranch}`], repoDir);
            fetchRemoteBranch(git, repoDir, targetBranch);
            safeRun(git, ['merge-base', '--is-ancestor', featureBranch, `origin/${targetBranch}`], repoDir);
            verified = true;
            await completeVerifiedMerge(kanban, state, dTask, hash, suffix);
            result = 'merged';
        }
        else {
            if (!targetExists)
                throw new Error(`target branch ${targetBranch} is absent locally and on origin`);
            if (isAlreadyMerged(state, dTask.id, repoDir, targetBranch, featureBranch, git)) {
                const hash = safeRun(git, ['rev-parse', `origin/${targetBranch}`], repoDir);
                if (!hasMergeDoneForChain(state, dTask.chainId, dTask.id)) {
                    await completeVerifiedMerge(kanban, state, dTask, hash, suffix);
                    result = 'merged';
                }
                else {
                    if (state.chains.get(dTask.chainId)?.status === 'awaiting-merge-confirm') {
                        await kanban.completeChainMerge(dTask.chainId);
                        result = 'merged'; // crash recovery: remote merge was logged but chain completion was not.
                    }
                    else
                        result = 'skipped';
                }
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
                safeRun(git, ['merge', '--no-ff', featureBranch, '-m', `[AI-GEN] merge ${featureBranch} into ${targetBranch} after DT pass`], tempPath);
                mergedTargetSha = safeRun(git, ['rev-parse', 'HEAD'], tempPath);
                safeRun(git, ['push', 'origin', `HEAD:refs/heads/${targetBranch}`], tempPath);
                fetchRemoteBranch(git, repoDir, targetBranch);
                safeRun(git, ['merge-base', '--is-ancestor', featureBranch, `origin/${targetBranch}`], repoDir);
                verified = true;
                await completeVerifiedMerge(kanban, state, dTask, mergedTargetSha, suffix);
                result = 'merged';
            }
        }
    }
    catch (error) {
        failure = redactGitError(error);
        result = 'failed';
    }
    finally {
        if (tempRoot) {
            const cleanupError = removeTemporaryWorktree(repoDir, tempRoot, tempPath, git);
            if (cleanupError && verified) {
                await kanban.comment(dTask.id, `${MERGE_CLEANUP_FAILED_PREFIX} temporary merge worktree preserved: ${cleanupError}`, 'system');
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
        await kanban.comment(dTask.id, `${MERGE_FAILED_PREFIX} merge ${featureBranch} → ${targetBranch} failed: ${failure || 'remote verification failed'}${tempNote}`, 'system');
        return 'failed';
    }
    if (result === 'merged') {
        await fastForwardMainWorktree(kanban, dTask, input, git);
        await removeFeatureWorktree(kanban, dTask, input, git);
    }
    return result;
}
function mergeInputProblem(dTask, state, _fallbackRepo) {
    const targetRepo = resolveTargetRepoDir(dTask, state);
    if (targetRepo.kind === 'rejected')
        return targetRepo.reason;
    if (!existsSync(resolve(targetRepo.repoDir)))
        return `Approved TARGET_REPO does not exist: ${targetRepo.repoDir}; rebuild the chain with a fresh /openspec and approve one valid file-prefetch repository target`;
    const chain = state.chains.get(dTask.chainId);
    const card = chain?.specCardId ? state.specCards.get(chain.specCardId) : undefined;
    if (chain?.executionContractVersion === 2 && !resolveApprovedTargetBranch(state, dTask.chainId)) {
        // v2 的唯一分支权威是已批准 policy；缺失时修 D 卡没有意义。
        return 'the approved policy target branch cannot be resolved; repair the persisted contract binding (not the D card body) before retrying';
    }
    const target = typeof card?.targetBranch === 'string' && card.targetBranch.trim()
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
/** 人工 confirm-merge handler：输入有误时明确失败，绝不把解析失败当作 merge-skip。 */
export async function mergeDAfterReview(kanban, chainId, fallbackRepo, executeMerge = runMergeGate) {
    const state = await kanban.snapshot();
    const dTask = [...state.tasks.values()].find((task) => task.chainId === chainId && task.assignee === 'd' && (task.mode === 'execute' || task.mode === 'align') && task.status === 'done');
    if (!dTask)
        return 'failed';
    const input = resolveMergeInput(dTask, state, fallbackRepo);
    if (!input) {
        await kanban.comment(dTask.id, `${MERGE_FAILED_PREFIX} ${mergeInputProblem(dTask, state, fallbackRepo)}`, 'system');
        return 'failed';
    }
    return executeMerge(kanban, state, dTask, input);
}
function logLine(file, message) {
    try {
        writeFileSync(file, new Date().toISOString() + ' ' + redactGitError(message) + '\n', { flag: 'a' });
    }
    catch { /* 日志仅用于观测 */ }
}
/** 启动只回报 awaiting 链；重启后仍由人类确认，不补跑历史 completed 链。 */
export async function reconcilePendingMerges(_kanban, state, _fallbackRepo, logFile) {
    const pending = [];
    for (const [chainId, chain] of state.chains) {
        if (chain.status !== 'awaiting-merge-confirm')
            continue;
        pending.push(chainId);
        logLine(logFile, `[merge-reconcile] chain=${chainId} remains awaiting human confirmation; no merge started`);
    }
    return pending;
}
