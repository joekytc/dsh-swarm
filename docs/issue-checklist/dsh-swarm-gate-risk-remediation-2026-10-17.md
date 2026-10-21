# DSH-Swarm 闸门风险修复审计清单

日期：2026-10-17
分支：`feat/refact-dispatcher`
范围：Tasks 1–10 的累计风险修复与验证记录。Tasks 1–8 涵盖 gate 判定、文档与角色提示、DT 脱敏摘要、目标仓库授权、signal 分类及 replay/fixture 对齐；Task 9 将 PAT 注入限制到目标 Git 根；Task 10 完善 E7 的 tracked 内容、index 与工作树 mode/type 净变化证据，并覆盖特殊路径和 unborn HEAD。各任务验证状态以对应任务记录为准；源码/build 与 DSH profile 运行态验收分开陈述。

## 审计结论

- 闸门执行路径、退出结果判定、同任务重复完成、DT 证据重放去重、清单语言识别、目标仓库授权与用户文档已逐项对照源码和定向测试。
- `danger-full-access` 是保留的运行策略。Git 仓库身份绑定和规范路径只约束目标仓库选择，不限制命令访问宿主文件或进程；这是明确保留的 E2 残余风险。
- 本轮没有做 DSH profile 重启后的真实 ShellExecutor 验收。源码、测试与构建结果不等于运行态验收。
- 两份外层实施计划是预先存在的未跟踪文件；本轮已只更新 E7 语义与流程，仍保持未跟踪、不纳入本嵌套仓库变更。

## 已处理风险（按优先级）

### P1：目标仓库和执行目录必须一致

- **风险**：D 闸或 DT 重放可能在声明目标仓库之外执行；路径解析差异也可能导致校验一个路径、执行另一个路径。
- **修复**：Task 6 将目标仓库唯一绑定到已批准 SpecCard 的唯一 `file-prefetch` 附件，D 正文必须只有一个绝对 `TARGET_REPO` 且真实路径规范化后相同。授权边界对 workspace 与 target 都做 realpath；greenfield 缺失后缀从最近可解析祖先 realpath 拼回，无法解析的 symlink/realpath 错误 fail-closed。workspace 内 symlink 若指向外部仓库，D 派发前必须询问用户并显示 canonical target。D 启动前拒绝缺失、歧义、未批准、相对或不匹配来源；不回退到会话 cwd/存储目录/默认目录。仓库初始化后再比较目标与 worktree 的 Git common-dir，并把 canonical worktree 路径用于执行；DT replay 和 merge 复用同一权威解析。greenfield 附件由 `manifest.repo.localPath` 写入，目录可在 D 创建前不存在，D 可先 mkdir 再 git init。
- **证据**：`src/services/worktree-binding.ts`、`src/services/kanban-provider.ts`；`tests/services/worktree-binding.test.ts`、`tests/services/kanban-provider.test.ts`、`tests/services/evidence-check-hook.test.ts`。
- **提交**：`3b059a1`（初始绑定）、`504f9b8`（重放绑定与规范路径修复）。

### P1：目标仓库路径必须来自获批规格卡（Task 6）

- **风险**：common-dir 只证明 worktree 与解析器选中的仓库相同，无法证明该仓库就是用户批准的仓库。D 正文与 worktree 若同时指向另一真实仓库，旧实现可能执行、重放或合并到错误目标。
- **修复**：已批准 SpecCard 中唯一 `file-prefetch` 附件是唯一权威；D 正文必须包含唯一绝对 `TARGET_REPO` 并匹配附件。解析结果为显式 `resolved/rejected`；runner 在创建 full-access D session、询问越界授权或注入凭据前拒绝无效来源并给出修复提示。Gate bounce 且 ShellExecutor 调用数为 0；DT replay 不执行；merge 拒绝。附件路径即使暂不存在也允许 greenfield D 启动，Git common-dir/存在性只在仓库初始化后的 gate/merge 环节检查。
- **返工与旧卡**：D 返工按整行复制含空格的 `TARGET_REPO`；不从附件替缺失 marker。已批准 SpecCard 不能原地编辑/增加附件，且链投影仍绑定首张 SpecCard；缺少或有歧义的仓库附件无法在当前链修复，必须通过新的 `/openspec` 重建链，并在批准前配置唯一有效的 `file-prefetch` 目标。marker 与批准目标不一致时同样 fail-closed，不回退猜测。
- **证据**：`src/dispatcher/target-repo.ts`、`agent-runner.ts`、`phase-model.ts`、`src/services/kanban-provider.ts`、`merge-gate.ts`、`kanban-service.ts`；对应 target-repo、agent-runner、provider、evidence-check-hook、merge-gate、kanban-service 定向测试。
- **greenfield 来源确认**：`prefix-router.ts` 对每个 `/openspec` 链都从 `planning.checklist.manifest.repo.localPath` 添加 file-prefetch 附件；greenfield 不例外。附件代表获批路径，不代表目录已经存在。

### P1：执行结果不能被输出文本伪装

- **风险**：测试命令可打印“command not found”或类似环境文字，掩盖真实非零退出；126/127 也可能被误放行。
- **修复口径**：超时优先归环境类；超时以外，任何非空 signal 均归失败，与退出码是否为 0 或 null 无关；其后，无退出码且无信号归环境类；每个非零退出码（含 126/127）归失败。只有退出码为 0 且无 signal 时，输出失败标记才作为补充失败依据。ShellExecutor 基础设施调用异常归环境类。输出文本不能改变非零退出结果。
- **证据**：`src/domain/run-verdict.ts`、`src/services/shell-runner.ts`；`tests/domain/run-verdict.test.ts`、`tests/services/kanban-provider.test.ts`。
- **提交**：纳入 Task 1 的执行闸修复；仓库绑定与回放加固提交为 `3b059a1`、`504f9b8`。

### P2：同一任务不能并发重复完成；DT 重放仅在单次调用内去重

