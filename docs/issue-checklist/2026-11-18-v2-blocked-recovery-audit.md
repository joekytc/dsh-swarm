# V2 受阻恢复与测试差异核对

状态：锚定 V2 的原 D 卡 Ask Me 审批正实施；真实工作区变化核验、主会话提醒与真实宿主接线尚待验证。通用非 OCR 受阻恢复仍未闭环。

## 基线

- 工作树 `feat/refact-dispatcher`，HEAD `63f6870216793fc86f20e9496e1f23959ef57b99`，另有用户既有未提交改动。
- 2026-11-18 使用独立临时 DSH_HOME、允许 `/bin/ps` 的执行环境运行当前源码的三个测试文件：27/32 pass、5 failed、exit 1。
- 沙箱内同一角色测试曾有 13 项失败，其中 11 项在允许进程查询后未再失败；不把环境限制判成生产缺陷。

## 已证实事实

1. 新 V2 `RuntimeControlService.applyBlockedDispositionFromBoard` 仅接受 `continue`，并对所有该路径重查 OCR 受阻事实；不符合 OCR 证据的阻碍返回 `condition-unverified`。`external-fixed`、`redirect` 等没有已接入的条件证明，主动拒绝。
2. `KanbanService.applyBlockedDisposition` 在提交事务内要求精确 OCR condition 与持久事实匹配，且再次验证控制凭据。该检查与宿主停止证明分别成立；宿主停止本身不能证明业务阻碍已解除。
3. 新 V2 的旧式 `unblockTaskWithDisposition` 仍拒绝通用恢复。真实目标/权限修订已实现模拟主会话的 Ask Me 审批与原子同卡新轮；真实宿主接线和工作区变化核验尚待验证。不得用 Ask Me 候选绕过一般 unblock 门禁。
4. 已确认施工方案要求四种处置的相应真实条件验证、宿主静止、原子新轮及质量窗口一致性；其中 redirect 涉合同变化需正式批准，abandon 须保持谱系。当前代码只实现了 OCR 受阻的窄路径，不能声称该范围已闭环。

## 五项失败分类

| 失败 | 已观察原因 | 未解决的核验 |
|---|---|---|
| `rejects D completion when automated RED refs or analysis evidence are not bound` | 新 V2 修订审批入口直接拒绝未接入的受控恢复 | 构造已批准修订、同一阻塞 epoch、宿主静止及合同不变量的可信原子路径；不能将测试失败简单改成预期拒绝 |
| `sends the user recovery direction to a D resume followup` | 直接调用旧 `unblockTask`，新 V2 明确拒绝 | 使用正式可信入口并保持该测试的恢复提示断言；依赖相应阻碍恢复能力 |
| `binds a new board disposition round to the exact blocked epoch and persisted host quiescence` | 非 OCR 阻碍无可信条件证明，先返回 `condition-unverified` | 确定测试中的泛化 environment-unavailable 是否需要具体可验证阻碍；不能仅凭 host 静止放行 |
| `keeps a V2 task blocked when its exact Host Agent is unavailable` | 条件验证先于宿主静止检查，未命中 OCR 证明即 `condition-unverified` | 构造合法且已解除的具体条件，再验证缺失 Host 的拒绝及零副作用 |
| `binds a live Agent to the current attempt and preserves late result identity across recovery` | 人工构造非 OCR 的 environment-unavailable 阻碍，缺少受信恢复条件 | 以有真实证明的阻碍构造后验证同 session、迟到结果及新轮身份 |

## 最小实施顺序

1. 为明确的受阻类型和已批准修订梳理现有不可变事实、确认来源、目标及可验证的解除条件；先验证串行事务和事件重放约束。
2. 补可执行的红灯测试，分别覆盖条件未解除拒绝、批准绑定错误拒绝、宿主未停止拒绝、条件变化竞态、同 request 重放，以及合法条件下的新轮与后续提示。保留现有 OCR 正反例。
3. 按阻碍类型逐个增加可信条件与恢复，而非根据任意用户说明或 `environment-unavailable` 字符串通用放行；不让模型自造批准或控制对象。
4. 将旧测试夹具迁移到真实支持的受阻条件；保留其原来检查的同 session、迟到回调与提示语义，不通过删断言掩盖缺口。
5. 运行聚焦测试、typecheck、build，验证 src/lib；再根据变更范围运行测试。真实宿主重载和需求链另行验证，不用模拟测试代替。

## 待确定

除 OCR 与已批准修订之外，哪些阻碍已有机器可核查的解除事实、各类处置应如何绑定持久证据，尚未确认。无可靠证据时保持 blocked，不能先实现泛化放行。

## 2026-11-18 全量基线复核

