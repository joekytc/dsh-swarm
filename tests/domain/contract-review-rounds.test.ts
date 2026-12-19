import { describe, expect, it } from 'vitest';
import * as phaseModel from '../../src/dispatcher/phase-model.js';
import { emptyContractIndex } from '../../src/domain/contract-projection.js';
import type { ContractReviewRecord } from '../../src/domain/execution-contract.js';
import { validateContractReviewResult } from '../../src/domain/review-evidence.js';
import type { BoardState, KanbanEvent } from '../../src/domain/types.js';
import type { ChainOrchestration, VPhase } from '../../src/dispatcher/phase-model.js';
import { contractReviewFixture } from '../helpers/contract-review-fixture.js';
import { completedTask, contractReviewEvent, reviewEvent, reviewFailureFacts, reviewFlowFixture, reviewTask, taskCreatedEvent } from '../helpers/contract-review-flow-fixture.js';

type ReviewAction =
  | { kind: 'create'; phase: VPhase; assignee: string; mode: string; parentIds: readonly string[]; cursor: string }
  | { kind: 'wait'; taskId: string | null; cursor: string; reason?: string }
  | { kind: 'coordinate'; phase: VPhase; nextPhase?: VPhase; reason: string; cursor: string };

type ReviewFlowApi = {
  countReviewReworks?: (events: readonly KanbanEvent[], chainId: string, role: 'pt' | 'dt') => number;
  nextContractAction?: (state: { board: BoardState; cursor: ChainOrchestration }, chainId: string) => ReviewAction;
};

const api = phaseModel as unknown as ReviewFlowApi;

function requireCountReviewReworks(): NonNullable<ReviewFlowApi['countReviewReworks']> {
  expect(api.countReviewReworks).toBeTypeOf('function');
  if (!api.countReviewReworks) throw new Error('countReviewReworks is not implemented');
  return api.countReviewReworks;
}

function requireNextContractAction(): NonNullable<ReviewFlowApi['nextContractAction']> {
  expect(api.nextContractAction).toBeTypeOf('function');
  if (!api.nextContractAction) throw new Error('nextContractAction is not implemented');
  return api.nextContractAction;
}

