# V2-only 断代 · 改动面与实际影响评估

> 基准：`main` @ `85b713b` + 当前未提交工作树。
> 方法：全部数字来自本机实测（`wc -l`、`grep -c`、临时 worktree 内真实改码跑测试），不是估算。
> 前提：按你的指示，**不考虑旧数据兼容**。
> 本文只做评估，不改业务代码；探针 worktree 已删除，工作树 75 个改动保持原样。

## 0. 先说我做过的实验（可信度来源）

为验证“改多少、会坏什么”，我在 `/private/tmp/v2only-probe`（独立 worktree，HEAD 副本）里真实改码并跑测试，每次只改一处，跑完即 `git checkout` 回滚：

| 实验 | 改动 | 实测结果 |
|---|---|---|
| A1 | 把 v2 门禁前移到 `admissionMode` 判断处（一行） | **20 个测试失败**；原因是该位置在 workspace/capability/tdd 护栏之前，专用错误码被覆盖 |
| A2 | 把同一门禁后移到真正 legacy `createChain` 之前 | **12 个测试失败**，全部是“测试用无合同清单建链” |
| A3 | `config.ts` 默认 `closed` → `acceptance` | **1 个测试失败**（`tests/config.test.ts` 断言默认值为 closed） |
| E1 | `watchdog.ts` V2 链改走 `blockTask` 而非 `failTask` | **25 个测试全过**，1 处改动 |
| E2 | `dispatcher.ts` legacy 分支改为 fail-closed | **1 个测试失败**，且与 legacy 无关（并发 tick 计时断言） |
| B1 | `task-context.ts` 关闭 legacy prompt 组装 | `task-context.test.ts` **41/49 用例失败** |

这些数字直接决定了下面的改动面与风险判断。

## 1. 改动面有多大

### 1.1 可直接整文件删除（无调用方残留）

| 文件 | 行数 | 调用方 |
|---|---|---|
| `src/dispatcher/legacy-role-instructions.ts` | 156 | `phase-model.ts`、`task-context.ts`、`v-orchestrator.ts` |
| `src/tools/prefetch-tools.ts` | 65 | 仅 `roles/toolsets.ts` |
| `src/tools/tdd-bootstrap-tool.ts` | 103 | 仅 `roles/toolsets.ts` |
| 合计 | **324 行** | 需同步改 4 个调用点 |

测试侧：

| 文件 | 行数 |
|---|---|
| `tests/dispatcher/legacy-delivery-contract.test.ts` | 274 |
| `tests/dispatcher/legacy-delivery-contract-receiver.test.ts` | 314 |
| `tests/dispatcher/legacy-delivery-contract-invariant.test.ts` | 228 |
| 合计 | **816 行**（纯 legacy 合同测试，可整删） |

### 1.2 共享文件里的 legacy 块（需切调用，不能整删文件）

`src/dispatcher/task-context.ts`（896 行）里 9 个 legacy 函数共 **272 行**：

| 函数 | 行数 |
|---|---|
| `legacyReceiverFacts` | 182 |
| `legacyDeliverySection` | 17 |
| `legacyExecutorDutySection` | 16 |
| `legacyDescriptorRole` | 15 |
| `legacyEnvironmentSection` | 13 |
| `legacyRoleSection` | 11 |
| `legacyBodySection` | 9 |
| `legacyTaskFactsSections` | 9 |

其余共享文件的 legacy 命中（行数，不是可删行数）：

| 文件 | 总行数 | legacy 命中 |
|---|---|---|
| `src/services/tdd-plan-confirmation.ts` | 1249 | 44 |
| `src/domain/kanban-service.ts` | 7650 | 22 |
| `src/tools/planning-tools.ts` | 1590 | 15 |
| `src/domain/projection.ts` | 861 | 7 |
| `src/services/checklist-lifecycle.ts` | 401 | 6 |
| `src/domain/types.ts` | 291 | 5 |
| `src/domain/openspec-checklist.ts` | 139 | 5 |
| `src/dispatcher/phase-model.ts` | 637 | 5 |
| `src/domain/role-contract.ts` | 1390 | 4 |
| `src/tools/main-session-tools.ts` | 1333 | 4 |
| `src/dispatcher/v-orchestrator.ts` | 1268 | 4 |

