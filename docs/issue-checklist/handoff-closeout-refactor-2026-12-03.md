# Handoff：收尾链职责收窄与代码体检清理 — 2026-12-03

交接目标（唯一）：把 `src/dispatcher/merge-gate.ts` 的五类混装职责拆成独立单元，并清除已核实的死代码、不可达回落路径与过期注释。纯搬运与删除，行为等价。

关联计划：`docs/2026-12-03-v2-autonomous-closeout-plan.md` 第 7 阶段。

以下为可直接交付给执行会话的任务书全文。

---

## 目标（唯一）

把 `src/dispatcher/merge-gate.ts`（850 行）里混装的五类互不相关职责拆成独立单元，并清除已核实的死代码、不可达回落路径与过期注释。

**只做搬运与删除。不新增功能、不改闸门顺序、不放宽任何校验、不新增模型可调工具。**

行为必须完全等价：拆分前后同一输入的合入结果、收尾事件序列、看板评论文本完全一致。

## 仓库与约束

- 仓库：`/Users/jc/Documents/awsome-dsh-plugins/dsh-swarm`
- 工作区有大量其他会话的未提交改动。**禁止 `git reset` / `git checkout` / `git clean` / 覆盖他人改动。**
- 所有 shell 命令经 `rtk` 前缀。Node 用 `rtk proxy env PATH="/Users/jc/.nvm/versions/node/v24.16.0/bin:$PATH" npm ...`（桌面内置 Node 的 Rollup 原生模块签名有问题）。
- **改完 `src/` 必须跑 `npm run build`（= `tsc -p tsconfig.build.json && npm run build:client`），并核对 `lib/` 产物含新模块。**只改 `src/` 不构建，重启后仍跑旧代码。
- 不使用 worktree，不使用 Superpowers 工作流程。
- 不执行真实生产链的合入、推送或删除作为测试；Git 行为验证用独立临时仓库。

## 实施依据

完整计划见 `docs/2026-12-03-v2-autonomous-closeout-plan.md` 的「第 7 阶段：代码体检与清理」。以该章节为准。

## 已核实的事实（不要重新调研）

### 当前职责分布

`src/dispatcher/merge-gate.ts` 现有 850 行，导出：

```
closeoutAuditProof              verifyCloseoutAuditRecovery
verifyCloseoutReviewArtifact    verifyWorktreeHasNoLiveActivity
realGitRun                      redactGitError
resolveMergeInput               isAlreadyMerged
acquireCloseoutLock             resolveApprovedRepoRoot
runMergeGate                    mergeDAfterReview
reconcilePendingMerges
```

目标拆分（纯搬运，不改逻辑）：

| 新单元 | 承载 |
|---|---|
| `src/dispatcher/merge-git.ts` | `realGitRun`、`safeRun`、`branchIsSafe`、`worktreeEntries`、`canonical`、`commonGitDir`、`statusPaths`、`pathOverlaps` 及 `GitRun` 类型 |
| `src/dispatcher/merge-lock.ts` | `acquireCloseoutLock`、`reclaimStaleCloseoutLock`、`readLockOwner`、`lockOwnerAlive`、`hostname`、`CloseoutLockOwner`、锁名常量 |
| `src/dispatcher/merge-proof.ts` | `closeoutAuditProof`、`verifyCloseoutAuditRecovery`、`verifyCloseoutReviewArtifact` |
| `src/dispatcher/merge-activity.ts` | `verifyWorktreeHasNoLiveActivity`、`isPathWithin`、`pathVariants` |
| `src/dispatcher/merge-gate.ts`（保留） | `runMergeGate`、`mergeDAfterReview`、`reconcilePendingMerges` 及合入编排 |

`runMergeGate`（约 200 行、12 个可变状态变量）再切三段：输入校验 / 合入推送 / 清理收尾。

注意 `merge-gate.ts` 目前还导出 `redactGitError`、`resolveMergeInput`、`isAlreadyMerged`，被 `src/dispatcher/assembly.ts`、`src/services/contract-publication.ts` 等处引用。拆分后这些符号从新单元导出，**所有既有 import 路径必须同步更新**，不能留 re-export 别名来掩盖拆分（否则等于没拆）。

### 死代码（已核实全仓引用关系）

1. `hasSystemMergeDone` — 定义在 `merge-gate.ts`，**全仓零调用点**。直接删除函数。
2. `isAlreadyMerged(state, dTaskId, repoDir, targetBranch, featureBranch, git)` — 函数体只 `void state; void dTaskId;`，这两个参数不参与判定。删除参数，同步改调用点（`merge-gate.ts` 内两处 + `tests/dispatcher/merge-gate.test.ts`）。
3. `resolveMergeInput(dTask, state, _fallbackRepo)` — `_fallbackRepo` 全仓调用点均传占位值。删除参数，同步改调用点。
4. `resolveMergeInput` 内的 v1 回落分支：
   - `const isV2 = chain?.executionContractVersion === 2;`
   - `targetBranch = isV2 ? approvedBranch : approvedBranch ?? dTask.body?.match(/TARGET_BRANCH.../)`
   - `greenfield: isV2 ? card?.greenfield === true : /GREENFIELD\s*=\s*1/.test(dTask.body ?? '')`

   `runMergeGate` 入口已 `if (state.chains.get(dTask.chainId)?.executionContractVersion !== 2) return 'skipped';`，V1 链不再进入合入器，该回落路径**不可达**。删除回落分支，保留「V2 是唯一分支权威」的注释。

   **注意**：`tests/dispatcher/merge-gate.test.ts` 里有针对 v1 回落行为的断言（如 `expect(resolveMergeInput(d, legacy, '/fallback')?.targetBranch).toBe('body-main')`）。这些断言必须一并删除或改为「V1 链返回 null」的断言——**不要为了让测试通过而保留不可达代码**。

