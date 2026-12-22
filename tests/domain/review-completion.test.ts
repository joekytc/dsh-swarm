import { afterEach, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { reviewCompletionFixture, type ReviewCompletionFixture } from '../helpers/contract-review-completion-fixture.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { codeStateInputDigest } from '../../src/services/contract-execution.js';
import { resolveCurrentReviewTarget, resolveReviewDeliveryContext } from '../../src/dispatcher/contract-view.js';
import { checkReviewReferenceIndex, prepareContractReviewCompletion, verifyReferencedRecheckOutputs } from '../../src/domain/review-completion.js';
import { countReviewReworks, nextContractAction, type ChainOrchestration } from '../../src/dispatcher/phase-model.js';
import { handleReviewCompletion } from '../../src/dispatcher/review-convergence.js';
import { MemoryReviewArtifacts } from '../helpers/contract-review-completion-fixture.js';
import { reviewTask, taskCreatedEvent } from '../helpers/contract-review-flow-fixture.js';
import { quiescenceHostStub } from '../helpers/v2-admission-fixture.js';
import { runtimeControlFor } from '../../src/services/runtime-control.js';
import { selectFinalDParent } from '../../src/domain/w3-parent-selection.js';
import { currentReviewEvents } from '../../src/domain/runtime-review-conclusion-condition.js';

const fixtures: ReviewCompletionFixture[] = [];

afterEach(async () => {
  while (fixtures.length > 0) await fixtures.pop()!.dispose();
});

async function fixture(options?: Parameters<typeof reviewCompletionFixture>[0]) {
  const value = await reviewCompletionFixture(options);
  fixtures.push(value);
  return value;
}

describe('T09 production DT review completion', () => {
  it('replaces only a verified void provisional review and preserves final review replay', async () => {
    const f = await fixture({ runtimePhaseReceipts: true, phaseReady: true, claimDt: false, reviewBlockRecovery: true });
    const target = { kind: 'task' as const, chainId: f.chainId, taskId: f.dt.id };
    const round = await f.service.openRuntimeRound(target);
    const identity = await f.service.reserveRuntimeAttempt(target, round.id);
    const finalHandoff = f.accepted();
    await f.service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      reviewTarget: finalHandoff.metadata.review_evidence.target,
    });
    const provisional = f.accepted({ acceptance: 'method-revision-required', verdict: null,
      issues: [{ severity: 'medium', title: 'Missing evidence', resolved: false, basis: 'target-a', problem: 'Inspect the output.' }] });
    const artifact = await f.artifacts.putJson(provisional.metadata.review_evidence);
    await f.service.appendContractEvent({ type: 'contract/review-recorded', chainId: f.chainId,
      review: { reviewTaskId: f.dt.id, target: finalHandoff.metadata.review_evidence.target,
        result: artifact, reasonKind: 'method-revision' } }, f.dt.id);
    await f.service.blockTask(f.dt.id, 'contract-v2 method-revision-required: provisional conclusion', 'system');
    await f.service.settleRuntimeAttempt(identity, 'failure', [], {
      code: 'task-blocked', category: 'unknown', detail: 'Review was blocked.',
    });
    const blocked = f.service.snapshotSync().tasks.get(f.dt.id)!;
    const agent = { id: identity.sessionId, status: 'running', cancel() { this.status = 'idle'; },
      whenIdle: async () => undefined };
    const host = { ...quiescenceHostStub(), agents: { get: () => agent, list: () => [agent], isOwnedBy: () => false } };
    const released = await runtimeControlFor(f.service).applyBlockedDispositionFromBoard({
      requestId: 'void-provisional-review', taskId: f.dt.id, expectedBlockEpochId: blocked.blockedEpochId!,
      disposition: 'continue', reason: 'The provisional review is invalid under the current rules.',
    }, 'test-peer', host);
    expect(released).toMatchObject({ ok: true });
    expect(f.service.snapshotSync().contracts!.reviews.has(f.dt.id)).toBe(false);
    if (!released.ok) throw new Error('review continuation failed');
    const resumed = await f.service.reserveRuntimeAttempt(target, released.roundId);
    await f.service.activateRuntimeAttempt(resumed, 2, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      reviewTarget: finalHandoff.metadata.review_evidence.target,
    });
    await expect(f.service.completeTask(f.dt.id, finalHandoff, 'dt', { boundTaskId: f.dt.id }))
      .resolves.toMatchObject({ status: 'done' });
    const state = f.service.snapshotSync();
    expect(state.contracts!.reviews.get(f.dt.id)).toMatchObject({ reasonKind: 'accepted' });
    expect(state.events.filter(event => event.taskId === f.dt.id && event.kind === 'contract/review-recorded')).toHaveLength(2);
    expect(state.events.filter(event => event.taskId === f.dt.id && event.kind === 'task/completed')).toHaveLength(1);
    expect(selectFinalDParent(state, f.chainId)).toMatchObject({ ok: true, finalD: { id: f.d.id } });
    expect(countReviewReworks(state.events, f.chainId, 'dt')).toBe(0);
    expect(nextContractAction({ board: state, cursor: { chainId: f.chainId, phase: 'dt', sessionId: null,
      waitingOn: null } }, f.chainId)).toMatchObject({ kind: 'coordinate', reason: 'review-accepted', nextPhase: 'w3' });
    const voided = state.events.find(event => event.taskId === f.dt.id && event.kind === 'task/unblocked')!;
    const receipt = voided.payload['runtimeDisposition'] as Record<string, unknown>;
    const condition = receipt['condition'] as { binding: Record<string, unknown> };
    const forged = { ...state, events: state.events.map(event => event === voided ? { ...event, payload: {
      ...event.payload, runtimeDisposition: { ...receipt, condition: { ...condition,
        binding: { ...condition.binding, reasonDigest: '0'.repeat(64) } } },
    } } : event) };
    expect(selectFinalDParent(forged, f.chainId)).toMatchObject({ ok: false });
    expect(nextContractAction({ board: forged, cursor: { chainId: f.chainId, phase: 'dt', sessionId: null,
      waitingOn: null } }, f.chainId)).not.toMatchObject({ reason: 'review-accepted' });
    const forgedReceipt = { ...state, events: state.events.map(event => event === voided ? { ...event, payload: {
      ...event.payload, runtimeDisposition: { ...receipt, quiescenceDigest: '0'.repeat(64) },
    } } : event) };
    expect(selectFinalDParent(forgedReceipt, f.chainId)).toMatchObject({ ok: false });
    const lateReplay = [...state.events, { ...voided, seq: state.events.at(-1)!.seq + 1 }];
    const currentEvents = currentReviewEvents(lateReplay, f.chainId, f.dt.id);
    expect(currentEvents.some(event => event.taskId === f.dt.id && event.kind === 'review/passed')).toBe(true);
    expect(currentEvents.some(event => event.taskId === f.dt.id && event.kind === 'task/completed')).toBe(true);
    expect(currentEvents.filter(event => event.taskId === f.dt.id && event.kind === 'contract/review-recorded'))
      .toHaveLength(1);
    for (const kind of ['review/gave-up', 'review/waived'] as const) {
      const terminalBeforeVoid = state.events.flatMap(event => event === voided
        ? [{ ...event, kind, payload: {} }, event] : [event]);
      expect(selectFinalDParent({ ...state, events: terminalBeforeVoid }, f.chainId)).toMatchObject({ ok: false });
    }
    const originalReview = state.events.find(event => event.taskId === f.dt.id && event.kind === 'contract/review-recorded')!;
    const reviewAfterBlock = state.events.flatMap(event => event === voided
      ? [{ ...originalReview, seq: event.seq - 0.5 }, event] : [event]);
    expect(selectFinalDParent({ ...state, events: reviewAfterBlock }, f.chainId)).toMatchObject({ ok: false });
    const restarted = new KanbanService(new FileEventStore(f.eventDir));
    await expect(restarted.completeTask(f.dt.id, finalHandoff, 'dt', { boundTaskId: f.dt.id }))
      .resolves.toMatchObject({ status: 'done' });
    await expect(restarted.completeTask(f.dt.id, { ...finalHandoff, summary: 'different' }, 'dt', { boundTaskId: f.dt.id }))
      .rejects.toThrow(/different delivery request/);
  });
  it('reviews one delivery commit when automated items use different input sets', async () => {
    const f = await fixture();
    const state = f.service.snapshotSync();
    const contracts = state.contracts!;
    const plan = contracts.plans.get(`${f.planRef.id}:${f.planRef.revision}`)!;
    const firstItem = plan.body.items.find(item => item.method === 'automated')!;
    const secondItem = { ...firstItem, id: 'item-b', obligationIds: ['obligation-b'],
      selection: { kind: 'files' as const, values: ['tests/b.test.ts'] } };
    const thirdItem = { ...firstItem, id: 'item-ab', obligationIds: ['obligation-ab'],
      selection: { kind: 'files' as const, values: ['tests/a.test.ts', 'tests/b.test.ts'] } };
    const body = { ...plan.body, items: [...plan.body.items, secondItem, thirdItem] };
    const planRef = { ...plan.ref, digest: canonicalDigest(body) };
    contracts.plans.set(`${planRef.id}:${planRef.revision}`, { ...plan, ref: planRef, body });
    contracts.active.set(f.chainId, { policyRef: f.policyRef, planRef });
    const first = [...contracts.runs.values()].find(run => run.origin === 'd-gate')!;
    contracts.runs.set(first.id, { ...first, planRef });
    const extraInput = { ...first.after.inputs[0]!, path: 'inputs/b.json', sha256: 'b'.repeat(64) };
    const code = { ...first.after, inputs: [extraInput] };
    const secondState = { ...code, inputDigest: codeStateInputDigest(code) };
    const second = { ...first, id: 'run-review-b', itemId: secondItem.id,
      obligationIds: secondItem.obligationIds, planRef, before: secondState, after: secondState };
    contracts.runs.set(second.id, second);
    const assessment = [...contracts.assessments.values()].find(value => value.runId === first.id)!;
    contracts.assessments.set('assessment-b', { ...assessment, id: 'assessment-b', runId: second.id });
    const combined = { ...first.after, inputs: [first.after.inputs[0]!, extraInput] };
    const combinedState = { ...combined, inputDigest: codeStateInputDigest(combined) };
    const third = { ...second, id: 'run-review-ab', itemId: thirdItem.id,
      obligationIds: thirdItem.obligationIds, before: combinedState, after: combinedState };
    contracts.runs.set(third.id, third);
    contracts.assessments.set('assessment-ab', { ...assessment, id: 'assessment-ab', runId: third.id });
    const commit = first.after.headSha!;
    const target = { kind: 'delivery' as const, taskId: f.d.id, policyRef: f.policyRef, planRef, codeDigest: commit };
    expect(resolveCurrentReviewTarget(state, f.dt, 'dt')).toMatchObject({ target });
    const recheck = { ...second, id: 'dt-recheck-b', taskId: f.dt.id,
      sessionId: f.dt.sessionId, origin: 'dt-recheck' as const };
    contracts.runs.set(recheck.id, recheck);
    contracts.assessments.set('assessment-recheck-b', { ...assessment, id: 'assessment-recheck-b',
      runId: recheck.id, authorSessionId: f.dt.sessionId, producer: 'system-adapter' });
    const handoff = f.accepted({ target, evidenceRefs: [`run:${first.id}`, `run:${second.id}`, `run:${third.id}`, `run:${recheck.id}`] });
    const input = {
      task: f.dt, state, handoff, artifacts: f.artifacts,
      resolveContext: (task: typeof f.dt, board: typeof state) => resolveReviewDeliveryContext(board, task, 'dt'),
      resolveTarget: (board: typeof state, task: typeof f.dt) => resolveCurrentReviewTarget(board, task, 'dt'),
    };
    const result = await prepareContractReviewCompletion(input);
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    const verifyOutput = f.artifacts.verifyOutput.bind(f.artifacts);
    f.artifacts.verifyOutput = async () => false;
    expect(await prepareContractReviewCompletion(input)).toMatchObject({ ok: false, code: 'review-run-output-unavailable' });
    expect(await verifyReferencedRecheckOutputs(state, f.dt.id, ['assessment-recheck-b'], f.artifacts)).toBe(false);
    f.artifacts.verifyOutput = verifyOutput;
    const assessmentBefore = contracts.assessments.get('assessment-recheck-b')!;
    contracts.assessments.set('assessment-recheck-b', { ...assessmentBefore, category: 'true-test-failure' });
    const withoutRecheck = { ...input, handoff: f.accepted({ target, evidenceRefs: [`run:${first.id}`, `run:${second.id}`] }) };
    expect(await prepareContractReviewCompletion(withoutRecheck)).toMatchObject({ ok: false });
    contracts.assessments.delete('assessment-recheck-b');
    expect(await prepareContractReviewCompletion(withoutRecheck)).toMatchObject({ ok: false });
    contracts.assessments.set('assessment-recheck-b', assessmentBefore);
    contracts.runs.set(recheck.id, { ...recheck, before: first.before, after: first.after });
    expect(await prepareContractReviewCompletion(input)).toMatchObject({ ok: false, code: 'invalid-review-references' });
    contracts.runs.set(recheck.id, recheck);
    contracts.runs.delete(second.id);
    expect(resolveCurrentReviewTarget(state, f.dt, 'dt')).toMatchObject({ ok: false });
    contracts.runs.set(second.id, { ...second, after: { ...second.after, headSha: 'b'.repeat(40) } });
    expect(resolveCurrentReviewTarget(state, f.dt, 'dt')).toMatchObject({ ok: false });
    contracts.runs.set(second.id, { ...second, after: { ...second.after, inputDigest: 'f'.repeat(64) } });
    expect(resolveCurrentReviewTarget(state, f.dt, 'dt')).toMatchObject({ ok: false });
    contracts.runs.set(second.id, { ...second, before: { ...second.before, worktreeDir: '/different' } });
    expect(resolveCurrentReviewTarget(state, f.dt, 'dt')).toMatchObject({ ok: false });
  });
  it('accepts current DT recheck evidence and rejects a different delivery commit', async () => {
    const f = await fixture();
    const state = f.service.snapshotSync();
    const source = [...state.contracts!.runs.values()].find(run => run.origin === 'd-gate')!;
    const id = 'dt-recheck-current';
    const run = { ...source, id, taskId: f.dt.id, sessionId: f.dt.sessionId, origin: 'dt-recheck' as const };
    state.contracts!.runs.set(id, run);
    state.contracts!.assessments.set('dt-recheck-assessment', {
      id: 'dt-recheck-assessment', runId: id, category: 'satisfied', producer: 'system-adapter',
      failureObligationIds: [], authorTaskId: null, authorSessionId: f.dt.sessionId,
      caseCount: 1, observedFiles: [], explanation: 'Recheck passed.',
      evidenceRefs: [{ id: `${id}:stdout`, artifact: run.stdout }, { id: `${id}:stderr`, artifact: run.stderr }],
    });
    const refs = [id, `${id}:stdout`, `${id}:stderr`];
    const payload = f.accepted({ evidenceRefs: refs });
    payload.metadata.reviewMode = { actual: 'direct', engineStatus: 'unavailable', evidenceRefs: [id] };
    const input = {
      task: f.dt, state, handoff: payload, artifacts: f.artifacts,
      resolveContext: (task: typeof f.dt, board: typeof state) => resolveReviewDeliveryContext(board, task, 'dt'),
      resolveTarget: (board: typeof state, task: typeof f.dt) => resolveCurrentReviewTarget(board, task, 'dt'),
    };
    expect(await prepareContractReviewCompletion(input)).toMatchObject({ ok: true });
    state.contracts!.runs.set(id, { ...run, after: { ...run.after, headSha: 'b'.repeat(40) } });
    expect(await prepareContractReviewCompletion(input)).toMatchObject({ ok: false, code: 'invalid-review-references' });
    state.contracts!.runs.set(id, { ...run, taskId: 'another-task' });
    expect(await prepareContractReviewCompletion(input)).toMatchObject({ ok: false, code: 'invalid-review-references' });
    state.contracts!.runs.set(id, run);
    const assessment = state.contracts!.assessments.get('dt-recheck-assessment')!;
    state.contracts!.assessments.set('dt-recheck-stale', {
      ...assessment, id: 'dt-recheck-stale', category: 'stale',
    });
    expect(await prepareContractReviewCompletion(input)).toMatchObject({ ok: false, code: 'current-review-recheck-failed' });
    state.contracts!.assessments.delete('dt-recheck-stale');
    state.contracts!.assessments.set('dt-recheck-failed', {
      ...assessment, id: 'dt-recheck-failed', category: 'true-test-failure',
    });
    expect(await prepareContractReviewCompletion(input)).toMatchObject({ ok: false, code: 'current-review-recheck-failed' });
    state.contracts!.assessments.delete('dt-recheck-failed');
    state.contracts!.assessments.set(assessment.id, {
      ...assessment, evidenceRefs: [{ id: `${id}:stdout`, artifact: { ...run.stdout, complete: false } }],
    });
    expect(await prepareContractReviewCompletion(input)).toMatchObject({ ok: false, code: 'invalid-review-references' });
  });

  it('binds DT rechecks to the additional repository delivery commit', async () => {
    const f = await fixture();
    const state = f.service.snapshotSync();
    const contracts = state.contracts!;
    const primaryPlan = contracts.plans.get(`${f.planRef.id}:${f.planRef.revision}`)!;
    const primaryPolicy = contracts.policies.get(`${f.policyRef.id}:${f.policyRef.revision}`)!;
    const primaryItem = primaryPlan.body.items.find(item => item.method === 'automated')!;
    const repoB = { ...primaryPolicy.body.repo, repoDir: '/repo-b', targetBranch: 'feature/b' };
    const policyBody = { ...primaryPolicy.body, additionalRepos: [repoB] };
    const policyRef = { ...f.policyRef, digest: canonicalDigest(policyBody) };
    contracts.policies.set(`${policyRef.id}:${policyRef.revision}`, { ...primaryPolicy, ref: policyRef, body: policyBody });
    const itemB = { ...primaryItem, id: 'item-b', obligationIds: ['obligation-b'], repoIndex: 1 };
    const planBody = { ...primaryPlan.body, policyRef, items: [...primaryPlan.body.items, itemB] };
    const planRef = { ...f.planRef, digest: canonicalDigest(planBody) };
    contracts.plans.set(`${planRef.id}:${planRef.revision}`, { ...primaryPlan, ref: planRef, body: planBody });
    contracts.active.set(f.chainId, { policyRef, planRef });
    const approval = contracts.approvals.get('approval-a')!;
    const updatedApproval = { ...approval, candidateDigest: policyRef.digest };
    contracts.approvals.set(approval.id, updatedApproval);
    contracts.consumedApprovals.set(approval.id, canonicalDigest(updatedApproval));

    const runA = [...contracts.runs.values()].find(run => run.origin === 'd-gate' && run.itemId === primaryItem.id)!;
    contracts.runs.set(runA.id, { ...runA, policyRef, planRef });
    const assessmentA = [...contracts.assessments.values()].find(value => value.runId === runA.id)!;
    const commitA = runA.before.headSha!;
    const commitB = 'b'.repeat(40);
    const codeB = { ...runA.after, repo: repoB, worktreeDir: '/repo-b-wt', branch: 'feature/b', headSha: commitB };
    codeB.inputDigest = codeStateInputDigest(codeB);
    const runB = { ...runA, id: 'run-b', requestId: 'request-b', itemId: itemB.id,
      obligationIds: itemB.obligationIds, policyRef, planRef, cwd: '/repo-b-wt', before: codeB, after: codeB };
    contracts.runs.set(runB.id, runB);
    contracts.assessments.set('assessment-b', { ...assessmentA, id: 'assessment-b', runId: runB.id });
    const handoff = state.handoffs.get(f.d.id)!;
    state.handoffs.set(f.d.id, { ...handoff, metadata: {
      ...handoff.metadata,
      additional_deliveries: [{ repo: repoB.repoDir, commit_hash: commitB, worktree_dir: '/repo-b-wt', branch: 'feature/b' }],
    } });

    const target = { kind: 'delivery' as const, taskId: f.d.id, policyRef, planRef, codeDigest: commitA };
    expect(resolveCurrentReviewTarget(state, f.dt, 'dt')).toMatchObject({ target });
    const recheck = { ...runB, id: 'dt-recheck-b', taskId: f.dt.id,
      sessionId: f.dt.sessionId, origin: 'dt-recheck' as const };
    contracts.runs.set(recheck.id, recheck);
    contracts.assessments.set('assessment-recheck-b', { ...assessmentA, id: 'assessment-recheck-b',
      runId: recheck.id, authorSessionId: f.dt.sessionId, producer: 'system-adapter' });
    const payload = f.accepted({ target,
      evidenceRefs: [`run:${runA.id}`, `run:${runB.id}`, `run:${recheck.id}`] });
    Object.assign(payload.metadata, { additional_repo_reviews: [{
      repo: repoB.repoDir, commit_hash: commitB, branch: 'feature/b', worktree_dir: '/repo-b-wt', verified: true,
    }] });
    const input = {
      task: f.dt, state, handoff: payload, artifacts: f.artifacts,
      resolveContext: (task: typeof f.dt, board: typeof state) => resolveReviewDeliveryContext(board, task, 'dt'),
      resolveTarget: (board: typeof state, task: typeof f.dt) => resolveCurrentReviewTarget(board, task, 'dt'),
    };
    expect(await prepareContractReviewCompletion(input)).toMatchObject({ ok: true });
    contracts.runs.set(recheck.id, { ...recheck, after: { ...codeB, headSha: 'c'.repeat(40) } });
    expect(await prepareContractReviewCompletion(input)).toMatchObject({
      ok: false, code: 'invalid-review-references',
    });
  });

  it('accepts a command-completed DT recheck when the adopted item declares a command verification', async () => {
    const f = await fixture();
    const state = f.service.snapshotSync();
    const contracts = state.contracts!;
    const plan = contracts.plans.get(`${f.planRef.id}:${f.planRef.revision}`)!;
    const automated = plan.body.items.find(item => item.method === 'automated')!;
    const body = { ...plan.body, items: plan.body.items.map(item => item.id === automated.id
      ? { ...item, verificationType: 'command' as const } : item) };
    const planRef = { ...plan.ref, digest: canonicalDigest(body) };
    contracts.plans.set(`${planRef.id}:${planRef.revision}`, { ...plan, ref: planRef, body });
    contracts.active.set(f.chainId, { policyRef: f.policyRef, planRef });
    const source = [...contracts.runs.values()].find(run => run.origin === 'd-gate')!;
    contracts.runs.set(source.id, { ...source, planRef });
    const assessment = [...contracts.assessments.values()].find(value => value.runId === source.id)!;
    contracts.assessments.set(assessment.id, { ...assessment, category: 'command-completed', caseCount: null });
    const id = 'dt-recheck-command';
    const run = { ...source, id, planRef, taskId: f.dt.id, sessionId: f.dt.sessionId, origin: 'dt-recheck' as const };
    contracts.runs.set(id, run);
    contracts.assessments.set('dt-recheck-command-assessment', {
      id: 'dt-recheck-command-assessment', runId: id, category: 'command-completed', producer: 'system-adapter',
      failureObligationIds: [], authorTaskId: null, authorSessionId: f.dt.sessionId,
      caseCount: null, observedFiles: [], explanation: 'The declared command exited zero.',
      evidenceRefs: [{ id: `${id}:stdout`, artifact: run.stdout }, { id: `${id}:stderr`, artifact: run.stderr }],
    });
    const payload = f.accepted({
      target: {
        kind: 'delivery' as const, taskId: f.d.id, policyRef: f.policyRef, planRef,
        codeDigest: source.after.headSha!,
      },
      evidenceRefs: [`run:${source.id}`, `run:${id}`],
    });
    payload.metadata.reviewMode = { actual: 'direct', engineStatus: 'unavailable', evidenceRefs: [`run:${id}`] };
    const missing = f.accepted({ target: payload.metadata.review_evidence.target, evidenceRefs: ['run:' + id] });
    expect(checkReviewReferenceIndex({ task: f.dt, state, handoff: missing, context: resolveReviewDeliveryContext(state, f.dt, 'dt') }))
      .toMatchObject({ ok: false, code: 'command-review-evidence-missing', nextAction: expect.stringContaining('run:' + source.id) });
    const input = {
      task: f.dt, state, handoff: payload, artifacts: f.artifacts,
      resolveContext: (task: typeof f.dt, board: typeof state) => resolveReviewDeliveryContext(board, task, 'dt'),
      resolveTarget: (board: typeof state, task: typeof f.dt) => resolveCurrentReviewTarget(board, task, 'dt'),
    };
    expect(await prepareContractReviewCompletion(input), JSON.stringify(await prepareContractReviewCompletion(input)))
      .toMatchObject({ ok: true });
  });

  it('uses the target persisted at the current DT attempt when metadata omits it', async () => {
    const f = await fixture({ runtimePhaseReceipts: true, phaseReady: true, claimDt: false });
    const target = { kind: 'task' as const, chainId: f.chainId, taskId: f.dt.id };
    const round = await f.service.openRuntimeRound(target);
    const identity = await f.service.reserveRuntimeAttempt(target, round.id);
    const payload = f.accepted();
    const reviewTarget = payload.metadata.review_evidence.target;
    await f.service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [], reviewTarget,
    });
    const service = new KanbanService(
      new FileEventStore(f.eventDir), undefined, undefined,
      (task, state) => resolveReviewDeliveryContext(state, task, 'dt'),
    );
    service.setContractArtifactStore(f.artifacts);
    service.setReviewCompletionPreflight(async () => null);
    const descriptor = await service.completionDescriptor(f.dt.id, 'dt', { boundTaskId: f.dt.id });
    expect(descriptor['skeleton']).toMatchObject({ review_evidence: expect.not.objectContaining({ target: expect.anything() }) });
    expect(JSON.stringify((descriptor['properties'] as Record<string, unknown>)['review_evidence']))
      .not.toMatch(/"required":\[[^\]]*"target"/);
    const { target: _omitted, ...review } = payload.metadata.review_evidence;
    const handoff = { ...payload, metadata: { ...payload.metadata, review_evidence: review } };
    const preflight = await service.preflightCompletion(f.dt.id, handoff, 'dt', { boundTaskId: f.dt.id });
    expect(preflight.ok).toBe(true);
    await expect(service.completeTask(f.dt.id, handoff, 'dt', { boundTaskId: f.dt.id }))
      .resolves.toMatchObject({ status: 'done' });
    expect(service.snapshotSync().contracts?.reviews.get(f.dt.id)?.target).toEqual(reviewTarget);
    const restarted = new KanbanService(new FileEventStore(f.eventDir));
    const before = await restarted.snapshot();
    const binding = { boundTaskId: f.dt.id };
    await expect(restarted.preflightCompletion(f.dt.id, handoff, 'dt', binding))
      .resolves.toMatchObject({ ok: true, readiness: 'completed' });
    await expect(restarted.completeTask(f.dt.id, handoff, 'dt', binding)).resolves.toMatchObject({ status: 'done' });
    const conflict = { ...review, target: { ...reviewTarget, taskId: 'wrong-delivery' } };
    await expect(restarted.completeTask(f.dt.id, {
      ...handoff, metadata: { ...handoff.metadata, review_evidence: conflict },
    }, 'dt', binding)).rejects.toThrow(/different delivery request/);
    await expect(restarted.completeTask(f.dt.id, handoff, 'dt', { boundTaskId: 'other' })).rejects.toThrow(/permission denied/);
    expect((await restarted.snapshot()).events).toEqual(before.events);
  });

  it('reports citation and pending decision together, then accepts a supported review on the same task', async () => {
    const f = await fixture();
    const opts = { boundTaskId: f.dt.id };
    const pending = f.accepted({ acceptance: 'needs-evidence', verdict: null, evidenceRefs: ['run:unknown'] });
    f.service.setChecklistLifecycleHook(async () => ({ ok: false, reason: 'checklist-review-refs-invalid: run:unknown' }));
    const result = await f.service.preflightCompletion(f.dt.id, pending, 'dt', opts);
    expect(result.errors.map(error => error.path)).toEqual(expect.arrayContaining([
      'metadata.review_evidence.issues[].refs', 'metadata.review_evidence.evidenceRefs', 'metadata.review_evidence.acceptance',
    ]));
    expect(f.service.snapshotSync().tasks.get(f.dt.id)?.status).toBe('running');
    f.service.setChecklistLifecycleHook(async () => null);
    expect((await f.service.preflightCompletion(f.dt.id, f.accepted(), 'dt', opts)).ok).toBe(true);
    await expect(f.service.completeTask(f.dt.id, f.accepted(), 'dt', opts)).resolves.toMatchObject({ status: 'done' });
  });

  it('does not bind a DT review to a different or changed target', async () => {
    const f = await fixture({ runtimePhaseReceipts: true, phaseReady: true, claimDt: false });
    const target = { kind: 'task' as const, chainId: f.chainId, taskId: f.dt.id };
    const round = await f.service.openRuntimeRound(target);
    const identity = await f.service.reserveRuntimeAttempt(target, round.id);
    const payload = f.accepted();
    const reviewTarget = payload.metadata.review_evidence.target;
    await f.service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [], reviewTarget,
    });
    const wrong = f.accepted({ target: { ...reviewTarget, codeDigest: 'd'.repeat(64) } });
    expect((await f.service.preflightCompletion(f.dt.id, wrong, 'dt', { boundTaskId: f.dt.id })).ok).toBe(false);
    await expect(f.service.completeTask(f.dt.id, wrong, 'dt', { boundTaskId: f.dt.id }))
      .rejects.toThrow(/review target/);
    await f.appendRun({ id: 'changed-review-run', digest: canonical('changed-review-target') });
    const { target: _omitted, ...review } = payload.metadata.review_evidence;
    const handoff = { ...payload, metadata: { ...payload.metadata, review_evidence: review } };
    expect((await f.service.preflightCompletion(f.dt.id, handoff, 'dt', { boundTaskId: f.dt.id })).ok).toBe(false);
    await expect(f.service.completeTask(f.dt.id, handoff, 'dt', { boundTaskId: f.dt.id }))
      .rejects.toThrow(/review target/);
    expect(f.service.snapshotSync().events.some(event => event.taskId === f.dt.id && event.kind === 'task/completed')).toBe(false);
  });

  it('V05 rejects a DT submission when the reviewed input changes after a successful preflight', async () => {
    const f = await fixture({ runtimePhaseReceipts: true, phaseReady: true, claimDt: false });
    const target = { kind: 'task' as const, chainId: f.chainId, taskId: f.dt.id };
    const round = await f.service.openRuntimeRound(target);
    const identity = await f.service.reserveRuntimeAttempt(target, round.id);
    const payload = f.accepted();
    const reviewTarget = payload.metadata.review_evidence.target;
    await f.service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [], reviewTarget,
    });
    f.service.setReviewCompletionPreflight(null);
    const missing = await f.service.preflightCompletion(f.dt.id, payload, 'dt', { boundTaskId: f.dt.id });
    expect(missing.ok).toBe(false);
    expect(missing.errors).toContainEqual(expect.objectContaining({
      actual: 'review-current-input-verification-unavailable', owner: 'system',
    }));
    let inputChanged = false;
    f.service.setReviewCompletionPreflight(async () => inputChanged ? {
      ok: false,
      kind: 'needs-evidence',
      code: 'review-current-input-mismatch',
      paths: ['run', 'inputs'],
      evidenceRefs: [],
      nextAction: 'Re-run the affected verification on the current delivered input, then resubmit on this DT card.',
    } : null);
    const binding = { boundTaskId: f.dt.id };
    const initial = await f.service.preflightCompletion(f.dt.id, payload, 'dt', binding);
    expect(initial.ok).toBe(true);
    expect(f.service.snapshotSync().events.some(event => event.taskId === f.dt.id && event.kind === 'task/completed')).toBe(false);

    inputChanged = true;
    await expect(f.service.completeTask(f.dt.id, payload, 'dt', binding))
      .rejects.toThrow(/review-current-input-mismatch/);
    const afterChange = await f.service.preflightCompletion(f.dt.id, payload, 'dt', binding);
    expect(afterChange.ok).toBe(false);
    expect(afterChange.errors).toEqual(expect.arrayContaining([expect.objectContaining({
      actual: 'review-current-input-mismatch',
      owner: 'system',
      fix: expect.stringContaining('Re-run the affected verification'),
    })]));
    let state = f.service.snapshotSync();
    expect(state.tasks.get(f.dt.id)?.status).toBe('running');
    expect(state.contracts?.reviews.has(f.dt.id)).toBe(false);
    expect(state.events.filter(event => event.taskId === f.dt.id
      && ['contract/review-recorded', 'task/completed'].includes(event.kind))).toHaveLength(0);

    inputChanged = false;
    const revalidated = await f.service.preflightCompletion(f.dt.id, payload, 'dt', binding);
    expect(revalidated.ok).toBe(true);
    await expect(f.service.completeTask(f.dt.id, payload, 'dt', binding))
      .resolves.toMatchObject({ status: 'done' });
    state = f.service.snapshotSync();
    expect(state.contracts?.reviews.get(f.dt.id)).toMatchObject({ reasonKind: 'accepted' });
    expect(state.events.filter(event => event.taskId === f.dt.id && event.kind === 'task/completed')).toHaveLength(1);
  });

  it.each(['accepted', 'accepted-with-approved-gaps'] as const)(
    'persists %s and appends the review before exactly one task completion',
    async acceptance => {
      const f = await fixture();
      const gaps = acceptance === 'accepted-with-approved-gaps' ? ['gap-approved'] : [];
      const reviewMode = {
        actual: 'managed',
        engineStatus: 'completed',
        evidenceRefs: ['run:run-review-1'],
      };

      const payload = f.accepted({ acceptance, gaps });
      payload.metadata.reviewMode = reviewMode;
      await expect(f.service.completeTask(f.dt.id, payload, 'dt', { boundTaskId: f.dt.id }))
        .resolves.toMatchObject({ status: 'done' });

      const state = await f.service.snapshot();
      const events = state.events.filter(event => event.taskId === f.dt.id);
      const recordedAt = events.findIndex(event => event.kind === 'contract/review-recorded');
      const completedAt = events.findIndex(event => event.kind === 'task/completed');
      expect(recordedAt).toBeGreaterThanOrEqual(0);
      expect(completedAt).toBeGreaterThan(recordedAt);
      expect(events.filter(event => event.kind === 'contract/review-recorded')).toHaveLength(1);
      expect(events.filter(event => event.kind === 'task/completed')).toHaveLength(1);

      const record = state.contracts!.reviews.get(f.dt.id)!;
      expect(record.reasonKind).toBe('accepted');
      expect(record.target).toEqual(payload.metadata.review_evidence.target);
      expect(await f.artifacts.readJson(record.result)).toEqual(payload.metadata.review_evidence);
      const completed = events[completedAt]!;
      const eventText = JSON.stringify(completed.payload);
      expect(eventText).not.toContain('giant stdout');
      expect(eventText).not.toContain('sourceSnapshot');
      expect(eventText.length).toBeLessThan(100_000);
    },
  );

  it.each([
    ['rejected', 'fail', 'implementation-failure'],
    ['needs-evidence', null, 'evidence-supplement'],
    ['method-revision-required', null, 'method-revision'],
  ] as const)('classifies %s without producing a fabricated pass', async (acceptance, verdict, reasonKind) => {
    const f = await fixture();
    const payload = f.accepted({
      acceptance,
      verdict,
      evidenceRefs: acceptance === 'needs-evidence' ? [] : ['run:run-review-1'],
      issues: acceptance === 'method-revision-required' ? [{
        severity: 'high',
        title: 'Approved verification method cannot decide the delivered object',
        resolved: false,
        location: 'src/domain/example.ts:12',
        basis: 'target-a',
        problem: 'The accepted verification method cannot decide this approved target.',
        refs: ['target-a'],
      }] : [],
    });
    if (acceptance === 'needs-evidence') {
      delete (payload.metadata as Record<string, unknown>)['reviewMode'];
    } else {
      payload.metadata.reviewMode = {
        actual: 'managed',
        engineStatus: 'completed',
        evidenceRefs: ['run:run-review-1'],
      };
    }

    if (acceptance === 'needs-evidence') {
      const before = f.service.snapshotSync().events.length;
      const check = await f.service.preflightCompletion(f.dt.id, payload, 'dt', { boundTaskId: f.dt.id });
      expect(check).toMatchObject({ ok: false, errors: expect.arrayContaining([expect.objectContaining({
        path: 'metadata.review_evidence.acceptance', actual: 'needs-evidence', owner: 'dt',
      })]) });
      expect(f.service.snapshotSync().events).toHaveLength(before);
      await expect(f.service.completeTask(f.dt.id, payload, 'dt', { boundTaskId: f.dt.id }))
        .rejects.toThrow(/needs-evidence/i);
    } else if (acceptance === 'method-revision-required') {
      // A method revision is a conclusive rejection of the current delivery:
      // the reviewer card completes and the orchestrator routes the method
      // change to the controlled D rework path. It must not park the card.
      await f.service.completeTask(f.dt.id, payload, 'dt', { boundTaskId: f.dt.id });
    } else {
      await f.service.completeTask(f.dt.id, payload, 'dt', { boundTaskId: f.dt.id });
    }
    const state = await f.service.snapshot();
    const record = state.contracts!.reviews.get(f.dt.id);
    expect(countReviewReworks(state.events, f.chainId, 'dt')).toBe(acceptance === 'needs-evidence' ? 0 : 1);
    if (acceptance === 'needs-evidence') {
      expect(record).toBeUndefined();
    } else {
      expect(record?.reasonKind).toBe(reasonKind);
    }
    expect(state.events.filter(event => event.taskId === f.dt.id && event.kind === 'task/completed')).toHaveLength(
      acceptance === 'needs-evidence' ? 0 : 1,
    );

    if (acceptance === 'needs-evidence') {
      expect(state.tasks.get(f.dt.id)?.status).toBe('running');
      expect(state.events.some(event => event.taskId === f.dt.id && event.kind === 'contract/review-recorded')).toBe(false);
      expect(state.tasks.values()).not.toContainEqual(expect.objectContaining({ reworkReviewTaskId: f.dt.id }));
      expect(f.artifacts.putJsonCalls).toBe(1);
      expect(state.events.some(event => event.taskId === f.dt.id && event.kind === 'review/evidence-check')).toBe(false);
      expect(state.events.some(event => event.kind === 'review/failed')).toBe(false);
    }
    if (acceptance === 'method-revision-required') {
      expect(state.tasks.get(f.dt.id)?.status).toBe('done');
      expect(state.events.filter(event => event.taskId === f.dt.id && event.kind === 'contract/review-recorded')).toHaveLength(1);
      expect(state.events.filter(event => event.taskId === f.dt.id && event.kind === 'task/blocked')).toHaveLength(0);
      expect(state.tasks.values()).not.toContainEqual(expect.objectContaining({ reworkReviewTaskId: f.dt.id }));
      expect(record?.reasonKind).not.toBe('implementation-failure');
      expect(state.events.filter(event => event.taskId === f.dt.id && event.kind === 'review/failed')).toHaveLength(1);
      expect(state.events.some(event => event.taskId === f.dt.id && event.kind === 'review/evidence-check')).toBe(false);
    }
  });

  it('keeps conflicting requirements with the decision owner instead of issuing a verdict', async () => {
    const f = await fixture();
    const opts = { boundTaskId: f.dt.id };
    const gap = 'Owner must resolve target-a: retain records versus erase records before DT can decide.';
    const { review_evidence } = f.accepted({ verdict: null, acceptance: 'needs-evidence', evidenceRefs: [] }).metadata;
    const pending = { summary: 'Evidence pending', completedAt: 11, metadata: { review_evidence } };
    const check = await f.service.preflightCompletion(f.dt.id, pending, 'dt', opts);
    expect(check.errors).toContainEqual(expect.objectContaining({ owner: 'dt', fix: expect.stringContaining('kanban_block') }));
    await expect(f.service.blockTask(f.dt.id, gap, 'dt', opts)).resolves.toMatchObject({ status: 'blocked' });
    const state = await f.service.snapshot();
    expect(state.events.filter(e => e.taskId === f.dt.id && e.kind === 'task/blocked').map(e => e.payload))
      .toEqual([expect.objectContaining({ reason: gap })]);
    expect(state.contracts!.reviews.has(f.dt.id)).toBe(false);
    expect(countReviewReworks(state.events, f.chainId, 'dt')).toBe(0);
    expect(state.tasks.get(f.d.id)?.status).toBe('done');
  });

  it('creates one persisted D and DT rework cycle from a rejected DT ReviewResult', async () => {
    const f = await fixture();
    try {
      const payload = f.accepted({
        verdict: 'fail',
        acceptance: 'rejected',
        issues: [{
          severity: 'high',
          title: 'DT found an implementation regression',
          resolved: false,
          location: 'src/example.ts:4',
          basis: 'target-a',
          problem: 'The implementation does not preserve the approved behavior.',
          refs: ['target-a'],
        }],
      });
      const { review_evidence } = f.accepted({ verdict: null, acceptance: 'needs-evidence', evidenceRefs: [] }).metadata;
      const pending = { summary: 'Evidence pending', completedAt: 11, metadata: { review_evidence } };
      await expect(f.service.completeTask(f.dt.id, pending, 'dt', { boundTaskId: f.dt.id }))
        .rejects.toThrow(/needs-evidence/i);
      expect(f.service.snapshotSync().contracts!.reviews.has(f.dt.id)).toBe(false);
      expect(payload.metadata.review_evidence.target).toEqual(pending.metadata.review_evidence.target);
      await f.service.completeTask(f.dt.id, payload, 'dt', { boundTaskId: f.dt.id });
      const failedState = await f.service.snapshot();
      const recorded = failedState.contracts!.reviews.get(f.dt.id)!;
      expect(await f.artifacts.readJson(recorded.result)).toEqual(payload.metadata.review_evidence);
      const outcome = await handleReviewCompletion({
        kanban: f.service,
        configProvider: { getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }) } as never,
      }, f.chainId, {
        chainId: f.chainId,
        phase: 'dt',
        sessionId: `kbn-v-${f.chainId}`,
        waitingOn: 'task/completed',
      }, failedState.tasks.get(f.dt.id)!, failedState);

      expect(outcome).toBe('rework');
      const state = await f.service.snapshot();
      const record = state.contracts!.reviews.get(f.dt.id)!;
      expect(record.reasonKind).toBe('implementation-failure');
      expect(record.target).toMatchObject({ kind: 'delivery', taskId: f.d.id, codeDigest: f.codeDigest });
      expect(countReviewReworks(state.events, f.chainId, 'dt')).toBe(1);
      expect(state.events.filter(event => event.taskId === f.dt.id && event.kind === 'review/failed')).toHaveLength(1);

      const dRework = [...state.tasks.values()].find(task => task.reworkReviewTaskId === f.dt.id)!;
      expect(dRework).toMatchObject({
        chainId: f.chainId,
        assignee: 'd',
        mode: 'execute',
        parents: f.d.parents,
        reworkOfTaskId: f.d.id,
        reworkReviewTaskId: f.dt.id,
        reviewAttempt: 1,
      });
      const dtReview = [...state.tasks.values()].find(task =>
        task.assignee === 'dt' && task.mode === 'review-impl' && task.parents.includes(dRework.id));
      expect(dtReview).toMatchObject({
        parents: [dRework.id],
        reworkOfTaskId: null,
        reviewAttempt: 1,
      });
    } finally {
      await f.dispose();
    }
  });

  it('creates one persisted D and DT rework cycle from a method-revision DT ReviewResult', async () => {
    const f = await fixture();
    try {
      const payload = f.accepted({
        verdict: null,
        acceptance: 'method-revision-required',
        issues: [{
          severity: 'critical',
          title: 'The approved verification method cannot decide this delivery',
          resolved: false,
          location: 'src/example.ts:4',
          basis: 'target-a',
          problem: 'The accepted verification method cannot decide this approved target.',
          refs: ['target-a'],
        }],
      });
      await f.service.completeTask(f.dt.id, payload, 'dt', { boundTaskId: f.dt.id });
      const failedState = await f.service.snapshot();
      expect(failedState.contracts!.reviews.get(f.dt.id)!.reasonKind).toBe('method-revision');
      expect(failedState.tasks.get(f.dt.id)?.status).toBe('done');
      expect(failedState.events.filter(event => event.taskId === f.dt.id && event.kind === 'task/blocked')).toHaveLength(0);

      const outcome = await handleReviewCompletion({
        kanban: f.service,
        configProvider: { getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }) } as never,
      }, f.chainId, {
        chainId: f.chainId,
        phase: 'dt',
        sessionId: `kbn-v-${f.chainId}`,
        waitingOn: 'task/completed',
      }, failedState.tasks.get(f.dt.id)!, failedState);

      expect(outcome).toBe('rework');
      const state = await f.service.snapshot();
      const dRework = [...state.tasks.values()].find(task => task.reworkReviewTaskId === f.dt.id)!;
      expect(dRework).toMatchObject({
        chainId: f.chainId,
        assignee: 'd',
        mode: 'execute',
        reworkOfTaskId: f.d.id,
        reworkReviewTaskId: f.dt.id,
        reviewAttempt: 1,
      });
      expect(dRework.body).toContain('kanban_request_tdd_revision');
      const dtReview = [...state.tasks.values()].find(task =>
        task.assignee === 'dt' && task.mode === 'review-impl' && task.parents.includes(dRework.id));
      expect(dtReview).toBeDefined();
      expect(countReviewReworks(state.events, f.chainId, 'dt')).toBe(1);
    } finally {
      await f.dispose();
    }
  });

  it('requires reviewMode for rejected and method-revision-required outcomes', async () => {
    for (const acceptance of ['rejected', 'method-revision-required'] as const) {
      const f = await fixture();
      const payload = f.accepted({
        acceptance,
        verdict: acceptance === 'rejected' ? 'fail' : null,
      });
      delete (payload.metadata as Record<string, unknown>)['reviewMode'];
      await expect(f.service.completeTask(f.dt.id, payload, 'dt', { boundTaskId: f.dt.id }))
        .rejects.toThrow(/reviewMode/);
      const state = await f.service.snapshot();
      expect(state.tasks.get(f.dt.id)?.status).toBe('running');
      expect(state.contracts!.reviews.has(f.dt.id)).toBe(false);
      expect(state.events.some(event => event.taskId === f.dt.id
        && (event.kind === 'contract/review-recorded' || event.kind === 'task/completed'))).toBe(false);
    }
  });

  it('fails closed without the artifact store before writing any completion events', async () => {
    const f = await fixture({ artifactStore: false });
    const before = f.service.snapshotSync().events.length;
    await expect(f.service.completeTask(f.dt.id, f.accepted(), 'dt', { boundTaskId: f.dt.id }))
      .rejects.toThrow(/review-artifact-store-unavailable/);
    const state = await f.service.snapshot();
    expect(state.tasks.get(f.dt.id)?.status).toBe('running');
    expect(state.events).toHaveLength(before);
    expect(state.events.slice(before).some(event => event.kind === 'contract/review-recorded' || event.kind === 'task/completed')).toBe(false);
  });

  it('does not complete DT when the production input verifier is absent', async () => {
    const f = await fixture();
    const service = new KanbanService(new FileEventStore(f.eventDir), undefined, undefined,
      (task, state) => resolveReviewDeliveryContext(state, task, 'dt'));
    service.setContractArtifactStore(f.artifacts);
    const before = (await service.snapshot()).events.length;
    await expect(service.completeTask(f.dt.id, f.accepted(), 'dt', { boundTaskId: f.dt.id }))
      .rejects.toThrow(/review-current-input-verification-unavailable/);
    expect(service.snapshotSync().events.slice(before).some(event =>
      event.kind === 'contract/review-recorded' || event.kind === 'task/completed')).toBe(false);
  });

  it('fails closed when the D delivery or run evidence is unavailable', async () => {
    const f = await fixture({ completeD: false });
    await expect(f.service.completeTask(f.dt.id, f.accepted(), 'dt', { boundTaskId: f.dt.id }))
      .rejects.toThrow(/delivery-target-unavailable|current-review-target-unavailable/);
    expect(f.service.snapshotSync().events.some(event => event.taskId === f.dt.id && event.kind === 'task/completed')).toBe(false);
    await f.dispose();
    fixtures.splice(fixtures.indexOf(f), 1);

    const ambiguous = await fixture({ completeD: false });
    await ambiguous.appendRun({ id: 'run-review-2', digest: ambiguous.codeState.inputDigest, afterDigest: canonical('different-after') });
    await ambiguous.appendRun({ id: 'run-review-1-stale', digest: canonical('different-after'), afterDigest: canonical('different-after'), assessment: 'stale' });
    await expect(ambiguous.service.completeTask(ambiguous.dt.id, ambiguous.accepted(), 'dt', { boundTaskId: ambiguous.dt.id }))
      .rejects.toThrow(/delivery-code-digest-unavailable|current-review-evidence-unavailable|delivery-target-unavailable|current-review-target-unavailable/);
    expect(ambiguous.service.snapshotSync().events.some(event => event.taskId === ambiguous.dt.id && event.kind === 'task/completed')).toBe(false);
  });

  it('points PT missing targets at the current P plan proposal, never at a future D', async () => {
    const base = contractFixture();
    const dir = join(base.tempDir, 'pt-missing-target');
    const store = new FileEventStore(dir);
    const p = reviewTask({
      id: 'p-missing-target', chainId: base.chainId, assignee: 'p', mode: 'openspec', status: 'done',
    });
    const pt = reviewTask({
      id: 'pt-missing-target', chainId: base.chainId, assignee: 'pt', mode: 'review-plan',
      parents: [p.id], status: 'running',
    });
    await store.append({
      chainId: base.chainId, taskId: null, kind: 'chain/created', author: 'human', at: 1,
      payload: {
        id: base.chainId, title: 'PT missing target', status: 'executing', rootTaskId: p.id,
        specCardId: null, ownerSessionId: 'owner', workspaceDir: base.tempDir,
        checklistContractVersion: null, executionContractVersion: 2, capabilities: null, createdAt: 1,
      },
    });
    await store.append(taskCreatedEvent(p, 2));
    await store.append(taskCreatedEvent(pt, 3));
    const service = new KanbanService(store, undefined, undefined,
      (task, state) => resolveReviewDeliveryContext(state, task, 'pt'));
    service.setContractArtifactStore(new MemoryReviewArtifacts());
    const result = await prepareContractReviewCompletion({
      task: pt, state: service.snapshotSync(),
      handoff: { summary: 'no target', completedAt: 4, metadata: {} },
      artifacts: new MemoryReviewArtifacts(),
      resolveContext: () => null,
      resolveTarget: () => ({ ok: false, paths: ['planRef', 'taskId'] }),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('current-review-target-unavailable');
      expect(result.nextAction).not.toMatch(/\bD\b/);
      expect(result.nextAction).toContain('P plan proposal');
    }
  });

  it('ignores a stale historical run after a later satisfied replacement', async () => {
    const f = await fixture();
    await f.appendRun({
      id: 'run-review-history-stale',
      afterDigest: canonical('historical-stale-code'),
      assessment: 'stale',
    });
    await f.appendRun({ id: 'run-review-replacement' });

    const payload = f.accepted({
      evidenceRefs: ['run:run-review-replacement'],
    });
    payload.metadata.reviewMode = {
      actual: 'managed',
      engineStatus: 'completed',
      evidenceRefs: ['run:run-review-replacement'],
    };
    await f.service.completeTask(f.dt.id, payload, 'dt', { boundTaskId: f.dt.id });
    const state = await f.service.snapshot();
    expect(state.contracts!.reviews.get(f.dt.id)).toMatchObject({
      reasonKind: 'accepted',
      target: {
        taskId: f.d.id,
        codeDigest: f.codeDigest,
      },
    });
    expect(state.events.filter(event => event.taskId === f.dt.id
      && event.kind === 'task/completed')).toHaveLength(1);
  });

  it('accepts duplicate applicable runs only when they share the current digest', async () => {
    const f = await fixture();
    await f.appendRun({ id: 'run-review-duplicate-current' });
    const handoff = f.accepted({ evidenceRefs: ['run:run-review-duplicate-current'] });
    handoff.metadata.reviewMode.evidenceRefs = ['run:run-review-duplicate-current'];
    await f.service.completeTask(f.dt.id, handoff, 'dt', { boundTaskId: f.dt.id });
    expect((await f.service.snapshot()).contracts!.reviews.get(f.dt.id)).toMatchObject({
      reasonKind: 'accepted',
      target: { codeDigest: f.codeDigest },
    });
  });

  it('rejects forged, mutated, and incomplete current CodeState evidence', async () => {
    const cases: Array<{
      name: string;
      prepare: (f: ReviewCompletionFixture) => Promise<void>;
    }> = [
      {
        name: 'forged digest',
        prepare: f => f.appendRun({
          id: 'run-forged',
          before: code => ({ ...code, inputDigest: 'f'.repeat(64) }),
          after: code => ({ ...code, inputDigest: 'f'.repeat(64) }),
        }),
      },
      {
        name: 'mutated after snapshot',
        prepare: f => f.appendRun({
          id: 'run-mutated-after',
          after: code => ({
            ...code,
            headSha: 'd'.repeat(40),
            inputDigest: canonical('mutated-after'),
          }),
        }),
      },
      {
        name: 'incomplete input',
        prepare: f => f.appendRun({
          id: 'run-incomplete',
          before: code => ({ ...code, inputCoverage: 'partial' }),
          after: code => ({ ...code, inputCoverage: 'partial' }),
        }),
      },
    ];

    for (const [index, probe] of cases.entries()) {
      const f = await fixture({ completeD: false });
      try {
        await probe.prepare(f);
      } catch (error) {
        throw new Error(`${index}:${probe.name}: ${String(error)}`);
      }
      await expect(f.service.completeTask(f.dt.id, f.accepted(), 'dt', { boundTaskId: f.dt.id }))
        .rejects.toThrow(/current-review-target-unavailable|current-review-evidence-invalid/);
      const state = await f.service.snapshot();
      expect(state.tasks.get(f.dt.id)?.status).toBe('running');
      expect(state.contracts!.reviews.has(f.dt.id)).toBe(false);
      expect(state.events.some(event => event.taskId === f.dt.id
        && (event.kind === 'contract/review-recorded' || event.kind === 'task/completed'))).toBe(false);
    }
  });

  it('derives the target from the formal d-gate run rather than a red-capture side run', async () => {
    const f = await fixture();
    await f.appendRun({
      id: 'run-red-side',
      afterDigest: canonical('different-red-capture'),
      origin: 'red-capture',
    });
    await f.service.completeTask(f.dt.id, f.accepted(), 'dt', { boundTaskId: f.dt.id });
    const state = await f.service.snapshot();
    const record = state.contracts!.reviews.get(f.dt.id)!;
    expect(record.reasonKind).toBe('accepted');
    expect(record.target).toMatchObject({
      taskId: f.d.id,
      codeDigest: f.codeDigest,
    });
    expect(state.events.filter(event => event.taskId === f.dt.id
      && event.kind === 'task/completed')).toHaveLength(1);
  });

  it('corrects a stale target on the same DT card before the single accepted completion', async () => {
    const f = await fixture();
    const accepted = f.accepted();
    const wrong = f.accepted({
      target: {
        ...accepted.metadata.review_evidence.target,
        taskId: 't_wrong_delivery',
      },
    });
    await expect(f.service.completeTask(f.dt.id, wrong, 'dt', { boundTaskId: f.dt.id }))
      .rejects.toThrow(/current context|target/);
    let state = await f.service.snapshot();
    expect(state.tasks.get(f.dt.id)?.status).toBe('running');
    expect(state.contracts!.reviews.has(f.dt.id)).toBe(false);

    const stale = f.accepted({
      target: {
        ...accepted.metadata.review_evidence.target,
        codeDigest: '0'.repeat(64),
      },
    });
    await expect(f.service.completeTask(f.dt.id, stale, 'dt', { boundTaskId: f.dt.id }))
      .rejects.toThrow(/target-stale|target does not match/);
    state = await f.service.snapshot();
    expect(state.tasks.get(f.dt.id)?.status).toBe('running');
    expect(state.contracts!.reviews.has(f.dt.id)).toBe(false);
    expect(state.events.filter(event => event.taskId === f.dt.id
      && (event.kind === 'contract/review-recorded' || event.kind === 'task/completed'))).toHaveLength(0);

    await f.service.completeTask(f.dt.id, accepted, 'dt', { boundTaskId: f.dt.id });
    state = await f.service.snapshot();
    const recorded = state.events.find(event => event.taskId === f.dt.id
      && event.kind === 'contract/review-recorded')!;
    expect(recorded.payload).not.toHaveProperty('type');
    expect(recorded.payload['review']).toMatchObject({
      reviewTaskId: f.dt.id,
      reasonKind: 'accepted',
      target: accepted.metadata.review_evidence.target,
    });
    expect(state.tasks.get(f.dt.id)?.status).toBe('done');
    expect(state.events.filter(event => event.taskId === f.dt.id
      && event.kind === 'contract/review-recorded')).toHaveLength(1);
    expect(state.events.filter(event => event.taskId === f.dt.id
      && event.kind === 'task/completed')).toHaveLength(1);
  });

  it('preserves an unexpected completion artifact failure without claiming evidence changed or blocking the review', async () => {
    const f = await fixture();
    const originalPut = f.artifacts.putJson.bind(f.artifacts);
    let writes = 0;
    f.artifacts.putJson = async value => {
      writes += 1;
      if (writes === 2) throw new Error('completion-artifact-write-unavailable');
      return originalPut(value);
    };
    await expect(f.service.completeTask(f.dt.id, f.accepted(), 'dt', { boundTaskId: f.dt.id }))
      .rejects.toThrow('completion-artifact-write-unavailable');
    const state = await f.service.snapshot();
    expect(state.tasks.get(f.dt.id)?.status).toBe('running');
    expect(state.events.filter(event => event.taskId === f.dt.id
      && ['task/blocked', 'contract/review-recorded', 'task/completed'].includes(event.kind))).toHaveLength(0);
  });

  it('does not copy raw giant run output into ReviewResult artifact or completion payload', async () => {
    const f = await fixture();
    const giant = 'RAW-OUTPUT-' + 'x'.repeat(120_000);
    f.artifacts.json.set('runs/run-review-1/stdout.log', giant);
    const payload = f.accepted({
      evidenceRefs: ['run:run-review-1'],
      issues: [],
    });
    writeFileSync(join(f.worktreeDir, 'large-output.txt'), giant);
    await f.service.completeTask(f.dt.id, payload, 'dt', { boundTaskId: f.dt.id });
    const state = await f.service.snapshot();
    const record = state.contracts!.reviews.get(f.dt.id)!;
    const result = await f.artifacts.readJson(record.result);
    expect(JSON.stringify(result)).not.toContain(giant);
    expect(JSON.stringify(state.events.find(event => event.taskId === f.dt.id && event.kind === 'task/completed')!.payload))
      .not.toContain(giant);
  });

  it('rejects D-only evidence on both initial DT submission and receipt replay', async () => {
    const review = await fixture();
    const payload = review.accepted();
    const submit = (greenRunRef: string) => review.service.completeTask(review.dt.id, {
      ...payload, metadata: { ...payload.metadata, tdd: { items: [{ greenRunRef }] } },
    }, 'dt', { boundTaskId: review.dt.id });
    await expect(submit('original')).rejects.toThrow(/delivery.tdd is not allowed/);
    const binding = { boundTaskId: review.dt.id };
    await review.service.completeTask(review.dt.id, payload, 'dt', binding);
    const before = review.service.snapshotSync().events.length;
    await expect(review.service.preflightCompletion(review.dt.id, {
      ...payload, metadata: { ...payload.metadata, tdd: { items: [{ greenRunRef: 'changed' }] } },
    }, 'dt', binding)).rejects.toThrow(/different delivery request/);
    await expect(submit('changed')).rejects.toThrow(/different delivery request/);
    await expect(review.service.completeTask(review.dt.id, payload, 'dt', binding)).resolves.toMatchObject({ status: 'done' });
    expect(review.service.snapshotSync().events).toHaveLength(before);
  });

  it('replays an identical DT completion receipt without a second review record', async () => {
    const f = await fixture();
    const payload = f.accepted();
    await f.service.completeTask(f.dt.id, payload, 'dt', { boundTaskId: f.dt.id });
    const once = await f.service.snapshot();
    await expect(f.service.completeTask(f.dt.id, payload, 'dt', { boundTaskId: f.dt.id }))
      .resolves.toMatchObject({ status: 'done' });
    await expect(f.service.completeTask(f.dt.id, { ...payload, summary: 'different decision' }, 'dt', { boundTaskId: f.dt.id }))
      .rejects.toThrow(/already completed with a different delivery request/);
    const twice = await f.service.snapshot();
    expect(twice.contracts!.reviews.get(f.dt.id)).toEqual(once.contracts!.reviews.get(f.dt.id));
    expect(twice.events.filter(event => event.taskId === f.dt.id && event.kind === 'contract/review-recorded')).toHaveLength(1);
    expect(twice.events.filter(event => event.taskId === f.dt.id && event.kind === 'task/completed')).toHaveLength(1);
  });

  it('exposes the legal review reference values to the DT completion descriptor', async () => {
    const f = await fixture({ runtimePhaseReceipts: true, phaseReady: true, claimDt: false });
    const descriptor = await f.service.completionDescriptor(f.dt.id, 'dt', { boundTaskId: f.dt.id });
    const facts = descriptor['systemFacts'] as Record<string, unknown>;
    const index = facts['reviewReferenceIndex'] as {
      evidenceRefs: string[];
      requirementRefs: string[];
      approvedGapIds: string[];
    } | null;
    // Without the legal values the reviewer can only guess a format, and a
    // rejection gives it nothing to correct itself with.
    expect(index).not.toBeNull();
    expect(index!.requirementRefs.length).toBeGreaterThan(0);
    expect(Array.isArray(index!.evidenceRefs)).toBe(true);
    expect(Array.isArray(index!.approvedGapIds)).toBe(true);
  });

  it('exposes an accepted persisted DT review as the sole V authority for W3', async () => {
    const f = await fixture();
    await f.service.completeTask(f.dt.id, f.accepted(), 'dt', { boundTaskId: f.dt.id });
    const projected = await f.service.snapshot();
    const state = {
      ...projected,
      chains: new Map(projected.chains),
      tasks: new Map(projected.tasks),
      handoffs: new Map(projected.handoffs),
    };
    state.chains.set(f.chainId, {
      ...state.chains.get(f.chainId)!,
      status: 'executing',
    });
    const p = reviewTask({
      id: 'p-before-dt',
      chainId: f.chainId,
      assignee: 'p',
      mode: 'openspec',
      status: 'done',
    });
    state.tasks.set(p.id, p);
    state.handoffs.set(p.id, {
      summary: 'approved delivery plan',
      completedAt: 1,
      metadata: {
        artifacts_path: join(f.worktreeDir, 'plan.md'),
        pt_decision: { needed: false, reason: 'single low-risk package' },
      },
    });
    const w2 = reviewTask({
      id: 'w2-before-dt',
      chainId: f.chainId,
      assignee: 'w',
      mode: 'kb',
      parents: [p.id],
      status: 'done',
    });
    state.tasks.set(w2.id, w2);
    state.handoffs.set(w2.id, {
      summary: 'context synchronized',
      completedAt: 2,
      metadata: { page_path: 'kb/context.md', kb_url: 'kb://context' },
    });
    state.tasks.set(f.d.id, {
      ...state.tasks.get(f.d.id)!,
      parents: [w2.id],
    });
    const dt = state.tasks.get(f.dt.id)!;
    state.tasks.set(dt.id, { ...dt, parents: [f.d.id] });
    state.events.push({
      seq: state.events.length + 1,
      chainId: f.chainId,
      taskId: dt.id,
      kind: 'review/passed',
      payload: { reviewTaskId: dt.id, targetTaskId: f.d.id },
      author: 'system',
      at: 1,
    });
    const cursor: ChainOrchestration = {
      chainId: f.chainId,
      phase: 'dt',
      sessionId: 'kbn-v-' + f.chainId,
      waitingOn: 'task/completed',
    };

    const action = nextContractAction({ board: state, cursor }, f.chainId);
    expect(action).toMatchObject({
      kind: 'coordinate',
      phase: 'dt',
      nextPhase: 'w3',
      reason: 'review-accepted',
    });
    expect(action.cursor).toContain(f.chainId + ':dt:');
  });
});

