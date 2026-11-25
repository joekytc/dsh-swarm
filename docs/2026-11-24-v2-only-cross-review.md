# V2-only 断代与 legacy 清理 · 交叉对比（基于当前最新源码）

> 基准：`main` @ `85b713b` + 当前未提交工作树（含本轮 V2 工具合同/预算/descriptor/checklist/硬闸改动）。
> 方法：逐条对照 `docs/2026-11-24-v2-only-legacy-cleanup-handoff.md` 的结论与建议，用源码 + 本机真实存储实测复核。
> 本文只做盘点与判断，不改业务代码。

## 0. 一句话结论

交接文档的判断**基本准确**，且比文档写得更严重一处：`closed` 模式下 `/openspec` 仍会静默建出 legacy 链（已实测），V2 链上 `failTask` 会直接撞穿 projection（已实测，且 watchdog 会因此中断整轮 tick）。但“断代”的收益与代价都被文档低估了——本机 19 条链里 18 条是 legacy、122 张 legacy 任务卡，清理不是“删死代码”，而是一次**存量产品断代**。

## 1. 它在做什么

这是一份**交接文档**，不是实施方案。它做三件事：

1. 声明目标：不再兼容旧数据，收敛为单一 V2 链路，但保留权限、证据、状态机、gate、发布回执、人工确认。
2. 盘点现状：指出 legacy 与 V2 是**两套可运行合同并存**，不是“少量兼容代码”。
3. 给出分期清理建议（A–F）与 5 个待拍板项，明确“本轮只盘点，不代表已清理、不代表已验收”。

## 2. 它提出的问题 · 逐条复核

| 编号 | 文档结论 | 当前源码实测 | 判定 |
|---|---|---|---|
| B1 | `/openspec` 仍可静默新建 legacy 链 | `prefix-router.ts:282` 只在 `admissionMode !== 'closed'` 时要求 executionContract；`closed` 且无合同会走到 `:572` 的 `createChain`（**不传 `executionContractVersion`**）。实测：`closed` 模式建出 `executionContractVersion=null, checklistContractVersion=1` 的链 | **成立，已复现** |
| B2 | 派发仍可回退旧 runner | `dispatcher.ts:172-179` 非 V2 走 `runner.runTask`；`:176-181` 仍保留 `failed` 重派与 `gave_up` 熔断；`task-context.ts` 有 68 处 legacy 命中 | **成立** |
| B3 | `task/failed` 与 V2 runtime 冲突 | `projection.ts:686-687` 拒绝 adopted V2 链上的 `task/failed`；但 `agent-runner.ts:640/801/893`、`watchdog.ts:21`、`dispatcher.ts:170` 仍会调 `failTask`。实测 V2 链 `failTask` 直接抛 `projection: adopted V2 runtime tasks cannot return to task/failed` | **成立，且更严重**（见下） |
| — | 文档未提 | `Watchdog.tick` 对任意 `running` 任务调 `failTask`，不区分链版本。实测 V2 stale 任务会让整个 `tick` 抛错 → 该轮所有调度中断 | **新增发现** |
| — | 文档未提 | `prefix-router.ts:572` 那条 legacy 路径产出的链 **checklistContractVersion=1**，即“有 checklist 合同但没有 execution contract”，是最难归类的一种半迁移状态 | **新增发现** |

### 规模复核（与文档数字对照）

| 维度 | 文档 | 实测（当前工作树） |
|---|---|---|
| `src` legacy 命中 | ~274 处 / 34 文件 | 275 处 / 34 文件 |
| `tests` legacy 命中 | 447 处 / 67 文件 | 443 处 / 64 文件 |
| `client` legacy 命中 | 2 处 | 2 处 |
| `legacy-role-instructions.ts` | ~156 行 | 156 行 |
| 最高密度文件 | 未列 | `task-context.ts` 68、`tdd-plan-confirmation.ts` 44、`legacy-role-instructions.ts` 31 |

### 存量数据规模（文档未量化，这是决策关键）

本机 `~/.dsh/storages/kanban/events.jsonl`（1557 事件）：

