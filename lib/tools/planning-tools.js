// src/tools/planning-tools.ts
import { defineTool } from '@deepseek-ai/dsh-tools';
import {} from '@deepseek-ai/dsh-util-values';
import { validatePlanningChecklist, formatChecklistBody, routePrdPlatform, slicePrdMarkdown } from '../domain/planning-checklist.js';
import { validatePrefetchManifest, normalizePrefetchManifest, collectManifestPaths } from '../domain/prefetch-manifest.js';
import { buildChecklistSlug, KB_PAGE_NAMESPACES_HINT, LOCAL_CHECKLIST_PREFIX, LOCAL_SOURCE_DOCS_PREFIX, LOCAL_LEARNING_BASE, assertLocalKbPagePath, isAllowedRepoEvidencePagePath } from '../wiki/page-path.js';
import { validateLearning, formatLearningBody, buildRepoSlug, countLearningSignals } from '../domain/memory.js';
import { resolveCapabilities, capabilityGaps, MCP_SERVERS } from '../domain/capability.js';
import { createCapabilityProbe, readRuntimeCapabilityFacts } from '../services/capability-probe.js';
import { createCapabilityInstaller } from '../services/capability-installer.js';
import { OCR_PACKAGE, OCR_PACKAGE_VERSION } from '../services/ocr-cli.js';
import { PRESET_IDS } from '../roles/preset-installer.js';
import { resolvePlanningRepoTarget } from '../domain/planning-repo-target.js';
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
/** planning_prefetch 返回体体积预算：超出即分级降级（compact → anchors），避免宿主截断丢失证据。 */
const PREFETCH_RESULT_CHAR_BUDGET = 30_000;
/** compact 级单个 excerpt 上限（超出追加省略号）。 */
const PREFETCH_EXCERPT_MAX = 300;
/** compact 自适应阶梯：保住“每 finding 一条可复核摘录”的语义，超预算时逐级收短，仍不行才退纯锚点。 */
const PREFETCH_EXCERPT_CAPS = [PREFETCH_EXCERPT_MAX, 200, 120];
/** compact 级每个 finding 保留的原文摘录条数：留一条可复核的关键证据，其余退为 path:lines 锚点。 */
const PREFETCH_EXCERPTS_PER_FINDING = 1;
const PREFETCH_NOTICE_COMPACT = 'Evidence excerpts were reduced to one per finding; remaining evidence keeps path:lines only. Full verbatim excerpts are on the KB page at pagePath. Use the returned pagePath exactly with wiki_read; do not reconstruct its slug. Read it before relying on a conclusion the anchors cannot verify.';
const PREFETCH_NOTICE_ANCHORS = 'All evidence excerpts were omitted for size; only path:lines anchors are returned. Full verbatim excerpts are on the KB page at pagePath. Use the returned pagePath exactly with wiki_read; do not reconstruct its slug. Read it before relying on a conclusion the anchors cannot verify.';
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
        defineTool({
            name: 'planning_checklist_save',
            description: 'Save the converged requirement-clarification checklist (structured schema) to KB, falling back to a temp dir if KB is unreachable. Returns ref/path + authoritative repo path. When the KB write fails after one retry, the temp result carries kbWriteFailed:true + kbError{message,status} + attempts — relay that instead of claiming KB success. restoreRef (optional) = existing KB page path to overwrite in place (recovery path when in-memory context was lost); omit for first-time save (creates a new timestamped page). On schema/domain errors, correct every reported field path before calling again; never retry an unchanged payload. If correction still fails, summarize remaining errors and regenerate or ask the user for help.',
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
                        tddPlan: {
                            type: 'object', required: true, additionalProperties: false,
                            description: 'Required for every new save: TddPlan v1 disposition. mode=tdd needs existingRunner or plan (existingRunner wins when both exist), or docsOnly=true without either. mode=unavailable forbids runners/plan/docsOnly=true and requires concrete reason+evidence. Omit inactive branches, never null. No runner or multiple languages alone does not justify unavailable.',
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
                restoreRef: { type: 'string', description: 'Optional KB page path to overwrite in place (recovery path); omit for new save' },
            },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = deps.getCaller(exec);
                if (caller.actor !== 'human')
                    throw new Error('permission denied: planning_checklist_save');
                const errors = validatePlanningChecklist(args.checklist, { verifiedPaths: prefetchedPaths.get(session), newSave: true });
                if (errors.length > 0)
                    throw new Error('invalid planning checklist: ' + errors.join('; ')
                        + '. Correct every listed field before saving; do not retry an unchanged payload. If correction still fails, summarize the remaining errors and regenerate the checklist or ask the user for help.');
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
                // 澄清阶段探测：hard 依赖缺失拒绝开干，optional 缺失降级留痕；动作只展示、不进清单
                const probed = await probeCapabilities(target.targetDir, target.targetDir, checklist.hardMcpDependencies ?? [], exec);
                if (probed.gate.blocked)
                    throw new Error(blockedCapabilityError(probed.gate, probed.requiredPresets, probed.hardMcpDependencies));
                const capability = probed.gate;
                const frozen = { ...checklist, capabilities: capability.snapshot };
                const capabilityResult = { snapshot: capability.snapshot, actions: capability.actions };
                const capabilityNotice = (capability.actions.length > 0 || capabilityGaps(capability.snapshot).length > 0)
                    ? '能力快照已冻结进清单。安装/降级动作只用于本次澄清：向用户逐项展示并取得显式同意（安装需 confirm），确认后才进入开干；/openspec 之后不再探测、不安装、不提问。'
                    : undefined;
                const body = formatChecklistBody(frozen);
                let kbFailure;
                // 恢复路径（内存丢失后重建）：传 restoreRef 则覆盖原页，不产生重复页
                if (args.restoreRef && args.restoreRef.startsWith(checklistPrefix)) {
                    const restored = await writeKbWithRetry(() => deps.wiki.write(args.restoreRef, body));
                    if (restored.ok) {
                        hardMcpDependenciesBySession.set(session, [...(frozen.hardMcpDependencies ?? [])]);
                        deps.onChecklistSaved?.({ ref: args.restoreRef, source: 'kb', checklist: frozen });
                        return { ok: true, ref: args.restoreRef, source: 'kb', repoPath: frozen.manifest.repo.localPath, capabilities: capabilityResult, ...(capabilityNotice ? { capabilityNotice } : {}), ...swarmNext() };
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
                    hardMcpDependenciesBySession.set(session, [...(frozen.hardMcpDependencies ?? [])]);
                    deps.onChecklistSaved?.({ ref: pagePath, source: 'kb', checklist: frozen });
                    return { ok: true, ref: pagePath, source: 'kb', repoPath: frozen.manifest.repo.localPath, capabilities: capabilityResult, ...(capabilityNotice ? { capabilityNotice } : {}), ...swarmNext() };
                }
                if (!isWikiError(written.error))
                    throw written.error;
                kbFailure = written;
                // KB 不可达 → 临时目录兜底；kbWriteFailed 必须显式回传，禁止静默降级
                const localPath = `${deps.tempDir()}/${session}-${Date.now().toString(36)}.md`;
                const { writeFileSync, mkdirSync } = await import('node:fs');
                mkdirSync(deps.tempDir(), { recursive: true });
                writeFileSync(localPath, body, 'utf8');
                hardMcpDependenciesBySession.set(session, [...(frozen.hardMcpDependencies ?? [])]);
                deps.onChecklistSaved?.({ ref: localPath, source: 'temp', checklist: frozen });
                return {
                    ok: true,
                    ref: localPath,
                    source: 'temp',
                    repoPath: frozen.manifest.repo.localPath,
                    capabilities: capabilityResult,
                    ...(capabilityNotice ? { capabilityNotice } : {}),
                    kbWriteFailed: true,
                    kbError: describeKbError(kbFailure.error),
                    attempts: kbFailure.attempts,
                    ...swarmNext(),
                };
            },
        }),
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
            description: 'Dispatch one or more READ-ONLY sub-agents in parallel to gather repo/doc/KB facts for requirement clarification. Default: exactly one code task. Add one doc task only when repo docs/openspec/KB verification is genuinely needed. Use at most two code tasks, and only when their scopes do not overlap; caps are code<=2, doc<=2, total<=4. Split by independent fact area, never by question; the same file belongs to exactly one task, and a second task references the first task\'s findings instead of re-reading. Pass tasks[] to fan out (one task per fact area); omit tasks for a single prefetch. Returns a merged structured PrefetchManifest: repo baseline (localPath/branch/dirtyFiles) + files[] baseline + findings[] with verbatim source evidence (path:lines + excerpt). Never modifies the repo.',
            parameters: {
                scope: { type: 'string', description: 'Single-scope prefetch: what to prefetch (e.g. target feature area, existing tab implementation, enums). Required when tasks[] is omitted' },
                facts: { type: 'array', items: { type: 'string' }, description: 'Single-scope fact points to verify against source. Each item must come back as one findings[] entry with verbatim evidence.' },
                repoPath: { type: 'string', description: 'Optional repository path; when present it must resolve to the captured planning target. Omission uses that target.' },
                category: { type: 'string', enum: ['code', 'doc'], description: 'Single-scope task category: code (source/components/hooks/build config/icon assets) or doc (repo docs, openspec, README/AGENTS, acceptance notes, wiki_search/wiki_read). Default code.' },
                tasks: {
                    type: 'array',
                    description: 'Fan-out form: dispatch one read-only sub-agent per task, all in parallel. Split by independent fact area (e.g. backend enum, frontend component, existing hook). Every task must target the same repo as the merged manifest has a single repo baseline.',
                    items: {
                        type: 'object', additionalProperties: true,
                        properties: {
                            scope: { type: 'string', required: true, description: 'What this sub-agent must inspect' },
                            facts: { type: 'array', items: { type: 'string' }, description: 'Fact points for this task; one findings[] entry each' },
                            repoPath: { type: 'string', description: 'Optional path for this task; it must resolve to the captured planning target.' },
                            category: { type: 'string', enum: ['code', 'doc'], description: 'code = source/components/hooks/build config/icon assets; doc = repo docs, openspec, README/AGENTS, acceptance notes, and knowledge-base reading (wiki_search/wiki_read). Default code.' },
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
                const targetDirs = [];
                for (const task of taskList) {
                    const target = resolvePlanningRepoTarget(workspaceDir, task.repoPathSupplied ? task.repoPath : undefined);
                    if (target.kind === 'rejected')
                        return prefetchTargetFailure(target, deps.prefixRoutes.plan);
                    targetDirs.push(target.targetDir);
                }
                const uniqueTargets = [...new Set(targetDirs)];
                if (uniqueTargets.length > 1) {
                    return prefetchTargetFailure({
                        kind: 'rejected', code: 'workspace-mismatch',
                        reason: 'fan-out tasks resolved to different targets; retry every task with the captured target',
                        expectedPath: uniqueTargets[0], actualPath: uniqueTargets[1],
                    }, deps.prefixRoutes.plan);
                }
                const resolvedTasks = taskList.map((task, index) => ({ ...task, repoPath: targetDirs[index] }));
                if (!deps.spawnPrefetch) {
                    throw new Error('planning_prefetch: spawnPrefetch not wired — main-session-tools 必须注入只读预取子代理');
                }
                const spawnPrefetch = deps.spawnPrefetch;
                const runTask = async (task, i) => {
                    let lastError = '';
                    for (let attempt = 1; attempt <= 2; attempt += 1) {
                        try {
                            const base = buildPrefetchPrompt(task, i, taskList.length);
                            const prompt = attempt === 1
                                ? base
                                : [base, '', '## Retry after validation failure', `Previous attempt failed: ${lastError.slice(0, 600)}`, 'Return the full manifest again. Fix only the fields named above; keep every fact you already verified.'].join('\n');
                            const output = await spawnPrefetch(prompt, task.repoPath, exec?.agent, exec?.signal);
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
                            return {
                                ...parsed,
                                manifest: { ...parsed.manifest, repo: { ...parsed.manifest.repo, localPath: childTarget.targetDir } },
                                attempts: attempt,
                            };
                        }
                        catch (err) {
                            if (err instanceof PrefetchRepoTargetError)
                                throw err;
                            lastError = err instanceof Error ? err.message : String(err);
                        }
                    }
                    return { degraded: [], error: lastError, attempts: 2 };
                };
                let outcomes;
                try {
                    outcomes = await Promise.all(resolvedTasks.map(runTask));
                }
                catch (err) {
                    if (err instanceof PrefetchRepoTargetError)
                        return prefetchTargetFailure(err.target, deps.prefixRoutes.plan);
                    throw err;
                }
                const succeeded = outcomes.flatMap((o, i) => (o.manifest ? [{ index: i, manifest: o.manifest }] : []));
                if (succeeded.length === 0) {
                    throw new AggregateError(outcomes.map((o, i) => `tasks[${i}] scope="${taskList[i].scope}": ${o.error ?? 'unknown failure'}`), `planning_prefetch: all ${taskList.length} read-only sub-agents failed after one self-repair retry — rewrite the scopes and retry`);
                }
                const manifest = mergePrefetchManifests(succeeded.map((s) => s.manifest));
                // 服务端记录本次已核验路径，供 checklist evidence 反查（不依赖模型回抄 manifest）。
                recordPrefetchPaths(collectManifestPaths(manifest));
                const failedTasks = outcomes.flatMap((o, i) => (o.manifest
                    ? []
                    : [{ scope: taskList[i].scope, attempts: o.attempts, error: (o.error ?? 'unknown failure').slice(0, 800) }]));
                const degradedRaw = outcomes.flatMap((o, i) => o.degraded.map((d) => `tasks[${i}] ${d}`));
                // 留痕要有界：异常输出可能产生海量纠偏条目，截断后仍保留总数。
                const degraded = degradedRaw.length > 50
                    ? [...degradedRaw.slice(0, 50), `...and ${degradedRaw.length - 50} more`]
                    : degradedRaw;
                const full = {
                    ok: true,
                    manifest,
                    tasks: succeeded.map((s) => ({ scope: taskList[s.index].scope, manifest: s.manifest })),
                    ...(failedTasks.length > 0 ? { partial: true, failedTasks } : {}),
                    ...(degraded.length > 0 ? { degraded } : {}),
                };
                const compacted = compactPrefetchResult(full);
                if (!compacted.truncated)
                    return compacted.body;
                // 降级发生 → 完整返回体落 KB 页，供主 agent 经 planning_memory_recall 取回证据
                const slug = buildChecklistSlug(taskList.map((t) => t.scope).join('-'));
                const pagePath = local
                    ? `${LOCAL_SOURCE_DOCS_PREFIX}prefetch-${slug}-${Date.now().toString(36)}.md`
                    : `${pagePrefix}${buildRepoSlug(manifest.repo.localPath)}/source-docs/prefetch-${slug}-${Date.now().toString(36)}.md`;
                const body = [
                    '# Prefetch evidence',
                    '完整预取结果（未降级）。宿主展示层因体积预算截断了返回体，证据原文以本页为准；用 wiki_read{pagePath} 读取全文（planning_memory_recall 的 path 模式只返回前 8000 字符）。',
                    '',
                    '```json',
                    JSON.stringify(full, null, 2),
                    '```',
                ].join('\n');
                try {
                    await deps.wiki.write(pagePath, body);
                    return { ...compacted.body, pagePath };
                }
                catch (err) {
                    // KB 写入失败不得让工具失败：降级结果照常返回，仅附简短原因（无 pagePath）。
                    // notice 同步改写，避免主 agent 按 pagePath 指引去读一个不存在的页面。
                    const reason = err instanceof Error ? err.message : String(err);
                    return {
                        ...compacted.body,
                        truncated: {
                            ...compacted.truncated,
                            notice: 'Evidence excerpts were reduced for size and the KB write failed, so full verbatim evidence is unavailable this run. Re-run planning_prefetch with narrower scopes when the exact source text is required.',
                        },
                        pagePathError: reason.slice(0, 200),
                    };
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
                const platform = args.platform?.trim() || routePrdPlatform(args.url) || null;
                const prompt = [
                    '# PRD 采集（planning_prd_collect）',
                    `链接: ${args.url}`,
                    `平台: ${platform ?? '未知（自行判定）'}`,
                    '规则：带登录态抓全文（正文+截图）；只写临时目录，禁止写任何仓库文件；抓不到就如实报 blocked 与原因（登录态|缺技能|404|其他），禁止猜测内容。',
                    '输出：仅一个 JSON 对象（无前后缀）：{"status":"collected","summary":"<采了什么+关键信息+缺口>","markdown":"<全文>","screenshots":[{"name":"x.png","base64":"<...>"}]} 或 {"status":"blocked","blockedReason":"登录态|缺技能|404|其他","summary":"<失败现场>"}',
                ].join('\n');
                // 官方子代理缝要求 parent（血缘/模型继承）+ signal（取消通道），由 ToolRunContext 透传；
                // 缝未注入 = 集成缺口，硬失败而非静默跳过
                if (!deps.spawnPrdCollect)
                    throw new Error('planning_prd_collect: spawnPrdCollect not wired — main-session-tools 必须注入采集子代理缝');
                // 无规划会话工作区（/plan: 未捕获或插件重启丢失）= fail-loud：
                // 静默落 projects/unknown-repo/ 或回退 process.cwd() 会造成页面归组错位，必须先恢复工作区
                const wsDir = deps.resolveWorkspaceDir?.() ?? null;
                if (!wsDir) {
                    throw new Error(`[workspace-missing] planning_prd_collect 需要活跃规划会话的工作区（当前未捕获 workspaceDir）。请先执行 ${deps.prefixRoutes.plan} 捕获工作区后再采集（不可跳过）。`);
                }
                const output = await deps.spawnPrdCollect(prompt, wsDir, exec?.agent, exec?.signal);
                const parsed = parsePrdCollectOutput(output);
                if (parsed.status === 'blocked') {
                    const reason = parsed.blockedReason ?? '其他';
                    return {
                        ok: true, url: args.url, status: 'blocked', blockedReason: reason, summary: parsed.summary ?? '',
                        guidance: PRD_BLOCKED_GUIDANCE[reason] ?? `采集失败（${reason}）。请用户排除原因后重新采集；不要猜测内容或跳过。`,
                    };
                }
                // collected：切片 + 截图内嵌 + 写 KB（source-docs 命名空间）
                const markdown = parsed.markdown ?? '';
                const parts = slicePrdMarkdown(markdown);
                const slug = buildChecklistSlug(args.url.replace(/^https?:\/\//, '').slice(0, 40));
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
                const pages = [];
                for (let i = 0; i < parts.length; i++) {
                    const pagePath = local
                        ? `${LOCAL_SOURCE_DOCS_PREFIX}${slug}-part-${String(i + 1).padStart(2, '0')}.md`
                        : `${pagePrefix}${buildRepoSlug(wsDir)}/source-docs/${slug}-part-${String(i + 1).padStart(2, '0')}.md`;
                    const body = [
                        `# PRD 原文切片 ${i + 1}/${parts.length}`,
                        `- 来源链接: ${args.url}`,
                        `- 平台: ${platform ?? '未知'}`,
                        `- 采集摘要: ${parsed.summary ?? ''}`,
                        '',
                        parts[i],
                        ...(i === parts.length - 1 && images.length > 0 ? ['', '## 截图', '', ...images] : []),
                    ].join('\n');
                    try {
                        await deps.wiki.write(pagePath, body);
                        pages.push(pagePath);
                    }
                    catch (err) {
                        if (!isWikiError(err))
                            throw err;
                        // KB 不可达：截图/原文无处落 → 整条采集降级为 blocked 引导（不产生半截状态）
                        return {
                            ok: true, url: args.url, status: 'blocked', blockedReason: '其他', summary: 'KB 不可达，采集产物无法落库',
                            guidance: '知识库不可达，PRD 采集产物无法落库。请确认 wiki-vault 服务可用后重新采集。',
                        };
                    }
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
            description: 'Recall KB memory for planning. path mode: read a full page truncated to 8000 chars. path mode whitelist: remote = current-repository pages in ' + KB_PAGE_NAMESPACES_HINT + '; local = any wiki/** relative path inside the local KB root. query mode: full-text search returning top 5 current-repository results {path,title,score}. Returns {ok:false,reason:"workspace-missing"} when no planning workspace is captured, {ok:false,reason:"kb-unreachable"} on KB failure, and {ok:false,reason:"disabled"} when memory is disabled.',
            parameters: {
                path: { type: 'string', description: 'KB page path to read in full (mutually exclusive with query). remote mode: projects/ namespace path; local mode: wiki/** relative path inside the local KB root.' },
                query: { type: 'string', description: 'Full-text query; returns top 5 result paths (mutually exclusive with path)' },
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
                    try {
                        const d = await deps.wiki.read(args.path);
                        const content = d.rawMd.length > 8000 ? d.rawMd.slice(0, 8000) + '…' : d.rawMd;
                        return { ok: true, path: args.path, content };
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
        ? '本任务为文档类：优先读仓库文档/openspec；需要知识库事实时用 wiki_search 检索、wiki_read 读取（只读）。'
        : '';
    return [
        '# Prefetch task',
        role,
        `scope: ${task.scope}`,
        `category: ${task.category}`,
        docHint,
        task.facts.length ? `待查证事实点（逐条必须回一条 findings）：\n${task.facts.map((f, i) => `${i + 1}. ${f}`).join('\n')}` : '待查证事实点: (未显式列出，按 scope 自行拆分为可核验的事实点)',
        `目标仓库路径: ${task.repoPath || '(未指定，需你确认绝对路径)'}`,
    ].filter(Boolean).join('\n');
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
const summarizeTasks = (tasks) => tasks.map((t) => ({ scope: t.scope, files: t.manifest.files.length, findings: t.manifest.findings?.length ?? 0 }));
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
export function compactPrefetchResult(full) {
    if (JSON.stringify(full).length <= PREFETCH_RESULT_CHAR_BUDGET) {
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
            ok: true, manifest: compactManifest, tasks: summarizeTasks(full.tasks), truncated: compactTruncation, ...keepProcessFacts(full),
        };
        if (JSON.stringify(compact).length <= PREFETCH_RESULT_CHAR_BUDGET)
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
    return {
        body: { ok: true, manifest: anchorsManifest, tasks: summarizeTasks(full.tasks), truncated: anchorsTruncation, ...keepProcessFacts(full) },
        truncated: anchorsTruncation,
    };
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
