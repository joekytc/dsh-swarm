# 蜂群规划阶段 KB 只读权限与预取接线复核清单

日期：2026-10-19  
分支：`feat/refact-dispatcher`  
状态：**主 agent wiki-read 缺口已确认；prefetch 消费方与 DSH `0.2.1-rc.2` public API 的错配已由官方接口和本机包源码证实。具体 session 是否同时缺少 `subagents` 注入，日志尚不能区分；provider/能力选择及只读执行边界仍待设计。**  
范围：两个蜂群主会话的 `planning_prefetch` 失败、wiki 读取权限缺口，以及相关权限契约差异。2026-10-19 用户明确确认：**P 角色和顶层主 agent 都可以读 KB**；本记录据此判断预期行为。该确认只涉及读取；本记录不改变或推断 `wiki_write` 授权。未修改源码、权限矩阵或 profile。

## 结论摘要

- **已确认问题：** 两个蜂群主会话调用 `planning_prefetch` 都得到 `spawnPrefetch not wired`。该规划能力在运行时不可用，无法按规划约定派只读子代理核对仓库事实。
- **已确认的集成根因：** 插件把 `ctx.subagents` 当成旧接口 `start(name, request)` 使用；本机 `@deepseek-ai/dsh-subagent@0.2.1-rc.2` 与 DSH 官方生成接口公开的是 `startActivation(spec)`。官方接口中的 `SubagentProvider.start(request)` 是注册 provider 的后端方法，不是插件消费者可调用的 `ctx.subagents.start(...)`。因此，即使 `subagents` 服务已注入，当前消费者也会把它判断为未接线。
- **本次 session 的精确触发分支尚未区分：** 插件同一个 guard 会在 `ctx.get('subagents')` 不存在、或对象没有旧式 `.start` 方法时返回 `undefined`；planning tool 随后把两种情况都报成 `spawnPrefetch not wired`。因此 API 错配是已证实的代码缺陷，也是足以造成当前报错的原因；但仅凭现有 session 日志，不能断言当时服务一定已注入、也不能排除并发存在注入缺失。
- **不是只改方法名：** 本机 Codex provider 默认注册名为 `codex`，插件旧代码请求 `spawn`；日志没有 provider registry 清单，故无法证明运行时是否另有 `spawn` provider。该 Codex provider 声明 `NO_START_CAPABILITIES`，不支持 `outputSchema`、`maxDepth` 等启动能力。旧请求里的 `toolFilter` 也不属于当前 `SubagentStartRequest`。只把 `.start` 改成 `.startActivation` 仍不足以完成兼容。
- **安全边界待设计：** Codex provider 声明 `inheritsParentContext: false`；官方接口明确说明该描述不代表工具注册或权限继承。当前主会话预取不传 `toolFilter`，而旧白名单字段在新接口中没有对应字段。Codex provider 的 `permissionMode: never` 会设置 `approvalPolicy: never`，但该配置没有显式传入 sandbox；这不能证明实际运行无沙箱，也不能证明只读，必须查明宿主实际生效策略。当前没有 child 被启动，故没有观察到越权；迁移前不能声称预取已由执行层限制为只读。
- **运行时仍缺的一项证据：** 日志证明错误发生在 activation 建立之前；还没有 `ctx.subagents.list()` 或 `provider-added` 证据证明当时 registry 中有哪些 provider，也没有能区分“服务未注入”和“只存在新 API”的诊断。当前 Codex provider 默认名为 `codex`；是否另有 `spawn` provider 需由运行时 registry 列表确认。
- **已确认权限缺口：** 用户确认 P 角色和顶层主 agent 都应能读 KB。当前 P 已被 `permissions.ts` 放行；主 agent 被 `resolveCaller()` 归为 `human`，而 `wiki-read` 未允许 `human`，所以主 agent 调 `wiki_search/wiki_read` 会被拒绝。
- **权限修复边界：** 主 agent 读权限应按“主会话身份/能力”精确放行；不能把所有 `human` 调用一并放行，也不能把主 agent 冒充 P/W/D/DT。`wiki_write` 的既有授权与多层 guard 不在本次读取授权内，不联动修改。

## 运行证据

