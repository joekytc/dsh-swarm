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
export type ChecklistReferenceResult = {
    ok: true;
    ref: string;
    source: 'bare' | 'trusted-path';
} | {
    ok: false;
    code: ChecklistReferenceErrorCode;
    reason: string;
};
export type ChecklistReferenceErrorCode = 'reference-malformed' | 'reference-path-not-traceable' | 'reference-path-traversal' | 'reference-unknown';
/**
 * Normalize one checklist reference.
 *
 * A bare ref resolves against the current checklist's logical ids. A
 * `<path>#<ref>` reference is only accepted when the path is traceable to the
 * current contract's trusted tasks file, so a file elsewhere in the repo with
 * the same name can never stand in for the approved checklist.
 */
export declare function normalizeChecklistReference(raw: unknown, context: ChecklistReferenceContext): ChecklistReferenceResult;
/**
 * Normalize a list of references.
 *
 * The first invalid reference decides the result: a batch that names an
 * unknown or malformed ref is refused as a whole, never partially accepted.
 */
export declare function normalizeChecklistReferences(raw: readonly unknown[], context: ChecklistReferenceContext): {
    ok: true;
    refs: readonly string[];
} | {
    ok: false;
    code: ChecklistReferenceErrorCode;
    reason: string;
    index: number;
};
/** The directory that holds the trusted tasks file; used to reject foreign paths. */
export declare function checklistTasksDirectory(tasksPath: string): string;
