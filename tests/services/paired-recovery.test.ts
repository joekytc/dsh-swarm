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

async function localPublicationTools(fixture: Awaited<ReturnType<typeof w2Fixture>> | Awaited<ReturnType<typeof acceptedW3Fixture>>, remote?: ReturnType<typeof memoryWriter>) {
  fixture.service = new KanbanService(new FileEventStore(fixture.dir), () => remote?.writer.baseUrl ?? '', undefined,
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
    kanban: fixture.service, artifacts, mode: remote ? 'remote' : 'local',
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
    kanban: fixture.service, wiki: (remote?.writer ?? wiki) as never, taskId: fixture.task.id, kbMode: remote ? 'remote' : 'local',
  });
  const agent = { session: { header: {
    id: `kbn-${fixture.task.id}`, cwd: fixture.dir, agentPreset: 'kanban-w',
  } } };
  markRoleComposition(agent, { role: 'w', taskId: fixture.task.id });
  return {
    root, wiki, publication, artifacts, agent,
    combined: (content: string, metadata: unknown = {}, dryRun = false, taskId = fixture.task.id) =>
      tools.get('kanban_complete')!.execute({ taskId, summary: 'combined', content, metadata, dryRun }, { agent }),
    completionSchema: tools.get('kanban_complete')!.parameters.properties.metadata!,
    completionDescriptor: () => tools.get('kanban_completion_descriptor')!.execute({}, { agent }),
    publish: async (content: string) => await tools.get('local_w_write')!.execute({
      pagePath: 'auto', content,
    }, { agent }) as PublishedToolReceipt,
    probe: async () => await tools.get('kanban_complete')!.execute({taskId: fixture.task.id, summary:'probe', metadata:{},dryRun:true}, {agent}) as {ok:boolean},
    complete: (metadata: unknown) => tools.get('kanban_complete')!.execute({
      taskId: fixture.task.id, summary: 'published from the trusted tool receipt', metadata,
    }, { agent }),
  };
}


// The client has three bounded attempts; it follows explicit publication routing, or falls back to inspecting the descriptor.
for (const phase of ['w2','w3']) for (const limit of [1,2,3]) it('paired-recovery ' + phase + ' attempts=' + limit, async () => {
  const fixture = phase==='w2'?await w2Fixture():await acceptedW3Fixture();
  const tools = await localPublicationTools(fixture);
  const trace:string[]=[];
  let auto = false;
  for(let attempt=0;attempt<limit;attempt++) {
    const descriptor = await tools.completionDescriptor();
    trace.push('descriptor');
    if (JSON.stringify(descriptor).includes('pagePath=auto')) {auto=true; break;}
    // A client relying on schema alone probes the receiver only through dry runs, never writes a guessed path.
    const check = await tools.probe();
    trace.push('dry:'+String(check.ok));
    if (JSON.stringify(check).includes('pagePath=auto')) {auto=true; break;}
    if (/停止重复尝试|do not retry/.test(JSON.stringify(check))) break;
  }
  if(!auto) trace.push('operator supplies routing');
  await tools.publish('# paired publication'); trace.push('publish');
  await tools.complete({}); trace.push('complete');
  const state=fixture.service.snapshotSync();
  expect(state.tasks.get(fixture.task.id)?.status).toBe('done');
  expect(state.contracts!.publications.size).toBe(1);
  console.log('REPLAY',JSON.stringify({phase,limit,trace}));
});

for (const phase of ['w2','w3']) for (const limit of [1,2,3]) it('combined ' + phase + ' attempts=' + limit, async () => {
  const fixture = phase === 'w2' ? await w2Fixture() : await acceptedW3Fixture();
  const tools = await localPublicationTools(fixture);
  const write = vi.spyOn(tools.wiki, 'write');
  const read = vi.spyOn(tools.wiki, 'read');
  const result = await tools.combined('# paired publication');
  expect(result).toMatchObject({ status: 'done' });
  expect(write).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalled();
  const state = fixture.service.snapshotSync();
  expect(state.contracts!.publications.size).toBe(1);
  expect(state.events.filter(e => e.taskId === fixture.task.id && e.kind === 'task/completed')).toHaveLength(1);
  console.log('COMBINED', phase, limit, write.mock.calls.length, read.mock.calls.length);
});

