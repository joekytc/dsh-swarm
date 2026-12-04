# PROGRESS

- 状态：P0–P4 已实施，P5 自动化验证完成；真实 DSH Web 链待人工验收。
- 分支：`main`；基线 HEAD：`85b713b`。
- 未提交改动全部保留：Windows OCR 三文件、checklist 标题覆盖、runner 完成工具硬闸，以及本轮 V2 合同/预算改动。

## 阶段记录

### P0 基线

- 生产 Web profile：`~/.dsh/profiles/web/package.json` 以 `link:` 指向本仓库；`~/.dsh/profiles/web/node_modules/@joekytc/dsh-swarm` 软链到 `/Users/jc/Documents/awsome-dsh-plugins/dsh-swarm`。生产加载的是本仓库 `lib/`，不是旧副本。
- 当前链：`ch_1_mwt23i2x`，V2 + checklist v1，P 卡 interrupted，最后中断为 `tool-limit`（`bash`）。
- 当前链 adopted/round policy：`maxCallsPerToolPerRound=10`；源码默认原为 20。
- OCR 基线 SHA-256：
  - `src/services/ocr-cli.ts`：`c6679d9b2caf74a04c0f660b7d0a1e8ab2914f35326208c27e4d0504df1ca538`
  - `lib/services/ocr-cli.js`：`6d9959b1afa1b89ebbf2469fcba19cc93797b6e26ae903354d9e037d214a7e59`
  - `lib/services/ocr-cli.d.ts`：`7b559f2699a4176e6f89bd275eb84e700325bd6066ec81db41a41b1698f68025`

### P1 预算分层与旧链 policy 升级

- 新增 runtime counter classes：`closeout`、`host-owned`；`kanban_complete` 使用 `closeout`。
- DSH 原生 `read/write/edit/bash/glob/grep/ls/find/subagent/...` 不再由插件 runtime 计普通预算。
- 默认 `maxCallsPerToolPerRound` 升为 50；插件同参数上限升为 50。
- `closeout` 独立计数，50 次上限；失败不消耗 ordinary。
- 新增 `runtime/policy-upgraded` 审计事件与人工入口：
  - 仅 `human`；
  - 绑定 `requestId`、`expectedPolicyDigest`、`reason`；存在当前中断时必须绑定 `expectedInterruptionId`；
  - 要求链已 adoption 且无 reserved/active attempt、无 prepared/queued/claimed launch；
  - 每链只允许一次，且只允许把 `maxCallsPerToolPerRound` 升到 50；追加事件，不改历史 round；新 round 使用新 policy。
- `POST /kanban/action { type: "upgrade-runtime-policy", ... }` 经浏览器人工准入。

### P2 descriptor、统一预检、continuation

- 新增只读 `kanban_completion_descriptor`（P/PT/D/DT/W 可见，V 不可见）。
- descriptor 返回：角色/phase/version/scenario、required、schema properties、delivery rules、可复制 skeleton、系统绑定、当前 checklist/publication 事实、`preflight.errors`、`readyToComplete`。
- 新增共享 `preflightCompletion`：按 delivery keys → checklist contract → checklist lifecycle → v2 descriptor 顺序一次返回全部结构化错误；不推进状态。
- P 预检额外复用 plan 语义、sourceRefs、trusted policy/planRef、风险声明、active plan 替换与 P 返工 PT 条件校验。
- `kanban_complete` 新增 `dryRun`；正式提交先走同一预检，失败记录一次 `completion-preflight-failed`（含全部 `errors`）后不进入完成写入。
- `kanban_complete.metadata` 在工具传输层保持开放对象，避免宿主 schema 只报第一个字段错误；严格性由 descriptor、共享预检和接收器共同保证。
- continuation 现在重放 `shape-example`、`delivery-rules`、P/PT/D/W2/W3 稳定规则；仍省略长上游/引用文本。

### P3 P 严格交付与 checklist 覆盖

- P 的 plan/risk/decision 仍由严格 closed schema 与共享接收器校验；descriptor skeleton 不再包含 `execution_plan.policyRef` 或 `pt_risk.planRef`，这些由系统绑定。
- 新增回归：同一次校验返回 bootstrap 非数组、六类风险缺失、lowRisk.reason 空、pt_decision.reason 空等全部错误。
- checklist target 覆盖保持“章节标题或 dsh-task 条目正文”统一来源；补 `story-1..7` 标题覆盖与混合覆盖/缺失回归，普通 prose 仍不算覆盖。

### P4 后续角色复用与工具收窄

