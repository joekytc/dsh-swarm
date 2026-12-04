# DT 复检被未跟踪文件误判为交付变更（2026-12-04）

## 问题与运行时事实

- 链：`ch_1_mx7jdurg`（【需求】简知企微管家 V1.3 前端实施），目标仓库
  `/Users/jc/Documents/work/workspace/dsh-dashboard-smoke`，目标分支 `feat/smoke-main`。
- DT 卡：`t_6_mx8jp6sf`（`dt` / `review-impl`）。看板显示「执行中断」，点击卡片详情
  「继续」后长期停在「就绪」，会话未生成。
- 事件时间线（`~/.dsh/storages/kanban/events.jsonl`）：
  - `seq 5438` 18:02:50 `runtime/interrupted`：`review-current-input-mismatch`
    （Restore the delivered commit, clean worktree, and recorded run artifacts）
  - `seq 5441` 18:11:21 `runtime/attempt-reserved`，此后**没有** `attempt-started`
    / `attempt-ended`
  - `seq 5443` 19:54:55 `runtime/interrupted`：`session "<DT session>" is already
    owned by an active write handle`
- 交付事实：D 卡 `done`，交接 commit `bbed80432af92ceb5bbd5b6254d25b60137de829`，
  worktree `/Users/jc/.dsh/storages/kanban/delivery-worktrees/ff5429d8e2d12d123373d4a77fa23e76`，
  分支 `dsh-swarm/ff5429d8e2d12d123373d4a77fa23e76`；10 个 `d-gate` 运行的最新评估均为
  `satisfied`；20 份 stdout/stderr 产物哈希一致；tracked 工作区干净。

## 被证伪的假设

「D 卡工作在临时 worktree、DT 卡的创建在原工作区，导致 DT 检查的产物缺失或不一致」不成立。

DT 的完成校验把 `agentCwd` 传成 `run.before.worktreeDir`
（`src/services/kanban-provider.ts:555`），即 D 运行时记录的那一个目录；并强制断言
`checked.worktreeDir === run.before.worktreeDir && checked.branch === run.before.branch`，
外加 `runtime/delivery-anchor-bound` 锚点核对。原工作区与交付 worktree 的 6 个文件内容
不同是设计如此（交付 commit 只存在于 worktree 分支），不影响评审对象。

## 根因

交付判定把**未跟踪文件**当成交付代码变更，于是 P 阶段留在交付 worktree 里的
OpenSpec checklist 副本（5 个未跟踪文件）让评审失败：

1. `src/services/contract-production.ts` 的 completion-snapshot 路径用
   `git status --untracked-files=all` 判定工作区是否仍等于交付 commit。
   该处已由 `5ededdd` 改为 `--untracked-files=no`。
2. **同一根因在 dt-recheck 路径被遗漏**：DT 角色自己的针对性复检工具
   `kanban_dt_recheck` 走 `src/services/contract-production.ts` 的 `dt-recheck` 分支，
   仍用 `--untracked-files=all`，未跟踪的 checklist 副本会让它报
   `review-delivery-changed`，复检工具在真实交付上不可用。

另外两项使故障持续：

3. 工作区残留的临时调试代码（`DSH_SWARM_DEBUG_SNAPSHOT`、伪造 artifact、调试白名单）
   会让全部 10 个完成快照校验失败。
4. 3080 上的进程于 18:09 启动，运行的是 18:09 时的 lib，未包含 `5ededdd`；
   18:11 那次派发留下的会话写句柄未随进程释放，导致后续每次「继续」都撞
   `SessionAlreadyOwnedError`，卡在 `attempt-reserved` 之后、`attempt-started` 之前。

## 修复范围

- `5397a42`：dt-recheck 路径的交付绑定改用 `--untracked-files=no`，与 completion-snapshot
  采用同一判断——交付 commit 定义被评审的代码，只有 tracked 变更能使其失效。
