# 需求澄清 prefetch 重构 — 整合实施计划（可落地版）

本文件把已批准设计（docs/superpowers/specs/2026-11-13-planning-subagent-refactor-design.md）与三份分阶段计划整合为单一执行序列。详细测试代码与逐段实现说明仍以分计划为准：

- Plan A：docs/superpowers/plans/2026-11-14-planning-evidence-and-tdd-preflight.md（A1–A7）
- Plan B：docs/superpowers/plans/2026-11-14-planning-spawn-presets-and-parent-guidance.md（B1–B9）
- Plan C：docs/superpowers/plans/2026-11-14-planning-kb-cdp-scope-and-prefetch-retirement.md（C1–C8）

## 0. 目标与不变量

**目标**：把 /plan 需求澄清从「固定提示词 planning_prefetch 子代理 + structured_output 结构化返回」改为 DSH 官方 parent → child → parent 委托；证据由服务端核验；child 工具面按 code | doc(kb) | web 分类注入；CDP 只开放只读方法；最后退役旧派发 surface。

**全程不变量（任何阶段都不得违反）**：

- 顺序 A → B → C 严格串行；阶段内先红灯、再实现、再验证；B/C 不得并行编辑共享文件。
- 所有外部命令用 rtk；测试/typecheck/build 必须贴原始输出与 exit code，不凭子代理报告宣布完成。
- 不改 checklist / PrefetchManifest / capability snapshot / prdCollection 的 wire schema；不新增依赖；不手改生成目录 lib/。
- 保留：用户现有改动、TDD gate、用户确认、file-prefetch D 阶段附件门、planning_memory_recall 的 human-only、domain prefetch-manifest 类型/schema/validator、planning-facts 服务、legacy source-docs 只读恢复。
- 不提交、不合并、不发布；不新增可见 preset；不写 source-docs 新全文归档。

## 0.1 反胶水条款（本次重构的硬边界）

重构目标是建立新的、清晰的功能路径，不是让新旧路径长期共存。禁止产出以下债务：

- 不写 adapter / shim / wrapper / alias 来兼容旧工具名或旧 guard；旧 surface 直接删除（C4–C7），不保留 dual-write、废弃开关、feature flag、兼容导出。
- 不为「可能有人还在用」保留第二个调用路径；单一来源：child 身份判定在 buildPlanningChildGuard 与 registerPlanningChildToolScope 共用同一个 helper，CDP 名单只在 src/roles/toolsets.ts 定义一次。
- 不把过渡期（B 完成、C 未执行）写成迁移代码；新 guard 直接覆盖符合条件的旧 child，C 阶段直接删旧代码。
- 不新增 fallback 来掩盖能力缺失：tools.restrict 失败只告警（不写降级路径），schemas() 求交未知名字直接跳过。
- 不为了测试通过而放宽身份判定或权限白名单；红灯不符时先核对源码事实，不扩范围。

**仅有的两个保留项（均不新增胶水代码）**：

1. A3 的 `opts.verifiedPaths === undefined` = 仅形状校验：已持久化的 KB checklist 无法重新做服务端核验，且这些调用点没有 verifier 上下文；这是数据兼容，不是双重路径，除此之外禁止任何 manifest fallback。
2. domain 的 prefetch-manifest 类型/schema/validator 与 legacy source-docs 的只读恢复：其他服务仍在用、已有 KB 页面仍需可读；本计划不为它们写任何新代码，只在 C5/C7 注明保留与原因。

## 1. 执行协议

每个阶段内的每个步骤都是同一循环：

1. 写测试（代码段见对应分计划）→ 运行 `rtk npm test -- <该步骤文件>` → 记录 FAIL 输出为红灯证据。
2. 按该步骤契约实现 → 重跑同一命令至 PASS。
3. 阶段出口执行统一 gate：`rtk npm test -- <阶段文件集>` → `rtk npm run typecheck` → `rtk npm run build` → 审 diff（确认 lib 仅由 build 生成、无 schema/依赖变化、用户改动未被覆盖）。
4. gate 未过 → 停在该阶段，不进入下一阶段。每阶段结束向用户汇报原始输出与 exit code。

## 2. 阶段总览

