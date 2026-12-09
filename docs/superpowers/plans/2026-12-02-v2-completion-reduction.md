# V2 完成交付减法实施计划

> **执行方式：** 用户已授权按计划实施，要求不使用 worktree 和 Superpowers 工作流程，按任务或功能提交。逐任务验证；不建分支、不推送；不得把其他会话未提交内容混入提交。

**目标：** 让 V2 角色卡完成调用只提交必要的角色结论，系统自行绑定已有事实；保留批准的质量要求与安全边界，移除不能增加可信度的插件专用适配和重复输入。

**架构：** 项目或已有受控执行机制产生验证结果；系统读取并绑定当前任务、计划和提交，角色不复制系统事实。看板与角色卡使用同一恢复服务；请求接收、开始执行和正式完成分别报告，不将进程重启误称原进程恢复。先做 D→DT 纵向试点，再基于同一规则检查其他角色。

**技术：** TypeScript、现有 V2 contract/run/assessment、Vitest、DSH Web、Git；不引入新依赖。

## 全局约束

- V2 是唯一执行协议；旧链只读，保留历史投影和回执读取，不添加旧链执行例外。用户明确旧版部署不需要兼容，不为其新增兼容分支或验收项。
- 保留现有授权、卡片绑定、计划/提交/评审版本一致性、真实质量失败、OpenSpec 产物和必要人工决策。
- 删除重复机制不等于把 `exit 0`、空输出、模型自述或缺失证据当作验证成功。
- 本计划不改变已批准计划的要求；新项目要求由其已批准计划决定，不能把现有项目的特例推广为全局默认。
- 当前工作区有大量其他会话的未提交改动。先记录相关文件状态与差异，不 reset、clean、覆盖、自动提交或推送。
- 按仓库 `AGENTS.md`，修改公开工具 schema、必需交付字段、权限矩阵、事件持久格式或阶段规则前需获得明确批准；本计划的批准与具体执行授权以用户后续指令为准。无批准不先修改。
- 不修改真实事件账本、不伪造完成/验证/评审、不直接更改真实卡状态；真实验证只使用批准的正常入口。
- 不默认启动第二个 DSH 实例，不改已有 GUI 端口；不在未经用户安排时重启正在运行的 DSH Web。
- 所有命令经 `rtk`；涉及存储的测试使用独立临时 `DSH_HOME`。修改 `src/` 后执行 `rtk npm run build`，核对 `lib` 对应产物；构建成功不等于 Web 已加载。
- 每阶段留正向及反例，明确报告源码、测试、构建、真实链路四层结果。禁止因测试未跑或失败宣称通过。

## 范围与文件

以下为预期最小触点，实施前先对照当前工作区与其他会话，未实际需要的文件不改：

| 部分 | 源码触点 | 验证触点 |
| --- | --- | --- |
| D 验证与完成 | `src/services/kanban-provider.ts`、`src/services/contract-execution.ts`、`src/domain/kanban-service.ts` | `tests/services/kanban-provider.test.ts`、`tests/services/contract-execution.test.ts`、`tests/domain/delivery-lint-gate.test.ts`、`tests/probes/delivery-lint-eslint-entry.probe.ts` |
| PT/DT 目标绑定 | `src/domain/role-contract.ts`、`src/domain/review-completion.ts`、`src/domain/kanban-service.ts`、必要时 `src/dispatcher/contract-view.ts` | `tests/domain/review-completion.test.ts`、`tests/domain/completion-preflight.test.ts`、`tests/domain/role-contract.test.ts`、`tests/dispatcher/v2-role-contract-dispatch.test.ts` |
| 恢复入口 | `src/services/runtime-control.ts`、`src/dispatcher/runner-setup.ts`、`src/routes/kanban-http.ts`、`client/TaskDrawer.tsx` | `tests/services/runtime-control.test.ts`、`tests/dispatcher/runtime-resume-production.test.ts`、`tests/routes/kanban-http.test.ts`、`tests/client/task-drawer.test.tsx` |
| 文案与描述符 | `src/tools/kanban-tools.ts`、`src/domain/role-contract.ts`、实际使用的角色提示词 | `tests/domain/completion-preflight.test.ts`、`tests/roles/toolsets.test.ts` |
| 记录 | 本计划；验收报告另按仓库既有问题清单约定处理 | `rtk git diff --check` |

