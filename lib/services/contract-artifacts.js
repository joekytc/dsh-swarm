import { createHash, randomUUID } from 'node:crypto';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { constants, lstatSync, realpathSync } from 'node:fs';
import { link, lstat, mkdir, open, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
function canonical(value, seen = new Set()) {
    if (value === null || typeof value === 'boolean' || typeof value === 'string')
        return JSON.stringify(value);
    if (typeof value === 'number' && Number.isFinite(value))
        return JSON.stringify(value);
    if (typeof value !== 'object' || value === null || seen.has(value))
        throw new Error('Invalid JSON data');
    if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
        throw new Error('Invalid JSON object');
    seen.add(value);
    try {
        if (Reflect.ownKeys(value).some(k => typeof k === 'symbol'))
            throw new Error('Invalid JSON key');
        if (Array.isArray(value)) {
            if (Object.keys(value).length !== value.length)
                throw new Error('Invalid JSON array');
            return '[' + Array.from(value, v => canonical(v, seen)).join(',') + ']';
        }
        return '{' + Object.keys(value).sort().map(k => {
            const descriptor = Object.getOwnPropertyDescriptor(value, k);
            if (!('value' in descriptor))
                throw new Error('Invalid JSON accessor');
            return JSON.stringify(k) + ':' + canonical(descriptor.value, seen);
        }).join(',') + '}';
    }
    finally {
        seen.delete(value);
    }
}
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
export class FileContractArtifactStore {
    root;
    rootIdentity;
    constructor(rootDir) {
        if (!isAbsolute(rootDir) || resolve(rootDir) === parse(rootDir).root)
            throw new Error('Invalid artifact root');
        this.root = this.normalize(rootDir);
        const root = lstatSync(this.root);
        if (!root.isDirectory() || root.isSymbolicLink())
            throw new Error('Invalid artifact root');
        this.rootIdentity = { dev: root.dev, ino: root.ino };
    }
    assertRootIdentity() {
        const root = lstatSync(this.root);
        if (!root.isDirectory() || root.isSymbolicLink() || root.dev !== this.rootIdentity.dev || root.ino !== this.rootIdentity.ino) {
            throw new Error('Artifact root identity changed');
        }
    }
    normalize(path) {
        const absolute = resolve(path);
        const alias = ['/var', '/tmp', '/etc'].find(prefix => absolute.startsWith(prefix + '/'));
        return process.platform === 'darwin' && alias ? join(realpathSync(alias), relative(alias, absolute)) : absolute;
    }
    async safe(path) {
        const absolute = resolve(path);
        const segments = absolute.slice(parse(absolute).root.length).split(sep);
        let current = parse(absolute).root;
        for (const segment of segments) {
            current = join(current, segment);
            const stat = await lstat(current);
            if (stat.isSymbolicLink())
                throw new Error('Symbolic links are forbidden');
        }
    }
    async directory(path) {
        await this.safe(this.root);
        const parts = relative(this.root, path).split(sep).filter(Boolean);
        let current = this.root;
        for (const part of parts) {
            current = join(current, part);
            try {
                await mkdir(current);
            }
            catch (error) {
                if (error.code !== 'EEXIST')
                    throw error;
            }
            await this.safe(current);
            if (!(await lstat(current)).isDirectory())
                throw new Error('Invalid artifact directory');
        }
    }
    /** Re-check that a directory is still the same real directory inside the artifact root.
     *  A concurrent rename or symlink swap after `directory()` would otherwise let a
     *  write escape the storage root. */
    async assertDirectoryIdentity(path) {
        const absolute = resolve(path);
        const relativeToRoot = relative(this.root, absolute);
        if (relativeToRoot.startsWith('..') || isAbsolute(relativeToRoot)) {
            throw new Error('Artifact directory escaped the storage root');
        }
        const stat = await lstat(absolute);
        if (!stat.isDirectory() || stat.isSymbolicLink())
            throw new Error('Invalid artifact directory');
        const real = realpathSync(absolute);
        const realRoot = realpathSync(this.root);
        if (relative(realRoot, real).startsWith('..'))
            throw new Error('Artifact directory escaped the storage root');
    }
    async bytes(path) {
        await this.safe(path);
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
            if (!(await file.stat()).isFile())
                throw new Error('Invalid artifact file');
            return await file.readFile();
        }
        finally {
            await file.close();
        }
    }
    async cleanup(actions, primary) {
        const results = await Promise.allSettled(actions.map(action => action()));
        if (primary !== undefined)
            return;
        const failed = results.find(result => result.status === 'rejected');
        if (failed?.status === 'rejected')
            throw failed.reason;
    }
    async save(path, bytes) {
        await this.directory(dirname(path));
        await this.assertDirectoryIdentity(dirname(path));
        const temp = join(dirname(path), '.' + randomUUID() + '.tmp');
        const file = await open(temp, 'wx', 0o600);
        let failure;
        try {
            await file.writeFile(bytes);
            await file.sync();
            await file.close();
            await this.assertDirectoryIdentity(dirname(path));
            try {
                await link(temp, path);
            }
            catch (error) {
                if (error.code !== 'EEXIST')
                    throw error;
                if (!(await this.bytes(path)).equals(bytes))
                    throw new Error('Immutable artifact conflict');
            }
        }
        catch (error) {
            failure = error;
            throw error;
        }
        finally {
            await this.cleanup([() => file.close(), () => unlink(temp)], failure);
        }
    }
    async spill(path, source) {
        source = this.normalize(source);
        await this.safe(source);
        await this.directory(dirname(path));
        const temp = join(dirname(path), '.' + randomUUID() + '.tmp');
        const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
        let failure;
        try {
            const before = await input.stat();
            if (!before.isFile())
                throw new Error('Invalid spill file');
            const output = await open(temp, 'wx', 0o600);
            const hash = createHash('sha256');
            let size = 0;
            try {
                await pipeline(input.createReadStream({ autoClose: false, emitClose: false }), new Transform({
                    transform(chunk, _encoding, callback) { size += chunk.length; hash.update(chunk); callback(null, chunk); }
                }), new Writable({ write(chunk, _encoding, callback) { output.writeFile(chunk).then(() => callback(), callback); } }));
                const after = await input.stat();
                const named = await lstat(source);
                if (size !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || named.ino !== before.ino || named.dev !== before.dev || named.isSymbolicLink())
                    throw new Error('Spill changed during copy');
                await output.sync();
                const sha256 = hash.digest('hex');
                try {
                    await link(temp, path);
                }
                catch (error) {
                    if (error.code !== 'EEXIST')
                        throw error;
                    if (digest(await this.bytes(path)) !== sha256)
                        throw new Error('Immutable artifact conflict');
                }
                return sha256;
            }
            catch (error) {
                failure = error;
                throw error;
            }
            finally {
                await this.cleanup([() => output.close(), () => unlink(temp)], failure);
            }
        }
        catch (error) {
            failure = error;
            throw error;
        }
        finally {
            await this.cleanup([() => input.close()], failure);
        }
    }
    async putJson(value) {
        this.assertRootIdentity();
        const bytes = Buffer.from(canonical(value));
        const sha256 = digest(bytes);
        const path = 'objects/' + sha256 + '.json';
        await this.save(join(this.root, path), bytes);
        return { path, sha256, mediaType: 'application/json', complete: true };
    }
    async readJson(ref) {
        this.assertRootIdentity();
        if (!ref || typeof ref !== 'object' || Object.getPrototypeOf(ref) !== Object.prototype || Reflect.ownKeys(ref).length !== 4 || Object.values(Object.getOwnPropertyDescriptors(ref)).some(descriptor => !('value' in descriptor)) || !['path', 'sha256', 'mediaType', 'complete'].every(key => Object.hasOwn(ref, key)) || ref.complete !== true || typeof ref.sha256 !== 'string' || ref.mediaType !== 'application/json' || !/^[a-f0-9]{64}$/.test(ref.sha256) || ref.path !== 'objects/' + ref.sha256 + '.json')
            throw new Error('Invalid artifact reference');
        const bytes = await this.bytes(join(this.root, ref.path));
        if (digest(bytes) !== ref.sha256)
            throw new Error('Artifact hash mismatch');
        const value = JSON.parse(bytes.toString('utf8'));
        if (canonical(value) !== bytes.toString('utf8'))
            throw new Error('Invalid canonical artifact');
        return value;
    }
    async verifyOutput(runId, stream, ref) {
        try {
            this.assertRootIdentity();
            if (!/^[A-Za-z0-9_-]+$/.test(runId) || !['stdout', 'stderr'].includes(stream)
                || ref.complete !== true || ref.mediaType !== 'text/plain'
                || !/^[a-f0-9]{64}$/.test(ref.sha256) || ref.path !== `runs/${runId}/${stream}.log`)
                return false;
            const path = join(this.root, ref.path);
            await this.safe(path);
            const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
            try {
                if (!(await file.stat()).isFile())
                    return false;
                const hash = createHash('sha256');
                for await (const chunk of file.createReadStream({ autoClose: false }))
                    hash.update(chunk);
                return hash.digest('hex') === ref.sha256;
            }
            finally {
                await file.close();
            }
        }
        catch {
            return false;
        }
    }
    async readOutput(runId, stream, ref) {
        this.assertRootIdentity();
        if (!/^[A-Za-z0-9_-]+$/.test(runId) || !['stdout', 'stderr'].includes(stream)
            || ref.complete !== true || ref.mediaType !== 'text/plain'
            || !/^[a-f0-9]{64}$/.test(ref.sha256) || ref.path !== `runs/${runId}/${stream}.log`) {
            throw new Error('Invalid output reference');
        }
        const path = join(this.root, ref.path);
        await this.safe(path);
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
            const stat = await file.stat();
            if (!stat.isFile() || stat.size > 1024 * 1024)
                throw new Error('Output is unavailable or exceeds the read limit');
            const bytes = await file.readFile();
            if (bytes.length !== stat.size || digest(bytes) !== ref.sha256)
                throw new Error('Output hash mismatch');
            return bytes.toString('utf8');
        }
        finally {
            await file.close();
        }
    }
    async putOutput(runId, stream, input) {
        this.assertRootIdentity();
        if (!/^[A-Za-z0-9_-]+$/.test(runId) || !['stdout', 'stderr'].includes(stream) || typeof input.text !== 'string' || typeof input.truncated !== 'boolean')
            throw new Error('Invalid output input');
        const bytes = Buffer.from(input.text);
        const path = 'runs/' + runId + '/' + stream + '.log';
        const sha256 = input.spillPath ? await this.spill(join(this.root, path), input.spillPath) : (await this.save(join(this.root, path), bytes), digest(bytes));
        return { path, sha256, mediaType: 'text/plain', complete: !!input.spillPath || !input.truncated };
    }
}
