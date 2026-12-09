# D 卡不再强制临时 worktree：开发分支绑定与保护分支实施计划

> **2026-12-08 上位修订：** 用户已明确取消 legacy 旧链兼容。本计划中的“旧链”严格指 `executionContractVersion !== 2`；V2 链不是 legacy。任何 legacy 只读/兼容/迁移后继续运行的实施含义，均被 `docs/superpowers/plans/2026-12-08-default-isolation-10x-revision.md` 的严格 V2-only 方案覆盖。隔离目录统一为 `<approvedRepo>/.worktrees/<workspace>-<name>`，原 `.worktree` 单数路径被覆盖。新实现只推进 execution-contract-v2。

> 用户决策（2026-12-04，本计划依据）：
> 1. `targetBranch` 就是开发、提交、推送分支；本次不新增 `developmentBranch`，不拆出第二套分支概念。
> 2. 保留 `worktree_dir` 字段名，去掉「必须独立 feature worktree」的强制默认行为；分支遵循用户指令——用户未指定时取当前工作区仓库的分支；该值在需求澄清（开工卡）阶段有审批提醒。
> 3. 接受 D 直接在用户当前工作区开发（这是本次改动核心）。
> 4. 事件格式走推荐 A：保留既有字段与 required 列表，语义放宽，必要时只加可选判别字段。
> 5. `main` / `master` / `release` 是保护分支（上线分支）。如果用户把保护分支直接作为开发分支，需求澄清阶段只提醒：应从该保护分支 checkout 一个开发分支；本计划不处理保护分支发布。
> 6. `targetBranch` 继续作为唯一分支权威写入 policy body，不允许两套权威。
> 7. **保护分支发布不在插件范围内**：插件只负责开发阶段确认开发分支、在该分支上操作、提交和推送；保护分支合入及发布由用户后续自行处理。
> 8. D 保留 Git 写能力，包括 `git init`、`git add`、`git commit`、`git push`、`git worktree add` 等；本计划只移除系统对临时 worktree 的强制创建。
> 9. **补充优化（待后续授权实施）：** 用户明确选择 worktree 隔离时，隔离目录必须位于批准仓库根下的 `.worktree/<name>`；系统不自动创建该目录，但 D 可使用保留的 `git worktree add` 能力创建。D、DT、W3 和返工轮次必须共享同一 Git 身份、canonical 执行目录、branch 与 commit 锚点，避免交接物存在但目录不一致，以及返工恢复时出现 `session not found` 等执行目录漂移异常。

> 本计划是只读评估后的实施文档。编写期间未修改任何源码、未构建、未运行测试。实施前必须按第 2 节重新确认现场。

**基线：** dsh-swarm 仓库工作树当前分支 `feat/v2-review-delivery-identity`，HEAD `2e51aa6`；工作区存在既有未提交改动（含 `src/services/contract-production.ts` 的调试输出、`docs/superpowers/plans/*` 修改与若干未跟踪文档），属其他会话产出，本次不得 reset / clean / 覆盖 / 夹带提交。实施时以当时 `main` 与受保护工作树为准重新确认，不假定 HEAD 单独包含现场全部逻辑。

**目标：** 把 D 的执行位置从「系统强制创建的 linked worktree」改为「需求澄清阶段确认的开发分支 + 该分支在用户工作区的检出目录」，同时不削弱任何交付证据强度。用户明确选择隔离时，允许使用批准仓库根下 `.worktree/<name>` 的仓库内 worktree。插件只闭合开发阶段的分支确认、Git 写操作、提交、推送和交付核验；保护分支发布与后续合入不属于本计划。

**工作方式：** 先按第 2 节冻结事实与失败基线，再按第 5 节任务顺序逐项实施，每项独立验证、独立提交（提交范围由用户另行授权）。所有命令经 `rtk`；涉及 DSH 存储的测试使用独立临时 `DSH_HOME`。

---

## 1. herder 视角的职责分配与由此得出的计划约束

herdr 视角（沿用 `docs/superpowers/plans/2026-12-04-p-card-completion-and-resume.md:30`）：

> V 的 body 表达任务意图；当前状态来自 runtime 和持久合同；交付格式来自 descriptor/接收器。客户端请求已接收、attempt 已启动、卡已完成是三个独立事实。任务和恢复上下文不重新定义状态机。

按此视角审视本改动，得到 6 条硬约束与 3 个必须修的既有问题。

### 1.1 计划约束

| # | 约束 | 依据 |
| --- | --- | --- |
| H1 | **分支与执行目录的事实来自系统（policy + 持久锚点），模型只报告可自证的内容。** 模型自报的 `handoff.metadata.branch` 不得成为合入分支权威 | `src/dispatcher/merge-gate.ts:49` 当前用模型自报的 `metadata['branch']` 当 featureBranch——这已是第二套权威，本计划必须消除 |
| H2 | **交付格式由 descriptor/接收器派生。** `worktree_dir` 字段名保留（决策 2），语义改为「本轮执行目录」，其值由系统从持久锚点核验，不要求角色新建或选择目录 | `src/domain/role-contract.ts:523,540`；`src/domain/delivery-contract.ts:679-711` |
| H3 | **「请求已接收 / attempt 已启动 / 卡已完成」三者独立。** 锚点是 attempt 启动的前置系统事实，必须持久、host-authored、由投影强制 | `src/domain/runtime-projection.ts:449`（author 必须 system）、`:497-504`（attempt-started 必须已有锚点）→ 决策 4 选 A 正确 |
| H4 | **本次不重写合入/恢复状态机。** 文件存在性与 closeout 仍属于后续合入流程的既有问题，放入后续独立计划，不在 D 开发分支绑定改动中顺手处理 | `src/dispatcher/merge-proof.ts:63`、`src/dispatcher/assembly.ts:504` 仍需记录为后续风险，但本计划不改 |
| H5 | **保护分支只产生开发阶段提醒。** `main` / `master` / `release` 若被用户直接选为开发分支，澄清阶段提醒从保护分支 checkout 开发分支；插件不创建 PR、不查询 PR、不管理发布状态 | 用户本轮指令；本计划只验证开发分支上的 commit/push |
| H6 | **单一权威。** 开发分支进 `policy.body.repo`，缺省时确定性回落（= 目标分支）；不新增第二处分支来源 | `src/domain/contract-policy.ts:70`；`src/dispatcher/target-repo.ts:108-128` `resolveApprovedTargetBranch` 是同类权威的现成范式 |

### 1.2 herder 视角审出的既有问题（本计划必须修，与 worktree 改造同批）

