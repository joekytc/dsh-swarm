import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { isHostAbsolutePath } from '../domain/path-containment.js';
import { resolveApprovedRepoBindings, resolveChainBranchSemantics } from '../domain/contract-policy.js';
import type { BoardState, Task } from '../domain/types.js';

export type TargetRepoRejectionCode =
  | 'chain-unavailable'
  | 'spec-card-not-approved'
  | 'attachment-missing'
  | 'attachment-ambiguous'
  | 'attachment-path-invalid'
  | 'policy-repository-missing'
  | 'marker-missing'
  | 'marker-ambiguous'
  | 'marker-path-invalid'
  | 'marker-mismatch'
  | 'marker-count-mismatch'
  | 'attachment-order-mismatch';

export type TargetRepoResolution =
  | { kind: 'resolved'; repoDir: string }
  | { kind: 'rejected'; code: TargetRepoRejectionCode; reason: string; index?: number };

export type ApprovedRepoDirsResolution =
  | { kind: 'resolved'; repoDirs: readonly string[] }
  | { kind: 'rejected'; code: TargetRepoRejectionCode; reason: string; index?: number };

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

export function pathsOverlap(left: string, right: string): boolean {
  return isPathInside(left, right) || isPathInside(right, left);
}

/**
 * The approved repository for a chain, read only from the binding: the
 * file-prefetch attachments of the approved SpecCard, primary = first. This is
 * the same source `resolveTargetRepoDir` validates the D card marker against,
 * without the marker requirement, so a task body can be assembled from the
 * binding instead of asking the model to copy the path.
 */
type CanonicalRepoPath =
  | { ok: true; path: string }
  | { ok: false; rejection: { kind: 'rejected'; code: TargetRepoRejectionCode; reason: string; index: number } };

function canonicalRepoPath(input: unknown, label: string, index: number, code: TargetRepoRejectionCode): CanonicalRepoPath {
  if (typeof input !== 'string' || !input.trim() || !isHostAbsolutePath(input)) {
    return { ok: false, rejection: { kind: 'rejected', code, index, reason: `${label} index=${index} 必须是可解析的绝对路径；请用 /openspec 新建合规链并在批准前配置有效目标。` } };
  }
  try { return { ok: true, path: canonicalizeAuthorizationPath(input) }; }
  catch {
    return { ok: false, rejection: { kind: 'rejected', code, index, reason: `无法安全解析 ${label} index=${index}（可能包含悬空或不可解析的符号链接）；请用 /openspec 新建合规链并配置有效目标。` } };
  }
}

/**
 * The ordered repository directories approved for a chain. In V2 the only
 * authority is the active policy binding list; the file-prefetch attachments
 * must match it index by index. V1 keeps the legacy attachment-only rule.
 */
export function resolveApprovedRepoDirs(state: BoardState, chainId: string): ApprovedRepoDirsResolution {
  const chain = state.chains.get(chainId);
  const card = chain?.specCardId ? state.specCards.get(chain.specCardId) : undefined;
  if (!chain || !card || card.chainId !== chainId) {
    return { kind: 'rejected', code: 'chain-unavailable', reason: '当前链没有可用的 SpecCard 仓库授权；请用 /openspec 新建链，并在批准前配置有效的 file-prefetch 仓库路径（主仓库为第一个附件）。' };
  }
  if (card.status !== 'approved') {
    return { kind: 'rejected', code: 'spec-card-not-approved', reason: 'SpecCard 尚未批准；请先确认有效的 file-prefetch 仓库路径（主仓库为第一个附件），再完成审批。' };
  }
  const attachments = Array.isArray(card.attachments)
    ? card.attachments.filter((attachment) => attachment && typeof attachment === 'object' && attachment.kind === 'file-prefetch')
    : [];
  if (attachments.length === 0) {
    return { kind: 'rejected', code: 'attachment-missing', reason: '已批准 SpecCard 缺少 file-prefetch 仓库附件，不能原地补附件；请用 /openspec 新建链，并在批准前加入有效的仓库路径（主仓库为第一个附件）。' };
  }
  const isV2 = chain.executionContractVersion === 2;
  const bindings = isV2 ? resolveApprovedRepoBindings(state, chainId) : [];
  const attachmentDirs: string[] = [];
  for (const [index, attachment] of attachments.entries()) {
    const canonical = canonicalRepoPath(attachment.ref, '已批准 SpecCard 的仓库附件', index, 'attachment-path-invalid');
    if (!canonical.ok) return canonical.rejection;
    attachmentDirs.push(canonical.path);
  }
  if (isV2 && bindings.length === 0) {
    // The approved policy is the only repository authority on a v2 chain. An
    // empty binding list means the authority is unavailable, so the spec card
    // attachments must not become a second source.
    return { kind: 'rejected', code: 'policy-repository-missing', reason: '已批准 policy 没有仓库绑定；V2 链的仓库只能来自 policy 绑定，请修复 policy 后重试。' };
  }
  if (bindings.length === 0) return { kind: 'resolved', repoDirs: attachmentDirs };
  const approvedDirs: string[] = [];
  for (const [index, binding] of bindings.entries()) {
    const canonical = canonicalRepoPath(binding.repoDir, '已批准 policy 的仓库绑定', index, 'attachment-path-invalid');
    if (!canonical.ok) return canonical.rejection;
    approvedDirs.push(canonical.path);
  }
  const count = Math.min(approvedDirs.length, attachmentDirs.length);
  for (let index = 0; index < count; index += 1) {
    if (approvedDirs[index] !== attachmentDirs[index]) {
      return { kind: 'rejected', code: 'attachment-order-mismatch', index, reason: `已批准 SpecCard 的仓库附件顺序与 policy 不一致（index=${index}）；SpecCard 批准后不能补附件或改顺序，请用 /openspec 新建链并按批准顺序挂载全部仓库。` };
    }
  }
  if (approvedDirs.length !== attachmentDirs.length) {
    const index = count;
    return { kind: 'rejected', code: 'attachment-order-mismatch', index, reason: `已批准 SpecCard 的仓库附件数量与 policy 不一致（index=${index}）；SpecCard 批准后不能补附件，请用 /openspec 新建链并按批准顺序挂载全部仓库。` };
  }
  return { kind: 'resolved', repoDirs: approvedDirs };
}

