# BLOCKED

- 无代码实施阻塞；P0–P4 已完成，P5 自动化验证通过（含复核后补充）。
- 真实 DSH Web 链仍需人工验收，不能由自动化结果冒充。
- 当前旧链 `ch_1_mwt23i2x` 的 policy 升级需要静默窗口；活动 attempt 存在时保持 fail-closed。
- 本机 `dsh-swarm/node_modules` 三个包（esbuild/typescript/zod）安装内容损坏，已用离线 npm 缓存修复运行环境；不属于仓库改动，也未新增依赖。

## 已知非阻塞偏离（人工验收时需知晓）

1. `kanban_complete.metadata` 在工具传输层仍是开放对象。严格性由 descriptor、共享预检和正式接收器共同保证；开放对象是为了让一次预检能返回全部字段错误，而不是让宿主 schema 只报第一个。
2. 旧链 policy 升级只有 HTTP 入口（`POST /kanban/action { type: "upgrade-runtime-policy" }`），Board 无按钮。验收需直接构造该请求。
3. policy upgrade 按“人工 = 全局管理员”建模，未绑定 chain owner/peer。多操作者共享同一看板时需要额外 owner 校验。
4. service 内部直调 `completeTask` 不经过共享预检；生产工具入口与 HTTP V2 complete 入口均已覆盖。
5. 全量 `vitest run` 在本机沙箱下存在既有失败（基线 73 个、当前 69 个，当前集合是基线子集），集中在进程级会话准入探针与跨文件状态污染；单文件运行均通过。本轮改动未新增全量失败。

## 第三轮审查后仍未处理的偏离

6. **host-owned 工具不再计入插件 runtime 每轮预算**：`bash/write/edit/read/...` 由 DSH harness 约束，插件侧 `isToolCallAllowed` 对它们直接放行。这是 P1 的锁定设计（避免两层预算叠加误杀），但也意味着插件不再为最高危的写/执行工具提供每轮计数上限。若宿主侧没有等价预算，需要另行补宿主侧证据或恢复一层插件预算。
7. **W1（`w:file`）的 `wiki_write` 放行是残留**：V2 链已不产生 `w:file` 卡，`publicationPhase === 'w1'` 分支实际不可达；保留是为了不误伤历史链。
8. **`completionDescriptor` 会触发 checklist 钩子的 `readText`/`readCommitDiff`**：只读调用可能拉起 git 子进程，当前接受该成本以换取真实 `preflight`。
9. **`agentCtx.agent` 回退仅用于旧宿主**：DSH 0.2 已移除 `ctx.agent`；回退分支在两者都缺失时已改为 fail-closed，但 `sessionId` 诊断字段仍为 `unknown`。
10. **跨文件测试污染未修**：`v2-role-contract-dispatch` 与 `v2-role-prompt-dt-w3` 与其它文件同进程运行时失败（基线 HEAD 同样失败），单独运行全通过。属于既有测试隔离问题，不在本轮范围。

## 2026-11-25 修订新增（W0–W5）

11. **提示词双权威（P0，阻塞 W1）**：V body 写一套交付合同与规格/policy/plan 事实，系统又追加一套。真实 W2 续跑中 body 为 `required=[goal, increment]`，系统为 `required=[page_path, kb_url, publication]`；P/PT/W2 三张真实卡均复现。只修单角色无效。
12. **中断续跑缺真实 stop（P0，阻塞 G1）**：W2 任务状态 `interrupted`，事件 2197 为 `closeout-missing/session-protocol`，但续跑提示词为 `recovery.status=unknown`。根因：无 `continueReceipt` 时不读取 interruption。
13. **e2e 冒充 V2（P0，阻塞 G3）**：`tests/e2e/fake-agent-driver.ts` 的 checklist 无 `executionContract`，`/openspec` 走 legacy 建链；driver 直接调用 service，绕过 V 编排、prompt 与 preflight。e2e 绿不能证明 V2 提示词/闭环。
14. **B 阶段前置未满足（P1，阻塞 B）**：`v-orchestrator.test.ts` 的 R20 phase-sequence 用例仍用 legacy 链做 fixture（`freshChain()` 无合同）。未迁移前删 legacy prompt 等于删掉 V2 行为的唯一覆盖。
15. **V body 5k 重复（P1，阻塞 G2）**：真实 W2 body 5,181 字符，占续跑提示词 61%，包含完整规格/policy/plan；`resume` 砍掉的外层依据被 body 原样带回，续跑瘦身失效。
16. **21 格快照不含真实链样本（P1，阻塞 G0/G1）**：现有 `prompt-attention-baseline.json` 是 fixture 渲染，不含真实 body、stop、publication checkpoint；W0 必须补真实 W2/P/D 提示词样本。
17. **D 基线缺失（P0，阻塞 D 专属修改）**：D 提示词需要 `runtime.deliveryAnchors`，当前链卡在 W2，没有 D 卡/anchor。必须用受控临时 V2 链生成；无法生成则标 `uncollected` 并禁止改 D 专属逻辑，禁止假 anchor。
18. **W3.0 fixture 迁移未做（P1，阻塞 B）**：`v-orchestrator.test.ts` 的 R20 phase-sequence 24 个用例仍用 legacy 链 fixture。未迁到 V2 fixture 并过 24/24 前，B 阶段不得删除 legacy prompt。
19. **diff 分类规则缺失（P1，阻塞 G3）**：门禁写"diff 已分类"但没有 expected/regression 清单，等于靠人拍脑袋。已补 §10.6.1；执行时必须输出 `diff-report.md`，未分类 diff 按 regression 阻塞。
