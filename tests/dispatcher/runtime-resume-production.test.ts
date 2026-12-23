import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { runtimeAttemptKey } from '../../src/domain/runtime-execution.js';
import { signedFailureFact } from '../../src/domain/failure-write.js';
import { bindRuntimeActivation, createTaskSetup } from '../../src/dispatcher/runner-setup.js';
import { runtimeControlFor } from '../../src/services/runtime-control.js';
import { bindRuntimeIdentity, runtimeIdentityForAgent } from '../../src/services/runtime-identity-binding.js';
import type { RuntimeQuiescenceHost } from '../../src/services/runtime-host-quiescence.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { approvedPolicyAdmission, seedV2TaskStateForDownstreamTest } from '../helpers/v2-admission-fixture.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function runtimeSetup(options: { assignee?: 'v' | 'd'; mode?: 'kb' | 'execute' } = {}) {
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
  const task = await seedV2TaskStateForDownstreamTest(service, {
    chainId: chain.id, title: 'V', assignee: options.assignee ?? 'v', mode: options.mode ?? 'kb',
  }, 'v');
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
  const commands = new Map<string, {
    definitionId?: string; name: string; description: string; input?: { hint?: string };
    handler: (invocation: unknown) => unknown;
  }>();
  hostServices.set('commands', {
    register(definition: { name: string } & Record<string, unknown>) {
      if (commands.has(definition.name)) throw new Error('command already registered: ' + definition.name);
      commands.set(definition.name, definition as never);
      return () => commands.delete(definition.name);
    },
    find(_agent: unknown, name: string) { return commands.get(name); },
  });
  hostServices.set('agentPresets', { mount: async () => undefined });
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
    cancelCount: 0,
    session: { header: { id: identity.sessionId }, seq: 18, append() {} },
    cancel() { this.cancelCount += 1; this.status = 'idle'; },
    whenIdle: async () => undefined,
  };
  await setup(agentCtx as never, agent as never);
  const preStep = handlers.get('agent/pre-step');
  expect(preStep).toBeTypeOf('function');
  return {
    service, task, identity, agent,
    preStep: preStep as (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>,
    agentCtx, handlers, hostServices, commands,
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

  it('allows a blocked D card to ask the user without reopening or executing the card', async () => {
    const runtime = await runtimeSetup({ assignee: 'd', mode: 'execute' });
    const blocked = await runtime.service.blockRuntimeTask(
      runtime.identity, 'the D card needs a user decision before it can continue', 'permission-denied');
    expect(blocked.status).toBe('blocked');
    const before = runtime.service.snapshotSync();
    const roundsBefore = before.runtime.rounds.size;
    const attemptsBefore = before.runtime.attempts.size;
    const cancel = vi.spyOn(runtime.agent, 'cancel');
    await expect(runtime.preStep({
      agent: runtime.agent, turn: 2, step: 1, signal: new AbortController().signal,
      messages: [{ id: 'question', role: 'user', source: { kind: 'user', rpcId: 'rpc' },
        content: [{ type: 'text', text: '请直接问我需要决定什么' }] }],
    }, async () => ({ kind: 'enter', messages: [] }))).resolves.toMatchObject({ kind: 'enter' });
    expect(cancel).not.toHaveBeenCalled();
    const execute = runtime.handlers.get('tools/execute') as (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>;
    const exec = { agent: runtime.agent, signal: new AbortController().signal, callId: 'blocked-dialogue', arguments: {} };
    const next = vi.fn(async () => ({ isError: false, value: {}, content: [] }));
    await expect(execute({ ...exec, name: 'ask_user_question' }, next)).resolves.toMatchObject({ isError: false });
    await expect(execute({ ...exec, callId: 'blocked-read', name: 'kanban_chain' }, next)).resolves.toMatchObject({ isError: false });
    for (const name of ['bash', 'write', 'kanban_complete']) {
      await expect(execute({ ...exec, callId: 'blocked-' + name, name }, next)).rejects.toThrow(/中断或阻塞/);
    }
    expect(next).toHaveBeenCalledTimes(2);
    // A same-turn follow-up step stays dialogue-only and never activates.
    await expect(runtime.preStep({ agent: runtime.agent, turn: 2, step: 2, signal: new AbortController().signal,
      messages: [] }, async () => ({ kind: 'enter', messages: [] }))).resolves.toMatchObject({ kind: 'enter' });
    const after = runtime.service.snapshotSync();
    expect(after.tasks.get(runtime.task.id)).toMatchObject({ status: 'blocked', blockedEpochId: blocked.blockedEpochId });
    expect(after.runtime.rounds.size).toBe(roundsBefore);
    expect(after.runtime.attempts.size).toBe(attemptsBefore);
    expect(after.events.some(event => event.kind === 'runtime/attempt-started')).toBe(false);
  });

  it('allows blocked D ask-user while the signed block keeps the attempt reserved', async () => {
    const runtime = await runtimeSetup({ assignee: 'd', mode: 'execute' });
    const beforeBlock = runtime.service.snapshotSync();
    const attemptBefore = beforeBlock.runtime.attempts.get(runtimeAttemptKey(runtime.identity));
    expect(attemptBefore?.status).toBe('reserved');
    const blocked = await runtime.service.blockTask(
      runtime.task.id,
      'gave_up: protocol_violation after 2 review cycles without complete/block',
      'system',
      { fact: signedFailureFact('real-quality-failure', 'protocol-violation-exhausted', 'protocol violation budget exhausted') },
    );
    expect(blocked.status).toBe('blocked');
    const blockedState = runtime.service.snapshotSync();
    // The signed block writes task/blocked without settling the reserved attempt.
    expect(blockedState.runtime.attempts.get(runtimeAttemptKey(runtime.identity))?.status).toBe('reserved');
    expect(blockedState.tasks.get(runtime.task.id)).toMatchObject({ status: 'blocked', blockedEpochId: blocked.blockedEpochId });

    const roundsBefore = blockedState.runtime.rounds.size;
    const attemptsBefore = blockedState.runtime.attempts.size;
    const cancel = vi.spyOn(runtime.agent, 'cancel');
    await expect(runtime.preStep({
      agent: runtime.agent, turn: 2, step: 1, signal: new AbortController().signal,
      messages: [{ id: 'question', role: 'user', source: { kind: 'user', rpcId: 'rpc' },
        content: [{ type: 'text', text: '请直接问我需要决定什么' }] }],
    }, async () => ({ kind: 'enter', messages: [] }))).resolves.toMatchObject({ kind: 'enter' });
    expect(cancel).not.toHaveBeenCalled();
    const execute = runtime.handlers.get('tools/execute') as (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>;
    const exec = { agent: runtime.agent, signal: new AbortController().signal, callId: 'blocked-reserved-dialogue', arguments: {} };
    const next = vi.fn(async () => ({ isError: false, value: {}, content: [] }));
    await expect(execute({ ...exec, name: 'ask_user_question' }, next)).resolves.toMatchObject({ isError: false });
    await expect(execute({ ...exec, callId: 'blocked-reserved-read', name: 'kanban_chain' }, next)).resolves.toMatchObject({ isError: false });
    for (const name of ['bash', 'write', 'kanban_complete']) {
      await expect(execute({ ...exec, callId: 'blocked-reserved-' + name, name }, next)).rejects.toThrow(/中断或阻塞/);
    }
    expect(next).toHaveBeenCalledTimes(2);
    await expect(runtime.preStep({ agent: runtime.agent, turn: 2, step: 2, signal: new AbortController().signal,
      messages: [] }, async () => ({ kind: 'enter', messages: [] }))).resolves.toMatchObject({ kind: 'enter' });
    const after = runtime.service.snapshotSync();
    expect(after.tasks.get(runtime.task.id)).toMatchObject({ status: 'blocked', blockedEpochId: blocked.blockedEpochId });
    expect(after.runtime.attempts.get(runtimeAttemptKey(runtime.identity))?.status).toBe('reserved');
    expect(after.runtime.rounds.size).toBe(roundsBefore);
    expect(after.runtime.attempts.size).toBe(attemptsBefore);
    expect(after.events.some(event => event.kind === 'runtime/attempt-started')).toBe(false);
  });

  it('bounds repeated blocked-dialogue comments and questions per turn', async () => {
    const runtime = await runtimeSetup({ assignee: 'd', mode: 'execute' });
    const blocked = await runtime.service.blockRuntimeTask(
      runtime.identity, 'the D card needs a user decision before it can continue', 'permission-denied');
    const rounds = runtime.service.snapshotSync().runtime.rounds;
    const round = [...rounds.values()][0]!;
    const policy = runtime.service.snapshotSync().runtime.adoptedChains.get(runtime.task.chainId)!;
    expect(round.policySnapshot.maxCallsPerToolPerRound).toBe(policy.maxCallsPerToolPerRound);
    await runtime.preStep({
      agent: runtime.agent, turn: 2, step: 1, signal: new AbortController().signal,
      messages: [{ id: 'question', role: 'user', source: { kind: 'user', rpcId: 'rpc' },
        content: [{ type: 'text', text: '请直接问我需要决定什么' }] }],
    }, async () => ({ kind: 'enter', messages: [] }));
    const execute = runtime.handlers.get('tools/execute') as (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>;
    const base = {
      agent: runtime.agent, signal: new AbortController().signal, arguments: {},
    };
    const next = vi.fn(async () => ({ isError: false, value: {}, content: [] }));
    const limit = policy.maxCallsPerToolPerRound;
    for (let index = 0; index < limit; index++) {
      await expect(execute({
        ...base, name: 'kanban_comment', callId: `blocked-comment-${index}`,
        arguments: { taskId: runtime.task.id, body: `dialogue-${index}` },
      }, next))
        .resolves.toMatchObject({ isError: false });
    }
    await expect(execute({
      ...base, name: 'kanban_comment', callId: 'blocked-comment-over',
      arguments: { taskId: runtime.task.id, body: 'over-budget' },
    }, next))
      .rejects.toThrow(/runtime:tool-limit/);
    await expect(execute({ ...base, name: 'ask_user_question', callId: 'blocked-question-0' }, next))
      .resolves.toMatchObject({ isError: false });
    await expect(runtime.preStep({
      agent: runtime.agent, turn: 3, step: 1, signal: new AbortController().signal,
      messages: [{ id: 'question-2', role: 'user', source: { kind: 'user', rpcId: 'rpc-2' },
        content: [{ type: 'text', text: '再问一次' }] }],
    }, async () => ({ kind: 'enter', messages: [] }))).resolves.toMatchObject({ kind: 'enter' });
    await expect(execute({
      ...base, name: 'kanban_comment', callId: 'blocked-comment-new-turn',
      arguments: { taskId: runtime.task.id, body: 'new-turn' },
    }, next))
      .resolves.toMatchObject({ isError: false });
    expect(runtime.service.snapshotSync().tasks.get(runtime.task.id)).toMatchObject({
      status: 'blocked', blockedEpochId: blocked.blockedEpochId,
    });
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

  it('does not continue an interrupted task from natural language; /resume is the only role entry', async () => {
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
    const userMessage = {
      id: 'role-user-message',
      role: 'user',
      source: { kind: 'user', rpcId: 'role-user-rpc' },
      content: [{ type: 'text', text: '服务已恢复，请继续本卡' }],
    };

    const decision = await runtime.preStep({
      agent: runtime.agent, turn: 2, step: 1, signal: new AbortController().signal, messages: [userMessage],
    }, async () => ({ kind: 'enter', messages: [] }));
    expect(decision).toEqual({ kind: 'enter', messages: [] });
    const state = runtime.service.snapshotSync();
    expect(state.tasks.get(runtime.task.id)?.status).toBe('interrupted');
    expect(state.runtime.continueReceipts.size).toBe(0);
    expect(state.runtime.rounds.size).toBe(1);
    expect(runtime.agent.cancelCount).toBe(0);
    const execute = runtime.handlers.get('tools/execute') as (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>;
    const next = vi.fn(async () => ({ isError: false, value: {}, content: [] }));
    await expect(execute({
      name: 'bash', callId: 'chat-write', arguments: {}, signal: new AbortController().signal, agent: runtime.agent,
    }, next)).rejects.toThrow(/\/resume/);
    expect(next).not.toHaveBeenCalled();
  });

  it('continues the interrupted task through the scoped /resume command and opens the next round', async () => {
    const runtime = await runtimeSetup();
    const command = runtime.commands.get('resume');
    expect(command).toMatchObject({
      definitionId: 'dsh-swarm/resume:v1', name: 'resume', input: { hint: '[描述]' },
    });
    expect(command?.description).toContain('中断');
    expect(command?.description).toContain('阻塞');
    await runtime.service.interruptRuntime(runtime.identity, {
      id: 'card-local-command-resume',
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

    const rejected = await command!.handler({
      commandId: '', agent: runtime.agent, rawInput: '服务已恢复，请继续本卡', signal: new AbortController().signal,
    }) as { kind: string; text?: string };
    expect(rejected.kind).toBe('error');
    expect(rejected.text).toContain('/resume 缺少宿主');
    expect(runtime.service.snapshotSync().tasks.get(runtime.task.id)?.status).toBe('interrupted');

    const unbound = await command!.handler({
      commandId: 'cmd-unbound', agent: { id: 'another-session', session: { header: { id: 'another-session' } } },
      rawInput: '', signal: new AbortController().signal,
    }) as { kind: string; text?: string };
    expect(unbound).toMatchObject({ kind: 'error' });
    expect(unbound.text).toContain('permission-denied');
    expect(runtime.service.snapshotSync().tasks.get(runtime.task.id)?.status).toBe('interrupted');

    const outcome = await command!.handler({
      commandId: 'cmd-card-resume-1', agent: runtime.agent, rawInput: ' 服务已恢复，请继续本卡', signal: new AbortController().signal,
    }) as { kind: string; text?: string };
    expect(outcome.kind).toBe('success');
    expect(outcome.text).toContain('恢复轮次');
    const state = runtime.service.snapshotSync();
    expect(state.tasks.get(runtime.task.id)?.status).toBe('ready');
    expect(runtime.agent.cancelCount).toBe(1);
    const round = [...state.runtime.rounds.values()].find(entry =>
      entry.target.kind === 'task' && entry.target.taskId === runtime.task.id && entry.cause === 'continue');
    expect(round).toBeTruthy();
    const current = state.runtime.currentByTarget.get(JSON.stringify(['task', runtime.task.chainId, runtime.task.id]));
    expect(current).toMatchObject({ roundId: round!.id, attemptId: null, interruptionId: null });
    expect([...state.runtime.continueReceipts.values()]).toContainEqual(expect.objectContaining({
      requestId: 'role-command:' + runtime.identity.sessionId + ':cmd-card-resume-1',
      sourceKind: 'role-command',
      expectedInterruptionId: 'card-local-command-resume',
      continuationNote: '服务已恢复，请继续本卡',
      roundId: round!.id,
    }));
    // The new round is usable by the dispatcher and does not fabricate an attempt.
    expect(current?.attemptId).toBeNull();
    const nextAttempt = await runtime.service.reserveRuntimeAttempt(runtime.identity.target, round!.id);
    expect(nextAttempt).toMatchObject({ roundId: round!.id });
    expect(nextAttempt.sessionId).toBe(runtime.identity.sessionId);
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

  it('admits identical arguments after trusted facts change and retains the earlier failures', async () => {
    const r = await runtimeSetup();
    const signal = new AbortController().signal;
    const step = (n: number) => r.preStep({ agent: r.agent, turn: 1, step: n, signal, messages: [] },
      async () => ({ kind: 'enter', messages: [] }));
    const execute = r.handlers.get('tools/execute') as (req: unknown, next: () => Promise<unknown>) => Promise<unknown>;
    const event = r.handlers.get('session/event') as (s: { id: string }, e: unknown) => Promise<void>;
    const body = vi.fn(async () => ({ isError: true, content: [], error: { message: 'missing', info: { code: 'evidence-missing' } } }));
    const submit = async (callId: string) => {
      await execute({ agent: r.agent, signal, name: 'kanban_complete', callId, rootCallId: callId,
        arguments: { taskId: r.task.id, summary: 'unchanged' } }, body);
      await event({ id: r.identity.sessionId }, { type: 'tool/result', data: { message: { toolCallId: callId, isError: true } } });
    };
    await step(1);
    for (let i = 0; i < 3; i++) await submit('prior-' + i);
    const rebind = (digest: string) => bindRuntimeActivation(r.agent, r.identity, () => ({
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: digest.repeat(64), contractRefs: [],
    }));
    rebind('d');
    await step(2);
    await submit('refreshed');
    const uses = [...r.service.snapshotSync().runtime.toolUses.values()].map(row => row.use);
    expect(uses.map(u => u.contextDigest)).toEqual(['b', 'b', 'b', 'd'].map(x => x.repeat(64)));
    expect(new Set(uses.map(u => u.signatureDigest)).size).toBe(1);
    rebind('b');
    await step(3);
    await expect(submit('restored')).rejects.toThrow('unchanged-failure-limit');
    expect(body).toHaveBeenCalledTimes(4);
    expect(r.service.snapshotSync().runtime.toolUses.size).toBe(4);
  });

  it('retains recovery through native SDK projection without leaking it to a concurrent call', async () => {
    const { Context } = await import('@deepseek-ai/cordis');
    const { ToolRuntime } = await import('@deepseek-ai/dsh-tools');
    const { createScope } = await import('@deepseek-ai/dsh-scope');
    const { buildKanbanTools } = await import('../../src/tools/kanban-tools.js');
    const runtime = await runtimeSetup();
    const signal = new AbortController().signal;
    await runtime.preStep({ agent: runtime.agent, turn: 1, step: 1, signal, messages: [] },
      async () => ({ kind: 'enter', messages: [] }));
    const root = new Context();
    root.provide('systemPrompt', { tools: () => () => {} } as never);
    new ToolRuntime(root);
    const scope = createScope(root, runtime.agent);
    Object.assign(runtime.agent, { ctx: scope.ctx });
    const tool = buildKanbanTools(runtime.service, () => ({ actor: 'v', boundTaskId: runtime.task.id }))
      .find(t => t.name === 'kanban_comment')!;
    const dispose = root.tools.register(tool);
    const execute = runtime.handlers.get('tools/execute') as (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>;
    const event = runtime.handlers.get('session/event') as (s: { id: string }, e: unknown) => Promise<void>;
    const call = (callId: string, taskId: string) => {
      const request = { agent: runtime.agent, callId, rootCallId: callId, name: 'kanban_comment', signal,
        arguments: { taskId, body: callId } };
      return execute(request, () => root.tools.execute(request as never));
    };
    try {
      const [missing, valid] = await Promise.all([call('absent', 'absent-card'), call('present', runtime.task.id)]);
      expect(missing).toMatchObject({ isError: true, error: { message: expect.stringContaining('[recovery:unknown-binding]') } });
      expect(valid).toMatchObject({ isError: false });
      for (const callId of ['present', 'absent']) {
        await event({ id: runtime.identity.sessionId }, { type: 'tool/result', data: {
          message: { toolCallId: callId, isError: callId === 'absent' },
          ...(callId === 'absent' ? { error: { code: ' ' } } : {}),
        } });
      }
      const rows = [...runtime.service.snapshotSync().runtime.toolResults.values()].map(row => row.result);
      expect(rows).toHaveLength(4);
      for (const stage of ['dispatch', 'final']) {
        expect(rows).toContainEqual(expect.objectContaining({ callId: 'absent', stage, outcome: 'failure', stableCode: 'unknown-binding' }));
        expect(rows).toContainEqual(expect.objectContaining({ callId: 'present', stage, outcome: 'success', stableCode: null }));
      }
      const complete = buildKanbanTools(runtime.service, () => ({ actor: 'v', boundTaskId: runtime.task.id }))
        .find(t => t.name === 'kanban_complete')!;
      const unregister = root.tools.register(complete);
      try {
        const request = { agent: runtime.agent, callId: 'probe', rootCallId: 'probe', name: 'kanban_complete', signal,
          arguments: { taskId: runtime.task.id, summary: ' ', metadata: {}, dryRun: true } };
        const preview = await execute(request, () => root.tools.execute(request as never)) as {
          isError: boolean; value: { recovery: { code: string } };
        };
        expect(preview).toMatchObject({ isError: false, value: { ok: false, recovery: { code: expect.stringMatching(/.+/) } } });
        await event({ id: runtime.identity.sessionId }, { type: 'tool/result', data: {
          message: { toolCallId: 'probe', isError: false },
        } });
        const stages = [...runtime.service.snapshotSync().runtime.toolResults.values()]
          .filter(row => row.result.callId === 'probe').map(row => [row.result.stage, row.result.outcome, row.result.stableCode]);
        expect(stages).toEqual([['dispatch', 'success', preview.value.recovery.code], ['final', 'success', null]]);
      } finally { unregister(); }
      const comment = vi.spyOn(runtime.service, 'comment');
      try {
        for (const [id, reason, code] of [
          ['ordinary', 'storage offline', 'comment-unconfirmed'],
          ['denied', 'permission denied: comment', 'permission-denied'],
        ] as const) {
          comment.mockRejectedValueOnce(new Error(reason));
          const result = await call(id, runtime.task.id);
          expect(result).toMatchObject({ isError: true, error: { message: expect.stringContaining('[recovery:' + code + ']') } });
          await event({ id: runtime.identity.sessionId }, { type: 'tool/result', data: {
            message: { toolCallId: id, isError: true }, error: { code: ' ' },
          } });
          const observed = [...runtime.service.snapshotSync().runtime.toolResults.values()]
            .filter(row => row.result.callId === id).map(row => [row.result.stage, row.result.stableCode]);
          expect(observed).toEqual([['dispatch', code], ['final', code]]);
        }
      } finally { comment.mockRestore(); }
    } finally { dispose(); await scope.dispose(); }
  });

  it('prefers host codes and ignores replaced, unrelated and user-authored diagnostics', async () => {
    const { observeToolResult, noteToolFailure } = await import('../../src/tools/tool-failure-context.js');
    const name = 'kanban_complete';
    const message = 'original [recovery:untrusted]';
    const fail = (code: string, text = message) => ({ isError: true as const, content: [],
      error: { message: text, info: { name: 'HostError', code } } });
    for (const [id, tool, actual, host, expected] of [
      ['call', name, message, 'HOST_POLICY', 'HOST_POLICY'],
      ['call', name, 'post-execute rejection', '', null],
      ['other', name, message, ' ', null],
      ['call', 'kanban_comment', message, '', null],
    ] as const) {
      const seen = await observeToolResult(name, 'call', async () => {
        noteToolFailure(tool, id, message, 'task-blocked');
        return fail(host, actual);
      });
      expect(seen.code).toBe(expected);
    }
    expect((await observeToolResult(name, 'call', async () => fail(''))).code).toBeNull();
    const abort = new DOMException('cancelled', 'AbortError');
    await expect(observeToolResult(name, 'call', async () => { throw abort; })).rejects.toBe(abort);
    const value = { ok: false, code: 'untrusted' };
    for (const tool of ['read', 'kanban_external_plugin']) {
      expect((await observeToolResult(tool, 'call', async () => ({ isError: false, value, content: [] }))).code).toBeNull();
    }
    expect((await observeToolResult('kanban_dt_recheck', 'call', async () => ({ isError: false,
      value: { ok: false, code: 'plan-source-unavailable' }, content: [] }))).code).toBe('plan-source-unavailable');
  });

  it('records a structured business failure without turning an SDK success into a failure', async () => {
    const runtime = await runtimeSetup();
    const signal = new AbortController().signal;
    await runtime.preStep({ agent: runtime.agent, turn: 1, step: 1, signal, messages: [] }, async () => ({ kind: 'enter', messages: [] }));
    const execute = runtime.handlers.get('tools/execute') as (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>;
    const result = { isError: false, value: { ok: false, recovery: { code: 'evidence-missing' } }, content: [] };
    await expect(execute({ agent: runtime.agent, name: 'kanban_complete', callId: 'preview', rootCallId: 'preview',
      arguments: { taskId: runtime.task.id, dryRun: true }, signal }, async () => result)).resolves.toBe(result);
    const rows = [...runtime.service.snapshotSync().runtime.toolResults.values()];
    expect(rows[0]?.result).toMatchObject({ stage: 'dispatch', outcome: 'success', stableCode: 'evidence-missing' });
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
