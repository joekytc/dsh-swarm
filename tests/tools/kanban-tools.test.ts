import { tddPlanSha256 } from '../../src/domain/tdd-plan.js';
import { describe, it, expect, vi } from 'vitest';
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import { buildKanbanTools } from '../../src/tools/kanban-tools.js';
import { buildSpecCardTools } from '../../src/tools/spec-card-tools.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { canonicalDigest, type PlanBody, type PolicyBody } from '../../src/domain/execution-contract.js';
import { canonicalizeAuthorizationPath } from '../../src/dispatcher/target-repo.js';
import { approvedPolicyAdmission, persistFixtureAcceptanceDecision } from '../helpers/v2-admission-fixture.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import type { Actor } from '../../src/domain/permissions.js';
import type { KanbanEvent, Task } from '../../src/domain/types.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function svc() { return new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'kb-tool-')))); }

async function fresh() {
  const service = svc();
  const chain = await service.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
  return { service, chainId: chain.id };
}

describe('kanban tools', () => {
  it('renders a completion receipt only for the completed task', () => {
    const tool = buildKanbanTools(svc(), () => ({ actor: 'd' }))
      .find(item => item.name === 'kanban_complete')! as unknown as {
        output: { render(args: unknown, value: unknown): Array<{ text: string }> };
      };
    const args = { taskId: 'task-1', summary: 'implemented' };
    expect(tool.output.render(args, { id: 'task-1', status: 'done' })[0]!.text)
      .toContain('任务已完成：implemented');
    expect(tool.output.render({ ...args, dryRun: true }, { id: 'task-1', status: 'done' })[0]!.text)
      .not.toContain('任务已完成');
    expect(tool.output.render(args, { id: 'task-1', status: 'blocked' })[0]!.text)
      .not.toContain('任务已完成');
    expect(tool.output.render(args, { id: 'task-2', status: 'done' })[0]!.text)
      .not.toContain('任务已完成');
  });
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
  it('refuses a V2 stage create when runtime adoption is absent', async () => {
    const store = new FileEventStore(mkdtempSync(join(tmpdir(), 'kb-tool-unadopted-')));
    const chainId = 'v2-unadopted';
    const at = Date.now();
    await store.append({
      chainId, taskId: null, kind: 'chain/created', author: 'system', at,
      payload: {
        id: chainId, title: 'v2', status: 'executing', rootTaskId: null, specCardId: null,
        ownerSessionId: 'owner', workspaceDir: tmpdir(), checklistContractVersion: null,
        executionContractVersion: 2, capabilities: null, createdAt: at,
      },
    });
    const service = new KanbanService(store);
    const create = buildKanbanTools(service, () => ({ actor: 'v' }))
      .find(tool => (tool as { name?: string }).name === 'kanban_create')! as unknown as {
        execute(args: unknown, exec: { callId: string }): Promise<unknown>;
      };
    const before = service.snapshotSync().events.length;

    await expect(create.execute({
      chainId, title: 'P', assignee: 'p', mode: 'openspec',
    }, { callId: 'real-tool-call' })).rejects.toThrow(/adopt|admission/i);

    expect(service.snapshotSync().events).toHaveLength(before);
    expect([...service.snapshotSync().tasks.values()]).toHaveLength(0);
  });
  it('keeps legacy tool creation available without an execution context', async () => {
    const { service, chainId } = await fresh();
    const create = buildKanbanTools(service, () => ({ actor: 'v' }))
      .find(tool => (tool as { name?: string }).name === 'kanban_create')! as unknown as {
        execute(args: unknown): Promise<{ id: string; assignee: string }>;
      };

    const created = await create.execute({ chainId, title: 'legacy P', assignee: 'p', mode: 'openspec' });
    expect(created.assignee).toBe('p');
    expect(service.snapshotSync().tasks.get(created.id)?.title).toBe('legacy P');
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
    await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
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

  it('kanban_create no longer accepts v, so no card can be assigned to a role without a completion tool', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'kt-v-'))));
    const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
    const tools = buildKanbanTools(svc, () => ({ actor: 'v' as Actor }));
    const create = tools.find((t) => (t as { name?: string }).name === 'kanban_create') as unknown as {
      parameters: { properties: { assignee: { enum?: string[] } } };
      execute(args: unknown, exec?: unknown): Promise<unknown>;
    };
    expect(create.parameters.properties.assignee.enum).not.toContain('v');
    expect(create.parameters.properties.assignee.enum).toEqual(['p', 'w', 'd', 'pt', 'dt']);
    // Defence in depth: a direct call that bypasses schema validation is refused too.
    await expect(create.execute({
      chainId: chain.id, title: 'V card', assignee: 'v', mode: 'kb',
    }, {})).rejects.toThrow(/invalid arguments|cannot be completed/);
    expect([...svc.snapshotSync().tasks.values()].some(task => task.assignee === 'v')).toBe(false);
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

  it('TDD 卡片修订先预检、再要求人类确认，并追加审计版本', async () => {
    const service = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'tdd-card-tool-'))));
    const chain = await service.createChain({ title: 'c', ownerSessionId: 's', workspaceDir: '/repo' }, 'human');
    const plan = {
      version: 1 as const, mode: 'tdd' as const,
      existingRunner: {
        runner: 'Vitest', command: ['pnpm', 'vitest', 'run', 'tests/a.test.js'], source: 'package.json#vitest',
        testPattern: ['tests/**/*.test.js'], evidence: ['package.json#vitest'],
      },
    };
    const card = await service.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human', null, plan);
    await service.approveSpecCard(card.id, 'human');
    const revised = { ...plan, existingRunner: { ...plan.existingRunner, command: ['pnpm', 'vitest', 'run', 'tests/b.test.js'] } };
    const preflight = vi.fn(async () => ({ ok: true as const, baseline: null, scope: { kind: 'explicit-files' as const, files: ['tests/b.test.js'] }, source: { ok: true as const, path: 'package.json', anchor: 'vitest' } }));
    const ask = vi.fn(async () => ({ answers: [{ id: 'tdd-plan-approval', selected: ['取消并保持阻塞'] }] }));
    const tools = buildSpecCardTools(service, () => ({ actor: 'human' as Actor }), preflight, { ask });
    const inspect = tools.find((tool) => (tool as { name?: string }).name === 'spec_card_tdd_preflight')! as unknown as {
      execute(args: { cardId: string; tddPlan: unknown }): Promise<unknown>;
    };
    const amend = tools.find((tool) => (tool as { name?: string }).name === 'spec_card_amend_tdd_plan')! as unknown as {
      execute(args: { cardId: string; expectedRevision: number; tddPlan: unknown; reason: string; humanConfirmation?: string }): Promise<{ card: { tddPlanRevision: number } }>;
    };

    await expect(amend.execute({ cardId: card.id, expectedRevision: 0, tddPlan: revised, reason: 'scope correction' }))
      .rejects.toThrow(/declined/);
    expect((await service.snapshot()).specCards.get(card.id)?.tddPlanRevision ?? 0).toBe(0);
    ask.mockImplementation(async () => ({ answers: [{ id: 'tdd-plan-approval', selected: ['批准本次修订'] }] }));
    expect((amend as unknown as { parameters: Record<string, unknown> }).parameters).not.toHaveProperty('humanConfirmation');
    await expect(inspect.execute({ cardId: card.id, tddPlan: revised })).resolves.toMatchObject({ ok: true, scope: { files: ['tests/b.test.js'] } });
    await expect(amend.execute({
      cardId: card.id, expectedRevision: 0, tddPlan: revised,
      reason: 'correct declared test scope',
    })).resolves.toMatchObject({ card: { tddPlanRevision: 1 } });
    await expect(amend.execute({ cardId: card.id, expectedRevision: 0, tddPlan: revised, reason: 'retry' })).rejects.toThrow(/stale/);
    expect((await service.snapshot()).events.at(-1)).toMatchObject({
      kind: 'spec-card/tdd-plan-amended', author: 'human',
      payload: { reason: 'correct declared test scope', approval: { source: 'userQuestions', chainId: chain.id, specCardId: card.id, revision: 0, planSha256: expect.any(String) } },
    });
  });


  it.each(['unavailable', 'missing-ui', 'incomplete', 'scan-change', 'plan-change', 'card-change'])('rechecks scoped amendment approval: %s', async (scenario) => {
    const service = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'tdd-recheck-'))));
    const chain = await service.createChain({ title: 'c', ownerSessionId: 's', workspaceDir: '/repo' }, 'human');
    const card = await service.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human', null, { version: 1, mode: 'tdd', docsOnly: true });
    await service.approveSpecCard(card.id, 'human');
    const candidate = { version: 1 as const, mode: 'unavailable' as const, unavailable: { reason: ' offline host ', evidence: ['README.md'] } };
    const unresolved = { ok: false as const, code: 'tdd-runner-undetermined' as const, reason: 'undetermined', scan: { complete: true, outcomes: [{ path: 'package.json', status: 'absent' as const }], errors: [] } };
    const preflight = vi.fn().mockResolvedValueOnce(scenario === 'incomplete' ? { ...unresolved, code: 'tdd-scan-incomplete', scan: { ...unresolved.scan, complete: false } } : unresolved)
      .mockResolvedValueOnce(scenario === 'scan-change' ? { ...unresolved, scan: { ...unresolved.scan, outcomes: [] } } : unresolved);
    const agent = { session: { id: 'card-root' } };
    const ask = vi.fn(async (request: { agent?: unknown; signal?: AbortSignal }) => {
      if (request.agent !== agent || !request.signal) throw new Error('confirmation lost execution identity or cancellation');
      if (scenario === 'plan-change') candidate.unavailable.reason = 'different reason';
      if (scenario === 'card-change') await service.amendSpecCardTddPlan(card.id, 0, { version: 1, mode: 'unavailable', unavailable: { reason: 'another candidate', evidence: ['policy'] } }, 'concurrent approval', 'human', { approval: { source: 'userQuestions', chainId: chain.id, specCardId: card.id, revision: 0, planSha256: tddPlanSha256({ version: 1, mode: 'unavailable', unavailable: { reason: 'another candidate', evidence: ['policy'] } }) } });
      return { answers: [{ id: 'tdd-plan-approval', selected: ['批准本次修订'] }] };
    });
    const tool = buildSpecCardTools(service, () => ({ actor: 'human' as Actor }), preflight, scenario === 'missing-ui' ? undefined : { ask }).find(t => t.name === 'spec_card_amend_tdd_plan')! as unknown as { execute(args: unknown, exec: { agent: unknown; signal: AbortSignal }): Promise<unknown> };
    const result = tool.execute({ cardId: card.id, expectedRevision: 0, tddPlan: candidate, reason: 'offline approval' }, { agent, signal: new AbortController().signal });
    if (scenario === 'unavailable') await expect(result).resolves.toMatchObject({ card: { tddPlanRevision: 1 } });
    else await expect(result).rejects.toThrow();
    const events = (await service.snapshot()).events.filter(e => e.kind === 'spec-card/tdd-plan-amended');
    expect(events).toHaveLength(['unavailable', 'card-change'].includes(scenario) ? 1 : 0);
    if (scenario === 'incomplete') expect(ask).not.toHaveBeenCalled();
  });

  it('keeps the card and D task blocked when the chain changes during the second preflight', async () => {
    const service = svc();
    const chain = await service.createChain({ title: 'c', ownerSessionId: 's', workspaceDir: '/repo' }, 'human');
    const card = await service.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human', null, { version: 1, mode: 'tdd', docsOnly: true });
    await service.approveSpecCard(card.id, 'human');
    const task = await service.createTask({ chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
    await service.claimTask(task.id, 'system');
    await service.blockTask(task.id, 'tdd-plan-review-required: correct plan', 'system');
    const candidate = { version: 1 as const, mode: 'unavailable' as const, unavailable: { reason: 'offline host', evidence: ['README.md'] } };
    let calls = 0;
    const preflight = async () => {
      if (++calls === 2) await service.blockChain(chain.id, 'watchdog expired');
      return { ok: false as const, code: 'tdd-runner-undetermined' as const, reason: 'undetermined', scan: { complete: true, outcomes: [], errors: [] } };
    };
    const agent = { session: { id: 'card-root' } };
    const ask = async () => ({ answers: [{ id: 'tdd-plan-approval', selected: ['批准本次修订'] }] });
    const tool = buildSpecCardTools(service, () => ({ actor: 'human' }), preflight, { ask }).find(t => t.name === 'spec_card_amend_tdd_plan')! as unknown as { execute(args: unknown, exec: { agent: unknown; signal: AbortSignal }): Promise<unknown> };
    await expect(tool.execute({ cardId: card.id, expectedRevision: 0, tddPlan: candidate, reason: 'correct plan', resumeTaskId: task.id }, { agent, signal: new AbortController().signal })).rejects.toThrow(/context.*changed|executing chain/);
    expect(calls).toBe(2);
    const state = await service.snapshot();
    expect(state.chains.get(chain.id)?.status).toBe('blocked');
    expect(state.tasks.get(task.id)?.status).toBe('blocked');
    expect(state.specCards.get(card.id)?.tddPlanRevision ?? 0).toBe(0);
    expect(state.events.filter(e => ['spec-card/tdd-plan-amended', 'task/unblocked'].includes(e.kind))).toHaveLength(0);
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

  // 新旧语义对照（总计划 v1.1 T12 Interfaces 行）：
  //   旧形状 = { packages: integer, subagents: integer, reason?: string }（v1 派工规模计数留痕）
  //   新形状 = { packages: Package[], attempts: Attempt[], recovery: Recovery, takeover: Takeover }
  // T12 明确「Produces D delivery 中的 `delegation: { packages, attempts, recovery, takeover }`」，
  // 且全文检索 `subagents` 在总计划中 0 次命中。旧形状保留在 v1 链，由 executionContractVersion 分流；
  // 工具层在 v2 链上必须放行新形状，否则 D 按正式合同交付会在工具边界被拒。
  it('kanban_complete: L1 schema 声明 metadata.delegation 为 T12 形状（packages/attempts/recovery/takeover）', () => {
    const tools = buildKanbanTools(svc(), () => ({ actor: 'd' as Actor }));
    const t = tools.find((x) => (x as { name?: string }).name === 'kanban_complete')! as unknown as {
      parameters: { properties: { metadata: { properties: { delegation: {
        additionalProperties?: boolean; required?: string[]; description?: string;
        properties: Record<string, { type?: string; required?: boolean; items?: { properties?: Record<string, unknown> } }>;
      } } } } };
    };
    const delegation = t.parameters.properties.metadata.properties.delegation;
    expect(delegation).toBeDefined();
    expect(delegation.additionalProperties).toBe(false);
    // DSL 的 property 级 `required: true` 在 dsh-tools 编译期收敛为对象级 required 数组
    // （runSchemaCompiler property-map-tail），故此处按编译产物断言必填键。
    expect(delegation.required).toEqual(expect.arrayContaining(['packages', 'attempts', 'recovery', 'takeover']));
    expect(delegation.required).toHaveLength(4);
    expect(delegation.properties.packages.type).toBe('array');
    expect(delegation.properties.attempts.type).toBe('array');
    expect(delegation.properties.recovery.type).toBe('object');
    expect(delegation.properties.takeover.type).toBe('object');
    // 旧形状的键不再出现在 v2 工具 schema 上（否则两套形状同时为真）。
    expect(delegation.properties.subagents).toBeUndefined();
    expect(delegation.properties.reason).toBeUndefined();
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

  // 新旧语义对照：旧形状 { packages: integer, subagents: integer, reason? } 改为总计划 v1.1 T12 的
  // { packages: Package[], attempts: Attempt[], recovery: Recovery, takeover: Takeover }。
  // 断言强度不减：类型错/缺键/额外键仍被拒，且旧形状现在被明确拒绝（两套形状不得同时为真）。
  it('kanban_complete: L1 用同源 validateJsonSchemaValue 校验 delegation（T12 形状）——类型错/缺键/额外键被拒，合法放行', () => {
    const tools = buildKanbanTools(svc(), () => ({ actor: 'd' as Actor }));
    const t = tools.find((x) => (x as { name?: string }).name === 'kanban_complete')! as unknown as { parameters: Parameters<typeof validateJsonSchemaValue>[0] };
    const check = (delegation: unknown) => validateJsonSchemaValue(t.parameters, { taskId: 't', summary: 's', metadata: { delegation } }, '').join('; ');
    const valid = {
      packages: [{ id: 'package-a', itemIds: ['item-a'], dependsOn: [], basisRefs: ['boundary-a'] }],
      attempts: [],
      recovery: { status: 'not-required', basisRefs: [], evidenceRefs: [], supportedEffort: null },
      takeover: { status: 'not-taken-over', packageIds: [], evidenceRefs: [], preservedChangeRefs: [] },
    };
    expect(check({ ...valid, packages: '2' })).toMatch(/metadata\.delegation\.packages" must be an array/);
    expect(check({ ...valid, attempts: undefined })).toMatch(/missing required property "metadata\.delegation\.attempts"/);
    expect(check({ ...valid, foo: 1 })).toMatch(/metadata\.delegation\.foo" is not a declared property/);
    // 旧形状的键不再被放行：subagents/reason 不是声明属性。
    expect(check({ packages: 1, subagents: 0 })).toMatch(/metadata\.delegation\.subagents" is not a declared property/);
    expect(check(valid)).toBe('');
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

describe('kanban_create assembles the D target bindings from the approved chain', () => {
  async function v2Chain(service: KanbanService, repo: string) {
    const policyBody: PolicyBody = {
      repo: { repoDir: repo, commonGitDir: null, baselineSha: null, targetBranch: 'main' },
      targets: [{ id: 'target-a', text: 'Preserve behavior', mandatory: true }],
      runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
      verificationRequirements: [{ targetId: 'target-a', layer: 'unit', method: 'automated', gapId: null }],
      exactFiles: [], gaps: [], featurePushRequired: false,
    };
    const policyRef = { id: 'policy-a', revision: 1, digest: canonicalDigest(policyBody) };
    const policy = { ref: policyRef, body: policyBody, previous: null, sourceRefs: ['approval-a'] };
    const approval = {
      id: 'approval-a', requestId: 'approval-request-a', candidateDigest: policyRef.digest,
      context: { kind: 'planning' as const, sessionId: 'owner', repoDir: repo },
      decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 1,
    };
    const artifacts = new MemoryExecutionArtifacts();
    service.setContractArtifactStore(artifacts);
    const admitted = approvedPolicyAdmission(policy, approval);
    await persistFixtureAcceptanceDecision(service, admitted.v2Admission, artifacts);
    return service.createChain({
      title: 'v2 D target', ownerSessionId: 'owner', workspaceDir: repo,
      executionContractVersion: 2,
      v2Admission: admitted.v2Admission,
      approvedPolicy: admitted.approvedPolicy,
    }, 'human');
  }


  /**
   * The orchestration round a V stage card is created under.
   *
   * The d phase needs its canonical w2 parent to be a completed delivery, so
   * the helper materializes that parent first.
   */
  async function prepareDPhase(service: KanbanService, chainId: string): Promise<void> {
    const state = service.snapshotSync();
    const active = state.contracts?.active.get(chainId);
    if (active?.planRef) return;
    if (!active) throw new Error('D phase fixture requires the approved V2 policy');
    const policy = state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`);
    if (!policy) throw new Error('D phase fixture policy is unavailable');
    const p: Task = {
      id: 'p-d-phase', chainId, title: 'P', body: '', assignee: 'p', status: 'todo', mode: 'openspec',
      priority: 1, parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [],
      sessionId: 'kbn-p-d-phase', reworkOfTaskId: null, resumeSessionId: null,
      reviewAttempt: 0, reviewStatus: 'not-required', capabilities: null,
    };
    const store = (service as unknown as { store: FileEventStore<KanbanEvent> }).store;
    const at = Date.now();
    const item = {
      id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a'], method: 'automated' as const,
      layer: 'unit', runner: 'vitest', argv: ['npx', 'vitest', 'run', 'tests/a.test.ts'], cwd: '.',
      sourceRefs: ['package.json#scripts.test'], selection: { kind: 'files' as const, values: ['tests/a.test.ts'] },
      expectedAssertions: ['preserves behavior'], evidenceRequirements: ['stdout and stderr'], gapId: null,
    };
    const planBody: PlanBody = {
      policyRef: active.policyRef, items: [item], constraintEvidence: [], artifactRefs: [], bootstrap: [], dependencies: [],
    };
    const plan = { ref: { id: 'plan-d-phase', revision: 1, digest: canonicalDigest(planBody) },
      body: planBody, previous: null, sourceRefs: ['package.json#scripts.test'] };
    const w2: Task = {
      id: 'w2-d-phase', chainId, title: 'W2', body: '', assignee: 'w', status: 'todo', mode: 'kb',
      priority: 1, parents: [p.id], children: [], createdBy: 'v', attempts: 0, heartbeats: [],
      sessionId: 'kbn-w2-d-phase', reworkOfTaskId: null, resumeSessionId: null,
      reviewAttempt: 0, reviewStatus: 'not-required', capabilities: null,
    };
    await store.append({ chainId, taskId: p.id, kind: 'task/created', author: 'v', at, payload: { ...p } });
    await store.append({ chainId, taskId: p.id, kind: 'task/claimed', author: 'system', at: at + 1, payload: {} });
    await store.append({ chainId, taskId: p.id, kind: 'task/completed', author: 'p', at: at + 2,
      payload: { summary: 'plan ready', metadata: { pt_decision: { needed: false } }, completedAt: at + 2 } });
    await store.append({ chainId, taskId: p.id, kind: 'contract/plan-proposed', author: 'system', at: at + 3,
      payload: { chainId, plan, producerTaskId: p.id } });
    await store.append({ chainId, taskId: null, kind: 'contract/plan-adopted', author: 'system', at: at + 4,
      payload: { chainId, planRef: plan.ref, expectedPolicyRef: active.policyRef, expectedPlanRef: null,
        basisRefs: ['pt-not-needed'], budgetSnapshot: { 'obligation-a': 5 },
        obligationBindings: [{ itemId: item.id, obligationIds: item.obligationIds, basisRefs: ['approved-target'] }] } });
    await store.append({ chainId, taskId: w2.id, kind: 'task/created', author: 'v', at: at + 5, payload: { ...w2 } });
    await store.append({ chainId, taskId: w2.id, kind: 'task/claimed', author: 'system', at: at + 6, payload: {} });
    await store.append({ chainId, taskId: w2.id, kind: 'task/completed', author: 'w', at: at + 7,
      payload: { summary: 'plan published', metadata: { page_path: 'docs/plan.md' }, completedAt: at + 7 } });
    await service.snapshot();
  }

  async function openPhaseRound(service: KanbanService, chainId: string, phase: 'p' | 'pt' | 'w2' | 'd' | 'dt' | 'w3') {
    if (phase === 'd') await prepareDPhase(service, chainId);
    const target = { kind: 'orchestration' as const, chainId, phase };
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    return identity;
  }

  function hostExec(identity: { sessionId: string }, callId: string) {
    return { callId, agent: { session: { header: { id: identity.sessionId } } } };
  }

  async function pPhaseFixture() {
    const dir = mkdtempSync(join(tmpdir(), 'kb-tool-p-phase-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    const chain = await v2Chain(service, mkdtempSync(join(tmpdir(), 'kb-tool-p-repo-')));
    const card = await service.createSpecCard(chain.id, {
      problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
    }, 'human');
    await service.approveSpecCard(card.id, 'human');
    const identity = await openPhaseRound(service, chain.id, 'p');
    const create = buildKanbanTools(service, () => ({ actor: 'v' }))
      .find(tool => (tool as { name?: string }).name === 'kanban_create')! as unknown as {
        execute(args: unknown, exec?: { callId?: string; agent?: { session: { header: { id: string } } } }): Promise<{ id: string; body: string }>;
      };
    const exec = { callId: 'p-call', agent: { session: { header: { id: identity.sessionId } } } };
    return { service, chainId: chain.id, identity, create, exec, dir };
  }

  it('keeps the requested P card body at the phase creation boundary', async () => {
    const { chainId, create, exec } = await pPhaseFixture();
    const card = await create.execute({ chainId, title: 'P', assignee: 'p', mode: 'openspec', body: 'plan this work' }, exec);
    expect(card.body).toBe('plan this work');
  });

  it('returns the same P card on an exact tool replay', async () => {
    const { service, chainId, create, exec } = await pPhaseFixture();
    const args = { chainId, title: 'P', assignee: 'p', mode: 'openspec', body: 'plan this work' };

    const first = await create.execute(args, exec);
    const before = service.snapshotSync().events.length;
    const replay = await create.execute(args, exec);

    expect(replay.id).toBe(first.id);
    expect(service.snapshotSync().events).toHaveLength(before);
  });

  it('replays the original tool request after settlement and service reconstruction', async () => {
    const { service, chainId, identity, create, exec, dir } = await pPhaseFixture();
    const args = { chainId, title: 'P', assignee: 'p', mode: 'openspec', body: 'plan this work' };
    const first = await create.execute(args, exec);
    await service.settleRuntimeAttempt(identity, 'success');
    const restarted = new KanbanService(new FileEventStore(dir));
    const replayCreate = buildKanbanTools(restarted, () => ({ actor: 'v' }))
      .find(tool => (tool as { name?: string }).name === 'kanban_create')! as unknown as typeof create;
    const before = restarted.snapshotSync().events.length;

    const replay = await replayCreate.execute(args, exec);
    expect(replay.id).toBe(first.id);
    expect(restarted.snapshotSync().events).toHaveLength(before);
  });

  it.each([
    { assignee: 'w', mode: 'kb' },
    { assignee: 'p', mode: 'file' },
    { assignee: 'p', mode: 'openspec', parents: ['foreign-parent'] },
  ])('refuses a request that differs from the issued P stage: $assignee/$mode', async input => {
    const { service, chainId, create, exec } = await pPhaseFixture();
    const before = service.snapshotSync().events.length;

    await expect(create.execute({ chainId, title: 'P', ...input }, exec)).rejects.toThrow(/phase|admission|parent/i);
    expect(service.snapshotSync().events).toHaveLength(before);
    expect([...service.snapshotSync().tasks.values()]).toHaveLength(0);
  });

  it('refuses a V call from a different session even when the requested chain is active', async () => {
    const { service, chainId, create, exec } = await pPhaseFixture();
    const before = service.snapshotSync().events.length;

    await expect(create.execute({ chainId, title: 'P', assignee: 'p', mode: 'openspec' }, {
      ...exec, agent: { session: { header: { id: 'kbn-v-another-chain' } } },
    })).rejects.toThrow(/session|identity/i);
    expect(service.snapshotSync().events).toHaveLength(before);
  });

  it('refuses an active V2 phase when the host call identity is missing', async () => {
    const { service, chainId, create, exec } = await pPhaseFixture();
    const before = service.snapshotSync().events.length;

    await expect(create.execute({ chainId, title: 'P', assignee: 'p', mode: 'openspec' }, {
      agent: exec.agent,
    })).rejects.toThrow(/callId|identity/i);
    expect(service.snapshotSync().events).toHaveLength(before);
  });

  it('refuses a new stage request after its orchestration attempt settled', async () => {
    const { service, chainId, identity, create, exec } = await pPhaseFixture();
    await service.settleRuntimeAttempt(identity, 'cancelled');
    const before = service.snapshotSync().events.length;

    await expect(create.execute({ chainId, title: 'P', assignee: 'p', mode: 'openspec' }, exec))
      .rejects.toThrow(/session|round|active/i);
    expect(service.snapshotSync().events).toHaveLength(before);
  });

  it('refuses to infer a stage from multiple active orchestration phases', async () => {
    const { service, chainId, create, exec } = await pPhaseFixture();
    await openPhaseRound(service, chainId, 'd');
    const before = service.snapshotSync().events.length;

    await expect(create.execute({ chainId, title: 'P', assignee: 'p', mode: 'openspec' }, exec))
      .rejects.toThrow(/ambiguous/i);
    expect(service.snapshotSync().events).toHaveLength(before);
  });

  it('writes TARGET_REPO and TARGET_BRANCH into a v2 D card instead of asking the model to copy them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-tool-target-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    const repo = mkdtempSync(join(tmpdir(), 'kb-tool-repo-'));
    const chain = await v2Chain(service, repo);
    const card = await service.createSpecCard(chain.id, {
      problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
    }, 'human');
    await service.addSpecCardAttachment(card.id, {
      name: 'repo', kind: 'file-prefetch', ref: repo,
    }, 'human');
    await service.approveSpecCard(card.id, 'human');

    const tools = buildKanbanTools(service, () => ({ actor: 'v' as Actor }));
    const create = tools.find((t) => (t as { name?: string }).name === 'kanban_create')! as unknown as {
      execute(args: unknown, exec?: { callId?: string }): Promise<{ id: string }>;
    };
    const identity = await openPhaseRound(service, chain.id, 'd');
    const created = await create.execute({
      chainId: chain.id, title: 'D execute', assignee: 'd', mode: 'execute', body: 'implement the plan',
    }, hostExec(identity, 'call-d-1'));
    const state = await service.snapshot();
    const body = state.tasks.get(created.id)!.body;
    // The injected path is canonicalized exactly like the binding validation does.
    expect(body).toContain('TARGET_REPO=' + canonicalizeAuthorizationPath(repo));
    expect(body).toContain('TARGET_BRANCH=main');
    expect(body).toContain('implement the plan');
    expect(new KanbanService(new FileEventStore(dir)).snapshotSync().tasks.get(created.id)?.body).toBe(body);
  });

  it('leaves an existing TARGET_REPO marker to the binding validation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-tool-target2-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    const repo = mkdtempSync(join(tmpdir(), 'kb-tool-repo2-'));
    const other = mkdtempSync(join(tmpdir(), 'kb-tool-other-'));
    const chain = await v2Chain(service, repo);
    const card = await service.createSpecCard(chain.id, {
      problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
    }, 'human');
    await service.addSpecCardAttachment(card.id, {
      name: 'repo', kind: 'file-prefetch', ref: repo,
    }, 'human');
    await service.approveSpecCard(card.id, 'human');

    const tools = buildKanbanTools(service, () => ({ actor: 'v' as Actor }));
    const create = tools.find((t) => (t as { name?: string }).name === 'kanban_create')! as unknown as {
      execute(args: unknown, exec?: { callId?: string }): Promise<{ id: string }>;
    };
    const identity = await openPhaseRound(service, chain.id, 'd');
    const created = await create.execute({
      chainId: chain.id, title: 'D execute', assignee: 'd', mode: 'execute',
      body: 'TARGET_REPO=' + other,
    }, hostExec(identity, 'call-d-1'));
    const state = await service.snapshot();
    const body = state.tasks.get(created.id)!.body;
    // The body is not rewritten: the marker validation downstream decides whether
    // it matches the approved binding.
    expect(body).toContain('TARGET_REPO=' + other);
    expect(body).not.toContain('TARGET_REPO=' + repo);
  });

  it('binds TARGET_BRANCH to the approved policy even when the spec card declares another branch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-tool-target3-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    const repo = mkdtempSync(join(tmpdir(), 'kb-tool-repo3-'));
    const chain = await v2Chain(service, repo);
    // The approved policy is the execution contract's only target-branch authority
    // (RepoBinding in the master plan). The spec card field is a planning-era
    // value that may drift after approval, so it must not become a second source.
    const card = await service.createSpecCard(chain.id, {
      problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
    }, 'human', 'drifted-branch');
    await service.addSpecCardAttachment(card.id, {
      name: 'repo', kind: 'file-prefetch', ref: repo,
    }, 'human');
    await service.approveSpecCard(card.id, 'human');

    const tools = buildKanbanTools(service, () => ({ actor: 'v' as Actor }));
    const create = tools.find((t) => (t as { name?: string }).name === 'kanban_create')! as unknown as {
      execute(args: unknown, exec?: { callId?: string }): Promise<{ id: string }>;
    };
    const identity = await openPhaseRound(service, chain.id, 'd');
    const created = await create.execute({
      chainId: chain.id, title: 'D execute', assignee: 'd', mode: 'execute', body: 'implement the plan',
    }, hostExec(identity, 'call-d-1'));
    const state = await service.snapshot();
    const body = state.tasks.get(created.id)!.body;
    expect(body).toContain('TARGET_BRANCH=main');
    expect(body).not.toContain('TARGET_BRANCH=drifted-branch');
  });

  it('injects GREENFIELD=1 into a v2 D card only when the approved spec card declares greenfield', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-tool-greenfield-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    const repo = mkdtempSync(join(tmpdir(), 'kb-tool-greenfield-repo-'));
    const chain = await v2Chain(service, repo);
    const card = await service.createSpecCard(chain.id, {
      problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
    }, 'human', 'main', null, null, undefined, true);
    await service.addSpecCardAttachment(card.id, {
      name: 'repo', kind: 'file-prefetch', ref: repo,
    }, 'human');
    await service.approveSpecCard(card.id, 'human');

    const tools = buildKanbanTools(service, () => ({ actor: 'v' as Actor }));
    const create = tools.find((t) => (t as { name?: string }).name === 'kanban_create')! as unknown as {
      execute(args: unknown, exec?: { callId?: string }): Promise<{ id: string }>;
    };
    const identity = await openPhaseRound(service, chain.id, 'd');
    const created = await create.execute({
      chainId: chain.id, title: 'D execute', assignee: 'd', mode: 'execute', body: 'implement the plan',
    }, hostExec(identity, 'call-d-1'));
    const state = await service.snapshot();
    const body = state.tasks.get(created.id)!.body;
    // merge-gate consumes GREENFIELD=1 to establish the first merge baseline.
    // The marker must come from the approved planning fact, not from the model.
    expect(body).toContain('GREENFIELD=1');
  });

  it('does not inject GREENFIELD=1 when the approved spec card is not greenfield', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-tool-nongreenfield-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    const repo = mkdtempSync(join(tmpdir(), 'kb-tool-nongreenfield-repo-'));
    const chain = await v2Chain(service, repo);
    const card = await service.createSpecCard(chain.id, {
      problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
    }, 'human', 'main');
    await service.addSpecCardAttachment(card.id, {
      name: 'repo', kind: 'file-prefetch', ref: repo,
    }, 'human');
    await service.approveSpecCard(card.id, 'human');

    const tools = buildKanbanTools(service, () => ({ actor: 'v' as Actor }));
    const create = tools.find((t) => (t as { name?: string }).name === 'kanban_create')! as unknown as {
      execute(args: unknown, exec?: { callId?: string }): Promise<{ id: string }>;
    };
    const identity = await openPhaseRound(service, chain.id, 'd');
    const created = await create.execute({
      chainId: chain.id, title: 'D execute', assignee: 'd', mode: 'execute', body: 'implement the plan',
    }, hostExec(identity, 'call-d-1'));
    const state = await service.snapshot();
    const body = state.tasks.get(created.id)!.body;
    expect(body).not.toContain('GREENFIELD=1');
  });

  it('still injects the approved greenfield fact when the body already carries TARGET_REPO', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-tool-greenfield2-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    const repo = mkdtempSync(join(tmpdir(), 'kb-tool-greenfield2-repo-'));
    const chain = await v2Chain(service, repo);
    const card = await service.createSpecCard(chain.id, {
      problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
    }, 'human', 'main', null, null, undefined, true);
    await service.addSpecCardAttachment(card.id, {
      name: 'repo', kind: 'file-prefetch', ref: repo,
    }, 'human');
    await service.approveSpecCard(card.id, 'human');

    const tools = buildKanbanTools(service, () => ({ actor: 'v' as Actor }));
    const create = tools.find((t) => (t as { name?: string }).name === 'kanban_create')! as unknown as {
      execute(args: unknown, exec?: { callId?: string }): Promise<{ id: string }>;
    };
    const identity = await openPhaseRound(service, chain.id, 'd');
    const created = await create.execute({
      chainId: chain.id, title: 'D execute', assignee: 'd', mode: 'execute',
      body: `TARGET_REPO=${canonicalizeAuthorizationPath(repo)}`,
    }, hostExec(identity, 'call-d-1'));
    const state = await service.snapshot();
    const body = state.tasks.get(created.id)!.body;
    // The approved greenfield fact must reach the D card even when the model
    // supplied the repository marker itself; the marker stays untouched.
    expect(body).toContain('GREENFIELD=1');
    expect(body.match(/TARGET_REPO=/g)).toHaveLength(1);
    expect(body).toContain('TARGET_BRANCH=main');
  });

  it('refuses to create a v2 D card whose body declares a target branch other than the approved policy', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-tool-conflicting-branch-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    const repo = mkdtempSync(join(tmpdir(), 'kb-tool-conflicting-repo-'));
    const chain = await v2Chain(service, repo);
    const card = await service.createSpecCard(chain.id, {
      problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
    }, 'human', 'main');
    await service.addSpecCardAttachment(card.id, {
      name: 'repo', kind: 'file-prefetch', ref: repo,
    }, 'human');
    await service.approveSpecCard(card.id, 'human');

    const tools = buildKanbanTools(service, () => ({ actor: 'v' as Actor }));
    const create = tools.find((t) => (t as { name?: string }).name === 'kanban_create')! as unknown as {
      execute(args: unknown, exec?: { callId?: string }): Promise<{ id: string }>;
    };
    // The body marker conflicts with the only approved branch authority.
    await expect(create.execute({
      chainId: chain.id, title: 'D execute', assignee: 'd', mode: 'execute',
      body: `TARGET_REPO=${canonicalizeAuthorizationPath(repo)}\nTARGET_BRANCH=other-branch`,
    })).rejects.toThrow(/target branch/i);
    const state = await service.snapshot();
    expect([...state.tasks.values()].filter(task => task.assignee === 'd')).toEqual([]);
  });

  it('refuses to create a v2 D card whose body carries a branch while no approved policy branch exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-tool-no-policy-branch-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    const repo = mkdtempSync(join(tmpdir(), 'kb-tool-no-policy-repo-'));
    const chain = await v2Chain(service, repo);
    const card = await service.createSpecCard(chain.id, {
      problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
    }, 'human', 'main');
    await service.addSpecCardAttachment(card.id, {
      name: 'repo', kind: 'file-prefetch', ref: repo,
    }, 'human');
    await service.approveSpecCard(card.id, 'human');
    // A real v2 chain always has an active policy, so the missing-authority
    // case is expressed through the snapshot the tool reads.
    const withoutPolicy = service.snapshotSync();
    withoutPolicy.contracts!.active.delete(chain.id);
    vi.spyOn(service, 'snapshot').mockResolvedValue(withoutPolicy);

    const tools = buildKanbanTools(service, () => ({ actor: 'v' as Actor }));
    const create = tools.find((t) => (t as { name?: string }).name === 'kanban_create')! as unknown as {
      execute(args: unknown, exec?: { callId?: string }): Promise<{ id: string }>;
    };
    await expect(create.execute({
      chainId: chain.id, title: 'D execute', assignee: 'd', mode: 'execute',
      body: `TARGET_REPO=${canonicalizeAuthorizationPath(repo)}\nTARGET_BRANCH=body-main`,
    })).rejects.toThrow(/target branch/i);
    const state = await service.snapshot();
    expect([...state.tasks.values()].filter(task => task.assignee === 'd')).toEqual([]);
  });

  it('refuses to create a v2 D card whose body declares the target branch twice', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-tool-duplicate-branch-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    const repo = mkdtempSync(join(tmpdir(), 'kb-tool-duplicate-repo-'));
    const chain = await v2Chain(service, repo);
    const card = await service.createSpecCard(chain.id, {
      problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
    }, 'human', 'main');
    await service.addSpecCardAttachment(card.id, {
      name: 'repo', kind: 'file-prefetch', ref: repo,
    }, 'human');
    await service.approveSpecCard(card.id, 'human');

    const tools = buildKanbanTools(service, () => ({ actor: 'v' as Actor }));
    const create = tools.find((t) => (t as { name?: string }).name === 'kanban_create')! as unknown as {
      execute(args: unknown, exec?: { callId?: string }): Promise<{ id: string }>;
    };
    // Two branch declarations: the first matches the approved branch, the second
    // conflicts. A single-match check would let the conflicting one survive.
    await expect(create.execute({
      chainId: chain.id, title: 'D execute', assignee: 'd', mode: 'execute',
      body: `TARGET_REPO=${canonicalizeAuthorizationPath(repo)}\nTARGET_BRANCH=main\nTARGET_BRANCH=other-branch`,
    })).rejects.toThrow(/target branch/i);
    const state = await service.snapshot();
    expect([...state.tasks.values()].filter(task => task.assignee === 'd')).toEqual([]);
  });

  it('refuses a v2 D card with conflicting branch declarations even when the repository is not approved yet', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-tool-unapproved-repo-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    const repo = mkdtempSync(join(tmpdir(), 'kb-tool-unapproved-repo-dir-'));
    const chain = await v2Chain(service, repo);
    // The spec card is still a draft: the repository binding is not authorized yet.
    const card = await service.createSpecCard(chain.id, {
      problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
    }, 'human', 'main');
    await service.addSpecCardAttachment(card.id, {
      name: 'repo', kind: 'file-prefetch', ref: repo,
    }, 'human');

    const tools = buildKanbanTools(service, () => ({ actor: 'v' as Actor }));
    const create = tools.find((t) => (t as { name?: string }).name === 'kanban_create')! as unknown as {
      execute(args: unknown, exec?: { callId?: string }): Promise<{ id: string }>;
    };
    // The branch declarations are checked even though the repository binding is
    // not resolved yet — an early return must not let them through.
    await expect(create.execute({
      chainId: chain.id, title: 'D execute', assignee: 'd', mode: 'execute',
      body: `TARGET_REPO=${canonicalizeAuthorizationPath(repo)}\nTARGET_BRANCH=main\nTARGET_BRANCH=other-branch`,
    })).rejects.toThrow(/target branch/i);
    const state = await service.snapshot();
    expect([...state.tasks.values()].filter(task => task.assignee === 'd')).toEqual([]);
  });

  it('refuses a v2 D card that declares an empty target branch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-tool-empty-branch-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    const repo = mkdtempSync(join(tmpdir(), 'kb-tool-empty-branch-repo-'));
    const chain = await v2Chain(service, repo);
    const card = await service.createSpecCard(chain.id, {
      problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
    }, 'human', 'main');
    await service.addSpecCardAttachment(card.id, {
      name: 'repo', kind: 'file-prefetch', ref: repo,
    }, 'human');
    await service.approveSpecCard(card.id, 'human');

    const tools = buildKanbanTools(service, () => ({ actor: 'v' as Actor }));
    const create = tools.find((t) => (t as { name?: string }).name === 'kanban_create')! as unknown as {
      execute(args: unknown, exec?: { callId?: string }): Promise<{ id: string }>;
    };
    await expect(create.execute({
      chainId: chain.id, title: 'D execute', assignee: 'd', mode: 'execute',
      body: `TARGET_REPO=${canonicalizeAuthorizationPath(repo)}\nTARGET_BRANCH=`,
    })).rejects.toThrow(/target branch/i);
    const state = await service.snapshot();
    expect([...state.tasks.values()].filter(task => task.assignee === 'd')).toEqual([]);
  });
});
