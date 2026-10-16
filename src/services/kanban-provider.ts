import { Service, type Context } from '@deepseek-ai/cordis';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { KanbanService } from '../domain/kanban-service.js';
import { FileEventStore } from '../domain/event-store.js';
import { deriveGatePlan, branchMatches, resolveDiffBase, type GateSessionCheck, type GateSourceCheck } from '../domain/gate-policy.js';
import { checkCommandSource, matchSessionRun } from '../domain/tdd-command.js';
import { collectSessionTreeEvents, defaultSessionsRoot, type LiveAgentLike } from './session-tree.js';
import { checkIssueEvidence, resolveTargetWorktree } from './evidence-replay.js';
import { delegationTraceResults } from '../domain/delegation.js';
import { evaluateChecklistLifecycle } from './checklist-lifecycle.js';
import type { EvidenceCheckSummary, GateHookVerdict } from '../domain/kanban-service.js';
import type { KanbanConfig } from '../config.js';
import type { ConfigProvider } from './config-provider.js';
import type { BoardState, Handoff, Task } from '../domain/types.js';

declare module '@deepseek-ai/cordis' {
  interface Context { kanban: KanbanProvider; }
}

export class KanbanProvider extends Service {
  readonly service: KanbanService;
  /** GUI retry 的任务执行器（由 startDispatcher 装配后注入；webServer 先于 agents 就绪时可为 null）。 */
  runner: { runTask(taskId: string): Promise<void> } | null = null;
  /** 整链硬删除后的联动钩子（由 startDispatcher 装配注入）：dispatcher 游标同步 + V 编排 entry 清理。
   *  purge 收缩事件流后新事件 seq 可能低于运行中实例内存游标，若不同步则删链后新建链的可唤醒事件被永久跳过。 */
  onChainDeleted: ((chainId: string) => Promise<void> | void) | null = null;
  /** 人工确认后的 dispatcher merge handler；没有 dispatcher 时 GUI 返回 503。 */
  onMergeConfirmed: ((chainId: string) => Promise<'merged' | 'failed' | 'skipped'>) | null = null;
  // 经 configProvider getter 读 effective 配置——配置面板改 wikiVault.baseUrl 后 kb_url 前缀校验热生效。
  constructor(ctx: Context, config: KanbanConfig, configProvider: ConfigProvider) {
    super(ctx, 'kanban');
    const dir = config.storageDir.replace('$DSH_HOME', process.env.DSH_HOME ?? homedir());
    this.service = new KanbanService(new FileEventStore(dir), () => configProvider.getEffective().wikiVault?.baseUrl);
    // 实测闸装配（组合根，2026-10-16 判据层语言无关化）：complete 前派生 GateOutcome 并做**三重机械核验**，
    // 闸**零执行**（插件侧不 spawn 任何命令，仅读 worktree 文件 + D 会话树事件流）。
    // hook 绝不 throw：意外异常记日志并返回 null（基建故障静默，既有决议）。
    // diff 基准：规格卡 targetBranch 优先，回落 body 的 TARGET_BRANCH（resolveDiffBase）——仅供 tdd.skipped 判定。
    // 若声明值恰好是当前 feature branch（常见于 TARGET_BRANCH 指实施分支），改用 origin/HEAD；
    // 默认分支不可解析时保留 null diff，让纯策略层按既有 alarm-skip 留痕，不能把自 diff 为空误判为无测试。
    this.service.setGateHook(async (task, handoff): Promise<GateHookVerdict> => {
      try {
        // 热读取（同 wikiVault.baseUrl 先例，getEffective）：配置面板改 gates 后无需重建即生效。
        const cfg = configProvider.getEffective().gates ?? { enabled: true, timeoutMs: 600000, forbidden: ['rm -rf /', 'git push'] };
        const metadata = (handoff.metadata ?? {}) as Record<string, unknown>;
        const wt = typeof metadata['worktree_dir'] === 'string' ? metadata['worktree_dir'] : '';
        // 同步直读链规格卡 targetBranch（不 snapshot），交 resolveDiffBase 按「字段 > body 文本」取基准
        let base = resolveDiffBase(task.body ?? '', this.service.specCardBranchOf(task.chainId));
        let currentBranch: string | null = null;
        let diffFiles: string[] | null = null;
        if (wt.trim() && base) {
          currentBranch = await gitCurrentBranch(wt);
          if (!currentBranch) {
            base = null;
          } else if (base === currentBranch) {
            const defaultBranch = await gitDefaultBranch(wt);
            base = defaultBranch && defaultBranch !== currentBranch ? defaultBranch : null;
          }
        }
        if (wt.trim() && base) {
          const diff = await gitDiffNames(wt, base);
          // 声明的基准分支在仓库中不存在（bad revision）→ 声明方硬错误：bounce 打回修正（不静默不误警）；
          // 其余 git 故障 → diffFiles=null，deriveGatePlan 走 alarm-skip 留痕放行（基准不可得语义）。
          if (diff.error?.kind === 'bad-revision')
            return { ok: false, detail: `声明的 diff 基准分支 ${base} 在仓库中不存在（${diff.error.message}）——修正 TARGET_BRANCH/规格卡 target_branch 后重交` };
          diffFiles = diff.files;
        }
        // 核验事实（两段式：装配层取事实，纯函数只裁决）
        const tdd = metadata['tdd'] as { command?: unknown; source?: unknown } | undefined;
        const command = typeof tdd?.command === 'string' ? tdd.command.trim() : '';
        const source = typeof tdd?.source === 'string' ? tdd.source.trim() : '';
        let sourceCheck: GateSourceCheck | null = null;
        let sessionCheck: GateSessionCheck | null = null;
        if (wt.trim() && command && source) {
          try {
            sourceCheck = await checkCommandSource(wt, source, command, (p) => readFile(p, 'utf8').then((c) => c, () => null));
          } catch (error) { sourceCheck = null; console.error('[dsh-swarm] gate source check failed: ' + String(error)); }
          if (sourceCheck?.ok) sessionCheck = await verifySessionRun({
            taskId: task.id, command, liveAgents: listLiveAgents(this.ctx),
            // F6：cwd 提示必须是 D 会话**真实** cwd——活 D 会话 `session.header.cwd`（先例 toolsets.ts:456）
            // 优先，回落链 workspaceDir；都拿不到则空串（= 无提示，session-tree 走全量扫描）。
            // 旧实现误传 storageDir（事件存储目录，非 D 会话 cwd）→ 快速路径必然落空且注释与事实不符。
            cwd: resolveSessionCwd(this.ctx, task, this.service.snapshotSync()),
          });
        }
        const outcome = deriveGatePlan({
          assignee: task.assignee, mode: task.mode, handoff,
          config: { enabled: cfg.enabled }, diffFiles, sourceCheck, sessionCheck,
        });
        if (outcome.kind === 'silent-skip') return null; // 不适用：零事件（旧语义）
        if (outcome.kind === 'alarm-skip') return { skipped: true, reason: outcome.reason };
        if (outcome.kind === 'bounce') return { ok: false, detail: outcome.reason };
        // verify：分支一致性核对（⑦ 不一致由静默 skip 升级为 bounce 打回）
        const current = currentBranch ?? (wt.trim() ? await gitCurrentBranch(wt) : null);
        if (!branchMatches(current, metadata['branch']))
          return { ok: false, detail: `分支不一致：声明 ${String(metadata['branch'] ?? '')}，实际 ${current ?? 'unknown'}——先同步分支再重交` };
        const c = outcome.checks;
        return {
          ok: true,
          detail: `核验通过（零执行）：命令 ${c.command}｜出处 ${c.source}｜会话证据 ${c.sessionId} seq ${c.seq ?? '?'}`
            + (c.runner ? `｜runner ${c.runner}` : ''),
        };
      } catch (error) {
        console.error('[dsh-swarm] gate hook failed (zero-awareness skip): ' + String(error));
        return null;
      }
    });
    // PR2 评审证据核验装配：DT 卡 complete 时三级核验（缺证标记/纸面核对/白名单重放）。
    // 非阻塞：结果只发 review/evidence-check 事件；重放开关默认关（真执行 AI 命令=非沙箱）。
    this.service.setEvidenceCheckHook(buildEvidenceCheckHook({ configProvider, snapshot: () => this.service.snapshot() }));
    // OpenSpec checklist 生命周期闸装配：D/DT/W3 complete 前只读核对真实 tasks.md。
    // 执行目录：D=自身 handoff worktree_dir；DT/W3=语义父 D(execute) 卡的 worktree_dir（evidence-replay 同口径）。
    // 合同 tasksPath 是 P 主工作目录绝对源路径，执行副本 = 执行目录下同相对路径；D 普通轮证明逐 ref [ ]→[x]；关联返工证明修复提交，复审核对同组 refs resolved。
    // fail-closed：任何异常/缺证 → ok:false（由服务 emit task/blocked），不静默放行。
    this.service.setChecklistLifecycleHook(async (task, handoff, state) => {
      try {
        return await evaluateChecklistLifecycle(task, handoff, state, {
          resolveExecutionDir: (t, h, s) => {
            if (t.assignee === 'd' && t.mode === 'execute') {
              const wt = (h.metadata ?? {})['worktree_dir'];
              return typeof wt === 'string' && wt.trim() ? wt : null;
            }
            const parentsWithMeta = t.parents
              .map((pid) => s.tasks.get(pid))
              .filter((x): x is Task => Boolean(x))
              .map((x) => ({
                assignee: x.assignee, mode: x.mode,
                metadata: (s.handoffs.get(x.id)?.metadata ?? {}) as Record<string, unknown>,
              }));
            return resolveTargetWorktree(parentsWithMeta);
          },
          readText: (p) => readFile(p, 'utf8').then(
            (content) => content,
            () => null,
          ),
          readCommitDiff: (commitHash, relativeTasksPath, cwd) => gitShowFileDiff(cwd, commitHash, relativeTasksPath),
        });
      } catch (error) {
        console.error('[dsh-swarm] checklist lifecycle hook failed (fail-closed): ' + String(error));
        return { ok: false, reason: 'checklist lifecycle error: ' + String(error) };
      }
    });
  }
}

