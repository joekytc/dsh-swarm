# correctable 类 blocker 没有条件适配器，解除阻塞被永久拒绝

## 问题
- 原始反馈：DT 复审卡 `t_2_mx99ni6p` 点击「继续修（原卡续跑）」解除阻塞时报 `Error: condition-unverified: the current blocker has no verified resolution proof`。
- 链/任务/角色：链 `ch_1_mx7jdurg`，DT 复审卡 `t_2_mx99ni6p`。
- 预期行为：插件侧修复 checklist 校验后，人工解除阻塞应能把卡片放回可运行状态，让 DT 重新提交完成。

## 结论
- 成立性：已发生（运行时事件与源码一致）。
- 运行时事实：seq=6239 `task/blocked`，reason=`checklist-rework-review-invalid: cannot resolve repair issue refs`，category=`correctable-exhausted`，owner=`agent`。该卡没有 `task/completed`，因此 `state.handoffs` 中没有该卡的 handoff。
- 源码事实：`src/services/runtime-control.ts` `applyBlockedDispositionFromBoard()` 只识别三类 blocker：`stale-reclaim:` 前缀、`runner-interrupted|model-unavailable:` 前缀，其余全部落入最后的 OCR preflight 兜底分支。`checklist-` 前缀不属于任何一类，于是走 OCR 复检并失败，返回 `condition-unverified`。源码注释已承认该模式：「A generic environment obstacle has no verified condition adapter, so the blocked-disposition path cannot release it」。
- 推断或未知：真实链上的解除动作尚未在重启后重放，本次通过单元测试覆盖该路径。

## 证据时间线
| 顺序 | 来源与定位 | 观察到的事实 | 能证明/不能证明 |
|---|---|---|---|
| 1 | `events.jsonl` seq=6239 | reason 为 checklist 拒绝，category=correctable-exhausted | 证明 blocker 分类落在无适配器区间 |
| 2 | `runtime-control.ts` 分类分支 | 三类已识别前缀，其余走 OCR 兜底 | 证明 OCR 兜底是语义错配的根因 |
| 3 | `projection.ts` / `kanban-service.ts` handoff 投影 | handoff 只在 `task/completed` 时落库 | 证明被阻断卡没有 handoff，复检缺少输入 |
| 4 | `tests/services/runtime-control.test.ts` 新用例 | 预检仍失败时不放行；同一预检通过后放行 | 证明条件适配器行为正确 |

## 根因与同类排查
- 根因：解除阻塞要求「条件已解决」的可验证证明，但 `correctable-exhausted` 类 blocker 没有对应适配器，被错误地当成 OCR 不可用来复检。
- 促成因素：checklist 闸阻断时未持久化被拒交付，复检缺少输入；插件修复源码后旧卡仍卡在 blocked，形成自锁死循环。
- 相关角色/入口：所有以 `checklist-` 前缀阻断的 D/DT/W3 卡都在同一区间；其他前缀（`delivery required`、`review evidence required` 等）同样落入 OCR 兜底，属同类缺口。

### 存量卡补充（2026-12-07）

首次修复后仍报 `the blocked card has no recorded handoff to re-check`。根因：checklist 闸阻断时 `task/completed` 未写入，板上没有该卡的 handoff；修复只让**新**阻断事件携带 `rejectedHandoff`，存量阻断事件（seq=6239）没有该字段。

补上的兜底：从角色 session 日志恢复被拒交付。真实链核验结果（`t_2_mx99ni6p`）：恢复出的交付 `verdict=pass`，5 条 issue 全部 `resolved=true`，refs 覆盖 story-2/4/5/6/8，与 DT 评论一致。恢复出的交付随后写入新事件 `task/blocked-completion-input`，使解除动作与其重放绑定同一份事实，不回写历史事件。

### 兜底首次仍失败的修正

首次兜底只尝试了扁平路径 `root/<sessionId>/`，但 session 实际落在 `root/<cwd-slug>/<sessionId>/`。被阻断的卡不记录 session 工作目录，无法猜测该 slug，因此改为按 sessionId 扫描会话桶（session id 唯一）。生产路径不传 cwd 时的真实链核验：恢复成功，`verdict=pass`、5 条 issue 全部 `resolved=true`；对真实状态跑 `evaluateChecklistLifecycle` 得到 `{"ok":true,"validator":"local"}`。

### quiescence 缺口

条件成立后解除阻塞还需要 Host quiescence 证明。blocked 会让卡以 `attempt-ended outcome=failure` 收口，Agent 随即不在活注册表；此时 `quiesceRuntimeAgent` 报 `live Agent is unavailable`，而 `quiesceMissingRuntimeAgent` 在 Host 暴露 terminals 时报 `terminal owner cannot be verified without its Agent`。

修法：把「Agent 缺席」与「attempt 已 settled 为 failure」这两个持久事实合并作为系统主动终止的证明。该证明只用于解除阻塞的 quiescence，不放宽任何条件校验；`agentPresence=absent` 的证据在投影层与 `runtime-environment-continue-requested` 同等对待。真实链核验：`isSettledFailureAttempt=true`、`checklist verdict={"ok":true}`、交付可恢复。

## 推荐方案
- 改动边界：
  1. 新增第四个条件适配器 `runtime-checklist-recheck-resolved`，证明方式是重新执行同一张卡的 checklist 完成前校验。
  2. checklist 闸阻断时把被拒交付写入阻断事件的 `rejectedHandoff`，供复检使用；不写入 `state.handoffs`，不伪造完成。
  3. 匹配校验 `src/domain/runtime-checklist-condition.ts` 与投影校验同步识别新条件。
- 拒绝/失败时指引：复检仍失败 → 继续 `condition-unverified`，卡片保持 blocked；复检通过 → 记录条件并解除阻塞。
- 保留的合法能力：quiescence 证明、block epoch 一致性、条件 digest 与交付 digest 绑定全部保留。
- 不做的事：不放宽解除阻塞的证明要求，不按用户声明直接放行，不伪造完成事件。
- 验收条件：`tests/services/runtime-control.test.ts` 新用例通过且移除修复后失败；typecheck、build、`git diff --check` 通过。
- 需用户确认的决策：无。

## 问题清单
- 文件：`docs/issue-checklist/2026-12-07-correctable-blocker-no-condition-adapter.md`
- 状态：已修复（待真实验收）
