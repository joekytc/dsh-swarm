import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

export interface WorktreeBindingInput {
  targetRepoDir: string;
  worktreeDir: unknown;
}

export type WorktreeBindingResult =
  | { kind: 'bound'; workdir: string; commonDir: string }
  | { kind: 'bounce'; reason: string }
  | { kind: 'alarm-skip'; reason: string };

/** Bind an execution directory to the declared repository, including linked worktrees. */
export async function checkWorktreeBinding(input: WorktreeBindingInput): Promise<WorktreeBindingResult> {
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
    gitCommonDir(input.targetRepoDir), gitCommonDir(workdir),
  ]);
  if (targetCommon === null || worktreeCommon === null)
    return { kind: 'alarm-skip', reason: 'Git identity unavailable; command not executed' };
  if (targetCommon !== worktreeCommon)
    return { kind: 'bounce', reason: `repository mismatch: target ${input.targetRepoDir}, worktree ${workdir}; command not executed` };
  return { kind: 'bound', workdir, commonDir: targetCommon };
}

/** Bound both runtime and output; any probe or canonicalization failure means unknown identity. */
async function gitCommonDir(dir: string): Promise<string | null> {
  try {
    const commonDir = await new Promise<string | null>((resolve) => {
      execFile('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
        encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024, killSignal: 'SIGKILL',
      }, (error, stdout) => resolve(error ? null : stdout.trim() || null));
    });
    return commonDir && isAbsolute(commonDir) ? await realpath(commonDir) : null;
  } catch {
    return null;
  }
}
