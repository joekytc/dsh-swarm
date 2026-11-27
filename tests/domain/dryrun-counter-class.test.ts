import { describe, expect, it } from 'vitest';
import { runtimeToolCounterClass } from '../../src/domain/runtime-budget.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { toolArgsDigest } from '../../src/tools/tool-call-guard.js';

describe('argument-bound completion budget classification', () => {
  it('exempts only the actual boolean completion diagnostic', () => {
    expect(runtimeToolCounterClass('kanban_complete', { dryRun: true })).toBe('read-only');
    for (const argumentsValue of [undefined, null, {}, { dryRun: false }, { dryRun: 'true' }, { dryRun: 1 }, [{ dryRun: true }]]) {
      expect(runtimeToolCounterClass('kanban_complete', argumentsValue)).toBe('closeout');
    }
  });
  it('keeps other tools in their reviewed class even with a dryRun flag', () => {
    for (const [tool, expected] of [['wiki_write', 'ordinary'], ['unknown', 'ordinary'], ['bash', 'host-owned'], ['kanban_heartbeat', 'heartbeat']]) {
      expect(runtimeToolCounterClass(tool!, { dryRun: true })).toBe(expected);
    }
  });
  it.each([null, {}, [], { nested: [{}, [], [null, true]] }, { dryRun: true }, { dryRun: 'true', metadata: { b: [true, null, 2], a: '中文' } }, { z: -0, a: 1e30 }])(
    'proves the pure domain digest matches host invocation hashing for valid JSON %j', args => {
      expect(canonicalDigest(args)).toBe(toolArgsDigest(args));
    });
  it('rejects undefined rather than equating it to a valid JSON argument value', () => {
    expect(() => canonicalDigest(undefined)).toThrow('Expected a JSON value');
    expect(toolArgsDigest(undefined)).not.toBe(toolArgsDigest(null));
    expect(toolArgsDigest(undefined)).not.toBe(toolArgsDigest({}));
    expect(() => canonicalDigest({ nested: [undefined] })).toThrow('Expected a JSON value');
  });
});