| # | 问题 | 位置 | 修法 |
| --- | --- | --- | --- |
| H7 | **合入分支来自模型自报** | `src/dispatcher/merge-gate.ts:49` | 改为从 policy 取开发分支；`metadata.branch` 降级为「必须等于权威值」的交叉校验（对齐 `src/domain/kanban-service.ts:6540` 已有做法） |
| H8 | **后续合入恢复仍以文件存在性代表状态** | `src/dispatcher/merge-proof.ts:63`、`src/dispatcher/assembly.ts:504` | 登记为后续独立计划；本次不改变 merge-proof/assembly |
| H9 | **客户端自解 policy body，且用严格键集合** | `client/workflow-model.ts:202` `hasExactKeys(repo, ['repoDir','commonGitDir','baselineSha','targetBranch'])` | policy body 加字段会让客户端把 policy 静默判为非法。改为允许附加键，或让客户端复用共享解析 |

### 1.3 与此前评估结论的一处修正

上一轮评估曾提出「绑定时允许记录脏状态、后续按相对锚点的增量计算 diff」。**本计划不采用**：那会放宽 `src/services/kanban-provider.ts:1209-1210`（`initialFiles.length === 0` 且 `initialStatusSha256 === sha256('')`）所表达的「锚定时工作区绝对干净」，从而使 `changed_files` 精确比对（`src/services/contract-publication.ts:599-618`）与 lint diff base 的语义变松。改为：**锚点绑定时工作区必须干净，不干净则 fail-closed 并给出可执行提示**（用户先提交或 stash）。这样锚点事件格式、diff base、lint 范围全部沿用现有语义，证据强度不降。

---

## 2. 准备：冻结事实与失败基线

- [ ] 记录 `src/`、`lib/`、`client/` 相关文件的现有 diff 与指纹；保护其他会话未提交修改。
- [ ] 只读提取当前活动链的 policy body、spec card、D 卡正文与 handoff metadata，确认：目标分支来源、是否存在 `metadata.branch`、D 绑定的执行目录路径、锚点事件是否已存在。
- [ ] 核对 `src/services/delivery-worktree.ts` 现有行为的真实测试基线：`tests/services/delivery-worktree.test.ts`、`tests/services/worktree-binding.test.ts`。
- [ ] 核对 client 侧解析：`client/workflow-model.ts:199-215`（codeState）与 `:712-726`（closeout binding）的严格键集合，确认加字段后的客户端行为。
- [ ] 运行受影响测试并保留失败基线：`tests/services/kanban-provider.test.ts`、`tests/services/contract-execution.test.ts`、`tests/dispatcher/merge-gate.test.ts`、`tests/dispatcher/merge-gate-confirmed.test.ts`、`tests/dispatcher/merge-gate-safety.test.ts`、`tests/dispatcher/merge-worktree-activity-guard.test.ts`、`tests/domain/kanban-service-gates.test.ts`、`tests/dispatcher/v2-role-prompt-dt-w3.test.ts`、`tests/tools/dt-recheck-production.test.ts`、`tests/tools/tdd-bootstrap-tool.test.ts`。
- [ ] 确认保护分支判定规则落点：本计划只新增澄清提醒使用的集中判定；`main`、`master`、`release` 三个精确名称不得散落硬编码到 D 执行路径。

进入条件：锚点与合入输入的真实数据形态已确认；客户端严格键影响已确认；既有失败已登记且与本计划失败可区分。

---

## 3. 目标形态（本次改动的终态语义）

1. **规划期**：主 agent 在需求澄清阶段确定 `targetBranch`。用户指定优先；未指定 → 取当前工作区仓库当前分支（不再用 `origin/HEAD` 兜底）。该值进入开工卡。若 `targetBranch` 是 `main`、`master` 或 `release`，开工卡提醒用户从该保护分支 checkout 一个开发分支；插件不替用户改分支。
2. **批准期**：`targetBranch` 继续写入现有 policy 字段 `policy.body.repo.targetBranch`。不新增 `developmentBranch`，不从 D 卡正文或模型 handoff 另取分支权威。
3. **执行期（D）**：默认 D 的会话 cwd 与执行目录 = 已批准仓库根（用户工作区检出目录）；不由系统新建 worktree。绑定时工作区必须干净。开发分支与目标分支相同时，D 直接在目标分支上提交，不做合并提交。用户明确选择隔离时，执行模式为 `in-repo-worktree`，执行目录必须是批准仓库根下 `.worktree/<name>` 的 canonical 路径。D、DT、W3 和返工必须复用锚点中的同一 `worktree_dir`、branch、commonGitDir 与 commit 事实。
4. **交付校验**：执行目录必须等于已批准仓库根（canonical）；HEAD 精确等于交付 commit；tracked 干净；`changed_files` 与真实 diff 精确相等；diff base = 锚点 HEAD。全部沿用现有检查。
5. **开发阶段推送**：D 在已确认开发分支上提交并推送；插件核验推送目标是 policy 规定的开发分支，核验远端 feature ref 与交付 commit 的关系。插件不把开发阶段推送解释为保护分支发布，也不处理 PR 或合入。
6. **后续合入**：保护分支发布、PR、merge-gate、merge-proof 和 closeout 恢复不在本次实施范围，维持当前实现并登记为后续独立工作。

---

## 4. 范围与文件

