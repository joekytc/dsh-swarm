import { describe, expect, it } from 'vitest';
import { canonicalDigest, type ApprovalContext, type ApprovalReceipt, type OperationResult, type RecoveryCheckpoint, type TechnicalRecoveryRecord } from '../../src/domain/execution-contract.js';
import { recoveryFixture } from '../helpers/contract-recovery-fixture.js';

const malformedCheckpoints: Array<[string, (checkpoint: RecoveryCheckpoint) => RecoveryCheckpoint | null]> = [
  ['missing', () => null],
  ['requestId', checkpoint => ({ ...checkpoint, requestId: 'revision:other' })],
  ['taskId', checkpoint => ({ ...checkpoint, taskId: 'task-other' })],
  ['candidateRef id', checkpoint => ({ ...checkpoint, candidateRef: { ...checkpoint.candidateRef, id: 'candidate-other' } })],
  ['candidateRef revision', checkpoint => ({ ...checkpoint, candidateRef: { ...checkpoint.candidateRef, revision: checkpoint.candidateRef.revision + 1 } })],
  ['candidateRef digest', checkpoint => ({ ...checkpoint, candidateRef: { ...checkpoint.candidateRef, digest: 'a'.repeat(64) } })],
  ['unexpected field', checkpoint => ({ ...checkpoint, command: 'run arbitrary command' })],
];

async function createRecovery(fixture: ReturnType<typeof recoveryFixture>) {
  const { createContractRecovery } = await import('../../src/services/contract-recovery.js');
  return createContractRecovery(fixture.ports);
}

function expectOk<T>(result: OperationResult<T>): T {
  if (!result.ok) throw new Error(`Expected operation to succeed: ${result.code}`);
  return result.value;
}

function amended(receipt: ApprovalReceipt, patch: Partial<ApprovalReceipt>): ApprovalReceipt {
  return { ...receipt, ...patch };
}

function amendmentContext(
  receipt: ApprovalReceipt,
  patch: Partial<Extract<ApprovalContext, { kind: 'amendment' }>>,
): ApprovalReceipt {
  if (receipt.context.kind !== 'amendment') throw new Error('Expected an amendment receipt');
  return { ...receipt, context: { ...receipt.context, ...patch } };
}