- `5ededdd`：completion-snapshot 路径的同一判断（先前提交）。
- 清除 `src/services/contract-production.ts` 与 `lib/` 中的临时调试代码。
- 运行期：停止 18:09 的旧进程，以新构建的 lib 重启 3080（PID 21818，22:28:48 启动，
  lib 构建于 22:25:51），旧写句柄随进程释放。
- 不改 worktree 目录方案：它与本次故障无因果关系，按减法原则不扩大改动面。

## 验收记录

- 真实链完成快照探针（真实事件流副本 + 真实交付 worktree，10 个 `d-gate` 运行）：
  清除调试残留后 **10/10 通过**；带调试残留时同一探针 0/10 全败。
- 变异验证（completion-snapshot 退回 `--untracked-files=all`）：新增回归测试立即失败，
  证明该用例不是恒真。
- 变异验证（dt-recheck 退回 `--untracked-files=all`）：复检直接返回
  `{"ok":false,"code":"review-delivery-changed"}`，证明该路径确实是真故障。
- 新增回归用例 `tests/dispatcher/v2-role-prompt-dt-w3.test.ts`
  「keeps the D completion snapshot verifiable when the plan names only anchor references」：
  通过。`v2Chain` fixture 增加 `anchorOnlySourceRefs` 与 `projectMethod` 两个开关，
  默认行为不变。
- `tests/tools/dt-recheck-production.test.ts`：补充未跟踪 checklist 副本不阻断复检的场景；
  「运行期间变更」场景改用 tracked 改动表达，绑定仍能检出。
- `npm run typecheck`：无输出，exit 0。
- `npm run build`：`tsc -p tsconfig.build.json` 与 `scripts/build-client.mjs` 均 exit 0；
  `lib/client.js` 509465 bytes。`lib/services/contract-production.js` 调试残留计数为 0。

## 预先存在的失败（未由本次改动引入，也未在本次修复）

- `tests/dispatcher/v2-role-prompt-dt-w3.test.ts`：13 failed（纯 HEAD 基线同样 13 failed；
  本次新增用例为第 11 个通过）。
- `tests/tools/dt-recheck-production.test.ts`：4 failed（纯 HEAD 基线同样失败）。
- 共同根因是环境性 `exitCode 127`（宿主命令不可用），与交付判定无关。

## Live acceptance 未完成

- 浏览器对本机 `http://127.0.0.1:3080` 的 origin 审批连续两次超时，Chrome 扩展连接亦不可用，
  因此**未能自动点击看板「继续」**。最终「点继续跑通 DT」由用户在真实浏览器完成。
- 当前 DT 卡状态为 `interrupted`，`runtime.current` 仍指向
  `roundId=8f01e800-e931-4574-8a05-da5a09d2bd72` /
  `attemptId=91838e37-5983-4d5e-939a-f9cf247ffece`，
  `interruptionId=986352f7-f1af-4264-addf-397198fc0239`。
- 真实 DT 会话生成、评审自然汇报与后续 W3 流转均未验证。

## 下一步验收

1. 在看板点击 DT 卡「继续」，确认事件流出现 `runtime/attempt-started` 与真实 DT 会话，
   且不出现 `contract-context-unavailable` / `review-current-input-mismatch`。
2. 确认 `~/.dsh/storages/kanban/dispatcher.log` 不再出现
   `SessionAlreadyOwnedError`。
3. DT 评审阶段调用 `kanban_dt_recheck` 时，确认不再报 `review-delivery-changed`。
4. 按 P → W2 → D → DT → W3 顺序补齐上下游证据，不以单点通过替代全链路闭合。

## 教训

- 同一语义判断在两条路径上重复实现时，修复一处不等于修复两处；本次先修
  completion-snapshot，遗漏了 dt-recheck，直到按角色工具逐个排查才发现。
- 未跟踪文件不改变被评审的代码，但仍会改变「工作区是否等于交付」这一判断；
  交付 commit 才是被评审对象。
- 排查结论必须由真实事件流与真实产物验证，不能由单一假设或旧会话结论替代。
- 运行中的宿主进程可能加载旧构建；改完源码必须重建 lib 并重启对应进程，
  否则验证的是旧代码。
