import { describe, it, expect, vi } from 'vitest';
import { buildContractPublicationTool, buildWikiTools } from '../../src/tools/wiki-tools.js';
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

  it('routes trusted v2 wiki_write through the publication service and its recorded result', async () => {
    const wiki = {
      baseUrl: 'http://kb.test',
      write: vi.fn(),
      read: vi.fn(),
    } as unknown as WikiVaultClient;
    const publication = {
      publishForTask: vi.fn(async (taskId: string, content: string, writer: { write(p: string, c: string): Promise<{ path: string }> }) => {
        expect(taskId).toBe('t_w3');
        expect(content).toBe('# published');
        expect(await writer.write('projects/repo/ch_1/t_w3.md', content))
          .toEqual({ path: 'projects/repo/ch_1/t_w3.md' });
        return {
          pagePath: 'projects/repo/ch_1/t_w3.md',
          kbUrl: 'http://kb.test/#/page/projects/repo/ch_1/t_w3.md',
          publication: {
            taskId, phase: 'w3' as const, sourceRefs: [], pagePath: 'projects/repo/ch_1/t_w3.md',
            contentDigest: 'a'.repeat(64),
            result: {
              path: 'projects/repo/ch_1/t_w3.md', sha256: 'a'.repeat(64),
              mediaType: 'text/markdown', complete: true,
            },
          },
          replayed: false,
        };
      }),
    };
    const mc = wiki as unknown as { write: ReturnType<typeof vi.fn> };
    mc.write.mockResolvedValue({ path: 'projects/repo/ch_1/t_w3.md' });
    const tool = buildWikiTools(
      wiki,
      () => ({ actor: 'w', boundTaskId: 't_w3' }),
      () => 'projects/',
      { publication },
    ).find(item => item.name === 'wiki_write')!;

    await expect(tool.execute({
      pagePath: 'model-guess-not-authoritative',
      content: '# published',
    }, {} as never)).resolves.toEqual({
      path: 'projects/repo/ch_1/t_w3.md',
      kb_url: 'http://kb.test/#/page/projects/repo/ch_1/t_w3.md',
      page_path: 'projects/repo/ch_1/t_w3.md',
      // 受信任发布工具必须把完整回执交给模型：接收端要求 metadata.publication 含
      // sourceRefs / contentDigest / resultRef，而提示词明说模型不得推导 digest。
      // 模型只能原样回显工具返回的这份受信回执（2026-10-29 t_7_mvsg59r7 实测事故的同类修复）。
      publication: {
        sourceRefs: [],
        contentDigest: 'a'.repeat(64),
        resultRef: {
          path: 'projects/repo/ch_1/t_w3.md', sha256: 'a'.repeat(64),
          mediaType: 'text/markdown', complete: true,
        },
      },
    });
    expect(publication.publishForTask).toHaveBeenCalledTimes(1);
    expect(mc.write).toHaveBeenCalledTimes(1);
  });

  it('fails closed for v2 publication without a trusted bound task', async () => {
    const wiki = {
      baseUrl: 'http://kb.test',
      write: vi.fn(),
      read: vi.fn(),
    } as unknown as WikiVaultClient;
    const publication = { publishForTask: vi.fn() };
    const tool = buildWikiTools(
      wiki,
      () => ({ actor: 'w' }),
      () => 'projects/',
      { publication },
    ).find(item => item.name === 'wiki_write')!;

    await expect(tool.execute({
      pagePath: 'projects/repo/ch_1/t_w3.md',
      content: '# published',
    }, {} as never)).rejects.toThrow(/trusted bound taskId/);
    expect(publication.publishForTask).not.toHaveBeenCalled();
    expect((wiki as unknown as { write: ReturnType<typeof vi.fn> }).write).not.toHaveBeenCalled();
  });

  it('contract_publish is content-only and returns the service-owned receipt', async () => {
    const wiki = {
      baseUrl: 'http://kb.example.local:3000',
      write: vi.fn(async (pagePath: string, content: string) => ({ path: pagePath, rawMd: content })),
      read: vi.fn(async (pagePath: string) => ({ path: pagePath, rawMd: '# published' })),
    } as unknown as WikiVaultClient;
    const receipt = {
      pagePath: 'projects/repo/ch_1/t_1.md',
      kbUrl: 'http://kb.example.local:3000/#/page/projects/repo/ch_1/t_1.md',
      publication: {
        taskId: 't_1',
        phase: 'w2' as const,
        sourceRefs: [{ id: 'source-1', revision: 1, digest: 'a'.repeat(64) }],
        pagePath: 'projects/repo/ch_1/t_1.md',
        contentDigest: 'b'.repeat(64),
        result: {
          path: 'results/publish.json', sha256: 'c'.repeat(64),
          mediaType: 'application/json', complete: true as const,
        },
      },
      replayed: false,
    };
    const publication = {
      publishForTask: vi.fn(async (taskId: string, content: string, writer: { write(p: string, c: string): Promise<{ path: string }> }) => {
        expect(taskId).toBe('t_1');
        expect((await writer.write(receipt.pagePath, content)).path).toBe(receipt.pagePath);
        return receipt;
      }),
    };
    const tool = buildContractPublicationTool(wiki, () => ({ actor: 'w', boundTaskId: 't_1' }), publication);
    const output = await (tool as unknown as {
      execute(args: { content: string }, exec: unknown): Promise<Record<string, unknown>>;
    }).execute({ content: '# published' }, { agent: {}, callId: 'call-1' });
    expect(output).toEqual({
      path: receipt.pagePath,
      page_path: receipt.pagePath,
      kb_url: receipt.kbUrl,
      publication: {
        sourceRefs: receipt.publication.sourceRefs,
        contentDigest: receipt.publication.contentDigest,
        resultRef: receipt.publication.result,
      },
    });
  });
});