- 链：**19 条，其中 legacy 18 / V2 1**（唯一 V2 链 `ch_1_mwt23i2x`）。
- 任务卡：**legacy 122 张 / V2 1 张**。
- legacy 链里 **7 条已带 checklist v1**，11 条完全无 checklist 合同。
- legacy 任务卡构成：`p/openspec` 28、`w/kb` 28、`pt/review-plan` 25、`d/execute` 19、`dt/review-impl` 17、`w/file` 4。
- 历史 `task/failed` 事件 9 次，全部在 legacy 链上。

**含义**：`w/file` 只有 4 张卡（W1 确实近乎死面）；但 `p/openspec`、`d/execute`、`pt/review-plan`、`dt/review-impl` 在 legacy 链上都有 17–28 张，说明“legacy 链”跑的是**完整的 P→PT→W→D→DT 流程**，只是没有 V2 合同。所以这不是删兼容分支，而是让这 122 张卡的历史与操作路径失效。

## 3. 它给出的建议 · 与源码现状对齐

### 阶段 A 入口封口（先做）

| 建议 | 现状 | 判断 |
|---|---|---|
| 删除/禁用 `prefix-router.ts:572` legacy 建链 | 仍在，且 `closed` 下可达 | 必做，且要同时定 `v2Admission` 默认值 |
| `chain/created` 只接受 V2 | `projection.ts:478-489` 仍把缺失版本归一成 legacy | 必做，但会让 18 条历史链 replay 失败 → 需先做归档隔离 |
| 非 V2 链进入 archived/readonly | 无此机制；`dispatcher.ts:172` 仍会派发 | 必做，且是 B2 的前置 |
| 明确 `v2Admission` 默认 | `config.ts:125` 仍是 `closed` | 必做（见待拍板 1） |

**补充风险（文档未提）**：阶段 A 若直接让 `chain/created` 只收 V2，当前 storage 的 18 条 legacy 链会在 projection 阶段直接抛错，整个看板无法加载。所以 A 的第一步不是改校验，而是**把 legacy 事件归档到独立存储根或独立 replay 分支**。

### 阶段 B 派发与 prompt 单轨

| 建议 | 现状 | 判断 |
|---|---|---|
| 删 `dispatcher.ts` legacy runner 分支 | 仍在（`:172-181`） | 必做，但依赖 A 的“非 V2 不派发” |
| 删 `legacy-role-instructions.ts` + `task-context` legacy 分支 | 仍在（156 行 + 68 处） | 可做，纯删除，风险低 |
| V2 contract view 失败只中断、不回退 | 已成立（`ContractContextUnavailableError` 不回退 legacy） | 已达标，无需改 |

### 阶段 C receiver 与字段收口

| 建议 | 现状 | 判断 |
|---|---|---|
| 删 `LegacyReceiverFacts` / `legacyDeliverySection` | 仍在（`task-context.ts:209/419`） | 可做 |
| 删 `reviewPage` alias | 仍在（`role-contract.ts:211-213`，`v2Schema: true`） | **注意**：该 alias 对 V2 仍开放，删前需确认真实链未使用 |
| 保留 `artifacts_path` | 已保留 | 无需改 |

### 阶段 D 工具面与 TDD 真源

| 建议 | 现状 | 判断 |
|---|---|---|
| 删 prefetch | V2 W2 **仍注册** `prefetch_*`（`toolsets.ts:485-487`），W3 已移除 | 需先确认 W2 是否有真实读取（见待拍板 3） |
| 删 W1 / `w:file` | `wPublicationPhase` 仍返回 `w1`（`toolsets.ts:557`）；V2 不产生 `w:file` 卡 | 可删，属死面 |
| 删 `spec_card_tdd_preflight/amend` | 仍注册到主会话（`main-session-tools.ts:496`） | 需拍板（见待拍板 4） |
| 保留 `kanban_complete/comment`、系统 block | 已保留 | 无需改 |

### 阶段 E 状态机收口

| 建议 | 现状 | 判断 |
|---|---|---|
| 先重路由 `failTask`，再删 `failed/triage/align` | `failTask` 仍在 5 处调用；`Watchdog` 会撞 V2 projection | **最高优先级**，且必须先修 watchdog 的链版本判断 |
| 更新 dispatcher/watchdog/runtime retry | `dispatcher.ts:176-181` 仍是 failed 重试模型 | 必做 |

