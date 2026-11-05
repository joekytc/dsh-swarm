// src/domain/verification-verdict.ts
/**
 * Structured test-result verdicts for the V2 delivery gate.
 *
 * The approved rules (unified-rules R15-R18) require that an exit code of 0 is
 * never enough on its own: zero relevant tests, an entirely skipped suite and a
 * conflicting report are all "cannot confirm" outcomes, and plain FAIL/Error
 * text must not decide the quality conclusion by itself.
 *
 * This module reads the structured report a runner actually produced. It never
 * infers a verdict from generic failure prose, and it never promotes a missing
 * report to a pass.
 */

export type VerificationVerdictKind = 'pass' | 'fail' | 'unknown';

export interface VerificationCaseFacts {
  /** Cases the runner reported as executed and passing. */
  passed: number;
  /** Cases the runner reported as executed and failing. */
  failed: number;
  /** Cases the runner reported as skipped or todo. */
  skipped: number;
  /** Total cases the runner reported, when the report states a total. */
  total: number | null;
  /**
   * The selection the runner was asked to execute, already expanded to the
   * concrete case or file identities that the report should cover.
   */
  requested: readonly string[];
  /** Identities the report claims it executed. */
  observed: readonly string[];
}

export interface VerificationVerdict {
  kind: VerificationVerdictKind;
  /** Stable machine reason; used by the provider to pick the gate outcome. */
  code: string;
  reason: string;
  /** Actionable next step for the role that owns the gap. */
  nextAction: string;
  executed: readonly string[];
  skipped: readonly string[];
  failed: readonly string[];
  /** True when the runner report contradicts itself. */
  conflicting: boolean;
}

export interface StructuredReportFacts {
  /** Whether the runner produced a parseable structured report at all. */
  parsed: boolean;
  /** Verbatim parse failure or protocol gap, when `parsed` is false. */
  parseError: string | null;
  cases: VerificationCaseFacts | null;
}

/**
 * Parse the runner's own summary line.
 *
 * A runner that printed no summary line produced no report; that is an
 * "unknown" outcome, never a pass.
 */
export function parseRunnerSummary(output: string): StructuredReportFacts {
  // Vitest / Jest style: "Tests  2 failed | 3 passed | 4 skipped (5)" or
  // "Tests: 2 failed, 3 passed, 4 skipped, 5 total".
  // The word must be the plural `Tests` and must not be followed by another
  // word character: vitest also prints a "Test Files  1 passed (1)" line, and
  // matching that line would count files instead of test cases.
  const vitestLike = /^\s*Tests\b[^\S\n]*:?\s*(.*)$/im.exec(output);
  if (vitestLike) {
    const body = vitestLike[1] ?? '';
    const count = (label: string): number | null => {
      const match = new RegExp(`(\\d+)\\s+${label}\\b`, 'i').exec(body);
      return match ? Number(match[1]) : null;
    };
    const failed = count('failed');
    const passed = count('passed');
    const skippedRaw = count('skipped');
    const todoRaw = count('todo');
    const totalRaw = count('total');
    const parenthesised = /\(\s*(\d+)\s*\)\s*$/.exec(body);
    const anyCount = failed !== null || passed !== null || skippedRaw !== null
      || todoRaw !== null || totalRaw !== null || parenthesised !== null;
    if (anyCount) {
      const total = totalRaw ?? (parenthesised ? Number(parenthesised[1]) : null);
      return {
        parsed: true,
        parseError: null,
        cases: {
          passed: passed ?? 0,
          failed: failed ?? 0,
          skipped: (skippedRaw ?? 0) + (todoRaw ?? 0),
          total,
          requested: [],
          observed: [],
        },
      };
    }
  }
  // TAP style: reuse the structured TAP parser so `not ok` counts as a
  // failure instead of being invisible.
  const tap = parseTapReport(output);
  if (tap.parsed) return tap;
  return {
    parsed: false,
    parseError: 'the runner printed no test summary line',
    cases: null,
  };
}

const PASS = (reason: string, facts: VerificationCaseFacts): VerificationVerdict => ({
  kind: 'pass',
  code: 'verification-passed',
  reason,
  nextAction: 'Continue to the next delivery obligation.',
  executed: [...facts.observed],
  skipped: [],
  failed: [],
  conflicting: false,
});

