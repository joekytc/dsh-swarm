import { tddPlanSha256 } from '../../src/domain/tdd-plan.js';
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { recentRejections } from '../../src/domain/role-contract.js';
import type { KanbanEvent } from '../../src/domain/types.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import {
  approvedPolicyAdmission, createDownstreamFixtureTask, seedControlledV2Chain, seedV2TaskStateForDownstreamTest,
} from '../helpers/v2-admission-fixture.js';

let fixtureChainSequence = 0;

async function createTestChain(
  service: KanbanService,
  input: Parameters<KanbanService['createChain']>[0],
  _actor: Parameters<KanbanService['createChain']>[1] = 'human',
) {
  const store = (service as unknown as { store: FileEventStore }).store;
  return seedControlledV2Chain(store, {
    id: `ch_test_${++fixtureChainSequence}`,
    title: input.title,
    ownerSessionId: input.ownerSessionId,
    workspaceDir: input.workspaceDir,
    checklistContractVersion: input.checklistContractVersion,
  });
}

async function createTestTask(
  service: KanbanService,
  input: Parameters<KanbanService['createTask']>[0],
  actor: Parameters<KanbanService['createTask']>[1],
) {
  return createDownstreamFixtureTask(service, input, actor === 'human' ? 'human' : 'v');
}

async function fresh(kbUrlBase?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-svc-'));
  const svc = new KanbanService(new FileEventStore(dir), () => kbUrlBase);
  return { svc, dir };
}

async function createV1DtReview(svc: KanbanService, tddPlan?: Record<string, unknown>) {
  const chain = await createTestChain(svc, { title: 'v1 review refs', ownerSessionId: 's', workspaceDir: '/repo', checklistContractVersion: 1 }, 'human');
  if (tddPlan) {
    await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human', null, tddPlan as never);
  }
  const p = await createTestTask(svc, { chainId: chain.id, title: 'plan', assignee: 'p', mode: 'openspec' }, 'v');
  const contract = {
    checklistContractVersion: 1 as const,
    artifactsPath: '/repo/openspec/changes/a',
    tasksPath: '/repo/openspec/changes/a/tasks.md',
  };
  await svc.claimTask(p.id, 'system');
  await svc.completeTask(p.id, {
    summary: 'plan',
    metadata: { artifacts_path: contract.artifactsPath, pt_decision: { needed: false }, checklist_contract: contract },
    completedAt: Date.now(),
  }, 'p', { boundTaskId: p.id });
  const d = await createTestTask(svc, { chainId: chain.id, title: 'implementation', assignee: 'd', mode: 'execute', parents: [p.id] }, 'v');
  await svc.claimTask(d.id, 'system');
  await svc.completeTask(d.id, {
    summary: 'implementation',
    metadata: { worktree_dir: '/repo/.worktrees/feature', changed_files: ['src/model.ts'], commit_hash: 'abcd1234', tdd: { test_files: ['src/model.test.ts'], test_first: true } },
    completedAt: Date.now(),
  }, 'd', { boundTaskId: d.id });
  const review = await createTestTask(svc, { chainId: chain.id, title: 'implementation review', assignee: 'dt', mode: 'review-impl', parents: [d.id] }, 'v');
  await svc.claimTask(review.id, 'system');
  return { chain, d, review };
}

function dtFailHandoff(issue: Record<string, unknown>) {
  return {
    summary: 'DT review',
    metadata: { review_evidence: {
      verdict: 'fail', issues: [issue],
      test: { exit: 1, runner: 'vitest' }, build: { exit: 1 }, lint: { exit: 1 },
      diff: { files: ['src/model.ts'] }, git: { branch: 'feat/review-refs' },
      openCodeReview: { conclusion: 'fail' }, tdd: { test_files: ['src/model.test.ts'], test_first: false },
    } },
    completedAt: Date.now(),
  };
}