| 部分 | 源码触点 | 验证触点 |
| --- | --- | --- |
| 分支权威与 policy | `src/domain/contract-policy.ts`、`src/domain/runtime-execution.ts`、`src/tools/planning-tools.ts`、`src/routes/prefix-router.ts`、`src/routes/planning-driver.ts`、`src/domain/planning-checklist.ts` | `tests/tools/planning-tools.test.ts`、`tests/domain/kanban-service-gates.test.ts` |
| 锚点与执行目录 | `src/services/delivery-worktree.ts`、`src/dispatcher/agent-runner.ts`、`src/domain/kanban-service.ts`、`src/domain/runtime-projection.ts`、`src/domain/runtime-execution.ts` | `tests/services/delivery-worktree.test.ts`、`tests/dispatcher/agent-runner.test.ts`、`tests/dispatcher/v2-role-prompt-dt-w3.test.ts` |
| 执行目录身份判定 | `src/services/worktree-binding.ts`、`src/services/contract-production.ts`、`src/services/contract-publication.ts`、`src/services/kanban-provider.ts`、`src/tools/tdd-bootstrap-tool.ts`、`src/services/contract-execution.ts` | `tests/services/worktree-binding.test.ts`、`tests/services/contract-execution.test.ts`、`tests/tools/tdd-bootstrap-tool.test.ts`、`tests/tools/dt-recheck-production.test.ts` |
| 交付契约语义 | `src/domain/role-contract.ts`、`src/domain/delivery-contract.ts`、`src/dispatcher/task-context.ts`、`src/dispatcher/contract-view.ts`、`src/dispatcher/prompt-focus.ts`、`src/dispatcher/contract-context.ts`、`src/domain/gate-policy.ts` | `tests/domain/kanban-service-gates.test.ts`、`tests/dispatcher/task-context.test.ts`、`tests/roles/contract-prompt-matrix.test.ts` |
| 开发阶段 push 核验 | `src/services/contract-publication.ts`、`src/dispatcher/merge-gate.ts` 中现有交付输入解析（只核对开发分支，不改后续合入） | `tests/services/contract-publication-production*.test.ts`、相关 D delivery 测试 |
| 客户端解析 | `client/workflow-model.ts`、`client/timeline-model.ts` | client 相关测试（若存在） |
| 用户选择的仓库内隔离 worktree（待授权） | `src/domain/contract-policy.ts`、`src/domain/runtime-execution.ts`、`src/tools/planning-tools.ts`、`src/services/planning-start-confirmation.ts`、`src/services/delivery-worktree.ts`、`src/services/worktree-binding.ts`、`src/services/contract-production.ts`、`src/services/contract-publication.ts`、`src/services/kanban-provider.ts`、`src/dispatcher/task-context.ts`、`src/dispatcher/agent-runner.ts` | `.worktree/<name>` 路径边界、branch/commonGitDir/HEAD 一致性、D→DT→W3 同目录、返工 session 复用和外部目录拒绝测试 |
| 残余语义 | `src/roles/toolsets.ts`、`src/domain/write-markers.ts`、`src/dispatcher/legacy-role-instructions.ts` | `tests/roles/toolsets.test.ts` |

不在范围：不引入 PR API 客户端；不处理 PR 创建/合并；不改 GitHub/GitLab 侧配置；不重写 merge-gate、merge-proof、assembly 的后续合入/恢复状态机；不改链阶段顺序与权限矩阵；不做旧链迁移（旧链只读，按现有实现处理）；不新增第三方依赖；不重写 D 以外角色的提示词。

**待后续授权的隔离 worktree 优化：** 本次先记录设计，不立即实现。实施时必须在需求澄清/审批事实中记录 `executionMode: 'checkout' | 'in-repo-worktree'`，不得仅根据 D handoff 的 `worktree_dir` 推断用户是否选择隔离。`checkout` 使用批准仓库根；`in-repo-worktree` 只允许批准仓库根下 `.worktree/<name>`。外部 worktree、仓库根下非 `.worktree` 目录、branch/commonGitDir/HEAD 不一致、D/DT/W3/返工交接路径不一致，均 fail-closed。

---

## 5. 任务序列（按依赖顺序）

### 任务 0：分支权威进入 policy（先于一切执行路径）

- [ ] 保留 `src/domain/contract-policy.ts:70` 现有 `repo.targetBranch`，不新增 `developmentBranch`。
- [ ] 所有 D 开发、提交、推送路径统一调用现有 `src/dispatcher/target-repo.ts:108-128` 的 `resolveApprovedTargetBranch(state, chainId)`；**全仓库只此一处分支权威解析**。
- [ ] 不为 `developmentBranch` 新增 policy schema、事件字段、client 字段或兼容读取。
- [ ] `src/tools/planning-tools.ts:46-74` `captureDraftRepo`：保留当前分支优先行为，但**移除 `origin/HEAD` 兜底**（当前 `:62` 的 `[branch, originHead].find(...)` 会在 detached 时猜远端默认分支）。无当前分支时要求用户明确指定 `targetBranch`。
- [ ] `src/routes/planning-driver.ts:16-18` 开工卡规则文案同步；`src/routes/prefix-router.ts:271-274` 的分支装配与 `src/domain/planning-checklist.ts:283-289, 332-333` 的清单/policy 一致性校验同步。
- [ ] 需求澄清审批前重新读取当前工作区 `git symbolic-ref --short HEAD`，与已确认的 `targetBranch` 精确比较；分支不存在、detached 或不一致时返回 `planning-branch-changed`，审批不能通过，不创建链、不启动 D。不能只相信 /plan 早期捕获的分支。
- [ ] 若已确认 `targetBranch` 是 `main`、`master` 或 `release`，审批卡只展示「应从该保护分支 checkout 开发分支」提醒；不自动切换、不自动创建分支。提醒的确认结果要进入本次规划审批展示与清单事实，不能只写在 prompt 文案里。
- [ ] `client/workflow-model.ts:202` 的严格键集合同步（H9）。
- [ ] 保护分支规则集中在单一判定函数（`main` / `master` / `release`），只供规划期提醒使用，不进入 PR/合入实现。
- [ ] 检查 Ask Me 的自定义输入承接：当前 `src/services/tdd-plan-confirmation.ts:814-828` 对自定义内容返回 `invalid-answer`，`src/services/planning-start-confirmation.ts:58-74` 与 `src/tools/main-session-tools.ts:967-1048` 没有把文本交给规划 LLM。改为把自定义文本作为未批准的 `userFeedback` 返回给主会话工具结果，供 LLM 修订清单后重新请求审批；自定义文本不得生成批准收据、不得启动链、不得被当成用户确认。

影响面：规划期 schema、policy 投影、client 解析。
风险：审批回执必须绑定现有 `targetBranch` 的确认值；client 严格键是静默失败点，必须保持现有 policy 结构一致。
验证：`tests/tools/planning-tools.test.ts`、`tests/services/planning-start-confirmation.test.ts`、`tests/services/tdd-plan-confirmation.test.ts`、`tests/domain/kanban-service-gates.test.ts`；新增用例——未指定时当前 checkout 分支成为 `targetBranch`、审批时 live checkout 分支改变则拒绝、目标分支为保护分支时出现 checkout 提醒、显式值与清单不一致时报错、Ask Me custom 返回 LLM 可读的 `userFeedback` 但不产生批准收据。

### 任务 1：锚点从「系统建 worktree」改为「绑定已确认分支 + 检出目录」

