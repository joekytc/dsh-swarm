import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { AgentRunner } from '../../src/dispatcher/agent-runner.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { reviewCompletionFixture } from '../helpers/contract-review-completion-fixture.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import type { AcceptanceCandidate } from '../../src/domain/human-acceptance.js';
import type { Task, TaskMode, Role } from '../../src/domain/types.js';
import {
  acceptanceAppliesTo, acceptanceIssuesActionDigest, acceptancePassActionDigest,
  decideAcceptanceOutcome, humanAcceptanceScenariosOf, scenariosRequiringReverification,
  validateIssueSubmission,
} from '../../src/domain/human-acceptance.js';
import { applyAcceptanceEvent, emptyAcceptanceIndex } from '../../src/domain/acceptance-projection.js';

const candidate: AcceptanceCandidate = {
  chainId: 'chain-a',
  round: 1,
  candidateDigest: 'digest-1',
  finalDTaskId: 'd-task',
  dtReviewTaskId: 'dt-task',
  codeDigest: 'c'.repeat(64),
  contractRefs: ['plan:plan-a'],
  scenarios: [
    { ref: 'S-1', expected: 'the tab opens', operation: 'click the tab', mandatory: true },
    { ref: 'S-2', expected: 'the page saves', operation: 'save the page', mandatory: true },
  ],
};

it('does not open human acceptance for a delivery superseded by an active D rework', async () => {
  const f = await humanContractChainFixture();
  const original = f.service.snapshotSync().tasks.get(f.deliveryId)!;
  const rework: Task = {
    ...original, id: 'delivery-d-rework', title: 'delivery rework', status: 'todo',
    sessionId: 'kbn-delivery-d-rework', reworkOfTaskId: original.id, parents: [original.id], children: [],
  };
  await f.store.append({ chainId: f.chainId, taskId: rework.id, kind: 'task/created',
    author: 'system', at: Date.now(), payload: { ...rework } });
  const service = new KanbanService(f.store);
  const prior = service.snapshotSync().events.length;
  await expect(service.requestHumanAcceptance({ chainId: f.chainId,
    candidate: boundCandidate(service, f.chainId, f.deliveryId, f.dtReviewTaskId) }, 'system'))
    .rejects.toThrow(/current final D/i);
  expect(service.snapshotSync().events).toHaveLength(prior);
});

async function adoptedChainFixture(newV2 = false) {
  const f = contractFixture();
  const chainId = f.chainId;
  const store = new FileEventStore(f.tempDir);
  const at = Date.now();
  await store.append({
    chainId, taskId: null, kind: 'chain/created', author: 'system', at,
    payload: {
      id: chainId, title: 'acceptance', status: 'executing', rootTaskId: 'd-task',
      specCardId: null, ownerSessionId: 'owner', workspaceDir: f.tempDir,
      checklistContractVersion: null, executionContractVersion: 2, capabilities: null, createdAt: at,
    },
  });
  await store.append({ chainId, taskId: null, kind: 'runtime/adopted', author: 'system', at,
    payload: { version: 1, policySnapshot: newV2 ? { ...DEFAULT_RUNTIME_POLICY, deliveryAnchorVersion: 1 } : DEFAULT_RUNTIME_POLICY } });
  await store.append({ chainId, taskId: null, kind: 'chain/executing', author: 'system', at, payload: {} });
  const service = new KanbanService(store);
  return { service, chainId, base: f, store };
}

/**
 * An adopted V2 chain whose approved contract declares one mandatory human
 * target that no automated verification covers.
 */
async function humanContractChainFixture(newV2 = false) {
  const fixture = await adoptedChainFixture(newV2);
  const { chainId, base, store } = fixture;
  let { service } = fixture;
  const seedTask = async (id: string, assignee: Role, mode: TaskMode, parents: string[] = []) => {
    const task: Task = {
      id, chainId, title: id, body: '', assignee, status: 'todo', mode,
      priority: 1, parents, children: [], createdBy: 'v', attempts: 0, heartbeats: [],
      sessionId: `kbn-${id}`, reworkOfTaskId: null, resumeSessionId: null,
      reviewAttempt: 0, reviewStatus: 'not-required', capabilities: null,
    };
    // Seed prior stage facts; these tests exercise acceptance, not phase admission.
    await store.append({ chainId, taskId: id, kind: 'task/created', author: 'v', at: Date.now(), payload: { ...task } });
    service = new KanbanService(store);
    return task;
  };
  const policyBody = {
    ...base.policy.body,
    targets: [
      { id: 'target-a', text: 'Preserve behavior', mandatory: true },
      { id: 'S-1', text: 'the tab opens', mandatory: true },
      { id: 'S-2', text: 'the page saves', mandatory: true },
    ],
    verificationRequirements: [
      { targetId: 'target-a', layer: 'unit', method: 'automated' as const, gapId: null },
      { targetId: 'S-1', layer: 'ui', method: 'docs-only' as const, gapId: null },
      { targetId: 'S-2', layer: 'workflow', method: 'docs-only' as const, gapId: null },
    ],
  };
  const policyRef = { ...base.policy.ref, digest: canonicalDigest(policyBody) };
  const policy = { ...base.policy, ref: policyRef, body: policyBody };
  const approval = {
    ...base.index.approvals.get('approval-a')!,
    candidateDigest: policyRef.digest,
    context: { kind: 'planning' as const, sessionId: 'session-a', repoDir: policyBody.repo.repoDir },
  };
  await service.appendContractEvent({
    type: 'contract/policy-approved', chainId, policy, approval,
  }, null);
  const planBody = {
    ...base.plan.body, policyRef,
    items: [
      ...base.plan.body.items.map((item) => ({ ...item, targetIds: ['target-a'] })),
      {
        id: 'item-human-1', obligationIds: ['obligation-human-1'], targetIds: ['S-1'],
        method: 'docs-only' as const, layer: 'ui', runner: null, argv: [], cwd: '.',
        sourceRefs: ['analysis-a'], selection: { kind: 'files' as const, values: ['tests/a.test.ts'] },
        expectedAssertions: ['the tab opens'],
        evidenceRequirements: ['The human acceptance record'],
        gapId: null,
      },
      {
        id: 'item-human-2', obligationIds: ['obligation-human-2'], targetIds: ['S-2'],
        method: 'docs-only' as const, layer: 'workflow', runner: null, argv: [], cwd: '.',
        sourceRefs: ['analysis-a'], selection: { kind: 'files' as const, values: ['tests/a.test.ts'] },
        expectedAssertions: ['the page saves'], evidenceRequirements: ['The human acceptance record'], gapId: null,
      },
    ],
  };
  const planRef = { ...base.plan.ref, digest: canonicalDigest(planBody) };
  const plan = { ...base.plan, ref: planRef, body: planBody };
  const producer = await seedTask('producer-p', 'p', 'openspec');
  await service.appendContractEvent({
    type: 'contract/plan-proposed', chainId, plan, producerTaskId: producer.id,
  }, producer.id);
  await service.appendContractEvent({
    type: 'contract/plan-adopted', chainId, planRef,
    expectedPolicyRef: policyRef, expectedPlanRef: null, basisRefs: ['pt-pass'],
    budgetSnapshot: { 'obligation-a': 5, 'obligation-human-1': 5, 'obligation-human-2': 5 },
    obligationBindings: [
      { itemId: 'item-a', obligationIds: ['obligation-a'], basisRefs: ['approved'] },
      { itemId: 'item-human-1', obligationIds: ['obligation-human-1'], basisRefs: ['approved'] },
      { itemId: 'item-human-2', obligationIds: ['obligation-human-2'], basisRefs: ['approved'] },
    ],
  }, null);
  // A completed D delivery and the DT review that accepted it, so the
  // acceptance candidate names a real final delivery.
  const delivery = await seedTask('delivery-d', 'd', 'execute');
  await service.claimTask(delivery.id, 'system');
  // The delivery fact is written straight to the event store: the v2 D
  // delivery gate needs a full delivery evidence bundle, which is not what
  // this fixture is about.
  await store.append({
    chainId, taskId: delivery.id, kind: 'task/completed', author: 'system', at: Date.now(),
    payload: {
      summary: 'impl',
      metadata: { changed_files: ['tests/a.test.ts'], commit_hash: 'a'.repeat(40) },
      completedAt: Date.now(),
    },
  });
  const dt = await seedTask('review-dt', 'dt', 'review-impl', [delivery.id]);
  await service.claimTask(dt.id, 'system');
  await service.appendContractEvent({
    type: 'contract/review-recorded', chainId,
    review: {
      reviewTaskId: dt.id,
      target: { kind: 'delivery', taskId: delivery.id, policyRef, planRef, codeDigest: 'c'.repeat(64) },
      result: {
        path: 'objects/result.json', sha256: 'd'.repeat(64),
        mediaType: 'application/json', complete: true,
      },
      reasonKind: 'accepted',
    },
  }, dt.id);
  // Re-read the persisted state so the service sees the completed delivery and
  // the accepted DT review.
  return { service: new KanbanService(store), store, chainId, deliveryId: delivery.id, dtReviewTaskId: dt.id };
}

