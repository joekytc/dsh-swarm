import type { VPhase } from './phase-model.js';
import type { TddPlanV1 } from '../domain/tdd-plan.js';
import type { Role, Task } from '../domain/types.js';
import { heartbeatGuidanceSection } from './heartbeat-guidance.js';

const LEGACY_ROLE_INSTRUCTIONS: Readonly<Record<'p' | 'pt' | 'w' | 'dt', readonly string[]>> = {
  p: [
    '- 基于批准规格和父任务交接写出 proposal.md/design.md/tasks.md；仓库事实不足时只读查证，不查外网。',
    '- 交接 metadata 带 artifacts_path 绝对路径、合法 pt_decision 与 checklist_contract(v1)。needed=true/false 均写具体 reason；按实现包和实质风险判断，不以文档数量机械触发。',
    '- tasks.md 每项须有单一、可独立核对的完成终态并保留 marker `<!-- dsh-task:<ref> -->`，交付时保持 [ ]；proposal.md 含「上游协议遵循说明」，只对账规格卡声明的协议。',
    '- testing 段与冻结的 SpecCard.tddPlan 逐字对齐 runner/command/source/testFiles，不引入计划外 runner、依赖或测试框架。',
    '- 只读仓库，不运行建构建或测试，不改源码、不执行 Git、不安装依赖；不改规格卡、不写 KB、不建卡。',
  ],
  pt: [
    '- 只读核对需求映射、完整性、逻辑一致性、结构准备度及声明协议；环境、工具或凭证等需求外事项不得单独阻断。按 SpecCard.tddPlan 核对计划 testing。',
    '- 交付 review_evidence={verdict,issues}，并带 artifacts_path 或 reviewPage。Issue 必须有定位、依据、问题和建议；pass 只列非阻塞建议。',
    '- 复审逐条三态对账并保留旧 issue 的 refs、resolved 与 legacy: true 标记；先判断旧账是否清零，未修复项继续 fail，不因轮次自动降级批准标准。',
    '- 只读源码和计划，不修改产物，不执行开发验证，不建卡、不改规格、不写 KB。',
  ],
  w: [
    '- W2 读取已接受的完整计划版本并保留来源；remote 模式只用允许的 wiki_write/wiki_read/wiki_search，local 模式用 llm-wiki 与合同给定的本地库根，纯文档预取原样保留。',
    '- 交付实际 page_path 与模式对应的 kb_url；写入、回读和来源版本分别留证，摘要不替代计划，不改写方案、验收或验证方法。',
    '- W3 只读当前最终 D 与对应 DT，分别记录测试事实、验收、批准缺口、归档、推送、合入与链状态；tasks.md 为唯一进度源，不复制任务表、不代勾。',
    '- 不执行代码、构建、测试、安装依赖或 Git 操作，不建卡、不改规格；写入后回读失败先核对已有页面，不盲目覆盖或重做上游。',
  ],
  dt: [
    '- Legacy 实证范围：D 的交付提交/worktree、范围、规格映射、构建/类型检查和测试证据；如果缺少 D 闸记录，把执行标为 unverified，不重跑 D 任意命令。',
    '- target 可解析时优先按当前 reviewEngine.mode 使用 ocr_review；OCR 不可用或失败不阻塞 DT，应根据批准目标、diff、源码调用链和真实验证证据独立只读评审并记录 OCR 状态及依据，证据不足不得自动通过。target 未解析仍按 target-branch-unresolved 处理。',
    '- 交付 review_evidence={verdict,issues,...}。legacy test 形状必须为 test = { exit: 0, runner: "<D 声明的 runner>" }；critical/high 问题须附定位、触发、依据、影响与真实证据，证据文件首行为 [exit code: N]。',
    '- Red evidence 可用测试提交早于实现、同提交 tdd.red.exit!=0 或真实输出证明；只读核对 tasks.md，不代勾、不修源码、不提交、不注入凭据。',
  ],
};

