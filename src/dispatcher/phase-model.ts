// src/dispatcher/phase-model.ts
// 七相阶段模型（纯搬移自 v-orchestrator.ts）：VPhase / ChainOrchestration（orchestration.json
// 落盘类型，一字不改）/ R20 阶段序与期望建卡 / PHASE_INSTRUCTIONS 指令模板 + 建卡 body 纯函数。
import type { BoardState, ReviewEvidence, Role, Task, TaskMode } from '../domain/types.js';

export type VPhase = 'p' | 'pt' | 'w2' | 'd' | 'dt' | 'w3' | 'summary';

export interface ChainOrchestration {
  chainId: string;
  phase: VPhase;
  sessionId: string | null;
  waitingOn: string | null;
  stallCount?: number;
  /** 已消费的人工恢复事件 seq（chain/reopened）：恢复后重置 stallCount 一次（2026-09-15，防反复清零）。 */
  reopenConsumedSeq?: number;
}

export const R20_PHASE_ORDER: VPhase[] = ['p', 'pt', 'w2', 'd', 'dt', 'w3', 'summary'];

/** 每 phase 的期望建卡（pt 由 P 交付 pt_decision.needed=true 触发；dt 固定）。 */
export const R20_PHASE_EXPECT: Record<VPhase, { assignee: Role; mode: TaskMode } | null> = {
  p: { assignee: 'p', mode: 'openspec' },
  pt: { assignee: 'pt', mode: 'review-plan' }, // 由 P 交付 pt_decision.needed=true 触发（需计划评审才进入）
  w2: { assignee: 'w', mode: 'kb' },
  d: { assignee: 'd', mode: 'execute' }, // D=执行者（实际写代码/git 提交推送），非只读对齐/校验
  dt: { assignee: 'dt', mode: 'review-impl' }, // 固定：D 之后必经实现校验+评审
  w3: { assignee: 'w', mode: 'kb' },
  summary: null,
};

const DT_CHECKLIST_REFS_REQUIREMENT = 'review_evidence.issues 每条必须用 refs 标出其对应的 tasks.md dsh-task ref；只引用本链合同内真实 ref，不得编造或跨合同引用。返工轮保留已勾选项 [x]，以本轮未解决 issues 的 refs 关联 D 修复提交；复审对同组 refs 逐项给 resolved=true，禁止伪造勾选翻转。';

/** 每阶段建卡的 body 生成指令（角色定位确定性模板，消除 V 自由发挥导致的角色漂移）。
 *  P=计划者（绝不执行）、D=唯一执行者（TARGET_REPO 必须取自规格卡 file-prefetch 附件 ref，禁止回退/猜测）、
 *  W=KB 同步（绝不执行代码）。V 把对应模板写入 kanban_create 的 body。 */
