# DT 提示词单一权威去重实施计划

> 2026-12-05 用户授权：先落实施计划，确认后实施，完成后汇报。用户明确「按之前调整的方法论和 V2 提示词优化设计」，本计划沿用 P/PT 已落地的窄范围投影机制，不新造机制。

**基线：** 仓库 `dsh-swarm`，分支 `feat/v2-review-delivery-identity`，计划编写时 HEAD `d945a36`。
工作区存在其他会话的未提交改动（`tests/services/delivery-worktree.test.ts`、
`tests/services/planning-start-confirmation.test.ts`、若干 `docs/` 文件），本计划不触碰、不清理、
不夹带。

**目标：** 让 DT 角色卡提示词满足「每个事实一个 owner」：V 建卡 body 降级为建卡时说明，当前角色的
delivery keys / rules / shape 唯一，状态与边界不重复，证据粒度收敛到决策必需。

**不解决：** 不改 DT 卡能不能跑起来（该问题已于 `5397a42` / `5ededdd` 修复并由真实链 A/B 对照证明）。
本计划只处理「跑起来之后角色看到什么」。

---

## 1. 证据与根因

### 1.1 源码事实

`src/dispatcher/contract-context.ts`：

```ts
// :367-368  投影只给 p / pt，dt 原样透传
const task = options.task && renderView.contractVersion === 'v2'
  && (renderView.role === 'p' || renderView.role === 'pt')
  ? { ...options.task, body: projectPTaskBody(options.task.body, renderView.role) } : options.task;

// :379  label 只 p/pt 降级；dt 仍自称「权威快照」
const label = renderView.role === 'p' || renderView.role === 'pt'
  ? '建卡时任务说明；当前状态和合同以系统信息为准' : '权威快照';
```

`projectPTaskBody(body, role)` 签名限定 `role: 'p' | 'pt'`；内部对
`worker-body-contract|stage-delivery|create-recovery` 三条 V 条目的过滤写死 `role === 'pt'`。

### 1.2 真实提示词事实（2026-12-05 续跑 DT，chain `ch_1_mx7jdurg`）

DT 提示词中同时存在两套互斥内容：

| 项 | V body 那份 | DT 自己那份 |
|---|---|---|
| delivery keys | `required=[goal, increment]；declared=[goal, increment]` | `required=[]; declared=[review_evidence, reviewMode]` |
| delivery rules | `none applicable` | `plan-coverage, review-target-current, method-evidence` |
| shape example | `{"goal":…,"increment":…}` | `analysis-required (not copyable as delivery)` |
| identity | `role=v; kernel=v; phase=dt; scenario=initial` | `role=dt; kernel=dt; scenario=续跑` |
| 状态 | `scenario=initial; chain.status=executing` | `Task.status=ready; recovery.*=unknown` |
| 标题 | `## 依据与边界`、`## 交付与受阻处理`（内嵌于 body） | 同名标题各再出现一次 |

实害：DT 若照 V 那份写 `handoff.metadata`，会多出 `goal` / `increment`，与 DT 的
`describeRoleDelivery(dt)` schema 冲突。另：V 那条 identity 写 `scenario=initial`，与本轮
`scenario=续跑` 矛盾；系统自身声明的
`Worker task body headings, in order: 本轮任务 → 依据与边界 → 交付与受阻处理` 唯一性被破坏。

### 1.3 判定尺（沿用 V2 顶层设计）

`docs/superpowers/plans/2026-12-02-v2-completion-reduction.md` 任务 4：

> 形成「角色必须表达 / 系统可绑定 / 现有下游消费」对照表；首批只删除已证明可由系统可靠提供的重复字段。

> 让 V2 角色卡完成调用只提交必要的角色结论，系统自行绑定已有事实；角色不复制系统事实。

据此，每个字段归一到一个 owner：

