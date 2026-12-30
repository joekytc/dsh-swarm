import { bindRuntimeIdentity } from '../../src/services/runtime-identity-binding.js';
import { handleReviewCompletion } from '../../src/dispatcher/review-convergence.js';
import type { ChainOrchestration } from '../../src/dispatcher/phase-model.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, existsSync, lstatSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { Config, type KanbanConfig } from '../../src/config.js';
import { apply, name } from '../../src/index.js';
import { ConfigProvider } from '../../src/services/config-provider.js';
import { KanbanProvider } from '../../src/services/kanban-provider.js';
import type { OpenSpecChecklistContractV1 } from '../../src/domain/openspec-checklist.js';
import type { BoardState, Handoff, KanbanEvent, Role, Task, TaskMode } from '../../src/domain/types.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { resolveContract, validatePlan } from '../../src/domain/contract-policy.js';
import { countTrueGreenFailures } from '../../src/domain/contract-budget.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { approvedPolicyAdmission, persistFixtureAcceptanceDecision, quiescenceHostStub } from '../helpers/v2-admission-fixture.js';
import { buildContractTools } from '../../src/tools/contract-tools.js';
import { createContractProductionExecution } from '../../src/services/contract-production.js';
import { markRoleComposition } from '../../src/dispatcher/session-identity.js';
import { prepareDeliveryWorktree } from '../../src/services/delivery-worktree.js';
import { resolveRoleContractView } from '../../src/dispatcher/contract-view.js';
import { renderRoleContract } from '../../src/dispatcher/contract-context.js';
import { checkRegisteredWorktree, checkWorktreeBinding } from '../../src/services/worktree-binding.js';
import { runtimeControlFor } from '../../src/services/runtime-control.js';
import { countRuntimeGreenWindowFailures, deliveryAnchorsForTask, runtimeGreenWindowForRun, type RuntimeIdentity } from '../../src/domain/runtime-execution.js';
import { availableReviewReferences } from '../../src/domain/review-completion.js';
import { selectCurrentReviewEvidence } from '../../src/domain/current-review-evidence.js';
import { resolveReviewDeliveryContext } from '../../src/dispatcher/contract-view.js';

function mockSnapshot(service: KanbanProvider['service'], state: BoardState) {
  const sync = vi.spyOn(service, 'snapshotSync').mockReturnValue(state);
  const ref = vi.spyOn(service, 'snapshotRef').mockReturnValue(state);
  return { mockRestore() { sync.mockRestore(); ref.mockRestore(); } };
}

