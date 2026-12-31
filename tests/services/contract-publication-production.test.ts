import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import { Config, type KanbanConfig } from '../../src/config.js';
import { ConfigProvider } from '../../src/services/config-provider.js';
import { KanbanProvider } from '../../src/services/kanban-provider.js';
import { reviewCompletionFixture, v2PDelivery } from '../helpers/contract-review-completion-fixture.js';
import {
  ContractPublicationService,
  readAuthoritativeGitDelivery,
  reconcilePublishedPage,
  resolveTrustedPublicationContext,
  verifyCompletedW3Publication,
  type PublicationWriter,
  type TrustedGitEvidence,
} from '../../src/services/contract-publication.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { emptyRuntimeIndex } from '../../src/domain/runtime-execution.js';
import { sha256Utf8 } from '../../src/domain/tdd-plan-fingerprint.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { resolveReviewDeliveryContext } from '../../src/dispatcher/contract-view.js';
import { ChainAuditor } from '../../src/dispatcher/chain-auditor.js';
import { installRoleTools } from '../../src/roles/toolsets.js';
import { markRoleComposition } from '../../src/dispatcher/session-identity.js';
import { buildPhaseInstruction } from '../../src/dispatcher/phase-model.js';
import { buildContext } from '../../src/dispatcher/task-context.js';
import { currentReviewDeliveryCommit, selectCurrentReviewEvidence } from '../../src/domain/current-review-evidence.js';
import { FileContractArtifactStore } from '../../src/services/contract-artifacts.js';
import { LocalWikiClient } from '../../src/wiki/local-kb-client.js';
import { syncKbLinks } from '../../src/wiki/kb-linkage.js';
import { WikiWorker } from '../../src/roles/wiki-worker.js';
import { buildCompletionMessage } from '../../src/domain/im-message.js';
import type { PublicationRecord } from '../../src/domain/execution-contract.js';
import { createDownstreamFixtureTask } from '../helpers/v2-admission-fixture.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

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
  await service.claimTask(task.id, 'system');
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
  await fixture.service.claimTask(task.id, 'system');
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
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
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

type PublishedToolReceipt = {
  page_path: string;
  kb_url: string;
  publication: {
    sourceRefs: PublicationRecord['sourceRefs'];
    contentDigest: string;
    resultRef: PublicationRecord['result'];
  };
};

async function localPublicationTools(fixture: Awaited<ReturnType<typeof w2Fixture>> | Awaited<ReturnType<typeof acceptedW3Fixture>>) {
  fixture.service = new KanbanService(new FileEventStore(fixture.dir), () => '', undefined,
    (task, state) => resolveReviewDeliveryContext(state, task, 'dt'));
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'publication-tool-disk-')));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const artifactRoot = join(root, 'artifacts');
  mkdirSync(artifactRoot);
  const artifacts = new FileContractArtifactStore(artifactRoot);
  for (const value of fixture.artifacts.json.values()) await artifacts.putJson(value);
  fixture.service.setContractArtifactStore(artifacts);
  const wiki = new LocalWikiClient(join(root, 'kb'));
  const publication = new ContractPublicationService({
    kanban: fixture.service, artifacts, mode: 'local',
    ...('git' in fixture ? { readGitEvidence: async () => fixture.git, verifyRunInputs: async () => true } : {}),
  });
  type RegisteredTool = {
    name: string;
    parameters: { properties: { metadata?: { properties?: Record<string, unknown>; additionalProperties?: boolean } } };
    execute(args: unknown, exec?: unknown): Promise<unknown>;
  };
  const tools = new Map<string, RegisteredTool>();
  const ctx = {
    tools: { register: (tool: RegisteredTool) => {
      tools.set(tool.name, tool);
      return () => tools.delete(tool.name);
    } },
    get: (name: string) => name === 'kanban' ? { contractPublicationService: () => publication } : undefined,
  };
  await installRoleTools(ctx as never, 'w', {
    kanban: fixture.service, wiki: wiki as never, taskId: fixture.task.id, kbMode: 'local',
  });
  const agent = { session: { header: {
    id: `kbn-${fixture.task.id}`, cwd: fixture.dir, agentPreset: 'kanban-w',
  } } };
  markRoleComposition(agent, { role: 'w', taskId: fixture.task.id });
  return {
    root, wiki, publication, artifacts, agent,
    combined: (content: string) => tools.get('kanban_complete')!.execute({
      taskId: fixture.task.id, summary: 'published from the trusted tool receipt', metadata: {}, content,
    }, { agent }),
    completionSchema: tools.get('kanban_complete')!.parameters.properties.metadata!,
    completionDescriptor: () => tools.get('kanban_completion_descriptor')!.execute({}, { agent }),
    preview: () => tools.get('kanban_complete')!.execute({
      taskId: fixture.task.id, summary: 'published from the trusted tool receipt', metadata: {}, dryRun: true,
    }, { agent }),
    publish: async (content: string, pagePath = 'model-supplied.md') => await tools.get('local_w_write')!.execute({
      pagePath, content,
    }, { agent }) as PublishedToolReceipt,
    complete: (metadata: unknown) => tools.get('kanban_complete')!.execute({
      taskId: fixture.task.id, summary: 'published from the trusted tool receipt', metadata,
    }, { agent }),
  };
}

