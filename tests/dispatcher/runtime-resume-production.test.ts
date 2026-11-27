import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { countToolUses } from '../../src/domain/runtime-budget.js';
import { toolArgsDigest } from '../../src/tools/tool-call-guard.js';
import { buildKanbanTools } from '../../src/tools/kanban-tools.js';
import { runtimeAttemptKey } from '../../src/domain/runtime-execution.js';
import { createTaskSetup } from '../../src/dispatcher/runner-setup.js';
import { runtimeControlFor } from '../../src/services/runtime-control.js';
import { bindRuntimeIdentity, runtimeIdentityForAgent } from '../../src/services/runtime-identity-binding.js';
import type { RuntimeQuiescenceHost } from '../../src/services/runtime-host-quiescence.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { approvedPolicyAdmission, seedV2TaskStateForDownstreamTest } from '../helpers/v2-admission-fixture.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function runtimeSetup(role: 'v' | 'p' = 'v') {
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
    title: 'pre-step activation', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
    executionContractVersion: 2, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
  }, 'human');
  const spec = await service.createSpecCard(chain.id, {
    problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
  }, 'human');
  await service.approveSpecCard(spec.id, 'human');
  const task = role === 'v'
    ? await service.createTask({ chainId: chain.id, title: 'V', assignee: 'v', mode: 'kb' }, 'v')
    : await seedV2TaskStateForDownstreamTest(service, { chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec' });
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
  const agentCtx = {
    tools: toolRegistry,
    get(name: string) { return name === 'tools' ? toolRegistry : name === 'agentPresets' ? { mount: async () => undefined } : undefined; },
    on(name: string, handler: unknown) { handlers.set(name, handler); return () => handlers.delete(name); },
    effect(register: () => () => void) { return register(); },
  };
  const setup = createTaskSetup({
    ctx: { get: () => undefined } as never,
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
    service, task, identity, agent, fixture, dir,
    preStep: preStep as (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>,
    agentCtx, handlers,
  };
}

describe('runtime pre-step activation', () => {
  it('persists dry-run accounting through the real completion tool without consuming formal quota', async () => {
    const runtime = await runtimeSetup('p');
    const signal = new AbortController().signal;
    await runtime.preStep({ agent: runtime.agent, turn: 1, step: 1, signal, messages: [] },
      async () => ({ kind: 'enter', messages: [] }));
    const execute = runtime.handlers.get('tools/execute') as (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>;
    const sessionEvent = runtime.handlers.get('session/event') as (session: { id: string }, event: unknown) => Promise<void>;
    const tool = buildKanbanTools(runtime.service, () => ({ actor: 'p', boundTaskId: runtime.task.id }), undefined, 'p')
      .find(candidate => (candidate as { name?: string }).name === 'kanban_complete') as unknown as { execute(args: unknown): Promise<unknown> };
    for (let index = 0; index < 51; index++) {
      const callId = `dry-${index}`;
      const args = { taskId: runtime.task.id, summary: `diagnostic ${index}`, metadata: {}, dryRun: true };
      const result = await execute({ name: 'kanban_complete', callId, arguments: args, signal, agent: runtime.agent }, async () => ({
        isError: false, value: await tool.execute(args), content: [],
      }));
      expect(result).toMatchObject({ value: { ok: false } });
      await sessionEvent({ id: runtime.identity.sessionId }, {
        type: 'tool/result', seq: 100 + index, data: { message: { toolCallId: callId, isError: false } },
      });
    }
    const state = runtime.service.snapshotSync();
    expect(countToolUses(state.runtime.toolUses, runtime.identity.target, runtime.identity.roundId, 'kanban_complete', 'closeout')).toBe(0);
    expect([...state.runtime.toolUses.values()]).toHaveLength(51);
    expect([...state.runtime.toolUses.values()].every(entry => entry.use.counterClass === 'read-only' && !('dryRun' in entry.use))).toBe(true);
    expect([...state.runtime.toolResults.values()]).toHaveLength(102);
    expect(state.tasks.get(runtime.task.id)?.status).toBe('running');
    expect(state.events.some(event => ['task/completed', 'task/blocked', 'task/completion-rejected', 'contract/publication-requested'].includes(event.kind))).toBe(false);

    const { policyRef: _policyRef, ...plan } = runtime.fixture.plan.body;
    const args = { taskId: runtime.task.id, summary: 'formal plan', metadata: {
      artifacts_path: runtime.fixture.tempDir,
      checklist_contract: { checklistContractVersion: 1, artifactsPath: runtime.fixture.tempDir, tasksPath: join(runtime.fixture.tempDir, 'tasks.md') },
      execution_plan: plan,
      pt_risk: {
        items: ['security-data', 'shared-contract', 'state-concurrency', 'runtime-impact', 'unit-coupling', 'verification']
          .map(key => ({ key, status: 'clear', materialUnknown: false, basisRefs: ['basis'], reason: 'checked' })),
        lowRisk: { goalClear: true, localized: true, noSharedImpact: true, verificationSufficient: true, noImportantUnknown: true, reason: 'Clear localized plan.' },
      },
      pt_decision: { needed: false, reason: 'All risk categories are clear.' },
    } };
    const result = await execute({ name: 'kanban_complete', callId: 'formal-plan', arguments: args, signal, agent: runtime.agent },
      async () => ({ isError: false, value: await tool.execute(args), content: [] }));
    expect(result).toMatchObject({ value: { status: 'done' } });
    await sessionEvent({ id: runtime.identity.sessionId }, {
      type: 'tool/result', seq: 200, data: { message: { toolCallId: 'formal-plan', isError: false } },
    });
    const after = runtime.service.snapshotSync();
    expect(countToolUses(after.runtime.toolUses, runtime.identity.target, runtime.identity.roundId, 'kanban_complete', 'closeout')).toBe(1);
    const replay = await new KanbanService(new FileEventStore(join(runtime.dir, 'events'))).snapshot();
    expect(replay.runtime.toolUses.size).toBe(52);
    expect(replay.runtime.toolResults.size).toBe(104);
    expect(replay.tasks.get(runtime.task.id)?.status).toBe('done');
  });

  it.each([undefined, false, 'true', 1])('accounting-only: nonboolean exemption %s stays closeout', async flag => {
    const runtime = await runtimeSetup();
    const signal = new AbortController().signal;
    await runtime.preStep({ agent: runtime.agent, turn: 1, step: 1, signal, messages: [] }, async () => ({ kind: 'enter', messages: [] }));
    const execute = runtime.handlers.get('tools/execute') as (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>;
    await execute({ name: 'kanban_complete', callId: 'flag', arguments: flag === undefined ? {} : { dryRun: flag }, signal, agent: runtime.agent },
      async () => ({ isError: false, value: {}, content: [] }));
    expect([...runtime.service.snapshotSync().runtime.toolUses.values()][0]?.use.counterClass).toBe('closeout');
  });

  it('accounting-only: dryRun cannot exempt another write tool or bypass unchanged failures', async () => {
    const runtime = await runtimeSetup();
    const signal = new AbortController().signal;
    await runtime.preStep({ agent: runtime.agent, turn: 1, step: 1, signal, messages: [] }, async () => ({ kind: 'enter', messages: [] }));
    const execute = runtime.handlers.get('tools/execute') as (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>;
    const sessionEvent = runtime.handlers.get('session/event') as (session: { id: string }, event: unknown) => Promise<void>;
    await execute({ name: 'wiki_write', callId: 'write', arguments: { dryRun: true }, signal, agent: runtime.agent },
      async () => ({ isError: false, value: {}, content: [] }));
    expect([...runtime.service.snapshotSync().runtime.toolUses.values()][0]?.use.counterClass).toBe('ordinary');
    for (let index = 0; index < 3; index++) {
      const callId = `unchanged-${index}`;
      await execute({ name: 'kanban_complete', callId, arguments: { dryRun: true }, signal, agent: runtime.agent },
        async () => ({ isError: true, error: { info: { code: 'invalid-delivery' } }, content: [] }));
      await sessionEvent({ id: runtime.identity.sessionId }, { type: 'tool/result', seq: 100 + index,
        data: { message: { toolCallId: callId, isError: true }, error: { code: 'invalid-delivery' } } });
    }
    let bodyRuns = 0;
    await expect(execute({ name: 'kanban_complete', callId: 'unchanged-4', arguments: { dryRun: true }, signal, agent: runtime.agent },
      async () => { bodyRuns++; return { isError: false, value: {}, content: [] }; })).rejects.toThrow(/unchanged-failure-limit/);
    expect(bodyRuns).toBe(0);
    expect(runtime.service.snapshotSync().tasks.get(runtime.task.id)?.status).toBe('interrupted');
  });

  it('rejects forged read-only classification and mismatched transient arguments before persistence', async () => {
    const runtime = await runtimeSetup();
    const signal = new AbortController().signal;
    await runtime.preStep({ agent: runtime.agent, turn: 1, step: 1, signal, messages: [] }, async () => ({ kind: 'enter', messages: [] }));
    const use = { callId: 'forged', tool: 'kanban_complete', signatureDigest: toolArgsDigest({ dryRun: false }),
      contextDigest: 'b'.repeat(64), counterClass: 'read-only' as const };
    await expect(runtime.service.recordRuntimeToolUse(runtime.identity, use, { dryRun: false })).rejects.toThrow(/counter class/);
    await expect(runtime.service.recordRuntimeToolUse(runtime.identity, { ...use, signatureDigest: toolArgsDigest({ dryRun: true }) }, { dryRun: false }))
      .rejects.toThrow(/signature/);
    await expect(runtime.service.recordRuntimeToolUse(runtime.identity, use)).rejects.toThrow(/counter class/);
    await expect(runtime.service.recordRuntimeToolUse(runtime.identity, { ...use, signatureDigest: toolArgsDigest(undefined) }, undefined))
      .rejects.toThrow(/counter class/);
    expect(runtime.service.snapshotSync().runtime.toolUses.size).toBe(0);
    const nullAdmission = await runtime.service.recordRuntimeToolUse(runtime.identity, {
      ...use, callId: 'null-arguments', signatureDigest: toolArgsDigest(null), counterClass: 'closeout',
    }, null);
    expect(nullAdmission.allowed).toBe(true);
    expect([...runtime.service.snapshotSync().runtime.toolUses.values()][0]?.use.counterClass).toBe('closeout');
  });

  it('accepts zero-argument queries and preserves non-JSON host signatures outside diagnostic exemptions', async () => {
    const runtime = await runtimeSetup();
    const signal = new AbortController().signal;
    await runtime.preStep({ agent: runtime.agent, turn: 1, step: 1, signal, messages: [] }, async () => ({ kind: 'enter', messages: [] }));
    const execute = runtime.handlers.get('tools/execute') as (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>;
    const inputs = [
      { name: 'kanban_completion_descriptor', args: undefined, expected: 'read-only' },
      { name: 'kanban_complete', args: undefined, expected: 'closeout' },
      { name: 'kanban_comment', args: { nested: [undefined] }, expected: 'ordinary' },
      { name: 'kanban_comment', args: { localHook: () => undefined }, expected: 'ordinary' },
    ];
    let bodyRuns = 0;
    for (const [index, input] of inputs.entries()) {
      await execute({ name: input.name, callId: `host-json-${index}`, arguments: input.args, signal, agent: runtime.agent },
        async () => { bodyRuns++; return { isError: false, value: {}, content: [] }; });
    }
    expect(bodyRuns).toBe(4);
    expect([...runtime.service.snapshotSync().runtime.toolUses.values()].map(entry => [entry.use.counterClass, entry.use.signatureDigest]))
      .toEqual(inputs.map(input => [input.expected, toolArgsDigest(input.args)]));
    await expect(execute({ name: 'kanban_complete', callId: 'invalid-diagnostic', arguments: { dryRun: true, nested: [undefined] }, signal, agent: runtime.agent },
      async () => { throw new Error('invalid JSON exemption must not enter its body'); })).rejects.toThrow(/JSON value/);
  });

  it('keeps completion permissions, cancellation and duplicate arguments enforced for dry-run calls', async () => {
    const runtime = await runtimeSetup();
    const signal = new AbortController().signal;
    await runtime.preStep({ agent: runtime.agent, turn: 1, step: 1, signal, messages: [] }, async () => ({ kind: 'enter', messages: [] }));
    const execute = runtime.handlers.get('tools/execute') as (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>;
    const args = { taskId: runtime.task.id, summary: 'not authorized', dryRun: true };
    const tool = buildKanbanTools(runtime.service, () => ({ actor: 'p', boundTaskId: runtime.task.id }))
      .find(candidate => (candidate as { name?: string }).name === 'kanban_complete') as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(execute({ name: 'kanban_complete', callId: 'denied', arguments: args, signal, agent: runtime.agent },
      async () => ({ isError: false, value: await tool.execute(args), content: [] }))).rejects.toThrow(/permission|cannot|not allowed/i);
    const cancelled = new AbortController(); cancelled.abort();
    await expect(execute({ name: 'kanban_complete', callId: 'cancelled', arguments: args, signal: cancelled.signal, agent: runtime.agent },
      async () => { throw new Error('cancelled body must not run'); })).rejects.toThrow(/cancelled/);
    await expect(execute({ name: 'kanban_complete', callId: 'denied', arguments: { ...args, dryRun: false }, signal, agent: runtime.agent },
      async () => { throw new Error('duplicate body must not run'); })).rejects.toThrow(/conflicting arguments/);
    expect(runtime.service.snapshotSync().runtime.toolUses.size).toBe(1);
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

  /** A late pre-step from a Host turn that outlived its attempt must not fail
   *  with "runtime attempt is no longer reserved". The attempt was already
   *  settled by the tool-limit interruption; this is a stale turn, not a new
   *  activation. The guard must accept the step and leave state untouched. */
  it('accepts a late pre-step after the attempt was settled without reactivating it', async () => {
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

    const decision = await runtime.preStep({
      agent: runtime.agent, turn: 2, step: 1, signal: new AbortController().signal, messages: [],
    }, async () => ({ kind: 'enter', messages: [] }));

    expect(decision).toMatchObject({ kind: 'enter' });
    const after = runtime.service.snapshotSync();
    expect(after.events.filter(event => event.kind === 'runtime/attempt-started')).toEqual([]);
    expect(after.runtime.attempts.get(runtimeAttemptKey(runtime.identity))?.status).toBe('settled');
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