- 在隔离 DSH_HOME 且允许进程查询的环境中执行 `npm test -- --maxWorkers=2 --minWorkers=1`：`Test Files 10 failed | 215 passed (225)`；`Tests 27 failed | 3826 passed (3853)`；exit 1。原始日志位于 `/private/tmp/dsh-swarm-full-baseline-20261118.log`。该运行先于后续最终 D 修复，不是修复后的全量结果。
- 聚焦三个恢复测试文件为 28/33 pass、5 failed；全量暴露更多受阻恢复、修订、角色接线、交付验证和提示测试失败。各项是否为同一根因、旧夹具或独立问题仍待分类，不能直接归并。
- 用户随后要求先推进最终交付身份链，并明确不将系统性 Git 合入作为既定第四步；恢复测试基准仍未完成，不得标为通过。

## 2026-11-18 D→DT 校准后的修订路径复验

- 单独重跑 `tests/dispatcher/v2-revision-request.test.ts`：8/13 通过、5 失败，exit 1。失败涉及批准修订原子应用、production ports 恢复、可信 rebind/activation 与激活失败记录。
- 根因定位到 `src/domain/kanban-service.ts` 的 `approveRevision`：对 `deliveryAnchorVersion === 1` 的锚定 V2 链抛出 `verified V2 blocked disposition control is unavailable`。production ports 用例因此得到 `ok: false`，没有恢复到 running。
- 同时，`src/tools/contract-tools.ts` 和 `src/tools/main-session-tools.ts` 仍把真实目标/范围/依赖/权限变化描述为可申请用户批准并恢复同一 D 任务。公开能力描述与持久层拒绝行为不一致；这不是 runner-only 方法调整失败。
- 同日 D→DT 关键组合使用隔离 `DSH_HOME` 并允许只读进程身份检查后，13 个测试文件 526/526 通过；其中 V2 D/DT/W3 角色流程 23/23。该结果与修订测试套件分开计数，不能用来覆盖 5 个修订失败。
- 用户最新决定已明确：D 可按项目现有规范选择测试方法；一般方法变化不重批；环境多次尝试仍无法推进时应中继交由用户选择。它没有明确真实目标/权限变化是在原 D 卡经正式审批修订，还是转入新规划链。因此本轮保留安全拒绝，不删失败断言、不将此项写成已闭环。

### 下一步决策与验收

在宣布锚定 V2 的修订/恢复闭环前，用户需选择：

1. **允许同卡修订：**只有真实目标、验收、权限或依赖变化才可申请；系统完成可信条件证明、旧代理停止核验、批准绑定、原子新轮与交付身份重绑，再恢复同一 D 任务。
2. **不允许同卡修订：**锚定 V2 D 全程不开放修订批准；目标/权限变化转入新规划链，并同步调整工具描述和旧测试期望。

验收必须覆盖批准精确绑定、拒绝未授权/过期请求、失败保持原状态、重放幂等、旧轮迟到结果隔离及合法路径的提示/身份连续性。不得只为通过测试而直接移除 V2 拒绝门禁。

## 2026-11-19 用户决定与同卡修订实施

- 用户确认：正常开发链不返回需求澄清、不创建新链、不另派 D。runner-only 方法调整由 D 按项目规范执行并留证；真实目标、验收、依赖、权限或环境影响偏离时仍在原 D 卡处理。
- D 提交候选后，主会话通过 Ask Me 展示旧/新计划、理由、影响、代码摘要与证据，明确询问“批准变更并继续原 D 卡”。拒绝、取消、超时、候选/代码过期或 Host 静止无法证明时，原 D 卡保持 blocked。
- 批准事务绑定 `userQuestions` receipt、候选 digest、旧/新 policy/plan refs、代码 digest、当前 block epoch、Host quiescence evidence；同一事务解除原 D 卡并开启新 runtime round。`contract-view` 给 D/DT 展示审批来源和审计引用。
- runner-only 候选在 Ask Me 前被拒绝；真实目标变化 Ask Me 路径测试覆盖同一 `taskId`、旧 D 会话停止、回执消费、合同更新和新运行轮次。
- `tests/dispatcher/v2-revision-request.test.ts`：14/14 通过。主会话、合同/投影、恢复、quiescence 等 8 个相关测试文件：224/224 通过。
- D→DT 14 文件矩阵最近一次为 539/540；唯一失败是旧 OCR 历史阻塞错误信息的正则断言。修正兼容错误信息后，`tests/dispatcher/v2-role-prompt-dt-w3.test.ts` 23/23 通过；14 文件矩阵仍待最终整套重跑。
- `tests/services/runtime-control.test.ts` 仍有 2 个非 OCR 环境阻塞恢复用例失败。它们要求对泛化 `environment-unavailable` 自动放行；当前安全策略要求具体可核查的解除事实，所以继续中继/阻塞。这个范围独立于已完成的 Ask Me 同卡修订。
- 真实 DSH 宿主、真实 Ask Me UI、真实 KB 和真实需求链尚未验收；构建成功不能代替这些验收。

