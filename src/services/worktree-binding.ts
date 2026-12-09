import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

export interface WorktreeBindingInput {
  targetRepoDir: string;
  worktreeDir: unknown;
  signal?: AbortSignal;
}

export type WorktreeBindingResult =
  | { kind: 'bound'; workdir: string; commonDir: string }
  | { kind: 'bounce'; reason: string }
  | { kind: 'alarm-skip'; reason: string };

export type RegisteredWorktreeResult =
  | { kind: 'registered'; workdir: string; branch: string }
  | { kind: 'bounce'; reason: string }
  | { kind: 'alarm-skip'; reason: string };

/** Bind an execution directory to the declared repository, including linked worktrees. */
export async function checkWorktreeBinding(input: WorktreeBindingInput): Promise<WorktreeBindingResult> {
  if (input.signal?.aborted) return { kind: 'alarm-skip', reason: 'worktree identity check cancelled; command not executed' };
  if (!input.targetRepoDir || !isAbsolute(input.targetRepoDir))
    return { kind: 'alarm-skip', reason: 'target repository unavailable; command not executed' };
  if (typeof input.worktreeDir === 'string' && input.worktreeDir !== input.worktreeDir.trim())
    return { kind: 'bounce', reason: 'invalid worktree directory: leading/trailing whitespace; command not executed' };
  if (typeof input.worktreeDir !== 'string' || !input.worktreeDir || !isAbsolute(input.worktreeDir))
    return { kind: 'alarm-skip', reason: 'worktree directory unavailable; command not executed' };
  let workdir: string;
  try { workdir = await realpath(input.worktreeDir); }
  catch { return { kind: 'alarm-skip', reason: 'worktree directory unavailable; command not executed' }; }
  if (workdir !== workdir.trim())
    return { kind: 'bounce', reason: 'invalid canonical worktree directory: leading/trailing whitespace; command not executed' };
  const [targetCommon, worktreeCommon] = await Promise.all([
    gitCommonDir(input.targetRepoDir, input.signal), gitCommonDir(workdir, input.signal),
  ]);
  if (input.signal?.aborted) return { kind: 'alarm-skip', reason: 'worktree identity check cancelled; command not executed' };
  if (targetCommon === null || worktreeCommon === null)
    return { kind: 'alarm-skip', reason: 'Git identity unavailable; command not executed' };
  if (targetCommon !== worktreeCommon)
    return { kind: 'bounce', reason: `repository mismatch: target ${input.targetRepoDir}, worktree ${workdir}; command not executed` };
  return { kind: 'bound', workdir, commonDir: targetCommon };
}

/** Require a registered linked worktree of the approved repository, never its root or another branch root. */
export async function checkRegisteredWorktree(input: WorktreeBindingInput & {
  targetBranch?: string | null;
  executionMode?: 'checkout' | 'in-repo-worktree';
  worktreeName?: string;
  signal?: AbortSignal;
}): Promise<RegisteredWorktreeResult> {
  const binding = await checkWorktreeBinding(input);
  if (binding.kind !== 'bound') return binding;

  let targetRoot: string;
  try { targetRoot = await realpath(input.targetRepoDir); }
  catch { return { kind: 'alarm-skip', reason: 'approved target repository unavailable; bootstrap not run' }; }
  if (binding.workdir === targetRoot) {
    const branch = await gitBranch(binding.workdir, input.signal);
    if (!branch) return { kind: 'bounce', reason: 'detached repository root cannot be used for task bootstrap; bootstrap not run' };
    const targetBranch = input.targetBranch?.trim();
    if (targetBranch && branch !== targetBranch) return { kind: 'bounce', reason: `repository root branch ${branch} does not match approved target branch ${targetBranch}; bootstrap not run` };
    const status = await gitStatus(binding.workdir, input.signal);
    if (status === null) return { kind: 'alarm-skip', reason: 'Git status unavailable; bootstrap not run' };
    if (status) return { kind: 'bounce', reason: 'repository root is dirty; commit or stash changes before task bootstrap' };
    return { kind: 'registered', workdir: binding.workdir, branch };
  }

  const listing = await readWorktreeList(input.targetRepoDir, input.signal);
  if (input.signal?.aborted) return { kind: 'alarm-skip', reason: 'worktree registration check cancelled; bootstrap not run' };
  if (listing.error) return { kind: 'alarm-skip', reason: 'Git worktree list unavailable; bootstrap not run: ' + listing.error };
  const entry = await findWorktree(listing.stdout, binding.workdir);
  if (input.signal?.aborted) return { kind: 'alarm-skip', reason: 'worktree registration check cancelled; bootstrap not run' };
  if (!entry) return { kind: 'bounce', reason: 'path is not a registered worktree of the approved target repository; bootstrap not run' };
  if (!entry.branch) return { kind: 'bounce', reason: 'detached worktree cannot be used for task bootstrap; bootstrap not run' };
  const targetBranch = input.targetBranch?.trim();
  const targetBranchRef = targetBranch
    ? targetBranch.startsWith('refs/heads/') ? targetBranch : `refs/heads/${targetBranch}`
    : '';
  const rel = targetRoot === binding.workdir ? '' : binding.workdir.startsWith(targetRoot + '/') ? binding.workdir.slice(targetRoot.length + 1).split('/') : [];
  const inRepoPath = rel.length === 2 && rel[0] === '.worktree' && rel[1] === input.worktreeName;
  if (targetBranchRef && entry.branch === targetBranchRef && !(input.executionMode === 'in-repo-worktree' && inRepoPath)) {
    return { kind: 'bounce', reason: 'target branch worktree cannot be used for task bootstrap; bootstrap not run' };
  }
  return { kind: 'registered', workdir: binding.workdir, branch: entry.branch.slice('refs/heads/'.length) };
}

