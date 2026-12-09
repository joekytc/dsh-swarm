# P 卡完成、停止续跑与提示词小步修复实施计划

> 用户纠正（2026-12-04）：`kanban_complete` 只提交角色卡交付并推进卡片状态，不是结束对话的开关。完成后角色应在自然对话流汇报并能回答用户；不要通过输入区独立“任务已完成”回执代替。必须先追踪 task/attempt/session 的独立生命周期，保护已完成卡的交付和执行边界，不以重开任务或伪造助手消息实现。当前输入区完成回执和完成后 stale-attempt/terminal-attempt 中止路径需重新设计与验证；此前的完成后界面结论不算验收。

> 2026-12-04 独立计划。范围：本次真实 P 卡暴露的提示词冲突、完成预检及用户停止后续跑问题。用户已授权审查计划、提交现有代码后依计划实施；授权实施不代表验收完成。

**基线：** dsh-swarm 仓库 `main`，计划编写时 HEAD 为 `7738fdcb1d1d8049bc1006165882eb840ca762dc`；当前工作树存在大量既有未提交改动。实施前重新确认 HEAD、相关源码和产物差异，以当时的 `main` 与受保护工作树为准；不得假定 HEAD 单独包含现场所有逻辑，不得清理、覆盖或夹带其他会话修改。是否隔离由实施时环境与用户已授权范围决定。

**目标：** 让 P 卡获得一致的当前任务说明、可定位的完成预检，以及真实可用且状态清楚的原卡停止与继续路径。先验证 P；修改共享底座时对受影响的其他角色做必要防回归，不扩成全角色提示词重写。

**工作方式：** 先审查本计划和当前 main 的改动，按用户要求提交既有非敏感代码，再实施四个小补丁并逐个验证。无需执行、等待或修改其他治理计划。保留实际权限、交付门禁、用户批准要求及任务状态权威；不得提交敏感文件或覆盖其他会话的未提交内容。


## 1. 目标、证据与边界

**目标：** 先让 P 只收到一份适用交付合同，再让完成拒绝能定位、用户停止能准确分类、看板继续能得到连贯的同卡上下文。逐个补丁验证；不纳入其他治理计划的执行或验收。

**现场对象：** 链 `ch_1_mx7jdurg`、P 任务 `t_3_mx7jfjsg`。按该任务的 `task/session-created` 解析会话 ID，不复制敏感会话标识到测试或新文档。证据来自该会话持久事件和 `storages/kanban/events.jsonl`；两份日志的 seq 独立，不混用。

| 检查 | 2026-12-03 已核对的事实 | 本节处理 |
|---|---|---|
| 提示词 | 会话 seq 3 首次任务 9,969 字符，seq 819 续跑任务 7,769 字符；相同行约 6,073 字符。两份均含两套交付字段和重复主区标题 | 补丁一消除活动指令冲突；字符数只作观察，不作硬截断指标 |
| 检查一：完成预检 | 32 次 complete 调用均为 dry-run；31 次 `ok:false`，最后一次用户停止导致 dispatch 前取消；当时无正式完成。25 次错误含 `metadata.execution_plan.items`，最初还拒绝了误提交的 `goal/increment` | 补丁二精确报告实际字段与批准目标差异；保持预检、正式交付与传输成功的区分 |
| 检查二：停止/继续 | 两次 `turn/end` 为用户中止，却记作 `closeout-missing`；普通追问被 terminal-attempt 钩子取消。看板 continue 的 seq 4714 后出现新 attempt-started seq 4718，说明看板续跑实际启动过 | 补丁三修停止归因和拒绝说明；补丁四修续跑呈现。现场“只能看板继续”作为验收基线，不假设自然语言恢复已可用 |
| 恢复提示词 | 续跑正文仍有 initial/首卡、旧占位身份与两套合同；P 无 activePlan 在首次被标预期缺省，续跑却提示缺绑定 | 补丁一处理旧正文，补丁四按真实计划阶段解释缺省 |
| 证据校正 | 本次续跑后文实际包含 `closeout-missing`，并非完全没有停因；人工验收备注与已批准 automated 要求可能不一致 | 不以“补一个 stop 行”冒充恢复修复；不把批准策略改成手工验收或编造自动化证据 |

