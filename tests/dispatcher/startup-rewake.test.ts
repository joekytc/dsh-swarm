import { describe, expect, it, vi } from 'vitest';
import { startupRewakeExecutingChains } from '../../src/dispatcher/reconcile.js';

function boardSnap(chains: Array<[string, Record<string, unknown>]>, withRuntime = false) {
  return {
    chains: new Map(chains),
    tasks: new Map(),
    events: chains.map(([chainId, chain]) => ({
      seq: 1,
      chainId,
      taskId: null,
      kind: 'chain/created',
      payload: {
        ...chain,
        ...(chain.executionContractVersion === 2
          ? { v2Acceptance: { requestId: 'acceptance-' + chainId } }
          : {}),
      },
      author: 'system',
      at: 1,
    })),
    ...(withRuntime ? { runtime: {} } : {}),
  };
}

describe('startup executing-chain re-wake', () => {
  it('waits for every executing chain wake before completing startup reconciliation', async () => {
    const snap = boardSnap([
      ['accepted-chain', { id: 'accepted-chain', status: 'executing', executionContractVersion: 2, checklistContractVersion: 1 }],
      ['awaiting-chain', { id: 'awaiting-chain', status: 'awaiting-human-acceptance' }],
      ['completed-chain', { id: 'completed-chain', status: 'completed' }],
    ]);
    const wake = vi.fn(async (chainId: string) => {
      expect(chainId).toBe('accepted-chain');
    });
    const logs: string[] = [];
    let settled = false;
    const startup = startupRewakeExecutingChains(snap, wake, line => logs.push(line))
      .then(() => { settled = true; });

    await Promise.resolve();
    expect(wake).toHaveBeenCalledTimes(0);
    expect(logs).toContain('[startup-rewake] refused chain=accepted-chain reason=legacy-execution-disabled');

    await startup;
    expect(settled).toBe(true);
  });

  it('logs one failed chain wake and continues to the other executing chains', async () => {
    const snap = boardSnap([
      ['failed-chain', { id: 'failed-chain', status: 'executing', executionContractVersion: 2, checklistContractVersion: 1 }],
      ['healthy-chain', { id: 'healthy-chain', status: 'executing', executionContractVersion: 2, checklistContractVersion: 1 }],
    ]);
    const wake = vi.fn(async (chainId: string) => {
      if (chainId === 'failed-chain') throw new Error('wake failed');
    });
    const logs: string[] = [];

    await expect(startupRewakeExecutingChains(snap, wake, line => logs.push(line))).resolves.toBeUndefined();

    expect(wake).toHaveBeenCalledTimes(0);
    expect(logs).toContain('[startup-rewake] refused chain=failed-chain reason=legacy-execution-disabled');
    expect(logs).toContain('[startup-rewake] refused chain=healthy-chain reason=legacy-execution-disabled');
  });

  it('does not wake abnormal legacy executing chains', async () => {
    const snap = boardSnap([
      ['legacy-executing', { id: 'legacy-executing', status: 'executing' }],
    ]);
    const wake = vi.fn(async () => {});
    const logs: string[] = [];
    await startupRewakeExecutingChains(snap as never, wake, line => logs.push(line));
    expect(wake).not.toHaveBeenCalled();
    expect(logs).toContain('[startup-rewake] refused chain=legacy-executing reason=legacy-execution-disabled');
  });
});
