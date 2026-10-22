// src/wiki/page-path.ts
// KB 页面路径统一规则（单一来源）：一级段 = repoSlug（buildRepoSlug(workspaceDir) 派生），
// 知识库内按目标仓库分组定位。旧全局命名空间（projects/checklists|learnings|ch_* 直挂根）已断代，不兼容。
//   需求清单      projects/<repoSlug>/checklists/<slug>-<ts>.md  （planning_checklist_save，代码强制）
//   PRD 原文切片  projects/<repoSlug>/source-docs/<slug>-part-NN.md  （planning_prd_collect，代码强制）
//   实施计划/结果 projects/<repoSlug>/ch_<id>/t_<id>.md          （W2/W3 wiki_write，工具边界强制）
//   DT 评审页     projects/<repoSlug>/ch_<id>/review/<name>.md   （DT wiki_write + 写护栏强制）
//   独立评审报告  projects/<repoSlug>/reviews/<topic>-<ymd>/     （独立 DT 模式 wiki_write，形态由 domain/ocr-review 判定）
//   经验          projects/<repoSlug>/learnings/、projects/<repoSlug>/ch_<id>/learnings/
import { WikiError } from './wiki-vault-client.js';
import { isStandaloneReviewNamespacePath } from '../domain/ocr-review.js';

/** 命名空间提示（报错/工具 description 文案单一来源，禁止散落硬编码）。 */
export const KB_PAGE_NAMESPACES_HINT =
  'projects/<repoSlug>/checklists/、projects/<repoSlug>/source-docs/、projects/<repoSlug>/learnings/、projects/<repoSlug>/ch_*/learnings/、projects/<repoSlug>/ch_*/t_*.md、projects/<repoSlug>/ch_*/review/、projects/<repoSlug>/reviews/<topic>-<ymd>/';

/** 白名单：projects/<repoSlug>/ 下六类命名空间（repoSlug=[a-z0-9-]+，杜绝 LLM 自造路径）。 */
const KB_PAGE_PATH_RE = /^projects\/[a-z0-9-]+\/(?:checklists\/|learnings\/|source-docs\/|ch_[0-9a-z_]+\/(?:t_[0-9a-z_]+\.md|review\/|learnings\/))/;

/** 从需求名（回退 problem）派生 URL 安全 slug：ASCII 化、空格/特殊字符→-、限长 40；全非 ASCII（如中文）兜底 'req'。 */
export function buildChecklistSlug(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || 'req';
}

export function isAllowedWikiPagePath(pagePath: string, pagePrefix = 'projects/'): boolean {
  if (!/^(?:[a-zA-Z0-9_-]+\/)+$/.test(pagePrefix) || !pagePath.startsWith(pagePrefix) || pagePath.includes('\\') || pagePath.split('/').includes('..')) return false;
  const normalized = 'projects/' + pagePath.slice(pagePrefix.length);
  // 独立评审命名空间（projects/<repoSlug>/reviews/<topic>-<ymd>/）复用 domain/ocr-review 判定，保持单一来源。
  return KB_PAGE_PATH_RE.test(normalized) || isStandaloneReviewNamespacePath(normalized);
}

/** Remote evidence paths must use an allowed namespace under the captured repository. */
export function isAllowedRepoEvidencePagePath(pagePath: string, repoSlug: string, pagePrefix = 'projects/'): boolean {
  if (!/^[a-z0-9-]+$/.test(repoSlug)) return false;
  if (pagePath.startsWith('projects/global/memories/')) return false;
  if (!pagePath.startsWith(`${pagePrefix}${repoSlug}/`) || !isAllowedWikiPagePath(pagePath, pagePrefix)) return false;
  const normalized = 'projects/' + pagePath.slice(pagePrefix.length);
  return !normalized.startsWith('projects/global/memories/');
}

/** learnings 路径谓词：项目级 / 需求级（均在 repoSlug 下）。 */
export function isLearningsPath(pagePath: string): boolean {
  return /^projects\/[a-z0-9-]+\/(?:learnings\/|ch_[0-9a-z_]+\/learnings\/)/.test(pagePath);
}

/** 工具边界硬校验：不符白名单直接抛 kb-rejected（wiki_write 用）。 */
export function assertAllowedWikiPagePath(pagePath: string, pagePrefix = 'projects/'): void {
  if (!isAllowedWikiPagePath(pagePath, pagePrefix)) {
    throw new WikiError('kb-rejected', undefined, `kb-rejected: page path outside allowed namespaces (${KB_PAGE_NAMESPACES_HINT.replaceAll('projects/', pagePrefix)}): ${pagePath}`);
  }
}

// ── 本地 KB（llm-wiki）路径规则（双模式）──────────────────────────────
export const LOCAL_CHECKLIST_PREFIX = 'wiki/queries/checklists/';
export const LOCAL_SOURCE_DOCS_PREFIX = 'wiki/queries/source-docs/';
export const LOCAL_LEARNING_BASE = 'wiki/synthesis/learnings/';

/** 本地模式交付白名单：KB 库根下 wiki/** 相对路径（拒绝对象路径、.. 穿越、空串）。 */
export function isLocalKbPagePath(pagePath: string): boolean {
  const p = String(pagePath ?? '');
  if (!p || p.startsWith('/') || p.includes('..')) return false;
  return p.startsWith('wiki/');
}

/** 本地模式工具边界硬校验：不符直接抛 kb-rejected。 */
export function assertLocalKbPagePath(pagePath: string): void {
  if (!isLocalKbPagePath(pagePath)) {
    throw new WikiError('kb-rejected', undefined, `kb-rejected: local KB page path outside wiki/**: ${pagePath}`);
  }
}
