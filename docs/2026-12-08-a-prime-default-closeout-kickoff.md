# A′ 开工提示词：默认模式闭环（可落地）

> **用法**：把下面「提示词正文」整段粘贴给执行者（新会话 / 子代理 / 另一个 Codex）。
> **不要**使用 superpowers 系列工作流（不用 brainstorming / writing-plans / executing-plans / TDD skill 等）。本提示词 + 规格文档就是规格，照它执行即可。
> **本批次代号 A′**：`P0-C`（默认模式零-merge 落位）+ `P0-D`（写路径加锁）+ `P0-B`（占位哨兵清除）。**不含** `P0-A` 性能批（见「收益口径」）。

---

## 提示词正文

### 目标（先读这段，其余都是手段）

**让一条全新的 V2 需求，在默认模式（执行目录 == 仓库根）下，从 D 走到 `chain/completed`，全程不需要人工解释、页面正文补字段、模型自报、或人工补 Git 操作。**

可验证的硬指标（**达不到就是没做完**，不要用「差不多」「基本达成」交差）：

| 指标 | 现状（已实测，别重新论证） | 目标 |
|---|---|---|
| 默认模式链终态 | **结构上到不了**：`src/dispatcher/assembly.ts:560-563` 判 `repoDir == worktreeDir` 后直接 `return 'skipped'`，链永远停在 `awaiting-merge-confirm` | **`chain/completed`** |
| 人工点「确认合入」 | **同样无效**：HTTP 确认与自动收尾共用同一段 `runAutomaticCloseout`（`assembly.ts:502-503` → `:509`），仍命中 `:560` | 人工确认不再是无用动作（成功路径由自动收尾完成） |
| 收尾日志 | `[merge-gate] checkout-bound delivery requires separate merge/closeout policy` | 该行**不再出现**；无 `[merge-skip]` / `[merge-failed]` / `[merge-cleanup-failed]` |
| closeout 阶段留痕 | 默认模式不写任何阶段 | `chain/closeout-stage` 含 `'audit-verified'` + `'remote-verified'` |
| merge commit | 默认模式不应产生 | `git log --merges` 无新增 |
| 插件 Git 写操作 | — | 默认模式**至多 1 条 push**；**零 merge、零临时 worktree、零 cleanup、零 branch -d** |
| 多进程写 | 通用写路径无锁，last-writer-wins 静默丢事件 | 全写路径持锁 |
| W3 终态判定 | 一个字符串哨兵承担四种语义，四个调用点各自特判 | 四处判定一致；哨兵与固化它的测试断言一并消除 |

**收益口径（诚实版，不要包装）**：本批次是 **0 → 1 的可用性修复 + 架构债清零**，**不是 10 倍性能优化**。10× 轴（看板读延迟 1472–1534 ms → < 50 ms）是 `P0-A` 批次的内容，**不在本批验收范围内**，不得用它冒充本批成果。

### 唯一规格文档

`docs/superpowers/plans/2026-12-08-default-isolation-10x-implementation.md` —— 读它的 §4（P0-B / P0-C / P0-D）、§5（验证方法）、§7.5（档位 A 与零 merge 语义）。

**与本提示词冲突时以本提示词为准**（它带的是本轮重新核过的行号与结论）；规格文档提供设计依据与背景。

辅助只读工具：`scripts/replay-kanban-log.mjs`（只读重放生产事件日志，用仓库自己的 `lib/` 投影）。

### 已固化的基线（本轮实测，直接用，不要重新论证）

```
rtk npm run typecheck                       -> exit=0  elapsed=36s
rtk npm run build                           -> exit=0  elapsed=18s  (lib/client.js 514663 bytes)
rtk npm test -- --maxWorkers=2 --minWorkers=1 -> exit=1 elapsed=365s
   Test Files  60 failed | 191 passed (251)
        Tests  739 failed | 3472 passed (4211)
```

