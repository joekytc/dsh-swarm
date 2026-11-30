# PROGRESS

- 当前分支：`codex/v2-tool-contract-resilience`，跟踪 `origin/codex/v2-tool-contract-resilience`；该记录基于已推送 checkpoint `943ffa217d62b98501e8215212e4d52ee0082009` 之后的 W4/I15 源码与证据状态。未跟踪 `node_modules` 符号链接不纳入源码提交。
- 当前策略：2026-11-30 用户批准按入口滚动推进 W3 legacy 核心清退；完整 G2 非 Host 与 G3.0 不再作为每个 W3 包的全局启动闸。原八项与安全边界不变；完整 G2/G3.0/G3-G0 与默认 open 仍按各自冻结标准验收。
- 当前严格账本：G2 非 Host **38 CLOSED / 21 PARTIAL / 4 OPEN**（25 行非 Host 未闭合）；分母 21 格 / 599 facts / 84 gaps = 63 非 Host + 21 Host-only 不变；完整 G2 PASS 与默认 open 未成立。W5 仍 pending-human/unavailable。
- 续接状态：W4 uncertain publication 与 I15/W3-D 包均已实现、独立复审、主控复验。W4 publication 29/29、W2 receipt 消费者 1/1；I15 五文件 322/322，修正启动日志后 main-session 工具测试 58/58。Direct typecheck 仍因 W3-G0 gate/startup 10 条诊断 exit 2。I19 仍局部 blocked。

## 历史初始状态（2026-11-25）

- 首轮基线状态记录为 P0–P4 已实施、P5 自动化验证完成；真实 DSH Web 链待人工验收。
- 首轮分支 `main`、基线 HEAD `85b713b`。
- 首轮记录的未提交改动包括 Windows OCR 三文件、checklist 标题覆盖、runner 完成工具硬闸及当时 V2 合同/预算改动；后续保护均以当前指纹复核。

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

## 2026-11-25 主控开工回执

- 目标：已批准 V2 治理与候选构建；真实链及人工验收另列待办。
- 顺序：W0→W1→W2→W3.0→W3(F1→A→E→B→C→D→F2)→W4→W5 准备。
- 归属：实施子智能体逐包单写，独立审查；主控集成、构建、复核。
- 隔离：`codex/v2-tool-contract-resilience`；HEAD `85b713b4479077b41e9f883a791fb39ede3b6769`。
- 基线：原树 1,315 文件与快照一致，99 项变更已复制；§7 测试与 typecheck 运行中。
- 证据：`/private/tmp/dsh-v2-resilience-xbisgw8r/snapshot-manifest.json`；Node v22.22.2，依赖复用原目录。
- 风险：D 真实 anchor、旧入口迁移及副作用防护；实际宿主已加载版本未知。

### W0 进行记录（2026-11-25）

- §7 定向基线：直接 Node 入口 9 文件 295/295、exit 0；typecheck 无输出、exit 0；`git diff --check` 无输出、exit 0。`npm run typecheck` 与 `npm test` 分别因 `tsc`、`vitest` 不存在退出 127；未安装依赖。原始日志：`/private/tmp/dsh-v2-resilience-xbisgw8r/`。
- 已将原工作树含未提交与未跟踪内容逐文件复制并校验到隔离工作树；清单 1,315 项、变更复制 99 项、差异 0。OCR 三文件与原树哈希一致。宿主磁盘 link 指向原仓库；运行进程实际加载版本 unknown。
- 受控 D：独立临时 Git 仓库真实 commit/worktree；V2 + checklist v1 真实阶段准入、持久 create receipt，P checklist 实际校验；reserved attempt 实际绑定 anchor，重放后核对一致。W2 writer 为内存，D 未完成；不代表真实链验收。
- 21 格与历史输入、源码比对及逐格差异记录完成；P/PT/W2 只读副本回放非历史宿主实际输入，详情及不可得项见证据报告。
- §11 为带 unknown 的基线候选；旧 W1/w:file、receiver/schema、legacy W 发布在 W3.0 收紧入口前补全消费者及互斥单位，禁止缩减既有登记分母；真实宿主 followup 与实际加载待验。
- 证据：`/private/tmp/dsh-v2-resilience-xbisgw8r/w0/report.md`、`legacy-scope-matrix.md`；独立终审中。

- W0 独立复审：两项报告 High 已关闭；按含 unknown 的可复现基线放行 W1，非完整清退分母。Runner 隔离测试 8/8、exit 0（host stub、上游部分 seed）；证据 manifest 校验 exit 0。W3.0 的三类清单与 fixture 补齐仍为入口收紧前硬门禁。

### W1 已完成源码与隔离验收（2026-11-25）

- 合同正文分层、已识别历史复制段保守投影、标题围栏保护、结构化来源、descriptor 指路/规则说明、V 编排边界、当前/上次中断和发布 checkpoint 已实现。P/PT/W2 历史正文及受控 D 隔离回放；未知历史正文格式保留，不推断可删除。
- 独立审查 2 项 High、后续 Medium 均已修复并复审；终审无未解决 Critical/High/Medium。21 格为 renderer；首卡、续跑、同卡新 session、P 返工走 AgentRunner（host stub）。anchored V2 replacement 实际入口拒绝且无任务/事件/状态副作用；真实 replacement followup unavailable。
- 主控复跑关键套件 9 文件 335/335、exit 0；补充恢复反例 20/20、exit 0；tsc 无输出 exit 0；`git diff --check` 无输出 exit 0。实施者限并发相关集 69 文件 1151/1151，早于最后纯测试追加；默认并发曾 1 项 30 秒超时，根因未确认，日志保留。
- 详细报告与原始日志：`/private/tmp/dsh-v2-resilience-xbisgw8r/w1-report.md`；W1 不代表宿主已加载、真实链或人工验收。下一步 W2 先冻结适用事实清单。

- W1 21 格口径更正：首次 `cells/` 为 V2、V1、unknown 各 7 格，不是全 V2；独立审查撤回原结论。随后在 W2 源码改动前，以 `attention-cells/` 相同输入重采 21/21 V2 并逐格分类，独立复审完成；证据 `/private/tmp/dsh-v2-resilience-xbisgw8r/w2/v2-w1-audit/`。合成来源标记与去标记控制分别保留；该 corpus 不传 options.task，正文由 P/PT/W2 回放和 runner 另验。按此范围重新放行 W1；实际 Host 仍未验。

### W2 进行记录（2026-11-25，context 切换后主控复核）

- 子智能体在 context 切换时中断。改动保留在隔离工作树 `codex/v2-tool-contract-resilience`；W2 报告 `w2-report.md` 停留在 12:57，后续证据（13:00-15:26）未写入报告，已登记为待补。
- 主控修复两处中断残留：`tests/dispatcher/contract-view.test.ts:357` 键顺序负例的 TS2322（改为显式类型断言，保留负例语义）；`tests/services/contract-publication-production.test.ts:563` 断言未随 W2 合并展示迁移（按 phase 区分 W2 合并与 W3 required≠declared）。
- 主控复跑：定向 8 文件 320/320、exit 0；`tsc --noEmit` exit 0 无输出；`git diff --check` exit 0 无输出。完整相关集运行中。
- W2 尚未放行 G2：W2 历史续跑 9,396→19,918 字符，完整 authoritative plan/policy 未被证明可按 ref 读取，5,000/1,000 目标未达成且不得靠删除合同达成；21 格 735/735 仅是输入候选逐字命中，不是完整事实分母；旧 V2 人工 replacement 关联无可信历史样本，保持 unknown。
- 完整相关集（dispatcher/roles/services/domain/tools/redteam）：198 文件，3627/3630 通过，exit 1。3 条失败全在 `tests/tools/narration-guard.test.ts`（swarm 规划指引文案），在原始工作树（W0 快照，无 W1/W2 改动）独立复跑同样 3 failed / 6 passed，判定为既有失败，与本轮无关；`src/routes/planning-driver.ts` 本轮未改动。

### W2 独立终审结论（G2 未放行，不进入 W3）

- 复跑：typecheck exit 0 无输出；定向 8 文件 274/274；扩大 16 文件 433/433；`git diff --check` exit 0。工作树 96 文件、+5033/-481，未重建 lib。
- **High**：W2 目标反向。真实 W2 续跑 9,396→19,918（审查复现 22,037），P 首卡 8,549→10,330，PT 首卡持平。根因 `src/dispatcher/contract-view.ts:205-235` 把 p/w2/d/dt/w3 的 policy/plan 由摘要改为全文 body 展开，续跑再逐字段展开（policy≈2.1K、plan≈8.2K）；与 body 内既有自然语言计划副本重复。
- **Medium**：适用事实分母未冻结（735 条为输入候选逐字命中，非适用事实分母）；边界未拆行（`src/dispatcher/prompt-focus.ts:244,303` 仍 `bindings.lines.join('; ')`）；body 剥离仅 3 条硬编码串且仅在 envelope 命中时生效，真实 W2 body 仍留 `- delivery rules: none applicable` 与系统 `- delivery rules: publication-receipt-matches` 并存互斥。
- 已达成并实测：单套顶级标题 3 个；required=declared 合并（P/PT/W2 各一次 delivery keys）；内部标识清零；真实停因 `closeout-missing/session-protocol` 已显示；V 交付合同 0 命中；body 降级为「任务说明，非合同」。
- 主控核实：W2 body 的计划摘要来自**旧版 V 编排器**（当前源码已无该生成器），系统侧 JSON 为权威；故按「系统唯一权威 + body 剥离重复段 + 权威内容紧凑可读化」处置，不回退为摘要（回退会丢 argv/cwd/sourceRefs/依赖授权等执行必需事实，违反「不可读时 fail-closed，不以去重为由隐藏」）。
- 下一步：W2 去重实施子智能体（red/green、字符前后对比、事实保全证明、plan/policy 按 ref 读取路径结论）；W3.0 只读盘点重派（原代理 429 失败）。两者完成前不进入 W3 执行阶段。

### W3.0 只读盘点完成（封 legacy 入口的前置门禁）

- 产出：`/private/tmp/dsh-v2-resilience-xbisgw8r/w3/`（fixture-inventory.md/.json、legacy-execution-units.md/.json、v2-old-decision-edges.md、summary.md、lists/ 132 份原始 vitest list）。仓库零改动。
- 计数：132 个在范围测试文件、2849 个实测测试名；fixture 分类 version-less 27 / mixed 14 / v2 24 / 无链 67；legacy 命名用例 49（6 文件）；version-less+mixed 文件承载 1403 个测试；legacy 执行单元 31（编号保留）；V2 旧裁决边 7 条复核 + 4 条新增（E01–E07、N01–N04）+ 8 个候选已排除。
- **必须纠正（编号保留、分母不减）**：U23 `checklistContractSection` 非 legacy-only（V2 分支 `src/dispatcher/task-context.ts:736` 仍在调用，按原登记删除会砍掉 V2 checklist 合同段）；U12 锚点过期（legacy 建链实为 `src/routes/prefix-router.ts:572`，`:468` 是须保留的 V2 分支）；U11 body 起点移到 `task-context.ts:756`；U16/U19/U13/U14/U15 锚点已更新；U31 只是共享函数 `wPublicationPhase` 的 w1 分支；`tests/dispatcher/v-orchestrator.test.ts` 实测 108（计划写 107，文件已被 W1/W2 改过 +97/−3）。
- 封入口前优先项：v-orchestrator.test.ts（108，23 legacy）、task-context.test.ts（49，mixed 9+15）、main-session-tools.test.ts（58，U27/U28/U30）、kanban-http.test.ts（76，I08/I09）、prefix-router.test.ts（30，U12）、legacy-delivery-contract*.test.ts（10+10 全 legacy）、tdd-bootstrap-tool.test.ts（9，U18）。
- 明确未知：逐用例 legacy/V2 可达性未动态取证；E05/U18 直调 tdd_bootstrap 可达性未知；U17 gate-hook 共享 helper 消费者待复核；宿主侧动态调用者未枚举；整目录 `vitest list` 因缺 jsdom 在 8 个 client 文件失败，已按单文件收集。

### 2026-11-25 组织与门禁小调整（用户已确认）

- 顶层顺序不变：W0→W1→W2→W3.0→W3→W4→W5；七阶段仍为 F1→A→E→B→C→D→F2。
- 新增 W3 内部前置项 W3-G0：统一 legacy execution gate。执行入口使用同一权威拒绝判定和结构化 reason；拒绝后链、卡、事件、心跳、会话、发布和状态副作用必须为 0，历史只读不经过执行 gate。
- W3.0 的四类清单改为版本化门禁：fixture 迁移、legacy 专用执行单元、V2 旧裁决边、入口封口矩阵；新增项只能追加或勘误，不得缩小既有分母。
- 组织改为只读调查、独立审查、隔离临时仓库验证可并行；共享工作树单写、主控唯一集成。实施包完成即审查，下一互不重叠包可同时推进。
- 测试节奏改为：每包定向红绿→子阶段相关集→W3.0 冻结后/W3 中段/源码冻结后三次全量；源码冻结后统一 build 并核对 lib。
- 当前状态不变：W2 尚未放行 G2；W3.0 已有只读盘点但分母与逐入口证据仍需冻结；W3 源码断代尚未开始；真实链和人工验收未发生。本次仅修改原计划与进度记录，未改源码、未运行测试、未构建 lib。

### 基线轨：既有 narration-guard 失败已修（主控集成）

- 根因：提交 43cc164 删除了引导文案中的 `greenfield:true` 绿地指示与「草稿落库后展示清单摘要与 ref」措辞，护栏测试未同步，属既有回归（原始工作树同组合 11 failed / 96 passed）。
- 主控修 `src/routes/planning-driver.ts`（恢复绿地判定句与确认闸措辞含「不先索要聊天确认再重复弹卡」）与 `src/tools/main-session-tools.ts`（两个形态的澄清期恢复绿地判定句）；`tests/tools/narration-guard.test.ts` 的 `kanban_route{intent:'openspec'}` 断言改为钉住更严的 `kanban_route{intent:'openspec',restoreRef:ref}`（restoreRef 由 43cc164 有意引入并有 tests/tools/planning-route.test.ts:163 覆盖），非弱化。
- 另修既有跨文件污染：`tests/tools/planning-route.test.ts` 未清理模块级共享状态 `planningBySession`（固定 key `session_main`），导致后续文件的 `resolveWorkspaceDir` 报 `[workspace-mismatch]`；在两个 describe 的 afterEach 中 `planningBySession.clear()`。
- 复跑：同组合 1 failed / 106 passed（唯一剩余为 `advanced` 场景 10s 预算超时，单独跑 7.5s 通过，属环境时序波动，非断言失败）；原始工作树同组合 11 failed / 96 passed。

### W2 适用事实分母已冻结

- 产物 `/private/tmp/dsh-v2-resilience-xbisgw8r/w2/denominator/`：fact-denominator.md/.json、denominator-summary.md、commands.log。仓库只读。
- 21 格（7 角色 × 3 场景）合计 **599 条适用事实**、**955 条显式不适用**（X01–X10，每条带 file:line），适用性判定 **0 条 unknown**；适用但**值不可确立**（unknown=true）**21 条**，全部是 `F22.tools.host-inherited`（21/21 格）——`applyRoleToolRestriction` 依赖宿主 `tools.restrict`（src/roles/toolsets.ts:624-660），插件侧无法证明运行时实际可见集，需真实宿主会话记录，属 W5 范畴。
- 逐格总数：p 25/28/27、pt 25/27/27、w2 25/27/27、d 28/30/30、dt 29/31/31、w3 29/31/31、v 29/30/32。
- G2 缺口 **84 条**，分布：tools 21、receipt/checkpoint 20、scope 13、issues 12、target 7、anchor 4、plan 4、checklist 3。**证据齐全的格 0/21**（最接近的 4 格各差 1 条，即 F22）。
- 建模修正：初版按场景排除「当前问题」「生效修订」段，但源码 LineKind current-issues/active-revisions/pending-revisions 对全部角色全部场景开放（src/dispatcher/injection-template.ts:36,38,39），已拆为「段恒存在」+「场景受限的内容」两条事实，分母由 557 上调至 599；夹具缺值一律记为缺口，未为通过 G2 缩小分母。
- 证据强度分级：renderer-derived / production-path-test / real-state / renderer-fixture-synthetic / none。
- 证据库缺件登记：w1-report.md 引用的 v-keys-green.log、v-no-delivery-green.log、w1-followup-final.log 在证据库内不存在；final-bounded.log 首跑 exit 1（v-orchestrator blocked-W3 comment-only 用例），final-bounded2..9 重跑 69/69 files 全绿，已记入 commands.log。

### 基线轨更正与封口状态

- 复查 43cc164/b08bf3d：greenfield 由 `src/tools/planning-tools.ts:46-72` 的 captureDraftRepo 自动探测，`planning-driver.test.ts:76` 的 `not.toContain('清单声明 greenfield:true')` 才是当前正确意图。主控撤回先前在 `src/routes/planning-driver.ts` 和 `src/tools/main-session-tools.ts` 恢复绿字段文案的修改；改为反转 `tests/tools/narration-guard.test.ts` 中两处旧的 `toContain('greenfield:true')` 断言，保留更严的 `kanban_route{intent:'openspec',restoreRef:ref}` 断言。
- 复跑 `tests/routes/planning-driver.test.ts + tests/tools/narration-guard.test.ts`：2 文件 29/29，exit 0；typecheck exit 0；`git diff --check` exit 0。
- W2 去重后 `full-suite-2.log` 16 条失败中：planning-driver/narration-guard 4 条已闭；W1 旧断言 12 条、D/DT 交付旧断言 2 条、full-chain e2e 1 条、dt-recheck 1 条待定向迁移/分流。全量 `jsdom` 8 文件失败为共享依赖缺包的环境问题。
- 新派两路：W2 旧断言迁移写者（唯一源码写入）；W3-G0 统一 gate 只读设计。两路与 W2 分母冻结结果一起作为进入 W3 源码断代的前置。

### W3-G0 统一 gate 设计完成（只读，未接线）

- 产物 `/private/tmp/dsh-v2-resilience-xbisgw8r/w3-g0/`：gate-design.md/.json、entry-wiring-map.md、risks.md。仓库未改、未跑测试/构建、未启动 DSH。
- 设计：`evaluateLegacyExecutionGate(input: LegacyExecution GateInput, snapshot?)` 落在 `src/domain/legacy-execution-gate.ts`；返回结构化 decision/reason；拒绝零副作用；历史只读路径不经过 gate；V2 合法路径不误拒。
- 接线：7 入口可直接调用，13 入口需薄适配；3 个可达性 unknown（I16 tdd_bootstrap 直调、I18 pending-finalization、I20 legacy W KB 写护栏）。
- 风险：历史只读/旧 V2 误判；gate 前已有内存副作用（currentPhase/stallState）；I15/I16/I18/I20 语义与可达性不能简单归为 legacy 拒绝。
- 源码改动门禁：`G2 + G3.0 + W3-G0 设计接收`（IMPLEMENTATION.md:150），实施后通过 `G3-G0`（IMPLEMENTATION.md:198-202）。当前 G2 未放行，故只完成设计，不进入源码断代。

