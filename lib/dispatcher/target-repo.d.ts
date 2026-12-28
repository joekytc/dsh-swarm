import type { BoardState, Task } from '../domain/types.js';
export type TargetRepoRejectionCode = 'chain-unavailable' | 'spec-card-not-approved' | 'attachment-missing' | 'attachment-ambiguous' | 'attachment-path-invalid' | 'policy-repository-missing' | 'marker-missing' | 'marker-ambiguous' | 'marker-path-invalid' | 'marker-mismatch' | 'marker-count-mismatch' | 'attachment-order-mismatch';
export type TargetRepoResolution = {
    kind: 'resolved';
    repoDir: string;
} | {
    kind: 'rejected';
    code: TargetRepoRejectionCode;
    reason: string;
    index?: number;
};
export type ApprovedRepoDirsResolution = {
    kind: 'resolved';
    repoDirs: readonly string[];
} | {
    kind: 'rejected';
    code: TargetRepoRejectionCode;
    reason: string;
    index?: number;
};
export type PathContainment = {
    kind: 'inside' | 'outside';
    targetPath: string;
    workspacePath: string;
} | {
    kind: 'unresolved';
};
/**
 * Resolve an existing path through realpath. For greenfield targets, resolve the nearest
 * existing ancestor and append the missing suffix. A dangling/unresolvable symlink is rejected.
 */
export declare function canonicalizeAuthorizationPath(input: string): string;
/** Resolve both paths before deciding containment; unresolved paths never count as inside. */
export declare function classifyPathContainment(child: string, parent: string): PathContainment;
/** 判断 child 是否位于 parent 目录内（含等于）；无法规范化时 fail-closed。 */
export declare function isPathInside(child: string, parent: string): boolean;
export declare function pathsOverlap(left: string, right: string): boolean;
/**
 * The ordered repository directories approved for a chain. In V2 the only
 * authority is the active policy binding list; the file-prefetch attachments
 * must match it index by index. V1 keeps the legacy attachment-only rule.
 */
export declare function resolveApprovedRepoDirs(state: BoardState, chainId: string): ApprovedRepoDirsResolution;
/** Legacy single-repository wrapper; the ordered helper owns the resolution. */
export declare function resolveApprovedRepoDir(state: BoardState, chainId: string): TargetRepoResolution;
/**
 * The approved target branch of a chain.
 *
 * On a v2 chain the active policy's RepoBinding is the only branch authority
 * (the master plan defines `repo.targetBranch` there); the spec card field is
 * a planning-era value and the D body text is model-authored, so neither may
 * become a second source. A v1 chain keeps the spec card field.
 */
export declare function resolveApprovedBranchSemantics(state: BoardState, chainId: string): import("../domain/contract-policy.js").BranchSemantics | undefined;
export declare function resolveApprovedTargetBranch(state: BoardState, chainId: string): string | null;
/**
 * D(execute) 的目标来自已批准 SpecCard 的 file-prefetch 附件，主仓库为第一个附件。
 * 正文必须包含至少一个绝对 TARGET_REPO 标记，且第一个标记规范化后与主仓库一致；
 * 缺失或与主仓库不一致均拒绝，不从正文、会话 cwd、存储目录或其他候选路径中选择替代目标。
 * Git 身份由后续 binding 校验。
 */
export declare function resolveTargetRepoDir(task: Task, state: BoardState): TargetRepoResolution;
