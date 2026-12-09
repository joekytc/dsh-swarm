import { tddPlanSha256 } from '../../src/domain/tdd-plan.js';
import { afterEach, describe, it, expect } from 'vitest';
import { applyTo, project } from '../../src/domain/projection.js';
import type { KanbanEvent } from '../../src/domain/types.js';
import type { ContractEvent } from '../../src/domain/execution-contract.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { contractFixture } from '../helpers/contract-fixtures.js';

function mk(seq: number, kind: KanbanEvent['kind'], payload: Record<string, unknown>, taskId: string | null = null): KanbanEvent {
  return { seq, chainId: 'ch_1', taskId, kind, payload, author: 'v', at: seq * 1000 };
}

function chainCreatedEvent(chainId: string, executionContractVersion?: unknown, checklistContractVersion?: 1, seq = 0): KanbanEvent {
  const payload: Record<string, unknown> = { id: chainId, title: chainId, ownerSessionId: 'session-a' };
  if (executionContractVersion !== undefined) payload['executionContractVersion'] = executionContractVersion;
  if (checklistContractVersion !== undefined) payload['checklistContractVersion'] = checklistContractVersion;
  return { seq, chainId, taskId: null, kind: 'chain/created', payload, author: 'human', at: seq };
}

function asKanbanEvent(event: ContractEvent, chainId = event.chainId, taskId: string | null = null, seq = 1): KanbanEvent {
  const { type, ...payload } = event;
  return { seq, chainId, taskId, kind: type as KanbanEvent['kind'], payload, author: 'human', at: seq };
}

function initialPolicyEvent(f: ReturnType<typeof contractFixture>): ContractEvent {
  return {
    type: 'contract/policy-approved',
    chainId: f.chainId,
    policy: f.policy,
    approval: f.index.approvals.get('approval-a')!,
  };
}

const publicationSourceRefs = [{ id: 'delivery-a', revision: 1, digest: 'a'.repeat(64) }];
const publicationResult = { path: '/artifacts/page.json', sha256: 'c'.repeat(64), mediaType: 'application/json', complete: true };

function publicationCheckpointEvent(
  chainId: string,
  taskId: string,
  step: 'requested' | 'written' | 'verified',
  requestId = 'publication-request-a',
): Extract<ContractEvent, { type: 'contract/publication-checkpoint' }> {
  return {
    type: 'contract/publication-checkpoint',
    chainId,
    publication: {
      requestId, taskId, phase: 'w2', sourceRefs: publicationSourceRefs,
      pagePath: 'pages/w2.md', contentDigest: 'b'.repeat(64), step,
      result: step === 'requested' ? null : publicationResult,
    },
  };
}

function publicationRecordedEvent(chainId: string, taskId: string): Extract<ContractEvent, { type: 'contract/publication-recorded' }> {
  return {
    type: 'contract/publication-recorded',
    chainId,
    publication: {
      taskId, phase: 'w2', sourceRefs: publicationSourceRefs,
      pagePath: 'pages/w2.md', contentDigest: 'b'.repeat(64), result: publicationResult,
    },
  };
}

function taskCreatedEvent(chainId: string, taskId: string, seq: number): KanbanEvent {
  return {
    seq, chainId, taskId, kind: 'task/created', author: 'v', at: seq,
    payload: { id: taskId, chainId, title: taskId, assignee: 'w', mode: 'kb' },
  };
}

const contractTaskIds = ['task-a', 'task-b', 'task-p', 'task-review', 'task-target', 'task-recovery'];

function contractTasksAndPolicyEvents(f: ReturnType<typeof contractFixture>, taskIds = contractTaskIds): KanbanEvent[] {
  return [
    chainCreatedEvent(f.chainId, 2, undefined, 0),
    ...taskIds.map((taskId, index) => taskCreatedEvent(f.chainId, taskId, index + 1)),
    asKanbanEvent(initialPolicyEvent(f), f.chainId, null, taskIds.length + 1),
  ];
}

function contractStateBeforePlan(f: ReturnType<typeof contractFixture>, taskIds = contractTaskIds) {
  return project(contractTasksAndPolicyEvents(f, taskIds));
}

function adoptedContractState(f: ReturnType<typeof contractFixture>, taskIds = contractTaskIds) {
  const events = contractTasksAndPolicyEvents(f, taskIds);
  events.push(asKanbanEvent({
    type: 'contract/plan-proposed', chainId: f.chainId, plan: f.plan, producerTaskId: 'task-p',
  }, f.chainId, 'task-p', events.length));
  events.push(asKanbanEvent({
    type: 'contract/plan-adopted', chainId: f.chainId, planRef: f.plan.ref,
    expectedPolicyRef: f.policy.ref, expectedPlanRef: null, basisRefs: ['pt-pass'],
    budgetSnapshot: { 'obligation-a': 3 },
    obligationBindings: [{ itemId: f.item.id, obligationIds: f.item.obligationIds, basisRefs: ['pt-pass'] }],
  }, f.chainId, null, events.length));
  return project(events);
}

function revisionRequestRecord(f: ReturnType<typeof contractFixture>, taskId = 'task-a', id = 'candidate-a'):
  Extract<ContractEvent, { type: 'contract/revision-requested' }> {
  const digest = 'd'.repeat(64);
  return {
    type: 'contract/revision-requested', chainId: f.chainId, taskId,
    candidate: {
      id, ref: { id, revision: 1, digest },
      artifact: { path: `${id}.json`, sha256: digest, mediaType: 'application/json', complete: true },
      requestingTaskId: taskId, policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: digest,
    },
    oldRefs: { policyRef: f.policy.ref, planRef: f.plan.ref }, codeDigest: digest,
  };
}

function appendContractRecord(state: ReturnType<typeof project>, event: ContractEvent, taskId: string | null = null) {
  return applyTo(state, asKanbanEvent(event, event.chainId, taskId, state.events.length));
}

