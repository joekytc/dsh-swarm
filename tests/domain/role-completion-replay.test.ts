import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import type { Handoff } from '../../src/domain/types.js';
import { approvedPolicyAdmission, createDownstreamFixtureTask, persistFixtureAcceptanceDecision } from '../helpers/v2-admission-fixture.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { reviewCompletionFixture, v2PDelivery } from '../helpers/contract-review-completion-fixture.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { resolveReviewDeliveryContext } from '../../src/dispatcher/contract-view.js';
import { ContractPublicationService, type PublicationWriter, type TrustedGitEvidence } from '../../src/services/contract-publication.js';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { buildKanbanTools } from '../../src/tools/kanban-tools.js';
import { registerKanbanHttp } from '../../src/routes/kanban-http.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function countEvents(state: { events: readonly { taskId: string | null; kind: string }[] }, taskId: string, kind: string): number {
  return state.events.filter(event => event.taskId === taskId && event.kind === kind).length;
}

function memoryPublicationWriter(baseUrl = 'https://kb.example.test') {
  const pages = new Map<string, string>();
  const calls = { write: 0, read: 0 };
  const writer: PublicationWriter = {
    baseUrl,
    async write(pagePath, content) {
      calls.write++;
      pages.set(pagePath, content);
      return { path: pagePath };
    },
    async read(pagePath) {
      calls.read++;
      const rawMd = pages.get(pagePath);
      if (rawMd === undefined) throw new Error('missing');
      return { path: pagePath, rawMd };
    },
  };
  return { writer, pages, calls };
}

async function admittedChainFixture() {
  const base = contractFixture();
  cleanups.push(() => base.dispose());
  const eventDir = join(base.tempDir, 'events');
  mkdirSync(eventDir, { recursive: true });
  const service = new KanbanService(
    new FileEventStore(eventDir), undefined,
    new FileEventStore<never>(join(base.tempDir, 'planning')),
    (task, state) => resolveReviewDeliveryContext(state, task, task.assignee === 'pt' ? 'pt' : 'dt'),
    () => 'acceptance',
  );
  const artifacts = new MemoryExecutionArtifacts();
  service.setContractArtifactStore(artifacts);
  const approval = base.index.approvals.get('approval-a')!;
  if (approval.context.kind !== 'planning') throw new Error('fixture requires a planning approval');
  const admitted = approvedPolicyAdmission(base.policy, approval);
  await persistFixtureAcceptanceDecision(service, admitted.v2Admission, artifacts);
  const chain = await service.createChain({
    title: 'role completion replay', ownerSessionId: approval.context.sessionId,
    workspaceDir: base.tempDir, v2Admission: admitted.v2Admission,
    approvedPolicy: admitted.approvedPolicy,
  }, 'human');
  const card = await service.createSpecCard(chain.id, {
    problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
    testing: 't', out_of_scope: 'o',
  }, 'human');
  await service.approveSpecCard(card.id, 'human');
  return { dir: base.tempDir, service, artifacts, policyRef: base.policy.ref, chain, planBody: base.plan.body };
}

async function pFixture(options: { needed: boolean }) {
  const base = await admittedChainFixture();
  const p = await createDownstreamFixtureTask(base.service, {
    chainId: base.chain.id, title: 'P', assignee: 'p', mode: 'openspec',
  }, 'v');
  await base.service.claimTask(p.id, 'system');
  const planRef = { id: 'plan-' + p.id, revision: 1, digest: canonicalDigest(base.planBody) };
  const artifactsPath = join(base.dir, 'openspec', 'changes', 'a');
  const handoff: Handoff = {
    summary: 'plan ready',
    completedAt: 100,
    metadata: v2PDelivery({
      artifactsPath, planBody: base.planBody, policyRef: base.policyRef, planRef, needed: options.needed,
    }) as Record<string, unknown>,
  };
  return { ...base, p, planRef, handoff };
}

