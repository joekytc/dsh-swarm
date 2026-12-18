import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { completionContextDigest } from '../../src/dispatcher/runner-setup.js';
import { evaluateChecklistLifecycle, commitDiffProvesTransition, checklistStageOf, type ChecklistLifecycleDeps } from '../../src/services/checklist-lifecycle.js';
import type { BoardState, Chain, Handoff, KanbanEvent, Task } from '../../src/domain/types.js';
import type { OpenSpecChecklistContractV1 } from '../../src/domain/openspec-checklist.js';
import type { TddPlanV1 } from '../../src/domain/tdd-plan.js';
import { emptyRuntimeIndex } from '../../src/domain/runtime-execution.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';

const contract: OpenSpecChecklistContractV1 = {
  checklistContractVersion: 1,
  artifactsPath: '/repo/openspec/changes/add-tab',
  tasksPath: '/repo/openspec/changes/add-tab/tasks.md',
};
const TASKS_REL = 'openspec/changes/add-tab/tasks.md';

const pending = '- [ ] Add model <!-- dsh-task:1.1 -->\n- [ ] Add tests <!-- dsh-task:1.2 -->';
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
const diffOnlySecond = [
  '-- [ ] Add tests <!-- dsh-task:1.2 -->',
  '+- [x] Add tests <!-- dsh-task:1.2 -->',
].join('\n');
const diffOnlyFirst = [
  '-- [ ] Add model <!-- dsh-task:1.1 -->',
  '+- [x] Add model <!-- dsh-task:1.1 -->',
].join('\n');

const runnerPlan: TddPlanV1 = {
  version: 1, mode: 'tdd',
  existingRunner: {
    runner: 'vitest', command: ['npx', 'vitest', 'run'], source: 'package.json#scripts.test',
    testPattern: ['tests/**/*.test.ts'], evidence: ['package.json#scripts.test'],
  },
};
const docsOnlyPlan: TddPlanV1 = { version: 1, mode: 'tdd', docsOnly: true };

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
    runtime: emptyRuntimeIndex(),
    events: [],
  };
}

const pHandoff: Handoff = { summary: 'plan', metadata: { checklist_contract: contract }, completedAt: 1 };
const WORKTREE = '/repo/.worktrees/feat';

function v1State(tasks: Task[], handoffs: Record<string, Handoff> = { p1: pHandoff }): BoardState {
  return makeState({ tasks: [
    makeTask({ id: 'p1', assignee: 'p', mode: 'openspec', status: 'done' }),
    ...tasks,
  ], handoffs });
}

const baseDeps = (
  files: Record<string, string | null>,
  diffs: Record<string, string | null> = {},
  extra: Partial<ChecklistLifecycleDeps> = {},
): ChecklistLifecycleDeps => ({
  resolveExecutionDir: () => WORKTREE,
  readText: (p: string) => p in files ? files[p] ?? null : null,
  readCommitDiff: (hash: string, relativeTasksPath: string) =>
    diffs[`${hash}:${relativeTasksPath}`] ?? diffs[hash] ?? null,
  ...extra,
});

const worktreeTasks = WORKTREE + '/' + TASKS_REL;

function dHandoff(overrides: Record<string, unknown> = {}): Handoff {
  return {
    summary: 'impl',
    metadata: {
      worktree_dir: WORKTREE, commit_hash: 'abc123', changed_files: ['src/model.ts', TASKS_REL],
      tdd: { test_files: ['model.test.ts'], test_first: true }, ...overrides,
    },
    completedAt: 2,
  };
}

describe('commitDiffProvesTransition', () => {
  it('要求逐 ref 同时出现 [ ] 移除行与 [x] 勾选行（CRLF 归一）', () => {
    expect(commitDiffProvesTransition(diffAll, '1.1')).toBe(true);
    expect(commitDiffProvesTransition(diffAll.replaceAll('\n', '\r\n'), '1.2')).toBe(true);
    expect(commitDiffProvesTransition(diffAll, '9.9')).toBe(false);
    expect(commitDiffProvesTransition('+- [x] A <!-- dsh-task:1.1 -->', '1.1')).toBe(false);
    expect(commitDiffProvesTransition('-  - [ ] A <!-- dsh-task:x -->\n+  - [x] A <!-- dsh-task:x -->', 'x')).toBe(true);
    expect(commitDiffProvesTransition('-- [ ] A <!-- dsh-task:1.10 -->\n+- [x] A <!-- dsh-task:1.10 -->', '1.1')).toBe(false);
  });
});

describe('checklistStageOf', () => {
  const state = v1State([
    makeTask({ id: 'd1', assignee: 'd', mode: 'execute', status: 'done' }),
    makeTask({ id: 'w3', assignee: 'w', mode: 'kb' }),
    makeTask({ id: 'w2', assignee: 'w', mode: 'kb', parents: ['p1'] }),
  ], { p1: pHandoff, d1: { summary: 'impl', metadata: {}, completedAt: 2 } });
  it('p:openspec=P（清单预校验）、d:execute=D、dt=DT、w:kb 语义父 D=W3；W2（父 P 语义）与 PT 不适用', () => {
    expect(checklistStageOf(state.tasks.get('d1')!, state)).toBe('d');
    expect(checklistStageOf(makeTask({ id: 'dt1', assignee: 'dt', mode: 'review-impl' }), state)).toBe('dt');
    expect(checklistStageOf(state.tasks.get('w3')!, state)).toBe('w3');
    expect(checklistStageOf(state.tasks.get('w2')!, state)).toBe('w3');
    expect(checklistStageOf(state.tasks.get('p1')!, state)).toBe('p');
    expect(checklistStageOf(makeTask({ id: 'pt1', assignee: 'pt', mode: 'review-plan' }), state)).toBeNull();
  });
});