function runRequestRecord(f: ReturnType<typeof contractFixture>, taskId = 'task-a'):
  Extract<ContractEvent, { type: 'contract/run-requested' }> {
  return {
    type: 'contract/run-requested', chainId: f.chainId,
    request: {
      request: {
        requestId: f.run.requestId, chainId: f.chainId, taskId, itemId: f.item.id,
        origin: f.run.origin, expectedPolicyRef: f.policy.ref, expectedPlanRef: f.plan.ref, selectedFiles: [],
      },
      argv: f.run.argv, cwd: f.run.cwd, command: 'npm test', sourceArtifacts: [], selectedFiles: [],
      environmentRef: f.run.stdout,
    },
    before: f.code, requestedAt: 1, effectiveTimeoutMs: 1000,
  };
}

function runningContractState(f: ReturnType<typeof contractFixture>) {
  let state = adoptedContractState(f);
  state = appendContractRecord(state, runRequestRecord(f), 'task-a');
  const pending = state.contracts!.pendingRuns.get(f.run.requestId)!;
  state = appendContractRecord(state, {
    type: 'contract/run-checkpoint', chainId: f.chainId, pending: { ...pending, state: 'running' },
  }, 'task-a');
  return state;
}

function recordedRun(f: ReturnType<typeof contractFixture>, exitCode = 0) {
  return { ...f.run, taskId: 'task-a', process: { ...f.run.process, exitCode } };
}

function assessmentRecord(f: ReturnType<typeof contractFixture>, run: ReturnType<typeof recordedRun>, producer: 'agent-analysis' | 'system-adapter' = 'agent-analysis'):
  Extract<ContractEvent, { type: 'contract/run-assessed' }> {
  const isFailure = producer === 'agent-analysis' && run.process.exitCode !== 0;
  return {
    type: 'contract/run-assessed', chainId: f.chainId,
    assessment: {
      id: isFailure ? 'assessment-failure' : producer === 'system-adapter' ? 'assessment-system' : 'assessment-a', runId: run.id,
      category: isFailure ? 'true-test-failure' : 'satisfied', producer,
      failureObligationIds: isFailure ? ['obligation-a'] : [],
      authorTaskId: producer === 'agent-analysis' ? 'task-b' : null,
      authorSessionId: run.sessionId, caseCount: 1, observedFiles: [],
      evidenceRefs: isFailure ? [{ id: 'failure-output', artifact: run.stdout }] : [],
      explanation: 'Reviewed recorded run',
    },
  };
}

function expectProjectionRejectsUnchanged(state: ReturnType<typeof project>, event: KanbanEvent, message: RegExp): void {
  const before = structuredClone(state);
  expect(() => applyTo(state, event)).toThrow(message);
  expect(state).toEqual(before);
}

function amendmentApprovalFlow(f: ReturnType<typeof contractFixture>) {
  const request = revisionRequestRecord(f);
  const beforePolicy = appendContractRecord(adoptedContractState(f), request, 'task-a');
  const candidate = request.candidate;
  const digest = candidate.ref.digest;
  const approval = {
    id: 'amendment-approval', requestId: 'amendment-request', candidateDigest: digest,
    context: { kind: 'amendment' as const, chainId: f.chainId, taskId: 'task-a', policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: digest },
    decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 3,
  };
  const policyBody = { ...f.policy.body, targets: f.policy.body.targets.map(target => ({ ...target, text: `${target.text} amended` })) };
  const policy = {
    ...f.policy,
    ref: { ...f.policy.ref, revision: 2, digest: canonicalDigest(policyBody) },
    body: policyBody, previous: f.policy.ref, sourceRefs: [approval.id],
  };
  const policyApproval: Extract<ContractEvent, { type: 'contract/policy-approved' }> = {
    type: 'contract/policy-approved', chainId: f.chainId, policy, approval,
  };
  const afterPolicy = appendContractRecord(beforePolicy, policyApproval, null);
  const planBody = { ...f.plan.body, policyRef: policy.ref };
  const plan = {
    ...f.plan,
    ref: { ...f.plan.ref, revision: 2, digest: canonicalDigest(planBody) },
    body: planBody, previous: f.plan.ref, sourceRefs: ['amendment-plan-analysis'],
  };
  const planProposal: Extract<ContractEvent, { type: 'contract/plan-proposed' }> = {
    type: 'contract/plan-proposed', chainId: f.chainId, plan, producerTaskId: 'task-p',
  };
  const beforeRevisionApproval = appendContractRecord(afterPolicy, planProposal, 'task-p');
  const revisionApproval: Extract<ContractEvent, { type: 'contract/revision-approved' }> = {
    type: 'contract/revision-approved', chainId: f.chainId, candidateRef: candidate.ref,
    approval, newPolicyRef: policy.ref, newPlanRef: plan.ref,
  };
  return { beforePolicy, policyApproval, afterPolicy, policy, candidate, approval, planProposal, beforeRevisionApproval, revisionApproval };
}

function failureCorrectionApprovalFlow(f: ReturnType<typeof contractFixture>) {
  const run = recordedRun(f, 1);
  let state = appendContractRecord(runningContractState(f), {
    type: 'contract/run-recorded', chainId: f.chainId, run,
  }, 'task-a');
  const assessment = assessmentRecord(f, run);
  state = appendContractRecord(state, assessment, 'task-b');
  const debit: Extract<ContractEvent, { type: 'contract/failure-ledger-recorded' }> = {
    type: 'contract/failure-ledger-recorded', chainId: f.chainId,
    entry: {
      id: 'debit-a', chainId: f.chainId, obligationId: 'obligation-a', runId: run.id,
      action: 'debit', debitId: null, assessmentId: assessment.assessment.id,
      basisRefs: ['failure-output'], correctionApprovalId: null,
    },
  };
  state = appendContractRecord(state, debit, 'task-a');
  const approval = {
    id: 'correction-approval', requestId: 'correction-request', candidateDigest: 'b'.repeat(64),
    context: { kind: 'budget-correction' as const, chainId: f.chainId, obligationId: 'obligation-a', debitIds: ['debit-a'] },
    decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 2,
  };
  const event: Extract<ContractEvent, { type: 'contract/failure-correction-approved' }> = {
    type: 'contract/failure-correction-approved', chainId: f.chainId, approval, debitIds: ['debit-a'],
  };
  return { state, event };
}