### W2 去重全量失败分流（主控裁决）

- `full-suite-2.log` 16 条失败中，`planning-driver`/`narration-guard` 属基线轨已修；`w1-production-followup`（7 条单跑）与 `v2-role-prompt-dt-w3`（13 条单跑）的根因为 `session-admission-failed: cannot create the cross-instance session admission placeholder`（临时存储硬链接环境缺陷），不是 prompt 合同断言。
- 反证：同一批文件在 dedup2/targeted-run.log 中 **8 文件 282/282、exit 0**（含 v2-role-contract-dispatch 8、v-orchestrator 108、v2-role-prompt-dt-w3 23）；失败日志仅出现在全量并发/后续单跑，且 owner-admission 报错在 prompt 构造前。结论：不迁移这些断言，不删测，按 environment-unavailable 登记；修复环境后重跑。
- `tests/e2e/full-chain.test.ts` 1 条与 `tests/tools/dt-recheck-production.test.ts` 1 条仍待分流；均不得删断言。
- 关键接口事实已固定：`kanban_get_execution_contract` 返回完整 policy/plan（src/tools/contract-tools.ts:261），但 `installContractToolsForAgent` 只给 d/dt 安装（src/services/kanban-provider.ts:452-455）；kanban-tools.ts 不暴露合同记录。故 d/dt 可摘要+ref+工具名，p/pt/w2/w3/v 必须无损内联。

### 当前短周期组织（用户新提示词）

- 主线：`W2 收口 → G2 裁决 → W3-G0 gate 实施 → W3 子阶段 → W4 → W5 准备`。不得跳过 G2；G2 未放行时 W3 只做只读设计与盘点。
- 已完成：W0 基线、W1 全 V2 21 格重采与复审、W2 去重实现与 38/38 新测、W2 适用事实分母 599/955、W3.0 完整盘点（132 文件/2849 测试名、20 入口/31 单元/11 边）、W3-G0 统一 gate 只读设计、基线轨既有引导文案修复。
- 当前在跑：W2 终审（独立、只读）；等待结果后决定 G2 放行或定向修复。
- 保护项：原工作树自 W0 快照后变化 0；OCR 三文件哈希与主树一致。

### W2 独立终审（BLOCKED，G2 未放行）

- 报告 `/private/tmp/dsh-v2-resilience-xbisgw8r/w2/final-review-report.md`。终审复跑：定向 10 文件 221/221、attention 投影 57/57、21 cells、252/252 synthetic markers；`tsc --noEmit` 与 `git diff --check` exit 0。
- Critical：G2 计划门禁要求每格 present=total；冻结分母 21 格 599 条、84 条缺证据、0/21 齐备；21/21 格缺宿主继承工具面证据（`src/roles/toolsets.ts:626` 依赖宿主 tools.restrict，无宿主加载证据）；多格缺 task body、rework guidance、review content、recovery checkpoint、plan adoption、anchor、receipt 具体值证据。
- High：`real-inventory/diff-summary.json` 的 char 数与当前重放不一致（存量 P/PT/W2/D 10330/20468/22037/6485，当前 9965/17862/19199/6201），缺逐版本解释；D/DT summary + `kanban_get_execution_contract` 只覆盖受控 fixture，未覆盖 21 格真实值；body 去重精确计数/ref 的语义审计未完。
- Medium：`tests/e2e/full-chain.test.ts` 默认 10s/60s 超时，180s 下 1/1 通过（110711ms），属预算不足；required/declared 同集异序仍分两行（保留顺序信息，非缺陷但需说明）；证据库多份结果互相覆盖，需标最终版。
- 裁决：G2 不放行，停止 W3 源码断代。下一步只做 G2 证据补齐与字符基线统一；宿主工具面/真实链等 W5 项保持 unavailable，不用自动化冒充。

### 字符基线统一（W2 终审 High 关闭）

- 产物 `/private/tmp/dsh-v2-resilience-xbisgw8r/char-baseline/`：char-baseline.md/.json、delta-classification.md、commands.log。仓库只读。
- 当前权威基线（reviewer replay 命令复现、连续两次字符与 SHA-256 一致）：P 9965 / `132f944cbc4…`，PT 17862 / `ae22ff4217d6…`，W2 19199 / `574d31fac327…`，D 6201 / `0bf54936801f…`。
- 旧 `10330/20468/22037/6485` 来自 `w2/real-inventory/*.md`，状态为 W2 pre-dedup（policy/plan 完整 JSON dump 内联）；W2 post-dedup 与之逐字节相同。当前下降来自策略/计划紧凑字段渲染、边界拆行、重复 body 文案去除、D/DT 摘要+ref+工具读取入口。
- 逐行审计 95 条变化：95 expected、0 regression；事实仍在结构化渲染或绑定合同工具中。终审的 High「char 基线不一致」按版本解释关闭。

### G2 缺口映射结果

- 产物 `/private/tmp/dsh-v2-resilience-xbisgw8r/g2-gaps/`：gap-evidence-map.md/.json、host-tool-evidence-check.md、commands.log。仓库只读。
- 复算：entries=84、现有证据可关闭 0、需真实 Host 21（F22.tools.host-inherited 21/21 格）、非 Host 但仍开放 63。冻结分母未变：21 格、599 适用、0/21 齐备。
- 候选证据被排除的原因：合成 fixture、错误格、旧/失败测试 diff、只证明 schema/规则、或没有真实持久化值绑定；没有靠放宽判定或缩小分母关闭缺口。
- tools 21 项需逐格记录生效 `tools.restrict`、角色组合后工具集、模型实际可见工具名/schema，属 W5 真实 Host 验收；63 项可由后续生产入口断言产物补齐。

### 历史调度（当时 G2 收口优先；已由 2026-11-30 授权取代）

- 当时 W3 源码断代已停止；2026-11-30 用户明确取消该全局前置条件，最新滚动策略见本文件开头及末尾。此历史段仅记录当时裁决。
- G2 阻塞拆分：21 个 tools 缺口必须真实 Host（W5）；63 个非 Host 缺口派实施子智能体补生产入口断言。补证完成前不重新宣告 G2；补证后仍需独立复审。
- 字符基线 High 已关闭；两条 e2e 已分流为环境/慢测；基线轨引导文案与跨文件状态污染已修；原工作树保护项未被覆盖。

### G2 补证初审 BLOCKED → 定向修复中

- 补证实现新增 `tests/dispatcher/g2-non-host-evidence.test.ts`，13/13 exit 0；独立审查复跑同样 13/13、typecheck 0、diff check 0。
- 独立审查发现 4 High：F20 checkpoint 只断言 key 存在（unknown 也能过）；7 个 entry 用测试内 delivered 快照而非 service 持久化读回；W2 publication 允许 `missing` 通过；D greenfield/execution obligation 条件跳过或只匹配字面规则。另有 reviewed proposal ref/digest、报告措辞、严格计数 3 Medium。
- 裁决：类别级 62、严格 59 不作为可信关闭数；原实施者定向修复，独立复审后再计。整体 G2 仍被 21 Host 缺口阻塞。

### G2 非 Host 定向修复结果（仍未放行）

- 仅改 `tests/dispatcher/g2-non-host-evidence.test.ts`，未改生产源码；报告 `/private/tmp/dsh-v2-resilience-xbisgw8r/g2-evidence-fix/report.md`。
- 最终测试 `10 passed | 2 skipped (12)`，exit 0；tsc exit 0；git diff --check exit 0。skip 的 H1/M1 不计为通过。
- 严格关闭数从 59 修正为 **52/63 non-Host**：H2/H4 已严格关闭（service readback 绑定 P/PT checklist、artifacts_path、approved greenfield spec/run/assessment）；H3 部分关闭（service append/readback checkpoint + 非 missing，仍差 1 个 W2 publication cell）。
- 仍开放：H1 恢复检查点 5 格（缺真实 blocked-D/continue 链）、H3 1 格 W2 publication（fixture 无法提供第二格 durable record 且不触发发布服务前置失败）、M1 reviewed proposal（缺真实 PT plan-failure 评审链）、R-d.anchor.worktree、3 处 W3/d partials、21 Host-inherited gaps。
- 裁决：不把 skip、合成值或弱断言计为证据；非 Host 范围不能过复审，整体 G2 仍 BLOCKED。下一步只补真实链，不重做已关闭的 52 项。

### G2 真实链补证终止与稳定基线

- 剩余真实链子智能体在 H1 blocked-D/continue 上连续 18 轮 `runtime round requires an executing chain`/`condition-unverified` 同类失败，按用户规则停止并换主控方法，未解根因写 BLOCKED。M1（PT plan-failure 评审链）与 H3 第二 W2 publication 格已由该代理实现为真实链断言并通过。
- H1 `F20.checkpoint.recovery` 5 格仍需真实 blocked-D/continue + verified resolution proof；曾尝试 `it.skip` 与派生负向测试，均违反用户禁令或前置不通，已移除。测试文件最终为 **11/11、exit 0**，无 skip/todo；typecheck exit 0，`git diff --check` exit 0。主控修复 TS 字面量类型两处（`method`、`selection.kind`、`ApprovalContext.kind` 与 `decision/source`）。
- G2 严格计数：已关闭 58/63 非 Host（H2 5、H3 2、H4 6、M1 1、其余既有）；仍开放 H1 5 个 + R-d.anchor.worktree + 2 个 W3/d partials；21 Host tools 缺口需 W5。整体 G2 仍 BLOCKED，W3 源码断代继续停止。

### 2026-11-26 主控续接：G2 严格账本更正 + H1 激活时序修复（源码侧已落地，待 lib 重建）

**G2 严格计数更正（58/63 作废）**

- 独立复审按冻结分母逐格重算，非宿主 63 格真实计数为 **16 CLOSED / 43 PARTIAL / 4 OPEN**（开放含 PARTIAL = 47）。
  原「58/63」是类别级口径，已作废；另有 21 条 `F22.tools.host-inherited` 只能由 W5 真实 Host 关闭。
- 逐格账本：`/private/tmp/dsh-v2-resilience-xbisgw8r/g2-repair-review/recomputed-ledger.md` / `.json`。
- 复审把 3 格由 CLOSED 降为 PARTIAL：`R-p.plan.reviewed-proposal@p/rework`（缺 currentness 分支断言）、
  `F07.task.body@dt/resume`（真实 resume 用例无 body 断言）、`F07.task.body@w3/rework`（返工卡为手工事件、无 body 断言）。
- 冻结分母未被缩小：21 格 / 599 适用事实 / 84 缺口（63 非宿主 + 21 宿主）保持不变。

**G2 定向修复轮次 2（进行中）**

- 复审发现（3 High / 2 Medium / 2 Low）已进入第 2 轮定向修复：3 High（proposal currentness 分支断言、
  真实 DT resume body、生产 W3 rework body）、`/bin/ps` 替身缩窄到当前 `process.pid`、
  ledger 断言行号修正、H1 文案改为「4 OPEN + 1 PARTIAL」、补全 `nonhost-cells.tsv`。
- 白名单：`tests/dispatcher/g2-non-host-evidence.test.ts`、`tests/helpers/contract-review-completion-fixture.ts`、
  `tests/dispatcher/v2-role-prompt-dt-w3.test.ts`；不改 src/lib。

**H1 激活时序修复（src 已落地，独立审查 PASS WITH FINDINGS）**

- 根因：`src/dispatcher/agent-runner.ts` 在会话创建后即写 revision activation，而 `recordRevisionActivation`
  要求任务已 running，真实 dispatcher 路径必然 fail-closed，修订恢复链无法闭环。
- 修复：`src/dispatcher/agent-runner.ts` 删除 spawn 后即时激活；
  `src/dispatcher/runner-setup.ts` 在真实 `agent/pre-step` 成功、`activateRuntimeAttempt` 之后，
  仅对「唯一匹配且 task=running、attempt=active、session/target 精确」的 ready checkpoint 记录一次激活。
- 测试：`tests/dispatcher/v2-revision-request.test.ts` 去掉 `claimTask + recordRevisionActivation` 替身，
  改走真实 `createTaskSetup` + 真实 pre-step；`tests/dispatcher/runtime-resume-production.test.ts` 保留迟到 pre-step 回归。
- 独立审查：`/private/tmp/dsh-v2-resilience-xbisgw8r/h1-activation-review/report.md`，结论 **PASS WITH FINDINGS**
  （Critical 0 / High 1 / Medium 2 / Low 4）。
  - **High F1：`lib/` 构建产物停留在 2026-11-25 20:04，仍跑旧逻辑。** live 验收前必须由主控重建 lib 并记录构建指纹；
    在此之前本修复只能声明「源码已修复」，不得声明「运行产物已修复」。
  - Medium F2：激活写失败时任务停在 running + attempt active，无收口责任方 → 定向修复（失败即中断该 attempt，保持 checkpoint 可恢复）。
  - Medium F3：ready 歧义在 claim 之后才暴露 → 定向修复（唯一性检查前移到 claim 之前）。
  - Low F4/F5/F6/F7：全量重投影开销、跨会话并发边界、报告 stat 口径、并发任务取证时间戳。
- 审查复跑：`v2-revision-request` + `runtime-resume` 28/28 exit 0；typecheck exit 0；`git diff --check` exit 0；
  `agent-runner` 沙箱内 79/95（沙箱禁 `/bin/ps`，`session-admission.ts:205` 取不到进程出生标识，与本改动无关），
  escalated 重跑 95/95 exit 0。10 条反例逐条成立，未发现绕过 fail-closed 的路径。

**H1 五格（F20.checkpoint.recovery@p|pt|d|dt|w3/resume）根因与下一步**

- 冻结定义（`w2/denominator/fact-denominator.md:1774`）：续跑 checkpoint 只允许来自
  `contracts.recoveries` / `continue receipt` / `当前中断` 三个持久来源。
- 根因：`src/dispatcher/contract-view.ts` 的 `resolveRecoveryFacts()` 只从 `contracts.recoveries` 取 checkpoint；
  同一函数已解析出 continue receipt（`state.runtime.continueReceipts`）与当前中断（`state.runtime.interruptions`），
  但两者没有进入 checkpoint，导致真实续跑链 `recovery.checkpoint=unknown`。
- 下一包 H1-A（源码）：按上述三来源做单一权威回退派生，`previous` 中断不得作为来源，无来源保持 null（fail-closed）。
- 下一包 H1-B（证据）：为 p/pt/d/dt/w3 五个角色各构造一条真实中断 + 继续回执链，
  用生产 `interruptRuntime` / `continueRuntime`（`src/domain/kanban-service.ts:4705` / `:4790`）产生持久事件后逐字断言。

**其余未闭合非宿主格（按根因归类）**

- 返工/续跑真实生命周期（测试侧，18 格）：生产侧 `createReworkCycle`（`src/domain/kanban-service.ts:7542`）已能产出
  带 `reworkOfTaskId`/`reworkReviewTaskId` 的真实返工卡，`currentIssues()` 已能读出评审问题与
  `Current review guidance is bound to this rework.`；缺口是测试仍在用本地 spread/手工事件。
- PT 评审落点（3 格，源码缺口）：`src/dispatcher/contract-view.ts` 未给 pt 角色绑定 `artifactsPath`/`reviewPage`，
  `role-contract.ts:661-680` 的 PT 交付示例因此恒为 analysis-required；属真实产品缺口，需源码包。
- D 执行义务与交付覆盖（5 格，源码缺口）：D 角色未绑定系统记录的 runs/assessments 与计划项逐项对应。
- W2 发布生命周期（4 格，测试侧）：publication service 已持久化 pagePath/digest，缺冻结的 initial/rework 生命周期断言。
- W3 真实返工周期（3 格，测试侧）：返工关系为手工事件。

### 2026-11-27 恢复：main 修复融合与双层 G2 门禁

- 目标/顺序：沿原计划完成候选构建；先 main 修复对照，再补非 Host 证据和 G3.0，满足后进入 W3；W5 等用户同链日志。
- 写入归属：主控独占计划文档、共享接口集成及 lib 构建；实施包单写入者，包后独立审查。
- 当前基线：main `bd1703216d5678542820ab1074f7da0df65a0689`，隔离树 `85b713b4479077b41e9f883a791fb39ede3b6769`，分支 `codex/v2-tool-contract-resilience`；恢复时无在途子智能体。
- 快照：`/private/tmp/dsh-v2-resilience-xbisgw8r/main-fusion-20261127/resume-snapshot.json`，含两树 tracked/untracked 状态与范围内逐文件 SHA-256（main 807、候选 801）；main 只读保护。
- 上轮第二轮 report/strict-ledger/commands/logs 已存在；16 CLOSED 为已独立复核，21 CLOSED 为实施者口径，现派全新只读审查者复核，未提前升格。
- 原 IMPLEMENTATION §6.1 已含主仓融合表，本次补显式两项批准裁决及工作包映射，修正旧总授权/local_w_write 重复确认条款；不另建计划。
- G2 源码放行要求全部非 Host 独立验收及主控复验、同时 G3.0 通过；Host-only 21 保留原分母及 W5 逐项证据，缺证据不记完整 G2 PASS/open。
- 最大风险：main dirty 行为与候选已有改动重叠，需逐行为移植；lib/加载/真实链状态分别登记，暂不声明候选已交付。

此前“真实返工缺口”“源码缺口”等归类仅为调查线索；以本次 main 对照、当前生产入口及独立审查为准，不凭旧摘要扩大源码改动。

