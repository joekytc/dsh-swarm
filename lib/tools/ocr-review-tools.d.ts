import { type GetToolCaller } from './tool-caller.js';
/** ocr_review 工具：把 ocr CLI 三子命令（preview/rule/managed）封装为 cordis 工具，DT 评审角色工具面注册。
 * 依赖全注入可换 fake（tests），缺省用 ocr-cli 真实现。 */
import { type ToolDefinition as ToolDef } from '@deepseek-ai/dsh-tools';
import { managedProviderReady, probeOcr, runOcr } from '../services/ocr-cli.js';
/** 可注入时钟：并发锁 TTL 与看门狗测试不真实等待。 */
export interface OcrToolClock {
    now(): number;
    setInterval(fn: () => void, ms: number): unknown;
    clearInterval(handle: unknown): void;
}
interface OcrLockEntry {
    startedAt: number;
    token: number;
}
export interface OcrProgressEvent {
    type: 'tool/progress';
    tool: 'ocr_review';
    sub: string;
    repo: string;
    elapsedMs: number;
    filesRead: number;
    requests: number;
    bytes: number;
}
/** 构造 ocr_review 工具定义（defineTool 返回形态，与 kanban-tools 一致）。
 *  deps.cwd = bound primary delivery worktree（DT）或测试显式目录；生产由角色装配
 *  从父 D anchor 解析。优先级：repo 参数 → deps.cwd → 会话 header.cwd；绝不回退插件进程 cwd。 */
export declare function buildOcrReviewTool(deps: {
    runOcrFn?: typeof runOcr;
    probeFn?: typeof probeOcr;
    managedReadyFn?: typeof managedProviderReady;
    cwd?: () => string;
    deliveryRange?: (repo: string) => {
        from: string;
        to: string;
    } | undefined;
    getCaller?: GetToolCaller;
    clock?: OcrToolClock;
    locks?: Map<string, OcrLockEntry>;
    lockTtlMs?: number;
    watchdogMs?: number;
    emitProgress?: (event: OcrProgressEvent) => void;
    commentTask?: (taskId: string, body: string) => Promise<void>;
    /** 能力快照的任务期 ocr.mode；undefined = 旧链，按 managed 处理。 */
    ocrMode?: (taskId?: string) => 'managed' | 'degraded' | undefined | Promise<'managed' | 'degraded' | undefined>;
}): ToolDef;
export {};
