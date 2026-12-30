// src/domain/branch-name.ts

export function originTrackingRef(branch?: string): string | undefined {
  if (!branch || !isSafeBranchName(branch)) return undefined;
  if (branch.startsWith('origin/')) return 'refs/remotes/' + branch;
  return branch.startsWith('refs/remotes/origin/') ? branch : undefined;
}

/**
 * Candidate refs that can prove an approved base checkout baseline.
 *
 * Explicit origin refs resolve directly. Bare branch names (`master`) are
 * common in checklists and must still prove their baseline when execution uses
 * a separate worktree: trying the local branch then origin/<name> mirrors the
 * preflight resolver without forcing the main checkout onto the base branch.
 */
export function baseCommitRefCandidates(branch?: string): string[] {
  const tracking = originTrackingRef(branch);
  if (tracking) return [tracking];
  const trimmed = branch?.trim();
  if (!trimmed) return ['origin/HEAD', 'HEAD'];
  const local = trimmed.startsWith('refs/heads/') ? trimmed.slice('refs/heads/'.length) : trimmed;
  return [`refs/heads/${local}`, `refs/remotes/origin/${local}`];
}

/** 分支名白名单（targetBranch 创建校验与 body 解析共用）：仅 [A-Za-z0-9._/-] 且不以 `-` 开头——
 *  拒 git 旗标注入（`--output=/x` 可写任意路径文件）。空串返回 false（调用方决定空值语义）。 */
export const isSafeBranchName = (v: string): boolean =>
  v.length > 0 && /^[A-Za-z0-9._/-]+$/.test(v) && !v.startsWith('-');
