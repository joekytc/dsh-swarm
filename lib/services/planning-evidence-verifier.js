import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
const MAX_LINE_NUMBER = 100000;
const SHA256_NOTE = /^sha256:([a-f0-9]{64})$/;
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** Repo-relative, canonical-path-safe member. Absolute paths, NUL, '.'/'..' segments and drive prefixes are rejected. */
function safeRelativePath(raw) {
    if (typeof raw !== 'string')
        return null;
    const text = raw.trim();
    if (!text || text.includes('\0') || isAbsolute(text) || text.startsWith('\\') || /^[A-Za-z]:/.test(text))
        return null;
    const segments = text.split('/');
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..'))
        return null;
    return text;
}
function isInsideRoot(root, candidate) {
    const rel = relative(root, candidate);
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}
function errorCode(error) {
    return isRecord(error) && typeof error.code === 'string' ? error.code : '';
}
function normalizedText(buffer) {
    return buffer.toString('utf8').replace(/\r\n?/g, '\n');
}
/** Resolves one candidate strictly inside the canonical repository root; never writes and never follows an escaping symlink. */
async function resolveCandidate(root, rel) {
    const absolute = join(root, rel);
    let canonical;
    try {
        canonical = await realpath(absolute);
    }
    catch (error) {
        const code = errorCode(error);
        if (code === 'ELOOP')
            return { kind: 'broken-symlink' };
        if (code === 'ENOENT' || code === 'ENOTDIR') {
            try {
                await lstat(absolute);
                return { kind: 'broken-symlink' };
            }
            catch {
                return { kind: 'missing' };
            }
        }
        return { kind: 'unreadable' };
    }
    if (!isInsideRoot(root, canonical))
        return { kind: 'outside' };
    let info;
    try {
        info = await stat(canonical);
    }
    catch {
        return { kind: 'unreadable' };
    }
    if (info.isDirectory())
        return { kind: 'directory' };
    if (!info.isFile())
        return { kind: 'not-regular-file' };
    let content;
    try {
        content = await readFile(canonical);
    }
    catch {
        return { kind: 'unreadable' };
    }
    const text = normalizedText(content);
    return { kind: 'regular', content, digest: createHash('sha256').update(content).digest('hex'), lines: text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n') };
}
/** Absence is asserted only for an exact relative path whose real parent stays inside the root and whose target is ENOENT. */
async function confirmAbsence(root, rel) {
    const absolute = join(root, rel);
    try {
        const parent = await realpath(dirname(absolute));
        if (!isInsideRoot(root, parent))
            return false;
    }
    catch {
        return false;
    }
    try {
        await lstat(absolute);
        return false;
    }
    catch (error) {
        return errorCode(error) === 'ENOENT';
    }
}
function issueForFile(rel, file) {
    switch (file.kind) {
        case 'outside': return { code: 'path-outside-repo', path: rel, message: 'path resolves outside the captured repository' };
        case 'broken-symlink': return { code: 'broken-symlink', path: rel, message: 'dangling symlink is not evidence' };
        case 'missing': return { code: 'path-not-found', path: rel, message: 'path does not exist' };
        case 'directory':
        case 'not-regular-file': return { code: 'not-regular-file', path: rel, message: 'path is not a readable regular file' };
        case 'unreadable': return { code: 'file-unreadable', path: rel, message: 'file cannot be read' };
        case 'regular': return null;
    }
}
function parseLineRange(raw, lineCount) {
    const match = /^([1-9]\d*)(?:-([1-9]\d*))?$/.exec(raw.trim());
    if (!match)
        return null;
    const start = Number(match[1]);
    const end = match[2] === undefined ? start : Number(match[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > MAX_LINE_NUMBER || end > MAX_LINE_NUMBER)
        return null;
    if (start < 1 || end < start || end > lineCount)
        return null;
    return { start, end };
}
/** Server-side verification of a submitted planning evidence manifest. Model-supplied paths, hashes and excerpts carry no authority. */
export async function verifyPlanningEvidence(repoDir, rawManifest) {
    const issues = [];
    const verifiedPaths = new Set();
    const verifiedAnchors = [];
    const verifiedAbsentPaths = [];
    const emptyManifest = { repo: { localPath: '', dirtyFiles: [] }, files: [] };
    const result = (manifest) => ({ manifest, verifiedPaths, verifiedAnchors, verifiedAbsentPaths, issues });
    if (!isRecord(rawManifest) || !isRecord(rawManifest['repo']) || typeof rawManifest['repo']['localPath'] !== 'string'
        || !Array.isArray(rawManifest['files'])) {
        issues.push({ code: 'manifest-invalid', message: 'manifest must contain repo.localPath and files[]' });
        return result(emptyManifest);
    }
    let root;
    try {
        root = await realpath(repoDir);
    }
    catch {
        issues.push({ code: 'repo-unresolved', message: 'captured repository cannot be resolved' });
        return result(emptyManifest);
    }
    const repo = rawManifest['repo'];
    const manifestRepo = {
        localPath: repo['localPath'],
        dirtyFiles: Array.isArray(repo['dirtyFiles']) ? repo['dirtyFiles'].filter((v) => typeof v === 'string') : [],
        ...(typeof repo['remoteUrl'] === 'string' ? { remoteUrl: repo['remoteUrl'] } : {}),
        ...(typeof repo['branch'] === 'string' ? { branch: repo['branch'] } : {}),
    };
    const files = [];
    const fileEntries = [];
    for (const raw of rawManifest['files']) {
        if (!isRecord(raw)) {
            issues.push({ code: 'manifest-invalid', message: 'files[] entry must be an object' });
            continue;
        }
        const rel = safeRelativePath(raw['path']);
        const expected = raw['expected'];
        if (!rel || (expected !== 'exists' && expected !== 'absent' && expected !== 'content-hash')) {
            issues.push({ code: rel ? 'manifest-invalid' : 'path-unsafe', path: rel ?? undefined, message: 'invalid files[] entry' });
            continue;
        }
        const note = typeof raw['note'] === 'string' ? raw['note'] : undefined;
        files.push({ path: rel, expected, ...(note === undefined ? {} : { note }) });
        fileEntries.push({ path: rel, ...(note === undefined ? {} : { note }) });
    }
    const cache = new Map();
    const resolve = async (rel) => {
        let found = cache.get(rel);
        if (!found) {
            found = await resolveCandidate(root, rel);
            cache.set(rel, found);
        }
        return found;
    };
    const normalizedFiles = [];
    for (const [index, entry] of fileEntries.entries()) {
        const original = files[index];
        const file = await resolve(entry.path);
        if (original.expected === 'absent') {
            if (await confirmAbsence(root, entry.path))
                verifiedAbsentPaths.push(entry.path);
            else {
                const failure = issueForFile(entry.path, file);
                issues.push(failure ?? { code: 'path-not-found', path: entry.path, message: 'absence could not be confirmed' });
            }
            normalizedFiles.push(original);
            continue;
        }
        const failure = issueForFile(entry.path, file);
        if (failure)
            issues.push(failure);
        if (file.kind === 'regular' && file.digest) {
            const prior = SHA256_NOTE.exec(entry.note ?? '')?.[1];
            if (prior && prior !== file.digest) {
                file.stale = true;
                issues.push({ code: 'stale-hash', path: entry.path, message: 'file changed since the recorded hash' });
            }
            normalizedFiles.push({ path: entry.path, expected: 'content-hash', note: 'sha256:' + file.digest });
        }
        else {
            normalizedFiles.push(original);
        }
    }
    const findings = [];
    const rawFindings = Array.isArray(rawManifest['findings']) ? rawManifest['findings'] : [];
    for (const rawFinding of rawFindings) {
        if (!isRecord(rawFinding))
            continue;
        const rawEvidence = Array.isArray(rawFinding['evidence']) ? rawFinding['evidence'] : [];
        const evidence = [];
        for (const rawItem of rawEvidence) {
            if (!isRecord(rawItem))
                continue;
            const rel = safeRelativePath(rawItem['path']);
            const excerpt = rawItem['excerpt'];
            if (!rel || typeof excerpt !== 'string') {
                issues.push({ code: rel ? 'manifest-invalid' : 'path-unsafe', path: rel ?? undefined, message: 'invalid evidence anchor' });
                continue;
            }
            const lines = typeof rawItem['lines'] === 'string' ? rawItem['lines'] : undefined;
            if (lines === undefined) {
                issues.push({ code: 'invalid-line-range', path: rel, message: 'evidence anchor requires a line range' });
                continue;
            }
            evidence.push({ path: rel, lines, excerpt });
            const file = await resolve(rel);
            if (file.stale)
                continue;
            const failure = issueForFile(rel, file);
            if (failure) {
                issues.push(failure);
                continue;
            }
            if (!file.lines || !file.digest)
                continue;
            const range = parseLineRange(lines, file.lines.length);
            if (!range) {
                issues.push({ code: 'invalid-line-range', path: rel, message: 'line range is invalid or out of bounds' });
                continue;
            }
            const selected = file.lines.slice(range.start - 1, range.end).join('\n');
            if (selected !== excerpt.replace(/\r\n?/g, '\n')) {
                issues.push({ code: 'excerpt-mismatch', path: rel, message: 'excerpt does not match the exact source lines' });
                continue;
            }
            verifiedPaths.add(rel);
            verifiedAnchors.push({ path: rel, lines });
        }
        findings.push({
            question: typeof rawFinding['question'] === 'string' ? rawFinding['question'] : '',
            conclusion: typeof rawFinding['conclusion'] === 'string' ? rawFinding['conclusion'] : '',
            evidence,
        });
    }
    return result({ repo: manifestRepo, files: normalizedFiles, ...(rawFindings.length > 0 ? { findings } : {}) });
}
