// tests/domain/im-message.test.ts
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import type { BoardState, Handoff, KanbanEvent, Task } from '../../src/domain/types.js';
import { seedControlledV2Chain, seedV2TaskStateForDownstreamTest } from '../helpers/v2-admission-fixture.js';
import { buildCompletionMessage, buildBlockMessage, isFinalW3Completion, latestBlockedTasks, nextStepsFor, parseChainReport, parseChainReportForChain } from '../../src/domain/im-message.js';

const messageStores = new WeakMap<KanbanService, FileEventStore>();
let messageChainSequence = 0;

async function seedMessageChain(svc: KanbanService, title: string) {
  return seedControlledV2Chain(messageStores.get(svc)!, {
    id: `ch_im_message_${++messageChainSequence}`, title, ownerSessionId: 's',
  });
}

// Rendering consumes persisted facts; this fixture does not exercise admission,
// role delivery gates, human acceptance or the production merge operation.
async function seedMessageCompletion(svc: KanbanService, taskId: string, handoff: Handoff, author: string, context?: { boundTaskId: string }) {
  if (context && context.boundTaskId !== taskId) throw new Error('message fixture task binding mismatch');
  const store = messageStores.get(svc)!;
  const task = svc.snapshotSync().tasks.get(taskId)!;
  await store.append({ chainId: task.chainId, taskId, kind: 'task/completed', payload: { ...handoff }, author, at: handoff.completedAt });
  await svc.snapshot();
}

async function seedMessageCloseout(svc: KanbanService, chainId: string) {
  for (const kind of ['chain/executing', 'chain/merge-requested', 'chain/merge-confirmed', 'chain/completed'] as const) {
    await messageStores.get(svc)!.append({ chainId, taskId: null, kind, payload: {}, author: 'system', at: Date.now() });
  }
  await svc.snapshot();
}

