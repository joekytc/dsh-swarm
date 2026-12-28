// src/domain/branch-name.ts

export function originTrackingRef(branch?: string): string | undefined {
  if (!branch || !isSafeBranchName(branch)) return undefined;
  if (branch.startsWith('origin/')) return 'refs/remotes/' + branch;
  return branch.startsWith('refs/remotes/origin/') ? branch : undefined;
}

/** 分支名白名单（targetBranch 创建校验与 body 解析共用）：仅 [A-Za-z0-9._/-] 且不以 `-` 开头——
 *  拒 git 旗标注入（`--output=/x` 可写任意路径文件）。空串返回 false（调用方决定空值语义）。 */
export const isSafeBranchName = (v: string): boolean =>
  v.length > 0 && /^[A-Za-z0-9._/-]+$/.test(v) && !v.startsWith('-');
