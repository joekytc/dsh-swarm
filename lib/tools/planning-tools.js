import { diffPlanningPolicies, diffPlanningChecklistSupplements, PlanningPolicyApprovalContinuationStore, requestPlanningPolicyApproval, verifyPlanningPolicyApproval } from '../services/tdd-plan-confirmation.js';
import { createRunnerScanArtifactRecord, persistRunnerScanArtifact, readRunnerScanArtifact } from '../services/tdd-plan-preflight.js';
import { canonicalDigest } from '../domain/execution-contract.js';
// src/tools/planning-tools.ts
import { defineTool, ToolArgsError, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import {} from '@deepseek-ai/dsh-util-values';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { LocalKbPageNotFoundError } from '../wiki/local-kb-client.js';
import { collectPlanningSourceRefs, parseChecklistJson, validatePlanningChecklist, validatePolicyCandidateForChecklist, formatChecklistBody, routePrdPlatform, slicePrdMarkdown, REQUIREMENT_CONFIRMATION_CONTRACT } from '../domain/planning-checklist.js';
import { validatePrefetchManifest, normalizePrefetchManifest, collectManifestPaths } from '../domain/prefetch-manifest.js';
import { buildChecklistSlug, KB_PAGE_NAMESPACES_HINT, LOCAL_CHECKLIST_PREFIX, LOCAL_SOURCE_DOCS_PREFIX, LOCAL_LEARNING_BASE, assertLocalKbPagePath, isAllowedRepoEvidencePagePath, parseTrustedPlanningKbPageUrl } from '../wiki/page-path.js';
import { validateLearning, formatLearningBody, buildRepoSlug, countLearningSignals } from '../domain/memory.js';
import { resolveCapabilities, capabilityGaps, MCP_SERVERS } from '../domain/capability.js';
import { createCapabilityProbe, readRuntimeCapabilityFacts } from '../services/capability-probe.js';
import { createCapabilityInstaller } from '../services/capability-installer.js';
import { OCR_PACKAGE, OCR_PACKAGE_VERSION } from '../services/ocr-cli.js';
import { PRESET_IDS } from '../roles/preset-installer.js';
import { resolvePlanningRepoTarget } from '../domain/planning-repo-target.js';
import { cachePrefetchFinding, findReusablePrefetchFinding, normalizePrefetchFact } from './prefetch-cache.js';
/** Resolve persistence ownership from the executing top-level agent, after caller authorization. */
export function planningSessionPrincipal(exec) {
    const session = exec?.agent?.session;
    const id = session?.header?.id ?? session?.id;
    if (!session?.header || typeof id !== 'string' || !id.trim() || id === 'session_main'
        || (typeof session.id === 'string' && session.header.id !== undefined && session.id !== session.header.id)
        || session.header.origin === 'subagent' || (session.header.delegationDepth !== undefined && session.header.delegationDepth !== 0)) {
        throw new Error('[runner-scan-pending-context] Authenticated top-level execution session is required');
    }
    return id;
}
class PrefetchRepoTargetError extends Error {
    target;
    constructor(target) {
        super(target.reason);
        this.name = 'PrefetchRepoTargetError';
        this.target = target;
    }
}
function prefetchTargetFailure(target, planRoute) {
    const nextAction = target.expectedPath
        ? `Retry planning_prefetch now with repoPath "${target.expectedPath}" for every task. Keep this captured target; do not ask a child to choose a repository.`
        : `Run ${planRoute} to capture the target workspace, then retry planning_prefetch. Do not treat this result as repository evidence.`;
    return {
        ok: false,
        retriable: true,
        code: target.code,
        error: `[${target.code}] ${target.reason}`,
        ...(target.expectedPath ? { expectedPath: target.expectedPath } : {}),
        ...(target.actualPath ? { actualPath: target.actualPath } : {}),
        nextAction,
        ...(target.expectedPath ? { example: { scope: '<fact area>', repoPath: target.expectedPath } } : {}),
    };
}
const isWikiError = (e) => e instanceof Error && e.code === 'kb-unreachable';
/** KB 写入重试：仅对 kb-unreachable 重试一次（短退避）；4xx/程序错误不重试。 */
const KB_WRITE_ATTEMPTS = 2;
const KB_RETRY_DELAY_MS = 300;
const PREFETCH_GIT_METADATA_TIMEOUT_MS = 2_000;
async function writeKbWithRetry(write) {
    let last;
    for (let attempt = 1; attempt <= KB_WRITE_ATTEMPTS; attempt += 1) {
        try {
            await write();
            return { ok: true };
        }
        catch (err) {
            last = err;
            if (!isWikiError(err))
                return { ok: false, error: err, attempts: attempt };
            if (attempt < KB_WRITE_ATTEMPTS)
                await new Promise((r) => setTimeout(r, KB_RETRY_DELAY_MS));
        }
    }
    return { ok: false, error: last, attempts: KB_WRITE_ATTEMPTS };
}
function describeKbError(err) {
    const status = err?.status;
    return {
        message: (err instanceof Error ? err.message : String(err)).slice(0, 200),
        ...(typeof status === 'number' ? { status } : {}),
    };
}
function canonicalizePrdSourceUrl(rawUrl) {
    let url;
    try {
        url = new URL(rawUrl);
    }
    catch {
        throw new Error('planning_prd_collect: url must be an absolute HTTP(S) URL');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('planning_prd_collect: url must be an absolute HTTP(S) URL without userinfo');
    }
    return url.href;
}
function throwIfAborted(signal) {
    if (!signal?.aborted)
        return;
    if (signal.reason instanceof Error)
        throw signal.reason;
    const error = new Error('planning_prd_collect: collection cancelled');
    error.name = 'AbortError';
    throw error;
}
async function withAbort(operation, signal) {
    throwIfAborted(signal);
    if (!signal)
        return operation();
    let onAbort;
    const aborted = new Promise((_resolve, reject) => {
        onAbort = () => {
            if (signal.reason instanceof Error)
                reject(signal.reason);
            else {
                const error = new Error('planning_prd_collect: collection cancelled');
                error.name = 'AbortError';
                reject(error);
            }
        };
        signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
        throwIfAborted(signal);
        return await Promise.race([operation(), aborted]);
    }
    finally {
        if (onAbort)
            signal.removeEventListener('abort', onAbort);
    }
}
async function readWikiPageWithAbort(wiki, pagePath, signal) {
    return withAbort(() => wiki.read(pagePath, signal), signal);
}
async function writeWikiPageWithAbort(wiki, pagePath, rawMd, signal) {
    return withAbort(() => wiki.write(pagePath, rawMd, signal), signal);
}
function assertWikiPageRead(value, expectedPath, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`planning_prd_collect: malformed ${label} page read`);
    }
    const result = value;
    if (result.path !== expectedPath || typeof result.rawMd !== 'string' || result.rawMd.includes(String.fromCharCode(0))) {
        throw new Error(`planning_prd_collect: malformed ${label} page read`);
    }
    return { path: result.path, rawMd: result.rawMd };
}
function sha256(value) {
    return createHash('sha256').update(value).digest('hex');
}
/** Refresh only the read-only Git fields needed by a cache-only result. */
function readCurrentGitBaseline(repositoryRoot) {
    const env = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (!key.startsWith('GIT_'))
            env[key] = value;
    }
    env.LC_ALL = 'C';
    const runGit = (args) => execFileSync('git', args, {
        cwd: repositoryRoot,
        encoding: 'utf8',
        timeout: PREFETCH_GIT_METADATA_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
    });
    try {
        const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD']).trim();
        const status = runGit(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
        const records = status.split('\0');
        const dirtyFiles = [];
        for (let i = 0; i < records.length; i += 1) {
            const record = records[i] ?? '';
            if (record.length < 4)
                continue;
            const path = record.slice(3);
            if (path)
                dirtyFiles.push(path);
            // -z emits the original path as a separate following record for renames/copies.
            if (/[RC]/.test(record.slice(0, 2)))
                i += 1;
        }
        if (!branch)
            throw new Error('Git returned an empty branch name');
        return { branch, dirtyFiles: [...new Set(dirtyFiles)].sort() };
    }
    catch (error) {
        const failure = error;
        const detail = String(failure.stderr ?? '').trim() || failure.message || String(error);
        throw new Error(`planning_prefetch: unable to refresh Git metadata for ${repositoryRoot}: ${detail.slice(0, 500)}`);
    }
}
/** planning_prefetch 返回体体积预算：超出即分级降级（compact → anchors），避免宿主截断丢失证据。 */
const PREFETCH_RESULT_CHAR_BUDGET = 30_000;
/** compact 级单个 excerpt 上限（超出追加省略号）。 */
const PREFETCH_EXCERPT_MAX = 300;
/** compact 自适应阶梯：保住“每 finding 一条可复核摘录”的语义，超预算时逐级收短，仍不行才退纯锚点。 */
const PREFETCH_EXCERPT_CAPS = [PREFETCH_EXCERPT_MAX, 200, 120];
/** compact 级每个 finding 保留的原文摘录条数：留一条可复核的关键证据，其余退为 path:lines 锚点。 */
const PREFETCH_EXCERPTS_PER_FINDING = 1;
const PREFETCH_NOTICE_COMPACT = 'Evidence excerpts were reduced to one per finding; remaining evidence keeps path:lines only. Full verbatim excerpts are on the KB page at pagePath. First check whether the returned findings support every required conclusion. Only if a required conclusion remains unsupported, read the exact pagePath through scoped planning_memory_recall with offset 0 and limit up to 8000 Unicode code points, then continue from each returned nextOffset only as needed. Do not reconstruct the path.';
const PREFETCH_NOTICE_ANCHORS = 'All evidence excerpts were omitted for size; only path:lines anchors are returned. Full verbatim excerpts are on the KB page at pagePath. First check whether the returned findings support every required conclusion. Only if a required conclusion remains unsupported, read the exact pagePath through scoped planning_memory_recall with offset 0 and limit up to 8000 Unicode code points, then continue from each returned nextOffset only as needed. Do not reconstruct the path.';
const PREFETCH_NOTICE_PAGE_WRITE_FAILED = 'Evidence excerpts were reduced for size and the KB write failed, so full verbatim evidence is unavailable this run. Re-run planning_prefetch with narrower scopes when the exact source text is required.';
const PREFETCH_NOTICE_BOUNDED = 'Some compact findings, file entries, or baseline details were omitted to keep this response within the size budget. The complete canonical result is on the KB page at pagePath. First check whether the returned findings support every required conclusion. Only if a required conclusion remains unsupported, read the exact pagePath through scoped planning_memory_recall with offset 0 and limit up to 8000 Unicode code points, then continue from each returned nextOffset only as needed. Do not reconstruct the path.';
const MINIMAL_CHECKLIST_EXAMPLE = { checklist: {
        spec: { problem: '<replace with problem>', solution: '<replace with solution>', testing: '<replace with validation>', out_of_scope: '<replace with exclusions>', user_stories: ['<replace with user goal>'], impl_decisions: [] },
        tddPlan: { version: 1, mode: 'tdd', docsOnly: true },
        manifest: { repo: { localPath: '<replace with absolute repository path>', dirtyFiles: [] }, files: [] },
        clarifications: [{ q: '<replace with question>', a: '<replace with confirmed decision>' }], doubts: [],
        sources: [{ type: '其他', url: '', note: '<replace with actual absence reason>' }], prdCollection: [],
    } };
