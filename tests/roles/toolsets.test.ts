import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import { ToolRuntime } from '@deepseek-ai/dsh-tools';
import { createScope } from '@deepseek-ai/dsh-scope';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include';
import { installRoleTools, buildReadOnlyWriteGuard, buildDTWriteGuard, buildPlanWriteGuard, isReviewNamespacePath, buildSubagentTreeGuard, registerDtTaskChain, unregisterDtTaskChain, buildKbWriteGuard, applyRoleToolRestriction, buildCompletedRoleSessionGuard } from '../../src/roles/toolsets.js';
import { AUDIT_TOOLCHAIN_RE, BASH_WRITE_RE } from '../../src/domain/write-markers.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { AgentRunner } from '../../src/dispatcher/agent-runner.js';
import { buildContext } from '../../src/dispatcher/task-context.js';
import type { WikiVaultClient } from '../../src/wiki/wiki-vault-client.js';
import { seedControlledV2Chain, seedV2TaskStateForDownstreamTest } from '../helpers/v2-admission-fixture.js';
import { createContractExecutionFixture } from '../helpers/contract-execution-fixture.js';

async function registeredFor(role: 'v' | 'p' | 'w' | 'd' | 'pt' | 'dt') {
  const names: string[] = [];
  const ctx = { tools: { register: vi.fn((def: { name?: string }) => { names.push(def.name ?? ''); }) } };
  await installRoleTools(ctx as never, role, { kanban: {} as never, wiki: {} as never });
  return names;
}

