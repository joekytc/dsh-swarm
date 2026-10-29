import type { PrefetchFinding } from '../domain/prefetch-manifest.js';
export interface CachedPrefetchFinding {
    fact: string;
    category: 'code' | 'doc';
    finding: PrefetchFinding;
    evidenceHashes: Array<{
        path: string;
        sha256: string;
    }>;
}
export interface PrefetchCacheState {
    targetDir: string | null;
    findings: Map<string, CachedPrefetchFinding>;
}
export declare function createPrefetchCacheState(targetDir?: string | null): PrefetchCacheState;
/** Normalize fact whitespace without changing its case or wording. */
export declare function normalizePrefetchFact(fact: string): string;
/** Store only exact normalized facts backed by readable files inside the canonical target repository. */
export declare function cachePrefetchFinding(cache: PrefetchCacheState, repositoryRoot: string, category: 'code' | 'doc', requestedFact: string, finding: PrefetchFinding): Promise<boolean>;
/** Return a cached finding only while its complete evidence set is still readable and unchanged. */
export declare function findReusablePrefetchFinding(cache: PrefetchCacheState, repositoryRoot: string, category: 'code' | 'doc', requestedFact: string): Promise<CachedPrefetchFinding | null>;
