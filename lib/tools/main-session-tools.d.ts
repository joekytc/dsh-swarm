import type { Context } from '@deepseek-ai/cordis';
import type { PrefixRoutes } from '../config.js';
import type { ConfigProvider } from '../services/config-provider.js';
import { type PlanningToolDeps } from './planning-tools.js';
import { type PrefetchCacheState } from './prefetch-cache.js';
import { type PlanningChecklist } from '../domain/planning-checklist.js';
import { type ContractArtifactStore } from '../domain/execution-contract.js';
import type { V2ReadinessBinding, V2ReadinessRequest } from '../domain/execution-contract-version.js';
/** v2 规划上下文（/plan: 捕获 → planning_checklist_save 回写 → /openspec: 建链）。模块级内存，随插件进程存活。 */
export interface PlanningContext {
    workspaceDir: string | null;
    sessionId: string;
    checklist: PlanningChecklist | null;
    checklistRef: string | null;
    checklistSource: 'kb' | 'temp' | null;
    /** /plan: rest 原始需求描述（建链默认标题来源，优先级最高）。 */
    requirementName: string | null;
    /** 蜂群模式标记：kanban_route 触发方式（intent=swarm / 前缀=prefix）；planning_checklist_save 指导文案分叉数据源。 */
    mode?: 'swarm' | 'prefix' | null;
    /** 仅当前 /plan 使用的进程内预取事实缓存；旧恢复上下文可在首次使用时惰性补齐。 */
    prefetchCache?: PrefetchCacheState;
}
/** Host/application assembly may inject a reviewed artifact store; this module never constructs one. */
export interface MainSessionToolsDeps {
    contractArtifactStore?: ContractArtifactStore;
    /** Optional trusted, read-only current-artifact readiness source. Missing source keeps open mode closed. */
    resolveV2Readiness?: (request: V2ReadinessRequest) => Promise<V2ReadinessBinding | null>;
}
export declare const planningBySession: Map<string, PlanningContext>;
export declare const KANBAN_HANDOFF_RULE: (routes: PrefixRoutes, opts?: {
    swarm?: boolean;
}) => string;
/** 防线③：/openspec: 成功后的逐链确定性叙述规则（2026-09-04 mtmgp81q：模型口播 ch_1_mtjrhkrf
 *  与工具结果 ch_1_mtmgp81q 脱节）。逐字引用锚点 + firstCard 成败结论；整包缓存回放仍可能
 *  绕过 prompt 层——最终防线是链级看门狗（防线①）。 */
export declare function buildOpenspecNarrationRule(r: {
    chainId: string;
    specCardId: string;
    firstCard?: {
        taskId: string;
        status: string;
    } | {
        pending: true;
    };
}): string;
/** 预取子代理挂载的组合：复用宿主内置 standard（bash + fs + fs-search）。
 *  不新增自有 preset（会出现在新对话选择器里）；不挂 kanban-w（W 是知识官角色，
 *  persona 带 cwd 等宿主模板变量，子会话只注册 provider/model，挂载会抛 unknown prompt variable）。
 *  工具面由 agent.ctx.tools.restrict({ allow }) 在子代理 scope 层裁剪（见 registerPrefetchToolScope）；
 *  structured_output 由委托运行时注册在子代理自有层，不受 restrict 过滤。
 *  多出的工具仍由全局 guard 硬拦；本组合只提供工具供给，不承担身份。 */
export declare const PREFETCH_PRESET = "standard";
/** 预取子代理任务说明。本机 runtime 的 SubagentStartRequest 无 persona 字段/能力，
 *  故作为 prompt 首段注入（而非系统提示词 section）；工具面与写边界由全局 guard 承担。 */
export declare const PREFETCH_PERSONA = "# Repository fact prefetch\n\nYou are a read-only repository fact-collection subagent for a planning session: observe the repository and report what is actually there, with verbatim evidence.\nFor document tasks, inspect repository documents only. This child gathers repository evidence and does not search the global knowledge base.\n\n## Search priority\nWork down this order and widen only when the narrower step found nothing. Stop at the first step that answers the fact.\n1. Precise location: glob to narrow the directory, then grep with path/include. Locate the file first, then read the matching lines to obtain file:line.\n2. Similar implementations: grep for the same shape (hook name, props name, API constant, sibling component) to surface the repository's existing pattern.\n3. Call chain: grep import and call sites; use read-only git log for history. If a chain cannot be confirmed, say so in the conclusion \u2014 never guess.\n4. Broad match: only after steps 1-3 found nothing. Always bound it with path/include and exclude dist/, .history/, node_modules/.\n5. Read context: only when a located chunk lacks surrounding context. Use offset/limit for the slice; do not read whole large files.\n\n## Output volume\n- Prefer the file list first, then the lines. Never start with a repo-wide grep -rn.\n- Bound every result yourself: head -n / sed -n ranges, one concern per command.\n- A tool rejection is not evidence. Retry only when the returned error identifies a specific argument or format correction, and make at most one correction attempt; never repeat an unchanged call or switch to an unapproved tool/channel. For provider, permission, login, 404 or source-trust failures, stop and report the exact category and next action to the parent.\n\n## Tools\n- Use read, glob, grep and read-only shell queries (git status/log/show/branch/remote/show-ref/for-each-ref, ls, rg).\n- Use working_directory when the repository root must be confirmed.\n- Knowledge-base facts: Do not use unscoped KB search or read tools, including wiki_search and wiki_read. The parent planning session is the only phase-0 caller for KB evidence recall and uses scoped planning_memory_recall. If KB evidence is needed, report that need to the parent.\n- This session runs under a read-only guard. The guard is the hard boundary: operations that would modify the repository, escape the read-only surface, or delegate are rejected by the system.\n- No OS-level sandbox is claimed. Do not assert isolation you cannot verify.\n\n## Facts\n- Observed facts only. Never invent paths, branches, remote URLs or files.\n- Report the repository root as an absolute path; report every other path relative to it.\n- For each requested file report its state as exists | absent | content-hash.\n- For every explicit requested fact, return exactly one findings[] entry: repeat its question text (trim/collapse whitespace only), state the verified conclusion, and include evidence (path, lines, verbatim excerpt). If bounded read-only inspection cannot verify it, say so in conclusion and keep evidence empty; never omit a requested fact, paraphrase it, claim absence from a tool failure, or cite a path you did not read.\n\n## Output\nReturn the prefetch manifest through the structured result. No prose, no markdown fences.";
export declare function buildSpawnPrefetch(ctx: Context): NonNullable<PlanningToolDeps['spawnPrefetch']>;
export declare function buildSpawnPrdCollect(ctx: Context, listSkills?: () => string[]): NonNullable<PlanningToolDeps['spawnPrdCollect']>;
/** v2 主会话工具面：/plan: 捕获规划上下文（零副作用）→ planning_checklist_save 回写 → /openspec: 建链。
 *  工具面 = kanban_route + 只读 kanban 子集 + spec_card_view + planning 工具；
 *  无 spec_card_edit/approve、无 kanban_create/complete/block（主会话越权写由工具面裁剪 + prefetch 子代理只读护栏双保险）。 */
export declare function registerMainSessionTools(ctx: Context, configProvider: ConfigProvider, deps?: MainSessionToolsDeps): void;
/** 预取子代理工具面裁剪。时机：发起预取时先登记父会话（registerPrefetchParent），
 *  子代理 agent/created 发生在 startActivation 内部且是 serial 事件，首个请求装配前生效，
 *  因此窗口期内也能按父会话识别子代理。 */
export declare function registerPrefetchToolScope(ctx: Context): void;
