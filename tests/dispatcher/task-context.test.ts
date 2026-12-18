import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { v2FixtureService, type V2FixtureService } from '../helpers/v2-chain-fixture.js';
import { buildContext } from '../../src/dispatcher/task-context.js';
import { createContractExecutionFixture } from '../helpers/contract-execution-fixture.js';

const CONTRACT_STACK_KEYS = new Set([
  'chain-1', 'policy-1', 'plan-1', 'approval-1', 'request-1',
]);

function bindContractIndex(index: ReturnType<typeof createContractExecutionFixture>['index'], chainId: string) {
  if (index.active.has(chainId)) return index;
  const rebindKey = (value: string) => value.startsWith('chain-1:')
    ? `${chainId}:${value.slice('chain-1'.length)}`
    : value;
  const active = index.active.get('chain-1');
  if (active) {
    index.active.delete('chain-1');
    index.active.set(chainId, active);
  }
  for (const key of [...index.budgetLimits.keys()]) {
    if (!key.startsWith('chain-1:')) continue;
    index.budgetLimits.set(rebindKey(key), index.budgetLimits.get(key)!);
    index.budgetLimits.delete(key);
  }
  for (const key of [...index.obligationBindings.keys()]) {
    if (!key.startsWith('chain-1:')) continue;
    index.obligationBindings.set(rebindKey(key), index.obligationBindings.get(key)!);
    index.obligationBindings.delete(key);
  }
  return index;
}

async function contractState(service: V2FixtureService, chainId: string) {
  const state = await service.snapshot();
  state.contracts = bindContractIndex(createContractExecutionFixture().index, chainId);
  return state;
}

let previousDshHome: string | undefined;
let isolatedDshHome: string;

beforeEach(() => {
  previousDshHome = process.env.DSH_HOME;
  isolatedDshHome = mkdtempSync(join(tmpdir(), 'task-context-dsh-home-'));
  process.env.DSH_HOME = isolatedDshHome;
});

