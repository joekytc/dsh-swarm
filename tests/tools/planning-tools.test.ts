import { describe, it, expect, vi } from 'vitest';
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import { buildPlanningTools } from '../../src/tools/planning-tools.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { extractChecklistJson } from '../../src/domain/planning-checklist.js';
import type { CapabilityInput, CapabilityInstaller, CapabilityProbe } from '../../src/domain/capability.js';
import { WikiVaultClient } from '../../src/wiki/wiki-vault-client.js';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const baseChecklist = {
  spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
  manifest: { repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] },
  clarifications: [{ q: '目的?', a: '完整决策正文：采用方案 A，字段名 foo' }],
  doubts: [],
  sources: [{ type: 'TAPD' as const, url: 'https://tapd.cn/123', note: '需求单' }],
  prdCollection: [] as Array<{ url: string; status: 'collected' | 'blocked'; summary: string }>,
};

const capabilityInput = (over: Partial<CapabilityInput> = {}): CapabilityInput => ({
  workspaceDir: '/ws/repo',
  hasNodeToolchain: true,
  openspec: { cli: { present: false }, layout: true },
  installedSkills: ['llm-wiki-skill'],
  registeredPresets: ['kanban-v'],
  mcpServers: ['tapd'],
  requiredPresets: [],
  requiredMcp: [],
  ocr: { cliPresent: true },
  ...over,
});

const fakeProbe = (over: Partial<CapabilityInput> = {}): CapabilityProbe => ({ probe: async () => capabilityInput(over) });

function deps(over: Partial<Parameters<typeof buildPlanningTools>[0]> = {}) {
  const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pt-'))));
  const wiki = { write: vi.fn(async () => ({ path: 'projects/repo/checklists/s.md' })) } as unknown as WikiVaultClient;
  return {
    service: svc, wiki, getCaller: () => ({ actor: 'human' as const }),
    tempDir: () => '/tmp/checklists', prefixRoutes: DEFAULT_PREFIX_ROUTES,
    resolveWorkspaceDir: () => '/ws/repo', probe: fakeProbe(), ...over,
  };
}

