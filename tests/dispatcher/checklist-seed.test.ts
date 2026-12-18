import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { seedDeliveryChecklists } from '../../src/services/checklist-seed.js';
import { AgentRunner } from '../../src/dispatcher/agent-runner.js';
import { runtimeAttemptKey, runtimeTargetKey } from '../../src/domain/runtime-execution.js';
import type { BoardState, Handoff, Task } from '../../src/domain/types.js';
import { evaluateChecklistLifecycle } from '../../src/services/checklist-lifecycle.js';
import { readAuthoritativeGitDelivery } from '../../src/services/contract-publication.js';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
const pending = '- [ ] Implement target <!-- dsh-task:1.1 -->\n';
const checked = '- [x] Implement target <!-- dsh-task:1.1 -->\n';

function fixture() {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'checklist-seed-')));
  const repos = ['a', 'b'].map(name => {
    const repo = join(workspace, name); mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.name', 'fixture'); git(repo, 'config', 'user.email', 'fixture@example.invalid');
    writeFileSync(join(repo, 'base.txt'), 'base\n'); git(repo, 'add', 'base.txt'); git(repo, 'commit', '-q', '-m', 'base');
    const baselineSha = git(repo, 'rev-parse', 'HEAD');
    const worktree = join(repo, '.worktree', 'feature'); mkdirSync(dirname(worktree));
    git(repo, 'worktree', 'add', '-q', '-b', 'feat/work', worktree, baselineSha);
    return { repo, baselineSha, worktree };
  });
  const tasksPath = join(workspace, 'openspec/changes/demo/tasks.md');
  mkdirSync(dirname(tasksPath), { recursive: true }); writeFileSync(tasksPath, pending);
  const chainId = 'ch'; const taskId = 'd';
  const target = { kind: 'task' as const, chainId, taskId };
  const identity = { target, roundId: 'round', attemptId: 'attempt', sessionId: 'kbn-d' };
  const task = { id: taskId, chainId, status: 'ready', assignee: 'd', mode: 'execute', body: `TARGET_REPO=${repos[0]!.repo}\nTARGET_REPO=${repos[1]!.repo}`, reworkOfTaskId: null, resumeSessionId: null, sessionId: identity.sessionId };
  const plan = { id: 'p', chainId, status: 'done', assignee: 'p', mode: 'openspec' };
  const bindings = repos.map(({repo, baselineSha, worktree}) => ({ repoDir: repo, baselineSha, baseBranch: 'main', targetBranch: 'feat/work', mergeTarget: null, executionMode: 'in-repo-worktree', worktreeName: 'feature', executionDir: worktree }));
  const anchors = new Map<string, unknown[]>(); const interruptions: Array<{detail: string}> = [];
  const state = {
    tasks: new Map([[taskId, task], ['p', plan]]),
    chains: new Map([[chainId, { id: chainId, workspaceDir: workspace, specCardId: 'spec', executionContractVersion: 2, checklistContractVersion: 1 }]]),
    specCards: new Map([['spec', { chainId, status: 'approved', attachments: repos.map(({repo}) => ({ kind: 'file-prefetch', ref: repo })) }]]),
    contracts: { active: new Map([[chainId, { policyRef: { id: 'policy', revision: 1 } }]]), policies: new Map([['policy:1', { body: { repo: bindings[0], additionalRepos: [bindings[1]] } }]]) },
    runtime: { adoptedChains: new Map([[chainId, { deliveryAnchorVersion: 1 }]]), currentByTarget: new Map([[runtimeTargetKey(target), { roundId: identity.roundId, attemptId: identity.attemptId }]]), attempts: new Map([[runtimeAttemptKey(identity), { status: 'reserved' }]]), deliveryAnchors: anchors },
    events: [], handoffs: new Map([['p', { completedAt: 1, metadata: { checklist_contract: { checklistContractVersion: 1, artifactsPath: dirname(tasksPath), tasksPath } } }]]),
  };
  const kanban = { snapshot: async () => state, snapshotSync: () => state, subscribe: () => () => {},
    bindRuntimeDeliveryAnchor: async (_identity: unknown, fields: {repoDir: string}) => {
      const list = anchors.get(taskId) ?? [];
      if (!list.some(item => (item as {repoDir: string}).repoDir === fields.repoDir)) list.push({ ...fields, identity, chainId, taskId });
      anchors.set(taskId, list);
    },
    interruptRuntime: async (_identity: unknown, interruption: {detail: string}) => { interruptions.push(interruption); } };
  const run = () => new AgentRunner({ get: () => undefined } as never, kanban as never, { getEffective: () => ({}) } as never, {} as never, undefined, { storageDir: join(workspace, 'storage') }).runTask(taskId, identity);
  const copies = repos.map(({worktree}) => join(worktree, 'openspec/changes/demo/tasks.md'));
  return { workspace, repos, tasksPath, copies, state, bindings, anchors, interruptions, run };
}