- 文档独立审查已收口：`main-fusion-20261127/plan-review.md`。复核后修正 §3 公共 schema 重复批准、R6 HTTP 已批准裁决和 §6.1 同 callId 对齐；无未关闭文档发现。主控 `git diff --check` 无诊断，exit 0；不代表业务测试完成。
- main 预算补丁含新增持久 `RuntimeToolUse.dryRun` 字段，环境恢复补丁含新增 condition kind；两者不得因“融合”直接照搬。预算包拟仅按既有 counterClass 持久化、用真实调用参数作瞬时校验；其他范围外语义列对照表。
- 首项交付 main 对照表：`/private/tmp/dsh-v2-resilience-xbisgw8r/main-fusion-20261127/comparison.md`，包含九项需求（发布回执与 uncertain 合并一行，共8行）、两树 HEAD/dirty/untracked、原 W 包映射及最小符号、范围外语义。此为静态对照，未把 main 旧绿测计作候选验收。
- 主控检查发现两重点反例尚未完整覆盖：main D 等待用例改 snapshot 并只断言 followup=0，缺真实中断链/DT创建尝试计数/合法完成恰好一张；发布用例多为写成功后 readback 丢失，需另证外部已写但 write 响应丢失。后续使用真实生产服务和副作用计数补证。
- dryRun 包已派唯一测试写入者，src 仅提出补丁由主控集成；白名单及 RED 要求见同目录 `dryrun-brief.md`。优先保持既有持久格式，权限/身份/无变化失败不豁免。
- 主控恢复快照复核（当前时点）：main 范围内807文件逐SHA-256比对 changed=[]；候选OCR匹配4文件（含src/lib声明等）changed=[]，exit 0。源码冻结后仍须再次核对，不能将此时点结果当最终保护项验收。
- 主控复跑G2：`node node_modules/vitest/vitest.mjs run tests/dispatcher/g2-non-host-evidence.test.ts --no-file-parallelism`，独立DSH_HOME/TMPDIR；原始摘要 `Test Files 1 passed (1); Tests 16 passed (16); EXIT=0`，日志 `master-resume-20261127/g2.log`。只证明此文件覆盖范围，不代表G2全部事实闭合。
- G2第二轮独立验收最终报告及63行账本：`g2-round2-independent-20261127/report.md`、`recomputed-ledger.md/json`。独立确认 **21 CLOSED / 38 PARTIAL / 4 OPEN**（16既有+5新增），599/84/63/21分母未变；42非Host未闭合，G2源码放行仍未满足。
- dryRun包RED已观察：3文件 `Tests 3 failed | 24 passed (27); EXIT_CODE=1`，真实P工具51次预检在第51次触发原closeout上限；原始`main-fusion-20261127/dryrun-port/red-corrected.log`。主控检查并集成3个src最小补丁：分类按真实布尔实参，runner传瞬时参数，service重验signature；持久事件格式不变，GREEN/独立审查待完成。这是已批准预算正确性修复，不代表启动W3 legacy清退。
- 主控拦下新增校验对undefined零参数调用的误拒，补RED 15/17后定向修正；另以accounting-only非JSON回归避免不必要clone改变普通工具签名语义，最终在首次await前冻结分类。未扩张实际工具schema可接受类型。
- 主控最终定向3文件：`Test Files 3 passed (3); Tests 32 passed (32); EXIT=0`，独立DSH_HOME/TMPDIR，日志`master-resume-20261127/dryrun.log`；typecheck原始输出为空exit0。此前主控首跑未显式设置DSH_HOME，不计验收；检查所涉FileEventStore均显式mkdtemp路径后按独立环境重新执行，采用此次结果。包后独立审查仍待完成。
- dryRun包独立审查已收口 **PASS，Critical/High/Medium=0**：`main-fusion-20261127/dryrun-review/report.md`。独立原始摘要：定向3文件32/32、必要回归5文件71/71，均exit0；typecheck与diff-check无诊断exit0；冻结前后3src+3tests哈希一致。主控亲读实际3src补丁、关键测试、RED/GREEN及报告并复跑关键门禁后接受预算包源码/自动化结论。仅覆盖本包，不等于G2/W5或构建加载完成。
- 下一唯一实施者：D等待跨入口包，先用真实中断与V工具调用测DT尝试=0、正式D完成后唯一DT；公共src只提最小patch由主控集成。当前未进行legacy专用源码清退；G2非Host42缺口和G3.0仍须收口。
- D包已观察纯业务RED 1 failed/1 passed（2），真实中断后两次唤醒DT工具/admission各尝试2次；主控集成interrupted未完成判定和权威wait提前返回后窄GREEN2/2。但主控拒绝将受控ready-for-dt hook当作真实系统验证，实施者正补实际production execution/gate正例；相关8文件回归260/261，唯一reserved W3 gate spy未调用，原因待定位，包未验收、不改原断言。
- W响应丢失包仅在`main-fusion-20261127/w-recovery-port/snapshot`隔离快照实施，当前共享树不写W源码。红测实证W3 changed notes会产生第二次write；修复与真实矩阵仍待集成/独立审查。
- 环境fresh核验：Node22.22.2、Vitest/tsc实际Node入口存在；无lint脚本；jsdom MODULE_NOT_FOUND且已声明^25.0.0、lock25.0.1。只读调查证实包安装残缺，60包锁定闭包离线缓存SHA512一致，59transitive现有完整；共享node_modules是main链接，不原地修复。只在tmp恢复锁版本并用bare-jsdom模块定位运行真实Vitest环境，仍待验证。当前client jsdom套件实数9（非旧记录8）。

### 2026-11-27 main 新增修复融合（drain API）+ jsdom 环境恢复

- main 自恢复快照（bd170321）后仅 4 文件变化，无新提交：`src/services/runtime-host-quiescence.ts`、
  `tests/services/runtime-host-quiescence.test.ts` 及其 lib 产物。语义＝宿主子代理 drain 接口改名兼容：
  新 `drainChildren` 优先，旧 `drainContinuableChildren` 回退；调用改为 `.call(host.subagents, …)` 保证 this 绑定。
- 与候选树该文件逐行 diff 仅这 3 处，基线相同，无其它业务语义。已按行为移植（src + 各自参数化用例）。
  复跑 `tests/services/runtime-host-quiescence.test.ts`：**16/16，exit 0**（`master-resume-20261127/quiescence.log`）。
- jsdom 环境：仅在 `/private/tmp` 恢复 lock 精确版本 25.0.1（480/480 文件哈希匹配，60/60 依赖闭包缓存 SHA512 一致），
  用 bare-jsdom 模块定位把 Vitest 的 `jsdom` 导入路由到临时副本；共享 node_modules、package、lock、仓库文件均未改。
  原损坏安装原样保留（`before.log` 复现 `Cannot find module './jsdom/living/generated/utils.js'`）。
- 恢复后暴露**真实缺陷**：`client/WorkflowRail.tsx` 的 reopen/merge 成功自动关闭定时器在组件卸载后仍触发 setState，
  jsdom 环境下抛 unhandled error（`window is not defined`），client 9 文件虽 134/134 通过但进程 exit 1。
  已修：两个成功回调的定时器登记到 ref，并在卸载 effect 中 clearTimeout；不改变交互语义与文案。
  复跑同一 9 文件：**Test Files 9 passed / Tests 134 passed，Errors 0，EXIT=0**
  （`master-resume-20261127/client-after-fix.log`，NODE_OPTIONS 指向临时 loader）。
- 该缺陷属既有未覆盖问题（此前 jsdom 不可用导致 9 个 client 套件从未真实运行），不是本次融合引入。
- 独立新鲜验证：G2 16/16、admission真实子进程28/28、fixture全部10消费者321/321、typecheck/diff-check exit0；DT/W3前两次22/23因同一DT rework原10s超时，focused1/1耗时9218ms，最终完整串行23/23耗时5555ms，全部原日志保留。资源争用仅推断，待分段取证，不改阈值或继续刷绿；新5格事实强度经逐格审查认可，测试时序稳定性另列风险。

### 2026-11-27 用户新授权：legacy 分层退休

- 范围：只调整原第②项与 IMPLEMENTATION §11 的历史数据口径；其余七项、G2 冻结分母、W3.0 原 20 入口/31 单元/11 边分母及 21 Host-only W5 要求不变。
- 完整终态 legacy：必须有明确终态事件、必要人工验收/合入已满足、无 active attempt/session/心跳/待发布/uncertain publication/待处理 blocked/interrupted，且历史 replay 完整成功。保留只读查看与回放；不提供执行、重派、重试、恢复或活动写入。
- 异常未完成 legacy：非终态或无法证明终态，包括 blocked/interrupted/failed/ready/running、重试耗尽、stale/孤儿、缺批准/交付、publication uncertain、身份无法闭合。默认看板/活动投影/调度/恢复/重试/工具执行面剔除；原始事件保留并通过派生分类/只读取证查询；不新增持久事件或状态机。
- 旧 V2 链：policy=10、历史版本或缺失新字段不自动判 legacy；按真实协议、身份和持久事实判断，不补假 anchor/approval，不擅自归档。
- W3.0：既有分母不变，新增 legacy-retirement 分类分母。W3-G0 分层为完整终态只读、异常未完成统一拒绝、V2 合法放行；F2 只保留完整终态所需 reader/types/UI 映射，异常执行专用分支消费者清零后删除。
- 测试迁移：新增完整终态只读回放、异常未完成默认不可见、异常未完成全执行入口拒绝且副作用 0；旧执行测试改为拒绝/排除断言，保留覆盖强度，不 skip/todo/删断言/缩分母。按钮隐藏或文案删除不能替代执行封口。
- 文档：原 IMPLEMENTATION 已加入 §11.0 授权修订并同步 W3.0/W3-G0/W3/F2/验收指标；不另建实施计划。原始 event log、seq、refs/digest 和完整终态旧 handoff 原文保留。
- 取证基线：`/Users/jc/.dsh/storages/kanban/events.jsonl` 当前 2,451 条事件、21 条链、0 坏行；仅复制到 `/private/tmp` 分析，未改生产。legacy-retirement inventory 正由独立只读审计者生成，路径 `/private/tmp/dsh-v2-resilience-xbisgw8r/legacy-retirement-20261127/`。
- 当前门禁：G2 仍为 21 CLOSED / 38 PARTIAL / 4 OPEN（42 非 Host 未闭合），W3 源码清退尚不能启动；legacy 分层口径已生效，不改变 G2/G3.0 放行条件。
- **分层盘点已完成（只读，源码退休尚未启动）**：`legacy-retirement-20261127/{report.md,legacy-retirement-inventory.md,.json}`。生产快照 2,451 事件 / 21 链 / 129 任务；12 完整终态 legacy、6 异常未完成 legacy、3 旧 V2、unknown 分类 0。完整终态/异常/旧 V2 逐链清单、terminal seq、活动入口、副作用、只读取证、decoder/types/UI 映射与 31 单元兼容矩阵均已登记。
- 减负裁决：当前可立即删除执行单元 **0**；目标可移除上限 **18**（当前实现 0，不是完成率）。31 单元当前为 2 retain / 19 migrate / 7 exit-active-surface / 0 deletable / 3 unknown。可迁走 fixture 文件目标上限 29；原 132 文件 / 2849 用例及 W3.0 20 入口 / 31 单元 / 11 边分母不变。
- 入口现状仍为 1 sealed / 16 pending / 3 unknown。新发现异常链 `ch_1_mvuksyb9` 在生产日志中仍被 I19 startup re-wake 实际唤醒；完整终态链终态后无 heartbeat/claim/建卡/runtime/publication/acceptance 活动。3 条旧 V2 均有 V2 创建协议、checklist v1、v2Acceptance 与 runtime adoption，不因 policy=10 自动归档。
- 测试迁移分母：no-chain-retain 67 文件/1214 用例；mixed split 13/666；versionless migrate 23/376；legacy-named convert 6/371（49 个 legacy 命名）；V2 retain 23/222。异常执行测试须改为拒绝/排除断言，完整终态须新增只读 replay，不得 skip/todo/删断言。
- 证据指纹：inventory JSON SHA-256 `52c7f2b64c87e4280abfc70144452b5db213e36c4513201a514622eb702f950e`，Markdown `edd95155e10a8ea98b4cb9d7f86990736b00ef2b956f3218f65e88d890c7c676`；原始快照 SHA-256 `425b01d62ce76711a4c7fcbea8c0e64585ce0c07875976d15bcf215197ef8677`。
- 当前裁决：分类盘点 PASS；源码退休 BLOCKED，必须继续等待 G2 非 Host 全闭合、G3.0 及统一 gate 设计接收。下一步优先封 I19，但不得绕过门禁提前改源码。
- 审计完整性复核：JSON 严格解析通过、错误数组空；12/6/3 计数，21 个 chainId 唯一且三类交集为 0；20 入口 / 31 单元 / 132 文件 / 2,849 用例；Markdown 表格坏行 0、代码围栏成对。该结论只绑定上述固定快照。
- **live 增量待复核**：固定快照后 `/Users/jc/.dsh/storages/kanban/events.jsonl` 持续增长，新增事件均属旧 V2 `ch_1_mwxcedmc`；未加入 21 链固定分母。W5/真实链验收或构建前必须重新只读快照、核对末 seq/hash 并增量分类，不得把旧快照“12/6/3”直接冒充实时状态。

### 2026-11-27 D 中断→V→DT 跨入口包（实施完成，独立审查中）

- 唯一写入者报告：`/private/tmp/dsh-v2-resilience-xbisgw8r/main-fusion-20261127/d-wait-round3/report.md`；实际 diff 1,056 行、SHA-256 `5080f0e4afd8a6b5547a067596815ba8a9626ef15fdcc4685ce14e2df6e3496c`。
- 业务行为：真实 V2 D phase admission + 临时 Git/runtime interrupt；两次 V wake 的 DT tool/admission/create/followup 尝试均为 0。独立正例通过真实 RED/GREEN 进程与正式 D completion，恰好创建一张父卡正确 DT，callId/admission/round 持久绑定；replay 和额外 wake 不重复。
- 根因：此前 `260/261` 唯一失败并非业务/fixture；沙箱生产 session admission 的 `/bin/ps` 进程身份探针失败，使 W3 在 gate 前中断。提权隔离复跑时 gate spy 正常调用，W3=ready、attempt=reserved、无中断。未保留任何 admission/gate mock。
- 本轮实际修复仅补 `admittedDCompletionFixture` 已支持但漏声明的 `executionRunner` 选项类型；TS2353 红测后 typecheck exit 0。业务 RED 仍引用原 `red-confirmed.log` 的 `1 failed | 1 passed (2)`，未重造或弱化。
- 原始结果：目标 `2/2` exit 0；9 文件回归 `263/263` exit 0；typecheck 空输出 exit 0；`git diff --check` 空输出 exit 0。日志 `main-fusion-20261127/d-wait-round3/logs/`。
- 未验：真实 DSH Host/transport、候选 lib 加载、真实 remote KB/生产仓库、人工验收/合入；不据此宣告 G2/G3/W3/R20/build/W5 完成。当前已派未参与实现者复核，审查报告目标 `main-fusion-20261127/d-wait-round3-review/report.md`。

**独立审查已收口：PASS WITH FINDINGS（Critical/High=0）。** 报告 `main-fusion-20261127/d-wait-round3-review/report.md`。

- 独立复跑：D 目标 2/2；9 文件 263/263；13 个 fixture 消费者 362/362；均 exit 0。reserved W3 在沙箱 1 failed/107 skipped，提权隔离 1/1，直接 `/bin/ps` 探针沙箱 EPERM、提权成功，确认环境根因。TypeScript 直接入口 exit 0；`npm run typecheck` 仍因 .bin 缺 tsc exit 127。候选相关 diff-check exit 0。
- 业务裁决：中断 D 的 DT tool/admission/create/followup/round 尝试为 0；合法完成 D 恰好一张父卡正确 DT，callId/admission/round 持久绑定，replay/额外 wake 无重复；未发现 D 行为弱化。
- Medium 1 已裁决：证据措辞改为“Host scheduling/transport/shell ports 与 callId 受控；phase model、admission、service projection、completion gate、真实 RED/GREEN 子进程和注册 kanban_create 为生产路径”。不得称为无 Host mock 或真实 Host 验收。
- Medium 2 已裁决：原 4 文件 actual-complete.diff 仅是本包窄 diff，不是整工作树 manifest；必须另列完整候选 worktree diff，并显式登记 `v-orchestrator.ts` prompt 渲染变化及 `v-orchestrator.test.ts` 对应迁移。整工作树差异归属其它已实施包，不代表本包新增。
- Low：最终证据包须使用可直接复现的 `node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit`，不能宣称 `npm run typecheck` 通过；reserved W3 的临时诊断已删除，保留沙箱失败/提权通过原始日志作为独立根因证据，最终报告须披露该诊断载荷未留存。
- 包状态：业务实现/自动化 PASS；上述 Medium 为报告/清单披露项，不改源码。下一动作是生成窄 D diff 与完整候选 worktree manifest，待 legacy 审计和 docs-only 持久载体裁决后一起进入构建前门禁。
- 完整候选 worktree manifest 已生成：`main-fusion-20261127/worktree-manifest-20261127/`。当前 141 行 status、117 文件 tracked diff stat、11,774 行 tracked.diff、25 个未跟踪文件；manifest 明确区分窄 D 包与其它既有包，不用四文件 artifact 冒充整树。

### 2026-11-27 docs-only / approved-gap D 完成闸：设计审计完成，持久格式待裁决

- 审计报告：`/private/tmp/dsh-v2-resilience-xbisgw8r/docs-only-design-review/report.md`。裁决 **BLOCKED，main 补丁不可原样移植**；候选源码、lib 未改。
- 当前缺口层：候选 `src/services/kanban-provider.ts` 在零 automated item 时仍返回 `green-verification-unavailable`；`src/domain/kanban-service.ts` 仍要求非空 GREEN run set。失败发生在工具执行前的 gate 判定，不是模型字段诊断或命令运行后。
- 权威归属：policy/plan、gap 批准、worktree/commit/base/diff、automated runs/assessments、docs scope 与 approved-gap 验证由系统持有；模型只提交 `tdd.items[]`、selectedFiles、analysisEvidenceRefs，不能提交系统验证结论。
- main 可借鉴：trusted Git diff、docs evidence 与 RunRecord 分离、绑定 policy/plan/item/commit/base/artifact、完成时重算 diff。main 缺陷：mixed automated+docs 不生成 docs 证据；纯 approved-gap 无路径；automated+approved-gap 仍只校验模型字符串；越界中间态仍标 satisfied；session/base/item/gap digest stale 校验不全；空 diff 可 satisfied；scope 记录早于 lint 持久化；新增 `contract/docs-verified` 事件与索引超出原计划边界。
- 最小等价载体：复用既有 `task/gate-passed` + `ContractArtifactStore`，不新增事件/索引，但需扩展版本化 payload：`evidenceVersion`、`deliveryEvidenceRef`、`evidenceKinds` 和 `dsh-delivery-evidence/v1` artifact。统一 envelope 覆盖 automated/docs-only/approved-gap，绑定 session/policy/plan/commit/base/diff/item/gap digest；reject/uncertain 不产生 accepted ref。替代方案为新增 `contract/delivery-evidence-recorded`，持久面更大。
- 副作用边界：pass 才持久化 accepted envelope、`task/gate-passed`，随后允许正式完成；可修正拒绝写既有 rejection，硬闸写 blocked；uncertain 只能留诊断，不得 accepted/gate-passed/completed。
- 验收矩阵已冻结 23 项：纯 docs（含空 diff、越界、base/session/commit 变化）、mixed docs+automated、纯 approved-gap、automated+gap、docs+gap、三类混合、policy/plan 修订、幂等、uncertain、重启 replay。必须先写正式 `completeTask` 红测，不能只测私有 `evaluateGateV2`。
- 未执行实施原因：扩展 `task/gate-passed` 公共持久 payload 或新增合同事件属于公共格式/持久语义变化，需用户批准；在批准前不写源码、不改权限矩阵/R20/既有七项业务语义。
- 本次审计原始测试只作参照：main docs 私有 gate 1/1；mixed coverage 3/3；main legacy docs 旧路径 1 失败（legacy-chain-read-only）；候选既有 lint/docs 路径各 1/1；两树 diff-check exit 0。main 绿测不计候选验收。

### 2026-11-27 H1-A checkpoint 单一权威回退（源码包 PASS，H1-B 未验）