describe('planning tools', () => {
  it('planning_checklist_save: 合法清单写 KB 返回 ref', async () => {
    const tools = buildPlanningTools(deps());
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ checklist: baseChecklist }) as { ok: true; source: string; repoPath: string; ref: string };
    expect(res.ok).toBe(true);
    expect(res.source).toBe('kb');
    expect(res.repoPath).toBe('/ws/repo');
    expect(res.ref).toMatch(/^projects\/repo\/checklists\/.+\.md$/); // localPath='/ws/repo' → repoSlug='repo'
  });
  it('planning_checklist_save: KB 不可达 → 重试一次后兜底临时目录，并显式回传 kbWriteFailed', async () => {
    const write = vi.fn(async () => { const e = new Error('kb-unreachable'); (e as { code?: string }).code = 'kb-unreachable'; throw e; });
    const wiki = { write } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ wiki }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ checklist: baseChecklist }) as { ok: true; source: 'temp'; ref: string; kbWriteFailed: boolean; attempts: number; kbError: { message: string } };
    expect(res.source).toBe('temp');
    expect(res.ref).toContain('/tmp/checklists/');
    expect(res.kbWriteFailed).toBe(true);
    expect(res.attempts).toBe(2);
    expect(res.kbError.message).toContain('kb-unreachable');
    expect(write).toHaveBeenCalledTimes(2);
  });
  it('planning_checklist_save: KB 首次失败、重试成功 → source kb（不落临时目录）', async () => {
    const write = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('kb-unreachable'), { code: 'kb-unreachable' }))
      .mockResolvedValueOnce({ path: 'projects/repo/checklists/s.md' });
    const tools = buildPlanningTools(deps({ wiki: { write } as unknown as WikiVaultClient }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ checklist: baseChecklist }) as { source: string; ref: string };
    expect(res.source).toBe('kb');
    expect(res.ref).toMatch(/^projects\/repo\/checklists\//);
    expect(write).toHaveBeenCalledTimes(2);
  });
  it('evidence 反查用服务端预取记录：提交的 manifest 没抄 findings 也能通过', async () => {
    const manifest = {
      repo: { localPath: '/ws/repo', dirtyFiles: [] },
      files: [],
      findings: [{ question: 'q', conclusion: 'c', evidence: [{ path: 'src/hooks/useFetch.js', lines: '45-46', excerpt: 'controller.value?.abort()' }] }],
    };
    const spawnPrefetch = vi.fn(async () => JSON.stringify(manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const pf = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<unknown> };
    await pf.execute({ scope: 'useFetch', repoPath: '/ws/repo' });
    const save = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const cl = {
      ...baseChecklist,
      clarifications: [{ q: '防重复?', a: '完整决策：复用 useFetch 的 abort 语义，不新增节流', evidence: [{ path: 'src/hooks/useFetch.js', lines: '45-46' }] }],
    };
    await expect(save.execute({ checklist: cl })).resolves.toMatchObject({ source: 'kb' });
  });
  it('evidence 未预取且 manifest 也未声明 → 仍然拒收（无凭据引用）', async () => {
    const tools = buildPlanningTools(deps());
    const save = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const cl = {
      ...baseChecklist,
      clarifications: [{ q: 'q', a: '完整决策：复用 useFetch 的 abort 语义', evidence: [{ path: 'src/hooks/useFetch.js', lines: '45-46' }] }],
    };
    await expect(save.execute({ checklist: cl })).rejects.toThrow(/not backed by the prefetch manifest/);
  });
  it('planning_checklist_save: schema 非法 → 抛错拒绝', async () => {
    const tools = buildPlanningTools(deps());
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const bad = { ...baseChecklist, spec: { ...baseChecklist.spec, testing: '' } };
    await expect(t.execute({ checklist: bad })).rejects.toThrow(/spec.testing/);
  });
  it('planning_checklist_save: 落库 body 已格式化（标题【需求】+ 各段 markdown，非裸 JSON）', async () => {
    const wiki = { write: vi.fn(async () => ({ path: 'projects/repo/checklists/s.md' })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ wiki }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    await t.execute({ checklist: baseChecklist });
    const body = String((wiki.write as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] ?? '');
    expect(body.startsWith('# 【需求】p')).toBe(true);
    expect(body).toContain('## Spec');
    expect(body).toContain('## 澄清问答');
    // 非裸 JSON 断言限定人读段：机读段（页尾 checklist-json 注释）是设计内无损 JSON，不属"裸 dump"回归
    const human = body.slice(0, body.indexOf('<!-- dsh-swarm:checklist-json'));
    expect(human).not.toContain('"problem"');
  });
  it('planning_prefetch: 派只读子代理并返回 manifest', async () => {
    const spawnPrefetch = vi.fn(async (_prompt: string, _ws?: string, _parent?: unknown, _signal?: unknown) => JSON.stringify(baseChecklist.manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ scope: '登录模块', repoPath: '/ws/repo' }) as { ok: true; manifest: unknown };
    expect(spawnPrefetch).toHaveBeenCalled();
    expect((res.manifest as { repo: { localPath: string } }).repo.localPath).toBe('/ws/repo');
  });
  it('planning_prefetch: facts 逐条写入 prompt，要求每点回一条 findings 证据', async () => {
    const spawnPrefetch = vi.fn(async (_prompt: string) => JSON.stringify(baseChecklist.manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<unknown> };
    await t.execute({ scope: '登录模块', facts: ['状态枚举在哪定义', '是否有现成 hook'], repoPath: '/ws/repo' });
    const prompt = String(spawnPrefetch.mock.calls[0]![0]);
    expect(prompt).toContain('1. 状态枚举在哪定义');
    expect(prompt).toContain('2. 是否有现成 hook');
    expect(prompt).toContain('待查证事实点（逐条必须回一条 findings）');
  });
  it('planning_prefetch: prompt 只含任务体，不重复规则/证据/输出契约（单源在 PREFETCH_PERSONA）', async () => {
    const spawnPrefetch = vi.fn(async (_prompt: string) => JSON.stringify(baseChecklist.manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<unknown> };
    await t.execute({ scope: '登录模块', facts: ['状态枚举在哪定义'], repoPath: '/ws/repo' });
    const prompt = String(spawnPrefetch.mock.calls[0]![0]);
    expect(prompt).not.toContain('证据规则');
    expect(prompt).not.toContain('输出：仅输出一个 JSON 对象');
    expect(prompt).not.toContain('"findings":[{"question"');
  });
  it('planning_prefetch: 未给 facts 时提示按 scope 自行拆分事实点', async () => {
    const spawnPrefetch = vi.fn(async (_prompt: string) => JSON.stringify(baseChecklist.manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<unknown> };
    await t.execute({ scope: '登录模块', repoPath: '/ws/repo' });
    expect(String(spawnPrefetch.mock.calls[0]![0])).toContain('按 scope 自行拆分');
  });
  it('planning_prefetch: tasks[] 扇出 N 个子代理（并发）并合并 files/findings', async () => {
    const spawnPrefetch = vi.fn(async (prompt: string) => {
      const scope = /scope: (.+)/.exec(prompt)?.[1]?.trim() ?? '';
      const path = scope === '后端' ? 'src/a.ts' : 'src/b.ts';
      return JSON.stringify({
        repo: { localPath: '/ws/repo', dirtyFiles: [] },
        files: [{ path, expected: 'exists' }],
        findings: [{ question: scope, conclusion: `${scope} 结论`, evidence: [{ path, lines: '1-2', excerpt: 'x' }] }],
      });
    });
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ tasks: [{ scope: '后端', facts: ['枚举在哪'] }, { scope: '前端' }] }) as {
      ok: true;
      manifest: { files: Array<{ path: string }>; findings: Array<{ question: string }> };
      tasks: unknown[];
    };
    expect(spawnPrefetch).toHaveBeenCalledTimes(2);
    expect(res.manifest.files.map((f) => f.path)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(res.manifest.findings.map((f) => f.question)).toEqual(['后端', '前端']);
    expect(res.tasks).toHaveLength(2);
  });
  it('planning_prefetch: 单个子代理自纠后仍失败 → 其余结果照常返回（partial + failedTasks）', async () => {
    const spawnPrefetch = vi.fn(async (prompt: string) => {
      if (prompt.includes('scope: 前端')) throw new Error('child crashed');
      return JSON.stringify({ repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] });
    });
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const res = await t.execute({ tasks: [{ scope: '后端' }, { scope: '前端' }] });
    expect(res.partial).toBe(true);
    expect(res.failedTasks).toEqual([expect.objectContaining({ scope: '前端', attempts: 2 })]);
    expect((res.tasks as unknown[])).toHaveLength(1);
    // 后端 1 次 + 前端 2 次（含一次自纠重试）
    expect(spawnPrefetch).toHaveBeenCalledTimes(3);
  });
  it('planning_prefetch: 格式失败触发一次自纠重试，重试 prompt 带校验错误原文', async () => {
    let frontAttempts = 0;
    const spawnPrefetch = vi.fn(async (prompt: string) => {
      if (prompt.includes('scope: 前端')) {
        frontAttempts += 1;
        if (frontAttempts === 1) return JSON.stringify({ repo: { localPath: '', dirtyFiles: [] }, files: [] });
        expect(prompt).toContain('Retry after validation failure');
        expect(prompt).toContain('repo.localPath');
        return JSON.stringify({ repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] });
      }
      return JSON.stringify({ repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] });
    });
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const res = await t.execute({ tasks: [{ scope: '后端' }, { scope: '前端' }] });
    expect(res.partial).toBeUndefined();
    expect((res.tasks as unknown[])).toHaveLength(2);
    expect(frontAttempts).toBe(2);
  });
  it('planning_prefetch: 全部 task 自纠后仍失败 → AggregateError 点名每个 scope', async () => {
    const spawnPrefetch = vi.fn(async () => { throw new Error('child crashed'); });
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(t.execute({ tasks: [{ scope: '后端' }, { scope: '前端' }] })).rejects.toThrow(/all 2 read-only sub-agents failed/);
    expect(spawnPrefetch).toHaveBeenCalledTimes(4);
  });
  it('planning_prefetch: tasks[] 跨仓库 → 结构化 retriable，未派发任何子代理', async () => {
    const spawnPrefetch = vi.fn(async () => JSON.stringify({ repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] }));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const res = await t.execute({ tasks: [{ scope: 'a', repoPath: '/ws/a' }, { scope: 'b', repoPath: '/ws/b' }] });
    expect(res).toMatchObject({ ok: false, retriable: true });
    expect(String(res.error)).toMatch(/must target one repo/);
    expect(String(res.nextAction)).toMatch(/once per repository/);
    expect(spawnPrefetch).not.toHaveBeenCalled();
  });
  it('planning_prefetch: scope 与 tasks 均缺 → 结构化 retriable（空参不自纠不返回）', async () => {
    const tools = buildPlanningTools(deps({ spawnPrefetch: vi.fn() }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const res = await t.execute({});
    expect(res).toMatchObject({ ok: false, retriable: true });
    expect(String(res.error)).toMatch(/non-empty scope/);
    expect(String(res.nextAction)).toContain('Do not treat this error as a result');
    expect(res.example).toHaveProperty('tasks');
  });
  it('planning_prefetch: 未给 category → 默认 code，单任务派发一次', async () => {
    const spawnPrefetch = vi.fn(async (_prompt: string) => JSON.stringify(baseChecklist.manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<unknown> };
    await t.execute({ scope: '登录模块', repoPath: '/ws/repo' });
    expect(spawnPrefetch).toHaveBeenCalledTimes(1);
    expect(String(spawnPrefetch.mock.calls[0]![0])).toContain('category: code');
  });
  it('planning_prefetch: code 超过 2 个 → retriable，未派发任何子代理', async () => {
    const spawnPrefetch = vi.fn(async () => JSON.stringify(baseChecklist.manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const res = await t.execute({
      tasks: [
        { category: 'code', scope: 'a' }, { category: 'code', scope: 'b' }, { category: 'code', scope: 'c' },
      ],
    });
    expect(res).toMatchObject({ ok: false, retriable: true });
    expect(String(res.error)).toContain('code 3/2');
    expect(spawnPrefetch).not.toHaveBeenCalled();
  });
  it('planning_prefetch: 2 个 code + 2 个 doc → 正常派发 4 次', async () => {
    const spawnPrefetch = vi.fn(async (_prompt: string) => JSON.stringify({ repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] }));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const res = await t.execute({
      tasks: [
        { category: 'code', scope: 'a' }, { category: 'code', scope: 'b' },
        { category: 'doc', scope: 'c' }, { category: 'doc', scope: 'd' },
      ],
    });
    expect(res.ok).toBe(true);
    expect(spawnPrefetch).toHaveBeenCalledTimes(4);
  });
  it('planning_prefetch: 总数超过 4 → retriable，未派发任何子代理', async () => {
    const spawnPrefetch = vi.fn(async () => JSON.stringify(baseChecklist.manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const res = await t.execute({
      tasks: [
        { category: 'code', scope: 'a' }, { category: 'code', scope: 'b' },
        { category: 'code', scope: 'c' }, { category: 'code', scope: 'd' },
        { category: 'doc', scope: 'e' },
      ],
    });
    expect(res).toMatchObject({ ok: false, retriable: true });
    expect(String(res.error)).toContain('total 5/4');
    expect(spawnPrefetch).not.toHaveBeenCalled();
  });
  it('planning_prefetch: 非法 category 被参数 schema 拒绝并点名索引与允许值', async () => {
    const spawnPrefetch = vi.fn(async () => JSON.stringify(baseChecklist.manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    await expect(t.execute({ tasks: [{ category: 'code', scope: 'a' }, { category: 'sql', scope: 'b' }] }))
      .rejects.toThrow(/tasks\[1\]\.category.*code.*doc/);
    expect(spawnPrefetch).not.toHaveBeenCalled();
  });
  it('planning_prefetch: doc 任务 prompt 标注 category 与知识库只读检索指引', async () => {
    const spawnPrefetch = vi.fn(async (_prompt: string) => JSON.stringify({ repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] }));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<unknown> };
    await t.execute({ category: 'doc', scope: '验收说明', repoPath: '/ws/repo' });
    const prompt = String(spawnPrefetch.mock.calls[0]![0]);
    expect(prompt).toContain('category: doc');
    expect(prompt).toContain('wiki_search');
    expect(prompt).toContain('wiki_read');
  });
  it('planning_prefetch: exec.agent/signal 经 ToolRunContext 透传给 spawnPrefetch（子代理缝血缘+取消通道）', async () => {
    const spawnPrefetch = vi.fn(async (_prompt: string, _ws?: string, _parent?: unknown, _signal?: unknown) => JSON.stringify(baseChecklist.manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown, exec?: unknown): Promise<unknown> };
    const parentAgent = { id: 'agent-main' };
    const signal = new AbortController().signal;
    await t.execute({ scope: 's', repoPath: '/ws/repo' }, { agent: parentAgent, signal });
    // 位置参数：(prompt, workspaceDir, parentAgent, signal)
    const call = spawnPrefetch.mock.calls[0]!;
    expect(call[1]).toBe('/ws/repo');
    expect(call[2]).toBe(parentAgent);
    expect(call[3]).toBe(signal);
  });
  it('planning_checklist_save: restoreRef（前缀内）覆盖原页，不产生重复页', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ wiki }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ checklist: baseChecklist, restoreRef: 'projects/repo/checklists/session_main-old.md' }) as { ok: true; ref: string; source: string };
    expect(res.ref).toBe('projects/repo/checklists/session_main-old.md'); // 覆盖原页
    expect(res.source).toBe('kb');
    expect((wiki.write as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1); // 仅一次写入（无重复页）
    expect((wiki.write as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toBe('projects/repo/checklists/session_main-old.md');
  });
  it('planning_checklist_save: restoreRef 在前缀外 → 忽略（新建页，slug 命名）', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ wiki }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ checklist: baseChecklist, restoreRef: 'evil/outside.md' }) as { ok: true; ref: string };
    // Q3&5: 新建页按需求名 slug 命名（problem='p' → slug 'p'），不再用 session_main- 时间戳
    expect(res.ref).toMatch(/^projects\/repo\/checklists\/p-[0-9a-z]+\.md$/);
    expect(res.ref).not.toBe('evil/outside.md');
  });
  it('planning_checklist_save: restoreRef + KB 不可达 → 兜底临时目录', async () => {
    const wiki = { write: vi.fn(async () => { const e = new Error('kb-unreachable'); (e as { code?: string }).code = 'kb-unreachable'; throw e; }) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ wiki }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ checklist: baseChecklist, restoreRef: 'projects/repo/checklists/session_main-old.md' }) as { ok: true; ref: string; source: string };
    expect(res.source).toBe('temp');
    expect(res.ref).toContain('/tmp/checklists/');
  });
  it('planning_checklist_save: localPath 与 /plan: 工作区不一致 → [workspace-mismatch] 阻断（不可跳过）', async () => {
    const tools = buildPlanningTools(deps({ resolveWorkspaceDir: () => '/ws/other-repo' }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(t.execute({ checklist: baseChecklist })).rejects.toThrow(/\[workspace-mismatch\]/);
  });
  it('planning_checklist_save: resolveWorkspaceDir 为 null（未捕获）→ 不触发闸1，正常落库', async () => {
    const tools = buildPlanningTools(deps({ resolveWorkspaceDir: () => null }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ checklist: baseChecklist }) as { ok: boolean; source: string };
    expect(res.ok).toBe(true);
  });
  it('planning_learning_save: scope=chain → projects/<repoSlug>/<chainId>/learnings/ + ref', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'ptl-'))));
    const chain = await svc.createChain({ title: '【需求】A', ownerSessionId: 'session_main', workspaceDir: '/ws/repo' }, 'human');
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ service: svc, wiki }));
    const t = tools.find((x) => x.name === 'planning_learning_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ learning: { title: '调度器需显式启动', lesson: '教训', evidence: chain.id, tags: ['dispatcher', 'reusable'] }, scope: 'chain', chainId: chain.id }) as { ok: true; ref: string; scope: string };
    expect(res.ok).toBe(true);
    expect(res.ref).toMatch(new RegExp(`^projects/repo/${chain.id}/learnings/.+\\.md$`));
    const body = String((wiki.write as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] ?? '');
    expect(body).toContain('type: learning');
  });
  it('planning_learning_save: scope=project → projects/<repoSlug>/learnings/', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'ptl2-'))));
    const chain = await svc.createChain({ title: '【需求】A', ownerSessionId: 'session_main', workspaceDir: '/ws/vueadmin' }, 'human');
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ service: svc, wiki }));
    const t = tools.find((x) => x.name === 'planning_learning_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ learning: { title: '经验', lesson: 'l', evidence: chain.id, tags: ['reusable'] }, scope: 'project', chainId: chain.id }) as { ok: true; ref: string };
    expect(res.ref).toMatch(/^projects\/vueadmin\/learnings\//);
  });
  it('planning_learning_save: 硬校验——非法 schema / 未知链 / 无 workspaceDir 均 throw', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'ptl3-'))));
    const chain = await svc.createChain({ title: '【需求】A', ownerSessionId: 'session_main' }, 'human');
    const tools = buildPlanningTools(deps({ service: svc, wiki: { write: vi.fn(async () => ({ path: 'x' })) } as never }));
    const t = tools.find((x) => x.name === 'planning_learning_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(t.execute({ learning: { title: '', lesson: 'l', evidence: 'e', tags: [] }, scope: 'chain', chainId: chain.id })).rejects.toThrow(/learning.title/);
    await expect(t.execute({ learning: { title: 't', lesson: 'l', evidence: 'e', tags: [] }, scope: 'chain', chainId: chain.id })).rejects.toThrow(/类别标签/); // 类别硬闸：tags 必含五类之一
    await expect(t.execute({ learning: { title: 't', lesson: 'l', evidence: 'e', tags: ['reusable'] }, scope: 'chain', chainId: 'ch_不存在' })).rejects.toThrow(/unknown chain/);
    await expect(t.execute({ learning: { title: 't', lesson: 'l', evidence: 'e', tags: ['reusable'] }, scope: 'project', chainId: chain.id })).rejects.toThrow(/workspaceDir/); // 该链无 workspaceDir
    const chainNoWs = await svc.createChain({ title: '【需求】B', ownerSessionId: 'session_main' }, 'human');
    await expect(t.execute({ learning: { title: 't', lesson: 'l', evidence: 'e', tags: ['reusable'] }, scope: 'chain', chainId: chainNoWs.id })).rejects.toThrow(/workspaceDir/);
    await expect(t.execute({ learning: { title: 't', lesson: 'l', evidence: 'e', tags: ['reusable'] }, scope: 'project', chainId: chainNoWs.id })).rejects.toThrow(/workspaceDir/);
  });
  it('planning_learning_save: mistake 标签 A 类硬复核——链信号累计 <2 throw，≥2 放行', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'ptl6-'))));
    const chain = await svc.createChain({ title: '【需求】A', ownerSessionId: 'session_main', workspaceDir: '/ws/repo' }, 'human');
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ service: svc, wiki }));
    const t = tools.find((x) => x.name === 'planning_learning_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    // 0 信号：编造犯错教训被机械拦下
    await expect(t.execute({ learning: { title: '教训', lesson: 'l', evidence: chain.id, tags: ['mistake'] }, scope: 'chain', chainId: chain.id })).rejects.toThrow(/mistake-gate/);
    await svc.auditWarning(chain.id, [{ source: 's', detail: 'd', paths: ['/x'] }], 'system');
    await expect(t.execute({ learning: { title: '教训', lesson: 'l', evidence: chain.id, tags: ['mistake'] }, scope: 'chain', chainId: chain.id })).rejects.toThrow(/mistake-gate/); // 1 信号仍不够
    await svc.auditWarning(chain.id, [{ source: 's', detail: 'd2', paths: ['/x'] }], 'system');
    const res = await t.execute({ learning: { title: '教训', lesson: 'l', evidence: chain.id, tags: ['mistake'] }, scope: 'chain', chainId: chain.id }) as { ok: true };
    expect(res.ok).toBe(true);
  });
  it('planning_learning_save: KB 不可达 → {ok:false, reason:kb-unreachable}（不 throw、无临时兜底）', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'ptl4-'))));
    const chain = await svc.createChain({ title: '【需求】A', ownerSessionId: 'session_main', workspaceDir: '/ws/repo' }, 'human');
    const wiki = { write: vi.fn(async () => { const e = new Error('kb-unreachable'); (e as { code?: string }).code = 'kb-unreachable'; throw e; }) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ service: svc, wiki }));
    const t = tools.find((x) => x.name === 'planning_learning_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ learning: { title: 't', lesson: 'l', evidence: chain.id, tags: ['reusable'] }, scope: 'chain', chainId: chain.id }) as { ok: false; reason: string };
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('kb-unreachable');
  });
  it('planning_memory_recall: path 白名单硬校验 + 全文截断 8000', async () => {
    const wiki = { read: vi.fn(async () => ({ path: 'projects/repo/learnings/a.md', rawMd: '# A\n' + 'x'.repeat(9000) })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ wiki }));
    const t = tools.find((x) => x.name === 'planning_memory_recall')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ path: 'projects/repo/learnings/a.md' }) as { ok: true; content: string };
    expect(res.ok).toBe(true);
    expect(res.content.length).toBe(8001); // 8000 + '…'
    await expect(t.execute({ path: 'evil/outside.md' })).rejects.toThrow(/kb-rejected|outside allowed/);
  });
  it('local 模式：checklist 落 wiki/queries/checklists/ 前缀', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ kbMode: 'local', wiki }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ checklist: baseChecklist }) as { ok: true; source: string; ref: string };
    expect(res.source).toBe('kb');
    const writes = (wiki.write as ReturnType<typeof vi.fn>).mock.calls;
    expect(String(writes[0]![0]).startsWith('wiki/queries/checklists/')).toBe(true);
  });
  it('local 模式：learning scope=chain 落 wiki/synthesis/learnings/<chainId>/', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'ptl5-'))));
    const chain = await svc.createChain({ title: '【需求】A', ownerSessionId: 'session_main' }, 'human');
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ service: svc, wiki, kbMode: 'local' }));
    const t = tools.find((x) => x.name === 'planning_learning_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    await t.execute({ learning: { title: 't', lesson: 'l', evidence: chain.id, tags: ['reusable'] }, scope: 'chain', chainId: chain.id });
    const writes = (wiki.write as ReturnType<typeof vi.fn>).mock.calls;
    expect(String(writes[0]![0]).startsWith(`wiki/synthesis/learnings/${chain.id}/`)).toBe(true);
  });
  it('planning_memory_recall: local 模式 path=wiki/** 读回成功（local 白名单分支）', async () => {
    const wiki = { read: vi.fn(async (p: string) => ({ path: p, rawMd: '# checklist\n- x' })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ kbMode: 'local', wiki }));
    const t = tools.find((x) => x.name === 'planning_memory_recall')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ path: 'wiki/queries/checklists/x.md' }) as { ok: true; path: string; content: string };
    expect(res.ok).toBe(true);
    expect(res.path).toBe('wiki/queries/checklists/x.md');
    expect(res.content).toContain('# checklist');
    expect((wiki.read as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toBe('wiki/queries/checklists/x.md');
    // local 白名单外的 projects/ 页被拒
    await expect(t.execute({ path: 'projects/learnings/a.md' })).rejects.toThrow(/kb-rejected|outside wiki/);
  });
  it('planning_memory_recall: remote 模式 wiki/ path 仍拒（projects/ 白名单不因 local 修复而放宽）', async () => {
    const wiki = { read: vi.fn(async () => ({ path: 'x', rawMd: '' })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ kbMode: 'remote', wiki }));
    const t = tools.find((x) => x.name === 'planning_memory_recall')! as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(t.execute({ path: 'wiki/queries/checklists/x.md' })).rejects.toThrow(/kb-rejected|outside allowed/);
    expect((wiki.read as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
  });
  it('planning_memory_recall: query 模式 top5 + 不可达软失败 + disabled', async () => {
    const wiki = { search: vi.fn(async () => [{ path: 'p', title: 't', score: 1, mtime: 1 }]) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ wiki, memoryEnabled: false }));
    const t = tools.find((x) => x.name === 'planning_memory_recall')! as unknown as { execute(args: unknown): Promise<unknown> };
    expect(await t.execute({ query: 'x' })).toEqual({ ok: false, reason: 'disabled' });
    const tools2 = buildPlanningTools(deps({ wiki }));
    const t2 = tools2.find((x) => x.name === 'planning_memory_recall')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t2.execute({ query: 'x' }) as { ok: true; results: unknown[] };
    expect(res.ok).toBe(true);
    expect(res.results).toHaveLength(1);
  });
  it('planning_checklist_save: flowMode=swarm → 返回体带 nextStep 确认闸指引', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })), search: async () => [] } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ wiki, flowMode: () => 'swarm' }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const res = await t.execute({ checklist: baseChecklist });
    expect(res['ok']).toBe(true);
    expect(String(res['nextStep'])).toContain(SWARM_NEXT);
    expect(String(res['nextStep'])).toContain("intent:'openspec'");
  });
  it('planning_checklist_save: flowMode 缺省/prefix → 返回体无 nextStep（前缀兼容）', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })), search: async () => [] } as unknown as WikiVaultClient;
    for (const flowMode of [undefined, () => 'prefix' as const]) {
      const tools = buildPlanningTools(deps({ wiki, flowMode }));
      const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
      const res = await t.execute({ checklist: baseChecklist });
      expect(res['nextStep']).toBeUndefined();
    }
  });
  it('planning_checklist_save: 缺 sources → 硬闸拒收', async () => {
    const tools = buildPlanningTools(deps());
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const { sources: _s, ...bad } = baseChecklist;
    await expect(t.execute({ checklist: bad })).rejects.toThrow(/sources/);
  });
  it('planning_checklist_save: 澄清答案含禁词「同上」→ 硬闸拒收', async () => {
    const tools = buildPlanningTools(deps());
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const bad = { ...baseChecklist, clarifications: [{ q: 'q', a: '同上' }] };
    await expect(t.execute({ checklist: bad })).rejects.toThrow(/同上/);
  });
  it('planning_checklist_save: 采集登记悬空（status 缺失）→ 硬闸拒收', async () => {
    const tools = buildPlanningTools(deps());
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const bad = { ...baseChecklist, prdCollection: [{ url: 'https://modao.cc/x', summary: 's' }] };
    await expect(t.execute({ checklist: bad })).rejects.toThrow(/prdCollection\[0\]\.status/);
  });
  it('planning_checklist_save: 落库 body 含需求来源/采集记录/占位策略段', async () => {
    const wiki = { write: vi.fn(async () => ({ path: 'projects/repo/checklists/s.md' })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ wiki }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    await t.execute({ checklist: { ...baseChecklist, placeholders: [{ target: '字段 x', value: 'TBD', replace: '后端就绪替换' }] } });
    const body = String((wiki.write as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] ?? '');
    expect(body).toContain('## 需求来源');
    expect(body).toContain('## PRD 采集记录');
    expect(body).toContain('## 占位策略');
  });

  const collectedOutput = JSON.stringify({
    status: 'collected',
    summary: '采到登录模块 3 页 PRD',
    markdown: '# 登录\n账号密码登录\n# 注册\n手机号注册',
    screenshots: [{ name: 'login.png', base64: 'aGVsbG8=' }],
  });

  it('planning_prd_collect: collected → 切片写 source-docs 页并返回 pages', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const spawnPrdCollect = vi.fn(async () => collectedOutput);
    const tools = buildPlanningTools(deps({ wiki, spawnPrdCollect }));
    const t = tools.find((x) => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown, exec?: unknown): Promise<unknown> };
    const res = await t.execute({ url: 'https://modao.cc/app/x' }, { agent: { id: 'm' }, signal: new AbortController().signal }) as { ok: true; status: string; pages: string[] };
    expect(res.status).toBe('collected');
    expect(res.pages.length).toBeGreaterThanOrEqual(1);
    expect(res.pages[0]).toMatch(/^projects\/repo\/source-docs\/.+\.md$/);
    const writes = (wiki.write as ReturnType<typeof vi.fn>).mock.calls;
    expect(String(writes[0]?.[1] ?? '')).toContain('https://modao.cc/app/x'); // 溯源（每片头部均带）
    expect(String(writes[writes.length - 1]?.[1] ?? '')).toContain('data:image/png;base64,aGVsbG8='); // 截图内嵌（仅末片）
  });
  it('planning_prd_collect: blocked（登录态）→ 返回分类引导，不写 KB', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const spawnPrdCollect = vi.fn(async () => JSON.stringify({ status: 'blocked', blockedReason: '登录态', summary: '页面要求登录' }));
    const tools = buildPlanningTools(deps({ wiki, spawnPrdCollect }));
    const t = tools.find((x) => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ url: 'https://ccnfn01oxywo.feishu.cn/docx/a' }) as { ok: true; status: string; blockedReason: string; guidance: string };
    expect(res.status).toBe('blocked');
    expect(res.blockedReason).toBe('登录态');
    expect(res.guidance).toContain('登录');
    expect((wiki.write as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
  });
  it('planning_prd_collect: 截图 >5MB → degraded 留痕，页仍写入', async () => {
    const big = 'A'.repeat(5 * 1024 * 1024 * 1.1); // base64 超 5MB
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const spawnPrdCollect = vi.fn(async () => JSON.stringify({ status: 'collected', summary: 's', markdown: '# A\nx', screenshots: [{ name: 'big.png', base64: big }] }));
    const tools = buildPlanningTools(deps({ wiki, spawnPrdCollect }));
    const t = tools.find((x) => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ url: 'https://modao.cc/app/y' }) as { ok: true; degraded: boolean };
    expect(res.degraded).toBe(true);
    const body = String((wiki.write as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] ?? '');
    expect(body).not.toContain(big);
    expect(body).toContain('degraded');
  });
  it('planning_prd_collect: 子代理输出非法 JSON → 抛错', async () => {
    const spawnPrdCollect = vi.fn(async () => 'not json');
    const tools = buildPlanningTools(deps({ spawnPrdCollect }));
    const t = tools.find((x) => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(t.execute({ url: 'https://modao.cc/app/z' })).rejects.toThrow(/valid JSON/);
  });
  it('planning_prd_collect: 无规划会话工作区（resolveWorkspaceDir 缺失 → undefined）→ fail-loud 拒绝，不派子代理', async () => {
    const spawnPrdCollect = vi.fn(async () => collectedOutput);
    const { resolveWorkspaceDir: _rw, ...noWs } = deps({ spawnPrdCollect });
    const tools = buildPlanningTools(noWs);
    const t = tools.find((x) => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(t.execute({ url: 'https://modao.cc/app/x' })).rejects.toThrow(/workspace-missing|规划会话/);
    expect(spawnPrdCollect).not.toHaveBeenCalled(); // 派发前拦下
  });
  it('planning_prd_collect: KB 不可达（collected 产物无处落）→ 整条降级 blocked + 引导，不产生半截页', async () => {
    const wiki = { write: vi.fn(async () => { const e = new Error('kb-unreachable'); (e as { code?: string }).code = 'kb-unreachable'; throw e; }) } as unknown as WikiVaultClient;
    const spawnPrdCollect = vi.fn(async () => collectedOutput);
    const tools = buildPlanningTools(deps({ wiki, spawnPrdCollect }));
    const t = tools.find((x) => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ url: 'https://modao.cc/app/x' }) as { ok: true; status: string; blockedReason: string; summary: string; guidance: string; pages?: string[] };
    expect(res.status).toBe('blocked');
    expect(res.blockedReason).toBe('其他');
    expect(res.guidance).toContain('知识库不可达');
    expect(res.pages).toBeUndefined(); // 不返回半截 pages
  });
  it('planning_prd_collect: 缝未注入（spawnPrdCollect 缺失）→ not wired 硬失败', async () => {
    const tools = buildPlanningTools(deps());
    const t = tools.find((x) => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(t.execute({ url: 'https://modao.cc/app/x' })).rejects.toThrow(/not wired/);
  });
});

