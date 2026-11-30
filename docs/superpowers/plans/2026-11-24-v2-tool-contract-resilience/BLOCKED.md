# BLOCKED

## 2026-11-27 状态快照（历史记录；当前状态见下节）

- **本节是 2026-11-27 历史快照。** legacy 分层定义与八项决策继续有效；2026-11-30 用户另批准 W3 按入口滚动推进，完整 G2/G3.0 不再是每个 W3 包的全局启动闸。当前顺序裁决见文末。
- **历史计数 29/30/4 已于 2026-11-30 按冻结行逐项纠正。** 当时列出的新增关闭量为 W2 4、PT artifact 3、W3 guidance 1、D checkpoint 1，合计 9；从冻结 21/38/4 应得到 30/29/4。后续 S2 coverage 2 格与真实 execution-obligation 3 格均由独立复审支持。当前严格行账本见下节。
- DT rework原10s时序风险仍开放：两次完整22/23，focused9218ms，最终串行23/23；不能将最后一次成功视为根因已解，下一步分段性能取证，不调阈值。
- 本日预算正确性包已独立PASS并经主控复验（32/32，typecheck0；独立另71/71回归），仅实际布尔complete dryRun归只读，无新持久字段；下文“预算待main对照验证”已由此更新。构建尚未冻结，Host加载与W5仍未验。
- D等待包业务目标2/2、9文件回归263/263、13 fixture消费者362/362；独立审查 PASS WITH FINDINGS，Critical/High=0。reserved W3 gate spy失败根因为沙箱 `/bin/ps` 生产准入探针不可执行，提权隔离复跑通过，未保留mock。剩余 Medium 仅是证据措辞与完整 worktree manifest 披露，不阻塞 D 行为；最终构建前必须补正。
- jsdom当前是已声明lock25.0.1安装残缺，非新增依赖需求；共享依赖不动。离线精确缓存齐备，临时恢复/9个client suite验证正在实施；在实际结果前不关闭环境阻塞。

- G2 源码实施放行尚未证明：16 CLOSED 为前次独立复核；第二轮实施者报告 21 CLOSED / 38 PARTIAL / 4 OPEN，报告已完整落盘，现正独立复核；不提前采用实施者计数。
- 新批准解除 Host-only 对源码实施的单独阻塞：全部非 Host 项独立验收并经主控复验、且 G3.0 通过即可 W3；Host-only 21 仍保留原分母与 W5 证据要求。完整 G2 PASS 及默认 open 仍禁止提前宣告。
- 仅 kanban_complete 真实布尔 dryRun=true 可归只读，正式 closeout 配额增量0；身份、权限、无变化失败仍约束。实现等价性待 main 对照及跨入口测试验证。
- main 修复对照、候选源码冻结、lib 重建指纹及保护项复核尚待完成；不构成需要用户重复授权的阻塞。
- 真实 Host 加载、同链 event log/session 及人工验收：pending-human/unavailable；本轮不部署、不重启、不代批准。

## 2026-11-30 当前裁决

- **G2 非 Host 严格行账本：38 CLOSED / 21 PARTIAL / 4 OPEN。** 冻结基线为 21/38/4；14 个精确行变更后为 35/24/4，P T1 独立复审并由主控复验后关闭 `R-p.target.plan-coverage@p/initial`（36/23/4），PT body 包独立复审 PASS WITH FINDINGS（Critical/High=0）后关闭 `F07.task.body@pt/rework` 与 `F07.task.body@pt/resume`（38/21/4），共 17 个精确变更。63 行分母不变；此前 29/30/4 与其后 31/28/4 均少计 1 个 CLOSED。当前账本与算术核对：`/private/tmp/dsh-v2-resilience-xbisgw8r/g2-pt-body-20261130/ledger/`（前序 `/private/tmp/dsh-v2-resilience-xbisgw8r/g2-ledger-current-20261130-p1/`）。
- **分母不变：** 21 个角色/场景格、599 条适用事实、84 个原始缺口＝63 个非 Host + 21 个 Host-only。最新账本有 25 条非 Host 未闭合；21 个 Host-only 继续留 W5。
- **完整 G2 仍 BLOCKED。** 全部 63 个非 Host 项独立验收并经主控复验、21 Host-only 真实证据齐全前，不宣告完整 G2 PASS 或切默认 `open`。依新裁决，该聚合门禁不阻止已通过自身门禁的 W3 单入口实施。
- **G2 S2 execution-obligation 三格已关闭（仅限非 Host 证据）：** D initial/rework/resume 都经注册 `kanban_capture_tdd_red`、真实 Node assertion 子进程、生产 ContractExecution/KanbanService 持久化及 FileEventStore reload；RunRecord 完整身份元组、assessment、resume request→新 attempt 与实际 worktree HEAD 均已独立复核。报告：`/private/tmp/dsh-v2-resilience-xbisgw8r/g2-real-red-path-audit/repair-review/report.md`。
- D wrong-target 反例仍只覆盖 resolver-level rejection，未宣称覆盖完整 D service/tool receiver。它不改变以上冻结账本计数。
- 主控 fresh 定向回归：3 文件 106/106、exit 0；`git diff --check` exit 0；全量 typecheck exit 2，10 条诊断仍集中于 I19 legacy gate/startup 文件，未落在 S2 测试。
- **其他阻塞保持：** 完整 W3.0/G3.0/G3-G0 未通过。**I19 的 trust-root High 已在第三轮修复（receiver 私有信任边界 + 私有 event store 槽 + 原型/读取器身份校验 + fail-closed），主控门禁 40/40、108/108、提权 AgentRunner 98/98、typecheck exit 0、diff-check exit 0 均已复跑通过；独立复审结论到达前不宣告 I19 封口**，依赖该信任根的入口（I04/I05/I07/I08/I12）同样在复审通过后才可接线。无依赖入口可按滚动授权推进。docs-only/approved-gap 需要既有 `task/gate-passed` 持久 payload 扩展，未获该持久格式差异授权前仍只阻塞该子项。真实 Host、加载、人工验收及合入仍为 pending-human/unavailable。
- **I19 封口（2026-11-30 更新）：** 第 2 轮独立复审 **PASS WITH FINDINGS（Critical 0 / High 0 / Medium 1）**，无阻断项；trust-root High 与此前的原型/私有槽缺口均已关闭。残留 Medium：导出的纯函数仍可被调用方用手造事实推出 `admit`，生产接线不用它；已加「单一生产调用点」守卫用例把误用变成可回归的红线。**I19 依赖入口（I04/I05/I07/I08/I12）解除接线阻塞**，下一包 W3-G0-WAKE 已在实施。

