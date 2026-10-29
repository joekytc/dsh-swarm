import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { AgentRunner } from '../../src/dispatcher/agent-runner.js';
import { handleReviewCompletion } from '../../src/dispatcher/review-convergence.js';
import { resolveReviewDeliveryContext } from '../../src/dispatcher/contract-view.js';
import { canonicalDigest, type PlanBody, type PolicyBody } from '../../src/domain/execution-contract.js';
import { approvedPolicyAdmission, persistFixtureAcceptanceDecision } from '../helpers/v2-admission-fixture.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';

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

function fakeCtx(agents: unknown) {
  return { get: (name: string) => (name === 'agents' ? agents : undefined) };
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
    expectedAssertions: ['Preserves behavior'], evidenceRequirements: ['Complete report'],
    gapId: null,
  };
  const planBody: PlanBody = {
    policyRef, items: [item], constraintEvidence: [], artifactRefs: [], bootstrap: [], dependencies: [],
  };
  const plan = await service.createTask({ chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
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
  it('blocks W2 before followup when the active plan is awaiting PT adoption', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-w2-unadopted-plan-'));
    const service = new KanbanService(new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')), undefined, () => 'acceptance');
    try {
      const { chain, plan } = await v2Chain(service, dir, true);
      const w2 = await service.createTask({
        chainId: chain.id, title: 'W2 awaiting adoption', assignee: 'w', mode: 'kb', parents: [plan.id],
      }, 'v');
      const followup = vi.fn();
      const agents = { create: async () => ({ agent: {
        followup, whenIdle: vi.fn(async () => {}), session: mockSession([]),
      } }) };
      const runner = new AgentRunner(fakeCtx(agents) as never, service, stubConfigProvider(), {} as never);
      await runner.runTask(w2.id);

      expect(followup).not.toHaveBeenCalled();
      expect(service.snapshotSync().tasks.get(w2.id)?.status).toBe('failed');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('blocks v2 DT before followup when the real engine preflight reports unavailable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-dt-preflight-'));
    const service = new KanbanService(new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')), undefined, () => 'acceptance');
    try {
      const { chain, plan } = await v2Chain(service, dir);
      const dt = await service.createTask({ chainId: chain.id, title: 'DT preflight', assignee: 'dt', mode: 'review-impl', parents: [plan.id] }, 'v');
      const create = vi.fn();
      const resume = vi.fn();
      const runner = new AgentRunner(fakeCtx({ create, resume }) as never, service, stubConfigProvider(), {} as never,
        undefined, { probeOcrFn: async () => ({ installed: false, version: '', binPath: null }) });
      await runner.runTask(dt.id);
      expect(create).toHaveBeenCalledTimes(0);
      expect(resume).toHaveBeenCalledTimes(0);
      const state = new KanbanService(new FileEventStore(dir)).snapshotSync();
      expect(state.tasks.get(dt.id)?.status).toBe('blocked');
      expect(state.tasks.get(dt.id)?.attempts).toBe(0);
      expect(state.events.find(event => event.taskId === dt.id && event.kind === 'task/blocked')?.payload['reason']).toContain('review-tool-unavailable');
      expect(state.events.filter(event => event.taskId === dt.id && event.kind === 'task/failed')).toEqual([]);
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
      const w2 = await service.createTask({
        chainId: chain.id, title: 'W2', assignee: 'w', mode: 'kb', parents: [chain.id],
      }, 'v');
      // Re-parent to the real P task so the contract view can resolve the plan.
      const planTask = [...service.snapshotSync().tasks.values()].find(t => t.assignee === 'p')!;
      const w2Task = await service.createTask({
        chainId: chain.id, title: 'W2', assignee: 'w', mode: 'kb', parents: [planTask.id],
      }, 'v');
      void w2;

      const captured: string[] = [];
      const agents = {
        create: async () => {
          const events: unknown[] = [];
          const pending: Promise<void>[] = [];
          const followup = vi.fn((msg: unknown) => {
            const text = (msg as { content?: Array<{ type: string; text: string }> })?.content?.[0]?.text ?? '';
            captured.push(text);
            pending.push(Promise.resolve());
          });
          const whenIdle = vi.fn(async () => { await Promise.all(pending); });
          return { agent: { followup, whenIdle, session: mockSession(events) } };
        },
      };
      const runner = new AgentRunner(fakeCtx(agents) as never, service, stubConfigProvider(), {} as never);
      await runner.runTask(w2Task.id);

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
      expect(prompt).toContain(JSON.stringify(planBody));
      expect(prompt).toContain(`plan:${activePlanRef.id}`);
      expect(prompt).toContain('kernel=w');
      // The legacy role duties must NOT be mixed into the v2 prompt.
      expect(prompt).not.toContain('## Legacy execution contract');
      expect(prompt).not.toContain('## Legacy execution duties');
      // The exact output schema comes from the shared descriptor.
      expect(prompt).toContain('- exact output schema:');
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
      const pt = await service.createTask({
        chainId: chain.id, title: 'PT first-card review', assignee: 'pt', mode: 'review-plan', parents: [plan.id],
      }, 'v');
      const captured: string[] = [];
      const agents = {
        create: async () => {
          const pending: Promise<void>[] = [];
          const followup = vi.fn((msg: unknown) => {
            const text = (msg as { content?: Array<{ type: string; text: string }> })?.content?.[0]?.text ?? '';
            captured.push(text);
            pending.push(Promise.resolve());
          });
          const whenIdle = vi.fn(async () => { await Promise.all(pending); });
          return { agent: { followup, whenIdle, session: mockSession([]) } };
        },
      };
      const runner = new AgentRunner(fakeCtx(agents) as never, service, stubConfigProvider(), {} as never);
      await runner.runTask(pt.id);

      expect(captured).toHaveLength(1);
      const prompt = captured[0]!;
      expect(prompt).toContain(`role=pt; kernel=pt; phase=pt; chainId=${chain.id}; taskId=${pt.id}; contractVersion=v2; scenario=首卡`);
      expect(prompt).toContain(planRef.id);
      expect(prompt).toContain(planRef.digest);
      expect(prompt).toContain(policyRef.id);
      expect(prompt).toContain(policyRef.digest);
      expect(prompt).toContain('Preserve behavior');
      expect(prompt).toContain(planBody.items[0]!.expectedAssertions[0]!);
      expect(prompt).toContain('Proposed plan (not yet adopted)');
      expect(prompt).toContain('activePlan=missing');
      expect(prompt).toContain('## 本轮任务');
      expect(prompt).toContain('## 依据与边界');
      expect(prompt).toContain('## 交付与受阻处理');
      expect(prompt).toContain('- exact output schema:');
      expect(prompt).toContain('reviewPage or artifactsPath');
      expect(prompt).not.toContain('## Legacy execution contract');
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
      const pCard = await service.createTask({
        chainId: chain.id, title: 'P first card', assignee: 'p', mode: 'openspec', parents: [plan.id],
      }, 'v');
      const captured: string[] = [];
      const agents = {
        create: async () => {
          const pending: Promise<void>[] = [];
          const followup = vi.fn((msg: unknown) => {
            const text = (msg as { content?: Array<{ type: string; text: string }> })?.content?.[0]?.text ?? '';
            captured.push(text);
            pending.push(Promise.resolve());
          });
          const whenIdle = vi.fn(async () => { await Promise.all(pending); });
          return { agent: { followup, whenIdle, session: mockSession([]) } };
        },
      };
      const runner = new AgentRunner(fakeCtx(agents) as never, service, stubConfigProvider(), {} as never);
      await runner.runTask(pCard.id);

      expect(captured).toHaveLength(1);
      const prompt = captured[0]!;
      expect(prompt).toContain(`role=p; kernel=p; phase=p; chainId=${chain.id}; taskId=${pCard.id}; contractVersion=v2; scenario=首卡`);
      expect(prompt).toContain('## 本轮任务');
      expect(prompt).toContain('## 依据与边界');
      expect(prompt).toContain('## 交付与受阻处理');
      // The approved policy is a bound system fact.
      expect(prompt).toContain(policyRef.id);
      expect(prompt).toContain(policyRef.digest);
      // P has no plan yet, so the plan binding must stay explicitly missing.
      expect(prompt).toContain('activePlan=missing');
      // The P output schema comes from the shared descriptor.
      expect(prompt).toContain('execution_plan');
      expect(prompt).toContain('pt_risk');
      expect(prompt).toContain('pt_decision');
      expect(prompt).toContain('- exact output schema:');
      expect(prompt).not.toContain('## Legacy execution contract');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sends persisted user recovery direction in the resumed v2 contract after service reconstruction', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-resume-dispatch-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    try {
      const { chain, plan, artifacts } = await v2Chain(service, dir);
      const w2 = await service.createTask({
        chainId: chain.id, title: 'W2 resume', assignee: 'w', mode: 'kb', parents: [plan.id],
      }, 'v');
      const captured: string[] = [];
      const pending: Promise<void>[] = [];
      const followup = vi.fn((msg: unknown) => {
        const text = (msg as { content?: Array<{ type: string; text: string }> })?.content?.[0]?.text ?? '';
        captured.push(text);
        pending.push(Promise.resolve());
      });
      const agent = {
        followup,
        whenIdle: vi.fn(async () => { await Promise.all(pending); }),
        session: mockSession([]),
      };
      const agents = {
        create: vi.fn(async () => ({ agent })),
        get: vi.fn(() => undefined),
        resume: vi.fn(async () => ({ agent })),
      };
      const firstRunner = new AgentRunner(fakeCtx(agents) as never, service, stubConfigProvider(), {} as never);
      await firstRunner.runTask(w2.id);
      const blockedState = await service.snapshot();
      expect(blockedState.tasks.get(w2.id)?.status).toBe('blocked');

      await service.comment(w2.id, 'Resume with the approved verification plan.', 'human');
      await service.unblockTask(w2.id, 'User approved resuming this task.', 'human');
      const resumedService = new KanbanService(
        new FileEventStore(dir), undefined,
        new FileEventStore<never>(join(dir, 'planning')),
        undefined, () => 'acceptance',
      );
      resumedService.setContractArtifactStore(artifacts);
      const resumedRunner = new AgentRunner(fakeCtx(agents) as never, resumedService, stubConfigProvider(), {} as never);
      await resumedRunner.runTask(w2.id);

      expect(captured).toHaveLength(2);
      expect(agents.resume).toHaveBeenCalledOnce();
      expect(captured[0]).toContain('scenario=首卡');
      const prompt = captured[1]!;
      expect(prompt).toContain('scenario=续跑');
      expect(prompt).toContain('## 本轮任务');
      expect(prompt).toContain('## 依据与边界');
      expect(prompt).toContain('## 交付与受阻处理');
      expect(prompt).toContain('Apply the latest user recovery direction and recheck the current contract binding.');
      expect(prompt).toContain('userComment=Resume with the approved verification plan.');
      expect(prompt).toContain('- exact output schema:');
      expect(prompt).not.toContain('## Legacy execution contract');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to dispatch a PT first card when no persisted plan proposal matches the P task', async () => {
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
      const orphanP = await service.createTask({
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
      const pt = await service.createTask({
        chainId: chain.id, title: 'PT without proposal', assignee: 'pt', mode: 'review-plan', parents: [orphanP.id],
      }, 'v');

      const captured: string[] = [];
      const create = vi.fn(async () => ({
        agent: {
          followup: vi.fn((msg: unknown) => {
            const text = (msg as { content?: Array<{ type: string; text: string }> })?.content?.[0]?.text ?? '';
            captured.push(text);
          }),
          whenIdle: vi.fn(async () => {}),
          session: mockSession([]),
        },
      }));
      const runner = new AgentRunner(fakeCtx({ create }) as never, brokenService, stubConfigProvider(), {} as never);
      await runner.runTask(pt.id);

      expect(captured).toEqual([]);
      const state = await brokenService.snapshot();
      expect(state.tasks.get(pt.id)?.status).toBe('failed');
      const failure = state.events.find(event => event.taskId === pt.id && event.kind === 'task/failed');
      expect(String(failure?.payload['reason'] ?? '')).toContain('active-plan-adoption-required');
      expect(String(failure?.payload['reason'] ?? '')).toContain('refusing legacy prompt fallback');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to dispatch a PT first card whose parent is not the producer of the current plan', async () => {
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
      const otherP = await service.createTask({
        chainId: chain.id, title: 'other P', assignee: 'p', mode: 'openspec',
      }, 'v');
      const pt = await service.createTask({
        chainId: chain.id, title: 'PT on the wrong parent', assignee: 'pt', mode: 'review-plan', parents: [otherP.id],
      }, 'v');

      const captured: string[] = [];
      const create = vi.fn(async () => ({
        agent: {
          followup: vi.fn((msg: unknown) => {
            const text = (msg as { content?: Array<{ type: string; text: string }> })?.content?.[0]?.text ?? '';
            captured.push(text);
          }),
          whenIdle: vi.fn(async () => {}),
          session: mockSession([]),
        },
      }));
      const runner = new AgentRunner(fakeCtx({ create }) as never, service, stubConfigProvider(), {} as never);
      await runner.runTask(pt.id);

      expect(captured).toEqual([]);
      const state = await service.snapshot();
      expect(state.tasks.get(pt.id)?.status).toBe('failed');
      const failure = state.events.find(event => event.taskId === pt.id && event.kind === 'task/failed');
      const reason = String(failure?.payload['reason'] ?? '');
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
      const pt = await service.createTask({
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
      const agents = {
        create: async () => {
          const pending: Promise<void>[] = [];
          const followup = vi.fn((msg: unknown) => {
            const text = (msg as { content?: Array<{ type: string; text: string }> })?.content?.[0]?.text ?? '';
            captured.push(text);
            pending.push(Promise.resolve());
          });
          const whenIdle = vi.fn(async () => { await Promise.all(pending); });
          return { agent: { followup, whenIdle, session: mockSession([]) } };
        },
      };
      const runner = new AgentRunner(fakeCtx(agents) as never, service, stubConfigProvider(), {} as never);
      await runner.runTask(pRework.id);

      expect(captured).toHaveLength(1);
      const prompt = captured[0]!;
      expect(prompt).toContain('scenario=返工');
      expect(prompt).toContain('## 本轮任务');
      expect(prompt).toContain('## 依据与边界');
      expect(prompt).toContain('## 交付与受阻处理');
      expect(prompt).toContain('The proposed plan omits the required verification for this obligation.');
      expect(prompt).toContain('- exact output schema:');
      expect(prompt).not.toContain('## Legacy execution contract');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