- P/PT/D/DT/W 均暴露 descriptor，完成入口均先走共享预检。
- V 不再注册 `kanban_complete/kanban_block/kanban_heartbeat`；persona 注释同步。
- W3 不注册 `prefetch_*`；W2 保留。
- V2 链不注册 `tdd_bootstrap`；legacy 链保留。
- V2 remote W 改为 `contract_publish`（只传 content，page_path/kb_url/receipt 由发布服务返回）；`wiki_write` 仅 legacy 兼容。V2 local W 继续使用 `local_w_write`。
- `spec_card_edit/spec_card_approve` 未对外注册，仅 `spec_card_view` 可见。

## P5 验证证据

- 定向 Vitest（首轮）：22 个测试文件，623 tests 全部通过，exit 0。
  - 覆盖 runtime budget/projection/policy upgrade/resume、runtime tool policy/control、completion preflight、role contract、checklist lifecycle、kanban/wiki tools、toolsets、prompt matrix/resume/determinism、v2 role prompt D/DT/W3、agent runner、red-team role boundary、HTTP bridge。
- 定向 Vitest（复核后，36 文件）：834/836 通过；剩余 19 条均为 `v2-role-contract-dispatch` / `v2-role-prompt-dt-w3` 在与其他文件同进程时的跨文件污染，单独运行全部通过，且基线 HEAD 全量同样失败。
- `node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit`：exit 0。
- `node node_modules/typescript/bin/tsc -p tsconfig.build.json`：exit 0。
- `node scripts/build-client.mjs`：`build:client -> lib/client.js (487414 bytes)`，exit 0。
- `git diff --check`：exit 0。
- build 后 OCR 三文件 SHA-256 与基线完全一致。

## 独立审查

- 独立审查首轮发现 4 个 High：P 预检语义分叉、HTTP 完成绕过预检、descriptor 被计 ordinary、policy-upgraded 回放未校验人工作者。
- 已修复并补测试：P 预检复用 plan/risk/sourceRefs/trusted refs/active-plan/P-rework 语义；HTTP V2 complete 先预检；descriptor 归 read-only；projection 校验 human 与 exact current interruptionId。
- 复核结论：无剩余 Critical/High，可进入人工真实链验收。
- 明确保留的兼容取舍：`kanban_complete.metadata` 在工具传输层保持开放对象（严格性在 descriptor/预检/接收器）；旧链 policy upgrade 目前为 HTTP 人工入口，无 Board 按钮；service 内部直调 `completeTask` 仍绕过预检（生产工具与 HTTP 入口已覆盖）。

## 复核后补充（第二轮）

- 补齐 P 预检的两条缺失反例：P 无返工却替换 active plan、P 返工但 `pt_risk.needed=false`；两条均断言 `descriptor` 层错误路径与原始规则文本。
- `descriptorIssue` 现在把原始规则文本放进 `expected`，`kanban_complete` 预检失败信息同时携带 `expected`/`actual`/`fix`，模型不再只看到泛化提示。
- 修复完成工具硬闸误伤：V 不注册 `kanban_complete`，硬闸仅对 P/PT/D/DT/W 生效；旧宿主无第二参 Agent 时回退 `agentCtx.agent` 作用域。
- V 工具面统一为编排 + 只读（legacy 与 V2 均不注册 `kanban_complete/block/heartbeat`），同步修正两处旧断言。
- 插件同参数上限文案由硬编码 3 改为实际 50；`tool-call-guard`、`main-session-tools` 相关断言按锁定 50 重写。
- V2 remote W 的发布入口统一为 `contract_publish`；`contract-composition` 与 `contract-publication-production` 测试改为新工具面。
- `prompt-attention` 指纹断言允许零参数工具（`kanban_completion_descriptor`），仍要求每个角色存在带参数工具。
- 测试桩补真实注册表语义（`v2-role-contract-dispatch`），不再以恒空 `get()` 绕过完成硬闸。

## 复核后补充（第三轮，独立审查 Critical/High/Medium 处置）

- **High 1 已修**：preflight 提前返回会把 D 交付 / D/DT/W3 checklist 的权威 `blocked` 降级成 `completion-rejected`。新增 `completionPreflightRequiresAuthoritativeGate`：这些层失败时不再由工具短路，改由正式 `completeTask` 处置（并保留其 `task/blocked` 事实）；`recordRejection` 同时跳过重复驳回。W 回执失败在两条路径都是 correctable，保持预检的更完整错误信息。
- **High 2 已修**：checklist target 覆盖不再把全文任意标题当作覆盖来源。只有「其下确实存在 dsh-task 条目」的最近标题才参与匹配；补「空标题不得背书目标」回归。
- **Medium 3 已修**：`describePreflightValue` 统一截断各层 `actual`（delivery-keys、checklist-contract、descriptor）；preflight 错误列表上限 50 条，超出追加一条汇总项，事件里也只写截断后的列表。
- **Medium 4 已修**：`kanban_create` 的 `assignee` 枚举移除 `v`，并在 execute 内再做一次硬拦；V 不再可能收到无法收尾的卡。
- **Medium 5 已修**：`tools.schemas` 缺失不再静默跳过；宿主提供时必须可见 `kanban_complete`，缺失时记录显式告警（不再假装已校验）。
- **Medium 6 已修**：`scopeAgent` 解析不到时直接 fail-closed，不再退化成读全局作用域。
- **Medium 1 已修**：`tool-call-guard` 的注释与锁定上限对齐（巡检类工具仍在同一 50 上限内，不再声称保留 3 次）。
- **Low 3 已修**：`completionDescriptor` 在 `describeRoleDelivery` 抛错时返回结构化 `contractError`（`descriptor-unavailable`），不再漏出裸异常。
- **Medium 2（host-owned 预算）与 Low 1/2/4 保留为明确偏离**，写入 BLOCKED.md。