这些数字固定的是上述历史窗口，不代表实施时链仍处于相同状态，也不是完整模型输入 token 数。实现前刷新现场；如 P 已完成，只做隔离回放和后续批准样本，不对旧卡再提交。

**herdr 视角的职责分配：** V 的 body 表达任务意图；当前状态来自 runtime 和持久合同；交付格式来自 descriptor/接收器。客户端请求已接收、attempt 已启动、卡已完成是三个独立事实。任务和恢复上下文不重新定义状态机。

**本次不纳入：** 工具 schema/必填字段变更、新依赖、阶段顺序/权限/事件格式变更、自然语言续跑扩词、通用检查点平台、规则大迁移、legacy 清理、全角色重写。停止归因复用既有 `user-cancelled` 等代码。若实现必须越过这些边界，先指出具体原因并另行确认，不用大改满足小补丁。

**2026-12-04 范围确认：** 不新增非 V2 旧链的执行兼容或迁移逻辑；历史只读边界按现有实现处理。旧链夹具失败单独登记，不能通过恢复旧链执行来让测试变绿。

## 2. 准备：冻结最小输入与工作树

- [ ] 记录相关源码、测试、lib 的现有 diff/指纹及 Host 加载证据；保护其他会话未提交修改。只读复制有效日志窗口到临时目录，记录末 seq/hash；读取生产时不实例化可能写入隔离文件的 EventStore。
- [ ] 提取首次、续跑 followup，相关 V 建卡说明、完成候选/结果、用户 stop、看板 continue 和 attempt-started。将真实任务身份替换成一致的测试标识，并证明替换未改变 required、目标映射和终止类型。原始含私密正文样本仅留本机，不提交。
- [ ] 冻结事实表：业务目标/范围、独有约束、repo/branch、policy ref/digest、批准 targetIds/verificationRequirements、已有产物读取入口、当时是否有计划、最新中断/续跑关系。每个事实标注来源和适用补丁；未知保留未知。
- [ ] 首先运行拟改动直接相关的现有测试并保留失败基线。`promptFixture()` 混有 v1/unknown 版本，不能原样冒充 V2：针对 P 首次、同卡续跑构建有效 V2 输入，纯 renderer fixture 与生产 buildContext/Loader 测试分别报告。
- [ ] 若修改共用 renderer，先保留 P 的首次/续跑样本，并按实际受影响路径覆盖 PT/DT 的 currentTarget、W 发布绑定和 D anchor；如改动触及 D 的工作区绑定，D 样本须使用隔离临时仓库与真实 worktree 准备/绑定路径；否则运行现有受影响角色回归。不能取得必要样本时暂停相应共用路径修改。

进入条件：历史问题可复现、事实表可逐项对账、相关既有失败已登记；涉及的共享路径需覆盖其他角色既有约束。

## 3. 补丁一：唯一活动合同与当前身份

**触点：** `src/dispatcher/v-orchestrator.ts`、`src/dispatcher/contract-context.ts`；只在正文投影确需独立边界时增加同目录纯 helper，不拆分无关模块。

**测试：** `tests/dispatcher/v2-v-prompt-state-authority.test.ts`、`tests/roles/contract-prompt-matrix.test.ts`、`tests/roles/injection-render-determinism.test.ts`、`tests/dispatcher/prompt-attention-followup.test.ts`、`tests/e2e/prompt-loader-composition.test.ts`。

**输入/输出：** 消费现有 Task.body、当前 RoleContractView 和 `describeRoleDelivery()`；输出同一 renderer 的字符串，不增加外部 schema，不改写持久 Task.body。