```
默认模式收尾卡点（逐行核对过）：
  src/dispatcher/assembly.ts:560-563   repoDir == worktreeDir -> log + return 'skipped'
  src/dispatcher/assembly.ts:567       mergeDAfterReview（默认模式永远走不到这一行）
  src/dispatcher/merge-gate.ts:226     targetBranch === featureBranch -> throw
  src/dispatcher/merge-gate.ts:234     checkout-bound -> comment + return 'skipped'
  src/dispatcher/merge-gate.ts:49      featureBranch = 模型自报 handoff.metadata['branch']
  src/dispatcher/merge-gate.ts:48      metadata = state.handoffs.get(dTask.id)?.metadata
  src/dispatcher/merge-proof.ts:64      existsSync(binding.worktreeDir) 当状态
  src/domain/review-target.ts:278      无条件 return 占位串
  src/services/contract-publication.ts:316-319   allowedBlocker 特判
  src/domain/w3-parent-selection.ts:87  把哨兵当探针用
  src/roles/wiki-worker.ts:101          任何 blocker 都 throw
  src/dispatcher/chain-auditor.ts:58    哨兵 -> finding（:238-239 有 verifyPublication 逃生口）
  src/domain/kanban-service.ts:1358-1359  snapshotSync() = project(store.readAllSync())
  src/domain/kanban-service.ts:1368-1397  emitBatchAfterPreflight 无跨进程锁
  src/domain/event-store.ts:35-70         withExclusive 锁原语已存在但未用
```

**关键事实（决定了本批的设计）**：

1. `assembly.ts:560` 比 `merge-gate.ts:226/234` **更早**返回——默认模式在 `merge-gate` 之前就被截断。只改 `merge-gate` 不改 `assembly` 等于没改。
2. 默认模式下 D 就在 `targetBranch` 上提交（`src/services/delivery-worktree.ts:150-160`：`executionDir = repoDir`、`branch = targetBranch`、`head = baseSha`）。所以 **默认模式不需要 merge**，integration 等于「一次祖先判定 + 可选 push」。
3. 占位哨兵**不是**闭环阻塞（`chain-auditor.ts:238-239` 的 `verifyPublication` 会把它丢弃）。生产链 `ch_1_mx7jdurg` 的 `chain/audit-warning`(6477) 与 `chain/completed`(6488) 并存即为证。
4. 生产链能闭环只因它走**改造前 linked-worktree 老路径**（`worktreeDir ≠ repoDir`），绕开了 `assembly.ts:560`。

### 硬边界（违反即回滚重做）

- **V2-only**：legacy 链只读，不进入运行路径，不兼容、不迁移。
- **只加默认模式分支，不动 linked-worktree 老路径**。老路径今天仍能闭环（`worktreeDir ≠ repoDir`），**不许删、不许改、不许重命名它的分支形态**（`dsh-swarm/<hash>` 的命名归 `P2-B` 批次管）。
- **不改任何事件的 required 列表**（`src/domain/runtime-execution.ts:591` 等）。旧 JSONL 必须照常回放。
- **不引入第三方依赖**。
- **不改** `R20_PHASE_ORDER`、阶段建卡/跳过规则、权限矩阵。
- **不重写** D 以外角色的提示词。
- **不新增 artifact store**。哨兵判定靠「调用方注入 artifact 可读性判定」，默认 fail-closed。
- **不动其他会话的未提交改动**：不 `reset`、不 `clean`、不夹带提交、不覆盖别人的 diff。开工前先记录 `git status` 与既有 diff 指纹。
- 所有命令经 `rtk`。
- 改完 `src/` **必须 `npm run build` 并 grep `lib/` 产物确认含改动**。生产 DSH Web 通过 `~/.dsh/profiles/web/node_modules/@joekytc/dsh-swarm` 软链加载 `lib/`，只改 `src/` 不构建，重启后仍跑旧代码。
- **构建成功 ≠ 生产 DSH Web 已加载**；**本地测试绿 ≠ 真实链闭环**。两者分别表述，不许互相代替。

### 实施顺序与完成判据

按顺序做，**每个阶段独立验证、独立记录**。不允许跳阶段「先做后面的一半」。

#### P0-C 默认模式统一 integration（零 merge）—— 本批主线

**改点**：

