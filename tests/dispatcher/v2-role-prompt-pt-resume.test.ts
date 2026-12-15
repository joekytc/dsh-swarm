import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgentRunner } from '../../src/dispatcher/agent-runner.js';
import { resolveReviewDeliveryContext } from '../../src/dispatcher/contract-view.js';
import { handleReviewCompletion } from '../../src/dispatcher/review-convergence.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { canonicalDigest, type PlanBody, type PolicyBody } from '../../src/domain/execution-contract.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { runtimeControlFor } from '../../src/services/runtime-control.js';
import type { ReviewIssue, Task } from '../../src/domain/types.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { approvedPolicyAdmission, createDownstreamFixtureTask, persistFixtureAcceptanceDecision, quiescenceHostStub } from '../helpers/v2-admission-fixture.js';

const temporaryDirs: string[] = [];

afterEach(() => {
  while (temporaryDirs.length > 0) rmSync(temporaryDirs.pop()!, { recursive: true, force: true });
});

const RISK_KEYS = [
  'security-data', 'shared-contract', 'state-concurrency',
  'runtime-impact', 'unit-coupling', 'verification',
] as const;

async function board() {
  const dir = mkdtempSync(join(tmpdir(), 'v2-pt-resume-'));
  temporaryDirs.push(dir);
  const service = new KanbanService(
    new FileEventStore(join(dir, 'events')),
    undefined,
    new FileEventStore<never>(join(dir, 'planning')),
    (review, state) => resolveReviewDeliveryContext(state, review, 'pt'),
    () => 'acceptance',
  );
  const artifacts = new MemoryExecutionArtifacts();
  service.setContractArtifactStore(artifacts);
  const policyBody: PolicyBody = {
    repo: { repoDir: dir, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
    targets: [
      { id: 'target-a', text: 'Preserve boundary behavior', mandatory: true },
      { id: 'target-b', text: 'Keep established naming', mandatory: true },
    ],
    runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
    verificationRequirements: [
      { targetId: 'target-a', layer: 'unit', method: 'automated', gapId: null },
      { targetId: 'target-b', layer: 'unit', method: 'automated', gapId: null },
    ],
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
    title: 'PT and P followup contract', ownerSessionId: 'owner', workspaceDir: dir,
    v2Admission: admitted.v2Admission,
    approvedPolicy: admitted.approvedPolicy,
  }, 'human');
  const spec = await service.createSpecCard(chain.id, {
    problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
    testing: 't', out_of_scope: 'o',
  }, 'human');
  await service.approveSpecCard(spec.id, 'human');
  const item: PlanBody['items'][number] = {
    id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a', 'target-b'],
    method: 'automated', layer: 'unit', runner: 'npm', argv: ['test', '--', 'tests/a.test.ts'],
    cwd: '.', sourceRefs: ['analysis-a'], selection: { kind: 'files', values: ['tests/a.test.ts'] },
    expectedAssertions: ['Preserves established behavior'], evidenceRequirements: ['Complete report'],
    gapId: null,
  };
  const planBody: PlanBody = {
    policyRef, items: [item], constraintEvidence: [], artifactRefs: [], bootstrap: [], dependencies: [],
  };
  return { dir, service, chain, policyRef, planBody };
}

