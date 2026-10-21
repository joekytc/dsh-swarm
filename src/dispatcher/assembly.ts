import type { Context } from '@deepseek-ai/cordis';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { PostToolDecision } from '@deepseek-ai/dsh-tools';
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
import { mergeDAfterReview, reconcilePendingMerges, redactGitError } from './merge-gate.js';
import { logToFile } from './dispatcher-log.js';
import { collectExecutingChains, reconcileOrchestrations } from './reconcile.js';
import type { AgentModelOptions } from './model-candidates.js';
import { buildPrefetchGuard, buildSubagentTreeGuard, buildSwarmSessionGuard, buildStandaloneDtGuard, buildStandalonePtGuard, buildStandaloneWGuard, buildCompletedRoleSessionGuard, registerStandaloneReviewerTools } from '../roles/toolsets.js';
import { syncKbLinks } from '../wiki/kb-linkage.js';
import type { KanbanService } from '../domain/kanban-service.js';
import { Dispatcher } from './dispatcher.js';
import { ensureRoleRuntimeLifecycle, registerRoleRuntimeCleanup, setRoleRuntimeInstallation } from '../roles/runtime-lifecycle.js';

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

const BASH_RESULT_LIMIT_BYTES = 8 * 1024;
const BASH_PREVIEW_LINES = 20;

