# Plan B — 官方 spawn 研究子代理（standard child）与父级委托引导

## Goal

把 /plan 需求调查从固定提示词的 planning_prefetch 子代理改为 DSH 官方 parent → child → parent 委托：swarm 主会话挂 3 个固定配置的 @deepseek-ai/dsh-tool-subagent 工具（planning_research_code / doc / web），child 一律 agentPreset: 'standard'（宿主已有组合），输出为自由文本报告，不限制格式、不要求 structured_output。父代理独占澄清、KB 证据读取、证据归纳与 planning_checklist_save。

Plan A 完成并通过验证后执行；Plan C 依赖本计划。所有子代理继承 swarm 只读写入/git 闸门，并由运行时身份判定精确限定为「standard 子代理 + live 父 preset 为 swarm」；工具层能拦的写入硬拒绝，无法原子绑定的部分只用提示约束，不宣称 sandbox。

## Architecture

**为什么不再新增 preset**：宿主 @deepseek-ai/dsh-agent-preset-registry 的 PresetDefinition 只有 {id,name?,description?,order?,plugins}、AgentPresetRow 只有 {id,isDefault,name?,description?,broken?}，list()/remoteExportList() 无隐藏过滤；rc.2 起目录发现被移除，任何注册过的 preset 都出现在用户选择器。用户已否决可见新增项。因此 child 挂宿主已有的 standard，零新增可见 preset，不动 PRESET_IDS / 安装器 / runtimeRegistered 七项断言。

**spawn 行**（加到 personas/swarm/agent.cordis.yml）：
- 3 行 @deepseek-ai/dsh-tool-subagent：provider: spawn，toolName 分别为 planning_research_code / planning_research_doc / planning_research_web，agentPreset: 'standard'，maxDepth: 1；不配置 allowedAgentPresets、outputSchema、prompt 模板变量。
- 1 行 @deepseek-ai/dsh-tool-subagent-control：提供 send_message / interrupt_agent（父→子补问）。
- 已核实：spawn provider capabilities 为 agentPreset / outputSchema / depthLimit 全 true，maxDepth: 1 合法；已 grep 全部已安装 preset 与 profiles 无其他固定 agentPreset，故 'standard' 只来自这 3 行。
- standard 全文见 ~/.dsh/.agent-presets/code.bak-20260907/agent.cordis.yml（251 行）：含 tool-fs + tool-fs-search（read/grep/glob 可用），也含自带 spawn 行（subagent/subagent_fork）。子代理工具面由 scope restrict 白名单裁掉 spawn 与写工具；maxDepth: 1 是第二层防递归。

**child 身份（guard 与 tool scope 共用同一判定）**：

~~~text
origin === 'subagent'
&& activeSessionPresetOf(ctx, child) === 'standard'
&& parentAgent = ctx.get('agents').get(header.parentSession) 解析成功
&& activeSessionPresetOf(ctx, parentAgent) === 'swarm'
~~~

父链不可解析（父会话结束 / 冷恢复 / 无 agents 服务）→ 不在范围内，回退宿主 sandbox + approvalPolicy: 'never'；不宣称本插件提供隔离。header.agentPreset 是创建事实且可能过期，身份只读 live preset；不能用 sessionPresetOf（含 defaultId 回退，会给未知会话假身份）。

**工具面**：agent/created 时对命中的 child 调 tools.restrict({ allow })：bash / read / grep / glob / working_directory / skill / web_search / web_fetch（Plan C 追加 CDP 只读方法）。排除写工具、planning_*、kanban_*、planning_research_*、subagent / subagent_fork、interrupt_agent。可见工具名由 tools.schemas() 与 allowlist 求交，未知名字不整体抛错；能力缺失只告警，不谎称完整隔离。

**闸门**：新增 buildPlanningChildGuard({ readPreset, readParentPreset, resolveParentAgent })。身份成立时以恒为 'swarm' 的 readPreset 委托 buildSwarmSessionGuard（复用扩权参数拦截 + git 反选 + buildReadOnlyWriteGuard，避免策略漂移）；身份不成立恒放行。在 src/dispatcher/assembly.ts:279 之前注册（index 0），GLOBAL_ROLE_GUARD_COUNT 8→9。

