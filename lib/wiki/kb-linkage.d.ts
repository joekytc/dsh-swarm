import type { BoardState, Task } from '../domain/types.js';
/** kb-linkage 所需最小 wiki 面（WikiVaultClient / LocalWikiClient 均满足，双模式客户端注入）。 */
type KbWikiClient = {
    read(pagePath: string): Promise<{
        rawMd: string;
    }>;
    write(pagePath: string, content: string): Promise<unknown>;
};
/**
 * 清单页路径：规格卡 kind:'kb' 附件（remote 用 projects/ 前缀，local 用 wiki/ 命名空间）。
 * 临时目录兜底路径不是 KB 页，跳过。
 */
export declare function resolveChecklistLinkPath(state: BoardState, task: Task, pagePrefix?: string | (() => string)): string | null;
export type KbLinkageResult = {
    result: 'success';
    written: number;
    existing: number;
    skipped: number;
} | {
    result: 'failed';
    written: number;
    existing: number;
    skipped: number;
    error: string;
} | {
    result: 'unknown';
    written: number;
    existing: number;
    skipped: number;
    error: string;
};
/**
 * 页内写回清单页链接（幂等）。发布路径在写入前调用，使回执摘要覆盖最终正文。
 */
export declare function withChecklistBackLink(content: string, checklistPath: string): string;
/**
 * 去掉尾部「关联文档」区块，返回区块之前的正文；正文没有该区块时返回 null。
 * 用于把被互链钩子改写的发布页还原成回执正文（还原结果必须再经摘要证明）。
 */
export declare function stripLinkedBlock(content: string): string | null;
/**
 * 机械互链登记：链上 w:kb 任务完成时调用。
 * - 清单页：追加/更新「关联文档」区块，列出链上全部已 done 的 W2/W3 页。
 * - 当前页：写回清单页链接（清单 ref 来自规格卡 kind:'kb' 附件）。
 * 幂等（containsLine / 区块就地替换）；任何 wiki 读/写失败均静默跳过，不抛错。
 */
export declare function syncKbLinks(wiki: KbWikiClient, state: BoardState, taskId: string, pagePrefix?: string | (() => string)): Promise<KbLinkageResult>;
export {};
