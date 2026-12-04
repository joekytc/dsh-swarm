# 2026-11-24 V2-only 断代与 legacy 清理交接

> **2026-11-25 修订：** 本文的 A–F 清理已合并进 `docs/superpowers/plans/2026-11-24-v2-tool-contract-resilience/IMPLEMENTATION.md` §10，执行顺序改为 **A→D→E→C→B→F（B 最后，先迁 V2 fixture）**。本文保留为只读盘点记录；实施以 §10 为准。

## 交接状态

- 日期：2026-11-24。
- 当前工作树：`dsh-swarm`，分支 `main`，HEAD `85b713b`。
- 本轮动作：只读盘点，未改业务代码；本文件是交接记录。
- 盘点基线：当前工作树（含未提交的 V2 工具合同、预算、OCR、checklist、完成工具硬闸改动）。
- 目标：不需要兼容旧数据，收敛为全新 V2 链路；保留权限、证据、状态机、gate、发布回执和人工确认。

## 先读

1. `docs/superpowers/plans/2026-11-24-v2-tool-contract-resilience/IMPLEMENTATION.md`
2. `docs/superpowers/plans/2026-11-24-v2-tool-contract-resilience/PROGRESS.md`
3. `docs/superpowers/plans/2026-11-24-v2-tool-contract-resilience/BLOCKED.md`
4. 本文件
5. `AGENTS.md`

## 当前工作树保护项

以下已有未提交改动必须保留，清理时不得覆盖：

- Windows OCR：`src/services/ocr-cli.ts`、`lib/services/ocr-cli.js`、`lib/services/ocr-cli.d.ts`。
- checklist 标题覆盖：`src/services/checklist-lifecycle.ts`、`lib/services/checklist-lifecycle.js`、相关测试。
- 完成工具硬闸：`src/dispatcher/session-identity.ts`、`src/dispatcher/runner-setup.ts`、`tests/dispatcher/runner-completion-tool-gate.test.ts`。
- V2 工具合同/预算/descriptor 相关改动与 `lib/` 构建产物。

不要提交、推送、发布；不要回滚上述改动。真实 DSH Web 验收不能由自动化冒充。

## 核心结论

当前不是“少量 legacy 兼容”，而是 legacy 与 V2 两套可运行合同并存：

- legacy 链可以没有 `executionContractVersion:2`，继续走旧 runner、旧 prompt、旧 delivery receiver。
- V2 链有 policy/plan/runtime/round/attempt/descriptor，但并未在入口处禁止 legacy 新链。
- 任务状态 `failed` 同时被 V2 runner/dispatcher 和 legacy projection 使用，已出现“半迁移”冲突。

源码 `src` 中 legacy 文本命中约 274 处、34 个文件；客户端 2 处；测试 447 处、67 个文件。数字只是扫描信号，不代表全部应删除行数。

## 必须优先处理的阻断点

### B1. 仍可静默新建 legacy 链

- `src/routes/prefix-router.ts:572` 的 `/openspec` 分支仍调用 `createChain`，但没有传 `executionContractVersion:2`。
- `src/domain/execution-contract-version.ts:121` 把 `undefined/null` 映射成 `legacy`。
- `src/config.ts:125` 的 `contracts.v2Admission` 默认是 `closed`；本机当前 `config-override.json` 未覆盖该项。

影响：直接删除 legacy 分支但不调整准入默认值，`/openspec` 会无法创建新链；不删除则该分支继续产生 legacy 链。

先决决策：新环境默认 `acceptance` 还是 `open`；`closed` 只能作为明确停用开关，不能让入口静默落 legacy。

### B2. 派发仍可回退旧 runner

- `src/dispatcher/dispatcher.ts:172-179`：V2 用 `runV2Task`，否则 `runner.runTask`；`failed` 仍有旧重试/熔断分支。
- `src/dispatcher/task-context.ts:737-760`：非 V2 继续注入 legacy prompt、legacy D duties 和冻结 TddPlan。

影响：只要还有非 V2 链，旧请求、旧任务、旧状态机仍可运行。V2-only 需要把它变成 fail-closed 或只读归档路径。

### B3. `task/failed` 与 V2 runtime 冲突

- `src/domain/projection.ts:686` 明确拒绝 adopted V2 链上的 `task/failed`。
- 但 `src/domain/kanban-service.ts`、`src/dispatcher/agent-runner.ts`、`src/dispatcher/dispatcher.ts` 仍保留 `failTask`/failed 重试路径。
- `src/domain/types.ts:14` 仍包含 `triage`、`failed`。