const UNKNOWN = (
  code: string, reason: string, nextAction: string,
  facts: VerificationCaseFacts | null,
): VerificationVerdict => ({
  kind: 'unknown',
  code,
  reason,
  nextAction,
  executed: facts ? [...facts.observed] : [],
  // The skipped list holds the cases the runner reported as skipped, not the
  // requested obligations: a requested obligation is not a skipped case.
  skipped: [],
  failed: [],
  conflicting: false,
});

/**
 * Decide the verdict for one structured verification report.
 *
 * The order matters: a contradictory report is reported as a conflict before
 * it is counted as zero tests, because a conflict needs a human/tool fix, not
 * a "the suite is empty" fix.
 */
export function decideVerificationVerdict(
  report: StructuredReportFacts,
): VerificationVerdict {
  if (!report.parsed || !report.cases) {
    return UNKNOWN(
      'verification-report-unavailable',
      report.parseError
        ? `The runner report could not be parsed: ${report.parseError}`
        : 'The runner produced no parseable structured report.',
      'Obtain a structured report from the approved runner for this verification item.',
      null,
    );
  }

  const facts = report.cases;
  const executedCount = facts.passed + facts.failed;

  // The total is compared against the executed **and** skipped cases: some
  // runners state a total that excludes the skipped cases, so a skipped case
  // must not be read as a contradiction — but a total that is larger than
  // the executed and skipped cases is a contradiction in the other
  // direction, and it must not be silently read as a pass.
  if (facts.total !== null && facts.total < executedCount) {
    return {
      ...UNKNOWN(
        'verification-report-conflict',
        `The runner report is inconsistent: it states ${facts.total} total cases but reports ${executedCount} executed cases.`,
        'Re-run the verification with a runner whose report totals are consistent.',
        facts,
      ),
      conflicting: true,
    };
  }
  if (facts.total !== null && facts.total > executedCount + facts.skipped) {
    return {
      ...UNKNOWN(
        'verification-report-conflict',
        `The runner report is inconsistent: it states ${facts.total} total cases but accounts for only ${executedCount + facts.skipped} of them.`,
        'Re-run the verification with a runner whose report totals are consistent.',
        facts,
      ),
      conflicting: true,
    };
  }

  if (facts.failed > 0) {
    return {
      kind: 'fail',
      code: 'verification-failed',
      reason: `${facts.failed} of ${executedCount} executed cases failed.`,
      nextAction: 'Fix the failing cases in this round and resubmit the delivery.',
      executed: [...facts.observed],
      skipped: [],
      failed: [...facts.observed],
      conflicting: false,
    };
  }

  if (executedCount === 0) {
    if (facts.skipped > 0 && facts.requested.length > 0) {
      return UNKNOWN(
        'verification-all-skipped',
        `All ${facts.skipped} selected cases were skipped; no case actually ran.`,
        'Run the selected cases for real, or obtain an approved change of the required verification method.',
        facts,
      );
    }
    if (facts.total === 0) {
      return UNKNOWN(
        'verification-zero-tests',
        'The runner reported zero test cases for this verification item.',
        'Select the real verification scope for this item and run it again.',
        facts,
      );
    }
    return UNKNOWN(
      'verification-zero-executed',
      'The runner reported no executed case for this verification item.',
      'Re-run the verification so the selected cases actually execute.',
      facts,
    );
  }

  // "Every selected case was skipped" can only be decided from the runner's
  // own totals: the requested list holds obligation identities, not case
  // identities, so it cannot be counted against the skipped cases.
  if (facts.skipped > 0 && facts.total !== null && facts.skipped >= facts.total) {
    return UNKNOWN(
      'verification-all-skipped',
      `Every one of the ${facts.total} reported cases was skipped.`,
      'Run the selected cases for real, or obtain an approved change of the required verification method.',
      facts,
    );
  }

  return PASS(
    `${facts.passed} of ${executedCount} executed cases passed.`,
    facts,
  );
}

/**
 * Parse a runner report into structured facts.
 *
 * Only the runner's own report format is trusted here; generic FAIL/Error
 * prose is deliberately not part of the parse, so ordinary output text can
 * never decide the verdict on its own.
 */
