import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveRoleContractView } from '../../src/dispatcher/contract-view.js';
import { handleReviewCompletion } from '../../src/dispatcher/review-convergence.js';
import { buildContext } from '../../src/dispatcher/task-context.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import {
  canonicalDigest,
  type PlanBody,
  type PolicyBody,
} from '../../src/domain/execution-contract.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import type { Task } from '../../src/domain/types.js';
import { runtimeControlFor } from '../../src/services/runtime-control.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { v2PDelivery } from '../helpers/contract-review-completion-fixture.js';
import {
  approvedPolicyAdmission,
  createDownstreamFixtureTask,
  persistFixtureAcceptanceDecision,
  quiescenceHostStub,
} from '../helpers/v2-admission-fixture.js';

const config = { mode: 'remote', getEffective: () => ({}) } as never;
const temporaryDirs: string[] = [];

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function planFor(policyRef: PlanBody['policyRef'], assertion: string): PlanBody {
  return {
    policyRef,
    constraintEvidence: [],
    artifactRefs: [],
    bootstrap: [],
    dependencies: [],
    items: [{
      id: 'item-a',
      obligationIds: ['obligation-a'],
      targetIds: ['target-a'],
      method: 'automated',
      layer: 'unit',
      runner: 'npm',
      argv: ['test', '--', 'tests/a.test.ts'],
      cwd: '.',
      sourceRefs: ['analysis-a'],
      selection: { kind: 'files', values: ['tests/a.test.ts'] },
      expectedAssertions: [assertion],
      evidenceRequirements: ['Complete persisted test report'],
      gapId: null,
    }],
  };
}

interface ArtifactFixture {
  service: KanbanService;
  chainId: string;
  workspace: string;
  policyRef: PlanBody['policyRef'];
  p: Task;
  planBody: PlanBody;
  planRef: { id: string; revision: number; digest: string };
  initialArtifactsPath: string;
}

async function artifactFixture(): Promise<ArtifactFixture> {
  const root = mkdtempSync(join(tmpdir(), 'g2-pt-artifact-binding-'));
  temporaryDirs.push(root);
  const workspace = join(root, 'workspace');
  const initialArtifactsPath = join(workspace, 'openspec', 'changes', 'initial');
  mkdirSync(initialArtifactsPath, { recursive: true });
  writeFileSync(join(initialArtifactsPath, 'tasks.md'), '## target-a\n- [ ] Preserve behavior\n');

  const policyBody: PolicyBody = {
    repo: {
      repoDir: workspace,
      commonGitDir: null,
      baselineSha: null,
      targetBranch: 'feature/contracts',
    },
    targets: [{ id: 'target-a', text: 'Preserve behavior', mandatory: true }],
    runnerConstraints: [],
    dependencyGrants: [],
    environmentEffects: [],
    verificationRequirements: [{ targetId: 'target-a', layer: 'unit', method: 'automated', gapId: null }],
    exactFiles: ['tests/a.test.ts'],
    gaps: [],
    featurePushRequired: false,
  };
  const policyRef = { id: 'policy-a', revision: 1, digest: canonicalDigest(policyBody) };
  const policy = { ref: policyRef, body: policyBody, previous: null, sourceRefs: ['approval-a'] };
  const approval = {
    id: 'approval-a',
    requestId: 'approval-request-a',
    candidateDigest: policyRef.digest,
    context: { kind: 'planning' as const, sessionId: 'owner', repoDir: workspace },
    decision: 'approved' as const,
    source: 'userQuestions' as const,
    answeredAt: 1,
  };
  const admitted = approvedPolicyAdmission(policy, approval);
  const service = new KanbanService(
    new FileEventStore(join(root, 'events')),
    undefined,
    new FileEventStore<never>(join(root, 'planning')),
    (task, state) => {
      const view = resolveRoleContractView(state, task);
      return view.ok ? view.view.deliveryContext : null;
    },
    () => 'acceptance',
  );
  const artifacts = new MemoryExecutionArtifacts();
  service.setContractArtifactStore(artifacts);
  await persistFixtureAcceptanceDecision(service, admitted.v2Admission, artifacts);
  const chain = await service.createChain({
    title: 'G2 PT artifact binding',
    ownerSessionId: 'owner',
    workspaceDir: workspace,
    executionContractVersion: 2,
    v2Admission: admitted.v2Admission,
    approvedPolicy: admitted.approvedPolicy,
  }, 'human');
  const spec = await service.createSpecCard(chain.id, {
    problem: 'Bind the producer artifact location',
    solution: 'Read the exact current P handoff',
    user_stories: [],
    impl_decisions: [],
    testing: 'Exact prompt values and path negatives',
    out_of_scope: 'No new schema or persistence',
  }, 'human');
  await service.approveSpecCard(spec.id, 'human');

  const p = await createDownstreamFixtureTask(service, {
    chainId: chain.id,
    title: 'G2 P initial',
    assignee: 'p',
    mode: 'openspec',
  }, 'v');
  const planBody = planFor(policyRef, 'Preserve behavior');
  const planRef = { id: `plan-${p.id}`, revision: 1, digest: canonicalDigest(planBody) };
  await service.claimTask(p.id, 'system');
  await service.completeTask(p.id, {
    summary: 'Initial plan ready for PT review',
    completedAt: 10,
    metadata: v2PDelivery({
      artifactsPath: initialArtifactsPath,
      tasksPath: join(initialArtifactsPath, 'tasks.md'),
      planBody,
      policyRef,
      planRef,
      needed: true,
    }),
  }, 'p', { boundTaskId: p.id });
  return {
    service,
    chainId: chain.id,
    workspace,
    policyRef,
    p: service.snapshotSync().tasks.get(p.id)!,
    planBody,
    planRef,
    initialArtifactsPath,
  };
}