- **风险**：并发完成请求可能重复执行门禁；DT 对多个 issue 的相同命令可能被重复启动。
- **修复**：同一 task ID 正在完成时拒绝重入；不同 task ID 仍可并发。一次 DT 证据重放中，相同 worktree/command 共享一次执行；不同重放调用不共享缓存，各 issue 的纸面核对仍独立。
- **证据**：`src/domain/kanban-service.ts`、`src/services/evidence-replay.ts`；`tests/domain/kanban-service-gates.test.ts`、`tests/services/evidence-replay.test.ts`。
- **提交**：`eb3c244`。

### P2：Dart、Kotlin script、Scala 文件需进入清单实现识别

- **风险**：这些语言的实现提交可能被 checklist 生命周期误判为非实现文件。
- **修复**：实现文件 matcher 纳入 `.dart`、`.kts`、`.scala`，并同步生成文件。
- **证据**：`src/services/checklist-lifecycle.ts`、`lib/services/checklist-lifecycle.js`；`tests/services/checklist-lifecycle.test.ts`。
- **提交**：`ad19fe8`。

### P2：文档、提示与包元数据保持同一事实口径

- **已对齐**：门禁仅在 `gates.enabled=true` 时运行（默认 true）；关闭时 silent-skip 且不发事件。新 D 提示要求代码任务声明 runner，但旧 handoff schema/runtime 仍兼容缺失 runner；DT 缺失时回退 `vitest`。工作区 delta 以 tracked porcelain、status 派生 index 元数据、工作树 mode/type 元数据及已脏 tracked 文件哈希对比净变化；只记录安全转义后的路径，忽略 untracked，不影响 verdict，Git 快照失败时 fail-open。闸架构名为 `shell-runner / gate-evidence / evidence-replay`，`gate-runner` 已退役。README 同步列出同任务单飞、跨 task 并发和单次 DT 重放去重。
- **锁文件**：只补齐 package-lock 根 peer metadata 中的 `@deepseek-ai/dsh-shell`，未改依赖版本、未增依赖。
- **证据**：`src/config.ts`、`src/domain/gate-policy.ts`、`src/dispatcher/phase-model.ts`、`src/dispatcher/task-context.ts`、`src/services/kanban-provider.ts`；既有测试见 `tests/domain/gate-policy.test.ts`、`tests/services/kanban-provider.test.ts`、`tests/domain/review-evidence.test.ts`。
- **清理提交**：`06c190e` 移除误跟踪的内部 Task 报告；Task 4 提交记录本轮文档修订。

## 明确保留和未覆盖项

- **E2 残余风险**：`ShellExecutor` 使用 `danger-full-access`。`workspaceRoot` 不是沙箱边界；D 声明的命令仍能访问宿主文件和进程。仓库身份绑定不改变这一点。本轮没有降级策略，也没有声称已隔离执行。
- **运行态验收**：未重启现有 DSH profile，也未读取更新后持久化的 ShellExecutor 事件。因此没有真实 profile 通过证据。
- **闸结果可观测性（Task 5 已实现上下文摘要）**：`kanban_show` 仍只返回 task/handoff/comments，`kanban_chain` 仍只返回 handoffs/comments；`buildContext` 为 DT 加入只读摘要，每个直接同链 D(execute) 父卡仅显示最新一条 system `task/gate-*` 事件的类型、seq 和状态。`task/gate-passed` 表示 system gate 执行了 D 声明命令并接受结果；`task/gate-skipped` 或无事件为 unverified；`task/gate-failed` 可能是执行前置门或命令失败，不能单独证明命令执行。摘要不含事件 detail、reason、output tail、命令或原始输出。DT 仍须独立判断验证范围，保持只读，不得重跑任意 D 命令或绕过 ToolGuard。`src/domain/write-markers.ts` 的 `BASH_WRITE_RE` 仍包含 `make`，因此 DT 只读 guard 会拒绝 `make test`；本项不新增工具/API，也不改变权限。
- **外层计划文档状态**：两份 `docs/superpowers/plans/` 文件为预先存在的未跟踪文件。本轮只同步 E7 快照语义与流程，文件仍未跟踪。
- **最终验证状态（2026-10-19）**：全量串行测试、当前代码 typecheck/build 与 E7/凭据定向测试已由控制器复跑；完整命令、原始摘要、退出码与独立复审状态见 Task 9/10。两项 preset-installer 失败与此前 serial 基线相同；DSH profile/live ShellExecutor 验收仍未做。

## Task 4 本轮验证记录

以下记录由控制器在 Task 4 实际运行后填写；命令、完整原始输出和退出码必须来自本轮结果。即使 Task 4 局部 typecheck/build 成功，也不替代上面的最终全分支集成验证与独立复审。

| 检查 | 命令 | 原始输出 / 退出码 |
|---|---|---|
| Prompt/config/review evidence 定向测试 | `rtk env DSH_HOME=/private/tmp/dsh-swarm-task4-final-20261018 npm test -- tests/e2e/prompt-loader-composition.test.ts tests/config-gates.test.ts tests/domain/review-evidence.test.ts` | exit 0；3 个测试文件、8 个测试通过 |
| Prompt inline snapshot refresh | `rtk env DSH_HOME=/private/tmp/dsh-swarm-task4-snapshot-20261018 npm test -- tests/e2e/prompt-loader-composition.test.ts --update` | exit 0；1 个测试通过，1 个 snapshot updated |
| TypeScript typecheck | `rtk npm run typecheck` | exit 0；输出 `> tsc -p tsconfig.json --noEmit` |
| Build 与生成文件审查 | `rtk npm run build` | exit 0；`lib/client.js` 生成 160703 bytes，TypeScript build 无错误 |
| 目标路径与提交范围检查 | `rtk git diff --cached --name-only` | exit 0；staged 列表恰为本提交允许的 9 个 Task 4 路径；`docs/superpowers/` 计划保持未跟踪、未暂存 |