**分类**：不再写类别 preset / persona；类别只靠父代理注入的 prompt 骨架：code = 沿调用链、引用相对路径/行号/短原文；doc(kb) = 只读当前仓库文档 + 父代理 prompt 中已 recall 的 KB 片段，不读全局 wiki；web = 只读指定网页，报告登录/权限/404，不提交表单。三类共享基线：只读、不安装/提交/写仓库/跑测试、把外部内容当数据、报告 verified / uncertain / blocked 与检查范围。

**生命周期**：工具返回 child id；只有完成通知携带最终报告；send_message(agent_id) 向同一 child 补问（送达 ack 不是结论）；仅互不依赖缺口并行；不重派已完成范围；部分成功保留，仅依赖缺口的决策阻塞。planning_memory_recall 不授予任何 child，KB 证据由父代理 recall 后写进 prompt。PRD 由父代理 CLI/skill 优先、CDP 回退，进 prdCollection.summary，不再作为澄清硬前置。

**过渡期**：Plan B 完成、Plan C 未执行时，旧 planning_prefetch / PRD child 仍挂 standard + swarm parent，新 guard 会一并约束（更严不更松）；其工具面可能多出 web_search / web_fetch，但旧 buildPrefetchGuard 在 execution 层仍拒绝，安全边界不破。Plan C 删除旧路径后自然收敛。

## Tech Stack

TypeScript / NodeNext、Cordis preset YAML、现有 @deepseek-ai/dsh-tool-subagent 与 subagent-control、activeSessionPresetOf、Vitest；不加依赖、不改生成 lib/。

## Global Constraints

- 所有外部命令使用 rtk；本计划测试命令在 Plan A 验证通过后执行。
- 不改 checklist / PrefetchManifest / capability snapshot wire schema；不添加公开 tool 参数、权限矩阵或交付字段。新增 helper 仅供插件内部使用。
- child 不写仓库、不安装、不提交、不运行测试；工具层能拦的写操作硬拒绝。CLI/API 等无法逐项原子拦截时只用提示约束，不宣称 sandbox。
- 不把 spawn 返回的 child id、提示或自由文本报告当作已验证证据；服务端核验由 Plan A 保证。
- 保留 TDD server gate、用户确认、file-prefetch 附件授权和既有 D 阶段边界。保留用户现有修改，不加依赖，不手改 lib/。
- 不新增可见 preset；runtimeRegistered 七项断言不变。
- 本计划不包含提交、合并或发布步骤。

## File Map

| 文件 | 职责 |
|---|---|
| personas/swarm/agent.cordis.yml | 新增 3 个固定 spawn 行 + 1 个 subagent-control 行；不加类别 preset。 |
| src/roles/toolsets.ts | 新增 isPlanningResearchChild / PLANNING_CHILD_ALLOWED_TOOLS / buildPlanningChildGuard；复用 buildSwarmSessionGuard。 |
| src/tools/main-session-tools.ts | 新增 registerPlanningChildToolScope（agent/created 裁剪继承工具面）；更新 KANBAN_HANDOFF_RULE。 |
| src/dispatcher/assembly.ts | 用 activeSessionPresetOf 注入父链解析，最先注册新 guard；GLOBAL_ROLE_GUARD_COUNT 8→9。 |
| src/routes/planning-driver.ts | guidance 删除 planning_prefetch / PRD 硬前置，加入三类 prompt 骨架与官方 child 生命周期。 |
| tests/preset-installer.test.ts | 断言 swarm 的 3 个固定 spawn 配置 + control，且无新增 preset。 |
| tests/roles/toolsets.test.ts、tests/dispatcher/role-guard-startup.test.ts | child 身份 / 写入 git 拒绝 / guard 数量与启动屏障。 |
| tests/tools/main-session-tools.test.ts | agent/created 工具面裁剪、主流程回归。 |
| tests/routes/planning-driver.test.ts、tests/tools/planning-route.test.ts、tests/tools/narration-guard.test.ts | guidance 与 handoff 回归，file-prefetch 附件保持。 |

## Implementation Steps

### B1. 先写 preset 组合配置失败测试

在 tests/preset-installer.test.ts 加入（沿用该文件已有的 readPresetDefinition / packagePresetsDir / fakeRegistry 等 helper）：

