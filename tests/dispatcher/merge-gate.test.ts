import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveMergeInput, isAlreadyMerged, runMergeGate, realGitRun,
  reconcilePendingMerges,
  MERGE_DONE_PREFIX, MERGE_FAILED_PREFIX, type GitRun,
} from '../../src/dispatcher/merge-gate.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import type { BoardState, KanbanEvent, Task } from '../../src/domain/types.js';

function dTask(body: string): Task {
  return { id: 't_d', chainId: 'ch_1', title: 'd', body, assignee: 'd', status: 'done', mode: 'execute', priority: 1, parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [], sessionId: 'kbn-t_d', reworkOfTaskId: null, resumeSessionId: null, reviewAttempt: 0, reviewStatus: 'not-required' };
}
function stateWith(d: Task, metadata: Record<string, unknown>, events: Array<{ taskId: string | null; kind: string; payload: Record<string, unknown>; author?: string }>): BoardState {
  // 类型适配：brief fixture 的 events 元素为最小手写形（缺 seq/chainId/at，kind 为 string），
  // 与 KanbanEvent 字段不完全一致，故断言为 KanbanEvent[] 以满足 BoardState 严格类型（断言意图不变）。
  // author 为可选：未填视为 undefined（非 system），用于验证幂等门只认 system 标记。
  return { chains: new Map(), tasks: new Map([[d.id, d]]), specCards: new Map(), handoffs: new Map([[d.id, { summary: 's', metadata, completedAt: 1 }]]), auditWarnings: new Map(), events: events as KanbanEvent[] };
}
const noopKanban = { comment: async () => ({}) } as unknown as KanbanService;