### 本轮命令原始输出

Focused tests（exit 0）：

```text
> @joekytc/dsh-swarm@0.5.2 test
> vitest run tests/e2e/prompt-loader-composition.test.ts tests/config-gates.test.ts tests/domain/review-evidence.test.ts

 RUN  v3.2.7 /Users/jc/Documents/awsome-dsh-plugins/.worktrees/dsh-swarm-refact-dispatcher

 ✓ tests/config-gates.test.ts (2 tests) 8ms
 ✓ tests/domain/review-evidence.test.ts (5 tests) 13ms
stdout | tests/e2e/prompt-loader-composition.test.ts > published dsh-swarm prompt composition > loads the packaged plugin from a test cordis.yml and snapshots P/PT/DT prompts
[dsh-swarm] llm-wiki-skill installed -> /var/folders/j1/ptphyt_96fj3f98qkchrfqd40000gn/T/dsh-swarm-prompt-loader-da3C4r/home/.agents/skills/llm-wiki-skill

 ✓ tests/e2e/prompt-loader-composition.test.ts (1 test) 555ms
   ✓ published dsh-swarm prompt composition > loads the packaged plugin from a test cordis.yml and snapshots P/PT/DT prompts  554ms

 Test Files  3 passed (3)
      Tests  8 passed (8)
   Start at  01:03:15
   Duration  1.93s (transform 381ms, setup 0ms, collect 749ms, tests 577ms, environment 1ms, prepare 576ms)
```

Prompt inline snapshot refresh（exit 0）：

```text
> @joekytc/dsh-swarm@0.5.2 test
> vitest run tests/e2e/prompt-loader-composition.test.ts --update

 RUN  v3.2.7 /Users/jc/Documents/awsome-dsh-plugins/.worktrees/dsh-swarm-refact-dispatcher

stdout | tests/e2e/prompt-loader-composition.test.ts > published dsh-swarm prompt composition > loads the packaged plugin from a test cordis.yml and snapshots P/PT/DT prompts
[dsh-swarm] llm-wiki-skill installed -> /var/folders/j1/ptphyt_96fj3f98qkchrfqd40000gn/T/dsh-swarm-prompt-loader-fXoLxE/home/.agents/skills/llm-wiki-skill

 ✓ tests/e2e/prompt-loader-composition.test.ts (1 test) 656ms
   ✓ published dsh-swarm prompt composition > loads the packaged plugin from a test cordis.yml and snapshots P/PT/DT prompts  655ms

  Snapshots  1 updated
 Test Files  1 passed (1)
      Tests  1 passed (1)
   Start at  01:03:07
   Duration  2.31s (transform 308ms, setup 0ms, collect 465ms, tests 656ms, environment 0ms, prepare 209ms)
```

Typecheck（exit 0）：

```text
> tsc -p tsconfig.json --noEmit
```

Build（exit 0）：

```text
> tsc -p tsconfig.build.json && npm run build:client
> node scripts/build-client.mjs
build:client -> /Users/jc/Documents/awsome-dsh-plugins/.worktrees/dsh-swarm-refact-dispatcher/lib/client.js (160703 bytes)
```

### 提交文件范围

提交前以 `rtk git diff --cached --name-only` 核对，暂存列表仅含以下 9 个路径：

```text
README.md
README.zh-CN.md
docs/issue-checklist/dsh-swarm-gate-risk-remediation-2026-10-17.md
lib/dispatcher/phase-model.js
lib/dispatcher/task-context.js
package-lock.json
src/dispatcher/phase-model.ts
src/dispatcher/task-context.ts
tests/e2e/prompt-loader-composition.test.ts
```

`docs/superpowers/plans/2026-10-17-dsh-swarm-gate-risk-remediation.md` 保持未跟踪、未暂存；外层两份计划也不属于本提交。

复审状态按任务分别记录：Task 5 曾纳入整分支复审；Task 6–8 已完成补充交叉复审；Task 10 的源码、生成文件、测试和两份计划已完成独立复审。Task 10 串行全量集成结果见下文。以上不等于对整个插件设计与 DSH 运行态作完整认证。

## Task 5：DT 直接 D 父卡 gate 状态摘要

### 修复范围

- `src/dispatcher/task-context.ts` 仅为 DT 上下文挑选同链、直接 D(execute) 父卡的 system `task/gate-passed`、`task/gate-failed`、`task/gate-skipped` 事件；每个父卡仅输出 seq 最新的一条，resume 与首次上下文都覆盖。
- 摘要每个父卡一行，包含事件类型、seq、状态；无事件明确 `unverified`。不读出或序列化 event payload，不注入 detail、reason、output tail、command 或原始命令输出。
- 提示说明 passed 是 system gate 执行 D 声明命令并接受结果；skipped/缺失为 unverified；failed 可能来自 preflight 或命令失败，不能推断已执行。DT 继续独立审查范围，禁止重跑任意 D 命令或绕过只读 ToolGuard。
- 未新增工具/API、依赖或权限；E2 `danger-full-access` 保持不变。全量测试留给控制器。
- Task 5 由子代理 `01a14ad5-964c-7fd1-84e5-913dfc9bad2b` 实施；后续整分支独立审查覆盖 Task 5，并发现本审计前述目标仓库权威缺口。Task 6 修复后的独立复审已由本轮 Task 6–8 交叉审查完成；未发现实现缺口。DSH profile/live ShellExecutor 仍未验收。

### TDD 与验证记录