describe('KanbanService', () => {

  it('rejects complete on a blocked task before running completion hooks and gives recovery steps', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'blocked completion', ownerSessionId: 's' }, 'human');
      const task = await createTestTask(svc, { chainId: chain.id, title: 'D execute', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(task.id, 'system');
      await svc.blockTask(task.id, 'checklist execution dir unresolved', 'system');
      const eventCount = (await svc.snapshot()).events.length;

      await expect(svc.completeTask(task.id, {
        summary: 'implementation',
        metadata: { changed_files: ['src/model.ts'], commit_hash: 'abcd1234', tdd: { test_files: ['src/model.test.ts'], test_first: true } },
        completedAt: Date.now(),
      }, 'd', { boundTaskId: task.id })).rejects.toThrow(/illegal transition.*kanban_comment.*任务级人工恢复.*claim/i);
      expect((await svc.snapshot()).events).toHaveLength(eventCount);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('unblockTask requires and persists a human reason', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'unblock reason', ownerSessionId: 's' }, 'human');
      const task = await createTestTask(svc, { chainId: chain.id, title: 'blocked', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(task.id, 'system');
      await svc.blockTask(task.id, 'waiting for dependency', 'human');

      await expect(svc.unblockTask(task.id, '   ', 'human')).rejects.toThrow(/reason required/);
      expect((await svc.snapshot()).tasks.get(task.id)?.status).toBe('blocked');

      await svc.unblockTask(task.id, 'Dependency is available', 'human');
      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)?.status).toBe('ready');
      expect(state.events.at(-1)).toMatchObject({ kind: 'task/unblocked', author: 'human', payload: { reason: 'Dependency is available' } });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('unblockTask cannot move a running task even when the human provides a reason', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'running unblock', ownerSessionId: 's' }, 'human');
      const task = await createTestTask(svc, { chainId: chain.id, title: 'running', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(task.id, 'system');

      await expect(svc.unblockTask(task.id, 'human approved resume', 'human')).rejects.toThrow(/only a blocked task/);
      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)?.status).toBe('running');
      expect(state.events.some((event) => event.taskId === task.id && event.kind === 'task/unblocked')).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('persists checklist contract version on new chains', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'v1', ownerSessionId: 's', checklistContractVersion: 1 }, 'human');
      expect(chain.checklistContractVersion).toBe(1);
      expect((await svc.snapshot()).chains.get(chain.id)?.checklistContractVersion).toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });


















  it('M2(Q5): createChain persists workspaceDir and survives replay projection', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'c', ownerSessionId: 's', workspaceDir: '/Users/jc/Documents/dsh-dashboard' }, 'human');
      let state = await svc.snapshot();
      expect(state.chains.get(chain.id)!.workspaceDir).toBe('/Users/jc/Documents/dsh-dashboard');
      // 重放：旧事件无 workspaceDir → 归一化为 null，新事件保留
      const svc2 = new KanbanService(new FileEventStore(dir));
      state = await svc2.snapshot();
      expect(state.chains.get(chain.id)!.workspaceDir).toBe('/Users/jc/Documents/dsh-dashboard');
      const chainNoWs = await createTestChain(svc, { title: 'c2', ownerSessionId: 's' }, 'human');
      expect((await svc.snapshot()).chains.get(chainNoWs.id)!.workspaceDir).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });



  it('rejects complete without summary', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'c', ownerSessionId: 's_1' }, 'human');
      const t = await createTestTask(svc, { chainId: chain.id, title: 'w', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(t.id, 'system');
      await expect(svc.completeTask(t.id, { summary: '', metadata: {}, completedAt: 0 }, 'w', { boundTaskId: t.id })).rejects.toThrow(/summary/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });





  it('keeps the committed transition when one listener throws', async () => {
    const { svc, dir } = await fresh();
    try {
      svc.subscribe(() => { throw new Error('listener failed'); });
      const chain = await createTestChain(svc, { title: 'safe', ownerSessionId: 's' }, 'human');
      expect((await svc.snapshot()).chains.has(chain.id)).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });












  it('createTask sets deterministic sessionId and default rework fields', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'c', ownerSessionId: 's' }, 'human');
      const t = await createTestTask(svc, { chainId: chain.id, title: 'w1', assignee: 'w', mode: 'file' }, 'v');
      expect(t.sessionId).toBe('kbn-' + t.id);
      expect(t.reworkOfTaskId).toBeNull(); expect(t.resumeSessionId).toBeNull();
      expect(t.reviewAttempt).toBe(0); expect(t.reviewStatus).toBe('not-required');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });







  it('delivery contract gate: non-human W(kb) complete without kb_url+page_path stays running for correction', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'c', ownerSessionId: 's' }, 'human');
      const w2 = await createTestTask(svc, { chainId: chain.id, title: 'w2', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(w2.id, 'system');
      // 缺 page_path 是可修正输入：当前卡保持 running，拒绝事件保留具体字段供同一角色重提。
      await expect(svc.completeTask(w2.id, { summary: 'sync', metadata: { kb_url: 'http://x' }, completedAt: Date.now() }, 'w', { boundTaskId: w2.id }))
        .rejects.toThrow(/delivery required/);
      const state = await svc.snapshot();
      expect(state.tasks.get(w2.id)!.status).toBe('running');
      expect(state.events.some((e) => e.taskId === w2.id && e.kind === 'task/blocked')).toBe(false);
      expect(state.events.at(-1)).toMatchObject({ kind: 'task/completion-rejected', payload: { fields: ['page_path'] } });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });



  it('repeated correctable rejections never auto-block or auto-rebuild the task', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'unlimited correction', ownerSessionId: 's' }, 'human');
      const task = await createTestTask(svc, { chainId: chain.id, title: 'publish plan', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(task.id, 'system');

      for (let attempt = 0; attempt < 5; attempt += 1) {
        await expect(svc.completeTask(task.id, {
          summary: 'plan published', metadata: { kb_url: 'https://kb.example/page' }, completedAt: Date.now(),
        }, 'w', { boundTaskId: task.id })).rejects.toThrow(/delivery required:.*page_path/);
      }

      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)?.status).toBe('running');
      expect([...state.tasks.values()].filter(value => value.replacementOfTaskId === task.id)).toHaveLength(0);
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/completion-rejected')).toHaveLength(5);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('blocked diagnostics classify the human-facing reason and keep every block event', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'blocked diagnosis', ownerSessionId: 's' }, 'human');
      const task = await createTestTask(svc, { chainId: chain.id, title: 'blocked task', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(task.id, 'system');
      await svc.blockTask(task.id, 'model-unavailable: provider credential needs attention', 'system');

      const state = await svc.snapshot();
      const block = state.events.find(event => event.taskId === task.id && event.kind === 'task/blocked')!;
      expect(state.tasks.get(task.id)?.status).toBe('blocked');
      expect(block.payload).toMatchObject({
        reason: 'model-unavailable: provider credential needs attention',
        category: 'environment', owner: 'human-env',
        diagnosis: { failedChecks: ['model-unavailable: provider credential needs attention'], attempts: 0 },
      });
      expect(block.payload['diagnosis']).toMatchObject({ firstSeenSeq: block.seq });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('manual blocked cycles stay human-controlled past three blocks and record the selected disposition', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'manual blocked cycles', ownerSessionId: 's' }, 'human');
      const task = await createTestTask(svc, { chainId: chain.id, title: 'blocked task', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(task.id, 'system');

      for (let cycle = 1; cycle <= 4; cycle += 1) {
        await svc.blockTask(task.id, `human review ${cycle}`, 'human');
        const ready = await svc.unblockTask(task.id, { disposition: 'continue', reason: `continue after review ${cycle}` }, 'human');
        expect(ready.status).toBe('ready');
        await svc.claimTask(task.id, 'system');
      }

      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)?.status).toBe('running');
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/blocked')).toHaveLength(4);
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/unblocked')).toHaveLength(4);
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/unblocked')[3]?.payload)
        .toMatchObject({ disposition: 'continue', reason: 'continue after review 4' });
      expect([...state.tasks.values()].filter(value => value.replacementOfTaskId === task.id)).toHaveLength(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });



  it('rejects abandon-and-rebuild unless the source is currently blocked', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'replacement state', ownerSessionId: 's' }, 'human');
      const task = await createTestTask(svc, { chainId: chain.id, title: 'blocked once', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(task.id, 'system');
      await svc.blockTask(task.id, 'environment unavailable', 'system');
      await svc.unblockTask(task.id, { disposition: 'external-fixed', reason: 'fixed' }, 'human');
      await expect(svc.replaceBlockedTask(task.id, 'must not archive a ready task', 'human'))
        .rejects.toThrow(/only a blocked task/);
      expect((await svc.snapshot()).tasks.get(task.id)?.status).toBe('ready');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('does not allow the generic archive action to bypass blocked disposition', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'archive guard', ownerSessionId: 's' }, 'human');
      const task = await createTestTask(svc, { chainId: chain.id, title: 'blocked', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(task.id, 'system');
      await svc.blockTask(task.id, 'needs decision', 'system');
      await expect(svc.archiveTask(task.id, 'human')).rejects.toThrow(/disposition/);
      expect((await svc.snapshot()).tasks.get(task.id)?.status).toBe('blocked');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });



  it('delivery contract gate: human force-complete W(kb) without page_path → rejected (no done-but-missing)', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'c', ownerSessionId: 's' }, 'human');
      const w2 = await createTestTask(svc, { chainId: chain.id, title: 'w2', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(w2.id, 'system');
      // human 强制收尾缺 page_path → 同样拒收且不产生 done-but-missing；可补齐后重提。
      await expect(svc.completeTask(w2.id, { summary: 'sync', metadata: { kb_url: 'http://x' }, completedAt: Date.now() }, 'human', { boundTaskId: w2.id }))
        .rejects.toThrow(/delivery required/);
      const state = await svc.snapshot();
      expect(state.tasks.get(w2.id)!.status).toBe('running');
      expect(state.events.some((e) => e.taskId === w2.id && e.kind === 'task/completed')).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });



  it('kbUrlBase getter 热生效：改 getter 返回新 base 后，w:kb 完成校验用新 host 前缀', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kbs-'));
    try {
      let base = 'http://old';
      const svc = new KanbanService(new FileEventStore(dir), () => base);
      const chain = await createTestChain(svc, { title: 'c', ownerSessionId: 's' }, 'human');
      const w = await createTestTask(svc, { chainId: chain.id, title: 'w2', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(w.id, 'system');
      base = 'http://new';
      await expect(
        svc.completeTask(w.id, { summary: 's', metadata: { kb_url: 'http://old/page', page_path: '/kb/x' }, completedAt: Date.now() }, 'w', { boundTaskId: w.id }),
      ).rejects.toThrow(/host 前缀必须为 http:\/\/new/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('P(openspec) complete 缺 pt_decision → 拒收并保留 running（hard gate）', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'c', ownerSessionId: 's' }, 'human');
      const p = await createTestTask(svc, { chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(p.id, 'system');
      // 缺 pt_decision → 拒收并保留 P 卡身份，补齐后可重提。
      await expect(svc.completeTask(p.id, { summary: 'plan', metadata: { artifacts_path: '/ws/p.md' }, completedAt: 0 }, 'p', { boundTaskId: p.id }))
        .rejects.toThrow(/pt_decision/i);
      const state = await svc.snapshot();
      expect(state.tasks.get(p.id)!.status).toBe('running');
      expect(state.events.some((e) => e.taskId === p.id && e.kind === 'task/completed')).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });





  it('P1: 仅 human 可改名（链标题 + 任务标题），V 改名被拒', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: '【需求】旧', ownerSessionId: 's_1' }, 'human');
      const t = await createTestTask(svc, { chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
      const c1 = await svc.updateChainTitle(chain.id, '【需求】新', 'human');
      expect(c1.title).toBe('【需求】新');
      const t1 = await svc.renameTask(t.id, 'p-新', 'human');
      expect(t1.title).toBe('p-新');
      await expect(svc.renameTask(t.id, 'p-v', 'v')).rejects.toThrow(/permission/);
      await expect(svc.updateChainTitle(chain.id, '【需求】v', 'v')).rejects.toThrow(/permission/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });



  it('deleteChain purges chain events (human only) and survives reopen', async () => {
    const { svc, dir } = await fresh();
    try {
      const keep = await createTestChain(svc, { title: 'keep', ownerSessionId: 's_1' }, 'human');
      const gone = await createTestChain(svc, { title: 'gone', ownerSessionId: 's_1' }, 'human');
      const t = await createTestTask(svc, { chainId: gone.id, title: 'w1', assignee: 'w', mode: 'file' }, 'v');
      await svc.claimTask(t.id, 'system');
      await expect(svc.deleteChain(gone.id, 'v')).rejects.toThrow(/permission/);
      await svc.deleteChain(gone.id, 'human');
      let state = await svc.snapshot();
      expect(state.chains.has(gone.id)).toBe(false);
      expect(state.tasks.has(t.id)).toBe(false);
      expect(state.chains.get(keep.id)!.title).toBe('keep');
      // 重启重投影：purge 已落盘，空标题链不再复活
      const svc2 = new KanbanService(new FileEventStore(dir));
      state = await svc2.snapshot();
      expect(state.chains.has(gone.id)).toBe(false);
      expect(state.tasks.has(t.id)).toBe(false);
      await expect(svc2.deleteChain(gone.id, 'human')).rejects.toThrow(/unknown chain/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });


});

describe('blockChain (防线A)', () => {
  it('executing 链 → 发 chain/blocked 事件，status 变 blocked', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'blkchain-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await createTestChain(svc, { title: 'c', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      await svc.blockChain(chain.id, 'stall-watchdog: no progress');
      const st = await svc.snapshot();
      expect(st.chains.get(chain.id)!.status).toBe('blocked');
      const ev = st.events.find((e) => e.kind === 'chain/blocked');
      expect(ev!.payload['reason']).toContain('stall-watchdog');
      expect(ev!.author).toBe('system');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

});

describe('noteImDeliveryFailed (IM 投递失败留痕)', () => {

  it('未知链抛错', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imfail2-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      await expect(svc.noteImDeliveryFailed('ch_none', 'x', 'system')).rejects.toThrow(/unknown chain/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('SpecCard targetBranch（diff 基准真源）', () => {
  const SECTIONS = { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' };
  it('创建带 target_branch → 落库真源字段；specCardBranchOf 同步可读', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'c', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, SECTIONS, 'human', 'release/1.0');
      expect(card.targetBranch).toBe('release/1.0');
      const state = await svc.snapshot();
      expect(state.specCards.get(card.id)!.targetBranch).toBe('release/1.0');
      // 同步读取（gate hook 路径）：链 → 规格卡 → targetBranch
      expect(svc.specCardBranchOf(chain.id)).toBe('release/1.0');
      expect(svc.specCardBranchOf('ch_none')).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('创建不带 target_branch（缺省/空串）→ 落 null（存量兼容）', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'c', ownerSessionId: 's' }, 'human');
      const legacy = await svc.createSpecCard(chain.id, SECTIONS, 'human');
      expect(legacy.targetBranch).toBeNull();
      expect(svc.specCardBranchOf(chain.id)).toBeNull();
      const empty = await svc.createSpecCard(chain.id, SECTIONS, 'human', '  ');
      expect(empty.targetBranch).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('非法 targetBranch（旗标注入/非白名单字符）→ 拒绝建卡', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'c', ownerSessionId: 's' }, 'human');
      await expect(svc.createSpecCard(chain.id, SECTIONS, 'human', '--upload-pack=/x')).rejects.toThrow(/invalid targetBranch/);
      await expect(svc.createSpecCard(chain.id, SECTIONS, 'human', 'main; rm -rf /')).rejects.toThrow(/invalid targetBranch/);
      await expect(svc.createSpecCard(chain.id, SECTIONS, 'human', 42 as unknown as string)).rejects.toThrow(/must be a string/);
      // 拒绝后链上无规格卡事件残留
      expect((await svc.snapshot()).events.filter((e) => e.kind === 'spec-card/created')).toHaveLength(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});


describe('SpecCard tddPlan（TDD 计划合同）', () => {
  const SECTIONS = { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' };
  const plan = {
    version: 1 as const, mode: 'tdd' as const,
    existingRunner: {
      runner: 'vitest', command: ['npx', 'vitest', 'run', '{testFile}'],
      source: 'package.json#devDependencies.vitest', testPattern: ['tests/**/*.spec.ts'],
      evidence: ['package.json#scripts.test'],
    },
  };
  const unavailable = {
    version: 1 as const, mode: 'unavailable' as const,
    unavailable: { reason: '目标仓库无 Node 环境', evidence: ['node --version 失败'] },
  };

  it('创建时带计划 → 落库并回放保留（含基线）', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'c', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, SECTIONS, 'human', null, plan, { ref: 'main', sha: 'abc123' });
      expect(card.tddPlan).toEqual(plan);
      expect(card.baselineSha).toBe('abc123');
      const state = await svc.snapshot();
      expect(state.specCards.get(card.id)!.tddPlan).toEqual(plan);
      expect(state.specCards.get(card.id)!.baselineRef).toBe('main');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('human 可修订已批准卡的 TDD 计划：保留卡片身份并追加 before/after 审计事件', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'c', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, SECTIONS, 'human', null, plan, { ref: 'main', sha: 'abc123' });
      await svc.approveSpecCard(card.id, 'human');
      const nextPlan = {
        ...plan,
        existingRunner: {
          ...plan.existingRunner,
          command: ['pnpm', 'vitest', 'run', 'tests/a.test.js'],
          source: 'package.json#vitest',
        },
      };

      const approval = { source: 'userQuestions' as const, chainId: chain.id, specCardId: card.id, revision: 0, planSha256: tddPlanSha256(nextPlan) };
      await expect(svc.amendSpecCardTddPlan(card.id, 0, nextPlan, 'reason', 'human', undefined as never)).rejects.toThrow(/approval/);
      for (const bad of [{ source: 'model' }, { chainId: 'wrong' }, { specCardId: 'wrong' }, { revision: 1 }, { planSha256: 'wrong' }]) {
        await expect(svc.amendSpecCardTddPlan(card.id, 0, nextPlan, 'reason', 'human', { approval: { ...approval, ...bad } as typeof approval })).rejects.toThrow(/approval/);
      }
      const updated = await svc.amendSpecCardTddPlan(card.id, 0, nextPlan, '确认命令与来源已实测', 'human', { approval });

      expect(updated).toMatchObject({
        status: 'approved',
        approvedBy: 'human',
        approvedAt: expect.any(Number),
        baselineSha: 'abc123',
        tddPlanRevision: 1,
        tddPlan: nextPlan,
      });
      expect(updated.sections).toEqual(SECTIONS);
      const amended = (await svc.snapshot()).events.at(-1)!;
      expect(amended).toMatchObject({
        kind: 'spec-card/tdd-plan-amended', author: 'human', chainId: chain.id,
        payload: {
          id: card.id, previousRevision: 0, revision: 1,
          tddPlan: nextPlan, reason: '确认命令与来源已实测',
        },
      });
      expect(amended.payload['previousPlanSha256']).toMatch(/^[a-f0-9]{64}$/);
      expect(amended.payload['tddPlanSha256']).toMatch(/^[a-f0-9]{64}$/);
      expect(amended.payload['previousPlanSha256']).not.toBe(amended.payload['tddPlanSha256']);

      const replayed = await new KanbanService(new FileEventStore(dir)).snapshot();
      expect(replayed.specCards.get(card.id)).toMatchObject({ status: 'approved', tddPlanRevision: 1, tddPlan: nextPlan });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.each(['blocked-chain', 'chain-context', 'revision'])('checks amendment preconditions inside the serialized mutation: %s', async (scenario) => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'c', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, SECTIONS, 'human', null, plan);
      await svc.approveSpecCard(card.id, 'human');
      const task = await createTestTask(svc, { chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(task.id, 'system');
      await svc.blockTask(task.id, 'tdd-plan-review-required: correct runner', 'system');
      const approved = await svc.snapshot();
      const expectedContext = { card: approved.specCards.get(card.id)!, chain: approved.chains.get(chain.id)! };
      const nextPlan = { version: 1 as const, mode: 'tdd' as const, docsOnly: true };
      const approval = { source: 'userQuestions' as const, chainId: chain.id, specCardId: card.id, revision: 0, planSha256: tddPlanSha256(nextPlan) };
      const queued = scenario === 'blocked-chain' ? svc.blockChain(chain.id, 'watchdog expired')
        : scenario === 'chain-context' ? svc.updateChainTitle(chain.id, 'changed requirement', 'human')
        : svc.amendSpecCardTddPlan(card.id, 0, nextPlan, 'first amendment', 'human', { approval });
      await Promise.resolve();
      const attempted = svc.amendSpecCardTddPlan(card.id, 0, nextPlan, 'stale approval', 'human', { approval, resumeTaskId: task.id, expectedContext });
      const [first, second] = await Promise.allSettled([queued, attempted]);
      expect(first.status).toBe('fulfilled');
      expect(second.status).toBe('rejected');
      if (second.status === 'rejected') expect(String(second.reason)).toMatch(/context|executing chain|revision/);
      const after = await svc.snapshot();
      expect(after.tasks.get(task.id)?.status).toBe('blocked');
      expect(after.events.filter(e => e.kind === 'spec-card/tdd-plan-amended')).toHaveLength(scenario === 'revision' ? 1 : 0);
      expect(after.events.filter(e => e.kind === 'task/unblocked')).toHaveLength(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('TDD 计划 amendment 拒绝非 human、草稿卡和 stale revision，且不追加事件', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'c', ownerSessionId: 's' }, 'human');
      const draft = await svc.createSpecCard(chain.id, SECTIONS, 'human', null, plan);
      await expect(svc.amendSpecCardTddPlan(draft.id, 0, plan, 'reason', 'human', undefined as never)).rejects.toThrow(/approved/);
      await svc.approveSpecCard(draft.id, 'human');
      const before = (await svc.snapshot()).events.length;
      await expect(svc.amendSpecCardTddPlan(draft.id, 0, plan, 'reason', 'd', undefined as never)).rejects.toThrow(/permission denied/);
      await expect(svc.amendSpecCardTddPlan(draft.id, 1, plan, 'reason', 'human', undefined as never)).rejects.toThrow(/revision/);
      await expect(svc.amendSpecCardTddPlan(draft.id, 0, plan, '   ', 'human', undefined as never)).rejects.toThrow(/reason required/);
      await expect(svc.amendSpecCardTddPlan(draft.id, 0, { version: 1, mode: 'tdd' }, 'reason', 'human', undefined as never)).rejects.toThrow(/invalid tdd plan/);
      expect((await svc.snapshot()).events).toHaveLength(before);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('非法计划 → 拒绝建卡（error 指向具体字段）', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'c', ownerSessionId: 's' }, 'human');
      await expect(svc.createSpecCard(chain.id, SECTIONS, 'human', null, { version: 1, mode: 'tdd' } as never))
        .rejects.toThrow(/existingRunner/);
      expect((await svc.snapshot()).specCards.size).toBe(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('旧链无计划 → 允许创建与批准（兼容）', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await createTestChain(svc, { title: 'c', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, SECTIONS, 'human');
      expect(card.tddPlan).toBeNull();
      await expect(svc.approveSpecCard(card.id, 'human')).resolves.toMatchObject({ status: 'approved' });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('旧事件回放（payload 无 tddPlan）投影为 null', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kanban-svc-'));
    try {
      const store = new FileEventStore(dir);
      await store.append({ chainId: 'ch_legacy', taskId: null, kind: 'chain/created', author: 'human', at: 1, payload: { id: 'ch_legacy', title: 'legacy', status: 'planning', rootTaskId: null, specCardId: null, ownerSessionId: 's', workspaceDir: null, checklistContractVersion: null, createdAt: 1 } });
      await store.append({ chainId: 'ch_legacy', taskId: null, kind: 'spec-card/created', author: 'human', at: 2, payload: { id: 'sc_legacy', chainId: 'ch_legacy', status: 'draft', sections: SECTIONS, attachments: [], targetBranch: null, rawDialogueRef: null, approvedAt: null, approvedBy: null } });
      const state = await new KanbanService(store).snapshot();
      expect(state.specCards.get('sc_legacy')!.tddPlan).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('recentRejections 取最近 N 条、newest-first、fields 去重，缺字段时兜底出规则与下一步', () => {
    const rejection = (seq: number, payload: Record<string, unknown>): KanbanEvent => ({
      seq, chainId: 'ch_r', taskId: 't_r', kind: 'task/completion-rejected', author: 'system', at: seq, payload,
    });
    const events: KanbanEvent[] = [
      rejection(1, { code: 'oldest', fields: ['a'], reason: 'old reason', attempt: 1 }),
      rejection(2, { code: 'middle', fields: ['b', 'b', ''], reason: 'middle reason', attempt: 2 }),
      rejection(3, { code: 'newest', fields: ['c'], reason: 'newest reason', attempt: 3 }),
      { seq: 4, chainId: 'ch_r', taskId: 't_other', kind: 'task/completion-rejected', author: 'system', at: 4, payload: { code: 'other-task' } },
    ];

    const two = recentRejections(events, 't_r', 2);
    expect(two.map(r => r.code)).toEqual(['newest', 'middle']);
    expect(two[1]!.fields).toEqual(['b']);
    expect(two.every(r => r.nextAction.trim().length > 0)).toBe(true);

    // 旧事件的 payload 缺 code/reason/attempt/nextAction：仍要给出规则与可执行的下一步。
    const bare = recentRejections([{ ...rejection(9, {}), payload: {} }], 't_r');
    expect(bare).toHaveLength(1);
    expect(bare[0]!.rule.trim().length).toBeGreaterThan(0);
    expect(bare[0]!.nextAction).toContain('kanban_complete');
    expect(bare[0]!.attempt).toBe(1);
    expect(recentRejections(events, 't_r', 0)).toEqual([]);
  });

  it('完成被拒后 completionDescriptor 暴露最近 3 次 {code, fields, rule, nextAction}', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kanban-svc-'));
    const fixture = contractFixture();
    try {
      const svc = new KanbanService(new FileEventStore(join(dir, 'events')), undefined, undefined, undefined, () => 'open');
      const approval = {
        ...fixture.index.approvals.get('approval-a')!,
        candidateDigest: fixture.policy.ref.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
      };
      const admission = approvedPolicyAdmission(fixture.policy, approval, 'open');
      const chain = await svc.createChain({
        title: 'rejections', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
        checklistContractVersion: 1, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
      }, 'human');
      const p = await seedV2TaskStateForDownstreamTest(svc, { chainId: chain.id, title: 'plan', assignee: 'p', mode: 'openspec' });
      await svc.claimTask(p.id, 'system');
      for (let i = 0; i < 4; i += 1) {
        await svc.completeTask(p.id, { summary: 'missing delivery fields', metadata: {}, completedAt: Date.now() }, 'p', { boundTaskId: p.id })
          .then(() => { throw new Error('delivery gate must reject a handoff without artifacts_path/pt_decision'); }, () => undefined);
      }

      const descriptor = await svc.completionDescriptor(p.id, 'p', { boundTaskId: p.id });
      const systemFacts = descriptor['systemFacts'] as { recentRejections: Array<{ code: string; fields: string[]; rule: string; nextAction: string; attempt: number }> };
      const projected = systemFacts.recentRejections;
      expect(projected).toHaveLength(3);
      expect(projected.map(r => r.attempt)).toEqual([4, 3, 2]);
      expect(projected[0]!.code).toBe('delivery-required');
      expect(projected[0]!.fields).toEqual(['artifacts_path', 'pt_decision']);
      expect(projected[0]!.rule).toContain('delivery required');
      expect(projected[0]!.nextAction).toContain('kanban_complete');
    } finally { rmSync(dir, { recursive: true, force: true }); rmSync(fixture.tempDir, { recursive: true, force: true }); }
  });

});

