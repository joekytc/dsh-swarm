# V2 工具合同与运行预算去死锁实施计划

> 2026-11-25 源码审计修订；沿用本文件，不另建计划。
> 基线：`dsh-swarm` HEAD `85b713b4479077b41e9f883a791fb39ede3b6769` **加当前未提交工作树**；HEAD 不能代表全部被审源码。
> 状态：原 P1–P4 的主要实现已存在，相关定向测试本次复跑 295/295；P0 的生产加载状态、P5 的真实链验收未在本次确认。W0–W5 尚未按下列门禁验收，不能因文档曾写“通过”而跳过。
> 上述为初始审计记录；当前实施状态以原 PROGRESS/BLOCKED 及逐包证据为准。2026-11-27 主仓修复融合与两项补充裁决见 §6.1；同日 legacy 分层退休授权见 §11.0。源码实施、候选构建、实际加载和真实链验收分别登记。

**目标：** 保留 V2 权限、状态机、人工确认与证据门禁，使各执行角色取得当前合同，完成必要分析与验证后，以一份合法 payload 正式交付；错误能一次定位，系统事实可追溯，恢复不会重复写入或复活旧 attempt。50 次预算是上限，不是要求模型试错 50 次；“一次合法完成”指已准备好证据后的正式提交，不保证任意首次输出成功。

**优先级：** 授权与执行安全 > 需求和证据完整 > 链路可恢复 > 提示词简短。提示词治理、legacy 执行封口共用验证门禁；不借清理改变业务验收条件。

## 0. 当前实现、证据及执行边界

| 原阶段 | 本次源码核对结果 | 下一步 |
|---|---|---|
| P0 现场基线 | 历史文档记录 profile 链接本仓库及两条生产链；本次未核实进程实际加载版本 | W0 固定源码、产物与现场证据，区分磁盘链接与进程已加载 |
| P1 预算与升级 | `runtime-budget.ts` 已有 closeout/host-owned、默认每工具每轮 50；`upgradeRuntimePolicy` 已实现 | 不重写；补边界验收及准确文案 |
| P2 descriptor/预检/续跑 | 已有零参数 descriptor、共享 preflight、dryRun、续跑重放稳定合同；metadata 传输层仍开放 | 保持当前分层，修正错误的 ready/schema 期待 |
| P3 P/checklist | 严格角色 descriptor、系统绑定 refs、带任务条目的最近章节标题覆盖已存在 | 保留；检查标题归属、精确 target 匹配及拒绝路径 |
| P4 角色/工具 | V 无 complete/block/heartbeat；V2 执行角色无模型 block；W3 无 prefetch；V2 remote W 用 contract_publish | 按实际工具面回归，未验证依赖前不删除 W2 prefetch |
| P5 自动化/现场 | 本次 9 文件 295/295、typecheck exit 0；不是全量测试、构建或真实链证明 | 代码实施后按改动运行检查，再做 W5 |

后续实施须保留 OCR、checklist、runner 硬闸及其他既有未提交改动；以 W0 及续接文件指纹为准，不以固定“86 项”或旧哈希推断。§8 八项及 §6.1 两项补充裁决范围内的公共参数、接收语义和配置策略已获批准，不重复确认；新增依赖、权限矩阵、持久格式或批准范围外的业务语义变化须列具体差异后另行确认。

不启动第二个 DSH 实例，不修改官方宿主源码。当前构建文件是 `lib/`；构建成功、加载成功、运行验收是三项独立事实。

## 1. V2 全链路及权威归属

```text
/plan 澄清 → 结构化 PlanningChecklist 保存/恢复
  → /openspec 核对批准收据、仓库事实、capabilities 与 v2Admission
  → chain/created(V2 + checklist v1) + approved policy + runtime adoption
  → 规格卡批准 → 事件唤醒 V → nextContractAction / phase admission
  → P → [按决策进入 PT；拒绝则 P 返工并复审] → W2
  → D（reserved attempt → 真实 worktree 准备 → 持久 anchor → 会话/执行）
  → DT（精确当前 target、runs/assessments；拒绝则 D 返工并复审）
  → [批准合同要求人工场景时，awaiting-human-acceptance；通过后继续]
  → W3（accepted final D/DT + durable publication receipt）
  → awaiting-merge-confirm → 人工明确确认及合入验证 → completed
```

没有强制人工场景时不插入人工验收等待。W3 done、发布成功、等待合入均不等于链 completed。D 无代码变更及无 feature branch 的处理继续由现有合同和服务判定，不人为伪造 commit、push 或 merge 证据。

| 环节 | 唯一权威 | 必须核对的交接 |
|---|---|---|
| 准入 | 结构化清单、真实批准收据、服务端 admission | closed 明确拒绝；acceptance/open 均不可绕过各自批准校验 |
| 编排 | phase-model / 持久 phase receipt / runtime identity | V 只能创建系统选择的阶段卡，重复请求不多建卡 |
| 模型输入 | 已投影的合同/运行事实 + 有来源的任务意图 | `buildV2VContext`、`buildContext` 到实际 followup；不能只测纯 renderer |
| 完成 | describeRoleDelivery + preflight + 正式 completeTask 接收器 | descriptor 不提交；dryRun 不推进；正式完成仍验证权限、版本及证据 |
| 执行证据 | 绑定 worktree、当前 plan、contract runs/assessments | D/DT 不以模型自报测试数或 exit 代替系统记录 |
| 发布 | ContractPublicationService 的绑定请求、页面及持久回执 | remote/local 都验证 pagePath、digest、sourceRefs；uncertain 后不盲写 |
| 恢复 | currentByTarget / interruption / continue receipt / publication checkpoint | current stop 与上一轮 stop 分开；旧 attempt、迟到调用不复活 |
| 终验 | human acceptance、merge confirmation 与服务端终态事件 | 人工备注不是批准；不得自动代验收或代确认合入 |

## 2. 痛点再审计：成立范围与处理

以下定位均相对仓库；行号为本次审计定位，执行前按符号复核。生产数字仅为既有文档报告，未在本次复测。

| 编号 | 源码事实 / 风险 | 校准后的处理 |
|---|---|---|
| R1 | policy 在 adoption/round 固定；源码默认 50 不追改历史 round（`src/domain/runtime-budget.ts:10`、`src/domain/kanban-service.ts:4093`） | 旧 V2 链只走一次人工审计升级；旧 round 不变，新 round 用新值 |
| R2 | countToolUses 按 target + round + tool 计数；closeout 与 ordinary 分离；不是全插件合计 50（`src/domain/runtime-budget.ts:57`、`src/domain/kanban-service.ts:4485`） | 文案明确“每工具每轮”；仅正式 kanban_complete 占 closeout；布尔 dryRun=true 归只读 |
| R3 | runtimeManaged 时跳过 session-local guard；运行期另有 unchangedFailureLimit=3（`src/tools/tool-call-guard.ts:guardToolDefinition`、`src/domain/kanban-service.ts:4520`） | 不再承诺相同失败可重试 50 次；改变参数/可信上下文后修正，未变失败仍按现有上限停止 |
| R4 | metadata 传输层开放，descriptor 严格；宿主仍会校验部分已声明嵌套结构（`src/tools/kanban-tools.ts:334`） | 不强加角色动态传输 schema，也不承诺所有非法类型都到共享预检；统一预检收集可评估层错误，上限 50 条加摘要 |
| R5 | completionDescriptor 对空 metadata 预检，因此即使 contractReady=true，readyToComplete 通常 false（`src/domain/kanban-service.ts:5317`、`tests/domain/completion-preflight.test.ts:270`） | descriptor 验收合同可解析/骨架可分析；候选 payload 另用 dryRun 验证。不得拿 descriptor.readyToComplete 作基线准入 |
| R6 | 模型正式 complete 的 D descriptor / 非 P checklist 错误可交给权威 gate 落 blocked；HTTP 当前直接 422，内部 completeTask 不聚合预检（`src/domain/kanban-service.ts:530`、`src/tools/kanban-tools.ts:433`、`src/routes/kanban-http.ts:775`） | 预检只读与正式裁决分开；按第7项已批准裁决统一 HTTP 与模型正式完成的权威失败处置，不以统一早退弱化 blocked；超出批准范围的人工入口语义变化另行确认 |
| R7 | continuation 已保留 shape/rules/stable blocks；但 Task.body 被整个注入并称“权威快照”，V 又要求 worker body 复用三组标题（`src/dispatcher/contract-context.ts:331`、`src/dispatcher/v-orchestrator.ts:418`） | 痛点仍成立；改 V 的建卡意图契约，加受控正文投影，去掉复制的系统合同，保留任务独有信息 |
| R8 | recovery stop 只从最近 continueReceipt 反查；没有 receipt 或出现更新中断时可能缺失/过时；status 未纳入 runtime/interrupted（`src/dispatcher/contract-view.ts:409`） | 先取当前 target interruption，再按合法续跑关系取此前 stop；禁止拿另一任务或旧 receipt 覆盖当前停因 |
| R9 | publication checkpoint 取 pendingPublications/publications；现有 recovery.checkpoint 主要取 contracts.recoveries（同上及 `src/dispatcher/contract-view.ts:837`） | 分别展示系统中断、续跑回执、发布/恢复检查点；无证据才标 unknown，不编造“全部恢复” |
| R10 | focus 正文输出 sourceField/MATRIX_NAVIGATION_CUES 等内部符号；report 脚本又硬校验这些正文指标（`src/dispatcher/prompt-focus.ts:310`、`scripts/prompt-attention-report.mts:665`） | 正文去实现符号时同步迁移诊断/指标消费者；来源追踪留在结构化诊断，不删 task/ref/digest |
| R11 | legacy 普通派发已在 Dispatcher.tick 封口；V 唤醒、watchdog、HTTP retry、内部 runner 等仍需逐入口核对（`src/dispatcher/dispatcher.ts:172`、`src/dispatcher/v-orchestrator.ts:651`、`src/dispatcher/watchdog.ts:21`、`src/routes/kanban-http.ts:765`） | 不是“全部未做”，也不是“已经全只读”；补完执行封口，再删不可达执行分支 |
| R12 | createChain/无 executionContract 清单仍可走 legacy；默认 v2Admission=closed（`src/domain/kanban-service.ts:3211`、`src/routes/prefix-router.ts:572`、`src/config.ts:125`） | 先补结构化 planning 生产者/恢复路径与测试，再封新链入口；closed 保留明确停用语义，不自动改默认 |
| R13 | fake-agent-driver 清单无 executionContract，并直接 createTask/completeTask；但 v-orchestrator 已有正式 V2 测试（`tests/e2e/fake-agent-driver.ts:25`、`tests/dispatcher/v-orchestrator.test.ts:2284`） | fake e2e 不能作 V2 全链证据；取消“唯一覆盖”和无清单 24/24，按真实用例登记迁移 |
| R14 | D anchor 由 runner 的 prepareDeliveryWorktree + bindRuntimeDeliveryAnchor 在 reserved attempt 下产生（`src/dispatcher/agent-runner.ts:209`） | 仅 phase admission 建卡不足；隔离样本必须真实准备/绑定 worktree，标注 controlled，不能叫生产基线 |
| R15 | 历史链共用 events.jsonl；purge 明确保留 seq 空洞（`src/domain/event-store.ts:13`、`:104`） | 按实际 seq 过滤前缀，不按行数取 N；只要求唯一、递增及引用合法。保留历史解码与只读回放 |
| R16 | host-owned 不受 ordinary 上限，但 unchanged-failure 与身份闸仍适用；子代理默认继承可被 requested 覆盖（`src/domain/runtime-budget.ts:35`、宿主 `dsh-subagent/lib/index.js:435`） | 不把“免 ordinary”写成全放行，不把默认继承写成强制保证；回归实际执行身份、子调用和最终有效模型配置 |