## 2026-11-19 旧子代理停止核验接线（Host API 对齐）

### 问题

- 原始反馈：受阻恢复的“旧 Agent 已停止”证明，在真实 Host 上不成立。
- 链路/任务/角色：任意 V2 受阻任务的同卡恢复；D 角色卡及其派生的可续聊子代理。
- 预期行为：批准后开新轮次前，旧 D 会话及其子代理必须已被真实停止并可被机器证明；否则原卡保持 blocked。

### 结论

- 成立性：源码已确认的缺口（改动前的实现）。改动前 `src/services/runtime-host-quiescence.ts` 只调用 `subagents.waitForChildren`（等待），从不主动停止子代理；真实 DSH 依赖 `@deepseek-ai/dsh-subagent@0.2.0-rc.2` 的 `SubagentRuntime` 并不提供 `waitForChildren`，因此真实 Host 下该调用恒为 `false`，子代理目录一旦含 `continuable` 子节点就无法证明已停止。
- 运行时事实：未在真实宿主复现。本条结论来自依赖声明与本仓库源码对照。
- 源码事实：`node_modules/@deepseek-ai/dsh-subagent/lib/types/index.d.ts` 暴露 `drainContinuableDescendants(parents)`、`drainContinuableChildren(parent, childIds)`、`interrupt(targetSessionId, authority)`、`listDescendants(rootSessionId, signal)`；没有 `waitForChildren`。`listDescendants` 返回的行含 `mode: 'one-shot' | 'continuable'`、`activity: 'running' | 'inactive'`、`parentId`、`depth`。
- 推断或未知：`drainContinuableDescendants` 的语义是“关闭该父 Agent 下新的可续聊准入，直到该父退出注册表”。同卡恢复要继续使用同一张 D 卡，因此不能用它；本轮选择 `drainContinuableChildren`，只释放已存在的子代理，不关闭父卡后续派生能力。

### 根因与同类排查

- 根因：证据层按“等待子代理自然结束”建模，而不是按“主动释放并复核静止”建模；Host 契约变更后该假设失效，导致失败关闭但无法真正停掉旧子代理。
- 促成因素：证据字段 `joinedProgressingChildren` 只记录“是否等待到进展中的子代理”，不记录“哪些子代理被释放”，审计无法证明释放动作发生过。
- 相关角色/入口：`src/services/runtime-control.ts`（`applyBlockedDispositionFromBoard`、`prepareRevisionApproval`）、`src/routes/kanban-http.ts`（看板 unblock）、`src/tools/main-session-tools.ts`（主会话 Ask Me 批准）三处都通过同一个 `RuntimeQuiescenceHost` 装配，因此修复点唯一。

### 推荐方案（已实施）

- 改动边界：仅 `src/services/runtime-host-quiescence.ts`、`src/domain/runtime-execution.ts`、`src/domain/projection.ts` 及对应测试。未触碰角色提示、权限矩阵、合同闸和 Git 操作。
- 停止顺序：先停 Agent 自身与自有 job，再按目录深度从最深层开始，用 `drainContinuableChildren(parent, childIds)` 释放每一层的可续聊子代理；仍在运行的一次性子代理逐个 `cancel` 并等待 idle；随后重新读取子代理目录与 Agent 清单，任一后代仍在运行、身份对不上或目录分支不可读即失败关闭。
- 拒绝/失败指引：失败时抛 `runtime host quiescence: ...`，调用方转 `activity-unknown`，原卡保持 blocked，不开新轮次。
- 保留的合法能力：父 Agent 仍可继续派生新子代理；同卡恢复不需要重新规划。
- 证据变化：新增 `drainedContinuableChildIds` 记录被释放的子代理 id；投影层同时接受新格式与历史 `joinedProgressingChildren` 格式，历史事件回放不受影响。
- 需用户确认的决策：已按“不关闭父卡后续派生能力”的最小方案实施，未扩大权限面。

### 验收证据