- 根因：`resolveRecoveryFacts()` 只从 `contracts.recoveries` 派生 checkpoint；真实 current interruption/合法 continue receipt 已持久化却显示 `checkpoint=unknown`。
- 实现：`src/dispatcher/contract-view.ts` 以 revision checkpoint → current interruption → 当前 round 的合法 continue receipt → null 的单一优先级选择；checkpoint、nextAction、checkpoint 专属 sourceRefs 由同一获胜来源统一派生。previous interruption、跨 task/chain/round、无来源均 fail-closed；`recovery.status` 原 block/failed/unblocked 语义未改，纯 runtime interruption 仍为 `unknown`。
- 未新增持久事件/字段、公共 API、依赖、状态机、权限/R20 或阈值。测试在 `tests/dispatcher/g2-non-host-evidence.test.ts` 与 `tests/dispatcher/continuation-note.test.ts` 覆盖真实 `KanbanService` + `FileEventStore` + `interruptRuntime` / `continueFromBoard`；未合成 checkpoint。
- 实施原始结果：RED 3 failed / 4 passed / 16 skipped exit1；目标 7/7；完整 G2 23/23；continuation 20/20；DT/W3 23/23；回归 203/203；typecheck/diff-check exit0。
- 独立审查 Round1 BLOCKED（status 越界、sourceRefs 混源、证据清单）；Round2 修源码后 PASS WITH FINDINGS；Round3 补 stale receipt 精确 refs 与唯一 hash 清单后 **PASS，Critical/High/Medium/Low=0**。报告 `h1-checkpoint-fallback-review-round3/report.md`，实施证据 `h1-checkpoint-fallback/round3/report.md`。
- 主控亲跑：G2+continuation+DT/W3 三文件 **66/66 exit0**；prompt-attention+v2-revision+runtime-resume+contract-view+v2-resume-basis 五文件 **203/203 exit0**；typecheck 无输出 exit0；相关 `git diff --check` 无输出 exit0。
- 状态：H1-A 源码/自动化可接受。`lib` 未构建、DSH 未加载、无真实链；H1-B 五格、完整 G2 及 W5 仍未闭合，不能把本包绿测换算成 G2 PASS。

### 2026-11-27 G2 剩余非 Host 逐格分类（只读审计）

- 报告：`/private/tmp/dsh-v2-resilience-xbisgw8r/g2-remaining-triage/report.md`。冻结口径不变：21 格 / 599 facts / 84 gaps = 63 非 Host + 21 Host；当前仍 21 CLOSED / 38 PARTIAL / 4 OPEN。
- 42 个未闭合非 Host 格逐项覆盖，自动核对 42/42，missing=[]、extra=[]。分类：33 格只需测试/fixture 生命周期组合；1 格 D H1 需测试 + selector 加固；8 格必须生产绑定（PT artifact 3、D delivery coverage 2、D execution obligation 3）。角色分布 P12、PT8、W2 7、D9、DT3、W3 3。
- 工作包：T1 P 生命周期、T2 PT/W2/W3、T3 D/DT、T4 H1 五角色；S1 PT artifact、S2 D coverage/obligation、S3 revision selector 串行源码。T4 的 P/PT/DT/W3 可先补真实 interrupt/continue 证据；D 不能只补单修订测试。
- D H1 新增风险：同一 D task 可多次申请 revision，`contract-projection` 保留多个 requestId checkpoint，而 `contract-view.ts` 当前取 Map 中第一个匹配项。旧 `activated` 可能压过后续 current interruption 或新 revision；需 selector 与完整链证据，不能以 H1-A fallback 关闭。
- 所有关闭仍要求目标 role/mode/scenario、生产持久关系、snapshot 读回、exact prompt/接收器值、至少一反例；禁止 spread、手写 lifecycle、仅 resume=true、合成 checkpoint、unknown/missing 冒充证据。21 Host-only 留 W5。

### 2026-11-27 G2 T1 生命周期测试包（独立审查部分放行）

- 新增 `tests/dispatcher/g2-lifecycle-evidence.test.ts`，9/9；相关四文件 58/58；typecheck/diff-check exit0。独立审查当前快照 `b466f3…` 复跑 9/9，确认文件无 skip/todo/only。
- 独立审查确认 W2 四格可关闭：`R-w2.target.page-path@w2/initial`、`R-w2.receipt.publication@w2/initial`、`R-w2.target.page-path@w2/rework`、`R-w2.receipt.publication@w2/rework`。证据：真实 phase admission + publication service write/readback、snapshot 持久 record、exact pagePath/verified digest，并排除 initial/rework 混用与 missing。
- 未放行：`F12.revisions.rework-guidance@w3/rework` 缺 foreign/old guidance 独立负例；`F20.checkpoint.recovery@d/resume` 的用例标题声称 approved/ready prompt，但实际只断言 requested/rebound/activated，且用 `buildContext(..., true)` 与直接 `recordRevisionActivation` 代替真实 pre-step，缺多 revision 选择器反例。两格按审查保持 PARTIAL/OPEN，已派 T1 round2 定向修复。
- 阶段报告原哈希/行数已过期（实施报告 `aec756…`/1744 行，审查快照 `b466f3…`/1755 行）；最终必须重新冻结哈希并重跑。P rework 曾出现一次默认 10 秒超时，当前复跑通过，作为资源时序风险保留，不调阈值掩盖。
- 报告：`g2-t1-lifecycle-evidence/stage-report.md`、`g2-t1-lifecycle-review/report.md`。冻结 G2 账本尚未由主控更新为 25 CLOSED，待 T1 round2 和 S1 复审后统一重算。

### 2026-11-27 G2 S1 PT artifact location 绑定（实施完成，独立审查中）

- 实施：`src/dispatcher/contract-view.ts` 从 `resolveCurrentReviewTarget` 当前 producer P 的 handoff 读取首选 `artifacts_path`，校验绝对/规范/非空/无 NUL/位于 chain workspace，并加入现有 `RoleContractBinding.artifactsPath`。`src/domain/role-contract.ts` 禁止空/非法 `artifacts_path` 静默回退历史 `reviewPage`。无公共 schema、事件、持久字段、权限/R20/阈值变化。
- 验证轨迹保留：初次 6 文件回归 71/72（g2-non-host PT producer fixture 错配）；实施者修正测试关系后 `/private/tmp/dsh-s1-target-regression-final.log` 6 文件 72/72 exit0；contract-view + pt-reviewpage-single-source 100/100 exit0；typecheck/diff-check exit0。最终关键哈希 `contract-view.ts=87710db0…`、`role-contract.ts=7326d1fd…`、`g2-pt-artifact-binding.test.ts=85121469…`、`g2-non-host-evidence.test.ts=b8c0ede0…`。
- 建议关闭 PT artifact location 三格（initial/rework/resume）；独立审查进行中，未审查前不升格。历史 reviewPage 仍由 receiver 兼容，但不作为 prompt known binding。`lib` 仍未构建。

**S1 独立审查与主控复跑。** 审查报告 `g2-s1-pt-artifact-review/report.md` 为 PASS WITH FINDINGS，Critical/High/Medium=0；PT 三格独立支持 CLOSED：`R-pt.receipt.review-artifact-location@pt/initial`、`@pt/rework`、`@pt/resume`。审查确认 binding 只来自当前 plan producer handoff，空/相对/非规范/越界/错 producer fail closed，历史 reviewPage 仅 receiver 兼容，未改 schema/事件/持久字段/权限/R20/阈值/skip。宽回归唯一失败是既有 DT rework 10s 超时，隔离还原 S1 源码仍 10.069s 超时，非 S1 回归。主控亲跑：PT target 6/6 exit0；contract-view + pt-reviewpage-single-source 100/100 exit0；typecheck 与 git diff --check exit0。三格可用，但冻结账本等 T1 round2 后统一重算。

### 2026-11-27 G2 冻结账本统一重算（非 Host 29/63 CLOSED）

- 主控复跑与独立复审后，新增关闭 8 格：
  - W2 4 格：pagePath/receipt × initial/rework，独立确认真实 publication write/readback、snapshot record、exact prompt 与 initial/rework 排除。
  - PT artifact 3 格：initial/rework/resume，当前 producer handoff 唯一 `artifacts_path`，路径边界与错 producer fail closed。
  - W3 guidance 1 格：`F12.revisions.rework-guidance@w3/rework`，acceptedReview/delivery/references/guidance 同源；fail-closed 和同名 issue 反例通过。
  - D checkpoint 1 格：`F20.checkpoint.recovery@d/resume`，生产 resolver→recovery ports→approveAndResume→agent/pre-step 真链；多 revision/current interruption 反例 RED→GREEN。
- 当时记录的快照数为 **29 CLOSED / 30 PARTIAL / 4 OPEN**；2026-11-30 精确行核算发现该增量少计 1 个 CLOSED，当前数值见本文最终账本裁决。分母始终不变：21 格 / 599 适用事实 / 84 缺口＝63 非 Host + 21 Host。
- 关键源码：`src/dispatcher/contract-view.ts` 当前 SHA-256 `fdd589b0c8170cb6059ea4b964379125b460a16f8cf264c1bba34664d29a737d`。W3 guidance 同源 + D selector 均在此文件中；selector 按当前 task 绑定、current interruption 优先、多 revision 非终态优先。`src/domain/role-contract.ts` PT artifact fail-closed 保持 S1 哈希。
- 独立复审：W3 `w3-guidance-source-review/report.md` PASS WITH FINDINGS；D `d-checkpoint-selector-review/report.md` PASS WITH FINDINGS。无 Critical/High；Medium 为 D foreign 反例只覆盖同 task foreign candidate，属补强建议，不反证已关闭格。
- 主控复跑：g2-non-host 23/23、contract-view+v2-revision-request 105/105、S1 target 6/6、S1 contract/单源 100/100、typecheck/diff-check exit0。D 正例在并发全文件时出现一次 10.329s 超时，focused 2.86s 通过；作为既有资源时序风险保留，不调阈值。
- 未验：`lib` 未重建；无 DSH profile reload、真实 Host tools.restrict、同链 live 证据、人工验收/合入。账本更新只代表非 Host 源码/自动化证据。

## W3-G0 统一 gate 复审（2026-11-27，主控记录）

- 复审 `/private/tmp/dsh-v2-resilience-xbisgw8r/w3-g0-gate-rewrite-review/report.md`：BLOCKED。上轮 3 Critical、3 High 主语义已关闭；gate 27/27、typecheck exit 0、diff-check exit 0。
- 剩余两项 gate 权威 High：chain-create 仍复刻 `KanbanService.createChain` 的部分 admission 策略，可能与 receiver 形成双权威；`LegacyExecutionGateInput.classification` 仍可传裸对象，调用方可伪造 `old-v2-legal`。
- 第三项 High 是 W3-G0 逐入口接线与七维零副作用证据未做，属于后续接线批次工作。当前严禁进入 W3 legacy 执行清退，也未宣称 G3-G0。
- 处理顺序：单写入者先修 gate 权威，复审通过后再按 I19/I04/I05/I07/I08/I09 等高副作用入口分批接线，每批独立审查与主控复跑。


### W3-G0 gate 权威三次复审（2026-11-27，主控记录）

- 二次实施最终稳定版：`src/domain/legacy-execution-gate.ts` 删除全部可封存 classification/chain-create verdict；公共 gate 的 chain-create 恒定 fail closed；task 跨链身份已校验；gate 从同一 snapshot 的 `classificationFacts` 每次重算，不再复用旧结论。
- 最新独立复审 `/private/tmp/dsh-v2-resilience-xbisgw8r/w3-g0-gate-authority-fix2-review/report.md`：仍 BLOCKED。前次 chain-create 公共伪造面、跨链 task 两项 High 已关闭；机械验证 125/125、typecheck 0、diff-check 0。剩余 High 是 `classificationFacts` 仍为 caller 可构造的普通 Map，纯 domain API 无法证明事实来自 receiver；只读探针自造 chain/task 和 trusted facts 取得 ADMIT。
- 裁决：停止继续在纯 domain gate 内加深封装。下一步改为 receiver adapter 接线包：由真实 receiver 从自身 snapshot 派生 classification facts 并以受控 provider 传入，公共 gate 无受控 provider 时 fail closed；第一包针对 I19 startup re-wake 与 I04 EventWaker，并带七维零副作用证据。当前仍不得宣称 G3-G0 或开始 legacy 执行清退。


## W3-G0 gate 权威与信任根修复（2026-11-27，主控记录）

- 前次复审 BLOCKED 的 chain-create verdict 伪造已关闭：公共 gate 的 chain-create 面恒定 refuse，唯一创建权威保留在 `KanbanService.createChain`；不擅自禁止 legacy 新建业务语义。
- 显式 `chainId` 与 snapshot task 跨链冲突已关闭：显式链与解析任务链不一致时 refuse；task-only 正向保留。
- 分类信任根修复完成：gate 不再接受裸 `classificationFacts` ADMIT；只接受由 `createLegacyClassificationSource` 登记且与当前 chains/tasks/facts 同一对象引用的可信 source。复制 source、source/snapshot 不一致、无 source 的伪造 facts 均拒绝。
- 实施验证：gate + kanban-service 127/127、exit 0；typecheck exit 0；diff-check exit 0；报告 `/private/tmp/dsh-v2-resilience-xbisgw8r/w3-g0-gate-trust-root-fix/report.md`。独立复审进行中，未通过前不接线生产入口。
- 仍待：信任根独立复审 → 高副作用入口 I19/I04/I05/I07/I08/I09 分批接线与七维零副作用 → 其余入口 → G3-G0 → W3 执行清退。

## I19 startup re-wake 尝试（2026-11-27，未验收）

- 暂停前工作树出现 `src/dispatcher/reconcile.ts` 与 `tests/dispatcher/startup-rewake.test.ts` 的 I19 接线改动；实施报告未生成，不能记包完成。
- 原始定向日志 `w3-g0-i19-wiring/final-targeted.log`：2 文件 34/34，exit 0；只覆盖启动重唤醒与 gate 单测。
- 独立审查 `/private/tmp/dsh-v2-resilience-xbisgw8r/w3-g0-i19-review2/report.md` 判 BLOCKED，3 项 High：公开 adapter 可用同一 allowlist 字符串自封；startup V2 正例被改成拒绝；缺七维前后副作用快照。实施 typecheck 日志早于当前源码快照，不能作为当前编译结果。
- 主控 fresh typecheck：`tsc -p tsconfig.json --noEmit` exit 2，10 条诊断均在 `src/domain/legacy-execution-gate.ts`、`tests/domain/legacy-execution-gate.test.ts`、`tests/dispatcher/startup-rewake.test.ts`；S2 文件无诊断。I19 source diff 未验收，不纳入候选。
- 该 2026-11-27 I19 checkpoint 记录的 G2 为 29/30/4；其后的 pre-P strict ledger 为 35/24/4。当前 36/23/4 见 2026-11-30 P T1 复审更新。G3.0 未通过，W3 legacy 清退仍停止。

## G2 S2 earlier implementation checkpoints（historical; superseded 2026-11-30）

- HEAD `19b64de6121b8af202471ca67683eae86b667c22` already contains `dPlanObligationFacts` and the target test; the following bullets record the earlier checkpoint only.
- 独立审查 `/private/tmp/dsh-v2-resilience-xbisgw8r/g2-s2-d-plan-obligation-review/report.md`：PASS WITH FINDINGS。审查复跑 3 文件 103/103；全量 typecheck exit 2，10 条诊断只在上述 I19 文件；diff/show-check exit 0。
- These initial/rework/resume synthetic-run findings were later closed by the real subprocess evidence and exact identity repair below. The resolver-level wrong-target boundary remains separately disclosed.
- The frozen denominator is unchanged at 21 cells / 599 facts / 84 gaps; use the later 63-row reconciliation below for current counts.

## 2026-11-30 G2 S2 最终证据与严格账本纠正

- 定向包只改 `tests/dispatcher/g2-s2-d-plan-obligation.test.ts`；没有生产源码、公共 schema、持久事件、权限矩阵或 R20 改动。实施报告与 RED/GREEN 原始输出：`/private/tmp/dsh-v2-resilience-xbisgw8r/g2-real-red-path-audit/implementation/`；identity/HEAD 修复报告与日志：`/private/tmp/dsh-v2-resilience-xbisgw8r/g2-real-red-path-audit/repair/`。
- D initial、系统创建的 rework、同卡 resume 三个正向场景都通过注册 `kanban_capture_tdd_red` 执行真实 Node assertion 子进程，并经过生产 ContractExecution、KanbanService 和 FileEventStore 持久化/重载。逐项断言 RunRecord 的 task/session、active policy/plan、item/obligation IDs、origin、requestId 及关联 system-adapter expected-red assessment；resume 还核对 request 到新 round/new attempt 的持久绑定，并验证 `redRun.after.headSha` 等于恢复 worktree 的实际 Git HEAD。
- 独立复审首轮为 PASS WITH FINDINGS；补齐完整身份元组和 resume HEAD 对账后，定向复审 **PASS**。最终报告：`/private/tmp/dsh-v2-resilience-xbisgw8r/g2-real-red-path-audit/repair-review/report.md`。合成 `fixture.appendRedRun` 仅用于“旧 RED 不得复用”的拒绝负例，不计作正向执行证据。
- 主控 fresh 回归 3 文件 **106/106，exit 0**，原始日志：`/private/tmp/dsh-v2-resilience-xbisgw8r/g2-real-red-path-audit/main-final/targeted-regression.log`。主控 typecheck exit 2，10 条诊断都在 I19 legacy gate/startup 文件，S2 文件无诊断；`git diff --check` exit 0。独立复审另复跑目标文件 **7/7、0 skipped，exit 0**。
- 独立逐行审计发现此前 29/30/4 将首批增量少计 1。冻结账本 21/38/4；新增 W2 4、PT artifact 3、W3 guidance 1、D checkpoint 1 后为 30/29/4；再加 D coverage 2 后为 32/27/4；再加 D execution-obligation 3 后，在 S2 收口时为 **35 CLOSED / 24 PARTIAL / 4 OPEN**。2026-11-30 P T1 独立复审随后关闭一格；最新 63 行 ledger 与算术核验见 `/private/tmp/dsh-v2-resilience-xbisgw8r/g2-ledger-current-20261130-p1/`。
- 冻结分母保持 21 格 / 599 条适用事实 / 84 个原始缺口＝63 个非 Host + 21 个 Host-only。该 S2 收口时有 28 条非 Host 未闭合；P T1 后续关闭一行，当前为 27；21 个 Host-only 留 W5。完整 G2 PASS 和正式默认 open 均未成立。
- Wrong-target 反例只覆盖 `resolveContract` resolver-level rejection，不代表完整 D service/tool receiver 证据。W3.0/G3.0 与 W3-G0 仍阻止 legacy 执行清退；docs-only/approved-gap 持久 payload 变化仍待用户明确授权；真实 Host/加载/人工验收/合入均为 pending-human/unavailable。
- 下一包按冻结账本继续 P lifecycle（T1）非 Host 缺口；开工前核对精确行与最新源码，再按单写入者、包后独立审查推进。源码冻结后由主控统一构建 lib；本测试包不触发构建。


## 2026-11-30 G2 T1 P lifecycle candidate（复审前快照，已由下节更新）

