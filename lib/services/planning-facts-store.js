import { normalize } from 'node:path';
import { isHostAbsolutePath } from '../domain/path-containment.js';
import { canonicalDigest } from '../domain/execution-contract.js';
import { validatePrefetchManifest } from '../domain/prefetch-manifest.js';
function validScope(scope) {
    return !!scope && typeof scope.sessionId === 'string' && !!scope.sessionId.trim()
        && scope.sessionId !== 'session_main' && typeof scope.generation === 'string' && !!scope.generation.trim()
        && typeof scope.repoDir === 'string' && isHostAbsolutePath(scope.repoDir) && normalize(scope.repoDir) === scope.repoDir;
}
function validResult(raw, scope) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return false;
    const result = raw;
    return result.ok === true && Array.isArray(result.tasks)
        && validatePrefetchManifest(result.manifest).length === 0
        && result.manifest.repo.localPath === scope.repoDir
        && (result.partial === undefined || typeof result.partial === 'boolean')
        && (result.failedTasks === undefined || (Array.isArray(result.failedTasks)
            && result.failedTasks.every(f => f && typeof f.scope === 'string' && Number.isSafeInteger(f.attempts)
                && f.attempts > 0 && typeof f.error === 'string') && (result.failedTasks.length === 0 || result.partial === true)))
        && (result.degraded === undefined || (Array.isArray(result.degraded) && result.degraded.every(d => typeof d === 'string')));
}
/** Internal service: callers must derive scope and result from trusted runtime state. */
export class PlanningFactsStore {
    artifacts;
    constructor(artifacts) { this.artifacts = artifacts; }
    async save(scope, result) {
        if (!validScope(scope) || !validResult(result, scope))
            throw new Error('Invalid planning facts or scope');
        const record = { version: 1, scope, result };
        const ref = await this.artifacts.putJson(record);
        if (!ref || ref.complete !== true || ref.mediaType !== 'application/json'
            || ref.sha256 !== canonicalDigest(record) || ref.path !== `objects/${ref.sha256}.json`)
            throw new Error('Invalid planning facts artifact');
        return ref;
    }
    async load(scope, ref) {
        if (!validScope(scope) || !ref || ref.complete !== true || ref.mediaType !== 'application/json'
            || !/^[a-f0-9]{64}$/.test(ref.sha256) || ref.path !== `objects/${ref.sha256}.json`)
            throw new Error('Invalid planning facts reference or scope');
        const raw = await this.artifacts.readJson(ref);
        if (!raw || typeof raw !== 'object' || Array.isArray(raw) || canonicalDigest(raw) !== ref.sha256)
            throw new Error('Invalid planning facts artifact');
        const record = raw;
        if (record.version !== 1 || !record.scope || !validScope(record.scope)
            || record.scope.sessionId !== scope.sessionId || record.scope.generation !== scope.generation
            || record.scope.repoDir !== scope.repoDir || !validResult(record.result, scope))
            throw new Error('Planning facts scope mismatch or incomplete artifact');
        return record.result;
    }
}
