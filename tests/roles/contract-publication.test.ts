import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as chainAuditor from '../../src/dispatcher/chain-auditor.js';
import { contractPublicationAuditEvidence } from '../../src/dispatcher/chain-auditor.js';
import { buildContext } from '../../src/dispatcher/task-context.js';
import * as deliveryContract from '../../src/domain/delivery-contract.js';
import { contractW3PublicationBlockers } from '../../src/domain/review-target.js';
import { validateV2RoleDelivery } from '../../src/domain/role-contract.js';
import type { BoardState, Task } from '../../src/domain/types.js';
import { emptyRuntimeIndex } from '../../src/domain/runtime-execution.js';
import { WikiWorker } from '../../src/roles/wiki-worker.js';
import type { WikiVaultClient } from '../../src/wiki/wiki-vault-client.js';
import { contractDeliveryFixture } from '../helpers/contract-delivery-fixture.js';
import { sha256Utf8 } from '../../src/domain/tdd-plan-fingerprint.js';

const tempRoots: string[] = [];
const oldDshHome = process.env.DSH_HOME;

afterEach(() => {
  process.env.DSH_HOME = oldDshHome;
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace(chainId: string, taskId: string): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-t13-publication-'));
  tempRoots.push(root);
  process.env.DSH_HOME = root;
  const taskRoot = join(root, 'storages', 'kanban', 'workspaces', chainId, taskId);
  mkdirSync(taskRoot, { recursive: true });
  return taskRoot;
}

function task(id: string, parents: string[] = []): Task {
  return {
    id, chainId: 'ch_publication', title: id, body: '', assignee: 'w', status: 'ready', mode: 'kb', priority: 1,
    parents, children: [], createdBy: 'v', attempts: 0, heartbeats: [], sessionId: `kbn-${id}`,
    reworkOfTaskId: null, resumeSessionId: null, reviewAttempt: 0, reviewStatus: 'not-required',
  };
}

function publicationScenario(options: {
  finalD?: Task;
  extraTasks?: Task[];
  dtTasks?: Task[];
  acceptedReviewTargets?: Record<string, string>;
  reviewPayloads?: Record<string, unknown>;
  publication?: Record<string, unknown>;
  w3Parents?: string[];
} = {}) {
  const chainId = 'ch_publication';
  const finalD = options.finalD ?? {
    ...task('delivery-task'), assignee: 'd' as const, mode: 'execute' as const, status: 'done' as const,
  };
  const dtTasks = options.dtTasks ?? [{
    ...task('t_dt-final', [finalD.id]), assignee: 'dt' as const, mode: 'review-impl' as const, status: 'done' as const,
  }];
  const w3 = {
    ...task('t_w3', options.w3Parents ?? [finalD.id]), status: 'done' as const,
  };
  const reviews = new Map<string, unknown>();
  const handoffs = new Map<string, { summary: string; metadata: Record<string, unknown>; completedAt: number }>();
  for (const dt of dtTasks) {
    const payload = options.reviewPayloads?.[dt.id];
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      handoffs.set(dt.id, { summary: 'Review fixture', metadata: payload as Record<string, unknown>, completedAt: 1 });
    }
    const targetTaskId = options.acceptedReviewTargets?.[dt.id];
    if (!targetTaskId) continue;
    const target = {
      kind: 'delivery', taskId: targetTaskId,
      policyRef: { id: 'policy-current', revision: 1, digest: 'a'.repeat(64) },
      planRef: { id: 'plan-current', revision: 1, digest: 'b'.repeat(64) },
      codeDigest: 'c'.repeat(64),
    };
    // Opaque refs model projected contract state only; no artifact contents or successful read are asserted.
    reviews.set(dt.id, {
      reviewTaskId: dt.id, target, reasonKind: 'accepted',
      result: { path: `contracts/reviews/${dt.id}.json`, sha256: 'd'.repeat(64), mediaType: 'application/json', complete: true },
    });
  }
  const tasks = [finalD, ...(options.extraTasks ?? []), ...dtTasks, w3];
  const publications = new Map<string, unknown>();
  if (options.publication) publications.set(w3.id, options.publication);
  const state = {
    chains: new Map([[chainId, { id: chainId, executionContractVersion: 2, workspaceDir: '/repo' }]]),
    tasks: new Map(tasks.map(entry => [entry.id, entry])),
    specCards: new Map(), handoffs, auditWarnings: new Map(), runtime: emptyRuntimeIndex(),
    contracts: { reviews, publications }, events: [],
  } as unknown as BoardState;
  return { chainId, finalD, dtTasks, w3, state };
}

