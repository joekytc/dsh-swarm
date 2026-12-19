/**
 * PT pass advice transfer contract (master plan v1.1 §G1 / T11).
 *
 * The accepted PT review record is authoritative. A D card must carry its
 * rendered advice lines unchanged in the final `评审遗留建议` section.
 */
/**
 * Extract the first advice section from a card body, verbatim. Fenced examples
 * inside the section are retained because rework prompts copy this section.
 */
export declare function extractAdviceSection(body: string): string | undefined;
/** Advice entry lines, excluding the section heading and fenced examples. */
export declare function adviceEntryLines(body: string): string[];
/** Verify exact, unique, final transfer of the accepted PT advice. */
export declare function adviceTransferErrors(input: {
    expectedLines: readonly string[];
    body: string;
}): string[];
