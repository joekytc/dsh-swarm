import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentRunner } from '../../src/dispatcher/agent-runner.js';
import { runtimeAttemptKey, runtimeTargetKey } from '../../src/domain/runtime-execution.js';
import { prepareDeliveryWorktree } from '../../src/services/delivery-worktree.js';
import type { BoardState, Task } from '../../src/domain/types.js';
import { checkRegisteredWorktree } from '../../src/services/worktree-binding.js';
import { readAuthoritativeGitDelivery } from '../../src/services/contract-publication.js';
import { validatePlan, validatePolicy } from '../../src/domain/contract-policy.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';

// Substitute only Git observations; no Git command or repository is written.
const git = vi.hoisted(() => ({
  root: '/fake-swarm/repo', inRepo: '/fake-swarm/repo/.worktree/task',
  external: '/fake-swarm/sibling', outside: '/other-swarm/sibling',
  branches: {} as Record<string, string>, sha: 'a'.repeat(40),
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, realpath: async (path: string) => path.startsWith('/fake-swarm') || path.startsWith('/other-swarm') ? path : actual.realpath(path) };
});
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, realpathSync: Object.assign((path: string) => path.startsWith('/fake-swarm') || path.startsWith('/other-swarm') ? path : actual.realpathSync(path), { native: actual.realpathSync.native }) };
});
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: (_command: string, args: string[], _options: unknown, done: (error: Error | null, stdout: string, stderr: string) => void) => {
    const dir = args[1]!;
    if (!dir.startsWith('/fake-swarm') && !dir.startsWith('/other-swarm')) return actual.execFile(_command, args, _options as never, done);
    const cmd = args.slice(2);
    let out = '';
    if (cmd.includes('--git-common-dir')) out = '/fake-swarm/repo/.git';
    else if (cmd[0] === 'symbolic-ref' || (cmd[0] === 'branch' && cmd[1] === '--show-current')) out = git.branches[dir] ?? '';
    else if (cmd[0] === 'worktree' && cmd[1] === 'list') out = Object.entries(git.branches).map(([path, branch]) => 'worktree ' + path + '\nHEAD ' + git.sha + '\nbranch refs/heads/' + branch + '\n').join('\n');
    else if (cmd[0] === 'rev-parse' || cmd[0] === 'merge-base') out = git.sha;
    else if (cmd[0] === 'diff') out = 'src/change.ts\n';
    else if (cmd[0] === 'ls-remote') out = git.sha + '\t' + cmd[3] + '\n';
    else if (cmd[0] !== 'status') throw new Error('Unexpected git probe: ' + cmd.join(' '));
    queueMicrotask(() => done(null, out, ''));
    return {};
  } };
});
const policy = (repo: Record<string, unknown>) => ({
  repo: { repoDir: git.root, commonGitDir: null, baselineSha: git.sha, ...repo },
  additionalRepos: [],
  targets: [{ id: 'a', text: 'Preserve behavior', mandatory: true }],
  runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
  verificationRequirements: [{ targetId: 'a', layer: 'unit', method: 'automated', gapId: null }],
  exactFiles: ['src/change.ts'], gaps: [], featurePushRequired: false,
});
beforeEach(() => {
  git.branches = { [git.root]: 'master', [git.inRepo]: 'feat/work', [git.external]: 'feat/work', [git.outside]: 'feat/work' };
});
it('validates Windows repository bindings without rewriting the approval snapshot', () => {
  const body = policy({ repoDir: 'C:\\work\\project', executionDir: 'C:/work/.worktree/project',
    commonGitDir: 'C:\\work\\project\\.git', baseBranch: 'main', targetBranch: 'feat/work', mergeTarget: null });
  const snapshot = structuredClone(body);
  expect(validatePolicy(body)).toEqual({ ok: true, value: snapshot });
  expect(body).toEqual(snapshot);
  expect(validatePolicy({ ...body, repo: { ...body.repo, executionDir: 'C:relative' } })).toMatchObject({ ok: false });
});

