import { mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { AgentRunner } from '../../src/dispatcher/agent-runner.js';
import { handleReviewCompletion } from '../../src/dispatcher/review-convergence.js';
import { resolveReviewDeliveryContext } from '../../src/dispatcher/contract-view.js';
import { runtimeControlFor } from '../../src/services/runtime-control.js';
import { canonicalDigest, type PlanBody, type PolicyBody } from '../../src/domain/execution-contract.js';
import { approvedPolicyAdmission, createDownstreamFixtureTask, persistFixtureAcceptanceDecision, quiescenceHostStub } from '../helpers/v2-admission-fixture.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { reviewCompletionFixture } from '../helpers/contract-review-completion-fixture.js';

const RISK_KEYS = [
  'security-data', 'shared-contract', 'state-concurrency',
  'runtime-impact', 'unit-coupling', 'verification',
] as const;

function clearRisk(policyRef: { id: string; revision: number; digest: string }, planRef: { id: string; revision: number; digest: string }) {
  return {
    policyRef,
    planRef,
    items: RISK_KEYS.map((key) => ({
      key,
      status: 'clear' as const,
      materialUnknown: false,
      basisRefs: [`fact-${key}`],
      reason: `${key} was checked against the approved scope`,
    })),
    lowRisk: {
      goalClear: true,
      localized: true,
      noSharedImpact: true,
      verificationSufficient: true,
      noImportantUnknown: true,
      reason: 'The approved goal and existing verification scope are sufficient.',
    },
  };
}

type FakeAgent = { followup: ReturnType<typeof vi.fn>; whenIdle: ReturnType<typeof vi.fn>; session: { seq: number; snapshotEvents(fromSeq?: number): unknown[] } };

function mockSession(events: unknown[]) {
  return {
    get seq(): number { return events.length; },
    snapshotEvents(fromSeq = 0): unknown[] { return events.slice(fromSeq); },
  };
}

/** Session cwd per created agent session, keyed by the agents façade object. */
const createdSessions = new WeakMap<object, Map<string, string>>();

/** Minimal session persistence: the runner verifies the created session id and cwd. */
function fakeSessionPersistence(agents: unknown) {
  return {
    async stat(id: string) {
      const cwd = createdSessions.get(agents as object)?.get(id);
      return cwd === undefined ? undefined : { header: { id, cwd } };
    },
    async flush() {},
  };
}

function fakeCtx(agents: unknown, extra: Record<string, unknown> = {}) {
  return {
    get: (name: string) => (name === 'agents'
      ? agents
      : name === 'sessionPersistence' ? fakeSessionPersistence(agents) : extra[name]),
  };
}

/** Reserve a real runtime attempt for a task through the KanbanService. */
async function reserveAttempt(service: KanbanService, chainId: string, taskId: string) {
  const target = { kind: 'task' as const, chainId, taskId };
  const round = await service.openRuntimeRound(target);
  return service.reserveRuntimeAttempt(target, round.id);
}

async function interruptAndContinue(service: KanbanService, chainId: string, taskId: string, detail: string, note: string) {
  const target = { kind: 'task' as const, chainId, taskId };
  const round = await service.openRuntimeRound(target);
  const identity = await service.reserveRuntimeAttempt(target, round.id);
  await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
    roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
  });
  const interruptionId = `interruption-${taskId}`;
  await service.interruptRuntime(identity, {
    id: interruptionId, identity, target, code: 'runtime-unavailable', category: 'runtime-assembly',
    source: 'host', confidence: 'verified', detail, evidenceRefs: [],
  });
  const continued = await runtimeControlFor(service).continueFromBoard({
    requestId: `continue-${taskId}`, target, expectedInterruptionId: interruptionId, continuationNote: note,
  }, quiescenceHostStub());
  if (!continued.ok) throw new Error('fixture continuation failed: ' + continued.code);
  return service.reserveRuntimeAttempt(target, continued.roundId);
}

async function createAdmittedW2(service: KanbanService, chainId: string, title: string) {
  const target = { kind: 'orchestration' as const, chainId, phase: 'w2' as const };
  const round = await service.openRuntimeRound(target);
  const identity = await service.reserveRuntimeAttempt(target, round.id);
  await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
    roleContextDigest: 'c'.repeat(64), taskFactsDigest: 'd'.repeat(64), contractRefs: [],
  });
  const createRequestId = `create-w2-${title}`;
  const callId = `call-w2-${title}`;
  const admission = await service.issuePhaseCardAdmission({
    chainId, phase: 'w2', phaseRevision: 1, createRequestId, callId,
  });
  const task = await service.createPhaseTask({ admission, chainId, title, createRequestId, callId }, 'v');
  await service.settleRuntimeAttempt(identity, 'success');
  return task;
}

/**
 * Agent façade for v2 dispatch: every attempt gets a fresh agent object, the
 * real setup closure runs against it (so the runtime identity binds to the very
 * object the runner reuses) and the created session cwd is recorded for the
 * session-persistence fake.
 */
