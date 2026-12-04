import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { canonicalDigest, type ContractEvent } from '../../src/domain/execution-contract.js';
import type { KanbanEvent, Task } from '../../src/domain/types.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import { handleReviewCompletion } from '../../src/dispatcher/review-convergence.js';
import { createDownstreamFixtureTask } from '../helpers/v2-admission-fixture.js';
import type { ChainOrchestration } from '../../src/dispatcher/phase-model.js';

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
async function adoptedReviewFixture() {
  const f = contractFixture();
  const chainId = f.chainId;
  const store = new FileEventStore(f.tempDir);
  const at = Date.now();
  await store.append({
    chainId, taskId: null, kind: 'chain/created', author: 'system', at,
    payload: {
      id: chainId, title: 'rework window', status: 'executing', rootTaskId: 'd-task',
      specCardId: null, ownerSessionId: 'owner', workspaceDir: f.tempDir,
      checklistContractVersion: null, executionContractVersion: 2, capabilities: null, createdAt: at,
    },
  });
  await store.append({ chainId, taskId: null, kind: 'runtime/adopted', author: 'system', at,
    payload: { version: 1, policySnapshot: DEFAULT_RUNTIME_POLICY } });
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
  await store.append({ chainId, taskId: null, kind: 'chain/executing', author: 'system', at, payload: {} });
  const approval = f.index.approvals.get('approval-a')!;
  const appendContract = async (event: ContractEvent, taskId: string | null) => {
    const payload = Object.fromEntries(Object.entries(event).filter(([key]) => key !== 'type'));
    await store.append({ chainId: event.chainId, taskId, kind: event.type, payload, author: 'system', at: Date.now() });
  };
  await appendContract({ type: 'contract/policy-approved', chainId, policy: f.policy, approval }, null);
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

  it('interrupts the live V2 attempt when the review lineage exhausts its rework budget', async () => {
    const { service, chainId, dTask, f, store } = await adoptedReviewFixture();
    const artifacts = new MemoryExecutionArtifacts();
    service.setContractArtifactStore(artifacts);
    let source = dTask;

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
      if (attempt < 2) {
        await (service as unknown as { emitBatch(events: unknown[]): Promise<unknown> }).emitBatch([
          { chainId, taskId: cycle!.rework.id, kind: 'task/claimed', payload: {}, author: 'system', at: Date.now() },
          { chainId, taskId: cycle!.rework.id, kind: 'task/completed',
            payload: { summary: `rework ${attempt + 1} historical delivery`, metadata: {}, completedAt: Date.now() },
            author: 'system', at: Date.now() },
        ]);
        source = cycle!.rework;
        continue;
      }

      const liveReview = cycle!.review;
      await service.recordReview(liveReview.id, dTask.id, { verdict: 'fail', issues }, 'system');
      const livePersisted = {
        target: { kind: 'plan' as const, taskId: 'p-task', policyRef: f.policy.ref, planRef: f.plan.ref },
        verdict: 'fail' as const,
        evidenceRefs: ['analysis-live'],
        gaps: [],
        issues,
      };
      const liveResult = await artifacts.putJson(livePersisted);
      await service.appendContractEvent({
        type: 'contract/review-recorded', chainId,
        review: { reviewTaskId: liveReview.id, target: livePersisted.target, result: liveResult, reasonKind: 'plan-failure' },
      }, liveReview.id);

      const runtimeTarget = { kind: 'task' as const, chainId, taskId: liveReview.id };
      const runtimeRound = await service.openRuntimeRound(runtimeTarget);
      const runtimeIdentity = await service.reserveRuntimeAttempt(runtimeTarget, runtimeRound.id);
      await service.activateRuntimeAttempt(runtimeIdentity, 1, 1, 0, new AbortController().signal, {
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      });
      const orch = { phase: 'pt' } as unknown as ChainOrchestration;
      const outcome = await handleReviewCompletion({
        kanban: service,
        configProvider: { getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }) } as never,
      }, chainId, orch, service.snapshotSync().tasks.get(liveReview.id)!, service.snapshotSync());

      expect(outcome).toBe('gave-up');
      const state = service.snapshotSync();
      expect([...state.runtime.interruptions.values()]).toMatchObject([{
        code: 'rework-limit', category: 'real-quality-failure', confidence: 'verified',
      }]);
      expect(state.events.some((event: KanbanEvent) => event.kind === 'review/gave-up')).toBe(false);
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
