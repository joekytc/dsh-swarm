import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { runtimeAttemptKey } from '../../src/domain/runtime-execution.js';
import { bindRuntimeActivation, createTaskSetup } from '../../src/dispatcher/runner-setup.js';
import { runtimeControlFor } from '../../src/services/runtime-control.js';
import { bindRuntimeIdentity, runtimeIdentityForAgent } from '../../src/services/runtime-identity-binding.js';
import type { RuntimeQuiescenceHost } from '../../src/services/runtime-host-quiescence.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { approvedPolicyAdmission } from '../helpers/v2-admission-fixture.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function runtimeSetup() {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-pre-step-'));
  dirs.push(dir);
  const fixture = contractFixture();
  dirs.push(fixture.tempDir);
  const service = new KanbanService(new FileEventStore(join(dir, 'events')), undefined, undefined, undefined, () => 'open');
  const approval = {
    ...fixture.index.approvals.get('approval-a')!,
    candidateDigest: fixture.policy.ref.digest,
    context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
  };
  const admission = approvedPolicyAdmission(fixture.policy, approval, 'open');
  const chain = await service.createChain({
    title: 'pre-step activation', ownerSessionId: 'owner', workspaceDir: fixture.tempDir, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
  }, 'human');
  const spec = await service.createSpecCard(chain.id, {
    problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
  }, 'human');
  await service.approveSpecCard(spec.id, 'human');
  const task = await service.createTask({ chainId: chain.id, title: 'V', assignee: 'v', mode: 'kb' }, 'v');
  const target = { kind: 'task' as const, chainId: chain.id, taskId: task.id };
  const round = await service.openRuntimeRound(target);
  const identity = await service.reserveRuntimeAttempt(target, round.id);
  const tools = new Map<string, unknown>();
  const toolRegistry = {
    register(definition: { name?: string }) { if (definition.name) tools.set(definition.name, definition); return () => tools.delete(definition.name ?? ''); },
    get(name: string) { return tools.get(name); },
    guard() { return () => {}; },
    restrict() { return () => {}; },
  };
  const handlers = new Map<string, unknown>();
  const hostServices = new Map<string, unknown>();
  const agentCtx = {
    tools: toolRegistry,
    get(name: string) { return name === 'tools' ? toolRegistry : hostServices.get(name); },
    on(name: string, handler: unknown) { handlers.set(name, handler); return () => handlers.delete(name); },
    effect(register: () => () => void) { return register(); },
  };
  const setup = createTaskSetup({
    ctx: { get: (name: string) => hostServices.get(name) } as never,
    kanban: service,
    wiki: {} as never,
    configProvider: { getEffective: () => ({ roles: { models: {} } }), mode: 'remote' } as never,
  }, {
    task, taskId: task.id, isDExecute: false, dRepo: null, sessionCwd: fixture.tempDir,
    runtimeIdentity: identity,
    getRuntimeActivationContext: () => ({
      roleContextDigest: 'a'.repeat(64),
      taskFactsDigest: 'b'.repeat(64),
      contractRefs: [],
    }),
  });
  const agent = {
    id: identity.sessionId,
    status: 'idle' as 'idle' | 'running',
    session: { header: { id: identity.sessionId }, seq: 18, append() {} },
    cancel() { this.status = 'idle'; },
    whenIdle: async () => undefined,
  };
  await setup(agentCtx as never, agent as never);
  const preStep = handlers.get('agent/pre-step');
  expect(preStep).toBeTypeOf('function');
  return {
    service, task, identity, agent,
    preStep: preStep as (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>,
    agentCtx, handlers, hostServices,
  };
}

describe('runtime pre-step activation', () => {
  it('records an approved D revision only after the real attempt starts', async () => {
    const runtime = await runtimeSetup();
    const snapshot = runtime.service.snapshotSync.bind(runtime.service);
    const record = vi.spyOn(runtime.service, 'recordRevisionActivation').mockResolvedValue(undefined as never);
    vi.spyOn(runtime.service, 'snapshotSync').mockImplementation(() => {
      const state = snapshot();
      if (state.tasks.get(runtime.task.id)?.status !== 'running') return state;
      const task = { ...state.tasks.get(runtime.task.id)!, assignee: 'd' as const, mode: 'execute' as const };
      const tasks = new Map(state.tasks).set(task.id, task);
      const contracts = state.contracts!;
      return {
        ...state,
        tasks,
        contracts: {
          ...contracts,
          revisionRequests: new Map([['revision', {
            chainId: task.chainId, taskId: task.id, candidate: { id: 'candidate' },
          } as never]]),
          recoveries: new Map([['revision:candidate', { step: 'ready' } as never]]),
        },
      };
    });
    await runtime.preStep({
      agent: runtime.agent, turn: 1, step: 1, signal: new AbortController().signal, messages: [],
    }, async () => ({ kind: 'enter', messages: [] }));
    expect(record).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledWith({ candidateId: 'candidate', outcome: 'activated' }, 'system');
    expect(snapshot().tasks.get(runtime.task.id)?.status).toBe('running');
  });

  it('leaves a rejected pre-step ready and activates one admitted attempt once across steps', async () => {
    const first = await runtimeSetup();
    const signal = new AbortController().signal;
    const payload = {
      agent: first.agent,
      turn: 1, step: 1, signal, messages: [],
    };
    const rejected = await first.preStep(payload, async () => ({ kind: 'reject' }));
    expect(rejected).toEqual({ kind: 'reject' });
    expect((await first.service.snapshot()).tasks.get(first.task.id)?.status).toBe('ready');
    expect((await first.service.snapshot()).events.some(event => event.kind === 'runtime/attempt-started')).toBe(false);

    await expect(first.preStep({
      ...payload, agent: { session: { header: { id: 'different-session' }, seq: 18 } },
    }, async () => ({ kind: 'enter', messages: [] }))).rejects.toThrow(/session identity mismatch/);
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(first.preStep({ ...payload, signal: cancelled.signal }, async () => ({ kind: 'enter', messages: [] })))
      .rejects.toThrow(/activation cancelled/);
    expect((await first.service.snapshot()).tasks.get(first.task.id)?.status).toBe('ready');

    const entered = await first.preStep(payload, async () => ({ kind: 'enter', messages: [] }));
    expect(entered).toMatchObject({ kind: 'enter' });
    const nextStep = await first.preStep({ ...payload, step: 2 }, async () => ({ kind: 'enter', messages: [] }));
    expect(nextStep).toMatchObject({ kind: 'enter' });
    const state = await first.service.snapshot();
    expect(state.tasks.get(first.task.id)?.status).toBe('running');
    expect(state.runtime.attempts.get(JSON.stringify([
      JSON.stringify(['task', first.identity.target.chainId, first.task.id]),
      first.identity.roundId, first.identity.attemptId, first.identity.sessionId,
    ]))?.status).toBe('active');
    expect(state.events.filter(event => event.kind === 'runtime/attempt-started')).toHaveLength(1);
  });

  it('rejects a different unbound Agent even when its session header matches', async () => {
    const runtime = await runtimeSetup();
    const impostor = {
      id: runtime.agent.id,
      status: 'idle' as const,
      session: { header: { id: runtime.identity.sessionId }, seq: 18, append() {} },
    };
    const signal = new AbortController().signal;
    await expect(runtime.preStep({
      agent: impostor, turn: 1, step: 1, signal, messages: [],
    }, async () => ({ kind: 'enter', messages: [] }))).rejects.toThrow(/runtime attempt identity binding is unavailable/);
    expect(runtime.service.snapshotSync().tasks.get(runtime.task.id)?.status).toBe('ready');
    expect(runtime.service.snapshotSync().runtime.attempts.get(runtimeAttemptKey(runtime.identity))?.status).toBe('reserved');
  });

  /** A late pre-step from a Host turn that outlived its attempt must stop before
   *  the model can issue another tool call. The attempt was already settled by
   *  the tool-limit interruption; this is a stale turn, not a new activation. */
  it('rejects a late pre-step after the attempt was settled without reactivating it', async () => {
    const runtime = await runtimeSetup();
    await runtime.service.interruptRuntime(runtime.identity, {
      id: 'late-pre-step-interruption',
      identity: runtime.identity,
      target: runtime.identity.target,
      code: 'tool-limit',
      category: 'session-protocol',
      source: 'tool',
      confidence: 'verified',
      detail: 'late pre-step regression',
      evidenceRefs: [],
    });
    const state = runtime.service.snapshotSync();
    expect(state.runtime.attempts.get(runtimeAttemptKey(runtime.identity))?.status).toBe('settled');

    await expect(runtime.preStep({
      agent: runtime.agent, turn: 2, step: 1, signal: new AbortController().signal, messages: [],
    }, async () => ({ kind: 'enter', messages: [] }))).rejects.toThrow(/terminal-attempt|settled/i);

    const after = runtime.service.snapshotSync();
    expect(after.events.filter(event => event.kind === 'runtime/attempt-started')).toEqual([]);
    expect(after.runtime.attempts.get(runtimeAttemptKey(runtime.identity))?.status).toBe('settled');
  });

  it('allows interrupted chat and read tools without reopening or executing the card', async () => {
    const runtime = await runtimeSetup();
    await runtime.service.interruptRuntime(runtime.identity, {
      id: 'user-stopped', identity: runtime.identity, target: runtime.identity.target,
      code: 'user-cancelled', category: 'session-protocol', source: 'host',
      confidence: 'verified', detail: 'user stopped', evidenceRefs: [],
    });
    const cancel = vi.spyOn(runtime.agent, 'cancel');
    await expect(runtime.preStep({
      agent: runtime.agent, turn: 2, step: 1, signal: new AbortController().signal,
      messages: [{ id: 'question', role: 'user', source: { kind: 'user', rpcId: 'rpc' },
        content: [{ type: 'text', text: '为什么停止？' }] }],
    }, async () => ({ kind: 'enter', messages: [] }))).resolves.toMatchObject({ kind: 'enter' });
    const execute = runtime.handlers.get('tools/execute') as (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>;
    const exec = { agent: runtime.agent, signal: new AbortController().signal, callId: 'paused', arguments: {} };
    const next = vi.fn(async () => ({ isError: false, value: {}, content: [] }));
    await expect(execute({ ...exec, name: 'kanban_chain' }, next)).resolves.toMatchObject({ isError: false });
    for (const name of ['kanban_complete', 'bash', 'write']) {
      await expect(execute({ ...exec, name }, next)).rejects.toThrow(/中断/);
    }
    expect(next).toHaveBeenCalledTimes(1);
    await expect(runtime.preStep({ agent: runtime.agent, turn: 2, step: 2, signal: new AbortController().signal,
      messages: [] }, async () => ({ kind: 'enter', messages: [] }))).resolves.toMatchObject({ kind: 'enter' });
    await expect(runtime.preStep({ agent: runtime.agent, turn: 3, step: 1, signal: new AbortController().signal,
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '再解释一下' }] }],
    }, async () => ({ kind: 'enter', messages: [] }))).resolves.toMatchObject({ kind: 'enter' });
    expect(cancel).not.toHaveBeenCalled();
    const state = runtime.service.snapshotSync();
    expect(state.tasks.get(runtime.task.id)?.status).toBe('interrupted');
    expect(state.runtime.continueReceipts.size).toBe(0);
    expect(state.runtime.attempts.get(runtimeAttemptKey(runtime.identity))?.status).toBe('settled');
  });
  it('continues conversation after a completed task without reopening the attempt', async () => {
    const runtime = await runtimeSetup();
    await runtime.service.interruptRuntime(runtime.identity, {
      id: 'prior-stop', identity: runtime.identity, target: runtime.identity.target,
      code: 'user-cancelled', category: 'session-protocol', source: 'host',
      confidence: 'verified', detail: 'user stopped', evidenceRefs: [],
    });
    const snapshot = runtime.service.snapshotSync.bind(runtime.service);
    vi.spyOn(runtime.service, 'snapshotSync').mockImplementation(() => {
      const state = snapshot();
      state.tasks.set(runtime.task.id, { ...state.tasks.get(runtime.task.id)!, status: 'done' });
      return state;
    });
    const cancel = vi.spyOn(runtime.agent, 'cancel');
    await expect(runtime.preStep({
      agent: runtime.agent, turn: 2, step: 1, signal: new AbortController().signal,
      messages: [{ id: 'question', role: 'user', source: { kind: 'user', rpcId: 'rpc' },
        content: [{ type: 'text', text: '查看结果' }] }],
    }, async () => ({ kind: 'enter', messages: [] }))).resolves.toMatchObject({ kind: 'enter' });
    expect(cancel).not.toHaveBeenCalled();
    const execute = runtime.handlers.get('tools/execute') as (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>;
    const exec = { agent: runtime.agent, signal: new AbortController().signal, callId: 'done-chat', arguments: {} };
    const allowed = vi.fn(async () => ({ isError: false, value: {}, content: [] }));
    await expect(execute({ ...exec, name: 'kanban_chain' }, allowed)).resolves.toMatchObject({ isError: false });
    const denied = vi.fn();
    await expect(execute({ ...exec, callId: 'done-write', name: 'kanban_complete' }, denied)).rejects.toThrow(/任务已完成/);
    expect(denied).not.toHaveBeenCalled();
  });

  it('continues the interrupted task from natural language in its own card session', async () => {
    const runtime = await runtimeSetup();
    const interruptionId = 'card-local-natural-continue';
    await runtime.service.interruptRuntime(runtime.identity, {
      id: interruptionId,
      identity: runtime.identity,
      target: runtime.identity.target,
      code: 'runtime-unavailable',
      category: 'environment-unavailable',
      source: 'gate',
      confidence: 'verified',
      detail: 'trusted lint adapter unavailable',
      evidenceRefs: [],
    });
    runtime.hostServices.set('agents', {
      get: (id: string) => id === runtime.agent.id ? runtime.agent : undefined,
      list: () => [runtime.agent],
      isOwnedBy: () => false,
    });
    runtime.hostServices.set('terminals', { list: () => [], kill: async () => true, hasOwnerActivity: () => false });
    runtime.hostServices.set('jobs', { list: () => [], kill: () => 'already-finished', wait: async () => ({ status: 'completed' }) });
    runtime.hostServices.set('subagents', { listDescendants: async () => [] });
    const userMessage = {
      id: 'role-user-message',
      role: 'user',
      source: { kind: 'user', rpcId: 'role-user-rpc' },
      content: [{ type: 'text', text: '服务已恢复，请继续本卡' }],
    };

    const decision = await runtime.preStep({
      agent: runtime.agent, turn: 2, step: 1, signal: new AbortController().signal, messages: [userMessage],
    }, async () => ({ kind: 'enter', messages: [] }));
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(decision).toEqual({ kind: 'reject' });
    expect(runtime.agent.cancel).toBeDefined();
    const state = runtime.service.snapshotSync();
    expect(state.tasks.get(runtime.task.id)?.status).toBe('ready');
    expect([...state.runtime.continueReceipts.values()]).toContainEqual(expect.objectContaining({
      sourceKind: 'role-user',
      expectedInterruptionId: interruptionId,
      continuationNote: '服务已恢复，请继续本卡',
    }));
    expect([...state.runtime.rounds.values()].some(round =>
      round.target.kind === 'task' && round.target.taskId === runtime.task.id && round.cause === 'continue',
    )).toBe(true);
  });

  it('binds a live Agent to the current attempt and preserves late result identity across recovery', async () => {
    const runtime = await runtimeSetup();
    expect(runtimeIdentityForAgent(runtime.agent)).toEqual(runtime.identity);
    const signal = new AbortController().signal;
    const preStep = runtime.handlers.get('agent/pre-step') as (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>;
    await preStep({
      agent: runtime.agent, turn: 1, step: 1, signal, messages: [],
    }, async () => ({ kind: 'enter', messages: [] }));
    const execute = runtime.handlers.get('tools/execute') as (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>;
    await execute({
      name: 'kanban_comment', callId: 'late-call-before-rebind', rootCallId: 'late-call-before-rebind',
      arguments: {}, signal, agent: runtime.agent,
    }, async () => ({ isError: false, value: { ok: true }, content: [] }));

    // An environment obstacle is an interruption: the same card continues on
    // itself through the controlled continuation path, without a blocked
    // disposition and without requiring the Host to be proven silent.
    const target = { kind: 'task' as const, chainId: runtime.task.chainId, taskId: runtime.task.id };
    const host: RuntimeQuiescenceHost = {
      agents: {
        get: (id: string) => id === runtime.agent.id ? runtime.agent : undefined,
        list: () => [runtime.agent],
        isOwnedBy: () => false,
      },
      terminals: { list: () => [], kill: async () => true, hasOwnerActivity: () => false },
      subagents: { listDescendants: async () => [] },
    };
    const interruptionId = 'interruption-runner-rebind';
    await runtime.service.interruptRuntime(runtime.identity, {
      id: interruptionId, identity: runtime.identity, target, code: 'runtime-unavailable',
      category: 'environment-unavailable', source: 'host', confidence: 'verified',
      detail: 'human requested a safe continuation', evidenceRefs: [],
    });
    const recovered = await runtimeControlFor(runtime.service).continueFromBoard({
      requestId: 'runner-rebind-board-action', target, expectedInterruptionId: interruptionId,
      continuationNote: 'Continue only after Host quiescence.',
    }, host);
    expect(recovered).toMatchObject({ ok: true });
    if (!recovered.ok) throw new Error('blocked continuation failed: ' + recovered.code);
    const nextIdentity = await runtime.service.reserveRuntimeAttempt(
      { kind: 'task', chainId: runtime.task.chainId, taskId: runtime.task.id }, recovered.roundId,
    );
    expect(nextIdentity.sessionId).toBe(runtime.identity.sessionId);
    bindRuntimeIdentity(runtime.agent, nextIdentity);
    await expect(preStep({
      agent: runtime.agent, turn: 2, step: 1, signal, messages: [],
    }, async () => ({ kind: 'enter', messages: [] }))).rejects.toThrow(/context evidence is unavailable for the current attempt/);
    expect(runtime.service.snapshotSync().runtime.attempts.get(runtimeAttemptKey(nextIdentity))?.status).toBe('reserved');
    bindRuntimeActivation(runtime.agent, nextIdentity, () => ({
      roleContextDigest: 'c'.repeat(64), taskFactsDigest: 'd'.repeat(64), contractRefs: [],
    }));

    await preStep({
      agent: runtime.agent, turn: 2, step: 1, signal, messages: [],
    }, async () => ({ kind: 'enter', messages: [] }));
    const active = runtime.service.snapshotSync();
    expect(active.runtime.attempts.get(runtimeAttemptKey(nextIdentity))?.status).toBe('active');
    const toolUsesBeforeReusedCallId = active.runtime.toolUses.size;
    let reusedCallBodyRuns = 0;
    await expect(execute({
      name: 'kanban_comment', callId: 'late-call-before-rebind', rootCallId: 'late-call-before-rebind',
      arguments: { body: 'attempt two' }, signal, agent: runtime.agent,
    }, async () => { reusedCallBodyRuns++; return { isError: false, value: {}, content: [] }; }))
      .rejects.toThrow(/callId is still bound to a different attempt/);
    expect(reusedCallBodyRuns).toBe(0);
    expect(runtime.service.snapshotSync().runtime.toolUses.size).toBe(toolUsesBeforeReusedCallId);

    const sessionEvent = runtime.handlers.get('session/event') as (session: { id: string }, event: unknown) => Promise<void>;
    await sessionEvent({ id: runtime.identity.sessionId }, {
      type: 'tool/result', seq: 21,
      data: { message: { toolCallId: 'late-call-before-rebind', isError: false } },
    });
    const settled = [...runtime.service.snapshotSync().runtime.toolResults.values()].find(entry =>
      entry.result.callId === 'late-call-before-rebind' && entry.result.stage === 'final');
    expect(settled?.identity).toEqual(runtime.identity);
  });

  it('accounts the scoped execute and committed session tool result by host callId', async () => {
    const runtime = await runtimeSetup();
    const signal = new AbortController().signal;
    await runtime.preStep({
      agent: runtime.agent,
      turn: 1, step: 1, signal, messages: [],
    }, async () => ({ kind: 'enter', messages: [] }));
    const execution = {
      name: 'kanban_comment', callId: 'host-call-1', rootCallId: 'host-call-1', arguments: {}, signal,
      agent: runtime.agent,
    };
    const bodyResult = { isError: false, value: { ok: true }, content: [] };
    const execute = runtime.handlers.get('tools/execute') as (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>;
    let bodyExecutions = 0;
    await Promise.all([
      execute(execution, async () => { bodyExecutions++; return bodyResult; }),
      execute(execution, async () => { bodyExecutions++; return bodyResult; }),
    ]);
    expect(bodyExecutions).toBe(1);
    const sessionEvent = runtime.handlers.get('session/event') as (session: { id: string }, event: unknown) => Promise<void>;
    await sessionEvent({ id: runtime.identity.sessionId }, {
      type: 'tool/result', seq: 19,
      data: { message: { toolCallId: 'host-call-1', isError: false } },
    });

    const state = await runtime.service.snapshot();
    expect([...state.runtime.toolUses.values()]).toMatchObject([{ use: { callId: 'host-call-1', tool: 'kanban_comment', counterClass: 'ordinary' } }]);
    expect([...state.runtime.toolResults.values()].map(entry => entry.result.stage).sort()).toEqual(['dispatch', 'final']);
    expect([...state.runtime.toolResults.values()].find(entry => entry.result.stage === 'final')?.result.outcome).toBe('success');
  });

  it('does not enter a new tool body after blocking, but records a prior late result', async () => {
    const runtime = await runtimeSetup();
    const signal = new AbortController().signal;
    await runtime.preStep({
      agent: runtime.agent,
      turn: 1, step: 1, signal, messages: [],
    }, async () => ({ kind: 'enter', messages: [] }));
    const execute = runtime.handlers.get('tools/execute') as (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>;
    const execution = {
      name: 'kanban_comment', callId: 'admitted-before-block', rootCallId: 'admitted-before-block', arguments: {}, signal,
      agent: runtime.agent,
    };
    let executions = 0;
    await execute(execution, async () => { executions++; return { isError: false, value: {}, content: [] }; });
    await runtime.service.blockTask(runtime.task.id, 'human requested stop', 'human');
    await expect(execute({ ...execution, callId: 'new-after-block', rootCallId: 'new-after-block' }, async () => {
      executions++;
      return { isError: false, value: {}, content: [] };
    })).rejects.toThrow(/runtime:stale-attempt/);
    expect(executions).toBe(1);
    const sessionEvent = runtime.handlers.get('session/event') as (session: { id: string }, event: unknown) => Promise<void>;
    await sessionEvent({ id: runtime.identity.sessionId }, {
      type: 'tool/result', seq: 19,
      data: { message: { toolCallId: execution.callId, isError: false } },
    });
    const state = await runtime.service.snapshot();
    expect(state.tasks.get(runtime.task.id)?.status).toBe('blocked');
    expect([...state.runtime.toolUses.values()].map(entry => entry.use.callId)).toEqual([execution.callId]);
    expect([...state.runtime.toolResults.values()].map(entry => entry.result.stage).sort()).toEqual(['dispatch', 'final']);
  });

  it('interrupts instead of executing one host callId again with different arguments', async () => {
    const runtime = await runtimeSetup();
    const signal = new AbortController().signal;
    await runtime.preStep({
      agent: runtime.agent,
      turn: 1, step: 1, signal, messages: [],
    }, async () => ({ kind: 'enter', messages: [] }));
    const execute = runtime.handlers.get('tools/execute') as (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>;
    const execution = {
      name: 'kanban_comment', callId: 'host-call-conflict', rootCallId: 'host-call-conflict', arguments: { body: 'first' }, signal,
      agent: runtime.agent,
    };
    let executions = 0;
    await execute(execution, async () => { executions++; return { isError: false, value: {}, content: [] }; });
    await expect(execute({ ...execution, arguments: { body: 'different' } }, async () => {
      executions++;
      return { isError: false, value: {}, content: [] };
    })).rejects.toThrow(/conflicting arguments/);
    expect(executions).toBe(1);
    const state = await runtime.service.snapshot();
    expect(state.tasks.get(runtime.task.id)?.status).toBe('interrupted');
    expect(state.runtime.interruptions.size).toBe(1);
  });

  it('atomically settles a real blocker from a reserved attempt without claiming running', async () => {
    const state = await runtimeSetup();
    await state.service.blockRuntimeTask(state.identity, 'repo-outside-workspace: user permission required');
    const after = await state.service.snapshot();
    expect(after.tasks.get(state.task.id)?.status).toBe('blocked');
    expect(after.events.filter(event => event.taskId === state.task.id && event.kind === 'task/claimed')).toHaveLength(0);
    expect(after.events.slice(-2).map(event => event.kind)).toEqual(['runtime/attempt-ended', 'task/blocked']);
  });
});
