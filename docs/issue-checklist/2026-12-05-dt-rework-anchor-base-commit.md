# 返工 D 卡无法启动：锚点 base commit 与执行目录错配（2026-12-05）

## 问题与运行时事实

- 链 `ch_1_mx7jdurg`，DT 卡 `t_6_mx8jp6sf` 于 2026-12-05 01:37:02 完成，
  结论 `verdict=fail`（`seq 5640 contract/review-recorded` / `5641 review/failed` / `5644 task/completed`）。
- 系统据此生成返工 D 卡 `t_1_mx99ni6p`（`seq 5647 task/created`，
  `seq 5650 runtime/rework-bound`）。
- 返工 D 第一次派发失败：

  ```
  seq 5651 runtime/round-opened
  seq 5652 runtime/attempt-reserved   sessionId=kbn-t_1_mx99ni6p
  seq 5653 runtime/attempt-ended     outcome=failure
        code=unknown category=runtime-assembly
        detail=delivery-anchor-unavailable: approved delivery checkout is not at the approved base commit
  seq 5654 runtime/interrupted
  ```

- 用户在看板点「继续」，得到第二条错误：
  `activity-unknown: session "kbn-t_1_mx99ni6p" not found`。

派发器日志：
`2026-12-04T17:37:19.400Z [delivery-anchor] task=t_1_mx99ni6p failed closed: approved delivery checkout is not at the approved base commit`。

### 现场 Git 事实

| 检出 | HEAD | 分支 |
|---|---|---|
| 批准工作区 `/Users/jc/Documents/work/workspace/dsh-dashboard-smoke` | `6e5651bf`（policy baseline） | `feat/smoke-main` |
| 源 D 交付目录 `~/.dsh/storages/kanban/delivery-worktrees/ff5429d8e2d12d123373d4a77fa23e76` | `bbed8043`（源 D 的交付 commit） | `dsh-swarm/ff5429d8e2d12d123373d4a77fa23e76` |

返工 D 的 base commit 就是源 D 的 `bbed8043`。它**只存在于源 D 的交付分支上**：
`git branch -a --contains bbed8043` 只有 `dsh-swarm/ff5429d8e2d12d123373d4a77fa23e76`；
`bbed8043` 不是 `feat/smoke-main` 的祖先；批准工作区的 HEAD 仍是 baseline `6e5651bf`。

## 根因

### 一、返工路径的执行目录与 base commit 结构性错配

`src/dispatcher/agent-runner.ts` 的锚点准备段（返工分支）取
`state.handoffs.get(sourceTaskId).metadata['commit_hash']` 作为 `baseSha`，
再把 **批准工作区**作为唯一执行目录交给 `prepareDeliveryWorktree`。

`src/services/delivery-worktree.ts` 的 `prepareLocked` 对该目录要求三件事同时成立：

1. 当前分支 == `policy.body.repo.targetBranch`
2. `HEAD` **精确等于** `baseSha`
3. 工作区干净

返工场景下这三条不可能同时成立：base 是上一轮 D 在**它自己的交付分支**上产生的 commit，
批准工作区既不在那个分支上，HEAD 也不是那个 commit。断言 2 必然失败。

这是「D 不再建临时 worktree」新设计（`docs/superpowers/plans/2026-12-04-d-branch-binding-without-worktree.md`）
与「返工从源 D commit 起步」语义之间的缺口：新设计把执行目录钉死在批准工作区根，
但没有为返工场景保留源 D 交付目录这个唯一持有 base commit 的检出。

### 二、锚点脏检查口径与仓库既有决策冲突

`prepareLocked` 与 `checkRegisteredWorktree` 用 `--untracked-files=all` 判脏。
但仓库已有已提交决策 `5ededdd fix(review): judge delivery worktree by tracked changes only`：

> Only tracked changes can alter the delivered code. Untracked files — the P checklist copy,
> for example — are not part of the commit and are verified by their own consumers.

源 D 的交付目录里正好躺着 5 个未跟踪的 P 卡 checklist 产物
（`openspec/changes/wecom-butler-v13-group-send-config/*`）。即便基线与分支都对齐，
未跟踪文件也会让绑定被「dirty」拦下。

### 三、`session not found` 是次生症状，但确实独立阻塞续跑

