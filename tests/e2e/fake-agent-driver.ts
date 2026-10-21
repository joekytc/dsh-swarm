import { KanbanService } from '../../src/domain/kanban-service.js';
import { WikiVaultClient } from '../../src/wiki/wiki-vault-client.js';
import { handlePlanRoute, handleOpenspecRoute, OPENSPEC_FIRST_CARD } from '../../src/routes/prefix-router.js';
import { validatePlanningChecklist, type PlanningChecklist } from '../../src/domain/planning-checklist.js';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import type { Task } from '../../src/domain/types.js';
import type { CapabilitySnapshot } from '../../src/domain/capability.js';

// v2 阶段序：p → (pt, 按需) → w2 → d → dt → w3（旧 W1 预取/补充阶段已断代）。
const STEPS: Array<{ assignee: Task['assignee']; mode: Task['mode'] }> = [
  { assignee: 'p', mode: 'openspec' },
  { assignee: 'w', mode: 'kb' }, { assignee: 'd', mode: 'execute' },
  { assignee: 'dt', mode: 'review-impl' }, { assignee: 'w', mode: 'kb' },
];

const CAPABILITIES: CapabilitySnapshot = {
  openspec: { layout: true, validator: 'local', state: 'available' },
  skills: { installed: [], state: 'degraded' },
  presets: { registered: ['kanban-v'], state: 'available' },
  mcp: { tapd: false, semble: false, codegraph: false },
  ocr: { available: false, mode: 'degraded', state: 'degraded' },
};

const CHECKLIST: PlanningChecklist = {
  spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
  manifest: { repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] },
  clarifications: [{ q: '目的?', a: 'A' }], doubts: [],
  sources: [{ type: 'TAPD', url: 'https://tapd.cn/123', note: '需求单' }], prdCollection: [],
  tddPlan: { version: 1, mode: 'tdd', docsOnly: true },
  capabilities: CAPABILITIES,
};

/** 0.5.2：/openspec: 新链一律 checklist contract v1（handleOpenspecRoute 硬编码）——
 *  驱动的 P 交付必须携带合同（P 闸硬校验），W3 报告 tasks 条目带 ref（渲染层分版校验）。
 *  本驱动用合成合同（无真实文件：裸 svc 无生命周期钩子，机械核对由 provider 级 E2E 覆盖）。 */
const E2E_CONTRACT = {
  checklistContractVersion: 1 as const,
  artifactsPath: '/ws/openspec/changes/e2e-change',
  tasksPath: '/ws/openspec/changes/e2e-change/tasks.md',
};

/** 模拟：主会话触发规划/批准 + 领域层按 v2 逐阶段创建与执行。
 *  V 编排逻辑（phase 序列/建卡校验/事件唤醒）由 VOrchestrator 专项测试覆盖；
 *  本驱动聚焦领域服务全链路集成（v2 串行顺序、交付契约、KB 中转、链完成规则）。 */
