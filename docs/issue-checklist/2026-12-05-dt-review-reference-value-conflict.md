# DT 评审引用值域互斥导致无法完成（2026-12-05）

## 问题与运行时事实

- 链 `ch_1_mx7jdurg`，DT 卡 `t_6_mx8jp6sf`（`dt` / `review-impl`）。
- D 交付 commit `bbed80432af92ceb5bbd5b6254d25b60137de829`，worktree
  `/Users/jc/.dsh/storages/kanban/delivery-worktrees/ff5429d8e2d12d123373d4a77fa23e76`，
  10 个 `d-gate` 运行全部 `satisfied`。
- 2026-12-05 00:36:24 人工续跑成功，`seq 5454 runtime/attempt-started` 首次出现，DT 真实会话建立。
- DT 连续 6 轮 `kanban_complete` dryRun 全部被拒，最终由人工在 01:00:07 停止会话
  （`seq 5621 attempt-ended` / `5622 interrupted`）。

DT 实际填写与被拒原因（取自 DT 会话日志 `tool/call` 与 `tool/result`）：

| 轮次 | 填写 | 被拒层与原因 |
|---|---|---|
| 19–20 | `evidenceRefs` 用自由文本、`issues[].refs` 用 `plan#ep-story-2` | `checklist-lifecycle` / `checklist-review-refs-invalid: the reference path is not the trusted tasks file of the current contract` |
| 19 | `reviewMode.evidenceRefs` 用自由文本 | `descriptor` / `metadata.reviewMode.evidenceRefs[0]` 非法 |
| 21 | 改用裸 target id，且补 `basis`/`problem`/`refs` | `descriptor` / `metadata.review_evidence.issues[0].{basis,problem,refs}` missing |
| 22 | `issues[].refs` 用 `story-8` | `checklist-review-refs-out-of-scope: story-8` |
| 24 | 改用 `v13-2-1` 等切片 id | 试图按切片 id 提交 |

## 根因

### 一、同一字段被两个校验器用互斥值域校验

`review_evidence.issues[].refs`：

| 校验器 | 位置 | 合法值域 | 本链实测值 |
|---|---|---|---|
| `validateReviewReferences` | `src/domain/delivery-contract.ts:150-160` | `requirementRefs` = plan `targetIds` | `story-1` … `story-10` |
| `checklist-lifecycle`（dt 阶段） | `src/services/checklist-lifecycle.ts:342-369` | `known` = tasks.md 的 dsh-task 切片 id | `v13-0-1` … `v13-10-1`（26 个） |

两套值域交集为空。`validateReviewReferences` 在 `src/domain/review-completion.ts:369` 是
**无条件调用**（不在 `verdict !== 'fail'` 分支内），所以 DT 判 fail 也必须通过。
descriptor 又要求 `issues[].refs` 必填。**DT 填任何值都会被至少一个校验器拒绝。**

映射数据其实存在：tasks.md 第 9 行有 `policy targetId → 任务` 对照表，每个条目行内还标注了
`policyTarget=story-N`；但两个校验器都没有使用它。

### 二、合法候选集没有任何出口给模型

`availableReviewReferences`（`src/domain/review-completion.ts`）已算出 `evidenceRefs`
（`run:<runId>` / `assessment.id` / `<runId>:stdout|stderr`）、`requirementRefs`、
`approvedGapIds`，但：

- `completionDescriptor` 的 `systemFacts`（`src/domain/kanban-service.ts:5613-5633`）不含它们
- `kanban_complete` 工具描述不含
- 校验错误只说「不在索引里」，不给候选

模型只能猜格式，拒绝后也无法自纠。

## 修复

### 修复一：checklist 侧接受本清单已命名的 plan target

`src/services/checklist-lifecycle.ts`（dt 阶段）：从链内最新已完成 P 卡的 handoff
`execution_plan.items[].targetIds` 取 plan target（与 P 阶段 coverage 校验同源），把其中
**被本清单命名**的 target（出现在 `checklistCoverageText`，即 dsh-task 条目文本或所属 heading）
并入 `known`。

