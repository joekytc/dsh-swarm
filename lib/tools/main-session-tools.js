import { PlanningPolicyApprovalContinuationStore } from '../services/tdd-plan-confirmation.js';
import { resolveCaller } from './tool-caller.js';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { clearToolCallSession, guardToolDefinition } from './tool-call-guard.js';
import {} from '@deepseek-ai/dsh-util-values';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { KanbanProvider } from '../services/kanban-provider.js';
import { preflightTddPlan } from '../services/tdd-plan-preflight.js';
import { buildKanbanTools } from './kanban-tools.js';
import { buildSpecCardTools } from './spec-card-tools.js';
import { buildPlanningTools, planningSessionPrincipal } from './planning-tools.js';
import { createPrefetchCacheState } from './prefetch-cache.js';
import { handlePlanRoute, handleOpenspecRoute, handleLearningRoute, parsePrefix } from '../routes/prefix-router.js';
import { sendChainReport, createSender, parseSendRequest, resolveReportChainId, DSH_IM_MISSING_PREFIX, DSH_IM_MISSING_GUIDANCE } from '../services/im-delivery.js';
import { recallMemoryIndex, searchChecklists } from '../wiki/memory-recall.js';
import { buildPlanningGuidance } from '../routes/planning-driver.js';
import { detectDefaultBranch } from '../dispatcher/git-default-branch.js';
import { attachSessionToWorkspace, resolveOrCreateWorkspace } from '../dispatcher/workspace-attach.js';
import { resolvePlanningRepoTarget } from '../domain/planning-repo-target.js';
import { acceptanceIssuesActionDigest, acceptancePassActionDigest } from '../domain/human-acceptance.js';
import { sessionPresetOf } from '../dispatcher/session-preset.js';
import { PREFETCH_MANIFEST_SCHEMA } from '../domain/prefetch-manifest.js';
import { checklistIdentityOf, checklistMatchesRequest, parseChecklistJson } from '../domain/planning-checklist.js';
import { WikiVaultClient } from '../wiki/wiki-vault-client.js';
import { canonicalDigest } from '../domain/execution-contract.js';
import { createContractRecovery } from '../services/contract-recovery.js';
import { createContractRecoveryPorts } from '../services/contract-recovery-ports.js';
import { LocalWikiClient } from '../wiki/local-kb-client.js';
import { ensureLocalKbRoot } from '../wiki/local-kb.js';
import { LOCAL_CHECKLIST_PREFIX } from '../wiki/page-path.js';
import { canRegisterPrdCollectParent, isPrefetchChild, registerPrefetchChild, registerPrefetchParent, restrictPrefetchTools, unregisterPrefetchChild, unregisterPrefetchParent, registerPrdCollectChild, registerPrdCollectParent, registerPrdCollectToolScope, unregisterPrdCollectChild, unregisterPrdCollectParent } from '../roles/toolsets.js';
import { runtimeControlFor } from '../services/runtime-control.js';
import { RuntimeUserInputEvidence } from '../services/runtime-user-input.js';
export const planningBySession = new Map();
export const KANBAN_HANDOFF_RULE = (routes, opts) => {
    const confirmLine = opts?.swarm
        ? `- 澄清期：用户给了 PRD/需求文档链接 → 先 planning_prd_collect 逐条采集（blocked 即停，按返回 guidance 转告用户解决后重采，禁猜禁跳）→ planning_prefetch（只读子代理）采集仓库事实 → （绿地：目标目录无 .git → 清单声明 greenfield:true）→ 逐问用户收敛 → planning_checklist_save 存需求澄清清单（每条问答完整决策正文，禁缩写），每条决策可追溯（问答/源码/文档位置至少其一，冲突值标【已调整】/【已确认】）。
- 确认闸：清单落库后向用户征求确认；仅当用户回复包含明确肯定语义（确认/开干/开跑/开始/go 等）才调 kanban_route{intent:'openspec'} 建链；模糊、岔开话题、只提修改意见 = 未确认，继续澄清。禁止未确认建链。`
        : `- 澄清期：用户给了 PRD/需求文档链接 → 先 planning_prd_collect 逐条采集（blocked 即停，按返回 guidance 转告用户解决后重采，禁猜禁跳）→ planning_prefetch（只读子代理）采集仓库事实 → （绿地：目标目录无 .git → 清单声明 greenfield:true）→ 逐问用户收敛 → 调 planning_checklist_save 存需求澄清清单（每条问答完整决策正文，禁缩写），每条决策可追溯（问答/源码/文档位置至少其一，冲突值标【已调整】/【已确认】）→ 提醒用户 ${routes.openspec} 确认。`;
    const nextLine = opts?.swarm
        ? `- 能力确认：planning_checklist_save 会冻结能力快照并返回安装/降级动作——逐项展示给用户，安装必须显式同意（planning_capability_install confirm=true），降级需说明；开干后不再探测/安装/提问。
- 用户确认后你调 kanban_route{intent:'openspec'}；链路进入 executing，V 自动串行建卡 p→(pt)→w2→d→dt→w3；你不要自己执行。`
        : `- 能力确认：planning_checklist_save 会冻结能力快照并返回安装/降级动作——逐项展示给用户，安装必须显式同意（planning_capability_install confirm=true），降级需说明；${routes.openspec} 后不再探测/安装/提问。
- ${routes.openspec} 后链路进入 executing，V 自动串行建卡 p→(pt)→w2→d→dt→w3；你不要自己执行。`;
    return `
## 主 agent 铁律（看板工作流 v2）
- 你是计划者：只做需求澄清（grill-me）与最终收尾汇报；绝不执行任务本身。
- 最高护栏：只读仓库——禁止 git 操作、禁止 write/edit 任何仓库源码；只允许写 KB（planning_checklist_save）与临时目录兜底。
${confirmLine}
- TDD 澄清预检：planning_checklist_save 会先只读核对目标仓库基线。若 unavailable 与仓库已有 runner 冲突，或 existingRunner 的 source 无法核实，先把证据、最小命令/测试范围、依赖与启动影响讲给用户，取得轻确认后再改清单并保存；不得原样重试。无可复用 runner 时，按项目语言/框架给出主流最小方案，并在 /openspec 前让用户确认新增依赖与启动影响。
- 运行中 TDD 计划冲突：先用 spec_card_view 和 spec_card_tdd_preflight 核对候选修订，把旧/新命令、测试范围、依赖与启动影响交给用户确认。只有收到明确确认后，才调 spec_card_amend_tdd_plan 追加审计版本；如任务因 TDD 计划冲突或 TDD 闸预算耗尽而阻塞，可同时传 resumeTaskId 解锁。禁止用 HTTP action 直接改计划。
${nextLine}
- 用 kanban_show / kanban_list / spec_card_view 观察进度，链完成后向用户汇报产物链接与轨迹入口。
- 经验沉淀：链路完成后，用户可发 ${routes.learning}（或 ${routes.learning} <chainId>）沉淀本链经验；主 agent 消化机械证据包后调 planning_learning_save 入库。
- 叙述铁律：回复中的链号/卡号（ch_/sc_/t_ 编号）只能逐字复制自工具结果；建链成败以工具结果字段为准，禁止编造或沿用旧对话里的编号。
`;
};
/** 防线③：/openspec: 成功后的逐链确定性叙述规则（2026-09-04 mtmgp81q：模型口播 ch_1_mtjrhkrf
 *  与工具结果 ch_1_mtmgp81q 脱节）。逐字引用锚点 + firstCard 成败结论；整包缓存回放仍可能
 *  绕过 prompt 层——最终防线是链级看门狗（防线①）。 */
export function buildOpenspecNarrationRule(r) {
    const firstCardLine = !r.firstCard
        ? '- 首卡结果未采集（旧返回体）。汇报前先调 kanban_show 复核链状态，以 kanban_show 复核后再汇报，禁止臆断建卡成功。'
        : 'pending' in r.firstCard
            ? `- 首卡尚未创建（等待超时，看门狗接管）。回复必须写明「首卡尚未创建，看门狗接管」，禁止声称建卡成功。`
            : `- 首卡已创建：taskId=${r.firstCard.taskId}（status=${r.firstCard.status}）。回复必须写明「首卡已创建」。`;
    return [
        '## 本次建链结果（回复必须逐字引用，禁止改写编号）',
        `- chainId=${r.chainId}`,
        `- specCardId=${r.specCardId}`,
        firstCardLine,
        '- 铁律：回复中的 ch_/sc_/t_ 编号只能逐字复制自本结果；禁止出现本结果之外的任何编号；禁止声称与本结果矛盾的建卡状态。',
    ].join('\n');
}
// 清单获取只有两条路：内存（路由1）> KB 候选页（路由2，LLM 读页重建）。禁止编造其他原因
// （"先重试 / 查服务进程是否重启"类诊断是噪声：内存丢失唯一成因是插件重启，重启后按两条路恢复即可）。
const RECOVERY_KB_GUIDANCE = (routes, candidates) => `
插件内存中的需求澄清清单已丢失（插件进程重启所致，属预期情况，按两条获取路由恢复即可，勿猜测其他原因）。
知识库中检索到候选清单页：
${candidates.map((c) => '- ' + c).join('\n')}
恢复步骤（严格顺序）：
1. 读取候选页内容，对照当前需求判定哪一页是本次需求的需求澄清清单（页首行标题为「# 【需求】<需求名>」）；
2. 若页尾含 <!-- dsh-swarm:checklist-json ... --> 机读段：不要手动重建、不要调 planning_checklist_save——直接提示用户重新发送 ${routes.openspec}（路由会自动机读恢复并当场建链，LLM 零参与）；
3. 仅 legacy 页（无机读段）才执行本步：消化该页内容，重建结构化 PlanningChecklist（spec 六段 + manifest + clarifications + doubts + risks（风险点，若有），requirementName 取页标题中【需求】后的名称；恢复重建时 clarifications 允许登记单条无澄清说明，如 {"q": "本轮无澄清（恢复重建）", "a": "<来源页或原因>"}，其余场景 clarifications 禁止为空）；重建时旧页若无来源信息，sources 录 [{type:'其他', url:'', note:'恢复重建，原页无来源'}]；无 PRD 采集记录则 prdCollection 录 []；
4. legacy 页重建后调 planning_checklist_save(checklist, restoreRef=<该候选页路径>) 回存（覆盖原页，勿产生重复页），成功后提示用户重新发送 ${routes.openspec} 确认。
禁止：跳过恢复直接建链建卡；猜测清单内容；把恢复失败归因于"重试/进程检查"之外的任何原因。
`;
const RECOVERY_NONE_GUIDANCE = (routes) => `
两条获取路由均无本需求的需求澄清清单（内存为空，知识库亦无匹配页）。
处理步骤（严格顺序）：
1. 消化当前对话上下文，判断需求澄清（grill-me 逐问收敛 + planning_prefetch 仓库事实）是否已完成但漏了保存动作；
2. 若已完成澄清——立即调 planning_checklist_save 保存清单；若尚未完成——先完成澄清（缺仓库事实则先 planning_prefetch），再保存；重建时旧页若无来源信息，sources 录 [{type:'其他', url:'', note:'恢复重建，原页无来源'}]；无 PRD 采集记录则 prdCollection 录 []；
3. 保存成功后提示用户重新发送 ${routes.openspec} 确认。
禁止：在清单落库前建链建卡；编造"先重试 / 查服务进程是否重启"之类与清单无关的诊断。
`;
const RECOVERY_AMBIGUOUS_GUIDANCE = (routes, candidates) => `
需求澄清清单无法按需求身份唯一确定。
仓库与当前请求仍需在下列候选中选择：
${candidates.map(candidate => '- ' + candidate).join('\n')}
请用户明确选择清单 ref 后重新执行 ${routes.openspec}；禁止取第一个可解析清单或猜测分支。
`;
const RECOVERY_CONFIRMATION_CONFLICT_GUIDANCE = (routes, candidates) => `
需求澄清清单的专属用户确认记录相互冲突。
冲突候选：
${candidates.map(candidate => '- ' + candidate).join('\n')}
系统未创建链、规格卡或任务。请用户澄清需求身份并修正清单确认记录后重新执行 ${routes.openspec}。
`;
const REQUIREMENT_CONFIRMATION_RULE = `
## 需求身份确认记录
每份需求澄清清单必须在 clarifications[] 中保留至少一条专属身份记录。记录仍须包含完整 q/a，并增加：
{"requirementConfirmation":{"version":1,"type":"requirement-confirmation","decision":"confirmed","requirementName":"<与清单 requirementName 完全相同的需求名>"}}
requirementName 只做 NFKC、首尾空白和内部连续空白规范化后的大小写精确比较；禁止子串、问题文本或来源备注代替该字段。null requirementName 清单也必须写入该记录，且同一请求只能有一个 confirmed 决策；confirmed 与 rejected 同时出现视为冲突并 fail-closed。
投影规则：requirementConfirmation 是需求身份的权威记录；q/a 只补充完整决策正文，必须与其 decision/requirementName 一致。二者冲突时以 requirementConfirmation 的校验结果为准并拒绝建链；不得用 q、a 或来源备注补造、替换或抵消 typed confirmation。建链只接受该记录的 decision=confirmed。
`;
const ambiguousRecovery = (routes, candidates) => ({
    kind: 'openspec', approved: false, reason: 'checklist-ambiguous',
    recovery: 'kb', checklistCandidates: candidates,
    guidance: RECOVERY_AMBIGUOUS_GUIDANCE(routes, candidates),
});
const confirmationConflictRecovery = (routes, candidates) => ({
    kind: 'openspec', approved: false, reason: 'checklist-confirmation-conflict',
    recovery: 'kb', checklistCandidates: candidates,
    guidance: RECOVERY_CONFIRMATION_CONFLICT_GUIDANCE(routes, candidates),
});
/** 预取子代理挂载的组合：复用宿主内置 standard（bash + fs + fs-search）。
 *  不新增自有 preset（会出现在新对话选择器里）；不挂 kanban-w（W 是知识官角色，
 *  persona 带 cwd 等宿主模板变量，子会话只注册 provider/model，挂载会抛 unknown prompt variable）。
 *  工具面由 agent.ctx.tools.restrict({ allow }) 在子代理 scope 层裁剪（见 registerPrefetchToolScope）；
 *  structured_output 由委托运行时注册在子代理自有层，不受 restrict 过滤。
 *  多出的工具仍由全局 guard 硬拦；本组合只提供工具供给，不承担身份。 */
