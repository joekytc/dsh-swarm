# V2 链路真实基线采集清单

> 日期：2026-11-25
> 状态：清单已定稿，**待执行**。本清单只采集、不改代码、不清理 legacy、不提交、不推送。
> 目的：在动 legacy 断代之前，先冻结一条可对照的 V2 真实链路。清理后所有差异必须能回答"是预期变化还是回归"。

## 0. 为什么需要这份基线

上一轮评估发现：现有 e2e 的"V2 全链"实际是 `executionContractVersion=null` 的 legacy 链（`tests/e2e/fake-agent-driver.ts` 的 CHECKLIST 不含 `executionContract`，`src/routes/prefix-router.ts:572` 走 legacy 建链），且 driver 直接调用 `service.createTask/completeTask`，绕过 V 编排、prompt 与预检。

因此不能用它作为"删 legacy 不影响 V2"的证据。基线必须来自**带 executionContract 的真实 V2 链**，并同时冻结模型输入（prompt/descriptor）与机械裁决（preflight/gate/checklist/publication）。

## 1. 基线对象（当前生产事实）

数据源：`~/.dsh/storages/kanban/events.jsonl`（2064 行 / 2.9MB，截至 seq 2206）+ `GET /kanban/board`。

| 链 | 用途 | 现状 | policy | 关键 seq |
|---|---|---|---|---|
| `ch_1_mwuiceks` | **主基线** | V2 + checklist v1；P done、PT done、W2 interrupted；链 blocked（`create-failed`） | 50 | created 1700、adopted 1702、P 卡 1713、P done 1984、PT 卡 1992、PT done 2079、W2 卡 2086、发布检查点 2106/2107/2108、W2 中断 2197、blocked 2203 |
| `ch_1_mwt23i2x` | **反例基线**（旧 policy） | V2 + checklist v1；P interrupted；链 executing | 10 | adopted 1353；P 卡与 5 次 interruption（3×tool-limit、2×closeout-missing） |

补充事实：

- 生产 Web profile：`~/.dsh/profiles/web/package.json` 的 `@joekytc/dsh-swarm` 为 `link:/Users/jc/Documents/awsome-dsh-plugins/dsh-swarm`，加载本仓库 `lib/`。
- 当前生效配置无 `contracts` 段，即 `v2Admission` 取默认 `closed`（`src/config.ts:125`）。**续跑现有 V2 链不需要改准入；新建 V2 链需要 `acceptance` 或 `open` 加批准收据。**
- 看板服务在线：`http://127.0.0.1:3080`，`GET /kanban/board` 返回 200。
- `ch_1_mwt23i2x` 当前有 active orchestration attempt（`runtime.currentByTarget` 中 p 阶段 `interruptionId=null`）。**采集前必须静默，不得带活动 attempt 做快照或升级。**

## 2. 前置检查（P0，全通过才允许采集）

| # | 检查项 | 命令 / 来源 | 通过标准 |
|---|---|---|---|
| P0-1 | 生产加载路径 | `cat ~/.dsh/profiles/web/package.json` | `link:` 指向本仓库 |
| P0-2 | src 与 lib 同源 | `git -C <repo> status --short`；`git rev-parse HEAD`；`node scripts/build-client.mjs` | 记录 HEAD（当前 `85b713b`）与未提交改动清单；build exit 0 |
| P0-3 | 看板服务在线 | `curl -s http://127.0.0.1:3080/kanban/board` | HTTP 200，`lastSeq` 可读 |
| P0-4 | 无活动 attempt | `GET /kanban/board` 的 `runtime.currentByTarget` + `runtime.attempts` | 目标链上无 `status=active/reserved`；否则等静默 |
| P0-5 | 配置快照 | `GET /kanban/config` | 记录 effective 全量；确认 `contracts` 缺省 |
| P0-6 | 模型配置 | `GET /kanban/config` 的 `roles.models` | 记录 provider/model/reasoningEffort/fallbacks；**不含 key** |
| P0-7 | 存储基线 | `wc -l ~/.dsh/storages/kanban/events.jsonl` | 记录行数、`lastSeq`、sha256 |
| P0-8 | OCR 三文件哈希 | `shasum -a 256 src/services/ocr-cli.ts lib/services/ocr-cli.js lib/services/ocr-cli.d.ts` | 与 PROGRESS.md 记录的基线一致 |
| P0-9 | 工作树保护 | `git status --short` | 当前 86 项（含本轮新增未跟踪文档/测试）；不提交、不推送、不回滚 |

## 3. 采集端点与工具