async function deliverPlan(
  fixture: Awaited<ReturnType<typeof board>>,
  task: Task,
  body: PlanBody,
) {
  const { dir, service, policyRef } = fixture;
  const planRef = { id: `plan-${task.id}`, revision: 1, digest: canonicalDigest(body) };
  await service.claimTask(task.id, 'system');
  await service.completeTask(task.id, {
    summary: 'Plan delivered for PT review', completedAt: Date.now(),
    metadata: {
      artifacts_path: join(dir, 'openspec', 'changes', 'a'),
      checklist_contract: {
        checklistContractVersion: 1 as const,
        artifactsPath: join(dir, 'openspec', 'changes', 'a'),
        tasksPath: join(dir, 'openspec', 'changes', 'a', 'tasks.md'),
      },
      execution_plan: body,
      pt_decision: { needed: true, reason: 'Shared contract impact requires PT review.' },
      pt_risk: {
        policyRef, planRef,
        items: RISK_KEYS.map(key => ({
          key, status: key === 'shared-contract' ? 'hit' as const : 'clear' as const,
          materialUnknown: false, basisRefs: [`fact-${key}`],
          reason: `${key} was checked against approved scope`,
        })),
        lowRisk: {
          goalClear: true, localized: false, noSharedImpact: false,
          verificationSufficient: true, noImportantUnknown: true,
          reason: 'Shared contract impact requires PT review.',
        },
      },
    },
  }, 'p', { boundTaskId: task.id });
  return planRef;
}

/** Session cwd per created agent session, keyed by the agents façade object. */
const createdSessions = new WeakMap<object, Map<string, string>>();

function fakeSessionPersistence(agents: unknown) {
  return {
    async stat(id: string) {
      const cwd = createdSessions.get(agents as object)?.get(id);
      return cwd === undefined ? undefined : { header: { id, cwd } };
    },
    async flush() {},
  };
}

async function reserveAttempt(service: KanbanService, chainId: string, taskId: string) {
  const target = { kind: 'task' as const, chainId, taskId };
  const round = await service.openRuntimeRound(target);
  return service.reserveRuntimeAttempt(target, round.id);
}

async function interruptAndContinue(
  service: KanbanService,
  chainId: string,
  taskId: string,
  detail: string,
  continuationNote: string,
) {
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
    requestId: `continue-${taskId}`, target, expectedInterruptionId: interruptionId, continuationNote,
  }, quiescenceHostStub());
  if (!continued.ok) throw new Error('fixture continuation failed: ' + continued.code);
  return service.reserveRuntimeAttempt(target, continued.roundId);
}

function capturingAgents() {
  const captured: string[] = [];
  const mounted: string[] = [];
  const registered: string[] = [];
  const guards: unknown[] = [];
  const sessions = new Map<string, string>();
  const makeAgent = async (options: unknown) => {
    const spawn = options as { sessionId?: string; meta?: { cwd?: string } };
    if (spawn.sessionId) sessions.set(spawn.sessionId, spawn.meta?.cwd ?? '');
    const tools = new Map<string, unknown>();
    const agent = {
      followup: vi.fn((message: unknown) => {
        const text = (message as { content?: Array<{ text?: string }> }).content?.[0]?.text;
        captured.push(text ?? '');
      }),
      whenIdle: vi.fn(async () => {}),
      session: {
        seq: 0,
        snapshotEvents: () => [],
        append: () => {},
      },
    };
    const agentCtx = {
      get(name: string) {
        return name === 'agentPresets'
          ? { mount: async (_ctx: unknown, id: string) => { mounted.push(id); } }
          : undefined;
      },
      tools: {
        register(definition: { name?: string }) {
          if (definition.name) {
            registered.push(definition.name);
            tools.set(definition.name, definition);
          }
          return () => {};
        },
        get(name: string) { return tools.get(name); },
        guard(guard: unknown) { guards.push(guard); return () => {}; },
        restrict: () => () => {},
      },
      on: () => () => {},
    };
    await (options as { setup: (ctx: unknown, agent: unknown) => Promise<void> }).setup(agentCtx, agent);
    return { agent };
  };
  const agents = {
    create: vi.fn(makeAgent),
    resume: vi.fn(makeAgent),
    get: vi.fn(() => undefined),
  };
  createdSessions.set(agents as object, sessions);
  return {
    captured, mounted, registered, guards, agents,
  };
}

function runner(service: KanbanService, agents: unknown, storageDir: string) {
  return new AgentRunner(
    {
      get: (name: string) => name === 'agents'
        ? agents
        : name === 'sessionPersistence'
          ? fakeSessionPersistence(agents)
          : undefined,
    } as never,
    service,
    { mode: 'remote', getEffective: () => ({ storageDir }) } as never,
    {} as never,
    { provider: 'test', model: 'test-model' },
  );
}

