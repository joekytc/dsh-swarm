import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KanbanService } from '../../src/domain/kanban-service.js';
import type { BoardState, KanbanEvent, Task } from '../../src/domain/types.js';
import { emptyRuntimeIndex } from '../../src/domain/runtime-execution.js';
import { isAlreadyMerged, mergeDAfterReview, reconcilePendingMerges, resolveMergeInput, type GitRun } from '../../src/dispatcher/merge-gate.js';
import { emptyContractIndex } from '../../src/domain/contract-projection.js';
import { canonicalDigest, type PolicyBody } from '../../src/domain/execution-contract.js';

function dTask(body: string): Task {
  return { id: 't_d', chainId: 'ch_1', title: 'd', body, assignee: 'd', status: 'done', mode: 'execute', priority: 1, parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [], sessionId: 'kbn-t_d', reworkOfTaskId: null, resumeSessionId: null, reviewAttempt: 0, reviewStatus: 'not-required' };
}

function stateWith(d: Task, metadata: Record<string, unknown>, events: Array<{ taskId: string | null; kind: string; payload: Record<string, unknown>; author?: string }>, approvedRepo?: string): BoardState {
  const chains = new Map([['ch_1', { id: 'ch_1', title: 'c', status: 'awaiting-merge-confirm' as const, rootTaskId: null, specCardId: approvedRepo ? 'sc_1' : null, ownerSessionId: 's', workspaceDir: null, createdAt: 1 }]]);
  const specCards = approvedRepo ? new Map([['sc_1', {
    id: 'sc_1', chainId: 'ch_1', status: 'approved' as const,
    sections: { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' },
    attachments: [{ name: 'approved repository', kind: 'file-prefetch' as const, ref: approvedRepo }],
    targetBranch: null, rawDialogueRef: null, approvedAt: 1, approvedBy: 'human',
  }]]) : new Map();
  return { chains, tasks: new Map([[d.id, d]]), specCards, handoffs: new Map([[d.id, { summary: 's', metadata, completedAt: 1 }]]), auditWarnings: new Map(), runtime: emptyRuntimeIndex(), events: events as KanbanEvent[] };
}

/** Give a v2 chain its approved policy branch (the only target-branch authority). */
function withApprovedPolicy(state: BoardState, repoDir: string, targetBranch: string): BoardState {
  const policyBody: PolicyBody = {
    repo: { repoDir, commonGitDir: null, baselineSha: null, targetBranch },
    targets: [], runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
    verificationRequirements: [], exactFiles: [], gaps: [], featurePushRequired: false,
  };
  const policyRef = { id: 'policy-a', revision: 1, digest: canonicalDigest(policyBody) };
  state.contracts = {
    ...emptyContractIndex(),
    policies: new Map([['policy-a:1', {
      ref: policyRef, body: policyBody, previous: null, sourceRefs: [],
    }]]),
    active: new Map([['ch_1', { policyRef, planRef: null }]]),
  };
  return state;
}

describe('resolveMergeInput', () => {
  it('parses repo, target, feature branch, and optional D worktree metadata', () => {
    const repo = mkdtempSync(join(tmpdir(), 'merge-input-'));
    try {
      const d = dTask(`TARGET_REPO=${repo}\nTARGET_BRANCH=main`);
      const state = stateWith(d, { branch: 'feat/abc', worktree_dir: '/work/feature' }, [], repo);
      expect(resolveMergeInput(d, state, '/fallback')).toEqual({
        repoDir: realpathSync(repo), targetBranch: 'main', featureBranch: 'feat/abc', greenfield: false, worktreeDir: '/work/feature',
      });
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it('prefers spec card targetBranch and rejects invalid branch metadata', () => {
    const repo = mkdtempSync(join(tmpdir(), 'merge-input-card-'));
    try {
      const d = dTask(`TARGET_REPO=${repo}\nTARGET_BRANCH=body-main`);
      const state = stateWith(d, { branch: 'feat/change' }, [], repo);
      state.chains.set('ch_1', { ...state.chains.get('ch_1')!, specCardId: 'sc_1' });
      state.specCards.set('sc_1', {
        id: 'sc_1', chainId: 'ch_1', status: 'approved',
        sections: { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' },
        attachments: [{ name: 'approved repository', kind: 'file-prefetch', ref: repo }], targetBranch: 'release/stable', rawDialogueRef: null, approvedAt: 1, approvedBy: 'human',
      });
      expect(resolveMergeInput(d, state, '/fallback')?.targetBranch).toBe('release/stable');
      expect(resolveMergeInput(d, stateWith(d, { branch: '--upload-pack=/tmp/x' }, [], repo), '/fallback')).toBeNull();
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it('takes greenfield from the approved spec card fact instead of the D body marker', () => {
    const repo = mkdtempSync(join(tmpdir(), 'merge-input-greenfield-'));
    try {
      // The D body marker is model-authored text; the approved spec card fact is
      // the only greenfield authority for a v2 chain. A v1 chain keeps the legacy
      // body-marker behavior (the legacy role instruction still writes it).
      const d = dTask(`TARGET_REPO=${repo}\nTARGET_BRANCH=main`);
      const state = withApprovedPolicy(stateWith(d, { branch: 'feat/abc' }, [], repo), repo, 'main');
      state.chains.set('ch_1', { ...state.chains.get('ch_1')!, specCardId: 'sc_1', executionContractVersion: 2 });
      state.specCards.set('sc_1', {
        id: 'sc_1', chainId: 'ch_1', status: 'approved',
        sections: { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' },
        attachments: [{ name: 'approved repository', kind: 'file-prefetch', ref: repo }],
        targetBranch: null, greenfield: true, rawDialogueRef: null, approvedAt: 1, approvedBy: 'human',
      });
      expect(resolveMergeInput(d, state, '/fallback')?.greenfield).toBe(true);

      // A body marker without the approved fact must not create a greenfield merge.
      const claimed = dTask(`TARGET_REPO=${repo}\nTARGET_BRANCH=main\nGREENFIELD=1`);
      const claimedState = withApprovedPolicy(stateWith(claimed, { branch: 'feat/abc' }, [], repo), repo, 'main');
      claimedState.chains.set('ch_1', { ...claimedState.chains.get('ch_1')!, specCardId: 'sc_1', executionContractVersion: 2 });
      claimedState.specCards.set('sc_1', {
        id: 'sc_1', chainId: 'ch_1', status: 'approved',
        sections: { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' },
        attachments: [{ name: 'approved repository', kind: 'file-prefetch', ref: repo }],
        targetBranch: null, greenfield: false, rawDialogueRef: null, approvedAt: 1, approvedBy: 'human',
      });
      expect(resolveMergeInput(claimed, claimedState, '/fallback')?.greenfield).toBe(false);
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it('takes the v2 target branch from the approved policy instead of the spec card field', () => {
    const repo = mkdtempSync(join(tmpdir(), 'merge-input-v2-branch-'));
    try {
      const d = dTask(`TARGET_REPO=${repo}\nTARGET_BRANCH=body-main`);
      const state = stateWith(d, { branch: 'feat/abc' }, [], repo);
      state.chains.set('ch_1', { ...state.chains.get('ch_1')!, specCardId: 'sc_1', executionContractVersion: 2 });
      state.specCards.set('sc_1', {
        id: 'sc_1', chainId: 'ch_1', status: 'approved',
        sections: { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' },
        attachments: [{ name: 'approved repository', kind: 'file-prefetch', ref: repo }],
        targetBranch: 'drifted-branch', rawDialogueRef: null, approvedAt: 1, approvedBy: 'human',
      });
      const policyBody: PolicyBody = {
        repo: { repoDir: repo, commonGitDir: null, baselineSha: null, targetBranch: 'policy-main' },
        targets: [], runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
        verificationRequirements: [], exactFiles: [], gaps: [], featurePushRequired: false,
      };
      state.contracts = {
        ...emptyContractIndex(),
        policies: new Map([['policy-a:1', {
          ref: { id: 'policy-a', revision: 1, digest: canonicalDigest(policyBody) },
          body: policyBody, previous: null, sourceRefs: [],
        }]]),
        active: new Map([['ch_1', { policyRef: { id: 'policy-a', revision: 1, digest: canonicalDigest(policyBody) }, planRef: null }]]),
      };
      expect(resolveMergeInput(d, state, '/fallback')?.targetBranch).toBe('policy-main');
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it('refuses to resolve a v2 merge input when the approved policy branch is unavailable', () => {
    const repo = mkdtempSync(join(tmpdir(), 'merge-input-v2-missing-policy-'));
    try {
      // A v2 chain has exactly one branch authority: the approved policy. When
      // that authority is unavailable, the model-authored body marker must not
      // become a fallback — the merge input simply cannot be resolved.
      const d = dTask(`TARGET_REPO=${repo}\nTARGET_BRANCH=body-main`);
      const state = stateWith(d, { branch: 'feat/abc' }, [], repo);
      state.chains.set('ch_1', { ...state.chains.get('ch_1')!, executionContractVersion: 2 });
      expect(resolveMergeInput(d, state, '/fallback')).toBeNull();

      // The v1 chain keeps the body-marker fallback.
      const legacy = stateWith(d, { branch: 'feat/abc' }, [], repo);
      expect(resolveMergeInput(d, legacy, '/fallback')?.targetBranch).toBe('body-main');
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it('refuses merge when body and worktree agree on a second Git repo not approved by the SpecCard', async () => {
    const approved = mkdtempSync(join(tmpdir(), 'merge-approved-'));
    const foreign = mkdtempSync(join(tmpdir(), 'merge-foreign-'));
    try {
      execFileSync('git', ['-C', approved, 'init', '-q']);
      execFileSync('git', ['-C', foreign, 'init', '-q']);
      const d = dTask(`TARGET_REPO=${foreign}\nTARGET_BRANCH=main`);
      const state = stateWith(d, { branch: 'feat/attacker', worktree_dir: foreign }, [], approved);
      expect(resolveMergeInput(d, state, '/fallback')).toBeNull();
      const comments: string[] = [];
      const kanban = {
        snapshot: async () => state,
        comment: async (_taskId: string, body: string) => { comments.push(body); },
      } as unknown as KanbanService;
      const mergeAttempt = vi.fn(async () => 'merged' as const);
      const result = await mergeDAfterReview(kanban, 'ch_1', '/fallback', mergeAttempt as never);
      expect(result).toBe('failed');
      expect(mergeAttempt).not.toHaveBeenCalled();
      expect(comments[0]).toMatch(/approved|TARGET_REPO|repair/i);
    } finally { rmSync(approved, { recursive: true, force: true }); rmSync(foreign, { recursive: true, force: true }); }
  });
});

describe('isAlreadyMerged', () => {
  it('trusts a system [merge-done] marker without invoking Git', () => {
    const d = dTask('');
    const state = stateWith(d, { branch: 'feat/a' }, [{ taskId: d.id, kind: 'task/commented', author: 'system', payload: { body: '[merge-done] verified' } }]);
    const git: GitRun = () => { throw new Error('must not call Git'); };
    expect(isAlreadyMerged(state, d.id, '/repo', 'main', 'feat/a', git)).toBe(true);
  });

  it('checks origin/<target> ancestry; local target ancestry is not enough', () => {
    const d = dTask('');
    const state = stateWith(d, { branch: 'feat/a' }, []);
    const calls: string[][] = [];
    const git: GitRun = (args) => { calls.push(args); if (args[3] === 'origin/main') return ''; throw new Error('not merged'); };
    expect(isAlreadyMerged(state, d.id, '/repo', 'main', 'feat/a', git)).toBe(true);
    expect(calls[0]).toEqual(['merge-base', '--is-ancestor', 'feat/a', 'origin/main']);
    const localOnly: GitRun = (args) => { if (args[3] === 'origin/main') throw new Error('not pushed'); return ''; };
    expect(isAlreadyMerged(state, d.id, '/repo', 'main', 'feat/a', localOnly)).toBe(false);
  });

  it('ignores a [merge-done] marker authored by a role', () => {
    const d = dTask('');
    const state = stateWith(d, { branch: 'feat/a' }, [{ taskId: d.id, kind: 'task/commented', author: 'd', payload: { body: '[merge-done] fake' } }]);
    expect(isAlreadyMerged(state, d.id, '/repo', 'main', 'feat/a', () => { throw new Error('not merged'); })).toBe(false);
  });
});

describe('reconcilePendingMerges', () => {
  it('returns awaiting chains for reminders and does not execute Git or alter state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'merge-reconcile-'));
    try {
      const d = dTask('TARGET_REPO=/missing\nTARGET_BRANCH=main');
      const state = stateWith(d, { branch: 'feat/a' }, []);
      const kanban = { comment: async () => { throw new Error('startup must not merge or comment'); } } as unknown as KanbanService;
      const ids = await reconcilePendingMerges(kanban, state, '/fallback', join(dir, 'dispatcher.log'));
      expect(ids).toEqual(['ch_1']);
      expect(state.chains.get('ch_1')?.status).toBe('awaiting-merge-confirm');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('does not auto-merge completed legacy chains with no merge trace', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'merge-reconcile-legacy-'));
    try {
      const d = dTask('TARGET_REPO=/missing\nTARGET_BRANCH=main');
      const state = stateWith(d, { branch: 'feat/a' }, []);
      state.chains.set('ch_1', { ...state.chains.get('ch_1')!, status: 'completed' });
      const ids = await reconcilePendingMerges({} as KanbanService, state, '/fallback', join(dir, 'dispatcher.log'));
      expect(ids).toEqual([]);
      expect(state.chains.get('ch_1')?.status).toBe('completed');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