describe('verification item repository selection', () => {
  function planWithRepoIndex(repoIndex?: number, additional = false) {
    const approvedRepo = { ...policy({}).repo, targetBranch: 'feat/work' };
    const body = {
      ...policy({ targetBranch: 'feat/work' }),
      ...(additional ? { additionalRepos: [{ ...approvedRepo, repoDir: git.root + '-b' }] } : {}),
    };
    const ref = { id: 'policy-plan', revision: 1, digest: canonicalDigest(body) };
    const item = {
      id: 'verify-a', obligationIds: ['obligation-a'], targetIds: ['a'],
      method: 'automated' as const, layer: 'unit', runner: 'vitest',
      argv: ['npm', 'test', '--', 'src/change.ts'], cwd: '.', sourceRefs: ['source-a'],
      selection: { kind: 'files' as const, values: ['src/change.ts'] },
      expectedAssertions: ['runs the selected test'], evidenceRequirements: ['raw output'], gapId: null,
      ...(repoIndex === undefined ? {} : { repoIndex }),
    };
    const plan = {
      policyRef: ref, items: [item], constraintEvidence: [], artifactRefs: [],
      bootstrap: [], dependencies: [],
    };
    return { body, ref, plan };
  }

  it('defaults omitted repoIndex to the primary repository and accepts approved indices', () => {
    const omitted = planWithRepoIndex();
    expect(validatePlan(omitted.plan, { ref: omitted.ref, body: omitted.body } as never)).toMatchObject({ ok: true });
    const primary = planWithRepoIndex(0, true);
    expect(validatePlan(primary.plan, { ref: primary.ref, body: primary.body } as never)).toMatchObject({ ok: true });
    const additional = planWithRepoIndex(1, true);
    expect(validatePlan(additional.plan, { ref: additional.ref, body: additional.body } as never)).toMatchObject({ ok: true });
  });

  it.each([-1, 2, 1.5, Number.MAX_SAFE_INTEGER + 1])('rejects invalid repoIndex %s', repoIndex => {
    const candidate = planWithRepoIndex(repoIndex, true);
    expect(validatePlan(candidate.plan, { ref: candidate.ref, body: candidate.body } as never)).toMatchObject({
      ok: false, paths: ['items[0].repoIndex'],
    });
    const withoutAdditional = planWithRepoIndex(1);
    expect(validatePlan(withoutAdditional.plan, { ref: withoutAdditional.ref, body: withoutAdditional.body } as never)).toMatchObject({
      ok: false, paths: ['items[0].repoIndex'],
    });
  });
});

describe('approved branch semantics and execution directory', () => {
  it('keeps the same approved delivery branch and baseline in all three modes', () => {
    for (const mode of [
      { executionMode: 'checkout' },
      { executionMode: 'in-repo-worktree', worktreeName: 'task' },
      { executionDir: git.external },
    ]) {
      const result = validatePolicy(policy({ baseBranch: 'master', targetBranch: 'feat/work', mergeTarget: null, ...mode }));
      expect(result).toMatchObject({ ok: true, value: { repo: { baseBranch: 'master', targetBranch: 'feat/work', mergeTarget: null, baselineSha: git.sha } } });
    }
  });
  it('does not let in-repo mode substitute an unapproved delivery branch during publication', async () => {
    git.branches[git.inRepo] = 'feat/unapproved';
    const chainId = 'chain-a';
    const finalD = { id: 'd-a', chainId, body: 'TARGET_REPO=' + git.root } as Task;
    const repo = { repoDir: git.root, commonGitDir: '/fake-swarm/repo/.git', baselineSha: git.sha, baseBranch: 'master', targetBranch: 'feat/work', mergeTarget: null, executionMode: 'in-repo-worktree', worktreeName: 'task' };
    const state = {
      chains: new Map([[chainId, { id: chainId, specCardId: 'spec-a', workspaceDir: '/fake-swarm', executionContractVersion: 2 }]]),
      specCards: new Map([['spec-a', { chainId, status: 'approved', attachments: [{ kind: 'file-prefetch', ref: git.root }] }]]),
      contracts: { active: new Map([[chainId, { policyRef: { id: 'p', revision: 1 } }]]), policies: new Map([['p:1', { body: { repo } }]]) },
      runtime: { deliveryAnchors: new Map([['d-a', { taskId: 'd-a', chainId, baseSha: git.sha }]]) },
    } as unknown as BoardState;
    await expect(readAuthoritativeGitDelivery({ state, chainId, finalD, requiredPush: false, metadata: {
      commit_hash: git.sha, branch: 'feat/unapproved', worktree_dir: git.inRepo,
      changed_files: ['src/change.ts'], push: { status: 'not-required', evidenceRefs: [] },
    } })).rejects.toThrow(/branch/i);
  });
  it('rejects checkout when base and delivery differ, then accepts the corrected branch', async () => {
    const input = { targetRepoDir: git.root, worktreeDir: git.root, workspaceDir: '/fake-swarm', executionMode: 'checkout' as const, baseBranch: 'master', targetBranch: 'feat/work', mergeTarget: null };
    const rejected = await checkRegisteredWorktree(input);
    expect(rejected).toMatchObject({ kind: 'bounce', reason: expect.stringContaining('execution-dir-branch-mismatch') });
    if (rejected.kind === 'bounce') {
      expect(rejected.reason).toMatch(/worktree/i);
      expect(rejected.reason).toMatch(/baseBranch|base branch/i);
    }
    const recovered = await checkRegisteredWorktree({ ...input, targetBranch: 'master' });
    expect(recovered).toMatchObject({ kind: 'registered', branch: 'master', workdir: git.root });
  });
  it('binds a registered sibling worktree inside the chain workspace', async () => {
    const input = { targetRepoDir: git.root, worktreeDir: git.external, workspaceDir: '/fake-swarm', baseBranch: 'master', targetBranch: 'feat/work', executionDir: git.external };
    expect(await checkRegisteredWorktree(input)).toMatchObject({ kind: 'registered', workdir: git.external, branch: 'feat/work' });
  });
  it('rejects an outside directory and recovers with the sibling in the same workspace', async () => {
    const input = { targetRepoDir: git.root, workspaceDir: '/fake-swarm', baseBranch: 'master', targetBranch: 'feat/work' };
    const outside = { ...input, worktreeDir: git.outside, executionDir: git.outside };
    const inside = { ...input, worktreeDir: git.external, executionDir: git.external };
    const rejected = await checkRegisteredWorktree(outside);
    expect(rejected).toMatchObject({ kind: 'bounce', reason: expect.stringContaining('outside chain workspace') });
    const recovered = await checkRegisteredWorktree(inside);
    expect(recovered).toMatchObject({ kind: 'registered', workdir: git.external, branch: 'feat/work' });
  });
  it('does not require the repository-root branch for a linked execution worktree', async () => {
    git.branches[git.root] = 'wrong-base';
    const input = { targetRepoDir: git.root, worktreeDir: git.inRepo, workspaceDir: '/fake-swarm', baseBranch: 'master', targetBranch: 'feat/work', executionMode: 'in-repo-worktree' as const, worktreeName: 'task' };
    expect(await checkRegisteredWorktree(input)).toMatchObject({ kind: 'registered', workdir: git.inRepo, branch: 'feat/work' });
  });
  it('rejects a wrong repository-root branch when checkout runs in that root and recovers after correction', async () => {
    git.branches[git.root] = 'wrong-base';
    const input = { targetRepoDir: git.root, worktreeDir: git.root, workspaceDir: '/fake-swarm', baseBranch: 'master', targetBranch: 'master', executionMode: 'checkout' as const };
    expect(await checkRegisteredWorktree(input)).toMatchObject({ kind: 'bounce', reason: expect.stringContaining('repo-root-branch-mismatch') });
    git.branches[git.root] = 'master';
    expect(await checkRegisteredWorktree(input)).toMatchObject({ kind: 'registered', branch: 'master' });
  });
  it('rejects a wrong execution branch and succeeds after correction', async () => {
    git.branches[git.inRepo] = 'wrong-feature';
    const input = { targetRepoDir: git.root, worktreeDir: git.inRepo, workspaceDir: '/fake-swarm', baseBranch: 'master', targetBranch: 'feat/work', executionMode: 'in-repo-worktree' as const, worktreeName: 'task' };
    expect(await checkRegisteredWorktree(input)).toMatchObject({ kind: 'bounce', reason: expect.stringContaining('execution-dir-branch-mismatch') });
    git.branches[git.inRepo] = 'feat/work';
    expect(await checkRegisteredWorktree(input)).toMatchObject({ kind: 'registered', branch: 'feat/work' });
  });
  it('retains legacy checkout behavior when all branch roles coincide', async () => {
    expect(await checkRegisteredWorktree({ targetRepoDir: git.root, worktreeDir: git.root, workspaceDir: '/fake-swarm', targetBranch: 'master', executionMode: 'checkout' })).toMatchObject({ kind: 'registered', workdir: git.root, branch: 'master' });
  });
});

