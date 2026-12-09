# 默认/隔离模式 10x 实施方案

> **状态**：待用户拍板。拍板前不改默认/隔离源码、不构建、不改生产事件。
>
> **基线计划**：`docs/superpowers/plans/2026-12-04-d-branch-binding-without-worktree.md`（分支绑定，不建 worktree）
> **上位修订**：`docs/superpowers/plans/2026-12-08-default-isolation-10x-revision.md`（V2-only 事实协议、默认/隔离共享状态机）
> **本文定位**：把上面两份设计落到**可执行的实施序列**，并补上两份文档都缺的三样东西——**实测证据基线**、**收益评估**、**验证方法**。
>
> **本文是唯一实施依据。** 上位修订是本文的**调整基准**（被实测推翻的前提已剔除，见 7.3）；基线计划只作只读参考。两份原文均未改动，保留可追溯。
>
> **2026-12-08 拍板结果（全部已定）**：D1 分支命名见 7.1；D2 性能插最前；D3 注入式判定；D4 保持拒绝保护分支；D5 目录名不强制；D6 干净会话同仓库。**实施可从 P0-A 直接开工。**
>
> **探索方式**：只读探索当前源码 + 用仓库自己的 `lib/` 重放生产事件日志 `~/.dsh/storages/kanban/events.jsonl`（4558 事件）。本文所有数字均来自本轮实测，命令可复现；无一条来自计划文档的推断。

---

## 0. 结论先行

两份计划的目标是对的，但**实施顺序错了**：它们都假设「先修好 V2 事实协议，再做默认/隔离模式」。实测表明，有三件事必须排在前面，否则后面每一步都会被卡住或根本跑不动：

1. **看板已经快死了**。`project()` 全量重放 4500+ 条事件要 **1.1 ~ 2.1 s**（两次独立实测，warm 3 次均值；绝对值随机器负载浮动），而看板每个 HTTP 请求都调 `snapshot()` 重放一次。事件数 x4，耗时涨 20 ~ 164 倍。**这是唯一一条已实测达到 10 倍以上的轴**。
2. **W3 的「链终态未核验」是自造的**。`contractW3PublicationBlockers` 的最后一行是**无条件返回的占位哨兵**，导致任何 V2 W3 都被判「无法独立核验」，四个调用点因此各自特判或反向依赖。
3. **默认模式（执行目录 == 仓库根）根本没有集成路径**。`merge-gate.ts` 明确对 checkout 绑定交付「搁置自动合入」，`merge-gate.ts:222` 又要求 `targetBranch !== featureBranch`——而默认模式里两者必然相同。**实测已闭环的 V2 链全部走的是改造前的 linked-worktree 老路径**，见 1.5 取证。

所以本方案的顺序是：**先让看板活过来（性能）→ 再让链能闭环（集成）→ 再统一事实（协议）→ 最后上隔离模式**。隔离模式是最后一步，因为它复用前面全部成果，且当前它的分支规则与另外两处硬约束**互斥**（见 §7.1），必须先解开。

---

## 1. 证据基线（可复现）

### 1.1 静态：两份计划的 10x 目标 vs 当前代码

| 10x 要求 | 现状 | 证据 |
|---|---|---|
| 不再强制创建 worktree | 已完成 | `src/` 全量无 `git worktree add`（仅 `merge-gate.ts:329` 临时合并用） |
| 单一批支权威（policy） | 已完成 | `src/dispatcher/target-repo.ts:114-124` |
| 审批前 live checkout 校验 | 已完成 | `src/services/planning-start-confirmation.ts:47-49` |
| 移除 `origin/HEAD` 兜底 | 已完成 | `src/tools/planning-tools.ts:60-61` |
| client 严格键（H9） | 已完成 | `client/workflow-model.ts:206` 用 `hasKeys`（子集），非 `hasExactKeys` |
| diff base 取自持久 anchor | 已完成 | `src/services/contract-publication.ts:699-706` |
| untracked 不阻塞交付 | 已完成 | `src/services/delivery-worktree.ts:177`、`contract-publication.ts:679` 均 `--untracked-files=no` |
| 隔离目录路径约束 | 目录名错 | 代码 `.worktree/<name>`（单数），应为 `.worktrees/<name>`（任意名，默认 `<repo>-<name>`） |
| policy 强制 executionMode | 仍可选 | `src/domain/contract-policy.ts:80,93`；`execution-contract.ts:13-14` |
| V2 anchor 强制 executionMode | optional | `src/domain/runtime-execution.ts:591` |
| 5 处 `?? 'checkout'` 缺省 | 存在 | `delivery-worktree.ts:124,208,232`、`contract-publication.ts:626`、`agent-runner.ts:260` |
| 系统派生 executionBranch | 首轮不存在 | `agent-runner.ts:266-289` 只在返工路径有；`delivery-worktree.ts:170` 反向要求 branch == targetBranch |
| `DeliverySnapshot` 单一派生点 | 4 处各自重算 | `contract-publication.ts:588`、`kanban-provider.ts:519-530`、`merge-gate.ts:41-61`、`merge-proof.ts:23-56` |
| 全链 preflight 一次返回全部 findings | 74 处 fail-fast | `src/services/contract-publication.ts` 74 个 `throw fail(...)` |
| 统一 integration stage | 默认模式被搁置 | `src/dispatcher/merge-gate.ts:233-236`、`src/dispatcher/assembly.ts:525-528` |
| 合入分支去模型自报（H7） | 未修 | `src/dispatcher/merge-gate.ts:49` 取 `handoff.metadata['branch']` |
| closeout 去存在性判定（H8） | 未修 | `src/dispatcher/merge-proof.ts:64` `existsSync(binding.worktreeDir)` |
| 历史异常确定性回放 | 只容忍一种 | `src/domain/runtime-projection.ts:419-425` 仅 split-brain reservation；其余 `applyRuntimeEvent` 一律抛，抛到 `kanban-service.ts:908` 导致插件起不来 |
| 跨进程写原子性 | 只覆盖预约 | `event-store.ts:35-70` 有锁，但 `kanban-service.ts:1368-1397` 通用写路径没用，多进程 last-writer-wins 丢事件 |
| `.worktrees/` Git 忽略强制 | 无实现 | `.gitignore` 无该条目；`src/` 无 `check-ignore` |

### 1.2 动态：重放生产事件日志得到的事实

用仓库自己的 `lib/` 重放 `~/.dsh/storages/kanban/events.jsonl`（4558 事件 / 5.05 MB）：

