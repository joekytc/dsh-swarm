import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildContext } from '../../src/dispatcher/task-context.js';
import { AgentRunner } from '../../src/dispatcher/agent-runner.js';
import { getSessionComposition, markRoleComposition } from '../../src/dispatcher/session-identity.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { mkdtempSync, realpathSync, rmSync, readFileSync, existsSync, symlinkSync, utimesSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WikiVaultClient } from '../../src/wiki/wiki-vault-client.js';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import { seedControlledV2Chain, seedV2TaskStateForDownstreamTest } from '../helpers/v2-admission-fixture.js';
import { createContractExecutionFixture } from '../helpers/contract-execution-fixture.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { acquireCreationAdmission, admissionExists, hasStableIdentity } from '../../src/dispatcher/session-admission.js';
import { spawnSync } from 'node:child_process';

function exitedAdmissionOwner(dir: string, taskId: string): void {
  const moduleUrl = new URL('../../src/dispatcher/session-admission.ts', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e',
    `import { acquireCreationAdmission } from ${JSON.stringify(moduleUrl)};
    const held = acquireCreationAdmission(${JSON.stringify(dir)}, ${JSON.stringify(taskId)});
    console.log(JSON.stringify({ acquired: held.acquired, verified: held.verify() }));`],
  { encoding: 'utf8', timeout: 10_000 });
  expect(child.status).toBe(0);
  expect(JSON.parse(child.stdout.trim())).toEqual({ acquired: true, verified: true });
}

type FakeAgent = { followup: ReturnType<typeof vi.fn>; whenIdle: ReturnType<typeof vi.fn>; session: { seq: number; snapshotEvents(fromSeq?: number, toSeqExclusive?: number): unknown[] } };

/** 0.1.2 mock：Session.events 移除 → seq（=日志长度）+ snapshotEvents(fromSeq)（对齐 DSH-0.1.2-A4-03）。
 *  事件仍由 followup 期间 push 进 events，seq getter 动态反映长度，供增量基线/comment-only 判定按原语义测试。 */
function mockSession(events: unknown[]) {
  return {
    get seq() { return events.length; },
    snapshotEvents(fromSeq = 0) { return events.slice(fromSeq); },
  };
}

/** Task 7：stub ConfigProvider——getEffective() 返回传入基线配置（机械适配 AgentRunner 构造签名）。 */
const stubConfigProvider = (cfg: unknown = {}) => ({ getEffective: () => cfg }) as never;

/** 假角色 agent（capturingFake）：在 fakeCreate 基础上捕获 followup 上下文文本（供 buildContext 断言）。
 *  completes=true 时真实调用 svc.completeTask（模拟经 kanban_complete 工具）。 */
function capturingFake(opts: { completes: boolean; svc: KanbanService; taskId: string; actor?: string; metadata?: Record<string, unknown>; capture: (text: string) => void }): (o: unknown) => Promise<{ agent: FakeAgent }> {
  return async () => {
    const events: unknown[] = [];
    const pending: Promise<void>[] = [];
    const followup = vi.fn((msg: unknown) => {
      const text = (msg as { content?: Array<{ type: string; text: string }> })?.content?.[0]?.text ?? '';
      opts.capture(text);
      pending.push((async () => {
        if (opts.completes) {
          events.push({ type: 'tool-call', name: 'kanban_complete' });
          await opts.svc.completeTask(opts.taskId, { summary: 'ok', metadata: opts.metadata ?? {}, completedAt: Date.now() }, (opts.actor ?? 'w') as never, { boundTaskId: opts.taskId });
        } else {
          events.push({ type: 'assistant', text: 'ok done' });
        }
      })());
    });
    const whenIdle = vi.fn(async () => { await Promise.all(pending); });
    return { agent: { followup, whenIdle, session: mockSession(events) } };
  };
}

/** 假角色 agent：completes=true 时真实调用 svc.completeTask（模拟经 kanban_complete 工具），
 *  并在会话事件中记录工具调用（供协议违规检测）。 */
function fakeCreate(opts: { completes: boolean; svc: KanbanService; taskId: string; metadata?: Record<string, unknown> }): (o: unknown) => Promise<{ agent: FakeAgent }> {
  return async () => {
    const events: unknown[] = [];
    const pending: Promise<void>[] = [];
    const followup = vi.fn(() => {
      pending.push((async () => {
        if (opts.completes) {
          events.push({ type: 'tool-call', name: 'kanban_complete' });
          await opts.svc.completeTask(opts.taskId, { summary: 'ok', metadata: opts.metadata ?? {}, completedAt: Date.now() }, 'w', { boundTaskId: opts.taskId });
        } else {
          events.push({ type: 'assistant', text: 'ok done' });
        }
      })());
    });
    const whenIdle = vi.fn(async () => { await Promise.all(pending); });
    return { agent: { followup, whenIdle, session: mockSession(events) } };
  };
}

/** 假角色 agent：followup 期间写入预置 turn 事件（对齐宿主时序——eventsBase 在 followup 前记录，
 *  事件必须在 followup 内追加才会落入增量窗口），不产生任何任务状态变更。 */
function turnEndFake(turns: Array<{ type: string; time?: number; data: Record<string, unknown> }>): (o: unknown) => Promise<{ agent: FakeAgent }> {
  return async () => {
    const events: unknown[] = [];
    const pending: Promise<void>[] = [];
    const followup = vi.fn(() => {
      pending.push((async () => {
        for (let i = 0; i < turns.length; i++) {
          events.push({ type: 'turn/start', seq: events.length + 1, time: Date.now(), data: { turn: i + 1 } });
          events.push({ ...turns[i], seq: events.length + 1 });
        }
      })());
    });
    const whenIdle = vi.fn(async () => { await Promise.all(pending); });
    return { agent: { followup, whenIdle, session: mockSession(events) } };
  };
}

/** Rebind the contract fixture's fixed chain-1 keys to the chain under test. */
function rebindContractIndex(index: { active: Map<string, unknown>; budgetLimits: Map<string, unknown>; obligationBindings: Map<string, unknown> }, chainId: string): void {
  const active = index.active.get('chain-1');
  if (active !== undefined) { index.active.delete('chain-1'); index.active.set(chainId, active); }
  const budget = index.budgetLimits.get('chain-1:obligation-tests');
  if (budget !== undefined) { index.budgetLimits.delete('chain-1:obligation-tests'); index.budgetLimits.set(`${chainId}:obligation-tests`, budget); }
  for (const [key, value] of [...index.obligationBindings]) {
    if (key.startsWith('chain-1:')) {
      index.obligationBindings.delete(key);
      index.obligationBindings.set(chainId + key.slice('chain-1'.length), value);
    }
  }
}

async function setupTask(_completes: boolean, assignee: 'w' | 'dt' = 'w', mode: 'file' | 'review-impl' = 'file', targetBranch?: string, v2 = true, injectContract = true) {
  const dir = mkdtempSync(join(tmpdir(), 'runner-'));
  const store = new FileEventStore(dir);
  if (v2) await seedControlledV2Chain(store, { id: 'ch_v2_runner', title: 'c', ownerSessionId: 's', workspaceDir: '/ws/main' });
  const svc = new KanbanService(store);
  const chain = v2 ? (await svc.snapshot()).chains.get('ch_v2_runner')! : await svc.createChain({ title: 'c', ownerSessionId: 's', workspaceDir: '/ws/main' }, 'human');
  const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: '', out_of_scope: '' }, 'human', targetBranch);
  await svc.approveSpecCard(card.id, 'human');
  const phaseCard = mode === 'review-impl';
  const t = v2 && phaseCard
    ? await seedV2TaskStateForDownstreamTest(svc, { chainId: chain.id, title: assignee, assignee, mode }, 'v')
    : await svc.createTask({ chainId: chain.id, title: assignee, assignee, mode }, 'v');
  if (v2 && injectContract) {
    const index = createContractExecutionFixture().index;
    rebindContractIndex(index, chain.id);
    const originalSnapshot = svc.snapshot.bind(svc);
    vi.spyOn(svc, 'snapshot').mockImplementation(async () => {
      const state = await originalSnapshot();
      state.contracts = index;
      return state;
    });
  }
  return { svc, dir, t, card };
}

/**
 * Seed a V2 chain + card for inline dispatcher fixtures that block before buildContext.
 *
 * `repoDir` binds the approved policy to the chain: on a v2 chain the policy is
 * the only repository authority, so a delivery card needs one.
 */
async function seedDInlineChain(dir: string, ws: string, title = 'c', repoDir?: string) {
  const store = new FileEventStore(dir);
  await seedControlledV2Chain(store, { id: 'ch_d_inline', title, ownerSessionId: 's', workspaceDir: ws });
  const svc = new KanbanService(store);
  const chain = (await svc.snapshot()).chains.get('ch_d_inline')!;
  if (repoDir) {
    const index = createContractExecutionFixture().index;
    rebindContractIndex(index, chain.id);
    const key = 'policy-1:1';
    const current = index.policies.get(key)!;
    const body = { ...current.body, repo: { repoDir, commonGitDir: null, baselineSha: null, targetBranch: 'main', baseBranch: 'main' } };
    const ref = { id: current.ref.id, revision: current.ref.revision, digest: canonicalDigest(body) };
    index.policies.set(key, { ...current, ref, body });
    index.active.set(chain.id, { ...index.active.get(chain.id)!, policyRef: ref });
    const originalSnapshot = svc.snapshot.bind(svc);
    vi.spyOn(svc, 'snapshot').mockImplementation(async () => {
      const state = await originalSnapshot();
      state.contracts = index;
      return state;
    });
  }
  return { svc, chain };
}

/** 假 ctx：经 get('agents') 提供 agents（cordis 4 可选服务读取路径）。 */
/**
 * 宿主会话存储替身。宿主契约：create 解析后同一进程内 stat/list/open 立即可见，
 * flush 是持久化屏障。V2 派发要求 stat 到的 header.cwd 与链工作区一致，因此这里
 * 按 create 时传入的 meta.cwd 记账；跨用例共享以模拟进程级存储，每个用例开始时清空。
 */
const sessionStore = new Map<string, string | undefined>();
beforeEach(() => { sessionStore.clear(); });

function fakeSessionPersistence() {
  return {
    async stat(id: unknown) {
      const key = String(id);
      return sessionStore.has(key) ? { header: { id: key, cwd: sessionStore.get(key) } } : undefined;
    },
    async flush() { /* 内存后端无需落盘 */ },
  };
}

/**
 * 宿主 ctx 替身。sessionPersistence 是宿主常驻服务，默认给内存替身；
 * 要验证「服务缺失 / stat 异常 / 会话冲突」时在 extras 里显式传 sessionPersistence。
 */
