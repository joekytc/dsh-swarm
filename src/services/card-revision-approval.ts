import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { pendingRevision, revisionRequestBlockEvent } from '../domain/block-recovery.js';
import type { KanbanService } from '../domain/kanban-service.js';
import { taskIdFromRoleSessionId } from '../domain/session-rotation.js';
import { awaitUntilAbort } from './tdd-plan-confirmation.js';
import type { createRevisionApproval } from './revision-approval.js';

type OpenCard = (taskId: string, candidateId: string, expectedAgent?: unknown) => boolean;
const openers = new WeakMap<KanbanService, OpenCard>();

/** Scheduling a dialog is never an approval. Only the Host supplies the answer. */
export function queueCardRevision(service: KanbanService, taskId: string, candidateId: string, agent?: unknown): boolean {
  return openers.get(service)?.(taskId, candidateId, agent) ?? false;
}

export function wireCardRevisionApproval(
  ctx: Context, service: KanbanService, review: ReturnType<typeof createRevisionApproval>,
): void {
  if (typeof ctx.on !== 'function' || typeof ctx.effect !== 'function') return;
  const registry = () => ctx.get('agents') as { get?(id: string): Agent | undefined; list?(): Agent[] } | undefined;
  const flights = new Map<Agent, AbortController>();
  let stopped = false;

  function boundAgent(taskId: string, candidateId: string): Agent | undefined {
    const state = service.snapshotSync();
    const task = state.tasks.get(taskId);
    const chain = task && state.chains.get(task.chainId);
    if (!task || chain?.status !== 'executing' || chain.executionContractVersion !== 2
      || pendingRevision(state, task) !== candidateId) return;
    const block = revisionRequestBlockEvent(state, candidateId);
    if (!block || state.events.findLast(e => e.taskId === taskId && e.kind === 'task/blocked')?.seq !== block.seq) return;
    // Restored role sessions can have no persisted preset. Bind to the current
    // card and the exact incarnation that submitted this request instead.
    const epoch = block.payload['blockEpoch'] as { identity?: { sessionId?: string } } | undefined;
    if (taskIdFromRoleSessionId(task.sessionId) !== task.id || epoch?.identity?.sessionId !== task.sessionId) return;
    const agent = registry()?.get?.(task.sessionId);
    if (!agent || agent.id !== task.sessionId || agent.session?.header.id !== task.sessionId
      || agent.session.header.origin === 'subagent') return;
    return agent;
  }

  const open: OpenCard = (taskId, candidateId, expectedAgent) => {
    const agent = boundAgent(taskId, candidateId);
    if (!agent || (expectedAgent && agent !== expectedAgent) || stopped) return false;
    if (flights.has(agent)) return true;
    const controller = new AbortController();
    flights.set(agent, controller);
    const current = () => !controller.signal.aborted && boundAgent(taskId, candidateId) === agent;
    const run = async () => {
      // Never await the requesting tool from inside its own turn. Recovery cancels
      // the old Agent and proves it idle before applying the plan.
      if (agent.status !== 'idle') {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
        await awaitUntilAbort(agent.whenIdle(), signal);
      }
      if (!current() || agent.status !== 'idle') return;
      const result = await review(candidateId, { agent, signal: controller.signal }, current);
      if (result && typeof result === 'object' && !Array.isArray(result) && result.ok === false && current()) {
        await service.comment(taskId, '[revision-request] candidateId=' + candidateId
          + '; 审批未生效（' + result.code + '）。可在本 D 卡输入 /resume 重新打开 Ask Me。', 'system');
      }
    };
    void run().catch(error => {
      if (!controller.signal.aborted) console.warn('[dsh-swarm] D revision dialog failed for ' + taskId, error);
    }).finally(() => {
      if (flights.get(agent) === controller) flights.delete(agent);
    });
    return true;
  };
  openers.set(service, open);

  // Host-restored cards may already have a persisted request from an older build.
  const restore = (agent: Agent) => {
    const taskId = taskIdFromRoleSessionId(agent?.id);
    if (!taskId) return;
    setImmediate(() => {
      if (stopped) return;
      try {
        if (registry()?.get?.(agent.id) !== agent) return;
        const state = service.snapshotSync();
        const task = state.tasks.get(taskId);
        const candidate = task && pendingRevision(state, task);
        if (task && candidate) open(task.id, candidate, agent);
      } catch (error) {
        console.warn('[dsh-swarm] D revision restore failed', error);
      }
    });
  };
  ctx.on('agent/created', ({ agent }) => { restore(agent); return undefined; });
  ctx.on('agent/disposed', ({ agent }) => {
    flights.get(agent)?.abort();
    flights.delete(agent);
  });
  ctx.effect(() => () => {
    stopped = true;
    if (openers.get(service) === open) openers.delete(service);
    for (const controller of flights.values()) controller.abort();
    flights.clear();
  });
  for (const agent of registry()?.list?.() ?? []) restore(agent);
}
