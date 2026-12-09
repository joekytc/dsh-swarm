import type { WikiVaultClient } from '../wiki/wiki-vault-client.js';
import type { GetToolCaller } from './tool-caller.js';
import type { PublicationResult, PublicationWriter } from '../services/contract-publication.js';
export interface WikiToolPublication {
    publishForTask(taskId: string, content: string, writer: PublicationWriter): Promise<PublicationResult>;
    readonly phase?: never;
}
export interface WikiToolDependencies {
    publication?: WikiToolPublication;
}
/** wiki-vault 工具工厂（W 角色 agent scope）：search/read/write，权限兜底 wiki-read=w/d、wiki-write=w。 */
export declare function buildWikiTools(wiki: WikiVaultClient, getCaller: GetToolCaller, getPagePrefix?: () => string, deps?: WikiToolDependencies): import("@deepseek-ai/dsh-tools").ToolDefinition[];
/**
 * V2 publication tool: the model supplies content only.
 *
 * `wiki_write.pagePath` belonged to the legacy writer where the model chose a
 * namespace. On an adopted chain the publication service owns the page
 * identity and the receipt; exposing a page path again would create a second
 * authority the receiver has to ignore.
 */
export declare function buildContractPublicationTool(wiki: WikiVaultClient, getCaller: GetToolCaller, publication: WikiToolPublication): import("@deepseek-ai/dsh-tools").ToolDefinition;
