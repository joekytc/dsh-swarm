import { describe, it, expect } from 'vitest';
import { evaluateChecklistLifecycle, commitDiffProvesTransition, checklistStageOf, type ChecklistLifecycleDeps } from '../../src/services/checklist-lifecycle.js';
import type { BoardState, Chain, Handoff, KanbanEvent, Task } from '../../src/domain/types.js';
import type { OpenSpecChecklistContractV1 } from '../../src/domain/openspec-checklist.js';

const contract: OpenSpecChecklistContractV1 = {
  checklistContractVersion: 1,
  artifactsPath: '/repo/openspec/changes/add-tab',
  tasksPath: '/repo/openspec/changes/add-tab/tasks.md',
  taskRefs: ['1.1', '1.2'],
};

const checkedAll = '- [x] Add model <!-- dsh-task:1.1 -->\n- [x] Add tests <!-- dsh-task:1.2 -->';
const partiallyChecked = '- [x] Add model <!-- dsh-task:1.1 -->\n- [ ] Add tests <!-- dsh-task:1.2 -->';

const diffAll = [
  '--- a/openspec/changes/add-tab/tasks.md',
  '+++ b/openspec/changes/add-tab/tasks.md',
  '@@ -1,2 +1,2 @@',
  '-- [ ] Add model <!-- dsh-task:1.1 -->',
  '+- [x] Add model <!-- dsh-task:1.1 -->',
  '-- [ ] Add tests <!-- dsh-task:1.2 -->',
  '+- [x] Add tests <!-- dsh-task:1.2 -->',
].join('\n');

function makeTask(overrides: Partial<Task> & { id: string; assignee: Task['assignee']; mode: Task['mode'] }): Task {
  return {
    chainId: 'ch-1', title: overrides.id, body: '', status: 'running', priority: 1,
    parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [],
    sessionId: '', reworkOfTaskId: null, resumeSessionId: null, reviewAttempt: 0,
    reviewStatus: 'not-required', ...overrides,
  };
}

function makeState(options: {
  chain?: Partial<Chain>;
  tasks: Task[];
  handoffs?: Record<string, Handoff>;
}): BoardState {
  const chain: Chain = {
    id: 'ch-1', title: 'c', status: 'executing', rootTaskId: null, specCardId: null,
    ownerSessionId: 's', workspaceDir: '/repo', checklistContractVersion: 1, createdAt: 1,
    ...options.chain,
  };
  return {
    chains: new Map([[chain.id, chain]]),
    tasks: new Map(options.tasks.map((t) => [t.id, t])),
    specCards: new Map(),
    handoffs: new Map(Object.entries(options.handoffs ?? {})),
    auditWarnings: new Map(),
    events: [],
  };
}

const pHandoff: Handoff = { summary: 'plan', metadata: { checklist_contract: contract }, completedAt: 1 };
const WORKTREE = '/repo/.worktrees/feat';

/** v1 完整链：P done 带合同；D/DT/W3 各一张卡（W3 语义父=D 通过 parents 表达）。 */
function v1State(tasks: Task[], handoffs: Record<string, Handoff> = { p1: pHandoff }): BoardState {
  return makeState({ tasks: [
    makeTask({ id: 'p1', assignee: 'p', mode: 'openspec', status: 'done' }),
    ...tasks,
  ], handoffs });
}

const baseDeps = (files: Record<string, string | null>, diffs: Record<string, string | null> = {}) => ({
  resolveExecutionDir: () => WORKTREE,
  readText: (p: string) => p in files ? files[p] ?? null : null,
  readCommitDiff: (hash: string) => diffs[hash] ?? null,
});