返工 D 的 anchor 准备发生在会话创建之前，attempt 在 anchor 阶段就失败，
**session 从未创建**（事件流无 `task/session-created`）。

用户点「继续」时，`src/services/runtime-control.ts` 的 `quiesceForContinuation` 走
`quiesceMissingRuntimeAgent` → `host.subagents.listDescendants` → 宿主 `session-query`
的 `observeSession(sessionId)`。宿主对「该 session 没有持久化日志」抛
`SessionQueryError('session "..." not found', 'SESSION_QUERY_SESSION_NOT_FOUND')`，
插件把它当「活动未知」，返回 `activity-unknown` 并 fail-closed 拒绝续跑。

也就是说：**「session 从未存在」被误判成「session 存在但活动无法证明」**，
续跑被永久卡住，用户即使修好锚点也无法用「继续」恢复这张卡。

## 修复

### 修复一：返工路径锚定到源 D 的交付目录

- `src/services/delivery-worktree.ts`：新增可选入参 `executionDirectory`。
  未传时沿用批准工作区（首轮 D 语义不变）；传入时以该目录为执行目录，并新增
  **同一 Git 身份校验**（`--git-common-dir` 必须与批准仓库一致）。
  base commit 解析、分支、HEAD 精确等于 base、干净检查全部改为对执行目录执行。
- `src/dispatcher/agent-runner.ts`：返工分支从源 D 的 handoff `worktree_dir`
  （回退到源 D 的持久锚点 `worktreeDir`）取执行目录，并校验源锚点 `baseSha`
  与源 D 的 `commit_hash` 一致，不一致则 fail-closed。

证据强度不降：base 仍必须**精确等于**源 D 的交付 commit；执行目录仍必须与批准仓库
同一 Git 身份；分支与 HEAD 仍逐字校验。

### 修复二：锚点脏检查只看 tracked

- `src/services/delivery-worktree.ts`、`src/services/worktree-binding.ts`：
  `git status --porcelain=v1 -z --untracked-files=no`。

与已提交的 `5ededdd` 决策对齐，未跟踪文件由其各自消费者验证。

### 修复三：区分「session 从未存在」与「活动未知」

- `src/services/runtime-host-quiescence.ts`：新增 `isAbsentSessionCatalog()`，
  识别宿主稳定的 `SESSION_QUERY_SESSION_NOT_FOUND` 错误码。
  `quiesceMissingRuntimeAgent` 读取后代目录时遇到该错误，判定为「该 session 没有持久化
  日志，因而没有后代目录、也就没有后代活动」，按**已证实的缺席**继续，而不是报活动未知。
  其它任何目录读取失败（损坏、持久化失败、超时）保持 fail-closed。

## 前后对比

| 项 | 修复前 | 修复后 |
|---|---|---|
| 返工 D 锚点执行目录 | 固定为批准工作区根 | 源 D 的交付目录（持有 base commit 的唯一检出） |
| base commit 校验 | 与批准工作区 HEAD 比对 → 必然失败 | 与执行目录 HEAD 精确比对 → 通过 |
| Git 身份校验 | 批准仓库自比 | 批准仓库与执行目录 `--git-common-dir` 必须一致（新增） |
| 锚点脏检查口径 | `--untracked-files=all`（P 卡 checklist 副本阻塞绑定） | `--untracked-files=no`（与 `5ededdd` 一致） |
| 「继续」时 session 从未存在 | `activity-unknown: session "..." not found`，永久 fail-closed | 识别为已证实的「无后代活动」，放行续跑 |
| 其它目录读取失败 | fail-closed | 仍 fail-closed（不放宽） |

## 做对了什么

1. **没有为修复而放宽证据强度**：base 仍要求精确等于源 D commit；执行目录新增同一 Git
   身份校验，比原先只校验批准仓库自身更严。
2. **没有引入第二套权威**：执行目录来自源 D 的持久锚点/handoff，不是模型自报字段。
3. **口径统一到已提交决策**：未跟踪文件的处理与 `5ededdd` 对齐，而不是另立一套。
4. **区分「未存在」与「未知」**：只对宿主稳定的 `SESSION_QUERY_SESSION_NOT_FOUND` 放行，
   其它任何失败保持 fail-closed。
5. **失败基线可区分**：用 `git stash` 对比证明既有失败在改动前就存在，本改动零新增失败。

## 预期效果

