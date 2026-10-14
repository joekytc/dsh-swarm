import type { Context } from '@deepseek-ai/cordis';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ConfigProvider } from '../services/config-provider.js';
import { KanbanProvider } from '../services/kanban-provider.js';
import { WikiVaultClient } from '../wiki/wiki-vault-client.js';
import { LocalWikiClient } from '../wiki/local-kb-client.js';
import { ensureLocalKbRoot } from '../wiki/local-kb.js';
import { EventWaker } from './event-waker.js';
import type { ChainOrchestration } from './phase-model.js';
import { VOrchestrator } from './v-orchestrator.js';
import { AgentRunner } from './agent-runner.js';
import { Watchdog } from './watchdog.js';
import { ChainAuditor } from './chain-auditor.js';
import { sessionPresetOf } from './session-preset.js';
import { mergeDAfterReview, reconcilePendingMerges } from './merge-gate.js';
import { logToFile } from './dispatcher-log.js';
import { collectExecutingChains, reconcileOrchestrations } from './reconcile.js';
import type { AgentModelOptions } from './model-candidates.js';
import { buildSubagentTreeGuard, buildSwarmSessionGuard, buildStandaloneDtGuard, registerStandaloneReviewerTools } from '../roles/toolsets.js';
import { syncKbLinks } from '../wiki/kb-linkage.js';
import type { KanbanService } from '../domain/kanban-service.js';
import { Dispatcher } from './dispatcher.js';

/** 读取部署默认模型（settings 的 agent-default-model 优先，其次 dsh-agent-default-model），角色未单独配置时回退使用。 */
export function resolveDefaultModel(ctx: Context): AgentModelOptions | undefined {
  try {
    const settings = ctx.get('settings') as { get(ns: string): unknown } | undefined;
    const m = settings?.get('agent-default-model') as Partial<AgentModelOptions> | undefined;
    if (m?.provider && m?.model) {
      return m.reasoningEffort
        ? { provider: m.provider, model: m.model, reasoningEffort: m.reasoningEffort }
        : { provider: m.provider, model: m.model };
    }
  } catch {
    // settings 不可用则继续尝试 agentDefaultModel
  }
  try {
    const svc = ctx.get('agentDefaultModel') as { currentSelection(): AgentModelOptions } | undefined;
    const sel = svc?.currentSelection();
    return sel?.provider && sel?.model ? sel : undefined;
  } catch {
    return undefined;
  }
}

/** wakeImpl 装配（防线②，2026-09-04 mtmgp81q 死法教训）：wakeV 异常必须落盘 dispatcher.log——
 *  原实现仅 console.error，无控制台运行时零痕迹（排障最大障碍）。吞异常是为防 withTimeout
 *  超时后迟到的 rejection 变 unhandledRejection；onSettled（saveOrchs）无论成败都执行。 */
export function makeWakeImpl(
  wakeV: (chainId: string) => Promise<void>,
  logFile: string,
  onSettled: () => void,
): (chainId: string) => Promise<void> {
  return async (chainId: string) => {
    try { await wakeV(chainId); } catch (err) {
      console.error('[dsh-swarm][debug] wakeV error chain=' + chainId + ': ' + String(err));
      logToFile(logFile, '[wakeV] error chain=' + chainId + ': ' + String(err));
    }
    onSettled();
  };
}

/** 调度层运行时组件纯对象（design.md D4）：恰好 13 个组件依赖。钩子注册、guard 注册、
 *  provider 注入、dispose、start、IIFE 等副作用装配一律不进 runtime（注册即副作用、
 *  随 dispose 清理，副作用非组件依赖），全部留在 startDispatcherInner 装配批。 */
export interface DispatcherRuntime {
  kanban: KanbanService;
  wiki: WikiVaultClient;
  defaultModel: AgentModelOptions | undefined;
  orchestrations: Map<string, ChainOrchestration>;
  saveOrchs: () => void;
  vOrch: VOrchestrator;
  auditor: ChainAuditor;
  runner: AgentRunner;
  watchdog: Watchdog;
  dispatcher: Dispatcher;
  waker: EventWaker;
  logFile: string;
  storageDir: string;
}

/** 构造调度层全部组件（纯构造、零副作用装配）：构造语句按原 startDispatcherInner 相对顺序
 *  （kanban → wiki → defaultModel → orchestrations/saveOrchs → vOrch → auditor → waker →
 *  runner → watchdog → dispatcher）。 */