| 来源 | 用途 | 调用 |
|---|---|---|
| `GET /kanban/board` | 链/任务/规格卡/handoff/runtime/events 全量快照 | `curl -s http://127.0.0.1:3080/kanban/board > board-<seq>.json` |
| `GET /kanban/runtime-view?taskId=` | 单任务共享运行时视图 | `curl -s '.../kanban/runtime-view?taskId=<id>'` |
| `GET /kanban/runtime-statistics?chainId=` | 链级恢复统计 | `curl -s '.../kanban/runtime-statistics?chainId=<id>'` |
| `GET /kanban/events` | SSE 实时事件 | 仅在采集窗口订阅，不作为主证据 |
| 事件前缀切片 + 重放 | 历史阶段状态还原 | 复制 `events.jsonl` 前 N 行到临时目录，用 `FileEventStore` + `KanbanService.snapshot()` 重建 |
| `scripts/prompt-attention-report.mts` | 角色 prompt 指标与冻结基线对比 | `node scripts/prompt-attention-report.mts`（对比 `tests/fixtures/prompt-attention-baseline.json`） |
| `scripts/injection-cell-baseline.mts` | 注入层渲染哈希 | `node scripts/injection-cell-baseline.mts` |
| `buildContext()` / `buildV2VContext()` / `service.completionDescriptor()` | 历史阶段 prompt 与 descriptor 重放 | 待新增 capture 脚本调用（见 §9） |

**注意**：`POST /kanban/action type=continue` 需要浏览器 peer admission（`src/routes/kanban-http.ts:352-383`），curl 直调会被 503/403 拒绝。续跑必须走主会话的 `kanban_continue` 人工通道。

## 4. 采集时点矩阵

| 阶段 | 时点 | 必采 |
|---|---|---|
| 链路准入 | `runtime/adopted` 后 | chain/created payload、policy 全文+digest、capability 快照、checklist contract |
| P | 建卡前 / 首次 prompt / resume prompt / 完成前 / 完成后 | V prompt、P prompt、descriptor、preflight、handoff、checklist-validated、gate |
| PT（按需） | 同上 | 同上（PT 合同） |
| W2 | 同上 + 发布请求/写入/不确定/回执 | 同上 + publication checkpoint 三态、pagePath/contentDigest、页面 sha256 |
| D | 同上 + worktree anchor | 同上 + anchor（repoDir/worktreeDir/branch/baseSha/initial status sha）、checklist 勾选拒绝反例 |
| DT | 同上 | 同上 + review evidence 全字段、gate 结果 |
| W3 | 同上 + 发布回执 + 报告 | 同上 + W3 report 逐条对账 |
| 人工验收 / 合入 | `acceptance/*`、`chain/merge-confirmed`、`chain/completed` | 验收候选/确认/批次、合入确认、终态 |

**回溯可采**：P、PT、W2 已经发生，可直接用事件前缀重放采集，不必重跑。
**前向待采**：D、DT、W3、验收、合入需要先恢复 W2 并继续链路。

## 5. 字段清单（六组）

### A. 链与合同事实

- `chain/created.payload`：id/title/status/ownerSessionId/workspaceDir/checklistContractVersion/executionContractVersion/capabilities/createdAt。
- `runtime/adopted.payload.policySnapshot` 全字段 + `canonicalDigest(policy)`。
- `runtime/policy-upgraded`（若发生）：旧/新 policy digest、requestId、reason、expectedInterruptionId。
- `chain/executing`、`chain/blocked`、`chain/completed` 的 reason/payload。
- 规格卡：sections、attachments、targetBranch、tddPlan、approvedAt/By。

### B. 模型输入（最关键，清理前后必须逐字可比）

| 字段 | 来源 | 断言 |
|---|---|---|
| V prompt（每阶段） | `buildV2VContext({state@seq, chainId, phase, expect, parents, specCard, orch, ...})` | 含 `NEXT_TASK_ASSIGNEE/MODE`、`PARENT_DEPS`、阶段规则 |
| 角色 prompt（首卡） | `buildContext(configProvider, task, state@seq, false)` | V2 走 `renderRoleContract`，不出现 legacy delivery section |
| 角色 prompt（resume） | `buildContext(..., true)` | 含 shape-example、delivery-rules、角色稳定规则 |
| descriptor | `service.completionDescriptor(taskId, role, {boundTaskId})` | `contractReady=true`；`required/properties/deliveryRules/skeleton/systemFacts/preflight/readyToComplete` 全量 |
| 工具面 | `installRoleTools(...)` 的注册表 | 每角色实际可见工具名集合 |