- [ ] 先补失败测试：使用现场等价旧 body，其中声明 goal/increment，同时外层为 P 五字段；断言活动合同只有 P descriptor 的一份。另放入 goal 同名业务字段、围栏内 schema 示例、独有拒绝原因、长约束、路径/命令/digest，断言均逐字保留。
- [ ] V 为 P 建卡的 worker-body-contract 改为只要求目标、范围、任务独有约束与验收引用；不要求 V 代写 P 的交付键、schema、delivery rules 或复制自身合同。其他角色的提示词不在本补丁推广。
- [ ] 在 body 嵌入边界识别来源明确的复制系统块，移除其活动指令效力；不能删除整段“交付”内容或全局替换 goal 单词。不能安全识别的段落保留为引用的任务说明，明确不定义当前合同；若仍含无法消解的矛盾，停止该样本验收并给出精确区段，不假报已清除。
- [ ] 旧身份/initial/任务状态只作为历史建卡说明引用；当前身份、状态、scenario 由外层当前事实呈现。代码围栏中的标题/示例不改，主区标题不碰撞。这里的“仅一份”指活动系统指令，不要求删除业务文档中的同名词或代码示例。
- [ ] 挂载说明指向实际 descriptor，不能再引用不存在的“下方 schema”；骨架与 required 继续由同一描述符派生。
- [ ] 先运行新增用例观察冲突断言失败，再实施，最后运行本补丁测试和受影响角色的生产组装测试。每份 before/after diff 标明删除块来源；事实覆盖必须等于冻结表，未解释差异为失败。

**局部通过：** P 首次/续跑各一份正确活动合同，且新 V 建卡与存量 body 两个入口都覆盖；业务独有内容丢失 0 项。共用角色 descriptor/anchor/发布/评审绑定不漂移。此结果不表示 P 已正式完成。

## 4. 补丁二（检查一）：P 完成错误能定位且可执行

**触点：** `src/domain/contract-policy.ts`、`src/domain/kanban-service.ts`；必要的 P 指引置于现有 `src/dispatcher/contract-context.ts`，复用批准 policy 的目标含义。保持公开错误对象/schema 和校验裁决不变。

**测试：** `tests/domain/execution-contract.test.ts`、`tests/domain/completion-preflight.test.ts`、`tests/tools/kanban-tools.test.ts`、`tests/services/checklist-lifecycle.test.ts`。

- [ ] 先建立现场等价反例：policy 为 story-1..story-10，候选 targetIds 为 v13-*，另覆盖超出范围的 constraintIndex、遗漏批准目标、验证 method/layer/gap 不匹配、空 selection；各自用合法完整候选作为正对照，避免同时缺九项目标干扰单字段验证。
- [ ] `validatePlan` 在已有 paths/nextAction 能力内指出实际索引和拒绝原因；服务预检把它映射成可操作的 metadata 路径，expected/actual 显示允许目标与实际目标，不能只截断整个 items。控制输出长度但保留失败字段和对应目标，不复制整份 policy 或执行独白。
- [ ] P 指引紧邻填写位置说明：`targetIds` 引用批准 policy 的 target.id，OpenSpec 子任务可细分并映射这些目标，不能以子任务编号替代；同一批准目标仍须出现在 tasks.md 的有效覆盖位置。该文字解释已有校验，不增加第二套独立规则。
- [ ] 对“清单注明人工验收但 policy 标 automated”的冲突只给出事实及正式修订入口；本补丁不降低 method、伪造 run 或直接改已批准 policy/plan。方案不一致未修订时应继续拒绝，不能把 P 卡必须完成设为无条件验收。
- [ ] 通过真实 buildKanbanTools/服务预检验证：传输正常返回但 `ok:false` 必须被消费者呈现为预检拒绝；dryRun `ok:true` 也不产生完成事件；正式合法提交才产生唯一 handoff/任务完成事件。正式失败后保留既有权威 gate 行为。
- [ ] 审计本次 runtime 记录中的 success：明确它是 dispatch 成功还是业务完成，禁止用 dispatch success 宣称业务通过。本小步不把 31 次业务拒绝直接改计同类失败，不调整阈值/计数类；若仍需防盲试预算变更，单独登记后续补丁及预算回归，不夹带到诊断修复中。

**局部通过：** 精确错误使实现者无需试猜目标含义；完整合法候选预检与正式接收一致，反例仍拒绝；所有 dryRun 均不推进卡。真实链若仍有未解决的批准冲突，状态如实报告待修订，不声称已恢复交付。

## 5. 补丁三（检查二）：用户停止归因与看板继续反馈

