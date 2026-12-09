import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import type { RuntimeDeliveryAnchor, RuntimeIdentity } from '../domain/runtime-execution.js';
import { checkWorktreeBinding } from './worktree-binding.js';

export type DeliveryWorktreeFields = Omit<RuntimeDeliveryAnchor, 'identity' | 'chainId' | 'taskId'>;

export interface ReworkDeliverySource {
  /** The system-recorded source delivery directory. */
  directory: string;
  /** The source delivery branch, as reported by the source D handoff. */
  branch: string;
  /** The source D delivery commit, which is the rework base commit. */
  commit: string;
}

/**
 * Resolve the source delivery facts of a rework D attempt.
 *
 * The source anchor records the source delivery directory; the source handoff
 * records the delivered commit and branch. The anchor's own `baseSha` is the
 * source baseline, not the delivered commit, so the two are never compared for
 * equality. The model-reported `worktree_dir` may only confirm the recorded
 * directory.
 */
export function resolveReworkDeliverySource(input: {
  anchor?: Pick<RuntimeDeliveryAnchor, 'worktreeDir' | 'baseSha'> | undefined;
  handoffMetadata?: Record<string, unknown> | undefined;
}): ReworkDeliverySource {
  const commit = typeof input.handoffMetadata?.['commit_hash'] === 'string'
    ? String(input.handoffMetadata['commit_hash']).trim() : '';
  if (!commit) throw new Error('rework delivery anchor requires a completed source D commit');
  const branch = typeof input.handoffMetadata?.['branch'] === 'string'
    ? String(input.handoffMetadata['branch']).trim() : '';
  if (!branch) throw new Error('rework delivery anchor requires the source D delivery branch');
  const reported = typeof input.handoffMetadata?.['worktree_dir'] === 'string'
    ? String(input.handoffMetadata['worktree_dir']).trim() : '';
  const directory = input.anchor?.worktreeDir ?? (reported || undefined);
  if (!directory || !isAbsolute(directory)) {
    throw new Error('rework delivery anchor requires the source D delivery directory');
  }
  if (input.anchor && reported && reported !== input.anchor.worktreeDir) {
    throw new Error('rework delivery anchor source directory disagrees with the recorded source anchor');
  }
  return { directory, branch, commit };
}

export interface PrepareDeliveryWorktreeInput {
  chainId: string;
  taskId: string;
  repoDir: string;
  targetBranch?: string;
  executionMode?: 'checkout' | 'in-repo-worktree';
  storageDir: string;
  baseSha: string;
  sourceTaskId: string | null;
  /**
   * The checkout that holds `baseSha`.
   *
   * An initial D delivery starts from the approved repository baseline, so the
   * approved checkout is that baseline. A rework D delivery starts from the
   * completed source D commit, which lives on the source delivery branch and
   * not at the approved checkout's HEAD — so the source delivery directory is
   * the only checkout that can be at the approved base commit.
   */
  executionDirectory?: string;
  existingAnchor?: RuntimeDeliveryAnchor;
  signal?: AbortSignal;
}

const taskLocks = new Map<string, Promise<void>>();

/** Bind the approved checkout as this D attempt's execution directory. */
export async function prepareDeliveryWorktree(input: PrepareDeliveryWorktreeInput): Promise<DeliveryWorktreeFields> {
  const lockKey = JSON.stringify([input.chainId, input.taskId]);
  const previous = taskLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  const tail = previous.then(() => gate);
  taskLocks.set(lockKey, tail);
  try {
    await waitForTaskTurn(previous, input.signal);
    return await prepareLocked(input);
  } finally {
    release();
    if (taskLocks.get(lockKey) === tail) {
      void tail.then(() => {
        if (taskLocks.get(lockKey) === tail) taskLocks.delete(lockKey);
      });
    }
  }
}

