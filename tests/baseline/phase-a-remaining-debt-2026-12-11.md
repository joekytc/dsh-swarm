# Phase A 测试债清理交接（2026-12-11）

## 状态结论

旧链测试债从基线 699 失败降至 412 失败，累计解决 287 项，全程新增失败为 0。
所有「统一 helper + 注入 active contract/index 即可安全迁移」的夹具已完成迁移并提交。
剩余 412 项按用户约束（「测试若只验证已废弃语义，应逐条确认后删除或重写」）不能批量 codemod，需逐条确认。

## 基线闸门

- 基线：`tests/baseline/legacy-debt-2026-12-10.json`（699 失败 identity，未改动）
- 闸门：`scripts/check-test-debt.mjs --json <out>`，按失败用例 identity 比较，检查报告完整性/计数一致性/新失败为零
- 末次全量结果：699 / 当前 412 / resolved 287 / new 0，exit 0

## 本阶段已提交迁移（16 提交）

- `29be3cf` 删除 legacy-only delivery source 用例
- `5104da5`–`8284593` dispatcher/route/service/domain/kanban gate 夹具迁 V2
- `398714f` route + service，`d8b254b` tools，`6e33a19` role + wiki
- `636edc9` dispatcher，`db25bf1` redteam role-boundary
- `0ba324d`–`073edfe` agent-runner（setupTask 默认 V2 + contract index 注入 + D 内联夹具）+ phase card opt-out
- `c9f5ce5` kbmode + completion-tool-gate 夹具迁 V2
- `43d9c5f` 本交接文档

关键 helper：`tests/helpers/v2-admission-fixture.ts`（`seedControlledV2Chain` / `seedV2TaskStateForDownstreamTest` / `createDownstreamFixtureTask`）。模式：裸 `createChain` → `seedControlledV2Chain`；V2 phase card 不裸 `createTask`，用 `seedV2TaskStateForDownstreamTest`；需 buildContext 的用例注入 `createContractExecutionFixture().index`（rebind `chain-1` 到目标链）+ snapshot spy。

## 剩余 412 失败分类（逐条确认后再动）

### A. 验证已废弃 legacy 语义（改 V2 会让被测语义消失，需确认删除 / 重写为 V2 语义）
- `kanban-provider.test.ts` 53：50 项 legacy gate hook（`allowLegacyChainCreationInTests` 裸链，断言 `task/gate-passed|failed`、legacy tdd plan gate）；换 V2 链会走 `completeTask` V2 分支、`gateV2Hook` 与 worktree 绑定，被测 legacy 门禁消失。另 3 项是产品行为漂移（review 变更检测 / rework lint scope / TDD-order 证据），非迁移。
- `v-orchestrator.test.ts` 48：45 项 `execution-contract-v2-required`（`freshChain()` 裸链，V2 下 phase card 建卡走 server-issued admission，与 legacy 编排断言冲突）；2 项 review target；1 项 phase 断言。
- `merge-gate-confirmed.test.ts` 18：裸链 fixture（v-orchestrator 亦经探针确认：改 V2 后 41 项转为 no capability snapshot、错误性质变但 identity 不变，非安全迁移），改 V2 后 D `completeTask` 需 active contract（实测 `D delivery invalid: active contract unavailable`，identity 不变无净收益，已回退）。
- `kanban-service-gates.test.ts` 17：15 项裸链 v2-required；2 项 V2 门禁断言。
- `main-session-tools.test.ts` 18 项 v2-required（夹具分散，无统一 helper）。
- `toolsets.test.ts` 6、`agent-runner.test.ts` 12、`im-delivery.test.ts` 6、`planning-tools.test.ts` 6：裸链或 v2-required，按用例逐一迁移。

### B. 业务断言漂移（产品行为已变，断言需按 V2 语义重写）
- `task-context.test.ts` 34：15 项 `ContractContextUnavailableError`（缺 adopted plan / review target）、10 项 `delivery-anchor-unavailable`（D prompt 缺 worktree anchor）、3 项 prompt 文本断言。
- `kanban-http.test.ts` 20：错误码从业务码变 v2-required（503 vs 200/409）、P/D delivery descriptor 校验。
- `kanban-service.test.ts` 50：23 项 P delivery 需 active contract、8 项 D delivery active contract、4 项 publication receipt；`createTestChain` 被 68 处调用，批量注入会牵连已通过用例，需逐条。
- `im-delivery.test.ts` 18：11 项 publication receipt invalid、6 项 v2-required。
- `prefix-router.test.ts` 14：错误码从 clarification/tdd-skip 变 v2-required。
- `planning-tools/checklist-identity/start-confirmation`、`checklist-validation-order`、`dt-recheck-production`、`contract-view`、`v2-role-prompt-dt-w3`：planning-branch-changed / contract 结构断言。

### C. 上下文注入差异（需补 review evidence / KB / delivery 前置）
- `agent-runner-kbmode.test.ts` 5、`runner-completion-tool-gate.test.ts` 3、`agent-runner.test.ts` 剩余 26 中部分：V2 contract 注入后 prompt 结构变化，或缺 review target / local KB 前置。

## 下一步建议

1. 按文件逐条跑单文件 identity 对照（`rtk proxy npx vitest run <file> --reporter=json --outputFile=...`，与 `/private/tmp/phasea-batch16-current.json` 比对 resolved/new）。
2. A 类：确认哪些是纯废弃语义（删除或标 todo），哪些仍需在 V2 语义下保留（用 `appendV2Policy` + `appendV2AdoptedPlan` + `adoptV2Runtime` 模式重写）。
3. B 类：按 V2 真实错误码/交付描述符重写断言，不放宽。
4. C 类：补 `reviewCompletionFixture` / local KB 前置 / delivery anchor 注入。
5. 每批跑 `node scripts/check-test-debt.mjs --json <out>` 全量闸门，确认 new=0 且总数不增长后再提交。

## 未跟踪文件（非本阶段，保持不动）

`.tmp-closeout-check.mjs`、`.tmp-run-verify.mjs`、`BLOCKED.md`、`PROGRESS.md`、`tests/helpers/v2-dispatch-fixture.ts`、`toolsets.ts`。