function checklistShape(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return `收到 checklist 类型: ${Array.isArray(raw) ? 'array' : typeof raw}`;
    const rows = [];
    const visit = (obj, prefix, depth) => {
        for (const key of Object.keys(obj).slice(0, Array.isArray(obj) ? 3 : 20)) {
            if (rows.length >= 100)
                return;
            const value = obj[key];
            const path = Array.isArray(obj) ? `${prefix}[${key}]` : `${prefix}${prefix ? '.' : ''}${key.replace(/[^\w-]/g, '?').slice(0, 60)}`;
            const size = typeof value === 'string' || Array.isArray(value) ? value.length : value && typeof value === 'object' ? Object.keys(value).length : undefined;
            rows.push(`${path}:${Array.isArray(value) ? 'array' : typeof value}${size === undefined ? '' : `(${size})`}${typeof value === 'string' && value.length > 2000 ? ' 超长' : ''}`);
            if (depth < 5 && value && typeof value === 'object')
                visit(value, path, depth + 1);
        }
    };
    visit(raw, '', 0);
    return `收到字段及长度: ${rows.join(', ')}`;
}
function examplePlaceholders(raw) {
    const fields = [];
    const visit = (value, path) => {
        if (typeof value === 'string' && /^<replace with [^<>]+>$/.test(value))
            fields.push([path, value]);
        else if (Array.isArray(value))
            value.forEach((v, i) => visit(v, `${path}[${i}]`));
        else if (value && typeof value === 'object')
            Object.entries(value).forEach(([k, v]) => visit(v, `${path}.${k}`));
    };
    const c = raw;
    const spec = c?.spec;
    for (const key of ['problem', 'solution', 'testing', 'out_of_scope', 'user_stories'])
        visit(spec?.[key], `checklist.spec.${key}`);
    if (Array.isArray(c?.clarifications))
        c.clarifications.forEach((item, i) => {
            const entry = item;
            visit(entry?.q, `checklist.clarifications[${i}].q`);
            visit(entry?.a, `checklist.clarifications[${i}].a`);
        });
    if (Array.isArray(c?.sources))
        c.sources.forEach((item, i) => visit(item?.note, `checklist.sources[${i}].note`));
    const repo = c?.manifest?.repo;
    visit(repo?.localPath, 'checklist.manifest.repo.localPath');
    return fields.map(([path]) => `示例占位符 ${path} 必须替换为实际内容`);
}
function withChecklistDiagnostics(tool) {
    const execute = tool.execute;
    return {
        ...tool,
        async execute(args, exec) {
            if (validateJsonSchemaValue(tool.parameters, args, '').length === 0) {
                return execute.call(tool, args, exec);
            }
            try {
                return await execute.call(tool, args, exec);
            }
            catch (error) {
                if (!(error instanceof ToolArgsError))
                    throw error;
                const checklist = args?.checklist;
                const hint = typeof checklist === 'string'
                    ? 'checklist 必须是 JSON 对象，不要传 JSON 字符串。移除外层序列化，直接传对象。'
                    : '请逐项修正以上字段路径；必填字段不能用其他字段代替。';
                throw new ToolArgsError([...error.violations, `缺少必填或形状/值域错误。${checklistShape(checklist)}`, hint]);
            }
        },
    };
}
/** 主 agent 规划期工具：需求澄清清单落库（KB 优先/临时目录兜底）+ 只读仓库预取（子代理）。 */
export function buildPlanningTools(deps) {
    const local = deps.kbMode === 'local';
    // checklist 前缀双模式：remote → projects/<repoSlug>/checklists/（repoSlug 段在 pagePath 拼接）；
    // local → wiki/queries/checklists/（local 时 LocalWikiClient.write 仅接受 wiki/** 相对路径，projects/ 会被 kb-rejected）
    const pagePrefix = deps.pagePrefix ?? 'projects/';
    const checklistPrefix = local ? LOCAL_CHECKLIST_PREFIX : pagePrefix;
    const session = deps.ownerSessionId ?? 'session_main';
    // 服务端“已预取路径”累计集：evidence 反查的事实源，避免依赖模型手抄 manifest（实测漏 findings 导致真证据被拒）。
    const prefetchedPaths = new Map();
    const hardMcpDependenciesBySession = new Map();
    const priorChecklistErrors = new Map();
    const PREFETCH_PATH_CAP = 5000;
    const recordPrefetchPaths = (paths) => {
        const set = prefetchedPaths.get(session) ?? new Set();
        for (const p of paths) {
            if (set.size >= PREFETCH_PATH_CAP)
                break;
            set.add(p);
        }
        prefetchedPaths.set(session, set);
    };
    const SWARM_NEXT_STEP = '向用户征求确认；仅当用户回复含明确肯定语义（确认/开干/开跑/开始/go 等）才调 kanban_route{intent:\'openspec\'} 建链；模糊、岔开话题、只提修改意见 = 未确认，继续澄清。禁止未确认建链。';
    const swarmNext = () => (deps.flowMode?.() === 'swarm' ? { nextStep: SWARM_NEXT_STEP } : {});
    // 能力探测只发生在澄清阶段；/openspec 与角色会话只读清单里冻结的快照。
    const ocrPackage = deps.ocrPackage ?? { packageName: OCR_PACKAGE, version: OCR_PACKAGE_VERSION };
    const requiredPresets = deps.requiredPresets ?? [...PRESET_IDS];
    const probe = deps.probe ?? createCapabilityProbe({ requiredPresets, hardMcpDependencies: deps.hardMcpDependencies, ocrPackage });
    const installer = deps.installer ?? createCapabilityInstaller();
    const probeCapabilities = async (repo, workspaceDir, hardMcpDependencies, exec) => {
        const runtime = exec?.agent
            ? await (deps.runtimeCapabilities ?? readRuntimeCapabilityFacts)(exec.agent)
            : undefined;
        const probed = await probe.probe(repo, {
            workspaceDir,
            ...(runtime ? { mcpServers: runtime.mcpServers, registeredPresets: runtime.registeredPresets } : {}),
            requiredPresets,
            hardMcpDependencies,
            ocrPackage,
        });
        const finalRequiredPresets = deps.requiredPresets ?? probed.requiredPresets;
        const gate = resolveCapabilities({
            ...probed,
            workspaceDir,
            requiredPresets: finalRequiredPresets,
            hardMcpDependencies,
            ocrPackage: deps.ocrPackage ?? probed.ocrPackage ?? ocrPackage,
        });
        return { gate, requiredPresets: finalRequiredPresets, hardMcpDependencies };
    };
    const blockedCapabilityError = (gate, requiredPresets, hardMcpDependencies) => {
        const reasons = [
            ...capabilityGaps(gate.snapshot),
            ...requiredPresets.filter((id) => !gate.snapshot.presets.registered.includes(id)).map((id) => '必需 preset 未注册：' + id),
            ...hardMcpDependencies.filter((name) => !gate.snapshot.mcp[name]).map((name) => '必需 MCP 未注册：' + name),
        ];
        return '[capability-required] 硬依赖缺失，禁止开干：' + [...new Set(reasons)].join('；')
            + '。处理：1) 先 ' + deps.prefixRoutes.plan + ' <需求描述> 捕获工作区；2) 必需 preset 由插件启动期安装/注册，重载插件后重试；'
            + '3) 必需 MCP 在宿主配置后重试；4) 修复后重新 planning_checklist_save（会重新探测并冻结快照）。';
    };
    return [
        withChecklistDiagnostics(defineTool({
            name: 'planning_checklist_save',
            description: 'Save the converged requirement-clarification checklist (structured schema) to KB, falling back to a temp dir if KB is unreachable. Optional policyCandidate is an untrusted P/user proposal, not approval: it must match the checklist repository, confirmed target branch, user stories, TDD dependencies and cited source files; the top-level human session must explicitly approve the exact candidate through userQuestions and the injected ContractArtifactStore must persist/read back the receipt before any checklist write. When contracts.v2Admission is acceptance/open, provide this candidate unless the checklist already carries a verified executionContract; otherwise the save is rejected. Never provide executionContract directly. If store/UI is unavailable, or confirmation is cancelled, timed out, malformed or changed, nothing is saved. restoreRef (optional) = existing KB page path to overwrite in place; a stored matching approval is verified and reused without asking again. A verified v2 contract remains blocked from /openspec admission until T16. On schema/domain errors, correct every reported field path; never retry unchanged payload. Example is only for a docs-only task with no PRD and no source; replace every placeholder with actual facts and use the correct TDD branch for the real task.\nMINIMAL_EXAMPLE: ' + JSON.stringify(MINIMAL_CHECKLIST_EXAMPLE) + '\n',
            // 参数用官方类型化 schema（dsh-tools DSL：显式 object 必须声明 additionalProperties）在运行时
            // 强制形状（ToolArgsError/INVALID_ARGS 带"路径+期望+enum"violation）；{type:'json'} 仅注解不
            // 约束，曾致 spec 数组/双重编码/expected 词表错三连发（2026-09-21 销服一体清单案例，7 轮失败）。
            // schema 表达不了的语义（非空、确切键名、expected 语义映射）仍由 description + validatePlanningChecklist 承担。
            parameters: {
                checklist: {
                    type: 'object', required: true, additionalProperties: true,
                    description: 'Structured PlanningChecklist. Shape is runtime-enforced by this schema; semantics not expressible in schema live in the description below.',
                    properties: {
                        requirementName: { type: 'string', description: 'Optional; page title 【需求】 source, same as task-card title' },
                        hardMcpDependencies: {
                            type: 'array',
                            description: 'Optional hard MCP dependencies for this task; omission and [] both mean none. Only a missing listed server blocks saving; optional MCPs are omitted.',
                            items: { type: 'string', enum: [...MCP_SERVERS] },
                        },
                        runnerScanRef: {
                            type: 'object', additionalProperties: false,
                            description: 'Optional ArtifactRef returned after a blocked RunnerScan. Copy it unchanged into the next candidate checklist; saved checklists retain it for exact restore verification.',
                            properties: {
                                path: { type: 'string', required: true },
                                sha256: { type: 'string', required: true },
                                mediaType: { type: 'string', required: true, enum: ['application/json'] },
                                complete: { type: 'boolean', required: true, enum: [true] },
                            },
                        },
                        tddPlan: {
                            type: 'object', required: true, additionalProperties: false,
                            description: 'Required for every new save: TddPlan v1 disposition. mode=tdd needs existingRunner or plan (existingRunner wins when both exist), or docsOnly=true without either. mode=unavailable forbids runners/plan/docsOnly=true and requires concrete reason+evidence. Omit inactive branches, never null. No runner or multiple languages alone does not justify unavailable. Save performs a read-only target-repository preflight; conflicts return before KB write and require a light human confirmation.',
                            properties: {
                                version: { type: 'number', required: true, enum: [1], description: 'TddPlan contract version: exactly 1.' },
                                mode: { type: 'string', required: true, enum: ['tdd', 'unavailable'], description: 'Use tdd for existing runner, bootstrap plan, or docsOnly; unavailable only when evidence proves no safe runnable path.' },
                                existingRunner: {
                                    type: 'object', additionalProperties: false,
                                    description: 'Reuse an evidenced existing runner without migrating it. All fields are required when this branch is present.',
                                    properties: {
                                        runner: { type: 'string', required: true, description: 'Existing runner name.' },
                                        command: { type: 'array', required: true, items: { type: 'string' }, description: 'Non-empty single-command argv; placeholders such as {testFile} allowed, no shell operators.' },
                                        source: { type: 'string', required: true, description: 'Existing safe repo-relative path#anchor, e.g. package.json#scripts.test; must exist in baseline.' },
                                        testPattern: { type: 'array', required: true, items: { type: 'string' }, description: 'Non-empty safe repo-relative test glob patterns.' },
                                        evidence: { type: 'array', required: true, items: { type: 'string' }, description: 'Non-empty evidence anchors from planning_prefetch: manifests, scripts/config/test paths and CI commands.' },
                                    },
                                },
                                plan: {
                                    type: 'object', additionalProperties: false,
                                    description: 'No evidenced runner: propose the least-change runnable bootstrap for the evidenced stack, show dependencies and bootstrap impact for human approval. Vite family defaults to Vitest. Every field below is required for new saves.',
                                    properties: {
                                        runner: { type: 'string', required: true, description: 'Proposed runner justified by repository evidence.' },
                                        command: { type: 'array', required: true, items: { type: 'string' }, description: 'Non-empty single-command argv to run the tests; no shell operators.' },
                                        source: { type: 'string', required: true, description: 'Safe relative path#anchor owned by writeFiles or devDependencies, e.g. package.json#devDependencies.vitest.' },
                                        devDependencies: { type: 'object', required: true, additionalProperties: true, description: 'Dependency-name to non-empty version-string map; {} if no new dependency. Keys must match installCommand dependency set.' },
                                        writeFiles: {
                                            type: 'array', required: true,
                                            description: 'Bootstrap file whitelist; [] when none. Full content and matching lowercase SHA-256 are required per file.',
                                            items: {
                                                type: 'object', additionalProperties: false,
                                                properties: {
                                                    path: { type: 'string', required: true, description: 'Safe repo-relative bootstrap path.' },
                                                    content: { type: 'string', required: true, description: 'Complete non-empty file content.' },
                                                    sha256: { type: 'string', required: true, description: '64 lowercase hex SHA-256 characters matching content exactly.' },
                                                },
                                            },
                                        },
                                        testFiles: { type: 'array', required: true, items: { type: 'string' }, description: 'Non-empty safe repo-relative test path whitelist.' },
                                        implementationFiles: { type: 'array', required: true, items: { type: 'string' }, description: 'Every new business source path allowed by the gate, separate from writeFiles/testFiles; [] when none.' },
                                        testSkeleton: { type: 'string', required: true, description: 'Safe repo-relative test skeleton path.' },
                                        installCommand: { type: 'array', required: true, items: { type: 'string' }, description: 'Non-empty project-local install argv; no sudo/global flags. Dependency set must equal devDependencies keys.' },
                                        probeCommand: { type: 'array', required: true, items: { type: 'string' }, description: 'Non-empty single-command argv proving runner is runnable after bootstrap.' },
                                    },
                                },
                                docsOnly: { type: 'boolean', description: 'true only for pure docs/config changes with mode=tdd; forbids existingRunner/plan and new code, dependencies, scripts, test/build configuration.' },
                                unavailable: {
                                    type: 'object', additionalProperties: false,
                                    description: 'Required only with mode=unavailable. No existing runner or a multilingual repo alone is insufficient; state concrete environmental blocker and observed evidence for DT approval.',
                                    properties: {
                                        reason: { type: 'string', required: true, description: 'Non-empty concrete reason no safe runnable testing path exists.' },
                                        evidence: { type: 'array', required: true, items: { type: 'string' }, description: 'Non-empty observed facts/command failures supporting the reason, from planning_prefetch.' },
                                    },
                                },
                            },
                        },
                        spec: {
                            type: 'object', required: true, additionalProperties: true,
                            description: 'Six sections, all required.',
                            properties: {
                                problem: { type: 'string', required: true, description: 'ONE coherent multi-line text (non-empty), never an array' },
                                solution: { type: 'string', required: true, description: 'ONE coherent multi-line text (non-empty), never an array' },
                                testing: { type: 'string', required: true, description: 'ONE coherent multi-line text (non-empty), never an array' },
                                out_of_scope: { type: 'string', required: true, description: 'ONE coherent multi-line text (non-empty), never an array' },
                                user_stories: { type: 'array', required: true, items: { type: 'string' }, description: 'Plain strings only; each element ONE sentence "As a <role>, I want <capability>, so that <benefit>"; never objects/nested' },
                                impl_decisions: { type: 'array', required: true, items: { type: 'string' }, description: 'Plain strings only; one decision per element; never objects' },
                            },
                        },
                        manifest: {
                            type: 'object', required: true, additionalProperties: true,
                            description: 'Repo-baseline facts (same shape as planning_prefetch output manifest).',
                            properties: {
                                repo: {
                                    type: 'object', required: true, additionalProperties: true,
                                    properties: {
                                        localPath: { type: 'string', required: true, description: 'Absolute path of the target repo' },
                                        remoteUrl: { type: 'string' },
                                        branch: { type: 'string' },
                                        dirtyFiles: { type: 'array', required: true, items: { type: 'string' }, description: 'Uncommitted changes; [] when clean' },
                                    },
                                },
                                files: {
                                    type: 'array', required: true,
                                    description: 'File baseline; [] when not prefetched.',
                                    items: {
                                        type: 'object', additionalProperties: true,
                                        properties: {
                                            path: { type: 'string', required: true },
                                            expected: { type: 'string', required: true, enum: ['exists', 'absent', 'content-hash'], description: 'What the file IS in the repo, NOT your change intent — never "modify"/"create": plan-to-edit file → "exists" + note「计划修改」; plan-to-create file → "absent" + note「计划新建」' },
                                            note: { type: 'string' },
                                        },
                                    },
                                },
                                findings: {
                                    type: 'array',
                                    description: 'Source evidence from planning_prefetch: one entry per verified fact point. Copy them verbatim from the prefetch manifest; never write evidence without reading the source.',
                                    items: {
                                        type: 'object', additionalProperties: true,
                                        properties: {
                                            question: { type: 'string', required: true },
                                            conclusion: { type: 'string', required: true },
                                            evidence: {
                                                type: 'array', required: true,
                                                items: {
                                                    type: 'object', additionalProperties: true,
                                                    properties: {
                                                        path: { type: 'string', required: true, description: 'Repo-relative path' },
                                                        lines: { type: 'string', description: '"12" or "12-28"' },
                                                        excerpt: { type: 'string', required: true, description: 'Verbatim source text, not a summary' },
                                                    },
                                                },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                        clarifications: {
                            type: 'array', required: true,
                            description: 'Record EVERY Q&A of this planning round; array must be non-empty (recovery rebuild may use {"q":"本轮无澄清（恢复重建）","a":"<来源页>"}).',
                            items: {
                                type: 'object', additionalProperties: true,
                                properties: {
                                    q: { type: 'string', required: true, description: 'Key is exactly "q", not "question"' },
                                    a: { type: 'string', required: true, description: 'Key is exactly "a", not "answer"' },
                                    requirementConfirmation: {
                                        type: 'object', additionalProperties: false,
                                        description: 'Authoritative typed requirement identity. q/a may elaborate it but never replace or contradict it.',
                                        properties: {
                                            version: { type: 'number', required: true, enum: [REQUIREMENT_CONFIRMATION_CONTRACT.version.const] },
                                            type: { type: 'string', required: true, enum: [REQUIREMENT_CONFIRMATION_CONTRACT.type.const] },
                                            decision: { type: 'string', required: true, enum: [...REQUIREMENT_CONFIRMATION_CONTRACT.decision.enum] },
                                            requirementName: { type: 'string', required: true, description: 'Non-empty exact requirement name; normalized NFKC/whitespace/case comparisons use the same domain validator.' },
                                        },
                                    },
                                    evidence: {
                                        type: 'array',
                                        description: 'Optional source anchors backing this decision. Every path MUST already exist in checklist.manifest (files[].path or findings[].evidence[].path) — fabricated paths are rejected.',
                                        items: {
                                            type: 'object', additionalProperties: true,
                                            properties: {
                                                path: { type: 'string', required: true },
                                                lines: { type: 'string', description: '"12" or "12-28"' },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                        doubts: {
                            type: 'array', required: true,
                            items: {
                                type: 'object', additionalProperties: true,
                                properties: {
                                    q: { type: 'string', required: true },
                                    resolved: { type: 'boolean', required: true },
                                    answer: { type: 'string' },
                                },
                            },
                        },
                        risks: {
                            type: 'array',
                            description: 'Optional; register real risks/non-blocking concerns surfaced during clarification; omit or [] when none.',
                            items: {
                                type: 'object', additionalProperties: true,
                                properties: {
                                    description: { type: 'string', required: true },
                                    source: { type: 'string', required: true },
                                    mitigation: { type: 'string', required: true },
                                },
                            },
                        },
                        sources: {
                            type: 'array', required: true,
                            description: 'REQUIRED — requirement source links; if genuinely none, record exactly [{"type":"其他","url":"","note":"无来源+原因"}]',
                            items: {
                                type: 'object', additionalProperties: true,
                                properties: {
                                    type: { type: 'string', required: true, enum: ['TAPD', 'Jira', '其他'], description: 'Source platform' },
                                    url: { type: 'string', description: 'Source link; may be "" when genuinely none (note must then state why)' },
                                    note: { type: 'string', description: 'Why this source / absence reason' },
                                },
                            },
                        },
                        prdCollection: {
                            type: 'array', required: true,
                            description: 'REQUIRED — register EVERY PRD link the user provided; [] only when no PRD link was given; blocked requires blockedReason (登录态|缺技能|404|其他)',
                            items: {
                                type: 'object', additionalProperties: true,
                                properties: {
                                    url: { type: 'string', required: true, description: 'PRD link the user provided' },
                                    platform: { type: 'string', enum: ['feishu', 'wecom', 'modao'], description: 'Optional; auto-routed by domain or LLM-judged' },
                                    status: { type: 'string', required: true, enum: ['collected', 'blocked'], description: 'collection status' },
                                    summary: { type: 'string', required: true, description: 'what was collected + key info + gaps' },
                                    pages: { type: 'array', items: { type: 'string' }, description: 'optional; KB page paths of PRD slices' },
                                    blockedReason: { type: 'string', description: 'required when status="blocked": 登录态 | 缺技能 | 404 | 其他' },
                                    degraded: { type: 'boolean', description: 'optional; screenshot>5MB or write failed → degraded trace' },
                                },
                            },
                        },
                        placeholders: {
                            type: 'array',
                            description: 'Optional; centralized placeholder strategy for backend-not-ready items; omit or [] when none.',
                            items: {
                                type: 'object', additionalProperties: true,
                                properties: {
                                    target: { type: 'string', required: true },
                                    value: { type: 'string', required: true },
                                    replace: { type: 'string', required: true },
                                },
                            },
                        },
                        greenfield: { type: 'boolean', description: 'Optional; true=greenfield (target dir has no .git), D-phase pre-req to git init; false/absent=existing repo' },
                        targetBranch: { type: 'string', description: 'Optional; target branch = source of truth for the diff gate base and the merge target (upstream owns downstream). Whitelist [A-Za-z0-9._/-], no leading dash; empty/absent = not declared (gates fall back to the D-card body TARGET_BRANCH text).' },
                    },
                },
                policyCandidate: {
                    type: 'object', additionalProperties: false,
                    description: 'Optional untrusted PolicyBody candidate from P/user. Exact shape only; every listed field except strictRedAudit is required and additional fields are rejected. When contracts.v2Admission is acceptance/open, provide this candidate unless the checklist already carries a verified executionContract. Targets must match user_stories one-to-one. For TDD, runnerConstraints must include exactly `runner=<runner>; source=<source>; command=<JSON argv>`; docs-only requires `tddPlan.docsOnly=true`. Set strictRedAudit=true only when the user explicitly requires a persisted expected-RED run for every automated item; otherwise a missing RED is recorded for DT as unproven. dependencyGrants must match the TDD plan; environmentEffects must enumerate each writeFile/installCommand. The tool displays the exact body and impact for explicit UI approval. Do not include executionContract or approval receipts here.',
                    properties: {
                        repo: {
                            type: 'object', required: true, additionalProperties: false,
                            properties: {
                                repoDir: { type: 'string', required: true },
                                commonGitDir: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
                                baselineSha: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
                                targetBranch: { type: 'string', required: true },
                            },
                        },
                        targets: {
                            type: 'array', required: true,
                            items: {
                                type: 'object', additionalProperties: false,
                                properties: {
                                    id: { type: 'string', required: true },
                                    text: { type: 'string', required: true },
                                    mandatory: { type: 'boolean', required: true },
                                },
                            },
                        },
                        strictRedAudit: { type: 'boolean', description: 'Optional; true requires a persisted expected-RED run for every automated item.' },
                        runnerConstraints: { type: 'array', required: true, items: { type: 'string' } },
                        dependencyGrants: {
                            type: 'array', required: true,
                            items: {
                                type: 'object', additionalProperties: false,
                                properties: {
                                    name: { type: 'string', required: true },
                                    requestedRange: { type: 'string', required: true },
                                    scope: { type: 'string', required: true, enum: ['project-dev', 'project-prod'] },
                                    installDir: { type: 'string', required: true },
                                },
                            },
                        },
                        environmentEffects: { type: 'array', required: true, items: { type: 'string' } },
                        verificationRequirements: {
                            type: 'array', required: true,
                            items: {
                                type: 'object', additionalProperties: false,
                                properties: {
                                    targetId: { type: 'string', required: true },
                                    layer: { type: 'string', required: true },
                                    method: { type: 'string', required: true, enum: ['automated', 'docs-only', 'approved-gap'] },
                                    gapId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
                                },
                            },
                        },
                        exactFiles: { type: 'array', required: true, items: { type: 'string' } },
                        gaps: {
                            type: 'array', required: true,
                            items: {
                                type: 'object', additionalProperties: false,
                                properties: {
                                    id: { type: 'string', required: true },
                                    targetIds: { type: 'array', required: true, items: { type: 'string' } },
                                    reason: { type: 'string', required: true },
                                    alternatives: { type: 'array', required: true, items: { type: 'string' } },
                                    remainingRisk: { type: 'string', required: true },
                                    environment: { type: 'array', required: true, items: { type: 'string' } },
                                },
                            },
                        },
                        featurePushRequired: { type: 'boolean', required: true },
                    },
                },
                runnerScanRef: {
                    type: 'object', additionalProperties: false,
                    description: 'Optional exact RunnerScan ArtifactRef returned by an earlier blocked save. Required to continue that observed scan; do not reconstruct or edit it.',
                    properties: {
                        path: { type: 'string', required: true },
                        sha256: { type: 'string', required: true },
                        mediaType: { type: 'string', required: true, enum: ['application/json'] },
                        complete: { type: 'boolean', required: true, enum: [true] },
                    },
                },
                restoreRef: { type: 'string', description: 'Optional KB page path to overwrite in place (recovery path); omit for new save' },
            },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = deps.getCaller(exec);
                if (caller.actor !== 'human')
                    throw new Error('permission denied: planning_checklist_save');
                const errors = [...validatePlanningChecklist(args.checklist, { verifiedPaths: prefetchedPaths.get(session), newSave: true }), ...examplePlaceholders(args.checklist)];
                const sessionId = exec?.agent?.session?.header?.id;
                const key = typeof sessionId === 'string' && sessionId ? sessionId : undefined;
                const currentUserProof = key && typeof exec?.callId === 'string'
                    ? deps.runtimeUserInput?.resolveMessage(key, exec.callId, 'planning_checklist_save') ?? null : null;
                if (errors.length > 0) {
                    const ids = [...new Set(errors.map(error => {
                            const path = error.match(/checklist(?:\.[A-Za-z_]+|\[\d+\])+/)?.[0] ?? 'checklist';
                            const category = /required|must be a non-empty|必须替换/.test(error) ? '缺少必填或空值' : /must be|must confirm/.test(error) ? '形状或值域' : '业务规则';
                            return `${category}:${path}`;
                        }))].slice(0, 50);
                    const previous = key ? priorChecklistErrors.get(key) ?? [] : [];
                    if (key) {
                        if (priorChecklistErrors.size >= 100 && !priorChecklistErrors.has(key))
                            priorChecklistErrors.delete(priorChecklistErrors.keys().next().value);
                        priorChecklistErrors.set(key, ids);
                    }
                    const progress = `已解决: ${previous.filter(id => !ids.includes(id)).join(', ') || '无'}; 新增: ${ids.filter(id => !previous.includes(id)).join(', ') || '无'}; 仍存在: ${ids.filter(id => previous.includes(id)).join(', ') || '无'}`;
                    throw new Error('invalid planning checklist: 业务规则或结构违规。' + checklistShape(args.checklist) + '. ' + progress + '. ' + errors.join('; ')
                        + '. Correct every listed field before saving; do not retry an unchanged payload. If correction still fails, summarize the remaining errors and regenerate the checklist or ask the user for help.');
                }
                if (key)
                    priorChecklistErrors.delete(key);
                const submitted = args.checklist;
                if (submitted.tddPlan?.mode === 'tdd' && submitted.tddPlan.plan
                    && !Array.isArray(submitted.tddPlan.plan.implementationFiles)) {
                    throw new Error('invalid planning checklist: checklist.tddPlan.plan.implementationFiles is required; use [] when no new business source file is planned; correct the field before saving, never retry an unchanged payload');
                }
                const wsDir = deps.resolveWorkspaceDir?.() ?? null;
                const target = resolvePlanningRepoTarget(wsDir, submitted.manifest.repo.localPath);
                if (target.kind === 'rejected') {
                    const expected = target.expectedPath ? ` Expected target: ${target.expectedPath}.` : '';
                    const guidance = target.expectedPath
                        ? `Retry ${deps.prefixRoutes.plan} in that workspace and save the checklist there.`
                        : `Run ${deps.prefixRoutes.plan} to capture the target workspace, then save again.`;
                    throw new Error(`[${target.code}] planning_checklist_save: ${target.reason}.${expected} ${guidance}`);
                }
                const checklist = {
                    ...submitted,
                    hardMcpDependencies: submitted.hardMcpDependencies ?? [],
                    manifest: { ...submitted.manifest, repo: { ...submitted.manifest.repo, localPath: target.targetDir } },
                };
                // The page machine payload serializes an absent branch as null.
                if (checklist.targetBranch == null)
                    delete checklist.targetBranch;
                let verifiedBaseline;
                let legacyPolicyBaseline;
                let restoredBaselineChecklist;
                let legacyChecklistRebind = false;
                let legacyPolicyCandidate;
                let restoreRef = args.restoreRef;
                if (restoreRef !== undefined) {
                    const repoSlug = buildRepoSlug(target.targetDir);
                    const safePath = local
                        ? restoreRef.startsWith(checklistPrefix) && !restoreRef.split('/').some(part => part === '.' || part === '..') && !restoreRef.includes('\\')
                        : restoreRef.startsWith(`${pagePrefix}${repoSlug}/checklists/`) && isAllowedRepoEvidencePagePath(restoreRef, repoSlug, pagePrefix)
                            && !restoreRef.split('/').some(part => part === '.' || part === '..') && !restoreRef.includes('\\');
                    if (!safePath)
                        restoreRef = undefined;
                }
                if (restoreRef !== undefined) {
                    if (typeof deps.wiki.read !== 'function')
                        throw new Error('[policy-baseline-read-unavailable] Cannot verify an existing policy without exact checklist readback; nothing was saved.');
                    const page = await deps.wiki.read(restoreRef, exec?.signal);
                    if (!page || page.path !== restoreRef || typeof page.rawMd !== 'string' || !page.rawMd.trim()) {
                        throw new Error('[policy-baseline-readback-invalid] Saved checklist could not be read from the exact restoreRef; nothing was saved.');
                    }
                    const parsedBaseline = parseChecklistJson(page.rawMd);
                    if (parsedBaseline.present && !parsedBaseline.checklist)
                        throw new Error('[policy-baseline-corrupt] Saved checklist machine data is invalid; nothing was saved.');
                    // Legacy pages cannot prove an existing approval; preserve them by creating a new page.
                    if (!parsedBaseline.present)
                        restoreRef = undefined;
                    restoredBaselineChecklist = parsedBaseline.checklist ?? undefined;
                    if (restoredBaselineChecklist) {
                        const baselineTarget = resolvePlanningRepoTarget(wsDir, restoredBaselineChecklist.manifest.repo.localPath);
                        if (baselineTarget.kind !== 'resolved' || baselineTarget.targetDir !== target.targetDir) {
                            throw new Error('[policy-baseline-repo-mismatch] Saved checklist belongs to a different resolved repository; nothing was saved.');
                        }
                        const oldContract = restoredBaselineChecklist.executionContract;
                        if (oldContract) {
                            if (!deps.contractArtifactStore)
                                throw new Error('[policy-baseline-store-unavailable] Cannot verify the saved policy receipt; nothing was saved.');
                            const oldScanRef = restoredBaselineChecklist.runnerScanRef;
                            let oldScan;
                            if (oldScanRef) {
                                const storedScan = await readRunnerScanArtifact(deps.contractArtifactStore, oldScanRef, {
                                    repoDir: target.targetDir,
                                    targetBranch: restoredBaselineChecklist.targetBranch?.trim() || oldContract.policy.body.repo.targetBranch,
                                    baselineSha: oldContract.policy.body.repo.baselineSha,
                                });
                                if (!storedScan.ok)
                                    throw new Error(`[policy-baseline-runner-scan-${storedScan.reason}] Saved RunnerScan receipt could not be verified; nothing was saved.`);
                                oldScan = { ref: storedScan.ref, record: storedScan.record };
                            }
                            const oldSourceRefs = collectPlanningSourceRefs(restoredBaselineChecklist);
                            if (oldScan)
                                oldSourceRefs.push(`runnerScan:${oldScan.ref.sha256}`, ...oldScan.record.sourceRefs);
                            const oldErrors = validatePolicyCandidateForChecklist(oldContract.policy.body, restoredBaselineChecklist, target.targetDir, oldContract.policy.body.repo.baselineSha);
                            if (oldErrors.length)
                                throw new Error('[policy-baseline-checklist-conflict] ' + oldErrors.join('; ') + '. Nothing was saved.');
                            const oldVerified = await verifyPlanningPolicyApproval(deps.contractArtifactStore, oldContract, {
                                sessionId: key ?? planningSessionPrincipal(exec), repoDir: target.targetDir,
                            }, new Set(oldSourceRefs), oldScan ? {
                                ref: oldScan.ref,
                                context: { repoDir: target.targetDir, targetBranch: restoredBaselineChecklist.targetBranch?.trim() || oldContract.policy.body.repo.targetBranch, baselineSha: oldContract.policy.body.repo.baselineSha },
                            } : undefined, 0, restoredBaselineChecklist);
                            if (!oldVerified.ok || canonicalDigest(oldVerified.policy) !== canonicalDigest(oldContract.policy)) {
                                throw new Error(`[policy-baseline-${oldVerified.ok ? 'policy-mismatch' : oldVerified.reason}] Saved policy receipt could not be verified against its original checklist; nothing was saved.`);
                            }
                            if (oldVerified.approvalVersion === 2) {
                                verifiedBaseline = {
                                    verified: true, checklistRef: page.path,
                                    checklist: restoredBaselineChecklist,
                                    executionContract: { version: 2, policy: oldVerified.policy, approvalRef: oldContract.approvalRef },
                                    receiptId: oldVerified.receipt.id,
                                    ...(oldScan ? { runnerScanRef: oldScan.ref, runnerScanSourceRefs: [...oldScan.record.sourceRefs] } : {}),
                                };
                            }
                            else {
                                // Legacy v1 receipts prove the PolicyBody but have no approval-time checklist snapshot.
                                // Confirm the current full checklist once before establishing the first content-bound v2 baseline.
                                legacyChecklistRebind = true;
                                legacyPolicyCandidate = oldVerified.policy.body;
                                legacyPolicyBaseline = {
                                    verified: true,
                                    executionContract: structuredClone(oldContract),
                                    receiptId: oldVerified.receipt.id,
                                    sourceRefs: oldContract.policy.sourceRefs.filter(source => source !== oldVerified.receipt.id).sort(),
                                    ...(oldScan ? { runnerScan: {
                                            ref: structuredClone(oldScan.ref),
                                            targetBranch: restoredBaselineChecklist.targetBranch?.trim() || oldContract.policy.body.repo.targetBranch,
                                            baselineSha: oldContract.policy.body.repo.baselineSha,
                                            sourceRefs: [...oldScan.record.sourceRefs].sort(),
                                        } } : {}),
                                };
                            }
                        }
                    }
                }
                if (verifiedBaseline)
                    checklist.executionContract = verifiedBaseline.executionContract;
                else
                    delete checklist.executionContract;
                if (args.runnerScanRef !== undefined && checklist.runnerScanRef !== undefined
                    && JSON.stringify(args.runnerScanRef) !== JSON.stringify(checklist.runnerScanRef)) {
                    throw new Error('[runner-scan-ref-conflict] Top-level and saved-checklist RunnerScan refs differ; preserve the exact prior reference. Nothing was saved.');
                }
                let runnerScanRef = (args.runnerScanRef ?? checklist.runnerScanRef);
                let pendingScan = null;
                let planningScope;
                let principal;
                let runnerScanArtifact;
                if ((args.policyCandidate !== undefined || checklist.executionContract !== undefined || runnerScanRef) && !deps.contractArtifactStore) {
                    throw new Error('[service-unavailable] ContractArtifactStore is not injected; the policy candidate was not approved or saved.');
                }
                if ((args.policyCandidate !== undefined || runnerScanRef || checklist.executionContract) && !deps.tddPlanPreflight) {
                    throw new Error('[service-unavailable] TDD repository preflight is not injected; the policy candidate was not approved or saved.');
                }
                let tddPreflight;
                let preflightResult;
                if (checklist.tddPlan?.mode === 'unavailable' && !deps.tddPlanPreflight) {
                    throw new Error('[service-unavailable] TDD repository preflight is unavailable; restore the service and retry. This checklist was not saved.');
                }
                if (deps.tddPlanPreflight) {
                    const preflight = await deps.tddPlanPreflight(target.targetDir, checklist.targetBranch ?? null, checklist.tddPlan);
                    preflightResult = preflight;
                    tddPreflight = preflight;
                    const baseline = preflight.baseline ?? null;
                    const scanContext = {
                        repoDir: target.targetDir,
                        targetBranch: checklist.targetBranch?.trim() || null,
                        baselineSha: baseline?.sha ?? null,
                    };
                    if (preflight.scan || runnerScanRef || args.policyCandidate !== undefined || checklist.executionContract || restoreRef) {
                        principal = planningSessionPrincipal(exec);
                        planningScope = { sessionId: principal, repoDir: realpathSync(target.targetDir), targetBranch: scanContext.targetBranch, baselineSha: scanContext.baselineSha };
                        pendingScan = await deps.service.readPendingRunnerScan(planningScope, principal);
                        if (pendingScan) {
                            if (runnerScanRef && canonicalDigest(runnerScanRef) !== canonicalDigest(pendingScan.ref)) {
                                throw new Error('[runner-scan-pending-ref-conflict] Caller reference differs from the server-owned pending observation');
                            }
                            runnerScanRef = pendingScan.ref;
                            const retained = await readRunnerScanArtifact(deps.contractArtifactStore, runnerScanRef, scanContext);
                            if (!retained.ok)
                                throw new Error(`[runner-scan-${retained.reason}] Pending scan artifact could not be verified`);
                            runnerScanArtifact = { ref: retained.ref, record: retained.record };
                            if (pendingScan.approval && !checklist.executionContract) {
                                let saved;
                                try {
                                    saved = await deps.contractArtifactStore.readJson(pendingScan.approval.checklistArtifact);
                                }
                                catch {
                                    throw new Error('[runner-scan-pending-unavailable] Approved checklist artifact is unavailable');
                                }
                                if (canonicalDigest(saved) !== pendingScan.approval.checklistArtifact.sha256 || !saved || typeof saved !== 'object'
                                    || !('executionContract' in saved))
                                    throw new Error('[runner-scan-pending-corrupt] Approved checklist artifact is invalid');
                                const contract = saved.executionContract;
                                if (!contract || contract.approvalRef !== pendingScan.approval.approvalRef
                                    || contract.policy.ref.digest !== pendingScan.approval.policyDigest)
                                    throw new Error('[runner-scan-pending-corrupt] Stored policy binding is invalid');
                                checklist.executionContract = contract;
                            }
                            if (pendingScan.approval && args.policyCandidate !== undefined
                                && canonicalDigest(args.policyCandidate) !== pendingScan.approval.policyDigest) {
                                throw new Error('[runner-scan-pending-ref-conflict] An approved pending observation cannot authorize a different policy candidate');
                            }
                            if (pendingScan.approval && checklist.executionContract
                                && (checklist.executionContract.approvalRef !== pendingScan.approval.approvalRef
                                    || checklist.executionContract.policy.ref.digest !== pendingScan.approval.policyDigest)) {
                                throw new Error('[runner-scan-pending-ref-conflict] Checklist policy differs from the server-owned approval binding');
                            }
                        }
                    }
                    if (preflight.scan) {
                        const record = createRunnerScanArtifactRecord({
                            repoDir: target.targetDir,
                            targetBranch: checklist.targetBranch?.trim() || null,
                            baseline,
                            scan: preflight.scan,
                            evidence: preflight.evidence ?? [],
                            customScriptFacts: preflight.customScriptFacts ?? [],
                            recommendation: preflight.recommendation,
                        });
                        if (!record)
                            throw new Error(`[${preflight.code ?? 'tdd-scan'}] [runner-scan-record-invalid] Current scan facts cannot be normalized to a source-bound record. Scan: ${JSON.stringify(preflight.scan)}. This checklist was not saved.`);
                        if (runnerScanRef) {
                            const prior = await readRunnerScanArtifact(deps.contractArtifactStore, runnerScanRef, scanContext);
                            if (!prior.ok)
                                throw new Error(`[runner-scan-${prior.reason}] Prior RunnerScan cannot be verified for this repository, branch, and baseline; this checklist was not saved.`);
                            if (canonicalDigest(prior.record) !== canonicalDigest(record)) {
                                throw new Error(`[${preflight.code ?? 'tdd-scan'}] [runner-scan-observation-changed] Current observations differ from the retained artifact. Preserve prior runnerScanRef=${JSON.stringify(prior.ref)} and review the new scan before retrying; this checklist was not saved.`);
                            }
                            runnerScanArtifact = { ref: prior.ref, record: prior.record };
                            runnerScanRef = prior.ref;
                        }
                        else {
                            const stored = await persistRunnerScanArtifact(deps.contractArtifactStore, record);
                            if (!stored.ok) {
                                const facts = preflight.code === 'tdd-runner-undetermined'
                                    ? 'A complete scan found no recognized runner, but absence is not proof that no safe test path exists.'
                                    : preflight.code === 'tdd-scan-incomplete'
                                        ? `Scan: ${JSON.stringify(preflight.scan)}. ${preflight.reason ?? ''}`
                                        : preflight.reason ?? 'TDD repository facts require review.';
                                throw new Error(`[${preflight.code ?? 'tdd-scan'}] ${facts} [runner-scan-${stored.reason}] Scan facts could not be read-back verified in the injected ContractArtifactStore; this checklist was not saved.`);
                            }
                            runnerScanRef = stored.ref;
                            runnerScanArtifact = { ref: stored.ref, record: stored.record };
                        }
                        pendingScan = await deps.service.recordPendingRunnerScan(planningScope, runnerScanRef, principal);
                    }
                    else if (runnerScanRef) {
                        const stored = await readRunnerScanArtifact(deps.contractArtifactStore, runnerScanRef, scanContext);
                        if (!stored.ok)
                            throw new Error(`[runner-scan-${stored.reason}] Saved RunnerScan cannot be verified for this repository, branch, and baseline; this checklist was not saved.`);
                        runnerScanRef = stored.ref;
                        runnerScanArtifact = { ref: stored.ref, record: stored.record };
                    }
                    if (checklist.tddPlan?.mode === 'unavailable' && preflight.ok)
                        throw new Error('[tdd-plan-preflight] unavailable conflicts with a verifiable TDD plan. This checklist was not saved.');
                    if (!preflight.ok && checklist.tddPlan?.mode === 'unavailable'
                        && preflight.code === 'tdd-runner-undetermined' && preflight.scan?.complete === true) {
                        throw new Error(`[tdd-runner-undetermined] A complete scan found no recognized runner, but absence is not proof that no safe test path exists. Keep this unresolved, prepare a runnable P/user policy candidate, and resubmit. Evidence: ${JSON.stringify(preflight.evidence ?? [])}.${runnerScanRef ? ` runnerScanRef=${JSON.stringify(runnerScanRef)}; copy this exact ref into the next candidate call.` : ''} This checklist was not saved.`);
                    }
                    if (!preflight.ok) {
                        if (preflight.code === 'tdd-scan-incomplete')
                            throw new Error(`[tdd-scan-incomplete] ${preflight.reason}. Scan: ${JSON.stringify(preflight.scan)}.${runnerScanRef ? ` runnerScanRef=${JSON.stringify(runnerScanRef)}; copy this exact ref into the next candidate call.` : ''} Resolve read/enumeration failures and retry a complete scan; this result cannot be confirmed. This checklist was not saved.`);
                        const candidate = preflight.recommendation === undefined ? '' : ` Candidate: ${JSON.stringify(preflight.recommendation)}.`;
                        throw new Error(`[${preflight.code ?? 'tdd-plan-preflight'}] ${preflight.reason ?? 'TDD plan preflight failed'}.${candidate}${runnerScanRef ? ` runnerScanRef=${JSON.stringify(runnerScanRef)}; copy this exact ref into the next candidate call.` : ''} Show the repository evidence and the smallest safe correction to the user; ask for light confirmation before resubmitting. This checklist was not saved.`);
                    }
                }
                if (runnerScanRef && !runnerScanArtifact) {
                    const stored = await readRunnerScanArtifact(deps.contractArtifactStore, runnerScanRef, {
                        repoDir: target.targetDir, targetBranch: checklist.targetBranch?.trim() || null,
                    });
                    if (!stored.ok)
                        throw new Error(`[runner-scan-${stored.reason}] Saved RunnerScan cannot be verified for this repository and branch; this checklist was not saved.`);
                    runnerScanRef = stored.ref;
                    runnerScanArtifact = { ref: stored.ref, record: stored.record };
                }
                if (runnerScanRef)
                    checklist.runnerScanRef = runnerScanRef;
                // 澄清阶段探测：hard 依赖缺失拒绝开干，optional 缺失降级留痕；动作只展示、不进清单
                const probed = await probeCapabilities(target.targetDir, target.targetDir, checklist.hardMcpDependencies ?? [], exec);
                if (probed.gate.blocked)
                    throw new Error(blockedCapabilityError(probed.gate, probed.requiredPresets, probed.hardMcpDependencies));
                const capability = probed.gate;
                const sourceRefs = collectPlanningSourceRefs(checklist);
                if (runnerScanArtifact)
                    for (const source of runnerScanArtifact.record.sourceRefs)
                        sourceRefs.push(source);
                const uniqueSourceRefs = [...new Set(sourceRefs)].sort();
                const approvalSourceRefs = [...new Set([
                        ...uniqueSourceRefs,
                        ...(verifiedBaseline?.executionContract.policy.sourceRefs.filter(source => source !== verifiedBaseline.receiptId) ?? []),
                        ...(legacyPolicyBaseline?.sourceRefs ?? []),
                    ])].sort();
                let executionContract = checklist.executionContract;
                const approvalChecklist = { ...checklist, capabilities: capability.snapshot };
                delete approvalChecklist.executionContract;
                const checklistDeltaEntries = verifiedBaseline
                    ? diffPlanningChecklistSupplements(verifiedBaseline.checklist, approvalChecklist)
                    : legacyChecklistRebind ? diffPlanningChecklistSupplements(undefined, approvalChecklist) : [];
                let reusedPolicyDigest;
                if (verifiedBaseline) {
                    executionContract = verifiedBaseline.executionContract;
                    reusedPolicyDigest = checklistDeltaEntries.length === 0 ? verifiedBaseline.executionContract.policy.ref.digest : undefined;
                }
                else if (legacyPolicyBaseline) {
                    reusedPolicyDigest = legacyPolicyBaseline.executionContract.policy.ref.digest;
                }
                else if (executionContract) {
                    const consistencyErrors = validatePolicyCandidateForChecklist(executionContract.policy.body, checklist, target.targetDir, preflightResult?.baseline?.sha ?? null);
                    if (consistencyErrors.length > 0)
                        throw new Error('[policy-approval-invalid] ' + consistencyErrors.join('; ') + '. This checklist was not saved.');
                    const verification = await verifyPlanningPolicyApproval(deps.contractArtifactStore, executionContract, {
                        sessionId: principal ?? planningSessionPrincipal(exec), repoDir: target.targetDir,
                    }, new Set(uniqueSourceRefs), runnerScanArtifact ? {
                        ref: runnerScanArtifact.ref,
                        context: {
                            repoDir: target.targetDir,
                            targetBranch: checklist.targetBranch?.trim() || null,
                            baselineSha: preflightResult?.baseline?.sha ?? executionContract.policy.body.repo.baselineSha,
                        },
                    } : undefined, 0, approvalChecklist);
                    if (!verification.ok) {
                        if (pendingScan?.approval && verification.reason === 'invalid-contract')
                            throw new Error('[runner-scan-pending-ref-conflict] The candidate differs from the approved checklist or its receipt; nothing was saved.');
                        throw new Error(`[policy-${verification.reason}] The stored policy receipt is unavailable or does not match this session/checklist. This checklist was not saved.`);
                    }
                    reusedPolicyDigest = verification.policy.ref.digest;
                    executionContract = { version: 2, policy: verification.policy, approvalRef: executionContract.approvalRef };
                }
                const candidatePolicyInput = args.policyCandidate
                    ?? (legacyChecklistRebind ? legacyPolicyCandidate : undefined)
                    ?? (verifiedBaseline && checklistDeltaEntries.length > 0 ? verifiedBaseline.executionContract.policy.body : undefined);
                if (candidatePolicyInput !== undefined) {
                    const candidateErrors = validatePolicyCandidateForChecklist(candidatePolicyInput, checklist, target.targetDir, preflightResult?.baseline?.sha ?? null);
                    if (candidateErrors.length > 0)
                        throw new Error('[policy-candidate-invalid] ' + candidateErrors.join('; ') + '. Show the listed source conflict and correct the candidate; this checklist was not saved.');
                    const validatedCandidate = candidatePolicyInput;
                    if (reusedPolicyDigest !== canonicalDigest(validatedCandidate) || checklistDeltaEntries.length > 0) {
                        const approvalSessionId = principal ?? planningSessionPrincipal(exec);
                        const candidateDigest = canonicalDigest(validatedCandidate);
                        const baselinePolicyBody = verifiedBaseline?.executionContract.policy.body ?? legacyPolicyBaseline?.executionContract.policy.body;
                        const delta = baselinePolicyBody ? diffPlanningPolicies(baselinePolicyBody, validatedCandidate) : undefined;
                        const deltaDigest = delta ? canonicalDigest(delta) : undefined;
                        const checklistDigest = canonicalDigest(approvalChecklist);
                        const checklistDeltaDigest = canonicalDigest({
                            baseDigest: verifiedBaseline ? canonicalDigest(verifiedBaseline.checklist) : null,
                            candidateDigest: checklistDigest,
                            entries: verifiedBaseline || legacyChecklistRebind ? checklistDeltaEntries : diffPlanningChecklistSupplements(undefined, approvalChecklist),
                        });
                        const hasVerifiedBaseline = verifiedBaseline !== undefined || legacyPolicyBaseline !== undefined;
                        const baselinePolicyDigest = verifiedBaseline?.executionContract.policy.ref.digest ?? legacyPolicyBaseline?.executionContract.policy.ref.digest;
                        const confirmationPhrase = hasVerifiedBaseline ? '确认本次策略补充' : '确认本次策略';
                        const impact = {
                            tddPlan: checklist.tddPlan ?? null, tddPreflight: preflightResult ?? null,
                            runnerScanArtifact: runnerScanArtifact ?? null, capabilities: capability.snapshot,
                            capabilityActions: capability.actions, targetBranch: checklist.targetBranch ?? null,
                        };
                        const continuationRequestDigest = canonicalDigest({ candidateDigest, baseDigest: baselinePolicyDigest ?? null,
                            deltaDigest: deltaDigest ?? null, checklistDigest, checklistDeltaDigest, impact, sourceRefs: approvalSourceRefs });
                        const pending = deps.policyApprovalContinuations?.get(approvalSessionId) ?? null;
                        let continuation;
                        if (pending) {
                            const matchingReply = !!currentUserProof && currentUserProof.userSeq > pending.callSeq
                                && pending.requestDigest === continuationRequestDigest
                                && pending.candidateDigest === candidateDigest && pending.confirmationPhrase === confirmationPhrase
                                && pending.basePolicyDigest === baselinePolicyDigest
                                && pending.deltaDigest === deltaDigest
                                && pending.checklistDigest === checklistDigest
                                && pending.checklistDeltaDigest === checklistDeltaDigest
                                && currentUserProof.text.trim() === pending.confirmationPhrase;
                            if (matchingReply) {
                                deps.policyApprovalContinuations?.delete(approvalSessionId);
                                continuation = {
                                    proof: currentUserProof, pendingCallSeq: pending.callSeq,
                                    confirmationPhrase: pending.confirmationPhrase, candidateDigest: pending.candidateDigest,
                                    checklistDigest, checklistDeltaDigest,
                                };
                            }
                            else if (currentUserProof && currentUserProof.userSeq > pending.callSeq) {
                                deps.policyApprovalContinuations?.delete(approvalSessionId);
                            }
                        }
                        const approved = await requestPlanningPolicyApproval({
                            userQuestions: deps.userQuestions,
                            artifactStore: deps.contractArtifactStore,
                            policyCandidate: validatedCandidate,
                            context: { sessionId: approvalSessionId, repoDir: target.targetDir },
                            sourceRefs: approvalSourceRefs,
                            candidateChecklist: approvalChecklist,
                            ...(legacyChecklistRebind ? { legacyChecklistRebind: true } : {}),
                            ...(runnerScanArtifact ? { runnerScanRef: runnerScanArtifact.ref } : {}),
                            ...(verifiedBaseline && delta ? { baseline: verifiedBaseline, delta, checklistDelta: checklistDeltaEntries } : {}),
                            ...(legacyPolicyBaseline ? { legacyBaseline: legacyPolicyBaseline, delta: delta ?? [], checklistDelta: checklistDeltaEntries } : {}),
                            ...(continuation ? { continuation } : {}),
                            impact,
                            execution: exec,
                        });
                        if (!approved.ok && approved.reason === 'pending') {
                            if (!deps.runtimeUserInput || !deps.policyApprovalContinuations || !currentUserProof
                                || currentUserProof.sessionId !== approvalSessionId || currentUserProof.callId !== exec?.callId) {
                                throw new Error('[policy-approval-continuation-unavailable] Approval timed out without Host raw-user message proof; no approval receipt or checklist was saved. Re-open the approval UI when the verified same-session input service is available.');
                            }
                            deps.policyApprovalContinuations.put({
                                sessionId: approvalSessionId,
                                requestDigest: continuationRequestDigest,
                                candidateDigest, confirmationPhrase: approved.continuation.confirmationPhrase,
                                displayText: approved.continuation.displayText,
                                checklistDigest, checklistDeltaDigest,
                                callSeq: currentUserProof.callSeq, expiresAt: Date.now() + 30 * 60_000,
                                ...(baselinePolicyDigest ? { basePolicyDigest: baselinePolicyDigest } : {}),
                                ...(deltaDigest ? { deltaDigest } : {}),
                            });
                            return { ok: false, code: 'policy-approval-pending', pending: true,
                                confirmationPhrase: approved.continuation.confirmationPhrase,
                                message: approved.continuation.displayText,
                                guidance: '转告用户以上待确认内容；只有同一会话收到指定确认语后，才会重新核对并继续保存。' };
                        }
                        if (!approved.ok) {
                            const diagnostic = 'diagnostic' in approved
                                ? ` Fields: ${approved.diagnostic.paths.join(', ') || '$'}. Next action: ${approved.diagnostic.nextAction}.`
                                : '';
                            throw new Error(`[${approved.reason}] Planning policy approval failed.${diagnostic} This checklist was not saved.`);
                        }
                        if (exec?.signal?.aborted)
                            throw new Error('[policy-approval-cancelled] Approval was cancelled before the post-approval environment recheck; nothing was saved. Review the card, then resubmit only if still authorized.');
                        const recheck = await deps.tddPlanPreflight(target.targetDir, checklist.targetBranch ?? null, checklist.tddPlan);
                        if (exec?.signal?.aborted)
                            throw new Error('[policy-approval-cancelled] Approval was cancelled during the post-approval environment recheck; nothing was saved. Review the card, then resubmit only if still authorized.');
                        if (JSON.stringify(recheck) !== JSON.stringify(preflightResult)) {
                            throw new Error('[policy-candidate-stale] TDD/repository facts changed while the approval UI was open. Re-run preflight, update the candidate and ask again; nothing was saved.');
                        }
                        const recheckErrors = validatePolicyCandidateForChecklist(validatedCandidate, checklist, target.targetDir, recheck.baseline?.sha ?? null);
                        if (recheckErrors.length > 0)
                            throw new Error('[policy-candidate-stale] ' + recheckErrors.join('; ') + '. Nothing was saved.');
                        executionContract = { version: 2, policy: approved.policy, approvalRef: approved.approvalRef };
                    }
                }
                const admissionMode = deps.v2AdmissionMode?.() ?? 'closed';
                if (admissionMode !== 'closed' && !executionContract) {
                    throw new Error(`[execution-contract-v2-required] contracts.v2Admission=${admissionMode} requires an approved, readable executionContract before a checklist can be saved. Provide an exact PolicyBody policyCandidate for explicit user approval or restore a checklist with its approved contract. This checklist was not saved.`);
                }
                let frozen = {
                    ...checklist, requirementName: checklist.requirementName ?? null, risks: checklist.risks ?? [],
                    placeholders: checklist.placeholders ?? [], greenfield: checklist.greenfield ?? false,
                    capabilities: capability.snapshot,
                    ...(runnerScanRef ? { runnerScanRef } : {}),
                    ...(executionContract ? { executionContract } : {}),
                };
                if (frozen.executionContract) {
                    const verifiedFrozen = await verifyPlanningPolicyApproval(deps.contractArtifactStore, frozen.executionContract, {
                        sessionId: principal ?? planningSessionPrincipal(exec), repoDir: target.targetDir,
                    }, new Set(approvalSourceRefs), runnerScanArtifact ? {
                        ref: runnerScanArtifact.ref,
                        context: { repoDir: target.targetDir, targetBranch: frozen.targetBranch?.trim() || null,
                            baselineSha: preflightResult?.baseline?.sha ?? frozen.executionContract.policy.body.repo.baselineSha },
                    } : undefined, 0, frozen);
                    if (!verifiedFrozen.ok)
                        throw new Error(`[policy-${verifiedFrozen.reason}] The approval receipt does not match the checklist to be saved; nothing was saved.`);
                    if (exec?.signal?.aborted)
                        throw new Error('[policy-approval-cancelled] Approval was cancelled before checklist persistence; nothing was saved.');
                }
                if (pendingScan && !pendingScan.approval && planningScope && principal && frozen.executionContract) {
                    const checklistArtifact = await deps.contractArtifactStore.putJson(frozen);
                    const readback = await deps.contractArtifactStore.readJson(checklistArtifact);
                    if (canonicalDigest(readback) !== checklistArtifact.sha256 || canonicalDigest(readback) !== canonicalDigest(frozen))
                        throw new Error('[runner-scan-pending-corrupt] Approved checklist readback mismatch');
                    pendingScan = await deps.service.approvePendingRunnerScan(planningScope, pendingScan.ref, {
                        approvalRef: frozen.executionContract.approvalRef, policyDigest: frozen.executionContract.policy.ref.digest, checklistArtifact,
                    }, principal);
                }
                if (pendingScan?.approval) {
                    const approved = await deps.contractArtifactStore.readJson(pendingScan.approval.checklistArtifact);
                    if (canonicalDigest(approved) !== pendingScan.approval.checklistArtifact.sha256)
                        throw new Error('[runner-scan-pending-corrupt] Approved checklist snapshot is invalid');
                    if (canonicalDigest(frozen) !== pendingScan.approval.checklistArtifact.sha256)
                        throw new Error('[runner-scan-pending-ref-conflict] Checklist content differs from the immutable approved snapshot');
                    // Use the same canonical snapshot for the first write and all retries.
                    frozen = approved;
                }
                const recordSaved = async (ref) => {
                    if (pendingScan && planningScope && principal && frozen.executionContract) {
                        pendingScan = await deps.service.consumePendingRunnerScan(planningScope, pendingScan.ref, frozen.executionContract.approvalRef, ref, principal, pendingScan.approval.checklistArtifact);
                    }
                };
                const capabilityResult = { snapshot: capability.snapshot, actions: capability.actions };
                const runnerScanResult = runnerScanArtifact ? { runnerScanArtifact } : {};
                const capabilityNotice = (capability.actions.length > 0 || capabilityGaps(capability.snapshot).length > 0)
                    ? '能力快照已冻结进清单。安装/降级动作只用于本次澄清：向用户逐项展示并取得显式同意（安装需 confirm），确认后才进入开干；/openspec 之后不再探测、不安装、不提问。'
                    : undefined;
                const body = formatChecklistBody(frozen);
                if (pendingScan?.approval && planningScope && principal) {
                    const slug = buildChecklistSlug(frozen.requirementName ?? frozen.spec.problem);
                    const pendingTempRef = args.restoreRef?.startsWith(`${deps.tempDir()}/`) ? args.restoreRef : undefined;
                    const destination = pendingScan.writeIntent?.targetRef ?? pendingScan.savedRef ?? restoreRef ?? pendingTempRef ?? (local
                        ? `${checklistPrefix}${slug}-${pendingScan.approval.checklistArtifact.sha256}.md`
                        : `${pagePrefix}${buildRepoSlug(frozen.manifest.repo.localPath)}/checklists/${slug}-${pendingScan.approval.checklistArtifact.sha256}.md`);
                    const temporary = destination.startsWith(`${deps.tempDir()}/`)
                        && !destination.slice(deps.tempDir().length + 1).includes('/') && !destination.includes('\\');
                    if ((!temporary && !destination.startsWith(checklistPrefix)) || destination.split('/').some(part => part === '.' || part === '..')) {
                        throw new Error('[runner-scan-pending-ref-conflict] Checklist destination is outside the configured save scope');
                    }
                    if (args.restoreRef && pendingScan.writeIntent && args.restoreRef !== pendingScan.writeIntent.targetRef) {
                        throw new Error('[runner-scan-pending-ref-conflict] Restore target differs from the immutable write intent');
                    }
                    const contentDigest = canonicalDigest(body);
                    pendingScan = await deps.service.intendPendingRunnerScanWrite(planningScope, pendingScan.ref, {
                        targetRef: destination, contentDigest, checklistArtifact: pendingScan.approval.checklistArtifact,
                    }, principal);
                    // A persisted intent always selects one target. Read it before any retry;
                    // only typed local ENOENT or remote HTTP 404 proves absence.
                    // Other failures retain uncertainty.
                    const readDestination = async () => {
                        if (temporary)
                            return (await import('node:fs')).readFileSync(destination, 'utf8');
                        const page = await deps.wiki.read(destination);
                        if (!page || page.path !== destination || typeof page.rawMd !== 'string')
                            throw new Error('Invalid checklist readback response');
                        return page.rawMd;
                    };
                    let existing;
                    try {
                        existing = await readDestination();
                    }
                    catch (error) {
                        const absent = temporary ? error.code === 'ENOENT'
                            : local ? error instanceof LocalKbPageNotFoundError && error.pagePath === destination
                                : error instanceof Error && 'status' in error && error.status === 404 && 'code' in error && (error.code === 'kb-unreachable' || error.code === 'kb-rejected');
                        if (!absent)
                            throw new Error('[runner-scan-write-uncertain] Cannot verify the fixed checklist destination; retained for reconciliation', { cause: error });
                    }
                    if (existing !== undefined && canonicalDigest(existing) !== contentDigest)
                        throw new Error('[runner-scan-write-conflict] Fixed checklist destination contains different content');
                    if (existing === undefined) {
                        if (temporary) {
                            const { writeFileSync, mkdirSync } = await import('node:fs');
                            mkdirSync(deps.tempDir(), { recursive: true });
                            writeFileSync(destination, body, { encoding: 'utf8', flag: 'wx' });
                        }
                        else
                            await deps.wiki.write(destination, body);
                        let readback;
                        try {
                            readback = await readDestination();
                        }
                        catch (error) {
                            throw new Error('[runner-scan-write-uncertain] Checklist write could not be read-back verified; reconcile the fixed target before retrying', { cause: error });
                        }
                        if (canonicalDigest(readback) !== contentDigest)
                            throw new Error('[runner-scan-write-conflict] Checklist readback differs from the immutable write intent');
                    }
                    await recordSaved(destination);
                    hardMcpDependenciesBySession.set(session, [...(frozen.hardMcpDependencies ?? [])]);
                    deps.onChecklistSaved?.({ ref: destination, source: temporary ? 'temp' : 'kb', checklist: frozen });
                    return { ok: true, ref: destination, source: temporary ? 'temp' : 'kb', repoPath: frozen.manifest.repo.localPath,
                        capabilities: capabilityResult, ...runnerScanResult, executionContract: frozen.executionContract,
                        ...(tddPreflight === undefined ? {} : { tddPreflight }), ...(capabilityNotice ? { capabilityNotice } : {}), ...swarmNext() };
                }
                let kbFailure;
                // 恢复路径（内存丢失后重建）：传 restoreRef 则覆盖原页，不产生重复页
                const writeRestoreRef = pendingScan?.savedRef ?? restoreRef;
                if (pendingScan?.savedRef?.startsWith(`${deps.tempDir()}/`)) {
                    const { writeFileSync } = await import('node:fs');
                    writeFileSync(pendingScan.savedRef, body, 'utf8');
                    await recordSaved(pendingScan.savedRef);
                    deps.onChecklistSaved?.({ ref: pendingScan.savedRef, source: 'temp', checklist: frozen });
                    return { ok: true, ref: pendingScan.savedRef, source: 'temp', repoPath: frozen.manifest.repo.localPath,
                        capabilities: capabilityResult, ...runnerScanResult, ...(frozen.executionContract ? { executionContract: frozen.executionContract } : {}),
                        ...(tddPreflight === undefined ? {} : { tddPreflight }), ...swarmNext() };
                }
                if (writeRestoreRef && writeRestoreRef.startsWith(checklistPrefix)) {
                    const restored = await writeKbWithRetry(() => deps.wiki.write(writeRestoreRef, body));
                    if (restored.ok) {
                        await recordSaved(writeRestoreRef);
                        hardMcpDependenciesBySession.set(session, [...(frozen.hardMcpDependencies ?? [])]);
                        deps.onChecklistSaved?.({ ref: writeRestoreRef, source: 'kb', checklist: frozen });
                        return { ok: true, ref: writeRestoreRef, source: 'kb', repoPath: frozen.manifest.repo.localPath, capabilities: capabilityResult, ...runnerScanResult, ...(frozen.executionContract ? { executionContract: frozen.executionContract } : {}), ...(tddPreflight === undefined ? {} : { tddPreflight }), ...(capabilityNotice ? { capabilityNotice } : {}), ...swarmNext() };
                    }
                    if (!isWikiError(restored.error))
                        throw restored.error;
                    // KB 不可达 → 落临时目录兜底（不覆盖原页），回调仍回填内存
                    kbFailure = restored;
                }
                const slug = buildChecklistSlug(frozen.requirementName ?? frozen.spec.problem);
                const pagePath = local
                    ? `${checklistPrefix}${slug}-${Date.now().toString(36)}.md`
                    : `${pagePrefix}${buildRepoSlug(frozen.manifest.repo.localPath)}/checklists/${slug}-${Date.now().toString(36)}.md`;
                const written = await writeKbWithRetry(() => deps.wiki.write(pagePath, body));
                if (written.ok) {
                    await recordSaved(pagePath);
                    hardMcpDependenciesBySession.set(session, [...(frozen.hardMcpDependencies ?? [])]);
                    deps.onChecklistSaved?.({ ref: pagePath, source: 'kb', checklist: frozen });
                    return { ok: true, ref: pagePath, source: 'kb', repoPath: frozen.manifest.repo.localPath, capabilities: capabilityResult, ...runnerScanResult, ...(frozen.executionContract ? { executionContract: frozen.executionContract } : {}), ...(tddPreflight === undefined ? {} : { tddPreflight }), ...(capabilityNotice ? { capabilityNotice } : {}), ...swarmNext() };
                }
                if (!isWikiError(written.error))
                    throw written.error;
                kbFailure = written;
                // KB 不可达 → 临时目录兜底；kbWriteFailed 必须显式回传，禁止静默降级
                const localPath = pendingScan?.savedRef?.startsWith(`${deps.tempDir()}/`)
                    ? pendingScan.savedRef : `${deps.tempDir()}/${session}-${Date.now().toString(36)}.md`;
                const { writeFileSync, mkdirSync } = await import('node:fs');
                mkdirSync(deps.tempDir(), { recursive: true });
                writeFileSync(localPath, body, 'utf8');
                await recordSaved(localPath);
                hardMcpDependenciesBySession.set(session, [...(frozen.hardMcpDependencies ?? [])]);
                deps.onChecklistSaved?.({ ref: localPath, source: 'temp', checklist: frozen });
                return {
                    ok: true,
                    ref: localPath,
                    source: 'temp',
                    repoPath: frozen.manifest.repo.localPath,
                    capabilities: capabilityResult,
                    ...runnerScanResult,
                    ...(frozen.executionContract ? { executionContract: frozen.executionContract } : {}),
                    ...(tddPreflight === undefined ? {} : { tddPreflight }),
                    ...(capabilityNotice ? { capabilityNotice } : {}),
                    kbWriteFailed: true,
                    kbError: describeKbError(kbFailure.error),
                    attempts: kbFailure.attempts,
                    ...swarmNext(),
                };
            },
        })),
        defineTool({
            name: 'planning_capability_install',
            description: 'Install ONE missing optional external CLI for the target repo during requirement clarification, after the human explicitly agreed. Project-local, pinned version, npm --save-dev. Only call before /openspec: once the chain is created the snapshot is frozen and nothing may be installed or probed. Only targets reported as install actions by planning_checklist_save are accepted; when there is no install action, use the degraded path instead. Returns {ok:true, version, capabilities:{snapshot,actions}, nextStep} or {ok:false, reason|error, actions} — relay failures and offer 仅本地解析继续 / 取消.',
            parameters: {
                target: { type: 'string', required: true, enum: ['openspec', 'ocr'], description: 'Install target reported by planning_checklist_save' },
                confirm: { type: 'boolean', required: true, description: 'true ONLY after the human explicitly agreed to install' },
            },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = deps.getCaller(exec);
                if (caller.actor !== 'human')
                    throw new Error('permission denied: planning_capability_install');
                if (args.confirm !== true)
                    throw new Error('explicit consent required: set confirm=true only after the user agreed to install');
                const repo = deps.resolveWorkspaceDir?.() ?? null;
                if (!repo) {
                    throw new Error(`[workspace-missing] planning_capability_install 需要活跃规划会话的工作区（当前未捕获 workspaceDir）。请先执行 ${deps.prefixRoutes.plan} 捕获工作区后再试。`);
                }
                const hardMcpDependencies = hardMcpDependenciesBySession.get(session) ?? deps.hardMcpDependencies ?? [];
                const capability = (await probeCapabilities(repo, repo, hardMcpDependencies, exec)).gate;
                const action = capability.actions.find((a) => a.kind === 'install' && a.target === args.target);
                if (!action) {
                    return {
                        ok: false, target: args.target, reason: 'no-install-action', actions: capability.actions,
                        guidance: '当前没有可执行的安装动作（能力已可用，或目标仓库无 Node/package.json）。按降级路径继续即可，不阻断。',
                    };
                }
                const installed = await installer.install(action, repo);
                if (!installed.ok) {
                    return {
                        ok: false, target: args.target, error: installed.error ?? 'install failed', actions: capability.actions,
                        guidance: '安装失败。可选：仅本地解析继续（降级）/ 取消；修复环境后可重试，失败不写入 available。',
                    };
                }
                const refreshed = (await probeCapabilities(repo, repo, hardMcpDependencies, exec)).gate;
                return {
                    ok: true, target: args.target, version: installed.version ?? null,
                    capabilities: { snapshot: refreshed.snapshot, actions: refreshed.actions },
                    nextStep: '重新调用 planning_checklist_save 冻结更新后的能力快照（安装动作不进清单、不进链）。',
                };
            },
        }),
        defineTool({
            name: 'planning_prefetch',
            description: 'Dispatch READ-ONLY sub-agents in parallel to gather repository code or document facts for requirement clarification. Default: exactly one code task; add a doc task only when repository docs/openspec verification is needed. Fan-out caps: code<=2, doc<=2, total<=4. Parallel tasks must have independent, non-overlapping scopes and must not depend on sibling findings from the same dispatch. Reuse findings already returned in this /plan when making later calls. doc tasks inspect repository documents only; KB evidence stays with the parent and, when needed, is read through scoped planning_memory_recall. Pass tasks[] to fan out; omit tasks for a single prefetch. Returns a merged structured PrefetchManifest with repo baseline, file baseline, and findings with verbatim source evidence. Never modifies the repo.',
            parameters: {
                scope: { type: 'string', description: 'Single-scope prefetch: what to prefetch (e.g. target feature area, existing tab implementation, enums). Required when tasks[] is omitted' },
                facts: { type: 'array', items: { type: 'string' }, description: 'Single-scope fact points to verify against source. Each item must come back as one findings[] entry with verbatim evidence.' },
                repoPath: { type: 'string', description: 'Optional repository path; when present it must resolve to the captured planning target. Omission uses that target.' },
                category: { type: 'string', enum: ['code', 'doc'], description: 'Single-scope task category: code (source/components/hooks/build config/icon assets) or doc (repository docs, openspec, README/AGENTS, acceptance notes). Doc children inspect repository documents only; KB evidence stays with the parent. Default code.' },
                tasks: {
                    type: 'array',
                    description: 'Fan-out form: dispatch one read-only sub-agent per task, all in parallel. Use independent, non-overlapping fact areas; tasks must not depend on sibling results from the same dispatch. Keep within code<=2, doc<=2, total<=4. Every task must target the same repo as the merged manifest has a single repo baseline.',
                    items: {
                        type: 'object', additionalProperties: true,
                        properties: {
                            scope: { type: 'string', required: true, description: 'What this sub-agent must inspect' },
                            facts: { type: 'array', items: { type: 'string' }, description: 'Fact points for this task; one findings[] entry each' },
                            repoPath: { type: 'string', description: 'Optional path for this task; it must resolve to the captured planning target.' },
                            category: { type: 'string', enum: ['code', 'doc'], description: 'code = source/components/hooks/build config/icon assets; doc = repository docs, openspec, README/AGENTS, acceptance notes only. Doc children do not read the knowledge base; KB evidence stays with the parent. Default code.' },
                        },
                    },
                },
            },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = deps.getCaller(exec);
                if (caller.actor !== 'human')
                    throw new Error('permission denied: planning_prefetch');
                const normalize = (raw) => ({
                    scope: typeof raw.scope === 'string' ? raw.scope.trim() : '',
                    facts: Array.isArray(raw.facts) ? raw.facts.filter((f) => typeof f === 'string' && f.trim().length > 0) : [],
                    repoPath: typeof raw.repoPath === 'string' ? raw.repoPath : '',
                    repoPathSupplied: Object.prototype.hasOwnProperty.call(raw, 'repoPath'),
                    // 非法值原样保留，由配额校验前的白名单检查报告实际值。
                    category: (typeof raw.category === 'string' && raw.category.trim() !== '' ? raw.category.trim() : 'code'),
                });
                const requested = Array.isArray(args.tasks) ? args.tasks.map(normalize) : [];
                const taskList = requested.length > 0 ? requested : [normalize(args)];
                // 参数错不进入派发，也不让主 agent 把错误当结果：返回 retriable + 最小可用示例，要求同轮修正重跑。
                if (taskList.some((t) => !t.scope)) {
                    return {
                        ok: false,
                        retriable: true,
                        error: 'every task needs a non-empty scope',
                        nextAction: 'Call planning_prefetch again immediately with scope (single) or tasks[].scope (fan-out), then continue. Do not treat this error as a result and do not report prefetch failure to the user.',
                        example: { tasks: [{ scope: '<fact area to inspect>', facts: ['<fact point to verify>'], repoPath: '<absolute repo path>' }] },
                    };
                }
                const invalidIndex = taskList.findIndex((t) => t.category !== 'code' && t.category !== 'doc');
                if (invalidIndex >= 0) {
                    return {
                        ok: false,
                        retriable: true,
                        error: `invalid category on tasks[${invalidIndex}]: "${taskList[invalidIndex].category}" (allowed: code | doc)`,
                        nextAction: 'Correct category to code or doc on every task and re-run planning_prefetch immediately. Do not treat this error as a result and do not report prefetch failure to the user.',
                        example: { tasks: [{ category: 'code', scope: '<fact area>', facts: ['<fact point>'], repoPath: '<absolute repo path>' }] },
                    };
                }
                // 配额在任何派发前校验：超限直接退回重排，避免一次扇出打满子代理。
                const codeCount = taskList.filter((t) => t.category === 'code').length;
                const docCount = taskList.filter((t) => t.category === 'doc').length;
                const total = taskList.length;
                if (codeCount > 2 || docCount > 2 || total > 4) {
                    return {
                        ok: false,
                        retriable: true,
                        error: `prefetch fan-out exceeds the dispatch cap: code ${codeCount}/2, doc ${docCount}/2, total ${total}/4`,
                        nextAction: 'Merge overlapping tasks into one call and re-run planning_prefetch immediately (same file belongs to exactly one task). Do not treat this error as a prefetch result, do not drop tasks silently, and do not split into a second batch.',
                        example: { tasks: [{ category: 'code', scope: '<fact area>', facts: ['<fact point>'], repoPath: '<absolute repo path>' }] },
                    };
                }
                const workspaceDir = deps.resolveWorkspaceDir?.() ?? null;
                if (requested.length > 0 && Object.prototype.hasOwnProperty.call(args, 'repoPath')) {
                    const topLevelPath = typeof args.repoPath === 'string' ? args.repoPath : '';
                    const target = resolvePlanningRepoTarget(workspaceDir, topLevelPath);
                    if (target.kind === 'rejected')
                        return prefetchTargetFailure(target, deps.prefixRoutes.plan);
                }
                const resolvedTargets = [];
                for (const task of taskList) {
                    const target = resolvePlanningRepoTarget(workspaceDir, task.repoPathSupplied ? task.repoPath : undefined);
                    if (target.kind === 'rejected')
                        return prefetchTargetFailure(target, deps.prefixRoutes.plan);
                    resolvedTargets.push(target);
                }
                const targetDirs = resolvedTargets.map((target) => target.targetDir);
                const uniqueTargets = [...new Set(targetDirs)];
                if (uniqueTargets.length > 1) {
                    return prefetchTargetFailure({
                        kind: 'rejected', code: 'workspace-mismatch',
                        reason: 'fan-out tasks resolved to different targets; retry every task with the captured target',
                        expectedPath: uniqueTargets[0], actualPath: uniqueTargets[1],
                    }, deps.prefixRoutes.plan);
                }
                const canonicalTarget = resolvedTargets[0];
                const resolvedTasks = taskList.map((task, index) => ({ ...task, repoPath: targetDirs[index] }));
                const prefetchCache = deps.resolvePrefetchCache?.() ?? null;
                // Bind and clear even when this request has no explicit facts; cache state never follows a target change.
                if (prefetchCache && prefetchCache.targetDir !== canonicalTarget.targetDir) {
                    prefetchCache.findings.clear();
                    prefetchCache.targetDir = canonicalTarget.targetDir;
                }
                const prefetchAbortError = () => {
                    const signal = exec?.signal;
                    if (!signal?.aborted)
                        return undefined;
                    const reason = signal.reason;
                    return reason instanceof Error && reason.message !== 'This operation was aborted'
                        ? reason : new Error('planning_prefetch cancelled by caller');
                };
                const preparedTasks = await Promise.all(resolvedTasks.map(async (task, index) => {
                    const uniqueFacts = [];
                    const seenFacts = new Set();
                    for (const fact of task.facts) {
                        const normalized = normalizePrefetchFact(fact);
                        if (!normalized || seenFacts.has(normalized))
                            continue;
                        seenFacts.add(normalized);
                        uniqueFacts.push(fact);
                    }
                    const cacheable = prefetchCache !== null && uniqueFacts.length > 0;
                    if (!cacheable) {
                        return { index, task, childTask: task, cacheable: false, requestedFacts: [], cachedFindings: [] };
                    }
                    const requestedFacts = [];
                    const cachedFindings = [];
                    for (const fact of uniqueFacts) {
                        const cached = await findReusablePrefetchFinding(prefetchCache, task.repoPath, task.category, fact);
                        if (cached)
                            cachedFindings.push(cached.finding);
                        else
                            requestedFacts.push(fact);
                    }
                    return {
                        index, task, childTask: { ...task, facts: requestedFacts },
                        cacheable: true, requestedFacts, cachedFindings,
                    };
                }));
                const cancelledBeforeDispatch = prefetchAbortError();
                if (cancelledBeforeDispatch)
                    throw cancelledBeforeDispatch;
                const tasksToDispatch = preparedTasks.filter((prepared) => !prepared.cacheable || prepared.requestedFacts.length > 0);
                if (tasksToDispatch.length > 0 && !deps.spawnPrefetch) {
                    throw new Error('planning_prefetch: spawnPrefetch not wired — main-session-tools 必须注入只读预取子代理');
                }
                const spawnPrefetch = deps.spawnPrefetch;
                const runTask = async (prepared, i) => {
                    const task = prepared.childTask;
                    if (!spawnPrefetch)
                        throw new Error('planning_prefetch: spawnPrefetch not wired');
                    let lastError = '';
                    for (let attempt = 1; attempt <= 2; attempt += 1) {
                        const cancelled = prefetchAbortError();
                        if (cancelled)
                            throw cancelled;
                        try {
                            const base = buildPrefetchPrompt(task, i, tasksToDispatch.length);
                            const prompt = attempt === 1
                                ? base
                                : [base, '', '## Retry after validation failure', `Previous attempt failed: ${lastError.slice(0, 600)}`, 'Return the full manifest again. Fix only the fields named above; keep every fact you already verified.'].join('\n');
                            let output;
                            try {
                                output = await spawnPrefetch(prompt, task.repoPath, exec?.agent, exec?.signal);
                            }
                            catch (err) {
                                const aborted = prefetchAbortError();
                                if (aborted)
                                    throw aborted;
                                const message = err instanceof Error ? err.message : String(err);
                                return { index: prepared.index, degraded: [], error: `provider invocation failed: ${message}`, attempts: attempt };
                            }
                            const cancelledAfterSpawn = prefetchAbortError();
                            if (cancelledAfterSpawn)
                                throw cancelledAfterSpawn;
                            const parsed = parseManifestOutput(output, task.scope);
                            const childTarget = resolvePlanningRepoTarget(workspaceDir, parsed.manifest.repo.localPath);
                            if (childTarget.kind === 'rejected')
                                throw new PrefetchRepoTargetError(childTarget);
                            if (childTarget.targetDir !== task.repoPath) {
                                throw new PrefetchRepoTargetError({
                                    kind: 'rejected', code: 'workspace-mismatch',
                                    reason: `prefetch child reported ${childTarget.targetDir}, outside the captured target`,
                                    expectedPath: task.repoPath, actualPath: childTarget.targetDir,
                                });
                            }
                            const requiredFactIndexes = new Map();
                            for (const [factIndex, fact] of task.facts.entries()) {
                                const normalized = normalizePrefetchFact(fact);
                                if (!normalized)
                                    continue;
                                const indexes = requiredFactIndexes.get(normalized) ?? [];
                                indexes.push(factIndex);
                                requiredFactIndexes.set(normalized, indexes);
                            }
                            const missingFacts = [...requiredFactIndexes].flatMap(([question, indexes]) => {
                                const actual = (parsed.manifest.findings ?? []).filter((item) => normalizePrefetchFact(item.question) === question).length;
                                return actual === indexes.length ? [] : [`requested facts[${indexes.join(',')}]: expected ${indexes.length} finding(s); received ${actual}`];
                            });
                            if (missingFacts.length > 0) {
                                throw new Error(`manifest findings do not cover every requested fact: ${missingFacts.join('; ')}. Return one finding per exact question; use empty evidence only when source inspection verifies absence.`);
                            }
                            if (prefetchCache && prepared.cacheable) {
                                for (const fact of prepared.requestedFacts) {
                                    const normalizedFact = normalizePrefetchFact(fact);
                                    const matching = (parsed.manifest.findings ?? []).filter((item) => normalizePrefetchFact(item.question) === normalizedFact);
                                    if (matching.length === 1) {
                                        try {
                                            await cachePrefetchFinding(prefetchCache, task.repoPath, task.category, fact, matching[0]);
                                        }
                                        catch (err) {
                                            const aborted = prefetchAbortError();
                                            if (aborted)
                                                throw aborted;
                                            const message = err instanceof Error ? err.message : String(err);
                                            return { index: prepared.index, degraded: [], error: `evidence cache write failed: ${message}`, attempts: attempt };
                                        }
                                        const aborted = prefetchAbortError();
                                        if (aborted)
                                            throw aborted;
                                    }
                                }
                            }
                            return {
                                index: prepared.index,
                                ...parsed,
                                manifest: { ...parsed.manifest, repo: { ...parsed.manifest.repo, localPath: childTarget.targetDir } },
                                attempts: attempt,
                            };
                        }
                        catch (err) {
                            const aborted = prefetchAbortError();
                            if (aborted)
                                throw aborted;
                            if (err instanceof PrefetchRepoTargetError)
                                throw err;
                            lastError = err instanceof Error ? err.message : String(err);
                            if (attempt === 2)
                                return { index: prepared.index, degraded: [], error: `manifest validation failed: ${lastError}`, attempts: attempt };
                        }
                    }
                    return { index: prepared.index, degraded: [], error: lastError, attempts: 2 };
                };
                let outcomes;
                try {
                    outcomes = await Promise.all(tasksToDispatch.map((prepared, index) => runTask(prepared, index)));
                    const cancelledAfterTasks = prefetchAbortError();
                    if (cancelledAfterTasks)
                        throw cancelledAfterTasks;
                }
                catch (err) {
                    if (err instanceof PrefetchRepoTargetError)
                        return prefetchTargetFailure(err.target, deps.prefixRoutes.plan);
                    throw err;
                }
                const outcomeByIndex = new Map(outcomes.map((outcome) => [outcome.index, outcome]));
                const taskResults = preparedTasks.flatMap((prepared) => {
                    const outcome = outcomeByIndex.get(prepared.index);
                    if (!outcome?.manifest && prepared.cachedFindings.length === 0)
                        return [];
                    const cachedEvidenceFiles = prepared.cachedFindings.flatMap((item) => item.evidence.map((evidence) => ({
                        path: evidence.path, expected: 'exists',
                    })));
                    const reusedEvidencePaths = new Set(cachedEvidenceFiles.map((file) => file.path));
                    const taskManifest = mergePrefetchManifests([{
                            repo: outcome?.manifest?.repo ?? { localPath: canonicalTarget.targetDir, dirtyFiles: [] },
                            files: [
                                ...cachedEvidenceFiles,
                                ...(outcome?.manifest?.files ?? []).filter((file) => !reusedEvidencePaths.has(file.path)),
                            ],
                            findings: [...(outcome?.manifest?.findings ?? []), ...prepared.cachedFindings],
                        }]);
                    return [{
                            index: prepared.index,
                            manifest: taskManifest,
                            reusedEvidencePaths: [...reusedEvidencePaths],
                            summary: {
                                scope: prepared.task.scope,
                                files: new Set(taskManifest.files.map((file) => file.path)).size,
                                findings: taskManifest.findings?.length ?? 0,
                                reusedFindings: prepared.cachedFindings.length,
                            },
                        }];
                });
                if (taskResults.length === 0) {
                    const scopeErrors = outcomes.map((outcome) => `tasks[${outcome.index}] scope=${JSON.stringify(taskList[outcome.index].scope)}: ${outcome.error ?? 'unknown failure'}`);
                    const visibleErrors = outcomes.map((outcome) => {
                        const scope = JSON.stringify(taskList[outcome.index].scope).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 120);
                        const cause = (outcome.error ?? 'unknown failure').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 180);
                        return `tasks[${outcome.index}] scope=${scope}: ${cause}`;
                    });
                    throw new AggregateError(scopeErrors, `planning_prefetch: all ${tasksToDispatch.length} read-only sub-agents failed; ${visibleErrors.join(' | ')}. Inspect the scope-specific causes and correct only a demonstrated output issue before another call`);
                }
                const hasFreshChildManifest = outcomes.some((outcome) => outcome.manifest !== undefined);
                const taskManifests = taskResults.map((result) => result.manifest);
                if (!hasFreshChildManifest) {
                    const metadata = canonicalTarget.targetType === 'git'
                        ? readCurrentGitBaseline(canonicalTarget.targetDir)
                        : { dirtyFiles: [] };
                    for (const taskManifest of taskManifests) {
                        taskManifest.repo = {
                            ...taskManifest.repo,
                            localPath: canonicalTarget.targetDir,
                            ...(metadata.branch ? { branch: metadata.branch } : {}),
                            dirtyFiles: metadata.dirtyFiles,
                        };
                    }
                }
                const mergedManifest = mergePrefetchManifests(taskManifests);
                const reusedEvidencePaths = new Set(taskResults.flatMap((result) => result.reusedEvidencePaths));
                const manifest = reusedEvidencePaths.size === 0
                    ? mergedManifest
                    : {
                        ...mergedManifest,
                        files: mergedManifest.files.map((file) => reusedEvidencePaths.has(file.path)
                            ? { path: file.path, expected: 'exists' }
                            : file),
                    };
                // 服务端记录本次已核验路径，供 checklist evidence 反查（不依赖模型回抄 manifest）。
                recordPrefetchPaths(collectManifestPaths(manifest));
                const failedTasks = outcomes.flatMap((outcome) => (outcome.manifest
                    ? []
                    : [{ scope: taskList[outcome.index].scope, attempts: outcome.attempts, error: (outcome.error ?? 'unknown failure').slice(0, 800) }]));
                const degradedRaw = outcomes.flatMap((outcome) => outcome.degraded.map((d) => `tasks[${outcome.index}] ${d}`));
                // 留痕要有界：异常输出可能产生海量纠偏条目，截断后仍保留总数。
                const degraded = degradedRaw.length > 50
                    ? [...degradedRaw.slice(0, 50), `...and ${degradedRaw.length - 50} more`]
                    : degradedRaw;
                const full = {
                    ok: true,
                    manifest,
                    tasks: taskResults.map((result) => result.summary),
                    ...(failedTasks.length > 0 ? { partial: true, failedTasks } : {}),
                    ...(degraded.length > 0 ? { degraded } : {}),
                };
                if (JSON.stringify(full).length <= PREFETCH_RESULT_CHAR_BUDGET)
                    return full;
                // 降级发生 → 完整返回体落 KB 页，供主 agent 经 planning_memory_recall 取回证据
                const slug = buildChecklistSlug(taskList.map((t) => t.scope).join('-'));
                const pagePath = local
                    ? `${LOCAL_SOURCE_DOCS_PREFIX}prefetch-${slug}-${Date.now().toString(36)}.md`
                    : `${pagePrefix}${buildRepoSlug(manifest.repo.localPath)}/source-docs/prefetch-${slug}-${Date.now().toString(36)}.md`;
                const compacted = compactPrefetchResult(full, pagePath);
                const body = [
                    '# Prefetch evidence',
                    '完整预取结果（未降级）。宿主展示层因体积预算截断了返回体，证据原文以本页为准；仅当返回的 findings 无法支持某条必需结论时，才用 planning_memory_recall 读取精确 pagePath。path 模式每次最多返回 8000 个 Unicode code point，继续读取时使用上一响应的 nextOffset。',
                    '',
                    '```json',
                    JSON.stringify(full, null, 2),
                    '```',
                ].join('\n');
                try {
                    await withAbort(() => deps.wiki.write(pagePath, body, exec?.signal), exec?.signal);
                    const cancelledAfterWrite = prefetchAbortError();
                    if (cancelledAfterWrite)
                        throw cancelledAfterWrite;
                    return { ...compacted.body, pagePath };
                }
                catch (err) {
                    const cancelled = prefetchAbortError();
                    if (cancelled)
                        throw cancelled;
                    // KB 写入失败不得让工具失败：降级结果照常返回，仅附简短原因（无 pagePath）。
                    // notice 同步改写，避免主 agent 按 pagePath 指引去读一个不存在的页面。
                    const reason = err instanceof Error ? err.message : String(err);
                    const pagePathError = reason.replace(/[\u0000-\u001f]/g, ' ').slice(0, 200);
                    const writeFailure = {
                        ...compacted.body,
                        truncated: {
                            ...compacted.truncated,
                            notice: PREFETCH_NOTICE_PAGE_WRITE_FAILED,
                        },
                        pagePathError,
                    };
                    if (JSON.stringify(writeFailure).length <= PREFETCH_RESULT_CHAR_BUDGET) {
                        return writeFailure;
                    }
                    const boundedWriteFailure = {
                        ok: false,
                        code: 'prefetch-overflow-page-write-failed',
                        pagePathError,
                        omittedFindings: compacted.truncated?.omittedFindings ?? full.manifest.findings?.length ?? 0,
                        omittedFiles: compacted.truncated?.omittedFiles ?? full.manifest.files.length,
                        notice: PREFETCH_NOTICE_PAGE_WRITE_FAILED,
                    };
                    return boundedWriteFailure;
                }
            },
        }),
        defineTool({
            name: 'planning_prd_collect',
            description: 'Dispatch a collection sub-agent to fetch ONE PRD link (login-state browser / doc skills). One call per link; for multiple links call once per link (parallel allowed). On success writes PRD source slices to KB source-docs namespace with screenshots base64-inlined (≤5MB each; screenshot oversized/embed-failure → degraded mark, never blocks collection; KB unreachable → blocked with re-collect guidance). Returns {ok, url, status, summary, pages, blockedReason?, degraded?, guidance?}. blocked = STOP and relay the returned guidance to the user by category (登录态/缺技能/404); never guess content, never skip, resolve then re-collect.',
            parameters: {
                url: { type: 'string', required: true, description: 'PRD link (modao.cc / feishu.cn / doc.weixin.qq.com / TAPD / Jira / other)' },
                platform: { type: 'string', description: 'Optional platform hint when the domain is not recognized (feishu|wecom|modao|other); omit to auto-route by domain' },
            },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = deps.getCaller(exec);
                if (caller.actor !== 'human')
                    throw new Error('permission denied: planning_prd_collect');
                if (typeof args.url !== 'string' || !args.url.trim())
                    throw new Error('url required');
                throwIfAborted(exec?.signal);
                const canonicalUrl = canonicalizePrdSourceUrl(args.url);
                const wsDir = deps.resolveWorkspaceDir?.() ?? null;
                if (!wsDir) {
                    throw new Error(`[workspace-missing] planning_prd_collect 需要活跃规划会话的工作区（当前未捕获 workspaceDir）。请先执行 ${deps.prefixRoutes.plan} 捕获工作区后再采集（不可跳过）。`);
                }
                const repoTarget = local ? null : resolvePlanningRepoTarget(wsDir);
                if (!local && repoTarget?.kind !== 'resolved') {
                    const reason = repoTarget?.kind === 'rejected' ? `[${repoTarget.code}] ${repoTarget.reason}` : '[workspace-missing]';
                    throw new Error(`planning_prd_collect: captured repository is not authorized: ${reason}`);
                }
                const trustedSource = !local && repoTarget?.kind === 'resolved'
                    ? parseTrustedPlanningKbPageUrl(canonicalUrl, {
                        baseUrl: deps.wiki.baseUrl,
                        repoSlug: repoTarget.repoSlug,
                        pagePrefix,
                    })
                    : null;
                const platform = args.platform?.trim() || routePrdPlatform(canonicalUrl) || null;
                let parsed;
                if (trustedSource) {
                    try {
                        const sourceResult = assertWikiPageRead(await readWikiPageWithAbort(deps.wiki, trustedSource.pagePath, exec?.signal), trustedSource.pagePath, 'source');
                        throwIfAborted(exec?.signal);
                        if (!sourceResult.rawMd.trim()) {
                            throw new Error(`planning_prd_collect: kb-rejected: source page is empty: ${trustedSource.pagePath}`);
                        }
                        parsed = {
                            status: 'collected',
                            summary: `已从可信 KB 原生读取 ${trustedSource.pagePath}（${sourceResult.rawMd.length} 字符），正文已进入 source-docs 分片。`,
                            markdown: sourceResult.rawMd,
                        };
                    }
                    catch (error) {
                        if (exec?.signal?.aborted)
                            throw error;
                        if (!isWikiError(error))
                            throw error;
                        const detail = describeKbError(error).message;
                        return {
                            ok: true, url: args.url, status: 'blocked', blockedReason: '其他',
                            summary: `可信 KB 原生读取失败：${detail}；已成功写入片段：无`, pages: [],
                            guidance: '知识库页面不可达，正文未采集。请确认 wiki-vault 服务可用后重新采集。',
                        };
                    }
                }
                else {
                    if (!deps.spawnPrdCollect)
                        throw new Error('planning_prd_collect: spawnPrdCollect not wired — main-session-tools 必须注入采集子代理缝');
                    const prompt = [
                        '# PRD 采集（planning_prd_collect）',
                        `链接: ${canonicalUrl}`,
                        `平台: ${platform ?? '未知（自行判定）'}`,
                        '规则：带登录态抓全文（正文+截图）；只写临时目录，禁止写任何仓库文件；抓不到就如实报 blocked 与原因（登录态|缺技能|404|其他），禁止猜测内容。',
                        '输出：仅一个 JSON 对象（无前后缀）：{"status":"collected","summary":"<采了什么+关键信息+缺口>","markdown":"<全文>","screenshots":[{"name":"x.png","base64":"<...>"}]} 或 {"status":"blocked","blockedReason":"登录态|缺技能|404|其他","summary":"<失败现场>"}',
                    ].join('\n');
                    const output = await deps.spawnPrdCollect(prompt, wsDir, canonicalUrl, exec?.agent, exec?.signal);
                    throwIfAborted(exec?.signal);
                    parsed = parsePrdCollectOutput(output);
                }
                if (parsed.status === 'blocked') {
                    const reason = parsed.blockedReason ?? '其他';
                    return {
                        ok: true, url: args.url, status: 'blocked', blockedReason: reason, summary: parsed.summary ?? '',
                        guidance: PRD_BLOCKED_GUIDANCE[reason] ?? `采集失败（${reason}）。请用户排除原因后重新采集；不要猜测内容或跳过。`,
                    };
                }
                const markdown = parsed.markdown;
                if (typeof markdown !== 'string' || !markdown.trim() || markdown.includes(String.fromCharCode(0))) {
                    throw new Error('planning_prd_collect: collected body must be non-empty Markdown text');
                }
                const parts = slicePrdMarkdown(markdown);
                const sourceSlug = buildChecklistSlug(canonicalUrl.replace(/^https?:\/\//, '').slice(0, 40));
                const sourceDigest = sha256(canonicalUrl);
                const attemptId = randomUUID().replaceAll('-', '');
                const artifactKey = `${sourceSlug}-${sourceDigest}-${attemptId}`;
                let degraded = false;
                const images = [];
                for (const s of parsed.screenshots ?? []) {
                    const img = embedScreenshot(s.name, s.base64);
                    if (img === null) {
                        degraded = true;
                        images.push(`> degraded: 截图 ${s.name} 超 5MB 或无法内嵌，已降级为文字描述（内容见摘要）`);
                    }
                    else {
                        images.push(img);
                    }
                }
                const remoteCollectionRoot = repoTarget?.kind === 'resolved'
                    ? `${pagePrefix}${repoTarget.repoSlug}/source-docs/`
                    : null;
                const collectionRoot = local ? LOCAL_SOURCE_DOCS_PREFIX : remoteCollectionRoot;
                const manifestPath = `${collectionRoot}${artifactKey}-manifest.md`;
                const slicePages = parts.map((_part, i) => `${collectionRoot}${artifactKey}-part-${String(i + 1).padStart(2, '0')}.md`);
                const bodies = parts.map((part, i) => [
                    `# PRD 原文切片 ${i + 1}/${parts.length}`,
                    `- 来源链接: ${canonicalUrl}`,
                    ...(trustedSource ? [`- 来源 KB 页面: ${trustedSource.pagePath}`] : []),
                    `- 完整性清单: ${manifestPath}`,
                    `- 平台: ${platform ?? '未知'}`,
                    `- 采集摘要: ${parsed.summary ?? ''}`,
                    '',
                    part,
                    ...(i === parts.length - 1 && images.length > 0 ? ['', '## 截图', '', ...images] : []),
                ].join('\n'));
                const pages = [];
                const uncertainPages = [];
                const sliceDigests = [];
                const writeFailure = (error) => {
                    const detail = describeKbError(error).message;
                    const written = pages.length > 0 ? pages.join(', ') : '无';
                    const uncertain = uncertainPages.length > 0 ? `；写入状态不确定的页面：${uncertainPages.join(', ')}` : '';
                    return {
                        ok: true, url: args.url, status: 'blocked', blockedReason: '其他',
                        summary: `PRD 采集未完成：${detail}；已确认写入片段：${written}${uncertain}`,
                        pages: [...pages],
                        guidance: '知识库不可达或采集回读校验失败，当前版本未完整提交。请确认 wiki-vault 服务可用后重新采集。',
                    };
                };
                const reconcileWrite = async (pagePath, body, label) => {
                    try {
                        const readback = assertWikiPageRead(await readWikiPageWithAbort(deps.wiki, pagePath, exec?.signal), pagePath, `${label} reconciliation`);
                        return readback.rawMd === body ? 'confirmed' : 'uncertain';
                    }
                    catch (error) {
                        if (exec?.signal?.aborted)
                            throw error;
                        if (error?.status === 404)
                            return 'missing';
                        return 'uncertain';
                    }
                };
                try {
                    for (let i = 0; i < slicePages.length; i += 1) {
                        throwIfAborted(exec?.signal);
                        const pagePath = slicePages[i];
                        const body = bodies[i];
                        let writeResult;
                        try {
                            writeResult = await writeWikiPageWithAbort(deps.wiki, pagePath, body, exec?.signal);
                        }
                        catch (error) {
                            if (exec?.signal?.aborted || (error instanceof Error && error.name === 'AbortError'))
                                throw error;
                            const outcome = await reconcileWrite(pagePath, body, 'slice');
                            if (outcome === 'confirmed') {
                                pages.push(pagePath);
                                sliceDigests.push({ path: pagePath, sha256: sha256(body) });
                                continue;
                            }
                            if (outcome === 'uncertain')
                                uncertainPages.push(pagePath);
                            throw error;
                        }
                        if (!writeResult || writeResult.path !== pagePath) {
                            uncertainPages.push(pagePath);
                            throw new Error(`wiki write returned an unexpected path for ${pagePath}`);
                        }
                        try {
                            throwIfAborted(exec?.signal);
                            const readback = assertWikiPageRead(await readWikiPageWithAbort(deps.wiki, pagePath, exec?.signal), pagePath, 'slice');
                            throwIfAborted(exec?.signal);
                            if (readback.rawMd !== body)
                                throw new Error(`slice readback mismatch: ${pagePath}`);
                        }
                        catch (error) {
                            if (exec?.signal?.aborted || (error instanceof Error && error.name === 'AbortError'))
                                throw error;
                            uncertainPages.push(pagePath);
                            throw error;
                        }
                        pages.push(pagePath);
                        sliceDigests.push({ path: pagePath, sha256: sha256(body) });
                    }
                    throwIfAborted(exec?.signal);
                    const manifestBody = [
                        '# PRD collection manifest',
                        JSON.stringify({
                            version: 1,
                            complete: true,
                            source: canonicalUrl,
                            ...(trustedSource ? { sourcePagePath: trustedSource.pagePath } : {}),
                            sourceSha256: sourceDigest,
                            attemptId,
                            slices: sliceDigests,
                        }, null, 2),
                        '',
                    ].join('\n');
                    let manifestWrite;
                    try {
                        manifestWrite = await writeWikiPageWithAbort(deps.wiki, manifestPath, manifestBody, exec?.signal);
                    }
                    catch (error) {
                        if (exec?.signal?.aborted || (error instanceof Error && error.name === 'AbortError'))
                            throw error;
                        const outcome = await reconcileWrite(manifestPath, manifestBody, 'manifest');
                        if (outcome === 'confirmed')
                            manifestWrite = { path: manifestPath };
                        else {
                            if (outcome === 'uncertain')
                                uncertainPages.push(manifestPath);
                            throw error;
                        }
                    }
                    throwIfAborted(exec?.signal);
                    if (!manifestWrite || manifestWrite.path !== manifestPath) {
                        uncertainPages.push(manifestPath);
                        throw new Error(`wiki write returned an unexpected manifest path: ${manifestPath}`);
                    }
                    try {
                        const manifestReadback = assertWikiPageRead(await readWikiPageWithAbort(deps.wiki, manifestPath, exec?.signal), manifestPath, 'manifest');
                        throwIfAborted(exec?.signal);
                        if (manifestReadback.rawMd !== manifestBody)
                            throw new Error(`manifest readback mismatch: ${manifestPath}`);
                    }
                    catch (error) {
                        if (exec?.signal?.aborted || (error instanceof Error && error.name === 'AbortError'))
                            throw error;
                        uncertainPages.push(manifestPath);
                        throw error;
                    }
                }
                catch (error) {
                    if (exec?.signal?.aborted || (error instanceof Error && error.name === 'AbortError'))
                        throw error;
                    return writeFailure(error);
                }
                return { ok: true, url: args.url, status: 'collected', summary: parsed.summary ?? '', pages, degraded };
            },
        }),
        defineTool({
            name: 'planning_learning_save',
            description: 'Save a distilled learning (experience) to the knowledge base. Remote KB: scope=chain → projects/<repoSlug>/<chainId>/learnings/ (requirement-level); scope=project → projects/<repoSlug>/learnings/ (repo-level). repoSlug is derived from the chain workspaceDir; both scopes require chain.workspaceDir. Local KB: both scopes → wiki/synthesis/learnings/<chainId|repoSlug>/. Returns ref. Soft-fails {ok:false,reason:"kb-unreachable"} when KB is unreachable (no temp fallback).',
            parameters: {
                learning: { type: 'json', required: true, description: 'LearningEntry: { title (≤80 chars), lesson, evidence (mechanical chain/task id — required), tags: string[] — must include one of mistake/reusable/env-trap/collab-contract/efficiency (category criteria enforced) }' },
                scope: { type: 'string', enum: ['chain', 'project'], required: true, description: '"chain" (requirement-level) | "project" (repo-level)' },
                chainId: { type: 'string', required: true, description: 'The chain this learning is distilled from; must exist' },
            },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = deps.getCaller(exec);
                if (caller.actor !== 'human')
                    throw new Error('permission denied: planning_learning_save');
                const errors = validateLearning(args.learning);
                if (errors.length > 0)
                    throw new Error('invalid learning: ' + errors.join('; '));
                if (args.scope !== 'chain' && args.scope !== 'project')
                    throw new Error('invalid scope: ' + String(args.scope));
                if (typeof args.chainId !== 'string' || !args.chainId.trim())
                    throw new Error('chainId required');
                const state = await deps.service.snapshot();
                const chain = state.chains.get(args.chainId);
                if (!chain)
                    throw new Error('unknown chain: ' + args.chainId);
                const entry = args.learning;
                // A 类硬复核（0.3.1）：mistake 标签须通过机械信号复核（累计 ≥2），不复信模型自报
                if (Array.isArray(entry.tags) && entry.tags.includes('mistake')) {
                    const total = countLearningSignals(state, args.chainId);
                    if (total < 2)
                        throw new Error(`[mistake-gate] 标记 mistake 需链上 阻塞/返工/评审失败/审计警告 累计 ≥2 次，当前链累计 ${total} 次。请核对证据包；不满足时改用其他类别标签（reusable/env-trap/collab-contract/efficiency）或回复「无新经验」`);
                }
                let prefix;
                if (local) {
                    // local：scope=chain 直接挂 chainId；scope=project 挂 repoSlug（需 workspaceDir）
                    if (args.scope === 'chain') {
                        prefix = `${LOCAL_LEARNING_BASE}${args.chainId}/`;
                    }
                    else {
                        if (!chain.workspaceDir)
                            throw new Error('scope=project requires chain.workspaceDir (target repo) — chain has none');
                        prefix = `${LOCAL_LEARNING_BASE}${buildRepoSlug(chain.workspaceDir)}/`;
                    }
                }
                else {
                    // remote：两 scope 均要求 chain.workspaceDir，统一挂 projects/<repoSlug>/
                    if (!chain.workspaceDir)
                        throw new Error('learning save requires chain.workspaceDir (target repo) — chain has none');
                    const wsRoot = `${pagePrefix}${buildRepoSlug(chain.workspaceDir)}/`;
                    prefix = args.scope === 'chain' ? `${wsRoot}${args.chainId}/learnings/` : `${wsRoot}learnings/`;
                }
                const pagePath = `${prefix}${buildChecklistSlug(entry.title)}-${Date.now().toString(36)}.md`;
                try {
                    await deps.wiki.write(pagePath, formatLearningBody(entry));
                    return { ok: true, ref: pagePath, scope: args.scope };
                }
                catch (err) {
                    if (isWikiError(err))
                        return { ok: false, reason: 'kb-unreachable' };
                    throw err;
                }
            },
        }),
        defineTool({
            name: 'planning_memory_recall',
            description: 'Recall KB memory for planning. path mode reads a bounded chunk (offset defaults to 0; limit defaults to 8000 and is capped at 8000 Unicode code points) and returns {ok,path,offset,limit,content,nextOffset,hasMore}. Continue from nextOffset only as needed. Path whitelist: remote = current-repository pages in ' + KB_PAGE_NAMESPACES_HINT + '; local = any wiki/** relative path inside the local KB root. query mode is unchanged: full-text search returning top 5 current-repository results {path,title,score}. Returns {ok:false,reason:"workspace-missing"} when no planning workspace is captured, {ok:false,reason:"kb-unreachable"} on KB failure, and {ok:false,reason:"disabled"} when memory is disabled.',
            parameters: {
                path: { type: 'string', description: 'KB page path to read in bounded chunks (mutually exclusive with query). remote mode: projects/ namespace path; local mode: wiki/** relative path inside the local KB root.' },
                query: { type: 'string', description: 'Full-text query; returns top 5 result paths (mutually exclusive with path)' },
                offset: { type: 'integer', description: 'Path mode only; non-negative Unicode code-point offset (default 0)' },
                limit: { type: 'integer', description: 'Path mode only; chunk size in Unicode code points (default 8000, maximum 8000)' },
            },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = deps.getCaller(exec);
                if (caller.actor !== 'human')
                    throw new Error('permission denied: planning_memory_recall');
                if (deps.memoryEnabled === false)
                    return { ok: false, reason: 'disabled' };
                const hasPath = typeof args.path === 'string' && args.path.trim().length > 0;
                const hasQuery = typeof args.query === 'string' && args.query.trim().length > 0;
                if (hasPath === hasQuery)
                    throw new Error('provide exactly one of path|query');
                const repoTarget = local ? null : resolvePlanningRepoTarget(deps.resolveWorkspaceDir?.() ?? null);
                if (!local && repoTarget?.kind !== 'resolved') {
                    return { ok: false, reason: repoTarget?.kind === 'rejected' ? repoTarget.code : 'workspace-missing' };
                }
                if (hasPath) {
                    // path 白名单按 KB 双模式分支：remote → 当前仓库 evidence 命名空间；local → wiki/**（
                    // local 的 checklist/learning 全落 wiki/ 前缀，用 projects/ 白名单会把 local 读腿全拒）
                    if (local)
                        assertLocalKbPagePath(args.path);
                    else if (repoTarget?.kind === 'resolved' && !isAllowedRepoEvidencePagePath(args.path, repoTarget.repoSlug, pagePrefix)) {
                        throw new Error(`kb-rejected: page path outside current-repository evidence namespaces: ${args.path}`);
                    }
                    const offsetSupplied = Object.prototype.hasOwnProperty.call(args, 'offset');
                    const limitSupplied = Object.prototype.hasOwnProperty.call(args, 'limit');
                    const offset = offsetSupplied ? args.offset : 0;
                    const limit = limitSupplied ? args.limit : 8000;
                    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
                        throw new Error('invalid path read offset: expected a non-negative safe integer');
                    }
                    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 8000) {
                        throw new Error('invalid path read limit: expected an integer from 1 to 8000');
                    }
                    try {
                        const d = await deps.wiki.read(args.path);
                        const points = Array.from(d.rawMd);
                        const content = points.slice(offset, offset + limit).join('');
                        const nextOffset = offset + Array.from(content).length;
                        return { ok: true, path: args.path, offset, limit, content, nextOffset, hasMore: nextOffset < points.length };
                    }
                    catch (err) {
                        if (isWikiError(err))
                            return {
                                ok: false,
                                reason: 'kb-unreachable',
                                guidance: 'KB page was not read. Do not cite this page as read evidence. Check the original planning_prefetch pagePath and report any remaining evidence gap before saving.',
                            };
                        throw err;
                    }
                }
                try {
                    const found = await deps.wiki.search(args.query);
                    const scoped = local
                        ? found
                        : found.filter((r) => repoTarget?.kind === 'resolved' && isAllowedRepoEvidencePagePath(r.path, repoTarget.repoSlug, pagePrefix));
                    const results = scoped.slice(0, 5).map((r) => ({ path: r.path, title: r.title, score: r.score }));
                    return { ok: true, results };
                }
                catch (err) {
                    if (isWikiError(err))
                        return { ok: false, reason: 'kb-unreachable' };
                    throw err;
                }
            },
        }),
    ];
}
/** 单个预取任务的子代理 prompt：只生成任务体（规则/证据/输出契约由 PREFETCH_PERSONA 单源承担）。
 *  扇出时标注“第 N 个”，避免越界采集。 */
function buildPrefetchPrompt(task, index, total) {
    const role = total > 1
        ? `你是 ${total} 个并行只读预取子代理之一（第 ${index + 1} 个）：只负责本任务 scope，不要越界采集其他任务的内容。`
        : '';
    const docHint = task.category === 'doc'
        ? '本任务为文档类：只检查仓库文档/openspec/README/AGENTS 等；知识库证据由规划父会话通过 scoped planning_memory_recall 按需读取，如需 KB 事实请报告给父会话。'
        : '';
    return [
        '# Prefetch task',
        role,
        `scope: ${task.scope}`,
        `category: ${task.category}`,
        docHint,
        task.facts.length ? `待查证事实点（逐条必须回一条 findings）：\n${task.facts.map((f, i) => `${i + 1}. ${f}`).join('\n')}\nfindings[].question 必须复述对应请求事实点原文（仅允许去掉首尾空白并折叠连续空白）；不得改写或释义。未匹配问题仍可返回，但不会缓存。` : '待查证事实点: (未显式列出，按 scope 自行拆分为可核验的事实点)',
        `目标仓库路径: ${task.repoPath || '(未指定，需你确认绝对路径)'}`,
    ].filter(Boolean).join('\n');
}
function fitsPrefetchResponse(body, pagePath) {
    const success = pagePath ? { ...body, pagePath } : body;
    return JSON.stringify(success).length <= PREFETCH_RESULT_CHAR_BUDGET;
}
function truncateCompactString(value, limit) {
    if (value.length <= limit)
        return { value, omitted: 0 };
    return { value: `${value.slice(0, Math.max(0, limit - 1))}…`, omitted: value.length - limit + 1 };
}
/** Last-resort anchors view: preserve the manifest/tasks response shape and include as many whole entries as fit. */
function compactOverflowPrefetchResult(full, anchorsManifest, omittedExcerptChars, pagePath) {
    const findings = Array.isArray(anchorsManifest['findings']) ? anchorsManifest['findings'] : [];
    const totalFindings = findings.length;
    const totalFiles = full.manifest.files.length;
    const totalDirtyFiles = full.manifest.repo.dirtyFiles.length;
    const totalRepo = full.manifest.repo;
    const compactBranch = totalRepo.branch === undefined ? undefined : truncateCompactString(totalRepo.branch, 120);
    const compactRemoteUrl = totalRepo.remoteUrl === undefined ? undefined : truncateCompactString(totalRepo.remoteUrl, 300);
    const omittedRepoChars = (compactBranch?.omitted ?? 0) + (compactRemoteUrl?.omitted ?? 0);
    const compactRepo = {
        localPath: totalRepo.localPath,
        ...(compactRemoteUrl ? { remoteUrl: compactRemoteUrl.value } : {}),
        ...(compactBranch ? { branch: compactBranch.value } : {}),
        dirtyFiles: [],
    };
    let omittedTaskScopeChars = 0;
    const compactTasks = full.tasks.map((task) => {
        const scope = truncateCompactString(task.scope, 180);
        omittedTaskScopeChars += scope.omitted;
        return { ...task, scope: scope.value };
    });
    let omittedProcessChars = 0;
    const compactFailedTasks = full.failedTasks?.map((task) => {
        const scope = truncateCompactString(task.scope, 180);
        const error = truncateCompactString(task.error, 300);
        omittedProcessChars += scope.omitted + error.omitted;
        return { ...task, scope: scope.value, error: error.value };
    });
    const compactDegradedCandidates = full.degraded?.map((entry) => {
        const detail = truncateCompactString(entry, 180);
        omittedProcessChars += entry.length;
        return detail.value;
    });
    let compactDegraded = [];
    let retainedFindings = [];
    let retainedFiles = [];
    let retainedDirtyFiles = [];
    const makeTruncation = () => ({
        excerptLimit: PREFETCH_EXCERPT_MAX,
        anchorsOnly: true,
        omittedExcerptChars,
        omittedFindings: totalFindings - retainedFindings.length,
        omittedFiles: totalFiles - retainedFiles.length,
        omittedDirtyFiles: totalDirtyFiles - retainedDirtyFiles.length,
        ...(omittedTaskScopeChars > 0 ? { omittedTaskScopeChars } : {}),
        ...(omittedProcessChars > 0 ? { omittedProcessChars } : {}),
        ...(omittedRepoChars > 0 ? { omittedRepoChars } : {}),
        notice: PREFETCH_NOTICE_BOUNDED,
    });
    const makeBody = () => ({
        ok: true,
        manifest: { ...anchorsManifest, repo: { ...compactRepo, dirtyFiles: retainedDirtyFiles }, files: retainedFiles, findings: retainedFindings },
        tasks: compactTasks,
        truncated: makeTruncation(),
        ...(full.partial ? { partial: true } : {}),
        ...(compactFailedTasks ? { failedTasks: compactFailedTasks } : {}),
        ...(compactDegraded.length > 0 ? { degraded: compactDegraded } : {}),
    });
    let body = makeBody();
    if (!fitsPrefetchResponse(body, pagePath)) {
        const truncated = makeTruncation();
        const impossibleMinimum = {
            ok: false,
            code: 'prefetch-result-too-large',
            error: 'The repository identity and bounded overflow metadata exceed the response budget.',
            canonicalChars: JSON.stringify(full).length,
            omittedFindings: totalFindings,
            omittedFiles: totalFiles,
            notice: PREFETCH_NOTICE_BOUNDED,
            truncated,
        };
        return { body: impossibleMinimum, truncated };
    }
    for (const finding of findings) {
        retainedFindings = [...retainedFindings, finding];
        const candidate = makeBody();
        if (fitsPrefetchResponse(candidate, pagePath))
            body = candidate;
        else
            retainedFindings.pop();
    }
    for (const file of full.manifest.files) {
        retainedFiles = [...retainedFiles, file];
        const candidate = makeBody();
        if (fitsPrefetchResponse(candidate, pagePath))
            body = candidate;
        else
            retainedFiles.pop();
    }
    for (const dirtyFile of full.manifest.repo.dirtyFiles) {
        retainedDirtyFiles = [...retainedDirtyFiles, dirtyFile];
        const candidate = makeBody();
        if (fitsPrefetchResponse(candidate, pagePath))
            body = candidate;
        else
            retainedDirtyFiles.pop();
    }
    for (const entry of compactDegradedCandidates ?? []) {
        compactDegraded = [...compactDegraded, entry];
        omittedProcessChars -= entry.length;
        const candidate = makeBody();
        if (fitsPrefetchResponse(candidate, pagePath))
            body = candidate;
        else {
            compactDegraded.pop();
            omittedProcessChars += entry.length;
        }
    }
    return { body, truncated: body['truncated'] };
}
/** 逐条 evidence 映射为可序列化对象（保持 finding 其余字段不变）。 */
function mapManifestEvidence(manifest, map) {
    return {
        ...manifest,
        ...(manifest.findings
            ? { findings: manifest.findings.map((f) => ({ ...f, evidence: f.evidence.map(map) })) }
            : {}),
    };
}
/** 降级形态必须保留的“过程事实”：缺了它们，主 agent 会把 partial 当成完整预取。 */
const keepProcessFacts = (full) => ({
    ...(full.partial ? { partial: true } : {}),
    ...(full.failedTasks ? { failedTasks: full.failedTasks } : {}),
    ...(full.degraded ? { degraded: full.degraded } : {}),
});
/** compact 级：每个 finding 保留 N 条原文摘录（单条 ≤ excerptLimit），其余退为 path:lines 锚点。
 *  保持“结论可复核”的最小证据面，同时把体积压回预算内。 */
function compactManifestExcerpts(manifest, cap) {
    let omitted = 0;
    const findings = manifest.findings?.map((f) => {
        let kept = 0;
        const evidence = f.evidence.map((e) => {
            const excerpt = e.excerpt ?? '';
            const anchor = { path: e.path, ...(e.lines !== undefined ? { lines: e.lines } : {}) };
            if (excerpt === '' || kept >= PREFETCH_EXCERPTS_PER_FINDING) {
                omitted += excerpt.length;
                return anchor;
            }
            kept += 1;
            if (excerpt.length > cap) {
                omitted += excerpt.length - cap;
                return { ...e, excerpt: excerpt.slice(0, cap) + '…' };
            }
            return { ...e, excerpt };
        });
        return { ...f, evidence };
    });
    return { manifest: { ...manifest, ...(findings ? { findings } : {}) }, omitted };
}
/** 返回体体积预算的纯函数实现：小结果原样返回；超预算按 excerpt 阶梯压缩（每 finding 一条摘录），
 *  仍超预算再 anchors（evidence 只留 path/lines）。不读写任何外部状态。 */
export function compactPrefetchResult(full, pagePath) {
    if (!pagePath && JSON.stringify(full).length <= PREFETCH_RESULT_CHAR_BUDGET) {
        return { body: full, truncated: null };
    }
    for (const cap of PREFETCH_EXCERPT_CAPS) {
        const { manifest: compactManifest, omitted } = compactManifestExcerpts(full.manifest, cap);
        const compactTruncation = {
            excerptLimit: cap,
            anchorsOnly: false,
            omittedExcerptChars: omitted,
            notice: PREFETCH_NOTICE_COMPACT,
            excerptsPerFinding: PREFETCH_EXCERPTS_PER_FINDING,
        };
        const compact = {
            ok: true, manifest: compactManifest, tasks: full.tasks, truncated: compactTruncation, ...keepProcessFacts(full),
        };
        if (fitsPrefetchResponse(compact, pagePath))
            return { body: compact, truncated: compactTruncation };
    }
    let omittedAnchors = 0;
    const anchorsManifest = mapManifestEvidence(full.manifest, (e) => {
        omittedAnchors += e.excerpt.length;
        return { path: e.path, ...(e.lines !== undefined ? { lines: e.lines } : {}) };
    });
    const anchorsTruncation = {
        excerptLimit: PREFETCH_EXCERPT_MAX, anchorsOnly: true, omittedExcerptChars: omittedAnchors, notice: PREFETCH_NOTICE_ANCHORS,
    };
    const anchors = {
        ok: true, manifest: anchorsManifest, tasks: full.tasks, truncated: anchorsTruncation, ...keepProcessFacts(full),
    };
    if (fitsPrefetchResponse(anchors, pagePath))
        return { body: anchors, truncated: anchorsTruncation };
    return compactOverflowPrefetchResult(full, anchorsManifest, omittedAnchors, pagePath);
}
/** 同一条 finding 内按 path+lines 去重 evidence（保留第一条；excerpt 不同也算重复）。
 *  不跨 finding 去重：同一锚点可能支撑不同结论。 */
function dedupeFindingEvidence(finding) {
    const seen = new Set();
    const evidence = finding.evidence.filter((e) => {
        const key = `${e.path}\u0000${e.lines ?? ''}`;
        if (seen.has(key))
            return false;
        seen.add(key);
        return true;
    });
    return evidence.length === finding.evidence.length ? finding : { ...finding, evidence };
}
/** 合并多份预取 manifest：files 按路径去重、findings 按 question+conclusion 去重、finding 内 evidence 按 path+lines 去重；跨仓库一律拒绝合并。 */
function mergePrefetchManifests(manifests) {
    const [first] = manifests;
    if (!first)
        throw new Error('planning_prefetch: no manifest returned');
    const repo = { ...first.repo, dirtyFiles: [...first.repo.dirtyFiles] };
    for (const m of manifests.slice(1)) {
        if (m.repo.localPath !== repo.localPath) {
            throw new Error(`planning_prefetch: fan-out sub-agents disagreed on repo.localPath ("${repo.localPath}" vs "${m.repo.localPath}") — evidence must never be merged across repos`);
        }
        if (!repo.remoteUrl && m.repo.remoteUrl)
            repo.remoteUrl = m.repo.remoteUrl;
        if (!repo.branch && m.repo.branch)
            repo.branch = m.repo.branch;
        repo.dirtyFiles = [...new Set([...repo.dirtyFiles, ...m.repo.dirtyFiles])];
    }
    const files = [];
    const seenFiles = new Set();
    const findings = [];
    const seenFindings = new Set();
    for (const m of manifests) {
        for (const f of m.files) {
            if (seenFiles.has(f.path))
                continue;
            seenFiles.add(f.path);
            files.push(f);
        }
        for (const f of m.findings ?? []) {
            const key = `${f.question}\u0000${f.conclusion}`;
            if (seenFindings.has(key))
                continue;
            seenFindings.add(key);
            findings.push(dedupeFindingEvidence(f));
        }
    }
    return { repo, files, ...(findings.length > 0 ? { findings } : {}) };
}
function parseManifestOutput(output, scope) {
    const text = output.trim();
    const jsonText = text.startsWith('{') ? text : text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
    let raw;
    try {
        raw = JSON.parse(jsonText);
    }
    catch {
        throw new Error(`sub-agent${scope ? ` (scope="${scope}")` : ''} did not return valid JSON manifest`);
    }
    const { manifest, degraded } = normalizePrefetchManifest(raw);
    const errors = validatePrefetchManifest(manifest);
    if (errors.length > 0)
        throw new Error(`invalid manifest from sub-agent${scope ? ` (scope="${scope}")` : ''}: ` + errors.join('; '));
    return { manifest, degraded };
}
const SCREENSHOT_MAX_BYTES = 5 * 1024 * 1024; // 单图 base64 ≤5MB 内嵌；超限记 degraded
function parsePrdCollectOutput(output) {
    const text = output.trim();
    const jsonText = text.startsWith('{') ? text : text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
    let raw;
    try {
        raw = JSON.parse(jsonText);
    }
    catch {
        throw new Error('planning_prd_collect: sub-agent did not return valid JSON');
    }
    const o = raw;
    if (o.status !== 'collected' && o.status !== 'blocked')
        throw new Error('planning_prd_collect: sub-agent status must be collected|blocked');
    return o;
}
/** blocked 分类引导（按 blockedReason 精确匹配；未匹配走调用方兜底文案）。 */
const PRD_BLOCKED_GUIDANCE = {
    '登录态': '采集被登录态拦截。请用户自行在浏览器登录对应平台后，重新调用本工具采集；不要猜测页面内容。',
    '缺技能': '当前环境缺少可采集该链接的技能。请用户安装对应技能（带登录态浏览器：huashu-chrome；CDP 兜底：web-access；企微文档：wecom-docs；飞书：lark）后重新采集。',
    '404': '链接无效或已失效（404）。请用户提供有效的 PRD 链接后重新采集。',
};
/** 截图内嵌：≤5MB 转 markdown data URI；超限返回 null（调用方记 degraded）。 */
function embedScreenshot(name, base64) {
    if (Buffer.byteLength(base64, 'utf8') > SCREENSHOT_MAX_BYTES)
        return null;
    const ext = (name.split('.').pop() ?? 'png').toLowerCase();
    const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/png';
    return `![${name}](data:${mime};base64,${base64})`;
}
