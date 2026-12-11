import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileEventStore } from '../../src/domain/event-store.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { acceptancePassActionDigest } from '../../src/domain/human-acceptance.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { reviewTask, taskCreatedEvent } from '../helpers/contract-review-flow-fixture.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); });

async function fixture(manual: boolean) {
  const base = contractFixture();
  cleanup.push(base.dispose);
  const dir = mkdtempSync(join(tmpdir(), 'w3-expiry-events-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new FileEventStore(dir);
  const chainId = base.chainId;
  const policyBody = manual ? {
    ...base.policy.body,
    verificationRequirements: [...base.policy.body.verificationRequirements,
      { targetId: 'target-a', layer: 'ui', method: 'docs-only' as const, gapId: null }],
  } : base.policy.body;
  const policyRef = { ...base.policy.ref, digest: canonicalDigest(policyBody) };
  const policy = { ...base.policy, ref: policyRef, body: policyBody };
  const planBody = { ...base.plan.body, policyRef, items: manual ? [base.item, {
    ...base.item, id: 'item-manual', obligationIds: ['obligation-manual'],
    method: 'docs-only' as const, layer: 'ui', runner: null, argv: [],
  }] : base.plan.body.items };
  const planRef = { ...base.plan.ref, digest: canonicalDigest(planBody) };
  const plan = { ...base.plan, ref: planRef, body: planBody };
  const approval = { ...base.index.approvals.get('approval-a')!, candidateDigest: policyRef.digest };
  const seed = (taskId: string | null, kind: string, payload: Record<string, unknown>, author: 'system' | 'human' = 'system') =>
    ({ chainId, taskId, kind: kind as import('../../src/domain/types.js').KanbanEvent['kind'], payload, author, at: 1 });

  // Card admissions and receipts are real service output. Completion, review and
  // human acceptance below are synthetic historical facts; no real user is asked.
  await store.appendBatch([
    seed(null, 'chain/created', { id: chainId, title: 'W3', status: 'planning', rootTaskId: null,
      specCardId: null, ownerSessionId: 'owner', workspaceDir: base.tempDir, executionContractVersion: 2, createdAt: 1 }),
    seed(null, 'runtime/adopted', { version: 1, policySnapshot: { ...DEFAULT_RUNTIME_POLICY, deliveryAnchorVersion: 1 } }),
    seed(null, 'contract/policy-approved', { chainId, policy, approval }),
  ]);
  const service = new KanbanService(store);
  const spec = await service.createSpecCard(chainId, {
    problem: 'Review the delivery', solution: 'Preserve behavior', user_stories: [],
    impl_decisions: [], testing: 'Verify the approved plan', out_of_scope: 'None',
  }, 'human');
  await service.approveSpecCard(spec.id, 'human');
  const createPhase = async (phase: 'p' | 'w2' | 'd' | 'dt' | 'w3') => {
    const target = { kind: 'orchestration' as const, chainId, phase };
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal,
      { roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [] });
    const request = { chainId, phase, phaseRevision: 1, createRequestId: `create-${phase}`, callId: `call-${phase}` };
    const admission = await service.issuePhaseCardAdmission(request);
    const task = await service.createPhaseTask({
      admission, chainId, title: phase, createRequestId: request.createRequestId, callId: request.callId,
    }, 'v');
    expect(service.snapshotSync().runtime.phaseCards.get(request.createRequestId)).toMatchObject({
      taskId: task.id, target, parentTaskIds: task.parents,
      ...(phase === 'w3' ? { acceptanceCandidateDigest: manual ? candidateDigest : null, acceptanceRound: manual ? 1 : null } : {}),
    });
    await service.settleRuntimeAttempt(identity, 'success');
    return task;
  };
  const completeHistory = async (taskId: string, metadata: Record<string, unknown>, alreadyClaimed = false) => {
    await store.appendBatch([
      ...(alreadyClaimed ? [] : [seed(taskId, 'task/claimed', {})]),
      seed(taskId, 'task/completed', { summary: 'synthetic historical delivery', metadata, completedAt: 1 }),
    ]);
    await service.snapshot();
  };
  const p = await createPhase('p');
  await completeHistory(p.id, { pt_decision: { needed: false } });
  await store.appendBatch([
    seed(p.id, 'contract/plan-proposed', { chainId, plan, producerTaskId: p.id }),
    seed(null, 'contract/plan-adopted', { chainId, planRef, expectedPolicyRef: policyRef, expectedPlanRef: null,
      basisRefs: ['historical'], budgetSnapshot: { 'obligation-a': 5, ...(manual ? { 'obligation-manual': 5 } : {}) },
      obligationBindings: [{ itemId: 'item-a', obligationIds: ['obligation-a'], basisRefs: ['historical'] },
        ...(manual ? [{ itemId: 'item-manual', obligationIds: ['obligation-manual'], basisRefs: ['historical'] }] : [])] }),
  ]);
  await service.snapshot();
  const w2 = await createPhase('w2');
  expect(w2.parents).toEqual([p.id]);
  await completeHistory(w2.id, { page_path: 'docs/plan.md' });
  const d = await createPhase('d');
  expect(d.parents).toEqual([w2.id]);
  await service.claimTask(d.id, 'system');
  const requestId = 'historical-run-request';
  const codeInputs = [{
    path: base.write('tests-a.test.ts', 'test'),
    sha256: canonicalDigest('test'),
    mediaType: 'text/typescript',
    complete: true,
  }];
  const code = { ...base.code, inputs: codeInputs, inputDigest: canonicalDigest({ repo: base.code.repo, worktreeDir: base.code.worktreeDir, branch: base.code.branch, inputs: codeInputs, inputCoverage: 'complete' }) };
  const codeDigest = code.headSha;
  await service.appendContractEvent({
    type: 'contract/run-requested', chainId,
    request: {
      request: { requestId, chainId, taskId: d.id, itemId: base.item.id, origin: 'd-gate',
        expectedPolicyRef: policyRef, expectedPlanRef: planRef, selectedFiles: base.item.selection.values },
      argv: base.item.argv, cwd: code.worktreeDir, command: 'npm test', sourceArtifacts: [],
      selectedFiles: base.item.selection.values, environmentRef: base.run.stdout,
    },
    before: code, requestedAt: 1, effectiveTimeoutMs: 1000,
  }, d.id);
  const pending = service.snapshotSync().contracts!.pendingRuns.get(requestId)!;
  await service.appendContractEvent({ type: 'contract/run-checkpoint', chainId,
    pending: { ...pending, state: 'running' } }, d.id);
  await service.appendContractEvent({ type: 'contract/run-recorded', chainId,
    run: { ...base.run, id: 'historical-run', requestId, chainId, taskId: d.id, sessionId: d.sessionId,
      policyRef, planRef, before: code, after: code } }, d.id);
  await service.appendContractEvent({ type: 'contract/run-assessed', chainId, assessment: {
    id: 'historical-assessment', runId: 'historical-run', category: 'satisfied', producer: 'system-adapter',
    failureObligationIds: [], authorTaskId: null, authorSessionId: d.sessionId, caseCount: 1,
    observedFiles: base.item.selection.values, evidenceRefs: [], explanation: 'Synthetic passing historical run.',
  } }, null);
  await completeHistory(d.id, { commit_hash: code.headSha, worktree_dir: code.worktreeDir, branch: code.branch }, true);
  const dt = await createPhase('dt');
  expect(dt.parents).toEqual([d.id]);
  const candidateDigest = canonicalDigest({ finalDTaskId: d.id, dtReviewTaskId: dt.id, codeDigest, policyRef, planRef });
  const review = { reviewTaskId: dt.id, target: { kind: 'delivery' as const, taskId: d.id, policyRef, planRef, codeDigest },
    result: { path: 'objects/review.json', sha256: 'd'.repeat(64), mediaType: 'application/json', complete: true }, reasonKind: 'accepted' as const };
  await completeHistory(dt.id, {});
  await store.appendBatch([
    seed(dt.id, 'contract/review-recorded', { chainId, review }),
    seed(dt.id, 'review/passed', { reviewTaskId: dt.id, targetTaskId: d.id }),
  ]);
  if (manual) {
    const candidate = { chainId, round: 1, finalDTaskId: d.id, dtReviewTaskId: dt.id, codeDigest,
      candidateDigest,
      contractRefs: ['plan:plan-a'], scenarios: [{ ref: 'target-a', expected: 'Preserve behavior', operation: '按批准预期验证 target-a', mandatory: true }] };
    const results = [{ ref: 'target-a', status: 'passed' as const, detail: 'synthetic historical result', evidenceRefs: [], updatedAt: 1 }];
    const source = { kind: 'userQuestions', questionId: 'human-acceptance-pass', selected: '确认通过',
      actionDigest: acceptancePassActionDigest({ chainId, round: 1, candidateDigest: candidate.candidateDigest, results }) };
    await store.append(seed(null, 'acceptance/requested', { candidate }));
    await store.append(seed(null, 'acceptance/passed', { acceptance: { chainId, round: 1,
      candidateDigest: candidate.candidateDigest, results, acceptedBy: 'human', acceptedAt: 1, source } }, 'human'));
  }
  await service.snapshot();
  const w3 = await createPhase('w3');
  expect(w3.parents).toEqual([d.id]);
  const target = { kind: 'task' as const, chainId, taskId: w3.id };
  const round = await service.openRuntimeRound(target);
  const identity = await service.reserveRuntimeAttempt(target, round.id);
  const gate = () => (service as unknown as { checkHumanAcceptanceForW3(chainId: string, finalDTaskId: string): string | null })
    .checkHumanAcceptanceForW3(chainId, d.id);
  const activate = () => service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal,
    { roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [] });
  return { service, store, chainId, d, dt, w3, identity, review, gate, activate };
}