| 会话 | 运行模式 | `planning_prefetch` 结果 | wiki/KB 结果 |
|---|---|---|---|
| `session-f6d9cb92-b121-4be3-83f1-a2f789a59376`（dsh-dashboard） | session 头为 `ptc`，后续记录 `agent-preset/selected: swarm` | seq 25–26、58–59：两次均报 `planning_prefetch: spawnPrefetch not wired — main-session-tools 必须注入只读预取子代理` | seq 83–84 是 `wiki_search` 被 `wiki-read` guard 拒绝；另有 `planning_memory_recall` 对白名单内 dashboard 页面读取成功（seq 34–35、41–42、65–66） |
| `session-6759e7e7-59a2-4e36-8bd9-8f249d076ac9`（wecom-sidebar） | session 头为 `ptc`，后续记录 `agent-preset/selected: swarm` | seq 29–30、144–145：两次同样报 `spawnPrefetch not wired` | seq 119–120、121–122、233–238 是 `wiki_search` 的权限拒绝；`planning_memory_recall` 的 query 返回了若干白名单外路径，后续按路径读取被拒，且模型在调用上限后继续尝试 |

两个 session 均调用了 `kanban_route intent=plan`，没有对应的 `openspec` 建链调用；`events.jsonl` 未匹配到这两个 session ID。因此证据范围是规划阶段，不能说执行角色链已启动。

两个 session 的 session 持久化中未见 `subagent/start`/`subagent/end`。这与工具在 activation 前失败相符，但不能证明 provider 没有注册：官方接口规定 `subagent/start` 仅在 provider 已建立并发布 child 后发出；provider 注册应以 `subagent/provider-added` 或 `ctx.subagents.list()` 核验。

### 历史冲突线索（待追溯，不作为本次运行事实）

Codex 历史记忆记录：此前的复核材料里同时出现过 DSH `0.2.1-rc.2` API 不兼容与一次 `planning_prefetch` 成功的报告；该记忆没有附带成功 session ID、原始事件/session 日志、profile 与插件 commit 对照。因此它是必须追溯的反向线索，不是本次查到的原始运行证据。它不改变当前源码与官方契约之间已确认的错配，但在找回原始材料前，不能宣称该错配解释了所有历史运行，或把那次成功归因于当前代码/当前 profile。

## 架构对照

### 主会话与角色会话是不同入口

- `src/tools/main-session-tools.ts:240-242` 将主会话工具面定义为规划、规格查看和只读看板能力。
- `src/tools/main-session-tools.ts:282-289` 为主规划工具提供 `planning_memory_recall`、`planning_prefetch` 等专用入口。
- `src/tools/tool-caller.ts:15-24` 按当前 preset 解析调用者；`swarm`/`ptc` 归入 `human`。
- `src/domain/permissions.ts:49-56` 的通用 wiki 原语权限按 actor 控制；`wiki_search` 与 `wiki_read` 在 `src/tools/wiki-tools.ts:20-35` 先检查 `wiki-read`，再访问 KB。

用户已确认主 agent 应能读 KB，因此主会话被通用 `wiki_search` 的 `wiki-read` guard 拒绝，属于实现未兑现设计，不是预期拒绝。`planning_memory_recall` 在允许路径下成功读取，说明专用规划读取链可用；但这不能替代用户确认的主会话 wiki-read/search 权限。修复应为顶层主会话建立独立、可验证的只读授权上下文，同时继续让普通 `human`、未知 preset 和无身份调用 fail-closed。

### 仍需对齐的权限契约

- `README.md:253-270` 的权限矩阵将 P 的 `wiki-read` 列为拒绝，也没有单列顶层主 agent 的 KB 读取能力。
- `src/domain/permissions.ts:52-54` 允许 actor `p` 读取；`tests/redteam/tool-execution-identity.test.ts:49-54` 也测试了 P 可读。
- commit `f23aaba`（2026-10-16）明确把 `p` 加入 `wiki-read`，并新增“P can read/search”的测试；当前源码和测试与用户本次确认一致。
- 已有历史记忆记录过“链上 P 不读写 KB”，与本次用户明确确认不同；该旧记忆对本问题视为过期，不覆盖当前确认。

这是 README 与当前获批权限契约的**文档差异**：P 源码已放行，README 需同步；顶层主 agent 还需补充明确的只读授权表达与测试。用户本次已给出主 agent/P 的读取预期，无需再澄清权限目标。

### KB 搜索结果与按路径读取的范围差异

`planning_memory_recall` 的 query 模式返回 top 5 路径；path 模式则要求路径符合远端白名单（`src/tools/planning-tools.ts:400-430`）。wecom session 的搜索结果包含 `references/...`、`raw/articles/...`、`projects/checklists/...` 等路径，直接按路径读取会被拒绝。

