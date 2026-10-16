import { handleReviewCompletion } from '../../src/dispatcher/review-convergence.js';
import type { ChainOrchestration } from '../../src/dispatcher/phase-model.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { Config, type KanbanConfig } from '../../src/config.js';
import { apply, name } from '../../src/index.js';
import { ConfigProvider } from '../../src/services/config-provider.js';
import { KanbanProvider } from '../../src/services/kanban-provider.js';
import { sessionSlugForCwd } from '../../src/services/session-tree.js';
import type { OpenSpecChecklistContractV1 } from '../../src/domain/openspec-checklist.js';
import type { Handoff } from '../../src/domain/types.js';

// F5 零执行探针：给 `node:child_process` 装记录型包装（转发真实实现，行为不变），
// 用于断言闸核验路径**不 spawn 被声明命令**（kanban-provider 自身 git branch/diff 的 spawn 保留，
// 断言按 argv 限定范围，不把 git 调用算进去）。
const spawned = vi.hoisted(() => ({ calls: [] as Array<{ command: string; args: string[] }> }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: ((command: string, args?: readonly string[], options?: unknown) => {
      spawned.calls.push({ command: String(command), args: [...(args ?? [])] });
      return (actual.spawn as (...a: unknown[]) => unknown)(command, args, options);
    }) as typeof actual.spawn,
  };
});

const cfg = Config({} as KanbanConfig); // schema 校验 + 默认值