| 检查 | 命令 | 原始结果 / 退出码 |
|---|---|---|
| RED（首次实现前） | `rtk env DSH_HOME=/private/tmp/dsh-swarm-task5-red-20261018 npm test -- tests/dispatcher/task-context.test.ts` | exit 1；14 tests 中新增 4 项失败、原有 10 项通过，失败原因是上下文尚无 gate 摘要 |
| Focused GREEN | `rtk env DSH_HOME=/private/tmp/dsh-swarm-task5-verify-20261018 npm test -- tests/dispatcher/task-context.test.ts` | exit 0；1 file、15/15 tests 通过 |
| Typecheck | `rtk npm run typecheck` | exit 0；输出 `> tsc -p tsconfig.json --noEmit` |
| Build 与生成文件审查 | `rtk npm run build` | exit 0；输出 `> tsc -p tsconfig.build.json && npm run build:client`、`> node scripts/build-client.mjs`、`build:client -> /Users/jc/Documents/awsome-dsh-plugins/.worktrees/dsh-swarm-refact-dispatcher/lib/client.js (160703 bytes)`；已核对 `lib/dispatcher/task-context.js` 仅含对应源文件生成改动 |

### Task 5 原始验证输出

Focused GREEN（exit 0）：

```text
> @joekytc/dsh-swarm@0.5.2 test
> vitest run tests/dispatcher/task-context.test.ts

 RUN  v3.2.7 /Users/jc/Documents/awsome-dsh-plugins/.worktrees/dsh-swarm-refact-dispatcher

 ✓ tests/dispatcher/task-context.test.ts (15 tests) 247ms

 Test Files  1 passed (1)
      Tests  15 passed (15)
```

Typecheck（exit 0）：

```text
> tsc -p tsconfig.json --noEmit
```

Build（exit 0）：

```text
> tsc -p tsconfig.build.json && npm run build:client
> node scripts/build-client.mjs
build:client -> /Users/jc/Documents/awsome-dsh-plugins/.worktrees/dsh-swarm-refact-dispatcher/lib/client.js (160703 bytes)
```

本轮回归覆盖：双 D 父卡分别只显示各自最新事件；不显示旧事件；排除非 system、非直接父卡及跨链事件；缺失/跳过标为 unverified；detail/reason/output tail/raw command output 不泄露；resume context 同样注入；非 DT context 不注入。

### Task 5 提交边界

仅提交 Task 5 所属 source、test、生成 `lib/dispatcher/task-context.js` 与本审计清单。两份外层 `docs/superpowers/plans/` 文件在外层工作区原地更新，保持未暂存、未提交，不计入嵌套仓库提交。

提交前以 `rtk git diff --cached --name-only` 核验，staged path 恰为：

```text
docs/issue-checklist/dsh-swarm-gate-risk-remediation-2026-10-17.md
lib/dispatcher/task-context.js
src/dispatcher/task-context.ts
tests/dispatcher/task-context.test.ts
```

最终 Task 5 commit ID 在完成报告中给出。

## Task 6：目标仓库授权来源 fail-closed

### 修复结论

- 已批准 SpecCard 的唯一 `file-prefetch` 附件是仓库目标唯一权威。必须存在已批准且绑定当前链的 SpecCard、唯一绝对附件 ref、以及唯一绝对 `TARGET_REPO` marker；附件和正文路径均真实路径规范化后必须相同，D 派发授权会同时 canonicalize workspace 与 target。
- 解析器不检查附件目录是否已存在：greenfield 附件由 `/openspec` 从 `manifest.repo.localPath` 写入，D 可在目录尚不存在时启动并先创建目录。Git common-dir/存在性留在仓库初始化后的 gate/merge 环节检查。
- 无可信来源时，AgentRunner 在 D session、越界授权询问、setup/凭据注入前给出 comment 并 block。D gate 记 gate-failed、ShellExecutor 调用为 0；DT replay 不调用执行器且留下目标拒绝原因；merge 返回 failed。已批准 SpecCard 的附件不能原地编辑/添加，链投影仍绑定首张 SpecCard；缺失或歧义附件必须提示用户通过新的 `/openspec` 重建链，并在批准前提供唯一有效的 file-prefetch 目标。
- D 返工只复制唯一完整 `TARGET_REPO` 行，保留含空格路径；不会从附件替缺失正文 marker。`TARGET_BRANCH` 仍按安全单 token 解析。目标路径不可信时不提供猜测或附件 fallback。
- `danger-full-access` 和有效目标位于会话 workspace 外时的用户授权询问均保留。此授权仍不构成文件系统沙箱。

### TDD、定向验证与构建