## 2026-11-30 新增阻塞与限制

- **沙箱内 `agent-runner` 16 项失败属环境限制，不是回归。** 失败集中于跨实例 session admission，日志显示 `/bin/ps` 返回 `EPERM`；提权复跑 `agent-runner` + `session-admission-faults` 为 **98/98，exit 0**。**禁止**因此改动 session-admission 逻辑、重试或归属策略，也不得把沙箱失败登记成既有失败分母。
- **运行时工具账本不能代表完整工具副作用。** 目标 worker session 158 对顶层调用、98 对 PTC 子调用，而 `runtime/tool-used` 只覆盖 94/158 顶层调用、PTC 子调用无独立 runtime tool 事件。W5 与任何验收结论都不得据此宣称工具副作用已全部持久化；补齐需要新增持久事件/lineage，属未授权范围。
- **「完成接收器降负」包 W3-C-ERGO 的边界。** C1/C2/C3/C4/C5 只改诊断质量与「模型不必回显系统已持有的事实」，**不改**公共 schema、descriptor `required` 输出、权限矩阵、持久事件格式或 legacy 语义。C4 只在持久发布记录存在、且 task 与 phase 双向匹配时补齐缺省字段；显式模型值仍以现有回执校验裁决，冲突照旧拒绝。若实施中发现必须改 descriptor `required` 才能成立，则停该子项并列具体差异。
- **主仓异常审计的归因边界。** 目标 session 未证明发生插件重启或 provider 故障（`turn/end` 错误码只有 `UNKNOWN`）；`RATE_LIMIT`/`SessionAlreadyOwnedError`/stale-reclaim 属其他链，不得并入。任何据此扩大到重试分类、新持久 condition 或 Host 缺席恢复语义的提案，仍需单独批准。

## 2026-11-30 待用户裁决（不阻塞本轮其它包）

- **中继恢复入口的形态（用户 2026-11-30 明确要求记下后续跟进）。** 用户判定：出现「中继」任务状态时，不采用 `/kanban-continue` 在主 agent 注入提示词续跑；应在对应角色卡对话里直接恢复 running。当前源码事实：恢复凭证绑定链 owner 会话（`src/services/runtime-control.ts:237-249`），角色会话无法发起恢复。**本轮未实施，也不得在未获裁决前顺手改成「角色会话可恢复」**：那会改变谁有权恢复一张卡的授权判定，并触及 owner 会话语义、续跑说明来源、W4 恢复摘要与 W1 真实停因保留。问题项：`docs/issue-checklist/relay-resume-in-role-session-2026-11-30.md`（状态：待用户审阅）。裁决点：①触发形态（角色会话直接发言 vs 显式确认）；②主会话 `/kanban-continue` 保留为兜底还是移除；③凭证来源是否需要扩展会话事件；④与看板 continue / Ask Me 批准路径是否统一为同一套同卡恢复流程。

## 2026-11-30 生产取证后新增的待裁决项（只登记，不实施）

- **`closeout-missing` 空转中断（生产 12/20 次，占 60%）。** detail：「会话空转结束，既没有完成也没有正式阻塞」。这是「卡住不流转 / 死锁 / 原地打转」的主因之一。修它要改中断判定与恢复语义，**超出已批准范围**（会改中断分类、恢复策略与可能的持久事实）。只登记，等用户裁决方向。
- **合法 V2 链被重复重唤醒（目标链 2 天 47 次）。** 链已 `runtime/interrupted`，但每次插件重启都被 startup 补扫重新唤醒，每次都推进不了。与 legacy 清退无关，需要单独定义 V2 的停滞恢复语义（例如：已中断的当前 phase 是否还允许 re-wake）。同样只登记。
- **stale-attempt 的工具层频次仍属「未证实」。** 生产事件与插件日志里频次为 0，但工具级错误只落在会话流，本轮未做 worker 会话全量解压比对。**不得把「日志里没有」写成「不存在」**，也不得据此放宽候选已有的 settled-attempt 取消防线。
- **参数超限在生产证据中未证实。** 全量事件扫描未发现参数长度/体积超限类拒绝；已知真实上限是每工具每轮 50 次调用预算。若用户遇到的是具体某次超限，需要该次的链号、任务号与原始报错短摘要才能定位，不得凭猜测改预算或 schema。

## 2026-11-27 legacy 分层退休：真实阻塞与未知