function dtTask(id: string, parentId: string, chainId = 'ch_publication'): Task {
  return {
    ...task(id, [parentId]), chainId, assignee: 'dt', mode: 'review-impl', status: 'done',
  };
}

describe('T13 canonical W3 D/DT source audit', () => {
  it.each([
    { kind: 'no parents', w3Parents: [], publication: true },
    { kind: 'dangling parent', w3Parents: ['t_missing-parent'], terminalEvent: true },
    {
      kind: 'only a non-D/non-DT parent',
      w3Parents: ['t_p-parent'],
      terminalEvent: true,
      extraTasks: [{
        ...task('t_p-parent'), assignee: 'p' as const, mode: 'openspec' as const, status: 'done' as const,
      }],
    },
  ])('fails closed for terminal v2 W3 with $kind', ({ w3Parents, extraTasks, publication, terminalEvent }) => {
    const { chainId, w3, state } = publicationScenario({
      w3Parents,
      extraTasks,
      ...(publication ? { publication: {
        taskId: 't_w3', phase: 'w3', sourceRefs: [{ id: 'unverified-source', revision: 1, digest: 'a'.repeat(64) }],
        pagePath: 'projects/repo/ch_publication/t_w3.md', contentDigest: 'b'.repeat(64),
        result: { path: 'wiki/t_w3.md', sha256: 'b'.repeat(64), mediaType: 'text/markdown', complete: true },
      } } : {}),
    });
    if (terminalEvent) {
      const finalD = state.tasks.get('delivery-task')!;
      state.events.push(
        { seq: 1, chainId, taskId: finalD.id, kind: 'task/completed', payload: {}, author: 'd', at: 1 },
        { seq: 2, chainId, taskId: w3.id, kind: 'task/created', payload: { ...w3, status: 'todo' }, author: 'v', at: 2 },
        { seq: 3, chainId, taskId: w3.id, kind: 'task/completed', payload: {}, author: 'w', at: 3 },
      );
    }
    const context = buildContext({ mode: 'remote' } as never, w3, state, false);

    expect({
      blocker: contractW3PublicationBlockers(state, w3.id).some(message => /final D parent/i.test(message)),
      audited: contractPublicationAuditEvidence(state, chainId).some(evidence => evidence.paths.includes(w3.id)),
      contextualized: context.includes('### W3 publication fail-closed'),
    }).toEqual({ blocker: true, audited: true, contextualized: true });
  });

  it('audits a historical W3 created after D completion even when later work makes it non-latest and non-leaf', () => {
    const child = {
      ...task('t_w3-child', ['t_w3']), status: 'done' as const,
    };
    const { chainId, finalD, dtTasks, w3, state } = publicationScenario({
      w3Parents: ['t_missing-parent'],
      extraTasks: [child],
      dtTasks: [dtTask('t_dt-final', 'delivery-task')],
    });
    const dt = dtTasks[0]!;
    state.events.push(
      { seq: 1, chainId, taskId: finalD.id, kind: 'task/created', payload: { ...finalD, status: 'todo' }, author: 'v', at: 1 },
      { seq: 2, chainId, taskId: finalD.id, kind: 'task/completed', payload: {}, author: 'd', at: 2 },
      { seq: 3, chainId, taskId: dt.id, kind: 'task/created', payload: { ...dt, status: 'todo' }, author: 'v', at: 3 },
      { seq: 4, chainId, taskId: dt.id, kind: 'task/completed', payload: {}, author: 'dt', at: 4 },
      { seq: 5, chainId, taskId: w3.id, kind: 'task/created', payload: { ...w3, status: 'todo' }, author: 'v', at: 5 },
      { seq: 6, chainId, taskId: w3.id, kind: 'task/completed', payload: {}, author: 'w', at: 6 },
      { seq: 7, chainId, taskId: child.id, kind: 'task/created', payload: { ...child, status: 'todo' }, author: 'v', at: 7 },
      { seq: 8, chainId, taskId: child.id, kind: 'task/completed', payload: {}, author: 'w', at: 8 },
    );
    const context = buildContext({ mode: 'remote' } as never, w3, state, false);

    expect({
      blocker: contractW3PublicationBlockers(state, w3.id).some(message => /final D parent/i.test(message)),
      audited: contractPublicationAuditEvidence(state, chainId).some(evidence => evidence.paths.includes(w3.id)),
      contextualized: context.includes('### W3 publication fail-closed'),
    }).toEqual({ blocker: true, audited: true, contextualized: true });
  });

  it('does not classify a P-parented W2 created before D completion as W3 at a later audit', () => {
    const plan = {
      ...task('t_p-parent'), assignee: 'p' as const, mode: 'openspec' as const, status: 'done' as const,
    };
    const { chainId, finalD, dtTasks, w3: w2, state } = publicationScenario({
      extraTasks: [plan],
      dtTasks: [dtTask('t_dt-final', 'delivery-task')],
      w3Parents: [plan.id],
    });
    const dt = dtTasks[0]!;
    state.events.push(
      { seq: 1, chainId, taskId: w2.id, kind: 'task/created', payload: { ...w2, status: 'todo' }, author: 'v', at: 1 },
      { seq: 2, chainId, taskId: w2.id, kind: 'task/completed', payload: {}, author: 'w', at: 2 },
      { seq: 3, chainId, taskId: finalD.id, kind: 'task/created', payload: { ...finalD, status: 'todo' }, author: 'v', at: 3 },
      { seq: 4, chainId, taskId: finalD.id, kind: 'task/completed', payload: {}, author: 'd', at: 4 },
      { seq: 5, chainId, taskId: dt.id, kind: 'task/created', payload: { ...dt, status: 'todo' }, author: 'v', at: 5 },
      { seq: 6, chainId, taskId: dt.id, kind: 'task/completed', payload: {}, author: 'dt', at: 6 },
    );
    let contextError: unknown;
    try {
      buildContext({ mode: 'remote' } as never, w2, state, false);
    } catch (error) {
      contextError = error;
    }

    expect({
      blocker: contractW3PublicationBlockers(state, w2.id).some(message => /W3 publication blocked/i.test(message)),
      audited: contractPublicationAuditEvidence(state, chainId).some(evidence => evidence.paths.includes(w2.id)),
      v2ContextRejected: String(contextError).includes('active-contract-unavailable'),
      noW3StopContract: !String(contextError).includes('W3 stop contract'),
    }).toEqual({
      blocker: false,
      audited: false,
      v2ContextRejected: true,
      noW3StopContract: true,
    });
  });

  it('audits and contextualizes a W3 with multiple D parents as ambiguous', () => {
    const firstD = { ...task('delivery-task'), assignee: 'd' as const, mode: 'execute' as const, status: 'done' as const };
    const secondD = { ...task('delivery-task-second'), assignee: 'd' as const, mode: 'execute' as const, status: 'done' as const };
    const { chainId, w3, state } = publicationScenario({
      finalD: firstD,
      extraTasks: [secondD],
      dtTasks: [],
      w3Parents: [firstD.id, secondD.id],
    });
    const context = buildContext({ mode: 'remote' } as never, w3, state, false);

    expect({
      blocker: contractW3PublicationBlockers(state, w3.id).some(message => /ambiguous/i.test(message)),
      audited: contractPublicationAuditEvidence(state, chainId).some(evidence => evidence.paths.includes(w3.id)),
      contextualized: context.includes('## W3 publication fail-closed'),
    }).toEqual({ blocker: true, audited: true, contextualized: true });
  });

  it('blocks a canonical D-only W3 when its accepted DT review is missing', () => {
    const { chainId, w3, state } = publicationScenario();

    expect(contractW3PublicationBlockers(state, w3.id).join('\n')).toMatch(/accepted contract D\/DT review/i);
    expect(contractPublicationAuditEvidence(state, chainId)).toContainEqual(expect.objectContaining({
      source: 'contract-publication', paths: [w3.id],
    }));
  });

  it('keeps a superficial complete publication blocked without an accepted D/DT source', () => {
    const { chainId, w3, state } = publicationScenario({
      publication: {
        taskId: 't_w3', phase: 'w3', sourceRefs: [{ id: 'unverified-source', revision: 1, digest: 'a'.repeat(64) }],
        pagePath: 'projects/repo/ch_publication/t_w3.md', contentDigest: 'b'.repeat(64),
        result: { path: 'wiki/t_w3.md', sha256: 'b'.repeat(64), mediaType: 'text/markdown', complete: true },
      },
    });

    expect(contractPublicationAuditEvidence(state, chainId)).toContainEqual(expect.objectContaining({
      source: 'contract-publication', paths: [w3.id],
    }));
  });

  it('blocks multiple accepted DT records bound to the final D as ambiguous', () => {
    const d = { ...task('delivery-task'), assignee: 'd' as const, mode: 'execute' as const, status: 'done' as const };
    const { w3, state } = publicationScenario({
      finalD: d,
      dtTasks: [dtTask('t_dt-a', d.id), dtTask('t_dt-b', d.id)],
      acceptedReviewTargets: { 't_dt-a': d.id, 't_dt-b': d.id },
    });

    expect(contractW3PublicationBlockers(state, w3.id).join('\n')).toMatch(/ambiguous/i);
  });

  it('blocks a stale accepted DT record bound to an ancestor D', () => {
    const rootD = { ...task('delivery-root'), assignee: 'd' as const, mode: 'execute' as const, status: 'done' as const };
    const finalD = {
      ...task('delivery-rework', [rootD.id]), assignee: 'd' as const, mode: 'execute' as const,
      status: 'done' as const, reworkOfTaskId: rootD.id,
    };
    const dt = dtTask('t_dt-final', rootD.id);
    const { w3, state } = publicationScenario({
      finalD, extraTasks: [rootD], dtTasks: [dt], acceptedReviewTargets: { [dt.id]: rootD.id },
    });

    expect(contractW3PublicationBlockers(state, w3.id).join('\n')).toMatch(/stale|final D/i);
  });

  it('blocks a W3 whose D parent belongs to another chain', () => {
    const foreignD = {
      ...task('delivery-foreign'), chainId: 'ch_other', assignee: 'd' as const,
      mode: 'execute' as const, status: 'done' as const,
    };
    const { w3, state } = publicationScenario({
      finalD: foreignD, w3Parents: [foreignD.id],
    });

    expect(contractW3PublicationBlockers(state, w3.id).join('\n')).toMatch(/chain/i);
  });

  it('recognizes an accepted direct DT review and reports the artifact condition only while readability is unproven', () => {
    const fixture = contractDeliveryFixture();
    const payload = fixture.dtWithDirectUnavailableReview();
    expect(validateV2RoleDelivery('dt', payload, fixture.dtContext)).toEqual([]);
    const dt = dtTask('t_dt-final', 'delivery-task');
    const { w3, state } = publicationScenario({
      dtTasks: [dt], acceptedReviewTargets: { [dt.id]: 'delivery-task' }, reviewPayloads: { [dt.id]: payload },
    });

    expect({
      unproven: contractW3PublicationBlockers(state, w3.id).join('\n'),
      proven: contractW3PublicationBlockers(state, w3.id, 'verified').join('\n'),
    }).toEqual({
      unproven: expect.stringMatching(/cannot be independently read.*safe T03/i),
      proven: '',
    });
  });

  it('recognizes approved-gap acceptance and reports the artifact condition only while readability is unproven', () => {
    const fixture = contractDeliveryFixture();
    const payload = fixture.dtWithApprovedGaps();
    expect(validateV2RoleDelivery('dt', payload, fixture.dtContext)).toEqual([]);
    const dt = dtTask('t_dt-final', 'delivery-task');
    const { w3, state } = publicationScenario({
      dtTasks: [dt], acceptedReviewTargets: { [dt.id]: 'delivery-task' }, reviewPayloads: { [dt.id]: payload },
    });

    expect({
      unproven: contractW3PublicationBlockers(state, w3.id).join('\n'),
      proven: contractW3PublicationBlockers(state, w3.id, 'verified').join('\n'),
    }).toEqual({
      unproven: expect.stringMatching(/cannot be independently read.*safe T03/i),
      proven: '',
    });
  });

  it('injects W3 fail-closed instructions for the canonical D-only parent', () => {
    const { w3, state } = publicationScenario();
    const context = buildContext({ mode: 'remote' } as never, w3, state, false);

    expect(context).toContain('### W3 publication fail-closed');
  });
});

