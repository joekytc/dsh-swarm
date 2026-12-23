import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { canonicalDigest, type ContractEvent, type Ref } from '../../src/domain/execution-contract.js';
import type { KanbanEvent, Task } from '../../src/domain/types.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import { handleReviewCompletion } from '../../src/dispatcher/review-convergence.js';
import { createDownstreamFixtureTask } from '../helpers/v2-admission-fixture.js';
import type { ChainOrchestration } from '../../src/dispatcher/phase-model.js';
import { buildRuntimeView } from '../../src/dispatcher/runtime-view.js';
import { VOrchestrator } from '../../src/dispatcher/v-orchestrator.js';
import type { CapabilitySnapshot } from '../../src/domain/capability.js';
import { runtimeControlFor } from '../../src/services/runtime-control.js';
import { quiescenceHostStub } from '../helpers/v2-admission-fixture.js';
import { runtimeLimitGateState, runtimeQualityScopeForInterruption, runtimeTargetKey, type RuntimeIdentity } from '../../src/domain/runtime-execution.js';

const capabilitySnapshot: CapabilitySnapshot = {
  openspec: { layout: true, validator: 'local', state: 'available' },
  skills: { installed: [], state: 'available' },
  presets: { registered: ['kanban-v'], state: 'available' },
  mcp: { tapd: false, semble: false, codegraph: false },
  ocr: { available: false, mode: 'degraded', state: 'degraded' },
};

const issues = [{
  severity: 'high' as const, title: 'delivery rejected', detail: 'fix the delivery',
  location: 'docs/plan.md:1', basis: 'target-a', problem: 'The delivery misses target-a.',
  refs: ['target-a'], resolved: false,
}];

function reviewTask(id: string, chainId: string, assignee: 'pt' | 'dt', parents: string[], reviewAttempt = 0): Task {
  return {
    id, chainId, title: 'review', body: '', assignee, status: 'done',
    mode: assignee === 'pt' ? 'review-plan' : 'review-impl',
    priority: 1, parents, children: [], createdBy: 'v', attempts: 0, heartbeats: [],
    sessionId: 'kbn-' + id, reworkOfTaskId: null, resumeSessionId: null,
    reviewAttempt, reviewStatus: 'not-required', capabilities: null,
  };
}

