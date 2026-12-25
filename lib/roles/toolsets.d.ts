import type { Context } from '@deepseek-ai/cordis';
import { KanbanService } from '../domain/kanban-service.js';
import { WikiVaultClient } from '../wiki/wiki-vault-client.js';
import type { Role } from '../domain/types.js';
import type { RoleContractRole } from '../domain/role-contract.js';
import type { RuntimeIdentity } from '../domain/runtime-execution.js';
import type { ConfigProvider } from '../services/config-provider.js';
import { isRoleComposed } from '../dispatcher/session-identity.js';
export { isRoleComposed };
/** 判定 wiki 路径是否位于 DT 评审命名空间 projects/<repoSlug>/<chainId>/review/
 *  （repoSlug=[a-z0-9-]+ 通配，chainId 精确匹配；拒绝 ../、绝对路径、跨链、旧格式直挂根）。 */
export declare function isReviewNamespacePath(pagePath: string, chainId: string, repoSlug?: string, prefix?: string): boolean;
/**
 * DT 写护栏 = PT 只读护栏（源码/git/写标记 bash 拒绝）+ wiki_write 仅 review namespace 收窄。
 * repoRoot 为 D 目标仓库；chainId 用于 wiki 评审命名空间校验。
 *
 * 写面语义（2026-12-10 纠正）：DT 闸门保护的是**交付仓库与代码文件**，不是「禁止一切写」。
 * DT 要独立复核交付证据，必须能跑只读探查（`node -e "fs.readFileSync(...)"` 断言脚本等），
 * 旧闸门把「解释器 -e/-c」一律当写意图，于是把只读复核命令误拒（真实卡 t_1_mxgxes6g 被拦 38 次）。
 * 故 DT 用 repo-code 闸门：仓库内任何写 + 仓库外代码文件写 → 拒；只读探查与仓库外临时文件 → 放行。
 */
export declare function buildDTWriteGuard(repoRoot: string | readonly string[], chainId: string, prefix?: string | (() => string)): (execution: GuardExecution) => string | undefined;
type GuardExecution = {
    name?: string;
    arguments?: unknown;
    agent?: unknown;
};
/** Reviewers share shell and direct-tool path policy. KB exceptions are per target. */
export declare function buildReadOnlyWriteGuard(repoRoot: string | readonly string[], opts?: {
    writeScope?: 'strict' | 'repo-code';
    kbRoot?: string;
}): (execution: GuardExecution) => string | undefined;
export declare function buildKbWriteGuard(kbRoot: string, opts?: {
    writeScope?: 'strict' | 'repo-code';
    protectedRoots?: readonly string[];
}): (execution: GuardExecution) => string | undefined;
/** P writes only to the canonical openspec/changes tree. */
export declare function buildPlanWriteGuard(workspaceRoot: string): (execution: GuardExecution) => string | undefined;
export declare function roleDescriptorKey(role: Role): RoleContractRole | undefined;
/** 按角色在 agent scope 注册工具面（统一注册策略）：
 *  所有 kanban 工具从工具工厂选取；执行身份来自 exec.agent，任务绑定来自装配闭包。
 *  can() 权限兜底仍保留在工具 execute 内（纵深防御第二道）。 */
export declare function installRoleTools(agentCtx: Context, role: Role, deps: {
    kanban: KanbanService;
    wiki: WikiVaultClient;
    taskId?: string;
    chainId?: string;
    kbMode?: 'remote' | 'local';
    getPagePrefix?: () => string;
    runtimeIdentity?: RuntimeIdentity;
}): Promise<void>;
export declare function isCompletedRoleReadTool(name: string): boolean;
export declare function isRoleDialogueTool(name: string): boolean;
/** 当前角色（D/P/W/PT/DT）在 setup 期裁剪继承工具面：allow 求交失败退 deny 大件前缀，
 *  再失败保留继承面并告警。返回 mode/names 供留痕；disposer 随 agent scope 释放。 */
