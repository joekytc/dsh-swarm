import { WikiError, type WikiSearchResult } from './wiki-vault-client.js';
import { type LocalKbPageLocation } from './page-path.js';
/** Proven ENOENT from this client's validated local page read; no HTTP status is implied. */
export declare class LocalKbPageNotFoundError extends WikiError {
    readonly pagePath: string;
    constructor(pagePath: string);
}
export declare class LocalWikiClient {
    readonly baseUrl = "";
    readonly root: string;
    constructor(root: string);
    /**
     * 页面定位（相对路径 → 可读绝对路径），判定源见 page-path.localKbPageLocation。
     * 发布回执用它给出模型可直接 read 的绝对路径。
     */
    locate(pagePath: string): LocalKbPageLocation;
    private abs;
    write(pagePath: string, content: string): Promise<{
        path: string;
    }>;
    read(pagePath: string): Promise<{
        path: string;
        rawMd: string;
    }>;
    search(q: string): Promise<WikiSearchResult[]>;
}