describe('T11 production PT review completion', () => {
    it.each(['pass', 'fail'] as const)('routes a persisted PT %s result through the real phase action', async verdict => {
    const base = contractFixture();
    const dir = join(base.tempDir, 'pt-production-events');
    const store = new FileEventStore(dir);
    const artifacts = new MemoryReviewArtifacts();
    const p = reviewTask({
      id: 'p-production-plan',
      chainId: base.chainId,
      assignee: 'p',
      mode: 'openspec',
      status: 'done',
    });
    const pt = reviewTask({
      id: 'pt-production-review',
      chainId: base.chainId,
      assignee: 'pt',
      mode: 'review-plan',
      parents: [p.id],
      status: 'todo',
    });
    try {
      await store.append({
        chainId: base.chainId,
        taskId: null,
        kind: 'chain/created',
        author: 'human',
        at: 1,
        payload: {
          id: base.chainId,
          title: 'PT production review',
          status: 'executing',
          rootTaskId: p.id,
          specCardId: null,
          ownerSessionId: 'owner',
          workspaceDir: base.tempDir,
          checklistContractVersion: null,
          executionContractVersion: 2,
          capabilities: null,
          createdAt: 1,
        },
      });
      await store.append(taskCreatedEvent(p, 2));
      await store.append(taskCreatedEvent(pt, 3));
      await store.append({
        chainId: base.chainId,
        taskId: p.id,
        kind: 'task/claimed',
        author: 'system',
        at: 4,
        payload: {},
      });
      await store.append({
        chainId: base.chainId,
        taskId: p.id,
        kind: 'task/completed',
        author: 'p',
        at: 5,
        payload: {
          summary: 'plan proposed',
          metadata: {
            artifacts_path: join(base.tempDir, 'plan.md'),
            pt_decision: { needed: true, reason: 'cross-module plan' },
          },
          completedAt: 5,
        },
      });
      await store.append({
        chainId: base.chainId,
        taskId: null,
        kind: 'contract/policy-approved',
        author: 'system',
        at: 6,
        payload: {
          chainId: base.chainId,
          policy: base.policy,
          approval: base.index.approvals.get('approval-a')!,
        },
      });
      await store.append({
        chainId: base.chainId,
        taskId: p.id,
        kind: 'contract/plan-proposed',
        author: 'system',
        at: 7,
        payload: {
          chainId: base.chainId,
          plan: base.plan,
          producerTaskId: p.id,
        },
      });

      const service = new KanbanService(
        new FileEventStore(dir),
        undefined,
        undefined,
        (review, state) => resolveReviewDeliveryContext(state, review, 'pt'),
      );
      service.setContractArtifactStore(artifacts);
      await service.claimTask(pt.id, 'system');
      const review = {
        target: {
          kind: 'plan',
          taskId: p.id,
          policyRef: base.policy.ref,
          planRef: base.plan.ref,
        },
        verdict,
        evidenceRefs: ['analysis-a'],
        gaps: [],
        issues: verdict === 'fail' ? [{
          severity: 'high',
          title: 'Approved plan target is not covered',
          resolved: false,
          location: 'docs/plan.md:1',
          basis: 'target-a',
          problem: 'The proposed plan omits the required verification for this obligation.',
          refs: ['target-a'],
        }] : [],
      };
      await service.completeTask(pt.id, {
        summary: 'plan accepted',
        completedAt: 7,
        metadata: {
          review_evidence: review,
          reviewPage: 'reviews/pt-production.md',
        },
      }, 'pt', { boundTaskId: pt.id });

      const state = await service.snapshot();
      const recorded = state.events.filter(event =>
        event.taskId === pt.id && event.kind === 'contract/review-recorded');
      const completed = state.events.filter(event =>
        event.taskId === pt.id && event.kind === 'task/completed');
      expect(recorded).toHaveLength(1);
      expect(completed).toHaveLength(1);
      expect(recorded[0]!.seq).toBeLessThan(completed[0]!.seq);
      const contract = state.contracts!.reviews.get(pt.id)!;
      expect(contract).toMatchObject({
        reviewTaskId: pt.id,
        target: review.target,
        reasonKind: verdict === 'pass' ? 'accepted' : 'plan-failure',
      });
      expect(await artifacts.readJson(contract.result)).toEqual(review);
      expect(canonicalDigest(await artifacts.readJson(contract.result)))
        .toBe(contract.result.sha256);
      expect(countReviewReworks(state.events, base.chainId, 'pt')).toBe(verdict === 'fail' ? 1 : 0);

      const actionState = {
        ...state,
        chains: new Map(state.chains),
        tasks: new Map(state.tasks),
        handoffs: new Map(state.handoffs),
      };
      actionState.chains.set(base.chainId, {
        ...actionState.chains.get(base.chainId)!,
        status: 'executing',
      });
      const cursor: ChainOrchestration = {
        chainId: base.chainId,
        phase: 'pt',
        sessionId: 'kbn-v-' + base.chainId,
        waitingOn: 'task/completed',
      };
      if (verdict === 'fail') {
        expect(state.events.some(event => event.taskId === pt.id && event.kind === 'review/failed')).toBe(true);
        expect(nextContractAction({ board: actionState, cursor }, base.chainId)).toMatchObject({
          kind: 'coordinate',
          phase: 'pt',
          reason: 'review-result-materialization-required',
        });
        const recoveryState = { ...state, handoffs: new Map(state.handoffs) };
        const persistedHandoff = recoveryState.handoffs.get(pt.id)!;
        const metadata = { ...persistedHandoff.metadata };
        delete metadata['review_evidence'];
        recoveryState.handoffs.set(pt.id, { ...persistedHandoff, metadata });
        const failedEventCount = state.events.filter(event => event.taskId === pt.id && event.kind === 'review/failed').length;
        const persistedRecord = state.contracts!.reviews.get(pt.id)!;
        const storedResult = await artifacts.readJson(persistedRecord.result) as Record<string, unknown>;
        artifacts.json.set(persistedRecord.result.path, { ...storedResult, gaps: ['tampered'] });
        await expect(handleReviewCompletion({
          kanban: service,
          configProvider: { getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }) } as never,
        }, base.chainId, cursor, recoveryState.tasks.get(pt.id)!, recoveryState)).rejects.toThrow(/corrupt/i);
        expect([...service.snapshotSync().tasks.values()].filter(task => task.reworkReviewTaskId === pt.id)).toHaveLength(0);
        artifacts.json.set(persistedRecord.result.path, storedResult);
        const outcome = await handleReviewCompletion({
          kanban: service,
          configProvider: { getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }) } as never,
        }, base.chainId, cursor, recoveryState.tasks.get(pt.id)!, recoveryState);
        expect(outcome).toBe('rework');
        const retryOutcome = await handleReviewCompletion({
          kanban: service,
          configProvider: { getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }) } as never,
        }, base.chainId, cursor, recoveryState.tasks.get(pt.id)!, recoveryState);
        expect(retryOutcome).toBe('rework');
        const afterRecovery = await service.snapshot();
        const rework = [...afterRecovery.tasks.values()].find(task => task.reworkReviewTaskId === pt.id);
        expect(rework).toMatchObject({
          assignee: 'p',
          mode: 'openspec',
          reworkOfTaskId: p.id,
          reviewAttempt: 1,
        });
        const reReview = [...afterRecovery.tasks.values()].find(task =>
          task.assignee === 'pt' && task.mode === 'review-plan' && task.parents.includes(rework!.id));
        expect(reReview).toMatchObject({ parents: [rework!.id], reworkOfTaskId: null, reviewAttempt: 1 });
        expect([...afterRecovery.tasks.values()].filter(task => task.reworkReviewTaskId === pt.id)).toHaveLength(1);
        expect(afterRecovery.events.filter(event => event.taskId === pt.id && event.kind === 'review/failed')).toHaveLength(failedEventCount);

        const riskKeys = [
          'security-data', 'shared-contract', 'state-concurrency',
          'runtime-impact', 'unit-coupling', 'verification',
        ] as const;
        let currentPlanTask = rework!;
        let currentReviewTask = reReview!;
        for (let round = 1; round <= 3; round++) {
          expect(currentPlanTask.reviewAttempt).toBe(round);
          expect(currentReviewTask.reviewAttempt).toBe(round);
          const planBody = {
            ...base.plan.body,
            items: base.plan.body.items.map(item => ({
              ...item,
              expectedAssertions: [...item.expectedAssertions, `Rework round ${round} checks the approved target`],
            })),
          };
          const planRef = {
            id: `plan-${currentPlanTask.id}`,
            revision: 1,
            digest: canonicalDigest(planBody),
          };
          const artifactsPath = join(base.tempDir, 'openspec', 'changes', `rework-${round}`);
          await service.claimTask(currentPlanTask.id, 'system');
          await service.completeTask(currentPlanTask.id, {
            summary: `P rework ${round} proposed a new plan version`,
            completedAt: Date.now(),
            metadata: {
              artifacts_path: artifactsPath,
              pt_decision: { needed: true, reason: 'The rework still affects the shared contract.' },
              checklist_contract: {
                checklistContractVersion: 1,
                artifactsPath,
                tasksPath: join(artifactsPath, 'tasks.md'),
              },
              execution_plan: planBody,
              pt_risk: {
                policyRef: base.policy.ref,
                planRef,
                items: riskKeys.map(key => ({
                  key,
                  status: key === 'shared-contract' ? 'hit' as const : 'clear' as const,
                  materialUnknown: false,
                  basisRefs: ['analysis-a'],
                  reason: key === 'shared-contract'
                    ? 'The approved shared contract changes across packages.'
                    : `The ${key} risk was checked against the revised plan.`,
                })),
                lowRisk: {
                  goalClear: true,
                  localized: false,
                  noSharedImpact: false,
                  verificationSufficient: true,
                  noImportantUnknown: true,
                  reason: 'The plan changes a shared contract and requires PT review.',
                },
              },
            },
          }, 'p', { boundTaskId: currentPlanTask.id });

          await service.claimTask(currentReviewTask.id, 'system');
          const roundReview = {
            target: { kind: 'plan' as const, taskId: currentPlanTask.id, policyRef: base.policy.ref, planRef },
            verdict: 'fail' as const,
            evidenceRefs: ['analysis-a'],
            gaps: [],
            issues: [{
              severity: 'high' as const,
              title: `Shared contract omission in round ${round}`,
              resolved: false,
              location: 'docs/plan.md:1',
              basis: 'target-a',
              problem: 'The revised plan still lacks required shared-contract verification.',
              refs: ['target-a'],
            }],
          };
          await service.completeTask(currentReviewTask.id, {
            summary: `PT rework round ${round} still fails`,
            completedAt: Date.now(),
            metadata: { review_evidence: roundReview, reviewPage: `reviews/pt-round-${round}.md` },
          }, 'pt', { boundTaskId: currentReviewTask.id });

          const roundState = await service.snapshot();
          expect(countReviewReworks(roundState.events, base.chainId, 'pt')).toBe(round + 1);
          const roundOutcome = await handleReviewCompletion({
            kanban: service,
            configProvider: { getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }) } as never,
          }, base.chainId, cursor, roundState.tasks.get(currentReviewTask.id)!, roundState);
          if (round < 3) {
            expect(roundOutcome).toBe('rework');
            const nextState = await service.snapshot();
            currentPlanTask = [...nextState.tasks.values()].find(task => task.reworkReviewTaskId === currentReviewTask.id)!;
            currentReviewTask = [...nextState.tasks.values()].find(task =>
              task.assignee === 'pt' && task.mode === 'review-plan' && task.parents.includes(currentPlanTask.id))!;
          } else {
            expect(roundOutcome).toBe('gave-up');
            const finalState = await service.snapshot();
            expect(finalState.events.some(event => event.taskId === currentReviewTask.id && event.kind === 'review/gave-up')).toBe(true);
            expect([...finalState.tasks.values()].filter(task => task.reworkReviewTaskId === currentReviewTask.id)).toHaveLength(0);
          }
        }
        const roundFinalState = await service.snapshot();
        expect([...roundFinalState.tasks.values()].filter(task =>
          task.assignee === 'p' && task.reworkReviewTaskId)).toHaveLength(3);
        expect(countReviewReworks(roundFinalState.events, base.chainId, 'pt')).toBe(3);
        return;
      }
      expect(nextContractAction({ board: actionState, cursor }, base.chainId)).toMatchObject({
        kind: 'coordinate',
        phase: 'pt',
        reason: 'review-accepted',
      });
      expect(state.contracts!.active.get(base.chainId)?.planRef).toEqual(base.plan.ref);
      expect(state.events.filter(event => event.kind === 'contract/plan-adopted')).toHaveLength(1);
      expect(state.events.filter(event =>
        event.taskId === pt.id && event.kind === 'review/passed')).toHaveLength(1);
    } finally {
      await base.dispose();
    }
  });
});

function canonical(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(value))
    .digest('hex');
}
