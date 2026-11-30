# W5 真实链验收清单（用户执行）

本清单用于**用户跑一条真实需求**时的取证与人工验收。它不改变任何系统行为，也不代替自动化测试。

## 0. 前置：确认加载的是哪一份构建

```bash
ls -l ~/.dsh/profiles/web/node_modules/@joekytc/dsh-swarm
stat -f '%Sm %z %N' ~/.dsh/profiles/web/node_modules/@joekytc/dsh-swarm/lib/index.js
```

记录：`lib/index.js` 的 mtime 与字节数、以及软链指向的仓库路径。**若 profile 未重载，跑链前先重载；构建时间早于源码改动时间即说明跑的不是新构建。**

## 1. 一键取证（只读）

```bash
node scripts/collect-v2-evidence.mjs <chainId> [taskId] > /tmp/evidence-<chainId>.json
```

输出包含：构建事实、链协议、任务清单（含每次 `task/completion-rejected` 的 code/fields）、合同事实（policy/plan/run/assessment）、运行事实（round/attempt/continue/interruption/revision 激活）、发布事实（页路径 + contentDigest）、评审证据、交付事实（commit/branch/worktree/changed_files/page_path/kb_url/publication）、dispatcher 日志命中行。

**取证时不得修改现场**：不补跑工具、不改卡、不清库、不重放事件。需要重跑时另起一条链。

## 2. 逐项人工核对（每项都要能指到上面的证据包字段）

| # | 验收项 | 看哪里 | 通过标准 |
|---|---|---|---|
| 1 | 构建与配置 | `build.*` | profile 指向候选构建；`lib/index.js` mtime 晚于最后一次源码改动 |
| 2 | 批准引用 | `contract.policyApprovals` / `planAdoptions` | policyRef / planRef 的 id、revision、digest 与批准回执逐字一致；无「自报已批准」 |
| 3 | 事件序列 | `events.timeline` | 每个阶段都有 `task/created` → `task/claimed` → `task/completed`；seq 连续、无跳号解释 |
| 4 | 完成调用 | `tasks[].rejections` | 正常链上完成拒绝为 **0**；若非 0，每条都必须带**真实字段路径**（如 `metadata.pt_decision.needed`），不得出现 `[]` 或 `'[checklist-contract] … must be 1'` 这类消息型字段 |
| 5 | 会话与工具结果 | `tasks[].toolUse` + 会话流 | `kanban_complete` 的调用数与持久 `runtime/tool-used` 对齐；dryRun 记为只读（read-only），正式提交记为 closeout |
| 6 | 提交与工作区 | `deliveries[].delivery` | `commit_hash` / `branch` / `worktree_dir` 与目标仓库真实一致；D 的 `worktree_dir` 为绝对路径 |
| 7 | 系统验证产物 | `contract.runs` / `contract.assessments` | 每个 automated 计划项恰好绑定一条 GREEN run 与 assessment，且 run 的 policyRef/planRef 等于当前生效引用 |
| 8 | 页面摘要 | `publications[].contentDigest` | W2/W3 发布回执的 page_path 与 contentDigest 与持久 publication 记录一致；缺回执时**由系统补齐**仍应完成，显式冲突值必须被拒 |
| 9 | 中断与恢复 | `runtime.interruptions` / `continues` | 中断码属预期类别（`closeout-missing` / `tool-limit` / `runtime-unavailable`）；每次 continue 都绑定具体 `interruptionId`；无「无中断却续跑」 |
| 10 | 停因真实 | 续跑提示词 | 角色会话里同时看到**系统停因**与**用户续跑说明**，且续跑说明不覆盖停因 |
| 11 | 返工闭环 | `tasks[].reworkOfTaskId` | 返工卡由系统创建、指向源卡与评审卡；返工卡正文与渲染一致；上一轮正文不得出现在返工卡提示里 |
| 12 | legacy 静默 | dispatcher 日志 | legacy 链在启动补扫中只出现 `refused chain=…`，不再出现 `executing chain=…` |

## 3. 判定

- 12 项全通过 → 记「真实链验收通过」。
- 任一项不通过 → 记 `blocked`，写明**卡号 + 停因 + 失败层**（工具执行 / 校验 / 写入后 / 状态流转），**不得**用「模型没按提示做」结案。
- 任何一条拒绝若仍带空字段或消息型字段 → 属本轮未修完的回归，直接判不通过。

## 4. 回执模板

```
chainId:            <chainId>
taskId(s):          <taskId,...>
build lib mtime:    <...>
evidence file:      <path to evidence json>
items 1-12:         pass / fail（第 N 项：<现象>）
blockers:           <无 | 卡号 + 停因 + 失败层>
verdict:            pass / blocked
```

收到这条回执后，由独立验收子智能体与主控继续对账，再更新 W5 结论与 G2 的 21 行 Host-only。
