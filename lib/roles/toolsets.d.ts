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
export declare function buildDTWriteGuard(repoRoot: string, chainId: string, prefix?: string | (() => string)): (execution: {
    name?: string;
    arguments?: unknown;
}) => string | undefined;
export declare function buildReadOnlyWriteGuard(repoRoot: string, opts?: {
    skipGitCheck?: boolean;
    allowGitVerb?: (segment: string, verb: string, match: RegExpMatchArray) => boolean;
    /**
     * 写面范围：
     *  - 'strict'（默认，PT/W/独立会话）：fs 写全名拦截 + bash 写标记即拒（任何写都不放行）。
     *  - 'repo-code'（DT）：闸门保护交付仓库与代码文件——仓库内任何写、仓库外代码文件写 → 拒；
     *    只读探查（解释器 -e/-c 内无写 API）与仓库外非代码文件写 → 放行。
     */
    writeScope?: 'strict' | 'repo-code';
    /** swarm 主会话专用：strict 写面下把解释器 -e/-c 改为内容感知判定。 */
    contentAwareInline?: boolean;
}): (execution: {
    name?: string;
    arguments?: unknown;
}) => string | undefined;
/** 本地模式 KB 写护栏：全名只读拦截（base）之上，仅对「实际写目标全部为
 *  库根内绝对路径」的写操作豁免。目标提取不到 / 相对路径 / 越界 → 维持 base 拒绝（fail-closed）。
 *  仅 local 模式对 W/DT 装配；remote 模式仍用 buildReadOnlyWriteGuard（库根写也被拒）。
 *  bash 目标提取走共享分析器（src/roles/bash-write-analysis.ts）：与 P 写护栏同一套
 *  写意图/写目标判定，heredoc 正文与引号内的 `>` 不再被当成重定向。 */
export declare function buildKbWriteGuard(kbRoot: string, opts?: {
    writeScope?: 'strict' | 'repo-code';
}): (execution: {
    name?: string;
    arguments?: unknown;
}) => string | undefined;
/** P 专用写护栏：读全放行；git mutation 一律拒绝；写仅允许目标仓库 openspec/changes 目录。
 *  直接 fs 写工具 → 路径经 resolve 归一化后须落在 <workspaceRoot>/openspec/changes/ 之下（相邻段对判定）；
 *  bash 命令 → 写意图与写目标分开判定（src/roles/bash-write-analysis.ts）：
 *  重定向目标 / 写 API 实参 / 原位编辑器文件逐条经 resolve+isPlanTarget 校验
 *  （杀 openspec/changes/../.. 穿越写源码），相对路径按命令的有效工作目录解析。
 *  源码/src/lib/tests 等写不入——"禁止改动源码"为工具级硬约束，非 prompt 软约束；
 *  但目标无法解析时只能说"无法确认写入目标"，不得断言越界（2026-11-26 P 卡事故修正）。
 *  execution 以 dsh-tools 形态 { name, arguments } 传入（与 buildReadOnlyWriteGuard 一致）。 */
