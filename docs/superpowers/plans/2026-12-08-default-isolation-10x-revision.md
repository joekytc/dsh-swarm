# 默认/隔离模式 V2-only 10x 顶层设计修订草案

> 状态：核心方向已确认，待最终确认 Phase 0 与目录约束。确认前不修改默认/隔离源码、不构建、不改生产事件。
>
> 基线计划：`docs/superpowers/plans/2026-12-04-d-branch-binding-without-worktree.md`
>
> 目标：把本次 W3 故障链沉淀出的约束，提升为严格 V2-only、默认模式与隔离模式共享的“交付事实协议”，让任务卡完成流转不再依赖页面正文、模型自报、历史目录形状或进程时序。

**顶层边界：** 所有正式执行、恢复、发布、集成和完成路径只接受 execution-contract-v2。这里的“旧链”严格指 `executionContractVersion !== 2` 的 legacy 链，不把 V2 链称为 old chain。Legacy 链不迁移、不兼容、不进入运行路径。历史 V2 记录缺少后续字段时，只能通过显式的 V2 规范化事实补齐，不得形成永久双分支适配器。

**已确认决策：**

1. Legacy 链仅在历史界面只读展示，所有恢复、继续、发布、集成和完成动作隐藏。
2. 隔离模式执行分支由系统生成：`dsh-swarm/<chainId>/<taskId>`。
3. 隔离目录使用已确认路径 `<approvedRepo>/.worktrees/<workspace>-<name>`；`.worktrees/` 必须是 Git 忽略目录。
4. 隔离落位只允许 `--ff-only`；不能 fast-forward 时停止并保留现场，不自动生成 merge commit。
5. `featurePushRequired=false` 只做本地落位；`true` 时推送 targetBranch。executionBranch 永不自动 push。
6. 实施顺序：V2 事实协议与全链 preflight → 恢复/完成流转 → 默认模式 → 隔离模式。
7. 真实 V2 链、跨进程并发、重启回放、故障注入和完整闭环均为强制验收门。

## 1. 本次踩坑与可复用教训

| 故障 | 表象 | 根因 | 必须固化的设计规则 |
|---|---|---|---|
| 分支不匹配 | W3 改正文无效 | 页面正文不是权威，handoff branch 与 policy target 语义混用 | 每个事实只有一个 owner；正文永远不能修复结构化事实 |
| 执行目录不匹配 | 历史 V2 记录缺少 executionMode 后被当成 checkout | 可选字段缺省被解释成新语义 | V2 新链必须完整；历史 V2 数据通过一次性规范化迁移，不建立永久兼容路径 |
| 未跟踪文件阻塞 | worktree 被判 dirty | “工作区干净”与“交付 commit 干净”混为一谈 | 交付 commit 的 tracked tree 与工作区现场分层核验 |
| 返工 changed_files 错误 | 2 文件被算成 6 文件 | 用批准基线计算返工增量 | diff base 必须来自持久 delivery anchor，不从 target 分支反推 |
| 插件启动失败 | duplicate reservation 让 projection 崩溃 | 跨进程共享 JSONL 无锁；历史异常事件不可回放 | 写入临界区必须跨进程原子；历史重放必须可恢复 |
| W3 可对话但不能继续 | session 与 runtime recovery 两条状态机割裂 | “对话可发送”与“任务可续跑”没有统一恢复判定 | session、attempt、round、task、publication 必须是同一状态图 |
| 连续 closeout-missing | 模型说明问题后 idle | 没有“已形成正式 blocker”持久事实 | blocker 必须结构化落库并可由恢复入口直接消费 |
| 错误逐层暴露 | 每修一层才看到下一层 | publication preflight 分散在校验链中 | 必须有离线全链 preflight，一次返回全部可修复项 |
| source reader/writer unavailable | 模型无法自查，重复失败 | 工具能力与 runtime attempt 生命周期耦合 | 读能力与写能力分别授权；失败必须带 owner 和恢复动作 |

## 2. 顶层设计升级

### 2.1 从“字段校验”升级为“交付事实协议”

不再允许各入口分别解释 branch、directory、commit、changed_files。定义唯一 `DeliverySnapshot`，由系统从 policy、runtime anchor、Git 和 handoff 一次性派生：

```ts
interface DeliverySnapshot {
  chainId: string;
  taskId: string;
  mode: 'checkout' | 'in-repo-worktree';
  repoDir: string;
  executionDir: string;
  commonGitDir: string;
  targetBranch: string;
  executionBranch: string;
  anchorBaseSha: string;
  deliveryCommit: string;
  changedFiles: string[];
  trackedClean: boolean;
  headExact: boolean;
  changeSetExact: boolean;
}
```

规则：

