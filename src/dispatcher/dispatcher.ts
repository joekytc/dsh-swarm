import type { Context } from '@deepseek-ai/cordis';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ConfigProvider } from '../services/config-provider.js';
import { KanbanProvider } from '../services/kanban-provider.js';
import { WikiVaultClient } from '../wiki/wiki-vault-client.js';
import { LocalWikiClient } from '../wiki/local-kb-client.js';
import { ensureLocalKbRoot } from '../wiki/local-kb.js';
import { EventWaker } from './event-waker.js';
import { VOrchestrator, type ChainOrchestration } from './v-orchestrator.js';
import { AgentRunner } from './agent-runner.js';
import { Watchdog } from './watchdog.js';
import { ChainAuditor } from './chain-auditor.js';
import { sessionPresetOf } from './session-preset.js';
import { mergeDAfterReview, reconcilePendingMerges } from './merge-gate.js';
import { buildSubagentTreeGuard, buildSwarmSessionGuard, buildStandaloneDtGuard, registerStandaloneReviewerTools } from '../roles/toolsets.js';
import { syncKbLinks } from '../wiki/kb-linkage.js';
import type { KanbanService } from '../domain/kanban-service.js';
import type { BoardState, KanbanEvent, Task } from '../domain/types.js';

export interface AgentModelOptions {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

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

function parentsDone(task: Task, state: { tasks: Map<string, { status: string }> }): boolean {
  return task.parents.every((pid) => {
    const parent = state.tasks.get(pid);
    return parent !== undefined && (parent.status === 'done' || parent.status === 'archived');
  });
}

export interface DispatcherDeps {
  kanban: KanbanService;
  runner: { runTask(taskId: string): Promise<void> };
  waker: EventWaker;
  watchdog: Watchdog;
  maxRetries: number;
  /** lastSeq 持久化文件（与事件日志同目录）。 */
  stateFile: string;
  /** 调度器运行日志文件（storageDir/dispatcher.log）。 */
  logFile: string;
  /** 宿主 agents 注册表（ctx.get('agents')）——启动 reconcile 判别 kbn-<taskId>
   *  会话是否仍 live（插件热重载豁免）；缺省/无 get 方法时按原行为收敛（保守）。 */
  agents?: unknown;
  /** 防线①：链级停滞探针（生产传 VOrchestrator；测试传桩）。缺省=看门狗关闭（行为同旧）。 */
  stallProbe?: {
    orchestrationOf(chainId: string): { phase: string } | null;
    isWakeInFlight(chainId: string): boolean;
    wake(chainId: string): Promise<void>;
  };
}

/** 从状态文件恢复 lastSeq；无文件时回退到事件日志尾行（不重放旧事件重复唤醒 V）。 */
function loadLastSeq(stateFile: string): number | null {
  try {
    const raw = JSON.parse(readFileSync(stateFile, 'utf8')) as { lastSeq?: number };
    return typeof raw.lastSeq === 'number' ? raw.lastSeq : null;
  } catch {
    return null;
  }
}

function saveLastSeq(stateFile: string, lastSeq: number): void {
  try {
    writeFileSync(stateFile, JSON.stringify({ lastSeq }));
  } catch { /* 忽略写失败：事件日志仍是事实源 */ }
}

/** 把 [dsh-swarm] 关键事件追加到 storageDir/dispatcher.log，便于无控制台时观测调度器状态。 */
function logToFile(file: string, msg: string): void {
  try { writeFileSync(file, new Date().toISOString() + ' ' + msg + '\n', { flag: 'a' }); } catch { /* 忽略写失败 */ }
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

/** 单次异步操作加超时护栏——一个挂起的 V 编排会话不得卡死整个调度器 tick。 */
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout: ' + label)), ms)),
  ]);
}

/** 防线①：链级进度看门狗阈值。tick=2000ms × 45 ticks = 90s 无进展即重唤醒。 */
export const STALL_WATCHDOG_TICKS = 45;
/** 防线①：链级重唤醒上限（超限 [create-failed] + chain/blocked）。 */
export const STALL_WATCHDOG_REWAKE_LIMIT = 3;