### 阶段 F planning/KB/客户端

| 建议 | 现状 | 判断 |
|---|---|---|
| 下线旧 planning checklist 输入 | `planning-tools.ts` 仍有 legacy checklist 与 draft 混用路径 | 可做，但 `/plan` 是主入口，需回归 |
| 删 legacy 事件标签 | `client/timeline-model.ts:44,143` 两处 | 低风险，最后做 |

## 4. 为什么做 · 价值

1. **消除正确性风险**：当前 V2 链上 `failTask` 会抛 projection 异常，`Watchdog.tick` 因此中断整轮调度——这不是“旧代码冗余”，是**活跃故障**。V2-only 是修它的前提。
2. **消除静默降级**：`closed` 模式仍在产 legacy 链，等于“配置说关闭，行为说照建”。这是授权语义的漏洞。
3. **合同唯一**：现在 P/PT/W/D/DT 的完成合同有两套（descriptor 与 legacy receiver），模型看到的与接收端校验的可能不是同一份，正是本轮去死锁要消除的根因。
4. **可维护性**：275 处 src legacy 命中里，`task-context.ts`（68）与 `tdd-plan-confirmation.ts`（44）占了四成，是阅读与改动的主要噪声。

## 5. 代价 · 影响面

| 影响面 | 具体 | 风险 |
|---|---|---|
| 存量数据 | 18 条 legacy 链、122 张卡、9 次 `task/failed` 将不可再派发/续跑 | 高：需明确“归档只读”而非“删除” |
| 存储 replay | `chain/created` 收紧后，旧事件直接 replay 会抛错 | 高：必须先做归档隔离 |
| 测试 | 304 个测试文件含 `legacy` 断言（223 个测试文件总量） | 中高：分阶段删，不能一次性 |
| 真实链 | 当前唯一 V2 链 `ch_1_mwt23i2x` 仍待人工验收 | 中：清理不应与验收混在同一批 |
| 入口 | `/openspec` 在 `closed` 下会从“建 legacy 链”变成“明确拒绝” | 中：用户可感知的行为变化，需文案 |
| 工具面 | W2 prefetch、`spec_card_tdd_*`、`tdd_bootstrap` 移除 | 中：需确认真实调用 |

## 6. 我建议的决策拍板项

### 必答（阻塞阶段 A）

**D1. `v2Admission` 默认值**

- 建议：**`acceptance`**。理由：`open` 依赖 readiness provider 实时可用，默认 `open` 会在 provider 缺失时静默失败；`closed` 会让 `/openspec` 从“建 legacy”变成“全拒”，是行为倒退。`acceptance` 要求一份可回读的人工批准收据，最符合“保留人工确认”的约束。
- 代价：每次建链都需要一次 Ask Me 批准收据。

**D2. 存量 18 条 legacy 链怎么处置**

- 建议：**归档只读，不删除**。具体：新增 `chain/archived-legacy`（或复用 `archived`），projection 对 `executionContractVersion=null` 且已归档的链只读回放；dispatcher 跳过；UI 只读展示。
- 不建议：直接重写历史事件（违反 append-only 与审计）。
- 不建议：新 profile 重新起存储根（会丢 122 张卡的历史，且本机 `~/.dsh/storages/kanban` 是唯一生产存储）。

**D3. 归档边界：按链还是按存储根**

- 建议：**按链**。存储根不动，事件不重写；只加“已归档”标记与派发过滤。这样 19 条链仍能一起 replay，只是 18 条不再派发。

### 需确认（影响阶段 D）

**D4. W2 的 `prefetch_*` 是否还有真实业务读取**

- 现状：V2 W2 仍注册；W3 已移除；`prefetch-manifest.ts` 是 planning evidence schema 的一部分，不能删。
- 建议：先在真实链上观察 W2 是否调用 `prefetch_*`；若无，按死面删除；若有，保留到 V2 W2 合同明确不需要为止。

**D5. `SpecCard.tddPlan` 是删还是只读保留**

