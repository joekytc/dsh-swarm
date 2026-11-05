import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { RuntimeIdentity } from '../../src/domain/runtime-execution.js';
import { prepareDeliveryWorktree } from '../../src/services/delivery-worktree.js';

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
  it('creates one clean linked worktree under storage and safely adopts a concurrent retry', async () => {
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
      expect(first.worktreeDir.startsWith(storageDir)).toBe(true);
      expect(first.branch).toMatch(/^dsh-swarm\//);
      expect(git(first.worktreeDir, 'rev-parse', 'HEAD')).toBe(baseSha);
      expect(git(first.worktreeDir, 'status', '--porcelain')).toBe('');
      expect(first.initialStatusSha256).toBe(createHash('sha256').update('').digest('hex'));
      expect(first.initialFiles).toEqual([]);
      await expect(prepareDeliveryWorktree(input)).resolves.toEqual(first);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('continues a persisted worktree with edits but rejects anchor identity drift', async () => {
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
      writeFileSync(join(fields.worktreeDir, 'in-progress.ts'), 'export const draft = true;\n');

      await expect(prepareDeliveryWorktree({
        chainId: target.chainId, taskId: target.taskId,
        repoDir, storageDir: join(root, 'changed-storage'), baseSha, sourceTaskId: null, existingAnchor: anchor,
      })).resolves.toEqual(fields);
      await expect(prepareDeliveryWorktree({
        chainId: target.chainId, taskId: target.taskId,
        repoDir, storageDir, baseSha, sourceTaskId: null,
        existingAnchor: { ...anchor, branch: 'dsh-swarm/forged' },
      })).rejects.toThrow(/persisted delivery worktree anchor mismatch/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('cancels a waiting same-task preparation without waiting for the active Git process', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'delivery-worktree-wait-cancel-')));
    const release = join(root, 'release');
    let active: Promise<unknown> | undefined;
    let waiting: Promise<string> | undefined;
    let next: Promise<unknown> | undefined;
    try {
      const { repoDir, baseSha } = fixtureRepo(root);
      const entered = join(root, 'entered');
      const hook = join(repoDir, '.git', 'hooks', 'post-checkout');
      writeFileSync(hook, `#!/bin/sh\nprintf ready > ${JSON.stringify(entered)}\nwhile [ ! -f ${JSON.stringify(release)} ]; do /bin/sleep 0.05; done\n`, { mode: 0o755 });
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
});
