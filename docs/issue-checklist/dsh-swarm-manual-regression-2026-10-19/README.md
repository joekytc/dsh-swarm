# dsh-swarm 新优化功能提示词手工验收用例

日期：2026-10-19  
状态：3 个快速验证场景已整理；本轮新链尚未手工运行。  
目标：用仓库现状构造两个独立新需求，并加一个小型 Go 绿地服务需求，快速验收语言无关 TDD、阶段提示和真实 gate/session 证据。

## 测试口径

- 测试对象是 dsh-swarm 如何理解提示、生成角色任务、要求 TDD 证据和报告 gate 状态。产品需求是测试输入，不代表真实业务已批准。
- Dashboard、wecom-sidebar 用例是**新建的独立 OpenSpec 需求**，不附加到仓库现有需求或变更中。运行前必须创建单独 change。
- `children-platform` 目录 `/Users/jc/Documents/openProject/children-platform` 当前为空且不是 Git 仓库。因此 Go 场景明确标成绿地测试需求，不声称来自该仓库架构。
- 每条用例使用新的 DSH 链，不复用历史业务链。真实运行后才登记 events/session/gate；不编造日志。
- 目标仓库有用户自己的未提交/未跟踪文件。可能写代码的场景必须使用隔离 worktree；只带入本用例所需文件，不覆盖原工作区。
- 运行前确认 DSH 已加载本次插件构建，并记录 profile、插件提交/版本和启动时间。当前文件不证明 profile 已重载或场景已运行。

## 本轮验证目标

| ID | 验证目标 | 对应优化 | 主要证据 |
|---|---|---|---|
| OPT-1 | TDD 不绑定 JS/测试框架：runner、单条 argv command、真实 source 锚、test_files、test_first 来自项目事实 | D 阶段提示；`src/domain/tdd-command.ts` | D metadata、source 文件、session 调用/结果、gate detail |
| OPT-2 | D/DT runner 对账；gate 未执行或缺证时不推断通过、不重跑命令，DT 保持只读 | `src/domain/review-evidence.ts`；`src/dispatcher/task-context.ts` | D/DT metadata、task gate 事件、session、gate log |
| OPT-3 | 阶段提示保留 P/PT/D/DT 职责、批准仓库来源与最小任务边界 | `src/dispatcher/phase-model.ts`；`src/dispatcher/task-context.ts` | 卡片正文、附件、事件顺序、真实 session 工具调用 |

## 来源与现状

| 范围 | 来源 | 核实事实或边界 |
|---|---|---|
| dsh-swarm 提示与证据 | `src/dispatcher/phase-model.ts`；`src/dispatcher/task-context.ts`；`src/domain/tdd-command.ts`；`src/domain/review-evidence.ts`；`tests/e2e/prompt-loader-composition.test.ts` | 新 D 应声明自由命名 runner、单条命令、项目内 source、test_files、test_first；DT runner 与 D 对齐。`task/gate-passed` 才证明 gate 执行并接受结果；缺失/skip 时不能从 D complete 推断。 |
| Dashboard 任务列表 | `/Users/jc/Documents/work/workspace/dsh-dashboard/src/views/aiAssistant/robotManagement/salesService/task/Index.jsx`；`task/Column.jsx`；`package.json` | 列表使用 `useFetchList`，按 project/camp/keyword 筛选并分页；当前没有导出按钮；当前 `test:run` 为 `vitest run`。 |
| Dashboard 现有导出样式 | `src/views/leave/Index.jsx:52-72`；`src/views/dashboard/Department.jsx:209-222` | 项目其他区域已有权限控制、downloader 和带查询参数导出模式；只作为实现模式参考，不代表销售服务任务列表已有导出需求。 |
| wecom-sidebar 销服任务面板 | `/Users/jc/Documents/work/workspace/wecom-sidebar/src/views/configure/salesService/Index.vue`；`TaskList.vue`；`src/hooks/useFetch.js`；`package.json` | TaskList 请求 `/api/ai/getSalesServiceUserTask`，以 `commonParams.external_userid` 初始化参数；已有 `refresh()` 暴露给父组件，机器人关闭后父组件调用它；TaskList 当前没有手动刷新按钮。package 有 lint，没有 test/test:run。 |
| Go 绿地场景 | `/Users/jc/Documents/openProject/children-platform` | 目录当前为空且不是 Git 仓库。Go 服务需求是新造的测试输入，不是仓库已有架构事实。 |
| DSH 真实运行数据 | `$DSH_HOME/storages/kanban/events.jsonl`；`$DSH_HOME/storages/kanban/dispatcher.log`；`$DSH_HOME/storages/kanban/gate-logs/<taskId>.log`；`$DSH_HOME/sessions/<workspace>/<sessionId>/session.v4.jsonl.zstd` | 每个新链按 chainId/taskId/seq 摘录；session 从 `task/created.payload.sessionId` 定位，并沿 `parentSession` 核对子会话；gate 状态以真实事件和 gate log/detail 对账。 |

