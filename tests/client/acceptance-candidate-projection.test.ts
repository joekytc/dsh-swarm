import { describe, expect, it } from 'vitest';
import { deriveWorkflowBoard } from '../../client/workflow-model.js';
import type { BoardState } from '../../src/domain/types.js';
import { acceptanceCandidateFixture } from '../helpers/acceptance-candidate-fixture.js';

function acceptanceView(state: BoardState) {
  return deriveWorkflowBoard(state, { selectedTaskId: null, now: 100 })
    .find(view => view.chain.id === 'acceptance-chain')!.acceptance!;
}

describe('acceptance candidate projection', () => {
  it.each([
    { round: 2, candidateDigest: 'candidate-one' },
    { round: 2, candidateDigest: 'candidate-two' },
  ])('keeps the old draft but does not apply it to %o', async (next) => {
    const { chainId, service } = await acceptanceCandidateFixture(next);
    const state = service.snapshotSync();

    expect(state.acceptances?.drafts.get(chainId)).toMatchObject({
      round: 1, candidateDigest: 'candidate-one',
      results: [{ ref: 'S-1', status: 'passed' }],
    });
    expect(acceptanceView(state).scenarios[0]?.status).toBe('pending');
  });

  it('restores the current candidate draft', async () => {
    const { service } = await acceptanceCandidateFixture();
    expect(acceptanceView(service.snapshotSync()).scenarios[0]?.status).toBe('passed');
  });

  it.each([
    { chainId: 'acceptance-chain', round: 1, candidateDigest: 'candidate-two' },
    { chainId: 'acceptance-chain', round: 2, candidateDigest: 'candidate-one' },
    { chainId: 'other-chain', round: 2, candidateDigest: 'candidate-two' },
  ])('ignores a stale acceptance while retaining the current draft: %o', async (accepted) => {
    const { chainId, service } = await acceptanceCandidateFixture({
      round: 2, candidateDigest: 'candidate-two',
    });
    await service.saveAcceptanceDraft({
      chainId, round: 2, candidateDigest: 'candidate-two', notes: ['Current draft'],
      results: [{ ref: 'S-1', status: 'passed', detail: '', evidenceRefs: [], updatedAt: 7 }],
    }, 'human');
    const state = service.snapshotSync();
    state.acceptances!.acceptances.set(chainId, {
      ...accepted,
      results: [{ ref: 'S-1', status: 'failed', detail: '', evidenceRefs: [], updatedAt: 4 }],
      acceptedBy: 'fixture', acceptedAt: 4,
    });

    const view = acceptanceView(state);
    expect(view.accepted).toBeNull();
    expect(view.scenarios[0]?.status).toBe('passed');
  });

  it('retains the accepted results for the current candidate', async () => {
    const { chainId, service } = await acceptanceCandidateFixture();
    const state = service.snapshotSync();
    state.acceptances!.acceptances.set(chainId, {
      chainId, round: 1, candidateDigest: 'candidate-one',
      results: [{ ref: 'S-1', status: 'passed', detail: '', evidenceRefs: [], updatedAt: 4 }],
      acceptedBy: 'fixture', acceptedAt: 5,
    });

    const view = acceptanceView(state);
    expect(view.accepted).toMatchObject({ round: 1, candidateDigest: 'candidate-one' });
    expect(view.scenarios[0]?.status).toBe('passed');
  });
});