| 事实 | 唯一 owner | 落点 |
|---|---|---|
| 状态、场景、issues 计数 | runtime projection | 「本轮焦点」状态行 |
| 目标 / 下一步 / 边界 | `projectPromptFocus` | 「本轮焦点」四事实行 |
| 交付绑定 | `RoleContractView.bindings` | focus 边界行 + 绑定段 |
| 评审对象 | `RoleContractView.currentTarget` | `currentTarget.*` 段 |
| 交付键 / rules / shape | `describeRoleDelivery(role)` | 该角色「交付与受阻处理」段 |
| V 建卡指令 | `Task.body` | 降级引用，非权威 |
| 需求原文 / goal / increment / out_of_scope | spec 卡 + policy | 「依据与边界」依据段 |

---

## 2. 启动门槛

**当前 DT attempt 仍在运行**（`seq 5454 runtime/attempt-started`，00:37 起持续 tool 调用）。

改提示词需重启宿主才生效，重启会打断该 attempt。故：

1. 默认等该 attempt 出现 `runtime/attempt-ended` 后再动源码。
2. 若用户选择不等，须由用户显式批准中断，并在实施记录中登记该事实与被丢弃的 attempt。
3. 未拿到「优化前 DT 行为样本」前，不宣称优化有效。

**重启时机：** 补丁实施与构建完成之后单独一次。届时 attempt 已结束，重启不丢工作。
重启前后各留一次 DT 提示词抽样，作为优化前后对照。

---

## 3. 补丁一：DT 纳入 worker body 降级投影

**改动文件：** `src/dispatcher/contract-context.ts`（单文件）

**动作：**

1. `projectPTaskBody(body, role)` → `projectWorkerTaskBody(body, role)`，`role: 'p' | 'pt' | 'dt'`。
2. DT 复用 P/PT 已有处置：
   - 剥 V 的 `- identity: role=v; kernel=v; …` 行
   - 剥 V 的 delivery keys / shape / delivery rules 行
   - 剥 `worker-body-contract` / `stage-delivery` / `create-recovery` 三条 V 条目
   - 标题降级 `##` → `####`
3. `:379` label 判断纳入 `dt`。
4. **保留** V body 中 role-unique 散文（需求正文、out_of_scope、风险线索）——那是唯一出处，
   删后无人知 V 当时说了什么。

**反例（必须先红）：**

- DT 提示词不含 `role=v; kernel=v`
- DT 提示词不含 `required=[goal, increment]`
- DT 提示词不含 `delivery rules: none applicable`
- DT 提示词不含 V 的 `{"goal":…,"increment":…}` shape
- DT 提示词含自身 `required=[]; declared=[review_evidence, reviewMode]`
- DT 提示词含自身三条 rules `plan-coverage` / `review-target-current` / `method-evidence`
- DT 提示词仍含 V body 的 role-unique 散文（防过度剥离）

**位置：** `tests/dispatcher/v2-role-prompt-pt-resume.test.ts` 已有 P/PT 现成断言与
`### 当前任务详细上下文` 段切分手法，DT 版本同文件新增用例，或另建
`tests/dispatcher/v2-role-prompt-dt-resume.test.ts`。

---

## 4. 补丁二：边界与「依据与边界」字段级去重

**改动文件：** `src/dispatcher/contract-context.ts`；必要时 `src/dispatcher/prompt-focus.ts`

**与补丁一的分工：** V body 内嵌的 `## 依据与边界` / `## 交付与受阻处理` 标题降级为 `####`
已由补丁一的标题降级覆盖，本补丁不再重复处理，只做**字段级**去重。

**动作：**

1. 边界重复项（`targetBranch` / `worktreeDir` / `branch`）以 focus 边界行为唯一出处，
   「依据与边界」段不再复写同一值。
2. V body 内嵌段的内容只作引用（`####` 标题已由补丁一降级）；goal / increment /
   out_of_scope / spec / policy 由 DT 自己的「依据与边界」段承载。
3. **保留** DT 自己的「依据与边界」段——它承载 spec / policy / repo 绑定事实，不是冗余。
4. `currentTarget.*` 段保持唯一，不动。

**反例：**

- 同一 binding 值在渲染结果中只出现一次（计数断言）
- `## 依据与边界` 与 `## 交付与受阻处理` 各只出现一次顶层标题
- `currentTarget.kind=delivery` 仍出现且仅一次

---

## 5. 补丁三：D run 证据收敛

