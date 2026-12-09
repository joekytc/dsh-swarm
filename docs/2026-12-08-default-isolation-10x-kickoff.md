# 开工提示词：默认/隔离模式 10x 实施方案

> 用法：把下面「提示词正文」整段粘贴给执行者（新会话 / 子代理 / 另一个 Codex）。
> **不要**使用 superpowers 系列工作流（不用 brainstorming / writing-plans / executing-plans / TDD skill 等）。本计划文档本身就是规格，照它执行即可。

---

## 提示词正文

### 目标（先读这段，其余都是手段）

让一条 V2 蜂群链在**默认模式**和**隔离模式**下，各自都能从 D 走到 `chain/completed`，**全程不依赖人工解释、页面正文补字段、模型自报、或人工补事件**；同时让看板在真实事件日志规模下保持亚 50 ms 响应。

可验证的硬指标（**达不到就是没做完**，不要用「差不多」「基本达成」交差）：

| 指标 | 现状（已实测，别重新论证） | 目标 |
|---|---|---|
| 看板/API 单次读延迟 | **1.1 ~ 2.1 s**（两次独立实测，绝对值随机器负载浮动），事件数 ×4 → 耗时 ×20 ~ ×164 | **< 50 ms** |
| 默认模式（执行目录 == 仓库根）V2 链闭环 | **结构上无法闭环**；已闭环的 V2 链全部走改造前 linked-worktree 老路径 | **能闭环** |
| 隔离模式 V2 链闭环 | 不可达（分支规则三处互斥） | **能闭环** |
| 链终态审计 | 占位哨兵迫使四个调用点各自特判/反向依赖/拦截 | **四调用点判定一致**（注意：`chain-auditor.ts:235` 有 `verifyPublication` 逃生口，哨兵**不是**闭环阻塞） |
| 交付缺陷发现 | 逐层暴露，W3 单卡 8 attempts | **一次 preflight 返回全部 findings** |
| 通用写路径 | 无跨进程锁，last-writer-wins 丢事件 | **全路径持锁** |

### 唯一规格文档

`docs/superpowers/plans/2026-12-08-default-isolation-10x-implementation.md`（601 行）

**全文读完再动手。** 里面的证据基线、收益模型、owner 表、分阶段改点、验证门、拍板结果都是已定规格，不是建议。

辅助只读工具：`scripts/replay-kanban-log.mjs`（只读重放生产事件日志，用仓库自己的 `lib/` 投影）

### 已固化的基线（实测结论，直接用，不要重新论证）

- 生产事件日志 `~/.dsh/storages/kanban/events.jsonl` ≈ 4558 事件 / 5.05 MB，21 条链，V2 链 3 条。
- 链 `ch_1_mx7jdurg` 状态 `awaiting-merge-confirm`；W3 卡已完成、发布回执 `phase=w3 / sourceRefs=3 / complete=true`，但 `contractW3PublicationBlockers` 返回 `the accepted ReviewResult artifact cannot be independently read without the safe T03 artifact store` —— 那是 `src/domain/review-target.ts:278` 的**无条件占位哨兵**。
- **（2026-12-08 现场更新）** `ch_1_mx7jdurg` 已闭环（`chain/completed` seq 6488），但取证显示走的是**改造前 linked-worktree 老路径**：`featureBranch = dsh-swarm/ff5429d8e2d12d123373d4a77fa23e76`（用户已禁的形态）、`worktreeDir ≠ repoDir`。它能闭环只因 `featureBranch ≠ targetBranch`（绕过 `merge-gate.ts:222`）且 `worktreeDir ≠ repoDir`（绕过 `:233`）。**真正的 checkout 模式两个条件都不成立。**
- **同一现场重演了历史失败**：`[merge-cleanup-failed] feature worktree preserved: D worktree contains modified, untracked or ignored files` **连续两次**（seq 6483 / 6487）。这正是档位 A 下会整类消失的问题。
- `project()` 全量投影：1139→7 ms、2279→105 ms、3418→405 ms、4558→1147 ms（3 次均值）。
- `structuredClone(合同索引)` ×100 = 736 ms vs 浅拷贝 Map ×100 = 4.5 ms。
- `runtime/tool-*` 事件占 2370/4558 = 52%，1.26 MB。
- `snapshotSync()` = `project(readAllSync())`，全仓库 78 处调用；看板 HTTP 路由 11 处。
- `src/services/contract-publication.ts` 有 74 处 `throw fail(...)`，全部是 fail-fast。
- `src/dispatcher/merge-gate.ts` 513 + `merge-git.ts` 88 + `merge-proof.ts` 102 + `merge-lock.ts` 112 = **815 行**合入胶水，约 14 个分支/阶段。

