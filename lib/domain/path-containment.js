/**
 * Pure path-containment decision core, shared by the domain validators and the
 * browser bundle. No Node runtime imports: the caller supplies the canonicalizer
 * (Node callers pass an fs/realpath-based one, see src/dispatcher/target-repo.ts;
 * without one the lexical normalizer below is used, which collapses '.'/'..'
 * segments but never resolves symlinks).
 */
export function isDrivePath(value) {
    return /^[A-Za-z]:[\\/]/.test(value);
}
export function hostPathPlatform() {
    return typeof process !== 'undefined' && process.platform === 'win32' ? 'win32' : 'posix';
}
const WINDOWS_RESERVED_SEGMENT = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
function hasInvalidWindowsSegment(value, start) {
    return value.slice(start).split(/[\\/]/).some(part => part === '' || part === '.' || part === '..' ? false
        : /[<>:"|?*]/.test(part) || /[. ]$/.test(part) || WINDOWS_RESERVED_SEGMENT.test(part));
}
export function isAbsoluteLocalPath(value) {
    if (typeof value !== 'string' || !value || value !== value.trim() || /[\u0000-\u001f]/.test(value))
        return false;
    if (isDrivePath(value))
        return !hasInvalidWindowsSegment(value, 2);
    return /^\/(?![\\/])/.test(value);
}
export function localPathSegments(value) {
    return isDrivePath(value) ? value.replaceAll('\\', '/') : value;
}
export function isHostAbsolutePath(path, platform = hostPathPlatform()) {
    return isAbsoluteLocalPath(path) && isDrivePath(path) === (platform === 'win32');
}
export function resolveWorkspacePath(workspace, path, platform = hostPathPlatform()) {
    if (!isHostAbsolutePath(workspace, platform) || typeof path !== 'string' || !path || path !== path.trim() || /[\u0000-\u001f]/.test(path)) {
        return undefined;
    }
    if (/^(?:[a-z]:|[\\/])/i.test(path) && !isHostAbsolutePath(path, platform))
        return undefined;
    const joined = isHostAbsolutePath(path, platform) ? path : `${workspace}/${path}`;
    if (platform === 'win32' && hasInvalidWindowsSegment(joined, 2))
        return undefined;
    const canonical = lexicalCanonicalizePath(joined);
    return platform === 'win32' ? canonical.replaceAll('/', '\\') : canonical;
}
export function localPathComparisonKey(value) {
    const canonical = lexicalCanonicalizePath(value);
    return isDrivePath(value) ? canonical.toLowerCase() : canonical;
}
export function lexicalCanonicalizePath(input) {
    const drive = isDrivePath(input) ? input.slice(0, 2) : '';
    const rooted = localPathSegments(input).slice(drive.length);
    const parts = [];
    for (const segment of rooted.split('/')) {
        if (segment === '' || segment === '.')
            continue;
        if (segment === '..') {
            parts.pop();
            continue;
        }
        parts.push(segment);
    }
    return drive + '/' + parts.join('/');
}
function relativeAbsolutePosix(from, to) {
    const fromParts = from.split('/').filter((segment) => segment !== '');
    const toParts = to.split('/').filter((segment) => segment !== '');
    let common = 0;
    while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common])
        common++;
    const segments = [
        ...new Array(fromParts.length - common).fill('..'),
        ...toParts.slice(common),
    ];
    const rel = segments.join('/');
    return rel === '' ? '.' : rel;
}
/** Resolve both paths before deciding containment; unresolved paths never count as inside. */
export function classifyPathContainment(child, parent, canonicalize = lexicalCanonicalizePath) {
    try {
        if (!isAbsoluteLocalPath(child) || !isAbsoluteLocalPath(parent) || isDrivePath(child) !== isDrivePath(parent)
            || (isDrivePath(child) && child.slice(0, 2).toLowerCase() !== parent.slice(0, 2).toLowerCase())) {
            return { kind: 'unresolved' };
        }
        const targetPath = localPathSegments(canonicalize(child));
        const workspacePath = localPathSegments(canonicalize(parent));
        const fold = (value) => isDrivePath(value) ? value.toLowerCase() : value;
        const rel = relativeAbsolutePosix(fold(workspacePath), fold(targetPath));
        const inside = rel === '' || (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('/'));
        return { kind: inside ? 'inside' : 'outside', targetPath, workspacePath };
    }
    catch {
        return { kind: 'unresolved' };
    }
}
/** 判断 child 是否位于 parent 目录内（含等于）；无法规范化时 fail-closed。 */
export function isPathInside(child, parent, canonicalize = lexicalCanonicalizePath) {
    return classifyPathContainment(child, parent, canonicalize).kind === 'inside';
}
