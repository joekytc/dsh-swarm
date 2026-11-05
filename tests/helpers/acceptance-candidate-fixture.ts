import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import type { AcceptanceCandidate } from '../../src/domain/human-acceptance.js';

export async function acceptanceCandidateFixture(next?: {
  round: number;
  candidateDigest: string;
}) {
  const chainId = 'acceptance-chain';
  const directory = mkdtempSync(join(tmpdir(), 'acceptance-candidate-'));
  const store = new FileEventStore(directory);
  const candidate: AcceptanceCandidate = {
    chainId,
    round: 1,
    candidateDigest: 'candidate-one',
    finalDTaskId: 'delivery-one',
    dtReviewTaskId: 'review-one',
    contractRefs: ['plan-one'],
    scenarios: [
      { ref: 'S-1', expected: 'The panel opens', operation: 'Open the panel', mandatory: true },
    ],
  };
  await store.append({
    chainId, taskId: null, kind: 'chain/created', author: 'system', at: 1,
    payload: {
      id: chainId, title: 'Acceptance fixture', status: 'planning',
      rootTaskId: null, specCardId: null, ownerSessionId: 'owner',
      workspaceDir: null, executionContractVersion: 2, createdAt: 1,
    },
  });
  await store.append({
    chainId, taskId: null, kind: 'chain/executing', author: 'system', at: 2, payload: {},
  });
  await store.append({
    chainId, taskId: null, kind: 'acceptance/requested', author: 'system', at: 3,
    payload: { candidate },
  });
  const service = new KanbanService(store);
  await service.saveAcceptanceDraft({
    chainId, round: candidate.round, candidateDigest: candidate.candidateDigest,
    notes: ['Original candidate draft'],
    results: [{ ref: 'S-1', status: 'passed', detail: '', evidenceRefs: [], updatedAt: 4 }],
  }, 'human');

  if (next) {
    // A synthetic issue-batch event moves the fixture into the next round.
    await store.append({
      chainId, taskId: null, kind: 'acceptance/submitted', author: 'human', at: 5,
      payload: {
        batch: {
          batchId: 'batch-one', chainId, round: candidate.round,
          candidateDigest: candidate.candidateDigest,
          issues: [{ ref: 'S-1', detail: 'Requires another review' }],
          reworkTaskId: 'delivery-two', reReviewTaskId: 'review-two',
          submittedBy: 'human', submittedAt: 5,
        },
      },
    });
    await store.append({
      chainId, taskId: null, kind: 'acceptance/requested', author: 'system', at: 6,
      payload: {
        candidate: { ...candidate, ...next, finalDTaskId: 'delivery-two', dtReviewTaskId: 'review-two' },
      },
    });
  }

  return {
    chainId,
    directory,
    service: new KanbanService(new FileEventStore(directory)),
  };
}
