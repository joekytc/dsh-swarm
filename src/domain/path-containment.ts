/**
 * Pure path-containment decision core, shared by the domain validators and the
 * browser bundle. No Node runtime imports: the caller supplies the canonicalizer
 * (Node callers pass an fs/realpath-based one, see src/dispatcher/target-repo.ts;
 * without one the lexical normalizer below is used, which collapses '.'/'..'
 * segments but never resolves symlinks).
 *
 * All absolute paths handled here are POSIX-style ('/...'), matching the binding
 * schema (repoDir/workspaceDir must start with '/').
 */

export type PathCanonicalizer = (input: string) => string;

export type PathContainment =
  | { kind: 'inside' | 'outside'; targetPath: string; workspacePath: string }
  | { kind: 'unresolved' };

/** Lexical normalizer for POSIX-style absolute paths; cannot resolve symlinks. */
export function lexicalCanonicalizePath(input: string): string {
  const rooted = input.startsWith('/') ? input : `/${input}`;
  const parts: string[] = [];
  for (const segment of rooted.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return `/${parts.join('/')}`;
}

function relativeAbsolutePosix(from: string, to: string): string {
  const fromParts = from.split('/').filter((segment) => segment !== '');
  const toParts = to.split('/').filter((segment) => segment !== '');
  let common = 0;
  while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) common++;
  const segments = [
    ...new Array<string>(fromParts.length - common).fill('..'),
    ...toParts.slice(common),
  ];
  const rel = segments.join('/');
  return rel === '' ? '.' : rel;
}

/** Resolve both paths before deciding containment; unresolved paths never count as inside. */
export function classifyPathContainment(
  child: string,
  parent: string,
  canonicalize: PathCanonicalizer = lexicalCanonicalizePath,
): PathContainment {
  try {
    const targetPath = canonicalize(child);
    const workspacePath = canonicalize(parent);
    const rel = relativeAbsolutePosix(workspacePath, targetPath);
    const inside = rel === '' || (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('/'));
    return { kind: inside ? 'inside' : 'outside', targetPath, workspacePath };
  } catch {
    return { kind: 'unresolved' };
  }
}

/** 判断 child 是否位于 parent 目录内（含等于）；无法规范化时 fail-closed。 */
export function isPathInside(
  child: string,
  parent: string,
  canonicalize: PathCanonicalizer = lexicalCanonicalizePath,
): boolean {
  return classifyPathContainment(child, parent, canonicalize).kind === 'inside';
}