不预先删除 `delivery-lint-gate.ts` 或任何历史数据类型：先证明其只服务被移除的执行路径且没有历史读取、其他角色或现有测试依赖，再作针对性删除。

## 任务 0：冻结事实与验证来源

**交付：** 一张证据表，确定当前 D 的 lint 是批准要求还是插件额外要求，及谁能产生可信结果；不改业务代码和真实数据。

- [ ] 从当前 D 卡与活动 policy/plan 只读提取：计划版本、每个验证项的 `method`、命令/选择范围、是否明确要求 lint、绑定提交和已有 `runs`/`assessments`。不输出无关会话正文或敏感信息。
- [ ] 追踪 `evaluateGateV2`、`evaluateDocsOnlyGate`、`evaluateDeliveryLint` 和 `verifyDeliveryLintEvidence`；列出哪些调用只是插件自加 lint，哪些属于批准计划的实际验证。确认文档型和混合计划分别走什么分支。
- [ ] 用现有测试夹具核验受控执行记录是否能证明：执行来源、任务/计划/提交、实际执行内容、结果及失败；区分计划本身要求的覆盖与插件附加的逐文件覆盖。记录现有 CI 接入是否真实存在，不假设存在。
- [ ] 固定验收矩阵：计划未要求 lint；计划要求 lint 且成功；lint 真实失败；执行器不可用；结果属于旧提交/旧计划；纯文档和混合计划。逐项写出当前与目标行为。
- [ ] **决策门：** 若无法找到既有可信验证来源，不删除该批准要求或强制放行；记录具体缺口和最小可行替代，停止依赖该来源的删除任务。不得新增未经批准的依赖、对外 schema 或强制项目配置。

## 任务 1：减少 D 完成阶段的 lint 专用适配

**前置：** 任务 0 已证明可用的既有证据来源及适用范围；如来源缺失，本任务不执行删除。

**消费：** 活动 policy/plan、当前 D 绑定的 commit、现有可信执行结果。

**产出：** D 完成只检查批准计划要求的结果；不再额外执行或要求独立 ESLint 专用证据。

- [ ] 在 `tests/services/kanban-provider.test.ts` 增加通过真实 `evaluateGateV2` / 正式完成入口的用例：计划未要求 lint 时，ESLint/锁文件不存在或大于 64 KB 不影响交付；计划要求 lint 时，既有受控结果成功可继续，真实失败不能完成。
- [ ] 同一入口增加反例：缺失结果、旧 commit、旧 plan、不同任务、执行器异常和未执行项不得计作成功；纯文档与混合计划不把不存在的自动化结果造出来。
- [ ] 先运行这些定向用例并记录失败原因。修改 `kanban-provider.ts` 两条 D gate 路径：保留计划要求的执行结果校验，移除**额外**的 `evaluateDeliveryLint` 调用及完成边界对应的专用 `verifyDeliveryLintEvidence` 检查；不得删除 `verifyCurrent` 对提交/计划/工作区绑定的其他检查。
- [ ] 查找 `lintEvidenceRefs` 的写入、读取、投影、DT/W3 消费及历史账本回放；仅删除新执行路径无引用的代码。历史记录允许存在并可读取，禁止迁移或改写旧事件。
- [ ] 运行新增定向测试、`tests/services/contract-execution.test.ts` 和 `tests/domain/delivery-lint-gate.test.ts`；记录各自 pass/总数和退出码。确认插件专有 ESLint 代码确实不再是新 D 完成的强制路径，而不是简单移动位置。

## 任务 2：PT / DT 的评审目标由系统绑定

**消费：** 当前卡、评审开始时可信绑定的目标快照、当前 policy/plan、当前待评审任务以及 DT 当前提交。

**产出：** 角色可省略系统已知 target；存储和评审记录仍绑定完整目标，且这个目标必须是角色实际开始评审的版本。

