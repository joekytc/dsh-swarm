import { describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { KanbanService } from '../../src/domain/kanban-service.js';
import type { BoardState, Task } from '../../src/domain/types.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { runMergeGate } from '../../src/dispatcher/merge-gate.js';
import { realGitRun, type GitRun } from '../../src/dispatcher/merge-git.js';

interface CloseoutStage {
  stage: string;
  binding: { repoDir: string; targetBranch: string; featureBranch: string; worktreeDir: string; deliveryCommit: string; originDigest: string };
}

interface Recorder {
  comments: string[];
  stages: CloseoutStage[];
  completed: string[];
  calls: string[][];
}

/**
 * Default-mode (checkout-bound) delivery: the delivery was made on the approved
 * target branch inside the approved checkout, so the closeout must land it
 * without merging anything.
 */
async function fixture(opts: { commitOnBranch?: boolean; pushRequired?: boolean } = {}): Promise<{
  root: string; repoDir: string; originDir: string; deliveryCommit: string; sideCommit: string;
  state: BoardState; dTask: Task; recorder: Recorder;
}> {
  const root = mkdtempSync(join(tmpdir(), 'dsh-checkout-bound-'));
  const repoDir = join(root, 'repo');
  const originDir = join(root, 'origin.git');
  realGitRun(['init', '-b', 'feature/checkout', repoDir], root);
  realGitRun(['config', 'user.name', 'Test User'], repoDir);
  realGitRun(['config', 'user.email', 'test@example.com'], repoDir);
  writeFileSync(join(repoDir, 'base.txt'), 'base\n');
  realGitRun(['add', '.'], repoDir);
  realGitRun(['commit', '-m', 'initial'], repoDir);
  realGitRun(['init', '--bare', originDir], root);
  realGitRun(['remote', 'add', 'origin', originDir], repoDir);
  realGitRun(['push', '-u', 'origin', 'feature/checkout'], repoDir);

  const canonicalRepo = realpathSync(repoDir);
  let sideCommit = '';
  if (opts.commitOnBranch === false) {
    realGitRun(['checkout', '-b', 'side'], repoDir);
  }
  writeFileSync(join(repoDir, 'feature.txt'), 'feature\n');
  realGitRun(['add', '.'], repoDir);
  realGitRun(['commit', '-m', 'feature change'], repoDir);
  const deliveryCommit = realGitRun(['rev-parse', 'HEAD'], repoDir);
  if (opts.commitOnBranch === false) {
    sideCommit = deliveryCommit;
    realGitRun(['checkout', 'feature/checkout'], repoDir);
    realGitRun(['branch', '-D', 'side'], repoDir);
  }

  const chainId = 'ch_checkout';
  const policyBody = { repo: { repoDir: canonicalRepo, targetBranch: 'feature/checkout' }, featurePushRequired: opts.pushRequired ?? true };
  const policyRef = { id: 'policy', revision: 1, digest: canonicalDigest(policyBody) };
  const dTask = {
    id: 't_d', chainId, title: 'D', body: `TARGET_REPO=${canonicalRepo}\nTARGET_BRANCH=feature/checkout`,
    assignee: 'd', status: 'done', mode: 'execute', priority: 1, parents: [], children: [],
    createdBy: 'v', attempts: 1, heartbeats: [], sessionId: 'kbn-t_d', reworkOfTaskId: null,
    resumeSessionId: null, reviewAttempt: 0, reviewStatus: 'not-required',
  } as Task;

  const state = {
    chains: new Map([[chainId, { id: chainId, executionContractVersion: 2, status: 'awaiting-merge-confirm' }]]),
    events: [],
    contracts: {
      active: new Map([[chainId, { policyRef, planRef: null }]]),
      policies: new Map([['policy:1', { ref: policyRef, body: policyBody }]]),
    },
    runtime: {
      deliveryAnchors: new Map([[dTask.id, {
        taskId: dTask.id, chainId, repoDir: canonicalRepo, worktreeDir: canonicalRepo, branch: 'feature/checkout',
      }]]),
    },
  } as unknown as BoardState;

  const recorder: Recorder = { comments: [], stages: [], completed: [], calls: [] };
  return { root, repoDir, originDir, deliveryCommit, sideCommit, state, dTask, recorder };
}

function fakeKanban(recorder: Recorder): KanbanService {
  return {
    comment: async (_taskId: string, body: string) => { recorder.comments.push(body); },
    recordCloseoutStage: async (_chainId: string, _taskId: string, stage: string, binding: CloseoutStage['binding']) => {
      recorder.stages.push({ stage, binding });
    },
    completeChainMerge: async (chainId: string) => { recorder.completed.push(chainId); },
    snapshot: async () => ({
      chains: new Map([['ch_checkout', { status: 'awaiting-merge-confirm' }]]),
      events: [
        ...recorder.stages.map(({ stage, binding }) => ({ chainId: 'ch_checkout', taskId: 't_d', author: 'system', kind: 'chain/closeout-stage', payload: { stage, binding } })),
        ...recorder.comments.map(body => ({ chainId: 'ch_checkout', taskId: 't_d', author: 'system', kind: 'task/commented', payload: { body } })),
      ],
    }),
  } as unknown as KanbanService;
}

function captureGit(recorder: Recorder, delegate: GitRun = realGitRun): GitRun {
  return (args, cwd) => { recorder.calls.push([...args]); return delegate(args, cwd); };
}

function inputFor(repoDir: string, deliveryCommit: string) {
  return {
    repoDir, targetBranch: 'feature/checkout', featureBranch: 'feature/checkout', deliveryCommit, greenfield: false, worktreeDir: repoDir,
  };
}

describe('runMergeGate checkout-bound (default mode) closeout', () => {
  it.each(['main', 'master'])('refuses the protected branch %s before any Git write', async branch => {
    const f = await fixture();
    try {
      const input = { ...inputFor(realpathSync(f.repoDir), f.deliveryCommit), targetBranch: branch, featureBranch: branch };
      const result = await runMergeGate(fakeKanban(f.recorder), f.state, f.dTask, input, captureGit(f.recorder));
      expect(result).toBe('failed');
      expect(f.recorder.completed).toEqual([]);
      expect(f.recorder.calls.some(call => call[0] === 'push')).toBe(false);
      expect(f.recorder.comments.join('\n')).toContain('protected target branch');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  it('merges a root checkout into a distinct approved target even without a feature push', async () => {
    const f = await fixture({ pushRequired: false });
    try {
      const repo = realpathSync(f.repoDir);
      const target = 'release/checkout';
      realGitRun(['branch', target, 'HEAD~1'], repo);
      realGitRun(['push', 'origin', target], repo);
      const policy = f.state.contracts!.policies.get('policy:1')!;
      Object.assign(policy.body.repo, { baseBranch: 'feature/checkout', mergeTarget: target });
      Object.assign(policy.ref, { digest: canonicalDigest(policy.body) });
      const input = { ...inputFor(repo, f.deliveryCommit), mergeTarget: target };
      const service = fakeKanban(f.recorder);
      const snapshot = service.snapshot.bind(service);
      service.snapshot = async () => ({ ...f.state, ...await snapshot(), runtime: { ...f.state.runtime, attempts: new Map() } });
      const git = captureGit(f.recorder);
      expect(await runMergeGate(service, f.state, f.dTask, input, git, async () => true), f.recorder.comments.join(' ')).toBe('merged');
      const tip = realGitRun(['rev-parse', 'refs/heads/' + target], f.originDir);
      expect(realGitRun(['rev-parse', tip + '^2'], f.originDir)).toBe(f.deliveryCommit);
      expect(realGitRun(['branch', '--show-current'], repo)).toBe(input.featureBranch);
      expect(realGitRun(['rev-parse', 'HEAD'], repo)).toBe(f.deliveryCommit);
      expect(f.recorder.calls.filter(call => call[0] === 'push')).toHaveLength(1);
      expect(f.recorder.calls.some(call => call[0] === 'worktree' && call[1] === 'remove' && call[2] === repo)).toBe(false);
      expect(f.recorder.completed).toHaveLength(1);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  it('records synchronization when a distinct remote target already includes the root delivery', async () => {
    const f = await fixture();
    try {
      const repo = realpathSync(f.repoDir);
      const target = 'release/checkout';
      realGitRun(['push', 'origin', 'HEAD:refs/heads/' + target], repo);
      const policy = f.state.contracts!.policies.get('policy:1')!;
      Object.assign(policy.body.repo, { baseBranch: 'feature/checkout', mergeTarget: target });
      Object.assign(policy.ref, { digest: canonicalDigest(policy.body) });
      const input = { ...inputFor(repo, f.deliveryCommit), mergeTarget: target };
      const result = await runMergeGate(fakeKanban(f.recorder), f.state, f.dTask, input, captureGit(f.recorder), async () => true, false);
      expect(result).toBe('merged');
      expect(f.recorder.stages.map(s => s.stage)).toEqual(['intent', 'remote-verified', 'workspace-synced']);
      expect(f.recorder.completed).toEqual([]);
      expect(f.recorder.calls.filter(call => call[0] === 'push')).toEqual([]);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  it('does not push when the approved policy does not require it', async () => {
    const f = await fixture({ pushRequired: false });
    try {
      const result = await runMergeGate(fakeKanban(f.recorder), f.state, f.dTask, inputFor(realpathSync(f.repoDir), f.deliveryCommit), captureGit(f.recorder));
      expect(result).toBe('merged');
      expect(f.recorder.completed).toEqual(['ch_checkout']);
      expect(f.recorder.calls.some(call => call[0] === 'push')).toBe(false);
      expect(f.recorder.stages.map(stage => stage.stage)).toEqual(['intent', 'workspace-synced']);
      const refreshed = { ...f.state, events: (await fakeKanban(f.recorder).snapshot()).events };
      await runMergeGate(fakeKanban(f.recorder), refreshed, f.dTask, inputFor(realpathSync(f.repoDir), f.deliveryCommit), captureGit(f.recorder));
      expect(f.recorder.stages.map(stage => stage.stage)).toEqual(['intent', 'workspace-synced']);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  it('fails closed when the approved policy is unavailable', async () => {
    const f = await fixture();
    try {
      const state = { ...f.state, contracts: undefined };
      const result = await runMergeGate(fakeKanban(f.recorder), state, f.dTask, inputFor(realpathSync(f.repoDir), f.deliveryCommit), captureGit(f.recorder));
      expect(result).toBe('failed');
      expect(f.recorder.completed).toEqual([]);
      expect(f.recorder.calls.some(call => call[0] === 'push')).toBe(false);
      expect(f.recorder.comments.join('\n')).toContain('approved delivery policy is unavailable');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  it('does not push unrelated commits added after the accepted delivery', async () => {
    const f = await fixture();
    try {
      writeFileSync(join(f.repoDir, 'later.txt'), 'later\n');
      realGitRun(['add', 'later.txt'], f.repoDir);
      realGitRun(['commit', '-m', 'later change'], f.repoDir);
      const result = await runMergeGate(fakeKanban(f.recorder), f.state, f.dTask, inputFor(realpathSync(f.repoDir), f.deliveryCommit), captureGit(f.recorder));
      expect(result).toBe('failed');
      expect(f.recorder.completed).toEqual([]);
      expect(f.recorder.calls.some(call => call[0] === 'push')).toBe(false);
      expect(f.recorder.comments.join('\n')).toContain('target branch moved beyond the accepted delivery');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  it('does not push when the remote target commit is unavailable locally', async () => {
    const f = await fixture();
    try {
      const git: GitRun = (args, cwd) => {
        if (args[0] === 'ls-remote') return `${'a'.repeat(40)}\trefs/heads/feature/checkout`;
        return realGitRun(args, cwd);
      };
      const result = await runMergeGate(fakeKanban(f.recorder), f.state, f.dTask, inputFor(realpathSync(f.repoDir), f.deliveryCommit), captureGit(f.recorder, git));
      expect(result).toBe('failed');
      expect(f.recorder.calls.some(call => call[0] === 'push')).toBe(false);
      expect(f.recorder.comments.join('\n')).toContain('remote target commit is unavailable locally');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  it('lands the delivery on the target branch without merging anything', async () => {
    const f = await fixture();
    try {
      const result = await runMergeGate(fakeKanban(f.recorder), f.state, f.dTask, inputFor(realpathSync(f.repoDir), f.deliveryCommit), captureGit(f.recorder));

      expect(result).toBe('merged');
      expect(f.recorder.comments.join('\n')).toMatch(/\[merge-done\] delivery verified at origin/);
      // No merge, no temporary worktree, no branch deletion: the only write is the push.
      const verbs = f.recorder.calls.map(call => call[0]);
      expect(verbs).not.toContain('merge');
      expect(verbs).not.toContain('worktree');
      expect(verbs).not.toContain('branch');
      expect(verbs.filter(verb => verb === 'push')).toHaveLength(1);
      expect(f.recorder.stages.map(stage => stage.stage)).toEqual(['intent', 'remote-verified']);
      expect(f.recorder.completed).toEqual(['ch_checkout']);
      // The remote carries the delivered commit and no merge commit was produced.
      const remoteSha = realGitRun(['ls-remote', '--heads', f.originDir, 'refs/heads/feature/checkout'], f.repoDir).split(/\s+/)[0];
      expect(remoteSha).toBe(f.deliveryCommit);
      expect(realGitRun(['log', '--merges', '--oneline', 'feature/checkout'], f.repoDir)).toBe('');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  it('is idempotent: a repeated closeout pushes nothing and still lands the delivery', async () => {
    const f = await fixture();
    try {
      const repoDir = realpathSync(f.repoDir);
      const first = await runMergeGate(fakeKanban(f.recorder), f.state, f.dTask, inputFor(repoDir, f.deliveryCommit), captureGit(f.recorder));
      expect(first).toBe('merged');
      const pushesAfterFirst = f.recorder.calls.filter(call => call[0] === 'push').length;

      const refreshed = { ...f.state, events: (await fakeKanban(f.recorder).snapshot()).events };
      const second = await runMergeGate(fakeKanban(f.recorder), refreshed, f.dTask, inputFor(repoDir, f.deliveryCommit), captureGit(f.recorder));
      expect(second).toBe('merged');
      expect(f.recorder.calls.filter(call => call[0] === 'push')).toHaveLength(pushesAfterFirst);
      expect(f.recorder.stages.map(stage => stage.stage)).toEqual(['intent', 'remote-verified']);
      expect(f.recorder.completed).toEqual(['ch_checkout', 'ch_checkout']);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  it('fails closed when the delivered commit is not contained in the target branch', async () => {
    const f = await fixture({ commitOnBranch: false });
    try {
      const result = await runMergeGate(fakeKanban(f.recorder), f.state, f.dTask, inputFor(realpathSync(f.repoDir), f.sideCommit), captureGit(f.recorder));

      expect(result).toBe('failed');
      expect(f.recorder.completed).toEqual([]);
      expect(f.recorder.stages).toEqual([]);
      expect(f.recorder.comments.join('\n')).toMatch(/not contained in refs\/heads\/feature\/checkout/);
      expect(f.recorder.calls.map(call => call[0])).not.toContain('push');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  it('fails closed when the delivery has no anchor bound to the approved repository', async () => {
    const f = await fixture();
    try {
      const state = { ...f.state, runtime: { deliveryAnchors: new Map() } } as unknown as BoardState;
      const result = await runMergeGate(fakeKanban(f.recorder), state, f.dTask, inputFor(realpathSync(f.repoDir), f.deliveryCommit), captureGit(f.recorder));

      expect(result).toBe('failed');
      expect(f.recorder.completed).toEqual([]);
      expect(f.recorder.comments.join('\n')).toMatch(/no delivery anchor binding this delivery/);
      expect(f.recorder.calls.map(call => call[0])).not.toContain('push');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  it('reports the failure and keeps the delivery accepted when the remote is unreachable', async () => {
    const f = await fixture();
    try {
      const repoDir = realpathSync(f.repoDir);
      realGitRun(['remote', 'set-url', 'origin', join(f.root, 'missing-origin.git')], f.repoDir);
      const result = await runMergeGate(fakeKanban(f.recorder), f.state, f.dTask, inputFor(repoDir, f.deliveryCommit), captureGit(f.recorder));

      expect(result).toBe('failed');
      expect(f.recorder.completed).toEqual([]);
      expect(f.recorder.comments.join('\n')).toMatch(/origin does not expose refs\/heads\/feature\/checkout|checkout-bound closeout failed/);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
});
