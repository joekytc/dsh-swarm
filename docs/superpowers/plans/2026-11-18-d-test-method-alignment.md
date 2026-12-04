# D → DT 测试方法与运行时对齐实施计划

**当前状态：D→DT 普通测试路径与同卡修订路径均已实现；旧子代理停止核验已按真实 Host API 接线并复验；真实宿主/需求链验收待做。**

本计划记录已确认的设计与本轮实施边界。D 的测试方法调整按项目规范留证，不重开方案；真实目标/验收/权限偏离时留在原 D 卡，由主会话 Ask Me 展示精确候选并等用户确认，不返回需求澄清、不新建链、不另派 D。插件不自动合入代码，也不提交或推送。

## 已完成的实现校准

1. **分清项目建议和用户硬要求。** Policy 用 runnerConstraintKinds 标记每条测试方法来源。只有经批准的 project-recommendation 才允许 D 按仓库证据选择方法；user-requirement 和未分类的旧约束仍按硬要求处理。

2. **D 的目标与方法分开。** D 可以在原目标、验证层次、测试范围、权限和依赖不变时选择项目现有测试方法。不得因方法变化重开整份计划，也不得凭自述声称测试已运行。

3. **把实际测试方法交给系统执行。** 当前受控入口读取仓库根目录 package.json 中已有的直接测试脚本；只接受已识别 runner，拒绝 shell 链、生命周期钩子和 setup 命令。D 的 RED 与自动 GREEN 绑定同一方法来源；脚本进入前后代码快照；RunRecord 保存实际 argv、cwd、runner 和来源。

4. **让 DT 看见 D 的真实运行回执。** DT 当前合同视图展示 D 系统运行记录里的来源、实际 runner、argv、cwd、进程结果、测试结论、用例摘要和 stdout/stderr 产物引用。DT 可据此核对 D 的交付，再按疑点进行有界复验。

5. **把运行故障与需求阻塞分开。** 受控 runner 不支持、宿主执行器不可用、工作区不可用和基础设施运行失败进入同卡 runtime interruption；运行中断记录保留错误码、分类、说明和证据引用。真实断言失败仍进入质量预算，不转成环境故障。

6. **最终输入变化留在同卡修正。** GREEN 之后、完成提交前若输入快照变化，系统保留旧 run 的 stale 事实，并以 task/completion-rejected 反馈 D：更新提交与交付绑定、重新取得 GREEN 后在同卡重交。它不要求重新审批计划，也不写成环境中断或需求 blocked。

7. **续跑保留系统停因与用户说明。** 同卡续跑被识别为 resume。角色提示分别显示系统中断原因与用户续跑说明，后者不覆盖前者、不构成权限授权。

8. **D 卡内受控修订闭环。** runner/argv/cwd-only 修订在 Ask Me 前拒绝；D 按项目证据选择方法或进入运行时中继。真实目标/验收/依赖/权限/环境变化时，D 把候选、差异、理由、影响与证据存入原卡；主会话 Ask Me 只展示这一项变更并取得明确答复。批准后，同一事务核对当前合同、代码摘要、阻塞轮次和旧会话静止证明，写入 Ask Me 回执、前后合同引用、受控解除凭证和同一卡新运行轮次。拒绝、取消、超时或无法证明旧会话已停止时原卡保持阻塞；不创建新链或新 D 卡。

9. **旧子代理停止核验按真实 Host API 落地。** 旧实现只“等待”子代理结束，且依赖的 `subagents.waitForChildren` 在真实 DSH（`@deepseek-ai/dsh-subagent@0.2.0-rc.2`）中不存在，真实宿主下无法证明旧子代理已停。现在改为：停 Agent 与自有 job → 按目录深度从最深层用 `drainContinuableChildren` 释放可续聊子代理 → 取消仍在运行的一次性子代理 → 重读子代理目录与 Agent 清单复核。任何一层仍在运行、身份对不上或目录分支不可读即失败关闭，原卡保持 blocked。父卡后续派生能力不被关闭，同卡恢复不需要重新规划。证据新增 `drainedContinuableChildIds`，投影层兼容历史 `joinedProgressingChildren` 格式。