async function ptFixture() {
  const base = await pFixture({ needed: true });
  await base.service.completeTask(base.p.id, base.handoff, 'p', { boundTaskId: base.p.id });
  const pt = await createDownstreamFixtureTask(base.service, {
    chainId: base.chain.id, title: 'PT', assignee: 'pt', mode: 'review-plan', parents: [base.p.id],
  }, 'v');
  await base.service.claimTask(pt.id, 'system');
  const target = { kind: 'plan' as const, taskId: base.p.id, policyRef: base.policyRef, planRef: base.planRef };
  const handoff: Handoff = {
    summary: 'plan review accepted',
    completedAt: 200,
    metadata: {
      review_evidence: { target, verdict: 'pass', evidenceRefs: ['analysis-a'], gaps: [], issues: [] },
      reviewPage: 'reviews/pt-plan.md',
    },
  };
  return { ...base, pt, target, handoff };
}

async function w2Fixture() {
  const base = await pFixture({ needed: false });
  await base.service.completeTask(base.p.id, base.handoff, 'p', { boundTaskId: base.p.id });
  const w2 = await createDownstreamFixtureTask(base.service, {
    chainId: base.chain.id, title: 'W2', assignee: 'w', mode: 'kb', parents: [base.p.id],
  }, 'v');
  await base.service.claimTask(w2.id, 'system');
  const sink = memoryPublicationWriter();
  const result = await new ContractPublicationService({
    kanban: base.service, artifacts: base.artifacts, mode: 'remote',
  }).publishForTask(w2.id, '# W2 publication\n', sink.writer);
  const handoff: Handoff = {
    summary: 'W2 published',
    completedAt: 300,
    metadata: {
      page_path: result.pagePath,
      kb_url: result.kbUrl,
      publication: {
        sourceRefs: result.publication.sourceRefs,
        contentDigest: result.publication.contentDigest,
        resultRef: result.publication.result,
      },
    },
  };
  return { ...base, w2, handoff, sink };
}

async function w3Fixture() {
  const f = await reviewCompletionFixture({ phaseReady: true, runtimePhaseReceipts: true });
  cleanups.push(() => f.dispose());
  await f.service.completeTask(f.dt.id, f.accepted(), 'dt', { boundTaskId: f.dt.id });
  const service = new KanbanService(
    new FileEventStore(f.eventDir), () => '', undefined,
    (task, state) => resolveReviewDeliveryContext(state, task, 'dt'),
  );
  service.setContractArtifactStore(f.artifacts);
  const w3 = await createDownstreamFixtureTask(service, {
    chainId: f.chainId, title: 'W3', assignee: 'w', mode: 'kb', parents: [f.d.id],
  }, 'v');
  await service.claimTask(w3.id, 'system');
  const dMetadata = service.snapshotSync().handoffs.get(f.d.id)?.metadata ?? {};
  const commitHash = dMetadata['commit_hash'];
  const worktreeDir = dMetadata['worktree_dir'];
  if (typeof commitHash !== 'string' || typeof worktreeDir !== 'string') throw new Error('Missing D delivery binding');
  const git: TrustedGitEvidence = {
    delivery: {
      commitHash, branch: f.codeState.branch, worktreeDir,
      push: { required: false, status: 'not-required', evidenceRefs: [] },
    },
    resolvedCommit: commitHash, headSha: commitHash, branchMatchesHead: true, commitInHead: true,
    targetRepo: worktreeDir, targetBranch: 'main', featureBranch: f.codeState.branch,
    targetRepoBound: true, featureBranchVerified: true, headExact: true, changeSetExact: true,
    remoteFeatureRef: null, remoteCommit: null, remoteFeatureExact: null, chainBound: true,
    remoteContainsCommit: null,
  };
  const sink = memoryPublicationWriter('');
  const result = await new ContractPublicationService({
    kanban: service, artifacts: f.artifacts, mode: 'local',
    readGitEvidence: async () => git, verifyRunInputs: async () => true,
  }).publishForTask(w3.id, '# W3 final\n', sink.writer);
  const handoff: Handoff = {
    summary: 'W3 published',
    completedAt: 500,
    metadata: {
      page_path: result.pagePath,
      kb_url: result.kbUrl,
      publication: {
        sourceRefs: result.publication.sourceRefs,
        contentDigest: result.publication.contentDigest,
        resultRef: result.publication.result,
      },
    },
  };
  return { service, w3, handoff, sink };
}

