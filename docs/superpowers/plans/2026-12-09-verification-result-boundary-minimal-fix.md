# 验证结果边界最小修复实施方案

> 状态：实施中止，未通过验收；下方原方案仅保留审计，不得继续照此执行。
> 日期：2026-12-09
> 范围：只修 V2 自动验证结果误判、批准命令歧义、pattern 发现范围。
> 不含：隔离模式、完整 10x 性能、额外 lint 门禁、计划 schema 新字段。

> **更新（2026-12-09 实施完成）**：原 5.1（按 runner 猜类型）与 5.3（只扫 Git tracked 文件）已否决且未实施；
> 实际落地的是「显式验证类型 `verificationType`」方案，见新增章节「4. 落地方案（已实施）」与「9. 执行记录」。

## 后续修订授权（2026-12-09）

用户批准：仅在确有必要时调整 V2 验证合同，明确验证类型和证据要求；先寻找无需新增字段的安全路径。已核对现有合同的 `method`、`layer`、`runner` 和 `semanticUnknowns`：不能区分同为 `pnpm` 的测试与 lint，也不能让 DT 可靠读取原始运行输出，因此单纯按现有字段放行不安全。

拟采用显式、由用户批准的验证类型：测试与一般命令。一般命令的受控执行记录仅表示进程结果、选中输入快照及其绑定事实，不证明实际文件访问范围、全部业务断言或 diff 语义；这些仍由 DT 独立评审。未经明确批准的 V2 记录继续使用原有严格测试证据判定，不猜测或篡改既有计划。当前 D 计划需通过既有受控修订流程补齐，不自动改生产事件。若无法证明 DT 能获得所需证据，则不得将命令执行结果提升为正式通过。

验收：测试缺报告、零用例或全跳过不得通过；一般命令的真实执行结果、输出完整性、状态及合同绑定可追溯；DT 明确看到未证明的语义和范围，不能把 exit 0 当作业务验收；无额外 ESLint 门禁；错误命令不自动补全；当前卡恢复和全链验收独立报告。

## 执行结论（2026-12-09）

本方案的关键前提不成立，不能在不猜测、不改变契约、且不降低测试要求的条件下完成：

- 真实计划的测试与 lint 均使用 `runner=pnpm`、`method=automated`、`layer=acceptance`。`runner` 不代表验证类型；无测试报告不等于非测试。
- 按未知 runner 直接接受 exit 0 的试验实现会把未运行的测试误判为通过。该实现已撤回，不可部署。
- 自动发现仅取 Git tracked 文件不能证明 lint 实际只读取 tracked 文件；命令可能读取未跟踪文件。若把收窄后的快照标为完整，会产生虚假证据。该试验实现已撤回。
- 计划中 `argv` 与 `runner` 的职责存在歧义：现有执行器逐 token 执行 `argv`，不会拼接 `runner`。不应据此断言该语义已经统一，亦不得自动补全命令。
- 真实 `node -e` 项的批准验收要求包含相对基线的 Git diff；该命令仅检查文件当前内容，不能单靠 exit 0 证明 diff 无删除或改动。
- 当前公开工具没有现成的模型成功分析提交入口；`semanticUnknowns` 虽被记录，尚未证明可沿 D→DT→W3 完整消费。不能假设 DT 会补全缺失证据。

已保留的变更：补充两个执行器回归测试，证明批准 `argv` 未被自动拼接、`runner=pnpm` 且没有测试报告时保持 `unknown`。实际 `green-unknown` 根因仍未修复，D 卡不得据此续跑验收。

下一方案必须先明确可信的验证类型和命令来源，以及如何证明实际范围与全部批准断言；如果需要变更公开合同、权限或事件持久格式，应按仓库规则取得授权。单靠字段名、命令名称、自然语言推断或 exit 0 不满足该要求。

验证记录：撤回试验实现并重新构建后，`contract-execution`、`verification-verdict`、`tdd-glob-braces`、`v2-extra-lint` 定向测试 `100/100`，exit 0；生产 V2 provider 的项目测试脚本 RED/GREEN 入口 `1/1`，exit 0；`npm run typecheck` 与 `npm run build` 均 exit 0；受影响源码和测试的 `git diff --check` exit 0，产物中已无试验实现标识。

试验实现尚在时的扩展回归为 `123 passed / 60 failed`，其中多数为 legacy 只读错误，未对剩余失败完成严格基线归因；该数据不作为当前版本通过或回归结论。真实 D 卡未续跑，当前 3080 无监听；构建结果不等于运行实例已加载或真实链验收。