历史报告中 W2 的 8,508 字符、body 5,181 字符、重复标题及 `required=[goal, increment]` 冲突可作为 W0 的复核线索。它们不是本次实测，也不是所有角色必然同样错误的证明；源码共用路径足以要求七角色回归。

## 3. 原计划矛盾的执行裁决

| 矛盾 | 本次裁决 |
|---|---|
| 顶部“已实施”与正文“全部待执行”并存 | 原 P 阶段只登记现状/缺口，执行入口统一为 W0–W5；不重做已存在代码 |
| 禁止待恢复 interruption，却先升级再 continue | 无 active/reserved attempt、无 prepared/queued/claimed launch；如有当前中断，必须唯一且精确绑定 expectedInterruptionId。不是“禁止中断” |
| 严格传输 schema 与开放对象实现冲突 | 保持开放传输 + 严格 descriptor/服务校验；八项已批准变更直接落实，批准范围外的公共 schema 变化另行确认 |
| “预检失败状态不变”泛指正式 complete | 仅 descriptor/dryRun 不推进；正式提交可按既有权威 gate blocked，不降级成可无限纠错 |
| “后置正则清洗”可能删除合法约束、篡改合同值 | 在 body 内容边界投影，再由 renderer 组合；不对整段最终 prompt 做全局字符串替换 |
| 去 body 事实，同时 resume 又省略系统依据 | 先定义每角色/场景事实清单及读取入口，再去重；不可只剩不可执行的 pointer |
| D 基线未采却允许修改共用渲染层 | 完整生产 D 样本可待 W5；W1 前必须有真实绑定的隔离 D 样本与现有锚点集成测试，否则涉及 D 的共用改动同样暂停 |
| W0 必须完整闭环，与 W5 才做终验循环依赖 | W0 冻结现有缺陷和可得证据，不要求现状为绿，也不要求先续跑生产链 |
| fixture 仅在 B 前迁移，A 却先拒绝 legacy 建链 | W3.0 位于首次收紧入口之前；覆盖全部受影响 live fixture，不只一个 describe |
| B“最后”但后面还有 F；顺序无消费依赖 | 改为 W3.0 → F1 → A → E → B → C → D → F2，逐步说明前置与门禁 |
| 删除 legacy 事件/状态，又要求历史只读回放 | 停执行、收工具与历史解码分开；共享日志仍在就保留历史 reader/types。物理断代另行批准 |
| 所有 unknown 禁止、0 内部标识、固定 12/12 | 禁止已知事实被 unknown 掩盖；合法 missing/not-applicable 可保留。去实现符号不去业务身份；覆盖率分母取冻结事实清单 |
| 新增 reportTo 靠静态顺序 fallback | 只取实际下一动作/版本化交接，未来 children 不存在时不猜；等待/无后继就明确表示 |
| 稳定规则迁 persona，只因缓存或 token 计费 | 无论缓存如何均不能只留无可读入口的 pointer；本轮保留当前稳定规则，后续优化先验证实际上下文可得性 |
| 真实链一定 completed，却未获人工验收/合入授权 | 执行和人工阶段分别记录；待人工时报告待验收，不代确认，也不把等待冒充全链完成 |

本节替代原文散落的追加“二次修订结论”。旧支撑材料与本节冲突时，以本文件的源码校准规则为准。

## 4. 保留机制与最小修正设计

### 4.1 意图、事实、合同三者分开

- V 的 worker body 只承载阶段目标、范围、任务独有约束、验收/问题引用；不复制 V 自己的 goal/increment 交付段或 worker required/schema，不复制整个 policy/plan/spec。
- 系统拥有角色合同与绑定事实。每个角色 prompt 中只出现一组系统顶级标题、一份该角色适用的交付键说明；V 的 goal/increment 是编排上下文，不是 worker 的完成 metadata。
- 存量 body 不回写事件。只在嵌入前识别已知复制块；结合来源和结构，保留正文独有的风险、路径、命令、评审建议与约束。无法判定的段落先保留并显式标“任务说明，非合同”；不能按“交付”标题、goal 单词或长度粗删整节。
- body 标题降级须识别 Markdown 代码围栏，不能改代码、文件内容示例、准确路径或 digest。所有角色共用规则；不在最终 prompt 末端做破坏性正则替换。
- 续跑保留当前 plan/policy refs、关键约束、currentTarget、checklist 路径、anchor、当前 issues、发布状态与读取入口。执行所需事实当前不可读时 fail-closed，不以去重为由隐藏。
- `describeDeliveryMount` 不再指向不存在的“下方 schema”；引导读取 descriptor。analysis-required 是需要分析的骨架，不是可直接提交的合法 payload。rule gloss 从同一规则登记派生，不复制接收器算法。
- taskId、chainId、refs、版本/digest、工作目录属于必要事实。仅 sourceField/MATRIX_NAVIGATION_CUES/RoleContractView 等实现符号退出模型正文；来源和覆盖指标迁至结构化诊断，同步测试及报告脚本。

### 4.2 预检与正式提交

1. descriptor：按绑定任务返回 schema、skeleton、systemFacts 与空 payload 的诊断；contractReady 表示合同可解析，不表示待提交内容合法。
2. dryRun：对模型准备的候选 summary/metadata 运行可评估的四层预检，返回字段错误；不写完成/驳回/blocked 事件，不发布、不推进。读取文件/git 的成本与错误须可见。
3. 正式提交：复用共享预检并进入原权威接收器。D descriptor、D/DT/W3 checklist 等正式拒绝语义保持；其他可修正错误按现有审计返回。预检成功不是绕过后续 gate 的凭证。
4. TOCTOU：预检后 plan/currentTarget/attempt/文件或发布事实变化，正式接收器必须重新验证并拒绝过期提交；不把一次 dryRun 当永久许可。
5. 第7项已批准统一 HTTP 人工 complete 与模型工具的权威失败处置：可修正错误返回明细，既有硬闸失败按同一规则 blocked；dryRun 保持只读。先用真实入口测试固定前后差异，再实现统一，不追加人工绕过。内部 completeTask 保留执行层权限/门禁，不能宣称其天然运行全部聚合预检。

### 4.3 预算与一次升级

| 类别 | 当前机制 | 必须保留 |
|---|---|---|
| ordinary | 每工具、每 target/round 按冻结 policy 上限；新链默认 50 | 身份/权限闸、同失败保护、runtime 审计 |
| closeout | 正式 kanban_complete（dryRun=false 或省略），独立每轮上限 | 普通预算不占用该计数；不豁免未变失败与终态检查 |
| read-only | kanban_complete(dryRun=true)、descriptor、show/chain/list、wiki read/search、spec view、ocr review 等不占 ordinary | 只读不是无限成本或跨任务授权 |
| host-owned | 明确名单中的 DSH 原生工具免 ordinary 计数 | 当前 attempt、角色授权、写范围、取消/迟到与未变失败保护 |
| heartbeat | 保留间隔、计数与总量上限 | 不用高频心跳制造存活假象 |

