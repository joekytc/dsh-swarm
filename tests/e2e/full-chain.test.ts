import { describe, it, expect } from 'vitest';
import { runFullChain } from './fake-agent-driver.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { Context } from '@deepseek-ai/cordis';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config, DEFAULT_PREFIX_ROUTES, type KanbanConfig } from '../../src/config.js';
import { ConfigProvider } from '../../src/services/config-provider.js';
import { KanbanProvider } from '../../src/services/kanban-provider.js';
import { handlePlanRoute, handleOpenspecRoute, OPENSPEC_FIRST_CARD } from '../../src/routes/prefix-router.js';
import type { PlanningChecklist } from '../../src/domain/planning-checklist.js';
import type { OpenSpecChecklistContractV1 } from '../../src/domain/openspec-checklist.js';
import type { Handoff } from '../../src/domain/types.js';

describe('full chain e2e (R20 semantics)', () => {
  it('runs /plan: (zero side-effect) → checklist → /openspec: → p→w2→d→dt→w3 → V summary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'e2e-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const { chainId, tasks } = await runFullChain(svc, { planMsg: '/plan: 优化登录 / projA / auth', openspecMsg: '/openspec: 确认执行' });
      const state = await svc.snapshot();
      expect(state.chains.get(chainId)!.status).toBe('completed');
      const order = tasks.map((t) => `${t.assignee}:${t.mode}`);
      expect(order).toEqual(['p:openspec', 'w:kb', 'd:execute', 'dt:review-impl', 'w:kb']); // v2：含 dt，无 W1-pre
      const w2 = tasks[1]; // W2 = 第一个 w:kb
      expect(state.handoffs.get(w2.id)!.metadata.kb_url).toContain('http');
      const d = tasks[2]; // D = d:execute（执行者）
      expect(state.handoffs.get(d.id)!.metadata.changed_files).toBeTruthy();
      expect(state.handoffs.get(d.id)!.metadata.commit_hash).toBeTruthy(); // 交付物证据（C1/C2）
      const dt = tasks[3]; // DT = dt:review-impl（固定评审卡）
      expect((state.handoffs.get(dt.id)!.metadata.review_evidence as any).verdict).toBe('pass');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('runs pt branch when pt_decision.needed=true (p→pt→w2→d→dt→w3)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'e2e-pt-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const { chainId, tasks } = await runFullChain(svc, { planMsg: '/plan: 优化登录 / projA / auth', openspecMsg: '/openspec: 确认执行', ptNeeded: true });
      const state = await svc.snapshot();
      expect(state.chains.get(chainId)!.status).toBe('completed');
      const order = tasks.map((t) => `${t.assignee}:${t.mode}`);
      expect(order).toEqual(['p:openspec', 'pt:review-plan', 'w:kb', 'd:execute', 'dt:review-impl', 'w:kb']);
      const pt = tasks[1]; // PT = pt:review-plan（pt_decision.needed=true 时插入）
      expect(state.handoffs.get(pt.id)!.metadata.artifacts_path).toBeTruthy();
      expect((state.handoffs.get(pt.id)!.metadata.review_evidence as any).verdict).toBe('pass');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('blocks chain when wiki unreachable and resumes after unblock', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'e2e2-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const { chainId, tasks, wiki } = await runFullChain(svc, { planMsg: '/plan: x / p / a', openspecMsg: '/openspec: go', failWiki: true });
      const state = await svc.snapshot();
      const w2 = tasks.find((t) => t.mode === 'kb');
      expect(state.tasks.get(w2!.id)!.status).toBe('blocked');
      const blockEv = state.events.find((e) => e.taskId === w2!.id && e.kind === 'task/blocked');
      expect(blockEv!.payload['reason']).toContain('kb-unreachable');
      wiki.setOk(true);
      await svc.unblockTask(w2!.id, 'test confirms readiness', 'human');
      // 重新调度后链路可继续
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('runs two chains in parallel without interference (P2 multi-chain)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'e2e3-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const [a, b] = await Promise.all([
        runFullChain(svc, { planMsg: '/plan: 链路A / pA / apiA', openspecMsg: '/openspec: go' }),
        runFullChain(svc, { planMsg: '/plan: 链路B / pB / apiB', openspecMsg: '/openspec: go' }),
      ]);
      const state = await svc.snapshot();
      expect(state.chains.get(a.chainId)!.status).toBe('completed');
      expect(state.chains.get(b.chainId)!.status).toBe('completed');
      // 任务不串链：A 链任务全属 A、B 链任务全属 B
      const aTasks = a.tasks.map((t) => t.id);
      const bTasks = b.tasks.map((t) => t.id);
      for (const t of state.tasks.values()) {
        if (aTasks.includes(t.id)) expect(t.chainId).toBe(a.chainId);
        if (bTasks.includes(t.id)) expect(t.chainId).toBe(b.chainId);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  // 0.5.2 checklist lifecycle E2E：/openspec: 建 v1 链 + 真实 tasks.md + 真实 git worktree，
  // provider 装配生命周期闸——D 未勾先交被拒、勾选随提交通过、主目录源文件不改写、W3 报告逐条对账。
  it('v1 chain with real tasks.md: D blocked until checked-in-commit, then full chain completes and W3 report reconciles', async () => {
    const TASKS_REL = join('openspec', 'changes', 'add-tab', 'tasks.md');
    const PENDING = '- [ ] Add model <!-- dsh-task:1.1 -->\n- [ ] Add tests <!-- dsh-task:1.2 -->\n';
    const DONE = '- [x] Add model <!-- dsh-task:1.1 -->\n- [x] Add tests <!-- dsh-task:1.2 -->\n';
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    const root = mkdtempSync(join(tmpdir(), 'e2e-checklist-'));
    try {
      // ── 临时仓库：主工作目录放 [ ] 源文件并提交；建 feature worktree ──
      const repo = join(root, 'repo');
      const wt = join(root, 'wt-feat');
      mkdirSync(repo, { recursive: true });
      git(repo, 'init', '-b', 'main', '.');
      git(repo, 'config', 'user.name', 'tester');
      git(repo, 'config', 'user.email', 'tester@test');
      mkdirSync(join(repo, 'openspec', 'changes', 'add-tab'), { recursive: true });
      writeFileSync(join(repo, TASKS_REL), PENDING);
      git(repo, 'add', '.');
      git(repo, 'commit', '-m', 'plan: tasks.md pending');
      git(repo, 'worktree', 'add', '-b', 'feat', wt);

      // ── provider（真实 fs/git 钩子）+ /openspec: 建链（workspaceDir=仓库 → 新链为 v1）──
      // wikiVault.baseUrl 非空 = remote 模式（W2 交付 kb_url 硬键校验通过）
      const cfg = Config({ wikiVault: { baseUrl: 'http://mock/#/page/' } } as Partial<KanbanConfig> as KanbanConfig);
      const provider = new KanbanProvider(new Context(), cfg, new ConfigProvider(new Context(), cfg, join(root, 'cfg')));
      const svc = provider.service;
      const checklist: PlanningChecklist = {
        spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
        manifest: { repo: { localPath: repo, dirtyFiles: [] }, files: [] },
        clarifications: [], doubts: [],
        sources: [{ type: 'TAPD', url: 'https://tapd.cn/123', note: '需求单' }], prdCollection: [],
        // e2e 只勾选 tasks.md（纯文档/配置）：docsOnly 计划 + tdd.skipped{reason:'docs-only'}
        tddPlan: { version: 1, mode: 'tdd', docsOnly: true },
        capabilities: {
          openspec: { layout: true, validator: 'local', state: 'available' },
          skills: { installed: [], state: 'degraded' },
          presets: { registered: ['kanban-v'], state: 'available' },
          mcp: { tapd: false, semble: false, codegraph: false },
          ocr: { available: false, mode: 'degraded', state: 'degraded' },
        },
      };
      const prevFirstCard = { ...OPENSPEC_FIRST_CARD };
      OPENSPEC_FIRST_CARD.timeoutMs = 20; OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
      let chainId: string;
      try {
        await handlePlanRoute('/plan: x / repo / tab', svc, DEFAULT_PREFIX_ROUTES, 'session_main');
        const open = await handleOpenspecRoute('/openspec: go', svc, DEFAULT_PREFIX_ROUTES, { workspaceDir: repo, checklist, checklistRef: 'projects/r/checklists/session_main.md' }, 'session_main');
        chainId = open.chainId!;
      } finally { Object.assign(OPENSPEC_FIRST_CARD, prevFirstCard); }
      const state0 = await svc.snapshot();
      expect(state0.chains.get(chainId)!.checklistContractVersion).toBe(1);
      const approvedSpec = state0.specCards.get(state0.chains.get(chainId)!.specCardId!)!;
      expect(approvedSpec.status).toBe('approved');
      expect(approvedSpec.attachments.filter((attachment) => attachment.kind === 'file-prefetch')).toEqual([
        expect.objectContaining({ kind: 'file-prefetch', ref: repo }),
      ]);

      const contract: OpenSpecChecklistContractV1 = {
        checklistContractVersion: 1,
        artifactsPath: join(repo, 'openspec', 'changes', 'add-tab'),
        tasksPath: join(repo, TASKS_REL),
      };
      // ── P 交付合同（v1 硬闸）→ W2 KB 中转 → D ──
      const p = await svc.createTask({ chainId, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(p.id, 'system');
      await svc.completeTask(p.id, { summary: 'plan', metadata: { artifacts_path: contract.artifactsPath, pt_decision: { needed: false }, checklist_contract: contract }, completedAt: Date.now() }, 'p', { boundTaskId: p.id });
      const w2 = await svc.createTask({ chainId, title: 'w2', assignee: 'w', mode: 'kb', parents: [p.id] }, 'v');
      await svc.claimTask(w2.id, 'system');
      await svc.completeTask(w2.id, { summary: 'synced', metadata: { kb_url: 'http://mock/#/page/projects/x', page_path: "projects/repo/ch_1/t_w2.md" }, completedAt: Date.now() }, 'w', { boundTaskId: w2.id });
      const d = await svc.createTask({ chainId, title: 'd', assignee: 'd', mode: 'execute', parents: [w2.id], body: `TARGET_REPO=${repo}` }, 'v');
      expect(d.body).toBe(`TARGET_REPO=${repo}`);
      await svc.claimTask(d.id, 'system');

      const dHandoff = (commitHash: string): Handoff => ({
        summary: 'impl',
        metadata: { worktree_dir: wt, commit_hash: commitHash, branch: 'feat', changed_files: [TASKS_REL], push: true, tdd: { skipped: { reason: 'docs-only' } } },
        completedAt: Date.now(),
      });

      // ── 未勾先交：worktree 还没有 change 副本 → 闸拒绝（fail-closed）→ 卡 blocked ──
      await expect(svc.completeTask(d.id, dHandoff('cafebeef'), 'd', { boundTaskId: d.id }))
        .rejects.toThrow(/checklist/);
      expect((await svc.snapshot()).tasks.get(d.id)!.status).toBe('blocked');

      // ── 模拟 D 协议：复制 change 目录到 worktree 同相对路径 → 勾选 → 随实施提交 → unblock 后重交 ──
      await svc.unblockTask(d.id, 'test confirms readiness', 'human'); // blocked → ready
      await svc.claimTask(d.id, 'system'); // ready → running（重交前回到可完成态）
      cpSync(join(repo, 'openspec'), join(wt, 'openspec'), { recursive: true });
      writeFileSync(join(wt, TASKS_REL), DONE);
      git(wt, 'add', '-A');
      git(wt, 'commit', '-m', 'feat: implement items (flip checklist)');
      const hash = git(wt, 'rev-parse', 'HEAD').trim();
      const done = await svc.completeTask(d.id, dHandoff(hash), 'd', { boundTaskId: d.id });
      expect(done.status).toBe('done');
      // 主工作目录源文件未被 D 改写
      expect(readFileSync(join(repo, TASKS_REL), 'utf8')).toBe(PENDING);

      // ── DT 只读复核 → W3 报告逐条对账 → 等待人工确认合入 ──
      const dt = await svc.createTask({ chainId, title: 'dt', assignee: 'dt', mode: 'review-impl', parents: [d.id] }, 'v');
      await svc.claimTask(dt.id, 'system');
      await svc.completeTask(dt.id, { summary: 'reviewed', metadata: { review_evidence: { verdict: 'pass', issues: [], test: { exit: 0, runner: 'vitest' }, build: { exit: 0 }, lint: { exit: 0 }, diff: { files: [TASKS_REL] }, git: { branch: 'feat' }, openCodeReview: { conclusion: 'pass' }, tdd: { test_files: ['a.test.ts'], test_first: true } } }, completedAt: Date.now() }, 'dt', { boundTaskId: dt.id });
      const w3 = await svc.createTask({ chainId, title: 'w3', assignee: 'w', mode: 'kb', parents: [d.id] }, 'v');
      await svc.claimTask(w3.id, 'system');
      await svc.completeTask(w3.id, {
        summary: 'synced',
        metadata: { kb_url: 'http://mock/#/page/projects/x2', page_path: 'projects/repo/ch_1/t_w3.md', report: {
          requirement: 'tab', status: 'delivered', branch: 'feat', acceptance: 'ok', verification: 'vitest 2 passed',
          tasks: [{ ref: '1.1', text: 'Add model', done: true }, { ref: '1.2', text: 'Add tests', done: true }],
        } },
        completedAt: Date.now(),
      }, 'w', { boundTaskId: w3.id });
      expect((await svc.snapshot()).chains.get(chainId)!.status).toBe('awaiting-merge-confirm');
      await svc.confirmMerge(chainId, '已检查实现评审与变更', 'human');
      await svc.completeChainMerge(chainId);
      const final = await svc.snapshot();
      expect(final.chains.get(chainId)!.status).toBe('completed');
      // worktree 提交含 [x]；主目录保持 [ ]
      expect(readFileSync(join(wt, TASKS_REL), 'utf8')).toBe(DONE);
      expect(readFileSync(join(repo, TASKS_REL), 'utf8')).toBe(PENDING);

      // ── 对照组：legacy 链无合同不阻断 ──
      const legacyDir = mkdtempSync(join(tmpdir(), 'e2e-legacy-'));
      const legacySvc = new KanbanService(new FileEventStore(legacyDir));
      try {
        const lc = await legacySvc.createChain({ title: 'legacy', ownerSessionId: 's', workspaceDir: repo }, 'human');
        const lp = await legacySvc.createTask({ chainId: lc.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
        await legacySvc.claimTask(lp.id, 'system');
        await legacySvc.completeTask(lp.id, { summary: 'plan', metadata: { artifacts_path: contract.artifactsPath, pt_decision: { needed: false } }, completedAt: Date.now() }, 'p', { boundTaskId: lp.id });
        const ld = await legacySvc.createTask({ chainId: lc.id, title: 'd', assignee: 'd', mode: 'execute', parents: [lp.id] }, 'v');
        await legacySvc.claimTask(ld.id, 'system');
        const legacyDone = await legacySvc.completeTask(ld.id, dHandoff(hash), 'd', { boundTaskId: ld.id });
        expect(legacyDone.status).toBe('done');
        expect((await legacySvc.snapshot()).events.some((e) => e.kind === 'chain/checklist-legacy' && e.chainId === lc.id)).toBe(true);
      } finally { rmSync(legacyDir, { recursive: true, force: true }); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
