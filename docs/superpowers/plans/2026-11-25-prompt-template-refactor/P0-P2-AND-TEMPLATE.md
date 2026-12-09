# 提示词模板 P0–P2 细化 + 目标模板

> 本文是 `docs/superpowers/plans/2026-11-24-v2-tool-contract-resilience/IMPLEMENTATION.md` §10 的**支撑材料，不是新版本计划**。执行顺序、门禁与范围以 §10 为准。
> 日期：2026-11-25
> 基线：`main` @ `85b713b` + 当前 86 项工作树改动。
> 证据来源：`tests/fixtures/prompt-attention-baseline.json`（21 格指标）+ 用 `contract-prompt-fixture` 渲染的 P/D 样本 + 用生产事件渲染的真实 W2 续跑提示词（`ch_1_mwuiceks`）。
> 本文只做方案与模板，不改代码。

## 0. 先看真实基线：一条 W2 续跑提示词

用生产事件只读重放，渲染 `ch_1_mwuiceks` 的 W2 续跑提示词，实测：

| 指标 | 实测 |
|---|---|
| 总字符 | **8,508** |
| 行数 | 75 |
| `## 本轮任务` 出现次数 | **2** |
| `## 依据与边界` 出现次数 | **2** |
| `## 交付与受阻处理` 出现次数 | **2** |
| V 写的 body 字符 | **5,181（占 61%）** |
| `sourceField=` 出现次数 | **15** |
| `MATRIX_NAVIGATION_CUES` 出现次数 | 2 |
| 交付合同 | **两套冲突**：body 写 `required=[goal, increment]`，系统追加 `required=[page_path, kb_url, publication]` |
| 恢复事实 | `recovery.status=unknown`，**没有显示真实 stop `closeout-missing`** |

这不是理论问题，是当前生产链正在发生的事实。

## 1. P0：先让提示词"说真话"（正确性/一致性）

### P0-1 V 把自己的交付合同写进 worker body

**现状**
- 真实 P/PT/W2 三张卡的 body 都写着：`delivery keys required=[goal, increment]`。
- 实际角色合同：
  - P：`artifacts_path, checklist_contract, execution_plan, pt_risk, pt_decision`
  - PT：`review_evidence` + `artifacts_path`/`reviewPage`
  - W2：`page_path, kb_url, publication`
- worker prompt 外层又追加正确合同，模型同屏看到两套互斥的 required。

**根因**
- V prompt 的 `worker-body-contract` 要求 body 含「交付与受阻处理」段（`v-orchestrator.ts:418-420`）。
- V 只有自己的 view（delivery = `goal/increment`），没有 worker descriptor，于是复制自己的交付段。

**修法**
- V body 契约改为：**只写目标、范围、约束、验收引用；不写交付键、不写 delivery rules、不复制 V 自己的交付段。**
- 渲染层加防御：注入 `task.body` 前，剥离 body 中的「交付与受阻处理」段（兼容旧卡）。

**验收**
- 任一角色渲染结果中，`delivery keys` 只出现一次，且等于该角色的 `describeRoleDelivery().schema.required`。
- body 中不出现 `goal, increment`（除 V 自己的 prompt）。

**影响面**：`src/dispatcher/v-orchestrator.ts`、`src/dispatcher/contract-context.ts`、`tests/roles/*`。

### P0-2 同名标题碰撞

**现状**
- body 自带 `## 本轮任务`、`## 依据与边界`、`## 交付与受阻处理`（V 按契约写），系统又用同名 `##` 包一层。
- 真实 W2 续跑提示词中，三个标题各出现 2 次。模型无法判断哪段是权威。

**修法**
- body 统一降级：渲染时把 body 内 `##` 降为 `####`，并放进 `### 任务正文（V 撰写）` 下。
- 或 V body 改用 `###`/纯文本，不再复用系统标题。

**验收**：渲染结果中每个 `##` 标题只出现一次；body 内最高级别为 `####`。

**影响面**：`contract-context.ts` 的 `taskDetails` 渲染。

### P0-3 内部标识泄漏进模型正文

**现状**
- 真实 W2 提示词出现 `MATRIX_NAVIGATION_CUES.w2.resume`、`sourceField=RoleContractView.recovery.status` 等内部符号（共 15 处）。
- D 样本中 `sourceRefs/sourceField` 元数据约 400 字符，占动态 prompt 约 9%。

**根因**：`prompt-focus.ts:202-204` 与 `:311-319` 把测试锚点和 provenance 直接拼进模型可见文本。

