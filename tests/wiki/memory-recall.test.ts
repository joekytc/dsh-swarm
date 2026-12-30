// tests/wiki/memory-recall.test.ts
import { afterAll, describe, it, expect, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recallMemoryIndex, recallLearningIndex, recallDocIndex, searchChecklists, searchChecklistsResult } from '../../src/wiki/memory-recall.js';
import { resolvePlanningRepoTarget } from '../../src/domain/planning-repo-target.js';

type SearchResult = { path: string; title: string; score: number; mtime: number };
const wikiOf = (search: (q: string) => Promise<SearchResult[]>) => ({ search: vi.fn(search) }) as never;
const TEST_WORKSPACE_BASE = mkdtempSync(join(tmpdir(), 'memory-recall-'));
const TEST_WORKSPACE_DIR = join(TEST_WORKSPACE_BASE, 'repo');
const DASHBOARD_WORKSPACE_DIR = join(TEST_WORKSPACE_BASE, 'dsh-dashboard');
mkdirSync(TEST_WORKSPACE_DIR);
mkdirSync(DASHBOARD_WORKSPACE_DIR);

afterAll(() => rmSync(TEST_WORKSPACE_BASE, { recursive: true, force: true }));

describe('memory-recall (KB 只读检索)', () => {
  it('recallLearningIndex: requirementName 加权合并 + 限定项目级 learnings', async () => {
    const wiki = wikiOf(async () => [
      { path: 'projects/repo/learnings/old-1.md', title: '旧经验', score: 60, mtime: 1000 },
      { path: 'projects/repo/learnings/new-1.md', title: '新经验', score: 90, mtime: 3000 },
      { path: 'projects/learnings/legacy.md', title: '全局遗留', score: 99, mtime: 9000 },
    ]);
    const r = await recallLearningIndex(wiki, { requirementName: '登录', workspaceDir: TEST_WORKSPACE_DIR });
    // 只保留项目级（全局 learnings 断代，legacy 排除）；加权后 projects/repo/learnings/new-1 最前
    expect(r.map((x) => x.path)).toEqual(['projects/repo/learnings/new-1.md', 'projects/repo/learnings/old-1.md']);
  });
  it('recallLearningIndex: requirementName 空 → search(【Learning】) + mtime 降序', async () => {
    const wiki = wikiOf(async (q) => q === '【Learning】'
      ? [{ path: 'projects/repo/learnings/a.md', title: 'A', score: 1, mtime: 1000 }, { path: 'projects/repo/learnings/b.md', title: 'B', score: 1, mtime: 3000 }]
      : []);
    const r = await recallLearningIndex(wiki, { requirementName: null, workspaceDir: TEST_WORKSPACE_DIR });
    expect(r.map((x) => x.path)).toEqual(['projects/repo/learnings/b.md', 'projects/repo/learnings/a.md']);
  });
  it('recallLearningIndex: KB 不可达 → 空数组（不抛）', async () => {
    const wiki = wikiOf(async () => { throw new Error('kb-unreachable'); });
    expect(await recallLearningIndex(wiki, { requirementName: 'x', workspaceDir: null })).toEqual([]);
  });
  it('recallDocIndex: 读白名单内 + 排除路1 范围，按 score 降序', async () => {
    const wiki = wikiOf(async () => [
      { path: 'projects/repo/learnings/g.md', title: '项目级经验', score: 90, mtime: 1 },
      { path: 'projects/checklists/s-1.md', title: '旧式无 slug 清单', score: 80, mtime: 1 },
      { path: 'projects/repo/ch_1/learnings/x.md', title: '需求级经验', score: 70, mtime: 1 },
      { path: 'projects/dsh-kanban/design-2026-08-14.md', title: '非命名空间页', score: 50, mtime: 1 },
    ]);
    const r = await recallDocIndex(wiki, { requirementName: '登录', workspaceDir: TEST_WORKSPACE_DIR });
    expect(r.map((x) => x.path)).toEqual([
      'projects/repo/ch_1/learnings/x.md',
    ]); // 项目级 learnings 走路1；旧式无 slug 路径与非命名空间页被读白名单排除
  });
  it('recallDocIndex: 旧式无 slug 路径不进索引，新式带 slug 路径进索引（对齐读白名单）', async () => {
    const wiki = wikiOf(async () => [
      { path: 'projects/checklists/legacy-page.md', title: '旧式无 slug', score: 99, mtime: 1 },
      { path: 'projects/dsh-dashboard/checklists/new-page.md', title: '新式带 slug', score: 80, mtime: 1 },
    ]);
    const r = await recallDocIndex(wiki, { requirementName: '登录', workspaceDir: DASHBOARD_WORKSPACE_DIR });
    expect(r.map((x) => x.path)).toEqual(['projects/dsh-dashboard/checklists/new-page.md']);
  });
  it('learning 过滤不回归：带 slug 的 learnings 走路1，不进 doc 路', async () => {
    const wiki = wikiOf(async () => [
      { path: 'projects/repo/learnings/l1.md', title: 'L1', score: 99, mtime: 3000 },
    ]);
    const learnings = await recallLearningIndex(wiki, { requirementName: '登录', workspaceDir: TEST_WORKSPACE_DIR });
    expect(learnings.map((x) => x.path)).toEqual(['projects/repo/learnings/l1.md']);
    const docs = await recallDocIndex(wiki, { requirementName: '登录', workspaceDir: TEST_WORKSPACE_DIR });
    expect(docs).toEqual([]);
  });
  it('recallMemoryIndex: 合并两路、maxEntries 截断、返回索引块', async () => {
    const wiki = wikiOf(async () => [
      { path: 'projects/repo/learnings/a.md', title: 'A 经验', score: 5, mtime: 1000 },
      { path: 'projects/repo/learnings/b.md', title: 'B 经验', score: 10, mtime: 2000 },
      { path: 'projects/repo/ch_1/t_2.md', title: '任务页', score: 8, mtime: 1500 },
    ]);
    const block = await recallMemoryIndex(wiki, { requirementName: '登录', workspaceDir: TEST_WORKSPACE_DIR, maxEntries: 4 });
    expect(block).toContain('## KB 记忆索引');
    expect(block).toContain('A 经验');
    expect(block).toContain('B 经验');
    expect(block).toContain('任务页'); // learning 走路1、doc 走路2 合并
  });
  it('remote automatic index: canonical current repository survives ranking and quota selection', async () => {
    const workspaceDir = join(process.cwd(), 'src');
    const target = resolvePlanningRepoTarget(workspaceDir);
    expect(target.kind).toBe('resolved');
    if (target.kind !== 'resolved') throw new Error(target.reason);
    const repoSlug = target.repoSlug;
    const wiki = wikiOf(async () => [
      { path: `projects/${repoSlug}/learnings/current.md`, title: 'Current learning', score: 1, mtime: 10 },
      { path: 'projects/sibling/learnings/foreign.md', title: 'Sibling learning', score: 100, mtime: 1000 },
      { path: `projects/${repoSlug}/ch_1/t_1.md`, title: 'Current task', score: 1, mtime: 10 },
      { path: 'projects/sibling/ch_1/t_2.md', title: 'Sibling task', score: 100, mtime: 1000 },
      { path: 'projects/global/memories/atomic.md', title: 'Global memory', score: 1000, mtime: 2000 },
    ]);

    const block = await recallMemoryIndex(wiki, { requirementName: '登录', workspaceDir, maxEntries: 2 });
    expect(block).toContain(`projects/${repoSlug}/learnings/current.md`);
    expect(block).toContain(`projects/${repoSlug}/ch_1/t_1.md`);
    expect(block).not.toContain('projects/sibling/');
    expect(block).not.toContain('projects/global/memories/');
  });
  it('remote automatic index: missing workspace skips search', async () => {
    const search = vi.fn(async () => []);
    const wiki = wikiOf(search);
    await recallMemoryIndex(wiki, { requirementName: '登录', workspaceDir: null, maxEntries: 4 });
    expect(search).not.toHaveBeenCalled();
  });
  it('recallMemoryIndex: 全空 → null', async () => {
    const wiki = wikiOf(async () => []);
    expect(await recallMemoryIndex(wiki, { requirementName: null, workspaceDir: null, maxEntries: 4 })).toBeNull();
  });
  it('searchChecklists: returns every in-scope candidate so identity matching can disambiguate', async () => {
    const wiki = wikiOf(async (q) => q === '【需求】' ? [
      { path: 'projects/checklists/a.md', title: 't', score: 1, mtime: 1 },
      { path: 'evil/x.md', title: 't', score: 1, mtime: 1 },
      ...Array.from({ length: 5 }, (_, i) => ({ path: `projects/p/checklists/${i}.md`, title: 't', score: 1, mtime: 1 })),
    ] : []);
    expect(await searchChecklists(wiki, 'projects/')).toEqual(['projects/checklists/a.md', ...Array.from({ length: 5 }, (_, i) => `projects/p/checklists/${i}.md`)]);
  });
  it('local 模式：learnings 取 wiki/synthesis/learnings/，docs 取其余 wiki/**', async () => {
    const wiki = wikiOf(async () => [
      { path: 'wiki/synthesis/learnings/ch_c1/l1.md', title: 'L1', score: 0.9, mtime: 100 },
      { path: 'wiki/sources/ch_c1/t_t1.md', title: 'T1', score: 0.8, mtime: 90 },
      { path: 'projects/learnings/x.md', title: 'X', score: 0.7, mtime: 80 },
    ]);
    const learnings = await recallLearningIndex(wiki, { requirementName: '需求', workspaceDir: null, kbMode: 'local' });
    expect(learnings.map((r) => r.path)).toEqual(['wiki/synthesis/learnings/ch_c1/l1.md']);
  });
  it('local 模式：searchChecklists 用 wiki/queries/checklists/ 前缀', async () => {
    const wiki = wikiOf(async () => [{ path: 'wiki/queries/checklists/req-1.md', title: '【需求】r', score: 1, mtime: 1 }]);
    const c = await searchChecklists(wiki, 'wiki/queries/checklists/');
    expect(c).toEqual(['wiki/queries/checklists/req-1.md']);
  });
  it('searchChecklistsResult: timeout/unavailable is not a false "no checklist"', async () => {
    vi.useFakeTimers();
    try {
      const wiki = wikiOf(() => new Promise<SearchResult[]>(() => {}));
      const pending = searchChecklistsResult(wiki, 'projects/');
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await pending).toEqual({ ok: false, reason: 'timeout' });
    } finally {
      vi.useRealTimers();
    }
  });
  it('searchChecklistsResult: retries a transient failure once; genuine empty still succeeds empty', async () => {
    const search = vi.fn(async (): Promise<SearchResult[]> => []);
    search.mockRejectedValueOnce(new Error('kb-unreachable'));
    const outcome = await searchChecklistsResult(wikiOf(search), 'projects/');
    expect(outcome).toEqual({ ok: true, paths: [] });
    expect(search).toHaveBeenCalledTimes(2);
  });
  it('recallMemoryIndex 转发 kbMode（生产路径，审查 M6）', async () => {
    const wiki = wikiOf(async () => [
      { path: 'wiki/synthesis/learnings/ch_c1/l1.md', title: 'L1', score: 0.9, mtime: 100 },
      { path: 'projects/learnings/old.md', title: 'O', score: 0.5, mtime: 10 },
    ]);
    const idx = await recallMemoryIndex(wiki, { requirementName: '需求', workspaceDir: null, maxEntries: 8, kbMode: 'local' });
    expect(idx).toContain('wiki/synthesis/learnings/ch_c1/l1.md');
    expect(idx).not.toContain('projects/learnings/old.md');
  });
});
