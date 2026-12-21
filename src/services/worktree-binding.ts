import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isPathInside } from '../dispatcher/target-repo.js';

export interface WorktreeBindingInput {
  targetRepoDir: string;
  worktreeDir: unknown;
  /** The chain workspace directory; when set, the worktree must stay inside it. */
  workspaceDir?: string;
  signal?: AbortSignal;
}

export type WorktreeBindingResult =
  | { kind: 'bound'; workdir: string; commonDir: string }
  | { kind: 'bounce'; reason: string }
  | { kind: 'alarm-skip'; reason: string };

export type RegisteredWorktreeResult =
  | { kind: 'registered'; workdir: string; branch: string; commonDir: string }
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
  if (input.workspaceDir !== undefined && !isPathInside(workdir, input.workspaceDir))
    return { kind: 'bounce', reason: `worktree outside chain workspace: ${workdir} is not inside ${input.workspaceDir}; command not executed` };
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
  baseBranch?: string | null;
  executionDir?: string;
  executionMode?: 'checkout' | 'in-repo-worktree';
  worktreeName?: string;
  signal?: AbortSignal;
}): Promise<RegisteredWorktreeResult> {
  const binding = await checkWorktreeBinding(input);
  if (binding.kind !== 'bound') return binding;

  let targetRoot: string;
  try { targetRoot = await realpath(input.targetRepoDir); }
  catch { return { kind: 'alarm-skip', reason: 'approved target repository unavailable; bootstrap not run' }; }
  if (input.executionDir !== undefined) {
    let approvedDir: string;
    try {
      if (!isAbsolute(input.executionDir) || input.executionDir !== input.executionDir.trim()) throw new Error();
      approvedDir = await realpath(input.executionDir);
    } catch {
      return { kind: 'bounce', reason: 'execution-dir-conflict: approved executionDir must be an existing absolute worktree; correct the policy path and retry' };
    }
    if (approvedDir !== binding.workdir) {
      return { kind: 'bounce', reason: 'execution-dir-conflict: worktree must equal the approved executionDir; select the approved directory and retry' };
    }
    if (input.executionMode === 'in-repo-worktree') {
      let modeDir: string;
      try { modeDir = await realpath(join(targetRoot, '.worktree', input.worktreeName ?? '')); }
      catch { return { kind: 'bounce', reason: 'execution-dir-conflict: in-repo-worktree needs its approved worktreeName directory; correct the policy and retry' }; }
      if (!input.worktreeName || modeDir !== approvedDir) {
        return { kind: 'bounce', reason: 'execution-dir-conflict: executionDir must match the in-repo-worktree path; correct the policy and retry' };
      }
    }
  }
  const explicitBase = input.baseBranch !== undefined && input.baseBranch !== null;
  if (explicitBase) {
    if (input.workspaceDir !== undefined && !isPathInside(targetRoot, input.workspaceDir)) {
      return { kind: 'bounce', reason: 'repository root outside chain workspace; choose a worktree and repository inside the chain workspace and retry' };
    }
    // The repository-root checkout defines the delivery branch only when the
    // execution itself happens in that root checkout. Linked worktrees carry
    // their own branch and Git identity, so unrelated work in the root
    // checkout cannot block them.
    if (binding.workdir === targetRoot) {
      const rootBranch = await gitBranch(targetRoot, input.signal);
      if (!rootBranch || rootBranch !== input.baseBranch) {
        return { kind: 'bounce', reason: `repo-root-branch-mismatch: repository root branch ${rootBranch ?? '(detached)'} must match baseBranch ${input.baseBranch}; restore the base branch and retry the worktree binding` };
      }
    }
  }
  if (binding.workdir === targetRoot) {
    const branch = await gitBranch(binding.workdir, input.signal);
    if (!branch) return { kind: 'bounce', reason: 'detached repository root cannot be used for task bootstrap; bootstrap not run' };
    const targetBranch = input.targetBranch?.trim();
    if (targetBranch && branch !== targetBranch) return explicitBase
      ? { kind: 'bounce', reason: `execution-dir-branch-mismatch: execution worktree branch ${branch} must match targetBranch ${targetBranch}; use a separate worktree or change baseBranch to targetBranch and retry` }
      : { kind: 'bounce', reason: `repository root branch ${branch} does not match approved target branch ${targetBranch}; bootstrap not run` };
    const status = await gitStatus(binding.workdir, input.signal);
    if (status === null) return { kind: 'alarm-skip', reason: 'Git status unavailable; bootstrap not run' };
    if (status) return { kind: 'bounce', reason: 'repository root is dirty; commit or stash changes before task bootstrap' };
    return { kind: 'registered', workdir: binding.workdir, branch, commonDir: binding.commonDir };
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
  const approvedDelivery = explicitBase || input.executionDir !== undefined;
  if (approvedDelivery && targetBranchRef && entry.branch !== targetBranchRef) {
    return { kind: 'bounce', reason: `execution-dir-branch-mismatch: execution worktree branch ${entry.branch} must match targetBranch ${targetBranch}; switch the worktree branch or select the approved worktree and retry` };
  }
  if (!approvedDelivery && targetBranchRef && entry.branch === targetBranchRef && !(input.executionMode === 'in-repo-worktree' && inRepoPath)) {
    return { kind: 'bounce', reason: 'target branch worktree cannot be used for task bootstrap; bootstrap not run' };
  }
  return { kind: 'registered', workdir: binding.workdir, branch: entry.branch.slice('refs/heads/'.length), commonDir: binding.commonDir };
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

// Inherited Git selectors must never replace the repository being probed.
export function worktreeGitEnv(): NodeJS.ProcessEnv {
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))), GIT_OPTIONAL_LOCKS: '0' };
}

function runGitProbe(dir: string, args: string[], signal?: AbortSignal): Promise<string | null> {
  return new Promise(resolve => execFile('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 5000, signal, env: worktreeGitEnv() }, (error, stdout) => resolve(error ? null : String(stdout).trim())));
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
        env: worktreeGitEnv(), encoding: 'utf8' as const,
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
        env: worktreeGitEnv(), encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024, killSignal: 'SIGKILL', signal,
      }, (error, stdout) => resolve(error ? null : stdout.trim() || null));
    });
    return commonDir && isAbsolute(commonDir) ? await realpath(commonDir) : null;
  } catch {
    return null;
  }
}