describe('role tool surfaces (design §3 工具面隔离)', () => {
  it('V: orchestration surface without completion lifecycle tools; no write tools', async () => {
    const names = await registeredFor('v');
    expect(names).toEqual(expect.arrayContaining([
      'kanban_create', 'kanban_comment', 'kanban_show', 'kanban_chain', 'kanban_list', 'spec_card_view',
    ]));
    expect(names).not.toContain('kanban_complete');
    expect(names).not.toContain('kanban_block');
    expect(names).not.toContain('kanban_heartbeat');
    expect(names).not.toContain('kanban_completion_descriptor');
    // kanban_link/chain_show 在 src/tools/kanban-tools.ts 未实现 → 保持不注册（差异见 toolsets.ts 注释）
    expect(names).not.toContain('kanban_link');
    expect(names).not.toContain('chain_show');
    expect(names).not.toContain('wiki_write');
    expect(names).not.toContain('spec_card_edit');
    expect(names).not.toContain('spec_card_approve');
  });
  it('W: task tools + spec view + wiki + prefetch', async () => {
    const names = await registeredFor('w');
    expect(names).toEqual(expect.arrayContaining([
      'kanban_complete', 'kanban_heartbeat', 'spec_card_view',
      'wiki_search', 'wiki_read', 'wiki_write', 'prefetch_file', 'prefetch_external', 'prefetch_kb',
    ]));
    expect(names).not.toContain('kanban_create');
  });
  it('P/PT/DT/W/D expose the completion descriptor; spec card edit and approve stay internal', async () => {
    for (const role of ['p', 'pt', 'dt', 'w', 'd'] as const) {
      const names = await registeredFor(role);
      expect(names, role).toContain('kanban_completion_descriptor');
      expect(names, role).not.toContain('spec_card_edit');
      expect(names, role).not.toContain('spec_card_approve');
    }
  });
  it('W2 keeps prefetch, W3 removes it', async () => {
    const namesForW = async (parentAssignee: 'p' | 'd'): Promise<string[]> => {
      const names: string[] = [];
      const ctx = { tools: { register: vi.fn((def: { name?: string }) => { names.push(def.name ?? ''); }) } };
      const task = {
        id: 't_w', chainId: 'ch_w', assignee: 'w', mode: 'kb', status: 'running',
        parents: ['t_parent'], body: '', title: 'W', priority: 1, children: [], createdBy: 'v',
        attempts: 0, heartbeats: [], sessionId: 'kbn-t_w',
      };
      const parent = {
        id: 't_parent', chainId: 'ch_w', assignee: parentAssignee,
        mode: parentAssignee === 'p' ? 'openspec' : 'execute', status: 'done',
        parents: [], body: '', title: 'parent', priority: 1, children: ['t_w'], createdBy: 'v',
        attempts: 0, heartbeats: [], sessionId: 'kbn-t_parent',
      };
      const kanban = {
        snapshot: async () => ({
          tasks: new Map<string, Record<string, unknown>>([['t_w', task], ['t_parent', parent]]),
          chains: new Map([['ch_w', { id: 'ch_w', executionContractVersion: 2 }]]),
          events: [],
        }),
      };
      await installRoleTools(ctx as never, 'w', {
        kanban: kanban as never, wiki: {} as never, taskId: 't_w', kbMode: 'local',
      });
      return names;
    };
    const w2 = await namesForW('p');
    expect(w2).toEqual(expect.arrayContaining(['prefetch_file', 'prefetch_external', 'prefetch_kb']));
    const w3 = await namesForW('d');
    expect(w3).not.toContain('prefetch_file');
    expect(w3).not.toContain('prefetch_external');
    expect(w3).not.toContain('prefetch_kb');
  });
  it.each(['w2', 'w3'] as const)('%s publishes through the bound tool and keeps prefetch scoped to W2', async phase => {
    const names: string[] = [];
    const taskId = 't_' + phase;
    const parentId = 't_parent_' + phase;
    const task = {
      id: taskId, chainId: 'ch_w_role', assignee: 'w', mode: 'kb', status: 'running',
      parents: [parentId], body: '', title: 'W', priority: 1, children: [], createdBy: 'v',
      attempts: 0, heartbeats: [], sessionId: 'kbn-' + taskId,
    };
    const parent = {
      id: parentId, chainId: 'ch_w_role', assignee: phase === 'w2' ? 'p' : 'd', status: 'done',
      mode: phase === 'w2' ? 'openspec' : 'execute', parents: [], body: '', title: 'parent',
      priority: 1, children: [taskId], createdBy: 'v', attempts: 0, heartbeats: [], sessionId: 'kbn-' + parentId,
    };
    const publication = { publishForTask: vi.fn() };
    const kanban = {
      snapshot: async () => ({
        tasks: new Map<string, Record<string, unknown>>([[taskId, task], [parentId, parent]]),
        chains: new Map([['ch_w_role', { id: 'ch_w_role', executionContractVersion: 2 }]]),
        events: [],
      }),
    };
    const ctx = {
      tools: { register: vi.fn((def: { name?: string }) => { names.push(def.name ?? ''); }) },
      get: (name: string) => name === 'kanban' ? { contractPublicationService: () => publication } : undefined,
    };
    await installRoleTools(ctx as never, 'w', {
      kanban: kanban as never, wiki: { baseUrl: 'http://kb', write: vi.fn(), read: vi.fn() } as never,
      taskId, kbMode: 'remote',
    });
    expect(names).toContain('contract_publish');
    expect(names).not.toContain('wiki_write');
    expect(names).not.toContain('local_w_write');
    for (const prefetch of ['prefetch_file', 'prefetch_external', 'prefetch_kb']) {
      if (phase === 'w2') expect(names).toContain(prefetch);
      else expect(names).not.toContain(prefetch);
    }
  });

  it.each(['w2', 'w3'] as const)('%s local publishing exposes local_w_write without wiki_write', async phase => {
    const names: string[] = [];
    const taskId = 't_local_' + phase;
    const parentId = 't_local_parent_' + phase;
    const task = {
      id: taskId, chainId: 'ch_w_local', assignee: 'w', mode: 'kb', status: 'running',
      parents: [parentId], body: '', title: 'W', priority: 1, children: [], createdBy: 'v',
      attempts: 0, heartbeats: [], sessionId: 'kbn-' + taskId,
    };
    const parent = {
      id: parentId, chainId: 'ch_w_local', assignee: phase === 'w2' ? 'p' : 'd', status: 'done',
      mode: phase === 'w2' ? 'openspec' : 'execute', parents: [], body: '', title: 'parent',
      priority: 1, children: [taskId], createdBy: 'v', attempts: 0, heartbeats: [], sessionId: 'kbn-' + parentId,
    };
    const publication = { publishForTask: vi.fn() };
    const kanban = {
      snapshot: async () => ({
        tasks: new Map<string, Record<string, unknown>>([[taskId, task], [parentId, parent]]),
        chains: new Map([['ch_w_local', { id: 'ch_w_local', executionContractVersion: 2 }]]),
        events: [],
      }),
    };
    const ctx = {
      tools: { register: vi.fn((def: { name?: string }) => { names.push(def.name ?? ''); }) },
      get: (name: string) => name === 'kanban' ? { contractPublicationService: () => publication } : undefined,
    };
    await installRoleTools(ctx as never, 'w', {
      kanban: kanban as never, wiki: { baseUrl: '', write: vi.fn(), read: vi.fn() } as never,
      taskId, kbMode: 'local',
    });
    expect(names).toContain('local_w_write');
    expect(names).not.toContain('wiki_write');
    expect(names).not.toContain('contract_publish');
  });

  it('V2 remote W publishes through the bound content-only tool, not wiki_write', async () => {
    const names: string[] = [];
    const task = {
      id: 't_w_remote', chainId: 'ch_w_remote', assignee: 'w', mode: 'kb', status: 'running',
      parents: ['t_p'], body: '', title: 'W', priority: 1, children: [], createdBy: 'v',
      attempts: 0, heartbeats: [], sessionId: 'kbn-t_w_remote',
    };
    const parent = {
      id: 't_p', chainId: 'ch_w_remote', assignee: 'p', mode: 'openspec', status: 'done',
      parents: [], body: '', title: 'P', priority: 1, children: ['t_w_remote'], createdBy: 'v',
      attempts: 0, heartbeats: [], sessionId: 'kbn-t_p',
    };
    const publication = { publishForTask: vi.fn() };
    const kanban = {
      snapshot: async () => ({
        tasks: new Map<string, Record<string, unknown>>([['t_w_remote', task], ['t_p', parent]]),
        chains: new Map([['ch_w_remote', { id: 'ch_w_remote', executionContractVersion: 2 }]]),
        events: [],
      }),
    };
    const ctx = {
      tools: { register: vi.fn((def: { name?: string }) => { names.push(def.name ?? ''); }) },
      get: (name: string) => name === 'kanban'
        ? { contractPublicationService: () => publication }
        : undefined,
    };
    await installRoleTools(ctx as never, 'w', {
      kanban: kanban as never, wiki: { baseUrl: 'http://kb', write: vi.fn(), read: vi.fn() } as never,
      taskId: 't_w_remote', kbMode: 'remote',
    });
    expect(names).toContain('contract_publish');
    expect(names).toContain('wiki_read');
    expect(names).toContain('wiki_search');
    expect(names).not.toContain('wiki_write');
  });
  it('V2 remote W without a publication service exposes reads only, with no write path', async () => {
    const task = {
      id: 't_w_no_service', chainId: 'ch_w_no_service', assignee: 'w', mode: 'kb', status: 'running',
      parents: ['t_p'], body: '', title: 'W', priority: 1, children: [], createdBy: 'v',
      attempts: 0, heartbeats: [], sessionId: 'kbn-t_w_no_service',
    };
    const parent = {
      id: 't_p', chainId: 'ch_w_no_service', assignee: 'p', mode: 'openspec', status: 'done',
      parents: [], body: '', title: 'P', priority: 1, children: ['t_w_no_service'], createdBy: 'v',
      attempts: 0, heartbeats: [], sessionId: 'kbn-t_p',
    };
    const kanban = {
      snapshot: async () => ({
        tasks: new Map<string, Record<string, unknown>>([['t_w_no_service', task], ['t_p', parent]]),
        chains: new Map([['ch_w_no_service', { id: 'ch_w_no_service', executionContractVersion: 2 }]]),
        events: [],
      }),
    };
    const names: string[] = [];
    const ctx = { tools: { register: vi.fn((def: { name?: string }) => { names.push(def.name ?? ''); }) }, get: () => undefined };
    await installRoleTools(ctx as never, 'w', {
      kanban: kanban as never, wiki: { baseUrl: 'http://kb' } as never,
      taskId: 't_w_no_service', kbMode: 'remote',
    });
    expect(names).toContain('wiki_read');
    expect(names).toContain('wiki_search');
    expect(names).not.toContain('wiki_write');
    expect(names).not.toContain('contract_publish');
  });
  it('D never registers tdd_bootstrap', async () => {
    const names: string[] = [];
    const ctx = { tools: { register: vi.fn((def: { name?: string }) => { names.push(def.name ?? ''); }) } };
    const kanban = {
      snapshot: async () => ({
        tasks: new Map([['t_d', {
          id: 't_d', chainId: 'ch_d', assignee: 'd', mode: 'execute', status: 'running',
          parents: [], body: '', title: 'D', priority: 1, children: [], createdBy: 'v',
          attempts: 0, heartbeats: [], sessionId: 'kbn-t_d',
        }]]),
        chains: new Map([['ch_d', { id: 'ch_d', executionContractVersion: 2 }]]),
        events: [],
      }),
    };
    await installRoleTools(ctx as never, 'd', { kanban: kanban as never, wiki: {} as never, taskId: 't_d' });
    expect(names).not.toContain('tdd_bootstrap');
  });
  it('D: read-only KB (search+read) + spec view; no wiki_write/create', async () => {
    const names = await registeredFor('d');
    expect(names).toEqual(expect.arrayContaining([
      'wiki_search', 'wiki_read', 'spec_card_view', 'kanban_complete', 'kanban_heartbeat',
    ]));
    expect(names).not.toContain('wiki_write');
    expect(names).not.toContain('kanban_create');
  });
  it('role-registered tools cap identical calls at 50 and per-tool calls at 50, isolated by session and tool name', async () => {
    const registered = new Map<string, { execute(args: unknown, exec?: unknown): Promise<unknown> }>();
    const searched: string[] = [];
    const read: string[] = [];
    const ctx = { tools: { register: vi.fn((def: { name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }) => { registered.set(def.name ?? '', def); }) } };
    const wiki = {
      baseUrl: 'https://kb.test',
      search: async (query: string) => { searched.push(query); return []; },
      read: async (pagePath: string) => { read.push(pagePath); return { path: pagePath }; },
      write: async (pagePath: string) => ({ path: pagePath }),
    };
    await installRoleTools(ctx as never, 'd', { kanban: {} as never, wiki: wiki as never });
    const search = registered.get('wiki_search')!;
    const readTool = registered.get('wiki_read')!;
    const sameSession = { agent: { session: { header: { id: 'role-call-cap-session', agentPreset: 'kanban-d' } } } };
    for (let index = 0; index < 50; index += 1) {
      await expect(search.execute({ q: 'same-query' }, sameSession)).resolves.toEqual([]);
    }
    await expect(search.execute({ q: 'same-query' }, sameSession)).rejects.toThrow(/同一工具与同一组参数最多调用 50 次/);
    expect(searched.filter(query => query === 'same-query')).toHaveLength(50);

    const variedSession = { agent: { session: { header: { id: 'role-call-cap-varied-session', agentPreset: 'kanban-d' } } } };
    for (let index = 0; index < 50; index += 1) {
      await expect(search.execute({ q: `query-${index}` }, variedSession)).resolves.toEqual([]);
    }
    await expect(search.execute({ q: 'query-over-limit' }, variedSession)).rejects.toThrow(/每个工具在单个会话最多调用 50 次/);
    expect(searched).toHaveLength(100);

    const readSession = { agent: { session: { header: { id: 'role-call-read-session', agentPreset: 'kanban-d' } } } };
    await expect(readTool.execute({ pagePath: 'projects/example/page.md' }, readSession)).resolves.toEqual({ path: 'projects/example/page.md' });
    expect(read).toEqual(['projects/example/page.md']);
    await expect(search.execute({ q: 'same-query' }, { agent: { session: { header: { id: 'other-role-session', agentPreset: 'kanban-d' } } } })).resolves.toEqual([]);
    expect(searched).toHaveLength(101);
  });
  it('reaching a call cap blocks the bound running task with the real tool failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tool-call-cap-block-'));
    try {
      const store = new FileEventStore(dir);
      await seedControlledV2Chain(store, { id: 'ch_callcap', title: 'call cap', ownerSessionId: 'session-owner', workspaceDir: dir });
      const kanban = new KanbanService(store);
      const chain = (await kanban.snapshot()).chains.get('ch_callcap')!;
      const card = await kanban.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await kanban.approveSpecCard(card.id, 'human');
      const task = await seedV2TaskStateForDownstreamTest(kanban, { chainId: chain.id, title: 'D task', assignee: 'd', mode: 'execute' }, 'v');
      await kanban.claimTask(task.id, 'system');
      const registered = new Map<string, { execute(args: unknown, exec?: unknown): Promise<unknown> }>();
      const ctx = { tools: { register: vi.fn((def: { name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }) => { registered.set(def.name ?? '', def); }) } };
      const searched: string[] = [];
      const wiki = {
        baseUrl: 'https://kb.test',
        search: async (query: string) => { searched.push(query); throw new Error('permission denied: wiki-read'); },
        read: async () => ({}),
        write: async (pagePath: string) => ({ path: pagePath }),
      };
      const blockTask = vi.spyOn(kanban, 'blockTask');
      await installRoleTools(ctx as never, 'd', { kanban, wiki: wiki as never, taskId: task.id });
      const search = registered.get('wiki_search')!;
      const exec = { agent: { session: { header: { id: 'session-d', agentPreset: 'kanban-d' } } } };

      for (let attempt = 0; attempt < 50; attempt += 1) {
        await expect(search.execute({ q: 42 }, exec)).rejects.toThrow(/invalid arguments: "q" must be a string/);
        expect((await kanban.snapshot()).tasks.get(task.id)?.status).toBe('running');
      }
      await expect(search.execute({ q: 42 }, exec)).rejects.toThrow(/同一工具与同一组参数最多调用 50 次.*invalid arguments: "q" must be a string/);

      expect(blockTask).toHaveBeenCalledOnce();
      expect(blockTask.mock.calls[0]?.[0]).toBe(task.id);
      expect(blockTask.mock.calls[0]?.[1]).toContain('invalid arguments: "q" must be a string');
      expect(blockTask.mock.calls[0]?.[2]).toBe('d');
      expect((await kanban.snapshot()).tasks.get(task.id)?.status).toBe('blocked');
      expect(searched).toEqual([]);
      await expect(search.execute({ q: 'corrected query' }, exec)).rejects.toThrow(/已因工具调用超限暂停[\s\S]*kanban_comment/);
      expect(searched).toEqual([]);
      const comment = registered.get('kanban_comment')!;
      await expect(comment.execute({ taskId: task.id, body: '权限错误：wiki_read 参数已校验，需检查真实权限配置。' }, exec)).resolves.toBeTruthy();

      const variedTask = await seedV2TaskStateForDownstreamTest(kanban, { chainId: chain.id, title: 'D varied-argument task', assignee: 'd', mode: 'execute' }, 'v');
      await kanban.claimTask(variedTask.id, 'system');
      const variedRegistry = new Map<string, { execute(args: unknown, exec?: unknown): Promise<unknown> }>();
      const variedCtx = { tools: { register: vi.fn((def: { name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }) => { variedRegistry.set(def.name ?? '', def); }) } };
      await installRoleTools(variedCtx as never, 'd', { kanban, wiki: wiki as never, taskId: variedTask.id });
      const variedSearch = variedRegistry.get('wiki_search')!;
      const variedExec = { agent: { session: { header: { id: 'session-d-varied', agentPreset: 'kanban-d' } } } };
      for (let index = 0; index < 50; index += 1) {
        await expect(variedSearch.execute({ q: `query-${index}` }, variedExec)).rejects.toThrow('permission denied: wiki-read');
      }
      expect((await kanban.snapshot()).tasks.get(variedTask.id)?.status).toBe('running');
      await expect(variedSearch.execute({ q: 'query-50' }, variedExec)).rejects.toThrow(/每个工具在单个会话最多调用 50 次.*permission denied: wiki-read/);
      expect(blockTask).toHaveBeenCalledTimes(2);
      expect(blockTask.mock.calls[1]?.[0]).toBe(variedTask.id);
      expect(blockTask.mock.calls[1]?.[1]).toContain('permission denied: wiki-read');
      expect((await kanban.snapshot()).tasks.get(variedTask.id)?.status).toBe('blocked');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('P: task tools + spec view + read-only KB; no create/write', async () => {
    const names = await registeredFor('p');
    expect(names).toEqual(expect.arrayContaining([
      'spec_card_view', 'wiki_read', 'wiki_search', 'kanban_complete', 'kanban_heartbeat',
    ]));
    expect(names).not.toContain('kanban_create');
    expect(names).not.toContain('wiki_write');
  });
  it('PT: task tools + spec view; no create/wiki/exec', async () => {
    const names = await registeredFor('pt');
    expect(names).toEqual(expect.arrayContaining([
      'spec_card_view', 'kanban_complete', 'kanban_heartbeat', 'kanban_comment', 'kanban_show', 'kanban_list',
    ]));
    expect(names).not.toContain('kanban_create');
    expect(names).not.toContain('wiki_write');
    expect(names).not.toContain('wiki_search');
    expect(names).not.toContain('run_code');
  });
  it('PT ToolGuard denies source writes, allows read commands', async () => {
    const repo = '/ws/repo';
    const guard = buildReadOnlyWriteGuard(repo);
    // tracked source 写 → 拒绝
    expect(guard({ name: 'write', arguments: { path: repo + '/src/a.ts', content: 'x' } } as never)).toMatch(/write-to-repo-source-denied/);
    expect(guard({ name: 'edit', arguments: { file_path: repo + '/README.md' } } as never)).toMatch(/write-to-repo-source-denied/);
    // git mutation → 拒绝
    expect(guard({ name: 'bash', arguments: { command: 'cd ' + repo + ' && git apply p.diff' } } as never)).toMatch(/Git 只读护栏/);
    expect(guard({ name: 'bash', arguments: { command: 'git -C ' + repo + ' push' } } as never)).toMatch(/Git 只读护栏/);
    // 含写标记且指向 repo → 拒绝
    expect(guard({ name: 'bash', arguments: { command: 'touch ' + repo + '/a.txt' } } as never)).toMatch(/write-to-repo-source-denied/);
    // 只读命令 → 放行（undefined）
    expect(guard({ name: 'bash', arguments: { command: 'git -C ' + repo + ' show HEAD' } } as never)).toBeUndefined();
    expect(guard({ name: 'bash', arguments: { command: 'cat ' + repo + '/src/a.ts' } } as never)).toBeUndefined();
    expect(guard({ name: 'read', arguments: { path: repo + '/src/a.ts' } } as never)).toBeUndefined();
  });
  it('DT: task tools + spec view + KB read/write (review namespace) + ocr_review; no create', async () => {
    const names = await registeredFor('dt');
    expect(names).toEqual(expect.arrayContaining([
      'wiki_read', 'wiki_search', 'wiki_write', 'spec_card_view', 'ocr_review',
      'kanban_complete', 'kanban_heartbeat', 'kanban_comment', 'kanban_show', 'kanban_list',
    ]));
    expect(names).not.toContain('kanban_create');
  });
  it('DT wiki_write only allows projects/<repoSlug>/<chain>/review namespace', () => {
    expect(isReviewNamespacePath('projects/ws/ch_1/review/dt_1.md', 'ch_1')).toBe(true);
    expect(isReviewNamespacePath('projects/ws/ch_1/review/dt_1', 'ch_1')).toBe(true);
    expect(isReviewNamespacePath('projects/ws/ch_1/other.md', 'ch_1')).toBe(false); // 普通 projects 路径拒绝
    expect(isReviewNamespacePath('projects/ws/other_chain/review/x.md', 'ch_1')).toBe(false); // 跨链拒绝
    expect(isReviewNamespacePath('projects/ch_1/review/dt_1.md', 'ch_1')).toBe(false); // 旧格式（无 repoSlug 段）断代
    expect(isReviewNamespacePath('../etc/passwd', 'ch_1')).toBe(false); // 相对路径穿越拒绝
    expect(isReviewNamespacePath('/etc/passwd', 'ch_1')).toBe(false); // 绝对系统路径拒绝
  });
  it('DT scoped guard reads the current pagePrefix when configuration changes', () => {
    let pagePrefix = 'projects/';
    const guard = buildDTWriteGuard('/ws/repo', 'ch_1', (() => pagePrefix) as never);
    pagePrefix = 'archive/projects/';
    expect(guard({ name: 'wiki_write', arguments: { pagePath: 'archive/projects/ws/ch_1/review/dt_1.md' } } as never)).toBeUndefined();
  });
  it('DT ToolGuard denies source writes and allows verification commands', async () => {
    const repo = '/ws/repo';
    const guard = buildDTWriteGuard(repo, 'ch_1');
    // 写源码 → 拒绝
    expect(guard({ name: 'write', arguments: { path: repo + '/src/a.ts', content: 'x' } } as never)).toMatch(/write-to-repo-source-denied/);
    // git mutation → 拒绝
    expect(guard({ name: 'bash', arguments: { command: 'git -C ' + repo + ' commit -m x' } } as never)).toMatch(/Git 只读护栏/);
    // wiki_write 越出 review namespace → 拒绝
    expect(guard({ name: 'wiki_write', arguments: { pagePath: 'projects/ws/ch_1/other.md', content: 'x' } } as never)).toMatch(/wiki-write-outside-review-namespace/);
    // wiki_write 在 review namespace → 放行
    expect(guard({ name: 'wiki_write', arguments: { pagePath: 'projects/ws/ch_1/review/dt_1.md', content: 'x' } } as never)).toBeUndefined();
    // 验证命令（无写标记）→ 放行
    expect(guard({ name: 'bash', arguments: { command: 'cd ' + repo + ' && npm test' } } as never)).toBeUndefined();
    expect(guard({ name: 'bash', arguments: { command: 'cd ' + repo + ' && tsc --noEmit' } } as never)).toBeUndefined();
  });
});
describe('buildPlanWriteGuard（P 写护栏，Q3：禁改动源码为工具级硬约束）', () => {
  const guard = buildPlanWriteGuard('/ws/main');
  const planFile = '/ws/main/openspec/changes/autoNote-tab/design.md';
  it('keeps plan writes at the workspace root even when a child is a repository', () => {
    const containerGuard = buildPlanWriteGuard('/ws');
    expect(containerGuard({ name: 'write', arguments: { file_path: '/ws/openspec/changes/demo/tasks.md' } })).toBeUndefined();
    expect(containerGuard({ name: 'write', arguments: { file_path: planFile } })).toContain('plan-guard');
    expect(containerGuard({ name: 'bash', arguments: { command: `echo x > ${planFile}` } })).toContain('plan-guard');
  });
  it('读任意路径放行（含跨目录 /tmp）', () => {
    expect(guard({ name: 'read', arguments: { path: '/tmp/plan.md' } } as never)).toBeUndefined();
  });
  it('直接写工具写 openspec/changes/** 放行（write 的 path / edit 的 file_path 均解析）', () => {
    expect(guard({ name: 'write', arguments: { path: planFile } } as never)).toBeUndefined();
    expect(guard({ name: 'edit', arguments: { file_path: planFile } } as never)).toBeUndefined();
  });
  it('Fix: write/edit 附带 sandbox_permissions 即拒（自解释文案），与目标路径无关', () => {
    // 复现 2026-09-02 P 会话 30 连败：danger-full-access 天花板会话带该参数必被官方沙箱拒
    const denied = guard({ name: 'write', arguments: { file_path: planFile, content: 'x', sandbox_permissions: 'danger-full-access' } } as never);
    expect(denied).toContain('sandbox_permissions');
    expect(denied).toContain('danger-full-access');
    expect(denied).toContain('file_path');
    expect(guard({ name: 'edit', arguments: { file_path: planFile, sandbox_permissions: 'workspace-write' } } as never)).toContain('sandbox_permissions');
  });
  it('Fix: 裸 write（file_path+content，不带 sandbox_permissions）写 openspec/changes/** 放行', () => {
    expect(guard({ name: 'write', arguments: { file_path: planFile, content: 'x' } } as never)).toBeUndefined();
  });
  it('直接写工具写源码拒绝（禁改动源码硬性）', () => {
    expect(guard({ name: 'write', arguments: { path: '/ws/main/src/foo.ts' } } as never)).toContain('openspec/changes');
    expect(guard({ name: 'edit', arguments: { file_path: '/ws/main/src/foo.ts' } } as never)).toContain('openspec/changes');
  });
  it('bash 写命令含 openspec/changes 子串放行（相对路径也命中）', () => {
    expect(guard({ name: 'bash', arguments: { command: 'cat > openspec/changes/autoNote-tab/tasks.md' } } as never)).toBeUndefined();
  });
  it('bash 写源码拒绝', () => {
    expect(guard({ name: 'bash', arguments: { command: 'echo x >> src/foo.ts' } } as never)).toContain('openspec/changes');
  });
  it('git mutation 一律拒绝（含 git -C 形态）', () => {
    expect(guard({ name: 'bash', arguments: { command: 'git commit -m x' } } as never)).toContain('git');
    expect(guard({ name: 'bash', arguments: { command: 'cd /ws/main && git push origin main' } } as never)).toContain('git');
  });
  it('git 只读命令放行（status/log/show 不被 GIT_WRITE_RE 拒）', () => {
    expect(guard({ name: 'bash', arguments: { command: 'git status' } } as never)).toBeUndefined();
    expect(guard({ name: 'bash', arguments: { command: 'git -C /ws/main log --oneline -5' } } as never)).toBeUndefined();
    expect(guard({ name: 'bash', arguments: { command: 'git show HEAD' } } as never)).toBeUndefined();
  });
  it('P 允许显式 Git 查询形态，拒绝双用途子命令的写形态与未知 verb', () => {
    for (const command of [
      'git branch --show-current', 'git branch --list', 'git remote -v', 'git stash list',
      'git worktree', 'git worktree list', 'git worktree add ../wt', 'git tag -l', 'git config --get user.name',
    ]) expect(guard({ name: 'bash', arguments: { command } } as never), command).toBeUndefined();
    for (const command of [
      'git branch feature', 'git branch -D feature', 'git tag v1', 'git tag -d v1',
      'git remote add origin url', 'git remote set-url origin url', 'git stash pop',
      'git worktree remove ../wt', 'git worktree prune', 'git worktree move a b', 'git worktree lock w', 'git worktree unlock w',
      'git config user.name Alice', 'git checkout main',
      'git switch main', 'git merge main', 'git rebase main', 'git reset --hard',
      'git push origin main', 'git mystery-action',
    ]) expect(guard({ name: 'bash', arguments: { command } } as never) ?? 'allowed', command).toContain('git');
    expect(guard({ name: 'bash', arguments: { command: 'git status && git branch feature' } } as never)).toContain('git');
  });
  it('P 只读 Git 查询拒绝输出文件与 fsck lost-found 写参数', () => {
    for (const command of [
      'git diff --output=/ws/main/src/leak.ts HEAD',
      'git show -o /ws/main/src/leak.ts HEAD',
      'git log --output /ws/main/src/leak.ts -1',
      'git fsck --lost-found',
    ]) {
      expect(guard({ name: 'bash', arguments: { command } } as never) ?? 'allowed', command).toContain('git');
    }
  });
  it('W 用只读护栏：一切 fs 写拒绝（含 openspec/changes 内）', () => {
    const wg = buildReadOnlyWriteGuard('/ws/main');
    expect(wg({ name: 'write', arguments: { path: planFile } } as never)).toMatch(/write-to-repo-source-denied/);
  });
  // ── Fix round 1/5：对抗性回归（M1-M4 绕过向量 + m1/m2 回归）────────────────
  it('B1: .. 路径穿越写拒绝（write file_path 解析后落源码）', () => {
    expect(guard({ name: 'write', arguments: { file_path: '/ws/main/openspec/changes/../../src/foo.ts' } } as never)).toContain('openspec/changes');
  });
  it('B2: 前缀边界逃逸拒绝（/ws/main2 兄弟仓库 openspec/changes）', () => {
    expect(guard({ name: 'write', arguments: { file_path: '/ws/main2/openspec/changes/evil.md' } } as never)).toContain('openspec/changes');
  });
  it('B3: bash 无空格重定向写拒绝（echo x>f 绕过 \\s>>?）', () => {
    expect(guard({ name: 'bash', arguments: { command: 'echo x>src/foo.ts' } } as never)).toContain('openspec/changes');
  });
  it('B4: node -e 解释器文件写 API 拒绝', () => {
    expect(guard({ name: 'bash', arguments: { command: "node -e require('fs').writeFileSync('/ws/main/src/foo.ts','x')" } } as never)).toContain('openspec/changes');
  });
  it('B5: python -c 解释器文件写 API 拒绝', () => {
    expect(guard({ name: 'bash', arguments: { command: "python -c open('/ws/main/src/foo.ts','w').write('x')" } } as never)).toContain('openspec/changes');
  });
  it('B6: git checkout（非只读动词）拒绝', () => {
    expect(guard({ name: 'bash', arguments: { command: 'git checkout -- src/foo.ts' } } as never)).toContain('git');
  });
  it('B7: git branch（非只读动词）拒绝', () => {
    expect(guard({ name: 'bash', arguments: { command: 'git branch fix/x' } } as never)).toContain('git');
  });
  it('B8: sed -i 原地编辑写源码拒绝（sed -i 直改文件，无重定向仍识别）', () => {
    expect(guard({ name: 'bash', arguments: { command: 'sed -i "s/a/b/" src/foo.ts' } } as never)).toContain('openspec/changes');
  });
  it('B9: perl -i 原地编辑写源码拒绝', () => {
    expect(guard({ name: 'bash', arguments: { command: 'perl -i -pe "s/a/b/" src/foo.ts' } } as never)).toContain('openspec/changes');
  });
  it('B10: awk -i inplace 原地编辑写源码拒绝', () => {
    expect(guard({ name: 'bash', arguments: { command: 'awk -i inplace "..." src/foo.ts' } } as never)).toContain('openspec/changes');
  });
  it('B11: sed -i 原地编辑 openspec/changes 内 plan 文件放行（plan 标记 + 目标校验）', () => {
    expect(guard({ name: 'bash', arguments: { command: 'sed -i "s/a/b/" openspec/changes/x/proposal.md' } } as never)).toBeUndefined();
  });
  it('m1 regression: 写内容含 git 文本但路径合法 plan 路径 → 放行（git 判定仅命令文本，不扫内容）', () => {
    expect(guard({ name: 'write', arguments: { file_path: '/ws/main/openspec/changes/x/tasks.md', content: 'run git commit then push' } } as never)).toBeUndefined();
  });
  it('m2 regression: 相对 openspec/changes 路径经 write 工具放行', () => {
    expect(guard({ name: 'write', arguments: { file_path: 'openspec/changes/x/design.md' } } as never)).toBeUndefined();
  });
  // ── Fix round 2/5：git 分段判定 + 全局选项 fail-closed + fd2 豁免收窄 + POSIX 反斜杠 ──
  it('R2-F1: git 链式命令分段判定（&& 分隔：git status 打头后跟 git commit）拒绝', () => {
    expect(guard({ name: 'bash', arguments: { command: 'git status && git commit -m x' } } as never)).toContain('git');
  });
  it('R2-F2: git 链式命令分段判定（; 分隔：git log 后跟 git checkout）拒绝', () => {
    expect(guard({ name: 'bash', arguments: { command: 'git log; git checkout -- src/foo.ts' } } as never)).toContain('git');
  });
  it('R2-F3: git 链式命令分段判定（| 分隔：git status 后跟 git push）拒绝', () => {
    expect(guard({ name: 'bash', arguments: { command: 'git status | git push origin main' } } as never)).toContain('git');
  });
  it('R2-F4: git 全局选项前缀 fall-through 拒绝（--no-pager）', () => {
    expect(guard({ name: 'bash', arguments: { command: 'git --no-pager checkout -- src/foo.ts' } } as never)).toContain('git');
  });
  it('R2-F5: git 全局选项前缀 fall-through 拒绝（-c key=value）', () => {
    expect(guard({ name: 'bash', arguments: { command: 'git -c core.hooksPath=/x checkout -- src/foo.ts' } } as never)).toContain('git');
  });
  it('R2-F6: 显式 fd1 stdout 重定向（1> 等价 >）写源码拒绝', () => {
    expect(guard({ name: 'bash', arguments: { command: 'echo PAYLOAD 1>src/foo.ts' } } as never)).toContain('openspec/changes');
  });
  it('R2-F7: POSIX 反斜杠目录名不归一化（src/openspec\\changes 非相邻段）→ 拒绝', () => {
    expect(guard({ name: 'write', arguments: { file_path: '/ws/main/src/openspec\\changes/foo.ts' } } as never)).toContain('openspec/changes');
  });
  it('R2-A1: stderr 重定向 2> 豁免（只读，不写源码）', () => {
    expect(guard({ name: 'bash', arguments: { command: 'echo x 2>/dev/null' } } as never)).toBeUndefined();
  });
  it('R2-A2: git 只读 + 良性 echo 放行', () => {
    expect(guard({ name: 'bash', arguments: { command: 'git status && echo ok' } } as never)).toBeUndefined();
  });
  it('R2-A3: git 只读 + 全局选项放行', () => {
    expect(guard({ name: 'bash', arguments: { command: 'git --no-pager status' } } as never)).toBeUndefined();
  });
  it('R2-A4: 写内容含 git 文本但路径合法 plan 路径 → 放行（git 判定仅命令文本）', () => {
    expect(guard({ name: 'write', arguments: { file_path: '/ws/main/openspec/changes/x/design.md', content: 'run git commit then push' } } as never)).toBeUndefined();
  });
  it('跨目录读仍放行（read /tmp/x）', () => {
    expect(guard({ name: 'read', arguments: { path: '/tmp/x' } } as never)).toBeUndefined();
  });
  // ── Fix round 3/5：I1 bash/run_code 写目标 resolve 判定 + M3 fd2 lookbehind ──
  it('I1: bash 重定向目标 .. 穿越写源码拒绝（相对 openspec/changes）', () => {
    expect(guard({ name: 'bash', arguments: { command: 'echo x > openspec/changes/../../src/foo.ts' } } as never)).toContain('openspec/changes');
  });
  it('I1: bash 重定向目标 .. 穿越写源码拒绝（绝对 openspec/changes）', () => {
    expect(guard({ name: 'bash', arguments: { command: 'echo x > /ws/main/openspec/changes/../../src/foo.ts' } } as never)).toContain('openspec/changes');
  });
  it('I1: node -e 写 API .. 穿越拒绝（含 plan 子串仍解析目标）', () => {
    expect(guard({ name: 'bash', arguments: { command: "node -e \"fs.writeFileSync('openspec/changes/../../src/foo.ts','x')\"" } } as never)).toContain('openspec/changes');
  });
  it('I1 regression: cat > plan 相对路径放行', () => {
    expect(guard({ name: 'bash', arguments: { command: 'cat > openspec/changes/x/design.md' } } as never)).toBeUndefined();
  });
  it('I1 regression: echo x > plan tasks.md 放行', () => {
    expect(guard({ name: 'bash', arguments: { command: 'echo x > openspec/changes/x/tasks.md' } } as never)).toBeUndefined();
  });
  it('I1 regression: fd2 重定向 echo x 2>/dev/null 放行', () => {
    expect(guard({ name: 'bash', arguments: { command: 'echo x 2>/dev/null' } } as never)).toBeUndefined();
  });
  it('I1 regression: git status 放行', () => {
    expect(guard({ name: 'bash', arguments: { command: 'git status' } } as never)).toBeUndefined();
  });
  it('M3: 2>> 双 fd2 重定向不误判写意图（echo x 2>>err.log）', () => {
    expect(guard({ name: 'bash', arguments: { command: 'echo x 2>>err.log' } } as never)).toBeUndefined();
  });
  // ── Fix round 2/5：F3 引号包裹重定向目标剥壳后 resolve 命中（I1 误伤修复）──
  it('F3: 引号包裹的 plan 路径写放行（剥首尾引号后 resolve 命中）', () => {
    expect(guard({ name: 'bash', arguments: { command: "echo x > 'openspec/changes/x/design.md'" } } as never)).toBeUndefined();
    expect(guard({ name: 'bash', arguments: { command: 'echo x > "openspec/changes/x/design.md"' } } as never)).toBeUndefined();
    expect(guard({ name: 'bash', arguments: { command: "echo x >> 'openspec/changes/x/tasks.md'" } } as never)).toBeUndefined();
  });
  it('F3: 引号包裹的源码路径写拒绝（剥壳后仍落源码）', () => {
    expect(guard({ name: 'bash', arguments: { command: "echo x > 'src/foo.ts'" } } as never)).toContain('openspec/changes');
    expect(guard({ name: 'bash', arguments: { command: "echo x > '../src/foo.ts'" } } as never)).toContain('openspec/changes');
  });
  it('FP-reg3: bash 无空格重定向写仍拒绝（>f 是 bash 合法写，bash 分支不动）', () => {
    expect(guard({ name: 'bash', arguments: { command: 'echo x>f' } } as never)).toContain('openspec/changes');
  });
  it('FP-reg4: bash 2>/dev/null 只读重定向放行（fd2 豁免不回归）', () => {
    expect(guard({ name: 'bash', arguments: { command: 'echo x 2>/dev/null' } } as never)).toBeUndefined();
  });
  it('FP-reg5: git add 仍拒绝（git 文案）', () => {
    expect(guard({ name: 'bash', arguments: { command: 'git add src/foo.ts' } } as never)).toContain('git');
  });
  it('FP-reg6: openspec 裸 write 放行（allow 标记语义不回归）', () => {
    expect(guard({ name: 'write', arguments: { file_path: '/ws/main/openspec/changes/x/design.md', content: 'x' } } as never)).toBeUndefined();
  });
  // ── 2026-11-26 P 卡事故：三条真实误判（heredoc 正文的 > / node -e 只读 / 引号内 HTML 注释）──
  it('FP-incident1: 解释器 -e 只读探查放行（不再因缺 plan 标记判越界）', () => {
    expect(guard({ name: 'bash', arguments: { command: "node -e \"require('./package.json')\"" } } as never)).toBeUndefined();
    expect(guard({ name: 'bash', arguments: { command: "python3 -c \"import json;print(json.load(open('x.json')))\"" } } as never)).toBeUndefined();
  });
  it('FP-incident2: heredoc 正文里的 > 与 HTML 注释不当作重定向', () => {
    const command = "cd /ws/main/openspec/changes/x && python3 - <<'EOF'\np='tasks.md'\ns=open(p).read()\ns=s.replace(f'<!-- dsh-task:{k} -->', f'[{v}] <!-- dsh-task:{k} -->')\nopen(p,'w').write(s)\nEOF";
    expect(guard({ name: 'bash', arguments: { command } } as never)).toBeUndefined();
  });
  it('FP-incident3: 相对路径按 cd 后的工作目录解析（tasks.md 在 plan 目录内）', () => {
    const command = "cd /ws/main/openspec/changes/x && python3 - <<'EOF'\nopen('tasks.md','w').write(s)\nEOF";
    expect(guard({ name: 'bash', arguments: { command } } as never)).toBeUndefined();
    // 同一条命令若 cd 到仓库根，tasks.md 就落在源码树，必须拒绝
    const outside = "cd /ws/main && python3 - <<'EOF'\nopen('tasks.md','w').write(s)\nEOF";
    expect(guard({ name: 'bash', arguments: { command: outside } } as never)).toContain('openspec/changes');
  });
  it('FP-incident4: 目标无法确认时文案说明「无法确认」，不断言改了源码', () => {
    const denied = guard({ name: 'bash', arguments: { command: 'node -e "fs.writeFileSync(process.argv[1], x)"' } } as never);
    expect(denied).toContain('无法确认');
    expect(denied).not.toContain('禁止改动源码');
  });
});