**修法**
- 正文只保留人类可读来源（如 `来源：Task.title`）。
- `MATRIX_NAVIGATION_CUES.*`、`RoleContractView.*`、`sourceField=` 移到独立 `provenance` 字段，不渲染。
- 指标脚本改读 sidecar 字段，不靠正文里的锚点。

**验收**：prompt 正文不出现 `MATRIX_NAVIGATION_CUES`、`sourceField=`、`RoleContractView.`。

### P0-4 续跑看不到真实中断原因

**现状**
- W2 任务状态是 `interrupted`，事件 2197 有 `closeout-missing / session-protocol`。
- 真实续跑提示词却写：`recovery.status=unknown; checkpoint=unknown; ...`，没有 stop 原因。

**根因**：`resolveRecoveryFacts` 只有在存在 `continueReceipt` 时才读取 interruption（`contract-view.ts:422-435`）。首次续跑尚无 receipt → `runtimeInterruption=null`。

**修法**：`task.status === 'interrupted'` 时，直接读该 target 的最新 `runtime/interrupted`，渲染 `code/category/detail/event seq`，不依赖 continuation receipt。

**验收**：W2 续跑提示词出现 `stop=closeout-missing; category=session-protocol; event=2197`。

### P0-5 "键名见下方 schema" 悬空

**现状**：`describeDeliveryMount` 写「键名见下方 schema」，但下方没有 schema（`contract-context.ts:22-24`）。

**修法**：改为「schema 以 `kanban_completion_descriptor` 为准」，或打印 compact schema。

**验收**：prompt 中不再出现「见下方 schema」。

### P0-6 不可复制的 shape example 没有下一步

**现状**：P/D/W2 首卡常出现 `analysis-required (not copyable as delivery)`，只列 missingFields，不说怎么拿骨架。

**修法**：`_copyable === false` 时追加一行：`先调用 kanban_completion_descriptor 取 skeleton；不要自行发明键。`

**验收**：每个不可复制 example 后都有明确下一步。

### P0-7 delivery rule ID 无解释

**现状**：`delivery rules: plan-coverage, git-commit-real, method-evidence`，模型只知道 ID，不知道含义。

**修法**：ID 后加 ≤8 字 gloss（如 `plan-coverage（每个 target 被任务覆盖）`），或明确「规则文本见预检错误」。

**验收**：每个 rule ID 有可读解释。

### P0 阶段总结

P0 不新增任何概念，只修**自相矛盾、重复标题、内部泄漏、恢复失真、悬空引用**。做完后，一条提示词里只有一套事实、一套合同、一个 stop 原因。预计真实 W2 续跑从 8,508 字符降到 6k 左右，且模型不再看到两套 required。

## 2. P1：再去重降本（不改变语义）

### P1-1 V body 重复系统事实（最大单项）

**现状**：W2 body 5,181 字符，含完整规格、policy、plan、bindings；系统外层又重算同样事实。body 占续跑提示词的 **61%**。`resume` 砍掉的外层「依据/引用」被 body 原样带回来，续跑瘦身失效。

**修法**
- V body 只保留：目标、范围、关键约束、验收引用（`story-*`/`tasks.md` 指针）。
- 规格/policy/plan/checklist 由系统 `依据` 段统一渲染，body 不再复制。
- 目标 body ≤ 1,000 字符。

**验收**：真实 W2 续跑提示词 ≤ 5k 字符；`factCoverage` 仍 12/12；body 中不出现 `policy:`/`activePlan=`/`生效策略` 全文。

### P1-2 required=declared 重复

P 的 required 与 declared 完全相同，打印两次。**修法**：相同则只印 required。

### P1-3 稳定规则/心跳每卡重复

- P 的 OpenSpec 块 1,276 字符，占动态 prompt 22–26%。
- D 的包拆分 249 + 心跳 158。

**修法**：先确认 system prompt 是否被宿主缓存；可缓存则迁移到 persona，不可缓存则只保留 pointer（如「OpenSpec 规则见 persona/skill」）。**不要只是搬家**。

### P1-4 边界单行超长

D 的 `边界` 一行约 600 字符，多个 `;` 拼接。**修法**：拆成多行 `- branch=…`、`- worktreeDir=…`。

### P1-5 D anchor 与 bindings 潜在双份

代码有去重，但只在值完全相等时生效（`prompt-focus.ts:140-146`）；值不一致会双份。**修法**：统一来源，anchor 只印 `repoDir/baseSha`，branch/worktree 由 bindings 单点提供。

### P1 阶段总结

P1 的目标是**把重复的事实收回一个源**。最大的收益不是删稳定规则，而是砍 body 的 5k 字重复；这一步做完，提示词长度和事实冲突都会明显下降。