afterEach(() => {
  if (previousDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previousDshHome;
  rmSync(isolatedDshHome, { recursive: true, force: true });
});


describe('D delivery field source facts', () => {
  const configProvider = () => ({ mode: 'remote', getEffective: () => ({}) }) as never;

  async function dChainWithTargetBranch(targetBranch: string | null) {
    const dir = mkdtempSync(join(tmpdir(), 'task-context-d-source-'));
    const service = v2FixtureService(new FileEventStore(dir));
    const chain = await service.createChain(
      { title: 'd source', ownerSessionId: 's', workspaceDir: '/repo' }, 'human');
    const card = await service.createSpecCard(chain.id, {
      problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
    }, 'human', targetBranch);
    await service.approveSpecCard(card.id, 'human');
    const d = await service.createTask(
      { chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
    return { dir, service, chain, d };
  }

        it('fails closed for V2 W2 when no active plan has been adopted', async () => {
    const { dir, service, chain } = await dChainWithTargetBranch('main');
    try {
      const w2 = await service.createTask({ chainId: chain.id, title: 'W2', assignee: 'w', mode: 'kb' }, 'v');
      const state = await service.snapshot();
      const contracts = createContractExecutionFixture().index;
      const active = contracts.active.get('chain-1')!;
      contracts.active.delete('chain-1');
      contracts.active.set(chain.id, { ...active, planRef: null });
      contracts.budgetLimits.delete('chain-1:obligation-tests');
      contracts.budgetLimits.set(chain.id + ':obligation-tests', 5);
      for (const [key, binding] of [...contracts.obligationBindings]) {
        if (key.startsWith('chain-1:')) {
          contracts.obligationBindings.delete(key);
          contracts.obligationBindings.set(chain.id + key.slice('chain-1'.length), binding);
        }
      }
      state.contracts = contracts;
      const currentChain = state.chains.get(chain.id)!;
      state.chains.set(chain.id, { ...currentChain, executionContractVersion: 2 });

      expect(() => buildContext(configProvider(), w2, state, false)).toThrow(
        'execution-contract-v2 contract context unavailable: active-plan-adoption-required: W2 requires the exact adopted active plan; refusing legacy prompt fallback',
      );
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('uses dispatch history rather than the post-claim status to choose the V2 scenario', async () => {
    const { dir, service, chain } = await dChainWithTargetBranch('main');
    try {
      const p = await service.createTask({ chainId: chain.id, title: 'P current', assignee: 'p', mode: 'openspec' }, 'v');
      await service.claimTask(p.id, 'system');
      const state = await service.snapshot();
      const contracts = createContractExecutionFixture().index;
      const active = contracts.active.get('chain-1')!;
      contracts.active.delete('chain-1');
      contracts.active.set(chain.id, active);
      state.contracts = contracts;
      state.chains.set(chain.id, { ...state.chains.get(chain.id)!, executionContractVersion: 2 });
      const task = state.tasks.get(p.id)!;
      expect(task.status).toBe('running');
      const provider = configProvider();
      expect(buildContext(provider, task, state, false)).toContain('· 首卡');

      const rework = { ...task, reworkOfTaskId: 'prior-d' };
      state.tasks.set(task.id, rework);
      expect(buildContext(provider, rework, state, false)).toContain('· 返工');
      expect(buildContext(provider, rework, state, true)).toContain('· 续跑');
      const delta = buildContext(provider, rework, state, true, 'delta');
      expect(delta).toContain('## 续跑');
      expect(delta).not.toContain('## 本轮任务');
      expect(delta).toContain('- 当前任务 body（建卡时任务说明；当前状态和合同以系统信息为准）：');

      state.events.push({
        seq: (state.events.at(-1)?.seq ?? 0) + 1,
        chainId: chain.id, taskId: task.id, kind: 'task/blocked',
        payload: { reason: 'resume after a real stop' }, author: 'system', at: Date.now(),
      });
      expect(buildContext(provider, rework, state, false)).toContain('· 续跑');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('fails closed for every V2 D execution when the persisted anchor is absent', async () => {
    const { dir, service, chain, d } = await dChainWithTargetBranch('main');
    try {
      const state = await service.snapshot();
      const contracts = createContractExecutionFixture().index;
      const active = contracts.active.get('chain-1')!;
      contracts.active.delete('chain-1');
      contracts.active.set(chain.id, active);
      state.contracts = contracts;
      state.chains.set(chain.id, { ...state.chains.get(chain.id)!, executionContractVersion: 2 });
      expect(() => buildContext(configProvider(), d, state, false)).toThrow(
        'delivery-anchor-unavailable: refusing V2 D prompt without a persisted worktree anchor',
      );
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('fails closed when a persisted V2 D anchor has an incomplete required field', async () => {
    const { dir, service, chain, d } = await dChainWithTargetBranch('main');
    try {
      const state = await service.snapshot();
      const fixture = createContractExecutionFixture();
      const contracts = fixture.index;
      const active = contracts.active.get('chain-1')!;
      contracts.active.delete('chain-1');
      contracts.active.set(chain.id, active);
      const budget = contracts.budgetLimits.get('chain-1:obligation-tests')!;
      contracts.budgetLimits.delete('chain-1:obligation-tests');
      contracts.budgetLimits.set(chain.id + ':obligation-tests', budget);
      for (const [key, binding] of [...contracts.obligationBindings]) {
        if (key.startsWith('chain-1:')) {
          contracts.obligationBindings.delete(key);
          contracts.obligationBindings.set(chain.id + key.slice('chain-1'.length), binding);
        }
      }
      state.contracts = contracts;
      const currentChain = state.chains.get(chain.id)!;
      state.chains.set(chain.id, { ...currentChain, executionContractVersion: 2 });
      (state.runtime.adoptedChains as Map<string, unknown>).set(chain.id, { deliveryAnchorVersion: 1 });
      state.runtime.deliveryAnchors.set(d.id, {
        repoDir: '/repo', worktreeDir: '', branch: 'feature/test', baseSha: 'base-sha',
        initialStatusSha256: 'status-sha', initialFiles: [],
      } as never);
      expect(() => buildContext(configProvider(), d, state, false)).toThrow(
        'delivery-anchor-unavailable: refusing V2 D prompt without a persisted worktree anchor',
      );
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('delivers each persisted D anchor once across focus and detail sections', async () => {
    const { dir, service, chain, d } = await dChainWithTargetBranch('main');
    try {
      const state = await service.snapshot();
      const contracts = createContractExecutionFixture().index;
      const active = contracts.active.get('chain-1')!;
      contracts.active.delete('chain-1');
      contracts.active.set(chain.id, active);
      const budget = contracts.budgetLimits.get('chain-1:obligation-tests')!;
      contracts.budgetLimits.delete('chain-1:obligation-tests');
      contracts.budgetLimits.set(chain.id + ':obligation-tests', budget);
      for (const [key, binding] of [...contracts.obligationBindings]) {
        if (key.startsWith('chain-1:')) {
          contracts.obligationBindings.delete(key);
          contracts.obligationBindings.set(chain.id + key.slice('chain-1'.length), binding);
        }
      }
      state.contracts = contracts;
      state.chains.set(chain.id, { ...state.chains.get(chain.id)!, executionContractVersion: 2 });
      (state.runtime.adoptedChains as Map<string, unknown>).set(chain.id, { deliveryAnchorVersion: 1 });
      state.runtime.deliveryAnchors.set(d.id, [
        {
          repoDir: '/approved/repo', worktreeDir: '/bound/worktree', branch: 'feature/test', baseSha: 'base-sha',
          initialStatusSha256: 'status-sha', initialFiles: [],
        },
        {
          repoDir: '/approved/additional', worktreeDir: '/bound/additional', branch: 'feature/additional', baseSha: 'add-sha',
          initialStatusSha256: 'status-add', initialFiles: [],
        },
      ] as never);

      const context = buildContext(configProvider(), d, state, false);
      const details = context.split('## D delivery worktree anchor')[1];
      expect(context.match(/repoDir=\/approved\/repo/g)).toHaveLength(1);
      expect(context.match(/worktreeDir=\/bound\/worktree/g)).toHaveLength(1);
      expect(context.match(/branch=feature\/test/g)).toHaveLength(1);
      expect(context.match(/baseSha=base-sha/g)).toHaveLength(1);
      expect(details).toContain('initial status sha256: status-sha');
      expect(details).toContain('initial files: none');
      expect(details).toContain('repoDir=/approved/additional');
      expect(details).toContain('worktreeDir=/bound/additional');
      expect(details).toContain('branch=feature/additional');
      expect(details).toContain('baseSha=add-sha');
      expect(context.split('worktreeDir=/bound/additional')).toHaveLength(2);
      const delta = buildContext(configProvider(), d, state, true, 'retained-delta');
      expect(delta).not.toContain('initial status sha256:');
      expect(delta).not.toContain('/bound/additional');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  });