1. `src/dispatcher/assembly.ts:560-563`：默认模式（`repoDir == worktreeDir`）**不再 `return 'skipped'`**，改走「零 merge 落位」路径。
2. `src/dispatcher/merge-gate.ts:226`：`targetBranch === featureBranch` 的拒绝**只对非默认模式生效**（默认模式二者本就相同）。
3. `src/dispatcher/merge-gate.ts:234`：checkout-bound 的 `return 'skipped'` 分支**只对非默认模式生效**。
4. `src/dispatcher/merge-gate.ts:48-49`：`featureBranch` 改为**从 runtime anchor 取**（`state.runtime.deliveryAnchors.get(dTask.id)?.branch`），模型 handoff 值降级为**交叉校验**（不一致 → 记 finding，不静默采信）。
5. `src/dispatcher/merge-proof.ts:64`：`existsSync(binding.worktreeDir)` 不再作为状态判据（默认模式下 `worktreeDir == repoDir` 永远存在，该判据恒为 false）。改读持久 closeout stage。

**零 merge 落位的确切步骤（默认模式）**：

```
1. 读 anchor（不采信模型 handoff）：repoDir / worktreeDir / branch(=targetBranch) / baseSha
2. 读 proof.binding：deliveryCommit
3. 本地只读校验：git -C <repoDir> merge-base --is-ancestor <deliveryCommit> refs/heads/<targetBranch>   → 退出码必须 0
4. 按 policy.featurePushRequired 决定是否 push（至多 1 条命令）：
   git -C <repoDir> push origin refs/heads/<targetBranch>:refs/heads/<targetBranch>
5. 远端只读校验：git -C <repoDir> ls-remote --heads origin refs/heads/<targetBranch>
                  + git -C <repoDir> merge-base --is-ancestor <deliveryCommit> <remoteSha>
6. 记录 closeout 阶段：'intent' → 'audit-verified' → 'remote-verified'
7. completeChainMerge(chainId) → chain/completed
```

**不做**：不创建临时 worktree、不 `merge`（任何形式）、不产生 merge commit、不做 cleanup 阶段、不 `branch -d`（默认模式没有独立 feature 分支可删）、不做 ref 回滚、不处理 greenfield / 本地远端分歧 / already-merged 特例。

**失败语义（默认模式）**：

| 机制 | 做法 |
|---|---|
| 失败是状态不是崩溃 | 链停在已有状态 `awaiting-merge-confirm`，留一条可读 error comment |
| 不回退上游 | 落位失败**不回退** D/DT/W3；交付 commit、`changed_files`、发布回执已落库，事实仍有效 |
| 幂等 | 重试时若 `targetBranch` 已含 `deliveryCommit` → 直接判成功，不重复 push（远端已含则跳过 push） |
| 不自动重放 | 重启不重放 Git 写动作 |
| 用户可接手 | 失败时给**一条可复制命令**，不是堆栈 |

**完成判据**：真实链 D → DT → W3 → `chain/completed` 落库；`chain/audit-warning` 不再出现 closeout-binding 类；上述日志四行全部不出现；`git log --merges` 无新增。

#### P0-D 跨进程写路径加锁（小 diff）

**改点**：`src/domain/kanban-service.ts:1368-1397` 的 `emitBatchAfterPreflight` 用 `store.withExclusive` 包住 read → build → appendBatch。锁原语已存在（`src/domain/event-store.ts:35-70`），只是没用。

**完成判据**：并发写不丢事件，**有测试**。不能只靠「代码看起来对」。

#### P0-B 解除 W3 链终态的占位哨兵（**必须完整做，不许做一半**）

**问题定性**：这不是闭环阻塞（哨兵会被 `chain-auditor.ts:238-239` 的 `verifyPublication` 丢弃）。问题是**一个字符串哨兵承担四种语义**：`contractW3PublicationBlockers` 永远返回 blocker，迫使四个调用点各自特判（`contract-publication.ts:316-319`）、反向依赖（`w3-parent-selection.ts:87`）、或拦截（`wiki-worker.ts:101`、`chain-auditor.ts:58`），并被 `tests/roles/contract-publication.test.ts:294,306` 固化。**P0-B 的交付物是架构债清零。**

