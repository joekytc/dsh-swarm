// src/tools/planning-tools.ts
import { defineTool } from '@deepseek-ai/dsh-tools';
import {} from '@deepseek-ai/dsh-util-values';
import { validatePlanningChecklist, formatChecklistBody, routePrdPlatform, slicePrdMarkdown } from '../domain/planning-checklist.js';
import { validatePrefetchManifest } from '../domain/prefetch-manifest.js';
import { buildChecklistSlug, KB_PAGE_NAMESPACES_HINT, LOCAL_CHECKLIST_PREFIX, LOCAL_SOURCE_DOCS_PREFIX, LOCAL_LEARNING_BASE, assertAllowedWikiPagePath, assertLocalKbPagePath } from '../wiki/page-path.js';
import { validateLearning, formatLearningBody, buildRepoSlug, countLearningSignals } from '../domain/memory.js';
const isWikiError = (e) => e instanceof Error && e.code === 'kb-unreachable';
/** 主 agent 规划期工具：需求澄清清单落库（KB 优先/临时目录兜底）+ 只读仓库预取（子代理）。 */
export function buildPlanningTools(deps) {
    const local = deps.kbMode === 'local';
    // checklist 前缀双模式：remote → projects/<repoSlug>/checklists/（repoSlug 段在 pagePath 拼接）；
    // local → wiki/queries/checklists/（local 时 LocalWikiClient.write 仅接受 wiki/** 相对路径，projects/ 会被 kb-rejected）
    const pagePrefix = deps.pagePrefix ?? 'projects/';
    const checklistPrefix = local ? LOCAL_CHECKLIST_PREFIX : pagePrefix;
    const session = deps.ownerSessionId ?? 'session_main';
    const SWARM_NEXT_STEP = '向用户征求确认；仅当用户回复含明确肯定语义（确认/开干/开跑/开始/go 等）才调 kanban_route{intent:\'openspec\'} 建链；模糊、岔开话题、只提修改意见 = 未确认，继续澄清。禁止未确认建链。';
    const swarmNext = () => (deps.flowMode?.() === 'swarm' ? { nextStep: SWARM_NEXT_STEP } : {});
    return [
        defineTool({
            name: 'planning_checklist_save',
            description: 'Save the converged requirement-clarification checklist (structured schema) to KB, falling back to a temp dir if KB is unreachable. Returns ref/path + authoritative repo path. restoreRef (optional) = existing KB page path to overwrite in place (recovery path when in-memory context was lost); omit for first-time save (creates a new timestamped page).',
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
                const errors = validatePlanningChecklist(args.checklist);
                if (errors.length > 0)
                    throw new Error('invalid planning checklist: ' + errors.join('; '));
                const checklist = args.checklist;
                const wsDir = deps.resolveWorkspaceDir?.() ?? null;
                if (wsDir && checklist.manifest.repo.localPath !== wsDir) {
                    throw new Error(`[workspace-mismatch] 清单 manifest.repo.localPath (${checklist.manifest.repo.localPath}) 与当前工作区 (${wsDir}) 不一致。请在目标仓库工作区内重新执行 ${deps.prefixRoutes.plan} 重新澄清落库（不可跳过）。`);
                }
                const body = formatChecklistBody(checklist);
                // 恢复路径（内存丢失后重建）：传 restoreRef 则覆盖原页，不产生重复页
                if (args.restoreRef && args.restoreRef.startsWith(checklistPrefix)) {
                    try {
                        await deps.wiki.write(args.restoreRef, body);
                        deps.onChecklistSaved?.({ ref: args.restoreRef, source: 'kb', checklist });
                        return { ok: true, ref: args.restoreRef, source: 'kb', repoPath: checklist.manifest.repo.localPath, ...swarmNext() };
                    }
                    catch (err) {
                        if (!isWikiError(err))
                            throw err;
                        // KB 不可达 → 落临时目录兜底（不覆盖原页），回调仍回填内存
                    }
                }
                const slug = buildChecklistSlug(checklist.requirementName ?? checklist.spec.problem);
                const pagePath = local
                    ? `${checklistPrefix}${slug}-${Date.now().toString(36)}.md`
                    : `${pagePrefix}${buildRepoSlug(checklist.manifest.repo.localPath)}/checklists/${slug}-${Date.now().toString(36)}.md`;
                try {
                    await deps.wiki.write(pagePath, body);
                    deps.onChecklistSaved?.({ ref: pagePath, source: 'kb', checklist });
                    return { ok: true, ref: pagePath, source: 'kb', repoPath: checklist.manifest.repo.localPath, ...swarmNext() };
                }
                catch (err) {
                    if (!isWikiError(err))
                        throw err;
                    // KB 不可达 → 临时目录兜底
                    const local = `${deps.tempDir()}/${session}-${Date.now().toString(36)}.md`;
                    const { writeFileSync, mkdirSync } = await import('node:fs');
                    mkdirSync(deps.tempDir(), { recursive: true });
                    writeFileSync(local, body, 'utf8');
                    deps.onChecklistSaved?.({ ref: local, source: 'temp', checklist });
                    return { ok: true, ref: local, source: 'temp', repoPath: checklist.manifest.repo.localPath, ...swarmNext() };
                }
            },
        }),
        defineTool({
            name: 'planning_prefetch',
            description: 'Dispatch a READ-ONLY sub-agent to gather repo/material/KB facts for requirement clarification. Returns a structured PrefetchManifest (repo.localPath + files baseline). Never modifies the repo.',
            parameters: {
                scope: { type: 'string', required: true, description: 'What to prefetch (e.g. the target feature area, existing tab implementation, enums)' },
                repoPath: { type: 'string', description: 'Target repo absolute path (if known); sub-agent confirms it' },
            },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = deps.getCaller(exec);
                if (caller.actor !== 'human')
                    throw new Error('permission denied: planning_prefetch');
                const prompt = [
                    '# 只读仓库预取（planning_prefetch）',
                    `scope: ${args.scope}`,
                    `目标仓库路径: ${args.repoPath ?? '(未指定，需你确认绝对路径)'}`,
                    '规则：只读采集仓库事实（本地路径/远端 URL/当前分支/未提交改动/目标文件基线），禁止 git 写操作、禁止修改任何文件。',
                    '输出：仅输出一个 JSON 对象（无前后缀文字），形如 {"repo":{"localPath":"<绝对路径>","remoteUrl":"<可选>","branch":"<可选>","dirtyFiles":[]},"files":[{"path":"<相对路径>","expected":"exists|absent|content-hash","note":"<可选>"}]}',
                ].join('\n');
                // 官方子代理缝要求 parent（血缘/模型继承/工作目录源）+ signal（取消通道），
                // 均由 agent loop 注入的 ToolRunContext 透传；测试直调无 exec → undefined（stub 不依赖）
                const output = deps.spawnPrefetch
                    ? await deps.spawnPrefetch(prompt, args.repoPath ?? '', exec?.agent, exec?.signal)
                    : (() => { throw new Error('planning_prefetch: spawnPrefetch not wired — main-session-tools 必须注入只读预取子代理'); })();
                const manifest = parseManifestOutput(output);
                return { ok: true, manifest };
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
            description: 'Recall KB memory for planning. path mode: read a full page truncated to 8000 chars. path mode whitelist: remote = ' + KB_PAGE_NAMESPACES_HINT + '; local = any wiki/** relative path inside the local KB root. query mode: full-text search returning top 5 {path,title,score}. Returns {ok:false,reason:"kb-unreachable"} on KB failure; {ok:false,reason:"disabled"} when memory is disabled.',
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
                if (hasPath) {
                    // path 白名单按 KB 双模式分支：remote → projects/** 命名空间；local → wiki/**（
                    // local 的 checklist/learning 全落 wiki/ 前缀，用 projects/ 白名单会把 local 读腿全拒）
                    if (local)
                        assertLocalKbPagePath(args.path);
                    else
                        assertAllowedWikiPagePath(args.path);
                    try {
                        const d = await deps.wiki.read(args.path);
                        const content = d.rawMd.length > 8000 ? d.rawMd.slice(0, 8000) + '…' : d.rawMd;
                        return { ok: true, path: args.path, content };
                    }
                    catch (err) {
                        if (isWikiError(err))
                            return { ok: false, reason: 'kb-unreachable' };
                        throw err;
                    }
                }
                try {
                    const results = (await deps.wiki.search(args.query)).slice(0, 5).map((r) => ({ path: r.path, title: r.title, score: r.score }));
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
function parseManifestOutput(output) {
    const text = output.trim();
    const jsonText = text.startsWith('{') ? text : text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
    let raw;
    try {
        raw = JSON.parse(jsonText);
    }
    catch {
        throw new Error('planning_prefetch: sub-agent did not return valid JSON manifest');
    }
    const errors = validatePrefetchManifest(raw);
    if (errors.length > 0)
        throw new Error('planning_prefetch: invalid manifest from sub-agent: ' + errors.join('; '));
    return raw;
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