const SWARM_NEXT = '向用户征求确认';

describe('planning_prefetch: 结果体积预算与 evidence 去重', () => {
  type Evidence = { path: string; lines?: string; excerpt?: string };
  type PrefetchRes = {
    ok: true;
    manifest: { files: Array<{ path: string }>; findings?: Array<{ question: string; conclusion: string; evidence: Evidence[] }> };
    tasks: Array<Record<string, unknown>>;
    truncated?: { excerptLimit: number; anchorsOnly: boolean; omittedExcerptChars: number; notice?: string; excerptsPerFinding?: number };
    partial?: boolean;
    failedTasks?: Array<{ scope: string; attempts: number; error: string }>;
    degraded?: string[];
    pagePath?: string;
    pagePathError?: string;
  };
  const makeManifest = (scope: string, findingCount: number, evidencePerFinding: number, excerptLen: number, pathPad = 0) => ({
    repo: { localPath: '/ws/repo', dirtyFiles: [] },
    files: [],
    findings: Array.from({ length: findingCount }, (_, i) => ({
      question: `${scope} Q${i}`,
      conclusion: `${scope} C${i}`,
      evidence: Array.from({ length: evidencePerFinding }, (_, j) => ({
        path: pathPad > 0 ? `src/${scope}/${'p'.repeat(pathPad)}-${i}-${j}.ts` : `src/${scope}/f-${i}-${j}.ts`,
        lines: `${j + 1}-${j + 5}`,
        excerpt: 'E'.repeat(excerptLen),
      })),
    })),
  });
  const runPrefetch = async (tools: ReturnType<typeof buildPlanningTools>, args: unknown): Promise<PrefetchRes> => {
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(a: unknown): Promise<PrefetchRes> };
    return t.execute(args);
  };
  const fanoutSpawn = (findingCount: number, evidencePerFinding: number, excerptLen: number, pathPad = 0) =>
    vi.fn(async (prompt: string) => {
      const scope = /scope: (.+)/.exec(prompt)?.[1]?.trim() ?? '';
      return JSON.stringify(makeManifest(scope, findingCount, evidencePerFinding, excerptLen, pathPad));
    });

  it('小结果：返回完整 tasks[].manifest，无 truncated / pagePath', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const spawnPrefetch = vi.fn(async () => JSON.stringify(makeManifest('登录', 1, 1, 20)));
    const tools = buildPlanningTools(deps({ spawnPrefetch, wiki }));
    const res = await runPrefetch(tools, { scope: '登录', repoPath: '/ws/repo' });
    expect(res.truncated).toBeUndefined();
    expect(res.pagePath).toBeUndefined();
    expect(res.tasks[0]).toHaveProperty('manifest');
    expect(wiki.write).not.toHaveBeenCalled();
  });

  it('大结果：compact 级每 finding 留一条摘录、其余退锚点，tasks 计数化，并落 KB pagePath', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ spawnPrefetch: fanoutSpawn(3, 3, 2000), wiki }));
    const res = await runPrefetch(tools, { tasks: [{ scope: '后端' }, { scope: '前端' }] });
    expect(res.truncated).toBeDefined();
    expect([300, 200, 120]).toContain(res.truncated!.excerptLimit);
    expect(res.truncated!.anchorsOnly).toBe(false);
    expect(res.truncated!.excerptsPerFinding).toBe(1);
    expect(res.truncated!.notice).toContain('wiki_read');
    expect(res.truncated!.notice).toContain('pagePath');
    expect(res.manifest.findings).toHaveLength(6);
    for (const finding of res.manifest.findings!) {
      // 每条 finding 只有第一条 evidence 带摘录，其余只留 path/lines
      expect(finding.evidence[0]).toHaveProperty('excerpt');
      expect((finding.evidence[0]!.excerpt ?? '').length).toBeLessThanOrEqual(res.truncated!.excerptLimit + 1);
      for (const anchor of finding.evidence.slice(1)) {
        expect(anchor).not.toHaveProperty('excerpt');
        expect(anchor.path).toBeTruthy();
        expect(anchor.lines).toBeTruthy();
      }
    }
    // tasks[] 降级为计数对象，不再携带完整 manifest
    expect(res.tasks[0]).not.toHaveProperty('manifest');
    expect(res.tasks[0]).toEqual({ scope: '后端', files: 0, findings: 3 });
    // 完整（未降级）结果落 source-docs 页
    const writes = (wiki.write as ReturnType<typeof vi.fn>).mock.calls;
    expect(writes).toHaveLength(1);
    expect(String(writes[0]![0])).toMatch(/source-docs\/prefetch-/);
    expect(res.pagePath).toBe(String(writes[0]![0]));
    expect(String(writes[0]![1])).toContain('# Prefetch evidence');
    expect(String(writes[0]![1])).toContain('E'.repeat(2000)); // 页内存完整 excerpt
  });

  it('anchors 级：compact 仍超预算时 evidence 只保留 path/lines（anchorsOnly=true）', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ spawnPrefetch: fanoutSpawn(14, 6, 600, 200), wiki }));
    const res = await runPrefetch(tools, { tasks: [{ scope: '后端' }, { scope: '前端' }] });
    expect(res.truncated!.anchorsOnly).toBe(true);
    expect(res.truncated!.notice).toContain('wiki_read');
    expect(res.truncated!.notice).toContain('pagePath');
    const finding = res.manifest.findings![0]!;
    expect(finding.question).toBeTruthy();
    expect(finding.conclusion).toBeTruthy();
    const ev = finding.evidence[0]!;
    expect(ev).toHaveProperty('path');
    expect(ev).not.toHaveProperty('excerpt');
  });

  it('降级时保留 partial / failedTasks（不能把有缺口的预取当完整）', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const spawnPrefetch = vi.fn(async (prompt: string) => {
      if (prompt.includes('scope: 前端')) throw new Error('child crashed');
      return JSON.stringify(makeManifest('后端', 3, 3, 2000));
    });
    const tools = buildPlanningTools(deps({ spawnPrefetch, wiki }));
    const res = await runPrefetch(tools, { tasks: [{ scope: '后端' }, { scope: '前端' }] });
    expect(res.truncated).toBeDefined();
    expect(res.partial).toBe(true);
    expect(res.failedTasks).toEqual([expect.objectContaining({ scope: '前端', attempts: 2 })]);
  });

  it('KB 写入失败（kb-unreachable）→ 不抛错，返回降级结果且无 pagePath', async () => {
    const wiki = { write: vi.fn(async () => { const e = new Error('kb-unreachable'); (e as { code?: string }).code = 'kb-unreachable'; throw e; }) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ spawnPrefetch: fanoutSpawn(3, 3, 2000), wiki }));
    const res = await runPrefetch(tools, { tasks: [{ scope: '后端' }, { scope: '前端' }] });
    expect(res.truncated).toBeDefined();
    expect(res.pagePath).toBeUndefined();
    expect(res.pagePathError).toContain('kb-unreachable');
    // 没写出页面就不能让主 agent 按 pagePath 去找全文，notice 必须改写。
    expect(res.truncated!.notice).toContain('KB write failed');
    expect(res.truncated!.notice).not.toContain('wiki_read');
  });

  it('evidence 去重：同一 finding 内 path+lines 相同只留第一条（excerpt 不同也算重复）', async () => {
    const manifest = {
      repo: { localPath: '/ws/repo', dirtyFiles: [] },
      files: [],
      findings: [{
        question: 'q', conclusion: 'c',
        evidence: [
          { path: 'src/a.ts', lines: '1-2', excerpt: 'first' },
          { path: 'src/a.ts', lines: '1-2', excerpt: 'second' },
          { path: 'src/a.ts', lines: '3-4', excerpt: 'third' },
        ],
      }],
    };
    const spawnPrefetch = vi.fn(async () => JSON.stringify(manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const res = await runPrefetch(tools, { scope: 's', repoPath: '/ws/repo' });
    expect(res.manifest.findings![0]!.evidence).toEqual([
      { path: 'src/a.ts', lines: '1-2', excerpt: 'first' },
      { path: 'src/a.ts', lines: '3-4', excerpt: 'third' },
    ]);
  });
});