async function freshChain() {
  const dir = mkdtempSync(join(tmpdir(), 'im-msg-'));
  const store = new FileEventStore(dir);
  const svc = new KanbanService(store);
  messageStores.set(svc, store);
  const chain = await seedMessageChain(svc, '【需求】测试链');
  await svc.snapshot();
  // Historical delivery facts cover checklist/artifact rendering, not stage creation.
  const w1 = await seedV2TaskStateForDownstreamTest(svc, { chainId: chain.id, title: 'w1 预取', assignee: 'w', mode: 'file' }, 'v');
  await svc.claimTask(w1.id, 'system');
  await seedMessageCompletion(svc, w1.id, { summary: 'facts', metadata: { ref: '/ws' }, completedAt: Date.now() }, 'w', { boundTaskId: w1.id });
  const p = await seedV2TaskStateForDownstreamTest(svc, { chainId: chain.id, title: 'p 计划', assignee: 'p', mode: 'openspec', parents: [w1.id] }, 'v');
  await svc.claimTask(p.id, 'system');
  await seedMessageCompletion(svc, p.id, { summary: 'plan', metadata: { artifacts_path: '/ws/plan.md', pt_decision: { needed: false } }, completedAt: Date.now() }, 'p', { boundTaskId: p.id });
  const w2 = await seedV2TaskStateForDownstreamTest(svc, { chainId: chain.id, title: 'w2 知识同步', assignee: 'w', mode: 'kb', parents: [p.id] }, 'v');
  await svc.claimTask(w2.id, 'system');
  await seedMessageCompletion(svc, w2.id, { summary: 'sync', metadata: { kb_url: 'http://kb/1', page_path: 'projects/x/plan.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w2.id });
  const d = await seedV2TaskStateForDownstreamTest(svc, { chainId: chain.id, title: 'd 实施', assignee: 'd', mode: 'execute', parents: [w2.id] }, 'v');
  await svc.claimTask(d.id, 'system');
  await seedMessageCompletion(svc, d.id, { summary: 'impl', metadata: { changed_files: ['a.ts'], commit_hash: 'deadbeef', push: true, worktree_dir: '/repo/.worktrees/feature', tdd: { test_files: ['a.test.ts'], test_first: true } }, completedAt: Date.now() }, 'd', { boundTaskId: d.id });
  const w3 = await seedV2TaskStateForDownstreamTest(svc, { chainId: chain.id, title: 'w3 结果沉淀', assignee: 'w', mode: 'kb', parents: [d.id] }, 'v');
  await svc.claimTask(w3.id, 'system');
  return { svc, dir, chain, w3 };
}

describe('buildCompletionMessage', () => {
  it('does not produce a completion report until a merge-confirmed chain/completed event', async () => {
    const { svc, dir, chain, w3 } = await freshChain();
    try {
      await seedMessageCompletion(svc, w3.id, { summary: 'synced', metadata: { kb_url: 'http://kb/2', page_path: 'projects/x/result.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
      const store = messageStores.get(svc)!;
      for (const kind of ['chain/executing', 'chain/merge-requested', 'chain/merge-confirmed'] as const) {
        await store.append({ chainId: chain.id, taskId: null, kind, payload: {}, author: 'system', at: Date.now() });
      }
      const pending = await svc.snapshot();
      expect(pending.chains.get(chain.id)?.status).toBe('awaiting-merge-confirm');
      expect(isFinalW3Completion(pending, chain.id, w3.id)).toBe(false);
      expect(buildCompletionMessage(pending, chain.id, w3.id, Date.now())).toBeNull();
      await store.append({ chainId: chain.id, taskId: null, kind: 'chain/completed', payload: {}, author: 'system', at: Date.now() });
      expect(isFinalW3Completion(await svc.snapshot(), chain.id, w3.id)).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('W3 收尾 → 完成汇报（清单✅/产出/无关注点）', async () => {
    const { svc, dir, chain, w3 } = await freshChain();
    try {
      await seedMessageCompletion(svc, w3.id, { summary: 'synced', metadata: { kb_url: 'http://kb/2', page_path: 'projects/x/result.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
      await seedMessageCloseout(svc, chain.id);
      const state: BoardState = await svc.snapshot();
      const msg = buildCompletionMessage(state, chain.id, w3.id, Date.now());
      expect(msg).toContain('【DSH 需求完成】【需求】测试链');
      expect(msg).toContain('- ✅ w1 预取');
      expect(msg).toContain('- ✅ d 实施');
      expect(msg).toContain('- ✅ w3 结果沉淀');
      expect(msg).toContain('- KB 文档：http://kb/2');
      expect(msg).toContain('- KB 页：projects/x/result.md');
      expect(msg).toContain('- 产出物：/ws/plan.md');
      expect(msg).not.toContain('人工关注点');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('W2 完成（中间态，链上无 done 的 D 卡）→ null 不投', async () => {
    const { svc, dir, chain } = await freshChain();
    try {
      // freshChain 已建 d/w3：w3 处 running（未完成）→ 链上存在非终态卡，中间态不得投递
      const state = await svc.snapshot();
      const w2 = [...state.tasks.values()].find((t) => t.title === 'w2 知识同步')!;
      expect(buildCompletionMessage(state, chain.id, w2.id, Date.now())).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('w:file 卡完成 → null（非 kb 模式）', async () => {
    const { svc, dir, chain } = await freshChain();
    try {
      const state = await svc.snapshot();
      const w1 = [...state.tasks.values()].find((t) => t.title === 'w1 预取')!;
      expect(buildCompletionMessage(state, chain.id, w1.id, Date.now())).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('D 卡 tdd 跳过 / D 证据缺失 / 审计警告 → 人工关注点', async () => {
    const { svc, dir } = await freshChain();
    try {
      // 新链场景：D 交付证据齐全，TDD 跳过声明仍作为人工关注点呈现。
      const chain2 = await seedMessageChain(svc, '【需求】关注链');
      await svc.snapshot();
      const d2 = await seedV2TaskStateForDownstreamTest(svc, { chainId: chain2.id, title: 'd2 实施', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(d2.id, 'system');
      await seedMessageCompletion(svc, d2.id, { summary: 'impl', metadata: { changed_files: ['a.ts'], commit_hash: 'abc123', worktree_dir: '/repo/.worktrees/feature', tdd: { skipped: { reason: '纯文档改动' } } }, completedAt: Date.now() }, 'human');
      const w3b = await seedV2TaskStateForDownstreamTest(svc, { chainId: chain2.id, title: 'w3b 结果沉淀', assignee: 'w', mode: 'kb', parents: [d2.id] }, 'v');
      await svc.claimTask(w3b.id, 'system');
      await seedMessageCompletion(svc, w3b.id, { summary: 's', metadata: { kb_url: 'http://kb/2', page_path: 'projects/x/r.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w3b.id });
      await seedMessageCloseout(svc, chain2.id);
      await svc.auditWarning(chain2.id, [{ source: 'main-session-scan', detail: 'x', paths: ['/p'] }], 'system');
      const state = await svc.snapshot();
      const msg = buildCompletionMessage(state, chain2.id, w3b.id, Date.now());
      expect(msg).toContain('人工关注点');
      expect(msg).toContain('TDD 曾跳过：纯文档改动');
      expect(msg).not.toContain('D 卡缺 git 产物证据');
      expect(msg).toContain('审计警告待 GUI 确认（1 条证据）');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('local 模式（kb_url 空）→ 无「KB 文档」行，保留「KB 页」行', async () => {
    // Rendering local persisted delivery facts omits the empty KB URL, not its page path.
    const dir2 = mkdtempSync(join(tmpdir(), 'im-msg-local-'));
    try {
      const store2 = new FileEventStore(dir2);
      const svc2 = new KanbanService(store2, () => '');
      messageStores.set(svc2, store2);
      const chain2 = await seedMessageChain(svc2, '【需求】本地链');
      await svc2.snapshot();
      const d2 = await seedV2TaskStateForDownstreamTest(svc2, { chainId: chain2.id, title: 'd2', assignee: 'd', mode: 'execute' }, 'v');
      await svc2.claimTask(d2.id, 'system');
      await seedMessageCompletion(svc2, d2.id, { summary: 'i', metadata: { changed_files: ['a'], push: true, worktree_dir: '/repo/.worktrees/feature', tdd: { test_files: ['t'], test_first: true } }, completedAt: Date.now() }, 'd', { boundTaskId: d2.id });
      const w3b = await seedV2TaskStateForDownstreamTest(svc2, { chainId: chain2.id, title: 'w3b', assignee: 'w', mode: 'kb', parents: [d2.id] }, 'v');
      await svc2.claimTask(w3b.id, 'system');
      await seedMessageCompletion(svc2, w3b.id, { summary: 's', metadata: { kb_url: '', page_path: 'wiki/local.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w3b.id });
      await seedMessageCloseout(svc2, chain2.id);
      const state = await svc2.snapshot();
      const msg = buildCompletionMessage(state, chain2.id, w3b.id, Date.now());
      expect(msg).not.toContain('KB 文档：');
      expect(msg).toContain('- KB 页：wiki/local.md');
    } finally { rmSync(dir2, { recursive: true, force: true }); }
  });
});

describe('buildCompletionMessage 交付汇报骨架（metadata.report）', () => {
  const reportMeta = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    report: {
      requirement: '完课点评机器人新增「章节知识卡片」配置',
      status: '代码已交付到分支并通过实现评审，尚未合入默认分支',
      branch: 'feat/1088739（基于 origin/master，已推送）',
      acceptance: '字段默认关闭；周一至周日分别勾选、保存 1/0、回显',
      verification: 'Vitest 40 passed；lint 零告警；build:test 通过；实现评审 pass',
      leftovers: ['白名单不再区分环境', '部分回归用例断言手写副本'],
      todos: ['按 master 重试自动合入或人工合入'],
      ...overrides,
    },
  });

  it('合法 report → 交付汇报骨架（标题带链 id、遗留/待办/KB）', async () => {
    const { svc, dir, chain, w3 } = await freshChain();
    try {
      await seedMessageCompletion(svc, w3.id, { summary: 'synced', metadata: { kb_url: 'http://kb/2', page_path: 'projects/x/r.md', ...reportMeta() }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
      await seedMessageCloseout(svc, chain.id);
      const state: BoardState = await svc.snapshot();
      const msg = buildCompletionMessage(state, chain.id, w3.id, Date.now());
      expect(msg).toContain(`【交付汇报】【需求】测试链（${chain.id}）`);
      expect(msg).toContain('需求：完课点评机器人新增「章节知识卡片」配置');
      expect(msg).toContain('状态：代码已交付到分支并通过实现评审，尚未合入默认分支');
      expect(msg).toContain('分支：feat/1088739（基于 origin/master，已推送）');
      expect(msg).toContain('验收：字段默认关闭；周一至周日分别勾选、保存 1/0、回显');
      expect(msg).toContain('验证：Vitest 40 passed；lint 零告警；build:test 通过；实现评审 pass');
      expect(msg).toContain('遗留（非阻塞）：');
      expect(msg).toContain('- 白名单不再区分环境');
      expect(msg).toContain('- 部分回归用例断言手写副本');
      expect(msg).toContain('待办：');
      expect(msg).toContain('- 按 master 重试自动合入或人工合入');
      expect(msg).toContain('KB：http://kb/2');
      expect(msg).not.toContain('【DSH 需求完成】');
      expect(msg).not.toContain('人工关注点');
      expect(msg).not.toContain('功能清单');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('report 缺待办/遗留 → 对应整节省略；机械关注点并入待办', async () => {
    const { svc, dir } = await freshChain();
    try {
      // Historical human delivery includes Git evidence; TDD and audit notices remain in todos.
      const chain2 = await seedMessageChain(svc, '【需求】关注链');
      await svc.snapshot();
      const d2 = await seedV2TaskStateForDownstreamTest(svc, { chainId: chain2.id, title: 'd2 实施', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(d2.id, 'system');
      await seedMessageCompletion(svc, d2.id, { summary: 'impl', metadata: { changed_files: ['a.ts'], commit_hash: 'abc123', worktree_dir: '/repo/.worktrees/feature', tdd: { skipped: { reason: '纯文档改动' } } }, completedAt: Date.now() }, 'human');
      const w3b = await seedV2TaskStateForDownstreamTest(svc, { chainId: chain2.id, title: 'w3b 结果沉淀', assignee: 'w', mode: 'kb', parents: [d2.id] }, 'v');
      await svc.claimTask(w3b.id, 'system');
      await seedMessageCompletion(svc, w3b.id, {
        summary: 's',
        metadata: { kb_url: 'http://kb/2', page_path: 'projects/x/r.md', ...reportMeta({ todos: undefined, leftovers: undefined }) },
        completedAt: Date.now(),
      }, 'w', { boundTaskId: w3b.id });
      await seedMessageCloseout(svc, chain2.id);
      await svc.auditWarning(chain2.id, [{ source: 'main-session-scan', detail: 'x', paths: ['/p'] }], 'system');
      const state: BoardState = await svc.snapshot();
      const msg = buildCompletionMessage(state, chain2.id, w3b.id, Date.now());
      expect(msg).toContain('【交付汇报】');
      expect(msg).not.toContain('遗留（非阻塞）：');
      expect(msg).toContain('待办：');
      expect(msg).toContain('- TDD 曾跳过：纯文档改动');
      expect(msg).not.toContain('- D 卡缺 git 产物证据');
      expect(msg).toContain('- 审计警告待 GUI 确认（1 条证据）');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('V2 report 形状不合法（缺 status）→ 回退机械格式', async () => {
    const { svc, dir, chain, w3 } = await freshChain();
    try {
      await seedMessageCompletion(svc, w3.id, { summary: 's', metadata: { kb_url: 'http://kb/2', page_path: 'projects/x/r.md', ...reportMeta({ status: '' }) }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
      await seedMessageCloseout(svc, chain.id);
      const state: BoardState = await svc.snapshot();
      expect(buildCompletionMessage(state, chain.id, w3.id, Date.now())).toContain('【DSH 需求完成】');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('parseChainReport', () => {
  it('合法 → 归一（trim 字符串、缺 leftovers/todos 补空数组）', () => {
    const r = parseChainReport({
      requirement: ' 需求 ', status: '状态', branch: '分支',
      acceptance: '验收', verification: '验证',
    });
    expect(r).toEqual({
      requirement: '需求', status: '状态', branch: '分支',
      acceptance: '验收', verification: '验证', leftovers: [], todos: [],
    });
  });
  it('形状不符 → null（缺必需串 / 非 string 项）', () => {
    const base = { requirement: 'a', status: 'b', branch: 'c', acceptance: 'd', verification: 'e' };
    expect(parseChainReport(null)).toBeNull();
    expect(parseChainReport({ ...base, status: '  ' })).toBeNull();
    expect(parseChainReport({ ...base, todos: ['ok', '   '] })).toEqual(
      { ...base, leftovers: [], todos: ['ok'] },
    );
  });
});

describe('parseChainReportForChain（report 形状与链版本无关）', () => {
  it('V2 链复用 report 归一化，缺 status 仍返回 null', async () => {
    const { svc, dir, chain } = await freshChain();
    try {
      const state = await svc.snapshot();
      const raw = { requirement: ' 需求 ', status: '状态', branch: '分支', acceptance: '验收', verification: '验证' };
      expect(state.chains.get(chain.id)?.executionContractVersion).toBe(2);
      expect(parseChainReportForChain(state, chain.id, raw)).toEqual(parseChainReport(raw));
      expect(parseChainReportForChain(state, chain.id, { ...raw, status: '' })).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('buildBlockMessage / latestBlockedTasks / nextStepsFor', () => {
  it('阻塞消息：卡+原因+进度+用户下一步，不含内部排查与取证路径', async () => {
    const { svc, dir } = await freshChain();
    try {
      const chain2 = await seedMessageChain(svc, '【需求】阻塞链');
      await messageStores.get(svc)!.append({ chainId: chain2.id, taskId: null, kind: 'chain/executing', payload: {}, author: 'system', at: Date.now() });
      await svc.snapshot();
      const t = await seedV2TaskStateForDownstreamTest(svc, { chainId: chain2.id, title: 'p 卡', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(t.id, 'system');
      await svc.blockTask(t.id, 'kb-insufficient: 知识不足', 'p', { boundTaskId: t.id });
      await svc.blockChain(chain2.id, '[create-failed] 阶段 p 连续 3 轮建卡未产生期望卡，已自动重试 3 次');
      const state = await svc.snapshot();
      const msg = buildBlockMessage(state, chain2.id, '[create-failed] 阶段 p 连续 3 轮建卡未产生期望卡，已自动重试 3 次');
      expect(msg).toContain(`【交付阻塞】【需求】阻塞链（${chain2.id}）`);
      expect(msg).toContain('- p 卡：kb-insufficient: 知识不足');
      expect(msg).toContain('> [create-failed]');
      expect(msg).toContain('**下一步**');
      // The user channel carries the business fact, the option and the
      // consequence. Internal diagnostics stay in the audit.
      expect(msg).not.toContain('roles.models.v');
      expect(msg).not.toContain('events.jsonl');
      expect(msg).not.toContain('dispatcher.log');
      // 链上有 1 张 p 卡（blocked）→ 已完成 0/1
      expect(msg).toContain('**已完成**：0/1 卡');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('无 blocked 卡（看门狗场景）→ 阻塞卡节写「无（链级停滞…）」', async () => {
    const { svc, dir } = await freshChain();
    try {
      const chain2 = await seedMessageChain(svc, '【需求】停摆链');
      await messageStores.get(svc)!.append({ chainId: chain2.id, taskId: null, kind: 'chain/executing', payload: {}, author: 'system', at: Date.now() });
      await svc.snapshot();
      await svc.blockChain(chain2.id, '[stall-watchdog] phase=p 持续无进展，重唤醒 3 次未建卡');
      const state = await svc.snapshot();
      const msg = buildBlockMessage(state, chain2.id, '[stall-watchdog] phase=p 持续无进展');
      expect(msg).toContain('无（链级停滞，见阻塞原因）');
      expect(msg).not.toContain('orchestration.json');
      expect(msg).toContain('**下一步**');
      // 该链未建任何卡 → 无「已完成」行（避免 0/0 噪声）
      expect(msg).not.toContain('**已完成**');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('latestBlockedTasks 取全部 blocked 卡 + 最近 task/blocked 原因', () => {
    const events: KanbanEvent[] = [
      { seq: 1, chainId: 'c9', taskId: 't1', kind: 'task/blocked', payload: { reason: '旧原因' }, author: 'system', at: 0 },
      { seq: 2, chainId: 'c9', taskId: 't1', kind: 'task/blocked', payload: { reason: '最新原因' }, author: 'system', at: 0 },
    ];
    const tasks = [
      { id: 't1', chainId: 'c9', title: '卡一', status: 'blocked' },
      { id: 't2', chainId: 'c9', title: '已办', status: 'done' },
      { id: 't3', chainId: 'cOther', title: '他链卡', status: 'blocked' },
    ] as unknown as Task[];
    expect(latestBlockedTasks(events, tasks, 'c9')).toEqual([{ id: 't1', title: '卡一', reason: '最新原因' }]);
    // The guidance names the real recovery entries: the chain-level reopen and
    // the four card-level dispositions. Deleting the chain is not a recovery.
    expect(nextStepsFor('未知原因 xyz')).toContain('链已阻塞且系统无法自行恢复：在看板逐卡核对当前状态后恢复该链（链级恢复 = kanban_reopen_chain）。');
    expect(nextStepsFor('未知原因 xyz').join('\n')).not.toContain('删链重跑');
    expect(nextStepsFor('未知原因 xyz').join('\n')).not.toContain('events.jsonl');
    expect(nextStepsFor('... [stall-watchdog] ...').length).toBeGreaterThan(0);
  });
});
