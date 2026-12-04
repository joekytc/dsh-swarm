import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import type { CapabilitySnapshot } from '../../src/domain/capability.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import type { PlanningChecklist } from '../../src/domain/planning-checklist.js';
import { buildContext } from '../../src/dispatcher/task-context.js';
import { handleOpenspecRoute, OPENSPEC_FIRST_CARD } from '../../src/routes/prefix-router.js';

let previousDshHome: string | undefined;
let isolatedDshHome: string;
let previousFirstCard: typeof OPENSPEC_FIRST_CARD;

beforeEach(() => {
  previousDshHome = process.env.DSH_HOME;
  isolatedDshHome = mkdtempSync(join(tmpdir(), 'legacy-delivery-dsh-home-'));
  process.env.DSH_HOME = isolatedDshHome;
  previousFirstCard = { ...OPENSPEC_FIRST_CARD };
  OPENSPEC_FIRST_CARD.timeoutMs = 20;
  OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
});

afterEach(() => {
  Object.assign(OPENSPEC_FIRST_CARD, previousFirstCard);
  if (previousDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previousDshHome;
  rmSync(isolatedDshHome, { recursive: true, force: true });
});

const capabilities: CapabilitySnapshot = {
  openspec: { layout: true, validator: 'local', state: 'available' },
  skills: { installed: ['llm-wiki-skill'], state: 'available' },
  presets: { registered: ['kanban-v'], state: 'available' },
  mcp: { tapd: true, semble: false, codegraph: false },
  ocr: { available: false, mode: 'degraded', state: 'degraded' },
};

function checklist(): PlanningChecklist {
  return {
    spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
    manifest: { repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] },
    // clarifications 必须非空（既有清单规则：planning-checklist.ts 的
    // "checklist.clarifications must be a non-empty array"）。建卡入口现在统一执行
    // validatePlanningChecklist，空澄清项会在建链前被拒 —— 这里给一条合法的澄清记录。
    clarifications: [{ q: '本轮澄清：需求范围', a: '确认仅实现构建更新检测与提示，不改动其它模块。' }],
    doubts: [],
    sources: [{ type: 'TAPD', url: 'https://tapd.cn/123', note: 'requirement' }], prdCollection: [],
    tddPlan: { version: 1, mode: 'tdd', docsOnly: true },
    capabilities,
  };
}

const configProvider = { mode: 'remote', getEffective: () => ({}) } as never;

async function createProductionLegacyChain(): Promise<{
  service: KanbanService;
  chainId: string;
  cleanup: () => void;
}> {
  const storeDir = mkdtempSync(join(tmpdir(), 'legacy-delivery-store-'));
  const service = new KanbanService(new FileEventStore(storeDir));
  const routed = await handleOpenspecRoute('/openspec: confirm', service, DEFAULT_PREFIX_ROUTES, {
    workspaceDir: '/ws', checklist: checklist(), checklistRef: 'projects/ws/checklists/v1.md',
  }, 'session_main');
  expect(routed.kind).toBe('openspec');
  expect(routed.approved).not.toBe(false);
  expect(routed.chainId).toBeTruthy();
  return {
    service,
    chainId: routed.chainId!,
    cleanup: () => rmSync(storeDir, { recursive: true, force: true }),
  };
}

