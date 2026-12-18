// src/dispatcher/merge-git.ts
// Git 执行与路径解析原语。合入器、收尾锁与活动判定共用同一套实现，避免各自重建 Git 调用规则。
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { isSafeBranchName } from '../domain/branch-name.js';

export interface GitRun { (args: string[], cwd: string): string }

export interface WorktreeEntry { path: string; head?: string; branch?: string }

/** 真实 Git 执行器：不经 shell，所有命令最多运行 60 秒。 */
export function realGitRun(args: string[], cwd: string): string {
  const output = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
  return args.includes('-z') ? output : output.trim();
}

/** 日志与用户评论不保留 URL userinfo、token、密码或授权头。 */
export function redactGitError(error: unknown): string {
  return String(error)
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+(?::[^\s/@]*)?@/gi, '$1[redacted]@')
    .replace(/(authorization|password|passwd|token|secret|credential|api[_-]?key)(\s*[:=]\s*)[^\s,;]+/gi, '$1$2[redacted]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g, '[redacted]');
}

export function safeRun(git: GitRun, args: string[], cwd: string): string {
  try { return git(args, cwd); }
  catch (error) { throw new Error(redactGitError(error)); }
}

export function branchIsSafe(git: GitRun, branch: string, cwd: string): boolean {
  if (!isSafeBranchName(branch)) return false;
  try { safeRun(git, ['check-ref-format', '--branch', branch], cwd); return true; }
  catch { return false; }
}

export function worktreeEntries(output: string): WorktreeEntry[] {
  return output.trim().split(/\n\s*\n/).filter(Boolean).map((block) => {
    const entry: WorktreeEntry = { path: '' };
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) entry.path = line.slice('worktree '.length);
      else if (line.startsWith('HEAD ')) entry.head = line.slice('HEAD '.length);
      else if (line.startsWith('branch ')) entry.branch = line.slice('branch '.length);
    }
    return entry;
  }).filter((entry) => entry.path.length > 0);
}

export function branchCheckedOut(git: GitRun, repoDir: string, branch: string): boolean {
  return worktreeEntries(safeRun(git, ['worktree', 'list', '--porcelain'], repoDir))
    .some((entry) => entry.branch === `refs/heads/${branch}`);
}

export function remoteBranchExists(git: GitRun, repoDir: string, branch: string, remote: string): boolean {
  return safeRun(git, ['ls-remote', '--heads', remote, `refs/heads/${branch}`], repoDir).trim().length > 0;
}

export function canonical(path: string): string {
  return realpathSync(path);
}

export function samePath(left: string, right: string): boolean {
  if (left === right) return true;
  try { return canonical(left) === canonical(right); }
  catch { return resolve(left) === resolve(right); }
}

export function commonGitDir(path: string, git: GitRun): string {
  const common = safeRun(git, ['rev-parse', '--git-common-dir'], path);
  return canonical(resolve(path, common));
}

/** 解析 porcelain 输出中的路径与状态条目（重命名/复制条目同时给出原路径）。 */
export function statusPaths(status: string): string[] {
  const entries = status.split('\0');
  const paths: string[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    if (!entry) continue;
    paths.push(entry.slice(3));
    if (/[RC]/.test(entry.slice(0, 2))) {
      const original = entries[++index];
      if (original) paths.push(original);
    }
  }
  return paths;
}

/** 两个仓库相对路径是否互相覆盖（含父子目录）。 */
export function pathOverlaps(a: string, b: string): boolean {
  const left = a.replace(/\\/g, '/').replace(/\/$/, '');
  const right = b.replace(/\\/g, '/').replace(/\/$/, '');
  return left === right || left.startsWith(right + '/') || right.startsWith(left + '/');
}