async function waitForTaskTurn(previous: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return previous;
  assertNotCancelled(signal);
  let onAbort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error('delivery worktree preparation cancelled'));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    await Promise.race([previous, cancelled]);
    assertNotCancelled(signal);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function prepareLocked(input: PrepareDeliveryWorktreeInput): Promise<DeliveryWorktreeFields> {
  assertNotCancelled(input.signal);
  if (!input.chainId.trim() || !input.taskId.trim()) throw new Error('delivery worktree identity is incomplete');
  if (!isAbsolute(input.repoDir) || input.repoDir !== input.repoDir.trim()) throw new Error('approved delivery repository path is invalid');
  if (!isAbsolute(input.storageDir) || input.storageDir !== input.storageDir.trim()) throw new Error('delivery worktree storage path is invalid');
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(input.baseSha)) throw new Error('approved delivery base SHA is invalid');
  if (input.sourceTaskId !== null && !input.sourceTaskId.trim()) throw new Error('delivery worktree source task is invalid');
  if (input.executionDirectory !== undefined
    && (!isAbsolute(input.executionDirectory) || input.executionDirectory !== input.executionDirectory.trim())) {
    throw new Error('delivery execution directory path is invalid');
  }
  const executionMode = input.executionMode ?? 'checkout';

  const repoDir = input.repoDir;
  const canonicalRepoDir = await realpath(input.repoDir);
  const repoRoot = await realpath((await git(canonicalRepoDir, ['rev-parse', '--show-toplevel'], input.signal)).trim());
  const commonGitDir = await realpath((await git(canonicalRepoDir, ['rev-parse', '--path-format=absolute', '--git-common-dir'], input.signal)).trim());
  if (executionMode === 'in-repo-worktree' && input.executionDirectory !== undefined) {
    // Check the declared path before resolving it: a path outside
    // <repo>/.worktree/<name> must be refused with that reason, not with an
    // opaque filesystem error about a directory that may not exist yet.
    const declared = relative(repoRoot, input.executionDirectory).split(sep);
    if (declared.length !== 2 || declared[0] !== '.worktree'
      || !declared[1] || declared[1] === '.' || declared[1] === '..') {
      throw new Error('in-repo worktree execution directory must be exactly <repo>/.worktree/<name>');
    }
  }
  // The execution directory is the checkout that must hold the base commit.
  // For an initial delivery that is the approved checkout; for a rework it is
  // the source delivery directory, where the completed source D commit lives.
  const executionDir = input.executionDirectory === undefined
    ? canonicalRepoDir
    : await realpath(input.executionDirectory);
  if (executionMode === 'in-repo-worktree') {
    const rel = relative(repoRoot, executionDir);
    const parts = rel.split(sep);
    if (parts.length !== 2 || parts[0] !== '.worktree' || !parts[1] || parts[1] === '.' || parts[1] === '..') {
      throw new Error('in-repo worktree execution directory must be exactly <repo>/.worktree/<name>');
    }
  } else if (executionDir !== repoRoot) {
    // An initial delivery starts at the approved checkout, so its execution
    // directory is the repository root. A rework continues on the source D
    // delivery worktree, which is a registered linked worktree of the same
    // repository. Nothing else may serve as the execution directory.
    if (input.sourceTaskId === null
      || !await isRegisteredLinkedWorktree(canonicalRepoDir, executionDir, input.signal)) {
      throw new Error('checkout execution directory must equal the approved repository root');
    }
  }
  const executionCommonGitDir = await realpath((await git(executionDir, ['rev-parse', '--path-format=absolute', '--git-common-dir'], input.signal)).trim());
  if (executionCommonGitDir !== commonGitDir) {
    throw new Error('delivery execution directory belongs to a different Git repository');
  }
  const resolvedBase = (await git(executionDir, ['rev-parse', '--verify', '--end-of-options', `${input.baseSha}^{commit}`], input.signal)).trim();
  if (resolvedBase.toLowerCase() !== input.baseSha.toLowerCase()) throw new Error('approved delivery base SHA does not resolve to the exact commit');

  const branch = (await git(executionDir, ['symbolic-ref', '--quiet', '--short', 'HEAD'], input.signal)).trim();
  if (!branch) throw new Error('approved delivery checkout is detached');
  if (input.targetBranch && branch !== input.targetBranch) throw new Error(`approved delivery checkout branch ${branch} does not match target branch ${input.targetBranch}`);
  const head = (await git(executionDir, ['rev-parse', '--verify', 'HEAD'], input.signal)).trim();
  if (!input.existingAnchor && head.toLowerCase() !== input.baseSha.toLowerCase()) throw new Error('approved delivery checkout is not at the approved base commit');
  // Tracked changes alter the delivered code. Untracked files — the P
  // checklist copy, for example — are not part of the commit and carry their
  // own verification, so they must not block a delivery binding.
  const status = await git(executionDir, ['status', '--porcelain=v1', '-z', '--untracked-files=no'], input.signal);
  if (Buffer.byteLength(status, 'utf8') !== 0) throw new Error('approved delivery checkout is dirty; commit or stash changes before D starts');
  if (input.existingAnchor) {
    return verifyPersistedAnchor(input, input.existingAnchor, { repoDir, repoRoot, commonGitDir, branch, executionDir });
  }
  const statusBytes = Buffer.from('', 'utf8');
  return {
    repoDir,
    commonGitDir,
    worktreeDir: executionDir,
    branch,
    baseSha: input.baseSha.toLowerCase(),
    sourceTaskId: input.sourceTaskId,
    initialStatusSha256: createHash('sha256').update(statusBytes).digest('hex'),
    initialFiles: [],
    executionMode,
  };
}