async function dFixture() {
  const f = await reviewCompletionFixture({ completeD: false });
  cleanups.push(() => f.dispose());
  const pending = f.service.snapshotSync().contracts!.pendingRuns.get('request-review-completion')!;
  const template = [...f.service.snapshotSync().contracts!.runs.values()][0]!;
  await f.service.appendContractEvent({
    type: 'contract/run-recorded', chainId: f.chainId,
    run: {
      ...template, id: 'run-review-original', requestId: pending.request.request.requestId,
      taskId: f.d.id, origin: 'd-gate', before: pending.before, after: f.codeState,
    },
  }, f.d.id);
  await f.service.appendContractEvent({
    type: 'contract/run-assessed', chainId: f.chainId,
    assessment: {
      id: 'assessment-run-review-original', runId: 'run-review-original', category: 'satisfied',
      producer: 'system-adapter', failureObligationIds: [], authorTaskId: null,
      authorSessionId: template.sessionId, caseCount: 1, observedFiles: [], evidenceRefs: [],
      explanation: 'The system adapter completed the original GREEN run.',
    },
  }, null);
  const plan = f.service.snapshotSync().contracts!.plans.get(`${f.planRef.id}:${f.planRef.revision}`)!;
  const green = f.service.snapshotSync().contracts!.runs.get('run-review-original')!;
  const redRunId = await f.appendRedRun(f.d.id, f.d.sessionId, f.codeState);
  f.service.setGateV2Hook(async () => ({
    run: green,
    outcome: { kind: 'ready-for-dt' as const, runRefs: [green.id], semanticUnknowns: [], completionGuard: async () => true },
  }));
  const handoff: Handoff = {
    summary: 'implementation ready',
    completedAt: 400,
    metadata: {
      changed_files: ['tests/a.test.ts'],
      commit_hash: f.codeState.headSha!,
      branch: f.codeState.branch,
      worktree_dir: f.codeState.worktreeDir,
      tdd: {
        items: plan.body.items.map(item => item.method === 'automated'
          ? { itemId: item.id, selectedFiles: item.selection.values, analysisEvidenceRefs: ['analysis-a'], redRunRef: redRunId }
          : { itemId: item.id, selectedFiles: item.selection.values, analysisEvidenceRefs: ['analysis-a'] }),
      },
    },
  };
  return { ...f, handoff };
}

