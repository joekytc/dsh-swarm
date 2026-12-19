import { describe, expect, it } from 'vitest';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { VOrchestrator } from '../../src/dispatcher/v-orchestrator.js';
import { resolveReviewDeliveryContext } from '../../src/dispatcher/contract-view.js';
import { MemoryReviewArtifacts } from '../helpers/contract-review-completion-fixture.js';
import type { Task } from '../../src/domain/types.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';

/** An adopted V2 chain with approved specification and contract-backed P facts. */
async function adoptedChainFixture(adopted = true, completeMatrix = adopted, includeW2 = true, ptDecisionNeeded = false) {
  const f = contractFixture();
  const chainId = f.chainId;
  const store = new FileEventStore(f.tempDir);
  const at = Date.now();
  await store.append({
    chainId, taskId: null, kind: 'chain/created', author: 'system', at,
    payload: {
      id: chainId, title: 'phase card', status: 'planning', rootTaskId: includeW2 ? 'w2-task' : null,
      specCardId: null, ownerSessionId: 'owner', workspaceDir: f.tempDir,
      checklistContractVersion: null, executionContractVersion: 2, capabilities: null, createdAt: at,
    },
  });
  if (adopted) {
    await store.append({ chainId, taskId: null, kind: 'runtime/adopted', author: 'system', at,
      payload: { version: 1, policySnapshot: DEFAULT_RUNTIME_POLICY } });
  }
  const service = new KanbanService(store);
  let p: Task | null = null;
  if (completeMatrix) {
    const spec = await service.createSpecCard(chainId, {
      problem: 'approved problem', solution: 'approved solution', user_stories: [],
      impl_decisions: [], testing: 'verified plan', out_of_scope: 'none',
    }, 'human');
    await service.approveSpecCard(spec.id, 'human');
    p = {
      id: 'p-task', chainId, title: 'P', body: '', assignee: 'p', status: 'todo', mode: 'openspec',
      priority: 1, parents: [], children: [], createdBy: 'v', attempts: 1, heartbeats: [],
      sessionId: 'kbn-p-task', reworkOfTaskId: null, resumeSessionId: null,
      reviewAttempt: 0, reviewStatus: 'not-required', capabilities: null,
    };
    await store.append({ chainId, taskId: p.id, kind: 'task/created', author: 'v', at,
      payload: { ...p } });
    await store.append({ chainId, taskId: p.id, kind: 'task/claimed', author: 'system', at, payload: {} });
    await store.append({ chainId, taskId: p.id, kind: 'task/completed', author: 'p', at,
      payload: { summary: 'P plan', metadata: { pt_decision: { needed: ptDecisionNeeded } }, completedAt: at } });
    const approval = f.index.approvals.get('approval-a')!;
    await store.append({ chainId, taskId: null, kind: 'contract/policy-approved', author: 'system', at,
      payload: { chainId, policy: f.policy, approval } });
    await store.append({ chainId, taskId: p.id, kind: 'contract/plan-proposed', author: 'system', at,
      payload: { chainId, plan: f.plan, producerTaskId: p.id } });
    if (!ptDecisionNeeded) {
      await store.append({ chainId, taskId: null, kind: 'contract/plan-adopted', author: 'system', at,
        payload: { chainId, planRef: f.plan.ref, expectedPolicyRef: f.policy.ref,
          expectedPlanRef: null, basisRefs: ['pt-not-needed'],
          budgetSnapshot: { 'obligation-a': 5 },
          obligationBindings: [{ itemId: f.item.id, obligationIds: f.item.obligationIds, basisRefs: ['approved'] }] } });
    }
  } else {
    await store.append({ chainId, taskId: null, kind: 'chain/executing', author: 'system', at, payload: {} });
  }
  const w2: Task = {
    id: 'w2-task', chainId, title: 'W2', body: '', assignee: 'w', status: 'todo', mode: 'kb',
    priority: 1, parents: completeMatrix && p ? [p.id] : [], children: [], createdBy: 'v', attempts: 0, heartbeats: [],
    sessionId: 'kbn-w2-task', reworkOfTaskId: null, resumeSessionId: null,
    reviewAttempt: 0, reviewStatus: 'not-required', capabilities: null,
  };
  if (includeW2 && !ptDecisionNeeded) {
    await store.append({ chainId, taskId: w2.id, kind: 'task/created', author: 'v', at, payload: { ...w2 } });
    await store.append({ chainId, taskId: w2.id, kind: 'task/claimed', author: 'system', at, payload: {} });
    await store.append({ chainId, taskId: w2.id, kind: 'task/completed', author: 'v', at,
      payload: { summary: 'kb', metadata: { page_path: 'docs/plan.md' }, completedAt: at } });
  }
  await service.snapshot();
  return { service, store, chainId, contract: f, pTask: p };
}

async function liveOrchestrationAttempt(service: KanbanService, chainId: string, phase: 'p' | 'd' | 'w2' | 'pt' | 'dt' | 'w3') {
  const target = { kind: 'orchestration' as const, chainId, phase };
  const round = await service.openRuntimeRound(target);
  const identity = await service.reserveRuntimeAttempt(target, round.id);
  await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
    roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
  });
  return identity;
}