这是**已观察到的检索体验/契约摩擦**，尚不足以证明白名单设计错误。修复方向不能是无审查地放宽路径；应先确认 query 结果是否承诺可读，再决定过滤不可读结果、标明 `readable`，或使用另一个经授权的知识入口。

## 源码与测试证据

- `src/index.ts:96-99` 只在 `tools`、`kanban` 可用后调用 `registerMainSessionTools()`。
- `src/tools/main-session-tools.ts:119-120,131-133` 将运行时强转为只含 `start(name, request)` 的旧接口，并在构造阶段检查该方法；当前 DSH 运行时即使服务存在，也没有这个方法，builder 就返回 `undefined`。
- `src/tools/main-session-tools.ts:282-286` 仍把该返回值传给 planning tools。
- `src/tools/planning-tools.ts` 在 `spawnPrefetch` 缺失时抛出本次日志中的明确错误。
- 本机锁定的 `@deepseek-ai/dsh-subagent@0.2.1-rc.2` 类型将 `Context.subagents` 定义为 `SubagentRuntime`，其启动入口是 `startActivation(spec)`；`SubagentProvider.start(request)` 是 registry 内部后端方法，不是 consumer 的 `ctx.subagents.start(name, request)`。
- 同版本 `@deepseek-ai/dsh-subagent-codex` 默认 provider 名为 `codex`，profile 的 tool bundle 也选择 `provider: codex`；Codex provider 的 capability 常量为 `NO_START_CAPABILITIES`。
- 新 `SubagentActivationSpec` 要求 `{ provider, label, request, signal, delivery }`；activation 返回 `childId/result/dispose`。与旧代码的 `run.id`、平铺请求字段和 provider 名 `spawn` 不同。
- 同测试 `tests/tools/main-session-tools.test.ts:29-32` 只测试了旧 mock 中缺少 `start` 时返回 undefined；正常路径也 mock 旧 `start`，并断言旧 `toolFilter` 字段。它没有使用 DSH `0.2.1-rc.2` 的公开类型，因此通过不能证明运行兼容。
- 同测试断言主会话请求的 `toolFilter` 为 `undefined`；而当前 Codex provider 不继承父上下文，官方接口又不包含 `toolFilter`。只读工具面必须在新 API 和 provider 约束下重新设计并实证，不能沿用该测试结论。
- 官方参考将 provider 注册和启动拆为两个边界：`subagent/provider-added` 证明 provider 可解析；`subagent/start` 表示 child 已发布；`subagent/end` 提供对应 `runId` 与终止 `stopReason`。参见 [ctx.subagents — SubagentRuntime](https://deepseek-harness.github.io/deepseek-harness/reference/subsystems/subagent#ctx-subagents-%E2%80%94-subagentruntime) 与 [subagent events](https://deepseek-harness.github.io/deepseek-harness/reference/subsystems/subagent#subagent-events)。

### 官方契约与根因判定

| 核验点 | 官方契约与本机证据 | 可以得出的结论 |
|---|---|---|
| 消费方启动入口 | DSH 官方 `ctx.subagents — SubagentRuntime` 只公开 `startActivation(spec)`；本机 `@deepseek-ai/dsh-subagent@0.2.1-rc.2` 类型一致。 | 插件依赖的 `ctx.subagents.start(name, request)` 与当前公共 API 不兼容。provider 自己的 `start(request)` 属于后端 seam，不能拿来当消费者入口。 |
| 报错触发条件 | `buildSpawnPrefetch()` 把 `ctx.get('subagents')` 强转成旧接口，只有 `.start` 存在才构造预取函数；planning tool 对 undefined 输出本次错误。 | “未接线”是插件合并后的诊断，不能单独证明服务未注入；新 API 对象也会命中同一分支。 |
| activation 请求 | 官方请求把 `provider/label/request/signal/delivery` 分层；`outputSchema`、`maxDepth` 需要 provider capability；Codex provider 的四项启动 capability 均为 false。 | 迁移还要对齐 provider 名、嵌套请求、能力约束和 `childId/result/dispose` 生命周期，不能做机械改名。 |
| 生命周期事件 | `subagent/provider-added` 表示 provider 已可解析；`subagent/start` 表示 child 已发布；`subagent/end` 表示已发布 child 结束，并与 start 配对。 | 当前没有 start/end 与“启动前被 guard 拦截”相符；它不能证明 provider registry 为空。下一次诊断应单独记录 registry 名称和启动前失败阶段。 |
| 只读权限 | 官方文档明确 `inheritsParentContext` 只是描述信息，不代表工具注册或权限继承；public `SubagentStartRequest` 不含 `toolFilter`。本机 Codex provider 对 `never` 只设置 `approvalPolicy: never`，未显式设置 sandbox。 | 不能把 prompt、旧 `toolFilter` 或 `inheritsParentContext: false` 当成只读执行保证；实际沙箱/工具面仍须在宿主运行时核验。当前事件中没有 child 执行，所以这是启用前风险，不是已发生越权的证据。 |

## 架构对齐的调整建议

1. **迁移到当前 public API，不做旧签名兼容猜测。** 消费方使用 `ctx.subagents.startActivation(spec)`；按 activation 的 `childId/result/dispose` 管理生命周期；provider 内部 `.start(request)` 由 DSH manager 调用。先补出能分别报告“服务未注入 / API 不匹配 / provider 不存在 / capability 不支持 / activation 启动失败”的诊断，再按 registry 和 API 定 provider、请求字段与能力。
2. **先定可用 provider 与能力。** 当前 Codex provider 默认名为 `codex`，不支持 `outputSchema`/`maxDepth` 等 start capability。要继续使用 Codex provider，需单独设计无需这些能力的 manifest 解析、深度上限和失败处理；否则选择真实具备所需能力的 provider。不能只把 provider 名 `spawn` 改成 `codex`。
3. **先解决只读授权，再启用预取。** Codex provider 是独立外部执行且 `inheritsParentContext: false`；当前 public request 没有 `toolFilter`。必须确定一条真实执行层只读边界（受限 child preset、provider/sandbox 能力或其他经官方支持的机制）并验证后，才启用它执行仓库读取。提示词里的“只读”不算边界证明。
4. **利用生命周期事件取证。** 记录 provider registry/list 或 `subagent/provider-added`；成功启动应有 parent-scoped `subagent/start`；结束应按 `runId` 配对 `subagent/end` 和 `stopReason`。缺 provider、启动拒绝、child 发布、child 执行失败可由此分层判断。
5. **刷新测试缝和架构文档。** 现有测试 mock 旧 `start` API；改用 DSH `0.2.1-rc.2` 类型与 activation spec。另修订“主会话不传 filter 即安全”的假设，并保留正反权限测试与只读行为验收。
6. **同步 P/主会话权限文档与测试。** README 应列明 P 和 main 可读 KB；测试覆盖 P、顶层 main 可搜索/读取，且 read 授权不自动放宽 write；PT、未知身份和无身份仍按既有边界拒绝。
7. **改善 KB 检索返回契约。** 保持路径白名单；query 结果若可能不可读，应标明可读性或过滤不可读路径，避免把搜索命中误当成可全文读取。

## 验收条件

- 在真实 `web` profile / DSH `0.2.1-rc.2` 运行一次主会话 `planning_prefetch`：provider registry 可观测；合法 `startActivation` 成功返回有效 manifest；缺 provider、缺 capability 或启动失败分别给出明确诊断，不再合并成 `spawnPrefetch not wired`。
- 以 parent-scoped `subagent/start` 和按 `runId` 配对的 `subagent/end` 证明 child 发布及终止；验证正确 parent、provider 和 stop reason。
- 在启用 prefetch 前核验 Codex child 的实际工具面与文件写保护；验收通过于执行层，而不只检查 prompt 或未经支持的 `toolFilter` 字段。
- `planning_memory_recall` 的搜索结果与 path 读取规则一致；允许路径可读，越界路径仍拒绝且给出可执行的解释。
- P 与顶层主 agent 可调用 `wiki_search/wiki_read`；PT/未知身份/无身份仍按已批准边界拒绝 wiki-read。读取授权不改变 `wiki_write` 的当前批准策略；README、权限代码和测试一致。
- profile 加载/构建证据与重启后的 session 运行证据分开记录；未重启、未运行的状态不得标成 live verified。

## 未运行/未确认

- 未修改代码、profile 或权限矩阵；未运行测试、构建或重启 DSH。
- DSH `0.2.1-rc.2` 的官方 API 契约与本机包类型已确认；尚未从当时运行中的对象确认 `subagents` 是否注入，以及 registry 是否存在 `spawn`/`codex` provider。历史记忆提及的一次成功 prefetch 尚未找到原始日志与版本关联。
- 尚未在实际宿主运行时确认 Codex child 的 sandbox、工具面和文件写保护；没有执行 child，故也没有 live read-only 验收证据。
- 尚未裁定 README 与当前 P 权限实现/测试之间的文档差异；主 agent/P 的只读目标按用户本次明确确认记录。