describe('role completion replay', () => {
  it('P replays the original receipt, ignores completedAt, and refuses a conflicting plan', async () => {
    const f = await pFixture({ needed: false });
    await f.service.completeTask(f.p.id, f.handoff, 'p', { boundTaskId: f.p.id });
    const before = f.service.snapshotSync();
    const stored = structuredClone(before.handoffs.get(f.p.id)!);
    expect(countEvents(before, f.p.id, 'task/completed')).toBe(1);

    const replayed = await f.service.completeTask(f.p.id, {
      ...structuredClone(f.handoff), completedAt: 9999,
    }, 'p', { boundTaskId: f.p.id });
    const after = f.service.snapshotSync();
    expect(replayed.status).toBe('done');
    expect(after.events).toHaveLength(before.events.length);
    expect(countEvents(after, f.p.id, 'task/completed')).toBe(1);
    expect(after.handoffs.get(f.p.id)).toEqual(stored);

    const changedPlan = structuredClone(f.handoff);
    (changedPlan.metadata['execution_plan'] as { items: { expectedAssertions: string[] }[] })
      .items[0]!.expectedAssertions = ['Changed assertion'];
    await expect(f.service.completeTask(f.p.id, changedPlan, 'p', { boundTaskId: f.p.id }))
      .rejects.toThrow(/already completed with a different delivery request/);
    const changedSummary = structuredClone(f.handoff);
    changedSummary.summary = 'plan ready with changed summary';
    await expect(f.service.completeTask(f.p.id, changedSummary, 'p', { boundTaskId: f.p.id }))
      .rejects.toThrow(/already completed with a different delivery request/);
    expect(f.service.snapshotSync().events).toHaveLength(before.events.length);
    expect(f.service.snapshotSync().handoffs.get(f.p.id)).toEqual(stored);

    await f.service.archiveTask(f.p.id, 'human');
    const archived = f.service.snapshotSync();
    await expect(f.service.completeTask(f.p.id, {
      ...structuredClone(f.handoff), completedAt: 10000,
    }, 'p', { boundTaskId: f.p.id })).resolves.toMatchObject({ status: 'archived' });
    await expect(f.service.completeTask(f.p.id, changedSummary, 'p', { boundTaskId: f.p.id }))
      .rejects.toThrow(/already completed with a different delivery request/);
    const finalState = f.service.snapshotSync();
    expect(finalState.events).toHaveLength(archived.events.length);
    expect(countEvents(finalState, f.p.id, 'task/completed')).toBe(1);
    expect(finalState.handoffs.get(f.p.id)).toEqual(stored);
  });

  it('refuses a terminal task to a wrong actor or binding before revealing its receipt and writes nothing', async () => {
    const f = await pFixture({ needed: false });
    await f.service.completeTask(f.p.id, f.handoff, 'p', { boundTaskId: f.p.id });
    const before = f.service.snapshotSync();
    const changed = structuredClone(f.handoff);
    changed.summary = 'different summary after completion';

    for (const attempt of [
      () => f.service.completeTask(f.p.id, changed, 'w', { boundTaskId: f.p.id }),
      () => f.service.completeTask(f.p.id, changed, 'p', { boundTaskId: 'other-task' }),
      () => f.service.completeTask(f.p.id, changed, 'd', { boundTaskId: 'other-task' }),
    ]) {
      await expect(attempt()).rejects.toThrow(/^permission denied$/);
    }
    await expect(f.service.completeTask(f.p.id, changed, 'p', { boundTaskId: f.p.id }))
      .rejects.toThrow(/already completed with a different delivery request/);
    const after = f.service.snapshotSync();
    expect(after.events).toHaveLength(before.events.length);
    expect(after.handoffs.get(f.p.id)).toEqual(before.handoffs.get(f.p.id));
  });

  it('PT replays only the same plan-review target and refuses a changed target or verdict', async () => {
    const f = await ptFixture();
    await f.service.completeTask(f.pt.id, f.handoff, 'pt', { boundTaskId: f.pt.id });
    const before = f.service.snapshotSync();
    const stored = structuredClone(before.handoffs.get(f.pt.id)!);
    expect(countEvents(before, f.pt.id, 'task/completed')).toBe(1);
    expect(countEvents(before, f.pt.id, 'contract/review-recorded')).toBe(1);

    await expect(f.service.completeTask(f.pt.id, {
      ...structuredClone(f.handoff), completedAt: 8888,
    }, 'pt', { boundTaskId: f.pt.id })).resolves.toMatchObject({ status: 'done' });
    const replayed = f.service.snapshotSync();
    expect(replayed.events).toHaveLength(before.events.length);
    expect(replayed.handoffs.get(f.pt.id)).toEqual(stored);

    const changedTarget = structuredClone(f.handoff);
    (changedTarget.metadata['review_evidence'] as Record<string, unknown>)['target'] = {
      ...f.target, taskId: 'other-plan-task',
    };
    await expect(f.service.completeTask(f.pt.id, changedTarget, 'pt', { boundTaskId: f.pt.id }))
      .rejects.toThrow(/already completed with a different delivery request/);
    const omittedTarget = structuredClone(f.handoff);
    delete (omittedTarget.metadata['review_evidence'] as Record<string, unknown>)['target'];
    await expect(f.service.completeTask(f.pt.id, omittedTarget, 'pt', { boundTaskId: f.pt.id }))
      .rejects.toThrow(/already completed with a different delivery request/);
    const changedVerdict = structuredClone(f.handoff);
    (changedVerdict.metadata['review_evidence'] as Record<string, unknown>)['verdict'] = 'fail';
    await expect(f.service.completeTask(f.pt.id, changedVerdict, 'pt', { boundTaskId: f.pt.id }))
      .rejects.toThrow(/already completed with a different delivery request/);
    const finalState = f.service.snapshotSync();
    expect(finalState.events).toHaveLength(before.events.length);
    expect(finalState.handoffs.get(f.pt.id)).toEqual(stored);
  });

  it('W2 replays the exact publication receipt and refuses changed content or page binding', async () => {
    const f = await w2Fixture();
    await f.service.completeTask(f.w2.id, f.handoff, 'w', { boundTaskId: f.w2.id });
    const before = f.service.snapshotSync();
    const stored = structuredClone(before.handoffs.get(f.w2.id)!);
    expect(countEvents(before, f.w2.id, 'task/completed')).toBe(1);

    await expect(f.service.completeTask(f.w2.id, {
      ...structuredClone(f.handoff), completedAt: 7777,
    }, 'w', { boundTaskId: f.w2.id })).resolves.toMatchObject({ status: 'done' });
    const replayed = f.service.snapshotSync();
    expect(replayed.events).toHaveLength(before.events.length);
    expect(replayed.handoffs.get(f.w2.id)).toEqual(stored);

    const changedDigest = structuredClone(f.handoff);
    (changedDigest.metadata['publication'] as Record<string, unknown>)['contentDigest'] = 'f'.repeat(64);
    await expect(f.service.completeTask(f.w2.id, changedDigest, 'w', { boundTaskId: f.w2.id }))
      .rejects.toThrow(/already completed with a different delivery request/);
    const changedPage = structuredClone(f.handoff);
    changedPage.metadata['page_path'] = 'projects/wrong.md';
    await expect(f.service.completeTask(f.w2.id, changedPage, 'w', { boundTaskId: f.w2.id }))
      .rejects.toThrow(/already completed with a different delivery request/);
    const finalState = f.service.snapshotSync();
    expect(finalState.events).toHaveLength(before.events.length);
    expect(finalState.handoffs.get(f.w2.id)).toEqual(stored);
    expect(f.sink.calls.write).toBe(1);
  });

  it('D replays the original delivery with or without the matching system-bound GREEN reference', async () => {
    const f = await dFixture();
    await f.service.completeTask(f.d.id, f.handoff, 'd', { boundTaskId: f.d.id });
    const before = f.service.snapshotSync();
    const stored = structuredClone(before.handoffs.get(f.d.id)!);
    expect(countEvents(before, f.d.id, 'task/completed')).toBe(1);

    const replayWithGreen = structuredClone(stored);
    replayWithGreen.completedAt = 9000;
    await expect(f.service.completeTask(f.d.id, replayWithGreen, 'd', { boundTaskId: f.d.id }))
      .resolves.toMatchObject({ status: 'done' });
    const replayedWithoutGreen = structuredClone(f.handoff);
    replayedWithoutGreen.completedAt = 9001;
    await expect(f.service.completeTask(f.d.id, replayedWithoutGreen, 'd', { boundTaskId: f.d.id }))
      .resolves.toMatchObject({ status: 'done' });
    const after = f.service.snapshotSync();
    expect(after.events).toHaveLength(before.events.length);
    expect(after.handoffs.get(f.d.id)).toEqual(stored);

    const changedTarget = structuredClone(f.handoff);
    changedTarget.metadata['commit_hash'] = 'b'.repeat(40);
    await expect(f.service.completeTask(f.d.id, changedTarget, 'd', { boundTaskId: f.d.id }))
      .rejects.toThrow(/already completed with a different delivery request/);
    const changedSummary = structuredClone(f.handoff);
    changedSummary.summary = 'implementation ready with different summary';
    await expect(f.service.completeTask(f.d.id, changedSummary, 'd', { boundTaskId: f.d.id }))
      .rejects.toThrow(/already completed with a different delivery request/);
    expect(f.service.snapshotSync().events).toHaveLength(before.events.length);
    expect(f.service.snapshotSync().handoffs.get(f.d.id)).toEqual(stored);
  });

  it('DT replays the original delivery-review target and refuses a changed code digest or acceptance', async () => {
    const f = await reviewCompletionFixture();
    cleanups.push(() => f.dispose());
    await f.service.completeTask(f.dt.id, f.accepted(), 'dt', { boundTaskId: f.dt.id });
    const before = f.service.snapshotSync();
    const stored = structuredClone(before.handoffs.get(f.dt.id)!);
    expect(countEvents(before, f.dt.id, 'task/completed')).toBe(1);
    expect(countEvents(before, f.dt.id, 'contract/review-recorded')).toBe(1);

    await expect(f.service.completeTask(f.dt.id, {
      ...f.accepted(), completedAt: 12000,
    }, 'dt', { boundTaskId: f.dt.id })).resolves.toMatchObject({ status: 'done' });
    const replayed = f.service.snapshotSync();
    expect(replayed.events).toHaveLength(before.events.length);
    expect(replayed.handoffs.get(f.dt.id)).toEqual(stored);

    const changedDigest = f.accepted({
      target: { ...f.accepted().metadata.review_evidence.target, codeDigest: 'e'.repeat(40) },
    });
    await expect(f.service.completeTask(f.dt.id, changedDigest, 'dt', { boundTaskId: f.dt.id }))
      .rejects.toThrow(/already completed with a different delivery request/);
    const changedAcceptance = f.accepted({ acceptance: 'rejected', verdict: 'fail' });
    await expect(f.service.completeTask(f.dt.id, changedAcceptance, 'dt', { boundTaskId: f.dt.id }))
      .rejects.toThrow(/already completed with a different delivery request/);
    const finalState = f.service.snapshotSync();
    expect(finalState.events).toHaveLength(before.events.length);
    expect(finalState.handoffs.get(f.dt.id)).toEqual(stored);
  });

  it('W3 replays the accepted publication receipt and refuses changed publication content', async () => {
    const f = await w3Fixture();
    await f.service.completeTask(f.w3.id, f.handoff, 'w', { boundTaskId: f.w3.id });
    const before = f.service.snapshotSync();
    const stored = structuredClone(before.handoffs.get(f.w3.id)!);
    expect(countEvents(before, f.w3.id, 'task/completed')).toBe(1);

    await expect(f.service.completeTask(f.w3.id, {
      ...structuredClone(f.handoff), completedAt: 600,
    }, 'w', { boundTaskId: f.w3.id })).resolves.toMatchObject({ status: 'done' });
    const replayed = f.service.snapshotSync();
    expect(replayed.events).toHaveLength(before.events.length);
    expect(replayed.handoffs.get(f.w3.id)).toEqual(stored);

    const changed = structuredClone(f.handoff);
    (changed.metadata['publication'] as Record<string, unknown>)['contentDigest'] = 'a'.repeat(64);
    await expect(f.service.completeTask(f.w3.id, changed, 'w', { boundTaskId: f.w3.id }))
      .rejects.toThrow(/already completed with a different delivery request/);
    const finalState = f.service.snapshotSync();
    expect(finalState.events).toHaveLength(before.events.length);
    expect(finalState.handoffs.get(f.w3.id)).toEqual(stored);
    expect(f.sink.calls.write).toBe(1);
  });
});

