import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Task } from '../domain/types.js';
import type { KanbanService } from '../domain/kanban-service.js';
import type { WikiVaultClient } from '../wiki/wiki-vault-client.js';
import { chainRepoSlug } from '../domain/memory.js';
import { assertAllowedWikiPagePath } from '../wiki/page-path.js';
import { publicationKbUrl } from '../domain/delivery-contract.js';
import { contractW3PublicationBlockers } from '../domain/review-target.js';
import type { ContractPublicationService } from '../services/contract-publication.js';
import type { PublicationRecord } from '../domain/execution-contract.js';

function workspaceOf(chainId: string, taskId: string): string {
  return join(process.env.DSH_HOME ?? process.cwd(), 'storages', 'kanban', 'workspaces', chainId, taskId);
}

type PathApi = Pick<typeof import('node:path'), 'relative' | 'isAbsolute' | 'sep'>;

/** Use path segment boundaries on both POSIX and Windows, including cross-drive relatives. */
export function isWorkspacePath(root: string, candidate: string, pathApi: PathApi = { relative, isAbsolute, sep }): boolean {
  const rel = pathApi.relative(root, candidate);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + pathApi.sep) && !pathApi.isAbsolute(rel);
}

function isWorkspaceSource(ws: string, value: string, allowMissing: boolean): boolean {
  if (!isAbsolute(value) || value.split(/[\\/]/).includes('..')) return false;
  const root = resolve(ws);
  const path = resolve(value);
  if (!isWorkspacePath(root, path)) return false;
  try {
    const realRoot = realpathSync(root);
    try { return isWorkspacePath(realRoot, realpathSync(path)); }
    catch (error) {
      if (!allowMissing) return false;
      try { lstatSync(path); return false; }
      catch (statError) { if ((statError as NodeJS.ErrnoException).code !== 'ENOENT') return false; }
      const parent = realpathSync(resolve(path, '..'));
      return parent === realRoot || isWorkspacePath(realRoot, parent);
    }
  } catch { return false; }
}

/** W 角色的领域执行：预取（原汁原味只读）与 KB 同步。 */
export class WikiWorker {
  private readonly kanban: KanbanService;
  private readonly wiki: WikiVaultClient;
  private readonly cfg: {
    pagePrefix: string | (() => string);
    kbMode?: 'remote' | 'local';
    publication?: Pick<ContractPublicationService, 'publishForTask'>;
  };
  constructor(
    kanban: KanbanService,
    wiki: WikiVaultClient,
    cfg: {
      pagePrefix: string | (() => string);
      kbMode?: 'remote' | 'local';
      publication?: Pick<ContractPublicationService, 'publishForTask'>;
    },
  ) { this.kanban = kanban; this.wiki = wiki; this.cfg = cfg; }

  async executePrefetch(task: Task, mode: 'file' | 'external' | 'kb', source: string): Promise<{ ref: string }> {
    const ws = workspaceOf(task.chainId, task.id);
    // 三模式全部落地；产物一律写入任务工作区（原汁原味，禁压缩/蒸馏）
    if (mode === 'file') {
      // 只读命令由角色 agent 的 terminal 白名单执行；此处仅登记产物引用
      if (!isWorkspaceSource(ws, source, true)) throw new Error('prefetch source outside workspace: ' + source);
      return { ref: source };
    }
    if (mode === 'external') {
      // 外网资料查询（multi-search-engine 语义由角色 agent 的 web 工具执行）；
      // 此处登记产物引用：agent 完成检索后把原汁原味结果写入 ws/prefetch-external.md
      const ref = join(ws, 'prefetch-external.md');
      if (source !== '' && !isWorkspaceSource(ws, source, true)) throw new Error('prefetch source outside workspace: ' + source);
      return { ref: source || ref };
    }
    // kb 模式：知识库查询产物。local 模式不走 wiki 工具——明确指引改用 skill 加载 llm-wiki。
    if (this.cfg.kbMode === 'local') {
      throw new Error('prefetch_kb unavailable in local KB mode: use the skill tool to load llm-wiki for KB search instead');
    }
    // remote：知识库查询产物（wiki-vault search/read 由 wiki 工具执行，agent 落盘 ws/prefetch-kb.md）
    const ref = join(ws, 'prefetch-kb.md');
    if (source !== '' && !isWorkspaceSource(ws, source, true)) throw new Error('prefetch source outside workspace: ' + source);
    return { ref: source || ref };
  }

  /** Contract-v2 callers echo the returned publication unchanged in completion metadata. */
  async syncToWiki(task: Task, sourceRef: string): Promise<{
    kb_url: string;
    page_path: string;
    publication?: {
      sourceRefs: PublicationRecord['sourceRefs'];
      contentDigest: string;
      resultRef: PublicationRecord['result'];
    };
  }> {
    const state = await this.kanban.snapshot();
    const chain = state.chains.get(task.chainId);
    if (!chain?.workspaceDir) throw new Error('syncToWiki requires chain.workspaceDir: ' + task.chainId);
    if (chain.executionContractVersion === 2) {
      // The accepted ReviewResult artifact readability is enforced by the
      // publication service, which reads the artifact and compares its digest
      // before the page is written. Only the structural conditions are decided here.
      const blockers = contractW3PublicationBlockers(state, task.id, 'enforced-by-caller');
      if (blockers.length > 0) throw new Error(blockers.join('; '));
      if (!this.cfg.publication) {
        throw new Error('contract-v2 publication blocked: durable publication checkpoints are not connected');
      }
      if (!isWorkspaceSource(workspaceOf(task.chainId, task.id), sourceRef, false)) {
        throw new Error('syncToWiki source outside workspace: ' + sourceRef);
      }
      const content = readFileSync(sourceRef, 'utf8');
      const result = await this.cfg.publication.publishForTask(task.id, content, {
        baseUrl: this.wiki.baseUrl,
        write: async (pagePath, text) => ({ path: (await this.wiki.write(pagePath, text)).path }),
        read: async pagePath => {
          const page = await this.wiki.read(pagePath);
          return { path: page.path, rawMd: page.rawMd };
        },
      });
      return {
        kb_url: result.kbUrl,
        page_path: result.pagePath,
        publication: {
          sourceRefs: result.publication.sourceRefs,
          contentDigest: result.publication.contentDigest,
          resultRef: result.publication.result,
        },
      };
    }
    if (this.cfg.kbMode === 'local') throw new Error('syncToWiki remote writer is unavailable in local KB mode');
    if (!isWorkspaceSource(workspaceOf(task.chainId, task.id), sourceRef, false)) throw new Error('syncToWiki source outside workspace: ' + sourceRef);
    const content = readFileSync(sourceRef, 'utf8'); // 原汁原味：不压缩不蒸馏
    const prefix = typeof this.cfg.pagePrefix === 'function' ? this.cfg.pagePrefix() : this.cfg.pagePrefix;
    const pagePath = `${prefix}${chainRepoSlug(state, task.chainId, chain.workspaceDir)}/${task.chainId}/${task.id}.md`;
    assertAllowedWikiPagePath(pagePath, prefix);
    await this.wiki.write(pagePath, content);
    return { kb_url: publicationKbUrl('remote', this.wiki.baseUrl, pagePath), page_path: pagePath };
  }
}