session-local guard 的同参数/工具默认 50 与 runtimeManaged 计数不是叠加运行的两份保障；planning_checklist_save 等有专属策略，不能用“全部工具一律 50”覆盖。宿主是否另有等价的每轮执行总量上限，本次未核实；不得把免 ordinary 宣称为已有等价宿主预算，也不因此擅自新增一层叠加限额。

旧 **V2** 链与 legacy 链不是一回事。旧 V2 升级仅 human、每链一次，只改 maxCallsPerToolPerRound 到 50；绑定 requestId、当前 policy digest、reason，如有当前中断还须精确中断 id。活动 attempt/launch、陈旧 digest、中断不匹配、非法 actor 或非目标 policy 变化均拒绝。已是 50 不再升级；同 requestId 的相同请求幂等，不同内容拒绝。静默升级后由合法 continue 开新 round，旧 attempt/历史 round 不改写。

### 4.4 工具、发布、恢复

- 保留 kanban_complete/comment；V2 模型不暴露 kanban_block，失败状态由系统 gate/FailureFact 决定，服务端 blockTask 保留。V 无 complete/block/heartbeat。
- W3 无 prefetch；W2 prefetch 尚存。删除前核对实际消费者和规划资料读取入口，补替代覆盖。prefetch-manifest 是 planning evidence schema，不能按名字删除。
- remote W 用 content-only contract_publish；local_w_write 按第5项已批准裁决迁为 content-only，移除模型 pagePath 参数，由发布服务派生并返回绑定路径；保留真实发布和回执校验。
- publication 的 requested/written/verified/uncertain 等检查点与最终回执分开解释；已 written 但 uncertain 的重试先核对持久 result 和当前页面 digest，禁止仅凭模型正文新写一页。
- 当前中断优先从 currentByTarget 取；合法 continue 后新 round 清除了 current interruption 时，可展示绑定 receipt 对应的“上次停因”，不能冒充当前停因。多次中断、旧 receipt、跨任务引用须反向测试。
- checkpoint 从对应恢复/发布记录获取；不存在不强行填值。人工 continuation note 单独显示，不能覆盖停因、合同或授权。
- 子代理最终有效 provider/model/reasoningEffort 跟随父；插件不加入覆盖或降级指令。宿主允许 requested override，默认继承源码不能证明运行时从未覆盖；以实际子会话/工具调用记录验证。

## 5. 工作包、顺序与进入条件

依赖骨架仍为：**W0 → W1 → W2；W3.0 盘点与 W3-G0 统一 gate 建设；W3(F1→A→E→B→C→D→F2) 按各自真实依赖滚动推进；W4 → W5**。W4 的 stop/checkpoint 基础事实修复已归 W1；W4 仅补有证据的交接/恢复摘要，不延迟正确性修复。

2026-11-30 用户明确调整实施顺序：取消“全部 G2 非 Host 项闭合且 G3.0 全表通过后，才能开始 W3”的全局前置条件。W3 现在按单入口/单工作包滚动实施，优先 legacy 高副作用入口与其直接相关缺口；G2 证据包和未依赖的 W3.0/W3 工作可并行收口。每包开始前必须有该入口所需的 fixture 迁移、可信接收器/统一 gate 方案及正反测试；每包通过独立审查和主控复验后，可清理其消费者已清零的 legacy 专用执行分支，不等待 W3 所有入口完成。

本次顺序调整不降低最终门禁：单包 Critical/High、合法 V2 回归、历史只读损坏或副作用不明时，停止该包及其依赖，继续无关项；I19 优先，但其阻塞不冻结独立包。G2 仍分别报告非 Host 源码证据闭合与 W5 Host 最终事实验收；全部非 Host 行与 21 项 Host-only 证据未齐前，不宣告完整 G2 PASS 或切默认 open。G3.0/G3-G0 仅在完整冻结矩阵逐项通过后宣告，不再作为每个 W3 独立入口开始实施的总闸。

只读调查、独立审查和隔离临时仓库验证可并行；共享工作树同一时刻只允许一个源码写入者，主控唯一负责公共文件集成、`lib` 构建和最终裁决。每个工作包完成实施后立即交给未参与该包实现的审查者，再由主控检查实际 diff、复跑关键门禁并更新入口矩阵；审查发现问题走定向修复和复审，不阻塞无关包。

### W0：冻结可复现基线，不先要求修好

- 固定 HEAD、工作树清单及受保护文件哈希、Node/依赖实际入口、src/lib 指纹、测试原始结果。记录宿主包版本；磁盘 link 不证明进程已加载，进程加载确认另列 pending。
- 冻结七角色 × initial/rework/resume 的 21 格；另外覆盖 V 各阶段建卡、真实 buildContext/followup、受控 D anchor、remote/local W 发布及中断路径。21 格不代表全部条件分支。
- 历史链 `ch_1_mwuiceks`（P/PT/W2）、`ch_1_mwt23i2x`（旧 policy）仅作查找线索；读取当前事实，不固定旧 interruption id、状态或 seq。采不到生产样本就记 unavailable，不编造。
- 事件采集取一致的不可变副本并记录末 seq、长度/hash；允许在线只读快照，不能为采集先改生产状态。历史切片按 event.seq <= cutoff，排除不完整末行并说明；不按物理行数当 seq，不要求 purge 后连续。
- 回放只指向临时副本，避免 FileEventStore 的建目录/损坏隔离副作用触及生产。回放 prompt 标注 replayed，不冒充当时宿主原始输入；真实 followup 还含 persona/tools/宿主组装，需分别记来源和版本。
- preflight 读取当下文件/git；事件回放不能恢复历史文件。历史 descriptor 的 schema 可回放，历史 preflight 必须配匹配文件/commit/artifact；没有就标 unavailable，不能靠空 hook 返回绿。
- D 受控样本：独立临时事件库、临时 Git 仓库和真实 commit，使用受信任测试 admission 创建 V2 链/阶段卡；reserved identity 下调用实际 prepareDeliveryWorktree 和 bindRuntimeDeliveryAnchor，再调 buildContext。记录完整 anchor、initial status、descriptor、prompt hash及 controlled 来源；不写生产存储、不请求真实模型、不把 helper 接入生产。
- 若 D 隔离样本也不可得，涉及 D 的共用渲染改动暂停；继续不依赖它的采集。临时产物独立保留，不 purge 生产链、不自动删除现场。

**G0：** 基线 manifest、来源/版本/可得性、已知缺陷、受控 D 样本、21 格及测试登记齐全；既有失败允许记录，不能以“必须先全绿/全链 completed”阻塞采集本身。

### W1：修正合同与恢复信息

主要改动面：`src/dispatcher/{v-orchestrator,contract-context,contract-view,prompt-focus,task-context}.ts`，必要的 `src/domain/role-contract.ts` 类型/规则呈现，诊断报告与对应测试。

- 按 §4.1 改建卡意图契约及存量 body 投影，不改历史正文。
- 修标题碰撞、悬空 schema、骨架指路、规则释义及内部实现符号；诊断仍可追溯到字段和事件。
- 按 §4.4 修当前/上次停因、状态、发布 checkpoint。共用事实与 runtime-view 的当前中断语义一致，不建立另一套独立状态机。
- 先补失败回归，再最小修复；包括代码围栏内标题、正文独有约束、嵌套格式、长评审建议、已知/未知 stop、多次 interruption 与旧 receipt。

**G1：** 21 格及生产路径样本单套适用合同；正文去实现符号但必要身份/refs 完整；已知停因/检查点准确；所有差异已分类；不弱化完成/发布闸门。

### W2：保真去重与长度治理

- 为每角色/场景冻结适用事实清单：目标/范围、批准 policy、当前 plan、target、checklist、anchor、issues、stop、receipt/checkpoint、条件路由、工具及下一动作；不适用项明确排除并说明。
- required/declared 相同时合并展示；不同则保留差异。边界按可读项拆行；同事实只在一个权威位置显示，但必要读取入口仍可用。
- W2 历史续跑 ≤5,000 字符、body ≤1,000 仅作对同一冻结样本的优化目标，不是全部任务的截断阈值。正文独有信息超限则保留并解释，不截断换绿。
- 不搬走当前稳定角色规则；只有证明 persona/工具/引用在实际续跑上下文可读且无漂移，才可另行评估迁移。

**G2 非 Host 证据闭合：** 冻结 21 格、599 项适用事实。原登记的 84 项缺口中，63 项非 Host 缺口须全部严格闭合；其余非 Host 事实保持覆盖。重复合同消失，字符变化有来源解释，无路径/命令/证据损失；确定性门禁通过，并有独立审查与主控复验。此为完整 G2 的非 Host 聚合结果，不再是所有 W3 单入口实施的全局前置条件；某 W3 包仍必须解决其直接受影响的缺口并通过该包门禁。21 项仅实际 Host 可证的工具面逐格登记 pending-human，冻结 W5 取证方法。任何未闭合项仍阻止完整 G2 PASS。

**G2 最终事实验收：** W5 对齐实际加载的候选构建、同链 event log、角色 session 和实际工具名/schema 后，逐格核对 present=total。证据未齐不得记完整 G2 PASS 或 599/599；默认 open 仍须 G5 达标。

### W3.0：迁移所有受收紧入口影响的执行 fixture