## 3. P2：最后加语义（地址契约 + 恢复阶梯）

### P2-1 `reportTo / reportContract` 折进 bindings

不新增段落、不新增 LineKind、不改 required schema。

```text
绑定：
- reportTo=phase:d
- reportContract=required=[commit_hash, branch, worktree_dir, tdd]; optional=[changed_files|no_code_change, push, delegation, package_assessment]
```

- `reportTo` 由 phase 顺序派生（P→PT/W2，PT→W2，W2→D，D→DT/W3，DT→W3，W3→human）。
- `reportContract` 由消费角色的 descriptor required 派生，只读展示。
- 价值：V 失败时人/CLI 能按同一地址补建下一卡；worker 知道交付给谁。
- 成本：2 条 binding + 1 个派生函数；**不动事件、不动工具、不动 21 格矩阵**。

### P2-2 `recovery tier / survives / lost` 折进 recovery

```text
本次恢复：
- tier=continue
- stop=closeout-missing; category=session-protocol; event=2197
- checkpoint=publication:written path=... sha256=...
- survives=policy/plan/checklist/publication receipt
- lost=上一轮会话上下文；未持久化的工作区改动不可假定存在
- next=核对 durable receipt；命中则记 verified，不重写页面
```

- tier 从既有事实派生：`live / continue / disposition / terminal`。
- `survives/lost` 是静态映射，不新增状态机。
- 价值：用户和 worker 都知道"这一层能救什么、不能救什么"，不再假装 resume。
- 成本：1 行渲染 + 1 个派生函数；`runtime-view` 可复用同源。

### P2-3 工具层审计

工具层 6.2–8.1k 字符，比动态模板（3.6–5.9k）还大。**修法**：统计每个工具 description 字符数与重复度，把已在 prompt/persona 的规则从工具描述中删掉。这是最大的 token 杠杆，但属于独立任务。

### P2 阶段总结

P2 只加两条"语义行"，都折进现有 `bindings`/`recovery`。**不要新增 `LineKind`**：7 角色 × 3 场景 = 21 格，新增一种就要重冻 21 格基线 + 改 invariant 测试，收益不匹配。

## 4. 目标模板（P0–P2 后）

```text
[system]
personas/persona-<role>.md            # 角色卡，稳定

[user]
## 本轮任务
- identity: role=w2; phase=w2; chainId=...; taskId=...; scenario=续跑
### 焦点
- 目标：<Task.title>
- 状态：Task.status=interrupted; stop=closeout-missing; issues open=0
- 下一步：<一个动作>
### 任务正文（V 撰写；只含目标/范围/约束）
#### <body 标题降级>
<body，≤1k 字符；不含交付键/规格/policy/plan 全文>

## 依据与边界
- 上游：task:<parent>（只引用；需要时读原始 handoff）
- 依据：policy=<id@rev:digest>; plan=<id@rev:digest>; checklist=<artifactsPath>
- 绑定：reportTo=phase:d; reportContract=[...]; pagePath=...
- 当前问题：<仅 open/unknown>
- 修订：<active/pending>

## 交付合同
- 挂载：handoff.metadata 顶层
- required=[page_path, kb_url, publication]
- skeleton: {...}
- rules: publication-receipt-matches（回执必须与页面一致）
- 条件路由：<仅命中时生效>

## 恢复（仅续跑）
- tier=continue; stop=...; checkpoint=...
- survives=...
- lost=...
```

与现状的关键差异：

| 现状 | 目标 |
|---|---|
| body 含同名的三个 `##` | body 降级，系统标题唯一 |
| body 含 `goal/increment` | body 不含交付键 |
| body 5,181 字符 | body ≤1,000 |
| `sourceField=` 15 处 | 0 |
| recovery 全 unknown | 真实 stop + checkpoint |
| 无 reportTo | `reportTo=phase:d` |
| 两套 required | 一套 required |

## 5. 基于真实未完成链的模拟实例（W2 续跑）

链：`ch_1_mwuiceks`（简知企微管家优化V1.3，V2，policy 50，P/PT done，W2 interrupted，链 blocked）。
任务：W2（`w/kb`），stop=`closeout-missing`，发布检查点 requested(2106)/written(2107, complete=true)/uncertain(2108)。