## 1. 目标

让当前默认模式 D 卡不再因为 lint 或代码断言没有测试汇总而误中断，同时保持测试验证严格度不变。

完成后的行为：

1. 测试类自动验证继续要求真实执行用例；零用例、全跳过、报告冲突、输出截断均不能通过。
2. 不要求测试用例汇总的自动验证，按受控执行事实判断：命令确实执行、退出码为 0、stdout/stderr 完整归档、运行前后输入快照一致、计划/任务/提交绑定一致。
3. 批准计划中的命令歧义不再被静默执行，也不由插件猜测补全。
4. pattern 选择只覆盖 Git tracked 普通文件，不把依赖目录、符号链接或临时文件当成交付范围。
5. 不新增计划字段、不新增门禁、不调用现有额外 ESLint 路径。

## 2. 已确认根因

### 2.1 所有自动命令统一按测试报告解析

`src/services/contract-execution.ts` 的 `assess()` 统一使用测试报告解析。lint 与 `node -e` 断言没有 `Tests` 汇总时，被判为 `unknown`，随后由 `src/services/kanban-provider.ts` 转成 `green-unknown` 中断。

真实链证据：

- `seq 7289`：执行 `verify-lint-gate`。
- `seq 7292`：exit 0，stdout/stderr 完整归档。
- `seq 7293`：assessment 为 `unknown`，理由为没有测试汇总。
- `seq 7294/7295`：D attempt 被 `green-unknown` 中断。

### 2.2 批准命令存在歧义

真实计划使用 `runner=pnpm`、`argv=["lint"]`。当前执行器只使用 `argv`，实际执行裸 `lint`。插件既没有执行完整批准命令，也不能安全猜测 `runner + argv` 的组合方式。

`runner` 在现有合同中被用于方法名称和结果协议，但已有计划及测试使用方式不一致，例如：

- `runner=vitest`、`argv=["pnpm","test","--","{testFiles}"]`
- `runner=npm`、`argv=["test","--","tests/a.test.ts"]`

因此无法仅凭现有字段确定作者意图。当前系统按 `argv` 执行；不得推断它已经代表完整的批准命令，也不得静默拼接 `runner` 或将不一致的历史形态全部判错。

本轮不替模型修正该计划项。计划修订仍走现有正式修订流程；系统只保证不再把无测试汇总的非测试执行误判为测试结果。

### 2.3 pattern 发现扫描整个目录

brace 修复后，`**/*.{js,jsx,vue,cjs,mjs}` 能命中真实文件，但当前发现逻辑递归扫描整个工作目录。依赖目录、符号链接和未跟踪临时文件可能进入选择范围，或触发 `green-selection-unreadable`。

## 3. 减法边界

不做：

- 不新增 `resultKind` 或其他计划字段。
- 不修改 `PlanBody`、`PolicyBody`、事件 required 列表、权限矩阵、配置 schema。
- 不新增 lint gate，不调用 `evaluateDeliveryLint`。
- 不根据命令名、itemId 或脚本文本猜测测试/lint/断言类型。
- 不自动拼接 `runner + argv`，不修改已批准计划。
- 不把普通 `exit 0` 单独视为通过。
- 不降低测试类验证的零用例、全跳过、冲突与截断保护。
- 不修改隔离模式、完整性能、发布或合入逻辑。
- 不清理、重置、覆盖工作区中的其他会话改动。

## 4. 三类验证分工

| 验证 | 插件记录和核验 | 模型负责 | DT 负责 |
|---|---|---|---|
| 测试 | 实际命令、完整输出、输入快照、真实执行用例、提交绑定 | 编写正确测试并修复失败 | 复核批准断言是否被真实覆盖 |
| lint | 实际命令、退出码、完整输出、输入快照、提交绑定；不要求测试汇总 | 按项目配置修复 lint | 复核 lint 范围与结果 |
| 代码/Git 断言 | 实际命令、退出码、完整输出、输入快照、提交绑定；不要求测试汇总 | 编写正确断言并满足批准要求 | 复核断言与实际改动 |

插件不判断业务语义，不保证测试本身写得正确。

## 5. 实施内容

### 5.1 按批准计划确定报告协议（已否决）

**不得实施**：`runner=pnpm` 同时用于测试和 lint，以下规则会将无报告的真实测试误当非测试放行。

文件：`src/services/contract-execution.ts`

规则：