```
CHAIN ch_1_mx7jdurg  status=awaiting-merge-confirm   v=2
W3 done candidates: [ t_1_mxd3bmpi ]
blockers for W3: ["W3 publication blocked: the accepted ReviewResult artifact cannot be
                   independently read without the safe T03 artifact store"]
publication record present: true  {phase:"w3", sourceRefs:3, complete:true}
audit evidence: [{"source":"contract-publication",
  "detail":"V2 W3 lacks an independently verifiable accepted D/DT source and verified
            publication record; chain-final status is unverified"}]
```

**这四条合起来证明了什么**：W3 卡完成、发布回执落库且完整、D/DT 血缘可解析，链审计仍判定「无法独立核验」。差别只在 `contractW3PublicationBlockers` 的最后一行——它无条件返回一个占位串。四个调用点对它的处理还不一致：

| 调用点 | 对该占位串的处理 |
|---|---|
| `src/services/contract-publication.ts:316-319` | 特判放行（`allowedBlocker`） |
| `src/domain/w3-parent-selection.ts:86` | 反向依赖——要求它存在，当作「其他都正常」的信号 |
| `src/roles/wiki-worker.ts:101` | 拦截（任何 blocker 都 throw） |
| `src/dispatcher/chain-auditor.ts:58` | 拦截，导致链终态永远 unverified |

这就是「每个事实只有一个 owner」被破坏的具体形态：一个**字符串哨兵**承担了四个语义。测试还把它固化了：`tests/roles/contract-publication.test.ts:294,306` 断言必须出现 `cannot be independently read.*safe T03`。

### 1.3 动态：链与卡的返工放大

```
链 ch_1_mx7jdurg：1949 事件 / 40 rounds / 42 reservations / 27 attempts
                 23 interruptions / 23 continue-requests / 3 audit-warning / 2 chain-blocked+reopened
每卡：W3 t_1_mxd3bmpi = 10 rounds / 8 attempts / 1 次完成
      DT t_6_mx8jp6sf = 10 rounds / 2 attempts
      返工 D t_1_mx99ni6p = 4 rounds（anchor baseSha=bbed804 = 源 D 交付 commit，语义已正确）
V2 链：3 条，chain/completed 1 条（且走的是改造前 linked-worktree 老路径）
全局：task/blocked 75 次 / 40 张卡，重复阻塞比 1.88
```

### 1.4 动态：投影性能（这是真正的 10 倍轴）

```
快照 A（4558 事件，机器空闲）：
project(1139) =    7 ms   (3 次均值)
project(2279) =  105 ms
project(3418) =  405 ms
project(4558) = 1147 ms   首次冷调用 1963 ms

快照 B（4572 事件，机器繁忙）：
project(1139) =   13 ms
project(2279) =  300 ms
project(3418) =  789 ms
project(4572) = 2120 ms   首次冷调用 2219 ms

绝对值随机器负载浮动 1.1 ~ 2.1 s，但**超线性趋势与倍率稳定**（事件数 x4 → 耗时 x20 ~ x164）。

structuredClone(合同索引) x100 = 736.0 ms
浅拷贝 Map           x100 =   4.5 ms      单次克隆贵 163 倍

runtime/tool-* 事件 = 2370 / 4558 = 52%，占 1.26 MB / 5.05 MB
```

（生产日志是活的：快照时 4558 → 几分钟后 4572。因此本文所有动态数字都绑定到「2026-12-08 快照」这一时点，命令见 5.5。**开工前必须重测。**）

放大路径：`src/domain/kanban-service.ts:1358-1359` 的 `snapshotSync()` 等于 `project(this.store.readAllSync())`，全仓库 **78 处**调用；看板 HTTP 路由 `src/routes/kanban-http.ts:230,274,285,474,506,786,803,814` 每次请求各调一次。

机制：`src/domain/contract-projection.ts` 在**每个** contract 事件上 `structuredClone(index)`（约 30 处调用点），把整个合同索引（plans/policies/runs/assessments/failureLedger）深拷贝一遍。290 个 contract 事件乘以约 7 ms。

---

### 1.5 动态：**闭环路径取证**（2026-12-08 现场更新，重要）

**现场已变**：链 `ch_1_mx7jdurg` 在本文写作期间闭环了（`chain/completed` seq 6488）。但取证显示，**它走的是改造前的 linked-worktree 老路径，不是新的 checkout 模式**：

```
chain/closeout-stage binding（seq 4563+）：
  repoDir       = /Users/jc/Documents/work/workspace/dsh-dashboard-smoke
  targetBranch  = feat/smoke-main
  featureBranch = dsh-swarm/ff5429d8e2d12d123373d4a77fa23e76   ← 用户已禁的形态
  worktreeDir   = ~/.dsh/storages/kanban/delivery-worktrees/ff5429...  ≠ repoDir
  deliveryCommit= 568995cb4c29b2e41bd3b6fd925e8e4be0c54a5f
```

它能闭环是因为两个**旧**条件同时成立：`featureBranch ≠ targetBranch`（绕过 `merge-gate.ts:222`）且 `worktreeDir ≠ repoDir`（绕过 `merge-gate.ts:233` 的 checkout-bound skip）。**真正的 checkout 模式（执行目录 == 仓库根）这两个条件都不成立，结构上仍然到不了 `chain/completed`。**

这次闭环**把历史失败模式全部重演了一遍**：

```
seq 6483 [merge-cleanup-failed] feature worktree preserved: Error: D worktree contains
           modified, untracked or ignored files; preserved at ~/.dsh/.../ff5429...
seq 6487 [merge-cleanup-failed] feature worktree preserved: ...（同一原因，第二次）
```

**cleanup 失败两次**——正是 7.5 里「cleanup 阶段曾多次失败」那条教训的现场复现。档位 A 下这一整类问题消失（无 cleanup 阶段、worktree 与执行分支保留给用户）。

**修正一处早期结论**：`chain-auditor.ts:235-241` 存在 `verifyPublication` 逃生口——finding 可被 `verifyCompletedW3Publication`（`contract-publication.ts:449`）判定为真后**丢弃**。因此占位哨兵**不是**链闭环的硬阻塞：实测 `chain/audit-warning`（seq 6477）与 `chain/completed`（seq 6488）**并存**。真正卡住 checkout 模式闭环的是 **merge 路径**，不是审计。