describe('trusted v2 publication coordinator', () => {
  it.each(['w2', 'w3'] as const)('recovers %s through completion alone after uncertain readback without trusting a changed page', async phase => {
    const fixture = phase === 'w2' ? await w2Fixture() : await acceptedW3Fixture();
    const tools = await localPublicationTools(fixture);
    const write = vi.spyOn(tools.wiki, 'write');
    const read = tools.wiki.read.bind(tools.wiki);
    const spy = vi.spyOn(tools.wiki, 'read').mockRejectedValueOnce(new Error('offline'));
    await expect(tools.combined('# Publication notes')).rejects.toThrow(/readback.*kanban_complete.*省略 content/);
    const state = () => fixture.service.snapshotSync();
    const before = state().events.length;
    await expect(tools.preview()).resolves.toMatchObject({
      readiness: 'requires-execution', pendingChecks: expect.arrayContaining(['publish-or-reconcile']),
    });
    expect(state().events).toHaveLength(before);
    spy.mockImplementationOnce(async path => ({ ...await read(path), rawMd: 'changed' }));
    await expect(tools.complete({})).rejects.toThrow(/readback/);
    expect(state().contracts!.publications.has(fixture.task.id)).toBe(false);
    if ('git' in fixture) {
      const original = fixture.git.headSha;
      fixture.git.headSha = 'f'.repeat(40);
      await expect(tools.complete({})).rejects.toThrow();
      expect(state().contracts!.publications.has(fixture.task.id)).toBe(false);
      fixture.git.headSha = original;
    }
    await tools.complete({});
    expect(state().tasks.get(fixture.task.id)?.status).toBe('done');
    expect(state().events.filter(event => event.taskId === fixture.task.id && event.kind === 'contract/publication-recorded')).toHaveLength(1);
    expect(state().contracts!.publications.get(fixture.task.id)?.phase).toBe(phase);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it.each(['w2', 'w3'] as const)('records one %s receipt when independent services reconcile the same pending page', async phase => {
    const fixture = phase === 'w2' ? await w2Fixture() : await acceptedW3Fixture();
    const sink = memoryWriter();
    const coordinator = (kanban: KanbanService) => new ContractPublicationService({
      kanban, artifacts: fixture.artifacts, mode: 'remote',
      ...('git' in fixture ? { readGitEvidence: async () => fixture.git, verifyRunInputs: async () => true } : {}),
    });
    const first = coordinator(fixture.service);
    await expect(first.publishForTask(fixture.task.id, '# W2 notes\n', {
      ...sink.writer, read: async () => { throw new Error('offline'); },
    })).rejects.toThrow(/readback/i);
    const second = coordinator(new KanbanService(new FileEventStore(fixture.dir)));
    let releaseReaders!: () => void;
    const bothReading = new Promise<void>(resolve => { releaseReaders = resolve; });
    let readers = 0;
    const read: PublicationWriter['read'] = async path => {
      readers += 1;
      if (readers === 2) releaseReaders();
      await bothReading;
      return sink.writer.read(path);
    };
    await Promise.all([first.verifyForCompletion(fixture.task.id, read), second.verifyForCompletion(fixture.task.id, read)]);
    const events = fixture.service.snapshotSync().events.filter(event => event.taskId === fixture.task.id);
    expect(sink.calls).toEqual({ write: 1, read: 2 });
    expect(events.filter(event => event.kind === 'contract/publication-checkpoint'
      && (event.payload['publication'] as { step?: string })?.step === 'verified')).toHaveLength(1);
    expect(events.filter(event => event.kind === 'contract/publication-recorded')).toHaveLength(1);
  });

  it('publishes the exact adopted structured plan along with W2 commentary', async () => {
    const fixture = await w2Fixture();
    const sink = memoryWriter();
    const result = await new ContractPublicationService({ kanban: fixture.service, artifacts: fixture.artifacts, mode: 'remote' })
      .publishForTask(fixture.task.id, '# W2 notes\n', sink.writer);
    const page = sink.pages.get(result.pagePath)!;
    const active = fixture.service.snapshotSync().contracts!.active.get(fixture.chainId)!;
    const plan = fixture.service.snapshotSync().contracts!.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!;
    expect(page).toContain('# W2 notes');
    expect(page).toContain('已采纳结构化计划');
    expect(page).toContain(JSON.stringify(plan.body, null, 2).split('\n').map(line => `    ${line}`).join('\n'));
    expect(page).toContain(plan.ref.digest);
    expect(result.publication.contentDigest).toBe(sha256Utf8(page));
    expect(result.publication.sourceRefs).toEqual([plan.ref]);
    expect(sink.calls).toEqual({ write: 1, read: 1 });
  });

  it('rejects a W2 checkpoint bound to a different active plan before recording it', async () => {
    const fixture = await w2Fixture();
    const before = fixture.service.snapshotSync().events.length;
    await expect(fixture.service.appendContractEvent({
      type: 'contract/publication-checkpoint', chainId: fixture.chainId,
      publication: {
        requestId: 'publication-stale-plan', taskId: fixture.task.id, phase: 'w2',
        sourceRefs: [{ id: 'other-plan', revision: 1, digest: 'f'.repeat(64) }],
        pagePath: 'wiki/sources/stale.md', contentDigest: 'a'.repeat(64), step: 'requested', result: null,
      },
    }, fixture.task.id)).rejects.toThrow(/active.*plan|plan.*active/i);
    expect(fixture.service.snapshotSync().events).toHaveLength(before);
  });

  it('reconciles a historical W2 pending page using its original content and path', async () => {
    const fixture = await w2Fixture();
    const sink = memoryWriter();
    const content = '# legacy plan\n';
    const raw = await resolveTrustedPublicationContext({ state: fixture.service.snapshotSync(), taskId: fixture.task.id,
      content, mode: 'remote', artifacts: fixture.artifacts });
    await fixture.service.appendContractEvent({
      type: 'contract/publication-checkpoint', chainId: fixture.chainId,
      publication: { requestId: `publication:${fixture.task.id}:w2:${raw.contentDigest}`, taskId: fixture.task.id,
        phase: 'w2', sourceRefs: raw.sourceRefs, pagePath: raw.pagePath, contentDigest: raw.contentDigest,
        step: 'requested', result: null },
    }, fixture.task.id);
    sink.pages.set(raw.pagePath, content);
    const result = await new ContractPublicationService({ kanban: fixture.service, artifacts: fixture.artifacts, mode: 'remote' })
      .publishForTask(fixture.task.id, content, sink.writer);
    expect(result.pagePath).toBe(raw.pagePath);
    expect(result.publication.contentDigest).toBe(sha256Utf8(content));
    expect(sink.calls.write).toBe(0);
    expect(sink.pages.size).toBe(1);
    const replay = await new ContractPublicationService({ kanban: fixture.service, artifacts: fixture.artifacts, mode: 'remote' })
      .publishForTask(fixture.task.id, content, sink.writer);
    expect(replay.replayed).toBe(true);
    expect(replay.pagePath).toBe(raw.pagePath);
    expect(sink.calls.write).toBe(0);
  });

  it('does not verify a W2 publication when the task is blocked during readback', async () => {
    const fixture = await w2Fixture();
    const pages = new Map<string, string>();
    const writer: PublicationWriter = {
      baseUrl: 'https://kb.example.test',
      async write(path, content) { pages.set(path, content); return { path }; },
      async read(path) {
        await fixture.service.blockTask(fixture.task.id, 'human paused publication', 'human');
        return { path, rawMd: pages.get(path)! };
      },
    };
    const publication = new ContractPublicationService({ kanban: fixture.service, artifacts: fixture.artifacts, mode: 'remote' });
    await expect(publication.publishForTask(fixture.task.id, '# notes\n', writer)).rejects.toThrow(/running task/i);
    const state = fixture.service.snapshotSync();
    expect(state.tasks.get(fixture.task.id)?.status).toBe('blocked');
    expect(state.contracts!.publications.has(fixture.task.id)).toBe(false);
    expect([...state.contracts!.pendingPublications.values()].find(item => item.taskId === fixture.task.id)?.step).toBe('written');
    expect(pages.size).toBe(1);
  });

  it.each(['w2', 'w3'] as const)('refuses changed %s notes while a previous page remains uncertain', async phase => {
    const fixture = phase === 'w2' ? await w2Fixture() : await acceptedW3Fixture();
    let writes = 0;
    const writer: PublicationWriter = {
      baseUrl: 'https://kb.example.test',
      async write() { writes++; throw new Error('unknown write result'); },
      async read() { throw new Error('unavailable'); },
    };
    const publication = new ContractPublicationService({
      kanban: fixture.service, artifacts: fixture.artifacts, mode: 'remote',
      ...('git' in fixture ? { readGitEvidence: async () => fixture.git, verifyRunInputs: async () => true } : {}),
    });
    await expect(publication.publishForTask(fixture.task.id, '# first\n', writer)).rejects.toThrow();
    await expect(publication.publishForTask(fixture.task.id, '# different\n', writer)).rejects.toThrow(/different W[23] publication.*pending/i);
    expect(writes).toBe(1);
    expect([...fixture.service.snapshotSync().contracts!.pendingPublications.values()].filter(item => item.taskId === fixture.task.id)).toHaveLength(1);
  });
  it('completes W2 using only the registered local writer receipt and persists the exact handoff', async () => {
    const fixture = await w2Fixture();
    const tools = await localPublicationTools(fixture);
    const content = '# plan from a real disk-backed publication\n';
    const receipt = await tools.publish(content);
    expect(receipt.publication).toBeDefined();
    const storedPage = readFileSync(join(tools.wiki.root, receipt.page_path), 'utf8');
    expect(storedPage.startsWith(content)).toBe(true);
    expect(storedPage).toContain('已采纳结构化计划');
    expect(receipt.publication.contentDigest).toBe(sha256Utf8(storedPage));
    await tools.complete({ page_path: receipt.page_path, kb_url: receipt.kb_url, publication: receipt.publication });
    const state = fixture.service.snapshotSync();
    const recorded = state.contracts!.publications.get(fixture.task.id)!;
    expect(state.tasks.get(fixture.task.id)?.status).toBe('done');
    expect(state.events.filter(event => event.taskId === fixture.task.id && event.kind === 'task/blocked')).toEqual([]);
    expect(state.handoffs.get(fixture.task.id)?.metadata['publication']).toEqual({
      sourceRefs: recorded.sourceRefs, contentDigest: recorded.contentDigest, resultRef: recorded.result,
    });
    expect(new KanbanService(new FileEventStore(fixture.dir)).snapshotSync().handoffs.get(fixture.task.id)?.metadata['publication'])
      .toEqual(receipt.publication);
  });

  it.each(['w2', 'w3'] as const)('completes %s from the durable receipt without a model echo', async phase => {
    const fixture = phase === 'w2' ? await w2Fixture() : await acceptedW3Fixture();
    const tools = await localPublicationTools(fixture);
    const before = await fixture.service.preflightCompletion(fixture.task.id, {
      summary: 'waiting for publication', metadata: {}, completedAt: Date.now(),
    }, 'w', { boundTaskId: fixture.task.id });
    expect(before.errors).toEqual(expect.arrayContaining([expect.objectContaining({
      path: 'contract.publication', fix: expect.stringContaining('publicationAction'),
    })]));
    expect(before.errors.some(error => error.fix.includes('Add metadata.publication'))).toBe(false);
    const receipt = await tools.publish('# published without a complete echo\n');
    const descriptor = await tools.completionDescriptor() as { role: string; properties: Record<string, unknown>; required: string[] };
    expect(descriptor.role).toBe(phase);
    expect(descriptor).toMatchObject({ readyToComplete: true });
    expect((descriptor as Record<string, unknown>).skeleton).toEqual({});
    expect(tools.completionSchema.additionalProperties).toBe(false);
    expect(Object.keys(tools.completionSchema.properties ?? {}).sort()).toEqual(Object.keys(descriptor.properties).sort());
    expect(descriptor.required).toEqual([]);
    const invalid = phase === 'w2' ? 'report' : 'delegation';
    await expect(tools.complete({ [invalid]: {} })).rejects.toThrow(`"metadata.${invalid}" is not a declared property`);
    await tools.complete({});
    const state = fixture.service.snapshotSync();
    expect(state.tasks.get(fixture.task.id)?.status).toBe('done');
    expect(state.handoffs.get(fixture.task.id)?.metadata).toMatchObject({
      page_path: receipt.page_path, kb_url: receipt.kb_url, publication: receipt.publication,
    });
    expect(state.events.filter(event => event.taskId === fixture.task.id && event.kind === 'task/blocked')).toEqual([]);
  });

  it.each(['w2', 'w3'] as const)('revalidates %s approval after readback on both completion paths and recovers without rewriting', async phase => {
    for (const combined of [false, true]) {
      const fixture = phase === 'w2' ? await w2Fixture() : await acceptedW3Fixture();
      const tools = await localPublicationTools(fixture);
      const content = '# approved publication\n';
      const write = vi.spyOn(tools.wiki, 'write');
      const receipt = await tools.publish(content);
      const submit = () => combined ? tools.combined(content) : tools.complete({});
      const id = fixture.task.id;
      const state = () => fixture.service.snapshotSync();
      const before = state().events;
      expect(await fixture.service.preflightCompletion(id, {
        summary: 'published from the trusted tool receipt', metadata: {}, completedAt: Date.now(),
      }, 'w', { boundTaskId: id })).toMatchObject({ ok: true });
      expect(state().events).toEqual(before);
      const original = fixture.service.snapshot.bind(fixture.service);
      const read = tools.wiki.read.bind(tools.wiki);
      let invalid = false;
      const spy = vi.spyOn(fixture.service, 'snapshot').mockImplementation(async () => {
        const copy = await original();
        if (invalid) {
          for (const [key, approval] of copy.contracts!.approvals) {
            copy.contracts!.approvals.set(key, { ...approval, candidateDigest: '0'.repeat(64) });
          }
          copy.contracts!.policyApprovals.clear();
        }
        return copy;
      });
      vi.spyOn(tools.wiki, 'read').mockImplementationOnce(async path => {
        const page = await read(path);
        invalid = true;
        return page;
      });
      await expect(submit()).rejects.toThrow(/active adopted plan is unavailable/);
      expect(invalid).toBe(true);
      expect(state().tasks.get(id)?.status).toBe('running');
      expect(state().handoffs.has(id)).toBe(false);
      spy.mockRestore();
      await submit();
      expect(write).toHaveBeenCalledTimes(1);
      expect(state().tasks.get(id)?.status).toBe('done');
      expect(state().handoffs.get(id)?.metadata).toMatchObject({ publication: receipt.publication });
      expect(state().events.filter(event => event.taskId === id && event.kind === 'task/completed')).toHaveLength(1);
    }
  });

  it.each(['headExact', 'changeSetExact'] as const)('recovers W3 when %s changes during the first readback', async field => {
    const fixture = await acceptedW3Fixture();
    const tools = await localPublicationTools(fixture);
    const id = fixture.task.id;
    const write = vi.spyOn(tools.wiki, 'write');
    const read = tools.wiki.read.bind(tools.wiki);
    const submit = () => tools.combined('# accepted delivery');
    vi.spyOn(tools.wiki, 'read').mockImplementationOnce(async path => {
      const page = await read(path);
      Object.assign(fixture.git, { [field]: false });
      return page;
    });
    await expect(submit()).rejects.toThrow(/accepted HEAD/);
    const state = fixture.service.snapshotSync();
    expect(state.tasks.get(id)?.status).toBe('running');
    expect(state.contracts!.publications.has(id)).toBe(false);
    expect([...state.contracts!.pendingPublications.values()].find(p => p.taskId === id)?.step).toBe('written');
    Object.assign(fixture.git, { [field]: true });
    await submit();
    expect(write).toHaveBeenCalledTimes(1);
    expect(fixture.service.snapshotSync().tasks.get(id)?.status).toBe('done');
  });

  it('recovers W2 on the same card when no page path exists before first publication', async () => {
    const fixture = await w2Fixture();
    const tools = await localPublicationTools(fixture);
    await expect(tools.completionDescriptor()).resolves.toMatchObject({
      systemFacts: { publication: null, publicationAction: expect.stringContaining('pagePath=auto') },
    });
    await expect(tools.complete({})).rejects.toThrow(/recovery:completion-preflight-failed[\s\S]*pagePath=auto/);
    const receipt = await tools.publish('# adopted plan', 'auto');
    expect(receipt.page_path).toMatch(/^wiki[/]sources[/]/);
    await expect(tools.completionDescriptor()).resolves.toMatchObject({
      systemFacts: { publicationAction: expect.stringContaining('不重发'), publication: { pagePath: receipt.page_path } },
    });
    await tools.complete({});
    const state = fixture.service.snapshotSync();
    expect(state.tasks.get(fixture.task.id)?.status).toBe('done');
    expect(state.contracts!.publications.size).toBe(1);
  });

  it('rejects W completion without a publication or with a false echoed receipt', async () => {
    const fixture = await w2Fixture();
    const tools = await localPublicationTools(fixture);
    await expect(tools.complete({})).rejects.toThrow();
    await tools.publish('# recorded\n');
    await expect(tools.complete({ page_path: 'wiki/sources/forged.md' })).rejects.toThrow();
    expect(fixture.service.snapshotSync().tasks.get(fixture.task.id)?.status).toBe('running');
  });

  it('completes W3 with a trusted tool receipt and renders its optional structured report', async () => {
    const fixture = await acceptedW3Fixture(false, true);
    const plan = [...fixture.service.snapshotSync().tasks.values()].find(task => task.assignee === 'p')!;
    await fixture.service.claimTask(plan.id, 'system');
    await fixture.service.completeTask(plan.id, {
      summary: 'plan', completedAt: 20,
      metadata: v2PDelivery({ artifactsPath: fixture.codeState.worktreeDir, planBody: fixture.planBody,
        policyRef: fixture.policyRef, planRef: fixture.planRef }) as Record<string, unknown>,
    }, 'p', { boundTaskId: plan.id });
    const card = await fixture.service.createSpecCard(fixture.chainId, {
      problem: 'delivery report', solution: 'publish the accepted delivery', user_stories: [],
      impl_decisions: [], testing: 'check the persistent receipt', out_of_scope: 'host runtime acceptance',
    }, 'human');
    await fixture.service.approveSpecCard(card.id, 'human');
    const tools = await localPublicationTools(fixture);
    const receipt = await tools.publish('# final accepted delivery\n');
    const report = { requirement: 'Trusted receipt delivery', status: 'Published for user review',
      branch: fixture.codeState.branch, acceptance: 'Source seam checked', verification: 'Persistent receipt checked',
      leftovers: ['Host acceptance pending'], todos: ['Run the user checklist'] };
    await tools.complete({ page_path: receipt.page_path, kb_url: receipt.kb_url, publication: receipt.publication, report });
    const state = fixture.service.snapshotSync();
    expect(state.tasks.get(fixture.task.id)?.status).toBe('done');
    expect(state.handoffs.get(fixture.task.id)?.metadata['report']).toEqual(report);
    expect(state.chains.get(fixture.chainId)?.status).toBe('awaiting-merge-confirm');
    await fixture.service.confirmMerge(fixture.chainId, 'Isolated source test only', 'human');
    await fixture.service.completeChainMerge(fixture.chainId);
    const message = buildCompletionMessage(fixture.service.snapshotSync(), fixture.chainId, fixture.task.id, Date.now());
    expect(message).toContain('需求：Trusted receipt delivery');
    expect(message).toContain('状态：Published for user review');
  });

  it('keeps the W3 completion when the chain closeout request fails', async () => {
    const fixture = await acceptedW3Fixture(false, true);
    const plan = [...fixture.service.snapshotSync().tasks.values()].find(task => task.assignee === 'p')!;
    await fixture.service.claimTask(plan.id, 'system');
    await fixture.service.completeTask(plan.id, {
      summary: 'plan', completedAt: 20,
      metadata: v2PDelivery({ artifactsPath: fixture.codeState.worktreeDir, planBody: fixture.planBody,
        policyRef: fixture.policyRef, planRef: fixture.planRef }) as Record<string, unknown>,
    }, 'p', { boundTaskId: plan.id });
    const card = await fixture.service.createSpecCard(fixture.chainId, {
      problem: 'delivery report', solution: 'publish the accepted delivery', user_stories: [],
      impl_decisions: [], testing: 'check the persistent receipt', out_of_scope: 'host runtime acceptance',
    }, 'human');
    await fixture.service.approveSpecCard(card.id, 'human');
    const tools = await localPublicationTools(fixture);
    const receipt = await tools.publish('# final accepted delivery\n');
    // The card is already delivered and durable. A closeout failure belongs to
    // the chain recovery path and must not turn the delivery into a failure.
    vi.spyOn(fixture.service, 'requestChainMerge').mockRejectedValue(new Error('closeout unavailable'));
    await tools.complete({ page_path: receipt.page_path, kb_url: receipt.kb_url, publication: receipt.publication });
    const state = fixture.service.snapshotSync();
    expect(state.tasks.get(fixture.task.id)?.status).toBe('done');
    const pending = state.events.filter(event => event.kind === 'task/commented'
      && String(event.payload['body'] ?? '').startsWith('[closeout-pending]'));
    expect(pending).toHaveLength(1);
    expect(String(pending[0]?.payload['body'] ?? '')).toContain('closeout unavailable');
  });

  it('rejects an explicitly provided malformed W3 report before recording completion', async () => {
    const fixture = await acceptedW3Fixture(false, true);
    const tools = await localPublicationTools(fixture);
    const receipt = await tools.publish('# final delivery with malformed report\n');
    await expect(tools.complete({ page_path: receipt.page_path, kb_url: receipt.kb_url,
      publication: receipt.publication, report: { status: 'missing requirement' } }))
      .rejects.toThrow(/report.requirement.*required/);
    const state = fixture.service.snapshotSync();
    // S2: a malformed W3 report is correctable input evidence, not a block.
    expect(state.tasks.get(fixture.task.id)?.status).toBe('running');
    expect(state.events.some(event => event.taskId === fixture.task.id && event.kind === 'task/blocked')).toBe(false);
    const rejection = state.events.findLast(event => event.taskId === fixture.task.id && event.kind === 'task/completion-rejected');
    expect(rejection?.payload['failureFact']).toMatchObject({ disposition: 'correctable', category: 'correctable-input' });
    expect(state.events.some(event => event.taskId === fixture.task.id && event.kind === 'task/completed')).toBe(false);
  });

  it('returns the trusted publication from WikiWorker sync without deriving a second receipt', async () => {
    const fixture = await w2Fixture();
    const tools = await localPublicationTools(fixture);
    const previousHome = process.env.DSH_HOME;
    process.env.DSH_HOME = tools.root;
    try {
      const workspace = join(tools.root, 'storages', 'kanban', 'workspaces', fixture.chainId, fixture.task.id);
      mkdirSync(workspace, { recursive: true });
      const source = join(workspace, 'plan.md');
      writeFileSync(source, '# synchronized plan\n');
      const worker = new WikiWorker(fixture.service, tools.wiki as never, {
        pagePrefix: 'wiki/', kbMode: 'local', publication: tools.publication,
      });
      const receipt = await worker.syncToWiki(fixture.task, source);
      expect((receipt as PublishedToolReceipt).publication).toBeDefined();
      await tools.complete(receipt);
      expect(fixture.service.snapshotSync().tasks.get(fixture.task.id)?.status).toBe('done');
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousHome;
    }
  });

  it('accepts a same-content P replay and completes the W2 chain', async () => {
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

    const state = fixture.service.snapshotSync();
    expect(state.tasks.get(plan.id)?.status).toBe('done');
    expect(state.contracts?.active.get(fixture.chainId)?.planRef).toEqual(fixture.planRef);
    expect([...state.contracts!.planProposals.values()].filter(proposal =>
      proposal.chainId === fixture.chainId)).toHaveLength(1);

    const task = await createDownstreamFixtureTask(fixture.service, {
      chainId: fixture.chainId,
      title: 'W2 publication after replay',
      assignee: 'w',
      mode: 'kb',
      parents: [plan.id],
    }, 'v');
    await fixture.service.claimTask(task.id, 'system');
    const publication = await new ContractPublicationService({
      kanban: fixture.service,
      artifacts: fixture.artifacts,
      mode: 'remote',
    }).publishForTask(task.id, '# plan\n', memoryWriter().writer);
    expect(publication.publication.phase).toBe('w2');
  });

  it('rejects a different-content P delivery when an effective plan exists', async () => {
    const fixture = await rekeyedReviewFixture();
    const plan = [...fixture.service.snapshotSync().tasks.values()].find(task =>
      task.chainId === fixture.chainId && task.assignee === 'p' && task.mode === 'openspec');
    if (!plan) throw new Error('test fixture P plan task missing');
    await fixture.service.claimTask(plan.id, 'system');
    const changedBody = {
      ...(fixture.planBody as Record<string, unknown>),
      artifactRefs: [{
        path: 'different-plan.json',
        sha256: canonicalDigest('different-plan'),
        mediaType: 'application/json',
        complete: true,
      }],
    };
    await expect(fixture.service.completeTask(plan.id, {
      summary: 'changed plan',
      metadata: v2PDelivery({
        artifactsPath: fixture.codeState.worktreeDir,
        planBody: changedBody,
        policyRef: fixture.policyRef,
        planRef: fixture.planRef,
      }) as Record<string, unknown>,
      completedAt: 20,
    }, 'p', { boundTaskId: plan.id }))
      .rejects.toThrow(/cannot replace the effective plan/);
    expect(fixture.service.snapshotSync().tasks.get(plan.id)?.status).toBe('running');
  });

  it.each(['w2', 'w3'] as const)('publishes %s through the registered bound tool and replays the durable receipt', async phase => {
    const fixture = phase === 'w2' ? await w2Fixture() : await acceptedW3Fixture(false, true);
    const sink = memoryWriter();
    const publication = new ContractPublicationService({
      kanban: fixture.service, artifacts: fixture.artifacts, mode: 'remote',
      ...('git' in fixture ? { readGitEvidence: async () => fixture.git, verifyRunInputs: async () => true } : {}),
    });
    const tools = new Map<string, { execute: (args: unknown, exec?: unknown) => Promise<unknown> }>();
    const registry = { register: (tool: { name: string; execute: (args: unknown, exec?: unknown) => Promise<unknown> }) => {
      tools.set(tool.name, tool); return () => tools.delete(tool.name);
    } };
    const ctx = { tools: registry, get: (name: string) => name === 'kanban'
      ? { contractPublicationService: () => publication } : undefined };
    await installRoleTools(ctx as never, 'w', {
      kanban: fixture.service, wiki: sink.writer as never, taskId: fixture.task.id, kbMode: 'remote',
    });
    const agent = { id: `kbn-${fixture.task.id}`, session: { header: {
      id: `kbn-${fixture.task.id}`, cwd: fixture.dir, agentPreset: 'kanban-w',
    } } };
    markRoleComposition(agent, { role: 'w', taskId: fixture.task.id });
    const content = `# ${phase} current publication\n`;
    const intent = phase === 'w2' ? '按本轮 W 角色合同发布当前计划。' : '按本轮 W 角色合同归档当前交付。';
    expect(buildPhaseInstruction(phase))
      .toBe(`## ${phase.toUpperCase()} 阶段任务\n${intent}`);
    const prompt = buildContext({ mode: 'remote', getEffective: () => ({}) } as never,
      fixture.task, fixture.service.snapshotSync(), false);
    const activePlanRef = fixture.service.snapshotSync().contracts!.active.get(fixture.chainId)!.planRef!;
    expect(prompt).toContain(`activePlan=${activePlanRef.id}@${activePlanRef.revision}:${activePlanRef.digest}`);
    expect(prompt).toContain('required=[page_path, kb_url, publication]');
    expect(prompt).toContain('handoff.metadata');
    if (phase === 'w3') expect(prompt).toContain(`acceptedReview=review:${fixture.dt.id}`);
    // V2 remote W uses the bound publication tool; the legacy wiki_write stays legacy-only.
    expect(tools.has('wiki_write')).toBe(false);
    const writer = tools.get('contract_publish')!;
    expect(writer).toBeDefined();
    await expect(writer.execute({ content }, { agent: {} })).rejects.toThrow();
    expect(sink.calls).toEqual({ write: 0, read: 0 });
    const result = await writer.execute({ content }, { agent }) as PublishedToolReceipt & { path: string };
    const persisted = fixture.service.snapshotSync().contracts!.publications.get(fixture.task.id)!;
    expect(persisted.phase).toBe(phase);
    expect(persisted.pagePath).toBe(result.path);
    const storedPage = sink.pages.get(result.path)!;
    expect(storedPage.startsWith(content)).toBe(true);
    if (phase === 'w2') expect(storedPage).toContain('已采纳结构化计划');
    else expect(storedPage).toBe(content);
    expect(persisted.contentDigest).toBe(sha256Utf8(storedPage));
    expect(persisted.sourceRefs).toEqual(phase === 'w2' ? [activePlanRef] : expect.any(Array));
    expect(persisted.result.complete).toBe(true);
    expect(persisted.result.sha256).toBe(sha256Utf8(storedPage));
    expect(result.page_path).toBe(persisted.pagePath);
    expect(result.publication).toEqual({ sourceRefs: persisted.sourceRefs, contentDigest: persisted.contentDigest, resultRef: persisted.result });
    expect(new KanbanService(new FileEventStore(fixture.dir)).snapshotSync().contracts!.publications.get(fixture.task.id)).toEqual(persisted);
    await writer.execute({ content }, { agent });
    expect(sink.calls).toEqual({ write: 1, read: 1 });
    const metadata = {
      kb_url: result.kb_url,
      page_path: result.page_path,
      publication: result.publication,
    };
    await expect(fixture.service.completeTask(fixture.task.id, {
      summary: 'published', metadata: { ...metadata, page_path: 'projects/wrong.md' }, completedAt: Date.now(),
    }, 'w', { boundTaskId: fixture.task.id })).rejects.toThrow(/publication receipt/);
    const rejectedState = fixture.service.snapshotSync();
    expect(rejectedState.tasks.get(fixture.task.id)?.status).toBe('running');
    expect(rejectedState.events.filter(event => event.taskId === fixture.task.id && event.kind === 'task/blocked')).toEqual([]);
    const rejection = rejectedState.events.findLast(event => event.taskId === fixture.task.id && event.kind === 'task/completion-rejected');
    expect(rejection?.payload['failureFact']).toMatchObject({ disposition: 'correctable', category: 'correctable-input' });
    expect(sink.calls).toEqual({ write: 1, read: 1 });
    // The formal receiver independently reads the page after the publication call.
    await tools.get('kanban_complete')!.execute({ taskId: fixture.task.id, summary: 'published', metadata }, { agent });
    expect(fixture.service.snapshotSync().tasks.get(fixture.task.id)?.status).toBe('done');
    expect(sink.calls).toEqual({ write: 1, read: 2 });
    await expect(fixture.service.completeTask(fixture.task.id, {
      summary: 'published', metadata, completedAt: Date.now(),
    }, 'w', { boundTaskId: fixture.task.id })).resolves.toMatchObject({ status: 'done' });
    await expect(fixture.service.completeTask(fixture.task.id, {
      summary: 'different summary', metadata, completedAt: Date.now(),
    }, 'w', { boundTaskId: fixture.task.id })).rejects.toThrow(/already completed with a different delivery request/);
    expect(fixture.service.snapshotSync().events.filter(event =>
      event.taskId === fixture.task.id && event.kind === 'task/completed')).toHaveLength(1);
  });

  it('writes, checkpoints, reads back, and records a W2 publication once', async () => {
    const fixture = await w2Fixture();
    const sink = memoryWriter();
    const service = new ContractPublicationService({
      kanban: fixture.service,
      artifacts: fixture.artifacts,
      mode: 'remote',
    });
    const first = await service.publishForTask(fixture.task.id, '# plan\n', sink.writer);
    const second = await service.publishForTask(fixture.task.id, '# plan\n', sink.writer);

    expect(sink.calls).toEqual({ write: 1, read: 1 });
    expect(second.replayed).toBe(true);
    const written = sink.pages.get(first.pagePath)!;
    expect(written.startsWith('# plan\n')).toBe(true);
    expect(written).toContain('已采纳结构化计划');
    expect(first.pagePath).toContain(sha256Utf8(written));
    expect(first.publication.sourceRefs).toEqual([
      fixture.service.snapshotSync().contracts!.active.get(fixture.chainId)!.planRef,
    ]);
    expect(fixture.service.snapshotSync().contracts!.pendingPublications.get(
      `publication:${fixture.task.id}:w2:${sha256Utf8(written)}`,
    )?.step).toBe('verified');
  });

  it.each(['w2', 'w3'] as const)(
    'recovers %s from a fresh store when the external write happened before the receipt checkpoint',
    async phase => {
      const fixture = phase === 'w2' ? await w2Fixture() : await acceptedW3Fixture(false, true);
      const pages = new Map<string, string>();
      const calls = { write: 0, read: 0 };
      let lostReceipt = true;
      const writer: PublicationWriter = {
        baseUrl: 'https://kb.example.test',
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
      const firstKanban = new KanbanService(new FileEventStore(fixture.dir));
      const firstPublication = new ContractPublicationService({
        kanban: firstKanban,
        artifacts: fixture.artifacts,
        mode: 'remote',
        ...('git' in fixture ? { readGitEvidence: async () => fixture.git, verifyRunInputs: async () => true } : {}),
      });
      const firstKanbanWithFault = {
        snapshot: () => firstKanban.snapshot(),
        appendContractEvent: async (...args: Parameters<KanbanService['appendContractEvent']>) => {
          if (lostReceipt && args[0].type === 'contract/publication-checkpoint'
            && args[0].publication.step === 'written') {
            lostReceipt = false;
            throw new Error('process exited before written receipt persisted');
          }
          return await firstKanban.appendContractEvent(...args);
        },
      };
      const failingPublication = new ContractPublicationService({
        kanban: firstKanbanWithFault,
        artifacts: fixture.artifacts,
        mode: 'remote',
        ...('git' in fixture ? { readGitEvidence: async () => fixture.git, verifyRunInputs: async () => true } : {}),
      });
      await expect(failingPublication.publishForTask(fixture.task.id, '# canonical notes\n', writer))
        .rejects.toThrow(/receipt|written/i);
      expect(calls.write).toBe(1);
      expect(calls.read).toBe(0);
      expect(pages.size).toBe(1);
      const beforeRestart = firstKanban.snapshotSync().contracts!;
      const pendingBefore = [...beforeRestart.pendingPublications.values()].find(entry => entry.taskId === fixture.task.id)!;
      expect(pendingBefore.step).toBe('uncertain');
      expect(beforeRestart.publications.has(fixture.task.id)).toBe(false);
      expect(firstKanban.snapshotSync().events.filter(event =>
        event.taskId === fixture.task.id && event.kind === 'contract/publication-recorded')).toHaveLength(0);
      expect(firstKanban.snapshotSync().events.filter(event =>
        event.taskId === fixture.task.id && event.kind === 'task/completed')).toHaveLength(0);
      const writtenPage = [...pages.values()][0]!;
      const writtenDigest = sha256Utf8(writtenPage);

      const restartedKanban = new KanbanService(new FileEventStore(fixture.dir));
      const restartedPublication = new ContractPublicationService({
        kanban: restartedKanban,
        artifacts: fixture.artifacts,
        mode: 'remote',
        ...('git' in fixture ? { readGitEvidence: async () => fixture.git, verifyRunInputs: async () => true } : {}),
      });
      expect(restartedKanban.snapshotSync().contracts!.publications.has(fixture.task.id)).toBe(false);
      expect(restartedKanban.snapshotSync().contracts!.pendingPublications.get(pendingBefore.requestId)?.step).toBe('uncertain');
      expect(restartedKanban.snapshotSync().events.filter(event =>
        event.taskId === fixture.task.id && event.kind === 'contract/publication-recorded')).toHaveLength(0);

      const recovered = await restartedPublication.publishForTask(fixture.task.id, '# canonical notes\n', writer);

      expect(calls.write).toBe(1);
      expect(calls.read).toBe(2);
      expect(pages.size).toBe(1);
      expect(recovered.pagePath).toBe(pendingBefore.pagePath);
      expect(recovered.publication.contentDigest).toBe(writtenDigest);
      expect(recovered.publication.result).toEqual({
        path: pendingBefore.pagePath,
        sha256: writtenDigest,
        mediaType: 'text/markdown',
        complete: true,
      });
      const replayKanban = new KanbanService(new FileEventStore(fixture.dir));
      const replayPublication = new ContractPublicationService({
        kanban: replayKanban,
        artifacts: fixture.artifacts,
        mode: 'remote',
        ...('git' in fixture ? { readGitEvidence: async () => fixture.git, verifyRunInputs: async () => true } : {}),
      });
      const replay = await replayPublication.publishForTask(fixture.task.id, '# canonical notes\n', writer);
      expect(replay.replayed).toBe(true);
      expect(replay.publication).toEqual(recovered.publication);
      expect(calls.write).toBe(1);
      expect(calls.read).toBe(2);
      expect(replayKanban.snapshotSync().contracts!.pendingPublications.get(pendingBefore.requestId)?.step).toBe('verified');
      expect(replayKanban.snapshotSync().events.filter(event =>
        event.taskId === fixture.task.id && event.kind === 'contract/publication-recorded')).toHaveLength(1);
      expect(replayKanban.snapshotSync().events.filter(event =>
        event.taskId === fixture.task.id && event.kind === 'task/completed')).toHaveLength(0);
    },
  );

  it.each(['w2', 'w3'] as const)(
    'resumes %s completion from a fresh store after the publication receipt is stored but the card is not completed',
    async phase => {
      const fixture = phase === 'w2' ? await w2Fixture() : await acceptedW3Fixture(false, true);
      const pages = new Map<string, string>();
      const calls = { write: 0, read: 0 };
      const writer: PublicationWriter = {
        baseUrl: 'https://kb.example.test',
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
      const firstKanban = new KanbanService(new FileEventStore(fixture.dir));
      const firstPublication = new ContractPublicationService({
        kanban: firstKanban,
        artifacts: fixture.artifacts,
        mode: 'remote',
        ...('git' in fixture ? { readGitEvidence: async () => fixture.git, verifyRunInputs: async () => true } : {}),
      });
      const published = await firstPublication.publishForTask(fixture.task.id, '# stored receipt\n', writer);
      const beforeRestart = firstKanban.snapshotSync();
      const receipt = beforeRestart.contracts!.publications.get(fixture.task.id)!;
      expect(receipt.result.complete).toBe(true);
      expect(beforeRestart.tasks.get(fixture.task.id)?.status).toBe('running');
      expect(beforeRestart.handoffs.has(fixture.task.id)).toBe(false);
      expect(beforeRestart.events.filter(event =>
        event.taskId === fixture.task.id && event.kind === 'task/completed')).toHaveLength(0);
      expect(calls).toEqual({ write: 1, read: 1 });

      const restartedKanban = new KanbanService(new FileEventStore(fixture.dir), () => 'https://kb.example.test');
      const restartedPublication = new ContractPublicationService({
        kanban: restartedKanban,
        artifacts: fixture.artifacts,
        mode: 'remote',
        ...('git' in fixture ? { readGitEvidence: async () => fixture.git, verifyRunInputs: async () => true } : {}),
      });
      const restartedState = restartedKanban.snapshotSync();
      expect(restartedState.contracts!.publications.get(fixture.task.id)).toEqual(receipt);
      expect(restartedState.tasks.get(fixture.task.id)?.status).toBe('running');
      expect(restartedState.events.filter(event =>
        event.taskId === fixture.task.id && event.kind === 'contract/publication-recorded')).toHaveLength(1);
      expect(restartedState.events.filter(event =>
        event.taskId === fixture.task.id && event.kind === 'task/completed')).toHaveLength(0);
      await restartedPublication.verifyForCompletion(fixture.task.id, writer.read);
      expect(calls).toEqual({ write: 1, read: 2 });

      const completed = await restartedKanban.completeTask(fixture.task.id, {
        summary: 'published from the stored receipt',
        metadata: {},
        completedAt: Date.now(),
      }, 'w', { boundTaskId: fixture.task.id });

      expect(completed.status).toBe('done');
      expect(calls).toEqual({ write: 1, read: 2 });
      const finalState = new KanbanService(new FileEventStore(fixture.dir), () => 'https://kb.example.test').snapshotSync();
      expect(finalState.tasks.get(fixture.task.id)?.status).toBe('done');
      expect(finalState.handoffs.get(fixture.task.id)?.metadata).toMatchObject({
        page_path: published.pagePath,
        kb_url: published.kbUrl,
        publication: {
          sourceRefs: receipt.sourceRefs,
          contentDigest: receipt.contentDigest,
          resultRef: receipt.result,
        },
      });
      expect(finalState.events.filter(event =>
        event.taskId === fixture.task.id && event.kind === 'task/completed')).toHaveLength(1);
      expect(finalState.events.filter(event =>
        event.taskId === fixture.task.id && event.kind === 'contract/publication-recorded')).toHaveLength(1);
      const replay = await new KanbanService(new FileEventStore(fixture.dir), () => 'https://kb.example.test')
        .completeTask(fixture.task.id, {
          summary: 'published from the stored receipt',
          metadata: {},
          completedAt: Date.now(),
        }, 'w', { boundTaskId: fixture.task.id });
      expect(replay.status).toBe('done');
      expect(new KanbanService(new FileEventStore(fixture.dir)).snapshotSync().events.filter(event =>
        event.taskId === fixture.task.id && event.kind === 'task/completed')).toHaveLength(1);
      expect(calls).toEqual({ write: 1, read: 2 });
    },
  );

  it('derives local page identity while keeping kb_url empty', async () => {
    const fixture = await w2Fixture();
    const sink = memoryWriter('');
    const result = await new ContractPublicationService({
      kanban: fixture.service,
      artifacts: fixture.artifacts,
      mode: 'local',
    }).publishForTask(fixture.task.id, '# local\n', sink.writer);

    expect(result.pagePath).toBe(
      `wiki/sources/${fixture.chainId}/${fixture.task.id}_${sha256Utf8(sink.pages.get(result.pagePath)!)}.md`,
    );
    expect(result.kbUrl).toBe('');
  });

  it('rejects a caller-supplied unknown task before touching the writer', async () => {
    const fixture = await w2Fixture();
    const sink = memoryWriter();
    await expect(new ContractPublicationService({
      kanban: fixture.service,
      artifacts: fixture.artifacts,
      mode: 'remote',
    }).publishForTask('t_forged', '# plan\n', sink.writer))
      .rejects.toThrow(/trusted bound task is unavailable/i);
    expect(sink.calls.write).toBe(0);
  });

  it('rejects a stale replacement of the immutable source and phase', async () => {
    const fixture = await w2Fixture();
    const state = fixture.service.snapshotSync();
    const chain = state.chains.get(fixture.chainId)!;
    const created = state.events.find(event =>
      event.chainId === fixture.chainId
      && event.taskId === fixture.task.id
      && event.kind === 'task/created');
    if (!created) throw new Error('test fixture W2 creation event missing');
    const base = {
      state,
      taskId: fixture.task.id,
      content: '# plan\n',
      mode: 'remote' as const,
      artifacts: fixture.artifacts,
    };
    await expect(resolveTrustedPublicationContext({ ...base, state: {
      ...state,
      chains: new Map([[fixture.chainId, { ...chain, executionContractVersion: null }]]),
    } })).rejects.toThrow(/execution-contract-v2/i);
    await expect(resolveTrustedPublicationContext({
      ...base,
      state: { ...state, tasks: new Map(state.tasks).set(fixture.task.id, {
        ...state.tasks.get(fixture.task.id)!,
        parents: [],
      }) },
    })).rejects.toThrow(/identify exactly one W2 plan or W3 delivery phase/i);
  });

  it('does not publish W3 without a readable accepted ReviewResult and Git proof', async () => {
    const fixture = await acceptedW3Fixture();
    const sink = memoryWriter();
    const service = new ContractPublicationService({
      kanban: fixture.service,
      artifacts: null,
      mode: 'remote',
      readGitEvidence: async () => fixture.git, verifyRunInputs: async () => true,
    });
    await expect(service.publishForTask(fixture.task.id, '# final\n', sink.writer))
      .rejects.toThrow(/safe ReviewResult artifact reader is unavailable/i);
    expect(sink.calls.write).toBe(0);
  });

  it('publishes W3 from the current accepted delivery while retaining stale run history', async () => {
    const fixture = await acceptedW3Fixture(true);
    const state = fixture.service.snapshotSync();
    const contracts = state.contracts!;
    const active = contracts.active.get(fixture.chainId)!;
    const acceptedReview = [...contracts.reviews.values()].find(record =>
      record.reasonKind === 'accepted'
      && record.target.kind === 'delivery'
      && record.target.taskId === fixture.d.id)!;
    if (acceptedReview.target.kind !== 'delivery') throw new Error('delivery review required');
    const acceptedDigest = acceptedReview.target.codeDigest;
    const currentRun = [...contracts.runs.values()].find(run =>
      run.taskId === fixture.d.id
      && run.id === 'run-publication-current' && run.after.headSha === acceptedDigest)!;
    expect(currentRun).toBeDefined();
    expect(contracts.runs.get('run-publication-history-stale')?.after.inputDigest)
      .toBe('e'.repeat(64));
    expect(contracts.assessments.get('assessment-run-publication-history-stale')?.category)
      .toBe('stale');

    const selected = selectCurrentReviewEvidence(
      state,
      fixture.chainId,
      fixture.d.id,
      active.policyRef,
      active.planRef!,
    );
    expect(selected?.runs).toContainEqual(currentRun);
    expect(currentReviewDeliveryCommit(state, fixture.chainId, fixture.d.id, active.policyRef, active.planRef!)).toBe(acceptedDigest);

    const sink = memoryWriter();
    const result = await new ContractPublicationService({
      kanban: fixture.service,
      artifacts: fixture.artifacts,
      mode: 'remote',
      readGitEvidence: async () => fixture.git, verifyRunInputs: async () => true,
    }).publishForTask(fixture.task.id, '# final current\n', sink.writer);
    expect(result.publication.phase).toBe('w3');
    expect(result.publication.sourceRefs.map(ref => ref.id)).toContain(
      `review:${acceptedReview.reviewTaskId}`,
    );
    expect(sink.calls).toEqual({ write: 1, read: 1 });
  });

  it('fails closed when W3 run input verification is unavailable or rejects', async () => {
    const fixture = await acceptedW3Fixture(false, true);
    const sink = memoryWriter();
    const deps = { kanban: fixture.service, artifacts: fixture.artifacts, mode: 'remote' as const,
      readGitEvidence: async () => fixture.git };
    await expect(new ContractPublicationService(deps).publishForTask(fixture.task.id, '# final', sink.writer))
      .rejects.toThrow(/run input verification/i);
    await expect(new ContractPublicationService({ ...deps, verifyRunInputs: async () => false })
      .publishForTask(fixture.task.id, '# final', sink.writer)).rejects.toThrow(/run input verification/i);
    await expect(new ContractPublicationService({ ...deps, verifyRunInputs: async () => { throw new Error('unavailable'); } })
      .publishForTask(fixture.task.id, '# final', sink.writer)).rejects.toThrow(/run input verification/i);
    expect(sink.calls.write).toBe(0);
  });

  it('checks every selected run and rejects a later stale input before publication and during audit', async () => {
    const fixture = await acceptedW3Fixture(false, true);
    const snapshot = fixture.service.snapshotSync();
    const active = snapshot.contracts!.active.get(fixture.chainId)!;
    const first = selectCurrentReviewEvidence(snapshot, fixture.chainId, fixture.d.id, active.policyRef, active.planRef!)!.runs[0]!;
    const assessment = [...snapshot.contracts!.assessments.values()].find(value => value.runId === first.id && value.category === 'satisfied')!;
    const second = { ...first, id: `${first.id}-second` };
    const contracts = { ...snapshot.contracts!, runs: new Map(snapshot.contracts!.runs).set(second.id, second),
      assessments: new Map(snapshot.contracts!.assessments).set(`${assessment.id}-second`, { ...assessment, id: `${assessment.id}-second`, runId: second.id }) };
    const state = { ...snapshot, contracts };
    const checked: string[] = [];
    const verifyRunInputs = async (run: typeof first) => { checked.push(run.id); return run.id !== second.id; };
    await expect(resolveTrustedPublicationContext({ state, taskId: fixture.task.id, content: '# final', mode: 'remote',
      artifacts: fixture.artifacts, readGitEvidence: async () => fixture.git, verifyRunInputs })).rejects.toThrow(/run input verification failed/i);
    expect(checked).toEqual([second.id]);
  });

  it('wires the provider completion snapshot verifier into W3 publication and completed audit', async () => {
    const fixture = await acceptedW3Fixture(false, true);
    const ctx = new Context();
    const config = { ...Config({} as KanbanConfig), storageDir: fixture.dir };
    const provider = new KanbanProvider(ctx, config, new ConfigProvider(ctx, config, fixture.dir), fixture.artifacts);
    const verify = vi.fn(async () => false);
    const dispose = vi.fn(async () => {});
    const execution = vi.spyOn(provider, 'contractExecutionForTool').mockResolvedValue({ verifyCompletionSnapshot: verify, dispose } as never);
    const sink = memoryWriter();
    await expect(provider.contractPublicationService().publishForTask(fixture.task.id, '# final', sink.writer))
      .rejects.toThrow(/run input verification failed/i);
    expect(verify).toHaveBeenCalled();
    expect(dispose).toHaveBeenCalled();
    expect(sink.calls.write).toBe(0);
    execution.mockRestore();
    await expect(provider.contractPublicationService().publishForTask(fixture.task.id, '# final', sink.writer))
      .rejects.toThrow(/run input verification failed/i);
    expect(sink.calls.write).toBe(0);
    vi.spyOn(provider, 'contractExecutionForTool').mockResolvedValue({ verifyCompletionSnapshot: verify, dispose } as never);
    await new ContractPublicationService({ kanban: fixture.service, artifacts: fixture.artifacts, mode: 'remote',
      readGitEvidence: async () => fixture.git, verifyRunInputs: async () => true })
      .publishForTask(fixture.task.id, '# final', sink.writer);
    const snapshot = fixture.service.snapshotSync();
    const done = { ...snapshot, tasks: new Map(snapshot.tasks).set(fixture.task.id, { ...fixture.task, status: 'done' as const }) };
    verify.mockClear();
    expect(await provider.verifyCompletedW3Publication(done, fixture.task.id, sink.writer.read)).toBe(false);
    expect(verify).toHaveBeenCalled();
  });

  it('publishes a canonical D-parented W3 using its persisted accepted DT review', async () => {
    const fixture = await acceptedW3Fixture(false, true);
    expect(fixture.task.parents).toEqual([fixture.d.id]);
    const sink = memoryWriter();
    const result = await new ContractPublicationService({
      kanban: fixture.service,
      artifacts: fixture.artifacts,
      mode: 'remote',
      readGitEvidence: async () => fixture.git, verifyRunInputs: async () => true,
    }).publishForTask(fixture.task.id, '# canonical final\n', sink.writer);
    expect(result.publication.phase).toBe('w3');
    expect(result.publication.sourceRefs.map(ref => ref.id)).toContain(`review:${fixture.dt.id}`);
    expect(sink.calls).toEqual({ write: 1, read: 1 });
  });

  it('independently checks the completed W3 source and rejects a missing review artifact', async () => {
    const fixture = await acceptedW3Fixture(false, true);
    const sink = memoryWriter();
    await new ContractPublicationService({
      kanban: fixture.service, artifacts: fixture.artifacts, mode: 'remote',
      readGitEvidence: async () => fixture.git, verifyRunInputs: async () => true,
    }).publishForTask(fixture.task.id, '# canonical final\n', sink.writer);
    const snapshot = fixture.service.snapshotSync();
    const state = {
      ...snapshot,
      tasks: new Map(snapshot.tasks).set(fixture.task.id, { ...fixture.task, status: 'done' as const }),
    };
    const input = { state, taskId: fixture.task.id, artifacts: fixture.artifacts, readPage: sink.writer.read, readGitEvidence: async () => fixture.git, verifyRunInputs: async () => true };
    expect(await verifyCompletedW3Publication(input)).toBe(true);
    expect(await verifyCompletedW3Publication({ ...input, verifyRunInputs: undefined })).toBe(false);
    expect(await verifyCompletedW3Publication({ ...input, readPage: async path => ({ path, rawMd: 'changed' }) })).toBe(false);
    expect(await verifyCompletedW3Publication({ ...input, readPage: async () => { throw new Error('unavailable'); } })).toBe(false);
    const auditor = new ChainAuditor({
      kanban: { snapshot: async () => state } as unknown as KanbanService,
      workspacesRoot: '/nonexistent-dsh-audit-test',
      verifyPublication: async () => verifyCompletedW3Publication(input),
    });
    expect((await auditor.check(fixture.task.chainId)).filter(item => item.source === 'contract-publication')).toHaveLength(0);
    const review = state.contracts!.reviews.get(fixture.dt.id)!;
    fixture.artifacts.json.delete(review.result.path);
    expect(await verifyCompletedW3Publication(input)).toBe(false);
    expect((await auditor.check(fixture.task.chainId)).filter(item => item.source === 'contract-publication')).toHaveLength(1);
    const failingAuditor = new ChainAuditor({
      kanban: { snapshot: async () => state } as unknown as KanbanService,
      workspacesRoot: '/nonexistent-dsh-audit-test',
      verifyPublication: async () => { throw new Error('unavailable'); },
    });
    expect((await failingAuditor.check(fixture.task.chainId)).filter(item => item.source === 'contract-publication')).toHaveLength(1);
  });

  it('rejects W3 when the final D commit is not verified in the worktree', async () => {
    const fixture = await acceptedW3Fixture();
    const sink = memoryWriter();
    const reviews = [...fixture.service.snapshotSync().contracts!.reviews.values()];
    expect(reviews).toHaveLength(1);
    expect(reviews[0]!.result).toMatchObject({ mediaType: 'application/json', complete: true });
    expect(await fixture.artifacts.readJson(reviews[0]!.result)).toEqual(
      fixture.accepted().metadata.review_evidence,
    );
    const service = new ContractPublicationService({
      kanban: fixture.service,
      artifacts: fixture.artifacts,
      mode: 'remote',
      readGitEvidence: async () => ({ ...fixture.git, commitInHead: false }), verifyRunInputs: async () => true,
    });
    await expect(service.publishForTask(fixture.task.id, '# final\n', sink.writer))
      .rejects.toThrow(/git|commit|worktree/i);
    expect(sink.calls.write).toBe(0);
  });

  it('records uncertain without a second write when readback fails', async () => {
    const fixture = await w2Fixture();
    const pages = new Map<string, string>();
    let writes = 0;
    const writer: PublicationWriter = {
      baseUrl: 'https://kb.example.test',
      async write(pagePath, content) {
        writes++;
        pages.set(pagePath, content);
        return { path: pagePath };
      },
      async read() {
        throw new Error('readback unavailable');
      },
    };
    const taskId = fixture.task.id;
    await expect(new ContractPublicationService({
      kanban: fixture.service,
      artifacts: fixture.artifacts,
      mode: 'remote',
    }).publishForTask(taskId, '# plan\n', writer)).rejects.toThrow(/readback/i);
    await expect(new ContractPublicationService({
      kanban: fixture.service,
      artifacts: fixture.artifacts,
      mode: 'remote',
    }).publishForTask(taskId, '# plan\n', writer)).rejects.toThrow(/uncertain/i);

    const contracts = fixture.service.snapshotSync().contracts!;
    const written = [...pages.values()][0]!;
    expect(written).toContain('已采纳结构化计划');
    const requestId = `publication:${taskId}:w2:${sha256Utf8(written)}`;
    expect(writes).toBe(1);
    expect(contracts.pendingPublications.get(requestId)?.step).toBe('uncertain');
    expect(contracts.publications.has(taskId)).toBe(false);
  });

  /** Recovery for the production incident where the page was durably written
   *  but the readback transport failed: once the same page is readable and its
   *  content is unchanged, the service must be able to finish the receipt from
   *  the persisted written checkpoint without writing the page again. */
  it('recovers a durable written receipt after an uncertain readback without a second write', async () => {
    const fixture = await w2Fixture();
    const pages = new Map<string, string>();
    let writes = 0;
    let readable = false;
    const writer: PublicationWriter = {
      baseUrl: 'https://kb.example.test',
      async write(pagePath, content) {
        writes++;
        pages.set(pagePath, content);
        return { path: pagePath };
      },
      async read(pagePath) {
        if (!readable) throw new Error('readback unavailable');
        return { path: pagePath, rawMd: pages.get(pagePath)! };
      },
    };
    const service = new ContractPublicationService({
      kanban: fixture.service, artifacts: fixture.artifacts, mode: 'remote',
    });
    const taskId = fixture.task.id;
    await expect(service.publishForTask(taskId, '# plan\n', writer)).rejects.toThrow(/readback/i);
    const contracts = fixture.service.snapshotSync().contracts!;
    const pending = [...contracts.pendingPublications.values()].find(item => item.taskId === taskId)!;
    expect(pending.step).toBe('uncertain');
    expect(writes).toBe(1);

    readable = true;
    const result = await service.publishForTask(taskId, '# plan\n', writer);

    expect(writes).toBe(1);
    expect(result.pagePath).toBe(pending.pagePath);
    expect(result.publication.result).toEqual({
      path: pending.pagePath,
      sha256: pending.contentDigest,
      mediaType: 'text/markdown',
      complete: true,
    });
    const state = fixture.service.snapshotSync();
    expect(state.contracts!.publications.get(taskId)).toEqual(result.publication);
    expect(state.contracts!.pendingPublications.get(pending.requestId)?.step).toBe('verified');
  });

  /** Production recovery case: after a page with the system W2 snapshot was
   *  written, the next retry starts from the original W2 notes again. The
   *  service must rebuild the same canonical content before comparing it to
   *  the durable page, instead of treating the appended system snapshot as a
   *  mismatch. */
  it.each(['w2', 'w3'] as const)('recovers an uncertain %s page when retry notes change', async phase => {
    const fixture = phase === 'w2' ? await w2Fixture() : await acceptedW3Fixture();
    const pages = new Map<string, string>();
    let writes = 0;
    let readable = false;
    const writer: PublicationWriter = {
      baseUrl: 'https://kb.example.test',
      async write(pagePath, content) {
        writes++;
        pages.set(pagePath, content);
        return { path: pagePath };
      },
      async read(pagePath) {
        if (!readable) throw new Error('readback unavailable');
        return { path: pagePath, rawMd: pages.get(pagePath)! };
      },
    };
    const service = new ContractPublicationService({
      kanban: fixture.service, artifacts: fixture.artifacts, mode: 'remote',
      ...('git' in fixture ? { readGitEvidence: async () => fixture.git, verifyRunInputs: async () => true } : {}),
    });
    const taskId = fixture.task.id;
    await expect(service.publishForTask(taskId, '# plan\n', writer)).rejects.toThrow(/readback/i);
    const pending = [...fixture.service.snapshotSync().contracts!.pendingPublications.values()]
      .find(record => record.taskId === taskId)!;
    readable = true;

    // The retry carries only the original notes. The earlier written checkpoint
    // carries the canonical W2 snapshot content, so recovery must use it.
    const result = await service.publishForTask(taskId, '# different retry notes\n', writer);

    expect(writes).toBe(1);
    expect(result.publication.pagePath).toBeDefined();
    expect(result.publication.sourceRefs).toEqual(pending.sourceRefs);
    expect(result.pagePath).toBe(pending.pagePath);
  });

  /** Remote KB readers append one trailing newline to the stored page. The
   *  recovery comparison must tolerate that storage detail without rewriting
   *  the page or weakening the digest gate. */
  it('closes the W2 receipt when readback has one extra trailing newline', async () => {
    const fixture = await w2Fixture();
    const pages = new Map<string, string>();
    let writes = 0;
    const writer: PublicationWriter = {
      baseUrl: 'https://kb.example.test',
      async write(pagePath, content) {
        writes++;
        pages.set(pagePath, content);
        return { path: pagePath };
      },
      async read(pagePath) {
        return { path: pagePath, rawMd: (pages.get(pagePath) ?? '') + '\n' };
      },
    };
    const service = new ContractPublicationService({
      kanban: fixture.service, artifacts: fixture.artifacts, mode: 'remote',
    });
    const taskId = fixture.task.id;
    await service.publishForTask(taskId, '# plan\n', writer);

    const state = fixture.service.snapshotSync();
    const publication = state.contracts!.publications.get(taskId)!;
    expect(publication.result.complete).toBe(true);
    expect(publication.result.path).toBe(publication.pagePath);
    expect(writes).toBe(1);
    const pending = [...state.contracts!.pendingPublications.values()]
      .find(entry => entry.taskId === taskId && entry.phase === 'w2');
    expect(pending?.step).toBe('verified');
  });

  /** Production incident: retry carried a different full handoff rendering
   *  (21KB), while the durable written checkpoint / live page were the
   *  authoritative 31KB canonical W2 page. Recovery must use the written
   *  checkpoint, not require the retry to reproduce its exact content. */
  it('recovers from a durable written checkpoint when the retry content differs', async () => {
    const fixture = await w2Fixture();
    const pages = new Map<string, string>();
    let writes = 0;
    let readable = false;
    const writer: PublicationWriter = {
      baseUrl: 'https://kb.example.test',
      async write(pagePath, content) {
        writes++;
        pages.set(pagePath, content);
        return { path: pagePath };
      },
      async read(pagePath) {
        if (!readable) throw new Error('readback unavailable');
        const content = pages.get(pagePath)!;
        return { path: pagePath, rawMd: content };
      },
    };
    const service = new ContractPublicationService({
      kanban: fixture.service, artifacts: fixture.artifacts, mode: 'remote',
    });
    const taskId = fixture.task.id;
    await expect(service.publishForTask(taskId, '# canonical notes\n', writer)).rejects.toThrow(/readback/i);
    readable = true;

    const result = await service.publishForTask(taskId, '# a completely different retry rendering\n', writer);
    const state = fixture.service.snapshotSync();
    const publication = state.contracts!.publications.get(taskId)!;
    expect(writes).toBe(1);
    expect(result.publication).toEqual(publication);
    expect(publication.result.complete).toBe(true);
    expect(publication.result.path).toBe(publication.pagePath);
    expect([...state.contracts!.pendingPublications.values()]
      .find(entry => entry.taskId === taskId && entry.phase === 'w2')?.step).toBe('verified');
  });

  it('rejects Git delivery without trusted chain repository policy before probing', async () => {
    const root = mkdtempSync(join(tmpdir(), 't13-git-proof-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const repo = join(root, 'repo');
    const bare = join(root, 'origin.git');
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    execFileSync('git', ['init', '-q', '--bare', bare]);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 't13@example.test']);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'T13']);
    writeFileSync(join(repo, 'result.md'), '# final\n');
    execFileSync('git', ['-C', repo, 'add', 'result.md']);
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'delivery']);
    const commit = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', bare]);
    execFileSync('git', ['-C', repo, 'push', '-q', '-u', 'origin', 'main']);
    const finalD = {
      id: 't_d_git',
      chainId: 'ch_git',
      title: 'D',
      body: '',
      assignee: 'd' as const,
      status: 'done' as const,
      mode: 'execute' as const,
      priority: 1,
      parents: [],
      children: [],
      createdBy: 'v' as const,
      attempts: 0,
      heartbeats: [],
      sessionId: 'kbn-t_d_git',
      reworkOfTaskId: null,
      resumeSessionId: null,
      reviewAttempt: 0,
      reviewStatus: 'not-required' as const,
    };
    await expect(readAuthoritativeGitDelivery({
      state: {
        chains: new Map(),
        tasks: new Map([[finalD.id, finalD]]),
        specCards: new Map(),
        handoffs: new Map(),
        auditWarnings: new Map(),
        runtime: emptyRuntimeIndex(),
        events: [],
      },
      chainId: finalD.chainId,
      finalD,
      requiredPush: false,
      metadata: {
        commit_hash: commit,
        branch: 'main',
        worktree_dir: repo,
        push: { status: 'not-required', evidenceRefs: [] },
      },
    })).rejects.toThrow(/trusted target repository is unavailable/i);
  });
});