/** Dynamic legacy rules remain in the runtime body so them leaving the stable kernel does not weaken legacy behavior. */
export function legacyRoleInstructions(task: Pick<Task, 'assignee'>, mode: 'remote' | 'local'): string {
  if (!Object.hasOwn(LEGACY_ROLE_INSTRUCTIONS, task.assignee)) return '';
  const role = task.assignee as keyof typeof LEGACY_ROLE_INSTRUCTIONS;
  return [
    '## Legacy execution contract',
    `- KB mode=${role === 'w' ? mode : 'not-applicable'}`,
    ...LEGACY_ROLE_INSTRUCTIONS[role],
    '- 按系统反馈处理可纠正的字段与引用；能力故障先恢复，权限或批准边界变化交既定流程，不绕过 ToolGuard。',
    ...heartbeatGuidanceSection(role),
  ].join('\n');
}

/** V is a session, not a task; preserve stage selection rules while the legacy chain still enforces them. */
export function legacyVInstruction(mode: 'legacy' | 'v2'): string {
  if (mode === 'v2') return '';
  return [
    '# V legacy execution contract',
    '- 只创建一个当前阶段合法任务；已存在未终态期望卡就等待，不重复建卡；status=blocked/doing 的上游先查原因。',
    '- P(openspec) → PT(review-plan，按 P 的正式 pt_decision) → W2 → D(execute) → DT(review-impl) → W3；不跨阶段，不自行改角色或父关系。',
    '- V 行正常或续跑只给业务目标与增量，不实施、不评审、不批准、不代用户确认合入。',
    '- 普通格式或可纠正引用错误按系统反馈处理；能力或阶段不明先核对实际对象。',
  ].join('\n');
}

/** Route legacy failures without restoring the retired blanket human-escalation kernel. */
export function legacyDErrorRouting(): string {
  return '- 按系统反馈处理可纠正的字段与引用；能力故障先恢复，权限或批准边界变化交既定流程，不绕过 ToolGuard。';
}

/** Preserve the legacy frozen-plan method only while the legacy receiver enforces it. */
export function legacyDPlanInstructions(plan: TddPlanV1 | null): string {
  if (!plan) return '';
  if (plan.mode === 'unavailable') {
    return '- 验证计划为 unavailable：不执行测试命令，如实提交既有验证与缺口供 DT 按 legacy 合同接收。';
  }
  if (plan.docsOnly) {
    return '- 验证计划为 docsOnly：仅允许纯文档/配置变更；complete 声明 tdd={skipped:{reason:"docs-only"}}。';
  }
  return [
    '- 验证以已冻结的 SpecCard.tddPlan 为准：existingRunner 逐字执行 command/source/testFiles；plan 在 worktree 就绪后先调 tdd_bootstrap，fallback 才按批准的 writeFiles/installCommand/probeCommand 执行，再逐字执行计划。existingRunner 与 plan 并存时以 existingRunner 为准。',
    '- RED→GREEN：先写目标失败测试并留存 red，再实现并留存 green；不得删除或弱化断言换取通过。complete 按 legacy schema 提交 runner、argv 单条 command、source、test_files、red/green 或合法 skipped。',
  ].join('\n');
}

