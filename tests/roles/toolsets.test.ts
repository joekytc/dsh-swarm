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
import { installRoleTools, buildPrefetchGuard, isPrefetchChild, restrictPrefetchTools, registerPrefetchChild, registerPrefetchParent, unregisterPrefetchChild, unregisterPrefetchParent, buildReadOnlyWriteGuard, buildDTWriteGuard, buildPlanWriteGuard, isReviewNamespacePath, buildSubagentTreeGuard, registerDtTaskChain, unregisterDtTaskChain, buildKbWriteGuard, applyRoleToolRestriction, PREFETCH_ALLOWED_TOOLS } from '../../src/roles/toolsets.js';
import { AUDIT_TOOLCHAIN_RE, BASH_WRITE_RE } from '../../src/domain/write-markers.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { AgentRunner } from '../../src/dispatcher/agent-runner.js';
import { buildContext } from '../../src/dispatcher/task-context.js';
import { legacyDInstructions } from '../../src/dispatcher/legacy-role-instructions.js';
import type { WikiVaultClient } from '../../src/wiki/wiki-vault-client.js';

async function registeredFor(role: 'v' | 'p' | 'w' | 'd' | 'pt' | 'dt') {
  const names: string[] = [];
  const ctx = { tools: { register: vi.fn((def: { name?: string }) => { names.push(def.name ?? ''); }) } };
  await installRoleTools(ctx as never, role, { kanban: {} as never, wiki: {} as never });
  return names;
}

