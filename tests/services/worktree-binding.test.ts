import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkWorktreeBinding } from '../../src/services/worktree-binding.js';

describe('checkWorktreeBinding', () => {
  let root: string;
  let repo: string;
  let worktree: string;
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' });
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'worktree-binding-'));
    repo = join(root, 'repo');
    worktree = join(root, 'worktree');
    mkdirSync(repo);
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', 'tester');
    git(repo, 'config', 'user.email', 'tester@test');
    writeFileSync(join(repo, 'README.md'), '# test\n');
    git(repo, 'add', 'README.md');
    git(repo, 'commit', '-m', 'init');
    git(repo, 'worktree', 'add', '-b', 'feature', worktree);
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it('binds a linked worktree using the canonical common Git directory', async () => {
    expect(await checkWorktreeBinding({ targetRepoDir: repo, worktreeDir: worktree })).toEqual({
      kind: 'bound', workdir: realpathSync(worktree), commonDir: realpathSync(join(repo, '.git')),
    });
  });

  it('canonicalizes symlinked repository paths', async () => {
    const alias = join(root, 'alias');
    symlinkSync(repo, alias);
    expect(await checkWorktreeBinding({ targetRepoDir: alias, worktreeDir: worktree })).toMatchObject({ kind: 'bound' });
  });

  it('returns the canonical execution path for a symlinked worktree', async () => {
    const alias = join(root, 'worktree-alias');
    symlinkSync(worktree, alias);
    expect(await checkWorktreeBinding({ targetRepoDir: repo, worktreeDir: alias })).toMatchObject({
      kind: 'bound', workdir: realpathSync(worktree),
    });
  });

  it.each(['leading', 'trailing'])('rejects %s whitespace in the execution path', async (side) => {
    const worktreeDir = side === 'leading' ? ` ${worktree}` : `${worktree} `;
    if (side === 'trailing') symlinkSync(worktree, worktreeDir);
    expect(await checkWorktreeBinding({ targetRepoDir: repo, worktreeDir })).toMatchObject({
      kind: 'bounce', reason: expect.stringContaining('whitespace'),
    });
  });

  it('rejects a canonical worktree path ending in whitespace even through a clean alias', async () => {
    const spaced = join(root, 'spaced-worktree ');
    git(repo, 'worktree', 'add', '-b', 'spaced', spaced);
    const alias = join(root, 'clean-alias');
    symlinkSync(spaced, alias);
    expect(await checkWorktreeBinding({ targetRepoDir: repo, worktreeDir: alias })).toMatchObject({
      kind: 'bounce', reason: expect.stringContaining('whitespace'),
    });
  });

  it('rejects a different repository', async () => {
    const other = join(root, 'other');
    mkdirSync(other);
    git(other, 'init');
    expect(await checkWorktreeBinding({ targetRepoDir: repo, worktreeDir: other })).toMatchObject({
      kind: 'bounce', reason: expect.stringContaining('repository mismatch'),
    });
  });

  it('reports unresolved target without falling back to the worktree', async () => {
    expect(await checkWorktreeBinding({ targetRepoDir: '', worktreeDir: worktree })).toMatchObject({
      kind: 'alarm-skip', reason: expect.stringContaining('target repository unavailable'),
    });
  });

  it.each([null, '', 42, '/nonexistent/dsh-swarm-task1-worktree'])('reports unavailable worktree %j', async (worktreeDir) => {
    expect(await checkWorktreeBinding({ targetRepoDir: repo, worktreeDir })).toMatchObject({ kind: 'alarm-skip' });
  });

  it.each(['target', 'worktree'])('reports non-Git %s infrastructure as unavailable', async (side) => {
    const plain = join(root, 'plain');
    mkdirSync(plain);
    const input = side === 'target' ? { targetRepoDir: plain, worktreeDir: worktree } : { targetRepoDir: repo, worktreeDir: plain };
    expect(await checkWorktreeBinding(input)).toMatchObject({
      kind: 'alarm-skip', reason: expect.stringContaining('Git identity unavailable'),
    });
  });
});
