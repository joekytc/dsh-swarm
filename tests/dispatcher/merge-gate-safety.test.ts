import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import type { BoardState, Task } from '../../src/domain/types.js';
import { canonicalDigest, type ContractReviewRecord } from '../../src/domain/execution-contract.js';
import {
  isAlreadyMerged, runMergeGate,
} from '../../src/dispatcher/merge-gate.js';
import { realGitRun } from '../../src/dispatcher/merge-git.js';
import { acquireCloseoutLock, resolveApprovedRepoRoot } from '../../src/dispatcher/merge-lock.js';
import { verifyCloseoutReviewArtifact } from '../../src/dispatcher/merge-proof.js';
import { verifyWorktreeHasNoLiveActivity } from '../../src/dispatcher/merge-activity.js';

describe('merge safety', () => {
  it('holds a shared repository lock against another process and preserves a pre-existing lock', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-closeout-lock-'));
    try {
      const repo = join(root, 'repo');
      realGitRun(['init', repo], root);
      const release = acquireCloseoutLock(repo);
      const lockPath = join(repo, '.git', 'dsh-swarm-closeout.lock');
      const attempt = execFileSync(process.execPath, ['-e',
        "try { require('node:fs').mkdirSync(process.argv[1]); process.exit(2) } catch (error) { process.exit(error.code === 'EEXIST' ? 0 : 3) }",
        lockPath], { encoding: 'utf8' });
      expect(attempt).toBe('');
      expect(() => acquireCloseoutLock(repo)).toThrow();
      release();
      const second = acquireCloseoutLock(repo);
      second();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reclaims a stale lock whose owner process is gone and refuses a live one', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-closeout-stale-'));
    try {
      const repo = join(root, 'repo');
      realGitRun(['init', repo], root);
      const lockPath = join(repo, '.git', 'dsh-swarm-closeout.lock');
      mkdirSync(lockPath);
      writeFileSync(join(lockPath, 'owner.json'), JSON.stringify({
        pid: 999_999, hostname: hostname(), acquiredAt: Date.now() - 60 * 60_000,
      }));
      const release = acquireCloseoutLock(repo);
      release();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses to reclaim a lock whose owner is still running', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-closeout-live-'));
    try {
      const repo = join(root, 'repo');
      realGitRun(['init', repo], root);
      const lockPath = join(repo, '.git', 'dsh-swarm-closeout.lock');
      mkdirSync(lockPath);
      writeFileSync(join(lockPath, 'owner.json'), JSON.stringify({
        pid: process.pid, hostname: hostname(), acquiredAt: Date.now() - 60 * 60_000,
      }));
      expect(() => acquireCloseoutLock(repo)).toThrow(/live closeout/);
      rmSync(lockPath, { recursive: true, force: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses to reclaim a lock without a verifiable owner', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-closeout-noowner-'));
    try {
      const repo = join(root, 'repo');
      realGitRun(['init', repo], root);
      const lockPath = join(repo, '.git', 'dsh-swarm-closeout.lock');
      mkdirSync(lockPath);
      expect(() => acquireCloseoutLock(repo)).toThrow(/verifiable owner|grace period/);
      rmSync(lockPath, { recursive: true, force: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a closeout target that is not the approved repository root', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-closeout-subdir-'));
    try {
      const repo = join(root, 'repo');
      realGitRun(['init', repo], root);
      const subdir = join(repo, 'nested');
      mkdirSync(subdir);
      expect(resolveApprovedRepoRoot(repo)).toBe(realpathSync(repo));
      expect(() => resolveApprovedRepoRoot(subdir)).toThrow(/repository root/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports a worktree as busy while a live session is inside it', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-closeout-activity-'));
    try {
      const worktree = join(root, 'worktree');
      mkdirSync(worktree, { recursive: true });
      expect(verifyWorktreeHasNoLiveActivity('d', worktree, [])).toBe(true);
      expect(verifyWorktreeHasNoLiveActivity('d', worktree, [
        { id: 'kbn-d', status: 'idle', session: { header: { cwd: worktree } } },
      ])).toBe(true);
      expect(verifyWorktreeHasNoLiveActivity('d', worktree, [
        { id: 'kbn-d', status: 'running', session: { header: { cwd: worktree } } },
      ])).toBe(false);
      expect(verifyWorktreeHasNoLiveActivity('d', worktree, [
        { id: 'other', status: 'running', session: { header: { cwd: join(worktree, 'sub') } } },
      ])).toBe(false);
      expect(verifyWorktreeHasNoLiveActivity('d', worktree, [
        { id: 'other', status: 'running', session: { header: { cwd: root } } },
      ])).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('replays persisted closeout stages through the real service projection', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-closeout-replay-'));
    try {
      const store = new FileEventStore(root);
      await store.append({
        chainId: 'chain', taskId: null, kind: 'chain/created', author: 'human', at: 1,
        payload: { id: 'chain', title: 'test', status: 'planning', rootTaskId: null, specCardId: null,
          ownerSessionId: 'owner', workspaceDir: root, checklistContractVersion: null, executionContractVersion: 2,
          capabilities: null, createdAt: 1 },
      });
      const binding = { repoDir: root, targetBranch: 'develop', featureBranch: 'feature', worktreeDir: join(root, 'worktree'),
        deliveryCommit: 'a'.repeat(40), originDigest: 'b'.repeat(64) };
      for (const stage of ['audit-verified', 'intent', 'remote-verified', 'workspace-synced', 'cleanup-completed']) {
        await store.append({ chainId: 'chain', taskId: 'd', kind: 'chain/closeout-stage', author: 'system', at: 2,
          payload: { stage, binding, ...(stage === 'audit-verified' ? { evidenceDigest: 'c'.repeat(64) } : {}) } });
      }
      const first = new KanbanService(new FileEventStore(root)).snapshotSync();
      const restarted = new KanbanService(new FileEventStore(root)).snapshotSync();
      const stages = (state: BoardState) => state.events.filter(event => event.kind === 'chain/closeout-stage')
        .map(event => ({ seq: event.seq, ...event.payload }));
      expect(stages(restarted)).toEqual(stages(first));
      expect(restarted.events.filter(event => event.kind === 'chain/closeout-stage').map(event => event.payload['stage']))
        .toEqual(['audit-verified', 'intent', 'remote-verified', 'workspace-synced', 'cleanup-completed']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a missing, modified, or wrong-target review artifact during recovery', async () => {
    const target = {
      kind: 'delivery' as const, taskId: 'd',
      policyRef: { id: 'policy', revision: 1, digest: 'a'.repeat(64) },
      planRef: { id: 'plan', revision: 1, digest: 'b'.repeat(64) },
      codeDigest: 'c'.repeat(40),
    };
    const artifact = { target, verdict: 'pass', acceptance: 'accepted', evidenceRefs: ['evidence'], gaps: [], issues: [] };
    const review: ContractReviewRecord = {
      reviewTaskId: 'dt', reasonKind: 'accepted', target,
      result: { path: 'review.json', sha256: canonicalDigest(artifact), mediaType: 'application/json', complete: true },
    };
    expect(await verifyCloseoutReviewArtifact(review, async () => artifact)).toBe(true);
    expect(await verifyCloseoutReviewArtifact(review, async () => { throw new Error('missing'); })).toBe(false);
    expect(await verifyCloseoutReviewArtifact(review, async () => ({ ...artifact, evidenceRefs: ['altered'] }))).toBe(false);
    const changedTarget = { ...target, taskId: 'other' };
    const wrongArtifact = { ...artifact, target: changedTarget };
    const forgedRecord = { ...review, result: { ...review.result, sha256: canonicalDigest(wrongArtifact) } };
    expect(await verifyCloseoutReviewArtifact(forgedRecord, async () => wrongArtifact)).toBe(false);
  });
  it('never treats an old success comment as proof of the current remote', () => {
    const state = {
      events: [{ taskId: 'd', kind: 'task/commented', author: 'system', payload: { body: '[merge-done] old' } }],
    } as unknown as BoardState;
    expect(isAlreadyMerged('/tmp', 'develop', 'abc', () => { throw new Error('not ancestor'); })).toBe(false);
  });

  it.each(['main', 'master'])('refuses direct pushes to %s', async (targetBranch) => {
    const calls: string[][] = [];
    const comments: string[] = [];
    const kanban = { comment: async (_id: string, body: string) => { comments.push(body); } } as unknown as KanbanService;
    const task = { id: 'd', chainId: 'chain' } as Task;
    const state = { chains: new Map([['chain', { executionContractVersion: 2 }]]) } as unknown as BoardState;
    const result = await runMergeGate(kanban, state, task, {
      repoDir: '/tmp', targetBranch, featureBranch: 'feature', greenfield: false,
    }, (args) => { calls.push(args); return ''; });
    expect(result).toBe('failed');
    expect(calls.some((args) => args[0] === 'push')).toBe(false);
    expect(comments[0]).toContain('protected target branch');
  });

  it('refuses the same target and feature branch before any Git write', async () => {
    const calls: string[][] = [];
    const kanban = { comment: async () => undefined } as unknown as KanbanService;
    const task = { id: 'd', chainId: 'chain' } as Task;
    const state = { chains: new Map([['chain', { executionContractVersion: 2 }]]) } as unknown as BoardState;
    const result = await runMergeGate(kanban, state, task, {
      repoDir: '/tmp', targetBranch: 'develop', featureBranch: 'develop', greenfield: false,
    }, (args) => { calls.push(args); return ''; });
    expect(result).toBe('failed');
    expect(calls.some(args => ['branch', 'push', 'merge', 'worktree'].includes(args[0]!))).toBe(false);
  });

  it('pushes the immutable delivery commit for a greenfield target', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-greenfield-test-'));
    const repo = join(root, 'repo');
    const feature = join(root, 'feature');
    mkdirSync(repo);
    mkdirSync(feature);
    const commit = 'a'.repeat(40);
    const task = { id: 'd', chainId: 'chain' } as Task;
    const state = {
      chains: new Map([['chain', { executionContractVersion: 2 }]]), events: [],
      runtime: { deliveryAnchors: new Map([['d', { chainId: 'chain', taskId: 'd', repoDir: repo, worktreeDir: feature, branch: 'feature' }]]) },
    } as unknown as BoardState;
    const calls: string[][] = [];
    const kanban = { snapshot: async () => state, comment: async () => undefined, recordCloseoutStage: async () => undefined } as unknown as KanbanService;
    try {
      const result = await runMergeGate(kanban, state, task, {
        repoDir: repo, targetBranch: 'develop', featureBranch: 'feature', worktreeDir: feature, deliveryCommit: commit, greenfield: true,
      }, (args) => {
        calls.push(args);
        if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return repo;
        if (args[0] === 'remote') return 'origin';
        if (args[0] === 'show-ref' && args.at(-1) === 'refs/heads/develop') throw new Error('missing target');
        if (args[0] === 'rev-parse' && args[1] === 'refs/heads/feature^{commit}') return commit;
        if (args[0] === 'push') throw new Error('simulated unknown push result');
        return '';
      }, async () => true);
      expect(result).toBe('failed');
      expect(calls.find(args => args[0] === 'push')).toEqual(['push', 'origin', `${commit}:refs/heads/develop`]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('replays cleanup after completion is interrupted without pushing twice', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-closeout-test-'));
    const repo = join(root, 'repo');
    const remote = join(root, 'remote.git');
    const feature = join(root, 'feature');
    try {
      realGitRun(['init', '-b', 'develop', repo], root);
      realGitRun(['config', 'user.name', 'Test User'], repo);
      realGitRun(['config', 'user.email', 'test@example.com'], repo);
      writeFileSync(join(repo, 'base'), 'base');
      realGitRun(['add', 'base'], repo);
      realGitRun(['commit', '-m', 'base'], repo);
      realGitRun(['init', '--bare', remote], root);
      realGitRun(['remote', 'add', 'origin', remote], repo);
      realGitRun(['push', '-u', 'origin', 'develop'], repo);
      realGitRun(['worktree', 'add', '-b', 'feature', feature, 'develop'], repo);
      writeFileSync(join(feature, 'change'), 'change');
      realGitRun(['add', 'change'], feature);
      realGitRun(['commit', '-m', 'change'], feature);
      const commit = realGitRun(['rev-parse', 'HEAD'], feature);
      const task = { id: 'd', chainId: 'chain' } as Task;
      const state = {
        chains: new Map([['chain', { executionContractVersion: 2, status: 'awaiting-merge-confirm' }]]),
        events: [],
        runtime: { attempts: new Map(), deliveryAnchors: new Map([['d', {
          taskId: 'd', chainId: 'chain', repoDir: repo, worktreeDir: feature, branch: 'feature',
        }]]) },
      } as unknown as BoardState;
      let store = new FileEventStore(join(root, 'events'));
      let completionCalls = 0;
      const kanban = {
        snapshot: async () => { state.events = await store.readAll(); return state; },
        comment: async (_id: string, body: string) => {
          await store.append({ taskId: 'd', chainId: 'chain', kind: 'task/commented', author: 'system', payload: { body }, at: Date.now() });
        },
        recordCloseoutStage: async (_chain: string, _task: string, stage: string, binding: unknown) => {
          await store.append({ taskId: 'd', chainId: 'chain', kind: 'chain/closeout-stage', author: 'system', payload: { stage, binding }, at: Date.now() });
        },
        completeChainMerge: async () => {
          completionCalls++;
          if (completionCalls === 1) throw new Error('simulated crash');
        },
      } as unknown as KanbanService;
      const calls: string[][] = [];
      const git = (args: string[], cwd: string) => { calls.push(args); return realGitRun(args, cwd); };
      const input = { repoDir: repo, targetBranch: 'develop', featureBranch: 'feature', worktreeDir: feature, deliveryCommit: commit, greenfield: false };
      expect(await runMergeGate(kanban, state, task, input, git)).toBe('failed');
      expect(calls.some(args => args[0] === 'push')).toBe(false);
      await expect(runMergeGate(kanban, state, task, input, git, async () => true)).rejects.toThrow('simulated crash');
      store = new FileEventStore(join(root, 'events'));
      state.events = await store.readAll();
      const pushes = calls.filter(args => args[0] === 'push').length;
      expect(await runMergeGate(kanban, state, task, input, git, async () => true)).toBe('merged');
      state.events = await store.readAll();
      expect(calls.filter(args => args[0] === 'push')).toHaveLength(pushes);
      expect(state.events.filter(event => event.kind === 'chain/closeout-stage').map(event => event.payload['stage']))
        .toEqual(['intent', 'remote-verified', 'workspace-synced', 'cleanup-completed', 'remote-verified', 'workspace-synced', 'cleanup-completed']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 90_000);
});