async function completeP(service: KanbanService, chainId: string, withChecklist: boolean): Promise<void> {
  const p = await service.createTask({ chainId, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
  await service.claimTask(p.id, 'system');
  const artifactsPath = '/ws/repo/openspec/changes/delivery';
  await service.completeTask(p.id, {
    summary: 'plan',
    metadata: {
      artifacts_path: artifactsPath,
      pt_decision: { needed: false },
      ...(withChecklist ? { checklist_contract: {
        checklistContractVersion: 1,
        artifactsPath,
        tasksPath: `${artifactsPath}/tasks.md`,
      } } : {}),
    },
    completedAt: Date.now(),
  }, 'p', { boundTaskId: p.id });
}

function promptCompletionKeys(prompt: string): string[][] {
  return [...prompt.matchAll(/^- complete metadata fields: ([^\n]+)$/gm)]
    .map(match => match[1]!.split(',').map(key => key.trim()));
}

describe('legacy delivery contract prompt and receiver invariants', () => {
  it('advertises checklist_contract as mechanical only on a v1 chain', async () => {
    const fixture = await createProductionLegacyChain();
    try {
      const state = await fixture.service.snapshot();
      const p = await fixture.service.createTask({ chainId: fixture.chainId, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
      const v1Prompt = buildContext(configProvider, p, state, false);
      const v1Keys = promptCompletionKeys(v1Prompt)[0]!;
      expect(v1Keys).toEqual(['artifacts_path', 'pt_decision', 'checklist_contract']);

      state.chains.set(fixture.chainId, { ...state.chains.get(fixture.chainId)!, checklistContractVersion: null });
      const nullPrompt = buildContext(configProvider, p, state, false);
      const nullKeys = promptCompletionKeys(nullPrompt)[0]!;
      expect(nullKeys).toEqual(['artifacts_path', 'pt_decision']);
      expect(nullPrompt).toContain('本链非 checklist-v1，不要求 checklist_contract');
    } finally {
      fixture.cleanup();
    }
  });

  it('uses the production /openspec entry to establish checklist-contract v1', async () => {
    const fixture = await createProductionLegacyChain();
    try {
      const state = await fixture.service.snapshot();
      expect(state.chains.get(fixture.chainId)?.checklistContractVersion).toBe(1);

      const p = await fixture.service.createTask({ chainId: fixture.chainId, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
      const prompt = buildContext(configProvider, p, state, false);
      expect(prompt).toMatch(/legacy 接收端机械校验[^\n]*checklist_contract/);
      await fixture.service.claimTask(p.id, 'system');
      await expect(fixture.service.completeTask(p.id, {
        summary: 'missing checklist contract',
        metadata: {
          artifacts_path: '/ws/repo/openspec/changes/delivery',
          pt_decision: { needed: false },
        },
        completedAt: Date.now(),
      }, 'p', { boundTaskId: p.id })).rejects.toThrow('checklist_contract required');
    } finally {
      fixture.cleanup();
    }
  });

  it('keeps checklist_contract out of mechanical requirements for a legacy-null chain', async () => {
    const storeDir = mkdtempSync(join(tmpdir(), 'legacy-null-store-'));
    try {
      const service = new KanbanService(new FileEventStore(storeDir));
      const chain = await service.createChain({ title: 'legacy-null', ownerSessionId: 's', workspaceDir: '/ws' }, 'human');
      const p = await service.createTask({ chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
      const prompt = buildContext(configProvider, p, await service.snapshot(), false);
      expect(chain.checklistContractVersion).toBeNull();
      expect(prompt).not.toMatch(/legacy 接收端机械校验[^\n]*checklist_contract/);
      expect(prompt).toContain('本链非 checklist-v1，不要求 checklist_contract');
      await completeP(service, chain.id, false);
    } finally {
      rmSync(storeDir, { recursive: true, force: true });
    }
  });

  it('completes with receiver-required D fields and keeps downstream evidence advisory', async () => {
    const fixture = await createProductionLegacyChain();
    try {
      await completeP(fixture.service, fixture.chainId, true);
      const state = await fixture.service.snapshot();
      const d = await fixture.service.createTask({
        chainId: fixture.chainId, title: 'D', assignee: 'd', mode: 'execute',
        body: 'TARGET_REPO=/ws/repo\nTARGET_BRANCH=main',
      }, 'v');
      const prompt = buildContext(configProvider, d, state, true);
      const resumeRequirements = [...prompt.matchAll(/complete metadata: ([^\n]+)/g)]
        .map(match => match[1]!.split(',').map(key => key.trim()));
      const receiverKeys = promptCompletionKeys(prompt)[0]!;
      expect(receiverKeys).toEqual(['changed_files', 'commit_hash|push', 'tdd', 'worktree_dir']);
      // 三层语义必须分开（独立复审 2026-10-29 判定的第二套权威）：
      //   complete metadata fields    = 接收端机械强制（缺则拒收）
      //   complete metadata downstream fields = 下游消费但不强制
      //   complete metadata:          = 完成这次交付实际要交的（两者之和）
      // 「完成要交的」必须含下游项，否则模型不交 branch，DT 与合入核验就缺事实。
      const downstreamKeys = [...prompt.matchAll(/^- complete metadata downstream fields: ([^\n]+)$/gm)]
        .map(match => match[1]!.split(',').map(key => key.trim()))[0]!;
      expect(downstreamKeys).toEqual(['branch', 'verification', 'pre_existing_failures']);
      expect(receiverKeys).not.toContain('branch');
      // 两条完成建议行（Next step 与 checklist 完成要求）都必须给出
      // 「接收端必交 + 下游建议」的全集，模型据此知道要交什么。
      expect(resumeRequirements).toHaveLength(2);
      for (const keys of resumeRequirements) {
        expect(keys).toEqual([...receiverKeys, ...downstreamKeys]);
      }
      expect(prompt).toContain('legacy 下游消费但不强制');
      expect(prompt).toContain('legacy complete 不因缺失而拒绝');
      expect(prompt).toMatch(/legacy 下游消费但不强制[^\n]*metadata\.branch/);
      expect(prompt).toMatch(/legacy 下游消费但不强制[^\n]*verification/);
      expect(prompt).toMatch(/legacy 下游消费但不强制[^\n]*pre_existing_failures/);

      await fixture.service.claimTask(d.id, 'system');
      await fixture.service.completeTask(d.id, {
        summary: 'implemented',
        metadata: {
          changed_files: ['src/feature.ts'],
          commit_hash: 'abcdef0123456789',
          branch: 'feature/delivery',
          worktree_dir: '/ws/repo/.worktrees/delivery',
          verification: { focused_tests: 'exit 0; 1 passed' },
          pre_existing_failures: [{ file: 'tests/unrelated.test.ts', reason: 'baseline' }],
          tdd: { test_files: ['tests/feature.test.ts'], test_first: true },
        },
        completedAt: Date.now(),
      }, 'd', { boundTaskId: d.id });

      const completed = await fixture.service.snapshot();
      const syntheticDt = {
        ...d, id: 'dt-invariant', title: 'DT', assignee: 'dt' as const, mode: 'review-impl' as const,
        status: 'running' as const, parents: [d.id], body: '', running: true,
      };
      const dtPrompt = buildContext(configProvider, syntheticDt as never, completed, false);
      expect(dtPrompt).toContain('"branch":"feature/delivery"');
      expect(dtPrompt).toContain('"verification":{"focused_tests":"exit 0; 1 passed"}');
      expect(dtPrompt).toContain('tests/unrelated.test.ts');

      const mergeRequest = await fixture.service.requestChainMerge(fixture.chainId);
      expect(mergeRequest.kind).toBe('chain/merge-requested');
      expect((await fixture.service.snapshot()).chains.get(fixture.chainId)?.status).toBe('awaiting-merge-confirm');
    } finally {
      fixture.cleanup();
    }
  });
});
