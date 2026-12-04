# dsh-swarm 第一阶段：基线与目标追踪表

日期：2026-11-18（Asia/Shanghai）。本表记录第一步的只读盘点；“入口已定位”不等于实现完整或测试通过。后续核对必须补充具体调用链、测试结果与运行证据，不将存在文件当成验收。

## 1. 工作树与产物基线

- 目录：`/Users/jc/Documents/awsome-dsh-plugins/.worktrees/dsh-swarm-refact-dispatcher`；分支 `feat/refact-dispatcher`；HEAD `63f6870216793fc86f20e9496e1f23959ef57b99`。
- 起始状态：15 个已跟踪文件未暂存；暂存区为空；`docs/` 含未跟踪文件。未暂存改动涉及 `src/roles/toolsets.ts`、`src/routes/planning-driver.ts`、`src/tools/{main-session-tools,planning-tools}.ts`，对应 `lib/`、测试，以及 `package.json`/`package-lock.json`。
- 未暂存二进制 diff SHA-256：`aa715c47377784024870ac6a66d1889dda7676635c08dfd8fb2ed7260d105cac`。此摘要不包含未跟踪文件，也不代表运行产物身份。
- 未跟踪文档：综合报告 `docs/2026-11-18-swarm-architecture-review-and-action-plan.md`，以及 `docs/superpowers/` 下 4 个实施计划、1 个设计、1 张流程图；本追踪表是本次新增文件。
- `package.json` 未提交差异包含 `@deepseek-ai/dsh-scope` peer dependency；这是已有改动，本次未添加依赖。
- 隔离编译：`rtk proxy npm exec -- tsc -p tsconfig.build.json --outDir /private/tmp/dsh-swarm-baseline-20261118-lib`，exit 0；生成的 314 个文件与仓库 `lib/` 对应文件逐字节一致，缺失 0、差异 0。`lib/client.js` 是额外客户端 bundle，未在此 TypeScript 编译中验证；未覆盖工作树 `lib/`。
- 以上快照只证明当次磁盘内容；后续源码、未跟踪文件或构建变化后需重新记录。

## 2. 配置和运行入口

| 层次 | 当前只读证据 | 能证明 / 不能证明 |
|---|---|---|
| Schema 默认 | `src/config.ts`：`contracts.v2Admission` 默认 `closed` | 仅是无覆盖时默认值 |
| 包的 bundle patch | `cordis.patch.yml`：`v2Admission: acceptance` | 该 patch 声明 acceptance；不单独证明最终合成配置 |
| web profile 依赖 | `/Users/jc/.dsh/profiles/web/package.json` 指向本 worktree 的 `link:`；profile 中对应 node_modules 是指向该 worktree 的符号链接 | 磁盘解析入口；不证明运行进程已加载当前产物 |
| web profile 层 | 对 `cordis.yml` 和 `cordis.patch.yml` 按 `v2Admission`、`dsh-swarm`、`storageDir` 只读检索无直接匹配 | 不排除其他组合层或动态覆盖；最终有效配置未知 |
| 进程及宿主 | `rtk ps -ax -o pid=,command=` 返回 `Operation not permitted`，exit 127 | 无法据此判断进程、启动时间或加载版本；未读取或改变实例 |

不得将 Schema 默认 `closed` 表述为实际部署一定关闭；也不得将 bundle 的 `acceptance` 表述为已验证的有效运行配置。

## 3. 施工任务 → 实现与证据索引

设计基准：`/Users/jc/Documents/awsome-dsh-plugins/docs/reviews/2026-10-24-contract-implementation/runtime-reliability-construction-plan-2026-10-30.md`（任务 0–9、7A、8A）；设计覆盖索引为同目录 `runtime-reliability-design-coverage-report-2026-10-30.md`。下表是查阅入口及下一步，不是逐项签收。

