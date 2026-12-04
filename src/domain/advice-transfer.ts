/**
 * PT pass advice transfer contract (master plan v1.1 §G1 / T11).
 *
 * The accepted PT review record is authoritative. A D card must carry its
 * rendered advice lines unchanged in the final `评审遗留建议` section.
 */

/** The section heading the D card body must use for the transferred advice. */
export const ADVICE_SECTION_HEADING = '## 评审遗留建议';

interface AdviceSection {
  text: string;
  isFinal: boolean;
}

interface AdviceScan {
  sections: AdviceSection[];
  invalidHeading: boolean;
  wrappedSectionNotFinal: boolean;
}

interface MarkdownFence {
  character: string;
  length: number;
}

const ADVICE_HEADING = /^## 评审遗留建议(?:（[^（）\r\n]+）)?$/;
const ADVICE_HEADING_PREFIX = /^##\s+评审遗留建议/;

function fenceMarker(line: string): { fence: MarkdownFence; info: string } | undefined {
  const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if (!match) return undefined;
  return {
    fence: { character: match[1]![0]!, length: match[1]!.length },
    info: match[2]!.trim(),
  };
}

function closesFence(line: string, fence: MarkdownFence): boolean {
  const marker = fenceMarker(line);
  return Boolean(
    marker
    && marker.fence.character === fence.character
    && marker.fence.length >= fence.length
    && marker.info.length === 0,
  );
}

/**
 * Find Markdown wrappers whose first content line is an advice heading. The
 * wrapper is a presentation detail; its contents still participate in the
 * same top-level heading and final-section checks as ordinary Markdown.
 */
function unwrapAdviceMarkdownBlocks(lines: string[]): {
  lines: string[];
  notFinal: boolean;
} {
  const output: string[] = [];
  let wrappedSectionNotFinal = false;
  for (let index = 0; index < lines.length;) {
    const opening = fenceMarker(lines[index]!);
    if (!opening) {
      output.push(lines[index]!);
      index++;
      continue;
    }

    let close = index + 1;
    while (close < lines.length && !closesFence(lines[close]!, opening.fence)) close++;
    if (close >= lines.length) {
      output.push(lines[index]!);
      index++;
      continue;
    }

    const content = lines.slice(index + 1, close);
    const firstContent = content.find(line => line.trim().length > 0);
    if (opening.info.toLowerCase() !== 'markdown'
      || !firstContent
      || !ADVICE_HEADING.test(firstContent.trim())) {
      output.push(...lines.slice(index, close + 1));
      index = close + 1;
      continue;
    }

    const trailing = lines.slice(close + 1);
    if (trailing.some(line => line.trim().length > 0)) wrappedSectionNotFinal = true;
    output.push(...content);
    index = close + 1;
  }
  return { lines: output, notFinal: wrappedSectionNotFinal };
}

function scanAdviceSections(body: string): AdviceScan {
  const normalizedBody = body.replace(/\r\n/g, '\n');
  const unwrapped = unwrapAdviceMarkdownBlocks(normalizedBody.split('\n'));
  const lines = unwrapped.lines;
  const sections: AdviceSection[] = [];
  let invalidHeading = false;
  let currentStart: number | undefined;
  let fence: MarkdownFence | undefined;

  const closeSection = (endLine: number) => {
    if (currentStart === undefined) return;
    const sectionLines = lines.slice(currentStart, endLine);
    while (sectionLines.length > 1 && sectionLines.at(-1)!.trim().length === 0) sectionLines.pop();
    sections.push({
      text: sectionLines.join('\n'),
      isFinal: endLine === lines.length,
    });
    currentStart = undefined;
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const marker = fenceMarker(line);
    if (fence) {
      if (closesFence(line, fence)) fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker.fence;
      continue;
    }

    const headingLine = line.replace(/^ {0,3}/, '');
    const isAdviceHeading = ADVICE_HEADING.test(headingLine);
    const isAdviceHeadingLike = ADVICE_HEADING_PREFIX.test(headingLine);
    const isSectionHeading = /^#{1,2}[ \t]+/.test(headingLine);
    if (isAdviceHeading || isAdviceHeadingLike || isSectionHeading) {
      closeSection(index);
      if (isAdviceHeading) currentStart = index;
      else if (isAdviceHeadingLike) invalidHeading = true;
    }
  }
  closeSection(lines.length);

  return {
    sections,
    invalidHeading,
    wrappedSectionNotFinal: unwrapped.notFinal,
  };
}

/**
 * Extract the first advice section from a card body, verbatim. Fenced examples
 * inside the section are retained because rework prompts copy this section.
 */
export function extractAdviceSection(body: string): string | undefined {
  return scanAdviceSections(body).sections[0]?.text;
}

/** Advice entry lines, excluding the section heading and fenced examples. */
export function adviceEntryLines(body: string): string[] {
  const section = extractAdviceSection(body);
  if (section === undefined) return [];
  const lines: string[] = [];
  let fence: MarkdownFence | undefined;
  for (const [index, line] of section.split('\n').entries()) {
    const marker = fenceMarker(line);
    if (fence) {
      if (closesFence(line, fence)) fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker.fence;
      continue;
    }
    if (index === 0 || line.trim().length === 0) continue;
    lines.push(line);
  }
  return lines;
}

/** Verify exact, unique, final transfer of the accepted PT advice. */
export function adviceTransferErrors(input: {
  expectedLines: readonly string[];
  body: string;
}): string[] {
  const scan = scanAdviceSections(input.body);
  if (scan.invalidHeading) {
    return ['delivery.advice-section-heading-invalid: the advice section heading must use the exact contract title'];
  }
  if (scan.sections.length > 1) {
    return ['delivery.advice-section-duplicate: the D card body must carry exactly one 评审遗留建议 section'];
  }
  const section = scan.sections[0];
  if (scan.wrappedSectionNotFinal || (section && !section.isFinal)) {
    return ['delivery.advice-section-not-final: the 评审遗留建议 section must be the final top-level section in the D card body'];
  }
  if (input.expectedLines.length === 0) {
    return section === undefined
      ? []
      : ['delivery.advice-not-expected: the D card body carries a 评审遗留建议 section but this chain has no PT pass advice'];
  }
  if (section === undefined) {
    return ['delivery.advice-not-transferred: the D card body must carry the PT pass advice in a 评审遗留建议 section'];
  }

  const transferredLines = adviceEntryLines(input.body);
  if (transferredLines.length !== input.expectedLines.length
    || input.expectedLines.some((line, index) => transferredLines[index] !== line)) {
    return [
      `delivery.advice-not-transferred: the D card advice entries must exactly match the ${input.expectedLines.length} accepted PT pass entries, in order and without additions`,
    ];
  }
  return [];
}
