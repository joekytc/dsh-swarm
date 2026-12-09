/** 预取已核验过的仓库路径集合（files 基线 + findings 证据锚）：供清单引用做反查。 */
export function collectManifestPaths(raw) {
    const paths = new Set();
    if (typeof raw !== 'object' || raw === null)
        return paths;
    const m = raw;
    if (Array.isArray(m['files'])) {
        for (const f of m['files']) {
            const p = f?.['path'];
            if (typeof p === 'string' && p.trim())
                paths.add(p);
        }
    }
    if (Array.isArray(m['findings'])) {
        for (const f of m['findings']) {
            const evidence = f?.['evidence'];
            if (!Array.isArray(evidence))
                continue;
            for (const e of evidence) {
                const p = e?.['path'];
                if (typeof p === 'string' && p.trim())
                    paths.add(p);
            }
        }
    }
    return paths;
}
/** prefetch 子代理结构化输出的 JSON Schema（经 ctx.subagents.start 的 outputSchema 传入，
 *  由 spawn provider 在子代理侧强制校验；assertObjectJsonSchema 强制子集内：
 *  type/properties/required/items/enum/additionalProperties）。与 validatePrefetchManifest 同源同语义。 */
export const PREFETCH_MANIFEST_SCHEMA = {
    type: 'object',
    properties: {
        repo: {
            type: 'object',
            properties: {
                localPath: { type: 'string' },
                remoteUrl: { type: 'string' },
                branch: { type: 'string' },
                dirtyFiles: { type: 'array', items: { type: 'string' } },
            },
            required: ['localPath', 'dirtyFiles'],
        },
        files: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    path: { type: 'string' },
                    expected: { type: 'string', enum: ['exists', 'absent', 'content-hash'] },
                    note: { type: 'string' },
                },
                required: ['path', 'expected'],
            },
        },
        findings: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    question: { type: 'string' },
                    conclusion: { type: 'string' },
                    evidence: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {
                                path: { type: 'string' },
                                lines: { type: 'string' },
                                excerpt: { type: 'string' },
                            },
                            required: ['path', 'excerpt'],
                        },
                    },
                },
                required: ['question', 'conclusion', 'evidence'],
            },
        },
    },
    required: ['repo', 'files'],
};
const EXPECTED_VALUES = new Set(['exists', 'absent', 'content-hash']);
/** 单条 evidence 最多展开的行号段数：逗号列表是常见写法，全收会让证据体失控。 */
const MAX_LINES_PER_EVIDENCE = 8;
/** 路径形态判定：命令串（`ls -la`、`git status`）和空串不算证据锚。
 *  子代理偶尔把「执行了什么」写成 path，导致清单引用一个不存在的文件锚。 */
function isPathLike(path) {
    const text = path.trim();
    if (!text)
        return false;
    if (/\s/.test(text))
        return false;
    return !/^(?:ls|ll|git|grep|rg|find|cat|head|tail|wc|sed|awk|echo|printf)\b/i.test(text);
}
/** 行号宽松识别：`12`、`12-28` 原样；`147,151,154`、`24 40` 拆成多段；无法识别的返回 null（保留 path 锚）。 */
function normalizeLines(raw) {
    if (typeof raw !== 'string')
        return null;
    const text = raw.trim();
    if (!text)
        return null;
    if (/^\d+(-\d+)?$/.test(text))
        return [text];
    const valid = text.split(/[,，、;；\s]+/).filter((t) => /^\d+(-\d+)?$/.test(t));
    return valid.length > 0 ? valid.slice(0, MAX_LINES_PER_EVIDENCE) : null;
}
/** 子代理输出的机械纠偏：只修可安全修复的格式问题（行号写法、命令当路径、缺 excerpt），
 *  不猜内容；修不了的字段丢弃并留痕，让其余事实照常进入聚合。 */