**触点：** `src/dispatcher/session-events.ts`、`src/dispatcher/agent-runner.ts`；确需改善终态拒绝输出时涉及 `src/dispatcher/runner-setup.ts` 及现有通知/界面消费方。看板动作仍经现有 `RuntimeControlService`，不另造恢复服务。

**测试：** `tests/dispatcher/session-events.test.ts`、`tests/dispatcher/agent-runner.test.ts`、`tests/dispatcher/runtime-resume-production.test.ts`、`tests/services/runtime-control.test.ts`、`tests/routes/kanban-http.test.ts`、`tests/client/task-drawer.test.tsx`；事件解码覆盖现有 turnEndOf/lastTurnEnd 的实际嵌套数据，不增加独立宿主假协议。

- [ ] 先补失败场景：`turn/end.reason={kind:'aborted',reason:{kind:'user'}}` 经过实际解码和 runner，任务未完成时写入 user-cancelled 中断；hook 取消、工具取消、普通 idle 无 closeout、无 turn/end 分别验证，不把所有 aborted 都归用户停止。
- [ ] 使用现有状态码和事件结构修归因，读取最后一个有效 turn/end。已完成卡先按完成事实收敛；完成后到达的 cancel/结果不得覆写完成态，旧 attempt 的迟到结果不得覆盖新 attempt。
- [ ] 普通追问触发 terminal-attempt 时，通过现有可持久呈现的拒绝/系统说明路径解释“本轮执行已结束；继续执行请使用本卡看板继续”；说明必须在实际用户可见路径测试，不能只断言 cancel reason 中存在英文。此步不默认允许模型继续执行或自动答复，也不把提问当恢复授权。
- [ ] 看板继续保持当前身份、expectedInterruptionId、Host 静默与幂等检查。验证请求接收→派发→attempt-started 三个阶段；重复点击最多一个有效派发，旧中断、跨卡/跨会话、活动未知均拒绝，失败 detail 可见。
- [ ] 对 P、PT、W2、D、DT、W3 共用 runner/guard 路径作角色参数化验证；V 只有实际经过同一路径时才纳入，其他编排路径单独登记，不凭共用文件推断全角色已复现。分别测试手动停止未交付与成功完成后的追问，不能以其中一个代替另一个。

**局部通过：** 用户停止与 closeout-missing 不混记；看板继续可证明新 attempt 启动，普通追问不再只剩无原因的“已停止”。已完成卡不会被重开，合法续跑卡不会被旧身份拦死。真实 GUI 尚未验证时只报代码/测试完成。

## 6. 补丁四：把已验证恢复事实呈现为连贯续跑

**依赖：** 补丁一去掉旧正文的活动合同；补丁三提供准确停止分类。补丁二的精确预检信息可由现有会话结果读取，不新建检查点事件或自动语义总结服务。

**触点：** `src/dispatcher/contract-view.ts`、`src/dispatcher/contract-context.ts`、必要的 `src/dispatcher/prompt-focus.ts`；若现有 RoleContractView 类型需内部增量，限 `src/domain/role-contract.ts` 的呈现类型，不改交付 schema。

**测试：** `tests/dispatcher/contract-view.test.ts`、`tests/roles/contract-resume-delta.test.ts`、`tests/dispatcher/prompt-attention-followup.test.ts`、`tests/dispatcher/v2-role-prompt-pt-resume.test.ts`，以及补丁一的组装/矩阵测试。

