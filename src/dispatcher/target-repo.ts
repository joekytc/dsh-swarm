import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { resolveChainTargetBranch } from '../domain/contract-policy.js';
import type { BoardState, Task } from '../domain/types.js';

export type TargetRepoRejectionCode =
  | 'chain-unavailable'
  | 'spec-card-not-approved'
  | 'attachment-missing'
  | 'attachment-ambiguous'
  | 'attachment-path-invalid'
  | 'marker-missing'
  | 'marker-ambiguous'
  | 'marker-path-invalid'
  | 'marker-mismatch';

export type TargetRepoResolution =
  | { kind: 'resolved'; repoDir: string }
  | { kind: 'rejected'; code: TargetRepoRejectionCode; reason: string };

export type PathContainment =
  | { kind: 'inside' | 'outside'; targetPath: string; workspacePath: string }
  | { kind: 'unresolved' };

/**
 * Resolve an existing path through realpath. For greenfield targets, resolve the nearest
 * existing ancestor and append the missing suffix. A dangling/unresolvable symlink is rejected.
 */
export function canonicalizeAuthorizationPath(input: string): string {
  let current = resolve(input);
  const missingSuffix: string[] = [];
  while (true) {
    try {
      const canonicalAncestor = realpathSync(current);
      return resolve(canonicalAncestor, ...missingSuffix.reverse());
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) throw error;
      try {
        const stat = lstatSync(current);
        if (stat.isSymbolicLink()) throw new Error('unresolvable symbolic link in authorization path');
        throw new Error('unable to canonicalize existing authorization path');
      } catch (statError) {
        if (!isErrno(statError, 'ENOENT')) throw statError;
      }
      const parent = dirname(current);
      if (parent === current) throw new Error('authorization path has no resolvable ancestor');
      missingSuffix.push(basename(current));
      current = parent;
    }
  }
}

/** Resolve both paths before deciding containment; unresolved paths never count as inside. */
export function classifyPathContainment(child: string, parent: string): PathContainment {
  try {
    const targetPath = canonicalizeAuthorizationPath(child);
    const workspacePath = canonicalizeAuthorizationPath(parent);
    const rel = relative(workspacePath, targetPath);
    const inside = rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
    return { kind: inside ? 'inside' : 'outside', targetPath, workspacePath };
  } catch {
    return { kind: 'unresolved' };
  }
}

/** 判断 child 是否位于 parent 目录内（含等于）；无法规范化时 fail-closed。 */
export function isPathInside(child: string, parent: string): boolean {
  return classifyPathContainment(child, parent).kind === 'inside';
}

/**
 * The approved repository for a chain, read only from the binding: the single
 * file-prefetch attachment of the approved SpecCard. This is the same source
 * `resolveTargetRepoDir` validates the D card marker against, without the
 * marker requirement, so a task body can be assembled from the binding instead
 * of asking the model to copy the path.
 */
export function resolveApprovedRepoDir(state: BoardState, chainId: string): TargetRepoResolution {
  const chain = state.chains.get(chainId);
  const card = chain?.specCardId ? state.specCards.get(chain.specCardId) : undefined;
  if (!chain || !card || card.chainId !== chainId) {
    return { kind: 'rejected', code: 'chain-unavailable', reason: '当前链没有可用的 SpecCard 仓库授权；请用 /openspec 新建链，并在批准前配置唯一有效的 file-prefetch 仓库路径。' };
  }
  if (card.status !== 'approved') {
    return { kind: 'rejected', code: 'spec-card-not-approved', reason: 'SpecCard 尚未批准；请先确认唯一有效的 file-prefetch 仓库路径，再完成审批。' };
  }
  const attachments = Array.isArray(card.attachments)
    ? card.attachments.filter((attachment) => attachment && typeof attachment === 'object' && attachment.kind === 'file-prefetch')
    : [];
  if (attachments.length === 0) {
    return { kind: 'rejected', code: 'attachment-missing', reason: '已批准 SpecCard 缺少 file-prefetch 仓库附件，不能原地补附件；请用 /openspec 新建链，并在批准前加入唯一有效的仓库路径。' };
  }
  if (attachments.length !== 1) {
    return { kind: 'rejected', code: 'attachment-ambiguous', reason: '已批准 SpecCard 的 file-prefetch 仓库附件有歧义，不能原地修改；请用 /openspec 新建链，并在批准前只配置一个有效仓库路径。' };
  }
  const attachmentRef: unknown = attachments[0]!.ref;
  if (typeof attachmentRef !== 'string' || !attachmentRef.trim() || !isAbsolute(attachmentRef)) {
    return { kind: 'rejected', code: 'attachment-path-invalid', reason: '已批准 SpecCard 的仓库附件必须是可解析的绝对路径；请用 /openspec 新建链并在批准前配置有效目标。' };
  }
  let approvedRepo: string;
  try { approvedRepo = canonicalizeAuthorizationPath(attachmentRef); }
  catch { return { kind: 'rejected', code: 'attachment-path-invalid', reason: '无法安全解析已批准的仓库附件路径（可能包含悬空或不可解析的符号链接）；请用 /openspec 新建链并配置有效目标。' }; }
  return { kind: 'resolved', repoDir: approvedRepo };
}