export function normalizePrefetchManifest(raw) {
    const degraded = [];
    if (typeof raw !== 'object' || raw === null) {
        return { manifest: { repo: { localPath: '', dirtyFiles: [] }, files: [] }, degraded: ['manifest is not an object'] };
    }
    const m = raw;
    const repoRaw = (typeof m['repo'] === 'object' && m['repo'] !== null ? m['repo'] : {});
    const repo = {
        localPath: typeof repoRaw['localPath'] === 'string' ? repoRaw['localPath'] : '',
        ...(typeof repoRaw['remoteUrl'] === 'string' ? { remoteUrl: repoRaw['remoteUrl'] } : {}),
        ...(typeof repoRaw['branch'] === 'string' ? { branch: repoRaw['branch'] } : {}),
        dirtyFiles: Array.isArray(repoRaw['dirtyFiles'])
            ? repoRaw['dirtyFiles'].filter((f) => typeof f === 'string')
            : [],
    };
    const files = [];
    if (Array.isArray(m['files'])) {
        for (const [i, f] of m['files'].entries()) {
            if (typeof f !== 'object' || f === null) {
                degraded.push(`files[${i}] dropped: not an object`);
                continue;
            }
            const e = f;
            const path = typeof e['path'] === 'string' ? e['path'].trim() : '';
            const expected = e['expected'];
            if (!isPathLike(path)) {
                degraded.push(`files[${i}] dropped: non-path ${JSON.stringify(e['path'])}`);
                continue;
            }
            if (typeof expected !== 'string' || !EXPECTED_VALUES.has(expected)) {
                degraded.push(`files[${i}] (${path}) dropped: invalid expected ${JSON.stringify(expected)}`);
                continue;
            }
            files.push({ path, expected: expected, ...(typeof e['note'] === 'string' ? { note: e['note'] } : {}) });
        }
    }
    const findings = [];
    if (Array.isArray(m['findings'])) {
        for (const [i, f] of m['findings'].entries()) {
            if (typeof f !== 'object' || f === null) {
                degraded.push(`findings[${i}] dropped: not an object`);
                continue;
            }
            const finding = f;
            const question = typeof finding['question'] === 'string' ? finding['question'].trim() : '';
            const conclusion = typeof finding['conclusion'] === 'string' ? finding['conclusion'].trim() : '';
            if (!question || !conclusion) {
                degraded.push(`findings[${i}] dropped: empty question/conclusion`);
                continue;
            }
            const evidence = [];
            const rawEvidence = Array.isArray(finding['evidence']) ? finding['evidence'] : [];
            if (!Array.isArray(finding['evidence']))
                degraded.push(`findings[${i}].evidence reset to []: not an array`);
            for (const [j, e] of rawEvidence.entries()) {
                if (typeof e !== 'object' || e === null) {
                    degraded.push(`findings[${i}].evidence[${j}] dropped: not an object`);
                    continue;
                }
                const ev = e;
                const path = typeof ev['path'] === 'string' ? ev['path'].trim() : '';
                const excerpt = typeof ev['excerpt'] === 'string' ? ev['excerpt'] : '';
                if (!isPathLike(path)) {
                    degraded.push(`findings[${i}].evidence[${j}] dropped: non-path ${JSON.stringify(ev['path'])}`);
                    continue;
                }
                if (!excerpt.trim()) {
                    degraded.push(`findings[${i}].evidence[${j}] (${path}) dropped: empty excerpt`);
                    continue;
                }
                const ranges = normalizeLines(ev['lines']);
                if (ev['lines'] !== undefined && ranges === null) {
                    degraded.push(`findings[${i}].evidence[${j}] (${path}) lines dropped: ${JSON.stringify(ev['lines'])}`);
                }
                if (ranges === null || ranges.length === 0) {
                    evidence.push({ path, excerpt });
                }
                else {
                    for (const lines of ranges)
                        evidence.push({ path, lines, excerpt });
                }
            }
            findings.push({ question, conclusion, evidence });
        }
    }
    return { manifest: { repo, files, ...(findings.length > 0 ? { findings } : {}) }, degraded };
}
/** 需求澄清清单 manifest schema 校验（planning-checklist 复用本 schema）：返回错误列表（空数组 = 合法）。 */
export function validatePrefetchManifest(raw) {
    const errors = [];
    if (typeof raw !== 'object' || raw === null)
        return ['manifest must be an object'];
    const m = raw;
    const repo = m['repo'];
    if (typeof repo !== 'object' || repo === null) {
        errors.push('manifest.repo required');
    }
    else {
        const r = repo;
        if (typeof r['localPath'] !== 'string' || r['localPath'].trim().length === 0) {
            errors.push(`manifest.repo.localPath required (got: ${JSON.stringify(r['localPath'])})`);
        }
        if (!Array.isArray(r['dirtyFiles']))
            errors.push('manifest.repo.dirtyFiles must be an array');
    }
    if (!Array.isArray(m['files'])) {
        errors.push('manifest.files must be an array');
    }
    else {
        // files[] 逐条错误先收集再聚合（2026-09-21：26 条同文错误墙稀释有效信息，模型只见截断前几条）。
        // 完全相同的消息合并为 "<msg> ×N"，不同消息保持原样与原序。
        const fileErrors = [];
        for (const f of m['files']) {
            if (typeof f !== 'object' || f === null) {
                fileErrors.push('manifest.files entry must be an object');
                continue;
            }
            const e = f;
            if (typeof e['path'] !== 'string' || e['path'].trim().length === 0) {
                fileErrors.push(`manifest.files[].path (got: ${JSON.stringify(e['path'])})`);
            }
            if (typeof e['expected'] !== 'string' || !EXPECTED_VALUES.has(e['expected'])) {
                fileErrors.push(`manifest.files[].expected (got: ${JSON.stringify(e['expected'])})`);
            }
            if (e['expected'] === 'content-hash' && (typeof e['note'] !== 'string' || e['note'].trim().length === 0)) {
                fileErrors.push(`manifest.files[].note required for content-hash (got: ${JSON.stringify(e['note'])})`);
            }
        }
        errors.push(...tallyIdentical(fileErrors));
    }
    // findings（可选段）：存在则逐条锁形状。空 evidence 合法（= 仓库里确认不到），
    // 但 excerpt 必须非空——没有原文就不算证据，防止模型拿概括冒充实证。
    if (m['findings'] !== undefined) {
        if (!Array.isArray(m['findings'])) {
            errors.push('manifest.findings must be an array when present');
        }
        else {
            m['findings'].forEach((f, i) => {
                if (typeof f !== 'object' || f === null) {
                    errors.push(`manifest.findings[${i}] must be an object`);
                    return;
                }
                const finding = f;
                for (const key of ['question', 'conclusion']) {
                    if (typeof finding[key] !== 'string' || finding[key].trim() === '') {
                        errors.push(`manifest.findings[${i}].${key} must be a non-empty string (got: ${JSON.stringify(finding[key])})`);
                    }
                }
                const evidence = finding['evidence'];
                if (!Array.isArray(evidence)) {
                    errors.push(`manifest.findings[${i}].evidence must be an array (empty [] when the fact is absent)`);
                    return;
                }
                evidence.forEach((e, j) => {
                    if (typeof e !== 'object' || e === null) {
                        errors.push(`manifest.findings[${i}].evidence[${j}] must be an object`);
                        return;
                    }
                    const ev = e;
                    if (typeof ev['path'] !== 'string' || ev['path'].trim() === '') {
                        errors.push(`manifest.findings[${i}].evidence[${j}].path must be repo-relative and non-empty (got: ${JSON.stringify(ev['path'])})`);
                    }
                    if (typeof ev['excerpt'] !== 'string' || ev['excerpt'].trim() === '') {
                        errors.push(`manifest.findings[${i}].evidence[${j}].excerpt must be verbatim source text, not a summary (got: ${JSON.stringify(ev['excerpt'])})`);
                    }
                    if (ev['lines'] !== undefined && (typeof ev['lines'] !== 'string' || !/^\d+(-\d+)?$/.test(ev['lines']))) {
                        errors.push(`manifest.findings[${i}].evidence[${j}].lines must be "12" or "12-28" (got: ${JSON.stringify(ev['lines'])})`);
                    }
                });
            });
        }
    }
    return errors;
}
/** 相同消息聚合计数：["a","a","b"] → ["a ×2","b"]。domain 纯函数，无副作用。 */
function tallyIdentical(messages) {
    const counts = new Map();
    for (const msg of messages)
        counts.set(msg, (counts.get(msg) ?? 0) + 1);
    return [...counts.entries()].map(([msg, n]) => (n > 1 ? `${msg} ×${n}` : msg));
}
