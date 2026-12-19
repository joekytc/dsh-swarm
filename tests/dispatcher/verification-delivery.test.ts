import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  deliverVerificationResult,
  verificationDeliveryDue,
  VERIFICATION_DELIVERY_MARKER,
} from '../../src/dispatcher/verification-delivery.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import {
  admittedV2Service,
  createDownstreamFixtureTask,
  seedControlledV2Chain,
} from '../helpers/v2-admission-fixture.js';
import { contractFixture } from '../helpers/contract-fixtures.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function deliveryFixture() {
  const base = contractFixture();
  cleanups.push(() => base.dispose());
  const dir = join(base.tempDir, 'delivery-events');
  const store = new FileEventStore(dir);
  const chain = await seedControlledV2Chain(store, {
    id: 'verification-delivery', title: 'delivery', ownerSessionId: 'owner', workspaceDir: base.tempDir,
  });
  const service = admittedV2Service(store);
  const d = await createDownstreamFixtureTask(service, {
    chainId: chain.id, title: 'D delivery', assignee: 'd', mode: 'execute',
  }, 'v');
  await store.append({
    chainId: chain.id, taskId: null, kind: 'runtime/adopted', author: 'system', at: Date.now(),
    payload: { version: 1, policySnapshot: DEFAULT_RUNTIME_POLICY },
  });
  await store.append({
    chainId: chain.id, taskId: null, kind: 'chain/executing', author: 'system', at: Date.now(), payload: {},
  });
  const approval = {
    ...base.index.approvals.get('approval-a')!,
    candidateDigest: base.policy.ref.digest,
    context: { kind: 'planning' as const, sessionId: 'owner', repoDir: base.policy.body.repo.repoDir },
  };
  await service.appendContractEvent({
    type: 'contract/policy-approved', chainId: chain.id, policy: base.policy as never, approval,
  }, null);
  await service.appendContractEvent({
    type: 'contract/plan-proposed', chainId: chain.id, plan: base.plan as never, producerTaskId: d.id,
  }, d.id);
  await service.appendContractEvent({
    type: 'contract/plan-adopted', chainId: chain.id, planRef: base.plan.ref,
    expectedPolicyRef: base.policy.ref, expectedPlanRef: null, basisRefs: ['pt-pass'],
    budgetSnapshot: { 'obligation-a': 5 },
    obligationBindings: [{
      itemId: base.item.id, obligationIds: base.item.obligationIds, basisRefs: ['approved-obligation'],
    }],
  }, null);
  const target = { kind: 'task' as const, chainId: chain.id, taskId: d.id };
  const round = await service.openRuntimeRound(target);
  const identity = await service.reserveRuntimeAttempt(target, round.id);
  await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
    roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
  });
  const active = service.snapshotSync().contracts!.active.get(chain.id)!;
  const runId = 'run-delivery-1';
  const requestId = `request-${runId}`;
  const before = { ...base.code };
  await service.appendContractEvent({
    type: 'contract/run-requested', chainId: chain.id,
    request: {
      request: {
        requestId, chainId: chain.id, taskId: d.id, itemId: base.item.id, origin: 'd-gate',
        expectedPolicyRef: active.policyRef, expectedPlanRef: active.planRef!,
        selectedFiles: base.item.selection.values,
      },
      argv: base.run.argv, cwd: base.run.cwd, command: 'npm test',
      sourceArtifacts: [], selectedFiles: base.item.selection.values,
      environmentRef: base.run.stdout,
    },
    before, requestedAt: 1, effectiveTimeoutMs: 1000,
  }, d.id);
  const pending = service.snapshotSync().contracts!.pendingRuns.get(requestId)!;
  await service.appendContractEvent({
    type: 'contract/run-checkpoint', chainId: chain.id, pending: { ...pending, state: 'running' },
  }, d.id);
  await service.appendContractEvent({
    type: 'contract/run-recorded', chainId: chain.id,
    run: {
      ...base.run, id: runId, requestId, chainId: chain.id, taskId: d.id,
      policyRef: active.policyRef, planRef: active.planRef!, origin: 'd-gate',
      before, after: before,
      stdout: { ...base.run.stdout, path: `runs/${runId}/stdout.log`, sha256: canonicalDigest('out') },
      stderr: { ...base.run.stderr, path: `runs/${runId}/stderr.log`, sha256: canonicalDigest('') },
    },
  }, d.id);
  await service.appendContractEvent({
    type: 'contract/run-assessed', chainId: chain.id,
    assessment: {
      id: `assessment-${runId}`, runId, category: 'satisfied', producer: 'system-adapter',
      failureObligationIds: [], authorTaskId: null, authorSessionId: base.run.sessionId,
      caseCount: 1, observedFiles: [], evidenceRefs: [], explanation: 'The system adapter completed the run.',
    },
  }, null);
  const f = { service, store, chain, d, base };
  return { f, identity };
}

