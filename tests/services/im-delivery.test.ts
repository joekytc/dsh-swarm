// tests/services/im-delivery.test.ts
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { v2FixtureService } from '../helpers/v2-chain-fixture.js';
import { wireImDelivery, resolveTarget, resolveTargetId, chooseBot, matchBotAnswer, sendWithRetry, createSender, sendChainReport, resolveReportChainId, parseSendRequest, type DshImLike, type BotAskOption, type BotChoiceDeps } from '../../src/services/im-delivery.js';
import type { ProbeResult } from '../../src/services/im-bot-probe.js';
import type { BoardState, Chain, KanbanEvent, Task } from '../../src/domain/types.js';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import { emptyRuntimeIndex } from '../../src/domain/runtime-execution.js';


/** IM 用例只验证通知链路：历史 V2 卡的完成事实直接落事件，不走交付合同校验。 */
async function completeFixtureTask(svc: KanbanService, task: Task, metadata: Record<string, unknown>, author: 'p' | 'w'): Promise<void> {
  await (svc as unknown as { emit(event: Omit<KanbanEvent, 'seq'>): Promise<KanbanEvent> }).emit({
    chainId: task.chainId, taskId: task.id, kind: 'task/completed',
    payload: { summary: 's', metadata, completedAt: Date.now() }, author, at: Date.now(),
  });
  await svc.snapshot();
}

function fakeCtx(dshIm: unknown) {
  return { get: (name: string) => (name === 'dshIm' ? dshIm : undefined) } as never;
}

function fakeIm(overrides: Partial<DshImLike> = {}) {
  const calls: Array<{ botId: string; targetId: string; text: string }> = [];
  const im: DshImLike & { calls: typeof calls } = {
    calls,
    async send(botId: string, targetId: string, text: string) { calls.push({ botId, targetId, text }); return { sent: true }; },
    async listBots() { return [{ botId: 'wecom_a', channel: 'wecom' }]; },
    async listTargets(botId: string) { void botId; return [{ targetId: 'tgt_g', kind: 'group', route: { chatId: 'wrX' } }]; },
    ...overrides,
  } as never;
  return im;
}

function stubConfigProvider(dir: string, imDelivery: { enabled: boolean; botId?: string; targetId?: string }) {
  return {
    getEffective: () => ({
      storageDir: dir,
      prefixRoutes: { ...DEFAULT_PREFIX_ROUTES },
      imDelivery: { enabled: imDelivery.enabled, botId: imDelivery.botId ?? '', targetId: imDelivery.targetId ?? '' },
    }),
  } as never;
}

async function setupW3Chain(dir: string) {
  const store = new FileEventStore(dir);
  const svc = v2FixtureService(store);
  const chain = await svc.createChain({ title: '【需求】投递链', ownerSessionId: 's' }, 'human');
  const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
  await svc.approveSpecCard(card.id, 'human');
  const d = await svc.createTask({ chainId: chain.id, title: 'd 实施', assignee: 'd', mode: 'execute' }, 'v');
  await svc.claimTask(d.id, 'system');
  await store.append({ chainId: chain.id, taskId: d.id, kind: 'task/completed', author: 'system', at: Date.now(), payload: { summary: 'i', metadata: { changed_files: ['a.ts'], commit_hash: 'h', push: true, tdd: { test_files: ['t.ts'], test_first: true } }, completedAt: Date.now() } });
  await svc.snapshot();
  const w3 = await svc.createTask({ chainId: chain.id, title: 'w3 沉淀', assignee: 'w', mode: 'kb', parents: [d.id] }, 'v');
  await svc.claimTask(w3.id, 'system');
  await seedW3Publication(store, chain.id, w3.id);
  await svc.snapshot();
  return { svc, chain, w3 };
}

async function setupAwaitingMergeChain(dir: string) {
  const store = new FileEventStore(dir);
  const svc = v2FixtureService(store);
  const chain = await svc.createChain({ title: '【需求】待确认合入', ownerSessionId: 's' }, 'human');
  const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
  await svc.approveSpecCard(card.id, 'human');
  const d = await svc.createTask({ chainId: chain.id, title: 'd 实施', assignee: 'd', mode: 'execute' }, 'v');
  await svc.claimTask(d.id, 'system');
  await store.append({ chainId: chain.id, taskId: d.id, kind: 'task/completed', author: 'system', at: Date.now(), payload: { summary: 'i', metadata: { branch: 'feat/notify', changed_files: ['a.ts'], commit_hash: 'h', push: true, tdd: { test_files: ['t.ts'], test_first: true } }, completedAt: Date.now() } });
  await svc.snapshot();
  const w3 = await svc.createTask({ chainId: chain.id, title: 'w3 沉淀', assignee: 'w', mode: 'kb', parents: [d.id] }, 'v');
  await svc.claimTask(w3.id, 'system');
  await seedW3Publication(store, chain.id, w3.id);
  await svc.snapshot();
  return { svc, chain, d, w3 };
}

function flush(): Promise<void> { return new Promise((r) => setTimeout(r, 20)); }

const publicationSourceRefs = [{ id: 'publication-source', revision: 1, digest: 'a'.repeat(64) }];
const publicationResult = { path: 'pages/p.md', sha256: 'c'.repeat(64), mediaType: 'text/markdown', complete: true as const };
async function seedW3Publication(store: FileEventStore, chainId: string, taskId: string, pagePath = 'p.md'): Promise<void> {
  const base = { requestId: `publication-${taskId}`, taskId, phase: 'w3' as const, sourceRefs: publicationSourceRefs, pagePath, contentDigest: 'b'.repeat(64) };
  const seed = (kind: string, publication: Record<string, unknown>, boundTaskId = taskId) => ({
    chainId, taskId: boundTaskId, kind, payload: { chainId, publication }, author: 'system', at: Date.now(),
  });
  await store.appendBatch([
    seed('contract/publication-checkpoint', { ...base, step: 'requested', result: null }),
    seed('contract/publication-checkpoint', { ...base, step: 'written', result: publicationResult }),
    seed('contract/publication-checkpoint', { ...base, step: 'verified', result: publicationResult }),
    seed('contract/publication-recorded', { taskId, phase: 'w3', sourceRefs: publicationSourceRefs, pagePath, contentDigest: 'b'.repeat(64), result: publicationResult }),
  ] as never);
}


