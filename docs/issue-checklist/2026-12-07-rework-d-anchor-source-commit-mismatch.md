# 返工 D 锚点：源交付提交与源基线语义错配

## 问题
- 原始反馈：返工 D 卡（`t_1_mx99ni6p`）创建会话失败，报 `delivery-anchor-unavailable: rework delivery anchor source directory does not hold the source D commit`；看板「继续」重试同样报错。
- 链/任务/角色：链 `ch_1_mx7jdurg`，返工 D 卡 `t_1_mx99ni6p`，源 D 卡 `t_5_mx8j1nni`。
- 预期行为：返工 D 在源 D 交付目录上以源 D 交付提交为基线绑定锚点并创建会话。

## 结论
- 成立性：已发生（运行时事件已证实）。
- 运行时事实：源 D 锚点 `baseSha=6e5651bf8e1971bcb04a38844898f00c595389d4`；源 D handoff `commit_hash=bbed80432af92ceb5bbd5b6254d25b60137de829`、`branch=dsh-swarm/ff5429d8e2d12d123373d4a77fa23e76`；源交付目录仍存在于 `~/.dsh/storages/kanban/delivery-worktrees/ff5429d8e2d12d123373d4a77fa23e76`，其 HEAD 正是 `bbed8043`，且 `6e5651b` 是 `bbed8043` 的祖先，tracked 工作区干净。
- 源码事实：`src/dispatcher/agent-runner.ts` 用 `sourceAnchor.baseSha` 与 handoff `commit_hash` 做等值比较。`baseSha` 是源 D 的**基线**提交，`commit_hash` 是源 D 的**交付**提交，两者语义不同、取值必然不同。
- 推断或未知：真实链路的「继续」按钮路径未单独取证；本次修复移除的是锚点绑定前置条件，与会话创建失败同一处。

## 证据时间线
| 顺序 | 来源与定位 | 观察到的事实 | 能证明/不能证明 |
|---|---|---|---|
| 1 | `~/.dsh/storages/kanban/events.jsonl` seq 5091 | 源 D 锚点 base=`6e5651b`、目录为系统 delivery-worktrees 路径 | 证明锚点 baseSha 是基线语义 |
| 2 | 同文件 seq 5394 | 源 D handoff commit=`bbed8043`、branch 与目录一致 | 证明交付提交与基线不同值 |
| 3 | 对源目录执行 `git rev-parse HEAD` / `merge-base --is-ancestor` | HEAD=`bbed8043`，基线是其祖先，tracked 干净 | 证明源目录状态正常，失败纯属比较错配 |
| 4 | `src/dispatcher/agent-runner.ts` 返工分支 | 等值比较 `sourceAnchor.baseSha` vs `commit_hash` | 证明根因位置 |

## 根因与同类排查
- 根因：把「源 D 基线提交」与「源 D 交付提交」当成同一事实做等值校验。
- 促成因素：返工锚点语义在 `delivery-worktree.ts` 中已正确区分（`baseSha` = 返工基线 = 交付提交），但 `agent-runner.ts` 沿用了源锚点的 `baseSha` 字段名做比较。
- 相关角色/入口：`src/domain/kanban-service.ts` 与 `src/domain/runtime-projection.ts` 的返工锚点校验为 `metadata.commit_hash === anchor.baseSha`，语义正确，无需改动。

## 推荐方案
- 改动边界：新增 `resolveReworkDeliverySource` 纯函数，集中解析返工来源事实；删除错误等值比较；执行目录以系统锚点为准，模型自报 `worktree_dir` 仅作交叉校验。
- 拒绝/失败时指引：交付提交缺失、交付分支缺失、目录缺失、自报目录与锚点不一致时 fail-closed。
- 保留的合法能力：不放宽 HEAD 精确等于返工基线、tracked 干净、Git 身份一致等既有校验。
- 验收条件：`tests/services/delivery-worktree.test.ts` 全绿；typecheck/build 通过；真实链返工 D 能创建会话。
- 需用户确认的决策：无。

## 问题清单
- 文件：`docs/issue-checklist/2026-12-07-rework-d-anchor-source-commit-mismatch.md`
- 状态：已修复（待真实验收）
