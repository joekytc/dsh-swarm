import { describe, it, expect, vi } from 'vitest';
import { buildWikiTools } from '../../src/tools/wiki-tools.js';
import type { WikiVaultClient } from '../../src/wiki/wiki-vault-client.js';

describe('buildWikiTools (W 角色 KB 工具)', () => {
  it('Q4: wiki_write 返回完整 kb_url（host 用 config.wikiVault.baseUrl，杜绝 LLM 手写错域名）', async () => {
    const base = 'http://kb.example.local:3000';
    const wiki = {
      baseUrl: base,
      write: vi.fn(async (p: string) => ({ path: p })),
    } as unknown as WikiVaultClient;
    const tools = buildWikiTools(wiki, () => ({ actor: 'w' as const }));
    const writeTool = tools.find((t) => (t as { name?: string }).name === 'wiki_write')!;
    const out = await (writeTool as unknown as { execute(args: { pagePath: string; content: string }): Promise<unknown> }).execute({
      pagePath: 'projects/repo/ch_1/t_1.md',
      content: '# x',
    });
    expect(out).toEqual({
      path: 'projects/repo/ch_1/t_1.md',
      kb_url: base + '/#/page/projects/repo/ch_1/t_1.md',
    });
  });

  it('Q4: baseUrl 尾斜杠被裁剪，不产生 //#/ 双斜杠', async () => {
    const wiki = {
      baseUrl: 'http://kb.example.local:3000/',
      write: vi.fn(async (p: string) => ({ path: p })),
    } as unknown as WikiVaultClient;
    const tools = buildWikiTools(wiki, () => ({ actor: 'w' as const }));
    const writeTool = tools.find((t) => (t as { name?: string }).name === 'wiki_write')!;
    const out = await (writeTool as unknown as { execute(args: { pagePath: string; content: string }): Promise<unknown> }).execute({
      pagePath: 'projects/repo/ch_1/t_2.md',
      content: '# x',
    });
    expect(out).toEqual({
      path: 'projects/repo/ch_1/t_2.md',
      kb_url: 'http://kb.example.local:3000/#/page/projects/repo/ch_1/t_2.md',
    });
  });

  it('Q3&5: wiki_write 拒绝白名单外 pagePath（LLM 自造路径 → kb-rejected）', async () => {
    const wiki = {
      baseUrl: 'http://kb.example.local:3000',
      write: vi.fn(async (p: string) => ({ path: p })),
    } as unknown as WikiVaultClient;
    const tools = buildWikiTools(wiki, () => ({ actor: 'w' as const }));
    const writeTool = tools.find((t) => (t as { name?: string }).name === 'wiki_write')!;
    const def = writeTool as unknown as { execute(args: { pagePath: string; content: string }): Promise<unknown> };
    // 错误示例：绝对路径/缺 projects/ 前缀/拼错层级——一律拒绝
    for (const bad of ['/kb/x.md', 'kb/x.md', 'projects/x.md', 'projects/ch_1/foo.md']) {
      await expect(def.execute({ pagePath: bad, content: '# x' })).rejects.toThrow(/outside allowed namespaces|kb-rejected/);
    }
    // 合法三类命名空间放行（repoSlug=[a-z0-9-]+，由链 workspaceDir 派生）
    await expect(def.execute({ pagePath: 'projects/repo/ch_1/t_1.md', content: '# x' })).resolves.toMatchObject({ path: 'projects/repo/ch_1/t_1.md' });
    await expect(def.execute({ pagePath: 'projects/repo/ch_1/review/r1.md', content: '# x' })).resolves.toMatchObject({ path: 'projects/repo/ch_1/review/r1.md' });
    await expect(def.execute({ pagePath: 'projects/repo/checklists/req.md', content: '# x' })).resolves.toMatchObject({ path: 'projects/repo/checklists/req.md' });
  });
  it('wiki_search applies the default limit of 20 and honors an explicit limit', async () => {
    const results = Array.from({ length: 30 }, (_, i) => ({ path: `projects/repo/p${i}.md`, title: `t${i}`, score: 100 - i, mtime: i }));
    const wiki = { baseUrl: 'http://kb.test', search: vi.fn(async () => results) } as unknown as WikiVaultClient;
    const tools = buildWikiTools(wiki, () => ({ actor: 'w' as const }));
    const search = tools.find((t) => (t as { name?: string }).name === 'wiki_search') as unknown as {
      execute(args: Record<string, unknown>): Promise<Array<{ path: string }>>;
    };

    const byDefault = await search.execute({ q: 'x' });
    expect(byDefault.map((r) => r.path)).toEqual(results.slice(0, 20).map((r) => r.path));

    const limited = await search.execute({ q: 'x', limit: 3 });
    expect(limited.map((r) => r.path)).toEqual(results.slice(0, 3).map((r) => r.path));
  });

  it('custom pagePrefix is honored by the write allowlist', async () => {
    const wiki = { baseUrl: 'http://kb.test', write: vi.fn(async (path: string) => ({ path })) } as unknown as WikiVaultClient;
    const tool = buildWikiTools(wiki, () => ({ actor: 'w' }), () => 'archive/projects/').find((item) => item.name === 'wiki_write')!;
    await expect(tool.execute({ pagePath: 'archive/projects/repo/ch_1/t_1.md', content: 'x' }, {} as never)).resolves.toMatchObject({ path: 'archive/projects/repo/ch_1/t_1.md' });
    await expect(tool.execute({ pagePath: 'projects/repo/ch_1/t_1.md', content: 'x' }, {} as never)).rejects.toThrow(/kb-rejected/);
  });
});