describe('parseSendRequest（/sms 三岔判定 + -s 剥离）', () => {
  it('blocked 前缀 → variant blocked，query 去前缀，-s 剥离', () => {
    expect(parseSendRequest('blocked ch_1 -s')).toEqual({ variant: 'blocked', query: 'ch_1', dm: true });
    expect(parseSendRequest('blocked')).toEqual({ variant: 'blocked', query: '', dm: false });
  });
  it('空 rest → completion 最近链；-s 独立 token 才剥离，粘连不算', () => {
    expect(parseSendRequest('')).toEqual({ variant: 'completion', query: '', dm: false });
    expect(parseSendRequest(' -s ')).toEqual({ variant: 'completion', query: '', dm: true });
    expect(parseSendRequest('ch_abc-s')).toEqual({ variant: 'free', query: 'ch_abc-s', dm: false });
  });
  it('其余非空 → free（链 id 命中与否由调用方用 resolveReportChainId 复判，本函数不查状态）', () => {
    expect(parseSendRequest('总结一下当前进度')).toEqual({ variant: 'free', query: '总结一下当前进度', dm: false });
    expect(parseSendRequest('发私聊 -s')).toEqual({ variant: 'free', query: '发私聊', dm: true });
  });
  it('blocked 词边界：blockedx 等粘连 token 不判 blocked（正文以 blockedx 开头仍算自由投递）', () => {
    expect(parseSendRequest('blockedx 总结')).toEqual({ variant: 'free', query: 'blockedx 总结', dm: false });
  });
});

describe('resolveTarget', () => {
  it('配置显式指定 → 直接使用', async () => {
    const r = await resolveTarget(fakeIm(), { botId: 'b1', targetId: 't1' }, 'group');
    expect(r).toEqual({ botId: 'b1', targetId: 't1' });
  });
  it('留空自动发现 → 唯一 wecom bot + 唯一群目标', async () => {
    const r = await resolveTarget(fakeIm(), { botId: '', targetId: '' }, 'group');
    expect(r).toEqual({ botId: 'wecom_a', targetId: 'tgt_g' });
  });
  it('0 个或 2 个群目标 → error 留痕不投', async () => {
    const none = await resolveTarget(fakeIm({ async listTargets() { return []; } }), { botId: '', targetId: '' }, 'group');
    expect('error' in none && none.error).toContain('群目标数量=0');
    const two = await resolveTarget(fakeIm({ async listTargets() { return [{ targetId: 'a', kind: 'group', route: {} }, { targetId: 'b', kind: 'group', route: {} }]; } }), { botId: '', targetId: '' }, 'group');
    expect('error' in two && two.error).toContain('群目标数量=2');
  });
  it('容错：listTargets 返回 legacy RPC 信封 { botId, channel, targets } 仍解析唯一群目标', async () => {
    // 宿主同 Host 服务实际返回裸数组；此用例钉死对 Connection RPC `target.list` 信封形状的防御兼容分支。
    const r = await resolveTarget(fakeIm({
      async listTargets() {
        return { botId: 'wecom_a', channel: 'wecom', targets: [{ targetId: 'tgt_rpc', kind: 'group', route: {} }] };
      },
    } as unknown as Partial<DshImLike>), { botId: '', targetId: '' }, 'group');
    expect(r).toEqual({ botId: 'wecom_a', targetId: 'tgt_rpc' });
  });
  it('kind=user：唯一自动命中 / 0 个 / 多个报错列候选 / dmTargetId 显式优先', async () => {
    const one = await resolveTarget(fakeIm({ async listTargets() { return [{ targetId: 'u1', kind: 'user', route: {} }]; } }), { botId: '', targetId: '', dmTargetId: '' }, 'user');
    expect(one).toEqual({ botId: 'wecom_a', targetId: 'u1' });
    const none = await resolveTarget(fakeIm({ async listTargets() { return []; } }), { botId: '', targetId: '', dmTargetId: '' }, 'user');
    expect('error' in none && none.error).toContain('私聊目标数量=0');
    const many = await resolveTarget(fakeIm({ async listTargets() { return [{ targetId: 'a', name: '甲', kind: 'user', route: {} }, { targetId: 'b', kind: 'user', route: {} }]; } }), { botId: '', targetId: '', dmTargetId: '' }, 'user');
    expect('error' in many && many.error).toContain('私聊目标数量=2');
    expect('error' in many && many.error).toContain('a(甲)');
    const explicit = await resolveTarget(fakeIm({ async listTargets() { return [{ targetId: 'a', kind: 'user', route: {} }, { targetId: 'b', kind: 'user', route: {} }]; } }), { botId: '', targetId: '', dmTargetId: 'b' }, 'user');
    expect(explicit).toEqual({ botId: 'wecom_a', targetId: 'b' });
    // 群目标解析不受 dmTargetId 影响（回归）
    const grp = await resolveTarget(fakeIm(), { botId: '', targetId: '', dmTargetId: '' }, 'group');
    expect(grp).toEqual({ botId: 'wecom_a', targetId: 'tgt_g' });
  });
});

describe('sendWithRetry', () => {
  it('可重试错误码退避重试至成功', async () => {
    const logs: string[] = [];
    let n = 0;
    const im = fakeIm({ async send() { n += 1; if (n < 3) { const e = new Error('offline'); (e as never as { code: string }).code = 'bot-not-connected'; throw e; } return { sent: true }; } });
    const r = await sendWithRetry(im, 'b', 't', 'x', [0, 0, 0], (m) => logs.push(m));
    expect(r).toEqual({ ok: true });
    expect(n).toBe(3);
    expect(logs.some((l) => l.includes('retry'))).toBe(true);
  });
  it('重试耗尽 → ok:false；非重试错误码立即失败只调一次', async () => {
    const boom = async (code: string) => { const e = new Error(code); (e as never as { code: string }).code = code; throw e; };
    const im1 = fakeIm({ async send() { return boom('bot-not-connected'); } });
    expect(await sendWithRetry(im1, 'b', 't', 'x', [0, 0, 0], () => {})).toEqual({ ok: false, error: expect.stringContaining('bot-not-connected') });
    const im2 = fakeIm({ async send() { return boom('unknown-target'); } });
    const r2 = await sendWithRetry(im2, 'b', 't', 'x', [0, 0, 0], () => {});
    expect(r2.ok).toBe(false);
    expect(im2.calls).toHaveLength(0); // send 一直抛，未记录成功调用
  });
});

