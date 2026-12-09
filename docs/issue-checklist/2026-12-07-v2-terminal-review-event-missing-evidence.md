# v2 终态评审事件缺 evidence，返工范围校验无法解析 issue refs

## 问题
- 原始反馈：DT 复审卡 `t_2_mx99ni6p` 完成任务卡时被系统侧缺陷阻断，报 `checklist-rework-review-invalid: cannot resolve repair issue refs`。
- 链/任务/角色：链 `ch_1_mx7jdurg`，DT 复审卡 `t_2_mx99ni6p`，上一轮 DT 卡 `t_6_mx8jp6sf`。
- 预期行为：DT `verdict=pass` 且上一轮 issues 逐条 resolved 时，完成任务卡不应被系统侧阻断。

## 结论
- 成立性：已发生，且是 v2 链的系统性缺陷，不是本链偶发数据问题。
- 运行时事实：全库 `review/failed` 共 22 条，缺 `evidence` 的只有 seq=4874 与 seq=5641，全部属于 `ch_1_mx7jdurg`；其余 20 条均带 `evidence.issues`。缺失事件 payload 只有 `reviewTaskId` 与 `targetTaskId`。seq=5640 的 `contract/review-recorded` 与 seq=5644 的 DT `task/completed` 均含完整 issues 事实。
- 源码事实：`src/domain/kanban-service.ts` `buildTerminalReviewEvent()` 只写 `{ reviewTaskId, targetTaskId }`；legacy `recordReview()` 写 `{ reviewTaskId, targetTaskId, evidence }`。`src/services/checklist-lifecycle.ts` `reworkIssueRefs()` 只从该事件的 `payload.evidence.issues` 读取 issues，因此 v2 链的返工范围校验必然返回 null。
- 推断或未知：本次未在真实链上重放 DT 完成动作，真实解阻仍需重启实例后由用户在卡上重试确认。

## 证据时间线
| 顺序 | 来源与定位 | 观察到的事实 | 能证明/不能证明 |
|---|---|---|---|
| 1 | `events.jsonl` 全量扫描 | 22 条 `review/failed` 中仅 4874、5641 缺 evidence | 证明缺陷集中在 v2 终态事件路径 |
| 2 | seq=5641 原文 | payload 仅 `reviewTaskId`、`targetTaskId` | 证明事件确实缺证据 |
| 3 | seq=5640 `contract/review-recorded` | reasonKind=implementation-failure，绑定不可变 artifact | 证明权威 issues 事实存在 |
| 4 | seq=5644 DT `task/completed` | `metadata.review_evidence.issues` 完整 5 条 | 证明权威 issues 事实存在且可读 |
| 5 | `buildTerminalReviewEvent()` 与 `recordReview()` 对比 | 前者无 evidence，后者有 | 证明根因位置 |
| 6 | `reworkIssueRefs()` | 只读 `payload.evidence.issues` | 证明校验被永久阻断 |

## 根因与同类排查
- 根因：v2 终态评审事件只发信号不发证据，而返工范围校验把该事件当作唯一 issues 来源。
- 促成因素：`buildTerminalReviewEvent()` 的设计意图是「给 phase model 一个终态信号」，没有预料到 checklist 生命周期闸会复用它取 issues。
- 相关角色/入口：所有 v2 链的 PT/DT 终态评审事件都受影响；只有走到「返工 D → DT 复审 → DT 完成」路径的链才会显式报错。

## 推荐方案
- 改动边界：
  1. `buildTerminalReviewEvent()` 在 `review/passed` / `review/failed` payload 中带上已校验的 `evidence: { verdict, issues }`，来源是 `preparedReview.review`。
  2. `reworkIssueRefs()` 在事件缺 evidence 时，从该评审任务的 handoff `metadata.review_evidence.issues` 回退。
- 拒绝/失败时指引：事件与 handoff 都取不到 issues 时仍然 fail-closed，保持 `checklist-rework-review-invalid`。
- 保留的合法能力：issue refs 非空校验、resolved 布尔校验、refs 范围校验、本轮逐条 resolved 校验全部不变。
- 不做的事：不改写历史事件文件，不伪造 verdict，不放宽 issue refs 校验，不新增 policy 字段。
- 验收条件：`tests/services/checklist-lifecycle.test.ts` 全绿且新增用例在移除修复后失败；typecheck、build、`git diff --check` 通过。
- 需用户确认的决策：无。

## 问题清单
- 文件：`docs/issue-checklist/2026-12-07-v2-terminal-review-event-missing-evidence.md`
- 状态：已修复（待真实验收）
