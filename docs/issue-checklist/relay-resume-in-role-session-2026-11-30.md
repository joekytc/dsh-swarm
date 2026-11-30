# 中继任务恢复入口：不应经主 agent 注入提示词续跑

日期：2026-11-30
状态：**待用户审阅**（本轮不实施；仅登记待跟进）

## 问题

- **原始反馈（2026-11-30，用户）：** 出现「中继」任务状态时，不要采用 `/kanban-continue` 的方式在主 agent 里对中继任务卡注入提示词来继续 running——这太反直觉，也不是当初的设计。应当直接在对应角色卡的对话里恢复 running 状态。
- **链路/任务/角色：** 任意进入「运行时中继」等待的 V2 角色卡（D / W / PT / DT 等），主 agent 通过 `/kanban-continue` 命令恢复的路径。
- **预期行为：** 用户在**该角色卡自己的对话**里继续，卡就地恢复 running；不需要绕到主 agent 下命令，也不需要系统向角色会话注入一条续跑提示词。

## 结论

- **成立性：源码已证实的当前行为，与用户的设计意图不符。** 这不是一次运行事故，而是入口设计的缺口；尚未取得真实链事件证据，本项按「待复现 + 待决策」处理。
- **当前实现（源码事实）：**
  - `src/tools/main-session-tools.ts:272-305`：`kanban_continue` 只注册在主会话工具面，要求 actor 为 `human`、顶层会话身份可解析，并要求**当前真实用户 RPC** 与匹配宿主工具调用；工具描述要求用户逐字输入 `/kanban-continue <chainId> task <taskId> interruption <interruptionId>`。
  - `src/services/runtime-control.ts:220-260`：`continueFromMainUser` 要求 `proof.toolName === 'kanban_continue'`，且 `chain.ownerSessionId === proof.sessionId`——**恢复资格绑定在链的 owner 会话（主 agent）**，角色会话无法作为恢复凭证来源。
  - 恢复成功后由系统向角色 Agent 注入 environment-unavailable 的恢复上下文（`src/dispatcher/contract-context.ts`，回归见 `tests/dispatcher/continuation-note.test.ts`），角色会话是被唤起方，不是发起方。
- **「中继」的既有设计出处（说明用户诉求与原设计同源）：**
  - `docs/superpowers/plans/2026-11-18-d-test-method-alignment.md:23` 第 8 条：D 卡内受控修订闭环；环境/方法不可用时「进入运行时中继」。
  - `personas/persona-d.md:12`：受控执行器不可记录候选方法时「进入运行时中断/中继等待用户选择」，不得把环境故障写成需求 blocked。
  - `docs/superpowers/specs/2026-11-19-environment-probe-auto-resume-design.md`：环境类中断的恢复上下文设计（插件不做不确定性环境探针）。
  - `docs/issue-checklist/2026-11-18-v2-blocked-recovery-audit.md:52,71,144`：环境类解除缺少可核查事实时**保持中继/阻塞**——中继是等待用户选择，不是自动恢复。
- **推断/未知：** 是否已有真实链用 `/kanban-continue` 恢复过中继卡、恢复后角色会话是否真正拿到正确停因，尚无本轮事件证据；角色会话能否作为恢复凭证来源，取决于宿主是否允许在角色会话上产生可校验的用户 RPC 凭证。

## 证据时间线

| 顺序 | 来源与定位 | 观察到的事实 | 能证明 / 不能证明 |
|---|---|---|---|
| 1 | `src/tools/main-session-tools.ts:272-305` | `kanban_continue` 仅主会话、仅 human、必须精确用户命令与宿主 callId 证明 | 能证明恢复入口当前只有主会话一条 |
| 2 | `src/services/runtime-control.ts:237-249` | 要求 `toolName=kanban_continue` 且 `chain.ownerSessionId === proof.sessionId` | 能证明角色会话不是合法恢复发起方 |
| 3 | `src/dispatcher/contract-context.ts` + `tests/dispatcher/continuation-note.test.ts` | 恢复时向角色 Agent 注入环境中断恢复上下文 | 能证明续跑说明由系统注入；不能证明真实链上的注入文本是否被正确消费 |
| 4 | 上述计划/人格/问题清单 | 「中继 = 交回用户选择」，且必须可核查解除事实 | 能证明用户诉求与既有设计一致；不能证明当前入口形态被批准过 |

## 根因与同类排查