约束力未被放宽：未被本清单命名的 target 仍然 `checklist-review-refs-out-of-scope`。
取值来源与 P 阶段 coverage 校验一致，v1 与 v2 链通用。

### 修复二：把合法引用值交给模型

`src/domain/review-completion.ts` 导出 `availableReviewReferences`；
`src/domain/kanban-service.ts` 的 `completionDescriptor` 在 `systemFacts` 增加
`reviewReferenceIndex`（`evidenceRefs` / `requirementRefs` / `approvedGapIds`）。

模型改为「选」而不是「猜」：run/assessment/artifact id 属系统事实，模型只声明它判定被拒的需求。

## 前后对比

| 项 | 修复前 | 修复后 |
|---|---|---|
| `issues[].refs` 合法值 | 两套互斥值域，交集为空 | 一套：plan target id，且必须被本清单命名 |
| DT 填 `story-N` | `checklist-review-refs-out-of-scope` | 通过 |
| DT 填 `v13-N-M` 切片 id | `validateReviewReferences` 拒绝 | 仍拒绝（正确，非需求语义） |
| 合法候选集可见性 | 无出口，只能猜 | `systemFacts.reviewReferenceIndex` 直接给出 |
| 拒绝后的可自纠性 | 不可自纠 | 可按候选改正 |
| DT 完成本次尝试 | 未完成，人工停止 | 待实测（需重启宿主加载新 lib） |

## 做对了什么

1. **没有改 schema、没有放宽约束**。`issues[].refs` 的语义收敛到「模型真正知晓的需求 id」，
   切片 id 仍由系统掌握——与「工具做减法：模型只提供真正知晓的信息」一致。
2. **没有绕过校验**。未命名 target 仍被拒；改动只是让两个校验器认同一套值。
3. **取值来源与既有 gate 同源**（P 的 `execution_plan`），没有新造第二套权威。
4. **两侧都有反例**：命名 target 通过、未命名 target 仍拒；descriptor 暴露候选集。

## 预期效果

- DT 填 `issues[].refs` 用 `story-N`，一次 dryRun 即可通过 checklist 与 reference 两道校验。
- `review_evidence.evidenceRefs` 从自由文本改为 `run:<runId>` / `assessment.id` 形式，descriptor 层不再拒。
- DT 能在本轮内提交 `verdict=fail` 的评审结论，链路进入 D 返工，而不是停在「无法完成」。
- 预期 DT 仍判 fail（story-2/4/5/6/8 五个 mandatory story 核心功能未实现），
  本次修复只解除交付通道阻塞，不改变评审结论。

## 验收记录

- `tests/services/checklist-lifecycle.test.ts`：35/35 通过（新增 1 例）。
  变异验证：撤掉修复的 `known.add(targetId)` 后该例立即失败。
- `tests/domain/review-completion.test.ts`：25/25 通过（新增 1 例，断言 descriptor 暴露候选集）。
- `tests/domain/completion-preflight.test.ts` + 上述两个文件：72/72 通过，3 个文件全绿。
- `npm run typecheck`：无输出，exit 0。
- `npm run build`：`tsc -p tsconfig.build.json` 与 `scripts/build-client.mjs` 均 exit 0；
  `lib/client.js` 509556 bytes；`lib/domain/kanban-service.js` 含 `reviewReferenceIndex`，
  `lib/services/checklist-lifecycle.js` 含 `planTargetIds`。

## 未闭合

- **真实链未验收**：桌面版进程需重启加载新 lib，DT 需重跑一次才能拿到实证。
- 本次未提交其它会话的 `src/` 改动（12 个文件）及由其编译出的 lib 产物。
- DT 提示词的双权威去重（V 建卡 body 原样透传）未处理，独立计划见
  `docs/superpowers/plans/2026-12-05-dt-prompt-single-authority.md`。