/** Bind a genuinely clean, baseline-linked worktree before a fixture's D can run. */
async function bindFixtureWorktree(service: KanbanProvider['service'], identity: RuntimeIdentity, worktree: string): Promise<void> {
  if (identity.target.kind !== 'task') throw new Error('fixture requires a task identity');
  const state = service.snapshotSync();
  const task = state.tasks.get(identity.target.taskId);
  const active = task && state.contracts?.active.get(task.chainId);
  const policy = active && state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`);
  if (!task || !policy) throw new Error('fixture requires an active task and policy');
  const source = task.reworkOfTaskId ? state.tasks.get(task.reworkOfTaskId) : null;
  const baseSha = source ? state.handoffs.get(source.id)?.metadata?.['commit_hash'] : policy.body.repo.baselineSha;
  if (typeof baseSha !== 'string') throw new Error('fixture requires a real baseline');
  const git = (...args: string[]) => execFileSync('git', ['-C', worktree, ...args], { encoding: 'utf8' }).trim();
  const status = execFileSync('git', ['-C', worktree, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], { encoding: 'utf8' });
  if (git('rev-parse', 'HEAD') !== baseSha || status !== '') throw new Error('fixture worktree must be clean at the round baseline');
  const registered = await checkRegisteredWorktree({
    targetRepoDir: policy.body.repo.repoDir, worktreeDir: worktree, targetBranch: policy.body.repo.targetBranch,
  });
  const binding = await checkWorktreeBinding({ targetRepoDir: policy.body.repo.repoDir, worktreeDir: worktree });
  if (registered.kind !== 'registered' || binding.kind !== 'bound') throw new Error('fixture requires a registered linked worktree');
  await service.bindRuntimeDeliveryAnchor(identity, {
    repoDir: policy.body.repo.repoDir, commonGitDir: binding.commonDir, worktreeDir: registered.workdir,
    branch: registered.branch, baseSha, sourceTaskId: task.reworkOfTaskId ?? null,
    initialStatusSha256: createHash('sha256').update(status).digest('hex'), initialFiles: [],
  });
}

async function captureRed(
  service: KanbanProvider['service'], artifacts: MemoryExecutionArtifacts,
  taskId: string, worktree: string, itemId: string, selectedFiles: string[], methodSourceRef?: string,
): Promise<string> {
  const task = service.snapshotSync().tasks.get(taskId);
  if (!task) throw new Error(`runtime test fixture cannot find task ${taskId}`);
  const target = { kind: 'task' as const, chainId: task.chainId, taskId };
  const activeIdentity = service.currentRuntimeIdentityForTask(taskId, task.sessionId);
  if (!activeIdentity) {
    const current = service.snapshotSync().runtime.currentByTarget.get(JSON.stringify(['task', task.chainId, taskId]));
    if (current?.attemptId || current?.interruptionId) throw new Error('runtime test fixture found a stale or interrupted target');
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await bindFixtureWorktree(service, identity, worktree);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
  }
  const ctx = new Context();
  ctx.provide('shell' as never, {
    resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
    execute: async () => ({ kill: () => true, result: async () => ({
      exitCode: 1, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
      stdout: { text: 'AssertionError: expected RED', truncated: false },
      stderr: { text: '', truncated: false },
    }) }),
  } as never);
  const tool = buildContractTools({
    kanban: service,
    getCaller: () => ({ actor: 'd', boundTaskId: taskId }),
    executionFor: input => createContractProductionExecution({ service, ctx, artifacts, timeoutMs: () => 60_000 }, input),
    createRequestId: () => `red-${taskId}-${Math.random().toString(36).slice(2)}`,
  }).find(value => (value as { name?: string }).name === 'kanban_capture_tdd_red')!;
  const agent = { id: `kbn-${taskId}`, session: {
    header: { id: `kbn-${taskId}`, cwd: realpathSync(worktree), agentPreset: 'kanban-d' },
    append: () => {},
  } };
  markRoleComposition(agent, { role: 'd', taskId });
  const result = await (tool as { execute(args: unknown, exec: unknown): Promise<unknown> }).execute({
    itemId, selectedFiles, failureExplanation: 'The test assertion failed before implementation.',
    ...(methodSourceRef ? { methodSourceRef } : {}),
  }, { agent, signal: new AbortController().signal }) as { ok: boolean; value?: { id: string } };
  if (!result.ok || !result.value) throw new Error('RED capture failed: ' + JSON.stringify(result));
  return result.value.id;
}

async function continueGateTask(service: KanbanProvider['service'], taskId: string, requestSuffix: string): Promise<void> {
  const state = service.snapshotSync();
  const task = state.tasks.get(taskId);
  if (!task) throw new Error(`runtime test fixture cannot find task ${taskId}`);
  const target = { kind: 'task' as const, chainId: task.chainId, taskId };
  const current = state.runtime.currentByTarget.get(JSON.stringify(['task', task.chainId, taskId]));
  const expectedInterruptionId = current?.interruptionId;
  if (!expectedInterruptionId) throw new Error(`runtime test fixture cannot find the current interruption for ${taskId}`);
  const continuation = await runtimeControlFor(service).continueFromBoard({
    requestId: `continue-${taskId}-${requestSuffix}`,
    target,
    expectedInterruptionId,
  }, quiescenceHostStub());
  if (!continuation.ok) throw new Error(`runtime test continuation failed: ${continuation.code}: ${continuation.detail}`);
  const identity = await service.reserveRuntimeAttempt(target, continuation.roundId);
  await service.activateRuntimeAttempt(identity, 2, 1, 0, new AbortController().signal, {
    roleContextDigest: 'c'.repeat(64), taskFactsDigest: 'd'.repeat(64), contractRefs: [],
  });
}

const isolatedHome = mkdtempSync(join(tmpdir(), 'kbp-home-'));
process.env.DSH_HOME = isolatedHome;
process.env.HOME = isolatedHome;

// 执行闸探针：给 `node:child_process` 装记录型包装（转发真实实现，行为不变），用于断言闸执行
// **走宿主 ShellExecutor（测试注入的假 shell 服务）而非自建 spawn**；kanban-provider 自身 git 调用保留，
// 断言按 argv 限定范围（只允许 `git ...`，不得出现 shell 包装或声明命令）。
const spawned = vi.hoisted(() => ({
  calls: [] as Array<{ command: string; args: string[] }>,
  identityFault: null as 'hang' | 'overflow' | 'throw' | null,
  statusFault: false,
}));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: ((command: string, args: readonly string[], options: unknown, callback: unknown) => {
      spawned.calls.push({ command, args: [...args] });
      if (command === 'git' && args.includes('status') && spawned.statusFault) {
        return (actual.execFile as (...a: unknown[]) => unknown)(command, ['--invalid-status-probe'], options, callback);
      }
      if (command === 'git' && args.includes('--git-common-dir') && spawned.identityFault) {
        if (spawned.identityFault === 'throw') throw new Error('identity probe unavailable');
        const script = spawned.identityFault === 'hang'
          ? 'setInterval(() => {}, 1000)'
          : 'process.stdout.write("x".repeat(1024 * 1024))';
        return (actual.execFile as (...a: unknown[]) => unknown)(process.execPath, ['-e', script], options, callback);
      }
      return (actual.execFile as (...a: unknown[]) => unknown)(command, args, options, callback);
    }) as typeof actual.execFile,
    spawn: ((command: string, args?: readonly string[], options?: unknown) => {
      spawned.calls.push({ command: String(command), args: [...(args ?? [])] });
      return (actual.spawn as (...a: unknown[]) => unknown)(command, args, options);
    }) as typeof actual.spawn,
  };
});

const cfg = Config({} as KanbanConfig); // schema 校验 + 默认值

function contractV2ProviderConfig(storageDir: string) {
  return Config({ storageDir, contracts: { v2Admission: 'acceptance' } } as KanbanConfig);
}

/** Seed the upstream phase facts for a gate-specific test; phase admission has separate production-boundary tests. */
async function seedV2TaskFact(
  service: KanbanProvider['service'],
  input: { chainId: string; id: string; title: string; assignee: Role; mode: TaskMode; parents?: string[]; body?: string },
): Promise<Task> {
  const chain = service.snapshotSync().chains.get(input.chainId);
  if (!chain || chain.executionContractVersion !== 2) throw new Error('fixture requires a V2 chain');
  const task: Task = {
    id: input.id, chainId: input.chainId, title: input.title, body: input.body ?? '',
    assignee: input.assignee, status: 'todo', mode: input.mode, priority: 1,
    parents: input.parents ?? [], children: [], createdBy: 'v', attempts: 0, heartbeats: [],
    sessionId: `kbn-${input.id}`, reworkOfTaskId: null, resumeSessionId: null,
    reviewAttempt: 0, reviewStatus: 'not-required', capabilities: chain.capabilities ?? null,
  };
  await (service as unknown as {
    emit(event: Omit<KanbanEvent, 'seq'>): Promise<KanbanEvent>;
  }).emit({
    chainId: task.chainId, taskId: task.id, kind: 'task/created', payload: { ...task }, author: 'v', at: Date.now(),
  });
  return task;
}

async function bindLintFixtureTask(service: KanbanProvider['service'], chainId: string, worktree: string): Promise<Task> {
  const task = await seedV2TaskFact(service, { chainId, id: `lint-bound-${++gateFixtureTaskSequence}`, title: 'D', assignee: 'd', mode: 'execute' });
  if (service.snapshotSync().chains.get(chainId)?.status !== 'executing') {
    await (service as unknown as { emit(event: Omit<KanbanEvent, 'seq'>): Promise<KanbanEvent> }).emit({
      chainId, taskId: null, kind: 'chain/executing', payload: {}, author: 'system', at: Date.now(),
    });
  }
  const target = { kind: 'task' as const, chainId, taskId: task.id };
  const round = await service.openRuntimeRound(target);
  const identity = await service.reserveRuntimeAttempt(target, round.id);
  await bindFixtureWorktree(service, identity, worktree);
  return task;
}

let gateFixtureTaskSequence = 0;
async function createGateFixtureTask(
  service: KanbanProvider['service'],
  input: Parameters<KanbanProvider['service']['createTask']>[0],
  actor: 'v' | 'human' = 'v',
): Promise<Task> {
  const chain = service.snapshotSync().chains.get(input.chainId);
  if (chain?.executionContractVersion === 2) {
    return seedV2TaskFact(service, {
      ...input,
      id: `gate-fixture-${++gateFixtureTaskSequence}`,
    });
  }
  return service['createTask'](input, actor);
}

function allowInternalExecution(provider: KanbanProvider): KanbanProvider {
  provider.service.setGateV2Hook(async (task, handoff, context) =>
    provider['evaluateGateV2'](task, context, handoff, true));
  return provider;
}

function providerWithInternalExecution(ctx: Context, config: KanbanConfig, configProvider: ConfigProvider): KanbanProvider {
  return allowInternalExecution(new KanbanProvider(ctx, config, configProvider));
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function providerBranchFixture(explicitBase: boolean, enableInternalExecution = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kbp-branch-binding-')));
  const repo = join(root, 'repo');
  const worktree = join(repo, '.worktree', 'feature');
  mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'tester');
  git(repo, 'config', 'user.email', 'tester@example.invalid');
  writeFileSync(join(repo, 'README.md'), '# Project\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-m', 'baseline');
  const baselineSha = git(repo, 'rev-parse', 'HEAD');
  mkdirSync(join(repo, '.worktree'));
  git(repo, 'worktree', 'add', '-b', 'feature', worktree);

  const ctx = new Context();
  const config = contractV2ProviderConfig(join(root, 'storage'));
  const provider = new KanbanProvider(ctx, config, new ConfigProvider(ctx, config, join(root, 'cfg')));
  if (enableInternalExecution) allowInternalExecution(provider);
  const fixture = contractFixture();
  const body = {
    ...fixture.policy.body,
    repo: {
      ...fixture.policy.body.repo, repoDir: repo, targetBranch: explicitBase ? 'feature' : 'main', baselineSha,
      ...(explicitBase ? { baseBranch: 'main', executionMode: 'in-repo-worktree' as const, worktreeName: 'feature', executionDir: worktree } : {}),
    },
    exactFiles: ['README.md'],
    verificationRequirements: [{ targetId: 'target-a', layer: 'documentation', method: 'docs-only' as const, gapId: null }],
  };
  const policy = { ...fixture.policy, body, ref: { ...fixture.policy.ref, digest: canonicalDigest(body) } };
  const item = {
    ...fixture.item, method: 'docs-only' as const, layer: 'documentation', runner: null, argv: [],
    selection: { kind: 'files' as const, values: ['README.md'] },
  };
  const planBody = { ...fixture.plan.body, policyRef: policy.ref, items: [item] };
  const plan = { ...fixture.plan, body: planBody, ref: { ...fixture.plan.ref, digest: canonicalDigest(planBody) } };
  const task = { id: 'branch-d', chainId: 'branch-chain', assignee: 'd', mode: 'execute',
    status: 'done', sessionId: 'kbn-branch-d', reworkOfTaskId: null, parents: [], body: 'TARGET_REPO=' + repo } as unknown as Task;
  const state = provider.service.snapshotSync();
  state.tasks.set(task.id, task);
  state.chains.set(task.chainId, { id: task.chainId, executionContractVersion: 2, specCardId: 'branch-spec' } as never);
  state.specCards.set('branch-spec', { id: 'branch-spec', chainId: task.chainId, status: 'approved',
    attachments: [{ name: 'repository', kind: 'file-prefetch', ref: repo }] } as never);
  state.contracts = fixture.index;
  const contracts = state.contracts;
  contracts.active.set(task.chainId, { policyRef: policy.ref, planRef: plan.ref });
  contracts.policies.set('' + policy.ref.id + ':' + policy.ref.revision, policy);
  contracts.plans.set('' + plan.ref.id + ':' + plan.ref.revision, plan);
  state.runtime.adoptedChains.set(task.chainId, { deliveryAnchorVersion: 1 } as never);
  state.runtime.deliveryAnchors.set(task.id, {
    chainId: task.chainId, taskId: task.id, identity: { target: { kind: 'task', chainId: task.chainId, taskId: task.id }, sessionId: task.sessionId },
    sourceTaskId: null, branch: 'feature', baseSha: baselineSha, repoDir: repo,
    worktreeDir: worktree, commonGitDir: realpathSync(join(repo, '.git')),
    initialStatusSha256: createHash('sha256').update('').digest('hex'), initialFiles: [],
  } as never);
  const context = { protocol: 2, taskId: task.id, taskChainId: task.chainId, sessionId: task.sessionId,
    worktreeDir: worktree, branch: 'feature', commitHash: baselineSha, policyRef: policy.ref, planRef: plan.ref };
  state.handoffs.set(task.id, { summary: 'delivered', completedAt: Date.now(), metadata: {
    commit_hash: baselineSha, worktree_dir: worktree, branch: 'feature',
  } });
  contracts.docsVerifications.set('docs-proof', { chainId: task.chainId, taskId: task.id, sessionId: task.sessionId,
    itemId: item.id, category: 'satisfied', commitHash: baselineSha, policyRef: policy.ref, planRef: plan.ref } as never);
  const snapshot = mockSnapshot(provider.service, state);
  return { root, repo, worktree, provider, fixture, task, policy, plan, context, snapshot, baselineSha, ctx };
}

async function multiGateFixture(docs: boolean) {
  const f = await providerBranchFixture(true);
  const { task, provider, fixture } = f;
  const state = provider.service.snapshotSync();
  const index = state.contracts!;
  const repoDir = join(f.root, 'second');
  const worktreeDir = join(repoDir, '.worktree', 'other');
  mkdirSync(repoDir);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  git(repoDir, 'init', '-b', 'main');
  git(repoDir, 'config', 'user.name', 'tester');
  git(repoDir, 'config', 'user.email', 'tester@example.invalid');
  writeFileSync(join(repoDir, 'guide.md'), 'baseline');
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'secondary baseline');
  const baseSha = git(repoDir, 'rev-parse', 'HEAD');
  git(repoDir, 'worktree', 'add', '-b', 'other', worktreeDir);
  writeFileSync(join(worktreeDir, docs ? 'guide.md' : 'other.test.ts'), 'change');
  git(worktreeDir, 'add', '.');
  git(worktreeDir, 'commit', '-m', 'secondary change');
  const commit = git(worktreeDir, 'rev-parse', 'HEAD');
  const repo = { ...f.policy.body.repo, mergeTarget: null, repoDir, baselineSha: baseSha, targetBranch: 'other', worktreeName: 'other', executionDir: worktreeDir };
  const body = { ...f.policy.body, repo: { ...f.policy.body.repo, mergeTarget: null }, additionalRepos: [repo], ...(docs ? {} : {
    verificationRequirements: fixture.policy.body.verificationRequirements, exactFiles: [],
  }) };
  const policyRef = { ...f.policy.ref, digest: canonicalDigest(body) };
  const item = docs ? f.plan.body.items[0]! : fixture.item;
  const second = { ...item, id: 'secondary', repoIndex: 1, selection: docs
    ? { kind: 'files' as const, values: ['guide.md'] } : { kind: 'patterns' as const, values: ['*.test.ts'] } };
  const plan = { ...f.plan.body, policyRef, items: docs ? [second, item] : [second] };
  const planRef = { ...f.plan.ref, digest: canonicalDigest(plan) };
  const approval = { ...index.approvals.get('approval-a')!, candidateDigest: policyRef.digest,
    context: { kind: 'planning' as const, sessionId: 'owner', repoDir: f.repo } };
  index.approvals.set(approval.id, approval);
  index.consumedApprovals.set(approval.id, canonicalDigest(approval));
  index.active.set(task.chainId, { policyRef, planRef });
  index.policies.set(policyRef.id + ':1', { ...f.policy, body, ref: policyRef });
  index.plans.set(planRef.id + ':1', { ...f.plan, body: plan, ref: planRef });
  index.docsVerifications.clear();
  const resolved = resolveContract(index, task.chainId);
  if (!resolved.ok) throw new Error(JSON.stringify(resolved));
  const anchor = deliveryAnchorsForTask(state.runtime, task.id)[0]!;
  state.runtime.deliveryAnchors.set(task.id, [anchor, { ...anchor, repoDir, worktreeDir, branch: 'other', baseSha,
    commonGitDir: realpathSync(join(repoDir, '.git')) }]);
  const card = state.specCards.get('branch-spec')!;
  state.specCards.set(card.id, { ...card, attachments: [card.attachments[0]!, { ...card.attachments[0]!, ref: repoDir }] });
  task.body += '\nTARGET_REPO=' + repoDir;
  task.status = 'running';
  const additional = { repo: repoDir, worktree_dir: worktreeDir, branch: 'other', commit_hash: commit };
  const prior = state.handoffs.get(task.id)!;
  const handoff = { ...prior, metadata: { ...prior.metadata, additional_deliveries: [additional] } };
  state.handoffs.delete(task.id);
  const context = { ...f.context, protocol: 2 as const, policyRef, planRef, selectedFiles: [] };
  const gate = () => provider['evaluateGateV2'](task, context, handoff, true);
  const review = () => {
    task.status = 'done';
    state.handoffs.set(task.id, handoff);
    const dt = { ...task, id: 'dual-dt', assignee: 'dt' as const, mode: 'review-impl' as const, parents: [task.id] };
    state.tasks.set(dt.id, dt);
    return dt;
  };
  const dispose = async () => { f.snapshot.mockRestore(); await fixture.dispose(); rmSync(f.root, { recursive: true, force: true }); };
  return { ...f, context, state, index, repo, worktreeDir, baseSha, commit, gate, review, additional, dispose };
}

describe('per-repository delivery evidence', () => {
  it('keeps missing GREEN correctable for a running D with an available verification adapter', async () => {
    const f = await multiGateFixture(false);
    try {
      f.task.status = 'running';
      const execute = vi.fn();
      f.ctx.provide('shell' as never, { resolve: vi.fn(), execute } as never);
      vi.spyOn(f.provider.service, 'currentGreenFailureBudget').mockReturnValue({ count: 0, limit: 5, reservedCount: 0 });
      const result = await f.provider['evaluateGateV2'](f.task, f.context, undefined, false);
      expect(execute).not.toHaveBeenCalled();
      expect(result.outcome).toMatchObject({
        kind: 'correctable', code: 'green-verification-required', paths: ['plan.items.secondary'],
        nextAction: expect.stringMatching(/kanban_verify.*secondary/),
      });
    } finally { await f.dispose(); }
  });

  it('formal completion hook reports missing d-gate evidence without starting GREEN', async () => {
    const f = await multiGateFixture(false);
    try {
      vi.spyOn(f.provider.service, 'currentGreenFailureBudget').mockReturnValue({ count: 0, limit: 5, reservedCount: 0 });
      const adapter = vi.spyOn(f.provider, 'contractExecutionForTool');
      const result = await (f.provider as unknown as {
        evaluateGateV2(task: Task, context: unknown, handoff: unknown, allowExecution: boolean): Promise<{ outcome: { code?: string } }>;
      }).evaluateGateV2(f.task, f.context, f.state.handoffs.get(f.task.id), false);
      expect(result.outcome.code).toBe('green-verification-required');
      expect(adapter).not.toHaveBeenCalled();
    } finally { await f.dispose(); }
  });

  it('resolves the pre-handoff verification candidate from the adopted contract and task anchors', async () => {
    const f = await multiGateFixture(true);
    try {
      vi.spyOn(f.provider.service, 'archiveDeliveryLintEvidence').mockResolvedValue('artifact');
      vi.spyOn(f.provider.service, 'recordDocsVerification').mockImplementation(async record => {
        f.index.docsVerifications.set(record.id, record);
      });
      const result = await (f.provider as unknown as {
        evaluateGateV2(task: Task, context: unknown): Promise<{ outcome: {
          kind?: string; code?: string; runRefs?: readonly string[]; docsVerificationIds?: readonly string[];
        } }>;
      }).evaluateGateV2(f.task, f.context);

      expect(result.outcome).toMatchObject({ kind: 'ready-for-dt', runRefs: [] });
      expect(result.outcome.docsVerificationIds).toHaveLength(2);
    } finally { await f.dispose(); }
  });

  it('refuses a pre-handoff candidate when a repository has no persisted task anchor', async () => {
    const f = await multiGateFixture(true);
    try {
      const anchors = deliveryAnchorsForTask(f.state.runtime, f.task.id);
      f.state.runtime.deliveryAnchors.set(f.task.id, anchors.slice(0, 1));
      const result = await (f.provider as unknown as {
        evaluateGateV2(task: Task, context: unknown): Promise<{ outcome: { kind?: string; code?: string } }>;
      }).evaluateGateV2(f.task, f.context);

      expect(result.outcome).toMatchObject({ ok: false, kind: 'correctable', code: 'delivery-binding-mismatch' });
    } finally { await f.dispose(); }
  });

  it('keeps an unresolved GREEN request on its original identity despite spare budget', async () => {
    const fixture = await multiGateFixture(false);
    try {
      const { task, context, index, provider, worktreeDir } = fixture;
      const request = { taskId: task.id, chainId: task.chainId, itemId: 'secondary', origin: 'd-gate' as const,
        expectedPolicyRef: context.policyRef, expectedPlanRef: context.planRef, requestId: 'in-flight', selectedFiles: ['other.test.ts'] };
      const resolved = { request, argv: ['npm', 'test'], command: 'npm test', cwd: worktreeDir,
        environmentRef: fixture.fixture.run.stdout, selectedFiles: request.selectedFiles, sourceArtifacts: [] };
      vi.spyOn(provider.service, 'currentGreenFailureBudget').mockReturnValue({ count: 0, limit: 5, reservedCount: 1 });
      const adapter = vi.spyOn(provider, 'contractExecutionForTool').mockRejectedValue(new Error('duplicate execution'));
      for (const state of ['requested', 'running', 'interrupted'] as const) {
        index.pendingRuns.set(request.requestId, { request: resolved, before: fixture.fixture.code, requestedAt: 1, effectiveTimeoutMs: 1000, state });
        expect((await fixture.gate()).outcome).toMatchObject({ ok: false, kind: 'correctable', code: 'green-request-unresolved',
          paths: ['secondary'], evidenceRefs: ['request:in-flight'] });
        expect(adapter).not.toHaveBeenCalled();
      }
    } finally { await fixture.dispose(); }
  });

  it('keeps missing matches correctable and releases the adapter after a runner exception', async () => {
    const f = await multiGateFixture(false);
    try {
      vi.spyOn(f.provider.service, 'currentGreenFailureBudget').mockReturnValue({ count: 0, limit: 5, reservedCount: 0 });
      const dispose = vi.fn(async () => {});
      const run = vi.fn(async () => { throw new Error('injected adapter fault'); });
      const adapter = vi.spyOn(f.provider, 'contractExecutionForTool').mockResolvedValue({ run, dispose } as never);
      const path = join(f.worktreeDir, 'other.test.ts');
      unlinkSync(path);
      expect((await f.gate()).outcome).toMatchObject({ kind: 'correctable', code: 'green-selection-empty', paths: ['secondary.selection'] });
      expect(adapter).not.toHaveBeenCalled();
      writeFileSync(path, 'change');
      await expect(f.gate()).rejects.toThrow('injected adapter fault');
      expect(run).toHaveBeenCalledTimes(1);
      expect(dispose).toHaveBeenCalledTimes(1);
    } finally { await f.dispose(); }
  });

  it('closes an interrupted GREEN request as unknown before starting fresh verification', async () => {
    const fixture = await multiGateFixture(false);
    try {
      const { task, context, index, provider, worktreeDir } = fixture;
      const request = { taskId: task.id, chainId: task.chainId, itemId: 'secondary', origin: 'd-gate' as const,
        expectedPolicyRef: context.policyRef, expectedPlanRef: context.planRef, requestId: 'interrupted-request', selectedFiles: ['other.test.ts'] };
      const resolved = { request, argv: ['npm', 'test'], command: 'npm test', cwd: worktreeDir,
        environmentRef: fixture.fixture.run.stdout, selectedFiles: request.selectedFiles, sourceArtifacts: [] };
      index.pendingRuns.set(request.requestId, {
        request: resolved, before: fixture.fixture.code, requestedAt: 1, effectiveTimeoutMs: 1000, state: 'interrupted',
      });
      vi.spyOn(provider.service, 'currentGreenFailureBudget').mockReturnValue({ count: 0, limit: 5, reservedCount: 0 });
      const calls: string[] = [];
      const closed = vi.fn(async (closedRequest: { requestId: string }) => {
        calls.push('close:' + closedRequest.requestId);
        index.pendingRuns.delete(closedRequest.requestId);
        return { ok: true as const, value: fixture.fixture.run };
      });
      const run = vi.fn(async (next: { requestId: string }) => {
        calls.push('run:' + next.requestId);
        return { ok: true as const, value: {
          ...fixture.fixture.run, id: 'fresh-run', requestId: next.requestId,
          taskId: task.id, chainId: task.chainId, policyRef: context.policyRef, planRef: context.planRef,
        } };
      });
      const dispose = vi.fn(async () => {});
      vi.spyOn(provider, 'contractExecutionForTool').mockResolvedValue({ closeInterruptedRun: closed, run, dispose } as never);

      const result = await (provider as unknown as {
        verifyDItems(input: unknown): Promise<{ ok?: boolean; code?: string; items?: Array<{ itemId: string; status: string }> }>;
      }).verifyDItems({ task, sessionId: task.sessionId, runtimeIdentity: {} as never, itemIds: ['secondary'] });

      expect(closed).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'interrupted-request' }));
      expect(calls).toHaveLength(2);
      expect(calls[0]).toBe('close:interrupted-request');
      expect(calls[1]).toMatch(/^run:green-/);
      expect(result).toMatchObject({ ok: false, code: 'verification-incomplete' });
      expect(result).toMatchObject({ completeEligible: false, nextAction: expect.stringContaining('secondary') });
    } finally { await fixture.dispose(); }
  });

  it('discovers, keys and reuses GREEN only in the submitted item checkout, keeping DT on primary', async () => {
    const f = await multiGateFixture(false);
    try {
      const { task, context, index, provider, worktreeDir, commit, repo } = f;
      const inputs = [f.fixture.run.stdout];
      const facts = { repo, worktreeDir, branch: 'other', inputs, inputCoverage: 'complete' as const };
      const code = { ...facts, headSha: commit, inputDigest: canonicalDigest(facts) };
      const request = { taskId: task.id, policyRef: context.policyRef, planRef: context.planRef, itemId: 'secondary' };
      const run = { ...f.fixture.run, ...request, chainId: task.chainId, sessionId: task.sessionId, before: code, after: code,
        requestId: 'green-' + canonicalDigest({ ...request, commitHash: commit }) };
      const execute = vi.fn(async () => {
        index.runs.set(run.id, run);
        index.assessments.set('assessment', { id: 'assessment', runId: run.id, category: 'satisfied', producer: 'system-adapter',
          failureObligationIds: [], authorTaskId: null, authorSessionId: task.sessionId, caseCount: 1, observedFiles: [], evidenceRefs: [], explanation: 'pass' });
        return { ok: true, value: run };
      });
      vi.spyOn(provider.service, 'currentGreenFailureBudget').mockReturnValue({ count: 0, limit: 5, reservedCount: 0 });
      const verifyCompletionSnapshot = vi.fn(async () => true);
      const adapter = vi.spyOn(provider, 'contractExecutionForTool').mockResolvedValue({ run: execute, verifyCompletionSnapshot, dispose: async () => {} } as never);
      f.additional.worktree_dir = f.worktree;
      expect((await f.gate()).outcome).toMatchObject({ ok: false });
      expect(adapter).not.toHaveBeenCalled();
      f.additional.worktree_dir = worktreeDir;
      expect((await f.gate()).outcome).toMatchObject({ kind: 'ready-for-dt', runRefs: [run.id] });
      expect(adapter).toHaveBeenCalledWith(expect.objectContaining({ agentCwd: worktreeDir }));
      expect(execute).toHaveBeenCalledWith(expect.objectContaining({ selectedFiles: ['other.test.ts'], requestId: run.requestId }));
      expect((await f.gate()).outcome.kind).toBe('ready-for-dt');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(verifyCompletionSnapshot).toHaveBeenCalledWith(run);
      verifyCompletionSnapshot.mockResolvedValueOnce(false);
      expect((await f.gate()).outcome.kind).toBe('ready-for-dt');
      expect(execute).toHaveBeenCalledTimes(2);
      const assessment = index.assessments.get('assessment')!;
      index.assessments.set('assessment', { ...assessment, category: 'unknown' });
      expect((await f.gate()).outcome.kind).toBe('ready-for-dt');
      expect(execute).toHaveBeenCalledTimes(3);
      index.assessments.set('assessment', { ...assessment, producer: 'agent-analysis' });
      expect((await f.gate()).outcome.kind).toBe('ready-for-dt');
      expect(execute).toHaveBeenCalledTimes(4);
      index.runs.set(run.id, { ...run, obligationIds: ['different-obligation'] });
      expect((await f.gate()).outcome.kind).toBe('ready-for-dt');
      expect(execute).toHaveBeenCalledTimes(5);
      const dt = f.review();
      const view = resolveRoleContractView(f.state, dt);
      expect(view).toMatchObject({ ok: true, view: { bindings: expect.arrayContaining([
        { name: 'worktreeDir', status: 'bound', value: f.worktree }, { name: 'commitHash', status: 'bound', value: f.baselineSha },
        { name: 'branch', status: 'bound', value: 'feature' },
      ]) } });
    } finally { await f.dispose(); }
  });

  it('checks scope, final guard, review references and tracked dirt in each docs checkout', { timeout: 30_000 }, async () => {
    const f = await multiGateFixture(true);
    try {
      const { provider, index, context, task, state, worktreeDir } = f;
      vi.spyOn(provider.service, 'archiveDeliveryLintEvidence').mockResolvedValue('artifact');
      vi.spyOn(provider.service, 'recordDocsVerification').mockImplementation(async verification => {
        index.docsVerifications.set(verification.id, verification);
        state.events.push({ kind: 'contract/docs-verified', chainId: task.chainId, taskId: task.id, payload: { verification },
          seq: state.events.length + 1, at: 1, author: 'system' });
      });
      const outside = join(worktreeDir, 'README.md');
      writeFileSync(outside, 'only allowed in the primary');
      expect((await f.gate()).outcome).toMatchObject({ code: 'docs-scope-violation', paths: ['README.md'] });
      expect(index.docsVerifications.size).toBe(0);
      unlinkSync(outside);
      const { outcome } = await f.gate();
      if (outcome.kind !== 'ready-for-dt') throw new Error(JSON.stringify(outcome));
      const id = 'docs-verification:' + task.id + ':secondary:' + f.commit;
      expect(index.docsVerifications.get(id)).toMatchObject({ commitHash: f.commit, baseSha: f.baseSha, changedFiles: ['guide.md'] });
      const guard = () => outcome.completionGuard!({ ...context, chainId: task.chainId, runRefs: [] });
      expect(await guard()).toBe(true);
      writeFileSync(outside, 'late change');
      expect(await guard()).toBe(false);
      unlinkSync(outside);
      const dt = f.review();
      const review = resolveReviewDeliveryContext(state, dt, 'dt')!;
      expect(availableReviewReferences(state, dt, review, 'pass')).toMatchObject({ ok: true,
        value: { evidenceRefs: expect.arrayContaining(['docs-verification:secondary', 'docs-verification:item-a']) } });
      expect(await provider.service.verifyReviewInputs(dt)).toBeNull();
      writeFileSync(join(worktreeDir, 'guide.md'), 'dirty');
      expect(await provider.service.verifyReviewInputs(dt)).toMatchObject({ code: 'review-current-input-mismatch' });
      f.additional.commit_hash = f.baselineSha;
      expect(availableReviewReferences(state, dt, review, 'pass')).toMatchObject({ ok: false });
    } finally { await f.dispose(); }
  });
});

describe('KanbanProvider approved branch binding entry points', () => {
  it.each([
    ['explicit base and delivery branches', true],
    ['legacy policy without baseBranch', false],
  ])('docs-only D gate accepts %s', async (_name, explicitBase) => {
    const f = await providerBranchFixture(explicitBase);
    try {
      vi.spyOn(f.provider.service, 'archiveDeliveryLintEvidence').mockResolvedValue('fixture-evidence');
      vi.spyOn(f.provider.service, 'recordDocsVerification').mockResolvedValue(undefined as never);
      const gate = f.provider as unknown as {
        evaluateDocsOnlyGate(task: Task, context: unknown, policy: unknown, plan: unknown): Promise<{ outcome: unknown }>;
      };
      const result = await gate.evaluateDocsOnlyGate(f.task, f.context, f.policy, f.plan);
      expect(result.outcome).toMatchObject({ kind: 'ready-for-dt', runRefs: [] });
    } finally {
      f.snapshot.mockRestore();
      await f.fixture.dispose();
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it.each([
    ['explicit base and delivery branches', true],
    ['legacy policy without baseBranch', false],
  ])('DT review preflight accepts %s', async (_name, explicitBase) => {
    const f = await providerBranchFixture(explicitBase);
    try {
      const reviewer = { ...f.task, id: 'branch-dt', assignee: 'dt' as const, mode: 'review-impl' as const, parents: [f.task.id] };
      expect(await f.provider.service.verifyReviewInputs(reviewer)).toBeNull();
    } finally {
      f.snapshot.mockRestore();
      await f.fixture.dispose();
      rmSync(f.root, { recursive: true, force: true });
    }
  });
});

describe('kanban plugin', () => {
  it('has plugin name and config defaults', () => {
    expect(name).toBe('dsh-swarm');
    expect(cfg.dispatcher.maxRetries).toBe(3);
    expect(cfg.prefixRoutes.plan).toBe('/plan:');
    expect(cfg.wikiVault.baseUrl).toBe(''); // c5887a7：wikiVault.baseUrl 默认置空
  });
  it('apply mounts without throwing', async () => {
    const ctx = new Context();
    apply(ctx, cfg);
    expect(ctx.get('kanban')).toBeDefined();
  });
  it('KanbanProvider 构造 (ctx, config, configProvider)：kb_url base 经 getter 读 effective 配置', () => {
    const ctx = new Context();
    const dir = mkdtempSync(join(tmpdir(), 'kbp-'));
    try {
      const configProvider = new ConfigProvider(ctx, cfg, dir);
      const provider = providerWithInternalExecution(ctx, cfg, configProvider);
      expect(provider.service).toBeDefined();
      // 改 override 后 getter 读到新 effective 配置（热生效语义：值在调用时才取）
      const applyRes = configProvider.applyOverride({ wikiVault: { baseUrl: 'http://hot', pagePrefix: 'projects/' }, roles: { models: {} }, chainFallback: { provider: '', model: '', reasoningEffort: 'high' }, reviewEngine: { mode: 'delegate', managed: { provider: '', model: '' } }, imDelivery: { fallbackBotId: '' } });
      expect(applyRes.ok).toBe(true);
      expect(configProvider.getEffective().wikiVault?.baseUrl).toBe('http://hot');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('KanbanProvider executable contract-v2 D completion gate', () => {
  it('injects the provider artifact store into the DT review completion boundary', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kbp-review-artifacts-')));
    const ctx = new Context();
    const providerCfg = Config({ storageDir: join(root, 'storage') } as KanbanConfig);
    const configProvider = new ConfigProvider(ctx, providerCfg, join(root, 'cfg'));
    const provider = providerWithInternalExecution(ctx, providerCfg, configProvider);
    const artifacts = new MemoryExecutionArtifacts();
    const internals = provider as unknown as {
      service: { hasContractArtifactStore(): boolean };
    };
    provider.setContractArtifactStore(artifacts);
    try {
      expect(internals.service.hasContractArtifactStore()).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('runs the source-bound project test script for RED and GREEN within the adopted pattern selection', { timeout: 60_000 }, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kbp-v2-pattern-')));
    const repo = join(root, 'repo');
    const wt = join(root, 'feature');
    mkdirSync(repo);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', 'tester');
    git(repo, 'config', 'user.email', 'tester@example.invalid');
    mkdirSync(join(repo, 'tests'));
    mkdirSync(join(repo, 'analysis'));
    writeFileSync(join(repo, 'tests', 'a.test.ts'), 'assert(true);\n');
    writeFileSync(join(repo, 'tests', 'b.test.ts'), 'assert(true);\n');
    writeFileSync(join(repo, 'analysis', 'source.md'), 'Approved behavior source\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }));
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'baseline');
    git(repo, 'worktree', 'add', '-b', 'feature/contract', wt);
    const targetBranch = git(repo, 'branch', '--show-current').trim();

    const ctx = new Context();
    const commands: string[] = [];
    ctx.provide('shell' as never, {
      resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
      execute: async (request: { command: string }) => {
        commands.push(request.command);
        return {
          kill: () => true,
          result: async () => ({
            exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
            stdout: { text: 'Tests: 2 passed', truncated: false },
            stderr: { text: '', truncated: false },
          }),
        };
      },
    } as never);
    const providerCfg = contractV2ProviderConfig(join(root, 'storage'));
    const configProvider = new ConfigProvider(ctx, providerCfg, join(root, 'cfg'));
    const provider = providerWithInternalExecution(ctx, providerCfg, configProvider);
    const acceptanceArtifacts = new MemoryExecutionArtifacts();
    provider.setContractArtifactStore(acceptanceArtifacts);
    const svc = provider.service;
    try {
      const f = contractFixture();
      const policyBody = {
        ...f.policy.body,
        repo: { ...f.policy.body.repo, repoDir: realpathSync(repo), commonGitDir: null, baselineSha: git(repo, 'rev-parse', 'HEAD').trim(), targetBranch },
        exactFiles: [],
        verificationRequirements: [f.policy.body.verificationRequirements[0]!],
        runnerConstraints: ['runner=Vitest; source=package.json#scripts.test; command=["npm","test"]'],
        runnerConstraintKinds: ['project-recommendation' as const],
      };
      const policyRef = { ...f.policy.ref, digest: canonicalDigest(policyBody) };
      const policy = { ...f.policy, ref: policyRef, body: policyBody };
      const approval = {
        ...f.index.approvals.get('approval-a')!,
        candidateDigest: policyRef.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: realpathSync(repo) },
      };
      const methodSourceRef = 'package.json#scripts.test';
      const approvedPolicy = { ...policy, sourceRefs: [approval.id, 'package.json', methodSourceRef] };
      const admission = approvedPolicyAdmission(approvedPolicy, approval);
      await persistFixtureAcceptanceDecision(svc, admission.v2Admission, acceptanceArtifacts);
      const chain = await svc.createChain({
        title: 'v2 pattern gate', ownerSessionId: 'owner',
        workspaceDir: realpathSync(repo),
        v2Admission: admission.v2Admission,
        approvedPolicy: admission.approvedPolicy,
      }, 'human');
      const card = await svc.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await svc.addSpecCardAttachment(card.id, {
        name: 'repository', kind: 'file-prefetch', ref: realpathSync(repo),
      }, 'v');
      await svc.approveSpecCard(card.id, 'human');
      const item = {
        ...f.item,
        argv: ['npm', 'test', '--', '{testFiles}'], cwd: '.',
        sourceRefs: ['spec:sc_fixture#testing', 'policy:policy_fixture#targets.story-1', 'analysis/source.md'],
        selection: { kind: 'patterns' as const, values: ['tests/*.test.ts'] },
      };
      const planBody = {
        ...f.plan.body, policyRef, items: [item], constraintEvidence: [{
          constraintIndex: 0, sourceRefs: [methodSourceRef],
          explanation: 'The existing project test script is the classified runner recommendation.',
        }],
        artifactRefs: [], bootstrap: [], dependencies: [],
      };
      const planRef = { ...f.plan.ref, digest: canonicalDigest(planBody) };
      const plan = { ...f.plan, ref: planRef, body: planBody, sourceRefs: ['analysis/source.md'] };
      expect(validatePlan(planBody, policy)).toEqual({ ok: true, value: planBody });
      await svc.appendContractEvent({
        type: 'contract/policy-approved', chainId: chain.id, policy: approvedPolicy, approval,
      }, null);
      const producer = await seedV2TaskFact(svc, {
        chainId: chain.id, id: 'p-lint-trust-fixture', title: 'P', assignee: 'p', mode: 'openspec',
      });
      await svc.appendContractEvent({
        type: 'contract/plan-proposed', chainId: chain.id, plan, producerTaskId: producer.id,
      }, producer.id);
      await svc.appendContractEvent({
        type: 'contract/plan-adopted', chainId: chain.id, planRef,
        expectedPolicyRef: policyRef, expectedPlanRef: null, basisRefs: ['pt-pass'],
        budgetSnapshot: { [item.obligationIds[0]!]: 5 },
        obligationBindings: [{ itemId: item.id, obligationIds: item.obligationIds, basisRefs: ['approved'] }],
      }, null);
      const d = await seedV2TaskFact(svc, {
        chainId: chain.id, id: 'd-lint-trust-fixture', title: 'D', assignee: 'd', mode: 'execute',
        body: `TARGET_REPO=${realpathSync(repo)}`, parents: [producer.id],
      });
      const runtimeTarget = { kind: 'task' as const, chainId: chain.id, taskId: d.id };
      const runtimeRound = await svc.openRuntimeRound(runtimeTarget);
      const runtimeIdentity = await svc.reserveRuntimeAttempt(runtimeTarget, runtimeRound.id);
      await bindFixtureWorktree(svc, runtimeIdentity, wt);
      await svc.activateRuntimeAttempt(runtimeIdentity, 1, 1, 0, new AbortController().signal, {
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      });
      writeFileSync(join(wt, 'analysis', 'source.md'), 'Approved source generation 1\n');
      git(wt, 'add', 'analysis/source.md');
      git(wt, 'commit', '-m', 'commit behavior source');
      const redRunRef = await captureRed(svc, acceptanceArtifacts, d.id, wt, item.id,
        ['tests/a.test.ts', 'tests/b.test.ts'], methodSourceRef);
      const redRecord = svc.snapshotSync().contracts!.runs.get(redRunRef)!;
      const revisionExecution = await createContractProductionExecution({
        service: svc, ctx, artifacts: acceptanceArtifacts, timeoutMs: () => 60_000,
      }, { taskId: d.id, sessionId: d.sessionId, agentCwd: realpathSync(wt), action: 'red-capture' });
      expect(await revisionExecution.verifyRevisionSnapshot(redRecord)).toBe(true);
      writeFileSync(join(wt, 'tests', 'a.test.ts'), 'assert(false);\n');
      expect(await revisionExecution.verifyRevisionSnapshot(redRecord)).toBe(false);
      writeFileSync(join(wt, 'tests', 'a.test.ts'), 'assert(true);\n');
      await revisionExecution.dispose();
      const handoff: Handoff = {
        summary: 'pattern implementation complete',
        metadata: {
          changed_files: ['tests/a.test.ts', 'tests/b.test.ts'],
          commit_hash: git(wt, 'rev-parse', 'HEAD').trim(),
          branch: 'feature/contract', worktree_dir: realpathSync(wt),
          tdd: {
            items: [{ itemId: item.id, selectedFiles: ['tests/a.test.ts', 'tests/b.test.ts'],
              analysisEvidenceRefs: ['tests/a.test.ts# assertion inspected before implementation'], redRunRef,
              methodSourceRef }],
          },
        },
        completedAt: Date.now(),
      };

      const done = await svc.completeTask(d.id, handoff, 'd', { boundTaskId: d.id });

      expect(done.status).toBe('done');
      expect(commands).toHaveLength(1);
      expect(commands[0]).toBe("'npm' 'run' 'test' '--' 'tests/a.test.ts' 'tests/b.test.ts'");
      const state = svc.snapshotSync();
      const requested = state.events.find(event => event.kind === 'contract/run-requested'
        && (event.payload.request as { request?: { origin?: string } })?.request?.origin === 'd-gate');
      expect(requested?.payload.request).toMatchObject({
        request: { selectedFiles: ['tests/a.test.ts', 'tests/b.test.ts'], methodSourceRef },
      });
      const redRun = [...state.contracts!.runs.values()].find(run => run.taskId === d.id && run.origin === 'red-capture')!;
      expect(state.contracts!.pendingRuns.get(redRun.requestId)?.request.request.methodSourceRef).toBe(methodSourceRef);
      const inspectTool = buildContractTools({
        kanban: svc, getCaller: () => ({ actor: 'd', boundTaskId: d.id }),
      }).find(tool => (tool as { name?: string }).name === 'kanban_get_execution_contract')!;
      const inspected = await (inspectTool as { execute(args: unknown, exec: unknown): Promise<unknown> }).execute({}, {
        agent: { session: { header: { id: d.sessionId } } }, signal: new AbortController().signal,
      }) as { runs: Array<Record<string, unknown>> };
      expect(inspected.runs.filter(run => run['origin'] === 'd-gate')).toContainEqual(expect.objectContaining({
        methodSourceRef, actualRunner: 'vitest', argv: ['npm', 'run', 'test', '--', 'tests/a.test.ts', 'tests/b.test.ts'],
      }));
      const greenRun = [...state.contracts!.runs.values()].find(run => run.taskId === d.id && run.origin === 'd-gate')!;
      for (const codeState of [greenRun.before, greenRun.after]) {
        const inputs = await Promise.all(codeState.inputs.map(input => acceptanceArtifacts.readJson(input)));
        expect(inputs).toContainEqual(expect.objectContaining({ sourceRef: 'package.json', base64: expect.any(String) }));
      }

      const dt = await seedV2TaskFact(svc, {
        chainId: chain.id, id: 'dt-project-method-review', title: 'DT', assignee: 'dt', mode: 'review-impl',
        parents: [d.id],
      });
      await svc.claimTask(dt.id, 'system');
      const dtView = resolveRoleContractView(svc.snapshotSync(), dt);
      expect(dtView.ok).toBe(true);
      if (!dtView.ok) throw new Error(`DT contract view unavailable: ${dtView.code}`);
      const dtPrompt = renderRoleContract(dtView.view);
      expect(dtPrompt).toContain(`methodSourceRef=${methodSourceRef}`);
      expect(dtPrompt).toContain('actualRunner=vitest');
      expect(dtPrompt).toContain('argv=["npm","run","test","--","tests/a.test.ts","tests/b.test.ts"]');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not invoke the sixth automatic GREEN after five admitted failures and a manual unblock', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kbp-v2-budget-')));
    const ctx = new Context();
    const providerCfg = contractV2ProviderConfig(join(root, 'storage'));
    const configProvider = new ConfigProvider(ctx, providerCfg, join(root, 'cfg'));
    ctx.provide('shell' as never, {
      resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
      execute: async () => { throw new Error('sixth execution must not start'); },
    } as never);
    const provider = providerWithInternalExecution(ctx, providerCfg, configProvider);
    const acceptanceArtifacts = new MemoryExecutionArtifacts();
    provider.setContractArtifactStore(acceptanceArtifacts);
    const svc = provider.service;
    try {
      const original = contractFixture();
      const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
      git(original.tempDir, 'init', '-b', 'main');
      git(original.tempDir, 'config', 'user.name', 'tester');
      git(original.tempDir, 'config', 'user.email', 'tester@example.invalid');
      mkdirSync(join(original.tempDir, 'tests'));
      writeFileSync(join(original.tempDir, 'tests', 'a.test.ts'), 'throw new Error("red");\n');
      git(original.tempDir, 'add', '.');
      git(original.tempDir, 'commit', '-m', 'baseline');
      const baselineSha = git(original.tempDir, 'rev-parse', 'HEAD');
      const worktree = join(root, 'feature');
      git(original.tempDir, 'worktree', 'add', '-b', 'feature/contract', worktree);
      const policyBody = { ...original.policy.body, repo: {
        ...original.policy.body.repo, baselineSha, targetBranch: 'main',
      } };
      const policyRef = { ...original.policy.ref, digest: canonicalDigest(policyBody) };
      const policy = { ...original.policy, ref: policyRef, body: policyBody };
      const planBody = { ...original.plan.body, policyRef };
      const plan = { ...original.plan, body: planBody, ref: { ...original.plan.ref, digest: canonicalDigest(planBody) } };
      const code = { ...original.code, repo: policyBody.repo, worktreeDir: realpathSync(worktree), branch: 'feature/contract', headSha: baselineSha };
      const run = { ...original.run, policyRef, planRef: plan.ref, cwd: code.worktreeDir, before: code, after: code };
      const f = { ...original, policy, plan, code, run };
      const approval = {
        ...f.index.approvals.get('approval-a')!, candidateDigest: policyRef.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: f.tempDir },
      };
      const admission = approvedPolicyAdmission(policy, approval);
      await persistFixtureAcceptanceDecision(svc, admission.v2Admission, acceptanceArtifacts);
      const chain = await svc.createChain({
        title: 'budget gate', ownerSessionId: 'owner',
        workspaceDir: policy.body.repo.repoDir,
        v2Admission: admission.v2Admission,
        approvedPolicy: admission.approvedPolicy,
      }, 'human');
      const specCard = await svc.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
      }, 'human');
      await svc.approveSpecCard(specCard.id, 'human');
      const task = await createGateFixtureTask(svc, {
        chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute',
      }, 'v');

      const obligationId = f.item.obligationIds[0]!;
      const redRunId = 'run-budget-red';
      const redRequestId = 'request-budget-red';
      const redRequest = {
        request: {
          requestId: redRequestId, chainId: chain.id, taskId: task.id,
          itemId: f.item.id, origin: 'red-capture' as const,
          expectedPolicyRef: f.policy.ref, expectedPlanRef: f.plan.ref,
          selectedFiles: f.item.selection.values,
        },
        argv: f.run.argv, cwd: f.run.cwd, command: 'npm test',
        sourceArtifacts: [], selectedFiles: f.item.selection.values,
        environmentRef: f.run.stdout,
      };
      const producer = await createGateFixtureTask(svc, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      }, 'v');
      await svc.appendContractEvent({
        type: 'contract/policy-approved',
        chainId: chain.id,
        policy,
        approval,
      }, null);
      await svc.appendContractEvent({
        type: 'contract/plan-proposed', chainId: chain.id, plan: f.plan, producerTaskId: producer.id,
      }, producer.id);
      await svc.appendContractEvent({
        type: 'contract/plan-adopted',
        chainId: chain.id,
        planRef: f.plan.ref,
        expectedPolicyRef: f.policy.ref,
        expectedPlanRef: null,
        basisRefs: ['pt-pass'],
        budgetSnapshot: { [obligationId]: 5 },
        obligationBindings: [{
          itemId: f.item.id, obligationIds: f.item.obligationIds, basisRefs: ['pt-pass'],
        }],
      }, null);
      expect(svc.snapshotSync().chains.get(chain.id)?.status).toBe('executing');
      const runtimeTarget = { kind: 'task' as const, chainId: chain.id, taskId: task.id };
      const runtimeRound = await svc.openRuntimeRound(runtimeTarget);
      const runtimeIdentity = await svc.reserveRuntimeAttempt(runtimeTarget, runtimeRound.id);
      await bindFixtureWorktree(svc, runtimeIdentity, worktree);
      await svc.activateRuntimeAttempt(runtimeIdentity, 1, 1, 0, new AbortController().signal, {
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      });
      await svc.appendContractEvent({
        type: 'contract/run-requested', chainId: chain.id,
        request: redRequest, before: f.code, requestedAt: 0, effectiveTimeoutMs: 1000,
      }, task.id);
      const redPending = svc.snapshotSync().contracts!.pendingRuns.get(redRequestId)!;
      await svc.appendContractEvent({
        type: 'contract/run-checkpoint', chainId: chain.id,
        pending: { ...redPending, state: 'running' },
      }, task.id);
      await svc.appendContractEvent({
        type: 'contract/run-recorded', chainId: chain.id,
        run: {
          ...f.run, id: redRunId, requestId: redRequestId,
          chainId: chain.id, taskId: task.id, sessionId: task.sessionId,
          origin: 'red-capture', process: { ...f.run.process, exitCode: 1 },
          startedAt: 0, endedAt: 1,
        },
      }, task.id);
      await svc.appendContractEvent({
        type: 'contract/run-assessed', chainId: chain.id,
        assessment: {
          id: 'assessment-budget-red', runId: redRunId, category: 'expected-red',
          producer: 'system-adapter', failureObligationIds: [], authorTaskId: null,
          authorSessionId: task.sessionId, caseCount: 1,
          observedFiles: f.item.selection.values, evidenceRefs: [],
          explanation: 'The assertion failed before implementation.',
        },
      }, null);
      for (let index = 0; index < 5; index++) {
        const runId = `run-${index + 1}`;
        const requestId = `request-${index + 1}`;
        const assessmentId = `assessment-${index + 1}`;
        const selectedFiles = [...f.item.selection.values];
        const run = {
          ...f.run,
          id: runId,
          requestId,
          chainId: chain.id,
          taskId: task.id,
          sessionId: task.sessionId,
          process: { ...f.run.process, exitCode: 1 },
          startedAt: index + 2,
          endedAt: index + 3,
        };
        const resolved = {
          request: {
            requestId,
            chainId: chain.id,
            taskId: task.id,
            itemId: f.item.id,
            origin: 'd-gate' as const,
            expectedPolicyRef: f.policy.ref,
            expectedPlanRef: f.plan.ref,
            selectedFiles,
          },
          argv: f.run.argv,
          cwd: f.run.cwd,
          command: 'npm test',
          sourceArtifacts: [],
          selectedFiles,
          environmentRef: f.run.stdout,
        };
        await svc.appendContractEvent({
          type: 'contract/run-requested',
          chainId: chain.id,
          request: resolved,
          before: f.code,
          requestedAt: index + 1,
          effectiveTimeoutMs: 1000,
        }, task.id);
        await svc.appendContractEvent({
          type: 'contract/run-checkpoint',
          chainId: chain.id,
          pending: {
            request: resolved,
          before: run.before,
            requestedAt: index + 1,
            effectiveTimeoutMs: 1000,
            state: 'running',
          },
        }, task.id);
        await svc.appendContractEvent({
          type: 'contract/run-recorded', chainId: chain.id, run,
        }, task.id);
        const assessment = {
          id: assessmentId,
          runId,
          category: 'true-test-failure' as const,
          producer: 'system-adapter' as const,
          failureObligationIds: [obligationId],
          authorTaskId: null,
          authorSessionId: task.sessionId,
          caseCount: 1,
          observedFiles: selectedFiles,
          evidenceRefs: [{ id: `evidence-${index + 1}`, artifact: run.stdout }],
          explanation: `Persisted true GREEN failure ${index + 1}`,
        };
        await svc.appendContractEvent({
          type: 'contract/run-assessed', chainId: chain.id, assessment,
        }, null);
        await svc.appendContractEvent({
          type: 'contract/failure-ledger-recorded',
          chainId: chain.id,
          entry: {
            id: `debit-${index + 1}`,
            chainId: chain.id,
            obligationId,
            runId,
            action: 'debit',
            debitId: null,
            assessmentId,
            basisRefs: [`evidence-${index + 1}`],
            correctionApprovalId: null,
          },
        }, task.id);
      }
      const contracts = svc.snapshotSync().contracts!;
      expect(countTrueGreenFailures(
        [...contracts.failureLedger.values()], chain.id, obligationId,
      )).toBe(5);
      expect(contracts.budgetLimits.get(`${chain.id}:${obligationId}`)).toBe(5);
      expect(resolveContract(contracts, chain.id)).toMatchObject({ ok: true });
      let executionCalls = 0;
      Object.defineProperty(provider, 'contractExecutionForTool', {
        configurable: true,
        value: async () => {
          executionCalls += 1;
          return {
            async run() {
              return { ok: false as const, kind: 'technical-fault' as const, code: 'unexpected-execution', paths: [], evidenceRefs: [], nextAction: 'No run expected' };
            },
            async dispose() {},
          };
        },
      });
      await expect((provider as unknown as {
        evaluateGateV2(task: unknown, context: unknown): Promise<unknown>;
      }).evaluateGateV2(task, {
        protocol: 2,
        taskId: task.id,
        taskChainId: chain.id,
        sessionId: task.sessionId,
        policyRef: f.policy.ref,
        planRef: f.plan.ref,
        worktreeDir: realpathSync(worktree),
        branch: 'feature/contract',
        commitHash: baselineSha,
        selectedFiles: ['tests/a.test.ts'],
      })).resolves.toMatchObject({
        outcome: { ok: false, kind: 'needs-approval', code: 'green-failure-budget-exhausted' },
        run: null,
      });
      expect(executionCalls).toBe(0);
      const beforeCompletion = svc.snapshotSync();
      expect(beforeCompletion.tasks.get(task.id)?.status).toBe('running');
      expect(beforeCompletion.events.filter(event => event.taskId === task.id
        && event.kind === 'task/gate-passed')).toHaveLength(0);
      const handoff: Handoff = {
        summary: 'retry after manual unblock',
        metadata: {
          changed_files: ['tests/a.test.ts'],
          commit_hash: 'd'.repeat(40),
          branch: f.code.branch,
          worktree_dir: f.code.worktreeDir,
          tdd: { items: [{ itemId: f.item.id, selectedFiles: f.item.selection.values,
            analysisEvidenceRefs: ['tests/a.test.ts# assertion inspected before implementation'],
            redRunRef: redRunId }] },
        },
        completedAt: Date.now(),
      };

      await expect(svc.completeTask(task.id, handoff, 'd', { boundTaskId: task.id }))
        .rejects.toThrow(/green-failure-budget-exhausted/);

      expect(executionCalls).toBe(0);
      const state = svc.snapshotSync();
      expect(state.tasks.get(task.id)?.status).toBe('interrupted');
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/blocked')).toHaveLength(0);
      expect([...state.runtime.interruptions.values()]).toMatchObject([{ code: 'green-limit', category: 'real-quality-failure' }]);
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/completed')).toHaveLength(0);
      expect(state.events.filter(event => event.taskId === task.id
        && event.kind === 'task/gate-passed')).toHaveLength(0);
      expect(state.contracts?.failureLedger.size).toBe(5);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('admits a fifth real adapter assertion failure and blocks D before a sixth automatic GREEN', { timeout: 60_000 }, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kbp-v2-real-budget-')));
    const repo = join(root, 'repo');
    const wt = join(root, 'feature');
    mkdirSync(repo);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', 'tester');
    git(repo, 'config', 'user.email', 'tester@example.invalid');
    mkdirSync(join(repo, 'tests'));
    mkdirSync(join(repo, 'analysis'));
    writeFileSync(join(repo, 'tests', 'a.test.ts'), 'throw new Error("red");\n');
    writeFileSync(join(repo, 'analysis', 'source.md'), 'Approved source\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'baseline');
    git(repo, 'worktree', 'add', '-b', 'feature/contract', wt);
    const targetBranch = git(repo, 'branch', '--show-current').trim();

    const ctx = new Context();
    let shellCalls = 0;
    ctx.provide('shell' as never, {
      resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
      execute: async () => {
        shellCalls += 1;
        return {
          kill: () => true,
          result: async () => ({
            exitCode: 1, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
            stdout: {
              text: 'FAIL tests/a.test.ts\nAssertionError: expected true to equal false\nTests: 1 failed',
              truncated: false,
            },
            stderr: { text: '', truncated: false },
          }),
        };
      },
    } as never);
    const providerCfg = contractV2ProviderConfig(join(root, 'storage'));
    const configProvider = new ConfigProvider(ctx, providerCfg, join(root, 'cfg'));
    const provider = providerWithInternalExecution(ctx, providerCfg, configProvider);
    const acceptanceArtifacts = new MemoryExecutionArtifacts();
    provider.setContractArtifactStore(acceptanceArtifacts);
    const svc = provider.service;
    try {
      const f = contractFixture();
      const policyBody = {
        ...f.policy.body,
        repo: { ...f.policy.body.repo, repoDir: realpathSync(repo), commonGitDir: null, baselineSha: git(repo, 'rev-parse', 'HEAD').trim(), targetBranch },
        exactFiles: [], verificationRequirements: [f.policy.body.verificationRequirements[0]!],
        runnerConstraints: [],
      };
      const policyRef = { ...f.policy.ref, digest: canonicalDigest(policyBody) };
      const policy = { ...f.policy, ref: policyRef, body: policyBody };
      const approval = {
        ...f.index.approvals.get('approval-a')!,
        candidateDigest: policyRef.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: realpathSync(repo) },
      };
      const admission = approvedPolicyAdmission(policy, approval);
      await persistFixtureAcceptanceDecision(svc, admission.v2Admission, acceptanceArtifacts);
      const chain = await svc.createChain({
        title: 'v2 real failure budget', ownerSessionId: 'owner',
        workspaceDir: realpathSync(repo),
        v2Admission: admission.v2Admission,
        approvedPolicy: admission.approvedPolicy,
      }, 'human');
      const card = await svc.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await svc.addSpecCardAttachment(card.id, {
        name: 'repository', kind: 'file-prefetch', ref: realpathSync(repo),
      }, 'v');
      await svc.approveSpecCard(card.id, 'human');
      const item = {
        ...f.item, argv: ['npm', 'test'], cwd: '.', sourceRefs: ['analysis/source.md'],
        selection: { kind: 'files' as const, values: ['tests/a.test.ts'] },
      };
      const planBody = {
        ...f.plan.body, policyRef, items: [item], constraintEvidence: [],
        artifactRefs: [], bootstrap: [], dependencies: [],
      };
      const planRef = { ...f.plan.ref, digest: canonicalDigest(planBody) };
      const plan = { ...f.plan, ref: planRef, body: planBody, sourceRefs: ['analysis/source.md'] };
      await svc.appendContractEvent({
        type: 'contract/policy-approved', chainId: chain.id, policy, approval,
      }, null);
      const producer = await createGateFixtureTask(svc, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      }, 'v');
      await svc.appendContractEvent({
        type: 'contract/plan-proposed', chainId: chain.id, plan, producerTaskId: producer.id,
      }, producer.id);
      await svc.appendContractEvent({
        type: 'contract/plan-adopted', chainId: chain.id, planRef,
        expectedPolicyRef: policyRef, expectedPlanRef: null, basisRefs: ['pt-pass'],
        budgetSnapshot: { [item.obligationIds[0]!]: 5 },
        obligationBindings: [{ itemId: item.id, obligationIds: item.obligationIds, basisRefs: ['approved'] }],
      }, null);
      const d = await createGateFixtureTask(svc, {
        chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute',
        body: `TARGET_REPO=${realpathSync(repo)}`, parents: [producer.id],
      }, 'v');
      const runtimeTarget = { kind: 'task' as const, chainId: chain.id, taskId: d.id };
      const runtimeRound = await svc.openRuntimeRound(runtimeTarget);
      const runtimeIdentity = await svc.reserveRuntimeAttempt(runtimeTarget, runtimeRound.id);
      await bindFixtureWorktree(svc, runtimeIdentity, wt);
      await svc.activateRuntimeAttempt(runtimeIdentity, 1, 1, 0, new AbortController().signal, {
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      });
      const redRunRef = await captureRed(svc, acceptanceArtifacts, d.id, wt, item.id, item.selection.values);
      const handoff = (): Handoff => ({
        summary: 'real assertion failure',
        metadata: {
          changed_files: ['analysis/policy.txt'],
          commit_hash: git(wt, 'rev-parse', 'HEAD').trim(),
          branch: 'feature/contract', worktree_dir: realpathSync(wt),
          tdd: {
            items: [{ itemId: item.id, selectedFiles: ['tests/a.test.ts'], redRunRef,
              analysisEvidenceRefs: ['tests/a.test.ts# assertion inspected before implementation'] }],
          },
        },
        completedAt: Date.now(),
      });

      for (let attempt = 0; attempt < 5; attempt++) {
        await expect(svc.completeTask(d.id, handoff(), 'd', { boundTaskId: d.id }))
          .rejects.toThrow();
      }

      const state = svc.snapshotSync();
      expect(shellCalls).toBe(5);
      expect(state.tasks.get(d.id)?.status).toBe('interrupted');
      expect(state.events.filter(event => event.taskId === d.id && event.kind === 'task/blocked')).toHaveLength(0);
      expect([...state.runtime.interruptions.values()]).toMatchObject([{ code: 'green-limit', category: 'real-quality-failure' }]);
      expect(countTrueGreenFailures(
        [...(state.contracts?.failureLedger.values() ?? [])], chain.id, item.obligationIds[0]!,
      )).toBe(5);
      expect([...(state.contracts?.assessments.values() ?? [])]
        .filter(assessment => assessment.category === 'true-test-failure')).toHaveLength(5);
      expect(state.events.filter(event => event.taskId === d.id && event.kind === 'task/completed'))
        .toHaveLength(0);

      await expect(svc.completeTask(d.id, handoff(), 'd', { boundTaskId: d.id }))
        .rejects.toThrow(/interrupted|running/);
      expect(shellCalls).toBe(5);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('accepts a docs-only delivery whose change stays inside the approved files', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kbp-v2-docs-only-')));
    const repo = join(root, 'repo');
    const worktree = join(root, 'feature');
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    git('init', '-b', 'main');
    git('config', 'user.name', 'tester');
    git('config', 'user.email', 'tester@example.invalid');
    writeFileSync(join(repo, 'README.md'), '# Project\n');
    git('add', '.');
    git('commit', '-m', 'baseline');
    const baselineSha = git('rev-parse', 'HEAD').trim();
    git('worktree', 'add', '-b', 'feature', worktree);
    const ctx = new Context();
    const config = contractV2ProviderConfig(join(root, 'storage'));
    const provider = providerWithInternalExecution(ctx, config, new ConfigProvider(ctx, config, join(root, 'cfg')));
    const fixture = contractFixture();
    const docsArtifacts = new MemoryExecutionArtifacts();
    provider.setContractArtifactStore(docsArtifacts);
    const body = {
      ...fixture.policy.body,
      repo: { ...fixture.policy.body.repo, repoDir: repo, targetBranch: 'main', baselineSha },
      exactFiles: ['README.md'],
      targets: [{ id: 'target-a', text: 'Append the badge line', mandatory: true }],
      verificationRequirements: [{ targetId: 'target-a', layer: 'documentation', method: 'docs-only' as const, gapId: null }],
      runnerConstraints: [],
    };
    const ref = { ...fixture.policy.ref, digest: canonicalDigest(body) };
    const approval = { ...fixture.index.approvals.get('approval-a')!, candidateDigest: ref.digest,
      context: { kind: 'planning' as const, sessionId: 'owner', repoDir: repo } };
    const policy = { ...fixture.policy, ref, body, sourceRefs: [approval.id] };
    const admission = approvedPolicyAdmission(policy, approval);
    await persistFixtureAcceptanceDecision(provider.service, admission.v2Admission, docsArtifacts);
    try {
      const item = {
        ...fixture.item, method: 'docs-only' as const, layer: 'documentation',
        runner: null, argv: [], sourceRefs: ['spec_card:readme'],
        selection: { kind: 'files' as const, values: ['README.md'] },
        expectedAssertions: ['README ends with the badge line'], evidenceRequirements: ['Diff shows one added line'],
      };
      const planBody = { ...fixture.plan.body, policyRef: ref, items: [item], constraintEvidence: [] };
      const planRef = { ...fixture.plan.ref, digest: canonicalDigest(planBody) };
      const chain = await provider.service.createChain({
        title: 'docs only', ownerSessionId: 'owner', workspaceDir: repo, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
      }, 'human');
      await provider.service.appendContractEvent({ type: 'contract/policy-approved', chainId: chain.id, policy, approval }, null);
      const producer = await seedV2TaskFact(provider.service, {
        chainId: chain.id, id: 'docs-only-p', title: 'P', assignee: 'p', mode: 'openspec',
      });
      await provider.service.appendContractEvent({
        type: 'contract/plan-proposed', chainId: chain.id,
        plan: { ...fixture.plan, ref: planRef, body: planBody, sourceRefs: ['spec_card:readme'] },
        producerTaskId: producer.id,
      }, producer.id);
      await provider.service.appendContractEvent({
        type: 'contract/plan-adopted', chainId: chain.id, planRef,
        expectedPolicyRef: ref, expectedPlanRef: null, basisRefs: ['pt-pass'],
        budgetSnapshot: Object.fromEntries(item.obligationIds.map(id => [id, 5])),
        obligationBindings: [{ itemId: item.id, obligationIds: item.obligationIds, basisRefs: ['approved'] }],
      }, null);
      const task = await bindLintFixtureTask(provider.service, chain.id, worktree);
      await provider.service.claimTask(task.id, 'system');
      const scope = { taskId: task.id, taskChainId: chain.id, sessionId: task.sessionId,
        worktreeDir: worktree, commitHash: '', branch: 'feature', policyRef: ref, planRef };
      writeFileSync(join(worktree, 'README.md'), '# Project\n\n![badge](https://example.invalid/badge.svg) (powered by dsh)\n');
      execFileSync('git', ['-C', worktree, 'add', 'README.md']);
      execFileSync('git', ['-C', worktree, 'commit', '-m', 'docs: add badge']);
      scope.commitHash = execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      const gate = provider as unknown as {
        evaluateGateV2(task: Task, context: unknown): Promise<{
          run: unknown;
          outcome: { kind?: string; code?: string; runRefs?: readonly string[]; docsVerificationIds?: readonly string[] };
        }>;
      };
      const accepted = await gate.evaluateGateV2(task, {
        protocol: 2,
        ...scope, selectedFiles: ['README.md'],
      });
      expect(accepted.outcome).toMatchObject({ kind: 'ready-for-dt', runRefs: [] });
      expect(accepted.outcome.docsVerificationIds).toHaveLength(1);
      expect(provider.service.snapshotSync().contracts?.docsVerifications.size).toBe(1);

      // An external file inserted after the anchor was bound must enter the
      // trusted changed-file scope rather than being ignored as pre-existing.
      writeFileSync(join(worktree, 'external-new.ts'), 'inserted after anchor\n');
      const untrackedOutOfScope = await gate.evaluateGateV2(task, {
        protocol: 2, ...scope, selectedFiles: ['README.md'],
      });
      expect(untrackedOutOfScope.outcome).toMatchObject({
        ok: false, kind: 'correctable', code: 'docs-scope-violation',
      });
      unlinkSync(join(worktree, 'external-new.ts'));

      const state = provider.service.snapshotSync();
      state.tasks.set(task.id, { ...state.tasks.get(task.id)!, status: 'done', body: `TARGET_REPO=${repo}` });
      state.chains.set(chain.id, { ...state.chains.get(chain.id)!, specCardId: 'docs-spec' });
      state.specCards.set('docs-spec', { id: 'docs-spec', chainId: chain.id, status: 'approved',
        attachments: [{ name: 'repository', kind: 'file-prefetch', ref: repo }] } as never);
      state.handoffs.set(task.id, { summary: 'delivered', completedAt: Date.now(), metadata: {
        commit_hash: scope.commitHash, worktree_dir: worktree, branch: 'feature',
      } });
      const reviewer = { ...task, id: 'docs-review', assignee: 'dt' as const,
        mode: 'review-impl' as const, parents: [task.id] };
      const snapshot = mockSnapshot(provider.service, state);
      expect(await provider.service.verifyReviewInputs(reviewer)).toBeNull();
      writeFileSync(join(worktree, 'untracked.txt'), 'uncommitted');
      expect(await provider.service.verifyReviewInputs(reviewer)).toBeNull();
      unlinkSync(join(worktree, 'untracked.txt'));
      snapshot.mockRestore();

      writeFileSync(join(worktree, 'src.ts'), 'export const leaked = true;\n');
      execFileSync('git', ['-C', worktree, 'add', 'src.ts']);
      execFileSync('git', ['-C', worktree, 'commit', '-m', 'out of scope']);
      const outOfScope = await gate.evaluateGateV2(task, {
        protocol: 2,
        ...scope, commitHash: execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        selectedFiles: ['README.md'],
      });
      expect(outOfScope.outcome).toMatchObject({ ok: false, kind: 'correctable', code: 'docs-scope-violation' });
    } finally {
      await fixture.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('completion guard keeps the union docs-only scope for mixed selection kinds', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kbp-v2-docs-mixed-')));
    const repo = join(root, 'repo');
    const worktree = join(root, 'feature');
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    git('init', '-b', 'main');
    git('config', 'user.name', 'tester');
    git('config', 'user.email', 'tester@example.invalid');
    writeFileSync(join(repo, 'README.md'), '# Project\n');
    git('add', '.');
    git('commit', '-m', 'baseline');
    const baselineSha = git('rev-parse', 'HEAD').trim();
    git('worktree', 'add', '-b', 'feature', worktree);
    const ctx = new Context();
    const config = contractV2ProviderConfig(join(root, 'storage'));
    const provider = providerWithInternalExecution(ctx, config, new ConfigProvider(ctx, config, join(root, 'cfg')));
    const fixture = contractFixture();
    const artifacts = new MemoryExecutionArtifacts();
    provider.setContractArtifactStore(artifacts);
    const body = {
      ...fixture.policy.body,
      repo: { ...fixture.policy.body.repo, repoDir: repo, targetBranch: 'main', baselineSha },
      exactFiles: ['README.md'],
      targets: [{ id: 'target-a', text: 'Append the badge line', mandatory: true }],
      verificationRequirements: [{ targetId: 'target-a', layer: 'documentation', method: 'docs-only' as const, gapId: null }],
      runnerConstraints: [],
    };
    const ref = { ...fixture.policy.ref, digest: canonicalDigest(body) };
    const approval = { ...fixture.index.approvals.get('approval-a')!, candidateDigest: ref.digest,
      context: { kind: 'planning' as const, sessionId: 'owner', repoDir: repo } };
    const policy = { ...fixture.policy, ref, body, sourceRefs: [approval.id] };
    const admission = approvedPolicyAdmission(policy, approval);
    await persistFixtureAcceptanceDecision(provider.service, admission.v2Admission, artifacts);
    try {
      const makeItem = (id: string, selection: { kind: 'files' | 'discovery'; values: readonly string[] }) => ({
        ...fixture.item, id, method: 'docs-only' as const, layer: 'documentation',
        runner: null, argv: [], sourceRefs: ['spec_card:readme'], selection,
        expectedAssertions: ['README ends with the badge line'], evidenceRequirements: ['Diff shows one added line'],
      });
      const planBody = { ...fixture.plan.body, policyRef: ref, constraintEvidence: [], items: [
        makeItem('ep-1', { kind: 'files', values: ['README.md'] }),
        makeItem('ep-2', { kind: 'discovery', values: [] }),
        makeItem('ep-3', { kind: 'files', values: ['package.json', '.npmrc'] }),
      ] };
      const planRef = { ...fixture.plan.ref, digest: canonicalDigest(planBody) };
      const chain = await provider.service.createChain({
        title: 'docs only mixed scope', ownerSessionId: 'owner', workspaceDir: repo, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
      }, 'human');
      await provider.service.appendContractEvent({ type: 'contract/policy-approved', chainId: chain.id, policy, approval }, null);
      const producer = await seedV2TaskFact(provider.service, {
        chainId: chain.id, id: 'docs-mixed-p', title: 'P', assignee: 'p', mode: 'openspec',
      });
      await provider.service.appendContractEvent({
        type: 'contract/plan-proposed', chainId: chain.id,
        plan: { ...fixture.plan, ref: planRef, body: planBody, sourceRefs: ['spec_card:readme'] },
        producerTaskId: producer.id,
      }, producer.id);
      await provider.service.appendContractEvent({
        type: 'contract/plan-adopted', chainId: chain.id, planRef,
        expectedPolicyRef: ref, expectedPlanRef: null, basisRefs: ['pt-pass'],
        budgetSnapshot: Object.fromEntries(planBody.items.flatMap(item => item.obligationIds).map(id => [id, 5])),
        obligationBindings: planBody.items.map(item => ({ itemId: item.id, obligationIds: item.obligationIds, basisRefs: ['approved'] })),
      }, null);
      const task = await bindLintFixtureTask(provider.service, chain.id, worktree);
      await provider.service.claimTask(task.id, 'system');
      const scope = { taskId: task.id, taskChainId: chain.id, sessionId: task.sessionId,
        worktreeDir: worktree, commitHash: '', branch: 'feature', policyRef: ref, planRef };
      writeFileSync(join(worktree, 'README.md'), '# Project\n\n![badge](https://example.invalid/badge.svg) (powered by dsh)\n');
      execFileSync('git', ['-C', worktree, 'add', 'README.md']);
      execFileSync('git', ['-C', worktree, 'commit', '-m', 'docs: add badge']);
      scope.commitHash = execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      const gate = provider as unknown as {
        evaluateGateV2(task: Task, context: unknown): Promise<{ outcome: {
          docsVerificationIds?: readonly string[]; completionGuard?: (input: unknown) => Promise<boolean>;
        } }>;
      };
      const accepted = await gate.evaluateGateV2(task, {
        protocol: 2,
        ...scope, selectedFiles: ['README.md'],
      });
      expect(accepted.outcome.docsVerificationIds).toHaveLength(3);
      expect(accepted.outcome.completionGuard).toBeDefined();
      await expect(accepted.outcome.completionGuard!({
        chainId: chain.id, taskId: task.id, worktreeDir: worktree, branch: 'feature',
        commitHash: scope.commitHash, policyRef: ref, planRef, runRefs: [],
      })).resolves.toBe(true);
    } finally {
      await fixture.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it.each([false, true, 'failed'] as const)('reports and enforces bound system GREEN evidence (explicit=%s)', async explicit => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kbp-v2-gate-')));
    const repo = join(root, 'repo');
    const wt = join(root, 'feature');
    mkdirSync(repo);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', 'tester');
    git(repo, 'config', 'user.email', 'tester@example.invalid');
    mkdirSync(join(repo, 'tests'));
    writeFileSync(join(repo, 'tests', 'a.test.ts'), 'throw new Error("red");\n');
    mkdirSync(join(repo, 'analysis'));
    writeFileSync(join(repo, 'analysis', 'source.md'), 'Approved behavior source\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'baseline');
    git(repo, 'worktree', 'add', '-b', 'feature/contract', wt);
    const targetBranch = git(repo, 'branch', '--show-current').trim();

    const ctx = new Context();
    let shellCalls = 0;
    ctx.provide('shell' as never, {
      resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
      execute: async () => {
        shellCalls += 1;
        return {
          kill: () => true,
          result: async () => ({
            exitCode: explicit === 'failed' ? 1 : 0, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
            stdout: { text: explicit === 'failed' ? 'Tests  2 failed | 18 passed (20)' : 'Tests: 1 passed', truncated: false },
            stderr: { text: explicit === 'failed' ? ' FAIL  tests/a.test.ts > private-output-marker\nAssertionError: expected private-output-marker to be true\n ❯ tests/a.test.ts:4:12\n' : '', truncated: false },
          }),
        };
      },
    } as never);
    const providerCfg = contractV2ProviderConfig(join(root, 'storage'));
    const configProvider = new ConfigProvider(ctx, providerCfg, join(root, 'cfg'));
    const provider = explicit ? new KanbanProvider(ctx, providerCfg, configProvider) : providerWithInternalExecution(ctx, providerCfg, configProvider);
    const acceptanceArtifacts = new MemoryExecutionArtifacts();
    provider.setContractArtifactStore(acceptanceArtifacts);
    const svc = provider.service;
    try {
      const f = contractFixture();
      const policyBody = {
        ...f.policy.body,
        repo: { ...f.policy.body.repo, repoDir: realpathSync(repo), commonGitDir: null, baselineSha: git(repo, 'rev-parse', 'HEAD').trim(), targetBranch },
        exactFiles: [],
        verificationRequirements: [f.policy.body.verificationRequirements[0]!],
        runnerConstraints: [],
      };
      const policyRef = { ...f.policy.ref, digest: canonicalDigest(policyBody) };
      const policy = { ...f.policy, ref: policyRef, body: policyBody };
      const approval = {
        ...f.index.approvals.get('approval-a')!,
        candidateDigest: policyRef.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: realpathSync(repo) },
      };
      const approvedPolicy = { ...policy, sourceRefs: [approval.id], ref: policyRef };
      const admission = approvedPolicyAdmission(approvedPolicy, approval);
      await persistFixtureAcceptanceDecision(svc, admission.v2Admission, acceptanceArtifacts);
      const chain = await svc.createChain({
        title: 'v2 production gate', ownerSessionId: 'owner',
        workspaceDir: realpathSync(repo),
        v2Admission: admission.v2Admission,
        approvedPolicy: admission.approvedPolicy,
      }, 'human');
      const card = await svc.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await svc.addSpecCardAttachment(card.id, {
        name: 'repository', kind: 'file-prefetch', ref: realpathSync(repo),
      }, 'v');
      await svc.approveSpecCard(card.id, 'human');
      const item = {
        ...f.item,
        argv: ['npm', 'test'], cwd: '.', sourceRefs: ['analysis/source.md'],
        selection: { kind: 'files' as const, values: ['tests/a.test.ts'] },
      };
      const planBody = {
        ...f.plan.body, policyRef, items: [item],
        constraintEvidence: [],
        artifactRefs: [], bootstrap: [], dependencies: [],
      };
      const planRef = { ...f.plan.ref, digest: canonicalDigest(planBody) };
      const plan = { ...f.plan, ref: planRef, body: planBody, sourceRefs: ['analysis/source.md'] };
      expect(validatePlan(planBody, policy)).toEqual({ ok: true, value: planBody });
      await svc.appendContractEvent({
        type: 'contract/policy-approved', chainId: chain.id, policy: approvedPolicy, approval,
      }, null);
      const producer = await createGateFixtureTask(svc, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      }, 'v');
      await svc.appendContractEvent({
        type: 'contract/plan-proposed', chainId: chain.id, plan, producerTaskId: producer.id,
      }, producer.id);
      await svc.appendContractEvent({
        type: 'contract/plan-adopted', chainId: chain.id, planRef,
        expectedPolicyRef: policyRef, expectedPlanRef: null, basisRefs: ['pt-pass'],
        budgetSnapshot: { [item.obligationIds[0]!]: 5 },
        obligationBindings: [{ itemId: item.id, obligationIds: item.obligationIds, basisRefs: ['approved'] }],
      }, null);
      const d = await createGateFixtureTask(svc, {
        chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute',
        body: `TARGET_REPO=${realpathSync(repo)}`, parents: [producer.id],
      }, 'v');
      const redRunRef = await captureRed(svc, acceptanceArtifacts, d.id, wt, item.id, item.selection.values);
      const handoff: Handoff = {
        summary: 'implementation complete',
        metadata: {
          changed_files: ['tests/a.test.ts'], commit_hash: git(wt, 'rev-parse', 'HEAD').trim(),
        branch: 'feature/contract', worktree_dir: realpathSync(wt),
          tdd: {
            items: [{ itemId: item.id, selectedFiles: ['tests/a.test.ts'], redRunRef,
              analysisEvidenceRefs: ['tests/a.test.ts# assertion inspected before implementation'] }],
          },
        },
        completedAt: Date.now(),
      };
      if (explicit) {
        const identity = svc.currentRuntimeIdentityForTask(d.id, d.sessionId)!;
        expect(identity).toBeTruthy();
        await expect(svc.completeTask(d.id, handoff, 'd', { boundTaskId: d.id }))
          .rejects.toThrow(/green-verification-required.*kanban_verify/);
        const rejected = svc.snapshotSync();
        expect(rejected.tasks.get(d.id)?.status).toBe('running');
        expect(rejected.events.findLast(event => event.kind === 'task/completion-rejected')?.payload)
          .toMatchObject({ failureFact: { owner: 'agent', disposition: 'correctable' }, fields: ['plan.items.' + item.id] });
        expect(shellCalls).toBe(0);
        const agent = { id: d.sessionId, session: { header: { id: d.sessionId, cwd: wt } } };
        bindRuntimeIdentity(agent, identity);
        const verify = buildContractTools({
          kanban: svc, getCaller: () => ({ actor: 'd', boundTaskId: d.id }),
          executionFor: input => provider.contractExecutionForTool(input),
          verifyDItems: input => provider['verifyDItems'](input),
        }).find(tool => tool.name === 'kanban_verify')!;
        const result = await (verify as { execute(args: unknown, exec: unknown): Promise<unknown> })
          .execute({ itemIds: [item.id] }, { agent });
        if (explicit === 'failed') {
          expect(result).toMatchObject({ ok: false, completeEligible: false, items: [{
            itemId: item.id, assessment: 'true-test-failure', diagnostic: {
              baseline: 'not-compared', counts: { failed: 2, passed: 18, total: 20 },
              suites: ['tests/a.test.ts'], assertion: { kind: 'AssertionError', file: 'tests/a.test.ts', line: 4, column: 12 },
            },
          }] });
          expect(JSON.stringify(result)).not.toContain('private-output-marker');
          await expect(svc.completeTask(d.id, handoff, 'd', { boundTaskId: d.id })).rejects.toThrow(/green-verification-required/);
          expect(svc.snapshotSync().tasks.get(d.id)?.status).toBe('running');
          expect(shellCalls).toBe(1);
          return;
        }
        expect(result).toMatchObject({ ok: true, completeEligible: true });
        expect(svc.snapshotSync().tasks.get(d.id)?.status).toBe('running');
        expect(shellCalls).toBe(1);
      }
      const done = await svc.completeTask(d.id, handoff, 'd', { boundTaskId: d.id });
      expect(done.status).toBe('done');
      expect(shellCalls).toBe(1);
      const state = svc.snapshotSync();
      const runs = [...(state.contracts?.runs.values() ?? [])].filter(run => run.taskId === d.id && run.origin === 'd-gate');
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ origin: 'd-gate', itemId: item.id });
      const completed = state.events.find(event => event.taskId === d.id && event.kind === 'task/completed');
      expect(completed).toBeDefined();
      expect((completed!.payload['metadata'] as Record<string, unknown>)['tdd']).toMatchObject({
        items: [{ itemId: item.id, greenRunRef: runs[0]!.id }],
      });
      await svc.completeTask(d.id, handoff, 'd', { boundTaskId: d.id });
      expect(shellCalls).toBe(1);
      expect([...(svc.snapshotSync().contracts?.runs.values() ?? [])].filter(run => run.taskId === d.id && run.origin === 'd-gate'))
        .toHaveLength(1);
      const originalHandoff = structuredClone(handoff);
      const changed = structuredClone(handoff);
      changed.metadata = { ...changed.metadata, commit_hash: 'f'.repeat(40) };
      await expect(svc.completeTask(d.id, changed, 'd', { boundTaskId: d.id }))
        .rejects.toThrow(/already completed with a different delivery request/);
      expect(shellCalls).toBe(1);
      await svc.completeTask(d.id, originalHandoff, 'd', { boundTaskId: d.id });
      expect(shellCalls).toBe(1);
      expect(svc.snapshotSync().events.filter(event => event.taskId === d.id && event.kind === 'task/completed')).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const gitCheck = ['bash', '-lc', 'git rev-parse HEAD'];
  async function reuseFixture(size: number, check?: 'command' | 'spec-only' | 'test' | 'patterns' | 'placeholder' | 'unbound' | 'source', failureCount = 0) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kbp-v2-reuse-')));
    const repo = join(root, 'repo');
    const wt = join(root, 'feature');
    mkdirSync(repo);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', 'tester');
    git(repo, 'config', 'user.email', 'tester@test');
    mkdirSync(join(repo, 'tests'));
    mkdirSync(join(repo, 'analysis'));
    writeFileSync(join(repo, 'tests', 'a.test.ts'), "require('node:assert/strict').ok(true);\n");
    writeFileSync(join(repo, 'analysis', 'source.md'), 'Approved source A\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node -e \"process.exit(0)\"' } }));
    for (let i = 1; i < size; i++) if (i !== 4) writeFileSync(join(repo, 'tests', i + '.test.ts'), "require('node:assert/strict').ok(true);\n");
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'baseline');
    git(repo, 'worktree', 'add', '-b', 'feature/contract', wt);
    const targetBranch = git(repo, 'branch', '--show-current').trim();

    const ctx = new Context();
    let shellCalls = 0;
    ctx.provide('shell' as never, {
      resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
      execute: async (request: { command: string; workdir: string }) => {
        const failed = shellCalls < failureCount;
        let output = failed ? 'Tests: 1 failed' : 'Tests: 1 passed';
        if (check && shellCalls === (check === 'source' || check === 'unbound' ? 1 : 0)) {
          expect(request.command).toBe("'bash' '-lc' 'git rev-parse HEAD'");
          output = execFileSync(gitCheck[0]!, gitCheck.slice(1), { cwd: request.workdir, encoding: 'utf8', timeout: 5000 });
          expect(output.trim()).toBe(git(wt, 'rev-parse', 'HEAD').trim());
        }
        if (size > 1) {
          const selected = /^'node' '--test' '--test-reporter=tap' '(tests[/][a1-9][.]test[.]ts)'$/.exec(request.command);
          if (!selected || request.workdir !== wt) throw new Error('Unexpected fixture command: ' + request.command);
          const tap = execFileSync(process.execPath, ['--test', '--test-reporter=tap', selected[1]!], {
            cwd: wt, encoding: 'utf8', timeout: 10_000,
          });
          const passed = /^# pass (\d+)$/m.exec(tap);
          if (!passed || passed[1] !== '1' || !/^# fail 0$/m.test(tap)) throw new Error(tap);
          output = tap + '\nTests: ' + passed[1] + ' passed';
        }
        shellCalls += 1;
        return {
          kill: () => true,
          result: async () => ({
            exitCode: failed ? 1 : 0, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
            stdout: { text: output, truncated: false },
            stderr: { text: '', truncated: false },
          }),
        };
      },
    } as never);
    const providerCfg = contractV2ProviderConfig(join(root, 'storage'));
    const configProvider = new ConfigProvider(ctx, providerCfg, join(root, 'cfg'));
    const provider = providerWithInternalExecution(ctx, providerCfg, configProvider);
    const acceptanceArtifacts = new MemoryExecutionArtifacts();
    provider.setContractArtifactStore(acceptanceArtifacts);
    const svc = provider.service;
    try {
      const f = contractFixture();
      const policyBody = {
        ...f.policy.body,
        repo: { ...f.policy.body.repo, repoDir: realpathSync(repo), commonGitDir: null, baselineSha: git(repo, 'rev-parse', 'HEAD').trim(), targetBranch },
        exactFiles: [], verificationRequirements: [f.policy.body.verificationRequirements[0]!],
        runnerConstraints: [],
      };
      const policyRef = { ...f.policy.ref, digest: canonicalDigest(policyBody) };
      const policy = { ...f.policy, ref: policyRef, body: policyBody };
      const approval = {
        ...f.index.approvals.get('approval-a')!,
        candidateDigest: policyRef.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: realpathSync(repo) },
      };
      const admission = approvedPolicyAdmission(policy, approval);
      await persistFixtureAcceptanceDecision(svc, admission.v2Admission, acceptanceArtifacts);
      const chain = await svc.createChain({
        title: 'v2 evidence reuse', ownerSessionId: 'owner',
        workspaceDir: realpathSync(repo),
        v2Admission: admission.v2Admission,
        approvedPolicy: admission.approvedPolicy,
      }, 'human');
      const card = await svc.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await svc.addSpecCardAttachment(card.id, {
        name: 'repository', kind: 'file-prefetch', ref: realpathSync(repo),
      }, 'v');
      await svc.approveSpecCard(card.id, 'human');
      const item = {
        ...f.item, runner: size > 1 ? 'node' : 'npm',
        argv: size > 1 ? ['node', '--test', '--test-reporter=tap', '{testFile}'] : ['npm', 'test'], cwd: '.',
        sourceRefs: check === 'spec-only' || check === 'unbound' ? ['spec:card#story', 'policy:current', 'openspec:change/tasks.md'] : ['analysis/source.md'],
        selection: { kind: 'files' as const, values: ['tests/a.test.ts'] },
      };
      const items: import('../../src/domain/execution-contract.js').PlanBody['items'][number][] = Array.from({ length: size }, (_, i) => i === 0 ? item : {
        ...item, id: 'item-' + i, obligationIds: ['obligation-' + i],
        selection: { kind: 'files' as const, values: ['tests/' + i + '.test.ts'] },
      });
      if (check) items.unshift({
        ...item, id: 'repo-check', obligationIds: ['repo-state'], runner: 'vitest',
        verificationType: check === 'test' ? 'test' : 'command',
        argv: check === 'placeholder' ? ['git', 'status', '{testFiles}'] : gitCheck,
        selection: { kind: check === 'patterns' ? 'patterns' : 'discovery', values: [] },
      });
      if (check === 'unbound' || check === 'source') {
        items[1] = { ...item, selection: { kind: 'patterns', values: ['tests/*.test.ts'] } };
        items[0] = { ...items[0]!, sourceRefs: ['spec:card'] };
        items.reverse();
      }
      const planBody = {
        ...f.plan.body, policyRef, items, constraintEvidence: [],
        artifactRefs: [], bootstrap: [], dependencies: [],
      };
      const planRef = { ...f.plan.ref, digest: canonicalDigest(planBody) };
      const plan = { ...f.plan, ref: planRef, body: planBody, sourceRefs: ['analysis/source.md'] };
      await svc.appendContractEvent({
        type: 'contract/policy-approved', chainId: chain.id, policy, approval,
      }, null);
      const producer = await createGateFixtureTask(svc, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      }, 'v');
      await svc.appendContractEvent({
        type: 'contract/plan-proposed', chainId: chain.id, plan, producerTaskId: producer.id,
      }, producer.id);
      await svc.appendContractEvent({
        type: 'contract/plan-adopted', chainId: chain.id, planRef,
        expectedPolicyRef: policyRef, expectedPlanRef: null, basisRefs: ['pt-pass'],
        budgetSnapshot: Object.fromEntries(items.map(value => [value.obligationIds[0]!, 5])),
        obligationBindings: items.map(value => ({ itemId: value.id, obligationIds: value.obligationIds, basisRefs: ['approved'] })),
      }, null);
      const d = await createGateFixtureTask(svc, {
        chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute',
        body: `TARGET_REPO=${realpathSync(repo)}`, parents: [producer.id],
      }, 'v');
      await f.dispose();
      return { root, svc, provider, git, wt, d, acceptanceArtifacts, item, items, producer, repo, chain, policyRef, planRef, starts: () => shellCalls };
    } catch (error) {
      rmSync(root, { recursive: true, force: true });
      throw error;
    }
  }

  it('reuses the GREEN evidence when only the delivery description changed, and re-runs when the code changed', async () => {
    const { root, svc, git, wt, d, acceptanceArtifacts, item, producer, repo, chain, starts } = await reuseFixture(1);
    try {
      const redRunRef = await captureRed(svc, acceptanceArtifacts, d.id, wt, item.id, item.selection.values);
      const handoff = (commitHash: string, summary: string): Handoff => ({
        summary,
        metadata: { changed_files: ['tests/a.test.ts'], commit_hash: commitHash, branch: 'feature/contract', worktree_dir: realpathSync(wt),
          tdd: { items: [{ itemId: item.id, selectedFiles: ['tests/a.test.ts'], redRunRef,
            analysisEvidenceRefs: ['tests/a.test.ts# assertion inspected before implementation'] }] } },
        completedAt: Date.now(),
      });
      const commitHash = git(wt, 'rev-parse', 'HEAD').trim();
      const done = await svc.completeTask(d.id, handoff(commitHash, 'first delivery'), 'd', { boundTaskId: d.id });
      expect(done.status).toBe('done');
      expect(starts()).toBe(1);
      // A distinct task must earn its own evidence even with the same commit.
      const beforeSecond = starts();
      const d2 = await createGateFixtureTask(svc, {
        chainId: chain.id, title: 'D again', assignee: 'd', mode: 'execute',
        body: `TARGET_REPO=${realpathSync(repo)}`, parents: [producer.id],
      }, 'v');
      const redRunRef2 = await captureRed(svc, acceptanceArtifacts, d2.id, wt, item.id, item.selection.values);
      const handoff2 = (commitHash: string, summary: string): Handoff => ({
        summary,
        metadata: { changed_files: ['tests/a.test.ts'], commit_hash: commitHash, branch: 'feature/contract', worktree_dir: realpathSync(wt),
          tdd: { items: [{ itemId: item.id, selectedFiles: ['tests/a.test.ts'], redRunRef: redRunRef2,
            analysisEvidenceRefs: ['tests/a.test.ts# assertion inspected before implementation'] }] } },
        completedAt: Date.now(),
      });
      const done2 = await svc.completeTask(d2.id, handoff2(commitHash, 'rewritten description'), 'd', { boundTaskId: d2.id });
      expect(done2.status).toBe('done');
      expect(starts() - beforeSecond).toBe(1);
      expect(starts()).toBe(2);
      const green = [...svc.snapshotSync().contracts!.runs.values()].filter(run => run.origin === 'd-gate');
      expect(green.map(run => run.taskId)).toEqual([d.id, d2.id]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['command', 'spec-only', 'test', 'patterns', 'placeholder', 'unbound', 'source'] as const)('checks fileless GREEN discovery for %s', async check => {
    const f = await reuseFixture(1, check);
    try {
      const { svc, wt, git, provider, policyRef, planRef, d, item } = f;
      await captureRed(svc, f.acceptanceArtifacts, d.id, wt, item.id, item.selection.values);
      const task = svc.snapshotSync().tasks.get(d.id)!;
      const commitHash = git(wt, 'rev-parse', 'HEAD').trim();
      if (check === 'unbound') {
        const handoff = { summary: 'unbound command', completedAt: Date.now(), metadata: {
          changed_files: ['tests/a.test.ts'], worktree_dir: wt, branch: 'feature/contract', commit_hash: commitHash,
          tdd: { items: f.items.map(value => ({ itemId: value.id,
            selectedFiles: value.id === 'repo-check' ? [] : ['tests/a.test.ts'],
            analysisEvidenceRefs: ['tests/a.test.ts# checked'] })) },
        } };
        const options = { boundTaskId: d.id };
        const preflight = await svc.preflightCompletion(d.id, handoff, 'd', options);
        expect(preflight.ok).toBe(false);
        expect(JSON.stringify(preflight)).toContain('repo-check.sourceRefs');
        await expect(svc.completeTask(d.id, handoff, 'd', options)).rejects.toThrow('repo-check.sourceRefs');
        expect(svc.snapshotSync().tasks.get(d.id)?.status).toBe('running');
        expect(f.starts()).toBe(0);
      }
      const { outcome } = await provider['evaluateGateV2'](task, {
        protocol: 2, taskId: d.id, taskChainId: task.chainId, sessionId: task.sessionId!, policyRef, planRef,
        branch: 'feature/contract', worktreeDir: wt, commitHash, selectedFiles: item.selection.values,
      }, { summary: 'repo check', completedAt: Date.now(), metadata: { worktree_dir: wt, branch: 'feature/contract', commit_hash: commitHash } });
      if (check === 'unbound') {
        expect(outcome).toMatchObject({ kind: 'correctable', code: 'green-selection-unbound', paths: ['repo-check.sourceRefs'] });
        expect(f.starts()).toBe(0);
        expect(svc.currentGreenFailureBudget(task.chainId, 'repo-state')).toMatchObject({ count: 0, reservedCount: 0 });
        return;
      }
      if (check !== 'command' && check !== 'spec-only' && check !== 'source') {
        expect(outcome).toMatchObject({ ok: false, code: 'green-selection-empty-pattern' });
        expect(f.starts()).toBe(0);
        return;
      }
      expect(outcome).toMatchObject({ kind: 'ready-for-dt', semanticUnknowns: expect.arrayContaining(['repo-check']) });
      if (outcome.kind !== 'ready-for-dt') throw new Error(JSON.stringify(outcome));
      expect(f.starts()).toBe(2);
      const index = svc.snapshotSync().contracts!;
      const run = index.runs.get(outcome.runRefs[check === 'source' ? 1 : 0]!)!;
      if (check === 'source') expect(index.pendingRuns.get(run.requestId)?.request.selectedFiles).toEqual([]);
      expect(run.argv).toEqual(gitCheck);
      expect(run.after.inputCoverage).toBe('complete');
      expect(run.after.inputs.length).toBeGreaterThan(0);
      if (check === 'spec-only') {
        expect(index.pendingRuns.get(run.requestId)?.request.selectedFiles).toEqual(['tests/a.test.ts']);
      }
      expect([...index.assessments.values()].find(a => a.runId === run.id)?.category).toBe('command-completed');
      const writes = vi.spyOn(f.acceptanceArtifacts, 'putJson');
      expect(await outcome.completionGuard!({ chainId: task.chainId, taskId: d.id, worktreeDir: wt,
        branch: 'feature/contract', commitHash, policyRef, planRef, runRefs: outcome.runRefs })).toBe(true);
      expect(writes).not.toHaveBeenCalled();
      writes.mockRestore();
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30000);

  it('counts ten production gate decisions against persisted evidence and actual shell starts', async () => {
    const { root, svc, provider, git, wt, d, acceptanceArtifacts, item, items, policyRef, planRef, starts } = await reuseFixture(10);
    try {
      await captureRed(svc, acceptanceArtifacts, d.id, wt, item.id, item.selection.values);
      // A generated input has its own archived bytes outside the tracked delivery.
      writeFileSync(join(wt, 'tests', '4.test.ts'), "require('node:assert/strict').ok(true);\n");
      const task = svc.snapshotSync().tasks.get(d.id)!;
      const current = () => [...svc.snapshotSync().contracts!.runs.values()].filter(run => run.origin === 'd-gate');
      const all = items.map(value => value.id);
      let previous: readonly string[] = [];
      const measure = async (summary: string, expected: readonly string[], valid = true) => {
        const before = starts();
        const recorded = current().length;
        const commitHash = git(wt, 'rev-parse', 'HEAD').trim();
        const start = performance.now();
        const { outcome } = await provider['evaluateGateV2'](task, {
          protocol: 2, taskId: task.id, taskChainId: task.chainId, sessionId: task.sessionId!, policyRef, planRef,
          branch: 'feature/contract', worktreeDir: wt, commitHash, selectedFiles: items.flatMap(v => v.selection.values),
        }, { summary, completedAt: Date.now(), metadata: { worktree_dir: wt, branch: 'feature/contract', commit_hash: commitHash } });
        if (!('kind' in outcome) || outcome.kind !== 'ready-for-dt') throw new Error(JSON.stringify(outcome));
        expect(outcome.runRefs).toHaveLength(10);
        expect(current().slice(recorded).map(run => run.itemId)).toEqual(expected);
        expect(starts() - before).toBe(expected.length);
        expect(all.filter((_, i) => outcome.runRefs[i] !== previous[i])).toEqual(expected);
        expect(await outcome.completionGuard!({ chainId: task.chainId, taskId: task.id, worktreeDir: wt,
          branch: 'feature/contract', commitHash, policyRef, planRef, runRefs: outcome.runRefs })).toBe(valid);
        previous = outcome.runRefs;
        console.log('[green-reuse]', summary, 'starts', starts() - before, 'ms', Math.round(performance.now() - start));
      };
      await measure('initial', all);
      await measure('description only', []);
      writeFileSync(join(wt, 'tests', '4.test.ts'), "require('node:assert/strict').ok(1);\n");
      await measure('one selected input', ['item-4']);
      writeFileSync(join(wt, 'analysis', 'source.md'), 'Updated shared input\n');
      await measure('shared source', all, false);
      writeFileSync(join(wt, 'analysis', 'source.md'), 'Approved source A\n');
      await measure('restored shared source', all);
      writeFileSync(join(wt, 'tests', '3.test.ts'), "require('node:assert/strict').ok(2);\n");
      await measure('tracked edit', all, false);
      writeFileSync(join(wt, 'tests', '3.test.ts'), "require('node:assert/strict').ok(true);\n");
      await measure('restored tracked edit', ['item-3']);
      git(wt, 'commit', '--allow-empty', '-m', 'new identity');
      await measure('changed HEAD', all);
      await measure('unchanged after refresh', []);
      expect(starts()).toBe(52);
      expect(svc.snapshotSync().tasks.get(d.id)?.status).toBe('running');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 300_000);

  it('prepares missing and reusable GREEN items without executing, recording or completing', async () => {
    const fixture = await reuseFixture(2);
    const { svc, provider, git, wt, d: delivery, items, policyRef, planRef, starts } = fixture;
    try {
      await captureRed(svc, fixture.acceptanceArtifacts, delivery.id, wt, items[0]!.id, [...items[0]!.selection.values]);
      const task = svc.snapshotSync().tasks.get(delivery.id)!;
      const commitHash = git(wt, 'rev-parse', 'HEAD').trim();
      const context = { protocol: 2 as const, taskId: task.id, taskChainId: task.chainId, sessionId: task.sessionId!,
        policyRef, planRef, branch: 'feature/contract', worktreeDir: wt, commitHash, selectedFiles: [] };
      const handoff = { summary: 'candidate', completedAt: Date.now(),
        metadata: { worktree_dir: wt, branch: context.branch, commit_hash: commitHash } };
      const inspect = async (expected: string[]) => {
        const before = svc.snapshotSync();
        const count = starts();
        const result = await provider['prepareGreenBatch'](task, context, handoff);
        if (!('batch' in result)) throw new Error(JSON.stringify(result));
        expect(result.batch.map(entry => entry.item.id)).toEqual(items.map(item => item.id));
        expect(result.batch.filter(entry => !entry.run).map(entry => entry.item.id)).toEqual(expected);
        expect(starts()).toBe(count);
        expect(svc.snapshotSync().events).toEqual(before.events);
        expect(svc.snapshotSync().tasks.get(task.id)?.status).toBe('running');
      };
      await inspect(items.map(item => item.id));
      expect((await provider['evaluateGateV2'](task, context, handoff)).outcome.kind).toBe('ready-for-dt');
      expect(starts()).toBe(2);
      await inspect([]);
      writeFileSync(join(wt, 'tests', '1.test.ts'), "require('node:assert/strict').ok(1);\n");
      await inspect(items.map(item => item.id));
    } finally { rmSync(fixture.root, { recursive: true, force: true }); }
  });

  it('reports each verified subset as passed and completes from both persisted batches without another run', async () => {
    const { root, svc, provider, git, wt, d, acceptanceArtifacts, items, starts } = await reuseFixture(2);
    try {
      const first = items[0]!;
      const second = items[1]!;
      const red: Array<{ item: typeof first; ref: string }> = [];
      for (const item of items) {
        const ref = await captureRed(svc, acceptanceArtifacts, d.id, wt, item.id, [...item.selection.values]);
        red.push({ item, ref });
      }
      svc.setGateV2Hook((task, handoff, context) => provider['evaluateGateV2'](task, context, handoff, false));
      const identity = svc.currentRuntimeIdentityForTask(d.id, d.sessionId)!;
      const agent = { id: d.sessionId, session: { header: { id: d.sessionId, cwd: wt } } };
      bindRuntimeIdentity(agent, identity);
      const verify = buildContractTools({ kanban: svc, getCaller: () => ({ actor: 'd', boundTaskId: d.id }),
        executionFor: input => provider.contractExecutionForTool(input), verifyDItems: input => provider['verifyDItems'](input),
      }).find(tool => tool.name === 'kanban_verify')!;
      const verifyOnly = (itemId: string) => (verify as { execute(args: unknown, exec: unknown): Promise<unknown> })
        .execute({ itemIds: [itemId] }, { agent });
      const handoff = { summary: 'verified feature', completedAt: Date.now(), metadata: {
        changed_files: ['tests/a.test.ts'], worktree_dir: wt, branch: 'feature/contract', commit_hash: git(wt, 'rev-parse', 'HEAD').trim(),
        tdd: { items: red.map(value => ({ itemId: value.item.id, selectedFiles: [...value.item.selection.values],
          redRunRef: value.ref, analysisEvidenceRefs: ['analysis/source.md'] })) },
      } };
      expect(await verifyOnly(first.id)).toMatchObject({ ok: true, completeEligible: false, remainingItemIds: [second.id],
        items: [{ itemId: first.id, status: 'satisfied' }] });
      await expect(svc.completeTask(d.id, handoff, 'd', { boundTaskId: d.id })).rejects.toThrow(/green-verification-required/);
      expect(svc.snapshotSync().tasks.get(d.id)?.status).toBe('running');
      expect(starts()).toBe(1);
      expect(await verifyOnly(second.id)).toMatchObject({ ok: true, completeEligible: true, remainingItemIds: [],
        delivery: { taskId: d.id, commit_hash: handoff.metadata.commit_hash, greenRunRefsBoundOnCompletion: true },
        items: [{ itemId: second.id, status: 'satisfied' }] });
      expect(starts()).toBe(2);
      expect((await svc.completeTask(d.id, handoff, 'd', { boundTaskId: d.id })).status).toBe('done');
      expect(starts()).toBe(2);
      const state = svc.snapshotSync();
      const runIds = [...state.contracts!.runs.values()].filter(run => run.origin === 'd-gate').map(run => run.id);
      expect(state.handoffs.get(d.id)?.metadata['tdd']).toMatchObject({ items: red.map((value, index) => ({
        itemId: value.item.id, greenRunRef: runIds[index],
      })) });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each(['pass', 'fail', 'revised', 'docs-only'] as const)('recovers a recorded GREEN assessment from the D tool (%s)', async scenario => {
    const { root, svc, provider, git, wt, d, acceptanceArtifacts, item, starts, policyRef, planRef } =
      await reuseFixture(1, undefined, scenario === 'pass' ? 0 : 1);
    try {
      const redRunRef = await captureRed(svc, acceptanceArtifacts, d.id, wt, item.id, [...item.selection.values]);
      const agent = { id: d.sessionId, session: { header: { id: d.sessionId, cwd: wt } } };
      bindRuntimeIdentity(agent, svc.currentRuntimeIdentityForTask(d.id, d.sessionId)!);
      const verify = buildContractTools({ kanban: svc, getCaller: () => ({ actor: 'd', boundTaskId: d.id }),
        executionFor: input => provider.contractExecutionForTool(input), verifyDItems: input => provider['verifyDItems'](input),
      }).find(tool => tool.name === 'kanban_verify')!;
      const verifyItem = (itemId = item.id) => (verify as { execute(args: unknown, exec: unknown): Promise<unknown> })
        .execute({ itemIds: [itemId] }, { agent });
      const append = svc.appendContractEvent.bind(svc);
      const fault = vi.spyOn(svc, 'appendContractEvent').mockImplementation(async (...args) => {
        if (args[0].type === 'contract/run-assessed') throw new Error('injected assessment write failure');
        await append(...args);
      });
      try {
        expect(await verifyItem()).toMatchObject({ ok: false,
          items: [{ reason: { code: 'run-assessment-cas-failed' } }] });
      } finally {
        fault.mockRestore();
      }
      const staged = svc.snapshotSync().contracts!;
      const run = [...staged.runs.values()].find(value => value.origin === 'd-gate')!;
      expect(run).toBeDefined();
      expect([...staged.assessments.values()].filter(value => value.runId === run.id)).toHaveLength(0);
      expect(starts()).toBe(1);
      expect(svc.currentGreenFailureBudget(d.chainId, item.obligationIds[0]!)).toMatchObject({
        count: 0, reservedCount: 1,
      });
      const interrupt = svc.currentRuntimeIdentityForTask(d.id, d.sessionId)!;
      await svc.interruptRuntime(interrupt, {
        id: 'assessment-recovery-interruption-' + d.id, identity: interrupt, target: interrupt.target,
        code: 'runtime-unavailable', category: 'environment-unavailable', source: 'gate', confidence: 'verified',
        detail: 'injected host restart', evidenceRefs: [],
      });
      await continueGateTask(svc, d.id, 'assessment-recovery');
      bindRuntimeIdentity(agent, svc.currentRuntimeIdentityForTask(d.id, d.sessionId)!, { priorAttemptTerminal: true });

      if (scenario === 'revised' || scenario === 'docs-only') {
        const oldPlan = staged.plans.get(`${planRef.id}:${planRef.revision}`)!;
        const oldPolicy = staged.policies.get(`${policyRef.id}:${policyRef.revision}`)!;
        const docs = scenario === 'docs-only';
        const revisedItem = { ...item, id: 'revised-item', ...(docs
          ? { method: 'docs-only' as const, runner: null, argv: [] } : {}) };
        const policyBody = { ...oldPolicy.body, verificationRequirements: oldPolicy.body.verificationRequirements.map(
          requirement => ({ ...requirement, method: 'docs-only' as const }),
        ) };
        const newPolicyRef = docs ? { ...policyRef, revision: policyRef.revision + 1, digest: canonicalDigest(policyBody) } : policyRef;
        const body = { ...oldPlan.body, items: [revisedItem], policyRef: newPolicyRef };
        const plan = { ...oldPlan, body, previous: planRef,
          ref: { ...planRef, revision: planRef.revision + 1, digest: canonicalDigest(body) } };
        const content = { version: 1, planBody: body, ...(docs ? { policyBody } : {}) };
        const artifact = await acceptanceArtifacts.putJson(content);
        const candidate = {
          id: 'recovery-revision', ref: { id: 'recovery-revision', revision: 1, digest: artifact.sha256 },
          artifact, requestingTaskId: d.id, policyRef, planRef, codeDigest: run.after.inputDigest,
        };
        const approval = {
          id: 'approved-recovery-revision', requestId: 'ask-recovery-revision', candidateDigest: candidate.ref.digest,
          context: { kind: 'amendment' as const, chainId: d.chainId, taskId: d.id, policyRef, planRef, codeDigest: candidate.codeDigest },
          decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: Date.now(),
        };
        await svc.appendContractEvent({ type: 'contract/revision-requested', chainId: d.chainId, taskId: d.id,
          candidate, oldRefs: { policyRef, planRef }, codeDigest: candidate.codeDigest }, d.id);
        if (docs) {
          await svc.appendContractEvent({ type: 'contract/policy-approved', chainId: d.chainId, approval,
            policy: { ...oldPolicy, ref: newPolicyRef, previous: policyRef, body: policyBody, sourceRefs: [approval.id] } }, null);
        }
        await svc.appendContractEvent({ type: 'contract/plan-proposed', chainId: d.chainId, plan, producerTaskId: d.id }, d.id);
        await svc.appendContractEvent({ type: 'contract/revision-approved', chainId: d.chainId, candidateRef: candidate.ref,
          approval, newPolicyRef, newPlanRef: plan.ref }, null);
        await svc.appendContractEvent({ type: 'contract/plan-adopted', chainId: d.chainId, expectedPolicyRef: policyRef,
          expectedPlanRef: planRef, planRef: plan.ref, basisRefs: [approval.id], budgetSnapshot: { [item.obligationIds[0]!]: 5 },
          obligationBindings: [{ itemId: revisedItem.id, obligationIds: revisedItem.obligationIds, basisRefs: ['approved'] }] }, null);
        if (docs) {
          const context = { protocol: 2 as const, taskId: d.id, taskChainId: d.chainId, sessionId: d.sessionId,
            worktreeDir: wt, commitHash: git(wt, 'rev-parse', 'HEAD').trim(), branch: 'feature/contract',
            policyRef: newPolicyRef, planRef: plan.ref, selectedFiles: [] };
          const result = await provider['evaluateGateV2'](d, context, undefined, false);
          expect(result.outcome, JSON.stringify(result.outcome)).toMatchObject({ kind: 'ready-for-dt', runRefs: [] });
        } else {
          expect(await verifyItem(revisedItem.id)).toMatchObject({ ok: true, completeEligible: true });
        }
        const current = svc.snapshotSync();
        const oldWindow = runtimeGreenWindowForRun(current, run, item.obligationIds[0]!)!;
        expect(countRuntimeGreenWindowFailures(current, oldWindow)).toBe(1);
        if (!docs) expect(svc.currentGreenFailureBudget(d.chainId, item.obligationIds[0]!)).toMatchObject({ count: 0, reservedCount: 0 });
        expect(starts()).toBe(docs ? 1 : 2);
        return;
      }
      if (scenario === 'fail') {
        const observations = await Promise.all([verifyItem(), verifyItem()]);
        const current = svc.snapshotSync().contracts!;
        expect([...current.assessments.values()].filter(value => value.runId === run.id)).toMatchObject([
          { category: 'true-test-failure', failureObligationIds: item.obligationIds },
        ]);
        expect([...current.failureLedger.values()].filter(value => value.runId === run.id && value.action === 'debit')).toHaveLength(1);
        for (const observation of observations) {
          expect(observation).toMatchObject({ ok: false, items: [
            { runId: run.id, assessment: 'true-test-failure' },
          ] });
        }
        expect(svc.currentGreenFailureBudget(d.chainId, item.obligationIds[0]!)).toMatchObject({
          count: 1, reservedCount: 0,
        });
        expect(starts()).toBe(1);
        return;
      }
      const retry = await verifyItem();
      expect(retry, JSON.stringify(retry)).toMatchObject({
        ok: true, completeEligible: true, items: [{ runId: run.id, status: 'satisfied' }],
      });
      expect(starts()).toBe(1);
      expect(svc.currentGreenFailureBudget(d.chainId, item.obligationIds[0]!)).toMatchObject({
        count: 0, reservedCount: 0,
      });
      const handoff = { summary: 'verified feature', completedAt: Date.now(), metadata: {
        changed_files: ['tests/a.test.ts'], worktree_dir: wt, branch: 'feature/contract', commit_hash: git(wt, 'rev-parse', 'HEAD').trim(),
        tdd: { items: [{ itemId: item.id, selectedFiles: [...item.selection.values],
          redRunRef, analysisEvidenceRefs: ['analysis/source.md'] }] },
      } };
      expect((await svc.completeTask(d.id, handoff, 'd', { boundTaskId: d.id })).status).toBe('done');
      expect(selectCurrentReviewEvidence(svc.snapshotSync(), d.chainId, d.id, policyRef, planRef)?.runs)
        .toMatchObject([{ id: run.id }]);
      expect(starts()).toBe(1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('prepares a selected item while an unselected item awaits reconciliation', async () => {
    const { root, svc, provider, git, wt, d, acceptanceArtifacts, items, policyRef, planRef, starts } = await reuseFixture(2);
    try {
      const [selected, pendingItem] = items;
      await captureRed(svc, acceptanceArtifacts, d.id, wt, selected!.id, [...selected!.selection.values]);
      const state = svc.snapshotSync();
      const task = state.tasks.get(d.id)!;
      const request = { requestId: 'pending-other-item', taskId: d.id, chainId: d.chainId, itemId: pendingItem!.id,
        origin: 'd-gate' as const, expectedPolicyRef: policyRef, expectedPlanRef: planRef, selectedFiles: [...pendingItem!.selection.values] };
      const prior = [...state.contracts!.pendingRuns.values()][0]!;
      state.contracts!.pendingRuns.set(request.requestId, { ...prior, state: 'running', request: { ...prior.request, request } });
      const snapshot = mockSnapshot(svc, state);
      try {
        vi.spyOn(svc, 'currentGreenFailureBudget').mockReturnValue({ count: 0, limit: 5, reservedCount: 0 });
        const context = { protocol: 2 as const, taskId: task.id, taskChainId: task.chainId, sessionId: task.sessionId,
          policyRef, planRef, branch: 'feature/contract', worktreeDir: wt, commitHash: git(wt, 'rev-parse', 'HEAD').trim(), selectedFiles: [] };
        expect(await provider['prepareGreenBatch'](task, context, undefined, [selected!.id])).toMatchObject({
          batch: [{ item: { id: selected!.id } }],
        });
        expect(await provider['prepareGreenBatch'](task, context)).toMatchObject({
          outcome: { ok: false, code: 'green-request-unresolved', paths: [pendingItem!.id] },
        });
        expect(starts()).toBe(0);
      } finally { snapshot.mockRestore(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('validates every selected item before starting any GREEN process', async () => {
    const { root, svc, provider, git, wt, d, acceptanceArtifacts, items, policyRef, planRef, starts } = await reuseFixture(2);
    try {
      await captureRed(svc, acceptanceArtifacts, d.id, wt, items[0]!.id, [...items[0]!.selection.values]);
      const task = svc.snapshotSync().tasks.get(d.id)!;
      const commitHash = git(wt, 'rev-parse', 'HEAD').trim();
      vi.spyOn(svc, 'currentGreenFailureBudget').mockImplementation((_chainId, obligationId) =>
        obligationId === 'obligation-1'
          ? { count: 0, limit: 1, reservedCount: 1 }
          : { count: 0, limit: 5, reservedCount: 0 });
      const before = starts();
      const { outcome } = await provider['evaluateGateV2'](task, {
        protocol: 2, taskId: task.id, taskChainId: task.chainId, sessionId: task.sessionId!, policyRef, planRef,
        branch: 'feature/contract', worktreeDir: wt, commitHash, selectedFiles: items.flatMap(v => v.selection.values),
      }, { summary: 'batch precheck', completedAt: Date.now(), metadata: { worktree_dir: wt, branch: 'feature/contract', commit_hash: commitHash } });
      expect(outcome).toMatchObject({ ok: false, kind: 'needs-evidence', code: 'runtime-green-run-slots-reserved' });
      expect(starts() - before).toBe(0);
    } finally {
      vi.restoreAllMocks();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it('interrupts completion when the system GREEN observes an input changed during execution', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kbp-v2-stale-')));
    const repo = join(root, 'repo');
    const wt = join(root, 'feature');
    mkdirSync(repo);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', 'tester');
    git(repo, 'config', 'user.email', 'tester@example.invalid');
    mkdirSync(join(repo, 'tests'));
    mkdirSync(join(repo, 'analysis'));
    writeFileSync(join(repo, 'tests', 'a.test.ts'), 'throw new Error("red");\n');
    writeFileSync(join(repo, 'analysis', 'source.md'), 'Approved source A\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'baseline');
    git(repo, 'worktree', 'add', '-b', 'feature/contract', wt);
    const targetBranch = git(repo, 'branch', '--show-current').trim();

    const ctx = new Context();
    let shellCalls = 0;
    ctx.provide('shell' as never, {
      resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
      execute: async () => {
        shellCalls += 1;
        writeFileSync(join(wt, 'tests', 'a.test.ts'), 'assert(true);\n');
        return {
          kill: () => true,
          result: async () => ({
            exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
            stdout: { text: 'Tests: 1 passed', truncated: false },
            stderr: { text: '', truncated: false },
          }),
        };
      },
    } as never);
    const providerCfg = contractV2ProviderConfig(join(root, 'storage'));
    const configProvider = new ConfigProvider(ctx, providerCfg, join(root, 'cfg'));
    const provider = providerWithInternalExecution(ctx, providerCfg, configProvider);
    const acceptanceArtifacts = new MemoryExecutionArtifacts();
    provider.setContractArtifactStore(acceptanceArtifacts);
    const svc = provider.service;
    try {
      const f = contractFixture();
      const policyBody = {
        ...f.policy.body,
        repo: { ...f.policy.body.repo, repoDir: realpathSync(repo), commonGitDir: null, baselineSha: git(repo, 'rev-parse', 'HEAD').trim(), targetBranch },
        exactFiles: [], verificationRequirements: [f.policy.body.verificationRequirements[0]!],
        runnerConstraints: [],
      };
      const policyRef = { ...f.policy.ref, digest: canonicalDigest(policyBody) };
      const policy = { ...f.policy, ref: policyRef, body: policyBody };
      const approval = {
        ...f.index.approvals.get('approval-a')!, candidateDigest: policyRef.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: realpathSync(repo) },
      };
      const existingApproval = { ...approval, id: 'approval-stale', requestId: 'approval-request-stale' };
      const approvedPolicy = { ...policy, sourceRefs: [existingApproval.id] };
      const admission = approvedPolicyAdmission(approvedPolicy, existingApproval);
      await persistFixtureAcceptanceDecision(svc, admission.v2Admission, acceptanceArtifacts);
      const chain = await svc.createChain({
        title: 'v2 stale gate', ownerSessionId: 'owner',
        workspaceDir: realpathSync(repo),
        v2Admission: admission.v2Admission,
        approvedPolicy: admission.approvedPolicy,
      }, 'human');
      const card = await svc.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await svc.addSpecCardAttachment(card.id, {
        name: 'repository', kind: 'file-prefetch', ref: realpathSync(repo),
      }, 'v');
      await svc.approveSpecCard(card.id, 'human');
      const item = {
        ...f.item, argv: ['npm', 'test'], cwd: '.', sourceRefs: ['analysis/source.md'],
        selection: { kind: 'files' as const, values: ['tests/a.test.ts'] },
      };
      const planBody = {
        ...f.plan.body, policyRef, items: [item], constraintEvidence: [],
        artifactRefs: [], bootstrap: [], dependencies: [],
      };
      const planRef = { ...f.plan.ref, digest: canonicalDigest(planBody) };
      const plan = { ...f.plan, ref: planRef, body: planBody, sourceRefs: ['analysis/source.md'] };
      await svc.appendContractEvent({
        type: 'contract/policy-approved', chainId: chain.id, policy: approvedPolicy, approval: existingApproval,
      }, null);
      const producer = await createGateFixtureTask(svc, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      }, 'v');
      await svc.appendContractEvent({
        type: 'contract/plan-proposed', chainId: chain.id, plan, producerTaskId: producer.id,
      }, producer.id);
      await svc.appendContractEvent({
        type: 'contract/plan-adopted', chainId: chain.id, planRef,
        expectedPolicyRef: policyRef, expectedPlanRef: null, basisRefs: ['pt-pass'],
        budgetSnapshot: { [item.obligationIds[0]!]: 5 },
        obligationBindings: [{ itemId: item.id, obligationIds: item.obligationIds, basisRefs: ['approved'] }],
      }, null);
      const d = await createGateFixtureTask(svc, {
        chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute',
        body: `TARGET_REPO=${realpathSync(repo)}`, parents: [producer.id],
      }, 'v');
      const redRunRef = await captureRed(svc, acceptanceArtifacts, d.id, wt, item.id, item.selection.values);
      const handoff: Handoff = {
        summary: 'stale completion',
        metadata: {
          changed_files: ['tests/a.test.ts'], commit_hash: git(wt, 'rev-parse', 'HEAD').trim(),
          branch: 'feature/contract', worktree_dir: realpathSync(wt),
          tdd: { items: [{
            itemId: item.id, selectedFiles: ['tests/a.test.ts'], redRunRef,
            analysisEvidenceRefs: ['tests/a.test.ts# assertion inspected before implementation'],
          }] },
        },
        completedAt: Date.now(),
      };
      await expect(svc.completeTask(d.id, handoff, 'd', { boundTaskId: d.id }))
        .rejects.toThrow(/green-stale/);
      expect(shellCalls).toBe(1);
      const state = svc.snapshotSync();
      expect(state.tasks.get(d.id)?.status).toBe('interrupted');
      expect(state.events.filter(event => event.taskId === d.id && event.kind === 'task/blocked')).toHaveLength(0);
      expect(state.events.filter(event => event.taskId === d.id && event.kind === 'task/completed')).toHaveLength(0);
      expect([...state.runtime.interruptions.values()]).toContainEqual(expect.objectContaining({
        target: { kind: 'task', chainId: d.chainId, taskId: d.id },
        code: 'runtime-unavailable', category: 'runtime-assembly', source: 'gate',
        detail: expect.stringContaining('green-stale'),
      }));
      const run = [...(state.contracts?.runs.values() ?? [])].find(value => value.taskId === d.id && value.origin === 'd-gate')!;
      const assessment = [...(state.contracts?.assessments.values() ?? [])].find(value => value.runId === run.id)!;
      expect(assessment.category).toBe('stale');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('continues the same D task after a selected input changes at final GREEN', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kbp-v2-final-input-')));
    const repo = join(root, 'repo');
    const wt = join(root, 'feature');
    mkdirSync(repo);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', 'tester');
    git(repo, 'config', 'user.email', 'tester@example.invalid');
    mkdirSync(join(repo, 'tests'));
    mkdirSync(join(repo, 'analysis'));
    writeFileSync(join(repo, 'tests', 'a.test.ts'), 'assert(true);\n');
    writeFileSync(join(repo, 'analysis', 'source.md'), 'Approved source A\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'baseline');
    git(repo, 'worktree', 'add', '-b', 'feature/contract', wt);
    const targetBranch = git(repo, 'branch', '--show-current').trim();

    const ctx = new Context();
    let shellCalls = 0;
    ctx.provide('shell' as never, {
      resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
      execute: async () => {
        shellCalls += 1;
        return {
          kill: () => true,
          result: async () => ({
            exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
            stdout: { text: 'Tests: 1 passed', truncated: false },
            stderr: { text: '', truncated: false },
          }),
        };
      },
    } as never);
    const providerCfg = contractV2ProviderConfig(join(root, 'storage'));
    const configProvider = new ConfigProvider(ctx, providerCfg, join(root, 'cfg'));
    const provider = providerWithInternalExecution(ctx, providerCfg, configProvider);
    const acceptanceArtifacts = new MemoryExecutionArtifacts();
    provider.setContractArtifactStore(acceptanceArtifacts);
    const svc = provider.service;
    const entered = deferred();
    const release = deferred();
    let notifiedCompletion = false;
    try {
      const f = contractFixture();
      const policyBody = {
        ...f.policy.body,
        repo: { ...f.policy.body.repo, repoDir: realpathSync(repo), commonGitDir: null, baselineSha: git(repo, 'rev-parse', 'HEAD').trim(), targetBranch },
        exactFiles: [], verificationRequirements: [f.policy.body.verificationRequirements[0]!],
        runnerConstraints: [],
      };
      const policyRef = { ...f.policy.ref, digest: canonicalDigest(policyBody) };
      const policy = { ...f.policy, ref: policyRef, body: policyBody };
      const approval = {
        ...f.index.approvals.get('approval-a')!,
        candidateDigest: policyRef.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: realpathSync(repo) },
      };
      const approvedPolicy = { ...policy, sourceRefs: [approval.id], ref: policyRef };
      const admission = approvedPolicyAdmission(approvedPolicy, approval);
      await persistFixtureAcceptanceDecision(svc, admission.v2Admission, acceptanceArtifacts);
      const chain = await svc.createChain({
        title: 'v2 final current input', ownerSessionId: 'owner',
        workspaceDir: realpathSync(repo),
        v2Admission: admission.v2Admission,
        approvedPolicy: admission.approvedPolicy,
      }, 'human');
      const card = await svc.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await svc.addSpecCardAttachment(card.id, {
        name: 'repository', kind: 'file-prefetch', ref: realpathSync(repo),
      }, 'v');
      await svc.approveSpecCard(card.id, 'human');
      const item = {
        ...f.item, argv: ['npm', 'test'], cwd: '.', sourceRefs: ['analysis/source.md'],
        selection: { kind: 'files' as const, values: ['tests/a.test.ts'] },
      };
      const planBody = {
        ...f.plan.body, policyRef, items: [item], constraintEvidence: [],
        artifactRefs: [], bootstrap: [], dependencies: [],
      };
      const planRef = { ...f.plan.ref, digest: canonicalDigest(planBody) };
      const plan = { ...f.plan, ref: planRef, body: planBody, sourceRefs: ['analysis/source.md'] };
      await svc.appendContractEvent({
        type: 'contract/policy-approved', chainId: chain.id, policy: approvedPolicy, approval,
      }, null);
      const producer = await createGateFixtureTask(svc, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      }, 'v');
      await svc.appendContractEvent({
        type: 'contract/plan-proposed', chainId: chain.id, plan, producerTaskId: producer.id,
      }, producer.id);
      await svc.appendContractEvent({
        type: 'contract/plan-adopted', chainId: chain.id, planRef,
        expectedPolicyRef: policyRef, expectedPlanRef: null, basisRefs: ['pt-pass'],
        budgetSnapshot: { [item.obligationIds[0]!]: 5 },
        obligationBindings: [{ itemId: item.id, obligationIds: item.obligationIds, basisRefs: ['approved'] }],
      }, null);
      const d = await createGateFixtureTask(svc, {
        chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute',
        body: `TARGET_REPO=${realpathSync(repo)}`, parents: [producer.id],
      }, 'v');
      const redRunRef = await captureRed(svc, acceptanceArtifacts, d.id, wt, item.id, item.selection.values);
      const handoff: Handoff = {
        summary: 'implementation complete',
        metadata: {
          changed_files: ['tests/a.test.ts'], commit_hash: git(wt, 'rev-parse', 'HEAD').trim(),
          branch: 'feature/contract', worktree_dir: realpathSync(wt),
          tdd: {
            items: [{ itemId: item.id, selectedFiles: ['tests/a.test.ts'], redRunRef,
              analysisEvidenceRefs: ['tests/a.test.ts# assertion inspected before implementation'] }],
          },
        },
        completedAt: Date.now(),
      };

      svc.setChecklistLifecycleHook(async () => {
        if (!notifiedCompletion) {
          notifiedCompletion = true;
          entered.resolve();
          await release.promise;
        }
        return { ok: true, validator: 'local' };
      });

      const first = svc.completeTask(d.id, handoff, 'd', { boundTaskId: d.id });
      await entered.promise;
      writeFileSync(join(wt, 'tests', 'a.test.ts'), 'assert(true);\n// changed after GREEN\n');
      release.resolve();
      await expect(first).rejects.toThrow(/current input binding changed before completed/);
      expect(shellCalls).toBe(1);
      let state = svc.snapshotSync();
      expect(state.tasks.get(d.id)?.status).toBe('running');
      expect(state.events.filter(event => event.taskId === d.id && event.kind === 'task/blocked')).toHaveLength(0);
      expect(state.events.filter(event => event.taskId === d.id && event.kind === 'task/completed')).toHaveLength(0);
      expect(state.events.filter(event => event.taskId === d.id && event.kind === 'task/completion-rejected').at(-1)?.payload)
        .toMatchObject({ code: 'contract-v2-input-binding-changed', fields: ['run', 'inputs'] });
      expect(state.contracts?.failureLedger.size).toBe(0);

      writeFileSync(join(wt, 'tests', 'a.test.ts'), 'assert(true);\n');
      const correctedHandoff = {
        ...handoff,
        summary: 'implementation corrected after final input check',
        metadata: { ...handoff.metadata, tdd: {
          items: [{ itemId: item.id, selectedFiles: ['tests/a.test.ts'], redRunRef,
            analysisEvidenceRefs: ['tests/a.test.ts# assertion inspected before implementation'] }],
        } },
      };
      await svc.completeTask(d.id, correctedHandoff, 'd', { boundTaskId: d.id });
      expect(shellCalls).toBe(2);
      state = svc.snapshotSync();
      const runs = [...(state.contracts?.runs.values() ?? [])].filter(run => run.taskId === d.id && run.origin === 'd-gate');
      expect(runs).toHaveLength(2);
      expect(new Set(runs.map(run => run.requestId)).size).toBe(2);
      expect(state.contracts?.failureLedger.size).toBe(0);
      expect(state.events.filter(event => event.taskId === d.id && event.kind === 'task/completed')).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('continues the same D task after committing a required policy input', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kbp-v2-exact-file-')));
    const repo = join(root, 'repo');
    const wt = join(root, 'feature');
    mkdirSync(repo);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', 'tester');
    git(repo, 'config', 'user.email', 'tester@example.invalid');
    mkdirSync(join(repo, 'tests'));
    mkdirSync(join(repo, 'analysis'));
    writeFileSync(join(repo, 'tests', 'a.test.ts'), 'assert(true);\n');
    writeFileSync(join(repo, 'analysis', 'source.md'), 'Approved source A\n');
    writeFileSync(join(repo, 'analysis', 'policy.txt'), 'Independent policy input\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'baseline');
    const baseline = git(repo, 'rev-parse', 'HEAD').trim();
    git(repo, 'worktree', 'add', '-b', 'feature/contract', wt);
    const targetBranch = git(repo, 'branch', '--show-current').trim();

    const ctx = new Context();
    let shellCalls = 0;
    ctx.provide('shell' as never, {
      resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
      execute: async () => {
        shellCalls += 1;
        return {
          kill: () => true,
          result: async () => ({
            exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
            stdout: { text: 'Tests: 1 passed', truncated: false },
            stderr: { text: '', truncated: false },
          }),
        };
      },
    } as never);
    const providerCfg = contractV2ProviderConfig(join(root, 'storage'));
    const configProvider = new ConfigProvider(ctx, providerCfg, join(root, 'cfg'));
    const provider = providerWithInternalExecution(ctx, providerCfg, configProvider);
    const acceptanceArtifacts = new MemoryExecutionArtifacts();
    provider.setContractArtifactStore(acceptanceArtifacts);
    const svc = provider.service;
    try {
      const f = contractFixture();
      const policyBody = {
        ...f.policy.body,
        repo: { ...f.policy.body.repo, repoDir: realpathSync(repo), commonGitDir: null, baselineSha: git(repo, 'rev-parse', 'HEAD').trim(), targetBranch },
        exactFiles: ['analysis/policy.txt'],
        verificationRequirements: [f.policy.body.verificationRequirements[0]!],
        runnerConstraints: [],
      };
      const policyRef = { ...f.policy.ref, digest: canonicalDigest(policyBody) };
      const policy = { ...f.policy, ref: policyRef, body: policyBody };
      const approval = {
        ...f.index.approvals.get('approval-a')!,
        candidateDigest: policyRef.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: realpathSync(repo) },
      };
      const approvedPolicy = { ...policy, sourceRefs: [approval.id], ref: policyRef };
      const admission = approvedPolicyAdmission(approvedPolicy, approval);
      await persistFixtureAcceptanceDecision(svc, admission.v2Admission, acceptanceArtifacts);
      const chain = await svc.createChain({
        title: 'v2 commit content', ownerSessionId: 'owner',
        workspaceDir: realpathSync(repo),
        v2Admission: admission.v2Admission,
        approvedPolicy: admission.approvedPolicy,
      }, 'human');
      const card = await svc.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await svc.addSpecCardAttachment(card.id, {
        name: 'repository', kind: 'file-prefetch', ref: realpathSync(repo),
      }, 'v');
      await svc.approveSpecCard(card.id, 'human');
      const item = {
        ...f.item, argv: ['npm', 'test'], cwd: '.', sourceRefs: ['analysis/source.md'],
        selection: { kind: 'files' as const, values: ['analysis/policy.txt', 'tests/a.test.ts'] },
      };
      const planBody = {
        ...f.plan.body, policyRef, items: [item], constraintEvidence: [],
        artifactRefs: [], bootstrap: [], dependencies: [],
      };
      const planRef = { ...f.plan.ref, digest: canonicalDigest(planBody) };
      const plan = { ...f.plan, ref: planRef, body: planBody, sourceRefs: ['analysis/source.md'] };
      await svc.appendContractEvent({
        type: 'contract/policy-approved', chainId: chain.id, policy: approvedPolicy, approval,
      }, null);
      const producer = await createGateFixtureTask(svc, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      }, 'v');
      await svc.appendContractEvent({
        type: 'contract/plan-proposed', chainId: chain.id, plan, producerTaskId: producer.id,
      }, producer.id);
      await svc.appendContractEvent({
        type: 'contract/plan-adopted', chainId: chain.id, planRef,
        expectedPolicyRef: policyRef, expectedPlanRef: null, basisRefs: ['pt-pass'],
        budgetSnapshot: { [item.obligationIds[0]!]: 5 },
        obligationBindings: [{ itemId: item.id, obligationIds: item.obligationIds, basisRefs: ['approved'] }],
      }, null);
      const d = await createGateFixtureTask(svc, {
        chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute',
        body: `TARGET_REPO=${realpathSync(repo)}`, parents: [producer.id],
      }, 'v');
      const redRunRef = await captureRed(svc, acceptanceArtifacts, d.id, wt, item.id, item.selection.values);
      const handoff = (commitHash: string, redRunRef: string): Handoff => ({
        summary: 'implementation complete',
        metadata: {
          changed_files: ['tests/a.test.ts'],
          commit_hash: commitHash,
          branch: 'feature/contract', worktree_dir: realpathSync(wt),
          tdd: {
            items: [{
              itemId: item.id,
              selectedFiles: ['analysis/policy.txt', 'tests/a.test.ts'],
              redRunRef, analysisEvidenceRefs: ['tests/a.test.ts# assertion inspected before implementation'],
            }],
          },
        },
        completedAt: Date.now(),
      });

      writeFileSync(join(wt, 'analysis', 'policy.txt'), 'Independent policy input changed for GREEN\n');
      await expect(svc.completeTask(d.id, handoff(baseline, redRunRef), 'd', { boundTaskId: d.id }))
        .rejects.toThrow(/current input binding changed before completed/);
      expect(shellCalls).toBe(1);
      let state = svc.snapshotSync();
      expect(state.tasks.get(d.id)?.status).toBe('running');
      expect(state.events.filter(event => event.taskId === d.id && event.kind === 'task/blocked')).toHaveLength(0);
      expect(state.events.filter(event => event.taskId === d.id && event.kind === 'task/completed')).toHaveLength(0);
      expect(state.events.filter(event => event.taskId === d.id && event.kind === 'task/completion-rejected').at(-1)?.payload)
        .toMatchObject({ code: 'contract-v2-input-binding-changed', fields: ['run', 'inputs'] });
      expect(state.contracts?.failureLedger.size).toBe(0);
      const staleRun = [...(state.contracts?.runs.values() ?? [])].find(run => run.taskId === d.id && run.origin === 'd-gate')!;
      expect([...(state.contracts?.assessments.values() ?? [])]
        .find(assessment => assessment.runId === staleRun.id
          && assessment.id === `stale-at-completion-${staleRun.id}`)?.category).toBe('stale');

      git(wt, 'add', 'analysis/policy.txt');
      git(wt, 'commit', '-m', 'commit exact policy input');
      const corrected = git(wt, 'rev-parse', 'HEAD').trim();
      await svc.completeTask(d.id, handoff(corrected, redRunRef), 'd', { boundTaskId: d.id });
      expect(shellCalls).toBe(2);
      state = svc.snapshotSync();
      const runs = [...(state.contracts?.runs.values() ?? [])].filter(run => run.taskId === d.id && run.origin === 'd-gate');
      expect(runs).toHaveLength(2);
      expect(new Set(runs.map(run => run.requestId)).size).toBe(2);
      expect(state.contracts?.failureLedger.size).toBe(0);
      expect(state.events.filter(event => event.taskId === d.id && event.kind === 'task/completed')).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('retries a stale same-commit GREEN with a fresh request generation without double-debit', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kbp-v2-stale-recovery-')));
    const repo = join(root, 'repo');
    const wt = join(root, 'feature');
    mkdirSync(repo);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', 'tester');
    git(repo, 'config', 'user.email', 'tester@example.invalid');
    mkdirSync(join(repo, 'tests'));
    mkdirSync(join(repo, 'analysis'));
    writeFileSync(join(repo, 'tests', 'a.test.ts'), 'assert(true);\n');
    writeFileSync(join(repo, 'analysis', 'source.md'), 'Approved source A\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'baseline');
    git(repo, 'worktree', 'add', '-b', 'feature/contract', wt);
    const targetBranch = git(repo, 'branch', '--show-current').trim();

    const ctx = new Context();
    let shellCalls = 0;
    ctx.provide('shell' as never, {
      resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
      execute: async () => {
        shellCalls += 1;
        if (shellCalls === 1) {
          writeFileSync(join(wt, 'tests', 'a.test.ts'), 'assert(true);\n// changed during run\n');
        }
        return {
          kill: () => true,
          result: async () => ({
            exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
            stdout: { text: 'Tests: 1 passed', truncated: false },
            stderr: { text: '', truncated: false },
          }),
        };
      },
    } as never);
    const providerCfg = contractV2ProviderConfig(join(root, 'storage'));
    const configProvider = new ConfigProvider(ctx, providerCfg, join(root, 'cfg'));
    const provider = providerWithInternalExecution(ctx, providerCfg, configProvider);
    const acceptanceArtifacts = new MemoryExecutionArtifacts();
    provider.setContractArtifactStore(acceptanceArtifacts);
    const svc = provider.service;
    try {
      const f = contractFixture();
      const policyBody = {
        ...f.policy.body,
        repo: { ...f.policy.body.repo, repoDir: realpathSync(repo), commonGitDir: null, baselineSha: git(repo, 'rev-parse', 'HEAD').trim(), targetBranch },
        exactFiles: [], verificationRequirements: [f.policy.body.verificationRequirements[0]!],
        runnerConstraints: [],
      };
      const policyRef = { ...f.policy.ref, digest: canonicalDigest(policyBody) };
      const policy = { ...f.policy, ref: policyRef, body: policyBody };
      const approval = {
        ...f.index.approvals.get('approval-a')!,
        candidateDigest: policyRef.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: realpathSync(repo) },
      };
      const admission = approvedPolicyAdmission(policy, approval);
      await persistFixtureAcceptanceDecision(svc, admission.v2Admission, acceptanceArtifacts);
      const chain = await svc.createChain({
        title: 'v2 stale recovery', ownerSessionId: 'owner',
        workspaceDir: realpathSync(repo),
        v2Admission: admission.v2Admission,
        approvedPolicy: admission.approvedPolicy,
      }, 'human');
      const card = await svc.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await svc.addSpecCardAttachment(card.id, {
        name: 'repository', kind: 'file-prefetch', ref: realpathSync(repo),
      }, 'v');
      await svc.approveSpecCard(card.id, 'human');
      const item = {
        ...f.item, argv: ['npm', 'test'], cwd: '.', sourceRefs: ['analysis/source.md'],
        selection: { kind: 'files' as const, values: ['tests/a.test.ts'] },
      };
      const planBody = {
        ...f.plan.body, policyRef, items: [item], constraintEvidence: [],
        artifactRefs: [], bootstrap: [], dependencies: [],
      };
      const planRef = { ...f.plan.ref, digest: canonicalDigest(planBody) };
      const plan = { ...f.plan, ref: planRef, body: planBody, sourceRefs: ['analysis/source.md'] };
      await svc.appendContractEvent({
        type: 'contract/policy-approved', chainId: chain.id, policy, approval,
      }, null);
      const producer = await createGateFixtureTask(svc, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      }, 'v');
      await svc.appendContractEvent({
        type: 'contract/plan-proposed', chainId: chain.id, plan, producerTaskId: producer.id,
      }, producer.id);
      await svc.appendContractEvent({
        type: 'contract/plan-adopted', chainId: chain.id, planRef,
        expectedPolicyRef: policyRef, expectedPlanRef: null, basisRefs: ['pt-pass'],
        budgetSnapshot: { [item.obligationIds[0]!]: 5 },
        obligationBindings: [{ itemId: item.id, obligationIds: item.obligationIds, basisRefs: ['approved'] }],
      }, null);
      const d = await createGateFixtureTask(svc, {
        chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute',
        body: `TARGET_REPO=${realpathSync(repo)}`, parents: [producer.id],
      }, 'v');
      const redRunRef = await captureRed(svc, acceptanceArtifacts, d.id, wt, item.id, item.selection.values);
      const handoff: Handoff = {
        summary: 'same commit stale retry',
        metadata: {
          changed_files: ['tests/a.test.ts'],
          commit_hash: git(wt, 'rev-parse', 'HEAD').trim(),
          branch: 'feature/contract', worktree_dir: realpathSync(wt),
          tdd: {
            items: [{ itemId: item.id, selectedFiles: ['tests/a.test.ts'], redRunRef,
              analysisEvidenceRefs: ['tests/a.test.ts# assertion inspected before implementation'] }],
          },
        },
        completedAt: Date.now(),
      };
      await expect(svc.completeTask(d.id, handoff, 'd', { boundTaskId: d.id }))
        .rejects.toThrow(/green-stale/);
      expect(shellCalls).toBe(1);
      expect(svc.snapshotSync().tasks.get(d.id)?.status).toBe('interrupted');
      expect(svc.snapshotSync().events.filter(event => event.taskId === d.id && event.kind === 'task/blocked')).toHaveLength(0);
      const staleRun = [...svc.snapshotSync().contracts!.runs.values()].find(run => run.origin === 'd-gate')!;
      writeFileSync(join(wt, 'tests', 'a.test.ts'), 'assert(true);\n');
      await continueGateTask(svc, d.id, 'restore-input');
      const done = await svc.completeTask(d.id, handoff, 'd', { boundTaskId: d.id });
      expect(done.status).toBe('done');
      expect(shellCalls).toBe(2);
      const runs = [...svc.snapshotSync().contracts!.runs.values()]
        .filter(run => run.taskId === d.id && run.origin === 'd-gate')
        .sort((left, right) => left.endedAt - right.endedAt);
      expect(runs).toHaveLength(2);
      expect(runs[0]).toEqual(staleRun);
      expect(runs[1]!.requestId).not.toBe(runs[0]!.requestId);
      expect(svc.snapshotSync().contracts!.failureLedger.size).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('continues after an infrastructure GREEN interruption under a fresh generation', { timeout: 60_000 }, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kbp-v2-infra-recovery-')));
    const repo = join(root, 'repo');
    const wt = join(root, 'feature');
    mkdirSync(repo);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', 'tester');
    git(repo, 'config', 'user.email', 'tester@example.invalid');
    mkdirSync(join(repo, 'tests'));
    mkdirSync(join(repo, 'analysis'));
    writeFileSync(join(repo, 'tests', 'a.test.ts'), 'assert(true);\n');
    writeFileSync(join(repo, 'analysis', 'source.md'), 'Approved source A\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'baseline');
    git(repo, 'worktree', 'add', '-b', 'feature/contract', wt);
    const targetBranch = git(repo, 'branch', '--show-current').trim();

    const ctx = new Context();
    let shellCalls = 0;
    ctx.provide('shell' as never, {
      resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
      execute: async () => {
        shellCalls += 1;
        const currentCall = shellCalls;
        return {
          kill: () => true,
          result: async () => ({
            ...(currentCall === 1
              ? (() => { throw new Error('spawn projection failed'); })()
              : {
                  exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
                  stdout: { text: 'Tests: 1 passed', truncated: false },
                  stderr: { text: '', truncated: false },
                }),
          }),
        };
      },
    } as never);
    const providerCfg = contractV2ProviderConfig(join(root, 'storage'));
    const configProvider = new ConfigProvider(ctx, providerCfg, join(root, 'cfg'));
    const provider = providerWithInternalExecution(ctx, providerCfg, configProvider);
    const acceptanceArtifacts = new MemoryExecutionArtifacts();
    provider.setContractArtifactStore(acceptanceArtifacts);
    const svc = provider.service;
    try {
      const f = contractFixture();
      const policyBody = {
        ...f.policy.body,
        repo: { ...f.policy.body.repo, repoDir: realpathSync(repo), commonGitDir: null, baselineSha: git(repo, 'rev-parse', 'HEAD').trim(), targetBranch },
        exactFiles: [], verificationRequirements: [f.policy.body.verificationRequirements[0]!],
        runnerConstraints: [],
      };
      const policyRef = { ...f.policy.ref, digest: canonicalDigest(policyBody) };
      const policy = { ...f.policy, ref: policyRef, body: policyBody };
      const approval = {
        ...f.index.approvals.get('approval-a')!,
        candidateDigest: policyRef.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: realpathSync(repo) },
      };
      const admission = approvedPolicyAdmission(policy, approval);
      await persistFixtureAcceptanceDecision(svc, admission.v2Admission, acceptanceArtifacts);
      const chain = await svc.createChain({
        title: 'v2 infrastructure recovery', ownerSessionId: 'owner',
        workspaceDir: realpathSync(repo),
        v2Admission: admission.v2Admission,
        approvedPolicy: admission.approvedPolicy,
      }, 'human');
      const card = await svc.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await svc.addSpecCardAttachment(card.id, {
        name: 'repository', kind: 'file-prefetch', ref: realpathSync(repo),
      }, 'v');
      await svc.approveSpecCard(card.id, 'human');
      const item = {
        ...f.item, argv: ['npm', 'test'], cwd: '.', sourceRefs: ['analysis/source.md'],
        selection: { kind: 'files' as const, values: ['tests/a.test.ts'] },
      };
      const planBody = {
        ...f.plan.body, policyRef, items: [item], constraintEvidence: [],
        artifactRefs: [], bootstrap: [], dependencies: [],
      };
      const planRef = { ...f.plan.ref, digest: canonicalDigest(planBody) };
      const plan = { ...f.plan, ref: planRef, body: planBody, sourceRefs: ['analysis/source.md'] };
      await svc.appendContractEvent({
        type: 'contract/policy-approved', chainId: chain.id, policy, approval,
      }, null);
      const producer = await createGateFixtureTask(svc, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      }, 'v');
      await svc.appendContractEvent({
        type: 'contract/plan-proposed', chainId: chain.id, plan, producerTaskId: producer.id,
      }, producer.id);
      await svc.appendContractEvent({
        type: 'contract/plan-adopted', chainId: chain.id, planRef,
        expectedPolicyRef: policyRef, expectedPlanRef: null, basisRefs: ['pt-pass'],
        budgetSnapshot: { [item.obligationIds[0]!]: 5 },
        obligationBindings: [{ itemId: item.id, obligationIds: item.obligationIds, basisRefs: ['approved'] }],
      }, null);
      const d = await createGateFixtureTask(svc, {
        chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute',
        body: `TARGET_REPO=${realpathSync(repo)}`, parents: [producer.id],
      }, 'v');
      const redRunRef = await captureRed(svc, acceptanceArtifacts, d.id, wt, item.id, item.selection.values);
      const handoff: Handoff = {
        summary: 'infrastructure recovery',
        metadata: {
          changed_files: ['tests/a.test.ts'],
          commit_hash: git(wt, 'rev-parse', 'HEAD').trim(),
          branch: 'feature/contract', worktree_dir: realpathSync(wt),
          tdd: {
            items: [{ itemId: item.id, selectedFiles: ['tests/a.test.ts'], redRunRef,
              analysisEvidenceRefs: ['tests/a.test.ts# assertion inspected before implementation'] }],
          },
        },
        completedAt: Date.now(),
      };
      await expect(svc.completeTask(d.id, handoff, 'd', { boundTaskId: d.id }))
        .rejects.toThrow(/green-infrastructure/);
      expect(shellCalls).toBe(1);
      const firstState = svc.snapshotSync();
      const firstRun = [...firstState.contracts!.runs.values()].find(run => run.taskId === d.id && run.origin === 'd-gate')!;
      const firstAssessment = [...firstState.contracts!.assessments.values()]
        .find(assessment => assessment.runId === firstRun.id)!;
      expect(firstAssessment.category).toBe('infrastructure');
      expect(firstState.tasks.get(d.id)?.status).toBe('interrupted');
      expect(firstState.events.filter(event => event.taskId === d.id && event.kind === 'task/blocked')).toHaveLength(0);
      expect([...firstState.runtime.interruptions.values()]).toContainEqual(expect.objectContaining({
        target: { kind: 'task', chainId: d.chainId, taskId: d.id },
        code: 'runtime-unavailable', category: 'environment-unavailable', source: 'gate',
        detail: expect.stringContaining('green-infrastructure'),
      }));
      expect(firstState.contracts!.failureLedger.size).toBe(0);

      await continueGateTask(svc, d.id, 'host-shell-recovered');
      const done = await svc.completeTask(d.id, handoff, 'd', { boundTaskId: d.id });
      expect(done.status).toBe('done');
      expect(shellCalls).toBe(2);
      const finalState = svc.snapshotSync();
      const runs = [...finalState.contracts!.runs.values()]
        .filter(run => run.taskId === d.id && run.origin === 'd-gate')
        .sort((left, right) => left.endedAt - right.endedAt);
      expect(runs).toHaveLength(2);
      expect(runs[0]).toEqual(firstRun);
      expect(runs[1]!.requestId).not.toBe(runs[0]!.requestId);
      // The recovered run's own report shows executed passing cases, so it is
      // the satisfied GREEN that lets the completion through.
      expect([...finalState.contracts!.assessments.values()]
        .find(assessment => assessment.runId === runs[1]!.id)?.category).toBe('satisfied');
      expect([...finalState.contracts!.assessments.values()]
        .find(assessment => assessment.runId === firstRun.id)).toEqual(firstAssessment);
      expect(finalState.contracts!.failureLedger.size).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
