/**
 * Pure path-containment decision core, shared by the domain validators and the
 * browser bundle. No Node runtime imports: the caller supplies the canonicalizer
 * (Node callers pass an fs/realpath-based one, see src/dispatcher/target-repo.ts;
 * without one the lexical normalizer below is used, which collapses '.'/'..'
 * segments but never resolves symlinks).
 */
export type PathCanonicalizer = (input: string) => string;
export type PathContainment = {
    kind: 'inside' | 'outside';
    targetPath: string;
    workspacePath: string;
} | {
    kind: 'unresolved';
};
export declare function isDrivePath(value: string): boolean;
export type LocalPathPlatform = 'win32' | 'posix';
export declare function hostPathPlatform(): LocalPathPlatform;
export declare function isAbsoluteLocalPath(value: unknown): value is string;
export declare function localPathSegments(value: string): string;
export declare function isHostAbsolutePath(path: unknown, platform?: LocalPathPlatform): path is string;
export declare function resolveWorkspacePath(workspace: string, path: string, platform?: LocalPathPlatform): string | undefined;
export declare function localPathComparisonKey(value: string): string;
export declare function lexicalCanonicalizePath(input: string): string;
/** Resolve both paths before deciding containment; unresolved paths never count as inside. */
export declare function classifyPathContainment(child: string, parent: string, canonicalize?: PathCanonicalizer): PathContainment;
/** 判断 child 是否位于 parent 目录内（含等于）；无法规范化时 fail-closed。 */
export declare function isPathInside(child: string, parent: string, canonicalize?: PathCanonicalizer): boolean;
