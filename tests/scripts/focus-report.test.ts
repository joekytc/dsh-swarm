import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';

it('counts calls separately from model steps, retaining missing results and mixed activity', () => {
  const events = [
    { type: 'step/start', time: 1 },
    { type: 'assistant/message', time: 9, data: { usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 5, totalTokens: 999 } } },
    { type: 'tool/call', seq: 3, data: { callId: 'first' } },
    { type: 'tool/call', seq: 4, data: { callId: 'second' } },
    { type: 'tool/result', time: 900, data: { message: { toolCallId: 'first' } } },
    { type: 'step/end' },
    { type: 'step/start', time: 910 },
    { type: 'assistant/message', time: 920, data: { usage: { inputTokens: 25, outputTokens: 5, totalTokens: 999 } } },
    { type: 'tool/call', seq: 9, data: { callId: 'last' } },
    { type: 'step/end' },
  ];
  const input = events.map(event => JSON.stringify(event)).join('\n');
  const report = JSON.parse(execFileSync(process.execPath, ['scripts/focus-report.mjs',
    '{"business":[3,9],"overhead":[4]}'], { input, encoding: 'utf8' }));
  expect(report.calls).toMatchObject({ attributed: 3, focus: 2 / 3, friction: 1 / 3 });
  expect(report.tokens).toMatchObject({ unknown: 20, attributed: 30, focus: 1 });
  expect(report.modelMs).toMatchObject({ unknown: 8, attributed: 10, focus: 1 });
  expect(report.unanswered).toBe(2);

  const dir = mkdtempSync(join(tmpdir(), 'focus-report-'));
  try {
    const log = join(dir, 'session.jsonl');
    const labels = join(dir, 'labels.json');
    writeFileSync(log, input);
    writeFileSync(labels, JSON.stringify({ labels: { business: [3, 9], overhead: [4] } }));
    expect(JSON.parse(execFileSync(process.execPath, ['scripts/focus-report.mjs', labels, log], { encoding: 'utf8' }))).toEqual(report);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('does not zero malformed or negative usage counters', () => {
  const run = (usage: Record<string, unknown>) => JSON.parse(execFileSync(process.execPath, ['scripts/focus-report.mjs', '{"business":[3]}'], {
    input: [
      { type: 'step/start', time: 1 },
      { type: 'assistant/message', time: 9, data: { usage } },
      { type: 'tool/call', seq: 3, data: { callId: 'call' } },
      { type: 'tool/result', data: { message: { toolCallId: 'call' } } },
      { type: 'step/end' },
    ].map(event => JSON.stringify(event)).join('\n'),
    encoding: 'utf8',
  }));
  const malformedCache = run({ inputTokens: 10, cacheReadTokens: '10', outputTokens: 5 });
  expect(malformedCache).toMatchObject({ missingUsage: 1 });
  expect(malformedCache.tokens).toMatchObject({ business: 0, unknown: 0, attributed: 0 });
  const negativeInput = run({ inputTokens: -10, cacheWriteTokens: 2, outputTokens: 5 });
  expect(negativeInput).toMatchObject({ missingUsage: 1 });
  expect(negativeInput.tokens).toMatchObject({ business: 0, unknown: 0, attributed: 0 });
});

it('pins the 0.5.8 role call labels and their reference counts', () => {
  const fixture = JSON.parse(readFileSync('tests/fixtures/focus-baseline-0.5.8.json', 'utf8'));
  expect(fixture.version).toBe(1);
  expect(fixture.samples).toHaveLength(6);
  const total = { business: 0, workflow: 0, overhead: 0 };
  for (const sample of fixture.samples) {
    for (const key of Object.keys(total) as Array<keyof typeof total>) {
      total[key] += sample.labels[key].length;
      expect(sample.reference.calls[key]).toBe(sample.labels[key].length);
    }
    expect(sample.reference.calls.unknown).toBe(0);
    for (const metric of ['calls', 'tokens', 'modelMs'] as const) {
      const reference = sample.reference[metric];
      const attributed = reference.business + reference.workflow + reference.overhead;
      expect(reference.attributed).toBe(attributed);
      expect(reference.focus).toBeCloseTo(reference.business / attributed, 12);
      expect(reference.friction).toBeCloseTo(reference.overhead / attributed, 12);
    }
  }
  expect(total).toEqual({ business: 177, workflow: 150, overhead: 183 });
  const sums = { calls: 0, tokens: 0, modelMs: 0 };
  for (const sample of fixture.samples) {
    sums.calls += sample.reference.calls.attributed;
    sums.tokens += sample.reference.tokens.attributed;
    sums.modelMs += sample.reference.modelMs.attributed;
  }
  expect(sums).toEqual({ calls: 510, tokens: 53_030_862, modelMs: 4_140_470 });
});
