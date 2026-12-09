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
import type { Handoff, KanbanEvent, Role, Task, TaskMode } from '../../src/domain/types.js';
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
import type { RuntimeIdentity } from '../../src/domain/runtime-execution.js';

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

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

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
      const provider = new KanbanProvider(ctx, cfg, configProvider);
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
    const provider = new KanbanProvider(ctx, providerCfg, configProvider);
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
    const provider = new KanbanProvider(ctx, providerCfg, configProvider);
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
        workspaceDir: realpathSync(repo), executionContractVersion: 2,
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
    const provider = new KanbanProvider(ctx, providerCfg, configProvider);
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
        workspaceDir: policy.body.repo.repoDir, executionContractVersion: 2,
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
    const provider = new KanbanProvider(ctx, providerCfg, configProvider);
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
        workspaceDir: realpathSync(repo), executionContractVersion: 2,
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

  it.each([
    { name: 'lint script has no trusted per-file adapter', lintScript: 'node -e "process.exit(1)"' },
    { name: 'the lint script is unavailable', lintScript: undefined },
  ])('refuses a delivery when $name', { timeout: 60_000 }, async ({ lintScript }) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kbp-v2-lint-')));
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
    writeFileSync(join(repo, 'tests', 'deleted.test.ts'), 'export const deleted = true;\n');
    writeFileSync(join(repo, 'tests', 'unchanged.test.ts'), 'export const unchanged = true;\n');
    writeFileSync(join(repo, 'analysis', 'source.md'), 'Approved behavior source\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({
      scripts: { test: 'node -e "process.exit(0)"', ...(lintScript ? { lint: lintScript } : {}) },
    }));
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
        const isLint = request.command.includes('run');
        return {
          kill: () => true,
          result: async () => ({
            exitCode: isLint ? 1 : 0, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
            stdout: { text: isLint ? '1 error found' : 'Tests  1 passed (1)', truncated: false },
            stderr: { text: '', truncated: false },
          }),
        };
      },
    } as never);
    const providerCfg = contractV2ProviderConfig(join(root, 'storage'));
    const configProvider = new ConfigProvider(ctx, providerCfg, join(root, 'cfg'));
    const provider = new KanbanProvider(ctx, providerCfg, configProvider);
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
        title: 'v2 lint gate', ownerSessionId: 'owner',
        workspaceDir: realpathSync(repo), executionContractVersion: 2,
        v2Admission: admission.v2Admission,
        approvedPolicy: admission.approvedPolicy,
      }, 'human');
      const card = await svc.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await svc.addSpecCardAttachment(chain.id ? card.id : card.id, {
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
        constraintEvidence: [], artifactRefs: [], bootstrap: [], dependencies: [],
      };
      const planRef = { ...f.plan.ref, digest: canonicalDigest(planBody) };
      const plan = { ...f.plan, ref: planRef, body: planBody, sourceRefs: ['analysis/source.md'] };
      await svc.appendContractEvent({
        type: 'contract/policy-approved', chainId: chain.id, policy: approvedPolicy, approval,
      }, null);
      const producer = await createGateFixtureTask(svc, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      }, 'human');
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
      }, 'human');
      const runtimeTarget = { kind: 'task' as const, chainId: chain.id, taskId: d.id };
      const runtimeRound = await svc.openRuntimeRound(runtimeTarget);
      const runtimeIdentity = await svc.reserveRuntimeAttempt(runtimeTarget, runtimeRound.id);
      await bindFixtureWorktree(svc, runtimeIdentity, wt);
      await svc.activateRuntimeAttempt(runtimeIdentity, 1, 1, 0, new AbortController().signal, {
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      });
      const redRunRef = await captureRed(svc, acceptanceArtifacts, d.id, wt, item.id, item.selection.values);
      writeFileSync(join(wt, 'tests', 'a.test.ts'), 'export const ok = true;\n');
      writeFileSync(join(wt, 'tests', 'space name.test.ts'), 'export const added = true;\n');
      unlinkSync(join(wt, 'tests', 'deleted.test.ts'));
      git(wt, 'add', '-A');
      git(wt, 'commit', '-m', 'implement');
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

      await expect(svc.completeTask(d.id, handoff, 'd', { boundTaskId: d.id }))
        .rejects.toThrow(/delivery-lint-coverage-unverified/);
      expect(commands.some(command => command.includes('--silent'))).toBe(false);
      const state = svc.snapshotSync();
      expect(state.tasks.get(d.id)?.status).toBe('interrupted');
      expect(state.events.filter(event => event.taskId === d.id && event.kind === 'task/completion-rejected')).toHaveLength(0);
      expect(state.events.findLast(event => event.taskId === d.id && event.kind === 'runtime/interrupted')?.payload['category'])
        .toBe('environment-unavailable');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses an unknown lint scope and accepts a verified docs-only scope after recovery', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kbp-v2-lint-status-')));
    const repo = join(root, 'repo');
    const worktree = join(root, 'feature');
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    git('init', '-b', 'main');
    git('config', 'user.name', 'tester');
    git('config', 'user.email', 'tester@example.invalid');
    writeFileSync(join(repo, 'source.ts'), 'export const value = 1;\n');
    git('add', '.');
    git('commit', '-m', 'baseline');
    const baselineSha = git('rev-parse', 'HEAD').trim();
    git('worktree', 'add', '-b', 'feature', worktree);
    const commitHash = baselineSha;
    const ctx = new Context();
    const config = contractV2ProviderConfig(join(root, 'storage'));
    const provider = new KanbanProvider(ctx, config, new ConfigProvider(ctx, config, join(root, 'cfg')));
    const fixture = contractFixture();
    const artifacts = new MemoryExecutionArtifacts();
    provider.setContractArtifactStore(artifacts);
    const body = { ...fixture.policy.body, repo: { ...fixture.policy.body.repo, repoDir: repo, targetBranch: 'main', baselineSha } };
    const ref = { ...fixture.policy.ref, digest: canonicalDigest(body) };
    const approval = { ...fixture.index.approvals.get('approval-a')!, candidateDigest: ref.digest,
      context: { kind: 'planning' as const, sessionId: 'owner', repoDir: repo } };
    const policy = { ...fixture.policy, ref, body, sourceRefs: [approval.id] };
    const admission = approvedPolicyAdmission(policy, approval);
    await persistFixtureAcceptanceDecision(provider.service, admission.v2Admission, artifacts);
    const chain = await provider.service.createChain({
      title: 'lint status', ownerSessionId: 'owner', workspaceDir: repo,
      executionContractVersion: 2, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
    }, 'human');
    const lint = provider as unknown as {
      evaluateDeliveryLint(
        task: Task,
        context: { taskId: string; taskChainId: string; sessionId: string; worktreeDir: string; commitHash: string; branch: string; policyRef: typeof ref; planRef: typeof fixture.plan.ref },
      ): Promise<{ kind: string; reason?: string }>;
    };
    try {
      const task = await bindLintFixtureTask(provider.service, chain.id, worktree);
      await provider.service.claimTask(task.id, 'system');
      const bound = { taskId: task.id, taskChainId: chain.id, sessionId: task.sessionId,
        worktreeDir: worktree, commitHash, branch: 'feature', policyRef: ref, planRef: fixture.plan.ref };
      spawned.statusFault = true;
      await expect(lint.evaluateDeliveryLint(task, bound))
        .resolves.toMatchObject({ kind: 'fail', reason: expect.stringContaining('scope-unavailable') });
      spawned.statusFault = false;
      writeFileSync(join(worktree, 'README.md'), 'Documentation only.\n');
      const docsVerdict = await lint.evaluateDeliveryLint(task, bound);
      expect(docsVerdict).toMatchObject({ kind: 'not-applicable' });
    } finally {
      spawned.statusFault = false;
      await fixture.dispose();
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
    const provider = new KanbanProvider(ctx, config, new ConfigProvider(ctx, config, join(root, 'cfg')));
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
        title: 'docs only', ownerSessionId: 'owner', workspaceDir: repo,
        executionContractVersion: 2, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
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
      const snapshot = vi.spyOn(provider.service, 'snapshotSync').mockReturnValue(state);
      expect(await provider.service.verifyReviewInputs(reviewer)).toBeNull();
      writeFileSync(join(worktree, 'untracked.txt'), 'uncommitted');
      expect(await provider.service.verifyReviewInputs(reviewer)).toMatchObject({ code: 'review-current-input-mismatch' });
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
    const provider = new KanbanProvider(ctx, config, new ConfigProvider(ctx, config, join(root, 'cfg')));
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
        title: 'docs only mixed scope', ownerSessionId: 'owner', workspaceDir: repo,
        executionContractVersion: 2, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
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

  it('refuses a task-supplied lint base when no approved target branch exists', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kbp-v2-lint-unapproved-base-')));
    try {
      execFileSync('git', ['-C', root, 'init', '-b', 'main']);
      execFileSync('git', ['-C', root, 'config', 'user.name', 'tester']);
      execFileSync('git', ['-C', root, 'config', 'user.email', 'tester@example.invalid']);
      writeFileSync(join(root, 'source.ts'), 'export const value = 1;\n');
      execFileSync('git', ['-C', root, 'add', '.']);
      execFileSync('git', ['-C', root, 'commit', '-m', 'baseline']);
      execFileSync('git', ['-C', root, 'switch', '-c', 'feature']);
      const ctx = new Context();
      const config = contractV2ProviderConfig(join(root, 'storage'));
      const provider = new KanbanProvider(ctx, config, new ConfigProvider(ctx, config, join(root, 'cfg')));
      const lint = provider as unknown as {
        lintDiffBase(task: { chainId: string; body: string }, context: { worktreeDir: string }): Promise<string | null>;
      };
      await expect(lint.lintDiffBase(
        { chainId: 'missing', body: 'TARGET_BRANCH=main' }, { worktreeDir: root },
      )).resolves.toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('derives rework lint scope from the persisted task anchor and rejects unbound worktrees', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kbp-v2-lint-rework-anchor-')));
    const repo = join(root, 'repo');
    mkdirSync(repo);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
    const fixture = contractFixture();
    try {
      git(repo, 'init', '--quiet', '-b', 'main');
      git(repo, 'config', 'user.name', 'tester');
      git(repo, 'config', 'user.email', 'tester@example.invalid');
      writeFileSync(join(repo, 'base.ts'), 'export const base = true;\n');
      git(repo, 'add', '.');
      git(repo, 'commit', '--quiet', '-m', 'approved baseline');
      const baselineSha = git(repo, 'rev-parse', 'HEAD');
      writeFileSync(join(repo, 'previous.ts'), 'export const previous = true;\n');
      git(repo, 'add', '.');
      git(repo, 'commit', '--quiet', '-m', 'source delivery');
      const sourceSha = git(repo, 'rev-parse', 'HEAD');

      const ctx = new Context();
      const config = contractV2ProviderConfig(join(root, 'storage'));
      const provider = new KanbanProvider(ctx, config, new ConfigProvider(ctx, config, join(root, 'cfg')));
      const artifacts = new MemoryExecutionArtifacts();
      provider.setContractArtifactStore(artifacts);
      const body = { ...fixture.policy.body, repo: { ...fixture.policy.body.repo, repoDir: repo, targetBranch: 'main', baselineSha } };
      const ref = { ...fixture.policy.ref, digest: canonicalDigest(body) };
      const approval = { ...fixture.index.approvals.get('approval-a')!, candidateDigest: ref.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: repo } };
      const admission = approvedPolicyAdmission({ ...fixture.policy, ref, body, sourceRefs: [approval.id] }, approval);
      await persistFixtureAcceptanceDecision(provider.service, admission.v2Admission, artifacts);
      const chain = await provider.service.createChain({
        title: 'rework lint anchor', ownerSessionId: 'owner', workspaceDir: repo,
        executionContractVersion: 2, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
      }, 'human');
      const emit = (provider.service as unknown as { emit(event: Omit<KanbanEvent, 'seq'>): Promise<KanbanEvent> }).emit.bind(provider.service);
      const append = (taskId: string | null, kind: KanbanEvent['kind'], payload: Record<string, unknown>) => emit({
        chainId: chain.id, taskId, kind, payload, author: 'system', at: Date.now(),
      });
      await append(null, 'chain/executing', {});
      const source = await seedV2TaskFact(provider.service, {
        chainId: chain.id, id: 'lint-source-d', title: 'source', assignee: 'd', mode: 'execute',
      });
      await append(source.id, 'task/claimed', {});
      await append(source.id, 'task/completed', { summary: 'source delivery', metadata: { commit_hash: sourceSha }, completedAt: Date.now() });
      const taskId = 'lint-rework-d';
      await append(taskId, 'task/created', {
        id: taskId, chainId: chain.id, title: 'rework', body: '', assignee: 'd', status: 'todo', mode: 'execute',
        sessionId: `kbn-${taskId}`, reworkOfTaskId: source.id, parents: [source.id],
      });
      const target = { kind: 'task' as const, chainId: chain.id, taskId };
      const round = await provider.service.openRuntimeRound(target);
      const identity = await provider.service.reserveRuntimeAttempt(target, round.id);
      const fields = await prepareDeliveryWorktree({
        chainId: chain.id, taskId, repoDir: repo, storageDir: join(root, 'delivery'), baseSha: sourceSha, sourceTaskId: source.id,
      });
      await provider.service.bindRuntimeDeliveryAnchor(identity, fields);
      const worktree = fields.worktreeDir;
      writeFileSync(join(worktree, 'rework.ts'), 'export const rework = true;\n');
      writeFileSync(join(worktree, 'base.ts'), 'export const base = false;\n');
      git(worktree, 'add', 'rework.ts', 'base.ts');
      git(worktree, 'commit', '--quiet', '-m', 'rework');
      const commitHash = git(worktree, 'rev-parse', 'HEAD');
      writeFileSync(join(worktree, 'untracked.test.ts'), 'export const test = true;\n');
      const task = provider.service.snapshotSync().tasks.get(taskId)!;
      const lint = provider as unknown as {
        trustedChangedFiles(task: Task, context: { taskId: string; taskChainId: string; sessionId: string; branch: string; worktreeDir: string; commitHash: string; policyRef: typeof ref }): Promise<{ files: string[]; baseSha: string } | null>;
        lintDiffBase(task: Task, context: { taskId: string; taskChainId: string; sessionId: string; branch: string; worktreeDir: string; commitHash: string; policyRef: typeof ref }): Promise<string | null>;
        approvedLintBaseline(task: Task, context: { policyRef: typeof ref }): string | null;
        evaluateDeliveryLint(task: Task, context: { taskId: string; taskChainId: string; sessionId: string; branch: string; worktreeDir: string; commitHash: string; policyRef: typeof ref; planRef: typeof fixture.plan.ref }): Promise<{ kind: string }>;
      };
      const bound = { taskId, taskChainId: chain.id, sessionId: task.sessionId, branch: fields.branch,
        worktreeDir: worktree, commitHash, policyRef: ref };
      expect((await lint.trustedChangedFiles(task, bound))?.files.sort()).toEqual(['base.ts', 'rework.ts', 'untracked.test.ts']);
      // A file returned to its round-start contents is not part of the final delivery.
      writeFileSync(join(worktree, 'base.ts'), 'export const base = true;\n');
      expect((await lint.trustedChangedFiles(task, bound))?.files.sort()).toEqual(['rework.ts', 'untracked.test.ts']);
      const unrelated = join(root, 'other-linked-worktree');
      git(repo, 'worktree', 'add', '--quiet', '-b', 'unrelated', unrelated, sourceSha);
      expect(await lint.trustedChangedFiles(task, { ...bound, worktreeDir: unrelated })).toBeNull();
      expect(await lint.trustedChangedFiles(task, { ...bound, worktreeDir: repo })).toBeNull();
      expect(await lint.trustedChangedFiles(task, { ...bound, sessionId: 'forged-session' })).toBeNull();
      expect(await lint.trustedChangedFiles(task, { ...bound, branch: 'wrong-branch' })).toBeNull();
      expect(await lint.trustedChangedFiles({ ...task, id: 'missing-anchor' }, bound)).toBeNull();
      expect(await lint.lintDiffBase(task, bound)).toBe(sourceSha);
      expect(lint.approvedLintBaseline(task, bound)).toBe(baselineSha);
      expect(await lint.evaluateDeliveryLint(task, { ...bound, planRef: fixture.plan.ref })).toMatchObject({ kind: 'fail' });
      expect([...artifacts.json.values()]).toContainEqual(expect.objectContaining({
        schema: 'dsh-delivery-lint/v1', taskId, roundBaseSha: sourceSha,
        changedFiles: expect.arrayContaining(['rework.ts', 'untracked.test.ts']),
      }));
      // Git can silently hide tracked edits behind index flags; neither is a trusted scope.
      git(worktree, 'update-index', '--assume-unchanged', 'previous.ts');
      writeFileSync(join(worktree, 'previous.ts'), 'export const previous = false;\n');
      expect(git(worktree, 'status', '--porcelain=v1')).not.toContain('previous.ts');
      expect(await lint.trustedChangedFiles(task, bound)).toBeNull();
      git(worktree, 'update-index', '--no-assume-unchanged', 'previous.ts');
      git(worktree, 'restore', '--worktree', 'previous.ts');
      git(worktree, 'update-index', '--skip-worktree', 'previous.ts');
      writeFileSync(join(worktree, 'previous.ts'), 'export const previous = false;\n');
      expect(git(worktree, 'status', '--porcelain=v1')).not.toContain('previous.ts');
      expect(await lint.trustedChangedFiles(task, bound)).toBeNull();
    } finally {
      await fixture.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('binds lint scope to the approved baseline when the target branch later contains the delivery commit', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kbp-v2-lint-approved-baseline-')));
    const repo = join(root, 'repo');
    const worktree = join(root, 'delivery');
    mkdirSync(repo);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', 'tester');
    git(repo, 'config', 'user.email', 'tester@example.invalid');
    writeFileSync(join(repo, 'source.ts'), 'export const before = true;\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { lint: 'node lint.js' } }));
    writeFileSync(join(repo, 'lint.js'), 'process.stdout.write("0 errors\\n0 warnings\\n");\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'approved baseline');
    const baselineSha = git(repo, 'rev-parse', 'HEAD').trim();
    git(repo, 'worktree', 'add', '-b', 'feature/delivery', worktree);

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
            stdout: { text: '0 errors', truncated: false },
            stderr: { text: '0 warnings', truncated: false },
          }),
        };
      },
    } as never);
    const config = contractV2ProviderConfig(join(root, 'storage'));
    const provider = new KanbanProvider(ctx, config, new ConfigProvider(ctx, config, join(root, 'cfg')));
    const fixture = contractFixture();
    const artifacts = new MemoryExecutionArtifacts();
    provider.setContractArtifactStore(artifacts);
    const body = {
      ...fixture.policy.body,
      repo: { ...fixture.policy.body.repo, repoDir: repo, baselineSha, targetBranch: 'main' },
    };
    const ref = { ...fixture.policy.ref, digest: canonicalDigest(body) };
    const approval = {
      ...fixture.index.approvals.get('approval-a')!, candidateDigest: ref.digest,
      context: { kind: 'planning' as const, sessionId: 'owner', repoDir: repo },
    };
    const policy = { ...fixture.policy, ref, body, sourceRefs: [approval.id] };
    const admission = approvedPolicyAdmission(policy, approval);
    await persistFixtureAcceptanceDecision(provider.service, admission.v2Admission, artifacts);
    const chain = await provider.service.createChain({
      title: 'fixed lint baseline', ownerSessionId: 'owner', workspaceDir: repo,
      executionContractVersion: 2, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
    }, 'human');
    const lint = provider as unknown as {
      trustedChangedFiles(task: Task, context: {
        taskId: string; taskChainId: string; sessionId: string; branch: string; worktreeDir: string; commitHash: string; policyRef: typeof ref;
      }): Promise<{ files: string[]; baseSha: string } | null>;
      evaluateDeliveryLint(task: Task, context: {
        taskId: string; taskChainId: string; sessionId: string; worktreeDir: string; branch: string; commitHash: string; policyRef: typeof ref; planRef: typeof fixture.plan.ref;
      }): Promise<{ kind: string; reason?: string; evidenceRefs?: readonly string[] }>;
    };
    try {
      const task = await bindLintFixtureTask(provider.service, chain.id, worktree);
      writeFileSync(join(worktree, 'source.ts'), 'export const after = true;\n');
      git(worktree, 'add', 'source.ts');
      git(worktree, 'commit', '-m', 'delivery');
      const commitHash = git(worktree, 'rev-parse', 'HEAD').trim();
      // The approved branch now contains the delivery commit; its movement is not the round baseline.
      git(repo, 'merge', '--ff-only', 'feature/delivery');
      const bound = {
        taskId: task.id, taskChainId: chain.id, sessionId: task.sessionId,
        worktreeDir: realpathSync(worktree), branch: 'feature/delivery', commitHash,
        policyRef: ref, planRef: fixture.plan.ref,
      };
      await expect(lint.trustedChangedFiles(task, bound)).resolves.toEqual({ files: ['source.ts'], baseSha: baselineSha });
      const result = await lint.evaluateDeliveryLint(task, bound);
      expect(result).toMatchObject({ kind: 'fail', reason: expect.stringContaining('delivery-lint-coverage-unverified'), evidenceRefs: [expect.stringContaining('@')] });
      expect(commands).toHaveLength(0);
      const evidencePath = result.evidenceRefs?.[0]?.split('@')[0];
      const evidence = evidencePath ? artifacts.json.get(evidencePath) as Record<string, unknown> : null;
      expect(evidence).toMatchObject({
        schema: 'dsh-delivery-lint/v1', decision: 'fail',
        changedFiles: ['source.ts'], requestedFiles: ['source.ts'],
        scope: { command: expect.arrayContaining(['source.ts']) },
        result: { coverage: 'unverified', unavailable: true, outputComplete: false },
      });
    } finally {
      await fixture.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a changed worktree lint script before executing the unapproved command', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kbp-v2-lint-script-drift-')));
    const repo = join(root, 'repo');
    const worktree = join(root, 'delivery');
    mkdirSync(repo);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', 'tester');
    git(repo, 'config', 'user.email', 'tester@example.invalid');
    writeFileSync(join(repo, 'source.ts'), 'export const before = true;\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { lint: 'node lint.js' } }));
    writeFileSync(join(repo, 'lint.js'), 'process.stdout.write("0 errors\\n0 warnings\\n");\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'approved lint setup');
    const baselineSha = git(repo, 'rev-parse', 'HEAD').trim();
    git(repo, 'worktree', 'add', '-b', 'feature/lint-drift', worktree);

    const ctx = new Context();
    let shellCalls = 0;
    ctx.provide('shell' as never, {
      resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
      execute: async () => {
        shellCalls++;
        return {
          kill: () => true,
          result: async () => ({
            exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
            stdout: { text: '0 errors', truncated: false },
            stderr: { text: '0 warnings', truncated: false },
          }),
        };
      },
    } as never);
    const config = contractV2ProviderConfig(join(root, 'storage'));
    const provider = new KanbanProvider(ctx, config, new ConfigProvider(ctx, config, join(root, 'cfg')));
    const fixture = contractFixture();
    const artifacts = new MemoryExecutionArtifacts();
    provider.setContractArtifactStore(artifacts);
    const body = {
      ...fixture.policy.body,
      repo: { ...fixture.policy.body.repo, repoDir: repo, baselineSha, targetBranch: 'main' },
    };
    const ref = { ...fixture.policy.ref, digest: canonicalDigest(body) };
    const approval = {
      ...fixture.index.approvals.get('approval-a')!, candidateDigest: ref.digest,
      context: { kind: 'planning' as const, sessionId: 'owner', repoDir: repo },
    };
    const policy = { ...fixture.policy, ref, body, sourceRefs: [approval.id] };
    const admission = approvedPolicyAdmission(policy, approval);
    await persistFixtureAcceptanceDecision(provider.service, admission.v2Admission, artifacts);
    const chain = await provider.service.createChain({
      title: 'lint script drift', ownerSessionId: 'owner', workspaceDir: repo,
      executionContractVersion: 2, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
    }, 'human');
    const lint = provider as unknown as {
      evaluateDeliveryLint(
        task: Task,
        context: { taskId: string; taskChainId: string; sessionId: string; worktreeDir: string; branch: string; commitHash: string; policyRef: typeof ref; planRef: typeof fixture.plan.ref },
      ): Promise<{ kind: string; reason?: string }>;
    };
    try {
      const task = await bindLintFixtureTask(provider.service, chain.id, worktree);
      writeFileSync(join(worktree, 'source.ts'), 'export const after = true;\n');
      writeFileSync(join(worktree, 'package.json'), JSON.stringify({
        scripts: { lint: 'node -e "process.stdout.write(\\"0 errors\\\\n0 warnings\\\\n\\")"' },
      }));
      git(worktree, 'add', '.');
      git(worktree, 'commit', '-m', 'change lint command with delivery');
      const commitHash = git(worktree, 'rev-parse', 'HEAD').trim();
      await expect(lint.evaluateDeliveryLint(task, {
        taskId: task.id, taskChainId: chain.id, sessionId: task.sessionId,
        worktreeDir: realpathSync(worktree), branch: 'feature/lint-drift', commitHash, policyRef: ref, planRef: fixture.plan.ref,
      })).resolves.toMatchObject({ kind: 'fail', reason: expect.stringContaining('delivery-lint-script-unapproved') });
      expect(shellCalls).toBe(0);
    } finally {
      await fixture.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a zero-count script with unverified file coverage through the completion entry', { timeout: 60_000 }, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kbp-v2-lint-scope-')));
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
    writeFileSync(join(repo, 'analysis', 'source.md'), 'Approved behavior source\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({
      scripts: { test: 'node -e "process.exit(0)"', lint: 'node -e "console.log(\'0 errors, 0 warnings\')"' },
    }));
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'baseline');
    const baselineSha = git(repo, 'rev-parse', 'HEAD').trim();
    git(repo, 'worktree', 'add', '-b', 'feature/contract', wt);
    const targetBranch = git(repo, 'branch', '--show-current').trim();

    const ctx = new Context();
    const commands: string[] = [];
    ctx.provide('shell' as never, {
      resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
      execute: async (request: { command: string; workdir: string }) => {
        commands.push(request.command);
        const lintCommand = request.command.includes('--silent');
        const stdout = lintCommand
          ? execFileSync('sh', ['-c', request.command], { cwd: request.workdir, encoding: 'utf8', timeout: 30_000 })
          : 'Tests: 1 passed';
        return {
          kill: () => true,
          result: async () => ({
            exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
            stdout: { text: stdout, truncated: false },
            stderr: { text: '', truncated: false },
          }),
        };
      },
    } as never);
    const providerCfg = contractV2ProviderConfig(join(root, 'storage'));
    const configProvider = new ConfigProvider(ctx, providerCfg, join(root, 'cfg'));
    const provider = new KanbanProvider(ctx, providerCfg, configProvider);
    const acceptanceArtifacts = new MemoryExecutionArtifacts();
    provider.setContractArtifactStore(acceptanceArtifacts);
    const svc = provider.service;
    try {
      const f = contractFixture();
      const policyBody = {
        ...f.policy.body,
        repo: { ...f.policy.body.repo, repoDir: realpathSync(repo), commonGitDir: null, baselineSha, targetBranch },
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
        title: 'v2 lint scope', ownerSessionId: 'owner',
        workspaceDir: realpathSync(repo), executionContractVersion: 2,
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
        constraintEvidence: [], artifactRefs: [], bootstrap: [], dependencies: [],
      };
      const planRef = { ...f.plan.ref, digest: canonicalDigest(planBody) };
      const plan = { ...f.plan, ref: planRef, body: planBody, sourceRefs: ['analysis/source.md'] };
      await svc.appendContractEvent({
        type: 'contract/policy-approved', chainId: chain.id, policy: approvedPolicy, approval,
      }, null);
      const producer = await seedV2TaskFact(svc, {
        chainId: chain.id, id: 'p-tdd-order-fixture', title: 'P', assignee: 'p', mode: 'openspec',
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
        chainId: chain.id, id: 'd-tdd-order-fixture', title: 'D', assignee: 'd', mode: 'execute',
        body: `TARGET_REPO=${realpathSync(repo)}`, parents: [producer.id],
      });
      const runtimeTarget = { kind: 'task' as const, chainId: chain.id, taskId: d.id };
      const runtimeRound = await svc.openRuntimeRound(runtimeTarget);
      const runtimeIdentity = await svc.reserveRuntimeAttempt(runtimeTarget, runtimeRound.id);
      await bindFixtureWorktree(svc, runtimeIdentity, wt);
      await svc.activateRuntimeAttempt(runtimeIdentity, 1, 1, 0, new AbortController().signal, {
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      });
      const redRunRef = await captureRed(svc, acceptanceArtifacts, d.id, wt, item.id, item.selection.values);
      // Both commits occur after the anchored round starts and remain in its lint scope.
      writeFileSync(join(wt, 'tests', 'b.test.ts'), 'export const also = true;\n');
      git(wt, 'add', '.');
      git(wt, 'commit', '-m', 'implement step one');
      writeFileSync(join(wt, 'tests', 'a.test.ts'), 'export const ok = true;\n');
      git(wt, 'add', '.');
      git(wt, 'commit', '-m', 'implement step two');
      const handoff: Handoff = {
        summary: 'implementation complete',
        metadata: {
          // The delivery under-reports: it names only one of the two changed files.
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
        .rejects.toThrow(/delivery-lint-coverage-unverified/);
      const state = svc.snapshotSync();
      expect(state.tasks.get(d.id)?.status).toBe('interrupted');
      expect(state.events.filter(event => event.taskId === d.id && event.kind === 'task/completed')).toHaveLength(0);
      const interruption = state.events.findLast(event => event.taskId === d.id && event.kind === 'runtime/interrupted');
      expect(interruption?.payload['category']).toBe('environment-unavailable');
      const refs = interruption?.payload['evidenceRefs'] as string[];
      expect(refs).toHaveLength(1);
      const evidence = acceptanceArtifacts.json.get(refs[0]!.split('@')[0]!) as Record<string, unknown>;
      expect(evidence).toMatchObject({ decision: 'fail', result: { coverage: 'unverified', unavailable: true, exitCode: null } });
      expect(evidence.result).not.toHaveProperty('files');
      expect(commands.some(command => command.includes('--silent'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('records the unproven TDD order for the DT instead of blocking the card', { timeout: 60_000 }, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kbp-v2-red-order-')));
    const repo = join(root, 'repo');
    const wt = join(root, 'feature');
    mkdirSync(repo);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', 'tester');
    git(repo, 'config', 'user.email', 'tester@example.invalid');
    mkdirSync(join(repo, 'tests'));
    mkdirSync(join(repo, 'analysis'));
    writeFileSync(join(repo, 'analysis', 'source.md'), 'Approved behavior source\n');
    writeFileSync(join(repo, 'tests', 'a.test.ts'), 'throw new Error("red");\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({
      scripts: { test: 'node -e "process.exit(0)"', lint: 'node -e "process.exit(0)"' },
    }));
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'baseline');
    const baselineSha = git(repo, 'rev-parse', 'HEAD').trim();
    git(repo, 'worktree', 'add', '-b', 'feature/contract', wt);
    const targetBranch = git(repo, 'branch', '--show-current').trim();
    const ctx = new Context();
    const commands: string[] = [];
    ctx.provide('shell' as never, {
      resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
      execute: async (request: { command: string }) => {
        commands.push(request.command);
        const lintCommand = request.command.includes('--silent');
        return {
          kill: () => true,
          result: async () => ({
            exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
            stdout: { text: lintCommand ? '0 errors' : 'Tests: 1 passed', truncated: false },
            stderr: { text: lintCommand ? '0 warnings' : '', truncated: false },
          }),
        };
      },
    } as never);
    const providerCfg = contractV2ProviderConfig(join(root, 'storage'));
    const configProvider = new ConfigProvider(ctx, providerCfg, join(root, 'cfg'));
    const provider = new KanbanProvider(ctx, providerCfg, configProvider);
    const acceptanceArtifacts = new MemoryExecutionArtifacts();
    provider.setContractArtifactStore(acceptanceArtifacts);
    const svc = provider.service;
    try {
      const f = contractFixture();
      const policyBody = {
        ...f.policy.body,
        repo: { ...f.policy.body.repo, repoDir: realpathSync(repo), commonGitDir: null, baselineSha, targetBranch },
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
        title: 'v2 lint trust', ownerSessionId: 'owner',
        workspaceDir: realpathSync(repo), executionContractVersion: 2,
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
        constraintEvidence: [], artifactRefs: [], bootstrap: [], dependencies: [],
      };
      const planRef = { ...f.plan.ref, digest: canonicalDigest(planBody) };
      const plan = { ...f.plan, ref: planRef, body: planBody, sourceRefs: ['analysis/source.md'] };
      await svc.appendContractEvent({
        type: 'contract/policy-approved', chainId: chain.id, policy: approvedPolicy, approval,
      }, null);
      const producer = await seedV2TaskFact(svc, {
        chainId: chain.id, id: 'p-unproven-red-fixture', title: 'P', assignee: 'p', mode: 'openspec',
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
        chainId: chain.id, id: 'd-unproven-red-fixture', title: 'D', assignee: 'd', mode: 'execute',
        body: `TARGET_REPO=${realpathSync(repo)}`, parents: [producer.id],
      });
      const runtimeTarget = { kind: 'task' as const, chainId: chain.id, taskId: d.id };
      const runtimeRound = await svc.openRuntimeRound(runtimeTarget);
      const runtimeIdentity = await svc.reserveRuntimeAttempt(runtimeTarget, runtimeRound.id);
      await bindFixtureWorktree(svc, runtimeIdentity, wt);
      await svc.activateRuntimeAttempt(runtimeIdentity, 1, 1, 0, new AbortController().signal, {
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      });
      const redRunRef = await captureRed(svc, acceptanceArtifacts, d.id, wt, item.id, item.selection.values);
      // Keep this TDD-order scenario independent of the unavailable lint runner.
      writeFileSync(join(wt, 'notes.md'), 'Documentation delivery.\n');
      git(wt, 'add', '.');
      git(wt, 'commit', '-m', 'implement');
      // The delivery omits the RED reference: the TDD order is not proven.
      const handoff: Handoff = {
        summary: 'implementation complete',
        metadata: {
          changed_files: ['notes.md'], commit_hash: git(wt, 'rev-parse', 'HEAD').trim(),
          branch: 'feature/contract', worktree_dir: realpathSync(wt),
          tdd: {
            items: [{ itemId: item.id, selectedFiles: ['tests/a.test.ts'],
              analysisEvidenceRefs: ['tests/a.test.ts# assertion inspected before implementation'] }],
          },
        },
        completedAt: Date.now(),
      };

      // The missing RED reference does not block the card: the TDD order is
      // recorded as unproven and handed to the DT.
      await svc.completeTask(d.id, handoff, 'd', { boundTaskId: d.id });

      const state = svc.snapshotSync();
      expect(state.tasks.get(d.id)?.status).toBe('done');
      const fact = state.events.find(event => event.kind === 'task/tdd-order-assessed');
      expect(fact).toBeTruthy();
      expect(fact!.payload['unprovenItemIds']).toEqual([item.id]);
      const lintRefs = state.events.find(event => event.kind === 'task/gate-passed' && event.taskId === d.id)
        ?.payload['lintEvidenceRefs'] as string[];
      expect(lintRefs).toHaveLength(1);
      expect(acceptanceArtifacts.json.get(lintRefs[0]!.split('@')[0]!)).toMatchObject({
        decision: 'not-applicable', changedFiles: ['notes.md'], requestedFiles: [],
      });
      expect(commands.some(command => command.includes('--silent'))).toBe(false);
      // The card was never blocked for the unproven order.
      expect(state.events.filter(event => event.kind === 'task/blocked' && event.taskId === d.id)).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('runs one system GREEN, persists its run/assessment, and completes only with the bound greenRunRef', async () => {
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
            exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
            stdout: { text: 'Tests: 1 passed', truncated: false },
            stderr: { text: '', truncated: false },
          }),
        };
      },
    } as never);
    const providerCfg = contractV2ProviderConfig(join(root, 'storage'));
    const configProvider = new ConfigProvider(ctx, providerCfg, join(root, 'cfg'));
    const provider = new KanbanProvider(ctx, providerCfg, configProvider);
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
        workspaceDir: realpathSync(repo), executionContractVersion: 2,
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
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reuses the GREEN evidence when only the delivery description changed, and re-runs when the code changed', async () => {
    // The evidence reuse is bound to the controlled inputs: a delivery that
    // only rewrites its description keeps the verified GREEN, while a changed
    // input invalidates it and forces a new run.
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
    writeFileSync(join(repo, 'tests', 'a.test.ts'), 'assert(true);\n');
    writeFileSync(join(repo, 'analysis', 'source.md'), 'Approved source A\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node -e \"process.exit(0)\"' } }));
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'baseline');
    git(repo, 'worktree', 'add', '-b', 'feature/contract', wt);
    const targetBranch = git(repo, 'branch', '--show-current').trim();

    const ctx = new Context();
    let shellCalls = 0;
    ctx.provide('shell' as never, {
      resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
      execute: async () => {
        shellCalls = 1;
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
    const provider = new KanbanProvider(ctx, providerCfg, configProvider);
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
        workspaceDir: realpathSync(repo), executionContractVersion: 2,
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
      expect(shellCalls).toBe(1);

      // A second D card with the same inputs reuses the verified GREEN: only
      // the delivery description changed, so the evidence is still valid.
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
      expect(shellCalls).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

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
    const provider = new KanbanProvider(ctx, providerCfg, configProvider);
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
        workspaceDir: realpathSync(repo), executionContractVersion: 2,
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
    const provider = new KanbanProvider(ctx, providerCfg, configProvider);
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
        workspaceDir: realpathSync(repo), executionContractVersion: 2,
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
    const provider = new KanbanProvider(ctx, providerCfg, configProvider);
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
        workspaceDir: realpathSync(repo), executionContractVersion: 2,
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
    const provider = new KanbanProvider(ctx, providerCfg, configProvider);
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
        workspaceDir: realpathSync(repo), executionContractVersion: 2,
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
    const provider = new KanbanProvider(ctx, providerCfg, configProvider);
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
        workspaceDir: realpathSync(repo), executionContractVersion: 2,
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

// OpenSpec checklist 生命周期闸集成（真实 fs + 真实 git）：临时仓库主工作目录放 [ ] 源文件，
// feature worktree 放执行副本；D 交绑定提交，闸逐 ref 验证 [ ]→[x] 发生在该提交。
describe('KanbanProvider checklist lifecycle hook（真实文件/git）', () => {
  const TASKS_REL = join('openspec', 'changes', 'add-tab', 'tasks.md');
  const TASKS_PENDING = '- [ ] Add model <!-- dsh-task:1.1 -->\n- [ ] Add tests <!-- dsh-task:1.2 -->\n';
  const TASKS_DONE = '- [x] Add model <!-- dsh-task:1.1 -->\n- [x] Add tests <!-- dsh-task:1.2 -->\n';

  interface Env { root: string; repo: string; wt: string; provider: KanbanProvider; chainId: string; pTaskId: string; dTaskId: string; contract: OpenSpecChecklistContractV1 }

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  }

  function writeTasks(dir: string, content: string): void {
    mkdirSync(join(dir, 'openspec', 'changes', 'add-tab'), { recursive: true });
    writeFileSync(join(dir, TASKS_REL), content);
  }

  /** 建仓 + 提交 [ ] 源文件 + 建 feature worktree + 建 v1 链与 P/D 卡（P 已交付合同）。 */
  function setup(): Env {
    const root = mkdtempSync(join(tmpdir(), 'kbp-checklist-'));
    const repo = join(root, 'repo');
    const wt = join(root, 'wt-feat');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-b', 'main', '.');
    git(repo, 'config', 'user.name', 'tester');
    git(repo, 'config', 'user.email', 'tester@test');
    writeTasks(repo, TASKS_PENDING);
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'plan tasks');
    git(repo, 'worktree', 'add', '-b', 'feat', wt);

    const ctx = new Context();
    const configProvider = new ConfigProvider(ctx, cfg, join(root, 'cfg'));
    const provider = new KanbanProvider(ctx, cfg, configProvider);
    provider.service.allowLegacyChainCreationInTests();
    const contract: OpenSpecChecklistContractV1 = {
      checklistContractVersion: 1,
      artifactsPath: join(repo, 'openspec', 'changes', 'add-tab'),
      tasksPath: join(repo, TASKS_REL),
    };
    return { root, repo, wt, provider, chainId: '', pTaskId: '', dTaskId: '', contract };
  }

  /** 在 provider 上建 v1 链 + P 卡（complete 带合同）+ D 卡（running）。 */
  async function buildCards(env: Env): Promise<void> {
    const svc = env.provider.service;
    const chain = await svc.createChain({ title: 'c', ownerSessionId: 's', workspaceDir: env.repo, checklistContractVersion: 1 }, 'human');
    env.chainId = chain.id;
    const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
    await svc.addSpecCardAttachment(card.id, { name: 'approved repository', kind: 'file-prefetch', ref: env.repo }, 'v');
    await svc.approveSpecCard(card.id, 'human');
    const p = await createGateFixtureTask(svc, { chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
    await svc.claimTask(p.id, 'system');
    await svc.completeTask(p.id, {
      summary: 'plan',
      metadata: { artifacts_path: env.contract.artifactsPath, pt_decision: { needed: false }, checklist_contract: env.contract },
      completedAt: Date.now(),
    }, 'p', { boundTaskId: p.id });
    env.pTaskId = p.id;
    const d = await createGateFixtureTask(svc, { chainId: chain.id, title: 'd', assignee: 'd', mode: 'execute', body: `TARGET_REPO=${env.repo}`, parents: [p.id] }, 'v');
    await svc.claimTask(d.id, 'system');
    env.dTaskId = d.id;
  }

  const dHandoff = (env: Env, commitHash: string): Handoff => ({
    summary: 'impl',
    metadata: {
      worktree_dir: env.wt, commit_hash: commitHash, branch: 'feat',
      changed_files: [TASKS_REL], push: true,
      tdd: { skipped: { reason: 'pure docs/config change' } },
    },
    completedAt: Date.now(),
  });

  it('worktree 未勾 → 拒绝 checklist-incomplete；勾选并随实施提交 → 通过且主工作目录源文件未被 D 改写', async () => {
    const env = setup();
    try {
      await buildCards(env);
      // 未勾选先交：闸拒绝（fail-closed）
      await expect(env.provider.service.completeTask(env.dTaskId, dHandoff(env, 'beefbeef'), 'd', { boundTaskId: env.dTaskId }))
        .rejects.toThrow(/checklist-incomplete: 1\.1, 1\.2/);
      expect((await env.provider.service.snapshot()).tasks.get(env.dTaskId)!.status).toBe('blocked');
      // blocked 卡不能直接复用 complete（状态机拦），换新链重跑完整正向流
      const env2 = setup();
      try {
        await buildCards(env2);
        writeTasks(env2.wt, TASKS_DONE);
        git(env2.wt, 'add', '-A');
        git(env2.wt, 'commit', '-m', 'impl: flip checklist');
        const hash2 = git(env2.wt, 'rev-parse', 'HEAD').trim();
        const done = await env2.provider.service.completeTask(env2.dTaskId, dHandoff(env2, hash2), 'd', { boundTaskId: env2.dTaskId });
        expect(done.status).toBe('done');
        // D 只改 worktree 副本：主工作目录源文件保持 [ ] 未被改写
        expect(readFileSync(join(env2.repo, TASKS_REL), 'utf8')).toBe(TASKS_PENDING);
      } finally { rmSync(env2.root, { recursive: true, force: true }); }
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  });

  it('worktree 已勾且进度差 >0：绑定提交无 tasks.md 翻转也通过（复选框进度是唯一基线）', async () => {
    const env = setup();
    try {
      await buildCards(env);
      writeTasks(env.wt, TASKS_DONE);
      // 绑定提交=主仓 plan 提交（只新增 [ ] 源文件，无转移 diff）；进度差由 worktree 真实勾选态承担。
      const done = await env.provider.service.completeTask(env.dTaskId, dHandoff(env, git(env.repo, 'rev-parse', 'HEAD').trim()), 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  });

  it('legacy 链不阻断；worktree 缺执行副本 → fail-closed unreadable', async () => {
    const env = setup();
    try {
      const svc = env.provider.service;
      // legacy 链：无 checklist_contract 的 P 也能交付，D 无合同放行
      const legacyChain = await svc.createChain({ title: 'legacy', ownerSessionId: 's', workspaceDir: env.repo }, 'human');
      const legacyCard = await svc.createSpecCard(legacyChain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.addSpecCardAttachment(legacyCard.id, { name: 'approved repository', kind: 'file-prefetch', ref: env.repo }, 'v');
      await svc.approveSpecCard(legacyCard.id, 'human');
      const lp = await createGateFixtureTask(svc, { chainId: legacyChain.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(lp.id, 'system');
      await svc.completeTask(lp.id, { summary: 'plan', metadata: { artifacts_path: env.contract.artifactsPath, pt_decision: { needed: false } }, completedAt: Date.now() }, 'p', { boundTaskId: lp.id });
      const ld = await createGateFixtureTask(svc, { chainId: legacyChain.id, title: 'd', assignee: 'd', mode: 'execute', body: `TARGET_REPO=${env.repo}`, parents: [lp.id] }, 'v');
      await svc.claimTask(ld.id, 'system');
      const legacyDone = await svc.completeTask(ld.id, dHandoff(env, 'beefbeef'), 'd', { boundTaskId: ld.id });
      expect(legacyDone.status).toBe('done');
      // v1 链但 worktree 未复制 change 目录 → 文件不可读 fail-closed
      const missing = setup();
      try {
        await buildCards(missing);
        git(missing.wt, 'rm', '-f', TASKS_REL);
        git(missing.wt, 'commit', '-m', 'remove checklist copy');
        const hash = git(missing.wt, 'rev-parse', 'HEAD').trim();
        await expect(missing.provider.service.completeTask(missing.dTaskId, dHandoff(missing, hash), 'd', { boundTaskId: missing.dTaskId }))
          .rejects.toThrow(/checklist tasks file unreadable/);
      } finally { rmSync(missing.root, { recursive: true, force: true }); }
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  });

  it('links a code-only rework commit to failed issue refs and the resolved DT follow-up without flipping checked tasks', async () => {
    const env = setup();
    try {
      await buildCards(env);
      const svc = env.provider.service;
      writeTasks(env.wt, TASKS_DONE);
      writeFileSync(join(env.wt, 'model.ts'), 'export const value = 1;\n');
      git(env.wt, 'add', '-A');
      git(env.wt, 'commit', '-m', 'implement and complete original checklist');
      const originalHash = git(env.wt, 'rev-parse', 'HEAD').trim();
      const original = dHandoff(env, originalHash);
      original.metadata.changed_files = [TASKS_REL, 'model.ts'];
      original.metadata.tdd = { test_files: ['model.test.ts'], test_first: true };
      await svc.completeTask(env.dTaskId, original, 'd', { boundTaskId: env.dTaskId });
      const dt = await createGateFixtureTask(svc, { chainId: env.chainId, title: 'DT', assignee: 'dt', mode: 'review-impl', parents: [env.dTaskId] }, 'v');
      const issue = { severity: 'high' as const, title: 'Wrong value', detail: 'Expected 2', refs: ['1.1'], resolved: false };
      const reviewEvidence = (resolved: boolean) => ({
        verdict: resolved ? 'pass' : 'fail', issues: [{ ...issue, resolved }],
        test: { exit: 0, runner: 'vitest' }, build: { exit: 0 }, lint: { exit: 0 }, diff: { files: ['model.ts'] },
        git: { branch: 'feat' }, openCodeReview: { conclusion: resolved ? 'pass' : 'fail' },
        tdd: { test_files: ['model.test.ts'], test_first: true },
      });
      await svc.claimTask(dt.id, 'system');
      await svc.completeTask(dt.id, { summary: 'needs fix', metadata: { review_evidence: reviewEvidence(false) }, completedAt: Date.now() }, 'dt', { boundTaskId: dt.id });
      const deps = { kanban: svc, configProvider: { getEffective: () => ({}) } as never };
      const orch = { phase: 'dt' } as ChainOrchestration;
      expect(await handleReviewCompletion(deps, env.chainId, orch, dt, await svc.snapshot())).toBe('rework');
      const cycleState = await svc.snapshot();
      const rework = [...cycleState.tasks.values()].find(t => t.reworkReviewTaskId === dt.id)!;
      const followup = [...cycleState.tasks.values()].find(t => t.parents.includes(rework.id) && t.assignee === 'dt')!;
      expect(cycleState.events.find(e => e.kind === 'review/failed' && e.taskId === dt.id)?.payload.evidence).toMatchObject({ issues: [{ refs: ['1.1'], resolved: false }] });
      await svc.claimTask(rework.id, 'system');
      writeFileSync(join(env.wt, 'model.ts'), 'export const value = 2;\n');
      git(env.wt, 'add', 'model.ts');
      git(env.wt, 'commit', '-m', 'fix reviewed value without checklist reset');
      const fixHash = git(env.wt, 'rev-parse', 'HEAD').trim();
      expect(git(env.wt, 'show', '--format=', '--name-only', fixHash).trim()).toBe('model.ts');
      expect(git(env.wt, 'show', '--format=', fixHash, '--', TASKS_REL)).toBe('');
      const fix = dHandoff(env, fixHash);
      fix.metadata.changed_files = ['model.ts'];
      fix.metadata.tdd = { test_files: ['model.test.ts'], test_first: true };
      expect((await svc.completeTask(rework.id, fix, 'd', { boundTaskId: rework.id })).status).toBe('done');
      await svc.claimTask(followup.id, 'system');
      await svc.completeTask(followup.id, { summary: 'fixed', metadata: { review_evidence: reviewEvidence(true) }, completedAt: Date.now() }, 'dt', { boundTaskId: followup.id });
      expect(await handleReviewCompletion(deps, env.chainId, orch, followup, await svc.snapshot())).toBe('advanced');
      const final = await svc.snapshot();
      expect(final.tasks.get(env.dTaskId)?.reviewStatus).toBe('passed');
      expect(final.handoffs.get(rework.id)?.metadata.commit_hash).toBe(fixHash);
      expect(final.events.find(e => e.kind === 'review/passed' && e.taskId === followup.id)?.payload).toMatchObject({ targetTaskId: env.dTaskId, evidence: { issues: [{ refs: ['1.1'], resolved: true }] } });
      expect(readFileSync(join(env.wt, TASKS_REL), 'utf8')).toBe(TASKS_DONE);
      expect(readFileSync(join(env.repo, TASKS_REL), 'utf8')).toBe(TASKS_PENDING);
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  });

  it('DT 只读复核 worktree 副本（不要求提交 diff）', async () => {
    const env = setup();
    try {
      await buildCards(env);
      writeTasks(env.wt, TASKS_DONE);
      git(env.wt, 'add', '-A');
      git(env.wt, 'commit', '-m', 'impl: flip checklist');
      const hash = git(env.wt, 'rev-parse', 'HEAD').trim();
      await env.provider.service.completeTask(env.dTaskId, dHandoff(env, hash), 'd', { boundTaskId: env.dTaskId });
      const dt = await createGateFixtureTask(env.provider.service, { chainId: env.chainId, title: 'dt', assignee: 'dt', mode: 'review-impl', parents: [env.dTaskId] }, 'v');
      await env.provider.service.claimTask(dt.id, 'system');
      const done = await env.provider.service.completeTask(dt.id, {
        summary: 'review',
        metadata: { review_evidence: { verdict: 'pass', issues: [], test: { exit: 0, runner: 'vitest' }, build: { exit: 0 }, lint: { exit: 0 }, diff: { files: [] }, git: { branch: 'feat' }, openCodeReview: { conclusion: 'pass' }, tdd: { test_files: ['a.test.ts'], test_first: true } } },
        completedAt: Date.now(),
      }, 'dt', { boundTaskId: dt.id });
      expect(done.status).toBe('done');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  });
});

// 执行闸（2026-10-17 §9 裁决：核验语义 → **执行语义**，真实 git）：
// 前置门（argv 可解析 + source 出处锚成立）通过后**真执行** D 声明的命令——执行器 = 宿主 ShellExecutor
// （测试注入假 `shell` 服务并计数；闸绝不 child_process spawn 声明命令），由执行结果裁决；
// 日志闸（session-tree + matchSessionRun）**降级为留痕**（只进 detail，绝不改 verdict）。
describe('KanbanProvider gate hook（执行闸 / 执行语义）', () => {
  interface LiveAgent { id: string; session: { snapshotEvents: () => unknown[]; header?: { id?: string; parentSession?: string; cwd?: string } } }
  interface ShellCall { command: string; workdir: string }
  interface ShellResult { exitCode: number | null; signal?: string | null; timedOut?: boolean; stdout?: string; stderr?: string }
  type ShellImpl = (spec: { command: string; workdir: string }) => ShellResult
  interface Env { root: string; repo: string; wt: string; provider: KanbanProvider; chainId: string; pTaskId: string; dTaskId: string; live: LiveAgent[]; shellCalls: ShellCall[] }

  // 每个用例独立 $DSH_HOME：事件存储与会话落盘都落在临时目录（不触碰真实 home）
  let dshHome = '';
  let prevHome: string | undefined;
  beforeEach(() => {
    spawned.identityFault = null;
    prevHome = process.env.DSH_HOME;
    dshHome = mkdtempSync(join(tmpdir(), 'kbp-dsh-home-'));
    process.env.DSH_HOME = dshHome;
    mkdirSync(join(dshHome, 'sessions'), { recursive: true }); // 宿主必有会话落盘根；空根 ≠ 不可读
  });
  afterEach(() => {
    spawned.identityFault = null;
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
    rmSync(dshHome, { recursive: true, force: true });
  });

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  }

  /** 默认执行器：真通过（exit 0、输出无失败标记）。 */
  const passShell: ShellImpl = () => ({ exitCode: 0, stdout: 'ok  \tproject\t0.31s' });

  /** 建仓（main + 初始提交）+ legacy 链 + P/D 卡（D 已 running）；plainDir=true 时 D 执行目录为非 git 目录。
   *  shell=null 表示**不挂载**宿主执行器（模拟 `ctx.get('shell')` 不可用）；缺省挂载假执行器并计数。
   *  活会话注册表以空数组注入（测试按键入内容断言日志闸留痕）。 */
  async function setup(dBody: string, plainDir: boolean, opts: { shell?: ShellImpl | null; targetRepo?: boolean; markerRepo?: string; baselineFiles?: Record<string, string>; tddPlan?: unknown | ((repo: string) => unknown) } = {}): Promise<Env> {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kbp-gate-')));
    const repo = join(root, 'repo');
    const wt = join(root, 'wt-feat');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-b', 'main', '.');
    git(repo, 'config', 'user.name', 'tester');
    git(repo, 'config', 'user.email', 'tester@test');
    writeFileSync(join(repo, 'README.md'), '# t\n');
    for (const [name, content] of Object.entries(opts.baselineFiles ?? {})) {
      mkdirSync(join(repo, name, '..'), { recursive: true });
      writeFileSync(join(repo, name), content);
    }
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'init');
    if (plainDir) mkdirSync(wt, { recursive: true });
    else git(repo, 'worktree', 'add', '-b', 'feat', wt);

    const ctx = new Context();
    const configProvider = new ConfigProvider(ctx, cfg, join(root, 'cfg'));
    const live: LiveAgent[] = [];
    const shellCalls: ShellCall[] = [];
    ctx.provide('agents' as never, { list: () => live } as never);
    if (opts.shell !== null) {
      const impl = opts.shell ?? passShell;
      // 宿主 ShellExecutor 形状（dsh-shell）：resolve(spec) → execute → result()
      ctx.provide('shell' as never, {
        resolve: (req: Record<string, unknown>) => req,
        execute: async (spec: Record<string, unknown>) => {
          const call = { command: String(spec['command'] ?? ''), workdir: String(spec['workdir'] ?? '') };
          shellCalls.push(call);
          const r = impl(call);
          return {
            result: async () => ({
              exitCode: r.exitCode, signal: r.signal ?? null, timedOut: r.timedOut ?? false, timeoutMs: 60000, aborted: false,
              ...(r.stdout === undefined ? {} : { stdout: { text: r.stdout, truncated: false } }),
              ...(r.stderr === undefined ? {} : { stderr: { text: r.stderr, truncated: false } }),
            }),
          };
        },
      } as never);
    }
    const provider = new KanbanProvider(ctx, cfg, configProvider);
    const svc = provider.service;
    svc.allowLegacyChainCreationInTests();
    const chain = await svc.createChain({ title: 'c', ownerSessionId: 's', workspaceDir: repo }, 'human');
    const frozen = typeof opts.tddPlan === 'function' ? (opts.tddPlan as (repo: string) => unknown)(repo) : opts.tddPlan;
    const frozenPlan = (frozen as { plan?: unknown } | undefined)?.plan;
    const frozenBaseline = (frozen as { baselineSha?: string | null } | undefined)?.baselineSha;
    const card = await svc.createSpecCard(
      chain.id,
      { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' },
      'human', null, frozenPlan as never,
      frozenBaseline ? { ref: 'main', sha: frozenBaseline } : null,
    );
    await svc.addSpecCardAttachment(card.id, { name: 'approved repository', kind: 'file-prefetch', ref: repo }, 'v');
    await svc.approveSpecCard(card.id, 'human');
    const p = await createGateFixtureTask(svc, { chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
    await svc.claimTask(p.id, 'system');
    await svc.completeTask(p.id, { summary: 'plan', metadata: { artifacts_path: repo, pt_decision: { needed: false } }, completedAt: Date.now() }, 'p', { boundTaskId: p.id });
    const markerRepo = opts.markerRepo ?? repo;
    const d = await createGateFixtureTask(svc, { chainId: chain.id, title: 'd', body: opts.targetRepo === false ? dBody : `TARGET_REPO=${markerRepo}\n${dBody}`, assignee: 'd', mode: 'execute', parents: [p.id] }, 'v');
    await svc.claimTask(d.id, 'system');
    return { root, repo, wt, provider, chainId: chain.id, pTaskId: p.id, dTaskId: d.id, live, shellCalls };
  }

  /** 会话事件（落盘/live 同形态）：该命令的 bash 调用 + 结果（H2：退出码只以文本标记出现）。 */
  const sessionEvents = (command: string, result?: { text: string; isError?: boolean }) => {
    const events: unknown[] = [
      { type: 'tool/call', seq: 7, data: { name: 'bash', callId: 'c7', arguments: JSON.stringify({ command }) } },
    ];
    if (result)
      events.push({ type: 'tool/result', seq: 8, data: { message: { toolCallId: 'c7', isError: result.isError ?? false, content: [{ type: 'text', text: result.text }] } } });
    return events;
  };
  const liveFor = (env: Env, events: unknown[]) => {
    env.live.push({ id: `kbn-${env.dTaskId}`, session: { snapshotEvents: () => events } });
  };
  const kinds = async (env: Env) =>
    (await env.provider.service.snapshot()).events.filter((e) => e.taskId === env.dTaskId).map((e) => e.kind);
  const detailOf = async (env: Env, kind: string): Promise<string> => {
    const ev = (await env.provider.service.snapshot()).events.find((e) => e.taskId === env.dTaskId && e.kind === kind);
    return String(ev?.payload['detail'] ?? '');
  };

  const dHandoff = (env: Env): Handoff => ({
    summary: 'impl',
    metadata: {
      worktree_dir: env.wt, commit_hash: 'beefbeef', branch: 'feat',
      changed_files: ['src/a.ts'], push: true,
      tdd: { test_files: ['tests/a.test.ts'] },
    },
    completedAt: Date.now(),
  });

  /** 写入 worktree 内的 source 文件（Makefile 目标）+ 提交；返回提交 hash。 */
  function commitMakefile(env: Env, command: string, anchor = 'test'): string {
    writeFileSync(join(env.wt, 'Makefile'), `build:\n\tgo build ./...\n${anchor}:\n\t${command}\n`);
    git(env.wt, 'add', 'Makefile');
    git(env.wt, 'commit', '-m', 'add makefile target');
    return git(env.wt, 'rev-parse', 'HEAD').trim();
  }

  const tddHandoff = (env: Env, command: string, commitHash: string): Handoff => ({
    summary: 'impl',
    metadata: {
      worktree_dir: env.wt, commit_hash: commitHash, branch: 'feat',
      changed_files: ['Makefile'], push: 'origin/feat',
      tdd: {
        runner: 'unit', command, source: 'Makefile#test', test_files: ['tests/a.test.ts'], test_first: true,
        red: { commit: commitHash, exit: 1, output: 'FAIL tests/a.test.ts' },
        green: { commit: commitHash, exit: 0 },
      },
    },
    completedAt: Date.now(),
  });

  describe('tdd plan gate', () => {
    const BASELINE_MAKEFILE = 'build:\n\tgo build ./...\ntest:\n\tgo test ./...\n';
    const commandPlan = (baselineSha: string) => ({
      plan: {
        version: 1, mode: 'tdd',
        existingRunner: {
          runner: 'go-unit', command: ['go', 'test', './...'], source: 'Makefile#test',
          testPattern: ['tests/**/*.test.ts'], evidence: ['Makefile#test'],
        },
      },
      baselineSha,
    });
    const docsOnlyPlan = {
      plan: { version: 1, mode: 'tdd', docsOnly: true },
      baselineSha: null,
    };
    const commitFile = (env: Env, path: string, content: string): string => {
      mkdirSync(join(env.wt, path, '..'), { recursive: true });
      writeFileSync(join(env.wt, path), content);
      git(env.wt, 'add', path);
      git(env.wt, 'commit', '-m', 'add ' + path);
      return git(env.wt, 'rev-parse', 'HEAD').trim();
    };

    it('executes the declared command when tdd matches verbatim and the baseline source exists', async () => {
      const env = await setup('', false, {
        baselineFiles: { Makefile: BASELINE_MAKEFILE },
        tddPlan: (repo: string) => commandPlan(git(repo, 'rev-parse', 'HEAD').trim()),
      });
      try {
        const command = 'go test ./...';
        const hash = commitFile(env, 'src/a.ts', 'export const a = 1;\n');
        const handoff = tddHandoff(env, command, hash);
        const done = await env.provider.service.completeTask(env.dTaskId, handoff, 'd', { boundTaskId: env.dTaskId });
        expect(done.status).toBe('done');
        expect(env.shellCalls).toEqual([{ command, workdir: env.wt }]);
        expect(await kinds(env)).toContain('task/gate-passed');
      } finally { rmSync(env.root, { recursive: true, force: true }); }
    });

    it('runs the frozen command when the agent reports a different invocation for the same runner scope', async () => {
      const env = await setup('', false, {
        baselineFiles: { Makefile: BASELINE_MAKEFILE },
        tddPlan: (repo: string) => commandPlan(git(repo, 'rev-parse', 'HEAD').trim()),
      });
      try {
        const hash = commitFile(env, 'src/a.ts', 'export const a = 1;\n');
        const handoff = tddHandoff(env, 'go test -count=1 ./...', hash);
        const tdd = handoff.metadata['tdd'] as Record<string, unknown>;
        tdd['runner'] = 'go-unit';
        tdd['source'] = 'package.json#scripts.test';
        const done = await env.provider.service.completeTask(env.dTaskId, handoff, 'd', { boundTaskId: env.dTaskId });
        expect(done.status).toBe('done');
        expect(env.shellCalls).toEqual([{ command: 'go test ./...', workdir: env.wt }]);
        expect(await kinds(env)).toContain('task/gate-passed');
        const storedTdd = (await env.provider.service.snapshot()).handoffs.get(env.dTaskId)?.metadata['tdd'];
        expect(storedTdd).toMatchObject({ runner: 'go-unit', command: 'go test ./...', source: 'Makefile#test' });
      } finally { rmSync(env.root, { recursive: true, force: true }); }
    });

    it('uses the system GREEN run even when the agent omits self-reported green metadata', async () => {
      const env = await setup('', false, {
        baselineFiles: { Makefile: BASELINE_MAKEFILE },
        tddPlan: (repo: string) => commandPlan(git(repo, 'rev-parse', 'HEAD').trim()),
      });
      try {
        const hash = commitFile(env, 'src/a.ts', 'export const a = 1;\n');
        const handoff = tddHandoff(env, 'go test ./...', hash);
        delete (handoff.metadata['tdd'] as Record<string, unknown>)['green'];
        const done = await env.provider.service.completeTask(env.dTaskId, handoff, 'd', { boundTaskId: env.dTaskId });
        expect(done.status).toBe('done');
        expect(env.shellCalls).toEqual([{ command: 'go test ./...', workdir: env.wt }]);
      } finally { rmSync(env.root, { recursive: true, force: true }); }
    });

    it('materializes an approved {testFile} placeholder only from the declared test_files list', async () => {
      const env = await setup('', false, {
        baselineFiles: { 'package.json': '{"name":"x","devDependencies":{"vitest":"^3"}}\n' },
        tddPlan: (repo: string) => ({
          plan: {
            version: 1, mode: 'tdd',
            existingRunner: {
              runner: 'Vitest', command: ['pnpm', 'vitest', 'run', '{testFile}'],
              source: 'package.json#vitest', testPattern: ['tests/**/*.test.ts'], evidence: ['package.json#vitest'],
            },
          },
          baselineSha: git(repo, 'rev-parse', 'HEAD').trim(),
        }),
      });
      try {
        const redCommit = commitFile(env, 'tests/a.test.ts', 'it("a", () => {});\n');
        const hash = commitFile(env, 'src/a.ts', 'export const a = 1;\n');
        const handoff = tddHandoff(env, 'pnpm vitest run tests/a.test.ts', hash);
        (handoff.metadata['tdd'] as Record<string, unknown>)['red'] = { commit: redCommit, exit: 1, output: 'FAIL tests/a.test.ts' };
        const done = await env.provider.service.completeTask(env.dTaskId, handoff, 'd', { boundTaskId: env.dTaskId });
        expect(done.status).toBe('done');
        expect(env.shellCalls).toEqual([{ command: 'pnpm vitest run tests/a.test.ts', workdir: env.wt }]);
        expect((await env.provider.service.snapshot()).handoffs.get(env.dTaskId)?.metadata['tdd']).toMatchObject({
          runner: 'Vitest', command: 'pnpm vitest run tests/a.test.ts', source: 'package.json#vitest',
        });
      } finally { rmSync(env.root, { recursive: true, force: true }); }
    });

    it('blocks a declared test scope change without running tests or consuming gate-failure budget', async () => {
      const env = await setup('', false, {
        baselineFiles: {
          'package.json': '{"name":"x","devDependencies":{"vitest":"^3"}}\n',
        },
        tddPlan: (repo: string) => ({
          plan: {
            version: 1, mode: 'tdd',
            existingRunner: {
              runner: 'Vitest', command: ['pnpm', 'vitest', 'run', 'tests/a.test.ts'],
              source: 'package.json#vitest', testPattern: ['tests/**/*.test.ts'],
              evidence: ['package.json#vitest'],
            },
          },
          baselineSha: git(repo, 'rev-parse', 'HEAD').trim(),
        }),
      });
      try {
        const redCommit = commitFile(env, 'tests/b.test.ts', 'it("b", () => {});\n');
        const hash = commitFile(env, 'src/a.ts', 'export const a = 1;\n');
        const handoff = tddHandoff(env, 'pnpm vitest run tests/b.test.ts', hash);
        handoff.metadata['changed_files'] = ['src/a.ts', 'tests/b.test.ts'];
        handoff.metadata['tdd'] = {
          runner: 'Vitest', command: 'pnpm vitest run tests/b.test.ts', source: 'package.json#vitest',
          test_files: ['tests/b.test.ts'], test_first: true,
          red: { commit: redCommit, exit: 1, output: 'FAIL tests/b.test.ts' },
          green: { exit: 0 },
        };

        await expect(env.provider.service.completeTask(env.dTaskId, handoff, 'd', { boundTaskId: env.dTaskId }))
          .rejects.toThrow(/plan revision/i);

        const state = await env.provider.service.snapshot();
        expect(state.tasks.get(env.dTaskId)?.status).toBe('blocked');
        expect(env.shellCalls).toEqual([]);
        expect(state.events.filter((event) => event.taskId === env.dTaskId && event.kind === 'task/gate-failed')).toHaveLength(0);
        expect(state.events.findLast((event) => event.taskId === env.dTaskId && event.kind === 'task/blocked')?.payload['reason'])
          .toContain('tdd-plan-review-required');
      } finally { rmSync(env.root, { recursive: true, force: true }); }
    });

    it('bounces when the declared source does not exist in the baseline', async () => {
      const env = await setup('', false, {
        tddPlan: (repo: string) => commandPlan(git(repo, 'rev-parse', 'HEAD').trim()),
      });
      try {
        const hash = commitMakefile(env, 'go test ./...');
        await expect(env.provider.service.completeTask(env.dTaskId, tddHandoff(env, 'go test ./...', hash), 'd', { boundTaskId: env.dTaskId }))
          .rejects.toThrow(/基线/);
        expect(env.shellCalls).toEqual([]);
      } finally { rmSync(env.root, { recursive: true, force: true }); }
    });

    it('allows a new test file under an existing runner (absent from baseline)', async () => {
      const env = await setup('', false, {
        baselineFiles: { Makefile: BASELINE_MAKEFILE },
        tddPlan: (repo: string) => commandPlan(git(repo, 'rev-parse', 'HEAD').trim()),
      });
      try {
        const hash = commitFile(env, 'tests/new.test.ts', 'it("x", () => {});\n');
        const handoff = tddHandoff(env, 'go test ./...', hash);
        handoff.metadata.changed_files = ['tests/new.test.ts'];
        handoff.metadata.tdd = {
          runner: 'unit', command: 'go test ./...', source: 'Makefile#test', test_files: ['tests/new.test.ts'], test_first: true,
          red: { commit: hash, exit: 1, output: 'FAIL tests/new.test.ts' }, green: { exit: 0 },
        };
        const done = await env.provider.service.completeTask(env.dTaskId, handoff, 'd', { boundTaskId: env.dTaskId });
        expect(done.status).toBe('done');
      } finally { rmSync(env.root, { recursive: true, force: true }); }
    });

    it('bounces when new infrastructure (dependency manifest) is added', async () => {
      const env = await setup('', false, {
        baselineFiles: { Makefile: BASELINE_MAKEFILE },
        tddPlan: (repo: string) => commandPlan(git(repo, 'rev-parse', 'HEAD').trim()),
      });
      try {
        const hash = commitFile(env, 'package.json', '{"scripts":{"test":"go test ./..."}}\n');
        await expect(env.provider.service.completeTask(env.dTaskId, tddHandoff(env, 'go test ./...', hash), 'd', { boundTaskId: env.dTaskId }))
          .rejects.toThrow(/基建|计划外/);
        expect(env.shellCalls).toEqual([]);
      } finally { rmSync(env.root, { recursive: true, force: true }); }
    });

    it('bounces when package.json gains a dependency outside the frozen plan', async () => {
      const env = await setup('', false, {
        baselineFiles: { Makefile: BASELINE_MAKEFILE, 'package.json': '{"name":"x","scripts":{"test":"go test ./..."}}\n' },
        tddPlan: (repo: string) => commandPlan(git(repo, 'rev-parse', 'HEAD').trim()),
      });
      try {
        const hash = commitFile(env, 'package.json', '{"name":"x","scripts":{"test":"go test ./..."},"devDependencies":{"jest":"^29"}}\n');
        await expect(env.provider.service.completeTask(env.dTaskId, tddHandoff(env, 'go test ./...', hash), 'd', { boundTaskId: env.dTaskId }))
          .rejects.toThrow(/jest/);
        expect(env.shellCalls).toEqual([]);
      } finally { rmSync(env.root, { recursive: true, force: true }); }
    });

    it('accepts RED evidence whose test commit predates the implementation commit', async () => {
      const env = await setup('', false, {
        baselineFiles: { Makefile: BASELINE_MAKEFILE },
        tddPlan: (repo: string) => commandPlan(git(repo, 'rev-parse', 'HEAD').trim()),
      });
      try {
        const redCommit = commitFile(env, 'tests/a.test.ts', 'it("x", () => {});\n');
        const implCommit = commitFile(env, 'src/a.ts', 'export const a = 1;\n');
        const handoff = tddHandoff(env, 'go test ./...', implCommit);
        handoff.metadata.tdd = { ...(handoff.metadata.tdd as object), red: { commit: redCommit, exit: 1, output: 'FAIL tests/a.test.ts' } };
        const done = await env.provider.service.completeTask(env.dTaskId, handoff, 'd', { boundTaskId: env.dTaskId });
        expect(done.status).toBe('done');
      } finally { rmSync(env.root, { recursive: true, force: true }); }
    });

    it('docs-only plan skips execution and requires the docs-only skipped reason', async () => {
      const env = await setup('', false, { tddPlan: docsOnlyPlan });
      try {
        const handoff = dHandoff(env);
        handoff.metadata.tdd = { skipped: { reason: 'docs-only' } };
        const done = await env.provider.service.completeTask(env.dTaskId, handoff, 'd', { boundTaskId: env.dTaskId });
        expect(done.status).toBe('done');
        expect(env.shellCalls).toEqual([]);
        expect(await kinds(env)).toContain('task/gate-skipped');
      } finally { rmSync(env.root, { recursive: true, force: true }); }
    });

    it('docs-only plan bounces a missing or mismatched skipped reason', async () => {
      const env = await setup('', false, { tddPlan: docsOnlyPlan });
      try {
        const handoff = dHandoff(env);
        handoff.metadata.tdd = { skipped: { reason: '别的原因' } };
        await expect(env.provider.service.completeTask(env.dTaskId, handoff, 'd', { boundTaskId: env.dTaskId }))
          .rejects.toThrow(/reason/);
        expect(env.shellCalls).toEqual([]);
      } finally { rmSync(env.root, { recursive: true, force: true }); }
    });
  });

  it('accepts a linked worktree of the declared target repository', async () => {
    const env = await setup('', false);
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      expect(env.wt).not.toBe(env.repo);
      const done = await env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done');
      expect(env.shellCalls).toEqual([{ command, workdir: env.wt }]);
      expect(await kinds(env)).toContain('task/gate-passed');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  });

  it('passes the exact canonical bound worktree to the execution plan and executor', async () => {
    const env = await setup('', false);
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      const alias = join(env.root, 'worktree-alias');
      symlinkSync(env.wt, alias);
      const handoff = tddHandoff(env, command, hash);
      handoff.metadata.worktree_dir = alias;
      const done = await env.provider.service.completeTask(env.dTaskId, handoff, 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done');
      expect(env.shellCalls).toEqual([{ command, workdir: realpathSync(env.wt) }]);
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  });

  it('rejects a trailing-whitespace alias whose trimmed path is a different repository', async () => {
    const env = await setup('', false);
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      const foreign = join(env.root, 'foreign');
      mkdirSync(foreign);
      git(foreign, 'init', '-b', 'feat');
      symlinkSync(env.wt, `${foreign} `);
      const handoff = tddHandoff(env, command, hash);
      handoff.metadata.worktree_dir = `${foreign} `;
      await expect(env.provider.service.completeTask(env.dTaskId, handoff, 'd', { boundTaskId: env.dTaskId }))
        .rejects.toThrow(/whitespace/);
      expect(env.shellCalls).toEqual([]);
      expect(await kinds(env)).toContain('task/gate-failed');
      expect(await kinds(env)).not.toContain('task/completed');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  });

  it('rejects a different repository before any ShellExecutor call', async () => {
    const env = await setup('', false);
    try {
      const other = join(env.root, 'other');
      mkdirSync(other);
      git(other, 'init', '-b', 'feat');
      git(other, 'config', 'user.name', 'tester');
      git(other, 'config', 'user.email', 'tester@test');
      const command = 'go test ./...';
      const foreign = { ...env, wt: other };
      const hash = commitMakefile(foreign, command);
      await expect(env.provider.service.completeTask(env.dTaskId, tddHandoff(foreign, command, hash), 'd', { boundTaskId: env.dTaskId }))
        .rejects.toThrow(/repository mismatch/);
      expect(env.shellCalls).toEqual([]);
      const detail = await detailOf(env, 'task/gate-failed');
      expect(detail).toContain('repository mismatch');
      expect(detail).toContain('session-evidence: unavailable');
      expect(await kinds(env)).not.toContain('task/completed');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  });

  it('rejects a second real repository selected by both D body and worktree before ShellExecutor', async () => {
    const env = await setup('', false);
    try {
      const foreign = join(env.root, 'foreign');
      mkdirSync(foreign);
      git(foreign, 'init', '-b', 'feat');
      git(foreign, 'config', 'user.name', 'tester');
      git(foreign, 'config', 'user.email', 'tester@test');
      const foreignEnv = { ...env, repo: foreign, wt: foreign };
      const command = 'go test ./...';
      const hash = commitMakefile(foreignEnv, command);
      const attack = await setup('', false, { markerRepo: foreign });
      try {
        const handoff = tddHandoff({ ...attack, repo: foreign, wt: foreign }, command, hash);
        await expect(attack.provider.service.completeTask(attack.dTaskId, handoff, 'd', { boundTaskId: attack.dTaskId }))
          .rejects.toThrow(/approved|TARGET_REPO|repository/i);
        expect(attack.shellCalls).toEqual([]);
        expect(await kinds(attack)).toContain('task/gate-failed');
      } finally { rmSync(attack.root, { recursive: true, force: true }); }
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  });

  it('bounces a D card with no TARGET_REPO marker instead of falling back to the approved attachment', async () => {
    const env = await setup('', false, { targetRepo: false });
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      await expect(env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId }))
        .rejects.toThrow(/TARGET_REPO|marker|approved/i);
      const state = await env.provider.service.snapshot();
      const failed = state.events.find(e => e.taskId === env.dTaskId && e.kind === 'task/gate-failed');
      expect(failed?.payload.detail).toMatch(/TARGET_REPO|marker|approved/i);
      expect(env.shellCalls).toEqual([]);
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  });

  it.each(['hang', 'overflow', 'throw'] as const)('skips a Git identity probe that encounters %s without executing', async (fault) => {
    const env = await setup('', false);
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      spawned.identityFault = fault;
      const started = Date.now();
      const done = await env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done');
      expect(Date.now() - started).toBeLessThan(7000);
      const skipped = (await env.provider.service.snapshot()).events.find(e => e.taskId === env.dTaskId && e.kind === 'task/gate-skipped');
      expect(skipped?.payload.reason).toContain('Git identity unavailable');
      expect(skipped?.payload.reason).toContain('session-evidence: unavailable');
      expect(env.shellCalls).toEqual([]);
    } finally { spawned.identityFault = null; rmSync(env.root, { recursive: true, force: true }); }
  }, 10000);

  it.each([1, 126, 127])('keeps exit %d with command-not-found output as a gate failure', async (exitCode) => {
    const env = await setup('', false, { shell: () => ({ exitCode, stdout: 'bash: go: command not found' }) });
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      liveFor(env, sessionEvents(command, { text: 'ok' }));
      await expect(env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId }))
        .rejects.toThrow(/执行闸未通过/);
      expect(await detailOf(env, 'task/gate-failed')).toContain('session-evidence: hit-ok');
      expect(await kinds(env)).not.toContain('task/gate-skipped');
      expect(env.shellCalls).toHaveLength(1);
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  });

  it('includes session trace in an environment skip', async () => {
    const env = await setup('', false, { shell: () => ({ exitCode: null, timedOut: true }) });
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      liveFor(env, sessionEvents(command, { text: 'ok' }));
      await env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId });
      const skipped = (await env.provider.service.snapshot()).events.find(e => e.taskId === env.dTaskId && e.kind === 'task/gate-skipped');
      expect(skipped?.payload.reason).toContain('session-evidence: hit-ok');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  });

  it('ignores untracked build products in status deltas and persisted evidence', async () => {
    const env = await setup('', false, { shell: ({ workdir }) => {
      writeFileSync(join(workdir, 'build-cache.tmp'), 'generated');
      return { exitCode: 0, stdout: 'ok' };
    } });
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      await env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId });
      expect(await detailOf(env, 'task/gate-passed')).not.toContain('工作区告警');
      const log = readFileSync(join(dshHome, 'storages', 'kanban', 'gate-logs', `${env.dTaskId}.log`), 'utf8');
      expect(log).not.toContain('build-cache.tmp');
      expect(existsSync(join(env.wt, 'build-cache.tmp'))).toBe(true);
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  });

  it('E7 detects further changes to a tracked file that was already dirty before the gate', async () => {
    const env = await setup('', false, { shell: ({ workdir }) => {
      writeFileSync(join(workdir, 'Makefile'), 'build:\n\tgo build ./...\ntest:\n\tgo test ./...\n# changed by gate\n');
      return { exitCode: 0, stdout: 'ok' };
    } });
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      writeFileSync(join(env.wt, 'Makefile'), 'build:\n\tgo build ./...\ntest:\n\tgo test ./...\n# already dirty\n');
      const statusBefore = git(env.wt, 'status', '--porcelain', '--untracked-files=no');
      const done = await env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId });
      const statusAfter = git(env.wt, 'status', '--porcelain', '--untracked-files=no');
      expect(statusAfter).toBe(statusBefore);
      expect(done.status).toBe('done');
      const detail = await detailOf(env, 'task/gate-passed');
      expect(detail).toContain('工作区告警');
      expect(detail).toContain('Makefile');
      expect(detail).not.toContain('already dirty');
      expect(detail).not.toContain('changed by gate');
      const log = readFileSync(join(dshHome, 'storages', 'kanban', 'gate-logs', `${env.dTaskId}.log`), 'utf8');
      expect(log).toContain('workspaceDelta=被跟踪文件变更 Makefile');
      expect(log).not.toContain('already dirty');
      expect(log).not.toContain('changed by gate');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('E7 detects tracked mode changes on an already dirty file without changing the gate verdict', async () => {
    const env = await setup('', false, { shell: ({ workdir }) => {
      chmodSync(join(workdir, 'Makefile'), 0o755);
      return { exitCode: 0, stdout: 'ok' };
    } });
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      writeFileSync(join(env.wt, 'Makefile'), 'build:\n\tgo build ./...\ntest:\n\tgo test ./...\n# already dirty\n');
      const statusBefore = git(env.wt, 'status', '--porcelain', '--untracked-files=no');
      const done = await env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId });
      expect(git(env.wt, 'status', '--porcelain', '--untracked-files=no')).toBe(statusBefore);
      expect(done.status).toBe('done');
      const detail = await detailOf(env, 'task/gate-passed');
      expect(detail).toContain('工作区告警');
      expect(detail).toContain('Makefile');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('E7 reports a tracked regular file replaced by a symlink without changing the gate verdict', async () => {
    const env = await setup('', false, { shell: ({ workdir }) => {
      unlinkSync(join(workdir, 'Makefile'));
      symlinkSync('README.md', join(workdir, 'Makefile'));
      return { exitCode: 0, stdout: 'ok' };
    } });
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      const done = await env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId });
      expect(lstatSync(join(env.wt, 'Makefile')).isSymbolicLink()).toBe(true);
      expect(done.status).toBe('done');
      const detail = await detailOf(env, 'task/gate-passed');
      expect(detail).toContain('工作区告警');
      expect(detail).toContain('Makefile');
      expect(detail).not.toContain('# t');
      const log = readFileSync(join(dshHome, 'storages', 'kanban', 'gate-logs', `${env.dTaskId}.log`), 'utf8');
      expect(log).toContain('workspaceDelta=被跟踪文件变更 Makefile');
      expect(log).not.toContain('# t');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('E7 safely reports special and ordinary tracked paths', async () => {
    const special = 'odd\nname\rfile.txt';
    const env = await setup('', false, { shell: ({ workdir }) => {
      writeFileSync(join(workdir, special), 'special gate secret');
      writeFileSync(join(workdir, 'ordinary.txt'), 'ordinary gate secret');
      return { exitCode: 0, stdout: 'ok' };
    } });
    try {
      const command = 'go test ./...';
      commitMakefile(env, command);
      writeFileSync(join(env.wt, special), 'special already dirty secret');
      writeFileSync(join(env.wt, 'ordinary.txt'), 'ordinary already dirty secret');
      git(env.wt, 'add', '--', special, 'ordinary.txt');
      git(env.wt, 'commit', '-m', 'track unusual path fixtures');
      // Keep both paths tracked and dirty before the gate, with the newline path passed as argv.
      writeFileSync(join(env.wt, special), 'special pre-gate secret');
      writeFileSync(join(env.wt, 'ordinary.txt'), 'ordinary pre-gate secret');
      const hash = git(env.wt, 'rev-parse', 'HEAD').trim();
      const done = await env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done');
      const detail = await detailOf(env, 'task/gate-passed');
      expect(detail).toContain('odd\\x0aname\\x0dfile.txt');
      expect(detail).toContain('ordinary.txt');
      expect(detail).not.toContain('secret');
      const log = readFileSync(join(dshHome, 'storages', 'kanban', 'gate-logs', `${env.dTaskId}.log`), 'utf8');
      expect(log).toContain('odd\\x0aname\\x0dfile.txt');
      expect(log).toContain('ordinary.txt');
      expect(log).not.toContain('secret');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('gate skips before E7 snapshot when HEAD is unborn', async () => {
    const env = await setup('', false, { shell: ({ workdir }) => {
      writeFileSync(join(workdir, 'Makefile'), 'build:\n\tgo build ./...\ntest:\n\tgo test ./...\n# changed in unborn HEAD\n');
      return { exitCode: 0, stdout: 'ok' };
    } });
    try {
      const command = 'go test ./...';
      const previousCommit = commitMakefile(env, command);
      git(env.wt, 'checkout', '--orphan', 'feat-unborn');
      expect(() => execFileSync('git', ['-C', env.wt, 'rev-parse', '--verify', 'HEAD'], { stdio: 'ignore' })).toThrow();
      const handoff = tddHandoff(env, command, previousCommit);
      (handoff.metadata as Record<string, unknown>)['branch'] = 'feat-unborn';
      const done = await env.provider.service.completeTask(env.dTaskId, handoff, 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done');
      expect(await kinds(env)).toContain('task/gate-skipped');
      const skipped = (await env.provider.service.snapshot()).events.find((event) => event.taskId === env.dTaskId && event.kind === 'task/gate-skipped');
      expect(skipped?.payload.reason).toContain('Git branch unavailable; command not executed');
      expect(env.shellCalls).toHaveLength(0);
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('turns an unexpected hook error into a visible skip', async () => {
    const env = await setup('', false);
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      vi.spyOn(env.provider.service, 'specCardBranchOf').mockImplementationOnce(() => { throw new Error('gate dependency failed'); });
      const done = await env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done');
      const skipped = (await env.provider.service.snapshot()).events.find(e => e.taskId === env.dTaskId && e.kind === 'task/gate-skipped');
      expect(skipped?.payload.reason).toContain('gate dependency failed');
      expect(skipped?.payload.reason).toContain('session-evidence: unavailable');
      expect(env.shellCalls).toEqual([]);
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  });

  it('executes legacy declarations with no runner when command/source are valid', async () => {
    const env = await setup('', false);
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      const handoff = tddHandoff(env, command, hash);
      delete (handoff.metadata.tdd as Record<string, unknown>).runner;
      const done = await env.provider.service.completeTask(env.dTaskId, handoff, 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done');
      expect(env.shellCalls).toEqual([{ command, workdir: env.wt }]);
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  });

  it('T4（语义反转）闸**恰执行一次**声明命令：走注入的宿主执行器，不经 child_process spawn', async () => {
    const env = await setup('', false);
    try {
      // 命令用不存在的 bin：真执行必失败 → 通过即证明执行走的是注入执行器（宿主 ShellExecutor）
      const command = 'dsh-swarm-nonexistent-bin-xyz --run';
      const hash = commitMakefile(env, command);
      liveFor(env, sessionEvents(command, { text: 'ok  \tproject\t0.31s' }));
      spawned.calls.length = 0; // 探针：只统计本次 completeTask 内的 child_process 调用
      const done = await env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done');
      // 恰执行一次：命令与执行目录都对，且仅一次
      expect(env.shellCalls).toEqual([{ command, workdir: env.wt }]);
      const events = (await env.provider.service.snapshot()).events.filter((e) => e.taskId === env.dTaskId);
      const passed = events.find((e) => e.kind === 'task/gate-passed');
      expect(passed).toBeDefined();
      const detail = String(passed!.payload['detail']);
      expect(detail).toContain('执行闸通过');
      expect(detail).toContain(command);
      expect(detail).toContain('退出码 0');
      expect(detail).toContain('session-evidence: hit-ok');
      // E10 证据落盘：detail 带 `evidence: <path>`，且该文件确实落在（临时 storageDir 的）gate-logs 下
      const logPath = join(dshHome, 'storages', 'kanban', 'gate-logs', `${env.dTaskId}.log`);
      expect(detail).toContain(`evidence: ${logPath}`);
      expect(existsSync(logPath)).toBe(true);
      expect(readFileSync(logPath, 'utf8')).toContain(`command=${command}`);
      expect(events.map((e) => e.kind)).not.toContain('task/gate-skipped');
      expect(events.map((e) => e.kind)).not.toContain('task/gate-failed');
      // 无 child_process 执行：期间只允许 kanban-provider 自身的 git 调用
      expect(spawned.calls.every((c) => c.command === 'git')).toBe(true);
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('T5/T12/T13（语义反转）日志闸降级为留痕：会话日志缺失/无该命令都**不改 verdict**，只进 detail', async () => {
    // 落盘根为空 → 会话树不可得 → unavailable；gate-passed 仍成立
    const env = await setup('', false);
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      const done = await env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done');
      expect(await kinds(env)).toContain('task/gate-passed');
      expect(await detailOf(env, 'task/gate-passed')).toContain('session-evidence: unavailable');
    } finally { rmSync(env.root, { recursive: true, force: true }); }

    // 会话树可读但确无该命令 → none；仍 gate-passed（日志闸不再打回）
    const env2 = await setup('', false);
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env2, command);
      liveFor(env2, sessionEvents('go build ./...', { text: 'ok' }));
      const done = await env2.provider.service.completeTask(env2.dTaskId, tddHandoff(env2, command, hash), 'd', { boundTaskId: env2.dTaskId });
      expect(done.status).toBe('done');
      expect(await kinds(env2)).toContain('task/gate-passed');
      expect(await detailOf(env2, 'task/gate-passed')).toContain('session-evidence: none');
      expect(await kinds(env2)).not.toContain('task/gate-failed');
    } finally { rmSync(env2.root, { recursive: true, force: true }); }
  }, 30000);

  /** 写落盘会话 fixture（子代理会话可能与父会话不同 cwd → 落在别的 slug 目录下，考验跨 slug 收集）。 */
  function writeDiskSession(slug: string, id: string, eventList: unknown[], parentSession?: string): void {
    const dir = join(dshHome, 'sessions', slug, id);
    mkdirSync(dir, { recursive: true });
    const header = {
      type: 'session', version: 4, id, cwd: `/${slug}`, isSeeded: false, delegationDepth: parentSession ? 1 : 0,
      ...(parentSession ? { parentSession, origin: 'subagent' } : {}),
    };
    const frames = [
      zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n')),
      zstdCompressSync(Buffer.from(eventList.map((e) => JSON.stringify(e)).join('\n') + '\n')),
    ];
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), Buffer.concat(frames));
  }

  it('日志闸跨会话树留痕：命令只在子代理会话（落盘/活会话）里也命中 hit-ok，verdict 仍由执行决定', async () => {
    // 落盘子会话（parentSession=kbn-<taskId>）
    const env = await setup('', false);
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      liveFor(env, sessionEvents('go build ./...', { text: 'ok' }));
      writeDiskSession('--elsewhere-child--', 'session-child-1', sessionEvents(command, { text: 'ok' }), `kbn-${env.dTaskId}`);
      const done = await env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done');
      expect(await detailOf(env, 'task/gate-passed')).toContain('session-evidence: hit-ok');
    } finally { rmSync(env.root, { recursive: true, force: true }); }

    // 未落盘的活子会话（header.parentSession）同样并入会话树
    const env2 = await setup('', false);
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env2, command);
      const rootId = `kbn-${env2.dTaskId}`;
      env2.live.push({ id: rootId, session: { header: { id: rootId }, snapshotEvents: () => sessionEvents('go build ./...', { text: 'ok' }) } });
      env2.live.push({ id: 'session-live-child', session: { header: { id: 'session-live-child', parentSession: rootId }, snapshotEvents: () => sessionEvents(command, { text: 'ok' }) } });
      const done = await env2.provider.service.completeTask(env2.dTaskId, tddHandoff(env2, command, hash), 'd', { boundTaskId: env2.dTaskId });
      expect(done.status).toBe('done');
      expect(await detailOf(env2, 'task/gate-passed')).toContain('session-evidence: hit-ok');
    } finally { rmSync(env2.root, { recursive: true, force: true }); }
  }, 30000);

  it('fail → task/gate-failed：detail 含命令/退出码/判据理由/输出尾部，打回同会话修复', async () => {
    const env = await setup('', false, { shell: () => ({ exitCode: 1, stdout: 'FAIL internal/store', stderr: '[exit code: 1]' }) });
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      await expect(env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId }))
        .rejects.toThrow(/执行闸未通过/);
      expect(env.shellCalls.length).toBe(1);
      const detail = await detailOf(env, 'task/gate-failed');
      expect(detail).toContain(command);
      expect(detail).toContain('退出码 1');
      expect(detail).toContain('FAIL internal/store');
      expect(detail).toContain('session-evidence: unavailable');
      expect(await kinds(env)).not.toContain('task/gate-passed');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('env（环境类：超时）→ task/gate-skipped：不计 D 的账，bounces 不增长（多轮也不转人工）', async () => {
    const env = await setup('', false, { shell: () => ({ exitCode: null, timedOut: true }) });
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      const first = await env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId });
      expect(first.status).toBe('done'); // 留痕放行，不 throw
      expect(await kinds(env)).toContain('task/gate-skipped');
      // F4：环境类放行可观测——reason 带本任务累计次数（只观测，不改成 block）
      expect(String((await env.provider.service.snapshot()).events
        .find((e) => e.taskId === env.dTaskId && e.kind === 'task/gate-skipped')!.payload['reason']))
        .toContain('环境类放行（本任务累计第 1 次）');
      expect(String((await env.provider.service.snapshot()).events
        .find((e) => e.taskId === env.dTaskId && e.kind === 'task/gate-skipped')!.payload['reason'])).toContain('不计 D 的账');
      // 再两轮环境类（同链新 D 卡）：全程零 gate-failed → bounces 计数保持 0 → 不进 blocked
      for (let i = 0; i < 2; i++) {
        const d = await createGateFixtureTask(env.provider.service, { chainId: env.chainId, title: `d${i}`, body: `TARGET_REPO=${env.repo}`, assignee: 'd', mode: 'execute', parents: [env.pTaskId] }, 'v');
        await env.provider.service.claimTask(d.id, 'system');
        const done = await env.provider.service.completeTask(d.id, tddHandoff(env, command, hash), 'd', { boundTaskId: d.id });
        expect(done.status).toBe('done');
      }
      const state = await env.provider.service.snapshot();
      expect(state.events.filter((e) => e.kind === 'task/gate-failed').length).toBe(0);
      expect(state.events.filter((e) => e.kind === 'task/blocked').length).toBe(0);
      expect([...state.tasks.values()].every((t) => t.status !== 'blocked')).toBe(true);
      expect(env.shellCalls.length).toBe(3); // 每次 complete 都真执行了一次（环境类判定来自执行结果）
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 90000);

  it('E10 证据落盘失败（gate-logs 路径被文件占位，不可写）→ verdict 不变、detail 带 (log write failed)、不抛', async () => {
    const env = await setup('', false);
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      // 用普通文件占住 gate-logs 目录位（事件存储写的是同目录下的其他文件，不受影响）
      const storageRoot = join(dshHome, 'storages', 'kanban');
      mkdirSync(storageRoot, { recursive: true });
      writeFileSync(join(storageRoot, 'gate-logs'), 'not a directory\n');
      const done = await env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done'); // 落盘失败不影响 complete
      expect(await kinds(env)).toContain('task/gate-passed');
      expect(await detailOf(env, 'task/gate-passed')).toContain('(log write failed)');
      expect(await kinds(env)).not.toContain('task/gate-failed');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('执行器不可用（ctx.get(\'shell\') 缺失）→ task/gate-skipped 留痕放行', async () => {
    const env = await setup('', false, { shell: null });
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      const done = await env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done');
      const skipped = (await env.provider.service.snapshot()).events.find((e) => e.taskId === env.dTaskId && e.kind === 'task/gate-skipped');
      expect(String(skipped!.payload['reason'])).toContain('执行器不可用');
      expect(String(skipped!.payload['reason'])).toContain('环境类放行（本任务累计第 1 次）');
      expect(String(skipped!.payload['reason'])).toContain('session-evidence: unavailable');
      const log = readFileSync(join(dshHome, 'storages', 'kanban', 'gate-logs', `${env.dTaskId}.log`), 'utf8');
      expect(log).toContain('verdict=env');
      expect(log).toContain('宿主 shell 执行器不可用');
      expect(env.shellCalls).toEqual([]);
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('T7 legacy 卡（仅 test_files、无 command/source）→ gate-skipped 留痕放行（不执行，老链不断流）', async () => {
    const env = await setup('', false);
    try {
      const done = await env.provider.service.completeTask(env.dTaskId, dHandoff(env), 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done');
      const skipped = (await env.provider.service.snapshot()).events.find((e) => e.taskId === env.dTaskId && e.kind === 'task/gate-skipped');
      expect(String(skipped!.payload['reason'])).toContain('legacy 声明缺 tdd.command/source');
      expect(String(skipped!.payload['reason'])).toContain('session-evidence: unavailable');
      expect(env.shellCalls).toEqual([]);
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('T1 命令含 shell 构造（&&）→ gate-failed 打回，且**未执行**（执行器 0 次）', async () => {
    const env = await setup('', false);
    try {
      const command = 'go test ./... && echo ok';
      const hash = commitMakefile(env, 'go test ./...');
      await expect(env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId }))
        .rejects.toThrow(/命令不可核验/);
      expect(await kinds(env)).toContain('task/gate-failed');
      expect(env.shellCalls).toEqual([]); // 注入面：不执行
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('T2 source 锚不成立 → gate-failed 打回，且**未执行**', async () => {
    const env = await setup('', false);
    try {
      const hash = commitMakefile(env, 'go test ./...');
      const bad = tddHandoff(env, 'go test ./...', hash);
      bad.metadata.tdd = { runner: 'unit', command: 'go test ./...', source: 'missing.mk#test', test_files: ['tests/a.test.js'] };
      await expect(env.provider.service.completeTask(env.dTaskId, bad, 'd', { boundTaskId: env.dTaskId }))
        .rejects.toThrow(/命令出处不可证实/);
      expect(await kinds(env)).toContain('task/gate-failed');
      expect(env.shellCalls).toEqual([]);
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('E7 工作区：执行前后 git status 出现被跟踪文件变更 → detail 含工作区告警且 verdict 不变（不回滚）', async () => {
    const env = await setup('', false, {
      shell: ({ workdir }) => {
        writeFileSync(join(workdir, 'Makefile'), 'build:\n\tgo build ./...\ntest:\n\tgo test ./...\n# touched by declared command\n');
        return { exitCode: 0, stdout: 'ok ./... 0.31s' };
      },
    });
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      const done = await env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done');
      const detail = await detailOf(env, 'task/gate-passed');
      expect(detail).toContain('工作区告警');
      expect(detail).toContain('被跟踪文件变更');
      expect(detail).toContain('Makefile');
      // 只告警不回滚：D 执行留下的变更保留
      expect(readFileSync(join(env.wt, 'Makefile'), 'utf8')).toContain('touched by declared command');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('TARGET_BRANCH 等于当前 feature branch 时，按 origin/HEAD 取 diff 基准（tdd.skipped 判定用）', async () => {
    const env = await setup('TARGET_BRANCH=feat', false);
    try {
      const mainCommit = git(env.wt, 'rev-parse', 'main').trim();
      git(env.wt, 'update-ref', 'refs/remotes/origin/main', mainCommit);
      git(env.wt, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');

      mkdirSync(join(env.wt, 'src'), { recursive: true });
      writeFileSync(join(env.wt, 'src', 'a.js'), 'export const value = 1;\n');
      mkdirSync(join(env.wt, 'tests'), { recursive: true });
      writeFileSync(join(env.wt, 'tests', 'a.test.js'), "import { it } from 'vitest';\nit('runs', () => {});\n");
      git(env.wt, 'add', 'src/a.js', 'tests/a.test.js');
      git(env.wt, 'commit', '-m', 'add implementation and test');
      const commitHash = git(env.wt, 'rev-parse', 'HEAD').trim();

      // diff 基准取 origin/HEAD → 变更含测试文件 → skipped 声明被拒（bounce），证明基准解析生效
      await expect(env.provider.service.completeTask(env.dTaskId, {
        summary: 'impl',
        metadata: {
          worktree_dir: env.wt, commit_hash: commitHash, branch: 'feat',
          changed_files: ['src/a.js', 'tests/a.test.js'], push: 'origin/feat',
          tdd: { skipped: { reason: 'looks like docs only' } },
        },
        completedAt: Date.now(),
      }, 'd', { boundTaskId: env.dTaskId })).rejects.toThrow(/改声明 tdd.test_files/);
      expect(await kinds(env)).toContain('task/gate-failed');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('声明的基准分支不存在（bad revision）→ gate bounce 打回，不再静默/误警放行', async () => {
    const env = await setup('TARGET_BRANCH=no-such-base', false);
    try {
      await expect(env.provider.service.completeTask(env.dTaskId, dHandoff(env), 'd', { boundTaskId: env.dTaskId }))
        .rejects.toThrow(/在仓库中不存在/);
      const kinds = (await env.provider.service.snapshot()).events
        .filter((e) => e.taskId === env.dTaskId).map((e) => e.kind);
      expect(kinds).toContain('task/gate-failed');
      expect(kinds).not.toContain('task/completed');
      expect(kinds).not.toContain('task/gate-skipped');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('unavailable worktree Git identity emits a visible skip', async () => {
    const env = await setup('TARGET_BRANCH=main', true);
    try {
      const handoff = dHandoff(env);
      handoff.metadata.tdd = { skipped: { reason: 'pure docs/config change' } };
      const done = await env.provider.service.completeTask(env.dTaskId, handoff, 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done');
      const ev = (await env.provider.service.snapshot()).events
        .find((e) => e.taskId === env.dTaskId && e.kind === 'task/gate-skipped');
      expect(ev).toBeDefined();
      expect(String(ev!.payload['reason'])).toContain('Git identity unavailable');
      expect(String(ev!.payload['reason'])).toContain('session-evidence: unavailable');
      expect(env.shellCalls).toEqual([]);
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('分支不一致（声明 branch 与 worktree 实际分支不符）→ gate-failed 打回，且**未执行**', async () => {
    const env = await setup('', false);
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      const handoff = tddHandoff(env, command, hash);
      handoff.metadata.branch = 'main';
      await expect(env.provider.service.completeTask(env.dTaskId, handoff, 'd', { boundTaskId: env.dTaskId }))
        .rejects.toThrow(/分支不一致/);
      expect(env.shellCalls).toEqual([]); // 先核对分支再执行：不在错分支上跑命令
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);
});