| 阶段 | 达成什么 | 步骤 | 主要写入文件 | 出口 gate |
|---|---|---|---|---|
| A 证据核验 | 模型自报路径/行号/摘录不再被当事实；TDD bootstrap 先扫现有 runner | A1–A7 | src/services/planning-evidence-verifier.ts（新）、src/domain/planning-checklist.ts、src/tools/planning-tools.ts、src/services/tdd-plan-preflight.ts + 对应 tests | A7：4 个测试文件 + typecheck + build |
| B 官方委托 | swarm 挂 3 个固定 spawn 工具，child 挂 standard；父级引导替代旧硬前置 | B1–B9 | personas/swarm/agent.cordis.yml、src/roles/toolsets.ts、src/tools/main-session-tools.ts、src/dispatcher/assembly.ts、src/routes/planning-driver.ts + 对应 tests | B9：9 个测试文件 + typecheck + build |
| C 边界与退役 | CDP 只读名单与参数级守卫；删旧 prefetch/PRD/cache/guards | C1–C8 | src/roles/toolsets.ts、src/tools/main-session-tools.ts、src/tools/planning-tools.ts、src/dispatcher/assembly.ts、README.zh-CN.md + 对应 tests | C8：全量 vitest + typecheck + build |

guard 数量轨迹：现状 8 → B4 后 9（新增通用 child guard，index 0）→ C6 后 7（删旧 prefetch/PRD 两个 guard）。

## 3. 阶段 A — 仓库证据服务端核验与 TDD runner preflight

**A1 红灯**：新建 tests/services/planning-evidence-verifier.test.ts + src/services/planning-evidence-verifier.ts 最小导出；写「精确行摘录 + 服务端 SHA-256」与「错误摘录」两例；命令 `rtk npm test -- tests/services/planning-evidence-verifier.test.ts`，预期 FAIL（模块/导出不存在）。代码见 Plan A A1。

**A2 实现与边界回归**：同一测试文件追加三类用例——越界 symlink、change 后 stale-hash、EACCES 不视为 absence（用 vi.mock 包 node:fs/promises 的 readFile，finally 还原）、table-driven 的 directory / lines='0' / 断链 symlink（issue code：not-regular-file / invalid-line-range / broken-symlink，且 verifiedPaths 不含该路径）。实现规则：

- 先校验 manifest 形状；canonicalize repoDir；只接受安全的仓库相对路径；realpath 后必须在根内；只接受可读普通文件。
- 逐 finding 独立核验；行号为正、有序、有界整数；摘录与选中行逐字比对（只正规化行分隔，不 trim）；单项失败保留其他有效结果。
- exists 条目改写为 expected:'content-hash' + 服务端计算的 `sha256:<64hex>` note；提供旧 hash 时重算比对，变化即 stale-hash 且不背书该路径。
- absence 仅限父目录 realpath 在库内且目标明确 ENOENT；EACCES / 无效父目录 / 目录 / symlink loop / 宽泛搜索失败一律 unverified。
- 绝不写仓库、不越界、不用 file entry alone 生成 verified citation。

**A3 domain 三态语义**：tests/domain/planning-checklist.test.ts 先写「verifiedPaths 为空集时模型自报路径被拒」红灯。实现不能写 `?? new Set()`，必须是：

- `opts.verifiedPaths === undefined` → 仅形状校验，跳过引用背书（已持久化清单的消费者，如 src/routes/prefix-router.ts:97、src/domain/planning-checklist.ts:814、src/services/tdd-plan-confirmation.ts:630/:664/:1032/:1093/:1095，保持 shape-only）。
- 显式 set（含空集）→ 唯一权威；无 manifest fallback、无 size>0 shortcut。
- 补「无 opts 调用点仍 PASS」回归；更新 citation 错误文案，移除其中 planning_prefetch 指引。

**A4 保存边界接线**：tests/tools/planning-tools.test.ts 加合法证据可保存与错误摘录拒绝两例（后者断言 `rejects.toThrow(/\[planning-evidence-unverified\]/)` 且 wiki.write 未调用）。实现顺序固定：先 shape-only 校验（保持结构错误优先于 [workspace-mismatch]/[workspace-missing]）→ resolve captured target → 用 target.targetDir 跑 verifier → 用 verifier 显式 set 跑完整 validatePlanningChecklist → 私有比对每条 clarification 的 {path, lines} 与 verifiedAnchors / 精确 verified-absence → 再进 TDD/capability/持久化。持久化 verifier 规范化后的 manifest（含 hash note）。

