import { describe, expect, it, vi } from 'vitest';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { KanbanService } from '../../src/domain/kanban-service.js';
import type { BoardState, Task } from '../../src/domain/types.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { resolveMergeInput, runMergeGate } from '../../src/dispatcher/merge-gate.js';
import * as mergeGate from '../../src/dispatcher/merge-gate.js';
import { closeoutAuditProof } from '../../src/dispatcher/merge-proof.js';
import type { GitRun } from '../../src/dispatcher/merge-git.js';

vi.mock('../../src/domain/w3-parent-selection.js', () => ({ selectFinalDParent: (state: BoardState) => ({ ok: true, finalD: state.tasks.get('t_d') }) }));

// The merge runner may request a temporary checkout; keep all Git writes simulated.
vi.mock('node:fs', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs')>(),
  mkdtempSync: () => '/nonexistent/dsh-swarm-merge-gate-test',
}));

const repoDir = realpathSync(process.cwd());
const deliveryDir = join(repoDir, 'tests');
const deliveryCommit = 'a'.repeat(40);
const oldCommit = 'b'.repeat(40);
const chainId = 'ch_deliver';
const taskId = 't_d';

type Recorder = { calls: string[][]; comments: string[]; stages: string[]; completed: string[] };

function fixture(options: { mergeTarget?: string | null; legacy?: boolean; missingCommit?: boolean; branch?: string; checkout?: boolean } = {}) {
  const branch = options.branch ?? 'feature/checkout';
  const worktreeDir = options.legacy || options.checkout ? repoDir : deliveryDir;
  const repo = {
    repoDir, commonGitDir: null, baselineSha: oldCommit, targetBranch: branch,
    ...(!options.legacy ? { baseBranch: 'master', mergeTarget: options.mergeTarget } : {}),
  };
  const policyBody = { repo, featurePushRequired: options.mergeTarget === null ? false : !options.legacy,
    targets: [{ id: 'goal', text: 'Deliver the requested change', mandatory: true }], runnerConstraints: [],
    dependencyGrants: [], environmentEffects: [], verificationRequirements: [{ targetId: 'goal', layer: 'unit', method: 'automated', gapId: null }],
    exactFiles: [], gaps: [] };
  const policyRef = { id: 'policy', revision: 1, digest: canonicalDigest(policyBody) };
  const dTask = {
    id: taskId, chainId, title: 'D', body: 'TARGET_REPO=' + repoDir + '\nTARGET_BRANCH=' + branch,
    assignee: 'd', status: 'done', mode: 'execute', priority: 1, parents: [], children: [],
    createdBy: 'v', attempts: 1, heartbeats: [], sessionId: 'kbn-t_d', reworkOfTaskId: null,
    resumeSessionId: null, reviewAttempt: 0, reviewStatus: 'not-required',
  } as Task;
  const state = {
    chains: new Map([[chainId, { id: chainId, specCardId: 'sc_1', executionContractVersion: 2, status: 'awaiting-merge-confirm' }]]),
    specCards: new Map([['sc_1', { id: 'sc_1', chainId, status: 'approved', attachments: [{ kind: 'file-prefetch', ref: repoDir }] }]]),
    handoffs: new Map([[taskId, { metadata: { branch, worktree_dir: worktreeDir, ...(!options.missingCommit ? { commit_hash: deliveryCommit } : {}) } }]]),
    contracts: {
      active: new Map([[chainId, { policyRef, planRef: null }]]),
      policies: new Map([['policy:1', { ref: policyRef, body: policyBody }]]),
    },
    runtime: { deliveryAnchors: new Map([[taskId, { taskId, chainId, repoDir, worktreeDir, branch }]]), attempts: new Map() },
    events: [],
  } as unknown as BoardState;
  const recorder: Recorder = { calls: [], comments: [], stages: [], completed: [] };
  const kanban = {
    comment: async (_id: string, body: string) => { recorder.comments.push(body); },
    recordCloseoutStage: async (_chain: string, _id: string, stage: string) => { recorder.stages.push(stage); },
    completeChainMerge: async (id: string) => { recorder.completed.push(id); },
    snapshot: async () => ({ ...state, events: state.events, runtime: state.runtime }),
  } as unknown as KanbanService;
  const git: GitRun = (args) => {
    recorder.calls.push([...args]);
    if (args[0] === 'check-ref-format') return args[2] ?? '';
    if (args[0] === 'rev-parse' && args[1] === '--verify' && args[2] === 'HEAD^{commit}') return deliveryCommit;
    if (args[0] === 'branch' && args[1] === '--show-current') return branch;
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return repoDir;
    if (args[0] === 'rev-parse' && args[1] === '--git-common-dir') return repoDir;
    if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return branch;
    if (args[0] === 'remote') return 'fixture-origin';
    if (args[0] === 'ls-remote') return oldCommit + '\trefs/heads/release/stable';
    if (args[0] === 'rev-parse' && args[1] === 'refs/heads/feature/checkout^{commit}') return deliveryCommit;
    if (args[0] === 'rev-parse' && args[1] === 'refs/heads/release/stable') return oldCommit;
    if (args[0] === 'rev-parse' && args[1] === 'refs/heads/main^{commit}') return deliveryCommit;
    if (args[0] === 'worktree' && args[1] === 'list') return 'worktree ' + repoDir + '\nbranch refs/heads/release/stable\n\nworktree ' + worktreeDir + '\nbranch refs/heads/' + branch + '\n';
    if (args[0] === 'merge-base' && args[2] === deliveryCommit && args[3] === 'origin/release/stable') throw new Error('not yet merged');
    if (args[0] === 'merge' && args[1] === '--no-ff') throw new Error('simulated stop before merge');
    return '';
  };
  return { state, dTask, recorder, kanban, git };
}

