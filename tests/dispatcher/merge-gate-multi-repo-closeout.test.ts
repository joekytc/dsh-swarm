import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Utf8 } from '../../src/domain/tdd-plan-fingerprint.js';
import { afterEach, describe, expect, it } from 'vitest';
import { realGitRun } from '../../src/dispatcher/merge-git.js';
import type { KanbanService } from '../../src/domain/kanban-service.js';
import type { BoardState, Task } from '../../src/domain/types.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import {
  resolveCloseoutInputs,
  runMergeGate,
  runRepoCloseouts,
  type MergeInput,
} from '../../src/dispatcher/merge-gate.js';

const afterEachFixture: string[] = [];
afterEach(() => {
  for (const path of afterEachFixture.splice(0)) rmSync(path, { recursive: true, force: true });
});

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

interface Fixture {
  root: string;
  repoA: string;
  repoB: string;
  state: BoardState;
  dTask: Task;
  comments: string[];
  completed: string[];
  kanban: KanbanService;
}

function fixture(options: { additional?: unknown; mergeTarget?: string | null } = {}): Fixture {
  const chainId = 'ch_multi';
  const root = mkdtempSync(join(tmpdir(), 'dsh-t6-closeout-'));
  afterEachFixture.push(root);
  mkdirSync(join(root, 'repo-a'));
  mkdirSync(join(root, 'repo-b'));
  realGitRun(['init', '-b', 'main', join(root, 'repo-a')], root);
  realGitRun(['init', '-b', 'main', join(root, 'repo-b')], root);
  const repoA = realpathSync(join(root, 'repo-a'));
  const repoB = realpathSync(join(root, 'repo-b'));

  const policyBody = {
    repo: { repoDir: repoA, targetBranch: 'deliver/a', baseBranch: 'main', mergeTarget: 'release/a' },
    additionalRepos: [{
      repoDir: repoB, targetBranch: 'deliver/b', baseBranch: 'main',
      ...(options.mergeTarget === null ? { mergeTarget: null } : { mergeTarget: 'release/b' }),
    }],
    featurePushRequired: options.mergeTarget !== null,
  };
  const policyRef = { id: 'p', revision: 1, digest: canonicalDigest(policyBody) };
  const planBody = { items: [], obligations: [] };
  const planRef = { id: 'plan', revision: 1, digest: canonicalDigest(planBody) };
  const dTask = {
    id: 't_d', chainId, title: 'D', body: `TARGET_REPO=${repoA}\nTARGET_REPO=${repoB}`,
    assignee: 'd', status: 'done', mode: 'execute', priority: 1, parents: [], children: [],
    createdBy: 'v', attempts: 1, heartbeats: [], sessionId: 'sess', reworkOfTaskId: null,
    resumeSessionId: null, reviewAttempt: 0, reviewStatus: 'not-required',
  } as Task;
  const metadata: Record<string, unknown> = {
    branch: 'deliver/a', worktree_dir: join(root, 'wt-a'), commit_hash: SHA_A,
    push: { status: 'succeeded', evidenceRefs: ['push:a'] },
  };
  if (options.additional !== undefined) metadata['additional_deliveries'] = options.additional;
  const additionalDelivery = {
    repo: repoB, commit_hash: SHA_B, branch: 'deliver/b', worktree_dir: join(root, 'wt-b'),
    push: { status: 'succeeded', evidenceRefs: ['push:b'] },
  };
  if (options.additional === undefined) metadata['additional_deliveries'] = [additionalDelivery];
  const state = {
    chains: new Map([[chainId, { id: chainId, specCardId: chainId, executionContractVersion: 2, status: 'awaiting-merge-confirm' }]]),
    tasks: new Map([[dTask.id, dTask]]),
    events: [],
    specCards: new Map([[chainId, {
      id: chainId, chainId, status: 'approved', targetBranch: 'deliver/a',
      attachments: [
        { kind: 'file-prefetch', name: 'repo-a', ref: repoA },
        { kind: 'file-prefetch', name: 'repo-b', ref: repoB },
      ],
    }]]),
    contracts: {
      active: new Map([[chainId, { policyRef, planRef }]]),
      policies: new Map([[`${policyRef.id}:${policyRef.revision}`, { ref: policyRef, body: policyBody }]]),
      plans: new Map([[`${planRef.id}:${planRef.revision}`, { ref: planRef, body: planBody }]]),
    },
    handoffs: new Map([[dTask.id, { taskId: dTask.id, metadata }]]),
    runtime: {
      deliveryAnchors: new Map([[dTask.id, [
        { taskId: dTask.id, chainId, repoDir: repoA, worktreeDir: join(root, 'wt-a'), branch: 'deliver/a' },
        { taskId: dTask.id, chainId, repoDir: repoB, worktreeDir: join(root, 'wt-b'), branch: 'deliver/b' },
      ]]]),
    },
  } as unknown as BoardState;
  const comments: string[] = [];
  const completed: string[] = [];
  const kanban = {
    comment: async (_taskId: string, body: string) => { comments.push(body); },
    recordCloseoutStage: async () => undefined,
    completeChainMerge: async (id: string) => { completed.push(id); },
    snapshot: async () => state,
  } as unknown as KanbanService;
  return { root, repoA, repoB, state, dTask, comments, completed, kanban };
}