function v2Agents(captured: string[], followupFactory?: () => ReturnType<typeof vi.fn>, activate = false, cancellation?: 'user' | 'hook', turnError?: string, onResume?: () => Promise<void>) {
  const sessions = new Map<string, string>();
  const makeAgent = async (options: unknown) => {
    const opts = options as {
      sessionId?: string;
      resumeSessionId?: string;
      meta?: { cwd?: string };
      setup?: (ctx: unknown, agent: unknown) => Promise<void>;
    };
    if (opts.sessionId) sessions.set(opts.sessionId, opts.meta?.cwd ?? '');
    const pending: Promise<void>[] = [];
    const events: unknown[] = [];
    const handlers = new Map<string, (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>>();
    const followup = followupFactory
      ? followupFactory()
      : vi.fn((msg: unknown) => {
        const text = (msg as { content?: Array<{ type: string; text: string }> })?.content?.[0]?.text ?? '';
        captured.push(text);
        pending.push(activate
          ? Promise.resolve().then(async () => {
            await handlers.get('agent/pre-step')?.({
              agent, turn: 1, step: 1, signal: new AbortController().signal, messages: [],
            }, async () => ({ kind: 'enter', messages: [] }));
            if (cancellation) events.push({
              type: 'turn/end', seq: events.length + 1, data: { turn: events.length + 1, reason: { kind: 'aborted', reason: { kind: cancellation } } },
            });
            if (opts.resumeSessionId && onResume) await onResume();
            else if (turnError) events.push({
              type: 'turn/end', seq: events.length + 1, data: { turn: 1, reason: { kind: 'error', error: { code: turnError, message: 'timeout' } } },
            });
          })
          : Promise.resolve());
      });
    const agent = {
      id: opts.sessionId ?? opts.resumeSessionId,
      followup,
      whenIdle: vi.fn(async () => { await Promise.all(pending); }),
      session: { ...mockSession(events), header: { id: opts.sessionId ?? opts.resumeSessionId } },
    };
    // Mirror the host registry: setup registers the role surface, and the
    // runner's completion gate reads it back for this same agent scope.
    const registered = new Map<string, unknown>();
    const agentCtx = {
      get(name: string) {
        return name === 'agentPresets' ? { mount: async () => {} } : undefined;
      },
      tools: {
        register(definition: { name?: string }) {
          const name = definition.name ?? '';
          registered.set(name, definition);
          return () => registered.delete(name);
        },
        get(name: string) { return registered.get(name); },
        schemas() { return [...registered.keys()].map(name => ({ name })); },
        guard() { return () => {}; },
        restrict: () => () => {},
      },
      on: (name: string, handler: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) => {
        handlers.set(name, handler);
        return () => handlers.delete(name);
      },
    };
    await opts.setup?.(agentCtx, agent);
    return { agent };
  };
  const agents = {
    create: vi.fn(makeAgent),
    resume: vi.fn(makeAgent),
    get: vi.fn((_id: string): Awaited<ReturnType<typeof makeAgent>>['agent'] | undefined => undefined),
  };
  createdSessions.set(agents as object, sessions);
  return { agents };
}

type ReminderAgent = {
  id?: string;
  followup: ReturnType<typeof vi.fn>;
  whenIdle: ReturnType<typeof vi.fn>;
  session: { seq: number; snapshotEvents(fromSeq?: number): unknown[]; header: { id?: string } };
};

function v2ReminderAgents(
  captured: string[],
  onFollowup: (input: {
    index: number;
    agent: ReminderAgent;
    handlers: Map<string, (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>>;
    events: unknown[];
  }) => Promise<void> | void,
) {
  const sessions = new Map<string, string>();
  let followupIndex = 0;
  const makeAgent = async (options: unknown) => {
    const opts = options as {
      sessionId?: string;
      resumeSessionId?: string;
      meta?: { cwd?: string };
      setup?: (ctx: unknown, agent: unknown) => Promise<void>;
    };
    if (opts.sessionId) sessions.set(opts.sessionId, opts.meta?.cwd ?? '');
    const pending: Promise<void>[] = [];
    const events: unknown[] = [];
    const handlers = new Map<string, (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>>();
    let agent!: ReminderAgent;
    const followup = vi.fn((msg: unknown) => {
      const text = (msg as { content?: Array<{ type: string; text: string }> })?.content?.[0]?.text ?? '';
      captured.push(text);
      const index = ++followupIndex;
      pending.push(Promise.resolve().then(async () => {
        await onFollowup({ index, agent, handlers, events });
      }));
    });
    agent = {
      id: opts.sessionId ?? opts.resumeSessionId,
      followup,
      whenIdle: vi.fn(async () => { await Promise.all(pending); }),
      session: { ...mockSession(events), header: { id: opts.sessionId ?? opts.resumeSessionId } },
    };
    const registered = new Map<string, unknown>();
    const agentCtx = {
      get(name: string) {
        return name === 'agentPresets' ? { mount: async () => {} } : undefined;
      },
      tools: {
        register(definition: { name?: string }) {
          const name = definition.name ?? '';
          registered.set(name, definition);
          return () => registered.delete(name);
        },
        get(name: string) { return registered.get(name); },
        schemas() { return [...registered.keys()].map(name => ({ name })); },
        guard() { return () => {}; },
        restrict: () => () => {},
      },
      on: (name: string, handler: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) => {
        handlers.set(name, handler);
        return () => handlers.delete(name);
      },
    };
    await opts.setup?.(agentCtx, agent);
    return { agent };
  };
  const agents = {
    create: vi.fn(makeAgent),
    resume: vi.fn(makeAgent),
    get: vi.fn((_id: string): ReminderAgent | undefined => undefined),
  };
  createdSessions.set(agents as object, sessions);
  return { agents };
}

const stubConfigProvider = (cfg: unknown = {}) => ({ getEffective: () => cfg }) as never;

/** Build a real v2 chain with an approved policy and a P delivery. */
async function v2Chain(service: KanbanService, dir: string, ptNeeded = false) {
  const artifacts = new MemoryExecutionArtifacts();
  service.setContractArtifactStore(artifacts);
  const policyBody: PolicyBody = {
    repo: { repoDir: dir, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
    targets: [{ id: 'target-a', text: 'Preserve behavior', mandatory: true }],
    runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
    verificationRequirements: [{ targetId: 'target-a', layer: 'unit', method: 'automated', gapId: null }],
    exactFiles: ['tests/a.test.ts'], gaps: [], featurePushRequired: false,
  };
  const policyRef = { id: 'policy-a', revision: 1, digest: canonicalDigest(policyBody) };
  const policy = { ref: policyRef, body: policyBody, previous: null, sourceRefs: ['approval-a'] };
  const approval = {
    id: 'approval-a', requestId: 'approval-request-a', candidateDigest: policyRef.digest,
    context: { kind: 'planning' as const, sessionId: 'owner', repoDir: dir },
    decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 1,
  };
  const admitted = approvedPolicyAdmission(policy, approval);
  await persistFixtureAcceptanceDecision(service, admitted.v2Admission, artifacts);
  const chain = await service.createChain({
    title: 'v2 dispatch', ownerSessionId: 'owner', workspaceDir: dir,
    v2Admission: admitted.v2Admission,
    approvedPolicy: admitted.approvedPolicy,
  }, 'human');
  const card = await service.createSpecCard(chain.id, {
    problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
    testing: 't', out_of_scope: 'o',
  }, 'human');
  await service.approveSpecCard(card.id, 'human');
  const item: PlanBody['items'][number] = {
    id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a'],
    method: 'automated', layer: 'unit', runner: 'npm', argv: ['test', '--', 'tests/a.test.ts'],
    cwd: '.', sourceRefs: ['analysis-a'],
    selection: { kind: 'files', values: ['tests/a.test.ts'] },
    expectedAssertions: ['Preserves behavior'], evidenceRequirements: ['Complete report'],
    gapId: null,
  };
  const planBody: PlanBody = {
    policyRef, items: [item], constraintEvidence: [], artifactRefs: [], bootstrap: [], dependencies: [],
  };
  const plan = await createDownstreamFixtureTask(service, { chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
  await service.claimTask(plan.id, 'system');
  const planRef = { id: 'plan-' + plan.id, revision: 1, digest: canonicalDigest(planBody) };
  const ptRisk = ptNeeded ? {
    policyRef,
    planRef,
    items: RISK_KEYS.map((key) => ({
      key,
      status: key === 'shared-contract' ? 'hit' as const : 'clear' as const,
      materialUnknown: false,
      basisRefs: [`fact-${key}`],
      reason: `${key} was checked against the approved scope`,
    })),
    lowRisk: {
      goalClear: true,
      localized: false,
      noSharedImpact: false,
      verificationSufficient: true,
      noImportantUnknown: true,
      reason: 'The plan touches a shared contract and requires PT review.',
    },
  } : clearRisk(policyRef, planRef);
  await service.completeTask(plan.id, {
    summary: 'plan ready',
    metadata: {
      artifacts_path: join(dir, 'openspec', 'changes', 'a'),
      pt_decision: {
        needed: ptNeeded,
        reason: ptNeeded ? 'The plan touches a shared contract and requires PT review.' : 'All six risks are clear and low-risk conditions hold.',
      },
      checklist_contract: {
        checklistContractVersion: 1 as const,
        artifactsPath: join(dir, 'openspec', 'changes', 'a'),
        tasksPath: join(dir, 'openspec', 'changes', 'a', 'tasks.md'),
      },
      execution_plan: planBody,
      pt_risk: ptRisk,
    },
    completedAt: Date.now(),
  }, 'p', { boundTaskId: plan.id });
  return { chain, plan, policyRef, planRef, planBody, artifacts };
}

describe('v2 role contract reaches the real model prompt', () => {
  it.each([['running', 'active'], ['completed', 'interrupted']] as const)(
    'keeps an owned background job from being misclassified as closeout-missing: %s', async (jobStatus, expected) => {
      const dir = mkdtempSync(join(tmpdir(), 'v2-background-'));
      const service = new KanbanService(new FileEventStore(dir), undefined,
        new FileEventStore<never>(join(dir, 'planning')),
        (review, state) => resolveReviewDeliveryContext(state, review, 'pt'), () => 'acceptance');
      try {
        const { chain, plan } = await v2Chain(service, dir, true);
        const task = await createDownstreamFixtureTask(service, {
          chainId: chain.id, title: 'P background', assignee: 'p', mode: 'openspec', parents: [plan.id],
        }, 'v');
        const identity = await reserveAttempt(service, chain.id, task.id);
        const { agents } = v2Agents([], undefined, true);
        const jobs = { list: () => [{ id: 'job-1', owner: identity.sessionId, status: jobStatus }] };
        const runner = new AgentRunner(fakeCtx(agents, { jobs }) as never, service,
          stubConfigProvider({ storageDir: dir }), {} as never, { provider: 'test', model: 'test-model' });
        await runner.runTask(task.id, identity);
        const state = service.snapshotSync();
        expect(state.runtime.attempts.get(JSON.stringify([
          JSON.stringify(['task', chain.id, task.id]), identity.roundId, identity.attemptId, identity.sessionId,
        ]))?.status, JSON.stringify(state.events.filter(event => event.taskId === task.id))).toBe(expected === 'active' ? 'active' : 'settled');
        const stop = state.events.findLast(event => event.taskId === task.id && event.kind === 'runtime/interrupted');
        if (expected === 'active') expect(stop).toBeUndefined();
        else expect(stop?.payload.code).toBe('closeout-missing');
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });

  it('sends one closeout reminder and converges when the role then completes', async () => {
    const fixture = await reviewCompletionFixture({ runtimePhaseReceipts: true, phaseReady: true, claimDt: false });
    try {
      const captured: string[] = [];
      const { agents } = v2ReminderAgents(captured, async ({ index, agent, handlers, events }) => {
        await handlers.get('agent/pre-step')?.({
          agent, turn: 1, step: 1, signal: new AbortController().signal, messages: [],
        }, async () => ({ kind: 'enter', messages: [] }));
        events.push({ type: 'turn/end', seq: events.length + 1, data: { turn: 1, reason: { kind: 'completed' } } });
        if (index === 2) {
          await fixture.service.completeTask(fixture.dt.id, fixture.accepted(), 'dt', { boundTaskId: fixture.dt.id });
        }
      });
      const runner = new AgentRunner(fakeCtx(agents) as never, fixture.service,
        stubConfigProvider({ storageDir: fixture.eventDir }), {} as never, { provider: 'test', model: 'test-model' });
      await runner.runTask(fixture.dt.id, await reserveAttempt(fixture.service, fixture.chainId, fixture.dt.id));
      const state = fixture.service.snapshotSync();
      expect(captured).toHaveLength(2);
      expect(captured[1]).toContain('kanban_complete');
      expect(state.tasks.get(fixture.dt.id)?.status).toBe('done');
      expect(state.events.some(event => event.taskId === fixture.dt.id && event.kind === 'runtime/interrupted')).toBe(false);
      expect(state.runtime.attempts.get(JSON.stringify([
        JSON.stringify(['task', fixture.chainId, fixture.dt.id]), state.runtime.currentByTarget.get(JSON.stringify(['task', fixture.chainId, fixture.dt.id]))!.roundId,
        state.runtime.currentByTarget.get(JSON.stringify(['task', fixture.chainId, fixture.dt.id]))!.attemptId!,
        `kbn-${fixture.dt.id}`,
      ]))?.status).toBe('settled');
    } finally { await fixture.dispose(); }
  });

  it('sends only one bounded closeout reminder and then interrupts with closeout-missing', async () => {
    const fixture = await reviewCompletionFixture({ runtimePhaseReceipts: true, phaseReady: true, claimDt: false });
    try {
      const captured: string[] = [];
      const { agents } = v2ReminderAgents(captured, async ({ agent, handlers, events }) => {
        await handlers.get('agent/pre-step')?.({
          agent, turn: 1, step: 1, signal: new AbortController().signal, messages: [],
        }, async () => ({ kind: 'enter', messages: [] }));
        events.push({ type: 'turn/end', seq: events.length + 1, data: { turn: 1, reason: { kind: 'completed' } } });
      });
      const runner = new AgentRunner(fakeCtx(agents) as never, fixture.service,
        stubConfigProvider({ storageDir: fixture.eventDir }), {} as never, { provider: 'test', model: 'test-model' });
      const identity = await reserveAttempt(fixture.service, fixture.chainId, fixture.dt.id);
      await runner.runTask(fixture.dt.id, identity);
      const state = fixture.service.snapshotSync();
      expect(captured).toHaveLength(2);
      expect(captured[1]).toContain('kanban_complete');
      expect(state.tasks.get(fixture.dt.id)?.status).toBe('interrupted');
      expect(state.events.findLast(event => event.taskId === fixture.dt.id && event.kind === 'runtime/interrupted')?.payload['code'])
        .toBe('closeout-missing');
      expect(agents.create).toHaveBeenCalledTimes(1);
    } finally { await fixture.dispose(); }
  });

  it.each(['user', 'error'] as const)('does not send a closeout reminder after %s termination', async cause => {
    const fixture = await reviewCompletionFixture({ runtimePhaseReceipts: true, phaseReady: true, claimDt: false });
    try {
      const captured: string[] = [];
      const { agents } = v2ReminderAgents(captured, async ({ agent, handlers, events }) => {
        await handlers.get('agent/pre-step')?.({
          agent, turn: 1, step: 1, signal: new AbortController().signal, messages: [],
        }, async () => ({ kind: 'enter', messages: [] }));
        events.push({ type: 'turn/end', seq: events.length + 1, data: cause === 'user'
          ? { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } }
          : { turn: 1, reason: { kind: 'error', error: { code: 'AUTH', message: 'unauthorized' } } } });
      });
      const runner = new AgentRunner(fakeCtx(agents) as never, fixture.service,
        stubConfigProvider({ storageDir: fixture.eventDir }), {} as never, { provider: 'test', model: 'test-model' });
      await runner.runTask(fixture.dt.id, await reserveAttempt(fixture.service, fixture.chainId, fixture.dt.id));
      expect(captured).toHaveLength(1);
      expect(captured[0]).not.toContain('尚未调用 kanban_complete');
    } finally { await fixture.dispose(); }
  });

  it('refuses W2 phase-card admission before the required PT adoption', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-w2-unadopted-plan-'));
    const service = new KanbanService(new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')), undefined, () => 'acceptance');
    try {
      const { chain } = await v2Chain(service, dir, true);
      const target = { kind: 'orchestration' as const, chainId: chain.id, phase: 'w2' as const };
      const round = await service.openRuntimeRound(target);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
        roleContextDigest: 'c'.repeat(64), taskFactsDigest: 'd'.repeat(64), contractRefs: [],
      });
      await expect(service.issuePhaseCardAdmission({
        chainId: chain.id, phase: 'w2', phaseRevision: 1,
        createRequestId: 'create-w2-before-pt', callId: 'call-w2-before-pt',
      })).rejects.toThrow(/no expected card for phase w2|current phase/i);
      expect([...service.snapshotSync().tasks.values()].some(task => task.chainId === chain.id && task.assignee === 'w')).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('sends the rendered role contract to the agent followup, not the legacy prompt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-dispatch-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    try {
      const { chain, planBody } = await v2Chain(service, dir);
      // W2 must be created against the actual producing P task; an orphan W2
      // with the same title would remain open and make the phase ambiguous.
      const w2Task = await createAdmittedW2(service, chain.id, 'W2');

      const captured: string[] = [];
      const { agents } = v2Agents(captured);
      const runner = new AgentRunner(fakeCtx(agents) as never, service, stubConfigProvider({ storageDir: dir }), {} as never,
        { provider: 'test', model: 'test-model' });
      const identity = await reserveAttempt(service, chain.id, w2Task.id);
      await runner.runTask(w2Task.id, identity);

      expect(captured).toHaveLength(1);
      const prompt = captured[0]!;
      // The real dispatch path renders the three-section role contract.
      expect(prompt).toContain('## 本轮任务');
      expect(prompt).toContain('## 规则');
      expect(prompt).toContain('## 交付');
      expect(prompt).toContain('## 依据与审计');
      expect(prompt).toMatch(/^- w2 · /m);
      expect(prompt).toContain('· 首卡');
      const activePlanRef = service.snapshotSync().contracts!.active.get(chain.id)!.planRef!;
      // F2: the plan body no longer reaches the model as JSON; the line is a
      // structured summary. The versioned ref and digest still arrive, once, in
      // `绑定：activePlan=` (the basis line carries only the label form).
      expect(prompt).toContain(`Adopted active plan ref=${activePlanRef.id}@${activePlanRef.revision}`);
      expect(prompt).toContain('items=1 (item-a: target-a / automated / unit / npm test -- tests/a.test.ts)');
      expect(prompt).not.toContain(JSON.stringify(planBody));
      expect(prompt).toContain(`activePlan=${activePlanRef.id}@${activePlanRef.revision}:${activePlanRef.digest}`);
      expect(prompt).toContain(`plan:${activePlanRef.id}`);
      expect(prompt).toContain('kernel=w');
      // The legacy role duties must NOT be mixed into the v2 prompt.
      expect(prompt).not.toContain('## Legacy execution contract');
      expect(prompt).not.toContain('## Legacy execution duties');
      // The exact output schema comes from the shared descriptor.
      expect(prompt).toContain('- delivery keys (handoff.metadata; derived from describeRoleDelivery):');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sends the persisted unadopted plan proposal to a PT first-card followup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-pt-plan-dispatch-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      (review, state) => resolveReviewDeliveryContext(state, review, 'pt'),
      () => 'acceptance',
    );
    try {
      const { chain, plan, policyRef, planRef, planBody } = await v2Chain(service, dir, true);
      const pt = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'PT first-card review', assignee: 'pt', mode: 'review-plan', parents: [plan.id],
      }, 'v');
      const captured: string[] = [];
      const { agents } = v2Agents(captured);
      const runner = new AgentRunner(fakeCtx(agents) as never, service, stubConfigProvider({ storageDir: dir }), {} as never,
        { provider: 'test', model: 'test-model' });
      const identity = await reserveAttempt(service, chain.id, pt.id);
      await runner.runTask(pt.id, identity);

      expect(captured).toHaveLength(1);
      const prompt = captured[0]!;
      expect(prompt).toContain(`- pt · ${pt.id} · 首卡`);
      expect(prompt).toContain(planRef.id);
      expect(prompt).toContain(planRef.digest);
      expect(prompt).toContain(policyRef.id);
      expect(prompt).toContain(policyRef.digest);
      expect(prompt).toContain('Preserve behavior');
      expect(prompt).toContain(planBody.items[0]!.expectedAssertions[0]!);
      expect(prompt).toContain('Proposed plan (not yet adopted)');
      expect(prompt).toContain('kanban_complete 的 review_evidence 无需填写 target');
      expect(prompt).toContain('activePlan=missing');
      expect(prompt).toContain('## 本轮任务');
      expect(prompt).toContain('## 规则');
      expect(prompt).toContain('## 交付');
      expect(prompt).toMatch(/交付对象挂载位置：handoff\.metadata/);
      expect(prompt).toContain('- 交付键：required=[review_evidence]');
      expect(prompt).toContain('declared=[review_evidence, artifacts_path, reviewPage]');
      expect(prompt).toContain('reviewPage or artifactsPath');
      expect(prompt).not.toContain('## Legacy execution contract');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('completes a PT review with the target bound to its current attempt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-pt-target-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      (review, state) => resolveReviewDeliveryContext(state, review, 'pt'),
      () => 'acceptance',
    );
    try {
      const { chain, plan, policyRef, planRef } = await v2Chain(service, dir, true);
      const pt = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'PT review', assignee: 'pt', mode: 'review-plan', parents: [plan.id],
      }, 'v');
      const identity = await reserveAttempt(service, chain.id, pt.id);
      const reviewTarget = { kind: 'plan' as const, taskId: plan.id, policyRef, planRef };
      await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [], reviewTarget,
      });
      const handoff = {
        summary: 'Plan reviewed', completedAt: Date.now(),
        metadata: {
          reviewPage: 'reviews/pt.md',
          review_evidence: { verdict: 'pass', evidenceRefs: ['source:approval-a'], gaps: [], issues: [] },
        },
      };
      expect((await service.preflightCompletion(pt.id, handoff, 'pt', { boundTaskId: pt.id })).ok).toBe(true);
      await expect(service.completeTask(pt.id, handoff, 'pt', { boundTaskId: pt.id }))
        .resolves.toMatchObject({ status: 'done' });
      expect(service.snapshotSync().contracts?.reviews.get(pt.id)?.target).toEqual(reviewTarget);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists the PT target from the dispatched role context at host activation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-pt-activation-target-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      (review, state) => resolveReviewDeliveryContext(state, review, 'pt'),
      () => 'acceptance',
    );
    try {
      const { chain, plan, policyRef, planRef } = await v2Chain(service, dir, true);
      const pt = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'PT review', assignee: 'pt', mode: 'review-plan', parents: [plan.id],
      }, 'v');
      const captured: string[] = [];
      const { agents } = v2Agents(captured, undefined, true);
      const runner = new AgentRunner(fakeCtx(agents) as never, service, stubConfigProvider({ storageDir: dir }), {} as never,
        { provider: 'test', model: 'test-model' });
      const identity = await reserveAttempt(service, chain.id, pt.id);
      await runner.runTask(pt.id, identity);
      const event = service.snapshotSync().events.find(value =>
        value.kind === 'runtime/attempt-started' && value.taskId === pt.id);
      expect(event?.payload['reviewTarget']).toEqual({
        kind: 'plan', taskId: plan.id, policyRef, planRef,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists the DT delivery target from the dispatched role context at host activation', async () => {
    const fixture = await reviewCompletionFixture({ runtimePhaseReceipts: true, phaseReady: true, claimDt: false });
    try {
      const captured: string[] = [];
      const { agents } = v2Agents(captured, undefined, true);
      const runner = new AgentRunner(
        fakeCtx(agents) as never, fixture.service, stubConfigProvider({ storageDir: fixture.eventDir }), {} as never,
        { provider: 'test', model: 'test-model' },
      );
      const identity = await reserveAttempt(fixture.service, fixture.chainId, fixture.dt.id);
      await runner.runTask(fixture.dt.id, identity);
      const event = fixture.service.snapshotSync().events.find(value =>
        value.kind === 'runtime/attempt-started' && value.taskId === fixture.dt.id);
      expect(event?.payload['reviewTarget']).toEqual({
        kind: 'delivery', taskId: fixture.d.id, policyRef: fixture.policyRef,
        planRef: fixture.planRef, codeDigest: fixture.codeDigest,
      });
    } finally {
      await fixture.dispose();
    }
  });

  it('interrupts DT before the first review prompt when delivery inputs cannot be verified', async () => {
    const fixture = await reviewCompletionFixture({ runtimePhaseReceipts: true, phaseReady: true, claimDt: false });
    try {
      fixture.service.setReviewCompletionPreflight(async () => ({ ok: false, kind: 'needs-evidence',
        code: 'review-current-input-mismatch', paths: ['run'], evidenceRefs: [], nextAction: 'Restore the delivery' }));
      const captured: string[] = [];
      const { agents } = v2Agents(captured, undefined, true);
      const runner = new AgentRunner(fakeCtx(agents) as never, fixture.service,
        stubConfigProvider({ storageDir: fixture.eventDir }), {} as never, { provider: 'test', model: 'test-model' });
      const identity = await reserveAttempt(fixture.service, fixture.chainId, fixture.dt.id);
      await runner.runTask(fixture.dt.id, identity);
      expect(captured).toHaveLength(0);
      expect(fixture.service.snapshotSync().events.some(event => event.taskId === fixture.dt.id
        && event.kind === 'runtime/attempt-started')).toBe(false);
    } finally { await fixture.dispose(); }
  });

  it.each(['exhaust', 'cancel', 'tool', 'AUTH', 'recover'] as const)('bounds same-round model recovery: %s', async scenario => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-model-retry-'));
    const service = new KanbanService(new FileEventStore(dir), undefined, new FileEventStore<never>(join(dir, 'planning')),
      (review, state) => resolveReviewDeliveryContext(state, review, 'pt'), () => 'acceptance');
    try {
      const { chain, plan, planRef, policyRef } = await v2Chain(service, dir, true);
      const task = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'PT recovery', assignee: 'pt', mode: 'review-plan', parents: [plan.id],
      }, 'v');
      const { agents } = v2Agents([], undefined, true, undefined, scenario === 'AUTH' ? 'AUTH' : 'TRANSPORT',
        scenario === 'recover' ? async () => {
          await service.completeTask(task.id, {
            summary: 'Plan reviewed', completedAt: Date.now(),
            metadata: { reviewPage: 'reviews/pt.md',
              review_evidence: { verdict: 'pass', evidenceRefs: ['source:approval-a'], gaps: [], issues: [] } },
          }, 'pt', { boundTaskId: task.id });
        } : undefined);
      const runner = new AgentRunner(fakeCtx(agents) as never, service, stubConfigProvider({ storageDir: dir }),
        {} as never, { provider: 'test', model: 'test-model' });
      const first = await reserveAttempt(service, chain.id, task.id);
      if (scenario === 'tool') {
        const activate = service.activateRuntimeAttempt.bind(service);
        vi.spyOn(service, 'activateRuntimeAttempt').mockImplementation(async (...args) => {
          await activate(...args);
          await service.recordRuntimeToolUse(first, { callId: 'prior-write', tool: 'write', counterClass: 'host-owned',
            signatureDigest: 'a'.repeat(64), contextDigest: 'b'.repeat(64) });
        });
      }
      const events = () => service.snapshotSync().events.filter(event => event.taskId === task.id);
      await runner.runTask(task.id, first);
      if (scenario === 'tool' || scenario === 'AUTH') {
        if (scenario === 'tool') expect(events().some(event => event.kind === 'runtime/tool-used')).toBe(true);
        expect(events().some(event => event.kind === 'runtime/retry-scheduled')).toBe(false);
        expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('interrupted');
        return;
      }
      const scheduled = events().at(-1)!;
      expect(scheduled.kind).toBe('runtime/retry-scheduled');
      expect(events().at(-2)?.kind).toBe('runtime/attempt-ended');
      expect(scheduled.payload).toMatchObject({ previousAttemptId: first.attemptId, roundId: first.roundId,
        nextOrdinal: 2, notBefore: scheduled.at + 5000 });
      expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('ready');
      if (scenario === 'cancel') {
        await service.interruptRuntime(first, { id: 'stop-retry', identity: first, target: first.target, code: 'user-cancelled',
          category: 'session-protocol', source: 'host', confidence: 'verified', detail: 'user stopped', evidenceRefs: [] });
        expect(events().slice(-2).map(event => event.kind)).toEqual(['runtime/retry-cancelled', 'runtime/interrupted']);
        expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('interrupted');
        await expect(service.reserveRuntimeAttempt(first.target, first.roundId)).rejects.toThrow(/ready round/);
        return;
      }
      const clock = vi.spyOn(Date, 'now').mockReturnValue(scheduled.at + 5000);
      const second = await service.reserveRuntimeAttempt(first.target, first.roundId);
      await runner.runTask(task.id, second);
      if (scenario === 'recover') {
        expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('done');
        expect(service.snapshotSync().contracts?.reviews.get(task.id)?.target).toEqual({
          kind: 'plan', taskId: plan.id, policyRef, planRef,
        });
        expect(events().filter(event => event.kind === 'task/completed')).toHaveLength(1);
        expect(events().filter(event => event.kind === 'runtime/interrupted')).toHaveLength(0);
        expect(agents.create).toHaveBeenCalledTimes(1);
        expect(agents.resume).toHaveBeenCalledTimes(1);
        return;
      }
      const retry = events().at(-1)!;
      expect(retry.payload).toMatchObject({ previousAttemptId: second.attemptId, nextOrdinal: 3, notBefore: retry.at + 10000 });
      await service.interruptRuntime(first, { id: 'late-user-stop', identity: first, target: first.target, code: 'user-cancelled',
        category: 'session-protocol', source: 'host', confidence: 'verified', detail: 'late cancellation', evidenceRefs: [] });
      expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('ready');
      expect(events().filter(event => event.kind === 'runtime/retry-cancelled')).toHaveLength(0);
      clock.mockReturnValue(retry.at + 10000);
      await runner.runTask(task.id, await service.reserveRuntimeAttempt(first.target, first.roundId));
      expect(events().at(-1)).toMatchObject({ kind: 'runtime/interrupted', payload: {
        code: 'runtime-limit', detail: expect.stringContaining('retry budget exhausted'),
      } });
      expect(events().filter(event => event.kind === 'runtime/attempt-started')).toHaveLength(3);
      expect(events().filter(event => event.kind === 'runtime/round-opened')).toHaveLength(1);
      expect(agents.create).toHaveBeenCalledTimes(1);
      expect(agents.resume).toHaveBeenCalledTimes(2);
    } finally {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['user', 'user-cancelled'],
    ['hook', 'closeout-missing'],
  ] as const)('records %s cancellation through the V2 P runner as %s', async (cause, expected) => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-p-stop-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      (review, state) => resolveReviewDeliveryContext(state, review, 'pt'),
      () => 'acceptance',
    );
    try {
      const { chain } = await v2Chain(service, dir, true);
      const plan = [...service.snapshotSync().tasks.values()].find(task => task.assignee === 'p')!;
      const pCard = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'P stopped', assignee: 'p', mode: 'openspec', parents: [plan.id],
      }, 'v');
      const { agents } = v2Agents([], undefined, true, cause);
      const runner = new AgentRunner(fakeCtx(agents) as never, service, stubConfigProvider({ storageDir: dir }),
        {} as never, { provider: 'test', model: 'test-model' });
      await runner.runTask(pCard.id, await reserveAttempt(service, chain.id, pCard.id));
      const stop = service.snapshotSync().events.findLast(event => event.kind === 'runtime/interrupted' && event.taskId === pCard.id);
      expect(stop?.payload.code, JSON.stringify(stop?.payload)).toBe(expected);
      expect(service.snapshotSync().events.some(event => event.kind === 'task/completed' && event.taskId === pCard.id)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['pt', 'w2'] as const)('records a user stop through the V2 %s runner', async role => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-role-stop-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      (review, state) => resolveReviewDeliveryContext(state, review, 'pt'),
      () => 'acceptance',
    );
    try {
      const { chain, plan } = await v2Chain(service, dir, role === 'pt');
      const task = role === 'pt'
        ? await createDownstreamFixtureTask(service, {
          chainId: chain.id, title: 'PT stopped', assignee: 'pt', mode: 'review-plan', parents: [plan.id],
        }, 'v')
        : await createAdmittedW2(service, chain.id, 'W2 stopped');
      const { agents } = v2Agents([], undefined, true, 'user');
      const runner = new AgentRunner(fakeCtx(agents) as never, service, stubConfigProvider({ storageDir: dir }),
        {} as never, { provider: 'test', model: 'test-model' });
      await runner.runTask(task.id, await reserveAttempt(service, chain.id, task.id));
      const stop = service.snapshotSync().events.findLast(event => event.kind === 'runtime/interrupted' && event.taskId === task.id);
      expect(stop?.payload.code, JSON.stringify(stop?.payload)).toBe('user-cancelled');
      expect(service.snapshotSync().events.some(event => event.kind === 'task/completed' && event.taskId === task.id)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records a user stop through the V2 DT runner without completing review', async () => {
    const fixture = await reviewCompletionFixture({ runtimePhaseReceipts: true, phaseReady: true, claimDt: false });
    try {
      const { agents } = v2Agents([], undefined, true, 'user');
      const runner = new AgentRunner(fakeCtx(agents) as never, fixture.service,
        stubConfigProvider({ storageDir: fixture.eventDir }), {} as never, { provider: 'test', model: 'test-model' });
      await runner.runTask(fixture.dt.id, await reserveAttempt(fixture.service, fixture.chainId, fixture.dt.id));
      const state = fixture.service.snapshotSync();
      const stop = state.events.findLast(event => event.kind === 'runtime/interrupted' && event.taskId === fixture.dt.id);
      expect(stop?.payload.code, JSON.stringify(stop?.payload)).toBe('user-cancelled');
      expect(state.events.some(event => event.kind === 'task/completed' && event.taskId === fixture.dt.id)).toBe(false);
    } finally {
      await fixture.dispose();
    }
  });

  it('records a user stop through the V2 W3 runner without completing publication', async () => {
    const fixture = await reviewCompletionFixture({ phaseReady: true, runtimePhaseReceipts: true });
    try {
      await fixture.service.completeTask(fixture.dt.id, fixture.accepted(), 'dt', { boundTaskId: fixture.dt.id });
      const w3 = await createDownstreamFixtureTask(fixture.service, {
        chainId: fixture.chainId, title: 'W3 stopped', assignee: 'w', mode: 'kb', parents: [fixture.d.id],
      }, 'v');
      const { agents } = v2Agents([], undefined, true, 'user');
      const runner = new AgentRunner(fakeCtx(agents) as never, fixture.service,
        stubConfigProvider({ storageDir: fixture.eventDir }), {} as never, { provider: 'test', model: 'test-model' });
      await runner.runTask(w3.id, await reserveAttempt(fixture.service, fixture.chainId, w3.id));
      const state = fixture.service.snapshotSync();
      const stop = state.events.findLast(event => event.kind === 'runtime/interrupted' && event.taskId === w3.id);
      expect(stop?.payload.code, JSON.stringify(stop?.payload)).toBe('user-cancelled');
      expect(state.events.some(event => event.kind === 'task/completed' && event.taskId === w3.id)).toBe(false);
    } finally {
      await fixture.dispose();
    }
  });

  it('holds a conflicting session until the binding is restored and checks it again on continuation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-binding-recovery-'));
    const service = new KanbanService(new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')), undefined, () => 'acceptance');
    try {
      const { chain } = await v2Chain(service, dir);
      const task = await createAdmittedW2(service, chain.id, 'W2 binding');
      const captured: string[] = [];
      const { agents } = v2Agents(captured, undefined, true, 'user');
      const runner = new AgentRunner(fakeCtx(agents) as never, service,
        stubConfigProvider({ storageDir: dir }), {} as never, { provider: 'test', model: 'test-model' });
      let identity = await reserveAttempt(service, chain.id, task.id);
      createdSessions.get(agents)!.set(identity.sessionId, '/different-workspace');
      for (const requestId of ['before-repair', 'after-repair']) {
        await runner.runTask(task.id, identity);
        const state = service.snapshotSync();
        expect(state.tasks.get(task.id)?.status).toBe('interrupted');
        expect(agents.create).not.toHaveBeenCalled();
        expect(agents.resume).not.toHaveBeenCalled();
        const stop = state.events.findLast(event => event.taskId === task.id && event.kind === 'runtime/interrupted')!;
        expect(stop.payload).toMatchObject({ identity, code: 'activity-unknown', category: 'session-protocol' });
        const next = await runtimeControlFor(service).continueFromBoard({
          requestId, target: identity.target, expectedInterruptionId: String(stop.payload.id),
        }, quiescenceHostStub());
        if (!next.ok) throw new Error(next.detail);
        identity = await service.reserveRuntimeAttempt(identity.target, next.roundId);
      }
      createdSessions.get(agents)!.delete(identity.sessionId);
      await runner.runTask(task.id, identity);
      expect(agents.create).toHaveBeenCalledTimes(1);
      expect(captured).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('binds a reused Agent to the second dispatch digest, not the old setup closure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-live-dispatch-'));
    const service = new KanbanService(new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')), undefined, () => 'acceptance');
    try {
      const { chain } = await v2Chain(service, dir);
      const task = await createAdmittedW2(service, chain.id, 'W2 live recovery');
      const captured: string[] = [];
      const { agents } = v2Agents(captured, undefined, true, 'user');
      const runner = new AgentRunner(fakeCtx(agents) as never, service,
        stubConfigProvider({ storageDir: dir }), {} as never, { provider: 'test', model: 'test-model' });
      const first = await reserveAttempt(service, chain.id, task.id);
      await runner.runTask(task.id, first);
      const { agent } = await agents.create.mock.results[0]!.value;
      const stopped = service.snapshotSync().events.findLast(event => event.taskId === task.id && event.kind === 'runtime/interrupted');
      expect(stopped?.payload.code).toBe('user-cancelled');
      const note = 'Reconfirm the local publication before trying again';
      const recovery = await runtimeControlFor(service).continueFromBoard({
        requestId: 'w2-live-recovery', target: first.target, expectedInterruptionId: String(stopped?.payload.id), continuationNote: note,
      }, quiescenceHostStub());
      if (!recovery.ok) throw new Error('fixture continuation failed: ' + recovery.code);
      const second = await service.reserveRuntimeAttempt(first.target, recovery.roundId);
      agents.get.mockImplementation(id => id === first.sessionId ? agent : undefined);
      await runner.runTask(task.id, second);
      expect(agents.resume).not.toHaveBeenCalled();
      expect(captured).toHaveLength(2);
      expect(captured[1]).toContain(note);
      const started = service.snapshotSync().events.filter(event => event.kind === 'runtime/attempt-started' && event.taskId === task.id);
      const digests = captured.map(context => createHash('sha256')
        .update(JSON.stringify({ role: 'w', mode: 'kb', context })).digest('hex'));
      expect(digests[0]).not.toBe(digests[1]);
      expect(started.map(event => event.payload['roleContextDigest'])).toEqual(digests);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sends the approved policy and pending plan duty to a P first-card followup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-p-first-card-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      (review, state) => resolveReviewDeliveryContext(state, review, 'pt'),
      () => 'acceptance',
    );
    try {
      const { chain, policyRef } = await v2Chain(service, dir, true);
      // A fresh P card for the same chain: the first P card already delivered a
      // plan, so this P card has to be a new card rather than the completed one.
      const plan = [...service.snapshotSync().tasks.values()].find(task => task.assignee === 'p')!;
      const pCard = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'P first card', assignee: 'p', mode: 'openspec', parents: [plan.id],
      }, 'v');
      const captured: string[] = [];
      const { agents } = v2Agents(captured);
      const runner = new AgentRunner(fakeCtx(agents) as never, service, stubConfigProvider({ storageDir: dir }), {} as never,
        { provider: 'test', model: 'test-model' });
      const identity = await reserveAttempt(service, chain.id, pCard.id);
      await runner.runTask(pCard.id, identity);

      expect(captured).toHaveLength(1);
      const prompt = captured[0]!;
      expect(prompt).toContain(`- p · ${pCard.id} · 首卡`);
      expect(prompt).toContain('## 本轮任务');
      expect(prompt).toContain('## 规则');
      expect(prompt).toContain('## 交付');
      // The approved policy is a bound system fact.
      expect(prompt).toContain(policyRef.id);
      expect(prompt).toContain(policyRef.digest);
      // P has no plan yet, so the plan binding must stay explicitly missing.
      expect(prompt).toContain('activePlan=missing');
      // The P output schema comes from the shared descriptor.
      expect(prompt).toContain('execution_plan');
      expect(prompt).toContain('pt_risk');
      expect(prompt).toContain('pt_decision');
      expect(prompt).toContain('- delivery keys (handoff.metadata; derived from describeRoleDelivery):');
      expect(prompt).not.toContain('## Legacy execution contract');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sends persisted user continuation direction in the resumed v2 contract after service reconstruction', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-resume-dispatch-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    try {
      const { chain, artifacts } = await v2Chain(service, dir);
      const w2 = await createAdmittedW2(service, chain.id, 'W2 resume');
      const captured: string[] = [];
      const { agents } = v2Agents(captured);
      const interruption = 'runtime-unavailable: contract context could not be refreshed before W2 dispatch.';
      const continuationNote = 'Resume with the approved verification plan.';
      const resumedIdentity = await interruptAndContinue(service, chain.id, w2.id, interruption, continuationNote);
      createdSessions.get(agents as object)?.set(resumedIdentity.sessionId, dir);
      const resumedService = new KanbanService(
        new FileEventStore(dir), undefined,
        new FileEventStore<never>(join(dir, 'planning')),
        undefined, () => 'acceptance',
      );
      resumedService.setContractArtifactStore(artifacts);
      const resumedRunner = new AgentRunner(fakeCtx(agents) as never, resumedService, stubConfigProvider({ storageDir: dir }), {} as never,
        { provider: 'test', model: 'test-model' });
      await resumedRunner.runTask(w2.id, resumedIdentity);

      expect(captured).toHaveLength(1);
      expect(agents.resume).toHaveBeenCalledOnce();
      const prompt = captured[0]!;
      expect(prompt).toContain('· 续跑');
      expect(prompt).toContain('## 本轮任务');
      expect(prompt).toContain('## 规则');
      expect(prompt).toContain('## 交付');
      expect(prompt).toContain('human continuation note（人工续跑说明');
      expect(prompt).toContain(continuationNote);
      expect(prompt).toContain(interruption);
      // 续跑是增量：交付键以两字标签单行给出，键集本身必须逐字仍在。
      expect(prompt).toContain('- 交付键：required=[page_path, kb_url, publication]');
      expect(prompt).not.toContain('## Legacy execution contract');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('interrupts a PT first card when no persisted plan proposal matches the P task', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-pt-missing-proposal-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      (review, state) => resolveReviewDeliveryContext(state, review, 'pt'),
      () => 'acceptance',
    );
    try {
      const { chain } = await v2Chain(service, dir, true);
      // The v2 P delivery gate refuses to complete a P card without a persisted
      // proposal, so the broken state is produced through the event log: a
      // claimed and completed P card that never emitted contract/plan-proposed.
      const orphanP = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'P without proposal', assignee: 'p', mode: 'openspec',
      }, 'v');
      await service.claimTask(orphanP.id, 'system');
      const store = new FileEventStore(dir);
      await store.append({
        chainId: chain.id,
        taskId: orphanP.id,
        kind: 'task/completed',
        author: 'system',
        at: Date.now(),
        payload: {
          summary: 'no plan proposal was persisted',
          metadata: { artifacts_path: join(dir, 'openspec', 'changes', 'none') },
          completedAt: Date.now(),
        },
      });
      const brokenService = new KanbanService(
        new FileEventStore(dir), undefined,
        new FileEventStore<never>(join(dir, 'planning')),
        (review, state) => resolveReviewDeliveryContext(state, review, 'pt'),
        () => 'acceptance',
      );
      const pt = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'PT without proposal', assignee: 'pt', mode: 'review-plan', parents: [orphanP.id],
      }, 'v');

      const captured: string[] = [];
      const { agents } = v2Agents(captured);
      const runner = new AgentRunner(fakeCtx(agents) as never, brokenService, stubConfigProvider({ storageDir: dir }), {} as never,
        { provider: 'test', model: 'test-model' });
      // The reconstructed service must re-read the event log before it can reserve
      // a runtime attempt for the card the live service created afterwards.
      await brokenService.snapshot();
      const identity = await reserveAttempt(brokenService, chain.id, pt.id);
      await runner.runTask(pt.id, identity);

      expect(captured).toEqual([]);
      const state = await brokenService.snapshot();
      expect(state.tasks.get(pt.id)?.status, JSON.stringify(state.events.filter(event => event.taskId === pt.id).map(event => ({ kind: event.kind, payload: event.payload })))).toBe('interrupted');
      expect(state.events.some(event => event.taskId === pt.id && event.kind === 'task/blocked')).toBe(false);
      const interruption = state.events.find(event => event.taskId === pt.id && event.kind === 'runtime/interrupted');
      expect(String(interruption?.payload['detail'] ?? '')).toContain('active-plan-adoption-required');
      expect(String(interruption?.payload['detail'] ?? '')).toContain('refusing legacy prompt fallback');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('interrupts a PT first card whose parent is not the producer of the current plan', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-pt-wrong-producer-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      (review, state) => resolveReviewDeliveryContext(state, review, 'pt'),
      () => 'acceptance',
    );
    try {
      // needed=false makes P adopt its own plan, so the chain has an active plan.
      const { chain, plan } = await v2Chain(service, dir, false);
      // Another P card in the same chain, without a proposal of its own.
      const otherP = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'other P', assignee: 'p', mode: 'openspec',
      }, 'v');
      const pt = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'PT on the wrong parent', assignee: 'pt', mode: 'review-plan', parents: [otherP.id],
      }, 'v');

      const captured: string[] = [];
      const { agents } = v2Agents(captured);
      const runner = new AgentRunner(fakeCtx(agents) as never, service, stubConfigProvider({ storageDir: dir }), {} as never,
        { provider: 'test', model: 'test-model' });
      const identity = await reserveAttempt(service, chain.id, pt.id);
      await runner.runTask(pt.id, identity);

      expect(captured).toEqual([]);
      const state = await service.snapshot();
      expect(state.tasks.get(pt.id)?.status, JSON.stringify(state.events.filter(event => event.taskId === pt.id).map(event => ({ kind: event.kind, payload: event.payload })))).toBe('interrupted');
      expect(state.events.some(event => event.taskId === pt.id && event.kind === 'task/blocked')).toBe(false);
      const interruption = state.events.find(event => event.taskId === pt.id && event.kind === 'runtime/interrupted');
      const reason = String(interruption?.payload['detail'] ?? '');
      expect(reason).toContain('plan-producer-mismatch');
      expect(reason).toContain('refusing legacy prompt fallback');
      expect(reason).not.toContain(plan.id);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('delivers a persisted PT rejection as the P rework contract through AgentRunner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-p-rework-dispatch-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      (review, state) => resolveReviewDeliveryContext(state, review, 'pt'),
      () => 'acceptance',
    );
    try {
      const { chain, plan, policyRef, planRef } = await v2Chain(service, dir, true);
      const pt = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'PT plan review', assignee: 'pt', mode: 'review-plan', parents: [plan.id],
      }, 'v');
      await service.claimTask(pt.id, 'system');
      const target = { kind: 'plan', taskId: plan.id, policyRef, planRef };
      const pending = {
        summary: 'Need the target coverage analysis.', completedAt: 6,
        metadata: {
          reviewPage: 'reviews/pt-p-rework.md',
          review_evidence: { target, verdict: 'needs-evidence', evidenceRefs: [], gaps: [], issues: [] },
        },
      };
      const opts = { boundTaskId: pt.id };
      const before = service.snapshotSync().events.length;
      const check = await service.preflightCompletion(pt.id, pending, 'pt', opts);
      expect(check.errors).toContainEqual(expect.objectContaining({
        path: 'metadata.review_evidence.verdict', owner: 'pt', actual: 'needs-evidence',
      }));
      expect(service.snapshotSync().events).toHaveLength(before);
      await expect(service.completeTask(pt.id, pending, 'pt', opts)).rejects.toThrow(/needs-evidence/i);
      expect(service.snapshotSync().tasks.get(pt.id)?.status).toBe('running');
      expect(service.snapshotSync().contracts!.reviews.has(pt.id)).toBe(false);
      await service.completeTask(pt.id, {
        summary: 'Plan review found an uncovered verification obligation.',
        completedAt: 7,
        metadata: {
          review_evidence: {
            target: { kind: 'plan', taskId: plan.id, policyRef, planRef },
            verdict: 'fail',
            evidenceRefs: ['analysis-a'],
            gaps: [],
            issues: [{
              severity: 'high',
              title: 'Approved plan target is not covered',
              resolved: false,
              location: 'docs/plan.md:1',
              basis: 'target-a',
              problem: 'The proposed plan omits the required verification for this obligation.',
              refs: ['target-a'],
            }],
          },
          reviewPage: 'reviews/pt-p-rework.md',
        },
      }, 'pt', { boundTaskId: pt.id });

      const reviewedState = await service.snapshot();
      expect(reviewedState.contracts!.reviews.get(pt.id)?.target).toEqual(target);
      expect(reviewedState.events.filter(e => e.taskId === pt.id && e.kind === 'task/completed')).toHaveLength(1);
      const ptTask = reviewedState.tasks.get(pt.id)!;
      const outcome = await handleReviewCompletion({
        kanban: service,
        configProvider: { getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }) } as never,
      }, chain.id, {
        chainId: chain.id,
        phase: 'pt',
        sessionId: null,
        waitingOn: 'task/completed',
      }, ptTask, reviewedState);
      expect(outcome).toBe('rework');

      const state = await service.snapshot();
      const pRework = [...state.tasks.values()].find(task => task.reworkReviewTaskId === pt.id)!;
      const captured: string[] = [];
      const { agents } = v2Agents(captured);
      const runner = new AgentRunner(fakeCtx(agents) as never, service, stubConfigProvider({ storageDir: dir }), {} as never,
        { provider: 'test', model: 'test-model' });
      const identity = await reserveAttempt(service, chain.id, pRework.id);
      await runner.runTask(pRework.id, identity);

      expect(captured).toHaveLength(1);
      const prompt = captured[0]!;
      expect(prompt).toContain('· 返工');
      expect(prompt).toContain('## 本轮任务');
      expect(prompt).toContain('## 规则');
      expect(prompt).toContain('## 交付');
      expect(prompt).toContain('The proposed plan omits the required verification for this obligation.');
      expect(prompt).toContain('- delivery keys (handoff.metadata; derived from describeRoleDelivery):');
      expect(prompt).not.toContain('## Legacy execution contract');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
