import type { BoardState, Task } from '../domain/types.js';
export type TargetRepoRejectionCode = 'chain-unavailable' | 'spec-card-not-approved' | 'attachment-missing' | 'attachment-ambiguous' | 'attachment-path-invalid' | 'marker-missing' | 'marker-ambiguous' | 'marker-path-invalid' | 'marker-mismatch';
export type TargetRepoResolution = {
    kind: 'resolved';
    repoDir: string;
} | {
    kind: 'rejected';
    code: TargetRepoRejectionCode;
    reason: string;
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
/**
 * D(execute) 的目标唯一来自已批准 SpecCard 中唯一的 file-prefetch 附件。
 * 正文必须有一个绝对 TARGET_REPO 标记，且规范化后与附件相同；任何缺失或歧义均拒绝，
 * 不从正文、会话 cwd、存储目录或其他候选路径中选择替代目标。Git 身份由后续 binding 校验。
 */
export declare function resolveTargetRepoDir(task: Task, state: BoardState): TargetRepoResolution;
