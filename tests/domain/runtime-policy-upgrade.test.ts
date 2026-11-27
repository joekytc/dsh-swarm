import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { approvedPolicyAdmission } from '../helpers/v2-admission-fixture.js';

const dirs: string[] = [];

async function adoptedChain(maxCallsPerToolPerRound = 10) {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-policy-upgrade-'));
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
    title: 'policy upgrade', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
    executionContractVersion: 2, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
    runtimePolicySnapshot: { ...DEFAULT_RUNTIME_POLICY, maxCallsPerToolPerRound },
  }, 'human');
  const spec = await service.createSpecCard(chain.id, {
    problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
  }, 'human');
  await service.approveSpecCard(spec.id, 'human');
  const task = await service.createTask({ chainId: chain.id, title: 'V', assignee: 'v', mode: 'kb' }, 'v');
  return {
    service, chain, task,
    target: { kind: 'task' as const, chainId: chain.id, taskId: task.id },
  };
}

afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('runtime policy upgrade', () => {
  it('appends a human policy upgrade and opens the next round at fifty', async () => {
    const f = await adoptedChain(10);
    const adopted = (await f.service.snapshot()).runtime.adoptedChains.get(f.chain.id)!;
    const next = { ...adopted, maxCallsPerToolPerRound: 50 };
    const stored = await f.service.upgradeRuntimePolicy({
      chainId: f.chain.id,
      requestId: 'upgrade-1',
      expectedPolicyDigest: canonicalDigest(adopted),
      reason: 'raise the frozen legacy budget to the reviewed closeout policy',
      policySnapshot: next,
    }, 'human');
    expect(stored.maxCallsPerToolPerRound).toBe(50);
    const round = await f.service.openRuntimeRound(f.target);
    expect(round.policySnapshot.maxCallsPerToolPerRound).toBe(50);
    const events = (await f.service.snapshot()).events.filter(event => event.kind === 'runtime/policy-upgraded');
    expect(events).toHaveLength(1);
    expect(events[0]?.author).toBe('human');
    expect(events[0]?.payload['previousPolicySnapshot']).toMatchObject({ maxCallsPerToolPerRound: 10 });
  });

  it('leaves an already opened round on its historical policy', async () => {
    const f = await adoptedChain(10);
    const round = await f.service.openRuntimeRound(f.target);
    const adopted = (await f.service.snapshot()).runtime.adoptedChains.get(f.chain.id)!;
    await f.service.upgradeRuntimePolicy({
      chainId: f.chain.id,
      requestId: 'upgrade-2',
      expectedPolicyDigest: canonicalDigest(adopted),
      reason: 'upgrade while the settled initial round keeps its snapshot',
      policySnapshot: { ...adopted, maxCallsPerToolPerRound: 50 },
    }, 'human');
    const state = await f.service.snapshot();
    expect(state.runtime.rounds.get(round.id)?.policySnapshot.maxCallsPerToolPerRound).toBe(10);
    expect(state.runtime.adoptedChains.get(f.chain.id)?.maxCallsPerToolPerRound).toBe(50);
  });

  it('refuses a busy chain, a stale digest, a non-human caller and a no-op upgrade', async () => {
    const f = await adoptedChain(10);
    const round = await f.service.openRuntimeRound(f.target);
    await f.service.reserveRuntimeAttempt(f.target, round.id);
    const adopted = (await f.service.snapshot()).runtime.adoptedChains.get(f.chain.id)!;
    await expect(f.service.upgradeRuntimePolicy({
      chainId: f.chain.id,
      requestId: 'busy',
      expectedPolicyDigest: canonicalDigest(adopted),
      reason: 'must not change while reserved',
      policySnapshot: { ...adopted, maxCallsPerToolPerRound: 50 },
    }, 'human')).rejects.toThrow(/quiet chain/);
    await expect(f.service.upgradeRuntimePolicy({
      chainId: f.chain.id,
      requestId: 'stale',
      expectedPolicyDigest: '0'.repeat(64),
      reason: 'stale digest',
      policySnapshot: { ...adopted, maxCallsPerToolPerRound: 50 },
    }, 'human')).rejects.toThrow(/expectedPolicyDigest/);
    await expect(f.service.upgradeRuntimePolicy({
      chainId: f.chain.id,
      requestId: 'role',
      expectedPolicyDigest: canonicalDigest(adopted),
      reason: 'role caller',
      policySnapshot: { ...adopted, maxCallsPerToolPerRound: 50 },
    }, 'v')).rejects.toThrow(/human-only/);

    const g = await adoptedChain(10);
    const current = (await g.service.snapshot()).runtime.adoptedChains.get(g.chain.id)!;
    await expect(g.service.upgradeRuntimePolicy({
      chainId: g.chain.id,
      requestId: 'noop',
      expectedPolicyDigest: canonicalDigest(current),
      reason: 'no change',
      policySnapshot: current,
    }, 'human')).rejects.toThrow(/does not change/);
  });

  it('requires the exact current interruption and allows only the reviewed fifty policy once', async () => {
    const f = await adoptedChain(10);
    const round = await f.service.openRuntimeRound(f.target);
    const identity = await f.service.reserveRuntimeAttempt(f.target, round.id);
    await f.service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const interruptionId = 'policy-upgrade-interruption';
    await f.service.interruptRuntime(identity, {
      id: interruptionId, identity, target: identity.target, code: 'host-interrupted',
      category: 'environment-unavailable', source: 'host', confidence: 'verified',
      detail: 'stopped before the audited policy upgrade', evidenceRefs: [],
    });
    const adopted = (await f.service.snapshot()).runtime.adoptedChains.get(f.chain.id)!;
    const next = { ...adopted, maxCallsPerToolPerRound: 50 };
    await expect(f.service.upgradeRuntimePolicy({
      chainId: f.chain.id, requestId: 'unbound-interruption',
      expectedPolicyDigest: canonicalDigest(adopted), reason: 'no interruption binding',
      policySnapshot: next,
    }, 'human')).rejects.toThrow(/exact current interruptionId/);
    await expect(f.service.upgradeRuntimePolicy({
      chainId: f.chain.id, requestId: 'wrong-budget',
      expectedPolicyDigest: canonicalDigest(adopted), expectedInterruptionId: interruptionId,
      reason: 'arbitrary budget', policySnapshot: { ...adopted, maxCallsPerToolPerRound: 999 },
    }, 'human')).rejects.toThrow(/may only raise maxCallsPerToolPerRound to 50/);
    const stored = await f.service.upgradeRuntimePolicy({
      chainId: f.chain.id, requestId: 'bound-interruption',
      expectedPolicyDigest: canonicalDigest(adopted), expectedInterruptionId: interruptionId,
      reason: 'reviewed fifty budget with the exact interruption bound', policySnapshot: next,
    }, 'human');
    expect(stored.maxCallsPerToolPerRound).toBe(50);
    const upgraded = (await f.service.snapshot()).runtime.adoptedChains.get(f.chain.id)!;
    await expect(f.service.upgradeRuntimePolicy({
      chainId: f.chain.id, requestId: 'second-upgrade',
      expectedPolicyDigest: canonicalDigest(upgraded), reason: 'not allowed twice',
      policySnapshot: upgraded,
    }, 'human')).rejects.toThrow(/allowed once per chain/);
  });
});