**改点**：`src/domain/review-target.ts:278` 的无条件 `return [...]` 改为**只在确实读不到 ReviewResult artifact 时**才返回该 blocker——把「占位」变成「真实条件」。

- 判定依据已具备：`src/services/contract-publication.ts` 的 `artifacts.readJson(accepted.record.result)` + `canonicalDigest` 回读校验；`src/domain/projection.ts:78` 已强制「恰好一个 verified checkpoint」。
- `contractW3PublicationBlockers` 应接收一个**可选的 artifact 可读性判定**（由调用方注入），**默认 fail-closed**（无法判定 → 仍返回 blocker），但四个调用点**统一注入同一判定**。

**⚠ 强耦合警告（做一半会让链在更早的位置断）**：

`src/domain/w3-parent-selection.ts:87` 把哨兵当**探针**用——

```ts
const blockers = contractW3PublicationBlockers(probeState, probeId);
if (blockers.length !== 1 || !blockers[0]!.includes('cannot be independently read')) return false;
```

它构造假 W3 卡，要求「唯一 blocker 是哨兵」来判断选父合法。**只改 `review-target.ts:278` 而不同步改这里 → W3 选父失败 → 链在更早的位置断。**

**所以这四处必须一起改**：`review-target.ts:278`、`contract-publication.ts:316-319`、`w3-parent-selection.ts:87`、`wiki-worker.ts:101`、`chain-auditor.ts:58`，以及固化它的 `tests/roles/contract-publication.test.ts:294,306`。改不动就**整段不做**，不许留半成品。

**完成判据**：四个调用点对同一事实给出**一致**判定；`contractW3PublicationBlockers` 不再无条件返回占位串；固化它的测试断言已替换为「真实不可读时才阻塞」；**W3 选父行为有回归测试保护**。

### 验证纪律（不接受「应该没问题」）

每个阶段结束必须跑完并贴**原始输出 + exit code**：

```
rtk npm run typecheck
rtk proxy env DSH_HOME="$(rtk mktemp -d /private/tmp/dsh-swarm-tests.XXXXXX)" npm test -- --maxWorkers=2 --minWorkers=1
rtk npm run build
rtk git diff --check
```

**既有失败基线（HEAD 就红，**不是本次引入**，不得冒充回归、也不得为了变绿而放宽断言）**：

```
Test Files  60 failed | 191 passed (251)
     Tests  739 failed | 3472 passed (4211)
```

⚠ **规格文档 §5.4 只登记了约 190 个失败（3 个套件），实际是 739 个失败（60 个文件）。** 「无新增失败」的判据必须以**开工时采集的完整基线快照**为准：

```
rtk proxy env DSH_HOME="$(rtk mktemp -d /private/tmp/dsh-baseline.XXXXXX)" npm test -- --maxWorkers=2 --minWorkers=1 > /tmp/dsh-baseline.txt 2>&1
```

开工第一件事就是跑一次并存档，之后每阶段用它做差集。**没有基线快照，「无新增失败」就是空话。**

**报告纪律**：

- 构建成功 ≠ 生产 DSH Web 已加载。两者分别表述。
- 本地测试绿 ≠ 真实链闭环。两者分别表述。
- **不得把子代理的交付报告当验证**。子代理说「改好了」必须由你复跑一遍。
- **不得把「已闭环的老路径」说成「默认模式已闭环」**。老路径是 `worktreeDir ≠ repoDir`，不是默认模式。

### 自主权

**自主决定，不必问**：规格里已列明的技术选型、实现顺序细节、测试写法、文件命名、在规格边界内的重构。

**停下来问**：改事件 required 列表、改阶段矩阵、改权限矩阵、加第三方依赖、改配置 Schema 默认值、任何会改变对外契约或角色语义的改动。

**发现规格前提不成立**（例如真实链的锚点形态与假设不同）：保留已完成且独立验证的部分，**停止受影响步骤并报告证据**，不要靠放宽检查换取通过。

### 子代理编排（3 个并行切片）

可用子代理提速，守三条：

