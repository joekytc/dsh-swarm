import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { KanbanService } from '../../src/domain/kanban-service.js';
import type { BoardState, Task } from '../../src/domain/types.js';
import { runMergeGate } from '../../src/dispatcher/merge-gate.js';
import { mergeDAfterReview } from '../../src/dispatcher/merge-gate.js';
import { realGitRun } from '../../src/dispatcher/merge-git.js';
import { buildWorktreeIdleVerifier } from '../../src/dispatcher/merge-activity.js';

describe('production closeout without host worktree activity proof', () => {
  it('核验器：宿主清单不可读时保持合并（无法证明空闲）', async () => {
    expect(await buildWorktreeIdleVerifier(undefined)({ id: 'd' }, '/tmp/worktree')).toBe(false);
    expect(await buildWorktreeIdleVerifier({ list: () => [] })({ id: 'd' }, '/tmp/worktree')).toBe(true);
  });

  it('核验器证明空闲时合入门禁放行（不再被活动关卡挂起）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-closeout-activity-ok-'));
    const repo = join(root, 'repo');
    const worktree = join(root, 'worktree');
    try {
      realGitRun(['init', repo], root);
      mkdirSync(worktree);
      const task = { id: 'delivery', chainId: 'chain' } as Task;
      const state = {
        chains: new Map([['chain', { executionContractVersion: 2 }]]),
        events: [],
        runtime: { deliveryAnchors: new Map([['delivery', {
          taskId: 'delivery', chainId: 'chain', repoDir: repo, worktreeDir: worktree, branch: 'feature',
        }]]) },
      } as unknown as BoardState;
      const comments: string[] = [];
      const service = {
        comment: async (_taskId: string, body: string) => { comments.push(body); },
      } as unknown as KanbanService;

      const result = await runMergeGate(service, state, task, {
        repoDir: repo, worktreeDir: worktree, targetBranch: 'develop', featureBranch: 'feature',
        deliveryCommit: 'a'.repeat(40), greenfield: false,
      }, realGitRun, async () => true);

      expect(result).toBe('failed');
      // 关卡放行后失败原因变成后续的远端事实，而不是工作区活动挂起。
      expect(comments.join('\n')).not.toContain('host worktree activity could not be verified');
      expect(comments.join('\n')).toMatch(/origin remote is required|remote get-url origin/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['no observed activity', 'unregistered background process'])(
    'holds before push and preserves the worktree: %s',
    async scenario => {
      const root = mkdtempSync(join(tmpdir(), 'dsh-closeout-activity-'));
      const repo = join(root, 'repo');
      const worktree = join(root, 'worktree');
      let background: ReturnType<typeof spawn> | undefined;
      try {
        realGitRun(['init', repo], root);
        mkdirSync(worktree);
        if (scenario === 'unregistered background process') {
          background = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: worktree, stdio: 'ignore' });
          await once(background, 'spawn');
        }
        const task = { id: 'delivery', chainId: 'chain' } as Task;
        const state = {
          chains: new Map([['chain', { executionContractVersion: 2 }]]),
          events: [],
          runtime: { deliveryAnchors: new Map([['delivery', {
            taskId: 'delivery', chainId: 'chain', repoDir: repo, worktreeDir: worktree, branch: 'feature',
          }]]) },
        } as unknown as BoardState;
        const comments: string[] = [];
        const service = {
          comment: async (_taskId: string, body: string) => { comments.push(body); },
        } as unknown as KanbanService;
        const calls: string[][] = [];
        const git = (args: string[], cwd: string) => { calls.push(args); return realGitRun(args, cwd); };

        const result = await runMergeGate(service, state, task, {
          repoDir: repo, worktreeDir: worktree, targetBranch: 'develop', featureBranch: 'feature',
          deliveryCommit: 'a'.repeat(40), greenfield: false,
        }, git);

        expect(result).toBe('failed');
        expect(calls.some(args => args[0] === 'push' || args[0] === 'worktree')).toBe(false);
        expect(comments.join('\n')).toContain('host worktree activity could not be verified');
        expect(existsSync(worktree)).toBe(true);
      } finally {
        if (background && background.exitCode === null) {
          background.kill();
          await once(background, 'exit');
        }
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