占位哨兵的准确问题表述是：**`contractW3PublicationBlockers` 永远返回 blocker，迫使四个调用点各自特判（`contract-publication.ts:318`）、反向依赖（`w3-parent-selection.ts:86`）或拦截（`wiki-worker.ts:101`、`chain-auditor.ts:58`），并被测试固化（`tests/roles/contract-publication.test.ts:294,306`）。这是「一个字符串哨兵承担四种语义」的架构债，不是闭环阻塞。**

---

## 2. 10x 收益模型（诚实版）

| 轴 | 基线（实测） | 目标 | 倍数 | 可证性 |
|---|---|---|---|---|
| A 看板/API 读延迟 | 1147 ms/请求（冷调用 1963 ms），随链数超线性增长 | 小于 50 ms | 23 到 39 倍 | 已实测机制与成本，可证 |
| B 交付缺陷发现往返 | W3 单卡 8 attempts；`contract-publication.ts` 74 处 fail-fast，一次只暴露一个问题 | 一次 preflight 返回全部 findings，1 次诊断 | 约 8 倍 | 以实测 attempts 为标尺，属可证上界 |
| C 事件日志写放大 | `appendBatch` 每次全量重写 5.05 MB；52% 是工具遥测 | 写成本 O(delta)；遥测分流 | 2 到 4 倍 | 可证 |
| D 链自动闭环率 | 默认模式（执行目录 == 仓库根）结构上无法闭环；已闭环的 V2 链全走改造前 linked-worktree 老路径（1.5 取证） | 两种模式各 1 条真链闭环 | 0 到 1 | 不是性能优化，是正确性修复 |
| E 跨进程写安全 | 通用写路径无锁，last-writer-wins 静默丢事件 | 全写路径持锁 | 正确性 | 不是 10 倍，是不丢数据 |

**必须说清楚的三件事**：

1. **只有 A 是可证的 10 倍**，而且它**不在两份计划的范围内**。它是让其余一切可实施的前提。
2. **D、E 是 0 到 1 的正确性修复**，不能包装成 10 倍。默认模式今天就是不能闭环。
3. **B 的 8 倍是上界**。按实测 W3 用 8 次 attempt 才交付 1 次；若 preflight 一次给出全部 findings，理论下界是 1 次 attempt。上界 8 倍，不是 10 倍。真正可能超过 10 倍的，是把「跨会话人工排查」也算进去——本次 W3/DT 阻塞从 `seq=6239` 到 `seq=6273` 跨了多次人工会话与多份 issue-checklist 文档。

---

## 3. 目标形态

### 3.1 唯一状态机 + 两种策略（承接修订版 2.3，不重画）

| 阶段 | 默认 `checkout` | 隔离 `in-repo-worktree` |
|---|---|---|
| bind | 批准仓库根 | `<approvedRepo>/.worktrees/<worktreeName>`（任意名，默认 `<repo>-<name>`） |
| execute | `targetBranch` 上提交 | `executionBranch = <targetBranch>-<worktreeName>` 上提交 |
| review | 核验同一 snapshot | 核验同一 snapshot |
| integrate | 确认 `targetBranch` 含 `deliveryCommit` | `--ff-only` 落位 `executionBranch` 到 `targetBranch` |
| publish | 同一 publication receipt | 同一 publication receipt |
| complete | 同一完成条件 | 同一完成条件 |

### 3.2 交付事实协议（承接修订版 2.1，补齐派生点）

`DeliverySnapshot` 只允许**一个**派生函数产出，其余全部消费它：

```ts
interface DeliverySnapshot {
  chainId: string; taskId: string;
  mode: 'checkout' | 'in-repo-worktree';
  repoDir: string; executionDir: string; commonGitDir: string;
  targetBranch: string; executionBranch: string;
  anchorBaseSha: string; deliveryCommit: string;
  changedFiles: string[];
  trackedClean: boolean; headExact: boolean; changeSetExact: boolean;
}
```

owner 表（修订版 2.1 已定，此处只补落地位置）：

| 字段 | owner | 落地位置 | 禁止来源 |
|---|---|---|---|
| `targetBranch` | 批准 policy | `target-repo.ts:114-124` | 模型 handoff |
| `executionMode` / `worktreeName` | 批准 policy（强制） | `contract-policy.ts` | 缺省回落 |
| `executionDir` / `executionBranch` / `anchorBaseSha` | runtime anchor | `runtime-projection.ts:460-505` | 模型 handoff |
| `deliveryCommit` / `changedFiles` | D handoff 加 Git 对账 | `contract-publication.ts:699-720` | 页面正文 |
| `trackedClean` / `headExact` / `changeSetExact` | Git 可观察事实 | 同上 | handoff 自报 |

### 3.3 全链 preflight（承接修订版 2.2）

```ts
evaluateDeliveryReadiness(input): {
  ready: boolean;
  snapshot: DeliverySnapshot | null;
  findings: Array<{ code; owner; severity; facts; repair; retryable }>;
}
```

**实现约束**：`src/services/contract-publication.ts` 现有 74 处 `throw fail(...)` 全部改为**收集 finding 后统一抛**。现成范式就在同仓库：`src/domain/kanban-service.ts:5279` 的 `preflightCompletion` 已经实现了「跑完每一层而不是首个错误就返回」，并带 `owner` 与 `fix` 字段。**照抄这个模式，不发明新模式。**

### 3.4 收尾协议（承接修订版 3.4）

`publication receipt`、`integration result`、`task completion` 归为同一可验证收尾协议。`chain/closeout-stage` 事件（`kanban-service.ts:6606`，已有 6 个 stage）继续复用，不新造事件族。`task/completed` 前一次性证明四类事实：**publication / integration / contract / runtime**。

---

## 4. 实施阶段

### P0-A 投影性能：让看板活过来（已拍板：立即做，插到最前）

**改点**：

- `src/domain/contract-projection.ts`：把每事件的 `structuredClone(index)` 换成写时复制（`new Map(index.runs)` 等浅拷贝 + 值不可变约定）。约 30 处。
- `src/domain/kanban-service.ts:1358-1359`：`snapshot()` / `snapshotSync()` 改为**增量投影**——缓存 `this.state` 与 `lastSeq`，只对 `seq > lastSeq` 的新事件重放。
- `src/domain/runtime-projection.ts:675-730`：`runtime/tool-*` 事件目前投影进 `toolUses`/`toolResults` Map。改为**旁路遥测**（不进投影状态），或只保留最近 N 条环形窗口。

**不变量**：投影结果**逐字节等价**。验收用 5.1 的金标准对拍。

**风险**：投影是全部正确性的地基。**必须先写金标准对拍测试再改**（见 5.1）。

**收益**：A 轴 1147 ms（冷 1963 ms）降到目标 50 ms 以内（23 到 39 倍）；C 轴写放大同步下降。