function assertProductionSetup(capture: ReturnType<typeof capturingAgents>, role: 'p' | 'pt') {
  expect(capture.mounted).toEqual([`kanban-${role}`]);
  expect(capture.registered).toContain('kanban_complete');
  expect(capture.guards.length).toBeGreaterThanOrEqual(2);
}

describe('PT and P v2 prompts through KanbanService, AgentRunner setup and followup', () => {
  it('dispatches a new PT re-review card with the revised plan and only open issue details', async () => {
    const fixture = await board();
    const { service, chain, policyRef } = fixture;
    const p = await createDownstreamFixtureTask(service, { chainId: chain.id, title: 'P initial plan', assignee: 'p', mode: 'openspec' }, 'v');
    const firstPlanRef = await deliverPlan(fixture, p, fixture.planBody);
    const pt = await createDownstreamFixtureTask(service, {
      chainId: chain.id, title: 'PT first review', assignee: 'pt', mode: 'review-plan', parents: [p.id],
    }, 'v');
    const open: ReviewIssue = {
      severity: 'high', title: 'Boundary assertion is missing', resolved: false,
      location: 'openspec/changes/a/tasks.md:3', basis: 'target-a boundary behavior',
      problem: 'The proposed plan does not state the edge case to verify.',
      suggestion: 'Add an edge case assertion to the plan.', refs: ['target-a'],
    };
    const resolved: ReviewIssue = {
      severity: 'high', title: 'Earlier naming mismatch already fixed', resolved: true,
      location: 'openspec/changes/a/design.md:2', basis: 'target-b established naming',
      problem: 'This old naming mismatch was already corrected.', refs: ['target-b'],
    };
    await service.claimTask(pt.id, 'system');
    await service.completeTask(pt.id, {
      summary: 'PT rejected the plan', completedAt: Date.now(),
      metadata: {
        review_evidence: {
          target: { kind: 'plan', taskId: p.id, policyRef, planRef: firstPlanRef },
          verdict: 'fail', evidenceRefs: ['analysis-a'], gaps: [], issues: [open, resolved],
        },
        reviewPage: 'reviews/pt-first.md',
      },
    }, 'pt', { boundTaskId: pt.id });
    const rejected = service.snapshotSync();
    expect(rejected.contracts!.reviews.get(pt.id)?.reasonKind).toBe('plan-failure');
    expect(rejected.events.some(event => event.taskId === pt.id && event.kind === 'review/failed')).toBe(true);

    // The production convergence path is the only writer of a rework cycle: a
    // real failed plan review produces the rework P card and the new PT card.
    const outcome = await handleReviewCompletion({
      kanban: service,
      configProvider: { getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }) } as never,
    }, chain.id, {
      chainId: chain.id, phase: 'pt', sessionId: null, waitingOn: 'task/completed',
    }, rejected.tasks.get(pt.id)!, rejected);
    expect(outcome).toBe('rework');
    const afterCycle = service.snapshotSync();
    const reworkP = [...afterCycle.tasks.values()].find(task => task.reworkReviewTaskId === pt.id)!;
    const reviewPt = [...afterCycle.tasks.values()].find(task =>
      task.assignee === 'pt' && task.mode === 'review-plan' && task.parents.includes(reworkP.id))!;
    expect(reworkP).toMatchObject({ assignee: 'p', mode: 'openspec', reworkOfTaskId: p.id });
    expect(reviewPt.parents).toEqual([reworkP.id]);
    expect(reviewPt.id).not.toBe(pt.id);

    const revisedBody: PlanBody = {
      ...fixture.planBody,
      items: [{ ...fixture.planBody.items[0]!, expectedAssertions: ['Preserves established behavior and the edge case'] }],
    };
    const revisedPlanRef = await deliverPlan(fixture, reworkP, revisedBody);
    const capture = capturingAgents();
    const identity = await reserveAttempt(service, chain.id, reviewPt.id);
    await runner(service, capture.agents, fixture.dir).runTask(reviewPt.id, identity);

    expect(capture.agents.create).toHaveBeenCalledOnce();
    assertProductionSetup(capture, 'pt');
    expect(capture.captured).toHaveLength(1);
    const prompt = capture.captured[0]!;
    const currentIssues = prompt.split('当前问题：')[1]?.split('绑定：')[0] ?? '';
    expect(prompt).toContain(`- pt · ${reviewPt.id} · 返工`);
    expect(currentIssues).toContain(open.title);
    expect(currentIssues).toContain(open.basis);
    expect(currentIssues).toContain(open.problem);
    expect(currentIssues).toContain('resolved issue ref=target-b');
    expect(currentIssues).not.toContain(resolved.title);
    expect(currentIssues).not.toContain(resolved.problem);
    expect(prompt).toContain('currentTarget.kind=plan');
    expect(prompt).toContain(`currentTarget.taskId=${reworkP.id}`);
    expect(prompt).toContain(`currentTarget.policyRef=${policyRef.id}@${policyRef.revision}:${policyRef.digest}`);
    expect(prompt).toContain(`currentTarget.planRef=${revisedPlanRef.id}@${revisedPlanRef.revision}:${revisedPlanRef.digest}`);
    expect(prompt).not.toContain(`currentTarget.planRef=${firstPlanRef.id}@${firstPlanRef.revision}:${firstPlanRef.digest}`);
    // A plan review target carries no code digest. The renderer states that
    // explicitly, so the assertion is "no real digest leaks", not "no line".
    expect(prompt).toContain('currentTarget.codeDigest=none');
    expect(prompt).not.toMatch(/currentTarget\.codeDigest=[0-9a-f]{64}/);
    // The authoritative task body stays intact; the issue projection references
    // resolved issues without repeating their detail as current work.
    const taskDetails = prompt.split('### 当前任务详细上下文\n')[1]?.split('\n- currentTarget.kind=')[0] ?? '';
    expect(taskDetails).toContain(resolved.problem);
    expect(taskDetails).toContain(resolved.title);
    expect(currentIssues).not.toContain(resolved.problem);
    expect(currentIssues).not.toContain(resolved.title);
    expect(prompt).toMatch(/交付对象挂载位置：handoff\.metadata/);
    expect(prompt).toContain('- 交付键：required=[review_evidence]');
    expect(prompt).toContain('declared=[review_evidence, artifacts_path, reviewPage]');
    // The plan review target must not be polluted by a delivery code digest,
    // and the receiver schema must not accept one either.
    expect(prompt).not.toMatch(/currentTarget\.codeDigest=[0-9a-f]{64}/);
    expect(prompt).not.toContain('"codeDigest"');
  });

  it('resumes the same PT card with the runtime interruption, continuation note and current plan target', async () => {
    const fixture = await board();
    const { service, chain, policyRef } = fixture;
    const p = await createDownstreamFixtureTask(service, { chainId: chain.id, title: 'P initial plan', assignee: 'p', mode: 'openspec' }, 'v');
    const planRef = await deliverPlan(fixture, p, fixture.planBody);
    const pt = await createDownstreamFixtureTask(service, {
      chainId: chain.id, title: 'PT paused review', assignee: 'pt', mode: 'review-plan', parents: [p.id],
    }, 'v');
    const capture = capturingAgents();
    const interruption = 'runtime-unavailable: PT dispatch paused until the restored plan target can be reloaded.';
    const continuationNote = 'Read the restored plan artifact, then finish the boundary case review.';
    const identity = await interruptAndContinue(service, chain.id, pt.id, interruption, continuationNote);
    createdSessions.get(capture.agents as object)?.set(identity.sessionId, fixture.dir);

    await runner(service, capture.agents, fixture.dir).runTask(pt.id, identity);

    expect(capture.agents.resume).toHaveBeenCalledOnce();
    assertProductionSetup(capture, 'pt');
    expect(capture.captured).toHaveLength(1);
    const prompt = capture.captured[0]!;
    expect(prompt).toContain(`- pt · ${pt.id} · 续跑`);
    expect(prompt).toContain('系统中断原因（运行事实');
    expect(prompt).toContain(continuationNote);
    expect(prompt).toContain(interruption);
    expect(prompt).toMatch(/nextAction=\S/);
    expect(prompt).toContain(`currentTarget.taskId=${p.id}`);
    expect(prompt).toContain(`currentTarget.policyRef=${policyRef.id}@${policyRef.revision}:${policyRef.digest}`);
    expect(prompt).toContain(`currentTarget.planRef=${planRef.id}@${planRef.revision}:${planRef.digest}`);
    // Opening a session is not proof that the model still sees its first card.
    // The review must be actionable even if all previous card messages were removed.
    expect(prompt).toContain('target-a=Preserve boundary behavior');
    expect(prompt).toContain('targetId=target-a; layer=unit');
    expect(prompt).toContain('Preserves established behavior');
    // Master plan v1.1 T10 Step 4 and prompt-assembly-contract §6 require the
    // Continuation note is persisted separately from the system interruption;
    // neither replaces the approved plan binding.
    expect(prompt).toContain('human continuation note');
  });

  it('resumes P with a user continuation note without adopting a proposed plan', async () => {
    const fixture = await board();
    const { service, chain, policyRef } = fixture;
    const producer = await createDownstreamFixtureTask(service, { chainId: chain.id, title: 'P proposed plan', assignee: 'p', mode: 'openspec' }, 'v');
    const unadoptedPlanRef = await deliverPlan(fixture, producer, fixture.planBody);
    expect(service.snapshotSync().contracts!.active.get(chain.id)?.planRef).toBeNull();

    const p = await createDownstreamFixtureTask(service, {
      chainId: chain.id, title: 'P pending plan followup', assignee: 'p', mode: 'openspec', parents: [producer.id],
    }, 'v');
    const capture = capturingAgents();
    const interruption = 'runtime-unavailable: P dispatch paused while refreshing the persisted source view.';
    const continuationNote = 'Restore the source reference and continue planning; do not treat the candidate as adopted.';
    const identity = await interruptAndContinue(service, chain.id, p.id, interruption, continuationNote);
    createdSessions.get(capture.agents as object)?.set(identity.sessionId, fixture.dir);

    await runner(service, capture.agents, fixture.dir).runTask(p.id, identity);

    expect(capture.agents.resume).toHaveBeenCalledOnce();
    assertProductionSetup(capture, 'p');
    expect(capture.captured).toHaveLength(1);
    const prompt = capture.captured[0]!;
    expect(prompt).toContain(`- p · ${p.id} · 续跑`);
    expect(prompt).toContain(continuationNote);
    expect(prompt).toContain(interruption);
    expect(prompt).toMatch(/nextAction=\S/);
    expect(prompt).toContain('生效修订：');
    expect(prompt).toContain('待落实修订：');
    expect(prompt).toContain('execution_plan');
    expect(prompt).toContain('pt_risk');
    expect(prompt).toContain('pt_decision');
    expect(prompt).toContain(`activePolicy=${policyRef.id}@${policyRef.revision}:${policyRef.digest}`);
    expect(prompt).toContain('activePlan=missing');
    expect(prompt).not.toContain(`activePlan=${unadoptedPlanRef.id}@${unadoptedPlanRef.revision}:${unadoptedPlanRef.digest}`);
    expect(prompt).not.toContain('Adopted active plan');
    // Same authority as the PT resume grid: the human unblock decision is a
    // recovery source of its own and must reach the resumed role prompt.
    expect(prompt).toContain('human continuation note');
  });
});