describe('D checklist seed after all repository anchors', () => {
  it('does not touch either worktree on a failed second anchor, then seeds both after recovery', async () => {
    const f = fixture();
    f.bindings[1]!.targetBranch = 'feat/wrong';
    await f.run();
    expect(f.interruptions.at(-1)?.detail).toContain('delivery-anchor-unavailable');
    expect(f.copies.map(existsSync)).toEqual([false, false]);
    f.bindings[1]!.targetBranch = 'feat/work';
    await f.run();
    expect(f.copies.map(p => readFileSync(p, 'utf8'))).toEqual([pending, pending]);
    expect(git(f.repos[0]!.repo, 'status', '--porcelain')).not.toContain('openspec/changes');
    expect(git(f.repos[1]!.repo, 'status', '--porcelain')).not.toContain('openspec/changes');
  }, 20000);

  it('preserves checked progress and the committed new-file diff on retry', async () => {
    const f = fixture(); await f.run();
    writeFileSync(f.copies[0]!, checked);
    git(f.repos[0]!.worktree, 'add', 'openspec/changes/demo/tasks.md');
    git(f.repos[0]!.worktree, 'commit', '-q', '-m', 'delivery');
    expect(git(f.repos[0]!.worktree, 'show', '--format=', 'HEAD', '--', 'openspec/changes/demo/tasks.md')).toContain('+- [x] Implement target');
    await f.run();
    expect(readFileSync(f.copies[0]!, 'utf8')).toBe(checked);
    expect(readFileSync(f.tasksPath, 'utf8')).toBe(pending);
    expect(f.interruptions.some(x => x.detail.includes('checklist-seed'))).toBe(false);
  }, 20000);

  it('validates P, D, DT and W3 using a newly added checklist committed in the real worktree', async () => {
    const f = fixture();
    const state = f.state as unknown as BoardState;
    const d = state.tasks.get('d')!;
    const plan = state.tasks.get('p')!;
    const handoff = (commit = ''): Handoff => ({ summary: 'delivery', completedAt: 2, metadata: {
      worktree_dir: f.repos[0]!.worktree, commit_hash: commit, branch: 'feat/work',
      changed_files: ['openspec/changes/demo/tasks.md'], push: { status: 'not-required', evidenceRefs: [] },
    } });
    const deps = {
      resolveExecutionDir: () => f.repos[0]!.worktree,
      readText: (p: string) => existsSync(p) ? readFileSync(p, 'utf8') : null,
      readCommitDiff: (hash: string, p: string, cwd: string) => git(cwd, 'show', '--format=', hash, '--', p),
    };
    expect(await evaluateChecklistLifecycle(plan, state.handoffs.get('p')!, state, deps)).toEqual({ ok: true, validator: 'local' });
    expect(await evaluateChecklistLifecycle(d, handoff('abc123'), state, deps)).toMatchObject({ ok: false, reason: expect.stringContaining('checklist tasks file unreadable') });
    await f.run();
    expect(await evaluateChecklistLifecycle(d, handoff('abc123'), state, deps)).toMatchObject({ ok: false, reason: expect.stringContaining('checklist-incomplete') });
    writeFileSync(f.copies[0]!, checked);
    git(f.repos[0]!.worktree, 'add', 'openspec/changes/demo/tasks.md');
    git(f.repos[0]!.worktree, 'commit', '-q', '-m', 'delivery');
    const commit = git(f.repos[0]!.worktree, 'rev-parse', 'HEAD');
    const delivery = handoff(commit);
    expect(await evaluateChecklistLifecycle(d, delivery, state, deps)).toEqual({ ok: true, validator: 'local' });
    expect(await readAuthoritativeGitDelivery({ state, chainId: 'ch', finalD: d, metadata: delivery.metadata, requiredPush: false })).toMatchObject({ headExact: true, changeSetExact: true });
    await expect(readAuthoritativeGitDelivery({ state, chainId: 'ch', finalD: d, metadata: { ...delivery.metadata, changed_files: ['other.txt'] }, requiredPush: false })).rejects.toThrow('changed_files do not match');
    d.status = 'done';
    const dt = { id: 'dt', chainId: 'ch', assignee: 'dt', mode: 'review-impl', parents: ['d'] } as Task;
    const w3 = { id: 'w3', chainId: 'ch', assignee: 'w', mode: 'kb', parents: ['d'] } as Task;
    state.tasks.set(dt.id, dt); state.tasks.set(w3.id, w3); state.handoffs.set(d.id, delivery);
    expect(await evaluateChecklistLifecycle(dt, { summary: 'review', completedAt: 3, metadata: { review_evidence: {} } }, state, deps)).toEqual({ ok: true, validator: 'local' });
    expect(await evaluateChecklistLifecycle(w3, { summary: 'report', completedAt: 3, metadata: {} }, state, deps)).toEqual({ ok: true, validator: 'local' });
    expect(readFileSync(f.tasksPath, 'utf8')).toBe(pending);
  }, 20000);

  it('rejects a conflicting existing copy without seeding other repositories and recovers after correction', async () => {
    const f = fixture();
    mkdirSync(dirname(f.copies[1]!), { recursive: true });
    const conflict = '- [x] Different target <!-- dsh-task:1.1 -->\n';
    writeFileSync(f.copies[1]!, conflict);
    await f.run();
    expect(f.interruptions.at(-1)?.detail).toContain('existing execution checklist conflicts');
    expect(existsSync(f.copies[0]!)).toBe(false);
    expect(readFileSync(f.copies[1]!, 'utf8')).toBe(conflict);
    unlinkSync(f.copies[1]!);
    await f.run();
    expect(f.copies.map(p => readFileSync(p, 'utf8'))).toEqual([pending, pending]);
  }, 20000);

  it('rejects a hard link to the P checklist before seeding any worktree and recovers after unlink', async () => {
    const f = fixture();
    mkdirSync(dirname(f.copies[1]!), { recursive: true });
    linkSync(f.tasksPath, f.copies[1]!);
    await f.run();
    expect(f.interruptions.at(-1)?.detail).toContain('checklist-seed');
    expect(existsSync(f.copies[0]!)).toBe(false);
    unlinkSync(f.copies[1]!); await f.run();
    writeFileSync(f.copies[1]!, checked);
    expect(readFileSync(f.tasksPath, 'utf8')).toBe(pending);
    expect(readFileSync(f.copies[0]!, 'utf8')).toBe(pending);
  }, 20000);

  it('rejects a redirected anchor inside the workspace and leaves it untouched', async () => {
    const f = fixture();
    const alias = join(f.workspace, 'redirect'); symlinkSync(f.repos[1]!.worktree, alias);
    const input = { state: f.state as unknown as BoardState, chainId: 'ch', worktreeDirs: [alias] };
    await expect(seedDeliveryChecklists(input)).rejects.toThrow(/checklist-seed/);
    expect(existsSync(f.copies[1]!)).toBe(false);
    const controller = new AbortController(); controller.abort();
    await expect(seedDeliveryChecklists({ ...input, worktreeDirs: [f.repos[1]!.worktree], signal: controller.signal })).rejects.toThrow(/cancelled/);
    expect(existsSync(f.copies[1]!)).toBe(false);
    await seedDeliveryChecklists({ ...input, worktreeDirs: [f.repos[1]!.worktree] });
    expect(readFileSync(f.copies[1]!, 'utf8')).toBe(pending);
  });

  it('rejects a symlink destination without overwriting it, and recovers after its removal', async () => {
    const f = fixture();
    mkdirSync(dirname(f.copies[0]!), { recursive: true });
    const outside = join(f.workspace, 'unrelated.txt'); writeFileSync(outside, 'untouched\n');
    symlinkSync(outside, f.copies[0]!);
    await f.run();
    expect(readFileSync(outside, 'utf8')).toBe('untouched\n');
    expect(f.interruptions.at(-1)?.detail).toContain('checklist-seed');
    unlinkSync(f.copies[0]!); await f.run();
    expect(readFileSync(f.copies[0]!, 'utf8')).toBe(pending);
    expect(readFileSync(outside, 'utf8')).toBe('untouched\n');
  }, 20000);
});