影响：这是正确性风险，不只是 legacy 噪声。V2-only 必须先把 runner 失败统一映射到 `runtime/interrupted`、`runtime/retry-scheduled` 或系统 `blockTask`，再删除 `failed` 状态。

## Legacy 清理清单

### 1. 建链入口与版本标记

- `prefix-router.ts:572` 的 legacy `/openspec` 建链分支。
- `execution-contract-version.ts:121` 的 `legacy` 映射。
- `config.ts:125` 的默认 `closed` 准入。
- `projection.ts:475-487` 在 `chain/created` 中把缺失版本归一成 legacy。

处理：链创建只接受 `executionContractVersion:2`；旧链只归档/只读，不进入 dispatcher。

### 2. 双 prompt / 双角色规则

- `src/dispatcher/legacy-role-instructions.ts` 整文件约 156 行。
- `task-context.ts` 的 legacy 分支：`:120-437`、`:649-682`、`:737-760`。
- `phase-model.ts` 的 `buildLegacyPhaseInstruction` 和 legacy V 指令。
- `v-orchestrator.ts` 中非 V2 的 legacy instruction 分支。

处理：`RoleContractView` 成为唯一 prompt 源；V2 contract view 失败只允许中断/报告，不 fallback legacy。不要恢复 comment 假交付。

### 3. 双 delivery receiver / 旧 schema

- `task-context.ts:209` 的 `LegacyReceiverFacts`。
- `task-context.ts:419` 的 `legacyDeliverySection`。
- `task-context.ts:72-80` 的 legacy checklist 提示。
- `delivery-contract.ts:501-507` 中旧 mode 条件与 `w:file` 断代残留。
- `role-contract.ts:194-217`：`review_evidence.reviewPage` 与顶层 `reviewPage` 兼容 alias。

处理：只保留 V2 descriptor/`kanban_complete` 预检。`artifacts_path` 保留为计划产物；`reviewPage` alias 可删除。不得删除 `kanban_complete`、`kanban_comment`、服务端 `blockTask`。

### 4. checklist 双版本

- `checklist-lifecycle.ts:171`：`checklistContractVersion !== 1 -> legacySkip`。
- `openspec-checklist.ts:118-120`：无完成 P handoff 时返回 legacy。
- `types.ts:78-79`、`projection.ts:538-539`、`client/timeline-model.ts:44-45,143-144`：`chain/checklist-legacy`、`chain/capability-missing` 事件及标签。

处理：新 V2 链固定 checklist v1；旧链标记归档。不要让 lifecycle 静默放行一个缺少合同的新链。

### 5. W1 / prefetch / 旧 W 发布

- `types.ts:13` 的 `file/external/align` 模式。
- `toolsets.ts:551` 的 `w:file -> w1`。
- `tools/prefetch-tools.ts:17-50` 的 `prefetch_file/external/kb`。
- `roles/wiki-worker.ts:62` 的旧 prefetch 执行。
- W2 仍注册 prefetch，但 V2 R20 没有 prefetch 阶段；W3 已移除。
- legacy W 仍走 `wiki_write.pagePath`；V2 remote W 已具备 content-only `contract_publish`。

处理：V2 只保留 W2/W3 的受绑定发布回执；删除 W1、W2 prefetch 前先用真实调用链确认没有业务读取。不要误删 `prefetch-manifest.ts`：它是 planning evidence schema 的组成，不是旧 W1 工具。

### 6. SpecCard TDD 第二真源

- `spec-card-tools.ts:93` `spec_card_tdd_preflight`。
- `spec-card-tools.ts:116` `spec_card_amend_tdd_plan`。
- `main-session-tools.ts:496` 把两者注册到主会话。
- `projection.ts:785-790` 对旧 SpecCard payload 的 `tddPlan/targetBranch` 归一。
- V2 新链仍会把 planning checklist 的 `tddPlan` 写入 SpecCard，但 V2 D/DT 的真实计划来自 Contract plan/descriptor。

处理：保留 `planningChecklist.tddPlan`（规划输入）和 V2 contract plan；删除 `SpecCard.tddPlan` 的修订/预检入口，至少先在新 V2 链隐藏。不要把两套 TDD 都保留成可编辑真源。

