import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KanbanService } from '../../src/domain/kanban-service.js';
import type { BoardState, KanbanEvent, Task } from '../../src/domain/types.js';
import { emptyRuntimeIndex } from '../../src/domain/runtime-execution.js';
import { isAlreadyMerged, mergeDAfterReview, reconcilePendingMerges, resolveMergeInput } from '../../src/dispatcher/merge-gate.js';
import type { GitRun } from '../../src/dispatcher/merge-git.js';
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
  const runtime = emptyRuntimeIndex();
  if (approvedRepo && typeof metadata['branch'] === 'string') {
    runtime.deliveryAnchors.set(d.id, {
      taskId: d.id, chainId: d.chainId, repoDir: approvedRepo,
      worktreeDir: typeof metadata['worktree_dir'] === 'string' ? metadata['worktree_dir'] : approvedRepo,
      branch: metadata['branch'],
    } as never);
  }
  return { chains, tasks: new Map([[d.id, d]]), specCards, handoffs: new Map([[d.id, { summary: 's', metadata, completedAt: 1 }]]), auditWarnings: new Map(), runtime, events: events as KanbanEvent[] };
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
  it('does not resolve a V2 branch solely from handoff metadata', () => {
    const repo = mkdtempSync(join(tmpdir(), 'merge-input-no-anchor-'));
    try {
      const d = dTask(`TARGET_REPO=${repo}`);
      const state = withApprovedPolicy(stateWith(d, { branch: 'feature/reported' }, [], repo), repo, 'feature/target');
      state.chains.set('ch_1', { ...state.chains.get('ch_1')!, executionContractVersion: 2 });
      state.runtime.deliveryAnchors.clear();
      expect(resolveMergeInput(d, state)).toBeNull();
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it('parses repo, target, feature branch, and optional D worktree metadata', () => {
    const repo = mkdtempSync(join(tmpdir(), 'merge-input-'));
    try {
      const d = dTask(`TARGET_REPO=${repo}\nTARGET_BRANCH=main`);
      const state = withApprovedPolicy(stateWith(d, { branch: 'feat/abc', worktree_dir: '/work/feature' }, [], repo), repo, 'main');
      state.chains.set('ch_1', { ...state.chains.get('ch_1')!, executionContractVersion: 2 });
      expect(resolveMergeInput(d, state)).toEqual({
        repoDir: realpathSync(repo), targetBranch: 'main', featureBranch: 'feat/abc', greenfield: false, worktreeDir: '/work/feature',
      });
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it('prefers spec card targetBranch and rejects invalid branch metadata', () => {
    const repo = mkdtempSync(join(tmpdir(), 'merge-input-card-'));
    try {
      const d = dTask(`TARGET_REPO=${repo}\nTARGET_BRANCH=body-main`);
      const state = withApprovedPolicy(stateWith(d, { branch: 'feat/change' }, [], repo), repo, 'release/stable');
      state.chains.set('ch_1', { ...state.chains.get('ch_1')!, executionContractVersion: 2 });
      state.chains.set('ch_1', { ...state.chains.get('ch_1')!, specCardId: 'sc_1' });
      state.specCards.set('sc_1', {
        id: 'sc_1', chainId: 'ch_1', status: 'approved',
        sections: { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' },
        attachments: [{ name: 'approved repository', kind: 'file-prefetch', ref: repo }], targetBranch: 'release/stable', rawDialogueRef: null, approvedAt: 1, approvedBy: 'human',
      });
      expect(resolveMergeInput(d, state)?.targetBranch).toBe('release/stable');
      const unsafe = withApprovedPolicy(stateWith(d, { branch: '--upload-pack=/tmp/x' }, [], repo), repo, 'release/stable');
      unsafe.chains.set('ch_1', { ...unsafe.chains.get('ch_1')!, executionContractVersion: 2 });
      expect(resolveMergeInput(d, unsafe)).toBeNull();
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
      expect(resolveMergeInput(d, state)?.greenfield).toBe(true);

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
      expect(resolveMergeInput(claimed, claimedState)?.greenfield).toBe(false);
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
      expect(resolveMergeInput(d, state)?.targetBranch).toBe('policy-main');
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
      expect(resolveMergeInput(d, state)).toBeNull();

      // A chain without an approved policy has no branch authority at all:
      // the body marker is model-authored text and never becomes a fallback.
      const legacy = stateWith(d, { branch: 'feat/abc' }, [], repo);
      expect(resolveMergeInput(d, legacy)).toBeNull();
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it('refuses a merge input that points at a repo the SpecCard did not approve', () => {
    const approved = mkdtempSync(join(tmpdir(), 'merge-approved-'));
    const foreign = mkdtempSync(join(tmpdir(), 'merge-foreign-'));
    try {
      execFileSync('git', ['-C', approved, 'init', '-q']);
      execFileSync('git', ['-C', foreign, 'init', '-q']);
      const d = dTask(`TARGET_REPO=${foreign}\nTARGET_BRANCH=main`);
      const state = stateWith(d, { branch: 'feat/attacker', worktree_dir: foreign }, [], approved);
      // 已批准仓库与 D 卡正文指向的仓库不一致时，合入输入不可解析。
      expect(resolveMergeInput(d, state)).toBeNull();
    } finally { rmSync(approved, { recursive: true, force: true }); rmSync(foreign, { recursive: true, force: true }); }
  });
});

describe('isAlreadyMerged', () => {
  it('checks origin/<target> ancestry; local target ancestry is not enough', () => {
    const calls: string[][] = [];
    const git: GitRun = (args) => { calls.push(args); if (args[3] === 'origin/main') return ''; throw new Error('not merged'); };
    expect(isAlreadyMerged('/repo', 'main', 'feat/a', git)).toBe(true);
    expect(calls[0]).toEqual(['merge-base', '--is-ancestor', 'feat/a', 'origin/main']);
    const localOnly: GitRun = (args) => { if (args[3] === 'origin/main') throw new Error('not pushed'); return ''; };
    expect(isAlreadyMerged('/repo', 'main', 'feat/a', localOnly)).toBe(false);
  });
});

describe('reconcilePendingMerges', () => {
  it('returns awaiting chains for reminders and does not execute Git or alter state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'merge-reconcile-'));
    try {
      const d = dTask('TARGET_REPO=/missing\nTARGET_BRANCH=main');
      const state = stateWith(d, { branch: 'feat/a' }, []);
      const kanban = { comment: async () => { throw new Error('startup must not merge or comment'); } } as unknown as KanbanService;
      const ids = await reconcilePendingMerges(kanban, state, join(dir, 'dispatcher.log'));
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
      const ids = await reconcilePendingMerges({} as KanbanService, state, join(dir, 'dispatcher.log'));
      expect(ids).toEqual([]);
      expect(state.chains.get('ch_1')?.status).toBe('completed');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