## 限制

- 真实 DSH Web 链未由自动化冒充：尚未在加载新构建后手动跑 P → PT/W2 → D → DT → W3。
- 当前旧链 `ch_1_mwt23i2x` 仍是旧 policy 10；需人工在静默窗口执行一次 policy upgrade，再续跑。
- 自动化测试运行需要 escalated；沙箱内 `session-admission` 的 `/bin/ps` 探针无法执行。
- 本机 `dsh-swarm/node_modules` 的 esbuild/typescript/zod 安装内容损坏，已用离线 npm 缓存修复运行环境；未改 `package.json`、未新增依赖。

## 下一步

1. 人工加载新构建，验证 `kanban_completion_descriptor` 与 `kanban_complete dryRun`。
2. 对 `ch_1_mwt23i2x` 执行一次受审计 policy upgrade；请求必须带当前 `expectedInterruptionId`，且链上无 active/reserved attempt/launch。
3. 续跑 P，确认一次合法完成并进入 PT/W2。
4. 继续 D → DT → W3，并验证 W2/W3 发布回执。

`GET /kanban/board` 现返回只读 `runtimePolicyDigests`（chainId → 当前 adopted policy 的 canonical digest），供人工升级请求使用；当前中断 id 可从同一响应的 `runtime.currentByTarget` / `runtime.interruptions` 读取。

## 2026-11-25 修订（W0–W5，未实施）

- 修订位置：`IMPLEMENTATION.md` §10，同一计划，不新增 V3/V4。
- 触发证据：生产事件只读重放 `ch_1_mwuiceks` 的 W2 续跑提示词，实测 8,508 字符 / 75 行；`## 本轮任务`、`## 依据与边界`、`## 交付与受阻处理` 各出现 2 次；V body 5,181 字符（61%）；body 写 `required=[goal, increment]`，系统追加 `required=[page_path, kb_url, publication]`；`recovery.status=unknown`，真实 stop `closeout-missing` 未显示。
- 根因判定：提示词事实存在双权威（V body vs 系统合同）；legacy 与 V2 两套路径并存；e2e 用 legacy 链冒充 V2 且绕过 prompt/preflight。
- 新增工作包：W0 基线冻结 → W1 P0 清晰度 → W2 P1 去重 → W3 legacy 断代（A→D→E→C→B→F，B 最后）→ W4 P2 语义 → W5 终验。
- 二次校验结论：W1 必须做成渲染后置处理；W0 必须含真实 W2/P/D 提示词；`reportTo` 从实际 children/下一阶段派生；B 阶段前先迁移 V2 fixture；不新增 `LineKind`。
- 当前状态：W0–W5 全部未实施；原 P0–P4 代码改动与 P5 自动化结果保持不变。
- 2026-11-25 追加修订：W0 增加受控临时 V2 链生成 D 基线（禁止假 anchor）；W3 增加 W3.0 fixture 迁移门禁（24/24 V2 fixture 后才允许 B）；新增 diff 分类规则（expected/regression，未分类即阻塞）；W5 明确主链 `ch_1_mwuiceks` 与备选新 V2 链、失败记 blocked 不冒充 pass。

### 修订后下一步

1. 执行 W0：按 `docs/superpowers/plans/2026-11-25-v2-baseline-capture/CAPTURE-CHECKLIST.md` 冻结 21 格快照 + 真实 W2/P/D 提示词。
2. W1：修 body 合同冲突、标题碰撞、内部标识、中断 stop、悬空 schema、skeleton 指路、rule gloss。
3. W2：砍 body 重复、合并 required/declared、边界拆行。
4. W3：按 A→D→E→C→B→F 推进，每步过同一提示词门禁；B 前先迁移 V2 fixture。
5. W4–W5：折入 reportTo/recovery tier，最后跑真实 V2 链终验。
