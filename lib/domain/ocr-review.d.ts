/** OCR 委派子命令类型：预览 / 规则 / 托管评审。 */
export type OcrSub = 'preview' | 'rule' | 'managed';
/** OCR 调用可选参数集合。 */
export interface OcrArgsInput {
    /** 目标仓库根绝对路径（调用方解析：显式入参 → 当前会话工作目录）；缺省时 ocr 用进程 current dir。 */
    repo?: string;
    from?: string;
    to?: string;
    commit?: string;
    paths?: string[];
    /** 业务上下文，托管评审时提升评审质量（仅 managed 分支透传）。 */
    background?: string;
}
/** 构造 OCR CLI 参数：preview/rule 走 delegate，managed 走 review。
 * preview 默认输出 text，必须显式 --format json 才能拿到可解析输出；
 * managed 恒带 --audience agent（agent 场景标准参数，抑制 progress 输出）。
 * 三子命令一律透传 --repo（preview/rule/review 均支持该 flag，实测 --help）：
 * ocr 探测仓库默认用 current dir，而本插件进程 cwd 不是目标仓库（实测为 ~/.codebuddy，
 * 非 git 仓库）——漏传即稳定报 "Error: <cwd> is not a git repository"。 */
export declare function buildOcrArgs(sub: OcrSub, a: OcrArgsInput): string[];
/** 预览结果归一化结构。 */
export interface PreviewResult {
    mode: string;
    files: {
        path: string;
        status: string;
    }[];
    excluded: {
        path: string;
        reason: string;
    }[];
    mergeBase: string | null;
}
/** 解析 delegate preview 的 JSON 输出（官方字段 reviewable_files/excluded_files/exclude_reason），失败或结构异常时回退 unknown。 */
export declare function parsePreviewJson(stdout: string): PreviewResult;
/** 托管评审结果归一化结构。 */
export interface ManagedResult {
    status: string;
    comments: {
        path: string | null;
        line: number | null;
        severity: string | null;
        message: string;
    }[];
}
/** 解析 managed review 的 JSON 输出，失败时回退 unknown。 */
export declare function parseManagedJson(stdout: string): ManagedResult;
/** 建议切换托管评审的文件数阈值。 */
export declare const SUGGEST_MANAGED_FILES = 50;
/** 文件数严格超过阈值时建议托管评审。 */
export declare function shouldSuggestManaged(fileCount: number): boolean;
/** 托管评审前范围闸：文件数与 diff 行数上限。 */
export declare const OCR_SCOPE_MAX_FILES = 20;
export declare const OCR_SCOPE_MAX_LINES = 800;
/** 范围闸判定：任一维度严格超限即拒绝全量托管评审。 */
export declare function exceedsReviewScope(fileCount: number, lines: number): boolean;
/** 预览输出里的 diff 行数：优先总量，缺失时按 reviewable_files 的增删汇总。 */
export declare function previewLineCount(stdout: string): number;
/** 生成独立评审页命名空间路径：projects/<slug>/reviews/<topic>-<ymd>/。 */
export declare function reviewPagePath(repoSlug: string, topic: string, ymd: string): string;
/** 判定路径是否为合法的独立评审页命名空间路径。 */
export declare function isStandaloneReviewNamespacePath(pagePath: string): boolean;