断言方式：保存原文 + sha256；清理后重放同一 seq，逐字比对。差异必须分类为「预期变化」或「回归」。

### C. 模型输出

- 每任务 `runtime/tool-used` / `tool-result` / `tool-finalized` 次数与工具名分布（同参数计数单独统计）。
- `task/completed.payload`（handoff：summary/metadata/completedAt）按角色记录键集合。
- `runtime/completion-intent`、`runtime/finalization-pending`、`finalization-settled`。
- 失败输出：`completion-rejected` 的 errors 数组（path/expected/actual/fix/owner）。

### D. 机械裁决

- `preflightCompletion` 结果：`ok`、`errors[]`（分层：delivery-keys → checklist-contract → checklist-lifecycle → v2 descriptor）。
- `task/gate-passed` / `gate-failed` / `gate-skipped`，含 gate 名称、exit、证据。
- `task/checklist-validated`，含 validator(local/cli) 与 target 覆盖来源。
- `contract/publication-checkpoint` 四步：requested/written/uncertain/recorded；`result.complete`、path、sha256、contentDigest。
- `acceptance/*` 与 `review/*` 结论。

### E. 运行时

- `runtime/round-opened`、`attempt-reserved`、`attempt-started`、`attempt-ended`（outcome/failure code/category/detail）、`interrupted`（id/code/source/confidence/evidenceRefs）、`retry-scheduled`、`continue-requested`。
- `runtime/tool-used` 总次数与每轮预算使用；`closeout` 与 ordinary 分离计数。
- `computeRuntimeStatistics` 全指标（分类覆盖率、疑似误阻塞候选、同卡修正率、恢复启动率、评审失败率）。
- `buildRuntimeView` 全量（生命周期、stop reason、可执行动作）。

### F. 终态

- 链 `status`、`rootTaskId`、`specCardId`、`auditWarnings`。
- `board.lastSeq`、事件 seq 连续性（0→2206 无缺口）。
- 历史 `task/failed` 事件数量（当前 9 条，仅 legacy 链）。

## 6. 目录与命名

```
docs/baselines/2026-11-25-v2/
  README.md                       # 时间线 + 对照说明
  manifest.sha256                 # 全部产物哈希
  chain/
    chain.json                    # chain/created + capabilities + checklist contract
    policy.json                   # adopted policy + digest
    spec-card.json
  board/
    board-<seq>.json              # 每个采集时点
  events/
    full.jsonl                    # 全量快照
    prefix-<seq>.jsonl            # 用于重放的前缀切片
  prompts/
    v-<phase>-before.md
    <role>-first.md
    <role>-resume.md
  descriptors/
    <taskId>.json
  runtime/
    view-<taskId>.json
    stats-<chainId>.json
  handoffs/
    <taskId>.json
  publications/
    w2.json  w3.json
  negative/
    <case>.json
```

## 7. 脱敏规则

- 不复制 API key、token、cookie、私钥、`op_*` 凭据。
- `GET /kanban/config` 只保留白名单键：`wikiVault`（URL 可留）、`roles.models`（provider/model/effort）、`contracts`、`ui`。不保存任何 `headers`/`env`。
- sessionId / peerId / actor 保留（链路追踪需要），但文件头标注「内部标识，勿外发」。
- 事件 `evidenceRefs` 中的 `session:*` 只保留 seq，不展开会话正文。

## 8. 反例采集清单（清理前后必须同样成立）

| # | 场景 | 期望 |
|---|---|---|
| N1 | legacy 链（18 条）派发 | 不派发、不建卡；链仍可读 |
| N2 | 活动 attempt 时 policy upgrade | 拒绝，无 `runtime/policy-upgraded` 事件 |
| N3 | 缺字段的 `kanban_complete` | 预检一次返回全部层错误；不写 `task/completed` |
| N4 | attempt settled 后晚到 `agent/pre-step` | 幂等 no-op；不复活 attempt；`attempt-started` 不增加 |
| N5 | W2 `uncertain` 后重试只带原 notes | 凭 durable written receipt + 页面 sha256 恢复；`writes` 仍为 1 |
| N6 | `closeout-missing` 中断后 continue | 新 round；旧 attempt 不复活 |
| N7 | `bash` 连续 30 次 | 插件 runtime 不因 ordinary 杀任务 |
| N8 | 仅 `kanban_comment` 不 `complete` | 不产生 handoff、不推进链 |
| N9 | V 工具面 | 无 `kanban_complete/block/heartbeat` |
| N10 | 旧链 policy 10 | 升级前限制 10；升级后新 round=50，历史 round 不变 |