/** 调度器：事件唤醒 V（逐阶段建卡）+ 每任务一次性角色 agent + 心跳看门狗。
 *  - failed 且 attempts<maxRetries 的任务重派（claim→running，AgentRunner resume 同一会话）；
 *        attempts≥maxRetries 熔断 blocked(gave_up)。
 *  - lastSeq 持久化，重启后仅唤醒 lastSeq 之后的事件。
 *  - inFlight 互斥，防止慢 tick 与下一轮并发重复派发同一任务。 */
export class Dispatcher {
  private readonly kanban: KanbanService;
  private readonly runner: { runTask(taskId: string): Promise<void> };
  private readonly waker: EventWaker;
  private readonly watchdog: Watchdog;
  private readonly maxRetries: number;
  private readonly stateFile: string;
  private readonly logFile: string;
  private readonly agents: unknown; // 宿主 agents 注册表（热重载豁免判据）
  private readonly stallProbe: DispatcherDeps['stallProbe'];
  private lastSeq: number | null = null; // null=尚未加载（首轮 tick 从状态文件/事件日志尾行恢复）
  private orphanReconciled = false; // 启动 reconcile 一次性闸：仅首轮 tick 执行孤儿收敛
  private inFlight = false;
  private stallState = new Map<string, { ticks: number; rewakes: number; lastSeq: number }>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: DispatcherDeps) {
    this.kanban = deps.kanban;
    this.runner = deps.runner;
    this.waker = deps.waker;
    this.watchdog = deps.watchdog;
    this.maxRetries = deps.maxRetries;
    this.stateFile = deps.stateFile;
    this.logFile = deps.logFile;
    this.agents = deps.agents;
    this.stallProbe = deps.stallProbe;
  }

  private async ensureLastSeq(state: { events: KanbanEvent[] }): Promise<void> {
    if (this.lastSeq !== null) return;
    // 无状态文件（首次启动）时从 -1 起处理全部事件，避免跳过已存在的
    // chain/created / spec-card/approved 等可唤醒事件导致 V 永不建卡。
    // 重放安全：VOrchestrator.wakeV 的幂等（已有匹配卡则跳过）保证不重复建卡。
    let loaded = loadLastSeq(this.stateFile) ?? -1;
    // 游标自愈：整链硬删除 purge 会清空/收缩事件流（保留 seq 空洞），随后新事件从低位
    // 重新计数；外部修复亦可能改写 seq。游标超前会把 spec-card/approved 等可唤醒事件永久
    // 跳过 → V 永不建卡（2026-09-02 实测事故）。游标超前即视为状态文件失效，回退
    // 全量重放；重复唤醒由 wakeV 幂等与 done 卡不可变兜底。
    const maxSeq = state.events.length > 0 ? state.events[state.events.length - 1]!.seq : -1;
    if (loaded > maxSeq) {
      logToFile(this.logFile, '[tick] lastSeq=' + loaded + ' > maxSeq=' + maxSeq + ' (post-purge cursor skew) → rewind to -1 and replay');
      loaded = -1;
    }
    this.lastSeq = loaded;
    logToFile(this.logFile, '[tick] initial lastSeq=' + this.lastSeq);
  }

  async tick(): Promise<void> {
    if (this.inFlight) return; // 防重叠 tick 并发派发同一任务
    this.inFlight = true;
    try {
      const state = await this.kanban.snapshot();
      await this.ensureLastSeq(state);
      // 启动 reconcile：仅首轮执行，位置在游标自愈之后、正常事件消费之前——
      // 游标 rewind 可能全量重放旧事件，必须先把上次进程遗留的 running 孤儿卡收敛为 blocked，
      // 消除「进程重启 → whenIdle 协程死亡 → 卡 running 悬挂到看门狗 4h」的口子。
      if (!this.orphanReconciled) {
        this.orphanReconciled = true;
        await reconcileOrphanRunningTasks(this.kanban, state.tasks.values(), this.logFile, this.agents);
      }
      let advanced = false;
      for (const ev of state.events) {
        if (ev.seq > this.lastSeq!) {
          this.lastSeq = ev.seq;
          advanced = true;
          try {
            await withTimeout(this.waker.onEvent(ev), 60_000, 'wakeV ev=' + ev.seq + ' chain=' + ev.chainId);
          } catch (err) {
            logToFile(this.logFile, '[tick] wakeV failed ev=' + ev.seq + ' chain=' + ev.chainId + ': ' + String(err));
          }
        }
      }
      if (advanced) saveLastSeq(this.stateFile, this.lastSeq!);
      for (const t of state.tasks.values()) {
        if (!parentsDone(t, state)) continue;
        if (t.status === 'ready' || t.status === 'todo') {
          await this.runner.runTask(t.id);
        } else if (t.status === 'failed' && t.attempts < this.maxRetries) {
          // failed 重派——AgentRunner 内 claim→running + resume 同一会话
          await this.runner.runTask(t.id);
        } else if (t.status === 'failed') {
          // attempts≥maxRetries 熔断 blocked(gave_up)，人工介入
          await this.kanban.blockTask(t.id, 'gave_up: max retries', 'system');
        }
      }
      await this.watchdog.tick();
      await this.chainStallWatchdog(state);
    } catch (e) {
      console.error('[dsh-swarm][debug] tick error: ' + String(e));
      logToFile(this.logFile, '[tick] error: ' + String(e));
    } finally {
      this.inFlight = false;
    }
  }

  /** 防线①：链级进度看门狗（与 wakeVInner 内建 stall 互补，后者挂在 wakeVInner 内部，
   *  异常退出/挂起/未触发时失效——2026-09-04 mtmgp81q）。只看最终事实：
   *  executing 非 summary + 链上零非终态任务卡 + 无在途唤醒 + 本链无新看板事件，
   *  持续 STALL_WATCHDOG_TICKS 个 tick → 重唤醒（≤STALL_WATCHDOG_REWAKE_LIMIT 次）→
   *  仍停滞 → [create-failed] 评论（有锚点卡时）+ blockChain 终态（人工恢复=删链重跑）。 */
  private async chainStallWatchdog(state: BoardState): Promise<void> {
    if (!this.stallProbe) return;
    for (const chain of state.chains.values()) {
      if (chain.status !== 'executing') { this.stallState.delete(chain.id); continue; }
      const orch = this.stallProbe.orchestrationOf(chain.id);
      if (!orch || orch.phase === 'summary') { this.stallState.delete(chain.id); continue; }
      const seen = this.stallState.get(chain.id) ?? { ticks: 0, rewakes: 0, lastSeq: -1 };
      const set = () => this.stallState.set(chain.id, seen);
      // 本链最新事件 seq：有新事件 = 链有活动（任何 kind，含评论/心跳）。
      // 重置计数后不 continue：无新事件的首个观测 tick 即停滞计数起点（否则 45 tick 只累计 44，
      // 与 brief 测试「STALL_WATCHDOG_TICKS 个 tick → 重唤醒」差一拍——实测 2026-09-04）。
      let chainMaxSeq = -1;
      for (let i = state.events.length - 1; i >= 0; i--) {
        const e = state.events[i]!;
        if (e.chainId === chain.id) { chainMaxSeq = e.seq; break; }
      }
      if (chainMaxSeq > seen.lastSeq) { seen.lastSeq = chainMaxSeq; seen.ticks = 0; set(); }
      if (this.stallProbe.isWakeInFlight(chain.id)) { seen.ticks = 0; set(); continue; }
      const chainTasks = [...state.tasks.values()].filter((t) => t.chainId === chain.id);
      if (chainTasks.some((t) => t.status !== 'done' && t.status !== 'archived')) { seen.ticks = 0; set(); continue; }
      seen.ticks += 1;
      if (seen.ticks < STALL_WATCHDOG_TICKS) { set(); continue; }
      if (seen.rewakes < STALL_WATCHDOG_REWAKE_LIMIT) {
        seen.rewakes += 1;
        seen.ticks = 0;
        set();
        logToFile(this.logFile, `[stall-watchdog] zero-progress chain=${chain.id} phase=${orch.phase} → rewake ${seen.rewakes}/${STALL_WATCHDOG_REWAKE_LIMIT}`);
        this.stallProbe.wake(chain.id).catch((err) => logToFile(this.logFile, '[stall-watchdog] wake failed chain=' + chain.id + ': ' + String(err)));
        continue;
      }
      // 终态显形
      const anchor = chainTasks.at(-1);
      if (anchor) {
        const already = state.events.some((e) => e.taskId === anchor.id && e.kind === 'task/commented' && String(e.payload['body'] ?? '').startsWith('[create-failed]'));
        if (!already) {
          try {
            await this.kanban.comment(anchor.id, `[create-failed] 看门狗：链持续无进展且自动重唤醒 ${STALL_WATCHDOG_REWAKE_LIMIT} 次未建卡（phase=${orch.phase}），已置 blocked，请人工处理。`, 'system');
          } catch (err) { logToFile(this.logFile, '[stall-watchdog] comment failed chain=' + chain.id + ': ' + String(err)); }
        }
      }
      try {
        await this.kanban.blockChain(chain.id, `[stall-watchdog] phase=${orch.phase} 持续无进展，重唤醒 ${STALL_WATCHDOG_REWAKE_LIMIT} 次未建卡`);
      } catch (err) { logToFile(this.logFile, '[stall-watchdog] blockChain failed chain=' + chain.id + ': ' + String(err)); }
      logToFile(this.logFile, `[stall-watchdog] chain=${chain.id} → blocked`);
      this.stallState.delete(chain.id);
    }
  }

  start(intervalMs: number): void {
    this.stop();
    this.timer = setInterval(() => { void this.tick(); }, intervalMs);
  }

  /** 整链硬删除联动：purge 清空/收缩事件流（保留 seq 空洞），删链后新事件 seq 可能低于
   *  运行中实例内存游标，必须同步钳到当前 maxSeq，否则新建链的可唤醒事件被永久跳过——
   *  启动时自愈覆盖不了运行中删链场景（2026-09-02 残留审计结论）。 */
  async onPurge(): Promise<void> {
    const state = await this.kanban.snapshot();
    const maxSeq = state.events.length > 0 ? state.events[state.events.length - 1]!.seq : -1;
    this.lastSeq = maxSeq;
    saveLastSeq(this.stateFile, maxSeq);
    logToFile(this.logFile, '[onPurge] cursor synced to maxSeq=' + maxSeq);
  }

  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }
}