### P0-B 解除 W3 链终态的占位哨兵（已拍板：调用方注入判定，默认 fail-closed）

**问题定性（已按 1.5 修正）**：这不是闭环阻塞——`chain-auditor.ts:235-241` 有 `verifyPublication` 逃生口，实测 `chain/audit-warning` 与 `chain/completed` 并存。问题是**一个字符串哨兵承担四种语义**：`contractW3PublicationBlockers` 永远返回 blocker，迫使四个调用点各自特判（`contract-publication.ts:318`）、反向依赖（`w3-parent-selection.ts:86`）、或拦截（`wiki-worker.ts:101`、`chain-auditor.ts:58`），并被测试固化。**P0-B 的交付物是架构债清零，不是「让链变绿」。**

**改点**：`src/domain/review-target.ts:278` 的无条件 `return ['...safe T03 artifact store']` 改为**只在确实读不到 ReviewResult artifact 时**才返回该 blocker——即把「占位」变成「真实条件」。

- 判定依据已具备：`src/services/contract-publication.ts` 的 `artifacts.readJson(accepted.record.result)` 加 `canonicalDigest` 回读校验；`src/domain/projection.ts:78` 已强制「恰好一个 verified checkpoint」。
- 因此：`contractW3PublicationBlockers` 应接收一个**可选的 artifact 可读性判定**（由调用方注入），默认走「无法判定则仍 fail-closed」，但四个调用点统一注入同一判定。

**同时**：`src/services/contract-publication.ts:316-319` 的 `allowedBlocker` 特判、`src/domain/w3-parent-selection.ts:86` 的反向依赖、以及 `tests/roles/contract-publication.test.ts:294,306` 的固化断言**一起改掉**。否则只是把矛盾搬家。

**收益**：四个调用点收敛到同一判定，字符串哨兵与被固化的测试断言一并消除。**D 轴闭环的真正阻塞在 P0-C（merge 路径），不在这里。**

### P0-C 默认模式统一 integration（已拍板：保护分支保持拒绝）

**改点**：

- `src/dispatcher/merge-gate.ts:233-236` 的 checkout-bound `return 'skipped'` 删除，改为走统一落位路径。
- `src/dispatcher/merge-gate.ts:222` 的 `targetBranch === featureBranch` 拒绝删除；默认模式下二者本就相同。改为**按交付事实**判定：`targetBranch` 本地 HEAD 必须精确等于 `deliveryCommit`。
- `src/dispatcher/merge-gate.ts:49` 的 `featureBranch = handoff.metadata['branch']` 改为**从 policy/anchor 取**（H7 未修项），模型值降级为交叉校验。
- `src/dispatcher/assembly.ts:525-528` 的 checkout-bound `return 'skipped'` 删除。
- `src/dispatcher/merge-proof.ts:64` 的 `existsSync(binding.worktreeDir)` 不再作为状态判据（H8 未修项），改读持久 closeout stage。

**落位语义（默认模式）= 零 merge**：D 已经在 `targetBranch` 上提交，交付时 `targetBranch` 的 tip **就是** `deliveryCommit`（`delivery-worktree.ts:172` 绑定时 HEAD == baseSha，`contract-publication.ts` 交付时 `headExact` 要求 HEAD == deliveryCommit）。因此 integration 等于：

1. 确认 `refs/heads/<targetBranch>` 含 `deliveryCommit`（一次 `git merge-base --is-ancestor`）。
2. 按 `policy.featurePushRequired` 决定是否 `git push origin refs/heads/<targetBranch>`。
3. 记录 `chain/closeout-stage`。

**不创建临时 worktree、不产生 merge commit、不做 cleanup。** 今日 `merge-gate.ts` 815 行里与默认模式相关的那部分（`merge --no-ff`、临时 worktree、remove、branch -d、ref 回滚、greenfield、本地远端分歧）**全部不需要**。

**不改**：`src/dispatcher/merge-gate.ts:223` 的 `main`/`master` 保护分支拒绝**保留**（用户已明确：保护分支发布不在插件范围）。

**收益**：D 轴 0 到 1。

### P0-D 跨进程写路径加锁（小 diff）

**改点**：`src/domain/kanban-service.ts:1368-1397` 的 `emitBatchAfterPreflight` 用 `store.withExclusive` 包住 read、build、appendBatch。锁原语已存在（`event-store.ts:35-70`），只是没用。

**收益**：E 轴（不丢事件）。

### P1-A `DeliverySnapshot` 单一派生点

- 新增 `src/domain/delivery-snapshot.ts`，唯一派生函数。
- 4 个现役重复派生点改为消费它：`contract-publication.ts:588`、`kanban-provider.ts:519-530`、`merge-gate.ts:41-61`、`merge-proof.ts:23-56`。
- **不改事件格式**（`runtime-execution.ts:591` 的 required 列表不动），旧 JSONL 照常回放。

### P1-B `evaluateDeliveryReadiness` 一次返回全部 findings

- 新增 `src/domain/delivery-readiness.ts`。
- `contract-publication.ts` 74 处 `throw fail(...)` 改为收集 findings 后统一抛；**对外错误文本保持不变**，只增加结构化字段。
- 四个消费方（DT 复审、W3 发布、integration、恢复）共用同一实现。

### P1-C `executionMode` 强制化 + 一次性迁移回执

**难点**：修订版 3.1 要求 V2 policy 强制 `executionMode`，2.4/3.6 又要求历史 V2 数据可确定性回放、不留永久兼容分支。这两条只能同时满足一次：

- **不改** `runtime-execution.ts:591` 的 required 列表（改了旧 JSONL 投影直接炸）。
- 5 处 `?? 'checkout'` 缺省改为**显式迁移回执**：读历史 V2 记录时若缺 `executionMode`，产出一次性 `migration receipt`（绑定 chainId/taskId/policyRef，只可消费一次），消费后写回 `executionMode`。**没有回执的新链直接拒绝进入执行路径。**
- 迁移回执**不删除、不重排**历史事件（承接修订版 2.4 R4）。

**收益**：消除「缺省被解释成新语义」这个已造成实际故障的坑（修订版 1 教训表第 2 行）。

### P2-A 隔离目录规则 + Git 忽略强制（用户 2026-12-08 拍板）