- 在既有 W3.0 分母之外追加 legacy-retirement 分类分母；原 fixture、legacy 专用单元、V2 旧裁决边和入口分母不得改名、删除或缩小。
- 按 §11.0 将链分为完整终态 legacy、异常未完成 legacy、V2 合法/待判三类。分类必须来自真实持久事实；旧 V2 链不得仅因 policy=10、历史合同版本或缺失新字段自动归入 legacy。
- 先登记具体 suite/test 名、当前版本/是否 adopted、实际被测入口、保留断言和迁移去向。`v-orchestrator.test.ts` 本次实跑 **107** 个测试，包含真实 V2 与 legacy fixture，不能整体称 legacy 或硬锁无清单“24 个”。
- 扫描入口、domain、dispatcher、工具、HTTP、fake e2e、planning/KB 恢复等测试；需要继续模拟执行的全部迁到受信任 V2 fixture。纯历史回放用例保留历史事件；旧行为若与目标冲突，改为明确的拒绝/只读断言并登记原因，不伪装等价迁移。
- V2 编排测试实际经过 phase admission 和持久 create receipt；仅换 executionContractVersion 或直接拼 state 不足以证明编排正确。纯 renderer fixture 可以受控构造，但不得作为生产调度证据。
- fake-agent-driver 可保留为标明 legacy 的历史 characterization；新增/迁移 V2 集成必须经过生产入口、实际 preflight/gate/publication。不得把 legacy 驱动改注释就计为 V2。
- 盘点结果固化为四份版本化证据：fixture 迁移表、legacy 专用执行单元表、V2 旧裁决边表和入口封口矩阵。入口封口矩阵至少记录入口、调用者、权威 gate、正反测试、拒绝前/后持久副作用快照及状态结论。
- 分母只允许追加和勘误，不允许因迁移困难、代码已改名或测试不可运行而删减。共享函数、历史只读解码器和 V2 仍消费的能力必须标为保留或迁移，不得按名称计作 legacy 专用删除项。

**G3.0：** 登记的目标执行行为有等价 V2 覆盖；完整终态 legacy 有只读回放覆盖；异常未完成 legacy 有默认不可见及执行拒绝覆盖；无漏迁、skip 或弱化断言。每个生产入口首次收紧前，必须先完成该入口直接影响的 fixture 迁移、gate 和零副作用/合法 V2 证据；完整 G3.0 只在原冻结的全部清单和入口矩阵通过后宣告。测试数量按登记实测，不设虚构 24/24。

### W3-G0：统一 legacy execution gate（逐入口共享门禁）

- 在现有架构内提取或补齐一个共享 legacy 执行准入判定，供建链、V 唤醒、runner、HTTP retry、启动 reconcile、watchdog、主会话/嵌套工具及 service 直接执行入口共同调用；不新增持久事件、状态机、LineKind、依赖或宿主 API。
- gate 必须区分：①完整终态 legacy 仅可进入历史只读入口，不得进入执行 gate 的写入路径；②异常未完成 legacy 的所有执行入口统一拒绝；③V2 合法路径正常通过。缺合同/批准、仅历史只读等拒绝类别保持结构化、可审计。
- 各入口只负责统一的拒绝后无副作用处理，不复制不同版本规则。已有入口若确实需要额外前置事实，仍由正式接收器校验，不能以 gate 通过替代后续权限和完成闸。
- 每次接线前，以对应真实入口测试冻结拒绝前后事实：异常未完成 legacy 被拒后，不新增链、任务、事件、心跳、会话、发布或状态变化；完整终态 legacy 不产生执行副作用但可读取；V2 合法路径不得被误拒绝。未覆盖入口不能宣称已封口。

**单入口放行：** 当前入口的拒绝 reason 可审计、异常链七维副作用增量为 0、V2 合法路径未误拒、历史只读消费者未受损，且独立审查与主控复验通过后，可清理该入口专用的不可达 legacy 执行代码。**完整 G3-G0：** 原冻结入口清单中每个生产执行入口均接入同一权威规则；完整终态 legacy 只走只读入口；全部异常 legacy 拒绝与 V2 合法路径证据通过；未知调用者登记 unknown。不能以按钮隐藏代替封口，也不要求所有入口完成前冻结其他已独立放行的工作包。

### W3：legacy 退出执行路径，历史保持可读

按以下实际依赖滚动推进下列子阶段；每个子阶段/入口按自身门禁先迁 fixture、后收紧执行，再做消费者核对与清理。F1 是新建链 A 与批准恢复的前置；A 的正式 V2 contract 是 E/B/C/D 的前置；E 的运行生命周期事实供 B 与 W4 使用；B 的执行入口收口供 F2 删除不可达执行分支；C/D 按正式合同消费者逐项迁移。已通过独立门禁的入口可以先完成其专用清理；不得为等待无依赖入口而保留已证明不可达的执行路径，也不得越过共享依赖删除共用能力。

| 子阶段 / 顺序 | 内容与主要路径 | 门禁 |
|---|---|---|
| F1（先做） | `planning-tools.ts`、`main-session-tools.ts`、planning 存储/恢复：结构化清单与批准收据生产者先可用；保持 requirementName 命名及保存失败事实 | 保存→恢复→确认不丢清单、policy、批准绑定；旧输入明确拒绝，不偷偷补批准 |
| A | `prefix-router.ts`、`kanban-service.createChain`：新链只走受信任 V2+checklist v1；closed 明确停用；legacy 链不得进入新写入/执行 | 缺合同/版本/批准拒绝且无残留链/卡；已批准 acceptance/open 正常；完整终态 legacy 读接口不坏 |
| E | `agent-runner.ts`、`dispatcher.ts`、`watchdog.ts`、reconcile/runtime 错误路径：先核对 runtime 分支，再封 V2 task/failed 旁路 | 取消、超时、retry、重启 orphan、迟到结果正确中断/blocked；已有 watchdog V2 block 行为不重写；未确认宿主停稳不重派 |
| B | V 唤醒、dispatcher、HTTP retry、主会话/工具及 runner 直接入口统一拒绝异常未完成 legacy 执行；再移除 legacy prompt/runner 消费路径 | 异常未完成 legacy 的入口拒绝后不创建会话/卡、不写失败/心跳/发布、不改变状态；完整终态只读回放成功；V2 视图失败不中途 fallback |
| C | 接收器/字段收口：移除活动 V2 路径 legacy receiver、schema 复制与别名消费；保留历史解析 | 角色 descriptor、preflight、formal gate 一致；PT artifact、D 无代码变更、DT 条件分支不丢；按第4、7项已批准边界执行，超出范围再确认 |
| D | 工具/TDD 真源：按第6项收敛 V2 checklist 等运行消费者到当前 policy/plan，再封旧 SpecCard 工具/内部修订旁路；按证据处理 W2 prefetch | 保留 planningChecklist.tddPlan、Contract plan、prefetch-manifest、artifacts_path、真实 gate；local/remote 发布均有效；按第3、5、6项已批准边界执行，超出范围再确认 |
| F2（最后） | 客户端/文案与不可达执行代码清理；异常未完成 legacy 从默认看板/活动投影移除；完整终态 legacy 保留只读；历史 reader/types 在共享存储期间保留 | 异常未完成 legacy 默认不可见且有只读取证入口；完整终态 legacy 可查看和回放；不删除旧事件导致启动 replay 失败；按钮隐藏不替代执行封口 |

每阶段 G3：生产路径回归 + 21 格/边界 prompt diff 分类 + legacy 无执行副作用 + V2 状态不回归。不是清到零 legacy 文本；历史只读解码可以含 legacy。删除状态 union、事件种类或迁移存储不是本轮隐含任务。

每个子阶段必须更新入口封口矩阵并附：实际 diff、红测/绿测原始日志、入口及调用者 `file:line`、拒绝前后持久副作用快照、删除/保留项和未解 unknown。发现新入口或旧裁决边时追加稳定编号和新版本分母；既有编号不得删除或缩小。

### W4：交接和恢复摘要

- reportTo/reportContract 仅在有实际交接/下一动作时从 phase model 与当前 descriptor 派生；PT 跳过、返工、等待人工、summary 无后继分别处理。未建 children 不用静态角色表兜底猜消费者。
- recovery 的 tier/survives/lost 只表述有持久证据的恢复能力；unknown 必须说明缺什么证据。不要断言内存、shell、未提交文件或宿主缓存全部保留。
- 折入已有 bindings/recovery；不新增持久事件、状态机或 LineKind。若会引入新领域概念却无实际恢复动作价值，省略并记录理由。

**G4：** 摘要与真实下一动作/持久证据一致，21 格及边界分支差异已解释，不改变授权和恢复行为。

### W5：构建加载与真实链终验

- 先完成定向/必要全量测试、typecheck、build、diff check、保护项哈希核对；确认实际宿主已加载目标构建。不要仅检查 link 或磁盘 lib 就宣称已加载。
- 主样本先只读核对 `ch_1_mwuiceks` 当前状态、合同/anchor 协议版本、active plan、publication checkpoint 和中断；可合法恢复才用它。遇 chain blocked、task interrupted、task blocked 分别按现有人工 reopen/continue/disposition 通道处理，重读最新 id，禁止硬编码历史 id。
- `ch_1_mwt23i2x` 只用于旧 V2 policy 升级反例/续跑验收；已经 50 或不满足静默条件时不重复升级。只读链若属于不再支持的历史协议，不伪造 adoption/anchor，记录可用恢复路线。
- 新建备选链仅在当前配置、批准收据与人工准入允许时进行；不得为验收擅自把 closed 改 open/acceptance。隔离测试 admission 不能代替生产批准。
- 采集 P→PT/W2→D→DT→[必要人工验收]→W3、每次正式交付前后状态、实际模型输入/工具面、gate、handoff、发布回执、round/attempt 及迟到调用反例。首次合法正式提交应无需靠 comment 假交付推进。
- 子代理继承以实际有效选项验证，不以 SDK 源码或提示词声明验收；真实子会话不可得则列未验。
- 真实链未闭环时记录具体断点：等待人工记 pending-human，运行故障记 blocked，样本缺失记 unavailable；均不得用自动化/隔离链改记 pass。
- 代码交付、运行验收、人工验收、合入完成分别记状态。人工未确认不得代确认合入；只有必要终态事件齐全才可写“全链完成”。

