import { describe, expect, it } from 'vitest';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import type { ContractEvent, GreenFailureEntry, RunAssessment, RunOrigin, RunRecord } from '../../src/domain/execution-contract.js';
import type { KanbanEvent, Task } from '../../src/domain/types.js';
import { contractFixture } from '../helpers/contract-fixtures.js';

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
} = {}) {
  const f = contractFixture();
  const chainId = options.chainId ?? f.chainId;
  const taskId = options.taskId ?? f.run.taskId;
  const producerTaskId = options.producerTaskId ?? 'p-task';
  const sessionId = options.sessionId ?? f.run.sessionId;
  const target: RunSeed = options.targetRun ?? {
    id: f.run.id, requestId: f.run.requestId, assessmentId: 'assessment-failure',
  };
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
  const dTask = task(chainId, taskId, 'd', sessionId);
  const pTask = task(chainId, producerTaskId, 'p', 'kbn-' + producerTaskId);
  await store.append({ chainId, taskId: dTask.id, kind: 'task/created', payload: { ...dTask }, author: 'v', at });
  await store.append({ chainId, taskId: pTask.id, kind: 'task/created', payload: { ...pTask }, author: 'v', at });
  await store.append({ chainId, taskId: dTask.id, kind: 'task/claimed', payload: {}, author: 'system', at });

  const approval = f.index.approvals.get('approval-a')!;
  await appendContract(store, { type: 'contract/policy-approved', chainId, policy: f.policy, approval }, null);
  await appendContract(store, { type: 'contract/plan-proposed', chainId, plan: f.plan, producerTaskId }, producerTaskId);
  await appendContract(store, {
    type: 'contract/plan-adopted', chainId, planRef: f.plan.ref,
    expectedPolicyRef: f.policy.ref, expectedPlanRef: null, basisRefs: ['pt-pass'],
    budgetSnapshot: { [f.item.obligationIds[0]!]: options.budgetLimit ?? 5 },
    obligationBindings: [{ itemId: f.item.id, obligationIds: f.item.obligationIds, basisRefs: ['approved-obligation'] }],
  }, null);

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
    run: runs.get(target.id)!, assessment: assessments.get(target.assessmentId)!,
    dispose: f.dispose,
  };
}

describe('KanbanService contract failure admission', () => {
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
});
