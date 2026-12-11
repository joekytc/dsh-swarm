import { execFileSync } from 'node:child_process';
import { isSafeBranchName } from '../domain/branch-name.js';

export interface GitDefaultBranchRun { (args: string[], cwd: string): string }

const realGitRun: GitDefaultBranchRun = (args, cwd) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 8_000 }).trim();

function branchFromLocalRef(value: string): string | null {
  const match = /^refs\/remotes\/origin\/(.+)$/.exec(value.trim());
  return match?.[1] && isSafeBranchName(match[1]) ? match[1] : null;
}

function branchFromRemoteSymref(value: string): string | null {
  const match = /^ref:\s+refs\/heads\/([^\s]+)\s+HEAD$/m.exec(value);
  return match?.[1] && isSafeBranchName(match[1]) ? match[1] : null;
}

/** Probe origin/HEAD locally first; make one bounded read-only remote probe if the local symbolic ref is absent. */
export function detectDefaultBranch(repoDir: string, git: GitDefaultBranchRun = realGitRun): string | null {
  try {
    const local = branchFromLocalRef(git(['symbolic-ref', 'refs/remotes/origin/HEAD'], repoDir));
    if (local) return local;
  } catch { /* local origin/HEAD may not be configured */ }
  try {
    return branchFromRemoteSymref(git(['ls-remote', '--symref', 'origin', 'HEAD'], repoDir));
  } catch {
    return null;
  }
}