/** 活会话注册表（对齐 assembly.ts 既有写法：`ctx.get('agents').list()`）。取不到按空表处理。 */
function listLiveAgents(ctx: Context): LiveAgentLike[] {
  try {
    const agents = ctx.get('agents') as
      | { list?(): Array<{ id: string; session?: LiveAgentLike['session'] }> }
      | undefined;
    return (agents?.list?.() ?? []) as LiveAgentLike[];
  } catch { return []; }
}

/** D 会话**真实** cwd（F6，会话落盘的桶定位提示）：活 D 会话 `session.header.cwd` 优先——
 *  宿主建角色会话时以 `meta: { cwd: sessionCwd }` 落 header（`src/dispatcher/agent-runner.ts:174,192`），
 *  读取先例见 `src/roles/toolsets.ts:456`；回落链 workspaceDir（`agent-runner.ts:77` 同源取值）。
 *  都不可得 → 空串（= 无提示，session-tree 走全量扫描）；**绝不**回落事件存储目录（非 D 会话 cwd）。 */
function resolveSessionCwd(ctx: Context, task: Task, state: BoardState): string {
  const live = listLiveAgents(ctx).find((agent) => agent.id === `kbn-${task.id}`)?.session?.header?.cwd;
  if (typeof live === 'string' && live.trim()) return live.trim();
  const workspace = state.chains.get(task.chainId)?.workspaceDir;
  return typeof workspace === 'string' && workspace.trim() ? workspace.trim() : '';
}

