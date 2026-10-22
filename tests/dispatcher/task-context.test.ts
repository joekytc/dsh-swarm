import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { buildContext } from '../../src/dispatcher/task-context.js';

describe('tdd plan projection', () => {
  const existing = {
    version: 1 as const, mode: 'tdd' as const,
    existingRunner: {
      runner: 'vitest', command: ['npx', 'vitest', 'run'], source: 'package.json#devDependencies.vitest',
      testPattern: ['tests/**/*.spec.ts'], evidence: ['package.json#scripts.test'],
    },
  };
  const unavailable = {
    version: 1 as const, mode: 'unavailable' as const,
    unavailable: { reason: '仓库无 Node 环境', evidence: ['node --version 失败'] },
  };
  const bootstrapContent = 'export default { test: { environment: "node" } };\n';
  const bootstrapPlan = {
    runner: 'vitest', command: ['npx', 'vitest', 'run'], source: 'vitest.config.ts#test',
    devDependencies: { vitest: '^3' },
    writeFiles: [{
      path: 'vitest.config.ts', content: bootstrapContent,
      sha256: createHash('sha256').update(bootstrapContent, 'utf8').digest('hex'),
    }],
    testFiles: ['tests/unit/a.spec.ts'], testSkeleton: 'tests/unit/a.spec.ts',
    installCommand: ['npm', 'install', '--save-dev', 'vitest@^3'],
    probeCommand: ['npx', 'vitest', '--version'],
  };
  const planOnly = { version: 1 as const, mode: 'tdd' as const, plan: bootstrapPlan };
  const both = { ...existing, plan: { ...bootstrapPlan, runner: 'mocha' } };

  async function chainWith(tddPlan: unknown, capabilities: unknown = null) {
    const dir = mkdtempSync(join(tmpdir(), 'task-context-tdd-'));
    const service = new KanbanService(new FileEventStore(dir));
    const chain = await service.createChain({ title: 'tdd', ownerSessionId: 's', workspaceDir: '/repo', capabilities: capabilities as never }, 'human');
    const card = await service.createSpecCard(chain.id, {
      problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
    }, 'human', null, tddPlan as never);
    await service.approveSpecCard(card.id, 'human');
    return { dir, service, chain };
  }

  const configProvider = () => ({ mode: 'remote', getEffective: () => ({}) }) as never;

  it('D gets the compact verbatim block with both constraints', async () => {
    const { dir, service, chain } = await chainWith(existing);
    try {
      const d = await service.createTask({ chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
      const context = buildContext(configProvider(), d, await service.snapshot(), false);
      expect(context).toContain('## TddPlan (must execute verbatim)');
      expect(context).toContain('mode=tdd runner=vitest command="npx vitest run" source=package.json#devDependencies.vitest');
      expect(context).toContain('逐字执行本计划的 runner/command/source/test_files');
      expect(context).toContain('kanban_block(reason=tdd-plan-unavailable)');
      expect(context).toContain('计划外依赖/scripts/测试配置/构建文件会被拒绝');
      expect(context).not.toContain('## TddPlan（人工批准，逐字执行）');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('D compact block carries testFiles and bootstrap for a plan-only card', async () => {
    const { dir, service, chain } = await chainWith(planOnly);
    try {
      const d = await service.createTask({ chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
      const context = buildContext(configProvider(), d, await service.snapshot(), false);
      expect(context).toContain('runner=vitest command="npx vitest run" source=vitest.config.ts#test');
      expect(context).toContain('test_files=tests/unit/a.spec.ts');
      expect(context).toContain('bootstrap=writeFiles(1)');
      expect(context).toContain('install=npm install --save-dev vitest@^3');
      expect(context).toContain('probe=npx vitest --version');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('D compact block prefers existingRunner when both runner and plan exist', async () => {
    const { dir, service, chain } = await chainWith(both);
    try {
      const d = await service.createTask({ chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
      const context = buildContext(configProvider(), d, await service.snapshot(), false);
      expect(context).toContain('runner=vitest command="npx vitest run" source=package.json#devDependencies.vitest');
      expect(context).not.toContain('runner=mocha');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('D compact block renders the unavailable form', async () => {
    const { dir, service, chain } = await chainWith(unavailable);
    try {
      const d = await service.createTask({ chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
      const context = buildContext(configProvider(), d, await service.snapshot(), false);
      expect(context).toContain('mode=unavailable reason=仓库无 Node 环境');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.each([['p', 'openspec'], ['pt', 'review-plan'], ['dt', 'review-impl']] as const)(
    '%s gets the full plan',
    async (assignee, mode) => {
      const { dir, service, chain } = await chainWith(unavailable);
      try {
        const task = await service.createTask({ chainId: chain.id, title: assignee, assignee, mode }, 'v');
        const context = buildContext(configProvider(), task, await service.snapshot(), false);
        expect(context).toContain('## TddPlan（人工批准，逐字执行）');
        expect(context).toContain('- mode=unavailable');
        expect(context).toContain('- reason=仓库无 Node 环境');
        expect(context).toContain('- evidence=node --version 失败');
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  );

  it('P lists both existingRunner and plan so the plan can be reconciled', async () => {
    const { dir, service, chain } = await chainWith(both);
    try {
      const p = await service.createTask({ chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
      const context = buildContext(configProvider(), p, await service.snapshot(), false);
      expect(context).toContain('## TddPlan（人工批准，逐字执行）');
      expect(context).toContain('- runner=vitest');
      expect(context).toContain('- runner=mocha');
      expect(context).toContain('- source=package.json#devDependencies.vitest');
      expect(context).toContain('- source=vitest.config.ts#test');
      expect(context).toContain('- bootstrap_files=vitest.config.ts');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('W3 gets runner plus RED/GREEN evidence from the D handoff', async () => {
    const { dir, service, chain } = await chainWith(existing);
    try {
      const d = await service.createTask({ chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
      await service.claimTask(d.id, 'system');
      await service.completeTask(d.id, {
        summary: 'impl', completedAt: Date.now(),
        metadata: {
          changed_files: ['a.ts'], commit_hash: 'abc', branch: 'feat', worktree_dir: '/repo/wt',
          tdd: {
            runner: 'vitest', command: 'npx vitest run', source: 'package.json#devDependencies.vitest',
            test_files: ['a.test.ts'], red: { exit: 1, commit: 'aaa1111' }, green: { exit: 0, commit: 'bbb2222' },
          },
        },
      }, 'd', { boundTaskId: d.id });
      const w3 = await service.createTask({ chainId: chain.id, title: 'W3', assignee: 'w', mode: 'kb', parents: [d.id] }, 'v');
      const context = buildContext(configProvider(), w3, await service.snapshot(), false);
      expect(context).toContain('## TddPlan\n- runner=vitest\n- red: exit=1 commit=aaa1111\n- green: exit=0 commit=bbb2222');
      expect(context).not.toContain('## TddPlan（人工批准，逐字执行）');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('W3 falls back to the runner alone when RED/GREEN are absent', async () => {
    const { dir, service, chain } = await chainWith(existing);
    try {
      const d = await service.createTask({ chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
      await service.claimTask(d.id, 'system');
      await service.completeTask(d.id, {
        summary: 'impl', completedAt: Date.now(),
        metadata: { changed_files: ['a.ts'], commit_hash: 'abc', branch: 'feat', worktree_dir: '/repo/wt', tdd: { test_files: ['a.test.ts'] } },
      }, 'd', { boundTaskId: d.id });
      const w3 = await service.createTask({ chainId: chain.id, title: 'W3', assignee: 'w', mode: 'kb', parents: [d.id] }, 'v');
      const context = buildContext(configProvider(), w3, await service.snapshot(), false);
      expect(context).toContain('## TddPlan\n- runner=vitest');
      expect(context).not.toContain('- red:');
      expect(context).not.toContain('- green:');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('legacy chain without tddPlan projects nothing', async () => {
    const { dir, service, chain } = await chainWith(null);
    try {
      const d = await service.createTask({ chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
      const context = buildContext(configProvider(), d, await service.snapshot(), false);
      expect(context).not.toContain('## TddPlan');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('DT projection carries capabilities.ocr.mode (legacy default managed)', async () => {
    const snapshot = {
      openspec: { layout: true, validator: 'local', state: 'available' },
      skills: { installed: [], state: 'available' },
      presets: { registered: [], state: 'available' },
      mcp: { tapd: false, semble: false, codegraph: false },
      ocr: { available: false, mode: 'degraded', state: 'degraded' },
    };
    const withCaps = await chainWith(existing, snapshot);
    try {
      const dt = await withCaps.service.createTask({ chainId: withCaps.chain.id, title: 'DT', assignee: 'dt', mode: 'review-impl' }, 'v');
      const context = buildContext(configProvider(), dt, await withCaps.service.snapshot(), false);
      expect(context).toContain('- capabilities.ocr.mode=degraded');
    } finally { rmSync(withCaps.dir, { recursive: true, force: true }); }

    const legacy = await chainWith(existing);
    try {
      const dt = await legacy.service.createTask({ chainId: legacy.chain.id, title: 'DT', assignee: 'dt', mode: 'review-impl' }, 'v');
      const context = buildContext(configProvider(), dt, await legacy.service.snapshot(), false);
      expect(context).toContain('- capabilities.ocr.mode=managed');
    } finally { rmSync(legacy.dir, { recursive: true, force: true }); }
  });
});

describe('task context', () => {
  it('requires D completion metadata to include the absolute execution worktree path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-context-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: 'D context', ownerSessionId: 's' }, 'human');
      const task = await service.createTask({ chainId: chain.id, title: 'D execute', assignee: 'd', mode: 'execute' }, 'v');
      const state = await service.snapshot();
      const configProvider = { mode: 'remote' } as unknown as Parameters<typeof buildContext>[0];

      const context = buildContext(configProvider, task, state, false);
      expect(context).toContain('metadata.worktree_dir（当前执行 worktree 的非空绝对路径');
      expect(context).toContain('metadata.worktree_dir');
      expect(context).not.toContain('## D gate event summary');
      const resumeContext = buildContext(configProvider, task, state, true);
      expect(resumeContext).toContain('worktree_dir(absolute execution path)');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('uses D references plus repair delta instead of replaying full source context', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-context-progressive-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: 'D context', ownerSessionId: 's', workspaceDir: '/repo', checklistContractVersion: 1 }, 'human');
      await service.createSpecCard(chain.id, {
        problem: 'One sentence problem', solution: 'FULL_SPEC_SOLUTION_SHOULD_STAY_LAZY',
        user_stories: ['A user story'], impl_decisions: ['A decision'], testing: 'FULL_SPEC_TESTING_SHOULD_STAY_LAZY',
        out_of_scope: 'Outside scope',
      }, 'human');
      const spec = [...(await service.snapshot()).specCards.values()][0]!;
      await service.approveSpecCard(spec.id, 'human');

      const artifactsPath = '/repo/openspec/changes/feature';
      const tasksPath = `${artifactsPath}/tasks.md`;
      const plan = await service.createTask({ chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
      await service.claimTask(plan.id, 'system');
      await service.completeTask(plan.id, {
        summary: 'plan complete',
        metadata: { artifacts_path: artifactsPath, pt_decision: { needed: false }, checklist_contract: { checklistContractVersion: 1, artifactsPath, tasksPath } },
        completedAt: Date.now(),
      }, 'p', { boundTaskId: plan.id });

      const parent = await service.createTask({ chainId: chain.id, title: 'W2', assignee: 'w', mode: 'kb' }, 'v');
      await service.claimTask(parent.id, 'system');
      await service.completeTask(parent.id, {
        summary: 'PARENT_LONG_SUMMARY_SHOULD_STAY_LAZY',
        metadata: { page_path: 'projects/repo/feature.md', kb_url: 'https://kb.test/feature', source_artifacts_path: artifactsPath, source_files: ['PARENT_SOURCE_FILE_LIST_SHOULD_STAY_LAZY'] },
        completedAt: Date.now(),
      }, 'w', { boundTaskId: parent.id });

      const source = await service.createTask({
        chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute', parents: [parent.id],
        body: 'TARGET_REPO=/repo\nTARGET_BRANCH=feat/d\nCURRENT_TASK_DETAILS\n## 评审遗留建议\nOLD_NONBLOCKING_PT_ADVICE\n以上「评审遗留建议」为 PT pass 留档的非阻塞建议，已完整复制；执行时按规格卡与计划完成实现，并在自检中覆盖对应行为。',
      }, 'v');
      const state = await service.snapshot();
      const configProvider = { mode: 'remote' } as unknown as Parameters<typeof buildContext>[0];

      const firstRun = buildContext(configProvider, source, state, false);
      expect(firstRun).toContain('CURRENT_TASK_DETAILS');
      expect(firstRun).toContain('## Spec card reference');
      expect(firstRun).toContain('spec_card_view');
      expect(firstRun).toContain('首轮按任务体与 tasksPath 逐项实施');
      expect(firstRun).not.toContain('FULL_SPEC_SOLUTION_SHOULD_STAY_LAZY');
      expect(firstRun).not.toContain('PARENT_LONG_SUMMARY_SHOULD_STAY_LAZY');
      expect(firstRun).not.toContain('PARENT_SOURCE_FILE_LIST_SHOULD_STAY_LAZY');
      expect(firstRun).not.toContain('OLD_NONBLOCKING_PT_ADVICE');
      expect(firstRun).toContain('page_path=projects/repo/feature.md');
      expect(firstRun).toContain('kb_url=https://kb.test/feature');
      expect(firstRun).toContain(parent.id);
      expect(firstRun).toContain('逐项实施并在验证通过后勾选');
      expect(firstRun).not.toContain('taskRefs'); // 合同不再投影 ref 列表。

      const rework = {
        ...source,
        id: 't_rework',
        title: '[返工] D',
        reworkOfTaskId: source.id,
        reworkReviewTaskId: 'dt-review',
        reviewStatus: 'pending' as const,
        body: `## 返工性质\n只处理当前 issue refs。\n\n\`\`\`markdown\n## 评审遗留建议\nOLD_NONBLOCKING_PT_ADVICE\n以上「评审遗留建议」为 PT pass 留档的非阻塞建议，已完整复制。\n\`\`\`\n\n## 本轮修复清单\n- current issue only\n- refs: ["task-001"]\nCURRENT_REPAIR_DELTA`,
      };
      const repairContext = buildContext(configProvider, rework as never, state, false);
      expect(repairContext).toContain('CURRENT_REPAIR_DELTA');
      expect(repairContext).toContain(tasksPath);
      expect(repairContext).not.toContain('taskRefs');
      expect(repairContext).toContain('task-001'); // The current issue ref remains in the card body.
      expect(repairContext).toContain('不重读源卡、KB 项目页或完整 OpenSpec 文档');
      expect(repairContext).not.toContain('task-025'); // Unrelated refs are deferred to tasks.md.
      expect(repairContext).not.toContain('PARENT_LONG_SUMMARY_SHOULD_STAY_LAZY');
      expect(repairContext).not.toContain('FULL_SPEC_SOLUTION_SHOULD_STAY_LAZY');
      expect(repairContext).not.toContain('OLD_NONBLOCKING_PT_ADVICE');
      expect(repairContext).toContain('page_path=projects/repo/feature.md');
      expect(repairContext).toContain(parent.id);

      const resumedRepair = buildContext(configProvider, rework as never, state, true);
      expect(resumedRepair).toContain(tasksPath);
      expect(resumedRepair).not.toContain('taskRefs');
      expect(resumedRepair).not.toContain('task-025');
      expect(resumedRepair).not.toContain('PARENT_LONG_SUMMARY_SHOULD_STAY_LAZY');
      expect(resumedRepair).not.toContain('## Progress');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('resume delta omits the Progress section but keeps decisions, last failure and gate evidence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-context-resume-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: 'resume', ownerSessionId: 's' }, 'human');
      const d = await service.createTask({ chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
      const dt = await service.createTask({ chainId: chain.id, title: 'DT', assignee: 'dt', mode: 'review-impl', parents: [d.id] }, 'v');
      await service.claimTask(dt.id, 'system');
      await service.comment(dt.id, 'HUMAN_DIRECTION', 'human');
      await service.blockTask(dt.id, 'BLOCKED_REASON', 'system');
      const state = await service.snapshot();
      state.events.push({ seq: 900, chainId: chain.id, taskId: d.id, kind: 'task/gate-passed', payload: {}, author: 'system', at: 1 });

      const context = buildContext({ mode: 'remote', getEffective: () => ({}) } as never, dt, state, true);
      expect(context).not.toContain('## Progress');
      expect(context).toContain('## Decisions');
      expect(context).toContain('HUMAN_DIRECTION');
      expect(context).toContain('last failure: BLOCKED_REASON');
      expect(context).toContain('## Next step');
      expect(context).toContain('## D gate event summary');
      expect(context).toContain('status=verified');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('PT parent handoff uses artifact and decision metadata without replaying the long plan summary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-context-pt-parent-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: 'PT context', ownerSessionId: 's' }, 'human');
      const p = await service.createTask({ chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
      const pt = await service.createTask({ chainId: chain.id, title: 'PT', assignee: 'pt', mode: 'review-plan', parents: [p.id], body: 'PT_TASK_DELTA' }, 'v');
      const state = await service.snapshot();
      state.handoffs.set(p.id, {
        summary: 'DUPLICATED_PLAN_SUMMARY '.repeat(40),
        metadata: {
          artifacts_path: '/repo/openspec/changes/set-state',
          pt_decision: { needed: true, reason: 'many tasks' },
          checklist_contract: {
            checklistContractVersion: 1, artifactsPath: '/repo/openspec/changes/set-state',
            tasksPath: '/repo/openspec/changes/set-state/tasks.md',
          },
          irrelevant_parent_blob: 'IRRELEVANT_PARENT_METADATA '.repeat(30),
        },
        completedAt: 1,
      });

      const context = buildContext({ mode: 'remote' } as never, pt, state, false);
      expect(context).toContain('PT_TASK_DELTA');
      expect(context).toContain('/repo/openspec/changes/set-state');
      expect(context).toContain('"needed":true');
      expect(context).not.toContain('taskRefs');
      expect(context).not.toContain('"1.34"');
      expect(context).not.toContain('DUPLICATED_PLAN_SUMMARY');
      expect(context).not.toContain('IRRELEVANT_PARENT_METADATA');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('DT parent handoff keeps all reviewable branch, worktree, file, commit and test evidence without summary duplication', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-context-dt-parent-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: 'DT context', ownerSessionId: 's' }, 'human');
      const d = await service.createTask({ chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
      const dt = await service.createTask({ chainId: chain.id, title: 'DT', assignee: 'dt', mode: 'review-impl', parents: [d.id] }, 'v');
      const state = await service.snapshot();
      const changedFiles = Array.from({ length: 25 }, (_, i) => `src/feature-${i + 1}.ts`);
      const testFiles = ['tests/feature.test.ts', 'tests/feature-edge.test.ts'];
      state.handoffs.set(d.id, {
        summary: 'DUPLICATED_IMPLEMENTATION_SUMMARY '.repeat(30),
        metadata: {
          branch: 'feat/set-state', worktree_dir: '/repo/.worktrees/set-state', changed_files: changedFiles,
          commit_hash: 'abcdef0123456789', push: 'origin/feat/set-state',
          tdd: { test_files: testFiles, test_first: true },
          verification: { focused_tests: 'exit 0; 19 passed', build: 'exit 0', lint: 'exit 0' },
          pre_existing_failures: [{ file: 'tests/unrelated.test.ts', reason: 'baseline', evidence: 'outside scope' }],
          review_evidence: { issues: ['SELF_REVIEW_DUPLICATE '.repeat(50)] },
          irrelevant_parent_blob: 'IRRELEVANT_PARENT_METADATA '.repeat(30),
        },
        completedAt: 1,
      });

      const context = buildContext({ mode: 'remote', getEffective: () => ({}) } as never, dt, state, false);
      expect(context).toContain('"branch":"feat/set-state"');
      expect(context).toContain('"worktree_dir":"/repo/.worktrees/set-state"');
      expect(context).toContain('src/feature-25.ts');
      expect(context).toContain('"commit_hash":"abcdef0123456789"');
      expect(context).toContain('origin/feat/set-state');
      expect(context).toContain('tests/feature-edge.test.ts');
      expect(context).toContain('"test_first":true');
      expect(context).toContain('19 passed');
      expect(context).toContain('tests/unrelated.test.ts');
      expect(context).not.toContain('DUPLICATED_IMPLEMENTATION_SUMMARY');
      expect(context).not.toContain('SELF_REVIEW_DUPLICATE');
      expect(context).not.toContain('IRRELEVANT_PARENT_METADATA');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('summarizes only the latest system gate event for each direct D execute parent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-context-dt-gates-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: 'DT gate evidence', ownerSessionId: 's' }, 'human');
      const firstD = await service.createTask({ chainId: chain.id, title: 'First D parent', assignee: 'd', mode: 'execute' }, 'v');
      const secondD = await service.createTask({ chainId: chain.id, title: 'Second D parent', assignee: 'd', mode: 'execute' }, 'v');
      const dt = await service.createTask({ chainId: chain.id, title: 'DT', assignee: 'dt', mode: 'review-impl', parents: [firstD.id, secondD.id] }, 'v');
      const state = await service.snapshot();
      state.events.push(
        { seq: 81, chainId: chain.id, taskId: firstD.id, kind: 'task/gate-passed', payload: {}, author: 'system', at: 1 },
        { seq: 82, chainId: chain.id, taskId: secondD.id, kind: 'task/gate-failed', payload: {}, author: 'system', at: 2 },
        { seq: 85, chainId: chain.id, taskId: firstD.id, kind: 'task/gate-failed', payload: {}, author: 'system', at: 3 },
        { seq: 86, chainId: chain.id, taskId: secondD.id, kind: 'task/gate-passed', payload: {}, author: 'system', at: 4 },
      );

      const context = buildContext({ mode: 'remote', getEffective: () => ({}) } as never, dt, state, false);
      const gateSummary = context.split('## D gate event summary (read-only)\n')[1]?.split('\n\n## ')[0] ?? '';
      expect(context).toContain(`latest task/gate-failed seq=85 status=failed; execution unverified (D parent ${firstD.id})`);
      expect(context).toContain(`latest task/gate-passed seq=86 status=verified (D parent ${secondD.id})`);
      expect(gateSummary.match(/^- latest /gm)).toHaveLength(2);
      expect(context).not.toContain(`seq=81`);
      expect(context).not.toContain(`seq=82`);
      expect(context).toContain('task/gate-passed means the system gate executed the D-declared command and accepted its result');
      expect(context).toContain('task/gate-failed may be a preflight or command failure and does not by itself prove execution');
      expect(buildContext({ mode: 'remote', getEffective: () => ({}) } as never, dt, state, true))
        .toContain(`latest task/gate-failed seq=85 status=failed; execution unverified (D parent ${firstD.id})`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('excludes non-system, non-parent and cross-chain gate events', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-context-dt-gate-scope-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: 'DT gate scope', ownerSessionId: 's' }, 'human');
      const d = await service.createTask({ chainId: chain.id, title: 'D parent', assignee: 'd', mode: 'execute' }, 'v');
      const unrelatedD = await service.createTask({ chainId: chain.id, title: 'Unrelated D', assignee: 'd', mode: 'execute' }, 'v');
      const otherChain = await service.createChain({ title: 'Other chain', ownerSessionId: 's' }, 'human');
      const otherChainD = await service.createTask({ chainId: otherChain.id, title: 'Other-chain D', assignee: 'd', mode: 'execute' }, 'v');
      const dt = await service.createTask({ chainId: chain.id, title: 'DT', assignee: 'dt', mode: 'review-impl', parents: [d.id] }, 'v');
      const state = await service.snapshot();
      state.events.push(
        { seq: 91, chainId: chain.id, taskId: d.id, kind: 'task/gate-passed', payload: {}, author: 'human', at: 1 },
        { seq: 92, chainId: chain.id, taskId: unrelatedD.id, kind: 'task/gate-failed', payload: {}, author: 'system', at: 2 },
        { seq: 93, chainId: otherChain.id, taskId: otherChainD.id, kind: 'task/gate-passed', payload: {}, author: 'system', at: 3 },
        { seq: 94, chainId: otherChain.id, taskId: d.id, kind: 'task/gate-failed', payload: {}, author: 'system', at: 4 },
      );

      const context = buildContext({ mode: 'remote', getEffective: () => ({}) } as never, dt, state, false);
      expect(context).toContain(`unverified (no system gate event; D parent ${d.id})`);
      for (const seq of [91, 92, 93, 94]) expect(context).not.toContain(`seq=${seq}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.each([
    ['missing event', []],
    ['skipped event', [{ seq: 91, kind: 'task/gate-skipped' as const, payload: { reason: 'SKIPPED_REASON_SECRET' } }]],
  ])('marks %s as unverified', async (_label, gateEvents) => {
    const dir = mkdtempSync(join(tmpdir(), 'task-context-dt-gate-unverified-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: 'DT missing gate event', ownerSessionId: 's' }, 'human');
      const d = await service.createTask({ chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
      const dt = await service.createTask({ chainId: chain.id, title: 'DT', assignee: 'dt', mode: 'review-impl', parents: [d.id] }, 'v');
      const state = await service.snapshot();
      state.events.push(...gateEvents.map(event => ({
        seq: event.seq,
        chainId: chain.id,
        taskId: d.id,
        kind: event.kind,
        payload: event.payload,
        author: 'system',
        at: event.seq,
      })));

      const context = buildContext({ mode: 'remote', getEffective: () => ({}) } as never, dt, state, false);
      if (gateEvents.length === 0) {
        expect(context).toContain(`unverified (no system gate event; D parent ${d.id})`);
      } else {
        expect(context).toContain(`latest task/gate-skipped seq=91 status=unverified (D parent ${d.id})`);
        expect(context).not.toContain('SKIPPED_REASON_SECRET');
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('does not expose gate detail, reason, output tail or raw command output in DT context', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-context-dt-gate-redaction-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: 'DT gate redaction', ownerSessionId: 's' }, 'human');
      const d = await service.createTask({ chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
      const dt = await service.createTask({ chainId: chain.id, title: 'DT', assignee: 'dt', mode: 'review-impl', parents: [d.id] }, 'v');
      const state = await service.snapshot();
      state.events.push({
        seq: 101,
        chainId: chain.id,
        taskId: d.id,
        kind: 'task/gate-passed',
        payload: {
          detail: 'DETAIL_SECRET', reason: 'REASON_SECRET', outputTail: 'OUTPUT_TAIL_SECRET',
          output: 'RAW_COMMAND_OUTPUT_SECRET', command: 'RAW_COMMAND_SECRET',
        },
        author: 'system',
        at: 1,
      });

      const context = buildContext({ mode: 'remote', getEffective: () => ({}) } as never, dt, state, false);
      expect(context).toContain('latest task/gate-passed seq=101 status=verified');
      for (const secret of ['DETAIL_SECRET', 'REASON_SECRET', 'OUTPUT_TAIL_SECRET', 'RAW_COMMAND_OUTPUT_SECRET', 'RAW_COMMAND_SECRET']) {
        expect(context).not.toContain(secret);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.each([
    ['approved SpecCard targetBranch takes precedence', 'release/1.0', 'TARGET_BRANCH=stale-parent', 'release/1.0', 'approved SpecCard.targetBranch'],
    ['D parent TARGET_BRANCH is the fallback', undefined, 'TARGET_BRANCH=feat/confirmed', 'feat/confirmed', 'D parent task'],
  ] as const)('DT resolves managed review base from %s', async (_case, specBranch, dBody, expectedBranch, expectedSource) => {
    const dir = mkdtempSync(join(tmpdir(), 'task-context-dt-branch-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: 'DT target branch', ownerSessionId: 's', workspaceDir: '/repo' }, 'human');
      const card = await service.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
      }, 'human', specBranch);
      await service.approveSpecCard(card.id, 'human');
      const d = await service.createTask({ chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute', body: dBody }, 'v');
      const dt = await service.createTask({ chainId: chain.id, title: 'DT', assignee: 'dt', mode: 'review-impl', parents: [d.id] }, 'v');
      const state = await service.snapshot();
      const configProvider = {
        mode: 'remote',
        getEffective: () => ({ reviewEngine: { mode: 'managed', managed: { provider: 'reviewer', model: 'review-model' } } }),
      } as never;

      const context = buildContext(configProvider, dt, state, false);
      expect(context).toContain(`target_branch=${expectedBranch}`);
      expect(context).toContain(`source=${expectedSource}`);
      expect(context).toContain(`from:'${expectedBranch}'`);
      expect(context).toContain('to:<metadata.branch>');
      expect(context).not.toContain('from:<TARGET_BRANCH>');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('DT blocks for target-branch-unresolved instead of guessing when SpecCard and D parent omit it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-context-dt-branch-missing-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: 'DT missing target branch', ownerSessionId: 's', workspaceDir: '/repo' }, 'human');
      const card = await service.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
      }, 'human');
      await service.approveSpecCard(card.id, 'human');
      const d = await service.createTask({ chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute', body: 'TARGET_REPO=/repo' }, 'v');
      const dt = await service.createTask({ chainId: chain.id, title: 'DT', assignee: 'dt', mode: 'review-impl', parents: [d.id] }, 'v');
      const state = await service.snapshot();
      const configProvider = {
        mode: 'remote', getEffective: () => ({ reviewEngine: { mode: 'managed' } }),
      } as never;

      const context = buildContext(configProvider, dt, state, false);
      expect(context).toContain('target-branch-unresolved');
      expect(context).toContain('kanban_block');
      expect(context).toContain('不得猜测');
      expect(context).not.toContain('from:<TARGET_BRANCH>');
      expect(context).not.toContain("from:'<branch>'");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.each([
    ['p', 'openspec'],
    ['pt', 'review-plan'],
    ['dt', 'review-impl'],
  ] as const)('%s rework context retains the complete approved spec basis', async (assignee, mode) => {
    const dir = mkdtempSync(join(tmpdir(), `task-context-${assignee}-spec-`));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: `${assignee} rework spec`, ownerSessionId: 's', workspaceDir: '/repo' }, 'human');
      const card = await service.createSpecCard(chain.id, {
        problem: 'APPROVED_PROBLEM_FACT', solution: 'APPROVED_SOLUTION_FACT', user_stories: ['APPROVED_USER_STORY_FACT'],
        impl_decisions: ['APPROVED_DECISION_FACT'], testing: 'APPROVED_TESTING_FACT', out_of_scope: 'APPROVED_OUT_OF_SCOPE_FACT',
      }, 'human');
      await service.approveSpecCard(card.id, 'human');
      const task = await service.createTask({ chainId: chain.id, title: `${assignee} task`, assignee, mode, body: 'TASK_SPECIFIC_REPAIR_DELTA' }, 'v');
      const state = await service.snapshot();
      const repair = { ...task, reworkOfTaskId: 'root-task', reviewStatus: 'pending' as const };
      const configProvider = { mode: 'remote', getEffective: () => ({}) } as never;

      const context = buildContext(configProvider, repair as never, state, false);
      for (const fact of [
        'APPROVED_PROBLEM_FACT', 'APPROVED_SOLUTION_FACT', 'APPROVED_USER_STORY_FACT',
        'APPROVED_DECISION_FACT', 'APPROVED_TESTING_FACT', 'APPROVED_OUT_OF_SCOPE_FACT', 'TASK_SPECIFIC_REPAIR_DELTA',
      ]) expect(context).toContain(fact);
      expect(context).toContain('## Spec card (approved)');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
