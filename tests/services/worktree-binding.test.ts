import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkRegisteredWorktree, checkWorktreeBinding } from '../../src/services/worktree-binding.js';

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

  it('cancels running Git identity probes promptly and fails closed', async () => {
    const bin = join(root, 'bin');
    const marker = join(root, 'probe-started');
    mkdirSync(bin);
    writeFileSync(join(bin, 'git'), '#!/bin/sh\n: > "$DSH_WORKTREE_ABORT_MARKER"\nexec /bin/sleep 8\n', { mode: 0o755 });
    const originalPath = process.env.PATH;
    const originalMarker = process.env.DSH_WORKTREE_ABORT_MARKER;
    process.env.PATH = `${bin}:${originalPath ?? ''}`;
    process.env.DSH_WORKTREE_ABORT_MARKER = marker;
    const controller = new AbortController();
    try {
      const preCancelled = new AbortController();
      preCancelled.abort();
      expect(await checkRegisteredWorktree({ targetRepoDir: repo, worktreeDir: worktree, signal: preCancelled.signal }))
        .toMatchObject({ kind: 'alarm-skip' });
      expect(existsSync(marker)).toBe(false);
      const pending = checkRegisteredWorktree({ targetRepoDir: repo, worktreeDir: worktree, signal: controller.signal });
      const deadline = Date.now() + 3000;
      while (!existsSync(marker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
      expect(existsSync(marker)).toBe(true);
      controller.abort();
      const result = await Promise.race([
        pending,
        new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 800)),
      ]);
      expect(result).toMatchObject({ kind: 'alarm-skip' });
    } finally {
      controller.abort();
      if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
      if (originalMarker === undefined) delete process.env.DSH_WORKTREE_ABORT_MARKER; else process.env.DSH_WORKTREE_ABORT_MARKER = originalMarker;
    }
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

  it('does not let inherited Git environment override the identity of an unrelated directory', async () => {
    const other = join(root, 'other'); mkdirSync(other); git(other, 'init');
    const previous = process.env.GIT_DIR;
    try {
      process.env.GIT_DIR = join(repo, '.git');
      expect(await checkWorktreeBinding({ targetRepoDir: repo, worktreeDir: other })).toMatchObject({ kind: 'bounce' });
    } finally {
      if (previous === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = previous;
    }
  });

  it('rejects a different repository', async () => {
    const other = join(root, 'other');
    mkdirSync(other);
    git(other, 'init');
    expect(await checkWorktreeBinding({ targetRepoDir: repo, worktreeDir: other })).toMatchObject({
      kind: 'bounce', reason: expect.stringContaining('repository mismatch'),
    });
  });

  it('bounces a worktree outside the declared chain workspace', async () => {
    const inside = join(repo, 'inside-wt');
    git(repo, 'worktree', 'add', '-b', 'inside', inside);
    expect(await checkWorktreeBinding({ targetRepoDir: repo, worktreeDir: inside, workspaceDir: repo }))
      .toMatchObject({ kind: 'bound', workdir: realpathSync(inside) });
    const outside = join(root, 'outside');
    mkdirSync(outside);
    expect(await checkWorktreeBinding({ targetRepoDir: repo, worktreeDir: outside, workspaceDir: repo }))
      .toMatchObject({ kind: 'bounce', reason: expect.stringContaining('outside chain workspace') });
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