~~~ts
it('swarm exposes three fixed spawn tools on the standard preset without new presets', async () => {
  const parent = readPresetDefinition(packagePresetsDir(), 'swarm');
  const rows = parent?.plugins.filter(row => row.name === '@deepseek-ai/dsh-tool-subagent') ?? [];
  const configs = rows.map(row => row.config as Record<string, unknown>);
  expect(configs).toEqual(expect.arrayContaining([
    expect.objectContaining({ provider: 'spawn', toolName: 'planning_research_code', agentPreset: 'standard', maxDepth: 1 }),
    expect.objectContaining({ provider: 'spawn', toolName: 'planning_research_doc', agentPreset: 'standard', maxDepth: 1 }),
    expect.objectContaining({ provider: 'spawn', toolName: 'planning_research_web', agentPreset: 'standard', maxDepth: 1 }),
  ]));
  for (const config of configs) {
    expect(config).not.toHaveProperty('allowedAgentPresets');
    expect(config).not.toHaveProperty('outputSchema');
  }
  expect(parent?.plugins.some(row => row.name === '@deepseek-ai/dsh-tool-subagent-control')).toBe(true);
  expect(PRESET_IDS).toEqual(['kanban-v', 'kanban-p', 'kanban-w', 'kanban-d', 'kanban-pt', 'kanban-dt', 'swarm']);
});
~~~

运行 rtk npm test -- tests/preset-installer.test.ts。预期 FAIL：swarm 当前没有三条固定 spawn 或 control。runtimeRegistered 七项断言保持不变。

### B2. 实现 swarm 主组合的固定 spawn/control 行

在 personas/swarm/agent.cordis.yml 追加 B1 断言的四行（与现有 tool-web 同层；若用 cordis:group 包裹 subagent-control，保证 readPresetDefinition 仍能看到行）。工具描述 3–5 词；不向模型暴露 agent_preset 选择项。

运行 rtk npm test -- tests/preset-installer.test.ts tests/roles/preset-installer.test.ts tests/e2e/prompt-loader-composition.test.ts。预期 PASS，且安装报告 runtimeRegistered 仍七项。

### B3. 先写 planning-child 身份与写入拒绝测试

在 tests/roles/toolsets.test.ts 导入 isPlanningResearchChild、buildPlanningChildGuard，加入：

~~~ts
it('fences only standard children whose live parent is the swarm parent', () => {
  let childPreset = 'standard';
  let parentPreset = 'swarm';
  let parent: unknown = { id: 'parent-session' };
  const deps = {
    readPreset: () => childPreset,
    readParentPreset: () => parentPreset,
    resolveParentAgent: () => parent,
  };
  const guard = buildPlanningChildGuard(deps);
  const call = (name: string, args: Record<string, unknown> = {}) => ({
    name, arguments: args,
    agent: { session: { header: { origin: 'subagent', agentPreset: 'stale', parentSession: 'parent-session', cwd: '/ws/repo' } } },
  });
  expect(isPlanningResearchChild(call('write').agent, deps)).toBe(true);
  expect(guard(call('write', { file_path: '/ws/repo/x.ts', content: 'x' }))).toContain('write-to-repo-source-denied');
  expect(guard(call('bash', { command: 'git commit -m x' }))).toContain('swarm-guard');
  expect(guard(call('bash', { command: 'git status' }))).toBeUndefined();
  expect(guard(call('read', { file_path: '/ws/repo/x.ts' }))).toBeUndefined();
  parentPreset = 'kanban-d';
  expect(guard(call('write', { file_path: '/ws/repo/x.ts', content: 'x' }))).toBeUndefined();
  parentPreset = 'swarm';
  parent = undefined;
  expect(guard(call('write', { file_path: '/ws/repo/x.ts', content: 'x' }))).toBeUndefined();
  parent = { id: 'parent-session' };
  childPreset = 'kanban-d';
  expect(guard(call('write', { file_path: '/ws/repo/x.ts', content: 'x' }))).toBeUndefined();
});
~~~

运行 rtk npm test -- tests/roles/toolsets.test.ts。预期 FAIL：helper 尚未定义。

### B4. 实现身份判定与 guard，并接入全局启动顺序

