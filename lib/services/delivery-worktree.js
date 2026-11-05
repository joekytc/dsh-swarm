import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { checkRegisteredWorktree, checkWorktreeBinding } from './worktree-binding.js';
const taskLocks = new Map();
/** Prepare an isolated branch at the approved D baseline and reject any identity drift. */
export async function prepareDeliveryWorktree(input) {
    const lockKey = JSON.stringify([input.chainId, input.taskId]);
    const previous = taskLocks.get(lockKey) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolveGate) => { release = resolveGate; });
    const tail = previous.then(() => gate);
    taskLocks.set(lockKey, tail);
    try {
        await waitForTaskTurn(previous, input.signal);
        return await prepareLocked(input);
    }
    finally {
        release();
        if (taskLocks.get(lockKey) === tail) {
            void tail.then(() => {
                if (taskLocks.get(lockKey) === tail)
                    taskLocks.delete(lockKey);
            });
        }
    }
}
async function waitForTaskTurn(previous, signal) {
    if (!signal)
        return previous;
    assertNotCancelled(signal);
    let onAbort;
    const cancelled = new Promise((_resolve, reject) => {
        onAbort = () => reject(new Error('delivery worktree preparation cancelled'));
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted)
            onAbort();
    });
    try {
        await Promise.race([previous, cancelled]);
        assertNotCancelled(signal);
    }
    finally {
        signal.removeEventListener('abort', onAbort);
    }
}
async function prepareLocked(input) {
    assertNotCancelled(input.signal);
    if (!input.chainId.trim() || !input.taskId.trim())
        throw new Error('delivery worktree identity is incomplete');
    if (!isAbsolute(input.repoDir) || input.repoDir !== input.repoDir.trim())
        throw new Error('approved delivery repository path is invalid');
    if (!isAbsolute(input.storageDir) || input.storageDir !== input.storageDir.trim())
        throw new Error('delivery worktree storage path is invalid');
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(input.baseSha))
        throw new Error('approved delivery base SHA is invalid');
    if (input.sourceTaskId !== null && !input.sourceTaskId.trim())
        throw new Error('delivery worktree source task is invalid');
    const repoDir = input.repoDir;
    const canonicalRepoDir = await realpath(input.repoDir);
    const repoRoot = await realpath((await git(canonicalRepoDir, ['rev-parse', '--show-toplevel'], input.signal)).trim());
    const commonGitDir = await realpath((await git(canonicalRepoDir, ['rev-parse', '--path-format=absolute', '--git-common-dir'], input.signal)).trim());
    const resolvedBase = (await git(canonicalRepoDir, ['rev-parse', '--verify', '--end-of-options', `${input.baseSha}^{commit}`], input.signal)).trim();
    if (resolvedBase.toLowerCase() !== input.baseSha.toLowerCase())
        throw new Error('approved delivery base SHA does not resolve to the exact commit');
    const key = createHash('sha256').update(`${input.chainId}\0${input.taskId}`).digest('hex').slice(0, 32);
    const branch = `dsh-swarm/${key}`;
    if (input.existingAnchor) {
        return verifyPersistedAnchor(input, input.existingAnchor, { repoDir, repoRoot, commonGitDir, branch });
    }
    await mkdir(input.storageDir, { recursive: true });
    const storageRoot = await realpath(input.storageDir);
    if (storageRoot === resolve(storageRoot, '..') || storageRoot === '/')
        throw new Error('delivery worktree storage root is unsafe');
    const managedRoot = join(storageRoot, 'delivery-worktrees');
    await mkdir(managedRoot, { recursive: true });
    if ((await lstat(managedRoot)).isSymbolicLink())
        throw new Error('delivery worktree storage root must not be a symlink');
    const canonicalManagedRoot = await realpath(managedRoot);
    if (!isWithin(storageRoot, canonicalManagedRoot))
        throw new Error('delivery worktree storage escaped its configured root');
    const worktreeDir = join(canonicalManagedRoot, key);
    if (isWithin(repoRoot, worktreeDir))
        throw new Error('delivery worktree storage must be outside the approved repository');
    let exists = await pathExists(worktreeDir);
    if (exists) {
        await verifyUnboundCandidate({ repoDir, worktreeDir, branch, baseSha: input.baseSha, commonGitDir, signal: input.signal });
    }
    else {
        if (await branchExists(repoDir, branch, input.signal)) {
            throw new Error('delivery worktree branch exists without its bound worktree');
        }
        try {
            await git(repoDir, ['worktree', 'add', '--quiet', '-b', branch, '--', worktreeDir, input.baseSha], input.signal);
        }
        catch (error) {
            assertNotCancelled(input.signal);
            exists = await pathExists(worktreeDir);
            if (!exists)
                throw error;
            // A competing dispatcher may have completed the same deterministic add.
            await verifyUnboundCandidate({ repoDir, worktreeDir, branch, baseSha: input.baseSha, commonGitDir, signal: input.signal });
        }
        await verifyUnboundCandidate({ repoDir, worktreeDir, branch, baseSha: input.baseSha, commonGitDir, signal: input.signal });
    }
    const status = await git(repoDir, ['-C', worktreeDir, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], input.signal);
    const statusBytes = Buffer.from(status, 'utf8');
    return {
        repoDir,
        commonGitDir,
        worktreeDir,
        branch,
        baseSha: input.baseSha.toLowerCase(),
        sourceTaskId: input.sourceTaskId,
        initialStatusSha256: createHash('sha256').update(statusBytes).digest('hex'),
        initialFiles: [],
    };
}
async function verifyPersistedAnchor(input, anchor, expected) {
    const identity = anchor.identity;
    if (anchor.chainId !== input.chainId || anchor.taskId !== input.taskId
        || identity.target.kind !== 'task' || identity.target.chainId !== input.chainId || identity.target.taskId !== input.taskId
        || anchor.repoDir !== expected.repoDir || anchor.commonGitDir !== expected.commonGitDir
        || anchor.branch !== expected.branch || anchor.baseSha.toLowerCase() !== input.baseSha.toLowerCase()
        || anchor.sourceTaskId !== input.sourceTaskId || !isAbsolute(anchor.worktreeDir)) {
        throw new Error('persisted delivery worktree anchor mismatch');
    }
    assertNotCancelled(input.signal);
    let worktreeDir;
    try {
        worktreeDir = await realpath(anchor.worktreeDir);
    }
    catch {
        throw new Error('persisted delivery worktree is unavailable');
    }
    if (worktreeDir !== anchor.worktreeDir || worktreeDir === expected.repoRoot || isWithin(expected.repoRoot, worktreeDir)) {
        throw new Error('persisted delivery worktree path is unsafe');
    }
    const binding = await checkRegisteredWorktree({ targetRepoDir: expected.repoDir, worktreeDir, signal: input.signal });
    if (binding.kind !== 'registered' || binding.branch !== expected.branch) {
        throw new Error('persisted delivery worktree is not the registered anchored branch');
    }
    const gitBinding = await checkWorktreeBinding({ targetRepoDir: expected.repoDir, worktreeDir });
    if (gitBinding.kind !== 'bound' || gitBinding.commonDir !== expected.commonGitDir) {
        throw new Error('persisted delivery worktree Git identity changed');
    }
    const head = (await git(worktreeDir, ['rev-parse', '--verify', 'HEAD'], input.signal)).trim();
    const ancestor = await gitExitCode(worktreeDir, ['merge-base', '--is-ancestor', anchor.baseSha, head], input.signal);
    if (ancestor !== 0)
        throw new Error('persisted delivery worktree no longer descends from its approved base');
    return {
        repoDir: anchor.repoDir,
        commonGitDir: anchor.commonGitDir,
        worktreeDir: anchor.worktreeDir,
        branch: anchor.branch,
        baseSha: anchor.baseSha,
        sourceTaskId: anchor.sourceTaskId,
        initialStatusSha256: anchor.initialStatusSha256,
        initialFiles: structuredClone(anchor.initialFiles),
    };
}
async function verifyUnboundCandidate(input) {
    assertNotCancelled(input.signal);
    const info = await lstat(input.worktreeDir);
    if (!info.isDirectory() || info.isSymbolicLink())
        throw new Error('unbound delivery worktree path is not a directory');
    const registered = await checkRegisteredWorktree({ targetRepoDir: input.repoDir, worktreeDir: input.worktreeDir, signal: input.signal });
    if (registered.kind !== 'registered' || registered.branch !== input.branch) {
        throw new Error('unbound delivery worktree is not the expected registered branch');
    }
    const binding = await checkWorktreeBinding({ targetRepoDir: input.repoDir, worktreeDir: input.worktreeDir });
    if (binding.kind !== 'bound' || binding.commonDir !== input.commonGitDir)
        throw new Error('unbound delivery worktree Git identity mismatch');
    const head = (await git(input.worktreeDir, ['rev-parse', '--verify', 'HEAD'], input.signal)).trim();
    if (head.toLowerCase() !== input.baseSha.toLowerCase())
        throw new Error('unbound delivery worktree is not at the approved base commit');
    const status = await git(input.worktreeDir, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], input.signal);
    if (Buffer.byteLength(status, 'utf8') !== 0)
        throw new Error('unbound delivery worktree is dirty before anchor binding');
}
async function branchExists(repoDir, branch, signal) {
    const exitCode = await gitExitCode(repoDir, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], signal);
    if (exitCode === 0)
        return true;
    if (exitCode === 1)
        return false;
    throw new Error(`cannot inspect delivery branch ${branch}`);
}
async function pathExists(path) {
    try {
        await lstat(path);
        return true;
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return false;
        throw error;
    }
}
async function git(cwd, args, signal) {
    const result = await runGit(cwd, args, signal);
    if (result.exitCode !== 0)
        throw new Error(`git ${args.join(' ')} failed: ${result.stderr || `exit ${result.exitCode}`}`);
    return result.stdout;
}
async function gitExitCode(cwd, args, signal) {
    return (await runGit(cwd, args, signal)).exitCode;
}
function runGit(cwd, args, signal) {
    assertNotCancelled(signal);
    if (process.platform === 'win32') {
        return Promise.reject(new Error('delivery worktree preparation requires supported process-group cancellation'));
    }
    return new Promise((resolveResult, reject) => {
        const child = spawn('git', ['-C', cwd, ...args], {
            detached: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
        });
        const stdout = [];
        const stderr = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let stopped = null;
        let settled = false;
        const stop = (reason) => {
            if (stopped)
                return;
            stopped = reason;
            if (child.pid) {
                try {
                    process.kill(-child.pid, 'SIGKILL');
                }
                catch (error) {
                    if (error.code !== 'ESRCH') {
                        stopped = `${reason}; failed to stop Git process group: ${String(error)}`;
                        child.kill('SIGKILL');
                    }
                }
            }
        };
        const onAbort = () => stop('delivery worktree preparation cancelled');
        const timer = setTimeout(() => stop('delivery worktree Git command timed out'), 15_000);
        const finish = (error, exitCode) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            if (stopped)
                reject(new Error(stopped));
            else if (error)
                reject(new Error(`git ${args.join(' ')} failed: ${error.message}`));
            else if (exitCode === null)
                reject(new Error(`git ${args.join(' ')} terminated without an exit code`));
            else
                resolveResult({ exitCode, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
        };
        child.stdout.on('data', (chunk) => {
            stdoutBytes += chunk.length;
            if (stdoutBytes > 1024 * 1024)
                stop('delivery worktree Git stdout exceeded its limit');
            else
                stdout.push(chunk);
        });
        child.stderr.on('data', (chunk) => {
            stderrBytes += chunk.length;
            if (stderrBytes > 1024 * 1024)
                stop('delivery worktree Git stderr exceeded its limit');
            else
                stderr.push(chunk);
        });
        child.once('error', error => finish(error, null));
        child.once('close', code => finish(null, code));
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted)
            onAbort();
    });
}
function assertNotCancelled(signal) {
    if (signal?.aborted)
        throw new Error('delivery worktree preparation cancelled');
}
function isWithin(root, candidate) {
    const path = relative(root, candidate);
    return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path));
}