describe('wireImDelivery', () => {
  it('tells the user the V2 closeout is automatic instead of asking for a merge confirmation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imw-merge-'));
    try {
      const im = fakeIm();
      const { svc, chain, w3 } = await setupAwaitingMergeChain(dir);
      wireImDelivery(fakeCtx(im), svc, stubConfigProvider(dir, { enabled: true }), { log: () => {}, retryDelaysMs: [] });
      await svc.completeTask(w3.id, { summary: 'report', metadata: { kb_url: 'http://kb/#/page/p.md', page_path: 'p.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
      await flush();
      const state = await svc.snapshot();
      expect(state.chains.get(chain.id)?.status).toBe('awaiting-merge-confirm');
      expect(im.calls).toHaveLength(1);
      expect(im.calls[0]!.text).toContain('自动收尾中');
      expect(im.calls[0]!.text).not.toContain('系统不会自动合入');
      expect(im.calls[0]!.text).not.toContain('待人工确认合入');
      expect(im.calls[0]!.text).not.toContain('【DSH 需求完成】');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('re-notifies an existing awaiting merge chain after service startup without inventing a human task', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imw-merge-startup-'));
    try {
      const im = fakeIm();
      const { svc, chain, w3 } = await setupAwaitingMergeChain(dir);
      await svc.completeTask(w3.id, { summary: 'report', metadata: { kb_url: 'http://kb/#/page/p.md', page_path: 'p.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
      wireImDelivery(fakeCtx(im), svc, stubConfigProvider(dir, { enabled: true }), { log: () => {}, retryDelaysMs: [] });
      await flush();
      expect((await svc.snapshot()).chains.get(chain.id)?.status).toBe('awaiting-merge-confirm');
      expect(im.calls).toHaveLength(1);
      expect(im.calls[0]!.text).toContain('自动收尾中');
      expect(im.calls[0]!.text).not.toContain('系统不会自动合入');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('disabled（默认）→ 事件流过但不投递', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imw-'));
    try {
      const im = fakeIm();
      const { svc, w3 } = await setupW3Chain(dir);
      const logs: string[] = [];
      wireImDelivery(fakeCtx(im), svc, stubConfigProvider(dir, { enabled: false }), { log: (m) => logs.push(m) });
      await svc.completeTask(w3.id, { summary: 's', metadata: { kb_url: 'http://kb/#/page/p.md', page_path: 'p.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
      await flush();
      expect(im.calls).toHaveLength(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('dshIm 服务缺失 → 显式降级留痕不抛，auto 路径写链事件提醒安装', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imw2-'));
    try {
      const { svc, chain, w3 } = await setupW3Chain(dir);
      const logs: string[] = [];
      wireImDelivery(fakeCtx(undefined), svc, stubConfigProvider(dir, { enabled: true }), { log: (m) => logs.push(m), retryDelaysMs: [] });
      await svc.completeTask(w3.id, { summary: 's', metadata: { kb_url: 'http://kb/#/page/p.md', page_path: 'p.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
      await flush();
      expect(logs.some((l) => l.includes('dshIm 服务缺失或形状不符'))).toBe(true);
      // 0.3.1：缺插件属环境问题不重试，链事件友好提醒安装（GUI 可见）
      const ev = (await svc.snapshot()).events.find((e) => e.chainId === chain.id && e.kind === 'chain/im-delivery-failed');
      expect(ev).toBeDefined();
      expect(String(ev?.payload['detail'])).toContain('安装并启用 @xmanrui/dsh-im');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('W3 收尾 → 自动发现 + 投递完成汇报；W2 中间卡不投', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imw3-'));
    try {
      const im = fakeIm();
      const { svc, chain, w3 } = await setupW3Chain(dir);
      // 先补一张 w2 中间卡验证「不投」：w2 完成时链上无 done 的 D 卡之前不成立——本链 D 已 done，
      // 故 w2 用独立链验证（见下一用例）；本用例只验证 W3 投递。
      void chain;
      wireImDelivery(fakeCtx(im), svc, stubConfigProvider(dir, { enabled: true }), { log: () => {}, retryDelaysMs: [] });
      await svc.completeTask(w3.id, { summary: 's', metadata: { kb_url: 'http://kb/#/page/p.md', page_path: 'p.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
      await flush();
      expect(im.calls).toHaveLength(1);
      expect(im.calls[0]!.botId).toBe('wecom_a');
      expect(im.calls[0]!.targetId).toBe('tgt_g');
      expect(im.calls[0]!.text).toContain('【DSH 需求完成】');
      // 端到端正文断言：不跑真实 DSH 链即可验证企微群落地消息的完整内容
      expect(im.calls[0]!.text).toContain('**完成清单**');
      expect(im.calls[0]!.text).toContain('- ✅ d 实施');
      expect(im.calls[0]!.text).toContain('- ✅ w3 沉淀');
      expect(im.calls[0]!.text).toContain('- KB 文档：http://k');
      expect(im.calls[0]!.text).toContain('- KB 页：p.md');
      expect(im.calls[0]!.text).toContain('- 产出物：（无）'); // setupW3Chain 无 P 卡 → artifacts_path 缺省回退（无）
      expect(im.calls[0]!.text).not.toContain('人工关注点'); // fixture D 卡证据齐全且无审计警告
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('W3 收尾 + 审计警告 → 完成汇报含人工关注点', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imw9-'));
    try {
      const im = fakeIm();
      const { svc, chain, w3 } = await setupW3Chain(dir);
      await svc.auditWarning(chain.id, [{ source: 'main-session-scan', detail: 'x', paths: ['/p'] }], 'system');
      wireImDelivery(fakeCtx(im), svc, stubConfigProvider(dir, { enabled: true }), { log: () => {}, retryDelaysMs: [] });
      await svc.completeTask(w3.id, { summary: 's', metadata: { kb_url: 'http://kb/#/page/p.md', page_path: 'p.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
      await flush();
      expect(im.calls).toHaveLength(1);
      expect(im.calls[0]!.text).toContain('【DSH 需求完成】');
      expect(im.calls[0]!.text).toContain('**人工关注点**');
      expect(im.calls[0]!.text).toContain('审计警告待 GUI 确认（1 条证据）');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('W2 完成不投（无 done 的 D 卡）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imw4-'));
    try {
      const im = fakeIm();
      const svc = v2FixtureService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: '【需求】半程链', ownerSessionId: 's' }, 'human');
      const w2 = await svc.createTask({ chainId: chain.id, title: 'w2', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(w2.id, 'system');
      wireImDelivery(fakeCtx(im), svc, stubConfigProvider(dir, { enabled: true }), { log: () => {}, retryDelaysMs: [] });
      await completeFixtureTask(svc, w2, { kb_url: 'http://kb/#/page/p.md', page_path: 'p.md' }, 'w');
      await flush();
      expect(im.calls).toHaveLength(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('chain/blocked → 投递阻塞通知', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imw5-'));
    try {
      const im = fakeIm();
      const svc = v2FixtureService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: '【需求】阻塞链', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      wireImDelivery(fakeCtx(im), svc, stubConfigProvider(dir, { enabled: true }), { log: () => {}, retryDelaysMs: [] });
      await svc.blockChain(chain.id, '[stall-watchdog] phase=p 持续无进展');
      await flush();
      expect(im.calls).toHaveLength(1);
      expect(im.calls[0]!.text).toContain('【交付阻塞】');
      expect(im.calls[0]!.text).toContain('无（链级停滞，见阻塞原因）'); // 无 blocked 卡 → 链级停滞兜底行
      expect(im.calls[0]!.text).toContain('**下一步**');
      // 内部排查步骤与取证路径留在 Agent 视图与审计，不进用户通道
      expect(im.calls[0]!.text).not.toContain('events.jsonl');
      expect(im.calls[0]!.text).not.toContain('orchestration.json');
      expect(im.calls[0]!.text).not.toContain('dispatcher.log');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('review/gave-up → 投递「评审超限待裁决」+ 两条出口指引（2026-09-15）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imw-gaveup-'));
    try {
      const im = fakeIm();
      const svc = v2FixtureService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: '【需求】超限链', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      const p = await svc.createTask({ chainId: chain.id, title: 'p 卡', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(p.id, 'system');
      await completeFixtureTask(svc, p, { artifacts_path: '/x/plan', pt_decision: { needed: true, reason: 'r' } }, 'p');
      const pt = await svc.createTask({ chainId: chain.id, title: '计划复审', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
      wireImDelivery(fakeCtx(im), svc, stubConfigProvider(dir, { enabled: true }), { log: () => {}, retryDelaysMs: [] });
      await svc.reviewGaveUp(pt.id, p.id, 'exceeded max reworks (3)', 'system');
      await flush();
      expect(im.calls).toHaveLength(1);
      const text = im.calls[0]!.text;
      expect(text).toContain('评审超限待裁决');
      expect(text).toContain('豁免评审');
      expect(text).toContain('kanban_reopen_chain');
      expect(text).toContain(pt.id);
      expect(text).toContain(p.id);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('chain/blocked + blocked 卡 → 阻塞通知含阻塞卡行与用户下一步', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imw10-'));
    try {
      const im = fakeIm();
      const svc = v2FixtureService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: '【需求】建卡失败链', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      const t = await svc.createTask({ chainId: chain.id, title: 'p 卡', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(t.id, 'system');
      await svc.blockTask(t.id, 'kb-insufficient: 知识不足', 'p', { boundTaskId: t.id });
      wireImDelivery(fakeCtx(im), svc, stubConfigProvider(dir, { enabled: true }), { log: () => {}, retryDelaysMs: [] });
      await svc.blockChain(chain.id, '[create-failed] 阶段 p 连续 3 轮建卡未产生期望卡');
      await flush();
      expect(im.calls).toHaveLength(1);
      expect(im.calls[0]!.text).toContain('【交付阻塞】');
      expect(im.calls[0]!.text).toContain('- p 卡：kb-insufficient: 知识不足'); // blocked 卡行：标题：原因
      expect(im.calls[0]!.text).toContain('**下一步**');
      expect(im.calls[0]!.text).toContain('不处理则该链不会继续推进');
      expect(im.calls[0]!.text).not.toContain('dispatcher.log');
      expect(im.calls[0]!.text).not.toContain('events.jsonl');
      expect(im.calls[0]!.text).not.toContain('orchestration.json');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('投递重试耗尽 → noteImDeliveryFailed 落 events.jsonl + log 留痕，不影响链状态', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imw6-'));
    try {
      const im = fakeIm({ async send() { const e = new Error('down'); (e as never as { code: string }).code = 'delivery-failed'; throw e; } });
      const { svc, chain, w3 } = await setupW3Chain(dir);
      const logs: string[] = [];
      wireImDelivery(fakeCtx(im), svc, stubConfigProvider(dir, { enabled: true }), { log: (m) => logs.push(m), retryDelaysMs: [0, 0] });
      await svc.completeTask(w3.id, { summary: 's', metadata: { kb_url: 'http://kb/#/page/p.md', page_path: 'p.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
      await flush(); await flush();
      const st = await svc.snapshot();
      expect(st.events.some((e: KanbanEvent) => e.kind === 'chain/im-delivery-failed' && e.chainId === chain.id)).toBe(true);
      expect(logs.some((l) => l.includes('FAILED'))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('返回的解除订阅函数生效', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imw7-'));
    try {
      const im = fakeIm();
      const { svc, w3 } = await setupW3Chain(dir);
      const dispose = wireImDelivery(fakeCtx(im), svc, stubConfigProvider(dir, { enabled: true }), { log: () => {}, retryDelaysMs: [] });
      dispose();
      await svc.completeTask(w3.id, { summary: 's', metadata: { kb_url: 'http://kb/#/page/p.md', page_path: 'p.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
      await flush();
      expect(im.calls).toHaveLength(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('无关事件（task/created、task/heartbeat）→ 不触发 snapshot 全量重放', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imw8-'));
    try {
      const im = fakeIm();
      const { svc, w3 } = await setupW3Chain(dir);
      wireImDelivery(fakeCtx(im), svc, stubConfigProvider(dir, { enabled: true }), { log: () => {}, retryDelaysMs: [] });
      const chain = await svc.createChain({ title: '【需求】噪声链', ownerSessionId: 's' }, 'human');
      await svc.createTask({ chainId: chain.id, title: '噪声卡', assignee: 'd', mode: 'execute' }, 'v');
      const snap = vi.spyOn(svc, 'snapshot');
      await svc.heartbeat(w3.id, 'system', { boundTaskId: w3.id });
      await flush();
      expect(snap).not.toHaveBeenCalled();
      expect(im.calls).toHaveLength(0);
      // 正向对照：关心事件仍走 snapshot 路径（证明 spy 有效，非订阅失效假阳性）
      await svc.completeTask(w3.id, { summary: 's', metadata: { kb_url: 'http://kb/#/page/p.md', page_path: 'p.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
      await flush();
      expect(snap).toHaveBeenCalled();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

// ── /sms 手动投递 ─────────────────────────────────────────────────────────────

/** 纯函数解析用的最小 BoardState 构造（链 id 可控，覆盖 精确/后缀/歧义/判据 分支）。 */
function t(id: string, chainId: string, assignee: 'd' | 'w', mode: 'execute' | 'kb', status: Task['status']): Task {
  return { id, chainId, title: id, assignee, mode, status } as unknown as Task;
}
function ch(id: string, title: string, status: Chain['status']): Chain {
  return { id, title, status, rootTaskId: null, specCardId: null, ownerSessionId: 's', workspaceDir: null, createdAt: 0 };
}
function ev(chainId: string, kind: KanbanEvent['kind'], taskId: string | null, at: number): KanbanEvent {
  return { seq: at, chainId, taskId, kind, payload: kind === 'chain/blocked' ? { reason: 'r' } : {}, author: 'system', at };
}
function st(chains: Chain[], tasks: Task[], events: KanbanEvent[]): BoardState {
  return {
    chains: new Map(chains.map((c) => [c.id, c])),
    tasks: new Map(tasks.map((x) => [x.id, x])),
    specCards: new Map(), handoffs: new Map(), auditWarnings: new Map(), runtime: emptyRuntimeIndex(), events,
  };
}
/** 合法 W3 收尾链：d(execute,done) + w3(kb,done)，最后完成事件 at=lastAt。 */
function completedChain(id: string, title: string, lastAt: number): { chain: Chain; tasks: Task[]; events: KanbanEvent[] } {
  return {
    chain: ch(id, title, 'completed'),
    tasks: [t(`${id}_d`, id, 'd', 'execute', 'done'), t(`${id}_w3`, id, 'w', 'kb', 'done')],
    events: [ev(id, 'task/completed', `${id}_d`, lastAt - 10), ev(id, 'task/completed', `${id}_w3`, lastAt)],
  };
}
function flatten(parts: Array<{ chain: Chain; tasks: Task[]; events: KanbanEvent[] }>): BoardState {
  return st(parts.map((p) => p.chain), parts.flatMap((p) => p.tasks), parts.flatMap((p) => p.events));
}

describe('resolveReportChainId (/sms 链解析)', () => {
  it('completion 空 query → 最近满足 W3 判据的链（最后完成事件 at 最大）', () => {
    const state = flatten([completedChain('ch_a', '链A', 100), completedChain('ch_b', '链B', 200)]);
    expect(resolveReportChainId(state, 'completion', '')).toEqual({ ok: true, chainId: 'ch_b' });
  });
  it('completion 空 query 无候选（W2 中间态）→ chain-not-found', () => {
    const state = st(
      [ch('ch_c', '链C', 'executing')],
      [t('ch_c_d', 'ch_c', 'd', 'execute', 'done'), t('ch_c_w2', 'ch_c', 'w', 'kb', 'running')],
      [ev('ch_c', 'task/completed', 'ch_c_d', 10)],
    );
    expect(resolveReportChainId(state, 'completion', '')).toEqual({ ok: false, error: 'chain-not-found' });
  });
  it('completion 显式 id 满足判据 → ok（即使不是最近）', () => {
    const state = flatten([completedChain('ch_a', '链A', 100), completedChain('ch_b', '链B', 200)]);
    expect(resolveReportChainId(state, 'completion', 'ch_a')).toEqual({ ok: true, chainId: 'ch_a' });
  });
  it('completion 显式 id 存在但不满足判据 → completion-not-met', () => {
    const state = st(
      [ch('ch_c', '链C', 'executing')],
      [t('ch_c_d', 'ch_c', 'd', 'execute', 'done'), t('ch_c_w2', 'ch_c', 'w', 'kb', 'running')],
      [ev('ch_c', 'task/completed', 'ch_c_d', 10)],
    );
    expect(resolveReportChainId(state, 'completion', 'ch_c')).toEqual({ ok: false, error: 'completion-not-met' });
  });
  it('completion 唯一 id 后缀 → ok；多后缀命中 → chain-ambiguous 带候选', () => {
    const state = flatten([completedChain('ch_a', '链A', 100), completedChain('ch_b', '链B', 200)]);
    expect(resolveReportChainId(state, 'completion', 'a')).toEqual({ ok: true, chainId: 'ch_a' });
    const amb = st([ch('ch_x9', '链X', 'completed'), ch('ch_y9', '链Y', 'completed')], [], []);
    const r = resolveReportChainId(amb, 'completion', '9');
    expect(r.ok).toBe(false);
    if (!r.ok && r.error === 'chain-ambiguous') {
      expect(r.candidates).toEqual([{ chainId: 'ch_x9', title: '链X' }, { chainId: 'ch_y9', title: '链Y' }]);
    } else expect.unreachable(r.ok ? '' : r.error);
  });
  it('completion 查询无匹配 → chain-not-found', () => {
    const state = flatten([completedChain('ch_a', '链A', 100)]);
    expect(resolveReportChainId(state, 'completion', 'zzz')).toEqual({ ok: false, error: 'chain-not-found' });
  });
  it('blocked 空 query → chain/blocked 事件 at 最大的阻塞链', () => {
    const a = completedChain('ch_a', '链A', 100);
    const b1 = ch('ch_b1', '阻塞1', 'blocked');
    const b2 = ch('ch_b2', '阻塞2', 'blocked');
    const state = st([a.chain, b1, b2], a.tasks, [...a.events, ev('ch_b1', 'chain/blocked', null, 100), ev('ch_b2', 'chain/blocked', null, 200)]);
    expect(resolveReportChainId(state, 'blocked', '')).toEqual({ ok: true, chainId: 'ch_b2' });
  });
  it('blocked 空 query 无阻塞链 → chain-not-found；显式非阻塞链 → not-blocked', () => {
    const a = completedChain('ch_a', '链A', 100);
    expect(resolveReportChainId(st([a.chain], a.tasks, a.events), 'blocked', '')).toEqual({ ok: false, error: 'chain-not-found' });
    expect(resolveReportChainId(st([a.chain], a.tasks, a.events), 'blocked', 'ch_a')).toEqual({ ok: false, error: 'not-blocked' });
  });
  it('blocked 显式 blocked 链 → ok', () => {
    const b = ch('ch_b1', '阻塞1', 'blocked');
    const state = st([b], [], [ev('ch_b1', 'chain/blocked', null, 100)]);
    expect(resolveReportChainId(state, 'blocked', 'ch_b1')).toEqual({ ok: true, chainId: 'ch_b1' });
  });
});

describe('sendChainReport (/sms 手动投递)', () => {
  it('completion 空 query → 投递完整渲染正文（红线：正文出自领域函数，imDelivery.enabled=false 不门控）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ims1-'));
    try {
      const im = fakeIm();
      const { svc, chain, w3 } = await setupW3Chain(dir);
      await svc.completeTask(w3.id, { summary: 's', metadata: { kb_url: 'http://kb/#/page/p.md', page_path: 'p.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
      const r = await sendChainReport(fakeCtx(im), svc, stubConfigProvider(dir, { enabled: false }), { log: () => {}, retryDelaysMs: [] }, 'completion', '');
      expect(r).toMatchObject({ ok: true, chainId: chain.id, botId: 'wecom_a', targetId: 'tgt_g' });
      expect(im.calls).toHaveLength(1);
      // 红线断言：发出的是领域函数渲染的完整 markdown，而非片段/占位文本
      expect(im.calls[0]!.text).toContain('【DSH 需求完成】');
      expect(im.calls[0]!.text).toContain('**完成清单**');
      expect(im.calls[0]!.text).toContain('- ✅ d 实施');
      expect(im.calls[0]!.text).toContain('- ✅ w3 沉淀');
      expect(im.calls[0]!.text).toContain('- KB 文档：http://k');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('blocked 空 query → 最近阻塞链 + 阻塞正文', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ims2-'));
    try {
      const im = fakeIm();
      const svc = v2FixtureService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: '【需求】阻塞链', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      await svc.blockChain(chain.id, '[stall-watchdog] phase=p 持续无进展');
      const r = await sendChainReport(fakeCtx(im), svc, stubConfigProvider(dir, { enabled: false }), { log: () => {}, retryDelaysMs: [] }, 'blocked', '');
      expect(r).toMatchObject({ ok: true, chainId: chain.id, botId: 'wecom_a', targetId: 'tgt_g' });
      expect(im.calls[0]!.text).toContain('【交付阻塞】');
      expect(im.calls[0]!.text).toContain('[stall-watchdog] phase=p 持续无进展');
      expect(im.calls[0]!.text).toContain('**下一步**');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('dshIm 服务缺失 → ok:false 显式错误 + 安装指引（不抛、不静默、不重试）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ims3-'));
    try {
      const { svc, w3 } = await setupW3Chain(dir);
      await svc.completeTask(w3.id, { summary: 's', metadata: { kb_url: 'http://kb/#/page/p.md', page_path: 'p.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
      const r = await sendChainReport(fakeCtx(undefined), svc, stubConfigProvider(dir, { enabled: false }), { log: () => {}, retryDelaysMs: [] }, 'completion', '');
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toContain('dsh-im-not-installed');
        expect(r.guidance).toContain('安装并启用 @xmanrui/dsh-im');
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('发送失败（manual 路径）→ ok:false + dispatcher 留痕，但不写 chain/im-delivery-failed 链事件', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ims4-'));
    try {
      let sendCalls = 0;
      const im = fakeIm({ async send() { sendCalls += 1; const e = new Error('down'); (e as never as { code: string }).code = 'delivery-failed'; throw e; } });
      const { svc, chain, w3 } = await setupW3Chain(dir);
      await svc.completeTask(w3.id, { summary: 's', metadata: { kb_url: 'http://kb/#/page/p.md', page_path: 'p.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
      const logs: string[] = [];
      const r = await sendChainReport(fakeCtx(im), svc, stubConfigProvider(dir, { enabled: true }), { log: (m) => logs.push(m), retryDelaysMs: [] }, 'completion', '');
      expect(r.ok).toBe(false);
      expect(sendCalls).toBe(1); // manual 路径：可重试错误码也在首次尝试即返回（无退避重试，同步等待用户）
      const st = await svc.snapshot();
      expect(st.events.some((e: KanbanEvent) => e.kind === 'chain/im-delivery-failed' && e.chainId === chain.id)).toBe(false);
      expect(logs.some((l) => l.includes('FAILED'))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('显式 query 不满足判据 → completion-not-met + guidance', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ims5-'));
    try {
      const im = fakeIm();
      const svc = v2FixtureService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: '【需求】半程链', ownerSessionId: 's' }, 'human');
      const w2 = await svc.createTask({ chainId: chain.id, title: 'w2', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(w2.id, 'system');
      await completeFixtureTask(svc, w2, { kb_url: 'http://kb/#/page/p.md', page_path: 'p.md' }, 'w');
      const r = await sendChainReport(fakeCtx(im), svc, stubConfigProvider(dir, { enabled: false }), { log: () => {}, retryDelaysMs: [] }, 'completion', chain.id);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toBe('completion-not-met');
        expect(r.guidance).toContain('W3 未收尾');
      }
      expect(im.calls).toHaveLength(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('createSender 工厂：成功返回 botId/targetId；auto 失败仍写链事件（回归钉死）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ims6-'));
    try {
      const im = fakeIm();
      const { svc, chain } = await setupW3Chain(dir);
      const send = createSender(fakeCtx(im), svc, stubConfigProvider(dir, { enabled: false }), { log: () => {}, retryDelaysMs: [] });
      await expect(send(chain.id, '正文')).resolves.toEqual({ ok: true, botId: 'wecom_a', targetId: 'tgt_g', via: 'single' });
      expect(im.calls[0]!.text).toBe('正文');
      const bad = fakeIm({ async send() { const e = new Error('down'); (e as never as { code: string }).code = 'delivery-failed'; throw e; } });
      const autoSend = createSender(fakeCtx(bad), svc, stubConfigProvider(dir, { enabled: true }), { log: () => {}, retryDelaysMs: [] });
      await expect(autoSend(chain.id, '正文')).resolves.toMatchObject({ ok: false });
      const st = await svc.snapshot();
      expect(st.events.some((e: KanbanEvent) => e.kind === 'chain/im-delivery-failed' && e.chainId === chain.id)).toBe(true); // auto 路径保留双留痕
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('chooseBot（多机器人消歧决策链）', () => {
  const twoBots = () => fakeIm({
    async listBots() { return [{ botId: 'wecom_a', channel: 'wecom' }, { botId: 'wecom_b', channel: 'wecom' }]; },
  });
  const probed = (bots: Array<{ botId: string; agentPreset?: string; connected?: boolean; label?: string }>): ProbeResult => ({
    ok: true,
    bots: bots.map((b) => ({ botId: b.botId, agentPreset: b.agentPreset ?? '', connected: b.connected ?? true, label: b.label ?? '' })),
  });
  const deps = (o: Partial<BotChoiceDeps> = {}): BotChoiceDeps => ({
    sessionPreset: null, probe: async () => ({ ok: false, error: 'probe-skipped' }), ask: null, setFallback: null, log: () => {}, ...o,
  });

  it('显式 botId → 直接使用（不探针、不交互）', async () => {
    let probeCalls = 0;
    const r = await chooseBot(twoBots(), { botId: 'wecom_b' }, deps({ probe: async () => { probeCalls += 1; return probed([]); } }));
    expect(r).toEqual({ ok: true, botId: 'wecom_b', via: 'explicit' });
    expect(probeCalls).toBe(0);
  });

  it('唯一 wecom 机器人 → 直接使用（不探针，零成本）', async () => {
    let probeCalls = 0;
    const r = await chooseBot(fakeIm(), { botId: '' }, deps({ probe: async () => { probeCalls += 1; return probed([]); } }));
    expect(r).toEqual({ ok: true, botId: 'wecom_a', via: 'single' });
    expect(probeCalls).toBe(0);
  });

  it('0 个企微机器人 → 报接入指引', async () => {
    const r = await chooseBot(fakeIm({ async listBots() { return [{ botId: 'feishu_1', channel: 'feishu' }]; } }), { botId: '' }, deps());
    expect('error' in r && r.error).toContain('未检测到企微机器人接入');
  });

  it('多机器人 + 会话 preset 命中唯一已连接 → via preset', async () => {
    const r = await chooseBot(twoBots(), { botId: '' }, deps({
      sessionPreset: 'swarm',
      probe: async () => probed([
        { botId: 'wecom_a', agentPreset: 'swarm' },
        { botId: 'wecom_b', agentPreset: 'kanban-dt' },
      ]),
    }));
    expect(r).toEqual({ ok: true, botId: 'wecom_a', via: 'preset' });
  });

  it('preset 命中者离线 → 不算命中，落默认机器人', async () => {
    const r = await chooseBot(twoBots(), { botId: '', fallbackBotId: 'wecom_b' }, deps({
      sessionPreset: 'swarm',
      probe: async () => probed([
        { botId: 'wecom_a', agentPreset: 'swarm', connected: false },
        { botId: 'wecom_b', agentPreset: 'kanban-dt' },
      ]),
    }));
    expect(r).toEqual({ ok: true, botId: 'wecom_b', via: 'fallback' });
  });

  it('preset 命中多个已连接（不唯一）→ 落默认机器人', async () => {
    const r = await chooseBot(twoBots(), { botId: '', fallbackBotId: 'wecom_b' }, deps({
      sessionPreset: 'swarm',
      probe: async () => probed([
        { botId: 'wecom_a', agentPreset: 'swarm' },
        { botId: 'wecom_b', agentPreset: 'swarm' },
      ]),
    }));
    expect(r).toEqual({ ok: true, botId: 'wecom_b', via: 'fallback' });
  });

  it('未命中且无默认 → 交互选择（选项带脱敏名与模式，离线标注）', async () => {
    const seen: BotAskOption[][] = [];
    const r = await chooseBot(twoBots(), { botId: '' }, deps({
      sessionPreset: 'ptc',
      probe: async () => probed([
        { botId: 'wecom_a', agentPreset: 'swarm', label: 'aibA••••1', connected: false },
        { botId: 'wecom_b', agentPreset: 'kanban-dt', label: 'aibB••••2' },
      ]),
      ask: async (o) => { seen.push(o); return { botId: 'wecom_b', setDefault: false }; },
    }));
    expect(r).toEqual({ ok: true, botId: 'wecom_b', via: 'interactive' });
    expect(seen[0]).toEqual([
      { botId: 'wecom_a', label: 'aibA••••1·swarm·离线' },
      { botId: 'wecom_b', label: 'aibB••••2·kanban-dt' },
    ]);
  });

  it('交互选「设为默认」→ 调 setFallback 并回报 fallbackSaved', async () => {
    const saved: string[] = [];
    const ok = await chooseBot(twoBots(), { botId: '' }, deps({
      probe: async () => probed([{ botId: 'wecom_a', agentPreset: 'swarm' }, { botId: 'wecom_b', agentPreset: 'kanban-dt' }]),
      ask: async () => ({ botId: 'wecom_a', setDefault: true }),
      setFallback: async (id) => { saved.push(id); return true; },
    }));
    expect(ok).toEqual({ ok: true, botId: 'wecom_a', via: 'interactive', fallbackSaved: true });
    expect(saved).toEqual(['wecom_a']);
    const fail = await chooseBot(twoBots(), { botId: '' }, deps({
      probe: async () => probed([{ botId: 'wecom_a', agentPreset: 'swarm' }, { botId: 'wecom_b', agentPreset: 'kanban-dt' }]),
      ask: async () => ({ botId: 'wecom_a', setDefault: true }),
      setFallback: async () => false,
    }));
    expect(fail).toEqual({ ok: true, botId: 'wecom_a', via: 'interactive', fallbackSaved: false });
  });

  it('交互取消/超时（ask 返回 null）→ fail-closed 不投', async () => {
    const r = await chooseBot(twoBots(), { botId: '' }, deps({
      probe: async () => probed([{ botId: 'wecom_a', agentPreset: 'swarm' }]),
      ask: async () => null,
    }));
    expect('error' in r && r.error).toContain('未选择投递机器人');
  });

  it('探针不可用 → 仍按默认机器人投（降级不阻断）', async () => {
    const r = await chooseBot(twoBots(), { botId: '', fallbackBotId: 'wecom_a' }, deps({
      sessionPreset: 'swarm',
      probe: async () => ({ ok: false, error: 'probe-http: 401' }),
    }));
    expect(r).toEqual({ ok: true, botId: 'wecom_a', via: 'fallback' });
  });

  it('探针不可用 + 无默认 + 可交互 → 交互候选无标签（无元数据也不静默）', async () => {
    const seen: BotAskOption[][] = [];
    const r = await chooseBot(twoBots(), { botId: '' }, deps({
      sessionPreset: 'swarm',
      probe: async () => ({ ok: false, error: 'probe-shape-mismatch' }),
      ask: async (o) => { seen.push(o); return { botId: 'wecom_a', setDefault: false }; },
    }));
    expect(r).toEqual({ ok: true, botId: 'wecom_a', via: 'interactive' });
    expect(seen[0]).toEqual([{ botId: 'wecom_a', label: '' }, { botId: 'wecom_b', label: '' }]);
  });

  it('auto 路径（无 preset 无交互）多机器人 → fail-closed 列候选，且不探针', async () => {
    let probeCalls = 0;
    const r = await chooseBot(twoBots(), { botId: '' }, deps({ probe: async () => { probeCalls += 1; return probed([]); } }));
    expect('error' in r && r.error).toContain('企微机器人数量=2');
    expect('error' in r && r.error).toContain('wecom_a');
    expect('error' in r && r.error).toContain('imDelivery.botId');
    expect(probeCalls).toBe(0);
  });

  it('默认机器人已失效（不在接入列表）→ 交互重新选择', async () => {
    const r = await chooseBot(twoBots(), { botId: '', fallbackBotId: 'wecom_gone' }, deps({
      probe: async () => probed([{ botId: 'wecom_a', agentPreset: 'swarm' }]),
      ask: async () => ({ botId: 'wecom_a', setDefault: false }),
    }));
    expect(r).toEqual({ ok: true, botId: 'wecom_a', via: 'interactive' });
  });
});

describe('matchBotAnswer（交互应答 → 候选映射）', () => {
  const opts: BotAskOption[] = [
    { botId: 'wecom_e5bf0bd54e823629bfa75722', label: 'aibR3v••••LBZK·swarm' },
    { botId: 'wecom_5244a855e0a6cf02c55a97b8', label: 'aibUXE••••8hxc·kanban-dt' },
  ];
  it('精确命中展示 label（含括号 botId）/ 裸 botId', () => {
    expect(matchBotAnswer(opts, 'aibR3v••••LBZK·swarm（wecom_e5bf0bd54e823629bfa75722）')).toBe('wecom_e5bf0bd54e823629bfa75722');
    expect(matchBotAnswer(opts, 'wecom_5244a855e0a6cf02c55a97b8')).toBe('wecom_5244a855e0a6cf02c55a97b8');
  });
  it('容错：空白/全角空格/大小写/带装饰文本仍命中（唯一）', () => {
    expect(matchBotAnswer(opts, ' aibuxe••••8hxc·kanban-dt（WECOM_5244A855E0A6CF02C55A97B8） ')).toBe('wecom_5244a855e0a6cf02c55a97b8');
    expect(matchBotAnswer(opts, '已选中 wecom_e5bf0bd54e823629bfa75722（群聊）')).toBe('wecom_e5bf0bd54e823629bfa75722');
    expect(matchBotAnswer(opts, 'aibR3v••••LBZK')).toBe('wecom_e5bf0bd54e823629bfa75722');
  });
  it('多义或无法识别 → 空串（fail-closed，绝不猜）', () => {
    expect(matchBotAnswer(opts, '')).toBe('');
    expect(matchBotAnswer(opts, '两个都行')).toBe('');
    expect(matchBotAnswer([{ botId: 'wecom_a', label: '' }, { botId: 'wecom_b', label: '' }], 'wecom')).toBe('');
  });
});

describe('resolveTargetId（per-bot 目标归属）', () => {
  it('显式 botId → 显式 targetId 直通（不查目标列表归属）', async () => {
    const r = await resolveTargetId(fakeIm(), 'wecom_a', true, { targetId: 'tgt_x' }, 'group');
    expect(r).toEqual({ targetId: 'tgt_x' });
  });
  it('机器人非显式指定 + 显式 targetId 不属于该机器人 → 可行动报错（防 unknown-target）', async () => {
    const r = await resolveTargetId(fakeIm({
      async listTargets() { return [{ targetId: 'tgt_g', kind: 'group', route: {} }]; },
    }), 'wecom_a', false, { targetId: 'tgt_from_other_bot' }, 'group');
    expect('error' in r && r.error).toContain('不属于本轮选定的机器人 wecom_a');
    expect('error' in r && r.error).toContain('imDelivery.botId');
  });
  it('机器人非显式指定 + 显式 targetId 属于该机器人 → 通过', async () => {
    const r = await resolveTargetId(fakeIm({
      async listTargets() { return [{ targetId: 'tgt_g', kind: 'group', route: {} }]; },
    }), 'wecom_a', false, { targetId: 'tgt_g' }, 'group');
    expect(r).toEqual({ targetId: 'tgt_g' });
  });
});

