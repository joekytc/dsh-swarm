import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep, win32 } from 'node:path';
export function createPrefetchCacheState(targetDir = null) {
    return { targetDir, findings: new Map() };
}
/** Normalize fact whitespace without changing its case or wording. */
export function normalizePrefetchFact(fact) {
    return typeof fact === 'string' ? fact.trim().replace(/\s+/g, ' ') : '';
}
function cacheKey(category, fact) {
    return `${category}\u0000${fact}`;
}
async function canonicalRepositoryRoot(repositoryRoot) {
    try {
        const root = await realpath(repositoryRoot);
        return (await stat(root)).isDirectory() ? root : null;
    }
    catch {
        return null;
    }
}
async function bindCacheToTarget(cache, repositoryRoot) {
    const root = await canonicalRepositoryRoot(repositoryRoot);
    if (!root)
        return null;
    if (cache.targetDir !== root) {
        cache.findings.clear();
        cache.targetDir = root;
    }
    return root;
}
function evidencePaths(finding) {
    if (!Array.isArray(finding?.evidence) || finding.evidence.length === 0)
        return null;
    const paths = [];
    const seen = new Set();
    for (const evidence of finding.evidence) {
        const path = evidence?.path;
        if (typeof path !== 'string' || !path.trim() || path.includes('\0'))
            return null;
        if (!seen.has(path)) {
            seen.add(path);
            paths.push(path);
        }
    }
    return paths.length > 0 ? paths : null;
}
async function hashEvidencePath(repositoryRoot, evidencePath) {
    if (!evidencePath.trim() || evidencePath.includes('\0') || isAbsolute(evidencePath) || win32.isAbsolute(evidencePath))
        return null;
    try {
        const absolute = resolve(repositoryRoot, evidencePath);
        const actual = await realpath(absolute);
        const inside = relative(repositoryRoot, actual);
        if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside))
            return null;
        if (!(await stat(actual)).isFile())
            return null;
        const sha256 = createHash('sha256').update(await readFile(actual)).digest('hex');
        return { path: evidencePath, sha256 };
    }
    catch {
        return null;
    }
}
async function hashEvidencePaths(repositoryRoot, paths) {
    const hashes = [];
    for (const path of paths) {
        const hash = await hashEvidencePath(repositoryRoot, path);
        if (!hash)
            return null;
        hashes.push(hash);
    }
    return hashes.length > 0 ? hashes : null;
}
function sameHashes(a, b) {
    return a.length === b.length && a.every((entry, index) => entry.path === b[index]?.path && entry.sha256 === b[index]?.sha256);
}
/** Store only exact normalized facts backed by readable files inside the canonical target repository. */
export async function cachePrefetchFinding(cache, repositoryRoot, category, requestedFact, finding) {
    const root = await bindCacheToTarget(cache, repositoryRoot);
    if (!root)
        return false;
    const fact = normalizePrefetchFact(requestedFact);
    if (!fact || normalizePrefetchFact(finding?.question ?? '') !== fact)
        return false;
    const paths = evidencePaths(finding);
    if (!paths)
        return false;
    const evidenceHashes = await hashEvidencePaths(root, paths);
    if (!evidenceHashes)
        return false;
    cache.findings.set(cacheKey(category, fact), { fact, category, finding, evidenceHashes });
    return true;
}
/** Return a cached finding only while its complete evidence set is still readable and unchanged. */
export async function findReusablePrefetchFinding(cache, repositoryRoot, category, requestedFact) {
    const root = await bindCacheToTarget(cache, repositoryRoot);
    if (!root)
        return null;
    const fact = normalizePrefetchFact(requestedFact);
    if (!fact)
        return null;
    const key = cacheKey(category, fact);
    const cached = cache.findings.get(key);
    if (!cached || cached.fact !== fact || cached.category !== category || normalizePrefetchFact(cached.finding?.question ?? '') !== fact)
        return null;
    const paths = evidencePaths(cached.finding);
    const recordedPaths = cached.evidenceHashes.map(({ path }) => path);
    if (!paths || paths.length !== recordedPaths.length || paths.some((path, index) => path !== recordedPaths[index])) {
        cache.findings.delete(key);
        return null;
    }
    const currentHashes = await hashEvidencePaths(root, recordedPaths);
    if (!currentHashes || !sameHashes(cached.evidenceHashes, currentHashes)) {
        cache.findings.delete(key);
        return null;
    }
    return cached;
}
