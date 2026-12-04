import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { runtimeAttemptKey } from '../../src/domain/runtime-execution.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import { createTaskSetup } from '../../src/dispatcher/runner-setup.js';
import { resolveReviewDeliveryContext } from '../../src/dispatcher/contract-view.js';
import { ContractPublicationService, type PublicationWriter, type TrustedGitEvidence } from '../../src/services/contract-publication.js';
import { reviewCompletionFixture, v2PDelivery } from '../helpers/contract-review-completion-fixture.js';
import { createDownstreamFixtureTask } from '../helpers/v2-admission-fixture.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function memoryWriter(baseUrl = 'https://kb.example.test') {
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

async function acceptedW3Fixture(staleHistory = false, canonicalDParent = false) {
  const fixture = await rekeyedReviewFixture(staleHistory);
  // Establish the accepted DT fixture; W3 verification is tested separately.
  fixture.service.setReviewCompletionPreflight(async () => null);
  const accepted = fixture.accepted(staleHistory ? { evidenceRefs: ['run:run-publication-current'] } : {});
  if (staleHistory) accepted.metadata.reviewMode.evidenceRefs = ['run:run-publication-current'];
  await fixture.service.completeTask(
    fixture.dt.id,
    accepted,
    'dt',
    { boundTaskId: fixture.dt.id },
  );
  const service = fixture.service;
  const task = await createDownstreamFixtureTask(service, {
    chainId: fixture.chainId,
    title: 'W3 publication',
    assignee: 'w',
    mode: 'kb',
    parents: canonicalDParent ? [fixture.d.id] : [fixture.d.id, fixture.dt.id],
  }, 'v');
  const dMetadata = service.snapshotSync().handoffs.get(fixture.d.id)?.metadata ?? {};
  const commitHash = typeof dMetadata['commit_hash'] === 'string'
    ? dMetadata['commit_hash']
    : 'a'.repeat(40);
  const worktreeDir = typeof dMetadata['worktree_dir'] === 'string'
    ? dMetadata['worktree_dir']
    : fixture.codeState.worktreeDir;
  const git: TrustedGitEvidence = {
    delivery: {
      commitHash,
      branch: fixture.codeState.branch,
      worktreeDir,
      push: { required: false, status: 'not-required', evidenceRefs: [] },
    },
    resolvedCommit: commitHash,
    headSha: commitHash,
    branchMatchesHead: true,
    commitInHead: true,
    targetRepo: worktreeDir,
    targetBranch: 'main',
    featureBranch: fixture.codeState.branch,
    targetRepoBound: true,
    featureBranchVerified: true,
    headExact: true,
    changeSetExact: true,
    remoteFeatureRef: null,
    remoteCommit: null,
    remoteFeatureExact: null,
    chainBound: true,
    remoteContainsCommit: null,
  };
  return { ...fixture, service, task, git };
}

async function w2Fixture() {
  const fixture = await rekeyedReviewFixture(false, 'w2');
  const plan = [...fixture.service.snapshotSync().tasks.values()].find(task =>
    task.chainId === fixture.chainId && task.assignee === 'p' && task.mode === 'openspec');
  if (!plan) throw new Error('test fixture P plan task missing');
  await fixture.service.claimTask(plan.id, 'system');
  await fixture.service.completeTask(plan.id, {
    summary: 'plan',
    metadata: v2PDelivery({
      artifactsPath: fixture.codeState.worktreeDir,
      planBody: fixture.planBody,
      policyRef: fixture.policyRef,
      planRef: fixture.planRef,
    }) as Record<string, unknown>,
    completedAt: 20,
  }, 'p', { boundTaskId: plan.id });
  const task = await createDownstreamFixtureTask(fixture.service, {
    chainId: fixture.chainId,
    title: 'W2 publication',
    assignee: 'w',
    mode: 'kb',
    parents: [plan.id],
  }, 'v');
  return { ...fixture, plan, task };
}