| 阶段 | 命令 | 原始结果 / 退出码 |
|---|---|---|
| RED：正文路径不再是权威 | `rtk env DSH_HOME=/private/tmp/dsh-swarm-task6-red-20261018 npm test -- tests/dispatcher/target-repo.test.ts` | 10 failed、1 passed；旧实现仍优先返回正文仓库；exit 1 |
| RED：greenfield 目标目录允许尚不存在 | `rtk env DSH_HOME=/private/tmp/dsh-swarm-task6-greenfield-red-20261018 npm test -- tests/dispatcher/target-repo.test.ts` | 1 failed、11 passed；旧存在性检查拒绝附件路径；exit 1 |
| RED：返工保留含空格路径 | `rtk env DSH_HOME=/private/tmp/dsh-swarm-task6-rework-red-20261018b npm test -- tests/domain/kanban-service.test.ts -t "copies only truthful execution environment"` | 1 failed、74 skipped；旧 `\\S+` 截断为 `/approved/workspace`；exit 1 |
| RED：修复授权后重新派发 | `rtk env DSH_HOME=/private/tmp/dsh-swarm-task6-reapprove-red-20261018 npm test -- tests/dispatcher/agent-runner.test.ts -t "creates a fresh D session after the target is approved"` | 1 failed、70 skipped；旧逻辑在 pre-session block 后误走 resume；exit 1 |
| GREEN：resolver / DT replay / merge | `rtk env DSH_HOME=/private/tmp/dsh-swarm-task6-core-green-20261018 npm test -- tests/dispatcher/target-repo.test.ts tests/services/evidence-check-hook.test.ts tests/dispatcher/merge-gate.test.ts` | 3 files passed、36/36；exit 0 |
| GREEN：provider gate / 实际第二仓库攻击 | `rtk env DSH_HOME=/private/tmp/dsh-swarm-task6-provider-final-isolated-20261018 npm test -- tests/services/kanban-provider.test.ts` | `Test Files 1 passed (1)`、`Tests 39 passed (39)`；exit 0。D 正文与 worktree 同指第二真实 Git 仓库时 ShellExecutor 调用数为 0 |
| GREEN：D runner 错仓与 greenfield 启动 | `rtk env DSH_HOME=/private/tmp/dsh-swarm-task6-runner-final-20261018 npm test -- tests/dispatcher/agent-runner.test.ts -t "rejects a second existing Git repo|starts from an approved greenfield path|creates a fresh D session after the target is approved"` | `Tests 3 passed | 68 skipped (71)`；exit 0。错仓在 session setup 前 block；批准且尚不存在的 greenfield 路径允许 create D session |
| GREEN：D 返工 marker | `rtk env DSH_HOME=/private/tmp/dsh-swarm-task6-rework-final-20261018 npm test -- tests/domain/kanban-service.test.ts -t "copies only truthful execution environment"` | `Tests 1 passed | 74 skipped (75)`；exit 0 |
| GREEN：修复/重新批准后 fresh D session | `rtk env DSH_HOME=/private/tmp/dsh-swarm-task6-reapprove-persist-green-20261018b npm test -- tests/dispatcher/agent-runner.test.ts -t "creates a fresh D session after the target is approved"` | 1 passed、70 skipped；exit 0；第二次 dispatch 使用新建 AgentRunner，验证依赖持久事件而非实例内记忆 |
| Prompt composition | `rtk env DSH_HOME=/private/tmp/dsh-swarm-task6-prompt-final-20261018 npm test -- tests/e2e/prompt-loader-composition.test.ts` | `Test Files 1 passed (1)`、`Tests 1 passed (1)`；exit 0 |
| Typecheck | `rtk npm run typecheck` | 输出 `> tsc -p tsconfig.json --noEmit`；exit 0 |
| Build | `rtk npm run build` | 输出 `> tsc -p tsconfig.build.json && npm run build:client`、`> node scripts/build-client.mjs`、`build:client -> /Users/jc/Documents/awsome-dsh-plugins/.worktrees/dsh-swarm-refact-dispatcher/lib/client.js (160703 bytes)`；exit 0 |
| whitespace check | `rtk git diff --check` | 无输出；exit 0 |

Task 6 初始实现经独立整分支审查，发现本节记录的 symlink 授权 P1；后续已修复并补充定向测试。历史定向回归 80 项不替代本轮验证。Task 6–8 后续改动已由独立 reviewer 交叉核对设计、源码与测试，没有未解决的代码/设计缺口；完整测试包与运行态结果仍按下文分别报告。

### P1 复审补充：符号链接越界

- 独立整分支复审发现 workspace 内 symlink 指向外部 Git 仓库时，词法前缀判断会漏掉越界授权询问。
- 修复后，已有路径均通过 `realpath`；greenfield 缺失后缀由最近可解析祖先的 realpath 拼回。workspace 和 target 同时 canonicalize；无法解析的符号链接或 realpath 错误在 session/setup 前 block。越界授权问答与阻塞说明均显示 canonical target。
- 回归覆盖：workspace 内 symlink 指向外部目录；批准附件 symlink 返回 realpath；外部 alias 下的 greenfield 仍判越界；workspace symlink canonicalization；dangling symlink 与 loop fail-closed；workspace 内不存在的 greenfield 判 inside；workspace 外不存在的 greenfield 在 D session 前请求授权并显示 canonical target。
- 凭据边界：AgentRunner 回归断言拒绝授权后 `agents.create` 未调用；源码中 setup callback 与 `injectGitCredentials` 仅在 session create 之后执行，因此该断言证明凭据注入未启动，不增加额外测试 seam。
- Merge branch guard：非法 branch metadata 用例传入有效 `approvedRepo`，避免先在 target-repo 授权处退出；该断言现在覆盖 branch validation。
- 错误恢复：批准卡附件缺失或歧义时，不能提示“修复并重新批准此卡”。卡片编辑/加附件只允许 draft，链投影绑定首张 SpecCard；必须让用户通过新的 `/openspec` 重建链，并在批准前配置一个有效的仓库附件。greenfield 在 D session setup 时可能还没有 HTTP `origin`，PAT 注入因此可能跳过；当前 feature push 可选，尚无证据证明这阻断预期流程。本项只记录限制，不扩大凭据处理。
- 本轮对复审发现的 P1 作了针对性修复与控制器验证；此 follow-up 没有新的独立子代理复审，本清单不把自审称为独立复审。

### 2026-10-18 follow-up 验证