**A5/A6 TDD preflight**：tests/services/tdd-plan-preflight.test.ts 加 bootstrap 计划遇到现有 runner 应返回 `tdd-runner-already-available` + recommendation 的红灯；实现：docs-only 早退后、plan 成功返回前调用 scanRunnerEvidence；扫描不完整 → tdd-scan-incomplete，发现 recommendation → tdd-runner-already-available，scope 歧义 → tdd-test-pattern-ambiguous；不安装、不写、不执行候选命令。补 readdir EACCES 的 fail-closed 回归。

**A7 gate**：`rtk npm test -- tests/services/planning-evidence-verifier.test.ts tests/domain/planning-checklist.test.ts tests/services/tdd-plan-preflight.test.ts tests/tools/planning-tools.test.ts` → typecheck → build → diff 审查。

## 4. 阶段 B — 官方 spawn 研究子代理与父级委托引导

**B1 红灯**：tests/preset-installer.test.ts 断言 swarm 组合含 3 个固定 `@deepseek-ai/dsh-tool-subagent` 行（provider:'spawn'、toolName: planning_research_code/doc/web、agentPreset:'standard'、maxDepth:1，无 allowedAgentPresets/outputSchema）+ 1 个 `@deepseek-ai/dsh-tool-subagent-control`，且 `PRESET_IDS` 仍七项。预期 FAIL。

**B2 实现**：personas/swarm/agent.cordis.yml 追加这 4 行（与现有 tool-web 同层；若用 cordis:group 包裹 control，保证 readPresetDefinition 仍可见行）。理由：宿主 PresetDefinition / AgentPresetRow 无 hidden 字段、rc.2 起目录发现移除，任何注册 preset 都可见，故不新增类别 preset。standard 自带 tool-fs + tool-fs-search，child 天然有 read/grep/glob。

**B3 红灯**：tests/roles/toolsets.test.ts 注入 deps（readPreset/readParentPreset/resolveParentAgent）测 `isPlanningResearchChild` 与 `buildPlanningChildGuard`：命中时写工具含 'write-to-repo-source-denied'、git commit 含 'swarm-guard'、read/git status 放行；父 preset 非 swarm / 父不可解析 / child 非 standard 均放行。

**B4 实现 + 接线**：src/roles/toolsets.ts 增加身份 helper 与 guard；身份成立时以恒 'swarm' 的 readPreset 委托 buildSwarmSessionGuard（不复制规则），否则 undefined。src/dispatcher/assembly.ts 在第一个旧 guard 之前注册新 guard（index 0），用 activeSessionPresetOf(ctx, agent) 注入父子 preset、`ctx.get('agents').get(header.parentSession)` 解析父，禁止复用含 defaultId 回退的 sessionPresetOf。tests/dispatcher/role-guard-startup.test.ts：GLOBAL_ROLE_GUARD_COUNT 8→9；guards[0] 测新 guard，prefetch 平移 index1，PRD index2。

**B5 红灯**：tests/tools/main-session-tools.test.ts 自包含测 registerPlanningChildToolScope：命中 child 的 allow 含 read/web_fetch、不含 write/edit/planning_checklist_save/planning_research_code/subagent/interrupt_agent；身份不符者不调用 restrict。

**B6 实现**：src/tools/main-session-tools.ts 导出 PLANNING_CHILD_ALLOWED_TOOLS（bash/read/grep/glob/working_directory/skill/web_search/web_fetch）与 registerPlanningChildToolScope；agent/created 时用与 B4 相同身份判定，`agent.ctx.tools.schemas()` 与白名单求交后 restrict({allow})；失败只告警，不抛错；在 registerPrefetchToolScope(ctx) 之后调用。同步更新 KANBAN_HANDOFF_RULE（child 不调用 checklist/route/learning；父为唯一 checklist 作者）。

