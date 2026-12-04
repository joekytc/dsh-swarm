# 需求清单保存与一次确认开工实施计划

**Goal:** 资料和 TDD 手段齐备即保存 KB 草稿；用户只需一次明确确认当前清单、执行边界与启动动作，插件完成回执和建链，失败可恢复。

**Architecture:** 保存与授权分离。代理提交需求和证据，服务端生成重复的策略字段；保存草稿不调用审批。建链入口展示保存后的精确清单与策略并取得一次真实用户确认，再复用现有策略及 V2 建链回执校验。所有状态可从 KB 与 ArtifactStore 恢复。

**Tech Stack:** TypeScript、当前安装 DSH tools/Cordis、现有 WikiClient/ContractArtifactStore/规划 journal、Vitest；不增加依赖。

## 约束

- 保留仓库证据、来源、PRD 缺口、TDD 方法和权限闸。
- 不自动判定外部 PRD 已完整；由代理整理并承担相关判断。
- 不做环境通用探针、系统性 Git 合入或扩大角色权限。
- 不覆盖本 worktree 已有改动；lib 仅通过 build 生成。
- 未确认、取消、超时、内容变化、存储不可核验均不得创建链或任务。
- 宿主协议入口需覆盖，不仅测试绕过 defineTool 校验后的业务函数。
- 不把 `exactFiles` 误当源码修改白名单：现有 validatePlan 要求它们进入测试选择。

## Task 1：草稿与策略候选

Files: `src/domain/planning-checklist.ts`, `src/domain/planning-policy-candidate.ts`, `src/tools/planning-tools.ts`, 对应 domain/tools tests。

- [x] 保存缺少批准合同的清单为 `status:draft`，机读段完整保留，V2 准入不阻止草稿保存。
- [x] 增加宿主 defineTool 保存入口测试；从 `execution-contract-v2-required` 红灯变为保存并读回草稿。
- [x] 提取纯函数 `buildPlanningPolicyCandidate(checklist, baselineSha)`。repo/branch/user stories/runner/开发依赖和 bootstrap effects 从清单确定映射；使用稳定 story ID；缺少分支或可运行 TDD 时返回字段错误。函数已接入保存入口并验证。
- [x] 默认候选提出每个 story 的自动化 acceptance 验证（docsOnly 则 documentation/docs-only）、无缺口豁免、无推送、无额外依赖。它们是审批前提案，展示后由用户批准，不代表系统证明覆盖或已获授权。已有明确 policyCandidate 可保留原意并校验。
- [x] 保存 `policyCandidate` 为未批准草稿数据；不在保存工具内调用 userQuestions。历史批准记录仍读取验证；修改后的记录退回草稿。
- [x] 支持宿主 schema 明确接纳对象或单次 JSON 字符串，在统一入口做有界解析后走相同校验；不修补无效 JSON、不猜字段、不无限重试。覆盖原故障中的外层 checklist 包装。通过真实 ToolRuntime 验证，额外拒绝冲突字段和超过 1000000 字符的 JSON。

## Task 2：一次确认与建链

Files: `src/services/planning-start-confirmation.ts`, `src/tools/main-session-tools.ts`, `src/routes/prefix-router.ts`, 相关 services/routes/tools tests。

- [x] 新服务负责草稿启动：核验保存清单、目标仓库及现有 preflight；展示完整清单、策略和“确认即启动”语义。
- [x] 复用现有 requestPlanningPolicyApproval 的精确候选校验与不可变回执，通过服务端适配问答展示开工语义。真实用户未选肯定项不签发启动证据。
- [x] 将这次真实决定及其完整内容绑定保存为可读回启动授权 artifact；只允许服务端验证后恢复，工具参数不能提供批准对象。
- [x] V2 建链确认复用同次已绑定启动决定，严格匹配 session/repo/checklist digest/policy digest；新启动 requestText 采用清单指纹生成的规范请求身份，避免重复措辞创建第二条链；禁止全局自动肯定问答适配器。
- [x] 批准后先写并读回清单 checkpoint，再建链；同一 checkpoint 重试复用回执，避免重复提问与重复建链。新内容无法复用旧确认。
- [x] 所有内存/KB 恢复入口走相同草稿确认服务。原有旧清单继续按原有验证处理，不能靠添加/移除 status 绕过批准合同。