1. 计划项 `runner` 声明现有结构化测试协议（Vitest、Jest、TAP）时，继续走现有测试报告解析。
2. 计划项 `runner` 未声明测试协议时，不调用测试汇总解析。
3. 非测试报告验证只在以下条件全部成立时记为 `satisfied`：
   - host execution 正常完成；
   - exit code 为 0；
   - stdout 与 stderr 均完整归档且未截断；
   - 运行前后 code state 完全一致；
   - before/after input coverage 均为 `complete`。
4. 任一条件不成立时保持 `unknown`，不伪造通过。
5. 非零退出且没有测试报告时，不登记为 `true-test-failure`，不扣 GREEN 质量预算。

判定来源只使用批准计划已持久化字段和受控 RunRecord，不读取命令名猜测类型。

### 5.2 不改变批准命令语义

文件：`src/services/contract-execution.ts`

规则：

1. `argv` 是唯一执行命令来源，保持现有展开与记录逻辑。
2. 不把 `runner` 拼到 `argv` 前。
3. 不新增 `argv[0] === runner` 校验。
4. 不自动生成 `pnpm lint`、`npm test` 或任何其他命令。
5. 命令内容错误由模型按现有正式计划修订流程纠正；本轮不改变计划内容。

### 5.3 pattern 只发现 Git tracked 普通文件（已否决）

**不得实施**：除非同时证明实际执行范围与 Git 清单一致，否则此方案会遗漏命令实际读取的未跟踪文件，并错误宣称输入覆盖完整。

文件：`src/services/kanban-provider.ts`

规则：

1. 使用只读 `git ls-files -z` 获取当前执行目录的 tracked 文件。
2. 仅对 tracked 路径应用批准 pattern。
3. 每个命中路径仍需满足：仓库内、regular file、非 symlink、realpath 不越界。
4. 不递归扫描 `node_modules`，不纳入未跟踪文件。
5. Git 清单不可读时返回现有 `green-selection-unreadable`。
6. 无命中时继续返回 `green-selection-empty`。

### 5.4 测试

新增或修改定向测试：

1. 非测试报告验证 exit 0、完整输出、输入稳定时为 `satisfied`。
2. 非测试报告验证输出截断、输入变化、coverage partial 时为 `unknown`。
3. 非测试报告验证非零退出不登记 `true-test-failure`，不写失败账。
4. 测试 8/8、零用例、全跳过、报告冲突保持现有行为。
5. `runner` 不参与 argv 拼接；现有完整 argv 保持原样执行。
6. 现有 runner/argv 组合不新增拒绝。
7. pattern 命中 tracked 源码，不命中 `node_modules`、未跟踪文件、symlink。
8. `tests/services/v2-extra-lint.test.ts` 继续证明不调用额外 ESLint gate。

## 6. 验收标准

### 6.1 自动验收（未完成）

必须全部满足：

- 定向测试全部通过，退出码 0。
- `npm run typecheck` 退出码 0。
- `npm run build` 退出码 0。
- 本次范围 `git diff --check` 退出码 0。
- `lib/` 产物包含本次源码改动。
- `tests/services/v2-extra-lint.test.ts` 保持通过。

### 6.2 行为验收（未完成）

必须全部满足：

- lint exit 0 且执行事实完整时，不再因无 `Tests` 汇总判 `unknown`。
- `node -e` 成功且执行事实完整时，不再因无 `Tests` 汇总判 `unknown`。
- 测试零用例、全跳过、冲突、截断仍不能通过。
- 插件不自动补全或改写批准命令。
- pattern 不会选择依赖目录、symlink 或未跟踪临时文件。
- 未新增计划字段、门禁、事件格式、权限或配置。

### 6.3 真实链验收（未完成）

源码、测试、构建完成与真实链验收分开报告。

真实链需要现有 DSH 加载新 `lib/` 后验证：

1. 当前 D 卡重新进入自动 GREEN。
2. `verify-lint-gate` 不再产生 `green-unknown`。
3. 后续 `verify-diff-no-deletion` 不再因无测试汇总产生 `green-unknown`。
4. D 完成后进入 DT。
5. DT、W3 和默认模式收尾继续按 A′ 计划推进。

## 7. 停止条件

出现以下情况立即停止，不放宽检查：

- 需要新增计划字段或修改事件格式才能继续。
- 需要插件猜测或补全命令。
- 需要恢复额外 lint 门禁。
- 测试类验证的严格规则被迫降低。
- 工作区其他会话改动会被覆盖或夹带。

## 8. 交付报告

最终报告必须分别列出：

- 修改文件与行为。
- 原始定向测试结果与退出码。
- typecheck、build、diff check 结果。
- 源码/测试/构建完成状态。
- 运行实例加载状态。
- 真实链验收状态。
- 未完成项与原因。

