import { execFile } from 'node:child_process';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { isHostAbsolutePath as isAbsolute } from '../domain/path-containment.js';
import { dirname, join, resolve, sep } from 'node:path';
import { baseCommitRefCandidates, isSafeBranchName } from '../domain/branch-name.js';
import { canonicalizeAuthorizationPath, isPathInside, pathsOverlap } from '../dispatcher/target-repo.js';
import { checkRegisteredWorktree, worktreeGitEnv } from './worktree-binding.js';
/** The exact approved worktree path; checkout has no separate worktree. */
export function approvedWorktreePath(binding) {
    if (binding.executionDir && resolve(binding.executionDir) !== resolve(binding.repoDir))
        return binding.executionDir;
    return binding.executionMode === 'in-repo-worktree' && binding.worktreeName
        ? join(binding.repoDir, '.worktree', binding.worktreeName) : undefined;
}
async function git(repo, args, signal) {
    if (signal?.aborted)
        throw new Error('worktree bootstrap cancelled');
    const env = worktreeGitEnv();
    return new Promise((resolveResult, reject) => {
        execFile('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: 15_000, maxBuffer: 1024 * 1024, signal, env }, (error, stdout, stderr) => {
            if (error)
                reject(new Error(`git ${args.join(' ')} failed: ${stderr || error.message}`));
            else
                resolveResult(stdout.trim());
        });
    });
}
const needsBootstrap = (binding) => !(!binding.executionMode && !binding.executionDir)
    && !(binding.executionMode === 'checkout' && !approvedWorktreePath(binding) && !binding.baselineSha);
