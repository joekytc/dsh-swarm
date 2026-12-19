// src/wiki/kb-linkage.ts
// 三份文档（需求清单页 / 实施计划页 / 执行结果页）机械互链登记。
// 由 dispatcher 在 W2/W3(w:kb) 完成钩子里调用：拿 page_path 后自动往清单页追加链接、
// 往 W2/W3 页写回清单页链接——取代 LLM 自由文本"关联：…"，跳转由代码保证。
import type { BoardState, Task } from '../domain/types.js';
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

/**
 * 清单页路径：规格卡 kind:'kb' 附件（remote 用 projects/ 前缀，local 用 wiki/ 命名空间）。
 * 临时目录兜底路径不是 KB 页，跳过。
 */
export function resolveChecklistLinkPath(
  state: BoardState,
  task: Task,
  pagePrefix: string | (() => string) = 'projects/',
): string | null {
  const prefix = typeof pagePrefix === 'function' ? pagePrefix() : pagePrefix;
  const chain = state.chains.get(task.chainId);
  if (!chain?.specCardId) return null;
  const spec = state.specCards.get(chain.specCardId);
  const checklistRef = spec?.attachments.find((attachment) => attachment.kind === 'kb')?.ref ?? null;
  if (!checklistRef || !isLinkablePagePath(checklistRef, prefix)) return null;
  return checklistRef;
}

export type KbLinkageResult =
  | { result: 'success'; written: number; existing: number; skipped: number }
  | { result: 'failed'; written: number; existing: number; skipped: number; error: string }
  | { result: 'unknown'; written: number; existing: number; skipped: number; error: string };

/** 读取现有内容；页不存在或 KB 不可达 → 返回 null（调用方跳过，不阻塞）。 */
async function tryRead(wiki: KbWikiClient, pagePath: string): Promise<{ content: string | null; error: string | null }> {
  try {
    const d = await wiki.read(pagePath);
    return { content: d.rawMd, error: null };
  } catch (error) {
    return { content: null, error: String(error instanceof Error ? error.message : error) };
  }
}

async function tryWrite(wiki: KbWikiClient, pagePath: string, content: string): Promise<string | null> {
  try {
    await wiki.write(pagePath, content);
    return null;
  } catch (error) {
    return String(error instanceof Error ? error.message : error);
  }
}

/** 往文档追加「关联文档」区块（已存在则就地更新，避免重复追加）。 */
function upsertLinkedBlock(content: string, header: string, lines: string[]): string {
  const block = ['## 关联文档', `> ${header}`, ...lines, ''].join('\n');
  const idx = content.indexOf('## 关联文档');
  if (idx === -1) return content.replace(/\n*$/, '\n\n') + block;
  // 替换旧区块：找到下一个二级标题或结尾
  const next = content.indexOf('\n## ', idx + '## 关联文档'.length);
  if (next === -1) return content.slice(0, idx) + block;
  return content.slice(0, idx) + block + '\n' + content.slice(next + 1);
}

/**
 * 页内写回清单页链接（幂等）。发布路径在写入前调用，使回执摘要覆盖最终正文。
 */
export function withChecklistBackLink(content: string, checklistPath: string): string {
  return upsertLinkedBlock(content, '需求清单', [linkLine('需求清单', checklistPath)]);
}

/**
 * 去掉尾部「关联文档」区块，返回区块之前的正文；正文没有该区块时返回 null。
 * 用于把被互链钩子改写的发布页还原成回执正文（还原结果必须再经摘要证明）。
 */
export function stripLinkedBlock(content: string): string | null {
  const idx = content.lastIndexOf('\n## 关联文档');
  if (idx === -1) return null;
  return content.slice(0, idx);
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
): Promise<KbLinkageResult> {
  const counts = { written: 0, existing: 0, skipped: 0 };
  const finish = (result: 'success' | 'failed' | 'unknown', error?: string): KbLinkageResult => {
    if (result === 'success') return { result, ...counts };
    return { result, ...counts, error: error ?? 'kb linkage failed' };
  };
  const prefix = typeof pagePrefix === 'function' ? pagePrefix() : pagePrefix;
  const task = state.tasks.get(taskId);
  if (!task) {
    counts.skipped += 1;
    return finish('unknown', `task not found: ${taskId}`);
  }
  if (task.assignee !== 'w' || task.mode !== 'kb') {
    counts.skipped += 1;
    return finish('success');
  }
  const checklistPath = resolveChecklistLinkPath(state, task, prefix);
  if (!checklistPath) {
    counts.skipped += 1;
    return finish('success');
  }

  // 链上已 done 的 W2/W3 页（含当前任务所属页）
  const pages = [...state.tasks.values()]
    .filter((t) => t.chainId === task.chainId && t.assignee === 'w' && t.mode === 'kb' && t.status === 'done')
    .map((t) => ({
      taskId: t.id,
      title: t.title,
      pagePath: typeof state.handoffs.get(t.id)?.metadata?.page_path === 'string'
        ? state.handoffs.get(t.id)!.metadata.page_path as string
        : null,
    }))
    .filter((p): p is { taskId: string; title: string; pagePath: string } =>
      p.pagePath !== null && isLinkablePagePath(p.pagePath, prefix));
  if (!pages.some((p) => p.taskId === task.id)) {
    counts.skipped += 1;
    return finish('unknown', `current task page is unavailable: ${task.id}`);
  }
  let failure: string | null = null;
  let readFailure: string | null = null;
  let unverified: string | null = null;

  // 1) 清单页：登记全部 W2/W3 页链接
  {
    const cur = await tryRead(wiki, checklistPath);
    if (cur.content !== null) {
      const lines = pages.map((p) => linkLine(p.title, p.pagePath));
      const next = upsertLinkedBlock(cur.content, '需求完整链路', lines);
      if (next === cur.content) {
        counts.existing += 1;
      } else {
        const error = await tryWrite(wiki, checklistPath, next);
        if (error) failure = error;
        else counts.written += 1;
      }
    } else {
      readFailure = cur.error;
      counts.skipped += 1;
    }
  }

  // 2) 每个 W2/W3 页：写回清单页链接
  for (const p of pages) {
    const cur = await tryRead(wiki, p.pagePath);
    if (cur.content === null) {
      readFailure = cur.error;
      counts.skipped += 1;
      continue;
    }
    const line = linkLine('需求清单', checklistPath);
    if (containsLine(cur.content, line)) {
      counts.existing += 1;
      continue;
    }
    // 已盖章的发布页不可改写：回执摘要必须与落盘正文逐字一致。
    // 清单页链接由发布路径在写入前随正文一起落盘，这里不再追加。
    if (state.contracts?.publications.has(p.taskId)) {
      unverified = `sealed publication page is missing checklist backlink: ${p.pagePath}`;
      continue;
    }
    const error = await tryWrite(wiki, p.pagePath, upsertLinkedBlock(cur.content, '需求清单', [line]));
    if (error) failure = error;
    else counts.written += 1;
  }
  if (failure) return finish('failed', failure);
  if (readFailure) return finish('unknown', readFailure);
  if (unverified) return finish('unknown', unverified);
  return finish('success');
}
