import { readFileSync, writeFileSync } from 'node:fs';
import { EventWaker } from './event-waker.js';
import { Watchdog } from './watchdog.js';
import { ChainStallWatchdog } from './stall-watchdog.js';
import { logToFile } from './dispatcher-log.js';
import { reconcileOrphanRunningTasks } from './reconcile.js';
import { verificationDeliveryDue } from './verification-delivery.js';
import { isReplacedTask } from '../domain/task-parents.js';
import { RuntimeRetryDeferred } from '../domain/runtime-projection.js';
import { runtimeAttemptKey, runtimeAutoRecoveryDue, runtimeTargetKey, } from '../domain/runtime-execution.js';
function parentsDone(task, state) {
    return task.parents.every((pid) => {
        const parent = state.tasks.get(pid);
        return parent !== undefined && !isReplacedTask(parent)
            && (parent.status === 'done' || parent.status === 'archived');
    });
}
function consecutiveInfraFailures(taskId, events) {
    let count = 0;
    for (let i = events.length - 1; i >= 0; i--) {
        const event = events[i];
        if (event.taskId !== taskId)
            continue;
        if (event.kind === 'task/unblocked' || event.kind === 'task/completed')
            break;
        if (event.kind === 'task/failed') {
            if (event.payload['infra'] !== true)
                break;
            count++;
        }
    }
    return count;
}
/** 从状态文件恢复 lastSeq；无文件时回退到事件日志尾行（不重放旧事件重复唤醒 V）。 */
function loadLastSeq(stateFile) {
    try {
        const raw = JSON.parse(readFileSync(stateFile, 'utf8'));
        return typeof raw.lastSeq === 'number' ? raw.lastSeq : null;
    }
    catch {
        return null;
    }
}
function saveLastSeq(stateFile, lastSeq) {
    try {
        writeFileSync(stateFile, JSON.stringify({ lastSeq }));
    }
    catch { /* 忽略写失败：事件日志仍是事实源 */ }
}
/** 单次异步操作加超时护栏——一个挂起的 V 编排会话不得卡死整个调度器 tick。 */
function withTimeout(p, ms, label) {
    return Promise.race([
        p,
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout: ' + label)), ms)),
    ]);
}
/** 调度器：事件唤醒 V（逐阶段建卡）+ 每任务一次性角色 agent + 心跳看门狗。
 *  - failed 且 attempts<maxRetries 的任务重派（claim→running，AgentRunner resume 同一会话）；
 *        attempts≥maxRetries 熔断 blocked(gave_up)。
 *  - lastSeq 持久化，重启后仅唤醒 lastSeq 之后的事件。
 *  - inFlight 互斥，防止慢 tick 与下一轮并发重复派发同一任务。 */