/** An adopted V2 chain with a done D delivery and its PT review lineage. */
async function adoptedReviewFixture(options: { vOrchestrator?: boolean } = {}) {
  const f = contractFixture();
  const chainId = f.chainId;
  const store = new FileEventStore(f.tempDir);
  const at = Date.now();
  await store.append({
    chainId, taskId: null, kind: 'chain/created', author: 'system', at,
    payload: {
      id: chainId, title: 'rework window', status: 'executing', rootTaskId: 'd-task',
      specCardId: options.vOrchestrator ? 'spec-rework' : null,
      ownerSessionId: 'owner', workspaceDir: f.tempDir,
      checklistContractVersion: null, executionContractVersion: 2,
      capabilities: options.vOrchestrator ? capabilitySnapshot : null, createdAt: at,
    },
  });
  if (options.vOrchestrator) {
    await store.append({
      chainId, taskId: null, kind: 'spec-card/created', author: 'human', at,
      payload: {
        id: 'spec-rework', chainId, status: 'draft',
        sections: { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' },
        attachments: [], targetBranch: null, rawDialogueRef: null, approvedAt: null, approvedBy: null,
      },
    });
    await store.append({
      chainId, taskId: null, kind: 'spec-card/approved', author: 'human', at,
      payload: { id: 'spec-rework' },
    });
  }
  await store.append({
    chainId, taskId: null, kind: 'runtime/adopted', author: 'system', at,
    payload: { version: 1, policySnapshot: DEFAULT_RUNTIME_POLICY },
  });
  if (options.vOrchestrator) {
    await store.append({ chainId, taskId: null, kind: 'chain/executing', author: 'system', at, payload: {} });
  }
  const approval = f.index.approvals.get('approval-a')!;
  const appendContract = async (event: ContractEvent, taskId: string | null) => {
    const payload = Object.fromEntries(Object.entries(event).filter(([key]) => key !== 'type'));
    await store.append({ chainId: event.chainId, taskId, kind: event.type, payload, author: 'system', at: Date.now() });
  };
  if (options.vOrchestrator) {
    await appendContract({ type: 'contract/policy-approved', chainId, policy: f.policy, approval }, null);
    const phaseService = new KanbanService(store);
    const target = { kind: 'orchestration' as const, chainId, phase: 'p' as const };
    const round = await phaseService.openRuntimeRound(target);
    const identity = await phaseService.reserveRuntimeAttempt(target, round.id);
    await phaseService.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const admission = await phaseService.issuePhaseCardAdmission({
      chainId, phase: 'p', phaseRevision: 1,
      createRequestId: 'rework-fixture-p', callId: 'rework-fixture-p-call',
    });
    await phaseService.createPhaseTask({
      admission, chainId, title: 'P phase admission receipt',
      createRequestId: 'rework-fixture-p', callId: 'rework-fixture-p-call',
    }, 'v');
    await phaseService.settleRuntimeAttempt(identity, 'success');
  }
  const dTask: Task = {
    id: 'd-task', chainId, title: 'D', body: '', assignee: 'd', status: 'todo', mode: 'execute',
    priority: 1, parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [],
    sessionId: 'kbn-d-task', reworkOfTaskId: null, resumeSessionId: null,
    reviewAttempt: 0, reviewStatus: 'not-required', capabilities: null,
  };
  await store.append({ chainId, taskId: dTask.id, kind: 'task/created', author: 'v', at, payload: { ...dTask } });
  await store.append({ chainId, taskId: dTask.id, kind: 'task/claimed', author: 'system', at, payload: {} });
  const pTask: Task = {
    id: 'p-task', chainId, title: 'P', body: '', assignee: 'p', status: 'todo', mode: 'openspec',
    priority: 1, parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [],
    sessionId: 'kbn-p-task', reworkOfTaskId: null, resumeSessionId: null,
    reviewAttempt: 0, reviewStatus: 'not-required', capabilities: null,
  };
  await store.append({ chainId, taskId: pTask.id, kind: 'task/created', author: 'v', at, payload: { ...pTask } });
  await store.append({ chainId, taskId: pTask.id, kind: 'task/claimed', author: 'system', at, payload: {} });
  await store.append({ chainId, taskId: pTask.id, kind: 'task/completed', author: 'system', at,
    payload: { summary: 'planned', metadata: {}, completedAt: at } });
  await store.append({ chainId, taskId: dTask.id, kind: 'task/completed', author: 'system', at,
    payload: { summary: 'delivered', metadata: {}, completedAt: at } });
  if (!options.vOrchestrator) {
    await store.append({ chainId, taskId: null, kind: 'chain/executing', author: 'system', at, payload: {} });
  }
  if (!options.vOrchestrator) {
    await appendContract({ type: 'contract/policy-approved', chainId, policy: f.policy, approval }, null);
  }
  await appendContract({ type: 'contract/plan-proposed', chainId, plan: f.plan, producerTaskId: 'p-task' }, 'p-task');
  await appendContract({
    type: 'contract/plan-adopted', chainId, planRef: f.plan.ref,
    expectedPolicyRef: f.policy.ref, expectedPlanRef: null, basisRefs: ['pt-pass'],
    budgetSnapshot: { 'obligation-a': 5 },
    obligationBindings: [{ itemId: f.item.id, obligationIds: f.item.obligationIds, basisRefs: ['approved'] }],
  }, null);
  const service = new KanbanService(store);
  return { service, store, chainId, dTask, f, at };
}

/** Build a real PT lineage with three bound reworks and a terminal failed review. */
async function seedExhaustedTerminalPtReview(options: { vOrchestrator?: boolean } = {}) {
  const fixture = await adoptedReviewFixture(options);
  const { service, chainId, f } = fixture;
  const artifacts = new MemoryExecutionArtifacts();
  service.setContractArtifactStore(artifacts);
  const emitBatch = (events: unknown[]) => (service as unknown as { emitBatch(events: unknown[]): Promise<unknown> }).emitBatch(events);
  const rootTaskId = 'p-task';
  let source = service.snapshotSync().tasks.get(rootTaskId)!;
  let review = await createDownstreamFixtureTask(service, {
    chainId, title: 'PT initial review', assignee: 'pt', mode: 'review-plan', parents: [source.id],
  }, 'v');
  const completeFailedReview = async (reviewId: string, evidenceRef: string) => {
    await service.claimTask(reviewId, 'system');
    await service.recordReview(reviewId, rootTaskId, { verdict: 'fail', issues }, 'system');
    const persisted = {
      target: { kind: 'plan' as const, taskId: rootTaskId, policyRef: f.policy.ref, planRef: f.plan.ref },
      verdict: 'fail' as const, evidenceRefs: [evidenceRef], gaps: [], issues,
    };
    const result = await artifacts.putJson(persisted);
    await service.appendContractEvent({
      type: 'contract/review-recorded', chainId,
      review: { reviewTaskId: reviewId, target: persisted.target, result, reasonKind: 'plan-failure' },
    }, reviewId);
    await emitBatch([{
      chainId, taskId: reviewId, kind: 'task/completed',
      payload: { summary: 'failed terminal review', metadata: {}, completedAt: Date.now() },
      author: 'system', at: Date.now(),
    }]);
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    await completeFailedReview(review.id, `analysis-${attempt + 1}`);
    const cycle = await service.createReworkCycle({
      sourceTaskId: source.id, reviewTaskId: review.id, reason: 'review failed', issues,
      followup: { title: `PT re-review ${attempt + 1}`, assignee: 'pt', mode: 'review-plan', body: 'recheck' },
    }, 'system');
    if (!cycle) throw new Error('fixture failed to create rework cycle');
    await emitBatch([
      { chainId, taskId: cycle.rework.id, kind: 'task/claimed', payload: {}, author: 'system', at: Date.now() },
      { chainId, taskId: cycle.rework.id, kind: 'task/completed',
        payload: { summary: `rework ${attempt + 1} delivery`, metadata: {}, completedAt: Date.now() },
        author: 'system', at: Date.now() },
    ]);
    source = cycle.rework;
    review = cycle.review;
  }
  await completeFailedReview(review.id, 'analysis-terminal');

  const phaseTarget = { kind: 'orchestration' as const, chainId, phase: 'pt' as const };
  const round = await service.openRuntimeRound(phaseTarget);
  const phaseIdentity: RuntimeIdentity = await service.reserveRuntimeAttempt(phaseTarget, round.id);
  await service.activateRuntimeAttempt(phaseIdentity, 1, 1, 0, new AbortController().signal, {
    roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
  });
  return { ...fixture, artifacts, review, source, phaseTarget, phaseIdentity, emitBatch, completeFailedReview };
}

/** Complete a review task as a persisted plan-failure under the given contract refs. */
async function persistFailedReview(
  service: KanbanService,
  artifacts: MemoryExecutionArtifacts,
  chainId: string,
  targetTaskId: string,
  reviewId: string,
  evidenceRef: string,
  policyRef: Ref,
  planRef: Ref,
  kind: 'plan' | 'delivery' = 'plan',
  rootTaskId: string = targetTaskId,
): Promise<void> {
  const emitBatch = (events: unknown[]) => (service as unknown as { emitBatch(events: unknown[]): Promise<unknown> }).emitBatch(events);
  await service.claimTask(reviewId, 'system');
  await service.recordReview(reviewId, rootTaskId, { verdict: 'fail', issues }, 'system');
  const persisted = {
    target: kind === 'plan'
      ? { kind: 'plan' as const, taskId: targetTaskId, policyRef, planRef }
      : { kind: 'delivery' as const, taskId: targetTaskId, policyRef, planRef, codeDigest: canonicalDigest(evidenceRef) },
    verdict: 'fail' as const,
    ...(kind === 'delivery' ? { acceptance: 'rejected' as const } : {}),
    evidenceRefs: [evidenceRef],
    gaps: [],
    issues,
  };
  const result = await artifacts.putJson(persisted);
  await service.appendContractEvent({
    type: 'contract/review-recorded', chainId,
    review: {
      reviewTaskId: reviewId, target: persisted.target, result,
      reasonKind: kind === 'plan' ? 'plan-failure' : 'implementation-failure',
    },
  }, reviewId);
  await emitBatch([{
    chainId, taskId: reviewId, kind: 'task/completed',
    payload: { summary: 'failed terminal review', metadata: {}, completedAt: Date.now() },
    author: 'system', at: Date.now(),
  }]);
}

async function completeRework(service: KanbanService, chainId: string, reworkId: string): Promise<void> {
  const emitBatch = (events: unknown[]) => (service as unknown as { emitBatch(events: unknown[]): Promise<unknown> }).emitBatch(events);
  await emitBatch([
    { chainId, taskId: reworkId, kind: 'task/claimed', payload: {}, author: 'system', at: Date.now() },
    { chainId, taskId: reworkId, kind: 'task/completed',
      payload: { summary: 'rework delivery', metadata: {}, completedAt: Date.now() },
      author: 'system', at: Date.now() },
  ]);
}

/** Apply a real approved amendment that changes both the policy and the plan. */
async function reviseContractPolicyAndPlan(fixture: Awaited<ReturnType<typeof adoptedReviewFixture>>) {
  const { service, chainId, f } = fixture;
  const candidateDigest = canonicalDigest({ revisionCandidate: 'rework-policy-v2' });
  const candidate = {
    id: 'rework-policy-candidate',
    ref: { id: 'rework-policy-candidate', revision: 1, digest: candidateDigest },
    artifact: {
      path: 'objects/rework-policy-candidate.json', sha256: candidateDigest,
      mediaType: 'application/json', complete: true,
    },
    requestingTaskId: 'd-task',
    policyRef: f.policy.ref,
    planRef: f.plan.ref,
    codeDigest: candidateDigest,
  };
  await service.appendContractEvent({
    type: 'contract/revision-requested', chainId, taskId: 'd-task', candidate,
    oldRefs: { policyRef: f.policy.ref, planRef: f.plan.ref }, codeDigest: candidateDigest,
  }, 'd-task');

  const approval = {
    id: 'approval-rework-policy-v2', requestId: 'approval-request-rework-policy-v2',
    candidateDigest,
    context: {
      kind: 'amendment' as const, chainId, taskId: 'd-task',
      policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: candidateDigest,
    },
    decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: Date.now(),
  };
  const policyBody = {
    ...f.policy.body,
    targets: f.policy.body.targets.map(target => ({ ...target, text: `${target.text} after approved revision` })),
  };
  const policy = {
    ...f.policy,
    ref: { ...f.policy.ref, revision: f.policy.ref.revision + 1, digest: canonicalDigest(policyBody) },
    body: policyBody,
    previous: f.policy.ref,
    sourceRefs: [approval.id],
  };
  const planBody = { ...f.plan.body, policyRef: policy.ref };
  const plan = {
    ...f.plan,
    ref: { ...f.plan.ref, revision: f.plan.ref.revision + 1, digest: canonicalDigest(planBody) },
    body: planBody,
    previous: f.plan.ref,
    sourceRefs: ['analysis-rework-revision'],
  };
  await service.appendContractEvent({ type: 'contract/policy-approved', chainId, policy, approval }, null);
  await service.appendContractEvent({ type: 'contract/plan-proposed', chainId, plan, producerTaskId: 'd-task' }, 'd-task');
  await service.appendContractEvent({
    type: 'contract/revision-approved', chainId, candidateRef: candidate.ref, approval,
    newPolicyRef: policy.ref, newPlanRef: plan.ref,
  }, null);
  await service.appendContractEvent({
    type: 'contract/plan-adopted', chainId, planRef: plan.ref,
    expectedPolicyRef: f.policy.ref, expectedPlanRef: f.plan.ref, basisRefs: ['pt-pass'],
    budgetSnapshot: { 'obligation-a': 5 },
    obligationBindings: [{ itemId: f.item.id, obligationIds: f.item.obligationIds, basisRefs: ['approved'] }],
  }, null);
  return { policy, plan, approval, candidate };
}

describe('V2 rework window and lineage budget', () => {
  it('reserves the finite rework window in the same batch as the rework card', async () => {
    const { service, chainId, dTask, f } = await adoptedReviewFixture();
    const pt = reviewTask('pt-1', chainId, 'pt', [dTask.id]);
    const created = await createDownstreamFixtureTask(service, { chainId, title: 'PT', assignee: 'pt', mode: 'review-plan', parents: [dTask.id] }, 'v');
    await service.claimTask(created.id, 'system');
    await service.recordReview(created.id, dTask.id, { verdict: 'fail', issues }, 'system');

    const cycle = await service.createReworkCycle({
      sourceTaskId: dTask.id, reviewTaskId: created.id, reason: 'review failed', issues,
      followup: { title: 'PT re-review', assignee: 'pt', mode: 'review-plan', body: 'recheck' },
    }, 'system');

    expect(cycle).not.toBeNull();
    const state = service.snapshotSync();
    const windows = [...state.runtime.qualityWindows.values()]
      .filter(window => window.scope.kind === 'rework');
    expect(windows).toHaveLength(1);
    expect(windows[0]).toMatchObject({
      chainId, scope: { kind: 'rework', role: 'pt', reviewRootId: dTask.id }, limit: 3,
    });
    const binding = state.runtime.reworkBindings.get(cycle!.rework.id);
    expect(binding).toMatchObject({ windowId: windows[0]!.id, reviewRootId: dTask.id });
    // The window, the binding and the rework card are one atomic batch.
    const kinds = state.events.slice(-3).map((event: KanbanEvent) => event.kind);
    expect(kinds).toEqual(['task/created', 'runtime/quality-extension-granted', 'runtime/rework-bound']);
  });

  it('refuses a fourth rework card after the finite lineage budget is used', async () => {
    const { service, chainId, dTask, f, store } = await adoptedReviewFixture();
    const artifacts = new MemoryExecutionArtifacts();
    service.setContractArtifactStore(artifacts);
    let source = dTask;
    let lastReview = '';

    for (let attempt = 0; attempt < 3; attempt++) {
      const review = await createDownstreamFixtureTask(service, {
        chainId, title: `PT round ${attempt + 1}`, assignee: 'pt', mode: 'review-plan',
        parents: [source.id],
      }, 'v');
      await service.claimTask(review.id, 'system');
      await service.recordReview(review.id, dTask.id, { verdict: 'fail', issues }, 'system');
      const persisted = {
        target: { kind: 'plan' as const, taskId: 'p-task', policyRef: f.policy.ref, planRef: f.plan.ref },
        verdict: 'fail' as const,
        evidenceRefs: [`analysis-${attempt + 1}`],
        gaps: [],
        issues,
      };
      const result = await artifacts.putJson(persisted);
      await service.appendContractEvent({
        type: 'contract/review-recorded', chainId,
        review: { reviewTaskId: review.id, target: persisted.target, result, reasonKind: 'plan-failure' },
      }, review.id);
      const cycle = await service.createReworkCycle({
        sourceTaskId: source.id, reviewTaskId: review.id, reason: 'review failed', issues,
        followup: { title: `PT re-review ${attempt + 2}`, assignee: 'pt', mode: 'review-plan', body: 'recheck' },
      }, 'system');
      expect(cycle).not.toBeNull();
      lastReview = cycle!.review.id;
      if (attempt < 2) {
        await (service as unknown as { emitBatch(events: unknown[]): Promise<unknown> }).emitBatch([
          { chainId, taskId: cycle!.rework.id, kind: 'task/claimed', payload: {}, author: 'system', at: Date.now() },
          { chainId, taskId: cycle!.rework.id, kind: 'task/completed',
            payload: { summary: `rework ${attempt + 1} historical delivery`, metadata: {}, completedAt: Date.now() },
            author: 'system', at: Date.now() },
        ]);
        source = cycle!.rework;
      }
    }

    expect(source.reviewAttempt).toBe(2);
    const fourthReview = await createDownstreamFixtureTask(service, {
      chainId, title: 'PT round 4', assignee: 'pt', mode: 'review-plan', parents: [source.id],
    }, 'v');
    await service.claimTask(fourthReview.id, 'system');
    await service.recordReview(fourthReview.id, dTask.id, { verdict: 'fail', issues }, 'system');
    await expect(service.createReworkCycle({
      sourceTaskId: source.id, reviewTaskId: fourthReview.id, reason: 'review failed', issues,
      followup: { title: 'PT re-review 5', assignee: 'pt', mode: 'review-plan', body: 'recheck' },
    }, 'system')).rejects.toThrow(/rework-limit: review lineage .* already used 3 reworks/);

    const state = service.snapshotSync();
    expect([...state.runtime.qualityWindows.values()]
      .filter(window => window.scope.kind === 'rework')).toHaveLength(1);
    expect([...state.runtime.reworkBindings.keys()]).toHaveLength(3);
    expect(lastReview).toBeTruthy();
  });

  it('interrupts the active orchestration attempt for a terminal review at the rework limit', async () => {
    const { service, chainId, review, phaseTarget, phaseIdentity, f } = await seedExhaustedTerminalPtReview();
    const outcome = await handleReviewCompletion({
      kanban: service,
      configProvider: { getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }) } as never,
    }, chainId, { phase: 'pt' } as unknown as ChainOrchestration,
    service.snapshotSync().tasks.get(review.id)!, service.snapshotSync());

    expect(outcome).toBe('gave-up');
    const state = service.snapshotSync();
    const interruption = [...state.runtime.interruptions.values()][0]!;
    expect(interruption).toMatchObject({
      target: phaseTarget, code: 'rework-limit', category: 'real-quality-failure', confidence: 'verified',
    });
    expect(state.runtime.currentByTarget.get(JSON.stringify(['orchestration', chainId, 'pt']))?.interruptionId)
      .toBe(interruption.id);
    expect([...state.runtime.attempts.values()].find(value => value.identity.attemptId === phaseIdentity.attemptId))
      .toMatchObject({ status: 'settled', outcome: 'failure' });
    expect(state.tasks.get(review.id)?.status).toBe('done');
    expect(state.events.some(event => event.taskId === review.id && event.kind === 'review/gave-up')).toBe(false);
    expect(buildRuntimeView(state, state.tasks.get(review.id)!)).toMatchObject({
      lifecycle: 'done',
      stop: { code: 'rework-limit' },
      actions: [expect.objectContaining({ kind: 'continue', target: phaseTarget, interruptionId: interruption.id })],
    });
    await expect(service.archiveTask(review.id, 'human'))
      .rejects.toThrow(/review card carries the current rework-limit phase gate/);
    expect(f.index.approvals.has('approval-a')).toBe(true);
  });

  it('creates revised GREEN windows with the effective policy reference and exposes their budget', async () => {
    const fixture = await adoptedReviewFixture();
    const revised = await reviseContractPolicyAndPlan(fixture);
    const { service, chainId } = fixture;
    const state = service.snapshotSync();
    const active = state.contracts!.active.get(chainId)!;
    const policyKey = `${active.policyRef.id}@${active.policyRef.revision}:${active.policyRef.digest}`;
    const planKey = `${active.planRef!.id}@${active.planRef!.revision}:${active.planRef!.digest}`;
    const revisedGreen = [...state.runtime.qualityWindows.values()]
      .filter(window => window.scope.kind === 'green' && window.planRef === planKey);
    expect(revisedGreen).toHaveLength(1);
    expect(revisedGreen[0]).toMatchObject({ policyRef: policyKey, planRef: planKey, limit: 5 });
    expect(revisedGreen[0]!.policyRef)
      .toBe(`${revised.policy.ref.id}@${revised.policy.ref.revision}:${revised.policy.ref.digest}`);

    const task = await createDownstreamFixtureTask(service, {
      chainId, title: 'D after revision', assignee: 'd', mode: 'execute', parents: [],
    }, 'v');
    const target = { kind: 'task' as const, chainId, taskId: task.id };
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    expect(service.runtimeGreenBudgetForTask(task.id, identity.sessionId, 'obligation-a'))
      .toMatchObject({ count: 0, limit: 5, reservedCount: 0 });
  });

  it('creates a contract-scoped rework window after revision and keeps exhaustion continuable', async () => {
    const fixture = await adoptedReviewFixture();
    const { service, chainId, dTask } = fixture;
    const artifacts = new MemoryExecutionArtifacts();
    service.setContractArtifactStore(artifacts);
    const rootTaskId = dTask.id;
    let source = service.snapshotSync().tasks.get(rootTaskId)!;
    let review = await createDownstreamFixtureTask(service, {
      chainId, title: 'DT initial review', assignee: 'dt', mode: 'review-impl', parents: [source.id],
    }, 'v');
    await persistFailedReview(
      service, artifacts, chainId, source.id, review.id, 'analysis-old-contract',
      fixture.f.policy.ref, fixture.f.plan.ref, 'delivery',
    );
    const oldCycle = await service.createReworkCycle({
      sourceTaskId: source.id, reviewTaskId: review.id, reason: 'review failed', issues,
      followup: { title: 'DT old-contract re-review', assignee: 'dt', mode: 'review-impl', body: 'recheck' },
    }, 'system');
    expect(oldCycle).not.toBeNull();
    await completeRework(service, chainId, oldCycle!.rework.id);
    source = oldCycle!.rework;
    review = oldCycle!.review;
    expect([...service.snapshotSync().runtime.qualityWindows.values()]
      .filter(window => window.scope.kind === 'rework')).toHaveLength(1);

    const revised = await reviseContractPolicyAndPlan(fixture);
    const revisedPolicyKey = `${revised.policy.ref.id}@${revised.policy.ref.revision}:${revised.policy.ref.digest}`;
    const revisedPlanKey = `${revised.plan.ref.id}@${revised.plan.ref.revision}:${revised.plan.ref.digest}`;
    const createCycle = async (attempt: number) => {
      await persistFailedReview(
        service, artifacts, chainId, source.id, review.id, `analysis-revised-${attempt}`,
        revised.policy.ref, revised.plan.ref, 'delivery', rootTaskId,
      );
      const cycle = await service.createReworkCycle({
        sourceTaskId: source.id, reviewTaskId: review.id, reason: 'review failed', issues,
        followup: { title: `DT revised re-review ${attempt}`, assignee: 'dt', mode: 'review-impl', body: 'recheck' },
      }, 'system');
      expect(cycle).not.toBeNull();
      await completeRework(service, chainId, cycle!.rework.id);
      source = cycle!.rework;
      review = cycle!.review;
      return cycle!;
    };

    const firstRevised = await createCycle(1);
    let state = service.snapshotSync();
    const revisedWindows = [...state.runtime.qualityWindows.values()]
      .filter(window => window.scope.kind === 'rework'
        && window.policyRef === revisedPolicyKey && window.planRef === revisedPlanKey);
    expect(revisedWindows).toHaveLength(1);
    expect(state.runtime.reworkBindings.get(firstRevised.rework.id)?.windowId).toBe(revisedWindows[0]!.id);

    await createCycle(2);
    await createCycle(3);
    await persistFailedReview(
      service, artifacts, chainId, source.id, review.id, 'analysis-revised-terminal',
      revised.policy.ref, revised.plan.ref, 'delivery', rootTaskId,
    );
    const phaseTarget = { kind: 'orchestration' as const, chainId, phase: 'dt' as const };
    const round = await service.openRuntimeRound(phaseTarget);
    const identity = await service.reserveRuntimeAttempt(phaseTarget, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const configProvider = {
      getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }),
    } as never;
    const outcome = await handleReviewCompletion({
      kanban: service, configProvider,
    }, chainId, { phase: 'dt' } as unknown as ChainOrchestration,
    service.snapshotSync().tasks.get(review.id)!, service.snapshotSync());
    expect(outcome).toBe('gave-up');
    state = service.snapshotSync();
    const interruption = [...state.runtime.interruptions.values()].find(value => value.code === 'rework-limit')!;
    expect(interruption).toBeDefined();
    expect(buildRuntimeView(state, state.tasks.get(review.id)!).actions)
      .toContainEqual(expect.objectContaining({
        kind: 'continue', target: phaseTarget, interruptionId: interruption.id,
      }));
    const continued = await runtimeControlFor(service).continueFromBoard({
      requestId: 'continue-revised-window', target: phaseTarget, expectedInterruptionId: interruption.id,
    }, quiescenceHostStub());
    expect(continued).toMatchObject({ ok: true });
    const resumed = await handleReviewCompletion({
      kanban: service, configProvider,
    }, chainId, { phase: 'dt' } as unknown as ChainOrchestration,
    service.snapshotSync().tasks.get(review.id)!, service.snapshotSync());
    expect(resumed).toBe('rework');
    state = service.snapshotSync();
    expect([...state.runtime.qualityWindows.values()]
      .find(window => window.createdByControlId === 'board:continue-revised-window'))
      .toMatchObject({
        policyRef: revisedPolicyKey, planRef: revisedPlanKey,
        scope: { kind: 'rework', role: 'dt', reviewRootId: rootTaskId },
      });
  });

  it('releases the waived rework-limit gate with a fresh round and retires the stale attempt pointer', async () => {
    const { service, chainId, review, phaseTarget, phaseIdentity } = await seedExhaustedTerminalPtReview();
    const configProvider = {
      getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }),
    } as never;
    const outcome = await handleReviewCompletion({
      kanban: service, configProvider,
    }, chainId, { phase: 'pt' } as unknown as ChainOrchestration,
    service.snapshotSync().tasks.get(review.id)!, service.snapshotSync());
    expect(outcome).toBe('gave-up');
    let state = service.snapshotSync();
    const interruption = [...state.runtime.interruptions.values()].find(value => value.code === 'rework-limit')!;
    const blockedState = {
      ...state,
      chains: new Map(state.chains).set(chainId, { ...state.chains.get(chainId)!, status: 'blocked' as const }),
    };
    expect(buildRuntimeView(blockedState, blockedState.tasks.get(review.id)!).actions.some(action => action.kind === 'continue'))
      .toBe(false);
    await expect(service.archiveTask(review.id, 'human'))
      .rejects.toThrow(/review card carries the current rework-limit phase gate/);

    // The gate release is server owned: a bare domain call may not clear it.
    await expect(service.waiveReview(review.id, 'p-task', 'human waiver closes the phase gate', 'human'))
      .rejects.toThrow(/waiver release requires a verified runtime gate authority/);
    expect(service.snapshotSync().events.some(event => event.kind === 'review/waived')).toBe(false);

    const before = state.runtime.currentByTarget.get(runtimeTargetKey(phaseTarget))!;
    const waived = await runtimeControlFor(service).waiveReviewWithGateRelease({
      reviewTaskId: review.id, targetTaskId: 'p-task', reason: 'human waiver closes the phase gate', actor: 'human',
    }, quiescenceHostStub());
    expect(waived.kind).toBe('review/waived');
    state = service.snapshotSync();
    const released = state.runtime.currentByTarget.get(runtimeTargetKey(phaseTarget))!;
    expect(released.interruptionId).toBeNull();
    expect(released.attemptId).toBeNull();
    expect(released.roundId).not.toBe(before.roundId);
    // The interrupted attempt stays in the audit history; nothing is rewritten.
    expect([...state.runtime.attempts.values()].find(value => value.identity.attemptId === phaseIdentity.attemptId))
      .toMatchObject({ status: 'settled', outcome: 'failure' });
    // The recovery is real: a fresh attempt binds to the new round instead of
    // hitting the stale attempt pointer of the interrupted round.
    const identity = await service.reserveRuntimeAttempt(phaseTarget, released.roundId);
    expect(identity.attemptId).not.toBe(phaseIdentity.attemptId);
    expect(buildRuntimeView(state, state.tasks.get(review.id)!).actions.some(action => action.kind === 'continue'))
      .toBe(false);
    expect(await runtimeControlFor(service).continueFromBoard({
      requestId: 'stale-after-waiver', target: phaseTarget, expectedInterruptionId: interruption.id,
    }, quiescenceHostStub())).toMatchObject({ ok: false, code: 'stale-interruption' });
  });

  it('keeps a blocked chain from archiving the terminal review card that owns the gate', async () => {
    const { service, chainId, review } = await seedExhaustedTerminalPtReview();
    await handleReviewCompletion({
      kanban: service,
      configProvider: { getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }) } as never,
    }, chainId, { phase: 'pt' } as unknown as ChainOrchestration,
    service.snapshotSync().tasks.get(review.id)!, service.snapshotSync());
    await service.blockChain(chainId, 'chain-level stop');

    await expect(service.archiveTask(review.id, 'human'))
      .rejects.toThrow(/review card carries the current rework-limit phase gate/);
  });

  it('clears a superseded orchestration interruption on phase advance', async () => {
    const { service, chainId, review, phaseTarget } = await seedExhaustedTerminalPtReview();
    const configProvider = {
      getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }),
    } as never;
    const outcome = await handleReviewCompletion({
      kanban: service, configProvider,
    }, chainId, { phase: 'pt' } as unknown as ChainOrchestration,
    service.snapshotSync().tasks.get(review.id)!, service.snapshotSync());
    expect(outcome).toBe('gave-up');
    let state = service.snapshotSync();
    const interruption = [...state.runtime.interruptions.values()].find(value => value.code === 'rework-limit')!;

    const second = await seedExhaustedTerminalPtReview();
    const secondOutcome = await handleReviewCompletion({
      kanban: second.service, configProvider,
    }, second.chainId, { phase: 'pt' } as unknown as ChainOrchestration,
    second.service.snapshotSync().tasks.get(second.review.id)!, second.service.snapshotSync());
    expect(secondOutcome).toBe('gave-up');
    const secondInterruption = [...second.service.snapshotSync().runtime.interruptions.values()]
      .find(value => value.code === 'rework-limit')!;
    await second.service.openRuntimeRound({ kind: 'orchestration', chainId: second.chainId, phase: 'w2' });
    state = second.service.snapshotSync();
    expect(state.runtime.currentByTarget.get(runtimeTargetKey(second.phaseTarget))?.interruptionId).toBeNull();
    expect(await runtimeControlFor(second.service).continueFromBoard({
      requestId: 'stale-after-phase-advance', target: second.phaseTarget, expectedInterruptionId: secondInterruption.id,
    }, quiescenceHostStub())).toMatchObject({ ok: false, code: 'stale-interruption' });
  });

  it('never clears an interruption the waiver does not own', async () => {
    const { service, chainId, review, phaseTarget, phaseIdentity } = await seedExhaustedTerminalPtReview();
    const configProvider = {
      getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }),
    } as never;
    await handleReviewCompletion({
      kanban: service, configProvider,
    }, chainId, { phase: 'pt' } as unknown as ChainOrchestration,
    service.snapshotSync().tasks.get(review.id)!, service.snapshotSync());
    // A newer, unrelated stop replaces the rework-limit gate of that phase.
    await service.interruptRuntime(phaseIdentity, {
      id: randomUUID(), identity: phaseIdentity, target: phaseTarget,
      code: 'model-unavailable', category: 'environment-unavailable', source: 'host',
      confidence: 'verified', detail: 'competing host stop', evidenceRefs: [],
    });
    const competing = service.snapshotSync().runtime.currentByTarget.get(runtimeTargetKey(phaseTarget))!;
    expect(competing.interruptionId).toBeTruthy();
    const roundBefore = competing.roundId;

    const waived = await runtimeControlFor(service).waiveReviewWithGateRelease({
      reviewTaskId: review.id, targetTaskId: 'p-task', reason: 'human waiver closes the phase gate', actor: 'human',
    }, quiescenceHostStub());
    expect(waived.kind).toBe('review/waived');
    const state = service.snapshotSync();
    const current = state.runtime.currentByTarget.get(runtimeTargetKey(phaseTarget))!;
    // The unrelated stop is still the current one and no round was replaced.
    expect(current.interruptionId).toBe(competing.interruptionId);
    expect(current.roundId).toBe(roundBefore);
    expect(state.runtime.continueReceipts.size).toBe(0);
  });

  it('refuses a release authority that no longer names the current gate', async () => {
    const { service, chainId, review, phaseTarget, phaseIdentity } = await seedExhaustedTerminalPtReview();
    const configProvider = {
      getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }),
    } as never;
    await handleReviewCompletion({
      kanban: service, configProvider,
    }, chainId, { phase: 'pt' } as unknown as ChainOrchestration,
    service.snapshotSync().tasks.get(review.id)!, service.snapshotSync());
    // Capture the verified authority without committing the waiver.
    let captured: unknown;
    const spy = vi.spyOn(service, 'waiveReview').mockImplementation((...args: unknown[]) => {
      captured = args[4];
      return Promise.resolve({
        seq: -1, chainId, taskId: review.id, kind: 'review/waived', payload: {}, author: 'human', at: Date.now(),
      } as never);
    });
    await runtimeControlFor(service).waiveReviewWithGateRelease({
      reviewTaskId: review.id, targetTaskId: 'p-task', reason: 'human waiver closes the phase gate', actor: 'human',
    }, quiescenceHostStub());
    spy.mockRestore();
    expect(captured).toBeTruthy();
    // The gate moves on before the batch lands: the stale authority is refused.
    await service.interruptRuntime(phaseIdentity, {
      id: randomUUID(), identity: phaseIdentity, target: phaseTarget,
      code: 'model-unavailable', category: 'environment-unavailable', source: 'host',
      confidence: 'verified', detail: 'competing host stop', evidenceRefs: [],
    });
    await expect(service.waiveReview(review.id, 'p-task', 'human waiver closes the phase gate', 'human', captured as never))
      .rejects.toThrow(/waiver release authority does not match the current phase gate/);
    expect(service.snapshotSync().events.some(event => event.kind === 'review/waived')).toBe(false);
  });

  it('replays the waived gate release identically after a restart', async () => {
    const { service, chainId, review, phaseTarget, f } = await seedExhaustedTerminalPtReview();
    const configProvider = {
      getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }),
    } as never;
    await handleReviewCompletion({
      kanban: service, configProvider,
    }, chainId, { phase: 'pt' } as unknown as ChainOrchestration,
    service.snapshotSync().tasks.get(review.id)!, service.snapshotSync());
    await runtimeControlFor(service).waiveReviewWithGateRelease({
      reviewTaskId: review.id, targetTaskId: 'p-task', reason: 'human waiver closes the phase gate', actor: 'human',
    }, quiescenceHostStub());
    const live = service.snapshotSync();
    const restarted = new KanbanService(new FileEventStore(f.tempDir));
    const replayed = restarted.snapshotSync();
    expect(replayed.runtime.currentByTarget.get(runtimeTargetKey(phaseTarget)))
      .toEqual(live.runtime.currentByTarget.get(runtimeTargetKey(phaseTarget)));
    expect(replayed.runtime.rounds.size).toBe(live.runtime.rounds.size);
    expect([...replayed.runtime.continueReceipts.values()])
      .toEqual([...live.runtime.continueReceipts.values()]);
    expect(replayed.tasks.get('p-task')?.reviewStatus).toBe('waived');
  });

  it('commits one rework-limit interruption under concurrent requests', async () => {
    const { service, chainId, phaseTarget } = await seedExhaustedTerminalPtReview();
    await Promise.all([
      service.interruptReworkLimit({
        chainId, role: 'pt', reviewRootId: 'p-task', detail: 'review lineage exhausted its window',
      }),
      service.interruptReworkLimit({
        chainId, role: 'pt', reviewRootId: 'p-task', detail: 'review lineage exhausted its window',
      }),
    ]);
    const state = service.snapshotSync();
    const interruptions = [...state.runtime.interruptions.values()].filter(value => value.code === 'rework-limit');
    expect(interruptions).toHaveLength(1);
    expect(state.runtime.currentByTarget.get(runtimeTargetKey(phaseTarget))?.interruptionId).toBe(interruptions[0]!.id);
    expect(state.events.filter(event => event.kind === 'runtime/attempt-ended')).toHaveLength(1);
  });

  it('refuses a rework-limit interruption before the lineage window is exhausted', async () => {
    const fixture = await adoptedReviewFixture();
    const { service, chainId, dTask, f } = fixture;
    const artifacts = new MemoryExecutionArtifacts();
    service.setContractArtifactStore(artifacts);
    const review = await createDownstreamFixtureTask(service, {
      chainId, title: 'PT initial review', assignee: 'pt', mode: 'review-plan', parents: [dTask.id],
    }, 'v');
    await persistFailedReview(
      service, artifacts, chainId, dTask.id, review.id, 'analysis-first',
      f.policy.ref, f.plan.ref, 'delivery', dTask.id,
    );
    const cycle = await service.createReworkCycle({
      sourceTaskId: dTask.id, reviewTaskId: review.id, reason: 'review failed', issues,
      followup: { title: 'PT re-review', assignee: 'pt', mode: 'review-plan', body: 'recheck' },
    }, 'system');
    expect(cycle).not.toBeNull();
    const phaseTarget = { kind: 'orchestration' as const, chainId, phase: 'pt' as const };
    const round = await service.openRuntimeRound(phaseTarget);
    const identity = await service.reserveRuntimeAttempt(phaseTarget, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const before = service.snapshotSync().events.length;
    await expect(service.interruptReworkLimit({
      chainId, role: 'pt', reviewRootId: dTask.id, detail: 'window is still open',
    })).rejects.toThrow(/rework window is not exhausted/);
    expect(service.snapshotSync().events).toHaveLength(before);
  });

  it('classifies legacy rework-limit evidence from the active window only', async () => {
    const { service, chainId, review, phaseTarget } = await seedExhaustedTerminalPtReview();
    const configProvider = {
      getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }),
    } as never;
    await handleReviewCompletion({
      kanban: service, configProvider,
    }, chainId, { phase: 'pt' } as unknown as ChainOrchestration,
    service.snapshotSync().tasks.get(review.id)!, service.snapshotSync());
    const state = service.snapshotSync();
    const interruption = [...state.runtime.interruptions.values()].find(value => value.code === 'rework-limit')!;
    const legacy = {
      ...interruption,
      evidenceRefs: interruption.evidenceRefs.filter(ref => !ref.startsWith('quality-window:')),
    };
    expect(runtimeLimitGateState(state, phaseTarget, legacy)).toEqual({
      status: 'active', scope: ['rework-role:pt', 'rework-root:p-task'],
    });
    const windowId = interruption.evidenceRefs
      .find(ref => ref.startsWith('quality-window:'))!.slice('quality-window:'.length);
    const bindings = new Map(state.runtime.reworkBindings);
    for (const [id, binding] of bindings) {
      if (binding.windowId === windowId) { bindings.delete(id); break; }
    }
    expect(runtimeLimitGateState({ ...state, runtime: { ...state.runtime, reworkBindings: bindings } }, phaseTarget, legacy))
      .toEqual({ status: 'superseded', scope: [] });
    const noWindowsState = {
      ...state,
      runtime: { ...state.runtime, qualityWindows: new Map(state.runtime.qualityWindows) },
    };
    noWindowsState.runtime.qualityWindows.clear();
    expect(runtimeLimitGateState(noWindowsState, phaseTarget, legacy))
      .toEqual({ status: 'invalid', scope: [] });
  });

  it('keeps an old rework-limit interruption continuable into a fresh window after amendment', async () => {
    const seeded = await seedExhaustedTerminalPtReview();
    const { service, chainId, review, phaseTarget } = seeded;
    const configProvider = {
      getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }),
    } as never;
    const originalTarget = service.snapshotSync().runtime.currentByTarget.get(runtimeTargetKey(phaseTarget))!;
    const outcome = await handleReviewCompletion({
      kanban: service, configProvider,
    }, chainId, { phase: 'pt' } as unknown as ChainOrchestration,
    service.snapshotSync().tasks.get(review.id)!, service.snapshotSync());
    expect(outcome).toBe('gave-up');
    expect(service.snapshotSync().runtime.currentByTarget.get(runtimeTargetKey(phaseTarget))?.roundId)
      .toBe(originalTarget.roundId);
    const before = service.snapshotSync();
    const interruption = [...before.runtime.interruptions.values()]
      .find(value => value.code === 'rework-limit')!;
    expect(buildRuntimeView(before, before.tasks.get(review.id)!).actions)
      .toContainEqual(expect.objectContaining({ kind: 'continue', interruptionId: interruption.id }));
    const revised = await reviseContractPolicyAndPlan(seeded);
    const carried = buildRuntimeView(service.snapshotSync(), service.snapshotSync().tasks.get(review.id)!).actions
      .find(action => action.kind === 'continue');
    expect(carried).toMatchObject({ kind: 'continue', interruptionId: interruption.id, grantsWindow: false });
    expect(runtimeQualityScopeForInterruption(service.snapshotSync(), phaseTarget, interruption)).toEqual([]);
    const continued = await runtimeControlFor(service).continueFromBoard({
      requestId: 'superseded-rework-continue', target: phaseTarget, expectedInterruptionId: interruption.id,
    }, quiescenceHostStub());
    expect(continued).toMatchObject({ ok: true, delivery: 'dispatch' });
    expect(service.snapshotSync().runtime.currentByTarget.get(runtimeTargetKey(phaseTarget))?.interruptionId)
      .toBeNull();
    const resumed = await handleReviewCompletion({
      kanban: service, configProvider,
    }, chainId, { phase: 'pt' } as unknown as ChainOrchestration,
    service.snapshotSync().tasks.get(review.id)!, service.snapshotSync());
    expect(resumed).toBe('rework');
    const state = service.snapshotSync();
    const revisedPolicyKey = `${revised.policy.ref.id}@${revised.policy.ref.revision}:${revised.policy.ref.digest}`;
    const revisedPlanKey = `${revised.plan.ref.id}@${revised.plan.ref.revision}:${revised.plan.ref.digest}`;
    const freshWindow = [...state.runtime.qualityWindows.values()]
      .find(window => window.scope.kind === 'rework'
        && window.scope.role === 'pt' && window.scope.reviewRootId === 'p-task'
        && window.policyRef === revisedPolicyKey && window.planRef === revisedPlanKey);
    expect(freshWindow).toMatchObject({
      scope: { kind: 'rework', role: 'pt', reviewRootId: 'p-task' },
      policyRef: revisedPolicyKey, planRef: revisedPlanKey, limit: 3,
    });
    const nextRework = [...state.tasks.values()].find(task => task.reworkReviewTaskId === review.id);
    expect(nextRework).toBeDefined();
    expect(state.runtime.reworkBindings.get(nextRework!.id)?.windowId).toBe(freshWindow!.id);
  });

  it('applies a granted rework window through handleReviewCompletion instead of the historical attempt count', async () => {
    const { service, chainId, review, phaseTarget, f } = await seedExhaustedTerminalPtReview();
    const first = await handleReviewCompletion({
      kanban: service,
      configProvider: { getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }) } as never,
    }, chainId, { phase: 'pt' } as unknown as ChainOrchestration,
    service.snapshotSync().tasks.get(review.id)!, service.snapshotSync());
    expect(first).toBe('gave-up');
    let state = service.snapshotSync();
    const interruption = [...state.runtime.interruptions.values()][0]!;

    const continued = await runtimeControlFor(service).continueFromBoard({
      requestId: 'grant-rework-window', target: phaseTarget, expectedInterruptionId: interruption.id,
    }, quiescenceHostStub());
    expect(continued).toMatchObject({ ok: true, delivery: 'dispatch' });
    state = service.snapshotSync();
    expect([...state.runtime.qualityWindows.values()].filter(window => window.scope.kind === 'rework')).toHaveLength(2);
    expect([...state.runtime.qualityWindows.values()].filter(window => window.createdByControlId === 'board:grant-rework-window'))
      .toMatchObject([{ scope: { kind: 'rework', role: 'pt', reviewRootId: 'p-task' }, limit: 3 }]);

    const outcome = await handleReviewCompletion({
      kanban: service,
      configProvider: { getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }) } as never,
    }, chainId, { phase: 'pt' } as unknown as ChainOrchestration,
    service.snapshotSync().tasks.get(review.id)!, service.snapshotSync());
    expect(outcome).toBe('rework');
    const after = service.snapshotSync();
    const next = [...after.tasks.values()].find(task => task.reworkReviewTaskId === review.id);
    expect(next).toMatchObject({ assignee: 'p', mode: 'openspec', reviewAttempt: 4 });
    const latestWindow = [...after.runtime.qualityWindows.values()]
      .filter(window => window.scope.kind === 'rework')
      .sort((left, right) => right.startingSeq - left.startingSeq)[0]!;
    expect(after.runtime.reworkBindings.get(next!.id)?.windowId).toBe(latestWindow.id);
    expect(f.policy.ref.id).toBe('policy-a');
  });

  it('keeps a second exhausted rework window reachable on an empty resumed orchestration round', async () => {
    const {
      service, chainId, review, phaseTarget, emitBatch, completeFailedReview,
    } = await seedExhaustedTerminalPtReview();
    const configProvider = { getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }) } as never;
    const first = await handleReviewCompletion({
      kanban: service, configProvider,
    }, chainId, { phase: 'pt' } as unknown as ChainOrchestration,
    service.snapshotSync().tasks.get(review.id)!, service.snapshotSync());
    expect(first).toBe('gave-up');
    let state = service.snapshotSync();
    const firstInterruption = [...state.runtime.interruptions.values()].find(value => value.code === 'rework-limit')!;
    const firstContinue = await runtimeControlFor(service).continueFromBoard({
      requestId: 'grant-rework-window-1', target: phaseTarget, expectedInterruptionId: firstInterruption.id,
    }, quiescenceHostStub());
    expect(firstContinue).toMatchObject({ ok: true, delivery: 'dispatch' });

    const resumed = await handleReviewCompletion({
      kanban: service, configProvider,
    }, chainId, { phase: 'pt' } as unknown as ChainOrchestration,
    service.snapshotSync().tasks.get(review.id)!, service.snapshotSync());
    expect(resumed).toBe('rework');
    state = service.snapshotSync();
    let currentRework = [...state.tasks.values()].find(task => task.reworkReviewTaskId === review.id)!;
    let currentReview = [...state.tasks.values()].find(task =>
      task.assignee === 'pt' && task.mode === 'review-plan' && task.parents.includes(currentRework.id))!;

    for (let used = 1; used < 3; used++) {
      await emitBatch([
        { chainId, taskId: currentRework.id, kind: 'task/claimed', payload: {}, author: 'system', at: Date.now() },
        { chainId, taskId: currentRework.id, kind: 'task/completed',
          payload: { summary: `window rework ${used} delivery`, metadata: {}, completedAt: Date.now() },
          author: 'system', at: Date.now() },
      ]);
      await completeFailedReview(currentReview.id, `analysis-window-${used}`);
      const outcome = await handleReviewCompletion({
        kanban: service, configProvider,
      }, chainId, { phase: 'pt' } as unknown as ChainOrchestration,
      service.snapshotSync().tasks.get(currentReview.id)!, service.snapshotSync());
      expect(outcome).toBe('rework');
      state = service.snapshotSync();
      const nextRework = [...state.tasks.values()].find(task => task.reworkReviewTaskId === currentReview.id)!;
      currentReview = [...state.tasks.values()].find(task =>
        task.assignee === 'pt' && task.mode === 'review-plan' && task.parents.includes(nextRework.id))!;
      currentRework = nextRework;
    }

    await emitBatch([
      { chainId, taskId: currentRework.id, kind: 'task/claimed', payload: {}, author: 'system', at: Date.now() },
      { chainId, taskId: currentRework.id, kind: 'task/completed',
        payload: { summary: 'third window rework delivery', metadata: {}, completedAt: Date.now() },
        author: 'system', at: Date.now() },
    ]);
    await completeFailedReview(currentReview.id, 'analysis-window-exhausted');
    const exhausted = await handleReviewCompletion({
      kanban: service, configProvider,
    }, chainId, { phase: 'pt' } as unknown as ChainOrchestration,
    service.snapshotSync().tasks.get(currentReview.id)!, service.snapshotSync());
    expect(exhausted).toBe('gave-up');

    state = service.snapshotSync();
    const interruptions = [...state.runtime.interruptions.values()].filter(value => value.code === 'rework-limit');
    expect(interruptions).toHaveLength(2);
    expect(interruptions[1]).toMatchObject({ target: phaseTarget, identity: null, confidence: 'verified' });
    const current = state.runtime.currentByTarget.get(JSON.stringify(['orchestration', chainId, 'pt']))!;
    expect(current.interruptionId).toBe(interruptions[1]!.id);
    expect([...state.runtime.attempts.values()].filter(attempt =>
      attempt.identity.target.kind === 'orchestration' && attempt.identity.roundId === current.roundId)).toHaveLength(0);
    expect(buildRuntimeView(state, state.tasks.get(currentReview.id)!).actions)
      .toContainEqual(expect.objectContaining({
        kind: 'continue', target: phaseTarget, interruptionId: interruptions[1]!.id,
      }));

    const secondContinue = await runtimeControlFor(service).continueFromBoard({
      requestId: 'grant-rework-window-2', target: phaseTarget, expectedInterruptionId: interruptions[1]!.id,
    }, quiescenceHostStub());
    expect(secondContinue).toMatchObject({ ok: true, delivery: 'dispatch' });
    state = service.snapshotSync();
    expect([...state.runtime.qualityWindows.values()].filter(window => window.scope.kind === 'rework')).toHaveLength(3);
  });

  it('V terminal review exhaustion interrupts the orchestration attempt and a granted window resumes rework', async () => {
    const { service, chainId, review, phaseTarget, phaseIdentity } = await seedExhaustedTerminalPtReview({ vOrchestrator: true });
    const orchestrations = new Map<string, ChainOrchestration>([[
      chainId,
      { chainId, phase: 'pt', sessionId: null, waitingOn: 'task/completed', stallCount: 0 },
    ]]);
    const orchestrator = new VOrchestrator(
      {} as never, service, {} as never,
      { getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }) } as never,
      orchestrations, {} as never,
    );
    try {
      await orchestrator.wakeV(chainId);

      let state = service.snapshotSync();
      const interruption = [...state.runtime.interruptions.values()].find(value => value.code === 'rework-limit');
      expect(interruption).toMatchObject({
        target: phaseTarget, category: 'real-quality-failure', confidence: 'verified',
      });
      expect(state.runtime.currentByTarget.get(JSON.stringify(['orchestration', chainId, 'pt']))?.interruptionId)
        .toBe(interruption!.id);
      expect([...state.runtime.attempts.values()].find(value => value.identity.attemptId === phaseIdentity.attemptId))
        .toMatchObject({ status: 'settled', outcome: 'failure' });
      expect(state.tasks.get(review.id)?.status).toBe('done');
      expect(buildRuntimeView(state, state.tasks.get(review.id)!)).toMatchObject({
        lifecycle: 'done',
        stop: { code: 'rework-limit' },
        actions: [expect.objectContaining({ kind: 'continue', target: phaseTarget, interruptionId: interruption!.id })],
      });

      const continued = await runtimeControlFor(service).continueFromBoard({
        requestId: 'grant-v-rework-window', target: phaseTarget, expectedInterruptionId: interruption!.id,
      }, quiescenceHostStub());
      expect(continued).toMatchObject({ ok: true, delivery: 'dispatch' });
      state = service.snapshotSync();
      expect([...state.runtime.qualityWindows.values()].filter(window => window.scope.kind === 'rework')).toHaveLength(2);
      expect(state.runtime.currentByTarget.get(JSON.stringify(['orchestration', chainId, 'pt']))?.interruptionId).toBeNull();

      await orchestrator.wakeV(chainId);
      const after = service.snapshotSync();
      const nextRework = [...after.tasks.values()].find(task => task.reworkReviewTaskId === review.id);
      expect(nextRework).toMatchObject({ assignee: 'p', mode: 'openspec', reviewAttempt: 4 });
      const latestWindow = [...after.runtime.qualityWindows.values()]
        .filter(window => window.scope.kind === 'rework')
        .sort((left, right) => right.startingSeq - left.startingSeq)[0]!;
      expect(after.runtime.reworkBindings.get(nextRework!.id)?.windowId).toBe(latestWindow.id);
      expect([...after.runtime.interruptions.values()].filter(value => value.code === 'rework-limit')).toHaveLength(1);
    } finally {
      orchestrator.dispose();
    }
  });

  it('a waived rework gate lets V continue into the next phase on a fresh round', async () => {
    const { service, chainId, review, phaseTarget } = await seedExhaustedTerminalPtReview({ vOrchestrator: true });
    const orchestrations = new Map<string, ChainOrchestration>([[
      chainId,
      { chainId, phase: 'pt', sessionId: null, waitingOn: 'task/completed', stallCount: 0 },
    ]]);
    const orchestrator = new VOrchestrator(
      {} as never, service, {} as never,
      { getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }) } as never,
      orchestrations, {} as never,
    );
    try {
      await orchestrator.wakeV(chainId);
      const before = service.snapshotSync();
      const interruption = [...before.runtime.interruptions.values()].find(value => value.code === 'rework-limit');
      expect(interruption).toBeDefined();
      const roundBefore = before.runtime.currentByTarget.get(runtimeTargetKey(phaseTarget))!.roundId;

      await runtimeControlFor(service).waiveReviewWithGateRelease({
        reviewTaskId: review.id, targetTaskId: 'p-task', reason: 'human waiver closes the phase gate', actor: 'human',
      }, quiescenceHostStub());

      await orchestrator.wakeV(chainId);
      const after = service.snapshotSync();
      const current = after.runtime.currentByTarget.get(runtimeTargetKey(phaseTarget))!;
      // The phase gate is released onto a fresh round: no stale attempt pointer
      // and no interruption left behind for the orchestration target.
      expect(current.interruptionId).toBeNull();
      expect(current.attemptId).toBeNull();
      expect(current.roundId).not.toBe(roundBefore);
      // V continues into the next stage instead of stalling on the waived review.
      expect(orchestrations.get(chainId)?.phase).toBe('w2');
      expect(buildRuntimeView(after, after.tasks.get(review.id)!).actions.some(action => action.kind === 'continue'))
        .toBe(false);
    } finally {
      orchestrator.dispose();
    }
  });

  it('records a durable diagnostic for an incomplete existing rework cycle', async () => {
    const { service, chainId, dTask } = await adoptedReviewFixture();
    const review = await createDownstreamFixtureTask(service, {
      chainId, title: 'PT', assignee: 'pt', mode: 'review-plan', parents: [dTask.id],
    }, 'v');
    await service.claimTask(review.id, 'system');
    await service.recordReview(review.id, dTask.id, { verdict: 'fail', issues }, 'system');
    const cycle = await service.createReworkCycle({
      sourceTaskId: dTask.id, reviewTaskId: review.id, reason: 'review failed', issues,
      followup: { title: 'PT re-review', assignee: 'pt', mode: 'review-plan', body: 'recheck' },
    }, 'system');
    expect(cycle).not.toBeNull();
    const incomplete = await service.createReworkCycle({
      sourceTaskId: dTask.id, reviewTaskId: review.id, reason: 'review failed', issues,
      followup: { title: 'DT re-review', assignee: 'dt', mode: 'review-impl', body: 'wrong role' },
    }, 'system');
    expect(incomplete).toBeNull();
    const state = service.snapshotSync();
    const diagnostic = state.events.filter(event => event.taskId === cycle!.rework.id
      && event.kind === 'task/completion-rejected').at(-1);
    expect(diagnostic?.payload).toMatchObject({
      code: 'rework-cycle-incomplete', fields: ['followup'],
      nextAction: expect.stringContaining('human disposition'),
    });
  });

  it('binds a completion intent to the current attempt and replays it idempotently', async () => {
    const { service, chainId } = await adoptedReviewFixture();
    const artifacts = new MemoryExecutionArtifacts();
    service.setContractArtifactStore(artifacts);
    const task = await createDownstreamFixtureTask(service, {
      chainId, title: 'D intent', assignee: 'd', mode: 'execute', parents: [],
    }, 'v');
    const target = { kind: 'task' as const, chainId, taskId: task.id };
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const content = { summary: 'completion evidence', metadata: { changed_files: ['src/a.ts'] } };
    const contentRef = await service.archiveCompletionIntent(content);
    const intent = {
      requestId: 'intent-1', identity, actor: 'd', contentRef,
      digest: canonicalDigest(contentRef), contractRefs: ['plan:plan-a'],
    };
    await service.recordCompletionIntent(intent);
    await service.recordCompletionIntent(intent);
    const state = service.snapshotSync();
    expect(state.runtime.completionIntents.get('intent-1')).toMatchObject({
      requestId: 'intent-1', actor: 'd', digest: canonicalDigest(contentRef),
    });
    await expect(service.recordCompletionIntent({
      ...intent, contractRefs: ['plan:changed'],
    })).rejects.toThrow(/replay does not match/);
    void randomUUID;
  });

  it('registers and idempotently replays a finalization obligation for a persisted intent', async () => {
    const { service, chainId } = await adoptedReviewFixture();
    const artifacts = new MemoryExecutionArtifacts();
    service.setContractArtifactStore(artifacts);
    const task = await createDownstreamFixtureTask(service, { chainId, title: 'P final intent', assignee: 'p', mode: 'openspec' }, 'v');
    const target = { kind: 'task' as const, chainId, taskId: task.id };
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const contentRef = await service.archiveCompletionIntent({ pagePath: 'kb/final' });
    await service.recordCompletionIntent({
      requestId: 'final-intent', identity, actor: 'w', contentRef,
      digest: canonicalDigest(contentRef), contractRefs: ['plan:plan-a'],
    });
    const obligation = {
      completionRequestId: 'final-intent',
      operationKey: 'w-final:link',
      kind: 'link', target, evidenceRefs: ['kb:final'],
    };
    await service.recordFinalizationPending(obligation);
    await service.recordFinalizationPending(obligation);
    const state = service.snapshotSync();
    expect(state.runtime.finalization.get('w-final:link')).toMatchObject({
      completionRequestId: 'final-intent', kind: 'link', result: 'pending',
    });
    await expect(service.recordFinalizationPending({
      ...obligation, evidenceRefs: ['kb:changed'],
    })).rejects.toThrow(/replay does not match/);
  });

  it('closes out completion, attempt settlement and obligations in one batch', async () => {
    const { service, chainId } = await adoptedReviewFixture();
    const artifacts = new MemoryExecutionArtifacts();
    service.setContractArtifactStore(artifacts);
    const task = await createDownstreamFixtureTask(service, {
      chainId, title: 'D closeout', assignee: 'd', mode: 'execute', parents: [],
    }, 'v');
    const target = { kind: 'task' as const, chainId, taskId: task.id };
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const contentRef = await service.archiveCompletionIntent({ summary: 'delivery' });
    const input = {
      taskId: task.id, actor: 'd', requestId: 'closeout-1',
      contentRef, digest: canonicalDigest(contentRef), contractRefs: ['plan:plan-a'],
      obligations: [{ operationKey: 'closeout-1:link', kind: 'link', evidenceRefs: ['kb:final'] }],
    };

    const result = await service.closeOutRuntimeCompletion(input);

    expect(result).toEqual({ completed: true, settled: true });
    const state = service.snapshotSync();
    expect(state.runtime.completionIntents.get('closeout-1')).toMatchObject({ actor: 'd' });
    expect(state.runtime.finalization.get('closeout-1:link')).toMatchObject({
      kind: 'link', result: 'pending', completionRequestId: 'closeout-1',
    });
    const attempt = [...state.runtime.attempts.values()]
      .find(value => value.identity.attemptId === identity.attemptId);
    expect(attempt?.status).toBe('settled');
    expect(attempt?.outcome).toBe('success');
    const kinds = state.events.filter(event => event.taskId === task.id).map(event => event.kind);
    expect(kinds).toContain('runtime/completion-intent');
    expect(kinds).toContain('runtime/attempt-ended');
    expect(kinds).toContain('runtime/finalization-pending');
  });

  it('replays the same completion request without duplicating the intent or the obligation', async () => {
    const { service, chainId } = await adoptedReviewFixture();
    const artifacts = new MemoryExecutionArtifacts();
    service.setContractArtifactStore(artifacts);
    const task = await createDownstreamFixtureTask(service, {
      chainId, title: 'D closeout replay', assignee: 'd', mode: 'execute', parents: [],
    }, 'v');
    const target = { kind: 'task' as const, chainId, taskId: task.id };
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const contentRef = await service.archiveCompletionIntent({ summary: 'delivery' });
    const input = {
      taskId: task.id, actor: 'd', requestId: 'closeout-replay',
      contentRef, digest: canonicalDigest(contentRef), contractRefs: ['plan:plan-a'],
      obligations: [{ operationKey: 'closeout-replay:link', kind: 'link', evidenceRefs: [] }],
    };
    await service.closeOutRuntimeCompletion(input);
    const afterFirst = service.snapshotSync().events.length;

    const replay = await service.closeOutRuntimeCompletion(input);

    expect(replay).toEqual({ completed: true, settled: true });
    const state = service.snapshotSync();
    expect(state.events.length).toBe(afterFirst);
    expect(state.runtime.completionIntents.size).toBe(1);
    expect(state.runtime.finalization.size).toBe(1);
    const changedRef = await service.archiveCompletionIntent({ summary: 'different delivery' });
    await expect(service.closeOutRuntimeCompletion({
      ...input, contentRef: changedRef, digest: canonicalDigest(changedRef),
    })).rejects.toThrow(/replay does not match/);
  });

  it('settles a finalization obligation idempotently and refuses a changed result', async () => {
    const { service, chainId } = await adoptedReviewFixture();
    const artifacts = new MemoryExecutionArtifacts();
    service.setContractArtifactStore(artifacts);
    const task = await createDownstreamFixtureTask(service, {
      chainId, title: 'D settle', assignee: 'd', mode: 'execute', parents: [],
    }, 'v');
    const target = { kind: 'task' as const, chainId, taskId: task.id };
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const contentRef = await service.archiveCompletionIntent({ summary: 'delivery' });
    await service.closeOutRuntimeCompletion({
      taskId: task.id, actor: 'd', requestId: 'closeout-settle',
      contentRef, digest: canonicalDigest(contentRef), contractRefs: [],
      obligations: [{ operationKey: 'closeout-settle:link', kind: 'link', evidenceRefs: [] }],
    });
    expect(service.pendingFinalizations().map(entry => entry.operationKey))
      .toEqual(['closeout-settle:link']);

    await service.settleFinalization({
      operationKey: 'closeout-settle:link', result: 'success', evidenceRefs: ['kb:final'],
    });
    const afterFirst = service.snapshotSync().events.length;
    await service.settleFinalization({
      operationKey: 'closeout-settle:link', result: 'success', evidenceRefs: ['kb:final'],
    });

    expect(service.snapshotSync().events.length).toBe(afterFirst);
    expect(service.pendingFinalizations()).toHaveLength(0);
    await expect(service.settleFinalization({
      operationKey: 'closeout-settle:link', result: 'failed', evidenceRefs: [],
    })).rejects.toThrow(/already settled with a different result/);
  });

});
