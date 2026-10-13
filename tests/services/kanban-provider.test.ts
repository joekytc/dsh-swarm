import { describe, it, expect } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config, type KanbanConfig } from '../../src/config.js';
import { apply, name } from '../../src/index.js';
import { ConfigProvider } from '../../src/services/config-provider.js';
import { KanbanProvider } from '../../src/services/kanban-provider.js';
import type { OpenSpecChecklistContractV1 } from '../../src/domain/openspec-checklist.js';
import type { Handoff } from '../../src/domain/types.js';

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

// 实测闸 diff 基准故障分类（真实 git）：声明的基准分支不存在（bad revision）→ bounce 打回修正；
// 其他 git 故障（执行目录非仓库）→ 基准不可得 → alarm-skip 留痕放行（不再静默 run）。
describe('KanbanProvider gate hook diff 基准故障分类（真实 git）', () => {
  interface Env { root: string; wt: string; provider: KanbanProvider; chainId: string; dTaskId: string }

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  }

  /** 建仓（main + 初始提交）+ legacy 链 + P/D 卡（D 已 running）；plainDir=true 时 D 执行目录为非 git 目录。 */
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
    const provider = new KanbanProvider(ctx, cfg, configProvider);
    const svc = provider.service;
    const chain = await svc.createChain({ title: 'c', ownerSessionId: 's', workspaceDir: repo }, 'human');
    const p = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
    await svc.claimTask(p.id, 'system');
    await svc.completeTask(p.id, { summary: 'plan', metadata: { artifacts_path: repo, pt_decision: { needed: false } }, completedAt: Date.now() }, 'p', { boundTaskId: p.id });
    const d = await svc.createTask({ chainId: chain.id, title: 'd', body: dBody, assignee: 'd', mode: 'execute', parents: [p.id] }, 'v');
    await svc.claimTask(d.id, 'system');
    return { root, wt, provider, chainId: chain.id, dTaskId: d.id };
  }

  const dHandoff = (env: Env): Handoff => ({
    summary: 'impl',
    metadata: {
      worktree_dir: env.wt, commit_hash: 'beefbeef', branch: 'feat',
      changed_files: ['src/a.ts'], push: true,
      tdd: { test_files: ['tests/a.test.ts'] },
    },
    completedAt: Date.now(),
  });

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

  it('其他 git 故障（执行目录非仓库）→ alarm-skip 留痕放行（基准不可得语义）', async () => {
    const env = await setup('TARGET_BRANCH=main', true);
    try {
      const done = await env.provider.service.completeTask(env.dTaskId, dHandoff(env), 'd', { boundTaskId: env.dTaskId });
      expect(done.status).toBe('done');
      const ev = (await env.provider.service.snapshot()).events
        .find((e) => e.taskId === env.dTaskId && e.kind === 'task/gate-skipped');
      expect(ev).toBeDefined();
      expect(String(ev!.payload['reason'])).toContain('diff 基准不可得');
    } finally { rmSync(env.root, { recursive: true, force: true }); }
  });
});