async function verifyPersistedAnchor(
  input: PrepareDeliveryWorktreeInput,
  anchor: RuntimeDeliveryAnchor,
  expected: { repoDir: string; repoRoot: string; commonGitDir: string; branch: string; executionDir: string },
): Promise<DeliveryWorktreeFields> {
  const identity = anchor.identity as RuntimeIdentity;
  const executionDirectoryKey: keyof RuntimeDeliveryAnchor = 'worktreeDir';
  if (anchor.chainId !== input.chainId || anchor.taskId !== input.taskId
    || identity.target.kind !== 'task' || identity.target.chainId !== input.chainId || identity.target.taskId !== input.taskId
    || anchor.repoDir !== expected.repoDir || anchor.commonGitDir !== expected.commonGitDir
    || anchor.branch !== expected.branch || anchor.baseSha.toLowerCase() !== input.baseSha.toLowerCase()
    || anchor.sourceTaskId !== input.sourceTaskId || !isAbsolute(anchor[executionDirectoryKey])
    || (anchor.executionMode ?? 'checkout') !== (input.executionMode ?? 'checkout')) {
    throw new Error('persisted delivery worktree anchor mismatch');
  }
  assertNotCancelled(input.signal);
  let worktreeDir: string;
  try { worktreeDir = await realpath(anchor[executionDirectoryKey]); }
  catch { throw new Error('persisted delivery worktree is unavailable'); }
  if (worktreeDir !== expected.executionDir) throw new Error('persisted delivery execution directory is not the approved execution directory');
  const gitBinding = await checkWorktreeBinding({ targetRepoDir: expected.repoDir, worktreeDir });
  if (gitBinding.kind !== 'bound' || gitBinding.commonDir !== expected.commonGitDir) {
    throw new Error('persisted delivery worktree Git identity changed');
  }
  const head = (await git(worktreeDir, ['rev-parse', '--verify', 'HEAD'], input.signal)).trim();
  const ancestor = await gitExitCode(worktreeDir, ['merge-base', '--is-ancestor', anchor.baseSha, head], input.signal);
  if (ancestor !== 0) throw new Error('persisted delivery worktree no longer descends from its approved base');
  return {
    repoDir: anchor.repoDir,
    commonGitDir: anchor.commonGitDir,
    worktreeDir: expected.executionDir,
    branch: anchor.branch,
    baseSha: anchor.baseSha,
    sourceTaskId: anchor.sourceTaskId,
    initialStatusSha256: anchor.initialStatusSha256,
    initialFiles: structuredClone(anchor.initialFiles),
    executionMode: anchor.executionMode ?? 'checkout',
  };
}

async function git(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
  const result = await runGit(cwd, args, signal);
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr || `exit ${result.exitCode}`}`);
  return result.stdout;
}

/**
 * A linked worktree registered by the approved repository.
 *
 * A rework delivery continues on the source D delivery worktree. That
 * directory is only acceptable when Git itself lists it as a worktree of the
 * approved repository, so an arbitrary directory that merely shares the
 * repository identity can never serve as the execution directory.
 */
async function isRegisteredLinkedWorktree(repoDir: string, worktreeDir: string, signal?: AbortSignal): Promise<boolean> {
  const listing = await git(repoDir, ['worktree', 'list', '--porcelain'], signal);
  for (const block of listing.split(/\n\s*\n/)) {
    const path = block.split('\n').find(line => line.startsWith('worktree '))?.slice('worktree '.length);
    if (!path) continue;
    try {
      if (await realpath(path) === worktreeDir) return true;
    } catch { /* stale worktree entries are ignored */ }
  }
  return false;
}

async function gitExitCode(cwd: string, args: string[], signal?: AbortSignal): Promise<number> {
  return (await runGit(cwd, args, signal)).exitCode;
}

function runGit(cwd: string, args: string[], signal?: AbortSignal): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  assertNotCancelled(signal);
  if (process.platform === 'win32') {
    return Promise.reject(new Error('delivery worktree preparation requires supported process-group cancellation'));
  }
  return new Promise((resolveResult, reject) => {
    const child = spawn('git', ['-C', cwd, ...args], {
      detached: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stopped: string | null = null;
    let settled = false;
    const stop = (reason: string) => {
      if (stopped) return;
      stopped = reason;
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
            stopped = `${reason}; failed to stop Git process group: ${String(error)}`;
            child.kill('SIGKILL');
          }
        }
      }
    };
    const onAbort = () => stop('delivery worktree preparation cancelled');
    const timer = setTimeout(() => stop('delivery worktree Git command timed out'), 15_000);
    const finish = (error: Error | null, exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (stopped) reject(new Error(stopped));
      else if (error) reject(new Error(`git ${args.join(' ')} failed: ${error.message}`));
      else if (exitCode === null) reject(new Error(`git ${args.join(' ')} terminated without an exit code`));
      else resolveResult({ exitCode, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
    };
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > 1024 * 1024) stop('delivery worktree Git stdout exceeded its limit');
      else stdout.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > 1024 * 1024) stop('delivery worktree Git stderr exceeded its limit');
      else stderr.push(chunk);
    });
    child.once('error', error => finish(error, null));
    child.once('close', code => finish(null, code));
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

function assertNotCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('delivery worktree preparation cancelled');
}

function isWithin(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path));
}
