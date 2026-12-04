import type { PrefetchManifest } from '../domain/prefetch-manifest.js';
export type PlanningEvidenceIssueCode = 'manifest-invalid' | 'repo-unresolved' | 'path-unsafe' | 'path-outside-repo' | 'path-not-found' | 'not-regular-file' | 'file-unreadable' | 'invalid-line-range' | 'excerpt-mismatch' | 'stale-hash' | 'broken-symlink';
export interface PlanningEvidenceIssue {
    code: PlanningEvidenceIssueCode;
    path?: string;
    message: string;
}
export interface VerifiedAnchor {
    path: string;
    lines: string;
}
export interface PlanningEvidenceVerification {
    manifest: PrefetchManifest;
    verifiedPaths: Set<string>;
    verifiedAnchors: VerifiedAnchor[];
    verifiedAbsentPaths: string[];
    issues: PlanningEvidenceIssue[];
}
/** Server-side verification of a submitted planning evidence manifest. Model-supplied paths, hashes and excerpts carry no authority. */
export declare function verifyPlanningEvidence(repoDir: string, rawManifest: unknown): Promise<PlanningEvidenceVerification>;