export function parseStructuredReport(
  output: string,
  protocol: 'vitest-json' | 'jest-json' | 'tap',
): StructuredReportFacts {
  if (protocol === 'tap') {
    return parseTapReport(output);
  }
  return parseJsonReport(output, protocol);
}

function parseJsonReport(
  output: string,
  protocol: 'vitest-json' | 'jest-json',
): StructuredReportFacts {
  const start = output.indexOf('{');
  const end = output.lastIndexOf('}');
  if (start < 0 || end <= start) {
    return { parsed: false, parseError: 'no JSON report object in output', cases: null };
  }
  let payload: unknown;
  try {
    payload = JSON.parse(output.slice(start, end + 1));
  } catch (error) {
    return {
      parsed: false,
      parseError: `JSON report is not parseable: ${error instanceof Error ? error.message : String(error)}`,
      cases: null,
    };
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { parsed: false, parseError: 'JSON report is not an object', cases: null };
  }
  const root = payload as Record<string, unknown>;
  const testResults = root.testResults;
  const suites = Array.isArray(testResults) ? testResults : null;
  if (!suites) {
    return { parsed: false, parseError: 'JSON report has no testResults array', cases: null };
  }
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let total: number | null = null;
  const observed: string[] = [];
  for (const suite of suites) {
    if (!suite || typeof suite !== 'object' || Array.isArray(suite)) continue;
    const suiteRecord = suite as Record<string, unknown>;
    const assertions = Array.isArray(suiteRecord.assertionResults)
      ? suiteRecord.assertionResults : [];
    const suiteTotal = typeof suiteRecord.numTotalTests === 'number'
      ? suiteRecord.numTotalTests : null;
    if (suiteTotal !== null) total = (total ?? 0) + suiteTotal;
    const name = typeof suiteRecord.name === 'string' ? suiteRecord.name : '';
    for (const assertion of assertions) {
      if (!assertion || typeof assertion !== 'object' || Array.isArray(assertion)) continue;
      const record = assertion as Record<string, unknown>;
      const status = typeof record.status === 'string' ? record.status : '';
      const identity = typeof record.fullName === 'string' && record.fullName
        ? record.fullName
        : [name, typeof record.title === 'string' ? record.title : ''].filter(Boolean).join(' > ');
      if (status === 'passed') {
        passed += 1;
        if (identity) observed.push(identity);
      } else if (status === 'failed') {
        failed += 1;
        if (identity) observed.push(identity);
      } else if (status === 'pending' || status === 'skipped' || status === 'todo') {
        skipped += 1;
      }
    }
  }
  if (protocol === 'vitest-json' && total === null) {
    const numTotal = typeof root.numTotalTests === 'number' ? root.numTotalTests : null;
    if (numTotal !== null) total = numTotal;
  }
  return {
    parsed: true,
    parseError: null,
    cases: { passed, failed, skipped, total, requested: [], observed },
  };
}

function parseTapReport(output: string): StructuredReportFacts {
  const lines = output.split(/\r?\n/);
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const observed: string[] = [];
  let sawPlan = false;
  let total: number | null = null;
  for (const line of lines) {
    const test = /^(not ok|ok)\s+\d+\s+-?\s*(.*)$/.exec(line);
    if (test) {
      sawPlan = true;
      const identity = test[2].trim();
      if (/#\s*(?:skip|todo)(?:\s|$)/i.test(identity)) {
        skipped += 1;
        continue;
      }
      if (test[1] === 'ok') passed += 1;
      else failed += 1;
      if (identity) observed.push(identity);
      continue;
    }
    if (/^#\s*skip\s+\d+\s+-?\s*(.*)$/i.test(line)) {
      sawPlan = true;
      skipped += 1;
      continue;
    }
    const plan = /^#\s*tests\s+(\d+)\b/im.exec(line);
    if (plan) {
      sawPlan = true;
      total = Number(plan[1]);
    }
  }
  if (!sawPlan) {
    return { parsed: false, parseError: 'no TAP plan found in output', cases: null };
  }
  return {
    parsed: true,
    parseError: null,
    cases: { passed, failed, skipped, total, requested: [], observed },
  };
}