- [ ] 先核实派发给 PT/DT 的可信任务上下文是否已经持久绑定评审开始时的完整 target，并能由接收器按当前 attempt 唯一读取。若不存在可信绑定，不得以“提交时的最新 target”替代：保留原有显式 target，停止该字段删除；如必须新增持久格式，先取得明确批准。
- [ ] 在 `tests/domain/completion-preflight.test.ts` 和 `tests/domain/review-completion.test.ts` 添加 PT、DT 两组用例：省略 target 时，预检和正式完成均从上述可信快照得出同一完整 target；需要的结论、问题和证据仍由角色提供。
- [ ] 增加反例：角色开始评审旧版本、首次调用预检之前目标已更新，不得将旧评审自动绑定到新目标；显式提供不匹配或过期 target 要拒绝，不能静默覆盖；可信快照缺失或无法唯一确定要报系统证据不可用；预检与正式提交之间目标变化不得完成；跨任务/跨链证据不得接受。
- [ ] 纯文档 DT 测试使用已有真实 `docs-verified` 记录；自动化计划使用已有 run/assessment。两者均不得构造不存在的记录，也不得将 `needs-evidence` 冒充通过。
- [ ] 在 `role-contract.ts`、`review-completion.ts` 和接收器共享同一目标推导逻辑；更新 descriptor 和角色提示词，使其不要求模型复制 target。保留对旧调用中显式 target 的一致性检查。若需变更公开 schema 或必填字段，先取得仓库规则要求的明确批准。
- [ ] 运行上述测试及 `tests/dispatcher/v2-role-contract-dispatch.test.ts`；验证评审记录、阶段终态和下一阶段可消费的 target，不能只断言字段解析成功。

## 任务 3：原卡恢复使用同一服务

**消费：** 当前卡绑定身份、当前 interruption、真实 Host 静默检查。

**产出：** 看板与允许的角色卡入口调用相同服务能力；清楚报告请求接收、派发与真正执行。

- [ ] 先在 `runtime-control.ts`、`runner-setup.ts`、HTTP 路由和 TaskDrawer 画出实际调用图，指出重复判定与真实差异；如果已经共用服务，不新增另一套恢复抽象。
- [ ] 在 `tests/services/runtime-control.test.ts` 与 `tests/dispatcher/runtime-resume-production.test.ts` 覆盖：原卡当前中断恢复；重复点击或重复请求不产生重复有效派发；旧 interruption 拒绝；跨卡/跨会话拒绝；Host inventory 不可用或旧活动未静默时拒绝；旧 attempt 迟到结果不覆盖新 attempt。
- [ ] 在 HTTP 和 TaskDrawer 测试覆盖：按钮从当前卡获取中断、一次触发、准确展示服务拒绝或已接收；“已接收”不显示为“已完成”。
- [ ] 按测试定位结果收敛入口：原卡按钮与现有授权角色卡入口都使用现有 `RuntimeControlService`；保留 `continueFromBoard` / `continueFromRoleUser` 各自的来源认证和共同的 Host 静默边界。不能为使自然语言可用而绕过当前用户 RPC 或跨会话校验。
- [ ] 验证死进程、可原生续跑和无法确认活动分别呈现真实状态。任意自然语言解析不是本任务的强制交付；若宿主无法可靠绑定用户意图，按钮仍是默认路径。

## 任务 4：清理完成入口的重复信息

- [ ] 审计 P、PT、D、DT、W2、W3 的工具 schema、descriptor、提示词、预检和正式接收器，形成“角色必须表达 / 系统可绑定 / 现有下游消费”对照表。
- [ ] 首批只删除已由任务 1、2 证明可由系统可靠提供的重复字段；保留旧调用兼容读取与错误检测。不能把一组字段改为新的嵌套对象而增加模型负担。
- [ ] 检查 W 的 `page_path`、`kb_url`、`publication`：确认接收器已有发布记录推导后，删除与之矛盾的“必须复制回执”提示；发布记录缺失或来源错误仍拒绝完成。
- [ ] 针对 PT 建议和 delegation，先确认是否存在用户批准的硬要求、审计依赖和实际下游读取。只在证据支持时删除逐字复制或可选过程元数据的硬拦截，并保留建议内容可追溯；若存在已批准硬要求，记录冲突供用户决定，不擅自删除。
- [ ] `dryRun` 保留为输入/字段预检，明确它不能保证正式执行或最终收口；预检和正式路径共享纯字段校验。增加 `dryRun` 通过但正式质量检查失败时的准确提示测试。
- [ ] 本任务不改变 P 的计划结构、W3 合入时序或 V 阶段规则；发现问题单列，不顺手扩范围。