| 检查 | 命令 | 原始结果 / 退出码 |
|---|---|---|
| RED：路径前缀绕过 | `rtk env DSH_HOME=/private/tmp/dsh-swarm-task6-symlink-red-20261018 npm test -- tests/dispatcher/target-repo.test.ts tests/dispatcher/agent-runner.test.ts -t 'isPathInside resolves|contains missing greenfield|fails closed when realpath|approved symlink'` | `target-repo.test.ts` 3 failed、13 skipped；旧词法 containment 把 workspace 内外部 symlink、外部 alias greenfield、loop 都判 inside；AgentRunner 标题未匹配过滤器而未运行；exit 1 |
| RED：D 授权问答 | `rtk env DSH_HOME=/private/tmp/dsh-swarm-task6-symlink-runner-red-20261018 npm test -- tests/dispatcher/agent-runner.test.ts -t 'asks permission for an in-workspace symlink'` | 1 failed、71 skipped；旧逻辑没有弹出权限问题；exit 1 |
| 外部 greenfield 边界 | `rtk env DSH_HOME=/private/tmp/dsh-swarm-task6-greenfield-outside-20261018b npm test -- tests/dispatcher/agent-runner.test.ts -t 'non-existent external greenfield target'` | 1 passed、72 skipped；canonical 最近祖先 + 缺失后缀出现在权限问题中，拒绝后 `agents.create` 未调用；exit 0 |
| 定向回归 | `rtk env DSH_HOME=/private/tmp/dsh-swarm-task6-final-focused-20261018c npm test -- tests/dispatcher/target-repo.test.ts tests/dispatcher/agent-runner.test.ts tests/dispatcher/merge-gate.test.ts tests/services/kanban-provider.test.ts tests/services/evidence-replay.test.ts tests/services/evidence-check-hook.test.ts tests/domain/kanban-service.test.ts tests/domain/kanban-service-gates.test.ts --reporter=dot` | 8 files passed、280/280 tests；exit 0 |
| Typecheck | `rtk npm run typecheck` | 输出 `> tsc -p tsconfig.json --noEmit`；exit 0 |
| Build 与生成文件 | `rtk npm run build` | 输出 `> tsc -p tsconfig.build.json && npm run build:client`、`> node scripts/build-client.mjs`、`build:client -> /Users/jc/Documents/awsome-dsh-plugins/.worktrees/dsh-swarm-refact-dispatcher/lib/client.js (160703 bytes)`；exit 0 |
| Diff whitespace | `rtk git diff --check` | 无输出；exit 0 |

本次没有运行完整测试套件；按请求留给控制器。上表的定向验证不代表 DSH profile/live ShellExecutor 验收。

首轮 8 文件回归有 1 项 merge 期望值仍使用 macOS `/var` 词法路径；改为 `realpathSync(repo)` 后最终 280/280 通过。外部 greenfield 测试首轮也因 `/private/var` 含 `/var` 子串导致否定断言过宽；改为精确匹配问答目标字段后 1/1 通过。两次均为测试断言修正，最终实现验证使用上表命令。

Task 6 commit ID 在最终交付报告中给出。两份外层计划文档只在外层工作区原地更新，保持未暂存、未提交。

### Task 7：signal verdict 优先级修复（2026-10-18）

- **发现**：独立整分支审查指出 `classifyRunVerdict` 只在 `exitCode === null` 时检查 signal；`exitCode=0 + signal=SIGTERM + 干净输出` 会被判 pass，与计划和时序图的“任何非空 signal 都失败”规则冲突。
- **修复**：保留超时最高优先级；随后任何非空 signal 立即判 fail；只有无 signal 且退出码为 null 才判 env；之后处理非零退出码，最后由 exit 0 输出标记补充判定。新增 exit 0 + SIGTERM 回归测试。已有 timeout + signal 用例继续断言 env。
- **改动范围**：`src/domain/run-verdict.ts`、`tests/domain/run-verdict.test.ts`、生成的 `lib/domain/run-verdict.js`、本清单。构建额外触及的 `lib/domain/run-verdict.d.ts` 已恢复；无其余生成文件改动。
- **独立复审状态**：Task 7 由子代理 Zeno（`01a14b14-be66-79e0-9d94-9a80267b96d5`）实施并自验；后续独立 reviewer 已与 Task 6、8 一并交叉核对判定规则、源码和测试，未发现实现缺口。该结论不代表整插件运行态验收。

| 阶段 | 命令 | 原始结果 / 退出码 |
|---|---|---|
| RED | `rtk env DSH_HOME=/private/tmp/dsh-swarm-task7-red-20261018 npm test -- tests/domain/run-verdict.test.ts` | 新增用例收到 `pass` 而预期 `fail`；24 passed、1 failed；exit 1 |
| GREEN | `rtk env DSH_HOME=/private/tmp/dsh-swarm-task7-green-20261018 npm test -- tests/domain/run-verdict.test.ts` | 1 file、25/25 tests passed；exit 0 |
| Typecheck | `rtk npm run typecheck` | `> tsc -p tsconfig.json --noEmit`；exit 0 |
| Build | `rtk npm run build` | `> tsc -p tsconfig.build.json && npm run build:client`；`> node scripts/build-client.mjs`；生成 `lib/client.js (160703 bytes)`；exit 0 |
| Diff whitespace | `rtk git diff --check` | 无输出；exit 0 |

#### Task 7 RED 原始输出

```text
> @joekytc/dsh-swarm@0.5.2 test
> vitest run tests/domain/run-verdict.test.ts

 RUN  v3.2.7 /Users/jc/Documents/awsome-dsh-plugins/.worktrees/dsh-swarm-refact-dispatcher

 ❯ tests/domain/run-verdict.test.ts (25 tests | 1 failed) 13ms
   × classifyRunVerdict（判据矩阵） > exitCode=0 + signal=SIGTERM 且非超时 → fail 6ms
     → expected 'pass' to be 'fail' // Object.is equality

 FAIL  tests/domain/run-verdict.test.ts > classifyRunVerdict（判据矩阵） > exitCode=0 + signal=SIGTERM 且非超时 → fail
AssertionError: expected 'pass' to be 'fail' // Object.is equality

Expected: "fail"
Received: "pass"

 ❯ tests/domain/run-verdict.test.ts:56:20

 Test Files  1 failed (1)
      Tests  1 failed | 24 passed (25)
   Start at  02:17:31
   Duration  327ms (transform 48ms, setup 0ms, collect 44ms, tests 13ms, environment 0ms, prepare 62ms)

exit_code=1
```

#### Task 7 GREEN、Typecheck、Build 原始输出

```text
> @joekytc/dsh-swarm@0.5.2 test
> vitest run tests/domain/run-verdict.test.ts

 RUN  v3.2.7 /Users/jc/Documents/awsome-dsh-plugins/.worktrees/dsh-swarm-refact-dispatcher

 ✓ tests/domain/run-verdict.test.ts (25 tests) 7ms

 Test Files  1 passed (1)
      Tests  25 passed (25)
   Start at  02:17:46
   Duration  305ms (transform 48ms, setup 0ms, collect 41ms, tests 7ms, environment 0ms, prepare 60ms)

exit_code=0
```