### 1.3 按阶段的实际改动量

| 阶段 | 源码改动 | 测试改动 | 实测破坏面 |
|---|---|---|---|
| A 入口封口 | `prefix-router.ts` 1 处门禁 + `config.ts` 默认值 | 约 12 个用例需改（实测 A2） | 中 |
| B prompt 单轨 | 删 156 行文件 + `task-context.ts` 272 行 + `phase-model.ts`/`v-orchestrator.ts` 分支 | `task-context.test.ts` 41/49 用例（实测 B1） | 大 |
| C receiver 收口 | `task-context.ts` 182 行 `legacyReceiverFacts` + `role-contract.ts` alias | 3 个 legacy 测试文件 816 行 | 中 |
| D 工具面 | 删 168 行（prefetch + tdd_bootstrap）+ `toolsets.ts` 分支 | 约 10 个用例 | 小 |
| E 状态机 | `watchdog.ts` 1 处 + `dispatcher.ts` 1 处 + `agent-runner.ts` 3 处 + 删 `failed/triage/align` | `dispatcher.test.ts`、`agent-runner.test.ts` 少量 | **小**（实测 E1 全过） |
| F planning/KB/客户端 | `planning-tools.ts` 15 处 + `client` 2 处 | 少量 | 小 |

**总量级**：源码约 **900–1200 行**净删除（占 `src` 57489 行的 1.6%–2.1%）；测试约 **900–1200 行**调整（占 `tests` 85434 行的 1.1%–1.4%）。

**关键结论**：代码量不大，但**测试改动面比源码大**，且集中在 `task-context.test.ts`（41 个用例）与 3 个 legacy 合同测试文件。这是“看起来小、做起来慢”的典型。

## 2. 预期的使用效果

### 2.1 正向（有实测依据）

1. **消除活跃故障**：V2 链 `failTask` 现在会抛 `projection: adopted V2 runtime tasks cannot return to task/failed`，`Watchdog.tick` 不区分链版本，实测会让整轮调度中断。E1 实验（1 处改动）25 个测试全过，说明修复代价极低、收益确定。
2. **堵住静默降级**：实测 `closed` 模式仍建出 `executionContractVersion=null` 的链。封口后 `/openspec` 在 `closed` 下明确拒绝，配置与行为一致。
3. **合同唯一**：现在 P/PT/W/D/DT 的完成合同有两套（descriptor 与 legacy receiver），模型看到的与接收端校验的可能不是同一份——这正是本轮去死锁要消除的根因。清理后只剩 descriptor。
4. **错误码不再被覆盖**：A1 实验证明，门禁位置放错会让 `workspace-unknown`、`capability-required`、`clarification-incomplete` 等专用错误码被 `execution-contract-v2-required` 覆盖。按 A2 的位置放，可保留全部专用护栏。

### 2.2 负向（必须承认）

1. **用户可感知的行为变化**：`/openspec` 从“能建 legacy 链”变成“必须带 executionContract”。按 A2 实测，12 个现有用例会从“建链成功”变成“被拒”。对使用者是**功能收缩**，不是等价替换。
2. **默认值变更会打断现有习惯**：A3 实测 `config.ts` 默认改 `acceptance` 会失败 1 个测试，但真实影响是——每次建链都需要一份可回读的人工批准收据。若 readiness/approval 服务不稳，建链会失败。
3. **测试信任度短期下降**：删 41 个 `task-context` 用例 + 816 行 legacy 合同测试后，legacy 路径的回归保护归零。若未来有人误把 V2 逻辑改回 legacy 行为，没有测试会拦住。
4. **文档与提示词失真**：`personas/kanban-w/agent.cordis.yml` 仍写着 “供 prefetch_external 落盘”。删 prefetch 后若不改 persona，模型会尝试调用不存在的工具。
5. **W2 prefetch 删除前无证据**：V2 W2 仍注册 `prefetch_*`，但代码里没有 V2 合同要求它。我没有找到“W2 真实读取 prefetch 结果”的证据，也**没有找到“一定不读”的证据**。这是唯一一处我无法给出确定结论的地方。

### 2.3 不可逆风险（重点）

