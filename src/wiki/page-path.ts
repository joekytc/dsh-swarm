// src/wiki/page-path.ts
// KB 页面路径统一规则（单一来源）：一级段 = repoSlug（buildRepoSlug(workspaceDir) 派生），
// 知识库内按目标仓库分组定位。旧全局命名空间（projects/checklists|learnings|ch_* 直挂根）已断代，不兼容。
//   需求清单      projects/<repoSlug>/checklists/<requirementName>.md
//   PRD 原文切片  projects/<repoSlug>/source-docs/<slug>-part-NN.md  （历史只读恢复，planning 阶段不再新建全文归档）
//   实施计划/结果 projects/<repoSlug>/ch_<id>/t_<id>.md          （W2/W3 wiki_write，工具边界强制）
//   DT 评审页     projects/<repoSlug>/ch_<id>/review/<name>.md   （DT wiki_write + 写护栏强制）
//   独立评审报告  projects/<repoSlug>/reviews/<topic>-<ymd>/     （独立 DT 模式 wiki_write，形态由 domain/ocr-review 判定）
//   经验          projects/<repoSlug>/learnings/、projects/<repoSlug>/ch_<id>/learnings/
import { resolve } from 'node:path';
import { WikiError } from './wiki-vault-client.js';
import { isStandaloneReviewNamespacePath } from '../domain/ocr-review.js';
import { isInsideKbRoot } from './local-kb.js';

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

export function checklistTitleFileName(title: string): string {
  const name = title.trim();
  if (!name || name === '.' || name === '..' || /[\\/%?#:\u0000-\u001f\u007f]/u.test(name)
    || name.includes('..') || name !== name.normalize('NFC') || new TextEncoder().encode(name).length > 252) {
    throw new Error('[checklist-title-invalid] Use the requirement title as a safe, NFC-normalized filename without path separators or reserved characters.');
  }
  return name + '.md';
}

export function isTemporaryChecklistRef(ref: string, root: string): boolean {
  return ref.startsWith(root + '/') && /^[A-Za-z0-9_-]+\.md$/.test(ref.slice(root.length + 1));
}

export function isChecklistRef(ref: string, pagePrefix = 'projects/'): boolean {
  if (ref.includes('\\') || ref.includes('\0') || ref.split('/').some(part => !part || part === '.' || part === '..')) return false;
  const normalized = ref.startsWith(pagePrefix) ? ref : ref.startsWith('projects/') ? ref : null;
  if (!normalized) return false;
  return /^projects\/[a-z0-9-]+\/checklists\/[^/]+$/.test(normalized);
}

export function isRepoChecklistRef(ref: string, repoSlug: string, pagePrefix = 'projects/'): boolean {
  if (!/^[a-z0-9-]+$/.test(repoSlug)) return false;
  const normalized = ref.startsWith(pagePrefix) ? 'projects/' + ref.slice(pagePrefix.length) : ref;
  const match = /^projects\/([a-z0-9-]+)\/checklists\/[^/]+$/.exec(normalized);
  return !!match && match[1] === repoSlug && isAllowedWikiPagePath(normalized.startsWith('projects/') ? normalized : `projects/${normalized}`);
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

export interface TrustedPlanningKbPageUrl {
  canonicalUrl: string;
  pagePath: string;
}

/**
 * Resolve only the exact KB page route on the configured origin and within
 * planning_memory_recall's current-repository checklist/source-docs scope.
 * A different origin is an ordinary external URL; a same-origin malformed or
 * out-of-scope route is rejected so it cannot fall through to browser access.
 */
export function parseTrustedPlanningKbPageUrl(
  rawUrl: string,
  config: { baseUrl: string; repoSlug: string; pagePrefix?: string },
): TrustedPlanningKbPageUrl | null {
  let candidate: URL;
  let configured: URL;
  try {
    candidate = new URL(rawUrl);
    configured = new URL(config.baseUrl);
  } catch {
    return null;
  }
  if (candidate.origin !== configured.origin) return null;

  const reject = (reason: string): never => {
    throw new WikiError('kb-rejected', undefined, `kb-rejected: ${reason}`);
  };
  if (!['http:', 'https:'].includes(candidate.protocol)
    || candidate.username || candidate.password
    || candidate.search
    || candidate.pathname !== configured.pathname) {
    return reject('same-origin planning KB URL has an unexpected route or authority');
  }
  if (!candidate.hash.startsWith('#/page/')) {
    return reject('same-origin planning KB URL must use #/page/<path>');
  }

  const encodedPath = candidate.hash.slice('#/page/'.length);
  if (!encodedPath || /[?#]/.test(encodedPath)) return reject('same-origin planning KB URL has an extra route');
  let pagePath: string;
  try {
    pagePath = decodeURIComponent(encodedPath);
  } catch {
    return reject('same-origin planning KB URL contains invalid path encoding');
  }
  if (pagePath.includes('%') || pagePath.normalize('NFC') !== pagePath
    || pagePath.includes('\\') || /[\u0000-\u001f\u007f?#]/.test(pagePath)) {
    return reject('same-origin planning KB URL contains a non-canonical path');
  }

  const pagePrefix = config.pagePrefix ?? 'projects/';
  const repoPathPrefix = `${pagePrefix}${config.repoSlug}/`;
  if (!isAllowedRepoEvidencePagePath(pagePath, config.repoSlug, pagePrefix)
    || !pagePath.startsWith(repoPathPrefix)) {
    return reject('same-origin planning KB page is outside the current repository');
  }
  const relative = pagePath.slice(repoPathPrefix.length);
  const namespace = relative.startsWith('checklists/') ? 'checklists/'
    : relative.startsWith('source-docs/') ? 'source-docs/' : null;
  const leaf = namespace ? relative.slice(namespace.length) : '';
  if (!namespace || !leaf
    || leaf.split('/').some(segment => !segment || segment === '.' || segment === '..')) {
    return reject('same-origin planning KB page is outside checklist/source-docs pages');
  }

  return { canonicalUrl: candidate.href, pagePath };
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

/** 本地 KB 页面定位：相对库根路径 + 可直接读取的绝对路径 + 库根。 */
export interface LocalKbPageLocation {
  /** 相对本地 KB 库根的页面路径（记录与去重用，保持稳定）。 */
  pagePath: string;
  /** 页面在磁盘上的绝对路径（模型可直接 read，不需要知道库根）。 */
  absolutePath: string;
  /** 本地 KB 库根。 */
  kbRoot: string;
}

/**
 * 把本地 KB 相对页面路径解析成可读绝对路径（唯一判定源）。
 *
 * 相对路径对模型不可读：模型的工作目录不是 KB 库根，按相对路径 read 必然 not found。
 * 回执必须给出绝对路径或库根，否则每次发布后都要再花一次失败读取。
 */
export function localKbPageLocation(kbRoot: string, pagePath: string): LocalKbPageLocation {
  assertLocalKbPagePath(pagePath);
  const root = resolve(kbRoot);
  const absolutePath = resolve(root, pagePath);
  if (!isInsideKbRoot(root, absolutePath)) {
    throw new WikiError('kb-rejected', undefined, `kb-rejected: path escapes local KB root: ${pagePath}`);
  }
  return { pagePath, absolutePath, kbRoot: root };
}