/** Dynamic legacy execution rules are supplied to initial, rework and resumed D sessions. */
export function legacyDInstructions(plan: TddPlanV1 | null): string {
  return [
    '## Legacy execution duties',
    '- 只按本轮 D 合同实施、测试、构建并真实本地提交；feature 推送按 legacy 当前任务与接收合同执行，不合入或推送 TARGET_BRANCH。',
    '- 系统 legacy gate 判据：超时优先归环境类；超时以外任何非空 signal 打回；无退出码且无 signal 才归环境类。任何非零退出码（包括 126/127、command not found）均打回；退出码 0 但明确失败标记也打回。输出文字不能把非零退出码改判环境类。',
    '- 委派只按实际任务包与依赖决定，不按 checklist 条数触发。旧 prefix 的任务项阈值与既有 body 冲突，保留 body 的包判定规则。',
    '- 开工按独立实现与验证边界划分任务包：包数 ≥2，或无法判定为 1 包 → 使用 subagent/subagent_fork，一包一子代理，串行完成实施与自检；仅单一实现包可亲自实现并说明理由。委派深度上限 1 层；子代理不得建卡、批准规格或写 KB。',
    legacyDPlanInstructions(plan),
    '- commit 格式为 <type>: [AI-GEN] <简洁描述>；完成前核对真实 diff 与验证输出。',
    '- OpenSpec checklist v1：开工将 P 的 change 目录整体复制到 feature worktree 同相对路径；逐项验证后把对应 checkbox 从 [ ] 勾为 [x]，与该项实现同一提交。禁止完成前一次性全勾选，禁止改任务语义文本与 <!-- dsh-task:... --> marker。返工保留已完成项，按本轮 refs 提交真实修复。',
    ...heartbeatGuidanceSection('d'),
  ].filter(Boolean).join('\n');
}

/** Legacy task creation retains the versioned stage guidance. */
const DT_CHECKLIST_REFS_REQUIREMENT = 'review_evidence.issues 每条必须用 refs 标出其对应的 tasks.md dsh-task ref；只引用本链合同内真实 ref，不得编造或跨合同引用。返工轮保留已勾选项 [x]，以本轮未解决 issues 的 refs 关联 D 修复提交；复审对同组 refs 逐项给 resolved=true，禁止伪造勾选翻转。';

/** 每阶段建卡的 body 生成指令（角色定位确定性模板，消除 V 自由发挥导致的角色漂移）。
 *  P=计划者（绝不执行）、D=唯一执行者（TARGET_REPO 必须取自规格卡 file-prefetch 附件 ref，禁止回退/猜测）、
 *  W=KB 同步（绝不执行代码）。V 把对应模板写入 kanban_create 的 body。 */
export const LEGACY_PHASE_INSTRUCTIONS: Partial<Record<VPhase, string>> = {
  p: [
    '## P 阶段任务',
    '依据批准的 `Spec card (approved)` 与附件，只读核查仓库，在 `openspec/changes/<change_name>/` 产出 proposal.md、design.md、tasks.md；body 只写本轮目标、路径和增量。tasks 每项一个可核对终态；验证范围取本轮计划，不把全量测试作为完成门禁。',
    '按本轮 P 角色合同交付计划和元数据。v2 的 `execution_plan`、`pt_risk`、`pt_decision` 必须来自同一事实基础；按实质风险决定 PT，数量不构成触发条件。greenfield 不建仓；资料不足用 `kb-insufficient` 阻塞。',
  ].join('\n'),
  pt: [
    '## PT 阶段任务',
    '独立评审当前 P 的计划与产物，首评和复审使用同一标准；只写本轮评审增量。按本轮 P 的场景矩阵核对需求、完整性、逻辑、结构准备度和已声明协议。',
    '按本轮 PT 角色合同交付 `review_evidence`；当前目标、问题字段和复审对账以合同与接收器为准。只读，缺必要评审对象或证据时阻塞。',
  ].join('\n'),
  w2: [
    '## W2 阶段任务',
    '读取 P 产物，按本轮 W 角色合同和工具能力发布到下方「KB 页路径规则」指定的页面。只做知识发布，不操作代码或 Git。',
  ].join('\n'),
  d: [
    '## D 阶段任务',
    '从 W2 读取生效计划，在本轮合同指定的仓库 worktree 和 feature 分支执行规格卡 solution/testing，完成真实实现、自检和交付。交付字段、TDD 证据、提交/推送条件由本轮 D 角色合同、descriptor 和 GateV2 定义。',
    'body 第一行写 `TARGET_REPO=<真实仓库绝对路径>`，必须与已批准 SpecCard 的唯一 file-prefetch 附件一致；歧义、缺失或不可读时停止，不猜路径。另写 `TARGET_BRANCH=<目标分支名>`，逐字取规格卡 `target_branch` 或规划期用户明确确认值；不得探测、改写或合并、推送该分支。',
    'greenfield 以已批准附件中的 localPath 为目标并额外写 `GREENFIELD=1`；目录不存在时先完成 `git init -b main` 和初始提交（`greenfield scaffold`），已有 Git 则直接实施并在摘要记录声明差异。',
    '按角色合同完成 `kanban_complete`；只把 system gate/run 记录当执行事实，D 的 handoff 自报不能证明命令运行。实现包委派、既有基线失败和审查建议分别按本轮 D 运行层、预算账本和任务上下文处理。',
    '上下文含「评审遗留建议」节时，把该节原文完整复制到 D 卡 body 末尾同名节；其余内容不改写。',
  ].join('\n'),
  dt: [
    '## DT 阶段任务',
    '独立核验 D 的 feature 分支、worktree、实现范围和验证证据；评审目标取当前 DT 合同的 target，不猜分支或工作区。按本轮 DT 角色合同交付 `review_evidence`，并分别记录测试事实、验收结论和批准缺口。',
    'target 可解析时优先使用配置的 OCR 评审引擎；OCR 不可用或失败不阻塞 DT，改依据批准目标、代码差异、源码调用链和真实验证证据独立审查，记录未执行或失败及依据，证据不足不得自动通过。target 未解析仍按 target-branch-unresolved 路由处理。系统执行结果从 execution contract 与 gate 记录读取，不从 D handoff 推断，不重跑任意 D 命令。',
    '复审按同一标准对账原问题、修复、refs 和 resolved；全量测试结果只留痕，范围外失败不能否定任务相关验证。DT 保持只读。',
    DT_CHECKLIST_REFS_REQUIREMENT,
  ].join('\n'),
  w3: [
    '## W3 阶段任务',
    '读取最终 D 与当前合同指定的验收材料，按本轮 W 角色合同发布到下方「KB 页路径规则」指定的页面。只做知识归档，不操作代码或 Git。',
  ].join('\n'),
};