### 硬边界（违反即回滚重做）

- **V2-only**：legacy 链只读，不进入运行路径，不兼容、不迁移。
- **不改任何事件的 required 列表**（`runtime-execution.ts:591` 等）。旧 JSONL 必须照常回放。
- **不引入第三方依赖**。
- **不改** `R20_PHASE_ORDER`、阶段建卡/跳过规则、权限矩阵。
- **不重写** D 以外角色的提示词。
- **插件在合入环节的 Git 写操作恒为 0**（拍板档位 A）：插件只生成确定性的落位命令并只读验证结果；执行由人或模型做。这是刻意的边界，失败面不能落在插件上。
- **执行分支永不 push**；不自动创建/删除 worktree；不自动删除执行分支。
- **不动其他会话的未提交改动**：不 `reset`、不 `clean`、不夹带提交。开工前先记录 `git status` 与既有 diff 指纹。
- 所有命令经 `rtk`。
- 改完 `src/` **必须 `npm run build` 并 grep `lib/` 产物确认含改动**。生产 DSH Web 通过 `~/.dsh/profiles/web/node_modules/@joekytc/dsh-swarm` 软链加载 `lib/`，只改 `src/` 不构建，重启后仍跑旧代码。

### 实施顺序与完成判据

按顺序做，**每个阶段独立验证、独立记录**。不允许跳阶段「先做后面的一半」。

| 阶段 | 内容 | 完成判据 |
|---|---|---|
| **P0-A** | 投影性能：写时复制替代 `structuredClone`、增量投影（只重放 `seq > lastSeq`）、工具遥测旁路 | 金标准对拍 digest 全等；`project(4558)` **< 50 ms** |
| **P0-B** | 解除 `review-target.ts:278` 占位哨兵；改为由调用方注入 artifact 可读性判定（默认 fail-closed）；**四个调用点与固化它的测试一起改** | 四个调用点对同一事实给出**一致**判定；`contractW3PublicationBlockers` 不再无条件返回占位串；`tests/roles/contract-publication.test.ts:294,306` 的固化断言已替换 |
| **P0-C** | 默认模式统一 integration：删 checkout-bound skip、分支去模型自报、closeout 去存在性判定；**零 merge**（无临时 worktree、无 merge commit、无 cleanup） | 真实链 D→DT→W3→`chain/completed` 落库；`chain/audit-warning` 不再出现 closeout-binding 类 |
| **P0-D** | `emitBatchAfterPreflight` 用 `store.withExclusive` 包住 read→build→appendBatch | 并发写不丢事件（有测试） |
| **P1-A** | `DeliverySnapshot` 单一派生点（现 4 处各自重算） | 4 个消费点全部改为消费它；事件格式未变 |
| **P1-B** | `evaluateDeliveryReadiness` 一次返回全部 findings（对照 `kanban-service.ts:5279` 的 `preflightCompletion` 范式，不发明新模式） | 注入 3 个同时存在的缺陷，一次返回 3 条，每条带 owner/repair/retryable；对外错误文本不变 |
| **P1-C** | `executionMode` 强制化 + 一次性迁移回执（消除 5 处 `?? 'checkout'`），**不改 required 列表** | 历史缺 `executionMode` 的 V2 链可恢复；无回执的新链拒绝进入执行路径 |
| **P2-A** | 隔离目录 `<repo>/.worktrees/<worktreeName>`（任意名支持，默认 `<repo>-<name>`，不强制校验命名，不做一次性改名）+ `.gitignore` + `git check-ignore` 审批校验 | 未忽略 `.worktrees/` 时 policy 审批失败 |
| **P2-B** | 执行分支 `executionBranch = <targetBranch>-<worktreeName>`；校验必须以 `<targetBranch>-` 开头 + Git 分支名安全校验；只进 anchor、永不 push、不进 policy | 隔离 worktree 能绑定到该分支；不合规分支名 fail-closed |
| **P2-C** | 隔离落位：插件只出题 + 只读验证（档位 A）；禁止 merge commit；执行分支永不 push；失败归 `integration-failure`、不回退 D/DT/W3、幂等、不自动重放 | 隔离真链可闭环；失败时链停在 `awaiting-merge-confirm` 并给出可复制命令 |
| **P3** | 恢复判定去重 + findings 全量化（**不做大重构**，实测三入口已共用 `RuntimeControlService`）；`failure-fact` 加 `integration-failure`；同 reasonDigest 路由到 owner | 注入「session live 但 attempt interrupted」给出唯一动作 |
| **P4** | 真实链验收门 13 项（见规格 §5.3） | 13 项全过；环境 = 干净会话 + 沿用 `/Users/jc/Documents/work/workspace/dsh-dashboard-smoke` |

