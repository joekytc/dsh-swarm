import { expect, it, vi } from 'vitest';
import { canonicalDigest, type ContractArtifactStore } from '../../src/domain/execution-contract.js';
import { buildPlanningPolicyCandidate } from '../../src/domain/planning-policy-candidate.js';
import type { PlanningChecklist } from '../../src/domain/planning-checklist.js';
import { inspectPlanningStart, requestPlanningStart, verifyPlanningStart, matchesPlanningStart } from '../../src/services/planning-start-confirmation.js';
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
import { dirname, join } from 'node:path';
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

it('checks every live base before approval and accepts the corrected multi-repository draft', async () => {
  const f = fixture();
  const second = fixture();
  const ask = vi.fn(async () => ({ answers: [{ id: 'planning-policy-approval', selected: ['确认清单并开工'] }] }));
  const run = (baseBranch: string) => {
    const checklist: PlanningChecklist = { ...f.checklist, targetRepos: [
      { role: 'primary', path: f.repoDir, baseBranch: 'feature/docs', targetBranch: 'feature/docs', mergeTarget: null, baselineSha: null },
      { role: 'additional', path: second.repoDir, baseBranch, targetBranch: baseBranch, mergeTarget: null, baselineSha: null },
    ] };
    return requestPlanningStart({ ...f, checklist, policyCandidate: buildPlanningPolicyCandidate(checklist, null, [null]), userQuestions: { ask } });
  };
  expect(await run('wrong')).toEqual({ ok: false, reason: 'planning-branch-changed' });
  expect(ask).not.toHaveBeenCalled();
  const result = await run('feature/docs');
  if (!result.ok) throw new Error(result.reason);
  expect(await verifyPlanningStart({ ...f, startRef: result.startRef, checklist: result.checklist })).not.toBeNull();
  expect(ask).toHaveBeenCalledTimes(1);
});

it('rejects a moved secondary HEAD on the same branch before approval and on receipt replay', async () => {
  const f = fixture();
  const other = fixture();
  const head = (repo: string) => execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const move = () => execFileSync('git', ['-C', other.repoDir, 'commit', '-q', '--allow-empty', '-m', 'new baseline']);
  const ask = vi.fn(async () => ({ answers: [{ id: 'planning-policy-approval', selected: ['确认清单并开工'] }] }));
  const run = (sha: string) => {
    const checklist: PlanningChecklist = { ...f.checklist, targetRepos: [
      { role: 'primary', path: f.repoDir, baseBranch: 'feature/docs', targetBranch: 'feature/docs', mergeTarget: null, baselineSha: head(f.repoDir) },
      { role: 'additional', path: other.repoDir, baseBranch: 'feature/docs', targetBranch: 'feature/docs', mergeTarget: null, baselineSha: sha },
    ] };
    return requestPlanningStart({ ...f, checklist, policyCandidate: buildPlanningPolicyCandidate(checklist, head(f.repoDir), [sha]), userQuestions: { ask } });
  };
  try {
    const stale = head(other.repoDir);
    move();
    expect(await run(stale)).toMatchObject({ ok: false, reason: 'planning-baseline-review-required' });
    expect(ask).not.toHaveBeenCalled();
    const accepted = await run(head(other.repoDir));
    if (!accepted.ok) throw Error(accepted.reason);
    const replay = () => verifyPlanningStart({ ...f, startRef: accepted.startRef, checklist: accepted.checklist });
    expect(await replay()).not.toBeNull();
    move();
    expect(await replay()).toBeNull();
    expect(await run(head(other.repoDir))).toMatchObject({ ok: true });
  } finally {
    for (const { repoDir } of [f, other]) rmSync(repoDir, { recursive: true, force: true });
  }
});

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