/** bash 输出超限时全文落盘，模型只收到首尾行与文件路径；仅按工具名白名单对 bash 生效。 */
function offloadOversizedBash(name: string, decision: PostToolDecision): PostToolDecision {
  if (name !== 'bash' || decision.kind !== 'accept' || !decision.content) return decision;
  const text = decision.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= BASH_RESULT_LIMIT_BYTES) return decision;
  const dir = join(tmpdir(), 'dsh-swarm-bash-results');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${Date.now()}-${randomUUID()}.log`);
  writeFileSync(file, text, 'utf8');
  const lines = text.split('\n');
  const preview = [
    `[bash output ${bytes} bytes; full log: ${file}]`,
    ...lines.slice(0, BASH_PREVIEW_LINES),
    '…',
    ...lines.slice(-BASH_PREVIEW_LINES),
  ].join('\n');
  return { kind: 'accept', content: [{ type: 'text', text: preview }] };
}

/** 注册 bash 大输出落盘策略（宿主 bash 工具，按 exec.name 限定）。 */
export function registerBashResultOffload(ctx: Context): void {
  ctx.on('tools/post-execute', async (exec, _result, next) => offloadOversizedBash(exec.name, await next()));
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
  // W3 执行收尾核对——合入请求前核对主会话是否越权写工作区产物；
  // 发现越权 → chain/audit-warning，最终汇报仍需 chain/completed 后生成。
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
const roleGuardsRegistered = new WeakSet<object>();

function disposeRoleGuards(disposers: Array<() => void>): { failed: boolean; error?: unknown } {
  let failed = false;
  let error: unknown;
  for (const dispose of [...disposers].reverse()) {
    try { dispose(); }
    catch (caught) { if (!failed) { failed = true; error = caught; } }
  }
  return { failed, error };
}

/** 注册 standalone/child role 全局执行护栏；成功前不得安装可启动这些角色的 preset。 */
export function registerGlobalRoleGuards(ctx: Context, configProvider: ConfigProvider, kanban: KanbanService): void {
  if (roleGuardsRegistered.has(ctx as object)) return;
  // ToolRuntime.guard normally binds its returned Cordis effect to the caller fiber.
  // Root ownership lets the explicit shared lifecycle keep guards alive until preset teardown settles.
  const toolsSvc = ctx.root.get('tools') as { guard?(g: unknown): () => void } | undefined;
  if (!toolsSvc || typeof toolsSvc.guard !== 'function') throw new Error('required global ToolGuard unavailable');
  ensureRoleRuntimeLifecycle(ctx);
  const disposers: Array<() => void> = [];
  const registerGuard = (guard: unknown): void => {
    const dispose = toolsSvc.guard!(guard);
    if (typeof dispose !== 'function') throw new Error('global ToolGuard registration failed');
    disposers.push(dispose);
  };
  const readPreset = (agent: unknown): string => sessionPresetOf(ctx, agent);
  const getPagePrefix = () => configProvider.getEffective().wikiVault?.pagePrefix ?? 'projects/';
  try {
    registerGuard(buildPrefetchGuard());
    registerGuard(buildCompletedRoleSessionGuard(kanban, { kbMode: configProvider.mode, pagePrefix: getPagePrefix }));
    registerGuard(buildSubagentTreeGuard({ readPreset, getPagePrefix }));
    registerGuard(buildSwarmSessionGuard({ readPreset }));
    registerGuard(buildStandaloneWGuard({ readPreset, kbMode: configProvider.mode }));
    registerGuard(buildStandalonePtGuard({ readPreset }));
    registerGuard(buildStandaloneDtGuard({
      getWikiWritePresets: () => configProvider.getEffective().wikiWritePresets ?? [],
      getPagePrefix,
      readPreset,
    }));
  } catch (error) {
    const cleanup = disposeRoleGuards(disposers);
    if (cleanup.failed) console.error('[dsh-swarm] partial global role guard rollback failed: ' + String(cleanup.error));
    throw error;
  }
  registerRoleRuntimeCleanup(ctx, () => {
    const cleanup = disposeRoleGuards(disposers);
    roleGuardsRegistered.delete(ctx as object);
    if (cleanup.failed) throw new Error('global role guard disposal failed: ' + String(cleanup.error));
  }, 'guard');
  roleGuardsRegistered.add(ctx as object);
}

/** Role presets are made available only after their global execution guards are live. */
export function installRolePresetsAfterGuards<T>(
  ctx: Context,
  configProvider: ConfigProvider,
  kanban: KanbanService,
  installPresets: () => T,
): T {
  registerGlobalRoleGuards(ctx, configProvider, kanban);
  const installation = installPresets();
  setRoleRuntimeInstallation(ctx, installation);
  return installation;
}

/** Dispatcher ticks start only after the asynchronous runtime preset registration is complete. */
export async function startDispatcherAfterRolePresets<T>(
  installation: PromiseLike<unknown>,
  start: () => T,
  signal?: AbortSignal,
): Promise<T | undefined> {
  await installation;
  if (signal?.aborted) return undefined;
  return start();
}

export function startDispatcher(ctx: Context, configProvider: ConfigProvider): void {
  const storageDir = configProvider.getEffective().storageDir.replace('$DSH_HOME', process.env.DSH_HOME ?? process.cwd());
  const logFile = join(storageDir, 'dispatcher.log');
  const provider = ctx.get('kanban') as KanbanProvider | undefined;
  const agents = ctx.get('agents');
  logToFile(logFile, '[startDispatcher] invoked provider=' + Boolean(provider) + ' agents=' + Boolean(agents));
  if (!provider) {
    logToFile(logFile, '[startDispatcher] SKIPPED: kanban provider missing');
    return;
  }
  try {
    registerGlobalRoleGuards(ctx, configProvider, provider.service);
    if (!agents) {
      logToFile(logFile, '[startDispatcher] global role guards ready; dispatcher skipped because agents service is missing');
      return;
    }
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
  kanban.setOnChainExecutionDone(async (chainId) => {
    // 传入本链发起工作区（Chain.workspaceDir），审计仅扫描该工作区内的会话，排除其他项目主会话
    const chainState = await kanban.snapshot();
    const workspaceDir = chainState.chains.get(chainId)?.workspaceDir ?? null;
    const evidence = await auditor.check(chainId, workspaceDir);
    if (evidence.length > 0) {
      console.warn('[dsh-swarm] chain audit warning: ' + chainId + ' evidence=' + evidence.length);
      await kanban.auditWarning(chainId, evidence, 'system');
    }
  });
  // HTTP 确认动作调用此 handler；自动链路只进入 awaiting 状态，不触发 Git 写操作。
  provider.onMergeConfirmed = async (chainId) => {
    try {
      const result = await mergeDAfterReview(kanban, chainId, storageDir);
      logToFile(logFile, '[merge-gate] chain=' + chainId + ' result=' + result);
      return result;
    } catch (error) {
      console.error('[dsh-swarm][debug] confirmed merge failed ' + chainId + ': ' + redactGitError(error));
      logToFile(logFile, '[merge-gate] error chain=' + chainId + ' ' + redactGitError(error));
      return 'failed';
    }
  };
  // W2/W3(w:kb) 完成 → 机械互链登记（清单页 ↔ 计划页 ↔ 结果页）。
  // syncKbLinks 内部对 wiki 读写全容错，失败不阻塞完成；钩子本身再包一层 try（防御未来改动抛错）。
  kanban.setOnTaskCompleted(async (taskId) => {
    try {
      const snap = await kanban.snapshot();
      await syncKbLinks(wiki, snap, taskId, () => configProvider.getEffective().wikiVault?.pagePrefix ?? 'projects/');
    } catch (err) {
      console.error('[dsh-swarm][debug] kb linkage failed task=' + taskId + ': ' + String(err));
    }
  });
  vOrch.onOrchChange = saveOrchs; // stall re-wake 路径绕过 EventWaker，orch 变化自行落盘
  waker.setWakeImpl(makeWakeImpl(vOrch.wakeV.bind(vOrch), logFile, saveOrchs));
  // Global role guards were registered before role preset installation in apply().
  // 独立评审工具全局注册：ocr_review + wiki 三原语（wiki_write 会话级收紧由上 guard 完成）。
  registerStandaloneReviewerTools(ctx, configProvider);
  // bash 大输出落盘（按工具名限定，不影响其他工具结果）。
  registerBashResultOffload(ctx);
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
      // 启动只重扫等待人工确认的链；不修补旧 completed 链，也不自动执行 merge。
      const awaitingMerge = await reconcilePendingMerges(kanban, snap, storageDir, logFile);
      if (awaitingMerge.length > 0) {
        logToFile(logFile, '[merge-reconcile] awaiting human confirmation: ' + awaitingMerge.join(','));
      }
    } catch (err) { logToFile(logFile, '[orch-reconcile] failed: ' + String(err)); }
  })();
}
