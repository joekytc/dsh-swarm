import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { AgentRunner } from '../../src/dispatcher/agent-runner.js';
import { buildContext } from '../../src/dispatcher/task-context.js';
import { handleReviewCompletion } from '../../src/dispatcher/review-convergence.js';
import { resolveReviewDeliveryContext, resolveRoleContractView } from '../../src/dispatcher/contract-view.js';
import { runtimeControlFor } from '../../src/services/runtime-control.js';
import { canonicalDigest, type PlanBody, type PolicyBody } from '../../src/domain/execution-contract.js';
import { approvedPolicyAdmission, createDownstreamFixtureTask, persistFixtureAcceptanceDecision, quiescenceHostStub } from '../helpers/v2-admission-fixture.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { parseContractBody } from '../../src/dispatcher/contract-body-render.js';

function parseResumeContractBody(text: string, marker: string): unknown {
  const position = text.indexOf(marker);
  expect(position).toBeGreaterThanOrEqual(0);
  const start = text.indexOf('; body=', position) + '; body='.length;
  const end = text.indexOf('\n}', start) + 2;
  expect(end).toBeGreaterThan(start);
  return parseContractBody(text.slice(start, end));
}

/**
 * The contract body the prompt inlines for a role without a contract read
 * path, parsed back into the persisted value.
 */
function inlineContractBody(prompt: string, marker: string): unknown {
  const position = prompt.indexOf(marker);
  expect(position).toBeGreaterThanOrEqual(0);
  const start = prompt.indexOf('body=', position) + 'body='.length;
  const end = prompt.indexOf('\n}', start) + 2;
  expect(end).toBeGreaterThan(start);
  return parseContractBody(prompt.slice(start, end));
}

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

