import { KanbanService } from '../domain/kanban-service.js';
import { parsePrefix } from './prefix-router.js';
import type { SpecCard, SpecCardAttachment } from '../domain/types.js';
import { DEFAULT_PREFIX_ROUTES, type PrefixRoutes } from '../config.js';

/** 阶段 0 规划引导：命令串从 config 派生，/openspec: 改名时文案自动跟随。
 *  提问节奏与 skills/grill-me/SKILL.md 对齐：官方 frontier 分轮制（整批问 + 推荐答案 + 答复后解锁下一轮）；
 *  需求澄清十规则：来源必挂 + PRD 采集 + 范围边界 + 人话 + 仓库事实/缺口暂停 + 收敛录入铁律（含决策可追溯）；
 *  收敛产物仍为 planning_checklist_save（KB 清单是建链数据源）。 */
export function buildPlanningGuidance(routes: PrefixRoutes, opts?: { swarm?: boolean; defaultBranch?: string | null; contractPolicyApproval?: boolean }): string {
  // 第 8 条按形态分叉：前缀 = 教学旧命令收尾（收尾句不变）；swarm = 确认闸语义（不提旧命令，与 KANBAN_HANDOFF_RULE swarm 确认闸对齐）。
  const finish = opts?.swarm
    ? `9. 收尾（确认闸）：清单落库后向用户征求确认；仅当用户回复含明确肯定语义（确认/开干/开跑/开始/go 等）才调 kanban_route{intent:'openspec'} 建链开跑；模糊回复视为未确认，继续澄清。`
    : `9. 收尾：提醒用户以 ${routes.openspec} 确认执行结束规划阶段——${routes.openspec} 会从清单建链并自动串行执行。`;
  const branchHint = opts?.defaultBranch?.trim();
  const targetBranchRule = branchHint
    ? `8. 目标分支确认：用户指定优先；当前仓库探测到 origin 默认分支「${branchHint}」，只作为候选，必须向用户确认后才能采用；若用户选择其他分支，以用户确认值为准。把最终确认值原样写入 planning_checklist_save 的 targetBranch；未确认前继续澄清，不建链，禁止猜测。`
    : '8. 目标分支确认：用户指定优先；当前仓库未能探测默认分支，必须向用户询问目标分支并获得明确确认。把最终确认值原样写入 planning_checklist_save 的 targetBranch；未确认前继续澄清，不建链，禁止猜测。';
  const policyApprovalRule = opts?.contractPolicyApproval
    ? '7.5 执行策略候选：有显式来源的 PolicyBody 才作为 policyCandidate 提交，与清单一并保存。逐项核对 repo/已确认目标分支/user_stories/TDD 依赖/源文件；未知项保持未知，不猜测验收目标、runner约束、缺口、push、依赖或环境影响。planning_checklist_save 会把候选原文与影响展示给主会话用户，经当前 userQuestions 适配器明确批准并由注入的 ContractArtifactStore 读回后才保存。取消、超时、错误或服务缺失不保存。已批准执行策略在 /openspec 仍被阻断，v2 建链待 T16。'
    : '7.5 v2 执行策略批准服务未注入：不要传入伪造 executionContract，不要声称已经形成 v2 批准；当前只按兼容清单流程保存。';
  return `
# 阶段 0 规划对话（v5：grill-me frontier 分轮 + 需求澄清十规则）
1. 需求来源必挂：起手记录需求来源（TAPD/Jira/其他链接）；确无来源也要显式记录「无来源+原因」，不许空。同时判定是否绿地（目标目录不存在或尚无 .git）：是 → 清单声明 greenfield:true（D 阶段将 git init 建仓），否则不声明。
1.1 来源获取：有 TAPD ID：优先用可见的 Tapd MCP 获取需求，失败或不可见时用 CDP；记录实际获取途径和结果。工具不可见不是需求缺失。
2. PRD 链接必采集：用户给了 PRD/需求文档链接，必须先调 planning_prd_collect 逐条采集（一条链接一次调用，多条可并行），采集完成前不得进入 grill-me 提问。采集失败（blocked）立即停下，把工具返回的 guidance 按类转告用户：登录态→请用户自行登录后重采；缺技能→引导安装（带登录态浏览器 huashu-chrome / CDP 兜底 web-access / 企微 wecom-docs / 飞书 lark）；404→请用户提供有效链接。用户解决后继续未完成的采集。对明确的参数或格式错误，只能在既有授权的只读通道内按原始诊断最多修正一次；相同错误不再重试。登录态、404、权限拒绝、工具能力缺失、来源不可信或 KB 写入失败时停止该来源采集，报告已尝试通道、实际错误类别和可操作下一步。禁止盲猜页面内容、禁止跳过，也不得切换到未经验证或未授权的通道。采集不完整时不得开始澄清或保存。
3. 范围边界：起手明确「范围内/范围外」清单，尤其需求文档中标注多但用户未点名的部分，逐条确认纳入与否。
4. 需求澄清（grill-me，frontier 分轮）：把计划映射为设计决策树——每轮只问当前前提已就绪的问题（frontier），整批问出：编号 + 每问附推荐答案；等用户全部答复后重算 frontier 再发下一轮。先澄清目的、约束、成功标准，逐支拷问直至用户"没有任何疑问"。
5. 人话硬规则：问题正文与选项必须通俗；术语避不开时首次出现括号一句话解释；发问前自检「不懂本仓库的人能直接回答吗」，不能就重写。
6. 仓库事实（planning_prefetch）与缺口暂停：事实自查是规划者的职责——涉筛选字段/列表字段/取数 hook/组件选型，先调只读子代理查证仓库（存在/可复用/复用+转化），推荐答案言出有据，不拿可自查的问题问用户；澄清中发现信息缺口 → 停止提问 → 先调 planning_prefetch 补齐 → 再继续，不边猜边问。每功能点先查仓库同类实现，可复用优先复用。默认一个 code task；只有多个事实面能彼此独立查证时，才按事实域将 tasks[] 一次并发派出。每个任务的 scope 必须独立且不重叠，不得依赖本次并行兄弟尚未返回的 findings；扇出上限 code≤2/doc≤2/total≤4。后续调用复用本轮 /plan 已返回的 findings，只补查仍缺少的独立事实。Doc 子代理只查仓库文档；知识库证据由规划父会话通过 scoped planning_memory_recall 按需读取。返回的 findings 是唯一源码依据，主 agent 不自行读源码。工具返回 retriable:true（空参、跨仓库等参数错）时必须立即按 nextAction 修正重跑，不得把该返回当结果、不得向用户汇报预取失败；返回 partial:true 时 failedTasks[] 是已知事实缺口，补齐后才能进入收敛。
6.1 取证范围：检索代码：可见时优先用 Semble/Codegraph，缺失时用本地搜索；工具失败时同样回退。Semble/Codegraph 仅定位候选文件，本地搜索回退也由只读 planning_prefetch 子代理执行；源码事实须经只读预取子代理核验并写入 findings，主 agent 只消化返回的证据。Doc 预取必须匹配本次需求/变更；旧的同名 OpenSpec 目录仅作历史参考，除非证据确认它就是当前变更。
6.2 截断预取取证：planning_prefetch 返回 truncated 与 pagePath 时，先核对 compact findings 是否能支持每条必需结论；仅当有必需结论仍缺证时，才用 planning_memory_recall({path: 原样 pagePath, offset: 0, limit: 8000}) 读取。path 模式每次最多返回 8000 个 Unicode code point；如仍需后续证据且 hasMore=true，按返回的 nextOffset 继续读取，不重读已返回区间、不重建 pagePath、不调用非作用域知识库工具。若 planning_memory_recall 返回 ok:false，不得把该页当成已读。逐条核对已有 manifest.findings：若 findings 已能支撑每条必需结论，可继续并记录全文未读取；若任何必需事实缺证，停止澄清与保存，报告具体缺失的事实和证据，补齐后再继续。
7. 收敛（planning_checklist_save）：把结论写成结构化需求澄清清单存入 KB（KB 不可达自动兜底临时目录）。录入铁律：每条问答含完整决策正文（字段名/接口路径/枚举值/组件名/位置规则），禁止「按推荐」「同上」等指代不明缩写（代码硬闸会拒收）；sources（需求来源）/ prdCollection（每条 PRD 链接的采集状态）必填；后端未就绪项统一登记 placeholders（占位对象/占位值/替换方式），集中声明避免逐点重复讨论。每条决策可追溯（问答编号/仓库源码路径/接口文档位置至少其一）；原始文档值与确认决策冲突处必须标【已调整】/【已确认】，未确认值不录或显式标「待确认」——无来源记录的决策会被视为 agent 自行默认。
7.1 能力确认（同一决策窗口）：hardMcpDependencies 只列本需求缺失就无法继续的 tapd/semble/codegraph；可省略或 []，均表示无硬依赖，可选工具不写入 hardMcpDependencies。不注入全量 MCP 或完整 skill 正文。落库返回的能力快照与安装/降级动作要逐项展示给用户；安装必须显式同意后再调 planning_capability_install（confirm=true），降级需说明影响；hard 依赖缺失时落库会直接拒绝，按返回修法处理。开干后不再探测、不安装、不提问。
7.2 TDD 证据探测（复用 planning_prefetch，无 detector/catalog）：提交 facts[] 明确检查语言/构建清单、包管理器/锁文件、测试 scripts、测试配置/目录与现有用例位置、CI 测试命令；每点返回 manifest.findings 的结论、路径/行号/原文证据，缺失项也记录查找范围与缺失事实。多语言按受影响部分分别探测，优先复用既有集成命令。
7.3 TDD 计划（同一决策窗口）：新保存必填 tddPlan.version=1 与 tddPlan.mode。已有 runner：复用现有测试命令，不再请用户选择框架；以实际 scripts/config/CI 证据填 mode='tdd' 与 existingRunner{runner,command,source,testPattern,evidence}，不迁移。无 runner：依据语言/框架证据推荐主流可运行方案，按改动最少原则给 plan{runner,command,source,devDependencies,writeFiles,testFiles,implementationFiles,testSkeleton,installCommand,probeCommand}；确认后用 mode='tdd' 并填 plan.runner，不因尚待确认而填 unavailable。示例而非封闭清单：Vue/Vite→Vitest、React/Vite→Vitest + Testing Library、Node→node:test/Vitest/Jest、Python→pytest、Go→go test、Rust→cargo test、JVM→JUnit、.NET→xUnit/NUnit；Vite 系默认 Vitest。展示仓库证据、新增依赖、测试配置与启动命令的影响，只问一次是否接受推荐方案，不让用户从空白框架清单挑选。writeFiles 每项含 path/content/sha256，implementationFiles 无新增源码填 []，命令用 argv，source 用安全相对路径#锚点。纯文档/配置用 mode='tdd',docsOnly=true，不带 existingRunner/plan；无现成 runner、多语言本身均不足以 unavailable，只有无安全可运行路径的具体证据才填 mode='unavailable',unavailable{reason,evidence}，不带 existingRunner/plan/docsOnly=true。不使用的分支省略，不写 null。两 runner 分支同时存在时 existingRunner 优先。计划连同证据展示给用户，开干即冻结，链内零提问。
7.4 保存纠错：schema/domain 失败按返回字段路径逐项修正后再提交，禁止相同无效载荷原样重试；修正后仍失败则汇总剩余字段错误，重新生成清单或请用户介入，停止自动重复调用。
${policyApprovalRule}
${targetBranchRule}
${finish}
护栏：规划期只读仓库，禁止任何 git/源码写入；只写 KB 与临时目录。
`;
}

