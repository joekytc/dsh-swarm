import { pendingRevision } from '../domain/block-recovery.js';
import { resolveCaller, type ToolExecContext } from '../tools/tool-caller.js';
import { guardToolDefinition } from '../tools/tool-call-guard.js';
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { classifyPathContainment } from '../dispatcher/target-repo.js';
import type { Context } from '@deepseek-ai/cordis';
import { KanbanService } from '../domain/kanban-service.js';
import type { KanbanProvider } from '../services/kanban-provider.js';
import { WikiVaultClient } from '../wiki/wiki-vault-client.js';
import type { Role } from '../domain/types.js';
import type { RoleContractRole } from '../domain/role-contract.js';
import type { RuntimeIdentity } from '../domain/runtime-execution.js';
import { isInsideKbRoot, ensureLocalKbRoot } from '../wiki/local-kb.js';
import { LocalWikiClient } from '../wiki/local-kb-client.js';
import type { ConfigProvider } from '../services/config-provider.js';
import { isStandaloneReviewNamespacePath } from '../domain/ocr-review.js';
import { getSessionComposition, isRoleComposed } from '../dispatcher/session-identity.js';
import { headerPresetOf } from '../dispatcher/session-preset.js';
import { roleForTask } from '../dispatcher/contract-view.js';
import { wPublicationPhase } from '../domain/review-target.js';
import { ESCALATION_PARAM_KEYS } from './clean-fs-tools.js';
import { isMainSessionActivated } from '../tools/main-session-activation.js';
import { CODE_FILE_RE, DIRECT_WRITE_TOOLS } from '../domain/write-markers.js';
import { runtimeAttemptKey, runtimeTargetKey } from '../domain/runtime-execution.js';
import { reviewDeliveryTarget } from '../domain/current-review-evidence.js';
import { resolveDtDeliveryTask, resolveDtReviewRepoRoots } from '../domain/dt-recheck.js';
import { isHistoricalChain } from '../domain/execution-contract-version.js';
import { hostSessionId, taskIdFromRoleSessionId } from '../domain/session-rotation.js';
import { shellSkipsGitHooks, evaluateInlineScript, evaluateShellCommand, type ShellGuardVerdict } from '../domain/command-effect.js';
import { powerShellSkipsGitHooks, evaluatePowerShellCommand } from '../domain/powershell-effect.js';
import { brandScopedTool, registerScopedToolIdempotent } from './scoped-tool-registration.js';
export { isRoleComposed };
import { resolveApprovedRepoBindings } from '../domain/contract-policy.js';
import { buildKanbanTools, type ToolCaller } from '../tools/kanban-tools.js';
import { buildSpecCardTools } from '../tools/spec-card-tools.js';
import { buildContractPublicationTool, buildWikiTools } from '../tools/wiki-tools.js';
import { buildPrefetchTools } from '../tools/prefetch-tools.js';
import { buildOcrReviewTool } from '../tools/ocr-review-tools.js';
import { WikiWorker } from './wiki-worker.js';
import { chainRepoSlug } from '../domain/memory.js';

/** git 只读护栏的拒绝文案（2026-12-10 补可执行指引）：
 *  真实 DT 卡被拒后连续 20+ 次改写方式绕过（update-index / git show > / tee / dd / git apply…），
 *  白烧预算；文案要直接指向正确出口——如实报告并请人工还原，不要自己动仓库。 */
const GIT_READ_DENY = 'Git 只读护栏：仅允许 status/log/show/diff 等只读命令；'
  + '评审角色不得改 git 索引、工作区或提交。若工作区已被污染，如实报告并请人工还原，不要自行改写仓库。';

/** 只读 git 动词带了输出写文件选项时的拒绝文案（与 shell 形态同一口径）。 */
const GIT_OUTPUT_DENY = 'Git 只读护栏：不允许通过 Git 输出参数写文件或创建 lost-found';

/** 判定 wiki 路径是否位于 DT 评审命名空间 projects/<repoSlug>/<chainId>/review/
 *  （repoSlug=[a-z0-9-]+ 通配，chainId 精确匹配；拒绝 ../、绝对路径、跨链、旧格式直挂根）。 */