export function buildDispatcherRuntime(
  ctx: Context,
  configProvider: ConfigProvider,
  storageDir: string,
  logFile: string,
  provider: KanbanProvider,
  agents: unknown,
): DispatcherRuntime {
  const config = configProvider.getEffective();
  const kanban = provider.service;
  // 双模式：local 走 LocalWikiClient（互链读写落本地库），remote 用配置的 WikiVaultClient（同款分支）。
  // 消费方（AgentRunner/VOrchestrator）字段仍标 WikiVaultClient——local 为 LocalWikiClient（read/write/search 同面），同款断言。
  const wiki = (configProvider.mode === 'local'
    ? new LocalWikiClient(ensureLocalKbRoot())
    : new WikiVaultClient(() => configProvider.getEffective().wikiVault)) as WikiVaultClient;
  const defaultModel = resolveDefaultModel(ctx);
  console.info('[dsh-swarm] role default model = ' + (defaultModel ? defaultModel.provider + '/' + defaultModel.model : 'none'));
  const orchFile = join(storageDir, 'orchestration.json');
  const orchestrations = new Map<string, ChainOrchestration>();
  try {
    const raw = JSON.parse(readFileSync(orchFile, 'utf8')) as Array<[string, ChainOrchestration]>;
    for (const [k, v] of raw) orchestrations.set(k, v);
  } catch { /* 首次启动无文件 */ }
  const saveOrchs = () => {
    try { writeFileSync(orchFile, JSON.stringify([...orchestrations.entries()], null, 2)); } catch { /* 忽略写失败 */ }
  };
  const vOrch = new VOrchestrator(ctx, kanban, agents as never, configProvider, orchestrations, wiki, defaultModel);
  // 链完成验收核对——Chain(completed) 时核对主会话是否越权写工作区产物；
  // 发现越权 → chain/audit-warning，阻塞最终汇报直至用户 GUI 确认（chain/audit-confirmed）。
  const auditor = new ChainAuditor({
    kanban,
    workspacesRoot: join(storageDir, 'workspaces'),
    listLiveAgents: () => ((ctx.get('agents') as { list?(): Array<{ id: string; session?: { events: unknown[]; header?: { cwd?: string; agentPreset?: string } } }> } | undefined)?.list?.() ?? []),
    // preset 判定统一走 session-preset.ts（引擎真相优先）：只读 header 会把
    // 「蜂群模式」标签会话（header=宿主默认 ptc）误判成主会话越权。
    readPreset: (agent) => sessionPresetOf(ctx, agent),
  });
  const waker = new EventWaker(ctx, config);
  const runner = new AgentRunner(ctx, kanban, configProvider, wiki, defaultModel);
  const watchdog = new Watchdog(kanban, config.dispatcher);
  const dispatcher = new Dispatcher({
    kanban,
    runner,
    waker,
    watchdog,
    maxRetries: config.dispatcher.maxRetries,
    stateFile: join(dirname(orchFile), 'dispatcher-state.json'), // 与事件日志同目录
    logFile,
    agents, // 启动 reconcile 热重载豁免判据（宿主 agents 注册表）
    stallProbe: vOrch, // 防线①：链级停滞探针（orchestrationOf/isWakeInFlight/wake）
  });
  return {
    kanban, wiki, defaultModel, orchestrations, saveOrchs,
    vOrch, auditor, runner, watchdog, dispatcher, waker, logFile, storageDir,
  };
}

/** 调度层装配：事件唤醒 V（逐阶段建卡）+ 每任务一次性角色 agent + 心跳看门狗。
 *  仅在 agents 与 kanban 服务同时可用时由插件入口调用（不依赖可能已错过的 ready 事件）。
 *  收 ConfigProvider——storageDir 取启动时快照；wiki/模型链经 getEffective() 调用时热读取。 */
export function startDispatcher(ctx: Context, configProvider: ConfigProvider): void {
  const storageDir = configProvider.getEffective().storageDir.replace('$DSH_HOME', process.env.DSH_HOME ?? process.cwd());
  const logFile = join(storageDir, 'dispatcher.log');
  const provider = ctx.get('kanban') as KanbanProvider | undefined;
  const agents = ctx.get('agents');
  logToFile(logFile, '[startDispatcher] invoked provider=' + Boolean(provider) + ' agents=' + Boolean(agents));
  if (!provider || !agents) {
    logToFile(logFile, '[startDispatcher] SKIPPED: agents or kanban provider missing');
    return;
  }
  try {
    startDispatcherInner(ctx, configProvider, storageDir, logFile, provider, agents);
  } catch (err) {
    logToFile(logFile, '[startDispatcher] FAILED: ' + String(err));
    console.error('[dsh-swarm][debug] startDispatcher failed: ' + String(err));
  }
}

