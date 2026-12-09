import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { describeDeliveryMount } from '../../src/dispatcher/contract-context.js';
import { buildContext } from '../../src/dispatcher/task-context.js';

const configProvider = { mode: 'remote', getEffective: () => ({}) } as never;

async function withLegacyChain(
  label: string,
  run: (service: KanbanService, chainId: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), `legacy-delivery-${label}-`));
  try {
    const service = new KanbanService(new FileEventStore(dir));
    const chain = await service.createChain({ title: label, ownerSessionId: 's', workspaceDir: '/repo' }, 'human');
    await run(service, chain.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('legacy delivery contract from receiver facts', () => {
  let previousDshHome: string | undefined;
  let isolatedDshHome: string;

  beforeEach(() => {
    previousDshHome = process.env.DSH_HOME;
    isolatedDshHome = mkdtempSync(join(tmpdir(), 'legacy-delivery-dsh-home-'));
    process.env.DSH_HOME = isolatedDshHome;
  });

  afterEach(() => {
    if (previousDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousDshHome;
    rmSync(isolatedDshHome, { recursive: true, force: true });
  });

  it('renders only the P receiver schema, example and mount on an initial card', async () => {
    await withLegacyChain('p', async (service, chainId) => {
      const task = await service.createTask({ chainId, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
      const state = await service.snapshot();
      const prompt = buildContext(configProvider, task, state, false);
      const schemaLine = prompt.split('\n').find(line => line.startsWith('- exact output schema:'))!;
      const schema = JSON.parse(schemaLine.slice('- exact output schema:'.length)) as { required: string[] };

      expect(schema.required).toEqual(['artifacts_path', 'pt_decision']);
      expect(prompt).toContain('complete metadata fields: artifacts_path, pt_decision');
      expect(prompt).toContain('legacy 接收端机械校验：artifacts_path、pt_decision');
      expect(prompt).toContain(describeDeliveryMount('metadata'));
      expect(prompt).toContain('- shape example:');
      expect(prompt).not.toContain('execution_plan');
      expect(prompt).not.toContain('pt_risk');
      expect(schemaLine).not.toContain('checklist_contract');
    });
  });

  it('renders W2 receiver keys while omitting the v2-only publication field and rule', async () => {
    await withLegacyChain('w2', async (service, chainId) => {
      const p = await service.createTask({ chainId, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
      const w = await service.createTask({ chainId, title: 'W2', assignee: 'w', mode: 'kb', parents: [p.id] }, 'v');
      const state = await service.snapshot();
      const prompt = buildContext(configProvider, w, state, false);
      const schemaLine = prompt.split('\n').find(line => line.startsWith('- exact output schema:'))!;
      const schema = JSON.parse(schemaLine.slice('- exact output schema:'.length)) as { required: string[] };

      expect(prompt).toContain(describeDeliveryMount('metadata'));
      expect(schema.required).toEqual(['kb_url', 'page_path']);
      expect(prompt).toContain('complete metadata fields: kb_url, page_path');
      expect(prompt).not.toContain('"publication"');
      expect(prompt).not.toContain('publication.');
      expect(prompt).not.toContain('- delivery rules: publication-receipt-matches');
    });
  });

  it('uses receiver facts for legacy D while retaining the descriptor rejection reason', async () => {
    await withLegacyChain('d', async (service, chainId) => {
      const task = await service.createTask({ chainId, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
      const state = await service.snapshot();
      const prompt = buildContext(configProvider, task, state, false);

      expect(prompt).toContain('## Delivery contract');
      expect(prompt).toContain('fallback reason: D/DT delivery requires non-empty current plan items');
      expect(prompt).toContain('legacy 接收端机械校验：非空 changed_files、commit_hash|push 之一、tdd 声明；本链非 checklist-v1，worktree_dir(absolute execution path) 不受校验');
      expect(prompt).toContain('complete metadata fields: changed_files, commit_hash|push, tdd');
      expect(prompt).toContain('exact output schema');
      expect(prompt).toContain('shape example');
    });
  });

  it('omits PT target fields from the receiver schema', async () => {
    await withLegacyChain('pt', async (service, chainId) => {
      const p = await service.createTask({ chainId, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
      const pt = await service.createTask({
        chainId, title: 'PT', assignee: 'pt', mode: 'review-plan', parents: [p.id],
      }, 'v');
      const state = await service.snapshot();
      const prompt = buildContext(configProvider, pt, state, false);
      const schemaLine = prompt.split('\n').find(line => line.startsWith('- exact output schema:'))!;

      expect(prompt).toContain(describeDeliveryMount('metadata'));
      expect(prompt).toContain('review_evidence.verdict、review_evidence.issues 与 artifacts_path|review_evidence.reviewPage|reviewPage 之一');
      expect(prompt).toContain('target 等 v2 字段不受校验');
      expect(schemaLine).not.toContain('target');
      expect(schemaLine).toContain('"reviewPage":{"type":"string","minLength":1}');
      expect(prompt).toContain('complete metadata fields: review_evidence, artifacts_path|review_evidence.reviewPage|reviewPage');
    });
  });

  it('renders the same receiver contract in a resumed P context', async () => {
    await withLegacyChain('resume', async (service, chainId) => {
      const task = await service.createTask({ chainId, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
      await service.claimTask(task.id, 'system');
      await service.comment(task.id, 'resume once', 'human');
      const state = await service.snapshot();
      const prompt = buildContext(configProvider, task, state, true);

      expect(prompt).toContain('## Resume delta');
      expect(prompt).toContain('complete metadata: artifacts_path,pt_decision');
      expect(prompt).toContain(describeDeliveryMount('metadata'));
      expect(prompt).toContain('complete metadata fields: artifacts_path, pt_decision');
      expect(prompt).not.toContain('execution_plan');
    });
  });

  it('renders the legacy W2 contract in a resumed context', async () => {
    await withLegacyChain('w2-resume', async (service, chainId) => {
      const p = await service.createTask({ chainId, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
      const w = await service.createTask({ chainId, title: 'W2', assignee: 'w', mode: 'kb', parents: [p.id] }, 'v');
      await service.claimTask(w.id, 'system');
      await service.comment(w.id, 'resume W2', 'human');
      const state = await service.snapshot();
      const prompt = buildContext(configProvider, w, state, true);

      expect(prompt).toContain('## Resume delta');
      expect(prompt).toContain(describeDeliveryMount('metadata'));
      expect(prompt).toContain('complete metadata fields: kb_url, page_path');
      expect(prompt).not.toContain('"publication"');
      expect(prompt).not.toContain('publication.');
    });
  });

  it('does not advertise a W descriptor for a non-kb W task', async () => {
    await withLegacyChain('w-file', async (service, chainId) => {
      const task = await service.createTask({ chainId, title: 'W file', assignee: 'w', mode: 'file' }, 'v');
      const prompt = buildContext(configProvider, task, await service.snapshot(), false);

      expect(prompt).toContain('## Delivery contract');
      expect(prompt).toContain('fallback reason: current task role/mode has no legacy receiver delivery contract');
      expect(prompt).toContain('complete metadata fields: summary');
      expect(prompt).not.toContain('exact output schema');
      expect(prompt).not.toContain('shape example');
    });
  });
});

/**
 * F17：legacy 原卡续跑必须保留任务事实（2026-10-29 审计 B 实测）。
 *
 * 真实持久会话原文显示：ch_1_mvsbv33x 的 t_7 续跑（seq 92 / 139）与 t_1 续跑（seq 773）
 * 全部缺失 `## Body`（TARGET_REPO / TARGET_BRANCH）、`## Environment`（父卡 branch / worktree_dir）
 * 与 D 的「执行者职责」段 —— 续跑的 D 因此看不到目标仓库与目标分支正文，
 * 只能靠穷举 7 条权威源自行得出「target_branch 未解析」的同一结论。
 */
describe('legacy resume keeps task facts', () => {
  const configProvider = { mode: 'remote', getEffective: () => ({}) } as never;

  it('D resume keeps Body, executor duty and Environment', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'legacy-resume-facts-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: 'resume facts', ownerSessionId: 's', workspaceDir: '/repo' }, 'human');
      const parent = await service.createTask({ chainId: chain.id, title: 'W2', assignee: 'w', mode: 'kb' }, 'v');
      await service.claimTask(parent.id, 'system');
      await service.completeTask(parent.id, {
        summary: 'published', completedAt: Date.now(),
        metadata: { kb_url: 'http://kb.test/#/page/projects/repo/ch_1/t_1.md', page_path: 'projects/repo/ch_1/t_1.md' },
      }, 'w', { boundTaskId: parent.id });
      const d = await service.createTask({
        chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute',
        body: 'TARGET_REPO=/repo\nTARGET_BRANCH=release/confirmed',
      }, 'v');
      await service.claimTask(d.id, 'system');
      await service.blockTask(d.id, '人工解除前的阻塞原因', 'human');
      await service.unblockTask(d.id, '继续', 'human');
      const state = await service.snapshot();
      const context = buildContext(configProvider, state.tasks.get(d.id)!, state, true);
      // 任务事实：目标仓库与目标分支正文
      expect(context).toContain('## Body');
      expect(context).toContain('TARGET_REPO=/repo');
      expect(context).toContain('TARGET_BRANCH=release/confirmed');
      // 执行者职责
      expect(context).toContain('## 执行者职责');
      // 父卡交付的 page_path 预载
      expect(context).toContain('## Environment');
      expect(context).toContain('page_path=projects/repo/ch_1/t_1.md');
      // 恢复事实仍在本轮内
      expect(context).toContain('## Resume delta');
      expect(context).toContain('继续');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('W2 resume keeps Body so the KB page path rule survives recovery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'legacy-resume-w2-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: 'resume w2', ownerSessionId: 's', workspaceDir: '/repo' }, 'human');
      const w = await service.createTask({
        chainId: chain.id, title: 'W2', assignee: 'w', mode: 'kb',
        body: '产出路径规则：projects/repo/ch_1/t_1.md（禁止自造路径）',
      }, 'v');
      await service.claimTask(w.id, 'system');
      await service.blockTask(w.id, '待恢复', 'human');
      await service.unblockTask(w.id, '重试一次', 'human');
      const state = await service.snapshot();
      const context = buildContext(configProvider, state.tasks.get(w.id)!, state, true);
      expect(context).toContain('## Body');
      expect(context).toContain('projects/repo/ch_1/t_1.md');
      expect(context).toContain('exact output schema:');
      expect(context).toContain(describeDeliveryMount('metadata'));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

/**
 * F17 的核心不变量：**任务事实段在首卡与原卡续跑之间完全一致** ——
 * 续跑只额外增加「本次恢复」，不得丢失或改写任务事实（同一事实一个源）。
 * 历史缺陷：真实链 t_7 续跑（seq 92/139）与 t_1 续跑（seq 773）全部缺这三段。
 */
describe('legacy first-card and resume agree on task facts', () => {
  const configProvider = { mode: 'remote', getEffective: () => ({}) } as never;

  it('resume carries exactly the same task-fact sections as the first card', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'legacy-facts-parity-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: 'facts parity', ownerSessionId: 's', workspaceDir: '/repo' }, 'human');
      const parent = await service.createTask({ chainId: chain.id, title: 'W2', assignee: 'w', mode: 'kb' }, 'v');
      await service.claimTask(parent.id, 'system');
      await service.completeTask(parent.id, {
        summary: 'published', completedAt: Date.now(),
        metadata: { kb_url: 'http://k/#/page/projects/r/ch_1/t_1.md', page_path: 'projects/r/ch_1/t_1.md' },
      }, 'w', { boundTaskId: parent.id });
      const d = await service.createTask({
        chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute',
        body: 'TARGET_REPO=/repo\nTARGET_BRANCH=release/x',
      }, 'v');
      await service.claimTask(d.id, 'system');
      let state = await service.snapshot();
      const first = buildContext(configProvider, state.tasks.get(d.id)!, state, false);
      await service.blockTask(d.id, 'blocked reason here', 'human');
      await service.unblockTask(d.id, '继续', 'human');
      state = await service.snapshot();
      const resume = buildContext(configProvider, state.tasks.get(d.id)!, state, true);

      for (const segment of [
        '## Body', 'TARGET_REPO=/repo', 'TARGET_BRANCH=release/x',
        '## 执行者职责', '## Environment', 'page_path=projects/r/ch_1/t_1.md',
        '## Delivery contract',
      ]) {
        expect(first, `first card must carry ${segment}`).toContain(segment);
      }
      expect(resume).toContain('## Body');
      // 续跑额外提供恢复事实；首卡没有。
      expect(resume).toContain('## Resume delta');
      expect(resume).toContain('blocked reason here');
      expect(resume).toContain('继续');
      expect(first).not.toContain('## Resume delta');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