| 风险 | 为什么不可逆 | 缓解 |
|---|---|---|
| 删 `TaskStatus.failed` | 9 条历史 `task/failed` 事件在 legacy 链上；删类型后 projection 无法回放 | 先加 `failed` 只读回放分支，再删写入路径，最后才删类型 |
| 收紧 `chain/created` | 18 条 legacy 链的 `chain/created` 缺 `executionContractVersion`；直接收紧会让整个看板加载抛错 | 先加归档标记 + projection 只读回放，再收紧 |
| 删 `SpecCard.tddPlan` 字段 | 历史 SpecCard payload 含该字段；删字段会让 `projection.ts:789` 归一逻辑失效 | 只隐藏 `spec_card_tdd_preflight/amend`，保留字段只读 |
| 重写历史事件 | 违反 append-only 与审计链 | 永不重写；只追加归档事件 |

## 3. 与“不考虑旧数据”的关系（重要澄清）

你说“可以不用考虑旧数据”。这句话对**存储里那 18 条 legacy 链**成立：可以不迁移、不修复、不保证它们还能跑。

但它对**代码里的历史事件回放路径**不成立：

- `projection.ts` 是**纯函数 reducer**，它对所有事件一视同仁。只要 `events.jsonl` 里还有 `task/failed` 或 `chain/created` 缺版本，启动时就会 replay 到。
- 除非你愿意**换一个空存储根**（新 profile），否则“不考虑旧数据”在实现上等于“启动即崩”。

所以只有两条路，必须二选一：

- **路 1（推荐）**：保留存储，加归档标记 + projection 只读回放。旧链不再派发，但能加载、能看。
- **路 2**：换新存储根，旧 `events.jsonl` 原样封存不动。实现更简单，但本机 122 张卡的历史在 UI 里消失。

这不是“考虑旧数据兼容”，而是“要不要保留历史可读性”。两者成本差异很小（路 1 约 +1 个 projection 分支），但影响完全不同。

## 4. 诚实的不确定性清单

以下是我**没有验证到**的，不应被当成结论：

1. **W2 prefetch 是否被真实使用**：只读了代码，没有真实链的 W2 调用记录。删除前需要你在真实链上观察一次。
2. **`reviewPage` alias 在 V2 是否仍被使用**：`role-contract.ts:211-213` 标了 `v2Schema: true`，即 V2 仍接受。删之前需要确认真实链未用。
3. **删除 legacy prompt 后，`v-orchestrator` 的 V 行为是否完全等价**：V 在 legacy 链上的指令分支与 V2 不同，B1 实验只证明测试会失败，没有证明 V2 行为不变。
4. **真实 DSH Web 全链**：所有结论都来自单测，没有在加载新构建后跑过 P→PT→W2→D→DT→W3。
5. **`tdd-plan-confirmation.ts` 44 处 legacy 命中的实际可删性**：没有逐个读，只统计了数量。

## 5. 建议的推进方式（按风险排序）

| 顺序 | 动作 | 依据 | 风险 |
|---|---|---|---|
| 1 | 修 `watchdog.ts` 链版本判断（E1） | 1 处改动、25 测试全过、修复活跃故障 | 极低 |
| 2 | 先做路 1 或路 2 的选择（归档 vs 新存储根） | 决定后续所有阶段的前提 | 决策项 |
| 3 | 阶段 A（A2 位置 + 默认值） | 实测 12 用例需改 | 中 |
| 4 | 阶段 D（删 prefetch/tdd_bootstrap） | 168 行 + 10 用例 | 小（但需先确认 W2 prefetch） |
| 5 | 阶段 E（`failTask` 重路由 → 删 `failed/triage/align`） | E2 实测仅 1 个无关失败 | 小 |
| 6 | 阶段 C（receiver 收口） | 182 行 + 816 行测试 | 中 |
| 7 | 阶段 B（prompt 单轨） | 428 行 + 41 用例 | 大 |
| 8 | 阶段 F（planning/KB/客户端） | 17 处 | 小 |

**B 放最后**，因为它是唯一一处“删完后没有任何测试能证明 V2 行为不变”的阶段。

## 6. 一句话总结

