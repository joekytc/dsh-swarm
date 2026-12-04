import { WikiError, type WikiSearchResult } from './wiki-vault-client.js';
/** Proven ENOENT from this client's validated local page read; no HTTP status is implied. */
export declare class LocalKbPageNotFoundError extends WikiError {
    readonly pagePath: string;
    constructor(pagePath: string);
}
export declare class LocalWikiClient {
    readonly baseUrl = "";
    readonly root: string;
    constructor(root: string);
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
