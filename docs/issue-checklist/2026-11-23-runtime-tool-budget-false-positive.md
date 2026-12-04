# Runtime tool budget false positive — 2026-11-23

## 问题
- 原始反馈：P 卡显示“处理失败 / 本轮运行失败 runtime attempt is no longer reserved”。
- 链/任务：`ch_1_mwt23i2x` / `t_3_mwt24akj` / P。
- 预期：P 可读取代码和规格卡，不因只读探索工具次数被误杀。

## 结论
- 成立性：已发生。
- 运行时事实：事件 `seq=1417/1418` 记录 `tool-limit`，detail 为 `runtime per-round tool budget exhausted: read`；续跑后还出现 `write` 超预算。
- 源码事实：`RUNTIME_READ_ONLY_TOOLS` 只包含插件 KB/看板只读工具，不包含宿主 `read/glob/grep/ls/find`，导致这些默认落入 ordinary 10 次/轮上限。

## 根因
- 预算分类把宿主只读探索工具误当普通副作用工具。
- 晚到 pre-step 激活已结束 attempt 时暴露原始 `runtime attempt is no longer reserved`。

## 影响范围
- P、PT、DT、D 的宿主只读探索工具均会受影响；D 的 `write/edit/bash` 仍是 ordinary，保留副作用闸门。

## 方案
- 将 `read/glob/grep/ls/find/ocr_review` 纳入 read-only 预算分类。
- 保留 `write/edit/bash/kanban_* 写工具/wiki_write/planning_*` 的 ordinary cap，并按用户要求提高到 20 次/轮。
- 补测试：宿主探索工具不受 ordinary cap；普通工具 20 次/轮后仍拦截；同参数同错误码的 unchanged failure 仍在第 4 次拦截。

## D 角色边界
- D 的宿主只读探索工具 `read/glob/grep/ls/find` 已豁免 ordinary cap。
- D 的副作用工具 `write/edit/bash/todo_write/create_worktree/job_*` 仍受 20 次/轮 ordinary cap。
- D 的 `subagent/subagent_fork/list_agents` 仍是 ordinary cap，防止委派失控。
- 这不是按角色放宽权限，只是把明确的只读探索与副作用/委派工具分开计数。

## 状态
- 已按用户“举一反三 + 最小修复”要求实施；仍需真实 DSH Web 复验。
- 本地修复：宿主只读探索工具 `read/glob/grep/ls/find/ocr_review` 纳入 read-only 预算分类。
- `write/edit/bash` 仍保持 ordinary 10 次/轮上限：这是副作用闸门，不属于本次误伤修复。