function fakeCtx(agents: unknown) {
  return {
    get: (name: string) => (name === 'agents'
      ? agents
      : name === 'sessionPersistence' ? fakeSessionPersistence(agents) : undefined),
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
function v2Agents(captured: string[], followupFactory?: () => ReturnType<typeof vi.fn>) {
  const sessions = new Map<string, string>();
  const makeAgent = async (options: unknown) => {
    const opts = options as {
      sessionId?: string;
      meta?: { cwd?: string };
      setup?: (ctx: unknown, agent: unknown) => Promise<void>;
    };
    if (opts.sessionId) sessions.set(opts.sessionId, opts.meta?.cwd ?? '');
    const pending: Promise<void>[] = [];
    const followup = followupFactory
      ? followupFactory()
      : vi.fn((msg: unknown) => {
        const text = (msg as { content?: Array<{ type: string; text: string }> })?.content?.[0]?.text ?? '';
        captured.push(text);
        pending.push(Promise.resolve());
      });
    const agent = {
      followup,
      whenIdle: vi.fn(async () => { await Promise.all(pending); }),
      session: mockSession([]),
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
      on: () => () => {},
    };
    await opts.setup?.(agentCtx, agent);
    return { agent };
  };
  const agents = {
    create: vi.fn(makeAgent),
    resume: vi.fn(makeAgent),
    get: vi.fn(() => undefined),
  };
  createdSessions.set(agents as object, sessions);
  return { agents };
}

const stubConfigProvider = (cfg: unknown = {}) => ({ getEffective: () => cfg }) as never;

/** Build a real v2 chain with an approved policy and a P delivery. */
async function v2Chain(service: KanbanService, dir: string, ptNeeded = false, richPolicy = false) {
  const artifacts = new MemoryExecutionArtifacts();
  service.setContractArtifactStore(artifacts);
  const policyBody: PolicyBody = {
    repo: { repoDir: dir, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
    targets: [{ id: 'target-a', text: 'Preserve behavior', mandatory: true }],
    runnerConstraints: richPolicy ? ['runner=vitest; command=pnpm test:run {testFile}'] : [],
    ...(richPolicy ? { runnerConstraintKinds: ['user-requirement' as const] } : {}),
    dependencyGrants: richPolicy ? [{ name: 'approved-dependency', requestedRange: '^1.0.0', scope: 'project-dev', installDir: '.' }] : [],
    environmentEffects: richPolicy ? ['approved \"isolated\" setup\n```sh\necho test\n```'] : [],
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
    executionContractVersion: 2,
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
    expectedAssertions: richPolicy ? ['Quoted \"value\"\n```ts\nconst x = 1\n```'] : ['Preserves behavior'], evidenceRequirements: ['Complete report'],
    gapId: null,
  };
  const planBody: PlanBody = {
    policyRef, items: [item], constraintEvidence: richPolicy ? [{ constraintIndex: 0, sourceRefs: ['policy-runner-source'], explanation: 'Approved runner constraint considered' }] : [],
    artifactRefs: richPolicy ? [{ path: 'artifacts/plan.json', sha256: 'a'.repeat(64), mediaType: 'application/json', complete: true }] : [],
    bootstrap: richPolicy ? [{ argv: ['pnpm', 'install', '--frozen-lockfile'], writes: ['package.json'] }] : [],
    dependencies: richPolicy ? [{ grant: policyBody.dependencyGrants[0]!, observedVersion: '1.2.3' }] : [],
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
  return { chain, plan, policyRef, planRef, policyBody, planBody, artifacts };
}

describe('v2 role contract reaches the AgentRunner followup', () => {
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
    } finally { /* evidence retained under isolated TMPDIR */ }
  });

  it('rejects a later P completion from replacing an already adopted plan', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-late-p-contract-'));
    const service = new KanbanService(new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')), undefined, () => 'acceptance');
    const { chain, policyRef, planRef, planBody } = await v2Chain(service, dir);
    const laterP = await createDownstreamFixtureTask(service, { chainId: chain.id, title: 'Later P', assignee: 'p', mode: 'openspec' }, 'v');
    await service.claimTask(laterP.id, 'system');
    const laterPlanRef = { id: 'plan-' + laterP.id, revision: 1, digest: canonicalDigest(planBody) };
    const artifactsPath = join(dir, 'openspec', 'changes', 'later');
    await expect(service.completeTask(laterP.id, { summary: 'later plan', completedAt: Date.now(), metadata: {
      artifacts_path: artifactsPath, checklist_contract: { checklistContractVersion: 1, artifactsPath, tasksPath: join(artifactsPath, 'tasks.md') },
      execution_plan: planBody, pt_risk: clearRisk(policyRef, laterPlanRef), pt_decision: { needed: false, reason: 'No added risk' },
    } }, 'p', { boundTaskId: laterP.id })).rejects.toThrow(/cannot replace the effective plan/);
    const state = service.snapshotSync();
    expect(state.tasks.get(laterP.id)?.status).toBe('running');
    expect(state.contracts!.active.get(chain.id)!.planRef).toEqual(planRef);
  });

  it('rejects D phase admission while its admitted W2 remains unfinished', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-d-before-w2-'));
    const service = new KanbanService(new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')), undefined, () => 'acceptance');
    const { chain } = await v2Chain(service, dir);
    const w2 = await createAdmittedW2(service, chain.id, 'unfinished W2');
    const target = { kind: 'orchestration' as const, chainId: chain.id, phase: 'd' as const };
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'c'.repeat(64), taskFactsDigest: 'd'.repeat(64), contractRefs: [],
    });
    await expect(service.issuePhaseCardAdmission({ chainId: chain.id, phase: 'd', phaseRevision: 1,
      createRequestId: 'create-d-before-w2', callId: 'call-d-before-w2' })).rejects.toThrow(/no expected card for phase d|current phase/i);
    const state = service.snapshotSync();
    expect(state.tasks.get(w2.id)?.status).not.toBe('done');
    expect([...state.tasks.values()].some(task => task.chainId === chain.id && task.assignee === 'd')).toBe(false);
  });

  it('sends the rendered role contract to the agent followup, not the legacy prompt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-dispatch-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    try {
      const { chain, planBody, policyBody } = await v2Chain(service, dir, false, true);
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
      expect(prompt).toContain('## 依据与边界');
      expect(prompt).toContain('## 交付与受阻处理');
      expect(prompt).toContain('contractVersion=v2');
      expect(prompt).toContain('phase=w2');
      const activePlanRef = service.snapshotSync().contracts!.active.get(chain.id)!.planRef!;
      expect(prompt).toContain(`Adopted active plan ref=${activePlanRef.id}@${activePlanRef.revision} digest=${activePlanRef.digest}`);
      // W2 has no contract read path, so the approved policy and the adopted
      // plan stay inline and have to stay complete.
      expect(inlineContractBody(prompt, 'Adopted active plan ref=')).toEqual(planBody);
      expect(inlineContractBody(prompt, 'Approved active policy ref=')).toEqual(policyBody);
      expect(prompt).toContain(`plan:${activePlanRef.id}`);
      expect(prompt).toContain('kernel=w');
      // The legacy role duties must NOT be mixed into the v2 prompt.
      expect(prompt).not.toContain('## Legacy execution contract');
      expect(prompt).not.toContain('## Legacy execution duties');
      // The exact output schema comes from the shared descriptor.
      expect(prompt).toContain('- delivery keys (handoff.metadata; derived from describeRoleDelivery):');
      expect(prompt).toContain('kanban_completion_descriptor');
      expect(prompt).not.toMatch(/sourceField=|MATRIX_NAVIGATION_CUES|RoleContractView/);
    } finally {
      /* evidence retained under isolated TMPDIR */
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
      const { chain, plan, policyRef, planRef, policyBody, planBody } = await v2Chain(service, dir, true, true);
      const pt = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'PT first-card review', assignee: 'pt', mode: 'review-plan', parents: [plan.id],
      }, 'v');
      const resumeProjection = resolveRoleContractView(service.snapshotSync(), pt, true);
      expect(resumeProjection.ok).toBe(true);
      if (!resumeProjection.ok) return;
      const resumeBasis = resumeProjection.view.basis.map(entry => entry.text).join('\n');
      expect(resumeBasis).toContain('Proposed plan (not yet adopted)');
      expect(inlineContractBody(resumeBasis, 'Proposed plan (not yet adopted)')).toEqual(planBody);
      expect(inlineContractBody(resumeBasis, 'Approved active policy')).toEqual(policyBody);
      const captured: string[] = [];
      const { agents } = v2Agents(captured);
      const runner = new AgentRunner(fakeCtx(agents) as never, service, stubConfigProvider({ storageDir: dir }), {} as never,
        { provider: 'test', model: 'test-model' });
      const identity = await reserveAttempt(service, chain.id, pt.id);
      await runner.runTask(pt.id, identity);

      expect(captured).toHaveLength(1);
      const prompt = captured[0]!;
      expect(prompt).toContain(`role=pt; kernel=pt; phase=pt; chainId=${chain.id}; taskId=${pt.id}; contractVersion=v2; scenario=首卡`);
      expect(prompt).toContain(planRef.id);
      expect(prompt).toContain(planRef.digest);
      expect(prompt).toContain(policyRef.id);
      expect(prompt).toContain(policyRef.digest);
      expect(prompt).toContain('Preserve behavior');
      expect(inlineContractBody(prompt, 'Proposed plan (not yet adopted)')).toEqual(planBody);
      expect(prompt).toContain('Proposed plan (not yet adopted)');
      expect(prompt).toContain('activePlan=missing');
      expect(prompt).toContain('## 本轮任务');
      expect(prompt).toContain('## 依据与边界');
      expect(prompt).toContain('## 交付与受阻处理');
      expect(prompt).toContain('- delivery keys (handoff.metadata; derived from describeRoleDelivery):');
      expect(prompt).toContain('kanban_completion_descriptor');
      expect(prompt).not.toMatch(/sourceField=|MATRIX_NAVIGATION_CUES|RoleContractView/);
      expect(prompt).toContain('reviewPage or artifactsPath');
      expect(prompt).not.toContain('## Legacy execution contract');
    } finally {
      /* evidence retained under isolated TMPDIR */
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
      const { chain, policyRef, policyBody } = await v2Chain(service, dir, true, true);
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
      expect(prompt).toContain(`role=p; kernel=p; phase=p; chainId=${chain.id}; taskId=${pCard.id}; contractVersion=v2; scenario=首卡`);
      expect(prompt).toContain('## 本轮任务');
      expect(prompt).toContain('## 依据与边界');
      expect(prompt).toContain('## 交付与受阻处理');
      // The approved policy is a bound system fact.
      expect(prompt).toContain(policyRef.id);
      expect(prompt).toContain(policyRef.digest);
      // P has no contract read path, so the approved policy stays inline and
      // has to stay complete.
      expect(inlineContractBody(prompt, 'Approved active policy ref=')).toEqual(policyBody);
      // P has no plan yet, so the plan binding must stay explicitly missing.
      expect(prompt).toContain('activePlan=missing');
      // The P output schema comes from the shared descriptor.
      expect(prompt).toContain('execution_plan');
      expect(prompt).toContain('pt_risk');
      expect(prompt).toContain('pt_decision');
      expect(prompt).toContain('- delivery keys (handoff.metadata; derived from describeRoleDelivery):');
      expect(prompt).toContain('kanban_completion_descriptor');
      expect(prompt).not.toMatch(/sourceField=|MATRIX_NAVIGATION_CUES|RoleContractView/);
      expect(prompt).not.toContain('## Legacy execution contract');
    } finally {
      /* evidence retained under isolated TMPDIR */
    }
  });

  it.each([
    { role: 'p', mode: 'openspec', resume: false }, { role: 'p', mode: 'openspec', resume: true },
    { role: 'd', mode: 'execute', resume: false }, { role: 'd', mode: 'execute', resume: true },
  ] as const)('keeps approved policy and adopted plan in a controlled $role projection (resume=$resume)', async ({ role, mode, resume }) => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-policy-resume-projection-'));
    const service = new KanbanService(new FileEventStore(dir), undefined, new FileEventStore<never>(join(dir, 'planning')), undefined, () => 'acceptance');
    const { plan, policyBody, planBody } = await v2Chain(service, dir, false, true);
    const state = await service.snapshot();
    // Controlled projection: the test does not assert that this is an admitted D followup.
    const projectedTask = { ...plan, assignee: role, mode };
    const result = resolveRoleContractView(state, projectedTask, resume);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const basis = result.view.basis.map(entry => entry.text).join('\n');
    if (role === 'p') {
      // P has no contract read path: the approved policy and the adopted plan
      // stay inline and have to stay complete, on the first card and on the
      // resumed card alike.
      expect(inlineContractBody(basis, 'Approved active policy ref=')).toEqual(policyBody);
      expect(inlineContractBody(basis, 'Adopted active plan ref=')).toEqual(planBody);
    } else {
      // D has a contract read path: the prompt states the scope and names the
      // tool; the runner constraint is not copied into the prompt, the read
      // path has to supply it.
      expect(basis).toContain('kanban_get_execution_contract');
      expect(basis).toContain('runnerConstraints=1');
      expect(basis.split(policyBody.runnerConstraints[0]!).length - 1).toBe(0);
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
      const { chain, artifacts, policyBody } = await v2Chain(service, dir);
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
      expect(prompt).toContain('scenario=续跑');
      expect(prompt).toContain('## 本轮任务');
      expect(prompt).toContain('## 依据与边界');
      expect(prompt).toContain('## 交付与受阻处理');
      expect(parseResumeContractBody(prompt, 'Approved active policy ref=')).toEqual(policyBody);
      expect(prompt).toContain('human continuation note（人工续跑说明');
      expect(prompt).toContain(continuationNote);
      expect(prompt).toContain(interruption);
      expect(prompt).toContain('- delivery keys (handoff.metadata; derived from describeRoleDelivery):');
      expect(prompt).toContain('kanban_completion_descriptor');
      expect(prompt).not.toMatch(/sourceField=|MATRIX_NAVIGATION_CUES|RoleContractView/);
      expect(prompt).not.toContain('## Legacy execution contract');
    } finally {
      /* evidence retained under isolated TMPDIR */
    }
  });

  it('redispatches the same continued card into a fresh session when none was created', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-fresh-redispatch-'));
    const service = new KanbanService(new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')), undefined, () => 'acceptance');
    const { chain, planRef } = await v2Chain(service, dir);
    const w2 = await createAdmittedW2(service, chain.id, 'W2 fresh redispatch');
    const detail = 'first dispatch stopped before session creation';
    const note = 'preserve the approved plan and retry';
    const identity = await interruptAndContinue(service, chain.id, w2.id, detail, note);
    const captured: string[] = [];
    const { agents } = v2Agents(captured);
    const runner = new AgentRunner(fakeCtx(agents) as never, service, stubConfigProvider({ storageDir: dir }), {} as never,
      { provider: 'test', model: 'test-model' });
    await runner.runTask(w2.id, identity);
    expect(agents.create).toHaveBeenCalledOnce();
    expect(agents.resume).not.toHaveBeenCalled();
    expect(captured).toHaveLength(1);
    const prompt = captured[0]!;
    expect(prompt).toContain(`chainId=${chain.id}`);
    expect(prompt).toContain(`taskId=${w2.id}`);
    expect(prompt).toContain(planRef.id);
    expect(prompt).toContain(planRef.digest);
    expect(prompt).toContain(detail);
    expect(prompt).toContain(note);
    expect(prompt).toContain('上次系统中断原因');
    expect(prompt).toContain('kanban_completion_descriptor');
    expect(prompt).not.toMatch(/sourceField=|MATRIX_NAVIGATION_CUES|RoleContractView/);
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
      /* evidence retained under isolated TMPDIR */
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
      /* evidence retained under isolated TMPDIR */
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
      const { chain, plan, policyRef, planRef, policyBody, planBody } = await v2Chain(service, dir, true);
      const pt = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'PT plan review', assignee: 'pt', mode: 'review-plan', parents: [plan.id],
      }, 'v');
      await service.claimTask(pt.id, 'system');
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
      expect(prompt).toContain('scenario=返工');
      expect(inlineContractBody(prompt, 'Approved active policy ref=')).toEqual(policyBody);
      expect(prompt).toContain('Proposal reviewed by linked PT (not asserted as active)');
      expect(inlineContractBody(prompt, 'Proposal reviewed by linked PT (not asserted as active)')).toEqual(planBody);
      expect(prompt).toContain('## 本轮任务');
      expect(prompt).toContain('## 依据与边界');
      expect(prompt).toContain('## 交付与受阻处理');
      expect(prompt).toContain('The proposed plan omits the required verification for this obligation.');
      expect(prompt).toContain('- delivery keys (handoff.metadata; derived from describeRoleDelivery):');
      expect(prompt).not.toContain('## Legacy execution contract');
      await service.archiveTask(plan.id, 'human');
      await service.archiveTask(pt.id, 'human');
      const archivedState = await service.snapshot();
      expect(archivedState.tasks.get(plan.id)?.status).toBe('archived');
      expect(archivedState.tasks.get(pt.id)?.status).toBe('archived');
      const archivedView = resolveRoleContractView(archivedState, archivedState.tasks.get(pRework.id)!, false);
      expect(archivedView.ok).toBe(true);
      if (!archivedView.ok) return;
      expect(archivedView.view.basis.map(entry => entry.text).join('\n')).toContain('Proposal reviewed by linked PT (not asserted as active)');


    } finally {
      /* evidence retained under isolated TMPDIR */
    }
  });
  it('resolves the linked proposal after a second persisted PT failure and P rework', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-two-round-p-rework-'));
    const service = new KanbanService(new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')), (review, state) => resolveReviewDeliveryContext(state, review, 'pt'), () => 'acceptance');
    const { chain, plan, policyRef, planRef, policyBody, planBody } = await v2Chain(service, dir, true);
    const reject = async (review: Awaited<ReturnType<typeof createDownstreamFixtureTask>>, targetTaskId: string, targetPlanRef: typeof planRef) => {
      await service.claimTask(review.id, 'system');
      await service.completeTask(review.id, { summary: 'review failed', completedAt: Date.now(), metadata: {
        review_evidence: { target: { kind: 'plan', taskId: targetTaskId, policyRef, planRef: targetPlanRef }, verdict: 'fail',
          evidenceRefs: ['analysis-a'], gaps: [], issues: [{ severity: 'high', title: 'Incomplete', resolved: false,
            location: 'docs/plan.md:1', basis: 'target-a', problem: 'The plan misses required evidence.', refs: ['target-a'] }] },
        reviewPage: 'reviews/pt-rework.md',
      } }, 'pt', { boundTaskId: review.id });
      const snapshot = await service.snapshot();
      const outcome = await handleReviewCompletion({ kanban: service,
        configProvider: { getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }) } as never,
      }, chain.id, { chainId: chain.id, phase: 'pt', sessionId: null, waitingOn: 'task/completed' }, snapshot.tasks.get(review.id)!, snapshot);
      expect(outcome).toBe('rework');
      const next = await service.snapshot();
      return [...next.tasks.values()].find(candidate => candidate.reworkReviewTaskId === review.id)!;
    };
    const firstReview = await createDownstreamFixtureTask(service, { chainId: chain.id, title: 'PT first', assignee: 'pt', mode: 'review-plan', parents: [plan.id] }, 'v');
    const firstRework = await reject(firstReview, plan.id, planRef);
    expect(firstRework).toBeDefined();
    const secondReview = [...service.snapshotSync().tasks.values()].find(candidate => candidate.assignee === 'pt' && candidate.parents.includes(firstRework.id))!;
    expect(secondReview).toBeDefined();
    await service.claimTask(firstRework.id, 'system');
    const secondPlanRef = { id: 'plan-' + firstRework.id, revision: 1, digest: canonicalDigest(planBody) };
    const secondRisk = { ...clearRisk(policyRef, secondPlanRef), items: RISK_KEYS.map(key => ({ key,
      status: key === 'shared-contract' ? 'hit' as const : 'clear' as const, materialUnknown: false,
      basisRefs: [`fact-${key}`], reason: `${key} reviewed` })), lowRisk: { goalClear: true, localized: false,
      noSharedImpact: false, verificationSufficient: true, noImportantUnknown: true, reason: 'Shared contract needs review.' } };
    await service.completeTask(firstRework.id, { summary: 'first rework plan', completedAt: Date.now(), metadata: {
      artifacts_path: join(dir, 'openspec', 'changes', 'a'),
      checklist_contract: { checklistContractVersion: 1, artifactsPath: join(dir, 'openspec', 'changes', 'a'), tasksPath: join(dir, 'openspec', 'changes', 'a', 'tasks.md') },
      execution_plan: planBody, pt_risk: secondRisk, pt_decision: { needed: true, reason: 'Shared contract needs review.' },
    } }, 'p', { boundTaskId: firstRework.id });
    const rereviewPrompt = buildContext(stubConfigProvider({ storageDir: dir }), secondReview, service.snapshotSync(), false);
    expect(rereviewPrompt).toContain('role=pt');
    expect(rereviewPrompt).toContain('scenario=返工');
    expect(rereviewPrompt).toContain('Proposed plan (not yet adopted)');
    expect(inlineContractBody(rereviewPrompt, 'Approved active policy ref=')).toEqual(policyBody);
    expect(inlineContractBody(rereviewPrompt, 'Proposed plan (not yet adopted)')).toEqual(planBody);
    const secondRework = await reject(secondReview, firstRework.id, secondPlanRef);
    expect(secondRework.reworkOfTaskId).toBe(firstRework.id);
    const finalState = await service.snapshot();
    const view = resolveRoleContractView(finalState, secondRework, false);
    expect(view.ok).toBe(true);
    if (!view.ok) return;
    const basis = view.view.basis.map(entry => entry.text).join('\n');
    expect(basis).toContain('Proposal reviewed by linked PT (not asserted as active)');
    expect(inlineContractBody(basis, 'Proposal reviewed by linked PT (not asserted as active)')).toEqual(planBody);
    await service.claimTask(secondRework.id, 'system');
    await service.blockTask(secondRework.id, 'Controlled legacy V2 replacement request', 'system');
    await expect(service.replaceBlockedTask(secondRework.id, 'Rebuild the interrupted rework card', 'human'))
      .rejects.toThrow('verified V2 blocked disposition control is unavailable');
    expect(service.snapshotSync().tasks.get(secondRework.id)?.status).toBe('blocked');
  });

  it('keeps approved policy and adopted plan on W2 created after P rework', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-two-round-p-rework-'));
    const service = new KanbanService(new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')), (review, state) => resolveReviewDeliveryContext(state, review, 'pt'), () => 'acceptance');
    const { chain, plan, policyRef, planRef, policyBody, planBody } = await v2Chain(service, dir, true);
    const reject = async (review: Awaited<ReturnType<typeof createDownstreamFixtureTask>>, targetTaskId: string, targetPlanRef: typeof planRef) => {
      await service.claimTask(review.id, 'system');
      await service.completeTask(review.id, { summary: 'review failed', completedAt: Date.now(), metadata: {
        review_evidence: { target: { kind: 'plan', taskId: targetTaskId, policyRef, planRef: targetPlanRef }, verdict: 'fail',
          evidenceRefs: ['analysis-a'], gaps: [], issues: [{ severity: 'high', title: 'Incomplete', resolved: false,
            location: 'docs/plan.md:1', basis: 'target-a', problem: 'The plan misses required evidence.', refs: ['target-a'] }] },
        reviewPage: 'reviews/pt-rework.md',
      } }, 'pt', { boundTaskId: review.id });
      const snapshot = await service.snapshot();
      const outcome = await handleReviewCompletion({ kanban: service,
        configProvider: { getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }) } as never,
      }, chain.id, { chainId: chain.id, phase: 'pt', sessionId: null, waitingOn: 'task/completed' }, snapshot.tasks.get(review.id)!, snapshot);
      expect(outcome).toBe('rework');
      const next = await service.snapshot();
      return [...next.tasks.values()].find(candidate => candidate.reworkReviewTaskId === review.id)!;
    };
    const firstReview = await createDownstreamFixtureTask(service, { chainId: chain.id, title: 'PT first', assignee: 'pt', mode: 'review-plan', parents: [plan.id] }, 'v');
    const firstRework = await reject(firstReview, plan.id, planRef);
    expect(firstRework).toBeDefined();
    const secondReview = [...service.snapshotSync().tasks.values()].find(candidate => candidate.assignee === 'pt' && candidate.parents.includes(firstRework.id))!;
    expect(secondReview).toBeDefined();
    await service.claimTask(firstRework.id, 'system');
    const secondPlanRef = { id: 'plan-' + firstRework.id, revision: 1, digest: canonicalDigest(planBody) };
    const secondRisk = { ...clearRisk(policyRef, secondPlanRef), items: RISK_KEYS.map(key => ({ key,
      status: key === 'shared-contract' ? 'hit' as const : 'clear' as const, materialUnknown: false,
      basisRefs: [`fact-${key}`], reason: `${key} reviewed` })), lowRisk: { goalClear: true, localized: false,
      noSharedImpact: false, verificationSufficient: true, noImportantUnknown: true, reason: 'Shared contract needs review.' } };
    await service.completeTask(firstRework.id, { summary: 'first rework plan', completedAt: Date.now(), metadata: {
      artifacts_path: join(dir, 'openspec', 'changes', 'a'),
      checklist_contract: { checklistContractVersion: 1, artifactsPath: join(dir, 'openspec', 'changes', 'a'), tasksPath: join(dir, 'openspec', 'changes', 'a', 'tasks.md') },
      execution_plan: planBody, pt_risk: secondRisk, pt_decision: { needed: true, reason: 'Shared contract needs review.' },
    } }, 'p', { boundTaskId: firstRework.id });
    const rereviewPrompt = buildContext(stubConfigProvider({ storageDir: dir }), secondReview, service.snapshotSync(), false);
    expect(rereviewPrompt).toContain('role=pt');
    expect(rereviewPrompt).toContain('scenario=返工');
    expect(rereviewPrompt).toContain('Proposed plan (not yet adopted)');
    expect(inlineContractBody(rereviewPrompt, 'Approved active policy ref=')).toEqual(policyBody);
    expect(inlineContractBody(rereviewPrompt, 'Proposed plan (not yet adopted)')).toEqual(planBody);
    await service.claimTask(secondReview.id, 'system');
    await service.completeTask(secondReview.id, { summary: 'review passed', completedAt: Date.now(), metadata: {
      review_evidence: { target: { kind: 'plan', taskId: firstRework.id, policyRef, planRef: secondPlanRef }, verdict: 'pass',
        evidenceRefs: ['analysis-a'], gaps: [], issues: [{ severity: 'high', title: 'Incomplete', resolved: true,
          location: 'docs/plan.md:1', basis: 'target-a', problem: 'The plan misses required evidence.', refs: ['target-a'] }] },
      reviewPage: 'reviews/pt-rework-pass.md',
    } }, 'pt', { boundTaskId: secondReview.id });
    const afterReview = await service.snapshot();
    expect(afterReview.contracts!.active.get(chain.id)!.planRef).toEqual(secondPlanRef);
    const w2 = await createAdmittedW2(service, chain.id, 'W2 after reworked P');
    expect(w2.parents).toContain(firstRework.id);
    const prompt = buildContext(stubConfigProvider({ storageDir: dir }), w2, service.snapshotSync(), false);
    expect(prompt).toContain('role=w2');
    expect(prompt).toContain('scenario=返工');
    expect(inlineContractBody(prompt, 'Approved active policy ref=')).toEqual(policyBody);
    expect(inlineContractBody(prompt, 'Adopted active plan ref=')).toEqual(planBody);
  });

  it('fails closed without creating a replacement for an anchored V2 blocked card', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-replacement-dispatch-'));
    const service = new KanbanService(new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')), undefined, () => 'acceptance');
    const { chain } = await v2Chain(service, dir);
    const old = await createAdmittedW2(service, chain.id, 'W2 replacement source');
    await service.claimTask(old.id, 'system');
    await service.blockTask(old.id, 'original explicit blocker', 'system');
    const before = service.snapshotSync();
    const count = before.tasks.size;
    const eventCount = before.events.length;
    await expect(service.replaceBlockedTask(old.id, 'human approved replacement', 'human'))
      .rejects.toThrow('verified V2 blocked disposition control is unavailable');
    const after = service.snapshotSync();
    expect(after.tasks.size).toBe(count);
    expect(after.events.length).toBe(eventCount);
    expect(after.tasks.get(old.id)?.status).toBe('blocked');
    expect([...after.tasks.values()].filter(task => task.replacementOfTaskId === old.id)).toHaveLength(0);
  });

});