- **根因：** 中继的语义是「环境类不可自动解除，等用户选择」，但系统只提供了「主 agent 命令 + 系统注入提示词」这一条恢复入口。角色卡自身会话没有恢复入口，用户被迫绕到主 agent，形成与直觉相反的操作。
- **促成因素：** 恢复凭证（`ownerSessionId` + 主会话 RPC + 宿主 callId）绑定在链 owner 上，而不是绑定在「这张卡的角色会话」上；这使「在角色对话里恢复」在结构上不可表达。
- **同类排查（尚未逐项取证，按待办登记）：** 同一入口模式还出现在
  - 看板/Board 侧的 continue 入口（`src/dispatcher/runtime-view.ts` 与 `src/services/runtime-control.ts` 的 board 分支）——是否同样只对 owner 会话开放；
  - `kanban_approve_tdd_revision` 的 Ask Me 路径（主会话批准、角色会话续跑）——是否也存在「主 agent 批准 → 注入角色卡」的同类逆向操作；
  - `src/dispatcher/watchdog.ts` / `stall-watchdog.ts` 的自动重唤醒与中继的关系：自动重唤醒是否会把中继卡拉回 running，从而与「等待用户选择」冲突。
- **范围提醒：** 任何「让角色会话也能恢复卡」的方案都会改变**谁有权恢复一张卡**的授权判定，并可能触及 owner 会话语义、续跑说明来源、W4 恢复摘要与 W1 真实停因保留，属已批准八项决策之外的业务语义差异，必须先取得用户裁决。

## 推荐方案（本轮不实施，仅供拍板）

- **改动边界（建议方向）：** 在**角色卡自身会话**提供恢复入口：用户在角色会话直接继续即视为对该卡的恢复请求，系统在同一 `taskId` 上开新 runtime round，复用同卡修订已验证的原子流程（Ask Me 回执 / 合同与代码摘要核对 / 旧会话静止证明 / 同一卡新轮次 / 旧 attempt 迟到结果隔离）。
- **主会话 `/kanban-continue` 的定位（待用户裁决）：** 降级为「角色会话已不可用或已销毁」时的兜底，或直接移除；不保留两条并行的常规恢复路径。
- **保留的合法能力：** 中继仍然是「等待用户选择」，不因自动重唤醒而自行恢复；系统停因不得被续跑说明覆盖；同卡恢复仍要求可核查的旧会话静止证明与当前中断 ID 精确匹配。
- **失败与拒绝边界：** 缺当前中断 ID、跨卡/跨链、旧 attempt 仍活跃、旧会话无法证明已停止、Host 不可用时，一律保持原卡中继/阻塞并给出可执行的下一步；不得静默改状态。
- **验收条件（真实链为准）：**
  1. 中继卡在角色会话内直接恢复为 running，主会话不需要也不应使用 `/kanban-continue`；
  2. 恢复后 attempt / round / 中断事实 / 续跑说明在角色提示中分别可辨，真实停因不被覆盖；
  3. 旧 attempt 的迟到结果被隔离，重复恢复幂等；
  4. 拒绝路径：跨卡、跨链、旧 attempt 活跃、停因不匹配时副作用为 0，卡保持中继；
  5. 自动化测试只覆盖源码行为，**真实链验收结论单独记录**，不得用测试冒充。

## 需用户确认的决策

1. 角色卡内恢复的触发形态：用户在角色会话直接发言即恢复，还是需要角色卡上的显式确认（Ask Me / 命令）？
2. 主会话 `/kanban-continue` 是否保留为兜底，还是移除？
3. 恢复凭证来源：角色会话的用户发言如何形成可校验凭证，是否需要扩展会话事件或复用既有 RPC 证明？
4. 与看板 continue 入口、Ask Me 批准路径的关系：是否统一为同一套「同卡恢复」流程，避免三条恢复入口并存。

## 问题清单

- 文件：`docs/issue-checklist/relay-resume-in-role-session-2026-11-30.md`
- 状态：待用户审阅
- 本轮记录位置：同目录原计划 `docs/superpowers/plans/2026-11-24-v2-tool-contract-resilience/PROGRESS.md`（后续跟进项）与 `BLOCKED.md`（未实施声明）
- 未实施声明：未改源码、未改测试、未改公共 schema / 权限矩阵 / 持久事件格式；本项不计入 V2 当前交付结果，也不改变 G2 / G3.0 / W5 任何计数。