export async function runFullChain(
  svc: KanbanService,
  opts: { planMsg: string; openspecMsg: string; failWiki?: boolean; ptNeeded?: boolean },
): Promise<{ chainId: string; tasks: Task[]; wiki: { setOk(v: boolean): void } }> {
  const cfg = DEFAULT_PREFIX_ROUTES;
  const wiki = { ok: !opts.failWiki, setOk(v: boolean) { this.ok = v; } };
  const wc = { write: async () => { if (!wiki.ok) throw Object.assign(new Error('unreachable'), { code: 'kb-unreachable' }); return { path: 'projects/x' }; }, baseUrl: 'http://mock' } as unknown as WikiVaultClient;

  // 阶段 0：/plan: 零副作用（v2）——不建链/规格卡/任务卡，仅返回路由结果
  const plan = await handlePlanRoute(opts.planMsg, svc, cfg, 'session_main');
  expectPlan(plan.kind === 'plan');
  // 清单保存（schema 硬校验通过）+ /openspec: 建链（挂 file-prefetch + kb 附件）→ 批准 → executing
  const checklistErrors = validatePlanningChecklist(CHECKLIST);
  if (checklistErrors.length > 0) throw new Error('checklist invalid: ' + checklistErrors.join(', '));
  // 防线D：建链成功后 handleOpenspecRoute 同步等首卡，而本驱动在建卡之前先 await 建链返回——
  // 注入短超时走 fail-open（{pending:true}），否则与 waitFirstCard 轮询互等挂死 120s。
  const prevFirstCard = { ...OPENSPEC_FIRST_CARD };
  OPENSPEC_FIRST_CARD.timeoutMs = 20; OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
  let open: Awaited<ReturnType<typeof handleOpenspecRoute>>;
  try {
    open = await handleOpenspecRoute(opts.openspecMsg, svc, cfg, { workspaceDir: '/ws', checklist: CHECKLIST, checklistRef: 'projects/ws/checklists/session_main.md' }, 'session_main');
  } finally { Object.assign(OPENSPEC_FIRST_CARD, prevFirstCard); }
  const chainId = open.chainId!;

  // pt 按需分流：P 交付 pt_decision.needed=true 时在 p 之后插入 pt:review-plan 卡
  const steps = [...STEPS];
  if (opts.ptNeeded) steps.splice(1, 0, { assignee: 'pt', mode: 'review-plan' });

  // 阶段 1：串行执行（v2：p→(pt)→w2→d→dt→w3）
  const tasks: Task[] = [];
  for (const step of steps) {
    const t = await svc.createTask({ chainId, title: step.mode, assignee: step.assignee, mode: step.mode, parents: tasks.map((x) => x.id) }, 'v');
    await svc.claimTask(t.id, 'system');
    if (step.assignee === 'w' && step.mode === 'kb') {
      const res = await wc.write('projects/x', 'content').catch((e) => e);
      if (res && res.code === 'kb-unreachable') {
        await svc.blockTask(t.id, 'kb-unreachable', 'w', { boundTaskId: t.id });
        tasks.push(t);
        return { chainId, tasks, wiki };
      }
      // 首个 w:kb = W2（KB 中转）；第二个 = W3（收尾，report.tasks 带 ref——v1 链渲染层要求）
      const isW3 = tasks.filter((x) => x.assignee === 'w' && x.mode === 'kb').length > 0;
      const report = isW3 ? { report: {
        requirement: 'e2e', status: 'delivered', branch: 'feat/x', acceptance: 'ok', verification: 'vitest 1 passed',
        tasks: [{ ref: '1', text: 'e2e item', done: true }],
      } } : {};
      await svc.completeTask(t.id, { summary: 'synced', metadata: { kb_url: 'http://mock/#/page/projects/x', page_path: 'projects/x', ...report }, completedAt: Date.now() }, 'w', { boundTaskId: t.id });
    } else if (step.assignee === 'p') {
      const ptDecision = opts.ptNeeded ? { needed: true, reason: '涉及多模块接口改动' } : { needed: false };
      await svc.completeTask(t.id, { summary: 'plan', metadata: { artifacts_path: E2E_CONTRACT.artifactsPath, pt_decision: ptDecision, checklist_contract: E2E_CONTRACT }, completedAt: Date.now() }, 'p', { boundTaskId: t.id });
    } else if (step.assignee === 'd') {
      // v2 D=执行者：complete 必须带 git 产物证据（changed_files + commit_hash/push）与 TDD 声明（tdd.test_files）
      await svc.completeTask(t.id, { summary: 'impl', metadata: { changed_files: ['auth.ts'], verification: ['pytest'], commit_hash: 'deadbeef', push: true, worktree_dir: '/ws/.worktrees/feature', tdd: { test_files: ['tests/test_auth.ts'], test_first: true } }, completedAt: Date.now() }, 'd', { boundTaskId: t.id });
    } else if (step.assignee === 'pt') {
      await svc.completeTask(t.id, { summary: 'reviewed', metadata: { artifacts_path: '/ws/plan.md', review_evidence: { verdict: 'pass', issues: [] } }, completedAt: Date.now() }, 'pt', { boundTaskId: t.id });
    } else if (step.assignee === 'dt') {
      await svc.completeTask(t.id, { summary: 'reviewed', metadata: { review_evidence: { verdict: 'pass', issues: [], test: { exit: 0, runner: 'vitest' }, build: { exit: 0 }, lint: { exit: 0 }, diff: { files: ['auth.ts'] }, git: { branch: 'feat/x' }, openCodeReview: { conclusion: 'pass' }, tdd: { test_files: ['tests/test_auth.ts'], test_first: true } } }, completedAt: Date.now() }, 'dt', { boundTaskId: t.id });
    }
    tasks.push(t);
  }
  // 链路完成无需显式调用：W3 complete 后，completeTask 内的链完成机械规则（P0-3）
  // 检测到链上无未终态任务且链 executing → 自动 emit chain/completed。
  return { chainId, tasks, wiki };
}

function expectPlan(v: boolean): asserts v { if (!v) throw new Error('expected /plan: route'); }