// Every Git write below is confined to a new mkdtemp repository; no remote exists.
function realGit(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}
function realRepo() {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'branch-contract-')));
  const repo = join(workspace, 'repo');
  mkdirSync(repo);
  realGit(repo, 'init', '-q', '-b', 'master');
  realGit(repo, 'config', 'user.name', 'fixture');
  realGit(repo, 'config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(repo, 'change.txt'), 'baseline\n');
  realGit(repo, 'add', 'change.txt');
  realGit(repo, 'commit', '-q', '-m', 'baseline');
  return { workspace, repo, baseSha: realGit(repo, 'rev-parse', 'HEAD') };
}
function publicationState(repo: Record<string, unknown>, workspace: string, baseSha: string) {
  const chainId = 'real-chain';
  const finalD = { id: 'real-d', chainId, body: 'TARGET_REPO=' + repo.repoDir } as Task;
  const state = {
    chains: new Map([[chainId, { id: chainId, specCardId: 'spec', workspaceDir: workspace, executionContractVersion: 2 }]]),
    specCards: new Map([['spec', { chainId, status: 'approved', attachments: [{ kind: 'file-prefetch', ref: repo.repoDir }] }]]),
    contracts: { active: new Map([[chainId, { policyRef: { id: 'policy', revision: 1 } }]]), policies: new Map([['policy:1', { body: { repo } }]]) },
    runtime: { deliveryAnchors: new Map([[finalD.id, { taskId: finalD.id, chainId, baseSha }]]) },
  } as unknown as BoardState;
  return { state, chainId, finalD };
}

