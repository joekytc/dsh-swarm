import { describe, expect, it, vi } from 'vitest';
import { buildRuntimeView } from '../../src/dispatcher/runtime-view.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { canonicalDigest, type ContractEvent, type GreenFailureEntry, type RunAssessment, type RunOrigin, type RunRecord } from '../../src/domain/execution-contract.js';
import type { KanbanEvent, Task } from '../../src/domain/types.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import { runtimeControlFor } from '../../src/services/runtime-control.js';
import type { RuntimeIdentity } from '../../src/domain/runtime-execution.js';
import { quiescenceHostStub } from '../helpers/v2-admission-fixture.js';

class ContractBatchStore extends FileEventStore {
  readonly batches: Array<Omit<KanbanEvent, 'seq'>[]> = [];
  failNextContractBatch = false;

  override async appendBatch(events: Omit<KanbanEvent, 'seq'>[]): Promise<KanbanEvent[]> {
    if (this.failNextContractBatch && events.some((event) => event.kind.startsWith('contract/'))) {
      this.failNextContractBatch = false;
      throw new Error('injected contract appendBatch failure');
    }
    this.batches.push(events);
    return super.appendBatch(events);
  }
}

type RunSeed = {
  id: string;
  requestId: string;
  assessmentId: string;
  origin?: RunOrigin;
  category?: RunAssessment['category'];
  failureObligationIds?: readonly string[];
  producer?: RunAssessment['producer'];
  authorTaskId?: string | null;
  evidenceArtifact?: RunRecord['stdout'];
  afterInputDigest?: string;
  exitCode?: number | null;
  signal?: string | null;
  timedOut?: boolean;
  aborted?: boolean;
  infrastructureError?: string | null;
};

function task(chainId: string, id: string, assignee: 'd' | 'p', sessionId: string): Task {
  return {
    id, chainId, title: assignee.toUpperCase(), body: '', assignee,
    status: 'todo', mode: assignee === 'd' ? 'execute' : 'openspec', priority: 1,
    parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [], sessionId,
    reworkOfTaskId: null, resumeSessionId: null, reviewAttempt: 0,
    reviewStatus: 'not-required', capabilities: null,
  };
}

async function appendContract(store: FileEventStore, event: ContractEvent, taskId: string | null): Promise<void> {
  const payload = Object.fromEntries(Object.entries(event).filter(([key]) => key !== 'type'));
  await store.append({
    chainId: event.chainId, taskId, kind: event.type, payload, author: 'system', at: Date.now(),
  });
}

