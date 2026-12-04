/** 会话身份统一家（agent-runner.ts 三拆之第三拆）：角色组合标记身份符号（WeakMap+两函数+marker 类型，
 *  c10 预迁 runner-setup.ts、c11 定居本文件）+ runner 版 AgentLike/SetupAgent 共享类型 + resumeOrReuse
 *  模块函数（自 agent-runner 私有方法拆出，体零 this.* 消费）。本文件为 runner 家共享类型家：
 *  agent-runner 壳与 runner-setup 统一 import 此处；toolsets 自此取 isRoleComposed，
 *  解开 toolsets↔dispatcher 既有 ESM 环（design R6）。V 会话（v-session.ts）的同名类型是另一版：
 *  两版精确度差异（V 可选 session vs runner 必填结构）刻意保留，零交叉引用、禁止互相吸收。 */
import type { Context } from '@deepseek-ai/cordis';
import { SessionId, type UserMessage } from '@deepseek-ai/dsh-session';
import type { Role } from '../domain/types.js';
import type { AgentModelOptions } from './model-candidates.js';

/** 角色组合标记（会话10事故根因A）：setup 成功组合角色工具面后写入，live 复用前校验。 */
export interface RoleCompositionMarker { role: Role; taskId: string }

/** 会话组合标记 union（c12 统一）：runner 侧存结构 marker {role,taskId}；V 会话侧存 preset id（string）。
 *  两读取端判读互不越界：对象 marker 永不 === string 判读；string 标记永不匹配 role/taskId 结构判读。 */
export type SessionCompositionMarker = string | RoleCompositionMarker;

/** 组合标记存储（唯一 WeakMap）：按 Agent 实例（incarnation）键控的进程内 WeakMap。
 *  机制取舍（探明宿主 lib 后确定）：
 *  - 不用 session.append('kanban/role-composition')：自定义事件类型不在宿主 KNOWN_SESSION_EVENT_TYPES
 *    （dsh-session/lib/types/known-event-types.js），持久化读路径 assertEventsSupported
 *    （dsh-session-persistence/lib/index.js:1117）对未标 ignorable 的未知类型整份拒绝加载
 *    （SessionFormatUnsupportedError）→ 会话日志变成无法 resume 的毒日志；且 append 公共 API
 *    不暴露 ignorable 信封字段，无法规避。
 *  - 不用 agentCtx.provide：cordis 服务 store 的 isolate 键解析到根作用域
 *    （cordis/lib/index.js provide → ctx.root[symbols.isolate][name]），多 agent 同名 provide 冲突。
 *  - WeakMap 按 incarnation 键控：GUI 重开同名会话是新 Agent 实例 → 查不到标记 → 不盲用；
 *    实例被回收标记随 GC 消失，无泄漏。 */
const sessionCompositions = new WeakMap<object, SessionCompositionMarker>();

/** 写入会话组合标记（V 会话传 preset id string；角色会话经 markRoleComposition 传结构 marker）。 */
export function markSessionComposition(agent: unknown, marker: SessionCompositionMarker): void {
  if (agent && typeof agent === 'object') sessionCompositions.set(agent as object, marker);
}

/** 读取会话组合标记（未标记/非对象返回 undefined；判读由读取端负责，见各调用方）。 */
export function getSessionComposition(agent: unknown): SessionCompositionMarker | undefined {
  if (!agent || typeof agent !== 'object') return undefined;
  return sessionCompositions.get(agent as object);
}

/** 写入角色组合标记（setup 在 installRoleTools 成功后调用；导出仅供测试直接构造标记场景）。 */
export function markRoleComposition(agent: unknown, marker: RoleCompositionMarker): void {
  if (agent && typeof agent === 'object') sessionCompositions.set(agent as object, marker);
}

/** runner setup 完成工具硬闸：get 定义可见 + （宿主提供 schemas 时）模型可见 schema 亦须可见。
 *  仅供 runner 角色调用；主会话故意不注册 kanban_complete，不导入此闸。任何校验能力缺失
 *  或不可见都 fail-closed，防止模型用 kanban_comment 代替正式交付后链路假活。 */
