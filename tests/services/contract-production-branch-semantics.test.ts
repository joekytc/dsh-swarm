import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContractProductionDeps } from '../../src/services/contract-production.js';
import type { RunRecord } from '../../src/domain/execution-contract.js';
import { createContractExecutionFixture, MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import * as policyModule from '../../src/domain/contract-policy.js';
import * as worktreeModule from '../../src/services/worktree-binding.js';

type ExecutionDeps = Parameters<typeof import('../../src/services/contract-execution.js').createContractExecution>[0];
const captured = vi.hoisted(() => ({ deps: null as null | Pick<ExecutionDeps, 'verifyWorktree' | 'resolveSources' | 'snapshot'> }));
vi.mock('../../src/services/contract-execution.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/services/contract-execution.js')>();
  return {
    ...actual,
    createContractExecution: (deps: typeof captured.deps) => {
      captured.deps = deps;
      return { run: async () => ({ ok: true, value: null }), dispose: async () => {} };
    },
  };
});

import { createContractProductionExecution } from '../../src/services/contract-production.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  captured.deps = null;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(semantics: 'new' | 'legacy') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contract-production-branches-')));
  roots.push(root);
  const repoDir = join(root, 'repo');
  const worktreeDir = semantics === 'new' ? join(repoDir, '.worktree', 'approved-task') : join(root, 'worktree');
  mkdirSync(repoDir);
  if (semantics === 'new') mkdirSync(join(repoDir, '.worktree'));
  const git = (...args: string[]) => execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'master');
  git('config', 'user.name', 'fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(repoDir, 'tracked.txt'), 'fixture\n');
  git('add', 'tracked.txt');
  git('commit', '-m', 'fixture');
  git('worktree', 'add', '-b', 'feature/delivery', worktreeDir);
  const template = createContractExecutionFixture();
  const repo = {
    repoDir, commonGitDir: null, baselineSha: git('rev-parse', 'HEAD'),
    targetBranch: semantics === 'new' ? 'feature/delivery' : 'master',
    ...(semantics === 'new' ? { baseBranch: 'master', executionMode: 'in-repo-worktree' as const,
      worktreeName: 'approved-task', executionDir: worktreeDir } : {}),
  };
  const oldPolicy = [...template.index.policies.values()][0]!;
  const policy = { ...oldPolicy, body: { ...oldPolicy.body, repo } };
  const oldPlan = [...template.index.plans.values()][0]!;
  const plan = oldPlan;
  const task = { id: 'task-d', chainId: 'chain-1', assignee: 'd', mode: 'execute', status: 'running', body: `TARGET_REPO=` + repoDir };
  const chain = { id: 'chain-1', specCardId: 'spec-1', executionContractVersion: 2 };
  const contracts = template.index;
  // verifyInputs resolves policies by ID and revision.
  const policyKey = policy.ref.id + ':' + policy.ref.revision;
  const planKey = plan.ref.id + ':' + plan.ref.revision;
  contracts.policies.set(policyKey, policy);
  contracts.plans.set(planKey, plan);
  const state = {
    tasks: new Map([[task.id, task]]), chains: new Map([[chain.id, chain]]),
    specCards: new Map([['spec-1', { chainId: chain.id, status: 'approved', attachments: [{ kind: 'file-prefetch', ref: repoDir }] }]]),
    contracts, handoffs: new Map(), runtime: { adoptedChains: new Map(), deliveryAnchors: new Map() },
  };
  vi.spyOn(policyModule, 'resolveContract').mockReturnValue({ ok: true, value: { chainId: chain.id, policy, plan } });
  const calls = vi.spyOn(worktreeModule, 'checkRegisteredWorktree');
  const artifacts = new MemoryExecutionArtifacts();
  const service = { snapshotSync: () => state, contractIndexSnapshot: () => contracts } as unknown as ContractProductionDeps['service'];
  const input = { taskId: task.id, sessionId: 'kbn-task-d', agentCwd: worktreeDir, action: 'd-gate' as const };
  const run = { id: 'run-1', requestId: 'request-1', taskId: task.id, chainId: chain.id, itemId: plan.body.items[0]!.id,
    policyRef: policy.ref, planRef: plan.ref, before: { worktreeDir, branch: 'feature/delivery' } } as RunRecord;
  contracts.pendingRuns.set(run.requestId, {
    request: { request: { ...template.request, expectedPolicyRef: policy.ref, expectedPlanRef: plan.ref }, selectedFiles: [] },
  } as never);
  return { repo, worktreeDir, policy, plan, service, input, calls, artifacts, run, request: template.request };
}