- Added untracked `tests/dispatcher/g2-p-remaining-evidence.test.ts`; candidate SHA-256 `06b540ecab4dc16fb3eef34626b7d7d4fe21b077015799f03ffa7cb369f8a899`. No source/schema/event/permission/R20 changes.
- Targeted P package + existing G2 lifecycle evidence: 2 files / 15 tests passed / exit 0; typecheck exit 2 with 10 diagnostics confined to pre-existing I19 gate/startup files; diff-check exit 0. Raw logs under `/private/tmp/dsh-v2-resilience-xbisgw8r/g2-p-t1/verification/`.
- Initial P formal completion successfully reads the canonical `artifactsPath/tasks.md`; missing-target and prose-only contents are each rejected through `completeTask`, leaving status running and writing no handoff, proposal or completion event. System-created P rework and current interrupt/continue prompt evidence are present.
- The fixture combines a low-risk P plan that was auto-adopted with a later PT failure against that same proposal; the production receiver then refuses rework plan replacement. No active-plan/rework checklist rows are promoted from this contradictory history. The report lists exact per-row candidates and retains remaining rows.
- At this checkpoint, independent review was pending at `/private/tmp/dsh-v2-resilience-xbisgw8r/g2-p-t1/review-brief.md`; ledger was 35/24/4. The later review and one-row controller promotion are recorded below.

## 2026-11-30 Main 修复融合对照表（第一项交付）

- 对照基线：main HEAD `bd1703216d5678542820ab1074f7da0df65a0689`（dirty，约 118 项状态）；候选 HEAD `19b64de6121b8af202471ca67683eae86b667c22`。候选 `src/` 没有本轮 dirty source diff。只读逐项报告：`/private/tmp/dsh-v2-resilience-xbisgw8r/main-live-diff-20261130/report.md`；main 未运行测试或 build，也未复制代码。本表映射到既有工作包，不另立计划。

| main 修复项 | 原工作包 | 候选当前判定 | 融合裁决与验收边界 |
|---|---|---|---|
| KB 保存回包、canonical page identity 与恢复 | W3-F1 | 缺失：仍按原始 path 字符串相等比较 | 移植同页规范化比较，前提为可信同域、当前仓库 checklist 命名空间、保存后同页内容回读确认；错域/错仓/错页/内容变化拒绝，无孤儿链卡或重复清单。真实保存回包驱动下一工具；本地草稿 ref 与远端 pagePath 按来源读取。 |
| descriptor 声明类型的传输归一化 | W1 / W3-C | 缺失 | 只还原 descriptor 声明且无歧义的类型；未知/非法值原样保留。preflight 与正式 complete 共用归一化，且转换不能让拒绝项通过；补真实正式接收器用例。 |
| D 字段精确错误路径 | W1 / W3-C | 缺失：部分 git delivery 错误仍归为泛化 `git` | 细化字段诊断到 `metadata.commit_hash`、`metadata.branch`、`metadata.worktree_dir`；不扩公共 schema、不收窄已批准字段语义。验证 descriptor、preflight、正式接收器的错误路径一致及合法 D 回归。 |
| 真实 `kanban_complete(dryRun=true)` 预算豁免 | W1 | 已等价：只接受实际调用参数中的布尔 `true`，无新增持久字段 | 复用候选已有生产工具/持久事件测试；保持身份、权限、终态及 unchanged-failure 限制。此前独立包证据在 `main-fusion-20261127/dryrun-port/`；当前 main 对照仅为静态确认，不能替代主控本轮复验。 |
| 同卡 rebind 与旧 attempt / callId | W3-E / W4 | 部分覆盖：有同卡已静默后的路径，缺跨卡拒绝等边界 | 只允许同一 task/session 且旧 attempt settled 后按正式流程重绑；旧 callId 映射和迟到结果仍绑定旧 identity。跨卡、旧 attempt 活跃、重复 callId 均拒绝或幂等，额外副作用为 0；不扩大 admission。 |
| D 未完成时 V 等待 | W3.0 / W3-B | 已等价：interrupted D 不触发 DT；合法完成只建一个正确父级 DT | 复用 `/private/tmp/dsh-v2-resilience-xbisgw8r/main-fusion-20261127/d-wait-round3-review/report.md` 与现有注册工具/持久 receipt 测试。证据覆盖生产编排/service 与受控 Host 端口，不是 live Host 验收；追加至完整候选 diff manifest。 |
| 恢复动作展示的适用条件 | W3-B / W4 | 部分覆盖，需核对每个动作与当前持久 identity/interruption/receipt | 只依据可验证的当前持久事实生成动作，服务端再次校验；不移植 main 新增 environment-continue condition 或 Host 缺席 quiescence（涉及新持久/Host 语义）。 |
| W2/W3 从持久发布回执补齐 completion 字段 | W1 / W3-C / W4 | 缺失：descriptor 仍要求模型回显完整 receipt | 先按 task、phase、sourceRefs、pagePath、digest 绑定 durable record，再由系统补缺字段；缺 record、跨卡、显式冲突均拒绝。禁止靠删必填或改公共 descriptor/schema 达成；若实现必须改变公共 required 输出，先列具体差异并停该子项。 |
| uncertain publication 恢复 | W1 / W3-C / W4 | 部分覆盖：现有证据偏向写成功后回读失败，缺写已落盘但响应丢失的完整反例 | 补 writer 已持久写入后抛错/响应丢失的正式入口测试；重试先核对 durable `written` receipt、sourceRefs、page 与 digest。精确匹配时只补回执、额外 write=0；冲突/不可读仍 uncertain、write=0。不能把当前 readback-loss 用例报告成 write-response-loss。 |

### Main-only 差异（本轮不移植）

- main 把所有 legacy 写权限冻结；本次批准范围只退休异常未完成 legacy 活动面，完整终态保留只读，旧 V2 必须按事实识别且不能由 `policy=10` 降级。执行 gate 按原 §11.0 分类实施，不照搬全局 legacy 禁写规则。
- main 为 docs-only/approved-gap 增加 `contract/docs-verified` 事件和索引；改变持久格式，当前 BLOCKED 记录列出的既有载体裁决未获授权，不实施。
- main 增加 environment continue condition、Host 缺席 quiescence、bash 写护栏与模型错误分类行为；分别改变持久/Host/权限/重试语义，不移植。
- main 改动 `kanban_complete` metadata schema 描述及 P/D 路径规则；这些公共 schema/字段语义不属于已批准差异，不移植。
- main 持久化 `runtime/tool-used.dryRun`；候选按真实调用参数同步裁决已满足批准语义，不加字段。

所有工具调用验收继续按同一 `callId` 对齐输入参数、返回、持久事件和最终状态。上述静态对照本身不计入代码行为验收；后续按工作包逐项红测、绿测、独立审查及主控复跑。

## 2026-11-30 W3-G0 分类信任根独立复审

- 最新独立报告 `/private/tmp/dsh-v2-resilience-xbisgw8r/w3-g0-gate-trust-root-review/report.md` 判 **BLOCKED**。此前裸 `classificationFacts` High 已关闭，但新只读红探针证明公开 `createLegacyClassificationSource` 可由 caller 用自造 chain/task/facts 调用并自封为 trusted source：`P3_OWN_SOURCE=ADMIT`，红测 `1 failed`。纯 gate/service 回归 `127/127`、typecheck exit 0、diff-check exit 0，不能覆盖此权威绕过。
- 代码修复需把 source 生成移入 receiver 私有信任边界：调用方不得同时构造 snapshot 与信任源。最小红测要求相同 caller-forged source 得到 refuse；保留旧负反例与合法 V2 正向。未通过独立复审前不得接线 I19/I04/I05/I07/I08/I09、不得宣称 G3-G0，也不得开始 legacy 执行清退。
- 本轮最新证据复核未改 `src/` 或 `lib/`；没有启动 DSH、没有真实 Host/生产链验收。W5 仍 pending-human/unavailable。

## 2026-11-30 G2 T1 P lifecycle 独立复审与主控裁决

- 独立复审 `/private/tmp/dsh-v2-resilience-xbisgw8r/g2-p-t1/review/report.md`：**PASS WITH FINDINGS，Critical=0，High=0**。只接受 `R-p.target.plan-coverage@p/initial` CLOSED；其余十行保留 PARTIAL/原状态。实施测试 SHA `06b540ecab4dc16fb3eef34626b7d7d4fe21b077015799f03ffa7cb369f8a899` 与报告一致。
- 主控检查实际断言并复跑：P candidate + `g2-lifecycle-evidence` **2 文件 / 15/15，exit 0，6.89 秒**。正式 `completeTask` 使用 canonical `artifactsPath/tasks.md`；缺目标和 prose-only 均拒绝且无完成/handoff/proposal，合法文件成功持久化。
- strict ledger 更新到 **36 CLOSED / 23 PARTIAL / 4 OPEN**，63 唯一行不变；分母仍 21 格 / 599 facts / 84 gaps = 63 非 Host + 21 Host-only。当前非 Host 未闭合 27；G2 源码实施放行仍 BLOCKED，W3.0/G3.0 未通过。更新账本在 `/private/tmp/dsh-v2-resilience-xbisgw8r/g2-ledger-current-20261130-p1/`。
- S2 单文件第一次主控复跑与 P reviewer 测试运行时间重叠，结果 6/7；D resume 用例在现有 10 秒阈值处失败（实际 10.457 秒）。不提高阈值；该重叠只能说明存在并发时序风险，不能单凭相关性断定因果。reviewer 退出后，聚焦 resume 1/1（1.47 秒）与完整 S2 文件 7/7（3.41 秒测试用时、4.66 秒总用时），均 exit 0。保留前一次超时记录，不隐藏。
- 主控 direct typecheck **exit 2**，10 条错误都在 `src/domain/legacy-execution-gate.ts`、`tests/domain/legacy-execution-gate.test.ts`、`tests/dispatcher/startup-rewake.test.ts`；P/T1 与 S2 文件无诊断。错误摘要和逐条输出在本轮执行记录，属于现存 W3-G0 阻塞，必须修复后才可源码冻结。

## 2026-11-30 用户批准：W3 按入口滚动清退

- 顺序裁决：不再要求全部 63 个非 Host G2 行和完整 G3.0 全表先通过才开始任何 W3 源码包。W3 每个独立入口在其自身 fixture 迁移、可信 gate/receiver、合法 V2 正向、异常 legacy 七维零副作用反向、历史只读与独立审查/主控复验完成后，可封口并清理其专用执行分支。G2 未解决但与该入口直接相关的事实必须随包处理；无依赖 G2 与 W3 包可并行。
- 全局结果不因顺序变化而提前达成：63 项非 Host 全部闭合、21 项 Host-only 真实 W5 证据、完整 G3.0/G3-G0、W3 全入口与删除分母仍分别核算；未齐不得宣布完整 G2 PASS、G3.0/G3-G0 完成、默认 open 或全计划完成。
- 调度规则：单一共享工作树写入者；每包实施后由未参与实施者独立审查，主控检查实际 diff 和原始日志并复跑门禁。单包 Critical/High、V2 回归、历史读取损坏或副作用不明只停止该包与依赖，不停止无关入口。I19 优先，但其信任根阻塞不冻结独立包。
- I19 startup re-wake 仍是最高优先入口；公开 `createReceiverClassificationSource` 信任根可被 caller 以伪造 facts 自封，I19 与复用该 trust seam 的 V wake/runner/watchdog 入口至少 I04/I05/I07/I08/I12 在 receiver-private 信任边界、合法 V2 正向和七维拒绝证据通过复审前局部 blocked。该缺口不阻止无依赖入口。
- W3.0 只读审计报告 `/private/tmp/dsh-v2-resilience-xbisgw8r/w3-rolling-audit/report.md`：20 entries / 31 units / 11 edges 冻结值与 1 sealed / 16 pending / 3 unknown 状态可复核；原 component fixture/unit/edge 清单和 132 raw Vitest lists 缺失，计数不得缩小且完整 G3.0 暂不能宣告。
- I15/W3-D（U27/U28/U30 退出 main-session live surface；U29 保留并拒绝 V2 direct amendment）已完成包级验收。正式 `registerMainSessionTools` 只注册 `spec_card_view` 与批准的 `kanban_approve_tdd_revision`；V2 直接旧修订在 service serialized boundary 拒绝，非 V2 修订兼容保留。旧消费者迁移为拒绝断言，核对事件、完整 SpecCard、blocked 状态及 FileEventStore 重放不变。独立 review 初次 1 项 Low（注册日志过时），修正文案后定向复审 PASS，无未决 finding。主控 I15 五文件回归 **322/322，exit 0**；`tests/dispatcher/v2-revision-request.test.ts` **20/20，exit 0**；日志修正后 `tests/tools/main-session-tools.test.ts` **58/58，exit 0**；`git diff --check` exit 0。独立报告、实现和迁移原始日志在 `/private/tmp/dsh-v2-resilience-xbisgw8r/w3-rolling-audit/i15/`。本包未构建 lib，也未验证真实 Host/历史整链回放。
- W4/W3-C uncertain publication：原 RED 证明 W3 changed-content retry 会把 writer calls 从 1 增至 2；本地实现只添加同任务/phase 的 pending W3 guard，W2 recovery 不变。两轮独立审查后为 **PASS**，无未决 finding。主控复验：`contract-publication-production.test.ts` **29/29，exit 0**；`tests/dispatcher/g2-lifecycle-evidence.test.ts -t 'publishes production-admitted W2 initial and rework cards with exact page and receipt facts'` **1 passed / 12 skipped，exit 0**；typecheck exit 2（10 条 W3-G0 gate/startup 诊断，无 W4 改动文件诊断）；`git diff --check` exit 0。实施、review、fix review 原始报告与日志在 `/private/tmp/dsh-v2-resilience-xbisgw8r/main-fusion-20261130/w-uncertain/`。
- npm Vitest 脚本因 worktree `.bin` shim 缺失报 `vitest: command not found`，已安装 Node 入口可直接运行。禁止为此安装依赖或修改 lock；用 `node node_modules/vitest/vitest.mjs` 记录真实测试结果。
- G2 `F07.task.body@pt/rework` + `pt/resume` 证据包（仅测试文件 `tests/dispatcher/g2-lifecycle-evidence.test.ts`）：首版断言按整段逐字包含持久 PT 正文，主控复跑 **RED（exit 1）**，差异为 renderer 的 `projectTaskBody` 把 task body 内标题降级（`##`→`#####`，上限 6 级，见 `src/dispatcher/contract-context.ts:135` 与既有规格 `tests/dispatcher/continuation-note.test.ts:275`），非标题行逐字保留。据此把断言口径改为规格化比较：非标题行逐字且有序相等，标题行只允许层级加深且标题文字相同，初始与续跑两份渲染结果要求一致，上一轮 PT 正文 `PT_INITIAL_EXACT_BODY` 与 `fixture.pt.body` 不得出现；resume 后持久 body 不变。分辨力检查：在 renderer 临时丢弃一行正文后新断言 RED（exit 1，明确指出缺失行），移除注入后 GREEN。**主控 fresh：`g2-lifecycle-evidence.test.ts` 13/13，exit 0；focused 用例 1/1，exit 0；`git diff --check` exit 0。** 未改生产源码（临时注入已移除，diff 仅测试文件）。**独立审查 PASS WITH FINDINGS，Critical/High=0**：审查对 renderer 做 5 个变异全部 RED（标题降级 +3→+2、去掉降级、丢一行正文、正文行重排、喂入外部 body），并排掉一个假阴性（把丢行变异放在只对两段合同副本区生效的 `contractRestatement` 里不红，挪到 `projectTaskBody` 才红），反证断言覆盖整个 body 而非局部。两条 Medium：M1 账本口径（候选同时覆盖 pt/rework 与 pt/resume）——主控裁定两行一起升 CLOSED 并显式记录，不静默留 PARTIAL；M2 续跑侧标题存在性靠等值传递 —— 已补：标题循环现在同时跑首轮与续跑渲染，补后 13/13 仍绿。Low：`+3` 偏移硬编码与既有规格 `tests/dispatcher/continuation-note.test.ts:284` 一致，属冻结门禁预期行为。**账本：38 CLOSED / 21 PARTIAL / 4 OPEN（25 行非 Host 未闭合），分母 21/599/84=63+21 不变，账本与算术核对在 `/private/tmp/dsh-v2-resilience-xbisgw8r/g2-pt-body-20261130/ledger/`。** 本包不构成完整 G2 PASS，不授权默认 `open`；21 Host-only 仍留 W5，真实 Host 工具面继承未证明。
- **I19 trust-root 缺陷已修复（源码）。** 原缺陷：导出的 `registerReceiverClassificationFacts` 只比较调用方传入的字符串 `adapterModule`，外部传入字面量即可登记伪造 facts 并取得 `ADMIT`。修复后的信任边界：① 登记函数降为模块私有；② 引入模块级私有 token `RECEIVER_TRUST_TOKEN`，`createReceiverClassificationSource` 必须携带该 token；③ token 只能由**已注册的活 KanbanService 实例**签发——`KanbanService` 构造时调用 `registerTrustedBoardStateOwner(this)`，该函数用结构校验（构造函数名 + snapshotSync/snapshot/contractIndexSnapshot 三个真实方法）拒绝任何外来对象，`issueReceiverTrustToken` 对非注册对象返回 undefined；④ 死代码 `trustedClassificationSource()` 已删除；⑤ `RECEIVER_ADAPTERS` 字符串白名单已删除（字符串凭证本身即缺陷）。**测试从「注入手写 facts」改为「注入能证明该类别的持久事件」**：`snap()` 走真实服务签发 token，由 gate 自行派生 facts，legacy / abnormal / unknown / legal-V2 四类各由对应事件流证明——自封路径在结构上不再可达。**新增防护用例** `refuses a caller that tries to self-seal forged classification facts`：外部对象拿不到 token、伪造 token 被拒、伪造对象无法注册为受信 owner、持有真 token 时伪造链仍因缺 `trustedAdmissionEvidence` 被判 `legacy-execution-disabled`。**分辨力检查：** 临时移除 token 校验后该用例 RED（1 failed），还原后 33/33 绿。生产路径同步：`startupRewakeExecutingChains` 改收活服务实例并用它换 token，无 token 时记录 `classification-source-untrusted` 并拒绝全部链；`assembly.ts` 传入 `kanban`。**主控 fresh：gate 33/33、startup-rewake 4/4、g2-lifecycle 15/15、kanban-service 96/96、v-orchestrator 107/108（唯一失败为既有 `binds W3 admission to the accepted round`，与本轮无关）；typecheck exit 0；`git diff --check` exit 0。** 未构建 lib，真实 Host/生产链未验。
- **I19 + gate 类型修复独立审查结论：PASS WITH FINDINGS（Critical/High=0，Medium 2，Low 2），四项发现逐条处置如下。** 报告 `/private/tmp/dsh-v2-resilience-xbisgw8r/i19-gate-review-20261130/report.md`。
  - **M1（trust-root 自封）——缺陷属实，本轮文档结论已更正，但缺陷本身未修，仍是 I19 的阻塞项。** 导出的 `registerReceiverClassificationFacts` 只比较调用方传入的字符串 `adapterModule`，该参数不是能力凭证；外部传入字面量即可登记伪造 facts 并取得 `ADMIT`。先前主控探针结论「自封路径已不可用」有误（探针未走该路径），PROGRESS/BLOCKED 已改为「trust-root High 仍然成立」。修复需让信任边界不可由 caller 构造（模块私有 + 非字符串凭证），属未完成源码工作。
  - **M2（I19 正向侧原本 RED）——已修。** 根因是 `reviewCompletionFixture` 默认把链的 `checklistContractVersion` 置为 null，而生产 `/openspec` 链固定为 1；legacy gate 只在 `executionContractVersion===2 && checklistContractVersion===1` 且存在 `contract/policy-approved` 事件时才认合法 V2，故真实 V2 链被判 legacy。修复：fixture 新增独立选项 `checklistContractVersion?: 1`（不改变既有 `checklistContract` 的连带语义），I19 正向用例改为交付真实 checklist 合同（真实 `tasks.md` + `checklistContract: { artifactsPath, tasksPath }`），该用例由 RED 转 GREEN（1 passed / 107 skipped，exit 0）。
  - **L1（`+expect` 残留字面）——已修。** `tests/dispatcher/startup-rewake.test.ts` 中一处 diff 标记残留已删除。
  - **L2（`oldPolicyVersion` 死字段）——已修，改为承载真实事实。** 该字段此前恒为 null、无人消费，「旧 V2 不因 policy=10 降级」没有任何代码保证；分类规格 `classification-spec.md` 明确它是 advisory evidence、`policy=10` 绝不构成 legacy 标记。现按持久 runtime round 的 `policySnapshot.maxCallsPerToolPerRound` 取该链历史最小值派生真实值，并补测试断言 `oldPolicyVersion === 10` 时分类仍为 `old-v2-legal`（分类判据不读该字段）。
  - **既有失败登记：** `tests/dispatcher/v-orchestrator.test.ts` 的 `binds W3 admission to the accepted round for a reserved attempt` 失败与本轮改动无关——已用 stash 还原本轮两文件改动复跑确认同样失败，属既有失败，不计入本轮回归。该还原操作已立即 `stash pop` 复原，工作树改动完整。
