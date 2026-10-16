import type { Task } from '../domain/types.js';
import type { KanbanService } from '../domain/kanban-service.js';
import type { WikiVaultClient } from '../wiki/wiki-vault-client.js';
type PathApi = Pick<typeof import('node:path'), 'relative' | 'isAbsolute' | 'sep'>;
/** Use path segment boundaries on both POSIX and Windows, including cross-drive relatives. */
export declare function isWorkspacePath(root: string, candidate: string, pathApi?: PathApi): boolean;
/** W 角色的领域执行：预取（原汁原味只读）与 KB 同步。 */
export declare class WikiWorker {
    private readonly kanban;
    private readonly wiki;
    private readonly cfg;
    constructor(kanban: KanbanService, wiki: WikiVaultClient, cfg: {
        pagePrefix: string | (() => string);
        kbMode?: 'remote' | 'local';
    });
    executePrefetch(task: Task, mode: 'file' | 'external' | 'kb', source: string): Promise<{
        ref: string;
    }>;
    syncToWiki(task: Task, sourceRef: string): Promise<{
        kb_url: string;
        page_path: string;
    }>;
    private wikiBase;
}
export {};
