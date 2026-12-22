// tests/services/block-task-fact-dispatch.test.ts
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import type { FailureFact } from '../../src/domain/failure-fact.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { approvedPolicyAdmission } from '../helpers/v2-admission-fixture.js';

const dirs: string[] = [];

async function activeV2Task() {
  const dir = mkdtempSync(join(tmpdir(), 'block-fact-dispatch-'));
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
    title: 'failure fact dispatch', ownerSessionId: 'owner', workspaceDir: fixture.tempDir, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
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
  return { service, task };
}

afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function signedFact(disposition: FailureFact['disposition'], category: FailureFact['category']): FailureFact {
  return {
    category, source: 'gate', confidence: 'verified', disposition,
    code: 'test-fact', detail: 'a machine-signed failure', owner: 'unknown',
    supplyAt: 'the completion request', nextAction: 'correct the listed fields and retry on this same task',
  };
}

describe('blockTask consumes a signed failure fact as the single write authority', () => {
  it('keeps a correctable fact on the running card without task/blocked', async () => {
    const { service, task } = await activeV2Task();
    await service.blockTask(task.id, 'PT pass advice not transferred', 'system', {
      fact: signedFact('correctable', 'correctable-input'),
    });
    const state = await service.snapshot();
    expect(state.events.some(event => event.taskId === task.id && event.kind === 'task/blocked')).toBe(false);
    expect(state.events.some(event => event.taskId === task.id && event.kind === 'task/completion-rejected')).toBe(true);
    expect(state.tasks.get(task.id)?.status).toBe('running');
    const rejection = state.events.findLast(event => event.taskId === task.id && event.kind === 'task/completion-rejected');
    expect(rejection?.payload['failureFact']).toMatchObject({ disposition: 'correctable' });
  });

  it('records an interrupted fact as runtime/interrupted without task/blocked', async () => {
    const { service, task } = await activeV2Task();
    await service.blockTask(task.id, 'model-unavailable: candidate directory mismatch', 'system', {
      fact: signedFact('interrupted', 'environment-unavailable'),
    });
    const state = await service.snapshot();
    expect(state.events.some(event => event.taskId === task.id && event.kind === 'task/blocked')).toBe(false);
    expect(state.events.some(event => event.kind === 'runtime/interrupted' && event.taskId === task.id)).toBe(true);
    expect(state.tasks.get(task.id)?.status).toBe('interrupted');
  });

  it('writes a contract-assembly failure as a runtime-assembly interruption', async () => {
    const { service, task } = await activeV2Task();
    await service.blockTask(task.id, 'contract-context-unavailable: policy binding missing', 'system', {
      fact: signedFact('interrupted', 'runtime-assembly'),
    });
    const state = await service.snapshot();
    expect(state.events.some(event => event.taskId === task.id && event.kind === 'task/blocked')).toBe(false);
    const interruption = state.events.findLast(event => event.kind === 'runtime/interrupted' && event.taskId === task.id);
    expect(interruption?.payload['category']).toBe('runtime-assembly');
    expect(interruption?.payload['code']).toBe('runtime-unavailable');
    expect(state.tasks.get(task.id)?.status).toBe('interrupted');
  });

  it('preserves the historical write path when no fact is signed', async () => {
    const { service, task } = await activeV2Task();
    await service.blockTask(task.id, 'waiting on an upstream decision', 'system');
    const state = await service.snapshot();
    const blocked = state.events.find(event => event.taskId === task.id && event.kind === 'task/blocked');
    expect(blocked).toBeDefined();
    expect(blocked?.payload['failureFact']).toMatchObject({ disposition: 'blocked' });
    expect(state.tasks.get(task.id)?.status).toBe('blocked');
  });

  it('still writes task/blocked for a real block', async () => {
    const { service, task } = await activeV2Task();
    await service.blockTask(task.id, 'gave_up: max retries', 'system', {
      fact: signedFact('blocked', 'real-quality-failure'),
    });
    const state = await service.snapshot();
    expect(state.events.some(event => event.taskId === task.id && event.kind === 'task/blocked')).toBe(true);
    expect(state.tasks.get(task.id)?.status).toBe('blocked');
  });
});