export const PREFETCH_PRESET = 'standard';
/** 预取子代理任务说明。本机 runtime 的 SubagentStartRequest 无 persona 字段/能力，
 *  故作为 prompt 首段注入（而非系统提示词 section）；工具面与写边界由全局 guard 承担。 */
export const PREFETCH_PERSONA = `# Repository fact prefetch

You are a read-only repository fact-collection subagent for a planning session: observe the repository and report what is actually there, with verbatim evidence.
For document tasks, inspect repository documents only. This child gathers repository evidence and does not search the global knowledge base.

## Search priority
Work down this order and widen only when the narrower step found nothing. Stop at the first step that answers the fact.
1. Precise location: glob to narrow the directory, then grep with path/include. Locate the file first, then read the matching lines to obtain file:line.
2. Similar implementations: grep for the same shape (hook name, props name, API constant, sibling component) to surface the repository's existing pattern.
3. Call chain: grep import and call sites; use read-only git log for history. If a chain cannot be confirmed, say so in the conclusion — never guess.
4. Broad match: only after steps 1-3 found nothing. Always bound it with path/include and exclude dist/, .history/, node_modules/.
5. Read context: only when a located chunk lacks surrounding context. Use offset/limit for the slice; do not read whole large files.

## Output volume
- Prefer the file list first, then the lines. Never start with a repo-wide grep -rn.
- Bound every result yourself: head -n / sed -n ranges, one concern per command.
- A tool rejection is not evidence. Retry only when the returned error identifies a specific argument or format correction, and make at most one correction attempt; never repeat an unchanged call or switch to an unapproved tool/channel. For provider, permission, login, 404 or source-trust failures, stop and report the exact category and next action to the parent.

## Tools
- Use read, glob, grep and read-only shell queries (git status/log/show/branch/remote/show-ref/for-each-ref, ls, rg).
- Use working_directory when the repository root must be confirmed.
- Knowledge-base facts: Do not use unscoped KB search or read tools, including wiki_search and wiki_read. The parent planning session is the only phase-0 caller for KB evidence recall and uses scoped planning_memory_recall. If KB evidence is needed, report that need to the parent.
- This session runs under a read-only guard. The guard is the hard boundary: operations that would modify the repository, escape the read-only surface, or delegate are rejected by the system.
- No OS-level sandbox is claimed. Do not assert isolation you cannot verify.

## Facts
- Observed facts only. Never invent paths, branches, remote URLs or files.
- Report the repository root as an absolute path; report every other path relative to it.
- For each requested file report its state as exists | absent | content-hash.
- For every explicit requested fact, return exactly one findings[] entry: repeat its question text (trim/collapse whitespace only), state the verified conclusion, and include evidence (path, lines, verbatim excerpt). If bounded read-only inspection cannot verify it, say so in conclusion and keep evidence empty; never omit a requested fact, paraphrase it, claim absence from a tool failure, or cite a path you did not read.

## Output
Return the prefetch manifest through the structured result. No prose, no markdown fences.`;
/** 发起会话 id（子会话 header.parentSession 的来源）：header.id 优先，兼容 session.id。 */
function parentSessionIdOf(agent) {
    const session = agent?.session;
    const id = session?.header?.id ?? session?.id;
    return typeof id === 'string' && id !== '' ? id : undefined;
}
function awaitWithAbort(operation, signal) {
    const pending = Promise.resolve(operation);
    return new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => signal.removeEventListener('abort', onAbort);
        const onAbort = () => {
            if (settled)
                return;
            settled = true;
            cleanup();
            const reason = signal.reason;
            reject(reason instanceof Error && reason.message !== 'This operation was aborted' ? reason : new Error('caller cancelled'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        pending.then((value) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            resolve(value);
        }, (error) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            reject(error);
        });
        if (signal.aborted)
            onAbort();
    });
}
export function buildSpawnPrefetch(ctx) {
    return async (prompt, workspaceDir, parentAgent, signal) => {
        if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) {
            throw new Error('planning_prefetch: [workspace-missing] captured workspace is required; refusing to fall back to process.cwd()');
        }
        if (!parentAgent)
            throw new Error('planning_prefetch: missing parent agent — 工具运行时未注入 exec.agent');
        const subagents = ctx.get('subagents');
        if (!subagents)
            throw new Error('planning_prefetch: subagents service unavailable — load the DSH subagent runtime');
        const activationApi = typeof subagents.startActivation === 'function';
        let provider;
        if (activationApi) {
            if (typeof subagents.getProvider !== 'function') {
                throw new Error('planning_prefetch: incompatible subagents API — startActivation requires public getProvider for capability preflight');
            }
            provider = subagents.getProvider('spawn');
            if (!provider)
                throw new Error('planning_prefetch: provider "spawn" unavailable — register the DSH spawn provider');
            for (const capability of ['agentPreset', 'outputSchema', 'depthLimit']) {
                if (provider.capabilities?.[capability] !== true) {
                    throw new Error(`planning_prefetch: provider "spawn" missing capability: ${capability} — the prefetch child needs its own read-only tool surface, schema output and depth limit`);
                }
            }
        }
        else if (typeof subagents.start !== 'function') {
            throw new Error('planning_prefetch: incompatible subagents API — require startActivation or the supported legacy start(name, request)');
        }
        // 子代理挂载宿主内置 standard（步骤 4 预检已保证 provider 支持 agentPreset）；工具供给来自宿主组合，
        // 只读写边界由运行时登记身份的全局 guard 承担，登记锚缺失即无边界 → fail-loud。
        const parentSessionId = parentSessionIdOf(parentAgent);
        if (!parentSessionId)
            throw new Error('planning_prefetch: parent session id unavailable — the read-only guard needs a session anchor');
        const cwd = workspaceDir;
        const callerSignal = signal ?? new AbortController().signal;
        const request = {
            // 子代理自己挂载 preset，不再继承父组合；persona 说明在此拼进 prompt（本机 runtime 无 persona 字段）。
            prompt: [{ type: 'text', text: `${PREFETCH_PERSONA}\n\n${prompt}` }],
            parent: parentAgent, cwd,
            maxDepth: 1, outputSchema: PREFETCH_MANIFEST_SCHEMA,
            ...(activationApi ? { agentPreset: PREFETCH_PRESET } : {}),
        };
        let run;
        // 发起会话先登记，兜住「子会话已发布 → childId 登记」之间的窗口；childId 落地即撤销，
        // 否则整段运行期会把同会话其他子代理（如并行 PRD 采集）一并锁成只读。
        registerPrefetchParent(parentSessionId);
        try {
            if (activationApi) {
                run = await subagents.startActivation({ provider: 'spawn', label: 'prefetch', request, signal: callerSignal, delivery: 'caller' });
            }
            else {
                const legacy = await subagents.start('spawn', { ...request, label: 'prefetch', signal: callerSignal });
                run = { childId: legacy.id, result: legacy.result, dispose: () => legacy.dispose() };
            }
            registerPrefetchChild(run.childId);
        }
        catch (err) {
            throw new Error(`planning_prefetch: ${activationApi ? 'activation' : 'legacy subagent'} start failed: ${String(err)}`);
        }
        finally {
            unregisterPrefetchParent(parentSessionId);
        }
        // Activation signal owns admission; explicit disposal also cancels an already published child.
        let disposal;
        const dispose = () => disposal ??= Promise.resolve().then(() => run.dispose());
        const cancel = () => { void dispose().catch(() => undefined); };
        callerSignal.addEventListener('abort', cancel, { once: true });
        if (callerSignal.aborted)
            cancel();
        let operationFailed = false;
        let operationError;
        try {
            await attachSessionToWorkspace(ctx, run.childId, cwd, 'prefetch');
            const result = await run.result;
            if (result.stopReason !== 'completed') {
                const diagnostic = result.diagnostic ?? result.error;
                throw new Error(`planning_prefetch: subagent ended with stopReason=${result.stopReason}${diagnostic ? ' — ' + diagnostic : ''}`);
            }
            let manifest = result.structured;
            if (manifest === undefined) {
                try {
                    manifest = JSON.parse((result.output ?? []).map((block) => block.text ?? '').join(''));
                }
                catch {
                    throw new Error('planning_prefetch: invalid prefetch manifest — child returned no structured result or valid JSON');
                }
            }
            // 结构校验不在这里做：planning-tools 先做机械纠偏（行号写法/命令串当路径）再校验，
            // 这样单个字段格式问题不会在 spawn 层被放大成整次预取失败。
            return JSON.stringify(manifest);
        }
        catch (error) {
            operationFailed = true;
            operationError = error;
            throw error;
        }
        finally {
            callerSignal.removeEventListener('abort', cancel);
            try {
                await dispose();
            }
            catch (cleanupError) {
                if (operationFailed) {
                    throw new AggregateError([operationError, cleanupError], `planning_prefetch: operation failed (${String(operationError)}); activation cleanup failed (${String(cleanupError)})`);
                }
                throw new Error('planning_prefetch: activation cleanup failed: ' + String(cleanupError), { cause: cleanupError });
            }
            finally {
                // 撤销登记放在取消之后：子结果已 reject 但 child 仍可能活着（dispose 才是取消通道）。
                unregisterPrefetchChild(run.childId);
            }
        }
    };
}
const PRD_COLLECT_BROWSER_METHODS = [
    'mcp__huashu-chrome__tabs', 'mcp__huashu-chrome__navigate', 'mcp__huashu-chrome__read_text',
    'mcp__huashu-chrome__query', 'mcp__huashu-chrome__snapshot', 'mcp__huashu-chrome__scroll',
    'mcp__huashu-chrome__wait', 'mcp__huashu-chrome__screenshot',
];
const PRD_COLLECT_READ_METHODS = new Set([
    'mcp__huashu-chrome__read_text', 'mcp__huashu-chrome__query', 'mcp__huashu-chrome__snapshot',
    'mcp__huashu-chrome__scroll', 'mcp__huashu-chrome__wait', 'mcp__huashu-chrome__screenshot',
]);
const PRD_COLLECT_SCHEMA_FIELDS = {
    skill: { fields: { name: ['string'] }, required: ['name'] },
    'mcp__huashu-chrome__tabs': {
        fields: { action: ['string'], url: ['string'], label: ['string'], tabId: ['integer'], focus: ['boolean'] },
        required: ['action'], enums: { action: ['new', 'list', 'select', 'close'] },
    },
    'mcp__huashu-chrome__navigate': { fields: { tabId: ['integer'], url: ['string'] }, required: ['tabId', 'url'] },
    'mcp__huashu-chrome__read_text': { fields: { tabId: ['integer'] }, required: ['tabId'] },
    'mcp__huashu-chrome__snapshot': { fields: { tabId: ['integer'] }, required: ['tabId'] },
    'mcp__huashu-chrome__query': {
        fields: { tabId: ['integer'], contains: ['string'], selector: ['string'], extract: ['object'], html: ['boolean', 'number'], limit: ['integer'] },
        required: ['tabId'],
    },
    'mcp__huashu-chrome__scroll': {
        fields: { tabId: ['integer'], to: ['string'], times: ['integer'], wait: ['integer', 'number'] },
        required: ['tabId'], enums: { to: ['top', 'bottom'] },
    },
    'mcp__huashu-chrome__wait': {
        fields: { tabId: ['integer'], for: ['string'], value: ['string'], timeout: ['integer', 'number'] },
        required: ['tabId'], enums: { for: ['selector', 'text', 'idle'] },
    },
    'mcp__huashu-chrome__screenshot': {
        fields: { tabId: ['integer'], focus: ['boolean'], savePath: ['string'] },
        required: ['tabId'],
    },
};
function isObjectRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function schemaHasOneOfTypes(schema, expected) {
    if (!isObjectRecord(schema))
        return false;
    const type = schema.type;
    if (typeof type === 'string' && expected.includes(type))
        return true;
    if (Array.isArray(type) && type.some((entry) => typeof entry === 'string' && expected.includes(entry)))
        return true;
    for (const key of ['anyOf', 'oneOf']) {
        const alternatives = schema[key];
        if (Array.isArray(alternatives) && alternatives.some((entry) => schemaHasOneOfTypes(entry, expected)))
            return true;
    }
    return false;
}
function hasOwnedTabResultSchema(outputSchema) {
    if (!isObjectRecord(outputSchema) || outputSchema.type !== 'object' || outputSchema.additionalProperties !== false)
        return false;
    const properties = isObjectRecord(outputSchema.properties) ? outputSchema.properties : {};
    const required = Array.isArray(outputSchema.required) ? outputSchema.required : [];
    return Object.keys(properties).sort().join(',') === 'tabId,url'
        && schemaHasOneOfTypes(properties.tabId, ['integer'])
        && schemaHasOneOfTypes(properties.url, ['string'])
        && required.length === 2 && required.includes('tabId') && required.includes('url');
}
function validatePrdCollectToolDefinition(name, value) {
    if (!isObjectRecord(value) || value.name !== name || typeof value.output?.schema !== 'object') {
        return 'full ToolDefinition, matching name, or output schema is missing';
    }
    const contract = PRD_COLLECT_SCHEMA_FIELDS[name];
    if (!contract)
        return 'tool is not in the explicit collection contract';
    const parameters = value.parameters;
    if (!isObjectRecord(parameters) || parameters.type !== 'object' || !isObjectRecord(parameters.properties)) {
        return 'input parameters are not an object schema';
    }
    const properties = parameters.properties;
    if (Object.keys(properties).some((key) => !(key in contract.fields)))
        return 'input schema contains unsupported parameters';
    for (const [field, expectedTypes] of Object.entries(contract.fields)) {
        if (!(field in properties))
            continue;
        if (!schemaHasOneOfTypes(properties[field], expectedTypes))
            return `input property ${field} has an unexpected type`;
    }
    const required = Array.isArray(parameters.required) ? parameters.required : [];
    if (required.some((field) => typeof field !== 'string' || !(field in properties))
        || contract.required.some((field) => !required.includes(field)))
        return 'input schema is missing required task-binding properties';
    for (const [field, enumValues] of Object.entries(contract.enums ?? {})) {
        const actual = isObjectRecord(properties[field]) && Array.isArray(properties[field].enum) ? properties[field].enum : [];
        if (!enumValues.every((entry) => actual.includes(entry)))
            return `input property ${field} is missing its documented enum values`;
    }
    const outputSchema = value.output.schema;
    if (!isObjectRecord(outputSchema) || !schemaHasOneOfTypes(outputSchema, ['object', 'array', 'string', 'number', 'integer', 'boolean'])) {
        return 'canonical output schema is missing or unsupported';
    }
    if (name === 'mcp__huashu-chrome__tabs' || name === 'mcp__huashu-chrome__navigate') {
        if (!hasOwnedTabResultSchema(outputSchema))
            return 'tabs.new/navigation output must be exactly a structured {tabId, url} object for final-URL ownership confirmation';
    }
    if (name === 'mcp__huashu-chrome__tabs') {
        if (!('url' in properties) || !('label' in properties))
            return 'tabs schema is missing the task URL or generated label property';
        if (required.includes('focus') || required.includes('tabId'))
            return 'tabs schema requires focus or tabId, which the task contract forbids';
    }
    return undefined;
}
function visiblePrdCollectTools(ctx, parentAgent, skills) {
    const tools = ctx.get('tools');
    if (typeof tools?.schemas !== 'function' || typeof tools.get !== 'function' || typeof parentAgent !== 'object' || parentAgent === null) {
        return { names: [], diagnostics: ['Host ToolDefinition inventory/get API is unavailable'] };
    }
    const schemas = tools.schemas(parentAgent);
    if (!Array.isArray(schemas))
        return { names: [], diagnostics: ['Host ToolDefinition inventory is not an array'] };
    const visibleNames = new Set(schemas.flatMap((schema) => isObjectRecord(schema) && typeof schema.name === 'string' ? [schema.name] : []));
    const candidates = [...PRD_COLLECT_BROWSER_METHODS, 'skill'];
    const names = [];
    const diagnostics = [];
    for (const name of candidates) {
        if (!visibleNames.has(name)) {
            diagnostics.push(`${name}: not visible to parent agent`);
            continue;
        }
        const issue = validatePrdCollectToolDefinition(name, tools.get(name, parentAgent));
        if (issue) {
            diagnostics.push(`${name}: ${issue}`);
            continue;
        }
        if (name === 'skill' && skills.length === 0) {
            diagnostics.push('skill: no current skill names were enumerated');
            continue;
        }
        names.push(name);
    }
    const browserReady = names.includes('mcp__huashu-chrome__tabs') && [...PRD_COLLECT_READ_METHODS].some((name) => names.includes(name));
    if (!browserReady) {
        throw new Error('planning_prd_collect: no verified background-browser read capability is available from Host ToolDefinitions. Connect Huashu Chrome with exact tabs.new/navigation final-URL results and at least one owned-tab reader. ' + diagnostics.join('; '));
    }
    return { names, diagnostics };
}
export function buildSpawnPrdCollect(ctx, listSkills = defaultSkillNames) {
    return async (prompt, workspaceDir, sourceUrl, parentAgent, signal) => {
        if (!parentAgent)
            throw new Error('planning_prd_collect: missing parent agent — 工具运行时未注入 exec.agent');
        if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) {
            throw new Error('planning_prd_collect: missing workspace dir — 无活跃规划会话工作区，拒绝回退 process.cwd()');
        }
        let canonicalUrl;
        try {
            canonicalUrl = new URL(sourceUrl);
        }
        catch {
            throw new Error('planning_prd_collect: canonical source URL is required');
        }
        if (!['http:', 'https:'].includes(canonicalUrl.protocol) || canonicalUrl.username || canonicalUrl.password || canonicalUrl.href !== sourceUrl) {
            throw new Error('planning_prd_collect: source URL must be canonical HTTP(S) without embedded credentials');
        }
        const parentSessionId = parentSessionIdOf(parentAgent);
        if (!parentSessionId)
            throw new Error('planning_prd_collect: parent session id unavailable — the tool allowlist needs a session anchor');
        const cwd = workspaceDir;
        const skills = [...new Set(listSkills().filter((name) => typeof name === 'string' && name.length > 0))];
        const { names: mcpTools } = visiblePrdCollectTools(ctx, parentAgent, skills);
        const taskLabel = `prd-collect-${randomUUID()}`;
        const capabilities = mcpTools.length > 0 ? mcpTools.join(', ') : 'none';
        const fullPrompt = prompt
            + `\n\nTask source URL: ${sourceUrl}\nGenerated browser tab label: ${taskLabel}`
            + '\nCollection capabilities verified from the Host ToolDefinitions: ' + capabilities
            + '\nOnly read the exact source URL. If using browser tools, call tabs with action=new, this exact URL, and this exact generated label; do not pass tabId/focus or any extra argument. Use only the returned owned tabId for read/navigate/query/snapshot/scroll/wait/screenshot. Never use web_fetch, network, click, act, eval, or any unlisted tool. If the source cannot be read with these capabilities, report blocked and state the missing capability.'
            + '\n\n可用采集技能（~/.agents/skills/ 实测枚举）：' + (skills.length > 0 ? skills.join('、') : '（无）');
        const subagents = ctx.get('subagents');
        if (!subagents)
            throw new Error('planning_prd_collect: subagents service unavailable — load the DSH subagent runtime');
        const activationApi = typeof subagents.startActivation === 'function';
        let provider;
        if (activationApi) {
            if (typeof subagents.getProvider !== 'function') {
                throw new Error('planning_prd_collect: incompatible subagents API — startActivation requires public getProvider for capability preflight');
            }
            provider = subagents.getProvider('spawn');
            if (!provider)
                throw new Error('planning_prd_collect: provider "spawn" unavailable — register the DSH spawn provider');
            for (const capability of ['agentPreset', 'depthLimit']) {
                if (provider.capabilities?.[capability] !== true) {
                    throw new Error(`planning_prd_collect: provider "spawn" missing capability: ${capability}`);
                }
            }
        }
        else if (typeof subagents.start !== 'function') {
            throw new Error('planning_prd_collect: incompatible subagents API — require startActivation or the supported legacy start(name, request)');
        }
        const callerSignal = signal ?? new AbortController().signal;
        const request = {
            prompt: [{ type: 'text', text: fullPrompt }],
            parent: parentAgent,
            cwd,
            maxDepth: 1,
            ...(activationApi ? { agentPreset: PREFETCH_PRESET } : {}),
        };
        const binding = { sourceUrl, taskLabel, skills };
        let run;
        let parentScopeToken;
        if (activationApi) {
            const childId = `prd-collect-${randomUUID()}`;
            parentScopeToken = registerPrdCollectParent(parentSessionId, mcpTools, binding);
            registerPrdCollectChild(childId, mcpTools, binding);
            let retainScope = false;
            try {
                run = await subagents.startActivation({ childId, provider: 'spawn', label: taskLabel, request, signal: callerSignal, delivery: 'caller' });
                if (run.childId !== childId) {
                    registerPrdCollectChild(run.childId);
                    try {
                        await run.dispose();
                    }
                    catch (error) {
                        retainScope = true;
                        registerPrdCollectChild(childId);
                        throw new Error(`reserved childId mismatch: expected ${childId}, received ${run.childId}; disposal failed: ${String(error)}`, { cause: error });
                    }
                    unregisterPrdCollectChild(run.childId);
                    throw new Error(`reserved childId mismatch: expected ${childId}, received ${run.childId}`);
                }
            }
            catch (err) {
                if (!retainScope) {
                    unregisterPrdCollectChild(childId);
                    unregisterPrdCollectParent(parentSessionId, parentScopeToken);
                }
                parentScopeToken = undefined;
                throw new Error('planning_prd_collect: subagent start failed: ' + String(err));
            }
        }
        else {
            if (!canRegisterPrdCollectParent(parentSessionId)) {
                throw new Error('planning_prd_collect: legacy subagents.start cannot map concurrent collection scopes to unique children');
            }
            parentScopeToken = registerPrdCollectParent(parentSessionId, mcpTools, binding);
            try {
                const legacy = await subagents.start('spawn', {
                    ...request, label: taskLabel, signal: callerSignal,
                    toolFilter: { allow: [...mcpTools] },
                });
                if (typeof legacy.id !== 'string' || !legacy.id)
                    throw new Error('legacy subagents.start returned no child id');
                registerPrdCollectChild(legacy.id, mcpTools, binding);
                run = { childId: legacy.id, result: legacy.result, dispose: () => legacy.dispose() };
            }
            catch (err) {
                unregisterPrdCollectParent(parentSessionId, parentScopeToken);
                parentScopeToken = undefined;
                throw new Error('planning_prd_collect: subagent start failed: ' + String(err));
            }
        }
        let disposal;
        const dispose = () => disposal ??= Promise.resolve().then(() => run.dispose());
        const cancel = () => { void dispose().catch(() => undefined); };
        callerSignal.addEventListener('abort', cancel, { once: true });
        if (callerSignal.aborted)
            cancel();
        let operationFailed = false;
        let operationError;
        try {
            await awaitWithAbort(attachSessionToWorkspace(ctx, run.childId, cwd, 'prd-collect'), callerSignal);
            const result = await awaitWithAbort(run.result, callerSignal);
            if (result.stopReason !== 'completed') {
                throw new Error(`planning_prd_collect: subagent ended with stopReason=${result.stopReason}${result.error ? ' — ' + result.error : ''}`);
            }
            if (result.structured !== undefined)
                return JSON.stringify(result.structured);
            return (result.output ?? []).map((b) => b.text ?? '').join('');
        }
        catch (error) {
            operationFailed = true;
            operationError = error;
            throw error;
        }
        finally {
            callerSignal.removeEventListener('abort', cancel);
            try {
                await dispose();
            }
            catch (cleanupError) {
                // Keep the child identifiable but revoke all collection capabilities.
                registerPrdCollectChild(run.childId);
                if (operationFailed) {
                    throw new AggregateError([operationError, cleanupError], `planning_prd_collect: operation failed (${String(operationError)}); disposal failed (${String(cleanupError)})`);
                }
                throw new Error('planning_prd_collect: disposal failed: ' + String(cleanupError), { cause: cleanupError });
            }
            unregisterPrdCollectChild(run.childId);
            if (parentScopeToken)
                unregisterPrdCollectParent(parentSessionId, parentScopeToken);
        }
    };
}
/** ~/.agents/skills/ 目录名枚举（技能发现与 DSH 同源）；读失败返回空数组（降级为「无技能」引导）。 */
function defaultSkillNames() {
    try {
        return readdirSync(join(homedir(), '.agents', 'skills'), { withFileTypes: true })
            .filter((d) => d.isDirectory()).map((d) => d.name);
    }
    catch {
        return [];
    }
}
/** 自由投递 guidance：三步教学（实查基准 → 生成正文 → sms_send 投递）+ 红线分界。 */
function buildFreeSendGuidance(routes, query, dm) {
    return [
        '## 自由投递指令（' + routes.send + '）',
        '用户意图：' + query + '；投递目标：' + (dm ? '私聊' : '群聊') + '。',
        '1. 先 kanban_show / kanban_list 实查看板与相关链状态，取得事实基准；禁止编造数据、禁止虚构进度。',
        '2. 按用户意图撰写中文正文（≤4000 字符，先结论后细节）。本自由投递正文由你撰写（显式豁免）；但链完成/阻塞汇报正文由系统渲染，你始终不撰写、不复述、不改写。',
        '3. ' + (dm
            ? '调 sms_send{text: <正文>, dm: true} 投递（目标为私聊，已由 -s/私聊语义确定）。'
            : '调 sms_send{text: <正文>, dm: false} 投递；若用户消息含「私聊/私信/单聊」语义，改传 dm: true（目标为私聊）。'),
        '投递结果只向用户确认成功与目标，不复述正文；失败时把 error/guidance 原样转告，勿编造原因。',
    ].join('\n');
}
/** v2 主会话工具面：/plan: 捕获规划上下文（零副作用）→ planning_checklist_save 回写 → /openspec: 建链。
 *  工具面 = kanban_route + 只读 kanban 子集 + spec_card_view + planning 工具；
 *  无 spec_card_edit/approve、无 kanban_create/complete/block（主会话越权写由工具面裁剪 + prefetch 子代理只读护栏双保险）。 */
