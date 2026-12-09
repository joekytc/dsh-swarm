import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildContext } from '../../src/dispatcher/task-context.js';
import { resolveDiffBase } from '../../src/domain/gate-policy.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';

const config = { mode: 'remote', getEffective: () => ({}) } as never;

async function fixture(targetBranch: string | null = null) {
  const root = mkdtempSync(join(tmpdir(), 'd-delivery-source-'));
  const service = new KanbanService(new FileEventStore(join(root, 'events')));
  const chain = await service.createChain({
    title: 'D sources', ownerSessionId: 'test', workspaceDir: root, checklistContractVersion: 1,
  }, 'human');
  const card = await service.createSpecCard(chain.id, {
    problem: 'source fields', solution: 'use the execution worktree', user_stories: [],
    impl_decisions: [], testing: 'receiver checks', out_of_scope: 'host model acceptance',
  }, 'human', targetBranch);
  await service.approveSpecCard(card.id, 'human');
  const artifactsPath = join(root, 'openspec', 'changes', 'source-fields');
  mkdirSync(artifactsPath, { recursive: true });
  writeFileSync(join(artifactsPath, 'tasks.md'), '- [ ] Document source fields <!-- dsh-task:source-fields -->\n');
  const plan = await service.createTask({ chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
  await service.claimTask(plan.id, 'system');
  await service.completeTask(plan.id, {
    summary: 'plan delivered', completedAt: Date.now(), metadata: {
      artifacts_path: artifactsPath, pt_decision: { needed: false },
      checklist_contract: { checklistContractVersion: 1, artifactsPath, tasksPath: join(artifactsPath, 'tasks.md') },
    },
  }, 'p', { boundTaskId: plan.id });
  const publisher = await service.createTask({
    chainId: chain.id, title: 'W2', assignee: 'w', mode: 'kb', parents: [plan.id],
  }, 'v');
  await service.claimTask(publisher.id, 'system');
  await service.completeTask(publisher.id, {
    summary: 'plan published', completedAt: Date.now(),
    metadata: { page_path: 'projects/fixture/source-fields.md', kb_url: 'https://kb.test/#/page/projects/fixture/source-fields.md' },
  }, 'w', { boundTaskId: publisher.id });
  const task = await service.createTask({
    chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute',
    body: `TARGET_REPO=${root}\nTARGET_BRANCH=release/confirmed`,
    parents: [publisher.id],
  }, 'v');
  const worktree = join(root, '.worktrees', 'feature');
  mkdirSync(worktree, { recursive: true });
  const metadata = {
    worktree_dir: worktree, branch: 'feature/source-fields', changed_files: ['README.md'],
    commit_hash: 'abc1234', tdd: { test_files: ['tests/source-fields.test.ts'] },
  };
  return { root, service, chain, task, metadata };
}

describe('D source facts and the production completion receiver', () => {
  it('preserves the current-card legacy target fallback consumed by the execution gate', async () => {
    const f = await fixture();
    try {
      expect(resolveDiffBase(f.task.body)).toBe('release/confirmed');
      const prompt = buildContext(config, f.task, f.service.snapshotSync(), false);
      expect(prompt).toContain('target_branch = release/confirmed');
      expect(prompt).not.toContain('target_branch **未解析**');
      expect(prompt).not.toContain('target-branch-unresolved');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  it('keeps the approved target above a conflicting legacy body marker', async () => {
    const f = await fixture('main');
    try {
      const prompt = buildContext(config, f.task, f.service.snapshotSync(), false);
      expect(prompt).toContain('target_branch = main');
      expect(prompt).toContain('source=approved SpecCard.targetBranch');
      expect(prompt).not.toContain('target_branch = release/confirmed');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  it('refreshes source facts on same-card unblock and resume', async () => {
    const f = await fixture('main');
    try {
      await f.service.claimTask(f.task.id, 'system');
      await f.service.blockTask(f.task.id, 'missing execution facts', 'system');
      await f.service.unblockTask(f.task.id, 'continue the existing worktree', 'human');
      const state = f.service.snapshotSync();
      const prompt = buildContext(config, state.tasks.get(f.task.id)!, state, true);
      expect(prompt).toContain('## 交付字段来源');
      expect(prompt).toContain('metadata.worktree_dir');
      expect(prompt).toContain('沿用');
      expect(prompt).toContain('continue the existing worktree');
      expect(prompt).toContain('target_branch = main');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  it('reuses a same-chain rework source receipt instead of requiring a new worktree', async () => {
    const f = await fixture('main');
    try {
      await f.service.claimTask(f.task.id, 'system');
      await f.service.completeTask(f.task.id, {
        summary: 'source delivery', completedAt: Date.now(), metadata: f.metadata,
      }, 'd', { boundTaskId: f.task.id });
      const dt = await f.service.createTask({
        chainId: f.chain.id, title: 'DT', assignee: 'dt', mode: 'review-impl', parents: [f.task.id],
      }, 'v');
      const rework = await f.service.createReworkTask({
        sourceTaskId: f.task.id, reviewTaskId: dt.id, reason: 'repair the stated issue',
      }, 'system');
      const prompt = buildContext(config, rework, f.service.snapshotSync(), false);
      expect(prompt).toContain(`metadata.worktree_dir=${f.metadata.worktree_dir}`);
      expect(prompt).toContain(`metadata.branch=${f.metadata.branch}`);
      expect(prompt).toContain(`source=D handoff ${f.task.id}`);
      expect(prompt).toContain('沿用');
      expect(prompt).not.toContain('你本轮创建的 feature 分支名');
      expect(prompt).not.toContain('两者都必须在 metadata 中如实回报');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  it('accepts the declared execution fields without inventing a target_branch output and still rejects a missing worktree', async () => {
    const f = await fixture('main');
    try {
      await f.service.claimTask(f.task.id, 'system');
      const prompt = buildContext(config, f.task, f.service.snapshotSync(), false);
      expect(prompt).toContain('metadata.worktree_dir');
      expect(prompt).toContain('metadata.branch');
      expect(prompt).not.toContain('两者都必须在 metadata 中如实回报');
      const { worktree_dir: _worktree, ...missingWorktree } = f.metadata;
      await expect(f.service.completeTask(f.task.id, {
        summary: 'missing worktree', completedAt: Date.now(), metadata: missingWorktree,
      }, 'd', { boundTaskId: f.task.id })).rejects.toThrow('metadata.worktree_dir is required');
      expect(f.service.snapshotSync().tasks.get(f.task.id)?.status).toBe('running');
      expect(f.service.snapshotSync().events.filter(e => e.taskId === f.task.id && e.kind === 'task/completed')).toEqual([]);
      await f.service.completeTask(f.task.id, {
        summary: 'execution fields delivered', completedAt: Date.now(), metadata: f.metadata,
      }, 'd', { boundTaskId: f.task.id });
      const restored = new KanbanService(new FileEventStore(join(f.root, 'events'))).snapshotSync();
      expect(restored.tasks.get(f.task.id)?.status).toBe('done');
      expect(restored.handoffs.get(f.task.id)?.metadata).toEqual(f.metadata);
      expect(restored.handoffs.get(f.task.id)?.metadata).not.toHaveProperty('target_branch');
      expect(restored.events.filter(e => e.taskId === f.task.id && e.kind === 'task/completed')).toHaveLength(1);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
});
