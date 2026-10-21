/** 构造 OCR CLI 参数：preview/rule 走 delegate，managed 走 review。
 * preview 默认输出 text，必须显式 --format json 才能拿到可解析输出；
 * managed 恒带 --audience agent（agent 场景标准参数，抑制 progress 输出）。
 * 三子命令一律透传 --repo（preview/rule/review 均支持该 flag，实测 --help）：
 * ocr 探测仓库默认用 current dir，而本插件进程 cwd 不是目标仓库（实测为 ~/.codebuddy，
 * 非 git 仓库）——漏传即稳定报 "Error: <cwd> is not a git repository"。 */
export function buildOcrArgs(sub, a) {
    if (sub === 'preview') {
        const args = ['delegate', 'preview', '--format', 'json'];
        if (a.commit)
            args.push('--commit', a.commit);
        else if (a.from || a.to) {
            if (a.from)
                args.push('--from', a.from);
            if (a.to)
                args.push('--to', a.to);
        }
        if (a.repo)
            args.push('--repo', a.repo);
        return args;
    }
    if (sub === 'rule') {
        const args = ['delegate', 'rule', ...(a.paths ?? [])];
        if (a.repo)
            args.push('--repo', a.repo);
        return args;
    }
    const args = ['review'];
    if (a.commit)
        args.push('--commit', a.commit);
    else if (a.from || a.to) {
        if (a.from)
            args.push('--from', a.from);
        if (a.to)
            args.push('--to', a.to);
    }
    args.push('--format', 'json', '--audience', 'agent');
    if (a.background)
        args.push('--background', a.background);
    if (a.repo)
        args.push('--repo', a.repo);
    return args;
}
/** 解析失败的兜底结果。 */
const UNKNOWN_PREVIEW = { mode: 'unknown', files: [], excluded: [], mergeBase: null };
function isRecord(v) {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}
/** 元素字段别名读取（path/filePath）。 */
function pathOf(el) {
    return String(el.path ?? el.filePath ?? '');
}
function asArray(v) {
    return Array.isArray(v) ? v.filter(isRecord) : [];
}
/** 解析 delegate preview 的 JSON 输出（官方字段 reviewable_files/excluded_files/exclude_reason），失败或结构异常时回退 unknown。 */
export function parsePreviewJson(stdout) {
    let obj;
    try {
        obj = JSON.parse(stdout);
    }
    catch {
        return UNKNOWN_PREVIEW;
    }
    if (!isRecord(obj))
        return UNKNOWN_PREVIEW;
    const mergeBase = obj.merge_base ?? obj.mergeBase;
    return {
        mode: String(obj.mode ?? 'unknown'),
        files: asArray(obj.reviewable_files).map((el) => ({ path: pathOf(el), status: String(el.status ?? '') })),
        excluded: asArray(obj.excluded_files).map((el) => ({ path: pathOf(el), reason: String(el.exclude_reason ?? '') })),
        mergeBase: mergeBase == null ? null : String(mergeBase),
    };
}
/** 解析 managed review 的 JSON 输出，失败时回退 unknown。 */
export function parseManagedJson(stdout) {
    let obj;
    try {
        obj = JSON.parse(stdout);
    }
    catch {
        return { status: 'unknown', comments: [] };
    }
    if (!isRecord(obj))
        return { status: 'unknown', comments: [] };
    const comments = asArray(obj.comments).map((el) => {
        // 官方 schema 行号字段为 snake_case start_line，line/startLine 仅作容错别名
        const rawLine = el.start_line ?? el.line ?? el.startLine;
        const line = Number(rawLine);
        const message = String(el.content ?? el.message ?? el.body ?? '');
        return {
            path: el.path == null && el.filePath == null ? null : pathOf(el),
            line: Number.isNaN(line) ? null : line,
            severity: el.severity == null && el.level == null ? null : String(el.severity ?? el.level),
            message: message.slice(0, 2000),
        };
    });
    return { status: String(obj.status ?? 'unknown'), comments };
}
/** 建议切换托管评审的文件数阈值。 */
export const SUGGEST_MANAGED_FILES = 50;
/** 文件数严格超过阈值时建议托管评审。 */
export function shouldSuggestManaged(fileCount) {
    return fileCount > SUGGEST_MANAGED_FILES;
}
/** 托管评审前范围闸：文件数与 diff 行数上限。 */
export const OCR_SCOPE_MAX_FILES = 20;
export const OCR_SCOPE_MAX_LINES = 800;
/** 范围闸判定：任一维度严格超限即拒绝全量托管评审。 */
export function exceedsReviewScope(fileCount, lines) {
    return fileCount > OCR_SCOPE_MAX_FILES || lines > OCR_SCOPE_MAX_LINES;
}
/** 预览输出里的 diff 行数：优先总量，缺失时按 reviewable_files 的增删汇总。 */
export function previewLineCount(stdout) {
    let obj;
    try {
        obj = JSON.parse(stdout);
    }
    catch {
        return 0;
    }
    if (!isRecord(obj))
        return 0;
    const total = Number(obj.total_insertions) + Number(obj.total_deletions);
    if (!Number.isNaN(total))
        return total;
    return asArray(obj.reviewable_files).reduce((sum, el) => sum + Number(el.insertions ?? 0) + Number(el.deletions ?? 0), 0);
}
/** 评审主题清洗：小写化，非字母数字连续折叠为 -，去首尾 -，空则回退 review。 */
function sanitizeTopic(topic) {
    const cleaned = topic.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return cleaned || 'review';
}
/** 生成独立评审页命名空间路径：projects/<slug>/reviews/<topic>-<ymd>/。 */
export function reviewPagePath(repoSlug, topic, ymd) {
    return `projects/${repoSlug}/reviews/${sanitizeTopic(topic)}-${ymd}/`;
}
/** 独立评审页命名空间路径匹配规则。 */
const REVIEW_NS_RE = /^projects\/[a-z0-9-]+\/reviews\/[a-z0-9-]+-[0-9]{4}-[0-9]{2}-[0-9]{2}\//;
/** 判定路径是否为合法的独立评审页命名空间路径。 */
export function isStandaloneReviewNamespacePath(pagePath) {
    if (!pagePath || pagePath.startsWith('/') || pagePath.includes('..'))
        return false;
    return REVIEW_NS_RE.test(pagePath);
}
