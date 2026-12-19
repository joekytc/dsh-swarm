import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { syncKbLinks } from '../../src/wiki/kb-linkage.js';
import { LocalWikiClient } from '../../src/wiki/local-kb-client.js';
import type { WikiVaultClient } from '../../src/wiki/wiki-vault-client.js';
import type { BoardState } from '../../src/domain/types.js';
import { v2FixtureService } from '../helpers/v2-chain-fixture.js';

function makeState(_chainId: string) {
  const store = new FileEventStore(mkdtempSync(join(tmpdir(), 'kbl-')));
  const svc = v2FixtureService(store);
  return { store, svc };
}

async function completeHistoricalTask(svc: KanbanService, taskId: string, handoff: {
  summary: string; metadata: Record<string, unknown>; completedAt: number;
}): Promise<void> {
  const state = svc.snapshotSync();
  const task = state.tasks.get(taskId)!;
  const store = (svc as unknown as { store: FileEventStore }).store;
  await store.append({ chainId: task.chainId, taskId, kind: 'task/completed', payload: handoff, author: 'system', at: Date.now() });
  await svc.snapshot();
}

async function completedW2Fixture() {
  const { svc } = makeState('x');
  const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
  const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
  await svc.addSpecCardAttachment(card.id, { name: '清单', kind: 'kb', ref: 'projects/ws/checklists/req.md' }, 'v');
  const w2 = await svc.createTask({ chainId: chain.id, title: 'w2', assignee: 'w', mode: 'kb', parents: [] }, 'v');
  await svc.claimTask(w2.id, 'system');
  await completeHistoricalTask(svc, w2.id, {
    summary: 's',
    metadata: { kb_url: 'http://x/#/page/projects/ws/ch_x/t_1.md', page_path: 'projects/ws/ch_x/t_1.md' },
    completedAt: Date.now(),
  });
  return { svc, w2 };
}

function memoryWiki(initial: Record<string, string> = {}) {
  const pages = new Map(Object.entries(initial));
  const reads: string[] = [];
  const writes: Array<{ path: string; content: string }> = [];
  const wiki = {
    read: vi.fn(async (pagePath: string) => {
      reads.push(pagePath);
      const rawMd = pages.get(pagePath);
      if (rawMd === undefined) throw new Error('404');
      return { path: pagePath, rawMd };
    }),
    write: vi.fn(async (pagePath: string, content: string) => {
      writes.push({ path: pagePath, content });
      pages.set(pagePath, content);
      return { path: pagePath };
    }),
  } as unknown as WikiVaultClient;
  return { wiki, pages, reads, writes };
}

function sealedPublication(state: BoardState, taskId: string) {
  return {
    ...state,
    contracts: {
      ...state.contracts!,
      publications: new Map([
        ...(state.contracts?.publications ?? []),
        [taskId, {
          taskId,
          phase: 'w2' as const,
          sourceRefs: [],
          pagePath: 'projects/ws/ch_x/t_1.md',
          contentDigest: 'a'.repeat(64),
          result: { path: 'x', sha256: 'a'.repeat(64), mediaType: 'application/json', complete: true },
        }],
      ]),
    },
  };
}