export function assertCompletionToolVisible(
  agentCtx: Context,
  agent: unknown,
  facts: { role: Role; taskId: string; sessionId?: string },
): void {
  // DSH 0.2 passes the Agent as the second setup argument. Older hosts exposed it as
  // ctx.agent. If neither resolves, the gate cannot read the agent scope and must
  // fail closed: tools.get(name, undefined) would silently read the global layer.
  const scopeAgent = agent ?? (agentCtx as unknown as { agent?: unknown }).agent;
  if (scopeAgent === undefined) {
    throw new Error(formatCompletionToolError(facts, 'agent scope unavailable'));
  }
  const tools = (agentCtx as unknown as { tools?: {
    get?: (name: string, scope?: unknown) => unknown;
    schemas?: (scope?: unknown) => Array<{ name?: unknown }>;
  } }).tools;
  const context = (agentCtx as unknown as { get?: (name: string) => unknown }).get;
  if (!tools || typeof tools.get !== 'function' || typeof context !== 'function') {
    throw new Error(formatCompletionToolError(facts, 'tool registry/get unavailable'));
  }
  const resolvedTools = tools;
  const resolvedContext = context;
  const scope = resolvedContext('tools') as typeof resolvedTools | undefined;
  const getTools = scope && scope !== resolvedTools && typeof scope.get === 'function' ? scope : resolvedTools;
  if (!getTools.get!('kanban_complete', scopeAgent)) {
    throw new Error(formatCompletionToolError(facts, 'kanban_complete not visible via tools.get'));
  }
  const schemasOwner = scope && typeof scope.schemas === 'function' ? scope : resolvedTools;
  const schemasFn = schemasOwner.schemas?.bind(schemasOwner);
  if (schemasFn) {
    const schemas = schemasFn(scopeAgent);
    if (!Array.isArray(schemas) || !schemas.some((schema) => schema?.name === 'kanban_complete')) {
      throw new Error(formatCompletionToolError(facts, 'kanban_complete not visible via tools.schemas'));
    }
  } else {
    // The shipped host always projects model-facing schemas. A registry without
    // that projection is an older/partial host, so record it explicitly instead
    // of pretending the model visibility was checked.
    console.warn('[dsh-swarm] completion tool gate: tools.schemas unavailable for role='
      + facts.role + ' task=' + facts.taskId + '; relying on tools.get visibility only');
  }
}

function formatCompletionToolError(facts: { role: Role; taskId: string; sessionId?: string }, detail: string): string {
  return 'runner completion tool gate failed: ' + detail
    + ' (role=' + facts.role + ', taskId=' + facts.taskId + ', sessionId=' + (facts.sessionId ?? 'unknown') + ')';
}

/** 只读判定：该 agent incarnation 是否带角色组合标记（全局 guard 消费；不读 marker 内容）。
 *  与 markRoleComposition 同一 WeakMap 单一事实源；未标记 incarnation（GUI 新开/子代理）
 *  返回 false。 */
export function isRoleComposed(agent: unknown): boolean {
  return !!agent && typeof agent === 'object' && sessionCompositions.has(agent as object);
}

/** AgentSetup 第二参：宿主显式传入的未发布 Agent 实例。DSH 0.2.0 起 AgentSetup 为双参签名
 *  (agentCtx, agent)，且 ctx.agent 便捷挂载已移除——agent 只能经该参数获得，不再从 agentCtx 读取。 */
export interface SetupAgent {
  session?: { append?(type: string, data: unknown): void } | undefined;
}

/** runner 硬闸诊断用的可选 Agent 会话头信息（真实 DSH Agent 有 header，测试桩可没有）。 */
export function setupAgentSessionId(agent: unknown): string | undefined {
  const header = (agent as { session?: { header?: { id?: unknown } } } | undefined)?.session?.header;
  return typeof header?.id === 'string' ? header.id : undefined;
}

export interface AgentLike {
  followup(msg: Omit<UserMessage, 'id'> & { id: string }): void;
  whenIdle(): Promise<void>;
  /** 事件条目形态与落盘/读取约定（src/dispatcher/session-events.ts）对齐：
   *  {type,seq,time,data:{...}}（name/arguments 在 data 下），顶层展开（live 内存形态）经 toolName/eventType 兼容读取。
   *  0.1.2（DSH-0.1.2-A4-03）：Session.events getter 已移除；seq = 日志长度，增量读 snapshotEvents(fromSeq)。 */
  session: { seq: number; snapshotEvents(fromSeq?: number, toSeqExclusive?: number): Array<{ type?: string; seq?: number; time?: unknown; name?: string; data?: Record<string, unknown> }> };
}

