# kanban_complete 最小逐步清理实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在不改变 V2 `kanban_complete` 对外入口、角色交付要求和 fail-closed 证据门禁的前提下，先完成一刀可验证的职责收敛，再为后续角色专属校验拆分建立边界。

**Architecture:** `kanban_complete` 继续作为唯一角色交付提交入口。第一阶段只抽出并统一已有的通用完成前置事实，角色专属校验、runtime 收口、checklist 生命周期和下游编排继续由现有服务负责。后续每次只移动一个可独立验证的职责块，任何拆分都必须保持事件顺序、错误分类、权限边界和真实证据来源不变。

**Tech Stack:** TypeScript、NodeNext、Vitest、现有 V2 contract/run/assessment、DSH Web、Git；不引入新依赖。

## Global Constraints

- V2 是唯一执行协议；旧链只读，不能为旧链新增执行兼容逻辑。
- 本阶段不改变 `kanban_complete` 工具参数、角色必需交付字段、权限矩阵、事件持久格式、阶段顺序、W3 admission 或 merge/closeout 后续逻辑。
- 保留 D、DT、W2、W3 的真实交付、review、checklist、runtime 和 publication 证据。缺证据时继续拒绝或阻塞。
- 不修改历史事件、不伪造 verdict、不通过空 issues、空 handoff 或模型自述放行。
- 不删除 `kanban_complete`、`kanban_completion_descriptor`、系统 `blockTask`、blocked completion input 或 runtime quiescence 证明。
- 当前工作区存在其他会话未提交改动。施工前记录相关 status 和 diff，只修改本计划明确列出的文件，不 reset、clean、覆盖、删除或自动提交其他会话文件。
- 所有命令经 `rtk` 执行。修改 `src/` 后必须运行 `rtk npm run build`，并核对 `lib/` 产物包含相应源码改动。
- 测试只使用实际存在的测试文件和正式入口。既有失败必须先记录基线，不能把既有失败归因于本计划。
- 任何需要修改公开工具 schema、必需字段、权限矩阵、事件格式或阶段规则的发现，停止该子任务并向用户报告，不在本计划内擅自扩大范围。

## 当前语义基线

`kanban_complete` 的统一定义固定为以下顺序，后续拆分不得改变其含义：

```text
身份与任务绑定
→ 输入类型恢复
→ 通用交付字段预检
→ 角色专属交付校验
→ checklist / review / runtime 证据校验
→ 提交前重新确认当前绑定
→ 原子写入 handoff、review 终态、runtime closeout 和 task/completed
```

以下行为属于本轮明确保留内容：

- DT 完成写入 terminal review event。
- `review/failed` 缺 evidence 时只从可信 handoff 回退，不改历史事件。
- blocked card 保存被拒 handoff，解除阻塞时按同一事实复核。
- 已结束且无新增 assistant/tool 输出的 session 不再无限复用。
- W3 建卡依赖 DT completion、review、rework parent 和 checklist 事实，不由 `kanban_complete` 直接创建 W3 卡。

## Task 0：冻结当前完成入口事实

**Files:**
- Read: `src/domain/kanban-service.ts`
- Read: `src/tools/kanban-tools.ts`
- Read: `src/domain/delivery-contract.ts`
- Read: `src/domain/review-completion.ts`
- Read: `src/services/runtime-control.ts`
- Read: `src/services/checklist-lifecycle.ts`
- Read: `tests/domain/completion-preflight.test.ts`
- Read: `tests/dispatcher/completed-role-session-scripted.test.ts`
- Create: `docs/issue-checklist/2026-12-07-kanban-complete-cleanup-baseline.md`

**Interfaces:**
- Consumes: 当前源码、既有测试、当前工作区 status 和相关 diff。
- Produces: 一份只读基线，列出 `kanban_complete` 的阶段顺序、每个角色专属分支、写入事件、错误分类和测试入口。

- [ ] **Step 1: 记录工作区基线**

  运行 `rtk git status --short`、`rtk git diff --stat` 和相关文件的 `rtk git diff -- <paths>`。只记录事实，不调整其他会话文件。

- [ ] **Step 2: 建立完成入口责任表**

  在基线文档中按“身份绑定、输入恢复、通用字段、角色校验、系统证据、原子写入、下游触发”列出实际函数和事件。明确 `preflightCompletion`、`completeTaskOnce`、`completionDescriptor` 的关系。

- [ ] **Step 3: 建立保留与后续候选表**

  将每个逻辑标记为 `保留在完成入口`、`首刀候选`、`后续独立阶段` 或 `本轮不动`。首刀候选只允许通用完成前置事实，不能包含 D Git、DT review preparation、checklist recovery、runtime closeout 或 W publication。

