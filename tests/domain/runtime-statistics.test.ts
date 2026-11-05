import { describe, expect, it } from 'vitest';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { computeRuntimeStatistics } from '../../src/domain/runtime-statistics.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import type { Chain, KanbanEvent, Task } from '../../src/domain/types.js';
import { applyContractEvent, emptyContractIndex } from '../../src/domain/contract-projection.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import type { ContractReviewRecord } from '../../src/domain/execution-contract.js';
import { emptyRuntimeIndex } from '../../src/domain/runtime-execution.js';

const chainId = 'ch-stats';
const taskId = 't-stats';

async function fixture(adopted: boolean) {
  const dir = `/tmp/dsh-runtime-statistics-${Math.random().toString(36).slice(2)}`;
  const store = new FileEventStore(dir);
  const at = Date.now();
  await store.append({
    chainId, taskId: null, kind: 'chain/created', author: 'system', at,
    payload: {
      id: chainId, title: 'stats', status: 'executing', rootTaskId: taskId,
      specCardId: null, ownerSessionId: 'owner', workspaceDir: dir,
      checklistContractVersion: null, executionContractVersion: 2, capabilities: null, createdAt: at,
    },
  });
  if (adopted) {
    await store.append({
      chainId, taskId: null, kind: 'runtime/adopted', author: 'system', at,
      payload: { version: 1, policySnapshot: DEFAULT_RUNTIME_POLICY },
    });
  }
  await store.append({
    chainId, taskId, kind: 'task/created', author: 'v', at,
    payload: {
      id: taskId, chainId, title: 'D', body: '', assignee: 'd', status: 'todo', mode: 'execute',
      priority: 1, parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [],
      sessionId: 'kbn-t', reworkOfTaskId: null, resumeSessionId: null,
      reviewAttempt: 0, reviewStatus: 'not-required', capabilities: null,
    },
  });
  const service = new KanbanService(store);
  return { store, service, dir };
}

/** Open a round and claim the card so the card may be blocked, interrupted or completed. */
async function startRound(store: FileEventStore<KanbanEvent>, roundId: string): Promise<void> {
  await store.append({
    chainId, taskId, kind: 'runtime/round-opened', author: 'system', at: Date.now(),
    payload: {
      target: { kind: 'task', chainId, taskId },
      roundId, previousRoundId: null, cause: 'initial',
      controlRef: 'initial:' + taskId, policySnapshot: DEFAULT_RUNTIME_POLICY,
    },
  });
  await store.append({ chainId, taskId, kind: 'task/claimed', author: 'system', at: Date.now(), payload: {} });
}

/** Reserve an attempt so the attempt lifecycle may start. */
async function reserveAttempt(
  store: FileEventStore<KanbanEvent>,
  roundId: string,
  attemptId: string,
): Promise<void> {
  await store.append({
    chainId, taskId, kind: 'runtime/attempt-reserved', author: 'system', at: Date.now(),
    payload: {
      identity: { target: { kind: 'task', chainId, taskId }, roundId, attemptId, sessionId: 'sess-1' },
      ordinal: 1, launchRequestId: 'launch-' + attemptId,
    },
  });
}

async function append(store: FileEventStore<KanbanEvent>, event: Omit<KanbanEvent, 'seq'>): Promise<void> {
  await store.append(event);
}

function metricOf(statistics: ReturnType<typeof computeRuntimeStatistics>, id: string) {
  const found = statistics.metrics.find(entry => entry.id === id);
  if (!found) throw new Error('metric missing: ' + id);
  return found;
}