- [ ] `src/services/delivery-worktree.ts`：新增「绑定」路径，不再 `git worktree add`（现 `:110`）。校验：目录可解析、同一 Git 身份（`git-common-dir` 一致）、目录 canonical 后等于已批准仓库根、当前分支等于 policy 开发分支、非 detached、HEAD 可解析、**工作区 tracked 与 untracked 全干净**（不干净 → fail-closed + 可执行提示：先提交或 stash）。
- [ ] 锚点字段语义：`worktreeDir` = 执行目录（保留字段名与 required 列表，决策 2 + 4A）；`branch` = 开发分支；`baseSha` = 绑定时 HEAD；`initialStatusSha256` = `sha256('')`；`initialFiles` = `[]`（沿用现语义，不放宽，见 1.3）。
- [ ] 可选新增判别字段 `bindingKind: 'worktree' | 'checkout'`（仅用于展示与诊断），放在 `src/domain/runtime-execution.ts:576` 的 optional 机制内，**不改 required 列表**，旧事件重放不受影响。
- [ ] `src/domain/kanban-service.ts:4441-4500` `bindRuntimeDeliveryAnchor` 与 `src/domain/runtime-projection.ts:448-486` 的投影校验同步（仓库/分支/baseSha 绑定关系不变）。
- [ ] `src/dispatcher/agent-runner.ts:271-287`：`sessionCwd = boundAnchor.worktreeDir` 保持（现指向用户检出目录）。跨实例独占准入（`:207-220`）保留，准入对象语义从「worktree 准备」改为「分支绑定」。
- [ ] `src/dispatcher/agent-runner.ts:175-195` 的越界授权询问：执行目录等于已批准仓库根时天然「inside」，无需弹窗；跨仓库场景仍走原询问流程。
- [ ] `src/dispatcher/runner-setup.ts:429-434` 凭据注入目标改为执行目录（`injectGitCredentials` 要求「exact git repository root」，见 `src/dispatcher/git-credentials.ts` 的 `target is not the exact git repository root`）。

**待后续授权的隔离分支：** 在 checkout 绑定完成后，另起独立任务支持 `executionMode='in-repo-worktree'`。该任务不得把任意 D 回报路径直接当成可信执行目录，必须从批准仓库根 canonical 解析 `.worktree/<name>`，验证 Git 注册项、branch、commonGitDir、HEAD 和 clean 状态，并把同一目录事实传递给 DT、W3 与返工恢复。

影响面：D 派发、锚点持久化与投影、会话创建与归组、凭据注入。
风险：`runtime/delivery-anchor-bound` 是持久事件；选 A 保证 required 列表与字段名不变，旧事件重放照常（`src/domain/event-store.ts:36-43` 为 JSONL 追加）。若最终需要新增必填字段，必须停下另行确认。
验证：`tests/services/delivery-worktree.test.ts`、`tests/dispatcher/agent-runner.test.ts`、`tests/dispatcher/v2-role-prompt-dt-w3.test.ts`；新增反例——工作区不干净 → 拒绝绑定且不建 attempt；绑定后分支被切换 → 完成边界拒绝；旧锚点事件重放成功。

### 任务 2：执行目录身份判定（注册性 → 仓库根 + 分支 + HEAD）

- [ ] `src/services/worktree-binding.ts`：新增面向「仓库根 + 指定分支」的判定（`git-common-dir` 一致、canonical 等于已批准仓库根、当前分支 == 开发分支、HEAD == 交付 commit）。现有 `checkRegisteredWorktree`（`:47-77`）**保留给历史路径与临时 merge worktree 使用**，不删除。
- [ ] 替换消费点：`src/services/contract-production.ts:300,469,623`、`src/services/contract-publication.ts:572`、`src/services/kanban-provider.ts:518`、`src/tools/tdd-bootstrap-tool.ts:86`。
- [ ] 相应地，`src/services/contract-publication.ts:581`（「target repository worktree cannot serve as a feature worktree」）与 `src/services/worktree-binding.ts:57-59,72-73`（「repository root is not the task worktree」「target branch worktree cannot be used」）在新路径下语义反转：执行目录**就是**仓库根。改为「执行目录必须等于已批准仓库根」，这是比原「任意注册 worktree」更强的绑定，不是放宽。
- [ ] `src/services/contract-execution.ts:150-175` 的路径边界根从 worktree 改为仓库根（同一 Git 仓库同一作用域），`src/domain/contract-policy.ts:228-233` `executionDirectory` 同步。
- [ ] `src/services/checklist-lifecycle.ts:240-241`、`src/services/evidence-replay.ts:15-21,77,90` 的执行目录来源改为「D handoff 的执行目录 + 语义父 D 的执行目录」，口径与 evidence-replay 保持一致。
- [ ] `src/tools/tdd-bootstrap-tool.ts:91-93`（拒绝等于 chainWorkspace）随之调整：执行目录 = 仓库根时不得再被判为「等于链工作区」而拒绝。

影响面：契约执行、DT 复检、W3 发布验收、tdd_bootstrap、checklist、evidence replay。
风险：这是「注册性」这一强证据的替换点。替代强度由「同一 Git 身份 + 精确仓库根 + 分支精确匹配 + HEAD 精确等于交付 commit + tracked 干净」共同承担，缺一不可；任何一项无法证明 → fail-closed，不得降级为「同仓库即可」。
验证：`tests/services/worktree-binding.test.ts`、`tests/services/contract-execution.test.ts`、`tests/services/contract-publication-production*.test.ts`、`tests/tools/dt-recheck-production.test.ts`、`tests/tools/tdd-bootstrap-tool.test.ts`、`tests/services/checklist-lifecycle.test.ts`、`tests/services/evidence-replay.test.ts`。

### 任务 3：交付契约语义与 lint/diff 范围

- [ ] `src/domain/role-contract.ts:523,540,685,1198-1213,1368`、`src/domain/delivery-contract.ts:679-711`：`worktree_dir` 字段名保留，描述改为「本轮执行目录绝对路径」；`validateGitDelivery` 的严格键集合**不变**。
- [ ] `src/dispatcher/task-context.ts:137-142,492-494,716-735`：D 职责段与锚点段的措辞改为「执行目录 / 开发分支」；`:142` 里「git worktree/branch」的旧指引删除。
- [ ] `src/dispatcher/contract-view.ts:690-700,783-794`：字段绑定与 greenfield 引导文案（`:794` 仍写「先按既有 git worktree/branch」）同步。
- [ ] `src/dispatcher/prompt-focus.ts:73,137,171,249`、`src/dispatcher/contract-context.ts:318`：锚点事实展示改为仓库根 / 开发分支。
- [ ] `src/services/kanban-provider.ts:1141-1174` `trustedChangedFiles`、`:1197-1222` `lintDiffBase`：diff base = 锚点 `baseSha`；**保留** `:1151` 的 `ls-files --cached -v` 检查（用户工作区常带 assume-unchanged / skip-worktree，这条在工作区模式下更重要）。`:1209-1210` 的「初始必须为空」条件保持不变（见 1.3）。
- [ ] `src/domain/gate-policy.ts:133-135`（`worktree_dir missing` → silent-skip）保持。
- [ ] D 卡正文分支声明：`src/tools/kanban-tools.ts:127-156` 继续只注入 `TARGET_BRANCH`（合入目标）。开发分支**不进正文**，由锚点与 policy 提供（H1/H6）；正文若出现第二个分支声明仍按现逻辑拒绝。