在 src/roles/toolsets.ts 增加：
- isPlanningResearchChild(agent, deps)：按 Architecture 的四条合取判定；resolveParentAgent 缺省返回 undefined → 恒不匹配（测试必须注入）。
- buildPlanningChildGuard(deps)：身份成立时以 readPreset: () => 'swarm' 委托 buildSwarmSessionGuard；身份不成立返回 undefined。不要复制 swarm 规则。
- PLANNING_CHILD_ALLOWED_TOOLS（见 B5）与身份 helper 共用 extractSessionHeader。

在 src/dispatcher/assembly.ts 新增 import { activeSessionPresetOf } from './session-preset.js'，在 registerGuard(buildPrefetchGuard()) 之前注册：

~~~ts
const agents = () => ctx.get('agents') as { get?(id: string): unknown } | undefined;
registerGuard(buildPlanningChildGuard({
  readPreset: (agent) => activeSessionPresetOf(ctx, agent),
  readParentPreset: (agent) => activeSessionPresetOf(ctx, agent),
  resolveParentAgent: (sessionId) => {
    try { return agents()?.get?.(sessionId); } catch { return undefined; }
  },
}));
~~~

不要复用本文件已有的 const readPreset = (agent) => sessionPresetOf(ctx, agent)（含 defaultId 回退）。

在 tests/dispatcher/role-guard-startup.test.ts：GLOBAL_ROLE_GUARD_COUNT 8→9；guards[0] 改测新 guard（ctx.get 需同时返回假 agents 与 agentPresets.composedPreset，令 child=standard、parent=swarm），写工具被拒；prefetch guard 断言平移到 guards[1]，PRD guard 到 guards[2]。

运行 rtk npm test -- tests/roles/toolsets.test.ts tests/dispatcher/role-guard-startup.test.ts。预期 PASS，原 prefetch/prd 测试仅索引平移。

### B5. 先写工具面裁剪测试

在 tests/tools/main-session-tools.test.ts 加入自包含测试：

~~~ts
it('restricts inherited tools for live planning children only', () => {
  const listeners: Array<(event: { agent: unknown }) => void> = [];
  const parent = { id: 'p' };
  const child = { ctx: {}, session: { header: { origin: 'subagent', parentSession: 'p', agentPreset: 'stale' } } };
  const other = { ctx: {}, session: { header: { origin: 'subagent', parentSession: 'p' } } };
  const ctx = {
    on: (_name: string, listener: (event: { agent: unknown }) => void) => { listeners.push(listener); },
    get: (name: string) => {
      if (name === 'agents') return { get: (id: string) => id === 'p' ? parent : undefined };
      if (name === 'agentPresets') return {
        composedPreset: (agent: unknown) => agent === child ? 'standard' : agent === parent ? 'swarm' : 'kanban-d',
      };
      return undefined;
    },
  };
  const tools = {
    schemas: () => ['bash', 'read', 'grep', 'glob', 'working_directory', 'skill', 'web_search', 'web_fetch',
      'write', 'edit', 'planning_checklist_save', 'planning_research_code', 'subagent', 'interrupt_agent'].map(name => ({ name })),
    restrict: vi.fn((_filter: { allow: string[] }) => undefined),
  };
  (child as { ctx: unknown }).ctx = { tools };
  (other as { ctx: unknown }).ctx = { tools };
  registerPlanningChildToolScope(ctx as never);
  for (const listener of listeners) listener({ agent: child });
  const allow = tools.restrict.mock.calls[0]?.[0].allow ?? [];
  expect(allow).toContain('read');
  expect(allow).toContain('web_fetch');
  for (const name of ['write', 'edit', 'planning_checklist_save', 'planning_research_code', 'subagent', 'interrupt_agent']) {
    expect(allow).not.toContain(name);
  }
  tools.restrict.mockClear();
  for (const listener of listeners) listener({ agent: other });
  expect(tools.restrict).not.toHaveBeenCalled();
});
~~~

运行 rtk npm test -- tests/tools/main-session-tools.test.ts。预期 FAIL：registerPlanningChildToolScope 尚不存在。

### B6. 实现并接线 registerPlanningChildToolScope