**G5：** 真实 V2 执行闭环与必要人工/合入证据齐全；legacy 只读有实际入口证据。否则明确未完成项及下一步，不能总体宣告完成。

## 6. 验收矩阵与防误判

| 场景 | 正向 / 反向要求 |
|---|---|
| 建链与保存恢复 | 合法清单+批准正常；缺字段/旧输入/closed/过期批准拒绝，无孤儿链卡；KB 保存失败不伪报已保存 |
| P/PT | 完整 P plan/risk/decision/checklist；多字段错误一次呈现；PT 跳过/需要/返工按真实决策；精确当前 review target |
| checklist | 最近拥有 dsh-task 的标题或条目正文精确覆盖；空标题、普通 prose、其他文件和 story-1/story-10 混淆拒绝；D 勾选需提交 diff 证明 |
| descriptor/dryRun | 空 payload ready=false 正常；合法候选 dryRun.ok=true；无完成/驳回/blocked/发布副作用，布尔 dryRun=true 的 closeout 增量为 0，正式提交仍计数 |
| 正式 complete | 工具、HTTP、内部调用各自权威语义登记；缺必需证据不写 task/completed；D/后续 checklist 硬闸不被早退降级 |
| 预算 | 默认每工具每轮 50；普通调用不占 closeout；unchanged-failure-limit 与限额分别测；host-owned 合法 30 次不因 ordinary 停，越权仍拒绝 |
| policy upgrade | 静默且 exact digest/interruption 成功；活动 attempt/launch、多个或过期中断、错误 actor/requestId 冲突拒绝；历史 round 不变 |
| D 执行 | 真实 worktree anchor、取消期间准备失败、来源仓库/分支绑定、plan/runs/assessments、no_code_change 分支，不伪造 HEAD |
| DT/W3 | accepted review 精确绑定 final D；旧 review、多份不唯一、变更后陈旧 codeDigest 拒绝；必要人工场景先等待再进入 W3 |
| 发布 | remote/local 工具面与参数一致；written→uncertain→恢复须校验页面/durable result；重复请求写入幂等；W3 不覆盖 W2 |
| 生命周期 | reserved→active→settled，interrupt/continue/retry/orphan；旧 attempt、重复 callId、晚到 pre-step/result 不复活 |
| 提示词 | 21 格 + V 各阶段 + 真实/受控边界样本；单套适用合同、正文独有约束完整、当前 stop/checkpoint 准确；V 无执行卡交付假象 |
| legacy | read/replay 保留；批准、唤醒、watchdog、HTTP retry、工具与 runner 直接调用均不能产生执行副作用 |
| legacy execution gate | 冻结入口全部调用同一权威 gate；拒绝 reason 可审计；拒绝前后新增链/卡/事件/心跳/会话/发布/状态变化均为 0；V2 合法路径不误拒；历史只读不经过执行 gate |
| 子代理 | 最终有效 provider/model/effort 与父一致，取消/嵌套工具不绕过身份/写范围；不靠默认继承代码自证 |
| 人工/终态 | 待验收、待合入与 completed 分别对账；无明确人工确认不产生相应确认/完成事实 |

prompt diff 必须留 before/after、输入状态/版本、sha256、差异原因及对应事实断言。expected 表示有规格依据且事实覆盖未退；regression 包括 required/条件 schema 漂移、证据丢失、已知 stop 写 unknown、回执/路径/digest 被改写、权限扩大。仅命中“允许的字符串变化”不足以判 expected；未分类差异阻止进入依赖步骤。

禁止 skip/todo、删除失败用例、弱化断言、mock 被测生产边界、减少覆盖分母或重冻快照掩盖回归。纯渲染测试可用 fixture，须标清能证明和不能证明什么。回滚只撤销本轮自己的改动，保留用户工作树；禁止 reset/clean/purge 或批量恢复既有未提交文件。

### 6.1 主仓修复融合、工具调用与任务流转验收（2026-11-27）

**已批准补充裁决。** ① 仅 `kanban_complete` 的真实布尔 `dryRun=true` 按只读计数，不占正式 closeout 配额；身份、权限、终态及无变化失败约束仍执行。字符串 `"true"` 或其他工具的同名字段不能借此豁免。② G2 非 Host 源码证据闭合与最终 Host 事实验收分开：全部非 Host 项独立验收并经主控复验、且 G3.0 通过后，可记完整非 Host 聚合结果；21 项 Host-only 保留原分母及 W5 逐项证据要求，缺真实 Host 证据不得宣布完整 G2 PASS 或切默认 open。2026-11-30 用户进一步授权按 W3 入口滚动实施，因此完整 G2/G3.0 不再作为每个 W3 包的全局启动闸；单入口依赖、七维零副作用、V2 正向和独立审查门禁不变。

本节为原工作包的融合与验收要求，不另建实施计划。main 修复对照表是首项交付：KB 恢复映射 W3-F1；传输归一化、D 字段错误和 dryRun 预算映射 W1/W3-C；同卡重绑和恢复条件映射 W1/W3-E/W4；D 未完成时 V 等待映射 W3.0/W3-B；W2/W3 回执补齐及 uncertain 恢复映射 W1/W3-C/W4。先验证下表 C、D 两条跨入口反例，再依赖推进。

**融合基线。** 实施前记录本地 main 与隔离树当日 HEAD、共同基线、已提交及未提交差异、未跟踪源码和测试、保护项指纹。在独立证据目录登记每项故障、main 源码和回归用例、计划树现状、对应工作包、采用／已等价／冲突待裁决／无关及其理由、候选验证结果。按行为移植相关源码和测试，共享文件由主控逐处集成，保留 OCR 和用户改动；源码冻结后统一构建 lib。main 历史测试记录与候选复验分别留证。

**工具合同。** 对规划保存/恢复、阶段建卡、完成、发布、继续/重试，登记调用者、适用卡状态、绑定目标、字段提供方、允许的输入表示、执行前置、可能写入的事实及失败后的责任方和下一动作。提示词、工具说明、schema、预检、正式接收器和界面复用既有 descriptor 或服务端规则。逐入口验收如下：

| 场景 | 正向与反向验收 |
|---|---|
| A．已有清单 | 从真实保存回包驱动下一工具，分别验证本地未同步草稿、远端既有清单、可信同域 URL。区分只读、原地更新和发起开工确认。确认前复读同仓同页并校验内容和批准；错仓、异域、内容变化、缺机读清单均拒绝，不新增孤儿链卡或重复清单。本地 `wiki/queries/…` 与远端 pagePath 按来源路由；读失败指出可用来源及正确工具。 |
| B．完成工具 | descriptor、dryRun、正式完成对同一角色合同判定。只对 schema 明确且无歧义的传输表示归一化，错误保留原始字段路径；缺证据不能经转换放行。D 的绝对路径错误定位到 `metadata.worktree_dir`。用真实工具调用和计数事件验证：仅 kanban_complete 的布尔 dryRun=true 归只读；false 或省略均属正式提交。多次预检后合法提交仍有配额；无变化失败仍受限，身份、终态和权限仍受检，其他写工具不能借此标志获准。HTTP 与模型正式完成对同类错误采用同一权威处置。 |
| C．编排与恢复 | D 为 running、blocked 或 interrupted 且未合法交付时，DT 建卡尝试和对应重试预算消耗均为 0；合法交付后仅建一张父卡正确的 DT。分别取证重开链、解除阻塞、同卡新 attempt 和正式完成。按持久身份及所需 Host 活动证明重绑；旧 attempt、重复 callId、迟到结果的额外副作用为 0。界面按当前可用处置展示，服务端执行时重验。 |
| D．发布与完成 | 仅从 W2/W3 本卡匹配的持久发布记录补齐省略的回显字段；核对 descriptor、预检、正式完成及持久 handoff。显式冲突、跨卡旧回执或缺记录均拒绝。外部写入后响应丢失，分别测原内容相同、内容已变、原页不可读；按 sourceRefs、页面和 digest 对账，已写发布恢复额外写入为 0，无法确定时保持 uncertain。 |
| E．错误与取证 | 每个入口至少一条合法、一条拒绝用例；外部副作用另测重复请求与结果丢失。按同一 callId 对齐 tool/call 参数、tool/result 返回、持久事件及最终状态，记录最早失败层、前后事件与副作用差值；错误能指向修正字段、等待上游、恢复身份、对账已有写入或终止，以及何时可再试。评论、自报和单次成功响应不能代替业务终态。 |

G2 非 Host 证据闭合、完整 G2 Host 最终事实验收及 G3.0/G3-G0 聚合结论分别按 §5 登记。2026-11-30 新授权后，这些聚合结果不再一概前置于每个 W3 单入口包；具体入口仍须先完成自身影响范围的 fixture、真实接收器门禁、正反副作用证据和独立审查。完整 Host 证据由 W5 对账，聚合指标未齐不得宣告完整 G2 PASS、G3.0/G3-G0 或默认 `open`。