## 自动化验证证据（2026-11-19 本轮复验）

- `rtk npm run typecheck`：原始输出 `> tsc -p tsconfig.json --noEmit`，exit 0。
- `rtk npm run build`：exit 0；执行 `tsc -p tsconfig.build.json && npm run build:client`，生成 `lib/client.js (476503 bytes)`。
- D→DT 关键测试组合：13 个文件、526/526 通过，exit 0。包含 ContractExecution、KanbanProvider/D 完成闸、合同视图、D/DT/W3 角色提示、提示注意力、角色矩阵、主会话/合同工具、runner 来源、TDD 计划和 Kanban gate。使用独立 `DSH_HOME`；角色链用例需要允许只读进程身份检查。
- 沙箱默认权限下，`v2-role-prompt-dt-w3.test.ts` 曾因无法创建会话准入占位出现失败；在隔离 `DSH_HOME` 且允许只读进程检查后，该文件 23/23 通过。前一次环境受限结果不计作代码回归，也不能替代这次通过结果。
- `tests/dispatcher/v2-revision-request.test.ts`：14/14 通过，含 runner-only Ask Me 前拒绝、真实目标偏离触发 Ask Me、host 静止核验、同一 D taskId 恢复及合同/回执/新运行轮次持久记录。
- D→DT 主矩阵最近一次为 14 个文件、539/540 通过、1 项失败。失败是 OCR 历史阻塞错误信息断言；调整信息后，`v2-role-prompt-dt-w3.test.ts` 单独复验 23/23 通过。整套矩阵尚未重新运行，不能写成 540/540。
- 2026-11-19 复验：14 文件矩阵在隔离 `DSH_HOME` + 只读进程身份检查下 681/681 通过、exit 0；`runtime-host-quiescence.test.ts` 11/11、`runtime-projection.test.ts` 28/28；`npm run typecheck` exit 0；`npm run build` exit 0（`lib/client.js` 480486 bytes）。
- 2026-11-19 全量基线：改动后 227 文件 / 3903 项中 3887 通过、16 失败、exit 1；改动前对照为 3846 项中 3818 通过、28 失败、exit 1。逐文件归因后，`task-context`、`contract-dt-terminal-review`、`s2-completion-failure-write` 三项在撤回本次改动后仍然失败，属于其他既有重构改动；本次子代理停止接线未引入新失败。
- 2026-11-19 既有失败归因与修复完成：全量失败从 28 → 16 → 13 → **4**（3902 项中 3898 通过，exit 1）。修掉的 12 项全部是既有重构留下的测试/源码不一致（提示文案漂移、W2 发布 ref 夹具、needs-evidence 中断分类、角色派发夹具未走真实 phase admission / 未提供模型与 storageDir、仍断言旧 `unblockTask` 解除路径、DT legacy 指令仍写「OCR 缺失就阻塞」）。每项都用「只撤回本次改动文件」的对照实验确认与本轮接线无关。
- DT 的 OCR 规则在源码层已统一：`src/dispatcher/legacy-role-instructions.ts` 不再写「引擎不可用就阻塞 review-tool-unavailable」，改为 OCR 不可用/失败不阻塞 DT、独立评审并记录依据；`target-branch-unresolved` 仍按原路径处理。打包 prompt 快照已同步。
- 邻近 `runtime-control.test.ts` 仍有 2 个非 OCR 环境阻塞恢复用例失败：这条协议当前要求可核查的 OCR 解除事实；不以 host 静止证明替代业务条件。它们属于已有的通用非 OCR 恢复缺口，不属于同卡计划修订；保留在 [V2 受阻恢复核对记录](../issue-checklist/2026-11-18-v2-blocked-recovery-audit.md)。

这些自动化结果不等于 DSH 宿主已安装/加载当前构建，也不等于真实 KB 或真实需求链验收。

## 当前能力边界与未验收项