describe('planning_checklist_save: 官方参数 schema 防线（runtime ToolArgsError 在 execute 前拦截）', () => {
  // 三次历史失败载荷（2026-09-21 销服一体清单案例，7 轮失败）：{type:'json'} 时代运行时不设防，
  // 类型化 schema 后由 defineTool 包装的 execute 在调用 userExecute 前精确拦截。
  // tool.parameters = defineTool 注册时经 parameterSchemaSpecToJsonSchema 编译的 raw JSON Schema，
  // 校验入口与 defineTool 内部同源：validateJsonSchemaValue(parameters, args, '')。
  const getSchema = (): Parameters<typeof validateJsonSchemaValue>[0] => {
    const tools = buildPlanningTools(deps());
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { parameters: Parameters<typeof validateJsonSchemaValue>[0] };
    return t.parameters;
  };
  const violationsOf = (args: unknown): string[] => validateJsonSchemaValue(getSchema(), args, '');
  it('历史失败1：spec 数组化 + files 误嵌 repo 内 → violations 精确点名路径与期望类型', () => {
    const bad = { checklist: {
      ...baseChecklist,
      spec: { ...baseChecklist.spec, solution: ['s'], testing: ['t'], out_of_scope: ['o'] },
      manifest: { repo: { branch: 'feat/x', localPath: '/ws/repo', files: [] } }, // files 误嵌 + 缺 dirtyFiles + 缺顶层 files
    } };
    const joined = violationsOf(bad).join('; ');
    expect(joined).toMatch(/spec\.solution/);
    expect(joined).toMatch(/must be a string/);
    expect(joined).toMatch(/manifest\.files/);
    expect(joined).toMatch(/dirtyFiles/);
  });
  it('历史失败2：整包双重编码（checklist=JSON 字符串）→ must be an object', () => {
    const joined = violationsOf({ checklist: JSON.stringify(baseChecklist) }).join('; ');
    expect(joined).toMatch(/checklist.*must be an object/);
  });
  it('历史失败3：files[].expected 用 modify/create 词表 → enum violation 逐条点名', () => {
    const bad = { checklist: { ...baseChecklist,
      manifest: { repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [{ path: 'a.js', expected: 'modify' }, { path: 'b.js', expected: 'create' }] } } };
    const v = violationsOf(bad);
    expect(v.filter((x) => x.includes('expected'))).toHaveLength(2);
    expect(v.join('; ')).toMatch(/one of/);
  });
  it('修正后载荷（exists/absent + note 语义映射）→ 0 violations（domain 非空/键名闸仍保留）', () => {
    const good = { checklist: {
      ...baseChecklist,
      manifest: { repo: { localPath: '/ws/repo', dirtyFiles: [] },
        files: [{ path: 'a.js', expected: 'exists', note: '计划修改' }, { path: 'b.js', expected: 'absent', note: '计划新建' }] },
      risks: [{ description: 'd', source: 'Q1', mitigation: 'm' }],
    } };
    expect(violationsOf(good)).toEqual([]);
  });
});

