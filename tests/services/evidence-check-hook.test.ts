// tests/services/evidence-check-hook.test.ts
// 覆盖 kanban-provider 装配路径：父卡 delegation 留痕 + issues 三级核验 → 合并汇总。
// Use minimal BoardState fixtures; replay binding cases also use temporary Git repositories.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildEvidenceCheckHook } from '../../src/services/kanban-provider.js';
import type { BoardState, Handoff, Task } from '../../src/domain/types.js';
import type { ConfigProvider } from '../../src/services/config-provider.js';

interface ReplayCfg { enabled: boolean; timeoutMs: number; allowPrefixes: string[] }
const replay = (enabled = false): ReplayCfg => ({ enabled, timeoutMs: 1000, allowPrefixes: ['npm test'] });

function fakeConfig(config: { evidenceReplay: ReplayCfg; gates?: { forbidden: string[] } }): ConfigProvider {
  return { getEffective: () => ({ evidenceReplay: config.evidenceReplay, gates: config.gates }) } as unknown as ConfigProvider;
}

function fakeState(input: {
  parents: Array<{ id: string; chainId?: string; assignee: string; mode: string; body?: string }>;
  handoffs: Map<string, Handoff>;
}): BoardState {
  const { parents, handoffs } = input;
  const tasks = new Map(parents.map((p) => [p.id, p]));
  return { tasks, handoffs, chains: new Map(), specCards: new Map() } as unknown as BoardState;
}

const noopHandoff = (metadata: Record<string, unknown>): Handoff => ({ summary: 'done', metadata, completedAt: 1 });
const dtTask = (parents: string[]): Task => ({ id: 'dt1', chainId: 'ch1', parents } as unknown as Task);

describe('buildEvidenceCheckHook（装配路径：delegation 留痕 + issues 三级核验）', () => {
  it('父卡 delegation 声明多包未派子代理 → 返回非 null 且含 delegation 留痕（differs）', async () => {
    const handoffs = new Map<string, Handoff>([
      ['d1', noopHandoff({
        delegation: {
          packages: [
            { id: 'package-0', itemIds: ['item-0'], dependsOn: [], basisRefs: ['boundary-0'] },
            { id: 'package-1', itemIds: ['item-1'], dependsOn: ['package-0'], basisRefs: ['boundary-1'] },
          ],
          attempts: [],
          recovery: { status: 'not-required', basisRefs: [], evidenceRefs: [], supportedEffort: null },
          takeover: { status: 'not-taken-over', packageIds: [], evidenceRefs: [], preservedChangeRefs: [] },
        },
      })],
    ]);
    const state = fakeState({ parents: [{ id: 'd1', assignee: 'd', mode: 'execute' }], handoffs });
    const hook = buildEvidenceCheckHook({
      configProvider: fakeConfig({ evidenceReplay: replay() }),
      snapshot: async () => state,
    });

    const summary = await hook(dtTask(['d1']), noopHandoff({ review_evidence: { issues: [] } }));
    expect(summary).not.toBeNull();
    expect(summary!.results).toHaveLength(1);
    expect(summary!.results[0]!.title).toContain('子代理留痕');
    expect(summary!.results[0]!.state).toBe('differs');
  });

  it('父卡无 delegation → issues 亦空时返回 null（旧语义不回归）', async () => {
    const handoffs = new Map<string, Handoff>([['d1', noopHandoff({})]]);
    const state = fakeState({ parents: [{ id: 'd1', assignee: 'd', mode: 'execute' }], handoffs });
    const hook = buildEvidenceCheckHook({
      configProvider: fakeConfig({ evidenceReplay: replay() }),
      snapshot: async () => state,
    });

    expect(await hook(dtTask(['d1']), noopHandoff({ review_evidence: { issues: [] } }))).toBeNull();
  });

  it('issues 非空且证据文件不可读 + 重放关闭 → 走 could-not-replay 留痕（不执行）', async () => {
    const handoffs = new Map<string, Handoff>([['d1', noopHandoff({})]]);
    const state = fakeState({ parents: [{ id: 'd1', assignee: 'd', mode: 'execute' }], handoffs });
    const hook = buildEvidenceCheckHook({
      configProvider: fakeConfig({ evidenceReplay: replay(false) }),
      snapshot: async () => state,
    });

    const summary = await hook(dtTask(['d1']), noopHandoff({
      review_evidence: {
        issues: [{
          severity: 'high', title: 'replay target', resolved: false,
          evidence: { file: '/nonexistent-evidence-file-xyz.txt', command: 'npm test', exit: 0 },
        }],
      },
    }));
    expect(summary).not.toBeNull();
    expect(summary!.results.length).toBeGreaterThanOrEqual(1);
    expect(summary!.results.some((r) => r.state === 'could-not-replay')).toBe(true);
  });

  it('snapshot 抛错 → 非阻塞返回 null（无新 throw）', async () => {
    const hook = buildEvidenceCheckHook({
      configProvider: fakeConfig({ evidenceReplay: replay() }),
      snapshot: async () => { throw new Error('snapshot boom'); },
    });

    await expect(hook(dtTask(['d1']), noopHandoff({}))).resolves.toBeNull();
  });

  it('exec 取不到（null）→ could-not-replay（不阻断）', async () => {
    const handoffs = new Map<string, Handoff>([['d1', noopHandoff({ worktree_dir: '/wt/feature' })]]);
    const state = fakeState({ parents: [{ id: 'd1', assignee: 'd', mode: 'execute' }], handoffs });
    const hook = buildEvidenceCheckHook({
      configProvider: fakeConfig({ evidenceReplay: replay(true) }),
      snapshot: async () => state,
      exec: () => null,
    });

    const summary = await hook(dtTask(['d1']), noopHandoff({
      review_evidence: {
        issues: [{
          severity: 'high', title: 'replay target', resolved: false,
          evidence: { file: '/nonexistent-evidence-file-xyz.txt', command: 'npm test', exit: 0 },
        }],
      },
    }));
    expect(summary!.results.some((r) => r.state === 'could-not-replay')).toBe(true);
  });
});