function boundCandidate(
  service: KanbanService, chainId: string, finalDTaskId: string, dtReviewTaskId: string,
  extra: Partial<AcceptanceCandidate> = {},
): AcceptanceCandidate {
  const state = service.snapshotSync();
  const active = state.contracts?.active.get(chainId);
  if (!active?.planRef) throw new Error('fixture requires active contract refs');
  const policy = state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`);
  const plan = state.contracts?.plans.get(`${active.planRef.id}:${active.planRef.revision}`);
  if (!policy || !plan) throw new Error('fixture requires persisted approved policy and plan');
  const codeDigest = extra.codeDigest ?? 'c'.repeat(64);
  const digest = canonicalDigest({
    finalDTaskId, dtReviewTaskId, codeDigest,
    policyRef: active.policyRef, planRef: active.planRef,
  });
  return {
    ...candidate, ...extra, chainId, finalDTaskId, dtReviewTaskId, codeDigest,
    scenarios: humanAcceptanceScenariosOf({ policy, plan }).map(scenario => ({
      ...scenario, operation: `按批准预期验证 ${scenario.ref}`, mandatory: true,
    })),
    candidateDigest: digest,
  };
}

async function acceptedReworkCandidate(input: {
  service: KanbanService;
  store: FileEventStore;
  chainId: string;
  round: number;
}): Promise<{ service: KanbanService; candidate: AcceptanceCandidate }> {
  const state = input.service.snapshotSync();
  const batch = state.acceptances?.batches.get(input.chainId)?.find(value => value.closedAt == null);
  if (!batch) throw new Error('fixture requires an open acceptance issue batch');
  const rework = state.tasks.get(batch.reworkTaskId);
  const dt = state.tasks.get(batch.reReviewTaskId);
  const active = state.contracts?.active.get(input.chainId);
  if (!rework || !dt || !active?.planRef) throw new Error('fixture requires the batch D, DT and active contract');
  await input.service.claimTask(rework.id, 'system');
  await input.store.append({
    chainId: input.chainId, taskId: rework.id, kind: 'task/completed', author: 'd', at: Date.now(),
    payload: {
      summary: 'accepted human issue rework',
      metadata: { changed_files: ['src/rework.ts'], commit_hash: 'e'.repeat(40) },
      completedAt: Date.now(),
    },
  });
  let service = new KanbanService(input.store);
  await service.claimTask(dt.id, 'system');
  await service.appendContractEvent({
    type: 'contract/review-recorded', chainId: input.chainId,
    review: {
      reviewTaskId: dt.id,
      target: {
        kind: 'delivery', taskId: rework.id, policyRef: active.policyRef,
        planRef: active.planRef, codeDigest: 'e'.repeat(64),
      },
      result: { path: 'objects/rework-review.json', sha256: 'f'.repeat(64), mediaType: 'application/json', complete: true },
      reasonKind: 'accepted',
    },
  }, dt.id);
  service = new KanbanService(input.store);
  return {
    service,
    candidate: boundCandidate(service, input.chainId, rework.id, dt.id, { round: input.round, codeDigest: 'e'.repeat(64) }),
  };
}

function currentAcceptanceDigest(service: KanbanService, chainId: string): string {
  const value = service.snapshotSync().acceptances?.candidates.get(chainId)?.candidateDigest;
  if (!value) throw new Error('fixture has no persisted acceptance candidate');
  return value;
}

type AcceptanceIssuesRequest = Parameters<KanbanService['submitAcceptanceIssues']>[0];
function userQuestionsIssueSource(input: AcceptanceIssuesRequest) {
  return {
    kind: 'userQuestions' as const,
    questionId: 'human-acceptance-issues',
    selected: '提交这一批问题',
    actionDigest: acceptanceIssuesActionDigest(input),
  };
}

async function submitHumanIssues(
  service: KanbanService, input: AcceptanceIssuesRequest, actor: 'human' | 'v' = 'human',
) {
  return service.submitAcceptanceIssues(input, actor, userQuestionsIssueSource(input));
}

type AcceptancePassRequest = Parameters<KanbanService['grantAcceptanceConfirmation']>[0];
function userQuestionsPassSource(input: AcceptancePassRequest) {
  return {
    kind: 'userQuestions' as const, questionId: 'human-acceptance-pass', selected: '确认通过',
    actionDigest: acceptancePassActionDigest(input),
  };
}

async function grantUserQuestionsPass(service: KanbanService, input: AcceptancePassRequest) {
  return service.grantAcceptanceConfirmation({ ...input, source: userQuestionsPassSource(input) }, 'human');
}

describe('human acceptance domain rules', () => {
  it('preserves an approved manual requirement when the same target also has automated coverage', () => {
    const policy = { body: {
      targets: [
        { id: 'S-UI', text: 'the tab opens', mandatory: true },
        { id: 'S-AUTO', text: 'the data validates', mandatory: true },
      ],
      verificationRequirements: [
        { targetId: 'S-UI', method: 'automated' },
        { targetId: 'S-UI', method: 'docs-only' },
        { targetId: 'S-AUTO', method: 'automated' },
      ],
    } };
    const plan = { body: { items: [
      { method: 'automated', targetIds: ['S-UI'] },
      { method: 'docs-only', targetIds: ['S-UI'] },
      { method: 'automated', targetIds: ['S-AUTO'] },
    ] } };

    expect(humanAcceptanceScenariosOf({ policy, plan })).toEqual([
      { ref: 'S-UI', expected: 'the tab opens' },
    ]);
  });

  it('rejects replay projection that rolls candidate round backwards', () => {
    const event = (round: number, candidateDigest: string) => ({
      seq: round, chainId: 'chain-a', taskId: null, kind: 'acceptance/requested' as const,
      payload: { candidate: { ...candidate, round, candidateDigest } }, author: 'system' as const, at: round,
    });
    const current = applyAcceptanceEvent(emptyAcceptanceIndex(), event(2, 'digest-2'));
    expect(() => applyAcceptanceEvent(current, event(1, 'digest-1'))).toThrow(/candidate round rollback/);
  });

  it('keeps a pending mandatory scenario waiting instead of accepting', () => {
    const outcome = decideAcceptanceOutcome({
      candidate,
      results: [{ ref: 'S-1', status: 'passed', detail: '', evidenceRefs: [], updatedAt: 1 }],
      actor: 'human',
      at: 10,
    });

    expect(outcome.kind).toBe('waiting');
    expect(outcome.kind === 'waiting' && outcome.pendingRefs).toEqual(['S-2']);
  });

  it('does not treat an unverifiable scenario as a pass', () => {
    const outcome = decideAcceptanceOutcome({
      candidate,
      results: [
        { ref: 'S-1', status: 'passed', detail: '', evidenceRefs: [], updatedAt: 1 },
        { ref: 'S-2', status: 'unverifiable', detail: 'needs a real backend', evidenceRefs: [], updatedAt: 1 },
      ],
      actor: 'human',
      at: 10,
    });

    expect(outcome.kind).toBe('waiting');
  });

  it('refuses a non-human actor', () => {
    const outcome = decideAcceptanceOutcome({
      candidate,
      results: candidate.scenarios.map(scenario => ({
        ref: scenario.ref, status: 'passed' as const, detail: '', evidenceRefs: [], updatedAt: 1,
      })),
      actor: 'd',
      at: 10,
    });

    expect(outcome.kind).toBe('rejected');
  });

  it('reports the failed scenarios instead of accepting', () => {
    const outcome = decideAcceptanceOutcome({
      candidate,
      results: [
        { ref: 'S-1', status: 'failed', detail: 'the tab does not open', evidenceRefs: [], updatedAt: 1 },
        { ref: 'S-2', status: 'passed', detail: '', evidenceRefs: [], updatedAt: 1 },
      ],
      actor: 'human',
      at: 10,
    });

    expect(outcome.kind).toBe('failed');
    expect(outcome.kind === 'failed' && outcome.failedRefs).toEqual(['S-1']);
  });

  it('invalidates an acceptance when the candidate changes', () => {
    const acceptance = {
      chainId: 'chain-a', round: 1, candidateDigest: 'digest-1',
      results: [], acceptedBy: 'human', acceptedAt: 1,
    };

    expect(acceptanceAppliesTo(acceptance, candidate)).toBe(true);
    expect(acceptanceAppliesTo(acceptance, { ...candidate, candidateDigest: 'digest-2' })).toBe(false);
    expect(acceptanceAppliesTo(acceptance, { ...candidate, round: 2 })).toBe(false);
  });

  it('requires the scenarios that were not proven to be re-verified after a change', () => {
    const previous = [
      { ref: 'S-1', status: 'passed' as const, detail: '', evidenceRefs: [], updatedAt: 1 },
      { ref: 'S-2', status: 'pending' as const, detail: '', evidenceRefs: [], updatedAt: 1 },
    ];

    expect(scenariosRequiringReverification(previous, candidate)).toEqual(['S-2']);
  });

  it('refuses an issue that names no approved scenario', () => {
    const result = validateIssueSubmission({
      chainId: 'chain-a', round: 1, candidateDigest: 'digest-1',
      issues: [{ ref: 'S-9', detail: 'not approved' }],
      scenarioRefs: ['S-1', 'S-2'],
    });

    expect(result.ok).toBe(false);
  });
});

describe('human acceptance service boundary', () => {
  it('does not start a reserved W3 after a candidate enters human acceptance', async () => {
    const { store, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture(true);
    const task: Task = {
      id: 'pending-w3', chainId, title: 'W3', body: '', assignee: 'w', status: 'todo', mode: 'kb',
      priority: 1, parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [],
      sessionId: 'kbn-pending-w3', reworkOfTaskId: null, resumeSessionId: null,
      reviewAttempt: 0, reviewStatus: 'not-required', capabilities: null,
    };
    await store.append({ chainId, taskId: task.id, kind: 'task/created', author: 'v', at: Date.now(), payload: { ...task } });
    const runnerService = new KanbanService(store);
    expect(runnerService.snapshotSync().runtime.adoptedChains.get(chainId)?.deliveryAnchorVersion).toBe(1);
    expect(runnerService.snapshotSync().events.some(event => event.taskId === task.id && event.kind === 'task/session-created')).toBe(false);
    const target = { kind: 'task' as const, chainId, taskId: task.id };
    const round = await runnerService.openRuntimeRound(target);
    const identity = await runnerService.reserveRuntimeAttempt(target, round.id);
    expect([...runnerService.snapshotSync().runtime.attempts.values()].find(attempt => attempt.identity.attemptId === identity.attemptId)?.status).toBe('reserved');

    await runnerService.requestHumanAcceptance({
      chainId, candidate: boundCandidate(runnerService, chainId, deliveryId, dtReviewTaskId),
    }, 'system');
    expect(runnerService.snapshotSync().chains.get(chainId)?.status).toBe('awaiting-human-acceptance');
    expect(runnerService.snapshotSync().acceptances?.candidates.get(chainId)?.round).toBe(1);
    const beforeActivation = runnerService.snapshotSync().events.length;
    await expect(runnerService.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    })).rejects.toThrow(/acceptance|executing/i);
    expect(runnerService.snapshotSync().events).toHaveLength(beforeActivation);
    const agents = { create: vi.fn(async () => { throw new Error('unexpected create'); }), resume: vi.fn(async () => { throw new Error('unexpected resume'); }) };
    const persistence = { stat: vi.fn(async () => undefined), flush: vi.fn(async () => {}) };
    const ctx = { get: (name: string) => name === 'agents' ? agents : name === 'sessionPersistence' ? persistence : undefined };
    const runner = new AgentRunner(ctx as never, runnerService, { getEffective: () => ({}) } as never, {} as never);
    await runner.runTask(task.id, identity);
    expect(agents.create).not.toHaveBeenCalled();
    expect(agents.resume).not.toHaveBeenCalled();
  });

  it('does not create a W3 session when acceptance is requested during session preflight', async () => {
    const { service, store, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture(true);
    const firstCandidate = boundCandidate(service, chainId, deliveryId, dtReviewTaskId);
    await service.requestHumanAcceptance({ chainId, candidate: firstCandidate }, 'system');
    const passInput = {
      chainId, round: firstCandidate.round, candidateDigest: firstCandidate.candidateDigest,
      results: firstCandidate.scenarios.map(scenario => ({
        ref: scenario.ref, status: 'passed' as const, detail: 'synthetic fixture acceptance', evidenceRefs: [], updatedAt: 1,
      })),
    };
    const confirmation = await grantUserQuestionsPass(service, passInput);
    await service.recordHumanAcceptance({ ...passInput, confirmation }, 'human');
    const task: Task = {
      id: 'late-w3', chainId, title: 'W3', body: '', assignee: 'w', status: 'todo', mode: 'kb',
      priority: 1, parents: [deliveryId], children: [], createdBy: 'v', attempts: 0, heartbeats: [],
      sessionId: 'kbn-late-w3', reworkOfTaskId: null, resumeSessionId: null,
      reviewAttempt: 0, reviewStatus: 'not-required', capabilities: null,
    };
    await store.append({ chainId, taskId: task.id, kind: 'task/created', author: 'v', at: Date.now(), payload: { ...task } });
    const target = { kind: 'task' as const, chainId, taskId: task.id };
    const activeService = new KanbanService(store);
    const round = await activeService.openRuntimeRound(target);
    const identity = await activeService.reserveRuntimeAttempt(target, round.id);
    const agents = { create: vi.fn(async () => { throw new Error('unexpected create'); }), resume: vi.fn() };
    const persistence = { stat: vi.fn(async () => {
      await activeService.requestHumanAcceptance({
        chainId, candidate: boundCandidate(activeService, chainId, deliveryId, dtReviewTaskId, { round: 2 }),
      }, 'system');
      return undefined;
    }), flush: vi.fn(async () => {}) };
    const ctx = { get: (name: string) => name === 'agents' ? agents : name === 'sessionPersistence' ? persistence : undefined };
    const runner = new AgentRunner(ctx as never, activeService, { getEffective: () => ({}) } as never, {} as never);
    await runner.runTask(task.id, identity);
    expect(persistence.stat).toHaveBeenCalled();
    expect(activeService.snapshotSync().chains.get(chainId)?.status).toBe('awaiting-human-acceptance');
    expect([...activeService.snapshotSync().runtime.attempts.values()].find(attempt => attempt.identity.attemptId === identity.attemptId)?.status).toBe('reserved');
    expect(activeService.snapshotSync().events.some(event => event.taskId === task.id && event.kind === 'runtime/interrupted')).toBe(false);
    expect(agents.create).not.toHaveBeenCalled();
    expect(agents.resume).not.toHaveBeenCalled();
  });

  it('does not spawn W3 when the accepted candidate changes during preflight', async () => {
    const fixture = await reviewCompletionFixture({ phaseReady: true, humanAcceptance: true });
    onTestFinished(() => fixture.dispose());
    const { service: seededService, store, chainId } = fixture;
    const deliveryId = fixture.d.id;
    const dtReviewTaskId = fixture.dt.id;
    await seededService.completeTask(dtReviewTaskId, fixture.accepted(), 'dt', { boundTaskId: dtReviewTaskId });
    await store.append({ chainId, taskId: null, kind: 'runtime/adopted', author: 'system', at: Date.now(),
      payload: { version: 1, policySnapshot: { ...DEFAULT_RUNTIME_POLICY, deliveryAnchorVersion: 1 } } });
    await seededService.snapshot();
    const candidate = boundCandidate(seededService, chainId, deliveryId, dtReviewTaskId, { codeDigest: fixture.codeDigest });
    await seededService.requestHumanAcceptance({ chainId, candidate }, 'system');
    const passInput = {
      chainId, round: candidate.round, candidateDigest: candidate.candidateDigest,
      results: candidate.scenarios.map(scenario => ({
        ref: scenario.ref, status: 'passed' as const, detail: 'synthetic fixture acceptance', evidenceRefs: [], updatedAt: 1,
      })),
    };
    const confirmation = await grantUserQuestionsPass(seededService, passInput);
    await seededService.recordHumanAcceptance({ ...passInput, confirmation }, 'human');
    expect(seededService.snapshotSync().chains.get(chainId)?.status).toBe('executing');
    const orchestrationTarget = { kind: 'orchestration' as const, chainId, phase: 'w3' as const };
    const orchestrationRound = await seededService.openRuntimeRound(orchestrationTarget);
    const orchestrationIdentity = await seededService.reserveRuntimeAttempt(orchestrationTarget, orchestrationRound.id);
    await seededService.activateRuntimeAttempt(orchestrationIdentity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const request = { chainId, phase: 'w3' as const, phaseRevision: 1, createRequestId: 'create-expired-w3', callId: 'call-expired-w3' };
    const admission = await seededService.issuePhaseCardAdmission(request);
    const task = await seededService.createPhaseTask({
      admission, chainId, title: 'W3', createRequestId: request.createRequestId, callId: request.callId,
    }, 'v');
    await seededService.settleRuntimeAttempt(orchestrationIdentity, 'success');
    expect(task.parents).toEqual([deliveryId]);
    expect(seededService.snapshotSync().runtime.phaseCards.get(request.createRequestId)).toMatchObject({
      taskId: task.id, target: orchestrationTarget, parentTaskIds: [deliveryId],
      acceptanceCandidateDigest: candidate.candidateDigest, acceptanceRound: candidate.round,
    });
    const activeService = new KanbanService(store);
    expect(activeService.runtimeW3AdmissionBlocker(task.id)).toBeNull();
    const target = { kind: 'task' as const, chainId, taskId: task.id };
    const round = await activeService.openRuntimeRound(target);
    const identity = await activeService.reserveRuntimeAttempt(target, round.id);
    const codeDigest = candidate.codeDigest;
    if (!codeDigest) throw new Error('fixture requires a candidate code digest');
    const activeContract = activeService.snapshotSync().contracts?.active.get(chainId);
    const policyRef = activeContract?.policyRef;
    const planRef = activeContract?.planRef;
    if (!policyRef || !planRef) throw new Error('fixture requires active contract references');
    const agents = { create: vi.fn(async () => { throw new Error('unexpected create'); }), resume: vi.fn() };
    let candidateChanged = false;
    const persistence = { stat: vi.fn(async () => {
      if (!candidateChanged) {
        const duplicateTask = { ...activeService.snapshotSync().tasks.get(dtReviewTaskId)!, id: 'later-review' };
        await store.append({ chainId, taskId: duplicateTask.id, kind: 'task/created', author: 'system', at: Date.now(), payload: duplicateTask });
        await activeService.snapshot();
        await activeService.appendContractEvent({
          type: 'contract/review-recorded', chainId,
          review: {
            reviewTaskId: duplicateTask.id,
            target: { kind: 'delivery', taskId: deliveryId, policyRef: policyRef!,
              planRef: planRef!, codeDigest },
            result: { path: 'objects/later-review.json', sha256: 'e'.repeat(64), mediaType: 'application/json', complete: true },
            reasonKind: 'accepted',
          },
        }, duplicateTask.id);
        candidateChanged = true;
      }
      return undefined;
    }), flush: vi.fn(async () => {}) };
    const ctx = { get: (name: string) => name === 'agents' ? agents : name === 'sessionPersistence' ? persistence : undefined };
    const runner = new AgentRunner(ctx as never, activeService, { getEffective: () => ({}) } as never, {} as never);
    await runner.runTask(task.id, identity);
    const state = activeService.snapshotSync();
    expect(persistence.stat).toHaveBeenCalledTimes(2);
    expect(candidateChanged).toBe(true);
    expect(state.chains.get(chainId)?.status).toBe('executing');
    expect(activeService.runtimeW3AdmissionBlocker(task.id)).toMatch(/unique current DT-reviewed/i);
    expect(agents.create).not.toHaveBeenCalled();
    expect(agents.resume).not.toHaveBeenCalled();
    expect(state.tasks.get(task.id)?.status).toBe('ready');
    expect([...state.runtime.attempts.values()].find(attempt => attempt.identity.attemptId === identity.attemptId)?.status).toBe('reserved');
    expect(state.events.some(event => event.taskId === task.id && event.kind === 'runtime/interrupted')).toBe(false);
  });

  it('moves the chain to awaiting-human-acceptance and keeps W3 uncreated', async () => {
    const { service, store, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();

    await service.requestHumanAcceptance({
      chainId,
      candidate: boundCandidate(service, chainId, deliveryId, dtReviewTaskId),
    }, 'system');

    const state = service.snapshotSync();
    expect(state.chains.get(chainId)?.status).toBe('awaiting-human-acceptance');
    expect(state.acceptances?.candidates.get(chainId)).toMatchObject({
      round: 1, candidateDigest: currentAcceptanceDigest(service, chainId), finalDTaskId: deliveryId,
    });
    expect([...state.tasks.values()].some(task => task.chainId === chainId && task.mode === 'kb')).toBe(false);
  });

  it('refuses a non-human acceptance and a model claiming the user passed', async () => {
    const { service, store, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    await service.requestHumanAcceptance({
      chainId,
      candidate: boundCandidate(service, chainId, deliveryId, dtReviewTaskId),
    }, 'system');

    await expect(service.recordHumanAcceptance({
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId),
      results: candidate.scenarios.map(scenario => ({
        ref: scenario.ref, status: 'passed' as const, detail: '', evidenceRefs: [], updatedAt: 1,
      })),
    }, 'd')).rejects.toThrow(/permission denied/);
    expect(service.snapshotSync().chains.get(chainId)?.status).toBe('awaiting-human-acceptance');
  });

  it('does not treat the human actor constant as a source proof for issues or pass', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    const current = boundCandidate(service, chainId, deliveryId, dtReviewTaskId);
    await service.requestHumanAcceptance({ chainId, candidate: current }, 'system');
    const before = service.snapshotSync().events.length;
    await expect(service.submitAcceptanceIssues({
      chainId, round: 1, candidateDigest: current.candidateDigest,
      issues: [{ ref: 'S-1', detail: 'the tab does not open' }],
      reworkTitle: 'rework', reworkBody: 'fix', dtTitle: 'review', dtBody: 'check',
    }, 'human')).rejects.toThrow(/authenticated human source/);
    await expect(service.grantAcceptanceConfirmation({
      chainId, round: 1, candidateDigest: current.candidateDigest,
      results: current.scenarios.map(scenario => ({
        ref: scenario.ref, status: 'passed' as const, detail: '', evidenceRefs: [], updatedAt: 1,
      })),
    }, 'human')).rejects.toThrow(/authenticated human source/);
    expect(service.snapshotSync().events).toHaveLength(before);
    expect(service.snapshotSync().tasks.get(deliveryId)?.status).toBe('done');
  });

  it('rejects issue and pass source proofs whose digest does not bind the submitted content', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    const current = boundCandidate(service, chainId, deliveryId, dtReviewTaskId);
    await service.requestHumanAcceptance({ chainId, candidate: current }, 'system');
    const before = service.snapshotSync().events.length;
    const issues = [{ ref: 'S-1', detail: 'the tab does not open' }];
    const issueInput = {
      chainId, round: 1, candidateDigest: current.candidateDigest, issues,
      reworkTitle: 'rework', reworkBody: 'fix', dtTitle: 'review', dtBody: 'check',
    };
    await expect(service.submitAcceptanceIssues(issueInput, 'human', {
      ...userQuestionsIssueSource(issueInput), actionDigest: '0'.repeat(64),
    })).rejects.toThrow(/authenticated human source/);

    const results = current.scenarios.map(scenario => ({
      ref: scenario.ref, status: 'passed' as const, detail: '', evidenceRefs: [], updatedAt: 1,
    }));
    const passInput = {
      chainId, round: 1, candidateDigest: current.candidateDigest, results,
    };
    await expect(service.grantAcceptanceConfirmation({
      ...passInput,
      source: { ...userQuestionsPassSource(passInput), actionDigest: '0'.repeat(64) },
    }, 'human')).rejects.toThrow(/authenticated human source/);
    expect(service.snapshotSync().events).toHaveLength(before);
  });

  it('keeps an issue batch open when the old delivery is requested as a later candidate round', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    const chainCandidate = boundCandidate(service, chainId, deliveryId, dtReviewTaskId);
    await service.requestHumanAcceptance({ chainId, candidate: chainCandidate }, 'system');

    await submitHumanIssues(service, {
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId),
      issues: [{ ref: 'S-1', detail: 'the panel does not open' }],
      reworkTitle: 'rework', reworkBody: 'body', dtTitle: 'dt', dtBody: 'body',
    });
    expect(service.snapshotSync().acceptances?.batches.get(chainId)?.[0]?.closedAt ?? null).toBeNull();

    await expect(service.requestHumanAcceptance({
      chainId, candidate: boundCandidate(service, chainId, deliveryId, dtReviewTaskId, { round: 2 }),
    }, 'system')).rejects.toThrow(/open issue batch/);
    const state = service.snapshotSync();
    expect(state.acceptances?.candidates.get(chainId)).toMatchObject({ round: 1 });
    expect(state.acceptances?.batches.get(chainId)?.[0]?.closedAt ?? null).toBeNull();
  });

  it('does not accept the old candidate while its submitted issue batch is still open', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    const chainCandidate = boundCandidate(service, chainId, deliveryId, dtReviewTaskId);
    await service.requestHumanAcceptance({ chainId, candidate: chainCandidate }, 'system');
    await submitHumanIssues(service, {
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId),
      issues: [{ ref: 'S-1', detail: 'the tab does not open' }],
      reworkTitle: 'rework', reworkBody: 'fix', dtTitle: 'dt', dtBody: 'review',
    });
    const passInput = {
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId),
      results: chainCandidate.scenarios.map(scenario => ({
        ref: scenario.ref, status: 'passed' as const, detail: '', evidenceRefs: [], updatedAt: 1,
      })),
    };

    await expect(grantUserQuestionsPass(service, passInput)).rejects.toThrow(/issue batch.*still open/i);
    const state = service.snapshotSync();
    expect(state.acceptances?.acceptances.get(chainId)).toBeUndefined();
    expect(state.events.some(event => event.kind === 'acceptance/confirmation-granted')).toBe(false);
    expect(state.acceptances?.batches.get(chainId)?.[0]?.closedAt ?? null).toBeNull();
  });

  it('replays an identical confirmed acceptance without appending another grant or pass event', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    const chainCandidate = boundCandidate(service, chainId, deliveryId, dtReviewTaskId);
    await service.requestHumanAcceptance({ chainId, candidate: chainCandidate }, 'system');
    const passInput = {
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId),
      results: chainCandidate.scenarios.map(scenario => ({
        ref: scenario.ref, status: 'passed' as const, detail: 'checked', evidenceRefs: [], updatedAt: 1,
      })),
    };
    const confirmation = await grantUserQuestionsPass(service, passInput);
    await service.recordHumanAcceptance({ ...passInput, confirmation }, 'human');
    const before = service.snapshotSync().events.length;
    const replayInput = {
      ...passInput,
      results: passInput.results.map(result => ({ ...result, updatedAt: 2 })),
    };

    await expect(grantUserQuestionsPass(service, replayInput)).resolves.toBe(confirmation);
    await service.recordHumanAcceptance({ ...replayInput, confirmation }, 'human');

    const state = service.snapshotSync();
    expect(state.events).toHaveLength(before);
    expect(state.events.filter(event => event.kind === 'acceptance/confirmation-granted')).toHaveLength(1);
    expect(state.events.filter(event => event.kind === 'acceptance/passed')).toHaveLength(1);
  });

  it('does not grant a changed pass after the candidate is already accepted', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    const chainCandidate = boundCandidate(service, chainId, deliveryId, dtReviewTaskId);
    await service.requestHumanAcceptance({ chainId, candidate: chainCandidate }, 'system');
    const passInput = {
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId),
      results: chainCandidate.scenarios.map(scenario => ({
        ref: scenario.ref, status: 'passed' as const, detail: 'checked', evidenceRefs: [], updatedAt: 1,
      })),
    };
    const confirmation = await grantUserQuestionsPass(service, passInput);
    await service.recordHumanAcceptance({ ...passInput, confirmation }, 'human');
    const before = service.snapshotSync().events.length;

    await expect(grantUserQuestionsPass(service, {
      ...passInput,
      results: passInput.results.map(result => ({ ...result, detail: 'different judgement' })),
    })).rejects.toThrow(/already accepted|different results/i);
    expect(service.snapshotSync().events).toHaveLength(before);
  });

  it('refuses an acceptance for a stale candidate', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    await service.requestHumanAcceptance({
      chainId,
      candidate: boundCandidate(service, chainId, deliveryId, dtReviewTaskId),
    }, 'system');

    await expect(service.recordHumanAcceptance({
      chainId, round: 1, candidateDigest: 'digest-other',
      results: candidate.scenarios.map(scenario => ({
        ref: scenario.ref, status: 'passed' as const, detail: '', evidenceRefs: [], updatedAt: 1,
      })),
    }, 'human')).rejects.toThrow(/does not match the current candidate/);
  });

  it('does not issue a pass confirmation while a mandatory scenario is still pending', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    await service.requestHumanAcceptance({
      chainId,
      candidate: boundCandidate(service, chainId, deliveryId, dtReviewTaskId),
    }, 'system');
    const before = service.snapshotSync().events.length;
    await expect(grantUserQuestionsPass(service, {
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId),
      results: [{ ref: 'S-1', status: 'passed', detail: '', evidenceRefs: [], updatedAt: 1 }],
    })).rejects.toThrow(/acceptance is not complete/);
    const state = service.snapshotSync();
    expect(state.events).toHaveLength(before);
    expect(state.events.some(event => event.kind === 'acceptance/confirmation-granted')).toBe(false);
    expect(state.chains.get(chainId)?.status).toBe('awaiting-human-acceptance');
  });

  it('refuses an acceptance that carries no human confirmation', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    const chainCandidate = boundCandidate(service, chainId, deliveryId, dtReviewTaskId);
    await service.requestHumanAcceptance({ chainId, candidate: chainCandidate }, 'system');

    // The constant actor string is not a proof that a real person answered:
    // without the confirmation the human channel issued, the acceptance is
    // refused.
    await expect(service.recordHumanAcceptance({
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId),
      results: chainCandidate.scenarios.map(scenario => ({
        ref: scenario.ref, status: 'passed' as const, detail: '', evidenceRefs: [], updatedAt: 1,
      })),
    }, 'human')).rejects.toThrow(/requires a human confirmation/);
    expect(service.snapshotSync().chains.get(chainId)?.status).toBe('awaiting-human-acceptance');
  });

  it('refuses a confirmation that the human channel never issued', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    const chainCandidate = boundCandidate(service, chainId, deliveryId, dtReviewTaskId);
    await service.requestHumanAcceptance({ chainId, candidate: chainCandidate }, 'system');

    // A confirmation that was not issued by the human channel is refused even
    // when it matches the candidate identity.
    await expect(service.recordHumanAcceptance({
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId),
      results: chainCandidate.scenarios.map(scenario => ({
        ref: scenario.ref, status: 'passed' as const, detail: '', evidenceRefs: [], updatedAt: 1,
      })),
      confirmation: 'not-issued-by-the-human-channel',
    }, 'human')).rejects.toThrow(/does not match the current candidate/);
  });

  it('rejects confirmation reuse when scenario results change after the user answered', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    const chainCandidate = boundCandidate(service, chainId, deliveryId, dtReviewTaskId);
    await service.requestHumanAcceptance({ chainId, candidate: chainCandidate }, 'system');
    const confirmedResults = chainCandidate.scenarios.map(scenario => ({
      ref: scenario.ref, status: 'passed' as const, detail: 'checked in UI', evidenceRefs: [], updatedAt: 1,
    }));
    const confirmation = await grantUserQuestionsPass(service, {
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId), results: confirmedResults,
    });
    await expect(service.recordHumanAcceptance({
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId), confirmation,
      results: confirmedResults.map(result => ({ ...result, detail: 'different content' })),
    }, 'human')).rejects.toThrow(/confirmation does not match/);
  });

  it('accepts every mandatory scenario and returns the chain to executing', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    await service.requestHumanAcceptance({
      chainId,
      candidate: boundCandidate(service, chainId, deliveryId, dtReviewTaskId),
    }, 'system');

    const confirmation = await grantUserQuestionsPass(service, {
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId),
      results: candidate.scenarios.map(scenario => ({
        ref: scenario.ref, status: 'passed' as const, detail: '', evidenceRefs: [], updatedAt: 1,
      })),
    });
    await service.recordHumanAcceptance({
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId),
      results: candidate.scenarios.map(scenario => ({
        ref: scenario.ref, status: 'passed' as const, detail: '', evidenceRefs: [], updatedAt: 1,
      })),
      confirmation,
    }, 'human');

    const state = service.snapshotSync();
    expect(state.chains.get(chainId)?.status).toBe('executing');
    expect(state.acceptances?.acceptances.get(chainId)).toMatchObject({
      round: 1, candidateDigest: currentAcceptanceDigest(service, chainId), acceptedBy: 'human',
    });
  });

  it('keeps a draft out of the acceptance state', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    await service.requestHumanAcceptance({
      chainId,
      candidate: boundCandidate(service, chainId, deliveryId, dtReviewTaskId),
    }, 'system');

    await service.saveAcceptanceDraft({
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId),
      notes: ['maybe the tab is slow'], results: [],
    }, 'human');

    const state = service.snapshotSync();
    expect(state.acceptances?.drafts.get(chainId)?.notes).toEqual(['maybe the tab is slow']);
    expect(state.acceptances?.acceptances.size).toBe(0);
    expect(state.chains.get(chainId)?.status).toBe('awaiting-human-acceptance');
  });

  it('creates exactly one rework D and one DT re-review per submitted batch', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    await service.requestHumanAcceptance({
      chainId,
      candidate: boundCandidate(service, chainId, deliveryId, dtReviewTaskId),
    }, 'system');
    const input = {
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId),
      issues: [{ ref: 'S-1', detail: 'the tab does not open' }],
      reworkTitle: 'unbound D title', reworkBody: 'unconfirmed D instructions',
      dtTitle: 'unbound DT title', dtBody: 'unconfirmed DT instructions',
    };

    const first = await submitHumanIssues(service, input);
    const replay = await submitHumanIssues(service, input);

    expect(replay.batch.batchId).toBe(first.batch.batchId);
    expect(replay.events).toHaveLength(0);
    const state = service.snapshotSync();
    // The fixture already holds one D delivery and one DT review; the batch
    // adds exactly one rework D and one DT re-review.
    const dCards = [...state.tasks.values()].filter(task => task.chainId === chainId && task.assignee === 'd');
    const dtCards = [...state.tasks.values()].filter(task => task.chainId === chainId && task.assignee === 'dt');
    expect(dCards).toHaveLength(2);
    expect(dtCards).toHaveLength(2);
    const rework = dCards.find(task => task.id !== deliveryId)!;
    const reReview = dtCards.find(task => task.id !== dtReviewTaskId)!;
    expect(rework.title).toBe('D 返工（人工验收问题）');
    expect(reReview.title).toBe('DT 复审（人工验收问题）');
    expect(rework.body).toBe('S-1: the tab does not open');
    expect(reReview.body).toBe('S-1: the tab does not open');
    expect(reReview.parents).toEqual([rework.id]);
    expect(rework.body).toContain('S-1: the tab does not open');
    expect(reReview.body).toContain('S-1: the tab does not open');
    expect(state.acceptances?.batches.get(chainId)).toHaveLength(1);
    expect(state.chains.get(chainId)?.status).toBe('executing');
  });

  it('returns the committed batch for concurrent identical issue submissions', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    await service.requestHumanAcceptance({
      chainId, candidate: boundCandidate(service, chainId, deliveryId, dtReviewTaskId),
    }, 'system');
    const input = {
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId),
      issues: [{ ref: 'S-1', detail: 'the tab does not open' }],
      reworkTitle: 'rework', reworkBody: 'fix', dtTitle: 'review', dtBody: 'check',
    };

    const [first, replay] = await Promise.all([
      submitHumanIssues(service, input),
      submitHumanIssues(service, input),
    ]);

    expect(replay.batch).toEqual(first.batch);
    expect([first.events.length, replay.events.length].sort()).toEqual([0, 3]);
    const state = service.snapshotSync();
    expect(state.acceptances?.batches.get(chainId)).toHaveLength(1);
    expect([...state.tasks.values()].filter(task => task.chainId === chainId && task.assignee === 'd')).toHaveLength(2);
    expect([...state.tasks.values()].filter(task => task.chainId === chainId && task.assignee === 'dt')).toHaveLength(2);
  });

  it('replays a committed issue batch after service reconstruction', async () => {
    const { service, store, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    await service.requestHumanAcceptance({
      chainId, candidate: boundCandidate(service, chainId, deliveryId, dtReviewTaskId),
    }, 'system');
    const input = {
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId),
      issues: [{ ref: 'S-1', detail: 'the tab does not open' }],
      reworkTitle: 'rework', reworkBody: 'fix', dtTitle: 'review', dtBody: 'check',
    };
    const first = await submitHumanIssues(service, input);
    const restarted = new KanbanService(store);
    const before = restarted.snapshotSync().events.length;

    const replay = await submitHumanIssues(restarted, input);

    expect(replay.batch).toEqual(first.batch);
    expect(replay.events).toEqual([]);
    expect(restarted.snapshotSync().events).toHaveLength(before);
  });

  it('rejects concurrent different issue batches for the same candidate', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    await service.requestHumanAcceptance({
      chainId, candidate: boundCandidate(service, chainId, deliveryId, dtReviewTaskId),
    }, 'system');
    const input = {
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId),
      issues: [{ ref: 'S-1', detail: 'the tab does not open' }],
      reworkTitle: 'rework', reworkBody: 'fix', dtTitle: 'review', dtBody: 'check',
    };

    const [first, second] = await Promise.allSettled([
      submitHumanIssues(service, input),
      submitHumanIssues(service, { ...input, issues: [{ ref: 'S-2', detail: 'the page does not save' }] }),
    ]);

    expect(first.status).toBe('fulfilled');
    expect(second.status).toBe('rejected');
    if (second.status === 'rejected') expect(second.reason.message).toMatch(/open issue batch|awaiting human acceptance/);
    const state = service.snapshotSync();
    expect(state.acceptances?.batches.get(chainId)).toHaveLength(1);
    expect([...state.tasks.values()].filter(task => task.chainId === chainId && task.assignee === 'd')).toHaveLength(2);
    expect([...state.tasks.values()].filter(task => task.chainId === chainId && task.assignee === 'dt')).toHaveLength(2);
  });

  it('rejects an issue submission after the accepted rework advances the candidate', async () => {
    const { service, store, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    const current = boundCandidate(service, chainId, deliveryId, dtReviewTaskId);
    await service.requestHumanAcceptance({ chainId, candidate: current }, 'system');
    await submitHumanIssues(service, {
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId),
      issues: [{ ref: 'S-1', detail: 'the tab does not open' }],
      reworkTitle: 'rework', reworkBody: 'fix', dtTitle: 'review', dtBody: 'check',
    });
    const next = await acceptedReworkCandidate({ service, store, chainId, round: 2 });
    await next.service.requestHumanAcceptance({ chainId, candidate: next.candidate }, 'system');
    await expect(submitHumanIssues(next.service, {
      chainId, round: 1, candidateDigest: current.candidateDigest,
      issues: [{ ref: 'S-2', detail: 'the page does not save' }],
      reworkTitle: 'rework', reworkBody: 'fix', dtTitle: 'review', dtBody: 'check',
    })).rejects.toThrow(/does not match the current candidate/);

    const state = next.service.snapshotSync();
    expect(state.acceptances?.candidates.get(chainId)?.round).toBe(2);
    expect(state.acceptances?.batches.get(chainId)?.[0]?.closedAt).toBeTypeOf('number');
    expect([...state.tasks.values()].filter(task => task.chainId === chainId && task.assignee === 'd')).toHaveLength(2);
    expect([...state.tasks.values()].filter(task => task.chainId === chainId && task.assignee === 'dt')).toHaveLength(2);
  });

  it('refuses a model-authored issue submission', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    await service.requestHumanAcceptance({
      chainId,
      candidate: boundCandidate(service, chainId, deliveryId, dtReviewTaskId),
    }, 'system');

    await expect(submitHumanIssues(service, {
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId),
      issues: [{ ref: 'S-1', detail: 'the tab does not open' }],
      reworkTitle: 'rework D', reworkBody: 'fix S-1',
      dtTitle: 'DT re-review', dtBody: 're-check S-1',
    }, 'v')).rejects.toThrow(/permission denied/);
    expect([...service.snapshotSync().tasks.values()]
      .filter(task => task.chainId === chainId && task.assignee === 'd')).toHaveLength(1);
  });

  it('does not create a card for a draft with several issues', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    await service.requestHumanAcceptance({
      chainId,
      candidate: boundCandidate(service, chainId, deliveryId, dtReviewTaskId),
    }, 'system');

    await service.saveAcceptanceDraft({
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId),
      notes: ['issue one', 'issue two'], results: [],
    }, 'human');

    expect([...service.snapshotSync().tasks.values()]
      .filter(task => task.chainId === chainId && task.assignee === 'd')).toHaveLength(1);
  });

  it('rejects a late draft for an obsolete candidate without replacing the current draft', async () => {
    const { service, store, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    const first = boundCandidate(service, chainId, deliveryId, dtReviewTaskId);
    await service.requestHumanAcceptance({ chainId, candidate: first }, 'system');
    await submitHumanIssues(service, {
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId),
      issues: [{ ref: 'S-1', detail: 'the panel does not open' }],
      reworkTitle: 'rework', reworkBody: 'body', dtTitle: 'dt', dtBody: 'body',
    });
    const next = await acceptedReworkCandidate({ service, store, chainId, round: 2 });
    await next.service.requestHumanAcceptance({ chainId, candidate: next.candidate }, 'system');
    await next.service.saveAcceptanceDraft({
      chainId, round: 2, candidateDigest: currentAcceptanceDigest(next.service, chainId), notes: ['current'], results: [],
    }, 'human');
    const before = next.service.snapshotSync().events.length;
    await expect(next.service.saveAcceptanceDraft({
      chainId, round: 1, candidateDigest: first.candidateDigest, notes: ['late'], results: [],
    }, 'human')).rejects.toThrow(/current candidate/);
    expect(next.service.snapshotSync().events).toHaveLength(before);
    expect(next.service.snapshotSync().acceptances?.drafts.get(chainId)?.notes).toEqual(['current']);
  });

  it('persists discussion and collected issue drafts across service reconstruction', async () => {
    const { service, store, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    await service.requestHumanAcceptance({
      chainId, candidate: boundCandidate(service, chainId, deliveryId, dtReviewTaskId),
    }, 'system');
    await service.saveAcceptanceDraft({
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId), notes: ['discussion'],
      issues: [{ ref: 'S-1', detail: 'repro steps saved' }], results: [],
    }, 'human');
    const restored = new KanbanService(store);
    expect(restored.snapshotSync().acceptances?.drafts.get(chainId)).toMatchObject({
      round: 1, candidateDigest: currentAcceptanceDigest(service, chainId), notes: ['discussion'],
      issues: [{ ref: 'S-1', detail: 'repro steps saved' }],
    });
  });

  it('refuses W3 while the chain is still awaiting a human acceptance', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    await service.requestHumanAcceptance({
      chainId,
      candidate: boundCandidate(service, chainId, deliveryId, dtReviewTaskId),
    }, 'system');

    const gate = (service as unknown as {
      checkHumanAcceptanceForW3(chainId: string, finalDTaskId: string): string | null;
    }).checkHumanAcceptanceForW3(chainId, deliveryId);

    expect(gate).toBeTruthy();
  });

  it('rejects a human-acceptance candidate whose code digest differs from DT evidence', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    await expect(service.requestHumanAcceptance({
      chainId, candidate: boundCandidate(service, chainId, deliveryId, dtReviewTaskId, { codeDigest: 'e'.repeat(64) }),
    }, 'system')).rejects.toThrow(/code digest does not match/);
  });

  it('rejects an untrusted candidate digest even when its codeDigest matches DT', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    const current = boundCandidate(service, chainId, deliveryId, dtReviewTaskId);
    await expect(service.requestHumanAcceptance({
      chainId, candidate: { ...current, candidateDigest: 'digest-1' },
    }, 'system')).rejects.toThrow(/candidate digest/);
  });

  it('rejects an acceptance candidate that omits an approved human scenario', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    const current = boundCandidate(service, chainId, deliveryId, dtReviewTaskId);
    await expect(service.requestHumanAcceptance({
      chainId, candidate: { ...current, scenarios: current.scenarios.slice(0, 1) },
    }, 'system')).rejects.toThrow(/approved human scenarios/);
  });


  it('refuses to request acceptance without a DT-bound code digest', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    const { codeDigest: _ignored, ...withoutDigest } = boundCandidate(service, chainId, deliveryId, dtReviewTaskId);
    await expect(service.requestHumanAcceptance({
      chainId, candidate: withoutDigest,
    }, 'system')).rejects.toThrow(/code digest/);
  });

  it('refuses an acceptance candidate round regression', async () => {
    const { service, store, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    const firstRound = boundCandidate(service, chainId, deliveryId, dtReviewTaskId);
    await service.requestHumanAcceptance({ chainId, candidate: firstRound }, 'system');
    await submitHumanIssues(service, {
      chainId, round: firstRound.round, candidateDigest: firstRound.candidateDigest,
      issues: [{ ref: 'S-1', detail: 'retake after rework' }],
      reworkTitle: 'rework', reworkBody: 'body', dtTitle: 'dt', dtBody: 'body',
    });
    const next = await acceptedReworkCandidate({ service, store, chainId, round: 2 });
    await next.service.requestHumanAcceptance({ chainId, candidate: next.candidate }, 'system');
    const before = next.service.snapshotSync().events.length;
    await expect(next.service.requestHumanAcceptance({ chainId, candidate: firstRound }, 'system'))
      .rejects.toThrow(/round must advance/);
    expect(next.service.snapshotSync().events).toHaveLength(before);
    expect(next.service.snapshotSync().acceptances?.candidates.get(chainId)?.round).toBe(2);
  });

  it('replays an identical candidate request without appending a second event', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    const request = { chainId, candidate: boundCandidate(service, chainId, deliveryId, dtReviewTaskId) };
    const first = await service.requestHumanAcceptance(request, 'system');
    const eventCount = service.snapshotSync().events.length;
    const replay = await service.requestHumanAcceptance(request, 'system');
    expect(replay.seq).toBe(first.seq);
    expect(service.snapshotSync().events).toHaveLength(eventCount);
  });

  it('refuses a candidate when the same delivery has multiple accepted DT reviews under the active contract', async () => {
    const { service, store, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    const active = service.snapshotSync().contracts!.active.get(chainId)!;
    const duplicateTask = { ...service.snapshotSync().tasks.get(dtReviewTaskId)!, id: 'review-dt-duplicate' };
    await store.append({ chainId, taskId: duplicateTask.id, kind: 'task/created', author: 'system', at: Date.now(), payload: duplicateTask });
    await service.snapshot();
    await service.appendContractEvent({
      type: 'contract/review-recorded', chainId,
      review: {
        reviewTaskId: 'review-dt-duplicate',
        target: { kind: 'delivery', taskId: deliveryId, policyRef: active.policyRef,
          planRef: active.planRef!, codeDigest: 'c'.repeat(64) },
        result: { path: 'objects/dup.json', sha256: 'd'.repeat(64), mediaType: 'application/json', complete: true },
        reasonKind: 'accepted',
      },
    }, 'review-dt-duplicate');
    await expect(service.requestHumanAcceptance({
      chainId, candidate: boundCandidate(service, chainId, deliveryId, dtReviewTaskId),
    }, 'system')).rejects.toThrow(/DT review that accepted the delivery/);
  });

  it('refuses W3 before any acceptance was even requested when the contract has a mandatory human target', async () => {
    const { service, chainId, deliveryId } = await humanContractChainFixture();

    const gate = (service as unknown as {
      checkHumanAcceptanceForW3(chainId: string, finalDTaskId: string): string | null;
    }).checkHumanAcceptanceForW3(chainId, deliveryId);

    expect(gate).toMatch(/mandatory human scenarios/);
  });

  it('admits W3 only after the acceptance applies to the current candidate', async () => {
    const { service, chainId, deliveryId, dtReviewTaskId } = await humanContractChainFixture();
    await service.requestHumanAcceptance({
      chainId,
      candidate: boundCandidate(service, chainId, deliveryId, dtReviewTaskId),
    }, 'system');
    const gate = (service as unknown as {
      checkHumanAcceptanceForW3(chainId: string, finalDTaskId: string): string | null;
    }).checkHumanAcceptanceForW3(chainId, deliveryId);
    expect(gate).not.toBeNull();

    const confirmation = await grantUserQuestionsPass(service, {
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId),
      results: candidate.scenarios.map(scenario => ({
        ref: scenario.ref, status: 'passed' as const, detail: '', evidenceRefs: [], updatedAt: 1,
      })),
    });
    await service.recordHumanAcceptance({
      chainId, round: 1, candidateDigest: currentAcceptanceDigest(service, chainId),
      results: candidate.scenarios.map(scenario => ({
        ref: scenario.ref, status: 'passed' as const, detail: '', evidenceRefs: [], updatedAt: 1,
      })),
      confirmation,
    }, 'human');

    const admitted = (service as unknown as {
      checkHumanAcceptanceForW3(chainId: string, finalDTaskId: string): string | null;
    }).checkHumanAcceptanceForW3(chainId, deliveryId);
    expect(admitted).toBeNull();
  });

  it('does not gate a chain whose approved contract leaves nothing to a person', async () => {
    // The plain fixture's contract has one mandatory target that the plan
    // verifies automatically, so no human scenario exists and the chain is
    // admitted by the approved contract alone.
    const { service, chainId } = await adoptedChainFixture();
    const gate = (service as unknown as {
      checkHumanAcceptanceForW3(chainId: string, finalDTaskId: string): string | null;
    }).checkHumanAcceptanceForW3(chainId, 'd-task');

    expect(gate).toBeNull();
  });
});