- **I19 startup re-wake 拒绝侧证据已补（仅测试文件 `tests/dispatcher/startup-rewake.test.ts`）。** 用真实 `KanbanService` + `FileEventStore` 造一条异常未完成 legacy 链（不传 `executionContractVersion`/`checklistContractVersion`、无 V2 admission，规格卡批准后进入 `executing`，任务 claim 后 block，形态对齐生产 `ch_1_mvuksyb9`：executing + blocked 任务），断言 startup re-wake 拒绝且 reason 可审计为 `legacy-execution-disabled`、**不出现** `executing chain=` 日志、wake 回调零调用；并逐维核对拒绝前后 chain/task/event/specCard/handoff/auditWarning/attempt/launch/interruption/currentByTarget/publication/pendingPublication/heartbeat/session 全部不变；再用 `FileEventStore` 重放同一事件日志验证重启后仍拒绝。**过程中修正两处真实错误**：① legacy 链创建后状态是 `planning`，须经 `approveSpecCard` 才进入 `executing`，否则根本不会进入 `collectExecutingChains`；② 首版断言只检查 `wake` 未被调用，无法区分「gate 拒绝」与「wake 空转」，改为记录 wake 实参并断言为空数组。**分辨力检查：** 在 `src/dispatcher/reconcile.ts` 临时把拒绝分支短路为 `false && ...` 后用例 RED（`woken` 出现该 legacy chainId），还原后 4/4 绿，`git diff --stat` 确认 `src/dispatcher/reconcile.ts` 无残留改动。**主控 fresh：startup-rewake 4/4，exit 0；四文件回归 144/144，exit 0；typecheck exit 0；`git diff --check` exit 0。** I19 的合法 V2 正向已有生产证据（`tests/dispatcher/v-orchestrator.test.ts:2601` 走真实 `service.snapshot()` + `wakeV` + 持久化 W3 卡），但该入口尚未由独立审查复核，故 I19 仍未宣告封口。
- **W3-G0 gate/startup 类型错误已修复，typecheck 由 exit 2 变为 exit 0。** 根因是三处结构错位，不是行为问题：`oldPolicyVersion` 被写进 `creationProtocol` 内而接口把它定义为 `ChainClassHistoryFacts` 顶层字段（它正是“旧 V2 不因 policy=10 降级”的判据，属分类事实而非协议事实）；`PendingRunRecord.request` 是 `ResolvedRunRequest`，其 taskId 在 `request.request.taskId`，代码写成 `record.request.taskId`；`LegacyExecutionGateSnapshot` 三个字段全为必填而默认参数是 `{}`，故默认改为 `Partial<…>` 且取值加可选链，`LegacyClassificationSource` 的 `chains/tasks/classificationFacts` 改为 `Map` 以与受信源实际类型一致。测试侧同步：`chainCreate` 字段在 gate 恒定拒绝 chain-create 后已无意义，改为按 site/kind/chainId 与伪造 `v2Acceptance` 断言恒定拒绝；startup 夹具补齐 `specCards/handoffs/auditWarnings` 并显式标注只读快照 cast。**主控 fresh：typecheck exit 0（此前 exit 2，10 条诊断）；`legacy-execution-gate` + `startup-rewake` + `kanban-service` 130/130，exit 0；`git diff --check` exit 0。** 该修复只解决类型与结构一致性，未新增事件/状态机/依赖，未改权限矩阵或公共 schema。
- **I19 trust-root 仍可自封（更正先前错误结论）。** 先前主控探针结论「自封路径已不可用」有误：探针未走 `registerReceiverClassificationFacts` 这条路径。独立审查实测：`registerReceiverClassificationFacts` 是导出函数，守卫只比较调用方传入的字符串 `adapterModule !== 'src/dispatcher/reconcile.ts'`，该参数不是能力凭证；外部传入字面量即可把自己的伪造 facts 登记进 `trustedClassificationFactMaps`，gate 返回 `{"action":"admit"}`。根因与旧报告一致：身份校验无法证明事实来源可信。`trustedClassificationSource()` 全仓无调用点，是死代码。**该缺陷先于本轮 diff 存在，但本轮写进文档的「已封口」结论是错的，现已更正。** 修复方向必须让信任边界不可由 caller 构造（模块私有 + 非字符串凭证），属未完成的源码工作；I19 在此之前不得接线，也不得宣告封口。

## 2026-11-30 I19 第三轮修复：主控复核

- **信任根修复（源码已改，独立复审待回）。** `KanbanService` 在构造时把 event store 收进 ECMAScript 私有槽 `#snapshotEventStore`，基类 `snapshotSync()` 只从该私有槽读取；`evaluateLiveLegacyExecutionGate` 另外校验 service 原型必须是 `KanbanService.prototype`、`snapshotSync` 未被覆写、store 必须是未被改写的 `FileEventStore`（`instanceof` + 原型 + `readAllSync` 身份），再用基类读取器取状态；读取抛错即 fail-closed 拒绝。分类器与事实构造器已降为模块私有，`LegacyExecutionGateInput` 不再接受调用方传入的 `class`。**未新增公共 service/tool 方法、事件类型、schema 或权限变更**（`src/domain/kanban-service.ts` diff 仅 4 行：私有字段、构造赋值、一处读取替换）。
- **W3 admission 拒绝前移（源码已改）。** 只读 W3 blocker 从「session 持久化读取之后」前移到 runtime identity 校验之后、任何 `sessionPersistence.stat()` 之前；因此陈旧 W3 acceptance 下 `stat()` 不被触碰，也不会写入 blocked/interrupted 或改动 chain/task/attempt/current target/session/create/resume。原有的 create 前 race 复查保留。
- **门禁覆盖恢复并扩展**：live gate 行为 16 项 + 分类器 18 项；断言是真实断言而非用例名——完整终态 legacy 与异常 legacy/unknown protocol 在每个执行站点均被拒，open-mode V2 与 acceptance 创建 V2 被准入，任务/链 ID 冲突被拒，结构伪造、子类覆写与「伪造外壳 + 调用方真实 `FileEventStore` 承载合法 V2 事件」均被拒（该项即本轮 RED→GREEN 的反例）。
- **主控 fresh 复跑（原始输出在 `/private/tmp/dsh-v2-resilience-xbisgw8r/current-session-20261130/main-v-orchestrator.log`、`main-tsc.log`、`escalated/agent-runner.log`）：**
  - `legacy-execution-gate` + `startup-rewake`：**2 文件 / 40/40，exit 0**（22.45s）。
  - `v-orchestrator`：**108/108，exit 0**（14.22s）。
  - `agent-runner` + `session-admission-faults`（**提权复跑**）：**98/98，exit 0**（11.88s）。
  - `tsc -p tsconfig.json --noEmit`：**exit 0**（此前 exit 2 的 10 条 W3-G0 诊断已清零）。
  - `git diff --check`：**exit 0**。
- **沙箱 16 项失败的归因已证实为环境限制**：沙箱内 `agent-runner` 报 79/95，失败集中在跨实例 session admission，日志显示 `/bin/ps` 返回 `EPERM`；同一套代码提权复跑为 95/95 全绿。**不得据此改动 session-admission 逻辑或其重试/归属策略。**
- **状态：I19 源码与主控门禁已就绪，独立复审进行中。** 独立复审 brief 在 `/private/tmp/dsh-v2-resilience-xbisgw8r/current-session-20261130/i19-round3-review/brief.md`，报告回写同目录 `report.md`。复审结论到达前不宣告 I19 封口。
- **账本与分母不变**：G2 严格行账本仍为 **38 CLOSED / 21 PARTIAL / 4 OPEN**（25 条非 Host 未闭合，21 Host-only 留 W5）；本轮不涉及任何 G2 行。

## 2026-11-30 main 异常审计与「完成接收器降负」包（W3-C-ERGO）

- **主仓目标 session 的异常事实已对账**（来源：`/private/tmp/dsh-v2-resilience-xbisgw8r/current-session-20261130/session-issue-mapping/report.md` 与 `session-regression-audit/report.md`）：
  - `ch_1_mwt23i2x` / `t_1_mwz9npsw` 共 **8 次 `kanban_complete` 被拒**：`checklist-contract-required` ×1、`checklist-preflight-invalid` ×6、`delivery-required` ×1；其中 6 次的 `fields` 为 **空数组**，只有自由文本 `detail`，同一自由文本原因被重复记录 4 次——模型无法从反馈里学到该改哪个字段。
  - 该链 5 轮 attempt、4 次 continue，最终 `runtime/interrupted`（`tool-limit` ×3、`closeout-missing` ×2）；没有证据证明发生插件重启或 provider 故障（9 个 `turn/end` 错误码只有 `UNKNOWN`）。相关链的 `RATE_LIMIT`/`SessionAlreadyOwnedError`/stale-reclaim 不并入本链。
  - 该 worker session 158 对顶层调用、98 对 PTC 子调用；`runtime/tool-used` 只覆盖 94/158 顶层调用，PTC 子调用无独立 runtime tool 事件——**运行时工具账本不能代表完整工具副作用**，此边界不得在验收中夸大。
- **主仓另一条经验（2026-11-26 P 卡事故）**：宿主逐字段传 metadata 时会把数字与空数组字符串化（`checklistContractVersion:"1"`、`constraintIndex:"0"`、`bootstrap:""`、`policyRef.revision:"1"`），13 条预检错误里 11 条来自这一个传输事实，模型靠改自己的答案无法修复。
- **候选树对照结论（静态核对，非验收）**：候选**缺**传输类型还原、**缺**真实字段名切分（`missingChecklistContractKeys` 返回错误消息却被拼成 `metadata.${key}` 路径）、`validateGitDelivery` 仍返回泛化路径 `git`、**缺** W2/W3 发布回执由系统补齐；**已等价**的部分是布尔 `dryRun=true` 只读计数与 D 未完成时 V 等待。
- **本轮新增包 W3-C-ERGO**（映射既有工作包 W1 / W3-C / W4，不新立计划）：C1 传输类型还原、C2 真实字段路径、C3 D git 逐字段路径、C4 W2/W3 回执由持久记录补齐、C5 在预检与正式接收器共用同一还原入口。**约束**：不改公共 schema、不改 descriptor `required` 输出、不改权限矩阵、不新增持久事件/状态/依赖、legacy 行为不变。简报：`/private/tmp/dsh-v2-resilience-xbisgw8r/current-session-20261130/w3-c-ergo/brief.md`；实施分两阶段（PHASE 1 纯模块与逐字段诊断，PHASE 2 才动 `src/domain/kanban-service.ts`，避免与 I19 独立复审并发改同一文件）。

## 2026-11-30 后续跟进项（用户新增，本轮不实施）

- **中继任务恢复入口的方向性纠正。** 用户明确：当出现「中继」任务状态时，**不要**用 `/kanban-continue` 在主 agent 里对中继任务卡注入提示词来继续 running；应当在**对应角色卡自己的对话**里直接恢复 running 状态。用户判定当前形态反直觉，且不是当初的设计意图。
- **既有设计出处（说明该诉求与原设计同源，而非新需求）：** `docs/superpowers/plans/2026-11-18-d-test-method-alignment.md:23` 第 8 条（环境/方法不可用时「进入运行时中继」）、`personas/persona-d.md:12`（「进入运行时中断/中继等待用户选择」，不得把环境故障写成需求 blocked）、`docs/superpowers/specs/2026-11-19-environment-probe-auto-resume-design.md`、`docs/issue-checklist/2026-11-18-v2-blocked-recovery-audit.md:52,71,144`（缺可核查解除事实时保持中继/阻塞）。
- **当前实现事实（源码已证实）：** 恢复入口只有主会话一条——`src/tools/main-session-tools.ts:272-305` 的 `kanban_continue` 要求 human 顶层会话、精确 `/kanban-continue <chainId> task <taskId> interruption <interruptionId>` 用户 RPC 与宿主 callId；`src/services/runtime-control.ts:237-249` 要求 `chain.ownerSessionId === proof.sessionId`，即**角色会话无法作为恢复凭证来源**；恢复后由系统向角色 Agent 注入 environment-unavailable 恢复上下文（`src/dispatcher/contract-context.ts`，回归 `tests/dispatcher/continuation-note.test.ts`）。
- **登记位置：** `docs/issue-checklist/relay-resume-in-role-session-2026-11-30.md`，状态**待用户审阅**。本轮未改源码、未改测试、未改公共 schema / 权限矩阵 / 持久事件格式。
- **为什么不在本轮实施：** 让角色会话可恢复一张卡，会改变「谁有权恢复卡」的授权判定，并可能触及 owner 会话语义、续跑说明来源、W4 恢复摘要与 W1 真实停因保留，属于已批准八项决策之外的业务语义差异；待用户裁决触发形态（角色会话直接发言 vs 显式确认）、主会话 `/kanban-continue` 是否降级为兜底或移除、凭证来源方式，以及与看板 continue / Ask Me 批准路径是否统一为同一套同卡恢复流程。
- **已登记的同类排查待办（尚未取证）：** 看板侧 continue 入口是否同样只对 owner 会话开放；`kanban_approve_tdd_revision` 是否存在同类「主 agent 批准 → 注入角色卡」逆向操作；`watchdog.ts` / `stall-watchdog.ts` 的自动重唤醒是否会把中继卡拉回 running 而与「等待用户选择」冲突。

## 2026-11-30 W3-C-ERGO 完成接收器降负包（主控复验通过，独立复审在途）

- **实施者说明：** 本包的实施由**主控本人**完成，不是子智能体。原因是本轮子智能体通道连续被上游 502/限额打断（多次重试均失败）。单写入者与「包后独立审查」的纪律保持不变：实施由主控做，**独立复审仍是接收入口**，已换服务商重派。
- **改动清单：**
  - 新增 `src/domain/transport-coercion.ts`：`coerceTransportTypes(payload, properties)` 只按 descriptor 已声明且无歧义的类型还原（integer / number / boolean / 空数组 / 空对象 / 数值 const），不猜、不 JSON 解析字符串、不改入参。
  - `src/domain/delivery-contract.ts`：新增 `deliveryFieldName(entry)`（把带括号说明的条目切成真实字段名）；`validateGitDelivery` 拆出 `commitHash` / `branch` / `worktreeDir`，不再返回泛化 `git`。
  - `src/domain/role-contract.ts`：git 交付路径映射到模型真实提交的键（`commit_hash` / `branch` / `worktree_dir`）。
  - `src/domain/kanban-service.ts`：新增 `restorePublicationReceipt`（W2/W3 回执由同任务同 phase 的持久发布记录补齐，模型显式值优先）与 `restoreTransportTypes`（先回执、再按 descriptor 还原类型，排除 `package_assessment` 软视图）；**预检与正式接收器共用同一还原入口**；delivery-keys 层改为报 `metadata.<真实字段>`（说明留在 `actual`）；checklist-contract 层改为在 `metadata.checklist_contract` 报一条结构化错误；`checklist-contract-required` 拒绝事件的字段改为 `metadata.checklist_contract`。
  - 测试：新增 `tests/domain/transport-coercion.test.ts`、`tests/domain/delivery-field-name.test.ts`、`tests/domain/completion-ergonomics.test.ts`；`tests/services/contract-publication-production.test.ts` 重写 1 条、新增 2 条，并重排 W3 响应丢失用例（冲突回执仍拒绝，不回显回执的完成由持久记录补齐）。
- **RED 证据（原始日志在 `/private/tmp/dsh-v2-resilience-xbisgw8r/current-session-20261130/w3-c-ergo/logs/`）：** phase1 **7 failed / 3 passed，exit 1**（模块缺失、`deliveryFieldName is not a function`、`expected [ 'git' ] to include 'commitHash'` 等）；phase2 **5 failed / 1 passed，exit 1**（字符串化合同版本被判错、bootstrap 空数组被判错、路径含括号、拒绝字段为 `metadata.[checklist-contract] …`、正式接收器把传输事实算成模型错误）；W 回执 **1 failed / 30 passed，exit 1**（`metadata.publication … is required`）。唯一一直通过的负例是「声明类型不允许的值仍被拒」。
- **主控 fresh 复跑：** phase1 **17/17 exit 0**；phase1 回归 **65/65 exit 0**；phase2 **6/6 exit 0**；phase2 + 发布包 **37/37 exit 0**；宽回归 12 文件 **290/290 exit 0**（含 completion-preflight、delivery-contract、contract-fallback、im-delivery、kb-linkage、w3-expiry-activation、legacy-execution-gate、startup-rewake、v-orchestrator 与三个新文件）；`tsc -p tsconfig.json --noEmit` **exit 0**；`git diff --check` **exit 0**。
- **约束核对（主控逐条读 diff）：** 未改公共 schema / 工具参数 / descriptor `required` 输出；未改权限矩阵；未新增持久事件、状态字段或依赖；未改 `lib/`；legacy（v1）完成路径不受影响；还原不能让被拒提交变成通过（`'2'` 仍被拒、声明对象不 JSON 解析、不安全整数不还原）。
- **状态：主控复验通过，独立复审在途。** 复审简报 `/private/tmp/dsh-v2-resilience-xbisgw8r/current-session-20261130/w3-c-ergo/review-brief.md`，报告目标 `.../w3-c-ergo/review/report.md`。复审通过前该包不算封口，**G2 账本不变（38/21/4），本包不单独关闭任何账本行**。
- **行为变更（已批准范围内，需在 W5 真实链复核）：** W2/W3 完成不再要求模型回显持久发布回执；显式冲突值与「无持久记录」仍 fail-closed。此变更改写了 `tests/services/contract-publication-production.test.ts` 中两条既有期望（原先断言「缺回执即拒绝」），已按新合同重写并补齐负例。

