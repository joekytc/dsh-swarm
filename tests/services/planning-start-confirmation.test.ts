import { expect, it, vi } from 'vitest';
import { canonicalDigest, type ContractArtifactStore } from '../../src/domain/execution-contract.js';
import { buildPlanningPolicyCandidate } from '../../src/domain/planning-policy-candidate.js';
import type { PlanningChecklist } from '../../src/domain/planning-checklist.js';
import { requestPlanningStart, verifyPlanningStart, matchesPlanningStart } from '../../src/services/planning-start-confirmation.js';
import { requestV2ChainAcceptance } from '../../src/services/v2-chain-acceptance.js';
import type { V2AcceptanceJournalRecord } from '../../src/domain/planning-journal.js';
import { handleOpenspecRoute, OPENSPEC_FIRST_CARD } from '../../src/routes/prefix-router.js';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { PlanningScanJournal } from '../../src/services/planning-scan-journal.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { V2_ACCEPTANCE_TTL_MS } from '../../src/domain/execution-contract-version.js';

function fixture() {
  const objects = new Map<string, unknown>();
  const store: ContractArtifactStore = {
    async putJson(value) { const sha256 = canonicalDigest(value); const ref = { path: `objects/${sha256}.json`, sha256, mediaType: 'application/json', complete: true }; objects.set(ref.path, structuredClone(value)); return ref; },
    async readJson(ref) { if (!objects.has(ref.path)) throw new Error('missing'); return structuredClone(objects.get(ref.path)); },
    async putOutput() { throw new Error('unused'); },
  };
  const repoDir = mkdtempSync(join(tmpdir(), 'planning-start-repo-'));
  execFileSync('git', ['-C', repoDir, 'init', '-q', '-b', 'feature/docs']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', repoDir, 'commit', '-q', '--allow-empty', '-m', 'init']);
  const capabilities = { openspec: { layout: true, validator: 'local' as const, state: 'available' as const }, skills: { installed: [], state: 'available' as const }, presets: { registered: [], state: 'available' as const }, mcp: { tapd: false, semble: false, codegraph: false }, ocr: { available: false, mode: 'degraded' as const, state: 'degraded' as const } };
  const checklist: PlanningChecklist = { status: 'draft', requirementName: 'Docs', targetBranch: 'feature/docs', spec: { problem: 'Explain', solution: 'Write docs', user_stories: ['Read docs'], impl_decisions: [], testing: 'Review docs', out_of_scope: 'Code' }, manifest: { repo: { localPath: repoDir, dirtyFiles: [] }, files: [] }, clarifications: [{ q: 'Scope?', a: 'Documentation only' }], doubts: [], sources: [{ type: '其他', url: '', note: 'User request' }], prdCollection: [], tddPlan: { version: 1, mode: 'tdd', docsOnly: true }, capabilities };
  return { objects, store, checklist, repoDir, checklistRef: 'projects/repo/checklists/docs.md', sessionId: 'root', policyCandidate: buildPlanningPolicyCandidate(checklist, null), impact: { tddPlan: checklist.tddPlan, tddPreflight: { ok: true, baseline: null, scope: null, source: { ok: true, path: null, anchor: null } }, runnerScanArtifact: null, capabilities, capabilityActions: [], targetBranch: checklist.targetBranch }, execution: { agent: {}, signal: new AbortController().signal } };
}

it('records one actual start decision and reconstructs only matching trusted evidence', async () => {
  const f = fixture();
  const ask = vi.fn(async (request: any) => {
    expect(request.questions[0].question).toContain('启动');
    expect(request.questions[0].detail).toContain(f.checklistRef);
    return { answers: [{ id: 'planning-policy-approval', selected: ['确认清单并开工'] }] };
  });
  const result = await requestPlanningStart({ ...f, userQuestions: { ask } });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  expect(ask).toHaveBeenCalledTimes(1);
  expect(result.checklist.status).toBeUndefined();
  const proof = await verifyPlanningStart({ ...f, startRef: result.startRef, checklist: result.checklist });
  expect(proof).not.toBeNull();
  const binding = { sessionId: f.sessionId, repoDir: f.repoDir, workspaceDir: f.repoDir, checklistIdentity: { ref: f.checklistRef, digest: proof!.checklistDigest }, requestText: 'Start', policyRef: result.checklist.executionContract!.policy.ref, policyDigest: proof!.policyDigest, approvalDigest: proof!.approvalDigest, artifactIdentity: proof!.artifactIdentity };
  const records = new Map<string, V2AcceptanceJournalRecord>();
  const journal = {
    async readV2AcceptanceRequest(id: string) { return records.get(id) ?? null; },
    async registerV2AcceptanceRequest(id: string, value: typeof binding) { const record = { requestId: id, binding: value, receipt: null }; records.set(id, record as V2AcceptanceJournalRecord); return record as V2AcceptanceJournalRecord; },
    async recordV2AcceptanceDecision(id: string, receipt: any) { const record = { ...records.get(id)!, receipt }; records.set(id, record); return record; },
    async latestV2AcceptanceRequest() { return [...records.values()].at(-1) ?? null; },
    isV2AcceptanceConsumed() { return false; },
  };
  const accepted = await requestV2ChainAcceptance({ journal, artifactStore: f.store, binding, startApproval: proof!, execution: f.execution });
  expect(accepted.ok).toBe(true);
  expect(records.size).toBe(1);
  expect(ask).toHaveBeenCalledTimes(1);
  const forged = await requestV2ChainAcceptance({ journal, artifactStore: f.store, binding, startApproval: { ...proof! }, execution: f.execution });
  expect(forged).toEqual({ ok: false, reason: 'journal-invalid' });
  expect(matchesPlanningStart({ ...proof! }, {} as never)).toBe(false);
  expect(await verifyPlanningStart({ ...f, sessionId: 'other', startRef: result.startRef, checklist: result.checklist })).toBeNull();
  expect(await verifyPlanningStart({ ...f, startRef: result.startRef, checklist: { ...result.checklist, spec: { ...result.checklist.spec, testing: 'Changed' } } })).toBeNull();
});

it('retains the input draft and creates no approval on cancellation', async () => {
  const f = fixture();
  const result = await requestPlanningStart({ ...f, userQuestions: { ask: async () => ({ answers: [{ id: 'planning-policy-approval', selected: ['取消并保留草稿'] }] }) } });
  expect(result).toEqual({ ok: false, reason: 'declined' });
  expect(f.checklist.status).toBe('draft');
  expect(f.objects.size).toBe(0);
});

it.each(['wrong-label', 'multiple', 'custom', 'question-error', 'aborted'] as const)('never issues start evidence for %s', async failure => {
  const f = fixture();
  if (failure === 'aborted') f.execution.signal = AbortSignal.abort();
  const result = await requestPlanningStart({ ...f, userQuestions: { ask: async () => {
    if (failure === 'question-error') throw new Error('answerer unavailable');
    return { answers: [{ id: 'planning-policy-approval', selected: failure === 'wrong-label' ? ['批准该执行策略']
      : failure === 'multiple' ? ['确认清单并开工', '取消并保留草稿'] : ['确认清单并开工'],
      ...(failure === 'custom' ? { custom: 'confirmed' } : {}) }] };
  } } });
  expect(result.ok).toBe(false);
  if (failure === 'custom') expect(result).toMatchObject({ reason: 'custom', userFeedback: 'confirmed' });
  expect(f.objects.size).toBe(0);
  expect(f.checklist.status).toBe('draft');
});

it('times out an unanswered start card without losing or approving the draft', async () => {
  const f = fixture();
  vi.useFakeTimers();
  try {
    const ask = vi.fn(() => new Promise<never>(() => {}));
    const pending = requestPlanningStart({ ...f, userQuestions: { ask } });
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(300_001);
    expect(await pending).toEqual({ ok: false, reason: 'timeout' });
    expect(f.objects.size).toBe(0);
    expect(f.checklist.status).toBe('draft');
  } finally { vi.useRealTimers(); }
});

it('does not truncate checklist content containing the generated footer phrase', async () => {
  const f = fixture();
  f.checklist.spec.testing = '批准后会发生什么：verify the full acceptance content after this phrase';
  const result = await requestPlanningStart({ ...f, userQuestions: { ask: async request => {
    expect(request.questions[0]!.detail).toContain('verify the full acceptance content after this phrase');
    return { answers: [{ id: 'planning-policy-approval', selected: ['确认清单并开工'] }] };
  } } });
  expect(result.ok).toBe(true);
});

it('creates exactly one real V2 chain after one combined question and reuses it after recovery', async () => {
  const f = fixture();
  const root = mkdtempSync(join(tmpdir(), 'planning-start-route-'));
  const previousTimeout = OPENSPEC_FIRST_CARD.timeoutMs;
  OPENSPEC_FIRST_CARD.timeoutMs = 0;
  try {
    const svc = new KanbanService(new FileEventStore(join(root, 'kanban')), undefined, new PlanningScanJournal(join(root, 'planning')), undefined, () => 'acceptance');
    const ask = vi.fn(async () => ({ answers: [{ id: 'planning-policy-approval', selected: ['确认清单并开工'] }] }));
    const started = await requestPlanningStart({ ...f, userQuestions: { ask } });
    if (!started.ok) throw new Error(started.reason);
    const checkpoint = { ...started.checklist, startApprovalRef: started.startRef };
    const restore = () => verifyPlanningStart({ ...f, startRef: started.startRef, checklist: checkpoint });
    const proof = await restore();
    if (!proof) throw new Error('start proof missing');
    const deps = { contractArtifactStore: f.store, execution: f.execution, v2Admission: { mode: 'acceptance' as const },
      confirmDraft: async () => ({ ok: true as const, checklist: checkpoint, proof }), restoreStart: restore };
    const planning = { workspaceDir: f.repoDir, checklist: f.checklist, checklistRef: f.checklistRef };
    const first = await handleOpenspecRoute('/openspec: Start', svc, DEFAULT_PREFIX_ROUTES, planning, f.sessionId, deps);
    expect(first.chainId, JSON.stringify(first)).toBeDefined();
    const repeated = await handleOpenspecRoute('/openspec: Start', svc, DEFAULT_PREFIX_ROUTES,
      { ...planning, checklist: checkpoint }, f.sessionId, deps);
    expect(repeated.chainId, JSON.stringify(repeated)).toBe(first.chainId);
    expect((await svc.snapshot()).chains.size).toBe(1);
    expect(ask).toHaveBeenCalledTimes(1);
  } finally { OPENSPEC_FIRST_CARD.timeoutMs = previousTimeout; rmSync(root, { recursive: true, force: true }); }
});

it('renews an expired unused decision once and never creates another chain for a consumed decision', async () => {
  const f = fixture();
  const root = mkdtempSync(join(tmpdir(), 'planning-start-expiry-'));
  const previousTimeout = OPENSPEC_FIRST_CARD.timeoutMs;
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  OPENSPEC_FIRST_CARD.timeoutMs = 0;
  try {
    const svc = new KanbanService(new FileEventStore(join(root, 'kanban')), undefined,
      new PlanningScanJournal(join(root, 'planning')), undefined, () => 'acceptance');
    const ask = vi.fn(async () => ({ answers: [{ id: 'planning-policy-approval', selected: ['确认清单并开工'] }] }));
    let checkpoint: PlanningChecklist = f.checklist;
    const start = async () => {
      const result = await requestPlanningStart({ ...f, checklist: checkpoint, userQuestions: { ask } });
      if (!result.ok) throw new Error(result.reason);
      checkpoint = { ...result.checklist, startApprovalRef: result.startRef };
      const proof = await verifyPlanningStart({ ...f, checklist: checkpoint, startRef: result.startRef });
      if (!proof) throw new Error('missing renewed proof');
      return { ok: true as const, checklist: checkpoint, proof };
    };
    await start();
    now += V2_ACCEPTANCE_TTL_MS + 1;
    const deps = { contractArtifactStore: f.store, execution: f.execution, v2Admission: { mode: 'acceptance' as const },
      confirmDraft: start, restoreStart: async () => verifyPlanningStart({ ...f, checklist: checkpoint, startRef: checkpoint.startApprovalRef! }) };
    const run = () => handleOpenspecRoute('/openspec: Start', svc, DEFAULT_PREFIX_ROUTES,
      { workspaceDir: f.repoDir, checklist: checkpoint, checklistRef: f.checklistRef }, f.sessionId, deps);
    const first = await run();
    expect(first.chainId, JSON.stringify(first)).toBeDefined();
    expect(ask).toHaveBeenCalledTimes(2);
    now += V2_ACCEPTANCE_TTL_MS + 1;
    const again = await run();
    expect(again.chainId).toBe(first.chainId);
    expect((await svc.snapshot()).chains.size).toBe(1);
    expect(ask).toHaveBeenCalledTimes(2);
  } finally { clock.mockRestore(); OPENSPEC_FIRST_CARD.timeoutMs = previousTimeout; rmSync(root, { recursive: true, force: true }); }
});