**改动文件：** `src/dispatcher/contract-context.ts`

**动作：** 10 条 verified run 的 `stdout` / `stderr` sha256 全文 + `argv` + `cwd` 收敛为汇总行
（`verifiedRuns` 计数、item 列表、`assessment`、cases 区间）。

**可追溯性要求：** 汇总行必须保留可回溯指针——每个 item 的 `runId` 与产物
`runs/<runId>/stdout.log@<sha256>` 引用仍可在渲染结果中找到；只压缩重复的
`argv` / `cwd` / 哈希全文，不删引用。

**依据：** `scripts/prompt-attention-report.mts` 已有 `duplicateLineClusterCount` 度量；
模型需要「哪些 item 已验证、结果如何」，不需要每条产物哈希全文。

**反例：** 汇总行存在；任一 run id 仍可通过渲染结果追溯到完整产物引用。

---

## 6. 基线重冻与门禁

`tests/dispatcher/prompt-attention-projection.test.ts`（当前 57/57 通过）依赖：

- `tests/fixtures/prompt-attention-baseline.json`，冻结于 commit `bcf50f03`
- `assertProductionSourcesClean`：冻结时要求 `src/` 与 `personas/` 干净
- `writeSnapshotCreateOnly`：基线只写一次
- `focusPosition ≤ 8`：focus 必须在提示词前 8 个非空行内——补丁不得破坏
- `duplicateLineClusterCount`：重复行簇数——补丁后不得上升

**顺序：** 改源码 → 提交 → 冻结基线。基线为 create-only，重冻步骤须在实施记录中逐条留证，
不得「改到测试绿为止」。

三个补丁分三个提交，**基线在其全部提交完成后重冻一次**（冻结要求 `src/` 干净）。

---

## 7. 局部门禁与命令

```
rtk npm run typecheck
rtk npm run build
rtk node node_modules/vitest/vitest.mjs run tests/dispatcher/prompt-attention-projection.test.ts --no-file-parallelism
rtk node node_modules/vitest/vitest.mjs run tests/dispatcher/v2-role-prompt-pt-resume.test.ts --no-file-parallelism
rtk node node_modules/vitest/vitest.mjs run tests/dispatcher/v2-role-prompt-dt-w3.test.ts --no-file-parallelism
rtk git diff --check
```

构建后核对 `lib/` 对应产物含改动；`npm run build` 成功不等于运行中宿主已加载。

---

## 8. 验收标准（四层分开报告，不得合并）

| 层 | 标准 |
|---|---|
| 源码 | DT 提示词无第二套 delivery keys / rules / shape；无第二组顶层标题；每个事实一个 owner |
| 测试 | 新增反例全绿；P/PT 既有断言不破；21 格矩阵在按流程重冻后仍绿；`focusPosition ≤ 8` 保持；DT 单元格的 `duplicateLineClusterCount` 不高于改前 |
| 构建 | `typecheck` / `build` exit 0，无诊断输出；`lib` 含改动 |
| 真实链 | 重启后新 DT 续跑提示词抽样确认去重生效，且 DT 仍能完成评审交付 |

**反验收：** 「提示词变短」不等于「提示词变对」。真实链层未拿到 DT 完成交付证据前，
不得宣称本计划目标达成。

---

## 9. 风险与回退

| 风险 | 处置 |
|---|---|
| 剥离过度，DT 丢失评审依据 | 补丁一的散文保留反例 + 真实链 DT 评审结果核对 |
| 基线 create-only 流程阻塞 | 先提交源码再冻结；冻结失败单独记录，不改测试迁就 |
| DT attempt 被重启打断 | 遵守第 2 节门槛；用户显式批准中断时登记 |
| 与其他会话 `docs/` 改动夹带 | 只 `git add` 本计划与本计划涉及的源码/测试文件 |

回退：三个补丁分三个提交，任一提交可单独 revert。

---

## 10. 二次审查校准记录

（实施时填写：计划与实际是否一致、偏差与理由。）

## 11. 实施记录

（实施时填写：逐补丁的源码改动、测试原始输出与 exit code、构建输出、真实链证据。）