export function validateSpecCardForApproval(card: SpecCard): string[] {
  const missing: string[] = [];
  const s = card.sections;
  if (typeof s.problem !== 'string' || !s.problem.trim()) missing.push('problem');
  if (typeof s.solution !== 'string' || !s.solution.trim()) missing.push('solution');
  if (!Array.isArray(s.user_stories) || s.user_stories.length === 0) missing.push('user_stories');
  if (typeof s.testing !== 'string' || !s.testing.trim()) missing.push('testing');
  if (typeof s.out_of_scope !== 'string' || !s.out_of_scope.trim()) missing.push('out_of_scope');
  if (!card.attachments.some((a) => a.kind === 'file-prefetch')) missing.push('attachments:file-prefetch');
  return missing;
}

export function buildPlanningContext(chainId: string, card: SpecCard, attachments: SpecCardAttachment[], routes: PrefixRoutes = DEFAULT_PREFIX_ROUTES): string {
  return [
    `# 规划上下文 chain=${chainId} specCard=${card.id}`,
    buildPlanningGuidance(routes),
    `## 当前规格卡\n${JSON.stringify(card.sections, null, 2)}`,
    `## 仓库事实附件\n${attachments.map((a) => `${a.name}: ${a.ref}`).join('\n') || '(无)'}`,
  ].join('\n\n');
}

export async function approveIfReady(
  message: string,
  service: KanbanService,
  cfg: PrefixRoutes,
  specCardId: string,
): Promise<{ ok: true; card: SpecCard } | { ok: false; missing: string[]; guidance: string }> {
  const parsed = parsePrefix(message, cfg);
  if (parsed.kind !== 'openspec') return { ok: false, missing: ['prefix'], guidance: buildPlanningGuidance(cfg) };
  const state = await service.snapshot();
  const card = state.specCards.get(specCardId);
  if (!card) return { ok: false, missing: ['spec-card'], guidance: buildPlanningGuidance(cfg) };
  if (card.status === 'approved') return { ok: true, card };
  const missing = validateSpecCardForApproval(card);
  if (missing.length > 0) {
    return { ok: false, missing, guidance: buildPlanningGuidance(cfg) };
  }
  const approved = await service.approveSpecCard(specCardId, 'human');
  return { ok: true, card: approved };
}
