import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { buildKanbanTools } from '../../src/tools/kanban-tools.js';
import { buildPrefetchTools } from '../../src/tools/prefetch-tools.js';
import { installRoleTools, buildStandaloneDtGuard, buildStandalonePtGuard, buildStandaloneWGuard, buildCompletedRoleSessionGuard } from '../../src/roles/toolsets.js';
import { WikiWorker } from '../../src/roles/wiki-worker.js';
import { createTaskSetup } from '../../src/dispatcher/runner-setup.js';
import { buildRepoSlug } from '../../src/domain/memory.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function cards() {
  const dir = mkdtempSync(join(tmpdir(), 'role-boundary-')); dirs.push(dir);
  const service = new KanbanService(new FileEventStore(dir));
  const chain = await service.createChain({ title: 'boundary', ownerSessionId: 'owner', workspaceDir: dir }, 'human');
  const own = await service.createTask({ chainId: chain.id, title: 'own', assignee: 'w', mode: 'file' }, 'v');
  const other = await service.createTask({ chainId: chain.id, title: 'other', assignee: 'w', mode: 'file' }, 'v');
  await service.claimTask(own.id, 'system');
  await service.claimTask(other.id, 'system');
  return { service, own, other };
}

describe('role boundary execution', () => {
  it('a persisted completed task disables execution in its old kbn session, including Code Mode subcalls', async () => {
    const { service, own } = await cards();
    const guard = buildCompletedRoleSessionGuard(service);
    const agent = { id: `kbn-${own.id}`, session: { header: { id: `kbn-${own.id}`, agentPreset: 'kanban-w' } } };
    expect(guard({ name: 'bash', arguments: { command: 'git status' }, agent })).toBeUndefined();
    await service.completeTask(own.id, { summary: 'done', metadata: { ref: 'artifact' }, completedAt: Date.now() }, 'w', { boundTaskId: own.id });
    for (const name of ['run_code', 'bash', 'write', 'edit', 'wiki_write', 'prefetch_file', 'kanban_comment']) {
      expect(guard({ name, arguments: { command: 'git merge main', path: '/tmp/x' }, agent }), name).toMatch(/任务已完成.*权限已终止/);
    }
    expect(guard({ name: 'kanban_show', arguments: { taskId: own.id }, agent })).toBeUndefined();
    const restarted = new KanbanService(new FileEventStore(dirs[0]!));
    expect(buildCompletedRoleSessionGuard(restarted)({ name: 'bash', arguments: { command: 'git merge main' }, agent })).toMatch(/任务已完成/);
  });

  it('active W cannot use Code Mode, another task, or another wiki page', async () => {
    const { service, own, other } = await cards();
    const guard = buildCompletedRoleSessionGuard(service);
    const agent = { id: `kbn-${own.id}`, session: { header: { id: `kbn-${own.id}`, agentPreset: 'ptc', cwd: '/repo' } } };
    expect(guard({ name: 'run_code', arguments: { code: 'return await tools.bash({command:"git merge main"})' }, agent })).toMatch(/W 角色禁止 run_code/);
    expect(guard({ name: 'bash', arguments: { command: 'git merge main' }, agent })).toBeTruthy();
    expect(guard({ name: 'bash', arguments: { command: 'git --no-pager merge main' }, agent })).toBeTruthy();
    expect(guard({ name: 'bash', arguments: { command: 'git -c x=y merge main' }, agent })).toBeTruthy();
    expect(guard({ name: 'bash', arguments: { command: 'git --no-pager show HEAD' }, agent })).toBeUndefined();
    expect(guard({ name: 'bash', arguments: { command: 'git -c x=y status' }, agent })).toBeUndefined();
    expect(guard({ name: 'kanban_comment', arguments: { taskId: other.id }, agent })).toMatch(/bound task/);
    expect(guard({ name: 'prefetch_file', arguments: { taskId: other.id }, agent })).toMatch(/bound task/);
    expect(guard({ name: 'wiki_write', arguments: { pagePath: `projects/other/${own.chainId}/${own.id}.md` }, agent })).toMatch(/outside-task-namespace/);
    expect(guard({ name: 'wiki_write', arguments: { pagePath: `projects/${buildRepoSlug(dirs[0]!)}/${own.chainId}/${own.id}.md` }, agent })).toBeUndefined();
  });

  it('V chain session and its child remain outside task terminal rules', async () => {
    const { service, own } = await cards();
    const guard = buildCompletedRoleSessionGuard(service);
    const vId = `kbn-v-${own.chainId}`;
    expect(guard({ name: 'kanban_create', arguments: { chainId: own.chainId }, agent: { id: vId, session: { header: { id: vId, agentPreset: 'kanban-v' } } } })).toBeUndefined();
    expect(guard({ name: 'kanban_create', arguments: { chainId: own.chainId }, agent: { id: 'child-1', session: { header: { id: 'child-1', parentSession: vId, agentPreset: 'kanban-v' } } } })).toBeUndefined();
  });

  it('standalone W retains KB tools but cannot execute code, mutate Git, or write files', () => {
    const guard = buildStandaloneWGuard({ kbMode: 'remote' });
    const agent = { id: 'manual-w', session: { header: { id: 'manual-w', agentPreset: 'kanban-w', cwd: '/repo' } } };
    expect(guard({ name: 'wiki_read', arguments: { pagePath: 'projects/repo/x.md' }, agent })).toBeUndefined();
    expect(guard({ name: 'wiki_write', arguments: { pagePath: 'projects/repo/checklists/x.md' }, agent })).toBeUndefined();
    expect(guard({ name: 'run_code', arguments: { code: 'return 1' }, agent })).toBeTruthy();
    expect(guard({ name: 'write', arguments: { file_path: '/repo/a.md' }, agent })).toBeTruthy();
    expect(guard({ name: 'bash', arguments: { command: 'git --no-pager merge main' }, agent })).toBeTruthy();
    expect(guard({ name: 'bash', arguments: { command: 'git status' }, agent })).toBeUndefined();
  });

  it('custom pagePrefix scopes W and DT writes to the configured namespace', async () => {
    const { service, own } = await cards();
    const guard = buildCompletedRoleSessionGuard(service, { pagePrefix: 'archive/projects/' });
    const agent = { id: `kbn-${own.id}`, session: { header: { id: `kbn-${own.id}`, cwd: '/repo' } } };
    const target = `archive/projects/${buildRepoSlug(dirs[0]!)}/${own.chainId}/${own.id}.md`;
    expect(guard({ name: 'wiki_write', arguments: { pagePath: target }, agent })).toBeUndefined();
    expect(guard({ name: 'wiki_write', arguments: { pagePath: target.replace('archive/projects/', 'projects/') }, agent })).toMatch(/outside-task-namespace/);
    const dt = await service.createTask({ chainId: own.chainId, title: 'review', assignee: 'dt', mode: 'review-impl' }, 'v');
    await service.claimTask(dt.id, 'system');
    const dtAgent = { id: `kbn-${dt.id}`, session: { header: { id: `kbn-${dt.id}`, cwd: '/repo' } } };
    const review = `archive/projects/${buildRepoSlug(dirs[0]!)}/${dt.chainId}/review/report.md`;
    expect(guard({ name: 'wiki_write', arguments: { pagePath: review }, agent: dtAgent })).toBeUndefined();
    expect(guard({ name: 'wiki_write', arguments: { pagePath: review.replace('archive/projects/', 'projects/') }, agent: dtAgent })).toMatch(/outside-review-namespace/);
  });

  it('missing scoped role tool registry fails before model execution', async () => {
    const { service, own } = await cards();
    await expect(installRoleTools({ get: () => undefined } as never, 'w', { kanban: service, wiki: {} as never, taskId: own.id })).rejects.toThrow(/tool registry unavailable/);
  });

  it('role setup fails when preset or scoped guard is missing', async () => {
    const { service, own } = await cards();
    const setup = createTaskSetup(
      { ctx: {} as never, kanban: service, wiki: {} as never, configProvider: { mode: 'remote', getEffective: () => ({}) } as never },
      { task: own, taskId: own.id, isDExecute: false, dRepo: undefined, sessionCwd: dirs[0]! },
    );
    const base = { on: () => () => {}, tools: { register: () => () => {} } };
    await expect(setup({ ...base, get: () => undefined } as never)).rejects.toThrow(/preset registry unavailable/);
    await expect(setup({ ...base, get: (name: string) => name === 'agentPresets' ? { mount: async () => {} } : undefined } as never)).rejects.toThrow(/required role ToolGuard unavailable/);
    await expect(setup({ ...base, tools: { ...base.tools, guard: () => undefined }, get: (name: string) => name === 'agentPresets' ? { mount: async () => {} } : undefined } as never)).rejects.toThrow(/ToolGuard registration failed/);
  });

  it('keeps a task-lifecycle guard on the role agent scope after the task completes', async () => {
    const { service, own } = await cards();
    const guards: Array<(execution: { name?: string; arguments?: unknown; agent?: unknown }) => string | undefined> = [];
    const agent = {
      id: `kbn-${own.id}`,
      session: { header: { id: `kbn-${own.id}`, cwd: dirs[0] }, append: () => {} },
    };
    const setup = createTaskSetup(
      { ctx: {} as never, kanban: service, wiki: {} as never, configProvider: { mode: 'remote', getEffective: () => ({}) } as never },
      { task: own, taskId: own.id, isDExecute: false, dRepo: undefined, sessionCwd: dirs[0]! },
    );
    const tools = {
      register: () => () => {},
      get: () => undefined,
      restrict: () => () => {},
      guard: (guard: (execution: { name?: string; arguments?: unknown; agent?: unknown }) => string | undefined) => {
        guards.push(guard);
        return () => {};
      },
    };
    const agentCtx = {
      on: () => () => {},
      tools,
      get: (name: string) => name === 'agentPresets' ? { mount: async () => {} } : undefined,
    };
    await setup(agentCtx as never, agent as never);
    const execution = { name: 'kanban_comment', arguments: { taskId: own.id }, agent };
    expect(guards.length).toBeGreaterThan(0);
    expect(guards.some((guard) => guard(execution) !== undefined)).toBe(false);

    await service.completeTask(own.id, { summary: 'done', metadata: {}, completedAt: Date.now() }, 'w', { boundTaskId: own.id });

    expect(guards.some((guard) => /任务已完成/.test(guard(execution) ?? ''))).toBe(true);
  });

  it('PT and DT standalone reviewers reject direct writes while allowing read-only verification', () => {
    const agent = { id: 'review-1', session: { header: { id: 'review-1', cwd: '/repo', agentPreset: 'kanban-pt' } } };
    const pt = buildStandalonePtGuard();
    expect(pt({ name: 'write', arguments: { file_path: '/repo/x' }, agent })).toMatch(/read-only|只读/);
    expect(pt({ name: 'bash', arguments: { command: 'git status' }, agent })).toBeUndefined();
    const dtAgent = { ...agent, session: { header: { ...agent.session.header, agentPreset: 'kanban-dt' } } };
    const dt = buildStandaloneDtGuard();
    expect(dt({ name: 'write', arguments: { file_path: '/repo/x' }, agent: dtAgent })).toMatch(/read-only|只读|standalone-dt/);
    expect(dt({ name: 'edit', arguments: { file_path: '/repo/x' }, agent: dtAgent })).toMatch(/read-only|只读|standalone-dt/);
    expect(dt({ name: 'bash', arguments: { command: 'git diff' }, agent: dtAgent })).toBeUndefined();
  });

  it('role-bound comments target only the own task while cross-task reads stay available', async () => {
    const { service, own, other } = await cards();
    const tools = buildKanbanTools(service, () => ({ actor: 'w', boundTaskId: own.id }));
    const byName = (name: string) => tools.find((tool) => tool.name === name)! as unknown as { execute(args: unknown, exec?: unknown): Promise<unknown> };
    await expect(byName('kanban_comment').execute({ taskId: other.id, body: 'hijack' })).rejects.toThrow(/permission denied/);
    await expect(byName('kanban_show').execute({ taskId: other.id })).resolves.toBeTruthy();
    await expect(byName('kanban_comment').execute({ taskId: own.id, body: 'own' })).resolves.toBeTruthy();
  });

  it('prefetch registration rejects another task before reaching the worker', async () => {
    const { own, other } = await cards();
    const worker = { executePrefetch: vi.fn(async () => ({ ref: 'x' })) } as unknown as WikiWorker;
    const tools = buildPrefetchTools(worker, async (id) => id === other.id ? other : own, () => ({ actor: 'w', boundTaskId: own.id }));
    for (const tool of tools) await expect(tool.execute({ taskId: other.id, source: '' }, {} as never)).rejects.toThrow(/permission denied/);
    expect(worker.executePrefetch).not.toHaveBeenCalled();
  });
});