## 任务 5：集成验证与构建

- [ ] 运行上述各任务定向测试，使用独立临时 `DSH_HOME`；记录测试文件、pass/总数与退出码。因旧链只读而失败的既有测试单独列出，不能由此忽略任何 V2 新失败。
- [ ] 运行 `rtk npm run typecheck`，再运行 `rtk npm run build`；记录原始输出、退出码和 `lib/client.js` 输出。检查 `lib` 的相应运行产物反映源码变更。
- [ ] 运行 `rtk git diff --check`，并检查只涉及获授权的变更；不得清理其他会话产生的修改。
- [ ] 准备一条隔离的真实 V2 小任务验收，覆盖 P→W2→D→DT→W3；验证看板原卡继续、要求/不要求 lint、文档型路径和评审版本绑定。只有使用真实生产入口及正常事件记录才能称“真实链路通过”。
- [ ] 至少验证以下反例：测试真实失败不可完成；旧提交的评审不能用于新提交；发布无有效记录不能完成；Host 活动未知不得重复派发。分别记录触发与实际结果。
- [ ] 若真实 Web 尚未加载新 `lib`、用户未重启或验收环境不可用，标明“待真实验收”，不把单测/构建结果外推为已解决当前卡或整链。

## 不在本轮

- 不设计新一代通用 CI 平台，不新增插件级 lint 适配器或新证据格式。
- 不扩大为一次性重写所有角色或移除所有质量门禁。
- 不自动恢复损坏账本、重派新卡、伪造状态或删除历史。
- 不改变 P 的已批准风险政策、W3 的合入确认、V 的阶段顺序。
- 任意自然语言续跑仅在宿主提供可靠身份和意图时另行设计；当前保留可用的原卡按钮。

## 二次自审：发现的问题与计划内修正

| 审视维度 | 真实问题 | 已作修正 |
| --- | --- | --- |
| 验证来源 | 原建议“先删插件 lint”没有证明已批准 lint 要求由谁承接，可能把真实质量要求一起删掉。 | 加任务 0 的来源与矩阵核对；来源缺失时停止删除，不默认放行。 |
| 只改一条执行路径 | D gate 同时存在自动化与 docs-only 路径，均涉及 lint；只改自动化会留下文档任务或混合计划阻断。 | 任务 0/1 明确检查两条路径和混合计划，限定只删额外 lint。 |
| 历史与下游依赖 | `lintEvidenceRefs` 可能被投影、完成边界或其他角色读取；直接删除类型/事件可能破坏历史读取。 | 先盘点写入、读取和回放，仅删除新路径无引用部分，不改旧事件。 |
| 评审误绑定 | 让系统自动填 target 若无条件覆盖角色提供的旧值，会把针对旧提交的判断错误绑定到新提交。 | 显式旧值必须拒绝；预检到完成期间版本变化也必须拒绝。 |
| 评审开始前后竞态 | 即使预检和完成之间目标未变化，角色可能早已评审旧版本、首次预检前目标就已改变；直接读取提交时当前版本仍会误绑。 | 先验证是否已有与当前 attempt 绑定的评审开始快照；没有则暂不移除显式 target，并覆盖首次预检前变更反例。 |
| 恢复权限 | “统一入口”可能被误做成弱化原有角色会话身份或 Host 静默验证。 | 明确保留各来源认证与共同静默边界；未知时 fail-closed，拒绝跨卡/跨会话。 |
| 虚假闭环 | 单测和构建成功不能证明真实 Web 已加载，也不能证明 D→DT→W3 自动流转。 | 单独列出真实入口验收和反例；不可用时明确待验收。 |
| 改革本身做加法 | 将验证从完成工具移出，可能只是新增多个必调工具与自定义证据格式。 | 只复用现有来源和记录；禁止引入新协议/新平台作为本轮前提。 |
| 并行工作区 | 大量已有未提交改动，常规重置或按文件覆盖会破坏其他会话成果。 | 先记录状态；禁止 reset、clean、覆盖及自动提交。 |

