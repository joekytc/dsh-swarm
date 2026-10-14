/** setup 家族（agent-runner.ts 三拆之第二拆）：runTask 内 setup 闭包整体外迁为 createTaskSetup
 *  工厂——effort waterfall / approval+sandbox 种子 / preset mountOrRecompose / installRoleTools /
 *  installCleanFsTools / markRoleComposition / PT-DT 护栏 / P-W 护栏 / git 凭据注入，顺序即契约。
 *  闭包体与技术注释逐字随迁；V 会话（v-session.ts）的 setup 与 runner setup 差异是刻意行为，
 *  两版零交叉引用、零共享抽象，严禁互相吸收。
 *  角色组合标记身份符号（WeakMap+两函数+marker 类型，c10 预迁至此并导出；c11 再迁 session-identity.ts）：
 *  agent-runner 与本文件的依赖恰为单向（agent-runner → runner-setup），避免工厂/标记互引成环。 */
import type { Context } from '@deepseek-ai/cordis';
import type { KanbanService } from '../domain/kanban-service.js';
import type { ConfigProvider } from '../services/config-provider.js';
import type { Role, Task } from '../domain/types.js';
import type { WikiVaultClient } from '../wiki/wiki-vault-client.js';
import { buildDTWriteGuard, buildKbWriteGuard, buildPlanWriteGuard, buildReadOnlyWriteGuard, installRoleTools } from '../roles/toolsets.js';
import { ensureLocalKbRoot } from '../wiki/local-kb.js';
import { installCleanFsTools } from '../roles/clean-fs-tools.js';
import { mountOrRecompose, type PresetMountLike } from '../roles/preset-installer.js';
import { injectGitCredentials, resolveGitPatFromCtx } from './git-credentials.js';

/** AgentSetup 第二参：宿主显式传入的未发布 Agent 实例。DSH 0.2.0 起 AgentSetup 为双参签名
 *  (agentCtx, agent)，且 ctx.agent 便捷挂载已移除——agent 只能经该参数获得，不再从 agentCtx 读取。 */
export interface SetupAgent {
  session?: { append?(type: string, data: unknown): void } | undefined;
}

/** 角色组合标记（会话10事故根因A）：setup 成功组合角色工具面后写入，live 复用前校验。 */
export interface RoleCompositionMarker { role: Role; taskId: string }

/** 组合标记存储：按 Agent 实例（incarnation）键控的进程内 WeakMap。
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
export const roleCompositions = new WeakMap<object, RoleCompositionMarker>();

/** 写入角色组合标记（setup 在 installRoleTools 成功后调用；导出仅供测试直接构造标记场景）。 */
export function markRoleComposition(agent: unknown, marker: RoleCompositionMarker): void {
  if (agent && typeof agent === 'object') roleCompositions.set(agent as object, marker);
}

/** 只读判定：该 agent incarnation 是否带角色组合标记（全局 guard 消费；不读 marker 内容）。
 *  与 markRoleComposition 同一 WeakMap 单一事实源；未标记 incarnation（GUI 新开/子代理）
 *  返回 false。 */
export function isRoleComposed(agent: unknown): boolean {
  return !!agent && typeof agent === 'object' && roleCompositions.has(agent as object);
}

/** runTask 内 setup 闭包的工厂形态：闭包体逐字承自 agent-runner（技术注释一字不动），
 *  服务经 deps 注入（原 this.ctx/kanban/wiki/configProvider）、外捕变量经 scope 注入；
 *  guard 注册顺序 = 契约：PT/DT 护栏在 markRoleComposition 后、P/W 护栏随后、git 凭据最后。 */