function wikiStub(options: {
  failReads?: number;
  alwaysFailRead?: boolean;
} = {}) {
  const pages = new Map<string, string>();
  let writes = 0;
  let reads = 0;
  const wiki = {
    baseUrl: 'https://kb-from-config.example.test',
    async write(path: string, content: string) {
      writes += 1;
      pages.set(path, content);
      return { path };
    },
    async read(path: string) {
      reads += 1;
      if (options.alwaysFailRead || reads <= (options.failReads ?? 0)) throw new Error('stub read unavailable');
      const rawMd = pages.get(path);
      if (rawMd === undefined) throw new Error('stub page missing');
      return { path, rawMd };
    },
    async search() { return []; },
    get writes() { return writes; },
    get reads() { return reads; },
    pages,
  };
  return { wiki: wiki as unknown as WikiVaultClient, get writes() { return writes; }, get reads() { return reads; }, pages };
}

function kanban(state: unknown) {
  return { async snapshot() { return state; } } as never;
}

describe('T13 publication recovery', () => {
  it('derives a content-addressed W2 page path for each full source version', () => {
    const pagePath = Reflect.get(deliveryContract, 'versionedPublicationPagePath') as
      ((pagePrefix: string, repoSlug: string, chainId: string, taskId: string, contentDigest: string) => string) | undefined;
    expect(typeof pagePath).toBe('function');
    if (!pagePath) return;
    const v1Content = '# Adopted plan v1\n\nFull original detail.\n';
    const v2Content = '# Adopted plan v2\n\nFull successor detail.\n';
    const v1 = pagePath('projects/', 'repo', 'ch_publication', 't_w2', sha256Utf8(v1Content));
    const v2 = pagePath('projects/', 'repo', 'ch_publication', 't_w2', sha256Utf8(v2Content));

    expect(v1).not.toBe(v2);
    expect(v1).toContain(sha256Utf8(v1Content));
    expect(v2).toContain(sha256Utf8(v2Content));
  });

  it('refuses v2 W3 publication when only legacy review/passed exists and writes no page', async () => {
    const chainId = 'ch_publication';
    const d = { ...task('t_d-final'), assignee: 'd' as const, mode: 'execute' as const, status: 'done' as const };
    const dt = { ...task('t_dt-final'), assignee: 'dt' as const, mode: 'review-impl' as const, status: 'done' as const, parents: [d.id] };
    const w3 = task('t_w3', [dt.id]);
    const root = workspace(chainId, w3.id);
    const source = join(root, 'summary.md');
    writeFileSync(source, '# W3 summary\n');
    const state = {
      chains: new Map([[chainId, { id: chainId, executionContractVersion: 2, workspaceDir: '/repo' }]]),
      tasks: new Map([[d.id, d], [dt.id, dt], [w3.id, w3]]),
      handoffs: new Map(),
      contracts: { reviews: new Map() },
      events: [{ seq: 3, chainId, taskId: dt.id, kind: 'review/passed', payload: { targetTaskId: 'd-final' }, author: 'dt', at: 3 }],
    };
    const stub = wikiStub();
    const worker = new WikiWorker(kanban(state), stub.wiki, { pagePrefix: 'projects/' });

    await expect(worker.syncToWiki(w3, source)).rejects.toThrow(/accepted.*contract|contract.*accepted/i);
    expect(stub.writes).toBe(0);
  });

  it('blocks v2 W2 publication while no durable checkpoint writer is connected', async () => {
    const chainId = 'ch_publication';
    const w2 = task('t_w2');
    const root = workspace(chainId, w2.id);
    const source = join(root, 'plan.md');
    writeFileSync(source, '# Full source\n');
    const state = {
      chains: new Map([[chainId, { id: chainId, executionContractVersion: 2, workspaceDir: '/repo' }]]),
      tasks: new Map([[w2.id, w2]]), handoffs: new Map(), events: [],
    };
    const stub = wikiStub();
    const worker = new WikiWorker(kanban(state), stub.wiki, { pagePrefix: 'projects/' });

    await expect(worker.syncToWiki(w2, source)).rejects.toThrow(/durable publication checkpoint/i);
    expect(stub.writes).toBe(0);
  });

  it('audits terminal v2 W3 without an accepted contract review and verified publication record', () => {
    const audit = Reflect.get(chainAuditor, 'contractPublicationAuditEvidence') as
      ((state: unknown, chainId: string) => Array<{ source: string; paths: string[] }>) | undefined;
    expect(typeof audit).toBe('function');
    if (!audit) return;
    const d = { ...task('t_d-final'), assignee: 'd' as const, mode: 'execute' as const, status: 'done' as const };
    const dt = { ...task('t_dt-final'), assignee: 'dt' as const, mode: 'review-impl' as const, status: 'done' as const, parents: [d.id] };
    const w3 = { ...task('t_w3'), status: 'done' as const, parents: [dt.id, d.id] };
    const state = {
      chains: new Map([[w3.chainId, { id: w3.chainId, executionContractVersion: 2 }]]),
      tasks: new Map([[d.id, d], [dt.id, dt], [w3.id, w3]]),
      contracts: { reviews: new Map(), publications: new Map() },
      events: [], handoffs: new Map(), specCards: new Map(), auditWarnings: new Map(), runtime: emptyRuntimeIndex(),
    };

    expect(audit(state, w3.chainId)).toContainEqual(expect.objectContaining({
      source: 'contract-publication', paths: [w3.id],
    }));
  });

  it('plans requested, read-original, verified, and uncertain transitions without pretending to persist them', () => {
    const resolve = Reflect.get(deliveryContract, 'resolvePublicationCheckpoint') as
      ((current: unknown, request: unknown, observation: unknown) => {
        ok: boolean;
        value?: { action: string; checkpoint: Record<string, unknown>; publication: unknown };
      }) | undefined;
    expect(typeof resolve).toBe('function');
    if (!resolve) return;

    const contentDigest = 'a'.repeat(64);
    const request = {
      requestId: 'publication-request-1', taskId: 't_w2', phase: 'w2',
      sourceRefs: [{ id: 'plan-v1', revision: 1, digest: 'b'.repeat(64) }],
      pagePath: 'projects/repo/ch_publication/t_w2_a.md', contentDigest,
    };
    const first = resolve(null, request, { state: 'not-checked', result: null });
    expect(first.ok).toBe(true);
    expect(first.value).toMatchObject({ action: 'write', checkpoint: { ...request, step: 'requested', result: null } });
    const pending = first.value!.checkpoint;
    const writeReceipt = { path: request.pagePath, sha256: contentDigest, mediaType: 'text/markdown', complete: true };
    const written = { ...pending, step: 'written', result: writeReceipt };

    expect(resolve(written, request, { state: 'read-failed', result: null }).value).toMatchObject({
      action: 'read-original', checkpoint: written,
    });
    const verified = resolve(written, request, { state: 'matching', result: writeReceipt });
    expect(verified.value).toMatchObject({
      action: 'verified', checkpoint: { ...request, step: 'verified', result: writeReceipt },
      publication: { taskId: request.taskId, phase: request.phase, sourceRefs: request.sourceRefs, pagePath: request.pagePath, contentDigest, result: writeReceipt },
    });
    const uncertain = resolve(written, request, { state: 'unknown', result: null });
    expect(uncertain.value).toMatchObject({ action: 'uncertain', checkpoint: { ...written, step: 'uncertain' }, publication: null });
    expect(resolve(uncertain.value!.checkpoint, request, { state: 'not-checked', result: null }).value).toMatchObject({
      action: 'read-original', checkpoint: { ...written, step: 'uncertain' },
    });
    expect(resolve(uncertain.value!.checkpoint, { ...request, contentDigest: 'c'.repeat(64) }, { state: 'not-checked', result: null }).ok).toBe(false);
  });
});