describe('buildEvidenceCheckHook bound parent-D replay', () => {
  let root: string;
  let repo: string;
  let worktree: string;
  let foreign: string;
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' });
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'bound-replay-')));
    repo = join(root, 'repo');
    worktree = join(root, 'feature');
    foreign = join(root, 'foreign');
    mkdirSync(repo);
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', 'tester');
    git(repo, 'config', 'user.email', 'tester@test');
    writeFileSync(join(repo, 'README.md'), '# test\n');
    git(repo, 'add', 'README.md');
    git(repo, 'commit', '-m', 'init');
    git(repo, 'worktree', 'add', '-b', 'feature', worktree);
    mkdirSync(foreign);
    git(foreign, 'init');
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  const review = () => noopHandoff({ review_evidence: { issues: [{
    severity: 'high', title: 'bound replay target', resolved: false,
    evidence: { file: join(root, 'missing-evidence.txt'), command: 'npm test', exit: 0 },
  }] } });

  function stateFor(target: string, wt: unknown): BoardState {
    const state = fakeState({
      parents: [{ id: 'd1', chainId: 'ch1', assignee: 'd', mode: 'execute', body: target ? `TARGET_REPO=${target}` : '' }],
      handoffs: new Map([['d1', noopHandoff({ worktree_dir: wt })]]),
    });
    state.chains.set('ch1', { id: 'ch1', title: 'chain', status: 'executing', rootTaskId: null, specCardId: 'sc1', ownerSessionId: 's', workspaceDir: root, createdAt: 1 });
    state.specCards.set('sc1', {
      id: 'sc1', chainId: 'ch1', status: 'approved',
      sections: { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' },
      attachments: [{ name: 'approved repository', kind: 'file-prefetch', ref: repo }],
      targetBranch: null, rawDialogueRef: null, approvedAt: 1, approvedBy: 'human',
    });
    return state;
  }

  it('replays against the exact canonical bound parent-D worktree', async () => {
    const alias = join(root, 'alias');
    symlinkSync(worktree, alias);
    const calls: Array<{ command: string; workdir: string }> = [];
    const hook = buildEvidenceCheckHook({
      configProvider: fakeConfig({ evidenceReplay: replay(true) }),
      snapshot: async () => stateFor(repo, alias),
      exec: () => async (req) => {
        calls.push({ command: req.command, workdir: req.workdir });
        return { exitCode: 0, signal: null, timedOut: false, output: 'PASS', durationMs: 1 };
      },
    });
    const summary = await hook(dtTask(['d1']), review());
    expect(calls).toEqual([{ command: 'npm test', workdir: realpathSync(worktree) }]);
    expect(summary?.results).toMatchObject([{ state: 'matches' }]);
  });

  it.each(['missing-target', 'unavailable-target', 'non-git-target', 'missing-worktree', 'unavailable-worktree', 'mismatched', 'whitespace', 'attacker-selected-both'])
    ('returns could-not-replay for %s with zero executor calls', async (scenario) => {
      let target = repo;
      let wt: unknown = worktree;
      if (scenario === 'missing-target') target = '';
      if (scenario === 'unavailable-target') target = join(root, 'missing-target');
      if (scenario === 'non-git-target') { target = join(root, 'plain'); mkdirSync(target); }
      if (scenario === 'missing-worktree') wt = undefined;
      if (scenario === 'unavailable-worktree') wt = join(root, 'missing-worktree');
      if (scenario === 'mismatched') wt = foreign;
      if (scenario === 'whitespace') { wt = `${foreign} `; symlinkSync(worktree, wt as string); }
      if (scenario === 'attacker-selected-both') { target = foreign; wt = foreign; }
      let calls = 0;
      let resolutions = 0;
      const hook = buildEvidenceCheckHook({
        configProvider: fakeConfig({ evidenceReplay: replay(true) }),
        snapshot: async () => stateFor(target, wt),
        exec: () => {
          resolutions++;
          return async () => {
            calls++;
            return { exitCode: 0, signal: null, timedOut: false, output: 'PASS', durationMs: 1 };
          };
        },
      });
      const summary = await hook(dtTask(['d1']), review());
      expect(summary?.results).toMatchObject([{ state: 'could-not-replay' }]);
      expect(calls).toBe(0);
      expect(resolutions).toBe(0);
    });

  it('fails closed when D names and runs a second Git repo not approved by the SpecCard', async () => {
    const calls = vi.fn(async () => ({ exitCode: 0, signal: null, timedOut: false, output: 'PASS', durationMs: 1 }));
    const hook = buildEvidenceCheckHook({
      configProvider: fakeConfig({ evidenceReplay: replay(true) }),
      snapshot: async () => stateFor(foreign, foreign),
      exec: () => calls,
    });
    const summary = await hook(dtTask(['d1']), review());
    expect(summary?.results).toMatchObject([{ state: 'could-not-replay' }]);
    expect(calls).not.toHaveBeenCalled();
  });

  it('keeps a missing executor nonblocking after a successful binding', async () => {
    const hook = buildEvidenceCheckHook({
      configProvider: fakeConfig({ evidenceReplay: replay(true) }),
      snapshot: async () => stateFor(repo, worktree),
      exec: () => null,
    });
    const summary = await hook(dtTask(['d1']), review());
    expect(summary?.results).toMatchObject([{ state: 'could-not-replay', detail: expect.stringContaining('executor unavailable') }]);
  });
});
