import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { emptyContractIndex } from '../../src/domain/contract-projection.js';
import { emptyRuntimeIndex } from '../../src/domain/runtime-execution.js';
import {
  MemoryReviewArtifacts,
  reviewCompletionFixture,
} from '../helpers/contract-review-completion-fixture.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { sha256Utf8 } from '../../src/domain/tdd-plan-fingerprint.js';
import { resolveReviewDeliveryContext } from '../../src/dispatcher/contract-view.js';
import { LocalKbPageNotFoundError } from '../../src/wiki/local-kb-client.js';
import {
  ContractPublicationService,
  readAuthoritativeGitDelivery,
  resolveTrustedPublicationContext,
  type PublicationWriter,
  type TrustedGitEvidence,
} from '../../src/services/contract-publication.js';
import type { BoardState, Chain, Handoff, SpecCard, Task } from '../../src/domain/types.js';
import { createDownstreamFixtureTask } from '../helpers/v2-admission-fixture.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function task(input: {
  id: string;
  chainId: string;
  assignee: Task['assignee'];
  mode: Task['mode'];
  status?: Task['status'];
  parents?: string[];
  body?: string;
  reworkOfTaskId?: string | null;
}): Task {
  return {
    id: input.id,
    chainId: input.chainId,
    title: input.id,
    body: input.body ?? '',
    assignee: input.assignee,
    status: input.status ?? 'todo',
    mode: input.mode,
    priority: 1,
    parents: input.parents ?? [],
    children: [],
    createdBy: 'v',
    attempts: 0,
    heartbeats: [],
    sessionId: `kbn-${input.id}`,
    reworkOfTaskId: input.reworkOfTaskId ?? null,
    resumeSessionId: null,
    reviewAttempt: 0,
    reviewStatus: 'not-required',
  };
}

function taskCreated(value: Task, at: number) {
  return {
    chainId: value.chainId,
    taskId: value.id,
    kind: 'task/created' as const,
    payload: { ...value },
    author: 'v' as const,
    at,
  };
}

