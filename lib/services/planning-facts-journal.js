import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, normalize, parse } from 'node:path';
import { isHostAbsolutePath } from '../domain/path-containment.js';
import { canonicalDigest } from '../domain/execution-contract.js';
function validScope(scope) {
    return !!scope && typeof scope.sessionId === 'string' && !!scope.sessionId.trim() && scope.sessionId !== 'session_main'
        && typeof scope.generation === 'string' && /^[a-f0-9-]{36}$/.test(scope.generation)
        && typeof scope.repoDir === 'string' && isHostAbsolutePath(scope.repoDir) && normalize(scope.repoDir) === scope.repoDir;
}
function validRef(ref) {
    return !!ref && ref.complete === true && ref.mediaType === 'application/json'
        && /^[a-f0-9]{64}$/.test(ref.sha256) && ref.path === `objects/${ref.sha256}.json`;
}
/** Local durable registry. A lock collision fails closed; callers may retry after the active writer finishes. */
export class PlanningFactsJournal {
    root;
    constructor(root) {
        if (!isHostAbsolutePath(root) || normalize(root) !== root || root === parse(root).root)
            throw new Error('Invalid planning journal root');
        this.root = root;
    }
    async locked(fn) {
        const rootStat = await lstat(this.root);
        if (!rootStat.isDirectory() || rootStat.isSymbolicLink())
            throw new Error('Invalid planning journal root');
        const path = join(this.root, 'planning-facts.lock');
        const lock = await open(path, 'wx', 0o600);
        try {
            return await fn();
        }
        finally {
            await lock.close();
            await unlink(path);
        }
    }
    async read() {
        const path = join(this.root, 'planning-facts.json');
        let bytes;
        try {
            const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
            try {
                if (!(await file.stat()).isFile())
                    throw new Error('Invalid planning facts journal');
                bytes = await file.readFile('utf8');
            }
            finally {
                await file.close();
            }
        }
        catch (error) {
            if (error.code !== 'ENOENT')
                throw error;
            try {
                await lstat(join(this.root, 'planning-facts.initialized'));
            }
            catch (e) {
                if (e.code === 'ENOENT')
                    return { version: 1, entries: [] };
                throw e;
            }
            throw new Error('Planning facts journal missing');
        }
        let envelope;
        try {
            envelope = JSON.parse(bytes);
        }
        catch {
            throw new Error('Planning facts journal corrupt');
        }
        const data = envelope?.data;
        if (!data || data.version !== 1 || !Array.isArray(data.entries) || canonicalDigest(data) !== envelope.digest
            || !data.entries.every(e => validScope(e.scope) && Array.isArray(e.refs) && e.refs.every(validRef)))
            throw new Error('Planning facts journal corrupt');
        return data;
    }
    async write(data) {
        const temp = join(this.root, `planning-facts-${randomUUID()}.tmp`);
        const file = await open(temp, 'wx', 0o600);
        try {
            await file.writeFile(JSON.stringify({ data, digest: canonicalDigest(data) }));
            await file.sync();
        }
        finally {
            await file.close();
        }
        await rename(temp, join(this.root, 'planning-facts.json'));
        try {
            await writeFile(join(this.root, 'planning-facts.initialized'), '1', { flag: 'wx', mode: 0o600 });
        }
        catch (error) {
            if (error.code !== 'EEXIST')
                throw error;
        }
    }
    async begin(sessionId, repoDir) {
        const scope = { sessionId, repoDir, generation: randomUUID() };
        if (!validScope(scope))
            throw new Error('Invalid planning scope');
        return this.locked(async () => {
            const data = await this.read();
            data.entries = data.entries.filter(e => e.scope.sessionId !== sessionId);
            data.entries.push({ scope, refs: [] });
            await this.write(data);
            return scope;
        });
    }
    async record(scope, ref) {
        if (!validScope(scope) || !validRef(ref))
            throw new Error('Invalid planning facts reference');
        await this.locked(async () => {
            const data = await this.read();
            const entry = data.entries.find(e => e.scope.sessionId === scope.sessionId);
            if (!entry || canonicalDigest(entry.scope) !== canonicalDigest(scope))
                throw new Error('Planning generation changed');
            entry.refs.push(ref);
            await this.write(data);
        });
    }
    async current(sessionId, repoDir) {
        return this.locked(async () => {
            const data = await this.read();
            return data.entries.find(e => e.scope.sessionId === sessionId && e.scope.repoDir === repoDir) ?? null;
        });
    }
}