export function registerMainSessionTools(ctx, configProvider, deps = {}) {
    const globalRegistry = ctx.get('tools');
    if (!globalRegistry)
        return; // 测试裸 Context 无 tools 服务，跳过注册
    const provider = ctx.get('kanban');
    if (!provider)
        return;
    const service = provider.service;
    // 生产 wiring（src/index.ts）仅保证 tools+kanban 可用，无 wiki 服务 → 经 configProvider 自建
    //（与 dispatcher 构造同源，getEffective() 调用时热读取 baseUrl/pagePrefix）；测试经 ctx.get('wiki') 注入 mock 客户端。
    // 双模式：local 模式走 LocalWikiClient 本地检索（不发 HTTP），remote 用配置的 WikiVaultClient。
    const kbMode = configProvider.mode;
    const wiki = kbMode === 'local'
        ? new LocalWikiClient(ensureLocalKbRoot())
        : (ctx.get('wiki') ?? new WikiVaultClient(() => configProvider.getEffective().wikiVault));
    const caller = (exec) => exec === undefined
        ? { actor: 'human' } // Bare direct-call compatibility for tests.
        : resolveCaller(exec, undefined, ctx);
    const userQuestions = ctx.get('userQuestions');
    const contractPolicyApprovalAvailable = Boolean(deps.contractArtifactStore && typeof userQuestions?.ask === 'function');
    const mainTools = [];
    const mainOnly = new Set(['kanban_waive_review', 'kanban_reopen_chain', 'kanban_route', 'kanban_continue', 'kanban_submit_acceptance', 'sms_send', 'spec_card_tdd_preflight', 'spec_card_amend_tdd_plan', 'kanban_approve_tdd_revision']);
    const registry = {
        register(tool) {
            const guarded = guardToolDefinition(tool);
            if (tool.name.startsWith('planning_') || mainOnly.has(tool.name))
                mainTools.push(guarded);
            else
                globalRegistry.register(guarded);
        },
    };
    // 主会话 kanban 工具子集（无 create/complete/block）。2026-09-15 恢复能力：+ 人工恢复双工具
    //（kanban_reopen_chain / kanban_waive_review）——按 exec.agent 身份校验（服务层再校验 can()），
    // 角色 toolsets 名单不动（角色工具面零暴露）。
    const readOnly = new Set(['kanban_show', 'kanban_chain', 'kanban_list', 'kanban_comment', 'kanban_reopen_chain', 'kanban_waive_review']);
    for (const tool of buildKanbanTools(service, caller, () => ctx.get('agents'))) {
        const name = tool.name;
        if (name && readOnly.has(name))
            registry.register(tool);
    }
    const runtimeUserInput = new RuntimeUserInputEvidence();
    const policyApprovalContinuations = new PlanningPolicyApprovalContinuationStore();
    if (typeof ctx.on === 'function') {
        ctx.on('session/event', (session, event) => {
            runtimeUserInput.observe(session.id, event);
        });
        ctx.on('session/disposed', (session) => {
            runtimeUserInput.clear(session.id);
            policyApprovalContinuations.delete(session.id);
        });
        ctx.effect(() => () => {
            runtimeUserInput.clearAll();
            policyApprovalContinuations.clear();
        });
    }
    registry.register(defineTool({
        name: 'kanban_continue',
        description: 'Continue one interrupted V2 target only after the user sends the exact command `/kanban-continue <chainId> task <taskId> interruption <interruptionId>` or `/kanban-continue <chainId> phase <p|pt|w2|d|dt|w3> interruption <interruptionId>`. An optional second line may be `NOTE: <continuation note>`. Never call this in response to a question about why work stopped. The tool accepts no target or actor arguments; it verifies the current raw user RPC and matching host tool call.',
        parameters: {},
        output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
        async execute(_args, exec) {
            if (!exec?.agent)
                throw new Error('permission denied: runtime continuation requires a resolved top-level session');
            if (typeof exec.callId !== 'string') {
                throw new Error('permission denied: the current host tool call identity is unavailable');
            }
            if (caller(exec).actor !== 'human') {
                throw new Error('permission denied: runtime continuation is top-level user only');
            }
            const agent = exec.agent;
            const sessionId = agent.session?.header?.id;
            if (typeof sessionId !== 'string' || !sessionId) {
                throw new Error('permission denied: the current top-level session identity is unavailable');
            }
            const proof = runtimeUserInput.resolve(sessionId, exec.callId, 'kanban_continue');
            if (!proof) {
                throw new Error('permission denied: an exact current user RPC command and matching tool call are required');
            }
            return await runtimeControlFor(service).continueFromMainUser(proof);
        },
    }));
    // 链级人工验收入口（Task 8A）。看板与对话共用同一提交服务：讨论草稿只留痕，
    // 显式提交一批问题才建一组返工 D 与 DT 复审，全部必验项通过才记录接受。
    // 模型自称"用户已通过"不是凭据：工具只接受顶层人工会话，且服务层再校验一次。
    registry.register(defineTool({
        name: 'kanban_submit_acceptance',
        description: 'Submit one explicit chain-level human acceptance for a delivery that is awaiting human acceptance. Mode "draft" saves the discussion notes only and never advances the state. Mode "issues" submits one explicit batch of problems and creates exactly one rework D card plus one DT re-review card. Mode "pass" records the acceptance when every mandatory scenario passed on the current candidate. The tool reads the current candidate from the persisted state and never accepts an actor, chain status or approval value from arguments.',
        parameters: {
            chainId: { type: 'string', description: 'The chain that is awaiting human acceptance.' },
            mode: { type: 'string', description: 'draft | issues | pass' },
            notes: { type: 'string', description: 'Draft mode only: the discussion notes to save.' },
            issues: {
                type: 'array',
                description: 'Issues mode only: the explicit problem list as "<scenarioRef>: <detail>" lines.',
                items: { type: 'string' },
            },
            results: {
                type: 'array',
                description: 'Draft mode only: the per-scenario judgement as "<scenarioRef>: <passed|failed|pending|unverifiable>" lines. A scenario the human did not judge stays pending; a ref the approved candidate does not contain is dropped.',
                items: { type: 'string' },
            },
        },
        output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
        async execute(args, exec) {
            if (!exec?.agent)
                throw new Error('permission denied: human acceptance requires a resolved top-level session');
            if (caller(exec).actor !== 'human') {
                throw new Error('permission denied: human acceptance is top-level user only');
            }
            const chainId = String(args.chainId ?? '').trim();
            const mode = String(args.mode ?? '').trim();
            if (!chainId)
                throw new Error('chainId is required');
            const candidate = service.snapshotSync().acceptances?.candidates.get(chainId);
            if (!candidate) {
                return {
                    ok: false, code: 'acceptance-not-requested',
                    guidance: 'This chain is not awaiting human acceptance; reload the chain state.',
                };
            }
            const round = candidate.round;
            const candidateDigest = candidate.candidateDigest;
            if (mode === 'draft') {
                // The per-scenario judgement is the human's own. The service
                // normalizes it against the approved candidate, so an unknown ref is
                // dropped and an unjudged scenario stays pending.
                const results = (args.results ?? []).map((line) => {
                    const text = String(line ?? '').trim();
                    const separator = text.indexOf(':');
                    const ref = separator < 0 ? '' : text.slice(0, separator).trim();
                    const rawStatus = (separator < 0 ? '' : text.slice(separator + 1).trim()).toLowerCase();
                    const status = (['passed', 'failed', 'pending', 'unverifiable'].includes(rawStatus)
                        ? rawStatus : 'pending');
                    return { ref, status, detail: '', evidenceRefs: [], updatedAt: Date.now() };
                });
                await service.saveAcceptanceDraft({
                    chainId, round, candidateDigest, notes: [String(args.notes ?? '')].filter(Boolean), results,
                }, 'human');
                return { ok: true, mode: 'draft', round, candidateDigest };
            }
            if (mode === 'issues') {
                const issues = (args.issues ?? []).map((line) => {
                    const text = String(line ?? '').trim();
                    const separator = text.indexOf(':');
                    return {
                        ref: separator < 0 ? '' : text.slice(0, separator).trim(),
                        detail: separator < 0 ? text : text.slice(separator + 1).trim(),
                    };
                });
                // The trusted human source is the userQuestions seam: the answer comes
                // from the real user, not from the model's own claim.
                if (typeof userQuestions?.ask !== 'function') {
                    return {
                        ok: false, code: 'acceptance-human-source-unavailable',
                        guidance: 'The human confirmation service is unavailable; the chain stays awaiting acceptance.',
                    };
                }
                const issueConfirmation = await userQuestions.ask({
                    agent: exec.agent,
                    signal: exec.signal,
                    questions: [{
                            id: 'human-acceptance-issues',
                            header: '提交验收问题',
                            question: `确认把这一批 ${issues.length} 个验收问题交给 D 返工吗？`,
                            detail: [`链: ${chainId}`, `轮次: ${round}`, `候选: ${candidateDigest}`,
                                ...issues.map((issue) => `${issue.ref}: ${issue.detail}`)].join('\n'),
                            options: [{ label: '提交这一批问题' }, { label: '取消' }],
                        }],
                });
                const issueAnswers = issueConfirmation?.answers;
                const answer = Array.isArray(issueAnswers) && issueAnswers.length === 1 ? issueAnswers[0] : undefined;
                if (exec.signal?.aborted || !answer || answer.id !== 'human-acceptance-issues'
                    || !Array.isArray(answer.selected) || answer.selected.length !== 1
                    || answer.selected[0] !== '提交这一批问题' || answer.custom !== undefined) {
                    return {
                        ok: false, code: 'acceptance-not-confirmed',
                        guidance: 'The user did not confirm the issue batch; nothing was submitted.',
                    };
                }
                const source = {
                    kind: 'userQuestions',
                    questionId: answer.id,
                    selected: answer.selected[0],
                    actionDigest: acceptanceIssuesActionDigest({ chainId, round, candidateDigest, issues }),
                };
                const batch = await service.submitAcceptanceIssues({
                    chainId, round, candidateDigest, issues,
                    reworkTitle: '返工 D（人工验收问题批次）',
                    reworkBody: issues.map((issue) => `${issue.ref}: ${issue.detail}`).join('\n'),
                    dtTitle: 'DT 复审（人工验收问题批次）',
                    dtBody: issues.map((issue) => `${issue.ref}: ${issue.detail}`).join('\n'),
                }, 'human', source);
                return { ok: true, mode: 'issues', batchId: batch.batch.batchId };
            }
            if (mode === 'pass') {
                // The accepted results are the human's own recorded judgement. A
                // scenario the human did not judge as passed stays pending, and the
                // service refuses the acceptance while a mandatory scenario is not
                // passed — the tool never marks a scenario passed on the human's
                // behalf.
                const draft = service.snapshotSync().acceptances?.drafts.get(chainId);
                const currentDraft = draft?.chainId === candidate.chainId
                    && draft.round === round && draft.candidateDigest === candidateDigest ? draft : undefined;
                const judged = new Map((currentDraft?.results ?? []).map(result => [result.ref, result]));
                const results = candidate.scenarios.map((scenario) => {
                    const match = judged.get(scenario.ref);
                    return {
                        ref: scenario.ref,
                        status: (match?.status ?? 'pending'),
                        detail: match?.detail ?? '',
                        evidenceRefs: [], updatedAt: Date.now(),
                    };
                });
                const unjudged = results.filter(result => result.status !== 'passed');
                if (unjudged.length > 0) {
                    return {
                        ok: false, code: 'acceptance-not-judged',
                        guidance: `The human has not recorded a pass for ${unjudged.map(result => result.ref).join(', ')}; record the per-scenario judgement first.`,
                    };
                }
                if (typeof userQuestions?.ask !== 'function') {
                    return {
                        ok: false, code: 'acceptance-human-source-unavailable',
                        guidance: 'The human confirmation service is unavailable; the chain stays awaiting acceptance.',
                    };
                }
                const confirmationAnswer = await userQuestions.ask({
                    agent: exec.agent,
                    signal: exec.signal,
                    questions: [{
                            id: 'human-acceptance-pass',
                            header: '人工验收通过',
                            question: `确认全部 ${results.length} 个必验场景已通过吗？`,
                            detail: [`链: ${chainId}`, `轮次: ${round}`, `候选: ${candidateDigest}`,
                                ...candidate.scenarios.map((scenario, index) => `${scenario.ref}: ${scenario.expected} — ${results[index]?.status}: ${results[index]?.detail ?? ''}`)].join('\n'),
                            options: [{ label: '确认通过' }, { label: '取消' }],
                        }],
                });
                const passAnswers = confirmationAnswer?.answers;
                const answer = Array.isArray(passAnswers) && passAnswers.length === 1 ? passAnswers[0] : undefined;
                if (exec.signal?.aborted || !answer || answer.id !== 'human-acceptance-pass'
                    || !Array.isArray(answer.selected) || answer.selected.length !== 1
                    || answer.selected[0] !== '确认通过' || answer.custom !== undefined) {
                    return {
                        ok: false, code: 'acceptance-not-confirmed',
                        guidance: 'The user did not confirm the acceptance; the chain stays awaiting acceptance.',
                    };
                }
                const source = {
                    kind: 'userQuestions',
                    questionId: answer.id,
                    selected: answer.selected[0],
                    actionDigest: acceptancePassActionDigest({ chainId, round, candidateDigest, results }),
                };
                // The real user answered the question: that answer is the human
                // proof. The service records the confirmation it issued for this
                // exact candidate, and the board has to present it back.
                const confirmation = await service.grantAcceptanceConfirmation({
                    chainId, round, candidateDigest, results, source,
                }, 'human');
                await service.recordHumanAcceptance({
                    chainId, round, candidateDigest, results,
                    confirmation,
                }, 'human');
                return { ok: true, mode: 'pass', round, candidateDigest };
            }
            return {
                ok: false, code: 'acceptance-mode-unknown',
                guidance: 'Use mode draft, issues or pass.',
            };
        },
    }));
    // 规格卡只读 + TDD 预检/已确认后的审计修订入口；修订工具只进入顶层主会话，不进入任何角色工具面。
    for (const tool of buildSpecCardTools(service, caller, preflightTddPlan, userQuestions)) {
        if (['spec_card_view', 'spec_card_tdd_preflight', 'spec_card_amend_tdd_plan'].includes(tool.name ?? ''))
            registry.register(tool);
    }
    registry.register(defineTool({
        name: 'kanban_approve_tdd_revision',
        description: 'Review and approve one exact persisted D method-revision candidate. The tool reads the archived candidate, current policy/plan/code binding and task identity itself. It asks the top-level user through userQuestions, persists the receipt with the amendment, and lets the dispatcher resume the same D task. It never accepts policy, plan, task, chain, or actor values from arguments.',
        parameters: {
            candidateId: { type: 'string', description: 'Persisted revision candidate ID returned by the D request tool.' },
        },
        output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
        async execute(args, exec) {
            if (!exec?.agent)
                throw new Error('permission denied: TDD revision approval requires a resolved top-level session');
            if (caller(exec).actor !== 'human')
                throw new Error('permission denied: TDD revision approval is main-session only');
            if (typeof args.candidateId !== 'string' || !args.candidateId.trim())
                throw new Error('candidateId is required');
            if (!deps.contractArtifactStore || typeof userQuestions?.ask !== 'function') {
                return { ok: false, code: 'approval-unavailable', guidance: 'Keep D blocked: the persisted artifact store and top-level userQuestions service are required.' };
            }
            if (exec.signal?.aborted)
                return { ok: false, code: 'cancelled', guidance: 'Keep D blocked; no approval was recorded.' };
            const candidateId = args.candidateId;
            const initial = service.snapshotSync();
            const storedRequest = initial.contracts?.revisionRequests.get(candidateId);
            const requestedCandidate = storedRequest?.candidate;
            const task = storedRequest ? initial.tasks.get(storedRequest.taskId) : undefined;
            if (!storedRequest || !requestedCandidate || !task
                || task.chainId !== storedRequest.chainId || task.assignee !== 'd' || task.mode !== 'execute') {
                return { ok: false, code: 'revision-request-unavailable', guidance: 'Keep D blocked; reload the exact persisted D revision request.' };
            }
            const ports = createContractRecoveryPorts({
                kanban: service, chainId: storedRequest.chainId, taskId: storedRequest.taskId, role: 'user',
            });
            const recovery = createContractRecovery(ports);
            const snapshot = await ports.load();
            const matchingReceipts = [...snapshot.approvals.values()].filter(receipt => receipt.context.kind === 'amendment'
                && receipt.context.chainId === storedRequest.chainId
                && receipt.context.taskId === storedRequest.taskId
                && receipt.candidateDigest === requestedCandidate.ref.digest);
            if (matchingReceipts.length > 1) {
                return { ok: false, code: 'multiple-candidate-approvals', guidance: 'Keep D stopped; reconcile duplicate approval receipts before resuming.' };
            }
            let receipt = matchingReceipts[0] ?? null;
            if (receipt && snapshot.consumedApprovals.get(receipt.id) !== canonicalDigest(receipt)) {
                return { ok: false, code: 'approval-not-consumed', guidance: 'Keep D stopped; reconcile the persisted approval receipt before recovery.' };
            }
            if (!receipt) {
                const checkpoint = snapshot.checkpoints.get(`revision:${candidateId}`);
                if (checkpoint?.step !== 'requested' || task.status !== 'blocked') {
                    return { ok: false, code: 'revision-not-awaiting-approval', guidance: 'Keep D stopped; only the exact blocked request can receive a new approval.' };
                }
                const amendment = await ports.resolveAmendment(requestedCandidate);
                const currentPolicy = initial.contracts?.policies.get(`${storedRequest.oldRefs.policyRef.id}:${storedRequest.oldRefs.policyRef.revision}`);
                const currentPlan = initial.contracts?.plans.get(`${storedRequest.oldRefs.planRef.id}:${storedRequest.oldRefs.planRef.revision}`);
                const archived = await service.readRevisionCandidateContent(requestedCandidate);
                const envelope = archived && typeof archived === 'object' && !Array.isArray(archived)
                    ? archived : null;
                const envelopeKeys = envelope ? Object.keys(envelope).sort().join(',') : '';
                if (!amendment || !currentPolicy || !currentPlan || !envelope
                    || envelopeKeys !== 'candidate,failureEvidence,impact,reason'
                    || ['failureEvidence', 'impact', 'reason'].some(key => typeof envelope[key] !== 'string' || !envelope[key].trim())) {
                    return { ok: false, code: 'candidate-amendment-invalid', guidance: 'Keep D blocked; restore and validate the complete archived candidate and current contract objects.' };
                }
                const presentation = {
                    chainId: storedRequest.chainId,
                    task: { id: task.id, title: task.title, status: task.status },
                    candidateId,
                    candidateDigest: requestedCandidate.ref.digest,
                    codeDigest: requestedCandidate.codeDigest,
                    previous: { policy: currentPolicy, plan: currentPlan },
                    proposed: {
                        failureEvidence: envelope.failureEvidence,
                        reason: envelope.reason,
                        impact: envelope.impact,
                        policy: amendment.policy,
                        plan: amendment.plan,
                    },
                };
                const controller = new AbortController();
                const cancel = () => controller.abort(exec.signal?.reason);
                exec.signal?.addEventListener('abort', cancel, { once: true });
                let timedOut = false;
                let answered = false;
                let timer;
                try {
                    timer = setTimeout(() => {
                        timedOut = true;
                        controller.abort(new Error('TDD revision approval timed out'));
                    }, 120_000);
                    const response = await userQuestions.ask({ agent: exec.agent, signal: controller.signal, questions: [{
                                id: 'tdd-revision-approval',
                                header: 'D 方法修订确认',
                                question: '是否批准这份精确方法修订并恢复原 D 卡？取消、拒绝或超时都保持阻塞。',
                                detail: JSON.stringify(presentation, null, 2),
                                options: [{ label: '批准该方法修订' }, { label: '拒绝并保持阻塞' }],
                            }] });
                    answered = true;
                    if (controller.signal.aborted) {
                        return { ok: false, code: timedOut ? 'approval-timeout' : 'cancelled', guidance: 'D remains blocked; no approval was recorded.' };
                    }
                    const answers = response?.answers;
                    if (!Array.isArray(answers) || answers.length !== 1 || answers[0]?.id !== 'tdd-revision-approval'
                        || !Array.isArray(answers[0]?.selected) || answers[0].selected.length !== 1 || answers[0].custom !== undefined) {
                        return { ok: false, code: 'invalid-answer', guidance: 'D remains blocked; no approval was recorded.' };
                    }
                    if (answers[0].selected[0] === '拒绝并保持阻塞') {
                        return { ok: false, code: 'declined', guidance: 'D remains blocked; no approval was recorded.' };
                    }
                    if (answers[0].selected[0] !== '批准该方法修订') {
                        return { ok: false, code: 'invalid-answer', guidance: 'D remains blocked; no approval was recorded.' };
                    }
                    receipt = {
                        id: randomUUID(), requestId: `revision:${candidateId}`,
                        candidateDigest: requestedCandidate.ref.digest,
                        context: {
                            kind: 'amendment', chainId: storedRequest.chainId, taskId: storedRequest.taskId,
                            policyRef: structuredClone(storedRequest.oldRefs.policyRef),
                            planRef: structuredClone(storedRequest.oldRefs.planRef),
                            codeDigest: storedRequest.codeDigest,
                        },
                        decision: 'approved', source: 'userQuestions', answeredAt: Date.now(),
                    };
                }
                catch {
                    return { ok: false, code: timedOut ? 'approval-timeout' : 'approval-unavailable', guidance: 'D remains blocked; no approval was recorded.' };
                }
                finally {
                    if (timer)
                        clearTimeout(timer);
                    exec.signal?.removeEventListener('abort', cancel);
                }
                if (!answered || !receipt || controller.signal.aborted) {
                    return { ok: false, code: timedOut ? 'approval-timeout' : 'cancelled', guidance: 'D remains blocked; no approval was recorded.' };
                }
            }
            const result = await recovery.approveAndResume(candidateId, receipt, exec.signal);
            const latest = service.snapshotSync().contracts;
            const persistedReceipt = [...(latest?.approvals.values() ?? [])].find(value => value.id === receipt.id);
            const approvalPersisted = !!persistedReceipt
                && latest?.consumedApprovals.get(persistedReceipt.id) === canonicalDigest(persistedReceipt);
            if (!result.ok && result.code === 'activation-pending' && approvalPersisted) {
                return {
                    ok: true, candidateId, taskId: storedRequest.taskId,
                    approvalPersisted: true, activation: 'pending',
                    guidance: 'The exact approval is durable and D is ready; wait for the dispatcher claim. Re-running this tool will reuse the stored receipt without asking again.',
                };
            }
            if (result.ok) {
                return {
                    ok: true, candidateId, taskId: storedRequest.taskId,
                    approvalPersisted: true, activation: result.value.step,
                    guidance: result.value.step === 'activated'
                        ? 'The persisted approval and exact D claim are confirmed.'
                        : 'The approval is persisted; D remains queued until the dispatcher claim is observed.',
                };
            }
            return {
                ok: false, candidateId, taskId: storedRequest.taskId,
                approvalPersisted, code: result.code, guidance: result.nextAction,
            };
        },
    }));
    // planning 工具（清单落库 + 只读预取 + PRD 采集）——spawnPrefetch/spawnPrdCollect 由模块级 builder 提供（可单测）
    for (const tool of buildPlanningTools({
        service, wiki: wiki, // local 模式为 LocalWikiClient（write/read/search 同面，双模式客户端）
        getCaller: caller,
        spawnPrefetch: buildSpawnPrefetch(ctx),
        spawnPrdCollect: buildSpawnPrdCollect(ctx),
        tempDir: () => `${tmpdir()}/dsh-swarm-checklists`, // KB 不可达时的临时兜底，放系统临时目录（不落插件源码/核心存储目录）
        pagePrefix: configProvider.getEffective().wikiVault?.pagePrefix ?? 'projects/', // 生成的清单页路径保持在该客户端配置的命名空间内（避免 kb-rejected）
        kbMode: configProvider.mode, // 双模式：local 时 checklist/learning 落本地库命名空间（wiki/queries/checklists/、wiki/synthesis/learnings/）
        prefixRoutes: configProvider.getEffective().prefixRoutes,
        memoryEnabled: configProvider.getEffective().memory?.enabled ?? true,
        resolveWorkspaceDir: () => planningBySession.get('session_main')?.workspaceDir ?? null,
        resolvePrefetchCache: () => {
            const context = planningBySession.get('session_main');
            if (!context?.workspaceDir)
                return null;
            context.prefetchCache ??= createPrefetchCacheState();
            return context.prefetchCache;
        },
        flowMode: () => planningBySession.get('session_main')?.mode ?? null,
        tddPlanPreflight: preflightTddPlan,
        userQuestions,
        runtimeUserInput,
        policyApprovalContinuations,
        contractArtifactStore: deps.contractArtifactStore,
        v2AdmissionMode: () => configProvider.getEffective().contracts?.v2Admission ?? 'closed',
        ownerSessionId: 'session_main',
        onChecklistSaved({ ref, source, checklist }) {
            const cur = planningBySession.get('session_main') ?? { workspaceDir: null, sessionId: 'session_main', checklist: null, checklistRef: null, checklistSource: null, requirementName: null };
            planningBySession.set('session_main', { ...cur, checklist, checklistRef: ref, checklistSource: source });
        },
    }))
        registry.register(tool);
    // kanban_route：/plan: 捕获规划上下文；/openspec: 用清单建链；/sms 手动投递链报告（前缀路由注册时快照，用于工具描述）
    const { plan, openspec, learning, send } = configProvider.getEffective().prefixRoutes;
    registry.register(defineTool({
        name: 'kanban_route',
        description: `Route hub for dsh-swarm kanban workflow (NOT the built-in /plan plan mode). Two trigger forms. (1) PREFIX form — MUST be called when the human message starts with ${plan}, ${openspec}, ${learning}, or ${send}; omit intent. (2) INTENT form (swarm preset sessions) — MUST be called with intent when the human expresses: a hands-on development requirement → intent='plan'; explicit approval to start the workflow after the checklist was saved → intent='openspec'; distill/retrospect lessons from a chain → intent='learning' (message = chainId or title words, may be empty = latest chain); deliver a chain report to the WeCom group, or free-form delivery of user-intent content → intent='send' (block notice: prefix message with 'blocked '). When intent is set, message = the user's raw words (no prefix). Ambiguous intent → do NOT call, ask the user instead. Semantics: ${plan} = zero side-effect + start grill-me (+ auto KB memory index); ${openspec} = create chain from saved checklist; ${learning} = distill experience from a chain (evidence pack + planning_learning_save); ${send} = manually deliver a chain report to the WeCom group (bare = latest completed chain; '${send} blocked [chainId]' = resend block notice; bypasses imDelivery.enabled; the message body is composed by system code — never compose or repeat it, only relay the delivery status; any other non-empty message = free-form delivery: compose a fact-grounded body per the returned guidance and call sms_send (append ' -s' to the message or mention 私聊 for private chat)).`,
        parameters: { message: { type: 'string', required: true }, intent: { type: 'string', description: "swarm preset sessions: 'plan' | 'openspec' | 'learning' | 'send' — model-judged intent; omit for prefix-triggered calls" } },
        output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
        async execute(args, exec) {
            if (caller(exec).actor !== 'human')
                throw new Error('permission denied: kanban_route');
            // intent 路径（蜂群模式）：handler 内部会重 parsePrefix(message)，无前缀 message
            // 会判成 none —— 因此 intent 命中时合成「前缀 + rest」消息再进 handler；handler 零改动、
            // 前缀路径零感知。intent 优先于 message 前缀；非法 intent 回退 parsePrefix（none 兜底）。
            // 简报矛盾修正：intent 命中时 message 若自带已知前缀（模型契约
            // 违例，description 明文 raw words no prefix），原样拼接会使 rest 带旧前缀 → handler 内必
            // chain-not-found → brief 断言不可能绿；故丢弃载荷只保留 intent 裸前缀
            //（learning 裸 = 最近链，与既有 '/learning' 语义一致）。raw words 正常路径与简报逐字节一致。
            const routes = configProvider.getEffective().prefixRoutes;
            const INTENTS = ['plan', 'openspec', 'learning', 'send'];
            const intent = INTENTS.includes(args.intent ?? '') ? args.intent : null;
            const trimmed = args.message.trim();
            const routeMessage = intent
                ? `${routes[intent]}${trimmed && !INTENTS.some((k) => trimmed.startsWith(routes[k])) ? ' ' + trimmed : ''}`
                : args.message;
            const plan = await handlePlanRoute(routeMessage, service, routes, 'session_main');
            if (plan.kind === 'plan') {
                const headerCwd = exec?.agent?.session?.header?.cwd ?? null;
                const workspaceDir = await resolveOrCreateWorkspace(ctx, headerCwd, '主 agent 会话');
                planningBySession.set('session_main', { workspaceDir, sessionId: 'session_main', checklist: null, checklistRef: null, checklistSource: null, requirementName: plan.rest, mode: intent ? 'swarm' : 'prefix', prefetchCache: createPrefetchCacheState() });
                const defaultBranch = workspaceDir ? detectDefaultBranch(workspaceDir) : null;
                let guidance = buildPlanningGuidance(configProvider.getEffective().prefixRoutes, { swarm: intent === 'plan', defaultBranch, contractPolicyApproval: contractPolicyApprovalAvailable }) + REQUIREMENT_CONFIRMATION_RULE + KANBAN_HANDOFF_RULE(configProvider.getEffective().prefixRoutes, { swarm: intent === 'plan' });
                if ((configProvider.getEffective().memory?.enabled ?? true) && workspaceDir) {
                    const idx = await recallMemoryIndex(wiki, {
                        requirementName: plan.rest || null,
                        workspaceDir,
                        maxEntries: configProvider.getEffective().memory?.maxIndexEntries ?? 8,
                        kbMode,
                    });
                    if (idx)
                        guidance += '\n' + idx;
                }
                return { kind: 'plan', guidance };
            }
            if (plan.kind === 'learning') {
                const r = await handleLearningRoute(routeMessage, service, configProvider.getEffective().prefixRoutes, 'session_main');
                if (r.error)
                    return { kind: 'learning', error: r.error, guidance: r.guidance };
                return { kind: 'learning', chainId: r.chainId, brief: r.brief, guidance: r.guidance };
            }
            if (plan.kind === 'send') {
                // /sms 三岔：先链后自由。blocked 前缀/空 rest/链 id 命中 → 既有机械汇报（正文系统渲染，红线不变）；
                // 其余非空 rest → 自由投递（正文由主 agent 按意图生成，显式豁免；事实基准=看板实查）。
                // -s 独立 token 由 parseSendRequest 剥离置 dm；manual 路径零重试。
                const parsed = parseSendRequest(plan.rest);
                const targetOpts = {
                    retryDelaysMs: [], manual: true,
                    targetKind: (parsed.dm ? 'user' : 'group'),
                    sessionPreset: sessionPresetOf(ctx, exec?.agent),
                    agent: exec?.agent,
                };
                const deliver = async (variant, query) => {
                    const r = await sendChainReport(ctx, service, configProvider, targetOpts, variant, query);
                    if (r.ok) {
                        const noun = variant === 'blocked' ? '阻塞通知' : '完成汇报';
                        const dest = parsed.dm ? '私聊' : '群聊';
                        const via = r.via === 'interactive' ? `（本次交互选定${r.fallbackSaved ? '，已设为默认' : ''}）`
                            : r.via === 'fallback' ? '（未命中会话模式，走默认机器人）'
                                : r.via === 'preset' ? '（按会话模式匹配机器人）' : '';
                        return {
                            kind: 'send', chainId: r.chainId, botId: r.botId, targetId: r.targetId, via: r.via,
                            guidance: `${noun}已投递${dest}${via}（/sms 手动触发）。请仅向用户确认投递成功与目标，勿复述消息正文。`,
                        };
                    }
                    return { kind: 'send', error: r.error, guidance: r.guidance ?? '请将 error 字段原样转告用户，勿复述消息正文。' };
                };
                if (parsed.variant !== 'free')
                    return deliver(parsed.variant === 'blocked' ? 'blocked' : 'completion', parsed.query);
                // free 候选复判链：显式 id 命中/歧义/判据不满足都归链汇报路径，仅 chain-not-found 才自由
                const state = await service.snapshot();
                const resolved = resolveReportChainId(state, 'completion', parsed.query);
                if (resolved.ok || resolved.error !== 'chain-not-found')
                    return deliver('completion', parsed.query);
                return {
                    kind: 'send', mode: 'free', dm: parsed.dm,
                    guidance: buildFreeSendGuidance(configProvider.getEffective().prefixRoutes, parsed.query, parsed.dm),
                };
            }
            if (plan.kind === 'none')
                return { kind: 'none' };
            // 建链共用段（2026-09-21 从路由1 提取）：恢复补捕① + workspace-mismatch 闸2 + handleOpenspecRoute。
            // 路由1（内存命中）与路由2（KB 机读恢复命中）同走此函数，建链语义单一事实源。
            const openChainFromContext = async (pctx) => {
                if (!pctx.workspaceDir) {
                    const headerCwd = exec?.agent?.session?.header?.cwd ?? null;
                    const workspaceDir = await resolveOrCreateWorkspace(ctx, headerCwd, '主 agent 会话（/openspec: 恢复）');
                    if (workspaceDir) {
                        pctx.workspaceDir = workspaceDir;
                        planningBySession.set('session_main', pctx);
                    }
                }
                // 闸2：清单落库的仓库与当前工作区不一致 → 硬拦不建链（KB 页路径带 repoSlug 维度的前提是链与工作区同源）
                const localPath = pctx.checklist.manifest.repo.localPath;
                let targetWorkspaceDir = pctx.workspaceDir;
                if (targetWorkspaceDir) {
                    const target = resolvePlanningRepoTarget(targetWorkspaceDir, localPath);
                    if (target.kind === 'rejected') {
                        const expected = target.expectedPath ? ` Expected target: ${target.expectedPath}.` : '';
                        const actual = target.actualPath ? ` Requested path: ${target.actualPath}.` : '';
                        return {
                            kind: 'openspec', approved: false, reason: 'workspace-mismatch',
                            error: `[workspace-mismatch] ${target.reason}.${expected}${actual} 请在目标仓库工作区内重新执行 ${configProvider.getEffective().prefixRoutes.plan} 重新澄清落库后再 ${configProvider.getEffective().prefixRoutes.openspec}（不可跳过）。`,
                        };
                    }
                    targetWorkspaceDir = target.targetDir;
                }
                const input = { workspaceDir: targetWorkspaceDir, checklist: pctx.checklist, checklistRef: pctx.checklistRef, requirementName: pctx.requirementName };
                const owner = planningSessionPrincipal(exec);
                const admissionMode = configProvider.getEffective().contracts?.v2Admission ?? 'closed';
                const r = await handleOpenspecRoute(routeMessage, service, configProvider.getEffective().prefixRoutes, input, owner, {
                    preflightTddPlan,
                    contractArtifactStore: deps.contractArtifactStore,
                    userQuestions,
                    execution: { agent: exec?.agent, signal: exec?.signal },
                    v2Admission: {
                        mode: admissionMode,
                        ...(deps.resolveV2Readiness ? { resolveReadiness: deps.resolveV2Readiness } : {}),
                    },
                });
                // 护栏拦截（如 workspace-unknown）：透传失败原因与恢复指引，不得伪装成建链成功
                if (r.approved === false || !r.chainId || !r.specCardId) {
                    return { kind: 'openspec', approved: false, reason: r.reason ?? 'unknown', guidance: r.guidance };
                }
                return {
                    kind: 'openspec', chainId: r.chainId, specCardId: r.specCardId, approved: true, firstCard: r.firstCard,
                    guidance: KANBAN_HANDOFF_RULE(configProvider.getEffective().prefixRoutes, { swarm: planningBySession.get('session_main')?.mode === 'swarm' }) + '\n\n' + buildOpenspecNarrationRule({ chainId: r.chainId, specCardId: r.specCardId, firstCard: r.firstCard }),
                };
            };
            // 路由1（内存）：planningBySession 命中 → 直接建链
            const pctx = planningBySession.get('session_main');
            if (pctx?.checklist && pctx.checklistRef) {
                // 恢复补捕①：内存有清单但 workspaceDir=null（主 agent 重启后清单经 KB 恢复、异常态）→
                // 从 exec.agent.session.header.cwd 捡回工作区（已有值绝不重解析，不重复弹 ask）。
                return await openChainFromContext({ ...pctx, checklist: pctx.checklist, checklistRef: pctx.checklistRef });
            }
            // 路由2（知识库）：内存丢失（插件重启）→ 优先机读恢复（2026-09-21 矫正）：候选页尾含无损 JSON 段
            // → extractChecklistJson 提取 → 灌内存 → 当场建链（LLM 零参与，杜绝读页重建的失真/双重编码/回存绕路）；
            // 无段/损坏/校验不过（legacy 页）→ 回退既有 LLM 读页重建+回存流程。搜不到/不可达 → 两条路皆空。
            // 恢复补捕②：无内存条目或工作区未捕获 → 从 header.cwd 捡回，写入 planningBySession。
            if (!planningBySession.get('session_main')?.workspaceDir) {
                const headerCwd = exec?.agent?.session?.header?.cwd ?? null;
                const workspaceDir = await resolveOrCreateWorkspace(ctx, headerCwd, '主 agent 会话（/openspec: 恢复）');
                if (workspaceDir) {
                    const cur = planningBySession.get('session_main') ?? { workspaceDir: null, sessionId: 'session_main', checklist: null, checklistRef: null, checklistSource: null, requirementName: null };
                    planningBySession.set('session_main', { ...cur, workspaceDir });
                }
            }
            const stored = planningBySession.get('session_main');
            const routeRest = parsePrefix(routeMessage, configProvider.getEffective().prefixRoutes).rest;
            const requirementHint = routeRest
                .replace(/\s*(确认|开干|开跑|开始|go)\s*$/i, '')
                .trim()
                || stored?.requirementName
                || stored?.checklist?.requirementName
                || '';
            let candidates = [];
            try {
                candidates = await searchChecklists(wiki, kbMode === 'local' ? LOCAL_CHECKLIST_PREFIX : (configProvider.getEffective().wikiVault?.pagePrefix ?? 'projects/'));
            }
            catch { /* KB 不可达/搜索失败 → 候选为空，走两条路皆空分支 */ }
            const parsedCandidates = [];
            let invalidMachineChecklist = false;
            for (const cpath of candidates) {
                try {
                    const d = await wiki.read(cpath);
                    const parsed = parseChecklistJson(d.rawMd);
                    if (parsed.checklist)
                        parsedCandidates.push({ path: cpath, checklist: parsed.checklist });
                    else if (parsed.present)
                        invalidMachineChecklist = true;
                }
                catch { /* 单页读取失败 → 试下一候选 */ }
            }
            const identities = parsedCandidates.map(candidate => ({ ...candidate, identity: checklistIdentityOf(candidate.path, candidate.checklist) }));
            const captured = stored?.workspaceDir;
            const currentRepoSlug = captured ? checklistIdentityOf(`${kbMode === 'local' ? LOCAL_CHECKLIST_PREFIX : (configProvider.getEffective().wikiVault?.pagePrefix ?? 'projects/')}`, {
                spec: { problem: '', solution: '', user_stories: [], impl_decisions: [], testing: '', out_of_scope: '' },
                manifest: { repo: { localPath: captured, dirtyFiles: [] }, files: [] },
                clarifications: [], doubts: [], sources: [], prdCollection: [],
            })?.repoSlug ?? null : null;
            const byRepo = new Map();
            for (const candidate of identities) {
                const slug = candidate.identity?.repoSlug;
                if (!slug)
                    continue;
                byRepo.set(slug, [...(byRepo.get(slug) ?? []), candidate]);
            }
            const repoScoped = currentRepoSlug && byRepo.has(currentRepoSlug)
                ? byRepo.get(currentRepoSlug) : [];
            const phaseOne = currentRepoSlug ? repoScoped : identities;
            const matchResults = requirementHint.trim()
                ? phaseOne.map(candidate => ({ ...candidate, result: checklistMatchesRequest(candidate.checklist, requirementHint) }))
                : phaseOne.map(candidate => ({ ...candidate, result: { kind: 'match' } }));
            const conflicts = matchResults.filter(candidate => candidate.result.kind === 'conflict');
            if (conflicts.length > 0) {
                return confirmationConflictRecovery(configProvider.getEffective().prefixRoutes, conflicts.map(candidate => candidate.path));
            }
            const matches = matchResults.filter(candidate => candidate.result.kind === 'match');
            if (!requirementHint.trim() && matches.length > 1) {
                const ambiguousCandidates = matches.map(candidate => candidate.path);
                return ambiguousRecovery(configProvider.getEffective().prefixRoutes, ambiguousCandidates);
            }
            if (matches.length === 1) {
                const machineRestored = matches[0];
                const cur = planningBySession.get('session_main') ?? { workspaceDir: null, sessionId: 'session_main', checklist: null, checklistRef: null, checklistSource: null, requirementName: null };
                const rpctx = { ...cur, checklist: machineRestored.checklist, checklistRef: machineRestored.path, checklistSource: 'kb', requirementName: machineRestored.checklist.requirementName ?? null };
                planningBySession.set('session_main', rpctx);
                return await openChainFromContext(rpctx);
            }
            if (matches.length > 1) {
                const ambiguousCandidates = matches.map(candidate => candidate.path);
                return ambiguousRecovery(configProvider.getEffective().prefixRoutes, ambiguousCandidates);
            }
            if (invalidMachineChecklist) {
                return {
                    kind: 'openspec', approved: false, reason: 'checklist-invalid', recovery: 'kb',
                    checklistCandidates: candidates,
                    guidance: '需求澄清清单的机读段存在但未通过领域校验。未创建链、规格卡或任务。请从 ' + configProvider.getEffective().prefixRoutes.plan + ' 重新保存合法清单后再确认。',
                };
            }
            return {
                kind: 'openspec', approved: false, reason: 'no-checklist',
                recovery: candidates.length > 0 ? 'kb' : 'none',
                checklistCandidates: candidates,
                guidance: candidates.length > 0 ? RECOVERY_KB_GUIDANCE(configProvider.getEffective().prefixRoutes, candidates) : RECOVERY_NONE_GUIDANCE(configProvider.getEffective().prefixRoutes),
            };
        },
    }));
    // sms_send：自由投递出口（/sms 非链意图 → guidance 教学 → 此工具实际发送）。manual 路径零重试；
    // 缺 dsh-im 插件走 DSH_IM_MISSING_PREFIX/GUIDANCE 友好提醒；text 硬上限 4000 字符、空白拒绝。
    registry.register(defineTool({
        name: 'sms_send',
        description: 'Deliver a free-form message via dsh-im (WeCom). text = body composed per the free-delivery guidance returned by kanban_route (fact-grounded via kanban_show; <=4000 chars). dm=false -> the single saved group target; dm=true -> the single saved private-chat target (kind=user; exactly one must exist). Manual path: no retry on failure; missing dsh-im plugin returns install guidance.',
        parameters: {
            text: { type: 'string', required: true, description: 'Message body (1..4000 chars) composed per the free-delivery guidance' },
            dm: { type: 'boolean', description: 'true = private chat; omit/false = group' },
        },
        output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
        async execute(args, exec) {
            // actor 边界与 planning 工具同构：主会话工具面仅限人工触发，非 human caller 一律拒绝
            if (caller(exec).actor !== 'human')
                throw new Error('permission denied: sms_send');
            const text = typeof args.text === 'string' ? args.text.trim() : '';
            if (!text)
                throw new Error('text required（正文必填，按自由投递 guidance 生成）');
            if (text.length > 4000)
                throw new Error(`text too long: ${text.length} > 4000 chars`);
            const dm = args.dm === true;
            const deliver = createSender(ctx, service, configProvider, {
                retryDelaysMs: [], manual: true, targetKind: dm ? 'user' : 'group',
                sessionPreset: sessionPresetOf(ctx, exec?.agent), agent: exec?.agent,
            });
            const r = await deliver('free-send', text);
            if (!r.ok) {
                // 注意：返回对象不得带 undefined 值——工具输出要过 lossless-JSON 校验，undefined 会让模型只看到
                // 「value is not lossless JSON」而看不到真实错误（实测踩过）。
                return {
                    kind: 'send', mode: 'free', dm, error: r.error,
                    ...(r.error.startsWith(DSH_IM_MISSING_PREFIX) ? { guidance: DSH_IM_MISSING_GUIDANCE } : {}),
                };
            }
            return {
                kind: 'send', mode: 'free', dm, botId: r.botId, targetId: r.targetId, via: r.via,
                guidance: '已投递（自由投递）。请仅向用户确认投递成功与目标（群聊/私聊），勿复述正文。'
                    + (r.fallbackSaved === true ? '已按你的选择把该机器人设为默认机器人（后续模式未命中时直接使用）。' : '')
                    + (r.fallbackSaved === false ? '注意：设为默认未写入成功（配置未更新），下次仍需重新选择。' : ''),
            };
        },
    }));
    registerPrefetchToolScope(ctx);
    registerPrdCollectToolScope(ctx);
    registerMainToolScopes(ctx, globalRegistry, mainTools);
    console.info('[dsh-swarm] main-session tools registered (v2: kanban_route + planning + spec/TDD preflight-amend + read-only kanban + explicit runtime continue)');
}
/** 预取子代理工具面裁剪。时机：发起预取时先登记父会话（registerPrefetchParent），
 *  子代理 agent/created 发生在 startActivation 内部且是 serial 事件，首个请求装配前生效，
 *  因此窗口期内也能按父会话识别子代理。 */