describe('runtime recovery statistics', () => {
  it('never mixes a historical chain into the new protocol scope', async () => {
    const { store, service } = await fixture(false);
    await append(store, { chainId, taskId, kind: 'task/claimed', author: 'system', at: Date.now(), payload: {} });
    await append(store, {
      chainId, taskId, kind: 'task/blocked', author: 'system', at: Date.now(),
      payload: { reason: 'delivery required: missing evidence', category: 'correctable-exhausted', owner: 'agent' },
    });
    const statistics = computeRuntimeStatistics(await service.snapshot(), chainId);
    expect(statistics.scope.v2).toBe(false);
    expect(statistics.metrics).toHaveLength(0);
  });

  it('reports no percentage when the denominator is zero', async () => {
    const { service } = await fixture(true);
    const statistics = computeRuntimeStatistics(await service.snapshot(), chainId);
    const coverage = metricOf(statistics, 'classification-coverage-verified');
    expect(coverage.denominator).toBe(0);
    expect(coverage.percent).toBeNull();
    expect(coverage.numerator).toBe(0);
  });

  it('separates verified and reported classifications and counts the unknown ones', async () => {
    const { store, service } = await fixture(true);
    const target = { kind: 'task' as const, chainId, taskId };
    await startRound(store, 'round-1');
    await reserveAttempt(store, 'round-1', 'attempt-1');
    await append(store, {
      chainId, taskId, kind: 'runtime/attempt-started', author: 'system', at: Date.now(),
      payload: {
        identity: { target, roundId: 'round-1', attemptId: 'attempt-1', sessionId: 'sess-1' },
        turn: 1, step: 1, sessionStartSeq: 1,
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      },
    });
    await append(store, {
      chainId, taskId, kind: 'runtime/interrupted', author: 'system', at: Date.now(),
      payload: {
        id: 'int-1', identity: null, target, code: 'host-interrupted', category: 'environment-unavailable',
        source: 'host', confidence: 'verified', detail: 'socket closed', evidenceRefs: [],
      },
    });
    // The card continues, and only then reports its own correctable failure.
    await append(store, {
      chainId, taskId, kind: 'runtime/continue-requested', author: 'system', at: Date.now(),
      payload: {
        requestId: 'req-1', target, expectedInterruptionId: 'int-1',
        controlRef: 'ctl-1', sourceKind: 'board', qualityScope: [],
      },
    });
    await append(store, {
      chainId, taskId, kind: 'runtime/round-opened', author: 'system', at: Date.now(),
      payload: {
        target, roundId: 'round-2', previousRoundId: 'round-1', cause: 'continue',
        controlRef: 'ctl-1', policySnapshot: DEFAULT_RUNTIME_POLICY,
      },
    });
    await append(store, { chainId, taskId, kind: 'task/claimed', author: 'system', at: Date.now(), payload: {} });
    await append(store, {
      chainId, taskId, kind: 'task/blocked', author: 'role', at: Date.now(),
      payload: {
        reason: 'delivery required: missing evidence',
        category: 'correctable-exhausted', owner: 'agent',
        failureFact: { category: 'correctable-input', source: 'role-report', confidence: 'reported', disposition: 'correctable' },
      },
    });
    const statistics = computeRuntimeStatistics(await service.snapshot(), chainId);
    const verified = metricOf(statistics, 'classification-coverage-verified');
    const reported = metricOf(statistics, 'classification-coverage-reported');
    expect(verified.denominator).toBe(2);
    expect(verified.numerator).toBe(1);
    expect(reported.numerator).toBe(1);
    expect(verified.percent).toBe(50);
  });

  it('counts the suspected false-blocked share as candidates only', async () => {
    const { store, service } = await fixture(true);
    await startRound(store, 'round-1');
    await append(store, {
      chainId, taskId, kind: 'task/blocked', author: 'system', at: Date.now(),
      payload: { reason: 'contract-v2 correctable: missing evidence', category: 'correctable-exhausted', owner: 'agent' },
    });
    await append(store, {
      chainId, taskId, kind: 'task/unblocked', author: 'human', at: Date.now(),
      payload: { reason: 'external fixed' },
    });
    await append(store, {
      chainId, taskId, kind: 'task/blocked', author: 'system', at: Date.now(),
      payload: { reason: 'tdd-plan-review-required: revise', category: 'plan-revision-required', owner: 'human-decision' },
    });
    const statistics = computeRuntimeStatistics(await service.snapshot(), chainId);
    const candidates = metricOf(statistics, 'suspected-false-blocked-candidates');
    expect(candidates.denominator).toBe(2);
    expect(candidates.numerator).toBe(1);
    expect(candidates.id).toContain('candidates');
  });

  it('counts a same-card correction only when the card was formally accepted', async () => {
    const { store, service } = await fixture(true);
    await startRound(store, 'round-1');
    await append(store, {
      chainId, taskId, kind: 'task/completion-rejected', author: 'system', at: Date.now(),
      payload: { reason: 'delivery required: missing evidence' },
    });
    await append(store, {
      chainId, taskId, kind: 'task/completion-rejected', author: 'system', at: Date.now(),
      payload: { reason: 'delivery required: missing evidence' },
    });
    let statistics = computeRuntimeStatistics(await service.snapshot(), chainId);
    expect(metricOf(statistics, 'same-card-correction-rate').numerator).toBe(0);
    expect(metricOf(statistics, 'same-card-correction-rate').denominator).toBe(1);

    await append(store, {
      chainId, taskId, kind: 'task/completed', author: 'system', at: Date.now(),
      payload: { summary: 'done', artifacts: [], next: '', files: [], commands: [] },
    });
    statistics = computeRuntimeStatistics(await service.snapshot(), chainId);
    expect(metricOf(statistics, 'same-card-correction-rate').numerator).toBe(1);
  });

  it('reports the recovery start rate apart from the completion', async () => {
    const { store, service } = await fixture(true);
    const target = { kind: 'task' as const, chainId, taskId };
    await startRound(store, 'round-1');
    await reserveAttempt(store, 'round-1', 'attempt-1');
    await append(store, {
      chainId, taskId, kind: 'runtime/attempt-started', author: 'system', at: Date.now(),
      payload: {
        identity: { target, roundId: 'round-1', attemptId: 'attempt-1', sessionId: 'sess-1' },
        turn: 1, step: 1, sessionStartSeq: 1,
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      },
    });
    await append(store, {
      chainId, taskId, kind: 'runtime/interrupted', author: 'system', at: Date.now(),
      payload: {
        id: 'int-1', identity: null, target, code: 'host-interrupted', category: 'environment-unavailable',
        source: 'host', confidence: 'verified', detail: 'socket closed', evidenceRefs: [],
      },
    });
    await append(store, {
      chainId, taskId, kind: 'runtime/continue-requested', author: 'system', at: Date.now(),
      payload: {
        requestId: 'req-1', target, expectedInterruptionId: 'int-1',
        controlRef: 'ctl-1', sourceKind: 'board', qualityScope: [],
      },
    });
    let statistics = computeRuntimeStatistics(await service.snapshot(), chainId);
    expect(metricOf(statistics, 'recovery-start-rate').denominator).toBe(1);
    expect(metricOf(statistics, 'recovery-start-rate').numerator).toBe(0);

    // The continuation opens the next round, and the next attempt starts there.
    await append(store, {
      chainId, taskId, kind: 'runtime/round-opened', author: 'system', at: Date.now(),
      payload: {
        target, roundId: 'round-2', previousRoundId: 'round-1', cause: 'continue',
        controlRef: 'ctl-1', policySnapshot: DEFAULT_RUNTIME_POLICY,
      },
    });
    await append(store, { chainId, taskId, kind: 'task/claimed', author: 'system', at: Date.now(), payload: {} });
    await reserveAttempt(store, 'round-2', 'attempt-2');
    await append(store, {
      chainId, taskId, kind: 'runtime/attempt-started', author: 'system', at: Date.now(),
      payload: {
        identity: { target, roundId: 'round-2', attemptId: 'attempt-2', sessionId: 'sess-1' },
        turn: 1, step: 1, sessionStartSeq: 1,
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      },
    });
    statistics = computeRuntimeStatistics(await service.snapshot(), chainId);
    expect(metricOf(statistics, 'recovery-start-rate').numerator).toBe(1);
    expect(metricOf(statistics, 'recovery-start-rate').percent).toBe(100);
  });

  it('keeps the review failure rate to the persisted contract review records', async () => {
    // The V2 verdict lives in the persisted contract review record: an
    // accepted review and an implementation failure are quality verdicts,
    // while a technical recovery is not a quality verdict.
    const f = contractFixture();
    let index = applyContractEvent(emptyContractIndex(), {
      type: 'contract/policy-approved', chainId: f.chainId,
      policy: f.policy, approval: f.index.approvals.get('approval-a')!,
    });
    index = applyContractEvent(index, {
      type: 'contract/plan-proposed', chainId: f.chainId, plan: f.plan, producerTaskId: 'p-task',
    });
    index = applyContractEvent(index, {
      type: 'contract/plan-adopted', chainId: f.chainId, planRef: f.plan.ref,
      expectedPolicyRef: f.policy.ref, expectedPlanRef: null, basisRefs: ['pt-pass'],
      budgetSnapshot: { 'obligation-a': 3 },
      obligationBindings: [{ itemId: f.item.id, obligationIds: f.item.obligationIds, basisRefs: ['approved'] }],
    });
    const deliveryReview = (reviewTaskId: string, reasonKind: ContractReviewRecord['reasonKind']) => ({
      reviewTaskId, reasonKind,
      target: {
        kind: 'delivery' as const, taskId: 'd-task',
        policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: 'a'.repeat(64),
      },
      result: { path: 'reviews/x.json', sha256: 'b'.repeat(64), mediaType: 'application/json', complete: true },
    });
    index = applyContractEvent(index, {
      type: 'contract/review-recorded', chainId: f.chainId, review: deliveryReview('dt-1', 'accepted'),
    });
    index = applyContractEvent(index, {
      type: 'contract/review-recorded', chainId: f.chainId, review: deliveryReview('dt-2', 'implementation-failure'),
    });
    index = applyContractEvent(index, {
      type: 'contract/review-recorded', chainId: f.chainId, review: deliveryReview('dt-3', 'technical-recovery'),
    });
    const state = {
      tasks: new Map<string, Task>(),
      specCards: new Map(),
      handoffs: new Map(),
      auditWarnings: new Map(),
      runtime: { ...emptyRuntimeIndex(), adoptedChains: new Map([[f.chainId, DEFAULT_RUNTIME_POLICY]]) },
      events: [],
      contracts: index,
      chains: new Map<string, Chain>([[f.chainId, {
        id: f.chainId, title: 'stats', status: 'executing' as const, rootTaskId: 'd-task',
        specCardId: null, ownerSessionId: 'owner', workspaceDir: f.tempDir,
        checklistContractVersion: null, executionContractVersion: 2 as const,
        capabilities: null, createdAt: 1,
      }]]),
    };
    const statistics = computeRuntimeStatistics(state, f.chainId);
    const rate = metricOf(statistics, 'review-failure-rate');
    expect(rate.denominator).toBe(2);
    expect(rate.numerator).toBe(1);
    expect(rate.percent).toBe(50);
  });
});

  it('reports a pending observation instead of a failure when no result followed', async () => {
    const { store, service } = await fixture(true);
    await startRound(store, 'round-1');
    // A rejection without a later acceptance is pending: its result is not
    // known yet, so it is not counted as a failure either.
    await append(store, {
      chainId, taskId, kind: 'task/completion-rejected', author: 'system', at: Date.now(),
      payload: { reason: 'delivery required: missing evidence' },
    });
    const statistics = computeRuntimeStatistics(await service.snapshot(), chainId);
    const rate = metricOf(statistics, 'same-card-correction-rate');
    expect(rate.numerator).toBe(0);
    expect(rate.denominator).toBe(1);
    expect(rate.pending).toBe(1);
  });

  it('does not count a completion that came before the rejection as a correction', async () => {
    const { store, service } = await fixture(true);
    await startRound(store, 'round-1');
    // The card was accepted first and rejected later: it was not corrected.
    await append(store, {
      chainId, taskId, kind: 'task/completed', author: 'system', at: Date.now(),
      payload: { summary: 'done', metadata: {}, completedAt: Date.now() },
    });
    await append(store, {
      chainId, taskId, kind: 'task/completion-rejected', author: 'system', at: Date.now(),
      payload: { reason: 'delivery required: missing evidence' },
    });
    const statistics = computeRuntimeStatistics(await service.snapshot(), chainId);
    expect(metricOf(statistics, 'same-card-correction-rate').numerator).toBe(0);
  });

  it('reports every metric with its own time range', async () => {
    const { store, service } = await fixture(true);
    await startRound(store, 'round-1');
    await append(store, {
      chainId, taskId, kind: 'task/blocked', author: 'system', at: Date.now(),
      payload: { reason: 'delivery required: missing evidence', category: 'correctable-exhausted', owner: 'agent' },
    });
    const statistics = computeRuntimeStatistics(await service.snapshot(), chainId);
    expect(statistics.metrics.length).toBeGreaterThan(0);
    for (const entry of statistics.metrics) {
      expect(entry.toSeq).toBeGreaterThanOrEqual(entry.fromSeq);
    }
    const blocked = metricOf(statistics, 'suspected-false-blocked-candidates');
    expect(blocked.fromSeq).toBeGreaterThan(0);
    expect(blocked.toSeq).toBeGreaterThanOrEqual(blocked.fromSeq);
  });

  it('counts a re-block after a human disposition and never an interruption as one', async () => {
    const { store, service } = await fixture(true);
    await startRound(store, 'round-1');
    await append(store, {
      chainId, taskId, kind: 'task/blocked', author: 'system', at: Date.now(),
      payload: { reason: 'delivery required: missing evidence', category: 'correctable-exhausted', owner: 'agent' },
    });
    await append(store, {
      chainId, taskId, kind: 'task/unblocked', author: 'human', at: Date.now(),
      payload: { reason: 'the user fixed the evidence' },
    });
    await append(store, { chainId, taskId, kind: 'task/claimed', author: 'system', at: Date.now(), payload: {} });
    await append(store, {
      chainId, taskId, kind: 'task/completed', author: 'system', at: Date.now(),
      payload: { summary: 'done', metadata: {}, completedAt: Date.now() },
    });
    const statistics = computeRuntimeStatistics(await service.snapshot(), chainId);
    // The card was completed after the disposition: it was not re-blocked.
    expect(metricOf(statistics, 'reblocked-after-human-disposition').numerator).toBe(0);
    expect(metricOf(statistics, 'reblocked-after-human-disposition').denominator).toBe(1);
  });