describe('evaluateChecklistLifecycle', () => {
  it('does not treat a longer plan target id as an exact checklist reference', async () => {
    const p = makeTask({ id: 'p1', assignee: 'p', mode: 'openspec', status: 'running' });
    const verdict = await evaluateChecklistLifecycle(p, {
      summary: 'plan',
      metadata: { checklist_contract: contract, execution_plan: { items: [{ id: 'i', targetIds: ['T-1', 'T-10'] }] } },
      completedAt: 1,
    }, makeState({ tasks: [p] }), baseDeps({
      [contract.tasksPath]: '- [ ] Implement T-10 <!-- dsh-task:1.1 -->',
    }));
    expect(verdict).toEqual({
      ok: false,
      reason: 'checklist-target-coverage-missing: the checklist does not name the plan targets T-1'
        + ' (expected each target in a tasks.md section heading or dsh-task item text)',
    });
  });

  it('accepts a plan target named by the owning tasks.md section heading', async () => {
    const p = makeTask({ id: 'p1', assignee: 'p', mode: 'openspec', status: 'running' });
    const verdict = await evaluateChecklistLifecycle(p, {
      summary: 'plan',
      metadata: { checklist_contract: contract, execution_plan: { items: [{ id: 'i', targetIds: ['story-1'] }] } },
      completedAt: 1,
    }, makeState({ tasks: [p] }), baseDeps({
      [contract.tasksPath]: '## 2. story-1 编辑态企微号跨主体多选\n- [ ] Add model <!-- dsh-task:2.1 -->',
    }));
    expect(verdict).toMatchObject({ ok: true });
  });

  it('does not accept a plan target named only in ordinary tasks.md prose', async () => {
    const p = makeTask({ id: 'p1', assignee: 'p', mode: 'openspec', status: 'running' });
    const verdict = await evaluateChecklistLifecycle(p, {
      summary: 'plan',
      metadata: { checklist_contract: contract, execution_plan: { items: [{ id: 'i', targetIds: ['story-1'] }] } },
      completedAt: 1,
    }, makeState({ tasks: [p] }), baseDeps({
      [contract.tasksPath]: 'Background mentions story-1 but no task binds it.\n- [ ] Add model <!-- dsh-task:2.1 -->',
    }));
    expect(verdict).toMatchObject({ ok: false });
    expect((verdict as { reason: string }).reason).toContain('checklist-target-coverage-missing');
  });

  it('does not let a heading with no dsh-task item under it vouch for a target', async () => {
    const p = makeTask({ id: 'p1', assignee: 'p', mode: 'openspec', status: 'running' });
    const verdict = await evaluateChecklistLifecycle(p, {
      summary: 'plan',
      metadata: { checklist_contract: contract, execution_plan: { items: [{ id: 'i', targetIds: ['story-1'] }] } },
      completedAt: 1,
    }, makeState({ tasks: [p] }), baseDeps({
      [contract.tasksPath]: [
        '## story-1 空章节',
        '',
        '## 2. 其他工作',
        '- [ ] 实现别的目标 <!-- dsh-task:2.1 -->',
      ].join('\n'),
    }));
    expect(verdict).toMatchObject({ ok: false });
    expect((verdict as { reason: string }).reason).toContain('story-1');
  });

  it('accepts the seven story headings as the plan target coverage source', async () => {
    const p = makeTask({ id: 'p1', assignee: 'p', mode: 'openspec', status: 'running' });
    const targets = Array.from({ length: 7 }, (_, index) => `story-${index + 1}`);
    const markdown = targets.map(target => `## ${target} 业务故事\n- [ ] 实现 <!-- dsh-task:${target} -->`).join('\n');
    const verdict = await evaluateChecklistLifecycle(p, {
      summary: 'plan',
      metadata: {
        checklist_contract: contract,
        execution_plan: { items: targets.map((target, index) => ({ id: `item-${index}`, targetIds: [target] })) },
      },
      completedAt: 1,
    }, makeState({ tasks: [p] }), baseDeps({ [contract.tasksPath]: markdown }));
    expect(verdict).toMatchObject({ ok: true });
  });

  it('accepts mixed heading and dsh-task item coverage, but still reports the missing targets', async () => {
    const p = makeTask({ id: 'p1', assignee: 'p', mode: 'openspec', status: 'running' });
    const markdown = [
      '## story-1 heading coverage',
      '- [ ] story-2 在条目正文中 <!-- dsh-task:1.1 -->',
      '- [ ] 未覆盖 <!-- dsh-task:1.2 -->',
    ].join('\n');
    const verdict = await evaluateChecklistLifecycle(p, {
      summary: 'plan',
      metadata: {
        checklist_contract: contract,
        execution_plan: { items: [{ id: 'item', targetIds: ['story-1', 'story-2', 'story-3'] }] },
      },
      completedAt: 1,
    }, makeState({ tasks: [p] }), baseDeps({ [contract.tasksPath]: markdown }));
    expect(verdict).toMatchObject({ ok: false });
    expect((verdict as { reason: string }).reason).toContain('story-3');
    expect((verdict as { reason: string }).reason).not.toContain('story-1,');
  });

  it('refreshes retry context only for a completed, bound V2 checklist and restores the old key on rollback', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'retry-checklist-')));
    try {
      const dir = join(root, 'delivery');
      for (const base of [root, dir]) mkdirSync(join(base, 'openspec/changes/add-tab'), { recursive: true });
      const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
      const state = v1State([d], { p1: { ...pHandoff, metadata: { checklist_contract: {
        ...contract, artifactsPath: join(root, 'openspec/changes/add-tab'), tasksPath: join(root, TASKS_REL),
      } } } });
      state.chains.set(d.chainId, { ...state.chains.get(d.chainId)!, executionContractVersion: 2, workspaceDir: root });
      writeFileSync(join(root, TASKS_REL), pending);
      const file = join(dir, TASKS_REL);
      const initial = 'b'.repeat(64);
      const args = { taskId: d.id, ...dHandoff({ worktree_dir: dir }) };
      const probe = (bound = dir) => completionContextDigest(initial, state, d, bound, args);
      expect(await probe()).toBe(initial);
      for (const content of [pending, partiallyChecked, checkedAll.replace('model', 'other'), 'invalid']) {
        writeFileSync(file, content);
        expect(await probe()).toBe(initial);
      }
      writeFileSync(file, checkedAll);
      expect(await probe(root)).toBe(initial);
      const ready = await probe();
      expect(ready).toMatch(/^[a-f0-9]{64}$/);
      expect(ready).not.toBe(initial);
      writeFileSync(file, checkedAll + '\n');
      expect(await probe()).toBe(ready);
      writeFileSync(file, partiallyChecked);
      expect(await probe()).toBe(initial);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('v2 checklist preserves completion checks without requiring a new commit or checklist delta', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const state = v1State([d]);
    state.chains.set('ch-1', { ...state.chains.get('ch-1')!, executionContractVersion: 2 });
    const handoff = dHandoff({ changed_files: [], no_code_change: {
      commit_hash: 'abc123', scenario_refs: ['target-1'], verification_refs: ['run-1'],
    } });
    expect(await evaluateChecklistLifecycle(d, handoff, state, baseDeps({
      [contract.tasksPath]: checkedAll, [worktreeTasks]: checkedAll,
    }))).toEqual({ ok: true, validator: 'local' });
    expect(await evaluateChecklistLifecycle(d, handoff, state, baseDeps({
      [contract.tasksPath]: checkedAll, [worktreeTasks]: partiallyChecked,
    }))).toEqual({ ok: false, reason: 'checklist-incomplete: 1.2', contentDigest: canonicalDigest(partiallyChecked) });
  });

  it('accepts V2 docs-only checklist evidence without a legacy skipped declaration', async () => {
    const task = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const state = v1State([task]);
    state.chains.set('ch-1', { ...state.chains.get('ch-1')!, executionContractVersion: 2 });
    const handoff = dHandoff({ changed_files: ['README.md'], tdd: { items: [
      { itemId: 'badge', selectedFiles: ['README.md'], analysisEvidenceRefs: ['commit:abc123'] },
    ] } });
    const deps = baseDeps({ [contract.tasksPath]: pending, [worktreeTasks]: checkedAll }, {}, { tddPlanOf: () => docsOnlyPlan });
    expect(await evaluateChecklistLifecycle(task, handoff, state, deps)).toEqual({ ok: true, validator: 'local' });
  });

  it('V2 rejects changed checklist item text even when refs and checkboxes match', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const state = v1State([d]);
    state.chains.set('ch-1', { ...state.chains.get('ch-1')!, executionContractVersion: 2 });
    const handoff = dHandoff({ changed_files: [] });
    await expect(evaluateChecklistLifecycle(d, handoff, state, baseDeps({
      [contract.tasksPath]: checkedAll,
      [worktreeTasks]: '- [x] Add unapproved behavior <!-- dsh-task:1.1 -->\n- [x] Add tests <!-- dsh-task:1.2 -->',
    }))).resolves.toEqual({ ok: false, reason: 'checklist-scope-violation: text changed for ref 1.1' });
  });

  it('P v1：清单结构/引用非法时在 P 原卡报可修字段，不进入 D', async () => {
    const p = makeTask({ id: 'p1', assignee: 'p', mode: 'openspec', status: 'running' });
    const state = makeState({ tasks: [p] });
    const broken = await evaluateChecklistLifecycle(p, {
      summary: 'plan',
      metadata: { checklist_contract: contract, execution_plan: { items: [{ id: 'item-a', targetIds: ['target-a'] }] } },
      completedAt: 1,
    }, state, baseDeps({ [contract.tasksPath]: '- [ ] Add model <!-- dsh-task:1.1 -->' }));
    expect(broken).toMatchObject({ ok: false });
    expect((broken as { reason: string }).reason).toContain('checklist-target-coverage-missing');

    const malformed = await evaluateChecklistLifecycle(p, {
      summary: 'plan',
      metadata: { checklist_contract: contract },
      completedAt: 1,
    }, state, baseDeps({ [contract.tasksPath]: '- not a checklist item\n' }));
    expect(malformed).toMatchObject({ ok: false });
    expect((malformed as { reason: string }).reason).toContain('checklist-tasks-invalid');

    const missingFile = await evaluateChecklistLifecycle(p, {
      summary: 'plan',
      metadata: { checklist_contract: contract },
      completedAt: 1,
    }, state, baseDeps({}));
    expect(missingFile).toMatchObject({ ok: false });
    expect((missingFile as { reason: string }).reason).toContain('checklist-tasks-unreadable');

    const valid = await evaluateChecklistLifecycle(p, {
      summary: 'plan',
      metadata: { checklist_contract: contract, execution_plan: { items: [{ id: 'item-a', targetIds: ['target-a'] }] } },
      completedAt: 1,
    }, state, baseDeps({ [contract.tasksPath]: '- [ ] Add model for target-a <!-- dsh-task:1.1 -->' }));
    expect(valid).toMatchObject({ ok: true });
  });

  it('D v1：进度差 >0 且翻转集合 ⊆ 本卡范围 → ok（validator=local）', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const state = v1State([d]);
    const verdict = await evaluateChecklistLifecycle(d, dHandoff(), state, baseDeps(
      { [contract.tasksPath]: pending, [worktreeTasks]: checkedAll },
      { abc123: diffAll },
      { tddPlanOf: () => runnerPlan },
    ));
    expect(verdict).toEqual({ ok: true, validator: 'local' });
  });

  it('文本不一致与勾选顺序变化都不再报错', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const reordered = '- [x] Add tests in another order <!-- dsh-task:1.2 -->\n- [x] Model renamed <!-- dsh-task:1.1 -->';
    const verdict = await evaluateChecklistLifecycle(d, dHandoff(), v1State([d]), baseDeps(
      { [contract.tasksPath]: pending, [worktreeTasks]: reordered },
      { abc123: diffAll },
      { tddPlanOf: () => runnerPlan },
    ));
    expect(verdict).toEqual({ ok: true, validator: 'local' });
  });

  it('D v1 未勾完 → checklist-incomplete（逐 ref 列出）且不读提交', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const state = v1State([d]);
    let diffReads = 0;
    const verdict = await evaluateChecklistLifecycle(d, dHandoff(), state, {
      resolveExecutionDir: () => WORKTREE,
      readText: (p) => p === contract.tasksPath ? pending : partiallyChecked,
      readCommitDiff: () => { diffReads += 1; return diffAll; },
      tddPlanOf: () => runnerPlan,
    });
    expect(verdict).toEqual({ ok: false, reason: 'checklist-incomplete: 1.2' });
    expect(diffReads).toBe(0);
  });

  it('D v1 进度差为 0 → checklist-progress-unchanged', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const verdict = await evaluateChecklistLifecycle(d, dHandoff(), v1State([d]), baseDeps(
      { [contract.tasksPath]: checkedAll, [worktreeTasks]: checkedAll },
      { abc123: diffAll },
      { tddPlanOf: () => runnerPlan },
    ));
    expect(verdict).toEqual({ ok: false, reason: 'checklist-progress-unchanged' });
  });

  it('范围外翻转 → checklist-scope-violation', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const verdict = await evaluateChecklistLifecycle(d, dHandoff(), v1State([d]), baseDeps(
      { [contract.tasksPath]: pending, [worktreeTasks]: '- [x] Add model <!-- dsh-task:1.1 -->\n- [x] Add tests <!-- dsh-task:1.2 -->\n- [x] Outside <!-- dsh-task:9.9 -->' },
      { abc123: diffAll + '\n-- [ ] Outside <!-- dsh-task:9.9 -->\n+- [x] Outside <!-- dsh-task:9.9 -->' },
      { tddPlanOf: () => runnerPlan },
    ));
    expect(verdict).toEqual({ ok: false, reason: 'checklist-scope-violation: 9.9' });
  });

  it('D 普通轮要求 bound commit 同时列出 tasks.md 与实现文件', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const read = (changedFiles: string[]) => evaluateChecklistLifecycle(
      d,
      dHandoff({ changed_files: changedFiles }),
      v1State([d]),
      baseDeps(
        { [contract.tasksPath]: pending, [worktreeTasks]: checkedAll },
        { abc123: diffAll },
        { tddPlanOf: () => runnerPlan },
      ),
    );
    expect(await read(['src/model.ts'])).toEqual({ ok: false, reason: 'checklist-commit-pair-mismatch: implementation and tasks.md must share the bound commit' });
    expect(await read([TASKS_REL])).toEqual({ ok: false, reason: 'checklist-commit-pair-mismatch: implementation and tasks.md must share the bound commit' });
    expect(await read(['README.md', TASKS_REL])).toEqual({ ok: false, reason: 'checklist-commit-pair-mismatch: implementation and tasks.md must share the bound commit' });
    expect(await read(['src/model.ts', TASKS_REL])).toEqual({ ok: true, validator: 'local' });
  });

  it.each(['lib/model.dart', 'build.gradle.kts', 'src/main/Model.scala'])(
    'D 普通轮识别 %s 为实现文件并要求与 tasks.md 同提交',
    async (implementationFile) => {
      const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
      const read = (changedFiles: string[]) => evaluateChecklistLifecycle(
        d,
        dHandoff({ changed_files: changedFiles }),
        v1State([d]),
        baseDeps(
          { [contract.tasksPath]: pending, [worktreeTasks]: checkedAll },
          { abc123: diffAll },
          { tddPlanOf: () => runnerPlan },
        ),
      );
      expect(await read([implementationFile])).toEqual({ ok: false, reason: 'checklist-commit-pair-mismatch: implementation and tasks.md must share the bound commit' });
      expect(await read([implementationFile, TASKS_REL])).toEqual({ ok: true, validator: 'local' });
    },
  );

  it('D v1 rejects changed_files strings with an actionable list-shape error', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const verdict = await evaluateChecklistLifecycle(
      d,
      dHandoff({ changed_files: 'src/model.ts,' + TASKS_REL }),
      v1State([d]),
      baseDeps(
        { [contract.tasksPath]: pending, [worktreeTasks]: checkedAll },
        { abc123: diffAll },
        { tddPlanOf: () => runnerPlan },
      ),
    );
    expect(verdict).toEqual({ ok: false, reason: 'checklist-changed-files-invalid: v1 D requires changed_files as a non-empty array of repo-relative paths' });
  });

  it('docsOnly 计划允许 tdd.skipped{reason:docs-only}，非 docsOnly 拒绝 skipped', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const docsHandoff = dHandoff({ changed_files: [TASKS_REL, 'README.md'], tdd: { skipped: { reason: 'docs-only' } } });
    const docsVerdict = await evaluateChecklistLifecycle(d, docsHandoff, v1State([d]), baseDeps(
      { [contract.tasksPath]: pending, [worktreeTasks]: checkedAll },
      { abc123: diffAll },
      { tddPlanOf: () => docsOnlyPlan },
    ));
    expect(docsVerdict).toEqual({ ok: true, validator: 'local' });

    const skippedOnCode = await evaluateChecklistLifecycle(d, docsHandoff, v1State([d]), baseDeps(
      { [contract.tasksPath]: pending, [worktreeTasks]: checkedAll },
      { abc123: diffAll },
      { tddPlanOf: () => runnerPlan },
    ));
    expect(skippedOnCode).toEqual({ ok: false, reason: 'checklist-tdd-skipped-invalid: tdd.skipped is only allowed when the frozen TddPlan is docs-only' });

    const missingSkipped = await evaluateChecklistLifecycle(
      d,
      dHandoff({ changed_files: [TASKS_REL, 'README.md'], tdd: { test_files: ['x.test.ts'], test_first: true } }),
      v1State([d]),
      baseDeps(
        { [contract.tasksPath]: pending, [worktreeTasks]: checkedAll },
        { abc123: diffAll },
        { tddPlanOf: () => docsOnlyPlan },
      ),
    );
    expect(missingSkipped).toEqual({ ok: false, reason: 'checklist-tdd-skipped-missing: docs-only TddPlan requires tdd.skipped.reason' });
  });

  it('linked rework只校验 issue refs 的增量翻转，且不要求历史已完成项重复翻转', async () => {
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
    const files = { [contract.tasksPath]: pending, [worktreeTasks]: checkedAll };
    const diffs = { [`abc123:${TASKS_REL}`]: diffOnlySecond, [`abc123:src/tests.ts`]: repairDiff };
    const handoff = dHandoff({ changed_files: ['src/tests.ts'], tdd: { test_files: ['model.test.ts'], test_first: true } });

    expect(await evaluateChecklistLifecycle(rework, handoff, state, baseDeps(files, diffs, { tddPlanOf: () => runnerPlan })))
      .toEqual({ ok: true, validator: 'local' });

    // No tasks.md flip at all: checked items are not required to flip again.
    expect(await evaluateChecklistLifecycle(rework, handoff, state, baseDeps(
      files,
      { [`abc123:${TASKS_REL}`]: '', [`abc123:src/tests.ts`]: repairDiff },
      { tddPlanOf: () => runnerPlan },
    ))).toEqual({ ok: true, validator: 'local' });

    // Flipping a ref outside the issue scope is rejected.
    expect(await evaluateChecklistLifecycle(rework, handoff, state, baseDeps(
      files,
      { [`abc123:${TASKS_REL}`]: diffOnlyFirst, [`abc123:src/tests.ts`]: repairDiff },
      { tddPlanOf: () => runnerPlan },
    ))).toEqual({ ok: false, reason: 'checklist-scope-violation: 1.1' });

    // Missing repair diff outside tasks.md is rejected.
    expect(await evaluateChecklistLifecycle(rework, handoff, state, baseDeps(
      files,
      { [`abc123:${TASKS_REL}`]: '', [`abc123:src/tests.ts`]: '' },
      { tddPlanOf: () => runnerPlan },
    ))).toEqual({ ok: false, reason: 'checklist-rework-commit-mismatch: bound commit has no repair changes outside tasks.md' });

    // Reusing the source commit is rejected.
    expect(await evaluateChecklistLifecycle(
      rework,
      dHandoff({ commit_hash: 'deafbeef', changed_files: ['src/tests.ts'], tdd: { test_files: ['model.test.ts'], test_first: true } }),
      state,
      baseDeps(files, { [`deafbeef:src/tests.ts`]: repairDiff }, { tddPlanOf: () => runnerPlan }),
    )).toEqual({ ok: false, reason: 'checklist-rework-commit-invalid: repair must bind a new commit after a completed source D' });

    // Issue refs that do not exist in tasks.md are rejected.
    const outOfScopeState = v1State([original, review, rework]);
    outOfScopeState.events.push({
      ...reviewEvent,
      payload: { targetTaskId: 'd-original', evidence: { verdict: 'fail', issues: [{ severity: 'high', title: 'Wrong ref', detail: 'outside tasks', refs: ['9.9'], resolved: false }] } },
    });
    expect(await evaluateChecklistLifecycle(rework, handoff, outOfScopeState, baseDeps(files, diffs, { tddPlanOf: () => runnerPlan })))
      .toEqual({ ok: false, reason: 'checklist-rework-refs-out-of-scope: 9.9' });
  });

  it('DT follow-up cannot pass without resolved evidence for the linked repair refs', async () => {
    const original = makeTask({ id: 'original', assignee: 'd', mode: 'execute', status: 'done' });
    const review = makeTask({ id: 'review', assignee: 'dt', mode: 'review-impl', status: 'done', parents: [original.id] });
    const rework = makeTask({ id: 'repair', assignee: 'd', mode: 'execute', status: 'done', reworkOfTaskId: original.id, reworkReviewTaskId: review.id });
    const followup = makeTask({ id: 'followup', assignee: 'dt', mode: 'review-impl', parents: [rework.id] });
    const state = v1State([original, review, rework, followup]);
    state.events.push({ seq: 1, chainId: 'ch-1', taskId: review.id, kind: 'review/failed', author: 'system', at: 1,
      payload: { targetTaskId: original.id, evidence: { issues: [{ refs: ['1.2'], resolved: false }] } } });
    const deps = baseDeps({ [worktreeTasks]: checkedAll });
    const handoff = (issues: unknown[]): Handoff => ({ summary: 'review', metadata: { review_evidence: { verdict: 'pass', issues } }, completedAt: 3 });
    expect(await evaluateChecklistLifecycle(followup, handoff([]), state, deps)).toEqual({ ok: false, reason: 'checklist-rework-review-unresolved: 1.2' });
    expect(await evaluateChecklistLifecycle(followup, handoff([{ refs: ['1.2'], resolved: false }]), state, deps)).toEqual({ ok: false, reason: 'checklist-rework-review-unresolved: 1.2' });
    expect(await evaluateChecklistLifecycle(followup, handoff([{ refs: ['1.2'], resolved: true }]), state, deps)).toEqual({ ok: true, validator: 'local' });
  });

  it('resolves rework issue refs from the review handoff when the terminal review event carries no evidence', async () => {
    const original = makeTask({ id: 'original', assignee: 'd', mode: 'execute', status: 'done' });
    const review = makeTask({ id: 'review', assignee: 'dt', mode: 'review-impl', status: 'done', parents: [original.id] });
    const rework = makeTask({ id: 'repair', assignee: 'd', mode: 'execute', status: 'done', reworkOfTaskId: original.id, reworkReviewTaskId: review.id });
    const followup = makeTask({ id: 'followup', assignee: 'dt', mode: 'review-impl', parents: [rework.id] });
    const state = v1State([original, review, rework, followup]);
    // A v2 terminal review event records only the signal; the issues live in
    // the review handoff evidence.
    state.events.push({ seq: 1, chainId: 'ch-1', taskId: review.id, kind: 'review/failed', author: 'system', at: 1,
      payload: { reviewTaskId: review.id, targetTaskId: original.id } });
    state.handoffs.set(review.id, { summary: 'review', completedAt: 1,
      metadata: { review_evidence: { verdict: 'fail', issues: [{ refs: ['1.2'], resolved: false }] } } });
    const deps = baseDeps({ [worktreeTasks]: checkedAll });
    const handoff = (issues: unknown[]): Handoff => ({ summary: 'review', metadata: { review_evidence: { verdict: 'pass', issues } }, completedAt: 3 });
    expect(await evaluateChecklistLifecycle(followup, handoff([]), state, deps)).toEqual({ ok: false, reason: 'checklist-rework-review-unresolved: 1.2' });
    expect(await evaluateChecklistLifecycle(followup, handoff([{ refs: ['1.2'], resolved: true }]), state, deps)).toEqual({ ok: true, validator: 'local' });
  });

  it('still fails closed when neither the terminal review event nor the review handoff carries issues', async () => {
    const original = makeTask({ id: 'original', assignee: 'd', mode: 'execute', status: 'done' });
    const review = makeTask({ id: 'review', assignee: 'dt', mode: 'review-impl', status: 'done', parents: [original.id] });
    const rework = makeTask({ id: 'repair', assignee: 'd', mode: 'execute', status: 'done', reworkOfTaskId: original.id, reworkReviewTaskId: review.id });
    const followup = makeTask({ id: 'followup', assignee: 'dt', mode: 'review-impl', parents: [rework.id] });
    const state = v1State([original, review, rework, followup]);
    state.events.push({ seq: 1, chainId: 'ch-1', taskId: review.id, kind: 'review/failed', author: 'system', at: 1,
      payload: { reviewTaskId: review.id, targetTaskId: original.id } });
    const deps = baseDeps({ [worktreeTasks]: checkedAll });
    const handoff: Handoff = { summary: 'review', metadata: { review_evidence: { verdict: 'pass', issues: [{ refs: ['1.2'], resolved: true }] } }, completedAt: 3 };
    expect(await evaluateChecklistLifecycle(followup, handoff, state, deps))
      .toEqual({ ok: false, reason: 'checklist-rework-review-invalid: cannot resolve repair issue refs' });
  });

  it('DT 拒绝 tasks.md 中不存在的 issue refs', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute', status: 'done' });
    const dt = makeTask({ id: 'dt1', assignee: 'dt', mode: 'review-impl', parents: ['d1'] });
    const state = v1State([d, dt], { p1: pHandoff, d1: { summary: 'impl', metadata: { worktree_dir: WORKTREE }, completedAt: 2 } });
    const handoff: Handoff = { summary: 'review', metadata: { review_evidence: { verdict: 'fail', issues: [{ refs: ['9.9'], resolved: false }] } }, completedAt: 3 };
    expect(await evaluateChecklistLifecycle(dt, handoff, state, baseDeps({ [worktreeTasks]: checkedAll })))
      .toEqual({ ok: false, reason: 'checklist-review-refs-out-of-scope: 9.9' });
  });

  it('DT 接受本清单已命名的 plan target id 作为 issue refs', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute', status: 'done' });
    const dt = makeTask({ id: 'dt1', assignee: 'dt', mode: 'review-impl', parents: ['d1'] });
    // The reviewer names the requirement it rejected; the checklist slice ids
    // are the implementation's own naming.
    const tasksMd = '## 1. story-1 target one\n- [x] Add model <!-- dsh-task:1.1 -->\n- [x] Add tests <!-- dsh-task:1.2 -->';
    const planHandoff: Handoff = {
      summary: 'plan',
      metadata: {
        checklist_contract: contract,
        execution_plan: { items: [{ targetIds: ['story-1', 'story-9'] }] },
      },
      completedAt: 1,
    };
    const state = v1State([d, dt], {
      p1: planHandoff,
      d1: { summary: 'impl', metadata: { worktree_dir: WORKTREE }, completedAt: 2 },
    });
    const deps = baseDeps({ [worktreeTasks]: tasksMd });
    const named: Handoff = {
      summary: 'review',
      metadata: { review_evidence: { verdict: 'fail', issues: [{ refs: ['story-1'], resolved: false }] } },
      completedAt: 3,
    };
    expect(await evaluateChecklistLifecycle(dt, named, state, deps)).toEqual({ ok: true, validator: 'local' });
    // A target this checklist never names stays out of scope.
    const unnamed: Handoff = {
      summary: 'review',
      metadata: { review_evidence: { verdict: 'fail', issues: [{ refs: ['story-9'], resolved: false }] } },
      completedAt: 3,
    };
    expect(await evaluateChecklistLifecycle(dt, unnamed, state, deps))
      .toEqual({ ok: false, reason: 'checklist-review-refs-out-of-scope: story-9' });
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
      dHandoff({ changed_files: ['src/tests.ts'], tdd: { test_files: ['model.test.ts'], test_first: true } }),
      state,
      baseDeps({ [contract.tasksPath]: pending, [worktreeTasks]: checkedAll }, { abc123: 'diff --git a/tasks.md b/tasks.md\n' }, { tddPlanOf: () => runnerPlan }),
    );
    expect(verdict).toEqual({ ok: false, reason: 'checklist-rework-review-invalid: cannot resolve issues for dt-review' });
  });

  it('fail-closed 矩阵：执行目录缺失 / 基线或文件不可读 / ref 漂移 / commit_hash 缺失或非法 / tasksPath 越界', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const run = (state: BoardState, deps: Partial<ChecklistLifecycleDeps>, h: Handoff = dHandoff()) =>
      evaluateChecklistLifecycle(d, h, state, baseDeps({ [contract.tasksPath]: pending, [worktreeTasks]: checkedAll }, { abc123: diffAll }, { tddPlanOf: () => runnerPlan, ...deps }));
    const missingExecutionDir = await run(v1State([d]), { resolveExecutionDir: () => null });
    expect(missingExecutionDir).toMatchObject({ ok: false, reason: expect.stringContaining('metadata.worktree_dir') });
    expect(missingExecutionDir && 'reason' in missingExecutionDir ? missingExecutionDir.reason : '').toContain('kanban_comment');
    expect(missingExecutionDir && 'reason' in missingExecutionDir ? missingExecutionDir.reason : '').toContain('任务级人工恢复');
    expect(await run(v1State([d]), { readText: () => null }))
      .toEqual({ ok: false, reason: 'checklist tasks file unreadable: ' + worktreeTasks });
    expect(await run(v1State([d]), { readText: (p) => p === contract.tasksPath ? pending : '- [x] drifted <!-- dsh-task:9.9 -->' }))
      .toEqual({ ok: false, reason: 'checklist-scope-violation: 9.9' });
    expect(await run(v1State([d]), {}, dHandoff({ commit_hash: undefined })))
      .toEqual({ ok: false, reason: 'checklist commit_hash missing or invalid — cannot verify bound commit' });
    expect(await run(v1State([d]), {}, dHandoff({ commit_hash: 'rm -rf /' })))
      .toEqual({ ok: false, reason: 'checklist commit_hash missing or invalid — cannot verify bound commit' });
    const outside = makeState({ chain: { workspaceDir: '/other' }, tasks: [makeTask({ id: 'p1', assignee: 'p', mode: 'openspec', status: 'done' }), d], handoffs: { p1: pHandoff } });
    const outsideVerdict = await run(outside, {});
    expect(outsideVerdict && 'reason' in outsideVerdict && outsideVerdict.reason.startsWith('[checklist-contract] tasksPath outside chain workspace')).toBe(true);
    const noWorkspace = makeState({ chain: { workspaceDir: null }, tasks: [makeTask({ id: 'p1', assignee: 'p', mode: 'openspec', status: 'done' }), d], handoffs: { p1: pHandoff } });
    expect(await run(noWorkspace, {})).toEqual({ ok: false, reason: '[checklist-contract] chain workspaceDir missing — cannot locate tasks.md' });
  });

  it('基线缺失 → checklist baseline unreadable', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    expect(await evaluateChecklistLifecycle(d, dHandoff(), v1State([d]), {
      resolveExecutionDir: () => WORKTREE,
      readText: (p) => p === contract.tasksPath ? null : checkedAll,
      readCommitDiff: () => diffAll,
      tddPlanOf: () => runnerPlan,
    })).toEqual({ ok: false, reason: 'checklist baseline unreadable: ' + contract.tasksPath });
  });

  it('v1 chain without a completed P contract fails closed while an unmarked chain is not applicable', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const v1NoP = makeState({ chain: { checklistContractVersion: 1 }, tasks: [d] });
    const v1Verdict = await evaluateChecklistLifecycle(d, dHandoff(), v1NoP, baseDeps({}));
    expect(v1Verdict && 'reason' in v1Verdict && v1Verdict.reason.startsWith('checklist contract invalid:')).toBe(true);

    const unmarkedNoP = makeState({ chain: { checklistContractVersion: null }, tasks: [d] });
    expect(await evaluateChecklistLifecycle(d, dHandoff(), unmarkedNoP, baseDeps({}))).toBeNull();
  });

  it('DT 只读复核：全勾即过；W3 不再要求 report', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute', status: 'done' });
    const dt = makeTask({ id: 'dt1', assignee: 'dt', mode: 'review-impl', parents: ['d1'] });
    const w3 = makeTask({ id: 'w3', assignee: 'w', mode: 'kb', parents: ['d1'] });
    const state = v1State([d, dt, w3], { p1: pHandoff, d1: { summary: 'impl', metadata: { worktree_dir: WORKTREE }, completedAt: 2 } });
    const deps = baseDeps({ [worktreeTasks]: checkedAll });
    const dtHandoff: Handoff = { summary: 'review', metadata: { review_evidence: {} }, completedAt: 3 };
    expect(await evaluateChecklistLifecycle(dt, dtHandoff, state, deps)).toEqual({ ok: true, validator: 'local' });
    expect(await evaluateChecklistLifecycle(w3, { summary: 'report', metadata: {}, completedAt: 3 }, state, deps))
      .toEqual({ ok: true, validator: 'local' });
    expect(await evaluateChecklistLifecycle(w3, { summary: 'report', metadata: { report: { tasks: [{ ref: '1.1', text: 'drifted', done: false }] } }, completedAt: 3 }, state, deps))
      .toEqual({ ok: true, validator: 'local' });
  });

  it('CLI 缺失记 local；CLI 通过记 cli；CLI 失败 → bounce', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const files = { [contract.tasksPath]: pending, [worktreeTasks]: checkedAll };
    const local = await evaluateChecklistLifecycle(d, dHandoff(), v1State([d]), baseDeps(
      files, { abc123: diffAll }, { tddPlanOf: () => runnerPlan, validateTasks: () => null },
    ));
    expect(local).toEqual({ ok: true, validator: 'local' });

    const cli = await evaluateChecklistLifecycle(d, dHandoff(), v1State([d]), baseDeps(
      files, { abc123: diffAll }, { tddPlanOf: () => runnerPlan, validateTasks: () => ({ ok: true, version: '1.2.3' }) },
    ));
    expect(cli).toEqual({ ok: true, validator: 'cli' });

    const failed = await evaluateChecklistLifecycle(d, dHandoff(), v1State([d]), baseDeps(
      files, { abc123: diffAll }, { tddPlanOf: () => runnerPlan, validateTasks: () => ({ ok: false, errors: ['strict failed'] }) },
    ));
    expect(failed).toEqual({ ok: false, reason: 'checklist validation failed: strict failed' });
  });

  it('无版本标记链不适用（null）；W2 阶段 → null', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const legacyState = makeState({ chain: { checklistContractVersion: null }, tasks: [makeTask({ id: 'p1', assignee: 'p', mode: 'openspec', status: 'done' }), d], handoffs: { p1: { summary: 'plan', metadata: {}, completedAt: 1 } } });
    expect(await evaluateChecklistLifecycle(d, { summary: 'impl', metadata: {}, completedAt: 2 }, legacyState, baseDeps({}))).toBeNull();
    const noPState = makeState({ tasks: [d] });
    expect(await evaluateChecklistLifecycle(d, { summary: 'impl', metadata: {}, completedAt: 2 }, noPState, baseDeps({}))).toEqual({ ok: false, reason: 'checklist contract invalid: [checklist-contract] v1 checklist chain has no completed P handoff' });
    const w2 = makeTask({ id: 'w2', assignee: 'w', mode: 'kb' });
    const w2State = v1State([w2]);
    expect(await evaluateChecklistLifecycle(w2, { summary: 'impl', metadata: {}, completedAt: 2 }, w2State, baseDeps({}))).toBeNull();
  });

  it('v1 链但最新 P handoff 合同损坏 → fail-closed（不降级 legacy）', async () => {
    const d = makeTask({ id: 'd1', assignee: 'd', mode: 'execute' });
    const badState = v1State([d], { p1: { summary: 'plan', metadata: { checklist_contract: { checklistContractVersion: 2 } }, completedAt: 1 } });
    const verdict = await evaluateChecklistLifecycle(d, { summary: 'impl', metadata: {}, completedAt: 2 }, badState, baseDeps({}));
    expect(verdict && 'ok' in verdict && !verdict.ok && verdict.reason.startsWith('checklist contract invalid')).toBe(true);
  });
});
