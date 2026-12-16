/** 命名空间提示（报错/工具 description 文案单一来源，禁止散落硬编码）。 */
export declare const KB_PAGE_NAMESPACES_HINT = "projects/<repoSlug>/checklists/\u3001projects/<repoSlug>/source-docs/\u3001projects/<repoSlug>/learnings/\u3001projects/<repoSlug>/ch_*/learnings/\u3001projects/<repoSlug>/ch_*/t_*.md\u3001projects/<repoSlug>/ch_*/review/\u3001projects/<repoSlug>/reviews/<topic>-<ymd>/";
/** 从需求名（回退 problem）派生 URL 安全 slug：ASCII 化、空格/特殊字符→-、限长 40；全非 ASCII（如中文）兜底 'req'。 */
export declare function buildChecklistSlug(name: string): string;
export declare function checklistTitleFileName(title: string): string;
export declare function isTemporaryChecklistRef(ref: string, root: string): boolean;
export declare function isChecklistRef(ref: string, pagePrefix?: string): boolean;
export declare function isRepoChecklistRef(ref: string, repoSlug: string, pagePrefix?: string): boolean;
export declare function isAllowedWikiPagePath(pagePath: string, pagePrefix?: string): boolean;
/** Remote evidence paths must use an allowed namespace under the captured repository. */
export declare function isAllowedRepoEvidencePagePath(pagePath: string, repoSlug: string, pagePrefix?: string): boolean;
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
export declare function parseTrustedPlanningKbPageUrl(rawUrl: string, config: {
    baseUrl: string;
    repoSlug: string;
    pagePrefix?: string;
}): TrustedPlanningKbPageUrl | null;
/** learnings 路径谓词：项目级 / 需求级（均在 repoSlug 下）。 */
export declare function isLearningsPath(pagePath: string): boolean;
/** 工具边界硬校验：不符白名单直接抛 kb-rejected（wiki_write 用）。 */
export declare function assertAllowedWikiPagePath(pagePath: string, pagePrefix?: string): void;
export declare const LOCAL_CHECKLIST_PREFIX = "wiki/queries/checklists/";
export declare const LOCAL_SOURCE_DOCS_PREFIX = "wiki/queries/source-docs/";
export declare const LOCAL_LEARNING_BASE = "wiki/synthesis/learnings/";
/** 本地模式交付白名单：KB 库根下 wiki/** 相对路径（拒绝对象路径、.. 穿越、空串）。 */
export declare function isLocalKbPagePath(pagePath: string): boolean;
/** 本地模式工具边界硬校验：不符直接抛 kb-rejected。 */
export declare function assertLocalKbPagePath(pagePath: string): void;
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
export declare function localKbPageLocation(kbRoot: string, pagePath: string): LocalKbPageLocation;
