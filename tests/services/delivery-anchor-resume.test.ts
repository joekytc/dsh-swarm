import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RuntimeDeliveryAnchor, RuntimeIdentity } from '../../src/domain/runtime-execution.js';
import { prepareDeliveryWorktree } from '../../src/services/delivery-worktree.js';

function git(repoDir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' }).trim();
}

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'delivery-anchor-resume-')));
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir);
  git(repoDir, 'init', '--quiet', '-b', 'main');
  git(repoDir, 'config', 'user.name', 'test');
  git(repoDir, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(join(repoDir, 'README.md'), 'baseline\n');
  git(repoDir, 'add', 'README.md');
  git(repoDir, 'commit', '--quiet', '-m', 'baseline');
  const baseSha = git(repoDir, 'rev-parse', 'HEAD');
  const input = { chainId: 'ch_resume', taskId: 't_resume', repoDir, chainWorkspaceDir: repoDir,
    targetBranch: 'main', storageDir: join(root, 'storage'), baseSha, sourceTaskId: null };
  const identity: RuntimeIdentity = { target: { kind: 'task', chainId: input.chainId, taskId: input.taskId },
    roundId: 'round-1', attemptId: 'attempt-1', sessionId: 'kbn-t_resume' };
  const anchor: RuntimeDeliveryAnchor = { ...await prepareDeliveryWorktree(input), identity,
    chainId: input.chainId, taskId: input.taskId };
  return { root, repoDir, input, anchor };
}

describe('persisted delivery anchor resume', () => {
  it('continues on a clean descendant commit without rebasing the persisted anchor', async () => {
    const { root, repoDir, input, anchor } = await fixture();
    try {
      writeFileSync(join(repoDir, 'README.md'), 'implemented\n');
      git(repoDir, 'add', 'README.md');
      git(repoDir, 'commit', '--quiet', '-m', 'implementation');
      await expect(prepareDeliveryWorktree({ ...input, existingAnchor: anchor })).resolves.toEqual({
        repoDir: anchor.repoDir, commonGitDir: anchor.commonGitDir, worktreeDir: anchor.worktreeDir,
        branch: anchor.branch, baseSha: anchor.baseSha, sourceTaskId: anchor.sourceTaskId,
        initialStatusSha256: anchor.initialStatusSha256, initialFiles: anchor.initialFiles,
        executionMode: anchor.executionMode,
      });
      await expect(prepareDeliveryWorktree(input)).rejects.toThrow(/not at the approved base commit/);
      await expect(prepareDeliveryWorktree({ ...input, existingAnchor: { ...anchor, branch: 'forged' } }))
        .rejects.toThrow(/persisted delivery worktree anchor mismatch/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('rejects an unrelated HEAD even when the anchor and working tree exist', async () => {
    const { root, repoDir, input, anchor } = await fixture();
    try {
      const unrelated = git(repoDir, 'commit-tree', 'HEAD^{tree}', '-m', 'unrelated');
      git(repoDir, 'update-ref', 'refs/heads/main', unrelated);
      await expect(prepareDeliveryWorktree({ ...input, existingAnchor: anchor }))
        .rejects.toThrow(/no longer descends from its approved base/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('accepts tracked in-progress edits on resume while a dirty first bind still fails', async () => {
    const { root, repoDir, input, anchor } = await fixture();
    try {
      writeFileSync(join(repoDir, 'README.md'), 'uncommitted\n');
      await expect(prepareDeliveryWorktree({ ...input, existingAnchor: anchor })).resolves.toEqual({
        repoDir: anchor.repoDir, commonGitDir: anchor.commonGitDir, worktreeDir: anchor.worktreeDir,
        branch: anchor.branch, baseSha: anchor.baseSha, sourceTaskId: anchor.sourceTaskId,
        initialStatusSha256: anchor.initialStatusSha256, initialFiles: anchor.initialFiles,
        executionMode: anchor.executionMode,
      });
      await expect(prepareDeliveryWorktree(input)).rejects.toThrow(/dirty/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