async function contractServiceFixture(options: {
  chainId?: string;
  taskId?: string;
  producerTaskId?: string;
  sessionId?: string;
  targetRun?: RunSeed;
  extraRuns?: readonly RunSeed[];
  priorDebits?: number;
  budgetLimit?: number;
  runtimeAdopted?: boolean;
  multiObligation?: boolean;
} = {}) {
  const f = contractFixture();
  const chainId = options.chainId ?? f.chainId;
  if (options.multiObligation) {
    const item = { ...f.item, obligationIds: ['obligation-a', 'obligation-b'] };
    const planBody = { ...f.plan.body, items: [item] };
    const planRef = { ...f.plan.ref, digest: canonicalDigest(planBody) };
    f.item = item;
    f.plan = { ...f.plan, ref: planRef, body: planBody };
    f.run = { ...f.run, planRef, obligationIds: item.obligationIds };
    f.index.plans.set(planRef.id, f.plan);
    f.index.active.set(chainId, { policyRef: f.policy.ref, planRef });
  }
  const taskId = options.taskId ?? f.run.taskId;
  const producerTaskId = options.producerTaskId ?? 'p-task';
  const sessionId = options.sessionId ?? f.run.sessionId;
  const target: RunSeed = options.targetRun ?? {
    id: f.run.id, requestId: f.run.requestId, assessmentId: 'assessment-failure',
  };
  let runtimeIdentity: RuntimeIdentity | undefined;
  const store = new ContractBatchStore(f.tempDir);
  const at = Date.now();
  await store.append({
    chainId, taskId: null, kind: 'chain/created', author: 'system', at,
    payload: {
      id: chainId, title: 'contract', status: 'planning', rootTaskId: taskId,
      specCardId: null, ownerSessionId: 'owner-session', workspaceDir: null,
      checklistContractVersion: null, executionContractVersion: 2,
      capabilities: null, createdAt: at,
    },
  });
  if (options.runtimeAdopted) {
    await store.append({ chainId, taskId: null, kind: 'chain/executing', payload: {}, author: 'system', at });
  }
  const dTask = task(chainId, taskId, 'd', sessionId);
  const pTask = task(chainId, producerTaskId, 'p', 'kbn-' + producerTaskId);
  await store.append({ chainId, taskId: dTask.id, kind: 'task/created', payload: { ...dTask }, author: 'v', at });
  await store.append({ chainId, taskId: pTask.id, kind: 'task/created', payload: { ...pTask }, author: 'v', at });
  if (options.runtimeAdopted) {
    const target = { kind: 'task' as const, chainId, taskId };
    const identity: RuntimeIdentity = { target, roundId: 'round-green', attemptId: 'attempt-green', sessionId };
    runtimeIdentity = identity;
    await store.append({ chainId, taskId: null, kind: 'runtime/adopted', payload: { version: 1, policySnapshot: DEFAULT_RUNTIME_POLICY }, author: 'system', at });
    await store.append({ chainId, taskId, kind: 'runtime/round-opened', payload: {
      target, roundId: identity.roundId, previousRoundId: null, cause: 'initial',
      controlRef: 'initial:' + JSON.stringify(['task', chainId, taskId]), policySnapshot: DEFAULT_RUNTIME_POLICY,
    }, author: 'system', at });
    await store.append({ chainId, taskId, kind: 'runtime/attempt-reserved', payload: {
      identity, ordinal: 1, launchRequestId: 'launch-green',
    }, author: 'system', at });
    await store.appendBatch([
      { chainId, taskId, kind: 'task/claimed', payload: {}, author: 'system', at },
      { chainId, taskId, kind: 'runtime/attempt-started', payload: {
        identity, turn: 1, step: 1, sessionStartSeq: 0,
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      }, author: 'system', at },
    ]);
  } else {
    await store.append({ chainId, taskId: dTask.id, kind: 'task/claimed', payload: {}, author: 'system', at });
  }

  const approval = f.index.approvals.get('approval-a')!;
  await appendContract(store, { type: 'contract/policy-approved', chainId, policy: f.policy, approval }, null);
  await appendContract(store, { type: 'contract/plan-proposed', chainId, plan: f.plan, producerTaskId }, producerTaskId);
  await appendContract(store, {
    type: 'contract/plan-adopted', chainId, planRef: f.plan.ref,
    expectedPolicyRef: f.policy.ref, expectedPlanRef: null, basisRefs: ['pt-pass'],
    budgetSnapshot: Object.fromEntries(f.item.obligationIds.map(id => [id, options.budgetLimit ?? 5])),
    obligationBindings: [{ itemId: f.item.id, obligationIds: f.item.obligationIds, basisRefs: ['approved-obligation'] }],
  }, null);

  const qualityWindowIds = new Map<string, string>();
  if (options.runtimeAdopted) {
    const policyRef = `${f.policy.ref.id}@${f.policy.ref.revision}:${f.policy.ref.digest}`;
    const planRef = `${f.plan.ref.id}@${f.plan.ref.revision}:${f.plan.ref.digest}`;
    for (const item of f.plan.body.items.filter(value => value.method === 'automated')) {
      for (const obligationId of item.obligationIds) {
        const id = `quality-initial-${chainId}-${obligationId}`;
        qualityWindowIds.set(obligationId, id);
        const currentSeq = store.readAllSync().at(-1)?.seq ?? -1;
        const controlRef = `initial-plan:${chainId}:${planRef}`;
        await store.append({
          chainId, taskId: null, kind: 'runtime/quality-extension-granted',
          payload: { window: {
            id, chainId, scope: { kind: 'green', obligationId }, grantRef: controlRef,
            policyRef, planRef, limit: options.budgetLimit ?? 5,
            startingSeq: currentSeq + 1, createdByControlId: controlRef,
          }, controlRef, expectedContractRefs: [policyRef, planRef] },
          author: 'system', at: Date.now(),
        });
      }
    }
  }

  const seeds = [...(options.extraRuns ?? []), target];
  const assessments = new Map<string, RunAssessment>();
  const runs = new Map<string, RunRecord>();
  for (const [index, seed] of seeds.entries()) {
    const run: RunRecord = {
      ...f.run,
      id: seed.id,
      requestId: seed.requestId,
      chainId,
      taskId,
      sessionId,
      origin: seed.origin ?? 'd-gate',
      before: f.code,
      after: seed.afterInputDigest
        ? { ...f.code, inputDigest: seed.afterInputDigest }
        : f.code,
      startedAt: index + 2,
      endedAt: index + 3,
      process: {
        ...f.run.process,
        exitCode: seed.exitCode === undefined ? 1 : seed.exitCode,
        signal: seed.signal ?? null,
        timedOut: seed.timedOut ?? false,
        aborted: seed.aborted ?? false,
        infrastructureError: seed.infrastructureError ?? null,
      },
    };
    const selectedFiles = ['tests/a.test.ts'];
    const resolved = {
      request: {
        requestId: run.requestId, chainId, taskId, itemId: f.item.id, origin: run.origin,
        expectedPolicyRef: f.policy.ref, expectedPlanRef: f.plan.ref, selectedFiles,
      },
      argv: run.argv, cwd: run.cwd, command: 'npm test', sourceArtifacts: [],
      selectedFiles, environmentRef: run.stdout,
    };
    await appendContract(store, {
      type: 'contract/run-requested', chainId, request: resolved, before: run.before,
      requestedAt: index + 1, effectiveTimeoutMs: 1000,
    }, taskId);
    if (runtimeIdentity && run.origin === 'd-gate') {
      const windowIds = run.obligationIds.flatMap(obligationId => qualityWindowIds.get(obligationId) ?? []);
      if (windowIds.length > 0) {
        await store.append({
          chainId, taskId, kind: 'runtime/quality-run-bound',
          payload: { runId: run.requestId, windowIds, identity: runtimeIdentity },
          author: 'system', at: Date.now(),
        });
      }
    }
    await appendContract(store, {
      type: 'contract/run-checkpoint', chainId,
      pending: { request: resolved, before: run.before, requestedAt: index + 1, effectiveTimeoutMs: 1000, state: 'running' },
    }, taskId);
    await appendContract(store, { type: 'contract/run-recorded', chainId, run }, taskId);

    const category = seed.category ?? 'true-test-failure';
    const assessment: RunAssessment = {
      id: seed.assessmentId,
      runId: run.id,
      category,
      producer: seed.producer ?? 'system-adapter',
      failureObligationIds: seed.failureObligationIds ?? (category === 'true-test-failure' ? f.item.obligationIds : []),
      authorTaskId: seed.authorTaskId ?? (seed.producer === 'agent-analysis' ? taskId : null),
      authorSessionId: run.sessionId,
      caseCount: 1,
      observedFiles: ['tests/a.test.ts'],
      evidenceRefs: [{ id: `evidence-${seed.id}`, artifact: seed.evidenceArtifact ?? run.stdout }],
      explanation: 'Recorded contract test result',
    };
    assessments.set(assessment.id, assessment);
    runs.set(run.id, run);
    await appendContract(store, { type: 'contract/run-assessed', chainId, assessment },
      assessment.producer === 'agent-analysis' ? assessment.authorTaskId : null);

    if (index < (options.priorDebits ?? 0)) {
      const obligationId = f.item.obligationIds[0]!;
      const entry: GreenFailureEntry = {
        id: `prior-debit-${index}`, chainId, obligationId, runId: run.id,
        action: 'debit', debitId: null, assessmentId: assessment.id,
        basisRefs: assessment.evidenceRefs.map((evidence) => evidence.id), correctionApprovalId: null,
      };
      await appendContract(store, { type: 'contract/failure-ledger-recorded', chainId, entry }, taskId);
    }
  }

  return {
    service: new KanbanService(store), store, f, chainId, taskId, producerTaskId,
    run: runs.get(target.id)!, assessment: assessments.get(target.assessmentId)!, runtimeIdentity,
    dispose: f.dispose,
  };
}

