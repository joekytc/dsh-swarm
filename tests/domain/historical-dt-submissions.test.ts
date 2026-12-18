import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Locks the historical DT submission sample used by the C04 recovery check.
 *
 * The sample is the real argument set of the seven `kanban_complete` calls the
 * historical DT task issued in chain ch_1_mxqx6hw8, extracted from the
 * session log and sanitized. Its shape is the acceptance evidence: five
 * evidence-supplement submissions and two accepted submissions, with the
 * reference shapes that the current review judgement has to classify.
 */
const sample = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'fixtures',
  'historical-dt-submissions.json'), 'utf8')) as {
  source: string;
  calls: {
    callId: string;
    dryRun?: boolean;
    review: {
      verdict: string | null;
      acceptance: string;
      evidenceRefs: string[];
      gaps: string[];
      issues: unknown[];
    };
  }[];
};

describe('historical DT submission sample', () => {
  it('keeps the seven real submissions and their recorded decisions', () => {
    expect(sample.calls).toHaveLength(7);
    expect(sample.calls.map(call => call.review.acceptance)).toEqual([
      'needs-evidence', 'needs-evidence', 'needs-evidence', 'needs-evidence', 'needs-evidence',
      'accepted', 'accepted',
    ]);
    expect(sample.calls.map(call => call.review.verdict)).toEqual([
      null, null, null, null, null, 'pass', 'pass',
    ]);
    expect(new Set(sample.calls.map(call => call.callId)).size).toBe(7);
  });

  it('keeps the recorded reference shapes that the review judgement classifies', () => {
    const [first, second, third, fourth, fifth, sixth, seventh] = sample.calls;
    // Group 1 cites aggregate identifiers next to the recorded runs.
    expect(first.review.evidenceRefs).toEqual(expect.arrayContaining([
      'run:run-mxr7hgo2-qsq9h29f', 'story-1', 'task:t_5_mxqyl8ci',
      'plan:plan-t_3_mxqx82q0',
    ]));
    // Group 2 cites the recorded runs only.
    expect(second.review.evidenceRefs).toHaveLength(8);
    expect(second.review.evidenceRefs.every(ref => ref.startsWith('run:') || ref.startsWith('run-mxr7')))
      .toBe(true);
    // Group 3 cites requirement numbers instead of recorded runs.
    expect(third.review.evidenceRefs).toEqual(['1.1', '1.2', '1.3', '2.1', '2.2', '2.3',
      '3.1', '3.2', '4.1', '5.1', '5.2', '6.1', '6.2']);
    // Groups 4 and 5 drop the recorded gaps and keep the needs-evidence decision.
    expect(fourth.review.gaps).toHaveLength(0);
    expect(fifth.review.gaps).toHaveLength(0);
    expect([fourth, fifth].every(call => call.review.acceptance === 'needs-evidence')).toBe(true);
    // The last two submissions accept the delivery while keeping two open issues.
    expect([sixth, seventh].every(call => call.review.issues.length === 2)).toBe(true);
    expect([sixth, seventh].every(call => call.review.issues.every(issue =>
      (issue as { resolved?: boolean }).resolved === false))).toBe(true);
  });
});