1. **写权限留在主线**。子代理用于只读勘察、定位证据、写测试、跑基准；改动由主线合入，或子代理改完后主线逐行复验。
2. **可并行的切片**（互不依赖）：
   - **切片 1（主线）**：`P0-C` 默认模式零-merge 落位——`assembly.ts` + `merge-gate.ts` + `merge-proof.ts`。风险最高，放主线。
   - **切片 2**：`P0-B` 哨兵清除——`review-target.ts` + 四个调用点 + 固化测试。**必须五处一起改**。
   - **切片 3**：`P0-D` 写锁——`kanban-service.ts` + `event-store.ts`，小 diff。
   - **切片 4（可选搭便车）**：`P0-A` 的写时复制（`src/domain/contract-projection.ts`，`structuredClone` 实测 **67 处**，不是 30 处）。**做完不阻塞本批验收，做不完也不影响闭环。** 收益是看板读延迟，不是闭环。
3. **不可并行的切片**：`P0-C` 完成后才能跑真实链；`P0-B` 与 `P0-C` 都要动 `merge-gate`/`contract-publication` 邻接区域时，最后由主线统一合入。

派子代理时把「只读 + 交付证据（file:line）+ 不下结论」的指令写清楚，并要求它回报**原始命令输出**。

### 开工前 15 分钟

1. 读本提示词全文 + 规格文档 §4 / §5 / §7.5。
2. `rtk npm run typecheck` —— 确认基线绿。
3. 跑一次全量测试并存档为**基线快照**（见「验证纪律」），记录 `Test Files` / `Tests` 两行。
4. 记录 `git status --short` 与既有 diff 指纹（`rtk git diff --stat -- src/`）—— 当前工作区有**其他会话**的未提交改动（22 个 src 文件、693 插入 / 98 删除、4 个未跟踪新文件），其中 `kanban-service.ts`、`contract-publication.ts`、`delivery-worktree.ts`、`runtime-control.ts`、`merge-gate.ts`、`merge-proof.ts`、`merge-activity.ts`、`assembly.ts`、`agent-runner.ts`、`runtime-projection.ts`、`runtime-execution.ts`、`event-store.ts` **都在本批改动范围内**。碰它们之前先读别人的 diff。
5. 跑一次 `rtk node scripts/replay-kanban-log.mjs ~/.dsh/storages/kanban/events.jsonl --chain ch_1_mx7jdurg`，确认基线现象与规格一致。
6. **第一件交付物**：`P0-C` 的**默认模式落位测试**（先红后绿）——注入「`repoDir == worktreeDir` 的 V2 链」场景，断言链走到 `chain/completed`、且不产生 merge commit。

> **生产日志是活的。** 若第 5 步发现现场与规格不符：**先报告差异（附原始输出），再决定是否调整基线**，不要默默按旧基线往下做。

### 停止条件（触发即停并报告）

- 真实链在**非本批改动范围**的原因上失败（例：W3 发布失败、DT 复审被拒、模型不遵守交付契约）→ 报告证据，不靠放宽检查换取通过。
- 默认模式落位需要动 `P2-A` / `P2-B` 的隔离目录或 `executionBranch` 规则才能成立 → 停下报告（说明默认模式本不该依赖它们）。
- 需要改事件 required 列表才能继续 → 停下报告。
- `P0-B` 的五处无法在本批内一致改完 → **整段不做**并报告，不留半成品。

### 真实验收（P0-C 的完成判据，必须真跑）

**环境（用户 2026-12-08 拍板）**：干净会话，仓库沿用 `/Users/jc/Documents/work/workspace/dsh-dashboard-smoke`；具体起链指令待用户下达。旧链 `ch_1_mx7jdurg` 只作**只读回放取证**，不改动其事件。

必须全部通过：

