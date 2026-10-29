// src/tools/tdd-bootstrap-tool.ts
/** tdd_bootstrap：只执行已冻结且已批准的 TddPlan（writeFiles → installCommand → probeCommand）。
 *  未冻结/不可用/已有 runner 时不做任何事，交由 D 按计划逐字执行。 */
import { defineTool, type ToolDefinition as ToolDef } from '@deepseek-ai/dsh-tools';
import { type JsonValue } from '@deepseek-ai/dsh-util-values';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { resolveCaller, type GetToolCaller, type ToolExecContext } from './tool-caller.js';
import type { KanbanService } from '../domain/kanban-service.js';
import type { TddPlanPayload } from '../domain/tdd-plan.js';
import { resolveApprovedTargetBranch, resolveTargetRepoDir } from '../dispatcher/target-repo.js';
import { createTddBootstrap, nodeBootstrapDeps, type BootstrapResult } from '../services/tdd-bootstrap.js';
import { checkRegisteredWorktree } from '../services/worktree-binding.js';

export interface TddBootstrapRunner {
  (plan: TddPlanPayload, repoDir: string, meta: { stack?: string }): Promise<BootstrapResult>;
}

export interface TddBootstrapToolDeps {
  kanban: KanbanService;
  /** 兼容既有配置；enabled=false 时明确跳过执行。 */
  config?: () => { enabled?: boolean; verifiedStacks?: string[] } | undefined;
  run?: TddBootstrapRunner;
  getCaller?: GetToolCaller;
}

/** 从批准计划依赖给出仅用于展示/核对的 framework hint；它不是执行门。 */
export function inferTddStack(plan: TddPlanPayload): string | undefined {
  const names = new Set(Object.keys(plan.devDependencies ?? {}));
  if (plan.runner !== 'vitest' || !names.has('vite')) return undefined;
  if (names.has('vue')) return 'vite-vue';
  if (names.has('react')) return 'vite-react';
  return undefined;
}

export function buildTddBootstrapTool(deps: TddBootstrapToolDeps): ToolDef {
  const run: TddBootstrapRunner = deps.run ?? ((plan, repoDir, meta) => {
    const cfg = deps.config?.();
    return createTddBootstrap(nodeBootstrapDeps(), {
      enabled: cfg?.enabled !== false,
      verifiedStacks: cfg?.verifiedStacks,
    }).run(plan, repoDir, meta);
  });
  return defineTool({
    name: 'tdd_bootstrap',
    description: 'Execute the frozen TddPlan for this task worktree only: write the planned files, run the project-local '
      + 'install command, then the probe command. Never adds anything outside the plan. '
      + 'The repo must be a registered linked worktree of the approved TARGET_REPO, not its root. '
      + 'A supplied stack must match the frozen plan dependencies. Returns noop for existing-runner plans '
      + 'and fallback only when bootstrap is explicitly disabled.',
    parameters: {
      repo: { type: 'string', description: '当前 D 任务 worktree 的绝对路径；必须是已批准 TARGET_REPO 的 Git linked worktree' },
      stack: { type: 'string', description: '可选核对值（vite-vue / vite-react），必须与冻结计划依赖推断结果相同' },
    },
    output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    async execute(args: { repo?: string; stack?: string }, exec?: ToolExecContext) {
      const caller = deps.getCaller ? deps.getCaller(exec) : resolveCaller(exec!, undefined, undefined);
      const taskId = caller.boundTaskId;
      if (!taskId) return { status: 'blocked', reason: 'tdd_bootstrap requires a bound task' };
      if (caller.actor !== 'd') return { status: 'blocked', reason: 'tdd_bootstrap is reserved for the D role' };
      const state = await deps.kanban.snapshot();
      const task = state.tasks.get(taskId);
      if (!task) return { status: 'blocked', reason: 'unknown task: ' + taskId };
      const chain = state.chains.get(task.chainId);
      const card = chain?.specCardId ? state.specCards.get(chain.specCardId) : undefined;
      const frozen = card?.tddPlan ?? null;
      if (!frozen) return { status: 'unavailable', reason: 'alarm-skip:tdd-plan-missing' };
      if (frozen.mode === 'unavailable') return { status: 'skip', reason: 'tdd-unavailable' };
      if (!frozen.plan) return { status: 'noop', reason: 'existing-runner' };
      const target = resolveTargetRepoDir(task, state);
      if (target.kind === 'rejected') return { status: 'blocked', reason: target.reason };
      const header = (exec?.agent as { session?: { header?: { cwd?: unknown } } } | undefined)?.session?.header;
      const explicitRepo = typeof args.repo === 'string' && args.repo.trim() ? args.repo.trim() : '';
      const repo = explicitRepo || (typeof header?.cwd === 'string' ? header.cwd : '');
      if (!repo) return { status: 'blocked', reason: 'repo unresolved: pass repo or run inside the task worktree' };
      // v2 链的目标分支只有一个权威（已批准 policy）；规格卡字段是规划期值、
      // body 文本是模型自报，都不能另立来源，权威不可得时不得用它们兜底。
      const isV2 = chain?.executionContractVersion === 2;
      const approvedBranch = resolveApprovedTargetBranch(state, task.chainId);
      const targetBranch = isV2
        ? approvedBranch
        : approvedBranch ?? card?.targetBranch?.trim() ?? task.body.match(/^TARGET_BRANCH\s*=\s*(\S+)$/m)?.[1] ?? null;
      if (isV2 && !targetBranch) {
        return { status: 'blocked', reason: 'approved target branch is unavailable; the worktree binding cannot be verified' };
      }
      const worktree = await checkRegisteredWorktree({ targetRepoDir: target.repoDir, worktreeDir: repo, targetBranch, signal: exec?.signal });
      if (worktree.kind !== 'registered') return { status: 'blocked', reason: worktree.reason };
      const chainWorkspace = chain?.workspaceDir
        ? (() => { try { return realpathSync(chain.workspaceDir!); } catch { return resolve(chain.workspaceDir!); } })()
        : null;
      if (chainWorkspace && worktree.workdir === chainWorkspace) {
        return { status: 'blocked', reason: 'repo resolves to the chain workspace; refusing to bootstrap it' };
      }
      const inferredStack = inferTddStack(frozen.plan);
      const requestedStack = typeof args.stack === 'string' && args.stack.trim() ? args.stack.trim() : undefined;
      if (requestedStack && requestedStack !== inferredStack) {
        return { status: 'blocked', reason: `stack override ${requestedStack} does not match the frozen plan (${inferredStack ?? 'unverified'})` };
      }
      const result = await run(frozen.plan, worktree.workdir, { stack: inferredStack });
      return result as unknown as JsonValue;
    },
  });
}