影响面：全部角色交付 schema 与提示词、lint 范围、TDD run 的输入覆盖。
风险：`delivery-contract.ts:679` 的严格键集合意味着字段改名会同时影响 W3 发布与接收器；本计划不改名正是为了避开这一风险。
验证：`tests/domain/kanban-service-gates.test.ts`、`tests/dispatcher/task-context.test.ts`、`tests/roles/contract-prompt-matrix.test.ts`、`tests/tools/kanban-complete-descriptor-description.test.ts`、`tests/services/kanban-provider.test.ts`、`tests/services/delivery-lint-eslint-entry.test.ts`。

### 任务 4：开发阶段提交与推送

- [ ] `src/dispatcher/merge-gate.ts:49` 等现有开发交付输入读取点：开发分支改为从 policy 取，`handoff.metadata.branch` 只能作为一致性校验，不得成为第二套权威。
- [ ] `src/services/contract-publication.ts:572-618`：保留开发分支、HEAD、clean status、changed_files 和远端 feature ref 的精确核验；不把目标保护分支的 PR/合入纳入插件职责。
- [ ] D 在当前工作区执行 Git 写入，包括 `git init` 等项目需要的命令；不因移除系统强制 worktree 而收窄 D 的 Git 工具面。`src/roles/toolsets.ts:550` 的 `create_worktree`、`src/domain/write-markers.ts:11` 的 Git 写标记均保留。
- [ ] 推送前确认当前 checkout 分支等于 policy 的 `targetBranch`；若用户在澄清阶段直接选了 `main`、`master` 或 `release`，先输出「请从保护分支 checkout 开发分支」提醒，不自动改分支、不替用户创建分支。
- [ ] 本任务不改 `merge-gate.ts` 的后续合入、`merge-proof.ts` 的 closeout 证明或 `assembly.ts` 的恢复；仅确认它们不会阻碍开发阶段交付测试，若存在冲突登记到后续计划。

影响面：D 的分支绑定、commit/push 交付证据和保护分支提醒。
风险：用户若坚持直接在保护分支开发，可能把上线分支当开发分支；插件只提醒且不自动切分支，必须在交付前保持开发分支事实与 policy 一致。PR 与发布风险由用户后续流程承担，不在本任务内伪造闭环。
验证：D delivery、contract-publication、branch-binding 相关测试；新增用例——开发分支为 `feat/xxx` 时 commit/push 只指向该分支；开发分支为 `main`/`master`/`release` 时澄清阶段出现提醒；D 可执行 `git init` 等写操作；policy 分支与 handoff 分支不一致时拒绝。

### 任务 5：后续合入风险登记（只读，不实施）

- [ ] 只读记录 `src/dispatcher/merge-proof.ts:63`、`src/dispatcher/assembly.ts:504` 在工作区常驻模式下的后续风险：当前以目录存在性参与恢复/审计判定，不能作为本次改动的完成条件。
- [ ] 不修改 `merge-proof`、`assembly`、`recordCloseoutStage`、closeout stage 枚举或客户端 closeout 解析。
- [ ] 后续独立计划再决定如何处理开发分支推送后的合入、PR 后状态确认与清理；本次只交付开发阶段分支/commit/push 证据。

影响面：收尾审计、重启恢复、客户端展示。
风险：evidenceDigest 组成变化会导致历史 `audit-verified` / `remote-verified` 事件与新 digest 不匹配。历史链按只读处理，不为旧 digest 重建兼容逻辑；新链使用新判据并在事件里留痕。
验证：`tests/dispatcher/merge-gate-confirmed.test.ts`（恢复用例在 `:169-184` 附近）、`tests/e2e/full-chain.test.ts`、`tests/domain/kanban-service.test.ts`。

### 任务 6：残余语义清理

- [ ] `src/roles/toolsets.ts:550`：D 的 Git 写工具面保持，包括 `create_worktree`；系统不再强制创建临时 worktree，不等于禁止 D 按任务需要创建 worktree。
- [ ] `src/domain/write-markers.ts:11`：Git 写标记保持，包括 `git init`、`git worktree add` 等写操作；不能把「系统不自动建 worktree」误改成「D 不得执行 Git 写操作」。
- [ ] `src/dispatcher/legacy-role-instructions.ts:118` 与 `src/dispatcher/task-context.ts:142`：D 职责描述里的「git worktree/branch」旧指引改写。
- [ ] `src/services/delivery-worktree.ts` 中系统创建逻辑改为当前工作区绑定路径；D 自主 worktree 能力与临时 merge worktree 的共享 Git 原语保留，不预删。

影响面：角色工具面、写标记、提示词、遗留代码。
风险：删早了会破坏 D 的合法 Git 写能力、历史链重放或临时 merge worktree 路径。
验证：`tests/roles/toolsets.test.ts`、`tests/domain/write-markers*`（若存在）、`tests/dispatcher/legacy-delivery-contract*.test.ts`。

### 任务 7：集成验证与构建

- [ ] 逐任务运行其定向测试，记录文件名、pass/总数、退出码；旧链只读导致的既有失败单独列出，不通过恢复旧链执行让测试变绿。
- [ ] `rtk npm run typecheck` → `rtk npm run build`，核对 `lib/` 产物含新逻辑（如 `bindingKind`、`remote-published`、新分支解析）。构建成功不等于运行中的 DSH Web 已加载。
- [ ] `rtk git diff --check`；确认提交范围不含其他会话的未提交内容。
- [ ] 真实链路验收（独立临时 DSH_HOME + 隔离仓库，覆盖 P→W2→D→DT→W3）：
  - 正常：用户当前工作区开发 → D 提交 → DT 评审 → W3 发布 → 目标分支非保护时合入完成。
  - 保护分支被用户直接选为开发分支 → 澄清阶段提醒 checkout 开发分支；不创建 PR、不合入线上分支。
  - 开发分支 = 目标分支时，仍只验证该开发分支上的 commit/push，不在本计划处理后续发布。
- [ ] 反例清单（每条记录触发与实际结果）：工作区不干净 → 拒绝绑定；分支被切换 → 完成拒绝；HEAD 不等于交付 commit → 拒绝；tracked 脏 → 拒绝；`changed_files` 与真实 diff 不一致 → 拒绝；policy 与 handoff 分支不一致 → 拒绝；D 的 `git init` / `git add` / `git commit` / `git push` 合法写操作未被错误拦截；保护分支选择触发澄清提醒；merge-proof/PR 状态不纳入本次验收。