describe('reserved W3 activation and acceptance expiry', () => {
  it('rejects an expired accepted candidate while the chain remains executing', async () => {
    const f = await fixture(true);
    expect(f.gate()).toBeNull();
    // A second accepted DT review is a synthetic later historical fact: the
    // candidate no longer names the unique current review of this delivery.
    await f.store.append(taskCreatedEvent(reviewTask({ id: 'later-review', chainId: f.chainId,
      assignee: 'dt', mode: 'review-impl', status: 'todo', parents: [f.d.id] }), 2));
    await f.store.append({ chainId: f.chainId, taskId: 'later-review', kind: 'contract/review-recorded', author: 'system', at: 2,
      payload: { chainId: f.chainId, review: { ...f.review, reviewTaskId: 'later-review' } } });
    const service = new KanbanService(f.store);
    const gate = (service as unknown as { checkHumanAcceptanceForW3(chainId: string, finalDTaskId: string): string | null })
      .checkHumanAcceptanceForW3(f.chainId, f.d.id);
    expect(gate).toMatch(/no longer matches.*unique current DT-reviewed/i);
    expect(service.runtimeW3AdmissionBlocker(f.w3.id)).toMatch(/no longer matches.*unique current DT-reviewed/i);
    expect(service.snapshotSync().chains.get(f.chainId)?.status).toBe('executing');
    const before = service.snapshotSync().events.length;
    await expect(service.activateRuntimeAttempt(f.identity, 1, 1, 0, new AbortController().signal,
      { roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [] })).rejects.toThrow(/acceptance|candidate|review/i);
    const state = service.snapshotSync();
    expect(state.events).toHaveLength(before);
    expect(state.tasks.get(f.w3.id)?.status).toBe('ready');
    expect([...state.runtime.attempts.values()].find(attempt => attempt.identity.attemptId === f.identity.attemptId)?.status).toBe('reserved');
  });

  it('denies new W3 tool admissions after the accepted candidate expires', async () => {
    const f = await fixture(true);
    await f.activate();
    await f.store.append(taskCreatedEvent(reviewTask({ id: 'later-review', chainId: f.chainId,
      assignee: 'dt', mode: 'review-impl', status: 'todo', parents: [f.d.id] }), 2));
    await f.store.append({ chainId: f.chainId, taskId: 'later-review', kind: 'contract/review-recorded', author: 'system', at: 2,
      payload: { chainId: f.chainId, review: { ...f.review, reviewTaskId: 'later-review' } } });
    const service = new KanbanService(f.store);
    const before = service.snapshotSync().events.length;
    const admission = await service.recordRuntimeToolUse(f.identity, {
      callId: 'w3-expired-call', tool: 'kanban_complete', signatureDigest: 'c'.repeat(64),
      contextDigest: 'b'.repeat(64), counterClass: 'ordinary',
    });
    expect(admission).toMatchObject({ allowed: false, code: 'stale-attempt' });
    expect(service.snapshotSync().events).toHaveLength(before);
  });

  it.each([['current synthetic acceptance', true], ['no manual scenario', false]] as const)('allows %s', async (_label, manual) => {
    const f = await fixture(manual);
    expect(f.gate()).toBeNull();
    expect(f.service.runtimeW3AdmissionBlocker(f.w3.id)).toBeNull();
    expect(f.service.snapshotSync().chains.get(f.chainId)?.status).toBe('executing');
    await f.activate();
    const state = f.service.snapshotSync();
    expect(state.tasks.get(f.w3.id)?.status).toBe('running');
    expect([...state.runtime.attempts.values()].find(attempt => attempt.identity.attemptId === f.identity.attemptId)?.status).toBe('active');
  });
});