describe('long verification result delivery', () => {
  it('delivers a finished result to the live session of its card exactly once', async () => {
    const { f } = await deliveryFixture();
    const state = await f.service.snapshot();
    const task = state.tasks.get(f.d.id)!;
    const due = verificationDeliveryDue(state, task);
    expect(due).toMatchObject({ taskId: f.d.id, sessionId: f.d.sessionId });
    expect(due?.itemIds.length).toBeGreaterThan(0);

    const followup = vi.fn();
    const agents = { get: (id: string) => (id === f.d.sessionId ? { followup } : undefined) };
    await expect(deliverVerificationResult({ kanban: f.service, agents, delivery: due! })).resolves.toBe(true);
    expect(followup).toHaveBeenCalledTimes(1);
    const delivered = await f.service.snapshot();
    expect(delivered.events.some(event => event.taskId === f.d.id && event.kind === 'task/commented'
      && String(event.payload['body']).startsWith(VERIFICATION_DELIVERY_MARKER))).toBe(true);
    expect(verificationDeliveryDue(delivered, delivered.tasks.get(f.d.id)!)).toBeNull();
  });

  it('keeps the result pending while the card still waits for a tool answer', async () => {
    const { f, identity } = await deliveryFixture();
    await f.store.append({
      chainId: f.chain.id, taskId: f.d.id, kind: 'runtime/tool-used', author: 'system', at: Date.now(),
      payload: {
        identity, callId: 'call-1', tool: 'kanban_verify', signatureDigest: 'c'.repeat(64),
        contextDigest: 'd'.repeat(64), counterClass: 'ordinary',
      },
    });
    const state = await f.service.snapshot();
    expect(verificationDeliveryDue(state, state.tasks.get(f.d.id)!)).toBeNull();
  });

  it('does not deliver into a cancelled card or without a live session', async () => {
    const { f, identity } = await deliveryFixture();
    const target = { kind: 'task' as const, chainId: f.chain.id, taskId: f.d.id };
    await f.service.interruptRuntime(identity, {
      id: 'cancelled-by-user', identity, target, code: 'user-cancelled', category: 'session-protocol',
      source: 'host', confidence: 'verified', detail: 'user stopped the session', evidenceRefs: [],
    });
    const cancelled = await f.service.snapshot();
    expect(verificationDeliveryDue(cancelled, cancelled.tasks.get(f.d.id)!)).toBeNull();

    const { f: second } = await deliveryFixture();
    const state = await second.service.snapshot();
    const due = verificationDeliveryDue(state, state.tasks.get(second.d.id)!)!;
    const followup = vi.fn();
    await expect(deliverVerificationResult({
      kanban: second.service, agents: { get: () => undefined }, delivery: due,
    })).resolves.toBe(false);
    expect(followup).not.toHaveBeenCalled();
    const after = await second.service.snapshot();
    expect(after.events.some(event => event.kind === 'task/commented'
      && String(event.payload['body']).startsWith(VERIFICATION_DELIVERY_MARKER))).toBe(false);
  });

  it('does not treat a card without an active attempt as pending delivery', async () => {
    const { f } = await deliveryFixture();
    const state = await f.service.snapshot();
    const task = { ...state.tasks.get(f.d.id)!, status: 'done' as const };
    expect(verificationDeliveryDue(state, task)).toBeNull();
  });
});