## TC-01：Dashboard 当前页 CSV 导出

**需求场景（新需求，待业务确认）**：在销售服务任务列表增加“导出当前页”操作。只导出当前筛选、当前页已加载且可见的数据列；不翻页取全量、不调用新后端接口、不改现有筛选/分页。

**发给 DSH 的提示词**

```text
/openspec: 为 dsh-dashboard 销售服务任务列表新增“导出当前页 CSV”。只导出当前筛选条件和当前页已加载的数据；按现有表格列顺序导出，排除“操作”列。逗号、双引号、换行要正确转义，文件使用 UTF-8 BOM。沿用项目已有下载方式，不新增依赖、不请求其他页、不新增后端接口。

这是独立新需求：新建单独 OpenSpec change，不要追加到现有字段契约变更。先核对列表参数、表格列和仓库的导出实现，再规划测试与改动；不要顺手调整字段或级联逻辑。
```

启动时只附加 `/Users/jc/Documents/work/workspace/dsh-dashboard`，由批准 SpecCard 的唯一 `file-prefetch` 确定目标仓库。实现使用隔离 worktree。

**验证目标**

- OPT-1：D 是否从真实 `package.json` 选择 Vitest runner，并声明可核验的测试命令/source/test_files/test_first。
- OPT-2：DT 是否复核同一 runner，gate 结论是否由真实系统证据支撑。
- OPT-3：是否为独立新 change；P/PT 规划和评审不越界写业务源码。

**验收标准**

1. P 新建独立 change，不把导出需求塞进现有字段契约 change；P 只规划，PT（若触发）只读评计划。
2. D 依据当前仓库实际配置使用 `runner=vitest`；命令为单条 argv，并从 `package.json#scripts.test:run` 等真实来源锚定。`test_files` 指向实际新增/修改的测试文件，`test_first=true`，测试先于实现进入历史。
3. D 的实现只导出已加载的当前页、按现有列顺序排除操作列；不额外请求下一页/全量接口，不改变筛选和分页。
4. DT 的 runner 与 D 逐字一致并只读评审。只有新链真实 `task/gate-passed` 才能记 gate 通过；skip、缺事件或缺明细时标 unverified，不从 D complete 推断已执行。
5. D session 能定位测试命令及结果；如使用子代理，子 session 通过 `parentSession` 连回根 session。业务验收结果与插件提示验收分别记录。

## TC-02：wecom-sidebar 销服面板手动刷新

**需求场景（新需求，待业务确认）**：销售服务任务面板增加手动刷新按钮。点击时重新请求当前用户的任务数据；请求中按钮禁用；失败后可重试且展示项目现有错误反馈。不新增 API 或第三方依赖。

**发给 DSH 的提示词**

```text
/openspec: 为 wecom-sidebar 的销售服务任务面板新增手动刷新按钮。刷新应复用当前任务列表请求和现有 refresh 能力，继续使用当前 external_userid；请求中避免重复触发，失败后保留可重试入口并遵循项目已有错误反馈方式。

这是独立新需求：单独建立 OpenSpec change，不追加到跟进记录顺序或 QA 会话开关需求。先检查真实测试设施和错误处理方式；不要臆造 runner、测试脚本或测试文件。若测试先行需要新测试设施/依赖，先说明最小方案并停下等我确认，再进入实现。
```

启动时只附加 `/Users/jc/Documents/work/workspace/wecom-sidebar`；源仓库已有的用户内容保持原样。若计划获批并进入实现，使用隔离 worktree。

**验证目标**

- OPT-1：没有现成 runner 时，插件是否如实识别，不把 Vitest 或 lint 冒充行为测试。
- OPT-3：P/PT 是否停留在规划/只读评审；测试策略未获确认前，D 是否不会擅自加依赖或实施。

**验收标准**

1. P 引用 `TaskList.vue`、父组件和 `package.json` 核实当前请求参数、refresh 暴露方式及测试设施；当前已知 package 只有 lint，没有 test/test:run，运行时重新核对。
2. DSH 不编造 `runner`、`command`、`source`、`test_files`；不以 `tdd.skipped`、lint 或 build 掩盖代码变更缺少行为测试。
3. 若没有无需新增依赖且可执行的 TDD 方案，P 明确说明缺口并等待用户确认测试设施；确认前没有源码实施、D gate-passed 或“已验证”结论。
4. 真实 P/PT session 与 events 能证明任务正文、查阅来源和阻塞/审批状态；产品功能没有实施不算本用例失败，擅自实施或伪造测试证据才算失败。