## Task 3：交互与恢复

Files: `src/routes/planning-driver.ts`, `src/tools/main-session-tools.ts`, `src/tools/planning-tools.ts`, `README.zh-CN.md`, 对应测试。

- [x] 指引统一为保存 KB 草稿、展示并确认、建链；删除“存储前必须审批”和服务缺失时兼容保存的矛盾说明。
- [x] KB 不可达明确返回临时副本事实；服务不可用或用户取消保留原草稿；后续可从同一 ref 恢复。
- [x] 覆盖批准中内容变化、取消、超时、写成功响应丢失、批准后进程恢复、重复请求和不同仓库/会话拒绝。

## Task 4：验收与交付

- [x] 运行相关 domain、planning tools、main tools、prefix route、planning driver、审批和 V2 准入矩阵。
- [x] 在独立临时 DSH_HOME 下执行测试；检查实际 KB 内容、持久化回执及链/任务事件，而非仅断言提示文字。
- [x] `rtk npm run typecheck`、`rtk npm run build`、定向 diff 检查与 `git diff --check`。
- [x] 用当前构建入口做组合测试，证明一次真实回答对应一次建链且取消对应零建链。最后报告源码/构建验证与用户手动重载后的真实 Web 验收分别是什么状态。

## 当前证据

首个保存草稿用例已验证先失败后成功；截至本计划生成时相关两文件 187/187 pass，typecheck/build exit 0。Task 2 尚未实现，现有 build 不是可真实链验收的最终交付。

### 实施进展：真实注册工具入口

- 已接通无显式 policyCandidate 的草稿保存 → 服务端生成候选 → 一次实际问答 → 清单 checkpoint → V2 建链。
- 已用 FileEventStore 和规划 journal 验证 checkpoint 恢复后重复请求复用同一链；已用 registerMainSessionTools 入口验证保存不提问、启动只提问一次。
- 本轮四文件测试 81/81 pass；typecheck exit 0。
- 尚需完成：显式 policyCandidate 与旧恢复路径统一保存语义、对象/字符串输入兼容、启动 checkpoint 异常/并发恢复、RunnerScan 来源绑定、提示与文档更新、相关矩阵及最终 build。当前不是最终可重载版本。

### 实施进展：显式候选保存

- 显式 policyCandidate 已改成只校验与保存；即便审批服务/批准存储未注入，资料完整的候选仍能存成草稿。已移除保存函数中的弹窗调用和超时确认流程。
- 已在启动授权服务补 RunnerScan 的读取、来源引用和批准时绑定，避免把已有扫描凭据丢在保存/确认交接处。
- 定向新行为测试 2/2 pass，启动与主工具矩阵 48/48 pass，typecheck exit 0。
- 保存整文件旧矩阵目前 117/159 pass、42 fail：包含依赖“保存时审批”的旧期望，也揭示写入意图曾耦合审批后路径的真实恢复缺口。后续需迁移审批用例至启动入口并补齐草稿持久化重试，不能将该矩阵当作已完成。

### 实施进展：草稿重试及并发启动

- 新草稿页按完整内容摘要定位。重复保存/写成功丢响应可读回同一页；相同目标存在不同内容则拒绝覆盖。临时副本也使用稳定内容摘要。
- 新增同内容写入恢复与冲突拒绝用例，连同缺失/篡改扫描凭据等定向测试 5/5 pass。
- 同一会话、同一清单的并发启动共用进行中的操作。真实注册工具组合用例同时发出两次启动，验证一次审批、同一 chainId、总链数一条，1/1 pass。
- 仍须迁移旧“保存即审批/消耗观察”的矩阵至新确认入口，并刷新整组结果；不将定向成功扩大为全面完成。