以上问题来自现有调用链、前述事故和本计划本身的缺口，不表示所有潜在风险已被穷尽。执行中若发现计划前提不成立，保留已完成且独立验证的减法，停止受影响步骤并报告证据。

## 执行记录：2026-12-02

- 只读核查链 `ch_1_mx3468ta`：批准策略的三项验证均为 automated；计划的三个 `argv` 都是指定 `tests/addSumSpec.js` 的 Vitest 运行。`verify-addsum-suite-regression` 的预期断言及证据要求另含 `pnpm test` 全量回归；事件 seq 3878、3883、3888、3983、3991、3999 记录的命令均指定了单个测试文件，不能仅凭它们证明全量回归。额外 lint gate 不在该计划的三个 argv 中。
- 已有受控执行记录可绑定任务、计划、提交、命令与系统评估，但尚未证明它能通用承接所有已批准 lint 方法。依任务 0 的决策门，不能据此直接删除所有链的 lint 质量要求；任务 1 尚未完成。
- 受控执行器现有规则将 `exit 0` 且没有可解析测试报告的运行评为 `unknown`；针对该行为的测试 1/1 通过（exit 0）。因此不能假设它能直接承接安静输出的 lint。
- 评审派发侧 `resolveCurrentReviewTarget` 能解析当前目标，但尚未证明存在可由接收器按 attempt 唯一读取的、评审开始时持久目标快照。依任务 2 的决策门，尚未删除显式 target。
- 看板和角色卡恢复入口均经 `RuntimeControlService` 的来源鉴别与 Host 静默检查。独立临时 DSH_HOME 下 `runtime-control`、`runtime-resume-production` 和 `task-drawer` 三个测试文件共 62/62 通过（exit 0）；未证明真实 DSH Web 已验收，HTTP 入口尚未在本次验证。
- 修正 `wiki_write` 的 V2 提示，不再要求复制系统已持久化的 publication 回执；`wiki-tools` 与 `contract-publication` 两个测试文件共 31/31 通过（exit 0）。这只修正提示，不改变发布门禁。
- `kanban_complete.dryRun` 的工具描述明确它只是字段预检，不执行正式质量闸且不保证收口；`completion-preflight` 测试 11/11 通过（exit 0）。预检与正式路径的全部行为一致性尚未验收。
- `rtk npm run build` exit 0，输出 `build:client -> .../lib/client.js (496470 bytes)`；`lib/tools/wiki-tools.js` 已包含更新文案。现有 DSH Web 是否加载本次构建未验证。

## 执行记录：用户确认后的继续实施

- 用户确认移除插件额外 ESLint 门禁，并允许为评审 attempt 持久化目标。V2 自动化和 docs-only gate 已不再调用额外 lint 适配；仍保留计划项执行结果、目标版本及 docs-only 范围检查。独立测试 `v2-extra-lint` 2/2：包括不调用额外适配、缺少可用验证时拒绝及完成前输入过期时拒绝。
- PT/DT 的当前 attempt 可记录开始时评审目标。完成入口仅在存在该快照时允许省略 `review_evidence.target`；目标过期或显式值不符拒绝，旧 attempt 无快照仍使用原先的显式 target。已覆盖服务重建后的事件重放、PT/DT 接收、变更反例和 PT 派发激活；真实 DSH Web 尚未验收。
- `runtime-projection`、`review-completion`、`v2-role-contract-dispatch`、`v2-extra-lint`、`contract-execution` 一组 136/136 通过（后续新增用例需重新计数）；`role-contract`、`completion-preflight`、`contract-projection`、`contract-view` 90/90 通过。派发测试须在沙箱外读取进程身份；沙箱内失败，沙箱外通过。
- `npm run typecheck` exit 2，错误位于已有 `tests/helpers/contract-execution-fixture.ts` 的可空 `planRef` 和已有 `tests/services/kanban-provider.test.ts` 的重复对象字段；此次新增文件不在错误列表。生产构建结果与最终提交仍需在所有源码变更完成后复核。
- 历史计划曾要求 `pnpm test` 全量回归，已持久记录的三项 GREEN 不能证明它；用户随后明确本任务只测试涉及的文件，见下方范围澄清。该澄清尚未成为链中的正式计划修订。混合自动化与 docs-only 计划、真实 Web 链路和旧 lint 代码删除仍待检查。
- 这些源码文件与其他会话未提交改动交织，且新逻辑依赖尚未提交的 V2 恢复和合同实现；不得把其他会话内容直接纳入提交，也不得生成缺少依赖的功能提交。
- 最终相关回归：`v2-role-contract-dispatch`、`review-completion`、`runtime-projection`、`v2-extra-lint`、`contract-execution` 共 139/139，exit 0；PT 和 DT 均覆盖派发上下文至 host pre-step 的快照持久化。`npm run build` exit 0，`lib/client.js` 499294 bytes，并确认 `lib` 中评审快照与新 gate 逻辑存在；`git diff --check` exit 0。
- lint 门禁删除及评审快照的完整功能仍未达到交付验收：混合计划、正式 `kanban_complete` 的 D 端到端路径、真实 Web 全链路及经正式修订后的文件级验证仍需核对；V2 已有事件仍需可重放，不以旧版部署兼容为目标。以上源码与测试改动保持未提交，不将其描述为已根治。