describe('real repository publication and delivery anchors', () => {
  it('rejects checkout on one directory when base and delivery branches differ', async () => {
    const { workspace, repo } = realRepo();
    const result = await checkRegisteredWorktree({ targetRepoDir: repo, worktreeDir: repo, workspaceDir: workspace,
      baseBranch: 'master', targetBranch: 'feat/work', executionMode: 'checkout' });
    expect(result).toMatchObject({ kind: 'bounce', reason: expect.stringContaining('execution-dir-branch-mismatch') });
    if (result.kind === 'bounce') {
      expect(result.reason).toMatch(/worktree/i);
      expect(result.reason).toMatch(/baseBranch/);
      expect(result.reason).toMatch(/retry/i);
    }
    const corrected = await checkRegisteredWorktree({ targetRepoDir: repo, worktreeDir: repo, workspaceDir: workspace,
      baseBranch: 'master', targetBranch: 'master', executionMode: 'checkout' });
    expect(corrected).toMatchObject({ kind: 'registered', branch: 'master' });
  });

  it.each(['checkout', 'in-repo-worktree', 'executionDir'] as const)(
    'publishes %s with the approved branch and actual baseline without origin', async mode => {
      const { workspace, repo, baseSha } = realRepo();
      const targetBranch = mode === 'checkout' ? 'master' : 'feat/work';
      let workdir = repo;
      if (mode === 'in-repo-worktree') {
        mkdirSync(join(repo, '.worktree'));
        workdir = join(repo, '.worktree', 'task');
        realGit(repo, 'worktree', 'add', '-q', '-b', targetBranch, workdir, baseSha);
      } else if (mode === 'executionDir') {
        workdir = join(workspace, 'sibling');
        realGit(repo, 'worktree', 'add', '-q', '-b', targetBranch, workdir, baseSha);
      }
      const executionMode = mode === 'in-repo-worktree' ? 'in-repo-worktree' : 'checkout';
      const anchor = await prepareDeliveryWorktree({ chainId: 'real-chain', taskId: 'real-d', repoDir: repo,
        chainWorkspaceDir: workspace, storageDir: join(workspace, 'storage'), baseSha, sourceTaskId: null,
        targetBranch, executionMode, executionDirectory: workdir });
      expect(anchor).toMatchObject({ branch: targetBranch, baseSha, worktreeDir: workdir });
      expect(realGit(repo, 'rev-parse', 'master')).toBe(baseSha);
      writeFileSync(join(workdir, 'change.txt'), 'delivered\n');
      realGit(workdir, 'add', 'change.txt');
      realGit(workdir, 'commit', '-q', '-m', 'delivery');
      const commit = realGit(workdir, 'rev-parse', 'HEAD');
      const approved = { repoDir: repo, commonGitDir: realGit(repo, 'rev-parse', '--absolute-git-dir'),
        baselineSha: baseSha, baseBranch: 'master', targetBranch, mergeTarget: null, executionMode,
        ...(mode === 'in-repo-worktree' ? { worktreeName: 'task' } : {}),
        ...(mode === 'executionDir' ? { executionDir: workdir } : {}) };
      const input = publicationState(approved, workspace, baseSha);
      const result = await readAuthoritativeGitDelivery({ ...input, requiredPush: false,
        metadata: { commit_hash: commit, branch: targetBranch, worktree_dir: workdir,
          changed_files: ['change.txt'], push: { status: 'not-required', evidenceRefs: [] } } });
      expect(result).toMatchObject({ featureBranch: targetBranch, targetBranch: null,
        targetRepo: repo, changeSetExact: true, featureBranchVerified: true, remoteFeatureRef: null });
    }, 15000);

  it('requires the initial feature HEAD to equal baseSha, but reuses a persisted anchor after a descendant commit', async () => {
    const { workspace, repo, baseSha } = realRepo();
    const workdir = join(workspace, 'feature');
    realGit(repo, 'worktree', 'add', '-q', '-b', 'feat/work', workdir, baseSha);
    const input = { chainId: 'anchor-chain', taskId: 'anchor-d', repoDir: repo, chainWorkspaceDir: workspace,
      storageDir: join(workspace, 'storage'), baseSha, sourceTaskId: null, targetBranch: 'feat/work',
      executionDirectory: workdir, executionMode: 'checkout' as const };
    const initial = await prepareDeliveryWorktree(input);
    expect(initial).toMatchObject({ branch: 'feat/work', baseSha, worktreeDir: workdir });
    writeFileSync(join(workdir, 'change.txt'), 'new commit\n');
    realGit(workdir, 'add', 'change.txt');
    realGit(workdir, 'commit', '-q', '-m', 'delivery');
    await expect(prepareDeliveryWorktree(input)).rejects.toThrow('approved delivery checkout is not at the approved base commit');
    const identity = { target: { kind: 'task' as const, chainId: input.chainId, taskId: input.taskId },
      roundId: 'round', attemptId: 'attempt', sessionId: 'kbn-anchor-d' };
    const existingAnchor = { ...initial, identity, chainId: input.chainId, taskId: input.taskId };
    await expect(prepareDeliveryWorktree({ ...input, existingAnchor })).resolves.toEqual(initial);
    const sourceCommit = realGit(workdir, 'rev-parse', 'HEAD');
    expect(sourceCommit).not.toBe(baseSha);
    const reworkInput = { ...input, taskId: 'rework-d', baseSha: sourceCommit, sourceTaskId: input.taskId };
    const rework = await prepareDeliveryWorktree(reworkInput);
    expect(rework).toMatchObject({ worktreeDir: workdir, branch: 'feat/work', baseSha: sourceCommit, sourceTaskId: input.taskId });
    writeFileSync(join(workdir, 'change.txt'), 'rework commit\n');
    realGit(workdir, 'add', 'change.txt');
    realGit(workdir, 'commit', '-q', '-m', 'rework');
    const reworkIdentity = { ...identity, target: { ...identity.target, taskId: reworkInput.taskId }, sessionId: 'kbn-rework-d' };
    const reworkAnchor = { ...rework, identity: reworkIdentity, chainId: input.chainId, taskId: reworkInput.taskId };
    await expect(prepareDeliveryWorktree(reworkInput)).rejects.toThrow('approved delivery checkout is not at the approved base commit');
    await expect(prepareDeliveryWorktree({ ...reworkInput, existingAnchor: reworkAnchor })).resolves.toEqual(rework);
  }, 15000);

  it('resumes an anchored D worktree with uncommitted tracked edits after an interrupted attempt', async () => {
    const { workspace, repo, baseSha } = realRepo();
    const workdir = join(workspace, 'feature');
    realGit(repo, 'worktree', 'add', '-q', '-b', 'feat/work', workdir, baseSha);
    const input = { chainId: 'resume-chain', taskId: 'resume-d', repoDir: repo, chainWorkspaceDir: workspace,
      storageDir: join(workspace, 'storage'), baseSha, sourceTaskId: null, targetBranch: 'feat/work',
      executionDirectory: workdir, executionMode: 'checkout' as const };
    const initial = await prepareDeliveryWorktree(input);
    const identity = { target: { kind: 'task' as const, chainId: input.chainId, taskId: input.taskId },
      roundId: 'round', attemptId: 'attempt', sessionId: 'kbn-resume-d' };
    const existingAnchor = { ...initial, identity, chainId: input.chainId, taskId: input.taskId };
    // The interrupted D attempt left a tracked edit in its own worktree.
    writeFileSync(join(workdir, 'change.txt'), 'in progress\n');
    await expect(prepareDeliveryWorktree(input)).rejects.toThrow(/dirty/);
    await expect(prepareDeliveryWorktree({ ...input, existingAnchor })).resolves.toEqual(initial);
  }, 15000);
});