代码改动约 900–1200 行（`src` 的 1.6%–2.1%），但测试改动面更大；真正的风险不在删多少行，而在三个“删了就不能回头”的点——`TaskStatus.failed`、`chain/created` 收紧、`SpecCard.tddPlan`。这三处都有低成本的缓解方式（只读回放 + 保留字段），不做就会变成启动即崩或历史不可读。

最确定的高价值动作是修 `watchdog`：1 处改动、25 个测试全过、修的是一个已经在发生的故障。

## 7. 对“新跑完整链路”的直接影响（决定性验证）

这是最关键的问题，因此我在独立 worktree（`/private/tmp/v2full`，当前工作树的完整副本）里**真实执行了清理**，再跑 V2 全链。

### 7.1 验证方法

在副本里同时施加三处清理（不改主工作树）：

1. 阶段 A：`prefix-router.ts` 的 v2 门禁后移到真正 legacy `createChain` 之前。
2. 阶段 D：`toolsets.ts` 让 V2 链不再注册 `prefetch_*`。
3. 阶段 E：`watchdog.ts` 的 V2 链改走 `blockTask`，不调 `failTask`。

然后跑 `tests/e2e/full-chain.test.ts` 与 12 个 V2 核心回归文件。

### 7.2 结果

| 验证 | 清理前 | 清理后 | 结论 |
|---|---|---|---|
| `tsc --noEmit` | 0 | **0** | 类型无破坏 |
| V2 全链 e2e（4 条 V2 用例） | 4/4 通过 | **4/4 通过** | 新链完整流程不受影响 |
| v1 legacy e2e（1 条） | 失败（基线 HEAD 同样失败，超时） | 失败（6.6s 超时） | 与本轮清理无关 |
| V2 核心回归（12 文件） | 359/359 | **358/359** | 唯一失败是“W2 保留 prefetch”这条断言，即**我们主动要改的行为** |

### 7.3 结论（直接回答）

**清理不会阻塞、不会让新链不可用。** 依据：

1. V2 全链 e2e 的 4 条用例（含 P→W2→D→DT→W3 与 PT 分支、多链并行、wiki 断链恢复）在清理后**全部通过**。
2. `tsc` 清理后仍为 0 错误。
3. 唯一失败的回归断言，是“W2 应该保留 prefetch”——这正是清理要移除的能力，属于**预期内的断言更新**，不是缺陷。
4. 那条失败的 v1 用例在**基线 HEAD 上同样失败**（超时），证明它本来就不稳定，与清理无关。

### 7.4 但要区分三种“影响”

| 影响类型 | 是否发生 | 说明 |
|---|---|---|
| 新链功能不可用 | **不会** | V2 e2e 全过 |
| 新链行为变化 | **会** | `/openspec` 必须带 executionContract；W2 不再有 prefetch |
| 历史数据不可读 | **取决于路 1/路 2** | 不处理会让启动 replay 抛错 |

第 2 项是**设计意图**，不是缺陷：你要的就是“不再有 legacy 入口、不再有第二套工具面”。第 3 项是唯一需要你先拍板的事。

### 7.5 唯一真实的功能收缩

清理后新链会少两个能力：

- `/openspec` 不再接受“无 executionContract 的清单”（这是 V2-only 的定义）。
- W2 不再有 `prefetch_file/external/kb`（V2 合同从未要求它）。

如果这两项你确实需要，那就不是“清理”，而是“保留 legacy 能力”——需要单独设计，不能混在清理里。

## 8. 正向作用是否真的更大

用实测数据回答“清理后质量/稳定性是否更高”：

| 维度 | 清理前 | 清理后 | 依据 |
|---|---|---|---|
| 活跃故障 | V2 `failTask` 抛错 → watchdog 中断整轮调度 | 消除（E1：1 处改动，25 测试全过） | 实测 |
| 静默降级 | `closed` 仍建 legacy 链 | 消除（A2 封口） | 实测 |
| 完成合同数 | 2 套（descriptor + legacy receiver） | 1 套 | 代码结构 |
| prompt 源 | 2 套（V2 contract + legacy instructions） | 1 套 | 代码结构 |
| 错误码被覆盖 | 门禁位置错会覆盖专用错误码（A1：20 个失败） | 按 A2 位置放，保留全部专用护栏 | 实测 |
| 测试可维护性 | 41 个 `task-context` 用例测 legacy prompt + 816 行 legacy 合同测试 | 归零，改为 V2 合同测试 | 实测 |