describe('commitDiffProvesTransition', () => {
  it('要求逐 ref 同时出现 [ ] 移除行与 [x] 勾选行（CRLF 归一）', () => {
    expect(commitDiffProvesTransition(diffAll, '1.1')).toBe(true);
    expect(commitDiffProvesTransition(diffAll.replaceAll('\n', '\r\n'), '1.2')).toBe(true);
    expect(commitDiffProvesTransition(diffAll, '9.9')).toBe(false);
    // 只有 +[x] 无 -[ ]（如新增文件即勾选）不算证明转移
    expect(commitDiffProvesTransition('+- [x] A <!-- dsh-task:1.1 -->', '1.1')).toBe(false);
    // 嵌套列表行同样可证（diff 行 = 前缀字符 + 原行内容）
    expect(commitDiffProvesTransition('-  - [ ] A <!-- dsh-task:x -->\n+  - [x] A <!-- dsh-task:x -->', 'x')).toBe(true);
    // ref 边界：1.10 不得被 1.1 的正则误证
    expect(commitDiffProvesTransition('-- [ ] A <!-- dsh-task:1.10 -->\n+- [x] A <!-- dsh-task:1.10 -->', '1.1')).toBe(false);
  });
});

describe('checklistStageOf', () => {
  const state = v1State([
    makeTask({ id: 'd1', assignee: 'd', mode: 'execute', status: 'done' }),
    makeTask({ id: 'w3', assignee: 'w', mode: 'kb' }),
    makeTask({ id: 'w2', assignee: 'w', mode: 'kb', parents: ['p1'] }),
  ], { p1: pHandoff, d1: { summary: 'impl', metadata: {}, completedAt: 2 } });
  it('d:execute=D、dt=DT、w:kb 语义父 D=W3；W2（父 P 语义）与 P/PT 不适用', () => {
    expect(checklistStageOf(state.tasks.get('d1')!, state)).toBe('d');
    expect(checklistStageOf(makeTask({ id: 'dt1', assignee: 'dt', mode: 'review-impl' }), state)).toBe('dt');
    expect(checklistStageOf(state.tasks.get('w3')!, state)).toBe('w3');
    // 链上 D 已终态 → w:kb 一律按 W3 语义（semanticParentDeps 与 parents 无关）
    expect(checklistStageOf(state.tasks.get('w2')!, state)).toBe('w3');
    expect(checklistStageOf(state.tasks.get('p1')!, state)).toBeNull();
    expect(checklistStageOf(makeTask({ id: 'pt1', assignee: 'pt', mode: 'review-plan' }), state)).toBeNull();
  });
});

