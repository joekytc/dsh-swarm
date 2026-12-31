import { buildMemoryIndexBlock, weightedRank } from '../domain/memory.js';
import { resolvePlanningRepoTarget } from '../domain/planning-repo-target.js';
import { isAllowedRepoEvidencePagePath } from './page-path.js';
const TIMEOUT_MS = 6_000;
/** Critical checklist lookup gets its own budget: a false "no checklist" costs a whole chain start. */
const CHECKLIST_SEARCH_TIMEOUT_MS = 15_000;
class ChecklistSearchTimeoutError extends Error {
    constructor() {
        super('checklist search timed out');
        this.name = 'ChecklistSearchTimeoutError';
    }
}
async function withTimeout(p) {
    try {
        return await Promise.race([p, new Promise((resolve) => setTimeout(() => resolve(null), TIMEOUT_MS))]);
    }
    catch {
        return null;
    }
}
async function withStrictTimeout(p, ms) {
    let timer;
    try {
        return await Promise.race([
            p,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new ChecklistSearchTimeoutError()), ms);
            }),
        ]);
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}
/** 路1 范围：remote = 当前仓库项目级 learnings（workspaceDir 空 → 无范围匹配；全局 learnings 命名空间已断代）；
 *  local = wiki/synthesis/learnings/。 */
function isScopedLearning(path, repoSlug, kbMode = 'remote') {
    if (kbMode === 'local')
        return path.startsWith('wiki/synthesis/learnings/');
    return !!repoSlug
        && isAllowedRepoEvidencePagePath(path, repoSlug)
        && path.startsWith(`projects/${repoSlug}/learnings/`);
}
function remoteRepoSlug(workspaceDir) {
    const target = resolvePlanningRepoTarget(workspaceDir);
    return target.kind === 'resolved' ? target.repoSlug : null;
}
export async function recallLearningIndex(wiki, opts) {
    const kbMode = opts.kbMode ?? 'remote';
    const repoSlug = kbMode === 'local' ? null : remoteRepoSlug(opts.workspaceDir);
    if (kbMode === 'remote' && !repoSlug)
        return [];
    if (opts.requirementName) {
        const r = await withTimeout(wiki.search(opts.requirementName));
        if (!r)
            return [];
        return weightedRank(r.filter((x) => isScopedLearning(x.path, repoSlug, kbMode)), (x) => x.score, (x) => x.mtime);
    }
    const r = await withTimeout(wiki.search('【Learning】'));
    if (!r)
        return [];
    return r.filter((x) => isScopedLearning(x.path, repoSlug, kbMode)).sort((a, b) => b.mtime - a.mtime);
}
export async function recallDocIndex(wiki, opts) {
    if (!opts.requirementName)
        return [];
    const kbMode = opts.kbMode ?? 'remote';
    const repoSlug = kbMode === 'local' ? null : remoteRepoSlug(opts.workspaceDir);
    if (kbMode === 'remote' && !repoSlug)
        return [];
    const r = await withTimeout(wiki.search(opts.requirementName));
    if (!r)
        return [];
    return r
        .filter((x) => kbMode === 'local'
        ? x.path.startsWith('wiki/') && !isScopedLearning(x.path, repoSlug, 'local')
        : repoSlug !== null && isAllowedRepoEvidencePagePath(x.path, repoSlug) && !isScopedLearning(x.path, repoSlug, 'remote'))
        .sort((a, b) => b.score - a.score);
}
export async function recallMemoryIndex(wiki, opts) {
    if (opts.kbMode !== 'local' && !remoteRepoSlug(opts.workspaceDir))
        return null;
    const [learnings, docs] = await Promise.all([
        recallLearningIndex(wiki, { requirementName: opts.requirementName, workspaceDir: opts.workspaceDir, kbMode: opts.kbMode }),
        recallDocIndex(wiki, { requirementName: opts.requirementName, workspaceDir: opts.workspaceDir, kbMode: opts.kbMode }),
    ]);
    const learningEntries = learnings.slice(0, Math.ceil(opts.maxEntries / 2)).map((r) => ({ kind: 'learning', title: r.title, path: r.path }));
    const docEntries = docs.slice(0, opts.maxEntries - learningEntries.length).map((r) => ({ kind: 'doc', title: r.title, path: r.path }));
    return buildMemoryIndexBlock([...learningEntries, ...docEntries]);
}
/** /openspec: 恢复路径复用：搜【需求】候选清单页（pagePrefix 前缀 top5；local 调用方传 wiki/queries/checklists/）。 */
export async function searchChecklists(wiki, pagePrefix = 'projects/') {
    const outcome = await searchChecklistsResult(wiki, pagePrefix);
    return outcome.ok ? outcome.paths : [];
}
/**
 * /openspec: distinguish "search failed/timed out" from "no matching checklist".
 * The old helper collapsed both into an empty array and the route told the model
 * the KB had no page — even when the saved checklist was present but the search
 * exceeded the 6s memory-index budget. One bounded retry; never silently empty.
 */
export async function searchChecklistsResult(wiki, pagePrefix = 'projects/') {
    let last = 'unavailable';
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            const r = await withStrictTimeout(wiki.search('【需求】'), CHECKLIST_SEARCH_TIMEOUT_MS);
            return { ok: true, paths: r.map((x) => x.path).filter((p) => p.startsWith(pagePrefix)) };
        }
        catch (error) {
            last = error instanceof ChecklistSearchTimeoutError ? 'timeout' : 'unavailable';
        }
    }
    return { ok: false, reason: last };
}