export declare function buildPlanWriteGuard(workspaceRoot: string): (execution: {
    name?: string;
    arguments?: unknown;
}) => string | undefined;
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
    tddBootstrap?: () => {
        enabled?: boolean;
        verifiedStacks?: string[];
    } | undefined;
    runtimeIdentity?: RuntimeIdentity;
}): Promise<void>;
export declare function isCompletedRoleReadTool(name: string): boolean;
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
export declare function registerDtTaskChain(taskId: string, chainId: string): void;
export declare function unregisterDtTaskChain(taskId: string): void;
/** Planning child native read-only tools; this list excludes every workflow/write surface. */
export declare const PLANNING_CHILD_BASE_TOOLS: readonly ["bash", "read", "grep", "glob", "working_directory", "skill", "web_search", "web_fetch"];
/** Exact MCP retrieval tools approved for planning children; no MCP write tools. */
export declare const PLANNING_CHILD_MCP_TOOLS: readonly ["mcp__codegraph__codegraph_search", "mcp__yapi-auto-mcp__yapi_global_search", "mcp__yapi-auto-mcp__yapi_search_apis", "mcp__yapi-auto-mcp__yapi_get_api_desc", "mcp__yapi-auto-mcp__yapi_get_categories", "mcp__yapi-auto-mcp__yapi_list_projects"];
/** Huashu CDP read-only tools. Tabs actions are constrained by the planning-child guard. */
export declare const PLANNING_CHILD_CDP_TOOLS: readonly ["mcp__huashu-chrome__tabs", "mcp__huashu-chrome__navigate", "mcp__huashu-chrome__read_text", "mcp__huashu-chrome__query", "mcp__huashu-chrome__snapshot", "mcp__huashu-chrome__scroll", "mcp__huashu-chrome__wait", "mcp__huashu-chrome__screenshot"];
export declare const PLANNING_CHILD_ALLOWED_TOOLS: readonly ["bash", "read", "grep", "glob", "working_directory", "skill", "web_search", "web_fetch", "mcp__codegraph__codegraph_search", "mcp__yapi-auto-mcp__yapi_global_search", "mcp__yapi-auto-mcp__yapi_search_apis", "mcp__yapi-auto-mcp__yapi_get_api_desc", "mcp__yapi-auto-mcp__yapi_get_categories", "mcp__yapi-auto-mcp__yapi_list_projects", "mcp__huashu-chrome__tabs", "mcp__huashu-chrome__navigate", "mcp__huashu-chrome__read_text", "mcp__huashu-chrome__query", "mcp__huashu-chrome__snapshot", "mcp__huashu-chrome__scroll", "mcp__huashu-chrome__wait", "mcp__huashu-chrome__screenshot"];
/** 需求调查子代理身份判定的注入面。preset 读面必须由调用方注入统一 activeSessionPresetOf，
 *  不得用含 defaultId 回退的 sessionPresetOf；父代理解析失败即不在范围内（回退宿主 sandbox）。 */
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
/** 蜂群模式主会话硬闸：全局 guard，按会话 preset==='swarm'
 *  精准判定（先例 buildSubagentTreeGuard）。**必须用统一 preset 读面**：web「蜂群模式」标签会话的
 *  header 落宿主默认 'ptc'（2026-09-17 实测），只读 header 会让本闸对目标会话整体失效。
 *  swarm 会话 = 扩权参数教学拦截（宿主 bash/write/edit
 *  schema 广播 sandbox_permissions/justification，模型带参重试会触发天花板会话 approveEscalation
 *  死循环——独立 DT 同款拦截）+ git 反选（与独立 DT 共用 GIT_MUTATION_VERBS/dualVerbGitDenyReason，
 *  buildPlanWriteGuard 同款分段提取判定，跳过 git 全局选项、提取不到动词 fail-closed，先行判定——
 *  git 变更动词多数同时命中只读基座的写标记，须以 swarm-guard 文案优先返回）+ 只读基座
 *  （buildReadOnlyWriteGuard：直接写工具全名拦截 + bash 写标记）。其余会话恒放行
 *  （角色会话自有 agent scope 护栏兜底，双保险不叠加）。 */
export declare function buildSwarmSessionGuard(deps?: SubagentGuardDeps): (execution: {
    name?: string;
    arguments?: unknown;
    agent?: unknown;
}) => string | undefined;
/** 独立评审（standalone DT）全局硬闸。独立会话判定（同时成立）：
 *  会话 preset === 'kanban-dt'（经 deps.readPreset 统一读面）、未经角色组合标记（!isRoleComposed）、parentSession
 *  非 kbn- 前缀（与 buildSubagentTreeGuard 判据对齐：有 kbn- parentSession 的是链上系
 *  DT 子代理，交由该 guard 管——其 incarnation 可能无组合标记、宿主 id 也可能非 kbn-
 *  前缀，漏判会把链评审写入误当独立模式拒掉）、且（能从 execution.agent 取到 session
 *  id 时）id 非 kbn- 前缀。不满足 → 不走独立规则。
 *  独立模式规则（按序）：
 *  1. kanban 写工具（complete/block/comment/heartbeat/create）→ 拒（独立评审不挂任务链）；
 *  2. bash/write/edit → 扩权参数教学拦截（sandbox_permissions/justification 任一
 *     出现即拒并教模型去参——只读会话无扩权场景，宿主沙箱校验报错文案晦涩）；bash
 *     再过 git 反选（swarm-guard 同款分段提取：&&/||/;/|/换行 分段、跳过全局选项、提取不到
 *     动词 fail-closed 拒）：仅禁变更动词与双态动词的变更子形态（见 GIT_STANDALONE_DENY_VERBS
 *     /standaloneGitDenyReason），查询、clone/fetch、裸 checkout/switch 放行；非 git 段不因
 *     git 规则拒绝；最后挂只读基座 buildReadOnlyWriteGuard（写动词/重定向照拒；clone/fetch
 *     落盘是 git 自身行为，BASH_WRITE_RE 无此二动词天然放行，无需特判）；
 *  3. wiki_write（独立模式）→ 仅放行 projects/<repo>/reviews/<主题>-<日期>/ 命名空间；
 *  4. wiki_write（非独立会话）→ 链上组合会话（isRoleComposed）放行（自有 agent-scope
 *     guard 管，链命名空间写入绝不被本 guard 误拦）；swarm 主会话与 W preset 会话放行
 *     （2026-09-16 放宽，写面由工具内路径白名单约束）；其余（main/未知 GUI）拒绝
 *     ——评审工具全局注册后 wiki_write 收紧到评审/知识会话；
 *  5. 其余工具（read/glob/grep/ocr_review/wiki_read/wiki_search 等）→ 放行。 */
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
