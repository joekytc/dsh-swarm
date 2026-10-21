import { describe, it, expect } from 'vitest';
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import { buildKanbanTools } from '../../src/tools/kanban-tools.js';
import { buildSpecCardTools } from '../../src/tools/spec-card-tools.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import type { Actor } from '../../src/domain/permissions.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function svc() { return new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'kb-tool-')))); }

async function fresh() {
  const service = svc();
  const chain = await service.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
  return { service, chainId: chain.id };
}

describe('kanban tools', () => {
  it('defines kanban_show with parameters', () => {
    const tools = buildKanbanTools(svc(), () => ({ actor: 'human' }));
    const show = tools.find((t) => (t as { name?: string }).name === 'kanban_show');
    expect(show).toBeDefined();
  });
  it('create tool rejects planner actor (caller via closure, P1-3)', async () => {
    const { service, chainId } = await fresh();
    // getCaller 闭包返回 planner 调用方（模拟 P agent scope 装配）
    const tools = buildKanbanTools(service, () => ({ actor: 'p' }));
    const create = tools.find((t) => (t as { name?: string }).name === 'kanban_create')!;
    const def = create as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(def.execute({ chainId, title: 'x', assignee: 'd', mode: 'align' })).rejects.toThrow(/denied/);
  });
  it('bound complete works via closure', async () => {
    const { service, chainId } = await fresh();
    const t = await service.createTask({ chainId, title: 'x', assignee: 'w', mode: 'kb' }, 'v');
    await service.claimTask(t.id, 'system');
    const tools = buildKanbanTools(service, () => ({ actor: 'w', boundTaskId: t.id }));
    const complete = tools.find((x) => (x as { name?: string }).name === 'kanban_complete')!;
    const def = complete as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(def.execute({ taskId: t.id, summary: 'ok', metadata: { kb_url: 'http://x', page_path: '/kb/x' } })).resolves.toMatchObject({ status: 'done' });
  });
  it('PT/DT 卡可通过 kanban_create schema（v2 schema 漂移修复）', async () => {
    // 走真实 buildKanbanTools 参数校验：模拟 dsh-tools 的 schema 校验行为
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'kt-'))));
    const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
    // kanban_create 工具 execute 内部直接调 service.createTask（服务层无 enum 校验），
    // schema 校验由 dsh-tools 参数层完成；此处断言工具 schema 的 enum 值已扩展。
    const tools = buildKanbanTools(svc, () => ({ actor: 'v' as Actor }));
    // defineTool 会把参数编译成 JSON Schema：parameters.properties.<key>
    const create = tools.find((t) => (t as { name?: string }).name === 'kanban_create') as unknown as {
      parameters: { properties: { assignee: { enum?: string[] }; mode: { enum?: string[] } } };
    };
    expect(create.parameters.properties.assignee.enum).toEqual(expect.arrayContaining(['pt', 'dt']));
    expect(create.parameters.properties.mode.enum).toEqual(expect.arrayContaining(['review-plan', 'review-impl']));
    const list = tools.find((t) => (t as { name?: string }).name === 'kanban_list') as unknown as {
      parameters: { properties: { assignee: { enum?: string[] } } };
    };
    expect(list.parameters.properties.assignee.enum).toEqual(expect.arrayContaining(['pt', 'dt']));
  });

  it('spec_card_edit 拒绝数组进 string 段（type bug 回归：testing.trim is not a function）', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'kt2-'))));
    const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
    const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
    const tools = buildSpecCardTools(svc, () => ({ actor: 'human' as Actor }));
    const edit = tools.find((t) => (t as { name?: string }).name === 'spec_card_edit') as unknown as {
      execute(args: { cardId: string; sections: unknown }): Promise<unknown>;
    };
    await expect(edit.execute({
      cardId: card.id,
      sections: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: ['array'], out_of_scope: 'o' },
    })).rejects.toThrow(/testing|must be a string/i);
  });

  it('Q2: kanban_chain 链级只读——链+规格卡+全卡(handoff/评论/blocked原因)+审计告警', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'kch-'))));
    const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
    await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
    const t1 = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
    const t2 = await svc.createTask({ chainId: chain.id, title: 'w2', assignee: 'w', mode: 'kb', parents: [t1.id] }, 'v');
    await svc.claimTask(t2.id, 'system'); // blocked 仅从 running/failed 合法转换
    await svc.blockTask(t2.id, 'delivery required: x', 'system');
    await svc.comment(t1.id, 'note', 'v');
    const tools = buildKanbanTools(svc, () => ({ actor: 'human' }));
    const chainTool = tools.find((t) => (t as { name?: string }).name === 'kanban_chain')!;
    const out = await (chainTool as unknown as { execute(args: { chainId: string }): Promise<Record<string, unknown>> }).execute({ chainId: chain.id }) as {
      chain: { id: string }; specCard: { chainId: string } | null;
      tasks: Array<{ id: string; status: string; blockedReason: string | null; comments: string[] }>;
    };
    expect(out.chain.id).toBe(chain.id);
    expect(out.specCard?.chainId).toBe(chain.id);
    expect(out.tasks).toHaveLength(2);
    expect(out.tasks.find((t) => t.id === t2.id)?.blockedReason).toBe('delivery required: x');
    expect(out.tasks.find((t) => t.id === t1.id)?.comments).toEqual(['note']);
    // 未知链报错
    await expect((chainTool as unknown as { execute(args: { chainId: string }): Promise<unknown> }).execute({ chainId: 'ch_nope' })).rejects.toThrow(/unknown chain/);
  });
  it('kanban_complete: 双重编码防线——包装 execute 在 L1（ToolArgsError）拦截字符串 metadata，纵深检查不触达（2026-09-21 事故）', async () => {
    const tools = buildKanbanTools(svc(), () => ({ actor: 'p' as Actor }));
    const t = tools.find((x) => (x as { name?: string }).name === 'kanban_complete')! as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(t.execute({ taskId: 't_x', summary: 's', metadata: '{"artifacts_path":"/x","pt_decision":{"needed":false}}' })).rejects.toThrow(/"metadata" must be an object/);
  });
  it('kanban_complete: schema L1——字符串 metadata 被参数校验拦截、对象放行（validateJsonSchemaValue 同源）', () => {
    const tools = buildKanbanTools(svc(), () => ({ actor: 'p' as Actor }));
    const t = tools.find((x) => (x as { name?: string }).name === 'kanban_complete')! as unknown as { parameters: Parameters<typeof validateJsonSchemaValue>[0] };
    const bad = validateJsonSchemaValue(t.parameters, { taskId: 't', summary: 's', metadata: '{"artifacts_path":"/x"}' }, '');
    expect(bad.join('; ')).toMatch(/metadata.*must be an object/);
    const ok = validateJsonSchemaValue(t.parameters, { taskId: 't', summary: 's', metadata: { artifacts_path: '/x', pt_decision: { needed: false } } }, '');
    expect(ok).toEqual([]);
    const schema = t.parameters as unknown as { properties?: { metadata?: { description?: string } } };
    expect(schema.properties?.metadata?.description).toContain('metadata.worktree_dir');
  });

  it('kanban_complete: L1 schema 声明 metadata.delegation 为严格对象（additionalProperties:false + 必填整数）', () => {
    const tools = buildKanbanTools(svc(), () => ({ actor: 'd' as Actor }));
    const t = tools.find((x) => (x as { name?: string }).name === 'kanban_complete')! as unknown as {
      parameters: { properties: { metadata: { properties: { delegation: {
        additionalProperties?: boolean; required?: string[]; description?: string;
        properties: Record<string, { type?: string; required?: boolean }>;
      } } } } };
    };
    const delegation = t.parameters.properties.metadata.properties.delegation;
    expect(delegation).toBeDefined();
    expect(delegation.additionalProperties).toBe(false);
    // DSL 的 property 级 `required: true` 在 dsh-tools 编译期收敛为对象级 required 数组
    // （runSchemaCompiler property-map-tail），故此处按编译产物断言必填键。
    expect(delegation.required).toEqual(expect.arrayContaining(['packages', 'subagents']));
    expect(delegation.required).toHaveLength(2);
    expect(delegation.properties.packages.type).toBe('integer');
    expect(delegation.properties.subagents.type).toBe('integer');
    expect(delegation.properties.reason?.type).toBe('string');
    expect(delegation.properties.reason?.required).toBeUndefined(); // reason 可选
  });

  it('kanban_complete: L1 schema 声明 metadata.tdd 三键可选（runner/command/source）且不收紧 additionalProperties（legacy 卡兼容）', () => {
    const tools = buildKanbanTools(svc(), () => ({ actor: 'd' as Actor }));
    const t = tools.find((x) => (x as { name?: string }).name === 'kanban_complete')! as unknown as { parameters: Parameters<typeof validateJsonSchemaValue>[0] };
    const schema = t.parameters as unknown as { properties: { metadata: { properties: { tdd: {
      additionalProperties?: boolean; required?: string[]; description?: string;
      properties: Record<string, { type?: string; required?: boolean }>;
    } } } } };
    const tdd = schema.properties.metadata.properties.tdd;
    expect(tdd).toBeDefined();
    // 硬约束：不得 additionalProperties:false——test_files/test_first/skipped/executed 等自由键必须放行
    expect(tdd.additionalProperties).toBe(true);
    expect(tdd.required ?? []).not.toContain('runner');
    expect(tdd.properties.runner?.type).toBe('string');
    expect(tdd.properties.command?.type).toBe('string');
    expect(tdd.properties.source?.type).toBe('string');
    expect(tdd.properties.runner?.required).toBeUndefined();
    expect(tdd.properties.command?.required).toBeUndefined();
    expect(tdd.properties.source?.required).toBeUndefined();
    // 工具描述已含声明链路口径
    expect(tdd.description).toContain('runner');
    expect(tdd.description).toContain('source');
    const check = (metadata: Record<string, unknown>) =>
      validateJsonSchemaValue(t.parameters, { taskId: 't', summary: 's', metadata }, '').join('; ');
    // legacy 卡：只有 test_files（无 command/source/runner）照常通过 L1
    expect(check({ tdd: { test_files: ['a.test.ts'], test_first: true } })).toBe('');
    expect(check({ tdd: { skipped: { reason: 'doc-only' } } })).toBe('');
    // 新链三键 + executed 等自由键通过（§1.1 声明含 executed）
    expect(check({ tdd: { runner: 'go-unit', command: 'go test ./...', source: 'Makefile#test', test_files: ['a_test.go'], executed: { exit: 0 }, test_first: true } })).toBe('');
    // 类型错（command 非 string）由 L1 拦
    expect(check({ tdd: { command: ['go', 'test'] } })).toMatch(/metadata\.tdd\.command" must be a string/);
  });

  it('kanban_complete: L1 用同源 validateJsonSchemaValue 校验 delegation——字符串数字/缺键/额外键被拒，合法放行', () => {
    const tools = buildKanbanTools(svc(), () => ({ actor: 'd' as Actor }));
    const t = tools.find((x) => (x as { name?: string }).name === 'kanban_complete')! as unknown as { parameters: Parameters<typeof validateJsonSchemaValue>[0] };
    const check = (delegation: unknown) => validateJsonSchemaValue(t.parameters, { taskId: 't', summary: 's', metadata: { delegation } }, '').join('; ');
    expect(check({ packages: '2', subagents: 0 })).toMatch(/metadata\.delegation\.packages" must be an integer/);
    expect(check({ packages: 1 })).toMatch(/missing required property "metadata\.delegation\.subagents"/);
    expect(check({ packages: 1, subagents: 0, foo: 1 })).toMatch(/metadata\.delegation\.foo" is not a declared property/);
    expect(check({ packages: 1, subagents: 0, reason: '单包' })).toBe('');
    expect(validateJsonSchemaValue(t.parameters, { taskId: 't', summary: 's', metadata: { changed_files: ['a.ts'] } }, '')).toEqual([]);
  });

  it('kanban_list summary by default with limit/page and full=true for whole tasks', async () => {
    const service = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'kt-list-'))));
    const chain = await service.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
    const created: string[] = [];
    for (let i = 0; i < 23; i++) {
      const task = await service.createTask({ chainId: chain.id, title: `t${i}`, assignee: 'd', mode: 'execute' }, 'v');
      created.push(task.id);
    }
    const tools = buildKanbanTools(service, () => ({ actor: 'human' as Actor }));
    const list = tools.find((t) => (t as { name?: string }).name === 'kanban_list') as unknown as {
      execute(args: Record<string, unknown>): Promise<{
        total: number; page: number; limit: number; hasMore: boolean; tasks: Array<Record<string, unknown>>;
      }>;
    };

    const first = await list.execute({});
    expect(first.total).toBe(23);
    expect(first.limit).toBe(20);
    expect(first.page).toBe(1);
    expect(first.hasMore).toBe(true);
    expect(first.tasks).toHaveLength(20);
    expect(Object.keys(first.tasks[0]!).sort()).toEqual(['assignee', 'id', 'status', 'title', 'updated']);
    expect(first.tasks[0]!.id).toBe(created[0]);
    expect(first.tasks[0]!.updated).toEqual(expect.any(Number));

    const second = await list.execute({ page: 2 });
    expect(second.tasks).toHaveLength(3);
    expect(second.tasks[0]!.id).toBe(created[20]);
    expect(second.hasMore).toBe(false);

    const full = await list.execute({ full: true, limit: 2 });
    expect(full.tasks).toHaveLength(2);
    expect(full.tasks[0]!.id).toBe(created[0]);
    expect(full.tasks[0]).toHaveProperty('body');
  });

  it('kanban_complete returns actionable D v1 worktree_dir guidance without blocking on a missing field', async () => {
    const service = svc();
    const chain = await service.createChain({ title: 'v1 D completion', ownerSessionId: 's', workspaceDir: '/repo', checklistContractVersion: 1 }, 'human');
    const task = await service.createTask({ chainId: chain.id, title: 'D execute', assignee: 'd', mode: 'execute' }, 'v');
    await service.claimTask(task.id, 'system');
    const tools = buildKanbanTools(service, () => ({ actor: 'd' as Actor, boundTaskId: task.id }));
    const complete = tools.find((x) => (x as { name?: string }).name === 'kanban_complete')! as unknown as { execute(args: unknown): Promise<unknown> };

    await expect(complete.execute({
      taskId: task.id,
      summary: 'implementation',
      metadata: { changed_files: ['src/model.ts'], commit_hash: 'abcd1234', tdd: { test_files: ['src/model.test.ts'], test_first: true } },
    })).rejects.toThrow(/metadata\.worktree_dir.*absolute.*task body.*status unchanged/i);
    const state = await service.snapshot();
    expect(state.tasks.get(task.id)?.status).toBe('running');
    expect(state.events.some((event) => event.taskId === task.id && event.kind === 'task/blocked')).toBe(false);
  });
});