async function gitBranch(dir: string, signal?: AbortSignal): Promise<string | null> {
  return runGitProbe(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD'], signal);
}

async function gitStatus(dir: string, signal?: AbortSignal): Promise<string | null> {
  // Tracked changes alter the delivered code; untracked files (the P
  // checklist copy) are not part of the commit and carry their own
  // verification.
  return runGitProbe(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=no'], signal);
}

function runGitProbe(dir: string, args: string[], signal?: AbortSignal): Promise<string | null> {
  return new Promise(resolve => execFile('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 5000, signal }, (error, stdout) => resolve(error ? null : String(stdout).trim())));
}

function readWorktreeList(
  repoDir: string,
  signal?: AbortSignal,
): Promise<{ stdout: string; error?: string }> {
  return new Promise((resolve) => {
    let attempt = 0;
    const run = (): void => {
      attempt++;
      const options = {
        encoding: 'utf8' as const,
        timeout: 5_000,
        maxBuffer: 1024 * 1024,
        killSignal: 'SIGKILL' as const,
        ...(signal ? { signal } : {}),
      };
      try {
        execFile('git', ['-C', repoDir, 'worktree', 'list', '--porcelain'], options, (error, stdout) => {
          if (error && attempt < 2 && !signal?.aborted) { run(); return; }
          if (error) { resolve({ stdout: '', error: error.message }); return; }
          resolve({ stdout: String(stdout) });
        });
      } catch (error) {
        if (attempt < 2 && !signal?.aborted) { run(); return; }
        resolve({ stdout: '', error: error instanceof Error ? error.message : String(error) });
      }
    };
    run();
  });
}

async function findWorktree(stdout: string, requestedPath: string): Promise<{ branch: string } | undefined> {
  for (const block of stdout.split(/\r?\n\r?\n/)) {
    const path = block.split(/\r?\n/).find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
    const branch = block.split(/\r?\n/).find((line) => line.startsWith('branch '))?.slice('branch '.length);
    if (!path || !branch) continue;
    try {
      if (await realpath(path) === requestedPath) return { branch };
    } catch { /* stale worktree entries are ignored */ }
  }
  return undefined;
}

/** Bound both runtime and output; any probe or canonicalization failure means unknown identity. */
async function gitCommonDir(dir: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const commonDir = await new Promise<string | null>((resolve) => {
      execFile('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
        encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024, killSignal: 'SIGKILL', signal,
      }, (error, stdout) => resolve(error ? null : stdout.trim() || null));
    });
    return commonDir && isAbsolute(commonDir) ? await realpath(commonDir) : null;
  } catch {
    return null;
  }
}
