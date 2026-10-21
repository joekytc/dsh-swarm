import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools';
export interface PrefetchFileEntry {
    path: string;
    expected: 'exists' | 'absent' | 'content-hash';
    note?: string;
}
/** 源码证据锚：路径 + 行区间 + 原文片段。这是「源码为据」的最小可核验单位：
 *  excerpt 必须是仓库原文（非概括），lines 用 "12" 或 "12-28" 形式。 */
export interface PrefetchEvidence {
    path: string;
    lines?: string;
    excerpt: string;
}
/** 事实点结论：scope 里每个需要查证的问题对应一条 finding。
 *  evidence 为空 = 仓库里确认不到，此时 conclusion 必须写明「未找到/不存在」，禁止猜。 */
export interface PrefetchFinding {
    question: string;
    conclusion: string;
    evidence: PrefetchEvidence[];
}
export interface PrefetchManifest {
    repo: {
        localPath: string;
        remoteUrl?: string;
        branch?: string;
        dirtyFiles: string[];
    };
    files: PrefetchFileEntry[];
    findings?: PrefetchFinding[];
}
/** 预取已核验过的仓库路径集合（files 基线 + findings 证据锚）：供清单引用做反查。 */
export declare function collectManifestPaths(raw: unknown): Set<string>;
/** prefetch 子代理结构化输出的 JSON Schema（经 ctx.subagents.start 的 outputSchema 传入，
 *  由 spawn provider 在子代理侧强制校验；assertObjectJsonSchema 强制子集内：
 *  type/properties/required/items/enum/additionalProperties）。与 validatePrefetchManifest 同源同语义。 */
export declare const PREFETCH_MANIFEST_SCHEMA: ObjectJsonSchema;
export interface PrefetchNormalization {
    manifest: PrefetchManifest;
    /** 被修正/丢弃的字段与原因：随返回体透出，可追溯但不阻断整批预取。 */
    degraded: string[];
}
/** 子代理输出的机械纠偏：只修可安全修复的格式问题（行号写法、命令当路径、缺 excerpt），
 *  不猜内容；修不了的字段丢弃并留痕，让其余事实照常进入聚合。 */
export declare function normalizePrefetchManifest(raw: unknown): PrefetchNormalization;
/** 需求澄清清单 manifest schema 校验（planning-checklist 复用本 schema）：返回错误列表（空数组 = 合法）。 */
export declare function validatePrefetchManifest(raw: unknown): string[];