## 7. 本次新鲜验证及后续检查入口

本次 2026-11-25 在独立临时 DSH_HOME 运行定向测试（日志：`/private/tmp/dsh-plan-audit-vitest-direct.log`）：

```text
Test Files  9 passed (9)
     Tests  295 passed (295)
exit code: 0
```

覆盖：runtime budget、policy upgrade、completion preflight、checklist lifecycle、contract prompt matrix、resume delta、render determinism、prompt attention projection、v-orchestrator。后者 107 个用例，不能据此宣称所有旧 fixture 已迁移。

命令及环境核对：

```text
rtk npm run typecheck
> tsc -p tsconfig.json --noEmit
sh: tsc: command not found
exit code: 127

npm test -- <targeted files>  (via rtk proxy)
sh: vitest: command not found
exit code: 127

rtk proxy node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
(no output)
exit code: 0
```

原因：当前 node_modules/.bin 下无 tsc/vitest 入口；已安装包的 Node 入口可用，Node `v22.22.2`。本次未安装/修复依赖。不要把 npm 脚本失败隐藏成“npm 验证通过”。

已实际执行的定向命令，后续可复跑（临时目录独立，不指向生产存储）：

```bash
rtk proxy sh -c 'task_test_home=$(mktemp -d /private/tmp/dsh-plan-audit.XXXXXX); DSH_HOME="$task_test_home" node node_modules/vitest/vitest.mjs run --maxWorkers=2 --minWorkers=1 tests/domain/runtime-budget.test.ts tests/domain/runtime-policy-upgrade.test.ts tests/domain/completion-preflight.test.ts tests/services/checklist-lifecycle.test.ts tests/roles/contract-prompt-matrix.test.ts tests/roles/contract-resume-delta.test.ts tests/roles/injection-render-determinism.test.ts tests/dispatcher/prompt-attention-projection.test.ts tests/dispatcher/v-orchestrator.test.ts'
rtk proxy node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
rtk git diff --check
```

后续扩展验证按改动选现有测试及新增反例：`tests/routes/kanban-http.test.ts`、`tests/services/{runtime-tool-policy,delivery-worktree,contract-publication-production,contract-publication-production-fix3}.test.ts`、`tests/domain/{v2-admission,kanban-service-phase-card,human-acceptance}.test.ts`，以及 planning 保存/恢复、role guard、真实 runner/followup 和历史回放测试。不要复述旧文档中互相矛盾的“834/836、剩余19”作为当前结果。

本次仅改文档，未运行 lint（package.json 无 lint 脚本）、全量测试、build 或生产 Web。后续修改构建源时必须实际运行 typecheck、相关测试、build 并核对 lib；若 npm 的 .bin 仍缺失，可核实已安装入口后依次执行 `node node_modules/typescript/bin/tsc -p tsconfig.build.json` 与 `node scripts/build-client.mjs`，保存原始输出/退出码；这里不宣称已验证这两条构建命令。

后续验证节奏按风险分层：每个工作包先跑能证明行为变化的定向红测，再跑定向绿测；子阶段末跑登记的相关测试集；全量测试固定在 W3.0 分母冻结后、W3 中段门禁和源码冻结后三个节点。每个节点均保存原始输出和退出码；构建只在源码冻结后统一执行并核对 `lib`。不得以减少测试频率替代阶段门禁，也不得因局部红绿通过跳过相关集或最终全量。

## 8. 逐项拍板登记

每项独立决定，不把多个公共接口变更合成一次批准。2026-11-25 八项均已由用户明确确认；第6项按§8.1修订后的单真源方案批准。本轮仅记设计决定，不立即修改业务配置、工具或生产数据。

| # | 决策 | 推荐与影响 | 状态 |
|---|---|---|---|
| 1 | V2 建链准入 | 验收期 acceptance，W5 达标后正式默认 open；open 仍要求需求/策略批准及有效 readiness，acceptance 另要求逐链验收收据。切换以 G5 明确证据为条件 | **已批准：acceptance → 达标后 open** |
| 2 | legacy 历史数据 | 全部停止执行，保留历史只读/回放；保留共享日志所需解码，不迁移存储、不删历史事件 | **已批准：历史只读和回放** |
| 3 | W2 prefetch 工具 | 核对真实消费；所需资料有稳定替代输入/读取入口后从 V2 移除，否则保留并登记原因 | **已批准：有替代证据后移除** |
| 4 | PT 的 reviewPage 别名 | 新交付统一 artifacts_path + review_evidence；移除新交付顶层 reviewPage 别名，历史仍可解析。减少两种产物位置，但改变公开交付 schema | **已批准：新交付统一 artifacts_path，历史兼容** |
| 5 | local_w_write 参数 | 移除模型必传但实现未使用的 pagePath，只传 content；服务仍派生并返回绑定路径。减少一个模型猜字段点，但改变公开工具参数 | **已批准：只传 content，系统生成路径** |
| 6 | TDD 规划输入与执行真源 | 保留规划阶段的来源事实；经校验批准形成 policy，由 P 形成并采纳 plan。执行期全部 TDD 判定统一读当前 policy/plan，禁止回退 SpecCard.tddPlan 或原始清单；关闭旧工具及内部修订旁路。历史只读按第2项保留 | **已批准：修订后6A，执行裁决统一当前合同** |
| 7 | HTTP 与模型正式完成的失败裁决 | 统一权威门禁：可修正字段错误返回明细；D descriptor、后续 checklist 等硬闸失败按同一规则 blocked。dryRun 仍只读；不增加人工绕过入口 | **已批准：A，统一权威失败裁决** |
| 8 | 人工操作授权边界 | 按单人本机管理员模型实施及验收；不新增链 owner 级授权，不把结论扩展为多人隔离保证 | **已批准：A，单人本机管理员** |

第1项取消“默认永远 closed”的保留取舍；验收未完成仍不提前开放。第2项取消本轮物理断代选项；后续若要迁移存储，另行明确授权。第3–8项按已批准边界纳入实施与验收；不得重复索取相同方案确认。全部拍板完成不等于代码或运行验收已经完成。

运行验收还依赖：实际宿主加载目标构建、真实链可合法恢复、必要人工场景和合入确认。设计批准不等于本次允许部署、恢复生产链或代确认验收/合入；这些动作核对实际执行授权。缺现场证据只记待验收。

### 8.1 第6项源码复核：规划输入保留不等于运行兼容

**结论：** 保留规划输入与关闭旧修订工具在职责上不矛盾；但当前源码确有 V2 运行仍读取旧 SpecCard TDD 副本的残留。只取消工具注册不足以达成单真源，原“保留现有验证门禁”必须改为“保留验证职责，把 V2 裁决来源迁到当前正式合同”。本节修订方案已获用户确认，纳入既有实施计划；本轮只记方案，不自动启动业务代码实施。

证据：
- `src/domain/planning-policy-candidate.ts:6`、`src/domain/planning-checklist.ts:320`：planningChecklist.tddPlan 提供 runner/source/argv、依赖、环境影响及 docs-only 事实，参与生成和校验待批准 policy；不是无用旧字段。
- `src/routes/prefix-router.ts:504`：V2 建规格卡仍把 checklist.tddPlan 复制到 SpecCard。
- `src/services/kanban-provider.ts:283`：checklist hook 的 tddPlanOf 仍读取 card.tddPlan，未在该读取点排除 V2。
- `src/services/checklist-lifecycle.ts:252`：根据该副本判断 docsOnly/tdd.skipped，且发生在 V2 分支之前。
- `src/domain/role-contract.ts:520`：V2 D 的 tdd 对象采用 items 且 additionalProperties=false；不是旧 tdd.skipped 形状。
- `src/domain/kanban-service.ts:3512` 的 amendSpecCardTddPlan 是内部写入口；仅在主会话隐藏工具不能证明该旁路已拒绝 V2。
- `src/domain/kanban-service.ts:5879` 已把旧 gateHook 排除于 V2；此处是已完成的分流，不应误报旧执行 gate 仍普遍控制 V2。

本次局部探针调用当前 lib 的真实 evaluateChecklistLifecycle 和 describeRoleDelivery，传入最小隔离领域事实，不写生产或文件。相同 V2 handoff/任务/checklist，只改变旧 TDD 副本：

```text
legacy docsOnly=true -> {"ok":false,"reason":"checklist-tdd-skipped-missing: docs-only TddPlan requires tdd.skipped.reason"}
legacy plan absent -> {"ok":true,"validator":"local"}
V2 descriptor tdd keys: items; additionalProperties: false
Focused assertions: 5/5; exit code: 0
```

这证明旧副本能影响 V2 checklist 的局部裁决，不证明整条真实链的完成/失败；完整 gate 还需执行集成测试。另需核对 `kanban-provider.ts:490` 对零 automated item 的拒绝：docs-only 已在正式 policy/plan 中存在，合法完成路径必须明确，不能简单删掉这一拒绝或沿用旧 skipped 字段绕过。