async function rekeyedReviewFixture(staleHistory = false, deliveryState: 'complete-d' | 'w2' = 'complete-d') {
  const source = await reviewCompletionFixture({ completeD: deliveryState === 'complete-d' });
  cleanups.push(() => source.dispose());
  if (staleHistory) {
    await source.appendRun({
      id: 'run-publication-history-stale',
      digest: 'e'.repeat(64),
      assessment: 'stale',
    });
    await source.appendRun({ id: 'run-publication-current' });
  }
  const dir = mkdtempSync(join(tmpdir(), 'publication-events-'));
  const chainId = 'ch_publication_fixture';
  const events = JSON.parse(JSON.stringify(source.service.snapshotSync().events)
    .replaceAll('chain-a', chainId)) as Array<{
      seq: number;
      chainId: string;
      taskId: string | null;
      kind: string;
      payload: Record<string, unknown>;
      author: string;
      at: number;
    }>;
  if (deliveryState === 'w2' && events.some(event =>
    event.taskId === source.d.id && event.kind === 'task/completed')) {
    throw new Error('test fixture W2 chain unexpectedly contains a completed D');
  }
  const plan = {
    id: 't_review_completion_p',
    chainId,
    title: 'P plan',
    body: '',
    assignee: 'p' as const,
    status: 'todo' as const,
    mode: 'openspec' as const,
    priority: 1,
    parents: [],
    children: [],
    createdBy: 'v' as const,
    attempts: 0,
    heartbeats: [],
    sessionId: 'kbn-t_review_completion_p',
    reworkOfTaskId: null,
    resumeSessionId: null,
    reviewAttempt: 0,
    reviewStatus: 'not-required' as const,
  };
  const proposal = events.find(event => event.kind === 'contract/plan-proposed');
  if (!proposal) throw new Error('test fixture plan proposal missing');
  proposal.taskId = plan.id;
  proposal.payload['producerTaskId'] = plan.id;
  const proposalIndex = events.indexOf(proposal);
  events.splice(proposalIndex, 0, {
    seq: proposal.seq,
    chainId,
    taskId: plan.id,
    kind: 'task/created',
    payload: { ...plan },
    author: 'v',
    at: proposal.at,
  });
  const store = new FileEventStore(dir);
  await store.appendBatch(events.map(({ seq: _seq, ...event }) => event as never));
  const service = new KanbanService(
    new FileEventStore(dir),
    undefined,
    undefined,
    (task, state) => resolveReviewDeliveryContext(state, task, 'dt'),
  );
  service.setContractArtifactStore(source.artifacts);
  return {
    ...source,
    chainId,
    dir,
    store,
    service,
    d: service.snapshotSync().tasks.get(source.d.id)!,
    dt: service.snapshotSync().tasks.get(source.dt.id)!,
  };
}