- **分类盘点已完成；入口源码退休按 2026-11-30 授权滚动推进。** 生产事件基线 2,451 条 / 21 链 / 129 任务 / 0 坏行；只读审计分类 12 完整终态 legacy、6 异常未完成 legacy、3 旧 V2、unknown 分类 0。证据 `legacy-retirement-20261127/legacy-retirement-inventory.{md,json}`。其中可删执行单元 0、目标上限 18 是旧快照数据；实施前须复核当前消费者，不能当成今天的完成数据。
- **旧快照中 G2 曾阻止 W3 源码实施，当前顺序已调整。** 最新账本 38/21/4，25 个非 Host 未闭合，21 Host-only 留 W5；完整 G2 与 G3 的最终门禁不变，单入口是否放行由本入口依赖和证据裁决。
- **W3.0 原分母未完成封口。** 既有 20 入口 / 31 单元 / 11 V2 旧裁决边继续冻结；仅 I06 已知 sealed，多数入口 pending/unknown。新增 legacy-retirement 分类分母不得替代或缩减这些分母。
- **完整终态只读面尚未证明。** 需要逐链实际 replay、reader/types/UI 消费证据和只读入口；仅链 status=completed 不足以证明无 active attempt/session、无待发布/uncertain、无待处理异常。
- **异常未完成活动面尚未证明剔除。** 需要真实默认看板不可见测试及全执行入口拒绝、拒绝前后零副作用证据；按钮隐藏、文案删除或状态筛选不算执行封口。
- **I19 startup re-wake 仍有实际执行证据。** 生产日志中异常 legacy `ch_1_mvuksyb9` 仍被执行中链重唤醒；按新授权优先处理，但该入口须先解决自身 trust-root High、V2 正向及七维副作用证据。该链另含 blocked D/DT 与 historical publication，不能当完整终态。
- **legacy 清单绑定固定快照，live 已增量。** 2,451 事件 / 21 链的 12+6+3 分类只对 SHA-256 `425b01d...` 快照成立；之后 live events 持续增长，新增事件均属旧 V2 `ch_1_mwxcedmc`。构建/W5 前必须重新只读快照并增量 re-audit，不能把快照分类冒充实时状态。
- **共享代码归属未闭合。** W3.0 的 U17/U18、prefetch、wiki ports、历史 decoder/types 等仍可能同时服务 V2 或完整终态只读；消费者清零前不可删除。
- 事件库只读分析不修改原文件。物理清库、生产存储迁移或 seq/digest 重写不在本轮授权内；若后续需要，另列不可逆差异并等待明确批准。

## 2026-11-27 docs-only / approved-gap D 完成闸：等待公共持久格式裁决

- **BLOCKED：没有已批准的 docs-only / approved-gap 系统证据载体。** 当前候选只识别 automated item；零 automated 返回 `green-verification-unavailable`，正式完成器要求非空 GREEN run set。main 的 `DocsVerificationRecord` 只覆盖纯 docs 私有 gate，且新增 `contract/docs-verified` 事件与索引，超出原计划“不新增一套持久事件/状态”边界。
- **不可原样移植 main。** mixed automated+docs-only 缺失 docs 证据；纯 approved-gap 无合法路径；automated+approved-gap 仍只依赖模型非空字符串；越界尝试可产生语义错误的 satisfied ID；session/base/item/gap digest stale 校验不完整；空 diff 可 satisfied；scope 记录先于 lint 持久化。上述均为 High/Medium 缺口。
- **可选最小载体（待批准）。** 复用既有 `task/gate-passed` 和 `ContractArtifactStore`，扩展 `evidenceVersion`、`deliveryEvidenceRef: ArtifactRef`、`evidenceKinds`，并定义 `dsh-delivery-evidence/v1` artifact。该 envelope 统一覆盖 automated/docs-only/approved-gap，系统绑定 session/policy/plan/commit/base/diff/item/gap digest；reject/uncertain 不写 accepted ref。另一选择是新增 `contract/delivery-evidence-recorded`，持久面更大。
- **必须由用户批准的差异。** 扩展 `task/gate-passed` 公共持久 payload 语义，或新增合同事件类型，均改变公共持久格式/消费者契约；本轮不擅自实施。权限矩阵、R20、既有七项业务语义和原 G2/W3.0 分母不因该方案调整。
- **实施前置。** 获批后先补正式 `completeTask` 红测，覆盖纯 docs（空 diff、越界、base/session/commit 变化）、mixed docs+automated、纯 approved-gap、automated+gap、docs+gap、三类混合、合同修订、幂等、uncertain、重启 replay；再写最小实现，包后独立审查，主控复跑。
- **当前非阻塞验证。** main docs 私有 gate 1/1、mixed coverage 3/3、main legacy docs 旧路径 1 失败（`legacy-chain-read-only`）、候选既有 lint/docs 各 1/1、两树 diff-check exit 0；均不等于候选 docs/approved-gap 完成验收。

## 2026-11-27 G2 恢复后门禁状态

- **D checkpoint selector 已加固并复审通过。** 当前 task 绑定、current interruption 优先、多 revision 非终态优先；独立 PASS WITH FINDINGS，D checkpoint 格建议 CLOSED。剩余 Medium 为跨 task/chain foreign checkpoint 直接反例补强，不反证已关闭格。
- **g2-lifecycle 10s 时序风险仍在。** 主控并发复跑 D revision 正例 10.329s 超时，focused 2.86s 通过；独立复审全量 13/13。既有资源时序问题保留，不调阈值。

- 无代码实施阻塞；P0–P4 已完成，P5 自动化验证通过（含复核后补充）。
- 真实 DSH Web 链仍需人工验收，不能由自动化结果冒充。
- 当前旧链 `ch_1_mwt23i2x` 的 policy 升级需要静默窗口；活动 attempt 存在时保持 fail-closed。
- 本机 `dsh-swarm/node_modules` 三个包（esbuild/typescript/zod）安装内容损坏，已用离线 npm 缓存修复运行环境；不属于仓库改动，也未新增依赖。

## 已知非阻塞偏离（人工验收时需知晓）

