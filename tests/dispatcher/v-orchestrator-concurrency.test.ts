import { describe, expect, it } from 'vitest';
import { VOrchestrator } from '../../src/dispatcher/v-orchestrator.js';

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

// This uses the real orchestrator entry point, but controlled inner rounds, not a real host.
function controlledOrchestrator(run: (chainId: string) => Promise<void>) {
  const orchestrator = new VOrchestrator({} as never, {} as never, {} as never, {} as never, new Map(), {} as never);
  (orchestrator as unknown as { wakeVInner: typeof run }).wakeVInner = run;
  return orchestrator;
}

function observe(promise: Promise<void>) {
  let state = 'pending';
  promise.then(() => { state = 'resolved'; }, () => { state = 'rejected'; });
  return () => state;
}

async function flush() { for (let i = 0; i < 8; i++) await Promise.resolve(); }

describe('VOrchestrator concurrent wake completion (controlled inner rounds, no host)', () => {
  it('waits for the merged next round and preserves requests made during that round', async () => {
    const rounds = [deferred(), deferred(), deferred()];
    const started: string[] = [];
    const orch = controlledOrchestrator(async chain => { const i = started.length; started.push(chain); await rounds[i].promise; });
    const first = orch.wakeV('a');
    const second = orch.wakeV('a');
    const third = orch.wakeV('a');
    const secondState = observe(second);
    expect(orch.isWakeInFlight('a')).toBe(true);
    await flush();
    expect(secondState()).toBe('pending');
    expect(started).toEqual(['a']);
    rounds[0].resolve();
    await first;
    await flush();
    expect(started).toEqual(['a', 'a']);
    expect(secondState()).toBe('pending');
    const fourth = orch.wakeV('a');
    const fourthState = observe(fourth);
    rounds[1].resolve();
    await Promise.all([second, third]);
    await flush();
    expect(started).toEqual(['a', 'a', 'a']);
    expect(fourthState()).toBe('pending');
    expect(orch.isWakeInFlight('a')).toBe(true);
    rounds[2].resolve();
    await fourth;
    expect(orch.isWakeInFlight('a')).toBe(false);
  });

  it('propagates each round failure to its own callers and continues queued and later requests', async () => {
    const rounds = [deferred(), deferred(), deferred()];
    let started = 0;
    const orch = controlledOrchestrator(async () => { await rounds[started++].promise; });
    const first = orch.wakeV('a');
    const second = orch.wakeV('a');
    const third = orch.wakeV('a');
    const firstResult = expect(first).rejects.toThrow('first failure');
    const secondResult = expect(second).rejects.toThrow('second failure');
    const thirdResult = expect(third).rejects.toThrow('second failure');
    rounds[0].reject(new Error('first failure'));
    await firstResult;
    await flush();
    expect(started).toBe(2);
    rounds[1].reject(new Error('second failure'));
    await Promise.all([secondResult, thirdResult]);
    expect(orch.isWakeInFlight('a')).toBe(false);
    const retry = orch.wakeV('a');
    await flush();
    expect(started).toBe(3);
    rounds[2].resolve();
    await retry;
    expect(orch.isWakeInFlight('a')).toBe(false);
  });

  it('runs different chains independently', async () => {
    const a = deferred();
    const b = deferred();
    const started: string[] = [];
    const orch = controlledOrchestrator(async chain => { started.push(chain); await (chain === 'a' ? a.promise : b.promise); });
    const first = orch.wakeV('a');
    const second = orch.wakeV('b');
    expect(started).toEqual(['a', 'b']);
    expect(orch.isWakeInFlight('a')).toBe(true);
    expect(orch.isWakeInFlight('b')).toBe(true);
    b.resolve();
    await second;
    expect(orch.isWakeInFlight('b')).toBe(false);
    expect(orch.isWakeInFlight('a')).toBe(true);
    a.resolve();
    await first;
    expect(orch.isWakeInFlight('a')).toBe(false);
  });
});
