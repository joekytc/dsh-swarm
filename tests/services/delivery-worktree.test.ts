import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { RuntimeIdentity } from '../../src/domain/runtime-execution.js';
import { prepareDeliveryWorktree } from '../../src/services/delivery-worktree.js';
import { resolveReworkDeliverySource } from '../../src/services/delivery-worktree.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function fixtureRepo(root: string): { repoDir: string; baseSha: string } {
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir);
  git(repoDir, 'init', '--quiet', '-b', 'main');
  git(repoDir, 'config', 'user.name', 'test');
  git(repoDir, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(join(repoDir, 'README.md'), 'baseline\n');
  git(repoDir, 'add', 'README.md');
  git(repoDir, 'commit', '--quiet', '-m', 'baseline');
  return { repoDir, baseSha: git(repoDir, 'rev-parse', 'HEAD') };
}

describe('prepareDeliveryWorktree', () => {
  it('resolves a rework source from the recorded anchor and the delivered commit', () => {
    const anchor = { worktreeDir: '/repo/.worktree/task-1', baseSha: 'a'.repeat(40) };
    const source = resolveReworkDeliverySource({
      anchor,
      handoffMetadata: { commit_hash: 'b'.repeat(40), branch: 'feature/task-1', worktree_dir: '/repo/.worktree/task-1' },
    });
    expect(source).toEqual({ directory: '/repo/.worktree/task-1', branch: 'feature/task-1', commit: 'b'.repeat(40) });
  });

  it('rejects a rework source whose reported directory disagrees with the recorded anchor', () => {
    expect(() => resolveReworkDeliverySource({
      anchor: { worktreeDir: '/repo/.worktree/task-1', baseSha: 'a'.repeat(40) },
      handoffMetadata: { commit_hash: 'b'.repeat(40), branch: 'feature/task-1', worktree_dir: '/repo/.worktree/other' },
    })).toThrow(/disagrees with the recorded source anchor/);
  });

  it('rejects a rework source without a delivered commit', () => {
    expect(() => resolveReworkDeliverySource({ anchor: { worktreeDir: '/repo/.worktree/task-1', baseSha: 'a'.repeat(40) },
      handoffMetadata: { branch: 'feature/task-1' } })).toThrow(/completed source D commit/);
  });

  it('binds the current clean checkout and safely adopts a concurrent retry', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'delivery-worktree-')));
    try {
      const { repoDir, baseSha } = fixtureRepo(root);
      const storageDir = join(root, 'storage');
      const input = {
        chainId: 'ch_test', taskId: 't_test', repoDir, storageDir, baseSha, sourceTaskId: null,
      };
      const [first, concurrent] = await Promise.all([
        prepareDeliveryWorktree(input),
        prepareDeliveryWorktree(input),
      ]);

      expect(concurrent).toEqual(first);
      expect(first.repoDir).toBe(realpathSync(repoDir));
      expect(first.worktreeDir).toBe(realpathSync(repoDir));
      expect(first.branch).toBe('main');
      expect(git(first.worktreeDir, 'rev-parse', 'HEAD')).toBe(baseSha);
      expect(git(first.worktreeDir, 'status', '--porcelain')).toBe('');
      expect(first.initialStatusSha256).toBe(createHash('sha256').update('').digest('hex'));
      expect(first.initialFiles).toEqual([]);
      await expect(prepareDeliveryWorktree(input)).resolves.toEqual(first);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a dirty checkout and rejects anchor identity drift', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'delivery-worktree-resume-')));
    try {
      const { repoDir, baseSha } = fixtureRepo(root);
      const storageDir = join(root, 'storage');
      const target = { kind: 'task' as const, chainId: 'ch_resume', taskId: 't_resume' };
      const identity: RuntimeIdentity = {
        target,
        roundId: 'round-1', attemptId: 'attempt-1', sessionId: 'kbn-t_resume',
      };
      const fields = await prepareDeliveryWorktree({
        chainId: target.chainId, taskId: target.taskId,
        repoDir, storageDir, baseSha, sourceTaskId: null,
      });
      const anchor = { ...fields, identity, chainId: target.chainId, taskId: target.taskId };
      // A tracked edit changes the delivered code and must block the binding.
      writeFileSync(join(fields.worktreeDir, 'README.md'), 'in progress\n');
      await expect(prepareDeliveryWorktree({ chainId: target.chainId, taskId: target.taskId,
        repoDir, storageDir, baseSha, sourceTaskId: null })).rejects.toThrow(/dirty/);
      // Restore the checkout instead of committing: the anchor binds to the
      // approved base commit, so a new commit would move HEAD away from it.
      git(repoDir, 'checkout', '--', 'README.md');
      await expect(prepareDeliveryWorktree({
        chainId: target.chainId, taskId: target.taskId,
        repoDir, storageDir, baseSha, sourceTaskId: null,
        existingAnchor: { ...anchor, branch: 'dsh-swarm/forged' },
      })).rejects.toThrow(/persisted delivery worktree anchor mismatch/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('accepts an explicitly selected worktree only under the repository .worktree directory', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'delivery-worktree-in-repo-')));
    try {
      const { repoDir, baseSha } = fixtureRepo(root);
      const worktreeDir = join(repoDir, '.worktree', 'task-1');
      mkdirSync(join(repoDir, '.worktree'), { recursive: true });
      git(repoDir, 'worktree', 'add', '--quiet', '-b', 'feature/task-1', worktreeDir, baseSha);
      await expect(prepareDeliveryWorktree({ chainId: 'ch_iso', taskId: 't_iso', repoDir,
        targetBranch: 'feature/task-1', executionMode: 'in-repo-worktree', executionDirectory: worktreeDir,
        storageDir: join(root, 'storage'), baseSha, sourceTaskId: null })).resolves.toMatchObject({
          worktreeDir: realpathSync(worktreeDir), branch: 'feature/task-1', executionMode: 'in-repo-worktree',
        });
      await expect(prepareDeliveryWorktree({ chainId: 'ch_iso2', taskId: 't_iso2', repoDir,
        targetBranch: 'feature/task-1', executionMode: 'in-repo-worktree', executionDirectory: join(root, 'outside'),
        storageDir: join(root, 'storage2'), baseSha, sourceTaskId: null })).rejects.toThrow(/\.worktree/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('cancels a waiting same-task preparation without waiting for the active Git process', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'delivery-worktree-wait-cancel-')));
    const release = join(root, 'release');
    const binDir = join(root, 'bin');
    let active: Promise<unknown> | undefined;
    let waiting: Promise<string> | undefined;
    let next: Promise<unknown> | undefined;
    const previousPath = process.env.PATH;
    try {
      const { repoDir, baseSha } = fixtureRepo(root);
      const entered = join(root, 'entered');
      // Hold the first preparation inside its Git status probe so a second
      // same-task preparation has to wait on the task lock.
      const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(binDir, 'git'), `#!/bin/sh
case "$*" in
  *status*)
    printf ready > ${JSON.stringify(entered)}
    while [ ! -f ${JSON.stringify(release)} ]; do /bin/sleep 0.05; done
    ;;
esac
exec ${JSON.stringify(realGit)} "$@"
`, { mode: 0o755 });
      process.env.PATH = binDir + ':' + (previousPath ?? '');
      const input = { chainId: 'ch_wait', taskId: 't_wait', repoDir, storageDir: join(root, 'storage'), baseSha, sourceTaskId: null };
      active = prepareDeliveryWorktree(input).then(value => value, error => error);
      await vi.waitFor(() => expect(existsSync(entered)).toBe(true), { timeout: 5000, interval: 10 });
      const controller = new AbortController();
      waiting = prepareDeliveryWorktree({ ...input, signal: controller.signal }).then(
        () => 'unexpected success', error => String(error),
      );
      controller.abort();
      const result = await Promise.race([
        waiting,
        new Promise<string>(resolve => setTimeout(() => resolve('waiting cancellation timed out'), 500)),
      ]);
      expect(result).toMatch(/delivery worktree preparation cancelled/);
      next = prepareDeliveryWorktree(input);
      expect(await Promise.race([
        next.then(() => 'started too soon', () => 'failed too soon'),
        new Promise<string>(resolve => setTimeout(() => resolve('still waiting'), 100)),
      ])).toBe('still waiting');
      writeFileSync(release, 'release');
      const firstResult = await active;
      expect(firstResult).toMatchObject({ worktreeDir: expect.any(String) });
      await expect(next).resolves.toEqual(firstResult);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      writeFileSync(release, 'release');
      await Promise.allSettled([active, waiting, next].filter((promise): promise is Promise<unknown> => !!promise));
      rmSync(root, { recursive: true, force: true });
    }
  }, 10000);

  it('honors cancellation before creating storage', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'delivery-worktree-cancel-')));
    try {
      const { repoDir, baseSha } = fixtureRepo(root);
      const storageDir = join(root, 'cancelled-storage');
      const controller = new AbortController();
      controller.abort();

      await expect(prepareDeliveryWorktree({
        chainId: 'ch_cancel', taskId: 't_cancel', repoDir, storageDir, baseSha,
        sourceTaskId: null, signal: controller.signal,
      })).rejects.toThrow(/delivery worktree preparation cancelled/);
      expect(existsSync(storageDir)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('binds a rework delivery to the source delivery directory that holds its base commit', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'delivery-worktree-rework-')));
    try {
      const { repoDir, baseSha } = fixtureRepo(root);
      const storageDir = join(root, 'storage');
      // The source D delivery committed its work on a feature branch; the
      // approved checkout stays at the policy baseline.
      const sourceDir = join(root, 'source-delivery');
      git(repoDir, 'worktree', 'add', '--quiet', '-b', 'dsh-swarm/source', '--', sourceDir, baseSha);
      writeFileSync(join(sourceDir, 'feature.ts'), 'export const feature = true;\n');
      git(sourceDir, 'add', 'feature.ts');
      git(sourceDir, 'commit', '--quiet', '-m', 'source delivery');
      const sourceCommit = git(sourceDir, 'rev-parse', 'HEAD');
      expect(sourceCommit).not.toBe(baseSha);
      expect(git(repoDir, 'rev-parse', 'HEAD')).toBe(baseSha);

      const fields = await prepareDeliveryWorktree({
        chainId: 'ch_rework', taskId: 't_rework', repoDir, storageDir,
        baseSha: sourceCommit, sourceTaskId: 't_source',
        executionDirectory: sourceDir,
      });

      expect(fields.worktreeDir).toBe(realpathSync(sourceDir));
      expect(fields.branch).toBe('dsh-swarm/source');
      expect(fields.baseSha).toBe(sourceCommit);
      expect(fields.sourceTaskId).toBe('t_source');
      expect(git(fields.worktreeDir, 'rev-parse', 'HEAD')).toBe(sourceCommit);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a rework delivery whose execution directory is not at the source base commit', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'delivery-worktree-rework-reject-')));
    try {
      const { repoDir, baseSha } = fixtureRepo(root);
      const storageDir = join(root, 'storage');
      const sourceDir = join(root, 'source-delivery');
      git(repoDir, 'worktree', 'add', '--quiet', '-b', 'dsh-swarm/source', '--', sourceDir, baseSha);
      writeFileSync(join(sourceDir, 'feature.ts'), 'export const feature = true;\n');
      git(sourceDir, 'add', 'feature.ts');
      git(sourceDir, 'commit', '--quiet', '-m', 'source delivery');
      const sourceCommit = git(sourceDir, 'rev-parse', 'HEAD');

      await expect(prepareDeliveryWorktree({
        chainId: 'ch_rework', taskId: 't_rework', repoDir, storageDir,
        baseSha: sourceCommit, sourceTaskId: 't_source',
        executionDirectory: repoDir,
      })).rejects.toThrow(/not at the approved base commit/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a rework delivery whose execution directory is dirty', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'delivery-worktree-rework-dirty-')));
    try {
      const { repoDir, baseSha } = fixtureRepo(root);
      const storageDir = join(root, 'storage');
      const sourceDir = join(root, 'source-delivery');
      git(repoDir, 'worktree', 'add', '--quiet', '-b', 'dsh-swarm/source', '--', sourceDir, baseSha);
      writeFileSync(join(sourceDir, 'feature.ts'), 'export const feature = true;\n');
      git(sourceDir, 'add', 'feature.ts');
      git(sourceDir, 'commit', '--quiet', '-m', 'source delivery');
      const sourceCommit = git(sourceDir, 'rev-parse', 'HEAD');
      // A tracked edit changes the delivered code and must block the binding.
      writeFileSync(join(sourceDir, 'feature.ts'), 'export const feature = false;\n');

      await expect(prepareDeliveryWorktree({
        chainId: 'ch_rework', taskId: 't_rework', repoDir, storageDir,
        baseSha: sourceCommit, sourceTaskId: 't_source',
        executionDirectory: sourceDir,
      })).rejects.toThrow(/dirty/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('accepts an untracked checklist copy in the delivery directory', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'delivery-worktree-untracked-')));
    try {
      const { repoDir, baseSha } = fixtureRepo(root);
      const storageDir = join(root, 'storage');
      const sourceDir = join(root, 'source-delivery');
      git(repoDir, 'worktree', 'add', '--quiet', '-b', 'dsh-swarm/source', '--', sourceDir, baseSha);
      writeFileSync(join(sourceDir, 'feature.ts'), 'export const feature = true;\n');
      git(sourceDir, 'add', 'feature.ts');
      git(sourceDir, 'commit', '--quiet', '-m', 'source delivery');
      const sourceCommit = git(sourceDir, 'rev-parse', 'HEAD');
      // The P checklist copy is not part of the delivery commit and carries
      // its own verification, so it must not block a delivery binding.
      writeFileSync(join(sourceDir, 'checklist.md'), 'checklist\n');

      const fields = await prepareDeliveryWorktree({
        chainId: 'ch_rework', taskId: 't_rework', repoDir, storageDir,
        baseSha: sourceCommit, sourceTaskId: 't_source',
        executionDirectory: sourceDir,
      });

      expect(fields.worktreeDir).toBe(realpathSync(sourceDir));
      expect(fields.baseSha).toBe(sourceCommit);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