- [ ] **Step 4: 运行基线定向测试**

  运行 `rtk proxy env DSH_HOME="$(rtk mktemp -d /private/tmp/dsh-kanban-complete-baseline.XXXXXX)" npm test -- --maxWorkers=2 --minWorkers=1 tests/domain/completion-preflight.test.ts tests/dispatcher/completed-role-session-scripted.test.ts tests/tools/kanban-tools.test.ts`，记录原始输出、pass/total 和退出码。

## Task 1：定义首刀的通用完成前置边界

**Files:**
- Modify: `src/domain/kanban-service.ts`
- Modify: `tests/domain/completion-preflight.test.ts`
- Modify: `tests/tools/kanban-tools.test.ts`
- Create only if existing structure cannot express the boundary: `src/domain/completion-common.ts`

**Interfaces:**
- Consumes: Task 0 的责任表和现有 `CompletionPreflightResult`。
- Produces: 一个不改变公开 API 的内部通用前置边界。其输入必须包含当前 task、actor、handoff 和 `boundTaskId`，输出继续使用现有结构化 preflight 错误。

- [ ] **Step 1: 先写失败测试**

  增加测试，证明 D、DT、W2、W3 在以下输入下使用同一通用规则：空 summary、metadata 非对象、缺少通用 delivery key、显式 review target 与当前绑定不一致、`boundTaskId` 不一致。测试必须断言错误路径、owner、task status 和是否写入 `task/completed`。

- [ ] **Step 2: 运行新增测试确认基线行为**

  运行对应 Vitest 文件，确认新增断言在未修改前准确暴露当前差异。若当前实现已经满足，测试应改为锁定现有行为，不为了制造失败而改变预期。

- [ ] **Step 3: 只抽取重复通用逻辑**

  将已经由 `preflightCompletion` 和正式完成共同依赖的通用事实收敛到一个内部函数或现有结构中。禁止复制一套新校验器。正式完成仍必须调用角色专属 gate，并在最终写入前重新检查当前绑定。

- [ ] **Step 4: 保持专属逻辑原位**

  本任务不得移动或重写以下逻辑：`gateV2Hook`、`prepareContractReviewCompletion`、`checklistLifecycleHook`、`runtimeCompletionCloseoutEvents`、publication receipt 校验、blocked disposition、W3 admission 和 legacy 分支。

- [ ] **Step 5: 运行首刀定向测试**

  运行 `tests/domain/completion-preflight.test.ts`、`tests/tools/kanban-tools.test.ts`、`tests/dispatcher/completed-role-session-scripted.test.ts`。记录测试结果和事件断言，确认 `dryRun` 与正式提交仍共享字段预检但不共享正式质量闸副作用。

## Task 2：锁定 DT 证据链回归

**Files:**
- Modify: `tests/services/checklist-lifecycle.test.ts`
- Modify: `tests/domain/completion-preflight.test.ts`
- Modify: `tests/dispatcher/v2-role-prompt-dt-w3.test.ts`
- Read: `src/services/checklist-lifecycle.ts`
- Read: `src/domain/review-completion.ts`

**Interfaces:**
- Consumes: Task 1 的通用边界和现有 DT/V2 事件模型。
- Produces: DT 完成、拒绝、阻塞、复核和下游可消费事实的回归保护。

- [ ] **Step 1: 增加历史 review/failed 缺 evidence 的可信回退用例**

  构造缺 evidence 的历史失败事件，并提供可信 review handoff。断言 `reworkIssueRefs` 能恢复问题引用，且不修改历史事件、不伪造 verdict。

- [ ] **Step 2: 增加缺可信来源的 fail-closed 用例**

  删除 handoff 或让其跨任务、跨链、跨 review target。断言 `kanban_complete` 不写 `task/completed`，错误明确指出缺少 repair issue refs 或可信来源。

- [ ] **Step 3: 增加 terminal review event 用例**

  通过正式 DT completion 入口，断言同时产生 review terminal event、task/completed 和下游可读取的 current review 状态。

- [ ] **Step 4: 增加 blocked completion input 复核用例**

  断言阻塞时保存被拒 handoff，后续 re-check 使用同一 handoff。无 handoff、无 re-check 或 session 不可验证时继续 fail-closed。

- [ ] **Step 5: 运行 DT 定向测试**

  运行上述三个文件，记录每个文件的 pass/total 和退出码。既有 V2 fixture 失败单独记录，不通过降低 DT 门禁来消除。

## Task 3：验证首刀没有扩大系统职责

**Files:**
- Modify: `tests/dispatcher/v-orchestrator.test.ts`
- Modify: `tests/services/runtime-control.test.ts`
- Modify: `tests/dispatcher/runtime-resume-production.test.ts`
- Read: `src/dispatcher/v-orchestrator.ts`
- Read: `src/services/runtime-control.ts`

**Interfaces:**
- Consumes: Task 1 的完成入口行为和 Task 2 的 DT 终态事实。
- Produces: 证明 `kanban_complete` 不直接创建 W3、不复用失效 session、不绕过 runtime control 的回归证据。

