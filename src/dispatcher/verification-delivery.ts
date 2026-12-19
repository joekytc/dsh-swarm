import { randomUUID } from 'node:crypto';
import type { KanbanService } from '../domain/kanban-service.js';
import { runtimeTargetKey } from '../domain/runtime-execution.js';
import type { BoardState, Task } from '../domain/types.js';

/** The audit marker of one delivered verification result. */
export const VERIFICATION_DELIVERY_MARKER = '[verification-delivered]';

export interface VerificationDelivery {
  taskId: string;
  chainId: string;
  sessionId: string;
  attemptId: string;
  itemIds: string[];
  runIds: string[];
  assessmentIds: string[];
}

function deliveredAssessmentIds(state: BoardState, taskId: string): Set<string> {
  const delivered = new Set<string>();
  for (const event of state.events) {
    if (event.taskId !== taskId || event.kind !== 'task/commented') continue;
    const body = String(event.payload['body'] ?? '');
    if (!body.startsWith(VERIFICATION_DELIVERY_MARKER)) continue;
    const match = /assessments=([^\s]+)/.exec(body);
    for (const id of match?.[1]?.split(',') ?? []) if (id) delivered.add(id);
  }
  return delivered;
}

/**
 * Decide whether a finished verification still has to reach its card.
 *
 * The executor never completes a card: it records evidence and returns it to
 * the card that asked for it. When the card's turn ended before the result
 * arrived, nobody is left to read that result, so the delivery has to be
 * repeated — but only to a live session, and only once per result.
 */
export function verificationDeliveryDue(state: BoardState, task: Task): VerificationDelivery | null {
  if (task.assignee !== 'd' || task.mode !== 'execute' || task.status !== 'running') return null;
  const chain = state.chains.get(task.chainId);
  if (!chain || chain.executionContractVersion !== 2 || !state.runtime.adoptedChains.has(chain.id)) return null;
  const target = { kind: 'task' as const, chainId: task.chainId, taskId: task.id };
  const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
  if (!current?.attemptId || current.interruptionId) return null;
  const attempt = [...state.runtime.attempts.values()].find(value =>
    value.identity.attemptId === current.attemptId && value.identity.roundId === current.roundId
    && runtimeTargetKey(value.identity.target) === runtimeTargetKey(target));
  if (!attempt || attempt.status !== 'active') return null;
  // A tool call without its final result means the card is still waiting for
  // that answer: the answer is the delivery.
  const waitingOnTool = [...state.runtime.toolUses.entries()].some(([key, bound]) =>
    bound.identity.attemptId === attempt.identity.attemptId
    && !state.runtime.toolResults.has(JSON.stringify([key, 'final'])));
  if (waitingOnTool) return null;
  // A cancelled or paused card is not woken by a result: the user decides.
  const cancelled = [...state.runtime.interruptions.values()].some(interruption =>
    interruption.target.kind === 'task' && interruption.target.taskId === task.id
    && interruption.code === 'user-cancelled');
  if (cancelled) return null;
  const contracts = state.contracts;
  if (!contracts) return null;
  const delivered = deliveredAssessmentIds(state, task.id);
  const pending: { runId: string; itemId: string; assessmentId: string }[] = [];
  for (const run of contracts.runs.values()) {
    if (run.taskId !== task.id || run.origin !== 'd-gate') continue;
    const assessment = [...contracts.assessments.values()].find(value => value.runId === run.id);
    if (!assessment || delivered.has(assessment.id)) continue;
    pending.push({ runId: run.id, itemId: run.itemId, assessmentId: assessment.id });
  }
  if (pending.length === 0) return null;
  return {
    taskId: task.id,
    chainId: task.chainId,
    sessionId: attempt.identity.sessionId,
    attemptId: attempt.identity.attemptId,
    itemIds: [...new Set(pending.map(entry => entry.itemId))],
    runIds: pending.map(entry => entry.runId),
    assessmentIds: pending.map(entry => entry.assessmentId),
  };
}

/** Deliver one finished verification to the live session of its card. */
export async function deliverVerificationResult(input: {
  kanban: KanbanService;
  agents: unknown;
  delivery: VerificationDelivery;
  log?: (message: string) => void;
}): Promise<boolean> {
  const agents = input.agents as { get?(id: string): { followup?(message: unknown): void } | undefined } | undefined;
  const agent = agents?.get?.(input.delivery.sessionId);
  if (!agent?.followup) {
    input.log?.(`[verification-delivery] no live session task=${input.delivery.taskId} session=${input.delivery.sessionId}`);
    return false;
  }
  agent.followup({
    role: 'user',
    id: randomUUID(),
    content: [{
      type: 'text',
      text: [
        `验证结果已就绪（item=${input.delivery.itemIds.join(',')}）。`,
        '请查看本卡的执行证据与失败项，决定提交本卡交付或按缺口修正后重试。',
        '本次结果不会自动完成卡片，也不代表验证通过。',
      ].join('\n'),
    }],
    source: { kind: 'user' },
  });
  await input.kanban.comment(input.delivery.taskId,
    `${VERIFICATION_DELIVERY_MARKER} assessments=${input.delivery.assessmentIds.join(',')} runs=${input.delivery.runIds.join(',')}`,
    'system');
  input.log?.(`[verification-delivery] delivered task=${input.delivery.taskId} assessments=${input.delivery.assessmentIds.join(',')}`);
  return true;
}