1. `kanban_complete.metadata` 在工具传输层仍是开放对象。严格性由 descriptor、共享预检和正式接收器共同保证；开放对象是为了让一次预检能返回全部字段错误，而不是让宿主 schema 只报第一个。
2. 旧链 policy 升级只有 HTTP 入口（`POST /kanban/action { type: "upgrade-runtime-policy" }`），Board 无按钮。验收需直接构造该请求。
3. policy upgrade 按“人工 = 全局管理员”建模，未绑定 chain owner/peer。多操作者共享同一看板时需要额外 owner 校验。
4. service 内部直调 `completeTask` 不经过共享预检；生产工具入口与 HTTP V2 complete 入口均已覆盖。
5. 全量 `vitest run` 在本机沙箱下存在既有失败（基线 73 个、当前 69 个，当前集合是基线子集），集中在进程级会话准入探针与跨文件状态污染；单文件运行均通过。本轮改动未新增全量失败。

## 第三轮审查后仍未处理的偏离

6. **host-owned 工具不再计入插件 runtime 每轮预算**：`bash/write/edit/read/...` 由 DSH harness 约束，插件侧 `isToolCallAllowed` 对它们直接放行。这是 P1 的锁定设计（避免两层预算叠加误杀），但也意味着插件不再为最高危的写/执行工具提供每轮计数上限。若宿主侧没有等价预算，需要另行补宿主侧证据或恢复一层插件预算。
7. **W1（`w:file`）的 `wiki_write` 放行是残留**：V2 链已不产生 `w:file` 卡，`publicationPhase === 'w1'` 分支实际不可达；保留是为了不误伤历史链。
8. **`completionDescriptor` 会触发 checklist 钩子的 `readText`/`readCommitDiff`**：只读调用可能拉起 git 子进程，当前接受该成本以换取真实 `preflight`。
9. **`agentCtx.agent` 回退仅用于旧宿主**：DSH 0.2 已移除 `ctx.agent`；回退分支在两者都缺失时已改为 fail-closed，但 `sessionId` 诊断字段仍为 `unknown`。
10. **跨文件测试污染未修**：`v2-role-contract-dispatch` 与 `v2-role-prompt-dt-w3` 与其它文件同进程运行时失败（基线 HEAD 同样失败），单独运行全通过。属于既有测试隔离问题，不在本轮范围。

## 2026-11-25 修订新增（W0–W5）

11. **提示词双权威（P0，阻塞 W1）**：V body 写一套交付合同与规格/policy/plan 事实，系统又追加一套。真实 W2 续跑中 body 为 `required=[goal, increment]`，系统为 `required=[page_path, kb_url, publication]`；P/PT/W2 三张真实卡均复现。只修单角色无效。
12. **中断续跑缺真实 stop（P0，阻塞 G1）**：W2 任务状态 `interrupted`，事件 2197 为 `closeout-missing/session-protocol`，但续跑提示词为 `recovery.status=unknown`。根因：无 `continueReceipt` 时不读取 interruption。
13. **e2e 冒充 V2（P0，阻塞 G3）**：`tests/e2e/fake-agent-driver.ts` 的 checklist 无 `executionContract`，`/openspec` 走 legacy 建链；driver 直接调用 service，绕过 V 编排、prompt 与 preflight。e2e 绿不能证明 V2 提示词/闭环。
14. **B 阶段前置未满足（P1，阻塞 B）**：`v-orchestrator.test.ts` 的 R20 phase-sequence 用例仍用 legacy 链做 fixture（`freshChain()` 无合同）。未迁移前删 legacy prompt 等于删掉 V2 行为的唯一覆盖。
15. **V body 5k 重复（P1，阻塞 G2）**：真实 W2 body 5,181 字符，占续跑提示词 61%，包含完整规格/policy/plan；`resume` 砍掉的外层依据被 body 原样带回，续跑瘦身失效。
16. **21 格快照不含真实链样本（P1，阻塞 G0/G1）**：现有 `prompt-attention-baseline.json` 是 fixture 渲染，不含真实 body、stop、publication checkpoint；W0 必须补真实 W2/P/D 提示词样本。
17. **D 基线缺失（P0，阻塞 D 专属修改）**：D 提示词需要 `runtime.deliveryAnchors`，当前链卡在 W2，没有 D 卡/anchor。必须用受控临时 V2 链生成；无法生成则标 `uncollected` 并禁止改 D 专属逻辑，禁止假 anchor。
18. **W3.0 fixture 迁移未做（P1，阻塞 B）**：`v-orchestrator.test.ts` 的 R20 phase-sequence 24 个用例仍用 legacy 链 fixture。未迁到 V2 fixture 并过 24/24 前，B 阶段不得删除 legacy prompt。
19. **diff 分类规则缺失（P1，阻塞 G3）**：门禁写"diff 已分类"但没有 expected/regression 清单，等于靠人拍脑袋。已补 §10.6.1；执行时必须输出 `diff-report.md`，未分类 diff 按 regression 阻塞。

## 2026-11-25 历史阻塞快照（当时规则；2026-11-30 顺序裁决已取代全局 W3 阻塞）

20a. **H1 恢复检查点 5 格（G2 非 Host 缺口）**：`RecoveryCheckpoint` 只由 revision checkpoint 事件产生（`src/domain/contract-projection.ts:480,528`；`src/dispatcher/contract-view.ts:519-520`），必须完成 requestRevision → amendment approval → rebound/ready → activation 全链才可观测；`blocked disposition continue` 另需真实 stale-reclaim identity 或真实 OCR proof（`src/services/runtime-control.ts:381-402`）。连续 18 轮同类失败后已停止尝试，未用合成 checkpoint 或 skip 伪装；需要一条完整真实 revision 恢复链，属 W5 真实链验收范围。