## 9. 待建采集脚本（不在本次执行范围）

`scripts/v2-baseline-capture.mts`，职责：

1. 读 `--events <path>`、`--chain <id>`、`--out <dir>`。
2. 按 §4 的 seq 生成前缀切片。
3. 对每个切片：`new FileEventStore(tmp)` + `KanbanService.snapshot()` 重建 state。
4. 调 `buildContext` / `buildV2VContext` / `completionDescriptor` 生成 prompt 与 descriptor。
5. 写 JSON/MD + sha256；生成 `manifest.sha256`。
6. 只读，不写生产存储，不发请求。

前置：`npm` 脚本入口、`tsx` 或 `node --experimental-strip-types` 可用性确认。

## 10. 合格判定 Gate

| Gate | 条件 |
|---|---|
| G1 | P0 九项全过；生产加载本仓库 `lib/` |
| G2 | 事件 seq 单调、无缺口；`lastSeq` 与 board 一致 |
| G3 | 每个成功阶段的 descriptor：`contractReady=true`、`preflight.ok=true`、`readyToComplete=true` |
| G4 | 角色 handoff 键齐全（P：artifacts_path/pt_decision/checklist_contract；PT/D/DT：见合同；W2/W3：publication） |
| G5 | `task/checklist-validated` 存在；D 未勾先交被拒的反例存在 |
| G6 | W2/W3 `publication-recorded` 存在；`result.complete=true`；page sha256 === contentDigest |
| G7 | 链终态 `completed`，或 `awaiting-merge-confirm` → `completed` |
| G8 | 无未解释 interruption；每个 interruption 都有 code/category/confidence |
| G9 | 前缀重放 state 与 board 快照 deep-equal（归一化后） |
| G10 | `prompt-attention-report` 指标与冻结基线一致，或差异已逐条分类 |

任一 Gate 失败：记录为基线缺陷，不进入清理。

## 11. 执行顺序

1. 静默：确认目标链无 active/reserved attempt；停掉自动派发窗口。
2. 快照 S0：board + events + config + OCR + git。
3. 回溯采集 P/PT/W2（seq 1700–2199），生成 prompt/descriptor/handoff/publication。
4. 恢复 W2：人工 `kanban_reopen_chain` → `kanban_continue`（带 `expectedInterruptionId=1467a3a2-93e6-4e5e-9d00-91cbc8eaaebf`）。
5. 前向采集 D/DT/W3，每阶段前后各一次快照。
6. 人工验收 / 合入，采终态。
7. 反例 N1–N10。
8. 生成 manifest，跑 G1–G10，冻结基线。

## 12. 风险与边界

- **不改代码**：本阶段只采集。不做阶段 A–F 清理。
- **不提交**：当前 86 项工作树改动（含本轮新增文档/测试）保持原样；基线产物是新文件，单独存放。
- **真实链可能失败**：失败也是基线（记录中断码、attempt、预算），不美化。
- **模型非确定性**：prompt 是确定的，模型输出不是；基线冻结 prompt 与机械裁决，不冻结模型措辞。
- **活跃 attempt**：有活动 attempt 时不做 upgrade/continue/快照切换，避免污染。

## 13. 交付物

- 本清单。
- `docs/baselines/2026-11-25-v2/` 全套产物 + `manifest.sha256`。
- 一份 Gate 判定报告（G1–G10 逐项通过/失败/未采集）。
- 一条结论：V2 真实链路是否闭环；未闭环的具体断点。

## 14. W0 补充：七角色提示词快照（2026-11-25 修订）

本清单同时作为 `IMPLEMENTATION.md` §10 的 W0 基线采集。额外必须采集：

| 项 | 内容 | Gate |
|---|---|---|
| 21 格快照 | 7 角色 × 3 场景的 `renderRoleContract` 输出 + sha256 | 与 `prompt-attention-baseline.json` 对照 |
| 真实 P 首卡 | `ch_1_mwuiceks` P 卡正文 + 渲染结果 | 单套 required、单组标题 |
| 真实 D 首卡 | 受控临时 V2 链生成 anchor 后重放；无法生成则标记"未采集"，**禁止假 anchor** | 单套 required、anchor 不重复 |
| 真实 W2 续跑 | 当前 interrupted 状态 + 真实 stop/checkpoint | 必须出现 `stop=closeout-missing`，不得为 `unknown` |
| 合同冲突检查 | body 与系统 `required` 是否一致 | 不一致即 W1 阻塞项 |

采集时仍遵守 §12：只读、不改代码、不提交。