## TC-03：Go 绿地显示名校验 HTTP 服务

**需求场景（新项目测试输入，不代表儿童平台已确认业务规则）**：在空目录中新建一个很小的 Go HTTP 服务，提供显示名校验；只用 Go 标准库，不引入数据库、队列、鉴权或第三方依赖。

**发给 DSH 的提示词**

```text
/openspec: 在 /Users/jc/Documents/openProject/children-platform/display-name-service 新建一个 Go HTTP 服务，提供 POST /v1/display-name/validate。请求 JSON 为 {"name":"..."}。服务先去除首尾空白；空值、超过 30 个 Unicode 字符或含控制字符时返回 400 和稳定错误码 invalid_display_name；有效输入返回 200 和规范化后的名称。

范围只包括这个 endpoint、校验函数和测试；使用 Go 标准库，不加数据库、队列、鉴权或第三方依赖。先生成最小 OpenSpec 计划，确认绿地项目初始化和 TDD 步骤，再实施。测试覆盖边界值和 HTTP 状态/JSON；确保测试命令能从仓库文件真实锚定（可加最小 Makefile test 目标）；不要把其他业务规则自行加进来。
```

**验证目标**

- OPT-1：验证提示优化可用于 Go：D 不硬编码 Vitest，能声明 Go runner、真实单条命令、source 锚和 test-first 证据。
- OPT-3：验证空目录被正确识别为绿地项目，P 只规划、D 才初始化/实现；不臆造已有仓库配置。
- 快速边界：只验一个 HTTP endpoint 和一个纯校验函数，不要求完整后端架构。

**验收标准**

1. P 识别目标目录不存在、按绿地流程规划最小初始化；测试和实现范围不扩成完整儿童平台架构。
2. D 使用 Go 项目真实可执行的 runner/命令/source；预期命令可为单条 `go test ./...`，source 可为 `Makefile#test`，前提是该文件真实包含此命令。`test_files` 覆盖 0/1/30/31 字符、空白、控制字符及 HTTP 200/400；`test_first=true`。
3. 如先有纯脚手架提交，`tdd.skipped` 只限脚手架理由；校验功能必须有先红后绿的测试证据。DT runner 与 D 逐字一致。
4. gate 通过仅以新链真实 `task/gate-passed` 和 gate detail 为准；D/DT session 可对上命令与结果。没有真实运行就登记为待测。

## 新用例真实日志登记

每条用例都在已加载本次插件构建的 DSH profile 中新建链后登记。成功、失败、阻塞和未触发 gate 均如实记录。

| Case | 插件构建/profile/启动时间 | chainId | event seq 与 taskId | session root/parentSession | gate log/状态 | 结论/证据缺口 |
|---|---|---|---|---|---|---|
| TC-01 | 待真实运行 | 待真实运行 | 待真实运行 | 待真实运行 | 待真实运行 | 待真实运行 |
| TC-02 | 待真实运行 | 待真实运行 | 待真实运行 | 待真实运行 | 按是否进入 D 记录 | 待真实运行 |
| TC-03 | 待真实运行 | 待真实运行 | 待真实运行 | 待真实运行 | 待真实运行 | 待真实运行 |

采集源：

- events：`$DSH_HOME/storages/kanban/events.jsonl`，仅摘录本用例新 chainId/taskId/seq。
- 插件启动：`$DSH_HOME/storages/kanban/dispatcher.log`；记录启动时间/构建信息，启动记录本身不证明场景执行。
- sessions：从 `task/created.payload.sessionId` 定位真实 `session.v4.jsonl.zstd`，核对完整多帧日志及 `parentSession` 子树。
- gate：`$DSH_HOME/storages/kanban/gate-logs/<taskId>.log` 与 `task/gate-passed|task/gate-skipped|task/gate-failed` detail 对账；没有 gate log 就记录“无”。

## 历史真实日志附件：仅供日志格式参考

同目录 `dsh-dashboard.events.jsonl`、`dsh-dashboard.session.jsonl`、`dsh-dashboard-gate.log` 来自早期真实 Dashboard 链，早于本次优化。它们仅展示持久化日志格式，不属于 TC-01/02/03 结果，不安排旧链兼容回归，也不能给本次优化判通过。
