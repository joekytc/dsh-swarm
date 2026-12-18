import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { PlanningScanJournal } from '../../src/services/planning-scan-journal.js';
import { prepareDeliveryWorktree } from '../../src/services/delivery-worktree.js';
import { approvedPolicyAdmission, persistFixtureAcceptanceDecision } from '../helpers/v2-admission-fixture.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { closeoutBinding, resolveChainBranchSemantics } from '../../src/domain/contract-policy.js';
import { sha256Utf8 } from '../../src/domain/tdd-plan-fingerprint.js';
import type { BoardState, KanbanEvent, Task } from '../../src/domain/types.js';
import { emptyRuntimeIndex } from '../../src/domain/runtime-execution.js';
import { isAlreadyMerged, mergeDAfterReview, reconcilePendingMerges, resolveMergeInput, runMergeGate } from '../../src/dispatcher/merge-gate.js';
import { realGitRun, type GitRun } from '../../src/dispatcher/merge-git.js';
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
        repoDir: realpathSync(repo), targetBranch: 'main', mergeTarget: 'main', featureBranch: 'feat/abc', greenfield: false, worktreeDir: '/work/feature',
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

describe('real merge-target workspace synchronization', () => {
  it.each([
    { semantics: 'explicit' as const, incorrect: null, label: 'approved branch vs null' },
    { semantics: 'explicit' as const, incorrect: 'release/other', label: 'approved branch vs other branch' },
    { semantics: 'legacy' as const, incorrect: null, label: 'legacy default vs null' },
  ])('rejects $label then syncs the corrected delivery into the approved base branch', async ({ semantics, incorrect }) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'merge-target-sync-')));
    const repo = join(root, 'repo');
    const remote = join(root, 'origin.git');
    const worktree = join(root, 'feature');
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    try {
      git(root, 'init', '-q', '-b', 'release/stable', repo);
      git(repo, 'config', 'user.name', 'Fixture');
      git(repo, 'config', 'user.email', 'fixture@example.invalid');
      writeFileSync(join(repo, 'file.txt'), 'base\n');
      git(repo, 'add', 'file.txt');
      git(repo, 'commit', '-q', '-m', 'base');
      const baseSha = git(repo, 'rev-parse', 'HEAD');
      git(root, 'init', '-q', '--bare', remote);
      git(repo, 'remote', 'add', 'origin', remote);
      git(repo, 'push', '-q', '-u', 'origin', 'release/stable');
      git(repo, 'worktree', 'add', '-q', '-b', 'feat/delivery', worktree, baseSha);
      writeFileSync(join(worktree, 'file.txt'), 'delivered\n');
      git(worktree, 'add', 'file.txt');
      git(worktree, 'commit', '-q', '-m', 'delivery');
      const commit = git(worktree, 'rev-parse', 'HEAD');
      const d = dTask('TARGET_REPO=' + repo + (semantics === 'explicit' ? '\nTARGET_BRANCH=feat/delivery\nBASE_BRANCH=release/stable\nMERGE_TARGET=release/stable' : '\nTARGET_BRANCH=release/stable'));
      const state = stateWith(d, { branch: 'feat/delivery', worktree_dir: worktree, commit_hash: commit }, [], repo);
      state.chains.set('ch_1', { ...state.chains.get('ch_1')!, executionContractVersion: 2 });
      const body = { repo: { repoDir: repo, commonGitDir: null, baselineSha: baseSha, ...(semantics === 'explicit' ? { baseBranch: 'release/stable', targetBranch: 'feat/delivery', mergeTarget: 'release/stable' } : { targetBranch: 'release/stable' }) }, featurePushRequired: true };
      const ref = { id: 'p', revision: 1, digest: canonicalDigest(body) };
      state.contracts = { ...emptyContractIndex(), active: new Map([['ch_1', { policyRef: ref, planRef: null }]]), policies: new Map([['p:1', { ref, body } as never]]) };
      const comments: string[] = [];
      const kanban = { snapshot: async () => state, comment: async (_id: string, text: string) => { comments.push(text); }, recordCloseoutStage: async () => {}, completeChainMerge: async () => {} } as unknown as KanbanService;
      const input = resolveMergeInput(d, state);
      expect(input).not.toBeNull();
      const calls: string[][] = [];
      const observedGit: GitRun = (args, cwd) => { calls.push([...args]); return realGitRun(args, cwd); };
      expect(await runMergeGate(kanban, state, d, { ...input!, mergeTarget: incorrect }, observedGit, async () => true)).toBe('failed');
      expect(comments.join(' ')).toMatch(/merge-target-drift.*approved.*restore.*retry/i);
      expect(calls).toEqual([]);
      expect(await runMergeGate(kanban, state, d, input!, observedGit, async () => true)).toBe('merged');
      if (semantics === 'legacy') {
        expect(calls).toContainEqual(['rev-parse', 'origin/release/stable']);
        expect(calls).toContainEqual(['merge', '--ff-only', '--no-overwrite-ignore', git(repo, 'rev-parse', 'origin/release/stable')]);
      }
      expect(git(repo, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'origin/release/stable'));
      expect(git(repo, 'rev-parse', 'HEAD')).not.toBe(baseSha);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('persisted deliver-only closeout recovery', () => {
  it('replays actual audit and closeout events after interruption without remote Git', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'deliver-persist-')));
    const repo = join(root, 'repo');
    const worktree = join(repo, '.worktree', 'task');
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    try {
      git(root, 'init', '-q', '-b', 'master', repo);
      git(repo, 'config', 'user.name', 'Fixture');
      git(repo, 'config', 'user.email', 'fixture@example.invalid');
      writeFileSync(join(repo, 'file.txt'), 'base\n');
      git(repo, 'add', 'file.txt');
      git(repo, 'commit', '-q', '-m', 'base');
      const baseSha = git(repo, 'rev-parse', 'HEAD');
      mkdirSync(join(repo, '.worktree'));
      git(repo, 'worktree', 'add', '-q', '-b', 'feat/delivery', worktree, baseSha);
      const policyBody: PolicyBody = { repo: { repoDir: repo, commonGitDir: null, baselineSha: baseSha, baseBranch: 'master', targetBranch: 'feat/delivery', mergeTarget: null, executionMode: 'in-repo-worktree', worktreeName: 'task' },
        targets: [{ id: 't', text: 'Delivery', mandatory: true }], runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
        verificationRequirements: [{ targetId: 't', layer: 'unit', method: 'automated', gapId: null }], exactFiles: [], gaps: [], featurePushRequired: false };
      const policyRef = { id: 'policy', revision: 1, digest: canonicalDigest(policyBody) };
      const approval = { id: 'approval', requestId: 'request', candidateDigest: policyRef.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: repo }, decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: Date.now() };
      const admitted = approvedPolicyAdmission({ ref: policyRef, body: policyBody, previous: null, sourceRefs: [approval.id] }, approval);
      const storeDir = join(root, 'events');
      const journalDir = join(root, 'journal');
      const store = new FileEventStore(storeDir);
      const artifacts = new MemoryExecutionArtifacts();
      const service = new KanbanService(store, undefined, new PlanningScanJournal(journalDir), undefined, () => 'acceptance');
      service.setContractArtifactStore(artifacts);
      await persistFixtureAcceptanceDecision(service, admitted.v2Admission, artifacts);
      const chain = await service.createChain({ title: 'delivery', ownerSessionId: 'owner', workspaceDir: repo, v2Admission: admitted.v2Admission, approvedPolicy: admitted.approvedPolicy }, 'human');
      const card = await service.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await service.addSpecCardAttachment(card.id, { name: 'repository', kind: 'file-prefetch', ref: repo }, 'v');
      await service.approveSpecCard(card.id, 'human');
      const task = { ...dTask('TARGET_REPO=' + repo + '\nTARGET_BRANCH=feat/delivery\nBASE_BRANCH=master\nMERGE_TARGET=none'), id: 'persisted-d', chainId: chain.id, status: 'todo' as const, sessionId: 'kbn-persisted-d' };
      await store.append({ chainId: chain.id, taskId: task.id, kind: 'task/created', author: 'v', at: Date.now(), payload: { ...task } });
      await service.snapshot();
      const target = { kind: 'task' as const, chainId: chain.id, taskId: task.id };
      const round = await service.openRuntimeRound(target);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      const anchor = await prepareDeliveryWorktree({ chainId: chain.id, taskId: task.id, repoDir: repo, chainWorkspaceDir: repo, storageDir: join(root, 'storage'), baseSha, sourceTaskId: null, targetBranch: 'feat/delivery', executionMode: 'in-repo-worktree', executionDirectory: worktree });
      await service.bindRuntimeDeliveryAnchor(identity, anchor);
      writeFileSync(join(worktree, 'file.txt'), 'delivered\n');
      git(worktree, 'add', 'file.txt');
      git(worktree, 'commit', '-q', '-m', 'delivery');
      const commit = git(worktree, 'rev-parse', 'HEAD');
      await store.append({ chainId: chain.id, taskId: task.id, kind: 'task/claimed', author: 'system', at: Date.now(), payload: {} });
      await store.append({ chainId: chain.id, taskId: task.id, kind: 'task/completed', author: 'd', at: Date.now(), payload: { summary: 'delivered', completedAt: Date.now(), metadata: { branch: 'feat/delivery', worktree_dir: worktree, commit_hash: commit } } });
      await service.snapshot();
      await service.requestChainMerge(chain.id);
      let state = await service.snapshot();
      const branches = resolveChainBranchSemantics({ chainVersion: 2, contracts: state.contracts, chainId: chain.id, specCardTargetBranch: null })!;
      const binding = closeoutBinding(repo, worktree, commit, sha256Utf8('dsh-swarm:deliver-only'), branches, 'feat/delivery');
      await service.recordCloseoutStage(chain.id, task.id, 'audit-verified', binding, 'a'.repeat(64));
      state = await service.snapshot();
      const input = resolveMergeInput(state.tasks.get(task.id)!, state)!;
      const calls: string[][] = [];
      const observedGit: GitRun = (args, cwd) => { calls.push([...args]); return realGitRun(args, cwd); };
      vi.spyOn(service, 'completeChainMerge').mockRejectedValueOnce(new Error('simulated interruption'));
      expect(await runMergeGate(service, state, state.tasks.get(task.id)!, input, observedGit, async () => true)).toBe('failed');
      const replay = new KanbanService(new FileEventStore(storeDir), undefined, new PlanningScanJournal(journalDir), undefined, () => 'acceptance');
      replay.setContractArtifactStore(artifacts);
      const restored = await replay.snapshot();
      expect(restored.chains.get(chain.id)?.status).toBe('awaiting-merge-confirm');
      expect(restored.events.filter(e => e.kind === 'chain/closeout-stage').map(e => e.payload['stage'])).toEqual(['audit-verified', 'intent', 'workspace-synced']);
      expect(await runMergeGate(replay, restored, restored.tasks.get(task.id)!, resolveMergeInput(restored.tasks.get(task.id)!, restored)!, observedGit, async () => true)).toBe('merged');
      const final = await replay.snapshot();
      expect(final.chains.get(chain.id)?.status).toBe('completed');
      expect(final.events.filter(e => e.kind === 'chain/closeout-stage').map(e => e.payload['stage'])).toEqual(['audit-verified', 'intent', 'workspace-synced']);
      expect(calls.filter(args => ['remote', 'ls-remote', 'push', 'merge'].includes(args[0]!)
        || (args[0] === 'rev-parse' && args.some(arg => arg.includes('origin/'))))).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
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
