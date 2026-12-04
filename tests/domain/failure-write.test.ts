// tests/domain/failure-write.test.ts
import { describe, expect, it } from 'vitest';
import { assertRealBlock, failureEventKind, interruptionCodeOf, interruptionSourceOf } from '../../src/domain/failure-write.js';
import type { FailureFact } from '../../src/domain/failure-fact.js';

function fact(disposition: FailureFact['disposition']): FailureFact {
  return {
    category: 'unknown', source: 'system', confidence: 'verified', disposition,
    code: 'test-fact', detail: 'a signed failure', owner: 'unknown', supplyAt: '', nextAction: '',
  };
}

describe('failure fact write authority', () => {
  it('maps a correctable fact to a same-card completion rejection', () => {
    expect(failureEventKind(fact('correctable'))).toBe('task/completion-rejected');
  });
  it('maps an interrupted fact to a runtime interruption', () => {
    expect(failureEventKind(fact('interrupted'))).toBe('runtime/interrupted');
  });
  it('maps a blocked fact to a real task block', () => {
    expect(failureEventKind(fact('blocked'))).toBe('task/blocked');
  });
  it('refuses to write task/blocked for a correctable fact', () => {
    expect(() => assertRealBlock(fact('correctable'))).toThrow(/not a real block/);
  });
  it('refuses to write task/blocked for an interrupted fact', () => {
    expect(() => assertRealBlock(fact('interrupted'))).toThrow(/not a real block/);
  });
  it('accepts a real block', () => {
    expect(() => assertRealBlock(fact('blocked'))).not.toThrow();
  });
  it('maps a system-produced fact to a legal gate interruption source', () => {
    expect(interruptionSourceOf(fact('interrupted'))).toBe('gate');
  });
  it('maps a runtime-assembly fact to the runtime-unavailable stop code', () => {
    expect(interruptionCodeOf({ ...fact('interrupted'), category: 'runtime-assembly' })).toBe('runtime-unavailable');
  });
});