describe('role tool surfaces (design §3 工具面隔离)', () => {
  it('V: orchestration + complete/block/heartbeat + spec view; no write tools', async () => {
    const names = await registeredFor('v');
    expect(names).toEqual(expect.arrayContaining([
      'kanban_create', 'kanban_complete', 'kanban_block', 'kanban_heartbeat',
      'kanban_comment', 'kanban_show', 'kanban_list', 'spec_card_view',
    ]));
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
      'kanban_complete', 'kanban_block', 'kanban_heartbeat', 'spec_card_view',
      'wiki_search', 'wiki_read', 'wiki_write', 'prefetch_file', 'prefetch_external', 'prefetch_kb',
    ]));
    expect(names).not.toContain('kanban_create');
  });
  it('D: read-only KB (search+read) + spec view; no wiki_write/create', async () => {
    const names = await registeredFor('d');
    expect(names).toEqual(expect.arrayContaining([
      'wiki_search', 'wiki_read', 'spec_card_view', 'kanban_complete', 'kanban_block', 'kanban_heartbeat',
    ]));
    expect(names).not.toContain('wiki_write');
    expect(names).not.toContain('kanban_create');
  });
  it('role-registered tools cap identical calls at 3 and per-tool calls at 10, isolated by session and tool name', async () => {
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
    const session = { header: { id: 'role-call-cap-session', agentPreset: 'kanban-d' } };
    const exec = { agent: { session } };

    for (let index = 0; index < 3; index += 1) {
      await expect(search.execute({ q: 'same-query' }, exec)).resolves.toEqual([]);
    }
    await expect(search.execute({ q: 'same-query' }, exec)).rejects.toThrow(/同一工具与同一组参数最多调用 3 次/);
    expect(searched).toEqual(['same-query', 'same-query', 'same-query']);

    for (let index = 0; index < 7; index += 1) {
      await expect(search.execute({ q: `query-${index}` }, { agent: { session: { header: { id: 'role-call-cap-session', agentPreset: 'kanban-d' } } } })).resolves.toEqual([]);
    }
    await expect(search.execute({ q: 'query-over-limit' }, exec)).rejects.toThrow(/每个工具在单个会话最多调用 10 次/);
    expect(searched).toHaveLength(10);

    await expect(readTool.execute({ pagePath: 'projects/example/page.md' }, exec)).resolves.toEqual({ path: 'projects/example/page.md' });
    expect(read).toEqual(['projects/example/page.md']);
    await expect(search.execute({ q: 'same-query' }, { agent: { session: { header: { id: 'other-role-session', agentPreset: 'kanban-d' } } } })).resolves.toEqual([]);
    expect(searched).toHaveLength(11);
  });
  it('reaching a call cap blocks the bound running task with the real tool failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tool-call-cap-block-'));
    try {
      const kanban = new KanbanService(new FileEventStore(dir));
      const chain = await kanban.createChain({ title: 'call cap', ownerSessionId: 'session-owner' }, 'human');
      const card = await kanban.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await kanban.approveSpecCard(card.id, 'human');
      const task = await kanban.createTask({ chainId: chain.id, title: 'D task', assignee: 'd', mode: 'execute' }, 'v');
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

      for (let attempt = 0; attempt < 3; attempt += 1) {
        await expect(search.execute({ q: 42 }, exec)).rejects.toThrow(/invalid arguments: "q" must be a string/);
        expect((await kanban.snapshot()).tasks.get(task.id)?.status).toBe('running');
      }
      await expect(search.execute({ q: 42 }, exec)).rejects.toThrow(/同一工具与同一组参数最多调用 3 次.*invalid arguments: "q" must be a string/);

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

      const variedTask = await kanban.createTask({ chainId: chain.id, title: 'D varied-argument task', assignee: 'd', mode: 'execute' }, 'v');
      await kanban.claimTask(variedTask.id, 'system');
      const variedRegistry = new Map<string, { execute(args: unknown, exec?: unknown): Promise<unknown> }>();
      const variedCtx = { tools: { register: vi.fn((def: { name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }) => { variedRegistry.set(def.name ?? '', def); }) } };
      await installRoleTools(variedCtx as never, 'd', { kanban, wiki: wiki as never, taskId: variedTask.id });
      const variedSearch = variedRegistry.get('wiki_search')!;
      const variedExec = { agent: { session: { header: { id: 'session-d-varied', agentPreset: 'kanban-d' } } } };
      for (let index = 0; index < 10; index += 1) {
        await expect(variedSearch.execute({ q: `query-${index}` }, variedExec)).rejects.toThrow('permission denied: wiki-read');
      }
      expect((await kanban.snapshot()).tasks.get(variedTask.id)?.status).toBe('running');
      await expect(variedSearch.execute({ q: 'query-10' }, variedExec)).rejects.toThrow(/每个工具在单个会话最多调用 10 次.*permission denied: wiki-read/);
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
      'spec_card_view', 'wiki_read', 'wiki_search', 'kanban_complete', 'kanban_block', 'kanban_heartbeat',
    ]));
    expect(names).not.toContain('kanban_create');
    expect(names).not.toContain('wiki_write');
  });
  it('PT: task tools + spec view; no create/wiki/exec', async () => {
    const names = await registeredFor('pt');
    expect(names).toEqual(expect.arrayContaining([
      'spec_card_view', 'kanban_complete', 'kanban_block', 'kanban_heartbeat', 'kanban_comment', 'kanban_show', 'kanban_list',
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
      'kanban_complete', 'kanban_block', 'kanban_heartbeat', 'kanban_comment', 'kanban_show', 'kanban_list',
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
      'git worktree list', 'git tag -l', 'git config --get user.name',
    ]) expect(guard({ name: 'bash', arguments: { command } } as never), command).toBeUndefined();
    for (const command of [
      'git branch feature', 'git branch -D feature', 'git tag v1', 'git tag -d v1',
      'git remote add origin url', 'git remote set-url origin url', 'git stash pop',
      'git worktree add ../wt', 'git config user.name Alice', 'git checkout main',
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
  // P 禁用的基座能力（对应设计 §4 裁剪列）；角色会话一律不注入技能目录（P0-2），
  // 故 W 与 P 同款禁 skill-filesystem/tool-skill；W 自 2026-09-09 起开放 tool-web
  // （web_search/web_fetch 联网收集外部事实供 prefetch_external 落盘）。
  const P_BANNED = [
    'tool-presentation', // run_code
    'tool-jobs',
    'skill-filesystem',
    'tool-skill',
    'tool-goal',
    'planning',
    'compaction',
    'delegation', // subagent/fork/workflow/ralph
    'tool-ask-user',
    'tool-todo',
    'tool-web',
  ];
  const W_BANNED = P_BANNED.filter((id) => id !== 'tool-web');
  it('kanban-p: keeps persona/instructions/bash/fs/fs-search; no run_code/jobs/skill/goal/plan/compaction/delegation/web/todo/ask-user', () => {
    const list = rowIds(loadComposition('kanban-p'));
    expect(list).toEqual(expect.arrayContaining(['persona', 'agent-instructions', 'tool-bash', 'tool-fs', 'tool-fs-search']));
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
  it('kanban-d: keeps full dev set + delegation(spawn/fork/control/list-agents); no skill/goal/workflow/ralph/plan-mode/web', () => {
    const list = rowIds(loadComposition('kanban-d'));
    expect(list).toEqual(expect.arrayContaining([
      'persona', 'agent-instructions', 'tool-bash', 'tool-fs', 'tool-fs-search',
      'tool-jobs', 'tool-todo', 'tool-ask-user', 'tool-presentation',
      // D delegation inherits permissions and attributes artifacts to its feature branch.
      'tool-subagent', 'tool-subagent-fork', 'tool-subagent-control', 'tool-subagent-list-agents',
    ]));
    for (const banned of ['tool-goal', 'planning', 'tool-web', 'tool-workflow', 'tool-ralph', 'skill-filesystem', 'tool-skill']) {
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
  it('D package-based delegation is supplied by the runtime body while the preset keeps depth at 1', () => {
    const rows = loadComposition('kanban-d');
    const maxDepth = (id: string): unknown => (rows.find((r) => r.id === id) as { config?: { maxDepth?: number } } | undefined)?.config?.maxDepth;
    const body = legacyDInstructions(null);
    expect(body).toContain('包数 ≥2');
    expect(body).toContain('委派深度上限 1 层');
    expect(body).not.toContain('本链任务项 ≥3');
    expect(maxDepth('tool-subagent')).toBe(1);
    expect(maxDepth('tool-subagent-fork')).toBe(1);
  });
  it('agent-runner mounts kanban-<role> trimmed preset (not full code) for p/w/d', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runner-preset-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's', workspaceDir: '/ws/main' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: '', out_of_scope: '' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      const t = await svc.createTask({ chainId: chain.id, title: 'p1', assignee: 'p', mode: 'openspec' }, 'v');
      const mounts: string[] = [];
      const fakePresets = { mount: async (_ctx: unknown, id?: string) => { mounts.push(id ?? ''); } };
      let capturedSetup: unknown = null;
      const agents = {
        create: async (o: { setup?: unknown }) => {
          capturedSetup = o.setup;
          return { agent: { followup: vi.fn(), whenIdle: vi.fn(async () => {}), session: { events: [{ type: 'tool-call', name: 'kanban_complete' }] } } };
        },
      };
      const ctx = { get: (n: string) => (n === 'agents' ? agents : n === 'agentPresets' ? fakePresets : undefined) };
      const runner = new AgentRunner(ctx as never, svc, { getEffective: () => ({}) } as never, {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      const setup = capturedSetup as (agentCtx: unknown) => Promise<void>;
      const agentCtx = {
        get: (n: string) => (n === 'agentPresets' ? fakePresets : n === 'tools' ? agentCtx.tools : undefined),
        tools: { register: () => () => {}, guard: () => () => {} },
        agent: { session: { append: vi.fn() } },
        on: () => () => {}, // setup 注册 agent/request waterfall（强制思考等级）需要 on
      };
      await setup(agentCtx);
      expect(mounts).toEqual(['kanban-p']);
      expect(mounts).not.toContain('code');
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
        }]]),
        chains: new Map([['ch_local', { id: 'ch_local', executionContractVersion: 2 }]]),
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
import { buildSwarmSessionGuard } from '../../src/roles/toolsets.js';

describe('buildSwarmSessionGuard (蜂群硬闸)', () => {
  const swarm = (name: string, args: Record<string, unknown>) => ({ name, arguments: args, agent: { session: { header: { agentPreset: 'swarm', cwd: '/ws/repo' } } } });
  const other = (name: string, args: Record<string, unknown>) => ({ name, arguments: args, agent: { session: { header: { agentPreset: 'kanban-d', cwd: '/ws/repo' } } } });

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

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(search.execute({ q: 'same-review-query' }, exec)).resolves.toEqual([]);
    }
    await expect(search.execute({ q: 'same-review-query' }, exec)).rejects.toThrow(/同一工具与同一组参数最多调用 3 次/);
    expect(searched).toEqual(['same-review-query', 'same-review-query', 'same-review-query']);
    dispose();
    expect(definitions.size).toBe(0);
  });

  it('裸 Context（无 tools 服务）fail closed', () => {
    const ctx = { get: () => undefined };
    const configProvider = { mode: 'remote', getEffective: () => ({}) };
    expect(() => registerStandaloneReviewerTools(ctx as never, configProvider as never)).toThrow(/tool registry unavailable/);
  });
});

describe('checklist runtime contract guards', () => {
  it.each([
    ['p', 'openspec', ['checklist_contract', '<!-- dsh-task:']],
    ['d', 'execute', ['逐项验证后', '禁止完成前一次性全勾选', '<!-- dsh-task:']],
    ['dt', 'review-impl', ['只读核对 tasks.md', '不代勾']],
    ['w', 'kb', ['tasks.md 为唯一进度源', '不复制任务表、不代勾']],
  ] as const)('%s receives checklist duties from the versioned runtime body', async (role, mode, expected) => {
    const dir = mkdtempSync(join(tmpdir(), `checklist-runtime-${role}-`));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: role, ownerSessionId: 's', workspaceDir: '/repo', checklistContractVersion: 1 }, 'human');
      const task = await service.createTask({ chainId: chain.id, title: role, assignee: role, mode }, 'v');
      const context = buildContext({ mode: 'remote', getEffective: () => ({}) } as never, task, await service.snapshot(), false);
      expect(context).toContain('executionContractMode=legacy');
      for (const value of expected) expect(context).toContain(value);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});


describe('PRD collection global execution guard', () => {
  it('does not grant a parent scope to an unregistered sibling', async () => {
    const module = await import('../../src/roles/toolsets.js');
    const binding = { sourceUrl: 'https://docs.example/prd', taskLabel: 'prd-bound', skills: ['huashu-chrome'] };
    const token = module.registerPrdCollectParent('prd-parent-bound', ['skill'], binding);
    const sibling = { session: { header: { id: 'unregistered-sibling', parentSession: 'prd-parent-bound', origin: 'subagent' } } };
    const child = { session: { header: { id: 'registered-child', parentSession: 'prd-parent-bound', origin: 'subagent' } } };
    module.registerPrdCollectChild('registered-child', ['skill'], binding);
    try {
      const guard = module.buildPrdCollectGuard();
      expect(module.isPrdCollectChild(sibling)).toBe(true);
      expect(guard({ name: 'skill', arguments: { name: 'huashu-chrome' }, agent: sibling })).toContain('prd-collect');
      expect(guard({ name: 'skill', arguments: { name: 'huashu-chrome' }, agent: child })).toBeUndefined();
    } finally {
      module.unregisterPrdCollectChild('registered-child');
      module.unregisterPrdCollectParent('prd-parent-bound', token);
    }
  });
  it('requires exact task args and an owned browser tab; name prefixes grant nothing', async () => {
    const module = await import('../../src/roles/toolsets.js') as unknown as Record<string, any>;
    const binding = { sourceUrl: 'https://docs.example/prd', taskLabel: 'prd-collect-test', skills: ['huashu-chrome'] };
    const register = module.registerPrdCollectChild as (id: string, mcpTools?: string[], task?: object) => void;
    const unregister = module.unregisterPrdCollectChild as (id: string) => void;
    const registerParent = module.registerPrdCollectParent as (id: string, mcpTools?: string[], task?: object) => symbol;
    const unregisterParent = module.unregisterPrdCollectParent as (id: string, token?: symbol) => void;
    const isChild = module.isPrdCollectChild as (agent: unknown) => boolean;
    const guard = module.buildPrdCollectGuard as () => (execution: { name?: string; arguments?: unknown; agent?: unknown }) => string | undefined;
    const child = { session: { header: { id: 'prd-child', parentSession: 'prd-parent', origin: 'subagent' } } };
    register('prd-child', ['web_fetch', 'skill', 'mcp__huashu-chrome__read_text', 'mcp__gitlab__search_repositories'], binding);
    try {
      const check = guard();
      expect(isChild(child)).toBe(true);
      const directFetch = check({ name: 'web_fetch', arguments: { url: binding.sourceUrl, method: 'GET' }, agent: child });
      expect(directFetch).toBeTruthy();
      expect(directFetch).toContain('prd-collect');
      expect(check({ name: 'web_fetch', arguments: { url: binding.sourceUrl, method: 'GET', headers: {} }, agent: child })).toContain('prd-collect');
      expect(check({ name: 'web_fetch', arguments: { url: 'https://elsewhere.example/', method: 'GET' }, agent: child })).toContain('prd-collect');
      expect(check({ name: 'skill', arguments: { name: 'huashu-chrome' }, agent: child })).toBeUndefined();
      expect(check({ name: 'skill', arguments: { name: 'other-skill' }, agent: child })).toContain('prd-collect');
      expect(check({ name: 'mcp__huashu-chrome__read_text', arguments: { tabId: 712 }, agent: child })).toContain('confirmed background tab');
      expect(check({ name: 'mcp__other__search_only', arguments: { query: '*' }, agent: child })).toContain('prd-collect');
      expect(check({ name: 'mcp__gitlab__search_repositories', arguments: { query: 'x' }, agent: child })).toContain('prd-collect');
      expect(check({ name: 'mcp__gitlab__update_issue', arguments: {}, agent: child })).toContain('prd-collect');
      expect(check({ name: 'bash', arguments: {}, agent: child })).toContain('prd-collect');
      expect(check({ name: 'web_fetch', arguments: {}, agent: { session: { header: { id: 'other', origin: 'subagent' } } } })).toBeUndefined();
    } finally { unregister('prd-child'); }

    const pendingChild = { session: { header: { id: 'pending', parentSession: 'prd-parent', origin: 'subagent' } } };
    const parentToken = registerParent('prd-parent', ['web_fetch'], binding);
    try {
      expect(guard()({ name: 'web_fetch', arguments: { url: binding.sourceUrl, method: 'GET' }, agent: pendingChild })).toContain('prd-collect');
      expect(guard()({ name: 'web_fetch', arguments: { url: binding.sourceUrl, method: 'POST' }, agent: pendingChild })).toContain('prd-collect');
    } finally { unregisterParent('prd-parent', parentToken); }
    expect(isChild(pendingChild)).toBe(false);
  });
});

describe('PRD collection argument guard', () => {
  const sourceUrl = 'https://docs.example/spec?id=1';
  const taskLabel = 'prd-collect-test-1';

  function createRuntime(
    resultForTab: (args: Record<string, unknown>) => unknown = () => ({ tabId: 712, url: sourceUrl }),
    navigateResult: unknown = { tabId: 712, url: sourceUrl },
  ) {
    const root = new Context();
    root.provide('systemPrompt', { tools: () => () => {} } as never);
    new ToolRuntime(root);
    const tabsExecute = vi.fn(async (args: Record<string, unknown>) => resultForTab(args));
    const navigateExecute = vi.fn(async () => navigateResult);
    const readExecute = vi.fn(async () => 'collected page text');
    const queryExecute = vi.fn(async () => 'queried page');
    const snapshotExecute = vi.fn(async () => 'snapshot');
    const scrollExecute = vi.fn(async () => 'scrolled');
    const waitExecute = vi.fn(async () => 'waited');
    const screenshotExecute = vi.fn(async () => 'image');
    const unknownExecute = vi.fn(async () => 'should never run');
    const stringOutput = { schema: { type: 'string' }, render: () => [] };
    const ownedTabOutput = {
      schema: { type: 'object', additionalProperties: false, properties: { tabId: { type: 'integer' }, url: { type: 'string' } }, required: ['tabId', 'url'] },
      render: () => [],
    };
    const disposeTools = [
      root.tools.register({
        name: 'mcp__huashu-chrome__tabs', description: 'Open a background tab',
        parameters: {
          type: 'object', additionalProperties: false,
          properties: {
            action: { type: 'string', enum: ['list', 'new', 'select', 'close'] },
            url: { type: 'string' }, label: { type: 'string' }, tabId: { type: 'integer' }, focus: { type: 'boolean' },
          }, required: ['action'],
        },
        output: ownedTabOutput,
        execute: tabsExecute,
      } as never),
      root.tools.register({
        name: 'mcp__huashu-chrome__navigate', description: 'Navigate the owned tab',
        parameters: { type: 'object', additionalProperties: false, properties: { tabId: { type: 'integer' }, url: { type: 'string' } }, required: ['tabId', 'url'] },
        output: ownedTabOutput, execute: navigateExecute,
      } as never),
      root.tools.register({
        name: 'mcp__huashu-chrome__read_text', description: 'Read visible page text',
        parameters: { type: 'object', additionalProperties: false, properties: { tabId: { type: 'integer' } }, required: ['tabId'] },
        output: stringOutput, execute: readExecute,
      } as never),
      root.tools.register({
        name: 'mcp__huashu-chrome__query', description: 'Query the owned page',
        parameters: { type: 'object', additionalProperties: false, properties: { tabId: { type: 'integer' }, selector: { type: 'string' }, contains: { type: 'string' }, extract: { type: 'object' }, html: { anyOf: [{ type: 'boolean' }, { type: 'number' }] }, limit: { type: 'integer' } }, required: ['tabId'] },
        output: stringOutput, execute: queryExecute,
      } as never),
      root.tools.register({
        name: 'mcp__huashu-chrome__snapshot', description: 'Snapshot the owned page',
        parameters: { type: 'object', additionalProperties: false, properties: { tabId: { type: 'integer' } }, required: ['tabId'] },
        output: stringOutput, execute: snapshotExecute,
      } as never),
      root.tools.register({
        name: 'mcp__huashu-chrome__scroll', description: 'Scroll the owned page',
        parameters: { type: 'object', additionalProperties: false, properties: { tabId: { type: 'integer' }, to: { type: 'string', enum: ['top', 'bottom'] }, times: { type: 'integer' }, wait: { type: 'number' } }, required: ['tabId'] },
        output: stringOutput, execute: scrollExecute,
      } as never),
      root.tools.register({
        name: 'mcp__huashu-chrome__wait', description: 'Wait on the owned page',
        parameters: { type: 'object', additionalProperties: false, properties: { tabId: { type: 'integer' }, for: { type: 'string', enum: ['selector', 'text', 'idle'] }, value: { type: 'string' }, timeout: { type: 'integer' } }, required: ['tabId'] },
        output: stringOutput, execute: waitExecute,
      } as never),
      root.tools.register({
        name: 'mcp__huashu-chrome__screenshot', description: 'Capture the current tab',
        parameters: { type: 'object', additionalProperties: false, properties: { tabId: { type: 'integer' }, focus: { type: 'boolean' }, savePath: { type: 'string' } }, required: ['tabId'] },
        output: stringOutput, execute: screenshotExecute,
      } as never),
      root.tools.register({
        name: 'mcp__other__search_only', description: 'Unknown prefixed search tool',
        parameters: { type: 'object', additionalProperties: false, properties: { query: { type: 'string' } }, required: ['query'] },
        output: stringOutput, execute: unknownExecute,
      } as never),
    ];
    return { root, tabsExecute, navigateExecute, readExecute, queryExecute, snapshotExecute, scrollExecute, waitExecute, screenshotExecute, unknownExecute, disposeTools };
  }

  function childAgent(id: string): { session: { header: { id: string; parentSession: string; origin: string } }; ctx?: unknown } {
    return { session: { header: { id, parentSession: 'prd-bound-parent', origin: 'subagent' } } };
  }

  it('opens only the exact task URL and denies page operations without atomic URL binding in the real ToolRuntime pipeline', async () => {
    const module = await import('../../src/roles/toolsets.js') as unknown as Record<string, any>;
    const register = module.registerPrdCollectChild as (id: string, mcpTools?: string[], task?: object) => void;
    const unregister = module.unregisterPrdCollectChild as (id: string) => void;
    const rootTools = createRuntime();
    const child = childAgent('prd-bound-child');
    const scope = createScope(rootTools.root, child);
    child.ctx = scope.ctx;
    const disposeGuard = rootTools.root.tools.guard(module.buildPrdCollectGuard() as never);
    module.registerPrdCollectToolScope(rootTools.root);
    register('prd-bound-child', [
      'mcp__huashu-chrome__tabs', 'mcp__huashu-chrome__navigate', 'mcp__huashu-chrome__read_text',
      'mcp__huashu-chrome__query', 'mcp__huashu-chrome__snapshot', 'mcp__huashu-chrome__scroll',
      'mcp__huashu-chrome__wait', 'mcp__huashu-chrome__screenshot', 'mcp__other__search_only',
    ], { sourceUrl, taskLabel, skills: [] });
    try {
      const invoke = (name: string, args: unknown, callId: string) => rootTools.root.tools.execute({
        name, arguments: args, agent: child, callId, signal: new AbortController().signal,
      } as never);
      const wrongUrl = await invoke('mcp__huashu-chrome__tabs', { action: 'new', url: 'https://evil.example/', label: taskLabel }, 'prd-wrong-url');
      const wrongLabel = await invoke('mcp__huashu-chrome__tabs', { action: 'new', url: sourceUrl, label: 'other-task' }, 'prd-wrong-label');
      const focusRequest = await invoke('mcp__huashu-chrome__tabs', { action: 'new', url: sourceUrl, label: taskLabel, focus: false }, 'prd-focus');
      expect(wrongUrl.isError).toBe(true);
      expect(wrongLabel.isError).toBe(true);
      expect(focusRequest.isError).toBe(true);
      expect(rootTools.tabsExecute).not.toHaveBeenCalled();

      const opened = await invoke('mcp__huashu-chrome__tabs', { action: 'new', url: sourceUrl, label: taskLabel }, 'prd-open-owned-tab');
      expect(opened.isError).toBe(false);
      expect((await invoke('mcp__huashu-chrome__tabs', { action: 'new', url: sourceUrl, label: taskLabel }, 'prd-open-second-tab')).isError).toBe(true);
      const read = await invoke('mcp__huashu-chrome__read_text', { tabId: 712 }, 'prd-read-owned-tab');
      expect(read.isError).toBe(true);
      expect(JSON.stringify(read)).toContain('atomic exact-URL-bound read');
      expect(rootTools.tabsExecute).toHaveBeenCalledOnce();
      expect(rootTools.readExecute).not.toHaveBeenCalled();

      const allowedReads: Array<[string, unknown]> = [
        ['mcp__huashu-chrome__navigate', { tabId: 712, url: sourceUrl }],
        ['mcp__huashu-chrome__query', { tabId: 712, selector: 'main', limit: 10 }],
        ['mcp__huashu-chrome__snapshot', { tabId: 712 }],
        ['mcp__huashu-chrome__scroll', { tabId: 712, to: 'bottom', times: 2, wait: 700 }],
        ['mcp__huashu-chrome__wait', { tabId: 712, for: 'idle', timeout: 1000 }],
        ['mcp__huashu-chrome__screenshot', { tabId: 712 }],
      ];
      for (const [name, args] of allowedReads) expect((await invoke(name, args, `prd-safe-${name}`)).isError, name).toBe(true);
      expect((await invoke('mcp__huashu-chrome__navigate', { tabId: 712, url: 'https://evil.example/' }, 'prd-navigate-other-url')).isError).toBe(true);
      expect((await invoke('mcp__huashu-chrome__navigate', { tabId: 713, url: sourceUrl }, 'prd-navigate-other-tab')).isError).toBe(true);
      expect(rootTools.navigateExecute).not.toHaveBeenCalled();
      expect(rootTools.queryExecute).not.toHaveBeenCalled();
      expect(rootTools.snapshotExecute).not.toHaveBeenCalled();
      expect(rootTools.scrollExecute).not.toHaveBeenCalled();
      expect(rootTools.waitExecute).not.toHaveBeenCalled();
      expect(rootTools.screenshotExecute).not.toHaveBeenCalled();
      expect((await invoke('mcp__huashu-chrome__screenshot', { tabId: 712, focus: true }, 'prd-screenshot-focus')).isError).toBe(true);
      expect((await invoke('mcp__huashu-chrome__screenshot', { tabId: 712, savePath: '/tmp/capture.png' }, 'prd-screenshot-save-path')).isError).toBe(true);
      expect((await invoke('mcp__other__search_only', { query: 'anything' }, 'prd-unknown-prefix')).isError).toBe(true);
      expect(rootTools.screenshotExecute).not.toHaveBeenCalled();
      expect(rootTools.unknownExecute).not.toHaveBeenCalled();

      const unownedRead = await invoke('mcp__huashu-chrome__read_text', { tabId: 713 }, 'prd-read-unowned-tab');
      expect(unownedRead.isError).toBe(true);
      expect(rootTools.readExecute).not.toHaveBeenCalled();
    } finally {
      unregister('prd-bound-child');
      disposeGuard();
      for (const dispose of rootTools.disposeTools) dispose();
      await scope.dispose();
    }
  });

  it('denies page reads after an owned tab navigates itself away from the task URL', async () => {
    const module = await import('../../src/roles/toolsets.js');
    const runtime = createRuntime();
    let pageUrl = sourceUrl;
    runtime.readExecute.mockImplementation(async () => `content from ${pageUrl}`);
    const child = childAgent('prd-self-redirect-child');
    const scope = createScope(runtime.root, child);
    child.ctx = scope.ctx;
    const disposeGuard = runtime.root.tools.guard(module.buildPrdCollectGuard() as never);
    const disposeScope = module.registerPrdCollectToolScope(runtime.root);
    module.registerPrdCollectChild('prd-self-redirect-child', ['mcp__huashu-chrome__tabs', 'mcp__huashu-chrome__read_text'], { sourceUrl, taskLabel });
    try {
      const invoke = (name: string, args: unknown, callId: string) => runtime.root.tools.execute({ name, arguments: args, agent: child, callId, signal: new AbortController().signal } as never);
      expect((await invoke('mcp__huashu-chrome__tabs', { action: 'new', url: sourceUrl, label: taskLabel }, 'open')).isError).toBe(false);
      pageUrl = 'https://elsewhere.example/private';
      const result = await invoke('mcp__huashu-chrome__read_text', { tabId: 712 }, 'read-after-self-redirect');
      expect(result.isError).toBe(true);
      expect(runtime.readExecute).not.toHaveBeenCalled();
    } finally {
      module.unregisterPrdCollectChild('prd-self-redirect-child');
      disposeScope();
      disposeGuard();
      for (const dispose of runtime.disposeTools) dispose();
      await scope.dispose();
    }
  });

  it('denies navigation that could redirect and subsequent reads before execution', async () => {
    const module = await import('../../src/roles/toolsets.js') as unknown as Record<string, any>;
    const runtime = createRuntime(
      () => ({ tabId: 712, url: sourceUrl }),
      { tabId: 712, url: 'https://redirected.example/login' },
    );
    const child = childAgent('prd-redirect-child');
    const scope = createScope(runtime.root, child);
    child.ctx = scope.ctx;
    const disposeGuard = runtime.root.tools.guard(module.buildPrdCollectGuard() as never);
    const disposeScope = module.registerPrdCollectToolScope(runtime.root);
    module.registerPrdCollectChild('prd-redirect-child', ['mcp__huashu-chrome__tabs', 'mcp__huashu-chrome__navigate', 'mcp__huashu-chrome__read_text'], { sourceUrl, taskLabel, skills: [] });
    try {
      const invoke = (name: string, args: unknown, callId: string) => runtime.root.tools.execute({
        name, arguments: args, agent: child, callId, signal: new AbortController().signal,
      } as never);
      expect((await invoke('mcp__huashu-chrome__tabs', { action: 'new', url: sourceUrl, label: taskLabel }, 'prd-redirect-open')).isError).toBe(false);
      const redirect = await invoke('mcp__huashu-chrome__navigate', { tabId: 712, url: sourceUrl }, 'prd-redirect-nav');
      expect(redirect.isError).toBe(true);
      expect((await invoke('mcp__huashu-chrome__read_text', { tabId: 712 }, 'prd-redirect-read')).isError).toBe(true);
      expect(runtime.readExecute).not.toHaveBeenCalled();
    } finally {
      module.unregisterPrdCollectChild('prd-redirect-child');
      disposeScope();
      disposeGuard();
      for (const dispose of runtime.disposeTools) dispose();
      await scope.dispose();
    }
  });

  it('denies failed or malformed tab-open results and keeps ownership isolated between collection tasks', async () => {
    const module = await import('../../src/roles/toolsets.js') as unknown as Record<string, any>;
    const register = module.registerPrdCollectChild as (id: string, mcpTools?: string[], task?: object) => void;
    const unregister = module.unregisterPrdCollectChild as (id: string) => void;
    const runtime = createRuntime((args) => ({ tabId: args.label === 'task-a' ? 801 : 802, url: args.label === 'task-a' ? sourceUrl : 'https://docs.example/other' }));
    const childA = childAgent('prd-task-a');
    const childB = childAgent('prd-task-b');
    const scopeA = createScope(runtime.root, childA);
    const scopeB = createScope(runtime.root, childB);
    childA.ctx = scopeA.ctx;
    childB.ctx = scopeB.ctx;
    const disposeGuard = runtime.root.tools.guard(module.buildPrdCollectGuard() as never);
    module.registerPrdCollectToolScope(runtime.root);
    register('prd-task-a', ['mcp__huashu-chrome__tabs', 'mcp__huashu-chrome__read_text'], { sourceUrl, taskLabel: 'task-a', skills: [] });
    register('prd-task-b', ['mcp__huashu-chrome__tabs', 'mcp__huashu-chrome__read_text'], { sourceUrl: 'https://docs.example/other', taskLabel: 'task-b', skills: [] });
    try {
      const invoke = (agent: unknown, name: string, args: unknown, callId: string) => runtime.root.tools.execute({ name, arguments: args, agent, callId, signal: new AbortController().signal } as never);
      const openedA = await invoke(childA, 'mcp__huashu-chrome__tabs', { action: 'new', url: sourceUrl, label: 'task-a' }, 'prd-open-a');
      const openedB = await invoke(childB, 'mcp__huashu-chrome__tabs', { action: 'new', url: 'https://docs.example/other', label: 'task-b' }, 'prd-open-b');
      expect(openedA.isError).toBe(false);
      expect(openedB.isError).toBe(false);
      expect((await invoke(childA, 'mcp__huashu-chrome__read_text', { tabId: 802 }, 'prd-cross-read')).isError).toBe(true);
      expect((await invoke(childB, 'mcp__huashu-chrome__read_text', { tabId: 801 }, 'prd-cross-read')).isError).toBe(true);
      expect((await invoke(childA, 'mcp__huashu-chrome__read_text', { tabId: 801 }, 'prd-own-read')).isError).toBe(true);

      unregister('prd-task-a');
      unregister('prd-task-b');
      const missingRuntime = createRuntime(() => ({ tabId: 803 }));
      const childMissing = childAgent('prd-missing-url');
      const missingScope = createScope(missingRuntime.root, childMissing);
      childMissing.ctx = missingScope.ctx;
      const disposeMissingGuard = missingRuntime.root.tools.guard(module.buildPrdCollectGuard() as never);
      module.registerPrdCollectToolScope(missingRuntime.root);
      register('prd-missing-url', ['mcp__huashu-chrome__tabs', 'mcp__huashu-chrome__read_text'], { sourceUrl, taskLabel: 'missing-url', skills: [] });
      try {
        const missingOpen = await missingRuntime.root.tools.execute({ name: 'mcp__huashu-chrome__tabs', arguments: { action: 'new', url: sourceUrl, label: 'missing-url' }, agent: childMissing, callId: 'prd-missing-result-url', signal: new AbortController().signal } as never);
        expect(missingOpen.isError).toBe(true);
        const afterMissing = await missingRuntime.root.tools.execute({ name: 'mcp__huashu-chrome__read_text', arguments: { tabId: 803 }, agent: childMissing, callId: 'prd-read-missing-owner', signal: new AbortController().signal } as never);
        expect(afterMissing.isError).toBe(true);
      } finally {
        unregister('prd-missing-url');
        disposeMissingGuard();
        for (const dispose of missingRuntime.disposeTools) dispose();
        await missingScope.dispose();
      }
    } finally {
      unregister('prd-task-a');
      unregister('prd-task-b');
      unregister('prd-missing-url');
      disposeGuard();
      for (const dispose of runtime.disposeTools) dispose();
      await scopeA.dispose();
      await scopeB.dispose();
    }
  });

  it('denies browser control, screenshot focus/savePath, arbitrary network fetch, unknown MCP prefixes, and unverified schemas', async () => {
    const module = await import('../../src/roles/toolsets.js') as unknown as Record<string, any>;
    const register = module.registerPrdCollectChild as (id: string, mcpTools?: string[], task?: object) => void;
    const unregister = module.unregisterPrdCollectChild as (id: string) => void;
    const child = childAgent('prd-deny-child');
    register('prd-deny-child', [
      'mcp__huashu-chrome__tabs', 'mcp__huashu-chrome__read_text', 'mcp__huashu-chrome__screenshot',
      'mcp__huashu-chrome__network', 'mcp__other__search_only',
    ], { sourceUrl, taskLabel, skills: [] });
    try {
      const guard = module.buildPrdCollectGuard();
      for (const [name, args] of [
        ['mcp__huashu-chrome__tabs', { action: 'list' }],
        ['mcp__huashu-chrome__tabs', { action: 'select', tabId: 712 }],
        ['mcp__huashu-chrome__tabs', { action: 'close', tabId: 712 }],
        ['mcp__huashu-chrome__tabs', { action: 'new', url: sourceUrl, label: taskLabel, tabId: 712 }],
        ['mcp__huashu-chrome__screenshot', { tabId: 712, focus: true }],
        ['mcp__huashu-chrome__screenshot', { tabId: 712, savePath: '/tmp/screenshot.png' }],
        ['mcp__huashu-chrome__network', { tabId: 712, match: sourceUrl, reload: true }],
        ['mcp__other__search_only', { query: '*' }],
      ] as const) {
        expect(guard({ name, arguments: args, agent: child })).toBeTruthy();
      }
      expect(guard({ name: 'mcp__huashu-chrome__read_text', arguments: { tabId: 712 }, agent: child })).toContain('prd-collect');
    } finally { unregister('prd-deny-child'); }
  });
});

describe('prefetch global execution guard', () => {
  const CHILD = 'prefetch-child-1';
  const PARENT = 'prefetch-parent-1';
  const childHeader = { id: CHILD, parentSession: PARENT, origin: 'subagent', cwd: '/ws/repo' };
  const execution = (name: string, args: unknown = {}, header: Record<string, unknown> = childHeader) => ({
    name, arguments: args, agent: { session: { header } },
  });
  beforeEach(() => { registerPrefetchChild(CHILD); });
  afterEach(() => { unregisterPrefetchChild(CHILD); unregisterPrefetchParent(PARENT); });

  it.each(['read', 'glob', 'grep'])('allows repository inspection tool %s for a registered prefetch child', (name) => {
    expect(buildPrefetchGuard()(execution(name))).toBeUndefined();
  });
  it('allows read-only shell commands', () => {
    expect(buildPrefetchGuard()(execution('bash', { command: 'git status && rg fact src' }))).toBeUndefined();
  });
  it('allows the manifest collection command, including the remote read forms the shared whitelist omits', () => {
    const collect = 'cd /ws/repo 2>/dev/null && pwd && git status --porcelain=v1 -b 2>&1 | head -20 '
      + '&& echo "--- remote" && git remote -v 2>&1';
    expect(buildPrefetchGuard()(execution('bash', { command: collect }))).toBeUndefined();
    for (const command of ['git remote -v', 'git remote', 'git remote show origin', 'git -C /ws/repo remote get-url origin']) {
      expect(buildPrefetchGuard()(execution('bash', { command })), command).toBeUndefined();
    }
  });
  it('still denies mutating remote subcommands for the prefetch child', () => {
    for (const command of ['git remote add up https://e/x', 'git remote set-url origin https://e/y', 'git remote remove origin', 'git remote prune origin']) {
      expect(buildPrefetchGuard()(execution('bash', { command })), command).toBeTruthy();
    }
  });
  it('allows the read-only branch listing forms for the prefetch child', () => {
    for (const command of [
      'git branch', 'git branch --show-current', 'git branch -a', 'git branch --all',
      'git branch -r', 'git branch --remotes', 'git branch -v', 'git branch -vv', 'git branch --verbose',
      'git branch --list', 'git branch --contains', 'git branch --merged', 'git branch --no-merged',
      'git branch --points-at', 'git branch --format=%(refname:short)', 'git branch --sort=-committerdate',
      'git branch --contains=HEAD', 'git branch --show-current 2>/dev/null',
      'pwd && git rev-parse --show-toplevel && git branch --show-current',
    ]) {
      expect(buildPrefetchGuard()(execution('bash', { command })), command).toBeUndefined();
    }
  });
  it('still denies branch management forms and bare positional args for the prefetch child', () => {
    for (const command of [
      'git branch -d feat', 'git branch -D feat', 'git branch --delete feat', 'git branch -m old new',
      'git branch -M old new', 'git branch --move old new', 'git branch -c old new', 'git branch -C old new',
      'git branch --copy old new', 'git branch --set-upstream-to=origin/x', 'git branch --unset-upstream',
      'git branch --track feat origin/feat', 'git branch --no-track feat origin/feat',
      'git branch --edit-description', 'git branch new-name',
    ]) {
      expect(buildPrefetchGuard()(execution('bash', { command })), command).toBeTruthy();
    }
  });
  it('allows pure reads of git metadata such as cat .git/HEAD', () => {
    expect(buildPrefetchGuard()(execution('bash', { command: 'cat .git/HEAD' }))).toBeUndefined();
    expect(buildPrefetchGuard()(execution('bash', { command: 'cat .git/HEAD && git branch --show-current' }))).toBeUndefined();
  });
  it('keeps git branch denied for the shared read-only guard (other roles unchanged)', () => {
    expect(buildReadOnlyWriteGuard('/ws/repo')(execution('bash', { command: 'git branch --show-current' }))).toContain('Git 只读护栏');
  });
  it('allows extra read-only git metadata forms for the prefetch child', () => {
    for (const command of [
      'git show-ref', 'git show-ref --heads', 'git show-ref --verify refs/heads/master',
      'git for-each-ref', "git for-each-ref --format='%(refname:short)' refs/heads refs/remotes",
      'git symbolic-ref refs/remotes/origin/HEAD', 'git symbolic-ref --short HEAD',
      'git config --get remote.origin.url', 'git config --get-all remote.origin.url',
      'git config --get-regexp remote', 'git config --list', 'git config -l',
      'git stash list', 'git stash show', 'git stash show -p',
    ]) {
      expect(buildPrefetchGuard()(execution('bash', { command })), command).toBeUndefined();
    }
  });
  it('still denies the write forms of symbolic-ref / config / stash for the prefetch child', () => {
    for (const command of [
      'git symbolic-ref HEAD refs/heads/main', 'git symbolic-ref -d refs/heads/x',
      'git symbolic-ref --delete refs/heads/x',
      'git config user.name x', 'git config --unset user.name', 'git config --unset-all user.name',
      'git config --add user.name x', 'git config --replace-all user.name x', 'git config -e',
      'git stash push', 'git stash drop', 'git stash pop', 'git stash apply', 'git stash clear',
    ]) {
      expect(buildPrefetchGuard()(execution('bash', { command })), command).toBeTruthy();
    }
  });
  it('does not scan inert echo/printf text for git verbs (false-positive fix)', () => {
    for (const command of [
      'echo "=== git branch feat/refresh-btn-case tip ==="',
      'echo "git show-ref --heads" && git log -1 --format=%H',
      "printf '%s\\n' 'git branch -a'",
    ]) {
      expect(buildPrefetchGuard()(execution('bash', { command })), command).toBeUndefined();
    }
    // 命令替换里的 git 仍可执行，必须继续拦。
    expect(buildPrefetchGuard()(execution('bash', { command: 'echo $(git commit -m x)' }))).toBeTruthy();
    expect(buildPrefetchGuard()(execution('bash', { command: 'echo `git push`' }))).toBeTruthy();
  });
  it('does not read comparison operators inside quoted awk programs as redirects', () => {
    const awk = `cd /ws/repo && sed -n '55,75p' src/a.vue && awk 'NR>=60 && NR<=70 {printf "%d: %s\\n", NR, $0}' src/a.vue`;
    expect(buildPrefetchGuard()(execution('bash', { command: awk }))).toBeUndefined();
    // 真正的重定向仍然拒绝
    expect(buildPrefetchGuard()(execution('bash', { command: 'echo x > /tmp/x' }))).toBeTruthy();
    expect(buildPrefetchGuard()(execution('bash', { command: 'printf "%s" x >> out.txt' }))).toBeTruthy();
  });
  it('allows --list with a single pattern, still denies branch creation', () => {
    for (const command of [
      'git branch -a --list "*refresh*"',
      'git branch --list "feat/*"',
      'git branch -l "feat/*"',
    ]) {
      expect(buildPrefetchGuard()(execution('bash', { command })), command).toBeUndefined();
    }
    for (const command of [
      'git branch --list foo bar',
      'git branch new-name',
      'git branch --list pattern new-name',
    ]) {
      expect(buildPrefetchGuard()(execution('bash', { command })), command).toBeTruthy();
    }
  });
  it('keeps the extra verbs denied for the shared read-only guard (other roles unchanged)', () => {
    for (const command of ['git show-ref', 'git for-each-ref', 'git config --get remote.origin.url', 'git stash list']) {
      expect(buildReadOnlyWriteGuard('/ws/repo')(execution('bash', { command })), command).toContain('Git 只读护栏');
    }
  });
  it('leaves a plain unregistered subagent unchanged for git branch', () => {
    unregisterPrefetchChild(CHILD);
    expect(buildPrefetchGuard()(execution('bash', { command: 'git branch --show-current' }))).toBeUndefined();
    expect(buildReadOnlyWriteGuard('/ws/repo')(execution('bash', { command: 'git branch --show-current' }))).toContain('Git 只读护栏');
  });
  it('keeps the shared whitelist unchanged for the other read-only guards', () => {
    expect(buildReadOnlyWriteGuard('/ws/repo')(execution('bash', { command: 'git remote -v' }))).toContain('Git 只读护栏');
  });
  it('allows the exact child-scoped structured result sink through the real runtime global guard', async () => {
    const root = new Context();
    root.provide('systemPrompt', { tools: () => () => {} } as never);
    new ToolRuntime(root);
    const agent = { session: { header: { ...childHeader } }, ctx: undefined as Context | undefined };
    const scope = createScope(root, agent);
    agent.ctx = scope.ctx;
    const disposeGuard = root.tools.guard(buildPrefetchGuard());
    const capture = vi.fn(async () => ({ captured: true }));
    const disposeTool = scope.ctx.tools.register({
      name: 'structured_output', description: 'Capture the schema result',
      parameters: { type: 'object' },
      output: { schema: { type: 'object' }, render: () => [] },
      execute: capture,
    });
    try {
      const result = await root.tools.execute({
        name: 'structured_output', arguments: { repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] },
        agent, callId: 'structured-capture', signal: new AbortController().signal,
      } as never);
      expect(result.isError).not.toBe(true);
      expect(capture).toHaveBeenCalledTimes(1);
      expect(buildPrefetchGuard()(execution('structured_output_extra'))).toContain('prefetch-tool-denied');
    } finally {
      disposeTool();
      disposeGuard();
      await scope.dispose();
    }
  });
  it.each(['write', 'edit', 'rm', 'mkdir', 'run_code', 'wiki_write', 'web_fetch', 'skill', 'spawn_agent', 'fork_agent', 'send_message', 'unknown'])('denies non-read tool %s', (name) => {
    expect(buildPrefetchGuard()(execution(name))).toContain('prefetch');
  });
  it('allows repository working-directory inspection but denies unscoped child KB tools', () => {
    expect(buildPrefetchGuard()(execution('working_directory'))).toBeUndefined();
    for (const name of ['wiki_read', 'wiki_search']) {
      const denial = buildPrefetchGuard()(execution(name));
      expect(denial, name).toBeTruthy();
      expect(denial).toContain('prefetch-tool-denied');
      expect(denial).toContain('planning_memory_recall');
    }
    expect(buildPrefetchGuard()(execution('wiki_write'))).toContain('prefetch-tool-denied');
  });
  it('leaves KB tools available to sessions outside the registered prefetch child', () => {
    const regularSession = { id: 'regular-child', parentSession: 'other-main', origin: 'subagent', cwd: '/ws/repo' };
    for (const name of ['wiki_read', 'wiki_search']) {
      expect(buildPrefetchGuard()(execution(name, {}, regularSession)), name).toBeUndefined();
    }
  });
  it('recognizes a prefetch child by the spawning-session window or the registered child id', () => {
    expect(isPrefetchChild({ session: { header: childHeader } })).toBe(true);
    unregisterPrefetchChild(CHILD);
    expect(isPrefetchChild({ session: { header: childHeader } })).toBe(false);
    registerPrefetchParent(PARENT);
    expect(isPrefetchChild({ session: { header: childHeader } })).toBe(true);
    expect(isPrefetchChild({ session: { header: { ...childHeader, origin: 'main' } } })).toBe(false);
  });
  it('restricts the prefetch child to the visible tool names once', () => {
    const restrict = vi.fn((_filter: { allow: string[] }) => () => undefined);
    const agent = { ctx: { tools: { restrict } } };
    restrictPrefetchTools(agent);
    restrictPrefetchTools(agent);
    expect(restrict).toHaveBeenCalledTimes(1);
    const allow = (restrict.mock.calls[0]![0] as { allow: string[] }).allow;
    expect(allow).toEqual(['bash', 'read', 'grep', 'glob', 'working_directory']);
    expect(allow).not.toContain('structured_output');
    expect(allow).not.toContain('wiki_read');
    expect(allow).not.toContain('wiki_search');
    expect(allow).not.toContain('wiki_write');
  });
  it('restricts through the agent ctx service form when tools is not a direct property', () => {
    const restrict = vi.fn(() => () => undefined);
    const agent = { ctx: { get: (name: string) => (name === 'tools' ? { restrict } : undefined) } };
    restrictPrefetchTools(agent);
    expect(restrict).toHaveBeenCalledWith({ allow: ['bash', 'read', 'grep', 'glob', 'working_directory'] });
  });
  it('falls back to the core tool set when restrict rejects unknown names', () => {
    const restrict = vi.fn()
      .mockImplementationOnce(() => { throw new Error('unknown tool: working_directory'); })
      .mockImplementationOnce(() => () => undefined);
    const warn = vi.fn();
    restrictPrefetchTools({ ctx: { tools: { restrict } } }, warn);
    expect(restrict).toHaveBeenLastCalledWith({ allow: ['bash', 'read', 'grep', 'glob'] });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain('core set');
  });
  it('never throws when both restriction attempts fail', () => {
    const restrict = vi.fn(() => { throw new Error('restrict unavailable'); });
    const warn = vi.fn();
    expect(() => restrictPrefetchTools({ ctx: { tools: { restrict } } }, warn)).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain('inherited surface');
  });
  it.each(['echo x > /tmp/x', 'touch /tmp/x', 'git commit -m x', 'git push', 'git diff --output=/tmp/x', 'node -e "write()"'])('denies shell write marker: %s', (command) => {
    expect(buildPrefetchGuard()(execution('bash', { command }))).toBeTruthy();
  });
  it('keeps the spawning-session anchor while a concurrent prefetch still holds it', () => {
    unregisterPrefetchChild(CHILD);
    registerPrefetchParent(PARENT);
    registerPrefetchParent(PARENT);
    unregisterPrefetchParent(PARENT);
    expect(buildPrefetchGuard()(execution('write'))).toContain('prefetch');
    unregisterPrefetchParent(PARENT);
    expect(buildPrefetchGuard()(execution('write'))).toBeUndefined();
  });
  it('guards the child on the spawning session alone, covering the window before the child id settles', () => {
    unregisterPrefetchChild(CHILD);
    registerPrefetchParent(PARENT);
    expect(buildPrefetchGuard()(execution('read'))).toBeUndefined();
    expect(buildPrefetchGuard()(execution('write'))).toContain('prefetch');
  });
  it('keeps the boundary independent of the preset the child inherits', () => {
    for (const agentPreset of ['swarm', 'ptc', 'kanban-d', '']) {
      expect(buildPrefetchGuard()(execution('write', {}, { ...childHeader, agentPreset }))).toContain('prefetch');
    }
  });
  it('leaves unregistered sessions untouched: no registered ids means no guard', () => {
    unregisterPrefetchChild(CHILD);
    expect(buildPrefetchGuard()(execution('write'))).toBeUndefined();
    expect(buildPrefetchGuard()(execution('write', {}, { id: CHILD, parentSession: 'other-main', origin: 'subagent' }))).toBeUndefined();
  });
  it('leaves the spawning session itself untouched (only origin=subagent is guarded)', () => {
    registerPrefetchParent(PARENT);
    expect(buildPrefetchGuard()(execution('write', {}, { id: PARENT, cwd: '/ws/repo' }))).toBeUndefined();
  });
  it('releases the boundary once the run settles', () => {
    unregisterPrefetchChild(CHILD);
    unregisterPrefetchParent(PARENT);
    expect(buildPrefetchGuard()(execution('write'))).toBeUndefined();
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
  it('prefetch 5 工具白名单不含全局 KB 工具', () => {
    expect(PREFETCH_ALLOWED_TOOLS).toEqual(['bash', 'read', 'grep', 'glob', 'working_directory']);
  });
});

// S3: on an adopted V2 chain the role model must not have a tool that writes
// task state from a free-form reason. Legacy chains keep the original surface.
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

  it('legacy chain: every role still registers kanban_block', async () => {
    for (const role of roles) {
      expect(await namesFor(role, null), role).toContain('kanban_block');
    }
  });
});