/** 调度层装配：事件唤醒 V（逐阶段建卡）+ 每任务一次性角色 agent + 心跳看门狗。
 *  仅在 agents 与 kanban 服务同时可用时由插件入口调用（不依赖可能已错过的 ready 事件）。
 *  收 ConfigProvider——storageDir 取启动时快照；wiki/模型链经 getEffective() 调用时热读取。 */
/** 启动 reconcile：剔除事件流中已不存在的链的编排 entry（历史残留/外部 purge）。
 *  原地删除并返回被移除的 chainId 列表（调用方负责持久化与日志）。 */
export function reconcileOrchestrations<T>(orch: Map<string, T>, chains: Set<string>): string[] {
  const removed = [...orch.keys()].filter((k) => !chains.has(k));
  for (const k of removed) orch.delete(k);
  return removed;
}

/** 启动补扫候选：快照中全部 executing 状态链（2026-09-21 重启吞编排轮事故）。
 *  EventWaker 纯事件驱动，历史 wakeable 事件（如 PT completed）被重启游标越过即永不重放；
 *  启动时按链状态补唤醒，与 EventWaker 的实时驱动互补。 */
export function collectExecutingChains(snap: { chains: Map<string, { status: string }> }): string[] {
  const out: string[] = [];
  for (const [chainId, chain] of snap.chains) {
    if (chain.status === 'executing') out.push(chainId);
  }
  return out;
}

