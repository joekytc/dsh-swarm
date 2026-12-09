/**
 * PT pass advice transfer contract (master plan v1.1 §G1 / T11).
 *
 * The accepted PT review record is authoritative. A D card must carry its
 * rendered advice lines unchanged in the final `评审遗留建议` section.
 */
/** The section heading the D card body must use for the transferred advice. */
export declare const ADVICE_SECTION_HEADING = "## \u8BC4\u5BA1\u9057\u7559\u5EFA\u8BAE";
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