- 隔离目录：`<approvedRepo>/.worktrees/<name>`。`.worktrees/` 下**任意目录名都支持**；默认命名为 `<repo>-<name>`。
- **不强制校验** `<repo>-<name>` 命名模式，也不做一次性改名迁移。
- `.gitignore` 增加 `.worktrees/`；**V2 policy 审批时用 `git check-ignore` 校验，未忽略则审批失败**（修订版阶段 D 第 3 条）。
- 现码 6 处路径前缀从 `.worktree` 改为 `.worktrees`（见 7.2）。旧的 `.worktree/<name>` 目录不自动搬动；命中旧路径时拒绝绑定并给出可执行提示。新链一律走 `.worktrees/`。

### P2-B 隔离模式执行分支（已拍板：`<targetBranch>-<worktreeName>`）

- **命名规则**：`executionBranch = <targetBranch>-<worktreeName>`，与隔离目录 `<repo>/.worktrees/<worktreeName>` 共用同一个 `worktreeName`。禁止 `dsh-swarm/xxx/xxx` 形态。完整规则与校验见 7.1。
- **技术硬约束**：执行分支必须 ≠ `targetBranch`（理由见 7.1），由「以 `<targetBranch>-` 开头」这一规则自动保证。
- 三条不变量：**只进 runtime anchor**、**永不 push**、**不进 policy**（policy 仍是 `targetBranch` 唯一用户分支权威）。
- 放宽 `src/services/delivery-worktree.ts:170` 的 `branch !== input.targetBranch` 拒绝：隔离模式下改为「worktree branch 等于 anchor.executionBranch」。
- 放宽 `src/services/worktree-binding.ts:83` 的同分支限制：`.worktrees/<name>` 允许检出 `executionBranch`（不再是 `targetBranch`）。
- **顺带解掉 BLOCKED.md 里的死结**：`targetBranch` 已被主工作区检出时，Git 无法再建第二个同分支 worktree（需 `--force`）。改用系统派生的 `executionBranch` 后不再撞车，**worktree 创建生命周期决策可以关闭**。

### P2-C 隔离模式落位（**已拍板：档位 A —— 插件只生成命令 + 只读验证，Git 写操作恒为 0**）

隔离模式需要把 `executionBranch` 的交付**落位**到 `targetBranch`。落位方式决定插件承担多少 Git 写风险，见 7.5 三档对比。**已选档位 A**：插件稳定性优先，且 UI 已有「待人工确认合入」落点，无需新增界面。

**插件在档位 A 下的两个动作**：

1. 生成确定性落位命令（两种形态由 `git worktree list --porcelain` 决定，见 7.5），连同期望旧 tip 一起写入 `chain/closeout-stage: intent`。
2. 只读验证落位结果（`git merge-base --is-ancestor <deliveryCommit> refs/heads/<targetBranch>`），通过则 `completeChainMerge`。

**执行者**：用户手动、主 agent 代执行、任何有 bash 的人均可。执行者不影响判定。

不论选哪档，下列两条固定成立：

- **禁止 merge commit**。落位只允许 fast-forward；不能 ff 时**停止并保留现场**（修订版已拍板）。
- **执行分支永不 push**。`src/services/contract-publication.ts:723-731` 的 `remoteFeatureRef = refs/heads/${handoffBranch}` 在隔离模式下指向执行分支，必须改为只核验 `targetBranch` 的远端（修订版决策 5）。

**落位失败语义（各档相同）**：

| 机制 | 做法 |
|---|---|
| 失败是状态不是崩溃 | 归类 `integration-failure`；链停在已有状态 `awaiting-merge-confirm`，看板显示原因 |
| 不回退上游 | 落位失败**不回退 D/DT/W3**；交付 commit、changed_files、发布回执已落库，事实仍有效 |
| 幂等 | 重试时 targetBranch 已含 deliveryCommit 即直接判成功，不重复落位 |
| 不自动重放 | 重启不重放破坏性 Git 动作（修订版 9.3.2） |
| 用户可接手 | 失败时给**一条可复制命令**，不是堆栈 |

### P3-A `recoverTaskRuntime` 单一入口

- 现状（实测）：`continueFromBoard` / `continueFromMainUser` / `continueFromRoleUser` 已收敛到 `RuntimeControlService.continueWithAuthority`（`runtime-control.ts:719`），**但三处各自的前置判定重复**（`continuationPreflight` `:116` 只返回首个失败，`roleUserContinuationPreflight` `:144` 又一份）。
- 修订版 3.5 的前提「session 与 runtime recovery 两条状态机割裂」**已过时**（实测看板「继续」与 `/kanban-continue` 共用同一服务）。本阶段只做**判定去重 + findings 全量化**，不做大重构。

### P3-B 失败分类 + 路由

- `src/domain/failure-fact.ts` 增加 `integration-failure`（现无此分类）。
- 同一 `reasonDigest` 连续出现则阻止重复调用并路由到 owner（对齐 `src/domain/runtime-budget.ts:95` 的 `countUnchangedFailures`，但要**路由**而不只是计数）。
- W 工具面按能力拆分（修订版 2.5）：read、validate、write publication、complete task 四类能力分别授权，分别的 unavailable 错误。

---

## 5. 验证方法

### 5.1 金标准对拍（P0-A 的前置门）

**先写测试，再改实现。** 用生产事件日志做金标准：

1. 把 `~/.dsh/storages/kanban/events.jsonl` 脱敏后固化为 fixture（**只读复制，不改原文件**；凭据字段必须剔除）。
2. 旧实现（`structuredClone` 加全量投影）产出的 `BoardState` 各投影索引的 `canonicalDigest` 集合等于金标准。
3. 新实现对同一 fixture 重放，digest 集合**必须逐个相等**。
4. 额外断言：`project(n)` 在 n=1139/2279/3418/4558 四点的耗时上界。

**不放宽任何既有断言**（AGENTS.md：不得删改失败断言掩盖回归）。

### 5.2 分阶段验证门

| 阶段 | 验证命令 | 通过标准 |
|---|---|---|
| 每个阶段 | `rtk npm run typecheck` | exit 0 |
| 每个阶段 | `rtk proxy env DSH_HOME="$(rtk mktemp -d /private/tmp/dsh-swarm-tests.XXXXXX)" npm test -- --maxWorkers=2 --minWorkers=1` | 无**新增**失败；既有失败按 5.4 基线表登记 |
| 每个阶段 | `rtk npm run build` | exit 0，且 `lib/` 产物 grep 到新标识 |
| 每个阶段 | `rtk git diff --check` | exit 0 |
| P0-A | 金标准对拍 + 四点计时 | digest 全等；project(4558) 小于 50 ms |
| P0-B | 重放生产日志 | 四个调用点对同一事实给出**一致**判定；`contractW3PublicationBlockers` 不再无条件返回占位串；`tests/roles/contract-publication.test.ts:294,306` 的固化断言已替换为「真实不可读时才阻塞」 |
| P0-C | 真实链 D 到 DT 到 W3 到 complete | `chain/completed` 落库；`chain/audit-warning` 不再出现 closeout-binding 类 |
| P1-B | 注入 3 个同时存在的缺陷 | preflight **一次**返回 3 条 finding，每条带 owner、repair、retryable |
| P2-C | 隔离真链 | `--ff-only` 落位；不能 ff-only 时停止并保留现场，**不产生 merge commit** |