20. **G2 未放行（当时将其视为阻塞全部 W3 源码断代）**：适用事实分母已冻结为 599 条、955 条显式不适用，证据缺口 84 条（tools 21、receipt/checkpoint 20、scope 13、issues 12、target 7、anchor 4、plan 4、checklist 3）；0/21 格证据齐全。独立缺口映射复算 `entries=84, closes=true=0, host_required=21`：现有证据可关闭 0/84；63 个非 Host 缺口需生产入口断言产物，21 个 tools 缺口只能由真实 Host 会话记录生效工具面（W5 范畴，插件侧无法闭合）。字符基线 High 已由 char-baseline 统一并逐行分类 95 expected/0 regression，不再是阻塞。
21. **宿主工具面与加载状态 unknown**：`applyRoleToolRestriction` 依赖宿主 `tools.restrict`，插件侧无法证明运行时实际工具集；磁盘 `link:` 不能证明进程已加载当前构建。真实链与人工验收未发生。
22. **session-admission 环境缺陷**：临时存储下 `acquireCreationAdmission` 偶发 `session-admission-failed: cannot create the cross-instance session admission placeholder`，使 runner 在 prompt 构造前退出；全量中 w1pf/dt-w3 多条失败源于此。反证为 targeted-run 8 文件 282/282，同一批测试在稳定环境下通过。不删断言，环境修复后重跑。
23. **client 测试环境缺 jsdom**：8 个 client 测试文件报 `Cannot find package .../node_modules/jsdom/index.js`，非源码回归。不新增依赖；环境修复后重跑。
24. **legacy 入口未封口（历史状态）**：W3.0 冻结 20 入口，当时仅 I06 sealed；16 pending，3 unknown（I16/I18/I20）。当时统一 gate 只有设计（`w3-g0/gate-design.md`）。后续 gate 实施与审查状态见 2026-11-27/30 节；2026-11-30 起，未闭合 G2 不再自动禁止无依赖入口包接线。
25. **两项 e2e 已分流（历史条目关闭）**：终审复跑 `tests/tools/dt-recheck-production.test.ts` 9/9 通过；`tests/e2e/full-chain.test.ts` 默认 10s/60s 超时，180s 下 1/1 通过（110711ms）。属慢测资源不稳定，不是断言回归；未改测试或阈值。

## 2026-11-26 历史真实阻塞快照（计数仅代表当时）

26. **G2 仍 BLOCKED（非宿主范围 47 格未闭合）**：独立复审按冻结分母逐格重算，非宿主 63 格为
    **16 CLOSED / 43 PARTIAL / 4 OPEN**，开放（含 PARTIAL）47 格。原「58/63」为类别级口径，已作废。
    逐格账本 `/private/tmp/dsh-v2-resilience-xbisgw8r/g2-repair-review/recomputed-ledger.md`。
    分母未缩小：21 格 / 599 适用事实 / 84 缺口。
    当前按依赖推进：H1 激活时序修复（src 已改，待 F2/F3 定向修复 + lib 重建）→ H1-A checkpoint 回退源码包
    → H1-B 五格证据 → 返工生命周期（测试侧）→ PT 落点 / D 执行义务（源码）→ W2 / W3 / P 剩余格。
    在非宿主范围闭合前，W3 源码断代不启动。
27. **`lib/` 构建产物滞后于 `src/`（阻塞 live 验收，不阻塞源码推进）**：`lib/` 最后构建于 2026-11-25 20:04，
    `lib/dispatcher/agent-runner.js` 仍含旧的 spawn 后即时激活逻辑，`lib/dispatcher/runner-setup.js`
    不含新的 pre-step 激活。H1 独立审查判定为 High。lib 由主控统一重建，重建前不得声明「运行产物已修复」，
    也不得用当前 lib 做 live 验收（结论会与源码相反）。
28. **宿主工具面 21 格仍为 W5 only**：`F22.tools.host-inherited` 依赖宿主 `tools.restrict`，
    插件侧无法证明运行时实际可见工具集。真实宿主会话记录属人工验收范畴，自动化不得冒充。
29. **H1 修复的两条 Medium 待定向修复**：激活写失败后任务停在 running + attempt active 无收口责任方（F2）；
    ready 歧义在 claim 之后才暴露（F3）。二者都在 `src/dispatcher/runner-setup.ts`，不阻塞其余包，但不得带入交付。

## 2026-11-27 H1 更新