describe('ContractRecovery core', () => {
  it('moves the bound D task to blocked with a requested checkpoint', async () => {
    const f = recoveryFixture();
    const recovery = await createRecovery(f);

    const result = await recovery.requestFromD(f.candidate);

    expectOk<RecoveryCheckpoint>(result);
    expect(f.state.taskStatus).toBe('blocked');
    expect(f.state.checkpoints.get('revision:candidate-revision-1')?.step).toBe('requested');
    expect(f.state.requests.get(f.candidate.id)?.codeDigest).toBe(f.codeDigest);
  });

  it.each([
    ['reviewer role', { chainId: 'chain-recovery', taskId: 'task-d-recovery', role: 'dt' as const }],
    ['different task', { chainId: 'chain-recovery', taskId: 'task-other', role: 'd' as const }],
    ['different chain', { chainId: 'chain-other', taskId: 'task-d-recovery', role: 'd' as const }],
  ])('does not let a caller with the wrong %s request a revision', async (_name, caller) => {
    const f = recoveryFixture();
    f.setCaller(caller);
    const recovery = await createRecovery(f);

    const result = await recovery.requestFromD(f.candidate);

    expect(result.ok).toBe(false);
    expect(f.state.taskStatus).toBe('running');
    expect(f.history).toHaveLength(0);
  });

  it('makes same-candidate request retries idempotent and rejects changed contents', async () => {
    const f = recoveryFixture();
    const recovery = await createRecovery(f);
    const first = await recovery.requestFromD(f.candidate);
    const retry = await recovery.requestFromD(f.candidate);
    const changed = await recovery.requestFromD({ ...f.candidate, codeDigest: 'f'.repeat(64) });

    expectOk<RecoveryCheckpoint>(first);
    expectOk<RecoveryCheckpoint>(retry);
    expect(changed.ok).toBe(false);
    expect(f.history.filter(value => value.kind === 'request')).toHaveLength(1);
  });

  it.each(malformedCheckpoints)('requestFromD fails closed on a %s checkpoint without writing', async (_name, corrupt) => {
    const f = recoveryFixture();
    const recovery = await createRecovery(f);
    await recovery.requestFromD(f.candidate);
    const checkpoint = f.state.checkpoints.get('revision:candidate-revision-1');
    if (!checkpoint) throw new Error('Expected requested checkpoint before corruption');
    f.setCheckpoint(f.candidate.id, corrupt(checkpoint));

    const result = await recovery.requestFromD(f.candidate);

    expect(result.ok).toBe(false);
    expect(f.history).toHaveLength(1);
    expect(f.state.taskStatus).toBe('blocked');
    expect(f.state.consumedApprovals.size).toBe(0);
    expect(f.activationCalls).toBe(0);
  });

  it.each(malformedCheckpoints)('approveAndResume fails closed on a %s checkpoint without approval or activation', async (_name, corrupt) => {
    const f = recoveryFixture();
    const recovery = await createRecovery(f);
    await recovery.requestFromD(f.candidate);
    const checkpoint = f.state.checkpoints.get('revision:candidate-revision-1');
    if (!checkpoint) throw new Error('Expected requested checkpoint before corruption');
    f.setCheckpoint(f.candidate.id, corrupt(checkpoint));

    const result = await recovery.approveAndResume(f.candidate.id, f.approval);

    expect(result.ok).toBe(false);
    expect(f.history).toHaveLength(1);
    expect(f.state.taskStatus).toBe('blocked');
    expect(f.state.consumedApprovals.size).toBe(0);
    expect(f.activationCalls).toBe(0);
  });

  it('rejects approval if the stored candidate contents change under the same ID', async () => {
    const f = recoveryFixture();
    const recovery = await createRecovery(f);
    await recovery.requestFromD(f.candidate);
    f.setCandidate({ ...f.candidate, artifact: { ...f.candidate.artifact, sha256: 'a'.repeat(64) } });

    const result = await recovery.approveAndResume(f.candidate.id, f.approval);

    expect(result.ok).toBe(false);
    expect(f.state.taskStatus).toBe('blocked');
    expect(f.state.checkpoints.get('revision:candidate-revision-1')?.step).toBe('requested');
    expect(f.state.consumedApprovals.size).toBe(0);
  });

  it('rejects a revision candidate carrying an arbitrary command field', async () => {
    const f = recoveryFixture();
    const recovery = await createRecovery(f);
    const unsafeCandidate = { ...f.candidate, command: 'rm -rf /' };

    const result = await recovery.requestFromD(unsafeCandidate);

    expect(result.ok).toBe(false);
    expect(f.state.taskStatus).toBe('running');
    expect(f.history).toHaveLength(0);
  });

  it('keeps D blocked when approval is rejected or unavailable', async () => {
    const f = recoveryFixture();
    const recovery = await createRecovery(f);
    await recovery.requestFromD(f.candidate);

    const result = await recovery.approveAndResume(f.candidate.id, null);

    expect(result.ok).toBe(false);
    expect(f.state.taskStatus).toBe('blocked');
    expect(f.state.checkpoints.get('revision:candidate-revision-1')?.step).toBe('requested');
    expect(f.activationCalls).toBe(0);
  });

  it('keeps D blocked when the approval call is cancelled', async () => {
    const f = recoveryFixture();
    const recovery = await createRecovery(f);
    await recovery.requestFromD(f.candidate);
    const controller = new AbortController();
    controller.abort();

    const result = await recovery.approveAndResume(f.candidate.id, f.approval, controller.signal);

    expect(result.ok).toBe(false);
    expect(f.state.taskStatus).toBe('blocked');
    expect(f.state.checkpoints.get('revision:candidate-revision-1')?.step).toBe('requested');
    expect(f.state.consumedApprovals.size).toBe(0);
    expect(f.activationCalls).toBe(0);
  });

  it.each([
    ['candidate digest', (f: ReturnType<typeof recoveryFixture>) => amended(f.approval, { candidateDigest: 'a'.repeat(64) })],
    ['chain', (f: ReturnType<typeof recoveryFixture>) => amendmentContext(f.approval, { chainId: 'other-chain' })],
    ['task', (f: ReturnType<typeof recoveryFixture>) => amendmentContext(f.approval, { taskId: 'other-task' })],
    ['policy', (f: ReturnType<typeof recoveryFixture>) => amendmentContext(f.approval, { policyRef: { ...f.policyRef, id: 'other-policy' } })],
    ['plan', (f: ReturnType<typeof recoveryFixture>) => amendmentContext(f.approval, { planRef: { ...f.planRef, id: 'other-plan' } })],
    ['code digest', (f: ReturnType<typeof recoveryFixture>) => amendmentContext(f.approval, { codeDigest: 'b'.repeat(64) })],
  ])('rejects an approval whose %s does not match the requested candidate', async (_name, makeReceipt) => {
    const f = recoveryFixture();
    const recovery = await createRecovery(f);
    await recovery.requestFromD(f.candidate);

    const result = await recovery.approveAndResume(f.candidate.id, makeReceipt(f));

    expect(result.ok).toBe(false);
    expect(f.state.taskStatus).toBe('blocked');
    expect(f.state.consumedApprovals.size).toBe(0);
    expect(f.activationCalls).toBe(0);
  });

  it('persists approval, rebind, ready, and actual activation in order without changing D test budget', async () => {
    const f = recoveryFixture();
    let activeAtApproval: unknown = null;
    f.setAfterMutation(mutation => {
      if (mutation.kind === 'approval') activeAtApproval = f.state.active;
    });
    const recovery = await createRecovery(f);
    await recovery.requestFromD(f.candidate);

    const result = await recovery.approveAndResume(f.candidate.id, f.approval);

    const checkpoint = expectOk<RecoveryCheckpoint>(result);
    expect(checkpoint.step).toBe('activated');
    expect(f.history.map(value => value.kind)).toEqual(['request', 'approval', 'rebound', 'ready', 'activated']);
    expect(activeAtApproval).toEqual({ policyRef: f.nextPolicyRef, planRef: f.nextPlanRef });
    expect(f.state.taskStatus).toBe('running');
    expect(f.state.active).toEqual({ policyRef: f.nextPolicyRef, planRef: f.nextPlanRef });
    expect(f.state.consumedApprovals.has(f.approval.id)).toBe(true);
    expect(f.state.budgetCount).toBe(2);
    expect(f.activationCalls).toBe(1);
    expect(f.activationRequests).toEqual([{
      requestId: 'revision:candidate-revision-1', chainId: f.chainId, taskId: f.taskId,
      candidateRef: f.candidate.ref, policyRef: f.nextPolicyRef, planRef: f.nextPlanRef,
    }]);
  });

  it('records activation failure without setting task status to running', async () => {
    const f = recoveryFixture();
    f.setActivation({ claimed: false, errorRef: 'activation-error:1' });
    const recovery = await createRecovery(f);
    await recovery.requestFromD(f.candidate);

    const result = await recovery.approveAndResume(f.candidate.id, f.approval);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Activation failure must not be reported as completion');
    expect(result.code).toBe('activation-failed');
    const checkpoint = f.state.checkpoints.get('revision:candidate-revision-1');
    if (!checkpoint) throw new Error('Expected a durable activation-failed checkpoint');
    expect(checkpoint.step).toBe('activation-failed');
    expect(checkpoint.errorRef).toBe('activation-error:1');
    expect(f.state.taskStatus).toBe('ready');
    expect(f.state.taskStatus).not.toBe('running');
  });

  it('keeps the approved task ready when dispatcher activation is pending', async () => {
    const f = recoveryFixture();
    f.setActivation({ claimed: false, pending: true, errorRef: 'activation-not-observed' });
    const recovery = await createRecovery(f);
    await recovery.requestFromD(f.candidate);

    const result = await recovery.approveAndResume(f.candidate.id, f.approval);

    expect(result).toMatchObject({ ok: false, code: 'activation-pending' });
    expect(f.state.checkpoints.get('revision:candidate-revision-1')?.step).toBe('ready');
    expect(f.state.taskStatus).toBe('ready');
    expect(f.state.approvals.get(f.approval.id)).toEqual(f.approval);
    expect(f.state.consumedApprovals.get(f.approval.id)).toBe(canonicalDigest(f.approval));
  });

  it('rejects approval when code changes after the D request', async () => {
    const f = recoveryFixture();
    const recovery = await createRecovery(f);
    await recovery.requestFromD(f.candidate);
    f.setCodeDigest('c'.repeat(64));

    const result = await recovery.approveAndResume(f.candidate.id, f.approval);

    expect(result.ok).toBe(false);
    expect(f.state.taskStatus).toBe('blocked');
    expect(f.state.checkpoints.get('revision:candidate-revision-1')?.step).toBe('requested');
    expect(f.state.consumedApprovals.size).toBe(0);
  });

  it('rejects approval when current policy or plan context changes', async () => {
    for (const context of ['policy', 'plan'] as const) {
      const f = recoveryFixture();
      const recovery = await createRecovery(f);
      await recovery.requestFromD(f.candidate);
      f.setActive({
        policyRef: context === 'policy' ? { ...f.policyRef, id: 'policy-drift' } : f.policyRef,
        planRef: context === 'plan' ? { ...f.planRef, id: 'plan-drift' } : f.planRef,
      });

      const result = await recovery.approveAndResume(f.candidate.id, f.approval);

      expect(result.ok).toBe(false);
      expect(f.state.taskStatus).toBe('blocked');
      expect(f.state.consumedApprovals.size).toBe(0);
    }
  });

  it.each(['code', 'policy', 'plan'] as const)('rejects a change to %s after approval is persisted', async changedField => {
    const f = recoveryFixture();
    f.setAfterMutation(mutation => {
      if (mutation.kind !== 'approval') return;
      if (changedField === 'code') f.setCodeDigest('d'.repeat(64));
      else if (changedField === 'policy') f.setActive({ policyRef: { ...f.policyRef, id: 'policy-after-approval' }, planRef: f.planRef });
      else f.setActive({ policyRef: f.policyRef, planRef: { ...f.planRef, id: 'plan-after-approval' } });
    });
    const recovery = await createRecovery(f);
    await recovery.requestFromD(f.candidate);

    const result = await recovery.approveAndResume(f.candidate.id, f.approval);

    expect(result.ok).toBe(false);
    expect(f.state.taskStatus).toBe('blocked');
    expect(f.state.checkpoints.get('revision:candidate-revision-1')?.step).toBe('approved');
    expect(f.state.consumedApprovals.has(f.approval.id)).toBe(true);
    expect(f.activationCalls).toBe(0);
  });

  it('rejects a different receipt when retrying an already applied approval', async () => {
    const f = recoveryFixture();
    const recovery = await createRecovery(f);
    await recovery.requestFromD(f.candidate);
    await recovery.approveAndResume(f.candidate.id, f.approval);

    const differentReceipt = amended(f.approval, { id: 'different-approval' });
    const result = await recovery.approveAndResume(f.candidate.id, differentReceipt);

    expect(result.ok).toBe(false);
    expect(f.state.taskStatus).toBe('running');
    expect(f.history.filter(value => value.kind === 'approval')).toHaveLength(1);
    expect(f.activationCalls).toBe(1);
  });

  it('does not reapply an approval or activate twice on requestId retry', async () => {
    const f = recoveryFixture();
    const recovery = await createRecovery(f);
    await recovery.requestFromD(f.candidate);
    const first = await recovery.approveAndResume(f.candidate.id, f.approval);
    const retry = await recovery.approveAndResume(f.candidate.id, f.approval);

    expectOk<RecoveryCheckpoint>(first);
    expectOk<RecoveryCheckpoint>(retry);
    expect(f.history.filter(value => value.kind === 'approval')).toHaveLength(1);
    expect(f.history.filter(value => value.kind === 'activated')).toHaveLength(1);
    expect(f.activationCalls).toBe(1);
  });

  it.each([
    ['approved', 'approval', ['rebound', 'ready', 'activated']],
    ['rebound', 'rebound', ['ready', 'activated']],
    ['ready', 'ready', ['activated']],
  ] as const)('restarts from the persisted %s checkpoint and performs only remaining steps', async (step, interruptAt, remaining) => {
    const f = recoveryFixture();
    const firstService = await createRecovery(f);
    await firstService.requestFromD(f.candidate);
    f.setAfterMutation(mutation => {
      if (mutation.kind === interruptAt) throw new Error(`interrupt-after-${step}`);
    });

    const interrupted = await firstService.approveAndResume(f.candidate.id, f.approval);
    expect(interrupted.ok).toBe(false);
    expect(f.state.checkpoints.get('revision:candidate-revision-1')?.step).toBe(step);
    const historySizeAtInterruption = f.history.length;
    f.setAfterMutation(null);

    const restartedService = await createRecovery(f);
    const resumed = await restartedService.approveAndResume(f.candidate.id, null);

    expectOk<RecoveryCheckpoint>(resumed);
    expect(f.history.slice(historySizeAtInterruption).map(value => value.kind)).toEqual(remaining);
    expect(f.history.filter(value => value.kind === 'approval')).toHaveLength(1);
    expect(f.state.consumedApprovals.size).toBe(1);
    expect(f.state.active).toEqual({ policyRef: f.nextPolicyRef, planRef: f.nextPlanRef });
    expect(f.state.requests.get(f.candidate.id)?.taskId).toBe(f.taskId);
    expect(f.state.checkpoints.get('revision:candidate-revision-1')?.taskId).toBe(f.taskId);
    expect(f.state.taskStatus).toBe('running');
    expect(f.activationEffects).toBe(1);
  });

  it('reads actual claim state after activation succeeds but checkpoint persistence fails', async () => {
    const f = recoveryFixture();
    const firstService = await createRecovery(f);
    await firstService.requestFromD(f.candidate);
    f.failNextActivationCheckpoint();

    const interrupted = await firstService.approveAndResume(f.candidate.id, f.approval);

    expect(interrupted.ok).toBe(false);
    if (interrupted.ok) throw new Error('The missing activated checkpoint must be reported');
    expect(interrupted.code).toBe('activation-checkpoint-conflict');
    expect(f.state.checkpoints.get('revision:candidate-revision-1')?.step).toBe('ready');
    expect(f.state.taskStatus).toBe('ready');
    expect(f.activationCalls).toBe(1);
    expect(f.activationEffects).toBe(1);

    const restartedService = await createRecovery(f);
    const resumed = await restartedService.approveAndResume(f.candidate.id, null);

    expectOk<RecoveryCheckpoint>(resumed);
    expect(f.state.checkpoints.get('revision:candidate-revision-1')?.step).toBe('activated');
    expect(f.state.taskStatus).toBe('running');
    expect(f.activationStatusReads).toBe(3);
    expect(f.activationCalls).toBe(1);
    expect(f.activationEffects).toBe(1);
  });

  it.each([
    ['unknown', { kind: 'unknown' as const, evidenceRef: 'status-unavailable' }],
    ['mismatched task', { kind: 'claimed' as const, activation: {
      requestId: 'revision:candidate-revision-1', chainId: 'chain-recovery', taskId: 'task-other',
      candidateRef: { id: 'candidate-revision-1', revision: 1, digest: '0'.repeat(64) },
      policyRef: { id: 'policy-active', revision: 1, digest: '0'.repeat(64) },
      planRef: { id: 'plan-active', revision: 2, digest: '0'.repeat(64) },
    } }],
  ])('does not activate from a ready checkpoint when activation status is %s', async (_name, observation) => {
    const f = recoveryFixture();
    const firstService = await createRecovery(f);
    await firstService.requestFromD(f.candidate);
    f.setAfterMutation(mutation => {
      if (mutation.kind === 'ready') throw new Error('interrupt-after-ready');
    });
    await firstService.approveAndResume(f.candidate.id, f.approval);
    f.setAfterMutation(null);
    f.setActivationStatus(observation);
    const historySize = f.history.length;

    const restartedService = await createRecovery(f);
    const result = await restartedService.approveAndResume(f.candidate.id, null);

    expect(result.ok).toBe(false);
    expect(f.history).toHaveLength(historySize);
    expect(f.state.checkpoints.get('revision:candidate-revision-1')?.step).toBe('ready');
    expect(f.state.taskStatus).toBe('ready');
    expect(f.activationCalls).toBe(0);
    expect(f.activationEffects).toBe(0);
  });

  it('does not retry an activation-failed checkpoint after restarting the service', async () => {
    const f = recoveryFixture();
    f.setActivation({ claimed: false, errorRef: 'activation-error:1' });
    const firstService = await createRecovery(f);
    await firstService.requestFromD(f.candidate);
    const failed = await firstService.approveAndResume(f.candidate.id, f.approval);
    expect(failed.ok).toBe(false);
    const historySize = f.history.length;

    const restartedService = await createRecovery(f);
    const retry = await restartedService.approveAndResume(f.candidate.id, null);

    expect(retry.ok).toBe(false);
    if (retry.ok) throw new Error('An activation-failed checkpoint is terminal in this recovery operation');
    expect(retry.code).toBe('activation-failed');
    expect(f.history).toHaveLength(historySize);
    expect(f.state.checkpoints.get('revision:candidate-revision-1')?.step).toBe('activation-failed');
    expect(f.state.taskStatus).toBe('ready');
    expect(f.activationCalls).toBe(1);
    expect(f.state.taskStatus).not.toBe('running');
  });

  it('keeps technical recovery attempts tied to the same root and only advances with new evidence', async () => {
    const f = recoveryFixture();
    const recovery = await createRecovery(f);
    const first: TechnicalRecoveryRecord = {
      rootId: 'technical-root:run-1', taskId: f.taskId, operation: 'execution',
      attempt: 1, limit: 3, progressDigest: 'e'.repeat(64), state: 'pending',
      basisRefs: ['error:run-1'], lastErrorRef: 'artifact:error-1',
    };

    const recorded = await recovery.recordTechnicalFailure(first);
    const retry = await recovery.recordTechnicalFailure(first);
    const resetWithoutProgress = await recovery.recordTechnicalFailure({
      ...first, attempt: 2, lastErrorRef: 'artifact:error-2',
      basisRefs: [...first.basisRefs, 'error:run-2'],
    });
    const progressed = await recovery.recordTechnicalFailure({
      ...first, attempt: 2, progressDigest: 'f'.repeat(64),
      basisRefs: [...first.basisRefs, 'progress:run-2'], lastErrorRef: 'artifact:error-2',
    });

    expect(recorded.ok).toBe(true);
    expect(retry.ok).toBe(true);
    expect(resetWithoutProgress.ok).toBe(false);
    expect(progressed.ok).toBe(true);
    expect(f.state.technicalRecoveries.get(first.rootId)?.attempt).toBe(2);
    expect(f.state.technicalRecoveries.get(first.rootId)?.basisRefs).toEqual(['error:run-1', 'progress:run-2']);
    expect(f.technicalHistory.map(value => value.rootId)).toEqual([first.rootId, first.rootId]);
  });
});
