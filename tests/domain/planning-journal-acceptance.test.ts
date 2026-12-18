import { describe, expect, it } from 'vitest';
import { projectV2AcceptanceJournal, type PlanningJournalEvent } from '../../src/domain/planning-journal.js';
import { v2AcceptanceRequestId, type V2AcceptanceRequestBinding } from '../../src/domain/execution-contract-version.js';

function acceptanceRequestedEvent(binding: V2AcceptanceRequestBinding): PlanningJournalEvent {
  return {
    seq: 0, chainId: null, taskId: null, author: 'system', at: 1,
    kind: 'planning/acceptance-requested',
    payload: { requestId: v2AcceptanceRequestId(binding), binding },
  };
}

function binding(workspaceDir: string): V2AcceptanceRequestBinding {
  return {
    sessionId: 'session-a',
    repoDir: '/ws/repo',
    workspaceDir,
    checklistIdentity: { ref: 'checklists/test.json', digest: 'd'.repeat(64) },
    requestText: 'confirm the controlled chain',
    policyRef: { id: 'policy', revision: 1, digest: 'a'.repeat(64) },
    policyDigest: 'a'.repeat(64),
    approvalDigest: 'b'.repeat(64),
    artifactIdentity: 'c'.repeat(64),
  };
}

describe('planning journal v2 acceptance binding containment', () => {
  it('accepts a repo dir inside the bound workspace', () => {
    const records = projectV2AcceptanceJournal([acceptanceRequestedEvent(binding('/ws'))]);
    expect([...records.values()]).toHaveLength(1);
    expect([...records.values()][0]!.binding.workspaceDir).toBe('/ws');
  });

  it('accepts the equal dir so a single-repo binding stays valid', () => {
    const records = projectV2AcceptanceJournal([acceptanceRequestedEvent(binding('/ws/repo'))]);
    expect([...records.values()]).toHaveLength(1);
  });

  it('rejects an unrelated workspace dir as corrupt', () => {
    expect(() => projectV2AcceptanceJournal([acceptanceRequestedEvent(binding('/elsewhere'))]))
      .toThrow(/v2-acceptance-journal-corrupt/);
  });
});