export declare function applyRoleToolRestriction(agentCtx: unknown, role: Role, opts?: RoleToolRestrictionOptions): {
    mode: 'allow' | 'deny' | 'none';
    names: string[];
};
export interface RoleToolRestrictionOptions {
    mcpAllow?: string[];
    warn?: (msg: string) => void;
}
/** Global execution boundary for persisted kbn task sessions and their children. */
export declare function buildCompletedRoleSessionGuard(kanban: KanbanService, opts?: {
    kbMode?: 'remote' | 'local';
    pagePrefix?: string | (() => string);
    trustedPublication?: boolean;
}): (execution: {
    name?: string;
    arguments?: unknown;
    agent?: unknown;
}) => string | undefined;
export declare function registerDtTaskChain(taskId: string, chainId: string, repoRoots?: readonly string[]): void;
export declare function unregisterDtTaskChain(taskId: string): void;
/** Planning child native read-only tools; this list excludes every workflow/write surface. */
export declare const PLANNING_CHILD_BASE_TOOLS: readonly ["bash", "pwsh", "read", "grep", "glob", "working_directory", "skill", "web_search", "web_fetch"];
/** Exact MCP retrieval tools approved for planning children; no MCP write tools. */
export declare const PLANNING_CHILD_MCP_TOOLS: readonly ["mcp__codegraph__codegraph_search", "mcp__yapi-auto-mcp__yapi_global_search", "mcp__yapi-auto-mcp__yapi_search_apis", "mcp__yapi-auto-mcp__yapi_get_api_desc", "mcp__yapi-auto-mcp__yapi_get_categories", "mcp__yapi-auto-mcp__yapi_list_projects"];
/** Huashu CDP read-only tools. Tabs actions are constrained by the planning-child guard. */
export declare const PLANNING_CHILD_CDP_TOOLS: readonly ["mcp__huashu-chrome__tabs", "mcp__huashu-chrome__navigate", "mcp__huashu-chrome__read_text", "mcp__huashu-chrome__query", "mcp__huashu-chrome__snapshot", "mcp__huashu-chrome__scroll", "mcp__huashu-chrome__wait", "mcp__huashu-chrome__screenshot"];
export declare const PLANNING_CHILD_ALLOWED_TOOLS: readonly ["bash", "pwsh", "read", "grep", "glob", "working_directory", "skill", "web_search", "web_fetch", "mcp__codegraph__codegraph_search", "mcp__yapi-auto-mcp__yapi_global_search", "mcp__yapi-auto-mcp__yapi_search_apis", "mcp__yapi-auto-mcp__yapi_get_api_desc", "mcp__yapi-auto-mcp__yapi_get_categories", "mcp__yapi-auto-mcp__yapi_list_projects", "mcp__huashu-chrome__tabs", "mcp__huashu-chrome__navigate", "mcp__huashu-chrome__read_text", "mcp__huashu-chrome__query", "mcp__huashu-chrome__snapshot", "mcp__huashu-chrome__scroll", "mcp__huashu-chrome__wait", "mcp__huashu-chrome__screenshot"];
export interface PlanningChildGuardDeps {
    readPreset?(agent: unknown): string;
    readParentPreset?(agent: unknown): string;
    resolveParentAgent?(sessionId: string): unknown;
}
/** 统一身份判定：origin=subagent、child live preset=standard、父会话可解析且
 *  parent live preset=swarm，四者全中才算受 planning child 约束。parentSession 是创建事实。 */
export declare function isPlanningResearchChild(agent: unknown, deps: PlanningChildGuardDeps): boolean;
/** 全局 planning child 写护栏：身份成立时先复用 swarm 主会话硬闸
 *  （扩权参数、git 反选、只读基座），再按工具白名单及 CDP 参数约束判定，不复制任何 swarm 规则；
 *  身份不成立恒放行，回退宿主 sandbox。 */
export declare function buildPlanningChildGuard(deps: PlanningChildGuardDeps): (execution: {
    name?: string;
    arguments?: unknown;
    agent?: unknown;
}) => string | undefined;
export interface SubagentGuardDeps {
    /** kbn-<taskId> → chainId 同步解析（缺省用 module 缓存；测试注入用）。 */
    getTaskChainId?(taskId: string): string | undefined;
    /** 会话 preset 读取（生产由 dispatcher 注入 session-preset.ts 的统一实现；缺省回落 header
     *  ——创建事实，仅供测试/未接线场景保留既有行为）。 */
    readPreset?(agent: unknown): string;
    getPagePrefix?(): string;
}
/** 全局子代理写护栏：仅 DT 角色会话的"子代理"（preset === 'kanban-dt' 且
 *  header.parentSession 为 kbn-<taskId> 前缀）应用 buildDTWriteGuard。判据：parentSession
 *  缺失或非 kbn- 前缀 → 放行（DT 父会话自身或无关会话；DT 父会话只读由 agent.ctx guard
 *  兜底，双保险）。repoRoot 取子代理 header.cwd（继承 DT 会话 cwd=评审目标仓库）；缺省
 *  '/'（写标记全拦的保守形态）。chainId 从 parentSession（kbn-<taskId>）解析；解析不到
 *  → 空（wiki_write fail-closed 全拒，源码写拦截不受影响）。
 *  preset 判定经 deps.readPreset（统一实现）：子代理继承父组合，引擎真相同样有答案；
 *  header.parentSession 仍是创建事实（子代理会话由 agent-runner 建，不存在空白期改 preset 的窗口）。 */