export function createTaskSetup(
  deps: { ctx: Context; kanban: KanbanService; wiki: WikiVaultClient; configProvider: ConfigProvider },
  scope: { task: Task; taskId: string; isDExecute: boolean; dRepo: string | null | undefined; sessionCwd: string },
): (agentCtx: Context, agent?: SetupAgent) => Promise<void> {
  const { task, taskId, isDExecute, dRepo, sessionCwd } = scope;
  return async (agentCtx: Context, agent?: SetupAgent): Promise<void> => {
    // 思考等级强制（waterfall）：宿主 selection 无 create-options 覆盖层（dsh-host-apiproxy 的
    // selectionFor 不消费 agentOptions），AgentOptions 也仅有 provider/model/maxTokens——agentOptions
    // 里的 reasoningEffort 不被宿主消费，新建角色会话思考等级会落回宿主默认。改走 DSH agent/request
    // waterfall 逐请求强制（宿主 installModelSelection 同机制），作用域仅本角色会话；
    // effort 可由 per-role config 覆盖，默认 'high'（与 model-candidates.ts 默认一致）。
    const effort = deps.configProvider.getEffective().roles?.models?.[task.assignee]?.reasoningEffort ?? 'high';
    const scoped = agentCtx as unknown as {
      on(event: 'agent/request', listener: (payload: unknown, next: () => Promise<Record<string, unknown>>) => Promise<Record<string, unknown>>): unknown;
    };
    scoped.on('agent/request', async (_payload, next) => {
      // 异常不吞：await next() 失败原样向上抛
      const resolved = await next();
      return { ...resolved, reasoningEffort: effort };
    });
    // 角色 agent 等同委派子 agent：固定 approval=never（避免后台会话悬挂等审批）。
    // P/W/D = full access（跨目录读：P 读仓库/外部实证、W 读计划、D 执行）；
    // 但 P 挂 plan 写护栏、W 挂只读护栏（写边界由工具级强制，防"改动源码"，不靠 prompt 软约束）；
    // PT/DT/V → workspace-write（评审/编排最小权限，PT/DT 只读护栏由 ToolGuard 独立保证）。
    // approval/sandbox 种子事件经 AgentSetup 第二参的 agent 显式直写（0.2.0 起 ctx.agent 挂载已移除）。
    const session = agent?.session;
    session?.append?.('approval/policy', { policy: 'never', source: 'delegation' });
    const fullAccess = isDExecute || task.assignee === 'p' || task.assignee === 'w';
    session?.append?.('sandbox/mode', fullAccess ? { mode: 'danger-full-access', source: 'delegation' } : { mode: 'workspace-write', source: 'delegation' });
    // 执行角色（P/W/D）先挂载裁剪 preset（kanban-p/w/d），把 shell/approval 等服务注入 agent scope；
    // 不再整包继承官方 code preset：bash/fs/fs-search 由裁剪组合装配，run_code/jobs/skill/goal/
    // plan-mode/compaction/delegation/web/todo 按角色裁剪（组合文件随包分发 + 运行时安装到
    // $DSH_HOME/.agent-presets/，见 preset-installer.ts）。否则官方 apply 会抛
    // "cannot get property shell without inject"。
    if (task.assignee === 'p' || task.assignee === 'w' || task.assignee === 'd' || task.assignee === 'pt' || task.assignee === 'dt') {
      const presets = (agentCtx as unknown as { get(n: string): unknown }).get('agentPresets') as
        | { mount(ctx: Context, id?: string): Promise<unknown> }
        | undefined;
      if (presets) {
        const presetId = 'kanban-' + task.assignee;
        try {
          // mountOrRecompose（2026-09-21）：blocked/unblock 多轮唤醒 resume 同一 session 时，
          // 二次 mount 会撞宿主 dsh-scope 一次性绑定（already bound to a parent）——收敛为
          // 已绑走 recompose 官方重链；其余挂载错误仍降级放行（角色工具面照常注册）。
          await mountOrRecompose(presets as unknown as PresetMountLike, agentCtx, presetId);
          console.error('[dsh-swarm][debug] preset mounted ' + presetId + ' role=' + task.assignee + ' task=' + taskId);
        } catch (err) {
          // preset 挂载失败不阻断：角色工具面仍注册，仅缺基座工具
          console.error('[dsh-swarm][debug] preset mount failed ' + presetId + ' role=' + task.assignee + ' task=' + taskId + ': ' + String(err));
        }
      }
    }
    await installRoleTools(agentCtx, task.assignee, { kanban: deps.kanban, wiki: deps.wiki, taskId: task.id, kbMode: deps.configProvider.mode });
    // danger-full-access 会话（P、D(execute)）write/edit/bash 菜单去毒
    // （agent scope shadow 注册干净版盖住宿主带毒版本 + execute 剥参转发，详见 src/roles/clean-fs-tools.ts）。
    // 挂载点选在 setup 内、preset.mount 之后：shadow 需经 get(name, agent) 取 preset standing
    // 祖先层里的宿主原定义（kanban-p/d 的 fs/bash 由 preset 提供），且必须在会话开始前完成注册。
    // 仅 P 与 D(execute)：两者是 danger-full-access 天花板，escalation 参数无更宽可升（必被拒）；
    // PT/DT 是 workspace-write（sandbox_permissions 扩权到天花板是合法功能，剥了破坏官方能力）；
    // W 虽 fullAccess 但只读护栏全拒 write，shadow 无意义（最小挂载面，V 无执行工具不涉及）。
    if (task.assignee === 'p' || isDExecute) {
      installCleanFsTools(agentCtx, agent);
    }
    // 组合标记——角色工具面成功组合后，把 { role, taskId } 记到进程内 WeakMap（键=Agent 实例）。
    // AgentSetup 第二参收到的 Agent 与发布后 agents.get(id) 返回的是同一实例，故此处键入的实例
    // 即 resumeOrReuse 里 agents.get 命中的实例（live 复用走标记匹配，能力无损）。
    if (agent) markRoleComposition(agent, { role: task.assignee, taskId: task.id });
    // 只读评审角色（PT/DT）注册 ToolGuard：拦截 tracked source 写入 / git mutation / 含写标记 bash。
    // 以 dsh-tools 类型为准：tools.guard(execution => reason|undefined)，execution.name/arguments 为实际字段。
    if (task.assignee === 'pt' || task.assignee === 'dt') {
      const repoRoot = dRepo ?? sessionCwd; // DT 评审目标仓库；PT 以会话工作区为只读边界
      const toolsSvc = (agentCtx as { tools?: { guard?: (g: (e: unknown) => string | undefined) => unknown } }).tools;
      // DT 额外叠加 wiki review namespace 收窄（projects/<repoSlug>/<chain>/review/）；
      // local KB 模式：DT 改用 KB 写护栏（唯一可写区域=本地库根，评审页经 fs 写库根），
      // remote 模式仍用 DT 收窄护栏（库根外全只读 + review namespace）。
      const kbMode = deps.configProvider.mode;
      const guardFn = task.assignee === 'dt'
        ? (kbMode === 'local' ? buildKbWriteGuard(ensureLocalKbRoot()) : buildDTWriteGuard(repoRoot, task.chainId))
        : buildReadOnlyWriteGuard(repoRoot);
      toolsSvc?.guard?.((e: unknown) => guardFn(e as { name?: string; arguments?: unknown }));
    }
    // P/W 挂写护栏（wsRoot = 链 workspaceDir = sessionCwd，同 PT/DT 解析方式）。
    // P = plan 写护栏（openspec/changes/** 内可写，禁改源码）；W = 只读护栏（交付=读计划→wiki API，
    // fs 零写——全名拦截，repo 外/workspace 内任意路径 fs 写一律拒，不再依赖 repoRoot 边界）。
    // 挂载方式同 PT/DT：tools.guard 是注册方法（dsh-tools 类型），execution 以 { name, arguments } 传入。
    if (task.assignee === 'p' || task.assignee === 'w') {
      const toolsSvc = (agentCtx as { tools?: { guard?: (g: (e: unknown) => string | undefined) => unknown } }).tools;
      // local KB 模式：W 改用 KB 写护栏（唯一可写区域=本地库根，交付页经 write 写库根），
      // remote 模式 W 仍只读护栏（fs 零写）；P 恒为 plan 写护栏（与 KB 模式无关）。
      const kbMode = deps.configProvider.mode;
      const guardFn = task.assignee === 'p'
        ? buildPlanWriteGuard(sessionCwd)
        : (kbMode === 'local' && task.assignee === 'w')
          ? buildKbWriteGuard(ensureLocalKbRoot())
          : buildReadOnlyWriteGuard(sessionCwd);
      toolsSvc?.guard?.((e: unknown) => guardFn(e as { name?: string; arguments?: unknown }));
    }
    // D(execute) 注入 git 凭据（repo-local http extraheader，GitLab glpat-* 用 oauth2 basic）。
    // 由插件进程（不受 D 会话沙箱限制）写入 <repo>/.git/config；PAT 经 DSH 凭据服务/env 解析；
    // 注入失败仅告警（用户自带凭据/SSH 的仓库不受影响），未配置 PAT 不注入。
    if (isDExecute && dRepo) {
      const pat = await resolveGitPatFromCtx(deps.ctx, process.env);
      if (pat) {
        const cred = injectGitCredentials(dRepo, pat);
        if (cred.ok) console.error('[dsh-swarm][debug] git credential injected task=' + taskId + ' targets=' + cred.detail);
        else console.error('[dsh-swarm][debug] git credential inject skipped task=' + taskId + ' repo=' + dRepo + ': ' + cred.detail);
      }
    }
  };
}
