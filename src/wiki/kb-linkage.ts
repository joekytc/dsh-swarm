// src/wiki/kb-linkage.ts
// 三份文档（需求清单页 / 实施计划页 / 执行结果页）机械互链登记。
// 由 dispatcher 在 W2/W3(w:kb) 完成钩子里调用：拿 page_path 后自动往清单页追加链接、
// 往 W2/W3 页写回清单页链接——取代 LLM 自由文本"关联：…"，跳转由代码保证。
import type { BoardState } from '../domain/types.js';
import { isAllowedWikiPagePath, isLocalKbPagePath } from './page-path.js';

/** kb-linkage 所需最小 wiki 面（WikiVaultClient / LocalWikiClient 均满足，双模式客户端注入）。 */
type KbWikiClient = {
  read(pagePath: string): Promise<{ rawMd: string }>;
  write(pagePath: string, content: string): Promise<unknown>;
};

/** 目标页若已含指定行（幂等判据），则不再重复注入。 */
function containsLine(content: string, line: string): boolean {
  return content.split('\n').some((l) => l.trim() === line.trim());
}

/** 构造页内互链行：用 wiki 内部相对路径（#/page/…），host 变化不失效。 */
function linkLine(label: string, pagePath: string): string {
  return `- ${label}：[#/page/${pagePath}](#/page/${pagePath})`;
}

function isLinkablePagePath(pagePath: string, pagePrefix: string): boolean {
  return isLocalKbPagePath(pagePath) || isAllowedWikiPagePath(pagePath, pagePrefix);
}

/** 读取现有内容；页不存在或 KB 不可达 → 返回 null（调用方跳过，不阻塞）。 */
async function tryRead(wiki: KbWikiClient, pagePath: string): Promise<string | null> {
  try {
    const d = await wiki.read(pagePath);
    return d.rawMd;
  } catch {
    return null;
  }
}

async function tryWrite(wiki: KbWikiClient, pagePath: string, content: string): Promise<void> {
  try {
    await wiki.write(pagePath, content);
  } catch {
    // 登记失败不阻塞完成（completeTask 钩子外再捕获）
  }
}

/** 往文档追加「关联文档」区块（已存在则就地更新，避免重复追加）。 */
function upsertLinkedBlock(content: string, header: string, lines: string[]): string {
  const block = ['## 关联文档', `> ${header}`, ...lines, ''].join('\n');
  const idx = content.indexOf('## 关联文档');
  if (idx === -1) return content.replace(/\n*$/, '\n\n') + block;
  // 替换旧区块：找到下一个二级标题或结尾
  const next = content.indexOf('\n## ', idx + '## 关联文档'.length);
  const end = next === -1 ? content.length : next + 1;
  return content.slice(0, idx) + block + '\n' + content.slice(end);
}

/**
 * 机械互链登记：链上 w:kb 任务完成时调用。
 * - 清单页：追加/更新「关联文档」区块，列出链上全部已 done 的 W2/W3 页。
 * - 当前页：写回清单页链接（清单 ref 来自规格卡 kind:'kb' 附件）。
 * 幂等（containsLine / 区块就地替换）；任何 wiki 读/写失败均静默跳过，不抛错。
 */
export async function syncKbLinks(
  wiki: KbWikiClient,
  state: BoardState,
  taskId: string,
  pagePrefix: string | (() => string) = 'projects/',
): Promise<void> {
  const prefix = typeof pagePrefix === 'function' ? pagePrefix() : pagePrefix;
  const task = state.tasks.get(taskId);
  if (!task || task.assignee !== 'w' || task.mode !== 'kb') return;
  const chain = state.chains.get(task.chainId);
  if (!chain?.specCardId) return;
  const spec = state.specCards.get(chain.specCardId);
  // 清单页 ref：kind:'kb' 附件；接受 projects/（remote）或 wiki/（local）命名空间（临时目录兜底路径不是 KB 页，跳过）
  const checklistRef = spec?.attachments.find((a) => a.kind === 'kb')?.ref ?? null;
  const checklistPath = checklistRef && isLinkablePagePath(checklistRef, prefix) ? checklistRef : null;

  // 链上已 done 的 W2/W3 页（含当前任务所属页）
  const pages = [...state.tasks.values()]
    .filter((t) => t.chainId === task.chainId && t.assignee === 'w' && t.mode === 'kb' && t.status === 'done')
    .map((t) => ({
      title: t.title,
      pagePath: typeof state.handoffs.get(t.id)?.metadata?.page_path === 'string'
        ? state.handoffs.get(t.id)!.metadata.page_path as string
        : null,
    }))
    .filter((p): p is { title: string; pagePath: string } => p.pagePath !== null && isLinkablePagePath(p.pagePath, prefix));
  if (pages.length === 0) return;

  // 1) 清单页：登记全部 W2/W3 页链接
  if (checklistPath) {
    const cur = await tryRead(wiki, checklistPath);
    if (cur !== null) {
      const lines = pages.map((p) => linkLine(p.title, p.pagePath));
      await tryWrite(wiki, checklistPath, upsertLinkedBlock(cur, '需求完整链路', lines));
    }
  }

  // 2) 每个 W2/W3 页：写回清单页链接
  if (checklistPath) {
    for (const p of pages) {
      const cur = await tryRead(wiki, p.pagePath);
      if (cur === null) continue;
      const line = linkLine('需求清单', checklistPath);
      if (containsLine(cur, line)) continue;
      await tryWrite(wiki, p.pagePath, upsertLinkedBlock(cur, '需求清单', [line]));
    }
  }
}