1. `targetBranch` owner = approved policy。
2. `executionDir`、`executionBranch`、`anchorBaseSha` owner = runtime anchor。
3. `deliveryCommit`、`changedFiles` owner = D handoff，但必须与 Git 精确对账。
4. Git 是可观察事实，不是第二套业务权威。
5. 页面正文、模型自报、prompt 只允许引用 snapshot，不得覆盖 snapshot。

### 2.2 从“单点 gate”升级为“全链 preflight”

新增唯一 preflight：

```ts
evaluateDeliveryReadiness(input): {
  ready: boolean;
  snapshot: DeliverySnapshot | null;
  findings: Array<{
    code: string;
    owner: 'planning' | 'runtime' | 'delivery' | 'integration' | 'host';
    severity: 'blocking' | 'warning';
    facts: Record<string, unknown>;
    repair: string;
    retryable: boolean;
  }>;
}
```

验收要求：一次调用返回全部 blocking findings，不再逐层暴露。W3、DT、integration、recovery 共用同一实现。

### 2.3 从“模式分支”升级为“同一状态机 + 策略”

默认与隔离只允许在动作策略上不同，不允许拥有不同状态机：

| 阶段 | 默认 checkout | 隔离 in-repo-worktree |
|---|---|---|
| bind | 绑定仓库根 | 绑定 `.worktrees/<workspace>-<name>` |
| execute | 在 targetBranch commit | 在 executionBranch commit |
| review | 核验同一 snapshot | 核验同一 snapshot |
| integrate | 确认 target 含 commit | 本地落位后确认 target 含 commit |
| publish | 同一 publication receipt | 同一 publication receipt |
| complete | 同一完成条件 | 同一完成条件 |

### 2.4 从“异常事件拒绝回放”升级为“V2 恢复型投影”

runtime projection 必须遵守：

1. 历史 V2 split-brain duplicate 可确定性回放，保留 canonical owner。
2. 非法新写入仍 fail-closed。
3. 历史异常不得让整个插件无法激活。
4. 恢复事实必须追加，不删除、不重排历史事件。
5. 跨进程写入使用事件日志锁，锁覆盖 read → validate → append。
6. Legacy 链事件不得进入 V2 runtime projection；启动时明确标记为非运行态历史对象。

### 2.5 从“prompt 约束”升级为“工具能力契约”

W 工具面按能力明确拆分：

| 能力 | 用途 | 不可用时 |
|---|---|---|
| read delivery | 查看 snapshot、Git、publication | 返回结构化 unavailable |
| validate delivery | 运行全链 preflight | 返回全部 findings |
| write publication | 写页面并生成 durable receipt | 不允许正文替代回执 |
| complete task | 消费真实 receipt | 无 receipt 必然拒绝 |

不得用同一条模糊错误同时表示 source reader 与 checkpoint writer 不可用。

### 2.6 从“连续失败重试”升级为“失败分类与恢复路由”

每个失败必须落为以下之一：

- `repairable-input`：补结构化事实后可重试。
- `runtime-recovery`：需新 round/session。
- `integration-failure`：不重跑 D/DT/W3。
- `host-capability-missing`：需 Host/profile 修复。
- `formal-blocker`：任务已形成可消费 blocker，不再产生 closeout-missing。

同一 `reasonDigest` 连续出现时，系统必须阻止重复调用并路由到 owner，不允许模型继续撞墙。

### 2.7 当前 V2 故障现场就是首个验收样本

当前 W3 是 V2 链，不属于 legacy，也不是兼容对象。它必须先通过新的 V2-only 事实协议；满足则继续完成，不满足则新建 V2 链重跑。禁止为单条 W3 加入 task/chain-specific 特判。

Phase 0 的核心产出必须是可复用的 V2 核心能力：

- DeliverySnapshot 与全链 preflight。
- runtime anchor 的 diff base、tracked clean 和 executionMode 语义。
- runtime recovery 与 formal blocker。
- publication receipt 与 completion 对账。
- 历史 V2 event 的确定性回放。

Phase 0 通过后，默认/隔离模式直接复用同一核心。若 W3 只能靠兼容层或历史猜测完成，立即停止该链并新建 V2 链。

### 2.8 从“功能可用”升级为“启动可控”

真实测量（2026-12-08，桌面端冷启动到 Codex App Server ready）：

| 场景 | 启动耗时 |
|---|---|
| 不装载 dsh-swarm | 12.9s |
| 装载 dsh-swarm（原始） | 44.4s |
| 装载 dsh-swarm，跳过启动能力探测 | 37.5s |

结论与要求：