/** 会话日志核验事实（零执行）：取 D 会话树（活会话内存优先 + 落盘 zstd 兜底，含子孙委派会话），
 *  在事件流里找该命令的 bash 调用并按 H2 判定结果；取数不可得 → null（策略层降级 alarm-skip）。 */
async function verifySessionRun(input: {
  taskId: string; command: string; liveAgents: LiveAgentLike[]; cwd: string;
}): Promise<GateSessionCheck | null> {
  const sessionId = `kbn-${input.taskId}`;
  try {
    const tree = await collectSessionTreeEvents({
      rootSessionId: sessionId,
      liveAgents: input.liveAgents,
      cwd: input.cwd,
      sessionsRoot: defaultSessionsRoot(),
    });
    if (!tree) return null;
    const match = matchSessionRun(tree.events, input.command);
    return { match: match.state, complete: tree.complete, sessionId, seq: match.seq, note: match.note };
  } catch (error) {
    console.error('[dsh-swarm] session tree read failed (gate falls back to alarm-skip): ' + String(error));
    return null;
  }
}

/** 评审证据核验 hook 的装配依赖（PR2）：配置热读 + 看板状态快照。
 *  抽成工厂把「父卡 delegation 留痕 + issues 三级核验 + 合并返回」这段装配路径变为可单测（此前仅纯函数被覆盖）。 */
export interface EvidenceCheckHookDeps {
  configProvider: ConfigProvider;
  snapshot: () => Promise<BoardState>;
}

/** 装配 DT 卡 complete 的评审证据三级核验 hook（缺证标记/纸面核对/白名单重放）。
 *  函数体逐字搬移自 KanbanProvider 构造期闭包：只把 this.service.snapshot()/configProvider 换成 deps 注入。
 *  行为不变（非阻塞）：无新 throw；意外异常记日志返回 null；issues 为空且无 delegation 条目 → null。 */
