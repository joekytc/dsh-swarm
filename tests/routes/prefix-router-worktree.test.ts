import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import type { PlanningChecklist } from '../../src/domain/planning-checklist.js';
import { handleOpenspecRoute, OPENSPEC_FIRST_CARD } from '../../src/routes/prefix-router.js';
import { PlanningScanJournal } from '../../src/services/planning-scan-journal.js';
import { approvePlanningChecklist, acceptingV2UserQuestions } from '../helpers/planning-approval-fixture.js';

const roots: string[] = [];
const original = { ...OPENSPEC_FIRST_CARD };
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
afterEach(() => { Object.assign(OPENSPEC_FIRST_CARD, original); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
async function fixture() {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'swarm-route-bootstrap-'))); roots.push(workspace);
  const repos = ['a', 'b'].map(name => {
    const repo = join(workspace, name); mkdirSync(repo); git(repo, 'init', '-b', 'base');
    git(repo, 'config', 'user.name', 'Fixture'); git(repo, 'config', 'user.email', 'fixture@example.invalid');
    writeFileSync(join(repo, 'file'), name); git(repo, 'add', 'file'); git(repo, 'commit', '-m', 'base');
    return { repo, sha: git(repo, 'rev-parse', 'HEAD'), tree: join(repo, '.worktree', 'feat-work') };
  });
  const [a, b] = repos;
  const checklist = {
    spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
    manifest: { repo: { localPath: a!.repo, dirtyFiles: [] }, files: [] },
    clarifications: [{ q: 'scope?', a: 'implement frozen checklist' }], doubts: [], sources: [{ type: 'TAPD', url: 'https://tapd.cn/123', note: 'spec' }], prdCollection: [],
    tddPlan: { version: 1, mode: 'tdd', docsOnly: true },
    capabilities: { openspec: { layout: true, validator: 'local', state: 'available' }, skills: { installed: [], state: 'available' }, presets: { registered: [], state: 'available' }, mcp: { tapd: false, semble: false, codegraph: false }, ocr: { available: false, mode: 'degraded', state: 'degraded' } },
    targetBranch: 'feat/work', executionMode: 'in-repo-worktree', worktreeName: 'feat-work',
    targetRepos: repos.map((r, i) => ({ path: r.repo, role: i ? 'additional' : 'primary', baseBranch: 'base', targetBranch: 'feat/work', baselineSha: r.sha, mergeTarget: null, executionDir: r.tree })),
  } as unknown as PlanningChecklist;
  const approved = await approvePlanningChecklist(checklist, { repoDir: a!.repo, baselineSha: a!.sha, additionalBaselines: [b!.sha] });
  const stateDir = join(workspace, 'state'); mkdirSync(stateDir);
  const service = new KanbanService(new FileEventStore(stateDir), undefined, new PlanningScanJournal(join(stateDir, 'journal')), undefined, () => 'acceptance');
  OPENSPEC_FIRST_CARD.timeoutMs = 1; OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
  const planning = { workspaceDir: workspace, checklist: approved.checklist, checklistRef: 'projects/a/checklists/fixture.md' };
  const deps = { contractArtifactStore: approved.artifactStore, v2Admission: { mode: 'acceptance' as const }, userQuestions: acceptingV2UserQuestions, execution: { agent: { session: { id: 'live-main' } } } };
  return { workspace, repos, service, planning, deps };
}