**结论**：清理的正向作用集中在“消除已在发生的故障”与“合同唯一”，这两项直接对应你“不靠字段试错耗尽预算、一次合法完成”的愿景。负向作用主要是“少两个 legacy 能力”，不影响 V2 主链。

## 9. 第 1 步已执行：watchdog 修复（2026-11-24）

### 改动

- `src/dispatcher/watchdog.ts`：stale 回收按链版本分流。adopted V2 链走
  `blockTask('stale-reclaim: heartbeat expired; host activity is unknown')`，
  legacy 链保持 `failTask`（行为不变）。
- 原因（实测）：对 V2 链调用 `failTask` 会抛
  `projection: adopted V2 runtime tasks cannot return to task/failed`，
  而 `Dispatcher.tick` 的 `try/catch` 会吞掉异常并**结束整轮调度**——
  不只是这张卡，本轮所有任务都不再被派发。
- V2 的 stale 语义是“宿主活动无法确认”，不是需求侧障碍，因此落 `task/blocked`
  并自动生成 `blockEpoch`，由人工 disposition 决定 continue 或 abandon。

### 回归测试

新增 `tests/dispatcher/watchdog.test.ts`：
「blocks a stale adopted-V2 task instead of throwing task/failed at projection」。

断言：`tick` 正常 resolve、任务变 `blocked`、**没有** `task/failed` 事件、
`task/blocked` 带合法 `blockEpoch.reasonDigest`。

### 反证（证明测试有效）

临时回滚 `watchdog.ts` 后重跑，该用例失败：

```
× blocks a stale adopted-V2 task instead of throwing task/failed at projection
  → promise rejected "Error: projection: adopted V2 runtime tas…" instead of resolving
```

恢复修复后通过。

### 验证证据

| 命令 | 结果 | 退出码 |
|---|---|---|
| `tsc -p tsconfig.json --noEmit` | 无输出 | 0 |
| `tsc -p tsconfig.build.json` | 无输出 | 0 |
| `node scripts/build-client.mjs` | `build:client -> lib/client.js` | 0 |
| `git diff --check` | 无输出 | 0 |
| watchdog + dispatcher + reconcile + runtime 6 文件 | `66 passed` | 0 |
| 12 个 V2 核心回归 + e2e | `363 passed, 1 failed` | 1 |

唯一失败是 `full-chain.test.ts` 的 v1 legacy 用例（超时），基线 HEAD 同样失败，
与本次改动无关。

OCR 三文件 SHA-256 与基线一致，未受影响。

## 10. 第 2 步已执行：路 A（legacy 链冻结，不派发）

### 先说结论修正

第 1 节曾按交接文档估计“需要 1 个 projection 只读分支”。**实测后修正：不需要。**

`projection.ts:486` 当前就把缺版本的 `chain/created` 归一为
`executionContractVersion: null` 且不抛错。用生产存储实测，18 条 legacy 链
**现在就能全部加载**（`CHAINS 20 / LEGACY_CHAINS 18`）。所以“能加载、能看”
是既有行为，零代码。

### 实际改动（3 处，共 3 行有效逻辑）

| 文件 | 改动 | 行数 |
|---|---|---|
| `src/dispatcher/dispatcher.ts` | `todo/ready` 分支：非 V2 链 `continue`，不派发 | 1 |
| 同上 | `failed` 重派分支：仅 V2 链重派 | 1 |
| 同上 | `failed` 熔断分支：仅 V2 链写 `gave_up` | 1 |

**没有新增状态、没有新增事件类型、没有新增 projection 分支、没有新增依赖。**

### 为什么不需要 `ChainStatus.archived`

`ChainStatus` 当前只有
`planning/executing/awaiting-human-acceptance/awaiting-merge-confirm/blocked/completed/aborted`。
新增 `archived` 会牵动 projection 状态机、客户端全部链状态映射、以及所有
`status === 'executing'` 判断——这是真正的胶水陷阱。而“不派发”已由上面
3 行达成，不需要新状态。

### 回归测试

新增/改写 3 条：