**B7/B8 guidance**：tests/routes/planning-driver.test.ts 红灯后改 src/routes/planning-driver.ts 第 2 / 6 / 6.1 / 6.2 / 7.2 条：按未解决事实选 code/doc/web；仅互不依赖缺口并行；父代理 recall 的 KB 片段写进 prompt（不把 planning_memory_recall 交给 child）；`send_message(agent_id)` 补问同一 child，送达 ack 不算结论；只有完成通知的最终报告进入核验；部分成功保留；PRD 由父代理 CLI/skill 优先、CDP 回退，进 prdCollection.summary。保留来源记录、用户确认、TDD、greenfield、checklist 保存、file-prefetch 附件门。

**B9 gate**：`rtk npm test -- tests/preset-installer.test.ts tests/roles/preset-installer.test.ts tests/e2e/prompt-loader-composition.test.ts tests/roles/toolsets.test.ts tests/dispatcher/role-guard-startup.test.ts tests/tools/main-session-tools.test.ts tests/routes/planning-driver.test.ts tests/tools/planning-route.test.ts tests/tools/narration-guard.test.ts` → typecheck → build → diff 审查。

## 5. 阶段 C — CDP 只读边界与旧 surface 退役

**C1 工具面**：扩展 B5 测试，schemas() 加 mcp__huashu-chrome__ 只读与写入方法；断言 allow 含 tabs/list、navigate、read_text、query、snapshot、scroll、wait、screenshot，不含 click/download/eval/fetch；三类 child allow 一致（无 doc 专属 KB 工具）。实现：src/roles/toolsets.ts 定义并导出 PLANNING_CHILD_CDP_TOOLS，与 PLANNING_CHILD_ALLOWED_TOOLS 合并，main-session-tools.ts 复用，避免名单漂移。

**C2 guard 矩阵**：tests/roles/toolsets.test.ts 沿用 B3 deps 注入，允许 7 个只读方法 + tabs(action:list/select/new)，拒绝 click/fill/type/key/download/upload/eval/fetch 与 tabs(action:close)，文案 'planning-child-tool-denied'。实现：扩展 buildPlanningChildGuard 身份成立分支，先 CDP 参数级白名单、再原 swarm 写入/git 判定；不新增全局 guard，数量保持 9。

**C3 guidance/README**：doc(kb) 骨架补「只读当前仓库文档 + 父 prompt 已给 KB 片段、不读全局 wiki、Feishu/WeCom CLI/skill 优先失败后 CDP、send_message 续读同一 child、双通道失败交回真实错误与 gap」；web 骨架补「只读指定 URL、引用 URL/title/section、登录/验证码/权限交父、禁止表单/发布/下载」；PRD 写进 prdCollection.summary 的字段清单。README.zh-CN.md 同步；src/wiki/page-path.ts 注释标明 source-docs 仅历史只读恢复。

**C4/C5 退役 prefetch**：先写 surface 断言红灯（buildPlanningTools 不含 planning_prefetch / planning_prd_collect，含 checklist_save 与 human-only recall）。从 src/tools/planning-tools.ts 移除 planning_prefetch 及 fan-out 配额、structured result 校验/修复重试、findings 聚合、overflow/source-docs 写入、prefetchedPaths trust cache 和对应 deps；从 src/tools/main-session-tools.ts 删 buildSpawnPrefetch / PREFETCH_PERSONA / PrefetchCacheState / resolvePrefetchCache / prefetchCache 与旧 scope。删 src/tools/prefetch-cache.ts 与其测试前，先 `rtk grep -n 'prefetch-cache|createPrefetchCacheState|cachePrefetchFinding|findReusablePrefetchFinding' src tests`，除待删模块本身/自身测试/待删调用点外无 consumer。不得删 domain manifest 类型/schema/validator。

**C6 退役 PRD 与旧 guards**：删 planning_prd_collect、full Markdown/screenshot fetch、source-docs 写入、画像 JSON schema 与 retry、buildSpawnPrdCollect；toolsets.ts 移除 registerPrefetchParent/Child、prefetchChildIds、registerPrdCollectParent/Child、任务绑定/tabState、restrictPrefetchTools/restrictPrdCollectTools、buildPrefetchGuard/buildPrdCollectGuard；assembly.ts 删两项旧 guard 注册。tests/dispatcher/role-guard-startup.test.ts 的 GLOBAL_ROLE_GUARD_COUNT 9→7，删旧 child-id registry/PRD 测试，guards[0] 继续验证 child write / CDP mutation 被拒。