- **H1-A 源码包已 PASS。** checkpoint fallback 已按 revision → current interruption → legal continuation → null 单源派生；`recovery.status` 原语义、sourceRefs 同源、previous/current 边界均通过独立复审与主控亲跑。见 PROGRESS「H1-A」节。
- **H1-B 仍 OPEN/PARTIAL。** 五格 `F20.checkpoint.recovery@p|pt|d|dt|w3/resume` 需要逐角色真实持久链和 G2 独立分类；源码 fallback 本身不等于五格证据关闭。21 Host-only 仍留 W5。
- **`lib` 仍未包含 H1-A。** 当前 `lib/dispatcher/contract-view.js` 是旧逻辑；源码冻结后由主控统一构建、核对 src/lib 对应并记录指纹，构建前不得做 live 验收。
- **D H1 selector 仍待加固。** 同一 D task 可多次申请 revision，projection 按 requestId 保留多个 checkpoint；`contract-view.ts:519-520` 当前取 Map 第一个匹配项，旧 `activated` 可能压过新 revision 或后续 current interruption。需先补 selector 反例与源码，再完成 D 的真实 revision 链；普通 continuation fallback 不能替代。
- **8 格必须生产源码绑定。** PT artifact location 3 格、D delivery coverage 2 格、D execution obligation 3 格；只补测试不足以关闭。其余 34 格可由真实测试/fixture 生命周期补证，但当前尚未升格账本。
- **T1 部分放行。** W2 四格经独立审查确认证据充分；W3 rework guidance 因缺 foreign/old guidance 负例保持 PARTIAL；D resume checkpoint 因缺真实 pre-step/ready 捕获与多 revision 选择器反例保持 OPEN。冻结账本须等 T1 round2、S1 复审后统一重算，不能部分改写。
- **S1 PT artifact binding 待独立复审。** 实施日志最终 72/72、100/100，但初次 71/72 与 producer fixture 修正历史保留；复审前不关闭 3 格，不把实施建议当独立结论。
- **S1 复审已完成且主控复跑通过。** PT artifact 三格证据可用；冻结账本仍待 T1 round2 后统一重算。宽回归唯一失败是既有 DT rework 10s 超时，隔离还原 S1 源码同超时，判非 S1 回归。
- **T1 round2 暴露两个真实根因，必须修复后才升级账本。** W3 rework guidance 与 acceptedReview 不同源：新 acceptedReview 指向新 review，guidance 仍是旧 `revision:t_review_completion_dt`，负例实证失败；需源码最小修复，不可删负例。D revision 未进入真实 recovery/pre-step：candidate archive 被 production resolver 拒绝，报 `candidate must be version 1 with a complete planBody and optional policyBody`；多 revision 反例未完成。当前最终复跑 2 failed / 7 passed exit1，不能从 21 升格。
- **W3 guidance 已修复并复审通过；D selector 仍有真实源码缺口。** D fixture 已走真实 `approveAndResume + agent/pre-step` 正例；但两条 G2 反例实证旧 `activated` 遮蔽新 `requested`、旧 terminal checkpoint 遮蔽当前 interruption。已派 selector-only 源码包修复，未修前 D checkpoint 格保持 OPEN。

## W3-G0 gate 权威阻塞（2026-11-27）

- 独立复审 BLOCKED：`src/domain/legacy-execution-gate.ts` 虽已四分类且 27/27 通过，chain-create 仍与 `KanbanService.createChain` 非同权威，且 gate 接受裸 classification 对象可绕过 classifier。两项修复完成并复审前，不接线任何生产入口。
- 20 入口仍无七维零副作用证据；G3-G0 未通过。W3 legacy 执行清退继续停止。

### W3-G0 分类事实信任根（2026-11-27）

- 复审 BLOCKED：`classificationFacts` 由 caller 传入，纯 domain gate 无法证明 facts 来自可信 receiver；自造 trusted admission/open-mode 事实仍可 ADMIT。机械全绿不关闭此 High。
- 不继续纯 gate 封装循环；修复必须随真实入口接线完成：由 receiver 从自身 snapshot 派生 facts，公共 API 无受控 provider 时拒绝。尚未开始该接线，因此不允许 W3 legacy 执行清退。

## W3-G0 gate 信任根复审中（2026-11-27）

- 已修复公共 chain-create 伪造、跨链 task 绕过、裸 classificationFacts 伪造三类 High；实施验证 127/127、typecheck 0、diff-check 0。
- 独立复审 `/private/tmp/dsh-v2-resilience-xbisgw8r/w3-g0-gate-trust-root-review/report.md` 尚未完成。复审通过前，生产入口仍不接线，G3-G0 未通过，W3 legacy 执行清退继续停止。

## I19 startup re-wake source 未验收（2026-11-27；该入口仍按其局部门禁阻塞）

- 独立审查 `/private/tmp/dsh-v2-resilience-xbisgw8r/w3-g0-i19-review2/report.md` 判 BLOCKED：公开 adapter 字符串 allowlist 可伪造；V2 正向 startup wake 被测试改为拒绝；七维持久副作用快照缺失。
- 当前 fresh typecheck exit 2，有 10 条诊断集中在 legacy gate/startup 相关文件；旧 `final-tsc.log` 不对应当前源码快照。I19 diff 不纳入候选，不能计入入口封口率。
- 当时 G2 快照为 29 CLOSED / 30 PARTIAL / 4 OPEN；其后的 pre-P 为 35/24/4，当前 36/23/4 见本文件 2026-11-30 当前裁决。G3.0 仍未通过，因此不能放行 I19 或宣告完整 W3；依后续 rolling authorization，无依赖入口可单独推进。
- S2 已在后续包中完成并独立复审；当前 G2 下一步按 63 行账本处理剩余 28 行。

## G2 S2 earlier checkpoints（历史快照；已由 2026-11-30 终验取代）

- Earlier S2 reviews are historical checkpoints; current coverage and execution-obligation outcomes are recorded in the 2026-11-30 final section below.
- Main fresh S2 targeted test was 4/4 at this earlier checkpoint; typecheck diagnostics were confined to the I19 gate/startup files.
- The historical wrong-target test established resolver-level rejection only, not a D service/tool receiver path.

### Historical S2 coverage checkpoint (superseded)

- S2 rework/resume coverage 测试已由系统 `createReworkCycle` 与真实 service interrupt/continue 路径补齐，独立复审判定两条 coverage 格可 CLOSED；主控已复跑 106/106。
- At this checkpoint, the three positive execution-obligation cases still used synthetic runs; the later package replaced them with real subprocess evidence and persisted identity assertions.
- D wrong-target 用例覆盖 `resolveContract` 对损坏 policy/plan relation 的拒绝，不是完整 D service/tool receiver 负例；保留为 resolver 单元覆盖。
- At this checkpoint the provisional ledger was 31/28/4; the later exact-row reconciliation is recorded in `g2-ledger-current-20261130/`.
- I19 legacy gate/startup 仍有 10 条全量 typecheck 诊断及 High 审查 findings；G3.0/G3-G0 未通过，不能进入或宣告 W3 legacy 执行清退。

### Final G2 S2 execution evidence (2026-11-30)