/** Legacy single-repository wrapper; the ordered helper owns the resolution. */
export function resolveApprovedRepoDir(state: BoardState, chainId: string): TargetRepoResolution {
  const resolved = resolveApprovedRepoDirs(state, chainId);
  if (resolved.kind === 'rejected') return resolved;
  return { kind: 'resolved', repoDir: resolved.repoDirs[0]! };
}

/**
 * The approved target branch of a chain.
 *
 * On a v2 chain the active policy's RepoBinding is the only branch authority
 * (the master plan defines `repo.targetBranch` there); the spec card field is
 * a planning-era value and the D body text is model-authored, so neither may
 * become a second source. A v1 chain keeps the spec card field.
 */
export function resolveApprovedBranchSemantics(state: BoardState, chainId: string) {
  const chain = state.chains.get(chainId);
  if (!chain) return undefined;
  const card = chain.specCardId ? state.specCards.get(chain.specCardId) : undefined;
  return resolveChainBranchSemantics({
    chainVersion: chain.executionContractVersion, contracts: state.contracts, chainId,
    specCardTargetBranch: card?.targetBranch ?? null,
  });
}

export function resolveApprovedTargetBranch(state: BoardState, chainId: string): string | null {
  return resolveApprovedBranchSemantics(state, chainId)?.targetBranch ?? null;
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

/**
 * D(execute) 的目标来自已批准 SpecCard 的 file-prefetch 附件，主仓库为第一个附件。
 * 正文必须包含至少一个绝对 TARGET_REPO 标记，且第一个标记规范化后与主仓库一致；
 * 缺失或与主仓库不一致均拒绝，不从正文、会话 cwd、存储目录或其他候选路径中选择替代目标。
 * Git 身份由后续 binding 校验。
 */
export function resolveTargetRepoDir(task: Task, state: BoardState): TargetRepoResolution {
  const approved = resolveApprovedRepoDirs(state, task.chainId);
  if (approved.kind === 'rejected') return approved;
  const repoDirs = approved.repoDirs;
  const markers = [...(task.body ?? '').matchAll(/^[\t ]*TARGET_REPO[\t ]*=[\t ]*([^\r\n]*)[\t ]*$/gm)];
  if (markers.length === 0) {
    return { kind: 'rejected', code: 'marker-missing', reason: `D 卡必须包含 ${repoDirs.length} 个 TARGET_REPO 绝对路径（每个已批准仓一行），且顺序与已批准顺序一致；修复 D 卡后重交。` };
  }
  if (markers.length !== repoDirs.length) {
    const index = markers.length < repoDirs.length ? markers.length : repoDirs.length;
    return { kind: 'rejected', code: 'marker-count-mismatch', index, reason: `D 卡 TARGET_REPO 数量与已批准仓数量不一致（expected=${repoDirs.length}, received=${markers.length}, index=${index}）；请用 /openspec 新建合规链或按批准顺序修正 D 卡后重交。` };
  }
  for (const [index, marker] of markers.entries()) {
    const markerPath = marker[1]!.trim();
    if (!markerPath || !isHostAbsolutePath(markerPath)) {
      return { kind: 'rejected', code: 'marker-path-invalid', index, reason: `D 卡 TARGET_REPO index=${index} 必须是绝对路径；修复 D 卡后重交。` };
    }
    let canonicalMarker: string;
    try { canonicalMarker = canonicalizeAuthorizationPath(markerPath); }
    catch {
      return { kind: 'rejected', code: 'marker-path-invalid', index, reason: `无法安全解析 D 卡 TARGET_REPO index=${index}（可能包含悬空或不可解析的符号链接）；请用 /openspec 新建合规链并配置有效目标。` };
    }
    if (canonicalMarker !== repoDirs[index]) {
      return { kind: 'rejected', code: 'marker-mismatch', index, reason: `D 卡 TARGET_REPO index=${index} 与已批准仓库顺序/路径不一致；D 卡不能指向未批准仓，请用 /openspec 新建合规链或按批准顺序修正 D 卡后重交。` };
    }
  }
  return { kind: 'resolved', repoDir: repoDirs[0]! };
}