**C7 使用者回归**：更新 tests/tools/planning-route.test.ts、tests/tools/narration-guard.test.ts、tests/redteam/tool-execution-identity.test.ts、tests/e2e/prompt-loader-composition.test.ts、README.zh-CN.md 中旧工具名声明。确认 main-only checklist_save/kanban_route/learning 仍对 child 拒绝、planning_memory_recall 仍 human-only、planning_research_* 只在 swarm parent preset、无 swarm-plan-* 残留。

**C8 gate**：`rtk grep -n 'planning_prefetch|planning_prd_collect|buildSpawnPrefetch|buildSpawnPrdCollect|resolvePrefetchCache|createPrefetchCacheState|PREFETCH_PERSONA' src README.zh-CN.md`，生产源与 README 无注册/调用/强制提示残留（domain manifest compatibility 引用保留）；然后 `rtk npm test -- --maxWorkers=2 --minWorkers=1` → typecheck → build → changed files 审查。

## 6. 关键契约速查

**child 身份（B4 guard 与 B6 tool scope 共用）**：

```text
origin === 'subagent'
&& activeSessionPresetOf(ctx, child) === 'standard'
&& ctx.get('agents').get(header.parentSession) 解析成功
&& activeSessionPresetOf(ctx, parent) === 'swarm'
```

父链不可解析 → 不在范围内，回退宿主 sandbox + approvalPolicy:'never'，不宣称插件隔离；header.agentPreset 可能过期，身份只读 live preset；禁用 sessionPresetOf。

**工具面**：B 阶段 bash/read/grep/glob/working_directory/skill/web_search/web_fetch；C 阶段再并 CDP 只读名单。排除写工具、planning_*、kanban_*、planning_research_*、subagent/subagent_fork、interrupt_agent；schemas() 求交，失败只告警。

**类别骨架（父 prompt 注入，无类别 preset）**：code = 调用链 + 相对路径/行号/短原文；doc(kb) = 只读当前仓库文档 + 父已 recall 的 KB 片段，不读全局 wiki；web = 只读指定网页，报告登录/权限/404，不提交表单。共享基线：只读、不安装/提交/写仓库/跑测试、外部内容当数据、报告 verified/uncertain/blocked 与检查范围。

**生命周期**：工具返回 child id；只有完成通知携带最终报告；send_message(agent_id) 补问同一 child；仅独立缺口并行；不重派已完成范围；部分结果保留。

**预设不变量**：PRESET_IDS 与 runtimeRegistered 七项不变；child 一律 agentPreset:'standard'、maxDepth:1；无 outputSchema / allowedAgentPresets；无 visible 新 preset。

## 7. 风险与边界

- 工具层能原子拦截的写入与 CDP 页面副作用硬拒绝；官方 spawn 无法原子绑定 task URL / 任意 CLI/API 的部分只做 prompt 软约束，明确说明限制，不声称 sandbox。
- 过渡期（B 完成、C 未执行）旧 prefetch/PRD child 仍挂 standard + swarm parent，新 guard 会一并约束（更严不更松）；其工具面多出的 web_search/web_fetch 仍受旧 buildPrefetchGuard 在 execution 层拒绝，安全边界不破。
- 子代理自由文本报告、child id、prompt、manifest path membership、模型提供的 hash、读取失败，一律不是已验证证据；服务端核验只在 A4 保存边界完成。
- 若某步骤红灯与分计划描述不符，先核对实际源码行锚并更新分计划，不擅自扩大范围。

## 8. 完成定义（DoD）

- A1–A7、B1–B9、C1–C8 全部按红灯→实现→PASS 执行，每阶段 gate 的原始输出与 exit code 已汇报。
- 全量 vitest、typecheck、build exit 0；changed files 无 lib 手工改动、无新 schema/依赖、无用户原有改动被覆盖。
- 运行期确认：三类 child 均挂 standard、guard 数量为 7、planning_prefetch / planning_prd_collect 与旧 guards 已消失、planning_memory_recall 仍 human-only、file-prefetch 附件门仍有效。
- 未提交、未合并、未发布；用户现有改动完整保留。