describe('AgentRunner approved execution directory wiring', () => {
  it('stops on conflicting executionDir, then binds and advances after correcting the policy', async () => {
    const { workspace, repo, baseSha } = realRepo();
    mkdirSync(join(repo, '.worktree'));
    const modeDir = join(repo, '.worktree', 'task');
    const sibling = join(workspace, 'sibling');
    realGit(repo, 'worktree', 'add', '-q', '-b', 'feat/work', modeDir, baseSha);
    realGit(repo, 'worktree', 'add', '-q', '-b', 'feat/other', sibling, baseSha);
    const chainId = 'runner-chain';
    const taskId = 'runner-d';
    const target = { kind: 'task' as const, chainId, taskId };
    const identity = { target, roundId: 'round', attemptId: 'attempt', sessionId: 'kbn-' + taskId };
    const task = { id: taskId, chainId, status: 'ready', assignee: 'd', mode: 'execute',
      body: 'TARGET_REPO=' + repo, reworkOfTaskId: null, resumeSessionId: null, sessionId: identity.sessionId };
    const policyRepo = { repoDir: repo, baselineSha: baseSha, baseBranch: 'master', targetBranch: 'feat/work',
      mergeTarget: null, executionMode: 'in-repo-worktree', worktreeName: 'task', executionDir: sibling };
    const interruptions: Array<{ detail: string }> = [];
    const anchors = new Map<string, unknown>();
    const state = {
      tasks: new Map([[taskId, task]]),
      chains: new Map([[chainId, { id: chainId, workspaceDir: workspace, specCardId: 'spec', executionContractVersion: 2 }]]),
      specCards: new Map([['spec', { chainId, status: 'approved', attachments: [{ kind: 'file-prefetch', ref: repo }] }]]),
      contracts: { active: new Map([[chainId, { policyRef: { id: 'policy', revision: 1 } }]]),
        policies: new Map([['policy:1', { body: { repo: policyRepo } }]]) },
      runtime: { adoptedChains: new Map([[chainId, { deliveryAnchorVersion: 1 }]]),
        currentByTarget: new Map([[runtimeTargetKey(target), { roundId: identity.roundId, attemptId: identity.attemptId }]]),
        attempts: new Map([[runtimeAttemptKey(identity), { status: 'reserved' }]]), deliveryAnchors: anchors },
      events: [], handoffs: new Map(),
    };
    const kanban = {
      snapshot: async () => state, snapshotSync: () => state, subscribe: () => () => {},
      bindRuntimeDeliveryAnchor: async (_identity: unknown, fields: unknown) => { anchors.set(taskId, fields); },
      interruptRuntime: async (_identity: unknown, interruption: { detail: string }) => { interruptions.push(interruption); },
    };
    const runner = new AgentRunner({ get: () => undefined } as never, kanban as never,
      { getEffective: () => ({}) } as never, {} as never, undefined, { storageDir: join(workspace, 'storage') });
    await runner.runTask(taskId, identity);
    expect(anchors.has(taskId)).toBe(false);
    expect(interruptions.at(-1)?.detail).toContain('execution-dir-conflict');
    policyRepo.executionDir = modeDir;
    await runner.runTask(taskId, identity);
    expect(anchors.get(taskId)).toMatchObject({ worktreeDir: modeDir, branch: 'feat/work', baseSha });
    expect(interruptions.at(-1)?.detail).not.toContain('execution-dir-conflict');
  }, 15000);

  it('persists the approved binding repoDir verbatim in the delivery anchor for a symlinked approval path', async () => {
    const { workspace, repo, baseSha } = realRepo();
    const approvedRepo = join(workspace, 'approved-repo-link');
    symlinkSync(repo, approvedRepo);
    mkdirSync(join(repo, '.worktree'));
    const modeDir = join(repo, '.worktree', 'task');
    realGit(repo, 'worktree', 'add', '-q', '-b', 'feat/work', modeDir, baseSha);
    const chainId = 'runner-producer-chain';
    const taskId = 'runner-producer-d';
    const target = { kind: 'task' as const, chainId, taskId };
    const identity = { target, roundId: 'round', attemptId: 'attempt', sessionId: 'kbn-' + taskId };
    const task = { id: taskId, chainId, status: 'ready', assignee: 'd', mode: 'execute',
      body: 'TARGET_REPO=' + approvedRepo, reworkOfTaskId: null, resumeSessionId: null, sessionId: identity.sessionId };
    const policyRepo = { repoDir: approvedRepo, baselineSha: baseSha, baseBranch: 'master', targetBranch: 'feat/work',
      mergeTarget: null, executionMode: 'in-repo-worktree', worktreeName: 'task', executionDir: modeDir };
    const interruptions: Array<{ detail: string }> = [];
    const anchors = new Map<string, unknown>();
    const state = {
      tasks: new Map([[taskId, task]]),
      chains: new Map([[chainId, { id: chainId, workspaceDir: workspace, specCardId: 'spec', executionContractVersion: 2 }]]),
      specCards: new Map([['spec', { chainId, status: 'approved', attachments: [{ kind: 'file-prefetch', ref: approvedRepo }] }]]),
      contracts: { active: new Map([[chainId, { policyRef: { id: 'policy', revision: 1 } }]]),
        policies: new Map([['policy:1', { body: { repo: policyRepo } }]]) },
      runtime: { adoptedChains: new Map([[chainId, { deliveryAnchorVersion: 1 }]]),
        currentByTarget: new Map([[runtimeTargetKey(target), { roundId: identity.roundId, attemptId: identity.attemptId }]]),
        attempts: new Map([[runtimeAttemptKey(identity), { status: 'reserved' }]]), deliveryAnchors: anchors },
      events: [], handoffs: new Map(),
    };
    const kanban = {
      snapshot: async () => state, snapshotSync: () => state, subscribe: () => () => {},
      bindRuntimeDeliveryAnchor: async (_identity: unknown, fields: unknown) => { anchors.set(taskId, fields); },
      interruptRuntime: async (_identity: unknown, interruption: { detail: string }) => { interruptions.push(interruption); },
    };
    const runner = new AgentRunner({ get: () => undefined } as never, kanban as never,
      { getEffective: () => ({}) } as never, {} as never, undefined, { storageDir: join(workspace, 'storage') });
    await runner.runTask(taskId, identity);
    expect(interruptions.some(value => value.detail.includes('delivery-anchor'))).toBe(false);
    expect(anchors.get(taskId)).toMatchObject({ repoDir: approvedRepo, worktreeDir: modeDir, branch: 'feat/work', baseSha });
    expect(approvedRepo).not.toBe(repo);
  }, 15000);

  it('binds one anchor per approved repository and recovers rework once each source is delivered', async () => {
    const { workspace, repo, baseSha } = realRepo();
    const repoB = join(workspace, 'repo-b');
    mkdirSync(repoB);
    realGit(repoB, 'init', '-q', '-b', 'master');
    realGit(repoB, 'config', 'user.name', 'fixture');
    realGit(repoB, 'config', 'user.email', 'fixture@example.invalid');
    writeFileSync(join(repoB, 'change.txt'), 'baseline b\n');
    realGit(repoB, 'add', 'change.txt');
    realGit(repoB, 'commit', '-q', '-m', 'baseline b');
    const baseShaB = realGit(repoB, 'rev-parse', 'HEAD');
    const chainId = 'multi-anchor-chain';
    const taskId = 'multi-anchor-d';
    const target = { kind: 'task' as const, chainId, taskId };
    const identity = { target, roundId: 'round', attemptId: 'attempt', sessionId: 'kbn-' + taskId };
    const task = { id: taskId, chainId, status: 'ready', assignee: 'd', mode: 'execute',
      body: 'TARGET_REPO=' + repo + '\nTARGET_REPO=' + repoB + '\nTARGET_BRANCH=master\nBASE_BRANCH=master\nMERGE_TARGET=master',
      reworkOfTaskId: null, resumeSessionId: null, sessionId: identity.sessionId };
    const primaryBinding = { repoDir: repo, baselineSha: baseSha, baseBranch: 'master', targetBranch: 'master', mergeTarget: null, executionMode: 'checkout' };
    const additionalBinding = { repoDir: repoB, baselineSha: baseShaB, baseBranch: 'master', targetBranch: 'master', mergeTarget: null, executionMode: 'checkout' };
    const anchors = new Map<string, unknown[]>();
    const interruptions: Array<{ detail: string }> = [];
    const state = {
      tasks: new Map([[taskId, task]]),
      chains: new Map([[chainId, { id: chainId, workspaceDir: workspace, specCardId: 'spec', executionContractVersion: 2 }]]),
      specCards: new Map([['spec', { chainId, status: 'approved', attachments: [{ kind: 'file-prefetch', ref: repo }, { kind: 'file-prefetch', ref: repoB }] }]]),
      contracts: { active: new Map([[chainId, { policyRef: { id: 'policy', revision: 1 } }]]),
        policies: new Map([['policy:1', { body: { ...policy(primaryBinding), additionalRepos: [additionalBinding] } }]]) },
      runtime: { adoptedChains: new Map([[chainId, { deliveryAnchorVersion: 1 }]]),
        currentByTarget: new Map([[runtimeTargetKey(target), { roundId: identity.roundId, attemptId: identity.attemptId }]]),
        attempts: new Map([[runtimeAttemptKey(identity), { status: 'reserved' }]]), deliveryAnchors: anchors },
      events: [], handoffs: new Map(),
    };
    const kanban = {
      snapshot: async () => state, snapshotSync: () => state, subscribe: () => () => {},
      bindRuntimeDeliveryAnchor: async (identityArg: unknown, fields: { repoDir: string }) => {
        const boundTaskId = (identityArg as { target: { taskId: string } }).target.taskId;
        const list = anchors.get(boundTaskId) ?? [];
        list.push({ ...fields, identity: identityArg, taskId: boundTaskId, chainId });
        anchors.set(boundTaskId, list);
      },
      interruptRuntime: async (_identity: unknown, interruption: { detail: string }) => { interruptions.push(interruption); },
    };
    const makeRunner = () => new AgentRunner({ get: () => undefined } as never, kanban as never,
      { getEffective: () => ({}) } as never, {} as never, undefined, { storageDir: join(workspace, 'storage') });
    await makeRunner().runTask(taskId, identity);
    expect((anchors.get(taskId) as Array<{ repoDir: string }> | undefined)?.map(entry => entry.repoDir)).toEqual([repo, repoB]);
    expect(interruptions.some(value => value.detail.includes('delivery-anchor-unavailable'))).toBe(false);

    const reworkId = 'multi-anchor-rework';
    const reworkTarget = { kind: 'task' as const, chainId, taskId: reworkId };
    const reworkIdentity = { target: reworkTarget, roundId: 'round2', attemptId: 'attempt2', sessionId: 'kbn-' + reworkId };
    const reworkTask = { ...task, id: reworkId, reworkOfTaskId: taskId, sessionId: reworkIdentity.sessionId };
    state.tasks.set(reworkId, reworkTask as never);
    (state.tasks.get(taskId) as { status: string }).status = 'done';
    state.runtime.currentByTarget.set(runtimeTargetKey(reworkTarget), { roundId: reworkIdentity.roundId, attemptId: reworkIdentity.attemptId });
    state.runtime.attempts.set(runtimeAttemptKey(reworkIdentity), { status: 'reserved' });
    state.handoffs.set(taskId, { metadata: { commit_hash: baseSha, branch: 'master', worktree_dir: repo } });
    interruptions.length = 0;
    await makeRunner().runTask(reworkId, reworkIdentity);
    expect(interruptions.at(-1)?.detail).toContain('rework-source');
    expect(anchors.has(reworkId)).toBe(false);

    state.contracts.policies.set('policy:1', { body: policy(primaryBinding) });
    (state.specCards.get('spec') as { attachments: unknown[] }).attachments = [{ kind: 'file-prefetch', ref: repo }];
    (state.tasks.get(reworkId) as { body: string }).body = 'TARGET_REPO=' + repo + '\nTARGET_BRANCH=master\nBASE_BRANCH=master\nMERGE_TARGET=master';
    interruptions.length = 0;
    await makeRunner().runTask(reworkId, reworkIdentity);
    expect(interruptions.some(value => value.detail.includes('delivery-anchor-unavailable'))).toBe(false);
    expect((anchors.get(reworkId) as Array<{ repoDir: string }> | undefined)?.map(entry => entry.repoDir), interruptions.map(value => value.detail).join('\n')).toEqual([repo]);

    anchors.delete(reworkId);
    state.contracts.policies.set('policy:1', { body: { ...policy(primaryBinding), additionalRepos: [additionalBinding] } });
    state.specCards.get('spec')!.attachments.push({ kind: 'file-prefetch', ref: repoB });
    state.tasks.get(reworkId)!.body = task.body;
    const commits = [repo, repoB].map(dir => {
      realGit(dir, 'commit', '--allow-empty', '-q', '-m', 'delivered');
      return realGit(dir, 'rev-parse', 'HEAD');
    });
    const metadata = { commit_hash: commits[0], branch: 'master', worktree_dir: repo,
      additional_deliveries: [{ repo, commit_hash: commits[1], branch: 'master', worktree_dir: repoB }] };
    state.handoffs.set(taskId, { metadata });
    interruptions.length = 0;
    await makeRunner().runTask(reworkId, reworkIdentity);
    expect(interruptions.at(-1)?.detail).toContain('rework-source');
    expect(anchors.has(reworkId)).toBe(false);
    metadata.additional_deliveries[0]!.repo = repoB;
    task.chainId = 'foreign-chain';
    await makeRunner().runTask(reworkId, reworkIdentity);
    expect(interruptions.at(-1)?.detail).toContain('same chain');
    expect(anchors.has(reworkId)).toBe(false);
    task.chainId = chainId;
    anchors.get(taskId)!.reverse();
    await makeRunner().runTask(reworkId, reworkIdentity);
    expect(interruptions.at(-1)?.detail).toContain('rework-source');
    expect(anchors.has(reworkId)).toBe(false);
    anchors.get(taskId)!.reverse();
    interruptions.length = 0;
    await makeRunner().runTask(reworkId, reworkIdentity);
    expect(interruptions.some(value => value.detail.includes('delivery-anchor-unavailable'))).toBe(false);
    expect(anchors.get(reworkId)).toMatchObject([repo, repoB].map((dir, i) => ({ repoDir: dir, worktreeDir: dir,
      baseSha: commits[i], sourceTaskId: taskId, branch: 'master' })));
  }, 30000);

  it('schedules a legacy rework on the source branch and publishes the resulting commit', async () => {
    const { workspace, repo, baseSha } = realRepo();
    const origin = join(workspace, 'origin.git');
    realGit(repo, 'init', '-q', '--bare', origin);
    realGit(repo, 'remote', 'add', 'origin', origin);
    realGit(repo, 'push', '-q', 'origin', 'master');
    mkdirSync(join(repo, '.worktree'));
    const workdir = join(repo, '.worktree', 'task');
    realGit(repo, 'worktree', 'add', '-q', '-b', 'feat/legacy', workdir, baseSha);
    writeFileSync(join(workdir, 'change.txt'), 'source delivery\n');
    realGit(workdir, 'add', 'change.txt');
    realGit(workdir, 'commit', '-q', '-m', 'source');
    const sourceCommit = realGit(workdir, 'rev-parse', 'HEAD');
    const chainId = 'legacy-chain';
    const taskId = 'legacy-rework';
    const target = { kind: 'task' as const, chainId, taskId };
    const identity = { target, roundId: 'round', attemptId: 'attempt', sessionId: 'kbn-' + taskId };
    const task = { id: taskId, chainId, status: 'ready', assignee: 'd', mode: 'execute',
      body: 'TARGET_REPO=' + repo, reworkOfTaskId: 'legacy-source', resumeSessionId: null, sessionId: identity.sessionId };
    const source = { id: 'legacy-source', chainId, status: 'done', assignee: 'd', mode: 'execute' };
    const repoPolicy = { repoDir: repo, baselineSha: baseSha, targetBranch: 'master',
      executionMode: 'in-repo-worktree', worktreeName: 'task' };
    const anchors = new Map<string, unknown>([[source.id, { worktreeDir: workdir, baseSha }]]);
    const state = {
      tasks: new Map([[taskId, task], [source.id, source]]),
      chains: new Map([[chainId, { id: chainId, workspaceDir: workspace, specCardId: 'spec', executionContractVersion: 2 }]]),
      specCards: new Map([['spec', { chainId, status: 'approved', attachments: [{ kind: 'file-prefetch', ref: repo }] }]]),
      contracts: { active: new Map([[chainId, { policyRef: { id: 'policy', revision: 1 } }]]),
        policies: new Map([['policy:1', { body: { repo: repoPolicy } }]]) },
      runtime: { adoptedChains: new Map([[chainId, { deliveryAnchorVersion: 1 }]]),
        currentByTarget: new Map([[runtimeTargetKey(target), { roundId: identity.roundId, attemptId: identity.attemptId }]]),
        attempts: new Map([[runtimeAttemptKey(identity), { status: 'reserved' }]]), deliveryAnchors: anchors },
      events: [], handoffs: new Map([[source.id, { metadata: { commit_hash: sourceCommit, branch: 'feat/legacy', worktree_dir: workdir } }]]),
    };
    const interruptions: Array<{ detail: string }> = [];
    const kanban = { snapshot: async () => state, snapshotSync: () => state, subscribe: () => () => {},
      bindRuntimeDeliveryAnchor: async (_identity: unknown, fields: unknown) => { anchors.set(taskId, fields); },
      interruptRuntime: async (_identity: unknown, interruption: { detail: string }) => { interruptions.push(interruption); } };
    const runner = new AgentRunner({ get: () => undefined } as never, kanban as never,
      { getEffective: () => ({}) } as never, {} as never, undefined, { storageDir: join(workspace, 'storage') });
    await runner.runTask(taskId, identity);
    expect(anchors.get(taskId)).toMatchObject({ worktreeDir: workdir, branch: 'feat/legacy', baseSha: sourceCommit, sourceTaskId: source.id });
    expect(interruptions.some(value => value.detail.includes('delivery-anchor-unavailable'))).toBe(false);
    writeFileSync(join(workdir, 'change.txt'), 'rework delivery\n');
    realGit(workdir, 'add', 'change.txt');
    realGit(workdir, 'commit', '-q', '-m', 'rework');
    const commit = realGit(workdir, 'rev-parse', 'HEAD');
    const result = await readAuthoritativeGitDelivery({ state: state as unknown as BoardState, chainId, finalD: task as unknown as Task,
      requiredPush: false, metadata: { commit_hash: commit, branch: 'feat/legacy', worktree_dir: workdir,
        changed_files: ['change.txt'], push: { status: 'not-required', evidenceRefs: [] } } });
    expect(result).toMatchObject({ featureBranch: 'feat/legacy', targetBranch: 'master', changeSetExact: true, featureBranchVerified: true });
  });
});
