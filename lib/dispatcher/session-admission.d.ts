/** Synchronous lifecycle observation; observers must not modify admission files. */
export interface AdmissionObservation {
    phase: 'before-reclaim' | 'after-reclaim' | 'choosing' | 'ticket-selected';
    taskId: string;
    token: string;
}
export type AdmissionObserver = (event: AdmissionObservation) => void;
export interface CreationAdmission {
    /** 占位是否由本次调用取得。false 表示未取得。 */
    readonly acquired: boolean;
    /** 占位文件路径（即使未取得也返回，便于日志定位）。 */
    readonly path: string;
    /**
     * 未取得的原因：
     * - `busy`：另一个实例确实持有占位（正常竞争）。
     * - `unsupported`：存储文件系统不支持本设计所需的硬链接（无法保证跨实例唯一性）。
     * - `error`：其它 I/O 故障。
     * `busy` 与 `unsupported` 必须区分：前者是正常并发跳过，后者是环境缺陷，
     * 静默当成 busy 会让任务被无限跳过且日志误导。
     */
    readonly reason: 'busy' | 'unsupported' | 'error';
    /** 释放占位；未取得时是空操作。 */
    release(): void;
    /**
     * 刷新占位的时间戳（心跳）。角色会话创建可能耗时数分钟（模型拉起、preset 安装），
     * 若不刷新，占位会被误判为陈旧并被另一实例回收 —— 那等于放行第二个创建者。
     */
    heartbeat(): void;
    /**
     * 复核占位是否仍归本持有者。
     *
     * 陈旧回收只把**占位路径**易主，无法通知旧持有者（它手里的准入对象仍然「有效」）。
     * 持有者必须在真正使用准入（`agents.create`）之前复核一次：占位已被回收并易主时
     * 返回 false，调用方据此放弃创建 —— 否则两个实例会同时为同一张卡创建会话。
     */
    verify(): boolean;
}
/** 占位目录：storageDir/session-admission/。 */
export declare function admissionDir(storageDir: string): string;
/**
 * inode 身份是否稳定可用。
 *
 * inode 为 0 表示该文件系统不提供稳定的 inode 身份（部分网络/FUSE 挂载）。
 * 此时无法区分「占位仍是自己那份」与「已被易主」→ 必须视为身份不可用，
 * 绝不能把两个不同文件判成同一 inode。
 */
export declare function hasStableIdentity(stat: {
    ino: number;
}): boolean;
type RepairDisposition = 'broken-json' | 'invalid-owner' | 'invalid-number' | 'unknown-forced' | 'dead';
export interface AdmissionRepairOptions {
    /** Identity recorded in the persistent audit entry. */
    actor: string;
    /** Required human-readable evidence or rationale for removing an owner-less artifact. */
    reason: string;
    /** Required only when death or a stable external ownership fact cannot be proven. */
    force?: boolean;
    staleAfterMs?: number;
}
export interface AdmissionRepairResult {
    repaired: boolean;
    taskId: string;
    tokens: string[];
    reason: 'repaired' | 'confirmation-required' | 'not-found' | 'fresh-public-lock' | 'unsafe-evidence';
    disposition?: RepairDisposition;
    deathProof?: boolean;
    auditPath?: string;
    /** Admission artifacts that remain when a repair cannot safely finish. */
    remaining?: string[];
}
/**
 * Explicit, audited recovery for unusable admission-ticket artifacts.
 *
 * Broken tickets may be removed without force only when their matching public
 * lock is stale. A missing public lock leaves the ticket as the sole residual
 * artifact; it may be removed when its owner is proven dead, or explicitly
 * forced by a human. A ticket whose owner probe is unavailable must also be
 * forced, and the audit records that no death proof was obtained. Unknown
 * records remain fail-closed during normal acquisition.
 */
export declare function repairAdmission(storageDir: string, taskId: string, opts: AdmissionRepairOptions): AdmissionRepairResult;
/**
 * 尝试为 taskId 取得创建准入占位。
 *
 * @param storageDir 本插件的存储根（`config.storageDir` 展开后的绝对路径）。
 * @param taskId 任务 id；占位文件名由它派生。
 * @param staleAfterMs 陈旧占位回收阈值。
 * @param reclaimDeadOwnerImmediately Only proven-dead valid owners bypass the age gate;
 *   malformed or unverifiable artifacts still require staleAfterMs before quarantine.
 */
export declare function acquireCreationAdmission(storageDir: string, taskId: string, staleAfterMs?: number, observe?: AdmissionObserver, reclaimDeadOwnerImmediately?: boolean): CreationAdmission;
/** 占位文件是否仍然存在（诊断用）。 */
export declare function admissionExists(storageDir: string, taskId: string): boolean;
/** 读取占位内容（诊断用）。 */
export declare function admissionToken(storageDir: string, taskId: string): string | undefined;
/** Remove old orphan owner records only after proving that their process died. */
export declare function purgeAdmissionLeftovers(storageDir: string, staleAfterMs?: number): number;
export {};
