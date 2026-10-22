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
    '## P 最小任务兜底（计划者）',
    '依据完整注入的 `Spec card (approved)` 与引用附件；body 只写本轮目标、路径与增量，不复述规格。只读核查目标仓库；产物写 `openspec/changes/<change_name>/` 下 proposal.md/design.md/tasks.md。',
    '交付 metadata.artifacts_path（绝对路径）、合法 pt_decision 与 checklist_contract(v1)；pt_decision 必须带 needed，needed=true/false 均须填写 reason；reason 简要列出各实现包及其独立验收边界、implementationPackageCount、命中的高风险项（无则写无）。实现包=可独立分派、独立交付且有独立验收边界的实现单元；清单约束、测试/手工验收、lint/build、仅文档证据、提交步骤不单独计包。needed=true 任一即可：implementationPackageCount > 2；跨 ≥2 模块/目录或改公共 API/共享类型/配置；破坏性(breaking)/API/数据格式/迁移/兼容；≥2 个互斥方案；核心模块重写；安全/权限/并发/迁移；specs 中 spec.md ≥3。needed=false 须全部满足反向条件：implementationPackageCount <= 2；单文件/单模块且无公共接口/共享类型/配置改动；无 breaking/外部依赖；方案唯一且无核心重写；无安全/权限/并发/迁移风险；specs 中 spec.md <3。边界：1/2 包且满足全部反向条件时 needed=false；3 包或 1 包命中高风险时 needed=true。tasks 每项须是单一可核对终态；禁止把全量测试或全仓库测试作为完成门禁，只列任务相关 tdd.test_files。greenfield 不建仓。P 不改代码、不运行构建/测试、不做 git/worktree/commit/push；事实不足则调用 kanban_block，reason 含 kb-insufficient，不得编造。',
  ].join('\n'),
  pt: [
    '## PT 最小任务兜底（计划评审，只读）',
    '依据完整注入的 `Spec card (approved)` 与 P 的 artifacts_path 评审计划；body 只写评审增量，不复述规格。按五要素核对需求、完整性、逻辑、结构准备度与已声明协议；需求外环境/工具因素不得作为阻断理由。',
    '交付 metadata.review_evidence（verdict,issues）及 artifacts_path 或 reviewPage。Issue 必须保留 location/basis/problem/suggestion；pass 仅列非阻塞建议。复审先逐条三态对账，保留 legacy/refs/resolved，不得漏掉旧 issue。PT 只读，不改产物/源码、不执行代码、不建卡。',
  ].join('\n'),
  w2: [
    '## W2 阶段任务体要求（KB 同步）',
    'body 写入 KB 同步指令：读父任务交接（P 产物路径）→ wiki_write 同步为项目页（pagePath 必须逐字等于下方「KB 页路径规则」给出的路径）→ complete(kb_url, page_path)。禁止任何 git/代码操作。',
  ].join('\n'),
  d: [
    '## D 阶段任务体要求（执行者，唯一，非只读对齐/校验）',
    'body 写入执行指令：先读父任务交接（W2）里的 page_path/kb_url，用 wiki_read 读取 openspec 实施计划原文，再按计划执行规格卡 solution/testing —— git worktree/branch → 改代码/README → git commit → git push（仅 feature 分支，可选）→ 自检（跑测试/构建）并附产物证据（changed_files/commit_hash）。',
    'body 第一行以 TARGET_REPO=<真实仓库绝对路径> 声明目标仓库：必须与已批准 SpecCard 中唯一 file-prefetch 附件 ref 真实路径规范化后相同，且必须是绝对路径。该附件是唯一已批准的仓库来源；缺失、歧义、不可解析或与正文不符时停止，不得回退或猜路径。已批准 SpecCard 的附件不能原地修改，且链仍绑定首张 SpecCard；需要补充或更换批准目标时，必须通过新的 /openspec 新建链，并在批准前配置唯一有效的 file-prefetch 仓库路径。',
    'greenfield（清单 greenfield:true 声明）：/openspec 已把 manifest.repo.localPath 写入已批准 SpecCard 的 file-prefetch 附件；TARGET_REPO 仍须与该附件一致。目标目录可在 D 创建前不存在；不得因此改选其他路径。body 额外声明 GREENFIELD=1（merge-gate 首合入建基线用）。若目录尚不存在，首步 mkdir -p 目标目录 → git init -b main → 写 .gitignore/README → git add + commit 初始提交（tdd 声明用 { skipped: { reason: "greenfield scaffold" } }）→ 再按既有 git worktree/branch → 改代码 → commit → push(feature) 流程。若目标目录已有 .git（声明与事实不符）→ 跳过建仓前置，直接走既有 worktree 流程，并在 complete 摘要注明声明与事实不符',
    'body 同时声明 TARGET_BRANCH=<目标分支名>：规格卡声明了 target_branch 字段时必须逐字回显该字段值；规格卡未声明时只能逐字回显规划阶段已由用户明确确认的值。禁止探测、猜测或改写目标分支。D 在 worktree feature 分支完成实现并验证后即 complete，禁止合并回 TARGET_BRANCH、禁止推 TARGET_BRANCH——合入须经人工确认后由 system 执行。',
    'complete 时 metadata 必须带 branch=<feature 分支名>（DT 评审与 system 合入定位该分支用）；git 证据 changed_files + commit_hash 必须（push 可选，可推 feature 分支）。v1 checklist 链的 changed_files 必须是非空 string[]，每项为仓库相对路径。',
    'complete 时 metadata 必须携带 worktree_dir=<你的 feature worktree 绝对路径>。只有 gates.enabled=true，目标仓库 Git common-dir 绑定成功，且 command/source、test_files、分支等声明与前置校验全部通过后，闸才会使用规范化路径经 ShellExecutor 执行你声明的 `tdd.command`；否则可能静默跳过或在执行前打回，不能声称命令已运行。只有 system task/gate-passed 证明闸已执行 D 声明命令并接受结果；task/gate-skipped 或无事件为 unverified；task/gate-failed 可能是执行前置门或命令失败，不能单独证明已执行。仓库身份绑定只验证目标，不提供沙箱隔离；执行策略仍是 danger-full-access，命令可访问宿主其他文件与进程。裁决按结构性事实：超时优先归环境类；超时以外任何非空 signal 都打回，不论退出码；仅无退出码且无 signal 才归环境类，ShellExecutor 缺失或调用被拒也归环境类并留痕放行；任何非零退出码（包括 126/127、command not found）都打回；退出码为 0 但输出命中明确失败标记（FAIL/AssertionError/panic 等）也打回。输出文字不能把非零退出码改判成环境类。闸只跑你声明的那条命令，**不会额外跑 build/打包**——构建验证按项目自身约定自行完成。',
    '禁止把 D 任务体写成"只读对齐/校验/审核"类措辞——D 是唯一执行者，必须实际改代码并提交推送。',
    'TDD 硬要求（不绑定测试框架）：先写测试（RED）再实现（GREEN），测试可与实现同提交但须不晚于实现进入 git 历史（DT 用 `git log --reverse` 核验）；complete 时 metadata 必须带 tdd = { runner: <本轮实际使用的 runner id，自由命名，如 vitest/go-unit/flutter>, command: <argv 形式的**单条**命令，禁 `;` `|` `&` `>` `$()` 等 shell 构造——含任一项会被直接打回，多步命令请先写进项目脚本再以单条命令声明>, source: <worktree 内相对路径>#<锚，必须指向项目里**真有这条命令**的文件/配置（如 package.json#scripts.test、Makefile#test）——凭空捏造出处会被打回>, test_files: [...], test_first: bool }。runner 自由命名，但必须与 DT 的 `review_evidence.test.runner` 逐字一致。仅当非空 changed_files 全部是文档/配置路径（可含 tasks.md）时，才可改带 tdd = { skipped: { reason } }；只要列表含代码路径就必须提供 TDD 证据。',
    '子代理驱动：先做任务包判定（独立可交付、边界清晰的实现单元为 1 包）；包数 ≥2 或本链任务项 ≥3，或无法判定为 1 包 → 必须按多包处理，用 subagent/subagent_fork 驱动，一包一子代理、串行执行（一包实现+自检通过再起下一包），子代理提交必须落在你的 feature 分支；仅单一实现包（单文件/单模块且无独立可交付边界）可亲自实现并在 complete 摘要写明理由；纯文档/配置变更（tdd.skipped 类）可自行判定豁免并说明；委派深度上限 1 层（子代理不得再派子代理）。',
    '基线失败留痕：metadata.pre_existing_failures 仅可列 tdd.test_files 范围外的既有失败（每项含 { file, reason, evidence }），只供 DT/人工查看；范围内既有失败仍由 D 负责，必须修复并通过范围内验证，禁止申报豁免。',
    '上下文含「评审遗留建议」节时：把该节原文完整复制进 D 卡 body 末尾「评审遗留建议」节（不得删改、不得省略）；上下文无该节则 body 不含该节。',
  ].join('\n'),
  dt: [
    '## DT 最小任务兜底（实现校验+评审，只读）',
    '依据完整注入的 `Spec card (approved)` 与 D handoff；评审目标是 metadata.branch 指向的 feature 分支，metadata.worktree_dir 定位仓库（而非 TARGET_BRANCH），不猜目标。评审基准只用 DT 上下文 target_branch；缺失则不得猜测或调用 ocr_review，调用 kanban_block(reason 含 target-branch-unresolved) 请求补充分支。核对 changed_files、commit/push、TDD；按 D 声明的 `tdd.runner`/`tdd.command` 评估测试证据并留存 test/build/typecheck/lint/diff/git 证据。D 卡 complete 本身不证明闸已执行；只有 task/gate-passed 证明闸已执行 D 声明命令并接受结果，task/gate-skipped 或无事件为 unverified，task/gate-failed 可能是执行前置门或命令失败、不能单独证明执行。若 DT 上下文没有提供 D 闸结果与明细，必须把 D-gate execution 标记为 unverified 并报告证据缺口；不得从 D complete/handoff 推断命令已运行，也不得重跑任意 D 命令或绕过 DT 只读 guard。系统闸判据：超时优先归环境类；超时以外任何非空 signal 都打回，不论退出码；仅无退出码且无 signal 才归环境类，ShellExecutor 缺失或调用被拒也归环境类；任何非零退出码（包括 126/127、command not found）都打回。仅使用 DT 允许的只读核验方式；若无法核实实际命令或结果，明确标记缺证。若上下文提供 gate result/detail，核对其是否能证明实际命令、退出结果与 worktree；无论是否有闸结果，仍须独立判断验证范围与证据充分性。',
    '仅 target_branch 已解析时按配置引擎调用 ocr_review；工具不可用时 kanban_block(reason 含 review-tool-unavailable)。交付 review_evidence.test={exit:0,runner:<D 在 tdd.runner 声明的 runner>}（runner 必须与 D 声明逐字一致，D 无声明时回落 vitest）与 verdict/issues；issues 必须引用真实 refs 并含 location/basis/problem/suggestion，返工复审保留 refs/resolved。全量测试失败只留痕，不阻断范围内通过。DT 只读，不改源码/产物、不写业务文件、不提交、不注入凭据。',
    DT_CHECKLIST_REFS_REQUIREMENT,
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
      return `${PHASE_INSTRUCTIONS.dt}\n本地模式：评审页经 fs 写入 <库根>/wiki/queries/${ctx.chainId}/review/<name>.md（库根由运行时注入）；其余只读与交付约束不变。`;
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

/** 评审 issues 统一格式化：保留定位、依据、问题/建议、refs、对账状态与证据指针。 */
export function formatIssues(issues: ReviewEvidence['issues']): string {
  return issues.map((i) => {
    const problem = i.problem || i.detail;
    const suggestion = i.suggestion || i.fix;
    const fields = [
      i.location ? `location: ${i.location}` : '',
      i.basis ? `basis: ${i.basis}` : '',
      problem ? `problem: ${problem}` : '',
      i.problem && i.detail && i.problem !== i.detail ? `detail: ${i.detail}` : '',
      suggestion ? `suggestion: ${suggestion}` : '',
      i.suggestion && i.fix && i.suggestion !== i.fix ? `fix: ${i.fix}` : '',
      i.refs?.length ? `refs: ${i.refs.join(', ')}` : '',
      typeof i.resolved === 'boolean' ? `resolved=${i.resolved}` : '',
      typeof i.legacy === 'boolean' ? `legacy=${i.legacy}` : '',
      i.evidence ? `evidence=${JSON.stringify(i.evidence)}` : '',
    ].filter(Boolean);
    return `- [${i.severity ?? 'info'}] ${i.title ?? ''}${fields.length ? ' — ' + fields.join('; ') : ''}`;
  }).join('\n');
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