### 7. 旧计划/KB 页面

- `planning-tools.ts:797` legacy checklist 输入与 draft 混用。
- `planning-tools.ts:864-965` legacy policy baseline、legacy receipt/rebind。
- `main-session-tools.ts:134-135,1045` legacy KB 页面重建流程。

处理：新 `/plan` 只接受结构化 PlanningChecklist；旧页重建只作为一次性迁移工具或直接下线。KB 写入失败不得用临时副本冒充已保存。

### 8. 旧事件/回放兼容

- `projection.ts` 多处“旧事件 payload 缺字段 -> null”归一。
- `chain/checklist-legacy`、`chain/capability-missing` no-op 事件。
- 旧 `task/failed` 兼容路径。

处理：无旧数据时，projection 对缺失关键字段 fail-closed；旧链事件先归档隔离，不混入新链 replay。

### 9. 客户端展示噪声

- `client/timeline-model.ts` 的 legacy 事件标签。
- `client/workflow-model.ts` 的 V2 版本门。
- 旧 `triage/failed` 展示映射。

处理：低风险，最后随事件/状态类型一起删除；不要先改客户端而让服务端仍发旧事件。

## 全链路影响评估

### 覆盖

当前覆盖有三类来源：V2 contract plan、legacy checklist/receiver、旧 SpecCard TDD。清理后只保留：

- P：`execution_plan` + `pt_risk` + `pt_decision`
- D/DT：当前 Contract plan 的 item/target/obligation/runs/assessments
- checklist：V2 checklist v1 的 tasks.md 生命周期核对

### 交接

目标交接链应只有一条：

- P：`artifacts_path` + `pt_decision` + `checklist_contract`
- PT：`review_evidence`
- W2：publication receipt
- D：`changed_files`/`commit_hash`/`worktree_dir`/`tdd`
- DT：`review_evidence`
- W3：publication receipt + report

全部经 `kanban_completion_descriptor`/统一预检；不能再有 legacy delivery section 与 descriptor 并行。

### 流转

目标阶段：

`V -> P -> PT(按 pt_decision 可选) -> W2 -> D -> DT -> W3 -> 人工验收/合入`

每个阶段卡必须来自 phase admission；无 phase admission 不得直接建任务卡。V2 orchestrator 是唯一派发入口，旧 `runner.runTask` 只允许归档/只读路径。

### 任务卡状态

V2 目标状态：

- 任务：`todo/ready/running/interrupted/blocked/done/archived`
- runtime：round / attempt(reserved/active/settled) / interruption / continue / retry-scheduled
- chain：`planning/executing/awaiting-human-acceptance/awaiting-merge-confirm/blocked/completed`

建议删除：`triage`、`failed`、`align` 以及新卡上的 `file/external`。`failed` 删除前必须先完成 runner 错误到 runtime/blocked 的重路由。

## 目标 V2-only 设计

1. 建链：`/openspec` 只接受结构化 planning checklist + 已批准 execution contract；不满足即拒绝，不落 legacy。
2. 准入：`v2Admission` 明确为 `acceptance` 或 `open`；`closed` 只表示暂停建链，并给明确错误。
3. 编排：V 只建阶段卡；所有卡必须经过 phase admission、runtime round/attempt，不接受模型直接创建任意角色/父关系。
4. 合同：P/PT/W2/D/DT/W3 只使用 `RoleContractView + DeliveryDescriptor`；`kanban_completion_descriptor` + dry-run/preflight 是唯一完成入口。
5. 发布：W2/W3 只使用受绑定 publication receipt；remote 使用 content-only `contract_publish`，local 使用受合同服务约束的本地发布工具；不接受模型自造 pagePath。
6. 状态：任务失败走 runtime interruption 或系统 block；不再用 `task/failed` 驱动调度。
7. 证据：保留 D worktree anchor、Contract runs/assessments、DT review、W3 publication、checklist lifecycle、人工验收和权限矩阵。

## 建议执行顺序

### 阶段 A：入口封口（先做）

- 删除/禁用 `prefix-router.ts:572` legacy 建链分支。
- `chain/created` 只接受 V2。
- 非 V2 链进入 archived/readonly，不再派发。
- 明确 `v2Admission` 默认值。
- 验证：closed 模式下 `/openspec` 明确拒绝；acceptance/open 模式能建 V2 链。

### 阶段 B：派发与 prompt 单轨