1. `dispatcher.test.ts`：**never dispatches a task that belongs to a non-V2 (legacy) chain**
   —— 断言 legacy `todo` 卡两次 tick 后仍 `todo`、`dispatched === []`、链仍可读。
2. `dispatcher.test.ts`：**leaves a legacy failed card as history instead of re-dispatching it**
   —— 断言 legacy `failed` 不重派、不写 `task/blocked`。
3. `watchdog.test.ts`：**does not re-dispatch or circuit-break a stale legacy card**。

反证：改动前第 1 条失败（`expected [ 't_…', 't_…' ] to deeply equal []`），改动后通过。

### 验证证据

| 命令 | 结果 | 退出码 |
|---|---|---|
| `tsc -p tsconfig.json --noEmit` | 无输出 | 0 |
| `tsc -p tsconfig.build.json` | 无输出 | 0 |
| `node scripts/build-client.mjs` | `lib/client.js (487414 bytes)` | 0 |
| `git diff --check` | 无输出 | 0 |
| 14 个定向文件（含 V2 核心回归 + dispatcher/watchdog） | **386 passed** | 0 |

OCR 三文件 SHA-256 未变。

## 14. V2 blocked UI 死按钮 + stale-reclaim proof 修复

### 现象

W2 卡因 `stale-reclaim: heartbeat expired; host activity is unknown` 被 block 后，
UI 的「继续修」与「放弃重建」都返回 `condition-unverified`。

### 根因

1. `buildRuntimeView` 对所有 blocked 卡都返回四个 disposition，
   但 adopted V2 链只实现了 `continue`。
2. `applyBlockedDispositionFromBoard` 对所有 `continue` 都跑 `recheckOcrBlock`，
   而 stale-reclaim 不是 OCR 阻塞。
3. `abandon` 服务端没有 condition adapter，UI 却提供按钮。

### 修复

- `src/dispatcher/runtime-view.ts`
  - V2 adopted blocked 卡只返回 `continue`。
  - legacy blocked 卡继续返回四项，历史行为不变。
- `src/domain/runtime-execution.ts`
  - 新增 `RuntimeStaleReclaimCondition`。
  - `RuntimeBlockedDispositionControl.condition` 支持 OCR 与 stale-reclaim 两种类型。
- `src/domain/runtime-stale-condition.ts`
  - 新增只读持久化 proof 校验：block seq、reason digest、settled attempt、block epoch identity 必须一致。
- `src/services/runtime-control.ts`
  - `continue` 按 block reason 分流：
    - `stale-reclaim:*` → `runtime-stale-reclaimed` proof
    - 其他 → 原 OCR proof
- `src/domain/projection.ts` / `src/domain/kanban-service.ts`
  - 两类 condition 都按各自 validator 验证，类型收窄，不放宽未知 condition。

没有做：

- 没实现 V2 `abandon`；未实现前 UI 不再显示该死按钮。
- 没让旧会话继续写。
- 没绕过 ToolGuard。

### 验证

新增/更新测试：

- `tests/dispatcher/runtime-view.test.ts`
  - V2 blocked → only `continue`
  - legacy blocked → four options
- `tests/services/runtime-control.test.ts`
  - stale-reclaim block 用 runtime proof 成功 continue，并写入
    `condition.kind = 'runtime-stale-reclaimed'`

| 命令 | 结果 | 退出码 |
|---|---|---|
| `tsc -p tsconfig.json --noEmit` | 无输出 | 0 |
| `tsc -p tsconfig.build.json` | 无输出 | 0 |
| `build-client.mjs` | `lib/client.js (489507 bytes)` | 0 |
| `git diff --check` | 无输出 | 0 |
| runtime-control + runtime-view + OCR + projection + preflight + redteam | **103 passed** | 0 |
| client workflow/board/timeline | **91 passed** | 0 |

OCR 三文件 SHA-256 未变。

## 13. W2 旧会话护栏误报修复

### 现象

用户反馈：W2 任务 `t_5_mwuiuedm` 的旧会话里，连 `run_code({ code: 'return 1;' })`
都被：

```text
contract-v2-w2-publication-blocked: accepted source reader and durable publication checkpoint writer are unavailable
```

拦截。该文案把「runtime attempt 已失效」误报成「publication 能力不可用」，导致无法判断真实恢复路径。

### 根因