export declare function buildSubagentTreeGuard(deps?: SubagentGuardDeps): (execution: {
    name?: string;
    arguments?: unknown;
    agent?: unknown;
}) => string | undefined;
/** Only the swarm leader may create a worktree inside the session workspace. */
export declare function buildSwarmSessionGuard(deps?: SubagentGuardDeps): (execution: {
    name?: string;
    arguments?: unknown;
    agent?: unknown;
}) => string | undefined;
/** wiki_write 会话级放行 preset 默认白名单：与 config.ts wikiWritePresets 默认值同源，
 *  仅供 guard deps 未接线（测试/裸调用）时兜底；生产经 dispatcher 注入热读配置。
 *  'ptc'：普通（PTC 模式）会话亦可写 wiki 命名空间——写面本身由 wiki_write 工具内的
 *  六类命名空间白名单硬约束；2026-09-17 起 preset 判定走统一读面（session-preset.ts），
 *  'ptc' 不再是「蜂群会话被误读成 ptc」的兜底，而是显式放行普通会话。 */
export declare const DEFAULT_WIKI_WRITE_PRESETS: ReadonlyArray<string>;
export interface StandaloneDtGuardDeps {
    /** wiki_write 放行 preset 白名单热读（dispatcher 注入 () => getEffective().wikiWritePresets；
     *  缺省回落 DEFAULT_WIKI_WRITE_PRESETS——测试与未接线场景保持默认行为）。 */
    getWikiWritePresets?: () => ReadonlyArray<string>;
    /** 会话 preset 读取（生产由 dispatcher 注入 session-preset.ts 的统一实现；缺省回落 header
     *  ——创建事实，仅供测试/未接线场景保留既有行为）。 */
    readPreset?(agent: unknown): string;
    getPagePrefix?(): string;
}
export declare function buildStandaloneWGuard(deps?: StandaloneDtGuardDeps & {
    kbMode?: 'remote' | 'local';
}): (execution: {
    name?: string;
    arguments?: unknown;
    agent?: unknown;
}) => string | undefined;
export declare function buildStandalonePtGuard(deps?: StandaloneDtGuardDeps): (execution: {
    name?: string;
    arguments?: unknown;
    agent?: unknown;
}) => string | undefined;
export declare function buildStandaloneDtGuard(deps?: StandaloneDtGuardDeps): (execution: {
    name?: string;
    arguments?: unknown;
    agent?: unknown;
}) => string | undefined;
/** 独立评审工具全局注册：ocr_review + wiki 三原语（wiki_read/wiki_search/wiki_write）。
 *  独立评审不经 agent-runner 角色组合，角色工具面不存在，故在插件全局 ctx 注册；
 *  caller 从 exec.agent 解析实际身份，wiki_write 的会话级收紧由
 *  buildStandaloneDtGuard 完成（链上组合会话/swarm 主会话/W preset 会话放行，
 *  main/未知 GUI 拒绝）。
 *  wiki 客户端按 kbMode 构造（与 registerMainSessionTools 同源：remote 优先 ctx.get('wiki')
 *  注入（测试 mock），生产热读取 getEffective().wikiVault；local 走 LocalWikiClient）。
 *  local 模式不注册 wiki_write：LocalWikiClient.abs 只接受 wiki/** 形态，而 wiki_write
 *  工具边界只放行 projects/... 命名空间——双锁死（任何路径都写不进）。与链上 DT local
 *  行为一致（走 skill/fs 工具而非 wiki 原语）；wiki_read/wiki_search 不受写路径白名单
 *  约束，照常注册。
 *  registry 缺失会阻止 dispatcher 启动，避免无守卫的独立评审工具面。 */
export declare function registerStandaloneReviewerTools(ctx: Context, configProvider: ConfigProvider, holdDisposer?: (dispose: () => void) => void): () => void;