export const PHASE_INSTRUCTIONS: Partial<Record<VPhase, string>> = {
  p: [
    '## P 阶段任务体要求（计划者，非执行者）',
    'body 写入规划指令：读规格卡（含 file-prefetch/kb 附件=需求澄清清单）→ 产出 openspec 实施计划。仓库事实不足时先只读自查仓库代码实证（fs/search/grep 均可），再产出计划。',
    '产物路径（OpenSpec 规范）：写入目标仓库 `openspec/changes/<change_name>/` 下 proposal.md / design.md / tasks.md（change_name 依规格自拟 kebab-case，如 autoNote-tab）；complete 时 metadata.artifacts_path = 该目录绝对路径。',
    'greenfield（清单 greenfield:true）：openspec 产物仍写目标目录 `openspec/changes/<change_name>/`（目录可先不存在，空目录可写）；P 不 git init——建仓属 D 职责，P 保持只读。',
    'tasks.md 拆分粒度（结构准备度，与 PT 同一判据）：每个任务条目必须有单一、可独立核对的完成判据；禁止一条任务/一条测试用例混 N≥2 个互不依赖的可观察结果——按可独立验证的行为逐条拆分。完成判据必须是实施完成后的单一终态；不写执行层阶段态判据（RED/GREEN/REFACTOR、"先失败再通过"属 D 阶段执行协议，见 D 阶段模板）。',
    '完成判据禁止把全量测试或全仓库测试作为门禁；测试验证口径只写任务相关文件的 tdd.test_files 清单。',
    'proposal.md 必须含「上游协议遵循说明」节：逐条列规格卡/澄清清单声明的工程协议引用（可定位出处：路径/明确协议名）+ 计划如何遵守；未声明任何协议则该节写「无」。禁止引用规格卡之外的协议标准。',
    '需求对齐（颗粒度）：澄清清单/规格卡的任务项、任务点、注意点 ↔ 计划任务逐条双向映射——不遗漏；超纲任务须能溯源到澄清回答。',
    '逻辑交互一致性：计划内部不得自相矛盾、依赖顺序可执行；impl_decisions 多方案必须在计划内收敛为唯一路径，不留未定分支。',
    '返工轮约束（2026-09-15）：任务体含「本轮修复清单」节时，沿用既有任务编号、只做清单内条目的定点修复；禁止重排编号与清单无关的全文重写/扩写。',
    '铁律：P 是计划者，绝不执行任何 git/worktree/commit/push、不改源码/README、不跑构建部署——执行是 D 的职责；只读自查仅限读仓库，写边界仅限 openspec/changes/ 目录（会话工具级硬护栏强制，其余一律只读）。',
    'complete 时 metadata 必须带 schema 合法的 pt_decision = { needed: boolean, reason?: string }（needed=true 时 reason 必填）。按下列复杂度清单判定（逐条勾选，禁止"感觉"）：',
    '  needed=true（需 PT 计划评审），满足任一条：① 跨 ≥2 模块/目录，或改动公共接口/共享类型/配置文件；② 破坏性变更（对外 API、数据格式、迁移、兼容性）；③ impl_decisions 含 ≥2 个互斥方案需仲裁；④ tasks ≥8 条，或含新增/重写核心模块；⑤ 涉安全/权限/并发/数据迁移等高风险面；⑥ OpenSpec change 中 specs/ 模块的 spec.md 文件数 ≥3。',
    '  needed=false（免评审），须全部满足：① 单文件/单模块小改动、无公共接口变更；② 无破坏性变更、无外部依赖变更；③ 方案唯一无仲裁点、tasks<8；④ 无安全/权限/并发/迁移风险；⑤ specs/ 模块 spec.md <3。',
    '仓库事实经只读自查后仍不足（关键目标文件缺失或仓库路径未实证）时，禁止编造计划——调用 kanban_block，reason 带 kb-insufficient，等主 agent 补清单后恢复。',
  ].join('\n'),
  pt: [
    '## PT 阶段任务体要求（计划评审，只读）',
    'body 写入计划评审指令：P 已判定需要计划评审（理由见上）。只读评审 P 的计划产物，按五要素核对：需求对齐（澄清清单/规格卡条目↔任务双向映射，不遗漏不超纲）/完整性/逻辑交互一致性/结构准备度（每任务条目单一、可独立核对的完成判据；混 N≥2 个互不依赖的可观察结果=混行为须拆分；看计划文本自身，不要求执行层字样）/工程协议一致性（只对账 proposal「上游协议遵循说明」节，未声明协议不得自行引入；TDD/RED-GREEN 属 D 阶段内置协议，不在对账范围）。输出 verdict+issues 入交接 metadata.review_evidence。',
    '评审源正相关（2026-09-15）：评审源 = 规格卡功能面 + 计划文本；环境/工具/凭证/权限/接口来源等需求外事项不得作为阻断性判据（有价值者置非阻塞建议，由执行环节验证）。',
    'issues 四要素缺一无效：location（哪条任务/哪节）+ 依据（上游声明引用或计划内部矛盾点）+ 问题 + 可执行建议；pass 时 issues 只放非阻塞建议。',
    '返工复审：body 含「上一轮评审未通过 issues」节时必须先逐条三态对账（已修复/未修复/部分修复），未修复旧 issue 原样沿用，再提新问题。对账条目必须写 legacy=true、本轮新问题 legacy=false/省略——收敛闸据此判定：旧账未清继续返工；旧账清零后仅未解决 critical 可继续 fail，其余降级为下游「评审遗留建议」。不要在旧账已修复的同一轮用更细的新维度继续 fail（不在五要素内的细化不算阻断）。',
    '评审闸硬要求（必须写入 body）：complete 时 handoff metadata 顶层必须带 artifacts_path=<被评审计划的 openspec 目录绝对路径，直接继承被评审 P 卡 handoff 里的 artifacts_path 值>，或在 review_evidence 里给 reviewPage；review_evidence 形状不变（{ verdict, issues, ...reviewPage 可选 }）——两者都缺时评审闸拒绝 pass。',
    '铁律：PT 是只读评审角色，绝不修改任何产物/源码；不调用 kanban_create、不执行代码。',
  ].join('\n'),
  w2: [
    '## W2 阶段任务体要求（KB 同步）',
    'body 写入 KB 同步指令：读父任务交接（P 产物路径）→ wiki_write 同步为项目页（pagePath 必须逐字等于下方「KB 页路径规则」给出的路径）→ complete(kb_url, page_path)。禁止任何 git/代码操作。',
  ].join('\n'),
  d: [
    '## D 阶段任务体要求（执行者，唯一，非只读对齐/校验）',
    'body 写入执行指令：先读父任务交接（W2）里的 page_path/kb_url，用 wiki_read 读取 openspec 实施计划原文，再按计划执行规格卡 solution/testing —— git worktree/branch → 改代码/README → git commit → git push（仅 feature 分支，可选）→ 自检（跑测试/构建）并附产物证据（changed_files/commit_hash）。',
    'body 第一行以 TARGET_REPO=<真实仓库绝对路径> 声明目标仓库：必须取自规格卡 file-prefetch 附件 ref，禁止写 kanban 存储目录、禁止猜测回退。',
    'greenfield（清单 greenfield:true 声明）：TARGET_REPO 取清单 manifest.repo.localPath（无 file-prefetch 附件 ref 时）；body 额外声明 GREENFIELD=1（merge-gate 首合入建基线用）。首步建仓前置：mkdir -p 目标目录 → git init -b main → 写 .gitignore/README → git add + commit 初始提交（tdd 声明用 { skipped: { reason: "greenfield scaffold" } }）→ 再按既有 git worktree/branch → 改代码 → commit → push(feature) 流程。；若目标目录已有 .git（声明与事实不符）→ 跳过建仓前置，直接走既有 worktree 流程，并在 complete 摘要注明声明与事实不符',
    'body 同时声明 TARGET_BRANCH=<目标分支名>：规格卡声明了 target_branch 字段时必须逐字回显该字段值；规格卡未声明时只能逐字回显规划阶段已由用户明确确认的值。禁止探测、猜测或改写目标分支。D 在 worktree feature 分支完成实现并验证后即 complete，禁止合并回 TARGET_BRANCH、禁止推 TARGET_BRANCH——合入须经人工确认后由 system 执行。',
    'complete 时 metadata 必须带 branch=<feature 分支名>（DT 评审与 system 合入定位该分支用）；git 证据 changed_files + commit_hash 必须（push 可选，可推 feature 分支）。v1 checklist 链的 changed_files 必须是非空 string[]，每项为仓库相对路径。',
    'complete 时 metadata 建议携带 worktree_dir=<你的 feature worktree 绝对路径>：系统将在该目录实测 tdd.test_files（npx vitest run）；缺失则跳过实测（仅声明校验）。',
    '禁止把 D 任务体写成"只读对齐/校验/审核"类措辞——D 是唯一执行者，必须实际改代码并提交推送。',
    'TDD 硬要求：JS/TS/JSX/Vue 项目测试固定用 vitest（`npx vitest run`），先写测试（RED）再实现（GREEN），测试可与实现同提交但须不晚于实现进入 git 历史（DT 用 `git log --reverse` 核验）；complete 时 metadata 必须带 tdd = { test_files: [...], test_first: bool }。仅当非空 changed_files 全部是文档/配置路径（可含 tasks.md）时，才可改带 tdd = { skipped: { reason } }；只要列表含代码路径就必须提供 TDD 证据。',
    '基线失败留痕：metadata.pre_existing_failures 仅可列 tdd.test_files 范围外的既有失败（每项含 { file, reason, evidence }），只供 DT/人工查看；范围内既有失败仍由 D 负责，必须修复并通过范围内验证，禁止申报豁免。',
    '上下文含「评审遗留建议」节时：把该节原文完整复制进 D 卡 body 末尾「评审遗留建议」节（不得删改、不得省略）；上下文无该节则 body 不含该节。',
  ].join('\n'),
  dt: [
    '## DT 阶段任务体要求（实现校验+评审，只读护栏）',
    'body 写入实现校验指令：对 D 产物实证校验（test/build/typecheck/diff/git 证据 + open-code-review 评审），输出 verdict+issues 入交接 metadata.review_evidence。review_evidence.test 必须带两键：exit（数字 0，键名 exit 非 exit_code）与 runner（固定 \'vitest\'，与 D 卡 gate 实测口径一致）——评审闸机械校验，键名/取值错一处即拒绝 complete。评审目标为 D 交接 metadata.branch 指向的 feature 分支，而非 TARGET_BRANCH。评审引擎：用 ocr_review 工具按配置引擎评审——委托 = preview→rule→git diff 自评；托管 = managed 一次出 findings；托管未配置时按工具指引静默改走委托；ocr 未安装则 kanban_block(\'review-tool-unavailable\') 并注明可在 GUI 配置面板安装。ocr_review 的 repo 参数缺省 = 会话工作目录；评审目标不在其内（D 的 worktree / 其他仓库）时须显式传仓库绝对路径（取 D 交接 metadata.worktree_dir 或规格卡 file-prefetch 附件 ref）。',
    DT_CHECKLIST_REFS_REQUIREMENT,
    '测试验收范围：运行并核对 `npx vitest run <tdd.test_files>`；全量测试结果只留痕、不阻断已通过的范围内验证；禁止以范围外基线失败否定任务相关验证。',
    '铁律：DT 是只读校验+评审角色，绝不修改源码/产物；校验经 ToolGuard 硬性只读护栏；不注入 git 凭据。',
  ].join('\n'),
  w3: [
    '## W3 阶段任务体要求（KB 收尾同步）',
    'body 写入 KB 收尾同步指令：读 D 交接 → wiki_write 同步（pagePath 必须逐字等于下方「KB 页路径规则」给出的路径）→ complete(kb_url)。禁止任何 git/代码操作。',
  ].join('\n'),
};