describe('澄清阶段能力探测（planning_checklist_save 冻结快照）', () => {
  const saveTool = (d: ReturnType<typeof deps>) =>
    buildPlanningTools(d).find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };

  it('落库时探测能力：快照写入清单人读段与机读段，安装/降级动作随返回体展示', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const res = await saveTool(deps({ wiki })).execute({ checklist: { ...baseChecklist, requirementName: '能力冻结' } });
    expect(res['ok']).toBe(true);
    const body = String((wiki.write as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] ?? '');
    expect(body).toContain('## 能力快照');
    const frozen = extractChecklistJson(body)!;
    expect(frozen.capabilities?.openspec.validator).toBe('local');
    expect(frozen.capabilities?.ocr.state).toBe('available');
    const capability = res['capabilities'] as { snapshot: { openspec: { state: string } }; actions: Array<{ kind: string; target?: string }> };
    expect(capability.snapshot).toEqual(frozen.capabilities);
    expect(capability.actions).toContainEqual({ kind: 'continue-local', target: 'openspec' });
    expect(capability.actions).toContainEqual(expect.objectContaining({ kind: 'install', target: 'openspec' }));
    // 安装动作只用于澄清阶段展示，不进入清单/链
    expect(JSON.stringify(frozen)).not.toContain('"actions"');
    expect(String(res['capabilityNotice'])).toContain('显式同意');
  });

  it('hard 依赖缺失 → 澄清阶段拒绝开干（可操作修法），不写 KB', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const d = deps({ wiki, probe: fakeProbe({ registeredPresets: [], requiredPresets: ['kanban-d'] }) });
    await expect(saveTool(d).execute({ checklist: baseChecklist })).rejects.toThrow(/capability-required/);
    await expect(saveTool(d).execute({ checklist: baseChecklist })).rejects.toThrow(/kanban-d/);
    expect(wiki.write).not.toHaveBeenCalled();
  });

  it('optional 缺失 → degraded 留痕（清单字段 + 缺口段落），照常落库', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const d = deps({ wiki, probe: fakeProbe({ installedSkills: [], ocr: { cliPresent: false }, mcpServers: [] }) });
    const res = await saveTool(d).execute({ checklist: { ...baseChecklist, requirementName: '降级留痕' } });
    expect(res['ok']).toBe(true);
    const body = String((wiki.write as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] ?? '');
    const frozen = extractChecklistJson(body)!;
    expect(frozen.capabilities?.skills.state).toBe('degraded');
    expect(frozen.capabilities?.ocr).toEqual({ available: false, mode: 'degraded', state: 'degraded' });
    expect(body).toContain('缺口');
  });
});