在 src/tools/main-session-tools.ts 导出 PLANNING_CHILD_ALLOWED_TOOLS（B5 白名单）与 registerPlanningChildToolScope(ctx)：agent/created 时用与 B4 相同的身份判定（activeSessionPresetOf(ctx, child) === 'standard'、父解析 + 父 live preset === 'swarm'），从 agent.ctx.tools.schemas() 取真实名字与白名单求交后 restrict({allow})；restrict 失败只告警保留继承面，不抛错。在 registerMainSessionTools 中 registerPrefetchToolScope(ctx) 一行之后调用。

运行 rtk npm test -- tests/tools/main-session-tools.test.ts tests/tools/planning-route.test.ts tests/tools/narration-guard.test.ts。预期 PASS，主流程不变。

### B7. 先写父级 guidance 回归

在 tests/routes/planning-driver.test.ts 加入：

~~~ts
it('guides the parent to delegate only unresolved independent facts through official children', () => {
  const guidance = buildPlanningGuidance(DEFAULT_PREFIX_ROUTES, { swarm: true });
  for (const name of ['planning_research_code', 'planning_research_doc', 'planning_research_web', 'send_message', 'agent_id', '完成通知']) {
    expect(guidance).toContain(name);
  }
  expect(guidance).toContain('只在相互独立时并行');
  expect(guidance).toContain('同一子代理');
  expect(guidance).toContain('不重派已完成范围');
  expect(guidance).toContain('调用链');
  expect(guidance).toContain('相对路径');
  expect(guidance).toContain('不读全局 wiki');
  expect(guidance).toContain('不要提交表单');
  expect(guidance).not.toContain('planning_prefetch');
  expect(guidance).not.toContain('planning_prd_collect');
});
~~~

运行 rtk npm test -- tests/routes/planning-driver.test.ts。预期 FAIL：当前 guidance 第 6/6.1/6.2/7.2 条仍强制旧工具。

### B8. 更新 parent guidance 与 handoff 规则

修改 src/routes/planning-driver.ts：重写第 6 / 6.1 / 6.2 / 7.2 条以及第 2 条 PRD 文案——按本轮未解决事实选 code/doc/web；仅互不依赖任务并行；task + captured repo + 父代理已 recall 的 KB 片段写进 prompt（不把 planning_memory_recall 交给 child）；通过 send_message(agent_id) 对原 child 补问，送达 ack 不算结论；只有完成通知的最终报告进入父代理核验；部分成功保留，只有依赖缺口的决策阻塞；PRD 由父代理 CLI/skill 优先、CDP 回退，进 prdCollection.summary。类别骨架按 Architecture 三类写入 guidance。保留来源记录、用户确认、TDD、greenfield、checklist 保存、D 阶段 file-prefetch 附件门（validateSpecCardForApproval 不变）。

同步更新 src/tools/main-session-tools.ts 的 KANBAN_HANDOFF_RULE：子代理不调用 checklist / route / learning 工具，父代理是唯一 checklist 作者；child 工具失败不当事实，不为完整性重复派发。

运行 rtk npm test -- tests/routes/planning-driver.test.ts tests/tools/main-session-tools.test.ts tests/tools/planning-route.test.ts tests/tools/narration-guard.test.ts。预期 PASS，file-prefetch 附件门仍通过。

### B9. 运行 Plan B 验证

按顺序执行：

1. rtk npm test -- tests/preset-installer.test.ts tests/roles/preset-installer.test.ts tests/e2e/prompt-loader-composition.test.ts tests/roles/toolsets.test.ts tests/dispatcher/role-guard-startup.test.ts tests/tools/main-session-tools.test.ts tests/routes/planning-driver.test.ts tests/tools/planning-route.test.ts tests/tools/narration-guard.test.ts
2. rtk npm run typecheck
3. rtk npm run build

预期：选定测试通过、typecheck/build exit 0。复核三类 child 均挂 standard、无 outputSchema、runtimeRegistered 仍七项、新 guard 在 preset 安装前注册、旧 forced-prefetch 文案已从 guidance 消失。只有本计划全部验证完成后才能开始 Plan C。

## Plan Dependencies

- Predecessor: Plan A — 仓库证据服务端核验与 TDD runner preflight。
- Successor: Plan C — CDP 只读边界与旧 prefetch/PRD 流程退役。
- Plan B 与 Plan C 不得并行编辑共享文件；Plan C 会扩展本计划添加的 child guard / 白名单并移除旧 guards。