describe('kanban plugin', () => {
  it('has plugin name and config defaults', () => {
    expect(name).toBe('dsh-swarm');
    expect(cfg.dispatcher.maxRetries).toBe(3);
    expect(cfg.prefixRoutes.plan).toBe('/plan:');
    expect(cfg.wikiVault.baseUrl).toBe(''); // c5887a7：wikiVault.baseUrl 默认置空
  });
  it('apply mounts without throwing', async () => {
    const ctx = new Context();
    apply(ctx, cfg);
    expect(ctx.get('kanban')).toBeDefined();
  });
  it('KanbanProvider 构造 (ctx, config, configProvider)：kb_url base 经 getter 读 effective 配置', () => {
    const ctx = new Context();
    const dir = mkdtempSync(join(tmpdir(), 'kbp-'));
    try {
      const configProvider = new ConfigProvider(ctx, cfg, dir);
      const provider = new KanbanProvider(ctx, cfg, configProvider);
      expect(provider.service).toBeDefined();
      // 改 override 后 getter 读到新 effective 配置（热生效语义：值在调用时才取）
      const applyRes = configProvider.applyOverride({ wikiVault: { baseUrl: 'http://hot', pagePrefix: 'projects/' }, roles: { models: {} }, chainFallback: { provider: '', model: '', reasoningEffort: 'high' }, reviewEngine: { mode: 'delegate', managed: { provider: '', model: '' } }, imDelivery: { fallbackBotId: '' } });
      expect(applyRes.ok).toBe(true);
      expect(configProvider.getEffective().wikiVault?.baseUrl).toBe('http://hot');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

// OpenSpec checklist 生命周期闸集成（真实 fs + 真实 git）：临时仓库主工作目录放 [ ] 源文件，
// feature worktree 放执行副本；D 交绑定提交，闸逐 ref 验证 [ ]→[x] 发生在该提交。
describe('KanbanProvider checklist lifecycle hook（真实文件/git）', () => {
  const TASKS_REL = join('openspec', 'changes', 'add-tab', 'tasks.md');
  const TASKS_PENDING = '- [ ] Add model <!-- dsh-task:1.1 -->\n- [ ] Add tests <!-- dsh-task:1.2 -->\n';
  const TASKS_DONE = '- [x] Add model <!-- dsh-task:1.1 -->\n- [x] Add tests <!-- dsh-task:1.2 -->\n';

  interface Env { root: string; repo: string; wt: string; provider: KanbanProvider; chainId: string; pTaskId: string; dTaskId: string; contract: OpenSpecChecklistContractV1 }

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  }

  function writeTasks(dir: string, content: string): void {
    mkdirSync(join(dir, 'openspec', 'changes', 'add-tab'), { recursive: true });
    writeFileSync(join(dir, TASKS_REL), content);
  }

  /** 建仓 + 提交 [ ] 源文件 + 建 feature worktree + 建 v1 链与 P/D 卡（P 已交付合同）。 */
  function setup(): Env {
    const root = mkdtempSync(join(tmpdir(), 'kbp-checklist-'));
    const repo = join(root, 'repo');
    const wt = join(root, 'wt-feat');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-b', 'main', '.');
    git(repo, 'config', 'user.name', 'tester');
    git(repo, 'config', 'user.email', 'tester@test');
    writeTasks(repo, TASKS_PENDING);
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'plan tasks');
    git(repo, 'worktree', 'add', '-b', 'feat', wt);

    const ctx = new Context();
    const configProvider = new ConfigProvider(ctx, cfg, join(root, 'cfg'));
    const provider = new KanbanProvider(ctx, cfg, configProvider);
    const contract: OpenSpecChecklistContractV1 = {
      checklistContractVersion: 1,
      artifactsPath: join(repo, 'openspec', 'changes', 'add-tab'),
      tasksPath: join(repo, TASKS_REL),
      taskRefs: ['1.1', '1.2'],
    };
    return { root, repo, wt, provider, chainId: '', pTaskId: '', dTaskId: '', contract };
  }

  /** 在 provider 上建 v1 链 + P 卡（complete 带合同）+ D 卡（running）。 */
  async function buildCards(env: Env): Promise<void> {
    const svc = env.provider.service;
    const chain = await svc.createChain({ title: 'c', ownerSessionId: 's', workspaceDir: env.repo, checklistContractVersion: 1 }, 'human');
    env.chainId = chain.id;
    const p = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
    await svc.claimTask(p.id, 'system');
    await svc.completeTask(p.id, {
      summary: 'plan',
      metadata: { artifacts_path: env.contract.artifactsPath, pt_decision: { needed: false }, checklist_contract: env.contract },
      completedAt: Date.now(),
    }, 'p', { boundTaskId: p.id });
    env.pTaskId = p.id;
    const d = await svc.createTask({ chainId: chain.id, title: 'd', assignee: 'd', mode: 'execute', parents: [p.id] }, 'v');
    await svc.claimTask(d.id, 'system');
    env.dTaskId = d.id;
  }

  const dHandoff = (env: Env, commitHash: string): Handoff => ({
    summary: 'impl',
    metadata: {
      worktree_dir: env.wt, commit_hash: commitHash, branch: 'feat',
      changed_files: [TASKS_REL], push: true,
      tdd: { skipped: { reason: 'pure docs/config change' } },
    },
    completedAt: Date.now(),
  });

  it('worktree 未勾 → 拒绝 checklist-incomplete；勾选并随实施提交 → 通过且主工作目录源文件未被 D 改写', async () => {
    const env = setup();
    try {
      await buildCards(env);
      // 未勾选先交：闸拒绝（fail-closed）
      await expect(env.provider.service.completeTask(env.dTaskId, dHandoff(env, 'beefbeef'), 'd', { boundTaskId: env.dTaskId }))
        .rejects.toThrow(/checklist-incomplete: 1\.1, 1\.2/);
      expect((await env.provider.service.snapshot()).tasks.get(env.dTaskId)!.status).toBe('blocked');
      // blocked 卡不能直接复用 complete（状态机拦），换新链重跑完整正向流
      const env2 = setup();
      try {
        await buildCards(env2);
        writeTasks(env2.wt, TASKS_DONE);
        git(env2.wt, 'add', '-A');
        git(env2.wt, 'commit', '-m', 'impl: flip checklist');
        const hash2 = git(env2.wt, 'rev-parse', 'HEAD').trim();
        const done = await env2.provider.service.completeTask(env2.dTaskId, dHandoff(env2, hash2), 'd', { boundTaskId: env2.dTaskId });
        expect(done.status).toBe('done');
        // D 只改 worktree 副本：主工作目录源文件保持 [ ] 未被改写
        expect(readFileSync(join(env2.repo, TASKS_REL), 'utf8')).toBe(TASKS_PENDING);
      } finally { rmSync(env2.root, { recursive: true, force: true }); }
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  });

  it('文件已勾但绑定提交未含转移 diff → checklist-commit-mismatch', async () => {
    const env = setup();
    try {
      await buildCards(env);
      // worktree 副本原地翻成全勾（不提交）；绑定提交=主仓 plan 提交（只新增 [ ] 源文件，无转移 diff）
      writeTasks(env.wt, TASKS_DONE);
      // 绑定提交=主仓 plan 提交（只新增 [ ] 源文件）；worktree 副本虽已全勾，但绑定提交无 [ ]→[x] 转移
      await expect(env.provider.service.completeTask(env.dTaskId, dHandoff(env, git(env.repo, 'rev-parse', 'HEAD').trim()), 'd', { boundTaskId: env.dTaskId }))
        .rejects.toThrow(/checklist-commit-mismatch: 1\.1, 1\.2/);
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  });

  it('legacy 链不阻断；worktree 缺执行副本 → fail-closed unreadable', async () => {
    const env = setup();
    try {
      const svc = env.provider.service;
      // legacy 链：无 checklist_contract 的 P 也能交付，D 无合同放行
      const legacyChain = await svc.createChain({ title: 'legacy', ownerSessionId: 's', workspaceDir: env.repo }, 'human');
      const lp = await svc.createTask({ chainId: legacyChain.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(lp.id, 'system');
      await svc.completeTask(lp.id, { summary: 'plan', metadata: { artifacts_path: env.contract.artifactsPath, pt_decision: { needed: false } }, completedAt: Date.now() }, 'p', { boundTaskId: lp.id });
      const ld = await svc.createTask({ chainId: legacyChain.id, title: 'd', assignee: 'd', mode: 'execute', parents: [lp.id] }, 'v');
      await svc.claimTask(ld.id, 'system');
      const legacyDone = await svc.completeTask(ld.id, dHandoff(env, 'beefbeef'), 'd', { boundTaskId: ld.id });
      expect(legacyDone.status).toBe('done');
      // v1 链但 worktree 未复制 change 目录 → 文件不可读 fail-closed
      const missing = setup();
      try {
        await buildCards(missing);
        git(missing.wt, 'rm', '-f', TASKS_REL);
        git(missing.wt, 'commit', '-m', 'remove checklist copy');
        const hash = git(missing.wt, 'rev-parse', 'HEAD').trim();
        await expect(missing.provider.service.completeTask(missing.dTaskId, dHandoff(missing, hash), 'd', { boundTaskId: missing.dTaskId }))
          .rejects.toThrow(/checklist tasks file unreadable/);
      } finally { rmSync(missing.root, { recursive: true, force: true }); }
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  });

  it('links a code-only rework commit to failed issue refs and the resolved DT follow-up without flipping checked tasks', async () => {
    const env = setup();
    try {
      await buildCards(env);
      const svc = env.provider.service;
      writeTasks(env.wt, TASKS_DONE);
      writeFileSync(join(env.wt, 'model.ts'), 'export const value = 1;\n');
      git(env.wt, 'add', '-A');
      git(env.wt, 'commit', '-m', 'implement and complete original checklist');
      const originalHash = git(env.wt, 'rev-parse', 'HEAD').trim();
      const original = dHandoff(env, originalHash);
      original.metadata.changed_files = [TASKS_REL, 'model.ts'];
      original.metadata.tdd = { test_files: ['model.test.ts'], test_first: true };
      await svc.completeTask(env.dTaskId, original, 'd', { boundTaskId: env.dTaskId });
      const dt = await svc.createTask({ chainId: env.chainId, title: 'DT', assignee: 'dt', mode: 'review-impl', parents: [env.dTaskId] }, 'v');
      const issue = { severity: 'high' as const, title: 'Wrong value', detail: 'Expected 2', refs: ['1.1'], resolved: false };
      const reviewEvidence = (resolved: boolean) => ({
        verdict: resolved ? 'pass' : 'fail', issues: [{ ...issue, resolved }],
        test: { exit: 0, runner: 'vitest' }, build: { exit: 0 }, lint: { exit: 0 }, diff: { files: ['model.ts'] },
        git: { branch: 'feat' }, openCodeReview: { conclusion: resolved ? 'pass' : 'fail' },
        tdd: { test_files: ['model.test.ts'], test_first: true },
      });
      await svc.claimTask(dt.id, 'system');
      await svc.completeTask(dt.id, { summary: 'needs fix', metadata: { review_evidence: reviewEvidence(false) }, completedAt: Date.now() }, 'dt', { boundTaskId: dt.id });
      const deps = { kanban: svc, configProvider: { getEffective: () => ({}) } as never };
      const orch = { phase: 'dt' } as ChainOrchestration;
      expect(await handleReviewCompletion(deps, env.chainId, orch, dt, await svc.snapshot())).toBe('rework');
      const cycleState = await svc.snapshot();
      const rework = [...cycleState.tasks.values()].find(t => t.reworkReviewTaskId === dt.id)!;
      const followup = [...cycleState.tasks.values()].find(t => t.parents.includes(rework.id) && t.assignee === 'dt')!;
      expect(cycleState.events.find(e => e.kind === 'review/failed' && e.taskId === dt.id)?.payload.evidence).toMatchObject({ issues: [{ refs: ['1.1'], resolved: false }] });
      await svc.claimTask(rework.id, 'system');
      writeFileSync(join(env.wt, 'model.ts'), 'export const value = 2;\n');
      git(env.wt, 'add', 'model.ts');
      git(env.wt, 'commit', '-m', 'fix reviewed value without checklist reset');
      const fixHash = git(env.wt, 'rev-parse', 'HEAD').trim();
      expect(git(env.wt, 'show', '--format=', '--name-only', fixHash).trim()).toBe('model.ts');
      expect(git(env.wt, 'show', '--format=', fixHash, '--', TASKS_REL)).toBe('');
      const fix = dHandoff(env, fixHash);
      fix.metadata.changed_files = ['model.ts'];
      fix.metadata.tdd = { test_files: ['model.test.ts'], test_first: true };
      expect((await svc.completeTask(rework.id, fix, 'd', { boundTaskId: rework.id })).status).toBe('done');
      await svc.claimTask(followup.id, 'system');
      await svc.completeTask(followup.id, { summary: 'fixed', metadata: { review_evidence: reviewEvidence(true) }, completedAt: Date.now() }, 'dt', { boundTaskId: followup.id });
      expect(await handleReviewCompletion(deps, env.chainId, orch, followup, await svc.snapshot())).toBe('advanced');
      const final = await svc.snapshot();
      expect(final.tasks.get(env.dTaskId)?.reviewStatus).toBe('passed');
      expect(final.handoffs.get(rework.id)?.metadata.commit_hash).toBe(fixHash);
      expect(final.events.find(e => e.kind === 'review/passed' && e.taskId === followup.id)?.payload).toMatchObject({ targetTaskId: env.dTaskId, evidence: { issues: [{ refs: ['1.1'], resolved: true }] } });
      expect(readFileSync(join(env.wt, TASKS_REL), 'utf8')).toBe(TASKS_DONE);
      expect(readFileSync(join(env.repo, TASKS_REL), 'utf8')).toBe(TASKS_PENDING);
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  });

  it('DT 只读复核 worktree 副本（不要求提交 diff）', async () => {
    const env = setup();
    try {
      await buildCards(env);
      writeTasks(env.wt, TASKS_DONE);
      git(env.wt, 'add', '-A');
      git(env.wt, 'commit', '-m', 'impl: flip checklist');
      const hash = git(env.wt, 'rev-parse', 'HEAD').trim();
      await env.provider.service.completeTask(env.dTaskId, dHandoff(env, hash), 'd', { boundTaskId: env.dTaskId });
      const dt = await env.provider.service.createTask({ chainId: env.chainId, title: 'dt', assignee: 'dt', mode: 'review-impl', parents: [env.dTaskId] }, 'v');
      await env.provider.service.claimTask(dt.id, 'system');
      const done = await env.provider.service.completeTask(dt.id, {
        summary: 'review',
        metadata: { review_evidence: { verdict: 'pass', issues: [], test: { exit: 0, runner: 'vitest' }, build: { exit: 0 }, lint: { exit: 0 }, diff: { files: [] }, git: { branch: 'feat' }, openCodeReview: { conclusion: 'pass' }, tdd: { test_files: ['a.test.ts'], test_first: true } } },
        completedAt: Date.now(),
      }, 'dt', { boundTaskId: dt.id });
      expect(done.status).toBe('done');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  });
});

// 实测闸（核验语义、**零执行**，真实 git）：diff 基准故障分类 + 「命令可核验 + source 锚 + 会话日志实跑」三重核验。
// 闸不再 spawn 任何命令：T4 用例故意用不存在的 bin（若被真执行必失败）。
describe('KanbanProvider gate hook（核验语义 / 零执行）', () => {
  interface LiveAgent { id: string; session: { snapshotEvents: () => unknown[]; header?: { id?: string; parentSession?: string; cwd?: string } } }
  interface Env { root: string; wt: string; provider: KanbanProvider; chainId: string; dTaskId: string; live: LiveAgent[] }

  // 每个用例独立 $DSH_HOME：事件存储与会话落盘都落在临时目录（不触碰真实 home）
  let dshHome = '';
  let prevHome: string | undefined;
  beforeEach(() => {
    prevHome = process.env.DSH_HOME;
    dshHome = mkdtempSync(join(tmpdir(), 'kbp-dsh-home-'));
    process.env.DSH_HOME = dshHome;
    mkdirSync(join(dshHome, 'sessions'), { recursive: true }); // 宿主必有会话落盘根；空根 ≠ 不可读
  });
  afterEach(() => {
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
    rmSync(dshHome, { recursive: true, force: true });
  });

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  }

  /** 建仓（main + 初始提交）+ legacy 链 + P/D 卡（D 已 running）；plainDir=true 时 D 执行目录为非 git 目录。
   *  活会话注册表以空数组注入（测试按键入内容断言 gate hook 的会话核验）。 */
  async function setup(dBody: string, plainDir: boolean): Promise<Env> {
    const root = mkdtempSync(join(tmpdir(), 'kbp-gate-'));
    const repo = join(root, 'repo');
    const wt = join(root, 'wt-feat');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-b', 'main', '.');
    git(repo, 'config', 'user.name', 'tester');
    git(repo, 'config', 'user.email', 'tester@test');
    writeFileSync(join(repo, 'README.md'), '# t\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'init');
    if (plainDir) mkdirSync(wt, { recursive: true });
    else git(repo, 'worktree', 'add', '-b', 'feat', wt);

    const ctx = new Context();
    const configProvider = new ConfigProvider(ctx, cfg, join(root, 'cfg'));
    const live: LiveAgent[] = [];
    ctx.provide('agents' as never, { list: () => live } as never);
    const provider = new KanbanProvider(ctx, cfg, configProvider);
    const svc = provider.service;
    const chain = await svc.createChain({ title: 'c', ownerSessionId: 's', workspaceDir: repo }, 'human');
    const p = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
    await svc.claimTask(p.id, 'system');
    await svc.completeTask(p.id, { summary: 'plan', metadata: { artifacts_path: repo, pt_decision: { needed: false } }, completedAt: Date.now() }, 'p', { boundTaskId: p.id });
    const d = await svc.createTask({ chainId: chain.id, title: 'd', body: dBody, assignee: 'd', mode: 'execute', parents: [p.id] }, 'v');
    await svc.claimTask(d.id, 'system');
    return { root, wt, provider, chainId: chain.id, dTaskId: d.id, live };
  }

  /** 会话事件（落盘/live 同形态）：该命令的 bash 调用 + 结果（H2：退出码只以文本标记出现）。 */
  const sessionEvents = (command: string, result?: { text: string; isError?: boolean }) => {
    const events: unknown[] = [
      { type: 'tool/call', seq: 7, data: { name: 'bash', callId: 'c7', arguments: JSON.stringify({ command }) } },
    ];
    if (result)
      events.push({ type: 'tool/result', seq: 8, data: { message: { toolCallId: 'c7', isError: result.isError ?? false, content: [{ type: 'text', text: result.text }] } } });
    return events;
  };
  const liveFor = (env: Env, events: unknown[]) => {
    env.live.push({ id: `kbn-${env.dTaskId}`, session: { snapshotEvents: () => events } });
  };
  const kinds = async (env: Env) =>
    (await env.provider.service.snapshot()).events.filter((e) => e.taskId === env.dTaskId).map((e) => e.kind);

  const dHandoff = (env: Env): Handoff => ({
    summary: 'impl',
    metadata: {
      worktree_dir: env.wt, commit_hash: 'beefbeef', branch: 'feat',
      changed_files: ['src/a.ts'], push: true,
      tdd: { test_files: ['tests/a.test.ts'] },
    },
    completedAt: Date.now(),
  });

  /** 写入 worktree 内的 source 文件（Makefile 目标）+ 提交；返回提交 hash。 */
  function commitMakefile(env: Env, command: string, anchor = 'test'): string {
    writeFileSync(join(env.wt, 'Makefile'), `build:\n\tgo build ./...\n${anchor}:\n\t${command}\n`);
    git(env.wt, 'add', 'Makefile');
    git(env.wt, 'commit', '-m', 'add makefile target');
    return git(env.wt, 'rev-parse', 'HEAD').trim();
  }

  const tddHandoff = (env: Env, command: string, commitHash: string): Handoff => ({
    summary: 'impl',
    metadata: {
      worktree_dir: env.wt, commit_hash: commitHash, branch: 'feat',
      changed_files: ['Makefile'], push: 'origin/feat',
      tdd: { runner: 'unit', command, source: 'Makefile#test', test_files: ['tests/a.test.js'], test_first: true },
    },
    completedAt: Date.now(),
  });

  it('T4/T10 命中会话日志（成功）→ gate-passed；命令用不存在的 bin（若被真执行必失败）→ 证明闸零执行', async () => {
    const env = await setup('', false);
    try {
      const command = 'dsh-swarm-nonexistent-bin-xyz --run';
      const hash = commitMakefile(env, command);
      liveFor(env, sessionEvents(command, { text: 'ok  \tproject\t0.31s' }));
      spawned.calls.length = 0; // F5 探针：只统计本次 completeTask（闸核验路径）内的 spawn
      const done = await env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done');
      const events = (await env.provider.service.snapshot()).events.filter((e) => e.taskId === env.dTaskId);
      const passed = events.find((e) => e.kind === 'task/gate-passed');
      expect(passed).toBeDefined();
      expect(String(passed!.payload['detail'])).toContain('核验通过（零执行）');
      expect(String(passed!.payload['detail'])).toContain(command);
      expect(String(passed!.payload['detail'])).toContain(`kbn-${env.dTaskId}`);
      expect(events.map((e) => e.kind)).not.toContain('task/gate-skipped');
      expect(events.map((e) => e.kind)).not.toContain('task/gate-failed');
      // F5 探针：闸确实被调用（gate-passed 已落），且期间**零命令执行**——
      // 只允许 kanban-provider 自身的 git 调用（branch/diff），不得出现声明命令/shell 包装。
      expect(spawned.calls.length).toBeGreaterThan(0);
      expect(spawned.calls.every((c) => c.command === 'git')).toBe(true);
      const shellish = spawned.calls.filter((c) => ['bash', 'sh', 'zsh', 'cmd'].includes(c.command)
        || c.args.some((a) => a.includes(command) || a === '-c'));
      expect(shellish).toEqual([]);
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('T1/T2 命令含 shell 构造 / source 锚不成立 → gate-failed 打回（不同会话 throw）', async () => {
    const env = await setup('', false);
    try {
      const command = 'go test ./... && echo ok';
      const hash = commitMakefile(env, 'go test ./...');
      await expect(env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId }))
        .rejects.toThrow(/命令不可核验/);
      expect(await kinds(env)).toContain('task/gate-failed');
      // source 指向 worktree 内不存在的文件 → 出处不可证实
      const env2 = await setup('', false);
      try {
        const h2 = commitMakefile(env2, 'go test ./...');
        const bad = tddHandoff(env2, 'go test ./...', h2);
        bad.metadata.tdd = { runner: 'unit', command: 'go test ./...', source: 'missing.mk#test', test_files: ['tests/a.test.js'] };
        await expect(env2.provider.service.completeTask(env2.dTaskId, bad, 'd', { boundTaskId: env2.dTaskId }))
          .rejects.toThrow(/命令出处不可证实/);
      } finally { rmSync(env2.root, { recursive: true, force: true }); }
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('T5b 命中但结果带失败标记（H2）→ gate-failed（不得把失败执行当通过）', async () => {
    const env = await setup('', false);
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      liveFor(env, sessionEvents(command, { text: 'FAIL\n[exit code: 1]' }));
      await expect(env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId }))
        .rejects.toThrow(/执行未通过/);
      expect(await kinds(env)).toContain('task/gate-failed');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('T5 会话树全树可读但确无该命令 → gate-failed（附会话 id）', async () => {
    const env = await setup('', false);
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      liveFor(env, sessionEvents('go build ./...', { text: 'ok' }));
      await expect(env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId }))
        .rejects.toThrow(/声明与实际执行不符/);
      const failed = (await env.provider.service.snapshot()).events.find((e) => e.taskId === env.dTaskId && e.kind === 'task/gate-failed');
      expect(String(failed!.payload['detail'])).toContain(`kbn-${env.dTaskId}`);
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('T6/T13 会话日志不可得（无活会话、落盘目录空）→ gate-skipped 留痕放行、链继续', async () => {
    const env = await setup('', false);
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      const done = await env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done');
      const skipped = (await env.provider.service.snapshot()).events.find((e) => e.taskId === env.dTaskId && e.kind === 'task/gate-skipped');
      expect(skipped).toBeDefined();
      expect(String(skipped!.payload['reason'])).toContain('会话日志不可得');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  /** 写落盘会话 fixture（子代理会话可能与父会话不同 cwd → 落在别的 slug 目录下，考验跨 slug 收集）。 */
  function writeDiskSession(slug: string, id: string, eventList: unknown[], parentSession?: string): void {
    const dir = join(dshHome, 'sessions', slug, id);
    mkdirSync(dir, { recursive: true });
    const header = {
      type: 'session', version: 4, id, cwd: `/${slug}`, isSeeded: false, delegationDepth: parentSession ? 1 : 0,
      ...(parentSession ? { parentSession, origin: 'subagent' } : {}),
    };
    const frames = [
      zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n')),
      zstdCompressSync(Buffer.from(eventList.map((e) => JSON.stringify(e)).join('\n') + '\n')),
    ];
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), Buffer.concat(frames));
  }

  it('T12 命令只在子代理会话（parentSession=kbn-<taskId>）里 → 递归收集后命中通过，不误 bounce', async () => {
    const env = await setup('', false);
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      liveFor(env, sessionEvents('go build ./...', { text: 'ok' })); // D 会话里只有别的命令
      writeDiskSession('--elsewhere-child--', 'session-child-1', sessionEvents(command, { text: 'ok' }), `kbn-${env.dTaskId}`);
      const done = await env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done');
      expect(await kinds(env)).toContain('task/gate-passed');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('F2 命令只在**未落盘**的活子会话（header.parentSession=kbn-<taskId>）里 → 并入会话树后命中，不误 bounce', async () => {
    const env = await setup('', false);
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      const rootId = `kbn-${env.dTaskId}`;
      env.live.push({
        id: rootId,
        session: { header: { id: rootId }, snapshotEvents: () => sessionEvents('go build ./...', { text: 'ok' }) },
      });
      // 子代理会话仅活在内存（落盘延迟/未落盘）：只能靠活会话 header.parentSession 发现
      env.live.push({
        id: 'session-live-child',
        session: { header: { id: 'session-live-child', parentSession: rootId }, snapshotEvents: () => sessionEvents(command, { text: 'ok' }) },
      });
      const done = await env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done');
      expect(await kinds(env)).toContain('task/gate-passed');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('F6 cwd 提示取自活 D 会话 header.cwd（非事件存储目录）：根桶不可列举 → 取数不全 → 降级 alarm-skip 不误 bounce', async () => {
    const env = await setup('', false);
    const bucket = join(dshHome, 'sessions', sessionSlugForCwd('/tmp/f6-live-cwd'));
    mkdirSync(bucket, { recursive: true });
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      const rootId = `kbn-${env.dTaskId}`;
      // 活 D 会话 header.cwd = 该桶；只有 hint 取真实 cwd 时才会命中此桶并因「根桶不可列举」降级
      env.live.push({ id: rootId, session: { header: { id: rootId, cwd: '/tmp/f6-live-cwd' }, snapshotEvents: () => sessionEvents('go build ./...', { text: 'ok' }) } });
      chmodSync(bucket, 0o000);
      const done = await env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done'); // 取数不全 → 留痕放行，绝不 bounce
      expect(await kinds(env)).toContain('task/gate-skipped');
      expect(await kinds(env)).not.toContain('task/gate-failed');
    } finally {
      chmodSync(bucket, 0o755);
      rmSync(env.root, { recursive: true, force: true });
    }
  }, 30000);

  it('T13 落盘兜底命中（无活会话，D 会话 + 事件都在落盘 zstd 里）→ gate-passed', async () => {
    const env = await setup('', false);
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      writeDiskSession('--dsh-storages-kanban--', `kbn-${env.dTaskId}`, sessionEvents(command, { text: 'ok' }));
      const done = await env.provider.service.completeTask(env.dTaskId, tddHandoff(env, command, hash), 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done');
      expect(await kinds(env)).toContain('task/gate-passed');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('T7 legacy 卡（仅 test_files、无 command/source）→ gate-skipped 留痕放行（老链不断流）', async () => {
    const env = await setup('', false);
    try {
      const done = await env.provider.service.completeTask(env.dTaskId, dHandoff(env), 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done');
      const skipped = (await env.provider.service.snapshot()).events.find((e) => e.taskId === env.dTaskId && e.kind === 'task/gate-skipped');
      expect(String(skipped!.payload['reason'])).toContain('legacy 声明缺 tdd.command/source');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('TARGET_BRANCH 等于当前 feature branch 时，按 origin/HEAD 取 diff 基准（tdd.skipped 判定用）', async () => {
    const env = await setup('TARGET_BRANCH=feat', false);
    try {
      const mainCommit = git(env.wt, 'rev-parse', 'main').trim();
      git(env.wt, 'update-ref', 'refs/remotes/origin/main', mainCommit);
      git(env.wt, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');

      mkdirSync(join(env.wt, 'src'), { recursive: true });
      writeFileSync(join(env.wt, 'src', 'a.js'), 'export const value = 1;\n');
      mkdirSync(join(env.wt, 'tests'), { recursive: true });
      writeFileSync(join(env.wt, 'tests', 'a.test.js'), "import { it } from 'vitest';\nit('runs', () => {});\n");
      git(env.wt, 'add', 'src/a.js', 'tests/a.test.js');
      git(env.wt, 'commit', '-m', 'add implementation and test');
      const commitHash = git(env.wt, 'rev-parse', 'HEAD').trim();

      // diff 基准取 origin/HEAD → 变更含测试文件 → skipped 声明被拒（bounce），证明基准解析生效
      await expect(env.provider.service.completeTask(env.dTaskId, {
        summary: 'impl',
        metadata: {
          worktree_dir: env.wt, commit_hash: commitHash, branch: 'feat',
          changed_files: ['src/a.js', 'tests/a.test.js'], push: 'origin/feat',
          tdd: { skipped: { reason: 'looks like docs only' } },
        },
        completedAt: Date.now(),
      }, 'd', { boundTaskId: env.dTaskId })).rejects.toThrow(/改声明 tdd.test_files/);
      expect(await kinds(env)).toContain('task/gate-failed');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('声明的基准分支不存在（bad revision）→ gate bounce 打回，不再静默/误警放行', async () => {
    const env = await setup('TARGET_BRANCH=no-such-base', false);
    try {
      await expect(env.provider.service.completeTask(env.dTaskId, dHandoff(env), 'd', { boundTaskId: env.dTaskId }))
        .rejects.toThrow(/在仓库中不存在/);
      const kinds = (await env.provider.service.snapshot()).events
        .filter((e) => e.taskId === env.dTaskId).map((e) => e.kind);
      expect(kinds).toContain('task/gate-failed');
      expect(kinds).not.toContain('task/completed');
      expect(kinds).not.toContain('task/gate-skipped');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  });

  it('其他 git 故障（执行目录非仓库）→ 基准不可得 → tdd.skipped 走 alarm-skip 留痕放行', async () => {
    const env = await setup('TARGET_BRANCH=main', true);
    try {
      const handoff = dHandoff(env);
      handoff.metadata.tdd = { skipped: { reason: 'pure docs/config change' } };
      const done = await env.provider.service.completeTask(env.dTaskId, handoff, 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done');
      const ev = (await env.provider.service.snapshot()).events
        .find((e) => e.taskId === env.dTaskId && e.kind === 'task/gate-skipped');
      expect(ev).toBeDefined();
      expect(String(ev!.payload['reason'])).toContain('diff unavailable');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);

  it('分支不一致（声明 branch 与 worktree 实际分支不符）→ gate-failed 打回', async () => {
    const env = await setup('', false);
    try {
      const command = 'go test ./...';
      const hash = commitMakefile(env, command);
      liveFor(env, sessionEvents(command, { text: 'ok' }));
      const handoff = tddHandoff(env, command, hash);
      handoff.metadata.branch = 'main';
      await expect(env.provider.service.completeTask(env.dTaskId, handoff, 'd', { boundTaskId: env.dTaskId }))
        .rejects.toThrow(/分支不一致/);
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  }, 30000);
});
