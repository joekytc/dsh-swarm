import { expect, it, vi } from 'vitest';
import { buildContractTools } from '../../src/tools/contract-tools.js';
import { contractFixture } from '../helpers/contract-fixtures.js';

it.each(['d', 'dt'] as const)('keeps %s execution failures structured and success unchanged', async actor => {
  const f = contractFixture();
  try {
    const { index, chainId, plan, policy, item } = f;
    index.plans.set(plan.ref.id + ':1', plan);
    index.policies.set(policy.ref.id + ':1', policy);
    const task = { id: 'bound', chainId };
    const state = { tasks: new Map([[task.id, task]]), chains: new Map([[chainId, { executionContractVersion: 2 }]]), contracts: index };
    const failure = { ok: false, kind: 'technical-fault', code: 'host-execution-uncertain', paths: ['run'], evidenceRefs: ['r'], nextAction: 'Host result lost' };
    const success = { ok: true, value: f.run };
    const run = vi.fn().mockResolvedValueOnce(failure).mockResolvedValueOnce(success);
    const name = actor === 'dt' ? 'kanban_dt_recheck' : 'kanban_capture_tdd_red';
    const tool = buildContractTools({ kanban: { snapshotSync: () => state } as never,
      getCaller: () => ({ actor, boundTaskId: task.id }), executionFor: () => ({ run }) as never,
    }).find(t => (t as { name?: string }).name === name) as unknown as { execute(args: unknown, exec: unknown): Promise<unknown> };
    const detail = actor === 'dt' ? { doubt: 'verify' } : { failureExplanation: 'red' };
    const args = { itemId: item.id, selectedFiles: item.selection.values, ...detail };
    const exec = { agent: { session: { header: { id: 'kbn-bound' } } } };
    expect(await tool.execute({ ...args, itemId: 'missing' }, exec)).toMatchObject({
      ok: false, code: 'verification-item-not-executable', nextAction: expect.stringMatching(/kanban_get_execution_contract.*Retry only.*Stop/),
    });
    expect(run).not.toHaveBeenCalled();
    expect(await tool.execute(args, exec)).toEqual({ ...failure,
      nextAction: expect.stringMatching(/Host result lost.*reconcile.*Retry only.*Stop/i),
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(await tool.execute(args, exec)).toEqual({ ...success, ...detail });
  } finally { await f.dispose(); }
});
