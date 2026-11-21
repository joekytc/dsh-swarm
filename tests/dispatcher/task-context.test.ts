import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { buildContext } from '../../src/dispatcher/task-context.js';
import { createContractExecutionFixture } from '../helpers/contract-execution-fixture.js';

let previousDshHome: string | undefined;
let isolatedDshHome: string;

beforeEach(() => {
  previousDshHome = process.env.DSH_HOME;
  isolatedDshHome = mkdtempSync(join(tmpdir(), 'task-context-dsh-home-'));
  process.env.DSH_HOME = isolatedDshHome;
});

afterEach(() => {
  if (previousDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previousDshHome;
  rmSync(isolatedDshHome, { recursive: true, force: true });
});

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

  it('D gets the compact frozen-scope block with execution and revision rules', async () => {
    const { dir, service, chain } = await chainWith(existing);
    try {
      const d = await service.createTask({ chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
      const context = buildContext(configProvider(), d, await service.snapshot(), false);
      expect(context).toContain('## TddPlan (approved verification goals and scope)');
      expect(context).toContain('mode=tdd runner=vitest command="npx vitest run" source=package.json#devDependencies.vitest');
      expect(context).toContain('测试目标、验证层次与批准范围保持不变');
      expect(context).toContain('project-recommendation');
      expect(context).toContain('user-requirement');
      expect(context).toContain('转运行时中断');
      expect(context).toContain('计划外依赖/scripts/测试配置/构建文件会被拒绝');
      expect(context).not.toContain('## TddPlan（人工批准，范围冻结）');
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
        expect(context).toContain('## TddPlan（人工批准，范围冻结）');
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
      expect(context).toContain('## TddPlan（人工批准，范围冻结）');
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
      expect(context).toContain('## TddPlan\n- runner=vitest\n- D-reported red: exit=1 commit=aaa1111\n- D-reported green: exit=0 commit=bbb2222');
      expect(context).not.toContain('## TddPlan（人工批准，范围冻结）');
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
      expect(context).not.toContain('- D-reported red:');
      expect(context).not.toContain('- D-reported green:');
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
  it('retains legacy execution duties in every D scenario after removing them from the stable kernel', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-context-legacy-body-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: 'legacy body', ownerSessionId: 's', workspaceDir: '/repo', checklistContractVersion: 1 }, 'human');
      const spec = await service.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
      }, 'human', null, {
        version: 1, mode: 'tdd', existingRunner: {
          runner: 'vitest', command: ['npx', 'vitest', 'run'], source: 'package.json#devDependencies.vitest',
          testPattern: ['tests/**/*.test.ts'], evidence: ['package.json#scripts.test'],
        },
      } as never);
      await service.approveSpecCard(spec.id, 'human');
      const task = await service.createTask({ chainId: chain.id, title: 'D execute', assignee: 'd', mode: 'execute' }, 'v');
      const state = await service.snapshot();
      const provider = { mode: 'remote', getEffective: () => ({}) } as unknown as Parameters<typeof buildContext>[0];
      for (const resume of [false, true]) {
        const context = buildContext(provider, task, state, resume);
        expect(context).toContain('executionContractMode=legacy');
        expect(context).toContain('任何非零退出码（包括 126/127、command not found）');
        expect(context).toContain('tdd_bootstrap');
        expect(context).toContain('包数 ≥2');
        expect(context).toContain('真实本地提交');
        expect(context).toContain('<!-- dsh-task:');
        expect(context).toContain('禁止完成前一次性全勾选');
        expect(context).not.toContain('本链任务项 ≥3');
        expect(context).not.toContain('门禁拒绝或本任务阻塞时');
        expect(context).toContain(resume ? '## Resume delta' : '## 执行者职责');
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects unsupported execution markers instead of sending a legacy body', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-context-version-guard-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: 'bad marker', ownerSessionId: 's', workspaceDir: '/repo' }, 'human');
      const task = await service.createTask({ chainId: chain.id, title: 'D execute', assignee: 'd', mode: 'execute' }, 'v');
      const state = await service.snapshot();
      state.chains.set(chain.id, { ...state.chains.get(chain.id)!, executionContractVersion: 3 as never });
      const provider = { mode: 'remote', getEffective: () => ({}) } as unknown as Parameters<typeof buildContext>[0];
      expect(() => buildContext(provider, task, state, false)).toThrow('unsupported executionContractVersion marker');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('fails closed before v2 prompt fallback when the v2 resolver is unavailable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-context-v2-guard-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: 'v2 guard', ownerSessionId: 's', workspaceDir: '/repo' }, 'human');
      const task = await service.createTask({ chainId: chain.id, title: 'D execute', assignee: 'd', mode: 'execute' }, 'v');
      const state = await service.snapshot();
      state.chains.set(chain.id, { ...state.chains.get(chain.id)!, executionContractVersion: 2 });
      const provider = { mode: 'remote', getEffective: () => ({}) } as unknown as Parameters<typeof buildContext>[0];
      expect(() => buildContext(provider, task, state, false)).toThrow('execution-contract-v2 contract context unavailable: active-contract-unavailable');
      expect(() => buildContext(provider, task, state, true)).toThrow('execution-contract-v2 contract context unavailable: active-contract-unavailable');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.each([
    ['p', 'openspec', ['pt_decision', 'checklist_contract', 'SpecCard.tddPlan', '上游协议遵循说明']],
    ['pt', 'review-plan', ['review_evidence', 'legacy: true', '旧账是否清零']],
    ['dt', 'review-impl', ['test = { exit: 0, runner', 'reviewEngine.mode', '[exit code: N]', 'ocr_review']],
    ['w', 'kb', ['wiki_write', 'page_path', 'kb_url']],
  ] as const)('retains the removed %s legacy instructions in the runner body', async (assignee, mode, expected) => {
    const dir = mkdtempSync(join(tmpdir(), `task-context-${assignee}-legacy-body-`));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: `${assignee} legacy`, ownerSessionId: 's', workspaceDir: '/repo' }, 'human');
      const task = await service.createTask({ chainId: chain.id, title: assignee, assignee, mode }, 'v');
      const provider = { mode: 'remote', getEffective: () => ({ reviewEngine: { mode: 'delegate' } }) } as unknown as Parameters<typeof buildContext>[0];
      for (const resume of [false, true]) {
        const context = buildContext(provider, task, await service.snapshot(), resume);
        expect(context).toContain('executionContractMode=legacy');
        for (const text of expected) expect(context).toContain(text);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('uses the rework relationship to keep current D duties distinct from an initial card', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-context-rework-legacy-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: 'rework', ownerSessionId: 's', workspaceDir: '/repo', checklistContractVersion: 1 }, 'human');
      const task = await service.createTask({ chainId: chain.id, title: 'D rework', assignee: 'd', mode: 'execute' }, 'v');
      const rework = { ...task, reworkOfTaskId: 'source-d', body: '## 本轮修复清单\nFIX_CURRENT_CRITERION' };
      const state = await service.snapshot();
      state.tasks.set(rework.id, rework);
      const provider = { mode: 'remote', getEffective: () => ({}) } as unknown as Parameters<typeof buildContext>[0];
      const context = buildContext(provider, rework, state, false);
      expect(context).toContain('FIX_CURRENT_CRITERION');
      expect(context).toContain('按本轮 issues/refs 定点修复');
      expect(context).toContain('返工保留已完成项');
      expect(context).toContain('executionContractMode=legacy');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('states checklist-v1 D worktree requirements without imposing them on legacy-null chains', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-context-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: 'D context', ownerSessionId: 's', checklistContractVersion: 1 }, 'human');
      const task = await service.createTask({ chainId: chain.id, title: 'D execute', assignee: 'd', mode: 'execute' }, 'v');
      const state = await service.snapshot();
      const configProvider = { mode: 'remote' } as unknown as Parameters<typeof buildContext>[0];

      const context = buildContext(configProvider, task, state, false);
      expect(context).toContain('metadata.worktree_dir（当前执行 worktree 的非空绝对路径');
      expect(context).toContain('metadata.worktree_dir');
      expect(context).not.toContain('## D gate event summary');
      const resumeContext = buildContext(configProvider, task, state, true);
      expect(resumeContext).toContain('worktree_dir(absolute execution path)');
      expect(resumeContext).toContain('metadata.branch');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps prompt exact-output required keys inside properties and out of the downstream-only set', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-context-d-schema-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: 'D schema', ownerSessionId: 's', checklistContractVersion: 1 }, 'human');
      const task = await service.createTask({ chainId: chain.id, title: 'D execute', assignee: 'd', mode: 'execute' }, 'v');
      const prompt = buildContext(
        { mode: 'remote', getEffective: () => ({}) } as unknown as Parameters<typeof buildContext>[0],
        task,
        await service.snapshot(),
        false,
      );
      const line = prompt.split('\n').find(candidate => candidate.startsWith('- exact output schema: '));
      expect(line).toBeDefined();
      const schema = JSON.parse(line!.slice('- exact output schema: '.length)) as {
        properties?: Record<string, unknown>;
        required?: string[];
        anyOf?: Array<{ properties?: Record<string, unknown>; required?: string[] }>;
      };
      const properties = new Set(Object.keys(schema.properties ?? {}));
      const required = new Set(schema.required ?? []);
      expect([...required].filter(key => !properties.has(key))).toEqual([]);
      for (const key of ['branch', 'verification', 'pre_existing_failures']) expect(required).not.toContain(key);
      expect(prompt).toContain('下游建议填写 metadata.branch');
      expect(prompt).toContain('缺失不会拒绝 legacy complete');
      for (const branch of schema.anyOf ?? []) {
        const branchProperties = new Set(Object.keys(branch.properties ?? {}));
        expect((branch.required ?? []).filter(key => !branchProperties.has(key))).toEqual([]);
        expect(branch.required ?? []).not.toContain('branch');
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('allows a legacy D task to complete when downstream-only fields are absent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-context-d-complete-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: 'D complete', ownerSessionId: 's', workspaceDir: dir }, 'human');
      const task = await service.createTask({ chainId: chain.id, title: 'D execute', assignee: 'd', mode: 'execute' }, 'v');
      await service.claimTask(task.id, 'system');
      await expect(service.completeTask(task.id, {
        summary: 'delivered receiver fields only',
        metadata: {
          changed_files: ['src/example.ts'],
          commit_hash: 'abcdef0',
          tdd: { test_files: ['tests/example.test.ts'], test_first: true },
        },
        completedAt: Date.now(),
      }, 'd', { boundTaskId: task.id })).resolves.toMatchObject({ id: task.id, status: 'done' });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps checklist_contract conditional on the persisted chain version for P prompts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-context-p-checklist-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const provider = { mode: 'remote', getEffective: () => ({}) } as unknown as Parameters<typeof buildContext>[0];
      for (const version of [1, null] as const) {
        const chain = await service.createChain({
          title: `P checklist ${version ?? 'legacy'}`,
          ownerSessionId: 's',
          ...(version === 1 ? { checklistContractVersion: 1 as const } : {}),
        }, 'human');
        const task = await service.createTask({ chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
        const prompt = buildContext(provider, task, await service.snapshot(), false);
        const mechanicalLine = prompt.split('\n').find(line => line.startsWith('- legacy 接收端机械校验'));
        if (version === 1) {
          expect(mechanicalLine).toContain('checklist_contract');
          expect(prompt).toContain('v1 checklist_contract');
        } else {
          expect(mechanicalLine).not.toContain('checklist_contract');
          expect(prompt).toContain('本链非 checklist-v1，不要求 checklist_contract');
        }
      }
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

  it('delivers the PT pass advice that V actually writes into the D task body', async () => {
    // The V orchestrator writes the advice section with this exact heading
    // (src/dispatcher/v-orchestrator.ts). Master plan v1.1 §T10 Step 4 and
    // row R06 require 建议单列，已解决仅引用，D 可取舍 — D must actually see
    // the advice. The historical "PT pass 留档的非阻塞建议" wording is a
    // different, older section and keeps its own behaviour.
    const dir = mkdtempSync(join(tmpdir(), 'task-context-pt-advice-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({
        title: 'D advice', ownerSessionId: 's', workspaceDir: '/repo', checklistContractVersion: 1,
      }, 'human');
      await service.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
      }, 'human');
      const spec = [...(await service.snapshot()).specCards.values()][0]!;
      await service.approveSpecCard(spec.id, 'human');

      const source = await service.createTask({
        chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute',
        body: [
          'TARGET_REPO=/repo',
          'TARGET_BRANCH=feat/d',
          '## 评审遗留建议（PT 评审 pass 留档，非阻塞；原文完整复制进 D 卡 body 末尾「评审遗留建议」节，不得删改省略）',
          '- [low] 保留公开接口注释 — location: src/api.ts; problem: 注释与实现不一致; suggestion: 同步注释; refs: task-001; resolved=false',
        ].join('\n'),
      }, 'v');
      const state = await service.snapshot();
      const configProvider = { mode: 'remote' } as unknown as Parameters<typeof buildContext>[0];

      const context = buildContext(configProvider, source, state, false);
      expect(context).toContain('评审遗留建议');
      expect(context).toContain('保留公开接口注释');
      expect(context).toContain('src/api.ts');
      expect(context).toContain('refs: task-001');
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
      await service.unblockTask(dt.id, { disposition: 'redirect', reason: 'HUMAN_DISPOSITION_REASON' }, 'human');
      const state = await service.snapshot();
      state.events.push({ seq: 900, chainId: chain.id, taskId: d.id, kind: 'task/gate-passed', payload: {}, author: 'system', at: 1 });

      const context = buildContext({ mode: 'remote', getEffective: () => ({}) } as never, dt, state, true);
      expect(context).not.toContain('## Progress');
      expect(context).toContain('## Decisions');
      expect(context).toContain('HUMAN_DIRECTION');
      expect(context).toContain('last failure: BLOCKED_REASON');
      expect(context).toContain('## 上次阻塞诊断');
      expect(context).toContain('## 人工处置');
      expect(context).toContain('处置类型：redirect');
      expect(context).toContain('HUMAN_DISPOSITION_REASON');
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
      const resume = buildContext({ mode: 'remote' } as never, pt, state, true);
      expect(resume).toContain('artifacts_path|review_evidence.reviewPage');
      expect(resume).toContain('artifacts_path 位于 handoff.metadata 顶层');
      expect(resume).toContain('review_evidence.reviewPage 位于 handoff.metadata.review_evidence 内');
      expect(resume).toContain('顶层 reviewPage 是兼容别名，权威位置是 review_evidence.reviewPage');
      expect(resume).not.toContain('两者均为 metadata 顶层键');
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

describe('D delivery field source facts', () => {
  const configProvider = () => ({ mode: 'remote', getEffective: () => ({}) }) as never;

  async function dChainWithTargetBranch(targetBranch: string | null) {
    const dir = mkdtempSync(join(tmpdir(), 'task-context-d-source-'));
    const service = new KanbanService(new FileEventStore(dir));
    const chain = await service.createChain(
      { title: 'd source', ownerSessionId: 's', workspaceDir: '/repo' }, 'human');
    const card = await service.createSpecCard(chain.id, {
      problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
    }, 'human', targetBranch);
    await service.approveSpecCard(card.id, 'human');
    const d = await service.createTask(
      { chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
    return { dir, service, chain, d };
  }

  it('describes execution fields and limits reuse to the current task or rework lineage', async () => {
    const { dir, service, chain, d } = await dChainWithTargetBranch('main');
    try {
      const context = buildContext(configProvider(), d, await service.snapshot(), false);
      expect(context).toContain('## 交付字段来源');
      expect(context).toContain('本任务实际执行 worktree 的绝对路径');
      expect(context).toContain('已有交接记录可用于核对本任务的执行身份');
      expect(context).toContain('无任务或返工关联的历史路径');
      expect(context).toContain('metadata.branch = 该执行 worktree 实际检出的 feature 分支名');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('gives the resolved target branch as a system fact when the spec card approved one', async () => {
    const { dir, service, chain, d } = await dChainWithTargetBranch('release/2026-10');
    try {
      const context = buildContext(configProvider(), d, await service.snapshot(), false);
      expect(context).toContain('target_branch = release/2026-10');
      expect(context).toContain('source=approved SpecCard.targetBranch');
      // 有合法目标分支时不得要求阻塞。
      expect(context).not.toContain('target-branch-unresolved');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('fails closed with target-branch-unresolved when no approved target branch exists', async () => {
    const { dir, service, chain, d } = await dChainWithTargetBranch(null);
    try {
      const context = buildContext(configProvider(), d, await service.snapshot(), false);
      expect(context).toContain('target_branch **未解析**');
      expect(context).toContain('target-branch-unresolved');
      expect(context).toContain('不得猜测');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('fails closed for V2 W2 when no active plan has been adopted', async () => {
    const { dir, service, chain } = await dChainWithTargetBranch('main');
    try {
      const w2 = await service.createTask({ chainId: chain.id, title: 'W2', assignee: 'w', mode: 'kb' }, 'v');
      const state = await service.snapshot();
      const contracts = createContractExecutionFixture().index;
      const active = contracts.active.get('chain-1')!;
      contracts.active.delete('chain-1');
      contracts.active.set(chain.id, { ...active, planRef: null });
      contracts.budgetLimits.delete('chain-1:obligation-tests');
      contracts.budgetLimits.set(chain.id + ':obligation-tests', 5);
      for (const [key, binding] of [...contracts.obligationBindings]) {
        if (key.startsWith('chain-1:')) {
          contracts.obligationBindings.delete(key);
          contracts.obligationBindings.set(chain.id + key.slice('chain-1'.length), binding);
        }
      }
      state.contracts = contracts;
      const currentChain = state.chains.get(chain.id)!;
      state.chains.set(chain.id, { ...currentChain, executionContractVersion: 2 });

      expect(() => buildContext(configProvider(), w2, state, false)).toThrow(
        'execution-contract-v2 contract context unavailable: active-plan-adoption-required: W2 requires the exact adopted active plan; refusing legacy prompt fallback',
      );
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('uses dispatch history rather than the post-claim status to choose the V2 scenario', async () => {
    const { dir, service, chain } = await dChainWithTargetBranch('main');
    try {
      const p = await service.createTask({ chainId: chain.id, title: 'P current', assignee: 'p', mode: 'openspec' }, 'v');
      await service.claimTask(p.id, 'system');
      const state = await service.snapshot();
      const contracts = createContractExecutionFixture().index;
      const active = contracts.active.get('chain-1')!;
      contracts.active.delete('chain-1');
      contracts.active.set(chain.id, active);
      state.contracts = contracts;
      state.chains.set(chain.id, { ...state.chains.get(chain.id)!, executionContractVersion: 2 });
      const task = state.tasks.get(p.id)!;
      expect(task.status).toBe('running');
      const provider = configProvider();
      expect(buildContext(provider, task, state, false)).toContain('scenario=首卡');

      const rework = { ...task, reworkOfTaskId: 'prior-d' };
      state.tasks.set(task.id, rework);
      expect(buildContext(provider, rework, state, false)).toContain('scenario=返工');
      expect(buildContext(provider, rework, state, true)).toContain('scenario=续跑');

      state.events.push({
        seq: (state.events.at(-1)?.seq ?? 0) + 1,
        chainId: chain.id, taskId: task.id, kind: 'task/blocked',
        payload: { reason: 'resume after a real stop' }, author: 'system', at: Date.now(),
      });
      expect(buildContext(provider, rework, state, false)).toContain('scenario=续跑');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('fails closed for every V2 D execution when the persisted anchor is absent', async () => {
    const { dir, service, chain, d } = await dChainWithTargetBranch('main');
    try {
      const state = await service.snapshot();
      const contracts = createContractExecutionFixture().index;
      const active = contracts.active.get('chain-1')!;
      contracts.active.delete('chain-1');
      contracts.active.set(chain.id, active);
      state.contracts = contracts;
      state.chains.set(chain.id, { ...state.chains.get(chain.id)!, executionContractVersion: 2 });
      expect(() => buildContext(configProvider(), d, state, false)).toThrow(
        'delivery-anchor-unavailable: refusing V2 D prompt without a persisted worktree anchor',
      );
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('fails closed when a persisted V2 D anchor has an incomplete required field', async () => {
    const { dir, service, chain, d } = await dChainWithTargetBranch('main');
    try {
      const state = await service.snapshot();
      const fixture = createContractExecutionFixture();
      const contracts = fixture.index;
      const active = contracts.active.get('chain-1')!;
      contracts.active.delete('chain-1');
      contracts.active.set(chain.id, active);
      const budget = contracts.budgetLimits.get('chain-1:obligation-tests')!;
      contracts.budgetLimits.delete('chain-1:obligation-tests');
      contracts.budgetLimits.set(chain.id + ':obligation-tests', budget);
      for (const [key, binding] of [...contracts.obligationBindings]) {
        if (key.startsWith('chain-1:')) {
          contracts.obligationBindings.delete(key);
          contracts.obligationBindings.set(chain.id + key.slice('chain-1'.length), binding);
        }
      }
      state.contracts = contracts;
      const currentChain = state.chains.get(chain.id)!;
      state.chains.set(chain.id, { ...currentChain, executionContractVersion: 2 });
      (state.runtime.adoptedChains as Map<string, unknown>).set(chain.id, { deliveryAnchorVersion: 1 });
      state.runtime.deliveryAnchors.set(d.id, {
        repoDir: '/repo', worktreeDir: '', branch: 'feature/test', baseSha: 'base-sha',
        initialStatusSha256: 'status-sha', initialFiles: [],
      } as never);
      expect(() => buildContext(configProvider(), d, state, false)).toThrow(
        'delivery-anchor-unavailable: refusing V2 D prompt without a persisted worktree anchor',
      );
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps the full persisted D anchor in the detail section after focus', async () => {
    const { dir, service, chain, d } = await dChainWithTargetBranch('main');
    try {
      const state = await service.snapshot();
      const contracts = createContractExecutionFixture().index;
      const active = contracts.active.get('chain-1')!;
      contracts.active.delete('chain-1');
      contracts.active.set(chain.id, active);
      const budget = contracts.budgetLimits.get('chain-1:obligation-tests')!;
      contracts.budgetLimits.delete('chain-1:obligation-tests');
      contracts.budgetLimits.set(chain.id + ':obligation-tests', budget);
      for (const [key, binding] of [...contracts.obligationBindings]) {
        if (key.startsWith('chain-1:')) {
          contracts.obligationBindings.delete(key);
          contracts.obligationBindings.set(chain.id + key.slice('chain-1'.length), binding);
        }
      }
      state.contracts = contracts;
      state.chains.set(chain.id, { ...state.chains.get(chain.id)!, executionContractVersion: 2 });
      (state.runtime.adoptedChains as Map<string, unknown>).set(chain.id, { deliveryAnchorVersion: 1 });
      state.runtime.deliveryAnchors.set(d.id, {
        repoDir: '/approved/repo', worktreeDir: '/bound/worktree', branch: 'feature/test', baseSha: 'base-sha',
        initialStatusSha256: 'status-sha', initialFiles: [],
      } as never);

      const context = buildContext(configProvider(), d, state, false);
      const details = context.split('## D delivery worktree anchor')[1];
      expect(details).toContain('repoDir=/approved/repo');
      expect(details).toContain('worktreeDir=/bound/worktree');
      expect(details).toContain('branch=feature/test');
      expect(details).toContain('baseSha=base-sha');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('does not inject the delivery source section for roles other than D(execute)', async () => {
    const { dir, service, chain } = await dChainWithTargetBranch('main');
    try {
      const w = await service.createTask(
        { chainId: chain.id, title: 'W2', assignee: 'w', mode: 'kb' }, 'v');
      const context = buildContext(configProvider(), w, await service.snapshot(), false);
      expect(context).not.toContain('## 交付字段来源');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