```text
## 本轮任务
- identity: role=w2; phase=w2; chainId=ch_1_mwuiceks; taskId=<W2_TASK>; scenario=续跑

### 焦点
- 目标：W2 阶段 — 发布当前采纳计划（简知企微管家优化V1.3）
- 状态：Task.status=interrupted; stop=closeout-missing; category=session-protocol; issues open=0
- 下一步：先核对持久化发布回执；命中则记 verified，不重写页面

### 任务正文（V 撰写）
#### 发布范围
把已采纳计划发布为 KB 页面。内容以 plan.items / artifactRefs + 生效策略为准；页面路径、kb_url、内容 digest 由 contract_publish 回执生成，模型不得自造。

#### 输入
- P handoff：artifacts_path=/Users/jc/Documents/work/workspace/dsh-dashboard-copy/openspec/changes/optimize-wecom-butler-v13
- 计划：plan-<P_TASK>@1:21db1a69eee80d7e7d87e6e883fb74d1f1977efd4ad21fdb54bdf53abdbcdb28
- 策略：c5464b4a-44b3-4384-b03f-d5b5fe45c411@1:3c783a3115033a0da423ec0fae33fe41e6fe9ac2ae17d3fe4a81f01b02651785
- 7 个 story 的验收与任务映射见 tasks.md；不要在本卡重复全文

## 依据与边界
- 上游：task:<P_TASK>（P/openspec done；handoff-origin=agent-reported，V 未独立校验）
- 依据：policy=c5464b4a-44b3-4384-b03f-d5b5fe45c411@1:3c78…; plan=plan-<P_TASK>@1:21db…; checklist=checklistContractVersion=1
- 绑定：reportTo=phase:d; reportContract=required=[commit_hash, branch, worktree_dir, tdd]; optional=[changed_files|no_code_change, push, delegation, package_assessment]; pagePath=projects/dsh-dashboard-copy/ch_1_mwuiceks/<W2_TASK>_<CONTENT_DIGEST>.md
- 当前问题：无
- 修订：无

## 交付合同
- 挂载：handoff.metadata 顶层
- required=[page_path, kb_url, publication]
- skeleton:
  {
    "page_path": "projects/dsh-dashboard-copy/ch_1_mwuiceks/<W2_TASK>_<CONTENT_DIGEST>.md",
    "kb_url": "<contract_publish 回执>",
    "publication": {
      "sourceRefs": [{"id":"plan-<P_TASK>","revision":1,"digest":"21db…"}],
      "contentDigest": "<回执>",
      "resultRef": {"path":"<回执>","sha256":"<回执>","mediaType":"application/json","complete":true}
    }
  }
- rules: publication-receipt-matches（页面 sha256 必须等于 contentDigest）
- 条件路由：missing-binding / stale-target 仅在命中时生效；不猜值

## 恢复（仅续跑）
- tier=continue
- stop=closeout-missing; category=session-protocol; event=2197
- checkpoint=publication:requested(2106) → written(2107, complete=true, path/digest 绑定) → uncertain(2108, complete=false)
- survives=policy/plan/checklist/publication written receipt；已写入页面（若 sha256 仍匹配）
- lost=上一轮会话上下文；未持久化的模型推理不可恢复
- next=读取页面，sha256 与 contentDigest 比对：
  - 匹配：追加 verified + publication-recorded，不重写页面
  - 不匹配：fail-closed，保留 blocked/uncertain，请人工处置
```

这版实例的要点：

1. **只有一套交付合同**：`page_path, kb_url, publication`。
2. **body 只讲范围与输入**，不再重复规格/policy/plan 全文。
3. **恢复段直接给 stop 与 checkpoint**，不是 `unknown`。
4. **reportTo 指向 D**，W2 交付给谁一目了然。
5. **不可复制字段明确写"回执生成"**，不给模型猜 pagePath/digest 的空间。

## 6. 实施顺序与验收

| 阶段 | 动作 | 验收 |
|---|---|---|
| P0 | 修 body 合同冲突、标题碰撞、内部标识、中断原因、悬空 schema、shape 指路、rule gloss | 渲染快照：单套 required、单组标题、0 内部标识、真实 stop |
| P1 | 砍 body 重复、required/declared 合并、边界拆行、稳定规则评估迁移 | W2 续跑 ≤5k 字符；factCoverage 12/12 |
| P2 | 折入 reportTo/reportContract、recovery tier/survives/lost | 21 格矩阵不变；runtime-view 同源；无新事件/状态 |
| 独立 | 工具层描述审计 | 工具层字符数下降，能力不变 |

## 7. 一句话

当前模板的核心问题不是"长"，是**同一件事被写了两遍，而且两遍互相矛盾**：V 的 body 写一套合同，系统又追加另一套；body 写 `scenario=initial`，外层写"续跑"；body 写 full policy/plan，外层再写一遍。P0 先消除矛盾，P1 再消除重复，P2 才加地址与恢复语义。顺序不能反。