/** 启动 reconcile：进程重启会杀死 runner 的 whenIdle 协程，上次遗留的 running 卡无人收尾，
 *  看门狗默认 4h（staleTimeoutSeconds=14400）才回收——重启后立即把 running 孤儿卡收敛为 blocked
 *  （system comment + blockTask），中断显形且可重派续跑（重派将 resume 同一会话，进度保留）。
 *  状态机注：TaskStatus 无独立 'claimed' 态——claimTask 发 task/claimed 事件后投影即为 running，
 *  扫描 running 即覆盖「claimed 未收尾」；todo/ready/triage 从未派发，done/blocked/failed/archived
 *  已有归属或终态（且 failed 的处置归重派/熔断管辖），均不动。
 *  热重载兼容，双重判据：收敛每张 running 卡前先查宿主 agents 注册表
 *  ctx.get('agents').get('kbn-<taskId>')（session id 构造同 AgentRunner.resumeOrReuse）。
 *  两个世界的分野：
 *  - 进程重启：agents 注册表随宿主进程消亡，新进程内 kbn-<taskId> 必然查不到（undefined）
 *    → 会话已死 → 全部收敛，语义与修复前一致；
 *  - 插件热重载：宿主进程未死，dsh 插件重载重跑 startDispatcherInner → orphanReconciled 闸复位，
 *    但宿主 agent 会话仍 live（注册表命中）→ 本进程真在跑，不是孤儿 → 跳过该卡，
 *    避免把合法 running 卡误收敛为 blocked。
 *  agents 服务缺失 / 无 get 方法（测试桩/异常宿主）→ 无法证明 live，按原行为收敛（保守）。
 *  调用位置必须在游标自愈（ensureLastSeq）之后、事件消费之前：游标 rewind 会全量重放旧事件，
 *  先收敛孤儿可保证本次 tick 消费的重放事件面对的是已收敛状态，且孤儿产生的 block 事件天然
 *  落在本轮快照之外（下一轮才被消费唤醒 V 走阻塞复核），不与启动重放交错。
 *  幂等：仅启动执行一次（调用方置闸）；对同一卡重复调用时状态机拒绝 running→blocked 之外的
 *  非法转换，comment/block 失败均 try/catch 记日志跳过不抛（单卡失败不阻断其余收敛）。 */