---

## 6. 必须保留的检查（防止放宽交付证据）

以下为证据强度底线，任何一项都不得因「不再有 worktree」而删除或降级：

1. 执行目录与已批准仓库同一 Git 身份（`git-common-dir` 一致，`src/services/worktree-binding.ts:24-45`）。
2. 执行目录 canonical 后**等于**已批准仓库根（比原「任意注册 worktree」更强）。
3. 当前分支精确等于 policy 的 `targetBranch`（不比较前缀、不接受 detached）。
4. HEAD 精确等于交付 commit（`src/services/contract-publication.ts:583-590` 的 `headExact`），不接受「祖先」。
5. 交付时 tracked 干净（`contract-publication.ts:591-594`）。
6. `changed_files` 与真实 diff 精确相等（`contract-publication.ts:599-618` 的 `changeSetExact`）。
7. lint 范围来自系统计算的 diff，不来自模型声明（`src/services/kanban-provider.ts:1141-1174`）。
8. assume-unchanged / skip-worktree 索引检查（`kanban-provider.ts:1151-1153`）——工作区模式下更关键。
9. 锚点绑定时工作区干净（`kanban-provider.ts:1209-1210`），不因工作区模式放宽（见 1.3）。
10. 远端祖先关系验收，只信刚从 origin fetch 的关系（`merge-gate.ts:63-67, 296-299`）。
11. origin fetch 与 push 目的地一致（`merge-gate.ts:245-248`，`originDigest`）。
12. closeout binding 完整性：缺任一字段直接失败（`merge-gate.ts:185`、`kanban-service.ts:6521-6524`）。
13. 任何开发分支/commit/远端身份不符 → D 交付拒绝并保留可操作原因，不自动把不可信交付推进到下游。
14. 仓库级收尾锁与仓库根校验（`src/dispatcher/merge-lock.ts:29,104`）。
15. 临时 worktree 清理失败只留警告，不改判已合入（`merge-gate.ts:347-356`）。
16. 开发阶段 push 只能指向 policy 的 `developmentBranch`；开发分支不一致直接拒绝。
17. 保护分支（`main` / `master` / `release`）只在澄清阶段触发「checkout 开发分支」提醒；不自动改分支，不处理 PR/发布。
18. D 的 Git 写能力保持：`git init` 等合法写入不能被 worktree 改造误伤。
19. 提示词与执行层双防线：提示词说「不要切换分支」不算证据，执行层的分支/HEAD 比对才是。
20. 用户选择隔离时，执行目录只能是批准仓库根下 `.worktree/<name>`；D、DT、W3 和返工不得各自重新解析或猜测目录。
21. `session not found` 类返工异常必须先核对 persisted anchor、执行目录 canonical 路径、Git common dir、branch、HEAD 与 session cwd；不得用重新创建 session 或放宽路径校验掩盖绑定漂移。

---

## 7. 二次自审：发现的问题与计划内修正

| 审视维度 | 真实问题 | 已作修正 |
| --- | --- | --- |
| 权威唯一性 | 合入分支当前取自模型自报的 `handoff.metadata.branch`（`merge-gate.ts:49`），改造若照搬即形成第二套权威 | H1/H7：分支一律取自 policy，模型值降级为交叉校验 |
| 恢复语义 | 恢复以 `existsSync(worktreeDir)` 为前提（`merge-proof.ts:63`、`assembly.ts:504`），工作区常驻后与记录条件互斥，恢复永久失败 | H4/H8：改由持久 closeout stage + 远端祖先关系判定 |
| 证据被顺带放宽 | 「记录脏初始状态再算增量」会松动 `changed_files` 精确比对与 lint diff base | 1.3：锚点绑定要求工作区干净，不干净 fail-closed，diff base 与现有语义一致 |
| 客户端静默失败 | client 用严格键集合解析 policy body，加字段会把 policy 判为非法且不报错 | H9：同批修改 `client/workflow-model.ts` |
| 保护分支 | 上一版把 PR/保护分支发布纳入插件状态机，超出本次边界 | 本版只保留澄清阶段提醒；不改 PR、合入、closeout |
| D Git 权限 | 上一版误把系统不再创建 worktree 推导成 D 不应再拥有 `create_worktree`/Git 写入 | 本版明确保留 D 的 Git 写能力，包括 `git init` 与按任务需要的 `git worktree add` |
| 清理误删 | 放开清理后可能删掉用户工作区或用户分支 | 只删系统自建对象 + 分支未被检出 + 分支仍指向交付 commit，三重条件 |
| 活动误判 | 旧空闲判定按会话 cwd 落在目录内，工作区模式下主 agent 会话同目录 → 永久 hold | 改为按本链 runtime attempt 是否 settle（对齐 `merge-gate.ts:373-378`） |
| 「同分支自合」语义 | `merge --no-ff` 在同一分支上不成立 | 开发分支 = 目标分支走直接推送 + 远端祖先验收，不产生合并提交 |
| 事件格式 | 改 required 字段会让旧 JSONL 事件重放失败 → 看板起不来 | 决策 4 选 A：字段名与 required 列表不变，只加可选判别字段 |
| 绿灯测试 | 单测与构建通过不能证明真实 Web 已加载或真实链闭合 | 任务 7 单独列真实链路验收与反例；不可用时明确标「待真实验收」 |
| 规划期分支来源 | `captureDraftRepo` 有 `origin/HEAD` 兜底，会把远端默认分支当作当前分支 | 任务 0 移除该兜底，只取当前工作区分支 |
| 并行工作区 | 大量既有未提交改动 | 先记录状态；禁止 reset / clean / 覆盖 / 夹带提交 |

以上问题来自当前源码与本计划自身缺口，不表示所有潜在风险已穷尽。执行中若发现计划前提不成立（例如真实链的锚点形态与评估假设不同），保留已完成且独立验证的部分，停止受影响步骤并报告证据，不以放宽检查换取通过。

---

## 8. 仍需用户拍板的点

1. **保护分支提醒是否阻断继续**：本计划按安全默认将提醒作为澄清阶段的人工确认点；若用户明确坚持直接在保护分支开发，是否允许继续由后续产品决策决定。本次不自动改分支。
2. **执行目录等于仓库根时 D 的写边界**：执行目录即仓库根意味着 D 可写整个仓库（含 `.git/config` 凭据注入）。本版按用户决定保留 Git 写能力，不新增 `.git/` 禁止规则。

---

## 9. 执行记录