async function w2Fixture(options: { producerMatches?: boolean; terminal?: boolean } = {}) {
  const base = contractFixture();
  cleanups.push(base.dispose);
  const dir = mkdtempSync(join(tmpdir(), 'publication-fix3-w2-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const chainId = 'ch_publication_w2';
  const planTaskId = 't_publication_plan';
  const w2 = task({
    id: 't_publication_w2',
    chainId,
    assignee: 'w',
    mode: 'kb',
    status: 'todo',
    parents: [planTaskId],
  });
  const planTask = task({
    id: planTaskId,
    chainId,
    assignee: 'p',
    mode: 'openspec',
    status: 'todo',
  });
  const otherProducer = task({
    id: 't_other_producer',
    chainId,
    assignee: 'p',
    mode: 'openspec',
    status: 'done',
  });
  const chain: Chain = {
    id: chainId,
    title: 'publication w2',
    status: 'executing',
    rootTaskId: planTaskId,
    specCardId: null,
    ownerSessionId: 'owner',
    workspaceDir: base.tempDir,
    checklistContractVersion: null,
    executionContractVersion: 2,
    capabilities: null,
    createdAt: 1,
  };
  const store = new FileEventStore(dir);
  const approval = base.index.approvals.get('approval-a')!;
  const planProposalId = options.producerMatches === false ? 't_other_producer' : planTaskId;
  const events: Parameters<typeof store.appendBatch>[0] = [
    { chainId, taskId: null, kind: 'chain/created', payload: { ...chain }, author: 'human', at: 1 },
    taskCreated(planTask, 2),
    { chainId, taskId: planTaskId, kind: 'task/claimed', payload: {}, author: 'system', at: 3 },
    {
      chainId, taskId: null, kind: 'contract/policy-approved',
      payload: { chainId, policy: base.policy, approval }, author: 'system', at: 4,
    },
    {
      chainId, taskId: planTaskId, kind: 'contract/plan-proposed',
      payload: { chainId, plan: base.plan, producerTaskId: planProposalId }, author: 'system', at: 5,
    },
    {
      chainId, taskId: null, kind: 'contract/plan-adopted',
      payload: {
        chainId,
        planRef: base.plan.ref,
        expectedPolicyRef: base.policy.ref,
        expectedPlanRef: null,
        basisRefs: ['pt-pass'],
        budgetSnapshot: { 'obligation-a': 5 },
        obligationBindings: [{
          itemId: base.item.id,
          obligationIds: base.item.obligationIds,
          basisRefs: ['approved-obligation'],
        }],
      },
      author: 'system',
      at: 6,
    },
    taskCreated(w2, 9),
  ];
  if (options.producerMatches === false) events.splice(2, 0, taskCreated(otherProducer, 2));
  if (options.producerMatches === false) {
    events[5] = {
      ...events[5]!,
      taskId: 't_other_producer',
    };
  }
  if (options.terminal === false) {
    events.splice(6, 0, {
      chainId,
      taskId: planTaskId,
      kind: 'task/blocked',
      payload: { reason: 'fixture nonterminal P' },
      author: 'system',
      at: 7,
    });
  } else {
    events.splice(6, 0, {
      chainId, taskId: planTaskId, kind: 'task/completed',
      payload: {
        summary: 'plan',
        metadata: {
          artifacts_path: base.tempDir,
          pt_decision: { needed: false, reason: 'localized' },
        },
        completedAt: 7,
      } satisfies Handoff,
      author: 'p',
      at: 7,
    });
  }
  events.splice(events.length, 0, {
    chainId, taskId: w2.id, kind: 'task/claimed', payload: {}, author: 'system', at: 8,
  });
  await store.appendBatch(events);
  const service = new KanbanService(new FileEventStore(dir));
  const artifacts = new MemoryReviewArtifacts();
  service.setContractArtifactStore(artifacts);
  return {
    base,
    chainId,
    dir,
    planTask,
    w2: service.snapshotSync().tasks.get(w2.id)!,
    service,
    artifacts,
  };
}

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
      if (rawMd === undefined) throw new LocalKbPageNotFoundError(pagePath);
      return { path: pagePath, rawMd };
    },
  };
  return { writer, pages, calls };
}

async function appendRequested(fixture: Awaited<ReturnType<typeof w2Fixture>>, pagePath: string, content: string) {
  const state = fixture.service.snapshotSync();
  const planRef = state.contracts!.active.get(fixture.chainId)!.planRef!;
  const contentDigest = sha256Utf8(content);
  await fixture.service.appendContractEvent({
    type: 'contract/publication-checkpoint',
    chainId: fixture.chainId,
    publication: {
      requestId: `publication:${fixture.w2.id}:w2:${contentDigest}`,
      taskId: fixture.w2.id,
      phase: 'w2',
      sourceRefs: [planRef],
      pagePath,
      contentDigest,
      step: 'requested',
      result: null,
    },
  }, fixture.w2.id);
}