- [ ] 先测 P 未提交计划的 initial/resume 同样为“正在形成计划，暂无生效计划”；已提交后确需计划的角色缺绑定仍失败关闭。不能以“角色是 P”豁免已生效计划丢失，也不顺带改变 PT/W2 的准入。
- [ ] 恢复段分别输出当前状态、上次 attempt 停因、续跑接收/开始证据、可核实产物和下一读取动作。当前 interruption 优先，历史 interruption 必须与本次 continue receipt 精确关联；旧 receipt 不得掩盖更新中断。真实 checkpoint 不可得时明确未核实，不虚构“已恢复到某一步”。
- [ ] 上次已完成的工作只有持久回执或当前文件验证支持时才列出；最近预检错误若不能可信结构化取出，就给出读取现有工具结果的入口。`issues open=0` 只能表示正式 issue 数，不得被写成“没有完成错误”。
- [ ] 续跑下一步针对当前失败项，不重复布置整项需求：核对已有产物→读取当前 descriptor/批准目标→纠正候选→dryRun→正式提交。尚有需求/批准冲突时停在已有正式修订入口，不让模型猜测或重复造计划。
- [ ] 保留必要 refs/digest、路径、独有约束、稳定角色规则及真实可读入口；同一事实只保留一份活动说明。sourceField/MATRIX 等实现符号的全面迁移与稳定规则搬家不纳入本次。
- [ ] 使用冻结首次/续跑样本对账，并测同卡新会话、无可读旧历史、多次停止、旧 receipt、计划已生成后的继续。对比字符数和重复事实数，不以“续跑必须更短”替代事实完整性；原有只比长度的测试需增加事实断言。

**局部通过：** 读续跑段能回答“当前卡是谁、为何停、已有何证据、下一步做什么、怎样才算交付”；已知 stop 不写 unknown，合法未知不伪装已完成；P 无计划的预期状态不会因 resume 被误报故障。

## 7. 局部门禁、命令与真实验证

执行顺序：准备→补丁一→补丁二→补丁三→补丁四。每个补丁各自完成相关测试、审阅和构建；补丁四消费前述事实。每步未达到通过条件就修该步，不扩大为整体重构。

命令工作目录为 dsh-swarm 根目录；运行时测试必须在独立临时 DSH_HOME，使用既有依赖和可加载本机原生模块的 Node，不重装依赖掩盖启动故障。标准形式：

```bash
rtk proxy env DSH_HOME="$(rtk mktemp -d /private/tmp/dsh-p-closeout-tests.XXXXXX)" npm test -- --maxWorkers=2 --minWorkers=1 tests/domain/execution-contract.test.ts tests/domain/completion-preflight.test.ts
rtk npm run typecheck
rtk npm run build
rtk git diff --check
```

首条命令示范补丁二；其余补丁使用本节逐项列出的测试文件运行同一脚本，不全量扫库。执行时记录实际 argv、所用 Node 路径、N/N 与退出码；npm 不可用时按 package.json 使用既有 Node 直接执行等价脚本并记录差异。构建前保留 lib 指纹，构建后检查对应产物和无关产物变化，不覆盖其他会话成果。

| 层次 | 必须证据 | 不能据此宣称 |
|---|---|---|
| 计划落实 | 本节范围/依赖/验收及二次审查一致 | 代码已修复 |
| 源码与测试 | 每个补丁先红后绿、事实对账、真实入口反例、相关回归无新增失败 | Web 已加载；模型不再犯错 |
| 构建 | typecheck/build/diff 检查与 lib 产物一致；既有失败保留基线并说明是否影响本补丁 | 正在运行的 Host 已采用磁盘产物 |
| 加载与真实继续 | 正常部署/重载记录、profile 目标与进程加载证据；用户经看板继续后新 attempt-started；实际注入文本只有一份合同 | 卡已完成或整链已完成 |
| 真实 P 交付 | 合法候选预检→正式完成事件→唯一下一阶段，父依赖确为 P 交付；有批准冲突先正式修订 | 全链验收、合入已完成 |

不未经安排重启用户 DSH、点击真实继续、提交 P payload 或改生产账本。若缺真实操作授权/Host 加载证据，先完成不依赖它的独立验证，把对应行明确记为待真实验收。真实卡已自行前进时使用新的批准隔离样本，不重开已完成卡。

## 8. 二次审查校准记录（2026-12-04）