（实施时按任务编号追加：实际改动文件、原始测试输出与退出码、typecheck/build 输出、真实链路验收结果、未能验证的部分与原因。构建成功与运行实例已加载必须分别表述。）

### 9.1 待实施优化记录

- [x] 用户明确选择隔离时，记录 `executionMode='in-repo-worktree'`。
- [x] 只允许 `<approvedRepo>/.worktree/<name>`，拒绝仓库外目录和 `.worktree` 之外的目录。
- [x] D、DT、W3、返工复用同一 canonical `worktree_dir` 和 Git identity 校验。
- [ ] 新增交接路径不一致、交付物存在但目录不一致、返工 `session not found` 的完整回归测试（Vitest 当前受本机 Rollup 原生模块签名阻塞）。
- [x] 已获授权并开始实现。

实施记录：新增 policy/checklist 的 `executionMode` 与 `worktreeName` 可选事实；D 锚点和 publication 校验支持仓库内 `.worktree/<name>`；不改变 D Git 写能力。系统不接受仓库外 worktree，merge/closeout 仍按独立阶段边界处理。

当前前置条件：仓库内 worktree 必须在 D 锚点绑定前已存在并检出批准 branch。由于 `targetBranch` 是唯一分支权威且审批要求 live checkout 精确匹配，系统不能无确认地在同一 checkout 已占用 branch 时再创建第二个同 branch worktree；自动创建生命周期另列待决策项。

### 9.2 统一 integration 设计（2026-12-07 确认，待实施）

#### 9.2.1 目标

`D → DT → W3` 完成后的链路终态必须统一：交付代码落到用户确认的 `policy.repo.targetBranch`，链路完成。执行目录只影响「代码在哪里开发」，不影响「代码最终在哪里」。因此默认 checkout 模式与 `in-repo-worktree` 模式共享同一个 integration stage 与同一个完成语义。

#### 9.2.2 现状勘察结论

当前源码已经存在完整自动合入链路，不是单点逻辑：

| 环节 | 位置 | 行为 |
| --- | --- | --- |
| 状态机 | `src/domain/state-machine.ts` | `chain/merge-requested → awaiting-merge-confirm`，`awaiting-merge-confirm → completed` |
| 收尾触发 | `src/domain/kanban-service.ts` `requestChainMerge` / `completeChainMerge` | W3 完成进入 `awaiting-merge-confirm`，合入成功才发 `chain/completed` |
| 自动收尾 | `src/dispatcher/assembly.ts` `runAutomaticCloseout` | 自动调用 `mergeDAfterReview` |
| 启动恢复 | `src/dispatcher/assembly.ts` `reconcilePendingMerges` | 重启后重新进入自动收尾 |
| Git 写入 | `src/dispatcher/merge-gate.ts` `runMergeGate` | fetch / merge / push / worktree remove / branch -d |
| 交付分支校验 | `src/services/contract-publication.ts` | 要求 `branch == targetBranch` |

因此「只改 worktree 创建」无法实现「隔离模式不自动合入」，而「隔离模式完全不自动合入」又会让 `D → DT → W3` 之后代码仍停在执行分支，链路终态与默认模式不一致，破坏顶层闭环。结论：既有 merge-gate 需要重构为统一 integration stage，而不是新增第二条并行合入路径。

#### 9.2.3 阶段划分与事实分离

新增事实分层，区分「需求失败」与「集成失败」：

```text
delivery-accepted   D/DT/W3 交付证据通过，交付 commit 已确定
integration-intent  已记录 targetBranch、executionBranch、deliveryCommit、origin 事实
integration-verified targetBranch 已核验包含 deliveryCommit
cleanup-completed   系统自建的临时 worktree 与执行分支已清理
```

失败语义：`D/DT/W3` 失败是实现或验证问题；integration 失败是 Git 落位问题。integration 失败不得回退到 D，不得重跑 DT/W3。

#### 9.2.4 统一 integration 接口

```ts
integrateAcceptedDelivery({
  targetBranch,        // policy 唯一用户权威
  deliveryCommit,      // D 交付 commit
  executionMode,       // 'checkout' | 'in-repo-worktree'
  executionBranch?,    // 仅隔离模式：系统派生的执行事实
  executionDir?,       // 仅隔离模式：<repo>/.worktree/<name>
})
```

行为差异只在内部动作：

| 模式 | integration 内部动作 |
| --- | --- |
| `checkout` | 确认 `targetBranch` 已包含 `deliveryCommit`（必要时 fast-forward 主工作区） |
| `in-repo-worktree` | 把 `executionBranch` 合入 `targetBranch`，再确认包含 `deliveryCommit` |

两种模式的完成条件相同：`targetBranch` 核验通过，且按 `policy.featurePushRequired` 决定是否推送 `targetBranch`。

#### 9.2.5 留在插件侧做的事

1. 记录审批事实 `executionMode` / `worktreeName`；`targetBranch` 继续是 policy 唯一用户分支权威。
2. 计算并校验唯一隔离路径 `<approvedRepo>/.worktree/<name>`；拒绝仓库外路径、`.worktree` 之外的路径、非单层目录名。
3. 创建或复用仓库内 worktree；不使用 `git worktree add --force`；不覆盖、不删除既有目录。
4. 派生并核验系统执行分支 `executionBranch`；它只进入 runtime anchor，不进入 policy，不成为第二套用户权威。
5. 写入 runtime delivery anchor：执行目录、branch、commonGitDir、baseSha、executionMode。
6. 让 D、DT、W3、返工复用同一 anchor；模型自报的 `worktree_dir` / `branch` 只作交叉校验。
7. 校验 D 交付事实：HEAD 精确等于交付 commit、tracked 干净、changed_files 与真实 diff 精确一致。
8. 隔离模式使用既有 `featurePushRequired=false` 表达「D 不 push」，不新增 push 专用字段。
9. 统一 integration stage：把交付落到 `targetBranch` 并核验；默认模式为确认，隔离模式为本地 merge。
10. 按 `policy.featurePushRequired` 推送 `targetBranch` 并核验远端祖先关系。
11. 区分并持久化 delivery / integration / cleanup 三类失败事实，integration 失败不回退 D。
12. 只清理系统自建的临时对象：隔离 worktree 与系统派生执行分支。
13. 保持仓库级收尾锁与工作区活动判定；无法证明空闲时保留现场。
14. 收尾恢复基于持久 closeout stage 与远端/本地祖先关系判定，不以目录存在性代表状态。

#### 9.2.6 不留在插件侧做的事