function resolved(f: ReturnType<typeof fixture>) {
  const input = resolveMergeInput(f.dTask, f.state);
  expect(input).not.toBeNull();
  if (!input) throw new Error('production merge input was not resolved');
  return input;
}

describe('deliver-only audit proof', () => {
  it('builds an audit proof without consulting origin when mergeTarget is null', () => {
    const f = fixture({ mergeTarget: null });
    const w3 = { id: 'w3', chainId, assignee: 'w', mode: 'kb', status: 'done', parents: [taskId] };
    f.state.tasks = new Map([[taskId, f.dTask], ['w3', w3 as Task]]);
    f.state.contracts!.publications = new Map([['w3', { phase: 'w3' } as never]]);
    f.state.contracts!.reviews = new Map([['dt', { reasonKind: 'accepted', target: { kind: 'delivery', taskId } } as never]]);
    expect(closeoutAuditProof(f.state, chainId)).toMatchObject({ taskId, binding: { targetBranch: 'feature/checkout', featureBranch: 'feature/checkout' } });
    expect(closeoutAuditProof(f.state, chainId)?.binding).not.toHaveProperty('mergeTarget');
  });
});

describe('merge gate branch semantics', () => {
  it('blocks an explicit protected merge target in checkout-bound closeout before push', async () => {
    const f = fixture({ mergeTarget: 'main', checkout: true });
    expect(await runMergeGate(f.kanban, f.state, f.dTask, resolved(f), f.git)).toBe('failed');
    expect(f.recorder.comments.join(' ')).toContain('protected merge target requires a supported review-based merge path');
    expect(f.recorder.calls.filter(args => args[0] === 'push')).toEqual([]);
  });

  it('allows explicit main delivery with a non-protected merge target to reach checkout-bound closeout', async () => {
    const f = fixture({ branch: 'main', mergeTarget: 'release/stable', checkout: true });
    const input = resolved(f);
    expect(await runMergeGate(f.kanban, f.state, f.dTask, input, f.git)).toBe('merged');
    expect(f.recorder.comments.join(' ')).not.toContain('protected target branch');
    expect(f.recorder.completed).toEqual([chainId]);
    expect(f.recorder.stages).toEqual(['intent', 'remote-verified']);
    expect(f.recorder.calls).toContainEqual(['remote', 'get-url', 'origin']);
  });

  it('retains the legacy protected target branch diagnostic', async () => {
    const f = fixture({ legacy: true, branch: 'main' });
    expect(await runMergeGate(f.kanban, f.state, f.dTask, resolved(f), f.git)).toBe('failed');
    expect(f.recorder.comments.join(' ')).toContain('protected target branch requires a supported review-based merge path');
    expect(f.recorder.calls.filter(args => args[0] === 'push')).toEqual([]);
  });

  it('2 legacy targetBranch only preserves checkout-bound closeout', async () => {
    const f = fixture({ legacy: true });
    const input = resolved(f);
    expect(input.targetBranch).toBe('feature/checkout');
    expect(input.featureBranch).toBe('feature/checkout');
    expect(await runMergeGate(f.kanban, f.state, f.dTask, input, f.git)).toBe('merged');
    expect(f.recorder.completed).toEqual([chainId]);
    expect(f.recorder.stages).toEqual(['intent', 'workspace-synced']);
    expect(f.recorder.calls.filter(args => args[0] === 'merge' || args[0] === 'push')).toEqual([]);
  });

  it('rejects conflicting approved base or merge markers before closeout', () => {
    const f = fixture({ mergeTarget: null });
    f.dTask.body += '\nBASE_BRANCH=other/base\nMERGE_TARGET=release';
    expect(resolveMergeInput(f.dTask, f.state)).toBeNull();
    f.dTask.body = 'TARGET_REPO=' + repoDir + '\nTARGET_BRANCH=feature/checkout\nBASE_BRANCH=master\nMERGE_TARGET=none';
    expect(resolveMergeInput(f.dTask, f.state)).not.toBeNull();
  });

  it('reports the conflicting marker and approved value, then completes after correction', async () => {
    const f = fixture({ mergeTarget: null });
    f.dTask.body += '\nBASE_BRANCH=wrong/base';
    const detailed = (mergeGate as unknown as { resolveMergeInputDetailed?: (task: Task, state: BoardState) => { problem?: string } }).resolveMergeInputDetailed;
    expect(detailed).toBeTypeOf('function');
    const result = detailed!(f.dTask, f.state);
    expect(result.problem).toMatch(/BASE_BRANCH/);
    expect(result.problem).toContain('master');
    expect(result.problem).toContain('wrong/base');
    expect(result.problem).toMatch(/correct|repair|retry/i);
    f.dTask.body = 'TARGET_REPO=' + repoDir + '\nTARGET_BRANCH=feature/checkout\nBASE_BRANCH=master\nMERGE_TARGET=none';
    expect(await runMergeGate(f.kanban, f.state, f.dTask, resolved(f), f.git, async () => true)).toBe('merged');
    expect(f.recorder.completed).toEqual([chainId]);
  });

  it.each([undefined, 'release/wrong'])('rejects a drifted merge target %s and completes after restoring the approved value', async incorrect => {
    const f = fixture({ mergeTarget: null });
    const input = resolved(f);
    expect(await runMergeGate(f.kanban, f.state, f.dTask, { ...input, mergeTarget: incorrect } as typeof input, f.git, async () => true)).toBe('failed');
    expect(f.recorder.comments.join(' ')).toContain('merge-target-drift');
    expect(f.recorder.comments.join(' ')).toMatch(/approved.*restore.*retry/i);
    expect(f.recorder.completed).toEqual([]);
    expect(f.recorder.calls.filter(args => ['merge', 'push', 'remote', 'ls-remote'].includes(args[0]!))).toEqual([]);
    expect(await runMergeGate(f.kanban, f.state, f.dTask, input, f.git, async () => true)).toBe('merged');
    expect(f.recorder.completed).toEqual([chainId]);
  });

  it('6 deliver-only with complete evidence closes without merge or push', async () => {
    const f = fixture({ mergeTarget: null });
    const input = resolved(f);
    expect(await runMergeGate(f.kanban, f.state, f.dTask, input, f.git, async () => true)).toBe('merged');
    expect(f.recorder.completed).toEqual([chainId]);
    expect(f.recorder.calls.filter(args => args[0] === 'merge' || args[0] === 'push')).toEqual([]);
    expect(f.recorder.calls.filter(args => ['remote', 'ls-remote', 'merge', 'push'].includes(args[0]!))).toEqual([]);
    expect(f.recorder.calls.filter(args => args[0] === 'rev-parse' && args.some(arg => arg.startsWith('origin/')))).toEqual([]);
    expect(f.recorder.stages).toContain('workspace-synced');
  });

  it('7 deliver-only missing commit stays awaiting and explains how to recover', async () => {
    const f = fixture({ mergeTarget: null, missingCommit: true });
    const input = resolved(f);
    expect(await runMergeGate(f.kanban, f.state, f.dTask, input, f.git, async () => true)).toBe('failed');
    expect(f.state.chains.get(chainId)?.status).toBe('awaiting-merge-confirm');
    expect(f.recorder.completed).toEqual([]);
    expect(f.recorder.calls.filter(args => args[0] === 'merge' || args[0] === 'push')).toEqual([]);
    expect(f.recorder.comments.join(' ')).toMatch(/commit|delivery|交付|提交/i);
    expect(f.recorder.comments.join(' ')).toMatch(/repair|retry|provide|submit|补|提交|重试/i);
    const handoff = f.state.handoffs.get(taskId)!;
    f.state.handoffs.set(taskId, { ...handoff, metadata: { ...handoff.metadata, commit_hash: deliveryCommit } });
    expect(await runMergeGate(f.kanban, f.state, f.dTask, resolved(f), f.git, async () => true)).toBe('merged');
    expect(f.recorder.completed).toEqual([chainId]);
    expect(f.recorder.calls.filter(args => args[0] === 'merge' || args[0] === 'push')).toEqual([]);
  });

  it('8 distinct mergeTarget merges the delivered feature into the approved target', async () => {
    const f = fixture({ mergeTarget: 'release/stable' });
    const input = resolved(f);
    const outcome = await runMergeGate(f.kanban, f.state, f.dTask, input, f.git, async () => true);
    expect(input.featureBranch).toBe('feature/checkout');
    expect(input.targetBranch).toBe('feature/checkout');
    expect(input).toHaveProperty('mergeTarget', 'release/stable');
    expect(f.recorder.calls).toContainEqual(['merge', '--no-ff', deliveryCommit, '-m', '[AI-GEN] merge feature/checkout into release/stable after DT pass']);
    expect(outcome).toBe('failed'); // The injected Git boundary stops before any write.
    expect(f.recorder.completed).toEqual([]);
  });
});