### 5.3 真实链验收门（P4，修订版阶段 E 保留并补齐）

**环境（用户 2026-12-08 拍板）**：干净会话，仓库沿用 `/Users/jc/Documents/work/workspace/dsh-dashboard-smoke`；具体起链指令待用户后续下达。旧链 `ch_1_mx7jdurg` 只作**只读回放取证**，不改动其事件。

必须全部通过，缺一不可：

1. 默认模式真链：D 到 DT 到 W3 到 integration 到 `chain/completed`。
2. 隔离模式真链：同上，隔离目录加 `executionBranch`。
3. 注入历史 duplicate reservation，插件仍能启动（`runtime-projection.ts:419` 已实现，需回归保护）。
4. 注入历史 V2 缺 `executionMode`，迁移回执可恢复；非 V2 legacy 仍被拒（`kanban-service.ts:1114` `legacy-chain-read-only`）。
5. 注入未跟踪 OpenSpec 文件，不阻塞 delivery。
6. 注入 tracked 改动，delivery 拒绝。
7. 注入返工多轮，`changed_files` 始终按本轮 anchor base。
8. 注入 publication 无 receipt，`task/completed` 拒绝。
9. 注入 session live 但 attempt interrupted，统一恢复入口给出**唯一**动作。
10. 注入跨进程并发 continue，只产生一个 reservation。
11. 注入多个 blocking findings，一次 preflight 全部返回。
12. 进程重启后所有持久事实可重放，不依赖目录存在性。
13. UI 明确区分「可对话」「可续跑」「可完成」「需系统修复」。

### 5.4 既有失败基线（不得冒充本次回归）

本轮实测基线（独立临时 `DSH_HOME`）：

```
rtk npm run typecheck                                    -> exit 0
rtk proxy env DSH_HOME=$(mktemp -d) ./node_modules/.bin/vitest run \
  tests/services/delivery-worktree.test.ts \
  tests/services/worktree-binding.test.ts \
  tests/roles/contract-publication.test.ts \
  tests/domain/completion-preflight.test.ts
  -> Test Files 4 passed (4), Tests 62 passed (62), exit 0
```

`PROGRESS.md` 已登记的既有失败（HEAD 基线同样失败，**不是本次引入**）：

- `tests/services/kanban-provider.test.ts`：59 failed / 19 passed
- `tests/domain/kanban-service-gates.test.ts`：34 failed（`execution-contract-v2-required`）
- `tests/dispatcher/agent-runner.test.ts` 加 `tests/services/planning-start-confirmation.test.ts`：97 failed

### 5.5 重放工具（本文所有动态数字的来源）

重放脚本 `scripts/replay-kanban-log.mjs`（仓库内，可复用），只读复制生产日志到临时目录后用仓库自己的 `lib/` 投影：

```
rtk proxy node scripts/replay-kanban-log.mjs ~/.dsh/storages/kanban/events.jsonl --chain <chainId>
```

输出：链状态、V2 链闭环统计、每卡 rounds/attempts、projection 四点计时、audit findings。**脚本不得写入 `~/.dsh`**，只读。

---

## 6. 范围边界

### 做

- 投影性能、增量投影、遥测旁路。
- `DeliverySnapshot`、全链 preflight、`executionMode` 强制化加一次性迁移回执。
- 统一 integration stage（默认与隔离共享入口与完成条件）。
- 隔离目录迁移加 Git 忽略强制加系统派生 `executionBranch`。
- 收尾协议统一、失败分类与路由、恢复判定去重。
- 跨进程写路径加锁。

### 不做

- 不引入 PR API 客户端，不创建或合并 PR，不处理保护分支发布（`main`/`master`/`release` 发布由用户自行处理）。
- 不自动创建 worktree、不自动删除 worktree、不自动删除 `executionBranch`（修订版 9.3.2 已确认）。
- 不自动 push `executionBranch`。
- 不引入第二套业务分支权威；`executionBranch` 只是 runtime 执行事实。
- 不新增第三方依赖。
- 不改 legacy 链语义：legacy 只读展示，不进入运行路径（`kanban-service.ts:1114`）。
- 不重写 D 以外角色的提示词。
- 不动其他会话的未提交改动，不 reset / clean / 夹带提交。

### AGENTS.md「Ask first」项（本方案触发，需拍板）

- 修改交付契约必需字段 / manifest schema / 权限矩阵：本方案**不触发**（不改 required 列表）。
- 修改配置 Schema、默认值：**触发**（`executionMode` 缺省回落消除、`.worktrees` 忽略校验）。
- 修改已有事件的持久格式：不触发（新增的是新事件族 `migration receipt`，closeout stage 复用）。
- 引入第三方依赖：不触发。

---

## 7. 冲突处理与拍板结果

### 7.1 硬冲突：隔离模式的执行分支必须与 targetBranch 不同（**必须先解**）

**先分清两个事实**：`executionBranch` 是**分支名**；`<approvedRepo>/.worktrees/<name>` 是**执行目录**。修订版把它们写在两条不同的已确认决策里（决策 2 分支、决策 3 目录），实施时不得混用。

| 规则 | 位置 | 要求 |
|---|---|---|
| 修订版 2.3 加阶段 D 第 4 条 | 计划 | 系统派生执行分支，只在 anchor，永不 push；命名原写死 `dsh-swarm/<chainId>/<taskId>` |
| 现码 | `src/services/delivery-worktree.ts:170` | worktree branch **必须等于** `targetBranch` |
| 现码 | `src/dispatcher/merge-gate.ts:222` | `featureBranch` **必须不等于** `targetBranch` |

**技术硬约束（与命名无关）**：隔离模式的执行分支必须 ≠ `targetBranch`。两条理由：

- Git 不允许同一分支被两个 worktree 同时检出（需 `--force`）；现码的 `worktree-binding.ts:82-85` 正是为此开了后门。
- `merge-gate.ts:222` 的合入路径要求两分支不同，否则直接拒绝。