function runtimeViewForTest(service: KanbanService, taskId: string) {
  const state = service.snapshotSync();
  return buildRuntimeView(state, state.tasks.get(taskId)!);
}

describe('KanbanService contract failure admission', () => {
  it('keeps execution reads isolated and current without cloning the entire board', async () => {
    const fixture = await contractServiceFixture();
    try {
      const { service, chainId, run, assessment } = fixture;
      const snapshot = vi.spyOn(service, 'snapshotSync');
      const index = service.contractIndexSnapshot()!;
      expect(index.runs.has(run.id)).toBe(true);
      index.runs.clear();
      expect(service.contractIndexSnapshot()!.runs.has(run.id)).toBe(true);
      expect(service.currentGreenFailureBudget(chainId, 'obligation-a')?.count).toBe(0);
      expect(snapshot).not.toHaveBeenCalled();
      snapshot.mockRestore();
      await service.recordContractFailure(run.id, assessment.id, 'obligation-a');
      expect(service.currentGreenFailureBudget(chainId, 'obligation-a')?.count).toBe(1);
    } finally { await fixture.dispose(); }
  });

  it('derives one debit from the persisted run, assessment and obligation binding in an atomic batch', async () => {
    const f = await contractServiceFixture();
    try {
      const result = await f.service.recordContractFailure(f.run.id, f.assessment.id, 'obligation-a');

      expect(result).toMatchObject({ count: 1, limit: 5, decision: 'continue' });
      expect(result.entry).toMatchObject({
        chainId: f.chainId, obligationId: 'obligation-a', runId: f.run.id,
        action: 'debit', debitId: null, assessmentId: f.assessment.id, correctionApprovalId: null,
      });
      const batch = f.store.batches.at(-1)!;
      expect(batch.map((event) => event.kind)).toEqual([
        'contract/run-assessed', 'contract/failure-ledger-recorded',
      ]);
      expect(batch[0]!.payload['assessment']).toEqual(f.assessment);
      expect(batch[1]!.payload['entry']).toEqual(result.entry);
      const replayed = new KanbanService(f.store).snapshotSync();
      expect(replayed.contracts?.failureLedger.get(result.entry.id)).toEqual(result.entry);
      expect(replayed.contracts?.assessments.get(f.assessment.id)).toEqual(f.assessment);
    } finally { await f.dispose(); }
  });

  it('replays a duplicate request without appending another debit or increasing the count', async () => {
    const f = await contractServiceFixture();
    try {
      const first = await f.service.recordContractFailure(f.run.id, f.assessment.id, 'obligation-a');
      const batchCount = f.store.batches.length;
      const second = await f.service.recordContractFailure(f.run.id, f.assessment.id, 'obligation-a');

      expect(second).toEqual(first);
      expect(f.store.batches).toHaveLength(batchCount);
      expect(f.service.snapshotSync().contracts?.failureLedger.size).toBe(1);
    } finally { await f.dispose(); }
  });

  it('rejects a run/assessment association or obligation outside the frozen binding without mutation', async () => {
    const f = await contractServiceFixture({ extraRuns: [{ id: 'run-other', requestId: 'request-other', assessmentId: 'assessment-other' }] });
    try {
      const before = f.service.snapshotSync();
      await expect(f.service.recordContractFailure(f.run.id, 'assessment-other', 'obligation-a')).rejects.toThrow();
      expect(f.service.snapshotSync()).toEqual(before);
      await expect(f.service.recordContractFailure(f.run.id, f.assessment.id, 'not-bound')).rejects.toThrow();
      expect(f.service.snapshotSync()).toEqual(before);
      expect(f.store.batches).toHaveLength(0);
    } finally { await f.dispose(); }
  });

  it('does not accept a run projected in another service/chain or analysis tied to a different task', async () => {
    const local = await contractServiceFixture();
    const foreign = await contractServiceFixture({
      chainId: 'chain-b', taskId: 'task-b', producerTaskId: 'p-task-b', sessionId: 'session-b',
      targetRun: { id: 'run-b', requestId: 'request-b', assessmentId: 'assessment-b' },
    });
    const wrongAuthor = await contractServiceFixture({
      targetRun: {
        id: 'run-analysis', requestId: 'request-analysis', assessmentId: 'assessment-analysis',
        producer: 'agent-analysis', authorTaskId: 'p-task',
      },
    });
    try {
      const before = local.service.snapshotSync();
      await expect(local.service.recordContractFailure(foreign.run.id, foreign.assessment.id, 'obligation-a')).rejects.toThrow();
      await expect(wrongAuthor.service.recordContractFailure(wrongAuthor.run.id, wrongAuthor.assessment.id, 'obligation-a')).rejects.toThrow();
      expect(local.service.snapshotSync()).toEqual(before);
      expect(local.store.batches).toHaveLength(0);
      expect(wrongAuthor.store.batches).toHaveLength(0);
    } finally {
      await local.dispose();
      await foreign.dispose();
      await wrongAuthor.dispose();
    }
  });

  it('rejects expected RED and non-gate run sources without creating a debit', async () => {
    const f = await contractServiceFixture({
      targetRun: { id: 'red-run', requestId: 'red-request', assessmentId: 'red-assessment', origin: 'red-capture', category: 'expected-red', failureObligationIds: [] },
    });
    try {
      const before = f.service.snapshotSync();
      await expect(f.service.recordContractFailure(f.run.id, f.assessment.id, 'obligation-a')).rejects.toThrow();
      expect(f.service.snapshotSync()).toEqual(before);
      expect(f.store.batches).toHaveLength(0);
    } finally { await f.dispose(); }
  });

  it('rejects successful, infrastructure-failed or code-changing runs as true-failure debits', async () => {
    const cases: RunSeed[] = [
      { id: 'zero-run', requestId: 'zero-request', assessmentId: 'zero-assessment', exitCode: 0 },
      { id: 'infra-run', requestId: 'infra-request', assessmentId: 'infra-assessment', exitCode: null, infrastructureError: 'spawn failed' },
      { id: 'changed-run', requestId: 'changed-request', assessmentId: 'changed-assessment', afterInputDigest: 'f'.repeat(64) },
    ];
    for (const targetRun of cases) {
      const f = await contractServiceFixture({ targetRun });
      try {
        const before = f.service.snapshotSync();
        await expect(f.service.recordContractFailure(f.run.id, f.assessment.id, 'obligation-a')).rejects.toThrow();
        expect(f.service.snapshotSync()).toEqual(before);
        expect(f.store.batches).toHaveLength(0);
      } finally { await f.dispose(); }
    }
  });

  it('rejects a signaled process as a true-failure debit without mutation', async () => {
    const f = await contractServiceFixture({
      targetRun: { id: 'signaled-run', requestId: 'signaled-request', assessmentId: 'signaled-assessment', signal: 'SIGTERM' },
    });
    try {
      const beforeEvents = f.store.readAllSync();
      const beforeState = f.service.snapshotSync();

      await expect(f.service.recordContractFailure(f.run.id, f.assessment.id, 'obligation-a')).rejects.toThrow();

      expect(f.store.readAllSync()).toEqual(beforeEvents);
      expect(f.service.snapshotSync()).toEqual(beforeState);
      expect(f.store.batches).toHaveLength(0);
    } finally { await f.dispose(); }
  });

  it('rejects a timed-out process as a true-failure debit without mutation', async () => {
    const f = await contractServiceFixture({
      targetRun: { id: 'timed-out-run', requestId: 'timed-out-request', assessmentId: 'timed-out-assessment', timedOut: true },
    });
    try {
      const beforeEvents = f.store.readAllSync();
      const beforeState = f.service.snapshotSync();

      await expect(f.service.recordContractFailure(f.run.id, f.assessment.id, 'obligation-a')).rejects.toThrow();

      expect(f.store.readAllSync()).toEqual(beforeEvents);
      expect(f.service.snapshotSync()).toEqual(beforeState);
      expect(f.store.batches).toHaveLength(0);
    } finally { await f.dispose(); }
  });

  it('rejects an aborted process as a true-failure debit without mutation', async () => {
    const f = await contractServiceFixture({
      targetRun: { id: 'aborted-run', requestId: 'aborted-request', assessmentId: 'aborted-assessment', aborted: true },
    });
    try {
      const beforeEvents = f.store.readAllSync();
      const beforeState = f.service.snapshotSync();

      await expect(f.service.recordContractFailure(f.run.id, f.assessment.id, 'obligation-a')).rejects.toThrow();

      expect(f.store.readAllSync()).toEqual(beforeEvents);
      expect(f.service.snapshotSync()).toEqual(beforeState);
      expect(f.store.batches).toHaveLength(0);
    } finally { await f.dispose(); }
  });

  it('rejects an unknown assessment category as a true-failure debit without mutation', async () => {
    const f = await contractServiceFixture({
      targetRun: { id: 'unknown-category-run', requestId: 'unknown-category-request', assessmentId: 'unknown-category-assessment', category: 'unknown' },
    });
    try {
      const beforeEvents = f.store.readAllSync();
      const beforeState = f.service.snapshotSync();

      await expect(f.service.recordContractFailure(f.run.id, f.assessment.id, 'obligation-a')).rejects.toThrow();

      expect(f.store.readAllSync()).toEqual(beforeEvents);
      expect(f.service.snapshotSync()).toEqual(beforeState);
      expect(f.store.batches).toHaveLength(0);
    } finally { await f.dispose(); }
  });

  it('rejects evidence that is complete but not bound to the recorded run output', async () => {
    const f = contractFixture();
    const foreignArtifact = { ...f.run.stdout, path: f.run.stdout.path + '.other' };
    const fixture = await contractServiceFixture({
      targetRun: { id: f.run.id, requestId: f.run.requestId, assessmentId: 'assessment-foreign-evidence', evidenceArtifact: foreignArtifact },
    });
    try {
      const before = fixture.service.snapshotSync();
      await expect(fixture.service.recordContractFailure(fixture.run.id, fixture.assessment.id, 'obligation-a')).rejects.toThrow();
      expect(fixture.service.snapshotSync()).toEqual(before);
      expect(fixture.store.batches).toHaveLength(0);
    } finally { await fixture.dispose(); await f.dispose(); }
  });

  it('blocks the current D atomically on the fifth debit using the frozen plan limit', async () => {
    const extraRuns = Array.from({ length: 4 }, (_, index) => ({
      id: `prior-run-${index}`, requestId: `prior-request-${index}`, assessmentId: `prior-assessment-${index}`,
    }));
    const f = await contractServiceFixture({ extraRuns, priorDebits: 4, budgetLimit: 5 });
    try {
      const result = await f.service.recordContractFailure(f.run.id, f.assessment.id, 'obligation-a');

      expect(result).toMatchObject({ count: 5, limit: 5, decision: 'human-decision-required' });
      expect(f.service.snapshotSync().tasks.get(f.taskId)?.status).toBe('blocked');
      expect(f.store.batches.at(-1)?.map((event) => event.kind)).toEqual([
        'contract/run-assessed', 'contract/failure-ledger-recorded', 'task/blocked',
      ]);
    } finally { await f.dispose(); }
  });

  it('interrupts an adopted V2 D attempt on the fifth GREEN debit without task/blocked', async () => {
    const extraRuns = Array.from({ length: 4 }, (_, index) => ({
      id: `runtime-prior-run-${index}`, requestId: `runtime-prior-request-${index}`, assessmentId: `runtime-prior-assessment-${index}`,
    }));
    const f = await contractServiceFixture({ extraRuns, priorDebits: 4, budgetLimit: 5, runtimeAdopted: true });
    try {
      const result = await f.service.recordContractFailure(f.run.id, f.assessment.id, 'obligation-a');

      expect(result).toMatchObject({ count: 5, limit: 5, decision: 'human-decision-required' });
      const state = f.service.snapshotSync();
      expect(state.tasks.get(f.taskId)?.status).toBe('interrupted');
      expect(state.events.filter(event => event.taskId === f.taskId && event.kind === 'task/blocked')).toHaveLength(0);
      expect(state.runtime.interruptions.size).toBe(1);
      expect([...state.runtime.interruptions.values()][0]?.evidenceRefs).toContain('quality-obligation:obligation-a');
      expect([...state.runtime.attempts.values()]).toMatchObject([{ status: 'settled', outcome: 'failure' }]);
      expect(f.store.batches.at(-1)?.map(event => event.kind)).toEqual([
        'contract/run-assessed', 'contract/failure-ledger-recorded', 'runtime/attempt-ended', 'runtime/interrupted',
      ]);
    } finally { await f.dispose(); }
  });

  it('records every obligation from one GREEN result before interrupting any exhausted obligation', async () => {
    const extraRuns = Array.from({ length: 4 }, (_, index) => ({
      id: `multi-prior-run-${index}`, requestId: `multi-prior-request-${index}`, assessmentId: `multi-prior-assessment-${index}`,
    }));
    const f = await contractServiceFixture({
      extraRuns, priorDebits: 4, budgetLimit: 5, runtimeAdopted: true, multiObligation: true,
    });
    try {
      const result = await f.service.recordContractFailures(f.run.id, f.assessment.id, ['obligation-a', 'obligation-b']);
      expect(result.map(value => [value.entry.obligationId, value.count, value.decision])).toEqual([
        ['obligation-a', 5, 'human-decision-required'],
        ['obligation-b', 1, 'continue'],
      ]);
      const state = f.service.snapshotSync();
      const currentDebits = [...(state.contracts?.failureLedger.values() ?? [])]
        .filter(entry => entry.runId === f.run.id && entry.action === 'debit');
      expect(currentDebits.map(entry => entry.obligationId).sort()).toEqual(['obligation-a', 'obligation-b']);
      expect(state.tasks.get(f.taskId)?.status).toBe('interrupted');
      expect(state.runtime.interruptions.size).toBe(1);
      expect(f.store.batches.at(-1)?.map(event => event.kind)).toEqual([
        'contract/run-assessed', 'contract/failure-ledger-recorded', 'contract/failure-ledger-recorded',
        'runtime/attempt-ended', 'runtime/interrupted',
      ]);
    } finally { await f.dispose(); }
  });

  it('grants one exact B quality window when the owner continues a persisted GREEN-limit interruption', async () => {
    const extraRuns = Array.from({ length: 5 }, (_, index) => ({
      id: `window-prior-run-${index}`, requestId: `window-prior-request-${index}`, assessmentId: `window-prior-assessment-${index}`,
    }));
    const f = await contractServiceFixture({ extraRuns, priorDebits: 4, budgetLimit: 5, runtimeAdopted: true });
    try {
      await f.service.recordContractFailure(f.run.id, f.assessment.id, 'obligation-a');
      const before = f.service.snapshotSync();
      const interruption = [...before.runtime.interruptions.values()][0]!;
      expect(interruption.code).toBe('green-limit');

      expect(before.tasks.get(f.taskId)?.status).toBe('interrupted');
      expect(runtimeViewForTest(f.service, f.taskId).actions).toContainEqual(expect.objectContaining({
        kind: 'continue', interruptionId: interruption.id,
      }));
      const result = await runtimeControlFor(f.service).continueFromBoard({
        requestId: 'quality-window-continue',
        target: { kind: 'task', chainId: f.chainId, taskId: f.taskId },
        expectedInterruptionId: interruption.id,
      }, quiescenceHostStub());

      expect(result).toMatchObject({ ok: true, delivery: 'dispatch' });
      const after = f.service.snapshotSync();
      const extension = [...after.runtime.qualityWindows.values()]
        .find(window => window.createdByControlId === 'board:quality-window-continue');
      expect(extension).toMatchObject({
        chainId: f.chainId,
        scope: { kind: 'green', obligationId: 'obligation-a' },
        limit: 5,
        createdByControlId: 'board:quality-window-continue',
      });
      expect(after.tasks.get(f.taskId)?.status).toBe('ready');
      expect(after.events.slice(-3).map(event => event.kind)).toEqual([
        'runtime/continue-requested', 'runtime/round-opened', 'runtime/quality-extension-granted',
      ]);

      const target = { kind: 'task' as const, chainId: f.chainId, taskId: f.taskId };
      const nextIdentity = await f.service.reserveRuntimeAttempt(target, result.ok ? result.roundId : '');
      await f.service.activateRuntimeAttempt(nextIdentity, 2, 1, 100, new AbortController().signal, {
        roleContextDigest: 'c'.repeat(64), taskFactsDigest: 'd'.repeat(64), contractRefs: [],
      });
      const lateA = await f.service.recordContractFailure('window-prior-run-4', 'window-prior-assessment-4', 'obligation-a');
      expect(lateA).toMatchObject({ count: 6, limit: 5, decision: 'human-decision-required' });
      const afterLateA = f.service.snapshotSync();
      expect(afterLateA.tasks.get(f.taskId)?.status).toBe('running');
      expect(afterLateA.runtime.currentByTarget.get(JSON.stringify(['task', f.chainId, f.taskId]))?.attemptId)
        .toBe(nextIdentity.attemptId);
      expect(f.service.currentGreenFailureBudget(f.chainId, 'obligation-a')).toEqual({ count: 0, limit: 5, reservedCount: 0 });
    } finally { await f.dispose(); }
  });

  it('exhausts each newly granted GREEN window and keeps the next continuation reachable after replay', async () => {
    const f = await contractServiceFixture({
      extraRuns: [{
        id: 'green-window-prior-run', requestId: 'green-window-prior-request',
        assessmentId: 'green-window-prior-assessment',
      }],
      priorDebits: 1,
      budgetLimit: 1,
      runtimeAdopted: true,
    });
    try {
      const target = { kind: 'task' as const, chainId: f.chainId, taskId: f.taskId };
      const exhausted = await f.service.recordContractFailure(f.run.id, f.assessment.id, 'obligation-a');
      expect(exhausted).toMatchObject({ limit: 1, decision: 'human-decision-required' });
      let state = f.service.snapshotSync();
      const firstInterruption = [...state.runtime.interruptions.values()].find(value => value.code === 'green-limit');
      expect(firstInterruption).toBeDefined();
      expect(state.tasks.get(f.taskId)?.status).toBe('interrupted');

      const firstContinue = await runtimeControlFor(f.service).continueFromBoard({
        requestId: 'green-window-continue-1', target, expectedInterruptionId: firstInterruption!.id,
      }, quiescenceHostStub());
      expect(firstContinue).toMatchObject({ ok: true, delivery: 'dispatch' });
      if (!firstContinue.ok) throw new Error('first GREEN continuation did not open a round');
      const identityB = await f.service.reserveRuntimeAttempt(target, firstContinue.roundId);
      await f.service.activateRuntimeAttempt(identityB, 2, 1, 100, new AbortController().signal, {
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      });
      expect(f.service.currentGreenFailureBudget(f.chainId, 'obligation-a'))
        .toEqual({ count: 0, limit: 1, reservedCount: 0 });

      const selectedFiles = ['tests/a.test.ts'];
      const requestId = 'green-window-b-request';
      const resolved = {
        request: {
          requestId, chainId: f.chainId, taskId: f.taskId, itemId: f.f.item.id, origin: 'd-gate' as const,
          expectedPolicyRef: f.f.policy.ref, expectedPlanRef: f.f.plan.ref, selectedFiles,
        },
        argv: f.run.argv, cwd: f.run.cwd, command: 'npm test', sourceArtifacts: [], selectedFiles,
        environmentRef: f.run.stdout,
      };
      const guard = { identity: identityB, requestId };
      const budget = f.service.currentGreenFailureBudget(f.chainId, 'obligation-a')!;
      await f.service.appendContractEvent({
        type: 'contract/run-requested', chainId: f.chainId, request: resolved,
        before: f.run.before, requestedAt: 10, effectiveTimeoutMs: 1000,
      }, f.taskId, {
        ...guard,
        budgetSnapshot: [{ obligationId: 'obligation-a', ...budget }],
      });
      const pending = f.service.snapshotSync().contracts!.pendingRuns.get(requestId)!;
      await f.service.appendContractEvent({
        type: 'contract/run-checkpoint', chainId: f.chainId,
        pending: { ...pending, state: 'running' },
      }, f.taskId, guard);
      const run = {
        ...f.run, id: 'green-window-b-run', requestId, chainId: f.chainId, taskId: f.taskId,
        sessionId: f.run.sessionId, process: { ...f.run.process, exitCode: 1 },
        startedAt: 12, endedAt: 13,
      };
      await f.service.appendContractEvent({
        type: 'contract/run-recorded', chainId: f.chainId, run,
      }, f.taskId, guard);
      const assessment = {
        id: 'green-window-b-assessment', runId: run.id, category: 'true-test-failure' as const,
        producer: 'system-adapter' as const, failureObligationIds: ['obligation-a'],
        authorTaskId: null, authorSessionId: run.sessionId, caseCount: 1,
        observedFiles: selectedFiles,
        evidenceRefs: [{ id: 'green-window-b-evidence', artifact: run.stdout }],
        explanation: 'The system adapter observed a real assertion failure in the newly granted window.',
      };
      await f.service.appendContractEvent({
        type: 'contract/run-assessed', chainId: f.chainId, assessment,
      }, null, guard);

      state = f.service.snapshotSync();
      const secondInterruption = [...state.runtime.interruptions.values()]
        .find(value => value.code === 'green-limit' && value.id !== firstInterruption!.id);
      expect(secondInterruption).toMatchObject({ identity: identityB, target });
      expect(secondInterruption!.evidenceRefs).toContain('quality-obligation:obligation-a');
      expect(state.tasks.get(f.taskId)?.status).toBe('interrupted');
      expect(buildRuntimeView(state, state.tasks.get(f.taskId)!).actions).toContainEqual(
        expect.objectContaining({ kind: 'continue', interruptionId: secondInterruption!.id }),
      );

      const secondContinue = await runtimeControlFor(f.service).continueFromBoard({
        requestId: 'green-window-continue-2', target, expectedInterruptionId: secondInterruption!.id,
      }, quiescenceHostStub());
      expect(secondContinue).toMatchObject({ ok: true, delivery: 'dispatch' });
      state = f.service.snapshotSync();
      expect([...state.runtime.qualityWindows.values()]
        .filter(window => window.chainId === f.chainId && window.scope.kind === 'green')).toHaveLength(3);
      expect(f.service.currentGreenFailureBudget(f.chainId, 'obligation-a'))
        .toEqual({ count: 0, limit: 1, reservedCount: 0 });
      expect(state.tasks.get(f.taskId)?.status).toBe('ready');

      const replay = new KanbanService(new FileEventStore(f.f.tempDir));
      expect(replay.snapshotSync().tasks.get(f.taskId)?.status).toBe('ready');
      expect(replay.currentGreenFailureBudget(f.chainId, 'obligation-a'))
        .toEqual({ count: 0, limit: 1, reservedCount: 0 });
    } finally { await f.dispose(); }
  });

  it('atomically admits only the current B window and rejects an old A attempt before a new GREEN request', async () => {
    const f = await contractServiceFixture({ budgetLimit: 1, runtimeAdopted: true });
    try {
      await f.service.recordContractFailure(f.run.id, f.assessment.id, 'obligation-a');
      const interruption = [...f.service.snapshotSync().runtime.interruptions.values()][0]!;
      const continued = await runtimeControlFor(f.service).continueFromBoard({
        requestId: 'guard-window-continue',
        target: { kind: 'task', chainId: f.chainId, taskId: f.taskId },
        expectedInterruptionId: interruption.id,
      }, quiescenceHostStub());
      expect(continued).toMatchObject({ ok: true });
      if (!continued.ok) throw new Error('B continuation did not produce a new runtime round');
      const target = { kind: 'task' as const, chainId: f.chainId, taskId: f.taskId };
      const identityB = await f.service.reserveRuntimeAttempt(target, continued.roundId);
      await f.service.activateRuntimeAttempt(identityB, 2, 1, 100, new AbortController().signal, {
        roleContextDigest: 'e'.repeat(64), taskFactsDigest: 'f'.repeat(64), contractRefs: [],
      });
      const requestId = 'guard-window-b-run';
      const selectedFiles = ['tests/a.test.ts'];
      const resolved = {
        request: {
          requestId, chainId: f.chainId, taskId: f.taskId, itemId: f.f.item.id, origin: 'd-gate' as const,
          expectedPolicyRef: f.f.policy.ref, expectedPlanRef: f.f.plan.ref, selectedFiles,
        },
        argv: f.run.argv, cwd: f.run.cwd, command: 'npm test', sourceArtifacts: [], selectedFiles,
        environmentRef: f.run.stdout,
      };
      const event: ContractEvent = {
        type: 'contract/run-requested', chainId: f.chainId, request: resolved,
        before: f.run.before, requestedAt: Date.now(), effectiveTimeoutMs: 1000,
      };
      const beforeReject = f.store.readAllSync();
      await expect(f.service.appendContractEvent(event, f.taskId, {
        identity: identityB, requestId,
        budgetSnapshot: [{ obligationId: 'obligation-a', limit: 1, count: 1, reservedCount: 0 }],
      })).rejects.toThrow(/budget changed before run request commit/);
      expect(f.store.readAllSync()).toEqual(beforeReject);

      await f.service.appendContractEvent(event, f.taskId, {
        identity: identityB, requestId,
        budgetSnapshot: [{ obligationId: 'obligation-a', limit: 1, count: 0, reservedCount: 0 }],
      });
      const bindingB = f.service.snapshotSync().runtime.qualityRunBindings.get(requestId)!;
      expect(bindingB.identity).toEqual(identityB);
      expect(bindingB.windowIds).toHaveLength(1);
      expect(f.service.snapshotSync().runtime.qualityWindows.get(bindingB.windowIds[0]!)).toMatchObject({
        scope: { kind: 'green', obligationId: 'obligation-a' }, limit: 1,
        createdByControlId: 'board:guard-window-continue',
      });

      const beforeConcurrent = f.store.readAllSync();
      const concurrentId = 'guard-window-b-run-concurrent';
      const concurrentEvent: ContractEvent = {
        ...event, request: { ...resolved, request: { ...resolved.request, requestId: concurrentId } },
      };
      await expect(f.service.appendContractEvent(concurrentEvent, f.taskId, {
        identity: identityB, requestId: concurrentId,
        budgetSnapshot: [{ obligationId: 'obligation-a', limit: 1, count: 0, reservedCount: 1 }],
      })).rejects.toThrow(/failure slots are already reserved/);
      expect(f.store.readAllSync()).toEqual(beforeConcurrent);

      const staleRequest = { ...resolved, request: { ...resolved.request, requestId: 'stale-a-run' } };
      await expect(f.service.appendContractEvent({ ...event, request: staleRequest }, f.taskId, {
        identity: f.runtimeIdentity!, requestId: 'stale-a-run',
        budgetSnapshot: [{ obligationId: 'obligation-a', limit: 1, count: 1, reservedCount: 0 }],
      })).rejects.toThrow(/identity changed before commit/);
      expect(f.service.snapshotSync().runtime.qualityRunBindings.has('stale-a-run')).toBe(false);
      expect(f.service.currentGreenFailureBudget(f.chainId, 'obligation-a')).toEqual({ count: 0, limit: 1, reservedCount: 1 });
    } finally { await f.dispose(); }
  });

  it('does not project assessment, debit or block when appendBatch fails', async () => {
    const extraRuns = Array.from({ length: 4 }, (_, index) => ({
      id: `prior-run-${index}`, requestId: `prior-request-${index}`, assessmentId: `prior-assessment-${index}`,
    }));
    const f = await contractServiceFixture({ extraRuns, priorDebits: 4 });
    try {
      const beforeEvents = f.store.readAllSync();
      const beforeState = f.service.snapshotSync();
      f.store.failNextContractBatch = true;

      await expect(f.service.recordContractFailure(f.run.id, f.assessment.id, 'obligation-a'))
        .rejects.toThrow('injected contract appendBatch failure');

      expect(f.store.readAllSync()).toEqual(beforeEvents);
      expect(f.service.snapshotSync()).toEqual(beforeState);
      expect(f.service.snapshotSync().tasks.get(f.taskId)?.status).toBe('running');
      expect(f.service.snapshotSync().contracts?.failureLedger.size).toBe(4);
    } finally { await f.dispose(); }
  });

  it('records the true-failure debit when the runtime-guarded assessment commits without a D submission', async () => {
    const f = await contractServiceFixture({ runtimeAdopted: true });
    try {
      const requestId = 'auto-debit-request';
      const runId = 'auto-debit-run';
      const selectedFiles = ['tests/a.test.ts'];
      const resolved = {
        request: {
          requestId, chainId: f.chainId, taskId: f.taskId, itemId: f.f.item.id, origin: 'd-gate' as const,
          expectedPolicyRef: f.f.policy.ref, expectedPlanRef: f.f.plan.ref, selectedFiles,
        },
        argv: f.run.argv, cwd: f.run.cwd, command: 'npm test', sourceArtifacts: [], selectedFiles,
        environmentRef: f.run.stdout,
      };
      const guard = { identity: f.runtimeIdentity!, requestId };
      const budget = f.service.currentGreenFailureBudget(f.chainId, 'obligation-a')!;
      await f.service.appendContractEvent({
        type: 'contract/run-requested', chainId: f.chainId, request: resolved,
        before: f.run.before, requestedAt: 1, effectiveTimeoutMs: 1000,
      }, f.taskId, {
        ...guard,
        budgetSnapshot: [{ obligationId: 'obligation-a', ...budget }],
      });
      const pending = f.service.snapshotSync().contracts!.pendingRuns.get(requestId)!;
      const competingId = 'concurrent-auto-debit-request';
      const competing = () => f.service.appendContractEvent({
        type: 'contract/run-requested', chainId: f.chainId,
        request: { ...resolved, request: { ...resolved.request, requestId: competingId } },
        before: f.run.before, requestedAt: 4, effectiveTimeoutMs: 1000,
      }, f.taskId, {
        identity: guard.identity, requestId: competingId,
        budgetSnapshot: [{ obligationId: 'obligation-a', ...f.service.currentGreenFailureBudget(f.chainId, 'obligation-a')! }],
      });
      await expect(competing()).rejects.toThrow(/unresolved GREEN request/);
      expect(f.service.snapshotSync().contracts!.pendingRuns.has(competingId)).toBe(false);
      await f.service.appendContractEvent({
        type: 'contract/run-checkpoint', chainId: f.chainId,
        pending: { ...pending, state: 'running' },
      }, f.taskId, guard);
      const run = {
        ...f.run, id: runId, requestId, chainId: f.chainId, taskId: f.taskId, sessionId: f.run.sessionId,
        process: { ...f.run.process, exitCode: 1 }, startedAt: 2, endedAt: 3,
      };
      await f.service.appendContractEvent({ type: 'contract/run-recorded', chainId: f.chainId, run }, f.taskId, guard);
      await expect(competing()).rejects.toThrow(/unresolved GREEN request/);
      expect(f.service.snapshotSync().runtime.qualityRunBindings.has(competingId)).toBe(false);
      const assessment = {
        id: 'auto-debit-assessment', runId, category: 'true-test-failure' as const,
        producer: 'system-adapter' as const, failureObligationIds: ['obligation-a'],
        authorTaskId: null, authorSessionId: f.run.sessionId, caseCount: 1,
        observedFiles: selectedFiles,
        evidenceRefs: [{ id: 'auto-evidence', artifact: run.stdout }],
        explanation: 'The system adapter observed a real assertion failure.',
      };
      const beforeCount = f.service.currentGreenFailureBudget(f.chainId, 'obligation-a')!.count;

      await f.service.appendContractEvent(
        { type: 'contract/run-assessed', chainId: f.chainId, assessment }, null, guard,
      );

      expect(f.service.currentGreenFailureBudget(f.chainId, 'obligation-a'))
        .toMatchObject({ count: beforeCount + 1, limit: 5 });
      await competing();
      expect(f.service.snapshotSync().runtime.qualityRunBindings.has(competingId)).toBe(true);
      expect(f.service.snapshotSync().events.some(event =>
        event.kind === 'contract/failure-ledger-recorded'
        && (event.payload['entry'] as { runId?: string } | undefined)?.runId === runId)).toBe(true);

      await f.service.appendContractEvent(
        { type: 'contract/run-assessed', chainId: f.chainId, assessment }, null, guard,
      );

      expect(f.service.currentGreenFailureBudget(f.chainId, 'obligation-a')!.count).toBe(beforeCount + 1);
      expect([...f.service.snapshotSync().contracts!.failureLedger.values()]
        .filter(entry => entry.runId === runId && entry.action === 'debit')).toHaveLength(1);
    } finally { await f.dispose(); }
  });
});