## 4. 落地方案（2026-12-09 已实施，取代原 5.1/5.3）

原方案 5.1（按 runner 猜类型）与 5.3（只扫 Git tracked 文件）已否决，不实施。最终采用**显式验证类型**。

### 4.1 合同字段

`VerificationItem.verificationType?: 'test' | 'command'`（可选，缺省等同 `test`）。

- `test`：现有严格语义不变，必须有 runner 报告证明真实执行了用例；零用例、全跳过、报告冲突、输出截断仍判 `unknown`，不通过。
- `command`：记录进程事实（退出码 0、stdout/stderr 完整归档、运行前后受控输入未变、绑定到已批准计划项与提交）。**不证明**实际读取范围、全部业务断言或 diff 语义；这些由 DT 独立评审。

`RunAssessment.category` 新增 `command-completed`；`caseCount` 对 command 恒为 `null`。

### 4.2 判定单一来源

新增 `expectedAssessmentCategory(verificationType)`（`src/domain/execution-contract.ts`），所有「该 item 需要哪个 assessment 类别」的判断统一走它，避免第二套权威：

| 位置 | 修复前 | 修复后 |
|---|---|---|
| `src/services/kanban-provider.ts` GREEN 闸 | 硬编码 `satisfied` | 按 item 类型 |
| `src/services/kanban-provider.ts` `findCurrentRun` | 硬编码 `satisfied` | 按 item 类型 |
| `src/services/contract-execution.ts` run 复用（existing/raced） | 硬编码 `satisfied` | 按 item 类型 |
| `src/domain/review-completion.ts` DT recheck 校验 | 硬编码 `satisfied` | 按 item 类型 |
| `src/domain/review-completion.ts` DT recheck 证据收集 | 硬编码 `satisfied` | 按 item 类型 |
| `src/domain/kanban-service.ts` no-code 交付校验 | 硬编码 `satisfied` | 按 item 类型 |
| `src/domain/current-review-evidence.ts` 当前证据选择 | 分支判断 | 按 item 类型 |

后三项是实施中**自查发现的遗漏**：首版只改了 GREEN 闸与证据选择，DT recheck、run 复用、no-code 交付仍要求 `satisfied`，command 类型会在这些路径被误判为失败。已全部补齐并补回归测试。

### 4.3 DT 侧证据闭环

- `semanticUnknowns` 记录 command 类型 item，D 的 gate summary 明示「命令完成不证明业务断言」。
- DT 通过前必须引用每个 command run 的 `run:<id>`（否则 `command-review-evidence-missing`），且 stdout/stderr 经 `verifyOutput` 校验（否则 `command-output-unavailable`）。
- `kanban_get_execution_contract` 支持 `runId` + `stream` 读取**哈希绑定**的完整输出：路径与身份由系统决定，模型不能指定任意宿主路径；仅 DT 且 run 属于该 DT 的父 D 卡且 item 为 `command` 时可读。
- `FileContractArtifactStore.readOutput` 校验 `runId` 形态、`ref.complete`、`mediaType`、`sha256` 形态、`ref.path` 归属、`O_NOFOLLOW`、1MB 上限与摘要一致性。

### 4.4 不做的事（保持减法）

- 不新增 lint 门禁，不调用额外 ESLint 路径。
- 不猜命令，不自动拼接 `runner + argv`，不自动补全计划。
- 不新增旧链兼容逻辑。
- 不为每个项目造适配层。
- 不用命令名/itemId 推断验证类型；类型必须由已批准计划显式声明。

## 9. 执行记录（2026-12-09）

### 9.1 改动文件

源码：