**命名规则（用户 2026-12-08 拍板）**：

```
executionBranch = <targetBranch>-<token>
```

- **禁止** `dsh-swarm/<chainId>/<taskId>` 这类固定前缀形态。
- 分支名**必须以 `targetBranch` 开头**，后接 `-` 与 token。例：targetBranch = `feat/1089729` 时，worktree 分支可以是 `feat/1089729-worktree` 或 `feat/1089729-<name>`。
- token 与隔离目录名**共用同一个 `worktreeName` 输入**，两处天然一致：
  - 隔离目录：`<approvedRepo>/.worktrees/<worktreeName>`
  - 执行分支：`<targetBranch>-<worktreeName>`
  - 用户显式指定 `worktreeName = worktree` → 得到 `feat/1089729-worktree` 与 `.worktrees/worktree`。
  - 用户未指定时 `worktreeName` 默认 `<repo>-<name>`（沿用 D5），分支随之成为 `<targetBranch>-<repo>-<name>`；想要短名就把 `worktreeName` 显式设成 `worktree`。
- **强制校验**（fail-closed）：分支名必须以 `<targetBranch>-` 开头；必须通过 Git 分支名安全校验（复用 `merge-gate.ts` 的 `isSafeBranchName` 语义），拒绝 `..`、连续 `//`、空格、`~^:?*[\`、结尾 `.lock`、结尾 `/`。
- **三条不变量**：≠ `targetBranch`；只进 runtime anchor，**不进 policy**（policy 仍是 `targetBranch` 唯一用户分支权威）；**永不 push**。

这条规则同时**解开 BLOCKED.md 里「in-repo worktree 创建生命周期待决策」**——分支不再与 targetBranch 撞车，普通 `git worktree add` 即可，不再需要 `--force`。

### 7.2 目录名：现码单数，改复数，**不改名不强制**

用户 2026-12-08 拍板：`.worktrees/` 下**任意目录名都支持**，默认 `<repo>-<name>`，**不强制校验**命名模式。因此：

- 现码 6 处路径前缀从 `.worktree` 改为 `.worktrees`：`agent-runner.ts:264`、`delivery-worktree.ts:137,147,150`、`worktree-binding.ts:82`、`contract-publication.ts:657`。
- **不做一次性改名迁移**；旧 `.worktree/<name>` 目录命中时拒绝绑定并给出可执行提示。
- 修订版写的 `<workspace>-<name>` 相应改为 `<repo>-<name>`（用户口径）。

### 7.3 修订版中已被实测推翻的前提（**从计划中删除，不要实施**）

| 修订版原文 | 实测结论 |
|---|---|
| 3.5「session 与 runtime recovery 两条状态机割裂」 | **已过时**：看板「继续」与 `/kanban-continue` 共用 `RuntimeControlService`（`runtime-control.ts:719`）。真实缺口只是判定重复加只返回首个失败。 |
| 2.4「历史 V2 split-brain duplicate 可确定性回放」 | **已实现**（`runtime-projection.ts:419-425` 加 `tests/domain/runtime-projection.test.ts:169`）。本方案只加回归保护。 |
| 阶段 A 第 6 条「一次性 migration receipt 回放」 | **仍是真需求**（`executionMode` 仍 optional，5 处缺省），保留并落到 P1-C。 |
| 阶段 B「formal blocker 持久化，阻止 closeout-missing 循环」 | **已实现**（新增未跟踪的 `src/domain/runtime-checklist-condition.ts`、`src/services/blocked-completion-input.ts`，均已接线）。本方案只加回归保护。 |

### 7.4 拍板结果（2026-12-08）

| # | 议题 | 拍板 | 落地位置 |
|---|---|---|---|
| D1 | 隔离模式执行分支命名 | **已拍板**：`executionBranch = <targetBranch>-<worktreeName>`；禁止 `dsh-swarm/xxx/xxx`；与隔离目录共用 `worktreeName` token | 7.1、P2-B |
| D2 | P0-A 投影性能是否立即做 | **做，插到最前** | P0-A |
| D3 | P0-B 占位哨兵放行判据 | **按建议：调用方注入 artifact 可读性判定，默认 fail-closed；不新建 artifact store** | P0-B |
| D4 | 保护分支边界（main/master） | **按建议：保持拒绝**（`merge-gate.ts:223` 不动，保护分支发布不在插件范围） | P0-C |
| D5 | 隔离目录命名 | **按建议修订：`.worktrees/` 下任意名字都支持，默认 `<repo>-<name>`，不强制校验命名模式，不做一次性改名** | P2-A、7.2 |
| D6 | P4 真实验收环境 | **干净会话 + 沿用 `/Users/jc/Documents/work/workspace/dsh-dashboard-smoke` 仓库**；具体指令待用户后续下达 | 5.3 |
| D7 | 隔离模式落位方式 | **已拍板 = A**（插件只生成命令 + 只读验证；B：插件 update-ref CAS 自动落位；C：沿用今日 merge-gate 全套，**未选**） | 7.5、P2-C |
| D8 | 第 5 步落位是否由模型自动执行（专用落位 agent / W3 续跑 / 看板按钮触发 / 主会话代执行） | **暂不实施**（2026-12-08）。落位保持**用户或模型手动执行**，插件只出题 + 只读验证。将来若要自动化，从 7.5 的方案 1（专用落位 agent + 窄工具面 + 运行时 bash 白名单）起步 | 7.5、P2-C |

**D7 已拍板为档位 A**（2026-12-08）：插件只生成确定性落位命令并验证结果，Git 写操作恒为 0；执行者是用户 / 主 agent / 任何有 bash 的人，插件不关心是谁执行的。

**D8 暂不实施**：落位执行**不由插件自动化**。这是有意保留的边界——插件在合入环节的 Git 写操作恒为 0，失败面永远不落在插件上。

**无剩余待拍板项。P0-A 可直接开工。**

### 7.5 隔离模式落位三档（**已选 A**）

**先说事实**：今日 merge 胶水实测 `merge-gate.ts` 513 + `merge-git.ts` 88 + `merge-proof.ts` 102 + `merge-lock.ts` 112 = **815 行**，约 14 个分支/阶段。它处理：临时 worktree 创建（已检出/未检出两条路径）、`merge --no-ff`、push、远端校验、ref 回滚、`remote-uncertain` 不确定态、greenfield 特例、本地/远端分歧、`isAlreadyMerged` 幂等、worktree 移除与目录消失校验、`branch -d`。**这正是「大量胶水 + 各种边界兼容」的来源，也是历史上反复出问题的地方。**

**但其中大部分是旧架构逼出来的**：

- **默认模式根本不需要 merge**——D 就在 `targetBranch` 上提交，交付时 targetBranch 的 tip 就是 deliveryCommit。integration = 一次祖先判定 + 可选 push。**0 行 merge 代码。**
- **隔离模式的落位能压到 4 条 git 命令**，因为 `executionBranch = <targetBranch>-<worktreeName>` 从 targetBranch 派生，deliveryCommit 必然是其后代：

  ```
  1. git rev-parse refs/heads/<targetBranch>                     → 当前 tip
  2. git merge-base --is-ancestor <tip> <deliveryCommit>         → 可 fast-forward？
  3. git update-ref refs/heads/<targetBranch> <delivery> <tip>   ← 原子 CAS
  4. git merge-base --is-ancestor <delivery> refs/heads/<targetBranch> → 落位确认
  ```

  无临时 worktree、无 merge commit、无 cleanup、无回滚 ref、无 greenfield 特例。

**三档对比**：

| | C：今天的 merge-gate | B：插件自动落位（update-ref CAS） | A：插件只验证、不落位（默认） |
|---|---|---|---|
| 插件 Git 写操作 | merge + push + worktree add/remove + branch -d + ref 回滚 | update-ref + push | **隔离模式 0**（默认模式仅 push） |
| 分支/阶段数 | 约 14 | 1 | 1（纯验证） |
| 临时 worktree | 有 | 无 | 无 |
| merge commit | 有 | 无 | 无 |
| cleanup 阶段 | 有（曾多次失败） | 无 | 无 |
| 重启自动重放 | 有 | 无（幂等 + CAS） | 无 |
| 新增代码量 | 已存在 815 行 | 约 140 行 | 约 80 行 |
| 失败时插件状态 | 混合多种 | 单一 `integration-failure` | 单一 `integration-failure` |
| 用户操作 | 无 | 无 | 一次 `git merge --ff-only` |

**档位 A 的 UI 落点已存在**：`client/timeline-model.ts:139` 显示「待人工确认合入」，`client/KanbanBoard.tsx:212` 有「重试收尾」按钮，`src/routes/kanban-http.ts:498` 有 `confirm-merge` 入口，`assembly.ts:500` 注明「人工入口与自动入口共用同一段逻辑，区别只在触发来源」。**不需要新增界面。**

**档位 A 的核心解耦：执行者与正确性分离。** 插件在档位 A 下只有两个动作：

1. **生成确定性落位命令**（由持久事实算出，零判断）
2. **验证落位结果**（一次 `git merge-base --is-ancestor`，只读）

落位命令的**执行者可以是任何人**：用户手动、主 agent 代执行、另一个 agent、CI。执行者是谁**不影响正确性判定**——插件只认「`targetBranch` 是否含 `deliveryCommit`」这一个事实。因此插件的 Git 写操作恒为 0，失败面不落在插件上。

**落位命令有两种形态，由 `git worktree list --porcelain` 的事实决定**（不是两套兼容代码，是一个查询的两个取值）：

```
targetBranch 正被某个 worktree 检出（常见，用户就在那儿工作）:
  git -C <该 worktree 路径> merge --ff-only <executionBranch>
    → 文件与 index 同步更新，工作区状态干净