1. 插件是桌面端冷启动的主要成本来源（+31.5s），不是宿主本身的问题。
2. 成本分布：启动能力探测约 7s（preset 注册表等待 13.6–15.5s + 两个 CLI 版本探测 12.8s），其余约 24.6s 是插件的角色 preset 与工具注册面（7 个 kanban preset、约 100 个工具 schema）让宿主 preset 注册表迟迟无法收敛。
3. 启动能力探测只是信息性快照，不得参与启动关键路径：改为每阶段有截止时间、两个 CLI 探测并行，并把各阶段耗时写进日志（probeMs）。
4. 角色工具面按“克制”原则收敛（每个角色只保留合同要求的能力），并给冷启动设定预算：插件相对无插件基线的增量 ≤ 7s。
5. 启动成本必须可归因：保留 DSH_SWARM_SKIP_STARTUP_PROBE / DSH_SWARM_SKIP_ROLE_PRESETS 两个诊断开关，任何人可用一次冷启动定位成本归属。

补充（2026-12-08 晚，第二根因）：上表只覆盖了「探测」，漏掉了更大的成本项——
看板快照每 2 秒全量重放全部历史事件（真实日志 4572 条 ⇒ 单次 ≈1000ms），插件因此
常驻吃满一个核（实测 56%–100%），启动期间与宿主 preset 收敛抢 CPU。已实现增量投影
（真实日志上连续快照 0ms，增量状态与全量重投影逐字段一致），随本阶段一起部署。
部署后必须复测三件事并回填本节：

1. 空闲时桌面端进程 CPU（目标：插件增量 ≤ 5%，不再是常驻单核）。
2. 冷启动 A/B（必须在无并发负载下重测；本轮 57.5s / 70.5s 被并发会话污染，不可归因）。
3. 探测是否真正离开启动窗口（当前仍在窗口内：触发 +43.6s / +47.6s，宿主 ready +57.5s / +70.5s）。

另外：非 V2 旧链事件已按用户授权清理（18 链 / 1208 事件，日志 5.1M → 2.9M）。
这使「legacy 链只作为非运行态历史数据展示」在数据层落地——展示面同时少了一份噪音，
符合「减少人的注意力」；V2 链的状态、发布、评审、审计逐字节未变。

## 3. 原计划必须调整的冲突

### 3.1 当前 V2 链缺 `executionMode`

原计划把缺省解释为 `checkout`。本次真实历史 V2 记录证明缺省不能自动推导新模式。

修订：

- 新 V2 policy 必须显式持久化 executionMode 与 worktreeName（隔离模式）。
- V2 schema 校验强制执行完整字段，不允许缺省进入执行路径。
- 当前 W3 属于 V2，优先用显式 V2 规范化事实补齐；不得修改原事件。
- 无法在不破坏 V2 合同的前提下补齐时，废弃当前链并新建 V2 链。
- Legacy 链（非 V2）不兼容、不迁移、不进入运行路径。

### 3.2 clean 语义冲突

原计划要求 tracked 与 untracked 全干净。本次证明未跟踪规划产物会错误阻塞已接受 commit。

修订：

- anchor bind：tracked 与 untracked 全干净。
- delivery verification：tracked clean；untracked 仅记录，不阻塞。
- integration：按策略决定是否允许未跟踪文件，不改变 delivery commit。

### 3.3 diff base 冲突

原计划多处仍写 `diff base = 锚点 HEAD`，但没有明确首轮与返工的唯一来源。

修订：

- 首轮 anchor base = approved baseline。
- 返工 anchor base = source D delivery commit。
- publication 必须读取持久 anchor，不从 target branch merge-base 反推。
- `changed_files` 精确定义为本轮 anchor base 到 delivery commit。

### 3.4 完成流转冲突

原计划把 integration、publication、closeout 分成后续计划，容易再次出现 W3 归档成功但任务无法完成。

修订：

- publication receipt、integration result、task completion 必须属于同一可验证收尾协议。
- 允许分阶段执行，但不能分阶段定义最终真相。
- `task/completed` 前必须能一次性证明 publication、integration、contract、runtime 四类事实。

### 3.5 恢复入口冲突

原计划未覆盖“session 可对话但看板不能继续”。

修订：

- 增加统一 `recoverTaskRuntime(taskId)`。
- 输入为持久 interruption、current attempt、session identity、publication state。
- 输出为唯一恢复动作：resume session、new round、formal blocker、host repair。
- 前端「继续」与对话内 `/kanban-continue` 必须调用同一服务。

### 3.6 Legacy 链与历史 V2 的边界

原计划担心历史链回放，但用户明确要求取消 legacy 链兼容。

修订：

- 所有运行入口只接受 V2。
- Legacy 链只作为非运行态历史数据展示，不能恢复、调度、发布或完成。
- V2 链即使历史记录字段不完整，仍按 V2 事件模型修复，不降级为 legacy。
- V2 schema 不得保留永久 optional compatibility adapter。
- 历史 V2 数据缺字段时，通过一次性 V2 migration receipt 生成完整 snapshot。
- migration receipt 必须绑定 policy/plan/chain/task 身份，且只能被消费一次。

## 4. 修订后的实施阶段