export function buildEvidenceCheckHook(deps: EvidenceCheckHookDeps): (task: Task, handoff: Handoff) => Promise<EvidenceCheckSummary> {
  return async (task: Task, handoff: Handoff): Promise<EvidenceCheckSummary> => {
    try {
      const cfg = deps.configProvider.getEffective().evidenceReplay;
      const state = await deps.snapshot();
      const parentTasks = task.parents
        .map((pid) => state.tasks.get(pid))
        .filter((t): t is NonNullable<typeof t> => Boolean(t));
      const parentsWithMeta = parentTasks.map((t) => ({
        assignee: t.assignee, mode: t.mode,
        metadata: (state.handoffs.get(t.id)?.metadata ?? {}) as Record<string, unknown>,
      }));
      // D 交卡 delegation 留痕：父卡直接取全部 parents（首评卡父卡=D 交卡，复审卡父卡=D 返工卡），
      // 只留痕不阻断——结果并入同一汇总，故 issues 为空时也可能有内容可落。
      const delegationResults = delegationTraceResults(parentTasks.map((t) => ({
        taskId: t.id,
        metadata: (state.handoffs.get(t.id)?.metadata ?? {}) as Record<string, unknown>,
      })));
      const issues = (handoff.metadata?.['review_evidence'] as { issues?: unknown } | undefined)?.issues;
      // worktree 解析边界（评审 Minor 固化）：一层 parents 解析覆盖现网全部建卡路径
      //（首评卡 parents=d:execute；复审卡 parents=[rework 卡] 直接命中）；
      // rework source 为 DT 卡等未命中场景 fail-safe → could-not-replay 不执行。
      const evidenceResults = Array.isArray(issues) && issues.length > 0
        ? await checkIssueEvidence({
          issues,
          replayEnabled: cfg.enabled, timeoutMs: cfg.timeoutMs, allowPrefixes: cfg.allowPrefixes,
          forbidden: deps.configProvider.getEffective().gates?.forbidden,
          worktreeDir: resolveTargetWorktree(parentsWithMeta),
          readFile: (p) => readFile(p, 'utf8').catch(() => null),
        })
        : [];
      const results = [...evidenceResults, ...delegationResults];
      return results.length > 0 ? { results } : null;
    } catch (error) {
      console.error('[dsh-swarm] evidence check hook failed (non-blocking): ' + String(error));
      return null;
    }
  };
}

function gitCurrentBranch(wt: string): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn('git', ['-C', wt, 'rev-parse', '--abbrev-ref', 'HEAD'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c: Buffer) => { out += c.toString('utf8'); });
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 ? out.trim() || null : null));
  });
}

/** origin/HEAD 的跟踪分支是当前 feature branch 被派生的默认基准。无该符号引用时返回 null。 */
function gitDefaultBranch(wt: string): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn('git', ['-C', wt, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (c: Buffer) => { out += c.toString('utf8'); });
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 ? out.trim() || null : null));
  });
}

/** git show --format= <hash> -- <path>：绑定提交中该文件的 diff；任何失败 → null（checklist fail-closed）。 */
function gitShowFileDiff(cwd: string, commitHash: string, path: string): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn('git', ['-C', cwd, 'show', '--format=', commitHash, '--', path], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c: Buffer) => { out += c.toString('utf8'); });
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 ? out : null));
  });
}

/** gitDiffNames 失败分类结果：files=null 表示不可得；error.kind 区分
 *  bad-revision（声明的基准分支不存在 → 闸门 bounce 打回）与 git-failed（其他 git 故障 → 基准不可得，alarm 放行）。 */
interface DiffNamesResult {
  files: string[] | null;
  error?: { kind: 'bad-revision' | 'git-failed'; message: string };
}

/** git diff --name-only base...HEAD；失败 → files=null 并按 stderr 分类错误（见 DiffNamesResult）。 */
function gitDiffNames(wt: string, base: string): Promise<DiffNamesResult> {
  return new Promise((resolve) => {
    const child = spawn('git', ['-C', wt, 'diff', '--name-only', `${base}...HEAD`], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (c: Buffer) => { out += c.toString('utf8'); });
    child.stderr.on('data', (c: Buffer) => { err += c.toString('utf8'); });
    child.on('error', (e) => resolve({ files: null, error: { kind: 'git-failed', message: String(e) } }));
    child.on('close', (code) => {
      if (code !== 0) {
        const message = err.trim() || `git diff exit ${code}`;
        // git 对不存在分支的报错特征：`bad revision`（旧版）/ `unknown revision or path not in the working tree`（新版）
        const kind = /bad revision|unknown revision|not a valid object name/.test(message) ? 'bad-revision' : 'git-failed';
        return resolve({ files: null, error: { kind, message } });
      }
      resolve({ files: out.split('\n').map((s) => s.trim()).filter(Boolean) });
    });
  });
}