async function prepare(bindings, workspaceDir, signal) {
    if (signal?.aborted)
        throw new Error('worktree bootstrap cancelled');
    if (bindings.every(binding => !needsBootstrap(binding)))
        return { workspace: workspaceDir, prepared: [] };
    if (!isAbsolute(workspaceDir) || workspaceDir !== workspaceDir.trim())
        throw new Error('workspace path must be absolute; correct the workspace and retry');
    const workspace = await realpath(workspaceDir);
    const prepared = [];
    for (const binding of bindings) {
        if (signal?.aborted)
            throw new Error('worktree bootstrap cancelled');
        if (!needsBootstrap(binding))
            continue;
        if (!isAbsolute(binding.repoDir) || binding.repoDir !== binding.repoDir.trim())
            throw new Error('approved repository path must be absolute; correct the policy and retry');
        const repo = await realpath(binding.repoDir);
        if (!isPathInside(repo, workspace))
            throw new Error(`repository ${repo} is outside the approved workspace; correct the policy and retry`);
        const root = await realpath(await git(repo, ['rev-parse', '--show-toplevel'], signal));
        if (root !== repo)
            throw new Error(`approved repository ${repo} is not its Git root; correct the policy and retry`);
        if (!isSafeBranchName(binding.targetBranch) || !binding.baselineSha || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(binding.baselineSha))
            throw new Error('approved target branch and exact baseline SHA are required; correct the policy and retry');
        const baseline = await git(repo, ['rev-parse', '--verify', '--end-of-options', `${binding.baselineSha}^{commit}`], signal);
        if (baseline.toLowerCase() !== binding.baselineSha.toLowerCase())
            throw new Error('approved baseline must resolve to the exact commit; refresh approval and retry');
        if (binding.baseBranch) {
            if (approvedWorktreePath(binding)) {
                // Worktree creation uses baselineSha; the main checkout may stay on
                // any branch. Verify the approved base ref still names that commit.
                let current = null;
                for (const ref of baseCommitRefCandidates(binding.baseBranch)) {
                    try {
                        current = await git(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', ref + '^{commit}'], signal);
                        break;
                    }
                    catch { /* try the next candidate ref */ }
                }
                if (!current)
                    throw new Error(`approved base branch ${binding.baseBranch} is unavailable; refresh the checklist and request approval again`);
                if (current !== baseline)
                    throw new Error('Approved base baseline changed; refresh the checklist and request approval again');
            }
            else {
                const branch = await git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'], signal);
                if (branch !== binding.baseBranch)
                    throw new Error(`repository base branch ${branch} differs from ${binding.baseBranch}; restore the approved base branch and retry`);
            }
        }
        let execution;
        if (binding.executionMode === 'in-repo-worktree') {
            if (!binding.worktreeName || !/^[A-Za-z0-9._-]+$/.test(binding.worktreeName) || binding.worktreeName === '.' || binding.worktreeName === '..')
                throw new Error('worktreeName must be one safe directory name; correct the policy and retry');
            execution = approvedWorktreePath({ ...binding, repoDir: repo, executionDir: undefined });
            if (binding.executionDir && resolve(binding.executionDir) !== execution)
                throw new Error('executionDir must match the approved in-repository worktree path; correct the policy and retry');
        }
        else
            execution = binding.executionDir ?? repo;
        if (!isAbsolute(execution) || execution !== execution.trim() || !isPathInside(execution, workspace))
            throw new Error('executionDir must be inside the approved workspace; correct the policy and retry');
        if (canonicalizeAuthorizationPath(execution) !== resolve(execution))
            throw new Error('executionDir path resolves through a symlink; approve the canonical path and retry');
        execution = resolve(execution);
        if (execution.split(/[\\/]+/).some(segment => segment.toLowerCase() === '.git'))
            throw new Error('executionDir must not enter Git metadata; choose another path and retry');
        const commonDir = await realpath(await git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'], signal));
        let exists = true;
        try {
            await lstat(execution);
        }
        catch (error) {
            if (error.code !== 'ENOENT')
                throw error;
            exists = false;
        }
        prepared.push({ binding, repo, execution, exists, commonDir });
    }
    // A checkout that needs no Git operations still owns its repository directory.
    for (const entry of prepared) {
        for (const other of bindings) {
            if (other !== entry.binding && pathsOverlap(entry.execution, other.repoDir)) {
                throw new Error('executionDir overlaps another approved repository; choose separate paths and retry');
            }
        }
        for (const other of prepared) {
            if (isPathInside(entry.execution, other.commonDir) || isPathInside(entry.execution, join(other.repo, '.git')))
                throw new Error('executionDir must not enter Git metadata; choose another path and retry');
            if (entry !== other && pathsOverlap(entry.execution, other.execution))
                throw new Error('approved execution paths overlap; select separate paths and retry');
            if (entry.execution !== other.repo && isPathInside(other.repo, entry.execution))
                throw new Error('executionDir must not contain an approved repository; choose another path and retry');
        }
    }
    return { workspace, prepared };
}
async function listWorktrees(repo, signal) {
    const output = await git(repo, ['worktree', 'list', '--porcelain', '-z'], signal);
    return output.split('\0\0').filter(Boolean).map(block => {
        const fields = block.split('\0');
        const value = (prefix) => fields.find(field => field.startsWith(prefix))?.slice(prefix.length);
        return { path: value('worktree ') ?? '', head: value('HEAD '), branch: value('branch '),
            locked: fields.some(field => field === 'locked' || field.startsWith('locked ')),
            prunable: fields.some(field => field === 'prunable' || field.startsWith('prunable ')) };
    });
}
function checkMigrationPath(entry, source, bindings) {
    for (const binding of bindings) {
        const destination = approvedWorktreePath(binding);
        if (isPathInside(binding.repoDir, source) || (binding !== entry.binding && isPathInside(source, binding.repoDir))) {
            throw new Error('source worktree overlaps an approved repository root; select a separate source and retry');
        }
        if (destination && (isPathInside(source, destination) || isPathInside(destination, source))) {
            throw new Error('source and destination overlap; select separate paths and retry');
        }
    }
}
async function migrationSource(entry, workspace, bindings, signal) {
    const { binding, repo, execution } = entry;
    const entries = await listWorktrees(repo, signal);
    const candidates = entries.filter(item => item.branch === `refs/heads/${binding.targetBranch}`);
    if (candidates.length > 1)
        throw new Error('multiple worktrees occupy the target branch; resolve the ambiguous source and retry');
    const occupied = candidates[0];
    if (!occupied || resolve(occupied.path) === execution)
        return undefined;
    if (occupied === entries[0])
        throw new Error('target branch is checked out in the main checkout; choose an unoccupied branch and retry');
    if (occupied.locked || occupied.prunable)
        throw new Error('source worktree is locked or unavailable; unlock or restore it and retry');
    if (!isAbsolute(occupied.path) || canonicalizeAuthorizationPath(occupied.path) !== resolve(occupied.path))
        throw new Error('source worktree path is not canonical; select a valid source and retry');
    const source = await realpath(occupied.path);
    checkMigrationPath(entry, source, bindings);
    // All three roots are canonical. Resolving .worktree itself would authorize a redirected directory.
    const allowed = [join(workspace, '.worktree'), join(repo, '.worktree')].some(parent => source.startsWith(parent + sep));
    if (!allowed || !isPathInside(source, workspace))
        throw new Error('source worktree is outside approved migration roots; select another branch and retry');
    if (occupied.head?.toLowerCase() !== binding.baselineSha.toLowerCase())
        throw new Error('source worktree HEAD differs from approved baseline; restore the commit and retry');
    const registered = await checkRegisteredWorktree({ targetRepoDir: repo, worktreeDir: source, workspaceDir: workspace, targetBranch: binding.targetBranch, executionDir: source, signal });
    if (registered.kind !== 'registered')
        throw new Error(`${registered.reason}; restore the registered source and retry`);
    const head = await git(source, ['rev-parse', '--verify', 'HEAD'], signal);
    if (head.toLowerCase() !== binding.baselineSha.toLowerCase())
        throw new Error('source worktree HEAD differs from approved baseline; restore the commit and retry');
    if (await git(source, ['status', '--porcelain=v1', '--untracked-files=all'], signal))
        throw new Error('source worktree is dirty; clean it and retry');
    return source;
}
/** Read-only migration plan; only registered, clean linked worktrees are candidates. */
export async function planWorktreeMoves(bindings, workspaceDir, signal) {
    const { workspace, prepared } = await prepare(bindings, workspaceDir, signal);
    const moves = {};
    for (const entry of prepared) {
        if (entry.execution === entry.repo)
            continue;
        const source = await migrationSource(entry, workspace, bindings, signal);
        if (source) {
            if (entry.exists)
                throw new Error('approved destination is occupied; clear the conflict and retry');
            moves[entry.binding.repoDir] = source;
        }
    }
    return moves;
}
/** Bootstrap only the exact approved paths, after the caller's admission checks. */
export async function bootstrapDeliveryWorktrees(bindings, workspaceDir, signal, approvedMoves = {}) {
    const { workspace, prepared } = await prepare(bindings, workspaceDir, signal);
    for (const entry of prepared) {
        const source = approvedMoves[entry.binding.repoDir];
        if (source && !entry.exists)
            checkMigrationPath(entry, source, bindings);
    }
    for (const entry of prepared) {
        const { binding, repo, execution, exists } = entry;
        if (signal?.aborted)
            throw new Error('worktree bootstrap cancelled');
        if (!exists) {
            if (execution === repo)
                throw new Error('approved checkout is unavailable; restore it and retry');
            const source = await migrationSource(entry, workspace, bindings, signal);
            try {
                if (source) {
                    if (approvedMoves[binding.repoDir] !== source)
                        throw new Error('worktree move source differs from approval; request approval for the current source and retry');
                    await mkdir(dirname(execution), { recursive: true });
                    if (canonicalizeAuthorizationPath(execution) !== execution)
                        throw new Error('executionDir path changed through a symlink; approve the canonical path and retry');
                    await git(repo, ['worktree', 'move', '--', source, execution], signal);
                }
                else {
                    if (approvedMoves[binding.repoDir])
                        throw new Error('approved move source is no longer registered; refresh approval and retry');
                    const ref = `refs/heads/${binding.targetBranch}`;
                    const branchLines = await git(repo, ['for-each-ref', '--format=%(refname) %(objectname)', ref], signal);
                    const branchHead = branchLines.split('\n').find(line => line.startsWith(`${ref} `))?.slice(ref.length + 1);
                    if (branchHead && branchHead.toLowerCase() !== binding.baselineSha.toLowerCase())
                        throw new Error(`branch ${binding.targetBranch} differs from approved baseline; restore the branch or select another and retry`);
                    await git(repo, branchHead
                        ? ['worktree', 'add', '--', execution, binding.targetBranch]
                        : ['worktree', 'add', '-b', binding.targetBranch, '--', execution, binding.baselineSha], signal);
                }
            }
            catch (error) {
                throw new Error(`${String(error)}; approved worktrees already created are retained for retry. Resolve the branch or directory conflict and retry.`);
            }
        }
        const registered = await checkRegisteredWorktree({
            targetRepoDir: repo, worktreeDir: execution, workspaceDir: workspace,
            targetBranch: binding.targetBranch, baseBranch: binding.baseBranch, executionDir: execution,
            executionMode: binding.executionMode, worktreeName: binding.worktreeName, signal,
        });
        if (registered.kind !== 'registered')
            throw new Error(`${registered.reason}; restore or select the approved worktree and retry. Previously created worktrees are retained.`);
        const head = await git(execution, ['rev-parse', '--verify', 'HEAD'], signal);
        if (head.toLowerCase() !== binding.baselineSha.toLowerCase())
            throw new Error(`worktree HEAD ${head} differs from approved baseline ${binding.baselineSha}; restore the approved commit or use a new branch and retry`);
        const status = await git(execution, ['status', '--porcelain=v1', '--untracked-files=no'], signal);
        if (status)
            throw new Error('approved worktree has tracked changes; restore a clean worktree and retry');
    }
}