describe('contract review rounds and pure V actions', () => {
  it('keeps a supported new high issue failing after resolved legacy issues', () => {
    const f = contractReviewFixture();
    const candidate = {
      target: f.currentTarget,
      verdict: 'fail',
      acceptance: 'rejected',
      evidenceRefs: ['evidence-source-a'],
      gaps: [],
      issues: [
        { severity: 'high', title: 'Prior issue', resolved: true, legacy: true },
        {
          severity: 'high',
          title: 'New supported regression',
          resolved: false,
          location: 'src/domain/example.ts:12',
          basis: 'obligation-a',
          problem: 'The changed path violates the approved obligation under an empty input.',
          refs: ['obligation-a'],
        },
      ],
    } as const;
    const result = validateContractReviewResult(candidate, f.currentTarget);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.verdict).toBe('fail');
    expect(result.value.issues.filter(issue => !issue.resolved).map(issue => issue.title)).toEqual(['New supported regression']);

    const countReviewReworks = requireCountReviewReworks();
    expect(countReviewReworks(reviewFailureFacts('dt', 'dt-review-a', 'd-a'), 'chain-a', 'dt')).toBe(1);
  });

  it('counts only same-chain reasonKind failures, once per review, with independent PT and DT limits', () => {
    const countReviewReworks = requireCountReviewReworks();
    const pt1 = reviewFailureFacts('pt', 'pt-review-1', 'p-a', 1);
    const pt2 = reviewFailureFacts('pt', 'pt-review-2', 'p-rework-1', 10, { targetReworkOfTaskId: 'p-a', targetRootTaskId: 'p-a' });
    const dt1 = reviewFailureFacts('dt', 'dt-review-1', 'd-a', 20);
    const dt2 = reviewFailureFacts('dt', 'dt-review-2', 'd-rework-1', 30, { targetReworkOfTaskId: 'd-a', targetRootTaskId: 'd-a' });
    const dt3 = reviewFailureFacts('dt', 'dt-review-3', 'd-rework-2', 40, { targetReworkOfTaskId: 'd-a', targetRootTaskId: 'd-a' });
    const events: KanbanEvent[] = [
      ...pt1,
      contractReviewEvent('pt', 'plan-failure', 'pt-review-1', { seq: 50 }), // identical replay, one round
      ...pt2,
      ...dt1,
      ...dt2,
      ...dt3,
      taskCreatedEvent(reviewTask({ id: 'dt-method-revision', assignee: 'dt', mode: 'review-impl', parents: ['d-method'] }), 60),
      taskCreatedEvent(reviewTask({ id: 'd-method', assignee: 'd', mode: 'execute' }), 61),
      contractReviewEvent('dt', 'method-revision', 'dt-method-revision', { seq: 62, targetTaskId: 'd-method' }),
      taskCreatedEvent(reviewTask({ id: 'dt-evidence-supplement', assignee: 'dt', mode: 'review-impl', parents: ['d-evidence'] }), 63),
      taskCreatedEvent(reviewTask({ id: 'd-evidence', assignee: 'd', mode: 'execute' }), 64),
      contractReviewEvent('dt', 'evidence-supplement', 'dt-evidence-supplement', { seq: 65, targetTaskId: 'd-evidence' }),
      taskCreatedEvent(reviewTask({ id: 'dt-runtime-fault', assignee: 'dt', mode: 'review-impl', parents: ['d-runtime'] }), 66),
      taskCreatedEvent(reviewTask({ id: 'd-runtime', assignee: 'd', mode: 'execute' }), 67),
      contractReviewEvent('dt', 'technical-recovery', 'dt-runtime-fault', { seq: 68, targetTaskId: 'd-runtime' }),
      taskCreatedEvent(reviewTask({ id: 'dt-accepted', assignee: 'dt', mode: 'review-impl', parents: ['d-accepted'] }), 69),
      taskCreatedEvent(reviewTask({ id: 'd-accepted', assignee: 'd', mode: 'execute' }), 70),
      reviewEvent('review/passed', 'dt-accepted', 'd-accepted', 71),
      contractReviewEvent('dt', 'accepted', 'dt-accepted', { seq: 72, targetTaskId: 'd-accepted' }),
      ...reviewFailureFacts('pt', 'pt-other-chain', 'p-other-chain', 80, { chainId: 'chain-b' }),
      taskCreatedEvent(reviewTask({ id: 'legacy-dt-review', assignee: 'dt', mode: 'review-impl', parents: ['d-legacy'] }), 90),
      taskCreatedEvent(reviewTask({ id: 'd-legacy', assignee: 'd', mode: 'execute' }), 91),
      reviewEvent('review/failed', 'legacy-dt-review', 'd-legacy', 92),
      {
        seq: 93, chainId: 'chain-a', taskId: 'run-task', kind: 'contract/run-assessed',
        payload: { assessment: { category: 'infrastructure' } }, author: 'system', at: 93,
      },
      {
        seq: 94, chainId: 'chain-a', taskId: 'dt-review-4', kind: 'review/evidence-check',
        payload: { results: [{ state: 'could-not-replay' }] }, author: 'system', at: 94,
      },
      {
        seq: 95, chainId: 'chain-a', taskId: 'dt-review-4', kind: 'task/commented',
        payload: { body: 'format correction requested' }, author: 'system', at: 95,
      },
    ];

    expect(countReviewReworks(events, 'chain-a', 'pt')).toBe(2);
    expect(countReviewReworks(events, 'chain-a', 'dt')).toBe(3);
    expect(countReviewReworks([
      ...events,
      ...reviewFailureFacts('pt', 'pt-review-3', 'p-rework-2', 100, { targetReworkOfTaskId: 'p-a', targetRootTaskId: 'p-a' }),
    ], 'chain-a', 'pt')).toBe(3);
    expect(countReviewReworks([
      ...events,
      ...reviewFailureFacts('pt', 'pt-review-3', 'p-rework-2', 100, { targetReworkOfTaskId: 'p-a', targetRootTaskId: 'p-a' }),
      ...reviewFailureFacts('pt', 'pt-review-4', 'p-rework-3', 110, { targetReworkOfTaskId: 'p-a', targetRootTaskId: 'p-a' }),
    ], 'chain-a', 'pt')).toBe(4);
    expect(countReviewReworks([
      ...events,
      ...reviewFailureFacts('dt', 'dt-review-4', 'd-rework-3', 120, { targetReworkOfTaskId: 'd-a', targetRootTaskId: 'd-a' }),
    ], 'chain-a', 'dt')).toBe(4);
  });

  it('rejects missing target/result, wrong reviewer or target roles, broken task links, and conflicting review records', () => {
    const countReviewReworks = requireCountReviewReworks();
    const valid = reviewFailureFacts('pt', 'pt-review-valid', 'p-valid');
    const taskEvents = valid.filter(event => event.kind === 'task/created' || event.kind === 'review/failed');
    const completeRecord = valid.find(event => event.kind === 'contract/review-recorded')!;
    const withoutTarget = {
      ...completeRecord,
      payload: { chainId: 'chain-a', review: {
        reviewTaskId: 'pt-review-valid', reasonKind: 'plan-failure',
        result: { path: 'review.json', sha256: 'c'.repeat(64), mediaType: 'application/json', complete: true },
      } },
    } satisfies KanbanEvent;
    const withoutResult = {
      ...completeRecord,
      payload: { chainId: 'chain-a', review: {
        reviewTaskId: 'pt-review-valid', reasonKind: 'plan-failure',
        target: { kind: 'plan', taskId: 'p-valid', policyRef: { id: 'p', revision: 1, digest: 'a'.repeat(64) }, planRef: { id: 'p', revision: 1, digest: 'a'.repeat(64) } },
      } },
    } satisfies KanbanEvent;
    const incompleteResult = {
      ...completeRecord,
      payload: { chainId: 'chain-a', review: {
        ...(completeRecord.payload['review'] as Record<string, unknown>),
        result: { path: 'review.json', sha256: 'c'.repeat(64), mediaType: 'application/json', complete: false },
      } },
    } satisfies KanbanEvent;
    expect(countReviewReworks([...taskEvents, withoutTarget], 'chain-a', 'pt')).toBe(0);
    expect(countReviewReworks([...taskEvents, withoutResult], 'chain-a', 'pt')).toBe(0);
    expect(countReviewReworks([...taskEvents, incompleteResult], 'chain-a', 'pt')).toBe(0);

    const wrongReviewer = reviewFailureFacts('pt', 'pt-review-wrong-role', 'p-wrong-role').map(event => {
      if (event.kind !== 'task/created' || event.taskId !== 'pt-review-wrong-role') return event;
      return taskCreatedEvent(reviewTask({ id: event.taskId, assignee: 'dt', mode: 'review-impl', parents: ['p-wrong-role'] }), event.seq);
    });
    expect(countReviewReworks(wrongReviewer, 'chain-a', 'pt')).toBe(0);

    const wrongTargetRole = reviewFailureFacts('pt', 'pt-review-wrong-target', 'p-wrong-target').map(event => {
      if (event.kind !== 'task/created' || event.taskId !== 'p-wrong-target') return event;
      return taskCreatedEvent(reviewTask({ id: event.taskId, assignee: 'd', mode: 'execute' }), event.seq);
    });
    expect(countReviewReworks(wrongTargetRole, 'chain-a', 'pt')).toBe(0);

    const wrongReviewTarget = reviewFailureFacts('pt', 'pt-review-unlinked', 'p-unlinked', 20, { targetRootTaskId: 'different-root' });
    expect(countReviewReworks(wrongReviewTarget, 'chain-a', 'pt')).toBe(0);
    expect(countReviewReworks([completeRecord], 'chain-a', 'pt')).toBe(0); // no reviewer/target task facts or review/failed event

    const conflictingRecord = contractReviewEvent('pt', 'method-revision', 'pt-review-valid', { seq: 50, targetTaskId: 'p-valid' });
    expect(countReviewReworks([...valid, conflictingRecord], 'chain-a', 'pt')).toBe(0);
  });

  it('rejects a reviewer task whose created parent disagrees with the contract target', () => {
    const countReviewReworks = requireCountReviewReworks();
    const reviewTaskId = 'pt-review-parent-mismatch';
    const targetTaskId = 'p-parent-mismatch';
    const events = reviewFailureFacts('pt', reviewTaskId, targetTaskId).map(event => {
      if (event.kind !== 'task/created' || event.taskId !== reviewTaskId) return event;
      return { ...event, payload: { ...event.payload, parents: ['p-other'] } };
    });

    expect(countReviewReworks(events, 'chain-a', 'pt')).toBe(0);
  });

  it('rejects a rework target whose ancestry is missing or has the wrong task role', () => {
    const countReviewReworks = requireCountReviewReworks();
    const missingRootId = 'p-missing-root';
    const missingRoot = reviewFailureFacts('pt', 'pt-review-missing-root', 'p-rework-missing-root', 40, {
      targetReworkOfTaskId: missingRootId,
      targetRootTaskId: missingRootId,
    }).filter(event => event.kind !== 'task/created' || event.taskId !== missingRootId);
    expect(countReviewReworks(missingRoot, 'chain-a', 'pt')).toBe(0);

    const wrongRoleRootId = 'p-root-wrong-role';
    const wrongRoleRoot = reviewFailureFacts('pt', 'pt-review-wrong-root-role', 'p-rework-wrong-root-role', 50, {
      targetReworkOfTaskId: wrongRoleRootId,
      targetRootTaskId: wrongRoleRootId,
    }).map(event => {
      if (event.kind !== 'task/created' || event.taskId !== wrongRoleRootId) return event;
      return { ...event, payload: { ...event.payload, assignee: 'd', mode: 'execute' } };
    });
    expect(countReviewReworks(wrongRoleRoot, 'chain-a', 'pt')).toBe(0);
  });

  it('returns one create/wait/coordination action and waits on an already recorded rework cycle', () => {
    const nextContractAction = requireNextContractAction();
    const f = reviewFlowFixture();
    const p = completedTask('p-a', 'p', 'openspec');
    f.addTask(p);
    f.addHandoff(p.id, { pt_decision: { needed: true, reason: 'cross-module change' } });
    f.setCursor('pt');

    const create = nextContractAction({ board: f.state, cursor: f.cursor }, f.chainId);
    expect(create).toMatchObject({ kind: 'create', phase: 'pt', assignee: 'pt', mode: 'review-plan', parentIds: ['p-a'] });
    expect(create.cursor).toBeTruthy();

    const firstReview = reviewTask({ id: 'pt-review-1', assignee: 'pt', mode: 'review-plan', status: 'done', parents: ['p-a'] });
    f.addTask(firstReview);
    f.addEvent(reviewEvent('review/failed', firstReview.id, p.id, 2));
    f.addEvent(contractReviewEvent('pt', 'plan-failure', firstReview.id, { seq: 3, targetTaskId: p.id }));
    expect(nextContractAction({ board: f.state, cursor: f.cursor }, f.chainId)).toMatchObject({
      kind: 'coordinate', reason: 'review-result-materialization-required',
    });
    const pRework = reviewTask({ id: 'p-rework-1', assignee: 'p', mode: 'openspec', status: 'done', parents: ['p-a'], reworkOfTaskId: p.id, reworkReviewTaskId: firstReview.id, reviewAttempt: 1 });
    f.addTask(pRework);
    f.addHandoff(pRework.id, { artifacts_path: '/plan.md', pt_decision: { needed: true, reason: 'revised plan' } });

    const waiting = nextContractAction({ board: f.state, cursor: f.cursor }, f.chainId);
    const retry = nextContractAction({ board: f.state, cursor: f.cursor }, f.chainId);
    expect(pRework.status).toBe('done');
    expect(f.state.handoffs.get(pRework.id)?.metadata['pt_decision']).toMatchObject({ needed: true });
    expect([...f.state.tasks.values()].some(task => task.assignee === 'pt' && task.mode === 'review-plan'
      && task.parents.includes(pRework.id))).toBe(false);
    expect(waiting).toMatchObject({ kind: 'wait', taskId: pRework.id, reason: 'rework-cycle-already-recorded' });
    expect(retry).toEqual(waiting);
  });

  it('preserves P/PT, W2/D/DT/W3 ordering and never skips DT before W3', () => {
    const nextContractAction = requireNextContractAction();
    const f = reviewFlowFixture();
    const p = completedTask('p-a', 'p', 'openspec');
    f.addTask(p);
    f.addHandoff(p.id, { pt_decision: { needed: false, reason: 'single low-risk package' } });

    f.setCursor('p');
    expect(nextContractAction({ board: f.state, cursor: f.cursor }, f.chainId)).toMatchObject({ kind: 'coordinate', nextPhase: 'w2' });
    f.setCursor('w2');
    expect(nextContractAction({ board: f.state, cursor: f.cursor }, f.chainId)).toMatchObject({ kind: 'create', phase: 'w2', assignee: 'w', mode: 'kb', parentIds: ['p-a'] });

    const w2 = completedTask('w2-a', 'w', 'kb', { parents: ['p-a'] });
    f.addTask(w2);
    f.setCursor('w2');
    expect(nextContractAction({ board: f.state, cursor: f.cursor }, f.chainId)).toMatchObject({ kind: 'coordinate', nextPhase: 'd' });
    f.setCursor('d');
    expect(nextContractAction({ board: f.state, cursor: f.cursor }, f.chainId)).toMatchObject({ kind: 'create', phase: 'd', assignee: 'd', mode: 'execute', parentIds: ['w2-a'] });

    const d = completedTask('d-a', 'd', 'execute', { parents: ['w2-a'] });
    f.addTask(d);
    f.setCursor('d');
    expect(nextContractAction({ board: f.state, cursor: f.cursor }, f.chainId)).toMatchObject({ kind: 'coordinate', nextPhase: 'dt' });
    f.setCursor('w3');
    expect(nextContractAction({ board: f.state, cursor: f.cursor }, f.chainId)).toMatchObject({ kind: 'wait', reason: 'dt-approval-required' });

    f.setCursor('dt');
    expect(nextContractAction({ board: f.state, cursor: f.cursor }, f.chainId)).toMatchObject({ kind: 'create', phase: 'dt', assignee: 'dt', mode: 'review-impl', parentIds: ['d-a'] });
    const dt = reviewTask({ id: 'dt-a', assignee: 'dt', mode: 'review-impl', status: 'done', parents: ['d-a'] });
    f.addTask(dt);
    f.addEvent(reviewEvent('review/passed', dt.id, d.id, 6));
    f.addEvent(contractReviewEvent('dt', 'accepted', dt.id, { seq: 7, targetTaskId: d.id }));
    f.setCursor('dt');
    expect(nextContractAction({ board: f.state, cursor: f.cursor }, f.chainId)).toMatchObject({ kind: 'coordinate', nextPhase: 'w3' });

    f.setCursor('w3');
    expect(nextContractAction({ board: f.state, cursor: f.cursor }, f.chainId)).toMatchObject({ kind: 'create', phase: 'w3', assignee: 'w', mode: 'kb', parentIds: ['d-a'] });
  });

  it('creates W2 with only the accepted reworked P as its plan parent', () => {
    const nextContractAction = requireNextContractAction();
    const f = reviewFlowFixture();
    const original = completedTask('p-original', 'p', 'openspec');
    const rework = completedTask('p-rework', 'p', 'openspec', {
      parents: [original.id], reworkOfTaskId: original.id, reworkReviewTaskId: 'pt-first',
    });
    f.addTask(original);
    f.addHandoff(original.id, { pt_decision: { needed: true, reason: 'initial review' } });
    const first = completedTask('pt-first', 'pt', 'review-plan', { parents: [original.id] });
    f.addTask(first);
    const contracts = emptyContractIndex();
    f.state.contracts = contracts;
    const accept = (reviewId: string, producerId: string) => {
      f.addEvent(reviewEvent('review/passed', reviewId, original.id, f.state.events.length + 1));
      const event = contractReviewEvent('pt', 'accepted', reviewId, { seq: f.state.events.length + 1, targetTaskId: producerId });
      f.addEvent(event);
      const record = event.payload['review'] as ContractReviewRecord;
      contracts.reviews.set(reviewId, record);
      contracts.active.set(f.chainId, { policyRef: record.target.policyRef, planRef: record.target.planRef });
      return record;
    };
    accept(first.id, original.id);
    f.addTask(rework);
    f.addHandoff(rework.id, { pt_decision: { needed: true, reason: 're-review required' } });
    const action = () => nextContractAction({ board: f.state, cursor: f.cursor }, f.chainId);
    f.setCursor('w2');
    expect(action()).toMatchObject({ kind: 'wait', reason: 'pt-approval-required' });
    f.setCursor('pt');
    expect(action()).not.toHaveProperty('nextPhase');
    const pt = reviewTask({ id: 'pt-recheck', assignee: 'pt', mode: 'review-plan', status: 'done', parents: [rework.id] });
    f.addTask(pt);
    const accepted = accept(pt.id, rework.id);
    f.setCursor('w2');
    const active = contracts.active.get(f.chainId)!;
    contracts.active.set(f.chainId, { ...active, planRef: { ...accepted.target.planRef, revision: 2 } });
    expect(action()).toMatchObject({ kind: 'wait', reason: 'pt-approval-required' });
    contracts.active.set(f.chainId, active);
    contracts.reviews.delete(pt.id);
    expect(action()).toMatchObject({ kind: 'wait', reason: 'pt-approval-required' });
    contracts.reviews.set(pt.id, { ...accepted, target: { ...accepted.target, taskId: original.id } });
    expect(action()).toMatchObject({ kind: 'wait', reason: 'pt-approval-required' });
    contracts.reviews.set(pt.id, accepted);
    f.setCursor('pt');
    expect(action()).toMatchObject({ kind: 'coordinate', nextPhase: 'w2', reason: 'review-accepted' });
    f.setCursor('w2');
    expect(nextContractAction({ board: f.state, cursor: f.cursor }, f.chainId)).toMatchObject({
      kind: 'create', phase: 'w2', parentIds: [rework.id],
    });
    const w2 = completedTask('w2-rework', 'w', 'kb', { parents: [rework.id] });
    f.addTask(w2);
    f.setCursor('d');
    expect(nextContractAction({ board: f.state, cursor: f.cursor }, f.chainId)).toMatchObject({
      kind: 'create', phase: 'd', parentIds: [w2.id],
    });
  });

  it('accepts an identical PT plan review regardless of policyRef key order', () => {
    const nextContractAction = requireNextContractAction();
    const f = reviewFlowFixture();
    const p = completedTask('p-key-order', 'p', 'openspec');
    f.addTask(p);
    f.addHandoff(p.id, { pt_decision: { needed: true, reason: 'review required' } });
    const pt = reviewTask({ id: 'pt-key-order', assignee: 'pt', mode: 'review-plan', status: 'done', parents: [p.id] });
    f.addTask(pt);
    f.addEvent(reviewEvent('review/passed', pt.id, p.id, 20));
    const event = contractReviewEvent('pt', 'accepted', pt.id, { seq: 21, targetTaskId: p.id });
    f.addEvent(event);
    f.setCursor('pt');
    const activePlanRef = { id: 'plan-a', revision: 1, digest: 'a'.repeat(64) };
    f.state.contracts = {
      ...emptyContractIndex(),
      reviews: new Map([[pt.id, event.payload['review'] as ContractReviewRecord]]),
      active: new Map([[f.chainId, {
        policyRef: { digest: activePlanRef.digest, revision: activePlanRef.revision, id: activePlanRef.id },
        planRef: activePlanRef,
      }]]),
    };
    expect(nextContractAction({ board: f.state, cursor: f.cursor }, f.chainId)).toMatchObject({
      kind: 'coordinate', phase: 'pt', nextPhase: 'w2', reason: 'review-accepted',
    });
  });

  it('treats an archived review without a verdict as absent instead of waiting for it', () => {
    const nextContractAction = requireNextContractAction();
    const f = reviewFlowFixture();
    const p = completedTask('p-void-review', 'p', 'openspec');
    f.addTask(p);
    f.addHandoff(p.id, { pt_decision: { needed: true, reason: 'review required' } });
    const voided = reviewTask({ id: 'pt-void', assignee: 'pt', mode: 'review-plan', status: 'archived', parents: [p.id] });
    f.addTask(voided);
    f.setCursor('pt');
    expect(nextContractAction({ board: f.state, cursor: f.cursor }, f.chainId)).toMatchObject({
      kind: 'create', phase: 'pt', assignee: 'pt', mode: 'review-plan', parentIds: [p.id],
    });
  });
});