/** A completed P card, so the w2 phase has its canonical parent. */
describe('V2 phase card admission and atomic creation', () => {
  it.each([
    { assignee: 'p' as const, mode: 'openspec' as const },
    { assignee: 'pt' as const, mode: 'review-plan' as const },
    { assignee: 'w' as const, mode: 'kb' as const },
    { assignee: 'd' as const, mode: 'execute' as const },
    { assignee: 'dt' as const, mode: 'review-impl' as const },
  ])('refuses direct V2 $assignee/$mode creation through createTask even for a human actor', async ({ assignee, mode }) => {
    const { service, chainId } = await adoptedChainFixture();
    await expect(service.createTask({
      chainId, title: 'phase bypass', assignee, mode,
    }, 'human')).rejects.toThrow(/server-issued admission/);
  });

  it('refuses direct V2 rework creation that bypasses the paired-cycle service', async () => {
    const { service } = await adoptedChainFixture();
    const priorCount = service.snapshotSync().tasks.size;
    await expect(service.createReworkTask({
      sourceTaskId: 'w2-task', reviewTaskId: 'review-bypass', reason: 'bypass',
    }, 'system')).rejects.toThrow(/createReworkCycle/);
    expect(service.snapshotSync().tasks.size).toBe(priorCount);
  });

  it('does not activate an orchestration attempt without a host execution identity', async () => {
    const { service, chainId } = await adoptedChainFixture();
    const orchestrator = new VOrchestrator(
      {} as never, service, {} as never, {} as never, new Map(), {} as never,
    );
    await (orchestrator as unknown as {
      openOrchestrationRound(chainId: string, phase: 'd'): Promise<void>;
    }).openOrchestrationRound(chainId, 'd');

    const state = await service.snapshot();
    expect([...state.runtime.attempts.values()].some(attempt => attempt.status === 'active')).toBe(false);
    await expect(service.issuePhaseCardAdmission({
      chainId, phase: 'd', phaseRevision: 1,
      createRequestId: 'no-host-create', callId: 'no-host-call',
    })).rejects.toThrow(/active orchestration attempt|live orchestration round/);
  });

  it('creates W2 without applying the W3 final-D gate', async () => {
    const { service, chainId, pTask } = await adoptedChainFixture(true, true, false);
    const p = pTask!;
    await liveOrchestrationAttempt(service, chainId, 'w2');
    const request = { chainId, phase: 'w2' as const, phaseRevision: 1,
      createRequestId: 'create-w2', callId: 'call-w2' };
    const admission = await service.issuePhaseCardAdmission(request);
    const task = await service.createPhaseTask({
      admission, chainId, title: 'W2', createRequestId: request.createRequestId, callId: request.callId,
    }, 'v');
    expect(task).toMatchObject({ assignee: 'w', mode: 'kb', parents: [p.id] });
  });

  it('rechecks the reviewed P at W2 creation and refuses another admission after P rework', async () => {
    const { store, chainId, contract, pTask } = await adoptedChainFixture(true, true, false, true);
    try {
      const service = new KanbanService(store, undefined, undefined,
        (task, state) => resolveReviewDeliveryContext(state, task, 'pt'));
      service.setContractArtifactStore(new MemoryReviewArtifacts());
      await liveOrchestrationAttempt(service, chainId, 'pt');
      const request = { chainId, phase: 'pt' as const, phaseRevision: 1, createRequestId: 'pt-create', callId: 'pt-call' };
      const review = await service.createPhaseTask({ ...request, title: 'Review plan',
        admission: await service.issuePhaseCardAdmission(request) }, 'v');
      await service.claimTask(review.id, 'system');
      await service.completeTask(review.id, { summary: 'Plan accepted', completedAt: Date.now(), metadata: {
        reviewPage: 'reviews/plan.md', review_evidence: {
          target: { kind: 'plan', taskId: pTask!.id, policyRef: contract.policy.ref, planRef: contract.plan.ref },
          verdict: 'pass', evidenceRefs: ['analysis-a'], gaps: [], issues: [],
        },
      } }, 'pt', { boundTaskId: review.id });
      await liveOrchestrationAttempt(service, chainId, 'w2');
      const publish = { chainId, phase: 'w2' as const, phaseRevision: 1, createRequestId: 'w2-create', callId: 'w2-call' };
      const admission = await service.issuePhaseCardAdmission(publish);
      expect(admission.canonicalParentIds).toEqual([pTask!.id]);
      const taskId = 'new-plan';
      const at = Date.now();
      await store.append({ chainId, taskId, at, kind: 'task/created', author: 'system', payload: {
        ...pTask, id: taskId, sessionId: `kbn-${taskId}`, parents: [pTask!.id], reworkOfTaskId: pTask!.id,
      } });
      await store.append({ chainId, taskId, at, kind: 'task/claimed', author: 'system', payload: {} });
      await store.append({ chainId, taskId, at, kind: 'task/completed', author: 'p', payload: {
        summary: 'Updated plan', completedAt: at, metadata: { pt_decision: { needed: true } },
      } });
      await expect(service.createPhaseTask({ ...publish, admission, title: 'Publish plan' }, 'v'))
        .rejects.toThrow(/no longer matches the current phase facts/);
      await expect(service.issuePhaseCardAdmission(publish)).rejects.toThrow(/no expected card for phase w2/);
      const state = await service.snapshot();
      expect(state.runtime.phaseCards.has(publish.createRequestId)).toBe(false);
      expect([...state.tasks.values()].filter(task => task.assignee === 'w')).toHaveLength(0);
    } finally { await contract.dispose(); }
  });

  it('registers the linkage obligation when a real W2 card completes', async () => {
    const { service, chainId, contract } = await adoptedChainFixture(true, true, false);
    service.setContractArtifactStore(new MemoryExecutionArtifacts());
    await liveOrchestrationAttempt(service, chainId, 'w2');
    const request = { chainId, phase: 'w2' as const, phaseRevision: 1,
      createRequestId: 'create-w2-obligation', callId: 'call-w2-obligation' };
    const admission = await service.issuePhaseCardAdmission(request);
    const w2 = await service.createPhaseTask({
      admission, chainId, title: 'W2 obligation', createRequestId: request.createRequestId, callId: request.callId,
    }, 'v');
    const target = { kind: 'task' as const, chainId, taskId: w2.id };
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const pagePath = 'projects/repo/chain/w2.md';
    const sourceRefs = [contract.plan.ref] as const;
    const contentDigest = canonicalDigest({ pagePath, sourceRefs });
    const checkpoint = { requestId: 'pub-w2-obligation', taskId: w2.id, phase: 'w2' as const, sourceRefs, pagePath, contentDigest };
    await service.appendContractEvent({ type: 'contract/publication-checkpoint', chainId, publication: { ...checkpoint, step: 'requested', result: null } }, w2.id);
    await service.appendContractEvent({ type: 'contract/publication-checkpoint', chainId, publication: { ...checkpoint, step: 'written', result: { path: 'x', sha256: contentDigest, mediaType: 'application/json', complete: true } } }, w2.id);
    await service.appendContractEvent({ type: 'contract/publication-checkpoint', chainId, publication: { ...checkpoint, step: 'verified', result: { path: 'x', sha256: contentDigest, mediaType: 'application/json', complete: true } } }, w2.id);
    await service.appendContractEvent({ type: 'contract/publication-recorded', chainId, publication: {
      taskId: w2.id, phase: 'w2', sourceRefs, pagePath, contentDigest,
      result: { path: 'x', sha256: contentDigest, mediaType: 'application/json', complete: true },
    } }, w2.id);
    await service.completeTask(w2.id, {
      summary: 'kb synchronized', completedAt: Date.now(),
      metadata: {
        page_path: pagePath, kb_url: 'http://x/#/page/' + pagePath,
        publication: { sourceRefs, contentDigest, resultRef: { path: 'x', sha256: contentDigest, mediaType: 'application/json', complete: true } },
      },
    }, 'w', { boundTaskId: w2.id });
    expect(service.pendingFinalizations().map(entry => entry.operationKey)).toContain(`linkage:${w2.id}`);
  });

  it('registers the chain closeout obligation in the same batch as the W2 completion', async () => {
    const { service, store, chainId, contract } = await adoptedChainFixture(true, true, false);
    service.setContractArtifactStore(new MemoryExecutionArtifacts());
    await liveOrchestrationAttempt(service, chainId, 'w2');
    // The chain already carries its delivery, so the W card that finishes it
    // owns the closeout.
    const at = Date.now();
    const delivery: Task = {
      id: 'd-task', chainId, title: 'D', body: '', assignee: 'd', status: 'todo', mode: 'execute',
      priority: 1, parents: [], children: [], createdBy: 'v', attempts: 1, heartbeats: [],
      sessionId: 'kbn-d-task', reworkOfTaskId: null, resumeSessionId: null,
      reviewAttempt: 0, reviewStatus: 'not-required', capabilities: null,
    };
    await store.append({ chainId, taskId: delivery.id, kind: 'task/created', author: 'v', at, payload: { ...delivery } });
    await store.append({ chainId, taskId: delivery.id, kind: 'task/claimed', author: 'system', at, payload: {} });
    await store.append({ chainId, taskId: delivery.id, kind: 'task/completed', author: 'd', at,
      payload: { summary: 'implementation', metadata: {}, completedAt: at } });
    const request = { chainId, phase: 'w2' as const, phaseRevision: 1,
      createRequestId: 'create-w2-closeout', callId: 'call-w2-closeout' };
    const admission = await service.issuePhaseCardAdmission(request);
    const w2 = await service.createPhaseTask({
      admission, chainId, title: 'W2 closeout obligation', createRequestId: request.createRequestId, callId: request.callId,
    }, 'v');
    const target = { kind: 'task' as const, chainId, taskId: w2.id };
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const pagePath = 'projects/repo/chain/w2-closeout.md';
    const sourceRefs = [contract.plan.ref] as const;
    const contentDigest = canonicalDigest({ pagePath, sourceRefs });
    const checkpoint = { requestId: 'pub-w2-closeout', taskId: w2.id, phase: 'w2' as const, sourceRefs, pagePath, contentDigest };
    await service.appendContractEvent({ type: 'contract/publication-checkpoint', chainId, publication: { ...checkpoint, step: 'requested', result: null } }, w2.id);
    await service.appendContractEvent({ type: 'contract/publication-checkpoint', chainId, publication: { ...checkpoint, step: 'written', result: { path: 'x', sha256: contentDigest, mediaType: 'application/json', complete: true } } }, w2.id);
    await service.appendContractEvent({ type: 'contract/publication-checkpoint', chainId, publication: { ...checkpoint, step: 'verified', result: { path: 'x', sha256: contentDigest, mediaType: 'application/json', complete: true } } }, w2.id);
    await service.appendContractEvent({ type: 'contract/publication-recorded', chainId, publication: {
      taskId: w2.id, phase: 'w2', sourceRefs, pagePath, contentDigest,
      result: { path: 'x', sha256: contentDigest, mediaType: 'application/json', complete: true },
    } }, w2.id);
    await service.completeTask(w2.id, {
      summary: 'kb synchronized', completedAt: Date.now(),
      metadata: {
        page_path: pagePath, kb_url: 'http://x/#/page/' + pagePath,
        publication: { sourceRefs, contentDigest, resultRef: { path: 'x', sha256: contentDigest, mediaType: 'application/json', complete: true } },
      },
    }, 'w', { boundTaskId: w2.id });
    const state = service.snapshotSync();
    expect(state.runtime.finalization.get(`closeout:${w2.id}`)).toMatchObject({
      kind: 'closeout', result: 'pending',
    });
    // The obligation is written in the same persisted batch as the completion
    // fact, so a process exit can only leave it pending, never lose it.
    const completed = state.events.find(event => event.kind === 'task/completed' && event.taskId === w2.id);
    const linkage = state.events.find(event => event.kind === 'runtime/finalization-pending'
      && event.payload['operationKey'] === `linkage:${w2.id}`);
    const closeout = state.events.find(event => event.kind === 'runtime/finalization-pending'
      && event.payload['operationKey'] === `closeout:${w2.id}`);
    expect(completed?.seq).toBeTypeOf('number');
    expect(linkage?.seq).toBe((completed?.seq ?? 0) + 1);
    expect(closeout?.seq).toBe((completed?.seq ?? 0) + 2);
    const restarted = new KanbanService(new FileEventStore(contract.tempDir));
    expect(restarted.pendingFinalizations().map(entry => entry.operationKey)).toContain(`closeout:${w2.id}`);
  });

  it('registers the linkage obligation for a W2 completion that had no live attempt', async () => {
    const { service, chainId, contract } = await adoptedChainFixture(true, true, false);
    service.setContractArtifactStore(new MemoryExecutionArtifacts());
    await liveOrchestrationAttempt(service, chainId, 'w2');
    const request = { chainId, phase: 'w2' as const, phaseRevision: 1,
      createRequestId: 'create-w2-no-attempt', callId: 'call-w2-no-attempt' };
    const admission = await service.issuePhaseCardAdmission(request);
    const w2 = await service.createPhaseTask({
      admission, chainId, title: 'W2 without attempt', createRequestId: request.createRequestId, callId: request.callId,
    }, 'v');
    const target = { kind: 'task' as const, chainId, taskId: w2.id };
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const pagePath = 'projects/repo/chain/w2-no-attempt.md';
    const sourceRefs = [contract.plan.ref] as const;
    const contentDigest = canonicalDigest({ pagePath, sourceRefs });
    const checkpoint = { requestId: 'pub-w2-no-attempt', taskId: w2.id, phase: 'w2' as const, sourceRefs, pagePath, contentDigest };
    await service.appendContractEvent({ type: 'contract/publication-checkpoint', chainId, publication: { ...checkpoint, step: 'requested', result: null } }, w2.id);
    await service.appendContractEvent({ type: 'contract/publication-checkpoint', chainId, publication: { ...checkpoint, step: 'written', result: { path: 'x', sha256: contentDigest, mediaType: 'application/json', complete: true } } }, w2.id);
    await service.appendContractEvent({ type: 'contract/publication-checkpoint', chainId, publication: { ...checkpoint, step: 'verified', result: { path: 'x', sha256: contentDigest, mediaType: 'application/json', complete: true } } }, w2.id);
    await service.appendContractEvent({ type: 'contract/publication-recorded', chainId, publication: {
      taskId: w2.id, phase: 'w2', sourceRefs, pagePath, contentDigest,
      result: { path: 'x', sha256: contentDigest, mediaType: 'application/json', complete: true },
    } }, w2.id);
    // The attempt ends before the delivery is submitted: the completion fact
    // has no live attempt to attach to, but the card still owes its linkage.
    await service.settleRuntimeAttempt(identity, 'success', []);
    await service.completeTask(w2.id, {
      summary: 'kb synchronized', completedAt: Date.now(),
      metadata: {
        page_path: pagePath, kb_url: 'http://x/#/page/' + pagePath,
        publication: { sourceRefs, contentDigest, resultRef: { path: 'x', sha256: contentDigest, mediaType: 'application/json', complete: true } },
      },
    }, 'w', { boundTaskId: w2.id });
    const state = service.snapshotSync();
    expect(state.tasks.get(w2.id)?.status).toBe('done');
    expect(state.runtime.finalization.get(`linkage:${w2.id}`)).toMatchObject({
      kind: 'linkage', result: 'pending',
    });
    expect(service.pendingFinalizations().map(entry => entry.operationKey)).toContain(`linkage:${w2.id}`);
    const restarted = new KanbanService(new FileEventStore(contract.tempDir));
    expect(restarted.pendingFinalizations().map(entry => entry.operationKey)).toContain(`linkage:${w2.id}`);
  });

  it('returns the W completion receipt without waiting for a slow linkage hook', async () => {
    const { service, chainId, contract } = await adoptedChainFixture(true, true, false);
    service.setContractArtifactStore(new MemoryExecutionArtifacts());
    await liveOrchestrationAttempt(service, chainId, 'w2');
    const request = { chainId, phase: 'w2' as const, phaseRevision: 1,
      createRequestId: 'create-w2-slow-hook', callId: 'call-w2-slow-hook' };
    const admission = await service.issuePhaseCardAdmission(request);
    const w2 = await service.createPhaseTask({
      admission, chainId, title: 'W2 slow hook', createRequestId: request.createRequestId, callId: request.callId,
    }, 'v');
    const target = { kind: 'task' as const, chainId, taskId: w2.id };
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let hookCompleted = false;
    service.setOnTaskCompleted(async () => {
      await held;
      hookCompleted = true;
    });
    const pagePath = 'projects/repo/chain/w2-slow.md';
    const sourceRefs = [contract.plan.ref] as const;
    const contentDigest = canonicalDigest({ pagePath, sourceRefs });
    const checkpoint = { requestId: 'pub-w2-slow', taskId: w2.id, phase: 'w2' as const, sourceRefs, pagePath, contentDigest };
    const artifact = { path: 'x', sha256: contentDigest, mediaType: 'application/json', complete: true };
    await service.appendContractEvent({ type: 'contract/publication-checkpoint', chainId, publication: { ...checkpoint, step: 'requested', result: null } }, w2.id);
    await service.appendContractEvent({ type: 'contract/publication-checkpoint', chainId, publication: { ...checkpoint, step: 'written', result: artifact } }, w2.id);
    await service.appendContractEvent({ type: 'contract/publication-checkpoint', chainId, publication: { ...checkpoint, step: 'verified', result: artifact } }, w2.id);
    await service.appendContractEvent({ type: 'contract/publication-recorded', chainId, publication: {
      taskId: w2.id, phase: 'w2', sourceRefs, pagePath, contentDigest, result: artifact,
    } }, w2.id);
    const done = await service.completeTask(w2.id, {
      summary: 'kb synchronized', completedAt: Date.now(),
      metadata: { page_path: pagePath, kb_url: 'http://x/#/page/' + pagePath,
        publication: { sourceRefs, contentDigest, resultRef: artifact } },
    }, 'w', { boundTaskId: w2.id });
    expect(done.status).toBe('done');
    expect(hookCompleted).toBe(false);
    expect(service.pendingFinalizations().map(entry => entry.operationKey)).toContain(`linkage:${w2.id}`);
    release();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(hookCompleted).toBe(true);
  });

  it('keeps a failed linkage obligation recoverable until a later attempt succeeds', async () => {
    const { service, chainId, contract } = await adoptedChainFixture(true, true, false);
    service.setContractArtifactStore(new MemoryExecutionArtifacts());
    await liveOrchestrationAttempt(service, chainId, 'w2');
    const request = { chainId, phase: 'w2' as const, phaseRevision: 1,
      createRequestId: 'create-w2-recoverable-linkage', callId: 'call-w2-recoverable-linkage' };
    const admission = await service.issuePhaseCardAdmission(request);
    const w2 = await service.createPhaseTask({
      admission, chainId, title: 'W2 recoverable linkage', createRequestId: request.createRequestId, callId: request.callId,
    }, 'v');
    const target = { kind: 'task' as const, chainId, taskId: w2.id };
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const pagePath = 'projects/repo/chain/w2-recoverable.md';
    const sourceRefs = [contract.plan.ref] as const;
    const contentDigest = canonicalDigest({ pagePath, sourceRefs });
    const checkpoint = { requestId: 'pub-w2-recoverable', taskId: w2.id, phase: 'w2' as const, sourceRefs, pagePath, contentDigest };
    const artifact = { path: 'x', sha256: contentDigest, mediaType: 'application/json', complete: true };
    await service.appendContractEvent({ type: 'contract/publication-checkpoint', chainId, publication: { ...checkpoint, step: 'requested', result: null } }, w2.id);
    await service.appendContractEvent({ type: 'contract/publication-checkpoint', chainId, publication: { ...checkpoint, step: 'written', result: artifact } }, w2.id);
    await service.appendContractEvent({ type: 'contract/publication-checkpoint', chainId, publication: { ...checkpoint, step: 'verified', result: artifact } }, w2.id);
    await service.appendContractEvent({ type: 'contract/publication-recorded', chainId, publication: {
      taskId: w2.id, phase: 'w2', sourceRefs, pagePath, contentDigest, result: artifact,
    } }, w2.id);
    await service.completeTask(w2.id, {
      summary: 'kb synchronized', completedAt: Date.now(),
      metadata: { page_path: pagePath, kb_url: 'http://x/#/page/' + pagePath,
        publication: { sourceRefs, contentDigest, resultRef: artifact } },
    }, 'w', { boundTaskId: w2.id });
    const completed = service.snapshotSync().events.filter(event =>
      event.taskId === w2.id && event.kind === 'task/completed').length;
    const first = await service.settlePendingFinalizations(async () => ({
      result: 'failed' as const, evidenceRefs: [`task:${w2.id}`, 'kb-linkage:failed'],
    }));
    expect(first).toEqual({ settled: 0, failed: 1, unknown: 0 });
    expect(service.pendingFinalizations().map(entry => entry.operationKey)).toContain(`linkage:${w2.id}`);
    const second = await service.settlePendingFinalizations(async () => ({
      result: 'success' as const, evidenceRefs: [`task:${w2.id}`, 'kb-linkage:existing=2'],
    }));
    expect(second).toEqual({ settled: 1, failed: 0, unknown: 0 });
    expect(service.pendingFinalizations()).toHaveLength(0);
    expect(service.snapshotSync().events.filter(event =>
      event.taskId === w2.id && event.kind === 'task/completed')).toHaveLength(completed);
  });

  it('keeps a pending linkage obligation recoverable after a process restart and settles it once', async () => {
    const { service, chainId, contract, store } = await adoptedChainFixture(true, true, false);
    service.setContractArtifactStore(new MemoryExecutionArtifacts());
    await liveOrchestrationAttempt(service, chainId, 'w2');
    const request = { chainId, phase: 'w2' as const, phaseRevision: 1,
      createRequestId: 'create-w2-restart-linkage', callId: 'call-w2-restart-linkage' };
    const admission = await service.issuePhaseCardAdmission(request);
    const w2 = await service.createPhaseTask({
      admission, chainId, title: 'W2 restart linkage', createRequestId: request.createRequestId, callId: request.callId,
    }, 'v');
    const target = { kind: 'task' as const, chainId, taskId: w2.id };
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const pagePath = 'projects/repo/chain/w2-restart.md';
    const sourceRefs = [contract.plan.ref] as const;
    const contentDigest = canonicalDigest({ pagePath, sourceRefs });
    const checkpoint = { requestId: 'pub-w2-restart', taskId: w2.id, phase: 'w2' as const, sourceRefs, pagePath, contentDigest };
    const artifact = { path: 'x', sha256: contentDigest, mediaType: 'application/json', complete: true };
    await service.appendContractEvent({ type: 'contract/publication-checkpoint', chainId, publication: { ...checkpoint, step: 'requested', result: null } }, w2.id);
    await service.appendContractEvent({ type: 'contract/publication-checkpoint', chainId, publication: { ...checkpoint, step: 'written', result: artifact } }, w2.id);
    await service.appendContractEvent({ type: 'contract/publication-checkpoint', chainId, publication: { ...checkpoint, step: 'verified', result: artifact } }, w2.id);
    await service.appendContractEvent({ type: 'contract/publication-recorded', chainId, publication: {
      taskId: w2.id, phase: 'w2', sourceRefs, pagePath, contentDigest, result: artifact,
    } }, w2.id);
    await service.completeTask(w2.id, {
      summary: 'kb synchronized', completedAt: Date.now(),
      metadata: { page_path: pagePath, kb_url: 'http://x/#/page/' + pagePath,
        publication: { sourceRefs, contentDigest, resultRef: artifact } },
    }, 'w', { boundTaskId: w2.id });
    const completed = service.snapshotSync().events.filter(event =>
      event.taskId === w2.id && event.kind === 'task/completed').length;
    // Simulate a process exit after completion: a fresh service reads the same
    // store and settles the pending obligation without re-running completion.
    const restarted = new KanbanService(store, () => '', undefined, undefined, () => 'acceptance');
    restarted.setContractArtifactStore(new MemoryExecutionArtifacts());
    expect(restarted.pendingFinalizations().map(entry => entry.operationKey)).toContain(`linkage:${w2.id}`);
    const settled = await restarted.settlePendingFinalizations(async () => ({
      result: 'success' as const, evidenceRefs: [`task:${w2.id}`, 'kb-linkage:existing=1'],
    }));
    expect(settled).toEqual({ settled: 1, failed: 0, unknown: 0 });
    expect(restarted.pendingFinalizations()).toHaveLength(0);
    expect(restarted.snapshotSync().events.filter(event =>
      event.taskId === w2.id && event.kind === 'task/completed')).toHaveLength(completed);
  });

  it('issues PT only when P persisted a needed decision and an approved proposal exists', async () => {
    const { service, chainId, pTask } = await adoptedChainFixture(true, true, false, true);
    await liveOrchestrationAttempt(service, chainId, 'pt');
    const request = { chainId, phase: 'pt' as const, phaseRevision: 1,
      createRequestId: 'create-pt-required', callId: 'call-pt-required' };
    const admission = await service.issuePhaseCardAdmission(request);
    const review = await service.createPhaseTask({
      admission, chainId, title: 'PT plan review', createRequestId: request.createRequestId, callId: request.callId,
    }, 'v');
    expect(review).toMatchObject({ assignee: 'pt', mode: 'review-plan', parents: [pTask!.id] });
  });

  it('refuses D admission when only W2 exists without an approved spec or active contract', async () => {
    const { service, chainId } = await adoptedChainFixture(true, false);
    await liveOrchestrationAttempt(service, chainId, 'd');
    const before = service.snapshotSync();
    expect(before.chains.get(chainId)?.specCardId).toBeNull();
    expect(before.contracts?.active.has(chainId) ?? false).toBe(false);
    expect([...before.tasks.values()].filter(task => task.chainId === chainId))
      .toMatchObject([{ id: 'w2-task', assignee: 'w', status: 'done' }]);
    const taskIds = [...before.tasks.keys()];
    const receiptIds = [...before.runtime.phaseCards.keys()];
    const creationEventSeqs = before.events
      .filter(event => event.chainId === chainId
        && (event.kind === 'task/created' || event.kind === 'runtime/phase-card-created'))
      .map(event => event.seq);

    const [result] = await Promise.allSettled([service.issuePhaseCardAdmission({
      chainId, phase: 'd', phaseRevision: 1,
      createRequestId: 'create-d-missing-contract', callId: 'call-d-missing-contract',
    })]);

    const after = service.snapshotSync();
    expect([...after.tasks.keys()]).toEqual(taskIds);
    expect([...after.runtime.phaseCards.keys()]).toEqual(receiptIds);
    expect(after.events
      .filter(event => event.chainId === chainId
        && (event.kind === 'task/created' || event.kind === 'runtime/phase-card-created'))
      .map(event => event.seq)).toEqual(creationEventSeqs);
    expect(result.status).toBe('rejected');
  });

  it.each([
    { phase: 'pt' as const, needed: false, includeW2: true, expected: /expected card/ },
    { phase: 'w2' as const, needed: true, includeW2: true, expected: /expected card/ },
    { phase: 'd' as const, needed: false, includeW2: false, expected: /expected card/ },
    { phase: 'dt' as const, needed: false, includeW2: true, expected: /expected card/ },
    { phase: 'w3' as const, needed: false, includeW2: true, expected: /expected card/ },
  ])('refuses $phase admission when persisted upstream facts are incomplete', async ({ phase, needed, includeW2, expected }) => {
    const { service, chainId } = await adoptedChainFixture(true, true, includeW2, needed);
    await liveOrchestrationAttempt(service, chainId, phase);
    const before = service.snapshotSync();
    const eventCount = before.events.length;
    const taskIds = [...before.tasks.keys()];
    const receiptIds = [...before.runtime.phaseCards.keys()];
    await expect(service.issuePhaseCardAdmission({
      chainId, phase, phaseRevision: 1,
      createRequestId: `incomplete-${phase}`, callId: `call-${phase}`,
    })).rejects.toThrow(expected);
    const after = service.snapshotSync();
    expect(after.events).toHaveLength(eventCount);
    expect([...after.tasks.keys()]).toEqual(taskIds);
    expect([...after.runtime.phaseCards.keys()]).toEqual(receiptIds);
  });

  it('issues an admission only for a live orchestration attempt on an adopted chain', async () => {
    const { service, chainId } = await adoptedChainFixture();
    await liveOrchestrationAttempt(service, chainId, 'd');

    const admission = await service.issuePhaseCardAdmission({
      chainId, phase: 'd', phaseRevision: 1,
      createRequestId: 'create-d-1', callId: 'call-d-1',
    });

    expect(admission).toMatchObject({
      expectedAssignee: 'd', expectedMode: 'execute',
      canonicalParentIds: ['w2-task'], phaseRevision: 1,
    });
    expect(admission.admissionId).toMatch(/^phase:[a-f0-9]{64}$/);
    expect(admission.admissionId).not.toBe('call-d-1');
    expect(admission.identity.target).toEqual({ kind: 'orchestration', chainId, phase: 'd' });
  });

  it('refuses an admission when the phase has no live orchestration attempt', async () => {
    const { service, chainId } = await adoptedChainFixture();

    await expect(service.issuePhaseCardAdmission({
      chainId, phase: 'd', phaseRevision: 1,
      createRequestId: 'create-d-none', callId: 'call-d-none',
    })).rejects.toThrow(/live orchestration round|current active orchestration attempt/);
  });

  it('refuses a caller-invented phase revision', async () => {
    const { service, chainId } = await adoptedChainFixture();
    await liveOrchestrationAttempt(service, chainId, 'd');
    const before = service.snapshotSync().events.length;

    await expect(service.issuePhaseCardAdmission({
      chainId, phase: 'd', phaseRevision: 999,
      createRequestId: 'create-d-bad-revision', callId: 'call-d-bad-revision',
    })).rejects.toThrow(/revision/i);
    expect(service.snapshotSync().events).toHaveLength(before);
  });

  it('does not expose the stored attempt identity through an issued admission', async () => {
    const { service, chainId } = await adoptedChainFixture();
    await liveOrchestrationAttempt(service, chainId, 'd');
    const admission = await service.issuePhaseCardAdmission({
      chainId, phase: 'd', phaseRevision: 1,
      createRequestId: 'create-d-mutable', callId: 'call-d-mutable',
    });
    if (admission.identity.target.kind !== 'orchestration') throw new Error('expected orchestration identity');
    admission.identity.target.phase = 'p';

    await expect(service.issuePhaseCardAdmission({
      chainId, phase: 'd', phaseRevision: 1,
      createRequestId: 'create-d-after-mutation', callId: 'call-d-after-mutation',
    })).resolves.toMatchObject({ identity: { target: { chainId, phase: 'd' } } });
  });

  it('writes task/created and runtime/phase-card-created in one batch', async () => {
    const { service, chainId } = await adoptedChainFixture();
    await liveOrchestrationAttempt(service, chainId, 'd');
    const admission = await service.issuePhaseCardAdmission({
      chainId, phase: 'd', phaseRevision: 1,
      createRequestId: 'create-d-2', callId: 'call-d-2',
    });

    const task = await service.createPhaseTask({
      admission, chainId, title: 'D', body: 'execute',
      createRequestId: 'create-d-2', callId: 'call-d-2',
    }, 'v');

    const state = service.snapshotSync();
    expect(state.tasks.get(task.id)).toMatchObject({
      assignee: 'd', mode: 'execute', parents: ['w2-task'], status: 'todo',
    });
    expect(state.runtime.phaseCards.get('create-d-2')).toMatchObject({
      admissionId: admission.admissionId, taskId: task.id, phaseRevision: 1, parentTaskIds: ['w2-task'],
    });
    const kinds = state.events.map(event => event.kind);
    const createdIndex = kinds.lastIndexOf('task/created');
    const receiptIndex = kinds.lastIndexOf('runtime/phase-card-created');
    expect(createdIndex).toBeGreaterThan(-1);
    expect(receiptIndex).toBe(createdIndex + 1);
  });

  it('returns the original card when the same create request is replayed', async () => {
    const { service, chainId } = await adoptedChainFixture();
    await liveOrchestrationAttempt(service, chainId, 'd');
    const admission = await service.issuePhaseCardAdmission({
      chainId, phase: 'd', phaseRevision: 1,
      createRequestId: 'create-d-3', callId: 'call-d-3',
    });
    const first = await service.createPhaseTask({
      admission, chainId, title: 'D', createRequestId: 'create-d-3', callId: 'call-d-3',
    }, 'v');
    const before = service.snapshotSync().events.length;

    const replay = await service.createPhaseTask({
      admission, chainId, title: 'D', createRequestId: 'create-d-3', callId: 'call-d-3',
    }, 'v');

    expect(replay.id).toBe(first.id);
    expect(service.snapshotSync().events.length).toBe(before);
    expect([...service.snapshotSync().tasks.values()]
      .filter(task => task.chainId === chainId && task.assignee === 'd')).toHaveLength(1);
  });

  it('derives the canonical parents from the server instead of the request', async () => {
    const { service, chainId } = await adoptedChainFixture();
    await liveOrchestrationAttempt(service, chainId, 'd');
    const admission = await service.issuePhaseCardAdmission({
      chainId, phase: 'd', phaseRevision: 1,
      createRequestId: 'create-d-4', callId: 'call-d-4',
    });

    // The caller cannot name the parents; the server derived them from the
    // persisted phase facts.
    expect(admission.canonicalParentIds).toEqual(['w2-task']);
    expect(admission.expectedAssignee).toBe('d');
    expect(admission.expectedMode).toBe('execute');

    const state = service.snapshotSync();
    expect(state.runtime.phaseCards.size).toBe(0);
  });

  it('refuses a phase card whose canonical parent is not a completed delivery', async () => {
    const { service, store, chainId } = await adoptedChainFixture();
    await liveOrchestrationAttempt(service, chainId, 'd');
    const admission = await service.issuePhaseCardAdmission({
      chainId, phase: 'd', phaseRevision: 1,
      createRequestId: 'create-d-4b', callId: 'call-d-4b',
    });
    // A second W2 card is still running, so the phase's canonical parents are
    // no longer only the completed delivery. The card is created through the
    // phase path, because an adopted V2 chain refuses a plain create.
    const running: Task = {
      id: 'w2-again', chainId, title: 'W2 again', body: '', assignee: 'w', status: 'running', mode: 'kb',
      priority: 1, parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [],
      sessionId: 'kbn-w2-again', reworkOfTaskId: null, resumeSessionId: null,
      reviewAttempt: 0, reviewStatus: 'not-required', capabilities: null,
    };
    await store.append({ chainId, taskId: running.id, kind: 'task/created', author: 'v', at: Date.now(), payload: { ...running } });
    await service.snapshot();

    await expect(service.createPhaseTask({
      admission, chainId, title: 'D', createRequestId: 'create-d-4b', callId: 'call-d-4b',
    }, 'v')).rejects.toThrow(/semantic upstream is not terminal/);
  });

  it('refuses a create request replay that changes the admission binding', async () => {
    const { service, chainId } = await adoptedChainFixture();
    await liveOrchestrationAttempt(service, chainId, 'd');
    const admission = await service.issuePhaseCardAdmission({
      chainId, phase: 'd', phaseRevision: 1,
      createRequestId: 'create-d-5', callId: 'call-d-5',
    });
    await service.createPhaseTask({
      admission, chainId, title: 'D', createRequestId: 'create-d-5', callId: 'call-d-5',
    }, 'v');

    await expect(service.issuePhaseCardAdmission({
      chainId, phase: 'd', phaseRevision: 2,
      createRequestId: 'create-d-5', callId: 'call-d-5',
    })).rejects.toThrow(/replay does not match/);
  });

  it('refuses an admission after its orchestration attempt settles', async () => {
    const { service, chainId } = await adoptedChainFixture();
    const identity = await liveOrchestrationAttempt(service, chainId, 'd');
    const admission = await service.issuePhaseCardAdmission({
      chainId, phase: 'd', phaseRevision: 1,
      createRequestId: 'create-d-stale', callId: 'call-d-stale',
    });
    await service.settleRuntimeAttempt(identity, 'cancelled');
    const before = service.snapshotSync().events.length;

    await expect(service.createPhaseTask({
      admission, chainId, title: 'stale D',
      createRequestId: 'create-d-stale', callId: 'call-d-stale',
    }, 'v')).rejects.toThrow(/active|stale|settled/i);

    expect(service.snapshotSync().events).toHaveLength(before);
    expect([...service.snapshotSync().tasks.values()].map(task => task.title)).not.toContain('stale D');
  });

  it('refuses a fabricated admission object at the service boundary', async () => {
    const { service, chainId } = await adoptedChainFixture();
    await liveOrchestrationAttempt(service, chainId, 'd');
    const admission = await service.issuePhaseCardAdmission({
      chainId, phase: 'd', phaseRevision: 1,
      createRequestId: 'create-d-real', callId: 'call-d-real',
    });
    const forged = { ...admission, admissionId: 'forged-admission' };
    const before = service.snapshotSync().events.length;

    await expect(service.createPhaseTask({
      admission: forged, chainId, title: 'forged D',
      createRequestId: 'create-d-real', callId: 'call-d-real',
    }, 'v')).rejects.toThrow(/admission|identity/i);

    expect(service.snapshotSync().events).toHaveLength(before);
    expect([...service.snapshotSync().tasks.values()].map(task => task.title)).not.toContain('forged D');
  });

  it('consumes a phase admission only once under concurrent create calls', async () => {
    const { service, chainId } = await adoptedChainFixture();
    await liveOrchestrationAttempt(service, chainId, 'd');
    const firstAdmission = await service.issuePhaseCardAdmission({
      chainId, phase: 'd', phaseRevision: 1,
      createRequestId: 'create-d-race-a', callId: 'call-d-race-a',
    });
    const secondAdmission = await service.issuePhaseCardAdmission({
      chainId, phase: 'd', phaseRevision: 1,
      createRequestId: 'create-d-race-b', callId: 'call-d-race-b',
    });

    const results = await Promise.allSettled([
      service.createPhaseTask({ admission: firstAdmission, chainId, title: 'D A',
        createRequestId: 'create-d-race-a', callId: 'call-d-race-a' }, 'v'),
      service.createPhaseTask({ admission: secondAdmission, chainId, title: 'D B',
        createRequestId: 'create-d-race-b', callId: 'call-d-race-b' }, 'v'),
    ]);

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect([...service.snapshotSync().tasks.values()]
      .filter(task => task.chainId === chainId && task.assignee === 'd')).toHaveLength(1);
  });

  it('refuses to consume the same active phase again after a service restart', async () => {
    const { service, store, chainId } = await adoptedChainFixture();
    await liveOrchestrationAttempt(service, chainId, 'd');
    const admission = await service.issuePhaseCardAdmission({
      chainId, phase: 'd', phaseRevision: 1,
      createRequestId: 'create-before-restart', callId: 'call-before-restart',
    });
    await service.createPhaseTask({ admission, chainId, title: 'first D',
      createRequestId: 'create-before-restart', callId: 'call-before-restart' }, 'v');

    const restarted = new KanbanService(store);
    await expect(restarted.issuePhaseCardAdmission({
      chainId, phase: 'd', phaseRevision: 2,
      createRequestId: 'create-after-restart', callId: 'call-after-restart',
    })).rejects.toThrow(/expected card|current phase|active phase/i);
    expect([...restarted.snapshotSync().tasks.values()]
      .filter(task => task.chainId === chainId && task.assignee === 'd')).toHaveLength(1);
  });

  it('refuses an exact request id replay when the requested task content changes', async () => {
    const { service, chainId } = await adoptedChainFixture();
    await liveOrchestrationAttempt(service, chainId, 'd');
    const admission = await service.issuePhaseCardAdmission({
      chainId, phase: 'd', phaseRevision: 1,
      createRequestId: 'create-d-content', callId: 'call-d-content',
    });
    await service.createPhaseTask({ admission, chainId, title: 'D', body: 'original',
      createRequestId: 'create-d-content', callId: 'call-d-content' }, 'v');
    const before = service.snapshotSync().events.length;

    await expect(service.createPhaseTask({ admission, chainId, title: 'D', body: 'changed',
      createRequestId: 'create-d-content', callId: 'call-d-content' }, 'v'))
      .rejects.toThrow(/replay does not match/i);
    expect(service.snapshotSync().events).toHaveLength(before);
  });

  it('returns the persisted card on an exact replay after settlement and restart', async () => {
    const { service, store, chainId } = await adoptedChainFixture();
    const identity = await liveOrchestrationAttempt(service, chainId, 'd');
    const request = { chainId, phase: 'd' as const, phaseRevision: 1,
      createRequestId: 'create-d-restart-replay', callId: 'call-d-restart-replay' };
    const admission = await service.issuePhaseCardAdmission(request);
    const first = await service.createPhaseTask({ admission, chainId, title: 'D', body: 'original',
      createRequestId: request.createRequestId, callId: request.callId }, 'v');
    await service.settleRuntimeAttempt(identity, 'success');
    const restarted = new KanbanService(store);
    const before = restarted.snapshotSync().events.length;

    const replayAdmission = await restarted.issuePhaseCardAdmission(request);
    const replay = await restarted.createPhaseTask({ admission: replayAdmission, chainId, title: 'D', body: 'original',
      createRequestId: request.createRequestId, callId: request.callId }, 'v');
    expect(replay.id).toBe(first.id);
    expect(restarted.snapshotSync().events).toHaveLength(before);
  });

  it('replays the original create request after a human renames the card', async () => {
    const { service, chainId } = await adoptedChainFixture();
    await liveOrchestrationAttempt(service, chainId, 'd');
    const request = { chainId, phase: 'd' as const, phaseRevision: 1,
      createRequestId: 'create-d-renamed', callId: 'call-d-renamed' };
    const admission = await service.issuePhaseCardAdmission(request);
    const first = await service.createPhaseTask({ admission, chainId, title: 'original', body: 'body',
      createRequestId: request.createRequestId, callId: request.callId }, 'v');
    await service.renameTask(first.id, 'renamed', 'human');
    const before = service.snapshotSync().events.length;

    const replayAdmission = await service.issuePhaseCardAdmission(request);
    const replay = await service.createPhaseTask({ admission: replayAdmission, chainId, title: 'original', body: 'body',
      createRequestId: request.createRequestId, callId: request.callId }, 'v');
    expect(replay).toMatchObject({ id: first.id, title: 'renamed' });
    expect(service.snapshotSync().events).toHaveLength(before);
  });

  it('does not let a human actor reuse an orchestration admission', async () => {
    const { service, chainId } = await adoptedChainFixture();
    await liveOrchestrationAttempt(service, chainId, 'd');
    const admission = await service.issuePhaseCardAdmission({
      chainId, phase: 'd', phaseRevision: 1,
      createRequestId: 'create-d-human', callId: 'call-d-human',
    });
    const before = service.snapshotSync().events.length;

    await expect(service.createPhaseTask({ admission, chainId, title: 'D',
      createRequestId: 'create-d-human', callId: 'call-d-human' }, 'human'))
      .rejects.toThrow(/permission|orchestration/i);
    expect(service.snapshotSync().events).toHaveLength(before);
  });

  it('refuses a plain create on an adopted V2 chain', async () => {
    const { service, chainId } = await adoptedChainFixture();
    // While a phase is live, the orchestrator may create the stage card — and
    // only through the server-issued admission. A plain create would let the
    // caller pick the role, the mode and the parents.
    await liveOrchestrationAttempt(service, chainId, 'd');
    // A plain create on an adopted V2 chain would let the model pick the
    // role, the mode and the parents. The phase card path is the only way in.
    await expect(service.createTask({
      chainId, title: 'D by hand', assignee: 'd', mode: 'execute',
    }, 'v')).rejects.toThrow(/phase card/i);
    await expect(service.createTask({
      chainId, title: 'W2 by hand', assignee: 'w', mode: 'kb', parents: ['w2-task'],
    }, 'v')).rejects.toThrow(/phase card/i);
    expect([...service.snapshotSync().tasks.values()].map(task => task.title))
      .not.toContain('D by hand');
  });

  it.each([
    { adopted: true, actor: 'v' as const },
    { adopted: false, actor: 'v' as const },
  ])('refuses direct V2 stage creation without an active admission (adopted=$adopted)', async ({ adopted, actor }) => {
    const { service, chainId } = await adoptedChainFixture(adopted);
    const before = service.snapshotSync().events.length;

    await expect(service.createTask({
      chainId, title: 'D without admission', assignee: 'd', mode: 'execute',
    }, actor)).rejects.toThrow(/phase card|admission/i);

    expect(service.snapshotSync().events).toHaveLength(before);
    expect([...service.snapshotSync().tasks.values()].map(task => task.title))
      .not.toContain('D without admission');
  });

  it('issues the admission for the phase the chain is currently in, not a leftover phase', async () => {
    const { service, chainId } = await adoptedChainFixture();
    // The chain was in the p phase and moved on to d. The p round is still
    // there, but the stage card belongs to the current phase.
    await liveOrchestrationAttempt(service, chainId, 'p');
    await liveOrchestrationAttempt(service, chainId, 'd');

    const admission = await service.issuePhaseCardAdmission({
      chainId, phase: 'd', phaseRevision: 1,
      createRequestId: 'create-d-current', callId: 'call-d-current',
    });
    expect(admission).toMatchObject({ expectedAssignee: 'd', expectedMode: 'execute' });
    expect(admission.identity.target).toMatchObject({ kind: 'orchestration', phase: 'd' });
  });
});