- 该任务 attempt 在 `2196/2197` 已 `runtime/attempt-ended(closeout-missing)` + `runtime/interrupted`。
- `buildCompletedRoleSessionGuard` 的 W2 发布分支只看 `task.status === 'running'` 与
  `trustedPublication`，没有处理 `task.status === 'interrupted'`。
- 所以在旧会话里所有写/执行工具都落入同一 publication capability 错误文案。

### 修复

`src/roles/toolsets.ts`：

- 对 V2 W2/W3 且 `task.status === 'interrupted'` 的会话，写与执行工具直接返回：
  `当前任务 <id> 已处于 runtime interrupted；写与执行工具已冻结，请走任务级恢复或重新派发后继续。`
- 只读工具与 `kanban_comment` 保持可用。
- 另加一项 running 但无 live attempt 的防御：只在存在 attempt 历史且不再
  reserved/active 时冻结，避免误伤没有 runtime 历史的 guard 测试夹具。

没有解除 guard、没有允许旧会话继续发布、没有放行任意 `wiki_write`。

### 验证

新增 `tests/redteam/role-boundary-hardening.test.ts`：
「interrupted V2 W session reports stale runtime instead of a fake publication capability error」。

- 修复前：`accepted source reader ... unavailable`
- 修复后：`runtime interrupted ... 任务级恢复或重新派发`

| 命令 | 结果 | 退出码 |
|---|---|---|
| `tsc -p tsconfig.json --noEmit` | 无输出 | 0 |
| `tsc -p tsconfig.build.json` | 无输出 | 0 |
| `build-client.mjs` | `lib/client.js (487414 bytes)` | 0 |
| `git diff --check` | 无输出 | 0 |
| redteam + publication + composition + toolsets + wiki tools + runtime resume | **239 passed** | 0 |

OCR 三文件 SHA-256 未变。

## 12. W2 发布回执卡住：补充修复与语义澄清

### 用户补充问题的答复

1. **页面 URL 不是模型自造。** `contract_publish` 只收 `content`，不收
   `pagePath/title`。页面路径由
   `src/domain/delivery-contract.ts:642` 的 `versionedPublicationPagePath`
   按 `pagePrefix + repoSlug + chainId + taskId + contentDigest` 生成。
2. **正文里的「已采纳结构化计划（系统快照）」是 JSON，不是 OpenSpec→Wiki 转换器输出。**
   `src/services/contract-publication.ts:615` 会追加
   `JSON.stringify(plan.body, null, 2)`，并带 `plan.ref/digest`。这是测试明确锁定的设计行为
   （`tests/services/contract-publication-production.test.ts:269`）。
3. **W2 做的是“发布当前计划 + 取得系统回执”**，不是把 openspec.md 逐段转成 wiki。
   页面 = W2 commentary + 系统追加的结构化 contract plan JSON；回执三要素由系统生成。

### 生产卡住事实

- `ch_1_mwuiceks / t_5_mwuiuedm` 的 checkpoint：
  - `2106 requested`
  - `2107 written`：`result.complete=true`，path/digest 绑定
  - `2108 uncertain`：`result.complete=false`
- 没有 `contract/publication-recorded`，所以 descriptor 的 publication 仍为 null。
- 之后 attempt 以 `closeout-missing` interrupted，ToolGuard 报表述为
  `accepted source reader and durable publication checkpoint writer are unavailable`。

### 根因

retry 时 W2 通常只带原始 notes，而系统已经在首次写入时追加了结构化计划快照；
旧逻辑把“retry content 不等于当前 pending request”一律判成
`a different W2 publication is already pending`，即使历史里已有同一 requestId 的
`written` durable receipt，且页面仍存在、digest 仍匹配。

### 修复

`src/services/contract-publication.ts`：

- 对同一 `taskId + phase=w2` 的 other pending，先查历史 checkpoint。
- 若同一 requestId 曾达到 `written`，其 result 满足
  `complete=true && path===pagePath && sha256===contentDigest`，
  且当前 `writer.read(pagePath)` 返回的 rawMd 的 sha256 等于该 digest，
  则基于该 durable receipt 追加 `verified` 与 `publication-recorded`。
- 不重写页面，不接受模型自造 receipt，不忽略页面内容变化。
- 若页面不存在或 digest 不匹配，仍保持 fail-closed。

