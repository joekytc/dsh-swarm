import { defineTool } from '@deepseek-ai/dsh-tools';
import { type JsonValue } from '@deepseek-ai/dsh-util-values';
import { can } from '../domain/permissions.js';
import type { WikiVaultClient } from '../wiki/wiki-vault-client.js';
import { assertAllowedWikiPagePath, KB_PAGE_NAMESPACES_HINT } from '../wiki/page-path.js';
import type { GetToolCaller, ToolCaller, ToolExecContext } from './tool-caller.js';

function guard(action: Parameters<typeof can>[0], caller: ToolCaller) {
  if (!can(action, caller.actor, null)) throw new Error('permission denied: ' + action);
}

/** wiki-vault 工具工厂（W 角色 agent scope）：search/read/write，权限兜底 wiki-read=w/d、wiki-write=w。 */
export function buildWikiTools(wiki: WikiVaultClient, getCaller: GetToolCaller, getPagePrefix: () => string = () => 'projects/') {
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
      description: 'Write a wiki-vault page under the configured prefix and <repoSlug> namespaces. pagePath must match: ' + KB_PAGE_NAMESPACES_HINT.replaceAll('projects/', getPagePrefix()),
      parameters: {
        pagePath: { type: 'string', required: true },
        content: { type: 'string', required: true },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args: { pagePath: string; content: string }, exec?: ToolExecContext) {
        const caller = getCaller(exec);
        guard('wiki-write', caller);
        // 工具边界强校验——只允许 projects/<repoSlug>/ 白名单命名空间（KB_PAGE_NAMESPACES_HINT 六类，
        // 见 page-path.ts），杜绝 LLM 自造路径/拼错层级导致 kb_url 无法跳转。
        assertAllowedWikiPagePath(args.pagePath, getPagePrefix());
        const out = await wiki.write(args.pagePath, args.content);
        // 工具直接拼完整 kb_url（host 用 config.wikiVault.baseUrl，杜绝 LLM 手写错域名）。
        // W 角色交付闸（kanban_complete w:kb）同时校验 host 前缀，双保险。
        const base = wiki.baseUrl.replace(/\/$/, '');
        return { path: out.path, kb_url: `${base}/#/page/${args.pagePath}` } as unknown as JsonValue;
      },
    }),
  ];
}