### 过期注释（描述与当前实现不符）

1. `src/dispatcher/assembly.ts`：「HTTP 确认动作调用此 handler；自动链路只进入 awaiting 状态，不触发 Git 写操作。」—— 自动收尾已接线并执行实际 Git 写操作。
2. `src/dispatcher/merge-gate.ts`：「人工 confirm-merge handler」「仅在人工确认后调用」—— 人工入口与自动入口已共用 `runAutomaticCloseout`（`src/dispatcher/assembly.ts`），不再是人工专属路径。
3. `src/domain/kanban-service.ts:6437` 附近：「先进入 awaiting-merge-confirm；仅确认合入并通过远端验证……链才 completed」—— 需补注实际合入由自动收尾执行。

注释只写稳定的技术约束与安全边界，不保留任务编号、临时叙事或已过时的行为说明（见仓库 `AGENTS.md`）。

## 现状参考（当前已通过，不要回退）

- `src/dispatcher/assembly.ts`：自动收尾已接线。`setOnChainExecutionDone` → `runAutomaticCloseout`；`provider.onMergeConfirmed` → 同一个 `runAutomaticCloseout`。两者共用一段逻辑，区别只在触发来源。**拆分时不要破坏这个共用结构。**
- 合入路径不暴露任何模型可调工具（`src/tools/kanban-tools.ts` 15 个工具里没有合入工具）。这是有意设计，**不要新增合入工具**。
- 收尾锁：带持有者身份（pid/host/时间）的仓库级锁。陈旧锁可回收，活锁与无主锁保守停止。仓库根校验前置到取锁之前。释放失败时改名让出锁名并保留现场。
- 工作区静默：`verifyWorktreeHasNoLiveActivity` 是纯只读判定（只读宿主会话清单，不取消会话）。生产入口拿不到宿主会话清单时返回 false 保守保留工作区。

## 测试基线（重要）

| 测试文件 | 期望 |
|---|---|
| `tests/dispatcher/merge-gate-safety.test.ts` | 当前 14/14 通过，拆分后必须仍 14/14 |
| `tests/dispatcher/merge-gate.test.ts` | 需随死代码删除同步调整断言 |
| `tests/dispatcher/merge-gate-confirmed.test.ts` | **当前 18/18 失败**，原因是 V1 链夹具被 `execution-contract-v2-required` 拒绝（既有基线，与本次改动无关）。拆分前后失败数应一致，不要用「让测试全绿」的方式掩盖 |
| `tests/tools/kanban-tools.test.ts` | **当前 19 项失败**，同为 V1 夹具的既有基线 |
| `tests/client/board-view-state.test.tsx` | 5/5 通过 |
| `tests/client/kanban-tab.test.tsx` | 3/3 通过 |
| `tests/client/task-drawer.test.tsx` | 36/36 通过 |
| `tests/services/contract-publication-production.test.ts` | 33/33 通过 |

改代码前先跑一次基线并记录原始输出；改完后对比，区分「本次回归」与「既有失败」。

## 验收标准

1. `merge-gate.ts` 只剩合入编排；四个新单元各司其职，导入关系无环。
2. `hasSystemMergeDone` 已删除；`isAlreadyMerged` / `resolveMergeInput` 的无用参数已删除；V1 不可达回落已删除。
3. 三处过期注释已改写为当前真实行为。
4. 行为等价：同一输入的合入结果、收尾事件序列、评论文本与拆分前一致。
5. `tests/dispatcher/merge-gate-safety.test.ts` 14/14 通过；其余 V2 相关测试无新增失败。
6. `npm run typecheck` exit 0；`npm run build` exit 0；`git diff --check` exit 0。
7. `lib/` 产物包含 `merge-git.js`、`merge-lock.js`、`merge-proof.js`、`merge-activity.js`，且 `lib/dispatcher/merge-gate.js` 引用新模块。
8. 报告中源码验证、构建、真实 DSH Web 加载三层分开陈述。未验证的真实运行路径明确标注，**不得把单测或构建结果当作生产闭环已验收**。

## 报告要求

产出中文汇总报告，包含：

- 每个新单元的职责边界一句话说明
- 删除的每一项死代码及其核实依据（引用关系）
- 改写的每一处过期注释
- 测试实际数量与退出码（原始输出摘要）
- 明确列出「本次未做」与「仍待后续会话处理」的项