export class Dispatcher {
    kanban;
    runner;
    waker;
    watchdog;
    maxRetries;
    stateFile;
    logFile;
    agents; // 宿主 agents 注册表（热重载豁免判据）
    chainStallWatchdog;
    autoRecover;
    deliverVerification;
    autoRecoveryAttempted = new Set();
    lastSeq = null; // null=尚未加载（首轮 tick 从状态文件/事件日志尾行恢复）
    wakeResults = new Map();
    orphanReconciled = false; // 启动 reconcile 一次性闸：仅首轮 tick 执行孤儿收敛
    inFlight = false;
    purgeGeneration = 0;
    purgesInFlight = 0;
    timer = null;
    constructor(deps) {
        this.kanban = deps.kanban;
        this.runner = deps.runner;
        this.waker = deps.waker;
        this.watchdog = deps.watchdog;
        this.maxRetries = deps.maxRetries;
        this.stateFile = deps.stateFile;
        this.logFile = deps.logFile;
        this.agents = deps.agents;
        this.chainStallWatchdog = new ChainStallWatchdog({ kanban: deps.kanban, logFile: deps.logFile, stallProbe: deps.stallProbe });
        this.autoRecover = deps.autoRecover;
        this.deliverVerification = deps.deliverVerification;
    }
    async ensureLastSeq(state) {
        if (this.lastSeq !== null)
            return;
        // 无状态文件（首次启动）时从 -1 起处理全部事件，避免跳过已存在的
        // chain/created / spec-card/approved 等可唤醒事件导致 V 永不建卡。
        // 重放安全：VOrchestrator.wakeV 的幂等（已有匹配卡则跳过）保证不重复建卡。
        let loaded = loadLastSeq(this.stateFile) ?? -1;
        // 游标自愈：整链硬删除 purge 会清空/收缩事件流（保留 seq 空洞），随后新事件从低位
        // 重新计数；外部修复亦可能改写 seq。游标超前会把 spec-card/approved 等可唤醒事件永久
        // 跳过 → V 永不建卡（2026-09-02 实测事故）。游标超前即视为状态文件失效，回退
        // 全量重放；重复唤醒由 wakeV 幂等与 done 卡不可变兜底。
        const maxSeq = state.events.length > 0 ? state.events[state.events.length - 1].seq : -1;
        if (loaded > maxSeq) {
            logToFile(this.logFile, '[tick] lastSeq=' + loaded + ' > maxSeq=' + maxSeq + ' (post-purge cursor skew) → rewind to -1 and replay');
            loaded = -1;
        }
        this.lastSeq = loaded;
        logToFile(this.logFile, '[tick] initial lastSeq=' + this.lastSeq);
    }
    async tick() {
        if (this.inFlight || this.purgesInFlight)
            return; // 防重叠 tick 并发派发同一任务
        this.inFlight = true;
        const generation = this.purgeGeneration;
        try {
            const state = await this.kanban.snapshot();
            if (generation !== this.purgeGeneration)
                return;
            await this.ensureLastSeq(state);
            if (generation !== this.purgeGeneration) {
                return;
            }
            // 启动 reconcile：仅首轮执行，位置在游标自愈之后、正常事件消费之前——
            // 游标 rewind 可能全量重放旧事件，必须先把上次进程遗留的 running 孤儿卡收敛为 blocked，
            // 消除「进程重启 → whenIdle 协程死亡 → 卡 running 悬挂到看门狗 4h」的口子。
            if (!this.orphanReconciled) {
                this.orphanReconciled = true;
                await reconcileOrphanRunningTasks(this.kanban, [...state.tasks.values()].filter(task => state.chains.get(task.chainId)?.executionContractVersion === 2), this.logFile, this.agents);
            }
            if (generation !== this.purgeGeneration)
                return;
            let advanced = false;
            const chains = new Set();
            for (const ev of state.events) {
                if (ev.seq > this.lastSeq) {
                    chains.add(ev.chainId ?? '');
                }
            }
            const chainResults = await Promise.all([...chains].map(async (chainId) => {
                const key = chainId || '';
                const existing = this.wakeResults.get(key);
                if (existing)
                    return existing;
                const task = (async () => {
                    for (const ev of state.events) {
                        if (ev.seq <= this.lastSeq || (ev.chainId ?? '') !== chainId)
                            continue;
                        try {
                            if (!ev.chainId || state.chains.get(ev.chainId)?.executionContractVersion === 2) {
                                await withTimeout(this.waker.onEvent(ev), 60_000, 'wakeV ev=' + ev.seq + ' chain=' + ev.chainId);
                            }
                        }
                        catch (error) {
                            logToFile(this.logFile, '[tick] wakeV failed ev=' + ev.seq + ' chain=' + ev.chainId + ': ' + String(error));
                            if (ev.kind === 'acceptance/passed' || ev.kind === 'acceptance/failed')
                                break;
                        }
                        if (generation !== this.purgeGeneration)
                            return;
                        this.lastSeq = Math.max(this.lastSeq ?? -1, ev.seq);
                        advanced = true;
                    }
                })();
                this.wakeResults.set(key, task);
                try {
                    await task;
                }
                finally {
                    if (this.wakeResults.get(key) === task)
                        this.wakeResults.delete(key);
                }
            }));
            void chainResults;
            if (advanced)
                saveLastSeq(this.stateFile, this.lastSeq);
            if (this.autoRecover) {
                for (const task of state.tasks.values()) {
                    if (generation !== this.purgeGeneration)
                        return;
                    const due = runtimeAutoRecoveryDue(state, task, Date.now());
                    if (!due || this.autoRecoveryAttempted.has(due.interruptionId))
                        continue;
                    this.autoRecoveryAttempted.add(due.interruptionId);
                    try {
                        await this.autoRecover({ taskId: task.id, chainId: task.chainId, interruptionId: due.interruptionId });
                        logToFile(this.logFile, `[auto-recovery] task=${task.id} interruption=${due.interruptionId}`);
                    }
                    catch (error) {
                        logToFile(this.logFile, `[auto-recovery] task=${task.id} interruption=${due.interruptionId} failed: ${String(error)}`);
                    }
                }
            }
            if (this.deliverVerification) {
                for (const task of state.tasks.values()) {
                    if (generation !== this.purgeGeneration)
                        return;
                    const due = verificationDeliveryDue(state, task);
                    if (!due)
                        continue;
                    try {
                        await this.deliverVerification({ taskId: due.taskId, chainId: due.chainId });
                    }
                    catch (error) {
                        logToFile(this.logFile, `[verification-delivery] task=${due.taskId} failed: ${String(error)}`);
                    }
                }
            }
            for (const t of state.tasks.values()) {
                if (generation !== this.purgeGeneration)
                    return;
                if (!parentsDone(t, state))
                    continue;
                if (t.status === 'failed' && state.chains.get(t.chainId)?.executionContractVersion === 2
                    && consecutiveInfraFailures(t.id, state.events) >= this.maxRetries) {
                    await this.kanban.blockTask(t.id, 'infra-retry-exhausted: max infrastructure retries', 'system');
                    continue;
                }
                if (t.status === 'ready' || t.status === 'todo') {
                    const chain = state.chains.get(t.chainId);
                    if (chain?.executionContractVersion === 2)
                        await this.runV2Task(t.id, generation);
                    // A non-V2 chain is archived/read-only: its cards stay visible and
                    // replayable, but no new work starts on them. This is the single
                    // dispatch gate that makes "V2-only" true without deleting history.
                    else
                        continue;
                }
                else if (t.status === 'failed' && t.attempts < this.maxRetries) {
                    // failed 重派——AgentRunner 内 claim→running + resume 同一会话
                    // Only V2 chains dispatch; a legacy `failed` card stays as history.
                    if (state.chains.get(t.chainId)?.executionContractVersion === 2)
                        await this.runner.runTask(t.id);
                }
                else if (t.status === 'failed') {
                    // attempts≥maxRetries 熔断 blocked(gave_up)，人工介入
                    if (state.chains.get(t.chainId)?.executionContractVersion === 2) {
                        await this.kanban.blockTask(t.id, 'gave_up: max retries', 'system');
                    }
                }
            }
            if (generation !== this.purgeGeneration)
                return;
            await this.watchdog.tick();
            if (generation !== this.purgeGeneration)
                return;
            await this.chainStallWatchdog.tick(state);
        }
        catch (e) {
            console.error('[dsh-swarm][debug] tick error: ' + String(e));
            logToFile(this.logFile, '[tick] error: ' + String(e));
        }
        finally {
            this.inFlight = false;
        }
    }
    /** V2 task execution is scheduled only from a persisted round and reserved identity. */
    async runV2Task(taskId, generation) {
        let state = await this.kanban.snapshot();
        if (generation !== this.purgeGeneration)
            return;
        const task = state.tasks.get(taskId);
        if (!task || (task.status !== 'todo' && task.status !== 'ready'))
            return;
        const target = { kind: 'task', chainId: task.chainId, taskId };
        const key = runtimeTargetKey(target);
        let current = state.runtime.currentByTarget.get(key);
        if (!current) {
            await this.kanban.openRuntimeRound(target);
            state = await this.kanban.snapshot();
            if (generation !== this.purgeGeneration)
                return;
            current = state.runtime.currentByTarget.get(key);
        }
        if (!current || current.interruptionId)
            return;
        let identity;
        if (current.attemptId) {
            const attempt = [...state.runtime.attempts.values()].find(value => runtimeAttemptKey(value.identity) === runtimeAttemptKey({
                target, roundId: current.roundId, attemptId: current.attemptId, sessionId: task.sessionId,
            }));
            if (!attempt || attempt.status === 'settled') {
                logToFile(this.logFile, '[runtime-dispatch] task=' + taskId + ' retained: current attempt evidence is incomplete');
                return;
            }
            if (attempt.status === 'active')
                return; // running activity is reconciled by the runtime lifecycle path.
            identity = attempt.identity;
        }
        else {
            try {
                identity = await this.kanban.reserveRuntimeAttempt(target, current.roundId);
            }
            catch (error) {
                if (error instanceof RuntimeRetryDeferred)
                    return;
                throw error;
            }
        }
        if (generation !== this.purgeGeneration)
            return;
        await this.runner.runTask(taskId, identity);
    }
    start(intervalMs) {
        this.stop();
        this.timer = setInterval(() => { void this.tick(); }, intervalMs);
    }
    /** Clamp the scanned cursor after a purge without skipping surviving events. */
    async onPurge() {
        this.purgeGeneration++;
        this.purgesInFlight++;
        try {
            const state = await this.kanban.snapshot();
            const maxSeq = state.events.length > 0 ? state.events[state.events.length - 1].seq : -1;
            this.lastSeq = Math.min(this.lastSeq ?? loadLastSeq(this.stateFile) ?? -1, maxSeq);
            saveLastSeq(this.stateFile, this.lastSeq);
            logToFile(this.logFile, '[onPurge] cursor clamped to ' + this.lastSeq + ' (maxSeq=' + maxSeq + ')');
        }
        finally {
            this.purgesInFlight--;
        }
    }
    stop() {
        this.purgeGeneration++;
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }
}