describe('syncKbLinks (Q3&5 三份文档机械互链)', () => {
  it('W2(w:kb) 完成：清单页登记计划页链接 + 计划页写回清单链接', async () => {
    const { svc } = makeState('x');
    const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
    const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
    // 规格卡挂 kind:'kb' 附件 = 清单页（/openspec: 建链时机械挂载）
    await svc.addSpecCardAttachment(card.id, { name: '需求澄清清单(完整资料)', kind: 'kb', ref: 'projects/ws/checklists/req.md' }, 'v');
    const w2 = await svc.createTask({ chainId: chain.id, title: 'w2', assignee: 'w', mode: 'kb', parents: [] }, 'v');
    await svc.claimTask(w2.id, 'system');
    await completeHistoricalTask(svc, w2.id, {
      summary: 's',
      metadata: { kb_url: 'http://x/#/page/projects/ws/ch_x/t_1.md', page_path: 'projects/ws/ch_x/t_1.md' },
      completedAt: Date.now(),
    });

    const readFn = vi.fn(async (p: string) => {
      if (p === 'projects/ws/checklists/req.md') return { path: p, rawMd: '# 需求清单\n## Spec\n' };
      if (p === 'projects/ws/ch_x/t_1.md') return { path: p, rawMd: '# 计划\n' };
      throw new Error('404');
    });
    const writeFn = vi.fn(async (_p: string, _content: string) => ({ path: _p }));
    const wiki = { baseUrl: 'http://x', read: readFn, write: writeFn } as unknown as WikiVaultClient;

    const state = await svc.snapshot();
    await syncKbLinks(wiki, state, w2.id);

    // 清单页：追加「关联文档」含计划页链接
    const checklistWrite = writeFn.mock.calls.find((c) => c[0] === 'projects/ws/checklists/req.md');
    expect(checklistWrite).toBeTruthy();
    const checklistContent = checklistWrite![1] as string;
    expect(checklistContent).toContain('## 关联文档');
    expect(checklistContent).toContain('[#/page/projects/ws/ch_x/t_1.md](#/page/projects/ws/ch_x/t_1.md)');
    expect(checklistContent).toContain('# 需求清单'); // 原内容保留
    // 计划页：写回清单链接
    const planWrite = writeFn.mock.calls.find((c) => c[0] === 'projects/ws/ch_x/t_1.md');
    expect(planWrite).toBeTruthy();
    const planContent = planWrite![1] as string;
    expect(planContent).toContain('需求清单');
    expect(planContent).toContain('[#/page/projects/ws/checklists/req.md](#/page/projects/ws/checklists/req.md)');
    expect(planContent).toContain('# 计划');
  });

  it('幂等：重复调用不重复追加链接行', async () => {
    const { svc } = makeState('x');
    const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
    const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
    await svc.addSpecCardAttachment(card.id, { name: '清单', kind: 'kb', ref: 'projects/ws/checklists/req.md' }, 'v');
    const w2 = await svc.createTask({ chainId: chain.id, title: 'w2', assignee: 'w', mode: 'kb', parents: [] }, 'v');
    await svc.claimTask(w2.id, 'system');
    await completeHistoricalTask(svc, w2.id, { summary: 's', metadata: { kb_url: 'http://x/#/page/projects/ws/ch_x/t_1.md', page_path: 'projects/ws/ch_x/t_1.md' }, completedAt: Date.now() });

    const readFn = vi.fn(async (p: string) => {
      if (p === 'projects/ws/checklists/req.md') return { path: p, rawMd: '# 需求清单\n' };
      if (p === 'projects/ws/ch_x/t_1.md') return { path: p, rawMd: '# 计划\n' };
      throw new Error('404');
    });
    const writeFn = vi.fn(async (_p: string, _content: string) => ({ path: _p }));
    const wiki = { baseUrl: 'http://x', read: readFn, write: writeFn } as unknown as WikiVaultClient;

    const state = await svc.snapshot();
    await syncKbLinks(wiki, state, w2.id);
    await syncKbLinks(wiki, state, w2.id);
    const checklistContent = writeFn.mock.calls
      .filter((c) => c[0] === 'projects/ws/checklists/req.md')
      .map((c) => c[1] as string);
    const last = checklistContent[checklistContent.length - 1];
    const occurrences = last.split('\n').filter((l) => l.includes('projects/ws/ch_x/t_1.md')).length;
    expect(occurrences).toBe(1); // 幂等：只出现一次
  });

  it('容错：wiki 读失败/页不存在 → 跳过不抛错（登记失败不阻塞完成）', async () => {
    const { svc } = makeState('x');
    const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
    const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
    await svc.addSpecCardAttachment(card.id, { name: '清单', kind: 'kb', ref: 'projects/ws/checklists/req.md' }, 'v');
    const w2 = await svc.createTask({ chainId: chain.id, title: 'w2', assignee: 'w', mode: 'kb', parents: [] }, 'v');
    await svc.claimTask(w2.id, 'system');
    await completeHistoricalTask(svc, w2.id, { summary: 's', metadata: { kb_url: 'http://x/#/page/projects/ws/ch_x/t_1.md', page_path: 'projects/ws/ch_x/t_1.md' }, completedAt: Date.now() });

    // read 全部失败（KB 不可达），write 也失败
    const wiki = {
      baseUrl: 'http://x',
      read: vi.fn(async () => { throw new Error('unreachable'); }),
      write: vi.fn(async () => { throw new Error('boom'); }),
    } as unknown as WikiVaultClient;

    const state = await svc.snapshot();
    await expect(syncKbLinks(wiki, state, w2.id)).resolves.toMatchObject({
      result: 'unknown', written: 0, skipped: 2,
    });
  });

  it('reports a write failure instead of pretending linkage succeeded', async () => {
    const { svc } = makeState('x');
    const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
    const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
    await svc.addSpecCardAttachment(card.id, { name: '清单', kind: 'kb', ref: 'projects/ws/checklists/req.md' }, 'v');
    const w2 = await svc.createTask({ chainId: chain.id, title: 'w2', assignee: 'w', mode: 'kb', parents: [] }, 'v');
    await svc.claimTask(w2.id, 'system');
    await completeHistoricalTask(svc, w2.id, { summary: 's', metadata: { kb_url: 'http://x/#/page/projects/ws/ch_x/t_1.md', page_path: 'projects/ws/ch_x/t_1.md' }, completedAt: Date.now() });
    const wiki = {
      baseUrl: 'http://x',
      read: vi.fn(async (p: string) => ({ path: p, rawMd: '# page\n' })),
      write: vi.fn(async () => { throw new Error('write denied'); }),
    } as unknown as WikiVaultClient;
    const result = await syncKbLinks(wiki, await svc.snapshot(), w2.id);
    expect(result).toMatchObject({ result: 'failed', written: 0, error: 'write denied' });
  });

  it('非 w:kb 任务 / 无规格卡 kb 附件 → 直接跳过', async () => {
    const { svc } = makeState('x');
    const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
    const p = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec', parents: [] }, 'v');
    await svc.claimTask(p.id, 'system');
    await completeHistoricalTask(svc, p.id, { summary: 's', metadata: { artifacts_path: '/x', pt_decision: { needed: false } }, completedAt: Date.now() });
    const wiki = { baseUrl: 'http://x', read: vi.fn(), write: vi.fn() } as unknown as WikiVaultClient;
    const state = await svc.snapshot();
    await syncKbLinks(wiki, state, p.id);
    expect(wiki.read).not.toHaveBeenCalled();
    expect(wiki.write).not.toHaveBeenCalled();
  });

  it('local 模式：wiki/ 前缀的 checklistRef 与 page_path 参与互链登记', async () => {
    // 按文件既有装配：state 含 spec 卡 attachments kind:'kb' ref='wiki/queries/checklists/x.md'
    // 与 done W2 卡 handoff page_path='wiki/sources/ch_c1/t_t1.md'；client 为 LocalWikiClient（tmp 根）
    const root = mkdtempSync(join(tmpdir(), 'kbl-local-'));
    const client = new LocalWikiClient(root);
    const { svc } = makeState('x');
    const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
    const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
    await svc.addSpecCardAttachment(card.id, { name: '需求澄清清单(完整资料)', kind: 'kb', ref: 'wiki/queries/checklists/x.md' }, 'v');
    const w2 = await svc.createTask({ chainId: chain.id, title: 'w2', assignee: 'w', mode: 'kb', parents: [] }, 'v');
    await svc.claimTask(w2.id, 'system');
    await completeHistoricalTask(svc, w2.id, {
      summary: 's',
      metadata: { kb_url: 'http://x/#/page/wiki/sources/ch_c1/t_t1.md', page_path: 'wiki/sources/ch_c1/t_t1.md' },
      completedAt: Date.now(),
    });

    await client.write('wiki/queries/checklists/x.md', '# 需求清单\n## Spec\n');
    await client.write('wiki/sources/ch_c1/t_t1.md', '# 计划\n');

    const state = await svc.snapshot();
    await syncKbLinks(client, state, w2.id);
    const checklist = await client.read('wiki/queries/checklists/x.md');
    expect(checklist.rawMd).toContain('#/page/wiki/sources/ch_c1/t_t1.md');
  });

  it('remote 自定义 pagePrefix：清单页与 W 页仍参与互链登记', async () => {
    const { svc } = makeState('x');
    const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
    const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: '', out_of_scope: '' }, 'human');
    await svc.addSpecCardAttachment(card.id, { name: '清单', kind: 'kb', ref: 'archive/projects/ws/checklists/req.md' }, 'v');
    const w2 = await svc.createTask({ chainId: chain.id, title: 'w2', assignee: 'w', mode: 'kb', parents: [] }, 'v');
    await svc.claimTask(w2.id, 'system');
    await completeHistoricalTask(svc, w2.id, {
      summary: 's',
      metadata: { kb_url: 'http://x/#/page/archive/projects/ws/ch_x/t_1.md', page_path: 'archive/projects/ws/ch_x/t_1.md' },
      completedAt: Date.now(),
    });
    const readFn = vi.fn(async (p: string) => ({ path: p, rawMd: '# page\n' }));
    const writeFn = vi.fn(async (p: string, _content: string) => ({ path: p }));

    await syncKbLinks({ read: readFn, write: writeFn }, await svc.snapshot(), w2.id, 'archive/projects/');

    expect(writeFn.mock.calls.some((c) => c[0] === 'archive/projects/ws/checklists/req.md')).toBe(true);
    expect(writeFn.mock.calls.some((c) => c[0] === 'archive/projects/ws/ch_x/t_1.md')).toBe(true);
  });

  it('重复调用：清单页链接行已存在时不重复写清单页', async () => {
    const { svc, w2 } = await completedW2Fixture();
    const checklistPath = 'projects/ws/checklists/req.md';
    const pagePath = 'projects/ws/ch_x/t_1.md';
    const { wiki, pages, writes } = memoryWiki({
      [checklistPath]: '# 需求清单\n',
      [pagePath]: '# 计划\n',
    });
    const state = await svc.snapshot();

    const first = await syncKbLinks(wiki, state, w2.id);
    const second = await syncKbLinks(wiki, state, w2.id);

    expect(first).toMatchObject({ result: 'success', written: 2, existing: 0 });
    expect(second).toMatchObject({ result: 'success', written: 0, existing: 2 });
    expect(writes.filter((entry) => entry.path === checklistPath)).toHaveLength(1);
    expect(pages.get(checklistPath)!.split(pagePath).length - 1).toBe(2); // link text + href
  });

  it('盖章页缺反链：不记已有，返回 unknown，也不改写已盖章正文', async () => {
    const { svc, w2 } = await completedW2Fixture();
    const checklistPath = 'projects/ws/checklists/req.md';
    const pagePath = 'projects/ws/ch_x/t_1.md';
    const sealedBody = '# 已盖章正文\n';
    const { wiki, pages, writes } = memoryWiki({
      [checklistPath]: '# 需求清单\n',
      [pagePath]: sealedBody,
    });
    const state = sealedPublication(await svc.snapshot(), w2.id);

    const result = await syncKbLinks(wiki, state, w2.id);

    expect(pages.get(pagePath)).toBe(sealedBody);
    expect(writes.filter((entry) => entry.path === pagePath)).toHaveLength(0);
    expect(result).toMatchObject({ result: 'unknown', existing: 0, written: 1 });
    expect(result.result).not.toBe('success');
  });

  it('盖章页已有反链：计为已有并返回成功，不改写已盖章正文', async () => {
    const { svc, w2 } = await completedW2Fixture();
    const checklistPath = 'projects/ws/checklists/req.md';
    const pagePath = 'projects/ws/ch_x/t_1.md';
    const sealedBody = '# 已盖章正文\n\n## 关联文档\n> 需求清单\n'
      + '- 需求清单：[#/page/' + checklistPath + '](#/page/' + checklistPath + ')\n';
    const checklistBody = '# 需求清单\n\n## 关联文档\n> 需求完整链路\n'
      + '- w2：[#/page/' + pagePath + '](#/page/' + pagePath + ')\n';
    const { wiki, pages, writes } = memoryWiki({
      [checklistPath]: checklistBody,
      [pagePath]: sealedBody,
    });
    const state = sealedPublication(await svc.snapshot(), w2.id);

    const result = await syncKbLinks(wiki, state, w2.id);

    expect(pages.get(pagePath)).toBe(sealedBody);
    expect(writes).toHaveLength(0);
    expect(result).toMatchObject({ result: 'success', written: 0, existing: 2, skipped: 0 });
  });

  it('无清单：以 skipped 表达不适用，不读写 KB', async () => {
    const { svc } = makeState('x');
    const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
    await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
    const w2 = await svc.createTask({ chainId: chain.id, title: 'w2', assignee: 'w', mode: 'kb', parents: [] }, 'v');
    await svc.claimTask(w2.id, 'system');
    await completeHistoricalTask(svc, w2.id, {
      summary: 's',
      metadata: { kb_url: 'http://x/#/page/projects/ws/ch_x/t_1.md', page_path: 'projects/ws/ch_x/t_1.md' },
      completedAt: Date.now(),
    });
    const { wiki, reads, writes } = memoryWiki();

    const result = await syncKbLinks(wiki, await svc.snapshot(), w2.id);

    expect(result).toMatchObject({ result: 'success', skipped: 1, written: 0, existing: 0 });
    expect(reads).toHaveLength(0);
    expect(writes).toHaveLength(0);
  });

  it('缺失任务：不报成功，也不调用 wiki', async () => {
    const { svc } = await completedW2Fixture();
    const { wiki, reads, writes } = memoryWiki();

    const result = await syncKbLinks(wiki, await svc.snapshot(), 'missing-task');

    expect(result).toMatchObject({ result: 'unknown', skipped: 1, written: 0, existing: 0 });
    expect(result.result).not.toBe('success');
    expect(reads).toHaveLength(0);
    expect(writes).toHaveLength(0);
  });

  it('当前页不可证：当前任务缺 page_path 不报成功', async () => {
    const { svc, w2 } = await completedW2Fixture();
    const state = await svc.snapshot();
    state.tasks.set('w-other', { ...state.tasks.get(w2.id)!, id: 'w-other', title: 'w3', status: 'done' });
    state.handoffs.set('w-other', {
      summary: 's',
      metadata: { page_path: 'projects/ws/ch_x/t_2.md' },
      completedAt: Date.now(),
    });
    const handoff = state.handoffs.get(w2.id)!;
    delete handoff.metadata.page_path;
    const { wiki, reads, writes } = memoryWiki();

    const result = await syncKbLinks(wiki, state, w2.id);

    expect(result).toMatchObject({ result: 'unknown', skipped: 1 });
    expect(result.result).not.toBe('success');
    expect(reads).toHaveLength(0);
    expect(writes).toHaveLength(0);
  });

  it('当前页读取失败：不报成功，也不改写当前页', async () => {
    const { svc, w2 } = await completedW2Fixture();
    const checklistPath = 'projects/ws/checklists/req.md';
    const pagePath = 'projects/ws/ch_x/t_1.md';
    const pages = new Map<string, string>([[checklistPath, '# 需求清单\n']]);
    const writes: string[] = [];
    const wiki = {
      read: vi.fn(async (p: string) => {
        const rawMd = pages.get(p);
        if (rawMd === undefined) throw new Error('404');
        return { path: p, rawMd };
      }),
      write: vi.fn(async (p: string, content: string) => {
        writes.push(p);
        pages.set(p, content);
        return { path: p };
      }),
    } as unknown as WikiVaultClient;

    const result = await syncKbLinks(wiki, await svc.snapshot(), w2.id);

    expect(writes).toContain(checklistPath);
    expect(writes).not.toContain(pagePath);
    expect(result).toMatchObject({ result: 'unknown', written: 1, existing: 0, skipped: 1 });
    expect(result.result).not.toBe('success');
  });
});