### 验证

新增两条测试：

1. `recovers a durable written receipt after an uncertain readback without a second write`
2. `recovers an uncertain W2 page when retry supplies only the original notes`

反证：第 2 条修复前报
`contract-v2 publication blocked: a different W2 publication is already pending`，
修复后通过，且 `writes` 仍为 1。

| 命令 | 结果 | 退出码 |
|---|---|---|
| `tsc -p tsconfig.json --noEmit` | 无输出 | 0 |
| `tsc -p tsconfig.build.json` | 无输出 | 0 |
| `node scripts/build-client.mjs` | `lib/client.js (487414 bytes)` | 0 |
| `git diff --check` | 无输出 | 0 |
| publication + composition + toolsets + wiki tools + preflight + HTTP | **304 passed** | 0 |

OCR 三文件 SHA-256 未变。

### 一处未做，原因如实记录

`v-orchestrator.ts` 的 `wakeVInner` 也有一条 legacy 路径（会给 V 发 blocked-review
followup）。我在副本里实测加短路后，`v-orchestrator.test.ts` **48/107 失败**，
其中 32 条集中在「VOrchestrator (R20 v2 phase sequence)」——这些测试**用 legacy
链做 fixture 来验证 V 编排逻辑**。

因此这一处没有改，已完全回滚（`git diff src/dispatcher/v-orchestrator.ts` 为空）。

**影响**：那 2 条仍 `executing` 的 legacy 链（`ch_1_mvt6kobf`、`ch_1_mvuksyb9`）
上若有 blocked 任务，V 仍可能收到一次 blocked-review followup。这是**只读提示**，
不建卡、不改状态、不派发任务。若你要彻底停掉，需要先把那些测试的 fixture 从
legacy 链换成 V2 链——这是一次独立的测试改造，不应混在本步里。

## 11. 补充修复：晚到 pre-step 撞 settled attempt（最低风险）

### 证据

用户指定 session `kbn-t_4_mwuiqz5c`（P 卡）：

- 事件位置：`ch_1_mwuiceks / t_4_mwuiqz5c`。
- 该 session 只记录 **23 次** `runtime/tool-used`：
  `descriptor ×1`、`glob ×3`、`read ×15`、`kanban_complete ×4`。
- **远未到 50**（同参数同工具、每工具、runtime 每轮都远未到上限）。
- 真正错误不是预算：`runtime attempt is no longer reserved` 的抛点是
  `src/domain/kanban-service.ts:4367`，条件是同一 attempt 已经 `settled`。

### 根因与修复

工具预算触发 `runtime/attempt-ended + runtime/interrupted` 后，attempt 已 settled；
同一 Host session 的 late turn 再进入 `agent/pre-step`，
`runner-setup.ts` 仍无条件调用 `activateRuntimeAttempt`，于是 domain 报
`no longer reserved`。

**不改预算、不改测试桩、不放宽 settled 防护复活 attempt。** 只在
`activateRuntimeAttempt` 内对“当前仍是同一 round/attempt 且状态 settled”的
late pre-step 做幂等 no-op：

```
if (attempt.status === 'settled') return null;
```

`currentByTarget` 仍必须匹配同一 round/attempt；若 attempt 已换成别的，原
`activation is stale` 仍 fail-closed。因此不会复活旧 attempt，也不会接受跨 attempt 晚到事件。

### 反证与验证

新增 `tests/dispatcher/runtime-resume-production.test.ts`：
「accepts a late pre-step after the attempt was settled without reactivating it」。

- 修复前：`runtime attempt is no longer reserved`，1 failed。
- 修复后：8/8 passed；`runtime/attempt-started` 仍为 0，attempt 仍 `settled`。

| 命令 | 结果 | 退出码 |
|---|---|---|
| `tsc -p tsconfig.json --noEmit` | 无输出 | 0 |
| `tsc -p tsconfig.build.json` | 无输出 | 0 |
| `node scripts/build-client.mjs` | `lib/client.js (487414 bytes)` | 0 |
| `git diff --check` | 无输出 | 0 |
| 8 个 runtime/dispatcher 文件 | **92 passed** | 0 |

OCR 三文件 SHA-256 未变。