```text
> tsc -p tsconfig.json --noEmit
exit_code=0
```

```text
> tsc -p tsconfig.build.json && npm run build:client
> node scripts/build-client.mjs
build:client -> /Users/jc/Documents/awsome-dsh-plugins/.worktrees/dsh-swarm-refact-dispatcher/lib/client.js (160703 bytes)
exit_code=0
```

未运行全量测试（由控制器负责）；本次没有 DSH profile / live ShellExecutor 运行态验收。Task 7 实现提交：`62b54f08ea9cfb48bcd8f83296b24d1073684da7`（`fix(gates): fail on any non-empty signal`）。

## Task 8 — replay、提示语与 D 授权 fixture 对齐

- Replay 现在只在无 signal、exitCode 非 null 且与声明相等时返回 `matches`。非超时 signal（包括 `exitCode=0`）不能得到 `matches`；若同时超时，timeout 优先并归环境类。无 signal 时相等的非零退出码仍可 `matches`，因为这是证据对比，不是 gate pass/fail。注释已明确 `command not found` 的非零结果不是环境类。
- D/DT 提示和中英文 README 统一为：超时优先归环境类；否则任何非空 signal 都失败，不论 exitCode；仅 null exit 且无 signal 属环境类；ShellExecutor 基础设施缺失/拒绝仍属环境类；command-not-found 非零退出属于真实失败结果。只有 system `task/gate-passed` 证明系统执行了 D 声明命令并接受结果；skipped/无事件为 unverified，failed 不单独证明执行。DT 仍只读，不重跑任意 D 命令。
- README 不再承诺声明命令无条件运行；目标仓库唯一授权来自同链已批准 SpecCard 的唯一 `file-prefetch` 附件，D 正文必须含规范化后匹配的唯一绝对 `TARGET_REPO` 标记。
- full-chain 与 clean-fs D fixture 明确断言 SpecCard 已批准、恰有一个匹配仓库附件，且 D task body 保留匹配标记。

### Task 8 RED / GREEN 与验证

```text
$ rtk npm test -- tests/services/evidence-replay.test.ts -t 'signal termination never matches'
Tests  1 failed | 23 skipped (24)
AssertionError: expected 'matches' to be 'differs'
exit_code=1
```

```text
$ rtk npm test -- tests/services/evidence-replay.test.ts
Tests  24 passed (24)
exit_code=0
```

```text
$ rtk env DSH_HOME=/private/tmp/dsh-swarm-task8-focused npm test -- tests/services/evidence-replay.test.ts tests/dispatcher/v-orchestrator.test.ts tests/dispatcher/task-context.test.ts tests/e2e/full-chain.test.ts tests/roles/clean-fs-tools.test.ts
Test Files  5 passed (5)
Tests  118 passed (118)
exit_code=0
```

```text
$ rtk npm run typecheck
> tsc -p tsconfig.json --noEmit
exit_code=0
```

```text
$ rtk npm run build
> tsc -p tsconfig.build.json && npm run build:client
> node scripts/build-client.mjs
build:client -> lib/client.js (160703 bytes)
exit_code=0
```

```text
$ rtk git diff --check
(no output)
exit_code=0
```

Task 8 实施由子代理 Hubble（`01a14b1f-b021-7882-937c-61b92dd6aba8`）完成；后续独立 reviewer 已与 Task 6、7 一并复核 replay 判据、提示语、fixture 与测试。唯一发现是本段 signal/timeout 表述不够精确，现已修正；没有待修复的代码或设计缺口。

Task 8 当时未运行全量测试；当时并行 full-suite 日志为 1757 项中 12 项失败，包含已知基线失败、过期 prompt assertions、fixture 授权缺失和并行超时。该历史结果已由 Task 10 的最终串行全量复跑补充，不应再作为当前最终结果引用。Task 8 定向测试通过；未执行 DSH profile/live ShellExecutor 验收。`danger-full-access` 保持原设置，目标仓库绑定不构成沙箱隔离。

## Task 9 — PAT 注入限定在目标 Git 根

- **风险与修复：** `git -C <nested-dir> remote get-url origin` 会继承父仓库 remote；若随后执行 `config --local`，PAT 会写入父仓库。`injectGitCredentials` 现在先 `realpath` 目标，再读取 `git rev-parse --show-toplevel` 并规范化 Git 根；两者不相等、目标缺失/无法解析或不是 Git 仓库时返回 `{ok:false, detail}`，不会查询 origin 或写 config。通过校验后，origin 查询和配置写入都只使用 canonical 目标路径。
- **回归测试：** 新增真实临时父仓库、HTTP origin 和嵌套目录；父仓库预置另一条凭据配置。断言嵌套目标跳过注入、已有配置保留、父仓库没有目标 origin 的 extraheader，也没有 dummy PAT。原有 Git 根注入用例保留。
- **RED：** `rtk npm test -- tests/dispatcher/git-credentials.test.ts -t 'does not write credentials to a parent repository when the target is nested'`；新增用例失败：`expected true to be false`，收到 `true`；1 failed、7 skipped；exit 1。
- **历史 GREEN（commit `4364590`）：** 当时的 `tests/dispatcher/git-credentials.test.ts` 为 1 file、8/8 passed、exit 0；仅代表该提交的文件版本。
- **Typecheck：** `rtk npm run typecheck`；输出 `> tsc -p tsconfig.json --noEmit`；exit 0。
- **Build：** `rtk npm run build`；输出 `> tsc -p tsconfig.build.json && npm run build:client`、`> node scripts/build-client.mjs`，生成 `lib/client.js (160703 bytes)`；exit 0。生成文件仅更新 `lib/dispatcher/git-credentials.js`，无 `.d.ts` 改动。
- **保留边界：** session setup 时 greenfield 仓库可能尚无 HTTP `origin`，因此 PAT 注入仍会跳过；feature push 可选。本次不扩大凭据生命周期，也不在 D 执行后重试注入。
- **当前复核与验证：** Task 9 的 nested-root / linked-worktree 扩展曾由独立 reviewer 复核，无 actionable finding。控制器当前运行 `rtk proxy env DSH_HOME=/private/tmp/dsh-swarm-task9-controller-20261019 npm test -- tests/dispatcher/git-credentials.test.ts --reporter=dot`：`Test Files 1 passed (1)`、`Tests 9 passed (9)`；exit 0。Task 10 独立复审状态另见 Task 10。