function accept() {
  const calls: MergeInput[] = [];
  const execute = async (
    _kanban: KanbanService, _state: BoardState, _dTask: Task, input: MergeInput,
  ): Promise<'merged' | 'failed' | 'skipped'> => { calls.push(input); return 'merged'; };
  return { calls, execute: execute as typeof import('../../src/dispatcher/merge-gate.js').runMergeGate };
}

function publishingPair() {
  const f = fixture();
  const policy = f.state.contracts!.policies.get('p:1')!;
  for (const repo of [policy.body.repo, ...policy.body.additionalRepos!]) {
    Object.assign(repo, { mergeTarget: repo.targetBranch });
  }
  Object.assign(policy.ref, { digest: canonicalDigest(policy.body) });
  const resolved = resolveCloseoutInputs(f.dTask, f.state);
  if (resolved.kind !== 'resolved') throw Error(resolved.reason);
  const origins = new Map<string, string>();
  const published = new Set<string>();
  const pushes: string[] = [];
  for (const input of resolved.inputs) {
    const { repoDir, targetBranch, featureBranch, worktreeDir, deliveryCommit } = input;
    mkdirSync(worktreeDir!);
    origins.set(repoDir, repoDir + '.git');
    const binding = { repoDir, targetBranch, featureBranch, worktreeDir, deliveryCommit, originDigest: sha256Utf8(repoDir + '.git') };
    f.state.events.push({ chainId: f.dTask.chainId, taskId: f.dTask.id, author: 'system', kind: 'chain/closeout-stage',
      payload: { stage: 'audit-verified', binding } } as never);
  }
  Object.assign(f.kanban, {
    recordCloseoutStage: async (chainId: string, taskId: string, stage: string, binding: unknown) => {
      f.state.events.push({ chainId, taskId, author: 'system', kind: 'chain/closeout-stage', payload: { stage, binding } } as never);
    },
  });
  const close = () => runRepoCloseouts(f.kanban, f.state, f.dTask, resolved, runMergeGate, (args, cwd) => {
    const input = resolved.inputs.find(item => item.repoDir === cwd)!;
    if (args[0] === 'rev-parse') return args[1] === '--show-toplevel' ? cwd : input.deliveryCommit!;
    if (args[0] === 'remote') return origins.get(cwd)!;
    if (args[0] === 'ls-remote') return published.has(cwd) ? input.deliveryCommit + '\trefs/heads/' + input.targetBranch : '';
    if (args[0] === 'push') { pushes.push(cwd); published.add(cwd); }
    if (args[0] === 'merge' || args[0] === 'worktree') throw new Error('unexpected merge or cleanup during publication');
    return '';
  }, async () => true);
  return { ...f, close, origins, published, pushes };
}