## 2026-11-30 生产链高频异常审计（主控只读取证）

- 报告：`/private/tmp/dsh-v2-resilience-xbisgw8r/current-session-20261130/main-recurring-error-audit/report.md`。生产基线：**events.jsonl 3427 条（max seq 4019）**、**dispatcher.log 2026-08-17 → 2026-11-30**。只读，未改生产存储、未启动实例。
- **用户点名的 `stale-attempt` 在可取到的生产证据中未复现**：`events.jsonl` 中只出现 1 次且是在一条 `task/commented` 正文里，`dispatcher.log` 中 0 次。工具级错误只落在会话流，本次未做会话全量解压比对 → 结论是「未证实高频」，**不得写成不存在**。候选已有防线：`src/dispatcher/runner-setup.ts:163-167` 在 settled attempt 上取消 agent turn，避免模型把同一次拒绝读成「再试一次」。
- **「`kanban_complete` 缺入参/调不进去」成立且可量化**：`task/completion-rejected` 共 24 条（`checklist-contract-required` ×2、`checklist-preflight-invalid` ×6、`delivery-required` ×1、`completion-preflight-failed` ×2、`d-delivery-invalid` ×1、`contract-v2-correctable` ×7、`contract-v2-input-binding-changed` ×5）；其中 **6 条 `fields` 为空数组**，**2 条 `fields` 是校验消息而非字段名**（`'[checklist-contract] checklistContractVersion must be 1'`）。这正是本轮 W3-C-ERGO 修掉的两类。
- **参数超限未在生产证据中证实**：按 `too large / exceeds / too long / maximum / limit / 超限` 全量扫描命中的 144 条经核对均为自由文本误命中，**没有参数长度或体积超限的拒绝**；已知真实上限是每工具每轮 50 次调用预算。
- **真正的高频项是 `closeout-missing`**：`runtime/interrupted` 共 20 条，`closeout-missing` **12 条（60%）**，detail 为「会话空转结束，既没完成也没正式阻塞」；另有 `tool-limit` ×3、`runtime-unavailable` ×4、`unknown` ×1。这与「卡住不流转 / 死锁 / 原地打转」直接对应。
- **启动补扫重唤醒 304 次、零拒绝**：按冻结 legacy 分类交叉核对——**异常未完成 legacy 131 次**（`ch_1_mvuksyb9` ×125 等，应清退）、旧 V2 83 次（合法）、完整终态 legacy 20 次、快照未收录 70 次。目标链 `ch_1_mwt23i2x` 自身在 2 天内被重唤醒 **47 次**（它以 interrupted 结束，每次插件重启都被唤醒、每次都推进不了）。
- **对目标 session 的归因更正**：插件侧 9 条 `UNKNOWN` turn-abort 的真实消息全部是 `working-directory: directory does not exist: /var/folders/.../T/e2e-checklist-XXXX/repo`，属 e2e 夹具临时目录被清理；**目标任务 `t_1_mwz9npsw` 在 `dispatcher.log` 中一次未出现**。因此 worker session 里那 9 个 `UNKNOWN` turn error 与插件侧那 9 条**不是同一批**，插件侧也未为该任务留任何 turn 级分类 → **该链的 turn 错误仍未归因**，不得写成「插件重启」或「provider 故障」。
- **本轮未处理、需单独裁决的两项**（只登记不实施）：① `closeout-missing` 的空转判定语义（会话 idle 既未完成也未阻塞时如何判）——改动触及中断分类与恢复语义，超出已批准范围；② 合法 V2 链被重复重唤醒 47 次的停滞恢复语义。

## 2026-11-30 G2 P 返工/续跑正文精确比对（主控复验通过，独立复审在途）

- **目标行：** `F07.task.body@p/rework`、`F07.task.body@p/resume`（两行均因「只断言了持久正文的第二行、目标卡缺少完整生产返工/续跑正文比对」而保持 PARTIAL）。本包只加证据，**不改生产源码**。
- **做法：** 在 `tests/dispatcher/g2-lifecycle-evidence.test.ts` 新增用例「binds the exact persisted body of a production P rework card to its initial and resumed prompts」：取生产 `createReworkCycle` 生成的 P 返工卡持久正文，按行比对初始返工提示词与续跑提示词里渲染出的正文——非标题行必须逐字且有序相等，标题行只允许层级加深（+3，封顶 6）且标题文字相同；首轮与续跑两份渲染结果必须完全一致；持久正文在续跑后不变。
- **正文专属负例：** 源 P 卡正文 `P_INITIAL_EXACT_BODY` **不得**出现在返工提示词中，且渲染出的正文行集合不得等于源卡正文行集合（防止「任意正文都能满足断言」）。
- **过程中修正的两处真实错误：** ① 误把 PT 返工体的特征串（`上一轮评审未通过 issues`）当成 P 返工体特征——P 返工体是系统生成的结构化正文（`## 返工性质` / `## 环境声明` / `## 源卡关键事实摘要` / `上轮被拒原因:`），断言已改为 P 自身的真实事实；② 正文块提取原先按 `- currentTarget.` 截断，而 P 卡没有 currentTarget，导致多吞一行（28 vs 27）——改为「以持久正文的最后一个非标题行为界」，提取方式不再依赖后续段落长相。
- **分辨力检查：** 临时在 `src/dispatcher/contract-context.ts` 的 `projectTaskBody` 里丢弃含 `上轮被拒原因` 的一行，用例 **RED（exit 1）**；移除后 GREEN。`git diff --stat -- src/dispatcher/contract-context.ts` 为空，确认无残留改动。
- **主控 fresh 复跑：** 聚焦用例 **1 passed / 15 skipped，exit 0**；`g2-lifecycle-evidence.test.ts` 全文件 **16/16，exit 0**（原 15 + 新 1）；`tsc -p tsconfig.json --noEmit` **exit 0**；`git diff --check` **exit 0**。
- **状态：主控复验通过，独立复审在途。** 复审通过前**不**把这两行升为 CLOSED，账本仍为 **38 CLOSED / 21 PARTIAL / 4 OPEN**（25 行非 Host 未闭合）。

## 2026-11-30 G2 P 返工/续跑正文包：独立复审 PASS，账本升格

- **独立复审：PASS，Critical 0 / High 0 / Medium 0 / Low 0**（报告 `/private/tmp/dsh-v2-resilience-xbisgw8r/current-session-20261130/g2-p-body/review/report.md`）。复审逐条确认：A 生产返工链真实走 `handleReviewCompletion` → `createReworkCycle` → 系统 `task/created`；B 行级比对无法被「漏掉一行」蒙混（缺一行则序列不等）；C 首轮与续跑渲染块完全一致且持久正文未变；D 正文专属负例成立；E 分辨力变异后 RED 且 `git diff -- src/dispatcher/contract-context.ts` 为空；F 复跑 `g2-lifecycle-evidence.test.ts` **16/16 exit 0**、`tsc` exit 0、`git diff --check` exit 0；G 该文件改动纯新增（`git diff --numstat` 为 `336 0`，无删除、无弱化、无 skip）；H 账本 63 行、分母不变。
- **账本升格（主控执行）：** `F07.task.body@p/rework`、`F07.task.body@p/resume` 两行由 PARTIAL 升为 **CLOSED**，账本更新为 **40 CLOSED / 19 PARTIAL / 4 OPEN**（63 行不变；非 Host 未闭合 23 行）。账本文件：`/private/tmp/dsh-v2-resilience-xbisgw8r/g2-pt-body-20261130/ledger/current-ledger.json`（改前已存 `.bak-before-pbody`）。**Host-only 21 行仍留 W5；完整 G2 仍未 PASS。**

## 2026-11-30 W5 只读取证入口（新增脚本）

- **新增 `scripts/collect-v2-evidence.mjs`**（只读，不写生产存储）：按 `chainId [taskId]` 输出结构化证据包——构建/配置（profile 依赖、已安装插件路径与 `lib/index.js` 的 mtime/大小）、链协议（executionContractVersion / checklistContractVersion / v2Acceptance / ownerSessionId / 终态）、任务清单（会话、返工来源、完成/阻塞 seq、**每次 `task/completion-rejected` 的 code 与 fields**、中断 code/category/detail、工具使用与 counterClass）、合同事实（policy 批准、plan 提案/采纳、run、assessment）、运行事实（round/attempt/continue/interruption/revision 激活）、发布事实（页路径与 contentDigest）、评审证据、交付事实（commit_hash / branch / worktree_dir / changed_files / page_path / kb_url / publication）、dispatcher 日志命中行、会话证据边界说明。
- **已在生产上只读验证（目标链 `ch_1_mwt23i2x`）**：exit 0，事件 3427 条、该链 350 条；任务级 8 次拒绝的 code 与 fields 与事件账本一致，其中两条正是本轮修掉的形态——`checklist-contract-required` 的 fields 是 `['[checklist-contract] checklistContractVersion must be 1', …]`（消息而非字段名）、`checklist-preflight-invalid` 的 fields 是 `[]`（空）。取证样本：`/private/tmp/dsh-v2-resilience-xbisgw8r/current-session-20261130/evidence-chain.json`。

## 2026-11-30 W3-C-ERGO 第 1 轮独立复审：BLOCKED → 修复 → 第 2 轮复审在途

- **第 1 轮独立复审判 BLOCKED**（Critical 1 / High 1 / Medium 1 / Low 2），报告 `/private/tmp/dsh-v2-resilience-xbisgw8r/current-session-20261130/w3-c-ergo/review/report.md`。两条阻断项**成立并已修**：
  - **Critical 1**：`type: 'number'` 下 `"9007199254740993"` 被还原成 `9007199254740992`（不安全整数被静默取整，等于把被拒的值换成另一个值）。修复：字符串形式为整数且超出安全范围时**不还原**，字符串原样保留并继续被原校验器拒绝。新增用例 `never restores an unsafe integer under a declared number`；分辨力日志 `logs/mutation-critical-red.log`（无修复时 RED，exit 1）。
  - **High 1**：预检把**原始** handoff 传给 checklist lifecycle 钩子，而正式接收器用**还原后**的 handoff → 字符串化 `"1"` 的 dryRun 仍失败、正式提交却会通过。修复：预检钩子改用同一份还原后的 delivery；用例断言升级为「checklist-lifecycle 报错不得提到 `checklistContractVersion`」；分辨力日志 `logs/mutation-high-red.log`（无修复时 RED，exit 1，报错原文为「the P delivery must declare checklist_contract with checklistContractVersion 1…」）。
- **Medium 1（路径含数组下标 `[0]`）经判定口径修订后不改行为**：`[n]` 是 schema 校验器自带的字段路径写法（`src/domain/role-contract.ts:791`，本包未改），它指向**具体元素**，是可执行的定位；原判定口径「路径不得含括号」已修订为「路径不得含校验消息、括号、空格；可含数组下标 `[n]`」。原意（路径里不得有自由文本或虚构字段名）不变且仍在检查。
- **Low 1**：`src/domain/kanban-service.ts` 的 `#snapshotEventStore` hunk 归属 **I19 包**（receiver 私有 event store 槽），不属于本包；工作树同时含两包的未提交改动，故该文件 diff 会同时出现两者。已在实施报告写明归属。
- **Low 2**：RED 断言已分类——**分辨力断言**（缺模块、`deliveryFieldName is not a function`、泛化 `git` 路径、字符串化合同版本、字符串化空数组、路径含括号、拒绝字段为 `metadata.[checklist-contract] …`、正式接收器把传输事实算成模型错误、W2 不回显回执的完成）；**守卫断言**（`'2'` 仍被拒、W2 无记录仍被拒、显式冲突仍被拒）——后者按设计在实现前后都必须通过，**不计作 RED 证据**。
- **修复后主控 fresh 复跑：** 4 个聚焦文件 **55/55 exit 0**；6 个回归文件 **119/119 exit 0**；合并 6 文件 **80/80 exit 0**；`tsc --noEmit` **exit 0**；`git diff --check` **exit 0**。
- **状态：第 2 轮独立复审在途**（报告目标 `.../w3-c-ergo/review/report-round2.md`）。复审 PASS 前该包不封口，账本不变（38/21/4）。

## 2026-11-30 W3-C-ERGO 第 2 轮独立复审：PASS（包封口）

- **判定 PASS，Critical 0 / High 0 / Medium 0 / Low 0**，无阻断验收的发现。报告：`/private/tmp/dsh-v2-resilience-xbisgw8r/current-session-20261130/w3-c-ergo/review/report-round2.md`。
- 复审确认第 1 轮 Critical 1（`type: number` 下不安全整数被四舍五入）与 High 1（预检把原始 handoff 传给 checklist lifecycle）**已关闭**；按修订后的 G 条接受数组下标 `[n]` 的路径写法。
- 复审自跑：聚焦 **55/55 exit 0**；回归 **119/119 exit 0**；`tsc --noEmit` exit 0；`git diff --check` exit 0；额外 legacy + role-contract **47/47 exit 0**。
- **该包封口**（源码 + 自动化 + 独立复审齐备）。**但本包不单独关闭任何 G2 账本行**，账本仍为 40 CLOSED / 19 PARTIAL / 4 OPEN（由 P 正文包升格而来）；21 行 Host-only 仍留 W5。

## 2026-11-30 I19 第 1 轮独立复审 High 1 → 信任根再设计（主控复验通过，第 2 轮复审在途）

- **第 1 轮判定 BLOCKED（Critical 0 / High 1）**：导出的 `evaluateLiveLegacyExecutionGate` 是**接受 service 的自由函数**，而 `KanbanService` 构造器公开且可传入调用方自选的 `EventStore`；调用方可用「真实 KanbanService + 复制的合法 V2 事件」拿到 `admit`，没有任何接收者专属能力或身份绑定实例。报告：`/private/tmp/dsh-v2-resilience-xbisgw8r/current-session-20261130/i19-round3-review/report.md`。
- **再设计（把决策交给接收者自己）：**
  - `src/domain/legacy-execution-gate.ts`：**移除** `evaluateLiveLegacyExecutionGate`（唯一接受 service 的导出函数）；`createReceiverClassificationSource` 改为纯函数 `buildLegacyClassificationFacts(state)`（只派生事实、不做判定）；导出判定函数改为 `decideLegacyExecution(input, facts | null)`，`facts === null`（读不到自己的持久状态）一律拒绝。该模块不再 import `KanbanService`/`FileEventStore`（同时消除循环依赖与基于原型的「真实性检查」）。
  - `src/domain/kanban-service.ts`：新增方法 `evaluateLegacyExecution(input)`——经 `KanbanService.prototype.snapshotSync.call(this)` 读取（**基类原型读取器 + 本类私有 `#snapshotEventStore`**），只依据**自己的**持久事实判定；伪造外壳缺私有槽 → 抛错 → 拒绝。
  - `src/dispatcher/reconcile.ts`：启动补扫改调 `service.evaluateLegacyExecution(...)`，自由函数 import 删除。
- **测试重写并新增断言：** ① gate 模块**不再导出**任何接受 service/snapshot/source 的函数（`evaluateLiveLegacyExecutionGate` / `evaluateLegacyExecutionGate` / `createReceiverClassificationSource` 均不存在）；② 普通外来对象**根本没有判定方法**；③ 伪造原型外壳（假 store、真实调用方 `FileEventStore` + 合法 V2 事件）一律拒绝；④ 实例级 `snapshotSync` 覆写被绕过（读的是私有 store）；⑤ **复审 High 1 的字面复现**：调用方自建真实 service 承载复制来的合法 V2 链时，它**只能回答自己的数据**，而**接收者不受影响**——接收者对「只见于调用方副本」的链判 `v2-context-unresolved`，对自有链仍判 `admit`。
- **主控 fresh 复跑：** gate + startup **43/43 exit 0**；`v-orchestrator` **108/108 exit 0**；提权 `agent-runner` + `session-admission-faults` **98/98 exit 0**；`tsc --noEmit` **exit 0**；`git diff --check` **exit 0**。
- **残留性质（如实记录）：** 同进程代码仍可构造**自己的** `KanbanService` 并询问它自己的 store；接收者从不询问别的实例，也没有任何导出函数能把外来事实变成接收者的判定。简报 G 条要求复审对此给出判断。
- **状态：第 2 轮独立复审在途**（简报 `.../i19-round3-review/round2-brief.md`，报告目标 `.../i19-round3-review/report-round2.md`）。复审 PASS 前 I19 不封口，依赖该信任根的入口（I04/I05/I07/I08/I12）不接线。

## 2026-11-30 I19 第 2 轮独立复审：PASS WITH FINDINGS（无阻断，可封口）

- **判定 PASS_WITH_FINDINGS，Critical 0 / High 0 / Medium 1 / Low 0**，**无阻断 I19 接线的发现**。报告：`/private/tmp/dsh-v2-resilience-xbisgw8r/current-session-20261130/i19-round3-review/report-round2.md`。
- 复审确认第 1 轮 High 1 **已关闭**：不再有导出函数接受 service/snapshot/source，接收者只用自己的私有 store 派生事实；复审自跑 gate+startup **43/43 exit 0**、v-orchestrator **108/108 exit 0**、`tsc` **exit 0**、`git diff --check` **exit 0**；agent-runner + session-admission 沙箱复跑 81/98 与 `/bin/ps` EPERM 的环境限制一致（主控提权复跑 **98/98 exit 0**）。
- **Medium 1（如实记录 + 已加守卫）**：导出的纯函数 `buildLegacyClassificationFacts` / `decideLegacyExecution` 仍可被调用方用手造事实推出 `admit`；当前生产接线只用接收者自己的判定方法，复审判定**不阻断**。为把误用面变成可回归的硬约束，新增守卫用例「has exactly one production call site: the receiver-owned decision」——扫描 `src/`（除 gate 模块与 `kanban-service.ts` 外）断言没有任何文件调用这两个纯函数；将来若有人在外层用外来事实做准入，这条用例会红。
- **主控 fresh 复跑（守卫加入后）：** `legacy-execution-gate` **38/38 exit 0**（含新守卫）。
- **状态：I19 源码 + 主控门禁 + 独立复审齐备，I19 封口。** 依赖该信任根的 W3 入口（I04/I05/I07/I08/I12）解除接线阻塞；下一包为 **W3-G0-WAKE**（I04/I05/I12 唤醒收敛），简报 `/private/tmp/dsh-v2-resilience-xbisgw8r/current-session-20261130/w3-g0-wake/brief.md`。

## 2026-11-30 W3-G0-WAKE（I04/I05/I12 唤醒收敛）：源码完成，fixture 迁移在途