describe('buildReadOnlyWriteGuard（I2：全名拦截——repo 外/workspace 内写一律拒）', () => {
  const wg = buildReadOnlyWriteGuard('/ws/main');
  it('PT/DT/W shared bash boundary denies Git global-option mutations and keeps read verbs', () => {
    const guards = [buildReadOnlyWriteGuard('/ws/main'), buildDTWriteGuard('/ws/main', 'ch_1'), buildKbWriteGuard('/tmp/kb')];
    for (const guard of guards) {
      for (const command of [
        'git --no-pager merge main', 'git -c x=y merge main', 'git status; git --no-pager merge main', 'git --unexpected status',
        'git diff --output=/ws/main/src/leak.ts HEAD', 'git diff --output "/ws/main/src/leak.ts" HEAD',
        'git show -o "/ws/main/src/leak.ts" HEAD',
        "git log '--output=/ws/main/src/leak.ts' -1", 'git fsck --lost-found',
      ]) {
        expect(guard({ name: 'bash', arguments: { command } }), command).toMatch(/Git|git/);
      }
      for (const command of [
        'git status', 'git --no-pager show HEAD', 'git -c x=y diff HEAD',
        'git rev-list --count HEAD', 'git merge-base main feat', 'git grep -o pattern HEAD',
      ]) {
        expect(guard({ name: 'bash', arguments: { command } }), command).toBeUndefined();
      }
    }
  });
  it('I2: 直接写工具 repo 外路径拒绝（write file_path=/tmp/x）', () => {
    expect(wg({ name: 'write', arguments: { file_path: '/tmp/x', content: 'x' } } as never)).toMatch(/write-to-repo-source-denied/);
  });
  it('I2: 直接写工具 repo 内源码拒绝（write file_path=<repo>/src/foo.ts）', () => {
    expect(wg({ name: 'write', arguments: { file_path: '/ws/main/src/foo.ts', content: 'x' } } as never)).toMatch(/write-to-repo-source-denied/);
  });
  it('I2: bash 写标记 repo 外目标拒绝（echo x > /tmp/x）', () => {
    expect(wg({ name: 'bash', arguments: { command: 'echo x > /tmp/x' } } as never)).toMatch(/write-to-repo-source-denied/);
  });
  it('I2: bash 写标记 repo 内目标拒绝（echo x > <repo>/src/foo.ts）', () => {
    expect(wg({ name: 'bash', arguments: { command: 'echo x > /ws/main/src/foo.ts' } } as never)).toMatch(/write-to-repo-source-denied/);
  });
  it('I2: 只读命令仍放行（cat / git show）', () => {
    expect(wg({ name: 'bash', arguments: { command: 'cat /tmp/a.ts' } } as never)).toBeUndefined();
    expect(wg({ name: 'bash', arguments: { command: 'git -C /ws/main show HEAD' } } as never)).toBeUndefined();
  });
  // R5：语言工具链标记只在链审计侧生效，不进只读护栏——否则 DT/W/PT 在 Go/Flutter 项目无法跑测试取证
  it('R5: 工具链测试命令在只读护栏放行（DT 可跑 go test/gradle/xcodebuild）', () => {
    const guards = [buildReadOnlyWriteGuard('/ws/main'), buildDTWriteGuard('/ws/main', 'ch_1')];
    for (const command of ['go test ./...', 'go build ./...', './gradlew test', 'flutter test', 'xcodebuild -scheme App test', 'cargo test', 'mvn test', 'dotnet test']) {
      for (const guard of guards) {
        expect(guard({ name: 'bash', arguments: { command } }), command).toBeUndefined();
      }
    }
    // 命令本身不含文件写标记，只由审计侧工具链正则识别（护栏零改动的机械证据）
    expect(BASH_WRITE_RE.test('go test ./...')).toBe(false);
    expect(AUDIT_TOOLCHAIN_RE.test('go test ./...')).toBe(true);
    expect(AUDIT_TOOLCHAIN_RE.test('go vet ./...')).toBe(false); // 仅 build|test|mod 计入
    expect(AUDIT_TOOLCHAIN_RE.test('xcodebuild -scheme App test')).toBe(true);
  });
});

describe('DT 写闸门 = 不得修改交付仓库与代码文件（2026-12-10 纠正：不是「禁止一切写」）', () => {
  const repo = '/ws/main';
  const dt = buildDTWriteGuard(repo, 'ch_1');
  // 真实事故命令：DT 复核导出清单的只读断言脚本（fs.readFileSync 被旧闸门当写标记误拒 38 次）
  const readOnlyProbe = "node -e \"const fs=require('fs');const s=fs.readFileSync('src/utils/common.js','utf8');"
    + "const b=s.slice(s.lastIndexOf('export {'));console.log('OK: exports');\"; echo \"EXIT_CODE=$?\"";

  it('只读探查（解释器 -e 内只有 fs.readFileSync）→ 放行', () => {
    expect(dt({ name: 'bash', arguments: { command: readOnlyProbe } } as never)).toBeUndefined();
  });
  it('只读探查（python3 -c 只读）→ 放行', () => {
    expect(dt({ name: 'bash', arguments: { command: "python3 -c \"import json;print(json.load(open('x.json')))\"" } } as never)).toBeUndefined();
  });
  it('解释器内确有写 API → 按写目标判定（仓库内/代码文件拒，仓库外临时文件放行）', () => {
    expect(dt({ name: 'bash', arguments: { command: "node -e \"require('fs').writeFileSync('/ws/main/src/foo.ts','x')\"" } } as never))
      .toMatch(/write-to-repo-source-denied/);
    expect(dt({ name: 'bash', arguments: { command: "node -e \"require('fs').writeFileSync('/other/src/a.ts','x')\"" } } as never))
      .toMatch(/write-to-repo-source-denied/);
    expect(dt({ name: 'bash', arguments: { command: "node -e \"require('fs').writeFileSync('/tmp/scratch.txt','x')\"" } } as never))
      .toBeUndefined();
  });
  it('openSync 写模式 → 拒绝（补齐漏网写 API）', () => {
    expect(dt({ name: 'bash', arguments: { command: "node -e \"require('fs').openSync('/ws/main/src/foo.ts','w')\"" } } as never))
      .toMatch(/write-to-repo-source-denied/);
  });
  it('交付仓库内任何写 → 拒绝（仓库内容即交付物，改非代码文件也会让交付证据失效）', () => {
    expect(dt({ name: 'bash', arguments: { command: 'touch /ws/main/a.txt' } } as never)).toMatch(/write-to-repo-source-denied/);
    expect(dt({ name: 'bash', arguments: { command: 'echo x > /ws/main/src/foo.ts' } } as never)).toMatch(/write-to-repo-source-denied/);
    expect(dt({ name: 'write', arguments: { file_path: '/ws/main/README.md' } } as never)).toMatch(/write-to-repo-source-denied/);
  });
  it('仓库外的代码文件写 → 拒绝（不得改其它仓库源码）', () => {
    expect(dt({ name: 'bash', arguments: { command: 'echo x > /other/src/a.ts' } } as never)).toMatch(/write-to-repo-source-denied/);
  });
  it('仓库外的非代码文件写 → 放行（临时草稿不是交付物）', () => {
    expect(dt({ name: 'bash', arguments: { command: 'echo x > /tmp/scratch.md' } } as never)).toBeUndefined();
    expect(dt({ name: 'write', arguments: { file_path: '/tmp/scratch.md' } } as never)).toBeUndefined();
  });
  it('写目标不可解析 → fail-closed 拒绝', () => {
    expect(dt({ name: 'bash', arguments: { command: 'node -e "fs.writeFileSync(process.argv[1], x)"' } } as never))
      .toMatch(/write-to-repo-source-denied/);
  });
  it('git 变更动词仍拒绝（与写面范围无关）', () => {
    expect(dt({ name: 'bash', arguments: { command: 'git add src/foo.ts' } } as never)).toMatch(/Git|git/);
  });
  it('内联脚本里提到 git 只读动词 → 放行（不是 shell git 命令，原为误拒）', () => {
    expect(dt({ name: 'bash', arguments: {
      command: "python3 -c \"import subprocess; print(subprocess.check_output(['git','show','HEAD:src/utils/common.js']).decode())\"",
    } } as never)).toBeUndefined();
    expect(dt({ name: 'bash', arguments: { command: 'sh -c "git show HEAD:src/utils/common.js"' } } as never)).toBeUndefined();
  });
  it('内联脚本里出现 git 变更动词 → 拒绝', () => {
    expect(dt({ name: 'bash', arguments: {
      command: "python3 -c \"import subprocess; subprocess.run(['git','commit','-m','x'])\"",
    } } as never)).toMatch(/Git|git/);
    expect(dt({ name: 'bash', arguments: { command: 'sh -c "git commit -m x"' } } as never)).toMatch(/Git|git/);
  });
  it('git update-index --assume-unchanged → 拒绝（改索引会把漂移藏起来，正是交付校验要挡的）', () => {
    const reason = dt({ name: 'bash', arguments: { command: 'git update-index --assume-unchanged pnpm-lock.yaml' } } as never);
    expect(reason).toMatch(/Git|git/);
    expect(reason).toMatch(/如实报告|人工还原/);
  });
  it('PT/W 严格闸门语义不变：仓库外写与解释器 -e 一律拒', () => {
    const strict = buildReadOnlyWriteGuard(repo);
    expect(strict({ name: 'bash', arguments: { command: 'echo x > /tmp/x' } } as never)).toMatch(/write-to-repo-source-denied/);
    expect(strict({ name: 'bash', arguments: { command: readOnlyProbe } } as never)).toMatch(/write-to-repo-source-denied/);
    expect(strict({ name: 'write', arguments: { file_path: '/tmp/x' } } as never)).toMatch(/write-to-repo-source-denied/);
  });
});
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

