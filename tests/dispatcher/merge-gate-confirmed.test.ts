import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import type { BoardState, Task } from '../../src/domain/types.js';
import { runMergeGate } from '../../src/dispatcher/merge-gate.js';
import { realGitRun, type GitRun } from '../../src/dispatcher/merge-git.js';

interface RepoFixture {
  root: string;
  repoDir: string;
  originDir: string;
  featureWorktree: string;
  eventDir: string;
  kanban: KanbanService;
  state: BoardState;
  dTask: Task;
  input: { repoDir: string; targetBranch: string; featureBranch: string; greenfield: boolean; worktreeDir: string };
}

async function fixture(opts: { targetCheckedOut?: boolean; greenfield?: boolean; conflict?: boolean } = {}): Promise<RepoFixture> {
  const root = mkdtempSync(join(tmpdir(), 'merge-confirm-'));
  const repoDir = join(root, 'repo');
  const originDir = join(root, 'origin.git');
  const featureWorktree = join(root, 'feature-worktree');
  const eventDir = join(root, 'events');
  const targetBranch = 'main';
  realGitRun(['init', '-b', targetBranch, repoDir], root);
  realGitRun(['config', 'user.name', 'Test User'], repoDir);
  realGitRun(['config', 'user.email', 'test@example.com'], repoDir);
  writeFileSync(join(repoDir, 'base.txt'), 'base\n');
  if (opts.conflict) writeFileSync(join(repoDir, 'conflict.txt'), 'base\n');
  realGitRun(['add', '.'], repoDir);
  realGitRun(['commit', '-m', 'initial'], repoDir);
  realGitRun(['init', '--bare', originDir], root);
  realGitRun(['remote', 'add', 'origin', originDir], repoDir);
  realGitRun(['push', '-u', 'origin', targetBranch], repoDir);
  if (!opts.targetCheckedOut) {
    realGitRun(['branch', 'develop', targetBranch], repoDir);
    realGitRun(['checkout', 'develop'], repoDir);
  }
  const featureBranch = opts.greenfield ? 'feat/greenfield' : 'feat/change';
  realGitRun(['worktree', 'add', '-b', featureBranch, featureWorktree, targetBranch], repoDir);
  writeFileSync(join(featureWorktree, opts.conflict ? 'conflict.txt' : 'feature.txt'), opts.conflict ? 'feature change\n' : 'feature\n');
  realGitRun(['add', '.'], featureWorktree);
  realGitRun(['commit', '-m', 'feature change'], featureWorktree);

  const kanban = new KanbanService(new FileEventStore(eventDir));
  const chain = await kanban.createChain({ title: 'merge chain', ownerSessionId: 'session' }, 'human');
  const card = await kanban.createSpecCard(chain.id, {
    problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o',
  }, 'human', targetBranch);
  await kanban.approveSpecCard(card.id, 'human');
  const dTask = await kanban.createTask({
    chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute',
    body: `TARGET_REPO=${repoDir}\nTARGET_BRANCH=${targetBranch}${opts.greenfield ? '\nGREENFIELD=1' : ''}`,
  }, 'v');
  await kanban.claimTask(dTask.id, 'system');
  const featureHash = realGitRun(['rev-parse', 'HEAD'], featureWorktree);
  await kanban.completeTask(dTask.id, {
    summary: 'implemented', metadata: {
      branch: featureBranch, worktree_dir: featureWorktree, changed_files: ['feature.txt'], commit_hash: featureHash,
      tdd: { test_files: ['feature.test.ts'], test_first: true },
    }, completedAt: Date.now(),
  }, 'd', { boundTaskId: dTask.id });
  const w3 = await kanban.createTask({ chainId: chain.id, title: 'W3', assignee: 'w', mode: 'kb', parents: [dTask.id] }, 'v');
  await kanban.claimTask(w3.id, 'system');
  await kanban.completeTask(w3.id, {
    summary: 'report', metadata: { kb_url: 'https://kb/report', page_path: 'projects/report.md' }, completedAt: Date.now(),
  }, 'w', { boundTaskId: w3.id });
  const state = await kanban.snapshot();
  return {
    root, repoDir, originDir, featureWorktree, eventDir, kanban, state, dTask,
    input: { repoDir, targetBranch, featureBranch, greenfield: opts.greenfield ?? false, worktreeDir: featureWorktree },
  };
}