1. 不自动 push 执行分支 `executionBranch`；隔离模式 D 与插件都不推执行分支。
2. 不创建 PR、不调用 GitHub/GitLab API、不管理发布状态。
3. 不自动合入保护分支（`main` / `master` / `release`）；保护分支发布由用户后续处理。
4. 不自动删除用户手工创建的 worktree 或分支；清理只针对系统自建且仍指向本次交付 commit 的对象。
5. 不因清理失败把已核验的 integration 改判为失败；清理失败独立留痕。
6. 不重写历史链、旧事件语义与旧 closeout binding；旧链只读。
7. 不引入第二套业务分支权威；`executionBranch` 只是 runtime 执行事实。
8. 不新增第三方依赖。

#### 9.2.7 兼容边界

| 范围 | 处理方式 |
| --- | --- |
| 历史旧链 | 只读，不迁移，不重建旧 closeout 事实 |
| 默认 checkout 新链 | 保留既有 integration 行为，仅收敛到统一 stage |
| `in-repo-worktree` 新链 | opt-in，走同一 integration stage |
| 旧 `awaiting-merge-confirm` | 语义不变，隔离模式不再进入该状态 |
| `targetBranch` | 继续是 policy 唯一用户权威 |
| `executionBranch` | 只存在于 runtime anchor 与 integration/cleanup 证据 |
| 事件 required 字段 | 不改，历史 JSONL 重放照常 |

#### 9.2.8 实施顺序

1. 定义并持久化 integration 与 cleanup 事实（closeout stage 扩展，required 不变）。
2. 收敛 merge-gate 为统一 integration stage，保留 Git 原语、收尾锁与失败保护。
3. 让 assembly 与 reconcile 按 executionMode 走同一 integration 入口。
4. 让 publication 在隔离模式接受 `executionBranch`，并核验 anchor 一致性。
5. 实现隔离 worktree 创建与执行分支派生，写入 anchor。
6. 实现隔离模式的 integration merge 与受限清理。
7. 补正向与反向测试：模式分流、integration 失败不回退 D、清理失败独立留痕、目录漂移拒绝、返工复用同一 anchor。
8. typecheck、build、定向测试、真实链验收。

#### 9.2.9 待用户拍板

1. 隔离模式的 integration merge 使用 `--ff-only`（不能 ff-only 时失败并保留现场），还是允许生成 merge commit。
2. 隔离模式的执行分支命名规则：`<targetBranch>-worktree`，还是带链路/任务后缀。
3. 隔离模式下 `featurePushRequired=false` 是否同时意味着不推送 `targetBranch`（本地落位即完成），还是仍需推送目标分支。

### 9.3 最小插件边界（2026-12-07 用户确认，覆盖 9.2 的过宽动作，待实施）

用户确认：插件核心是必要事实绑定和最终代码落位，不应代替用户管理整个 worktree 生命周期。以下边界覆盖 9.2.5、9.2.6 与 9.2.8 中对应的自动化动作。

#### 9.3.1 必须留在插件侧

1. 读取已批准 policy：`targetBranch`、`executionMode`、`worktreeName`、`featurePushRequired`。
2. 校验执行目录、Git common dir、branch、HEAD 和 tracked clean 状态。
3. 持久化 runtime anchor，并让 D、DT、W3、返工复用同一 anchor。
4. 核验 D 交付证据：交付 commit、HEAD 精确相等、branch 与 anchor 一致、Git 身份一致、`changed_files` 与真实 diff 精确一致。
5. 在 D/DT/W3 交付被接受后执行统一 integration：
   - `checkout` 模式确认 `targetBranch` 已包含 `deliveryCommit`。
   - `in-repo-worktree` 模式把 `executionBranch` 本地落位到 `targetBranch`，再确认 `targetBranch` 已包含 `deliveryCommit`。
6. 按既有 `featurePushRequired` 决定是否推送 `targetBranch`；`featurePushRequired=false` 时本地落位完成，不推送。
7. integration 失败持久化为独立事实并停止；不重跑 D、DT、W3，不把 Git 落位失败伪装成需求实现失败。

#### 9.3.2 不应留在插件侧

1. 不自动创建 worktree。用户或 D 使用既有 `git worktree add` 能力创建 `<repo>/.worktree/<name>`，插件只负责绑定和核验。创建失败不扩展为插件状态机重试。
2. 不自动 push `executionBranch`。
3. 不自动删除 worktree。
4. 不自动删除 `executionBranch`。
5. 不因 cleanup 失败阻塞已核验的 integration 完成。清理候选可以展示和记录，但不决定代码交付完成。
6. 不在进程重启时自动重放破坏性 Git 动作。integration 失败等待用户显式触发 retry。
7. 不创建 PR、不调用 GitHub/GitLab API、不处理保护分支发布。

#### 9.3.3 统一流程

默认模式：

```text
D 在 targetBranch 开发
→ D commit
→ DT/W3 核验
→ integration 确认 targetBranch 已包含 deliveryCommit
→ 按 featurePushRequired 决定是否 push targetBranch
→ 完成
```

隔离模式：

```text
用户或 D 创建 <repo>/.worktree/<name>
→ 插件核验并写 anchor
→ D 在 executionBranch commit，不 push
→ DT/W3 核验同一 anchor
→ 插件本地落位 executionBranch → targetBranch
→ 核验 targetBranch 包含 deliveryCommit
→ 按 featurePushRequired 决定是否 push targetBranch
→ 标记 integration 完成
→ worktree 与 executionBranch 保留，用户后续自行清理
```

#### 9.3.4 历史教训约束

- 返工锚点基线与交付 commit 不得做错误等值比较。
- `session not found` 不得通过重新创建 session 或放宽路径校验掩盖 anchor 漂移。
- worktree remove race 说明清理不是交付正确性的必要条件，清理不进入 integration 成功判定。
- `existsSync(worktreeDir)` 不得代表 integration 状态或恢复状态。
- 每个持久事实必须有单一来源：`targetBranch` 来自 policy，执行目录和 `executionBranch` 来自 runtime anchor，handoff 只能交叉校验。

#### 9.3.5 实施顺序调整

1. 先实现统一 integration 的事实和模式分流，不实现自动 worktree 创建与自动清理。
2. 保留默认 checkout 的现有 integration 能力，隔离模式复用同一入口。
3. 让 publication 接受隔离模式的 `executionBranch`，不要求 D push executionBranch。
4. 实现隔离 worktree 的绑定和 anchor 复用；创建动作由用户或 D 完成。
5. 增加 integration 失败、cleanup 不阻塞、重启不自动重放破坏性 Git 动作的测试。
6. 最后再做真实 D → DT → W3 → integration 验收。

本节暂不实施，仅作为后续源码改动的边界与验收依据。