describe('V2 W3 page integrity (发布回执必须覆盖最终落盘正文)', () => {
  const checklistRef = 'wiki/queries/checklists/req.md';

  async function w3WithChecklist() {
    const fixture = await acceptedW3Fixture();
    const card = await fixture.service.createSpecCard(fixture.chainId, {
      problem: 'archive the accepted delivery', solution: 'publish it once',
      user_stories: [], impl_decisions: [], testing: 'read the page back', out_of_scope: 'none',
    }, 'human');
    await fixture.service.addSpecCardAttachment(
      card.id, { name: '需求澄清清单(完整资料)', kind: 'kb', ref: checklistRef }, 'v');
    await fixture.service.approveSpecCard(card.id, 'human');
    return fixture;
  }

  function linkedBlock(): string {
    return '## 关联文档\n> 需求清单\n- 需求清单：[#/page/' + checklistRef + '](#/page/' + checklistRef + ')\n';
  }

  it('发布时把清单链接写进正文，回执摘要覆盖落盘正文', async () => {
    const fixture = await w3WithChecklist();
    const tools = await localPublicationTools(fixture);
    const receipt = await tools.publish('# 归档正文\n');
    const stored = readFileSync(join(tools.wiki.root, receipt.page_path), 'utf8');
    expect(stored).toContain('[#/page/' + checklistRef + '](#/page/' + checklistRef + ')');
    expect(receipt.publication.contentDigest).toBe(sha256Utf8(stored));
  });

  it('互链钩子不改写已盖章的发布页，收尾复核仍然通过', async () => {
    const fixture = await w3WithChecklist();
    const tools = await localPublicationTools(fixture);
    const receipt = await tools.publish('# 归档正文\n');
    await tools.complete({ page_path: receipt.page_path, kb_url: receipt.kb_url, publication: receipt.publication });
    const pagePath = join(tools.wiki.root, receipt.page_path);
    const before = readFileSync(pagePath, 'utf8');

    await syncKbLinks(tools.wiki as never, fixture.service.snapshotSync(), fixture.task.id);

    expect(readFileSync(pagePath, 'utf8')).toBe(before);
    expect(await verifyCompletedW3Publication({
      state: fixture.service.snapshotSync(),
      taskId: fixture.task.id,
      artifacts: tools.artifacts,
      readPage: (path) => tools.wiki.read(path),
      readGitEvidence: async () => fixture.git,
      verifyRunInputs: async () => true,
    })).toBe(true);
  });

  it('把被互链改写的发布页还原成回执正文（只认摘要证明）', async () => {
    const fixture = await w3WithChecklist();
    const tools = await localPublicationTools(fixture);
    const receipt = await tools.publish('# 归档正文\n');
    const pagePath = join(tools.wiki.root, receipt.page_path);
    writeFileSync(pagePath, readFileSync(pagePath, 'utf8').replace(/\n*$/, '\n\n') + linkedBlock(), 'utf8');

    const outcome = await reconcilePublishedPage({
      state: fixture.service.snapshotSync(),
      taskId: fixture.task.id,
      readPage: (path) => tools.wiki.read(path),
      writePage: async (path, content) => { await tools.wiki.write(path, content); },
    });

    expect(outcome).toBe('restored');
    expect(sha256Utf8(readFileSync(pagePath, 'utf8'))).toBe(receipt.publication.contentDigest);
  });

  it('正文被改写且无法用摘要证明时不还原页面', async () => {
    const fixture = await w3WithChecklist();
    const tools = await localPublicationTools(fixture);
    const receipt = await tools.publish('# 归档正文\n');
    const pagePath = join(tools.wiki.root, receipt.page_path);
    writeFileSync(pagePath, readFileSync(pagePath, 'utf8').replace('# 归档正文', '# 被改写的正文'), 'utf8');

    const outcome = await reconcilePublishedPage({
      state: fixture.service.snapshotSync(),
      taskId: fixture.task.id,
      readPage: (path) => tools.wiki.read(path),
      writePage: async (path, content) => { await tools.wiki.write(path, content); },
    });

    expect(outcome).toBe('unrepairable');
    expect(readFileSync(pagePath, 'utf8')).toContain('# 被改写的正文');
  });
});