/** W 角色知识库双模式：按 kbMode 构建各阶段建卡 body 指令（phase 键控——W2/W3 同为
 *  assignee='w'+mode='kb'，assignee+mode 签名无法区分两相文案；系统状态本就按 phase 键控）。
 *  remote → PHASE_INSTRUCTIONS 原文（护栏测试零改动前提）；local → 覆盖 w2/w3/d/dt 四相
 *  （skill 工具加载 llm-wiki + 本地库 fs 读写，禁 wiki_write/wiki_read），p/pt/summary 原样回落。
 *  ctx.taskId 给出则插值确切页路径，缺省用占位符（建卡时 taskId 尚不存在，消费点传 undefined）。 */
export function buildPhaseInstruction(phase: VPhase, ctx: { chainId: string; taskId?: string }, kbMode: 'remote' | 'local'): string {
  if (kbMode !== 'local') return PHASE_INSTRUCTIONS[phase] ?? '';
  const pagePath = `wiki/sources/${ctx.chainId}/${ctx.taskId ?? 't_<你的任务ID>'}.md`;
  switch (phase) {
    case 'w2':
      return `读父任务交接（P 产物路径）→ 经 skill 工具加载 llm-wiki，将实施计划写入本地库 ${pagePath} → complete(kb_url="", page_path=<库根下相对路径>)。禁止任何 git/代码操作。`;
    case 'w3':
      return `读 D 交接 → 经 skill 工具加载 llm-wiki，将执行结果同步至本地库 ${pagePath} → complete(kb_url="", page_path=...)。禁止任何 git/代码操作。`;
    case 'd':
      return '先读父任务交接（W2）里的 page_path（本地库 wiki/sources/ 下相对路径，库根见运行时上下文注入——Task 8 已注入 D），直接 fs 读实施计划原文；如需 KB 经验召回，经 skill 工具加载 llm-wiki query（本地库；kanban-d preset 已挂 tool-skill）——再按计划执行规格卡 solution/testing —— git worktree/branch → 改代码/README → git commit → git push（仅 feature 分支，可选）→ 自检并附产物证据（changed_files/commit_hash）。其余 TDD/TARGET_REPO/TARGET_BRANCH 等要求与 remote 版一致。';
    case 'dt':
      return `对 D 产物实证校验（test/build/typecheck/diff/git 证据 + open-code-review 评审），输出 verdict+issues 入交接 metadata.review_evidence。${DT_CHECKLIST_REFS_REQUIREMENT} review_evidence.test 必须带两键：exit（数字 0，键名 exit 非 exit_code）与 runner（固定 'vitest'）——评审闸机械校验，键名/取值错一处即拒绝 complete。评审引擎：用 ocr_review 工具按配置引擎评审（委托 = preview→rule→git diff 自评；托管 = managed 一次出 findings；托管未配置时按工具指引静默改走委托；ocr 未安装则 kanban_block('review-tool-unavailable') 并注明可在 GUI 配置面板安装）。ocr_review 的 repo 缺省 = 会话工作目录，评审目标不在其内（D 的 worktree / 其他仓库）时显式传仓库绝对路径（D 交接 metadata.worktree_dir / 规格卡 file-prefetch ref）。评审页经 fs 写本地库 <库根>/wiki/queries/${ctx.chainId}/review/<name>.md（库根已由系统注入 DT 运行时上下文）；库根外一律只读，其余铁律与 remote 版一致。`;
    default:
      return PHASE_INSTRUCTIONS[phase] ?? '';
  }
}