1. 默认模式真链：D → DT → W3 → integration → `chain/completed`。
2. 收尾日志无四行禁用串（`checkout-bound delivery requires separate merge/closeout policy` / `[merge-skip]` / `[merge-failed]` / `[merge-cleanup-failed]`）。
3. `chain/closeout-stage` 含 `'audit-verified'` + `'remote-verified'`。
4. `git log --merges` 无新增 merge commit。
5. 插件在本链的 Git 写操作审计：至多 1 条 push；无 `merge`、无 `worktree add/remove`、无 `branch -d`。
6. 落位失败注入（模拟远端不可达）：链停在 `awaiting-merge-confirm`，**不回退** D/DT/W3，给出一条可复制命令。
7. 落位幂等：重跑收尾不重复 push、不重复写 stage，判成功。
8. 重启后所有持久事实可重放，不依赖目录存在性。

---

## 附：与规格文档 / 上一份提示词的对应

- 本提示词是 `docs/2026-12-08-default-isolation-10x-kickoff.md` 的**收窄版**：那份覆盖 P0-A→P4（13 阶段、约 50 文件、39–44 h）；本份只做能让「默认模式跑通闭环」的三个阶段。
- 规格文档 `docs/superpowers/plans/2026-12-08-default-isolation-10x-implementation.md` 仍是设计依据；本提示词覆盖其中 §4 的 P0-B/P0-C/P0-D 三段，并**替换**了 §5.4 的失败基线表（实际 739 / 60 文件，非约 190 / 3 套件）。
- 已在规格中拍板、本批**不再讨论**的：D3 哨兵由调用方注入可读性判定、默认 fail-closed；D4 保护分支（`main`/`master`）保持拒绝（`merge-gate.ts:227` 不动）；D7 隔离落位走档位 A（插件只出题 + 只读验证）；D8 落位由模型自动执行暂不实施。
- **本批不实施**：`P0-A` 性能批（除可选切片 4 的写时复制）、`P1-*` / `P2-*` / `P3-*` / `P4`。隔离模式（`.worktrees/` + `executionBranch`）仍属后续批次。

## 2026-12-08 执行记录

**当前状态**：本地实现及定向回归已执行；新的默认模式真实链、运行中 DSH Web 的加载与真实收尾尚未验收。

- 默认模式以 policy 和 runtime anchor 校验目标，保留 `main`/`master` 保护。策略不要求 push 时只确认本地提交并记录 `workspace-synced`；要求 push 时验证远端并记录 `remote-verified`。存在 origin 仍是当前收尾证明的前置条件。
- W3 结构校验与 artifact 可读性分开，缺少可读性结论时 fail-closed，审计不会因 artifact 可读而忽略结构错误。
- 单条写、批量写和删除链的持久化均通过事件存储锁；写入前刷新持久状态。并发锁测试覆盖同实例和真实子进程。失效锁回收检查 owner，检查返回 `EPERM` 时保留锁。
- 保留投影写时复制及合成事件对拍。生产事件样本未保留在仓库。生产规模的全量重放逐索引对拍及 10 倍目标仍待单独验收。
- `npm run typecheck` 和 `npm run build` 均 exit 0；构建产物已核对关键标识。构建不代表现有 DSH Web 已加载。
- 沙箱外最终全量测试 exit 1：`Test Files 59 failed | 197 passed (256)`，`Tests 738 failed | 3514 passed (4252)`。对比开工基线失败用例名，新增失败 0，原有失败减少 1。基线采集期间工作区存在并行修改，差集不是冻结源码的严格对照。
- 全工作区 `git diff --check` exit 2：`lib/index.js:102: trailing whitespace`，来自当前工作区构建产物。相关源码和已跟踪测试的限定范围检查 exit 0。
- `featurePushRequired=false` 时，本文先前要求每条链都出现 `remote-verified` 与策略矛盾；本地收尾以 `workspace-synced` 为证据，不伪造远端回执。
- 早前把缺少 binding 的 13 条历史完成链归为 linked-worktree 的统计不成立；那些链的执行目录无法由所检查的 closeout binding 判定。可确认的 V2 样本使用了独立 worktree。

**待真实验收**：按用户后续指令，在干净会话使用指定仓库启动新需求，确认 D → DT → W3 → 默认模式收尾 → `chain/completed`，并核对 Host 已加载本次构建。隔离模式和完整性能目标仍属后续阶段。
