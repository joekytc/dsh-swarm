import { afterEach, describe, expect, it } from 'vitest';
import type { BoardState, ReviewIssue, Task } from '../../src/domain/types.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import {
  reviewCompletionFixture,
  type ReviewCompletionFixture,
} from '../helpers/contract-review-completion-fixture.js';
import { selectFinalDParent, w3ParentsWithFinalD } from '../../src/domain/w3-parent-selection.js';
import { nextContractAction } from '../../src/dispatcher/phase-model.js';
import { createDownstreamFixtureTask } from '../helpers/v2-admission-fixture.js';

const fixtures: ReviewCompletionFixture[] = [];
let reviewSequence = 0;

afterEach(async () => {
  while (fixtures.length > 0) await fixtures.pop()!.dispose();
});

async function fixture(): Promise<ReviewCompletionFixture> {
  const value = await reviewCompletionFixture({ phaseReady: true });
  fixtures.push(value);
  return value;
}

async function completePersistedDelivery(
  f: ReviewCompletionFixture,
  delivery: Task,
  existingReviewTaskId?: string,
) {
  const state = f.service.snapshotSync();
  const active = state.contracts!.active.get(f.chainId)!;
  const plan = state.contracts!.plans.get(
    `${active.planRef!.id}:${active.planRef!.revision}`,
  )!;
  const planItems = plan.body.items;
  const automated = plan.body.items.filter(item => item.method === 'automated');
  expect(automated).toHaveLength(1);
  const item = automated[0]!;
  const sequence = ++reviewSequence;
  const commitHash = canonicalDigest(`delivery-${sequence}`);
  const code = { ...f.codeState, worktreeDir: f.worktreeDir, headSha: commitHash };
  const redRunId = await f.appendRedRun(delivery.id, delivery.sessionId, code);
  const runId = `run-w3-selection-${sequence}`;
  const requestId = `request-w3-selection-${sequence}`;
  const assessmentId = `assessment-w3-selection-${sequence}`;

  await f.service.appendContractEvent({
    type: 'contract/run-requested',
    chainId: f.chainId,
    request: {
      request: {
        requestId,
        chainId: f.chainId,
        taskId: delivery.id,
        itemId: item.id,
        origin: 'd-gate',
        expectedPolicyRef: active.policyRef,
        expectedPlanRef: active.planRef!,
        selectedFiles: item.selection.values,
      },
      argv: item.argv,
      cwd: code.worktreeDir,
      command: 'npm test',
      sourceArtifacts: [],
      selectedFiles: item.selection.values,
      environmentRef: code.inputs[0]!,
    },
    before: code,
    requestedAt: sequence,
    effectiveTimeoutMs: 1000,
  }, delivery.id);
  const pending = f.service.snapshotSync().contracts!.pendingRuns.get(requestId)!;
  await f.service.appendContractEvent({
    type: 'contract/run-checkpoint',
    chainId: f.chainId,
    pending: { ...pending, state: 'running' },
  }, delivery.id);
  await f.service.appendContractEvent({
    type: 'contract/run-recorded',
    chainId: f.chainId,
    run: {
      id: runId,
      requestId,
      chainId: f.chainId,
      taskId: delivery.id,
      sessionId: delivery.sessionId,
      policyRef: active.policyRef,
      planRef: active.planRef!,
      itemId: item.id,
      obligationIds: item.obligationIds,
      origin: 'd-gate',
      argv: item.argv,
      cwd: code.worktreeDir,
      before: code,
      after: code,
      startedAt: sequence,
      endedAt: sequence + 1,
      process: {
        exitCode: 0,
        signal: null,
        timedOut: false,
        aborted: false,
        infrastructureError: null,
      },
      stdout: code.inputs[0]!,
      stderr: code.inputs[0]!,
    },
  }, delivery.id);
  await f.service.appendContractEvent({
    type: 'contract/run-assessed',
    chainId: f.chainId,
    assessment: {
      id: assessmentId,
      runId,
      category: 'satisfied',
      producer: 'system-adapter',
      failureObligationIds: [],
      authorTaskId: null,
      authorSessionId: delivery.sessionId,
      caseCount: 1,
      observedFiles: item.selection.values,
      evidenceRefs: [],
      explanation: 'The persisted GREEN run passed the active automated item.',
    },
  }, null);

  // The service still performs the current contract, task, run, assessment and
  // automated-item checks. This adapter only supplies the provider's GREEN verdict.
  f.service.setGateV2Hook(async (task, _handoff, context) => {
    const contracts = f.service.snapshotSync().contracts!;
    const currentRun = contracts.runs.get(runId);
    const assessment = contracts.assessments.get(assessmentId);
    if (!currentRun || currentRun.taskId !== task.id
      || currentRun.chainId !== task.chainId
      || currentRun.origin !== 'd-gate'
      || currentRun.itemId !== item.id
      || currentRun.before.inputDigest !== currentRun.after.inputDigest
      || !assessment || assessment.runId !== runId
      || assessment.category !== 'satisfied'
      || canonicalDigest(context.policyRef) !== canonicalDigest(active.policyRef)
      || canonicalDigest(context.planRef) !== canonicalDigest(active.planRef!)) {
      return {
        run: currentRun ?? null,
        outcome: {
          ok: false,
          kind: 'needs-evidence',
          code: 'w3-selection-run-unavailable',
          paths: ['run'],
          evidenceRefs: [],
          nextAction: 'Persist the current GREEN run and assessment before completing D',
        },
      };
    }
    return {
      run: currentRun,
      outcome: {
        kind: 'ready-for-dt',
        runRefs: [runId],
        semanticUnknowns: [],
        completionGuard: async guard => guard.runRefs.length === 1
          && guard.runRefs[0] === runId,
      },
    };
  });

  await f.service.completeTask(delivery.id, {
    summary: `delivery ${delivery.id} completed`,
    completedAt: sequence + 2,
    metadata: {
      changed_files: item.selection.values,
      commit_hash: commitHash,
      branch: code.branch,
      worktree_dir: f.worktreeDir,
      tdd: {
        items: planItems.map(planned => ({
          itemId: planned.id,
          selectedFiles: planned.selection.values,
          analysisEvidenceRefs: [`analysis:${planned.id}`],
          ...(planned.method === 'automated' ? { redRunRef: redRunId } : {}),
        })),
      },
    },
  }, 'd', { boundTaskId: delivery.id });

  const reviewTask = existingReviewTaskId
    ? f.service.snapshotSync().tasks.get(existingReviewTaskId)!
    : await createDownstreamFixtureTask(f.service, {
        chainId: f.chainId,
        title: `DT accepted review ${sequence}`,
        assignee: 'dt',
        mode: 'review-impl',
        parents: [delivery.id],
      }, 'v');
  await f.service.claimTask(reviewTask.id, 'system');
  const accepted = f.accepted({
    target: {
      kind: 'delivery',
      taskId: delivery.id,
      policyRef: active.policyRef,
      planRef: active.planRef!,
      codeDigest: commitHash,
    },
    evidenceRefs: [`run:${runId}`, assessmentId],
  });
  accepted.metadata.reviewMode = {
    actual: 'managed',
    engineStatus: 'completed',
    evidenceRefs: [`run:${runId}`, assessmentId],
  };
  await f.service.completeTask(reviewTask.id, accepted, 'dt', { boundTaskId: reviewTask.id });
  return { delivery, reviewTask, runId, codeDigest: commitHash };
}