## 2026-12-02：D 任务验证范围澄清

- 用户明确：本 D 任务仅运行涉及文件的 `pnpm test`，避免其他文件的测试影响本次交付；不要求项目全量回归。不得推广成其他任务均不需要全量测试的默认策略。
- 本任务应核验实际变更与批准范围，并运行对应测试 `tests/addSumSpec.js`；运行前须核实所选测试确实覆盖这次变更。示例命令 `pnpm test -- tests/addSumSpec.js`，以项目实际脚本和执行器接收的参数为准。
- 历史计划的 `verify-addsum-suite-regression` 在 `expectedAssertions` 和 `evidenceRequirements` 中写有全量回归及原有 23 个用例数；这些历史事实保留，不直接改写事件。正式计划修订候选应把该两处改为“仅执行并验证本次相关测试文件”，移除全量/23 用例要求，保留三项原有目标及结果绑定。
- 历史 GREEN 中 `pnpm exec vitest run tests/addSumSpec.js` 和 `npm run test -- tests/addSumSpec.js` 均有成功记录；它们不证明 `pnpm test -- tests/addSumSpec.js` 这一精确命令曾被执行，也不自动证明修订后计划可以复用。由正式接收器按生效计划和实际运行记录判断。
- 新增受控执行器回归：批准计划为 `pnpm test -- {testFiles}` 时，只传入批准选择的测试文件，并校验文件名作为单个 argv 参数；测试使用模拟 shell，不代表真实项目命令已经运行。
- 文件级范围澄清后，相关五个测试文件 140/140 通过（exit 0）；`rtk npm run build` exit 0，`lib/client.js` 499294 bytes。当前聊天无可用浏览器连接，尚未通过 DSH 角色工具实际提交或应用修订。
- 本工作区没有暴露 `kanban_request_tdd_revision` 的连接工具，不能伪造 D 身份、审批回执或直接改写 `events.jsonl`；实际合同修改仍须通过 DSH 已有的正式修订入口，并以系统记录确认结果。

## 2026-12-02：V2 优先及类型检查

- 用户确认旧版部署不需要兼容；既定的旧链历史只读要求保留。已有 V2 attempt 无新快照时的处理属于 V2 数据连续性，不是为旧版部署增加执行协议。
- 修复测试夹具的 `planRef` 可空类型处理及测试对象重复字段。`rtk npm run typecheck` exit 0，原始输出为 `tsc -p tsconfig.json --noEmit`；不改动生产门禁来掩盖类型错误。
- V2 相关五个测试文件共 140/140 通过（exit 0）。`rtk npm run build` exit 0，`lib/client.js` 499294 bytes，已确认 `lib` 包含评审绑定及 gate 代码。真实 DSH Web 和 D 卡的文件级执行仍未验收。
- 本次修复涉及其他会话尚未提交的测试夹具增量，无法安全单独提交而不连带其代码；源码与测试保持未提交。