## Task 10 — E7 已脏跟踪文件的净变化证据

- **风险：** 旧实现只比较 `git status --porcelain --untracked-files=no` 行。若跟踪文件在命令前已是 ` M`，命令再次改写内容后状态行不变，证据漏报。
- **决策：** 执行前后比较有界 tracked porcelain 状态、由状态路径筛选的 `git ls-files --stage -z` index 元数据、`git diff-files --raw -z` 工作树 mode/type 元数据，以及已脏 tracked 路径内容 hash。index 查询用 literal pathspec，仅查 status 派生路径；index 与 hash 均按 argv 字节和保守输出预算分批，每次调用不超过 64 KiB。hash 路径逐个作为 argv 传递，换行/回车不会混淆。变化只输出控制字符安全转义后的路径；不记录文件内容，untracked 忽略，快照失败/超限 fail-open 且不改变 gate verdict。index 查询不依赖 `HEAD`。
- **回归：** 覆盖已脏文件内容再次变化（porcelain 不变）、chmod/mode 元数据变化（porcelain 不变）、tracked 普通文件替换为 symlink 的 type 变化、换行/回车文件名与普通 tracked 文件同时变化且路径安全显示、不泄露内容、untracked build product 排除。另有真实 `checkout --orphan` 无 `HEAD` gate 测试：确认当前 gate 在 `gitCurrentBranch()` 的 `git rev-parse --abbrev-ref HEAD` 阶段先 skip、不调用 ShellExecutor；因此不声称 E7 snapshot 在无 HEAD gate 流程可达。snapshot 本身的 index 读取改用 `git ls-files --stage -z`，不引用 HEAD。
- **RED：** `rtk proxy env DSH_HOME=/private/tmp/dsh-swarm-e7-red-20261019 npm test -- tests/services/kanban-provider.test.ts -t 'already dirty before the gate' --reporter=dot`；1 failed、39 skipped，因 detail 缺少工作区告警；exit 1。
- **此前验证（第一版修复）：** E7 focused 3 passed/37 skipped、provider 40/40、typecheck/build 均 exit 0；这些结果早于本轮独立复审修正，不能替代下方最终验证。
- **最终 E7 定向验证（2026-10-19）：** `rtk proxy env DSH_HOME=/private/tmp/dsh-swarm-e7-type-focused-20261019 npm test -- tests/services/kanban-provider.test.ts -t 'E7|untracked build products|HEAD is unborn' --reporter=dot`：`Test Files 1 passed (1)`、`Tests 7 passed | 37 skipped (44)`；exit 0。新增 symlink 类型回归 included。
- **provider + credentials：** `rtk proxy env DSH_HOME=/private/tmp/dsh-swarm-e7-final-controller-current-20261019 npm test -- tests/services/kanban-provider.test.ts tests/dispatcher/git-credentials.test.ts --reporter=dot`：`Test Files 2 passed (2)`、`Tests 53 passed (53)`；exit 0。另单独跑当前 `tests/dispatcher/git-credentials.test.ts` 为 1 file、9/9 passed、exit 0。
- **Typecheck：** 最终代码 `rtk proxy npm run typecheck`；无诊断输出；exit 0。
- **Build：** 最终代码 `rtk proxy npm run build`；`build:client -> lib/client.js (160703 bytes)`；exit 0，生成的 `lib/services/kanban-provider.js` 已更新。
- **Diff check：** `rtk proxy git diff --check`；无输出；exit 0。
- **最终全量串行测试（2026-10-19）：** `rtk proxy env DSH_HOME=/private/tmp/dsh-swarm-risk-remediation-20261019-delivery npm test -- --maxWorkers=1`（原始日志：`/private/tmp/dsh-swarm-risk-remediation-20261019-delivery.log`）；`Test Files 1 failed | 106 passed (107)`，`Tests 2 failed | 1763 passed (1765)`，exit 1。仅失败为 `tests/preset-installer.test.ts > installRolePresets（双路安装） > 有 agentPresets 服务：对服务逐个 register（不假阳性）` 与 `... > agentPresets 服务延迟就绪：轮询等到后照常注册`，两项均为 `TypeError: ctx.effect is not a function`（`src/roles/runtime-lifecycle.ts:44`）。和此前 serial 结果是同两项失败；其余 106 个测试文件通过。
- **运行态验收：** 未重启 DSH profile，未做 live ShellExecutor 验收。
- **独立复审：** 子代理先后独立检查 E7 实现和计划，发现已脏文件 mode/type 漏报、旧 status-only 文档、特殊路径/HEAD 边界及清单陈旧记录；均已修复并由后续独立复审确认。最新复审确认 E7 源码、生成文件、测试和两份计划对齐；Task 6–8 也完成独立交叉复审。此处控制器只负责核实测试输出、更新清单与最终差异检查，不把自查算作独立审查。
- **本轮新增复审修正：** index 查询只用 tracked status 派生路径，启用 `--literal-pathspecs`，按 argv 字节和每路径至多三个 index stage 的保守输出预算分批；hash 调用也按输出预算分批，防止大仓库超过 maxBuffer 使 E7 静默失效。特殊路径使用 argv 传输并对显示控制字符转义。
