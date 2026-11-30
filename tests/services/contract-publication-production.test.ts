import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { reviewCompletionFixture, v2PDelivery } from '../helpers/contract-review-completion-fixture.js';
import {
  ContractPublicationService,
  readAuthoritativeGitDelivery,
  resolveTrustedPublicationContext,
  type PublicationWriter,
  type TrustedGitEvidence,
} from '../../src/services/contract-publication.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { emptyRuntimeIndex } from '../../src/domain/runtime-execution.js';
import { sha256Utf8 } from '../../src/domain/tdd-plan-fingerprint.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { resolveReviewDeliveryContext, resolveRoleContractView } from '../../src/dispatcher/contract-view.js';
import { installRoleTools } from '../../src/roles/toolsets.js';
import { markRoleComposition } from '../../src/dispatcher/session-identity.js';
import { buildPhaseInstruction } from '../../src/dispatcher/phase-model.js';
import { buildContext } from '../../src/dispatcher/task-context.js';
import { currentReviewEvidenceDigests, selectCurrentReviewEvidence } from '../../src/domain/current-review-evidence.js';
import { FileContractArtifactStore } from '../../src/services/contract-artifacts.js';
import { LocalWikiClient } from '../../src/wiki/local-kb-client.js';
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
  await fixture.service.completeTask(
    fixture.dt.id,
    fixture.accepted(),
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
    ...('git' in fixture ? { readGitEvidence: async () => fixture.git } : {}),
  });
  const tools = new Map<string, { execute(args: unknown, exec?: unknown): Promise<unknown> }>();
  const ctx = {
    tools: { register: (tool: { name: string; execute(args: unknown, exec?: unknown): Promise<unknown> }) => {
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
    root, wiki, publication, agent,
    publish: async (content: string) => await tools.get('local_w_write')!.execute({
      pagePath: 'model-supplied.md', content,
    }, { agent }) as PublishedToolReceipt,
    complete: (metadata: unknown) => tools.get('kanban_complete')!.execute({
      taskId: fixture.task.id, summary: 'published from the trusted tool receipt', metadata,
    }, { agent }),
  };
}

async function remotePublicationTools(
  fixture: Awaited<ReturnType<typeof w2Fixture>> | Awaited<ReturnType<typeof acceptedW3Fixture>>,
  writer: PublicationWriter,
) {
  const publication = new ContractPublicationService({
    kanban: fixture.service,
    artifacts: fixture.artifacts,
    mode: 'remote',
    ...('git' in fixture ? { readGitEvidence: async () => fixture.git } : {}),
  });
  const tools = new Map<string, { execute(args: unknown, exec?: unknown): Promise<unknown> }>();
  const registry = {
    register: (tool: { name: string; execute(args: unknown, exec?: unknown): Promise<unknown> }) => {
      tools.set(tool.name, tool);
      return () => tools.delete(tool.name);
    },
  };
  const ctx = { tools: registry, get: (name: string) => name === 'kanban'
    ? { contractPublicationService: () => publication } : undefined };
  await installRoleTools(ctx as never, 'w', {
    kanban: fixture.service, wiki: writer as never, taskId: fixture.task.id, kbMode: 'remote',
  });
  const agent = { id: `kbn-${fixture.task.id}`, session: { header: {
    id: `kbn-${fixture.task.id}`, cwd: fixture.dir, agentPreset: 'kanban-w',
  } } };
  markRoleComposition(agent, { role: 'w', taskId: fixture.task.id });
  const invocations: Array<{ callId: string; tool: string; args: unknown; result?: unknown; error?: string }> = [];
  const invoke = async (toolName: string, callId: string, args: unknown): Promise<unknown> => {
    const tool = tools.get(toolName);
    if (!tool) throw new Error(`registered W tool is unavailable: ${toolName}`);
    try {
      const result = await tool.execute(args, { agent, callId });
      invocations.push({ callId, tool: toolName, args, result });
      return result;
    } catch (error) {
      invocations.push({ callId, tool: toolName, args, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  };
  return { publication, tools, agent, invocations, invoke };
}

describe('trusted v2 publication coordinator', () => {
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

  it('refuses changed W2 notes while a previous page remains uncertain', async () => {
    const fixture = await w2Fixture();
    let writes = 0;
    const writer: PublicationWriter = {
      baseUrl: 'https://kb.example.test',
      async write() { writes++; throw new Error('unknown write result'); },
      async read() { throw new Error('unavailable'); },
    };
    const publication = new ContractPublicationService({ kanban: fixture.service, artifacts: fixture.artifacts, mode: 'remote' });
    await expect(publication.publishForTask(fixture.task.id, '# first\n', writer)).rejects.toThrow();
    await expect(publication.publishForTask(fixture.task.id, '# different\n', writer)).rejects.toThrow(/different W2 publication.*pending/i);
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

  it('completes W2 from the durable publication record when the caller does not echo the receipt', async () => {
    const fixture = await w2Fixture();
    const tools = await localPublicationTools(fixture);
    const receipt = await tools.publish('# published without a complete echo\n');
    // The publication record is the trusted fact the system already owns: the
    // model does not have to echo it back for the card to be completable.
    await tools.complete({ page_path: receipt.page_path, kb_url: receipt.kb_url });
    const state = fixture.service.snapshotSync();
    const recorded = state.contracts!.publications.get(fixture.task.id)!;
    expect(state.tasks.get(fixture.task.id)?.status).toBe('done');
    expect(state.events.filter(event => event.taskId === fixture.task.id && event.kind === 'task/blocked')).toEqual([]);
    expect(state.handoffs.get(fixture.task.id)?.metadata['publication']).toEqual({
      sourceRefs: recorded.sourceRefs, contentDigest: recorded.contentDigest, resultRef: recorded.result,
    });
    expect(new KanbanService(new FileEventStore(fixture.dir)).snapshotSync()
      .handoffs.get(fixture.task.id)?.metadata['publication']).toEqual(receipt.publication);
  });

  it('keeps W2 fail-closed when no durable publication record exists', async () => {
    const fixture = await w2Fixture();
    const tools = await localPublicationTools(fixture);
    await expect(tools.complete({})).rejects.toThrow(/delivery required|publication.*required/);
    const state = fixture.service.snapshotSync();
    // S2: a missing publication receipt is correctable input evidence.
    expect(state.tasks.get(fixture.task.id)?.status).toBe('running');
    expect(state.events.filter(event => event.taskId === fixture.task.id && event.kind === 'task/blocked')).toEqual([]);
    const rejection = state.events.findLast(event => event.taskId === fixture.task.id && event.kind === 'task/completion-rejected');
    expect(rejection?.payload['failureFact']).toMatchObject({ disposition: 'correctable', category: 'correctable-input' });
    expect(state.events.filter(event => event.taskId === fixture.task.id && event.kind === 'task/completed')).toEqual([]);
  });

  it('rejects an explicitly conflicting receipt even though the record could fill the gap', async () => {
    const fixture = await w2Fixture();
    const tools = await localPublicationTools(fixture);
    const receipt = await tools.publish('# published against a conflicting echo\n');
    await expect(tools.complete({
      page_path: 'wiki/sources/some-other-page.md',
      kb_url: receipt.kb_url,
      publication: receipt.publication,
    })).rejects.toThrow(/publication receipt/i);
    const state = fixture.service.snapshotSync();
    expect(state.tasks.get(fixture.task.id)?.status).not.toBe('done');
    expect(state.events.filter(event => event.taskId === fixture.task.id && event.kind === 'task/completed')).toEqual([]);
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
      ...('git' in fixture ? { readGitEvidence: async () => fixture.git } : {}),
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
    expect(buildPhaseInstruction(phase, { chainId: fixture.chainId, executionContractVersion: 2 }, 'remote'))
      .toBe(`## ${phase.toUpperCase()} 阶段任务\n${intent}`);
    const prompt = buildContext({ mode: 'remote', getEffective: () => ({}) } as never,
      fixture.task, fixture.service.snapshotSync(), false);
    const activePlanRef = fixture.service.snapshotSync().contracts!.active.get(fixture.chainId)!.planRef!;
    expect(prompt).toContain(`activePlan=${activePlanRef.id}@${activePlanRef.revision}:${activePlanRef.digest}`);
    // W2 requires exactly the published fields; W3 additionally declares the
    // review report, so required and declared differ and must stay visible.
    expect(prompt).toContain(phase === 'w2'
      ? 'required=declared=[page_path, kb_url, publication]'
      : 'required=[page_path, kb_url, publication]; declared=[page_path, kb_url, publication, report]');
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
    await tools.get('kanban_complete')!.execute({ taskId: fixture.task.id, summary: 'published', metadata }, { agent });
    expect(fixture.service.snapshotSync().tasks.get(fixture.task.id)?.status).toBe('done');
    expect(sink.calls).toEqual({ write: 1, read: 1 });
  });

  it.each(['w2', 'w3'] as const)(
    'recovers a durable %s page after the registered writer response is lost',
    async phase => {
      const fixture = phase === 'w2' ? await w2Fixture() : await acceptedW3Fixture(false, true);
      const sink = memoryWriter();
      let loseFirstWriteResponse = true;
      const writer: PublicationWriter = {
        baseUrl: sink.writer.baseUrl,
        async write(pagePath, content) {
          const result = await sink.writer.write(pagePath, content);
          if (loseFirstWriteResponse) {
            loseFirstWriteResponse = false;
            throw new Error('simulated write response loss after durable page write');
          }
          return result;
        },
        read: sink.writer.read.bind(sink.writer),
      };
      const registered = await remotePublicationTools(fixture, writer);
      const content = `# ${phase} durable page with lost response\n`;
      const firstCallId = `${phase}-publication-response-lost-1`;
      await expect(registered.invoke('contract_publish', firstCallId, { content }))
        .rejects.toThrow(/simulated write response loss/);

      const uncertainState = fixture.service.snapshotSync();
      const pending = [...uncertainState.contracts!.pendingPublications.values()]
        .find(value => value.taskId === fixture.task.id);
      expect(pending).toMatchObject({ phase, step: 'uncertain' });
      if (!pending) throw new Error(`the first ${phase} call did not persist its uncertain checkpoint`);
      expect(sink.calls.write).toBe(1);
      expect(sink.pages.get(pending.pagePath)).toBeDefined();
      expect(sink.pages.get(pending.pagePath)).toContain(content);
      expect(uncertainState.contracts!.publications.has(fixture.task.id)).toBe(false);
      expect(registered.invocations.at(-1)).toMatchObject({
        callId: firstCallId,
        tool: 'contract_publish',
        args: { content },
        error: expect.stringContaining('simulated write response loss'),
      });

      const retryCallId = `${phase}-publication-response-lost-2`;
      const receipt = await registered.invoke('contract_publish', retryCallId, { content }) as PublishedToolReceipt & {
        path: string;
      };
      const recoveredState = fixture.service.snapshotSync();
      const recovered = recoveredState.contracts!.publications.get(fixture.task.id)!;
      expect(recovered).toMatchObject({
        taskId: fixture.task.id,
        phase,
        pagePath: pending.pagePath,
        contentDigest: pending.contentDigest,
        result: { path: pending.pagePath, sha256: pending.contentDigest, complete: true },
      });
      expect(recoveredState.contracts!.pendingPublications.get(pending.requestId))
        .toMatchObject({ step: 'verified', result: recovered.result });
      expect(recoveredState.events.filter(event => event.taskId === fixture.task.id
        && event.kind === 'contract/publication-recorded')).toHaveLength(1);
      expect(receipt.page_path).toBe(recovered.pagePath);
      expect(receipt.publication).toEqual({
        sourceRefs: recovered.sourceRefs,
        contentDigest: recovered.contentDigest,
        resultRef: recovered.result,
      });
      expect(new KanbanService(new FileEventStore(fixture.dir)).snapshotSync()
        .contracts!.publications.get(fixture.task.id)).toEqual(recovered);
      expect(registered.invocations.at(-1)).toMatchObject({
        callId: retryCallId,
        tool: 'contract_publish',
        args: { content },
        result: expect.objectContaining({ page_path: recovered.pagePath, publication: receipt.publication }),
      });

      await registered.invoke('contract_publish', `${phase}-publication-duplicate`, { content });
      expect(sink.calls.write).toBe(1);
      expect(fixture.service.snapshotSync().contracts!.publications.get(fixture.task.id)).toEqual(recovered);

      if (phase === 'w3') {
        const completionArgs = {
          taskId: fixture.task.id,
          summary: 'complete using the recovered publication receipt',
          metadata: {
            page_path: receipt.page_path,
            kb_url: receipt.kb_url,
            publication: receipt.publication,
          },
        };
        const missingReceiptArgs = {
          taskId: fixture.task.id,
          summary: completionArgs.summary,
          metadata: { page_path: receipt.page_path, kb_url: receipt.kb_url },
        };
        const conflictArgs = {
          ...completionArgs,
          metadata: { ...completionArgs.metadata, page_path: 'projects/conflicting-page.md' },
        };
        await expect(registered.invoke('kanban_complete', 'w3-complete-conflicting-receipt', conflictArgs))
          .rejects.toThrow(/publication receipt/i);
        const conflictingReceiptInvocation = registered.invocations.at(-1)!;
        expect(conflictingReceiptInvocation.callId).toBe('w3-complete-conflicting-receipt');
        expect(conflictingReceiptInvocation.tool).toBe('kanban_complete');
        expect(conflictingReceiptInvocation.args).toEqual(conflictArgs);
        expect(conflictingReceiptInvocation.result).toBeUndefined();
        expect(conflictingReceiptInvocation.error).toMatch(/publication receipt/i);
        const afterConflict = fixture.service.snapshotSync();
        expect(afterConflict.tasks.get(fixture.task.id)?.status).toBe('running');
        expect(afterConflict.events.filter(event => event.taskId === fixture.task.id
          && event.kind === 'task/blocked')).toEqual([]);
        expect(afterConflict.events.filter(event => event.taskId === fixture.task.id
          && event.kind === 'task/completed')).toEqual([]);

        // The recovered publication record is a trusted fact the system owns:
        // the completion does not have to echo it back.
        const completionResult = await registered.invoke(
          'kanban_complete', 'w3-complete-without-receipt-echo', missingReceiptArgs,
        );
        const completedInvocation = registered.invocations.at(-1)!;
        expect(completedInvocation.callId).toBe('w3-complete-without-receipt-echo');
        expect(completedInvocation.tool).toBe('kanban_complete');
        expect(completedInvocation.args).toEqual(missingReceiptArgs);
        expect(completedInvocation.result).toEqual(completionResult);
        expect(completedInvocation.error).toBeUndefined();
        const completedState = fixture.service.snapshotSync();
        expect(completedState.tasks.get(fixture.task.id)?.status).toBe('done');
        expect(completedState.events.filter(event => event.taskId === fixture.task.id
          && event.kind === 'task/completed')).toHaveLength(1);
        expect(completedState.handoffs.get(fixture.task.id)?.metadata['publication']).toEqual({
          sourceRefs: recovered.sourceRefs, contentDigest: recovered.contentDigest, resultRef: recovered.result,
        });
        for (const invocation of registered.invocations.slice(-2)) {
          expect(invocation.callId).toBeDefined();
          expect(invocation.args).toBeDefined();
        }
      }
    },
  );

  it('does not supersede an uncertain W3 write with changed content', async () => {
    const fixture = await acceptedW3Fixture(false, true);
    const sink = memoryWriter();
    let loseFirstWriteResponse = true;
    const writer: PublicationWriter = {
      baseUrl: sink.writer.baseUrl,
      async write(pagePath, content) {
        const result = await sink.writer.write(pagePath, content);
        if (loseFirstWriteResponse) {
          loseFirstWriteResponse = false;
          throw new Error('simulated write response loss after durable page write');
        }
        return result;
      },
      read: sink.writer.read.bind(sink.writer),
    };
    const registered = await remotePublicationTools(fixture, writer);
    expect(registered.tools.has('wiki_write')).toBe(false);
    expect(registered.tools.has('contract_publish')).toBe(true);
    const taskId = fixture.task.id;
    const originalContent = '# W3 final response whose write response is lost\n';
    const callId = 'w3-publication-response-lost-1';

    await expect(registered.invoke('contract_publish', callId, { content: originalContent }))
      .rejects.toThrow(/simulated write response loss/);
    const afterResponseLoss = fixture.service.snapshotSync();
    const pending = [...afterResponseLoss.contracts!.pendingPublications.values()]
      .find(value => value.taskId === taskId);
    expect(pending).toMatchObject({ phase: 'w3', step: 'uncertain' });
    if (!pending) throw new Error('the first W3 call did not persist its uncertain checkpoint');
    const originalPendingIdentity = {
      sourceRefs: pending.sourceRefs,
      pagePath: pending.pagePath,
      contentDigest: pending.contentDigest,
    };
    expect(sink.calls.write).toBe(1);
    expect(sink.pages.get(pending.pagePath)).toBe(originalContent);
    expect(afterResponseLoss.contracts!.publications.has(taskId)).toBe(false);
    expect(registered.invocations.at(-1)).toMatchObject({
      callId,
      tool: 'contract_publish',
      args: { content: originalContent },
      error: expect.stringContaining('simulated write response loss'),
    });

    const changedContent = '# W3 changed content after uncertain publication\n';
    const retryCallId = 'w3-publication-response-lost-2';
    let retryError: unknown;
    try {
      await registered.invoke('contract_publish', retryCallId, { content: changedContent });
    } catch (error) {
      retryError = error;
    }

    expect(sink.calls.write).toBe(1);
    expect(retryError).toBeInstanceOf(Error);
    const finalState = fixture.service.snapshotSync();
    const unchangedPending = finalState.contracts!.pendingPublications.get(pending.requestId);
    expect(unchangedPending?.step).toBe('uncertain');
    expect({
      sourceRefs: unchangedPending?.sourceRefs,
      pagePath: unchangedPending?.pagePath,
      contentDigest: unchangedPending?.contentDigest,
    }).toEqual(originalPendingIdentity);
    expect(finalState.contracts!.publications.has(taskId)).toBe(false);
    expect(finalState.events.filter(event => event.taskId === taskId
      && event.kind === 'contract/publication-recorded')).toEqual([]);
    expect(finalState.events.filter(event => event.taskId === taskId && event.kind === 'task/completed')).toEqual([]);
    expect(finalState.tasks.get(taskId)?.status).toBe('running');
    expect(registered.invocations.at(-1)).toMatchObject({
      callId: retryCallId,
      tool: 'contract_publish',
      args: { content: changedContent },
      error: expect.any(String),
    });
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
      readGitEvidence: async () => fixture.git,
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
      && run.after.inputDigest === acceptedDigest)!;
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
    expect(currentReviewEvidenceDigests(selected)).toEqual([acceptedDigest]);

    const sink = memoryWriter();
    const result = await new ContractPublicationService({
      kanban: fixture.service,
      artifacts: fixture.artifacts,
      mode: 'remote',
      readGitEvidence: async () => fixture.git,
    }).publishForTask(fixture.task.id, '# final current\n', sink.writer);
    expect(result.publication.phase).toBe('w3');
    expect(result.publication.sourceRefs.map(ref => ref.id)).toContain(
      `review:${acceptedReview.reviewTaskId}`,
    );
    expect(sink.calls).toEqual({ write: 1, read: 1 });
  });

  it('publishes a canonical D-parented W3 using its persisted accepted DT review', async () => {
    const fixture = await acceptedW3Fixture(false, true);
    expect(fixture.task.parents).toEqual([fixture.d.id]);
    const sink = memoryWriter();
    const result = await new ContractPublicationService({
      kanban: fixture.service,
      artifacts: fixture.artifacts,
      mode: 'remote',
      readGitEvidence: async () => fixture.git,
    }).publishForTask(fixture.task.id, '# canonical final\n', sink.writer);
    expect(result.publication.phase).toBe('w3');
    expect(result.publication.sourceRefs.map(ref => ref.id)).toContain(`review:${fixture.dt.id}`);
    expect(sink.calls).toEqual({ write: 1, read: 1 });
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
      readGitEvidence: async () => ({ ...fixture.git, commitInHead: false }),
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
    const interruptedState = fixture.service.snapshotSync();
    const interruptedTask = interruptedState.tasks.get(taskId)!;
    const view = resolveRoleContractView(interruptedState, interruptedTask, true);
    expect(view.ok).toBe(true);
    if (!view.ok) throw new Error(view.message);
    expect(view.view.bindings.find(binding => binding.name === 'publicationResult')?.value)
      .toBe(`path=${pending.pagePath}; sha256=${pending.contentDigest}; complete=true`);
    expect(view.view.bindings.find(binding => binding.name === 'publicationDiagnostic')?.value)
      .toBe(`path=${pending.result!.path}; sha256=${pending.result!.sha256}; complete=${pending.result!.complete}`);
    expect(pending.result!.path).not.toBe(pending.pagePath);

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
  it('recovers an uncertain W2 page when retry supplies only the original notes', async () => {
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
    readable = true;

    // The retry carries only the original notes. The earlier written checkpoint
    // carries the canonical W2 snapshot content, so recovery must use it.
    const result = await service.publishForTask(taskId, '# different retry notes\n', writer);

    expect(writes).toBe(1);
    expect(result.publication.pagePath).toBeDefined();
    expect(result.publication.sourceRefs).toEqual([
      fixture.service.snapshotSync().contracts!.active.get(fixture.chainId)!.planRef!,
    ]);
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