- **源码改动（主控已读实际 diff）：**
  - `src/dispatcher/v-orchestrator.ts`：`wakeVInner` **第一行**执行接收者自判 `this.kanban.evaluateLegacyExecution({ site: 'v-wake', kind: 'chain', chainId })`；拒绝则记 `[v-wake] refused chain=… reason=…` 并立即返回——位置在 `currentPhase()`（会改内存编排映射）之前，也在任何建卡/评论/封链/`onOrchChange` 持久化之前。
  - `src/dispatcher/stall-watchdog.ts`（I12）：在任何重唤醒、`[create-failed]` 评论、`blockChain` **之前**执行同一接收者判定，legacy 链整条跳过（不留评论、不封链）。
  - 新增 `tests/dispatcher/w3-g0-wake.test.ts`：**6 个用例**覆盖 I04（EventWaker 重唤醒 V2 链并建卡；legacy 被拒且全维度快照不变、完整终态历史仍可读）、I05（直接 wake：V2 准入、legacy 在任何持久化/编排变化前被拒）、I12（看门狗跳过 legacy：零重唤醒/评论/封链/快照变化；完整终态历史仍可读；V2 仍按原逻辑重唤醒）。RED **4 failed / 2 passed** → GREEN **6/6**；`tsc` exit 0；`git diff --check` exit 0；startup-rewake 回归 6/6。
- **未完成项（不能验收的原因）：** 既有 `tests/dispatcher/v-orchestrator.test.ts` **108 个用例中 53 个失败**（主控复跑确认；实施者对照「临时去掉 gate」为 108/108，故失败全部由新 gate 引起）。根因两类：① 大量用例的夹具**名义 V2 实为 version-less**（只写 `executionContractVersion: 2`，缺 `checklistContractVersion: 1` 与持久化 policy 批准），被 gate 正确拒绝；② 另有本来就钉 legacy 行为的用例。已按冻结的 W3.0 迁移口径派回实施者：**V2 意图用例升级夹具为真 V2 链**（保持原断言不变），**legacy 意图用例转换为显式拒绝/只读断言**（不删除用例）。
- **迁移前的失败集快照：** `/private/tmp/dsh-v2-resilience-xbisgw8r/current-session-20261130/w3-g0-wake/logs/main-control-vorch-failures.log`。
- **状态：迁移在途，本包未封口**；G2 账本不变（40 CLOSED / 19 PARTIAL / 4 OPEN），21 行 Host-only 仍留 W5。

## 2026-11-30 W3-G0-WAKE 迁移完成：暴露两个真实 V2 缺陷（另立生产修复包）

- **fixture 迁移完成度：** `tests/dispatcher/v-orchestrator.test.ts` 由 **53 个失败 → 2 个失败**（106/108 通过），`v-orchestrator-kbmode.test.ts` **9/9**、`w3-g0-wake.test.ts` **6/6**、`startup-rewake.test.ts` **6/6**、`legacy-execution-gate.test.ts` **38/38**；`tsc` exit 0、`git diff --check` exit 0。
- **迁移手法（实施者按冻结 W3.0 口径执行，主控已读实际 diff）：** 把 `freshChain` 拆成**真 V2 夹具**（`checklistContractVersion: 1` + 持久化 policy 批准 + 合成能力快照）与保留的 `freshLegacyChain`；V2 意图用例改用真 V2 夹具且**原断言不变**；legacy 意图用例按冻结口径转成**显式拒绝/只读断言**（不删除用例）。逐条迁移清单 54 行记录在实施报告。
- **剩余 2 个失败不是夹具问题，而是两个真实 V2 缺陷**（迁移前它们只在 legacy 路径下"看起来"通过）：
  - **A 返工上限兜底在 V2 触发不了**：V2 完成路径原子结算活动 attempt，`interruptReworkLimit`（`src/domain/kanban-service.ts:4892`）随后找不到活动 attempt → 抛 `rework-limit: the current V2 runtime attempt is unavailable` → **`review/gave-up` + `[review-final]` 兜底根本不会发生**，链可以一直返工。
  - **B 归档评审卡让链永久卡住**：`reviewPassed`（`src/dispatcher/phase-model.ts:349`）要求评审卡 `status === 'done'`；human 归档一张已完成的 PT 卡后状态变 `archived`（权威 `review/passed` 事件仍在）→ `nextContractAction` 返回 `pt-approval-required` → V 永远等待 → **正是用户报的「任务卡状态无法流转」**。
- **处置：** 两项都属 V2 交接/恢复治理（W1/W4），且是 legacy 清退后 V2 必须自己走通的前提。已另立生产修复包 **V2-RECOVERY-GAPS**（简报 `/private/tmp/dsh-v2-resilience-xbisgw8r/current-session-20261130/v2-recovery-gaps/brief.md`），约束：A 必须保留「终态评审处置只能针对本轮真实拥有的 attempt」，B 必须有四个负例（归档无 verdict / 归档 review-failed / 归档 reason kind 非 accepted / done 卡原行为不变），legacy v1 路径不受影响。
- **状态：W3-G0-WAKE 源码与迁移完成，但因上述 2 项未绿**——本包**不封口**；V2-RECOVERY-GAPS 修绿并经独立复审后一并验收。G2 账本不变（40/19/4）。

## 2026-11-30 V2-RECOVERY-GAPS 完成：两个真实 V2 缺陷已修（主控复验通过，两个独立复审在途）

- **A 返工上限兜底（`src/domain/kanban-service.ts`）：** `interruptReworkLimit` 改为**原子产出事件**（attempt 仍 active 时补 `runtime/attempt-ended`，再写 `runtime/interrupted`（code `rework-limit`）、`review/gave-up`、`task/commented` 的 `[review-final]` 正文），一次提交；并新增「由**同一 completion** 结算的 attempt」例外——要求 attempt 已 settled 且 outcome `success`、评审卡已 `done`、存在**匹配的** `runtime.completionIntents` 条目、且存在该卡的 `task/completed` 事件，四项同时成立才算「本次拥有」。**归属规则未被削弱**：缺失/失败/已中断/其它轮次的 attempt 仍然原样拒绝。
- **B 归档评审卡（`src/dispatcher/phase-model.ts` + `kanban-service.ts`）：** `reviewPassed` 与 `expectedPhaseCardOf` 接受评审卡状态为 `done` **或** `archived`，但仍必须同时具备 `review/passed` 事件与 `accepted` reason kind；四个负例（归档但无 verdict、归档但 `review/failed`、归档但 reason kind 非 accepted、`done` 卡原行为不变）已补。
- **主控 fresh 复跑：** `v-orchestrator` + `w3-g0-wake` + `v-orchestrator-kbmode` + `startup-rewake` + `legacy-execution-gate` **171/171 exit 0**；提权 `agent-runner` + `session-admission-faults` **98/98 exit 0**；`tsc --noEmit` **exit 0**；`git diff --check` **exit 0**。
- **状态：两个独立复审在途**——① 源码行为面（`.../w3-g0-wake/review/report-source.md`）；② 测试迁移面（`.../w3-g0-wake/review/report-tests.md`，专查 54 条期望迁移有没有被弱化/删除/变空洞）。两份复审均通过后，W3-G0-WAKE 与 V2-RECOVERY-GAPS 一并封口。

## 2026-12-01 W3-G0-WAKE 第 2 轮复审 BLOCKED（2 High）→ 第 3 轮修复完成，第 3 轮复审在途

- 第 2 轮判定 **BLOCKED**（Critical 0 / High 2 / Medium 0 / Low 0），报告 `.../w3-g0-wake/review/report-round2.md`：
  - **High-1**：两条「v2 active policy binding absent」用例的夹具无法证明创建协议（缺持久化 policy 批准），在 gate 处即被拒 → 原始 V2 守卫回归未被覆盖。
  - **High-2**：带锚点的**合法 V2** `[create-failed]` 超限正向路径覆盖缺失（迁移把 HEAD 的 legacy 版夹具改成 V2 后，`svc.createTask` 被 V2 相位卡 admission 硬拦，该路径整体丢失）。
  - LOW_FILTERED 处置：复审**接受当前处置**（V2 PT pass 携带全部未解决 severity，legacy 专用过滤分支随 legacy 清退删除），不改。
- 修复（**只改 `tests/dispatcher/v-orchestrator.test.ts`**，生产源码零改动，报告 `.../w3-g0-wake/fix-tests/report.md`）：
  - **事实认定并已核实**：`contract/policy-approved`（`src/domain/contract-projection.ts:847-849`）与 `contract/policy-delta-approved`（`:795-798`）落库时必然写 `index.active`，`resolveContract`（`src/domain/contract-policy.ts:210`）因此必然 ok → **gate 放行的链上「active policy binding missing」不可达**，gate 是它的严格前置。据此：两条 e2e 用例改名为「creation protocol cannot be proven」（断言不变），另**新增**守卫用例（合法 V2 历史 gate `admit` → 输入状态去掉 `contracts.active` → `buildV2VContext` 仍抛 `/active policy binding/i`；active 存在时不抛，作为反向对照）。
  - **新增**合法 V2 锚点 `[create-failed]` 超限用例（gate `admit` + 持久锚点卡 + 5s/10s/15s backoff + 恰好一条评论 + 重复 wake 不重复发）；原 legacy 拒绝用例保留并改名（断言不变）。
  - **红→绿**：两次生产源码 mutation（禁用锚点评论 / 禁用 active 守卫）分别让对应新增用例变红（exit 1），还原后与备份逐字相同。
- 主控 fresh 复跑：目标 5 文件 **173/173 exit 0**（171 → +2）；`tsc --noEmit` **exit 0**；`git diff --check` **exit 0**。
- 未验证：`interruptReworkLimit` 的四种 attempt 归属拒绝形态仍无动态负例（复审 E 项，只做源码条件核对）——如实登记为未验证项。
- 状态：第 3 轮独立复审在途（简报 `.../w3-g0-wake/review/review-brief-round3.md`，报告目标 `.../w3-g0-wake/review/report-round3.md`）。复审 PASS 前该包不封口。

## 2026-12-01 G2 账本逐行核对：40 CLOSED / 19 PARTIAL / 4 OPEN（JSON 的 counts 字段过期）

- 逐行重算 `.../g2-pt-body-20261130/ledger/current-ledger.json` 的 `currentStatus`：**40 CLOSED / 19 PARTIAL / 4 OPEN**（63 行非 Host 分母不变，23 行未闭合）。同文件 `counts` 字段仍写 38/21/4（过期），`current-ledger.md` 的 Current 列与逐行一致 —— **以逐行为准**。
- 未闭合 23 行分布：`F12.revisions.rework-guidance` × 5、`F10b.issues.review-content` × 6、`R-p.plan.adopted`/`R-p.checklist.authoring`/`R-p.target.plan-coverage` × 6、`F07.task.body@w2/rework` × 1、`F20.checkpoint.recovery` × 4（OPEN）。21 行 Host-only 仍留 W5。

## 2026-12-01 Main 融合对照表状态刷新：9 项中 7 项已移植，2 项仍缺

- 报告 `.../current-session-20261130/main-fusion-status/report.md`（基线对照表 `.../main-fusion-20261127/comparison.md`）。
- **已移植**：传输类型归一化、D 字段错误、dryRun 只读预算、D 未完成时 V 等待、恢复动作适用条件、W2/W3 回执补齐、uncertain 恢复。
- **仍缺（均在已批准的 main 融合 9 项范围内，待排包移植）**：
  1. **KB 清单恢复** —— `src/tools/main-session-tools.ts` 缺 `resolveRemoteChecklistRef`；main 的「可信同源 URL → canonical 页面身份」比较未移植。
  2. **同卡重绑** —— 当前树无 `priorAttemptTerminal`；main 的「先核当前 ready/reserved 精确身份，再按旧绑定 identity 查持久 attempt.status，仅 settled 放行」未移植到 `src/dispatcher/agent-runner.ts` / `src/domain/runtime-identity-binding.ts`。移植时保留旧 `callIdentities` 与 identity fencing，且业务层必须自己核对同卡/同会话，不得把「终态布尔」当跨卡授权。

## 2026-12-01 main 最简 V2 链会话异常审计：stale-attempt 频次结论更正

- 报告 `.../current-session-20261130/main-session-anomaly-audit/report.md`（只读；目标会话 `session-c8478fb6-4c31-485d-8c12-d302596eb64c`）。
- **更正先前结论**：先前「stale-attempt 频次 ≈ 0」不成立。实测 **93 条**（`does not belong` 74 / `target is no longer a running task` 14 / `W3 admission rejected` 5），调用面是**工具执行准入**（`recordRuntimeToolUse`），触发链＝同 step 并行两个 read → 首条 tool-limit 结算 attempt → 同批次第二条被判 stale-attempt。
- `kanban_complete`：该 P 会话 **13 次调用 / 13 失败 / 0 成功**；**无「参数体积超限」证据**；根因是事故期（11-23）尚无 `kanban_completion_descriptor` 与 `pCompletionShapeHint`（`e771bc6` 11-25 才引入）。
- 卡不流转：`ch_1_mwt23i2x` 的 `task/completed` = 0，interrupted 5、continue-requested 4，其中 4 次是逐字相同的零进展拒绝；缺的是插件层明确拒绝封口，不是事件通道问题。
- **减法清单 9 条**（A1 元数据免填 / A2 拒绝必带字段路径 / A3 强制先读 descriptor / A4 消除 presentation mode 翻面 / A5 同批次拒绝合并 / A6 closeout-missing 不空转开新 round / A7 kanban_continue 命令模板 / A8 lead 声明无交付工具 / A9 planning_checklist_save 传对象）。**A1 / A4 / A6 / A7 / A8 需用户拍板**（分别触及公共工具 schema、工具面/权限矩阵、中断分类+持久事件格式、公共工具描述、角色合同）。
- 工作树相对 main 落后 2 个提交（`e771bc6 feat(runtime): harden V2 completion and recovery`、`bd17032 fix(ocr): preserve preserved workspace fixes`）：main 已有 stale-attempt `cancel-turn` 与 `deliveryFieldName`，工作树缺。

## 2026-12-01 下一步：合并 main 两提交（融合交汇）

- 顺序：① 第 3 轮复审 PASS → ② 本分支提交当前成果（保护工作成果并为合并做准备） → ③ 合并 main（`bd17032`）→ 解决冲突（`src/domain/kanban-service.ts`、`src/domain/role-contract.ts`、三份计划文档、`lib` 产物） → ④ 复跑门禁（typecheck + 关键套件 + diff-check） → ⑤ 独立复审融合结果 → ⑥ 推送本分支。
- 冲突处置原则：计划文档以本分支为准（main 的同名文档是同源早期版本）；main 的 `src/` 改动在本分支未触碰文件上直接合入；`kanban-service.ts` / `role-contract.ts` 手工合并，**同时**保留本分支的 receiver 自判 gate 与 wake 顺序，以及 main 的 completion descriptor / cancel-turn / deliveryFieldName 硬化。
- `lib/` 是构建产物：合并后由主控统一 `npm run build` 重建并记录指纹，不把 main 带入的旧产物当验收依据。

## 2026-12-01 W3-G0 下一批入口接线图（只读勘察完成）

- 报告 `.../current-session-20261130/w3-g0-next-map/report.md`：8 个入口（I10 reconcile、I11 watchdog、I13 kanban_create、I14 完成/控制族、I17 wiki_write、I01/I02/I03 建链三面）+ 3 个 unknown（I16/I18/I20 的实际定位）。
- 建议顺序：**I13 → I07/I08 → I16 → I17+I20 → I18 → I14 → I11 → I10 → I02→I01→I03**（创建面最后接：一封即迫使 46 个 legacy 建链夹具改为事件回放）。
- 规模事实：**69/75 个建链测试文件含至少一条会被新 gate 拒的链**（46 个 legacy + 30 个「声明 V2 但缺 `checklistContractVersion: 1`」）；后者只需补夹具字段。
- 需拍板 6 条：新链创建权是否彻底关闭、legacy 链上人工评论算审计还是活动写入、I02 落服务层还是路由层、I18 拒在生产侧还是消费侧、legacy stale 卡「永久 running」的显示口径、I16 是工具整体退场还是仅禁 legacy。

## 2026-12-01 中继任务恢复入口：登记待裁决（本轮不实施）

- 文档 `docs/issue-checklist/relay-resume-in-role-session-2026-11-30.md`：中继卡**不得**经主 agent `/kanban-continue` 注入提示词续跑，应在角色卡自身对话恢复 running；已列现状与设计出处（`src/tools/main-session-tools.ts:272-305`、`src/services/runtime-control.ts:220-260`、`docs/superpowers/plans/2026-11-18-d-test-method-alignment.md:23`、`personas/persona-d.md:12`、`docs/issue-checklist/2026-11-18-v2-blocked-recovery-audit.md`）。
- 未实施：会改「谁有权恢复卡」的授权判定，属已批准八项决策之外的业务语义差异，先取得用户裁决。

## 2026-12-01 W3-G0-WAKE + V2-RECOVERY-GAPS 第 3 轮独立复审：PASS_WITH_FINDINGS（两包封口）

- 判定 **PASS_WITH_FINDINGS**（Critical 0 / High 0 / Medium 0 / Low 4，**阻断项 0**）。报告 `.../w3-g0-wake/review/report-round3.md`。
- 复审确认两项 High 均已关闭：① 两条改名用例断言未弱化（gate `v2-context-unresolved` + followup/create/resume 零调用 + 快照逐字相等 + 链上零任务），新增守卫用例断言 gate `admit`、active 存在时不抛、置空后抛 `/active policy binding/i`；② 新增合法 V2 锚点 `[create-failed]` 超限用例覆盖 gate admit、真实持久化锚点卡、5s/10s/15s backoff、恰好一条评论、重复 wake 不重复发。复审并独立核实「gate 放行 ⇒ 必有 policy 批准事件 ⇒ 投影必写 `active` ⇒ `resolveContract` 的 active 缺失分支不可达」这一事实认定成立。
- 复审自跑：目标 5 文件 **173/173 exit 0**；`tsc --noEmit` exit 0；`git diff --check` exit 0；公共合同 diff 为空 exit 0；agent-runner 沙箱 81/98（`/bin/ps` 环境限制）、提权 **98/98 exit 0**。
- **Low 4 项如实登记（不阻断）**：L-1 锚点命中回退分支而非终态卡分支；L-2 重复唤醒断言由链已 blocked 的早退满足，未直接触达代码内幂等守卫；L-3 修复报告行号过期（已更正）；L-4 「生产源码零改动」已补 sha256 直接证据（备份与当前文件同为 `29174d93…526b3a2d`）。
- **两包封口**：W3-G0-WAKE（I04/I05/I12 唤醒收敛）+ V2-RECOVERY-GAPS（返工上限原子事件 + 归档评审卡放行）。G2 账本不变（40 CLOSED / 19 PARTIAL / 4 OPEN），21 行 Host-only 仍留 W5。下一包：**W3-G0-DISPATCH**（I07 AgentRunner.runTask + I08 HTTP retry + I09 HTTP complete），简报 `/private/tmp/dsh-v2-resilience-xbisgw8r/current-session-20261130/w3-g0-dispatch/brief.md`（须在合并 main 之后施工，避免与 main 对同一批 HTTP/工具文件的改动对撞）。
