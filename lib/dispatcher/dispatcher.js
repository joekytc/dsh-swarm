import { readFileSync, writeFileSync } from 'node:fs';
import { EventWaker } from './event-waker.js';
import { Watchdog } from './watchdog.js';
import { ChainStallWatchdog } from './stall-watchdog.js';
import { logToFile } from './dispatcher-log.js';
import { reconcileOrphanRunningTasks, withTaskOwnership } from './reconcile.js';
import { verificationDeliveryDue } from './verification-delivery.js';
import { readBoardSnapshotAsync } from '../domain/kanban-service.js';
import { isReplacedTask } from '../domain/task-parents.js';
import { signedFailureFact } from '../domain/failure-write.js';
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
function isCursorSeq(value) {
    return Number.isSafeInteger(value) && value >= -1;
}
/** Load the per-chain cursors; legacy files with only lastSeq seed existing chains. */
function loadCursorState(stateFile) {
    const chainSeq = new Map();
    try {
        const raw = JSON.parse(readFileSync(stateFile, 'utf8'));
        if (raw.chainSeq && typeof raw.chainSeq === 'object' && !Array.isArray(raw.chainSeq)) {
            for (const [chainId, value] of Object.entries(raw.chainSeq)) {
                if (chainId && isCursorSeq(value))
                    chainSeq.set(chainId, value);
            }
        }
        return { lastSeq: isCursorSeq(raw.lastSeq) ? raw.lastSeq : null, chainSeq };
    }
    catch {
        return { lastSeq: null, chainSeq };
    }
}
function saveCursorState(stateFile, chainSeq) {
    const entries = Object.fromEntries([...chainSeq.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    const lastSeq = [...chainSeq.values()].reduce((max, value) => Math.max(max, value), -1);
    const state = { lastSeq, chainSeq: entries };
    try {
        writeFileSync(stateFile, JSON.stringify(state));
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
 *  - Serialize snapshot scans, then isolate in-flight work by chain. */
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
    recoveryAfter = new Map();
    recoveryNoEffectChecks = new Map();
    chainCursors = new Map();
    cursorsLoaded = false;
    taskRuns = new Map();
    backgroundRuns = new Map();
    orphanReconciled = false; // 启动 reconcile 一次性闸：仅首轮 tick 执行孤儿收敛
    scanning = false;
    dispatching = new Set();
    checkingStalls = false;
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
    cursorOf(chainId) {
        return this.chainCursors.get(chainId) ?? -1;
    }
    maxCursor() {
        return [...this.chainCursors.values()].reduce((max, value) => Math.max(max, value), -1);
    }
    saveCursors() {
        saveCursorState(this.stateFile, this.chainCursors);
    }
    async ensureCursors(state) {
        if (this.cursorsLoaded)
            return;
        // 无状态文件（首次启动）时从 -1 起处理全部事件，避免跳过已存在的
        // chain/created / spec-card/approved 等可唤醒事件导致 V 永不建卡。
        // 重放安全：VOrchestrator.wakeV 的幂等（已有匹配卡则跳过）保证不重复建卡。
        const loaded = loadCursorState(this.stateFile);
        const legacy = loaded.lastSeq ?? -1;
        // 游标自愈：整链硬删除 purge 会清空/收缩事件流（保留 seq 空洞），随后新事件从低位
        // 重新计数；外部修复亦可能改写 seq。游标超前会把 spec-card/approved 等可唤醒事件永久
        // 跳过 → V 永不建卡（2026-09-02 实测事故）。游标超前即视为状态文件失效，回退
        // 全量重放；重复唤醒由 wakeV 幂等与 done 卡不可变兜底。
        const maxSeq = state.events.length > 0 ? state.events[state.events.length - 1].seq : -1;
        const maxLoaded = Math.max(legacy, ...[...loaded.chainSeq.values()]);
        if (maxLoaded > maxSeq) {
            logToFile(this.logFile, '[tick] cursor=' + maxLoaded + ' > maxSeq=' + maxSeq + ' (post-purge cursor skew) → rewind to -1 and replay');
        }
        else {
            this.chainCursors = new Map(loaded.chainSeq);
            // Legacy single-cursor state has no per-chain map. Seed existing chains with it;
            // newly-created chains start at -1 and consume their freshly appended events.
            if (this.chainCursors.size === 0 && loaded.lastSeq !== null && loaded.lastSeq >= 0) {
                for (const chainId of state.chains.keys())
                    this.chainCursors.set(chainId, loaded.lastSeq);
            }
            for (const chainId of [...this.chainCursors.keys()]) {
                if (!state.chains.has(chainId))
                    this.chainCursors.delete(chainId);
            }
        }
        this.cursorsLoaded = true;
        logToFile(this.logFile, '[tick] initial cursor=' + this.maxCursor());
    }
    async tick() {
        if (this.scanning || this.purgesInFlight)
            return;
        this.scanning = true;
        let scanning = true;
        const generation = this.purgeGeneration;
        try {
            const state = await readBoardSnapshotAsync(this.kanban);
            if (generation !== this.purgeGeneration)
                return;
            await this.ensureCursors(state);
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
            const pendingByChain = new Map();
            for (const ev of state.events) {
                const chainId = ev.chainId ?? '';
                if (ev.seq <= this.cursorOf(chainId))
                    continue;
                const pending = pendingByChain.get(chainId) ?? [];
                pending.push(ev);
                pendingByChain.set(chainId, pending);
            }
            const tasksByChain = new Map();
            for (const task of state.tasks.values()) {
                const tasks = tasksByChain.get(task.chainId) ?? [];
                tasks.push(task);
                tasksByChain.set(task.chainId, tasks);
            }
            const keys = new Set([...pendingByChain.keys(), ...tasksByChain.keys()]);
            // Reserve each chain before yielding the scan. A later tick may pick
            // up work for other chains without repeating an in-flight host action.
            this.scanning = scanning = false;
            const results = await Promise.allSettled([...keys].map(async (key) => {
                if (this.dispatching.has(key))
                    return;
                this.dispatching.add(key);
                let chainAdvanced = false;
                try {
                    let cursor = this.cursorOf(key);
                    for (const ev of pendingByChain.get(key) ?? []) {
                        if (ev.seq <= cursor)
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
                        cursor = ev.seq;
                        this.chainCursors.set(key, cursor);
                        chainAdvanced = true;
                        advanced = true;
                    }
                    await this.dispatchChain(state, tasksByChain.get(key) ?? [], generation);
                }
                finally {
                    if (chainAdvanced && generation === this.purgeGeneration)
                        this.saveCursors();
                    this.dispatching.delete(key);
                }
            }));
            if (advanced && generation === this.purgeGeneration)
                this.saveCursors();
            for (const result of results) {
                if (result.status === 'rejected')
                    logToFile(this.logFile, '[tick] chain dispatch failed: ' + String(result.reason));
            }
            if (generation !== this.purgeGeneration || this.checkingStalls)
                return;
            this.checkingStalls = true;
            try {
                await this.watchdog.tick();
                if (generation !== this.purgeGeneration)
                    return;
                const latest = await readBoardSnapshotAsync(this.kanban);
                if (generation === this.purgeGeneration)
                    await this.chainStallWatchdog.tick(latest);
            }
            finally {
                this.checkingStalls = false;
            }
        }
        catch (e) {
            console.error('[dsh-swarm][debug] tick error: ' + String(e));
            logToFile(this.logFile, '[tick] error: ' + String(e));
        }
        finally {
            if (scanning)
                this.scanning = false;
        }
    }
    async dispatchChain(state, tasks, generation) {
        if (this.autoRecover) {
            for (const task of tasks) {
                if (generation !== this.purgeGeneration)
                    return;
                const due = runtimeAutoRecoveryDue(state, task, Date.now());
                if (!due || Date.now() < (this.recoveryAfter.get(due.interruptionId) ?? 0))
                    continue;
                // Unknown outcomes stay fenced. Only an explicit no-effect response
                // allows another inventory check, using the adopted retry cadence.
                this.recoveryAfter.set(due.interruptionId, Infinity);
                try {
                    const result = await this.autoRecover({ taskId: task.id, chainId: task.chainId, interruptionId: due.interruptionId });
                    if (result === 'not-attempted') {
                        const policy = state.runtime.adoptedChains.get(task.chainId);
                        const checks = (this.recoveryNoEffectChecks.get(due.interruptionId) ?? 0) + 1;
                        this.recoveryNoEffectChecks.set(due.interruptionId, checks);
                        if (checks < Math.max(1, policy.maxAttemptsPerRound)) {
                            const delays = policy.retryDelaysMs;
                            const delay = delays[due.autoCount + checks] ?? delays.at(-1) ?? 0;
                            this.recoveryAfter.set(due.interruptionId, Date.now() + delay);
                        }
                        else {
                            logToFile(this.logFile, `[auto-recovery] task=${task.id} interruption=${due.interruptionId} inventory unavailable after ${checks} checks; left for host reconciliation`);
                        }
                    }
                    logToFile(this.logFile, `[auto-recovery] task=${task.id} interruption=${due.interruptionId} outcome=${result ?? 'returned'}`);
                }
                catch (error) {
                    logToFile(this.logFile, `[auto-recovery] task=${task.id} interruption=${due.interruptionId} failed: ${String(error)}`);
                }
            }
        }
        if (this.deliverVerification) {
            for (const task of tasks) {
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
        for (const t of tasks) {
            if (generation !== this.purgeGeneration)
                return;
            if (!parentsDone(t, state))
                continue;
            if (t.status === 'failed' && state.chains.get(t.chainId)?.executionContractVersion === 2
                && consecutiveInfraFailures(t.id, state.events) >= this.maxRetries) {
                await this.kanban.blockTask(t.id, 'infra-retry-exhausted: max infrastructure retries', 'system', {
                    fact: signedFailureFact('real-quality-failure', 'infra-retry-exhausted', 'infra-retry-exhausted: max infrastructure retries', 'Review the repeated infrastructure failures and decide whether to grant a finite recovery window or stop.'),
                });
                continue;
            }
            if (t.status === 'ready' || t.status === 'todo') {
                const chain = state.chains.get(t.chainId);
                if (chain?.executionContractVersion === 2 && chain.status === 'executing')
                    this.launchTaskRun(t.id, () => this.runV2Task(t.id, generation), t.chainId);
                // A non-V2 chain is archived/read-only: its cards stay visible and
                // replayable, but no new work starts on them. This is the single
                // dispatch gate that makes "V2-only" true without deleting history.
                else
                    continue;
            }
            else if (t.status === 'failed' && t.attempts < this.maxRetries) {
                // failed 重派——AgentRunner 内 claim→running + resume 同一会话
                // Only V2 chains dispatch; a legacy `failed` card stays as history.
                const failedChain = state.chains.get(t.chainId);
                if (failedChain?.executionContractVersion === 2 && failedChain.status === 'executing') {
                    this.launchTaskRun(t.id, async () => {
                        if (generation !== this.purgeGeneration)
                            return;
                        await this.runner.runTask(t.id);
                    }, t.chainId);
                }
            }
            else if (t.status === 'failed') {
                // attempts≥maxRetries 熔断 blocked(gave_up)，人工介入
                const expiredChain = state.chains.get(t.chainId);
                if (expiredChain?.executionContractVersion === 2 && expiredChain.status === 'executing') {
                    await this.kanban.blockTask(t.id, 'gave_up: max retries', 'system', {
                        fact: signedFailureFact('real-quality-failure', 'retry-exhausted', 'gave_up: max retries', 'Review the exhausted retry budget and decide whether to grant a finite recovery window or stop.'),
                    });
                }
            }
        }
    }
    /** V2 task execution is scheduled only from a persisted round and reserved identity. */
    launchTaskRun(taskId, run, chainId) {
        if (this.taskRuns.has(taskId))
            return;
        const running = Promise.resolve().then(run)
            .catch(error => logToFile(this.logFile, '[task-run] task=' + taskId + ' failed: ' + String(error)))
            .finally(() => { if (this.taskRuns.get(taskId) === running)
            this.taskRuns.delete(taskId); });
        this.taskRuns.set(taskId, running);
        this.trackRun(chainId, running);
    }
    /** Track a background operation so callers can wait for its settlement. */
    trackRun(chainId, operation) {
        let tracked;
        tracked = operation.then(() => undefined, () => undefined).finally(() => {
            const owned = this.backgroundRuns.get(chainId);
            const index = owned?.indexOf(tracked) ?? -1;
            if (owned && index >= 0)
                owned.splice(index, 1);
            if (owned?.length === 0)
                this.backgroundRuns.delete(chainId);
        });
        const owned = this.backgroundRuns.get(chainId) ?? [];
        owned.push(tracked);
        this.backgroundRuns.set(chainId, owned);
    }
    /** Wait for background task runs launched by this dispatcher to settle. */
    async settled(chainId) {
        while (true) {
            const operations = chainId === undefined
                ? [...this.backgroundRuns.values()].flat()
                : [...(this.backgroundRuns.get(chainId) ?? [])];
            if (operations.length === 0)
                return;
            await Promise.all(operations);
        }
    }
    async runV2Task(taskId, generation) {
        return withTaskOwnership(this.logFile, taskId, () => this.runOwnedTask(taskId, generation));
    }
    async runOwnedTask(taskId, generation) {
        let state = await readBoardSnapshotAsync(this.kanban);
        if (generation !== this.purgeGeneration)
            return;
        const task = state.tasks.get(taskId);
        if (!task || (task.status !== 'todo' && task.status !== 'ready'))
            return;
        if (state.chains.get(task.chainId)?.status !== 'executing')
            return;
        const target = { kind: 'task', chainId: task.chainId, taskId };
        const key = runtimeTargetKey(target);
        let current = state.runtime.currentByTarget.get(key);
        if (!current) {
            await this.kanban.openRuntimeRound(target);
            state = await readBoardSnapshotAsync(this.kanban);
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
            const state = await readBoardSnapshotAsync(this.kanban);
            await this.ensureCursors(state);
            const maxSeq = state.events.length > 0 ? state.events[state.events.length - 1].seq : -1;
            for (const [chainId, cursor] of [...this.chainCursors.entries()]) {
                if (!state.chains.has(chainId))
                    this.chainCursors.delete(chainId);
                else if (cursor > maxSeq)
                    this.chainCursors.set(chainId, maxSeq);
            }
            this.saveCursors();
            logToFile(this.logFile, '[onPurge] cursor clamped to ' + this.maxCursor() + ' (maxSeq=' + maxSeq + ')');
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