### 验证纪律（不接受「应该没问题」）

每个阶段结束必须跑完并贴**原始输出 + exit code**：

```
rtk npm run typecheck
rtk proxy env DSH_HOME="$(rtk mktemp -d /private/tmp/dsh-swarm-tests.XXXXXX)" npm test -- --maxWorkers=2 --minWorkers=1
rtk npm run build
rtk git diff --check
```

**既有失败基线**（HEAD 就红，**不是本次引入**，不得冒充回归、也不得为了变绿而放宽断言）：

- `tests/services/kanban-provider.test.ts`：59 failed / 19 passed
- `tests/domain/kanban-service-gates.test.ts`：34 failed（`execution-contract-v2-required`）
- `tests/dispatcher/agent-runner.test.ts` + `tests/services/planning-start-confirmation.test.ts`：97 failed

**P0-A 额外门**：先写金标准对拍测试再改实现。旧实现产出的 `BoardState` 各投影索引 `canonicalDigest` 集合 = 金标准；新实现对同一 fixture 重放，digest 集合必须**逐个相等**。不等就是回归，不是「优化」。

**报告纪律**：

- 构建成功 ≠ 生产 DSH Web 已加载。两者分别表述。
- 本地测试绿 ≠ 真实链闭环。两者分别表述。
- **不得把子代理的交付报告当验证**。子代理说「改好了」必须由你复跑一遍。

### 自主权

**自主决定，不必问**：规格里已列明的技术选型、实现顺序细节、测试写法、文件命名、在规格边界内的重构。

**停下来问**：改事件 required 列表、改阶段矩阵、改权限矩阵、加第三方依赖、改配置 Schema 默认值（规格已明写的 `executionMode` 强制化与 `.worktrees` 忽略校验除外）、任何会改变对外契约或角色语义的改动。

**发现规格前提不成立**（例如真实链的锚点形态与假设不同）：保留已完成且独立验证的部分，**停止受影响步骤并报告证据**，不要靠放宽检查换取通过。

### 子代理编排

可以用子代理提速，但守三条：

1. **写权限留在主线**。子代理用于只读勘察、定位证据、写测试、跑基准；改动由主线合入，或子代理改完后主线逐行复验。
2. **可并行的切片**（互不依赖，可同时派）：
   - P0-A 的「金标准对拍测试编写」可独立派（它要先于任何实现改动落地）
   - P0-B 与 P0-D 互不依赖
   - P1-A 与 P2-A 的路径迁移部分
3. **不可并行的切片**：P0-A 的三块改动都动 projection 同一套状态，串行做；P1-B 依赖 P1-A 的 snapshot；P2 依赖 P0-C 与 P1。

派子代理时把「只读 + 交付证据（file:line）+ 不下结论」的指令写清楚，并要求它回报**原始命令输出**。

### 开工前 15 分钟

1. 读规格文档全文（601 行）。
2. `rtk npm run typecheck` —— 确认基线绿。
3. 跑三套既有失败基线测试，**记录原始输出**，作为回归对照。
4. 记录 `git status --short` 与既有 diff 指纹（保护其他会话产出）。
5. 跑一次 `rtk node scripts/replay-kanban-log.mjs ~/.dsh/storages/kanban/events.jsonl --chain ch_1_mx7jdurg`，确认基线现象与规格一致（不一致 = 现场已变，先报告再动手）。
6. **第一件交付物**：P0-A 的金标准对拍测试（先红后绿）。

> **生产日志是活的。** 写作期间它从 4558 涨到 4572 事件，且 `ch_1_mx7jdurg` 已闭环。第 5 步若发现现场与规格不符：**先报告差异（附原始输出），再决定是否调整基线**，不要默默按旧基线往下做。

---

## 附：与规格文档的对应

开工提示词是规格文档的**执行摘要**，冲突时以规格文档为准。规格文档里已拍板的七项（D1 分支命名、D2 性能优先、D3 注入式判定、D4 保护分支保持拒绝、D5 目录名不强制、D6 验收环境、D7 档位 A）**已定，不要再讨论**；D8（落位由模型自动执行）**暂不实施**。