describe('resolveMergeInput', () => {
  it('parses repoDir/TARGET_BRANCH/feature branch from D body + handoff', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mg-'));
    try {
      const d = dTask('TARGET_REPO=' + dir + '\nTARGET_BRANCH=main');
      const input = resolveMergeInput(d, stateWith(d, { branch: 'feat/abc' }, []), '/fallback');
      expect(input).toEqual({ repoDir: dir, targetBranch: 'main', featureBranch: 'feat/abc', greenfield: false });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('returns null when branch metadata missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mg2-'));
    try {
      const d = dTask('TARGET_REPO=' + dir + '\nTARGET_BRANCH=main');
      expect(resolveMergeInput(d, stateWith(d, {}, []), '/fallback')).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('returns null when TARGET_BRANCH marker missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mg3-'));
    try {
      const d = dTask('TARGET_REPO=' + dir);
      expect(resolveMergeInput(d, stateWith(d, { branch: 'feat/a' }, []), '/fallback')).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  // targetBranch 优先级：链规格卡 targetBranch（真源）> D 卡 body TARGET_BRANCH 文本
  function stateWithSpecCard(d: Task, card: { targetBranch: string | null } | null, metadata: Record<string, unknown>): BoardState {
    const chains = new Map([['ch_1', { id: 'ch_1', title: 'c', status: 'executing' as const, rootTaskId: null, specCardId: card ? 'sc_1' : null, ownerSessionId: 's', workspaceDir: null, createdAt: 1 }]]);
    const specCards = card ? new Map([['sc_1', { id: 'sc_1', chainId: 'ch_1', status: 'approved' as const, sections: { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, attachments: [], targetBranch: card.targetBranch, rawDialogueRef: null, approvedAt: 1, approvedBy: 'human' }]]) : new Map();
    return { chains, tasks: new Map([[d.id, d]]), specCards, handoffs: new Map([[d.id, { summary: 's', metadata, completedAt: 1 }]]), auditWarnings: new Map(), events: [] };
  }
  it('prefers spec card targetBranch field over body text', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mg4-'));
    try {
      const d = dTask('TARGET_REPO=' + dir + '\nTARGET_BRANCH=bodymain');
      const input = resolveMergeInput(d, stateWithSpecCard(d, { targetBranch: 'specmain' }, { branch: 'feat/a' }), '/fallback');
      expect(input?.targetBranch).toBe('specmain');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('falls back to body text when spec card field absent/null', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mg5-'));
    try {
      const d = dTask('TARGET_REPO=' + dir + '\nTARGET_BRANCH=main');
      expect(resolveMergeInput(d, stateWithSpecCard(d, { targetBranch: null }, { branch: 'feat/a' }), '/fallback')?.targetBranch).toBe('main');
      expect(resolveMergeInput(d, stateWithSpecCard(d, null, { branch: 'feat/a' }), '/fallback')?.targetBranch).toBe('main');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('isAlreadyMerged', () => {
  const gitFail: GitRun = () => { throw new Error('exit 1'); };
  it('true when a [merge-done] comment exists (system author)', () => {
    const d = dTask('');
    const st = stateWith(d, { branch: 'f' }, [{ taskId: 't_d', kind: 'task/commented', author: 'system', payload: { body: '[merge-done] merged' } }]);
    expect(isAlreadyMerged(st, 't_d', '/r', 'main', 'f', gitFail)).toBe(true);
  });
  it('false when [merge-done] comment forged by a role (non-system author)', () => {
    const d = dTask('');
    const st = stateWith(d, { branch: 'f' }, [{ taskId: 't_d', kind: 'task/commented', author: 'd', payload: { body: '[merge-done] fake' } }]);
    expect(isAlreadyMerged(st, 't_d', '/r', 'main', 'f', gitFail)).toBe(false);
  });
  it('true when branch is ancestor of target (git exit 0)', () => {
    const d = dTask('');
    const okGit: GitRun = () => '';
    expect(isAlreadyMerged(stateWith(d, { branch: 'f' }, []), 't_d', '/r', 'main', 'f', okGit)).toBe(true);
  });
  it('false when neither (git exits non-zero, no comment)', () => {
    const d = dTask('');
    expect(isAlreadyMerged(stateWith(d, { branch: 'f' }, []), 't_d', '/r', 'main', 'f', gitFail)).toBe(false);
  });
});

describe('runMergeGate', () => {
  it('runs checkout/merge/push and records [merge-done]', async () => {
    const calls: string[][] = [];
    // 类型/逻辑适配：mock 对 merge-base 抛错模拟「feature 非 target 祖先」（未合并，幂等门通过），
    // 仅 rev-parse 返回 hash；否则 merge-base 返回 ''（exit 0）会被 isAlreadyMerged 判为已合并 → 短路 skipped。
    const git: GitRun = (a) => { calls.push(a); if (a[0] === 'merge-base') throw new Error('exit 1'); if (a[0] === 'rev-parse') return 'abc123'; return ''; };
    const d = dTask('');
    const comments: string[] = [];
    const kanban = { comment: async (_t: string, b: string) => { comments.push(b); } } as unknown as KanbanService;
    const r = await runMergeGate(kanban, stateWith(d, { branch: 'f' }, []), d, { repoDir: '/r', targetBranch: 'main', featureBranch: 'f', greenfield: false }, git);
    expect(r).toBe('merged');
    // 断言含前置幂等门 git merge-base 调用（顺序：merge-base → checkout → merge → push → rev-parse）
    expect(calls.map((a) => a[0])).toEqual(['merge-base', 'checkout', 'merge', 'push', 'rev-parse']);
    expect(comments[0]).toContain(MERGE_DONE_PREFIX);
  });
  it('records [merge-failed] without throwing on git error', async () => {
    const git: GitRun = () => { throw new Error('conflict'); };
    const d = dTask('');
    const comments: string[] = [];
    const kanban = { comment: async (_t: string, b: string) => { comments.push(b); } } as unknown as KanbanService;
    const r = await runMergeGate(kanban, stateWith(d, { branch: 'f' }, []), d, { repoDir: '/r', targetBranch: 'main', featureBranch: 'f', greenfield: false }, git);
    expect(r).toBe('failed');
    expect(comments[0]).toContain(MERGE_FAILED_PREFIX);
  });
  it('skips when already merged (no git calls)', async () => {
    const git: GitRun = () => { throw new Error('should not run'); };
    const d = dTask('');
    const st = stateWith(d, { branch: 'f' }, [{ taskId: 't_d', kind: 'task/commented', author: 'system', payload: { body: '[merge-done] x' } }]);
    const r = await runMergeGate(noopKanban, st, d, { repoDir: '/r', targetBranch: 'main', featureBranch: 'f', greenfield: false }, git);
    expect(r).toBe('skipped');
  });
});

describe('greenfield 首合入基线', () => {
  it('resolveMergeInput 解析 GREENFIELD=1 → greenfield:true', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mgf-'));
    try {
      const d = dTask('TARGET_REPO=' + dir + '\nTARGET_BRANCH=main\nGREENFIELD=1');
      const input = resolveMergeInput(d, stateWith(d, { branch: 'feat/init' }, []), '/fallback');
      expect(input).toEqual({ repoDir: dir, targetBranch: 'main', featureBranch: 'feat/init', greenfield: true });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('runMergeGate: greenfield 且 target 分支不存在 → 以 feature 建基线', async () => {
    const calls: string[][] = [];
    const git: GitRun = (a) => {
      calls.push(a);
      if (a[0] === 'merge-base') throw new Error('exit 1');
      if (a[0] === 'rev-parse' && a[1] === '--verify') throw new Error('exit 1');
      if (a[0] === 'rev-parse') return 'abc123';
      return '';
    };
    const d = dTask('');
    const comments: string[] = [];
    const kanban = { comment: async (_t: string, b: string) => { comments.push(b); } } as unknown as KanbanService;
    const r = await runMergeGate(kanban, stateWith(d, { branch: 'f' }, []), d, { repoDir: '/r', targetBranch: 'main', featureBranch: 'f', greenfield: true }, git);
    expect(r).toBe('merged');
    expect(calls.map((a) => a[0])).toEqual(['merge-base', 'rev-parse', 'branch', 'push', 'rev-parse']);
    expect(comments[0]).toContain('greenfield baseline');
  });
  it('runMergeGate: greenfield 但 target 已存在 → 走既有 merge 路径', async () => {
    const calls: string[][] = [];
    const git: GitRun = (a) => {
      calls.push(a);
      if (a[0] === 'merge-base') throw new Error('exit 1');
      if (a[0] === 'rev-parse' && a[1] === '--verify') return 't';
      if (a[0] === 'rev-parse') return 'x';
      return '';
    };
    const d = dTask('');
    const r = await runMergeGate(noopKanban, stateWith(d, { branch: 'f' }, []), d, { repoDir: '/r', targetBranch: 'main', featureBranch: 'f', greenfield: true }, git);
    expect(r).toBe('merged');
    expect(calls.map((a) => a[0])).toEqual(['merge-base', 'rev-parse', 'checkout', 'merge', 'push', 'rev-parse']);
  });
  it('real git: greenfield 基线端到端（无 mock，覆盖 linked-worktree 免 checkout 建分支）', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'mg-real-'));
    const originDir = mkdtempSync(join(tmpdir(), 'mg-origin-'));
    try {
      // 1) 建本地仓库 + 初始提交（默认分支 master）
      realGitRun(['init', '-b', 'master'], repoDir);
      realGitRun(['config', 'user.name', 'Test User'], repoDir);
      realGitRun(['config', 'user.email', 'test@example.com'], repoDir);
      writeFileSync(join(repoDir, 'README.md'), '# t\n');
      realGitRun(['add', '.'], repoDir);
      realGitRun(['commit', '-m', 'initial'], repoDir);
      // 2) bare origin 远端
      realGitRun(['init', '--bare', originDir], repoDir);
      realGitRun(['remote', 'add', 'origin', originDir], repoDir);
      // 3) feature 分支：仅 branch 不 checkout（复刻 linked worktree 中分支已被检出的真实形态）
      realGitRun(['branch', 'feat/init'], repoDir);
      const comments: string[] = [];
      const kanban = { comment: async (_t: string, b: string) => { comments.push(b); } } as unknown as KanbanService;
      // 4) target=main 尚不存在：merge-base --is-ancestor 抛错 → 走 greenfield 基线路径
      const r = await runMergeGate(kanban, stateWith(dTask(''), { branch: 'feat/init' }, []), dTask(''),
        { repoDir, targetBranch: 'main', featureBranch: 'feat/init', greenfield: true }, realGitRun);
      expect(r).toBe('merged');
      expect(realGitRun(['rev-parse', 'main'], repoDir)).toBe(realGitRun(['rev-parse', 'feat/init'], repoDir));
      expect(comments[0]).toContain(MERGE_DONE_PREFIX);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(originDir, { recursive: true, force: true });
    }
  });
});

// merge-done downgraded 因果标记：最近 DT review/passed 为收敛闸降级（payload.evidence.downgraded 留痕）
// → merge-done 末尾追加标记，审计可辨「因降级而合入」；真 pass 不带标记。
describe('runMergeGate downgraded 因果标记', () => {
  function dtTask(): Task {
    return { id: 't_dt', chainId: 'ch_1', title: 'dt', body: '', assignee: 'dt', status: 'done', mode: 'review-impl', priority: 1, parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [], sessionId: 'kbn-t_dt', reworkOfTaskId: null, resumeSessionId: null, reviewAttempt: 0, reviewStatus: 'not-required' };
  }
  function stateWithDt(d: Task, downgraded: boolean): BoardState {
    const st = stateWith(d, { branch: 'f' }, [
      { taskId: 't_dt', kind: 'review/passed', payload: { reviewTaskId: 't_dt', evidence: downgraded ? { verdict: 'pass', issues: [], downgraded: { from: 'fail', reason: '旧账清零（收敛闸）' } } : { verdict: 'pass', issues: [] } } },
    ]);
    (st.tasks as Map<string, Task>).set('t_dt', dtTask());
    return st;
  }
  const mergeGit: GitRun = (a) => { if (a[0] === 'merge-base') throw new Error('exit 1'); if (a[0] === 'rev-parse') return 'abc123'; return ''; };

  it('DT pass 为收敛闸降级 → merge-done 末尾带 downgraded 标记', async () => {
    const d = dTask('');
    const comments: string[] = [];
    const kanban = { comment: async (_t: string, b: string) => { comments.push(b); } } as unknown as KanbanService;
    const r = await runMergeGate(kanban, stateWithDt(d, true), d, { repoDir: '/r', targetBranch: 'main', featureBranch: 'f', greenfield: false }, mergeGit);
    expect(r).toBe('merged');
    expect(comments[0]).toContain(MERGE_DONE_PREFIX);
    expect(comments[0]).toContain('（verdict=downgraded pass，收敛闸降级通过后合入）');
  });
  it('DT pass 非降级 → merge-done 不带标记', async () => {
    const d = dTask('');
    const comments: string[] = [];
    const kanban = { comment: async (_t: string, b: string) => { comments.push(b); } } as unknown as KanbanService;
    const r = await runMergeGate(kanban, stateWithDt(d, false), d, { repoDir: '/r', targetBranch: 'main', featureBranch: 'f', greenfield: false }, mergeGit);
    expect(r).toBe('merged');
    expect(comments[0]).not.toContain('downgraded');
  });
  it('链外/PT 的 review/passed 不影响判定（按链 + dt/review-impl 过滤）', async () => {
    const d = dTask('');
    // 事件指向其他链的任务（tasks 表无此 id）→ 视为无 DT pass → 无标记
    const st = stateWith(d, { branch: 'f' }, [
      { taskId: 't_other', kind: 'review/passed', payload: { reviewTaskId: 't_other', evidence: { verdict: 'pass', issues: [], downgraded: { from: 'fail', reason: 'x' } } } },
    ]);
    const comments: string[] = [];
    const kanban = { comment: async (_t: string, b: string) => { comments.push(b); } } as unknown as KanbanService;
    await runMergeGate(kanban, st, d, { repoDir: '/r', targetBranch: 'main', featureBranch: 'f', greenfield: false }, mergeGit);
    expect(comments[0]).not.toContain('downgraded');
  });
});

// 启动补扫对账：dispatcher 未启动期间完成的链错过合入钩子，启动时按留痕判定补跑。
describe('reconcilePendingMerges 启动补扫', () => {
  function chainState(d: Task, status: 'completed' | 'executing', events: Array<{ taskId: string | null; kind: string; payload: Record<string, unknown>; author?: string }>): BoardState {
    const chains = new Map([['ch_1', { id: 'ch_1', title: 'c', status, rootTaskId: null, specCardId: null, ownerSessionId: 's', workspaceDir: null, createdAt: 1 }]]);
    return { chains, tasks: new Map([[d.id, d]]), specCards: new Map(), handoffs: new Map([[d.id, { summary: 's', metadata: { branch: 'feat/init' }, completedAt: 1 }]]), auditWarnings: new Map(), events: events as KanbanEvent[] };
  }
  function snapshotKanban(state: BoardState, comments: string[]): KanbanService {
    return { snapshot: async () => state, comment: async (_t: string, b: string) => { comments.push(b); } } as unknown as KanbanService;
  }
  // 真实仓库夹具：master 初始提交 + bare origin + feature 分支未检出（复刻 linked worktree 形态）。
  // mergeDAfterReview 内部走默认 realGitRun，故用真仓库而非 mock git。
  function initRepo(): { repoDir: string; originDir: string } {
    const repoDir = mkdtempSync(join(tmpdir(), 'rc-repo-'));
    const originDir = mkdtempSync(join(tmpdir(), 'rc-origin-'));
    realGitRun(['init', '-b', 'master'], repoDir);
    realGitRun(['config', 'user.name', 'Test User'], repoDir);
    realGitRun(['config', 'user.email', 'test@example.com'], repoDir);
    writeFileSync(join(repoDir, 'README.md'), '# t\n');
    realGitRun(['add', '.'], repoDir);
    realGitRun(['commit', '-m', 'initial'], repoDir);
    realGitRun(['init', '--bare', originDir], repoDir);
    realGitRun(['remote', 'add', 'origin', originDir], repoDir);
    realGitRun(['branch', 'feat/init'], repoDir);
    return { repoDir, originDir };
  }

  it('(a) completed 链 + D done + 无合入痕 → 补跑 merge（真 git 合入留 [merge-done]）', async () => {
    const { repoDir, originDir } = initRepo();
    const dir = mkdtempSync(join(tmpdir(), 'rc-log-'));
    try {
      const d = dTask('TARGET_REPO=' + repoDir + '\nTARGET_BRANCH=main\nGREENFIELD=1');
      const comments: string[] = [];
      const logFile = join(dir, 'reconcile.log');
      const reran = await reconcilePendingMerges(snapshotKanban(chainState(d, 'completed', []), comments), chainState(d, 'completed', []), '/fallback', logFile);
      expect(reran).toEqual(['ch_1']);
      expect(comments[0]).toContain(MERGE_DONE_PREFIX);
      expect(realGitRun(['rev-parse', 'main'], repoDir)).toBe(realGitRun(['rev-parse', 'feat/init'], repoDir));
      expect(readFileSync(logFile, 'utf8')).toContain('rerun chain=ch_1 result=merged');
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(originDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('(b) 已有 system [merge-done] 痕 → 跳过不重跑（无 git 调用无新评论）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rc-log2-'));
    try {
      const d = dTask('TARGET_REPO=/nonexistent\nTARGET_BRANCH=main');
      const events = [{ taskId: 't_d', kind: 'task/commented', author: 'system', payload: { body: '[merge-done] merged f → main' } }];
      const comments: string[] = [];
      const reran = await reconcilePendingMerges(snapshotKanban(chainState(d, 'completed', events), comments), chainState(d, 'completed', events), '/fallback', join(dir, 'reconcile.log'));
      expect(reran).toEqual([]);
      expect(comments).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('(c) 非 completed 链（executing）→ 忽略', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rc-log3-'));
    try {
      const d = dTask('TARGET_REPO=/nonexistent\nTARGET_BRANCH=main');
      const comments: string[] = [];
      const reran = await reconcilePendingMerges(snapshotKanban(chainState(d, 'executing', []), comments), chainState(d, 'executing', []), '/fallback', join(dir, 'reconcile.log'));
      expect(reran).toEqual([]);
      expect(comments).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('completed 链无 D(execute) done 卡 → 记日志跳过', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rc-log4-'));
    try {
      // D 卡为 blocked（非 done）→ 视为无 D done 卡，跳过并留日志
      const d = { ...dTask('TARGET_REPO=/nonexistent\nTARGET_BRANCH=main'), status: 'blocked' as const };
      const comments: string[] = [];
      const logFile = join(dir, 'reconcile.log');
      const reran = await reconcilePendingMerges(snapshotKanban(chainState(d, 'completed', []), comments), chainState(d, 'completed', []), '/fallback', logFile);
      expect(reran).toEqual([]);
      expect(comments).toEqual([]);
      expect(readFileSync(logFile, 'utf8')).toContain('no done D(execute) card');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
