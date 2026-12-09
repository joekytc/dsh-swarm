import { describe, expect, it } from 'vitest';
import {
  contractW3PublicationBlockers,
  contractW3StructuralBlockers,
  isV2W3Task,
  W3_ARTIFACT_UNREADABLE_BLOCKER,
} from '../../src/domain/review-target.js';
import { ChainAuditor, contractPublicationAuditEvidence } from '../../src/dispatcher/chain-auditor.js';
import type { KanbanService } from '../../src/domain/kanban-service.js';
import { emptyRuntimeIndex } from '../../src/domain/runtime-execution.js';
import type { BoardState, Task } from '../../src/domain/types.js';

const CHAIN_ID = 'ch_w3_verdict';

function task(id: string, parents: string[] = []): Task {
  return {
    id, chainId: CHAIN_ID, title: id, body: '', assignee: 'w', status: 'ready', mode: 'kb', priority: 1,
    parents, children: [], createdBy: 'v', attempts: 0, heartbeats: [], sessionId: `kbn-${id}`,
    reworkOfTaskId: null, resumeSessionId: null, reviewAttempt: 0, reviewStatus: 'not-required',
  };
}

function policyRef() {
  return { id: 'policy-current', revision: 1, digest: 'a'.repeat(64) };
}

function planRef() {
  return { id: 'plan-current', revision: 1, digest: 'b'.repeat(64) };
}

/**
 * A V2 chain whose W3 has one accepted DT review over the final D. The
 * ReviewResult artifact itself is never readable from projected state, so the
 * artifact condition is the only thing separating this W3 from publication.
 */
function verdictScenario(options: { accepted?: boolean; published?: boolean } = {}): {
  finalD: Task;
  dt: Task;
  w3: Task;
  state: BoardState;
} {
  const finalD: Task = {
    ...task('delivery-task'), assignee: 'd' as const, mode: 'execute' as const, status: 'done' as const,
  };
  const dt: Task = {
    ...task('t_dt-final', [finalD.id]), assignee: 'dt' as const, mode: 'review-impl' as const, status: 'done' as const,
  };
  const w3: Task = { ...task('t_w3', [finalD.id]), status: 'done' as const };
  const reviews = new Map<string, unknown>();
  if (options.accepted !== false) {
    reviews.set(dt.id, {
      reviewTaskId: dt.id,
      target: {
        kind: 'delivery', taskId: finalD.id,
        policyRef: policyRef(), planRef: planRef(), codeDigest: 'c'.repeat(64),
      },
      reasonKind: 'accepted',
      result: {
        path: `contracts/reviews/${dt.id}.json`, sha256: 'd'.repeat(64),
        mediaType: 'application/json', complete: true,
      },
    });
  }
  const publications = new Map<string, unknown>();
  if (options.published) {
    publications.set(w3.id, {
      taskId: w3.id, phase: 'w3',
      sourceRefs: [{ id: 'source-current', revision: 1, digest: 'e'.repeat(64) }],
      pagePath: `projects/repo/${CHAIN_ID}/t_w3.md`, contentDigest: 'f'.repeat(64),
      result: {
        path: `wiki/${w3.id}.md`, sha256: 'f'.repeat(64),
        mediaType: 'text/markdown', complete: true,
      },
    });
  }
  const state = {
    chains: new Map([[CHAIN_ID, { id: CHAIN_ID, executionContractVersion: 2, workspaceDir: '/repo' }]]),
    tasks: new Map<string, Task>([[finalD.id, finalD], [dt.id, dt], [w3.id, w3]]),
    specCards: new Map(), handoffs: new Map(), auditWarnings: new Map(),
    runtime: emptyRuntimeIndex(), events: [],
    contracts: { reviews, publications },
  } as unknown as BoardState;
  return { finalD, dt, w3, state };
}

