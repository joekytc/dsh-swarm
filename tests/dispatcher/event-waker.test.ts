import { describe, it, expect } from 'vitest';
import { EventWaker } from '../../src/dispatcher/event-waker.js';
import type { KanbanEvent } from '../../src/domain/types.js';

function ev(seq: number, kind: KanbanEvent['kind'], chainId: string): KanbanEvent {
  return { seq, chainId, taskId: null, kind, payload: {}, author: 'system', at: seq };
}

describe('EventWaker', () => {
  it('wakes V on spec-card/approved', async () => {
    const wakes: string[] = [];
    const waker = new EventWaker({ on: () => () => {} } as never, { staleTimeoutSeconds: 1, maxRetries: 3, heartbeatIntervalSeconds: 1 } as never);
    waker.setWakeImpl(async (chainId: string) => { wakes.push(chainId); });
    await waker.onEvent(ev(1, 'spec-card/approved', 'ch_1'));
    expect(wakes).toEqual(['ch_1']);
  });
  it('wakes V only for a continued orchestration round', async () => {
    const wakes: string[] = [];
    const waker = new EventWaker({}, {} as never);
    waker.setWakeImpl(async (chainId) => { wakes.push(chainId); });
    const round = (seq: number, target: Record<string, unknown>, cause: string): KanbanEvent => ({
      seq, chainId: 'ch_1', taskId: null, kind: 'runtime/round-opened',
      payload: { target, cause, roundId: `r-${seq}`, previousRoundId: `r-${seq - 1}`, controlRef: 'ctl', policySnapshot: {} },
      author: 'system', at: seq,
    });
    await waker.onEvent(round(1, { kind: 'task', chainId: 'ch_1', taskId: 't_1' }, 'continue'));
    await waker.onEvent(round(2, { kind: 'orchestration', chainId: 'ch_1', phase: 'pt' }, 'initial'));
    await waker.onEvent(round(3, { kind: 'orchestration', chainId: 'ch_1', phase: 'pt' }, 'continue'));
    expect(wakes).toEqual(['ch_1']);
  });
  it('does not wake V on chain/created (v2: V only acts after spec approval)', async () => {
    const wakes: string[] = [];
    const waker = new EventWaker({ on: () => () => {} } as never, {} as never);
    waker.setWakeImpl(async (chainId: string) => { wakes.push(chainId); });
    await waker.onEvent(ev(1, 'chain/created', 'ch_1'));
    expect(wakes).toEqual([]);
  });
  it('does not wake twice for same chain while in flight', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const wakes: string[] = [];
    const waker = new EventWaker({ on: () => () => {} } as never, {} as never);
    waker.setWakeImpl(async (chainId: string) => { wakes.push(chainId); await gate; });
    const p1 = waker.onEvent(ev(1, 'task/completed', 'ch_1'));
    const p2 = waker.onEvent(ev(2, 'task/completed', 'ch_1'));
    await new Promise((r) => setTimeout(r, 10));
    release();
    await Promise.all([p1, p2]);
    expect(wakes).toEqual(['ch_1']);
  });

  it('coalesces concurrent acceptance outcomes per chain while another chain wakes independently', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const wakes: string[] = [];
    const acceptanceRounds: boolean[] = [];
    const waker = new EventWaker({}, {} as never);
    waker.setWakeImpl(async (chainId, acceptance) => {
      wakes.push(chainId);
      acceptanceRounds.push(acceptance);
      if (wakes.length === 1) await gate;
    });

    const active = waker.onEvent(ev(1, 'task/completed', 'ch_1'));
    const passed = waker.onEvent(ev(2, 'acceptance/passed', 'ch_1'));
    const failed = waker.onEvent(ev(3, 'acceptance/failed', 'ch_1'));
    await waker.onEvent(ev(4, 'task/completed', 'ch_2'));
    expect(wakes).toEqual(['ch_1', 'ch_2']);
    release();
    await Promise.all([active, passed, failed]);
    expect(wakes).toEqual(['ch_1', 'ch_2', 'ch_1']);
    expect(acceptanceRounds).toEqual([false, false, true]);
  });

  it('keeps acceptance pending until its own follow-up round completes', async () => {
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
    let calls = 0;
    const waker = new EventWaker({}, {} as never);
    waker.setWakeImpl(async () => { calls++; await (calls === 1 ? firstGate : secondGate); });
    const first = waker.onEvent(ev(1, 'task/completed', 'ch_1'));
    let accepted = false;
    const acceptance = waker.onEvent(ev(2, 'acceptance/passed', 'ch_1')).then(() => { accepted = true; });
    await Promise.resolve();
    expect(accepted).toBe(false);
    releaseFirst();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(2);
    expect(accepted).toBe(false);
    releaseSecond();
    await Promise.all([first, acceptance]);
    expect(accepted).toBe(true);
  });

  it('reports a follow-up failure to the matching acceptance caller', async () => {
    let release!: () => void;
    const firstGate = new Promise<void>((resolve) => { release = resolve; });
    const failure = new Error('follow-up failed');
    let calls = 0;
    const waker = new EventWaker({}, {} as never);
    waker.setWakeImpl(async () => { if (++calls === 1) await firstGate; else throw failure; });
    const first = waker.onEvent(ev(1, 'task/completed', 'ch_1'));
    const firstResult = expect(first).rejects.toBe(failure);
    const acceptance = waker.onEvent(ev(2, 'acceptance/failed', 'ch_1'));
    const acceptanceResult = expect(acceptance).rejects.toBe(failure);
    release();
    await Promise.all([firstResult, acceptanceResult]);
  });

  it('replays a waiver wake that arrives while the chain wake is in flight', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const wakes: string[] = [];
    const waker = new EventWaker({ on: () => () => {} } as never, {} as never);
    waker.setWakeImpl(async (chainId) => {
      wakes.push(chainId);
      if (wakes.length === 1) await gate;
    });

    const activeWake = waker.onEvent(ev(1, 'task/completed', 'ch_1'));
    await waker.onEvent(ev(2, 'review/waived', 'ch_1'));
    release();
    await activeWake;

    expect(wakes).toEqual(['ch_1', 'ch_1']);
  });
});
