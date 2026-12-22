import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RuntimeDeliveryAnchor, RuntimeIdentity } from '../../src/domain/runtime-execution.js';
import { deliveryAnchorInitialDigest, prepareDeliveryWorktree } from '../../src/services/delivery-worktree.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepo(root: string, name: string, files: Record<string, string>): { repoDir: string; baseSha: string } {
  const repoDir = join(root, name);
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, 'init', '-q', '-b', 'main');
  git(repoDir, 'config', 'user.name', 's4repo');
  git(repoDir, 'config', 'user.email', 's4repo@example.invalid');
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(repoDir, path);
    mkdirSync(join(absolute, '..'), { recursive: true });
    writeFileSync(absolute, content);
  }
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-q', '-m', 'baseline');
  return { repoDir: realpathSync(repoDir), baseSha: git(repoDir, 'rev-parse', 'HEAD') };
}

function addWorktree(repoDir: string, worktreeDir: string, branch: string): string {
  mkdirSync(join(worktreeDir, '..'), { recursive: true });
  git(repoDir, 'worktree', 'add', '-q', '-b', branch, worktreeDir, 'main');
  return realpathSync(worktreeDir);
}

function commitFile(worktreeDir: string, path: string, content: string, message: string): string {
  const absolute = join(worktreeDir, path);
  mkdirSync(join(absolute, '..'), { recursive: true });
  writeFileSync(absolute, content);
  git(worktreeDir, 'add', path);
  git(worktreeDir, 'commit', '-q', '-m', message);
  return git(worktreeDir, 'rev-parse', 'HEAD');
}

function anchor(input: {
  chainId: string; taskId: string; repoDir: string; worktreeDir: string; branch: string;
  baseSha: string; initialStatusSha256: string;
}): RuntimeDeliveryAnchor {
  const identity: RuntimeIdentity = {
    target: { kind: 'task', chainId: input.chainId, taskId: input.taskId },
    roundId: 'round-s4repo', attemptId: 'attempt-s4repo', sessionId: `kbn-${input.taskId}`,
  };
  return {
    identity, chainId: input.chainId, taskId: input.taskId, repoDir: input.repoDir,
    commonGitDir: realpathSync(join(input.repoDir, '.git')), worktreeDir: input.worktreeDir,
    branch: input.branch, baseSha: input.baseSha, sourceTaskId: null,
    initialStatusSha256: input.initialStatusSha256, initialFiles: [], executionMode: 'checkout',
  };
}

describe('S4 V08 multi-repository and worktree binding audit', () => {
  it('first bind rejects tracked dirt but accepts an untracked file', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 's4repo-first-')));
    roots.push(root);
    const { repoDir, baseSha } = initRepo(root, 'repo', { 'tracked.txt': 'base\n' });
    const worktreeDir = addWorktree(repoDir, join(root, 'feature'), 'feature/s4');
    const input = {
      chainId: 'ch_s4repo', taskId: 'd-s4repo', repoDir, chainWorkspaceDir: root,
      storageDir: join(root, 'storage'), baseSha, sourceTaskId: null,
      targetBranch: 'feature/s4', executionDirectory: worktreeDir, executionMode: 'checkout' as const,
    };
    writeFileSync(join(worktreeDir, 'tracked.txt'), 'dirty\n');
    await expect(prepareDeliveryWorktree(input)).rejects.toThrow(/dirty/);
    git(worktreeDir, 'checkout', '--', 'tracked.txt');
    writeFileSync(join(worktreeDir, 'external.test.ts'), 'outside the approved plan\n');
    const fields = await prepareDeliveryWorktree(input);
    expect(fields.worktreeDir).toBe(worktreeDir);
    expect(fields.initialFiles).toEqual([{
      path: 'external.test.ts', status: '??',
      sha256: createHash('sha256').update('outside the approved plan\n').digest('hex'),
    }]);
    expect(fields.initialStatusSha256).toBe(deliveryAnchorInitialDigest(fields.initialFiles));
    const persisted = anchor({
      chainId: input.chainId, taskId: input.taskId, repoDir, worktreeDir, branch: 'feature/s4',
      baseSha, initialStatusSha256: fields.initialStatusSha256,
    });
    persisted.initialFiles = structuredClone(fields.initialFiles);
    writeFileSync(join(worktreeDir, 'later-external.test.ts'), 'inserted after binding\n');
    const resumed = await prepareDeliveryWorktree({ ...input, existingAnchor: persisted });
    expect(resumed.initialFiles).toEqual(fields.initialFiles);
    expect(resumed.initialFiles.some(file => file.path === 'later-external.test.ts')).toBe(false);
  }, 20_000);

  it('resume preserves external committed and dirty edits for downstream scope instead of rewriting the anchor', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 's4repo-resume-')));
    roots.push(root);
    const { repoDir, baseSha } = initRepo(root, 'repo', { 'tracked.txt': 'base\n' });
    const worktreeDir = addWorktree(repoDir, join(root, 'feature'), 'feature/s4');
    const input = {
      chainId: 'ch_s4repo', taskId: 'd-s4repo', repoDir, chainWorkspaceDir: root,
      storageDir: join(root, 'storage'), baseSha, sourceTaskId: null,
      targetBranch: 'feature/s4', executionDirectory: worktreeDir, executionMode: 'checkout' as const,
    };
    const fields = await prepareDeliveryWorktree(input);
    const persisted = anchor({
      chainId: input.chainId, taskId: input.taskId, repoDir, worktreeDir, branch: 'feature/s4',
      baseSha, initialStatusSha256: fields.initialStatusSha256,
    });
    commitFile(worktreeDir, 'external.ts', 'export const external = true;\n', 'external actor commit');
    writeFileSync(join(worktreeDir, 'tracked.txt'), 'external dirty edit\n');
    const resumed = await prepareDeliveryWorktree({ ...input, existingAnchor: persisted });
    expect(resumed).toMatchObject({
      worktreeDir, baseSha, initialStatusSha256: fields.initialStatusSha256,
      initialFiles: fields.initialFiles,
    });
    expect(resumed.initialFiles.some(file => file.path === 'external.ts')).toBe(false);
  }, 20_000);
});