- Final targeted repair re-review is PASS; the three positive initial/rework/resume execution-obligation paths now use a real assertion subprocess, persistent RunRecord/assessment, and exact identity checks.
- Wrong-target 负例验证 resolver 拒绝 corrupted active policy/plan relation；尚非 D service/tool 正式入口反例。
- Main fresh regression is 3 files / 106 passed / exit 0; diff-check exit 0. Typecheck exit 2 with 10 diagnostics in unchanged I19 gate/startup files.
- At S2 close, exact-row ledger was 35 CLOSED / 24 PARTIAL / 4 OPEN; the later P T1 review adds only `R-p.target.plan-coverage@p/initial`, producing current 36/23/4. Complete G2 PASS and W3 release remain blocked. W3/G3.0 and the 21 Host-only W5 evidence requirement are unchanged.


## G2 T1 P lifecycle rows（2026-11-30 复审前快照；已由下节更新）

- Candidate test file is untracked and independently under review; no row is promoted yet. Main fixture contradiction: the low-risk P completion auto-adopts its proposal, then the same proposal is represented as a failing PT target; ordinary rework completion correctly refuses to replace the active plan.
- Initial P checklist receiver negative is now covered using canonical tasks.md and zero completion/handoff/proposal side effects. Remaining rework/resume adopted-plan and successful checklist completion facts need a valid persisted lifecycle or must stay PARTIAL; do not fabricate an amendment/adoption or bypass the receiver.
- At this checkpoint, candidate + lifecycle tests were 15/15; review and row promotion were pending. The current review and ledger are recorded below.

## 2026-11-30 Main fusion and current W3-G0 blocker

- Main/candidate source comparison is recorded in the original `PROGRESS.md` under “Main 修复融合对照表”; full static evidence: `/private/tmp/dsh-v2-resilience-xbisgw8r/main-live-diff-20261130/report.md`. No main code has been copied. Current candidate-equivalent rows are strict boolean `kanban_complete(dryRun=true)` read-only accounting and D-incomplete V wait; KB canonical restore, descriptor type coercion, precise D field paths, durable W2/W3 receipt completion, and write-response-loss recovery remain missing or partial. Same-card rebind and recovery-action applicability remain partial.
- Main-only changes not adopted: blanket legacy write freeze, docs verification event/index, environment-continue condition and Host-missing quiescence, bash write permission semantics, model error/retry classification, public schema/path changes, and persisted `runtime/tool-used.dryRun`. These exceed the currently approved semantics or persistence boundary. The docs-only/approved-gap carrier remains blocked pending its existing persistent-format authorization; this does not stop independent in-scope packages.
- **W3-G0 remains BLOCKED by an independently reproduced trust-root bypass.** `/private/tmp/dsh-v2-resilience-xbisgw8r/w3-g0-gate-trust-root-review/report.md` records `P3_OWN_SOURCE=ADMIT`: a caller can construct chain/task/classification facts and call the public `createLegacyClassificationSource` factory to self-seal them. Its red probe was `1 failed`, while focused gate/service tests were `127/127`, typecheck exit 0 and diff-check exit 0; those green checks do not close the High. Do not wire I19/I04/I05/I07/I08/I09 or declare G3-G0 until a receiver-private trust boundary is implemented and independently passes the self-sealing rejection probe.
- G2 remains **36 CLOSED / 23 PARTIAL / 4 OPEN** across the unchanged 63 non-Host rows; 27 remain unclosed. W3.0/G3.0 is not passed. The 21 Host-only rows remain W5; full G2 PASS/default `open`, candidate load, real chain, human acceptance and merge remain unavailable/pending-human.
- P T1 independent review `/private/tmp/dsh-v2-resilience-xbisgw8r/g2-p-t1/review/report.md` is PASS WITH FINDINGS, Critical/High=0. Only `R-p.target.plan-coverage@p/initial` is promoted; ten other candidate rows remain open/partial as before due conflicting seeded PT history and incomplete receiver evidence. Main rerun: 15/15; direct typecheck still exit 2 with ten W3-G0 gate/startup diagnostics. Do not stage the untracked `node_modules` symlink.

## 2026-11-30 W3 rolling authorization（当前顺序）