- 删除 `dispatcher.ts` 的 legacy runner 分支。
- 删除 `legacy-role-instructions.ts`、`task-context` legacy 分支、`phase-model` legacy instruction。
- V2 contract view 失败只中断，不回退。
- 验证：P/PT/W2/D/DT/W3 首卡、续跑、返工都只看到 descriptor 合同。

### 阶段 C：receiver 与字段收口

- 删除 `LegacyReceiverFacts`、`legacyDeliverySection`、旧 schema 复制。
- 删除 `reviewPage` alias，保留 `artifacts_path`。
- 验证：多字段错误一次返回；缺字段不写 `task/completed`。

### 阶段 D：工具面与 TDD 真源

- 删除 prefetch、W1/w:file、`spec_card_tdd_preflight/amend`、legacy `tdd_bootstrap`。
- 保留 `kanban_complete/comment`、系统 block、D worktree/gate、DT review、publication/gate。
- 验证：V2 W2/W3 发布、D TDD gate、DT review、V 工具面。

### 阶段 E：状态机收口

- 先重路由 `failTask`，再删除 `failed/triage/align`。
- 更新 dispatcher/watchdog/runtime retry。
- 验证：取消、超时、重试、interrupt、continue、block、任务终态。

### 阶段 F：planning/KB/客户端

- 下线旧 planning checklist 输入和 legacy KB 页重建。
- 删除 legacy 事件标签和旧 payload 归一。
- 验证：新规划从保存、确认、建链到 P 卡无旧页依赖。

## 验证矩阵

| 场景 | 期望 |
|---|---|
| 未带 executionContractVersion 建链 | 拒绝，不产生链 |
| `v2Admission=closed` | 明确停用错误，不落 legacy |
| `v2Admission=acceptance/open` | V2 链创建成功 |
| P 首卡 | P 取 descriptor，一次合法 complete |
| PT 可选 | `pt_decision.needed=false` 跳 PT，true 进入 PT |
| W2 | 发布计划，受绑定 receipt |
| D | worktree anchor、plan items、RED/GREEN gate |
| DT | 当前 review target，accepted/rejected 明确 |
| W3 | accepted review + publication checkpoint 后归档 |
| 失败/取消 | 只产生 runtime interruption 或系统 block，不产生 V2 `task/failed` |
| 旧链数据 | archived/readonly，不派发，不混入新 replay |
| 旧 alias | `reviewPage`/旧 mode/旧 prefetch 不被新链接受 |

自动化至少覆盖：入口准入、role contract、delivery descriptor、checklist lifecycle、toolsets、runtime budget/control、dispatcher、state machine、publication、client 事件映射。最后仍需真实 DSH Web 全链验收。

## 不要误删

- 不删 `kanban_complete`、`kanban_comment` 和服务端 `blockTask`。
- 不删 D worktree anchor、Contract runs/assessments、DT review、W3 publication、human acceptance、permissions、checklist lifecycle。
- 不删 `prefetch-manifest.ts`：planning evidence 仍在用。
- 不删 `planningChecklist.tddPlan`：它是 V2 规划输入；要删的是 `SpecCard.tddPlan` 的第二修订入口。
- 不删 `artifacts_path`：它是 P 计划产物；要删的是 `reviewPage` alias。
- 不用 mock 替代被测执行入口；不跳过断言；不用 comment 冒充交付。

## 待拍板

1. `v2Admission` 的默认目标：`acceptance` 还是 `open`？
2. 是否还有需要收尾的活跃 V2 链；若有，先完成/归档，还是保留一次 policy upgrade？
3. W2 的 `prefetch_*` 是否还有真实业务读取；若无，按死面删除。
4. `SpecCard.tddPlan` 是否直接删除，还是只在新 V2 链隐藏并保留只读历史？
5. 旧 storage 的事件日志是归档到独立目录，还是新 V2 profile 重新起存储根？

## 交接给下一位

下一位执行者应先确认上述 5 个拍板项，再按阶段 A-F 推进。每一步只做单层清理，不把“删 legacy”与“改 gate 语义”混在一个不可验证提交里；每阶段更新 `docs/superpowers/plans/2026-11-24-v2-tool-contract-resilience/PROGRESS.md`，真实阻塞写入 `BLOCKED.md`。本轮只完成盘点与交接，不代表 legacy 已清理，也不代表真实 DSH Web 已验收。