describe('evaluateChecklistLifecycle', () => {
  it('D v1：worktree 全勾 + 绑定提交含逐 ref 转移 → ok', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const state = v1State([d], { p1: pHandoff });
    const handoff: Handoff = { summary: 'impl', metadata: { worktree_dir: WORKTREE, commit_hash: 'abc123', changed_files: ['src/model.ts', 'openspec/changes/add-tab/tasks.md'] }, completedAt: 2 };
    const verdict = await evaluateChecklistLifecycle(d, handoff, state, baseDeps(
      { [WORKTREE + '/openspec/changes/add-tab/tasks.md']: checkedAll },
      { abc123: diffAll },
    ));
    expect(verdict).toEqual({ ok: true });
  });

  it('D v1 未勾完 → checklist-incomplete（逐 ref 列出）且不读提交', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const state = v1State([d]);
    const handoff: Handoff = { summary: 'impl', metadata: { worktree_dir: WORKTREE, commit_hash: 'abc123' }, completedAt: 2 };
    let diffReads = 0;
    const verdict = await evaluateChecklistLifecycle(d, handoff, state, {
      resolveExecutionDir: () => WORKTREE,
      readText: () => partiallyChecked,
      readCommitDiff: () => { diffReads += 1; return diffAll; },
    });
    expect(verdict).toEqual({ ok: false, reason: 'checklist-incomplete: 1.2' });
    expect(diffReads).toBe(0);
  });

  it('D v1 文件已全勾但绑定提交无转移 diff → checklist-commit-mismatch', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const state = v1State([d]);
    const handoff: Handoff = { summary: 'impl', metadata: { worktree_dir: WORKTREE, commit_hash: 'feedface', changed_files: ['src/model.ts', 'openspec/changes/add-tab/tasks.md'] }, completedAt: 2 };
    const verdict = await evaluateChecklistLifecycle(d, handoff, state, baseDeps(
      { [WORKTREE + '/openspec/changes/add-tab/tasks.md']: checkedAll },
      { feedface: 'diff --git a b\n--- a/tasks.md\n+++ b/tasks.md\n' },
    ));
    expect(verdict).toEqual({ ok: false, reason: 'checklist-commit-mismatch: 1.1, 1.2' });
  });

  it('D 普通轮要求 bound commit 同时列出 tasks.md 与实现文件', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const state = v1State([d]);
    const read = (changedFiles: string[]) => evaluateChecklistLifecycle(
      d,
      { summary: 'impl', metadata: { worktree_dir: WORKTREE, commit_hash: 'abc123', changed_files: changedFiles }, completedAt: 2 },
      state,
      baseDeps({ [WORKTREE + '/openspec/changes/add-tab/tasks.md']: checkedAll }, { abc123: diffAll }),
    );
    expect(await read(['src/model.ts'])).toEqual({ ok: false, reason: 'checklist-commit-pair-mismatch: implementation and tasks.md must share the bound commit' });
    expect(await read(['openspec/changes/add-tab/tasks.md'])).toEqual({ ok: false, reason: 'checklist-commit-pair-mismatch: implementation and tasks.md must share the bound commit' });
    expect(await read(['README.md', 'openspec/changes/add-tab/tasks.md'])).toEqual({ ok: false, reason: 'checklist-commit-pair-mismatch: implementation and tasks.md must share the bound commit' });
    expect(await read(['src/model.ts', 'openspec/changes/add-tab/tasks.md'])).toEqual({ ok: true });
  });

  it.each(['lib/model.dart', 'build.gradle.kts', 'src/main/Model.scala'])(
    'D 普通轮识别 %s 为实现文件并要求与 tasks.md 同提交',
    async (implementationFile) => {
      const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
      const state = v1State([d]);
      const read = (changedFiles: string[]) => evaluateChecklistLifecycle(
        d,
        { summary: 'impl', metadata: { worktree_dir: WORKTREE, commit_hash: 'abc123', changed_files: changedFiles }, completedAt: 2 },
        state,
        baseDeps({ [WORKTREE + '/openspec/changes/add-tab/tasks.md']: checkedAll }, { abc123: diffAll }),
      );
      expect(await read([implementationFile])).toEqual({ ok: false, reason: 'checklist-commit-pair-mismatch: implementation and tasks.md must share the bound commit' });
      expect(await read([implementationFile, 'openspec/changes/add-tab/tasks.md'])).toEqual({ ok: true });
    },
  );

  it('D v1 rejects changed_files strings with an actionable list-shape error', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const verdict = await evaluateChecklistLifecycle(
      d,
      { summary: 'impl', metadata: { worktree_dir: WORKTREE, commit_hash: 'abc123', changed_files: 'src/model.ts,openspec/changes/add-tab/tasks.md' }, completedAt: 2 },
      v1State([d]),
      baseDeps(
        { [WORKTREE + '/openspec/changes/add-tab/tasks.md']: checkedAll },
        { abc123: diffAll },
      ),
    );
    expect(verdict).toEqual({ ok: false, reason: 'checklist-changed-files-invalid: v1 D requires changed_files as a non-empty array of repo-relative paths' });
  });

  it('纯文档 tdd.skipped 豁免实现文件配对，但仍要求 tasks.md checkbox diff', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const verdict = await evaluateChecklistLifecycle(
      d,
      { summary: 'docs', metadata: { worktree_dir: WORKTREE, commit_hash: 'abc123', changed_files: ['openspec/changes/add-tab/tasks.md', 'README.md'], tdd: { skipped: { reason: 'documentation only' } } }, completedAt: 2 },
      v1State([d]),
      baseDeps({ [WORKTREE + '/openspec/changes/add-tab/tasks.md']: checkedAll }, { abc123: diffAll }),
    );
    expect(verdict).toEqual({ ok: true });
    const missingTransition = await evaluateChecklistLifecycle(
      d,
      { summary: 'docs', metadata: { worktree_dir: WORKTREE, commit_hash: 'abc123', changed_files: ['openspec/changes/add-tab/tasks.md', 'README.md'], tdd: { skipped: { reason: 'documentation only' } } }, completedAt: 2 },
      v1State([d]),
      baseDeps({ [WORKTREE + '/openspec/changes/add-tab/tasks.md']: checkedAll }, { abc123: 'diff --git a b\n--- a/tasks.md\n+++ b/tasks.md\n' }),
    );
    expect(missingTransition).toEqual({ ok: false, reason: 'checklist-commit-mismatch: 1.1, 1.2' });
  });

  it('D v1 rejects tdd.skipped when changed_files includes implementation code', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const verdict = await evaluateChecklistLifecycle(
      d,
      { summary: 'impl', metadata: { worktree_dir: WORKTREE, commit_hash: 'abc123', changed_files: ['src/model.ts', 'openspec/changes/add-tab/tasks.md'], tdd: { skipped: { reason: 'documentation only' } } }, completedAt: 2 },
      v1State([d]),
      baseDeps(
        { [WORKTREE + '/openspec/changes/add-tab/tasks.md']: checkedAll },
        { abc123: diffAll },
      ),
    );
    expect(verdict).toEqual({ ok: false, reason: 'checklist-tdd-skipped-invalid: tdd.skipped is only allowed when changed_files contains docs/config paths only' });
  });

  it('linked rework preserves checked items and proves a new repair commit for current issue refs', async () => {
    const original = makeTask({ id: 'd-original', assignee: 'd', mode: 'execute', status: 'done' });
    const review = makeTask({ id: 'dt-review', assignee: 'dt', mode: 'review-impl', status: 'done', parents: ['d-original'] });
    const rework = makeTask({ id: 'd-rework', assignee: 'd', mode: 'execute', reworkOfTaskId: 'd-original' }) as Task & { reworkReviewTaskId: string };
    rework.reworkReviewTaskId = 'dt-review';
    const reviewEvent: KanbanEvent = {
      seq: 1, chainId: 'ch-1', taskId: 'dt-review', kind: 'review/failed', author: 'system', at: 1,
      payload: { targetTaskId: 'd-original', evidence: { verdict: 'fail', issues: [{ severity: 'high', title: 'Add tests', detail: 'Missing coverage', refs: ['1.2'], resolved: false }] } },
    };
    const state = v1State([original, review, rework]);
    state.events.push(reviewEvent);
    state.handoffs.set(original.id, { summary: 'original', metadata: { commit_hash: 'deafbeef' }, completedAt: 1 });
    const repairDiff = 'diff --git a/src/tests.ts b/src/tests.ts\n+const regression = true;';
    const verdict = await evaluateChecklistLifecycle(
      rework,
      { summary: 'rework', metadata: { worktree_dir: WORKTREE, commit_hash: 'abc123', changed_files: ['src/tests.ts'] }, completedAt: 2 },
      state,
      baseDeps({ [WORKTREE + '/openspec/changes/add-tab/tasks.md']: checkedAll }, { abc123: repairDiff }),
    );
    expect(verdict).toEqual({ ok: true });

    const missingRepairDiff = await evaluateChecklistLifecycle(
      rework,
      { summary: 'rework', metadata: { worktree_dir: WORKTREE, commit_hash: 'abc123', changed_files: ['src/tests.ts'] }, completedAt: 2 },
      state,
      baseDeps({ [WORKTREE + '/openspec/changes/add-tab/tasks.md']: checkedAll }, { abc123: '' }),
    );
    expect(missingRepairDiff).toEqual({ ok: false, reason: 'checklist-rework-commit-mismatch: bound commit has no repair changes outside tasks.md' });

    const reusedSource = await evaluateChecklistLifecycle(
      rework,
      { summary: 'rework', metadata: { worktree_dir: WORKTREE, commit_hash: 'deafbeef', changed_files: ['src/tests.ts'] }, completedAt: 2 },
      state,
      baseDeps({ [WORKTREE + '/openspec/changes/add-tab/tasks.md']: checkedAll }, { deafbeef: repairDiff }),
    );
    expect(reusedSource).toEqual({ ok: false, reason: 'checklist-rework-commit-invalid: repair must bind a new commit after a completed source D' });

    const outOfScopeState = v1State([original, review, rework]);
    outOfScopeState.events.push({
      ...reviewEvent,
      payload: { targetTaskId: 'd-original', evidence: { verdict: 'fail', issues: [{ severity: 'high', title: 'Wrong ref', detail: 'outside contract', refs: ['9.9'], resolved: false }] } },
    });
    const outOfScope = await evaluateChecklistLifecycle(
      rework,
      { summary: 'rework', metadata: { worktree_dir: WORKTREE, commit_hash: 'abc123', changed_files: ['src/tests.ts'] }, completedAt: 2 },
      outOfScopeState,
      baseDeps({ [WORKTREE + '/openspec/changes/add-tab/tasks.md']: checkedAll }, { abc123: diffAll }),
    );
    expect(outOfScope).toEqual({ ok: false, reason: 'checklist-rework-refs-out-of-scope: 9.9' });
  });

  it('DT follow-up cannot pass without resolved evidence for the linked repair refs', async () => {
    const original = makeTask({ id: 'original', assignee: 'd', mode: 'execute', status: 'done' });
    const review = makeTask({ id: 'review', assignee: 'dt', mode: 'review-impl', status: 'done', parents: [original.id] });
    const rework = makeTask({ id: 'repair', assignee: 'd', mode: 'execute', status: 'done', reworkOfTaskId: original.id, reworkReviewTaskId: review.id });
    const followup = makeTask({ id: 'followup', assignee: 'dt', mode: 'review-impl', parents: [rework.id] });
    const state = v1State([original, review, rework, followup]);
    state.events.push({ seq: 1, chainId: 'ch-1', taskId: review.id, kind: 'review/failed', author: 'system', at: 1,
      payload: { targetTaskId: original.id, evidence: { issues: [{ refs: ['1.2'], resolved: false }] } } });
    const deps = baseDeps({ [WORKTREE + '/openspec/changes/add-tab/tasks.md']: checkedAll });
    const handoff = (issues: unknown[]): Handoff => ({ summary: 'review', metadata: { review_evidence: { verdict: 'pass', issues } }, completedAt: 3 });
    expect(await evaluateChecklistLifecycle(followup, handoff([]), state, deps)).toEqual({ ok: false, reason: 'checklist-rework-review-unresolved: 1.2' });
    expect(await evaluateChecklistLifecycle(followup, handoff([{ refs: ['1.2'], resolved: false }]), state, deps)).toEqual({ ok: false, reason: 'checklist-rework-review-unresolved: 1.2' });
    expect(await evaluateChecklistLifecycle(followup, handoff([{ refs: ['1.2'], resolved: true }]), state, deps)).toEqual({ ok: true });
  });

  it('linked v1 rework rejects unresolved review issues without refs even when the snapshot is already checked', async () => {
    const original = makeTask({ id: 'd-original', assignee: 'd', mode: 'execute', status: 'done' });
    const review = makeTask({ id: 'dt-review', assignee: 'dt', mode: 'review-impl', status: 'done', parents: ['d-original'] });
    const rework = makeTask({ id: 'd-rework', assignee: 'd', mode: 'execute', reworkOfTaskId: 'd-original' }) as Task & { reworkReviewTaskId: string };
    rework.reworkReviewTaskId = 'dt-review';
    const state = v1State([original, review, rework]);
    state.events.push({
      seq: 1, chainId: 'ch-1', taskId: 'dt-review', kind: 'review/failed', author: 'system', at: 1,
      payload: { targetTaskId: 'd-original', evidence: { verdict: 'fail', issues: [{ severity: 'high', title: 'Missing refs', detail: 'No checklist refs', resolved: false }] } },
    });

    const verdict = await evaluateChecklistLifecycle(
      rework,
      { summary: 'rework', metadata: { worktree_dir: WORKTREE, commit_hash: 'abc123', changed_files: ['src/tests.ts'] }, completedAt: 2 },
      state,
      baseDeps(
        { [WORKTREE + '/openspec/changes/add-tab/tasks.md']: checkedAll },
        { abc123: 'diff --git a/tasks.md b/tasks.md\n--- a/tasks.md\n+++ b/tasks.md\n' },
      ),
    );
    expect(verdict).toEqual({ ok: false, reason: 'checklist-rework-review-invalid: cannot resolve issues for dt-review' });
  });

  it('fail-closed 矩阵：执行目录缺失 / 文件不可读 / 快照漂移 / commit_hash 缺失或非法 / tasksPath 越界', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const handoff: Handoff = { summary: 'impl', metadata: { worktree_dir: WORKTREE, commit_hash: 'abc123', changed_files: ['src/model.ts', 'openspec/changes/add-tab/tasks.md'] }, completedAt: 2 };
    const run = (state: BoardState, deps: Partial<ChecklistLifecycleDeps>, h: Handoff = handoff) =>
      evaluateChecklistLifecycle(d, h, state, { resolveExecutionDir: () => WORKTREE, readText: () => checkedAll, readCommitDiff: () => diffAll, ...deps });
    const missingExecutionDir = await run(v1State([d]), { resolveExecutionDir: () => null });
    expect(missingExecutionDir).toMatchObject({ ok: false, reason: expect.stringContaining('metadata.worktree_dir') });
    expect(missingExecutionDir && 'reason' in missingExecutionDir ? missingExecutionDir.reason : '').toContain('kanban_comment');
    expect(missingExecutionDir && 'reason' in missingExecutionDir ? missingExecutionDir.reason : '').toContain('任务级人工恢复');
    expect(await run(v1State([d]), { readText: () => null }).then((v) => (v && 'reason' in v ? v.reason.startsWith('checklist tasks file unreadable') : false))).toBe(true);
    expect(await run(v1State([d]), { readText: () => '- [x] drifted <!-- dsh-task:9.9 -->' }).then((v) => (v && 'reason' in v ? v.reason.startsWith('checklist snapshot mismatch') : false))).toBe(true);
    expect(await run(v1State([d]), {}, { summary: 'impl', metadata: { worktree_dir: WORKTREE, changed_files: ['src/model.ts', 'openspec/changes/add-tab/tasks.md'] }, completedAt: 2 }).then((v) => (v && 'reason' in v ? v.reason.startsWith('checklist commit_hash missing') : false))).toBe(true);
    expect(await run(v1State([d]), {}, { summary: 'impl', metadata: { worktree_dir: WORKTREE, commit_hash: 'rm -rf /', changed_files: ['src/model.ts', 'openspec/changes/add-tab/tasks.md'] }, completedAt: 2 }).then((v) => (v && 'reason' in v ? v.reason.startsWith('checklist commit_hash missing') : false))).toBe(true);
    const outside = makeState({ chain: { workspaceDir: '/other' }, tasks: [makeTask({ id: 'p1', assignee: 'p', mode: 'openspec', status: 'done' }), d], handoffs: { p1: pHandoff } });
    const outsideVerdict = await run(outside, {});
    expect(outsideVerdict && 'reason' in outsideVerdict && outsideVerdict.reason.startsWith('[checklist-contract] tasksPath outside chain workspace')).toBe(true);
    const noWorkspace = makeState({ chain: { workspaceDir: null }, tasks: [makeTask({ id: 'p1', assignee: 'p', mode: 'openspec', status: 'done' }), d], handoffs: { p1: pHandoff } });
    expect(await run(noWorkspace, {})).toEqual({ ok: false, reason: '[checklist-contract] chain workspaceDir missing — cannot locate tasks.md' });
  });

  it('v1 chain without a completed P contract fails closed while an unmarked chain stays legacy', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const handoff: Handoff = { summary: 'impl', metadata: { worktree_dir: WORKTREE, commit_hash: 'abc123', changed_files: ['src/model.ts', 'openspec/changes/add-tab/tasks.md'] }, completedAt: 2 };
    const v1NoP = makeState({ chain: { checklistContractVersion: 1 }, tasks: [d] });
    const v1Verdict = await evaluateChecklistLifecycle(d, handoff, v1NoP, baseDeps({}));
    expect(v1Verdict && 'reason' in v1Verdict && v1Verdict.reason.startsWith('checklist contract invalid:')).toBe(true);

    const unmarkedNoP = makeState({ chain: { checklistContractVersion: null }, tasks: [d] });
    expect(await evaluateChecklistLifecycle(d, handoff, unmarkedNoP, baseDeps({}))).toEqual({
      legacy: true,
      warning: 'checklist lifecycle skipped: legacy chain ch-1 (no checklist contract)',
    });
  });

  it('DT 只读复核：全勾即过（不要求提交 diff），W3 额外校验 report.tasks 逐条一致', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute', status: 'done' });
    const dt = makeTask({ id: 'dt1', assignee: 'dt', mode: 'review-impl', parents: ['d1'] });
    const w3 = makeTask({ id: 'w3', assignee: 'w', mode: 'kb', parents: ['d1'] });
    const state = v1State([d, dt, w3], { p1: pHandoff, d1: { summary: 'impl', metadata: { worktree_dir: WORKTREE }, completedAt: 2 } });
    const deps = baseDeps({ [WORKTREE + '/openspec/changes/add-tab/tasks.md']: checkedAll });
    const dtHandoff: Handoff = { summary: 'review', metadata: { review_evidence: {} }, completedAt: 3 };
    expect(await evaluateChecklistLifecycle(dt, dtHandoff, state, deps)).toEqual({ ok: true });
    const w3Ok: Handoff = { summary: 'report', metadata: { report: { tasks: [
      { ref: '1.1', text: 'Add model', done: true },
      { ref: '1.2', text: 'Add tests', done: true },
    ] } }, completedAt: 3 };
    expect(await evaluateChecklistLifecycle(w3, w3Ok, state, deps)).toEqual({ ok: true });
    const w3Lies: Handoff = { summary: 'report', metadata: { report: { tasks: [
      { ref: '1.1', text: 'Add model', done: true },
      { ref: '1.2', text: 'Add tests', done: false },
    ] } }, completedAt: 3 };
    const verdict = await evaluateChecklistLifecycle(w3, w3Lies, state, deps);
    expect(verdict && 'reason' in verdict && verdict.reason.startsWith('checklist report mismatch')).toBe(true);
    const w3Missing: Handoff = { summary: 'report', metadata: {}, completedAt: 3 };
    const missingVerdict = await evaluateChecklistLifecycle(w3, w3Missing, state, deps);
    expect(missingVerdict && 'ok' in missingVerdict && !missingVerdict.ok && missingVerdict.reason.startsWith('checklist report mismatch')).toBe(true);
  });

  it('legacy 链（无版本标记 / 无已完成 P）→ legacy verdict 不阻断；W2 阶段 → null', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const legacyState = makeState({ chain: { checklistContractVersion: null }, tasks: [makeTask({ id: 'p1', assignee: 'p', mode: 'openspec', status: 'done' }), d], handoffs: { p1: { summary: 'plan', metadata: {}, completedAt: 1 } } });
    const handoff: Handoff = { summary: 'impl', metadata: {}, completedAt: 2 };
    expect(await evaluateChecklistLifecycle(d, handoff, legacyState, baseDeps({}))).toEqual({ legacy: true, warning: 'checklist lifecycle skipped: legacy chain ch-1 (no checklist contract)' });
    const noPState = makeState({ tasks: [d] });
    expect(await evaluateChecklistLifecycle(d, handoff, noPState, baseDeps({}))).toEqual({ ok: false, reason: 'checklist contract invalid: [checklist-contract] v1 checklist chain has no completed P handoff' });
    const w2 = makeTask({ id: 'w2', assignee: 'w', mode: 'kb' });
    const w2State = v1State([w2]);
    expect(await evaluateChecklistLifecycle(w2, handoff, w2State, baseDeps({}))).toBeNull();
  });

  it('v1 链但最新 P handoff 合同损坏 → fail-closed（不降级 legacy）', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const badState = v1State([d], { p1: { summary: 'plan', metadata: { checklist_contract: { checklistContractVersion: 2 } }, completedAt: 1 } });
    const handoff: Handoff = { summary: 'impl', metadata: {}, completedAt: 2 };
    const verdict = await evaluateChecklistLifecycle(d, handoff, badState, baseDeps({}));
    expect(verdict && 'ok' in verdict && !verdict.ok && verdict.reason.startsWith('checklist contract invalid')).toBe(true);
  });
});
