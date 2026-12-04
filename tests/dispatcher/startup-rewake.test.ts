import { describe, expect, it, vi } from 'vitest';
import { startupRewakeExecutingChains } from '../../src/dispatcher/reconcile.js';

describe('startup executing-chain re-wake', () => {
  it('waits for every executing chain wake before completing startup reconciliation', async () => {
    const snap = {
      chains: new Map([
        ['accepted-chain', { status: 'executing' }],
        ['awaiting-chain', { status: 'awaiting-human-acceptance' }],
        ['completed-chain', { status: 'completed' }],
      ]),
    };
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const wake = vi.fn(async (chainId: string) => {
      expect(chainId).toBe('accepted-chain');
      await gate;
    });
    const logs: string[] = [];
    let settled = false;
    const startup = startupRewakeExecutingChains(snap, wake, line => logs.push(line))
      .then(() => { settled = true; });

    await Promise.resolve();
    expect(wake).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    expect(logs).toContain('[startup-rewake] executing chain=accepted-chain');

    release();
    await startup;
    expect(settled).toBe(true);
  });

  it('logs one failed chain wake and continues to the other executing chains', async () => {
    const snap = {
      chains: new Map([
        ['failed-chain', { status: 'executing' }],
        ['healthy-chain', { status: 'executing' }],
      ]),
    };
    const wake = vi.fn(async (chainId: string) => {
      if (chainId === 'failed-chain') throw new Error('wake failed');
    });
    const logs: string[] = [];

    await expect(startupRewakeExecutingChains(snap, wake, line => logs.push(line))).resolves.toBeUndefined();

    expect(wake).toHaveBeenCalledTimes(2);
    expect(logs).toContain('[startup-rewake] executing chain=failed-chain');
    expect(logs).toContain('[startup-rewake] executing chain=healthy-chain');
    expect(logs).toContain('[startup-rewake] failed chain=failed-chain Error: wake failed');
  });
});