it('previews and rejects malformed publication without writes, then reconciles concurrent requests', async () => {
  const fixture = await acceptedW3Fixture();
  const tools = await localPublicationTools(fixture);
  const write = vi.spyOn(tools.wiki, 'write');
  const before = fixture.service.snapshotSync().events.length;
  await expect(tools.combined('# ok', {}, true)).resolves.toMatchObject({readiness:'requires-execution'});
  await expect(tools.combined('   ')).rejects.toThrow();
  await expect(tools.combined('# ok', {report:{status:'done'}})).rejects.toThrow();
  await expect(tools.combined('# ok', {publication:{}})).rejects.toThrow();
  await expect(tools.combined('# ok', {}, false, 'other')).rejects.toThrow();
  expect(write).not.toHaveBeenCalled();
  expect(fixture.service.snapshotSync().events).toHaveLength(before);
  const replies = await Promise.allSettled([tools.combined('# ok'), tools.combined('# ok')]);
  expect(replies.some(r => r.status === 'fulfilled')).toBe(true);
  expect(write).toHaveBeenCalledTimes(1);
  expect(fixture.service.snapshotSync().tasks.get(fixture.task.id)?.status).toBe('done');
});

for (const phase of ['w2','w3']) it('reconciles remote ' + phase + ' after completion failed', async () => {
  const fixture = phase === 'w2' ? await w2Fixture() : await acceptedW3Fixture();
  const remote = memoryWriter();
  const tools = await localPublicationTools(fixture, remote);
  vi.spyOn(fixture.service, 'completeTask').mockRejectedValueOnce(new Error('lost completion'));
  await expect(tools.combined('# submitted')).rejects.toThrow(/已发布/);
  expect(remote.calls.write).toBe(1);
  expect(fixture.service.snapshotSync().tasks.get(fixture.task.id)?.status).toBe('running');
  await expect(tools.combined('# changed')).rejects.toThrow();
  const [path, body] = [...remote.pages][0]!;
  remote.pages.set(path, '# tampered');
  await expect(tools.complete({})).rejects.toThrow(/readback/);
  await expect(tools.combined('# submitted')).rejects.toThrow();
  remote.pages.set(path, body);
  await tools.complete({});
  expect(fixture.service.snapshotSync().tasks.get(fixture.task.id)?.status).toBe('done');
  expect(remote.calls.write).toBe(1);
});

it('serializes independent coordinators sharing one board across role installations', async () => {
  const fixture = await w2Fixture();
  const sink = memoryWriter();
  const make = () => new ContractPublicationService({kanban: fixture.service, artifacts: fixture.artifacts, mode: 'remote'});
  const original = sink.writer.write.bind(sink.writer);
  const write = vi.fn(async (path: string, body: string) => {
    await new Promise(resolve => setTimeout(resolve, 30));
    return original(path, body);
  });
  const writer = { ...sink.writer, write, requireExactRequest: true };
  const results = await Promise.all([make(),make()].map(service => service.publishForTask(fixture.task.id, '# one', writer)));
  expect(results[0]?.publication).toEqual(results[1]?.publication);
  expect(write).toHaveBeenCalledTimes(1);
});

for (const phase of ['w2','w3']) it('restarts ' + phase + ' after a lost write reply and reconciles only the original body', async () => {
  const fixture = phase === 'w2' ? await w2Fixture() : await acceptedW3Fixture();
  const sink = memoryWriter();
  const original = sink.writer.write.bind(sink.writer);
  vi.spyOn(sink.writer, 'write').mockImplementationOnce(async (path, body) => {
    await original(path, body);
    throw new Error('lost write reply');
  });
  const first = await localPublicationTools(fixture, sink);
  await expect(first.combined('# one')).rejects.toThrow(/lost write reply/);
  const second = await localPublicationTools(fixture, sink);
  vi.spyOn(sink.writer, 'read').mockRejectedValueOnce(new Error('no network'));
  await expect(second.combined('# one')).rejects.toThrow(/uncertain/);
  await expect(second.combined('# different')).rejects.toThrow();
  expect(sink.calls.write).toBe(1);
  await expect(second.combined('# one')).resolves.toMatchObject({status:'done'});
  await expect(second.combined('# one')).rejects.toThrow(/task-terminal/);
  expect(sink.calls.write).toBe(1);
  expect(fixture.service.snapshotSync().events.filter(e => e.taskId === fixture.task.id && e.kind === 'task/completed')).toHaveLength(1);
});

it('rechecks the page after a verified checkpoint survives a lost publication record', async () => {
  const fixture = await acceptedW3Fixture();
  const sink = memoryWriter();
  const first = await localPublicationTools(fixture, sink);
  const append = fixture.service.appendContractEvent.bind(fixture.service);
  vi.spyOn(fixture.service, 'appendContractEvent').mockImplementation(async (...args) => {
    if (args[0].type === 'contract/publication-recorded') throw new Error('lost record');
    return append(...args);
  });
  await expect(first.combined('# first')).rejects.toThrow(/lost record/);
  const [path, body] = [...sink.pages][0]!;
  sink.pages.set(path, '# tampered');
  const second = await localPublicationTools(fixture, sink);
  await expect(second.combined('# first')).rejects.toThrow(/readback/);
  sink.pages.set(path, body);
  await expect(second.combined('# first')).resolves.toMatchObject({status:'done'});
  expect(sink.calls.write).toBe(1);
});