targetBranch 未被任何 worktree 检出:
  git -C <approvedRepo> update-ref refs/heads/<targetBranch> <deliveryCommit> <closeoutIntent 记录的旧 tip>
    → 只动 ref，不动任何工作区；CAS 保证不会覆盖别人推进过的分支
```

两种形态之后都由插件用同一条只读命令验证：

```
git -C <approvedRepo> merge-base --is-ancestor <deliveryCommit> refs/heads/<targetBranch>
```

**推荐的执行者**：主 agent 代执行（用户在主会话说「合一下」，主 agent 用 bash 跑插件给出的那条确定命令），用户手动为完全等效的兜底路径。理由：落位命令是插件算出的**确定性**命令，agent 只负责执行不做判断；主会话是用户在 DSH 里的主入口；且此路径不需要给插件新增任何「执行命令」的写通道。**D 角色不做落位**——交付方不应合入自己的交付，分离职责与 DT/W3 的门禁逻辑一致。

**「完成」的确切语义（避免歧义）**：链完成 **不等于** 「代码留在 worktree」。链有两个独立里程碑：

| 里程碑 | 判据 | 落位由谁做 |
|---|---|---|
| **交付被接受** | D/DT/W3 完成 + 发布回执落库 + `changed_files` 精确对账 | 不涉及 Git 写 |
| **代码已落位** | `refs/heads/<targetBranch>` 含 `deliveryCommit` | 用户 / 主 agent / 任何执行者 |

档位 A 把第二个里程碑的**执行**交给人，插件只**验证**它。worktree 与执行分支在完成后**保留**（修订版 9.3.2：不自动删），由用户自行清理。

**历史教训逐条消除情况**：

| 历史教训 | 档位 A | 档位 B |
|---|---|---|
| `merge --no-ff` 产生 merge commit | 消除 | 消除 |
| 临时 worktree 创建/移除冲突、remove race | 整体消失（不创建） | 整体消失 |
| cleanup 失败阻塞完成 | 消失（无 cleanup 阶段） | 消失 |
| `existsSync(worktreeDir)` 当状态 | 消失（状态全在持久事件） | 消失 |
| 重启自动重放破坏性动作 | 消失 | 消失（幂等 + CAS） |
| 合入分支取模型自报 | 消除（policy/anchor 唯一权威） | 同左 |
| 本地/远端分歧、greenfield、already-merged | 不用写 | 不用写 |

---

## 8. 执行记录

（实施时按阶段编号追加：实际改动文件、原始测试输出与退出码、typecheck/build 输出、真实链验收结果、未能验证的部分与原因。**构建成功与运行实例已加载必须分别表述。**）

### 本轮探索已执行的验证

```
rtk npm run typecheck                                    -> exit 0
rtk proxy env DSH_HOME=$(mktemp -d) vitest run (4 suites)  -> 62/62 passed, exit 0
rtk node scripts/replay-kanban-log.mjs (生产 events.jsonl)   -> 见 1.2 / 1.3 / 1.4
```

**未验证**：本轮**未修改任何 `src/`**，因此未构建 `lib/`；生产 DSH Web 仍加载 2026-12-08 16:00 的既有产物，与本次探索结论一致。真实链未跑（本轮只读探索）。