/** 提取 P 交接里 pt_decision 的 reason（PT 阶段注入 V context，供 PT 卡 body 引用评审理由）。 */
export function extractPtReason(state: BoardState, chainId: string): string {
  const pTask = [...state.tasks.values()].find((t) => t.chainId === chainId && t.assignee === 'p' && t.mode === 'openspec');
  const d = (pTask ? state.handoffs.get(pTask.id)?.metadata?.['pt_decision'] : undefined) as { reason?: string } | undefined;
  return typeof d?.reason === 'string' ? d.reason : '';
}

/** 评审 issues 统一格式化（对账/遗留建议注入用）：`- [severity] title — detail（location）`。 */
export function formatIssues(issues: ReviewEvidence['issues']): string {
  return issues
    .map((i) => `- [${i.severity ?? 'info'}] ${i.title ?? ''} — ${i.detail ?? ''}${i.location ? `（${i.location}）` : ''}`)
    .join('\n');
}

/** 最近一次 PT review/passed 的 issues（pass 时即非阻塞建议留档）：建 D 卡时注入「评审遗留建议」。
 *  取事件 payload.evidence（recordReview 落盘），按 reviewTaskId 回查任务确认 pt/review-plan 归属。 */
export function extractPtPassSuggestions(state: BoardState, chainId: string): ReviewEvidence['issues'] {
  const passed = [...state.events]
    .filter((e) => e.kind === 'review/passed')
    .map((e) => ({ e, rt: state.tasks.get(String(e.payload['reviewTaskId'] ?? '')) }))
    .filter(({ rt }) => !!rt && rt.chainId === chainId && rt.assignee === 'pt' && rt.mode === 'review-plan')
    .at(-1);
  const ev = passed?.e.payload['evidence'] as ReviewEvidence | undefined;
  if (!Array.isArray(ev?.issues)) return [];
  // 收敛闸降级通过：issues 含已对账（resolved=true）条目 → 只把未解决项传给下游；
  // 真 pass 保持全量（pass 时 issues 即非阻塞建议留档）。
  return ev!.downgraded ? ev!.issues.filter((i) => i.resolved !== true) : ev!.issues;
}

/** 仅评审卡：archived 且从未处理过 verdict = 作废（void）。human 归档评审卡即作废，编排器视其不存在。
 *  非评审卡（p/d/w…）一律返回 false——避免误判"该阶段无卡"而重复建卡。 */
const REVIEW_MODES: ReadonlyArray<string> = ['review-plan', 'review-impl'];
export function isVoidReview(task: Task, events: ReadonlyArray<{ taskId: string | null; kind: string }>): boolean {
  if (task.status !== 'archived') return false;
  if (!REVIEW_MODES.includes(task.mode)) return false; // 非评审卡不判 void
  return !events.some(
    (e) => e.taskId === task.id && (e.kind === 'review/passed' || e.kind === 'review/failed' || e.kind === 'review/gave-up'),
  );
}