**第6项已批准的执行边界：**
1. 规划阶段保留原始需求、runner 证据、依赖/环境影响；通过已有批准流程进入 policy，P 生成并按规则采纳 plan。输入字段沿用既有结构，不因此赋予它第二份执行权威。
2. 采纳之后，运行 preflight/checklist/runner/完成 gate 的命令、方法、docs-only/approved-gap 判定与范围只读当前正式 policy/plan；原始清单和 SpecCard 副本仅作来源证据/历史显示，不能 fallback，也不能参与另一套执行判定。
3. 在 V2 的工具注册、工具执行与 service 内部入口均关闭旧 SpecCard 修订旁路；正式修订产生新的受批准合同版本，完成、续跑和返工都刷新该版本。
4. 保留验证能力，不把旧实现逐行保留当作“门禁保留”。遇正式合同缺失/矛盾时明确拒绝，不通过读取旧 SpecCard 或跳过检查补成功。
5. 反向验收：固定 active policy/plan，改变旧 SpecCard.tddPlan 或原始清单副本，V2 裁决不得改变；正式合同经合法修订后，裁决按新 refs 生效。覆盖 automated/docs-only/approved-gap、缺合同、旧修订入口拒绝及恢复/返工。
6. 不删除已批准历史只读解码；不新增一套持久事件/状态，也不擅自扩大既有 docs-only/人工验收放行条件。若现有正式合同无法表达必要验证义务，列具体字段缺口后再定，不加回旧真源。


## 9. 完成定义与文档使用

- 源码实施完成：适用工作包门禁、行为登记及回归证据齐全；受保护工作树未覆盖；没有未解释 diff 或新增失败。第8节八项决策均已确认；现场证据或新增范围缺口仍需如实登记，不将其伪装为已验收。
- 运行验收完成：目标构建已加载，真实 V2 各阶段/恢复/发布与子代理证据齐全。
- 全链完成：必要人工验收与合入流程实际完成，服务端终态一致；pending-human/blocked/unavailable 不是 pass。

`PROGRESS.md`、`BLOCKED.md` 保留历史记录，本次不改；它们旧状态不能推翻本文件本次审计。后续实施在原目录更新这两个文件，以“包、证据、未完成项”记录；不另开计划。其他三份 prompt/baseline/legacy 支撑文档只作取证线索，不按其中过时步骤自动执行。

下一步从 W0 的现场/输入基线补齐开始，再推进 W1；不要重做 P1–P4，不先删 legacy，不为快照好看削弱合同、来源追踪或恢复门禁。

## 10. 全链路预期效果、确定性指标与目标评分

### 10.1 预期交接效果

| 交接 | 实施后应达到的行为 | 解决的痛点 |
|---|---|---|
| 澄清保存→批准建链 | 保存/恢复同一清单和批准身份；缺合同、过期批准或未就绪明确拒绝，无孤儿链卡 | 保存成功假象、重启后丢绑定、误建 legacy |
| V→P/PT/W2/D/DT/W3 | phase admission 决定角色/模式/依赖；V 只写任务意图，系统追加当前角色合同 | V 的 goal/increment 冒充 worker 交付要求、重复或错阶段建卡 |
| P→PT 或 W2 | 严格 plan/risk/decision/checklist 正式完成；按真实评审决策分流，PT 拒绝进入定点返工 | 多层字段串行猜错、comment 假交付、错误跳评审 |
| PT→W2→D | 采纳当前受审 plan；W2 发布受绑定回执；D 读取同一批准 plan 和稳定 worktree anchor | 旧计划与新卡混用、发布路径猜测、执行目录漂移 |
| D→DT | 接收当前 plan 下的提交、runs/assessments、checklist 证据；DT 审精确 currentTarget/codeDigest | 自报测试当事实、评审错版本、旧证据复用 |
| DT→人工验收→W3 | 通过评审且必要人工场景完成后进入 W3；拒绝则新返工卡和复审，旧接受结果不背书新代码 | 未经验收直接归档、返工后沿用旧评审 |
| W3→合入→完成 | 发布重试核对持久回执/页面 digest；人工确认合入并验证后才 completed | uncertain 后重复写、W3 done 假冒整链完成 |

### 10.2 首卡、续跑、重派/返工卡提示词

| 场景 | 必须可见的事实与下一步 | 验收边界 |
|---|---|---|
| 首卡 | 角色目标/范围、批准 refs、适用合同/骨架入口、依赖交付、写范围及执行证据要求；P/PT 尚无 adopted plan 可明确标预期缺省 | 各适用事实完整；不得把预期缺省误判为故障；D 必须先有持久 anchor |
| 同卡续跑 | 当前停因和上次停因分开，最新 checkpoint、当前 issues、稳定角色规则、同卡任务身份；人工备注单独标注 | 不隐藏已知 stop，不复活旧 attempt；已持久发布内容不盲写 |
| 同卡重派/新会话 | 同一 task 的合法新 attempt，以及 round 是否变化；从持久事实重建合同、已完成副作用与恢复方向 | 不假装旧会话记忆/进程仍在；round/预算重置只能来自合法运行事件 |
| 新返工卡/替换卡 | 新旧 task 关系、原评审问题、当前未解决项、批准合同/最新 target、保留和重验范围；D anchor 按正式返工路径建立 | 新 task 不等于 initial：替换卡可有 resume 语义。禁止跨卡借用旧 attempt/旧审查结论 |

基础 21 格为7角色×3渲染场景，不覆盖所有重派方式。W0/W1/W3.0 须另登记同卡重派、新会话、reworkOfTaskId 与 replacementOfTaskId 的实际边界用例；不得把“21格齐全”当这些路径已验收。

### 10.3 可确定验收的指标

下列是实施后的**目标断言**，不是当前测得结果。100%/0均限定冻结用例集及采集到的真实样本；不能外推任意输入、任意模型或长期生产故障率。

| 指标 | 目标 | 证据 |
|---|---|---|
| 基础提示词矩阵 | 21/21，另有重派/替换边界登记 | 实际渲染、buildContext/followup 样本、来源/hash |
| 合同冲突 | 每份 prompt 适用合同1份；冲突 required 0处；三个主区标题各1次 | descriptor 对照 + 结构/正文检查 |
| 适用事实覆盖 | present/total=100%；独有任务约束丢失0条 | 冻结事实清单，去重前后逐项对账 |
| 恢复真实性 | 已知 stop/checkpoint 正确呈现100%；旧停因冒充当前0次 | 当前中断、continue receipt、发布记录对照 |
| 交接正确性 | 角色/模式/依赖/refs/target 匹配100%；重复阶段卡0张 | phase receipt、handoff、currentTarget 与状态事件 |
| 完成与质量闸门 | 缺必需证据推进0次；dryRun 业务副作用0次；comment 单独推进0次 | 真正工具/HTTP/接收器及 gate 反例 |
| 执行生命周期 | 旧 attempt/重复 callId/迟到结果造成额外副作用0次 | round/attempt/use/result 事件和实际副作用计数 |
| 发布恢复 | 同一已落盘发布的 uncertain 恢复额外写入0次 | 持久 written/result、页面 digest、writer 计数 |
| legacy 分层退休 | 异常未完成 legacy 所登记执行入口新增会话/建卡/发布/状态改写0次且默认看板不可见；完整终态 legacy 历史回放可读 | 唤醒/调度/HTTP/工具/runner/watchdog 入口证据；分类清单与只读取证脚本 |
| 标准 W2 样本长度 | 8508→不超过5000约降41%；body 5181→不超过1000约降81% | 仅在W0复核旧测量成立且事实覆盖不退时计达标；不推广为全局阈值 |

“模型首次正式提交成功率”“无人干预跑完比例”“恢复成功率”“长时间无卡死”须另收生产样本和时间窗口；当前无足够数据，不能给成功率承诺。建议 W5 后另建运行统计，区分模型字段错误、环境失败、真实质量驳回与计划内人工等待。

### 10.4 百分制评估

**条件工程预估：85/100（目标覆盖约85%，不是85%生产成功率）。** 八项决策已收敛；分数仍以前述方案实现且W0–W5全部按证据完成为条件，决策改变后重估。评分基于以下公开权重，由审计判断赋分，没有统计学精度或已实现完成度含义。

| 维度 | 权重 | 预计得分 | 扣分理由 |
|---|---:|---:|---|
| 提示词完整、一致、可执行 | 25 | 23 | 模型理解/遵循及任意历史正文语义无法由模板完全保证 |
| 角色交接与链路闭合 | 20 | 18 | 人工入口语义/公共工具取舍已定，真实执行及等待边界仍需证明 |
| 中断恢复、重派及副作用幂等 | 20 | 16 | 宿主进程、外部系统和极端崩溃窗口缺长期故障注入数据 |
| 质量与证据把关 | 20 | 19 | 闸门能核验证据，不能证明批准需求与测试本身覆盖所有缺陷 |
| 运行可观测与长期稳定 | 15 | 9 | 一条真实链闭环不足证明长期、多链并发、升级/重启可靠性 |
| 合计 | 100 | 85 | 剩余15分集中于长期运行验证、故障注入和模型/需求不确定性 |

分数不由295/295测试换算。当前真实目标达成率未量化；W5后仍需在明确样本/时间窗下统计闭环率、恢复率、首次合法交付率与卡死率，才能讨论运行效果是否达到预期。计划内人工验收/合入等待不算系统卡死，非法自动越过也不算效率提升。

## 11. Legacy 清理程度、删除/保留清单与百分制口径

### 11.0 用户授权修订：legacy 分层退休（2026-11-27）

本节是用户对本计划原第②项及 §11 历史数据口径的明确范围调整；其余七项继续有效。后续若需物理清库、迁移生产存储、重写历史 seq/digest 或删除原始事件，必须另行列出不可逆风险并取得明确批准，本轮不执行。