describe('openspec approved worktree bootstrap', () => {
  it('creates both approved worktrees before publishing a chain, and rejects conflicts with recoverable retry', async () => {
    const f = await fixture(); const [a, b] = f.repos;
    const ahead = git(b!.repo, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'other work');
    git(b!.repo, 'branch', 'feat/work', ahead);
    const call = () => handleOpenspecRoute('/openspec: confirm', f.service, DEFAULT_PREFIX_ROUTES, f.planning, 'session_main', f.deps);
    const failed = await call();
    expect(failed).toMatchObject({ approved: false, reason: 'worktree-bootstrap-failed' });
    expect(failed.guidance).toMatch(/feat\/work/);
    expect((await f.service.snapshot()).chains.size).toBe(0);
    expect((await f.service.snapshot()).specCards.size).toBe(0);
    expect(git(a!.tree, 'rev-parse', 'HEAD')).toBe(a!.sha);
    git(b!.repo, 'branch', '-D', 'feat/work');
    const result = await call();
    expect(result.chainId, JSON.stringify(result)).toBeTruthy();
    expect(git(b!.tree, 'rev-parse', 'HEAD')).toBe(b!.sha);
    const state = await f.service.snapshot();
    expect(state.chains.get(result.chainId!)?.workspaceDir).toBe(f.workspace);
    expect(state.specCards.get(result.specCardId!)?.attachments.filter(item => item.kind === 'file-prefetch').map(item => item.ref)).toEqual([a!.repo, b!.repo]);
  });

  it('keeps a second chain off worktrees reserved by an active chain', async () => {
    const f = await fixture();
    const call = (ref: string) => handleOpenspecRoute('/openspec: confirm', f.service, DEFAULT_PREFIX_ROUTES,
      { ...f.planning, checklistRef: `projects/a/checklists/${ref}.md` }, 'session_main', f.deps);
    const first = await call('first');
    expect(first.chainId, JSON.stringify(first)).toBeTruthy();
    const conflict = await call('second');
    expect(conflict, JSON.stringify(conflict)).toMatchObject({ approved: false, reason: 'worktree-bootstrap-failed' });
    expect(conflict.guidance).toContain(first.chainId);
    expect((await f.service.snapshot()).chains.size).toBe(1);
    expect(await call('first')).toMatchObject({ chainId: first.chainId });
  }, 30000);

  it('keeps a different approved branch out of a nested path reserved by an active chain', async () => {
    const f = await fixture();
    const first = await handleOpenspecRoute('/openspec: confirm', f.service, DEFAULT_PREFIX_ROUTES, f.planning, 'session_main', f.deps);
    expect(first.chainId, JSON.stringify(first)).toBeTruthy();
    const draft = structuredClone(f.planning.checklist);
    delete draft.executionContract; delete draft.executionMode; delete draft.worktreeName;
    draft.targetBranch = 'feat/other';
    draft.targetRepos = draft.targetRepos!.map((repo, i) => ({ ...repo, targetBranch: 'feat/other', executionDir: join(f.repos[i]!.tree, 'nested') }));
    const approved = await approvePlanningChecklist(draft, { baselineSha: f.repos[0]!.sha, additionalBaselines: [f.repos[1]!.sha], artifactStore: f.deps.contractArtifactStore });
    const second = await handleOpenspecRoute('/openspec: confirm', f.service, DEFAULT_PREFIX_ROUTES,
      { ...f.planning, checklist: approved.checklist, checklistRef: 'projects/a/checklists/second.md' }, 'session_main', f.deps);
    expect(second, JSON.stringify(second)).toMatchObject({ approved: false, reason: 'worktree-bootstrap-failed' });
    expect(second.guidance).toContain(first.chainId);
    expect((await f.service.snapshot()).chains.size).toBe(1);
    for (const repo of f.repos) expect(git(repo.repo, 'branch', '--list', 'feat/other')).toBe('');
  }, 30000);

  it('does not create worktrees when the service admission closes after route admission', async () => {
    const f = await fixture();
    const stateDir = join(f.workspace, 'closed-state'); mkdirSync(stateDir);
    const closed = new KanbanService(new FileEventStore(stateDir), undefined, new PlanningScanJournal(join(stateDir, 'journal')), undefined, () => 'closed');
    await expect(handleOpenspecRoute('/openspec: confirm', closed, DEFAULT_PREFIX_ROUTES, f.planning, 'session_main', f.deps)).rejects.toThrow('execution-contract-v2-closed');
    expect((await closed.snapshot()).chains.size).toBe(0);
    for (const repo of f.repos) expect(git(repo.repo, 'branch', '--list', 'feat/work')).toBe('');
  });

  it('does not create worktrees when acceptance is denied', async () => {
    const f = await fixture();
    const result = await handleOpenspecRoute('/openspec: confirm', f.service, DEFAULT_PREFIX_ROUTES, f.planning, 'session_main', {
      ...f.deps, userQuestions: { ask: async () => ({ answers: [{ id: 'v2-chain-acceptance', selected: ['取消'] }] }) },
    });
    expect(result.approved).toBe(false);
    expect((await f.service.snapshot()).chains.size).toBe(0);
    for (const repo of f.repos) expect(git(repo.repo, 'branch', '--list', 'feat/work')).toBe('');
  });
});