interface PresetRow { id?: string; name?: string; disabled?: boolean }

/** 读取包内裁剪组合文件（D22：随包分发 personas/<preset-id>/agent.cordis.yml）。 */
function loadComposition(presetId: string): PresetRow[] {
  const filePath = join(REPO_ROOT, 'personas', presetId, 'agent.cordis.yml');
  expect(existsSync(filePath), 'missing composition: ' + filePath).toBe(true);
  // 用真实 loader 方言解析（entryListSchema 处理 !!js 标量），与 agent-presets 加载语义一致
  const parsed = load(readFileSync(filePath, 'utf8'), { schema: entryListSchema }) as unknown;
  if (!Array.isArray(parsed)) throw new Error('composition must be a list of rows: ' + presetId);
  return parsed as PresetRow[];
}

const rowIds = (rows: PresetRow[]): string[] => rows.map((r) => r.id).filter((x): x is string => Boolean(x));

describe('role preset trimming (D22: per-role minimal capability, no full code preset)', () => {
  // P 禁用的基座能力（对应设计 §4 裁剪列）；2026-12-14 起 P 开放 tool-skill
  // （仅 office 技能激活）与 tool-office（office_render/convert/recalculate），
  // 但 skill-filesystem 仍禁；W 不获得 office 基座，仍禁 skill-filesystem/tool-skill，
  // 并自 2026-09-09 起开放 tool-web（web_search/web_fetch 联网收集外部事实供 prefetch_external 落盘）。
  const P_BANNED = [
    'tool-presentation', // run_code
    'tool-jobs',
    'skill-filesystem',
    'tool-goal',
    'planning',
    'compaction',
    'delegation', // subagent/fork/workflow/ralph
    'tool-ask-user',
    'tool-todo',
    'tool-web',
  ];
  const W_BANNED = P_BANNED.filter((id) => id !== 'tool-web');
  it('kanban-p: keeps persona/instructions/bash/fs/fs-search/skill(office)/office; no run_code/jobs/filesystem-skill/goal/plan/compaction/delegation/web/todo/ask-user', () => {
    const list = rowIds(loadComposition('kanban-p'));
    expect(list).toEqual(expect.arrayContaining(['persona', 'agent-instructions', 'tool-bash', 'tool-fs', 'tool-fs-search', 'tool-skill', 'tool-office']));
    for (const banned of P_BANNED) expect(list, 'kanban-p must not contain ' + banned).not.toContain(banned);
    // 明确断言无 delegation 子行（subagent / workflow / ralph）
    expect(list.some((id) => id.startsWith('tool-subagent') || id === 'tool-workflow' || id === 'tool-ralph')).toBe(false);
  });
  it('kanban-w: keeps persona/instructions/bash/fs/fs-search/tool-web; no skill/jobs/goal/plan/compaction/delegation/todo/ask-user', () => {
    const list = rowIds(loadComposition('kanban-w'));
    expect(list).toEqual(expect.arrayContaining(['persona', 'agent-instructions', 'tool-bash', 'tool-fs', 'tool-fs-search', 'tool-web']));
    for (const banned of W_BANNED) expect(list, 'kanban-w must not contain ' + banned).not.toContain(banned);
    expect(list).not.toContain('tool-skill');
    expect(list.some((id) => id.startsWith('tool-subagent') || id === 'tool-workflow' || id === 'tool-ralph')).toBe(false);
  });
  it('kanban-v (R21 butler·orchestrator): persona/instructions ONLY — zero execution/exploration tools', () => {
    const list = rowIds(loadComposition('kanban-v'));
    expect(list).toEqual(expect.arrayContaining(['persona', 'agent-instructions']));
    // 零执行能力（R21：V disabled browser/file/web/search/delegation/code_execution；只路由）
    for (const banned of ['tool-bash', 'tool-pwsh', 'tool-fs', 'tool-fs-search', 'tool-presentation', 'tool-jobs', 'skill-filesystem', 'tool-skill', 'tool-goal', 'planning', 'compaction', 'delegation', 'tool-ask-user', 'tool-todo', 'tool-web']) {
      expect(list, 'kanban-v must not contain ' + banned).not.toContain(banned);
    }
    expect(list.some((id) => id.startsWith('tool-subagent') || id === 'tool-workflow' || id === 'tool-ralph')).toBe(false);
  });
  it('kanban-d: keeps full dev set + delegation(spawn/fork/control incl. list_agents) + skill(office)/office; no filesystem-skill/goal/workflow/ralph/plan-mode/web', () => {
    const list = rowIds(loadComposition('kanban-d'));
    expect(list).toEqual(expect.arrayContaining([
      'persona', 'agent-instructions', 'tool-bash', 'tool-fs', 'tool-fs-search',
      'tool-jobs', 'tool-todo', 'tool-ask-user', 'tool-presentation',
      'tool-skill', 'tool-office',
      // D delegation inherits permissions and attributes artifacts to its feature branch.
      'tool-subagent', 'tool-subagent-fork', 'tool-subagent-control',
    ]));
    // 宿主 0.2.2-rc.1 起 list_agents 由 tool-subagent-control 的 apply() 注册，独立子路径行
    // （'@deepseek-ai/dsh-tool-subagent-control/list-agents'）已无 exports，存在即整份 preset 挂载失败。
    expect(list).not.toContain('tool-subagent-list-agents');
    for (const banned of ['tool-goal', 'planning', 'tool-web', 'tool-workflow', 'tool-ralph', 'skill-filesystem']) {
      expect(list, 'kanban-d must not contain ' + banned).not.toContain(banned);
    }
  });
  it('kanban-d tool-presentation mode is native（直接 bash/kanban_* 可调用）', () => {
    const rows = loadComposition('kanban-d');
    const pres = rows.find((r) => r.id === 'tool-presentation');
    expect(pres).toBeTruthy();
    // 宿主 0.2.1 起 mode 仅 native|ptc 且互斥：ptc 下直呼 bash/kanban_* 一律 UNKNOWN_TOOL，
    // native 下无 run_code。D 的组合面是直接调用，故 native（both 已从上游移除）。
    expect((pres as { config?: { mode?: string } }).config?.mode).toBe('native');
  });
  it('kanban-dt tool-presentation mode is native（验证命令走 bash/fs）', () => {
    const rows = loadComposition('kanban-dt');
    const pres = rows.find((r) => r.id === 'tool-presentation');
    expect(pres).toBeTruthy();
    expect((pres as { config?: { mode?: string } }).config?.mode).toBe('native');
  });
  it('kanban-dt: spawn-only delegation (parallel read-only review); no fork/control/goal/workflow/ralph', () => {
    const list = rowIds(loadComposition('kanban-dt'));
    expect(list).toEqual(expect.arrayContaining(['persona', 'agent-instructions', 'tool-bash', 'tool-fs', 'tool-fs-search', 'tool-presentation', 'tool-subagent']));
    for (const banned of ['tool-subagent-fork', 'tool-subagent-control', 'tool-subagent-list-agents', 'tool-goal', 'tool-workflow', 'tool-ralph', 'planning', 'tool-web']) {
      expect(list, 'kanban-dt must not contain ' + banned).not.toContain(banned);
    }
  });
  it('kanban-d: subagent rows cap delegation depth at 1 (子代理不得再派子代理)', () => {
    const rows = loadComposition('kanban-d');
    const maxDepth = (id: string): unknown => (rows.find((r) => r.id === id) as { config?: { maxDepth?: number } } | undefined)?.config?.maxDepth;
    expect(maxDepth('tool-subagent')).toBe(1);
    expect(maxDepth('tool-subagent-fork')).toBe(1);
  });
  it('kanban-dt: subagent row caps delegation depth at 1', () => {
    const rows = loadComposition('kanban-dt');
    const sub = rows.find((r) => r.id === 'tool-subagent') as { config?: { maxDepth?: number } } | undefined;
    expect(sub?.config?.maxDepth).toBe(1);
  });
  it('kanban-d preset keeps delegation depth at 1', () => {
    const rows = loadComposition('kanban-d');
    const maxDepth = (id: string): unknown => (rows.find((r) => r.id === id) as { config?: { maxDepth?: number } } | undefined)?.config?.maxDepth;
    expect(maxDepth('tool-subagent')).toBe(1);
    expect(maxDepth('tool-subagent-fork')).toBe(1);
  });
  it('agent-runner mounts kanban-<role> trimmed preset (not full code) for p/w/d', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runner-preset-'));
    try {
      const store = new FileEventStore(dir);
      await seedControlledV2Chain(store, { id: 'ch_trimpreset', title: 'c', ownerSessionId: 's', workspaceDir: '/ws/main' });
      const svc = new KanbanService(store);
      const chain = (await svc.snapshot()).chains.get('ch_trimpreset')!;
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: '', out_of_scope: '' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      const t = await seedV2TaskStateForDownstreamTest(svc, { chainId: chain.id, title: 'p1', assignee: 'p', mode: 'openspec' }, 'v');
      const index = createContractExecutionFixture().index;
      const active = index.active.get('chain-1');
      if (active) { index.active.delete('chain-1'); index.active.set(chain.id, active); }
      const budget = index.budgetLimits.get('chain-1:obligation-tests');
      if (budget) { index.budgetLimits.delete('chain-1:obligation-tests'); index.budgetLimits.set(chain.id + ':obligation-tests', budget); }
      for (const [key, value] of [...index.obligationBindings]) {
        if (key.startsWith('chain-1:')) { index.obligationBindings.delete(key); index.obligationBindings.set(chain.id + key.slice('chain-1'.length), value); }
      }
      const originalSnapshot = svc.snapshot.bind(svc);
      vi.spyOn(svc, 'snapshot').mockImplementation(async () => {
        const state = await originalSnapshot();
        state.contracts = index;
        return state;
      });
      const mounts: string[] = [];
      const fakePresets = { mount: async (_ctx: unknown, id?: string) => { mounts.push(id ?? ''); } };
      let capturedSetup: unknown = null;
      const agents = {
        create: async (o: { setup?: unknown }) => {
          capturedSetup = o.setup;
          return { agent: { followup: vi.fn(), whenIdle: vi.fn(async () => {}), session: { events: [{ type: 'tool-call', name: 'kanban_complete' }] } } };
        },
      };
      // V2 dispatch verifies the session through host persistence; a fake that cannot
      // answer stat/flush is reported as session-persistence-unavailable and never dispatches.
      const fakePersistence = { stat: async () => undefined, flush: async () => {} };
      const ctx = {
        get: (n: string) => (n === 'agents' ? agents
          : n === 'agentPresets' ? fakePresets
          : n === 'sessionPersistence' ? fakePersistence
          : undefined),
      };
      const runner = new AgentRunner(ctx as never, svc, { getEffective: () => ({}) } as never, {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      const setup = capturedSetup as (agentCtx: unknown) => Promise<void>;
      const registeredTools = new Map<string, { name?: string }>();
      const toolRegistry = {
        register: (def: { name?: string }) => { if (def.name) registeredTools.set(def.name, def); return () => {}; },
        get: (name: string) => registeredTools.get(name),
        schemas: () => [...registeredTools.values()].map((def) => ({ name: String(def.name) })),
        guard: () => () => {},
        restrict: () => () => {},
      };
      const agentCtx = {
        get: (n: string) => (n === 'agentPresets' ? fakePresets : n === 'tools' ? toolRegistry : undefined),
        tools: toolRegistry,
        agent: { session: { append: vi.fn() } },
        on: () => () => {}, // setup 注册 agent/request waterfall（强制思考等级）需要 on
      };
      await setup(agentCtx);
      expect(mounts).toEqual(['kanban-p']);
      expect(mounts).not.toContain('code');
      expect(registeredTools.has('kanban_complete')).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
import { installRolePresets, userPresetsRoot } from '../../src/roles/preset-installer.js';

describe('role preset installer (D22: runtime write to $DSH_HOME/.agent-presets)', () => {
  it('installs kanban-v/p/w/d/pt/dt composition files under $DSH_HOME/.agent-presets (idempotent)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-home-'));
    const prev = process.env.DSH_HOME;
    try {
      process.env.DSH_HOME = dir;
      const installed = await installRolePresets({}, { registerWaitMs: 5 });
      expect(installed.dirWritten.sort()).toEqual(['kanban-d', 'kanban-dt', 'kanban-p', 'kanban-pt', 'kanban-v', 'kanban-w', 'swarm']);
      for (const id of ['kanban-v', 'kanban-p', 'kanban-w', 'kanban-d', 'kanban-pt', 'kanban-dt', 'swarm']) {
        const comp = join(userPresetsRoot(), id, 'agent.cordis.yml');
        expect(existsSync(comp), 'missing ' + comp).toBe(true);
        const list = rowIds(loadComposition(id)); // 复用真实 loader 方言解析已安装副本
        expect(list.length).toBeGreaterThan(0);
      }
      // 幂等：再次安装不报错、文件仍存在
      const again = await installRolePresets({}, { registerWaitMs: 5 });
      expect(again.dirWritten.sort()).toEqual(['kanban-d', 'kanban-dt', 'kanban-p', 'kanban-pt', 'kanban-v', 'kanban-w', 'swarm']);
    } finally {
      if (prev === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);
});

describe('DT completed-session delivery roots', () => {
  it('resolves all D anchors instead of treating the chain workspace as the only protected root', () => {
    const reviewer = { id: 't_reviewer', chainId: 'ch_multi', assignee: 'dt', mode: 'review-impl', status: 'running', parents: ['t_delivery'] };
    const delivery = { id: 't_delivery', chainId: 'ch_multi', assignee: 'd', mode: 'execute', status: 'done' };
    const state = {
      tasks: new Map([[reviewer.id, reviewer], [delivery.id, delivery]]),
      chains: new Map([[ 'ch_multi', { id: 'ch_multi', executionContractVersion: 2, workspaceDir: '/chain/workspace' } ]]),
      handoffs: new Map(),
      runtime: { deliveryAnchors: new Map([[delivery.id, [
        { repoDir: '/approved/main', worktreeDir: '/bound/main', branch: 'feature/main' },
        { repoDir: '/approved/additional', worktreeDir: '/bound/additional', branch: 'feature/additional' },
      ]]]) },
    };
    const kanban = { snapshotSync: () => state } as never;
    const guard = buildCompletedRoleSessionGuard(kanban);
    const agent = { id: 'kbn-t_reviewer', session: { header: { id: 'kbn-t_reviewer', cwd: '/chain/workspace' } } };

    expect(guard({ name: 'edit', arguments: { file_path: '/bound/additional/delivery.txt' }, agent }))
      .toMatch(/write-to-repo-source-denied/);
    expect(guard({ name: 'bash', arguments: { command: 'touch /bound/main/delivery.txt' }, agent }))
      .toMatch(/write-to-repo-source-denied/);
  });
});

describe('subagent tree guard (0.1.0 delegation: DT 子代理强制只读，D 系放行)', () => {
  const dtHeader = { cwd: '/ws/repo', parentSession: 'kbn-t_dtx', agentPreset: 'kanban-dt' };
  const dHeader = { cwd: '/ws/repo', parentSession: 'kbn-t_dx', agentPreset: 'kanban-d' };
  const mainSubHeader = { cwd: '/ws/repo', parentSession: 'user-main-session' };
  const exec = (name: string, args: unknown, header: Record<string, unknown> | undefined) =>
    ({ name, arguments: args, agent: header ? { session: { header } } : undefined }) as never;
  const guard = buildSubagentTreeGuard();

  it('DT subagent: direct write tool targeting repo → denied', () => {
    expect(guard(exec('edit', { file_path: '/ws/repo/src/a.ts' }, dtHeader))).toMatch(/write-to-repo-source-denied/);
  });
  it('DT subagent: bash write marker targeting repo → denied', () => {
    expect(guard(exec('bash', { command: 'touch /ws/repo/a.txt' }, dtHeader))).toMatch(/write-to-repo-source-denied/);
  });
  it('DT subagent: wiki_write resolved via chainId cache (registerDtTaskChain)', () => {
    registerDtTaskChain('t_dtx', 'ch_9');
    try {
      expect(guard(exec('wiki_write', { pagePath: 'projects/ws/ch_9/review/dt_1.md' }, dtHeader))).toBeUndefined();
      expect(guard(exec('wiki_write', { pagePath: 'projects/ws/ch_9/other.md' }, dtHeader))).toMatch(/wiki-write-outside-review-namespace/);
    } finally { unregisterDtTaskChain('t_dtx'); }
  });
  it('DT subagent: chainId unresolved → wiki_write fail-closed (deny all)', () => {
    expect(guard(exec('wiki_write', { pagePath: 'projects/ws/ch_9/review/dt_1.md' }, dtHeader))).toMatch(/wiki-write-outside-review-namespace/);
  });
  it('DT subagent: protects every bound delivery worktree when its session cwd is the chain workspace', () => {
    registerDtTaskChain('t_dtx', 'ch_9', ['/bound/main', '/bound/additional']);
    try {
      const workspaceHeader = { ...dtHeader, cwd: '/chain/workspace' };
      expect(guard(exec('edit', { file_path: '/bound/additional/delivery.txt' }, workspaceHeader))).toMatch(/write-to-repo-source-denied/);
      expect(guard(exec('bash', { command: 'touch /bound/main/delivery.txt' }, workspaceHeader))).toMatch(/write-to-repo-source-denied/);
    } finally { unregisterDtTaskChain('t_dtx'); }
  });
  it('D subagent: same writes → allowed (inherits D permission — RED LINE)', () => {
    expect(guard(exec('edit', { file_path: '/ws/repo/src/a.ts' }, dHeader))).toBeUndefined();
    expect(guard(exec('bash', { command: 'touch /ws/repo/a.txt' }, dHeader))).toBeUndefined();
    expect(guard(exec('run_code', { code: 'fs.writeFileSync("/ws/repo/src/a.ts","x")' }, dHeader))).toBeUndefined();
  });
  it('main-session subagent / no preset mark / headerless execution → untouched (fail-open)', () => {
    expect(guard(exec('edit', { file_path: '/ws/repo/src/a.ts' }, mainSubHeader))).toBeUndefined();
    expect(guard(exec('edit', { file_path: '/ws/repo/src/a.ts' }, undefined))).toBeUndefined();
    expect(guard(exec('edit', { file_path: '/ws/repo/src/a.ts' }, { cwd: '/ws/repo' }))).toBeUndefined();
  });
  it('getTaskChainId dep overrides module cache', () => {
    const g2 = buildSubagentTreeGuard({ getTaskChainId: () => 'ch_dep' });
    expect(g2(exec('wiki_write', { pagePath: 'projects/ws/ch_dep/review/x.md' }, dtHeader))).toBeUndefined();
  });
  it('DT parent-session (无 parentSession / 非 kbn- 前缀 parent) → 全局护栏不拦截 (pass-through，只读由 agent.ctx guard 兜底)', () => {
    // DT 父会话自身：parentSession 缺失或非 kbn- 前缀（如主会话直接派生），chainId 解析不到，
    // 全局护栏应放行（undefined）；其只读由 agent.ctx guard 保证，误拦会拒掉 DT 评审写入。
    expect(guard(exec('edit', { file_path: '/ws/repo/src/a.ts' }, { cwd: '/ws/repo', agentPreset: 'kanban-dt' }))).toBeUndefined();
    expect(guard(exec('wiki_write', { pagePath: 'projects/ws/ch_9/review/dt_1.md' }, { cwd: '/ws/repo', agentPreset: 'kanban-dt' }))).toBeUndefined();
    expect(guard(exec('edit', { file_path: '/ws/repo/src/a.ts' }, { cwd: '/ws/repo', parentSession: 'user-main-session', agentPreset: 'kanban-dt' }))).toBeUndefined();
  });
});

// ── Task 5（W 角色知识库双模式）：installRoleTools 按 kbMode 裁剪 W/D/DT wiki 工具 ──
async function registeredForWith(role: 'v' | 'p' | 'w' | 'd' | 'pt' | 'dt', opts: { kbMode: 'remote' | 'local' }) {
  const names: string[] = [];
  const ctx = { tools: { register: vi.fn((def: { name?: string }) => { names.push(def.name ?? ''); }) } };
  await installRoleTools(ctx as never, role, { kanban: {} as never, wiki: {} as never, kbMode: opts.kbMode });
  return names;
}

async function registeredWLocalWithPublication() {
  const definitions = new Map<string, { name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }>();
  const publishForTask = vi.fn(async (taskId: string, content: string, writer: {
    write(path: string, text: string): Promise<{ path: string }>;
    read(path: string): Promise<{ path: string; rawMd: string }>;
  }) => {
    const pagePath = 'wiki/sources/ch_local/t_local_w_' + 'a'.repeat(64) + '.md';
    await writer.write(pagePath, content);
    await writer.read(pagePath);
    return {
      pagePath,
      kbUrl: '',
      publication: {
        taskId,
        phase: 'w2' as const,
        sourceRefs: [],
        pagePath,
        contentDigest: 'a'.repeat(64),
        result: { path: pagePath, sha256: 'a'.repeat(64), mediaType: 'text/markdown', complete: true },
      },
      replayed: false,
    };
  });
  const ctx = {
    tools: {
      register: vi.fn((def: { name?: string }) => {
        definitions.set(def.name ?? '', def as { name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> });
        return () => {};
      }),
    },
    get: vi.fn((name: string) => name === 'kanban'
      ? { contractPublicationService: () => ({ publishForTask }) }
      : undefined),
  };
  const wiki = {
    write: vi.fn(async (path: string) => ({ path })),
    read: vi.fn(async (path: string) => ({ path, rawMd: '# local' })),
  };
  const kanban = {
    async snapshot() {
      return {
        tasks: new Map([['t_local_w', {
          id: 't_local_w',
          chainId: 'ch_local',
          assignee: 'w',
          mode: 'kb',
          status: 'running',
          parents: [],
        }]]),
        chains: new Map([['ch_local', { id: 'ch_local', executionContractVersion: 2 }]]),
        events: [],
      };
    },
  };
  await installRoleTools(ctx as never, 'w', {
    kanban: kanban as never,
    wiki: wiki as never,
    taskId: 't_local_w',
    kbMode: 'local',
  });
  return { definitions, publishForTask, wiki, ctx };
}

describe('installRoleTools kbMode（W 角色知识库双模式：D2 local 裁剪 / D9 remote 回归）', () => {
  it('local 模式：W 不注册 wiki 三原语，仍保留 prefetch 与 spec_card_view', async () => {
    const names = await registeredForWith('w', { kbMode: 'local' });
    expect(names).not.toContain('wiki_search');
    expect(names).not.toContain('wiki_read');
    expect(names).not.toContain('wiki_write');
    expect(names).toContain('prefetch_file');
    expect(names).toContain('spec_card_view');
  });
  it('local 模式：trusted publication service adds the bound local W writer', async () => {
    const { definitions, publishForTask, wiki } = await registeredWLocalWithPublication();
    expect(definitions.has('local_w_write')).toBe(true);
    expect(definitions.has('wiki_write')).toBe(false);
    const tool = definitions.get('local_w_write')!;
    const exec = { agent: { session: { header: { id: 'kbn-t_local_w', agentPreset: 'kanban-w' } } } };
    await expect(tool.execute({ pagePath: 'model-guess', content: '# local' }, exec)).resolves.toEqual({
      path: 'wiki/sources/ch_local/t_local_w_' + 'a'.repeat(64) + '.md',
      kb_url: '',
      page_path: 'wiki/sources/ch_local/t_local_w_' + 'a'.repeat(64) + '.md',
      publication: {
        sourceRefs: [],
        contentDigest: 'a'.repeat(64),
        resultRef: {
          path: 'wiki/sources/ch_local/t_local_w_' + 'a'.repeat(64) + '.md',
          sha256: 'a'.repeat(64),
          mediaType: 'text/markdown',
          complete: true,
        },
      },
    });
    expect(publishForTask).toHaveBeenCalledWith('t_local_w', '# local', expect.any(Object));
    expect(wiki.write).toHaveBeenCalledTimes(1);
    expect(wiki.read).toHaveBeenCalledTimes(1);
    const before = publishForTask.mock.calls.length;
    await expect(tool.execute({ pagePath: 'model-guess', content: '# local' })).rejects.toThrow(/actual execution identity/);
    expect(publishForTask).toHaveBeenCalledTimes(before);
  });
  it('local 模式：D/DT/P 不注册 remote wiki 工具', async () => {
    expect(await registeredForWith('d', { kbMode: 'local' })).not.toContain('wiki_read');
    expect(await registeredForWith('dt', { kbMode: 'local' })).not.toContain('wiki_write');
    expect(await registeredForWith('p', { kbMode: 'local' })).not.toContain('wiki_search');
    expect(await registeredForWith('p', { kbMode: 'local' })).not.toContain('wiki_read');
  });
  it('remote 模式：W/D/DT wiki 工具面与现状一致（回归）', async () => {
    expect(await registeredForWith('w', { kbMode: 'remote' })).toEqual(expect.arrayContaining(['wiki_search', 'wiki_read', 'wiki_write']));
    expect(await registeredForWith('d', { kbMode: 'remote' })).toEqual(expect.arrayContaining(['wiki_read', 'wiki_search']));
    expect(await registeredForWith('dt', { kbMode: 'remote' })).toEqual(expect.arrayContaining(['wiki_read', 'wiki_write']));
    const p = await registeredForWith('p', { kbMode: 'remote' });
    expect(p).toEqual(expect.arrayContaining(['wiki_read', 'wiki_search']));
    expect(p).not.toContain('wiki_write');
  });
});

describe('buildKbWriteGuard（D7/D10：路径感知）', () => {
  const root = '/tmp/fake-kb-root'; // 纯字符串判定，无需真实建目录
  const guard = buildKbWriteGuard(root);
  it('fs 写库根内绝对路径 → 放行', () => {
    expect(guard({ name: 'write', arguments: { path: root + '/wiki/entities/X.md' } })).toBeUndefined();
  });
  it('fs 写库根外 → 拒绝', () => {
    expect(guard({ name: 'write', arguments: { path: '/repo/src/a.ts' } })).toMatch(/write-to-repo-source-denied/);
  });
  it('fs 写 .. 穿越 → 拒绝', () => {
    expect(guard({ name: 'write', arguments: { path: root + '/../evil.md' } })).toMatch(/write-to-repo-source-denied/);
  });
  it('bash 重定向到库根内绝对路径 → 放行', () => {
    expect(guard({ name: 'bash', arguments: { command: 'echo x > ' + root + '/wiki/log.md' } })).toBeUndefined();
  });
  it('bash mkdir 库根内绝对路径 → 放行（extractWriteTargets 扩展）', () => {
    expect(guard({ name: 'bash', arguments: { command: 'mkdir -p ' + root + '/wiki/sources' } })).toBeUndefined();
  });
  it('bash 写仓库源码 → 拒绝', () => {
    expect(guard({ name: 'bash', arguments: { command: 'echo x > /repo/src/a.ts' } })).toMatch(/write-to-repo-source-denied/);
  });
  it('bash 相对路径写目标 fail-closed → 拒绝', () => {
    expect(guard({ name: 'bash', arguments: { command: 'mkdir -p wiki/sources' } })).toMatch(/write-to-repo-source-denied/);
  });
  it('bash 多目标动词：任一目标出库根 → 整条拒绝（C2 越权回归）', () => {
    expect(guard({ name: 'bash', arguments: { command: 'mkdir -p ' + root + '/wiki/x /repo/evil' } })).toMatch(/write-to-repo-source-denied/);
    expect(guard({ name: 'bash', arguments: { command: 'touch ' + root + '/wiki/a.md ' + root + '/../../evil.md' } })).toMatch(/write-to-repo-source-denied/);
  });
  it('bash cp 进库根 fail-closed 拒绝（accepted-risk：源路径不可信，用 write 工具替代）', () => {
    expect(guard({ name: 'bash', arguments: { command: 'cp /tmp/a.md ' + root + '/wiki/x.md' } })).toMatch(/write-to-repo-source-denied/);
  });
  it('只读命令不受影响', () => {
    expect(guard({ name: 'bash', arguments: { command: 'cat /repo/src/a.ts' } })).toBeUndefined();
  });
});

// ── Task 6（角色工具注册防御）：registry 直取→回退→全空告警 ─────────────────
describe('installRoleTools registry 解析防御（直取 .tools / ctx.get 回退 / 全空告警）', () => {
  const ERR_UNAVAILABLE = 'tool registry unavailable';
  const DBG_FALLBACK = 'ctx.get fallback';

  function spyErr() {
    return vi.spyOn(console, 'error').mockImplementation(() => {});
  }
  const msgs = (spy: ReturnType<typeof spyErr>) => spy.mock.calls.map((c) => String(c[0]));

  it('直取 agentCtx.tools 存在 → 注册成功、无回退/告警日志（现状不回归）', async () => {
    const names: string[] = [];
    const ctx = { tools: { register: vi.fn((def: { name?: string }) => { names.push(def.name ?? ''); }) } };
    const err = spyErr();
    try {
      await installRoleTools(ctx as never, 'v', { kanban: {} as never, wiki: {} as never });
      expect(names).toContain('kanban_create');
      expect(msgs(err).some((m) => m.includes(DBG_FALLBACK))).toBe(false);
      expect(msgs(err).some((m) => m.includes(ERR_UNAVAILABLE))).toBe(false);
    } finally { err.mockRestore(); }
  });

  it('无 .tools 但 ctx.get("tools") 返回带 register 的对象 → 注册落在回退 registry 上', async () => {
    const names: string[] = [];
    const fallbackRegistry = { register: vi.fn((def: { name?: string }) => { names.push(def.name ?? ''); }) };
    const ctx = { get: (n: string) => (n === 'tools' ? fallbackRegistry : undefined) };
    const err = spyErr();
    try {
      await installRoleTools(ctx as never, 'v', { kanban: {} as never, wiki: {} as never });
      expect(names).toContain('kanban_create');
      expect(fallbackRegistry.register).toHaveBeenCalled();
      expect(msgs(err).some((m) => m.includes(DBG_FALLBACK))).toBe(true);
      expect(msgs(err).some((m) => m.includes(ERR_UNAVAILABLE))).toBe(false);
    } finally { err.mockRestore(); }
  });

  it('ctx.get("tools") 无 register / 返回非对象 → fail closed', async () => {
    for (const bad of [undefined, {}, { register: 'not-a-fn' }]) {
      const ctx = { get: (n: string) => (n === 'tools' ? bad : undefined) };
      const err = spyErr();
      try {
        await expect(installRoleTools(ctx as never, 'p', { kanban: {} as never, wiki: {} as never })).rejects.toThrow(/tool registry unavailable.*role=p.*task=-.*ctxKeys=get/);
      } finally { err.mockRestore(); }
    }
  });

  it('两者皆无 → fail closed 并带 role/taskId/ctxKeys', async () => {
    const ctx = { agent: { session: {} } }; // 无 tools、get('tools') 无果；ctxKeys 应含 agent
    const err = spyErr();
    try {
      await expect(installRoleTools(ctx as never, 'v', { kanban: {} as never, wiki: {} as never, taskId: 't_9' })).rejects.toThrow(/tool registry unavailable.*role=v.*task=t_9.*ctxKeys=agent/);
    } finally { err.mockRestore(); }
  });
});

// ── 蜂群模式（swarm-mode-design §7）：buildSwarmSessionGuard 硬闸 ──
import { buildSwarmSessionGuard, buildPlanningChildGuard, isPlanningResearchChild } from '../../src/roles/toolsets.js';
import { activateMainSessionAgent } from '../../src/tools/main-session-activation.js';

describe('buildSwarmSessionGuard (蜂群硬闸)', () => {
  const swarm = (name: string, args: Record<string, unknown>) => ({ name, arguments: args, agent: { session: { header: { agentPreset: 'swarm', cwd: '/ws/repo' } } } });
  const other = (name: string, args: Record<string, unknown>) => ({ name, arguments: args, agent: { session: { header: { agentPreset: 'kanban-d', cwd: '/ws/repo' } } } });

  it('swarm 会话：Windows pwsh 写文件/改仓库/变更 git 全部拦下，只读查询放行', () => {
    const g = buildSwarmSessionGuard();
    const writes = [
      "Set-Content -Path a.ts -Value x",
      "Set-Content -Path 'C:\\ws\\repo\\a.ts' -Value x",
      "Remove-Item -Recurse -Force a.ts",
      "@'\nopen('a.ts','w').write('x')\n'@ | & python -X utf8 -",
      "& 'C:\\tools\\python.exe' -c \"open('a.ts','w').write('x')\"",
      "& 'C:\\tools\\go\\gofmt.exe' -w a.go",
      "1..3 | ForEach-Object { Set-Content -Path \"a$_.ts\" -Value x }",
      "[System.IO.File]::WriteAllText('a.ts', 'x')",
      "& { Remove-Item a.ts }",
      "echo hi > a.ts",
      "git push",
      "git commit -m x",
      "git worktree add /tmp/outside main",
    ];
    for (const command of writes) {
      expect(g(swarm('pwsh', { command })), command).toBeTruthy();
    }
    const reads = [
      "Get-Content a.ts -Raw",
      "Get-ChildItem -Path 'C:\\ws\\repo' -Directory",
      "git -C /ws/repo status",
      "Set-Location /ws/repo; git log --oneline -5",
      "Write-Host 'hi'; Get-Content a.ts",
      "git worktree add /ws/repo/.worktrees/w -b feat/x main",
    ];
    for (const command of reads) {
      expect(g(swarm('pwsh', { command })), command).toBeUndefined();
    }
  });

  it('swarm 会话：pwsh 写目标拒绝文案给出合法出路', () => {
    const g = buildSwarmSessionGuard();
    expect(g(swarm('pwsh', { command: 'Set-Content -Path a.ts -Value x' }))).toContain('只读查询');
  });

  it('内联脚本撇号注释/三引号字符串不吞写调用，只读撇号注释放行', () => {
    const g = buildSwarmSessionGuard();
    const denied = [
      ['pwsh', "@'\n# it's a comment\nopen('/ws/repo/a.php', 'wb').write(b'x')\n'@ | python -"],
      ['pwsh', 'python -c "# it\'s ok\nopen(\'/ws/repo/a.php\',\'wb\').write(b\'x\')"'],
      ['bash', `python3 -c "# it's a comment\nopen('/ws/repo/a.php', 'wb').write(b'x')"`],
      ['pwsh', "@'\nd = '/ws/repo'\ns = \"\"\"class A: pass # it's fine\"\"\"\nrel = 'a.php'\nopen(f'{d}/{rel}', 'wb').write(b'x')\n'@ | python -"],
      ['pwsh', "@'\n# don't touch\nfrom pathlib import Path\nPath('/ws/repo/a.ts').write_text('x')\n'@ | python -"],
    ] as const;
    for (const [tool, command] of denied) {
      expect(g(swarm(tool, { command })), command).toBeTruthy();
    }
    const allowedPwsh = [
      "@'\n# it's fine to read\nprint(open('/ws/repo/README.md', 'r').read())\n'@ | python -",
      "@'\n# don't worry\nprint(1 + 1)\n'@ | python -",
    ];
    for (const command of allowedPwsh) {
      expect(g(swarm('pwsh', { command })), command).toBeUndefined();
    }
    const allowedBash = [
      'python3 -c "# it\'s fine to read\nprint(open(\'/ws/repo/README.md\', \'r\').read())"',
      'python3 -c "# don\'t worry\nprint(1 + 1)"',
      "node -e \"const s = 'it\\'s fine'; console.log(s)\"",
    ];
    for (const command of allowedBash) {
      expect(g(swarm('bash', { command })), command).toBeUndefined();
    }
  });

  it('pwsh 变量命令头解析字面量赋值，未知动态命令头 fail-closed 且可改直写恢复', () => {
    const g = buildSwarmSessionGuard();
    const denied = [
      "$gofmt = 'C:\\D\\tools\\gofmt.exe'\n& $gofmt -w rpc/a.go",
      "$gofmt = 'C:\\D\\tools\\gofmt.exe'; & $gofmt -w a.go",
      '$py = \'D:\\tools\\python.exe\'; & $py -c "open(\'/ws/repo/a.php\',\'wb\').write(b\'x\')"',
      "$gitexe = 'git.exe'; & $gitexe commit -m x",
      '$g = \'git.exe\'; $g = $other; & $g commit -m x',
      '$unknown = $env:TOOL_PATH; & $unknown -w a.go',
      '& $neverDefined -w a.go',
      "$g = 'gofmt.exe'; & { & $g -w a.go }",
      "$gofmt='C:\\tools\\gofmt.exe';&$gofmt -w a.go",
      "$gofmt= 'gofmt.exe'; & $gofmt -w a.go",
      "&'C:\\tools\\gofmt.exe' -w a.go",
      "Set-Location 'C:\\D\\workspace\\src\\jz\\.worktree\\dev1224_answer_repay\\qwzs-msg'\n$go = 'C:\\D\\tools\\Go1.18\\go\\bin\\go.exe'\n$gofmt = 'C:\\D\\tools\\Go1.18\\go\\bin\\gofmt.exe'\n& $gofmt -w rpc/internal/logic/salesServiceProcessor_flow_test.go\n& $go vet ./rpc/internal/logic",
    ];
    for (const command of denied) {
      const reason = g(swarm('pwsh', { command }));
      expect(reason, command).toBeTruthy();
      expect(reason, command).toMatch(/只读查询|工作流 D 角色完成/);
    }
    const allowed = [
      "$go = 'C:\\D\\tools\\go.exe'; & $go version",
      "$go = 'C:\\D\\tools\\go.exe'; & $go test ./...",
      "$gitexe = 'git.exe'; & $gitexe status --short",
      "$go='go.exe';&$go version",
      'Get-Content rpc/a.go',
      "Get-Content $p -Raw | Select-String -Pattern 'mysql' | ForEach-Object { $_.ToString() }",
      'Select-String -Path $r -Pattern "function handler" -Context 0,8 | ForEach-Object { $_.Context.PreContext; $_.Line; $_.Context.PostContext }',
      'ForEach-Object { "$($_.LineNumber): $($_.Line.Trim())" }',
    ];
    for (const command of allowed) {
      expect(g(swarm('pwsh', { command })), command).toBeUndefined();
    }
  });

  it('pwsh && 与 $() 子表达式内的写与 git 变更全部拦截，字面量与只读子表达式放行', () => {
    const g = buildSwarmSessionGuard();
    const denied = [
      'Get-Content README.md && Set-Content -Path a.php -Value x',
      'Get-Item README.md && Set-Content -Path a.php -Value x',
      'cd qwzs && git commit -m x',
      'Write-Host $(Set-Content -Path a.php -Value x)',
      'Write-Host "$(git commit -m x)"',
      "Write-Host \"$(Set-Content -Path 'a.php' -Value ')')\"",
      'Write-Host "$(Write-Host $(git commit -m x))"',
      'Write-Host $(git commit -m x | Out-Null)',
      'Write-Host $(Set-Content -Path a.php -Value x; Get-Item a.php)',
      '& { Get-Item a.php; Set-Content -Path a.php -Value x }',
    ];
    for (const command of denied) {
      expect(g(swarm('pwsh', { command })), command).toBeTruthy();
    }
    const allowed = [
      'Get-Content README.md && git status',
      "Write-Host '$(Set-Content -Path a.php -Value x)'",
      'Write-Host "$(Get-Content README.md)"',
      'Write-Host $(git status | Select-Object -First 1)',
      '& { Get-Item a.php; git status }',
    ];
    for (const command of allowed) {
      expect(g(swarm('pwsh', { command })), command).toBeUndefined();
    }
  });

  it('git -C worktree add 按 -C 目录解析目标，外部仓库不漏放、仓内不误拒', () => {
    const g = buildSwarmSessionGuard();
    const winCwd = 'C:\\D\\workspace\\src\\jz';
    const winPwsh = (command: string) => g({ name: 'pwsh', arguments: { command }, agent: { session: { header: { agentPreset: 'swarm', cwd: winCwd } } } } as never);
    for (const command of [
      'git -C C:\\D\\other\\repo worktree add sub -b feat/x',
      'git -C C:\\D\\other\\repo worktree add C:\\D\\workspace\\src\\jz\\.worktree\\ok -b feat/x',
      'git -C C:\\D\\workspace\\src\\jz\\qwzs worktree add ..\\..\\..\\outside-wt -b feat/x',
    ]) expect(winPwsh(command), command).toBeTruthy();
    for (const command of [
      'git -C C:\\D\\workspace\\src\\jz\\qwzs worktree add C:\\D\\workspace\\src\\jz\\.worktree\\ok -b feat/x',
      'git -C qwzs worktree add sub-wt -b feat/x',
    ]) expect(winPwsh(command), command).toBeUndefined();

    for (const command of [
      'git -C /tmp worktree add /ws/repo/.worktree/ok -b feat/x',
      'git -C /ws/repo worktree add /tmp/outside -b feat/x',
    ]) expect(g(swarm('bash', { command })), command).toBeTruthy();
    for (const command of [
      'git -C /ws/repo worktree add /ws/repo/.worktree/ok -b feat/x',
      'git -C qwzs worktree add sub-wt -b feat/x',
    ]) expect(g(swarm('bash', { command })), command).toBeUndefined();
  });

  it('内联整除 // 不吞同行写调用、pwsh 括号多语句赋值全量检查、盘符 -C worktree add 不越界', () => {
    const g = buildSwarmSessionGuard();
    const winCwd = 'C:\\D\\workspace\\src\\jz';
    const winPwsh = (command: string) => g({ name: 'pwsh', arguments: { command }, agent: { session: { header: { agentPreset: 'swarm', cwd: winCwd } } } } as never);
    const winBash = (command: string) => g({ name: 'bash', arguments: { command }, agent: { session: { header: { agentPreset: 'swarm', cwd: winCwd } } } } as never);

    const deniedSwarmBash = [
      `python3 -c "x = 1 // 2; open('/ws/repo/a.php','w').write('x')"`,
      `python3 -c "print(7//2); open('/ws/repo/a.php','w').write('x')"`,
      `python3 -c "x = 1 // 2; import subprocess; subprocess.run(['git', 'commit', '-m', 'x'])"`,
    ];
    for (const command of deniedSwarmBash) {
      expect(g(swarm('bash', { command })), command).toBeTruthy();
    }
    const deniedWinPwsh = [
      "$x = (Write-Host a; Set-Content -Path C:\\D\\workspace\\src\\jz\\a.php -Value x)",
      "$x = (git status; git -C C:\\D\\workspace\\src\\jz commit -m x)",
      "$x = (Get-Item (Set-Content -Path C:\\D\\workspace\\src\\jz\\a.php -Value x))",
      "@'\nx = 1 // 2\nopen('C:\\D\\workspace\\src\\jz\\a.php', 'w').write('x')\n'@ | python -",
    ];
    for (const command of deniedWinPwsh) {
      expect(winPwsh(command), command).toBeTruthy();
    }
    for (const command of [
      'git -C C:/D/other/repo worktree add wt -b feat/x',
      'git -C C:/D/other/repo worktree add C:/D/workspace/src/jz/.worktree/ok -b feat/x',
    ]) expect(winBash(command), command).toBeTruthy();
    expect(winBash('git -C C:/D/workspace/src/jz/qwzs worktree add C:/D/workspace/src/jz/.worktree/ok -b feat/x')).toBeUndefined();

    for (const command of [
      "$x = (Get-Content README.md; git status)",
      'Write-Host (1 + 2)',
      "$files = @('a.php', 'b.php')",
      "Write-Host '(Set-Content a.php -Value x)'",
    ]) expect(winPwsh(command), command).toBeUndefined();
    for (const command of [
      `python3 -c "x = 1 // 2; print(open('/ws/repo/README.md').read())"`,
      `python3 -c "# comment with ' apostrophe\nprint(8 // 2)"`,
      `node -e "const x = 1; // comment\nconsole.log(x)"`,
    ]) expect(g(swarm('bash', { command })), command).toBeUndefined();
  });

  it('只读会话护栏同样覆盖 pwsh（DT / 独立评审走同一判定源）', () => {
    const dt = buildDTWriteGuard('/ws/repo', 'ch_1');
    const exec = { name: 'pwsh', arguments: { command: 'Set-Content -Path /ws/repo/a.ts -Value x' }, agent: { session: { header: { agentPreset: 'kanban-dt', cwd: '/ws/repo' } } } };
    expect(dt(exec as never)).toContain('write-to-repo-source-denied');
  });

  it('swarm 会话：只读 find 的 .git 路径文本与只读 python3 -c 放行，真实写仍拦', () => {
    const g = buildSwarmSessionGuard();
    const symlinkScan = `echo "--- matched symlinks (.js/.jsx/.vue/.cjs/.mjs) ---"; find . -type l \\( -name '*.js' -o -name '*.jsx' -o -name '*.vue' -o -name '*.cjs' -o -name '*.mjs' \\) -not -path './.git/*' 2>/dev/null | head -20; echo "--- count all symlinks ---"; find . -type l -not -path './.git/*' 2>/dev/null | wc -l`;
    const artifactRead = `cd ~/.dsh/storages/kanban/contract-artifacts/objects && for f in a.json b.json; do echo "== $f"; python3 -c "\nimport json\nd=json.load(open('$f'))\nprint(str(d)[:1200])\n"; done`;
    expect(g(swarm('bash', { command: symlinkScan }))).toBeUndefined();
    expect(g(swarm('bash', { command: artifactRead }))).toBeUndefined();
    expect(g(swarm('bash', { command: `python3 -c "open('$HOME/a.json','w').write('x')"` }))).toMatch(/write-to-repo-source-denied/);
  });

  it('swarm 会话：直接写工具拦截', () => {
    const g = buildSwarmSessionGuard();
    expect(g(swarm('write', { file_path: '/ws/repo/a.ts', content: 'x' }))).toContain('write-to-repo-source-denied');
  });

  it('swarm 会话：bash 写标记拦截（重定向/rm/touch）', () => {
    const g = buildSwarmSessionGuard();
    expect(g(swarm('bash', { command: 'echo hi > /ws/repo/a.ts' }))).toBeTruthy();
    expect(g(swarm('bash', { command: 'rm /ws/repo/a.ts' }))).toBeTruthy();
  });

  it('swarm 会话：git 反选——查询/clone/fetch/双态只读面放行，变更动词拦', () => {
    const g = buildSwarmSessionGuard();
    for (const cmd of [
      'git status', 'git log --oneline -5', 'git diff HEAD~1', 'git show abc', 'git rev-parse HEAD', 'git blame a.ts',
      'git -C /ws/repo log -1', 'git clone https://github.com/x/y.git /tmp/y', 'git fetch --all',
      // session 13 实测被老白名单误拦的查询面
      'git branch --all --no-color', 'git remote -v', 'git show-ref --heads --dereference',
      'git rev-list --count HEAD', 'git merge-base main feat', 'git tag -l v1*', 'git config --get user.name',
    ]) {
      expect(g(swarm('bash', { command: cmd }))).toBeUndefined();
    }
    for (const cmd of ['git push', 'git commit -m x', 'git checkout -b feat', 'git branch -d x', 'git config user.name x', 'git status && git push']) {
      expect(g(swarm('bash', { command: cmd }))).toContain('swarm-guard: 蜂群会话禁止 git 变更操作');
    }
  });

  it('P7 领队建隔离工作树：workspaceDir 内 worktree add 放行，越界/组合写与 remove/prune 等仍拦', () => {
    const g = buildSwarmSessionGuard();
    // workspaceDir 内新目录（相对/绝对路径、-b 建分支、--orphan 旗标、附加 commit-ish）→ 放行
    for (const cmd of [
      'git worktree add .worktrees/dev1',
      'git worktree add .worktrees/dev1 -b feat/x',
      'git worktree add --orphan .worktrees/w',
      'git worktree add /ws/repo/.worktrees/dev1 main',
      'git worktree list',
    ]) expect(g(swarm('bash', { command: cmd })), cmd).toBeUndefined();
    // workspaceDir 外、workspaceDir 本身、组合其他写、含重定向、引号变量展开逃逸 → 只读基座拒绝
    // （`"$HOME/x"`：剥引号文本 $ 消失但 token 取自原文，shell 运行时展开 → 原文含引号/$ fail-closed 拒）
    for (const cmd of [
      'git worktree add /tmp/w main',
      'git worktree add ../outside',
      'git worktree add .',
      'git worktree add w && rm -rf src',
      'git worktree add w > log.txt',
      'git worktree add "$HOME/x"',
      'X=../.. && git worktree add .worktrees/"$X"',
    ]) expect(g(swarm('bash', { command: cmd })), cmd).toContain('write-to-repo-source-denied');
    // remove/prune/move/lock/unlock 仍走双态反选（swarm-guard 文案）
    for (const cmd of [
      'git worktree remove w', 'git worktree prune', 'git worktree move a b', 'git worktree lock w', 'git worktree unlock w',
    ]) expect(g(swarm('bash', { command: cmd })), cmd).toContain('swarm-guard: 蜂群会话禁止 git 变更操作');
  });

  it('swarm 会话：扩权参数教学拦截（天花板会话带参必被宿主拒，教模型去参重试）', () => {
    const g = buildSwarmSessionGuard();
    expect(g(swarm('bash', { command: 'rtk git status', sandbox_permissions: 'danger-full-access', justification: 'Need inspect repository state.' }))).toContain('不要传 sandbox_permissions/justification 扩权参数');
    expect(g(swarm('write', { file_path: '/ws/repo/a.ts', content: 'x', justification: 'x' }))).toContain('不要传 sandbox_permissions/justification 扩权参数');
    // 去参后恢复 git 反选与只读基座判定
    expect(g(swarm('bash', { command: 'rtk git status' }))).toBeUndefined();
  });

  it('非 swarm 会话（kanban-d / 无 header）恒放行（角色自有护栏兜底）', () => {
    const g = buildSwarmSessionGuard();
    expect(g(other('write', { file_path: '/ws/repo/a.ts', content: 'x' }))).toBeUndefined();
    expect(g(other('bash', { command: 'git push' }))).toBeUndefined();
    expect(g({ name: 'bash', arguments: { command: 'git push' } })).toBeUndefined();
  });

  it('经斜杠指令激活的普通会话仍受领队只读护栏约束', () => {
    const g = buildSwarmSessionGuard({ readPreset: () => 'standard' });
    const agent = { session: { header: { agentPreset: 'standard', cwd: '/ws/repo' } } };
    expect(g({ name: 'pwsh', arguments: { command: 'Set-Content -Path a.ts -Value x' }, agent })).toBeUndefined();
    activateMainSessionAgent(agent);
    expect(g({ name: 'pwsh', arguments: { command: 'Set-Content -Path a.ts -Value x' }, agent })).toContain('write-to-repo-source-denied');
  });

  // 2026-09-17 实测：dsh web「蜂群模式」标签会话 header 落宿主默认 'ptc'，实际运行 swarm。
  // 只读 header 会让本闸对目标会话整体失效；注入统一读面（session-preset.ts）后必须收紧。
  it('preset 读面注入：header=ptc 但引擎真相=swarm → 硬闸照常生效', () => {
    const headerPtc = (name: string, args: Record<string, unknown>) =>
      ({ name, arguments: args, agent: { session: { header: { agentPreset: 'ptc', cwd: '/ws/repo' } } } });
    const gated = buildSwarmSessionGuard({ readPreset: () => 'swarm' });
    expect(gated(headerPtc('write', { file_path: '/ws/repo/a.ts', content: 'x' }))).toContain('write-to-repo-source-denied');
    expect(gated(headerPtc('bash', { command: 'git push' }))).toContain('swarm-guard');
    // 读面答非 swarm（同一 header）→ 放行，证明判定确实来自注入的读面而非 header
    const open = buildSwarmSessionGuard({ readPreset: () => 'ptc' });
    expect(open(headerPtc('write', { file_path: '/ws/repo/a.ts', content: 'x' }))).toBeUndefined();
  });
});

// ── 需求调查 planning child：统一身份判定 + 只读硬闸（B3/B4）──
describe('buildPlanningChildGuard (需求调查子代理)', () => {
  it('fences only standard children whose live parent is the swarm parent', () => {
    let childPreset = 'standard';
    let parentPreset = 'swarm';
    let parent: unknown = { id: 'parent-session' };
    const deps = {
      readPreset: () => childPreset,
      readParentPreset: () => parentPreset,
      resolveParentAgent: () => parent,
    };
    const guard = buildPlanningChildGuard(deps);
    const call = (name: string, args: Record<string, unknown> = {}) => ({
      name, arguments: args,
      agent: { session: { header: { origin: 'subagent', agentPreset: 'stale', parentSession: 'parent-session', cwd: '/ws/repo' } } },
    });
    expect(isPlanningResearchChild(call('write').agent, deps)).toBe(true);
    expect(guard(call('write', { file_path: '/ws/repo/x.ts', content: 'x' }))).toContain('write-to-repo-source-denied');
    expect(guard(call('bash', { command: 'git commit -m x' }))).toContain('swarm-guard');
    expect(guard(call('bash', { command: 'git status' }))).toBeUndefined();
    // P7 豁免仅限领队主会话：origin=subagent 的调查子代理不豁免 worktree add（fail-closed）
    expect(guard(call('bash', { command: 'git worktree add w' }))).toContain('swarm-guard');
    expect(guard(call('read', { file_path: '/ws/repo/x.ts' }))).toBeUndefined();

    parentPreset = 'kanban-d';
    expect(guard(call('write', { file_path: '/ws/repo/x.ts', content: 'x' }))).toBeUndefined();
    parentPreset = 'swarm';
    parent = undefined;
    expect(guard(call('write', { file_path: '/ws/repo/x.ts', content: 'x' }))).toBeUndefined();
    parent = { id: 'parent-session' };
    childPreset = 'kanban-d';
    expect(guard(call('write', { file_path: '/ws/repo/x.ts', content: 'x' }))).toBeUndefined();
  });

  it('allows only read-only Huashu page methods for planning children', () => {
    const deps = {
      readPreset: () => 'standard',
      readParentPreset: () => 'swarm',
      resolveParentAgent: () => ({ id: 'p' }),
    };
    const guard = buildPlanningChildGuard(deps);
    const call = (name: string, args: Record<string, unknown> = {}) => ({
      name, arguments: args,
      agent: { session: { header: { origin: 'subagent', parentSession: 'p', cwd: '/ws/repo' } } },
    });
    for (const name of [
      'mcp__huashu-chrome__read_text', 'mcp__huashu-chrome__navigate',
      'mcp__huashu-chrome__query', 'mcp__huashu-chrome__snapshot',
      'mcp__huashu-chrome__scroll', 'mcp__huashu-chrome__wait',
      'mcp__huashu-chrome__screenshot',
    ]) expect(guard(call(name)), name).toBeUndefined();
    expect(guard(call('mcp__huashu-chrome__screenshot', { savePath: '/tmp/child.png' }))).toContain('planning-child-tool-denied');
    expect(guard(call('mcp__huashu-chrome__screenshot', { savePath: '' }))).toContain('planning-child-tool-denied');
    for (const action of ['new', 'select', 'list']) {
      expect(guard(call('mcp__huashu-chrome__tabs', { action })), action).toBeUndefined();
    }
    for (const name of [
      'mcp__huashu-chrome__click', 'mcp__huashu-chrome__fill', 'mcp__huashu-chrome__type',
      'mcp__huashu-chrome__key', 'mcp__huashu-chrome__download', 'mcp__huashu-chrome__upload',
      'mcp__huashu-chrome__eval', 'mcp__huashu-chrome__fetch',
    ]) expect(guard(call(name)) ?? '', name).toContain('planning-child-tool-denied');
    for (const args of [{ action: 'close', tabId: 1 }, { action: 'click' }, {}]) {
      expect(guard(call('mcp__huashu-chrome__tabs', args)) ?? '', JSON.stringify(args)).toContain('planning-child-tool-denied');
    }
    for (const name of ['subagent', 'subagent_fork', 'interrupt_agent', 'planning_research_web', 'planning_checklist_save', 'kanban_route']) {
      expect(guard(call(name)) ?? '', name).toContain('planning-child-tool-denied');
    }
  });

  it('requires subagent origin and an injected parent resolver', () => {
    const deps = { readPreset: () => 'standard', readParentPreset: () => 'swarm' };
    const child = { session: { header: { origin: 'subagent', parentSession: 'parent-session' } } };
    expect(isPlanningResearchChild(child, deps)).toBe(false);
    const withResolver = { ...deps, resolveParentAgent: () => ({ id: 'parent-session' }) };
    expect(isPlanningResearchChild(child, withResolver)).toBe(true);
    expect(isPlanningResearchChild({ session: { header: { origin: 'main', parentSession: 'parent-session' } } }, withResolver)).toBe(false);
    expect(isPlanningResearchChild({ session: { header: { origin: 'subagent' } } }, withResolver)).toBe(false);
  });
});

// ── 独立评审（standalone DT）：buildStandaloneDtGuard 全局 guard ──
import { buildStandaloneDtGuard, registerStandaloneReviewerTools, isRoleComposed } from '../../src/roles/toolsets.js';
import { markRoleComposition } from '../../src/dispatcher/session-identity.js';

describe('buildStandaloneDtGuard (独立评审全局 guard)', () => {
  // 独立 DT fake：preset=kanban-dt、无角色组合标记、session id 非 kbn- 前缀（dsh web 直聊形态）
  const standaloneAgent = { id: 'web-sess-1', session: { header: { agentPreset: 'kanban-dt', cwd: '/ws/repo' } } };
  const exec = (name: string, args: unknown, agent: unknown = standaloneAgent) =>
    ({ name, arguments: args, agent }) as never;
  const g = buildStandaloneDtGuard();

  it('①独立 DT bash：git 查询/clone/fetch/裸 checkout·switch 放行（反选：仅禁变更）', () => {
    for (const cmd of [
      'git status', 'git log --oneline -5', 'git clone https://github.com/x/y.git /tmp/y', 'git clone -o upstream https://github.com/x/y.git /tmp/y', 'git --no-pager clone https://github.com/x/y.git /tmp/y', 'git -C /ws/repo fetch --all', 'git -c x=y fetch --all',
      'echo hi && git diff HEAD~1',
      // 查询补充与双态动词只读面
      'git rev-list --count HEAD', 'git merge-base main feat', 'git cat-file -t abc', 'git reflog',
      'git branch', 'git branch -a -v', 'git tag', 'git tag -l v1*', 'git stash list', 'git stash show',
      'git remote -v', 'git remote get-url origin', 'git worktree list', 'git config --get user.name', 'git config --list',
      // 裸切换放行（用户决策：checkout/switch 裸切分支）
      'git checkout main', 'git checkout -q feat && git diff HEAD~1', 'git switch main',
    ]) {
      expect(g(exec('bash', { command: cmd }))).toBeUndefined();
    }
  });

  it('①-a 独立 DT 只读 Git 动词：输出文件与 fsck lost-found 写参数拒绝', () => {
    for (const command of [
      'git diff --output=/ws/repo/src/leak.ts HEAD',
      'git show -o /ws/repo/src/leak.ts HEAD',
      'git fsck --lost-found',
    ]) {
      expect(g(exec('bash', { command })) ?? 'allowed', command).toContain('standalone-dt:');
    }
  });

  it('①-b 独立 DT bash：git 变更动词与双态变更子形态拒（fail-closed 含裸 git）', () => {
    for (const cmd of [
      'git', 'git push origin main', 'git merge feat', 'git rebase main', 'git reset --hard HEAD~1', 'git revert abc',
      'git cherry-pick abc', 'git commit -m x', 'git add .', 'git clean -fd', 'git restore a.ts', 'git gc',
      'git status && git push origin main',
      // 双态动词变更子形态
      'git checkout -b feat', 'git checkout -- a.ts', 'git switch -c feat', 'git branch feat', 'git branch -d feat',
      'git tag -d v1', 'git tag v2', 'git stash pop', 'git stash drop', 'git remote add up https://x', 'git remote set-url up https://y',
      'git worktree add /tmp/w main', 'git config user.name x', 'git config --global user.email a@b.c', 'git reflog delete abc',
    ]) {
      expect(g(exec('bash', { command: cmd }))).toContain('standalone-dt: 独立评审禁止 git 变更操作');
    }
  });

  it('①-c 独立 DT bash/write/edit：扩权参数教学拦截（防宿主 invalid justification 晦涩报错）', () => {
    expect(g(exec('bash', { command: 'rtk git status', justification: '' }))).toContain('不要传 sandbox_permissions/justification 扩权参数');
    expect(g(exec('bash', { command: 'git checkout main', sandbox_permissions: 'full-access' }))).toContain('不要传 sandbox_permissions/justification 扩权参数');
    expect(g(exec('write', { file_path: '/ws/repo/a.ts', content: 'x', justification: '需要写入' }))).toContain('禁止直接写入');
    expect(g(exec('edit', { file_path: '/ws/repo/a.ts', old_string: 'a', new_string: 'b', sandbox_permissions: 'full-access' }))).toContain('禁止直接写入');
    // 去参后恢复 git 反选与只读基座判定
    expect(g(exec('bash', { command: 'rtk git status' }))).toBeUndefined();
  });

  it('②独立 DT wiki_write：reviews 命名空间放行，链命名空间/越界/空路径拒', () => {
    expect(g(exec('wiki_write', { pagePath: 'projects/dsh-dashboard/reviews/login-2026-09-08/', content: 'x' }))).toBeUndefined();
    expect(g(exec('wiki_write', { pagePath: 'projects/dsh-dashboard/ch_1_x/review/dt.md', content: 'x' }))).toContain('wiki-write-outside-reviews-namespace');
    expect(g(exec('wiki_write', { pagePath: 'projects/dsh-dashboard/other/x.md', content: 'x' }))).toContain('wiki-write-outside-reviews-namespace');
    expect(g(exec('wiki_write', { pagePath: '../../etc/passwd', content: 'x' }))).toContain('wiki-write-outside-reviews-namespace');
    expect(g(exec('wiki_write', { pagePath: '', content: 'x' }))).toContain('wiki-write-outside-reviews-namespace');
  });

  it('③独立 DT：看板写工具拒，只读看板工具放行', () => {
    for (const name of ['kanban_complete', 'kanban_block', 'kanban_comment', 'kanban_heartbeat', 'kanban_create']) {
      expect(g(exec(name, {}))).toContain('standalone-dt: 独立评审模式不使用看板工具');
    }
    expect(g(exec('kanban_show', {}))).toBeUndefined();
    expect(g(exec('kanban_list', {}))).toBeUndefined();
  });

  it('④链上组合 DT（markRoleComposition 后）：wiki_write 链命名空间不被本 guard 拒（undefined）', () => {
    const agent = { id: 'kbn-t42', session: { header: { agentPreset: 'kanban-dt', parentSession: 'kbn-t42', cwd: '/ws/repo' } } };
    markRoleComposition(agent, { role: 'dt', taskId: 't42' });
    expect(g(exec('wiki_write', { pagePath: 'projects/ws/ch_1/review/dt.md', content: 'x' }, agent))).toBeUndefined();
    // 非 wiki_write 工具对组合会话恒 undefined（链上 DT 由自有 agent-scope guard 管）
    expect(g(exec('bash', { command: 'git push origin main' }, agent))).toBeUndefined();
  });

  it('⑤swarm 会话：wiki_write 放行（2026-09-16 放宽，写面由工具内路径白名单约束）', () => {
    const agent = { session: { header: { agentPreset: 'swarm', cwd: '/ws/repo' } } };
    expect(g(exec('wiki_write', { pagePath: 'projects/ws/ch_1/review/x.md', content: 'x' }, agent))).toBeUndefined();
    expect(g(exec('wiki_write', { pagePath: 'projects/ws/learnings/x.md', content: 'x' }, agent))).toBeUndefined();
  });

  it('⑤b W preset 会话（GUI 直开、无角色组合标记）：wiki_write 放行；非 wiki_write 工具本 guard 恒放行', () => {
    const agent = { session: { header: { agentPreset: 'kanban-w', cwd: '/ws/repo' } } };
    expect(g(exec('wiki_write', { pagePath: 'projects/ws/ch_1/t_1.md', content: 'x' }, agent))).toBeUndefined();
    expect(g(exec('bash', { command: 'echo x > /tmp/f.txt' }, agent))).toBeUndefined();
  });

  it('⑤c 宿主 PTC 模式会话（preset=ptc，2026-09-16 实测蜂群标签会话实际 id）：wiki_write 放行', () => {
    const agent = { session: { header: { agentPreset: 'ptc', cwd: '/ws/repo' } } };
    expect(g(exec('wiki_write', { pagePath: 'projects/ws/learnings/x.md', content: 'x' }, agent))).toBeUndefined();
  });

  it('⑤d 配置白名单注入（deps 热读）：仅 ptc 时 swarm 拒/ptc 放；缺省 deps 回内置默认', () => {
    const g2 = buildStandaloneDtGuard({ getWikiWritePresets: () => ['ptc'] });
    const swarmAgent = { session: { header: { agentPreset: 'swarm', cwd: '/ws/repo' } } };
    const ptcAgent = { session: { header: { agentPreset: 'ptc', cwd: '/ws/repo' } } };
    expect(g2(exec('wiki_write', { pagePath: 'projects/ws/learnings/x.md', content: 'x' }, swarmAgent))).toContain('wiki-write-restricted-to-reviewer-sessions');
    expect(g2(exec('wiki_write', { pagePath: 'projects/ws/learnings/x.md', content: 'x' }, ptcAgent))).toBeUndefined();
    // 缺省 deps：回落 DEFAULT_WIKI_WRITE_PRESETS（与 ⑤/⑤b/⑤c 同行为）
    const g3 = buildStandaloneDtGuard();
    expect(g3(exec('wiki_write', { pagePath: 'projects/ws/learnings/x.md', content: 'x' }, swarmAgent))).toBeUndefined();
    expect(g3(exec('wiki_write', { pagePath: 'projects/ws/learnings/x.md', content: 'x' }, ptcAgent))).toBeUndefined();
  });

  it('⑥main 会话（无 preset / 无 agent）：wiki_write 拒', () => {
    expect(g(exec('wiki_write', { pagePath: 'projects/ws/ch_1/review/x.md', content: 'x' }, { session: { header: { cwd: '/ws/repo' } } }))).toContain('wiki-write-restricted-to-reviewer-sessions');
    expect(g({ name: 'wiki_write', arguments: { pagePath: 'projects/ws/ch_1/review/x.md', content: 'x' } } as never)).toContain('wiki-write-restricted-to-reviewer-sessions');
  });

  it('⑦独立 DT bash：非 git 无写标记放行（npm test），写标记由只读基座拒（重定向/包安装）', () => {
    expect(g(exec('bash', { command: 'npm test' }))).toBeUndefined();
    expect(g(exec('bash', { command: 'echo x > /tmp/f.txt' }))).toContain('write-to-repo-source-denied');
    expect(g(exec('bash', { command: 'pnpm add left-pad' }))).toContain('write-to-repo-source-denied');
  });

  it('⑧非 kanban-dt preset 的链上组合角色（kanban-d）：恒 undefined', () => {
    const agent = { id: 'kbn-t7', session: { header: { agentPreset: 'kanban-d', parentSession: 'kbn-t7', cwd: '/ws/repo' } } };
    markRoleComposition(agent, { role: 'd', taskId: 't7' });
    expect(g(exec('wiki_write', { pagePath: 'projects/ws/ch_1/review/x.md', content: 'x' }, agent))).toBeUndefined();
    expect(g(exec('bash', { command: 'git push' }, agent))).toBeUndefined();
    expect(g(exec('kanban_comment', {}, agent))).toBeUndefined();
  });

  it('独立 DT 其余工具（read/glob/grep/wiki_read/wiki_search/ocr_review）恒放行', () => {
    for (const name of ['read', 'glob', 'grep', 'wiki_read', 'wiki_search', 'ocr_review']) {
      expect(g(exec(name, {}))).toBeUndefined();
    }
  });

  it('kbn- 前缀 id 的未标记 DT 会话不按独立模式收紧（kanban/bash 恒 undefined）', () => {
    const agent = { id: 'kbn-t99', session: { header: { agentPreset: 'kanban-dt', parentSession: 'kbn-t99', cwd: '/ws/repo' } } };
    expect(g(exec('bash', { command: 'npm test' }, agent))).toBeUndefined();
    expect(g(exec('kanban_comment', {}, agent))).toBeUndefined();
  });

  it('⑨链上 DT 子代理（parentSession kbn- 前缀、无组合标记、id 非 kbn-）：不按独立收紧，wiki_write 链命名空间不被拒（交由 buildSubagentTreeGuard 管）', () => {
    const agent = { id: 'host-sub-1', session: { header: { agentPreset: 'kanban-dt', parentSession: 'kbn-t99', cwd: '/ws/repo' } } };
    expect(g(exec('wiki_write', { pagePath: 'projects/ws/ch_1/review/dt.md', content: 'x' }, agent))).toBeUndefined();
    expect(g(exec('bash', { command: 'git push origin main' }, agent))).toBeUndefined();
    expect(g(exec('kanban_comment', {}, agent))).toBeUndefined();
  });

  it('⑩parentSession 非 kbn-（主会话直聊形态）维持独立判定', () => {
    const agent = { id: 'web-sess-2', session: { header: { agentPreset: 'kanban-dt', parentSession: 'session_main', cwd: '/ws/repo' } } };
    expect(g(exec('kanban_comment', {}, agent))).toContain('standalone-dt: 独立评审模式不使用看板工具');
    expect(g(exec('wiki_write', { pagePath: 'projects/dsh-dashboard/reviews/login-2026-09-08/', content: 'x' }, agent))).toBeUndefined();
    expect(g(exec('wiki_write', { pagePath: 'projects/dsh-dashboard/ch_1/review/dt.md', content: 'x' }, agent))).toContain('wiki-write-outside-reviews-namespace');
  });
});

describe('isRoleComposed (角色组合标记只读判定)', () => {
  it('mark 后 true；未标记 incarnation / 非 object 为 false', () => {
    const a = { id: 'kbn-x', session: {} };
    expect(isRoleComposed(a)).toBe(false);
    markRoleComposition(a, { role: 'w', taskId: 'x' });
    expect(isRoleComposed(a)).toBe(true);
    expect(isRoleComposed(undefined)).toBe(false);
  });
});

describe('registerStandaloneReviewerTools (评审工具全局注册)', () => {
  it('remote 模式：注册 ocr_review + wiki 三原语（wiki 客户端经 ctx.get(\'wiki\') 注入）', () => {
    const definitions = new Map<string, unknown>([['unrelated', { name: 'unrelated' }]]);
    const wikiMock = { baseUrl: 'http://kb', search: async () => [], read: async () => ({}), write: async () => ({ path: 'x' }) };
    const registry = { register: vi.fn((def: { name?: string }) => {
      const name = def.name ?? '';
      definitions.set(name, def);
      return () => { if (definitions.get(name) === def) definitions.delete(name); };
    }) };
    const ctx = { get: (k: string) => (k === 'tools' ? registry : k === 'wiki' ? wikiMock : undefined) };
    const configProvider = { mode: 'remote', getEffective: () => ({ wikiVault: { baseUrl: 'http://kb' } }) };
    const dispose = registerStandaloneReviewerTools(ctx as never, configProvider as never);
    expect([...definitions.keys()]).toEqual(expect.arrayContaining(['ocr_review', 'wiki_read', 'wiki_search', 'wiki_write']));
    dispose();
    expect([...definitions.keys()]).toEqual(['unrelated']);
  });

  it('local 模式：注册 ocr_review + wiki_read/wiki_search；不注册 wiki_write（LocalWikiClient 只收 wiki/** 与工具边界 projects/** 双锁死）', () => {
    const prevHome = process.env.DSH_HOME;
    const kbHome = mkdtempSync(join(tmpdir(), 'standalone-local-kb-'));
    process.env.DSH_HOME = kbHome; // local 注册路径会 ensureLocalKbRoot 建库根，隔离到临时目录
    try {
      const definitions = new Map<string, unknown>([['unrelated', { name: 'unrelated' }]]);
      const registry = { register: vi.fn((def: { name?: string }) => {
        const name = def.name ?? '';
        definitions.set(name, def);
        return () => { if (definitions.get(name) === def) definitions.delete(name); };
      }) };
      const ctx = { get: (k: string) => (k === 'tools' ? registry : undefined) };
      const configProvider = { mode: 'local', getEffective: () => ({ wikiVault: { baseUrl: '' } }) };
      const dispose = registerStandaloneReviewerTools(ctx as never, configProvider as never);
      expect([...definitions.keys()]).toEqual(expect.arrayContaining(['ocr_review', 'wiki_read', 'wiki_search']));
      expect(definitions.has('wiki_write')).toBe(false);
      dispose();
      expect([...definitions.keys()]).toEqual(['unrelated']);
    } finally {
      if (prevHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevHome;
      rmSync(kbHome, { recursive: true, force: true });
    }
  });

  it('standalone reviewer tools enforce the same per-session duplicate-call limit', async () => {
    const definitions = new Map<string, { execute(args: unknown, exec?: unknown): Promise<unknown> }>();
    const searched: string[] = [];
    const wikiMock = {
      baseUrl: 'https://kb.test',
      search: async (query: string) => { searched.push(query); return []; },
      read: async () => ({}),
      write: async (pagePath: string) => ({ path: pagePath }),
    };
    const registry = { register: vi.fn((def: { name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }) => {
      const name = def.name ?? '';
      definitions.set(name, def);
      return () => { if (definitions.get(name) === def) definitions.delete(name); };
    }) };
    const ctx = { get: (key: string) => key === 'tools' ? registry : key === 'wiki' ? wikiMock : undefined };
    const configProvider = { mode: 'remote', getEffective: () => ({ wikiVault: { baseUrl: 'https://kb.test' } }) };
    const dispose = registerStandaloneReviewerTools(ctx as never, configProvider as never);
    const search = definitions.get('wiki_search')!;
    const exec = { agent: { session: { header: { id: 'standalone-review-session', agentPreset: 'dt' } } } };

    for (let attempt = 0; attempt < 50; attempt += 1) {
      await expect(search.execute({ q: 'same-review-query' }, exec)).resolves.toEqual([]);
    }
    await expect(search.execute({ q: 'same-review-query' }, exec)).rejects.toThrow(/同一工具与同一组参数最多调用 50 次/);
    expect(searched).toHaveLength(50);
    dispose();
    expect(definitions.size).toBe(0);
  });

  it('裸 Context（无 tools 服务）fail closed', () => {
    const ctx = { get: () => undefined };
    const configProvider = { mode: 'remote', getEffective: () => ({}) };
    expect(() => registerStandaloneReviewerTools(ctx as never, configProvider as never)).toThrow(/tool registry unavailable/);
  });
});





const PROBE_MARK = '__dsh_swarm_restriction_probe__';

/** 宿主 restrict 语义的替身：未知名字整体抛错并列出 known global tools；
 *  allow/deny 可分别注入失败以验证两级兜底。 */
function restrictionToolsFor(
  visible: string[],
  opts: { allowThrows?: boolean; denyThrows?: boolean } = {},
): { ctx: { tools: { restrict: (filter: { allow?: string[]; deny?: string[] }) => unknown }; effect: (run: () => () => void) => unknown }; applied: Array<{ allow?: string[]; deny?: string[] }>; effects: Array<() => void> } {
  const applied: Array<{ allow?: string[]; deny?: string[] }> = [];
  const effects: Array<() => void> = [];
  const restrict = (filter: { allow?: string[]; deny?: string[] }): (() => void) => {
    if (!(filter.deny ?? []).includes(PROBE_MARK) && opts.denyThrows && filter.deny !== undefined) throw new Error('deny restriction failed');
    if (opts.allowThrows && filter.allow !== undefined) throw new Error('allow restriction failed');
    const names = [...(filter.allow ?? []), ...(filter.deny ?? [])];
    const unknown = names.filter((name) => !visible.includes(name));
    if (unknown.length > 0) {
      throw new Error('tools.restrict() names unknown global tool ' + unknown.map((n) => '"' + n + '"').join(', ')
        + '; known global tools: ' + visible.join(', '));
    }
    applied.push(filter);
    return () => undefined;
  };
  return {
    ctx: { tools: { restrict }, effect: (run: () => () => void) => { effects.push(run()); return () => undefined; } },
    applied,
    effects,
  };
}

const D_VISIBLE = [
  'read', 'write', 'edit', 'bash', 'glob', 'grep', 'todo_write', 'working_directory', 'create_worktree',
  'job_list', 'job_output', 'job_kill', 'subagent', 'subagent_fork', 'list_agents',
  'skill', 'office_render', 'office_convert', 'office_recalculate', 'ask_user_question',
  // 自有层工具：即使出现在继承面，也不得写入 allow
  'wiki_read', 'wiki_search', 'kanban_show', 'spec_card_view',
  'mcp__tapd__get_stories_or_tasks', 'mcp__tapd__update_story_or_task',
  'mcp__semble__search_symbols', 'mcp__semble__index_project',
  'mcp__codegraph__query_callers',
  'mcp__gitlab__list_issues', 'mcp__yapi__yapi_get_api_desc', 'mcp__connector__read_file',
];

describe('applyRoleToolRestriction（P0-1 角色工具 allowlist + MCP 白名单）', () => {
  it('D: allow 不含 kanban_*/wiki_*/spec_card_view，但这些自有层工具仍可见', async () => {
    const harness = restrictionToolsFor(D_VISIBLE);
    const result = applyRoleToolRestriction(harness.ctx as never, 'd');
    expect(result.mode).toBe('allow');
    for (const own of ['kanban_show', 'wiki_read', 'wiki_search', 'spec_card_view']) {
      expect(result.names, 'own-layer name must not enter allow: ' + own).not.toContain(own);
    }
    expect(result.names).toEqual(expect.arrayContaining([
      'bash', 'read', 'write', 'edit', 'glob', 'grep', 'todo_write',
      'job_list', 'job_output', 'job_kill', 'subagent', 'subagent_fork', 'list_agents',
      'skill', 'office_render', 'office_convert', 'office_recalculate', 'ask_user_question',
    ]));
    // 自有层由 installRoleTools 注册，实际仍可见（allow ∪ own layer）
    const ownLayer = await registeredFor('d');
    expect(ownLayer).toEqual(expect.arrayContaining(['kanban_show', 'wiki_read', 'wiki_search', 'spec_card_view']));
    const visibleAfter = new Set([...result.names, ...ownLayer]);
    for (const own of ['kanban_show', 'wiki_read', 'wiki_search', 'spec_card_view']) expect(visibleAfter.has(own)).toBe(true);
    expect(harness.effects).toHaveLength(1); // disposer 已保存
  });
  it('MCP: 仅 tapd/semble/codegraph 的查询类工具进 allow，写操作与非白名单 server 不放', () => {
    const harness = restrictionToolsFor(D_VISIBLE);
    const result = applyRoleToolRestriction(harness.ctx as never, 'd');
    expect(result.names).toEqual(expect.arrayContaining([
      'mcp__tapd__get_stories_or_tasks', 'mcp__semble__search_symbols', 'mcp__codegraph__query_callers',
    ]));
    for (const blocked of [
      'mcp__tapd__update_story_or_task', 'mcp__semble__index_project',
      'mcp__gitlab__list_issues', 'mcp__yapi__yapi_get_api_desc', 'mcp__connector__read_file',
    ]) {
      expect(result.names, 'must stay closed: ' + blocked).not.toContain(blocked);
    }
  });
  it('allow 抛错时退 deny 大件前缀（gitlab/chrome/yapi/connector，不含白名单 MCP）', () => {
    const harness = restrictionToolsFor([...D_VISIBLE, 'mcp__chrome__navigate_page'], { allowThrows: true });
    const result = applyRoleToolRestriction(harness.ctx as never, 'd', { warn: () => undefined });
    expect(result.mode).toBe('deny');
    expect(result.names).toEqual(expect.arrayContaining([
      'mcp__gitlab__list_issues', 'mcp__chrome__navigate_page', 'mcp__yapi__yapi_get_api_desc', 'mcp__connector__read_file',
    ]));
    expect(result.names.some((name) => /tapd|semble|codegraph/.test(name))).toBe(false);
  });
  it('deny 也失败时不裁剪并告警（mode=none）', () => {
    const warn = vi.fn();
    const harness = restrictionToolsFor(D_VISIBLE, { allowThrows: true, denyThrows: true });
    expect(applyRoleToolRestriction(harness.ctx as never, 'd', { warn })).toEqual({ mode: 'none', names: [] });
    expect(String(warn.mock.calls.at(-1)?.[0])).toContain('inherited surface');
  });
  it('取不到可见集（restrict 缺失/不报错）时退兜底并告警', () => {
    const warn = vi.fn();
    expect(applyRoleToolRestriction({ tools: {} } as never, 'd', { warn })).toEqual({ mode: 'none', names: [] });
    expect(warn).toHaveBeenCalledTimes(1);
  });
  it('D keeps ask_user_question; other roles keep it out of their allowlist', () => {
    const dHarness = restrictionToolsFor(D_VISIBLE);
    expect(applyRoleToolRestriction(dHarness.ctx as never, 'd').names).toContain('ask_user_question');
    for (const role of ['p', 'pt', 'dt', 'w'] as const) {
      const harness = restrictionToolsFor([
        'read', 'glob', 'grep', 'bash', 'wiki_read', 'wiki_search', 'ask_user_question',
        'skill', 'office_render', 'office_convert', 'office_recalculate',
      ]);
      const result = applyRoleToolRestriction(harness.ctx as never, role);
      expect(result.names, role).not.toContain('ask_user_question');
    }
  });
  it('protects D commit hooks without blocking ordinary work or quoted examples', () => {
    const task = { id: 't_1', chainId: 'ch_1', assignee: 'd', mode: 'execute', status: 'running' };
    const state = { tasks: new Map([[task.id, task]]), events: [],
      chains: new Map([['ch_1', { id: 'ch_1', executionContractVersion: 2, workspaceDir: '/ws' }]]),
      runtime: { attempts: new Map(), currentByTarget: new Map(), deliveryAnchors: new Map() } };
    const guard = buildCompletedRoleSessionGuard({ snapshotSync: () => state } as never);
    const agent = { id: 'kbn-t_1', session: { header: { id: 'kbn-t_1', cwd: '/ws' } } };
    const check = (command: string, name = 'bash') => guard({ name, arguments: { command }, agent });
    for (const command of ['cd /ws && git -c core.hooksPath=/dev/null commit -m fix',
      'HUSKY=0 git commit -m fix', 'env HUSKY=0 git -C /ws commit', 'git commit -nm fix',
      'git config --local core.hooksPath /tmp/empty', 'git commit --no-verify']) {
      expect(check(command), command).toContain('hook');
    }
    expect(check('git commit --no-verify', 'pwsh')).toContain('hook');
    for (const command of ['git commit -m fix', 'git config --get core.hooksPath', 'git config core.hooksPath',
      'git commit -m "git commit --no-verify"', 'echo "git commit -n"', 'git diff --no-index a b']) {
      expect(check(command), command).toBeUndefined();
    }
  });

  it('completed/blocked/interrupted role guidance points to /resume while keeping reads open', () => {
    const task = { id: 't_1', chainId: 'ch_1', assignee: 'd', mode: 'execute', status: 'interrupted' as string };
    const state = {
      events: [] as Array<Record<string, unknown>>,
      tasks: new Map([[task.id, task]]),
      chains: new Map([['ch_1', { id: 'ch_1', executionContractVersion: 2, workspaceDir: '/ws' }]]),
      runtime: { deliveryAnchors: new Map() },
    };
    const kanban = { snapshotSync: () => state } as never;
    const guard = buildCompletedRoleSessionGuard(kanban);
    const agent = { id: 'kbn-t_1', session: { header: { id: 'kbn-t_1', cwd: '/ws' } } };
    expect(guard({ name: 'bash', arguments: {}, agent })).toContain('/resume');
    expect(guard({ name: 'kanban_show', arguments: {}, agent })).toBeUndefined();
    task.status = 'blocked';
    expect(guard({ name: 'bash', arguments: {}, agent })).toContain('/resume');
    expect(guard({ name: 'ask_user_question', arguments: {}, agent })).toBeUndefined();
    expect(guard({ name: 'kanban_comment', arguments: { taskId: 't_1' }, agent })).toBeUndefined();
    state.events.push({
      seq: 1, kind: 'contract/revision-requested', chainId: task.chainId, taskId: task.id,
      payload: { candidate: { id: 'rev-d', requestingTaskId: task.id, ref: { id: 'rev-d', digest: 'a'.repeat(64) } } },
    });
    const guidance = guard({ name: 'bash', arguments: {}, agent });
    expect(guidance).toContain('本 D 卡的 Ask Me');
    expect(guidance).toContain('/resume 仅重开弹窗');
    expect(guidance).not.toContain('看板解除阻塞');
    task.status = 'done';
    expect(guard({ name: 'bash', arguments: {}, agent })).toContain('任务已完成');
    expect(guard({ name: 'ask_user_question', arguments: {}, agent })).toContain('任务已完成');
  });
});

// S3: the role model must not have a tool that writes task state from a
// free-form reason.
describe('S3 V2 role state authority (tool surface)', () => {
  const roles = ['v', 'p', 'w', 'd', 'pt', 'dt'] as const;

  function fakeKanban(executionContractVersion: 2 | null) {
    return {
      snapshot: async () => ({
        tasks: new Map<string, unknown>([['t-v2', { id: 't-v2', chainId: 'ch-v2', assignee: 'p', mode: 'openspec', status: 'running' }]]),
        chains: new Map<string, unknown>([['ch-v2', { id: 'ch-v2', executionContractVersion }]]),
        events: [] as unknown[],
      }),
    };
  }

  async function namesFor(role: typeof roles[number], version: 2 | null): Promise<string[]> {
    const names: string[] = [];
    const ctx = { tools: { register: vi.fn((def: { name?: string }) => { names.push(def.name ?? ''); }) } };
    await installRoleTools(ctx as never, role, {
      kanban: fakeKanban(version) as never,
      wiki: {} as never,
      taskId: 't-v2',
    });
    return names;
  }

  it('adopted V2 chain: no role registers kanban_block', async () => {
    for (const role of roles) {
      expect(await namesFor(role, 2), role).not.toContain('kanban_block');
    }
  });

  it('an unmarked chain marker still never registers kanban_block', async () => {
    for (const role of roles) {
      expect(await namesFor(role, null), role).not.toContain('kanban_block');
    }
  });
});