describe('T13 D push contract', () => {
  const fixture = contractDeliveryFixture();
  it('accepts a required feature push only when its recorded result succeeded', () => {
    const delivery = fixture.normalSequentialD();
    delivery['push'] = { status: 'failed', evidenceRefs: ['push:failed'] };
    const errors = validateV2RoleDelivery('d', delivery, { ...fixture.dContext, featurePushRequired: true });
    expect(errors).not.toHaveLength(0);
  });

  it('rejects an unrecognized push state instead of accepting an open string', () => {
    const delivery = fixture.normalSequentialD();
    delivery['push'] = { status: 'pending-ish', evidenceRefs: [] };
    const errors = validateV2RoleDelivery('d', delivery, fixture.dContext);
    expect(errors).not.toHaveLength(0);
  });

  it('does not let push evidence substitute for the required commit', () => {
    const delivery = fixture.normalSequentialD();
    delete delivery['commit_hash'];
    delivery['push'] = { status: 'succeeded', evidenceRefs: ['push:ok'] };
    const errors = validateV2RoleDelivery('d', delivery, fixture.dContext);
    expect(errors).toContain('delivery.commit_hash is required');
  });

  it('allows an optional push to remain unperformed', () => {
    const delivery = fixture.normalSequentialD();
    expect(validateV2RoleDelivery('d', delivery, fixture.dContext)).toEqual([]);
  });
});