/** 调度器装配主体（startDispatcher 的容错包裹内执行，异常落盘不阻断插件加载）。
 *  config = 启动时快照，仅喂静态依赖（EventWaker/Watchdog/maxRetries）；
 *  wiki 与模型链读点走 configProvider.getEffective() 热生效。
 *  分两批：构造批（buildDispatcherRuntime，纯组件构造）+ 装配批（副作用注册，顺序即契约）。 */
function startDispatcherInner(
  ctx: Context,
  configProvider: ConfigProvider,
  storageDir: string,
  logFile: string,
  provider: KanbanProvider,
  agents: unknown,
): void {
  // ── 构造批：纯组件对象（无任何 start 类调用）──
  const { kanban, wiki, orchestrations, saveOrchs, vOrch, auditor, runner, watchdog, dispatcher, waker } =
    buildDispatcherRuntime(ctx, configProvider, storageDir, logFile, provider, agents);
  // ── 装配批（逐条保序，顺序即契约）──
  kanban.setOnChainCompleted(async (chainId) => {
    // 传入本链发起工作区（Chain.workspaceDir），审计仅扫描该工作区内的会话，排除其他项目主会话
    const chainState = await kanban.snapshot();
    const workspaceDir = chainState.chains.get(chainId)?.workspaceDir ?? null;
    const evidence = await auditor.check(chainId, workspaceDir);
    if (evidence.length > 0) {
      console.warn('[dsh-swarm] chain audit warning: ' + chainId + ' evidence=' + evidence.length);
      await kanban.auditWarning(chainId, evidence, 'system');
    }
    // 合入门控：DT 通过后由 system 合入 TARGET_BRANCH；D 不再提前 merge/push。
    // 解析失败软跳过（[merge-skip]），合入失败记录 [merge-failed]，均不阻断收尾（坏代码未被合入 = 方向安全）。
    try {
      const r = await mergeDAfterReview(kanban, chainId, storageDir);
      // 全结果落盘：skipped（幂等命中/无 D 卡/解析失败）也留痕，合入出口三态在日志必居其一
      logToFile(logFile, '[merge-gate] chain=' + chainId + ' result=' + r);
    } catch (err) {
      console.error('[dsh-swarm][debug] merge gate failed ' + chainId + ': ' + String(err));
      logToFile(logFile, '[merge-gate] error chain=' + chainId + ' ' + String(err));
    }
  });
  // W2/W3(w:kb) 完成 → 机械互链登记（清单页 ↔ 计划页 ↔ 结果页）。
  // syncKbLinks 内部对 wiki 读写全容错，失败不阻塞完成；钩子本身再包一层 try（防御未来改动抛错）。
  kanban.setOnTaskCompleted(async (taskId) => {
    try {
      const snap = await kanban.snapshot();
      await syncKbLinks(wiki, snap, taskId);
    } catch (err) {
      console.error('[dsh-swarm][debug] kb linkage failed task=' + taskId + ': ' + String(err));
    }
  });
  vOrch.onOrchChange = saveOrchs; // stall re-wake 路径绕过 EventWaker，orch 变化自行落盘
  waker.setWakeImpl(makeWakeImpl(vOrch.wakeV.bind(vOrch), logFile, saveOrchs));
  // 0.1.0 delegation：全局子代理写护栏——普通插件 ctx 上注册的 guard 全局
  // 生效（dsh-tools：普通上下文守卫全局生效，agent.ctx 守卫仅对该 agent 生效）。
  // guard 内部仅对 kanban-dt 系会话收紧；DT 父会话自身仍由 agent-runner 的 agent.ctx
  // guard 双保险。dispose 时注销。
  const toolsSvc = ctx.get('tools') as { guard?(g: unknown): () => void } | undefined;
  // 三个 preset 判定 guard 共用统一读面（session-preset.ts）：引擎真相优先，避免
  // 「蜂群模式」标签会话（header=宿主默认 ptc）绕过只读/评审硬闸。
  const readPreset = (agent: unknown): string => sessionPresetOf(ctx, agent);
  const unguardSubagents = toolsSvc?.guard?.(buildSubagentTreeGuard({ readPreset }));
  if (unguardSubagents) {
    (ctx as unknown as { on(name: string, fn: () => void): () => boolean }).on('dispose', unguardSubagents);
  }
  // 蜂群模式硬闸：会话 preset==='swarm'（统一读面，非 header）时只读+git 反选拦截；
  // 内部对其余会话恒放行。dispose 时注销（与 subagent guard 同款）。
  const unguardSwarm = toolsSvc?.guard?.(buildSwarmSessionGuard({ readPreset }));
  if (unguardSwarm) {
    (ctx as unknown as { on(name: string, fn: () => void): () => boolean }).on('dispose', unguardSwarm);
  }
  // 独立评审硬闸：会话 preset==='kanban-dt'（统一读面）且未经角色组合（session id 非 kbn-
  // 前缀）时收紧（看板写工具拒、bash/run_code 仅只读 git+clone/fetch、wiki_write 仅
  // reviews 命名空间）；wiki_write 对非评审会话全局收紧（链上组合会话/swarm 主会话/
  // W preset 会话放行）。dispose 时注销（与 subagent/swarm guard 同款）。
  const unguardStandalone = toolsSvc?.guard?.(buildStandaloneDtGuard({
    // wiki_write 放行白名单热读配置（applyOverride 后下次工具调用即生效）；
    // config 缺字段回 [] fail-closed（默认值由 config.ts schema 保证存在）。
    getWikiWritePresets: () => configProvider.getEffective().wikiWritePresets ?? [],
    readPreset,
  }));
  if (unguardStandalone) {
    (ctx as unknown as { on(name: string, fn: () => void): () => boolean }).on('dispose', unguardStandalone);
  }
  // 独立评审工具全局注册：ocr_review + wiki 三原语（wiki_write 会话级收紧由上 guard 完成）。
  registerStandaloneReviewerTools(ctx, configProvider);
  provider.runner = runner; // HTTP retry 复用同一执行器（failed→claim→spawn/resume）
  (ctx as unknown as { on(name: string, fn: () => void): () => boolean }).on('dispose', () => { dispatcher.stop(); watchdog.stop(); vOrch.dispose(); });
  dispatcher.start(2000);
  watchdog.start(configProvider.getEffective().dispatcher.heartbeatIntervalSeconds * 1000);
  logToFile(logFile, '[startDispatcher] dispatcher started (tick=2000ms)');
  void dispatcher.tick();
  // 整链硬删除联动：purge 收缩事件流后新事件 seq 可能低于运行中实例游标 → 游标同步钳回（不重启发跳过）；
  // V 编排 entry 同步剔除。kanban-http 的 delete 分支调用 provider.onChainDeleted。
  provider.onChainDeleted = async (chainId: string) => {
    await dispatcher.onPurge();
    orchestrations.delete(chainId);
    saveOrchs();
    logToFile(logFile, '[chain-deleted] cursor synced + orch entry removed chain=' + chainId);
  };
  // 启动 reconcile：历史残留/外部 purge 留下的死链编排 entry，按事件流存活链剔除
  void (async () => {
    try {
      const snap = await kanban.snapshot();
      const removed = reconcileOrchestrations(orchestrations, new Set(snap.chains.keys()));
      if (removed.length > 0) {
        saveOrchs();
        logToFile(logFile, '[orch-reconcile] removed dead entries: ' + removed.join(','));
      }
      // 启动补扫（2026-09-21）：EventWaker 纯事件驱动——实例重启后游标已越过「已完成但未推进」
      // 的 wakeable 事件（如 PT completed）时编排轮被吞（历史事件不重放），executing 链静默停滞
      // （销服一体 V3.0 链实测：PT done 后 W2 永不建卡）。启动时对全部 executing 链补一次 wakeV
      // （幂等：wakeV 按 orchestration/链快照决策 + 在途合并；无可推进阶段时无害空转）。
      for (const chainId of collectExecutingChains(snap)) {
        logToFile(logFile, '[startup-rewake] executing chain=' + chainId);
        void vOrch.wakeV(chainId).catch((err) => {
          logToFile(logFile, '[startup-rewake] failed chain=' + chainId + ' ' + String(err));
        });
      }
      // 启动补扫对账：dispatcher 未启动期间完成的链错过 setOnChainCompleted 钩子，合入从未发生；
      // 对 completed 链查 D 卡合入留痕，无痕补跑 mergeDAfterReview（内部幂等，重跑安全）。
      const mergeReran = await reconcilePendingMerges(kanban, snap, storageDir, logFile);
      if (mergeReran.length > 0) {
        logToFile(logFile, '[merge-reconcile] reran chains: ' + mergeReran.join(','));
      }
    } catch (err) { logToFile(logFile, '[orch-reconcile] failed: ' + String(err)); }
  })();
}
