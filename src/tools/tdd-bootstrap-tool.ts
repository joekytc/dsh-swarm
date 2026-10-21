// src/tools/tdd-bootstrap-tool.ts
/** tdd_bootstrap：只执行已冻结的 TddPlan（writeFiles → installCommand → probeCommand）。
 *  未冻结/不可用/已有 runner 时不做任何事，交由 D 按计划逐字执行。 */
import { defineTool, type ToolDefinition as ToolDef } from '@deepseek-ai/dsh-tools';
import { type JsonValue } from '@deepseek-ai/dsh-util-values';
import { resolveCaller, type GetToolCaller, type ToolExecContext } from './tool-caller.js';
import type { KanbanService } from '../domain/kanban-service.js';
import type { TddPlanPayload } from '../domain/tdd-plan.js';
import { createTddBootstrap, nodeBootstrapDeps, type BootstrapResult } from '../services/tdd-bootstrap.js';

export interface TddBootstrapRunner {
  (plan: TddPlanPayload, repoDir: string, meta: { stack?: string }): Promise<BootstrapResult>;
}

export interface TddBootstrapToolDeps {
  kanban: KanbanService;
  /** 配置读取（缺省不启用 verified 自动执行）。 */
  config?: () => { enabled?: boolean; verifiedStacks?: string[] } | undefined;
  run?: TddBootstrapRunner;
  getCaller?: GetToolCaller;
}

/** 首批 verified 栈从计划依赖推断；识别不出即 fallback（不猜框架）。 */
export function inferTddStack(plan: TddPlanPayload): string | undefined {
  const names = new Set(Object.keys(plan.devDependencies ?? {}));
  if (plan.runner !== 'vitest') return undefined;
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
    description: 'Execute the frozen TddPlan for this task: write the planned files, run the project-local '
      + 'install command, then the probe command. Never adds anything outside the plan. '
      + 'Returns noop for existing-runner plans and fallback for unverified stacks (run the plan yourself).',
    parameters: {
      repo: { type: 'string', description: '目标仓库根绝对路径；缺省用当前会话工作目录' },
      stack: { type: 'string', description: '栈标识（vite-vue / vite-react）；缺省按计划依赖推断' },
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
      const header = (exec?.agent as { session?: { header?: { cwd?: unknown } } } | undefined)?.session?.header;
      const explicitRepo = typeof args.repo === 'string' && args.repo.trim() ? args.repo.trim() : '';
      const repo = explicitRepo || (typeof header?.cwd === 'string' ? header.cwd : '');
      if (!repo) return { status: 'blocked', reason: 'repo unresolved: pass repo or run inside the task worktree' };
      // 会话 cwd 是链工作区；未显式给 worktree 时禁止在链工作区写计划文件/装依赖。
      if (!explicitRepo && chain?.workspaceDir && repo === chain.workspaceDir) {
        return { status: 'blocked', reason: 'repo must be the task worktree (pass repo=<worktree path>); refusing to bootstrap the chain workspace' };
      }
      const stack = typeof args.stack === 'string' && args.stack.trim() ? args.stack.trim() : inferTddStack(frozen.plan);
      const result = await run(frozen.plan, repo, { stack });
      return result as unknown as JsonValue;
    },
  });
}