- 返工 D 卡 `t_1_mx99ni6p` 能成功完成锚点绑定并建立会话。
- 返工 D 在源 D 的交付目录继续工作，天然保留上一轮成果，lint diff base 为锚点
  `baseSha`（= 源 D commit），只对增量做校验。
- 看板「继续」不再因「session 从未存在」被永久拒绝。
- 首轮 D 路径行为不变（`executionDirectory` 未传时沿用批准工作区）。

## 验收记录

| 检查 | 结果 |
|---|---|
| `tests/services/delivery-worktree.test.ts` | 新增 4 例通过（返工绑定 / HEAD 不符拒绝 / tracked 脏拒绝 / 未跟踪副本放行）；既有 3 例失败为其他会话未提交改动导致，stash 对比基线一致 |
| `tests/services/runtime-host-quiescence.test.ts` | 18/18 通过（新增 2 例：未持久化 session 放行 / 其它失败仍拒绝） |
| `tests/services/worktree-binding.test.ts` | 15/15 通过 |
| `tests/dispatcher/agent-runner.test.ts` | 74 失败 / 21 通过 —— stash 对比证明 74 失败在改动前完全相同，零新增失败 |
| `tests/tools/dt-recheck-production.test.ts` | 9 失败 / 9 通过 —— **失败属「取消 worktree」新设计**：fixture 仓库用 `update-ref` 直接指向 commit、未 checkout 工作树，`git status` 呈现 tracked 删除，新设计要求「执行目录 = 批准仓库根且 HEAD == base」后该 fixture 不再成立。移除本次 `executionDirectory` 增量后仍 9 失败，证明与本次修复无关 |
| `tests/dispatcher/v2-role-prompt-dt-w3.test.ts` | HEAD 基线 2 失败；叠加「取消 worktree」新设计后 5 失败；再叠加本次增量后 7 失败。逐项剥离验证：移除本次 `executionDirectory` 增量后仍为 7 失败，故新增的 5 个失败全部来自新设计，本次修复零新增失败 |
| `npm run typecheck` | exit 0 |
| `npm run build` | exit 0，`lib/client.js` 509556 bytes |
| 产物核对 | `lib/services/delivery-worktree.js` 含 `executionDirectory`；`lib/services/runtime-host-quiescence.js` 含 `SESSION_QUERY_SESSION_NOT_FOUND`；`lib/dispatcher/agent-runner.js` 含返工执行目录装配 |
| 真实仓库探针 | 对真实批准仓库 + 真实交付目录 + 真实 `bbed8043`：源交付目录绑定成功（worktreeDir / branch / baseSha / sourceTaskId 全部逐字相符）；同一 base 用批准工作区当执行目录则被 `not at the approved base commit` 拒绝——正是现场失败场景。探针为临时文件，已删除，未入库 |
| 变异验证 | 撤掉 `executionDirectory` 分支 → 3 个返工用例立即失败；撤掉 `isAbsentSessionCatalog` 判定 → 2 个用例立即失败 |

### 失败归因方法

本次修复与「取消 worktree」新设计（其他会话未提交改动，改动时间 2026-12-04 23:xx）落在同一批
文件里，无法用 `git stash` 整文件区分。归因采用逐项剥离：

1. 整文件 stash → 得到纯 HEAD 基线
2. 只移除本次增量（`executionDirectory` 分支、`isAbsentSessionCatalog` 判定）→ 得到「新设计」基线
3. 两个基线的失败集合与完整改动的失败集合对比

结论：本次修复**零新增失败**；上表列出的既有失败全部来自新设计对 fixture 仓库的更严格要求。

## 未闭合

- **真实链路验收**：返工卡 `t_1_mx99ni6p` 需在重启后的桌面端点「继续」验证。
  构建成功不等于运行中的宿主已加载新 `lib/`。
- 返工 D 完成后，DT 复审卡的评审对象与证据链是否仍与本修复一致，需真实链路确认。
- `docs/superpowers/plans/2026-12-04-d-branch-binding-without-worktree.md` 的任务 1
  描述里未区分首轮/返工执行目录，建议后续补一句（本次未改动该计划）。
- 新设计带来的既有失败（`dt-recheck-production`、`v2-role-prompt-dt-w3` 的 fixture 仓库
  未 checkout 工作树）需要单独修 fixture，本次未夹带修复。