- 项目方法自动选择目前只支持仓库根目录 package.json 的直接已识别脚本。嵌套 package、复杂脚本、Go/Rust/Java/.NET 等路径未接通；不支持时须保留事实并进入中继，不能伪造测试通过。
- Policy 有多条 runner constraint 且同时存在用户硬要求时，目前采取保守策略：project method 选择整体禁用，即便用户硬要求可能对应另一项验证。后续可按 item/constraint 建立更精确绑定；本轮不放宽权限边界。
- 工具用 policy.sourceRefs 校验方法源，但 PlanBody.constraintEvidence 没有把 methodSourceRef 精确绑定到某一个 runnerConstraint index；自动执行仍受安全解析、目标选择、前后快照与测试结果检查保护。是否需要更细的 per-item 来源绑定列为后续结构审查项。
- 已复验 D→DT 关键套件，但未运行全仓库所有测试；历史全量基线失败与本轮结果不可混为一谈。
- 同卡修订的真实 DSH 宿主 Ask Me 弹窗、插件重载后的回执读取和真人答复尚未验收；当前自动化证明的是模拟主会话与受控 host fixture。
- 通用非 OCR 的环境受阻解除仍未闭环；除非新增可验证的解除事实，否则保持中继/阻塞，不扩大本次同卡计划修订凭证的适用范围。
- 真实 DSH 宿主尚未加载本轮构建，`drainContinuableChildren` 未在真实宿主执行过；`lib/` 已重建但 profile 未重载，该项只能记为源码与自动化已验证。
- 真实宿主载入、真实 KB 读写、真实新需求链端到端、人工验收和历史旧链收尾均未验证。
- Git worktree → 开发分支的合入机制仍待另行讨论；本轮没有合入、commit 或 push。

## 下一步行动指引

1. **可跑一条低风险真实链验收普通路径。** 核对 P/W2 批准目标、D 方法来源/RED/GREEN、DT 真实回执与覆盖；runner-only 方法变化不弹 Ask Me。

2. **若链路中断，先收集最小定位包再恢复。** 记录 chainId、taskId、interruptionId、code、category、detail、当前分支/worktree、D 交付元数据与 RunRecord/assessment 引用。不要用旧 unblockTask 强行恢复；先根据中断类型修复环境或实现，再由用户通过受控 continuation 决定是否续跑同一卡。

3. **把真实链结果带回做针对性修复。** 成功时核对 DT 真实 review 是否独立检查了代码、覆盖、RED/GREEN、运行来源和缺口；失败时按上面的定位包对照本计划逐点修，不换计划目标、不隐去运行失败。

4. **真实链通过后，再做交付级总验收。** 跑项目当前认可的完整测试基线，验证 DSH 宿主实际加载构建、KB/W2/W3 交接与用户验收；最后单独讨论是否需要修改 Git 合入机制。
5. **验收真实目标偏离的 Ask Me 路径。** 若 D 发现已批准目标确实偏离，核对 Ask Me 展示旧/新目标、范围、权限、影响和证据；批准后必须是原 chainId、taskId，新的 contract refs、受控静止回执和新 runtime round。拒绝或宿主无法静止时，原 D 卡保持阻塞并留下原因。

6. **（已完成）修复与本次无关的既有失败。** 3 项提示/夹具/分类不一致 + 角色派发夹具与 OCR 提示共 12 项已按各自根因修复并复验；剩余 4 项是通用非 OCR 恢复缺口，转第 8 项。

7. **真实宿主验证静止核验。** 恢复现有 3080 实例后，跑一条带可续聊子代理的受阻 D 卡，确认 `drainContinuableChildren` 真实释放子代理、旧会话确实静止、新轮次在原卡开启；若宿主未提供该能力或释放失败，按“无法证明已停”保持阻塞并记录，不放宽为自动放行。

8. **决定通用非 OCR 受阻恢复的处置语义（需要用户拍板）。** 剩余 4 项失败的共同点是：卡片因泛化 `environment-unavailable` 阻塞，当前协议要求“可核查的解除事实”，因此返回 `condition-unverified` 保持中继。两种可选方向：(a) 维持现状——泛化环境阻碍只能由用户说明已处理后受控续跑，插件不自动放行；(b) 为这类阻碍补一类机器可核查的解除凭证（例如环境探针复检通过），让系统能自动续跑。需要明确选哪一种；本轮未擅自放宽。