export async function reconcileOrphanRunningTasks(
  kanban: KanbanService,
  tasks: Iterable<Task>,
  logFile: string,
  agents?: unknown,
): Promise<string[]> {
  const orphans = [...tasks].filter((t) => t.status === 'running');
  const agentsSvc = agents as { get?(id: string): unknown } | undefined;
  const handled: string[] = [];
  for (const t of orphans) {
    const live = typeof agentsSvc?.get === 'function' ? agentsSvc.get('kbn-' + t.id) : undefined;
    if (live) {
      // 宿主注册表命中 → 会话仍 live（热重载世界），本进程真在跑，跳过不收敛
      logToFile(logFile, '[orphan-reconcile] skip live session task=' + t.id + ' (host reload, session alive)');
      continue;
    }
    try {
      await kanban.comment(t.id, '[runner-interrupted] dsh 重启中断会话，置为阻塞以便重派续跑（进度保留，重派将 resume 同会话）', 'system');
    } catch (err) {
      // comment 无状态语义且恒放行，失败仅可能是存储层异常——记日志后仍继续 block
      logToFile(logFile, '[orphan-reconcile] comment failed task=' + t.id + ': ' + String(err));
    }
    try {
      await kanban.blockTask(t.id, 'runner-interrupted: 进程重启，会话中断', 'system');
      handled.push(t.id);
    } catch (err) {
      // 防御：状态机拒绝（卡恰被并发流转/已收敛）→ 记日志跳过，不抛
      logToFile(logFile, '[orphan-reconcile] block failed task=' + t.id + ': ' + String(err));
    }
  }
  if (handled.length > 0) {
    logToFile(logFile, '[orphan-reconcile] reconciled orphan running tasks: ' + handled.join(','));
  }
  return handled;
}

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
 *  wiki 与模型链读点走 configProvider.getEffective() 热生效。 */
function startDispatcherInner(
  ctx: Context,
  configProvider: ConfigProvider,
  storageDir: string,
  logFile: string,
  provider: KanbanProvider,
  agents: unknown,
): void {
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
  const waker = new EventWaker(ctx, config);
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
  const runner = new AgentRunner(ctx, kanban, configProvider, wiki, defaultModel);
  provider.runner = runner; // HTTP retry 复用同一执行器（failed→claim→spawn/resume）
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
  (ctx as unknown as { on(name: string, fn: () => void): () => boolean }).on('dispose', () => { dispatcher.stop(); watchdog.stop(); vOrch.dispose(); });
  dispatcher.start(2000);
  watchdog.start(config.dispatcher.heartbeatIntervalSeconds * 1000);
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