- `tests/services/runtime-host-quiescence.test.ts`：11/11 通过，含直接子代理释放、嵌套子树最深优先释放、一次性子代理取消、Host 无 drain 能力时失败关闭、目录分支不支持时失败关闭。
- `tests/domain/runtime-projection.test.ts`：28/28 通过，含新格式与历史格式证据的回放。
- `rtk npm run typecheck`：exit 0。`rtk npm run build`：exit 0，`lib/client.js (480486 bytes)`。
- D→DT 14 文件矩阵（隔离 `DSH_HOME` + 只读进程身份检查）：`Test Files 14 passed (14)`、`Tests 681 passed (681)`，exit 0。
- 全量基线（同一隔离环境）：改动后 `Test Files 9 failed | 218 passed (227)`、`Tests 16 failed | 3887 passed (3903)`，exit 1；改动前对照为 `10 failed | 217 passed (227)`、`28 failed | 3818 passed (3846)`，exit 1。
- 归因对照：把本次改动的 3 个源文件单独撤回后重跑，`task-context`、`contract-dt-terminal-review`、`s2-completion-failure-write` 仍各失败 1 项，证明这 3 项来自其他既有重构改动，与本次子代理停止接线无关。

### 仍未闭环

- 通用非 OCR 的 `environment-unavailable` 恢复仍是 `condition-unverified`：`tests/services/runtime-control.test.ts` 2 项、`tests/routes/kanban-http.test.ts` 1 项、`tests/dispatcher/runtime-resume-production.test.ts` 1 项，改动前后失败完全相同。本轮不放开该闸。
- 真实 DSH 宿主未加载本轮构建，`drainContinuableChildren` 未在真实宿主上跑过；`lib/` 已重建但未重新加载 profile。

## 2026-11-19 既有失败归因与修复（全量 28 → 4）

### 问题

- 全量基线长期停在 28 项失败，无法区分「本次改动引入」与「更早重构遗留」。
- 部分角色派发测试断言的是已被设计取代的行为（OCR 缺失阻塞 DT、旧 `unblockTask` 人工解除、旧提示文案）。

### 结论

- 成立性：全部为既有源码/测试不一致，无一项是本次子代理停止接线引入。
- 证据：逐项用 `git stash push -- <本次改动文件>` 做对照实验，撤回后失败集合不变或扩大；`task-context`、`contract-dt-terminal-review`、`s2-completion-failure-write` 三项在撤回本次改动后仍失败。
- 全量演进（隔离 `DSH_HOME` + 只读进程身份检查）：改动前 28 失败 → 子代理停止接线后 16 → 修 3 项后 13 → 再修角色派发夹具与 OCR 提示后 4 失败（3902 项中 3898 通过）。

### 已修复项与根因

| 项 | 根因 | 修法 |
|---|---|---|
| `tests/dispatcher/task-context.test.ts` | `src/domain/tdd-plan.ts` 的 D 紧凑块文案已按 D→DT 校准改写，测试仍断言旧文案 | 测试期望改为新文案与新语义（`project-recommendation` / `user-requirement` / 转运行时中断），源码不变 |
| `tests/domain/contract-dt-terminal-review.test.ts` | 新增的 W2 发布校验要求 `sourceRefs` 等于当前激活计划 ref，夹具仍用占位 ref | 夹具改用真实 `planRef`，与生产发布服务一致 |
| `tests/domain/s2-completion-failure-write.test.ts` | needs-evidence 回退改为 `interruptRuntime(category:'runtime-assembly')`，测试仍找 `signedFailureFact('runtime-assembly')` 字面量 | 断言改为检查中断分支与其分类，并断言该分支不走 `blockTask` |
| `tests/dispatcher/v2-role-contract-dispatch.test.ts` | 夹具未走 `issuePhaseCardAdmission`、未提供 `defaultModel`/`storageDir`；断言的是已被 R0-14 取代的 blocked 语义 | 夹具改为真实 phase admission 与受控 continuation；断言改为 interrupted 语义；删除与「OCR 不阻塞 DT」冲突的用例 |
| `tests/dispatcher/v2-role-prompt-pt-resume.test.ts` | 用旧 `unblockTask` 解除 V2 阻塞（该路径已被有意关闭） | 改用 `runtimeControlFor(service).continueFromBoard` 的受控续跑，断言中断原因与人工续跑说明分列 |
| `tests/e2e/prompt-loader-composition.test.ts`、`tests/dispatcher/v-orchestrator.test.ts` | DT legacy 阶段指令仍写「引擎不可用就阻塞 review-tool-unavailable」，与「OCR 不可用不阻塞 DT」矛盾 | 源码与快照同步为：OCR 不可用/失败不阻塞 DT，独立评审并记录依据；target 未解析仍按 `target-branch-unresolved` 处理 |

### 仍未闭环

- 剩余 4 项全部是通用非 OCR `environment-unavailable` 恢复缺口：`runtime-control` 2 项、`kanban-http` 1 项、`runtime-resume-production` 1 项。它们要求可核查的解除事实，当前策略返回 `condition-unverified` 并保持中继/阻塞。改动前后失败集合完全相同。
- 真实 DSH 宿主未加载本轮构建；`lib/` 已重建但 profile 未重载。