**完整终态 legacy 需求链。** 必须同时满足：已有明确链终态事件；必要人工验收/合入要求已满足；无 active attempt、active session、心跳、待发布、uncertain publication、待处理 blocked/interrupted；历史 replay 可完整成功。处理为保留只读查看和历史回放，保留旧链、任务、handoff、事件原文、seq、refs/digest，以及解码所需最小 reader/types/UI 只读映射。不得提供执行按钮、重新调度、重试或恢复成活动任务；event log 保持 append-only。

**异常未完成 legacy 链。** 非终态或无法证明终态的 legacy 链，包括 blocked、interrupted、failed、ready/running、重试耗尽、stale attempt、孤儿任务、缺批准、缺交付、publication uncertain、会话或执行身份无法闭合的链。处理为从默认看板、活动投影、调度、恢复、重试和工具执行面移除；原始 event log 保留；通过派生分类或只读取证脚本查询，不新增持久事件或状态机。兼容面只保留“识别并拒绝执行/排除活动视图”。

**旧 V2 链。** policy=10、历史合同版本或缺失新字段均不自动判 legacy。必须按真实协议、身份与持久事实分类；不得补假 anchor/approval，不得擅自归档。无法证明完整终态时列入异常/unknown 并 fail-closed，不复活执行。

**新增冻结分母。** W3.0 的 20 个执行入口、31 个互斥 legacy 专用单元、11 条 V2 旧裁决边及其 fixture 分母继续冻结。legacy 分层退休另行登记：完整终态保留链数、异常未完成退休链数、unknown 链数、需要只读 reader/types/UI 映射数、需要迁移的异常执行测试数。分类项只追加稳定编号；不得用分类减少原分母，也不得把共享只读/V2 代码计为可删执行单元。

**实现与验收边界。** W3-G0 和 F2 按本节分层口径执行。代码兼容矩阵必须区分完整终态只读消费者、异常执行专用分支、共享 V2/只读能力。共享代码只有在调用者、动态注册和只读/V2 消费者均确认清零后才可删除。测试必须新增完整终态只读回放、异常未完成默认不可见、异常未完成全执行入口拒绝且副作用为 0；旧执行测试改为拒绝/排除断言，不得 skip/todo、删断言或缩分母。

### 11.1 结论与计分

八项决策均已确认，其中第②项按 §11.0 分层退休。本计划目标是 **异常未完成 legacy 执行模式清退100/100，完整终态 legacy 只读回放保留100%，新V2对旧执行规则的裁决依赖为0**。该100分是实施验收目标，不是当前已完成比例；整体目标覆盖预估85分与本节的legacy清退度采用不同口径，不互相替代。

| 维度 | 满分 | 满分条件 |
|---|---:|---|
| 建链与规划激活 | 20 | 所有生产建链/恢复激活入口只能创建受信任V2；旧输入不得悄悄激活legacy；异常未完成 legacy 不产生残留链卡 |
| 调度、恢复与副作用入口 | 20 | V唤醒、tick、重启协调、watchdog、HTTP、主会话工具、runner/内部写入口均拒绝异常未完成 legacy 执行；完整终态 legacy 只读；新增执行副作用0 |
| 活动提示词与角色流程 | 20 | 旧prompt/旧阶段指令不再进入活动会话；首卡、续跑、同卡重派、新返工/替换卡均使用当前V2合同 |
| 接收器、TDD与完成裁决 | 20 | 旧receiver/fallback不参与V2；SpecCard旧副本不能改变V2裁决；命令、方法、版本、证据都来自当前正式合同 |
| 旧工具面及专用执行代码 | 20 | 已登记的异常执行工具/旁路退出活动面；无剩余消费者的legacy专用执行符号物理删除；完整终态只读及共用V2能力保留且来源统一 |
| 合计 | 100 | 五类全部满足，并有正反向生产入口证据 |

W0/W3.0先冻结每类登记项和预期，评分可按已验项/登记项折算该类20分；出现任何可使legacy实际执行、V2回退旧裁决、历史回放损坏的反例，即不得宣告清退完成，无论折算分数多高。

**物理删代码率不能直接等同100分。** 当前尚未完成逐符号归属盘点，不能给“已删/将删全仓legacy代码90%”之类伪精确数字。后续分别登记：
- 专用执行代码删除率＝已删除的基线legacy专用执行单元数 / 已冻结的应删除单元数；目标100%，零分母单列不适用。单元按整文件/函数/分支互斥登记，不重复计数；不能删测试或更改分母达标。
- V2运行依赖清退率＝已移除的基线旧裁决读取/执行边数 / 已冻结应移除边数；目标100%，并以反向测试补足静态分析盲点。
- 历史记录删除目标＝0%；不purge、不重写旧seq/digest、不为了减少legacy关键词删历史资料。
- 完整终态 legacy 回放成功目标＝100%；异常未完成 legacy 默认活动面可见目标＝0。
- 完整终态历史 reader/types/UI只读映射按消费者保留；异常执行专用映射在消费者清零后退出；不要求全仓legacy字符串或旧格式类型清零。

### 11.2 明确删除或退出活动路径的内容

| 项 | 处理边界 |
|---|---|
| legacy建链和规划激活分支 | 删除prefix-router旧建链分支及service静默缺版本建链行为；先保证结构化清单/批准生产者可用；已有完整终态链只读解码保留 |
| legacy角色指令 | 无消费者后删除`src/dispatcher/legacy-role-instructions.ts`；task-context的legacy正文/交付段/resume分支、phase-model与v-orchestrator旧指令路径同步移除 |
| 旧派发/重试/恢复旁路 | 删除异常未完成 legacy 的 runner/failed 重派等活动路径；AgentRunner等共用模块本身不整体删除；V2错误走现有runtime/blocked协议；完整终态链不进入执行入口 |
| 旧交付receiver与schema复制 | 活动执行只接受V2 descriptor/正式接收器；旧PT reviewPage别名不再作为新交付形状，历史解码保留 |
| 旧SpecCard TDD修订/预检 | 移除活动工具及内部修订旁路；迁掉checklist等对SpecCard.tddPlan的执行读取；仅供旧执行的gateHook/辅助函数在消费者清零后删除 |
| 旧W1/w:file活动流程和tdd_bootstrap | 退出活动阶段、工具及路由；不按bootstrap单词误删V2计划的正式准备步骤 |
| 旧W发布方式 | 移除legacy W按模型pagePath走wiki_write的活动发布路径；保留V2发布服务所需读写端口；local_w_write改content-only |
| 旧输入/旧KB页恢复执行的兜底 | 不能根据旧页拼出一份假批准合同继续启动；允许读取来源资料，但重新激活必须走正式V2准入 |
| W2 prefetch | 按第3项条件处理：替代读取证据齐全后移除；否则保留合法资料读取能力并说明。W1旧阶段仍须退出，不因工具保留恢复旧阶段 |

专用文件/符号的最终删除清单在W0/W3.0按真实引用冻结；共用函数先迁移必要功能，不凭名称全删。工具“隐藏”不能替代内部执行入口封口；对已经无消费者的legacy专用执行代码，也不能只留一层永不触发的if而称已物理清理。

### 11.3 明确保留的内容

- 完整终态 legacy 的旧链/旧任务/旧handoff/旧事件原文、seq和refs/digest；用于查看、审计与历史状态重放。
- 解码完整终态记录所需的旧字段、事件种类、状态/mode类型、只读展示映射。failed/triage/align/file等历史值可以被读出，但不得因此提供旧执行按钮或重新调度。
- 异常未完成 legacy 的原始事件仍保留，供派生分类和只读取证；其活动投影、执行入口和恢复兼容不保留。
- planningChecklist.tddPlan的有效规划输入、prefetch-manifest资料证据、正式Contract policy/plan及其版本、P的artifacts_path。
- checklist生命周期核对、真实验证和证据门禁、D worktree anchor、DT精确target、发布回执、人工验收/合入确认、runtime policy升级等V2有效能力。
- 公共底层能力：Wiki读写端口、会话/runner通用设施、被V2仍真实消费的工具/校验器。名称或输入结构较旧，不自动等于legacy执行模式。

### 11.4 真正要盯住的验收点

1. **全部入口封口。** 不能只看dispatcher；V事件唤醒、启动恢复、watchdog、HTTP retry、主会话/嵌套工具及service直接写入都要有异常未完成 legacy 拒绝且无副作用的证据；完整终态 legacy 只能通过只读入口。
2. **共享事件库仍能启动和回放。** 先保读，再停写；完整终态 legacy replay 成功；异常链分类可从原始事件重建；不清库，不因删类型导致整个看板无法加载。
3. **执行真源确实唯一。** 固定当前policy/plan，改变旧SpecCard/原始清单，V2裁决不变；缺正式合同拒绝，不回退；docs-only/approved-gap合法路径要真实验到。
4. **旧V2链不等于legacy链。** policy=10或历史合同版本不自动判legacy；能否合法恢复按其真实协议和身份确认，不补假anchor/approval，不擅自归档。
5. **提示词、工具与接收器同步。** 旧工具退出后角色仍有正式读取/修订/发布入口；首卡、续跑、重派及返工不能引用已删除字段和工具。
6. **验证覆盖真实执行。** fake legacy e2e、改version标记、纯renderer快照都不能证明全链V2；fixture迁移先于收紧入口，保留原行为要求或明确改为拒绝/只读断言。
7. **清理不弱化质量。** 不靠取消TDD/checklist/评审/发布门禁换流转；缺证据不能推进，必要人工等待不能伪装completed。分类不能把无法证明终态的历史链当作只读安全链。
