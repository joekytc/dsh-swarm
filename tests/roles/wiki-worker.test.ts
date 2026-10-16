import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { WikiWorker, isWorkspacePath } from '../../src/roles/wiki-worker.js';
import type { WikiVaultClient } from '../../src/wiki/wiki-vault-client.js';
import type { Task } from '../../src/domain/types.js';

const task: Task = { id: 't_2', chainId: 'ch_1', title: 'w2', body: '', assignee: 'w', status: 'ready', mode: 'kb', priority: 1, parents: ['t_1'], children: [], createdBy: 'v', attempts: 0, heartbeats: [], sessionId: 'kbn-t_2', reworkOfTaskId: null, resumeSessionId: null, reviewAttempt: 0, reviewStatus: 'not-required' };

describe('WikiWorker', () => {
  it('syncs P artifact to wiki and returns kb_url (page under repoSlug)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wiki-wk-'));
    const previous = process.env.DSH_HOME;
    process.env.DSH_HOME = dir;
    const ws = join(dir, 'storages', 'kanban', 'workspaces', 'ch_1', 't_2');
    mkdirSync(ws, { recursive: true });
    const src = join(ws, 'plan.md');
    writeFileSync(src, '# plan content');
    try {
      const wiki = { write: vi.fn(async (p: string) => ({ path: p })), baseUrl: 'http://mock' } as unknown as WikiVaultClient;
      const kanban = {
        snapshot: async () => ({ chains: new Map([['ch_1', { id: 'ch_1', workspaceDir: '/ws/repo' }]]) }),
      } as never;
      const worker = new WikiWorker(kanban, wiki, { pagePrefix: 'projects/' } as never);
      const out = await worker.syncToWiki(task, src);
      expect(out.page_path).toBe('projects/repo/ch_1/t_2.md'); // '/ws/repo' → repoSlug 'repo'
      expect(out.kb_url).toBe('http://mock/#/page/projects/repo/ch_1/t_2.md');
      expect(wiki.write).toHaveBeenCalledWith('projects/repo/ch_1/t_2.md', expect.any(String));
      const custom = new WikiWorker(kanban, wiki, { pagePrefix: 'archive/projects/' });
      expect((await custom.syncToWiki(task, src)).page_path).toBe('archive/projects/repo/ch_1/t_2.md');
      const unsafe = new WikiWorker(kanban, wiki, { pagePrefix: '../' });
      await expect(unsafe.syncToWiki(task, src)).rejects.toThrow(/kb-rejected/);
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('syncToWiki rejects chain without workspaceDir', async () => {
    const wiki = {} as unknown as WikiVaultClient;
    const kanban = { snapshot: async () => ({ chains: new Map([['ch_1', { id: 'ch_1', workspaceDir: null }]]) }) } as never;
    const worker = new WikiWorker(kanban, wiki, { pagePrefix: 'projects/' } as never);
    await expect(worker.syncToWiki(task, '/tmp/x.md')).rejects.toThrow(/workspaceDir/);
  });
  it('file prefetch rejects non-readonly writes', async () => {
    const wiki = {} as never;
    const worker = new WikiWorker({} as never, wiki, { pagePrefix: 'projects/' } as never);
    // 只读校验：产物 ref 必须在任务工作区下
    await expect(worker.executePrefetch(task, 'file', '/etc/passwd')).rejects.toThrow(/workspace/);
  });
  it('prefetch rejects traversal, sibling-prefix paths, and symlinks escaping the task workspace', async () => {
    const home = mkdtempSync(join(tmpdir(), 'wiki-prefetch-'));
    const previous = process.env.DSH_HOME;
    process.env.DSH_HOME = home;
    try {
      const ws = join(home, 'storages', 'kanban', 'workspaces', task.chainId, task.id);
      mkdirSync(ws, { recursive: true });
      const inside = join(ws, 'source.md');
      const outside = join(home, 'outside.md');
      writeFileSync(inside, 'inside'); writeFileSync(outside, 'outside');
      symlinkSync(outside, join(ws, 'escape.md'));
      const worker = new WikiWorker({} as never, {} as never, { pagePrefix: 'projects/' });
      await expect(worker.executePrefetch(task, 'file', inside)).resolves.toEqual({ ref: inside });
      for (const source of [ws + '/../outside.md', ws + '-other/source.md', join(ws, 'escape.md')]) {
        await expect(worker.executePrefetch(task, 'file', source)).rejects.toThrow(/workspace/);
      }
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
      rmSync(home, { recursive: true, force: true });
    }
  });
  it('external prefetch registers workspace artifact (P1-6)', async () => {
    const worker = new WikiWorker({} as never, {} as never, { pagePrefix: 'projects/' } as never);
    const out = await worker.executePrefetch(task, 'external', '');
    expect(out.ref).toContain('prefetch-external.md');
  });
  it('kb prefetch registers workspace artifact (P1-6)', async () => {
    const worker = new WikiWorker({} as never, {} as never, { pagePrefix: 'projects/' } as never);
    const out = await worker.executePrefetch(task, 'kb', '');
    expect(out.ref).toContain('prefetch-kb.md');
  });
  it('local 模式 prefetch_kb → 报错提示用 skill', async () => {
    const kanban = {} as never;
    const wiki = {} as never;
    const worker = new WikiWorker(kanban, wiki, { pagePrefix: 'projects/', kbMode: 'local' });
    await expect(worker.executePrefetch(task, 'kb', 'q')).rejects.toThrow(/skill/);
  });

  it('win32 containment rejects sibling and cross-drive paths', () => {
    expect(isWorkspacePath('C:\\ws\\task', 'C:\\ws\\task\\a.md', win32)).toBe(true);
    expect(isWorkspacePath('C:\\ws\\task', 'C:\\ws\\task-other\\a.md', win32)).toBe(false);
    expect(isWorkspacePath('C:\\ws\\task', 'D:\\other\\a.md', win32)).toBe(false);
  });

  it('syncToWiki rechecks a source ref after it becomes an escaping symlink', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wiki-consume-'));
    const previous = process.env.DSH_HOME;
    process.env.DSH_HOME = dir;
    try {
      const ws = join(dir, 'storages', 'kanban', 'workspaces', task.chainId, task.id);
      mkdirSync(ws, { recursive: true });
      const outside = join(dir, 'outside.md');
      writeFileSync(outside, 'outside');
      symlinkSync(outside, join(ws, 'source.md'));
      const wiki = { write: vi.fn(), baseUrl: 'http://mock' } as unknown as WikiVaultClient;
      const kanban = { snapshot: async () => ({ chains: new Map([[task.chainId, { workspaceDir: '/ws/repo' }]]) }) } as never;
      const worker = new WikiWorker(kanban, wiki, { pagePrefix: 'projects/' });
      await expect(worker.syncToWiki(task, join(ws, 'source.md'))).rejects.toThrow(/workspace/);
      expect(wiki.write).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