async function rekeyedReviewFixture() {
  const source = await reviewCompletionFixture();
  cleanups.push(source.dispose);
  const dir = mkdtempSync(join(tmpdir(), 'publication-fix3-review-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const chainId = 'ch_publication_review';
  const events = JSON.parse(JSON.stringify(source.service.snapshotSync().events)
    .replaceAll('chain-a', chainId)) as Array<Record<string, unknown> & {
      seq: number;
      chainId: string;
      taskId: string | null;
      kind: string;
      payload: Record<string, unknown>;
      author: string;
      at: number;
    }>;
  const store = new FileEventStore(dir);
  await store.appendBatch(events.map(({ seq: _seq, ...event }) => event as never));
  const service = new KanbanService(
    new FileEventStore(dir),
    undefined,
    undefined,
    (reviewTask, state) => resolveReviewDeliveryContext(state, reviewTask, 'dt'),
  );
  service.setContractArtifactStore(source.artifacts);
  return {
    source,
    dir,
    store,
    chainId,
    service,
    artifacts: source.artifacts,
    d: service.snapshotSync().tasks.get(source.d.id)!,
    dt: service.snapshotSync().tasks.get(source.dt.id)!,
  };
}

async function acceptedW3Fixture() {
  const fixture = await rekeyedReviewFixture();
  // Establish the accepted DT fixture; W3 verification is tested separately.
  fixture.service.setReviewCompletionPreflight(async () => null);
  await fixture.service.completeTask(
    fixture.dt.id,
    fixture.source.accepted(),
    'dt',
    { boundTaskId: fixture.dt.id },
  );
  const w3 = await createDownstreamFixtureTask(fixture.service, {
    chainId: fixture.chainId,
    title: 'W3 publication',
    assignee: 'w',
    mode: 'kb',
    parents: [fixture.d.id],
  }, 'v');
  await fixture.service.claimTask(w3.id, 'system');
  return {
    ...fixture,
    w3: fixture.service.snapshotSync().tasks.get(w3.id)!,
  };
}

describe('Fix3 W2/W3 authority and recovery', () => {
  it('resumes requested/missing-page by writing once and verifying readback', async () => {
    const fixture = await w2Fixture();
    const content = '# plan\n';
    const context = await resolveTrustedPublicationContext({
      state: fixture.service.snapshotSync(),
      taskId: fixture.w2.id,
      content,
      mode: 'remote',
      artifacts: fixture.artifacts,
    });
    await appendRequested(fixture, context.pagePath, content);
    const sink = memoryWriter();

    const result = await new ContractPublicationService({
      kanban: fixture.service,
      artifacts: fixture.artifacts,
      mode: 'remote',
    }).publishForTask(fixture.w2.id, content, sink.writer);

    expect(result.publication.contentDigest).toBe(sha256Utf8(content));
    expect(sink.calls).toEqual({ write: 1, read: 2 });
  });

  it('keeps a requested checkpoint uncertain on ambiguous read failure without writing', async () => {
    const fixture = await w2Fixture();
    const content = '# plan\n';
    const context = await resolveTrustedPublicationContext({
      state: fixture.service.snapshotSync(),
      taskId: fixture.w2.id,
      content,
      mode: 'remote',
      artifacts: fixture.artifacts,
    });
    await appendRequested(fixture, context.pagePath, content);
    let writes = 0;
    const writer: PublicationWriter = {
      baseUrl: 'https://kb.example.test',
      async read() { throw new Error('remote response ambiguous'); },
      async write(path) { writes++; return { path }; },
    };
    const service = new ContractPublicationService({
      kanban: fixture.service,
      artifacts: fixture.artifacts,
      mode: 'remote',
    });

    await expect(service.publishForTask(fixture.w2.id, content, writer)).rejects.toThrow(/uncertain/i);
    await expect(service.publishForTask(fixture.w2.id, content, writer)).rejects.toThrow(/uncertain/i);
    expect(writes).toBe(0);
    expect(fixture.service.snapshotSync().contracts!.pendingPublications.get(
      `publication:${fixture.w2.id}:w2:${sha256Utf8(content)}`,
    )?.step).toBe('uncertain');
  });

  it('validates and freezes the remote URL before requested or writer IO', async () => {
    const fixture = await w2Fixture();
    const sink = memoryWriter('');
    const before = fixture.service.snapshotSync().contracts!.pendingPublications.size;
    await expect(new ContractPublicationService({
      kanban: fixture.service,
      artifacts: fixture.artifacts,
      mode: 'remote',
    }).publishForTask(fixture.w2.id, '# plan\n', sink.writer))
      .rejects.toThrow(/base URL/i);
    expect(sink.calls).toEqual({ write: 0, read: 0 });
    expect(fixture.service.snapshotSync().contracts!.pendingPublications.size).toBe(before);
  });

  it('replays the same verified URL for identical content', async () => {
    const fixture = await w2Fixture();
    const sink = memoryWriter('https://kb.example.test/');
    const service = new ContractPublicationService({
      kanban: fixture.service,
      artifacts: fixture.artifacts,
      mode: 'remote',
    });
    const first = await service.publishForTask(fixture.w2.id, '# plan\n', sink.writer);
    const replay = await service.publishForTask(fixture.w2.id, '# plan\n', sink.writer);
    expect(replay.kbUrl).toBe(first.kbUrl);
    expect(first.kbUrl).toBe('https://kb.example.test/#/page/' + first.pagePath);
  });

  it.each([
    { name: 'wrong producer', options: { producerMatches: false } },
    { name: 'nonterminal P', options: { terminal: false } },
  ])('rejects W2 with $name before writer IO', async ({ options }) => {
    const fixture = await w2Fixture(options);
    const sink = memoryWriter();
    await expect(new ContractPublicationService({
      kanban: fixture.service,
      artifacts: fixture.artifacts,
      mode: 'remote',
    }).publishForTask(fixture.w2.id, '# plan\n', sink.writer))
      .rejects.toThrow(/plan producer|terminal P/i);
    expect(sink.calls.write).toBe(0);
  });

  it('accepts the canonical D-only W3 parent when the DT review is persisted and accepted', async () => {
    const fixture = await acceptedW3Fixture();
    expect(fixture.w3.parents).toEqual([fixture.d.id]);
    const context = await resolveTrustedPublicationContext({
      state: fixture.service.snapshotSync(),
      taskId: fixture.w3.id,
      content: '# final\n',
      mode: 'remote',
      artifacts: fixture.artifacts,
      readGitEvidence: async () => trustedGit(fixture.chainId), verifyRunInputs: async () => true,
    });
    expect(context.phase).toBe('w3');
    expect(context.sourceRefs.map(ref => ref.id)).toContain(`review:${fixture.dt.id}`);
  });

  it.each(['wrong-dt', 'multiple-dt'])('rejects W3 with %s extra parent binding', async (kind) => {
    const fixture = await acceptedW3Fixture();
    const state = fixture.service.snapshotSync();
    const current = state.tasks.get(fixture.w3.id)!;
    let parents = [...current.parents];
    if (kind === 'wrong-dt') {
      parents = [fixture.d.id, 't_wrong_dt'];
    } else if (kind === 'multiple-dt') {
      parents = [fixture.d.id, fixture.dt.id, 't_second_dt'];
    }
    const tasks = new Map(state.tasks).set(fixture.w3.id, { ...current, parents });
    if (kind === 'wrong-dt') {
      tasks.set('t_wrong_dt', task({
        id: 't_wrong_dt', chainId: fixture.chainId, assignee: 'dt',
        mode: 'review-impl', status: 'done', parents: [fixture.d.id],
      }));
    }
    if (kind === 'multiple-dt') {
      tasks.set('t_second_dt', task({
        id: 't_second_dt', chainId: fixture.chainId, assignee: 'dt',
        mode: 'review-impl', status: 'done', parents: [fixture.d.id],
      }));
    }

    await expect(resolveTrustedPublicationContext({
      state: { ...state, tasks },
      taskId: fixture.w3.id,
      content: '# final\n',
      mode: 'remote',
      artifacts: fixture.artifacts,
      readGitEvidence: async () => trustedGit(fixture.chainId), verifyRunInputs: async () => true,
    })).rejects.toThrow(/DT parent|DT review|exactly one.*DT/i);
  });

  it('persists uncertain for a writer path mismatch and recovers without a duplicate write', async () => {
    const fixture = await w2Fixture();
    const pages = new Map<string, string>();
    let writes = 0;
    const writer: PublicationWriter = {
      baseUrl: 'https://kb.example.test',
      async write(pagePath, content) {
        writes++;
        pages.set(pagePath, content);
        return { path: pagePath + '.wrong' };
      },
      async read(pagePath) {
        const rawMd = pages.get(pagePath);
        if (rawMd === undefined) throw new LocalKbPageNotFoundError(pagePath);
        return { path: pagePath, rawMd };
      },
    };
    const service = new ContractPublicationService({
      kanban: fixture.service,
      artifacts: fixture.artifacts,
      mode: 'remote',
    });
    await expect(service.publishForTask(fixture.w2.id, '# plan\n', writer))
      .rejects.toThrow(/receipt|path|uncertain/i);
    const result = await service.publishForTask(fixture.w2.id, '# plan\n', writer);
    expect(result.publication.contentDigest).toBe(sha256Utf8(pages.get(result.pagePath)!));
    expect(writes).toBe(1);
  });

  it('persists uncertain on written-receipt loss and recovers without a duplicate write', async () => {
    const fixture = await w2Fixture();
    const sink = memoryWriter();
    let failReceipt = true;
    const kanban = {
      snapshot: () => fixture.service.snapshot(),
      appendContractEvent: async (
        event: Parameters<typeof fixture.service.appendContractEvent>[0],
        taskId: string | null,
      ) => {
        if (failReceipt && event.type === 'contract/publication-checkpoint'
          && event.publication.step === 'written') {
          failReceipt = false;
          throw new Error('written receipt store unavailable');
        }
        await fixture.service.appendContractEvent(event, taskId);
      },
    };
    const service = new ContractPublicationService({
      kanban,
      artifacts: fixture.artifacts,
      mode: 'remote',
    });
    await expect(service.publishForTask(fixture.w2.id, '# plan\n', sink.writer))
      .rejects.toThrow(/receipt|written|uncertain/i);
    const written = [...sink.pages.values()][0]!;
    expect(written).toContain('已采纳结构化计划');
    const requestId = `publication:${fixture.w2.id}:w2:${sha256Utf8(written)}`;
    expect(fixture.service.snapshotSync().contracts!.pendingPublications.get(requestId)?.step)
      .toBe('uncertain');
    const result = await service.publishForTask(fixture.w2.id, '# plan\n', sink.writer);
    expect(result.publication.contentDigest).toBe(sha256Utf8(written));
    expect(sink.calls.write).toBe(1);
  });
});

function trustedGit(chainId: string): TrustedGitEvidence {
  const commit = 'a'.repeat(40);
  return {
    delivery: {
      commitHash: commit,
      branch: 'feature/t13',
      worktreeDir: '/tmp/feature',
      push: { required: false, status: 'not-required', evidenceRefs: [] },
    },
    resolvedCommit: commit,
    headSha: commit,
    branchMatchesHead: true,
    commitInHead: true,
    targetRepo: '/tmp/repo',
    targetBranch: 'main',
    featureBranch: 'feature/t13',
    targetRepoBound: true,
    featureBranchVerified: true,
    headExact: true,
    changeSetExact: true,
    remoteFeatureRef: null,
    remoteCommit: null,
    remoteFeatureExact: null,
    chainBound: chainId.length > 0,
    remoteContainsCommit: null,
  };
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function gitFixture(options: { historical?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 't13-fix3-git-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const worktree = options.historical ? join(root, 'feature') : join(repo, '.worktree', 't13');
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['init', '-q', '--bare', origin]);
  git(repo, ['config', 'user.email', 't13@example.test']);
  git(repo, ['config', 'user.name', 'T13']);
  writeFileSync(join(repo, 'base.txt'), 'base\n');
  git(repo, ['add', 'base.txt']);
  git(repo, ['commit', '-q', '-m', 'base']);
  git(repo, ['remote', 'add', 'origin', origin]);
  git(repo, ['push', '-q', '-u', 'origin', 'main']);
  git(repo, ['worktree', 'add', '-q', '-b', 'feature/t13', worktree, 'main']);
  writeFileSync(join(worktree, 'result.md'), '# final\n');
  git(worktree, ['add', 'result.md']);
  git(worktree, ['commit', '-q', '-m', 'delivery']);
  const commit = git(worktree, ['rev-parse', 'HEAD']);
  git(worktree, ['push', '-q', '-u', 'origin', 'feature/t13']);
  const d = task({
    id: 't_git_delivery',
    chainId: 'ch_git_fix3',
    assignee: 'd',
    mode: 'execute',
    status: 'done',
    body: `TARGET_REPO=${realpathSync(repo)}\n`,
  });
  const metadata = {
    commit_hash: commit,
    branch: 'feature/t13',
    worktree_dir: realpathSync(worktree),
    changed_files: ['result.md'],
    push: { status: 'not-required', evidenceRefs: [] },
  };
  const card = {
    id: 'sc_git_fix3',
    chainId: d.chainId,
    status: 'approved',
    targetBranch: 'main',
    attachments: [{ kind: 'file-prefetch', ref: realpathSync(repo) }],
  } as unknown as SpecCard;
  const chain = {
    id: d.chainId,
    specCardId: card.id,
    executionContractVersion: 2,
  } as unknown as Chain;
  // A v2 chain always carries an approved active policy; the policy's
  // RepoBinding is the only target-branch authority on such a chain.
  const base = contractFixture();
  cleanups.push(base.dispose);
  const policyBody = {
    ...base.policy.body,
    repo: {
      ...base.policy.body.repo,
      repoDir: realpathSync(repo),
      targetBranch: 'main',
      ...(options.historical ? {} : { executionMode: 'in-repo-worktree' as const, worktreeName: 't13' }),
    },
  };
  const policyRef = { ...base.policy.ref, digest: canonicalDigest(policyBody) };
  const policy = { ...base.policy, ref: policyRef, body: policyBody };
  const contracts = emptyContractIndex();
  contracts.policies.set(`${policyRef.id}:${policyRef.revision}`, policy);
  contracts.active.set(d.chainId, { policyRef, planRef: null });
  const state = {
    chains: new Map([[d.chainId, chain]]),
    tasks: new Map([[d.id, d]]),
    specCards: new Map([[card.id, card]]),
    handoffs: new Map([[d.id, {
      summary: 'delivery',
      metadata,
      completedAt: 1,
    } satisfies Handoff]]),
    events: [],
    auditWarnings: new Map(),
        runtime: emptyRuntimeIndex(),
    contracts,
  } as BoardState;
  return { root, repo, worktree, origin, commit, d, metadata, state };
}

describe('Fix3 authoritative bounded Git delivery', () => {
  it('accepts a historical delivery worktree when executionMode was not persisted', { timeout: 60_000 }, async () => {
    const fixture = gitFixture({ historical: true });
    const evidence = await readAuthoritativeGitDelivery({
      state: fixture.state,
      chainId: fixture.d.chainId,
      finalD: fixture.d,
      metadata: fixture.metadata,
      requiredPush: false,
    });
    expect(evidence).toMatchObject({ featureBranch: 'feature/t13', headExact: true, targetRepoBound: true });
  });

  it('accepts untracked planning artifacts when the accepted HEAD and tracked files are unchanged', { timeout: 60_000 }, async () => {
    const fixture = gitFixture({ historical: true });
    const artifactDir = join(fixture.worktree, 'openspec', 'changes', 'accepted-plan');
    mkdirSync(artifactDir, { recursive: true });
    writeFileSync(join(artifactDir, 'tasks.md'), '- [x] accepted delivery\n');

    const evidence = await readAuthoritativeGitDelivery({
      state: fixture.state,
      chainId: fixture.d.chainId,
      finalD: fixture.d,
      metadata: fixture.metadata,
      requiredPush: false,
    });

    expect(evidence).toMatchObject({ headExact: true, changeSetExact: true });
  });

  it('rejects tracked changes that are not part of the accepted delivery commit', { timeout: 60_000 }, async () => {
    const fixture = gitFixture({ historical: true });
    writeFileSync(join(fixture.worktree, 'result.md'), '# changed after delivery\n');

    await expect(readAuthoritativeGitDelivery({
      state: fixture.state,
      chainId: fixture.d.chainId,
      finalD: fixture.d,
      metadata: fixture.metadata,
      requiredPush: false,
    })).rejects.toThrow(/uncommitted|cannot be verified/i);
  });

  it('accepts the exact rework increment from the persisted delivery anchor base', { timeout: 60_000 }, async () => {
    const fixture = gitFixture({ historical: true });
    writeFileSync(join(fixture.worktree, 'initial.md'), '# initial delivery\n');
    git(fixture.worktree, ['add', 'initial.md']);
    git(fixture.worktree, ['commit', '-q', '-m', 'initial delivery']);
    const sourceCommit = git(fixture.worktree, ['rev-parse', 'HEAD']);
    writeFileSync(join(fixture.worktree, 'result.md'), '# rework delivery\n');
    git(fixture.worktree, ['add', 'result.md']);
    git(fixture.worktree, ['commit', '-q', '-m', 'rework delivery']);
    const reworkCommit = git(fixture.worktree, ['rev-parse', 'HEAD']);
    fixture.metadata.commit_hash = reworkCommit;
    fixture.state.runtime.deliveryAnchors.set(fixture.d.id, [{
      identity: {
        target: { kind: 'task', chainId: fixture.d.chainId, taskId: fixture.d.id },
        roundId: 'rework-round', attemptId: 'rework-attempt', sessionId: fixture.d.sessionId,
      },
      chainId: fixture.d.chainId,
      taskId: fixture.d.id,
      repoDir: realpathSync(fixture.repo),
      commonGitDir: realpathSync(join(fixture.repo, '.git')),
      worktreeDir: realpathSync(fixture.worktree),
      branch: 'feature/t13',
      baseSha: sourceCommit,
      sourceTaskId: 't_source_delivery',
      initialStatusSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      initialFiles: [],
      executionMode: 'checkout',
    }]);

    const evidence = await readAuthoritativeGitDelivery({
      state: fixture.state,
      chainId: fixture.d.chainId,
      finalD: fixture.d,
      metadata: fixture.metadata,
      requiredPush: false,
    });

    expect(evidence).toMatchObject({ changeSetExact: true, headExact: true });
  });

  it('accepts exact feature HEAD and required remote feature commit', { timeout: 60_000 }, async () => {
    const fixture = gitFixture();
    const evidence = await readAuthoritativeGitDelivery({
      state: fixture.state,
      chainId: fixture.d.chainId,
      finalD: fixture.d,
      metadata: {
        ...fixture.metadata,
        push: { status: 'succeeded', evidenceRefs: ['git:push'] },
      },
      requiredPush: true,
    });
    expect(evidence).toMatchObject({
      resolvedCommit: fixture.commit,
      headSha: fixture.commit,
      headExact: true,
      targetRepoBound: true,
      featureBranchVerified: true,
      changeSetExact: true,
      remoteFeatureExact: true,
    });
  });

  it('accepts an isolated execution branch while keeping the approved target branch separate', { timeout: 60_000 }, async () => {
    const fixture = gitFixture();
    const evidence = await readAuthoritativeGitDelivery({
      state: fixture.state,
      chainId: fixture.d.chainId,
      finalD: fixture.d,
      metadata: fixture.metadata,
      requiredPush: false,
    });
    expect(evidence).toMatchObject({
      targetBranch: 'main',
      featureBranch: 'feature/t13',
      featureBranchVerified: true,
      headExact: true,
    });
  });

  it('rejects unrecorded later work instead of an older accepted commit', { timeout: 60_000 }, async () => {
    const fixture = gitFixture();
    writeFileSync(join(fixture.worktree, 'later.md'), 'later\n');
    git(fixture.worktree, ['add', 'later.md']);
    git(fixture.worktree, ['commit', '-q', '-m', 'later']);
    await expect(readAuthoritativeGitDelivery({
      state: fixture.state,
      chainId: fixture.d.chainId,
      finalD: fixture.d,
      metadata: fixture.metadata,
      requiredPush: false,
    })).rejects.toThrow(/HEAD|exact|accepted/i);
  });

  it.each([
    ['target-style main worktree', (f: ReturnType<typeof gitFixture>) => ({ worktree_dir: f.repo, branch: 'main' })],
    ['wrong feature name', () => ({ branch: 'feature/other' })],
    ['change-set mismatch', () => ({ changed_files: ['unrecorded.md'] })],
  ])('rejects %s', { timeout: 60_000 }, async (_name, mutate) => {
    const fixture = gitFixture();
    await expect(readAuthoritativeGitDelivery({
      state: fixture.state,
      chainId: fixture.d.chainId,
      finalD: fixture.d,
      metadata: { ...fixture.metadata, ...mutate(fixture) },
      requiredPush: false,
    })).rejects.toThrow(/worktree|feature|change|branch|repository/i);
  });

  it('rejects required push when only an unrelated remote head contains the commit', async () => {
    const fixture = gitFixture();
    git(fixture.worktree, ['push', '-q', 'origin', 'HEAD:refs/heads/unrelated']);
    git(fixture.worktree, ['push', '-q', 'origin', ':refs/heads/feature/t13']);
    await expect(readAuthoritativeGitDelivery({
      state: fixture.state,
      chainId: fixture.d.chainId,
      finalD: fixture.d,
      metadata: {
        ...fixture.metadata,
        push: { status: 'succeeded', evidenceRefs: ['git:push'] },
      },
      requiredPush: true,
    })).rejects.toThrow(/remote|feature|push|exact/i);
  }, 20_000);

  it('rejects required push when the configured feature ref points to another commit', async () => {
    const fixture = gitFixture();
    const wrongCommit = git(fixture.worktree, ['rev-parse', 'HEAD~1']);
    git(fixture.worktree, ['push', '-q', '--force', 'origin', `${wrongCommit}:refs/heads/feature/t13`]);
    await expect(readAuthoritativeGitDelivery({
      state: fixture.state,
      chainId: fixture.d.chainId,
      finalD: fixture.d,
      metadata: {
        ...fixture.metadata,
        push: { status: 'succeeded', evidenceRefs: ['git:push'] },
      },
      requiredPush: true,
    })).rejects.toThrow(/remote|feature|push|exact/i);
  }, 20_000);

  it('rejects a worktree from an unrelated repository', async () => {
    const fixture = gitFixture();
    const other = join(fixture.root, 'other');
    execFileSync('git', ['init', '-q', other]);
    git(other, ['config', 'user.email', 'other@example.test']);
    git(other, ['config', 'user.name', 'Other']);
    writeFileSync(join(other, 'x.txt'), 'x\n');
    git(other, ['add', 'x.txt']);
    git(other, ['commit', '-q', '-m', 'other']);
    await expect(readAuthoritativeGitDelivery({
      state: fixture.state,
      chainId: fixture.d.chainId,
      finalD: fixture.d,
      metadata: { ...fixture.metadata, worktree_dir: other },
      requiredPush: false,
    })).rejects.toThrow(/worktree|repository|registered/i);
  }, 20_000);

  it('classifies and redacts bounded Git failures', async () => {
    const fixture = gitFixture();
    git(fixture.repo, ['remote', 'set-url', 'origin', 'https://token:secret@127.0.0.1:1/repo.git']);
    let message = '';
    try {
      await readAuthoritativeGitDelivery({
        state: fixture.state,
        chainId: fixture.d.chainId,
        finalD: fixture.d,
        metadata: {
          ...fixture.metadata,
          push: { status: 'succeeded', evidenceRefs: ['git:push'] },
        },
        requiredPush: true,
      });
    } catch (error) {
      message = String(error);
    }
    expect(message).toMatch(/Git probe|nonzero|spawn|timeout/i);
    expect(message).not.toContain('token');
    expect(message).not.toContain('secret');
  }, 20_000);
});
