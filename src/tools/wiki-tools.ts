import { defineTool } from '@deepseek-ai/dsh-tools';
import { type JsonValue } from '@deepseek-ai/dsh-util-values';
import { can } from '../domain/permissions.js';
import { publicationKbUrl } from '../domain/delivery-contract.js';
import type { WikiVaultClient } from '../wiki/wiki-vault-client.js';
import { assertAllowedWikiPagePath, KB_PAGE_NAMESPACES_HINT } from '../wiki/page-path.js';
import type { GetToolCaller, ToolCaller, ToolExecContext } from './tool-caller.js';
import type { PublicationResult, PublicationWriter } from '../services/contract-publication.js';

function guard(action: Parameters<typeof can>[0], caller: ToolCaller) {
  if (!can(action, caller.actor, null)) throw new Error('permission denied: ' + action);
}

export interface WikiToolPublication {
  publishForTask(taskId: string, content: string, writer: PublicationWriter): Promise<PublicationResult>;
  readonly phase?: never;
}

export interface WikiToolDependencies {
  publication?: WikiToolPublication;
}

/** wiki-vault 工具工厂（W 角色 agent scope）：search/read/write，权限兜底 wiki-read=w/d、wiki-write=w。 */
export function buildWikiTools(
  wiki: WikiVaultClient,
  getCaller: GetToolCaller,
  getPagePrefix: () => string = () => 'projects/',
  deps: WikiToolDependencies = {},
) {
  return [
    defineTool({
      name: 'wiki_search',
      description: 'Search the wiki-vault knowledge base. Returns at most 20 hits by default.',
      parameters: {
        q: { type: 'string', required: true },
        limit: { type: 'integer', description: 'Max hits to return (default 20)' },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args: { q: string; limit?: number }, exec?: ToolExecContext) {
        const caller = getCaller(exec);
        guard('wiki-read', caller);
        const results = await wiki.search(args.q);
        const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 20;
        return results.slice(0, limit) as unknown as JsonValue;
      },
    }),
    defineTool({
      name: 'wiki_read',
      description: 'Read a wiki-vault page (read-only KB access).',
      parameters: { pagePath: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args: { pagePath: string }, exec?: ToolExecContext) {
        const caller = getCaller(exec);
        guard('wiki-read', caller);
        const page = await wiki.read(args.pagePath);
        return page as unknown as JsonValue;
      },
    }),
    defineTool({
      name: 'wiki_write',
      description: 'Write a wiki-vault page. Contract-v2 publication derives the authoritative page; its model-supplied page identity is ignored. Copy the returned page_path, kb_url and publication receipt unchanged into the top-level keys of kanban_complete metadata.',
      parameters: {
        pagePath: { type: 'string', required: true },
        content: { type: 'string', required: true },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args: { pagePath: string; content: string }, exec?: ToolExecContext) {
        if (deps.publication && exec === undefined) {
          throw new Error('permission denied: trusted publication requires an actual execution identity');
        }
        const caller = getCaller(exec);
        guard('wiki-write', caller);
        if (deps.publication) {
          if (!caller.boundTaskId) {
            throw new Error('contract-v2 publication blocked: trusted bound taskId is required');
          }
          const writer: PublicationWriter = {
            baseUrl: wiki.baseUrl,
            write: async (pagePath, content) => {
              const out = await wiki.write(pagePath, content);
              return { path: out.path };
            },
            read: async pagePath => {
              const page = await wiki.read(pagePath);
              return { path: page.path, rawMd: page.rawMd };
            },
          };
          const result = await deps.publication.publishForTask(caller.boundTaskId, args.content, writer);
          return {
            path: result.pagePath,
            page_path: result.pagePath,
            kb_url: result.kbUrl,
            publication: {
              sourceRefs: result.publication.sourceRefs,
              contentDigest: result.publication.contentDigest,
              resultRef: result.publication.result,
            },
          } as unknown as JsonValue;
        }
        // v1 工具边界强校验——只允许 projects/<repoSlug>/ 白名单命名空间（KB_PAGE_NAMESPACES_HINT 六类，
        // 见 page-path.ts），杜绝 LLM 自造路径/拼错层级导致 kb_url 无法跳转。
        assertAllowedWikiPagePath(args.pagePath, getPagePrefix());
        const out = await wiki.write(args.pagePath, args.content);
        // 工具直接拼完整 kb_url（host 用 config.wikiVault.baseUrl，杜绝 LLM 手写错域名）。
        // W 角色交付闸（kanban_complete w:kb）同时校验 host 前缀，双保险。
        const kbUrl = publicationKbUrl('remote', wiki.baseUrl, args.pagePath);
        return { path: out.path, kb_url: kbUrl } as unknown as JsonValue;
      },
    }),
  ];
}

/**
 * V2 publication tool: the model supplies content only.
 *
 * `wiki_write.pagePath` belonged to the legacy writer where the model chose a
 * namespace. On an adopted chain the publication service owns the page
 * identity and the receipt; exposing a page path again would create a second
 * authority the receiver has to ignore.
 */
export function buildContractPublicationTool(
  wiki: WikiVaultClient,
  getCaller: GetToolCaller,
  publication: WikiToolPublication,
) {
  return defineTool({
    name: 'contract_publish',
    description: 'Publish the bound W content through the contract publication service. The service owns page_path, kb_url and the publication receipt; copy the returned values unchanged into kanban_complete metadata.',
    parameters: {
      content: { type: 'string', required: true },
    },
    output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    async execute(args: { content: string }, exec?: ToolExecContext) {
      if (!exec) throw new Error('permission denied: contract publication requires an actual execution identity');
      const caller = getCaller(exec);
      guard('wiki-write', caller);
      if (!caller.boundTaskId) throw new Error('contract publication blocked: trusted bound taskId is required');
      const writer: PublicationWriter = {
        baseUrl: wiki.baseUrl,
        write: async (pagePath, content) => {
          const out = await wiki.write(pagePath, content);
          return { path: out.path };
        },
        read: async pagePath => {
          const page = await wiki.read(pagePath);
          return { path: page.path, rawMd: page.rawMd };
        },
      };
      const result = await publication.publishForTask(caller.boundTaskId, args.content, writer);
      return {
        path: result.pagePath,
        page_path: result.pagePath,
        kb_url: result.kbUrl,
        publication: {
          sourceRefs: result.publication.sourceRefs,
          contentDigest: result.publication.contentDigest,
          resultRef: result.publication.result,
        },
      } as unknown as JsonValue;
    },
  });
}
