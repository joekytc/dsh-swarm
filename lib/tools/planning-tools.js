import { planningDirtyFiles } from '../services/planning-dirty-files.js';
import { localPathComparisonKey, resolveWorkspacePath } from '../domain/path-containment.js';
import { checkRegisteredWorktree } from '../services/worktree-binding.js';
import { diffPlanningChecklistSupplements, PlanningPolicyApprovalContinuationStore, verifyPlanningPolicyApproval } from '../services/tdd-plan-confirmation.js';
import { createRunnerScanArtifactRecord, persistRunnerScanArtifact, readRunnerScanArtifact } from '../services/tdd-plan-preflight.js';
import { canonicalDigest } from '../domain/execution-contract.js';
// src/tools/planning-tools.ts
import { defineTool, ToolArgsError, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import {} from '@deepseek-ai/dsh-util-values';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile, lstat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { canonicalizeAuthorizationPath, isPathInside, pathsOverlap } from '../dispatcher/target-repo.js';
import { LocalKbPageNotFoundError } from '../wiki/local-kb-client.js';
import { collectPlanningSourceRefs, parseChecklistJson, resolveChecklistBaseBranch, resolveChecklistDeliveryBranch, unresolvedPrdErrors, validatePlanningChecklist, validatePolicyCandidateForChecklist, formatChecklistBody, REQUIREMENT_CONFIRMATION_CONTRACT } from '../domain/planning-checklist.js';
import { buildChecklistSlug, KB_PAGE_NAMESPACES_HINT, LOCAL_CHECKLIST_PREFIX, LOCAL_LEARNING_BASE, assertLocalKbPagePath, isAllowedRepoEvidencePagePath, isRepoChecklistRef } from '../wiki/page-path.js';
import { validateLearning, formatLearningBody, buildRepoSlug, chainRepoSlug, countLearningSignals } from '../domain/memory.js';
import { resolveCapabilities, capabilityGaps, MCP_SERVERS } from '../domain/capability.js';
import { createCapabilityProbe, readRuntimeCapabilityFacts } from '../services/capability-probe.js';
import { createCapabilityInstaller } from '../services/capability-installer.js';
import { OCR_PACKAGE, OCR_PACKAGE_VERSION } from '../services/ocr-cli.js';
import { PRESET_IDS } from '../roles/preset-installer.js';
import { resolvePlanningRepoTarget } from '../domain/planning-repo-target.js';
import { hostSessionId } from '../domain/session-rotation.js';
import { verifyPlanningEvidence } from '../services/planning-evidence-verifier.js';
import { buildPlanningPolicyCandidate } from '../domain/planning-policy-candidate.js';
import { planningDraftSnapshot } from '../services/planning-start-confirmation.js';
import { replaceTemporaryChecklist, withPlanningChecklistWrite } from '../services/planning-checklist-io.js';
import { isSafeBranchName } from '../domain/branch-name.js';
import { checklistTitleFileName, isTemporaryChecklistRef } from '../wiki/page-path.js';
function isLocalChecklistRef(ref) {
    return ref.startsWith(LOCAL_CHECKLIST_PREFIX);
}
function remoteChecklistRefToLocal(ref) {
    const match = /^projects\/([a-z0-9-]+)\/checklists\/(.+)$/.exec(ref);
    return match ? `${LOCAL_CHECKLIST_PREFIX}${match[1]}/${match[2]}` : null;
}
function captureDraftRepo(workspace, requestedRepoPath, field = 'draft.repoPath') {
    const target = resolvePlanningRepoTarget(workspace, requestedRepoPath ?? workspace ?? undefined);
    if (target.kind === 'rejected')
        throw new Error(`[${target.code}] ${field}: ${target.reason} Recovery: keep the original /plan workspace and pass draft.repoPaths (first entry = primary) with the repositories discovered by planning research, or rerun /plan from that repository.`);
    const repo = { localPath: target.targetDir, dirtyFiles: [] };
    if (target.targetType === 'greenfield')
        return { repo, greenfield: true };
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    env.GIT_OPTIONAL_LOCKS = '0';
    const git = (args) => execFileSync('git', args, {
        cwd: target.targetDir, env, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const symbolicRef = (ref) => {
        try {
            return git(['symbolic-ref', '--quiet', '--short', ref]).trim();
        }
        catch {
            return '';
        }
    };
    const branch = symbolicRef('HEAD');
    if (branch)
        repo.branch = branch;
    repo.dirtyFiles = captureDirtyFiles(target.targetDir);
    try {
        const remoteUrl = git(['remote', 'get-url', 'origin']).trim();
        const parsed = new URL(remoteUrl);
        if (!parsed.username && !parsed.password)
            repo.remoteUrl = remoteUrl;
    }
    catch {
        // SSH-style or absent remotes are common; a URL is diagnostic metadata, not an authorization source.
    }
    return { repo, ...(isSafeBranchName(branch) ? { candidateBranch: branch } : {}), greenfield: false };
}
function captureDirtyFiles(repoDir) {
    const files = planningDirtyFiles(repoDir);
    if (!files) {
        throw new Error(`[git-status-unavailable] Cannot inspect Git status for ${repoDir}. Verify the repository path and permissions, then retry.`);
    }
    return files;
}
function normalizeExecutionPaths(input, workspaceDir) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
        return input;
    const checklist = input;
    if (!Array.isArray(checklist.targetRepos) || !workspaceDir)
        return input;
    const workspace = canonicalizeAuthorizationPath(workspaceDir);
    const occupied = new Set();
    const targetRepos = checklist.targetRepos.map((repo, index) => {
        if (!repo || typeof repo !== 'object')
            return repo;
        const raw = repo.executionDir;
        if (raw !== undefined && (typeof raw !== 'string' || !raw.trim() || raw !== raw.trim() || raw.includes('\0'))) {
            throw new ToolArgsError([`checklist.targetRepos[${index}].executionDir must be a non-empty workspace path; correct it and retry`]);
        }
        let executionDir;
        try {
            if (raw !== undefined) {
                executionDir = resolveWorkspacePath(workspace, raw);
                if (!executionDir)
                    throw new Error('invalid workspace path');
            }
            else if (!checklist.executionContract && !checklist.executionMode && typeof repo.path === 'string'
                && typeof repo.baseBranch === 'string' && typeof repo.targetBranch === 'string'
                && isSafeBranchName(repo.targetBranch.trim()) && repo.targetBranch.trim() !== repo.baseBranch.trim()) {
                const branchSlug = repo.targetBranch.trim().replace(/\/+|\.{2,}/g, '-');
                executionDir = join(workspace, '.worktree', basename(repo.path), branchSlug);
            }
        }
        catch {
            throw new ToolArgsError([`checklist.targetRepos[${index}].executionDir must resolve within the workspace; correct it and retry`]);
        }
        if (executionDir) {
            if (!isPathInside(executionDir, workspace) || canonicalizeAuthorizationPath(executionDir) !== executionDir
                || executionDir.split(/[\\/]/).some(segment => segment.toLowerCase() === '.git'))
                throw new ToolArgsError([`checklist.targetRepos[${index}].executionDir must be inside the workspace outside Git metadata; correct it and retry`]);
            if (checklist.executionMode === 'checkout' && executionDir !== repo.path)
                throw new ToolArgsError([`checklist.targetRepos[${index}].executionDir must match the repository in checkout mode; correct it and retry`]);
            if (checklist.executionMode === 'in-repo-worktree' && checklist.worktreeName
                && executionDir !== canonicalizeAuthorizationPath(join(repo.path, '.worktree', checklist.worktreeName))) {
                throw new ToolArgsError([`checklist.targetRepos[${index}].executionDir must match the in-repo-worktree directory; correct it and retry`]);
            }
            const key = localPathComparisonKey(executionDir);
            if (occupied.has(key))
                throw new ToolArgsError([`checklist.targetRepos[${index}].executionDir duplicates another repository execution path; select distinct paths and retry`]);
            occupied.add(key);
            return { ...repo, executionDir };
        }
        return repo;
    });
    return { ...checklist, targetRepos };
}
function canonicalizeDraft(name, input, workspace) {
    if (typeof name !== 'string' || !name.trim())
        throw new ToolArgsError(['requirementName must contain the actual requirement title']);
    const draft = input;
    if (!draft || typeof draft !== 'object' || Array.isArray(draft))
        throw new ToolArgsError(['draft must be a semantic draft object']);
    if (!Array.isArray(draft.acceptance) || !draft.acceptance.length
        || draft.acceptance.some(item => typeof item !== 'string' || !item.trim())) {
        throw new ToolArgsError(['draft.acceptance must contain at least one non-empty acceptance criterion']);
    }
    if (draft.fileBaselinePaths !== undefined && (!Array.isArray(draft.fileBaselinePaths)
        || draft.fileBaselinePaths.some(path => typeof path !== 'string' || !path.trim()))) {
        throw new ToolArgsError(['draft.fileBaselinePaths must list repository-relative file paths']);
    }
    if ([draft.docsOnly === true, draft.existingRunner !== undefined, draft.runnerUnavailable !== undefined].filter(Boolean).length !== 1) {
        throw new ToolArgsError(['supply one of draft.existingRunner, draft.docsOnly=true, or draft.runnerUnavailable with evidence']);
    }
    if (draft.targetRepos !== undefined && (!Array.isArray(draft.targetRepos) || draft.targetRepos.some(item => !item || typeof item.path !== 'string' || typeof item.targetBranch !== 'string'))) {
        throw new ToolArgsError(['draft.targetRepos must contain repository entries with path and targetBranch; correct the entries and retry']);
    }
    const requestedRepoPath = draft.repoPaths?.[0] ?? draft.repoPath ?? draft.targetRepos?.[0]?.path;
    const primaryField = draft.repoPaths?.length ? 'draft.repoPaths[0]' : draft.repoPath ? 'draft.repoPath' : 'draft.targetRepos[0].path';
    const { repo, candidateBranch, greenfield } = captureDraftRepo(workspace, requestedRepoPath, primaryField);
    const resolvedRepoPaths = draft.repoPaths?.length
        ? draft.repoPaths.map((path, index) => {
            const target = resolvePlanningRepoTarget(workspace, path);
            if (target.kind === 'rejected')
                throw new ToolArgsError([`draft.repoPaths[${index}] ${target.code}: ${target.reason}`]);
            return target.targetDir;
        })
        : [repo.localPath];
    resolvedRepoPaths[0] = repo.localPath;
    const resolvedTargetRepos = draft.targetRepos?.map((repo, index) => {
        const target = resolvePlanningRepoTarget(workspace, repo.path);
        if (target.kind === 'rejected')
            throw new ToolArgsError([`draft.targetRepos[${index}].path ${target.code}: ${target.reason}`]);
        return { ...repo, path: target.targetDir };
    });
    if (resolvedTargetRepos?.length && resolvedTargetRepos[0].path !== repo.localPath) {
        throw new ToolArgsError(['draft.targetRepos[0].path must resolve to the captured primary repository; correct the path and retry']);
    }
    if (resolvedTargetRepos && draft.repoPaths && (resolvedTargetRepos.length !== resolvedRepoPaths.length
        || resolvedTargetRepos.some((repo, index) => repo.path !== resolvedRepoPaths[index]))) {
        throw new ToolArgsError(['draft.repoPaths must match draft.targetRepos in order; correct the repository list and retry']);
    }
    const declaredBranch = resolveChecklistDeliveryBranch({ targetRepos: resolvedTargetRepos ?? draft.targetRepos, targetBranch: draft.targetBranch });
    if (draft.targetRepos?.length && !draft.targetRepos[0]?.targetBranch?.trim()) {
        throw new ToolArgsError(['branch-semantics-incomplete: targetRepos[0].targetBranch is required with explicit branch semantics; provide the delivery branch and retry']);
    }
    const proposedBranch = declaredBranch || (!draft.targetRepos?.length ? candidateBranch : undefined);
    if (!proposedBranch || !isSafeBranchName(proposedBranch)) {
        throw new ToolArgsError(['draft.targetBranch or targetRepos[0].targetBranch must specify the delivery branch; provide the confirmed branch and retry']);
    }
    return {
        requirementName: name.trim(), ...(draft.targetBranch ? { targetBranch: draft.targetBranch.trim() } : !draft.targetRepos?.length ? { targetBranch: proposedBranch } : {}), greenfield,
        ...(resolvedTargetRepos !== undefined ? { targetRepos: resolvedTargetRepos } : {}),
        ...(draft.executionMode ? { executionMode: draft.executionMode } : {}),
        ...(draft.worktreeName ? { worktreeName: draft.worktreeName } : {}),
        spec: { problem: draft.problem, solution: draft.solution, out_of_scope: draft.outOfScope, user_stories: draft.acceptance,
            impl_decisions: draft.designDecisions ?? [], testing: draft.testing },
        manifest: { repo, files: (draft.fileBaselinePaths ?? []).map(path => ({ path, expected: 'exists' })), findings: draft.findings },
        targetRepoPaths: resolvedTargetRepos?.length ? resolvedTargetRepos.map(repo => repo.path) : resolvedRepoPaths,
        sources: draft.sources, prdCollection: draft.prdCollection, clarifications: draft.clarifications, doubts: draft.doubts ?? [],
        risks: draft.risks, placeholders: draft.placeholders, hardMcpDependencies: draft.hardMcpDependencies,
        tddPlan: draft.docsOnly === true ? { version: 1, mode: 'tdd', docsOnly: true }
            : draft.runnerUnavailable ? { version: 1, mode: 'unavailable', unavailable: draft.runnerUnavailable }
                : { version: 1, mode: 'tdd', existingRunner: draft.existingRunner },
    };
}
/** Resolve persistence ownership from the executing top-level agent, after caller authorization. */
export function planningSessionPrincipal(exec) {
    const session = exec?.agent?.session;
    const headerId = hostSessionId(typeof session?.header?.id === 'string' ? session.header.id : '');
    const bodyId = hostSessionId(typeof session?.id === 'string' ? session.id : '');
    const id = headerId ?? bodyId;
    if (!session?.header || !id || id === 'session_main'
        || (bodyId !== null && headerId !== null && bodyId !== headerId)
        || session.header.origin === 'subagent' || (session.header.delegationDepth !== undefined && session.header.delegationDepth !== 0)) {
        throw new Error('[runner-scan-pending-context] Authenticated top-level execution session is required');
    }
    return id;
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
function throwIfAborted(signal) {
    if (!signal?.aborted)
        return;
    if (signal.reason instanceof Error)
        throw signal.reason;
    const error = new Error('planning tool: operation cancelled');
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
                const error = new Error('planning tool: operation cancelled');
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
        throw new Error(`planning tool: malformed ${label} page read`);
    }
    const result = value;
    if (result.path !== expectedPath || typeof result.rawMd !== 'string' || result.rawMd.includes(String.fromCharCode(0))) {
        throw new Error(`planning tool: malformed ${label} page read`);
    }
    return { path: result.path, rawMd: result.rawMd };
}
function sha256(value) {
    return createHash('sha256').update(value).digest('hex');
}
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
            if (args && typeof args === 'object' && typeof args.checklist === 'string') {
                const encoded = args.checklist;
                if (encoded.length > 1_000_000)
                    throw new ToolArgsError(['checklist exceeds the 1000000 character JSON limit']);
                let parsed;
                try {
                    parsed = JSON.parse(encoded);
                }
                catch {
                    throw new ToolArgsError(['checklist must contain valid JSON; do not retry the unchanged text']);
                }
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
                    throw new ToolArgsError(['checklist JSON must decode to an object']);
                const record = parsed;
                if (Object.hasOwn(record, 'checklist')) {
                    if (Object.keys(record).some(key => !['checklist', 'policyCandidate', 'runnerScanRef', 'restoreRef'].includes(key))) {
                        throw new ToolArgsError(['checklist JSON envelope contains unsupported fields']);
                    }
                    const merged = { ...args, checklist: record.checklist };
                    for (const key of ['policyCandidate', 'runnerScanRef', 'restoreRef']) {
                        if (record[key] === undefined)
                            continue;
                        if (merged[key] !== undefined && canonicalDigest(merged[key]) !== canonicalDigest(record[key])) {
                            throw new ToolArgsError([`${key} conflicts with the encoded checklist envelope`]);
                        }
                        merged[key] = record[key];
                    }
                    args = merged;
                }
                else
                    args = { ...args, checklist: parsed };
            }
            if (args && typeof args === 'object' && typeof args.draft === 'string') {
                const encoded = args.draft;
                if (encoded.length > 1_000_000)
                    throw new ToolArgsError(['draft exceeds the 1000000 character JSON limit']);
                try {
                    args = { ...args, draft: JSON.parse(encoded) };
                }
                catch {
                    throw new ToolArgsError(['draft must contain valid JSON; do not retry the unchanged text']);
                }
                if (typeof args.draft === 'string')
                    throw new ToolArgsError(['draft JSON must decode once to an object']);
            }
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
                const schema = tool.parameters.properties?.checklist;
                const objectSchema = schema?.oneOf?.find(branch => branch.type === 'object');
                const details = objectSchema && checklist && typeof checklist === 'object'
                    ? validateJsonSchemaValue(objectSchema, checklist, 'checklist') : [];
                const hint = typeof checklist === 'string'
                    ? 'checklist 必须是 JSON 对象，不要传 JSON 字符串。移除外层序列化，直接传对象。'
                    : '请逐项修正以上字段路径；必填字段不能用其他字段代替。';
                throw new ToolArgsError([...error.violations, ...details, `缺少必填或形状/值域错误。${checklistShape(checklist)}`, hint]);
            }
        },
    };
}
/** 主 agent 规划期工具：需求澄清清单落库（KB 优先/临时目录兜底）+ 人类专属 KB 只读召回。 */
export function buildPlanningTools(deps) {
    const local = deps.kbMode === 'local';
    // checklist 前缀双模式：remote → projects/<repoSlug>/checklists/（repoSlug 段在 pagePath 拼接）；
    // local → wiki/queries/checklists/（local 时 LocalWikiClient.write 仅接受 wiki/** 相对路径，projects/ 会被 kb-rejected）
    const pagePrefix = deps.pagePrefix ?? 'projects/';
    const checklistPrefix = local ? LOCAL_CHECKLIST_PREFIX : pagePrefix;
    const session = deps.ownerSessionId ?? 'session_main';
    const hardMcpDependenciesBySession = new Map();
    const priorChecklistErrors = new Map();
    const SWARM_NEXT_STEP = '展示草稿摘要和 ref，向用户征求确认：调 kanban_route{intent:"openspec"} 发起一次“确认清单并开工”卡片。不要先要求用户发聊天确认再二次弹卡；由系统在真实确认后建链，取消或服务不可用保留草稿。';
    const swarmNext = (exec) => (deps.flowMode?.(exec) === 'swarm' ? { nextStep: SWARM_NEXT_STEP } : {});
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
            description: 'Save one unapproved requirement draft. Use requirementName and draft; give actual acceptance criteria, source links and PRD coverage, decisions, and existing project test facts. In a multi-repo workspace pass draft.repoPaths with repositories discovered by planning research (first = primary); the service captures the repo and generates runtime fields. A temporary ref means KB publication was not verified. After saving a complete draft, invoke kanban_route with intent=openspec and the exact restoreRef for one human confirmation. Do not request start while relevant PRD gaps remain. V2 admission still requires configured acceptance or open readiness. Saving creates no tasks. For legacy compatibility only:\nMINIMAL_EXAMPLE: ' + JSON.stringify(MINIMAL_CHECKLIST_EXAMPLE) + '\n',
            // 参数用官方类型化 schema（dsh-tools DSL：显式 object 必须声明 additionalProperties）在运行时
            // 强制形状（ToolArgsError/INVALID_ARGS 带"路径+期望+enum"violation）；{type:'json'} 仅注解不
            // 约束，曾致 spec 数组/双重编码/expected 词表错三连发（2026-09-21 销服一体清单案例，7 轮失败）。
            // schema 表达不了的语义（非空、确切键名、expected 语义映射）仍由 description + validatePlanningChecklist 承担。
            parameters: {
                requirementName: { type: 'string', description: 'Actual requirement title, used verbatim as the KB filename' },
                draft: { oneOf: [{ type: 'string' }, { type: 'object', additionalProperties: false, properties: {
                                problem: { type: 'string', required: true, description: 'Goal and scope' },
                                solution: { type: 'string', required: true, description: 'Agreed user-visible behavior' },
                                outOfScope: { type: 'string', required: true },
                                acceptance: { type: 'array', required: true, items: { type: 'string' }, description: 'One user-verifiable criterion per item' },
                                designDecisions: { type: 'array', items: { type: 'string' }, description: 'Applicable design and interaction decisions' },
                                testing: { type: 'string', required: true, description: 'User testing requirements and observed project methods' },
                                verificationScopes: { type: 'array', items: { type: 'json' }, description: 'Bind known verification targets to the zero-based acceptanceIndex. Each entry is {acceptanceIndex, scope:{kind:"files",repoIndex,cwd,files:[repository-relative paths]}} or {acceptanceIndex,scope:{kind:"go-packages",repoIndex,cwd,packages:["./path"]}}. For an explicitly user-required whole-repo check use {acceptanceIndex,scope:{kind:"repository",repoIndex,cwd},requiredCheck:{runner,source,argv}}. Repo indexes are zero-based. Omit when exact targets cannot yet be established.' },
                                existingRunner: { type: 'json', description: 'Existing method only: {runner,command:string[],source:"<relative path>#<anchor>",testPattern:string[],evidence:string[]}; e.g. package.json#scripts.test or a JSON argv declaration file.json#methods.verify' },
                                runnerUnavailable: { type: 'json', description: 'Unresolved method, {reason,evidence:string[]}. Saves a draft only, cannot be approved to start.' },
                                docsOnly: { type: 'boolean', description: 'Only when the work is documentation-only' },
                                repoPath: { type: 'string', description: 'Legacy alias for a single primary repository path; draft.repoPaths[0] takes precedence when both are present.' },
                                repoPaths: { type: 'array', items: { type: 'string' }, description: 'Target repositories discovered by planning research. Each must resolve to an immediate child Git repository of the captured workspace; first entry is the primary repository and the remainder are additional deliveries. Omit only when research found no target child repository.' },
                                sources: { type: 'array', required: true, items: { type: 'json' }, description: 'Source records {type:"TAPD"|"Jira"|"其他",url,note}' },
                                prdCollection: { type: 'array', required: true, items: { type: 'json' }, description: 'All supplied PRD links, with {url,status:"collected"|"blocked",summary,blockedReason?}' },
                                clarifications: { type: 'array', required: true, items: { type: 'json' }, description: 'Agreed decisions {q,a,evidence?:[{path,lines?}]}' },
                                doubts: { type: 'array', items: { type: 'json' }, description: 'Open and resolved items {q,resolved,answer?}' },
                                risks: { type: 'array', items: { type: 'json' }, description: 'Risk records {description,source,mitigation}' },
                                placeholders: { type: 'array', items: { type: 'json' }, description: 'Placeholder records {target,value,replace}' },
                                findings: { type: 'array', items: { type: 'json' }, description: 'Verified research {question,conclusion,evidence:[{path,lines,excerpt}]}' },
                                fileBaselinePaths: { type: 'array', items: { type: 'string' } },
                                hardMcpDependencies: { type: 'array', items: { type: 'string', enum: [...MCP_SERVERS] } },
                                targetBranch: { type: 'string', description: 'Legacy confirmed delivery branch; if targetRepos is present it must agree with its first entry.' },
                                targetRepos: { type: 'array', items: { type: 'json' }, description: 'Confirmed repositories with path, role, baseBranch, baselineSha, targetBranch, mergeTarget and optional executionDir. Use the user-specified absolute or workspace-relative path without executionMode. If branches differ and mode is omitted, default to .worktree/<repo>/<branch-slug> inside the workspace.' },
                                executionMode: { type: 'string', enum: ['checkout', 'in-repo-worktree'] },
                                worktreeName: { type: 'string' },
                            } }] },
                checklist: {
                    oneOf: [{ type: 'string', description: 'A single JSON encoding of the checklist; decoded once, then checked by the same domain rules.' }, {
                            type: 'object', additionalProperties: true,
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
                                                source: { type: 'string', required: true, description: 'Existing safe repo-relative path#anchor, e.g. package.json#scripts.test or <relative>.json#methods.<name>; must exist in baseline.' },
                                                testPattern: { type: 'array', required: true, items: { type: 'string' }, description: 'Non-empty safe repo-relative test glob patterns.' },
                                                evidence: { type: 'array', required: true, items: { type: 'string' }, description: 'Non-empty evidence anchors from research children: manifests, scripts/config/test paths and CI commands.' },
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
                                                evidence: { type: 'array', required: true, items: { type: 'string' }, description: 'Non-empty observed facts/command failures supporting the reason, from research children.' },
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
                                    description: 'Repo-baseline facts verified by the save boundary against the captured repository.',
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
                                            description: 'Source evidence from research children: one entry per verified fact point. Copy them verbatim from the child report; the save boundary verifies path, lines and excerpt against the captured repository.',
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
                                targetBranch: { type: 'string', description: 'Legacy delivery branch input; must agree with targetRepos[0].targetBranch when both are present. It is not the baseline or merge target.' },
                                executionMode: { type: 'string', enum: ['checkout', 'in-repo-worktree'], description: 'Optional. Defaults to checkout. Choose in-repo-worktree only when the user explicitly requests isolation under <repo>/.worktree/<name>.' },
                                worktreeName: { type: 'string', description: 'Required with in-repo-worktree. Single directory name under <repo>/.worktree.' },
                            },
                        }],
                },
                policyCandidate: {
                    type: 'object', additionalProperties: false,
                    description: 'Optional unapproved policy proposal with explicit sources. Usually omit: the server derives repeated fields from the verified checklist and TDD plan. If supplied, targets/branch/runner/dependencies must match that checklist. It is saved as draft data and reviewed only at the combined checklist/start confirmation. Never provide approval receipts or executionContract.',
                    properties: {
                        repo: {
                            type: 'object', required: true, additionalProperties: false,
                            properties: {
                                repoDir: { type: 'string', required: true },
                                commonGitDir: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
                                baselineSha: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
                                targetBranch: { type: 'string', required: true },
                                baseBranch: { type: 'string' },
                                mergeTarget: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                                executionDir: { type: 'string' },
                                executionMode: { type: 'string', enum: ['checkout', 'in-repo-worktree'], description: 'Optional. Must match the explicitly confirmed checklist execution mode.' },
                                worktreeName: { type: 'string', description: 'Required with in-repo-worktree. Single directory name under <repo>/.worktree.' },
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
                        runnerConstraintKinds: { type: 'array', description: 'Optional proposed classification aligned by index with runnerConstraints; the user reviews it with the policy. project-recommendation must match the source-backed TDD plan.', items: { type: 'string', enum: ['project-recommendation', 'user-requirement'] } },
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
                                    scope: { description: 'Optional user-approved verification boundary. Bind exact Vitest files or Go packages for the affected scope. Use repository only for a separate user-required whole-repository check.', oneOf: [
                                            { type: 'object', additionalProperties: false, properties: {
                                                    kind: { type: 'string', required: true, enum: ['files'] },
                                                    repoIndex: { type: 'integer', required: true },
                                                    cwd: { type: 'string', required: true },
                                                    files: { type: 'array', required: true, items: { type: 'string' } },
                                                } },
                                            { type: 'object', additionalProperties: false, properties: {
                                                    kind: { type: 'string', required: true, enum: ['go-packages'] },
                                                    repoIndex: { type: 'integer', required: true },
                                                    cwd: { type: 'string', required: true },
                                                    packages: { type: 'array', required: true, items: { type: 'string' } },
                                                } },
                                            { type: 'object', additionalProperties: false, properties: {
                                                    kind: { type: 'string', required: true, enum: ['repository'] },
                                                    repoIndex: { type: 'integer', required: true },
                                                    cwd: { type: 'string', required: true },
                                                    constraintIndex: { type: 'integer', required: true },
                                                } },
                                        ] },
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
                throwIfAborted(exec?.signal);
                const semanticDraft = args.draft !== undefined;
                if (semanticDraft && (args.checklist !== undefined || args.policyCandidate !== undefined || args.runnerScanRef !== undefined)) {
                    throw new ToolArgsError(['Use either requirementName + draft or the legacy checklist, never combine draft with legacy runtime fields']);
                }
                if (!semanticDraft && args.requirementName !== undefined)
                    throw new ToolArgsError(['draft is required with requirementName']);
                const wsDir = deps.resolveWorkspaceDir?.(exec) ?? null;
                const submittedInput = normalizeExecutionPaths(semanticDraft ? canonicalizeDraft(args.requirementName, args.draft, wsDir) : args.checklist, wsDir);
                const shapeErrors = [...validatePlanningChecklist(submittedInput), ...(semanticDraft ? [] : unresolvedPrdErrors(submittedInput)), ...examplePlaceholders(submittedInput)];
                const sessionId = exec?.agent?.session?.header?.id;
                const key = typeof sessionId === "string" && sessionId ? sessionId : undefined;
                const failChecklist = (errors, evidenceFailure = false) => {
                    const ids = [...new Set(errors.map(error => {
                            const path = error.match(/checklist(?:\.[A-Za-z_]+|\[\d+\])+/)?.[0] ?? "checklist";
                            const category = /required|must be a non-empty|必须替换/.test(error) ? '缺少必填或空值' : /must be|must confirm/.test(error) ? '形状或值域' : '业务规则';
                            return `${category}:${path}`;
                        }))].slice(0, 50);
                    const previous = key ? priorChecklistErrors.get(key) ?? [] : [];
                    if (key) {
                        if (priorChecklistErrors.size >= 100 && !priorChecklistErrors.has(key))
                            priorChecklistErrors.delete(priorChecklistErrors.keys().next().value);
                        priorChecklistErrors.set(key, ids);
                    }
                    const progress = `已解决: ${previous.filter(id => !ids.includes(id)).join(", ") || "无"}; 新增: ${ids.filter(id => !previous.includes(id)).join(", ") || "无"}; 仍存在: ${ids.filter(id => previous.includes(id)).join(", ") || "无"}`;
                    throw new Error((evidenceFailure ? '[planning-evidence-unverified] ' : 'invalid planning checklist: 业务规则或结构违规。') + checklistShape(submittedInput) + '. ' + progress + '. ' + errors.join('; ')
                        + '. Correct every listed field before saving; do not retry an unchanged payload. If correction still fails, summarize the remaining errors and regenerate the checklist or ask the user for help.');
                };
                if (shapeErrors.length > 0)
                    failChecklist(shapeErrors);
                if (key)
                    priorChecklistErrors.delete(key);
                const submitted = submittedInput;
                const unresolvedMethod = semanticDraft && submitted.tddPlan?.mode === 'unavailable';
                if (semanticDraft)
                    checklistTitleFileName(submitted.requirementName);
                const target = resolvePlanningRepoTarget(wsDir, submitted.manifest.repo.localPath);
                if (target.kind === 'rejected') {
                    const expected = target.expectedPath ? ` Expected target: ${target.expectedPath}.` : "";
                    const guidance = target.expectedPath
                        ? `Retry ${deps.prefixRoutes.plan} in that workspace and save the checklist there.`
                        : `Run ${deps.prefixRoutes.plan} to capture the target workspace, then save again.`;
                    throw new Error(`[${target.code}] planning_checklist_save: ${target.reason}.${expected} ${guidance}`);
                }
                if (!semanticDraft) {
                    for (const [index, repo] of (submitted.targetRepos ?? []).entries()) {
                        const resolved = index === 0 ? target : resolvePlanningRepoTarget(wsDir, repo.path);
                        if (resolved.kind === 'rejected' || resolved.targetDir !== repo.path) {
                            failChecklist([`[workspace-mismatch] checklist.targetRepos[${index}].path must be a canonical repository root in the captured workspace; correct the path and retry`]);
                        }
                    }
                }
                for (const [index, repo] of (submitted.targetRepos ?? []).entries()) {
                    if (!repo.executionDir || repo.executionDir === repo.path)
                        continue;
                    const field = `checklist.targetRepos[${index}].executionDir`;
                    const execution = repo.executionDir;
                    if (submitted.targetRepos?.some(other => other !== repo && (pathsOverlap(execution, other.path)
                        || (other.executionDir && pathsOverlap(execution, other.executionDir))))) {
                        throw new ToolArgsError([`${field} overlaps another repository or worktree; choose separate paths and retry`]);
                    }
                    try {
                        await lstat(execution);
                    }
                    catch (error) {
                        if (error.code === 'ENOENT')
                            continue;
                        throw new ToolArgsError([`${field} unavailable; verify the directory and retry`]);
                    }
                    const result = await checkRegisteredWorktree({ targetRepoDir: repo.path, worktreeDir: repo.executionDir,
                        executionDir: repo.executionDir, targetBranch: repo.targetBranch, workspaceDir: wsDir ?? undefined, signal: exec?.signal });
                    if (result.kind !== 'registered')
                        throw new ToolArgsError([`${field}: ${result.reason}; select a registered worktree or an unused path and retry`]);
                }
                const verification = await verifyPlanningEvidence(target.targetDir, submitted.manifest);
                const verifiedErrors = [...validatePlanningChecklist(submittedInput, { verifiedPaths: verification.verifiedPaths, newSave: true }), ...examplePlaceholders(submittedInput)];
                if (verifiedErrors.length > 0)
                    failChecklist(verifiedErrors, true);
                if (verification.issues.length > 0) {
                    failChecklist(verification.issues.map(issue => `checklist.manifest: ${issue.code}${issue.path ? ` (${issue.path})` : ''}: ${issue.message}`), true);
                }
                const verifiedAnchorKeys = new Set(verification.verifiedAnchors.map(anchor => anchor.path + "#" + anchor.lines));
                const verifiedAbsent = new Set(verification.verifiedAbsentPaths);
                const unverifiedAnchors = [];
                (submitted.clarifications ?? []).forEach((item, i) => {
                    const evidence = item?.evidence;
                    if (!Array.isArray(evidence))
                        return;
                    evidence.forEach((anchor, j) => {
                        const anchorPath = anchor?.path;
                        const anchorLines = anchor?.lines;
                        if (typeof anchorPath !== 'string')
                            return;
                        if (typeof anchorLines === 'string' && verifiedAnchorKeys.has(anchorPath + '#' + anchorLines))
                            return;
                        if (anchorLines === undefined && verifiedAbsent.has(anchorPath))
                            return;
                        unverifiedAnchors.push('clarifications[' + i + '].evidence[' + j + '] (' + anchorPath + (anchorLines === undefined ? '' : '#' + anchorLines) + ')');
                    });
                });
                if (unverifiedAnchors.length > 0)
                    throw new Error('[planning-evidence-unverified] Source anchors were not verified against the captured repository: ' + unverifiedAnchors.join(', ') + '. Have the research child read the exact lines and resubmit; nothing was saved.');
                if (submitted.tddPlan?.mode === "tdd" && submitted.tddPlan.plan
                    && !Array.isArray(submitted.tddPlan.plan.implementationFiles)) {
                    throw new Error('invalid planning checklist: checklist.tddPlan.plan.implementationFiles is required; use [] when no new business source file is planned; correct the field before saving, never retry an unchanged payload');
                }
                const checklist = {
                    ...submitted,
                    ...(submitted.targetRepos && !submitted.executionContract ? { targetRepoPaths: submitted.targetRepos.map(repo => repo.path) } : {}),
                    hardMcpDependencies: submitted.hardMcpDependencies ?? [],
                    manifest: { ...verification.manifest, repo: { ...verification.manifest.repo, localPath: target.targetDir } },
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
                let restoredBody;
                const readDestination = async (ref) => {
                    const temporary = isTemporaryChecklistRef(ref, deps.tempDir());
                    try {
                        if (temporary) {
                            if (!(await lstat(ref)).isFile())
                                throw new Error('[draft-ref-invalid] Temporary reference is not a regular file');
                            return await readFile(ref, { encoding: 'utf8', signal: exec?.signal });
                        }
                        const page = await (isLocalChecklistRef(ref)
                            ? deps.localWiki ?? deps.wiki : deps.wiki).read(ref, exec?.signal);
                        if (!page || page.path !== ref || typeof page.rawMd !== 'string')
                            throw new Error('[draft-ref-invalid] Checklist readback did not match the exact reference');
                        return page.rawMd;
                    }
                    catch (error) {
                        const absent = temporary ? error.code === 'ENOENT'
                            : local ? error instanceof LocalKbPageNotFoundError && error.pagePath === ref
                                : error instanceof Error && 'status' in error && error.status === 404 && 'code' in error && (error.code === 'kb-rejected' || error.code === 'kb-unreachable');
                        if (absent)
                            return undefined;
                        throw error;
                    }
                };
                if (restoreRef !== undefined) {
                    const repoSlug = buildRepoSlug(target.targetDir);
                    const localPrefix = `${LOCAL_CHECKLIST_PREFIX}${repoSlug}/`;
                    const localName = restoreRef.startsWith(localPrefix) ? restoreRef.slice(localPrefix.length) : '';
                    const safeLocalPath = (local || !!deps.localWiki) && !!localName
                        && localName !== '.' && localName !== '..' && !/[\/\\\0]/.test(localName);
                    const safePath = safeLocalPath || (!local && !isLocalChecklistRef(restoreRef)
                        && (isRepoChecklistRef(restoreRef, repoSlug, pagePrefix)
                            || isRepoChecklistRef(restoreRef, repoSlug, 'projects/')));
                    if (!safePath && !isTemporaryChecklistRef(restoreRef, deps.tempDir())) {
                        if (semanticDraft)
                            throw new Error('[draft-ref-invalid] Exact restoreRef is outside the captured checklist scope');
                        restoreRef = undefined;
                    }
                }
                if (restoreRef !== undefined) {
                    if (!semanticDraft && isTemporaryChecklistRef(restoreRef, deps.tempDir())
                        && await readDestination(restoreRef) === undefined)
                        restoreRef = undefined;
                }
                if (restoreRef !== undefined) {
                    if (!isTemporaryChecklistRef(restoreRef, deps.tempDir()) && typeof deps.wiki.read !== 'function')
                        throw new Error('[policy-baseline-read-unavailable] Cannot verify an existing policy without exact checklist readback; nothing was saved.');
                    const rawMd = await readDestination(restoreRef);
                    if (!rawMd?.trim()) {
                        throw new Error('[policy-baseline-readback-invalid] Saved checklist could not be read from the exact restoreRef; nothing was saved.');
                    }
                    restoredBody = rawMd;
                    const page = { path: restoreRef, rawMd };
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
                        if (semanticDraft && restoredBaselineChecklist.requirementName !== submitted.requirementName) {
                            throw new Error('[draft-write-conflict] restoreRef contains a different requirement title');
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
                                    targetBranch: resolveChecklistDeliveryBranch(restoredBaselineChecklist) || oldContract.policy.body.repo.targetBranch,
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
                                context: { repoDir: target.targetDir, targetBranch: resolveChecklistDeliveryBranch(restoredBaselineChecklist) || oldContract.policy.body.repo.targetBranch, baselineSha: oldContract.policy.body.repo.baselineSha },
                            } : undefined, 0, restoredBaselineChecklist.startApprovalRef ? planningDraftSnapshot(restoredBaselineChecklist) : restoredBaselineChecklist);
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
                                            targetBranch: resolveChecklistDeliveryBranch(restoredBaselineChecklist) || oldContract.policy.body.repo.targetBranch,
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
                if ((checklist.executionContract !== undefined || runnerScanRef) && !deps.contractArtifactStore) {
                    throw new Error('[service-unavailable] ContractArtifactStore is not injected; the policy candidate was not approved or saved.');
                }
                if ((args.policyCandidate !== undefined || runnerScanRef || checklist.executionContract) && !deps.tddPlanPreflight) {
                    throw new Error('[service-unavailable] TDD repository preflight is not injected; the policy candidate was not approved or saved.');
                }
                let tddPreflight;
                let preflightResult;
                const perRepoPreflights = [];
                let additionalBaselines = [];
                if (checklist.tddPlan?.mode === 'unavailable' && !deps.tddPlanPreflight) {
                    throw new Error('[service-unavailable] TDD repository preflight is unavailable; restore the service and retry. This checklist was not saved.');
                }
                if (deps.tddPlanPreflight) {
                    const approvedRepoTargets = checklist.targetRepos?.length
                        ? checklist.targetRepos.map(repo => ({ repoDir: repo.path, baseBranch: repo.baseBranch, targetBranch: repo.targetBranch }))
                        : [{ repoDir: target.targetDir, baseBranch: resolveChecklistBaseBranch(checklist), targetBranch: resolveChecklistDeliveryBranch(checklist) }];
                    for (const [repoIndex, repoTarget] of approvedRepoTargets.entries()) {
                        const preflight = await deps.tddPlanPreflight(repoTarget.repoDir, repoTarget.baseBranch, checklist.tddPlan);
                        throwIfAborted(exec?.signal);
                        const baseline = preflight.baseline ?? null;
                        if (semanticDraft && target.targetType === 'git' && !baseline) {
                            throw new Error(`[planning-baseline-unresolved] ${repoTarget.repoDir} base branch has no verifiable commit; provide a valid base branch for that repository and retry`);
                        }
                        if (!preflight.ok && !(checklist.tddPlan?.mode === 'unavailable' && preflight.code === 'tdd-runner-undetermined' && preflight.scan?.complete === true)) {
                            if (repoIndex > 0)
                                throw new Error(`[${preflight.code ?? 'tdd-plan-preflight'}] ${repoTarget.repoDir}: ${preflight.reason ?? 'TDD plan preflight failed'}. Provide a runnable plan for every approved repository and retry; this checklist was not saved.`);
                        }
                        perRepoPreflights.push({ repoDir: repoTarget.repoDir, baseBranch: repoTarget.baseBranch, targetBranch: repoTarget.targetBranch, baselineSha: baseline?.sha ?? null, result: preflight });
                    }
                    additionalBaselines = perRepoPreflights.slice(1).map(entry => entry.baselineSha);
                    if (checklist.targetRepos && !checklist.executionContract) {
                        checklist.targetRepos = checklist.targetRepos.map((repo, index) => ({ ...repo,
                            dirtyFiles: repo.dirtyFiles ?? (index === 0 ? checklist.manifest.repo.dirtyFiles : captureDirtyFiles(repo.path)),
                            baselineSha: repo.baselineSha ?? perRepoPreflights[index].baselineSha }));
                    }
                    const preflight = perRepoPreflights[0].result;
                    preflightResult = preflight;
                    tddPreflight = preflight;
                    const baseline = preflight.baseline ?? null;
                    const scanContext = {
                        repoDir: target.targetDir,
                        targetBranch: resolveChecklistDeliveryBranch(checklist),
                        baselineSha: baseline?.sha ?? null,
                    };
                    if (preflight.scan || runnerScanRef || checklist.executionContract || restoreRef || (deps.contractArtifactStore && exec?.agent)) {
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
                            targetBranch: resolveChecklistDeliveryBranch(checklist),
                            baseline,
                            scan: preflight.scan,
                            evidence: preflight.evidence ?? [],
                            customScriptFacts: preflight.customScriptFacts ?? [],
                            recommendation: preflight.recommendation,
                        });
                        if (!record)
                            throw new Error(`[${preflight.code ?? 'tdd-scan'}] [runner-scan-record-invalid] Current scan facts cannot be normalized to a source-bound record. Scan: ${JSON.stringify(preflight.scan)}. This checklist was not saved.`);
                        if (runnerScanRef) {
                            const prior = await readRunnerScanArtifact(deps.contractArtifactStore, runnerScanRef, {
                                repoDir: scanContext.repoDir, targetBranch: scanContext.targetBranch,
                            });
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
                    if (!unresolvedMethod && !preflight.ok && checklist.tddPlan?.mode === 'unavailable'
                        && preflight.code === 'tdd-runner-undetermined' && preflight.scan?.complete === true) {
                        throw new Error(`[tdd-runner-undetermined] A complete scan found no recognized runner, but absence is not proof that no safe test path exists. Keep this unresolved, prepare a runnable P/user policy candidate, and resubmit. Evidence: ${JSON.stringify(preflight.evidence ?? [])}.${runnerScanRef ? ` runnerScanRef=${JSON.stringify(runnerScanRef)}; copy this exact ref into the next candidate call.` : ''} This checklist was not saved.`);
                    }
                    if (!preflight.ok && !(unresolvedMethod && preflight.code === 'tdd-runner-undetermined' && preflight.scan?.complete === true)) {
                        if (preflight.code === 'tdd-scan-incomplete')
                            throw new Error(`[tdd-scan-incomplete] ${preflight.reason}. Scan: ${JSON.stringify(preflight.scan)}.${runnerScanRef ? ` runnerScanRef=${JSON.stringify(runnerScanRef)}; copy this exact ref into the next candidate call.` : ''} Resolve read/enumeration failures and retry a complete scan; this result cannot be confirmed. This checklist was not saved.`);
                        const candidate = preflight.recommendation === undefined ? '' : ` Candidate: ${JSON.stringify(preflight.recommendation)}.`;
                        throw new Error(`[${preflight.code ?? 'tdd-plan-preflight'}] ${preflight.reason ?? 'TDD plan preflight failed'}.${candidate}${runnerScanRef ? ` runnerScanRef=${JSON.stringify(runnerScanRef)}; copy this exact ref into the next candidate call.` : ''} Show the repository evidence and the smallest safe correction to the user; ask for light confirmation before resubmitting. This checklist was not saved.`);
                    }
                }
                for (const entry of perRepoPreflights.slice(1)) {
                    if (!entry.result.scan || !deps.contractArtifactStore)
                        continue;
                    const record = createRunnerScanArtifactRecord({
                        repoDir: entry.repoDir, targetBranch: entry.targetBranch, baseline: entry.baselineSha === null ? null : { ref: entry.baseBranch ?? 'master', sha: entry.baselineSha },
                        scan: entry.result.scan, evidence: entry.result.evidence ?? [], customScriptFacts: entry.result.customScriptFacts ?? [], recommendation: entry.result.recommendation,
                    });
                    if (!record)
                        throw new Error(`[runner-scan-record-invalid] ${entry.repoDir} scan facts cannot be normalized to a source-bound record; this checklist was not saved.`);
                    const stored = await persistRunnerScanArtifact(deps.contractArtifactStore, record);
                    if (!stored.ok)
                        throw new Error(`[runner-scan-${stored.reason}] ${entry.repoDir} scan facts could not be read-back verified; this checklist was not saved.`);
                    const verified = await readRunnerScanArtifact(deps.contractArtifactStore, stored.ref, { repoDir: entry.repoDir, targetBranch: entry.targetBranch });
                    if (!verified.ok || canonicalDigest(verified.record) !== canonicalDigest(record))
                        throw new Error(`[runner-scan-readback] ${entry.repoDir} scan artifact changed after persistence; this checklist was not saved.`);
                }
                if (runnerScanRef && !runnerScanArtifact) {
                    const stored = await readRunnerScanArtifact(deps.contractArtifactStore, runnerScanRef, {
                        repoDir: target.targetDir, targetBranch: resolveChecklistDeliveryBranch(checklist),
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
                if (verifiedBaseline) {
                    executionContract = verifiedBaseline.executionContract;
                }
                else if (executionContract) {
                    const consistencyErrors = validatePolicyCandidateForChecklist(executionContract.policy.body, checklist, target.targetDir, preflightResult?.baseline?.sha ?? null, additionalBaselines);
                    if (consistencyErrors.length > 0)
                        throw new Error('[policy-approval-invalid] ' + consistencyErrors.join('; ') + '. This checklist was not saved.');
                    const verification = await verifyPlanningPolicyApproval(deps.contractArtifactStore, executionContract, {
                        sessionId: principal ?? planningSessionPrincipal(exec), repoDir: target.targetDir,
                    }, new Set(uniqueSourceRefs), runnerScanArtifact ? {
                        ref: runnerScanArtifact.ref,
                        context: {
                            repoDir: target.targetDir,
                            targetBranch: resolveChecklistDeliveryBranch(checklist),
                            baselineSha: preflightResult?.baseline?.sha ?? executionContract.policy.body.repo.baselineSha,
                        },
                    } : undefined, 0, checklist.startApprovalRef ? planningDraftSnapshot(checklist) : approvalChecklist);
                    if (!verification.ok) {
                        if (pendingScan?.approval && verification.reason === 'invalid-contract')
                            throw new Error('[runner-scan-pending-ref-conflict] The candidate differs from the approved checklist or its receipt; nothing was saved.');
                        throw new Error(`[policy-${verification.reason}] The stored policy receipt is unavailable or does not match this session/checklist. This checklist was not saved.`);
                    }
                    executionContract = { version: 2, policy: verification.policy, approvalRef: executionContract.approvalRef };
                }
                const candidatePolicyInput = args.policyCandidate ?? checklist.policyCandidate
                    ?? (legacyChecklistRebind ? legacyPolicyCandidate : undefined)
                    ?? verifiedBaseline?.executionContract.policy.body;
                let draftPolicy;
                if (candidatePolicyInput !== undefined) {
                    const candidateErrors = validatePolicyCandidateForChecklist(candidatePolicyInput, checklist, target.targetDir, preflightResult?.baseline?.sha ?? null, additionalBaselines);
                    if (candidateErrors.length)
                        throw new Error('[policy-candidate-invalid] ' + candidateErrors.join('; ') + '. This checklist was not saved.');
                    draftPolicy = structuredClone(candidatePolicyInput);
                    if (!executionContract || canonicalDigest(draftPolicy) !== executionContract.policy.ref.digest
                        || checklistDeltaEntries.length > 0 || legacyChecklistRebind)
                        executionContract = undefined;
                }
                let frozen = {
                    ...checklist, requirementName: checklist.requirementName ?? null, risks: checklist.risks ?? [],
                    ...(!executionContract ? { status: 'draft' } : {}),
                    placeholders: checklist.placeholders ?? [], greenfield: checklist.greenfield ?? false,
                    capabilities: capability.snapshot,
                    ...(runnerScanRef ? { runnerScanRef } : {}),
                    ...(executionContract ? { executionContract } : {}),
                };
                if (executionContract)
                    delete frozen.status;
                else
                    delete frozen.executionContract;
                // Research paths alone may be saved for clarification, never as a single-repo proposal.
                const missingDecisions = !frozen.targetRepos && (frozen.targetRepoPaths?.length ?? 0) > 1;
                if (!executionContract && resolveChecklistDeliveryBranch(frozen) && !unresolvedMethod && !missingDecisions) {
                    const proposed = draftPolicy ?? buildPlanningPolicyCandidate(frozen, preflightResult?.baseline?.sha ?? null, additionalBaselines);
                    const scopes = semanticDraft ? args.draft.verificationScopes : undefined;
                    if (scopes === undefined)
                        frozen.policyCandidate = proposed;
                    else {
                        if (!Array.isArray(scopes))
                            throw new ToolArgsError(['draft.verificationScopes must be an array']);
                        const runnerConstraints = [...proposed.runnerConstraints];
                        const runnerConstraintKinds = [...(proposed.runnerConstraintKinds ?? [])];
                        const requirements = scopes.map((entry, index) => {
                            const base = Number.isSafeInteger(entry?.acceptanceIndex) ? proposed.verificationRequirements[entry.acceptanceIndex] : undefined;
                            if (!base || base.method !== 'automated' || !entry.scope || typeof entry.scope !== 'object') {
                                throw new ToolArgsError([`draft.verificationScopes[${index}] must reference an automated acceptance criterion and provide its scope`]);
                            }
                            if (entry.scope.kind !== 'repository')
                                return { ...base, scope: entry.scope };
                            const check = entry.requiredCheck;
                            if (!check || typeof check.runner !== 'string' || !check.runner.trim() || typeof check.source !== 'string'
                                || !check.source.trim() || !Array.isArray(check.argv) || !check.argv.length
                                || check.argv.some(arg => typeof arg !== 'string' || !arg.trim())) {
                                throw new ToolArgsError([`draft.verificationScopes[${index}].requiredCheck must name the exact user-required runner, source and argv`]);
                            }
                            const command = canonicalDigest(check.argv);
                            if (!(check.runner === 'vitest' && command === canonicalDigest(['vitest', 'run'])
                                || check.runner === 'go' && command === canonicalDigest(['go', 'test', '-json', './...']))) {
                                throw new ToolArgsError([`draft.verificationScopes[${index}].requiredCheck needs a supported whole-repository test: vitest run or go test -json ./.... Keep any other explicit gate in the approved policy and project method.`]);
                            }
                            const constraintIndex = runnerConstraints.length;
                            runnerConstraints.push(`runner=${check.runner}; source=${check.source}; command=${JSON.stringify(check.argv)}`);
                            runnerConstraintKinds.push('user-requirement');
                            return { ...base, layer: 'repository', scope: { ...entry.scope, constraintIndex } };
                        });
                        const focused = new Set(requirements.filter(requirement => requirement.scope.kind !== 'repository').map(requirement => requirement.targetId));
                        const candidate = { ...proposed, runnerConstraints, runnerConstraintKinds, verificationRequirements: [
                                ...proposed.verificationRequirements.filter(requirement => !focused.has(requirement.targetId)), ...requirements,
                            ] };
                        const errors = validatePolicyCandidateForChecklist(candidate, frozen, target.targetDir, preflightResult?.baseline?.sha ?? null, additionalBaselines);
                        if (errors.length)
                            throw new ToolArgsError(errors);
                        frozen.policyCandidate = candidate;
                    }
                    delete frozen.startApprovalRef;
                }
                if (frozen.executionContract) {
                    const verifiedFrozen = await verifyPlanningPolicyApproval(deps.contractArtifactStore, frozen.executionContract, {
                        sessionId: principal ?? planningSessionPrincipal(exec), repoDir: target.targetDir,
                    }, new Set(approvalSourceRefs), runnerScanArtifact ? {
                        ref: runnerScanArtifact.ref,
                        context: { repoDir: target.targetDir, targetBranch: resolveChecklistDeliveryBranch(frozen),
                            baselineSha: preflightResult?.baseline?.sha ?? frozen.executionContract.policy.body.repo.baselineSha },
                    } : undefined, 0, frozen.startApprovalRef ? planningDraftSnapshot(frozen) : frozen);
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
                const runnerScanResult = { ...(runnerScanArtifact ? { runnerScanArtifact } : {}),
                    ...(perRepoPreflights.length ? { perRepo: perRepoPreflights.map(entry => ({ repoDir: entry.repoDir, baseBranch: entry.baseBranch, targetBranch: entry.targetBranch, baselineSha: entry.baselineSha, result: entry.result })) } : {}),
                    ...(!frozen.executionContract ? { status: 'draft' } : {}) };
                const capabilityNotice = (capability.actions.length > 0 || capabilityGaps(capability.snapshot).length > 0)
                    ? '能力快照已冻结进清单。安装/降级动作只用于本次澄清：向用户逐项展示并取得显式同意（安装需 confirm），确认后才进入开干；/openspec 之后不再探测、不安装、不提问。'
                    : undefined;
                const body = formatChecklistBody(frozen);
                const nameForDestination = frozen.requirementName?.trim();
                const destinationName = nameForDestination ? checklistTitleFileName(nameForDestination) : null;
                const namedLocalDestination = destinationName ? buildRepoSlug(target.targetDir) + '/' + destinationName : null;
                if (pendingScan?.approval && planningScope && principal) {
                    const slug = buildChecklistSlug(frozen.requirementName ?? frozen.spec.problem);
                    const pendingTempRef = args.restoreRef && isTemporaryChecklistRef(args.restoreRef, deps.tempDir()) ? args.restoreRef : undefined;
                    const destination = pendingScan.writeIntent?.targetRef ?? pendingScan.savedRef ?? restoreRef ?? pendingTempRef ?? (local
                        ? `${checklistPrefix}${namedLocalDestination ?? `${slug}-${pendingScan.approval.checklistArtifact.sha256}.md`}`
                        : `${pagePrefix}${buildRepoSlug(frozen.manifest.repo.localPath)}/checklists/${destinationName ?? `${slug}-${pendingScan.approval.checklistArtifact.sha256}.md`}`);
                    const temporary = isTemporaryChecklistRef(destination, deps.tempDir());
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
                    hardMcpDependenciesBySession.set(deps.planningCacheKey?.(exec) ?? session, [...(frozen.hardMcpDependencies ?? [])]);
                    deps.onChecklistSaved?.({ ref: destination, source: temporary ? 'temp' : 'kb', checklist: frozen }, exec);
                    return { ok: true, ref: destination, source: temporary ? 'temp' : 'kb', repoPath: frozen.manifest.repo.localPath,
                        capabilities: capabilityResult, ...runnerScanResult, executionContract: frozen.executionContract,
                        ...(tddPreflight === undefined ? {} : { tddPreflight }), ...(capabilityNotice ? { capabilityNotice } : {}), ...swarmNext(exec) };
                }
                let kbFailure;
                // 恢复路径（内存丢失后重建）：传 restoreRef 则覆盖原页，不产生重复页
                const writeRestoreRef = pendingScan?.savedRef ?? restoreRef;
                if (pendingScan?.savedRef && isTemporaryChecklistRef(pendingScan.savedRef, deps.tempDir())) {
                    const { writeFileSync } = await import('node:fs');
                    writeFileSync(pendingScan.savedRef, body, 'utf8');
                    await recordSaved(pendingScan.savedRef);
                    deps.onChecklistSaved?.({ ref: pendingScan.savedRef, source: 'temp', checklist: frozen }, exec);
                    return { ok: true, ref: pendingScan.savedRef, source: 'temp', repoPath: frozen.manifest.repo.localPath,
                        capabilities: capabilityResult, ...runnerScanResult, ...(frozen.executionContract ? { executionContract: frozen.executionContract } : {}),
                        ...(tddPreflight === undefined ? {} : { tddPreflight }), ...swarmNext(exec) };
                }
                if (writeRestoreRef && ((!isLocalChecklistRef(writeRestoreRef)
                    && (writeRestoreRef.startsWith(checklistPrefix) || isRepoChecklistRef(writeRestoreRef, buildRepoSlug(target.targetDir), pagePrefix)))
                    || isLocalChecklistRef(writeRestoreRef) || isTemporaryChecklistRef(writeRestoreRef, deps.tempDir()))) {
                    const temporary = isTemporaryChecklistRef(writeRestoreRef, deps.tempDir());
                    const localRef = isLocalChecklistRef(writeRestoreRef);
                    const targetWiki = localRef ? deps.localWiki ?? deps.wiki : deps.wiki;
                    const restored = await withPlanningChecklistWrite(writeRestoreRef, () => writeKbWithRetry(async () => {
                        const existing = await readDestination(writeRestoreRef);
                        if (existing === body)
                            return;
                        if (existing !== restoredBody || existing === undefined)
                            throw new Error('[draft-write-conflict] Checklist changed since the exact restoreRef was read');
                        throwIfAborted(exec?.signal);
                        if (temporary) {
                            await replaceTemporaryChecklist(writeRestoreRef, body, exec?.signal);
                        }
                        else {
                            try {
                                await targetWiki.write(writeRestoreRef, body, exec?.signal);
                            }
                            catch (error) {
                                if (await readDestination(writeRestoreRef).catch(() => undefined) === body)
                                    return;
                                throw error;
                            }
                        }
                        if (await readDestination(writeRestoreRef) !== body)
                            throw new Error('[draft-write-uncertain] Updated checklist readback did not match');
                    }));
                    if (restored.ok) {
                        await recordSaved(writeRestoreRef);
                        hardMcpDependenciesBySession.set(deps.planningCacheKey?.(exec) ?? session, [...(frozen.hardMcpDependencies ?? [])]);
                        const source = temporary ? 'temp' : 'kb';
                        const kbBackend = temporary ? 'temp' : localRef ? 'local' : 'remote';
                        deps.onChecklistSaved?.({ ref: writeRestoreRef, source, checklist: frozen }, exec);
                        return { ok: true, ref: writeRestoreRef, source, kbBackend, repoPath: frozen.manifest.repo.localPath, capabilities: capabilityResult, ...runnerScanResult, ...(frozen.executionContract ? { executionContract: frozen.executionContract } : {}), ...(tddPreflight === undefined ? {} : { tddPreflight }), ...(capabilityNotice ? { capabilityNotice } : {}), ...swarmNext(exec) };
                    }
                    if (!isWikiError(restored.error))
                        throw restored.error;
                    // KB 不可达 → 落临时目录兜底（不覆盖原页），回调仍回填内存
                    kbFailure = restored;
                }
                const slug = buildChecklistSlug(frozen.requirementName ?? frozen.spec.problem);
                const contentKey = canonicalDigest(body);
                const pagePath = local
                    ? `${checklistPrefix}${namedLocalDestination ?? `${slug}-${contentKey}.md`}`
                    : `${pagePrefix}${buildRepoSlug(frozen.manifest.repo.localPath)}/checklists/${destinationName ?? `${slug}-${contentKey}.md`}`;
                const writeNewPage = async () => {
                    if (typeof deps.wiki.read === 'function') {
                        let existing;
                        try {
                            existing = await readDestination(pagePath);
                        }
                        catch (error) {
                            if (isWikiError(error))
                                throw error;
                            const absent = local ? error instanceof LocalKbPageNotFoundError && error.pagePath === pagePath
                                : error instanceof Error && 'status' in error && error.status === 404 && 'code' in error && (error.code === 'kb-rejected' || error.code === 'kb-unreachable');
                            if (!absent)
                                throw new Error('[draft-write-uncertain] Cannot verify checklist destination', { cause: error });
                        }
                        if (existing !== undefined) {
                            if (canonicalDigest(existing) !== contentKey)
                                throw new Error('[draft-write-conflict] Checklist destination contains different content');
                            return;
                        }
                    }
                    throwIfAborted(exec?.signal);
                    try {
                        await deps.wiki.write(pagePath, body, exec?.signal);
                    }
                    catch (error) {
                        if (typeof deps.wiki.read === 'function' && await readDestination(pagePath).catch(() => undefined) === body)
                            return;
                        throw error;
                    }
                    if (typeof deps.wiki.read === 'function') {
                        const page = await deps.wiki.read(pagePath);
                        if (!page || page.path !== pagePath || typeof page.rawMd !== 'string' || canonicalDigest(page.rawMd) !== contentKey) {
                            throw new Error('[draft-write-uncertain] Checklist write could not be read-back verified');
                        }
                    }
                };
                const written = await withPlanningChecklistWrite(pagePath, () => writeKbWithRetry(writeNewPage));
                if (written.ok) {
                    await recordSaved(pagePath);
                    hardMcpDependenciesBySession.set(deps.planningCacheKey?.(exec) ?? session, [...(frozen.hardMcpDependencies ?? [])]);
                    deps.onChecklistSaved?.({ ref: pagePath, source: 'kb', checklist: frozen }, exec);
                    return { ok: true, ref: pagePath, source: 'kb', kbBackend: local ? 'local' : 'remote', repoPath: frozen.manifest.repo.localPath, capabilities: capabilityResult, ...runnerScanResult, ...(frozen.executionContract ? { executionContract: frozen.executionContract } : {}), ...(tddPreflight === undefined ? {} : { tddPreflight }), ...(capabilityNotice ? { capabilityNotice } : {}), ...swarmNext(exec) };
                }
                // A conflicting or unverified destination must be reconciled before using another store.
                if (!isWikiError(written.error))
                    throw written.error;
                const remoteKbFailure = written;
                let localWritten;
                let localPagePath;
                if (!local && deps.localWiki && deps.localWikiAvailable?.() !== false) {
                    const localDestination = `${LOCAL_CHECKLIST_PREFIX}${buildRepoSlug(frozen.manifest.repo.localPath)}/${destinationName ?? `${slug}-${contentKey}.md`}`;
                    localPagePath = localDestination;
                    const writeLocalPage = async () => {
                        const existing = await deps.localWiki.read(localDestination).catch(() => undefined);
                        if (existing?.rawMd === body)
                            return;
                        if (existing?.rawMd)
                            throw new Error('[draft-write-conflict] Local checklist destination contains different content');
                        await deps.localWiki.write(localDestination, body, exec?.signal);
                        const readback = await deps.localWiki.read(localDestination);
                        if (readback.path !== localDestination || readback.rawMd !== body) {
                            throw new Error('[draft-write-uncertain] Local checklist readback did not match');
                        }
                    };
                    localWritten = await withPlanningChecklistWrite(localDestination, () => writeKbWithRetry(writeLocalPage));
                }
                if (localWritten?.ok && localPagePath) {
                    await recordSaved(localPagePath);
                    hardMcpDependenciesBySession.set(deps.planningCacheKey?.(exec) ?? session, [...(frozen.hardMcpDependencies ?? [])]);
                    deps.onChecklistSaved?.({ ref: localPagePath, source: 'kb', checklist: frozen }, exec);
                    return {
                        ok: true, ref: localPagePath, source: 'kb', kbBackend: 'local', remotePending: true,
                        fallbackReason: describeKbError(remoteKbFailure.error).message,
                        repoPath: frozen.manifest.repo.localPath, capabilities: capabilityResult,
                        ...runnerScanResult, ...(frozen.executionContract ? { executionContract: frozen.executionContract } : {}),
                        ...(tddPreflight === undefined ? {} : { tddPreflight }), ...(capabilityNotice ? { capabilityNotice } : {}), ...swarmNext(exec),
                    };
                }
                kbFailure = !localWritten || localWritten.ok ? remoteKbFailure : localWritten;
                if (!isWikiError(kbFailure.error))
                    throw kbFailure.error;
                // KB 不可达 → 临时目录兜底；kbWriteFailed 必须显式回传，禁止静默降级
                const localPath = join(deps.tempDir(), `${session}-${contentKey}.md`);
                const { writeFileSync, mkdirSync } = await import('node:fs');
                try {
                    mkdirSync(deps.tempDir(), { recursive: true, mode: 0o700 });
                    if (await readDestination(localPath) === undefined)
                        writeFileSync(localPath, body, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
                    if (await readDestination(localPath) !== body)
                        throw new Error('[draft-write-conflict] Temporary destination contains different content');
                }
                catch (error) {
                    if (await readDestination(localPath).catch(() => undefined) !== body) {
                        return { ok: false, reason: 'draft-storage-unavailable', kbError: describeKbError(kbFailure.error),
                            tempError: describeKbError(error), nextStep: '保留当前对话中的草稿，恢复存储后重试。' };
                    }
                }
                await recordSaved(localPath);
                hardMcpDependenciesBySession.set(deps.planningCacheKey?.(exec) ?? session, [...(frozen.hardMcpDependencies ?? [])]);
                deps.onChecklistSaved?.({ ref: localPath, source: 'temp', checklist: frozen }, exec);
                return {
                    ok: true,
                    ref: localPath,
                    source: 'temp',
                    kbBackend: 'temp',
                    repoPath: frozen.manifest.repo.localPath,
                    capabilities: capabilityResult,
                    ...runnerScanResult,
                    ...(frozen.executionContract ? { executionContract: frozen.executionContract } : {}),
                    ...(tddPreflight === undefined ? {} : { tddPreflight }),
                    ...(capabilityNotice ? { capabilityNotice } : {}),
                    kbWriteFailed: true,
                    kbError: describeKbError(kbFailure.error),
                    attempts: kbFailure.attempts,
                    ...swarmNext(exec),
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
                const repo = deps.resolveWorkspaceDir?.(exec) ?? null;
                if (!repo) {
                    throw new Error(`[workspace-missing] planning_capability_install 需要活跃规划会话的工作区（当前未捕获 workspaceDir）。请先执行 ${deps.prefixRoutes.plan} 捕获工作区后再试。`);
                }
                const hardMcpDependencies = hardMcpDependenciesBySession.get(deps.planningCacheKey?.(exec) ?? session) ?? deps.hardMcpDependencies ?? [];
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
            name: 'planning_learning_save',
            description: 'Save a distilled learning (experience) to the knowledge base. Remote KB: scope=chain → projects/<repoSlug>/<chainId>/learnings/ (requirement-level); scope=project → projects/<repoSlug>/learnings/ (repo-level). repoSlug is derived from the approved primary repository; both scopes require chain.workspaceDir. Local KB: both scopes → wiki/synthesis/learnings/<chainId|repoSlug>/. Returns ref. Soft-fails {ok:false,reason:"kb-unreachable"} when KB is unreachable (no temp fallback).',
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
                        prefix = `${LOCAL_LEARNING_BASE}${chainRepoSlug(state, args.chainId, chain.workspaceDir)}/`;
                    }
                }
                else {
                    // remote：两 scope 均要求 chain.workspaceDir，统一挂 projects/<repoSlug>/
                    if (!chain.workspaceDir)
                        throw new Error('learning save requires chain.workspaceDir (target repo) — chain has none');
                    const wsRoot = `${pagePrefix}${chainRepoSlug(state, args.chainId, chain.workspaceDir)}/`;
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
                const repoTarget = local ? null : resolvePlanningRepoTarget(deps.resolveWorkspaceDir?.(exec) ?? null, deps.resolvePrimaryRepoDir?.(exec));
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
                                guidance: 'KB page was not read. Do not cite this page as read evidence. Check the original pagePath and report any remaining evidence gap before saving.',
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
