import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { runtimeAttemptKey } from '../../src/domain/runtime-execution.js';
import { resolveReviewDeliveryContext } from '../../src/dispatcher/contract-view.js';
import { createTaskSetup } from '../../src/dispatcher/runner-setup.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { approvedPolicyAdmission, createDownstreamFixtureTask } from '../helpers/v2-admission-fixture.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { reviewCompletionFixture, v2PDelivery } from '../helpers/contract-review-completion-fixture.js';

// Scripted model decisions and a minimal host adapter: this is not a real Host conversation.
async function exercise(service: KanbanService, task: any, cwd: string, completion: Record<string, unknown>, eventDir: string) {
  const target = { kind: 'task' as const, chainId: task.chainId, taskId: task.id };
  const round = await service.openRuntimeRound(target);
  const identity = await service.reserveRuntimeAttempt(target, round.id);
  const registered = new Map<string, { name: string; execute(args: unknown, exec?: unknown): Promise<unknown> }>();
  const handlers = new Map<string, (payload: never, next: () => Promise<any>) => Promise<any>>();
  const registry = {
    register(definition: { name: string; execute(args: unknown, exec?: unknown): Promise<unknown> }) { registered.set(definition.name, definition); return () => registered.delete(definition.name); },
    get(name: string) { return registered.get(name); }, guard() { return () => {}; }, restrict() { return () => {}; },
  };
  const ctx = { tools: registry, get: (name: string) => name === 'tools' ? registry : name === 'agentPresets' ? { mount: async () => {} } : undefined,
    on(name: string, handler: (payload: never, next: () => Promise<any>) => Promise<any>) { handlers.set(name, handler); return () => handlers.delete(name); },
    effect(register: () => () => void) { return register(); } };
  const agent = { id: identity.sessionId, status: 'idle', session: { header: { id: identity.sessionId, agentPreset: `kanban-${task.assignee}`, cwd }, seq: 1, append() {} }, cancel: vi.fn(), whenIdle: async () => {} };
  await createTaskSetup({ ctx: { get: () => undefined } as never, kanban: service, wiki: {} as never,
    configProvider: { getEffective: () => ({ roles: { models: {} } }), mode: 'remote' } as never },
  { task, taskId: task.id, isDExecute: false, dRepo: null, sessionCwd: cwd, runtimeIdentity: identity,
    getRuntimeActivationContext: () => ({ roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [] }) })(ctx as never, agent as never);
  const preStep = handlers.get('agent/pre-step')!;
  const execute = handlers.get('tools/execute')!;
  const signal = new AbortController().signal;
  const enter = (turn: number, step: number) => preStep({ agent, turn, step, signal, messages: [] } as never, async () => ({ kind: 'enter', messages: [] }));
  const call = (name: string, args: unknown, callId: string) => execute({ agent, name, arguments: args, callId, rootCallId: callId, signal } as never,
    async () => ({ isError: false, value: await registered.get(name)!.execute(args, { agent, signal }), content: [] }));

  expect(await enter(1, 1)).toMatchObject({ kind: 'enter' });
  expect(await call('kanban_complete', completion, 'complete-1')).toMatchObject({ isError: false, value: { id: task.id, status: 'done' } });
  const completed = structuredClone(service.snapshotSync().tasks.get(task.id));
  const handoff = structuredClone(service.snapshotSync().handoffs.get(task.id));
  expect(await enter(1, 2)).toMatchObject({ kind: 'enter' });
  expect(await enter(2, 1)).toMatchObject({ kind: 'enter' });
  expect(await call('kanban_show', { taskId: task.id }, 'read-1')).toMatchObject({ value: { task: { id: task.id, status: 'done' } } });
  await expect(call('kanban_complete', completion, 'complete-again')).rejects.toThrow(/任务已完成/);
  await expect(call('kanban_comment', { taskId: task.id, body: 'must not be written' }, 'write-1')).rejects.toThrow(/任务已完成/);
  const state = await service.snapshot();
  expect(state.tasks.get(task.id)).toEqual(completed);
  expect(state.handoffs.get(task.id)).toEqual(handoff);
  expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/completed')).toHaveLength(1);
  expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/commented')).toHaveLength(0);
  expect(state.events.filter(event => event.kind === 'runtime/attempt-started' && event.taskId === task.id)).toHaveLength(1);
  expect(state.runtime.attempts.get(runtimeAttemptKey(identity))).toBeDefined();
  expect(agent.cancel).not.toHaveBeenCalled();
  const replayed = await new KanbanService(new FileEventStore(eventDir)).snapshot();
  expect(replayed.tasks.get(task.id)).toEqual(completed);
  expect(replayed.handoffs.get(task.id)).toEqual(handoff);
  expect(replayed.events.filter(event => event.taskId === task.id && event.kind === 'task/completed')).toHaveLength(1);
}

describe('completed reviewer session with scripted model output', () => {
  it('DT completes through its tool and allows reads but rejects writes on the next turn', async () => {
    const f = await reviewCompletionFixture({ phaseReady: true, runtimePhaseReceipts: true, claimDt: false });
    try {
      await exercise(f.service, f.dt, f.worktreeDir, { taskId: f.dt.id, ...f.accepted() }, f.eventDir);
    } finally { await f.dispose(); }
  });

  it('PT completes through its tool and allows reads but rejects writes on the next turn', async () => {
    const f = contractFixture();
    const dir = mkdtempSync(join(tmpdir(), 'completed-pt-session-'));
    try {
      const service = new KanbanService(new FileEventStore(dir), undefined, undefined,
        (task, state) => resolveReviewDeliveryContext(state, task, 'pt'), () => 'open');
      service.setContractArtifactStore(new MemoryExecutionArtifacts());
      const approval = { ...f.index.approvals.get('approval-a')!, candidateDigest: f.policy.ref.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: f.tempDir } };
      const admission = approvedPolicyAdmission(f.policy, approval, 'open');
      const chain = await service.createChain({ title: 'scripted PT session', ownerSessionId: 'owner', workspaceDir: f.tempDir,
        executionContractVersion: 2, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy }, 'human');
      const spec = await service.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await service.approveSpecCard(spec.id, 'human');
      // Historical cards are seeded by the existing fixture; phase admission is not under test.
      const p = await createDownstreamFixtureTask(service, { chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
      await service.claimTask(p.id, 'system');
      const planRef = { id: `plan-${p.id}`, revision: 1, digest: canonicalDigest(f.plan.body) };
      const path = join(f.tempDir, 'openspec', 'changes', 'a');
      await service.completeTask(p.id, { summary: 'Plan ready', completedAt: Date.now(), metadata: v2PDelivery({ artifactsPath: path,
        planBody: f.plan.body, policyRef: f.policy.ref, planRef, needed: true }) }, 'p', { boundTaskId: p.id });
      const pt = await createDownstreamFixtureTask(service, { chainId: chain.id, title: 'PT', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
      await exercise(service, pt, f.tempDir, { taskId: pt.id, summary: 'Plan reviewed', metadata: {
        artifacts_path: path, review_evidence: { target: { kind: 'plan', taskId: p.id, policyRef: f.policy.ref, planRef },
          verdict: 'pass', evidenceRefs: ['analysis-a'], gaps: [], issues: [] },
      } }, dir);
    } finally { await f.dispose(); }
  });
});