- 建议：**只在新 V2 链隐藏 `spec_card_tdd_preflight/amend`，保留 `tddPlan` 只读历史**。理由：`planningChecklist.tddPlan` 是 V2 规划输入，`SpecCard.tddPlan` 是它的落点；直接删字段会让历史 SpecCard 回放缺字段。
- 不建议：现在删字段（影响 projection 与历史卡）。

**D6. `task/failed` / `triage` / `align` 删除顺序**

- 建议：**先修 `Watchdog` 的链版本判断**（V2 链走 `interruptRuntime`，不调 `failTask`），再把 `agent-runner`/`dispatcher` 的 `failTask` 重路由到 `interruptRuntime` 或系统 `blockTask`，最后才删类型。
- 不建议：先删 `TaskStatus` 里的 `failed`（会立刻打断 5 处调用与 9 条历史事件回放）。

## 7. 下一步行动计划（建议顺序）

| 步 | 内容 | 验证 | 风险 |
|---|---|---|---|
| 0 | 先完成当前 V2 链 `ch_1_mwt23i2x` 的人工验收（P→PT/W2→D→DT→W3） | 真实 DSH Web | 低；不与清理混批 |
| 1 | 修 `Watchdog`：V2 链 stale 走 `interruptRuntime`，不调 `failTask` | 新增回归：V2 stale 不抛 projection、tick 不中断 | 低，独立可验证 |
| 2 | 给 18 条 legacy 链加归档标记 + dispatcher 过滤 + projection 只读回放 | 19 条链全量 replay 不抛错；legacy 不派发 | 中 |
| 3 | 阶段 A：`/openspec` 只建 V2；`closed` 明确拒绝；`v2Admission` 默认改 `acceptance` | closed 拒绝、acceptance 建 V2 链 | 中，用户可感知 |
| 4 | 阶段 B：删 legacy prompt/role instructions | P/PT/W2/D/DT/W3 首卡与续跑只见 descriptor | 中 |
| 5 | 阶段 C：删 `LegacyReceiverFacts`/`legacyDeliverySection`/`reviewPage` alias | 多字段错误一次返回 | 中 |
| 6 | 阶段 D：删 W1/`w:file`/prefetch（按 D4 结论）/`spec_card_tdd_*`（按 D5） | 工具面回归 | 中 |
| 7 | 阶段 E：`failTask` 全量重路由后删 `failed/triage/align` | 取消/超时/重试/interrupt/continue/block | 高 |
| 8 | 阶段 F：planning/KB/客户端标签 | 新规划到 P 卡无旧页依赖 | 低 |

每一步单独可验证，不与“改 gate 语义”混在同一批。

## 8. 与交接文档的分歧

1. **文档把 B3 写成“正确性风险”，实测是“已在发生的故障”**：V2 链 `failTask` 立即抛错，watchdog 会让整轮 tick 中断。应升级为 P0，且排在阶段 A 之前。
2. **文档未量化存量数据**：18/19 条链是 legacy，意味着“断代”是产品决策而非纯技术清理。这直接影响 D2/D3。
3. **文档的阶段 A 顺序有隐患**：先收紧 `chain/created` 会让旧存储无法 replay。正确顺序是“先归档隔离，再收紧校验”。
4. **文档说 `reviewPage` alias 可删**：但当前 `v2Schema: true`，即 V2 仍接受该别名。删之前要确认真实链未用，否则会打断在跑的 W2/W3。
5. **文档未提 `closed` 会产出“有 checklist 合同、无 execution 合同”的半迁移链**：这是最隐蔽的一种状态，建议在 D2 的归档规则里显式覆盖。

## 9. 不建议做的事

- 不要为了“V2-only”重写历史事件（违反 append-only 与审计）。
- 不要在没有归档隔离的情况下收紧 `chain/created`（旧存储会直接加载失败）。
- 不要先删 `TaskStatus.failed`（5 处调用 + 9 条历史事件会立刻断）。
- 不要在同一批里既删 legacy 又改 gate 语义（无法定位回归）。
- 不要删除 `prefetch-manifest.ts`、`planningChecklist.tddPlan`、`artifacts_path`、`kanban_complete/comment`、系统 `blockTask`。