/**
 * The approved target branch of a chain.
 *
 * On a v2 chain the active policy's RepoBinding is the only branch authority
 * (the master plan defines `repo.targetBranch` there); the spec card field is
 * a planning-era value and the D body text is model-authored, so neither may
 * become a second source. A v1 chain keeps the spec card field.
 */
export function resolveApprovedTargetBranch(state: BoardState, chainId: string): string | null {
  const chain = state.chains.get(chainId);
  if (!chain) return null;
  const card = chain.specCardId ? state.specCards.get(chain.specCardId) : undefined;
  return resolveChainTargetBranch({
    chainVersion: chain.executionContractVersion,
    contracts: state.contracts,
    chainId,
    specCardTargetBranch: card?.targetBranch ?? null,
  });
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

/**
 * D(execute) 的目标唯一来自已批准 SpecCard 中唯一的 file-prefetch 附件。
 * 正文必须有一个绝对 TARGET_REPO 标记，且规范化后与附件相同；任何缺失或歧义均拒绝，
 * 不从正文、会话 cwd、存储目录或其他候选路径中选择替代目标。Git 身份由后续 binding 校验。
 */
export function resolveTargetRepoDir(task: Task, state: BoardState): TargetRepoResolution {
  const chain = state.chains.get(task.chainId);
  const card = chain?.specCardId ? state.specCards.get(chain.specCardId) : undefined;
  if (!chain || !card || card.chainId !== task.chainId)
    return { kind: 'rejected', code: 'chain-unavailable', reason: '当前链没有可用的 SpecCard 仓库授权；请用 /openspec 新建链，并在批准前配置唯一有效的 file-prefetch 仓库路径。' };
  if (card.status !== 'approved')
    return { kind: 'rejected', code: 'spec-card-not-approved', reason: 'SpecCard 尚未批准；请先确认唯一有效的 file-prefetch 仓库路径，再完成审批。' };

  const attachments = Array.isArray(card.attachments)
    ? card.attachments.filter((attachment) => attachment && typeof attachment === 'object' && attachment.kind === 'file-prefetch')
    : [];
  if (attachments.length === 0)
    return { kind: 'rejected', code: 'attachment-missing', reason: '已批准 SpecCard 缺少 file-prefetch 仓库附件，不能原地补附件；请用 /openspec 新建链，并在批准前加入唯一有效的仓库路径。' };
  if (attachments.length !== 1)
    return { kind: 'rejected', code: 'attachment-ambiguous', reason: '已批准 SpecCard 的 file-prefetch 仓库附件有歧义，不能原地修改；请用 /openspec 新建链，并在批准前只配置一个有效仓库路径。' };

  const attachmentRef: unknown = attachments[0]!.ref;
  if (typeof attachmentRef !== 'string' || !attachmentRef.trim() || !isAbsolute(attachmentRef))
    return { kind: 'rejected', code: 'attachment-path-invalid', reason: '已批准 SpecCard 的仓库附件必须是可解析的绝对路径；请用 /openspec 新建链并在批准前配置有效目标。' };
  let approvedRepo: string;
  try { approvedRepo = canonicalizeAuthorizationPath(attachmentRef); }
  catch { return { kind: 'rejected', code: 'attachment-path-invalid', reason: '无法安全解析已批准的仓库附件路径（可能包含悬空或不可解析的符号链接）；请用 /openspec 新建链并配置有效目标。' }; }

  const markers = [...(task.body ?? '').matchAll(/^[\t ]*TARGET_REPO[\t ]*=[\t ]*([^\r\n]*)[\t ]*$/gm)];
  if (markers.length === 0)
    return { kind: 'rejected', code: 'marker-missing', reason: 'D 卡必须包含唯一 TARGET_REPO 绝对路径并匹配已批准仓库；修复 D 卡后重交。' };
  if (markers.length !== 1)
    return { kind: 'rejected', code: 'marker-ambiguous', reason: 'D 卡必须只包含一个 TARGET_REPO 标记；修复 D 卡后重交。' };

  const markerPath = markers[0]![1]!.trim();
  if (!markerPath || !isAbsolute(markerPath))
    return { kind: 'rejected', code: 'marker-path-invalid', reason: 'D 卡 TARGET_REPO 必须是绝对路径；修复 D 卡后重交。' };
  let canonicalMarker: string;
  try { canonicalMarker = canonicalizeAuthorizationPath(markerPath); }
  catch { return { kind: 'rejected', code: 'marker-path-invalid', reason: '无法安全解析 D 卡 TARGET_REPO（可能包含悬空或不可解析的符号链接）；请用 /openspec 新建链并配置有效目标。' }; }
  if (canonicalMarker !== approvedRepo)
    return { kind: 'rejected', code: 'marker-mismatch', reason: 'D 卡 TARGET_REPO 与已批准仓库路径不一致；请用 /openspec 新建链，并确保唯一 TARGET_REPO 与唯一已批准路径一致。' };

  return { kind: 'resolved', repoDir: approvedRepo };
}
