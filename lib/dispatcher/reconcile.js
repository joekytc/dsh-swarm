import { logToFile } from './dispatcher-log.js';
import { dirname, join } from 'node:path';
import { acquireCreationAdmission } from './session-admission.js';
import { readBoardSnapshot } from '../domain/kanban-service.js';
import { randomUUID } from 'node:crypto';
import { runtimeTargetKey } from '../domain/runtime-execution.js';
export async function withTaskOwnership(logFile, taskId, operation) {
    // Only a proven-dead owner bypasses the age gate; malformed artifacts retain their stale grace.
    const owner = acquireCreationAdmission(join(dirname(logFile), 'task-runs'), taskId, undefined, undefined, true);
    if (!owner.acquired) {
        if (owner.reason !== 'busy')
            logToFile(logFile, '[task-owner] task=' + taskId + ' ownership unavailable: ' + owner.reason + '; check shared storage and session admission before retry');
        return;
    }
    try {
        if (owner.verify())
            await operation();
    }
    finally {
        owner.release();
    }
}
/** 启动 reconcile：剔除事件流中已不存在的链的编排 entry（历史残留/外部 purge）。
 *  原地删除并返回被移除的 chainId 列表（调用方负责持久化与日志）。 */
export function reconcileOrchestrations(orch, chains) {
    const removed = [...orch.keys()].filter((k) => !chains.has(k));
    for (const k of removed)
        orch.delete(k);
    return removed;
}
/** 启动补扫候选：快照中全部 executing 状态链（2026-09-21 重启吞编排轮事故）。
 *  EventWaker 纯事件驱动，历史 wakeable 事件（如 PT completed）被重启游标越过即永不重放；
 *  启动时按链状态补唤醒，与 EventWaker 的实时驱动互补。 */
export function collectExecutingChains(snap) {
    const out = [];
    for (const [chainId, chain] of snap.chains) {
        if (chain.status === 'executing')
            out.push(chainId);
    }
    return out;
}
/** Await startup re-wakes so reconciliation reports only after every executing chain was attempted. */
export async function startupRewakeExecutingChains(snap, wakeV, log) {
    await Promise.all(collectExecutingChains(snap).map(async (chainId) => {
        log('[startup-rewake] executing chain=' + chainId);
        try {
            await wakeV(chainId);
        }
        catch (error) {
            log('[startup-rewake] failed chain=' + chainId + ' ' + String(error));
        }
    }));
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
export async function reconcileOrphanRunningTasks(kanban, tasks, logFile, agents) {
    const orphans = [...tasks].filter((t) => t.status === 'running');
    const agentsSvc = agents;
    const handled = [];
    for (const t of orphans) {
        const live = typeof agentsSvc?.get === 'function' ? agentsSvc.get(t.sessionId || 'kbn-' + t.id) : undefined;
        if (live) {
            // 宿主注册表命中 → 会话仍 live（热重载世界），本进程真在跑，跳过不收敛
            logToFile(logFile, '[orphan-reconcile] skip live session task=' + t.id + ' (host reload, session alive)');
            continue;
        }
        const state = readBoardSnapshot(kanban);
        const adoptedV2 = state.chains.get(t.chainId)?.executionContractVersion === 2 && state.runtime.adoptedChains.has(t.chainId);
        try {
            if (adoptedV2) {
                await withTaskOwnership(logFile, t.id, async () => {
                    const latest = await kanban.snapshot();
                    const task = latest.tasks.get(t.id);
                    if (task?.status !== 'running' || task.sessionId !== t.sessionId
                        || agentsSvc?.get?.(task.sessionId))
                        return;
                    const target = { kind: 'task', chainId: t.chainId, taskId: t.id };
                    const key = runtimeTargetKey(target);
                    const current = latest.runtime.currentByTarget.get(key);
                    if (current?.interruptionId || current?.attemptId !== state.runtime.currentByTarget.get(key)?.attemptId)
                        return;
                    const identity = current?.attemptId ? [...latest.runtime.attempts.values()].find(attempt => attempt.identity.attemptId === current.attemptId && attempt.identity.roundId === current.roundId
                        && runtimeTargetKey(attempt.identity.target) === key)?.identity ?? null : null;
                    if (current?.attemptId && !identity)
                        return;
                    await kanban.interruptRuntime(identity, {
                        id: randomUUID(), identity, target, code: 'host-interrupted', category: 'environment-unavailable',
                        source: 'host', confidence: 'verified', detail: 'runner-interrupted: no active runner owns this task; reconcile host activity before continuing.', evidenceRefs: [],
                    });
                    handled.push(t.id);
                });
                continue;
            }
            await kanban.comment(t.id, '[runner-interrupted] dsh 重启中断会话，置为阻塞以便重派续跑（进度保留，重派将 resume 同会话）', 'system');
        }
        catch (err) {
            // comment 无状态语义且恒放行，失败仅可能是存储层异常——记日志后仍继续 block
            logToFile(logFile, '[orphan-reconcile] comment failed task=' + t.id + ': ' + String(err));
        }
        if (adoptedV2)
            continue;
        try {
            await kanban.blockTask(t.id, 'runner-interrupted: 进程重启，会话中断', 'system');
            handled.push(t.id);
        }
        catch (err) {
            // 防御：状态机拒绝（卡恰被并发流转/已收敛）→ 记日志跳过，不抛
            logToFile(logFile, '[orphan-reconcile] block failed task=' + t.id + ': ' + String(err));
        }
    }
    if (handled.length > 0) {
        logToFile(logFile, '[orphan-reconcile] reconciled orphan running tasks: ' + handled.join(','));
    }
    return handled;
}