### 阶段 0：当前 V2 W3 故障闭环

1. 冻结当前 W3 的 policy、plan、runtime anchor、D/DT/W3 事件。
2. 运行 V2-only preflight，一次列出全部阻断项。
3. 判断每项能否由通用 V2 事实修复；禁止 chain-specific 特判。
4. 能修复时追加 V2 repair/receipt 事实，再执行 publication 与 completion。
5. 不能修复时废弃当前 W3，新建 V2 链重跑。
6. 将本次故障链转为真实 V2 replay fixture。
7. 通过后才开始默认/隔离模式实施。

### 阶段 A：V2 事实协议与全链 preflight

1. 定义 V2 `DeliverySnapshot` 与 owner 表。
2. V2 policy 强制 executionMode、worktreeName、targetBranch 的完整组合校验。
3. 统一 policy、anchor、handoff、Git 派生逻辑。
4. 实现全链 preflight，一次返回全部 findings。
5. W3/DT/integration/recovery 全部改用 preflight。
6. 增加历史 V2 事件 fixture 与一次性 migration receipt 回放。
7. 增加 legacy 链拒绝进入运行路径的回归测试。

### 阶段 B：runtime recovery 与完成流转

1. 统一 session/attempt/round/task/publication 状态图。
2. 实现 `recoverTaskRuntime`。
3. 看板与对话共用恢复入口。
4. formal blocker 持久化，阻止 closeout-missing 循环。
5. 完成前一次性核验四类事实。

### 阶段 C：默认模式

1. 显式 executionMode=checkout。
2. 仓库根 bind。
3. targetBranch 执行与 integration。
4. tracked/untracked 分层。
5. 真实链 D → DT → W3 → complete。

### 阶段 D：隔离模式

1. 显式 executionMode=in-repo-worktree。
2. `<approvedRepo>/.worktrees/<workspace>-<name>` bind。
3. `.worktrees/` 必须被 Git 忽略；未忽略则 V2 policy 审批失败。
4. executionBranch=`dsh-swarm/<chainId>/<taskId>`，仅存在于 anchor。
5. 统一 integration 落位，只允许 `--ff-only`。
6. 清理不阻塞完成。

### 阶段 E：10x 验收

必须全部通过：

1. 同一真实链默认与隔离各跑一次完整 D → DT → W3 → integration → complete。
2. 注入历史 duplicate reservation，插件仍可启动。
3. 注入当前 V2 缺 executionMode，通用 migration receipt 可恢复；非 V2 legacy 仍被拒绝。
4. 注入未跟踪 OpenSpec 文件，不阻塞 delivery。
5. 注入 tracked 改动，delivery 拒绝。
6. 注入返工多轮，changed_files 始终按本轮 anchor base。
7. 注入 publication 无 receipt，task completion 拒绝。
8. 注入 session live 但 attempt interrupted，统一恢复入口给出唯一动作。
9. 注入跨进程并发 continue，只产生一个 reservation。
10. 注入多个 blocking findings，一次 preflight 全部返回。
11. 进程重启后所有持久事实可重放，不依赖目录存在性。
12. UI 明确区分“可对话”“可续跑”“可完成”“需系统修复”。
13. 桌面端冷启动 ≤ 20s（无插件基线 12.9s，插件增量 ≤ 7s）；启动能力探测与角色工具注册成本可由日志直接读出。

## 5. 完成定义

只有同时满足以下条件才算 10x 优化完成：

- 默认与隔离共享同一状态机、同一 snapshot、同一 preflight、同一完成条件。
- 历史 V2 异常不会阻止插件启动，非 V2 legacy 链不会进入运行路径。
- 任务卡不能流转的每类已知根因都有执行层防线和回归测试。
- 失败一次返回全部问题，并给 owner、修复动作和 retryable。
- 真实链完成不依赖模型解释、页面正文、目录存在性或人工补事件。
- UI 与 runtime 对恢复状态使用同一事实源。

## 6. 确认状态

已确认：

1. Legacy 链严格指非 V2；只读展示，不进入运行路径。
2. 当前 W3 属于 V2，不是 legacy。
3. 隔离目录使用 `<approvedRepo>/.worktrees/<workspace>-<name>`，且 `.worktrees/` 必须由 Git 忽略。
4. 隔离 integration 只允许 `--ff-only`。
5. `featurePushRequired` 控制 targetBranch push；executionBranch 永不自动 push。
6. 实施顺序与强制验收门按本计划执行。

剩余待确认：

1. 当前 W3 优先尝试一次性 V2 repair receipt；若不能保持完整 V2 合同，则废弃并新建 V2 链。
2. delivery 阶段仅 tracked clean，untracked 只记录不阻塞。
3. publication、integration、task completion 统一为同一收尾协议。
4. 默认模式先完成，再启用隔离模式。