describe('planning_capability_install（仅澄清阶段、需人类显式同意）', () => {
  const installAction = { kind: 'install' as const, target: 'openspec' as const, packageName: '@fission-ai/openspec', version: '1.8.0', scope: 'project' as const };
  const installTool = (d: ReturnType<typeof deps>) =>
    buildPlanningTools(d).find((x) => x.name === 'planning_capability_install')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };

  it('未显式同意 → 拒绝且不调用安装器', async () => {
    const install = vi.fn(async () => ({ ok: true, version: '1.8.0' }));
    const d = deps({ installer: { install } as unknown as CapabilityInstaller });
    await expect(installTool(d).execute({ target: 'openspec', confirm: false })).rejects.toThrow(/consent/);
    expect(install).not.toHaveBeenCalled();
  });

  it('同意后按固定版本装到项目本地，并返回重新探测的快照', async () => {
    let installedNow = false;
    const install = vi.fn(async () => { installedNow = true; return { ok: true, version: '1.8.0' }; });
    const probe: CapabilityProbe = {
      probe: async () => capabilityInput(installedNow
        ? { openspec: { cli: { present: true, version: '1.8.0' }, layout: true } }
        : {}),
    };
    const d = deps({ installer: { install } as unknown as CapabilityInstaller, probe });
    const res = await installTool(d).execute({ target: 'openspec', confirm: true });
    expect(res['ok']).toBe(true);
    expect(install).toHaveBeenCalledWith(installAction, '/ws/repo');
    const capability = res['capabilities'] as { snapshot: { openspec: { validator: string } } };
    expect(capability.snapshot.openspec.validator).toBe('cli');
    expect(String(res['nextStep'])).toContain('planning_checklist_save');
  });

  it('当前无安装动作（已可用/无 Node）→ 返回 no-install-action，不调用安装器', async () => {
    const install = vi.fn(async () => ({ ok: true }));
    const d = deps({ installer: { install } as unknown as CapabilityInstaller, probe: fakeProbe({ hasNodeToolchain: false }) });
    const res = await installTool(d).execute({ target: 'openspec', confirm: true });
    expect(res['ok']).toBe(false);
    expect(res['reason']).toBe('no-install-action');
    expect(install).not.toHaveBeenCalled();
  });
});