function expectedNew(repo: ReturnType<typeof fixture>['repo']) {
  return { targetRepoDir: repo.repoDir, worktreeDir: repo.executionDir, targetBranch: 'feature/delivery',
    baseBranch: 'master', executionMode: 'in-repo-worktree', worktreeName: 'approved-task', executionDir: repo.executionDir };
}

function expectLegacy(args: { baseBranch?: string | null; executionDir?: string }, repo: ReturnType<typeof fixture>['repo'], worktreeDir: string) {
  expect(args).toMatchObject({ targetRepoDir: repo.repoDir, worktreeDir, targetBranch: 'master' });
  expect(args.baseBranch).toBeUndefined();
  expect(args.executionDir).toBeUndefined();
}

describe('contract-production approved worktree wiring', () => {
  it('resolves repo-qualified plan source refs against the selected worktree root', async () => {
    const f = fixture('new');
    writeFileSync(join(f.worktreeDir, 'package.json'), '{"name":"repo"}\n');
    Object.assign(f.plan.body.items[0]!, { sourceRefs: ['repo/package.json:10', 'repo/repo/package.json:11'] });
    const execution = await createContractProductionExecution({ service: f.service, ctx: { get: () => null }, artifacts: f.artifacts, timeoutMs: () => 1000 }, f.input);
    const item = f.plan.body.items[0]!;
    const refs = policyModule.canonicalExecutionSourceRefs(item.sourceRefs, f.repo.repoDir);
    expect(refs).toEqual(['package.json', 'repo/package.json']);
    const missing = vi.fn();
    expect((await captured.deps!.resolveSources(refs, item, missing)).size).toBe(0);
    expect(missing).toHaveBeenCalledExactlyOnceWith('repo/package.json', 'missing-file');
    mkdirSync(join(f.worktreeDir, 'repo'));
    writeFileSync(join(f.worktreeDir, 'repo/package.json'), '{"name":"nested"}');
    const sources = await captured.deps!.resolveSources(refs, item);
    expect([...sources.keys()]).toEqual(refs);
    const artifact = sources.get('package.json');
    expect(artifact).toMatchObject({ complete: true });
    expect(await f.artifacts.readJson(artifact!)).toMatchObject({ sourceRef: 'package.json' });
    await execution.dispose();
  });

  it('requires actual bytes even for a declared bootstrap output and keeps unrelated missing files distinct', async () => {
    const f = fixture('new');
    const item = f.plan.body.items[0]!;
    Object.assign(item, { sourceRefs: ['repo/generated.json:1', 'repo/existing.json:1'] });
    Object.assign(f.plan.body, { bootstrap: [{ argv: ['node', 'prepare.js'], writes: ['generated.json'] }] });
    const execution = await createContractProductionExecution({ service: f.service, ctx: { get: () => null }, artifacts: f.artifacts, timeoutMs: () => 1000 }, f.input);
    const refs = ['generated.json', 'existing.json'];
    const issue = vi.fn();
    const collect = () => captured.deps!.resolveSources(refs, item, issue);
    try {
      expect((await collect()).size).toBe(0);
      expect(issue.mock.calls).toEqual([['generated.json', 'pending-generation'], ['existing.json', 'missing-file']]);
      writeFileSync(join(f.worktreeDir, 'existing.json'), '{}');
      issue.mockClear();
      expect((await collect()).size).toBe(0);
      expect(issue.mock.calls).toEqual([['generated.json', 'pending-generation']]);
      writeFileSync(join(f.worktreeDir, 'generated.json'), '{}');
      expect([...(await collect()).keys()]).toEqual(refs);
      expect(issue).toHaveBeenCalledTimes(1);
    } finally { await execution.dispose(); }
  });

  it('distinguishes source storage failure and a mismatched digest before retrying', async () => {
    const f = fixture('new');
    const item = f.plan.body.items[0]!;
    Object.assign(item, { sourceRefs: ['repo/tracked.txt:1'] });
    const execution = await createContractProductionExecution({ service: f.service, ctx: { get: () => null }, artifacts: f.artifacts, timeoutMs: () => 1000 }, f.input);
    const issue = vi.fn();
    const collect = () => captured.deps!.resolveSources(['tracked.txt'], item, issue);
    vi.spyOn(f.artifacts, 'putJson').mockRejectedValueOnce(new Error('write failed'))
      .mockResolvedValueOnce({sha256:'0'.repeat(64),path:'objects/bad.json',mediaType:'application/json',complete:true});
    try {
      expect((await collect()).size).toBe(0);
      expect(issue).toHaveBeenLastCalledWith('tracked.txt', 'artifact-write');
      expect((await collect()).size).toBe(0);
      expect(issue).toHaveBeenLastCalledWith('tracked.txt', 'artifact-digest');
      expect((await collect()).size).toBe(1);
      expect(issue).toHaveBeenCalledTimes(2);
    } finally { await execution.dispose(); }
  });

  it('invalidates one selected input, all shared inputs, and every changed HEAD across ten items', async () => {
    const f = fixture('new');
    const items = Array.from({length: 10}, (_, i) => ({ ...f.plan.body.items[0]!, id: 'sample-' + i, sourceRefs: ['tracked.txt'] }));
    const plan = { ...f.plan.body, items };
    const policy = { ...f.policy.body, exactFiles: ['tracked.txt'] };
    for (const item of items) writeFileSync(join(f.worktreeDir, item.id), item.id);
    const execution = await createContractProductionExecution({ service: f.service, ctx: { get: () => null }, artifacts: f.artifacts, timeoutMs: () => 1000 }, f.input);
    const collect = async () => {
      const digests: { head: string | null; input: string }[] = [];
      for (const item of items) {
        const snap = await captured.deps!.snapshot({ phase: 'before', item, plan, policy,
          request: { ...f.request, itemId: item.id }, selectedFiles: [item.id], sourceArtifacts: [],
          repo: f.repo, worktreeDir: f.worktreeDir, branch: 'feature/delivery' });
        expect(snap.inputCoverage).toBe('complete');
        digests.push({ head: snap.headSha, input: snap.inputDigest });
      }
      return digests;
    };
    try {
      const base = await collect();
      const changed = async () => (await collect()).flatMap((digest,i) => digest.input === base[i]!.input && digest.head === base[i]!.head ? [] : [i]);
      writeFileSync(join(f.worktreeDir, items[4]!.id), 'modified');
      expect(await changed()).toEqual([4]);
      writeFileSync(join(f.worktreeDir, items[4]!.id), items[4]!.id);
      writeFileSync(join(f.worktreeDir, 'tracked.txt'), 'modified');
      expect(await changed()).toHaveLength(10);
      writeFileSync(join(f.worktreeDir, 'tracked.txt'), 'fixture' + String.fromCharCode(10));
      expect(await changed()).toEqual([]);
      execFileSync('git', ['-C', f.worktreeDir, 'commit', '--allow-empty', '-m', 'fixture revision']);
      const revised = await collect();
      expect(revised.map(row => row.input)).toEqual(base.map(row => row.input));
      expect(revised.filter((row, i) => row.head !== base[i]!.head)).toHaveLength(10);
      expect(await changed()).toHaveLength(10);
    } finally { await execution.dispose(); }
  });

  it('uses the selected additional repository binding and persisted delivery anchor', async () => {
    const f = fixture('new');
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'contract-production-additional-')));
    roots.push(root);
    const repoDir = join(root, 'repo-b');
    const worktreeDir = join(repoDir, '.worktree', 'approved-task-b');
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(join(repoDir, '.worktree'), { recursive: true });
    const git = (...args: string[]) => execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-b', 'master');
    git('config', 'user.name', 'fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    writeFileSync(join(repoDir, 'tracked-b.txt'), 'fixture-b\n');
    git('add', 'tracked-b.txt');
    git('commit', '-m', 'fixture-b');
    git('worktree', 'add', '-b', 'feature/delivery-b', worktreeDir);
    const additional = {
      ...f.repo, repoDir, baselineSha: git('rev-parse', 'HEAD'), targetBranch: 'feature/delivery-b',
      baseBranch: 'master', executionMode: 'in-repo-worktree' as const,
      worktreeName: 'approved-task-b', executionDir: undefined,
    };
    f.policy.body.additionalRepos = [additional];
    (f.plan.body.items[0] as { repoIndex?: number }).repoIndex = 1;
    const state = f.service.snapshotSync();
    state.specCards.get('spec-1')!.attachments.push({ name: 'repository-b', kind: 'file-prefetch', ref: repoDir });
    state.runtime.deliveryAnchors.set('task-d', [{ repoDir, worktreeDir, branch: 'feature/delivery-b' }] as never);
    f.input.agentCwd = f.repo.repoDir;
    const execution = await createContractProductionExecution({ service: f.service, ctx: { get: () => null }, artifacts: f.artifacts, timeoutMs: () => 1000 }, f.input);

    const result = await execution.run({ taskId: 'task-d', chainId: 'chain-1', itemId: f.plan.body.items[0]!.id } as never);

    expect(result).toMatchObject({ ok: true });
    expect(f.calls).toHaveBeenCalledTimes(1);
    expect(f.calls.mock.calls[0]![0]).toMatchObject({
      targetRepoDir: repoDir, worktreeDir, targetBranch: 'feature/delivery-b',
      baseBranch: 'master', executionMode: 'in-repo-worktree',
    });
    const item = f.plan.body.items[0]!;
    Object.assign(item, { sourceRefs: ['repo-b/tracked-b.txt:1'] });
    const refs = policyModule.canonicalExecutionSourceRefs(item.sourceRefs, repoDir);
    const sources = await captured.deps!.resolveSources(refs, item);
    expect([...sources.keys()]).toEqual(['tracked-b.txt']);
    await execution.dispose();
  });

  for (const semantics of ['new', 'legacy'] as const) {
    it(`resolveCurrent forwards ` + semantics + ` binding during run`, async () => {
      const f = fixture(semantics);
      const execution = await createContractProductionExecution({ service: f.service, ctx: { get: () => null }, artifacts: f.artifacts, timeoutMs: () => 1000 }, f.input);
      const result = await execution.run({} as never);
      expect(f.calls).toHaveBeenCalledTimes(1);
      const args = f.calls.mock.calls[0]![0];
      if (semantics === 'new') { expect(args).toMatchObject(expectedNew(f.repo)); expect(result).toMatchObject({ ok: true }); }
      else { expectLegacy(args, f.repo, f.worktreeDir); expect(result).toMatchObject({ ok: true }); }
      await execution.dispose();
    });

    it(`verifyWorktree forwards ` + semantics + ` binding through production execution`, async () => {
      const f = fixture(semantics);
      const execution = await createContractProductionExecution({ service: f.service, ctx: { get: () => null }, artifacts: f.artifacts, timeoutMs: () => 1000 }, f.input);
      const result = await captured.deps!.verifyWorktree({ request: f.request, item: f.plan.body.items[0]!, repo: f.repo, worktreeDir: f.worktreeDir });
      expect(f.calls).toHaveBeenCalledTimes(1);
      const args = f.calls.mock.calls[0]![0];
      if (semantics === 'new') { expect(args).toMatchObject(expectedNew(f.repo)); expect(result).toBe(true); }
      else { expectLegacy(args, f.repo, f.worktreeDir); expect(result).toBe(true); }
      await execution.dispose();
    });

    it(`verifyCurrentInputs forwards ` + semantics + ` binding from the active policy`, async () => {
      const f = fixture(semantics);
      const execution = await createContractProductionExecution({ service: f.service, ctx: { get: () => null }, artifacts: f.artifacts, timeoutMs: () => 1000 }, f.input);
      await execution.verifyCurrentInputs(f.run);
      expect(f.calls).toHaveBeenCalledTimes(1);
      const args = f.calls.mock.calls[0]![0];
      if (semantics === 'new') expect(args).toMatchObject(expectedNew(f.repo));
      else expectLegacy(args, f.repo, f.worktreeDir);
      expect(await f.calls.mock.results[0]!.value).toMatchObject({ kind: 'registered', branch: 'feature/delivery' });
      await execution.dispose();
    });
  }
});
