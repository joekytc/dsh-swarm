import type { WikiSearchResult } from './wiki-vault-client.js';
/** KB 客户端最小检索面（WikiVaultClient / LocalWikiClient 均满足）。 */
type WikiSearchClient = {
    search(q: string): Promise<WikiSearchResult[]>;
};
export type ChecklistSearchOutcome = {
    ok: true;
    paths: string[];
} | {
    ok: false;
    reason: 'timeout' | 'unavailable';
};
export declare function recallLearningIndex(wiki: WikiSearchClient, opts: {
    requirementName: string | null;
    workspaceDir: string | null;
    kbMode?: 'remote' | 'local';
}): Promise<WikiSearchResult[]>;
export declare function recallDocIndex(wiki: WikiSearchClient, opts: {
    requirementName: string | null;
    workspaceDir: string | null;
    kbMode?: 'remote' | 'local';
}): Promise<WikiSearchResult[]>;
export declare function recallMemoryIndex(wiki: WikiSearchClient, opts: {
    requirementName: string | null;
    workspaceDir: string | null;
    maxEntries: number;
    kbMode?: 'remote' | 'local';
}): Promise<string | null>;
/** /openspec: 恢复路径复用：搜【需求】候选清单页（pagePrefix 前缀 top5；local 调用方传 wiki/queries/checklists/）。 */
export declare function searchChecklists(wiki: WikiSearchClient, pagePrefix?: string): Promise<string[]>;
/**
 * /openspec: distinguish "search failed/timed out" from "no matching checklist".
 * The old helper collapsed both into an empty array and the route told the model
 * the KB had no page — even when the saved checklist was present but the search
 * exceeded the 6s memory-index budget. One bounded retry; never silently empty.
 */
export declare function searchChecklistsResult(wiki: WikiSearchClient, pagePrefix?: string): Promise<ChecklistSearchOutcome>;
export {};