| 任务及目标 | 当前源码入口 | 测试入口（存在不等于通过） | 当前证据和待办 |
|---|---|---|---|
| 0 基线、官方能力、真实入口 | `src/dispatcher/session-events.ts`、`session-admission.ts`、`agent-runner.ts` | `tests/dispatcher/session-admission-*.test.ts`、`runtime-resume-production.test.ts` | 本表固定部分磁盘基线；目标计划中 `scripts/probe-runtime-resume.mjs` 当前不在 `scripts/`，是否由其他探针替代待核；官方行为和真实角色 owner 未验证 |
| 1 领域状态、事件、阶段回执 | `src/domain/runtime-execution.ts`、`runtime-projection.ts`、`runtime-budget.ts`、`kanban-service.ts` | `tests/domain/runtime-projection.test.ts`、`runtime-budget.test.ts`、`runtime-adoption.test.ts` | 已定位 adopted、phase-card-created、attempt、tool 与 finalization 事件；strict 校验、原子批次、历史边界逐条待核 |
| 2 继续事务、预约和人工来源 | `src/services/runtime-control.ts`、`runtime-user-input.ts`；`src/routes/kanban-http.ts` | `tests/services/runtime-control.test.ts`、`tests/tools/main-session-recovery.test.ts` | 有生命周期、主会话 owner 与 blocked 来源相关测试；并发、重放和三种入口同源需逐条对照 |
| 3 原会话、runner 生命周期和恢复提示 | `src/dispatcher/agent-runner.ts`、`runner-setup.ts`、`session-events.ts`、`task-context.ts`、`contract-view.ts` | `tests/dispatcher/runtime-resume-production.test.ts`、`v2-role-prompt-pt-resume.test.ts`、`v2-role-prompt-dt-w3.test.ts` | 测试包含 pre-step、身份和迟到结果；上轮 D/DT/W3 测试 13 项失败，根因未知；真实宿主原会话续跑未证实 |
| 4 V 编排、阶段准入、watchdog、preset 就绪 | `src/dispatcher/v-orchestrator.ts`、`phase-model.ts`、`watchdog.ts`、`stall-watchdog.ts`；`src/roles/preset-installer.ts` | `tests/dispatcher/v-orchestrator.test.ts`、`v-orchestrator-concurrency.test.ts`、`watchdog.test.ts`、`role-guard-startup.test.ts` | 已定位阶段顺序和 W3 条件；需逐项核对建卡失败不越级、阻塞竞态、回执和安装清理 |
| 5 工具计数、豁免与清锁 | `src/domain/runtime-budget.ts`、`src/tools/tool-call-guard.ts`、`src/roles/toolsets.ts` | `tests/domain/runtime-budget.test.ts`、`tests/tools/tool-call-guard.test.ts`、`tests/roles/toolsets.test.ts` | 规则、各调用入口和新轮清锁一致性尚未逐项核查 |
| 6 质量窗口与恢复 | `src/domain/contract-budget.ts`、`runtime-budget.ts`；`src/services/contract-recovery.ts` | `tests/domain/contract-budget.test.ts`、`kanban-service-contract-budget.test.ts`、`tests/services/contract-recovery.test.ts` | GREEN、PT/DT 返工窗口、继续授权及历史计数需对照施工条款 |
| 7 完成意图、收尾及失败分类 | `src/domain/runtime-execution.ts`、`kanban-service.ts`、`review-completion.ts` | `tests/domain/s2-completion-failure-write.test.ts`、`review-completion.test.ts` | 已定位 finalization 事件；取消、崩溃后补偿及避免重复副作用尚未完整核对 |
| 7A D/DT 交付与证据 | `src/services/contract-publication.ts`、`src/domain/openspec-checklist.ts`、`src/services/checklist-lifecycle.ts` | `tests/services/contract-publication-production.test.ts`、`tests/services/checklist-lifecycle.test.ts` | 测试报告、RED/GREEN、lint、无代码交付和 DT 独立核查逐条待核；上轮角色测试有失败 |
| 8 共享视图、看板、上下文、统计 | `src/dispatcher/runtime-view.ts`、`src/domain/runtime-statistics.ts`、`src/routes/kanban-http.ts`、`client/` | `tests/dispatcher/runtime-view.test.ts`、`tests/domain/runtime-statistics.test.ts`、相关 client tests | 状态投影入口已定位；HTTP、主对话和看板同源及真实操作尚待核验 |
| 8A DT 后人工验收及批次返工 | `src/domain/human-acceptance.ts`、`acceptance-projection.ts`、`src/dispatcher/phase-model.ts`、`v-orchestrator.ts` | `tests/domain/human-acceptance.test.ts`、`tests/client/acceptance-panel.test.tsx`、`tests/dispatcher/v-orchestrator.test.ts` | 有 W3 前门禁及候选绑定相关测试；完整人工问题批次、重验与实际 UI 路径尚待核验 |
| 9 全链、构建、独立与真实验收 | `src/dispatcher/assembly.ts`、`merge-gate.ts` 与上述生产入口 | 阶段组合及端到端测试待逐项选取 | TypeScript 产物磁盘对账已做；全量测试、客户端构建、独立审查、宿主加载及真实链未完成 |