export function buildLegacyPhaseInstruction(
  phase: VPhase,
  ctx: { chainId: string; taskId?: string; executionContractVersion?: 2 | null },
  kbMode: 'remote' | 'local',
): string {
  if (kbMode !== 'local') return LEGACY_PHASE_INSTRUCTIONS[phase] ?? '';
  const pagePath = `wiki/sources/${ctx.chainId}/${ctx.taskId ?? 't_<你的任务ID>'}.md`;
  switch (phase) {
    case 'w2':
      return `读父任务交接（P 产物路径）→ 经 skill 工具加载 llm-wiki，将实施计划写入本地库 ${pagePath} → complete(kb_url="", page_path=<库根下相对路径>)。禁止任何 git/代码操作。`;
    case 'w3':
      return `读 D 交接 → 经 skill 工具加载 llm-wiki，将执行结果同步至本地库 ${pagePath} → complete(kb_url="", page_path=...)。禁止任何 git/代码操作。`;
    case 'd':
      return '先读父任务交接（W2）里的 page_path（本地库 wiki/sources/ 下相对路径，库根见运行时上下文注入——Task 8 已注入 D），直接 fs 读实施计划原文；如需 KB 经验召回，经 skill 工具加载 llm-wiki query（本地库；kanban-d preset 已挂 tool-skill）——再按计划执行规格卡 solution/testing —— git worktree/branch → 改代码/README → git commit → git push（仅 feature 分支，可选）→ 自检并附产物证据（changed_files/commit_hash）。其余 TDD/TARGET_REPO/TARGET_BRANCH 等要求与 remote 版一致。';
    case 'dt':
      return `${LEGACY_PHASE_INSTRUCTIONS.dt}\n本地模式：评审页经 fs 写入 <库根>/wiki/queries/${ctx.chainId}/review/<name>.md（库根由运行时注入）；其余只读与交付约束不变。`;
    default:
      return LEGACY_PHASE_INSTRUCTIONS[phase] ?? '';
  }
}