function expectCompletePersistedReview(
  state: BoardState,
  deliveryId: string,
  reviewTaskId: string,
  runId: string,
): void {
  expect(state.tasks.get(deliveryId)?.status).toBe('done');
  expect(state.tasks.get(reviewTaskId)?.status).toBe('done');
  const run = state.contracts!.runs.get(runId);
  expect(run).toMatchObject({
    taskId: deliveryId,
    origin: 'd-gate',
  });
  expect([...state.contracts!.assessments.values()].filter(value =>
    value.runId === runId && value.category === 'satisfied')).toHaveLength(1);
  expect(state.contracts!.reviews.get(reviewTaskId)).toMatchObject({
    reviewTaskId,
    reasonKind: 'accepted',
    target: {
      kind: 'delivery',
      taskId: deliveryId,
      codeDigest: run?.after.headSha,
    },
  });
  expect(state.events.filter(event =>
    event.taskId === reviewTaskId && event.kind === 'contract/review-recorded'))
    .toHaveLength(1);
}

describe('W3 final D selection', () => {
  it('selects the persisted accepted rework D and keeps only that D parent', async () => {
    const f = await fixture();
    const issue: ReviewIssue = {
      severity: 'high',
      title: 'repair required',
      problem: 'The first delivery needs one more implementation pass.',
      location: 'tests/a.test.ts',
      basis: 'target-a',
      refs: ['target-a'],
      resolved: false,
    };
    const rejected = f.accepted({
      acceptance: 'rejected',
      verdict: 'fail',
      evidenceRefs: ['run:run-review-1'],
      issues: [issue],
    });
    rejected.metadata.reviewMode = {
      actual: 'managed',
      engineStatus: 'completed',
      evidenceRefs: ['run:run-review-1'],
    };
    await f.service.completeTask(f.dt.id, rejected, 'dt', { boundTaskId: f.dt.id });

    const cycle = await f.service.createReworkCycle({
      sourceTaskId: f.d.id,
      reviewTaskId: f.dt.id,
      reason: issue.problem!,
      issues: [issue],
      followup: {
        title: 'DT re-review',
        assignee: 'dt',
        mode: 'review-impl',
        body: 'Review the persisted rework delivery.',
      },
    }, 'system');
    expect(cycle).not.toBeNull();
    if (!cycle) return;
    await f.service.claimTask(cycle.rework.id, 'system');
    const completedRework = await completePersistedDelivery(
      f,
      cycle.rework,
      cycle.review.id,
    );

    const state = f.service.snapshotSync();
    const acceptedReviews = [...state.contracts!.reviews.values()].filter(record =>
      record.reasonKind === 'accepted'
      && record.target.kind === 'delivery'
      && record.target.taskId === cycle.rework.id);
    expect(acceptedReviews).toHaveLength(1);
    expectCompletePersistedReview(
      state,
      cycle.rework.id,
      cycle.review.id,
      completedRework.runId,
    );

    const selected = selectFinalDParent(
      state,
      f.chainId,
      [f.d.id, cycle.rework.id],
    );
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;
    expect(selected.finalD.id).toBe(cycle.rework.id);
    const action = nextContractAction({
      board: state,
      cursor: { chainId: f.chainId, phase: 'w3', sessionId: null, waitingOn: null },
    }, f.chainId);
    expect(action).toMatchObject({ kind: 'create', phase: 'w3', parentIds: [cycle.rework.id] });
    expect(w3ParentsWithFinalD(state, f.chainId, [f.d.id, cycle.rework.id]))
      .toEqual({ ok: true, parents: [cycle.rework.id] });
    const request = await f.service.requestChainMerge(f.chainId);
    expect(request.kind).toBe('chain/merge-requested');
    expect(request.payload['dTaskId']).toBe(cycle.rework.id);
  });

  it('does not fail a completed card when the merge request is repeated', async () => {
    const f = await fixture();
    await f.store.append({
      chainId: f.chainId, taskId: null, kind: 'chain/merge-requested', author: 'system', at: Date.now(),
      payload: { dTaskId: f.d.id },
    });
    await f.service.snapshot();
    const recorded = f.service.snapshotSync().events.find(event => event.kind === 'chain/merge-requested');
    expect(recorded).toBeDefined();
    expect(f.service.snapshotSync().chains.get(f.chainId)?.status).toBe('awaiting-merge-confirm');
    // The completion receipt and the automatic closeout both ask for the
    // merge. The second ask must find the recorded request instead of
    // reporting the already completed card as failed.
    const second = await f.service.requestChainMerge(f.chainId);
    expect(second.kind).toBe('chain/merge-requested');
    expect(second.seq).toBe(recorded!.seq);
    expect(f.service.snapshotSync().events.filter(event => event.kind === 'chain/merge-requested')).toHaveLength(1);
  });

  it('fails closed with the no-review reason when no D has accepted delivery evidence', async () => {
    const f = await fixture();
    const state = f.service.snapshotSync();

    const selected = selectFinalDParent(state, f.chainId, [f.d.id]);
    expect(selected).toEqual({
      ok: false,
      reason: 'no D parent has an accepted delivery review',
    });
    expect(w3ParentsWithFinalD(state, f.chainId, [f.d.id])).toEqual({
      ok: false,
      reason: 'no D parent has an accepted delivery review',
    });
  });

  it('fails closed with the ambiguity reason for two complete accepted D/DT pairs', async () => {
    const f = await fixture();
    await f.service.completeTask(
      f.dt.id,
      f.accepted(),
      'dt',
      { boundTaskId: f.dt.id },
    );
    const competing = await createDownstreamFixtureTask(f.service, {
      chainId: f.chainId,
      title: 'Independent competing delivery',
      assignee: 'd',
      mode: 'execute',
      parents: [f.d.id],
    }, 'v');
    await f.service.claimTask(competing.id, 'system');
    const completedCompeting = await completePersistedDelivery(f, competing);

    const state = f.service.snapshotSync();
    const acceptedIds = [...state.contracts!.reviews.values()]
      .filter(record => record.reasonKind === 'accepted' && record.target.kind === 'delivery')
      .map(record => record.target.taskId);
    expect(acceptedIds).toEqual(expect.arrayContaining([f.d.id, completedCompeting.delivery.id]));
    expect(acceptedIds).toHaveLength(2);
    expectCompletePersistedReview(state, f.d.id, f.dt.id, 'run-review-1');
    expectCompletePersistedReview(
      state,
      completedCompeting.delivery.id,
      completedCompeting.reviewTask.id,
      completedCompeting.runId,
    );

    const selected = selectFinalDParent(
      state,
      f.chainId,
      [f.d.id, completedCompeting.delivery.id],
    );
    expect(selected).toEqual({
      ok: false,
      reason: 'multiple D parents have accepted delivery reviews',
    });
    await expect(f.service.requestChainMerge(f.chainId)).rejects.toThrow(/multiple D parents/);
    expect(f.service.snapshotSync().events.some(e => e.kind === 'chain/merge-requested')).toBe(false);
    expect(w3ParentsWithFinalD(
      state,
      f.chainId,
      [f.d.id, completedCompeting.delivery.id],
    )).toEqual({
      ok: false,
      reason: 'multiple D parents have accepted delivery reviews',
    });
  });

  it('refuses ambiguous or inconsistent review projections until the persisted review is restored', async () => {
    const delivery = await fixture();
    await delivery.service.completeTask(delivery.dt.id, delivery.accepted(), 'dt', { boundTaskId: delivery.dt.id });
    const state = delivery.service.snapshotSync();
    const reviews = state.contracts!.reviews;
    const accepted = reviews.get(delivery.dt.id)!;
    const select = () => selectFinalDParent(state, delivery.chainId, [delivery.d.id]);
    reviews.set('duplicate', { ...accepted, reviewTaskId: 'duplicate' });
    expect(select()).toEqual({ ok: false, reason: 'multiple D parents have accepted delivery reviews' });
    reviews.delete('duplicate');
    reviews.set(delivery.dt.id, { ...accepted, result: { ...accepted.result, path: 'other-review.json' } });
    expect(select()).toEqual({ ok: false, reason: 'no D parent has an accepted delivery review' });
    reviews.set(delivery.dt.id, accepted);
    expect(select()).toMatchObject({ ok: true, finalD: { id: delivery.d.id } });
  });

  it('selects the canonical final D when no candidate list is supplied and binds a supplied list to it', async () => {
    const f = await fixture();
    await f.service.completeTask(f.dt.id, f.accepted(), 'dt', { boundTaskId: f.dt.id });
    const state = f.service.snapshotSync();

    expect(selectFinalDParent(state, f.chainId)).toMatchObject({
      ok: true, finalD: { id: f.d.id },
    });
    expect(selectFinalDParent(state, f.chainId, [f.d.id])).toMatchObject({
      ok: true, finalD: { id: f.d.id },
    });
    expect(selectFinalDParent(state, f.chainId, ['unrelated-d'])).toEqual({
      ok: false,
      reason: 'the selected final D is not bound to the requested delivery parents',
    });
  });
});
