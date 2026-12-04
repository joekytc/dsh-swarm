# Plan C — CDP 只读边界与旧 prefetch/PRD 流程退役

## Goal

在 Plan A、B 验证完成后，为 Plan B 建立的 planning child 工具面补上受限 Huashu CDP 只读方法，并在 buildPlanningChildGuard 中硬拒绝页面写/交互操作；随后删除模型可见的 planning_prefetch、planning_prd_collect、旧自定义 JSON spawn/解析/纠偏/聚合/RAM cache、旧 PRD 全量采集包装与只服务旧 child ID 的 guard/scope。保留父代理 checklist、TDD gate、file-prefetch、planning_memory_recall（human-only）与 legacy source-docs 只读恢复路径。

**与旧版草案的关键差异（H1 定案）**：不再给 doc child 授予任何 KB 读取窄例外——planning_memory_recall 保持 human-only，KB 证据由父代理 recall 后写进 child prompt；不再存在 swarm-plan-code/doc/web 三个 preset 或 persona 文件，类别骨架在父级 guidance 中；Plan B 的 child 一律挂宿主 standard。

## Architecture

- **无 KB child 授权**：src/tools/planning-tools.ts 的 planning_memory_recall 保持既有 human-only 行为，不改 Actor、不改 PlanningToolDeps、不加 preset 例外。doc(kb) child 只读父代理 prompt 中已提供的仓库文档与 KB 片段；local 全局 wiki/** 不进入任何 child。

- **CDP 工具面**：在 Plan B 的 PLANNING_CHILD_ALLOWED_TOOLS 上追加单一来源的 CDP 只读名单：tabs（仅 action = new / select / list）、navigate、read_text、query、snapshot、scroll、wait、screenshot。名单定义在 src/roles/toolsets.ts 并由 main-session-tools.ts 复用，避免漂移；schemas() 求交仍适用。排除 click / fill / type / key / download / upload / eval / fetch 与 tabs.close。

- **CDP guard**：扩展 Plan B 的 buildPlanningChildGuard：同一身份判定下，对 CDP 方法做参数级白名单（tabs 只允许非 close 动作，其余只读方法放行），其余 CDP 方法拒绝并返回 planning-child-tool-denied；写入/git 闸仍委托 swarm 规则。官方 spawn 无法原子绑定 task URL，URL/页面范围只作 prompt 约束，不宣称 sandbox。

- **PRD**：父代理 CLI/skill 优先、登录态 CDP 回退；内容只进入既有 prdCollection.summary 与来源字段（URL、标题、章节、读取路径、必要引文、获取时间、未覆盖部分），不新增 schema、不写完整 Markdown/截图/新 source-docs 页面。PRD 不可读只阻塞依赖它的判断。

- **保留**：src/domain/prefetch-manifest.ts、PREFETCH_MANIFEST_SCHEMA、PrefetchManifest、planning-facts 服务与 legacy source-docs 只读恢复；lib/ 只由 build 生成。

## Tech Stack

TypeScript / NodeNext、Vitest、Cordis tool scope/ToolGuard、activeSessionPresetOf、Huashu Chrome MCP；不新增依赖或 wire schema 字段。

## Global Constraints

- 所有外部命令均用 rtk；不在计划编写阶段运行实现测试。
- 仅依获批设计变更 planning_prefetch / 旧 PRD 全量派发 surface；不改 planning_checklist_save、TDD/用户确认、source/prdCollection wire schema、file-prefetch D 阶段附件合同。
- 不把子代理结果或 PRD 摘要冒充服务端已复核的实时原文。
- 能在工具层硬拦截的写入与 CDP 页面副作用必须拒绝；无法绑定 URL 或限制任意 CLI/API 的部分只软提示并明确限制，不声称安全隔离。
- 按 Plan A → B → C 顺序修改共享文件；保留用户已有改动，不加依赖、不手改 lib/；不提交、合并或发布。

## File Map

| 文件 | 职责 |
|---|---|
| src/roles/toolsets.ts | 单一来源的 CDP 只读名单；buildPlanningChildGuard 增加 CDP 参数级白名单；删除旧 prefetch/PRD child registry、绑定与 guards。 |
| src/tools/main-session-tools.ts | PLANNING_CHILD_ALLOWED_TOOLS 复用 CDP 名单；删除 buildSpawnPrefetch / buildSpawnPrdCollect、结构化 output/schema/parser、旧 cache/scope。 |
| src/tools/planning-tools.ts | 删除 planning_prefetch / planning_prd_collect 及旧 deps/聚合/archive 代码；planning_memory_recall 保持 human-only 原样。 |
| src/routes/planning-driver.ts | guidance 骨架补 doc(kb)/web(CDP) 细节与 PRD summary 留存说明。 |
| src/dispatcher/assembly.ts | 删除两项旧 guard 注册，保留新通用 child guard + 其余六项；GLOBAL_ROLE_GUARD_COUNT 9→7。 |
| src/tools/prefetch-cache.ts、tests/tools/prefetch-cache.test.ts | 确认无其他 consumer 后删除。 |
| tests/roles/toolsets.test.ts、tests/dispatcher/role-guard-startup.test.ts | CDP read/mutation 矩阵、shared child write guard、guard 数量与启动屏障。 |
| tests/tools/main-session-tools.test.ts、tests/tools/planning-tools.test.ts | 新 scope 测试保留；删除旧 spawn 测试；新 surface 退役断言。 |
| tests/routes/planning-driver.test.ts、tests/tools/planning-route.test.ts、tests/tools/narration-guard.test.ts、tests/redteam/tool-execution-identity.test.ts | 移除旧工具身份/提示引用，覆盖官方父工具与保留工具。 |
| README.zh-CN.md、src/wiki/page-path.ts | README 更新新流程；source-docs namespace 仅注明历史只读恢复。 |
| src/domain/prefetch-manifest.ts、src/domain/planning-facts.ts、src/services/planning-facts-store.ts | 保留类型/schema/facts 服务，只做消费端审查。 |

## Implementation Steps

### C1. 先测试并扩展 child 工具面到 CDP 只读方法

在 tests/tools/main-session-tools.test.ts 扩展 Plan B 的 registerPlanningChildToolScope 测试：把 schemas() 名单加入 mcp__huashu-chrome__read_text / navigate / query / snapshot / scroll / wait / screenshot / tabs / click / download / eval / fetch，断言 allow 含上一组只读方法、不含 click/download/eval/fetch；并断言三类 child（childPreset 分别由 composedPreset 返回 standard 但父为 swarm）的 allow 完全一致（无 doc 专属 KB 工具）。

运行 rtk npm test -- tests/tools/main-session-tools.test.ts。预期 FAIL：白名单尚未含 CDP 方法。

实现：在 src/roles/toolsets.ts 定义并导出 PLANNING_CHILD_CDP_TOOLS 只读名单与 PLANNING_CHILD_ALLOWED_TOOLS 合并函数；main-session-tools.ts 的 PLANNING_CHILD_ALLOWED_TOOLS 改为复用该合并结果。schemas() 求交、失败告警逻辑不变。

运行 rtk npm test -- tests/tools/main-session-tools.test.ts tests/roles/toolsets.test.ts。预期 PASS。

### C2. 先写 CDP 页面只读 guard 矩阵

扩展 tests/roles/toolsets.test.ts 的 Plan B guard 用例（沿用 B3 的 deps 注入方式）：

~~~ts
it('allows only read-only Huashu page methods for planning children', () => {
  const deps = {
    readPreset: () => 'standard',
    readParentPreset: () => 'swarm',
    resolveParentAgent: () => ({ id: 'p' }),
  };
  const guard = buildPlanningChildGuard(deps);
  const call = (name: string, args: Record<string, unknown> = {}) => ({
    name, arguments: args,
    agent: { session: { header: { origin: 'subagent', parentSession: 'p', cwd: '/ws/repo' } } },
  });
  for (const name of [
    'mcp__huashu-chrome__read_text', 'mcp__huashu-chrome__navigate',
    'mcp__huashu-chrome__query', 'mcp__huashu-chrome__snapshot',
    'mcp__huashu-chrome__scroll', 'mcp__huashu-chrome__wait',
    'mcp__huashu-chrome__screenshot',
  ]) expect(guard(call(name))).toBeUndefined();
  expect(guard(call('mcp__huashu-chrome__tabs', { action: 'list' }))).toBeUndefined();
  for (const name of [
    'mcp__huashu-chrome__click', 'mcp__huashu-chrome__fill', 'mcp__huashu-chrome__type',
    'mcp__huashu-chrome__key', 'mcp__huashu-chrome__download', 'mcp__huashu-chrome__upload',
    'mcp__huashu-chrome__eval', 'mcp__huashu-chrome__fetch',
  ]) expect(guard(call(name))).toContain('planning-child-tool-denied');
  expect(guard(call('mcp__huashu-chrome__tabs', { action: 'close', tabId: 1 }))).toContain('planning-child-tool-denied');
});
~~~

运行 rtk npm test -- tests/roles/toolsets.test.ts。预期 FAIL：guard 尚无 CDP 名单。

实现：在 buildPlanningChildGuard 身份成立分支内，先做 CDP 参数级判定（tabs 仅非 close 动作；只读方法放行；其余拒绝），再做原有 swarm 写入/git 判定。不新增全局 guard。

运行 rtk npm test -- tests/roles/toolsets.test.ts tests/dispatcher/role-guard-startup.test.ts。预期 PASS；guard 数量仍为 Plan B 的 9。

### C3. 更新 guidance 骨架的 doc/web 细节与 PRD 留存

修改 src/routes/planning-driver.ts：doc(kb) 骨架明确「只读当前仓库文档与父代理 prompt 中已提供的 KB 片段，不读全局 wiki；Feishu/WeCom 用匹配 CLI/skill 优先，失败后才用登录态 CDP；先看范围/目录，再只读回答本轮章节；通过 send_message 复用同一 child 续读；两通道失败交回真实错误与 gap」。web 骨架明确「只读指定 URL/相关页，引用 URL/title/section，登录/验证码/权限阻塞交父代理，禁止表单提交、发布、下载」。PRD 说明改为进 prdCollection.summary 的字段清单，不加字段、不写 source-docs。

更新 README.zh-CN.md 流程说明；src/wiki/page-path.ts 继续允许 legacy source-docs read，注释标明仅历史恢复、planning 阶段不再创建新全文归档。

运行 rtk npm test -- tests/routes/planning-driver.test.ts tests/preset-installer.test.ts tests/tools/planning-tools.test.ts。预期 PASS，checklist/TDD/source contracts 未变。

### C4. 先写旧模型工具 surface 退役测试

在 tests/tools/planning-tools.test.ts 加入：

~~~ts
it('planning tool surface retains checklist and human-only recall but removes legacy dispatchers', () => {
  const names = buildPlanningTools(deps()).map(tool => tool.name);
  expect(names).toContain('planning_checklist_save');
  expect(names).toContain('planning_memory_recall');
  expect(names).not.toContain('planning_prefetch');
  expect(names).not.toContain('planning_prd_collect');
});
~~~

运行 rtk npm test -- tests/tools/planning-tools.test.ts。预期 FAIL：buildPlanningTools 仍注册两个旧派发工具。

### C5. 退役 planning_prefetch、raw findings cache 与 custom JSON spawn

从 src/tools/planning-tools.ts 移除 planning_prefetch 定义及 fan-out 配额、child structured result validation/repair retry、findings aggregation、overflow/source-docs writes、prefetchedPaths trust cache；从内部 PlanningToolDeps 移除 spawnPrefetch、resolvePrefetchCache 及只给旧派发器用的类型/常量。保留 Plan A verifier、保存边界、planning_checklist_save、planning_memory_recall（human-only）、TDD/approval/checklist 逻辑。

从 src/tools/main-session-tools.ts 删除 buildSpawnPrefetch、PREFETCH_PERSONA、PrefetchCacheState/resolvePrefetchCache/PlanningContext.prefetchCache、旧 prefetch scope 注册与仅旧派发需要的 imports。删除 src/tools/prefetch-cache.ts 与 tests/tools/prefetch-cache.test.ts 前，先运行 rtk grep -n 'prefetch-cache|createPrefetchCacheState|cachePrefetchFinding|findReusablePrefetchFinding' src tests；除待删模块/自身测试/待删调用点外应无 consumer。不得删除 src/domain/prefetch-manifest.ts 的类型、schema 或 validator。

运行 rtk npm test -- tests/tools/planning-tools.test.ts tests/tools/main-session-tools.test.ts tests/domain/prefetch-manifest.test.ts tests/services/planning-facts-service.test.ts。预期 PASS。

### C6. 退役 planning_prd_collect 与旧 child-id guards

从 src/tools/planning-tools.ts 删除 planning_prd_collect、full Markdown/screenshot fetch、source-docs 写入、画像结果 JSON schema 与 retry；保持 prdCollection 现有字段。从 src/tools/main-session-tools.ts 删除 buildSpawnPrdCollect 与相关 callback。src/roles/toolsets.ts 移除 registerPrefetchParent/registerPrefetchChild、prefetchChildIds、registerPrdCollectParent/Child、任务绑定/tabState、restrictPrefetchTools/restrictPrdCollectTools、buildPrefetchGuard/buildPrdCollectGuard；src/dispatcher/assembly.ts 删除两项旧 guard 注册，只留下新通用 child guard 和其余六项。

在 tests/dispatcher/role-guard-startup.test.ts 更新 GLOBAL_ROLE_GUARD_COUNT 9→7，删除旧 child-id registry/PRD guard 测试；首个 guard 继续验证固定 planning child write / CDP mutation 被拒。更新 tests/tools/main-session-tools.test.ts 删除旧 spawn/structured output seam 测试，保留 kanban_route、checklist/TDD 主流程。

运行 rtk npm test -- tests/tools/main-session-tools.test.ts tests/tools/planning-tools.test.ts tests/roles/toolsets.test.ts tests/dispatcher/role-guard-startup.test.ts。预期 PASS。

### C7. 更新旧工具名使用者与回归断言

修改 tests/tools/planning-route.test.ts、tests/tools/narration-guard.test.ts、tests/redteam/tool-execution-identity.test.ts、tests/e2e/prompt-loader-composition.test.ts、README.zh-CN.md 中只用于 custom prefetch/PRD wrapper 的声明与名单。确认 main-only checklist_save/kanban_route/learning 仍对 child 拒绝；planning_memory_recall 仍 human-only；planning_research_* 只存在于 swarm parent preset；无 swarm-plan-* preset 残留引用。旧 source-docs 说明保留为历史 read recovery。

运行 rtk npm test -- tests/tools/planning-route.test.ts tests/tools/narration-guard.test.ts tests/redteam/tool-execution-identity.test.ts tests/e2e/prompt-loader-composition.test.ts tests/domain/prefetch-manifest.test.ts tests/services/planning-facts-store.test.ts。预期 PASS。

### C8. 做 legacy consumer sweep 并完整验证

运行 rtk grep -n 'planning_prefetch|planning_prd_collect|buildSpawnPrefetch|buildSpawnPrdCollect|resolvePrefetchCache|createPrefetchCacheState|PREFETCH_PERSONA' src README.zh-CN.md。预期生产源和 README 无注册、调用或强制提示残留；若仍有引用，逐项判断是否 domain manifest compatibility，不得为清理而删事实服务或 schema。

再按顺序执行：

1. rtk npm test -- --maxWorkers=2 --minWorkers=1
2. rtk npm run typecheck
3. rtk npm run build

预期全量 Vitest、typecheck、build exit 0。查看 changed files，确认 lib 仅由 build 生成、没有新 schema/dependency、没有删除 source-docs legacy read、没有改动用户原有文件，再视为 Plan C 完成。

## Plan Dependencies

- Predecessors: Plan A — 仓库证据服务端核验与 TDD runner preflight；Plan B — 官方 spawn 研究子代理与父级委托引导。
- This plan runs strictly after Plan B; it extends the single child guard / allowlist B created and removes the two legacy guards. Do not execute A/B/C concurrently.