describe('completed W session with scripted model output', () => {
  it.each(['w2', 'w3'] as const)('%s completes through registered tools and remains read-only', async phase => {
    const fixture = phase === 'w2' ? await w2Fixture() : await acceptedW3Fixture(false, true);
    const { task } = fixture;
    // The publication fixture predates runtime adoption; seed the persisted V2 fact after its historical cards.
    await fixture.store.append({ chainId: fixture.chainId, taskId: null, kind: 'chain/executing', author: 'system', at: Date.now(), payload: {} });
    await fixture.store.append({ chainId: fixture.chainId, taskId: null, kind: 'runtime/adopted', author: 'system', at: Date.now(),
      payload: { version: 1, policySnapshot: DEFAULT_RUNTIME_POLICY } });
    const service = new KanbanService(new FileEventStore(fixture.dir), undefined, undefined,
      (reviewTask, state) => resolveReviewDeliveryContext(state, reviewTask, 'dt'));
    service.setContractArtifactStore(fixture.artifacts);
    const sink = memoryWriter();
    const publication = new ContractPublicationService({ kanban: service, artifacts: fixture.artifacts, mode: 'remote',
      ...('git' in fixture ? { readGitEvidence: async () => fixture.git, verifyRunInputs: async () => true } : {}) });
    const target = { kind: 'task' as const, chainId: task.chainId, taskId: task.id };
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    const registered = new Map<string, { name: string; execute(args: unknown, exec?: unknown): Promise<unknown> }>();
    const handlers = new Map<string, (payload: never, next: () => Promise<any>) => Promise<any>>();
    const registry = {
      register(definition: { name: string; execute(args: unknown, exec?: unknown): Promise<unknown> }) { registered.set(definition.name, definition); return () => registered.delete(definition.name); },
      get(name: string) { return registered.get(name); }, guard() { return () => {}; }, restrict() { return () => {}; },
    };
    const ctx = { tools: registry, get: (name: string) => name === 'tools' ? registry
      : name === 'agentPresets' ? { mount: async () => {} }
      : name === 'kanban' ? { contractPublicationService: () => publication } : undefined,
      on(name: string, handler: (payload: never, next: () => Promise<any>) => Promise<any>) { handlers.set(name, handler); return () => handlers.delete(name); },
      effect(register: () => () => void) { return register(); } };
    const agent = { id: identity.sessionId, status: 'idle', session: { header: { id: identity.sessionId, agentPreset: 'kanban-w', cwd: fixture.dir }, seq: 1, append() {} }, cancel: vi.fn(), whenIdle: async () => {} };
    await createTaskSetup({ ctx: { get: () => undefined } as never, kanban: service, wiki: sink.writer as never,
      configProvider: { getEffective: () => ({ roles: { models: {} } }), mode: 'remote' } as never },
    { task, taskId: task.id, isDExecute: false, dRepo: null, sessionCwd: fixture.dir, runtimeIdentity: identity,
      getRuntimeActivationContext: () => ({ roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [] }) })(ctx as never, agent as never);
    const preStep = handlers.get('agent/pre-step')!;
    const execute = handlers.get('tools/execute')!;
    const signal = new AbortController().signal;
    const enter = async (turn: number, step: number) => preStep({ agent, turn, step, signal, messages: [] } as never, async () => ({ kind: 'enter', messages: [] }));
    const call = async (name: string, args: unknown, callId: string) => execute({ agent, name, arguments: args, callId, rootCallId: callId, signal } as never,
      async () => ({ isError: false, value: await registered.get(name)!.execute(args, { agent, signal }), content: [] }));

    // These tool choices are scripted; no real Host, model, or model-generated response runs here.
    expect(await enter(1, 1)).toMatchObject({ kind: 'enter' });
    const published = await call('contract_publish', { content: `# ${phase} scripted publication\n` }, 'publish-1');
    expect(published).toMatchObject({ isError: false, value: { page_path: expect.any(String), publication: expect.any(Object) } });
    const result = published.value as { page_path: string; kb_url: string; publication: unknown };
    expect(await call('kanban_complete', { taskId: task.id, summary: 'Published', metadata: {
      page_path: result.page_path, kb_url: result.kb_url, publication: result.publication,
    } }, 'complete-1'))
      .toMatchObject({ isError: false, value: { id: task.id, status: 'done' } });
    const completedState = service.snapshotSync();
    const completed = structuredClone(completedState.tasks.get(task.id));
    const handoff = structuredClone(completedState.handoffs.get(task.id));
    const receipt = structuredClone(completedState.contracts!.publications.get(task.id));
    expect(receipt?.phase).toBe(phase);
    const events = structuredClone(completedState.events);
    const calls = { ...sink.calls };
    const pages = [...sink.pages];
    expect(await enter(1, 2)).toMatchObject({ kind: 'enter' });
    expect(await enter(2, 1)).toMatchObject({ kind: 'enter' });
    expect(await call('kanban_show', { taskId: task.id }, 'read-1')).toMatchObject({ value: { task: { id: task.id, status: 'done' } } });
    await expect(call('kanban_complete', { taskId: task.id, summary: 'Again' }, 'complete-again')).rejects.toThrow(/任务已完成/);
    await expect(call('kanban_comment', { taskId: task.id, body: 'must not be written' }, 'comment-1')).rejects.toThrow(/任务已完成/);
    await expect(call('contract_publish', { content: '# forbidden' }, 'publish-2')).rejects.toThrow(/任务已完成/);
    const state = await service.snapshot();
    expect(state.tasks.get(task.id)).toEqual(completed);
    expect(state.handoffs.get(task.id)).toEqual(handoff);
    expect(state.contracts!.publications.get(task.id)).toEqual(receipt);
    expect(state.events).toEqual(events);
    expect(sink.calls).toEqual(calls);
    expect([...sink.pages]).toEqual(pages);
    expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/completed')).toHaveLength(1);
    expect(state.events.filter(event => event.kind === 'runtime/attempt-started' && event.taskId === task.id)).toHaveLength(1);
    expect(state.runtime.attempts.get(runtimeAttemptKey(identity))).toBeDefined();
    expect(agent.cancel).not.toHaveBeenCalled();
    const replayed = await new KanbanService(new FileEventStore(fixture.dir)).snapshot();
    expect(replayed.tasks.get(task.id)).toEqual(completed);
    expect(replayed.handoffs.get(task.id)).toEqual(handoff);
    expect(replayed.contracts!.publications.get(task.id)).toEqual(receipt);
    expect(replayed.events).toEqual(events);
  });
});