describe('T6 multi-repository closeout', () => {
  it('holds an origin changed after audit and resumes only the missing publication', async () => {
    const f = publishingPair();
    f.origins.set(f.repoB, 'changed.git');
    expect(await f.close()).toBe('failed');
    expect(f.pushes).toEqual([f.repoA]);
    expect(f.completed).toEqual([]);
    expect(f.comments.join(' ')).toMatch(/audit.*restore.*retry/i);
    f.origins.set(f.repoB, f.repoB + '.git');
    expect(await f.close()).toBe('merged');
    expect(f.pushes).toEqual([f.repoA, f.repoB]);
    expect(f.completed).toEqual(['ch_multi']);
  });

  it('never republishes a previously verified branch that disappears while a sibling is pending', async () => {
    const f = publishingPair();
    f.origins.set(f.repoB, '');
    expect(await f.close()).toBe('failed');
    expect(f.pushes).toEqual([f.repoA]);
    f.origins.set(f.repoB, f.repoB + '.git');
    f.published.delete(f.repoA);
    expect(await f.close()).toBe('failed');
    expect(f.pushes).toEqual([f.repoA, f.repoB]);
    expect(f.completed).toEqual([]);
    f.published.add(f.repoA);
    expect(await f.close()).toBe('merged');
    expect(f.pushes).toEqual([f.repoA, f.repoB]);
    expect(f.completed).toEqual(['ch_multi']);
    expect(f.state.events.filter(event => event.payload['stage'] === 'remote-verified')).toHaveLength(2);
  });

  it.each([1, 2])('rechecks the confirmed inputs after %i repositories finish', async finished => {
    const f = fixture();
    const confirmed = resolveCloseoutInputs(f.dTask, f.state);
    const a = accept();
    const drift = structuredClone(f.state);
    const entries = drift.handoffs.get(f.dTask.id)!.metadata['additional_deliveries'] as { commit_hash: string }[];
    entries[0]!.commit_hash = 'c'.repeat(40);
    f.kanban.snapshot = async () => a.calls.length >= finished ? drift : f.state;
    expect(await runRepoCloseouts(f.kanban, f.state, f.dTask, confirmed, a.execute)).toBe('failed');
    expect(a.calls.map(input => input.repoDir)).toEqual([f.repoA, f.repoB].slice(0, finished));
    expect(f.completed).toEqual([]);
    f.kanban.snapshot = async () => f.state;
    expect(await runRepoCloseouts(f.kanban, f.state, f.dTask, confirmed, a.execute)).toBe('merged');
    expect(f.completed).toEqual(['ch_multi']);
  });

  it('derives ordered inputs from approved policy and D additional deliveries', () => {
    const f = fixture();
    const resolved = resolveCloseoutInputs(f.dTask, f.state);
    expect(resolved.kind).toBe('resolved');
    if (resolved.kind !== 'resolved') return;
    expect(resolved.inputs.map(input => input.repoDir)).toEqual([f.repoA, f.repoB]);
    expect(resolved.inputs.map(input => input.mergeTarget)).toEqual(['release/a', 'release/b']);
    expect(resolved.inputs[1]?.deliveryCommit).toBe(SHA_B);
  });

  it('keeps deliver-only additional repository on the evidence path', () => {
    const f = fixture({ mergeTarget: null });
    const resolved = resolveCloseoutInputs(f.dTask, f.state);
    expect(resolved.kind).toBe('resolved');
    if (resolved.kind !== 'resolved') return;
    expect(resolved.inputs[1]?.mergeTarget).toBeNull();
  });

  it('closes out every approved repository and completes the chain once', async () => {
    const f = fixture();
    const a = accept();
    const result = await runRepoCloseouts(f.kanban, f.state, f.dTask, resolveCloseoutInputs(f.dTask, f.state), a.execute);
    expect(result).toBe('merged');
    expect(a.calls.map(input => input.repoDir)).toEqual([f.repoA, f.repoB]);
    expect(f.completed).toEqual(['ch_multi']);
  });

  it('skips an already closed repository idempotently', async () => {
    const f = fixture();
    for (const stage of ['intent', 'remote-verified', 'workspace-synced', 'cleanup-completed']) f.state.events.push({
      chainId: 'ch_multi', taskId: 't_d', author: 'system', kind: 'chain/closeout-stage',
      payload: { stage, binding: {
        repoDir: f.repoB, targetBranch: 'deliver/b', featureBranch: 'deliver/b',
        worktreeDir: join(f.root, 'wt-b'), deliveryCommit: SHA_B, originDigest: sha256Utf8('fixture-b'),
      } },
    } as never);
    const a = accept();
    const result = await runRepoCloseouts(f.kanban, f.state, f.dTask, resolveCloseoutInputs(f.dTask, f.state), a.execute,
      args => args[0] === 'remote' ? 'fixture-b' : args[0] === 'ls-remote' ? SHA_B + '\trefs/heads/release/b' : '');
    expect(result).toBe('merged');
    expect(a.calls.map(input => input.repoDir)).toEqual([f.repoA]);
  });

  it('resumes incomplete synchronization instead of treating a remote receipt as completion', async () => {
    const f = fixture();
    const resolved = resolveCloseoutInputs(f.dTask, f.state);
    if (resolved.kind !== 'resolved') throw Error(resolved.reason);
    for (const input of resolved.inputs) f.state.events.push({
      chainId: f.dTask.chainId, taskId: f.dTask.id, author: 'system', kind: 'chain/closeout-stage',
      payload: { stage: 'remote-verified', binding: { ...input, originDigest: sha256Utf8('origin') } },
    } as never);
    const a = accept();
    expect(await runRepoCloseouts(f.kanban, f.state, f.dTask, resolved, a.execute)).toBe('merged');
    expect(a.calls.map(input => input.repoDir)).toEqual([f.repoA, f.repoB]);
    expect(f.completed).toEqual(['ch_multi']);
  });

  it('rejects a partial list even if the first input is valid, then accepts the full set', async () => {
    const f = fixture();
    const resolved = resolveCloseoutInputs(f.dTask, f.state);
    if (resolved.kind !== 'resolved') throw Error(resolved.reason);
    const a = accept();
    expect(await runRepoCloseouts(f.kanban, f.state, f.dTask, {kind: 'resolved', inputs: resolved.inputs.slice(0, 1)}, a.execute)).toBe('failed');
    expect(a.calls).toHaveLength(0);
    expect(f.completed).toHaveLength(0);
    expect(await runRepoCloseouts(f.kanban, f.state, f.dTask, resolved, a.execute)).toBe('merged');
  });

  it('keeps going after one repository fails and names the failed repo with a recovery step', async () => {
    const f = fixture();
    const calls: MergeInput[] = [];
    const execute = async (
      _kanban: KanbanService, _state: BoardState, _dTask: Task, input: MergeInput,
    ): Promise<'merged' | 'failed' | 'skipped'> => {
      calls.push(input);
      return input.repoDir === f.repoB ? 'failed' : 'merged';
    };
    const result = await runRepoCloseouts(f.kanban, f.state, f.dTask, resolveCloseoutInputs(f.dTask, f.state), execute as never);
    expect(result).toBe('failed');
    expect(calls.map(input => input.repoDir)).toEqual([f.repoA, f.repoB]);
    expect(f.comments.join('\n')).toContain(f.repoB);
    expect(f.comments.join('\n')).toContain('restore');
    expect(f.completed).toEqual([]);
  });

  it('recovers after missing additional delivery evidence is restored', () => {
    const missing = fixture({ additional: [] });
    expect(resolveCloseoutInputs(missing.dTask, missing.state).kind).toBe('rejected');
    const restored = fixture();
    expect(resolveCloseoutInputs(restored.dTask, restored.state).kind).toBe('resolved');
  });

  it('keeps legacy single repository shape', () => {
    const f = fixture();
    const body = (f.state.contracts!.policies.get('p:1')!.body) as { additionalRepos?: unknown };
    delete body.additionalRepos;
    f.dTask.body = `TARGET_REPO=${f.repoA}`;
    (f.state.specCards.get('ch_multi') as { attachments: unknown[] }).attachments = [
      { kind: 'file-prefetch', name: 'repo-a', ref: f.repoA },
    ];
    const resolved = resolveCloseoutInputs(f.dTask, f.state);
    expect(resolved.kind).toBe('resolved');
    if (resolved.kind !== 'resolved') return;
    expect(resolved.inputs).toHaveLength(1);
    expect(resolved.inputs[0]?.repoDir).toBe(f.repoA);
  });
});