describe('W3 publication artifact readability verdict', () => {
  it('reports the artifact condition only while the caller cannot establish readability', () => {
    const { w3, state } = verdictScenario();

    expect({
      verified: contractW3PublicationBlockers(state, w3.id, 'verified'),
      enforcedByCaller: contractW3PublicationBlockers(state, w3.id, 'enforced-by-caller'),
      unreadable: contractW3PublicationBlockers(state, w3.id, 'unreadable'),
      unknown: contractW3PublicationBlockers(state, w3.id),
    }).toEqual({
      verified: [],
      enforcedByCaller: [],
      unreadable: [W3_ARTIFACT_UNREADABLE_BLOCKER],
      unknown: [W3_ARTIFACT_UNREADABLE_BLOCKER],
    });
  });

  it('keeps the artifact condition out of the structural blockers', () => {
    const { w3, state } = verdictScenario();

    expect(contractW3StructuralBlockers(state, w3.id)).toEqual([]);
    expect(contractW3StructuralBlockers(state, w3.id).join('\n'))
      .not.toMatch(/cannot be independently read/i);
  });

  it('keeps the structural condition when the accepted DT review is missing', () => {
    const { w3, state } = verdictScenario({ accepted: false });

    expect({
      structural: contractW3StructuralBlockers(state, w3.id),
      publication: contractW3PublicationBlockers(state, w3.id, 'verified'),
    }).toEqual({
      structural: [expect.stringMatching(/accepted contract D\/DT review/i)],
      publication: [expect.stringMatching(/accepted contract D\/DT review/i)],
    });
  });

  it('gives the four call sites the same verdict on the same fact', () => {
    const { finalD, w3, state } = verdictScenario({ published: true });

    // The publication service, the W3 parent probe and the wiki worker enforce
    // the artifact condition themselves; the auditor injects the verdict it
    // established by reading the artifact. All four agree here.
    const publicationService = contractW3PublicationBlockers(state, w3.id, 'enforced-by-caller');
    const wikiWorker = contractW3PublicationBlockers(state, w3.id, 'enforced-by-caller');
    const probeId = `w3-selection:${finalD.id}`;
    const probe: Task = { ...finalD, id: probeId, assignee: 'w', mode: 'kb', parents: [finalD.id] };
    const probeState = { ...state, tasks: new Map(state.tasks).set(probeId, probe) } as BoardState;
    const probeVerdict = contractW3PublicationBlockers(probeState, probeId, 'enforced-by-caller');
    const auditor = contractPublicationAuditEvidence(state, CHAIN_ID, new Map([[w3.id, 'verified' as const]]));

    expect({
      publicationService,
      wikiWorker,
      probe: probeVerdict,
      audited: auditor.some(evidence => evidence.paths.includes(w3.id)),
    }).toEqual({
      publicationService: [],
      wikiWorker: [],
      probe: [],
      audited: false,
    });
  });

  it('fails the audit closed when the caller cannot establish the verdict', () => {
    const { w3, state } = verdictScenario({ published: true });

    expect(contractPublicationAuditEvidence(state, CHAIN_ID)).toContainEqual(expect.objectContaining({
      source: 'contract-publication', paths: [w3.id],
    }));
    expect(contractPublicationAuditEvidence(state, CHAIN_ID, new Map([[w3.id, 'unreadable' as const]])))
      .toContainEqual(expect.objectContaining({ source: 'contract-publication', paths: [w3.id] }));
  });

  it('retains structural findings when publication verification reports success', async () => {
    const { w3, state } = verdictScenario({ accepted: false, published: true });
    const auditor = new ChainAuditor({
      kanban: { snapshot: async () => state } as KanbanService,
      workspacesRoot: '/nonexistent-w3-audit-test',
      verifyPublication: async () => true,
    });
    expect(await auditor.check(CHAIN_ID)).toContainEqual(expect.objectContaining({
      source: 'contract-publication', paths: [w3.id],
    }));
  });

  it('identifies the W3 by its parent edges so the artifact condition applies', () => {
    const { w3, state } = verdictScenario();

    expect(isV2W3Task(state, w3)).toBe(true);
  });
});
