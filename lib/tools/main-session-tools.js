import { planningDirtyFiles } from '../services/planning-dirty-files.js';
import { PlanningPolicyApprovalContinuationStore } from '../services/tdd-plan-confirmation.js';
import { resolveCaller } from './tool-caller.js';
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools';
import { scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope';
import { clearToolCallSession, guardToolDefinition } from './tool-call-guard.js';
import {} from '@deepseek-ai/dsh-util-values';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { approvedRepoBindings } from '../domain/contract-policy.js';
import { checkRegisteredWorktree } from '../services/worktree-binding.js';
import { approvedWorktreePath } from '../services/worktree-bootstrap.js';
import { KanbanProvider } from '../services/kanban-provider.js';
import { preflightTddPlan } from '../services/tdd-plan-preflight.js';
import { buildKanbanTools } from './kanban-tools.js';
import { buildSpecCardTools } from './spec-card-tools.js';
import { buildPlanningTools, planningSessionPrincipal } from './planning-tools.js';
import { handlePlanRoute, handleOpenspecRoute, handleLearningRoute, parsePrefix } from '../routes/prefix-router.js';
import { sendChainReport, createSender, parseSendRequest, resolveReportChainId, DSH_IM_MISSING_PREFIX, DSH_IM_MISSING_GUIDANCE } from '../services/im-delivery.js';
import { recallMemoryIndex, searchChecklists } from '../wiki/memory-recall.js';
import { buildPlanningGuidance } from '../routes/planning-driver.js';
import { detectDefaultBranch } from '../dispatcher/git-default-branch.js';
import { resolveOrCreateWorkspace } from '../dispatcher/workspace-attach.js';
import { planningRepoSlugs, resolvePlanningRepoTarget } from '../domain/planning-repo-target.js';
import { acceptanceIssuesActionDigest, acceptancePassActionDigest } from '../domain/human-acceptance.js';
import { activeSessionPresetOf, sessionPresetOf } from '../dispatcher/session-preset.js';
import { checklistIdentityOf, checklistMatchesRequest, parseChecklistJson, formatChecklistBody, resolveChecklistBaseBranch, unresolvedPrdErrors } from '../domain/planning-checklist.js';
import { requestPlanningStart, inspectPlanningStart, planningDraftSnapshot } from '../services/planning-start-confirmation.js';
import { replaceTemporaryChecklist, withPlanningChecklistWrite } from '../services/planning-checklist-io.js';
import { buildPlanningPolicyCandidate } from '../domain/planning-policy-candidate.js';
import { lstat, readFile } from 'node:fs/promises';
import { WikiVaultClient } from '../wiki/wiki-vault-client.js';
import { canonicalDigest } from '../domain/execution-contract.js';
import { isRunnerOnlyAmendment } from '../domain/revision-candidate.js';
import { createContractRecovery } from '../services/contract-recovery.js';
import { createContractRecoveryPorts } from '../services/contract-recovery-ports.js';
import { LocalWikiClient } from '../wiki/local-kb-client.js';
import { ensureLocalKbRoot } from '../wiki/local-kb.js';
import { isTemporaryChecklistRef, LOCAL_CHECKLIST_PREFIX, isRepoChecklistRef, parseTrustedPlanningKbPageUrl } from '../wiki/page-path.js';
import { buildRepoSlug } from '../domain/memory.js';
import { readRuntimeCapabilityFacts } from '../services/capability-probe.js';
import { verifyPlanningEvidence } from '../services/planning-evidence-verifier.js';
import { PRESET_IDS } from '../roles/preset-installer.js';
import { isPlanningResearchChild, PLANNING_CHILD_ALLOWED_TOOLS } from '../roles/toolsets.js';
import { runtimeControlFor } from '../services/runtime-control.js';
import { parseRoleRuntimeNaturalContinue, RuntimeUserInputEvidence } from '../services/runtime-user-input.js';
export const planningBySession = new Map();
function planningCacheKey(exec) {
    const session = exec?.agent?.session;
    const id = session?.header?.id ?? session?.id;
    if (id === undefined || id === 'session_main')
        return 'session_main';
    return planningSessionPrincipal(exec);
}
export const KANBAN_HANDOFF_RULE = (routes, opts) => {
    const confirmLine = opts?.swarm
        ? `- 澄清期：PRD 链接必采集：用户给了 PRD/需求文档链接 → 父代理按本次需求及用户指定范围，用对应 CLI/skill 读取，失败才用授权 CDP 兜底；缺口保留在当前对话，已读内容可继续澄清，未补齐前不保存最终清单或建链，将来源 URL、读取范围、摘要、必要引文、获取时间和缺口处理记录写入需求澄清清单 KB 的 prdCollection.summary，不另存全文 → 按本轮未解决事实选 planning_research_code / planning_research_doc / planning_research_web 官方子代理；只在相互独立时并行，task + captured repo + 已 recall 的 KB 片段写进 prompt，child 不读全局 wiki、不提交表单。只认完成通知中的最终报告，送达 ack 与工具失败都不当事实；补问用 send_message(agent_id) 找同一子代理，不重派已完成范围。→ 逐问用户收敛 → planning_checklist_save 存需求澄清清单（每条问答完整决策正文，禁缩写），每条决策可追溯（问答/源码/文档位置至少其一，冲突值标【已调整】/【已确认】）。子代理不调用 checklist / route / learning 工具，父代理是唯一清单作者。
- 确认闸：清单保存为未确认草稿后展示摘要与 ref，调 kanban_route{intent:'openspec',restoreRef:ref} 发起一次真实的“确认清单并开工”卡片。系统只在用户确认所展示内容后建链；取消、超时或服务不可用保留草稿。不再先问聊天确认再重复弹卡。`
        : `- 澄清期：PRD 链接必采集：用户给了 PRD/需求文档链接 → 父代理按本次需求及用户指定范围，用对应 CLI/skill 读取，失败才用授权 CDP 兜底；缺口保留在当前对话，已读内容可继续澄清，未补齐前不保存最终清单或建链→ 按未解决事实选 planning_research_code / planning_research_doc / planning_research_web 官方子代理查证仓库/文档/网页，只在相互独立时并行；child 不读全局 wiki、不提交表单，只认完成通知的最终报告→ 逐问用户收敛 → 调 planning_checklist_save 存需求澄清清单（每条问答完整决策正文，禁缩写），每条决策可追溯（问答/源码/文档位置至少其一，冲突值标【已调整】/【已确认】）→ 提醒用户 ${routes.openspec} 确认。父代理是唯一清单作者，子代理工具失败不当事实，不为完整性重复派发。`;
    const nextLine = opts?.swarm
        ? `- 能力确认：planning_checklist_save 会冻结能力快照并返回安装/降级动作——逐项展示给用户，安装必须显式同意（planning_capability_install confirm=true），降级需说明；开干后不再探测/安装/提问。
- 草稿保存后你调 kanban_route{intent:'openspec',restoreRef:ref} 发起一次确认；系统确认成功后链路进入 executing，V 自动串行建卡 p→(pt)→w2→d→dt→w3；你不要自己执行。`
        : `- 能力确认：planning_checklist_save 会冻结能力快照并返回安装/降级动作——逐项展示给用户，安装必须显式同意（planning_capability_install confirm=true），降级需说明；${routes.openspec} 后不再探测/安装/提问。
- ${routes.openspec} 后链路进入 executing，V 自动串行建卡 p→(pt)→w2→d→dt→w3；你不要自己执行。`;
    return `
## 主 agent 铁律（看板工作流 v2）
- 你是计划者：只做需求澄清（grill-me）与最终收尾汇报；绝不执行任务本身。
- 最高护栏：只读仓库——禁止 git 操作、禁止 write/edit 任何仓库源码；只允许写 KB（planning_checklist_save）与临时目录兜底。
${confirmLine}
- 多子仓工作区：把规划调研确认的目标仓绝对路径按交付顺序写入 planning_checklist_save 的 draft.repoPaths；第一项是主仓，其余是附加交付；不要依赖字母序探测。
- 工作树：按用户指定的目录逐仓填写 draft.targetRepos[].executionDir（工作区内绝对路径或相对工作区的路径），自定义路径时省略 executionMode 和 worktreeName。未指定位置且交付分支不同于基线分支时，默认使用工作区下 .worktree/仓库名/分支名（斜杠替换为短横线）。由系统审批后创建、绑定、复用或迁移；不要自行执行 Git 写操作。
- 分支语义：baseBranch 是检出基准，targetBranch 是交付分支，mergeTarget 是合入目标；mergeTarget: null 表示不合入，此时 featurePushRequired 必须为 false。仓库 HEAD 仅是 baseBranch 候选，须按用户确认填写，不作为交付分支或合入目标。
- 测试方向：记录用户验收要求及现有测试方法。系统只读核对仓库基线与 runner 来源。没有可核实的方法时记录原因和证据，待补齐再发起开工确认。文件级验证方案由 P 制定，D 执行并留证。
- 运行中测试方法调整：D 按项目已有规范在原卡选择受控方法并留证；命令或 runner 变化不单独要求重新批准。环境问题多次尝试仍无法推进时按运行时中继处理。
- 运行中真实目标、验收、权限或依赖偏离：仅当看到原 D 卡的持久修订候选时，调用 kanban_approve_tdd_revision；工具会在本会话通过 Ask Me 展示差异和证据，取得用户明确确认后尝试同卡续跑。不得替用户作决定、重开需求链或另建 D 卡；确认和实际恢复分别以工具回执为准。
- 收到带 source.kind=dsh-swarm-revision-notice 的系统通知时，读取其中 chainId、taskId、candidateId，调用 kanban_approve_tdd_revision(candidateId) 打开 Ask Me；系统通知本身不是用户消息，也不是批准。只按 Ask Me 的明确选择与工具回执处理。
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
3. 仅 legacy 页（无机读段）才执行本步：消化该页内容，重建结构化 PlanningChecklist（spec 六段 + manifest + clarifications + doubts + risks（风险点，若有），requirementName 取页标题中【需求】后的名称；恢复重建时 clarifications 允许登记单条无澄清说明，如 {"q": "本轮无澄清（恢复重建）", "a": "<来源页或原因>"}，其余场景 clarifications 禁止为空）；重建时旧页若无来源信息，sources 录 [{type:'其他', url:'', note:'恢复重建，原页无来源'}]；仅确认用户未提供 PRD 时 prdCollection 才录 []；否则先补采并记录来源和缺口；
4. legacy 页重建后调 planning_checklist_save(checklist, restoreRef=<该候选页路径>) 回存（覆盖原页，勿产生重复页），成功后提示用户重新发送 ${routes.openspec} 确认。
禁止：跳过恢复直接建链建卡；猜测清单内容；把恢复失败归因于"重试/进程检查"之外的任何原因。
`;
const RECOVERY_NONE_GUIDANCE = (routes) => `
两条获取路由均无本需求的需求澄清清单（内存为空，知识库亦无匹配页）。
处理步骤（严格顺序）：
1. 消化当前对话上下文，判断需求澄清（grill-me 逐问收敛 + planning_research_code/doc/web 研究子代理的仓库事实）是否已完成但漏了保存动作；
2. 若已完成澄清——立即调 planning_checklist_save 保存清单；若尚未完成——先完成澄清（缺仓库事实则先派 planning_research_code/doc/web 子代理），再保存；重建时旧页若无来源信息，sources 录 [{type:'其他', url:'', note:'恢复重建，原页无来源'}]；仅确认用户未提供 PRD 时 prdCollection 才录 []；否则先补采并记录来源和缺口；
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
## 需求身份记录
新草稿必须填写清晰的 requirementName；恢复时按当前仓库与精确需求名定位候选，再由真实确认卡决定是否开工。不要为了保存草稿伪造 requirementConfirmation.confirmed，也不要把需求身份记录当成启动授权。
历史清单中的 requirementConfirmation 原样保留；同一需求 confirmed/rejected 冲突仍拒绝建链。历史未命名清单的恢复仍需专属身份记录，不能用来源备注或问题文本猜测身份。

`;
const ambiguousRecovery = (routes, candidates) => ({
    kind: 'openspec', approved: false, reason: 'checklist-ambiguous',
    recovery: 'kb', checklistCandidates: candidates,
    guidance: RECOVERY_AMBIGUOUS_GUIDANCE(routes, candidates),
});
function dirtyFileDigest(files) {
    return canonicalDigest([...files].sort());
}
async function verifyPlanningDirtyState(checklist, repoDir, expected, signal, movedFrom) {
    const dirty = planningDirtyFiles(repoDir);
    if (!dirty && repoDir === checklist.manifest.repo.localPath && !checklist.policyCandidate?.repo.baselineSha)
        return; // A greenfield primary has no Git status.
    if (dirty && dirtyFileDigest(dirty) === dirtyFileDigest(expected))
        return;
    // A failed later binding can leave an approved linked worktree under this checkout.
    // Exclude only that subtree on resume. Git otherwise collapses all siblings to .worktree/.
    const policy = checklist.startApprovalRef && checklist.executionContract?.policy.body;
    const binding = policy && approvedRepoBindings(policy).find(repo => repo.repoDir === repoDir);
    const execution = binding && approvedWorktreePath(binding);
    if (dirty && binding && execution) {
        const path = relative(repoDir, execution);
        const nested = path && path !== '..' && !path.startsWith('..' + sep);
        const registration = await checkRegisteredWorktree({
            targetRepoDir: repoDir, worktreeDir: execution, targetBranch: binding.targetBranch,
            baseBranch: binding.baseBranch, executionMode: binding.executionMode,
            executionDir: execution, worktreeName: binding.worktreeName, signal,
        });
        if (registration.kind === 'registered' && registration.workdir === execution && registration.branch === binding.targetBranch) {
            const remaining = nested ? planningDirtyFiles(repoDir, path) : dirty;
            if (remaining && dirtyFileDigest(remaining) === dirtyFileDigest(expected))
                return;
            // Moving the last linked checkout out of the repo removes its untracked directory entry.
            if (remaining && movedFrom && relative(repoDir, movedFrom).startsWith('.worktree' + sep)) {
                const absent = await lstat(movedFrom).then(() => false, error => error.code === 'ENOENT');
                if (absent && dirtyFileDigest(remaining) === dirtyFileDigest(expected.filter(file => file !== '.worktree/')))
                    return;
            }
        }
    }
    throw new Error('planning-dirty-state-changed');
}
const confirmationConflictRecovery = (routes, candidates) => ({
    kind: 'openspec', approved: false, reason: 'checklist-confirmation-conflict',
    recovery: 'kb', checklistCandidates: candidates,
    guidance: RECOVERY_CONFIRMATION_CONFLICT_GUIDANCE(routes, candidates),
});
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
const isReferenceUrl = (ref) => /^[a-z][a-z\d+.-]*:/i.test(ref);
function resolveRemoteChecklistRef(ref, config) {
    let pagePath = ref;
    if (isReferenceUrl(ref)) {
        let trusted = null;
        for (const pagePrefix of new Set([config.pagePrefix, 'projects/'])) {
            try {
                trusted = parseTrustedPlanningKbPageUrl(ref, { ...config, pagePrefix });
            }
            catch {
                trusted = null;
            }
            if (trusted)
                break;
        }
        if (!trusted)
            return null;
        pagePath = trusted.pagePath;
    }
    const allowed = isRepoChecklistRef(pagePath, config.repoSlug, config.pagePrefix)
        || isRepoChecklistRef(pagePath, config.repoSlug, 'projects/');
    if (!allowed)
        return null;
    const pagePrefix = pagePath.startsWith(config.pagePrefix) ? config.pagePrefix : 'projects/';
    return { pagePath, canonicalPath: `projects/${pagePath.slice(pagePrefix.length)}` };
}
/** Planning tools retired in 0.5.4: the old prefetch subagent was replaced by the official parent->child->parent research tools (planning_research_code / planning_research_doc / planning_research_web). */
const RETIRED_PLANNING_TOOLS = ['planning_prefetch', 'planning_prd_collect'];
export const RETIRED_PLANNING_TOOL_RECOVERY = 'planning_prefetch and planning_prd_collect were retired in 0.5.4. Recovery: upgrade dsh-swarm to >=0.5.4 and clean the residual persona registration (stale installed lib or leftover persona asset). Official research flow: parent agent -> planning_research_code / planning_research_doc / planning_research_web official subagents -> parent planning_checklist_save.';
/** Fail-closed assembly self-check: refuse a main-session tool surface that still exposes retired planning tools. */
export function assertNoRetiredPlanningTools(names) {
    const hits = RETIRED_PLANNING_TOOLS.filter((name) => names.includes(name));
    if (hits.length > 0) {
        throw new Error(`fail-closed: retired planning tool(s) still visible at main-session tool assembly: ${hits.join(', ')}. ${RETIRED_PLANNING_TOOL_RECOVERY}`);
    }
}
const CONTINUE_AUTH = '请由链所属原主会话用户核对当前中断，亲自发送 /kanban-continue <chainId> task <taskId> interruption <interruptionId>（阶段用 phase <phase> 替代 task <taskId>）。缺少当前 RPC 或匹配调用时停止，禁止代发或重放。';
const CONTINUE_RECOVERY = {
    'permission-denied': CONTINUE_AUTH,
    'historical-target': '历史链只读，停止续跑。',
    'terminal-target': '目标已是终态，停止续跑。',
    'real-blocker': '交由人工在看板核对依赖并正式处置阻塞；停止续跑，不用 continue 代替解锁。',
    'activity-unknown': '请宿主管理员核实旧会话、终端、作业和子代理是否已停止；活动不明时停止续跑。',
    'stale-interruption': '旧中断已失效，停止重放。',
    'ambiguous-target': '目标不唯一，停止并请用户确认任务或阶段。',
    unavailable: '目标或运行证据不可用，停止并请管理员核对宿主与看板。',
};
// Decorate only main-session definitions, inside schema validation and call budgets.
function withMainRecovery(tool) {
    return { ...tool, async execute(args, exec) {
            try {
                return await tool.execute(args, exec);
            }
            catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                if (error instanceof ToolArgsError || exec?.signal?.aborted || (error instanceof Error && error.name === 'AbortError'))
                    throw error;
                const hint = message.startsWith('permission denied') ? CONTINUE_AUTH
                    : '续跑结果未知，先查 kanban_chain 和 kanban_show 的运行状态并核对旧会话；停止重放。';
                throw Object.assign(new Error(message + '；' + hint, { cause: error }), { code: hint === CONTINUE_AUTH ? 'permission-denied' : 'outcome-unknown' });
            }
        } };
}
/** v2 主会话工具面：/plan: 捕获规划上下文（零副作用）→ planning_checklist_save 回写 → /openspec: 建链。
 *  工具面 = kanban_route + 只读 kanban 子集 + spec_card_view + planning 工具；
 *  无 spec_card_edit/approve、无 kanban_create/complete/block（主会话越权写由工具面裁剪 + 装配期退役自检双保险）。 */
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
    const localWiki = deps.localWikiClient ?? (kbMode === 'local' ? wiki : new LocalWikiClient(ensureLocalKbRoot()));
    const localWikiUnavailable = () => deps.localWikiUnavailable?.() ?? false;
    const wikiForRef = (ref) => ref.startsWith(LOCAL_CHECKLIST_PREFIX) ? localWiki : wiki;
    const caller = (exec) => exec === undefined
        ? { actor: 'human' } // Bare direct-call compatibility for tests.
        : resolveCaller(exec, undefined, ctx);
    const userQuestions = ctx.get('userQuestions');
    const contractPolicyApprovalAvailable = Boolean(deps.contractArtifactStore && typeof userQuestions?.ask === 'function');
    const mainTools = [];
    const openingChecklists = new Map();
    // Every capability here is main-session-only: resolveCaller() accepts only swarm/ptc
    // (top-level sessions) and kanban-* roles, so a tool registered on the shared (preset-
    // ancestor) registry would be visible to unrelated presets — the host's own `cordis`
    // included — and fail closed on every call. Register all of them on the owning agent's
    // scope instead, where reconcile() proves the identity first; plain test contexts
    // without a lifecycle keep the single shared registry.
    const registry = {
        register(tool) {
            mainTools.push(guardToolDefinition(tool));
        },
    };
    // 主会话 kanban 工具子集（无 create/complete/block）。2026-09-15 恢复能力：+ 人工恢复双工具
    //（kanban_reopen_chain / kanban_waive_review）——按 exec.agent 身份校验（服务层再校验 can()），
    // 角色 toolsets 名单不动（角色工具面零暴露）。
    const readOnly = new Set(['kanban_show', 'kanban_chain', 'kanban_list', 'kanban_comment', 'kanban_reopen_chain', 'kanban_waive_review']);
    const waiverHost = () => ({
        agents: ctx.get('agents'),
        terminals: ctx.get('terminals'),
        jobs: ctx.get('jobs'),
        subagents: ctx.get('subagents'),
    });
    for (const tool of buildKanbanTools(service, caller, () => ctx.get('agents'), undefined, undefined, undefined, undefined, waiverHost)) {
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
            planningBySession.delete(session.id);
        });
        ctx.effect(() => () => {
            runtimeUserInput.clearAll();
            policyApprovalContinuations.clear();
        });
    }
    registry.register(withMainRecovery(defineTool({
        name: 'kanban_continue',
        description: 'Continue one interrupted V2 target after the user explicitly asks to continue or resume. Exact `/kanban-continue <chainId> task <taskId> interruption <interruptionId>` remains supported; plain messages such as `继续完成工作` are accepted when exactly one interrupted task belongs to this main session. Never call this in response to a question about why work stopped. The tool accepts no target or actor arguments; it derives the target from persisted state and verifies the current raw user RPC and matching host tool call.',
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
            const exactProof = runtimeUserInput.resolve(sessionId, exec.callId, 'kanban_continue');
            let proof = exactProof;
            if (!proof) {
                const natural = runtimeUserInput.resolveNaturalMessage(sessionId, exec.callId, 'kanban_continue');
                const state = service.snapshotSync();
                const candidates = [...state.tasks.values()].filter(task => {
                    const chain = state.chains.get(task.chainId);
                    const current = state.runtime.currentByTarget.get(JSON.stringify(['task', task.chainId, task.id]));
                    return task.status === 'interrupted' && chain?.executionContractVersion === 2
                        && chain.ownerSessionId === sessionId && current?.interruptionId;
                });
                if (natural && candidates.length === 1) {
                    const task = candidates[0];
                    const current = state.runtime.currentByTarget.get(JSON.stringify(['task', task.chainId, task.id]));
                    const parsed = parseRoleRuntimeNaturalContinue(natural.text);
                    proof = {
                        ...natural,
                        target: { kind: 'task', chainId: task.chainId, taskId: task.id },
                        expectedInterruptionId: current.interruptionId,
                        ...(parsed?.continuationNote === undefined ? {} : { continuationNote: parsed.continuationNote }),
                    };
                }
                else if (natural && candidates.length > 1) {
                    throw new Error('当前有多个中断任务，无法从“继续”判断目标；请打开看板选择具体卡片后点击“继续恢复”。');
                }
            }
            if (!proof) {
                throw new Error('permission denied: an exact current user RPC command and matching tool call are required');
            }
            const continueHost = {
                agents: ctx.get('agents'),
                terminals: ctx.get('terminals'),
                jobs: ctx.get('jobs'),
                subagents: ctx.get('subagents'),
            };
            const result = await runtimeControlFor(service).continueFromMainUser(proof, continueHost);
            if (result.ok)
                return result;
            const guidance = result.code === 'permission-denied' ? CONTINUE_AUTH
                : '从看板、kanban_chain 或任务 kanban_show 核对当前中断。' + CONTINUE_RECOVERY[result.code]
                    + (['historical-target', 'terminal-target', 'real-blocker'].includes(result.code) ? '' : '仅确认仍可继续且旧活动已停止后，由原主会话用户针对当前中断重新发令。');
            return { ...result, guidance };
        },
    })));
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
        description: 'Review one exact D plan amendment for changed goals, acceptance scope, dependencies, permissions or environment effects. Runner-only method changes do not qualify. Only the owning top-level session can use this tool. It shows the archived old/new plan and evidence in Ask Me. User approval plus verified old-session quiescence applies the change and resumes the same D task; refusal or missing proof leaves it blocked. Arguments accept only candidateId.',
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
            const ownerSessionId = initial.chains.get(storedRequest.chainId)?.ownerSessionId;
            let callerSessionId;
            try {
                callerSessionId = planningSessionPrincipal(exec);
            }
            catch {
                return { ok: false, code: 'permission-denied', guidance: 'The current top-level session identity is unavailable; no approval was requested.' };
            }
            if (!ownerSessionId || ownerSessionId !== callerSessionId) {
                return { ok: false, code: 'permission-denied', guidance: 'Only this chain’s owning top-level session may request its Ask Me approval.' };
            }
            const ports = createContractRecoveryPorts({
                kanban: service, chainId: storedRequest.chainId, taskId: storedRequest.taskId, role: 'user',
            });
            let recovery = createContractRecovery(ports);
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
                if (isRunnerOnlyAmendment(currentPolicy, currentPlan.body, amendment.policy, amendment.plan.body)) {
                    return {
                        ok: false,
                        code: 'runner-only-amendment-not-required',
                        guidance: 'Runner or command changes do not need Ask Me approval. Use the source-backed project method path, or preserve evidence and continue through a runtime interruption if no supported method exists.',
                    };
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
                                header: 'D 目标/权限变更确认',
                                question: 'D 检测到真实目标、验收范围、依赖、权限、环境影响或验证证据类型偏离原批准内容。是否批准下方精确变更，并让原 D 卡继续？runner/命令选择按项目规范处理，不需要这项审批。拒绝、取消或超时都会保持原 D 卡阻塞。',
                                detail: JSON.stringify(presentation, null, 2),
                                options: [{ label: '批准变更并继续原 D 卡' }, { label: '拒绝并保持原卡阻塞' }],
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
                    if (answers[0].selected[0] === '拒绝并保持原卡阻塞') {
                        return { ok: false, code: 'declined', guidance: 'D remains blocked; no approval was recorded.' };
                    }
                    if (answers[0].selected[0] !== '批准变更并继续原 D 卡') {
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
                const host = {
                    agents: ctx.get('agents'),
                    terminals: ctx.get('terminals'),
                    jobs: ctx.get('jobs'),
                    subagents: ctx.get('subagents'),
                };
                const prepared = await runtimeControlFor(service).prepareRevisionApproval(candidateId, receipt, host);
                if (!prepared.ok) {
                    return {
                        ok: false, candidateId, taskId: storedRequest.taskId,
                        approvalPersisted: false,
                        code: `revision-${prepared.code}`,
                        guidance: `The exact Ask Me decision was not applied. D remains blocked. ${prepared.detail}`,
                    };
                }
                const latestState = service.snapshotSync();
                const latestRunEvent = latestState.events.findLast(event => event.taskId === task.id
                    && (event.kind === 'contract/run-recorded' || event.kind === 'contract/run-reconciled'));
                const latestRunValue = latestRunEvent?.payload['run'];
                const latestRunId = latestRunValue && typeof latestRunValue === 'object' && !Array.isArray(latestRunValue)
                    ? latestRunValue.id : undefined;
                const latestRun = typeof latestRunId === 'string' ? latestState.contracts?.runs.get(latestRunId) : undefined;
                if (!latestRun || latestRun.after.inputDigest !== storedRequest.codeDigest
                    || typeof provider.contractExecutionForTool !== 'function') {
                    return {
                        ok: false, candidateId, taskId: task.id, approvalPersisted: false,
                        code: 'revision-code-stale',
                        guidance: 'D remains blocked: the recorded revision snapshot or its production verifier is unavailable.',
                    };
                }
                let snapshotMatches = false;
                try {
                    const execution = await provider.contractExecutionForTool({
                        taskId: task.id, sessionId: task.sessionId,
                        agentCwd: latestRun.after.worktreeDir, action: 'red-capture',
                    });
                    try {
                        snapshotMatches = await execution.verifyRevisionSnapshot(latestRun);
                    }
                    finally {
                        await execution.dispose();
                    }
                }
                catch {
                    snapshotMatches = false;
                }
                if (!snapshotMatches || exec.signal?.aborted) {
                    return {
                        ok: false, candidateId, taskId: task.id, approvalPersisted: false,
                        code: exec.signal?.aborted ? 'cancelled' : 'revision-code-stale',
                        guidance: 'D remains blocked: the anchored worktree or its recorded inputs changed before approval could be applied.',
                    };
                }
                const approvedPorts = createContractRecoveryPorts({
                    kanban: service, chainId: storedRequest.chainId, taskId: storedRequest.taskId, role: 'user',
                    runtimeDispositionControl: prepared.control,
                });
                recovery = createContractRecovery(approvedPorts);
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
    // planning 工具（清单落库、证据核验与人工只读召回）
    for (const tool of buildPlanningTools({
        service, wiki: wiki, // local 模式为 LocalWikiClient（write/read/search 同面，双模式客户端）
        localWiki: localWiki,
        localWikiAvailable: () => !localWikiUnavailable(),
        getCaller: caller,
        tempDir: () => `${tmpdir()}/dsh-swarm-checklists`, // KB 不可达时的临时兜底，放系统临时目录（不落插件源码/核心存储目录）
        pagePrefix: configProvider.getEffective().wikiVault?.pagePrefix ?? 'projects/', // 生成的清单页路径保持在该客户端配置的命名空间内（避免 kb-rejected）
        kbMode: configProvider.mode, // 双模式：local 时 checklist/learning 落本地库命名空间（wiki/queries/checklists/、wiki/synthesis/learnings/）
        prefixRoutes: configProvider.getEffective().prefixRoutes,
        memoryEnabled: configProvider.getEffective().memory?.enabled ?? true,
        resolvePrimaryRepoDir: exec => planningBySession.get(planningCacheKey(exec))?.checklist?.manifest.repo.localPath,
        resolveWorkspaceDir(exec) {
            const captured = planningBySession.get(planningCacheKey(exec))?.workspaceDir ?? null;
            const current = exec?.agent?.session?.header?.cwd;
            if (captured && current && captured !== current && resolvePlanningRepoTarget(current, captured).kind !== 'resolved') {
                throw new Error('[workspace-mismatch] Capture the repository from the current session before saving. Recovery: keep the original /plan workspace and pass draft.repoPaths from planning research (first = primary), or rerun /plan from that repository.');
            }
            return captured;
        },
        flowMode: exec => planningBySession.get(planningCacheKey(exec))?.mode ?? null,
        tddPlanPreflight: preflightTddPlan,
        userQuestions,
        runtimeUserInput,
        policyApprovalContinuations,
        contractArtifactStore: deps.contractArtifactStore,
        v2AdmissionMode: () => configProvider.getEffective().contracts?.v2Admission ?? 'closed',
        ownerSessionId: 'session_main',
        planningCacheKey,
        onChecklistSaved({ ref, source, checklist }, exec) {
            const cur = planningBySession.get(planningCacheKey(exec)) ?? { workspaceDir: null, sessionId: 'session_main', checklist: null, checklistRef: null, checklistSource: null, requirementName: null };
            planningBySession.set(planningCacheKey(exec), { ...cur, checklist, checklistRef: ref, checklistSource: source });
        },
    }))
        registry.register(tool);
    // kanban_route：/plan: 捕获规划上下文；/openspec: 用清单建链；/sms 手动投递链报告（前缀路由注册时快照，用于工具描述）
    const { plan, openspec, learning, send } = configProvider.getEffective().prefixRoutes;
    registry.register(defineTool({
        name: 'kanban_route',
        description: `Route hub for dsh-swarm kanban workflow (NOT the built-in /plan plan mode). Two trigger forms. (1) PREFIX form — MUST be called when the human message starts with ${plan}, ${openspec}, ${learning}, or ${send}; omit intent. (2) INTENT form (swarm preset sessions) — MUST be called with intent when the human expresses: a hands-on development requirement → intent='plan'; a complete saved draft ready for its single human checklist-and-start confirmation → intent='openspec'; distill/retrospect lessons from a chain → intent='learning' (message = chainId or title words, may be empty = latest chain); deliver a chain report to the WeCom group, or free-form delivery of user-intent content → intent='send' (block notice: prefix message with 'blocked '). When intent is set, message = the user's raw words (no prefix). Ambiguous intent → do NOT call, ask the user instead. Semantics: ${plan} = zero side-effect + start grill-me (+ auto KB memory index); ${openspec} = present checklist-and-start confirmation for a saved draft, then create its chain only after approval; ${learning} = distill experience from a chain (evidence pack + planning_learning_save); ${send} = manually deliver a chain report to the WeCom group (bare = latest completed chain; '${send} blocked [chainId]' = resend block notice; bypasses imDelivery.enabled; the message body is composed by system code — never compose or repeat it, only relay the delivery status; any other non-empty message = free-form delivery: compose a fact-grounded body per the returned guidance and call sms_send (append ' -s' to the message or mention 私聊 for private chat)).`,
        parameters: { message: { type: 'string', required: true }, intent: { type: 'string', description: "swarm preset sessions: 'plan' | 'openspec' | 'learning' | 'send' — model-judged intent; omit for prefix-triggered calls" },
            restoreRef: { type: 'string', description: 'Exact saved KB pagePath, same-origin #/page link to a current-repository checklist, or temporary checklist reference; openspec only' } },
        output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
        async execute(args, exec) {
            if (caller(exec).actor !== 'human')
                throw new Error('permission denied: kanban_route；仅顶层主会话用户可发起，当前角色停止。');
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
            if (args.restoreRef && parsePrefix(routeMessage, routes).kind !== 'openspec')
                throw new Error('restoreRef is only valid for openspec');
            const plan = await handlePlanRoute(routeMessage, service, routes, 'session_main');
            if (plan.kind === 'plan') {
                const headerCwd = exec?.agent?.session?.header?.cwd ?? null;
                const workspaceDir = await resolveOrCreateWorkspace(ctx, headerCwd, '主 agent 会话');
                planningBySession.set(planningCacheKey(exec), { workspaceDir, sessionId: 'session_main', checklist: null, checklistRef: null, checklistSource: null, requirementName: plan.rest, mode: intent ? 'swarm' : 'prefix' });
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
            const performOpenChainFromContext = async (pctx) => {
                if (!pctx.workspaceDir) {
                    const headerCwd = exec?.agent?.session?.header?.cwd ?? null;
                    const workspaceDir = await resolveOrCreateWorkspace(ctx, headerCwd, '主 agent 会话（/openspec: 恢复）');
                    if (workspaceDir) {
                        pctx.workspaceDir = workspaceDir;
                        planningBySession.set(planningCacheKey(exec), pctx);
                    }
                }
                // 闸2：清单落库的仓库与当前工作区不一致 → 硬拦不建链（KB 页路径带 repoSlug 维度的前提是链与工作区同源）
                const localPath = pctx.checklist.manifest.repo.localPath;
                const targetWorkspaceDir = pctx.workspaceDir;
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
                }
                const temporary = isTemporaryChecklistRef(pctx.checklistRef, `${tmpdir()}/dsh-swarm-checklists`);
                const readbackRepoSlug = buildRepoSlug(localPath);
                const readbackConfig = {
                    baseUrl: wiki.baseUrl, repoSlug: readbackRepoSlug,
                    pagePrefix: configProvider.getEffective().wikiVault?.pagePrefix ?? 'projects/',
                };
                const readCurrent = async () => {
                    let text;
                    if (temporary) {
                        if (!(await lstat(pctx.checklistRef)).isFile())
                            throw new Error('checklist-ref-invalid');
                        text = await readFile(pctx.checklistRef, { encoding: 'utf8', signal: exec?.signal });
                    }
                    else {
                        const expectedRemoteRef = resolveRemoteChecklistRef(pctx.checklistRef, readbackConfig);
                        const readRef = expectedRemoteRef?.pagePath ?? pctx.checklistRef;
                        const page = await wikiForRef(readRef).read(readRef, exec?.signal);
                        if (page.path !== readRef) {
                            const returnedRemoteRef = expectedRemoteRef ? resolveRemoteChecklistRef(page.path, readbackConfig) : null;
                            if (!expectedRemoteRef || !returnedRemoteRef
                                || returnedRemoteRef.canonicalPath !== expectedRemoteRef.canonicalPath)
                                throw new Error('checklist-ref-invalid');
                            pctx.checklistRef = returnedRemoteRef.pagePath;
                        }
                        text = page.rawMd;
                    }
                    const parsed = parseChecklistJson(text).checklist;
                    if (!parsed)
                        throw new Error('saved-checklist-invalid');
                    if (parsed.manifest.repo.localPath !== localPath || resolvePlanningRepoTarget(targetWorkspaceDir, localPath).kind !== 'resolved')
                        throw new Error('workspace-mismatch');
                    return { parsed, text };
                };
                let selected = pctx.checklist;
                if (selected.status === 'draft' || selected.policyCandidate || selected.startApprovalRef || args.restoreRef) {
                    try {
                        selected = (await readCurrent()).parsed;
                    }
                    catch (error) {
                        return { kind: 'openspec', approved: false, reason: error instanceof Error ? error.message : 'checklist-read-failed',
                            guidance: '核对原清单引用、当前仓库与存储权限；恢复原件后在原会话重试一次，仍失败就停止并报告，不要覆盖清单。' };
                    }
                    if (canonicalDigest(planningDraftSnapshot(selected)) !== canonicalDigest(planningDraftSnapshot(pctx.checklist)) && selected.status !== 'draft') {
                        return { kind: 'openspec', approved: false, reason: 'saved-checklist-changed',
                            guidance: '原清单已变更，停止重放旧审批；请用户核对原引用和最新内容，重新确认后再启动。' };
                    }
                }
                const input = { workspaceDir: targetWorkspaceDir, checklist: selected, checklistRef: pctx.checklistRef, requirementName: pctx.requirementName };
                const owner = planningSessionPrincipal(exec);
                const admissionMode = configProvider.getEffective().contracts?.v2Admission ?? 'closed';
                const executionFacts = async (checklist, moves = {}) => {
                    if (caller(exec).actor !== 'human' || planningSessionPrincipal(exec) !== owner)
                        throw new Error('permission-denied');
                    const currentMode = configProvider.getEffective().contracts?.v2Admission ?? 'closed';
                    if (currentMode !== admissionMode)
                        throw new Error('planning-start-stale');
                    const live = await readRuntimeCapabilityFacts(exec?.agent);
                    if (PRESET_IDS.some(id => !live.registeredPresets.includes(id))
                        || (checklist.hardMcpDependencies ?? []).some(id => !live.mcpServers.includes(id)))
                        throw new Error('capability-required');
                    const headerWorkspace = exec?.agent?.session?.header?.cwd ?? targetWorkspaceDir;
                    if (resolvePlanningRepoTarget(headerWorkspace, checklist.manifest.repo.localPath).kind !== 'resolved')
                        throw new Error('workspace-mismatch');
                    await verifyPlanningDirtyState(checklist, checklist.manifest.repo.localPath, checklist.manifest.repo.dirtyFiles ?? [], exec?.signal, moves[checklist.manifest.repo.localPath]);
                    const evidence = await verifyPlanningEvidence(checklist.manifest.repo.localPath, checklist.manifest);
                    if (evidence.issues.length)
                        throw new Error('planning-evidence-changed');
                    const additional = [];
                    for (const repo of checklist.targetRepos?.slice(1) ?? []) {
                        const target = resolvePlanningRepoTarget(headerWorkspace, repo.path);
                        if (target.kind !== 'resolved' || target.targetDir !== repo.path)
                            throw new Error('workspace-mismatch');
                        await verifyPlanningDirtyState(checklist, repo.path, repo.dirtyFiles ?? [], exec?.signal, moves[repo.path]);
                        const check = await preflightTddPlan(repo.path, repo.baseBranch, checklist.tddPlan);
                        if (!check.ok || !check.baseline || check.baseline.sha !== repo.baselineSha)
                            throw new Error('planning-baseline-review-required');
                        additional.push(check);
                    }
                    return { live, additional, preflight: await preflightTddPlan(checklist.manifest.repo.localPath, resolveChecklistBaseBranch(checklist), checklist.tddPlan) };
                };
                const restoreStart = async (current) => {
                    if (!deps.contractArtifactStore || !current.checklist.startApprovalRef)
                        return null;
                    return inspectPlanningStart({ store: deps.contractArtifactStore, startRef: current.checklist.startApprovalRef,
                        checklist: current.checklist, checklistRef: current.checklistRef, sessionId: owner });
                };
                const confirmDraft = async (current, renew = false) => {
                    try {
                        if (!deps.contractArtifactStore || !userQuestions)
                            return { ok: false, reason: 'confirmation-service-unavailable' };
                        if (admissionMode === 'closed')
                            return { ok: false, reason: 'execution-contract-v2-closed' };
                        const { parsed: saved, text: sourceText } = await readCurrent();
                        if (saved.startApprovalRef && !renew) {
                            const proof = await restoreStart({ ...current, checklist: saved });
                            if (!proof || 'failure' in proof)
                                return { ok: false, reason: 'start-approval-invalid', failure: proof?.failure ?? 'artifact-unavailable' };
                            if (canonicalDigest(planningDraftSnapshot(saved)) === canonicalDigest(planningDraftSnapshot(current.checklist))) {
                                return { ok: true, checklist: saved, proof };
                            }
                        }
                        if (canonicalDigest(planningDraftSnapshot(saved)) !== canonicalDigest(planningDraftSnapshot(current.checklist))) {
                            return { ok: false, reason: 'saved-checklist-changed' };
                        }
                        if (unresolvedPrdErrors(saved).length)
                            return { ok: false, reason: 'checklist-invalid' };
                        if (saved.tddPlan?.plan)
                            return { ok: false, reason: 'planning-bootstrap-review-required' };
                        if (saved.tddPlan?.mode === 'unavailable')
                            return { ok: false, reason: 'planning-method-unresolved' };
                        const facts = await executionFacts(saved);
                        const before = facts.preflight;
                        if (!before.ok)
                            return { ok: false, reason: before.code };
                        const baselineSha = before.baseline?.sha ?? null;
                        const proposed = saved.policyCandidate ?? buildPlanningPolicyCandidate(saved, baselineSha);
                        const refreshed = planningDraftSnapshot(saved);
                        if (proposed.repo.baselineSha !== baselineSha) {
                            if (!baselineSha || !proposed.repo.baselineSha || saved.runnerScanRef)
                                return { ok: false, reason: 'planning-baseline-review-required' };
                            const repo = saved.manifest.repo.localPath;
                            const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
                            const git = (args) => execFileSync('git', args, { cwd: repo, env, timeout: 5000, stdio: 'ignore' });
                            try {
                                git(['merge-base', '--is-ancestor', proposed.repo.baselineSha, baselineSha]);
                            }
                            catch {
                                return { ok: false, reason: 'planning-baseline-review-required' };
                            }
                            const evidencePaths = new Set(saved.manifest.files.map(file => file.path));
                            for (const finding of saved.manifest.findings ?? [])
                                for (const anchor of finding.evidence)
                                    evidencePaths.add(anchor.path);
                            if (before.source.path)
                                evidencePaths.add(before.source.path);
                            if (evidencePaths.size) {
                                try {
                                    git(['--literal-pathspecs', 'diff', '--quiet', '--no-ext-diff', '--no-textconv', proposed.repo.baselineSha, baselineSha, '--', ...evidencePaths]);
                                }
                                catch {
                                    return { ok: false, reason: 'planning-evidence-changed' };
                                }
                            }
                        }
                        const candidate = { ...proposed, repo: { ...proposed.repo, baselineSha } };
                        refreshed.policyCandidate = candidate;
                        const approved = await requestPlanningStart({ checklist: refreshed, checklistRef: current.checklistRef, sessionId: owner,
                            policyCandidate: candidate, workspaceDir: current.workspaceDir ?? undefined, store: deps.contractArtifactStore, userQuestions,
                            execution: { agent: exec?.agent, signal: exec?.signal },
                            impact: { tddPlan: saved.tddPlan ?? null, tddPreflight: before, runnerScanArtifact: null,
                                capabilities: saved.capabilities, capabilityActions: [], targetBranch: saved.targetBranch ?? null } });
                        if (!approved.ok)
                            return approved;
                        let after;
                        try {
                            after = await executionFacts(saved);
                        }
                        catch {
                            return { ok: false, reason: 'planning-start-stale' };
                        }
                        if (exec?.signal?.aborted || canonicalDigest(facts) !== canonicalDigest(after)) {
                            return { ok: false, reason: 'planning-start-stale' };
                        }
                        const checkpoint = { ...approved.checklist, startApprovalRef: approved.startRef };
                        const body = formatChecklistBody(checkpoint);
                        let stage = 'readback-unavailable';
                        const readback = await withPlanningChecklistWrite(current.checklistRef, async () => {
                            if (exec?.signal?.aborted || (await readCurrent()).text !== sourceText)
                                return null;
                            stage = 'write-uncertain';
                            if (temporary)
                                await replaceTemporaryChecklist(current.checklistRef, body, exec?.signal);
                            else
                                await wikiForRef(current.checklistRef).write(current.checklistRef, body, exec?.signal);
                            stage = 'readback-unavailable';
                            return (await readCurrent()).parsed;
                        }).catch(() => ({ failure: stage }));
                        if (exec?.signal?.aborted)
                            return { ok: false, reason: 'cancelled' };
                        if (readback && 'failure' in readback)
                            return { ok: false, reason: 'planning-start-readback-invalid', failure: readback.failure };
                        if (!readback)
                            return { ok: false, reason: 'planning-start-stale' };
                        if (!readback.startApprovalRef || canonicalDigest(readback.startApprovalRef) !== canonicalDigest(approved.startRef))
                            return { ok: false, reason: 'planning-start-readback-invalid', failure: 'checkpoint-mismatch' };
                        const proof = await restoreStart({ ...current, checklist: readback });
                        if (!proof || 'failure' in proof)
                            return { ok: false, reason: 'planning-start-readback-invalid', failure: proof?.failure ?? 'artifact-unavailable' };
                        planningBySession.set(planningCacheKey(exec), { ...pctx, checklist: readback });
                        return { ok: true, checklist: readback, proof };
                    }
                    catch (error) {
                        return { ok: false, reason: error instanceof Error ? error.message : 'planning-start-failed' };
                    }
                };
                const r = await handleOpenspecRoute(routeMessage, service, configProvider.getEffective().prefixRoutes, input, owner, {
                    confirmDraft, restoreStart,
                    validateStart: async (current, proof) => {
                        try {
                            const authoritative = (await readCurrent()).parsed;
                            const facts = await executionFacts(current.checklist, proof.worktreeMoves);
                            return !exec?.signal?.aborted && facts.preflight.ok
                                && (facts.preflight.baseline?.sha ?? null) === current.checklist.executionContract?.policy.body.repo.baselineSha
                                && canonicalDigest(authoritative) === canonicalDigest(current.checklist);
                        }
                        catch {
                            return false;
                        }
                    },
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
                    guidance: KANBAN_HANDOFF_RULE(configProvider.getEffective().prefixRoutes, { swarm: planningBySession.get(planningCacheKey(exec))?.mode === 'swarm' }) + '\n\n' + buildOpenspecNarrationRule({ chainId: r.chainId, specCardId: r.specCardId, firstCard: r.firstCard }),
                };
            };
            const openChainFromContext = (pctx) => {
                const key = pctx.checklistRef;
                let owner;
                try {
                    owner = planningSessionPrincipal(exec);
                }
                catch {
                    return performOpenChainFromContext(pctx);
                }
                const running = openingChecklists.get(key);
                if (running)
                    return running.owner === owner ? running.operation : Promise.resolve({
                        kind: 'openspec', approved: false, reason: 'checklist-confirmation-in-progress',
                        guidance: '另一会话正在确认同一清单，停止重复开工；等待原会话结果并核对看板，确认未建链后再由原会话处理。',
                    });
                const operation = performOpenChainFromContext(pctx).finally(() => openingChecklists.delete(key));
                openingChecklists.set(key, { owner, operation });
                return operation;
            };
            // 路由1（内存）：planningBySession 命中 → 直接建链
            const pctx = planningBySession.get(planningCacheKey(exec));
            if (!args.restoreRef && pctx?.checklist && pctx.checklistRef) {
                // 恢复补捕①：内存有清单但 workspaceDir=null（主 agent 重启后清单经 KB 恢复、异常态）→
                // 从 exec.agent.session.header.cwd 捡回工作区（已有值绝不重解析，不重复弹 ask）。
                return await openChainFromContext({ ...pctx, checklist: pctx.checklist, checklistRef: pctx.checklistRef });
            }
            // 路由2（知识库）：内存丢失（插件重启）→ 优先机读恢复（2026-09-21 矫正）：候选页尾含无损 JSON 段
            // → extractChecklistJson 提取 → 灌内存 → 当场建链（LLM 零参与，杜绝读页重建的失真/双重编码/回存绕路）；
            // 无段/损坏/校验不过（legacy 页）→ 回退既有 LLM 读页重建+回存流程。搜不到/不可达 → 两条路皆空。
            // 恢复补捕②：无内存条目或工作区未捕获 → 从 header.cwd 捡回，写入 planningBySession。
            if (!planningBySession.get(planningCacheKey(exec))?.workspaceDir) {
                const headerCwd = exec?.agent?.session?.header?.cwd ?? null;
                const workspaceDir = await resolveOrCreateWorkspace(ctx, headerCwd, '主 agent 会话（/openspec: 恢复）');
                if (workspaceDir) {
                    const cur = planningBySession.get(planningCacheKey(exec)) ?? { workspaceDir: null, sessionId: 'session_main', checklist: null, checklistRef: null, checklistSource: null, requirementName: null };
                    planningBySession.set(planningCacheKey(exec), { ...cur, workspaceDir });
                }
            }
            const stored = planningBySession.get(planningCacheKey(exec));
            if (args.restoreRef) {
                let ref = args.restoreRef;
                const workspace = exec?.agent?.session?.header?.cwd ?? stored?.workspaceDir ?? null;
                const pagePrefix = configProvider.getEffective().wikiVault?.pagePrefix ?? 'projects/';
                const temporary = isTemporaryChecklistRef(ref, `${tmpdir()}/dsh-swarm-checklists`);
                const localChecklist = ref.startsWith(LOCAL_CHECKLIST_PREFIX);
                let requestedRemoteRef = null;
                let referenceConfig;
                if (workspace && !temporary && !localChecklist) {
                    for (const repoSlug of planningRepoSlugs(workspace)) {
                        referenceConfig = { baseUrl: wiki.baseUrl, repoSlug, pagePrefix };
                        requestedRemoteRef = resolveRemoteChecklistRef(ref, referenceConfig);
                        if (requestedRemoteRef)
                            break;
                    }
                }
                if (isReferenceUrl(ref)) {
                    if (!requestedRemoteRef)
                        return { kind: 'openspec', approved: false, reason: 'restore-ref-invalid',
                            guidance: 'restoreRef 链接必须来自当前配置的 Wiki，并指向当前仓库的 checklists 页面；也可传 planning_checklist_save 返回的 pagePath。' };
                    ref = requestedRemoteRef.pagePath;
                }
                else if (requestedRemoteRef) {
                    ref = requestedRemoteRef.pagePath;
                }
                let page;
                try {
                    if (temporary) {
                        if (!(await lstat(ref)).isFile())
                            return { kind: 'openspec', approved: false, reason: 'temp-checklist-expired',
                                guidance: '临时草稿已过期。请重新 planning_checklist_save，并使用返回的新 ref。' };
                        page = { path: ref, rawMd: await readFile(ref, 'utf8') };
                    }
                    else {
                        const pageWiki = ref.startsWith(LOCAL_CHECKLIST_PREFIX) ? localWiki : wiki;
                        page = await pageWiki.read(ref, exec?.signal);
                        if (page.path !== ref) {
                            const returnedRemoteRef = referenceConfig ? resolveRemoteChecklistRef(page.path, referenceConfig) : null;
                            if (!requestedRemoteRef || !returnedRemoteRef
                                || returnedRemoteRef.canonicalPath !== requestedRemoteRef.canonicalPath) {
                                return { kind: 'openspec', approved: false, reason: 'checklist-readback-path-mismatch',
                                    guidance: 'KB 回读页面与 restoreRef 不同；只接受当前仓库同一需求清单页面。' };
                            }
                            ref = returnedRemoteRef.pagePath;
                            requestedRemoteRef = returnedRemoteRef;
                        }
                    }
                }
                catch (error) {
                    return { kind: 'openspec', approved: false, reason: error instanceof Error ? error.message : 'checklist-read-failed',
                        guidance: '保留原清单和审批，核对 restoreRef 与原存储读取权限。本地清单不走远端查询；恢复后在原会话用原引用重试一次，仍失败就停止并报告，不要覆盖清单。' };
                }
                const checklist = parseChecklistJson(page.rawMd).checklist;
                if (!checklist)
                    return { kind: 'openspec', approved: false, reason: 'checklist-invalid',
                        guidance: '清单机读段缺失或损坏。请用干净内容重新 planning_checklist_save。' };
                const manifestRepo = checklist.manifest?.repo?.localPath;
                if (typeof manifestRepo !== 'string' || !manifestRepo.trim())
                    return { kind: 'openspec', approved: false,
                        reason: 'workspace-unknown-after-ref-read', guidance: '清单未记录仓库路径；请重新保存清单。' };
                let target = resolvePlanningRepoTarget(manifestRepo);
                if (target.kind !== 'resolved' && workspace)
                    target = resolvePlanningRepoTarget(workspace, manifestRepo);
                if (target.kind !== 'resolved')
                    return { kind: 'openspec', approved: false, reason: 'workspace-unknown-after-ref-read',
                        guidance: '清单记录的仓库当前不可用；请恢复目标仓库后重试。' };
                if (workspace) {
                    const current = resolvePlanningRepoTarget(workspace, manifestRepo);
                    if (current.kind !== 'resolved')
                        return { kind: 'openspec', approved: false, reason: 'workspace-mismatch',
                            guidance: '当前会话工作区与清单仓库不一致；请切回目标仓库。' };
                }
                const repoSlug = buildRepoSlug(target.targetDir);
                const validRef = !temporary && !ref.startsWith(LOCAL_CHECKLIST_PREFIX)
                    && (isRepoChecklistRef(ref, repoSlug, 'projects/') || isRepoChecklistRef(ref, repoSlug, configProvider.getEffective().wikiVault?.pagePrefix ?? 'projects/'));
                if (!temporary && !ref.startsWith(LOCAL_CHECKLIST_PREFIX) && !validRef) {
                    return { kind: 'openspec', approved: false, reason: 'legacy-ref-unsupported',
                        guidance: '该旧 ref 不属于当前清单仓库。请用 planning_checklist_save 原地更新旧 ref，并使用返回的新 ref。' };
                }
                return await openChainFromContext({ sessionId: 'session_main', workspaceDir: workspace ?? target.targetDir,
                    mode: intent ? 'swarm' : 'prefix', checklist, checklistRef: ref, checklistSource: temporary ? 'temp' : ref.startsWith(LOCAL_CHECKLIST_PREFIX) ? 'local-kb' : 'kb',
                    requirementName: checklist.requirementName ?? null });
            }
            const routeRest = parsePrefix(routeMessage, configProvider.getEffective().prefixRoutes).rest;
            const requirementHint = (/^(确认(?:执行|开工|启动)?|开干|开跑|开工|开始|go)$/i.test(routeRest.trim()) ? '' : routeRest)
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
                    const d = await wikiForRef(cpath).read(cpath);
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
            const slugs = captured ? new Set(planningRepoSlugs(captured)) : null;
            const phaseOne = slugs ? identities.filter(({ identity, checklist }) => identity && slugs.has(identity.repoSlug) && identity.repoSlug === buildRepoSlug(checklist.manifest.repo.localPath)) : identities;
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
                const cur = planningBySession.get(planningCacheKey(exec)) ?? { workspaceDir: null, sessionId: 'session_main', checklist: null, checklistRef: null, checklistSource: null, requirementName: null };
                const rpctx = { ...cur, mode: cur.mode ?? (intent ? 'swarm' : 'prefix'), checklist: machineRestored.checklist, checklistRef: machineRestored.path, checklistSource: machineRestored.path.startsWith(LOCAL_CHECKLIST_PREFIX) ? 'local-kb' : 'kb', requirementName: machineRestored.checklist.requirementName ?? null };
                planningBySession.set(planningCacheKey(exec), rpctx);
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
    // Retirement guard (fail-closed): a non-official build or residual persona
    // registration can still expose retired planning tools. Enumerating the shared
    // registry is best-effort; hosts without schemas() still get the authoritative
    // mainTools check above. Scope registration never runs on a contaminated surface.
    const visibleNames = new Set(mainTools.map((tool) => tool.name));
    const globalSchemas = globalRegistry.schemas;
    if (typeof globalSchemas === 'function') {
        try {
            const schemas = globalSchemas.call(globalRegistry);
            if (Array.isArray(schemas)) {
                for (const schema of schemas) {
                    const name = schema?.name;
                    if (typeof name === 'string')
                        visibleNames.add(name);
                }
            }
        }
        catch { /* shared registry enumeration is best-effort; mainTools check stays authoritative */ }
    }
    assertNoRetiredPlanningTools([...visibleNames]);
    registerPlanningChildToolScope(ctx);
    registerMainToolScopes(ctx, globalRegistry, mainTools);
    console.info('[dsh-swarm] main-session tools registered (v2: kanban_route + planning + spec/TDD preflight-amend + read-only kanban + explicit runtime continue)');
}
/** 需求调查子代理工具面裁剪：agent/created 时按统一身份判定裁剪继承工具面。 */
export function registerPlanningChildToolScope(ctx) {
    if (typeof ctx.on !== 'function')
        return;
    const agents = () => ctx.get('agents');
    const deps = {
        readPreset: (agent) => activeSessionPresetOf(ctx, agent),
        readParentPreset: (agent) => activeSessionPresetOf(ctx, agent),
        resolveParentAgent: (sessionId) => {
            try {
                return agents()?.get?.(sessionId);
            }
            catch {
                return undefined;
            }
        },
    };
    ctx.on('agent/created', ({ agent }) => {
        if (!isPlanningResearchChild(agent, deps))
            return undefined;
        const childCtx = agent.ctx;
        const tools = childCtx?.tools;
        if (!childCtx || !tools || typeof tools.schemas !== 'function' || typeof tools.restrict !== 'function') {
            throw new Error('planning child tool scope unavailable');
        }
        const childScope = scopeOf(childCtx);
        if (childScope !== agent)
            throw new Error('planning child scope identity mismatch');
        const inheritedScope = scopeParentOf(childScope);
        if (!inheritedScope)
            throw new Error('planning child inherited scope unavailable');
        // restrict() filters inherited registrations, not child-owned tools; the latter
        // are separately checked by the planning child execution guard.
        const inherited = tools.schemas(inheritedScope).map((schema) => schema.name);
        const disposeRestriction = tools.restrict({ allow: inherited.filter((name) => PLANNING_CHILD_ALLOWED_TOOLS.includes(name)) });
        if (typeof disposeRestriction !== 'function')
            throw new Error('planning child tool restrict unavailable');
        // PTC executes arbitrary programs, so a restricted child must use native tool
        // dispatch rather than exposing the run_code transport around its guard.
        if (tools.schemas(childScope).some((schema) => schema.name === 'run_code')) {
            if (typeof tools.presentAs !== 'function' || typeof tools.presentAs('native') !== 'function') {
                throw new Error('planning child native tool presentation unavailable');
            }
        }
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