describe('projection', () => {
  let fixture: ReturnType<typeof contractFixture> | null = null;
  afterEach(async () => {
    await fixture?.dispose();
    fixture = null;
  });

  it('replays v2 contract events into BoardState without changing checklist version', () => {
    fixture = contractFixture();
    const event = asKanbanEvent(initialPolicyEvent(fixture));
    const state = project([chainCreatedEvent(fixture.chainId, 2, 1), event, event]);

    expect(state.chains.get(fixture.chainId)).toMatchObject({ executionContractVersion: 2, checklistContractVersion: 1 });
    expect(state.contracts?.active.get(fixture.chainId)).toEqual({ policyRef: fixture.policy.ref, planRef: null });
    expect(state.contracts?.approvals.get('approval-a')).toEqual(fixture.index.approvals.get('approval-a'));
  });

  it('keeps missing and null markers legacy and rejects contract events on legacy or unsupported versions', () => {
    fixture = contractFixture();
    const event = asKanbanEvent(initialPolicyEvent(fixture));
    const missing = project([chainCreatedEvent('legacy-missing')]);
    const explicitNull = project([chainCreatedEvent('legacy-null', null)]);
    expect(missing.chains.get('legacy-missing')?.executionContractVersion).toBeNull();
    expect(explicitNull.chains.get('legacy-null')?.executionContractVersion).toBeNull();
    expect(missing.contracts).toBeUndefined();

    for (const marker of [undefined, null]) {
      const chain = chainCreatedEvent(fixture.chainId, marker);
      expect(() => project([chain, event])).toThrow(/executionContractVersion 2/);
    }
    for (const marker of [1, 3, '2']) {
      const chain = chainCreatedEvent(fixture.chainId, marker);
      expect(() => project([chain, event])).toThrow(/unsupported executionContractVersion marker/);
    }
  });

  it('rejects unsupported non-null chain markers before changing BoardState', () => {
    const state = project([chainCreatedEvent('existing-legacy')]);
    const priorEvents = [...state.events];
    const priorChains = new Map(state.chains);
    const unsupportedMarkers: unknown[] = [1, 3, '2', false, {}];

    unsupportedMarkers.forEach((marker, index) => {
      const event = chainCreatedEvent('unsupported-' + index, marker);
      expect(() => applyTo(state, event)).toThrow(/unsupported executionContractVersion marker/);
      expect(state.events).toEqual(priorEvents);
      expect(state.chains).toEqual(priorChains);
      expect(state.chains.has('unsupported-' + index)).toBe(false);
    });
  });

  it('rejects duplicate chain creation without replacing a v2 marker or changing BoardState', () => {
    const state = project([chainCreatedEvent('chain-v2', 2, undefined, 0)]);
    const priorEvents = [...state.events];
    const priorChains = new Map(state.chains);
    const repeatedEvents = [
      chainCreatedEvent('chain-v2', 2, undefined, 1),
      chainCreatedEvent('chain-v2', undefined, undefined, 2),
      chainCreatedEvent('chain-v2', null, undefined, 3),
      chainCreatedEvent('chain-v2', 3, undefined, 4),
    ];

    const outcomes = repeatedEvents.map((event) => {
      try {
        const next = applyTo(state, event);
        return 'accepted marker=' + String(next.chains.get('chain-v2')?.executionContractVersion);
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    });

    expect(outcomes).toEqual(repeatedEvents.map(() => 'projection: duplicate chain/created id chain-v2'));
    expect(state.events).toEqual(priorEvents);
    expect(state.chains).toEqual(priorChains);
  });

  it('rejects a chain/created payload whose identity does not match its event envelope', () => {
    const state = project([chainCreatedEvent('known-chain', 2)]);
    const priorEvents = [...state.events];
    const priorChains = new Map(state.chains);
    const mismatch = {
      ...chainCreatedEvent('event-chain', null, undefined, 1),
      chainId: 'known-chain',
    };

    expect(() => applyTo(state, mismatch)).toThrow(/chain\/created chainId mismatch/);
    expect(state.events).toEqual(priorEvents);
    expect(state.chains).toEqual(priorChains);
  });

  it('rejects orphan and mismatched task/created identities before changing BoardState', () => {
    const state = project([chainCreatedEvent('known-chain')]);
    const priorEvents = [...state.events];
    const priorChains = new Map(state.chains);
    const priorTasks = new Map(state.tasks);
    const orphan = taskCreatedEvent('missing-chain', 'orphan-task', 1);
    const payloadChainMismatch = {
      ...taskCreatedEvent('known-chain', 'payload-mismatch-task', 1),
      payload: { id: 'payload-mismatch-task', chainId: 'other-chain', title: 'task', assignee: 'dt', mode: 'review-impl' },
    };
    const envelopeTaskMismatch = {
      ...taskCreatedEvent('known-chain', 'payload-task', 1),
      taskId: 'other-task',
    };

    expect(() => applyTo(state, orphan)).toThrow(/task\/created references unknown chain/);
    expect(state.events).toEqual(priorEvents);
    expect(state.chains).toEqual(priorChains);
    expect(state.tasks).toEqual(priorTasks);

    expect(() => applyTo(state, payloadChainMismatch)).toThrow(/task\/created chainId mismatch/);
    expect(state.events).toEqual(priorEvents);
    expect(state.chains).toEqual(priorChains);
    expect(state.tasks).toEqual(priorTasks);

    expect(() => applyTo(state, envelopeTaskMismatch)).toThrow(/task\/created taskId mismatch/);
    expect(state.events).toEqual(priorEvents);
    expect(state.chains).toEqual(priorChains);
    expect(state.tasks).toEqual(priorTasks);
  });

  it('rejects duplicate task creation instead of rebinding a v2 task to a legacy chain', () => {
    const state = project([
      chainCreatedEvent('chain-v2', 2, undefined, 0),
      taskCreatedEvent('chain-v2', 'shared-task', 1),
      chainCreatedEvent('chain-legacy', null, undefined, 2),
    ]);
    const priorEvents = [...state.events];
    const priorChains = new Map(state.chains);
    const priorTasks = new Map(state.tasks);
    const rebind = taskCreatedEvent('chain-legacy', 'shared-task', 3);

    let outcome: string;
    try {
      const next = applyTo(state, rebind);
      outcome = 'accepted chainId=' + String(next.tasks.get('shared-task')?.chainId);
    } catch (error) {
      outcome = error instanceof Error ? error.message : String(error);
    }

    expect(outcome).toBe('projection: duplicate task/created id shared-task');
    expect(state.events).toEqual(priorEvents);
    expect(state.chains).toEqual(priorChains);
    expect(state.tasks).toEqual(priorTasks);
    expect(state.tasks.get('shared-task')?.chainId).toBe('chain-v2');
  });

  it('rejects unknown contract kinds, extra payload fields, mismatched chain ids, and cross-chain task envelopes', () => {
    fixture = contractFixture();
    const valid = asKanbanEvent(initialPolicyEvent(fixture));
    const chain = chainCreatedEvent(fixture.chainId, 2);
    const malformed = [
      { ...valid, kind: 'contract/future-event' as KanbanEvent['kind'] },
      { ...valid, payload: { ...valid.payload, unexpected: true } },
      { ...valid, payload: { ...valid.payload, chainId: 'other-chain' } },
    ];

    expect(() => project([chain, malformed[0]!])).toThrow(/Unsupported contract event/);
    expect(() => project([chain, malformed[1]!])).toThrow(/Unexpected contract fields/);
    expect(() => project([chain, malformed[2]!])).toThrow(/contract event chainId mismatch/);

    const otherChain = chainCreatedEvent('other-chain', 2);
    const otherTask = { ...mk(2, 'task/created', { id: 'task-other', chainId: 'other-chain', title: 'D', assignee: 'd', mode: 'execute' }, 'task-other'), chainId: 'other-chain' };
    const wrongTaskEnvelope = { ...valid, taskId: 'task-other' };
    expect(() => project([chain, otherChain, otherTask, wrongTaskEnvelope])).toThrow(/task belongs to a different chain/);
  });

  it('binds producer, revision requester, run, and recovery subjects to existing same-chain envelope tasks', () => {
    fixture = contractFixture();
    const beforePlan = contractStateBeforePlan(fixture);
    const mismatchedPlan = asKanbanEvent({
      type: 'contract/plan-proposed', chainId: fixture.chainId, plan: fixture.plan, producerTaskId: 'task-b',
    }, fixture.chainId, 'task-a', beforePlan.events.length);
    expectProjectionRejectsUnchanged(beforePlan, mismatchedPlan, /plan-proposed event taskId mismatch/);

    const missingProducer = asKanbanEvent({
      type: 'contract/plan-proposed', chainId: fixture.chainId, plan: fixture.plan, producerTaskId: 'missing-task',
    }, fixture.chainId, null, beforePlan.events.length);
    expectProjectionRejectsUnchanged(beforePlan, missingProducer, /unknown contract plan producer task/);

    const adopted = adoptedContractState(fixture);
    const mismatchedRevision = asKanbanEvent(revisionRequestRecord(fixture, 'task-b'), fixture.chainId, 'task-a', adopted.events.length);
    expectProjectionRejectsUnchanged(adopted, mismatchedRevision, /revision-requested event taskId mismatch/);

    const nullRunRequest = asKanbanEvent(runRequestRecord(fixture), fixture.chainId, null, adopted.events.length);
    expectProjectionRejectsUnchanged(adopted, nullRunRequest, /run-requested event taskId mismatch/);

    const requested = appendContractRecord(adopted, runRequestRecord(fixture), 'task-a');
    const pending = requested.contracts!.pendingRuns.get(fixture.run.requestId)!;
    const mismatchedCheckpoint = asKanbanEvent({
      type: 'contract/run-checkpoint', chainId: fixture.chainId, pending: { ...pending, state: 'running' },
    }, fixture.chainId, 'task-b', requested.events.length);
    expectProjectionRejectsUnchanged(requested, mismatchedCheckpoint, /run-checkpoint event taskId mismatch/);

    const running = runningContractState(fixture);
    const mismatchedRun = asKanbanEvent({
      type: 'contract/run-recorded', chainId: fixture.chainId, run: recordedRun(fixture),
    }, fixture.chainId, 'task-b', running.events.length);
    expectProjectionRejectsUnchanged(running, mismatchedRun, /run-recorded event taskId mismatch/);

    const technicalRecovery = {
      type: 'contract/technical-recovery-recorded' as const, chainId: fixture.chainId,
      recovery: {
        rootId: 'root-task', taskId: 'task-a', operation: 'execution' as const,
        attempt: 1, limit: 2, progressDigest: 'e'.repeat(64), state: 'pending' as const,
        basisRefs: ['progress'], lastErrorRef: null,
      },
    };
    const mismatchedRecovery = asKanbanEvent(technicalRecovery, fixture.chainId, 'task-b', adopted.events.length);
    expectProjectionRejectsUnchanged(adopted, mismatchedRecovery, /technical-recovery event taskId mismatch/);

    const revisionRequested = appendContractRecord(adopted, revisionRequestRecord(fixture), 'task-a');
    const recoveryCheckpoint = {
      type: 'contract/recovery-checkpoint' as const, chainId: fixture.chainId,
      checkpoint: {
        requestId: 'recovery-request', taskId: 'task-a', step: 'requested' as const,
        candidateRef: revisionRequestRecord(fixture).candidate.ref, errorRef: null,
      },
    };
    const mismatchedRecoveryCheckpoint = asKanbanEvent(recoveryCheckpoint, fixture.chainId, 'task-b', revisionRequested.events.length);
    expectProjectionRejectsUnchanged(revisionRequested, mismatchedRecoveryCheckpoint, /recovery-checkpoint event taskId mismatch/);
  });

  it('binds review task to the envelope and validates a distinct target task in the same chain', () => {
    fixture = contractFixture();
    const state = adoptedContractState(fixture);
    const review: Extract<ContractEvent, { type: 'contract/review-recorded' }> = {
      type: 'contract/review-recorded', chainId: fixture.chainId,
      review: {
        reviewTaskId: 'task-review',
        target: { kind: 'delivery', taskId: 'task-a', policyRef: fixture.policy.ref, planRef: fixture.plan.ref, codeDigest: 'f'.repeat(64) },
        result: { path: 'review.json', sha256: 'a'.repeat(64), mediaType: 'application/json', complete: true },
        reasonKind: 'accepted',
      },
    };

    const mismatch = asKanbanEvent(review, fixture.chainId, 'task-a', state.events.length);
    expectProjectionRejectsUnchanged(state, mismatch, /review-recorded event taskId mismatch/);

    const accepted = appendContractRecord(state, review, 'task-review');
    expect(accepted.contracts?.reviews.get('task-review')).toEqual(review.review);

    const crossChainState = project([
      ...contractTasksAndPolicyEvents(fixture),
      chainCreatedEvent('chain-b', 2, undefined, 20),
      taskCreatedEvent('chain-b', 'foreign-task', 21),
      ...adoptedContractState(fixture).events.slice(contractTasksAndPolicyEvents(fixture).length),
    ]);
    const crossChainTarget: Extract<ContractEvent, { type: 'contract/review-recorded' }> = {
      ...review, review: { ...review.review, target: { ...review.review.target, taskId: 'foreign-task' } },
    };
    const foreignTargetEvent = asKanbanEvent(crossChainTarget, fixture.chainId, 'task-review', crossChainState.events.length);
    expectProjectionRejectsUnchanged(crossChainState, foreignTargetEvent, /review target task belongs to a different chain/);
  });

  it('separates assessment authors from run subjects and resolves failure-ledger subjects by action', () => {
    fixture = contractFixture();
    const run = recordedRun(fixture);
    let state = appendContractRecord(runningContractState(fixture), {
      type: 'contract/run-recorded', chainId: fixture.chainId, run,
    }, 'task-a');
    const assessment = assessmentRecord(fixture, run);
    const wrongAssessmentEnvelope = asKanbanEvent(assessment, fixture.chainId, 'task-a', state.events.length);
    expectProjectionRejectsUnchanged(state, wrongAssessmentEnvelope, /run-assessed author event taskId mismatch/);

    state = appendContractRecord(state, assessment, 'task-b');
    expect(state.contracts?.assessments.get('assessment-a')).toEqual(assessment.assessment);

    const systemAssessment = assessmentRecord(fixture, run, 'system-adapter');
    const wrongSystemEnvelope = asKanbanEvent(systemAssessment, fixture.chainId, 'task-a', state.events.length);
    expectProjectionRejectsUnchanged(state, wrongSystemEnvelope, /system run assessment must have a null event taskId/);

    const systemState = appendContractRecord(state, systemAssessment, null);
    expect(systemState.contracts?.assessments.get('assessment-system')).toEqual(systemAssessment.assessment);
  });

  it('requires debit subject binding and permits null main-session correction envelopes', () => {
    fixture = contractFixture();
    const run = recordedRun(fixture, 1);
    let state = appendContractRecord(runningContractState(fixture), {
      type: 'contract/run-recorded', chainId: fixture.chainId, run,
    }, 'task-a');
    const assessment = assessmentRecord(fixture, run);
    state = appendContractRecord(state, assessment, 'task-b');
    const debit: Extract<ContractEvent, { type: 'contract/failure-ledger-recorded' }> = {
      type: 'contract/failure-ledger-recorded', chainId: fixture.chainId,
      entry: {
        id: 'debit-a', chainId: fixture.chainId, obligationId: 'obligation-a', runId: run.id,
        action: 'debit', debitId: null, assessmentId: assessment.assessment.id,
        basisRefs: ['failure-output'], correctionApprovalId: null,
      },
    };
    const wrongDebitEnvelope = asKanbanEvent(debit, fixture.chainId, 'task-b', state.events.length);
    expectProjectionRejectsUnchanged(state, wrongDebitEnvelope, /failure debit event taskId mismatch/);
    const debited = appendContractRecord(state, debit, 'task-a');
    expect(debited.contracts?.failureLedger.get('debit-a')).toEqual(debit.entry);

    const voidEvent: Extract<ContractEvent, { type: 'contract/failure-ledger-recorded' }> = {
      type: 'contract/failure-ledger-recorded', chainId: fixture.chainId,
      entry: {
        id: 'void-a', chainId: fixture.chainId, obligationId: 'obligation-a', runId: 'system-correction-run',
        action: 'void', debitId: 'debit-a', assessmentId: 'system-correction-assessment',
        basisRefs: ['correction-evidence'], correctionApprovalId: null,
      },
    };
    const wrongVoidEnvelope = asKanbanEvent(voidEvent, fixture.chainId, 'task-b', debited.events.length);
    expectProjectionRejectsUnchanged(debited, wrongVoidEnvelope, /failure void event taskId mismatch/);
    const corrected = appendContractRecord(debited, voidEvent, null);
    expect(corrected.contracts?.failureLedger.get('void-a')).toEqual(voidEvent.entry);

    const approval = {
      id: 'correction-approval', requestId: 'correction-request', candidateDigest: 'b'.repeat(64),
      context: { kind: 'budget-correction' as const, chainId: fixture.chainId, obligationId: 'obligation-a', debitIds: ['debit-a'] },
      decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 2,
    };
    const correctionApproval: Extract<ContractEvent, { type: 'contract/failure-correction-approved' }> = {
      type: 'contract/failure-correction-approved', chainId: fixture.chainId, approval, debitIds: ['debit-a'],
    };
    const approved = appendContractRecord(debited, correctionApproval, null);
    expect(approved.contracts?.approvals.get(approval.id)).toEqual(approval);
  });

  it('requires a null envelope for main-session policy approval regardless of author label', () => {
    fixture = contractFixture();
    const flow = amendmentApprovalFlow(fixture);
    const unrelatedTaskEnvelope = asKanbanEvent(flow.policyApproval, fixture.chainId, 'task-b', flow.beforePolicy.events.length);
    unrelatedTaskEnvelope.author = 'd';
    expectProjectionRejectsUnchanged(flow.beforePolicy, unrelatedTaskEnvelope, /policy-approved main-session event taskId must be null/);
  });

  it('requires a null envelope for main-session revision approval', () => {
    fixture = contractFixture();
    const flow = amendmentApprovalFlow(fixture);
    const unrelatedTaskEnvelope = asKanbanEvent(flow.revisionApproval, fixture.chainId, 'task-b', flow.beforeRevisionApproval.events.length);
    unrelatedTaskEnvelope.author = 'd';
    expectProjectionRejectsUnchanged(flow.beforeRevisionApproval, unrelatedTaskEnvelope, /revision-approved main-session event taskId must be null/);
    const accepted = appendContractRecord(flow.beforeRevisionApproval, flow.revisionApproval, null);
    expect(accepted.contracts?.revisionApprovals.has(flow.candidate.id)).toBe(true);
  });

  it('requires a null envelope for main-session failure correction regardless of author label', () => {
    fixture = contractFixture();
    const flow = failureCorrectionApprovalFlow(fixture);
    const unrelatedTaskEnvelope = asKanbanEvent(flow.event, fixture.chainId, 'task-b', flow.state.events.length);
    unrelatedTaskEnvelope.author = 'd';
    expectProjectionRejectsUnchanged(flow.state, unrelatedTaskEnvelope, /failure-correction-approved main-session event taskId must be null/);
  });

  it('rejects correction approval when its referenced run subject is absent from BoardState without mutation', () => {
    fixture = contractFixture();
    const flow = failureCorrectionApprovalFlow(fixture);
    const missingSubject = structuredClone(flow.state);
    missingSubject.tasks.delete('task-a');
    expectProjectionRejectsUnchanged(
      missingSubject,
      asKanbanEvent(flow.event, fixture.chainId, null, missingSubject.events.length),
      /unknown contract failure correction subject run task task-a/,
    );
  });

  it('keeps amendment approval envelope null while requiring its context task in the same chain', () => {
    fixture = contractFixture();
    let state = appendContractRecord(adoptedContractState(fixture), revisionRequestRecord(fixture), 'task-a');
    const candidate = revisionRequestRecord(fixture).candidate;
    const digest = candidate.ref.digest;
    const approval = {
      id: 'amendment-approval', requestId: 'amendment-request', candidateDigest: digest,
      context: { kind: 'amendment' as const, chainId: fixture.chainId, taskId: 'task-a', policyRef: fixture.policy.ref, planRef: fixture.plan.ref, codeDigest: digest },
      decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 3,
    };
    const policyBody = { ...fixture.policy.body, targets: fixture.policy.body.targets.map(target => ({ ...target, text: `${target.text} amended` })) };
    const policy = {
      ...fixture.policy,
      ref: { ...fixture.policy.ref, revision: 2, digest: canonicalDigest(policyBody) },
      body: policyBody, previous: fixture.policy.ref, sourceRefs: [approval.id],
    };
    const policyApproval: Extract<ContractEvent, { type: 'contract/policy-approved' }> = {
      type: 'contract/policy-approved', chainId: fixture.chainId, policy, approval,
    };
    const appliedPolicy = appendContractRecord(state, policyApproval, null);
    expect(appliedPolicy.contracts?.policies.get(`${policy.ref.id}:2`)).toEqual(policy);

    const missingContextTask = structuredClone(state);
    missingContextTask.tasks.delete('task-a');
    expectProjectionRejectsUnchanged(missingContextTask, asKanbanEvent(policyApproval, fixture.chainId, null, missingContextTask.events.length), /unknown contract policy approval context task/);

    state = appliedPolicy;
    const planBody = { ...fixture.plan.body, policyRef: policy.ref };
    const plan = {
      ...fixture.plan,
      ref: { ...fixture.plan.ref, revision: 2, digest: canonicalDigest(planBody) },
      body: planBody, previous: fixture.plan.ref, sourceRefs: ['amendment-plan-analysis'],
    };
    state = appendContractRecord(state, {
      type: 'contract/plan-proposed', chainId: fixture.chainId, plan, producerTaskId: 'task-p',
    }, 'task-p');
    state = appendContractRecord(state, {
      type: 'contract/revision-approved', chainId: fixture.chainId, candidateRef: candidate.ref,
      approval, newPolicyRef: policy.ref, newPlanRef: plan.ref,
    }, null);
    expect(state.contracts?.revisionApprovals.has(candidate.id)).toBe(true);
  });

  it('requires publication checkpoint task to match its event envelope', () => {
    const chain = chainCreatedEvent('chain-a', 2);
    const task = taskCreatedEvent('chain-a', 'task-a', 1);
    const checkpoint = asKanbanEvent(publicationCheckpointEvent('chain-a', 'task-a', 'requested'), 'chain-a', null, 2);

    expect(() => project([chain, task, checkpoint])).toThrow(/publication checkpoint taskId mismatch/);
  });

  it('rejects publication requestId reuse across event chain/task envelopes', () => {
    const chainA = chainCreatedEvent('chain-a', 2, undefined, 0);
    const chainB = chainCreatedEvent('chain-b', 2, undefined, 1);
    const taskA = taskCreatedEvent('chain-a', 'task-a', 2);
    const first = asKanbanEvent(publicationCheckpointEvent('chain-a', 'task-a', 'requested', 'shared-request'), 'chain-a', 'task-a', 3);
    const reused = asKanbanEvent(publicationCheckpointEvent('chain-b', 'task-a', 'requested', 'shared-request'), 'chain-b', null, 4);

    expect(() => project([chainA, chainB, taskA, first, reused])).toThrow(/publication requestId is already bound to another chain or task/);
  });

  it('records publication only from a unique verified checkpoint in the same chain and task', () => {
    const chain = chainCreatedEvent('chain-a', 2);
    const task = taskCreatedEvent('chain-a', 'task-a', 1);
    const requested = asKanbanEvent(publicationCheckpointEvent('chain-a', 'task-a', 'requested'), 'chain-a', 'task-a', 2);
    const written = asKanbanEvent(publicationCheckpointEvent('chain-a', 'task-a', 'written'), 'chain-a', 'task-a', 3);
    const verified = asKanbanEvent(publicationCheckpointEvent('chain-a', 'task-a', 'verified'), 'chain-a', 'task-a', 4);
    const recorded = asKanbanEvent(publicationRecordedEvent('chain-a', 'task-a'), 'chain-a', 'task-a', 5);
    const state = project([chain, task, requested, written, verified, recorded]);

    expect(state.contracts?.publications.get('task-a')).toEqual(publicationRecordedEvent('chain-a', 'task-a').publication);
  });

  it('replays legacy amendments but rejects mismatched approval audit fields', () => {
    const oldPlan = { version: 1, mode: 'tdd', docsOnly: true };
    const nextPlan = { version: 1, mode: 'unavailable', unavailable: { reason: 'offline', evidence: ['policy'] } };
    const base: KanbanEvent[] = [
      mk(0, 'chain/created', { id: 'ch_1', title: 'c', ownerSessionId: 's' }),
      { ...mk(1, 'spec-card/created', { id: 'sc_1', chainId: 'ch_1', status: 'draft', sections: {}, tddPlan: oldPlan }), author: 'human' },
      { ...mk(2, 'spec-card/approved', { id: 'sc_1' }), author: 'human' },
    ];
    const amendment: KanbanEvent = { ...mk(3, 'spec-card/tdd-plan-amended', { id: 'sc_1', previousRevision: 0, revision: 1, previousPlanSha256: tddPlanSha256(oldPlan), tddPlanSha256: tddPlanSha256(nextPlan), tddPlan: nextPlan, reason: 'policy' }), author: 'human' };
    expect(project([...base, amendment]).specCards.get('sc_1')?.tddPlanRevision).toBe(1);
    const approval = { source: 'userQuestions', chainId: 'ch_1', specCardId: 'sc_1', revision: 0, planSha256: tddPlanSha256(nextPlan) };
    expect(project([...base, { ...amendment, payload: { ...amendment.payload, approval } }]).specCards.get('sc_1')?.tddPlanRevision).toBe(1);
    for (const bad of [null, { ...approval, source: 'model' }, { ...approval, chainId: 'wrong' }, { ...approval, specCardId: 'wrong' }, { ...approval, revision: 1 }, { ...approval, planSha256: 'wrong' }]) {
      expect(() => project([...base, { ...amendment, payload: { ...amendment.payload, approval: bad } }])).toThrow(/approval/);
    }
  });

  it('normalizes checklist contract version for new and legacy chain events', () => {
    const state = project([
      mk(0, 'chain/created', { id: 'ch_1', title: 'new', ownerSessionId: 's', checklistContractVersion: 1 }),
      { ...mk(1, 'chain/created', { id: 'old', title: 'old', ownerSessionId: 's' }), chainId: 'old' },
      { ...mk(2, 'chain/checklist-legacy', { reason: 'legacy' }), chainId: 'old' },
    ]);
    expect(state.chains.get('ch_1')?.checklistContractVersion).toBe(1);
    expect(state.chains.get('old')?.checklistContractVersion).toBeNull();
    expect(state.events.filter((event) => event.kind === 'chain/checklist-legacy')).toHaveLength(1);
  });

  it('rebuilds board from event log', () => {
    const events: KanbanEvent[] = [
      mk(0, 'chain/created', { id: 'ch_1', title: 'c', ownerSessionId: 's_1' }),
      mk(1, 'task/created', { id: 't_1', chainId: 'ch_1', title: 'w1', assignee: 'w', mode: 'file' }, 't_1'),
      mk(2, 'task/claimed', {}, 't_1'),
      mk(3, 'task/completed', { summary: 'done', metadata: { kb_url: 'http://x' } }, 't_1'),
    ];
    const state = project(events);
    expect(state.chains.get('ch_1')!.status).toBe('planning');
    const t = state.tasks.get('t_1')!;
    expect(t.status).toBe('done');
    expect(state.handoffs.get('t_1')!.metadata.kb_url).toBe('http://x');
  });
  it('rejects illegal event sequence during replay', () => {
    const events: KanbanEvent[] = [
      mk(0, 'chain/created', { id: 'ch_1', title: 'c', ownerSessionId: 's_1' }),
      mk(1, 'task/completed', { summary: 'x' }, 't_1'), // 无 task/created 就 complete
    ];
    expect(() => project(events)).toThrow();
  });
  it('applies chain/title-updated and task/renamed to the snapshot', () => {
    const events: KanbanEvent[] = [
      mk(0, 'chain/created', { id: 'ch_1', title: '【需求】旧', ownerSessionId: 's_1' }),
      mk(1, 'task/created', { id: 't_1', chainId: 'ch_1', title: 'p', assignee: 'w', mode: 'file' }, 't_1'),
      mk(2, 'chain/title-updated', { from: '【需求】旧', to: '【需求】新' }),
      mk(3, 'task/renamed', { from: 'p', to: 'p-新' }, 't_1'),
    ];
    const state = project(events);
    expect(state.chains.get('ch_1')!.title).toBe('【需求】新');
    expect(state.tasks.get('t_1')!.title).toBe('p-新');
    // 非状态转换：chain 状态不变
    expect(state.chains.get('ch_1')!.status).toBe('planning');
  });
  it('rejects rename events for unknown chain/task during replay', () => {
    expect(() => project([
      mk(0, 'chain/created', { id: 'ch_1', title: 'c', ownerSessionId: 's_1' }),
      { ...mk(1, 'chain/title-updated', { from: 'c', to: 'x' }, null), chainId: 'ch_unknown' },
    ])).toThrow(/unknown chain/);
  });
  it('infra failure does not increment attempts; unblock resets attempts (RC4)', () => {
    const base: KanbanEvent[] = [
      mk(0, 'chain/created', { id: 'ch_1', title: 'c', ownerSessionId: 's_1' }),
      mk(1, 'task/created', { id: 't_1', chainId: 'ch_1', title: 'w1', assignee: 'w', mode: 'file' }, 't_1'),
      mk(2, 'task/claimed', {}, 't_1'),
      mk(3, 'task/failed', { reason: 'runner-error: cannot prepare session while it is live', infra: true }, 't_1'),
    ];
    let state = project(base);
    expect(state.tasks.get('t_1')!.attempts).toBe(0); // infra 不计数
    const withQualityFail: KanbanEvent[] = [
      ...base,
      mk(4, 'task/claimed', {}, 't_1'),
      mk(5, 'task/failed', { reason: 'invalid prefetch manifest: x', infra: false }, 't_1'),
    ];
    state = project(withQualityFail);
    expect(state.tasks.get('t_1')!.attempts).toBe(1); // 任务质量失败计数
    const withUnblock: KanbanEvent[] = [
      ...withQualityFail,
      mk(6, 'task/blocked', { reason: 'gave_up: max retries' }, 't_1'),
      mk(7, 'task/unblocked', {}, 't_1'),
    ];
    state = project(withUnblock);
    expect(state.tasks.get('t_1')!.attempts).toBe(0); // unblock 重置
  });
  it('chain/blocked 应用为 status=blocked（防线A）', () => {
    const state = project([
      mk(0, 'chain/created', { id: 'ch_1', title: 't', ownerSessionId: 's', workspaceDir: null }),
      mk(1, 'chain/executing', {}),
      mk(2, 'chain/blocked', { reason: 'stall' }),
    ]);
    expect(state.chains.get('ch_1')!.status).toBe('blocked');
  });
  it('spec-card/created 归一化 targetBranch：旧 payload（无字段/空串）→ null，新 payload 透传', () => {
    const sections = { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' };
    const cardBase = { id: 'sc_1', chainId: 'ch_1', status: 'draft', sections, attachments: [] };
    const state = project([
      mk(0, 'chain/created', { id: 'ch_1', title: 'c', ownerSessionId: 's' }),
      // 旧事件 payload：无 targetBranch 字段（存量链回放不炸）
      { ...mk(1, 'spec-card/created', { ...cardBase, rawDialogueRef: null, approvedAt: null, approvedBy: null }), chainId: 'ch_1' },
    ]);
    expect(state.specCards.get('sc_1')!.targetBranch).toBeNull();
    const state2 = project([
      mk(0, 'chain/created', { id: 'ch_1', title: 'c', ownerSessionId: 's' }),
      { ...mk(1, 'spec-card/created', { ...cardBase, targetBranch: 'release/1.0', rawDialogueRef: null, approvedAt: null, approvedBy: null }), chainId: 'ch_1' },
      { ...mk(2, 'spec-card/created', { ...cardBase, id: 'sc_2', targetBranch: '', rawDialogueRef: null, approvedAt: null, approvedBy: null }), chainId: 'ch_1' },
    ]);
    expect(state2.specCards.get('sc_1')!.targetBranch).toBe('release/1.0');
    expect(state2.specCards.get('sc_2')!.targetBranch).toBeNull();
  });
});

describe('人工恢复与评审豁免投影（2026-09-15）', () => {
  it('chain/reopened：blocked → executing', () => {
    const state = project([
      mk(0, 'chain/created', { id: 'ch_1', title: 't', ownerSessionId: 's' }),
      mk(1, 'chain/executing', {}),
      mk(2, 'chain/blocked', { reason: 'stall' }),
      mk(3, 'chain/reopened', { reason: '人工裁决恢复' }),
    ]);
    expect(state.chains.get('ch_1')!.status).toBe('executing');
  });
  it('chain/reopened 对非 blocked 链非法（executing 上重放抛）', () => {
    expect(() => project([
      mk(0, 'chain/created', { id: 'ch_1', title: 't', ownerSessionId: 's' }),
      mk(1, 'chain/executing', {}),
      mk(2, 'chain/reopened', { reason: 'x' }),
    ])).toThrow(/illegal transition/);
  });
  it('review/waived：目标 reviewStatus → waived（评审卡自身不变）', () => {
    const state = project([
      mk(0, 'chain/created', { id: 'ch_1', title: 't', ownerSessionId: 's' }),
      mk(1, 'task/created', { id: 't_p', chainId: 'ch_1', title: 'p', assignee: 'p', mode: 'openspec' }, 't_p'),
      mk(2, 'task/created', { id: 't_r', chainId: 'ch_1', title: 'pt', assignee: 'pt', mode: 'review-plan', reworkOfTaskId: null }, 't_r'),
      mk(3, 'review/waived', { reviewTaskId: 't_r', targetTaskId: 't_p', reason: '非业务阻塞' }, 't_r'),
    ]);
    expect(state.tasks.get('t_p')!.reviewStatus).toBe('waived');
    expect(state.tasks.get('t_r')!.reviewStatus).toBe('not-required');
  });
  it('chain/audit-warning：收尾审计复核通过后闭环历史发现（不再挂红色待处理）', () => {
    const binding = {
      repoDir: '/repo', targetBranch: 'main', featureBranch: 'feature',
      worktreeDir: '/work', deliveryCommit: 'a'.repeat(40), originDigest: 'b'.repeat(64),
    };
    const state = project([
      mk(0, 'chain/created', { id: 'ch_1', title: 't', ownerSessionId: 's' }),
      { seq: 1, chainId: 'ch_1', taskId: null, kind: 'chain/audit-warning', payload: { evidence: [{ source: 'contract-publication', detail: 'stale', paths: ['t_w3'] }] }, author: 'system', at: 1 },
      { seq: 2, chainId: 'ch_1', taskId: null, kind: 'chain/closeout-stage', payload: { stage: 'audit-verified', binding, evidenceDigest: 'c'.repeat(64) }, author: 'system', at: 2 },
    ]);
    const audit = state.auditWarnings.get('ch_1')!;
    expect(audit.evidence[0].detail).toBe('stale');
    expect(audit.resolvedAt).toBe(2);
    expect(audit.resolvedBy).toBe('system');
    expect(audit.confirmedAt).toBeNull();
  });
  it('chain/audit-warning：复核事件早于发现时不闭环（顺序不可倒置）', () => {
    const binding = {
      repoDir: '/repo', targetBranch: 'main', featureBranch: 'feature',
      worktreeDir: '/work', deliveryCommit: 'a'.repeat(40), originDigest: 'b'.repeat(64),
    };
    const state = project([
      mk(0, 'chain/created', { id: 'ch_1', title: 't', ownerSessionId: 's' }),
      { seq: 1, chainId: 'ch_1', taskId: null, kind: 'chain/closeout-stage', payload: { stage: 'audit-verified', binding, evidenceDigest: 'c'.repeat(64) }, author: 'system', at: 1 },
      { seq: 2, chainId: 'ch_1', taskId: null, kind: 'chain/audit-warning', payload: { evidence: [{ source: 'contract-publication', detail: 'fresh', paths: ['t_w3'] }] }, author: 'system', at: 2 },
    ]);
    const audit = state.auditWarnings.get('ch_1')!;
    expect(audit.evidence[0].detail).toBe('fresh');
    expect(audit.resolvedAt).toBeNull();
  });
});