## 4. 角色与交接索引

| 对象 | 职责与查阅入口 | 待核对 |
|---|---|---|
| 主会话 / 研究子代理 | `personas/swarm/agent.cordis.yml`、`src/routes/planning-driver.ts`、`src/tools/main-session-tools.ts` | spawn、完成通知、续问、工具范围、PRD 部分失败、清单唯一作者 |
| V | `personas/persona-v.md`、`src/dispatcher/v-orchestrator.ts` | 真实 V 身份、阶段准入、失败不越级、恢复与反馈 |
| P | `personas/persona-p.md`、`src/domain/role-contract.ts` | 批准需求到计划、PT 决策、返工及任务清单契约 |
| PT | `personas/persona-pt.md`、`src/dispatcher/review-convergence.ts` | 当前计划版本、失败 issue 与复审交接 |
| W2 / W3 | `personas/persona-w.md`、`src/services/contract-publication.ts` | 同角色阶段区分、发布回读、最终 D 与 checkpoint 恢复 |
| D | `personas/persona-d.md`、`src/dispatcher/agent-runner.ts`、`src/services/delivery-worktree.ts` | 绑定仓库/分支/提交、证据、委派和受阻写入边界 |
| DT | `personas/persona-dt.md`、`src/domain/review-completion.ts` | 当前交付身份、独立评审、复审及人工验收交接 |

历史 `g2b-role-prompt-matrix-2026-10-28.md` 记录 19 partial / 2 N/A / 0 A；这是历史证据，需以当前版本与宿主重新验证。

## 5. 澄清与合入计划索引

| 计划 | 目标与已定位入口 | 待验证 |
|---|---|---|
| 澄清 A：证据和 TDD | `src/services/planning-evidence-verifier.ts`、`tdd-plan-preflight.ts`、`src/tools/planning-tools.ts`；对应 service/tool tests | 文件 hash 复用、精确缺失、runner 扫描及服务端保存全路径 |
| 澄清 B：官方研究子代理 | `personas/swarm/agent.cordis.yml`、`src/roles/toolsets.ts`、`src/tools/main-session-tools.ts` | 真实宿主 spawn、受限工具、完成通知与同 child 补问 |
| 澄清 C：边界及退役 | `src/roles/toolsets.ts`、`src/routes/planning-driver.ts`；`file-prefetch` 仍用于仓库绑定 | CDP 参数、真实 CLI/网页行为、旧入口和必要兼容消费者 |
| 合入澄清 | `grill-local-development-merge-plan.md`；当前 `src/dispatcher/merge-gate.ts` | 目标本地自动合入尚未实施；最终 D、精确提交、冲突、重试与清理闭环待后续工作 |

PRD 部分失败处理：设计与现行提示存在差异，需查明最终用户决定后再变更；本阶段不作产品选择。

## 6. 验证快照与后续入口

- 上一轮 2026-11-18 聚焦测试：258/271 pass，13 failed，exit 1；为历史快照，本阶段未重新运行。原因未定。
- 本阶段隔离 TypeScript 编译与 314 文件逐字节比对如第 1 节；不等于客户端构建、全量测试或实例加载。
- 本表列出目标、入口及验证缺口；未穷举各任务每个子条款、未证明实际运行或判断历史实现是否完整。后续从任务 0 的宿主与探针证据、13 项失败归因开始逐项补齐。
- 已知潜在错选 D / 可变分支风险及产品语义差异，在修复或改变权限、合入流程前，先提交具体证据与方案供用户确认。
