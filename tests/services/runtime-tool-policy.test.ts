import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { runtimeToolCounterClass } from '../../src/domain/runtime-budget.js';
import type { RuntimeIdentity, RuntimeInterruption, RuntimeToolUse } from '../../src/domain/runtime-execution.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { approvedPolicyAdmission } from '../helpers/v2-admission-fixture.js';

const dirs: string[] = [];

async function activeRuntimeTask() {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-tool-policy-'));
  dirs.push(dir);
  const fixture = contractFixture();
  dirs.push(fixture.tempDir);
  const service = new KanbanService(new FileEventStore(join(dir, 'events')), undefined, undefined, undefined, () => 'open');
  const approval = {
    ...fixture.index.approvals.get('approval-a')!, candidateDigest: fixture.policy.ref.digest,
    context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
  };
  const admission = approvedPolicyAdmission(fixture.policy, approval, 'open');
  const chain = await service.createChain({
    title: 'runtime tool budget', ownerSessionId: 'owner', workspaceDir: fixture.tempDir, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
  }, 'human');
  const spec = await service.createSpecCard(chain.id, {
    problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
  }, 'human');
  await service.approveSpecCard(spec.id, 'human');
  const task = await service.createTask({ chainId: chain.id, title: 'V', assignee: 'v', mode: 'kb' }, 'v');
  const target = { kind: 'task' as const, chainId: chain.id, taskId: task.id };
  const round = await service.openRuntimeRound(target);
  const identity = await service.reserveRuntimeAttempt(target, round.id);
  await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
    roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
  });
  return { service, task, identity };
}

function use(identity: RuntimeIdentity, callId: string, tool = 'kanban_comment', signatureDigest = 'c'.repeat(64), contextDigest = 'b'.repeat(64)): RuntimeToolUse {
  return { callId, tool, signatureDigest, contextDigest, counterClass: runtimeToolCounterClass(tool) };
}

afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('runtime tool execution budget', () => {
  it('keeps read-only queries exempt and counters isolated by tool name', async () => {
    const { service, task, identity } = await activeRuntimeTask();
    for (let index = 0; index < 12; index++) {
      expect(await service.recordRuntimeToolUse(identity, use(identity, `show-${index}`, 'kanban_show')))
        .toMatchObject({ allowed: true });
    }
    expect(await service.recordRuntimeToolUse(identity, use(identity, 'first-create', 'kanban_create')))
      .toMatchObject({ allowed: true });
    const state = await service.snapshot();
    expect(state.runtime.toolUses.size).toBe(13);
    expect(state.tasks.get(task.id)?.status).toBe('running');
  });

  it('admits exactly fifty ordinary calls per tool and round, then interrupts without task/blocked', async () => {
    const { service, task, identity } = await activeRuntimeTask();
    for (let index = 0; index < 50; index++) {
      await expect(service.recordRuntimeToolUse(identity, use(identity, `call-${index}`)))
        .resolves.toMatchObject({ allowed: true });
    }
    const blockedCall = await service.recordRuntimeToolUse(identity, use(identity, 'call-50'));
    expect(blockedCall).toMatchObject({ allowed: false, code: 'tool-limit' });
    const state = await service.snapshot();
    expect(state.runtime.toolUses.size).toBe(50);
    expect(state.tasks.get(task.id)?.status).toBe('interrupted');
    expect(state.runtime.interruptions.size).toBe(1);
    expect(state.events.some(event => event.kind === 'task/blocked' && event.taskId === task.id)).toBe(false);
  });

  it('does not charge host-owned tools or closeout failures to the ordinary budget', async () => {
    const { service, identity } = await activeRuntimeTask();
    for (let index = 0; index < 30; index++) {
      expect(await service.recordRuntimeToolUse(identity, use(identity, `bash-${index}`, 'bash')))
        .toMatchObject({ allowed: true });
    }
    for (let index = 0; index < 50; index++) {
      const call = use(identity, `complete-${index}`, 'kanban_complete', `${index.toString(16).padStart(2, '0')}`.repeat(32));
      expect(await service.recordRuntimeToolUse(identity, call)).toMatchObject({ allowed: true });
    }
    const state = await service.snapshot();
    expect(state.tasks.get(identity.target.kind === 'task' ? identity.target.taskId : '')?.status).toBe('running');
    expect(state.runtime.interruptions.size).toBe(0);
    expect([...state.runtime.toolUses.values()].filter(entry => entry.use.counterClass === 'ordinary')).toHaveLength(0);
  });

  it('caps closeout at its own fifty-call budget', async () => {
    const { service, identity } = await activeRuntimeTask();
    for (let index = 0; index < 50; index++) {
      const call = use(identity, `close-${index}`, 'kanban_complete', `${index.toString(16).padStart(2, '0')}`.repeat(32));
      expect(await service.recordRuntimeToolUse(identity, call)).toMatchObject({ allowed: true });
    }
    const blocked = await service.recordRuntimeToolUse(identity,
      use(identity, 'close-50', 'kanban_complete', 'f'.repeat(64)));
    expect(blocked).toMatchObject({ allowed: false, code: 'tool-limit' });
    expect(blocked.allowed === false ? blocked.detail : '').toContain('closeout budget');
  });

  it('deduplicates a host callId and stops the fourth unchanged final failure before execution', async () => {
    const { service, identity } = await activeRuntimeTask();
    const duplicate = use(identity, 'same-call');
    expect(await service.recordRuntimeToolUse(identity, duplicate)).toMatchObject({ allowed: true });
    expect(await service.recordRuntimeToolUse(identity, duplicate)).toMatchObject({ allowed: false, code: 'duplicate-call' });
    expect((await service.snapshot()).runtime.toolUses.size).toBe(1);

    const next = await activeRuntimeTask();
    for (let index = 0; index < 3; index++) {
      const call = use(next.identity, `fail-${index}`, 'kanban_complete', 'e'.repeat(64), 'b'.repeat(64));
      expect(await next.service.recordRuntimeToolUse(next.identity, call)).toMatchObject({ allowed: true });
      await next.service.recordRuntimeToolResult(next.identity, call.callId, 'dispatch', 'failure', 'VALIDATION', []);
      await next.service.recordRuntimeToolResult(next.identity, call.callId, 'final', 'failure', 'VALIDATION', []);
    }
    expect(await next.service.recordRuntimeToolUse(next.identity,
      use(next.identity, 'fail-3', 'kanban_complete', 'e'.repeat(64), 'b'.repeat(64))))
      .toMatchObject({ allowed: false, code: 'unchanged-failure-limit' });
  });

  it('retains dispatch failure code when the final SDK event omits it', async () => {
    const { service, identity } = await activeRuntimeTask();
    await service.recordRuntimeToolUse(identity, use(identity, 'lost-code'));
    await service.recordRuntimeToolResult(identity, 'lost-code', 'dispatch', 'failure', 'VALIDATION', []);
    await service.recordRuntimeToolResult(identity, 'lost-code', 'final', 'failure', null, []);
    const final = [...(await service.snapshot()).runtime.toolResults.values()].find(entry => entry.result.stage === 'final');
    expect(final?.result.stableCode).toBe('VALIDATION');
  });

  it('records a delayed final result against its original attempt after interruption', async () => {
    const { service, identity } = await activeRuntimeTask();
    expect(await service.recordRuntimeToolUse(identity, use(identity, 'late-call'))).toMatchObject({ allowed: true });
    const interruption: RuntimeInterruption = {
      id: 'late-tool-interruption', identity, target: identity.target, code: 'user-cancelled',
      category: 'environment-unavailable', source: 'host', confidence: 'verified', detail: 'cancelled', evidenceRefs: [],
    };
    await service.interruptRuntime(identity, interruption);
    await service.recordRuntimeToolResult(identity, 'late-call', 'dispatch', 'success', null, []);
    await service.recordRuntimeToolResult(identity, 'late-call', 'final', 'failure', 'POST_EXECUTE', []);
    const state = await service.snapshot();
    expect(state.runtime.interruptions.get(interruption.id)?.identity).toEqual(identity);
    expect([...state.runtime.toolResults.values()].find(entry => entry.result.stage === 'final')?.result)
      .toMatchObject({ outcome: 'failure', stableCode: 'POST_EXECUTE' });
    expect(state.tasks.get(identity.target.kind === 'task' ? identity.target.taskId : '')?.status).toBe('interrupted');
  });
});