describe('six-role completion replay symmetry across tool and HTTP', () => {
  type ReplayCase = {
    role: 'p' | 'pt' | 'w2' | 'd' | 'dt' | 'w3';
    taskId: string;
    service: KanbanService;
    handoff: Handoff;
    dir: string;
  };

  function stubRoute(service: KanbanService, dir: string) {
    let handler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined;
    const webServer = {
      register(route: { handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) {
        handler = route.handler;
        return () => {};
      },
    };
    const ctx = {
      get: (name: string) => name === 'webServer'
        ? webServer
        : name === 'connection'
          ? {
              operator: { id: 'operator' },
              browserPeer: { id: 'operator' },
              admit: () => ({ peer: { id: 'operator' } }),
            }
          : undefined,
      effect: (execute: () => unknown) => { const disposer = execute(); return disposer; },
    };
    const configProvider = {
      getEffective: () => ({
        storageDir: dir,
        wikiVault: { baseUrl: '', pagePrefix: '' },
        ui: { sseHeartbeatSeconds: 20 },
        reviewEngine: { mode: 'delegate' },
        prefixRoutes: {},
      }),
      mode: 'local',
      snapshot: () => ({}),
    };
    registerKanbanHttp(ctx as never, { service } as never, configProvider as never, {} as never);
    if (!handler) throw new Error('kanban route was not registered');
    return handler;
  }

  async function postComplete(
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
    taskId: string,
    summary: string,
    metadata: Record<string, unknown>,
  ): Promise<{ status: number; body: string }> {
    const req = new EventEmitter() as unknown as IncomingMessage;
    (req as { method?: string }).method = 'POST';
    (req as { url?: string }).url = '/kanban/action';
    const payload = JSON.stringify({ type: 'complete', taskId, summary, metadata });
    setTimeout(() => { req.emit('data', Buffer.from(payload)); req.emit('end'); }, 0);
    let text = '';
    const res = {
      statusCode: 0,
      setHeader() {},
      end(chunk?: unknown) { text += String(chunk ?? ''); },
    } as unknown as ServerResponse;
    await handler(req, res);
    return { status: res.statusCode, body: text };
  }

  async function completeViaTool(f: ReplayCase, summary: string, boundTaskId = f.taskId) {
    const actor = f.role === 'w2' || f.role === 'w3' ? 'w' : f.role;
    const tool = buildKanbanTools(
      f.service, () => ({ actor, boundTaskId }), undefined, f.role,
    ).find(item => item.name === 'kanban_complete')! as unknown as {
      execute(args: unknown): Promise<unknown>;
    };
    return tool.execute({ taskId: f.taskId, summary, metadata: f.handoff.metadata });
  }

  it.each([
    ['p', 'p', false],
    ['pt', 'pt', true],
    ['w2', 'w', false],
    ['d', 'd', false],
    ['dt', 'dt', true],
    ['w3', 'w', true],
  ] as const)('%s replays identically through tool and HTTP and refuses a changed request', async (role, _actor, _review) => {
    let f: ReplayCase;
    if (role === 'p') {
      const base = await pFixture({ needed: false });
      await base.service.completeTask(base.p.id, base.handoff, 'p', { boundTaskId: base.p.id });
      f = { role, taskId: base.p.id, service: base.service, handoff: base.handoff, dir: base.dir };
    } else if (role === 'pt') {
      const base = await ptFixture();
      await base.service.completeTask(base.pt.id, base.handoff, 'pt', { boundTaskId: base.pt.id });
      f = { role, taskId: base.pt.id, service: base.service, handoff: base.handoff, dir: base.dir };
    } else if (role === 'w2') {
      const base = await w2Fixture();
      await base.service.completeTask(base.w2.id, base.handoff, 'w', { boundTaskId: base.w2.id });
      f = { role, taskId: base.w2.id, service: base.service, handoff: base.handoff, dir: base.dir };
    } else if (role === 'd') {
      const base = await dFixture();
      await base.service.completeTask(base.d.id, base.handoff, 'd', { boundTaskId: base.d.id });
      f = { role, taskId: base.d.id, service: base.service, handoff: base.handoff, dir: base.eventDir };
    } else if (role === 'dt') {
      const base = await reviewCompletionFixture();
      cleanups.push(() => base.dispose());
      await base.service.completeTask(base.dt.id, base.accepted(), 'dt', { boundTaskId: base.dt.id });
      f = { role, taskId: base.dt.id, service: base.service, handoff: base.accepted(), dir: base.eventDir };
    } else {
      const base = await w3Fixture();
      await base.service.completeTask(base.w3.id, base.handoff, 'w', { boundTaskId: base.w3.id });
      const dir = mkdtempSync(join(tmpdir(), 'replay-http-'));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      f = { role, taskId: base.w3.id, service: base.service, handoff: base.handoff, dir };
    }
    const before = f.service.snapshotSync();
    const completedCount = countEvents(before, f.taskId, 'task/completed');
    expect(completedCount).toBe(1);

    // Tool: identical replay is idempotent; a changed request is refused.
    await expect(completeViaTool(f, f.handoff.summary)).resolves.toMatchObject({ id: f.taskId });
    expect(f.service.snapshotSync().events).toHaveLength(before.events.length);
    await expect(completeViaTool(f, 'changed summary via tool'))
      .rejects.toThrow(/already completed with a different delivery request/);
    expect(f.service.snapshotSync().events).toHaveLength(before.events.length);

    // HTTP: identical replay is accepted; a changed request is refused.
    const handler = stubRoute(f.service, f.dir);
    const replay = await postComplete(handler, f.taskId, f.handoff.summary, f.handoff.metadata);
    expect(replay.status).toBe(200);
    expect(f.service.snapshotSync().events).toHaveLength(before.events.length);
    const changed = await postComplete(handler, f.taskId, 'changed summary via http', f.handoff.metadata);
    expect(changed.status).not.toBe(200);
    expect(changed.body).toContain('already completed with a different delivery request');
    expect(f.service.snapshotSync().events).toHaveLength(before.events.length);
    expect(countEvents(f.service.snapshotSync(), f.taskId, 'task/completed')).toBe(1);
  });
});