- `src/domain/execution-contract.ts`：`verificationType` 字段、`command-completed` 类别、`expectedAssessmentCategory()`、`ContractArtifactStore.readOutput?`。
- `src/domain/contract-policy.ts`：`itemShape` 按 key 集合动态接受可选 `verificationType`；非 `automated` 项带该字段报错。
- `src/domain/role-contract.ts`：`verificationItemSchema` 增加可选 `verificationType`（不在 required）。
- `src/domain/contract-projection.ts`：允许 `command-completed`，并做一致性校验（必须 `verificationType==='command'`、非 red-capture、exit 0、无 signal/timeout/abort、stdout/stderr complete、`caseCount===null`、inputCoverage complete、before===after）。
- `src/services/contract-execution.ts`：`assess()` 接受 `verificationType`，command 类型在 exit 0 + 输出完整 + 输入未变时记 `command-completed`；`methodSourceRef` 与 command 互斥（`project-method-type-mismatch`）；run 复用路径按 item 类型判定。
- `src/services/kanban-provider.ts`：GREEN 闸按 item 类型要求对应类别；command 项写入 `semanticUnknowns`；`findCurrentRun` 按类型复用；`readRunOutput` 注入。
- `src/domain/current-review-evidence.ts`：按 item 类型选择可接受的 assessment 类别。
- `src/domain/review-completion.ts`：DT 通过前要求引用每个 command run 的 `run:<id>`，且输出经 `verifyOutput` 校验；DT recheck 判定按 item 类型。
- `src/domain/kanban-service.ts`：no-code 交付校验按 item 类型。
- `src/dispatcher/contract-view.ts`：DT 视图对 `command-completed` 显示「命令完成不证明范围/断言」，并列 expectedAssertions/evidenceRequirements。
- `src/dispatcher/task-context.ts`：DT 的 D gate summary 增加 semanticUnknowns 明细行。
- `src/tools/contract-tools.ts`：`kanban_get_execution_contract` 支持 `runId`+`stream` 读取绑定的 hash 校验输出。
- `src/services/contract-artifacts.ts`：新增 `readOutput(runId, stream, ref)`。

测试：

- `tests/services/contract-execution.test.ts`：command 类别记录、截断/失败保持 unknown、**同 requestId 复用已完成 command run**。
- `tests/domain/review-completion.test.ts`：**command 类型 DT recheck 可通过**。
- `tests/domain/execution-contract.test.ts`、`tests/services/contract-artifacts.test.ts`。

### 9.2 验证结果

| 项 | 命令 | 结果 |
|---|---|---|
| 定向回归（10 文件） | `vitest run tests/domain/execution-contract.test.ts tests/domain/contract-projection.test.ts tests/domain/current-review-evidence.test.ts tests/domain/review-completion.test.ts tests/services/contract-execution.test.ts tests/services/contract-artifacts.test.ts tests/domain/role-contract-p-receiver.test.ts tests/services/v2-extra-lint.test.ts tests/domain/verification-verdict.test.ts tests/tools/contract-tools.test.ts --no-file-parallelism` | `Test Files 1 failed \| 9 passed (10)`，`Tests 1 failed \| 242 passed (243)`，EXIT=1 |
| typecheck | `npm run typecheck` | `TYPECHECK_EXIT=0` |
| build | `npm run build` | `BUILD_EXIT=0`，`build:client -> lib/client.js (520078 bytes)` |
| diff check（本次范围） | `git diff --check -- <本次 17 个文件>` | `DIFFCHECK_EXIT=0` |
| 产物核对 | `grep -rl <标识> lib/` | `command-completed` / `expectedAssessmentCategory` / `readOutput` / `verificationType` / `command-review-evidence-missing` / `command-output-unavailable` / `green-assessment-type-mismatch` 全部命中 |
| Red 验证（回退修复后新测试必须失败） | 回退 `review-completion.ts` 两处判定 → `current-review-recheck-failed`；回退 `contract-execution.ts` 复用判定 → 新测试 `ok: false` | 两处均确认失败后恢复修复 |

唯一失败用例 `tests/tools/contract-tools.test.ts > persists every source artifact once and marks a two-source snapshot complete`：

- 实际 code `worktree-binding-unverified`，期望 code `plan-source-unavailable`。
- 与 A′ 基线日志 `/private/tmp/dsh-a-prime-full7.log:10795` 同一用例、同一 code，属既有失败，非本次引入。
- 归属其他会话的 worktree 绑定改动（`src/services/delivery-worktree.ts`、`src/services/contract-publication.ts`），本次不触碰。

`tests/services/kanban-provider.test.ts` 59 failed 全部为 `legacy-chain-read-only`，与基线日志 `/private/tmp/dsh-a-prime-full7.log:645` 逐条同名（`comm` 比对：mine=59、base=59、交集外新增=0），亦为既有失败。

### 9.3 状态分层

- **源码/测试/构建：已完成。** 证据见 9.2。
- **运行实例加载：未完成。** `lsof -nP -iTCP -sTCP:LISTEN` 未见 3080/3081/3000 监听；需用户重启 DSH Web 后新 `lib/` 才会生效。
- **真实链验收：未完成。** 当前 D 卡计划仍需通过既有受控修订流程补 `verificationType='command'`（插件不自动改生产事件）；修订后需验证 D 不再因 `green-unknown` 中断、进入 DT、DT/W3/默认模式收尾。