async function createPt(fixture: ArtifactFixture, producer: Task): Promise<Task> {
  return createDownstreamFixtureTask(fixture.service, {
    chainId: fixture.chainId,
    title: 'G2 PT review',
    assignee: 'pt',
    mode: 'review-plan',
    body: 'Review the exact current plan artifact.',
    parents: [producer.id],
  }, 'v');
}

async function interruptAndContinue(
  service: KanbanService,
  chainId: string,
  taskId: string,
): Promise<void> {
  const target = { kind: 'task' as const, chainId, taskId };
  const round = await service.openRuntimeRound(target);
  const identity = await service.reserveRuntimeAttempt(target, round.id);
  await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
    roleContextDigest: 'a'.repeat(64),
    taskFactsDigest: 'b'.repeat(64),
    contractRefs: [],
  });
  const interruptionId = `g2-pt-artifact-interruption:${taskId}`;
  await service.interruptRuntime(identity, {
    id: interruptionId,
    identity,
    target,
    code: 'runtime-unavailable',
    category: 'runtime-assembly',
    source: 'host',
    confidence: 'verified',
    detail: 'PT review interrupted before reading the bound artifact.',
    evidenceRefs: [],
  });
  const continued = await runtimeControlFor(service).continueFromBoard({
    requestId: `g2-pt-artifact-continuation:${taskId}`,
    target,
    expectedInterruptionId: interruptionId,
    continuationNote: 'Resume the same PT review from its persisted artifact binding.',
  }, quiescenceHostStub());
  if (!continued.ok) throw new Error(`continuation failed: ${continued.code}: ${continued.detail}`);
}