| 审查发现 | 对原建议的校准 | 验收如何防止再犯 |
|---|---|---|
| 只修提示词会漏掉用户要求的检查一、检查二 | 增加独立补丁二、三，并将恢复呈现作为补丁四 | 分别看业务拒绝、停止分类、继续启动和正式完成，不能互相替代 |
| 本次目标被误绑定到另一治理计划 | 本计划独立执行，不设置其他计划的阶段为前置或后续 | 只以本计划的事实、代码和验收证据判断本次完成 |
| 旧支撑文档建议整段剥离会删业务约束 | 以 本计划的来源/结构投影为准，未知区段保留并拒绝伪报去重完成 | 围栏、独有约束、同名业务字段、路径/digest 逐项保真 |
| “续跑缺停因”不符合本次真实文本 | 承认本次已有 closeout-missing；修归因与主次关系，区分 current/previous | 当前中断/旧 receipt/已知停因用例，不只检查含 stop 单词 |
| 无计划是否异常被 initial/resume 错误决定 | 按 P 实际产出阶段和可信状态判定 | 未产出、已提交、计划丢失分别测，不对 P 一律豁免 |
| 调整重复失败预算可能变成新治理工程 | 本轮仅区分 dispatch 与业务结果，阈值/计数调整另案 | 保持默认预算，禁止把“32次调用减少”为硬验收成功指标 |
| 现有 fixture 混有 v1/unknown，长度断言不能证明语义 | 显式构建 P 的有效 V2 首次与续跑样本；受影响角色分别做必要回归 | 实际事实/合同/来源断言，不能仅改快照或数标题判绿 |
| “P 必须完成”可能逼迫绕过批准冲突 | 把真实完成设为合法一致策略下的运行验收，冲突必须经正式修订 | method/gap 不匹配反例持续拒绝，待修订不能记完成 |
| 用户要求实施前提交现有代码 | 先核对暂存区与非敏感代码范围，用户授权提交现有代码；独立计划随基线保存，其他文档按现状保留 | 记录基线 commit、代码文件和未纳入项；不推送、不提交密钥和凭证 |

审查结论：四个补丁可逐步验证；补丁四依赖前述补丁的恢复事实。已获实施授权；本记录不代表代码、构建或真实链已经通过。当前实施复选框保持未勾选。

## 9. 实施记录（2026-12-04）

- 用户授权的既有非敏感代码基线已提交为 `f25b8ed`；用户随后明确不新增非 V2 旧链兼容或迁移。
- 已增加 P 首次/续跑重复合同回归，修正已识别的 V 合同复制、P 交付提示和缺失计划的续跑提示；P 的计划目标错误提供索引和批准目标列表。用户停止原因可在会话解码后传入 runner；终态取消原因改为看板继续指引。以上仍需按各补丁的完整退出条件复核，不把全部复选框勾为完成。
- 相关 11 个测试文件 229/229，exit 0（包括沙箱外、隔离 DSH_HOME 的 V2 实际 runner）；随后改动 P body 标签后，相关两文件 60/60，exit 0。`tsc -p tsconfig.json --noEmit` exit 0。按 package.json 等价执行 `tsc -p tsconfig.build.json` 与 `scripts/build-client.mjs`，exit 0，客户端产物 509356 bytes。以上为本地证据，不证明运行中 Host 已加载。
- 隔离 `f25b8ed` 基线复跑 `agent-runner.test.ts` 和旧 `prompt-loader-composition.test.ts`：基线和当前均 5/96 通过、91 失败，失败用例集合相同。部分失败涉及旧链 V2 准入，另有环境准入失败；不因此新增旧链执行兼容，也不将其忽略为本计划验收通过。
- V2 P 实际 runner 测试覆盖用户停止与 hook 停止：2/2，exit 0；完整 V2 派发文件 13/13，exit 0，使用沙箱外隔离 DSH_HOME。沙箱内会在进程身份准入处失败，不能当作取消路径失败。
- 续做：从该 P 卡真实首次任务消息抽取原 body，在临时隔离环境以当前构建渲染首次/续跑，分别得到一份 P 活动合同，旧 `goal/increment` 活动合同 0 份；目标、禁改后端、测试命令保留。回放不等于 Host 原始续跑消息。
- 会话输入区复用既有回执 slot，从当前看板 runtime 快照识别 V2 中断卡并显示“打开看板，在本卡点击继续”；真实 wire 格式、会话隔离、继续后隐藏及无中断反例由组件测试覆盖。已完成卡的旧会话不再建议继续，相关 pre-step 回归覆盖；真实浏览器是否呈现尚未核实。
- 最终定向测试：13 文件 266/266、V2 派发文件 17/17，均 exit 0；V2 P/PT/W2/DT/W3 停止经 runner 覆盖。D 的真实工作区绑定停止回归未补，不能宣称六角色都已验证。错误定位新增 method/layer/gap 反例并在领域测试覆盖。
- 最终类型检查 `tsc -p tsconfig.json --noEmit` exit 0；构建等价步骤 `tsc -p tsconfig.build.json` 与 `scripts/build-client.mjs` exit 0，`lib/client.js` 510398 bytes。既有计划文档改动未纳入本次源文件范围。
- 尚缺：运行中 Host 加载版本、真实会话的用户可见提示、看板继续后的新 attempt 与正式 P 交付；浏览器访问本机页面超时，未重启用户 Host。真实链当前最近事件仍为 seq 4772 中断，不能报告真实 P 已完成。

