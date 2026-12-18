export interface ProjectMethodSource {
    path: string;
    anchor: string;
    kind: 'script' | 'method';
    name: string;
}
/**
 * Parse a methodSourceRef into its declaration file and anchor.
 *
 * Two forms are supported without language assumptions:
 * - package.json#scripts.<test-script> (legacy package scripts)
 * - <safe relative>.json#methods.<name> (language-neutral argv declaration)
 */
export declare function parseProjectMethodSourceRef(value: unknown): ProjectMethodSource | null;
export declare function validProjectMethodSourceRef(value: unknown): value is string;
/** Read a declared method argv array, validating shape only (no shell interpretation). */
export declare function readProjectMethodArgv(root: Record<string, unknown>, name: string): string[] | null;