/** resume 前先查 agents registry 同名会话是否仍 live——live 且组合标记匹配（role+taskId 一致）才复用。
 *  会话10事故根因A：此前对 live agent 盲复用——GUI 打开同名会话产生的默认组合 incarnation
 *  没有角色 preset/kanban_complete 工具面（setup 被跳过），模型只能把交付塞 kanban_comment。
 *  现在标记缺失/不匹配时按宿主能力降级（探明结论）：
 *  - (i) dispose 不可行：AgentHandle.dispose 仅创建者持有（dsh-agent types/index.d.ts:155-158，
 *    "ctx.agents.get(id) still returns a bare Agent"），无从释放他人 incarnation。
 *  - (ii) 修复可行（生产主路径）：Agent.ctx 公开（runtime-types.d.ts:72）且经它访问的 tools 注册表
 *    可枚举/可注册（ToolRuntime.get(name, scope) 返回该 scope 可见定义；register 经 traced ctx 落到
 *    该 agent 的 scope 层）→ 重跑 setup 幂等补挂（effort/approval/sandbox/preset/角色工具/护栏），
 *    补挂后必须验证 kanban_complete 可见才算修复成功。kanban_complete 是所有 runner 角色
 *    （p/w/d/pt/dt）都注册的任务工具，且全局面只读子集不含它（main-session-tools.ts:134），
 *    故「scope 内可见 kanban_complete」⟺「该 incarnation 经我方角色 setup 组合过」。
 *  - (iii) 兜底：工具注册表不可达（异常宿主/测试桩）→ 抛错走 failTask。错误信息刻意不含
 *    isInfraError 关键词 → attempts+1 计入重试预算：每次重派都会撞同一个 live 错误 incarnation
 *    直至重试预算耗尽——有界，不会形成无限重派循环（若误标 infra 则 attempts 不递增才会无限）。
 *  agents.get 未实现 → 回退 resume（原行为不回归）。 */
export async function resumeOrReuse(
  agents: { resume(o: unknown): Promise<{ agent: AgentLike }>; get?(id: string): AgentLike | undefined },
  sessionId: string,
  opts: { agentOptions?: AgentModelOptions; setup: (c: Context, agent?: SetupAgent) => Promise<void>; role: Role; taskId: string },
): Promise<AgentLike> {
  const live = agents.get?.(sessionId);
  if (live) {
    // 标记匹配（同 incarnation、同角色、同卡）→ 与 setup 组合完全一致 → 安全复用（原行为收窄版）
    const marker = typeof live === 'object' && live !== null ? sessionCompositions.get(live as object) : undefined;
    if (marker && typeof marker !== 'string' && marker.role === opts.role && marker.taskId === opts.taskId) return live;
    // 标记缺失/不匹配 → 绝不盲用。工具注册表（live.ctx.tools，与 installRoleTools 同一访问路径）：
    const liveCtx = (live as unknown as { ctx?: Context }).ctx;
    const toolsSvc = liveCtx ? (liveCtx as unknown as { tools?: { get?(name: string, scope?: unknown): unknown } }).tools : undefined;
    if (toolsSvc?.get) {
      if (toolsSvc.get('kanban_complete', live)) {
        // 工具面完备但标记缺失/不匹配：标记写入失败的历史 incarnation，或旧/手工数据把
        // resumeSessionId 指向同角色其它卡（注：2026-09-07 起 createReworkTask 不再继承源卡
        // resumeSessionId——返工卡走自己的 kbn-<id> 会话，此「跨卡复用」分支为 dead path 防御）——
        // 验证过工具面后复用，不重复补挂（重复 register 同名工具会被 dsh-tools 拒绝）。
        return live;
      }
      // GUI 默认组合 incarnation：缺 kanban_complete → 重跑 setup 幂等补挂后复用。
      // setup 对 live ctx 的各步均可加：effort waterfall/approval+sandbox append（known 事件类型、
      // latest-wins）/preset mount（bindings 覆盖）/角色工具（此前为默认组合，无同名冲突）/护栏。
      // 双参签名（0.2.0）：repair 重跑 setup 时显式传 live agent 实例（标记随修复自愈）。
      await opts.setup(liveCtx as Context, live as SetupAgent);
      if (toolsSvc.get('kanban_complete', live)) return live; // 修复后必须验证到位，防静默半修复
      throw new Error('live session composition repair failed: kanban_complete still missing after re-setup (session ' + sessionId + ')');
    }
    // (iii)：既无标记又无法访问工具注册表 → 拒绝盲复用（会复现事故），failTask 有界重试（见上）。
    throw new Error('live session composition mismatch and unverifiable (no marker, no tool registry): ' + sessionId + ' — refusing blind reuse (incident root cause A)');
  }
  const { agentOptions, setup } = opts;
  const resumeOpts: Record<string, unknown> = { resumeSessionId: SessionId(sessionId), setup };
  if (agentOptions) resumeOpts['agentOptions'] = agentOptions;
  const h = await agents.resume(resumeOpts);
  return h.agent;
}
