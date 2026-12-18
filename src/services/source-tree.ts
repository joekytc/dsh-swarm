import { execFile } from 'node:child_process';
import { sourceLikeChangedFiles } from '../domain/delivery-evidence.js';

export interface SourceTreeCheckInput {
  worktreeDir: string;
  baselineSha: string;
  commit: string;
  signal?: AbortSignal;
}

function runGit(
  args: readonly string[],
  signal?: AbortSignal,
): Promise<{ code: number | null; stdout: string }> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  env.GIT_OPTIONAL_LOCKS = '0';
  return new Promise(resolveGit => {
    execFile('git', args, {
      env,
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 32 * 1024 * 1024,
      killSignal: 'SIGKILL',
      ...(signal ? { signal } : {}),
    }, (error: { code?: string | number | null } | null, stdout: string) => resolveGit({
      code: error ? (typeof error.code === 'number' ? error.code : null) : 0,
      stdout: typeof stdout === 'string' ? stdout : '',
    }));
  });
}

/**
 * Verify that the delivery commit descends from the approved baseline and that
 * neither committed nor uncommitted worktree changes alter source-like files.
 * Runs as a bounded asynchronous child process; callers own final revalidation.
 */
export async function unchangedSourceTree(input: SourceTreeCheckInput): Promise<boolean> {
  const { worktreeDir, baselineSha, commit, signal } = input;
  try {
    signal?.throwIfAborted();
    const ancestor = await runGit(
      ['-C', worktreeDir, 'merge-base', '--is-ancestor', baselineSha, commit],
      signal,
    );
    if (ancestor.code !== 0) return false;
    const committed = await runGit(
      ['-C', worktreeDir, 'diff', '--name-only', '--diff-filter=ACMRTD', '-z', `${baselineSha}..${commit}`, '--'],
      signal,
    );
    if (committed.code !== 0) return false;
    if (sourceLikeChangedFiles(committed.stdout.split('\0').filter(Boolean)).length > 0) return false;
    const status = await runGit(
      ['-C', worktreeDir, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'],
      signal,
    );
    if (status.code !== 0) return false;
    const entries = status.stdout.split('\0').filter(Boolean);
    if (entries.some(entry => entry.length < 4 || entry[2] !== ' '
      || entry.slice(0, 2).includes('U') || entry.slice(0, 2) === 'AA' || entry.slice(0, 2) === 'DD')) {
      return false;
    }
    if (sourceLikeChangedFiles(entries.map(entry => entry.slice(3))).length > 0) return false;
    const head = await runGit(['-C', worktreeDir, 'rev-parse', 'HEAD'], signal);
    return head.code === 0 && head.stdout.trim() === commit;
  } catch {
    return false;
  }
}
