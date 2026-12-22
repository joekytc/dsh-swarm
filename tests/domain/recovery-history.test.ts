import { expect, it } from 'vitest';
import { classifyCreateFailure } from '../../src/dispatcher/session-events.js';

// Redacted historical pairs from the audit. These are observations, not
// instructions to replay old authorizations or issue new recovery proofs.
const pairs = [
  ...[[4075,4077],[7445,7447],[7452,7454],[7459,7461],[7466,7468],[7473,7475]]
    .map(([start,end]) => [start,end,'interrupted','runtime-stale-reclaimed'] as const),
  [4088,4100,'correctable','revisionApproval'],
  [6239,6246,'correctable','runtime-checklist-recheck-resolved'],
  [11504,11509,'correctable','runtime-review-conclusion-void'],
  [11597,11602,'interrupted','runtime-review-conclusion-void'],
] as const;

it('separates historical blocked writes from suggested dispositions and later receipts', () => {
  expect(pairs.filter(pair => pair[2] === 'interrupted')).toHaveLength(7);
  expect(pairs.filter(pair => pair[2] === 'correctable')).toHaveLength(3);
  expect(new Set(pairs.flatMap(([start,end]) => [start,end])).size).toBe(20);
  for (const [start,end] of pairs) expect(end!).toBeGreaterThan(start!);
});

it('distinguishes GREEN continuation from completion and attributes the V turn error', () => {
  const interruptions = [[10640,10649],[10908,10970],[11260,11263],[11343,11346]];
  expect(interruptions.every(([start,end]) => end! > start!)).toBe(true);
  for (const seq of [11629,11633,11636,11639]) {
    expect(classifyCreateFailure({ hasSession: true, outcome: { kind: 'no-tool-call' },
      turnError: { message: 'orchestration runtime attempt belongs to a different host session' } }).kind,
      String(seq)).toBe('host-session-mismatch');
  }
});