async function createReworkFixture(): Promise<{
  fixture: ArtifactFixture;
  initialPt: Task;
  reworkP: Task;
  reviewPt: Task;
  reworkArtifactsPath: string;
  reworkPlanRef: { id: string; revision: number; digest: string };
}> {
  const fixture = await artifactFixture();
  const initialPt = await createPt(fixture, fixture.p);
  await fixture.service.claimTask(initialPt.id, 'system');
  await fixture.service.completeTask(initialPt.id, {
    summary: 'PT rejected the initial plan',
    completedAt: 20,
    metadata: {
      review_evidence: {
        target: {
          kind: 'plan',
          taskId: fixture.p.id,
          policyRef: fixture.policyRef,
          planRef: fixture.planRef,
        },
        verdict: 'fail',
        evidenceRefs: ['analysis-a'],
        gaps: [],
        issues: [{
          severity: 'high',
          title: 'Boundary case missing',
          resolved: false,
          location: 'openspec/changes/initial/tasks.md:2',
          basis: 'target-a',
          problem: 'The plan does not state the boundary case.',
          suggestion: 'Add the exact boundary assertion.',
          refs: ['target-a'],
        }],
      },
      reviewPage: 'reviews/g2-pt-initial.md',
    },
  }, 'pt', { boundTaskId: initialPt.id });

  const reviewed = fixture.service.snapshotSync();
  const outcome = await handleReviewCompletion({
    kanban: fixture.service,
    configProvider: {
      getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }),
    } as never,
  }, fixture.chainId, {
    chainId: fixture.chainId,
    phase: 'pt',
    sessionId: null,
    waitingOn: 'task/completed',
  }, reviewed.tasks.get(initialPt.id)!, reviewed);
  expect(outcome).toBe('rework');

  const reworkState = fixture.service.snapshotSync();
  const reworkP = [...reworkState.tasks.values()]
    .find(task => task.reworkReviewTaskId === initialPt.id && task.assignee === 'p')!;
  const reviewPt = [...reworkState.tasks.values()]
    .find(task => task.parents.includes(reworkP.id) && task.assignee === 'pt')!;
  const reworkArtifactsPath = join(fixture.workspace, 'openspec', 'changes', 'rework');
  mkdirSync(reworkArtifactsPath, { recursive: true });
  writeFileSync(join(reworkArtifactsPath, 'tasks.md'), '## target-a\n- [ ] Preserve behavior and boundary case\n');
  const reworkPlan = planFor(fixture.policyRef, 'Preserve behavior and boundary case');
  const reworkPlanRef = {
    id: `plan-${reworkP.id}`,
    revision: 1,
    digest: canonicalDigest(reworkPlan),
  };
  await fixture.service.claimTask(reworkP.id, 'system');
  await fixture.service.completeTask(reworkP.id, {
    summary: 'Revised plan ready for PT re-review',
    completedAt: 30,
    metadata: v2PDelivery({
      artifactsPath: reworkArtifactsPath,
      tasksPath: join(reworkArtifactsPath, 'tasks.md'),
      planBody: reworkPlan,
      policyRef: fixture.policyRef,
      planRef: reworkPlanRef,
      needed: true,
    }),
  }, 'p', { boundTaskId: reworkP.id });
  return {
    fixture,
    initialPt,
    reworkP: fixture.service.snapshotSync().tasks.get(reworkP.id)!,
    reviewPt: fixture.service.snapshotSync().tasks.get(reviewPt.id)!,
    reworkArtifactsPath,
    reworkPlanRef,
  };
}

