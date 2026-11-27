/**
 * Compact, lossless rendering of a persisted contract body.
 *
 * The role prompt must carry the authoritative policy and plan without
 * becoming a second, drifting copy of them:
 *
 * - A pretty-printed JSON dump is complete but unreadable and long. The
 *   model has to diff two JSON blobs to find one field.
 * - A summary drops execution facts (argv, cwd, sourceRefs, digests). For a
 *   role without a contract read path that makes the facts unreadable,
 *   which the runtime forbids.
 *
 * This renderer keeps every field and prints one field group per line, so
 * the prompt stays scannable and the round trip stays exact:
 * `parseContractBody(renderContractBody(body))` equals `body`.
 *
 * The format is deliberately small:
 *
 *   {
 *     key: value
 *     record: {k=v; k2=v2}
 *     scalars: [a, b, c]
 *     records: [
 *       id=x; flag=true
 *       id=y; flag=false
 *     ]
 *   }
 *
 * A string value is printed raw when it cannot be confused with the
 * separators, and JSON-quoted otherwise, so the parser stays exact.
 */
/** Render a contract body as one field group per line, keeping every field. */
export declare function renderContractBody(value: unknown): string;
/** Parse a rendered contract body back into the original value. */
export declare function parseContractBody(text: string): unknown;