it('distinguishes broken approvals from session and checklist drift, then restores only the exact original', async () => {
  const f = fixture();
  try {
    const result = await requestPlanningStart({ ...f, userQuestions: { ask: async () => ({
      answers: [{ id: 'planning-policy-approval', selected: ['确认清单并开工'] }],
    }) } });
    if (!result.ok) throw new Error(result.reason);
    const input = { ...f, startRef: result.startRef, checklist: result.checklist };
    const original = f.objects.get(result.startRef.path);
    f.objects.delete(result.startRef.path);
    expect(await inspectPlanningStart(input)).toEqual({ failure: 'artifact-unavailable' });
    f.objects.set(result.startRef.path, { changed: true });
    expect(await inspectPlanningStart(input)).toEqual({ failure: 'artifact-invalid' });
    f.objects.set(result.startRef.path, original);
    expect(await inspectPlanningStart({ ...input, checklistRef: 'other' })).toEqual({ failure: 'ref-mismatch' });
    expect(await inspectPlanningStart({ ...input, sessionId: 'other' })).toEqual({ failure: 'session-mismatch' });
    for (const targetBranch of [null, 'other']) {
      const checklist = { ...result.checklist, targetBranch } as PlanningChecklist;
      expect(await inspectPlanningStart({ ...input, checklist })).toEqual({ failure: 'checkpoint-mismatch' });
    }
    expect(await verifyPlanningStart(input)).not.toBeNull();
  } finally { rmSync(f.repoDir, { recursive: true, force: true }); }
});

it('matches a start proof for a child repo workspace but never an unrelated one', async () => {
  const f = fixture();
  const result = await requestPlanningStart({ ...f, userQuestions: { ask: async () => ({ answers: [{ id: 'planning-policy-approval', selected: ['确认清单并开工'] }] }) } });
  if (!result.ok) throw new Error(result.reason);
  const proof = await verifyPlanningStart({ ...f, startRef: result.startRef, checklist: result.checklist });
  if (!proof) throw new Error('missing start proof');
  const binding = {
    sessionId: f.sessionId,
    repoDir: f.repoDir,
    workspaceDir: dirname(f.repoDir),
    checklistIdentity: { ref: f.checklistRef, digest: proof.checklistDigest },
    requestText: 'Start',
    policyRef: result.checklist.executionContract!.policy.ref,
    policyDigest: proof.policyDigest,
    approvalDigest: proof.approvalDigest,
    artifactIdentity: proof.artifactIdentity,
  };
  expect(matchesPlanningStart(proof, binding)).toBe(true);
  expect(matchesPlanningStart(proof, { ...binding, workspaceDir: '/elsewhere/workspace' })).toBe(false);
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

it('accepts a worktree plan whose baseBranch is bare master while the main checkout stays on another branch', async () => {
  const f = fixture();
  const ask = vi.fn(async () => ({ answers: [{ id: 'planning-policy-approval', selected: ['确认清单并开工'] }] }));
  try {
    execFileSync('git', ['-C', f.repoDir, 'branch', 'master', 'HEAD']);
    const baseSha = execFileSync('git', ['-C', f.repoDir, 'rev-parse', 'master'], { encoding: 'utf8' }).trim();
    const checklist: PlanningChecklist = {
      ...f.checklist,
      targetBranch: 'feat/work',
      targetRepos: [{
        role: 'primary', path: f.repoDir, baseBranch: 'master', baselineSha: baseSha,
        targetBranch: 'feat/work', mergeTarget: null,
        executionDir: join(f.repoDir, '.worktree', 'feat-work'),
      }],
    };
    const policyCandidate = buildPlanningPolicyCandidate(checklist, baseSha);
    const accepted = await requestPlanningStart({ ...f, checklist, policyCandidate, userQuestions: { ask } });
    expect(accepted, JSON.stringify(accepted)).toMatchObject({ ok: true });
    expect(ask).toHaveBeenCalledTimes(1);

    execFileSync('git', ['-C', f.repoDir, 'switch', '-q', 'master']);
    execFileSync('git', ['-C', f.repoDir, 'commit', '-q', '--allow-empty', '-m', 'master drifted']);
    const drifted = await requestPlanningStart({ ...f, checklist, policyCandidate, userQuestions: { ask } });
    expect(drifted).toEqual({ ok: false, reason: 'planning-baseline-review-required' });
  } finally { rmSync(f.repoDir, { recursive: true, force: true }); }
});
