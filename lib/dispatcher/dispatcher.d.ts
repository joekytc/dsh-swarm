import { EventWaker } from './event-waker.js';
import { Watchdog } from './watchdog.js';
import { type KanbanService } from '../domain/kanban-service.js';
import { type RuntimeIdentity } from '../domain/runtime-execution.js';
export interface DispatcherDeps {
    kanban: KanbanService;
    runner: {
        runTask(taskId: string, runtimeIdentity?: RuntimeIdentity): Promise<void>;
    };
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
        orchestrationOf(chainId: string): {
            phase: string;
        } | null;
        isWakeInFlight(chainId: string): boolean;
        wake(chainId: string): Promise<void>;
    };
    /** Continue one persisted system-managed interruption through verified host quiescence. */
    autoRecover?: (input: {
        taskId: string;
        chainId: string;
        interruptionId: string;
    }) => Promise<void | 'not-attempted' | 'declined'>;
    /** Deliver one finished verification result to the card that asked for it. */
    deliverVerification?: (input: {
        taskId: string;
        chainId: string;
    }) => Promise<void>;
}
/** 调度器：事件唤醒 V（逐阶段建卡）+ 每任务一次性角色 agent + 心跳看门狗。
 *  - failed 且 attempts<maxRetries 的任务重派（claim→running，AgentRunner resume 同一会话）；
 *        attempts≥maxRetries 熔断 blocked(gave_up)。
 *  - lastSeq 持久化，重启后仅唤醒 lastSeq 之后的事件。
 *  - Serialize snapshot scans, then isolate in-flight work by chain. */
export declare class Dispatcher {
    private readonly kanban;
    private readonly runner;
    private readonly waker;
    private readonly watchdog;
    private readonly maxRetries;
    private readonly stateFile;
    private readonly logFile;
    private readonly agents;
    private readonly chainStallWatchdog;
    private readonly autoRecover?;
    private readonly deliverVerification?;
    private readonly recoveryAfter;
    private readonly recoveryNoEffectChecks;
    private chainCursors;
    private cursorsLoaded;
    private taskRuns;
    private backgroundRuns;
    private orphanReconciled;
    private scanning;
    private readonly dispatching;
    private checkingStalls;
    private purgeGeneration;
    private purgesInFlight;
    private timer;
    constructor(deps: DispatcherDeps);
    private cursorOf;
    private maxCursor;
    private saveCursors;
    private ensureCursors;
    tick(): Promise<void>;
    private dispatchChain;
    /** V2 task execution is scheduled only from a persisted round and reserved identity. */
    private launchTaskRun;
    /** Track a background operation so callers can wait for its settlement. */
    private trackRun;
    /** Wait for background task runs launched by this dispatcher to settle. */
    settled(chainId?: string): Promise<void>;
    private runV2Task;
    private runOwnedTask;
    start(intervalMs: number): void;
    /** Clamp the scanned cursor after a purge without skipping surviving events. */
    onPurge(): Promise<void>;
    stop(): void;
}