- 用户批准取消“G2 全部非 Host 闭合 + 完整 G3.0 通过”作为任何 W3 源码实施的总前置。按单入口/工作包滚动实施 legacy 执行清退；每包先处理自身 fixture/消费者、可信 receiver gate、合法 V2 路径、异常 legacy 七维零副作用和历史只读，再独立审查并由主控复验。包通过后可删除其消费者已清零的 legacy 专用执行分支，无依赖包可并行收口 G2。
- 这只调整实施顺序，不降低最终指标。完整 G2、G3.0/G3-G0、W3 全冻结入口、默认 `open`、W5 和人工验收仍必须分别满足原证据；不能由部分入口绿测推导整体完成。
- **I19 当前仍阻塞。** 最新独立探针发现 `createLegacyClassificationSource` 可由 caller 用伪造 chain/task/facts 自封为 trusted，输出 `P3_OWN_SOURCE=ADMIT`。I19 与依赖该信任根的入口不得接线，直到 receiver-private source、合法 V2 startup 正向和拒绝前后七维快照通过独立审查。该 High 不阻止与该入口无依赖的包。
- **W4/W3-C uncertain publication 包已通过本地源码/自动化门禁。** W3 changed-content retry 原始 RED 是 writer count 1→2；修复后完整 publication suite 29/29、G2 W2 initial/rework consumer 1/1，独立 review + scoped re-review PASS，主控复跑一致。`src/services/contract-publication.ts` 只增加 W3 pending-source guard，W2恢复不变。真实 KB/Host/production 不在该证据范围。
- **当前环境门禁：** `npm test` 因缺 `.bin/vitest` shim exit 127；未装依赖。Vitest 已安装 Node 入口可用，使用 `node node_modules/vitest/vitest.mjs`。**W3-G0 的 10 条类型错误已修复，主控 fresh typecheck 现为 exit 0**（`legacy-execution-gate.ts` 事实层级与 `PendingRunRecord` 嵌套错位、snapshot 必填但默认 `{}`；对应测试同步）。这不是 gate 行为验收：gate 分类行为、I19 入口接线与七维副作用证据仍分别待独立审查与实现。
- **I19 trust-root High 的源码修复已完成，独立复审仍待。** 原缺陷是导出的登记函数只比较调用方传入的字符串凭证，外部可自封伪造 facts 取得 `ADMIT`。现改为：登记函数模块私有、模块级私有 token、token 只能由已注册的活 KanbanService 实例签发（构造时自注册 + 结构校验拒绝外来对象）、死代码删除、字符串白名单删除；测试改为用能证明类别的持久事件派生 facts，自封路径结构上不可达，并有分辨力检查（移除 token 校验后防护用例 RED）。**I19 仍不宣告封口**：本修复尚未经独立复审，I19 入口接线本身也未实施（拒绝侧与正向侧证据已具备但属同一包未审）。
- **I15/W3-D 包级 PASS。** U27/U28/U30 不再注册到 main-session/role/global 工具面；U29 保留，所有生产准入 V2 链的 direct `amendSpecCardTddPlan` 在 serialized service boundary 拒绝。`spec_card_view` 与正式 `kanban_approve_tdd_revision` 保留。独立审查初次 Low（启动日志仍列旧工具）已改正并定向复审 PASS；无未决 Critical/High/Medium/Low。主控五文件 **322/322**、dispatcher revision **20/20**、日志修正后 main-session **58/58**，均 exit 0；diff-check exit 0。证据目录：`/private/tmp/dsh-v2-resilience-xbisgw8r/w3-rolling-audit/i15/`。未构建 lib，完整历史回放及真实 Host/生产链未验。
- W3.0 surviving inventory 只可对账入口20/单元31/旧裁决边11的计数与 1/16/3 状态；原 fixture/edge component 清单和 132 个 raw Vitest list 缺失。不可缩分母；完整 G3.0 暂保持 BLOCKED，缺失原始清单事实要如实登记。
- G2 当前 38 CLOSED / 21 PARTIAL / 4 OPEN；25 行非 Host 未闭合；21 Host-only 留 W5。docs-only/approved-gap 所需持久 payload 差异未获批准，只暂停该子项。生产加载、真实需求链、人工验收与合入仍 pending-human/unavailable。

## 2026-12-01 当前阻塞与待拍板（合并 main 前）

- **W5 真实 Host 证据：pending-human / unavailable。** 21 行 Host-only 仍需用户跑真实需求并提供同链 event log/session 与对应产物；未取得前不宣告完整 G2 PASS、不切默认 `open`。
- **G2 非 Host 仍有 23 行未闭合**（40 CLOSED / 19 PARTIAL / 4 OPEN，分母 63 行不变）：`F12.revisions.rework-guidance` × 5、`F10b.issues.review-content` × 6、P 组 × 6、`F07.task.body@w2/rework` × 1、`F20.checkpoint.recovery` × 4（OPEN）。**未做**：四行 F20 需要 p/pt/dt/w3 各自的真实恢复链取证（当前树 `src/dispatcher/contract-view.ts:633-710` 的 checkpoint 派生已支持当前中断 / 合同恢复 / 续跑回执三类来源）。
- **W3-G0-WAKE 第 3 轮独立复审在途**，PASS 前该包不封口。
- **未验证项（如实登记）**：`interruptReworkLimit` 的四种 attempt 归属拒绝形态（其它 round / failed 或 interrupted attempt / 缺 completion intent / 由别的 completion 结算）只有源码条件核对，**没有动态负例**。
- **待用户拍板（不自行实施）**：
  1. **减法 5 条**（触及公共契约或权限矩阵）：A1 完成元数据免填（公共工具 schema）、A4 消除 presentation mode 翻面（工具面/权限矩阵）、A6 closeout-missing 不再空转开新 round（中断分类 + 持久事件格式）、A7 kanban_continue 命令模板（公共工具描述）、A8 lead 声明无交付工具（角色合同）。
  2. **W3-G0 入口 6 条**：新链创建权是否彻底关闭、legacy 链人工评论算审计还是活动写入、I02 落服务层还是路由层、I18 拒在生产侧还是消费侧、legacy stale 卡「永久 running」的显示口径、I16 是工具整体退场还是仅禁 legacy。
  3. **中继任务恢复入口**：改「谁有权恢复卡」的授权判定（角色会话恢复 vs 主 agent `/kanban-continue` 兜底/移除）；已登记 `docs/issue-checklist/relay-resume-in-role-session-2026-11-30.md`，本轮未实施。
  4. **docs-only / approved-gap 完成闸**：所需持久载体（payload 差异）仍未获批准，只暂停该子项；本轮未实现任何持久化改动。
- **main 融合 2 项未移植**（在已批准范围内，待排包）：KB 清单恢复、同卡重绑。详见 `PROGRESS.md` 2026-12-01 条目与 `.../current-session-20261130/main-fusion-status/report.md`。
- **main 与本分支的版本差**：本分支基于 `85b713b`，main 已前进 2 个提交（`e771bc6`、`bd17032`）。合并前必须先摘主线并手工解决 `kanban-service.ts` / `role-contract.ts` / 计划文档冲突；合并后 `lib/` 需由主控统一重建并记录指纹。在合并与门禁复跑完成前，不得把当前树当作候选构建。
