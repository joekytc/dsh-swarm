import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RepoBinding } from '../../src/domain/execution-contract.js';
import { bootstrapDeliveryWorktrees, planWorktreeMoves } from '../../src/services/worktree-bootstrap.js';

const roots: string[] = [];

it('rejects a moved origin baseline then retries without changing the checkout', async () => {
  const { workspace, repo, sha, binding, worktree } = fixture();
  const remote = { ...binding, baseBranch: 'origin/master' };
  git(repo, 'commit', '--allow-empty', '-m', 'local changes');
  git(repo, 'update-ref', 'refs/remotes/origin/master', 'HEAD');
  await expect(bootstrapDeliveryWorktrees([remote], workspace)).rejects.toThrow(/baseline/);
  expect(git(repo, 'branch', '--list', 'feat/work')).toBe('');
  git(repo, 'update-ref', 'refs/remotes/origin/master', sha);
  await bootstrapDeliveryWorktrees([remote], workspace);
  expect(git(worktree, 'rev-parse', 'HEAD')).toBe(sha);
  expect(git(repo, 'branch', '--show-current')).toBe('base');
  expect(git(repo, 'rev-parse', 'HEAD')).not.toBe(sha);
});

it('creates a worktree from a bare base branch while the main checkout stays on another branch', async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'swarm-bootstrap-other-branch-')));
  roots.push(workspace);
  const repo = join(workspace, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-b', 'master');
  git(repo, 'config', 'user.name', 'Fixture');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(repo, 'file.txt'), 'base\n');
  git(repo, 'add', 'file.txt');
  git(repo, 'commit', '-m', 'fixture');
  const sha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'switch', '-c', 'feat/current');
  writeFileSync(join(repo, 'file.txt'), 'feature\n');
  git(repo, 'add', 'file.txt');
  git(repo, 'commit', '-m', 'feature work');
  const binding: RepoBinding = {
    repoDir: repo, commonGitDir: null, baselineSha: sha, baseBranch: 'master',
    targetBranch: 'feat/work', mergeTarget: null, executionDir: join(repo, '.worktree', 'feat-work'),
  };
  await bootstrapDeliveryWorktrees([binding], workspace);
  expect(git(repo, 'branch', '--show-current')).toBe('feat/current');
  expect(git(binding.executionDir!, 'branch', '--show-current')).toBe('feat/work');
  expect(git(binding.executionDir!, 'rev-parse', 'HEAD')).toBe(sha);

  git(repo, 'switch', 'master');
  git(repo, 'commit', '--allow-empty', '-m', 'master moved');
  await expect(bootstrapDeliveryWorktrees([{ ...binding, targetBranch: 'feat/second', executionDir: join(repo, '.worktree', 'feat-second') }], workspace))
    .rejects.toThrow(/baseline/i);
});
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function fixture() {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'swarm-bootstrap-test-')));
  roots.push(workspace);
  const repo = join(workspace, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-b', 'base');
  git(repo, 'config', 'user.name', 'Fixture');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(repo, 'file.txt'), 'base\n');
  git(repo, 'add', 'file.txt');
  git(repo, 'commit', '-m', 'fixture');
  const sha = git(repo, 'rev-parse', 'HEAD');
  const binding: RepoBinding = { repoDir: repo, commonGitDir: null, baselineSha: sha, baseBranch: 'base', targetBranch: 'feat/work', mergeTarget: null, executionMode: 'in-repo-worktree', worktreeName: 'feat-work', executionDir: join(repo, '.worktree', 'feat-work') };
  return { workspace, repo, sha, binding, worktree: binding.executionDir! };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('approved delivery worktree bootstrap', () => {
  it('creates the approved branch at the approved commit and reuses it on retry', async () => {
    const { workspace, repo, sha, binding, worktree } = fixture();
    await bootstrapDeliveryWorktrees([binding], workspace);
    expect(git(worktree, 'branch', '--show-current')).toBe('feat/work');
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(sha);
    expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(`worktree ${worktree}`);
    await bootstrapDeliveryWorktrees([binding], workspace);
    expect(git(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2);
  });

  it('retains completed repositories and succeeds on retry after branch conflict is resolved', async () => {
    const first = fixture(); const second = fixture();
    // Both repositories belong to one explicitly approved workspace.
    const workspace = realpathSync(tmpdir());
    git(second.repo, 'switch', '-c', 'feat/work');
    writeFileSync(join(second.repo, 'file.txt'), 'ahead\n');
    git(second.repo, 'add', 'file.txt'); git(second.repo, 'commit', '-m', 'ahead');
    git(second.repo, 'switch', 'base');
    await expect(bootstrapDeliveryWorktrees([first.binding, second.binding], workspace)).rejects.toThrow(/feat\/work|baseline|commit/i);
    expect(git(first.worktree, 'rev-parse', 'HEAD')).toBe(first.sha);
    git(second.repo, 'branch', '-D', 'feat/work');
    await bootstrapDeliveryWorktrees([first.binding, second.binding], workspace);
    expect(git(second.worktree, 'rev-parse', 'HEAD')).toBe(second.sha);
  });

  it('rejects an occupied directory without touching it and recovers after it is moved', async () => {
    const { workspace, binding, worktree, sha } = fixture();
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(worktree, 'keep'), 'untouched');
    await expect(bootstrapDeliveryWorktrees([binding], workspace)).rejects.toThrow();
    expect(git(binding.repoDir, 'branch', '--list', 'feat/work')).toBe('');
    rmSync(worktree, { recursive: true });
    await bootstrapDeliveryWorktrees([binding], workspace);
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(sha);
  });

  it('rejects an existing worktree on a different commit', async () => {
    const { workspace, binding, worktree } = fixture();
    await bootstrapDeliveryWorktrees([binding], workspace);
    writeFileSync(join(worktree, 'file.txt'), 'advanced\n');
    git(worktree, 'add', 'file.txt'); git(worktree, 'commit', '-m', 'advance');
    await expect(bootstrapDeliveryWorktrees([binding], workspace)).rejects.toThrow(/baseline|commit|HEAD/i);
  });

  it('rejects symlink escapes before creating any branch', async () => {
    const first = fixture(); const second = fixture();
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'swarm-bootstrap-outside-'))); roots.push(outside);
    symlinkSync(outside, join(first.repo, '.worktree'));
    await expect(bootstrapDeliveryWorktrees([second.binding, first.binding], first.workspace)).rejects.toThrow();
    expect(git(second.repo, 'branch', '--list', 'feat/work')).toBe('');
    expect(git(first.repo, 'branch', '--list', 'feat/work')).toBe('');
  });

  it('verifies explicit checkout without creating a branch', async () => {
    const { workspace, repo, sha } = fixture();
    const checkout: RepoBinding = { repoDir: repo, commonGitDir: null, baselineSha: sha, targetBranch: 'base', executionMode: 'checkout' };
    await bootstrapDeliveryWorktrees([checkout], workspace);
    expect(git(repo, 'branch', '--show-current')).toBe('base');
    await expect(bootstrapDeliveryWorktrees([{ ...checkout, targetBranch: 'other' }], workspace)).rejects.toThrow(/branch/i);
  });

  it('leaves an approved checkout with no baseline untouched', async () => {
    const { workspace, repo } = fixture();
    await bootstrapDeliveryWorktrees([{ repoDir: repo, commonGitDir: null, baselineSha: null, targetBranch: 'base', executionMode: 'checkout' }], workspace);
    expect(git(repo, 'branch', '--show-current')).toBe('base');
    expect(git(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
  });

  it('creates an explicitly approved external worktree without an execution mode', async () => {
    const { checkRegisteredWorktree } = await import('../../src/services/worktree-binding.js');
    const { workspace, repo, sha } = fixture();
    const worktree = join(workspace, 'external-tree');
    const binding: RepoBinding = { repoDir: repo, commonGitDir: null, baselineSha: sha, targetBranch: 'feat/work', executionDir: worktree };
    await bootstrapDeliveryWorktrees([binding], workspace);
    expect(git(worktree, 'branch', '--show-current')).toBe('feat/work');
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(sha);
    await bootstrapDeliveryWorktrees([binding], workspace);
    expect(await checkRegisteredWorktree({ targetRepoDir: repo, worktreeDir: worktree, workspaceDir: workspace,
      executionDir: worktree, targetBranch: binding.targetBranch })).toMatchObject({ kind: 'registered', branch: 'feat/work' });
  });

  it('rejects a reused external worktree when its branch changed without an explicit base', async () => {
    const { workspace, repo, sha } = fixture();
    const worktree = join(workspace, 'external-tree');
    const binding: RepoBinding = { repoDir: repo, commonGitDir: null, baselineSha: sha, targetBranch: 'feat/work', executionDir: worktree };
    await bootstrapDeliveryWorktrees([binding], workspace);
    git(worktree, 'switch', '-c', 'different');
    await expect(bootstrapDeliveryWorktrees([binding], workspace)).rejects.toThrow(/branch/i);
    git(worktree, 'switch', 'feat/work');
    await bootstrapDeliveryWorktrees([binding], workspace);
  });

  it('rejects a symlink redirect inside the workspace before creating a branch', async () => {
    const { workspace, repo, sha } = fixture();
    const other = join(workspace, 'other'); mkdirSync(other);
    symlinkSync(other, join(workspace, 'redirect'));
    const binding: RepoBinding = { repoDir: repo, commonGitDir: null, baselineSha: sha, targetBranch: 'feat/work', executionDir: join(workspace, 'redirect', 'tree') };
    await expect(bootstrapDeliveryWorktrees([binding], workspace)).rejects.toThrow(/path|symlink/i);
    expect(git(repo, 'branch', '--list', 'feat/work')).toBe('');
  });

  it('binds an existing unoccupied branch at the approved baseline', async () => {
    const { workspace, repo, sha, binding, worktree } = fixture();
    git(repo, 'branch', 'feat/work');
    expect(await planWorktreeMoves([binding], workspace)).toEqual({});
    await bootstrapDeliveryWorktrees([binding], workspace);
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(sha);
    expect(git(worktree, 'branch', '--show-current')).toBe('feat/work');
  });

  it.each(['workspace', 'repo'])('plans and moves a clean registered %s worktree only after matching approval', async location => {
    const { workspace, repo, sha, binding, worktree } = fixture();
    const source = join(location === 'workspace' ? workspace : repo, '.worktree', 'old');
    git(repo, 'worktree', 'add', '-b', 'feat/work', source, sha);
    const moves = await planWorktreeMoves([binding], workspace);
    expect(moves).toEqual({ [repo]: source });
    await expect(bootstrapDeliveryWorktrees([binding], workspace)).rejects.toThrow(/approv/i);
    await expect(bootstrapDeliveryWorktrees([binding], workspace, undefined, { [repo]: join(workspace, 'wrong') })).rejects.toThrow(/approv/i);
    expect(git(source, 'rev-parse', 'HEAD')).toBe(sha);
    await bootstrapDeliveryWorktrees([binding], workspace, undefined, moves);
    expect(git(worktree, 'branch', '--show-current')).toBe('feat/work');
    expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(`worktree ${source}`);
    await bootstrapDeliveryWorktrees([binding], workspace, undefined, moves);
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(sha);
  });

  it.each(['untracked', 'tracked', 'locked', 'wrong-baseline', 'outside'])('rejects a %s migration candidate without moving it', async condition => {
    const { workspace, repo, sha, binding } = fixture();
    const source = condition === 'outside' ? join(workspace, 'other-tree') : join(workspace, '.worktree', 'old');
    git(repo, 'worktree', 'add', '-b', 'feat/work', source, sha);
    if (condition === 'untracked') writeFileSync(join(source, 'untracked'), 'keep');
    if (condition === 'tracked') writeFileSync(join(source, 'file.txt'), 'changed');
    if (condition === 'locked') git(repo, 'worktree', 'lock', source);
    if (condition === 'wrong-baseline') {
      writeFileSync(join(source, 'file.txt'), 'advanced');
      git(source, 'add', 'file.txt'); git(source, 'commit', '-m', 'advanced');
    }
    await expect(planWorktreeMoves([binding], workspace)).rejects.toThrow();
    expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(`worktree ${source}`);
  });

  it('does not expand the approved migration roots through a symlink', async () => {
    const { workspace, repo, sha, binding } = fixture();
    const other = join(workspace, 'unrelated'); mkdirSync(other);
    const source = join(other, 'old');
    git(repo, 'worktree', 'add', '-b', 'feat/work', source, sha);
    symlinkSync(other, join(workspace, '.worktree'));
    await expect(planWorktreeMoves([binding], workspace)).rejects.toThrow(/root|symlink/i);
    await expect(bootstrapDeliveryWorktrees([binding], workspace, undefined, { [repo]: source })).rejects.toThrow(/root|symlink/i);
    expect(git(source, 'rev-parse', 'HEAD')).toBe(sha);
  });

  it('rejects a destination nested under the source worktree', async () => {
    const { workspace, repo, sha, binding } = fixture();
    const source = join(workspace, '.worktree', 'old');
    git(repo, 'worktree', 'add', '-b', 'feat/work', source, sha);
    const nested: RepoBinding = { ...binding, executionMode: undefined, executionDir: join(source, 'nested') };
    await expect(planWorktreeMoves([nested], workspace)).rejects.toThrow(/overlap/i);
    expect(git(source, 'rev-parse', 'HEAD')).toBe(sha);
  });

  it('rejects using the main checkout as a migration source', async () => {
    const { workspace, repo, binding } = fixture();
    git(repo, 'switch', '-c', 'feat/work');
    await expect(planWorktreeMoves([{ ...binding, baseBranch: undefined }], workspace)).rejects.toThrow();
    expect(git(repo, 'branch', '--show-current')).toBe('feat/work');
  });

  it('rejects worktree targets inside Git metadata or overlapping another target', async () => {
    const first = fixture(); const second = fixture();
    const workspace = realpathSync(tmpdir());
    const metadataTarget: RepoBinding = { ...first.binding, executionMode: undefined, executionDir: join(first.repo, '.git', 'danger') };
    await expect(bootstrapDeliveryWorktrees([metadataTarget], workspace)).rejects.toThrow();
    const target = join(first.workspace, 'trees');
    const a: RepoBinding = { ...first.binding, executionMode: undefined, executionDir: target };
    const b: RepoBinding = { ...second.binding, executionMode: undefined, executionDir: join(target, 'nested') };
    await expect(bootstrapDeliveryWorktrees([a, b], workspace)).rejects.toThrow();
    expect(git(first.repo, 'branch', '--list', 'feat/work')).toBe('');
  });

  it('keeps a new execution path out of another approved repository even when its checkout needs no bootstrap', async () => {
    const a = fixture(); const b = fixture();
    const workspace = realpathSync(tmpdir());
    const foreign = { ...a.binding, executionMode: undefined, executionDir: join(b.repo, 'foreign') };
    const checkout: RepoBinding = { repoDir: b.repo, commonGitDir: null, baselineSha: null, targetBranch: 'base', executionMode: 'checkout' };
    await expect(bootstrapDeliveryWorktrees([foreign, checkout], workspace)).rejects.toThrow(/overlap|another approved/i);
    expect(git(a.repo, 'branch', '--list', 'feat/work')).toBe('');
    await bootstrapDeliveryWorktrees([a.binding, checkout], workspace);
    expect(git(a.worktree, 'rev-parse', 'HEAD')).toBe(a.sha);
  });

  it('does not move a linked worktree serving as the approved repository root', async () => {
    const { workspace, repo, binding, sha } = fixture();
    const source = join(workspace, '.worktree', 'source');
    git(repo, 'worktree', 'add', '-b', 'feat/work', source, sha);
    const linked = { ...binding, repoDir: source, baseBranch: 'feat/work', executionMode: undefined, executionDir: join(workspace, 'other') };
    await expect(planWorktreeMoves([linked], workspace)).rejects.toThrow(/repository|checkout/i);
    await expect(bootstrapDeliveryWorktrees([linked], workspace, undefined, { [source]: source })).rejects.toThrow(/repository|checkout/i);
    expect(git(source, 'rev-parse', 'HEAD')).toBe(sha);
  });

  it('rejects another repository destination inside a migration source before either operation', async () => {
    const a = fixture(); const b = fixture();
    const workspace = realpathSync(tmpdir());
    const source = join(a.repo, '.worktree', 'old');
    git(a.repo, 'worktree', 'add', '-b', 'feat/work', source, a.sha);
    const nested = { ...b.binding, executionMode: undefined, executionDir: join(source, 'nested') };
    await expect(planWorktreeMoves([a.binding, nested], workspace)).rejects.toThrow(/overlap|another approved/i);
    await expect(bootstrapDeliveryWorktrees([a.binding, nested], workspace, undefined, { [a.repo]: source })).rejects.toThrow(/overlap|another approved/i);
    expect(git(source, 'rev-parse', 'HEAD')).toBe(a.sha);
    expect(git(b.repo, 'branch', '--list', 'feat/work')).toBe('');
  });

  it('rejects ambiguous migration sources when multiple linked trees occupy a branch', async () => {
    const { workspace, repo, sha, binding } = fixture();
    const source = join(workspace, '.worktree', 'one');
    git(repo, 'worktree', 'add', '-b', 'feat/work', source, sha);
    git(repo, 'worktree', 'add', '--force', join(workspace, '.worktree', 'two'), 'feat/work');
    await expect(planWorktreeMoves([binding], workspace)).rejects.toThrow(/multiple|ambiguous/i);
    expect(git(source, 'rev-parse', 'HEAD')).toBe(sha);
  });

  it('does not create anything after cancellation', async () => {
    const { workspace, repo, binding } = fixture();
    const controller = new AbortController(); controller.abort();
    await expect(bootstrapDeliveryWorktrees([binding], workspace, controller.signal)).rejects.toThrow(/cancel/i);
    expect(git(repo, 'branch', '--list', 'feat/work')).toBe('');
  });
});