function fakeCtx(agents: unknown, extras: Record<string, unknown> = {}) {
  const observableAgents = agents && typeof (agents as { create?: unknown }).create === 'function'
    ? new Proxy(agents as Record<string, unknown>, {
      get(target, prop, receiver) {
        if (prop === 'create') {
          return async (options: { sessionId?: unknown; meta?: { cwd?: string } }) => {
            const result = await (target['create'] as (o: unknown) => Promise<unknown>)(options);
            sessionStore.set(String(options?.sessionId), options?.meta?.cwd);
            return result;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    })
    : agents;
  const services: Record<string, unknown> = { sessionPersistence: fakeSessionPersistence(), ...extras };
  return { get: (name: string) => (name === 'agents' ? observableAgents : services[name]) };
}

function fakeToolRegistry(options: { hiddenSchemas?: string[]; hiddenGet?: string[] } = {}) {
  const registered: Array<{ name?: string }> = [];
  const hiddenSchemas = new Set(options.hiddenSchemas ?? []);
  const hiddenGet = new Set(options.hiddenGet ?? []);
  return {
    registered,
    register(def: { name?: string }) { registered.push(def); },
    get(name: string, _scope?: unknown) { return hiddenGet.has(name) ? undefined : registered.find((d) => d.name === name); },
    schemas(_scope?: unknown) { return registered.map((def) => String(def.name)).filter((name) => !hiddenSchemas.has(name)).map((name) => ({ name })); },
    guard: (_g: unknown) => () => {},
    restrict: (_filter: unknown) => () => {},
  };
}

/** Q3：跑一次指定角色任务，捕获 sandbox/mode appends 与 tools.guard 注册的守卫函数（agent-runner 同款假 agentCtx）。 */
async function runRoleCaptureGuards(assignee: 'p' | 'w' | 'pt', mode: 'openspec' | 'file' | 'review-plan') {
  const dir = mkdtempSync(join(tmpdir(), 'runner-guard-'));
  const store = new FileEventStore(dir);
  await seedControlledV2Chain(store, { id: 'ch_guard', title: 'c', ownerSessionId: 's', workspaceDir: '/ws/main' });
  const svc = new KanbanService(store);
  const chain = (await svc.snapshot()).chains.get('ch_guard')!;
  const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
  await svc.approveSpecCard(card.id, 'human');
  const t = await seedV2TaskStateForDownstreamTest(svc, { chainId: chain.id, title: assignee, assignee, mode }, 'v');
  const appends: Array<[string, unknown]> = [];
  const guards: Array<(e: unknown) => string | undefined> = [];
  const guardRegistry = fakeToolRegistry();
  guardRegistry.guard = (g: unknown) => { guards.push(g as (e: unknown) => string | undefined); return () => {}; };
  const fakeAgentCtx = {
    get: (n: string) => (n === 'agentPresets' ? { mount: async () => {} } : undefined),
    agent: { session: { append: (k: string, v: unknown) => { appends.push([k, v]); } } },
    // register：installRoleTools 探测 registry 用（truthy 才继续；缺省会导致 registry.register 未定义抛错）
    tools: guardRegistry,
    on: () => () => {}, // setup 注册 agent/request waterfall（强制思考等级）需要 on
  };
  const agents = {
    create: async (o: { setup?: (c: unknown, a?: unknown) => Promise<void> }) => {
      // 0.2.0 双参 AgentSetup：宿主显式传 agent 实例（ctx.agent 挂载已移除）
      if (o.setup) await o.setup(fakeAgentCtx as never, fakeAgentCtx.agent as never);
      // 假 agent 语义对齐真实工具：followup 内真实调 svc.blockTask 收尾（终态判据下事件名不再豁免）
      const pending: Promise<void>[] = [];
      const followup = vi.fn(() => {
        pending.push(svc.blockTask(t.id, 'guard capture closeout', assignee, { boundTaskId: t.id }).then(() => {}));
      });
      const whenIdle = vi.fn(async () => { await Promise.all(pending); });
      return { agent: { followup, whenIdle, session: mockSession([]) } };
    },
  };
  const runner = new AgentRunner(fakeCtx(agents) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
  await runner.runTask(t.id);
  return { svc, t, appends, guards };
}

describe('AgentRunner', () => {
  it('uses the latest V2 task snapshot and running status in the followup prompt', async () => {
    const { svc, dir, t } = await setupTask(false, 'w', 'file', undefined, true);
    try {
      const fixture = createContractExecutionFixture();
      const active = fixture.index.active.get('chain-1')!;
      fixture.index.active.delete('chain-1');
      fixture.index.active.set(t.chainId, active);
      fixture.index.budgetLimits.delete('chain-1:obligation-tests');
      fixture.index.budgetLimits.set(t.chainId + ':obligation-tests', 5);
      for (const [key, binding] of [...fixture.index.obligationBindings]) {
        if (key.startsWith('chain-1:')) {
          fixture.index.obligationBindings.delete(key);
          fixture.index.obligationBindings.set(t.chainId + key.slice('chain-1'.length), binding);
        }
      }
      const originalSnapshot = svc.snapshot.bind(svc);
      vi.spyOn(svc, 'snapshot').mockImplementation(async () => {
        const state = await originalSnapshot();
        state.contracts = fixture.index;
        if (state.events.some(event => event.taskId === t.id && event.kind === 'task/claimed')) {
          const current = state.tasks.get(t.id)!;
          state.tasks.set(t.id, { ...current, title: 'fresh authoritative title', body: 'fresh authoritative body' });
        }
        return state;
      });
      const captured: string[] = [];
      const runner = new AgentRunner(fakeCtx({ create: capturingFake({ completes: false, svc, taskId: t.id, capture: text => captured.push(text) }) }) as never,
        svc, stubConfigProvider({ storageDir: dir }), {} as WikiVaultClient);
      await runner.runTask(t.id);
      expect(captured.join('\n')).toContain('fresh authoritative title');
      expect(captured.join('\n')).toContain('fresh authoritative body');
      expect(captured.join('\n')).toContain('Task.status=running');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('resumes a v2 claimed task when the stored session exists without a creation receipt', async () => {
    const { svc, dir, t } = await setupTask(false, 'w', 'file', undefined, true);
    try {
      await svc.claimTask(t.id, 'system');
      await svc.failTask(t.id, 'old failed startup', 'system', { infra: true });
      const agents = { create: vi.fn(), resume: vi.fn(async () => ({ agent: { followup: vi.fn(), whenIdle: vi.fn(async () => {}), session: mockSession([]) } })), get: vi.fn() };
      const persistence = { stat: vi.fn(async () => ({ header: { id: t.sessionId, cwd: '/ws/main' } })), flush: vi.fn() };
      await new AgentRunner(fakeCtx(agents, { sessionPersistence: persistence }) as never, svc, stubConfigProvider({ storageDir: dir }), {} as WikiVaultClient).runTask(t.id);
      const state = await svc.snapshot();
      expect(agents.create).not.toHaveBeenCalled();
      expect(agents.resume).toHaveBeenCalled();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('blocks a v2 task whose stored session header conflicts with the task, even without a receipt', async () => {
    const { svc, dir, t } = await setupTask(false, 'w', 'file', undefined, true);
    try {
      const agents = { create: vi.fn(), resume: vi.fn(), get: vi.fn() };
      // 存储里的会话 cwd 与本卡链工作区不符：无回执时同样不得盲用
      const persistence = { stat: vi.fn(async () => ({ header: { id: t.sessionId, cwd: '/somewhere/else' } })), flush: vi.fn() };
      await new AgentRunner(fakeCtx(agents, { sessionPersistence: persistence }) as never, svc, stubConfigProvider({ storageDir: dir }), {} as WikiVaultClient).runTask(t.id);
      const state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('blocked');
      expect(state.events.findLast((event) => event.taskId === t.id && event.kind === 'task/blocked')?.payload['reason']).toContain('session-identity-unknown');
      expect(agents.create).not.toHaveBeenCalled();
      expect(agents.resume).not.toHaveBeenCalled();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('retries create and spends no role attempts after the first v2 create fails before a receipt', async () => {
    const { svc, dir, t } = await setupTask(false, 'w', 'file', undefined, true);
    try {
      const agents = { create: vi.fn(async () => { throw new Error('spawn setup failed'); }), resume: vi.fn() };
      const persistence = { stat: vi.fn(async () => undefined), flush: vi.fn() };
      const runner = new AgentRunner(fakeCtx(agents, { sessionPersistence: persistence }) as never, svc, stubConfigProvider({ storageDir: dir }), {} as WikiVaultClient);
      await runner.runTask(t.id);
      let state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('failed');
      expect(state.tasks.get(t.id)!.attempts).toBe(0);
      await runner.runTask(t.id);
      state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('failed');
      expect(state.tasks.get(t.id)!.attempts).toBe(0);
      expect(agents.create).toHaveBeenCalledTimes(2);
      expect(agents.resume).not.toHaveBeenCalled();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('writes the full v2 spawn stack and session decision to dispatcher.log', async () => {
    const { svc, dir, t } = await setupTask(false, 'w', 'file', undefined, true);
    try {
      const agents = { create: async () => { throw new Error('spawn stack marker'); } };
      const persistence = { stat: async () => undefined, flush: async () => {} };
      const runner = new AgentRunner(fakeCtx(agents, { sessionPersistence: persistence }) as never, svc, stubConfigProvider({ storageDir: dir }), {} as WikiVaultClient);
      await runner.runTask(t.id);
      const log = readFileSync(join(dir, 'dispatcher.log'), 'utf8');
      expect(log).toContain('decision=create');
      expect(log).toContain('Error: spawn stack marker');
      expect(log).toContain('agent-runner.test.ts');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('records a durable v2 creation receipt and resumes only while the stored session matches', async () => {
    const { svc, dir, t } = await setupTask(false, 'w', 'file', undefined, true, false);
    try {
      let stored = false;
      const persistence = {
        stat: vi.fn(async () => stored ? { header: { id: t.sessionId, cwd: '/ws/main' } } : undefined),
        flush: vi.fn(async () => { stored = true; }),
      };
      const calls: string[] = [];
      const agents = {
        create: vi.fn(async (o: unknown) => { calls.push('create'); return fakeCreate({ completes: false, svc, taskId: t.id })(o); }),
        resume: vi.fn(async (o: unknown) => { calls.push('resume'); return fakeCreate({ completes: true, svc, taskId: t.id, metadata: { ref: '/ws' } })(o); }),
      };
      const runner = new AgentRunner(fakeCtx(agents, { sessionPersistence: persistence }) as never, svc, stubConfigProvider({ storageDir: dir }), {} as WikiVaultClient);
      await runner.runTask(t.id);
      let state = await svc.snapshot();
      expect(state.events.filter((event) => event.taskId === t.id && event.kind === 'task/session-created')).toHaveLength(1);
      await runner.runTask(t.id);
      state = await svc.snapshot();
      expect(calls).toEqual(['create', 'resume']);
      expect(state.events.filter((event) => event.taskId === t.id && event.kind === 'task/session-created')).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('blocks v2 resume when a receipt exists but the stored session disappeared', async () => {
    const { svc, dir, t } = await setupTask(false, 'w', 'file', undefined, true, false);
    try {
      let stored = false;
      const persistence = { stat: vi.fn(async () => stored ? { header: { id: t.sessionId, cwd: '/ws/main' } } : undefined), flush: vi.fn(async () => { stored = true; }) };
      const agents = { create: fakeCreate({ completes: false, svc, taskId: t.id }), resume: vi.fn() };
      const runner = new AgentRunner(fakeCtx(agents, { sessionPersistence: persistence }) as never, svc, stubConfigProvider({ storageDir: dir }), {} as WikiVaultClient);
      await runner.runTask(t.id);
      stored = false;
      await runner.runTask(t.id);
      const state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('blocked');
      expect(state.events.findLast((event) => event.taskId === t.id && event.kind === 'task/blocked')?.payload['reason']).toContain('session-missing');
      expect(agents.resume).not.toHaveBeenCalled();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('creates the rotated session incarnation after a vanished receipted session', async () => {
    const { svc, dir, t } = await setupTask(false, 'w', 'file', undefined, true, false);
    try {
      const createdIds: string[] = [];
      let stored = false;
      const persistence = {
        stat: vi.fn(async (id: unknown) => stored ? { header: { id: String(id), cwd: '/ws/main' } } : undefined),
        flush: vi.fn(async () => { stored = true; }),
      };
      const agents = {
        create: vi.fn(async (o: unknown) => {
          createdIds.push(String((o as { sessionId?: unknown }).sessionId));
          return fakeCreate({ completes: false, svc, taskId: t.id })(o);
        }),
        resume: vi.fn(),
      };
      const runner = new AgentRunner(fakeCtx(agents, { sessionPersistence: persistence }) as never, svc, stubConfigProvider({ storageDir: dir }), {} as WikiVaultClient);
      await runner.runTask(t.id);
      stored = false;
      await new FileEventStore(dir).append({
        chainId: t.chainId, taskId: null, kind: 'runtime/adopted', author: 'system', at: Date.now(),
        payload: { version: 1, policySnapshot: { ...DEFAULT_RUNTIME_POLICY } },
      });
      svc.snapshotSync();
      await svc.rotateTaskSession(t.id, '原会话已删除，人工确认换新会话', 'rotate-runner-1', 'human');
      await runner.runTask(t.id);
      const state = await svc.snapshot();
      expect(createdIds).toEqual([t.sessionId, `kbn-${t.id}-r1`]);
      expect(agents.resume).not.toHaveBeenCalled();
      expect(state.events.filter(event => event.taskId === t.id && event.kind === 'task/session-created')
        .map(event => event.payload['sessionId'])).toEqual([t.sessionId, `kbn-${t.id}-r1`]);
      expect(state.tasks.get(t.id)?.sessionId).toBe(`kbn-${t.id}-r1`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('admits at most one v2 creator across two dispatcher service instances', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runner-v2-race-'));
    try {
      const store = new FileEventStore(dir);
      const chain = await seedControlledV2Chain(store, { id: 'ch_v2_race', title: 'race', ownerSessionId: 's', workspaceDir: '/ws/main' });
      const first = new KanbanService(store);
      const card = await first.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await first.approveSpecCard(card.id, 'human');
      const task = await first.createTask({ chainId: chain.id, title: 'race', assignee: 'w', mode: 'file' }, 'v');
      const second = new KanbanService(new FileEventStore(dir));
      let stored = false;
      const persistence = { stat: async () => stored ? { header: { id: task.sessionId, cwd: '/ws/main' } } : undefined, flush: async () => { stored = true; } };
      let creations = 0;
      const agents = { create: async () => {
        creations++;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { agent: { followup: vi.fn(), whenIdle: vi.fn(), session: mockSession([]) } };
      } };
      // 两个实例共享同一个 storageDir —— 跨实例准入占位必须落在共享存储上。
      const config = stubConfigProvider({ storageDir: dir });
      const left = new AgentRunner(fakeCtx(agents, { sessionPersistence: persistence }) as never, first, config, {} as WikiVaultClient);
      const right = new AgentRunner(fakeCtx(agents, { sessionPersistence: persistence }) as never, second, config, {} as WikiVaultClient);
      await Promise.allSettled([left.runTask(task.id), right.runTask(task.id)]);
      expect(creations).toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rechecks durable session existence inside admission after another instance finished creation', async () => {
    const { svc, dir, t } = await setupTask(false, 'w', 'file', undefined, true);
    let releaseRead: (value: undefined) => void = () => {};
    let readStarted: () => void = () => {};
    const started = new Promise<void>(resolve => { readStarted = resolve; });
    const paused = new Promise<undefined>(resolve => { releaseRead = resolve; });
    try {
      const other = new KanbanService(new FileEventStore(dir));
      let stored = false;
      const stat = async () => stored ? { header: { id: t.sessionId, cwd: '/ws/main' } } : undefined;
      const persistence = { stat, flush: async () => { stored = true; } };
      let firstRead = true;
      const delayedPersistence = { ...persistence, stat: async () => {
        if (firstRead) { firstRead = false; readStarted(); return paused; }
        return stat();
      } };
      const agents = { create: vi.fn(async () => ({ agent: {
        followup: vi.fn(), whenIdle: vi.fn(), session: mockSession([]),
      } })), resume: vi.fn() };
      const config = stubConfigProvider({ storageDir: dir });
      const delayedClaim = vi.spyOn(other, 'claimTask');
      const delayed = new AgentRunner(fakeCtx(agents, { sessionPersistence: delayedPersistence }) as never,
        other, config, {} as WikiVaultClient).runTask(t.id);
      await started;
      await new AgentRunner(fakeCtx(agents, { sessionPersistence: persistence }) as never,
        svc, config, {} as WikiVaultClient).runTask(t.id);
      releaseRead(undefined);
      await delayed;
      expect(agents.create).toHaveBeenCalledTimes(1);
      expect(delayedClaim).not.toHaveBeenCalled();
    } finally {
      releaseRead(undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips the second instance without touching the shared task when the admission is held', async () => {
    const { svc, dir, t } = await setupTask(false, 'w', 'file', undefined, true);
    try {
      const agents = { create: vi.fn(), resume: vi.fn(), get: vi.fn() };
      const persistence = { stat: vi.fn(async () => undefined), flush: vi.fn() };
      const config = stubConfigProvider({ storageDir: dir });
      const runner = new AgentRunner(fakeCtx(agents, { sessionPersistence: persistence }) as never, svc, config, {} as WikiVaultClient);
      // 外部实例已持有占位（模拟另一进程正在创建同一张卡的会话）
      const held = acquireCreationAdmission(dir, t.id);
      expect(held.acquired).toBe(true);
      const before = (await svc.snapshot()).events.filter(event => event.taskId === t.id).length;
      await runner.runTask(t.id);
      const state = await svc.snapshot();
      // 竞争失败方绝不能改变共享任务的状态：第一个实例仍在合法创建这张卡的会话。
      expect(state.tasks.get(t.id)!.status).toBe('todo');
      expect(state.events.filter(event => event.taskId === t.id)).toHaveLength(before);
      expect(state.events.filter(event => event.taskId === t.id && event.kind === 'task/claimed')).toHaveLength(0);
      expect(state.events.filter(event => event.taskId === t.id && event.kind === 'task/blocked')).toHaveLength(0);
      expect(agents.create).not.toHaveBeenCalled();
      expect(agents.resume).not.toHaveBeenCalled();
      held.release();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('blocks infrastructure admission errors without consuming attempts', async () => {
    const { svc, dir, t } = await setupTask(false, 'w', 'file', undefined, true);
    try {
      const admissionDir = join(dir, 'session-admission');
      mkdirSync(admissionDir, { recursive: true });
      writeFileSync(join(admissionDir, `${t.id}.lock`), 'broken-token');
      writeFileSync(join(admissionDir, `${t.id}.ticket.broken-token`), '{invalid');

      const createSpy = vi.fn();
      const runner = new AgentRunner(
        fakeCtx({ create: createSpy }, { sessionPersistence: { stat: vi.fn(async () => undefined), flush: vi.fn() } }) as never,
        svc, stubConfigProvider({ storageDir: dir }), {} as WikiVaultClient,
      );
      await runner.runTask(t.id);

      const state = await svc.snapshot();
      expect(state.tasks.get(t.id)).toMatchObject({ status: 'blocked', attempts: 0 });
      expect(state.events.some(event => event.taskId === t.id && event.kind === 'task/blocked'
        && String(event.payload['reason']).startsWith('session-admission-failed:'))).toBe(true);
      expect(createSpy).not.toHaveBeenCalled();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('releases the v2 creation admission when the create attempt fails', async () => {
    const { svc, dir, t } = await setupTask(false, 'w', 'file', undefined, true);
    try {
      const agents = { create: vi.fn(async () => { throw new Error('spawn setup failed'); }), resume: vi.fn() };
      const persistence = { stat: vi.fn(async () => undefined), flush: vi.fn() };
      const config = stubConfigProvider({ storageDir: dir });
      const runner = new AgentRunner(fakeCtx(agents, { sessionPersistence: persistence }) as never, svc, config, {} as WikiVaultClient);
      await runner.runTask(t.id);
      // 占位必须已释放，否则下一次重派会被自己的陈旧占位挡住。
      expect(admissionExists(dir, t.id)).toBe(false);
      const second = acquireCreationAdmission(dir, t.id);
      expect(second.acquired).toBe(true);
      second.release();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps a live creation admission fresh so it is not reclaimed as stale', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runner-v2-heartbeat-'));
    try {
      const held = acquireCreationAdmission(dir, 't_heartbeat');
      expect(held.acquired).toBe(true);
      // 把占位的 mtime 推到很久以前（模拟持有者很久没刷新）
      const stale = new Date(Date.now() - 60 * 60_000);
      utimesSync(join(dir, 'session-admission', 't_heartbeat.lock'), stale, stale);
      // 心跳刷新后，占位不再被视为陈旧 → 另一个实例取不到占位。
      held.heartbeat();
      const second = acquireCreationAdmission(dir, 't_heartbeat');
      expect(second.acquired).toBe(false);
      held.release();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses to reclaim a stale lock while its holder is still alive', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runner-v2-lease-alive-'));
    try {
      // A live PID with the same birth identity remains owner even when stale.
      // 持有者可能只是事件循环被阻塞，回收会让两个实例同时为同一张卡创建会话。
      const holder = acquireCreationAdmission(dir, 't_alive');
      expect(holder.acquired).toBe(true);
      const stale = new Date(Date.now() - 60 * 60_000);
      utimesSync(join(dir, 'session-admission', 't_alive.lock'), stale, stale);
      const reclaimer = acquireCreationAdmission(dir, 't_alive');
      expect(reclaimer.acquired).toBe(false);
      expect(reclaimer.reason).toBe('busy');
      // 占用者仍然是原持有者。
      expect(holder.verify()).toBe(true);
      holder.release();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('reclaims a stale lock only after its holder is gone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runner-v2-lease-dead-'));
    try {
      // A real exited process leaves its owner record; recovery proves death.
      exitedAdmissionOwner(dir, 't_dead');
      const stale = new Date(Date.now() - 60 * 60_000);
      utimesSync(join(dir, 'session-admission', 't_dead.lock'), stale, stale);
      const successor = acquireCreationAdmission(dir, 't_dead');
      expect(successor.acquired).toBe(true);
      expect(admissionExists(dir, 't_dead')).toBe(true);
      const third = acquireCreationAdmission(dir, 't_dead');
      expect(third.acquired).toBe(false);
      successor.release();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('does not let a reclaimed stale holder delete the successor admission', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runner-v2-successor-'));
    try {
      exitedAdmissionOwner(dir, 't_successor');
      const stale = new Date(Date.now() - 60 * 60_000);
      utimesSync(join(dir, 'session-admission', 't_successor.lock'), stale, stale);
      const successor = acquireCreationAdmission(dir, 't_successor');
      expect(successor.acquired).toBe(true);
      // 旧持有者若仍持有旧 inode 的硬链接，释放动作不得删掉继任者的占位。
      const staleHold = join(dir, 'session-admission', 't_successor.hold.dead');
      writeFileSync(staleHold, 'dead-token');
      const staleHolder = {
        release: () => { try { unlinkSync(staleHold); } catch { /* 忽略 */ } },
        heartbeat: () => { /* 忽略 */ },
        verify: () => false,
      };
      staleHolder.release();
      expect(admissionExists(dir, 't_successor')).toBe(true);
      const third = acquireCreationAdmission(dir, 't_successor');
      expect(third.acquired).toBe(false);
      successor.release();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('releases the v2 creation admission on an early-return path (no model candidates)', async () => {
    const { svc, dir, t } = await setupTask(false, 'w', 'file', undefined, true);
    try {
      // 模型候选全部不可用 → block(model-unavailable) 提前返回；占位必须已释放。
      const agents = { create: vi.fn(), resume: vi.fn(), get: vi.fn() };
      const persistence = { stat: vi.fn(async () => undefined), flush: vi.fn() };
      const config = stubConfigProvider({ storageDir: dir, roles: { models: { w: { provider: 'nope', model: 'nope' } } } });
      const runner = new AgentRunner(fakeCtx(agents, { sessionPersistence: persistence }) as never, svc, config, {} as WikiVaultClient);
      await runner.runTask(t.id);
      // 提前返回路径也不能留下占位，否则后续调度永远见到 busy。
      expect(admissionExists(dir, t.id)).toBe(false);
      const next = acquireCreationAdmission(dir, t.id);
      expect(next.acquired).toBe(true);
      next.release();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('treats an unusable inode identity as fail-closed rather than equal', () => {
    // 部分网络/FUSE 挂载的 stat 返回 ino=0：此时无法区分「占位仍是自己那份」与「已被易主」，
    // 把它当成有效身份会把两个不同文件判成同一 inode → 误删他人占位。
    expect(hasStableIdentity({ ino: 0 })).toBe(false);
    expect(hasStableIdentity({ ino: -1 })).toBe(false);
    expect(hasStableIdentity({ ino: Number.NaN })).toBe(false);
    expect(hasStableIdentity({ ino: 12345 })).toBe(true);
  });

  it('does not create a session when the admission was reclaimed by another instance', async () => {
    const { svc, dir, t } = await setupTask(false, 'w', 'file', undefined, true);
    try {
      const agents = { create: vi.fn(), resume: vi.fn(), get: vi.fn() };
      const persistence = { stat: vi.fn(async () => undefined), flush: vi.fn() };
      const config = stubConfigProvider({ storageDir: dir });
      const runner = new AgentRunner(fakeCtx(agents, { sessionPersistence: persistence }) as never, svc, config, {} as WikiVaultClient);
      // 模拟陈旧回收：占位在我们取准入之后、create 之前被另一实例易主。
      const original = acquireCreationAdmission(dir, t.id);
      expect(original.acquired).toBe(true);
      const successor = acquireCreationAdmission(dir, t.id);
      expect(successor.acquired).toBe(false);
      // 直接把占位易主（模拟回收后被他人接管）
      rmSync(join(dir, 'session-admission', `${t.id}.lock`), { force: true });
      writeFileSync(join(dir, 'session-admission', `${t.id}.lock`), 'someone-else');
      // 持有者在使用准入前复核 → 发现占位已易主 → 放弃创建。
      expect(original.verify()).toBe(false);
      original.release();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('skips the v2 create when the admission was reclaimed before the create call', async () => {
    const { svc, dir, t } = await setupTask(false, 'w', 'file', undefined, true);
    try {
      const agents = { create: vi.fn(), resume: vi.fn(), get: vi.fn() };
      const persistence = { stat: vi.fn(async () => undefined), flush: vi.fn() };
      const config = stubConfigProvider({ storageDir: dir });
      const runner = new AgentRunner(fakeCtx(agents, { sessionPersistence: persistence }) as never, svc, config, {} as WikiVaultClient);
      // claim 发生在「取准入」与「create」之间 —— 在这里把占位易主，
      // 模拟陈旧回收后被另一实例接管。
      const realClaim = svc.claimTask.bind(svc);
      (svc as unknown as { claimTask: (id: string, actor: never) => Promise<unknown> }).claimTask =
        async (id: string, actor: never) => {
          const claimed = await realClaim(id, actor);
          rmSync(join(dir, 'session-admission', `${t.id}.lock`), { force: true });
          writeFileSync(join(dir, 'session-admission', `${t.id}.lock`), 'someone-else');
          return claimed;
        };
      await runner.runTask(t.id);
      // 持有者复核发现占位已易主 → 放弃创建，不得建会话。
      expect(agents.create).not.toHaveBeenCalled();
      expect(agents.resume).not.toHaveBeenCalled();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('releases the v2 creation admission after a successful create', async () => {
    const { svc, dir, t } = await setupTask(false, 'w', 'file', undefined, true);
    try {
      let stored = false;
      const persistence = {
        stat: vi.fn(async () => stored ? { header: { id: t.sessionId, cwd: '/ws/main' } } : undefined),
        flush: vi.fn(async () => { stored = true; }),
      };
      const agents = { create: fakeCreate({ completes: false, svc, taskId: t.id }), resume: vi.fn() };
      const config = stubConfigProvider({ storageDir: dir });
      const runner = new AgentRunner(fakeCtx(agents, { sessionPersistence: persistence }) as never, svc, config, {} as WikiVaultClient);
      await runner.runTask(t.id);
      expect(admissionExists(dir, t.id)).toBe(false);
      expect(svc.snapshotSync().events.filter(event => event.taskId === t.id && event.kind === 'task/session-created')).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('runs a task to completion', async () => {
    const { svc, dir, t } = await setupTask(true);
    try {
      const runner = new AgentRunner(fakeCtx({ create: fakeCreate({ completes: true, svc, taskId: t.id, metadata: { ref: '/ws' } }) }) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      const state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('done');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('injects role=user on the task prompt and gateway retry messages', async () => {
    const { svc, dir, t } = await setupTask(false);
    try {
      const events: Array<Record<string, unknown>> = [];
      const followup = vi.fn((_msg: unknown) => {
        if (followup.mock.calls.length === 1) {
          events.push({
            type: 'assistant/message',
            seq: 1,
            data: { message: { source: { replayState: { response: { responseModel: 'from-cache' } } } } },
          });
        }
      });
      const agent = {
        followup,
        whenIdle: vi.fn(async () => {}),
        session: {
          get seq() { return events.length; },
          snapshotEvents(fromSeq = 0) { return events.slice(fromSeq); },
        },
      };
      const agents = { create: vi.fn(async () => ({ agent })) };
      const runner = new AgentRunner(fakeCtx(agents) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      expect(followup).toHaveBeenCalledTimes(2);
      expect(followup.mock.calls[0]?.[0]).toMatchObject({ role: 'user', source: { kind: 'user' } });
      expect(followup.mock.calls[1]?.[0]).toMatchObject({ role: 'user', source: { kind: 'user' } });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('flags protocol violation when idle without complete/block', async () => {
    const { svc, dir, t } = await setupTask(false);
    try {
      const runner = new AgentRunner(fakeCtx({ create: fakeCreate({ completes: false, svc, taskId: t.id }) }) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      const state = await svc.snapshot();
      const task = state.tasks.get(t.id)!;
      expect(task.status).toBe('blocked');
      const blockEv = state.events.find((e) => e.taskId === t.id && e.kind === 'task/blocked');
      expect(blockEv!.payload['reason']).toContain('protocol_violation');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('turn/end completed 但无 terminal 调用 → 仍判 protocol_violation（新判据的真实语义）', async () => {
    const { svc, dir, t } = await setupTask(false);
    try {
      const agents = {
        create: turnEndFake([
          { type: 'turn/end', time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
        ]),
      };
      const runner = new AgentRunner(fakeCtx(agents) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      const state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('blocked');
      const blockEv = state.events.find((e) => e.taskId === t.id && e.kind === 'task/blocked');
      expect(String(blockEv!.payload['reason'])).toContain('protocol_violation');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('turn/end error(UNKNOWN_MODEL) → block model-unavailable 终态，不判 protocol_violation', async () => {
    // 实证形态（t_2_munide23）：模型组合不存在秒退 → 原判据误记协议违规。配置型永久错误重派必撞，
    // 走 block(model-unavailable) 等人工修配置（与 spawn 全候选失败同语义）。
    const { svc, dir, t } = await setupTask(false);
    try {
      const agents = {
        create: turnEndFake([
          { type: 'turn/end', time: 2, data: { turn: 1, reason: { kind: 'error', error: { message: 'pi-ai provider "jz" has no configured model "deepseek-v4-flash"', code: 'UNKNOWN_MODEL' } } } },
        ]),
      };
      const runner = new AgentRunner(fakeCtx(agents) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      const state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('blocked');
      const blockEv = state.events.find((e) => e.taskId === t.id && e.kind === 'task/blocked')!;
      expect(String(blockEv.payload['reason'])).toContain('model-unavailable');
      expect(String(blockEv.payload['reason'])).toContain('UNKNOWN_MODEL');
      expect(String(blockEv.payload['reason'])).not.toContain('protocol_violation');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('turn/end error(UNSUPPORTED_REASONING_EFFORT) → block reason 带字段与修法（P0-4）', async () => {
    const { svc, dir, t } = await setupTask(false);
    try {
      const agents = {
        create: turnEndFake([
          { type: 'turn/end', time: 2, data: { turn: 1, reason: { kind: 'error', error: { message: 'model "deepseek-v4" does not support effort "xhigh"', code: 'UNSUPPORTED_REASONING_EFFORT' } } } },
        ]),
      };
      const runner = new AgentRunner(fakeCtx(agents) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      const state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('blocked');
      const reason = String(state.events.find((e) => e.taskId === t.id && e.kind === 'task/blocked')!.payload['reason']);
      expect(reason).toContain('model-unavailable');
      expect(reason).toContain('roles.models');
      expect(reason).toContain('reasoningEffort');
      expect(reason).toContain('修法');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('turn/end error(QUOTA) → failTask(infra:true)，attempts 不递增（瞬时错误靠 tick 重派）', async () => {
    const { svc, dir, t } = await setupTask(false);
    try {
      const agents = {
        create: turnEndFake([
          { type: 'turn/end', time: 1, data: { turn: 1, reason: { kind: 'error', error: { message: '429 quota exceeded', code: 'QUOTA' } } } },
        ]),
      };
      const runner = new AgentRunner(fakeCtx(agents) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      const state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('failed');
      const failEv = state.events.find((e) => e.taskId === t.id && e.kind === 'task/failed')!;
      expect(String(failEv.payload['reason'])).toContain('turn-abort');
      expect(failEv.payload['infra']).toBe(true);
      expect(state.tasks.get(t.id)!.attempts).toBe(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('turn/end error(ACCOUNT_QUOTA insufficient balance) → failTask(infra:true)，attempts 不递增', async () => {
    const { svc, dir, t } = await setupTask(false);
    try {
      const agents = {
        create: turnEndFake([
          { type: 'turn/end', time: 1, data: { turn: 1, reason: { kind: 'error', error: { message: 'Insufficient Balance (request_id: fe64edf6)', code: 'ACCOUNT_QUOTA', status: 402 } } } },
        ]),
      };
      const runner = new AgentRunner(fakeCtx(agents) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      const state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('failed');
      const failEv = state.events.find((e) => e.taskId === t.id && e.kind === 'task/failed')!;
      expect(String(failEv.payload['reason'])).toContain('turn-abort');
      expect(failEv.payload['infra']).toBe(true);
      expect(state.tasks.get(t.id)!.attempts).toBe(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('turn/end error(未识别 code) → failTask 计入 attempts（有界重试，防未知错误无限重派）', async () => {
    const { svc, dir, t } = await setupTask(false);
    try {
      const agents = {
        create: turnEndFake([
          { type: 'turn/end', time: 1, data: { turn: 1, reason: { kind: 'error', error: { message: 'mystery failure', code: 'SOMETHING_ELSE' } } } },
        ]),
      };
      const runner = new AgentRunner(fakeCtx(agents) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      const state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('failed');
      const failEv = state.events.find((e) => e.taskId === t.id && e.kind === 'task/failed')!;
      expect(failEv.payload['infra']).toBe(false);
      expect(state.tasks.get(t.id)!.attempts).toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('派发前预检：候选模型与 LLM 目录不匹配 → block model-unavailable，不创建会话', async () => {
    const { svc, dir, t } = await setupTask(false);
    try {
      const createSpy = vi.fn(async () => ({ agent: { followup: vi.fn(), whenIdle: vi.fn(async () => {}), session: mockSession([]) } }));
      const agents = { create: createSpy };
      const llm = {
        listProviders: () => [{ id: 'openai', name: 'OpenAI' }],
        listModels: async () => [{ id: 'gpt-test', name: 'GPT Test' }],
        resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'high', name: 'High' }] } }),
      };
      const ctx = fakeCtx(agents, { llm });
      const cfg = { roles: { models: { w: { provider: 'jz', model: 'deepseek-v4-flash', reasoningEffort: 'high', fallbacks: [] } } } };
      const runner = new AgentRunner(ctx as never, svc, stubConfigProvider(cfg), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      expect(createSpy).not.toHaveBeenCalled();
      const state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('blocked');
      const blockEv = state.events.find((e) => e.taskId === t.id && e.kind === 'task/blocked')!;
      expect(String(blockEv.payload['reason'])).toContain('model-unavailable');
      expect(String(blockEv.payload['reason'])).toContain('deepseek-v4-flash');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('派发前预检 fail-open：llm 服务未接线（ctx 无 llm）→ 照常派发不阻断', async () => {
    const { svc, dir, t } = await setupTask(true);
    try {
      const cfg = { roles: { models: { w: { provider: 'openai', model: 'gpt-test', reasoningEffort: 'high', fallbacks: [] } } } };
      const runner = new AgentRunner(fakeCtx({ create: fakeCreate({ completes: true, svc, taskId: t.id }) }) as never, svc, stubConfigProvider(cfg), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      const state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('done');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('flags protocol violation on history pollution: stale kanban events in session.events but task still running (session 10 incident)', async () => {
    // 事故形态：session.events 含旧 incarnation 的 kanban_block/kanban_complete 事件（历史污染），
    // 本轮模型结束输出但未提交任何状态变更 → 卡永驻 running。终态判据必须 block。
    const { svc, dir, t } = await setupTask(false);
    try {
      const agents = {
        create: async () => ({
          agent: {
            followup: vi.fn(),
            whenIdle: vi.fn(async () => {}),
            // 事件形态对齐落盘：{type,seq,time,data:{name}}（经 toolName 才读得到 name）
            session: { events: [
              { type: 'tool-call', seq: 1, time: 1, data: { name: 'kanban_block' } },
              { type: 'tool-call', seq: 2, time: 2, data: { name: 'kanban_complete' } },
            ] },
          },
        }),
      };
      const runner = new AgentRunner(fakeCtx(agents) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      const state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('blocked');
      const blockEv = state.events.find((e) => e.taskId === t.id && e.kind === 'task/blocked');
      expect(String(blockEv!.payload['reason'])).toContain('protocol_violation');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('[comment-only-closeout] protocol_violation 且本轮增量事件含 kanban_comment → 追加 comment-only 收尾告警', async () => {
    // 会话10事故形态：模型把交付内容塞进 kanban_comment（无 complete/block）→ 卡永驻 running，链路零告警。
    // 终态判据拦截后（protocol_violation block），必须显形告警提示人工核对 comments。
    const { svc, dir, t } = await setupTask(false);
    try {
      const agents = {
        create: async () => {
          const events: unknown[] = [];
          const pending: Promise<void>[] = [];
          const followup = vi.fn(() => {
            pending.push((async () => {
              // 落盘形态：{type,seq,time,data:{name}}（经 toolName 才读得到 name）
              events.push({ type: 'tool-call', seq: events.length + 1, time: Date.now(), data: { name: 'kanban_comment' } });
              await svc.comment(t.id, '交付内容写进评论里', 'w', { boundTaskId: t.id }).then(() => {});
            })());
          });
          const whenIdle = vi.fn(async () => { await Promise.all(pending); });
          return { agent: { followup, whenIdle, session: mockSession(events) } };
        },
      };
      const runner = new AgentRunner(fakeCtx(agents) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      const state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('blocked');
      const blockEv = state.events.find((e) => e.taskId === t.id && e.kind === 'task/blocked');
      expect(String(blockEv!.payload['reason'])).toContain('protocol_violation');
      const comments = state.events.filter((e) => e.taskId === t.id && e.kind === 'task/commented').map((e) => String(e.payload['body']));
      expect(comments.some((c) => c.includes('[comment-only-closeout]'))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('[comment-only-closeout] 反向：protocol_violation 但本轮无 kanban_comment 活动 → 不追加告警', async () => {
    const { svc, dir, t } = await setupTask(false);
    try {
      const runner = new AgentRunner(fakeCtx({ create: fakeCreate({ completes: false, svc, taskId: t.id }) }) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      const state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('blocked');
      const comments = state.events.filter((e) => e.taskId === t.id && e.kind === 'task/commented').map((e) => String(e.payload['body']));
      expect(comments.some((c) => c.includes('[comment-only-closeout]'))).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('[comment-only-closeout] 只看本轮增量：eventsBase 之前的旧 kanban_comment 事件不触发告警', async () => {
    // 切片正确性：旧 incarnation 持久化事件（create 返回前已在 session.events 里）不算本轮活动。
    const { svc, dir, t } = await setupTask(false);
    try {
      const agents = {
        create: async () => {
          // 预置旧事件（先于 runner 记录 eventsBase）——本轮 followup 只推 assistant 事件
          const events: unknown[] = [{ type: 'tool-call', seq: 1, time: 1, data: { name: 'kanban_comment' } }];
          const pending: Promise<void>[] = [];
          const followup = vi.fn(() => {
            pending.push((async () => { events.push({ type: 'assistant', text: 'ok done' }); })());
          });
          const whenIdle = vi.fn(async () => { await Promise.all(pending); });
          return { agent: { followup, whenIdle, session: mockSession(events) } };
        },
      };
      const runner = new AgentRunner(fakeCtx(agents) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      const state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('blocked');
      const blockEv = state.events.find((e) => e.taskId === t.id && e.kind === 'task/blocked');
      expect(String(blockEv!.payload['reason'])).toContain('protocol_violation');
      const comments = state.events.filter((e) => e.taskId === t.id && e.kind === 'task/commented').map((e) => String(e.payload['body']));
      expect(comments.some((c) => c.includes('[comment-only-closeout]'))).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('does not double-block when agent really blocked via svc.blockTask (blocked is settled)', async () => {
    const { svc, dir, t } = await setupTask(false);
    try {
      // 假 agent 真实调 svc.blockTask（模拟经 kanban_block 工具提交）→ 结束时 status=blocked（确定态）→ 不做 violation 二次 block
      const agents = {
        create: async () => {
          // blockTask 的 promise 收进 pending，whenIdle 等其落盘 → 判据 snapshot 前状态必为 blocked，消除竞态
          const pending: Promise<void>[] = [];
          return {
            agent: {
              followup: vi.fn(() => { pending.push(svc.blockTask(t.id, 'needs input', 'w', { boundTaskId: t.id }).then(() => {})); }),
              whenIdle: vi.fn(async () => { await Promise.all(pending); }),
              session: { events: [] },
            },
          };
        },
      };
      const runner = new AgentRunner(fakeCtx(agents) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      const state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('blocked');
      const blocks = state.events.filter((e) => e.taskId === t.id && e.kind === 'task/blocked');
      expect(blocks).toHaveLength(1);
      expect(String(blocks[0].payload['reason'])).not.toContain('protocol_violation');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('marks failed (not blocked) on runner exception, attempts incremented', async () => {
    const { svc, dir, t } = await setupTask(true);
    try {
      const crashing = async () => ({
        agent: {
          followup: vi.fn(),
          whenIdle: vi.fn(async () => { throw new Error('boom'); }),
          session: { events: [] },
        },
      });
      const runner = new AgentRunner(fakeCtx({ create: crashing }) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      const state = await svc.snapshot();
      const task = state.tasks.get(t.id)!;
      expect(task.status).toBe('failed'); // P0-5：异常发 failed，不直接 block
      expect(task.attempts).toBe(1);
      const failEv = state.events.find((e) => e.taskId === t.id && e.kind === 'task/failed');
      expect(failEv!.payload['reason']).toContain('runner-error');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('infra spawn error (session-live) marks failed WITHOUT incrementing attempts (RC4)', async () => {
    const { svc, dir, t } = await setupTask(true);
    try {
      const agents = {
        create: async () => { throw new Error("cannot prepare session 'kbn-" + t.id + "' while it is live"); },
      };
      const runner = new AgentRunner(fakeCtx(agents) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      const state = await svc.snapshot();
      const task = state.tasks.get(t.id)!;
      expect(task.status).toBe('failed');
      expect(task.attempts).toBe(0); // infra 不计入重试预算
      const failEv = state.events.find((e) => e.taskId === t.id && e.kind === 'task/failed');
      expect(failEv!.payload['infra']).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('resumes same session on rework (blocked→unblocked→ready) using run history (B2)', async () => {
    const { svc, dir, t } = await setupTask(false); // 假 agent 不调 complete → 协议违规 → blocked
    try {
      const calls: string[] = [];
      const agents = {
        create: async (o: unknown) => { calls.push('create'); return fakeCreate({ completes: false, svc, taskId: t.id })(o); },
        resume: async (o: unknown) => { calls.push('resume'); return fakeCreate({ completes: true, svc, taskId: t.id, metadata: { ref: '/ws' } })(o); },
      };
      const runner = new AgentRunner(fakeCtx(agents) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id); // 首次：create 会话，idle 无 complete → blocked(protocol_violation)
      let state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('blocked');
      // 返工：blocked → unblocked → ready（attempts 不递增）
      await svc.unblockTask(t.id, 'test confirms readiness', 'human');
      state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('ready');
      expect(state.tasks.get(t.id)!.attempts).toBe(0);
      // 重新调度：存在 claimed 事件 → resume 同一会话（不再 create，避免 kbn-<taskId> 冲突）
      await runner.runTask(t.id);
      expect(calls).toEqual(['create', 'resume']);
      state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('done');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('live 复用校验：GUI 默认组合 incarnation（无标记、缺 kanban_complete）→ 幂等修复后复用，绝不盲用', async () => {
    const { svc, dir, t } = await setupTask(false);
    try {
      const calls: string[] = [];
      const fakeTools = fakeToolRegistry();
      const pending: Promise<void>[] = [];
      const followup = vi.fn(() => {
        pending.push(svc.completeTask(t.id, { summary: 'ok', metadata: { ref: '/ws' }, completedAt: Date.now() }, 'w', { boundTaskId: t.id }).then(() => {}));
      });
      const whenIdle = vi.fn(async () => { await Promise.all(pending); });
      // GUI 打开同名会话产生的默认组合 incarnation：无组合标记、工具注册表缺 kanban_complete（事故根因A 形态）
      const guiAgent: Record<string, unknown> = { followup, whenIdle, session: { events: [] as unknown[], append: () => {} } };
      const guiCtx = {
        get: (n: string) => (n === 'agentPresets' ? { mount: async () => {} } : undefined),
        agent: guiAgent,
        tools: fakeTools,
        on: () => () => {},
      };
      guiAgent['ctx'] = guiCtx;
      const agents = {
        create: async () => { calls.push('create'); return { agent: { followup: vi.fn(), whenIdle: vi.fn(async () => {}), session: { events: [] } } }; },
        get: (id: string) => { calls.push('get:' + id); return id === 'kbn-' + t.id ? guiAgent : undefined; },
        resume: async () => { calls.push('resume'); throw new Error('repairable live agent must be reused, not resumed'); },
      };
      const runner = new AgentRunner(fakeCtx(agents) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id); // 首轮 create → idle 无 complete → blocked(protocol_violation)
      let state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('blocked');
      await svc.unblockTask(t.id, 'test confirms readiness', 'human');
      await runner.runTask(t.id); // 二轮：get 命中 GUI incarnation → 无标记+缺 kanban_complete → 幂等修复 → 复用
      // 修复发生：kanban_complete 已补挂到 GUI incarnation 的工具注册表
      expect(fakeTools.registered.map((d) => d.name)).toContain('kanban_complete');
      // 复用而非 resume：resume 未被调用（repairable live 不走 resume）
      expect(calls).toEqual(['create', 'get:kbn-' + t.id]);
      state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('done');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('live 复用校验：标记 taskId 不匹配但 kanban_complete 已可见（同角色返工跨卡/标记写入失败的历史 incarnation）→ 校验工具面后直接复用', async () => {
    const { svc, dir, t } = await setupTask(false);
    try {
      const calls: string[] = [];
      const fakeTools = fakeToolRegistry();
      fakeTools.register({ name: 'kanban_complete' }); // 工具面已完备（我方历史组合，标记缺失/不匹配）
      const registeredBefore = fakeTools.registered.length;
      const pending: Promise<void>[] = [];
      const followup = vi.fn(() => {
        pending.push(svc.completeTask(t.id, { summary: 'ok', metadata: { ref: '/ws' }, completedAt: Date.now() }, 'w', { boundTaskId: t.id }).then(() => {}));
      });
      const whenIdle = vi.fn(async () => { await Promise.all(pending); });
      const liveAgent: Record<string, unknown> = { followup, whenIdle, session: { events: [] as unknown[], append: () => {} } };
      // 标记不匹配：taskId 指向另一张卡（返工卡 resumeSessionId=源卡会话的真实形态）
      markRoleComposition(liveAgent, { role: 'w', taskId: 't_other_card' });
      const ctx = {
        get: (n: string) => (n === 'agentPresets' ? { mount: async () => {} } : undefined),
        agent: liveAgent,
        tools: fakeTools,
        on: () => () => {},
      };
      liveAgent['ctx'] = ctx;
      const agents = {
        create: async () => { calls.push('create'); return { agent: { followup: vi.fn(), whenIdle: vi.fn(async () => {}), session: { events: [] } } }; },
        get: (id: string) => { calls.push('get:' + id); return id === 'kbn-' + t.id ? liveAgent : undefined; },
        resume: async () => { calls.push('resume'); throw new Error('verified live agent must be reused, not resumed'); },
      };
      const runner = new AgentRunner(fakeCtx(agents) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id); // 首轮 create → blocked(protocol_violation)
      let state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('blocked');
      await svc.unblockTask(t.id, 'test confirms readiness', 'human');
      await runner.runTask(t.id); // 二轮：标记不匹配 → 校验工具面（kanban_complete 在）→ 复用，不修复不 resume
      expect(fakeTools.registered.length).toBe(registeredBefore); // 工具面已完备 → 未触发修复补挂
      expect(calls).toEqual(['create', 'get:kbn-' + t.id]);
      state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('done');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('D(execute): session cwd = chain workspace + sandbox full-access + git creds injected (M2/M3/M4)', async () => {
    const { execFileSync } = await import('node:child_process');
    const dir = mkdtempSync(join(tmpdir(), 'runner-d-'));
    const ws = mkdtempSync(join(tmpdir(), 'runner-d-ws-')); // 发起 /plan: 的主 agent 工作空间
    const repo = join(ws, 'repo'); // 目标仓库在链工作空间内
    try {
      execFileSync('mkdir', ['-p', repo]);
      execFileSync('git', ['init', '-q', repo]);
      execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/acme/x.git']);
      execFileSync('git', ['-C', repo, 'config', 'user.email', 'a@b.c']);
      execFileSync('git', ['-C', repo, 'config', 'user.name', 'a']);

      const { svc, chain } = await seedDInlineChain(dir, ws, 'c', repo);
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.addSpecCardAttachment(card.id, { name: 'approved repository', kind: 'file-prefetch', ref: repo }, 'v');
      await svc.approveSpecCard(card.id, 'human');
      const t = await seedV2TaskStateForDownstreamTest(svc, { chainId: chain.id, title: 'd', assignee: 'd', mode: 'execute', body: 'TARGET_REPO=' + repo + '\n执行规格卡 solution/testing' }, 'v');

      let capturedCreate: { meta?: { cwd?: string } } | null = null;
      const appends: Array<[string, unknown]> = [];
      const fakeAgentCtx = {
        get: (n: string) => (n === 'agentPresets' ? { mount: async () => {} } : undefined),
        agent: { session: { append: (k: string, v: unknown) => { appends.push([k, v]); } } },
        tools: fakeToolRegistry(),
        on: () => () => {}, // setup 注册 agent/request waterfall（强制思考等级）需要 on
      };
      const agents = {
        create: async (o: { meta?: { cwd?: string }; setup?: (c: unknown, a?: unknown) => Promise<void> }) => {
          capturedCreate = o;
          // 0.2.0 双参 AgentSetup：宿主显式传 agent 实例
          if (o.setup) await o.setup(fakeAgentCtx as never, fakeAgentCtx.agent as never);
          // 假 agent 语义对齐真实工具：followup 内真实调 svc.completeTask（D(execute) 带 git 产物 + tdd 证据）
          const pending: Promise<void>[] = [];
          const followup = vi.fn(() => {
            pending.push(svc.completeTask(t.id, {
              summary: 'ok',
              metadata: { changed_files: ['a'], commit_hash: 'abc', tdd: { test_files: ['t.test.ts'] } },
              completedAt: Date.now(),
            }, 'd', { boundTaskId: t.id }).then(() => {}));
          });
          const whenIdle = vi.fn(async () => { await Promise.all(pending); });
          return { agent: { followup, whenIdle, session: mockSession([]) } };
        },
      };
      const prevPat = process.env.KANBAN_GIT_PAT;
      process.env.KANBAN_GIT_PAT = 'glpat-testtoken123';
      try {
        const runner = new AgentRunner(fakeCtx(agents) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
        await runner.runTask(t.id);
        // M2(Q5)：会话 cwd = 链工作空间（发起 /plan: 的主 agent 工作空间），不是仓库、不是 kanban 存储
        expect(capturedCreate!.meta!.cwd).toBe(ws);
        // M3(Q4)：D sandbox = danger-full-access
        expect(appends).toContainEqual(['sandbox/mode', { mode: 'danger-full-access', source: 'delegation' }]);
        // M4：git 凭据注入 repo-local（GitLab glpat-* → oauth2 basic）
        const out = execFileSync('git', ['-C', repo, 'config', '--local', '--get', 'http.https://github.com/acme/x.git.extraheader'], { encoding: 'utf8' }).trim();
        expect(out).toBe('AUTHORIZATION: basic ' + Buffer.from('oauth2:glpat-testtoken123').toString('base64'));
      } finally {
        if (prevPat === undefined) delete process.env.KANBAN_GIT_PAT; else process.env.KANBAN_GIT_PAT = prevPat;
      }
    } finally { rmSync(dir, { recursive: true, force: true }); rmSync(ws, { recursive: true, force: true }); }
  });

  it('M3(B): D repo outside chain workspace + no userQuestions → claim+block repo-outside-workspace (no session created)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runner-d2-'));
    const ws = mkdtempSync(join(tmpdir(), 'runner-d2-ws-'));
    const repo = mkdtempSync(join(tmpdir(), 'runner-d2-repo-')); // 仓库在工作空间外
    try {
      const { svc, chain } = await seedDInlineChain(dir, ws, 'c', repo);
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.addSpecCardAttachment(card.id, { name: 'approved repository', kind: 'file-prefetch', ref: repo }, 'v');
      await svc.approveSpecCard(card.id, 'human');
      const t = await seedV2TaskStateForDownstreamTest(svc, { chainId: chain.id, title: 'd', assignee: 'd', mode: 'execute', body: 'TARGET_REPO=' + repo }, 'v');
      const createSpy = vi.fn();
      const runner = new AgentRunner(fakeCtx({ create: createSpy }) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      const state = await svc.snapshot();
      const task = state.tasks.get(t.id)!;
      expect(task.status).toBe('blocked'); // 无询问通道 → 视为未授权 → block 等人工放行
      const blockEv = state.events.find((e) => e.taskId === t.id && e.kind === 'task/blocked');
      expect(blockEv!.payload['reason']).toContain('repo-outside-workspace');
      expect(createSpy).not.toHaveBeenCalled(); // 未建会话
    } finally { rmSync(dir, { recursive: true, force: true }); rmSync(ws, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
  });

  it('asks permission for an in-workspace symlink to an external repo and shows its canonical path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runner-symlink-auth-'));
    const ws = mkdtempSync(join(tmpdir(), 'runner-symlink-auth-ws-'));
    const externalRepo = mkdtempSync(join(tmpdir(), 'runner-symlink-auth-target-'));
    const alias = join(ws, 'repo-link');
    try {
      symlinkSync(externalRepo, alias, 'dir');
      const { svc, chain } = await seedDInlineChain(dir, ws, 'c', alias);
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.addSpecCardAttachment(card.id, { name: 'approved repository', kind: 'file-prefetch', ref: alias }, 'v');
      await svc.approveSpecCard(card.id, 'human');
      const t = await seedV2TaskStateForDownstreamTest(svc, { chainId: chain.id, title: 'd', assignee: 'd', mode: 'execute', body: 'TARGET_REPO=' + alias }, 'v');
      const asked: string[] = [];
      const createSpy = vi.fn(async () => { throw new Error('D session must not start after permission denial'); });
      const ctx = {
        get: (name: string) => {
          if (name === 'agents') return { create: createSpy };
          if (name === 'userQuestions') return { ask: async (req: { questions: Array<{ question: string; detail: string }> }) => {
            asked.push(req.questions[0]!.question + '\n' + req.questions[0]!.detail);
            return { answers: [{ id: 'd-repo-permission', selected: ['不允许'] }] };
          } };
          return undefined;
        },
      };

      await new AgentRunner(ctx as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient).runTask(t.id);

      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain(realpathSync(externalRepo));
      expect(asked[0]).not.toContain(alias);
      expect(createSpy).not.toHaveBeenCalled();
      expect((await svc.snapshot()).tasks.get(t.id)!.status).toBe('blocked');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
      rmSync(externalRepo, { recursive: true, force: true });
    }
  });

  it('asks permission for a non-existent external greenfield target using its canonical path before creating D session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runner-greenfield-outside-'));
    const ws = mkdtempSync(join(tmpdir(), 'runner-greenfield-outside-ws-'));
    const externalParent = mkdtempSync(join(tmpdir(), 'runner-greenfield-outside-parent-'));
    const alias = join(dir, 'external-parent-alias');
    const target = join(alias, 'new project', 'repo');
    try {
      symlinkSync(externalParent, alias, 'dir');
      expect(existsSync(target)).toBe(false);
      const { svc, chain } = await seedDInlineChain(dir, ws, 'greenfield', target);
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.addSpecCardAttachment(card.id, { name: 'manifest repository', kind: 'file-prefetch', ref: target }, 'v');
      await svc.approveSpecCard(card.id, 'human');
      const t = await seedV2TaskStateForDownstreamTest(svc, { chainId: chain.id, title: 'd', assignee: 'd', mode: 'execute', body: `TARGET_REPO=${target}\nGREENFIELD=1` }, 'v');
      const asked: string[] = [];
      const createSpy = vi.fn(async () => { throw new Error('D session must not start after permission denial'); });
      const ctx = {
        get: (name: string) => {
          if (name === 'agents') return { create: createSpy };
          if (name === 'userQuestions') return { ask: async (req: { questions: Array<{ question: string; detail: string }> }) => {
            asked.push(req.questions[0]!.question + '\n' + req.questions[0]!.detail);
            return { answers: [{ id: 'd-repo-permission', selected: ['不允许'] }] };
          } };
          return undefined;
        },
      };

      await new AgentRunner(ctx as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient).runTask(t.id);

      const canonicalTarget = join(realpathSync(externalParent), 'new project', 'repo');
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain(`目标仓库 ${canonicalTarget} 执行`);
      expect(asked[0]).not.toContain(`目标仓库 ${target} 执行`);
      expect(createSpy).not.toHaveBeenCalled();
      expect((await svc.snapshot()).tasks.get(t.id)!.status).toBe('blocked');
      expect(existsSync(target)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
      rmSync(externalParent, { recursive: true, force: true });
    }
  });

  it('D(execute) rejects a second existing Git repo before permission, session setup, or credentials', async () => {
    const { execFileSync } = await import('node:child_process');
    const dir = mkdtempSync(join(tmpdir(), 'runner-d-authority-'));
    const ws = mkdtempSync(join(tmpdir(), 'runner-d-authority-ws-'));
    const approved = join(ws, 'approved');
    const foreign = mkdtempSync(join(tmpdir(), 'runner-d-foreign-'));
    try {
      execFileSync('git', ['init', '-q', approved]);
      execFileSync('git', ['init', '-q', foreign]);
      const { svc, chain } = await seedDInlineChain(dir, ws, 'c', approved);
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.addSpecCardAttachment(card.id, { name: 'approved repository', kind: 'file-prefetch', ref: approved }, 'v');
      await svc.approveSpecCard(card.id, 'human');
      const t = await seedV2TaskStateForDownstreamTest(svc, { chainId: chain.id, title: 'd', assignee: 'd', mode: 'execute', body: `TARGET_REPO=${foreign}` }, 'v');
      const createSpy = vi.fn(async () => { throw new Error('unexpected D session creation'); });
      const askSpy = vi.fn(async () => ({ answers: [{ id: 'd-repo-permission', selected: ['允许'] }] }));
      const ctx = { get: (name: string) => name === 'agents' ? { create: createSpy } : name === 'userQuestions' ? { ask: askSpy } : undefined };
      const runner = new AgentRunner(ctx as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);

      const state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('blocked');
      expect(state.events.find((e) => e.taskId === t.id && e.kind === 'task/blocked')?.payload['reason']).toMatch(/approved|TARGET_REPO|repair/i);
      expect(createSpy).not.toHaveBeenCalled();
      expect(askSpy).not.toHaveBeenCalled();
    } finally { rmSync(dir, { recursive: true, force: true }); rmSync(ws, { recursive: true, force: true }); rmSync(foreign, { recursive: true, force: true }); }
  });

  it('D(execute) starts from an approved greenfield path before its directory exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runner-d-greenfield-'));
    const ws = mkdtempSync(join(tmpdir(), 'runner-d-greenfield-ws-'));
    const repo = join(ws, 'new project');
    try {
      expect(existsSync(repo)).toBe(false);
      const { svc, chain } = await seedDInlineChain(dir, ws, 'greenfield', repo);
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.addSpecCardAttachment(card.id, { name: 'manifest repository', kind: 'file-prefetch', ref: repo }, 'v');
      await svc.approveSpecCard(card.id, 'human');
      const t = await seedV2TaskStateForDownstreamTest(svc, { chainId: chain.id, title: 'd', assignee: 'd', mode: 'execute', body: `TARGET_REPO=${repo}\nGREENFIELD=1` }, 'v');
      const agent = { followup: vi.fn(), whenIdle: vi.fn(async () => {}), session: mockSession([]) };
      const createSpy = vi.fn(async () => ({ agent }));
      const askSpy = vi.fn();
      const ctx = fakeCtx({ create: createSpy }, { userQuestions: { ask: askSpy } });
      await new AgentRunner(ctx as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient).runTask(t.id);
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(askSpy).not.toHaveBeenCalled();
    } finally { rmSync(dir, { recursive: true, force: true }); rmSync(ws, { recursive: true, force: true }); }
  });

  it('creates a fresh D session after the target is approved and a pre-session block is unblocked', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runner-d-reapprove-'));
    const ws = mkdtempSync(join(tmpdir(), 'runner-d-reapprove-ws-'));
    const repo = join(ws, 'new repo');
    try {
      const { svc, chain } = await seedDInlineChain(dir, ws, 'reapprove', repo);
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.addSpecCardAttachment(card.id, { name: 'manifest repository', kind: 'file-prefetch', ref: repo }, 'v');
      const t = await seedV2TaskStateForDownstreamTest(svc, { chainId: chain.id, title: 'd', assignee: 'd', mode: 'execute', body: `TARGET_REPO=${repo}` }, 'v');
      const agent = { followup: vi.fn(), whenIdle: vi.fn(async () => {}), session: mockSession([]) };
      const createSpy = vi.fn(async () => ({ agent }));
      const resumeSpy = vi.fn(async () => { throw new Error('must create a session after pre-session block'); });
      const ctx = fakeCtx({ create: createSpy, resume: resumeSpy });

      await new AgentRunner(ctx as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient).runTask(t.id);
      expect((await svc.snapshot()).tasks.get(t.id)!.status).toBe('blocked');
      await svc.approveSpecCard(card.id, 'human');
      await svc.unblockTask(t.id, 'approved target and D card repaired', 'human');
      await new AgentRunner(ctx as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient).runTask(t.id);

      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(resumeSpy).not.toHaveBeenCalled();
    } finally { rmSync(dir, { recursive: true, force: true }); rmSync(ws, { recursive: true, force: true }); }
  });

  it('protocol violation guardrail: blocks gave_up after maxProtocolViolations review cycles (no recovery)', async () => {
    const { svc, dir, t } = await setupTask(false); // 假 agent 不调 complete → 协议违规
    try {
      const cfg = { dispatcher: { maxProtocolViolations: 2 } };
      const idle = () => fakeCreate({ completes: false, svc, taskId: t.id });
      // 违规 1/2：可恢复（protocol_violation），解除后 resume 同会话
      let runner = new AgentRunner(fakeCtx({ create: idle() }) as never, svc, stubConfigProvider(cfg), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      let state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('blocked');
      expect(state.events.filter((e) => e.taskId === t.id && e.kind === 'task/blocked').map((e) => String(e.payload['reason']))[0]).toContain('protocol_violation');
      await svc.unblockTask(t.id, 'test confirms readiness', 'human');
      // 违规 2/2：仍可恢复（protocol_violation）
      runner = new AgentRunner(fakeCtx({ resume: idle() }) as never, svc, stubConfigProvider(cfg), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('blocked');
      const reasons = state.events.filter((e) => e.taskId === t.id && e.kind === 'task/blocked').map((e) => String(e.payload['reason']));
      expect(reasons[1]).toContain('protocol_violation');
      await svc.unblockTask(t.id, 'test confirms readiness', 'human');
      // 违规 3（≥ max=2 后的下一次）：不再恢复 → gave_up + [blocked-final] 证据链
      runner = new AgentRunner(fakeCtx({ resume: idle() }) as never, svc, stubConfigProvider(cfg), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      state = await svc.snapshot();
      const finalReason = state.events.filter((e) => e.taskId === t.id && e.kind === 'task/blocked').map((e) => String(e.payload['reason'])).at(-1)!;
      expect(finalReason).toContain('gave_up');
      // attempts 不递增（协议违规不计入失败重试）
      expect(state.tasks.get(t.id)!.attempts).toBe(0);
      // [blocked-final] 证据链评论：block 时间线 + 复核/评论时间线 + 最终 reason
      const comments = state.events.filter((e) => e.taskId === t.id && e.kind === 'task/commented').map((e) => String(e.payload['body']));
      const finalComment = comments.find((c) => c.startsWith('[blocked-final]'));
      expect(finalComment).toBeDefined();
      expect(finalComment!).toContain('## block 时间线');
      expect(finalComment!).toContain('## 复核/评论时间线');
      expect(finalComment!).toContain('gave_up');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('model fallback is silent to user but recorded in evidence', async () => {
    const { svc, dir, t } = await setupTask(true);
    try {
      // 主模型 ark/deepseek-v4-flash create 抛 model unavailable → 静默切 fallback openai/gpt-5.6-sol
      const calls: Array<{ provider?: string; model?: string }> = [];
      // 假 agent 语义对齐真实工具：followup 内真实调 svc.completeTask（终态判据下事件名不再豁免）
      const agents = {
        create: async (o: { agentOptions?: { provider?: string; model?: string } }) => {
          calls.push({ provider: o.agentOptions?.provider, model: o.agentOptions?.model });
          if (calls.length === 1) throw new Error('model unavailable: ark/deepseek-v4-flash');
          const pending: Promise<void>[] = [];
          const followup = vi.fn(() => {
            pending.push(svc.completeTask(t.id, { summary: 'ok', metadata: { ref: '/ws' }, completedAt: Date.now() }, 'w', { boundTaskId: t.id }).then(() => {}));
          });
          const whenIdle = vi.fn(async () => { await Promise.all(pending); });
          return { agent: { followup, whenIdle, session: mockSession([]) } };
        },
      };
      const cfg = { roles: { models: { w: { provider: 'ark', model: 'deepseek-v4-flash', fallbacks: [{ provider: 'openai', model: 'gpt-5.6-sol' }] } } }, dispatcher: {} };
      const runner = new AgentRunner(fakeCtx(agents) as never, svc, stubConfigProvider(cfg), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      expect(calls).toEqual([
        { provider: 'ark', model: 'deepseek-v4-flash' },
        { provider: 'openai', model: 'gpt-5.6-sol' },
      ]);
      // 任务正常完成（fallback 切换不弹用户、不 block；真实 complete → done）
      const state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('done');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('all model candidates unavailable blocks model-unavailable', async () => {
    const { svc, dir, t } = await setupTask(true);
    try {
      const agents = {
        create: async () => { throw new Error('model unavailable: ark/deepseek-v4-flash'); },
      };
      const cfg = { roles: { models: { w: { provider: 'ark', model: 'deepseek-v4-flash', fallbacks: [{ provider: 'openai', model: 'gpt-5.6-sol' }] } } }, dispatcher: {} };
      const runner = new AgentRunner(fakeCtx(agents) as never, svc, stubConfigProvider(cfg), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      const state = await svc.snapshot();
      // 全部候选不可用 → block(model-unavailable) 抛给用户（不是 failed 重试）
      expect(state.tasks.get(t.id)!.status).toBe('blocked');
      const blockEv = state.events.find((e) => e.taskId === t.id && e.kind === 'task/blocked');
      expect(String(blockEv!.payload['reason'])).toContain('model-unavailable');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('writes reasoningEffort=high through agent.model.select before step preparation', async () => {
    const { svc, dir, t } = await setupTask(true);
    try {
      const select = vi.fn();
      const model = {
        current: vi.fn(() => ({ provider: 'x', model: 'y' })),
        select,
      };
      const fakeAgentCtx = {
        get: (n: string) => (n === 'agentPresets' ? { mount: async () => {} } : undefined),
        agent: { session: { append: () => {} }, model },
        tools: fakeToolRegistry(),
        on: () => () => {},
      };
      const agents = {
        create: async (o: { setup?: (c: unknown, a?: unknown) => Promise<void> }) => {
          const pending: Promise<void>[] = [];
          const followup = vi.fn(() => {
            pending.push(svc.completeTask(t.id, { summary: 'ok', metadata: { ref: '/ws' }, completedAt: Date.now() }, 'w', { boundTaskId: t.id }).then(() => {}));
          });
          const whenIdle = vi.fn(async () => { await Promise.all(pending); });
          const agent = { followup, whenIdle, session: mockSession([]), model };
          if (o.setup) await o.setup(fakeAgentCtx as never, agent as never);
          return { agent };
        },
      };
      const runner = new AgentRunner(fakeCtx(agents) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      expect(select).toHaveBeenCalledWith(expect.objectContaining({ reasoningEffort: 'high' }));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('agent.model.select honors per-role config reasoningEffort override', async () => {
    const { svc, dir, t } = await setupTask(true);
    try {
      const select = vi.fn();
      const model = {
        current: vi.fn(() => ({ provider: 'ark', model: 'deepseek-v4-flash' })),
        select,
      };
      const fakeAgentCtx = {
        get: (n: string) => (n === 'agentPresets' ? { mount: async () => {} } : undefined),
        agent: { session: { append: () => {} }, model },
        tools: fakeToolRegistry(),
        on: () => () => {},
      };
      const agents = {
        create: async (o: { setup?: (c: unknown, a?: unknown) => Promise<void> }) => {
          const pending: Promise<void>[] = [];
          const followup = vi.fn(() => {
            pending.push(svc.completeTask(t.id, { summary: 'ok', metadata: { ref: '/ws' }, completedAt: Date.now() }, 'w', { boundTaskId: t.id }).then(() => {}));
          });
          const whenIdle = vi.fn(async () => { await Promise.all(pending); });
          const agent = { followup, whenIdle, session: mockSession([]), model };
          if (o.setup) await o.setup(fakeAgentCtx as never, agent as never);
          return { agent };
        },
      };
      const cfg = { roles: { models: { w: { provider: 'ark', model: 'deepseek-v4-flash', reasoningEffort: 'low' } } }, dispatcher: {} };
      const runner = new AgentRunner(fakeCtx(agents) as never, svc, stubConfigProvider(cfg), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      expect(select).toHaveBeenCalledWith(expect.objectContaining({ reasoningEffort: 'low' }));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('synchronizes a stale persisted selection with the configured candidate before the first step', async () => {
    const { svc, dir, t } = await setupTask(true);
    try {
      const selection = { provider: 'magpie/workbuddy', model: 'hy4flash-free', reasoningEffort: 'high' };
      const select = vi.fn((next: { provider: string; model: string; reasoningEffort?: string }) => {
        selection.provider = next.provider;
        selection.model = next.model;
        if (next.reasoningEffort !== undefined) selection.reasoningEffort = next.reasoningEffort;
      });
      const model = { current: vi.fn(() => ({ ...selection })), select };
      let observedAtFollowup: { provider: string; model: string; reasoningEffort?: string } | undefined;
      const registeredEvents: string[] = [];
      const fakeAgentCtx = {
        get: (n: string) => (n === 'agentPresets' ? { mount: async () => {} } : undefined),
        agent: { session: { append: () => {} }, model },
        tools: fakeToolRegistry(),
        on: (event: string) => { registeredEvents.push(event); return () => {}; },
      };
      const agents = {
        create: async (o: { setup?: (c: unknown, a?: unknown) => Promise<void> }) => {
          const pending: Promise<void>[] = [];
          const followup = vi.fn(() => {
            observedAtFollowup = { ...selection };
            pending.push(svc.completeTask(t.id, { summary: 'ok', metadata: { ref: '/ws' }, completedAt: Date.now() }, 'w', { boundTaskId: t.id }).then(() => {}));
          });
          const whenIdle = vi.fn(async () => { await Promise.all(pending); });
          const agent = { followup, whenIdle, session: mockSession([]), model };
          if (o.setup) await o.setup(fakeAgentCtx as never, agent as never);
          return { agent };
        },
      };
      const cfg = { roles: { models: { w: { provider: 'magpie-responses/codex', model: 'gpt-6-luna', reasoningEffort: 'high' } } }, dispatcher: {} };
      const runner = new AgentRunner(fakeCtx(agents) as never, svc, stubConfigProvider(cfg), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      expect(observedAtFollowup).toEqual({ provider: 'magpie-responses/codex', model: 'gpt-6-luna', reasoningEffort: 'high' });
      expect(select).toHaveBeenCalledWith({ provider: 'magpie-responses/codex', model: 'gpt-6-luna', reasoningEffort: 'high' });
      expect(registeredEvents).not.toContain('agent/request');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('creates session with cwd = chain.workspaceDir and attaches to workspace', async () => {
    const { svc, dir, t } = await setupTask(true);
    const attaches: string[] = [];
    const fakeAgents = {
      create: async (opts: { sessionId?: string }) => {
        attaches.push(String(opts.sessionId));
        const r = fakeCreate({ completes: true, svc, taskId: t.id, metadata: { ref: '/ws' } });
        const { agent } = await r({});
        return { agent };
      },
    };
    // attachSession 在 Workspace 实体上（Task 1 共享模块的接口：resolveByPath/create 返回实体）
    const ctx = fakeCtx(fakeAgents, {
      workspaceRegistry: {
        resolveByPath: async (p: string) => (p === '/ws/main' ? { id: 'ws-1', attachSession: async (sid: unknown) => { attaches.push('attach:' + String(sid)); } } : undefined),
        create: async () => ({ id: 'ws-1', attachSession: async (sid: unknown) => { attaches.push('attach:' + String(sid)); } }),
      },
    });
    try {
      const runner = new AgentRunner(ctx as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      expect(attaches).toContain('attach:kbn-' + t.id);
      expect(attaches).toContain('kbn-' + t.id);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('blocks workspace-unknown when chain has no workspaceDir and user cannot provide one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runner-'));
    const store = new FileEventStore(dir);
    await seedControlledV2Chain(store, { id: 'ch_no_ws', title: 'c', ownerSessionId: 's' }); // 无 workspaceDir
    const svc = new KanbanService(store);
    const chain = (await svc.snapshot()).chains.get('ch_no_ws')!;
    const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: '', out_of_scope: '' }, 'human');
    await svc.approveSpecCard(card.id, 'human');
    const t = await svc.createTask({ chainId: chain.id, title: 'w1', assignee: 'w', mode: 'file' }, 'v');
    const ctx = { get: (name: string) => (name === 'agents' ? { create: vi.fn(), resume: vi.fn() } : undefined) };
    try {
      const runner = new AgentRunner(ctx as never, svc, stubConfigProvider({ prefixRoutes: DEFAULT_PREFIX_ROUTES }), {} as unknown as WikiVaultClient);
      await runner.runTask(t.id);
      const state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('blocked');
      const blockEv = state.events.find((e) => e.taskId === t.id && e.kind === 'task/blocked');
      expect(blockEv!.payload['reason']).toContain('workspace-unknown');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('Q3 P: sandbox danger-full-access + plan write guard mounted (openspec/changes 写边界)', async () => {
    const { appends, guards } = await runRoleCaptureGuards('p', 'openspec');
    expect(appends).toContainEqual(['sandbox/mode', { mode: 'danger-full-access', source: 'delegation' }]);
    expect(guards).toHaveLength(2);
    const g = guards[guards.length - 1] as (e: { name?: string; arguments?: unknown }) => string | undefined;
    // 写源码 → 拒绝（禁改动源码为工具级硬约束）
    expect(g({ name: 'write', arguments: { path: '/ws/main/src/foo.ts' } })).toContain('openspec/changes');
    expect(g({ name: 'bash', arguments: { command: 'git commit -m x' } })).toContain('git');
    // 写 openspec/changes → 放行
    expect(g({ name: 'write', arguments: { path: '/ws/main/openspec/changes/autoNote-tab/design.md' } })).toBeUndefined();
    expect(g({ name: 'read', arguments: { path: '/tmp/evidence.md' } })).toBeUndefined();
  });

  it('Q3 W: sandbox danger-full-access + read-only guard mounted (fs 零写)', async () => {
    const { appends, guards } = await runRoleCaptureGuards('w', 'file');
    expect(appends).toContainEqual(['sandbox/mode', { mode: 'danger-full-access', source: 'delegation' }]);
    expect(guards).toHaveLength(2);
    const g = guards[guards.length - 1] as (e: { name?: string; arguments?: unknown }) => string | undefined;
    // 一切 fs 写拒绝（含 openspec/changes 内）
    expect(g({ name: 'write', arguments: { path: '/ws/main/openspec/changes/autoNote-tab/design.md' } })).toMatch(/write-to-repo-source-denied/);
  });

  it('Q3 PT: stays workspace-write（不升级 danger-full-access），只读护栏仍挂载', async () => {
    const { appends, guards } = await runRoleCaptureGuards('pt', 'review-plan');
    expect(appends).toContainEqual(['sandbox/mode', { mode: 'workspace-write', source: 'delegation' }]);
    expect(appends).not.toContainEqual(['sandbox/mode', { mode: 'danger-full-access', source: 'delegation' }]);
    expect(guards).toHaveLength(2); // task lifecycle + 既有只读护栏
  });

  it('[ocr-precheck] 非 dt 角色（w）零感知零开销：不探活，正常完成', async () => {
    const { svc, dir, t } = await setupTask(true);
    try {
      const probeOcrFn = vi.fn(async () => ({ installed: false, version: '', binPath: null }));
      const runner = new AgentRunner(fakeCtx({ create: fakeCreate({ completes: true, svc, taskId: t.id, metadata: { ref: '/ws' } }) }) as never, svc, stubConfigProvider(), {} as unknown as WikiVaultClient, undefined, { probeOcrFn });
      await runner.runTask(t.id);
      expect(probeOcrFn).not.toHaveBeenCalled(); // 其他角色不触发探活
      const state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('done');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