describe('G2 PT producer artifact binding', () => {
  it('binds the exact initial producer artifacts_path into the PT prompt and view', async () => {
    const fixture = await artifactFixture();
    const pt = await createPt(fixture, fixture.p);
    const state = fixture.service.snapshotSync();
    const view = resolveRoleContractView(state, state.tasks.get(pt.id)!);
    expect(view.ok).toBe(true);
    if (!view.ok) return;
    expect(view.view.deliveryContext.currentTarget?.taskId).toBe(fixture.p.id);
    expect(view.view.bindings).toContainEqual({
      name: 'artifactsPath',
      status: 'bound',
      value: fixture.initialArtifactsPath,
    });

    const prompt = buildContext(config, state.tasks.get(pt.id)!, state, false);
    expect(prompt).toContain(
      `role=pt; kernel=pt; phase=pt; chainId=${fixture.chainId}; taskId=${pt.id}; contractVersion=v2; scenario=首卡`,
    );
    expect(prompt).toContain(`artifactsPath=${fixture.initialArtifactsPath}`);
    expect(prompt).toContain(`"artifacts_path":"${fixture.initialArtifactsPath}"`);
    expect(prompt).not.toContain('analysis-required');
    expect(prompt).not.toContain('reviewPage or artifactsPath');
  });

  it('binds rework and resume to the current producer instead of the old initial handoff', async () => {
    const {
      fixture,
      reviewPt,
      reworkP,
      reworkArtifactsPath,
      reworkPlanRef,
    } = await createReworkFixture();
    const reworkState = fixture.service.snapshotSync();
    const reworkPrompt = buildContext(config, reworkState.tasks.get(reviewPt.id)!, reworkState, false);
    expect(reworkPrompt).toContain(
      `role=pt; kernel=pt; phase=pt; chainId=${fixture.chainId}; taskId=${reviewPt.id}; contractVersion=v2; scenario=返工`,
    );
    expect(reworkPrompt).toContain(`currentTarget.taskId=${reworkP.id}`);
    expect(reworkPrompt).toContain(
      `currentTarget.planRef=${reworkPlanRef.id}@${reworkPlanRef.revision}:${reworkPlanRef.digest}`,
    );
    expect(reworkPrompt).toContain(`artifactsPath=${reworkArtifactsPath}`);
    expect(reworkPrompt).not.toContain(`artifactsPath=${fixture.initialArtifactsPath}`);
    expect(reworkPrompt).not.toContain('analysis-required');

    await interruptAndContinue(fixture.service, fixture.chainId, reviewPt.id);
    const resumeState = fixture.service.snapshotSync();
    const resumedPrompt = buildContext(config, resumeState.tasks.get(reviewPt.id)!, resumeState, false);
    expect(resumedPrompt).toContain(
      `role=pt; kernel=pt; phase=pt; chainId=${fixture.chainId}; taskId=${reviewPt.id}; contractVersion=v2; scenario=续跑`,
    );
    expect(resumedPrompt).toContain(`currentTarget.taskId=${reworkP.id}`);
    expect(resumedPrompt).toContain(`artifactsPath=${reworkArtifactsPath}`);
    expect(resumedPrompt).not.toContain(`artifactsPath=${fixture.initialArtifactsPath}`);
    expect(resumedPrompt).not.toContain('analysis-required');
  });

  it.each([
    ['empty', ''],
    ['relative', 'openspec/changes/relative'],
    ['outside workspace', '/private/tmp/outside-pt-artifact'],
  ])('fails closed for an %s artifacts_path', async (_name, artifactsPath) => {
    const fixture = await artifactFixture();
    const pt = await createPt(fixture, fixture.p);
    const state = structuredClone(fixture.service.snapshotSync());
    const handoff = state.handoffs.get(fixture.p.id)!;
    state.handoffs.set(fixture.p.id, {
      ...handoff,
      metadata: { ...handoff.metadata, artifacts_path: artifactsPath },
    });
    expect(resolveRoleContractView(state, state.tasks.get(pt.id)!)).toMatchObject({
      ok: false,
      code: 'pt-review-artifact-path-invalid',
      paths: ['artifacts_path'],
    });
  });

  it('rejects a PT card whose parent is not the current plan producer', async () => {
    const fixture = await artifactFixture();
    const pt = await createPt(fixture, fixture.p);
    const foreignP = await createDownstreamFixtureTask(fixture.service, {
      chainId: fixture.chainId,
      title: 'Foreign P',
      assignee: 'p',
      mode: 'openspec',
    }, 'v');
    const state = structuredClone(fixture.service.snapshotSync());
    const wrongPt = { ...state.tasks.get(pt.id)!, parents: [foreignP.id] };
    state.tasks.set(pt.id, wrongPt);
    const rejected = resolveRoleContractView(state, wrongPt);
    expect(rejected).toMatchObject({ ok: false, paths: ['planRef'] });
    if (!rejected.ok) {
      expect(['active-plan-adoption-required', 'plan-producer-mismatch']).toContain(rejected.code);
    }
  });
});