export function registerPrefetchToolScope(ctx) {
    if (typeof ctx.on !== 'function')
        return;
    ctx.on('agent/created', ({ agent }) => {
        if (isPrefetchChild(agent))
            restrictPrefetchTools(agent);
        return undefined;
    });
}
/** Register main-only capabilities on agent own scopes, never on preset ancestor scopes. */
function registerMainToolScopes(ctx, globalRegistry, definitions) {
    // Plain unit-test contexts have no lifecycle. Execute still requires identity when exec exists.
    if (typeof ctx.on !== 'function') {
        for (const tool of definitions)
            globalRegistry.register(tool);
        return;
    }
    const registrations = new Map();
    const liveAgents = new Set();
    let synchronizing = false;
    let stopped = false;
    const clear = (agent) => {
        const disposers = registrations.get(agent);
        registrations.delete(agent);
        for (const dispose of disposers?.reverse() ?? [])
            dispose();
    };
    const reconcile = (agent) => {
        let actor;
        try {
            actor = resolveCaller({ agent }, undefined, ctx).actor;
        }
        catch {
            clear(agent);
            return;
        } // Unknown presets have no main-session capabilities.
        if (actor !== 'human') {
            clear(agent);
            return;
        }
        if (registrations.has(agent))
            return;
        const agentCtx = agent.ctx;
        const tools = agentCtx && (agentCtx.tools
            ?? agentCtx.get?.('tools'));
        if (!tools?.register)
            throw new Error('main-session tool scope unavailable: agent.ctx.tools is required');
        const disposers = [];
        registrations.set(agent, disposers);
        try {
            for (const tool of definitions)
                disposers.push(tools.register(tool));
        }
        catch (error) {
            clear(agent);
            throw error;
        }
    };
    const synchronize = () => {
        // Registering/removing definitions emits tools/change synchronously itself.
        if (stopped || synchronizing)
            return;
        synchronizing = true;
        try {
            for (const agent of liveAgents)
                reconcile(agent);
        }
        finally {
            synchronizing = false;
        }
    };
    ctx.on('agent/created', async ({ agent }) => { liveAgents.add(agent); synchronize(); return undefined; });
    ctx.on('agent/disposed', ({ agent }) => {
        liveAgents.delete(agent);
        clear(agent);
        const sessionId = agent.session?.header?.id;
        if (typeof sessionId === 'string')
            clearToolCallSession(sessionId);
    });
    // Recompose publishes tools/change before select commits agent-preset/selected.
    // Read the composed scope again; the immutable creation header can be stale.
    ctx.on('tools/change', synchronize);
    // The optional preset registry owns this event, outside our declared peer type surface.
    ctx
        .on('agent-preset/selected', synchronize);
    ctx.effect(() => () => {
        stopped = true;
        liveAgents.clear();
        for (const agent of registrations.keys())
            clear(agent);
    });
    // Plugin reload can occur while main sessions are already live.
    const agents = ctx.get('agents');
    for (const agent of agents?.list?.() ?? []) {
        if (agent && typeof agent === 'object')
            liveAgents.add(agent);
    }
    synchronize();
}