export function isReviewNamespacePath(pagePath: string, chainId: string, repoSlug?: string, prefix = 'projects/'): boolean {
  const p = String(pagePath ?? '');
  if (!p || p.startsWith('/') || p.includes('..') || !p.startsWith(prefix)) return false;
  const chain = chainId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const repo = repoSlug ? repoSlug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '[a-z0-9-]+';
  return new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${repo}\\/${chain}\\/review\\/`).test(p);
}

/**
 * DT 写护栏 = PT 只读护栏（源码/git/写标记 bash 拒绝）+ wiki_write 仅 review namespace 收窄。
 * repoRoot 为 D 目标仓库；chainId 用于 wiki 评审命名空间校验。
 *
 * 写面语义（2026-12-10 纠正）：DT 闸门保护的是**交付仓库与代码文件**，不是「禁止一切写」。
 * DT 要独立复核交付证据，必须能跑只读探查（`node -e "fs.readFileSync(...)"` 断言脚本等），
 * 旧闸门把「解释器 -e/-c」一律当写意图，于是把只读复核命令误拒（真实卡 t_1_mxgxes6g 被拦 38 次）。
 * 故 DT 用 repo-code 闸门：仓库内任何写 + 仓库外代码文件写 → 拒；只读探查与仓库外临时文件 → 放行。
 */
export function buildDTWriteGuard(repoRoot: string | readonly string[], chainId: string, prefix: string | (() => string) = 'projects/'): (execution: GuardExecution) => string | undefined {
  const base = buildReadOnlyWriteGuard(repoRoot, { writeScope: 'repo-code' });
  return (execution) => {
    const name = String(execution?.name ?? '');
    if (name === 'wiki_write') {
      const args = execution?.arguments ?? {};
      const pagePath = String(args && typeof args === 'object' ? (args as Record<string, unknown>)['pagePath'] ?? '' : '');
      const currentPrefix = typeof prefix === 'function' ? prefix() : prefix;
      if (!isReviewNamespacePath(pagePath, chainId, undefined, currentPrefix)) return 'wiki-write-outside-review-namespace: DT may only write current chain review namespace';
    }
    return base(execution);
  };
}

type GuardExecution = { name?: string; arguments?: unknown; agent?: unknown };

function executionCwd(execution: GuardExecution, fallback: string): string {
  const session = extractSessionHeader(execution.agent)?.cwd || fallback;
  const args = execution.arguments as { workdir?: unknown } | undefined;
  // Shell tools accept a workdir override. Direct filesystem tools use the session directory.
  if ((execution.name !== 'bash' && execution.name !== 'pwsh') || typeof args?.workdir !== 'string' || !args.workdir) return session;
  return resolve(session, args.workdir);
}

const SHELL_TOOL_NAMES = new Set(['bash', 'pwsh']);

/** One evaluator selection for every shell surface: bash → POSIX reader, pwsh → PowerShell reader. */
function evaluateShellTool(
  name: string,
  args: Record<string, unknown>,
  policy: Parameters<typeof evaluateShellCommand>[1],
): ShellGuardVerdict {
  if (name === 'pwsh') return evaluatePowerShellCommand(String(args.command ?? ''), policy);
  if (name === 'bash') return evaluateShellCommand(String(args.command ?? ''), policy);
  return evaluateInlineScript(String(args.code ?? ''), policy);
}

function isProtectedWriteTarget(target: string, repoRoots: readonly string[], cwd: string): boolean {
  if (!target.trim() || !repoRoots.length || (!isAbsolute(target) && !cwd)) return true;
  const path = resolve(cwd, target);
  return CODE_FILE_RE.test(path) || repoRoots.some(root => {
    if (!root || root === '/' || path === root || path.startsWith(root + sep)) return true;
    const result = classifyPathContainment(path, root);
    return result.kind !== 'outside' || CODE_FILE_RE.test(result.targetPath);
  });
}

/** 直接写工具的写目标参数（write/edit 的 file_path、mv/cp 的两端等）。 */
function writeToolTargets(args: Record<string, unknown>): string[] {
  const keys = ['file_path', 'filePath', 'path', 'source', 'destination', 'from', 'to', 'src', 'dest'];
  const targets: string[] = [];
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) targets.push(value.trim());
  }
  return targets;
}

/** Map a shell-effect verdict to the role-facing denial text. */
function shellGuardVerdictMessage(verdict: ShellGuardVerdict, gitMessage: string): string | undefined {
  if (verdict.ok) return undefined;
  if (verdict.kind === 'git-output') return gitMessage === GIT_READ_DENY ? GIT_OUTPUT_DENY : gitMessage;
  if (verdict.kind === 'git') return gitMessage;
  if (verdict.kind === 'write-unknown' || verdict.kind === 'opaque') {
    return 'write-to-repo-source-denied: 无法确认该命令的写入目标（只读角色不得修改交付仓库或代码文件）；请改用只读查询，需要改动时走工作流或请用户授权';
  }
  const detail = verdict.detail ? `（${verdict.detail}）` : '';
  return `write-to-repo-source-denied: 写目标属于交付仓库或代码文件，只读角色不得修改${detail}；请改用只读查询，需要改动时走工作流或请用户授权`;
}

/** Reviewers share shell and direct-tool path policy. KB exceptions are per target. */
export function buildReadOnlyWriteGuard(
  repoRoot: string | readonly string[],
  opts: {
    writeScope?: 'strict' | 'repo-code';
    kbRoot?: string;
  } = {},
): (execution: GuardExecution) => string | undefined {
  const writeScope = opts.writeScope ?? 'strict';
  const repoRoots = (typeof repoRoot === 'string' ? [repoRoot] : repoRoot).filter(Boolean).map(root => resolve(root));
  const primaryRoot = repoRoots[0] ?? '/';
  const canWriteTarget = (target: string, cwd: string): boolean => {
    if (opts.kbRoot && isInsideKbRoot(opts.kbRoot, target)) {
      return classifyPathContainment(target, opts.kbRoot).kind === 'inside'
        && repoRoots.every(root => classifyPathContainment(target, root).kind === 'outside');
    }
    return writeScope === 'repo-code' && !isProtectedWriteTarget(target, repoRoots, cwd);
  };
  return execution => {
    const name = String(execution.name ?? '');
    const args = (execution.arguments ?? {}) as Record<string, unknown>;
    const cwd = executionCwd(execution, primaryRoot);
    if (SHELL_TOOL_NAMES.has(name) || name === 'run_code') {
      const verdict = evaluateShellTool(name, args, {
        cwd, repoRoot: primaryRoot, repoRoots, writeScope, canWriteTarget,
        git: 'read-only', reviewOnly: true, interpreterInlineIsWrite: writeScope === 'strict',
      });
      return shellGuardVerdictMessage(verdict, GIT_READ_DENY);
    }
    if (DIRECT_WRITE_TOOLS.has(name)) {
      const targets = writeToolTargets(args);
      if (!targets.length || !targets.every(target => canWriteTarget(target, cwd))) {
        return 'write-to-repo-source-denied: 只读角色不得修改交付仓库或代码文件，请使用 read 或 grep 核对内容';
      }
    }
    return undefined;
  };
}

export function buildKbWriteGuard(
  kbRoot: string,
  opts: { writeScope?: 'strict' | 'repo-code'; protectedRoots?: readonly string[] } = {},
): (execution: GuardExecution) => string | undefined {
  return buildReadOnlyWriteGuard(opts.protectedRoots ?? [], { writeScope: opts.writeScope, kbRoot });
}

/** P writes only to the canonical openspec/changes tree. */
export function buildPlanWriteGuard(workspaceRoot: string): (execution: GuardExecution) => string | undefined {
  const wsRoot = resolve(workspaceRoot);
  const changeRoot = resolve(wsRoot, 'openspec', 'changes');
  const isPlanTarget = (target: string, cwd: string): boolean => {
    if (!target) return false;
    const path = resolve(cwd, target);
    if (path !== changeRoot && !path.startsWith(changeRoot + sep)) return false;
    const contained = classifyPathContainment(path, wsRoot);
    return contained.kind === 'inside'
      && contained.targetPath === resolve(contained.workspacePath, relative(wsRoot, path));
  };
  return (execution) => {
    const name = String(execution.name ?? '');
    const a = (execution.arguments ?? {}) as Record<string, unknown>;
    const cwd = executionCwd(execution, wsRoot);
    if (DIRECT_WRITE_TOOLS.has(name)) {
      if (a['sandbox_permissions'] !== undefined) {
        return 'plan-guard: 本会话已是 danger-full-access（权限天花板），禁止附带 sandbox_permissions（任何值都会被拒绝，且无需升级）。请直接用 file_path + content 裸写 openspec/changes/ 下的目标文件，不要重试被拒的带参调用。';
      }
      const targets = writeToolTargets(a);
      if (targets.length && targets.every(target => isPlanTarget(target, cwd))) return undefined;
      return 'plan-guard: P 角色只允许写 openspec/changes/<change>/ 下的文件，请核对所有目标路径。';
    }
    if (SHELL_TOOL_NAMES.has(name) || name === 'run_code') {
      const verdict = evaluateShellTool(name, a, {
        cwd, repoRoot: wsRoot, writeScope: 'strict', git: 'read-only', reviewOnly: true,
        planWorktreeAdd: true, allowStderrLogAppend: true, canWriteTarget: isPlanTarget,
      });
      if (verdict.ok) return undefined;
      if (verdict.kind === 'git' || verdict.kind === 'git-output') return 'plan-guard: P 禁止 git 变更，请使用 git status、log 或 diff 查询';
      if (verdict.kind === 'write-unknown' || verdict.kind === 'opaque') {
        return 'plan-guard: 无法确认该命令的写入目标，请改用 write 工具写 openspec/changes/<change>/ 下的文件。';
      }
      return 'plan-guard: P 角色只允许写 openspec/changes/<change>/ 下的文件，请核对所有目标路径。';
    }
    return undefined;
  };
}

function resolveToolRegistry(agentCtx: unknown): { register(def: unknown): () => void } | undefined {
  const direct = (agentCtx as { tools?: { register(def: unknown): () => void } }).tools;
  if (direct && typeof direct.register === 'function') return direct;
  const fallback = (agentCtx as { get?(name: string): unknown }).get?.('tools');
  if (fallback && typeof (fallback as { register?: unknown }).register === 'function') {
    console.error('[dsh-swarm][debug] tool registry via ctx.get fallback (direct .tools missing)');
    return fallback as { register(def: unknown): () => void };
  }
  return undefined;
}

function safeKeys(ctx: unknown): string {
  try { return Object.keys(ctx as object).slice(0, 12).join(','); } catch { return '<unkeyed>'; }
}

// The unbound W surface has no phase. A bound V2 W card uses the same phase resolver as its descriptor.
export function roleDescriptorKey(role: Role): RoleContractRole | undefined {
  switch (role) {
    case 'v': return 'v';
    case 'p': return 'p';
    case 'pt': return 'pt';
    case 'd': return 'd';
    case 'dt': return 'dt';
    case 'w': return undefined;
    default: return undefined;
  }
}

/** 按角色在 agent scope 注册工具面（统一注册策略）：
 *  所有 kanban 工具从工具工厂选取；执行身份来自 exec.agent，任务绑定来自装配闭包。
 *  can() 权限兜底仍保留在工具 execute 内（纵深防御第二道）。 */
export async function installRoleTools(agentCtx: Context, role: Role, deps: { kanban: KanbanService; wiki: WikiVaultClient; taskId?: string; chainId?: string; kbMode?: 'remote' | 'local'; getPagePrefix?: () => string; runtimeIdentity?: RuntimeIdentity }): Promise<void> {
  const kbMode = deps.kbMode ?? 'remote';
  const getPagePrefix = deps.getPagePrefix ?? (() => 'projects/');
  console.error('[dsh-swarm][debug] installRoleTools role=' + role + ' task=' + deps.taskId);
  const caller = (exec?: ToolExecContext): ToolCaller => exec === undefined
    ? { actor: role, boundTaskId: deps.taskId } // Bare direct-call compatibility for tests.
    : resolveCaller(exec, deps.taskId, agentCtx);
  const resolvedRegistry = resolveToolRegistry(agentCtx);
  const getAgentService = (agentCtx as { get?: (name: string) => unknown }).get;
  const publication = (typeof getAgentService === 'function' ? getAgentService.call(agentCtx, 'kanban') : undefined) as {
    contractPublicationService?: () => ReturnType<KanbanProvider['contractPublicationService']>;
  } | undefined;
  const taskState = (deps.taskId || deps.chainId) && resolvedRegistry && typeof deps.kanban.snapshot === 'function'
    ? await deps.kanban.snapshot()
    : null;
  const currentTask = deps.taskId && taskState ? taskState.tasks.get(deps.taskId) : undefined;
  const taskChain = currentTask && taskState
    ? taskState.chains.get(currentTask.chainId)
    : (deps.chainId && taskState ? taskState.chains.get(deps.chainId) : undefined);
  if (role === 'w' && typeof publication?.contractPublicationService === 'function'
    && (!currentTask || !taskChain)) {
    throw new Error('contract-v2 publication blocked: trusted task and chain binding is unavailable');
  }
  const publicationService = currentTask && taskChain?.executionContractVersion === 2
    ? publication?.contractPublicationService?.()
    : undefined;
  if (currentTask && taskChain?.executionContractVersion === 2
    && typeof publication?.contractPublicationService === 'function' && !publicationService) {
    throw new Error('contract-v2 publication blocked: publication service is unavailable');
  }

  // 每角色可用的 kanban 工具名（V 额外编排、P/W/D 任务工具）
  // 设计表另有 V 专属 kanban_link/chain_show，src/tools/kanban-tools.ts 未实现这两项，
  // 故保持不注册（不为实现而实现多余工具），与设计表的差异以此注释声明。
  const namesFor: Record<Role, string[]> = {
    // V orchestrates and never owns a deliverable: complete/block/heartbeat would only
    // expose tools the persona tells it never to call. Keep them unregistered on every
    // chain version so the surface cannot contradict the role contract.
    v: ['kanban_create', 'kanban_comment', 'kanban_show', 'kanban_chain', 'kanban_list'],
    p: ['kanban_show', 'kanban_chain', 'kanban_list', 'kanban_completion_descriptor', 'kanban_complete', 'kanban_block', 'kanban_heartbeat', 'kanban_comment'],
    w: ['kanban_show', 'kanban_chain', 'kanban_list', 'kanban_completion_descriptor', 'kanban_complete', 'kanban_block', 'kanban_heartbeat', 'kanban_comment'],
    d: ['kanban_show', 'kanban_chain', 'kanban_list', 'kanban_completion_descriptor', 'kanban_complete', 'kanban_block', 'kanban_heartbeat', 'kanban_comment'],
    // 评审角色（正式装配工具面）：PT/DT 任务工具 + 只读（spec 视图等）
    pt: ['kanban_show', 'kanban_chain', 'kanban_list', 'kanban_completion_descriptor', 'kanban_complete', 'kanban_block', 'kanban_heartbeat', 'kanban_comment'],
    dt: ['kanban_show', 'kanban_chain', 'kanban_list', 'kanban_completion_descriptor', 'kanban_complete', 'kanban_block', 'kanban_heartbeat', 'kanban_comment'],
  };
  const want = new Set(namesFor[role]);
  // A3 / S3: task state is written only by the server-side FailureFact gate.
  // Do not expose a tool that lets the role model seal its own task into
  // blocked from a free-form reason string.
  want.delete('kanban_block');
  const registry = resolvedRegistry && {
    register(definition: unknown) {
      const guarded = guardToolDefinition(definition as ToolDefinition, {
        taskId: deps.taskId,
        runtimeManaged: Boolean(deps.runtimeIdentity),
        getTaskUnblockSeq: deps.taskId ? async () => {
          const state = await deps.kanban.snapshot();
          let unblockSeq = -1;
          for (const event of state.events) {
            if (event.taskId === deps.taskId && event.kind === 'task/unblocked') unblockSeq = event.seq;
          }
          return unblockSeq;
        } : undefined,
        onLimit: deps.taskId ? async (reason) => {
          const state = await deps.kanban.snapshot();
          const task = state.tasks.get(deps.taskId!);
          if (!task) return { blocked: false, message: `绑定任务 ${deps.taskId} 不存在，未更改看板状态。` };
          if (task.status !== 'running') return { blocked: false, message: `绑定任务 ${task.id} 当前状态为 ${task.status}，未改写该状态。` };
          await deps.kanban.blockTask(task.id, reason, role, { boundTaskId: task.id });
          return { blocked: true, message: `绑定任务 ${task.id} 已置为 blocked。` };
        } : undefined,
      });
      return registerScopedToolIdempotent(agentCtx, resolvedRegistry, brandScopedTool(guarded, {
        role,
        taskId: deps.taskId ?? deps.chainId ?? '',
      }));
    },
  };
  if (!registry) {
    throw new Error('[dsh-swarm] tool registry unavailable — role=' + role + ' task=' + (deps.taskId ?? '-') + ' ctxKeys=' + safeKeys(agentCtx));
  }

  const descriptorRole = role === 'w' && taskState && currentTask?.assignee === 'w'
    && taskChain?.executionContractVersion === 2
    ? roleForTask(taskState, currentTask)
    : roleDescriptorKey(role);
  const additionalRepos = taskState && taskChain && (role === 'd' || role === 'dt')
    ? resolveApprovedRepoBindings(taskState, taskChain.id).slice(1) : undefined;
  const publish = role === 'w' && currentTask?.mode === 'kb' && publicationService
    ? (taskId: string, content: string) => publicationService.publishForTask(taskId, content, {
        requireExactRequest: true,
        baseUrl: kbMode === 'local' ? '' : deps.wiki.baseUrl,
        write: async (path, body) => ({ path: (await deps.wiki.write(path, body)).path }),
        read: async path => {
          const page = await deps.wiki.read(path);
          return { path: page.path, rawMd: page.rawMd };
        },
      }) : undefined;
  for (const tool of buildKanbanTools(deps.kanban, caller, undefined, descriptorRole, additionalRepos, publish,
    publish && publicationService ? taskId => publicationService.verifyForCompletion(taskId, path => deps.wiki.read(path)) : undefined)) {
    const name = (tool as { name?: string }).name;
    if (name && want.has(name)) registry.register(tool);
  }
  if (role === 'w') {
    if (kbMode === 'remote') {
      const contractPublicationW = currentTask?.mode === 'kb' && taskChain?.executionContractVersion === 2;
      for (const tool of buildWikiTools(deps.wiki, caller, getPagePrefix, {
        ...(publicationService ? { publication: publicationService } : {}),
      })) {
        const name = (tool as { name?: string }).name;
        if (!contractPublicationW || name === 'wiki_read' || name === 'wiki_search') registry.register(tool);
      }
      if (contractPublicationW && publicationService) {
        registry.register(buildContractPublicationTool(deps.wiki, caller, publicationService));
      }
    }
    if (kbMode === 'local' && deps.taskId && publicationService) {
      const localWriter = defineTool({
        name: 'local_w_write',
        description: 'First publication needs no known destination. Pass pagePath="auto". The service derives the actual path from the bound task and content. kanban_complete derives page_path, kb_url and publication from the durable record; metadata may be empty. The receipt also returns page_path_absolute (the file to read) and kb_root, because page_path is relative to the local KB root and is not readable from the agent working directory.',
        parameters: {
          pagePath: { type: 'string', required: true, description: 'Pass "auto". Ignored for routing; only the receipt identifies the page.' },
          content: { type: 'string', required: true },
        },
        output: { schema: { type: 'json' }, render: (_a, value) => [{ type: 'text', text: JSON.stringify(value) }] },
        async execute(args: { pagePath: string; content: string }, exec?: ToolExecContext) {
          if (!exec) {
            throw new Error('permission denied: local W publication requires an actual execution identity');
          }
          const actual = caller(exec);
          if (actual.actor !== 'w' || actual.boundTaskId !== deps.taskId) {
            throw new Error('permission denied: local W publication requires the bound W task');
          }
          const local = deps.wiki as unknown as {
            write(path: string, content: string): Promise<{ path: string }>;
            read(path: string): Promise<{ path: string; rawMd: string }>;
            locate?(path: string): { absolutePath: string; kbRoot: string };
          };
          const result = await publicationService.publishForTask(deps.taskId!, args.content, {
            baseUrl: '',
            write: local.write.bind(local),
            read: local.read.bind(local),
          });
          if (result.kbUrl !== '') {
            throw new Error('contract-v2 local publication identity mismatch');
          }
          // page_path 是相对本地 KB 库根的记录路径（合同按它核对，不可改成绝对路径）；
          // 模型要读原文用 page_path_absolute，否则按相对路径 read 必然 not found。
          const location = local.locate?.(result.pagePath);
          return {
            path: result.pagePath,
            kb_url: '',
            page_path: result.pagePath,
            ...(location
              ? { page_path_absolute: location.absolutePath, kb_root: location.kbRoot }
              : {}),
            publication: {
              sourceRefs: [...result.publication.sourceRefs],
              contentDigest: result.publication.contentDigest,
              resultRef: result.publication.result,
            },
          };
        },
      });
      registry.register(localWriter);
    }
    // local：除受合同发布服务约束的 local_w_write 外不注册 wiki 三原语；prefetch/spec 视图保留
    // 设计表：W 对规格卡只读（spec_card_view）
    for (const tool of buildSpecCardTools(deps.kanban, caller)) {
      if ((tool as { name?: string }).name === 'spec_card_view') registry.register(tool);
    }
    const worker = new WikiWorker(deps.kanban, deps.wiki, {
      pagePrefix: getPagePrefix,
      kbMode: deps.kbMode,
      ...(publicationService ? { publication: publicationService } : {}),
    });
    const getTask = async (taskId: string) => {
      const state = await deps.kanban.snapshot();
      const t = state.tasks.get(taskId);
      if (!t) throw new Error('unknown task: ' + taskId);
      return t;
    };
    if (!currentTask || !taskState || wPublicationPhase(taskState, currentTask) !== 'w3') {
      for (const tool of buildPrefetchTools(worker, getTask, caller)) registry.register(tool);
    }
  } else if (role === 'd') {
    // D：只读 KB——注册 wiki_read + wiki_search（均走 can('wiki-read')=w/d 只读兜底）；规格卡只读
    if (kbMode === 'remote') {
      for (const tool of buildWikiTools(deps.wiki, caller, getPagePrefix)) {
        const name = (tool as { name?: string }).name;
        if (name === 'wiki_read' || name === 'wiki_search') registry.register(tool);
      }
    }
    for (const tool of buildSpecCardTools(deps.kanban, caller)) {
      if ((tool as { name?: string }).name === 'spec_card_view') registry.register(tool);
    }
  } else if (role === 'p') {
    // P：KB 只读（仅 remote 模式）+ spec_card_view；wiki_write 不暴露；openspec 写工具由 base 提供
    if (kbMode === 'remote') {
      for (const tool of buildWikiTools(deps.wiki, caller, getPagePrefix)) {
        const name = (tool as { name?: string }).name;
        if (name === 'wiki_read' || name === 'wiki_search') registry.register(tool);
      }
    }
    for (const tool of buildSpecCardTools(deps.kanban, caller)) {
      if ((tool as { name?: string }).name === 'spec_card_view') registry.register(tool);
    }
  } else if (role === 'pt') {
    // PT：只读评审——spec_card_view + 任务工具（无 create/wiki/执行）；写护栏在 agent-runner 装配
    for (const tool of buildSpecCardTools(deps.kanban, caller)) {
      if ((tool as { name?: string }).name === 'spec_card_view') registry.register(tool);
    }
  } else if (role === 'dt') {
    // DT：只读评审——spec_card_view + wiki 只读（评审区写由 ToolGuard 收窄）
    for (const tool of buildSpecCardTools(deps.kanban, caller)) {
      if ((tool as { name?: string }).name === 'spec_card_view') registry.register(tool);
    }
    if (kbMode === 'remote') {
      for (const tool of buildWikiTools(deps.wiki, caller, getPagePrefix)) {
        const n = (tool as { name?: string }).name;
        if (n === 'wiki_read' || n === 'wiki_search' || n === 'wiki_write') registry.register(tool);
      }
    }
    // ocr_review：ocr CLI 三子命令（preview/rule/managed）；未安装/托管未配置在 execute 内降级引导，注册无条件。
    // DT 会话 cwd 是链工作区，因此默认目标取父 D 的主交付 anchor；附加仓由模型显式传 repo。
    // 没有已完成父 D anchor 时才回退会话 header，绝不使用插件进程目录。
    const primaryDeliveryRoot = currentTask && taskState
      ? resolveDtReviewRepoRoots(taskState, currentTask, []).find(root => root.trim())
      : undefined;
    registry.register(buildOcrReviewTool({
      getCaller: caller,
      ...(primaryDeliveryRoot ? { cwd: () => primaryDeliveryRoot } : {}),
      deliveryRange: repo => {
        const state = deps.kanban.snapshotSync();
        const reviewer = deps.taskId && state.tasks.get(deps.taskId);
        const parent = reviewer && resolveDtDeliveryTask(state, reviewer);
        if (!parent) return;
        const metadata = state.handoffs.get(parent.id)?.metadata;
        const matches = resolveApprovedRepoBindings(state, parent.chainId).flatMap((binding, index) => {
          const delivery = reviewDeliveryTarget(metadata, index);
          const from = binding.baselineSha;
          return delivery && delivery.worktree === repo && from && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(from)
            ? [{ from, to: delivery.commit }] : [];
        });
        return matches.length === 1 ? matches[0] : undefined;
      },
      ocrMode: async (taskId) => {
        if (!taskId) return undefined;
        const state = await deps.kanban.snapshot();
        return state.tasks.get(taskId)?.capabilities?.ocr?.mode;
      },
      commentTask: async (taskId, body) => { await deps.kanban.comment(taskId, body, 'system'); },
      emitProgress: (event) => {
        (agentCtx as unknown as { emit?: (name: string, payload: unknown) => void }).emit?.('tool/progress', event);
      },
    }));
  } else if (role === 'v') {
    for (const tool of buildSpecCardTools(deps.kanban, caller)) {
      if ((tool as { name?: string }).name === 'spec_card_view') registry.register(tool);
    }
  }
}

const ROLE_READ_TOOLS = new Set(['read', 'glob', 'grep', 'ls', 'find', 'wiki_read', 'wiki_search', 'kanban_show', 'kanban_chain', 'kanban_list', 'kanban_completion_descriptor', 'spec_card_view']);
export function isCompletedRoleReadTool(name: string): boolean { return ROLE_READ_TOOLS.has(name); }
const ROLE_DIALOGUE_TOOLS = new Set(['ask_user_question']);
export function isRoleDialogueTool(name: string): boolean { return ROLE_DIALOGUE_TOOLS.has(name); }

// ── 角色工具 allowlist（P0-1，设计 §5.1）────────────────────────────────────
// 期望集按角色固定；自有层（kanban_*/wiki_*/prefetch_*/spec_card_view/ocr_review）
// 不写入 allow——宿主 restrict 只裁剪继承面，自有层本就可见。
// office 三工具须先 skill{name:'office'} 激活（activationSkills 默认含 office/office-docx/office-xlsx/office-pptx）；
// pdf 仅 office_render（office_convert 的 input 枚举不含 pdf）。w 不放 skill/office（发布角色无 office 资产面）。
const ROLE_EXPECTED_TOOLS: Record<Exclude<Role, 'v'>, readonly string[]> = {
  d: ['read', 'write', 'edit', 'bash', 'pwsh', 'glob', 'grep', 'todo_write', 'working_directory', 'create_worktree',
    'job_list', 'job_output', 'job_kill', 'subagent', 'subagent_fork', 'list_agents', 'wiki_read', 'wiki_search',
    'skill', 'office_render', 'office_convert', 'office_recalculate', 'ask_user_question'],
  p: ['read', 'glob', 'grep', 'bash', 'pwsh', 'write', 'wiki_read', 'wiki_search',
    'skill', 'office_render', 'office_convert', 'office_recalculate'],
  w: ['read', 'wiki_read', 'wiki_search'],
  pt: ['read', 'glob', 'grep', 'bash', 'pwsh', 'wiki_read', 'wiki_search',
    'skill', 'office_render', 'office_convert', 'office_recalculate'],
  dt: ['read', 'glob', 'grep', 'bash', 'pwsh', 'wiki_read', 'wiki_search', 'ocr_review',
    'skill', 'office_render', 'office_convert', 'office_recalculate'],
};

/** 自有层工具：注册在 agent 自身层，restrict 不裁剪，也不得出现在 allow。 */
const ROLE_OWN_TOOL_RE = /^(?:kanban_|wiki_|prefetch_)/;
const ROLE_OWN_TOOL_NAMES = new Set(['spec_card_view', 'ocr_review', 'tdd_bootstrap']);

const DEFAULT_MCP_ALLOW_SERVERS = ['tapd', 'semble', 'codegraph'] as const;
/** 只放开查询类 MCP 工具；create/update/delete/index 等写操作默认关闭。 */
const MCP_QUERY_TOOL_RE = /^mcp__[A-Za-z0-9_-]+__(?:get|list|search|query|read|show|find|count|describe|health|discover|check|inspect|view)[_A-Za-z0-9-]*$/i;
const BIG_TOOL_PREFIX_RE = /^(?:mcp__)?(?:gitlab|chrome|yapi|connector)(?:__|_|$)/i;
const RESTRICT_PROBE_NAME = '__dsh_swarm_restriction_probe__';

type RestrictFilter = { allow?: string[]; deny?: string[] };
type RestrictableTools = { restrict(filter: RestrictFilter): unknown };

function resolveRestrictableTools(agentCtx: unknown): RestrictableTools | undefined {
  const direct = (agentCtx as { tools?: Partial<RestrictableTools> }).tools;
  if (direct && typeof direct.restrict === 'function') return direct as RestrictableTools;
  const fallback = (agentCtx as { get?(name: string): unknown }).get?.('tools');
  return fallback && typeof (fallback as Partial<RestrictableTools>).restrict === 'function' ? fallback as RestrictableTools : undefined;
}

/** 继承可见面（restrictableNames）只能由宿主错误文本给出：restrict 校验失败时
 *  列出 known global tools（未知名字整体抛错，不落地任何限制）。 */
function restrictableNames(tools: RestrictableTools): Set<string> | undefined {
  try {
    tools.restrict({ deny: [RESTRICT_PROBE_NAME] });
    return undefined;
  } catch (error) {
    const match = /known global tools:\s*([^;]*)/.exec(error instanceof Error ? error.message : String(error));
    if (!match) return undefined;
    const listed = match[1]!.trim();
    if (listed === '' || listed === '(none)') return new Set();
    return new Set(listed.split(',').map((name) => name.trim().replace(/^"|"$/g, '')).filter(Boolean));
  }
}

function mcpAllowNames(visible: Set<string>, servers: string[]): string[] {
  return [...visible].filter((name) => {
    const server = /^mcp__([A-Za-z0-9_-]+)__/.exec(name)?.[1];
    return server !== undefined && servers.includes(server) && MCP_QUERY_TOOL_RE.test(name);
  });
}

/** 当前角色（D/P/W/PT/DT）在 setup 期裁剪继承工具面：allow 求交失败退 deny 大件前缀，
 *  再失败保留继承面并告警。返回 mode/names 供留痕；disposer 随 agent scope 释放。 */
export function applyRoleToolRestriction(
  agentCtx: unknown,
  role: Role,
  opts: RoleToolRestrictionOptions = {},
): { mode: 'allow' | 'deny' | 'none'; names: string[] } {
  const warn = opts.warn ?? ((message: string) => console.warn(message));
  const expected = role === 'v' ? undefined : ROLE_EXPECTED_TOOLS[role];
  if (!expected || expected.length === 0) return { mode: 'none', names: [] };
  const tools = resolveRestrictableTools(agentCtx);
  if (!tools) {
    warn('[dsh-swarm] role tool restriction skipped for ' + role + ': tools.restrict unavailable');
    return { mode: 'none', names: [] };
  }
  const keep = (dispose: unknown): void => {
    if (typeof dispose !== 'function') return;
    const effect = (agentCtx as { effect?: (run: () => () => void) => unknown }).effect;
    if (typeof effect === 'function') effect(() => dispose as () => void);
  };
  const visible = restrictableNames(tools);
  if (visible) {
    const allow = [...new Set([
      ...expected.filter((name) => visible.has(name) && !ROLE_OWN_TOOL_RE.test(name) && !ROLE_OWN_TOOL_NAMES.has(name)),
      ...mcpAllowNames(visible, opts.mcpAllow ?? [...DEFAULT_MCP_ALLOW_SERVERS]),
    ])];
    if (allow.length > 0) {
      try {
        keep(tools.restrict({ allow }));
        return { mode: 'allow', names: allow };
      } catch (error) {
        warn('[dsh-swarm] role tool allow restriction failed for ' + role + ': ' + String(error));
      }
    }
  }
  const deny = visible ? [...visible].filter((name) => BIG_TOOL_PREFIX_RE.test(name)) : [];
  if (deny.length > 0) {
    try {
      keep(tools.restrict({ deny }));
      return { mode: 'deny', names: deny };
    } catch (error) {
      warn('[dsh-swarm] role tool deny restriction failed for ' + role + ': ' + String(error));
    }
  }
  warn('[dsh-swarm] role tool restriction unavailable for ' + role + '; keeping the inherited surface');
  return { mode: 'none', names: [] };
}

export interface RoleToolRestrictionOptions {
  mcpAllow?: string[];
  warn?: (msg: string) => void;
}

/** Global execution boundary for persisted kbn task sessions and their children. */
export function buildCompletedRoleSessionGuard(
  kanban: KanbanService,
  opts: {
    kbMode?: 'remote' | 'local';
    pagePrefix?: string | (() => string);
    trustedPublication?: boolean;
  } = {},
): (execution: { name?: string; arguments?: unknown; agent?: unknown }) => string | undefined {
  return (execution) => {
    const agent = execution.agent as { id?: unknown; session?: { header?: { id?: unknown; parentSession?: unknown; cwd?: unknown } } } | undefined;
    const header = agent?.session?.header;
    const rawOwnId = typeof agent?.id === 'string' ? agent.id : header?.id;
    const rawHeaderId = typeof header?.id === 'string' ? header.id : undefined;
    const ownId = hostSessionId(typeof rawOwnId === 'string' ? rawOwnId : '');
    const headerId = hostSessionId(rawHeaderId);
    const parentId = hostSessionId(typeof header?.parentSession === 'string' ? header.parentSession : '');
    const roleSession = [ownId, parentId].find((id) => typeof id === 'string' && /^kbn-t_/.test(id)) as string | undefined;
    const marker = getSessionComposition(agent);
    const markerTaskId = marker && typeof marker === 'object' ? marker.taskId : undefined;
    const roleTaskId = taskIdFromRoleSessionId(roleSession);
    if (ownId?.startsWith('kbn-') && headerId?.startsWith('kbn-') && ownId !== headerId) {
      return 'permission denied: conflicting role session identity';
    }
    if (roleSession && !roleTaskId) return 'permission denied: unknown role session identity';
    if (roleTaskId && markerTaskId && roleTaskId !== markerTaskId) {
      return 'permission denied: conflicting role task binding. Stop tool calls and report the mismatch. The host must restore the current task session before retrying.';
    }
    if (!roleSession && !markerTaskId) {
      if ([ownId, parentId].some((id) => typeof id === 'string' && id.startsWith('kbn-') && !id.startsWith('kbn-v-'))) {
        return 'permission denied: unknown role session identity';
      }
      return undefined;
    }
    const taskId = roleTaskId ?? markerTaskId!;
    const name = String(execution.name ?? '');
    const taskState = kanban.snapshotSync();
    const task = taskState.tasks.get(taskId);
    if (!task) return 'permission denied: unknown bound task';
    const chain = taskState.chains.get(task.chainId);
    if (isHistoricalChain(chain) && !ROLE_READ_TOOLS.has(name)) return 'legacy-chain-read-only';
    if (task.status === 'done' || task.status === 'archived') {
      if (ROLE_READ_TOOLS.has(name)) return undefined;
      return '任务已完成，当前角色会话权限已终止；请走链级工作流/创建获授权新任务。';
    }
    if (task.status === 'blocked' && name !== 'kanban_comment' && !ROLE_READ_TOOLS.has(name) && !isRoleDialogueTool(name)) {
      if (pendingRevision(taskState, task)) return '请等待用户在本 D 卡的 Ask Me 审批计划修订。/resume 仅重开弹窗。';
      return '当前任务已 blocked；请用 kanban_comment 转述错误，等待用户在本卡会话输入 /resume（可附描述）进行任务级恢复，或在看板解除阻塞。';
    }
    if (task.assignee !== 'v' && (name === 'kanban_complete' || name === 'kanban_block' || name === 'kanban_heartbeat' || name === 'kanban_comment' || name.startsWith('prefetch_'))) {
      const args = execution.arguments as { taskId?: unknown } | undefined;
      if (args?.taskId !== task.id) return 'permission denied: role session may operate only on its bound task';
    }
    if (task.assignee === 'd' && task.status === 'running' && SHELL_TOOL_NAMES.has(name)) {
      const command = String((execution.arguments as { command?: unknown })?.command ?? '');
      const skips = name === 'pwsh' ? powerShellSkipsGitHooks(command) : shellSkipsGitHooks(command);
      if (skips) return 'D 不得跳过 Git hook 或改写 hooksPath。按项目说明恢复提交检查后正常提交；依赖不可用时报告原始错误和缺失条件。';
    }
    const publicationPhase = task.assignee === 'w' ? wPublicationPhase(taskState, task) : undefined;
    if (chain?.executionContractVersion === 2 && task.status === 'interrupted'
      && !ROLE_READ_TOOLS.has(name) && name !== 'kanban_comment' && !isRoleDialogueTool(name)) {
      return `当前任务 ${task.id} 已处于 runtime interrupted；写与执行工具已冻结，请在本卡会话输入 /resume（可附描述）进行任务级恢复，或在看板点击「继续」。`;
    }
    if (task.assignee === 'w' && chain?.executionContractVersion === 2
      && publicationPhase !== 'w1' && task.status === 'running') {
      const targetKey = runtimeTargetKey({ kind: 'task', chainId: task.chainId, taskId: task.id });
      const current = taskState.runtime.currentByTarget.get(targetKey);
      const target = { kind: 'task' as const, chainId: task.chainId, taskId: task.id };
      const sessionId = hostSessionId(typeof header?.id === 'string' ? header.id : '') ?? task.sessionId;
      const attempt = current?.attemptId
        ? [...taskState.runtime.attempts.values()].find(candidate =>
          runtimeAttemptKey(candidate.identity) === runtimeAttemptKey({
            target,
            roundId: current.roundId!,
            attemptId: current.attemptId!,
            sessionId,
          }))
        : undefined;
      const liveAttempt = Boolean(current && !current.interruptionId
        && (attempt?.status === 'reserved' || attempt?.status === 'active'));
      const hasAttemptHistory = [...taskState.runtime.attempts.values()].some(candidate =>
        runtimeAttemptKey(candidate.identity).startsWith(runtimeTargetKey(target)));
      if (hasAttemptHistory && !liveAttempt && !ROLE_READ_TOOLS.has(name) && name !== 'kanban_comment') {
        return `当前任务 ${task.id} 的 V2 runtime attempt 已失效；写与执行工具已冻结，请在本卡会话输入 /resume（可附描述）或重新派发后继续。`;
      }
    }
    if (task.assignee === 'w' && chain?.executionContractVersion === 2
      && publicationPhase !== 'w1' && name === 'wiki_write') {
      return `contract-v2-${publicationPhase}-publication-blocked: wiki_write is legacy-only; use ${opts.kbMode === 'local' ? 'local_w_write' : 'contract_publish'}`;
    }
    const trustedPublication = task.assignee === 'w'
      && chain?.executionContractVersion === 2
      && publicationPhase !== 'w1'
      && opts.trustedPublication === true
      && (name === 'wiki_write' || name === 'local_w_write' || name === 'contract_publish');
    if (task.assignee === 'w' && chain?.executionContractVersion === 2
      && publicationPhase !== 'w1' && !trustedPublication) {
      const repoRoot = typeof header?.cwd === 'string' ? header.cwd : '/';
      const isWikiPublication = name === 'wiki_write' || name === 'local_w_write' || name === 'contract_publish';
      const isFilesystemWrite = Boolean(buildReadOnlyWriteGuard(repoRoot)(execution));
      const isRunCodeExecution = name === 'run_code';
      if (isWikiPublication || isFilesystemWrite || isRunCodeExecution) {
        return `contract-v2-${publicationPhase}-publication-blocked: accepted source reader and durable publication checkpoint writer are unavailable`;
      }
    }
    if ((task.assignee === 'w' || task.assignee === 'dt') && name === 'wiki_write' && !trustedPublication) {
      const args = execution.arguments as { pagePath?: unknown } | undefined;
      const pagePath = typeof args?.pagePath === 'string' ? args.pagePath : '';
      const workspaceDir = chain?.workspaceDir;
      if (!workspaceDir) return 'wiki-write-outside-task-namespace: chain workspace unavailable';
      const repoSlug = chainRepoSlug(taskState, task.chainId, workspaceDir);
      const prefix = typeof opts.pagePrefix === 'function' ? opts.pagePrefix() : opts.pagePrefix ?? 'projects/';
      if (task.assignee === 'w' && pagePath !== `${prefix}${repoSlug}/${task.chainId}/${task.id}.md`) {
        return 'wiki-write-outside-task-namespace: W may only write its current task page';
      }
      if (task.assignee === 'dt' && !isReviewNamespacePath(pagePath, task.chainId, repoSlug, prefix)) {
        return 'wiki-write-outside-review-namespace: DT may only write its current chain review';
      }
    }
    if (task.assignee === 'pt' || task.assignee === 'dt' || (task.assignee === 'w' && !trustedPublication)) {
      const sessionRoot = typeof header?.cwd === 'string' ? header.cwd : '/';
      const repoRoot = task.assignee === 'dt'
        ? resolveDtReviewRepoRoots(taskState, task, sessionRoot)
        : sessionRoot;
      const reviewer = task.assignee === 'dt'
        ? (opts.kbMode === 'local'
          ? buildKbWriteGuard(ensureLocalKbRoot(), { writeScope: 'repo-code', protectedRoots: typeof repoRoot === 'string' ? [repoRoot] : repoRoot })
          : buildDTWriteGuard(repoRoot, task.chainId, opts.pagePrefix))
        : task.assignee === 'w' && opts.kbMode === 'local'
          ? buildKbWriteGuard(ensureLocalKbRoot())
          : buildReadOnlyWriteGuard(repoRoot);
      return reviewer(execution);
    }
    return undefined;
  };
}

// ── 0.1.0 delegation：全局子代理写护栏────────────────────────────
// 框架事实：agent.ctx guard 不被子代理继承；toolFilter 对 preset
// scoped 工具零作用。故 DT 子代理只读防线只能在插件全局 ctx 注册 guard（全局
// 生效），按发起 agent 会话 header 的 agentPreset 精准判定（childSessionMeta 在子代理
// join 父组合时记录 preset id）：仅 kanban-dt 系收紧，其余（kanban-d 系、主会话
// 及其子代理）一律放行。

/** DT 任务运行期 taskId → chainId 同步缓存（guard 内 wiki review namespace 校验的
 *  解析源；AgentRunner 在 DT 任务 runTask 生命周期内维护，与 permissionBlockedTasks
 *  同为 module-level 进程内记忆）。 */
interface DtTaskScope { chainId: string; repoRoots: readonly string[] }
const dtTaskScopes = new Map<string, DtTaskScope>();

export function registerDtTaskChain(taskId: string, chainId: string, repoRoots: readonly string[] = []): void {
  dtTaskScopes.set(taskId, { chainId, repoRoots: [...repoRoots] });
}

export function unregisterDtTaskChain(taskId: string): void {
  dtTaskScopes.delete(taskId);
}

/** 从 execution.agent 提取 session header（真实形态 agent.session.header，dsh-agent
 *  Session.header；取不到返回 undefined → 放行，DT 父会话 agent.ctx guard 兜底）。 */
function extractSessionHeader(agent: unknown): { id?: string; cwd?: string; parentSession?: string; origin?: string; agentPreset?: string } | undefined {
  const a = agent as { session?: { header?: unknown } } | undefined;
  const h = a?.session?.header;
  return h && typeof h === 'object' ? (h as { id?: string; cwd?: string; parentSession?: string; origin?: string; agentPreset?: string }) : undefined;
}

/** Planning child native read-only tools; this list excludes every workflow/write surface. */
export const PLANNING_CHILD_BASE_TOOLS = ['bash', 'pwsh', 'read', 'grep', 'glob', 'working_directory', 'skill', 'web_search', 'web_fetch'] as const;

/** Exact MCP retrieval tools approved for planning children; no MCP write tools. */
export const PLANNING_CHILD_MCP_TOOLS = [
  'mcp__codegraph__codegraph_search',
  'mcp__yapi-auto-mcp__yapi_global_search', 'mcp__yapi-auto-mcp__yapi_search_apis',
  'mcp__yapi-auto-mcp__yapi_get_api_desc', 'mcp__yapi-auto-mcp__yapi_get_categories',
  'mcp__yapi-auto-mcp__yapi_list_projects',
] as const;

/** Huashu CDP read-only tools. Tabs actions are constrained by the planning-child guard. */
export const PLANNING_CHILD_CDP_TOOLS = [
  'mcp__huashu-chrome__tabs', 'mcp__huashu-chrome__navigate', 'mcp__huashu-chrome__read_text',
  'mcp__huashu-chrome__query', 'mcp__huashu-chrome__snapshot', 'mcp__huashu-chrome__scroll',
  'mcp__huashu-chrome__wait', 'mcp__huashu-chrome__screenshot',
] as const;

export const PLANNING_CHILD_ALLOWED_TOOLS = [
  ...PLANNING_CHILD_BASE_TOOLS, ...PLANNING_CHILD_MCP_TOOLS, ...PLANNING_CHILD_CDP_TOOLS,
] as const;

export interface PlanningChildGuardDeps {
  readPreset?(agent: unknown): string;
  readParentPreset?(agent: unknown): string;
  resolveParentAgent?(sessionId: string): unknown;
}

/** 统一身份判定：origin=subagent、child live preset=standard、父会话可解析且
 *  parent live preset=swarm，四者全中才算受 planning child 约束。parentSession 是创建事实。 */
export function isPlanningResearchChild(agent: unknown, deps: PlanningChildGuardDeps): boolean {
  const header = extractSessionHeader(agent);
  if (!header || header.origin !== 'subagent') return false;
  const parentSession = header.parentSession;
  if (typeof parentSession !== 'string' || !parentSession) return false;
  const readPreset = deps.readPreset ?? headerPresetOf;
  if (readPreset(agent) !== 'standard') return false;
  const parent = deps.resolveParentAgent?.(parentSession);
  if (parent === undefined || parent === null) return false;
  const readParentPreset = deps.readParentPreset ?? headerPresetOf;
  return readParentPreset(parent) === 'swarm';
}

/** 全局 planning child 写护栏：身份成立时先复用 swarm 主会话硬闸
 *  （扩权参数、git 反选、只读基座），再按工具白名单及 CDP 参数约束判定，不复制任何 swarm 规则；
 *  身份不成立恒放行，回退宿主 sandbox。 */
export function buildPlanningChildGuard(deps: PlanningChildGuardDeps): (execution: { name?: string; arguments?: unknown; agent?: unknown }) => string | undefined {
  const swarmGuard = buildSwarmSessionGuard({ readPreset: () => 'swarm' });
  const cdpReadTools = new Set<string>(PLANNING_CHILD_CDP_TOOLS);
  const tabsReadActions = new Set(['new', 'select', 'list']);
  return (execution) => {
    if (!isPlanningResearchChild(execution?.agent, deps)) return undefined;
    const swarmReason = swarmGuard(execution);
    if (swarmReason) return swarmReason;
    const name = String(execution?.name ?? '');
    if (!(PLANNING_CHILD_ALLOWED_TOOLS as readonly string[]).includes(name)) {
      return 'planning-child-tool-denied: 调查子代理仅允许清单内只读工具，禁止工作流、写入与继续派生';
    }
    if (name.startsWith('mcp__huashu-chrome__')) {
      if (name === 'mcp__huashu-chrome__screenshot' && execution?.arguments && typeof execution.arguments === 'object' && 'savePath' in execution.arguments) {
        return 'planning-child-tool-denied: Huashu screenshot 禁止写入文件';
      }
      if (name === 'mcp__huashu-chrome__tabs') {
        const args = execution?.arguments;
        const action = args && typeof args === 'object' ? (args as Record<string, unknown>)['action'] : undefined;
        if (typeof action !== 'string' || !tabsReadActions.has(action)) {
          return 'planning-child-tool-denied: Huashu tabs 仅允许 new/select/list 只读动作';
        }
      } else if (!cdpReadTools.has(name)) {
        return 'planning-child-tool-denied: 调查子代理禁止 CDP 页面写入/交互/下载/求值工具';
      }
    }
    return undefined;
  };
}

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
export function buildSubagentTreeGuard(deps: SubagentGuardDeps = {}): (execution: { name?: string; arguments?: unknown; agent?: unknown }) => string | undefined {
  const readPreset = deps.readPreset ?? headerPresetOf;
  return (execution) => {
    const header = extractSessionHeader(execution?.agent);
    if (!header || readPreset(execution?.agent) !== 'kanban-dt') return undefined;
    // 仅真实子代理（parentSession 为 kbn- 前缀）受全局护栏约束；DT 父会话自身
    // parentSession 是主会话或缺失（非 kbn- 前缀），chainId 解析不到 → 空，若误拦
    // 会把 DT 评审写入（wiki_write projects/<repoSlug>/<chain>/review/...）拒掉 → 直接放行。
    const parent = header.parentSession;
    const taskId = taskIdFromRoleSessionId(typeof parent === 'string' ? parent : undefined);
    if (!taskId) return undefined;
    const sessionRoot = header.cwd || '/';
    const scope = dtTaskScopes.get(taskId);
    const chainId = deps.getTaskChainId?.(taskId) ?? scope?.chainId ?? '';
    const repoRoot = scope?.repoRoots.length ? scope.repoRoots : sessionRoot;
    return buildDTWriteGuard(repoRoot, chainId, deps.getPagePrefix?.() ?? 'projects/')(execution);
  };
}

/** Only the swarm leader may create a worktree inside the session workspace. */
export function buildSwarmSessionGuard(deps: SubagentGuardDeps = {}): (execution: { name?: string; arguments?: unknown; agent?: unknown }) => string | undefined {
  const readPreset = deps.readPreset ?? headerPresetOf;
  return (execution) => {
    const header = extractSessionHeader(execution?.agent);
    if (!header || (readPreset(execution?.agent) !== 'swarm' && !isMainSessionActivated(execution?.agent))) return undefined;
    const name = String(execution?.name ?? '');
    const args = execution?.arguments ?? {};
    if (SHELL_TOOL_NAMES.has(name) || name === 'run_code' || name === 'write' || name === 'edit') {
      // 扩权参数教学拦截：swarm 直聊会话是 danger-full-access 天花板（无更宽可升），
      // 模型带参会被宿主 approveEscalation 拒（2026-09-02 P 会话 30 连败同根；swarm 会话
      // 宿主直建、无 agent-runner setup 钩子装不了剥参 shadow，guard 拦截是唯一硬面）。
      if (args && typeof args === 'object' && ESCALATION_PARAM_KEYS.some((k) => (args as Record<string, unknown>)[k] !== undefined)) {
        return 'swarm-guard: 本会话为只读蜂群会话——不要传 sandbox_permissions/justification 扩权参数（天花板会话无可升级权限，带参必被宿主拒绝）；去掉该参数后重试';
      }
      if (SHELL_TOOL_NAMES.has(name) || name === 'run_code') {
        const cmd = String((args as Record<string, unknown>)[name === 'run_code' ? 'code' : 'command'] ?? '');
        if (cmd) {
          const verdict = evaluateShellTool(name, args as Record<string, unknown>, {
            cwd: executionCwd(execution, header.cwd || '/'),
            repoRoot: header.cwd || '/',
            writeScope: 'repo-code',
            git: 'read-only',
            allowWorktreeAdd: header.origin !== 'subagent',
            canWriteTarget: (target, cwd) => !isProtectedWriteTarget(target, [header.cwd || '/'], cwd),
          });
          if (!verdict.ok) return shellGuardVerdictMessage(verdict, SWARM_GIT_DENY);
          return undefined;
        }
      }
    }
    return buildReadOnlyWriteGuard(header.cwd || '/')(execution);
  };
}

// ── 独立评审（standalone DT）：全局 guard + 评审工具全局注册 ───────────────
// 独立评审 = 用户在 dsh web 以「交付评审官 (DT)」preset 直接对话：无绑定任务、不经
// agent-runner 角色组合（无角色工具面、无 agent-scope guard）。本节在插件全局 ctx
// 注册 buildStandaloneDtGuard（仅对独立 DT 会话收紧）与 registerStandaloneReviewerTools
// （ocr_review + wiki 三原语）；链上组合 DT 会话不受影响（自有 agent-scope guard 兜底）。

/** 独立评审 git 变更拒绝文案（错误文案即模型的 prompt：写明放开面，教模型改用合法形态）。 */
const STANDALONE_GIT_DENY = 'standalone-dt: 独立评审禁止 git 变更操作（push/merge/rebase/reset/commit 等）；查询、clone/fetch 与 checkout/switch 裸切换放行';

/** 蜂群会话 git 变更拒绝文案（同款反选语义；文案点名 swarm-guard 便于测试与日志归因）。 */
const SWARM_GIT_DENY = 'swarm-guard: 蜂群会话禁止 git 变更操作（push/merge/rebase/reset/commit 等，执行由工作流 D 角色完成）；查询与 clone/fetch 放行';

/** wiki_write 会话级放行 preset 默认白名单：与 config.ts wikiWritePresets 默认值同源，
 *  仅供 guard deps 未接线（测试/裸调用）时兜底；生产经 dispatcher 注入热读配置。
 *  'ptc'：普通（PTC 模式）会话亦可写 wiki 命名空间——写面本身由 wiki_write 工具内的
 *  六类命名空间白名单硬约束；2026-09-17 起 preset 判定走统一读面（session-preset.ts），
 *  'ptc' 不再是「蜂群会话被误读成 ptc」的兜底，而是显式放行普通会话。 */
export const DEFAULT_WIKI_WRITE_PRESETS: ReadonlyArray<string> = ['swarm', 'kanban-w', 'ptc'];

export interface StandaloneDtGuardDeps {
  /** wiki_write 放行 preset 白名单热读（dispatcher 注入 () => getEffective().wikiWritePresets；
   *  缺省回落 DEFAULT_WIKI_WRITE_PRESETS——测试与未接线场景保持默认行为）。 */
  getWikiWritePresets?: () => ReadonlyArray<string>;
  /** 会话 preset 读取（生产由 dispatcher 注入 session-preset.ts 的统一实现；缺省回落 header
   *  ——创建事实，仅供测试/未接线场景保留既有行为）。 */
  readPreset?(agent: unknown): string;
  getPagePrefix?(): string;
}

export function buildStandaloneWGuard(deps: StandaloneDtGuardDeps & { kbMode?: 'remote' | 'local' } = {}): (execution: { name?: string; arguments?: unknown; agent?: unknown }) => string | undefined {
  const readPreset = deps.readPreset ?? headerPresetOf;
  return (execution) => {
    const header = extractSessionHeader(execution.agent);
    if (!header || readPreset(execution.agent) !== 'kanban-w' || isRoleComposed(execution.agent)) return undefined;
    const id = (execution.agent as { id?: unknown } | undefined)?.id;
    if ([id, header.parentSession].some((value) => typeof value === 'string' && /^kbn-t_/.test(value))) return undefined;
    return deps.kbMode === 'local'
      ? buildKbWriteGuard(ensureLocalKbRoot())(execution)
      : buildReadOnlyWriteGuard(header.cwd || '/')(execution);
  };
}

export function buildStandalonePtGuard(deps: StandaloneDtGuardDeps = {}): (execution: { name?: string; arguments?: unknown; agent?: unknown }) => string | undefined {
  const readPreset = deps.readPreset ?? headerPresetOf;
  return (execution) => {
    const header = extractSessionHeader(execution.agent);
    if (!header || readPreset(execution.agent) !== 'kanban-pt' || isRoleComposed(execution.agent)) return undefined;
    const id = (execution.agent as { id?: unknown } | undefined)?.id;
    if (typeof id === 'string' && id.startsWith('kbn-')) return undefined;
    if (typeof header.parentSession === 'string' && header.parentSession.startsWith('kbn-')) return undefined;
    if (String(execution.name ?? '').startsWith('kanban_')) return 'standalone-pt: 独立评审模式不使用看板工具';
    return buildReadOnlyWriteGuard(header.cwd || '/')(execution);
  };
}

export function buildStandaloneDtGuard(deps: StandaloneDtGuardDeps = {}): (execution: { name?: string; arguments?: unknown; agent?: unknown }) => string | undefined {
  const readPreset = deps.readPreset ?? headerPresetOf;
  return (execution) => {
    const header = extractSessionHeader(execution?.agent);
    const name = String(execution?.name ?? '');
    const agent = execution?.agent as { id?: unknown } | undefined;
    const sessionId = typeof agent?.id === 'string' ? agent.id : undefined;
    const preset = readPreset(execution?.agent);
    // 链上系 DT 子代理（parentSession 为 kbn-<taskId> 前缀）：交由 buildSubagentTreeGuard 管，
    // 本 guard 不按独立模式收紧、也不在非独立分支拒其 wiki_write（链评审目录写入归该 guard 校验）。
    const isDtChainSubagent = !!header
      && preset === 'kanban-dt'
      && typeof header.parentSession === 'string'
      && header.parentSession.startsWith('kbn-');
    const standalone = !!header
      && preset === 'kanban-dt'
      && !isRoleComposed(execution?.agent)
      && !isDtChainSubagent
      && !(sessionId !== undefined && sessionId.startsWith('kbn-'));
    if (standalone) {
      if (name === 'kanban_complete' || name === 'kanban_block' || name === 'kanban_comment' || name === 'kanban_heartbeat' || name === 'kanban_create') {
        return 'standalone-dt: 独立评审模式不使用看板工具';
      }
      if (DIRECT_WRITE_TOOLS.has(name)) return 'standalone-dt: 独立评审只读，禁止直接写入或编辑文件';
      if (SHELL_TOOL_NAMES.has(name) || name === 'run_code' || name === 'write' || name === 'edit') {
        const args = execution?.arguments ?? {};
        // 扩权参数教学拦截：独立评审只读无扩权场景，宿主 bash/write/edit schema 仍广播
        // sandbox_permissions/justification（组合层行为，会话层改不掉），模型重试惯性带参
        // 会触发宿主沙箱校验错误（invalid justification）——在此拦下并教模型去参重试。
        if (args && typeof args === 'object' && ESCALATION_PARAM_KEYS.some((k) => (args as Record<string, unknown>)[k] !== undefined)) {
          return 'standalone-dt: 独立评审为只读会话——不要传 sandbox_permissions/justification 扩权参数（会触发宿主沙箱校验错误）；去掉该参数后重试';
        }
        if (SHELL_TOOL_NAMES.has(name) || name === 'run_code') {
          const cmd = String((args as Record<string, unknown>)[name === 'run_code' ? 'code' : 'command'] ?? '');
          if (cmd) {
            const verdict = evaluateShellTool(name, args as Record<string, unknown>, {
              cwd: executionCwd(execution, header.cwd || '/'),
              repoRoot: header.cwd || '/',
              writeScope: 'strict',
              git: 'read-only',
              interpreterInlineIsWrite: true,
            });
            if (!verdict.ok) return shellGuardVerdictMessage(verdict, STANDALONE_GIT_DENY);
            return undefined;
          }
        }
        return undefined;
      }
      if (name === 'wiki_write') {
        const args = execution?.arguments ?? {};
        const pagePath = String(args && typeof args === 'object' ? (args as Record<string, unknown>)['pagePath'] ?? '' : '');
        const prefix = deps.getPagePrefix?.() ?? 'projects/';
        if (!pagePath.startsWith(prefix) || !isStandaloneReviewNamespacePath('projects/' + pagePath.slice(prefix.length))) return 'wiki-write-outside-reviews-namespace: 独立评审仅可写当前 KB 前缀的 reviews 命名空间';
        return undefined;
      }
      return undefined;
    }
    if (name === 'wiki_write') {
      if (isRoleComposed(execution?.agent) || isDtChainSubagent) return undefined;
      // 放宽（2026-09-16）：swarm 主会话与 W preset 会话可写 wiki——can('wiki-write') 本就含 w
      // （permissions.ts），写面由 wiki_write 工具内 assertAllowedWikiPagePath 六类命名空间
      // 白名单硬约束；local 模式 wiki_write 未全局注册，无工具面即无暴露面。
      // 放行面配置化（硬规则 6）：白名单经 deps 热读 config.wikiWritePresets，宿主 preset
      // 体系演化/部署自定义模式 id 时改配置即可；config 缺字段回 []（fail-closed，仅内置默认兜底测试）。
      const allowed = deps.getWikiWritePresets?.() ?? DEFAULT_WIKI_WRITE_PRESETS;
      if (preset !== '' && allowed.includes(preset)) return undefined;
      // 诊断尾巴：报错带实际 preset（或"无"），用户重试一次即可定位会话模式判定缺口
      return 'wiki-write-restricted-to-reviewer-sessions: wiki_write 仅限 DT 评审会话 / W 角色 / swarm 主会话使用（当前会话 preset=' + (preset || '无') + '）';
    }
    return undefined;
  };
}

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
export function registerStandaloneReviewerTools(
  ctx: Context,
  configProvider: ConfigProvider,
  holdDisposer?: (dispose: () => void) => void,
): () => void {
  const registry = ctx.get('tools') as { register(def: ToolDefinition): () => void } | undefined;
  if (!registry || typeof registry.register !== 'function') throw new Error('standalone reviewer tool registry unavailable');
  const disposers: Array<() => void> = [];
  let disposed = false;
  const disposeRegisteredTools = (): void => {
    if (disposed) return;
    let failed = false;
    let firstError: unknown;
    for (let index = disposers.length - 1; index >= 0; index--) {
      try {
        disposers[index]!();
        disposers.splice(index, 1);
      }
      catch (error) { if (!failed) { failed = true; firstError = error; } }
    }
    disposed = disposers.length === 0;
    if (failed) throw new Error('standalone reviewer tool disposal failed: ' + String(firstError));
  };
  holdDisposer?.(disposeRegisteredTools);
  const register = (definition: ToolDefinition): void => {
    const dispose = registry.register(guardToolDefinition(definition));
    if (typeof dispose !== 'function') throw new Error('standalone reviewer tool registration returned no disposer');
    disposers.push(dispose);
  };
  const caller = (exec?: ToolExecContext): ToolCaller => exec === undefined
    ? { actor: 'dt' } // Bare direct-call compatibility for tests.
    : resolveCaller(exec, undefined, ctx);
  try {
    register(buildOcrReviewTool({
      getCaller: caller,
      emitProgress: (event) => {
        (ctx as unknown as { emit?: (name: string, payload: unknown) => void }).emit?.('tool/progress', event);
      },
    })); // 目标仓库同链上路径：repo 参数 → 会话工作目录（见 ocr-review-tools）
    const kbMode = configProvider.mode;
    const wiki = (kbMode === 'local'
      ? new LocalWikiClient(ensureLocalKbRoot())
      : ((ctx.get('wiki') as WikiVaultClient | undefined) ?? new WikiVaultClient(() => configProvider.getEffective().wikiVault))) as WikiVaultClient;
    for (const tool of buildWikiTools(wiki, caller, () => configProvider.getEffective().wikiVault?.pagePrefix ?? 'projects/')) {
      if (kbMode === 'local' && (tool as { name?: string }).name === 'wiki_write') continue;
      register(tool);
    }
  } catch (error) {
    try { disposeRegisteredTools(); }
    catch (cleanupError) { console.error('[dsh-swarm] partial standalone reviewer tool rollback failed: ' + String(cleanupError)); }
    throw error;
  }
  return disposeRegisteredTools;
}
