# DSH-Swarm 闸门风险修复审计清单

日期：2026-10-17
分支：`feat/refact-dispatcher`
范围：Tasks 1–3 已提交的实现修复；Task 4 在本嵌套仓库中的 README 中英文版、D/DT 提示、prompt composition 测试、lockfile、生成的 `lib/dispatcher` 文件及本清单。外层父仓库两份计划文档由单独工作项修改并单独核对，不属于本嵌套仓库提交范围。

## 审计结论

- 闸门执行路径、退出结果判定、同任务重复完成、DT 证据重放去重、清单语言识别及用户文档已逐项对照源码和现有测试。
- `danger-full-access` 是保留的运行策略。Git 仓库身份绑定和规范路径只约束目标仓库选择，不限制命令访问宿主文件或进程；这是明确保留的 E2 残余风险。
- 本轮没有做 DSH profile 重启后的真实 ShellExecutor 验收。源码、测试与构建结果不等于运行态验收。
- 两份外层实施计划已由单独的文档实施者编辑：§1–§8 标为历史设计，§9 标为当前模型；更新 E2、E4/E5/E6/E7、当前 `shell-runner` 组件名称、目标仓库绑定及 T6/T10/T14 测试迁移说明。它们在外层父仓库中仍是预先存在的未跟踪文件，修改后保持未提交；不纳入本嵌套仓库 Task 4 提交。

## 已处理风险（按优先级）

### P1：目标仓库和执行目录必须一致

- **风险**：D 闸或 DT 重放可能在声明目标仓库之外执行；路径解析差异也可能导致校验一个路径、执行另一个路径。
- **修复**：执行前比较目标仓库与 worktree 的 Git common-dir，拒绝不匹配或带首尾空格的路径，并把 realpath 规范路径用于执行。DT 重放也先做同一绑定；未绑定时不调用 ShellExecutor。
- **证据**：`src/services/worktree-binding.ts`、`src/services/kanban-provider.ts`；`tests/services/worktree-binding.test.ts`、`tests/services/kanban-provider.test.ts`、`tests/services/evidence-check-hook.test.ts`。
- **提交**：`3b059a1`（初始绑定）、`504f9b8`（重放绑定与规范路径修复）。

### P1：执行结果不能被输出文本伪装

- **风险**：测试命令可打印“command not found”或类似环境文字，掩盖真实非零退出；126/127 也可能被误放行。
- **修复口径**：超时优先归环境类；无退出码且无信号归环境类；无退出码但有信号归失败；每个非零退出码（含 126/127）归失败。只有退出码为 0 时，输出失败标记才作为补充失败依据。ShellExecutor 基础设施调用异常归环境类。输出文本不能改变非零退出结果。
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

- **已对齐**：门禁仅在 `gates.enabled=true` 时运行（默认 true）；关闭时 silent-skip 且不发事件。新 D 提示要求代码任务声明 runner，但旧 handoff schema/runtime 仍兼容缺失 runner；DT 缺失时回退 `vitest`。工作区 delta 使用 `git status --porcelain --untracked-files=no`，不含未跟踪文件。闸架构名为 `shell-runner / gate-evidence / evidence-replay`，`gate-runner` 已退役。README 同步列出同任务单飞、跨 task 并发和单次 DT 重放去重。
- **锁文件**：只补齐 package-lock 根 peer metadata 中的 `@deepseek-ai/dsh-shell`，未改依赖版本、未增依赖。
- **证据**：`src/config.ts`、`src/domain/gate-policy.ts`、`src/dispatcher/phase-model.ts`、`src/dispatcher/task-context.ts`、`src/services/kanban-provider.ts`；既有测试见 `tests/domain/gate-policy.test.ts`、`tests/services/kanban-provider.test.ts`、`tests/domain/review-evidence.test.ts`。
- **清理提交**：`06c190e` 移除误跟踪的内部 Task 报告；Task 4 提交记录本轮文档修订。

## 明确保留和未覆盖项

- **E2 残余风险**：`ShellExecutor` 使用 `danger-full-access`。`workspaceRoot` 不是沙箱边界；D 声明的命令仍能访问宿主文件和进程。仓库身份绑定不改变这一点。本轮没有降级策略，也没有声称已隔离执行。
- **运行态验收**：未重启现有 DSH profile，也未读取更新后持久化的 ShellExecutor 事件。因此没有真实 profile 通过证据。
- **闸结果可观测性（Task 5 已实现上下文摘要）**：`kanban_show` 仍只返回 task/handoff/comments，`kanban_chain` 仍只返回 handoffs/comments；`buildContext` 为 DT 加入只读摘要，每个直接同链 D(execute) 父卡仅显示最新一条 system `task/gate-*` 事件的类型、seq 和状态。`task/gate-passed` 表示 system gate 执行了 D 声明命令并接受结果；`task/gate-skipped` 或无事件为 unverified；`task/gate-failed` 可能是执行前置门或命令失败，不能单独证明命令执行。摘要不含事件 detail、reason、output tail、命令或原始输出。DT 仍须独立判断验证范围，保持只读，不得重跑任意 D 命令或绕过 ToolGuard。`src/domain/write-markers.ts` 的 `BASH_WRITE_RE` 仍包含 `make`，因此 DT 只读 guard 会拒绝 `make test`；本项不新增工具/API，也不改变权限。
- **外层计划文档状态**：`docs/superpowers/plans/dsh-swarm-language-agnostic-verification-plan-2026-10-16.md` 与 `docs/superpowers/plans/dsh-swarm-gate-sequence-diagram-2026-10-17.md` 已在外层工作区更新：§1–§8 为历史设计、§9 为当前模型；E2、E4/E5/E6/E7、shell-runner 组件名称、目标仓库绑定及 T6/T10/T14 迁移均已同步。父仓库状态为两份文件未跟踪，属于预先存在的外层文件；它们保持未提交，也不纳入本嵌套仓库提交。
- **全量集成验证**：Task 2 记录的全包结果为 1719/1726，7 个失败与基线相同；Task 3 的全包运行没有可恢复的最终摘要。本轮 Task 4 不运行全量套件。最终全量套件、集成 typecheck/build 和 whole-branch 独立复审证据均待控制器验证；这里不推断或填造结果。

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

最终全分支独立复审与全量集成结果仍待单独核验；本表只记录本轮定向验证，不替代未运行的全量套件或 whole-branch review。

## Task 5：DT 直接 D 父卡 gate 状态摘要

### 修复范围

- `src/dispatcher/task-context.ts` 仅为 DT 上下文挑选同链、直接 D(execute) 父卡的 system `task/gate-passed`、`task/gate-failed`、`task/gate-skipped` 事件；每个父卡仅输出 seq 最新的一条，resume 与首次上下文都覆盖。
- 摘要每个父卡一行，包含事件类型、seq、状态；无事件明确 `unverified`。不读出或序列化 event payload，不注入 detail、reason、output tail、command 或原始命令输出。
- 提示说明 passed 是 system gate 执行 D 声明命令并接受结果；skipped/缺失为 unverified；failed 可能来自 preflight 或命令失败，不能推断已执行。DT 继续独立审查范围，禁止重跑任意 D 命令或绕过只读 ToolGuard。
- 未新增工具/API、依赖或权限；E2 `danger-full-access` 保持不变。全量测试留给控制器。
- 本次会话未提供 `multi_agent_v1` 子代理派发工具；实现与 diff 复核由控制器完成，未将串行自审标称为独立子代理审查。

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
