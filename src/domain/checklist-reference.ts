// src/domain/checklist-reference.ts
/**
 * Normalize a checklist reference to the current logical id.
 *
 * The approved rule is that `<trusted tasks path>#<ref>` and a bare `<ref>`
 * both resolve to the same logical id, while an external file with the same
 * name, a path traversal, an unknown id and a malformed ref are all refused.
 * The path prefix has to be traceable to the current contract: there is no
 * loose whole-repo search.
 */
import { isAbsolute, relative, resolve, sep } from 'node:path';

export interface ChecklistReferenceContext {
  /** The absolute path of the trusted tasks file of the current contract. */
  tasksPath: string;
  /** The logical ids the current checklist declares. */
  knownRefs: readonly string[];
  /**
   * The directory a relative path prefix resolves against: the contract
   * workspace, never the process working directory.
   */
  workspaceDir?: string;
}

export type ChecklistReferenceResult =
  | { ok: true; ref: string; source: 'bare' | 'trusted-path' }
  | { ok: false; code: ChecklistReferenceErrorCode; reason: string };

export type ChecklistReferenceErrorCode =
  | 'reference-malformed'
  | 'reference-path-not-traceable'
  | 'reference-path-traversal'
  | 'reference-unknown';

const REF = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The path prefix has to resolve to exactly the trusted tasks file. */
function isTrustedTasksPath(prefix: string, tasksPath: string, workspaceDir: string | null): boolean {
  if (!prefix.trim()) return false;
  // A relative prefix resolves against the contract workspace, so the same
  // relative name always means the same file for a given contract.
  const base = workspaceDir && !isAbsolute(prefix) ? workspaceDir : null;
  const normalizedPrefix = resolve(base ?? '.', prefix);
  const normalizedTasks = resolve(tasksPath);
  if (normalizedPrefix === normalizedTasks) return true;
  // The prefix may name a file inside the same directory as the trusted tasks
  // file, but it may not escape it or point somewhere else entirely.
  const rel = relative(normalizedTasks, normalizedPrefix);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false;
  return !rel.split(/[\\/]/).some((segment) => segment === '..');
}

/**
 * Normalize one checklist reference.
 *
 * A bare ref resolves against the current checklist's logical ids. A
 * `<path>#<ref>` reference is only accepted when the path is traceable to the
 * current contract's trusted tasks file, so a file elsewhere in the repo with
 * the same name can never stand in for the approved checklist.
 */
export function normalizeChecklistReference(
  raw: unknown,
  context: ChecklistReferenceContext,
): ChecklistReferenceResult {
  if (typeof raw !== 'string') {
    return { ok: false, code: 'reference-malformed', reason: 'the reference must be a string' };
  }
  const value = raw.trim();
  if (!value) {
    return { ok: false, code: 'reference-malformed', reason: 'the reference is empty' };
  }
  const hash = value.indexOf('#');
  if (hash >= 0) {
    const prefix = value.slice(0, hash).trim();
    const ref = value.slice(hash + 1).trim();
    if (!prefix || !ref) {
      return {
        ok: false,
        code: 'reference-malformed',
        reason: 'a path reference must name both a file and a ref',
      };
    }
    if (ref.includes('#')) {
      return {
        ok: false,
        code: 'reference-malformed',
        reason: 'a checklist reference may carry at most one "#"',
      };
    }
    if (!REF.test(ref)) {
      return {
        ok: false,
        code: 'reference-malformed',
        reason: `the ref "${ref}" is not a valid logical id`,
      };
    }
    const normalized = prefix.replaceAll('\\', '/');
    if (normalized.split('/').some((segment) => segment === '..')) {
      return {
        ok: false,
        code: 'reference-path-traversal',
        reason: 'the reference path traverses outside the contract workspace',
      };
    }
    if (!isTrustedTasksPath(prefix, context.tasksPath, context.workspaceDir ?? null)) {
      return {
        ok: false,
        code: 'reference-path-not-traceable',
        reason: 'the reference path is not the trusted tasks file of the current contract',
      };
    }
    if (!context.knownRefs.includes(ref)) {
      return {
        ok: false,
        code: 'reference-unknown',
        reason: `the ref "${ref}" is not declared by the current checklist`,
      };
    }
    return { ok: true, ref, source: 'trusted-path' };
  }
  if (!REF.test(value)) {
    return {
      ok: false,
      code: 'reference-malformed',
      reason: `the ref "${value}" is not a valid logical id`,
    };
  }
  if (!context.knownRefs.includes(value)) {
    return {
      ok: false,
      code: 'reference-unknown',
      reason: `the ref "${value}" is not declared by the current checklist`,
    };
  }
  return { ok: true, ref: value, source: 'bare' };
}

/**
 * Normalize a list of references.
 *
 * The first invalid reference decides the result: a batch that names an
 * unknown or malformed ref is refused as a whole, never partially accepted.
 */
export function normalizeChecklistReferences(
  raw: readonly unknown[],
  context: ChecklistReferenceContext,
): { ok: true; refs: readonly string[] } | { ok: false; code: ChecklistReferenceErrorCode; reason: string; index: number } {
  const refs: string[] = [];
  for (const [index, value] of raw.entries()) {
    const result = normalizeChecklistReference(value, context);
    if (!result.ok) return { ok: false, code: result.code, reason: result.reason, index };
    refs.push(result.ref);
  }
  return { ok: true, refs };
}

/** The directory that holds the trusted tasks file; used to reject foreign paths. */
export function checklistTasksDirectory(tasksPath: string): string {
  const index = tasksPath.lastIndexOf(sep);
  return index < 0 ? tasksPath : tasksPath.slice(0, index);
}