- [ ] **Step 1: 增加 stale resumed session 用例**

  构造已有 `session/end-seed`、followup 后无 assistant/tool 输出的 resumed V session。断言旧 `sessionId` 被清空，下一次 wake 使用 `agents.create`。

- [ ] **Step 2: 增加 DT 到 W3 admission 用例**

  构造 DT 已完成、review terminal event 存在、返工 D parent 和 checklist re-check 均有效的状态。断言 V 只负责创建 W3 admission，不由 `kanban_complete` 直接创建卡。

- [ ] **Step 3: 增加未知活动拒绝用例**

  构造没有 verified quiescence 或没有 handoff 的 blocked card。断言继续返回 `condition-unverified` 或 `activity-unknown`，不产生 `task/unblocked`。

- [ ] **Step 4: 运行编排与恢复定向测试**

  运行上述三个文件，记录真实事件序列和退出码。

## Task 4：二次审查决定下一刀是否值得做

**Files:**
- Modify: `docs/issue-checklist/2026-12-07-kanban-complete-cleanup-baseline.md`
- Read: Task 1 的源码 diff、Task 2 和 Task 3 测试结果

**Interfaces:**
- Consumes: 首刀源码差异、定向测试和构建结果。
- Produces: 独立审查结论，决定是否进入下一阶段，不自动扩大范围。

- [ ] **Step 1: 对照四个停止条件**

  如果出现以下任一情况，停止继续拆分并记录阻塞：公开 schema 需要变化、事件顺序变化、测试只能通过放宽门禁、无法区分本次失败与既有失败。

- [ ] **Step 2: 评估首刀收益**

  只有同时满足“减少重复逻辑、保持错误结构不变、减少或不增加角色分支、定向测试覆盖”才允许进入下一刀。只减少文件行数不算收益。

- [ ] **Step 3: 明确后续阶段**

  后续候选按顺序只能是：D delivery validator、DT review validator、checklist lifecycle adapter、runtime closeout adapter。每项必须单独建计划或补充本计划，不在首刀中顺手处理。

## Task 5：构建与范围验证

**Files:**
- Read: `src/**` 和本计划涉及的测试文件
- Verify: `lib/**`

**Interfaces:**
- Consumes: Task 1–4 的已验证源码与测试结果。
- Produces: 可复核的源码、测试、构建和 diff 证据。

- [ ] **Step 1: 运行 typecheck**

  运行 `rtk npm run typecheck`，记录原始输出和退出码。

- [ ] **Step 2: 运行 build**

  运行 `rtk npm run build`，记录原始输出和 `lib` 产物大小。检查 `lib/domain/kanban-service.js` 或新增对应产物包含本次源码改动。

- [ ] **Step 3: 运行 diff check**

  运行 `rtk git diff --check`，并核对变更文件没有混入其他会话修改。

- [ ] **Step 4: 分开报告四层结果**

  最终报告分别写明源码实现、定向测试、typecheck/build、真实 Web/真实链路。没有重启或没有真实入口证据时，只写“待真实验收”。

## 明确暂不处理

- 不在本计划中删除所有 legacy/V1 分支。V2-only 断代需要独立计划，避免与完成入口重构混在一起。
- 不在本计划中删除 lint 适配。`2026-12-02-v2-completion-reduction.md` 的 lint 决策门和已批准计划要求必须先独立核实，不能借完成入口清理顺手删除。
- 不在本计划中修改 PT/DT target schema。目标快照是否足以移除显式 target 需要独立证据，不在首刀假设解决。
- 不在本计划中调整 W2/W3 publication receipt、merge、PR、发布、合入或 closeout 后续状态机。
- 不在本计划中自动处理真实链、重建历史卡、补写历史事件或重启生产 Web。

## 需要用户拍板的事项

当前没有阻塞本计划启动的必须决策。计划明确保持公开 schema、必需字段、事件格式和阶段规则不变，因此不触发仓库规则中的“Ask first”变更。

如果后续实施发现必须修改以下任一项，将在对应子任务停止并单独请求确认：

1. `kanban_complete` 公共参数或 metadata 必填字段。
2. 事件 payload、事件顺序或历史回放格式。
3. 角色权限、V2 阶段准入、W3 admission 或 merge/closeout 状态机。
4. 需要删除已批准计划中的 lint、target、publication 或 runtime 证据要求。

## 计划自审结论

- 范围已拆成可独立验收的首刀和后续阶段，未把 D、DT、checklist、runtime、W3 一次性重写。
- 首刀不改变公开入口，避免触发 schema/API 审批依赖。
- DT 历史证据缺失、解除阻塞、terminal review 和 W3 建卡前置均有独立回归项。
- 明确区分 `kanban_complete` 提交交付与 V 编排下游建卡，避免再次把两个职责混在一起。
- 计划不把测试、build 或源码状态外推为真实 Web 验收。