## 10. 用户纠正后的后续改动（2026-12-04）

- 真实 P 卡后续已正式完成；此前 seq 4772 是旧时间点，不代表当前状态。用户明确完成回执应由自然对话输出，不需要输入区完成浮层。
- 已移除输入区完成浮层；完成的 V2 卡允许继续对话及已允许的只读工具，拒绝写入和再次完成。现有预步骤测试覆盖，但未验证真实 Host 会话从工具完成到模型自然回复及后续新一轮聊天。
- PT 首次提示词按 P 相同的窄范围投影去除 V 的复制合同和编排说明，保留风险；说明 review_evidence 与当前 descriptor 的位置要求。真实 PT 输入正文离线回放确认保留三项风险和 PT 交付要求，非 Host 注入验收。
- 相关 6 测试文件 150/150（之后 PT 文案窄修改，单文件 4/4），exit 0；另有 toolsets 6 个旧建链用例失败，隔离基线亦为 6 个相同失败；不新增非 V2 兼容。类型检查 exit 0；构建客户端 509447 bytes，exit 0。
- 尚未处理 PT dryRun 与正式接收在 approved gaps、证据索引上的差异；不得将 PT 预检一致性标记完成。真实对话继续、模型自然汇报、实际 Host 加载和 PT 全量回归仍待验证。不得把本次改动宣称为已完成用户全部目标。

## 11. 用户选择完成后只读（2026-12-04）

- 用户选择完成后只读：正式完成后，同一对话用中学生能理解的语言说明结果、证据和下一步；用户可继续提问，角色可执行已允许的只读查询，不重新激活已完成卡或允许写操作。提示词和运行时已有对应实现；三文件测试 26/26，exit 0。真实 Host 对话仍需验收。
- DT 当前阻断尚未修复。现场十次 d-gate 对应同一提交，但输入快照来自三组不同测试范围；实际三个文件快照与交付 commit 对应文件逐字一致。仅比较 commit 不足以防范通用场景下的工作区脏文件；需设计基于每个 sourceRef 和内容快照的安全聚合，并同步 DT 接收与 W3 消费。不得通过绕过证据检查恢复原卡。
- 当前诊断：生产输入 artifact 的对象有 sourceRef 和 base64，现有同步 CodeState 只保存 ArtifactRef，不直接包含路径；在选择器构造唯一目标前，需要可靠取得并验证对象内容，处理同路径不同版本、旧 run、缺失对象与多项重叠，并保持证据不可伪造。本项仍未实施。
- 进一步核对：DT 目标解析、DT 完成、W3 父卡选择及发布均使用同步的 currentReviewEvidenceDigests；artifact store 的 readJson 是异步且校验 canonical/hash。不能简单在同步领域函数里猜测文件顺序，也不能只合并 commit，否则同一路径在不同 run 间变化会被掩盖。当前尚无经过验证的跨入口文件快照聚合实现，DT 仍不可安全续跑。
- 新增隔离的快照核验基础：readJson 校验每个 artifact 后，验证快照前后一致、仓库/提交一致，再按 sourceRef 合并并拒绝同路径冲突；测试 8/8。只读投影本案记录得到 10 个 run、3 个文件和唯一聚合摘要，结果不写生产。**该基础尚未接入同步的 DT/W3 目标、接收和发布入口，不能宣称 DT 修复完成。**