### 矩阵迁移进展

- 保留了原 IO 用例的实际副作用检查，更新为草稿语义：未确认修改生成独立草稿、原页不受影响；同内容重试不产生第二页；扫描观察在保存阶段不被当作已批准或已消费。
- T05 夹具改走保存草稿、真实启动确认、批准 checkpoint 保存和核验恢复，仍断言只问一次且 policyRef 保持一致。
- 最新保存整文件 140/161 pass、21 fail；剩余包括旧审批入口期望、临时/本地恢复、扫描批准交接以及工具文案断言。当前仍非完成状态。

### 保存矩阵恢复

- 旧保存审批测试迁移为“保存草稿不问；启动时确认”的真实服务组合。四条增量案例分别验证修改使旧授权失效、未变批准记录复用、14 次补充后一次确认、历史策略回执需要当前内容绑定。旧超时/取消的启动语义仍需在新启动服务专项补齐。
- 修复实际缺陷：展开旧 checklist 时携带的 executionContract 未被显式删除，导致应退回草稿的改动仍带旧合同；现已在合同失效时删除。
- 扫描凭据组合测试已走新启动服务，仍检查来源、完整扫描展示、批准 artifact、篡改拒绝与只问一次。
- 保存整文件 158/158 pass；typecheck exit 0。相关新测试数量因旧保存/审批耦合场景合并迁移而变化，未跳过失败用例。

### 启动反向验证与提示同步

- 新启动服务验证错误选项、多选、自定义答案、服务错误、预先取消、实际超时均不签发启动证据。完整卡片中包含与页尾标题同名的用户文本时仍完整展示，不被字符串分割截断。
- 未消费且过期的批准可以重新确认一次；已消费并创建链的批准即使经过 TTL 也复用原链，不重复创建。
- 组合矩阵最近一轮 384/384 pass。之后增加了草稿身份定位用例、真实注册工具内存清空后的双次恢复与不同启动措辞复用检查；定向用例已验证。
- 新草稿/启动 checkpoint 可按精确需求名选择，无需模型伪造 confirmed；执行仍由真实启动卡/回执强制。历史身份冲突规则保留。
- 工具、规划指引和 README 已同步一次确认语义。新增真实 read 接口不可达的临时草稿兜底测试 2/2 pass。
- 完整回归已启动于独立 DSH_HOME `/private/tmp/dsh-swarm-planning-tests.3KCG5e`，运行句柄 81283，报告目标 `/private/tmp/swarm-planning-full-suite.json`。它尚未结束；期间新改动需补跑相关测试及最终 build，不能将先前 build 当最终产物。


## 最终验收结论（2026-11-19）

- 实施与自动验收完成；完整回归 `3930/3930 pass`、`0 fail`、`0 skip`，Vitest JSON `success:true`、执行 exit 0。
- 完整命令：`rtk proxy env DSH_HOME=/private/tmp/dsh-swarm-planning-tests.3KCG5e npm test -- --maxWorkers=2 --minWorkers=1 --reporter=json --outputFile=/private/tmp/swarm-planning-final-full.json`。测试环境允许本地 ps，以支持会话准入的实际进程身份核验。
- `rtk npm run typecheck` exit 0；`rtk npm run build` exit 0，`lib/client.js` 484170 bytes；最终 source 对应 lib 已生成。
- `rtk proxy node tests/e2e/planning-draft-built-smoke.mjs` 再验 2/2 pass，exit 0；实际导入 lib、写临时 KB/ArtifactStore/事件，包含确认后恢复复用和取消零任务。
- `rtk git diff --check` exit 0。
- 原有用户 worktree 改动保留；本轮未提交、未合入、未重载真实 DSH 实例，也未启动第二个服务。
- 下一步：用户重载当前构建，按修复报告中真实链验收顺序验证原会话；真实 Web 结果尚未发生，不能由自动测试代替。