function captureGit(delegate: GitRun = realGitRun): { git: GitRun; calls: string[][] } {
  const calls: string[][] = [];
  return { calls, git: (args, cwd) => { calls.push([...args]); return delegate(args, cwd); } };
}

async function dispose(f: RepoFixture): Promise<void> {
  rmSync(f.root, { recursive: true, force: true });
}

describe('runMergeGate confirmed temporary-worktree merge', () => {
  it('uses a normal target worktree when the target is not checked out and verifies the remote ref', async () => {
    const f = await fixture();
    try {
      const { git, calls } = captureGit();
      const result = await runMergeGate(f.kanban, f.state, f.dTask, f.input, git);
      const add = calls.find((args) => args[0] === 'worktree' && args[1] === 'add');
      expect(result).toBe('merged');
      expect(add).toBeTruthy();
      expect(add?.[2]).not.toBe('--detach');
      expect(calls.some((args) => args[0] === 'merge-base' && args[3] === `origin/${f.input.targetBranch}`)).toBe(true);
      expect(realGitRun(['merge-base', '--is-ancestor', f.input.featureBranch, `origin/${f.input.targetBranch}`], f.repoDir)).toBe('');
      expect(existsSync(f.featureWorktree)).toBe(false);
      expect(realGitRun(['show-ref', '--verify', `refs/heads/${f.input.featureBranch}`], f.repoDir)).toContain(f.input.featureBranch);
      expect((await f.kanban.snapshot()).chains.get(f.dTask.chainId)?.status).toBe('completed');
    } finally { await dispose(f); }
  }, 20_000);

  it('uses a detached target worktree when the target is checked out in the main worktree', async () => {
    const f = await fixture({ targetCheckedOut: true });
    try {
      const { git, calls } = captureGit();
      const result = await runMergeGate(f.kanban, f.state, f.dTask, f.input, git);
      const add = calls.find((args) => args[0] === 'worktree' && args[1] === 'add');
      expect(result).toBe('merged');
      expect(add?.[2]).toBe('--detach');
      expect(realGitRun(['rev-parse', 'HEAD'], f.repoDir)).toBe(realGitRun(['rev-parse', `origin/${f.input.targetBranch}`], f.repoDir));
      expect(existsSync(f.featureWorktree)).toBe(false);
    } finally { await dispose(f); }
  }, 20_000);

  it('creates a greenfield baseline without attaching a temporary worktree', async () => {
    const f = await fixture({ greenfield: true });
    try {
      const { git, calls } = captureGit();
      const result = await runMergeGate(f.kanban, f.state, f.dTask, { ...f.input, targetBranch: 'release' }, git);
      expect(result).toBe('merged');
      expect(calls.some((args) => args[0] === 'worktree' && args[1] === 'add')).toBe(false);
      expect(realGitRun(['rev-parse', 'release'], f.repoDir)).toBe(realGitRun(['rev-parse', f.input.featureBranch], f.repoDir));
      expect(realGitRun(['merge-base', '--is-ancestor', f.input.featureBranch, 'origin/release'], f.repoDir)).toBe('');
    } finally { await dispose(f); }
  }, 20_000);

  it('does not complete after a push failure, then succeeds only after an explicit retry reaches origin', async () => {
    const f = await fixture();
    try {
      let failPush = true;
      const delegate: GitRun = (args, cwd) => {
        if (args[0] === 'push' && failPush) { failPush = false; throw new Error('push failed'); }
        return realGitRun(args, cwd);
      };
      const first = await runMergeGate(f.kanban, f.state, f.dTask, f.input, delegate);
      expect(first).toBe('failed');
      expect((await f.kanban.snapshot()).chains.get(f.dTask.chainId)?.status).toBe('awaiting-merge-confirm');
      const retryState = await f.kanban.snapshot();
      const second = await runMergeGate(f.kanban, retryState, f.dTask, f.input, delegate);
      expect(second).toBe('merged');
      expect((await f.kanban.snapshot()).chains.get(f.dTask.chainId)?.status).toBe('completed');
    } finally { await dispose(f); }
  }, 20_000);

  it('retries a failed greenfield baseline push without treating its local ref as remote proof', async () => {
    const f = await fixture({ greenfield: true });
    const input = { ...f.input, targetBranch: 'release' };
    try {
      let failPush = true;
      const git: GitRun = (args, cwd) => {
        if (args[0] === 'push' && failPush) { failPush = false; throw new Error('push failed'); }
        return realGitRun(args, cwd);
      };
      expect(await runMergeGate(f.kanban, f.state, f.dTask, input, git)).toBe('failed');
      expect((await f.kanban.snapshot()).chains.get(f.dTask.chainId)?.status).toBe('awaiting-merge-confirm');
      expect(await runMergeGate(f.kanban, await f.kanban.snapshot(), f.dTask, input, git)).toBe('merged');
      expect(realGitRun(['merge-base', '--is-ancestor', f.input.featureBranch, 'origin/release'], f.repoDir)).toBe('');
      expect((await f.kanban.snapshot()).chains.get(f.dTask.chainId)?.status).toBe('completed');
    } finally { await dispose(f); }
  }, 20_000);

  it('recovers an awaiting chain when remote merge succeeded but chain/completed was not persisted', async () => {
    const f = await fixture();
    const recoveryWorktree = join(f.root, 'recovery-worktree');
    try {
      realGitRun(['worktree', 'add', '--detach', recoveryWorktree, `origin/${f.input.targetBranch}`], f.repoDir);
      realGitRun(['merge', '--no-ff', f.input.featureBranch, '-m', 'recovered merge'], recoveryWorktree);
      realGitRun(['push', 'origin', `HEAD:refs/heads/${f.input.targetBranch}`], recoveryWorktree);
      realGitRun(['worktree', 'remove', recoveryWorktree], f.repoDir);
      await f.kanban.comment(f.dTask.id, '[merge-done] verified before restart', 'system');
      const state = await f.kanban.snapshot();
      expect(state.chains.get(f.dTask.chainId)?.status).toBe('awaiting-merge-confirm');

      const result = await runMergeGate(f.kanban, state, f.dTask, f.input);
      expect(result).toBe('merged');
      expect((await f.kanban.snapshot()).chains.get(f.dTask.chainId)?.status).toBe('completed');
      expect(existsSync(f.featureWorktree)).toBe(false);
    } finally { await dispose(f); }
  }, 20_000);

  it('rejects an unsafe ref before worktree, merge, or push writes', async () => {
    const f = await fixture();
    try {
      const { git, calls } = captureGit();
      const result = await runMergeGate(f.kanban, f.state, f.dTask, { ...f.input, targetBranch: '--upload-pack=/tmp/pwn' }, git);
      expect(result).toBe('failed');
      expect(calls.some((args) => ['worktree', 'merge', 'push', 'branch'].includes(args[0]!))).toBe(false);
      expect((await f.kanban.snapshot()).chains.get(f.dTask.chainId)?.status).toBe('awaiting-merge-confirm');
    } finally { await dispose(f); }
  }, 20_000);

  it('requires origin and does not create a merge worktree without it', async () => {
    const f = await fixture();
    try {
      realGitRun(['remote', 'remove', 'origin'], f.repoDir);
      const { git, calls } = captureGit();
      const result = await runMergeGate(f.kanban, f.state, f.dTask, f.input, git);
      const comments = (await f.kanban.snapshot()).events.filter((event) => event.kind === 'task/commented').map((event) => String(event.payload.body));
      expect(result).toBe('failed');
      expect(calls.some((args) => args[0] === 'worktree' && args[1] === 'add')).toBe(false);
      expect(comments.some((body) => body.startsWith('[merge-failed]') && body.includes('origin'))).toBe(true);
      expect((await f.kanban.snapshot()).chains.get(f.dTask.chainId)?.status).toBe('awaiting-merge-confirm');
    } finally { await dispose(f); }
  }, 20_000);

  it('merges with an invalid D worktree path but skips deletion and warns', async () => {
    const f = await fixture();
    try {
      const invalidWorktree = join(f.root, 'unregistered');
      const { git, calls } = captureGit();
      const result = await runMergeGate(f.kanban, f.state, f.dTask, { ...f.input, worktreeDir: invalidWorktree }, git);
      const snapshot = await f.kanban.snapshot();
      const comments = snapshot.events.filter((event) => event.kind === 'task/commented').map((event) => String(event.payload.body));
      expect(result).toBe('merged');
      expect(calls.some((args) => args[0] === 'worktree' && args[1] === 'add')).toBe(true);
      expect(calls.some((args) => args[0] === 'worktree' && args[1] === 'remove' && args[2] === invalidWorktree)).toBe(false);
      expect(existsSync(f.featureWorktree)).toBe(true);
      expect(snapshot.chains.get(f.dTask.chainId)?.status).toBe('completed');
      expect(comments.some((body) => body.startsWith('[merge-cleanup-failed]') && body.includes('worktree'))).toBe(true);
    } finally { await dispose(f); }
  }, 20_000);

  it('merges without a declared D worktree path and reports that cleanup was skipped', async () => {
    const f = await fixture();
    try {
      const { git, calls } = captureGit();
      const result = await runMergeGate(f.kanban, f.state, f.dTask, { ...f.input, worktreeDir: undefined }, git);
      const snapshot = await f.kanban.snapshot();
      const comments = snapshot.events.filter((event) => event.kind === 'task/commented').map((event) => String(event.payload.body));
      expect(result).toBe('merged');
      expect(calls.some((args) => args[0] === 'worktree' && args[1] === 'add')).toBe(true);
      expect(calls.some((args) => args[0] === 'worktree' && args[1] === 'remove' && args[2] === f.featureWorktree)).toBe(false);
      expect(existsSync(f.featureWorktree)).toBe(true);
      expect(snapshot.chains.get(f.dTask.chainId)?.status).toBe('completed');
      expect(comments.some((body) => body.startsWith('[merge-cleanup-failed]') && body.includes('no worktree_dir'))).toBe(true);
    } finally { await dispose(f); }
  }, 20_000);

  it('preserves a dirty D worktree after remote merge and reports the cleanup problem', async () => {
    const f = await fixture();
    try {
      writeFileSync(join(f.featureWorktree, 'author-notes.txt'), 'keep me\n');
      writeFileSync(join(f.featureWorktree, 'feature.txt'), 'uncommitted edit\n');
      const result = await runMergeGate(f.kanban, f.state, f.dTask, f.input);
      const state = await f.kanban.snapshot();
      const comments = state.events.filter((event) => event.kind === 'task/commented').map((event) => String(event.payload.body));
      expect(result).toBe('merged');
      expect(state.chains.get(f.dTask.chainId)?.status).toBe('completed');
      expect(existsSync(f.featureWorktree)).toBe(true);
      expect(readFileSync(join(f.featureWorktree, 'author-notes.txt'), 'utf8')).toBe('keep me\n');
      expect(comments.some((body) => body.startsWith('[merge-cleanup-failed]'))).toBe(true);
    } finally { await dispose(f); }
  }, 20_000);

  it('keeps the leading status column in NUL-delimited Git output', async () => {
    const f = await fixture({ targetCheckedOut: true });
    try {
      writeFileSync(join(f.repoDir, 'base.txt'), 'user edit\n');
      const status = realGitRun(['status', '--porcelain=v1', '-z', '--untracked-files=all'], f.repoDir);
      expect(status).toBe(' M base.txt\0');
    } finally { await dispose(f); }
  }, 20_000);

  it('leaves the main worktree untouched when untracked or modified paths conflict with fetched commits', async () => {
    const f = await fixture({ targetCheckedOut: true, conflict: true });
    try {
      writeFileSync(join(f.repoDir, 'conflict.txt'), 'local user change\n');
      const result = await runMergeGate(f.kanban, f.state, f.dTask, f.input);
      const state = await f.kanban.snapshot();
      const comments = state.events.filter((event) => event.kind === 'task/commented').map((event) => String(event.payload.body));
      expect(result).toBe('merged');
      expect(readFileSync(join(f.repoDir, 'conflict.txt'), 'utf8')).toBe('local user change\n');
      expect(realGitRun(['rev-parse', 'HEAD'], f.repoDir)).not.toBe(realGitRun(['rev-parse', `origin/${f.input.targetBranch}`], f.repoDir));
      expect(comments.some((body) => body.startsWith('[ff-conflict]'))).toBe(true);
    } finally { await dispose(f); }
  }, 20_000);

  it('preserves an untracked main-worktree file that collides with an incoming file', async () => {
    const f = await fixture({ targetCheckedOut: true });
    try {
      writeFileSync(join(f.repoDir, 'feature.txt'), 'local untracked content\n');
      const result = await runMergeGate(f.kanban, f.state, f.dTask, f.input);
      const state = await f.kanban.snapshot();
      const comments = state.events.filter((event) => event.kind === 'task/commented').map((event) => String(event.payload.body));
      expect(result).toBe('merged');
      expect(readFileSync(join(f.repoDir, 'feature.txt'), 'utf8')).toBe('local untracked content\n');
      expect(comments.some((body) => body.startsWith('[ff-conflict]'))).toBe(true);
      expect(state.chains.get(f.dTask.chainId)?.status).toBe('completed');
    } finally { await dispose(f); }
  }, 20_000);

  it.each(['feature.txt', 'cache/secret.txt', 'odd \"name\".txt'])('preserves ignored incoming collisions: %s', async (path) => {
    const f = await fixture({ targetCheckedOut: true });
    try {
      mkdirSync(join(f.repoDir, 'cache'), { recursive: true });
      mkdirSync(join(f.featureWorktree, 'cache'), { recursive: true });
      writeFileSync(join(f.featureWorktree, path), 'incoming tracked content\n');
      realGitRun(['add', '-f', '--', path], f.featureWorktree);
      realGitRun(['commit', '--allow-empty', '-m', 'track ignored collision'], f.featureWorktree);
      writeFileSync(join(f.repoDir, '.git', 'info', 'exclude'), '*\n');
      writeFileSync(join(f.repoDir, path), 'ignored user content\n');
      const before = realGitRun(['rev-parse', 'HEAD'], f.repoDir);
      expect(realGitRun(['status', '--porcelain=v1', '--untracked-files=all'], f.repoDir)).toBe('');
      expect(await runMergeGate(f.kanban, f.state, f.dTask, f.input)).toBe('merged');
      expect(readFileSync(join(f.repoDir, path), 'utf8')).toBe('ignored user content\n');
      expect(realGitRun(['rev-parse', 'HEAD'], f.repoDir)).toBe(before);
      expect((await f.kanban.snapshot()).events.some(e => e.kind === 'task/commented'
        && String(e.payload.body).startsWith('[ff-conflict]'))).toBe(true);
    } finally { await dispose(f); }
  }, 20_000);

  it('redacts URL credentials and token-like values from persisted Git diagnostics', async () => {
    const f = await fixture();
    try {
      const git: GitRun = (args, cwd) => {
        if (args[0] === 'remote') throw new Error('fatal: https://alice:supersecret@example.test/repo (token=ghp_abcdefghijk)');
        return realGitRun(args, cwd);
      };
      const result = await runMergeGate(f.kanban, f.state, f.dTask, f.input, git);
      const bodies = (await f.kanban.snapshot()).events.filter((event) => event.kind === 'task/commented').map((event) => String(event.payload.body));
      expect(result).toBe('failed');
      expect(bodies.join('\n')).not.toContain('supersecret');
      expect(bodies.join('\n')).not.toContain('ghp_abcdefghijk');
      expect(bodies.join('\n')).toContain('[redacted]');
    } finally { await dispose(f); }
  }, 20_000);
});
