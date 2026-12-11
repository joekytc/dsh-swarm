import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePrefix, handlePlanRoute, handleOpenspecRoute, handleLearningRoute, OPENSPEC_FIRST_CARD } from '../../src/routes/prefix-router.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import type { PlanningChecklist } from '../../src/domain/planning-checklist.js';
import type { CapabilitySnapshot } from '../../src/domain/capability.js';
import { createCapabilityProbe } from '../../src/services/capability-probe.js';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import type { V2AcceptanceRequestBinding } from '../../src/domain/execution-contract-version.js';
import { requestPlanningPolicyApproval } from '../../src/services/tdd-plan-confirmation.js';
import { PlanningScanJournal } from '../../src/services/planning-scan-journal.js';
import { verifyV2ChainAcceptanceArtifact } from '../../src/services/v2-chain-acceptance.js';
import { v2FixtureService } from '../helpers/v2-chain-fixture.js';
import { checklistDigestOf, collectPlanningSourceRefs } from '../../src/domain/planning-checklist.js';

// /openspec 只读澄清阶段冻结的快照：任何重新探测都必须让本用例失败。
vi.mock('../../src/services/capability-probe.js', () => ({
  createCapabilityProbe: vi.fn(() => { throw new Error('capability probe must not run during /openspec'); }),
}));

const cfg = DEFAULT_PREFIX_ROUTES;
const FIRST_CARD_DEFAULTS = { ...OPENSPEC_FIRST_CARD };

const capabilitySnapshot = (over: Partial<CapabilitySnapshot> = {}): CapabilitySnapshot => ({
  openspec: { layout: true, validator: 'local', state: 'available' },
  skills: { installed: ['llm-wiki-skill'], state: 'available' },
  presets: { registered: ['kanban-v'], state: 'available' },
  mcp: { tapd: true, semble: false, codegraph: false },
  ocr: { available: false, mode: 'degraded', state: 'degraded' },
  ...over,
});

/** 新链 TDD 计划：纯文档/配置形态无需解析基线，便于纯单测。 */
const TDD_PLAN = { version: 1 as const, mode: 'tdd' as const, docsOnly: true };

const planChecklist = (): PlanningChecklist => ({
  spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
  manifest: { repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] },
  clarifications: [{ q: '执行范围?', a: '按清单实现；字段与测试范围均已冻结' }], doubts: [],
  sources: [{ type: 'TAPD', url: 'https://tapd.cn/123', note: '需求单' }], prdCollection: [],
  tddPlan: TDD_PLAN,
  capabilities: capabilitySnapshot(),
});


describe('prefix router', () => {
  it.each(['closed', 'acceptance', 'open'] as const)('never creates a chain from an unapproved draft in %s mode', async mode => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'draft-route-'))));
    const checklist: PlanningChecklist = { ...planChecklist(), status: 'draft' };
    const result = await handleOpenspecRoute('/openspec: 确认', svc, cfg,
      { workspaceDir: '/ws/repo', checklist, checklistRef: 'projects/repo/checklists/draft.md' }, 'session_main',
      { v2Admission: { mode } });
    expect(result).toMatchObject({ approved: false, reason: 'checklist-awaiting-confirmation' });
    const state = await svc.snapshot();
    expect(state.chains.size).toBe(0);
    expect(state.specCards.size).toBe(0);
    expect(state.tasks.size).toBe(0);
  });
  afterEach(() => { Object.assign(OPENSPEC_FIRST_CARD, FIRST_CARD_DEFAULTS); });
  it('refuses to start a chain from a historical checklist with a blocked PRD', async () => {
    OPENSPEC_FIRST_CARD.timeoutMs = 20;
    OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'prd-blocked-route-'))));
    const checklist = { ...planChecklist(), prdCollection: [{ url: 'https://example.invalid/prd', status: 'blocked' as const, summary: 'Section unavailable', blockedReason: 'login' }] };
    const result = await handleOpenspecRoute('/openspec: 确认', svc, cfg,
      { workspaceDir: '/ws', checklist, checklistRef: 'projects/ws/checklists/session_main.md' }, 'session_main');
    expect(result.approved).toBe(false);
    expect(result.guidance).toMatch(/prdCollection\[0\]/);
    expect((await svc.snapshot()).chains.size).toBe(0);
  });
  it('allows a new chain after the recorded PRD gap is filled', async () => {
    OPENSPEC_FIRST_CARD.timeoutMs = 20;
    OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'prd-complete-route-'))));
    const checklist = { ...planChecklist(), prdCollection: [{ url: 'https://example.invalid/prd', status: 'collected' as const, summary: 'Relevant sections reread; gap filled.' }] };
    const result = await handleOpenspecRoute('/openspec: 确认', svc, cfg,
      { workspaceDir: '/ws', checklist, checklistRef: 'projects/ws/checklists/session_main.md' }, 'session_main');
    expect(result.chainId).toBeDefined();
    expect((await svc.snapshot()).chains.size).toBe(1);
  });
  it('detects plan prefix and strips it', () => {
    const r = parsePrefix('/plan: 优化登录模块 / 项目A / auth API', cfg);
    expect(r.kind).toBe('plan');
    expect(r.rest).toContain('优化登录模块');
  });
  it('detects openspec prefix', () => {
    expect(parsePrefix('/openspec: 确认执行', cfg).kind).toBe('openspec');
  });
  it('plain message is none', () => {
    expect(parsePrefix('帮我看看这个', cfg).kind).toBe('none');
  });
  it('distinguishes from slash commands', () => {
    expect(parsePrefix('/plan 项目X', cfg).kind).toBe('none'); // 斜杠命令不带冒号
    expect(parsePrefix('/execute-plan t_1', cfg).kind).toBe('none');
  });
  it('v2: /plan: 零副作用——不建链、不建规格卡、不建任务卡', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr-'))));
    const r = await handlePlanRoute('/plan: 优化登录', svc, cfg, 'session_main');
    expect(r.kind).toBe('plan');
    expect(r.chainId).toBeUndefined();
    const state = await svc.snapshot();
    expect(state.chains.size).toBe(0);
    expect(state.specCards.size).toBe(0);
    expect(state.tasks.size).toBe(0);
  });

  it('v2: /openspec: 用清单建链+规格卡六段+附件+批准', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr2-'))));
    const checklist: PlanningChecklist = {
      spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
      manifest: { repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] },
      clarifications: [{ q: '执行范围?', a: '按清单实现；字段与测试范围均已冻结' }], doubts: [],
      sources: [{ type: 'TAPD', url: 'https://tapd.cn/123', note: '需求单' }], prdCollection: [],
      tddPlan: TDD_PLAN,
      capabilities: capabilitySnapshot(),
    };
    // 防线D：建链成功后会同步等首卡——既有用例注入短超时，避免默认 120s 挂住（本用例无 V 建卡 → {pending:true}）
    OPENSPEC_FIRST_CARD.timeoutMs = 20; OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    const r = await handleOpenspecRoute('/openspec: 确认', svc, cfg, { workspaceDir: '/ws', checklist, checklistRef: 'projects/ws/checklists/session_main.md' }, 'session_main');
    expect(r.kind).toBe('openspec');
    expect(r.chainId).toBeDefined();
    expect(r.specCardId).toBeDefined();
    const state = await svc.snapshot();
    const chain = state.chains.get(r.chainId!)!;
    expect(chain.status).toBe('executing');
    expect(chain.workspaceDir).toBe('/ws');
    const card = state.specCards.get(r.specCardId!)!;
    expect(card.status).toBe('approved');
    expect(card.sections.problem).toBe('p');
    expect(card.attachments.some((a) => a.kind === 'file-prefetch' && a.ref === '/ws/repo')).toBe(true);
    expect(card.attachments.some((a) => a.kind === 'kb' && a.ref === 'projects/ws/checklists/session_main.md')).toBe(true);
    // 0.5.2：所有新 /openspec 链启用 checklist contract v1
    expect(chain.checklistContractVersion).toBe(1);
  });

  it('v2 admission: rejects a checklist without executionContract instead of creating a legacy chain', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr-v2-required-'))));
    OPENSPEC_FIRST_CARD.timeoutMs = 10;
    OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    const result = await handleOpenspecRoute(
      '/openspec: 确认', svc, cfg,
      { workspaceDir: '/ws', checklist: planChecklist(), checklistRef: 'projects/ws/checklists/session_main.md' },
      'session_main',
      { v2Admission: { mode: 'acceptance' } },
    );

    expect(result).toMatchObject({ kind: 'openspec', approved: false, reason: 'execution-contract-v2-required' });
    expect(result.guidance).toContain('executionContractMode=legacy');
    const state = await svc.snapshot();
    expect(state.chains.size).toBe(0);
    expect(state.specCards.size).toBe(0);
    expect(state.tasks.size).toBe(0);
  });

  it('keeps a verified v2 policy closed by default and admits it atomically in controlled acceptance mode', async () => {
    OPENSPEC_FIRST_CARD.timeoutMs = 1;
    OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr-policy-approval-'))));
    const body = {
      repo: { repoDir: '/ws/repo', commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
      targets: [{ id: 'story-1', text: 'Preserve behavior', mandatory: true }],
      runnerConstraints: ['tddPlan.docsOnly=true'], dependencyGrants: [], environmentEffects: [],
      verificationRequirements: [{ targetId: 'story-1', layer: 'unit', method: 'automated', gapId: null }],
      exactFiles: [], gaps: [], featurePushRequired: false,
    };
    const checklist = {
      ...planChecklist(),
      targetBranch: 'feature/contracts',
      spec: { ...planChecklist().spec, user_stories: ['Preserve behavior'] },
      executionContract: {
        version: 2 as const,
        policy: { ref: { id: 'policy-a', revision: 1, digest: canonicalDigest(body) }, body, previous: null, sourceRefs: ['approval-a'] },
        approvalRef: 'forged-receipt-reference',
      },
    } as PlanningChecklist;
    const invalid = await handleOpenspecRoute('/openspec: 确认', svc, cfg, {
      workspaceDir: '/ws', checklist, checklistRef: 'projects/ws/checklists/s.md',
    }, 'session_main');
    expect(invalid).toMatchObject({ kind: 'openspec', approved: false, reason: 'policy-approval-store-unavailable' });
    expect((await svc.snapshot()).chains.size).toBe(0);

    const objects = new Map<string, unknown>();
    const artifactStore = {
      async putJson(value: unknown) {
        const sha256 = canonicalDigest(value);
        const ref = { path: `objects/${sha256}.json`, sha256, mediaType: 'application/json', complete: true };
        objects.set(ref.path, structuredClone(value)); return ref;
      },
      async readJson(ref: { path: string }) { return structuredClone(objects.get(ref.path)); },
      async putOutput() { throw new Error('not used'); },
    };
    const approval = await requestPlanningPolicyApproval({
      userQuestions: { ask: async () => ({ answers: [{ id: 'planning-policy-approval', selected: ['批准该执行策略'] }] }) },
      artifactStore, policyCandidate: body, context: { sessionId: 'session_main', repoDir: '/ws/repo' },
      sourceRefs: collectPlanningSourceRefs(checklist),
      impact: { tddPlan: checklist.tddPlan ?? null, tddPreflight: null, runnerScanArtifact: null, capabilities: capabilitySnapshot(), capabilityActions: [], targetBranch: 'feature/contracts' },
      execution: { agent: { session: { id: 'live-main' } } },
    });
    expect(approval.ok).toBe(true);
    if (!approval.ok) return;
    checklist.executionContract = { version: 2, policy: approval.policy, approvalRef: approval.approvalRef };

    const result = await handleOpenspecRoute('/openspec: 确认', svc, cfg, {
      workspaceDir: '/ws/repo', checklist, checklistRef: 'projects/ws/checklists/s.md',
    }, 'session_main', { contractArtifactStore: artifactStore });

    expect(result).toMatchObject({ kind: 'openspec', approved: false, reason: 'execution-contract-v2-closed' });
    const state = await svc.snapshot();
    expect(state.chains.size).toBe(0);
    expect(state.events).toHaveLength(0);

    const acceptanceDir = mkdtempSync(join(tmpdir(), 'pr-v2-admitted-'));
    const acceptanceStore = new FileEventStore(acceptanceDir);
    const acceptanceService = new KanbanService(
      acceptanceStore, undefined, new PlanningScanJournal(join(acceptanceDir, 'planning-journal')), undefined, () => 'acceptance',
    );
    const acceptanceInput = {
      workspaceDir: '/ws/repo', checklist, checklistRef: 'projects/ws/checklists/s.md',
    };
    const mismatchedWorkspace = await handleOpenspecRoute('/openspec: 确认', acceptanceService, cfg, {
      workspaceDir: '/ws/other', checklist, checklistRef: 'projects/ws/checklists/s.md',
    }, 'session_main', {
      contractArtifactStore: artifactStore,
      v2Admission: { mode: 'acceptance' },
    });
    expect(mismatchedWorkspace).toMatchObject({
      kind: 'openspec', approved: false, reason: 'workspace-mismatch',
    });
    expect(acceptanceService.snapshotSync().events).toHaveLength(0);

    const nullBranch = await handleOpenspecRoute('/openspec: 确认', acceptanceService, cfg, acceptanceInput, 'session_main', {
      contractArtifactStore: artifactStore,
      v2Admission: { mode: 'acceptance' },
      assembleTargetBranch: () => null,
    });
    expect(nullBranch).toMatchObject({ approved: false, reason: 'checklist-assembly-invalid' });
    expect(nullBranch.guidance).toContain('targetBranch assembly lost');
    expect(acceptanceService.snapshotSync().events).toHaveLength(0);

    const otherBranch = await handleOpenspecRoute('/openspec: 确认', acceptanceService, cfg, acceptanceInput, 'session_main', {
      contractArtifactStore: artifactStore,
      v2Admission: { mode: 'acceptance' },
      assembleTargetBranch: () => 'release/other',
    });
    expect(otherBranch).toMatchObject({ approved: false, reason: 'checklist-assembly-invalid' });
    expect(otherBranch.guidance).toContain('feature/contracts');
    expect(otherBranch.guidance).toContain('release/other');
    expect(acceptanceService.snapshotSync().events).toHaveLength(0);

    const policyOnlyDir = mkdtempSync(join(tmpdir(), 'pr-v2-policy-only-'));
    const policyOnlyService = new KanbanService(
      new FileEventStore(policyOnlyDir),
      undefined, new PlanningScanJournal(join(policyOnlyDir, 'planning-journal')), undefined, () => 'acceptance',
    );
    const policyOnly = await handleOpenspecRoute('/openspec: 确认', policyOnlyService, cfg, acceptanceInput, 'session_main', {
      contractArtifactStore: artifactStore,
      v2Admission: { mode: 'acceptance' },
    });
    expect(policyOnly).toMatchObject({ kind: 'openspec', approved: false, reason: 'v2-acceptance-service-unavailable' });
    expect(policyOnlyService.snapshotSync().chains.size).toBe(0);
    expect(policyOnlyService.snapshotSync().specCards.size).toBe(0);
    expect(policyOnlyService.snapshotSync().tasks.size).toBe(0);

    const liveAgent = { session: { id: 'live-main' } };
    const assertRejectedWithoutChain = async (
      tag: string,
      userQuestions?: { ask: (request: unknown) => Promise<unknown> },
      signal?: AbortSignal,
      contractStore = artifactStore,
    ) => {
      const dir = mkdtempSync(join(tmpdir(), `pr-v2-${tag}-`));
      const targetService = new KanbanService(
        new FileEventStore(dir), undefined, new PlanningScanJournal(join(dir, 'planning-journal')), undefined, () => 'acceptance',
      );
      const outcome = await handleOpenspecRoute('/openspec: 确认', targetService, cfg, acceptanceInput, 'session_main', {
        contractArtifactStore: contractStore,
        v2Admission: { mode: 'acceptance' },
        userQuestions: userQuestions as never,
        execution: { agent: liveAgent, signal },
      });
      expect(outcome.approved).toBe(false);
      const state = targetService.snapshotSync();
      expect(state.chains.size).toBe(0);
      expect(state.specCards.size).toBe(0);
      expect(state.tasks.size).toBe(0);
      expect(state.events).toHaveLength(0);
      return outcome;
    };
    const declined = await assertRejectedWithoutChain('declined', {
      ask: async () => ({ answers: [{ id: 'v2-chain-acceptance', selected: ['拒绝并保持关闭'] }] }),
    });
    expect(declined.reason).toBe('v2-acceptance-declined');
    const invalidAnswer = await assertRejectedWithoutChain('invalid-answer', {
      ask: async () => ({ answers: [{ id: 'wrong-question', selected: ['确认创建本次受控验收链'] }] }),
    });
    expect(invalidAnswer.reason).toBe('v2-acceptance-invalid-answer');
    const abortedController = new AbortController();
    abortedController.abort(new Error('caller cancelled'));
    const abortedAsk = vi.fn(async () => ({ answers: [{ id: 'v2-chain-acceptance', selected: ['确认创建本次受控验收链'] }] }));
    const aborted = await assertRejectedWithoutChain('aborted', { ask: abortedAsk }, abortedController.signal);
    expect(aborted.reason).toBe('v2-acceptance-cancelled');
    expect(abortedAsk).not.toHaveBeenCalled();
    let promptSignal: AbortSignal | undefined;
    let promptReached!: () => void;
    const promptIsPending = new Promise<void>(resolve => { promptReached = resolve; });
    const inFlightAbortController = new AbortController();
    const inFlightAttempt = assertRejectedWithoutChain('in-flight-abort', {
      ask: async (raw: unknown) => {
        promptSignal = (raw as { signal?: AbortSignal }).signal;
        promptReached();
        return await new Promise<never>((_resolve, reject) => {
          promptSignal?.addEventListener('abort', () => reject(new Error('question cancelled')), { once: true });
        });
      },
    }, inFlightAbortController.signal);
    await promptIsPending;
    inFlightAbortController.abort(new Error('caller cancelled after prompt'));
    const inFlightAborted = await inFlightAttempt;
    expect(inFlightAborted.reason).toBe('v2-acceptance-cancelled');
    expect(promptSignal?.aborted).toBe(true);
    const failingArtifactStore = {
      async putJson(value: unknown) {
        if ((value as { kind?: string })?.kind === 'v2-chain-acceptance') throw new Error('simulated acceptance artifact failure');
        return artifactStore.putJson(value);
      },
      async readJson(ref: { path: string }) { return artifactStore.readJson(ref as never); },
      async putOutput() { throw new Error('not used'); },
    };
    const artifactFailed = await assertRejectedWithoutChain('artifact-io', {
      ask: async () => ({ answers: [{ id: 'v2-chain-acceptance', selected: ['确认创建本次受控验收链'] }] }),
    }, undefined, failingArtifactStore as never);
    expect(artifactFailed.reason).toBe('v2-acceptance-artifact-store-failed');

    const postApprovalAbort = new AbortController();
    const cancelledArtifactStore = {
      async putJson(value: unknown) {
        const ref = await artifactStore.putJson(value);
        if ((value as { kind?: string })?.kind === 'v2-chain-acceptance') postApprovalAbort.abort(new Error('caller cancelled during artifact write'));
        return ref;
      },
      async readJson(ref: { path: string }) { return artifactStore.readJson(ref as never); },
      async putOutput() { throw new Error('not used'); },
    };
    const cancelledAfterApproval = await assertRejectedWithoutChain('post-approval-abort', {
      ask: async () => ({ answers: [{ id: 'v2-chain-acceptance', selected: ['确认创建本次受控验收链'] }] }),
    }, postApprovalAbort.signal, cancelledArtifactStore as never);
    expect(cancelledAfterApproval.reason).toBe('v2-acceptance-cancelled');

    const recoveryDir = mkdtempSync(join(tmpdir(), 'pr-v2-receipt-recovery-'));
    const closedBeforeCommit = new KanbanService(
      new FileEventStore(recoveryDir), undefined,
      new PlanningScanJournal(join(recoveryDir, 'planning-journal')), undefined, () => 'closed',
    );
    const recoveryAsk = vi.fn(async () => ({ answers: [{ id: 'v2-chain-acceptance', selected: ['确认创建本次受控验收链'] }] }));
    const recoveryDeps = {
      contractArtifactStore: artifactStore,
      v2Admission: { mode: 'acceptance' as const },
      userQuestions: { ask: recoveryAsk },
      execution: { agent: liveAgent },
    };
    await expect(handleOpenspecRoute('/openspec: 确认', closedBeforeCommit, cfg, acceptanceInput, 'session_main', recoveryDeps as never))
      .rejects.toThrow(/execution-contract-v2-closed/);
    expect(closedBeforeCommit.snapshotSync().events).toHaveLength(0);
    expect(recoveryAsk).toHaveBeenCalledOnce();
    const recoveredService = new KanbanService(
      new FileEventStore(recoveryDir), undefined,
      new PlanningScanJournal(join(recoveryDir, 'planning-journal')), undefined, () => 'acceptance',
    );
    const replayAsk = vi.fn(async () => { throw new Error('persisted receipt must not ask again'); });
    const recovered = await handleOpenspecRoute('/openspec: 确认', recoveredService, cfg, acceptanceInput, 'session_main', {
      ...recoveryDeps,
      userQuestions: { ask: replayAsk },
    } as never);
    expect(recovered).toMatchObject({ kind: 'openspec', chainId: expect.any(String), specCardId: expect.any(String) });
    expect(replayAsk).not.toHaveBeenCalled();
    expect(recoveredService.snapshotSync().events.filter(event => event.kind === 'chain/created')).toHaveLength(1);

    const controller = new AbortController();
    const acceptanceAsk = vi.fn(async (request: { agent?: unknown; signal?: AbortSignal; questions: Array<{ id: string }> }) => {
      expect(request.agent).toBe(liveAgent);
      expect(request.signal).toBeDefined();
      expect(request.signal?.aborted).toBe(false);
      return { answers: [{ id: 'v2-chain-acceptance', selected: ['确认创建本次受控验收链'] }] };
    });
    const acceptanceDeps = {
      contractArtifactStore: artifactStore,
      v2Admission: { mode: 'acceptance' as const },
      userQuestions: { ask: acceptanceAsk },
      execution: { agent: liveAgent, signal: controller.signal },
    } as never;
    const admitted = await handleOpenspecRoute('/openspec: 确认', acceptanceService, cfg, {
      ...acceptanceInput,
    }, 'session_main', acceptanceDeps);
    expect(admitted).toMatchObject({ kind: 'openspec', chainId: expect.any(String), specCardId: expect.any(String) });
    expect(acceptanceAsk).toHaveBeenCalledOnce();
    const acceptedState = acceptanceService.snapshotSync();
    expect(acceptedState.chains.get(admitted.chainId!)?.executionContractVersion).toBe(2);
    const acceptedCard = acceptedState.specCards.get(admitted.specCardId!)!;
    const identityAttachment = acceptedCard.attachments.find(item => item.name === 'checklist-identity');
    expect(JSON.parse(identityAttachment!.ref)).toEqual({
      version: 1,
      kind: 'checklist-identity',
      ref: acceptanceInput.checklistRef,
      digest: checklistDigestOf(checklist),
      repoSlug: 'ws',
      requirementName: null,
    });
    const acceptanceReceipt = acceptedState.chains.get(admitted.chainId!)?.v2Acceptance;
    expect(acceptanceReceipt).toMatchObject({
      requestId: expect.any(String), receiptDigest: expect.any(String), receiptRef: { complete: true },
    });
    expect(acceptanceReceipt?.receiptRef.sha256).toBe(acceptanceReceipt?.receiptDigest);
    const acceptanceArtifact = objects.get(acceptanceReceipt!.receiptRef.path) as { kind?: string; receipt?: { requestId?: string; source?: string } };
    expect(acceptanceArtifact).toMatchObject({ kind: 'v2-chain-acceptance', receipt: { requestId: acceptanceReceipt?.requestId, source: 'userQuestions' } });
    const acceptanceBinding: V2AcceptanceRequestBinding = {
      sessionId: acceptanceReceipt!.sessionId,
      repoDir: acceptanceReceipt!.repoDir,
      workspaceDir: acceptanceReceipt!.workspaceDir,
      checklistIdentity: acceptanceReceipt!.checklistIdentity,
      requestText: acceptanceReceipt!.requestText,
      policyRef: acceptanceReceipt!.policyRef,
      policyDigest: acceptanceReceipt!.policyDigest,
      approvalDigest: acceptanceReceipt!.approvalDigest,
      artifactIdentity: acceptanceReceipt!.artifactIdentity,
    };
    for (const changed of [
      { ...acceptanceBinding, sessionId: 'other-session' },
      { ...acceptanceBinding, repoDir: '/other', workspaceDir: '/other' },
      { ...acceptanceBinding, policyRef: { ...acceptanceBinding.policyRef, id: 'other-policy' } },
      { ...acceptanceBinding, approvalDigest: 'f'.repeat(64) },
      { ...acceptanceBinding, checklistIdentity: { ...acceptanceBinding.checklistIdentity, digest: 'f'.repeat(64) } },
    ]) {
      expect(await verifyV2ChainAcceptanceArtifact(
        artifactStore, acceptanceReceipt!.receiptRef, changed, acceptanceReceipt!.requestId,
      )).toMatchObject({ ok: false, reason: 'invalid-artifact' });
    }
    expect(acceptedState.contracts?.active.get(admitted.chainId!)?.policyRef)
      .toEqual(approval.policy.ref);
    const policyApprovalEvent = acceptedState.events.find(event => event.chainId === admitted.chainId && event.kind === 'contract/policy-approved');
    expect((policyApprovalEvent?.payload['approval'] as { id?: string } | undefined)?.id).toBe(approval.receipt.id);
    expect(acceptedState.events.filter(event => event.chainId === admitted.chainId).map(event => event.kind).slice(0, 2))
      .toEqual(['chain/created', 'contract/policy-approved']);

    const restartedAcceptanceService = new KanbanService(
      new FileEventStore(acceptanceDir), undefined,
      new PlanningScanJournal(join(acceptanceDir, 'planning-journal')), undefined, () => 'acceptance',
    );
    const duplicate = await handleOpenspecRoute('/openspec: 确认', restartedAcceptanceService, cfg, acceptanceInput, 'session_main', acceptanceDeps);
    expect(duplicate.chainId).toBe(admitted.chainId);
    expect(acceptanceAsk).toHaveBeenCalledOnce();
    expect(restartedAcceptanceService.snapshotSync().events.filter(event => event.kind === 'chain/created')).toHaveLength(1);

    const beforeIdentityReadback = restartedAcceptanceService.snapshotSync();
    const readbackCard = beforeIdentityReadback.specCards.get(admitted.specCardId!)!;
    const readbackIdentity = readbackCard.attachments.find(item => item.name === 'checklist-identity')!;
    beforeIdentityReadback.specCards.set(readbackCard.id, {
      ...readbackCard,
      attachments: [readbackIdentity, { ...readbackIdentity, ref: identityAttachment!.ref + ' ' }],
    });
    const duplicateIdentityService = new Proxy(restartedAcceptanceService, {
      get(target, property, receiver) {
        if (property === 'snapshotSync') return () => beforeIdentityReadback;
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await expect(handleOpenspecRoute(
      '/openspec: 确认', duplicateIdentityService, cfg, acceptanceInput, 'session_main', acceptanceDeps,
    )).rejects.toThrow(/checklist-identity attachment must occur exactly one time/);

    const invalidIdentityDir = mkdtempSync(join(tmpdir(), 'pr-v2-invalid-identity-'));
    const invalidIdentityService = new KanbanService(
      new FileEventStore(invalidIdentityDir), undefined,
      new PlanningScanJournal(join(invalidIdentityDir, 'planning-journal')), undefined, () => 'acceptance',
    );
    const invalidIdentityResult = await handleOpenspecRoute(
      '/openspec: 确认', invalidIdentityService, cfg, {
        ...acceptanceInput,
        checklist: {
          ...checklist,
          clarifications: [{
            ...checklist.clarifications[0]!,
            requirementConfirmation: { version: 77 },
          } as never],
        },
      } as never, 'session_main', acceptanceDeps,
    );
    expect(invalidIdentityResult).toMatchObject({ approved: false, reason: 'checklist-invalid' });
    expect(invalidIdentityService.snapshotSync().events).toHaveLength(0);

    const openService = new KanbanService(
      new FileEventStore(mkdtempSync(join(tmpdir(), 'pr-v2-open-'))),
      undefined, undefined, undefined, () => 'open',
    );
    const openInput = {
      workspaceDir: '/ws/repo', checklist, checklistRef: 'projects/ws/checklists/s.md',
    };
    const missingReadiness = await handleOpenspecRoute(
      '/openspec: 确认', openService, cfg, openInput, 'session_main',
      { contractArtifactStore: artifactStore, v2Admission: { mode: 'open' } },
    );
    expect(missingReadiness).toMatchObject({
      approved: false, reason: 'execution-contract-v2-readiness-required',
    });
    expect(openService.snapshotSync().events).toHaveLength(0);

    const staleReadiness = await handleOpenspecRoute(
      '/openspec: 确认', openService, cfg, openInput, 'session_main',
      {
        contractArtifactStore: artifactStore,
        v2Admission: {
          mode: 'open',
          resolveReadiness: async request => ({
            policyDigest: request.policyDigest,
            approvalDigest: request.approvalDigest,
            artifactIdentity: request.artifactIdentity,
            currentArtifactDigest: request.artifactIdentity,
            checkedAt: request.requestedAt - 600_000,
            expiresAt: request.requestedAt + 60_000,
            complete: true,
            missingCapabilities: [],
          }),
        },
      },
    );
    expect(staleReadiness).toMatchObject({
      approved: false, reason: 'execution-contract-v2-readiness-required',
    });
    expect(openService.snapshotSync().events).toHaveLength(0);

    const ready = await handleOpenspecRoute(
      '/openspec: 确认', openService, cfg, openInput, 'session_main',
      {
        contractArtifactStore: artifactStore,
        v2Admission: {
          mode: 'open',
          resolveReadiness: async request => ({
            policyDigest: request.policyDigest,
            approvalDigest: request.approvalDigest,
            artifactIdentity: request.artifactIdentity,
            currentArtifactDigest: request.artifactIdentity,
            checkedAt: request.requestedAt,
            expiresAt: request.requestedAt + 60_000,
            complete: true,
            missingCapabilities: [],
          }),
        },
      },
    );
    expect(ready.chainId).toEqual(expect.any(String));
    expect(openService.snapshotSync().chains.get(ready.chainId!)?.executionContractVersion).toBe(2);
  });

  it('v2: /openspec: 清单 targetBranch → 规格卡真源字段落库（缺省 null）', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr2b-'))));
    const mkChecklist = (targetBranch?: string): PlanningChecklist => ({
      spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
      manifest: { repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] },
      clarifications: [{ q: '执行范围?', a: '按清单实现；字段与测试范围均已冻结' }], doubts: [],
      sources: [{ type: 'TAPD', url: 'https://tapd.cn/123', note: '需求单' }], prdCollection: [],
      tddPlan: TDD_PLAN,
      capabilities: capabilitySnapshot(),
      ...(targetBranch !== undefined ? { targetBranch } : {}),
    });
    OPENSPEC_FIRST_CARD.timeoutMs = 20; OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    const r1 = await handleOpenspecRoute('/openspec: 确认', svc, cfg, { workspaceDir: '/ws', checklist: mkChecklist('release/1.0'), checklistRef: 'projects/ws/checklists/s.md' }, 'session_main');
    expect((await svc.snapshot()).specCards.get(r1.specCardId!)!.targetBranch).toBe('release/1.0');
    const r2 = await handleOpenspecRoute('/openspec: 确认', svc, cfg, { workspaceDir: '/ws', checklist: mkChecklist(), checklistRef: 'projects/ws/checklists/s.md' }, 'session_main');
    expect((await svc.snapshot()).specCards.get(r2.specCardId!)!.targetBranch).toBeNull();
  });

  it('新链缺 tddPlan → 拒绝建链并指回需求澄清', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr-ver1-'))));
    const { tddPlan: _omit, ...noPlan } = planChecklist();
    const r = await handleOpenspecRoute('/openspec: 确认', svc, cfg, {
      workspaceDir: '/ws', checklist: noPlan as PlanningChecklist, checklistRef: 'projects/ws/checklists/s.md',
    }, 'session_main');
    expect(r.approved).toBe(false);
    expect(r.reason).toBe('clarification-incomplete: tdd-plan');
    expect(r.guidance).toContain('/plan:');
    const state = await svc.snapshot();
    expect(state.chains.size).toBe(0);
    expect(state.events.length).toBe(0);
  });

  it('新链 docsOnly 计划 → 规格卡携带 tddPlan（不用解析基线）', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr-ver2-'))));
    OPENSPEC_FIRST_CARD.timeoutMs = 20; OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    const r = await handleOpenspecRoute('/openspec: 确认', svc, cfg, {
      workspaceDir: '/ws', checklist: planChecklist(), checklistRef: 'projects/ws/checklists/s.md',
    }, 'session_main');
    expect(r.approved).not.toBe(false);
    const card = (await svc.snapshot()).specCards.get(r.specCardId!)!;
    expect(card.tddPlan).toEqual(TDD_PLAN);
    expect(card.baselineSha).toBeNull();
  });

  it('/openspec 建链前复核 TDD 计划；预检冲突时不得创建空链', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr-tdd-preflight-'))));
    const preflightTddPlan = vi.fn(async () => ({
      ok: false as const,
      code: 'tdd-source-unverified' as const,
      reason: 'package.json baseline does not prove the selected command',
    }));
    const result = await handleOpenspecRoute('/openspec: 确认', svc, cfg, {
      workspaceDir: '/ws', checklist: planChecklist(), checklistRef: 'projects/ws/checklists/s.md',
    }, 'session_main', { preflightTddPlan });
    expect(result.approved).toBe(false);
    expect(result.reason).toBe('tdd-source-unverified');
    expect(result.guidance).toContain('package.json baseline');
    expect(preflightTddPlan).toHaveBeenCalledWith('/ws/repo', null, TDD_PLAN, null);
    expect((await svc.snapshot()).chains.size).toBe(0);
  });

  it('existingRunner 解析不到基线 → 拒绝建卡；plan 形态允许无基线（bootstrap 建 source）', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr-ver3-'))));
    OPENSPEC_FIRST_CARD.timeoutMs = 20; OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    const runnerChecklist = {
      ...planChecklist(),
      tddPlan: {
        version: 1 as const, mode: 'tdd' as const,
        existingRunner: {
          runner: 'vitest', command: ['npx', 'vitest', 'run'], source: 'package.json#devDependencies.vitest',
          testPattern: ['tests/**/*.spec.ts'], evidence: ['package.json#scripts.test'],
        },
      },
    };
    const rejected = await handleOpenspecRoute('/openspec: 确认', svc, cfg, {
      workspaceDir: '/ws', checklist: runnerChecklist, checklistRef: 'projects/ws/checklists/s.md',
    }, 'session_main', { resolveBaseline: async () => null });
    expect(rejected.approved).toBe(false);
    expect(rejected.reason).toBe('baseline-unresolved');
    expect((await svc.snapshot()).chains.size).toBe(0);

    const planChecklistWithBootstrap = {
      ...planChecklist(),
      tddPlan: {
        version: 1 as const, mode: 'tdd' as const,
        plan: {
          runner: 'vitest', command: ['npx', 'vitest', 'run', '{testFile}'],
          source: 'package.json#devDependencies.vitest', devDependencies: { vitest: '^3' },
          writeFiles: [], testFiles: ['tests/a.spec.ts'], testSkeleton: 'tests/a.spec.ts',
          installCommand: ['npm', 'install', '--save-dev', 'vitest@^3'], probeCommand: ['npx', 'vitest', '--version'],
        },
      },
    };
    const accepted = await handleOpenspecRoute('/openspec: 确认', svc, cfg, {
      workspaceDir: '/ws', checklist: planChecklistWithBootstrap, checklistRef: 'projects/ws/checklists/s.md',
    }, 'session_main', { resolveBaseline: async () => null });
    expect(accepted.approved).not.toBe(false);
    expect((await svc.snapshot()).specCards.get(accepted.specCardId!)!.baselineSha).toBeNull();
  });

  it('workspace-unknown 护栏：workspaceDir 缺失时 fail-fast，禁止建链建卡', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr3-'))));
    const checklist: PlanningChecklist = {
      spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
      manifest: { repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] },
      clarifications: [{ q: '执行范围?', a: '按清单实现；字段与测试范围均已冻结' }], doubts: [],
      sources: [{ type: 'TAPD', url: 'https://tapd.cn/123', note: '需求单' }], prdCollection: [],
      tddPlan: TDD_PLAN,
      capabilities: capabilitySnapshot(),
    };
    for (const ws of [null, '', '   ']) {
      const r = await handleOpenspecRoute('/openspec: 确认', svc, cfg, { workspaceDir: ws, checklist, checklistRef: 'projects/checklists/session_main.md' }, 'session_main');
      expect(r.kind).toBe('openspec');
      expect(r.approved).toBe(false);
      expect(r.reason).toBe('workspace-unknown');
      expect(r.guidance).toContain('/plan:');
      expect(r.chainId).toBeUndefined();
      expect(r.specCardId).toBeUndefined();
    }
    const state = await svc.snapshot();
    expect(state.chains.size).toBe(0);
    expect(state.specCards.size).toBe(0);
    expect(state.tasks.size).toBe(0);
    expect(state.events.length).toBe(0); // 零事件：未产生任何链/卡副作用
  });

  it('detects learning prefix (default and custom)', () => {
    expect(parsePrefix('/learning 优化登录', cfg).kind).toBe('learning');
    expect(parsePrefix('/learning 优化登录', cfg).rest).toContain('优化登录');
    expect(parsePrefix('/learning 优化登录', { plan: '/plan:', openspec: '/openspec:', learning: '/沉淀:', send: '/sms' }).kind).toBe('none');
    expect(parsePrefix('/沉淀: x', { plan: '/plan:', openspec: '/openspec:', learning: '/沉淀:', send: '/sms' }).kind).toBe('learning');
  });

  it('detects send prefix (/sms)：bare、blocked 子命令、自定义前缀', () => {
    expect(parsePrefix('/sms', cfg).kind).toBe('send');
    expect(parsePrefix('/sms', cfg).rest).toBe('');
    expect(parsePrefix('/sms blocked ch_1', cfg).kind).toBe('send');
    expect(parsePrefix('/sms blocked ch_1', cfg).rest).toBe('blocked ch_1');
    expect(parsePrefix('/sms ch_9abc', cfg).rest).toBe('ch_9abc');
    const custom = { ...cfg, send: '/短信' };
    expect(parsePrefix('/短信 x', custom).kind).toBe('send');
    expect(parsePrefix('/sms x', custom).kind).toBe('none');
  });

  it('/learning 精确 chainId → brief + guidance（零副作用）', async () => {
    const svc = v2FixtureService(new FileEventStore(mkdtempSync(join(tmpdir(), 'lr1-'))));
    const chain = await svc.createChain({ title: '【需求】A', ownerSessionId: 'session_main' }, 'human');
    const r = await handleLearningRoute('/learning ' + chain.id, svc, cfg, 'session_main');
    expect(r.kind).toBe('learning');
    expect(r.chainId).toBe(chain.id);
    expect(r.brief).toContain('【需求】A');
    expect(r.guidance).toContain('planning_learning_save');
    expect((await svc.snapshot()).chains.size).toBe(1); // 零副作用：不新建链
  });

  it('/learning 空 rest → 最近链', async () => {
    const svc = v2FixtureService(new FileEventStore(mkdtempSync(join(tmpdir(), 'lr2-'))));
    await svc.createChain({ title: '【需求】B', ownerSessionId: 'session_main' }, 'human');
    const r = await handleLearningRoute('/learning', svc, cfg, 'session_main');
    expect(r.kind).toBe('learning');
    expect(r.chainId).toBeDefined();
  });

  it('/learning 歧义 → 候选列表（不猜）；无匹配 → 错误文本（不 throw）', async () => {
    const svc = v2FixtureService(new FileEventStore(mkdtempSync(join(tmpdir(), 'lr3-'))));
    const c1 = await svc.createChain({ title: '【需求】X', ownerSessionId: 'session_main' }, 'human');
    await svc.createSpecCard(c1.id, { problem: '同问题', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
    const c2 = await svc.createChain({ title: '【需求】Y', ownerSessionId: 'session_main' }, 'human');
    await svc.createSpecCard(c2.id, { problem: '同问题', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
    const r = await handleLearningRoute('/learning 同问题', svc, cfg, 'session_main') as { error?: string; guidance?: string };
    expect(r.error).toBe('chain-ambiguous');
    expect(r.guidance).toContain(c1.id);
    expect(r.guidance).toContain(c2.id);
    const miss = await handleLearningRoute('/learning 没有这条链', svc, cfg, 'session_main') as { error?: string };
    expect(miss.error).toBe('chain-not-found');
  });
});

describe('/openspec: 同步等首卡（防线D）', () => {
  afterEach(() => { Object.assign(OPENSPEC_FIRST_CARD, FIRST_CARD_DEFAULTS); });

  function freshChecklist(): PlanningChecklist {
    return {
      spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
      manifest: { repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] },
      clarifications: [{ q: '执行范围?', a: '按清单实现；字段与测试范围均已冻结' }], doubts: [],
      sources: [{ type: 'TAPD', url: 'https://tapd.cn/123', note: '需求单' }], prdCollection: [],
      tddPlan: TDD_PLAN,
      capabilities: capabilitySnapshot(),
    };
  }

  it('V 建卡后返回 firstCard={taskId,status}', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr4-'))));
    // 短轮询快速收敛；timeoutMs 留足余量等 10ms 后的建卡动作
    OPENSPEC_FIRST_CARD.timeoutMs = 5_000; OPENSPEC_FIRST_CARD.pollIntervalMs = 2;
    const p = handleOpenspecRoute('/openspec: 确认', svc, cfg, { workspaceDir: '/ws/main', checklist: freshChecklist(), checklistRef: 'projects/ws/checklists/session_main.md' }, 'session_main');
    // 模拟 V 稍后建卡：链由 handleOpenspecRoute 创建（waitFirstCard 之前），重试等链出现后建首张 p 卡
    const t0 = Date.now();
    const createCardOnceChainExists = async (): Promise<void> => {
      const chainId = [...(await svc.snapshot()).chains.keys()][0];
      if (!chainId) {
        if (Date.now() - t0 >= 4_000) return;
        await new Promise((r) => setTimeout(r, 2));
        return createCardOnceChainExists();
      }
      await svc.createTask({ chainId, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
    };
    setTimeout(() => { void createCardOnceChainExists(); }, 10);
    const r = await p;
    expect(r.approved).not.toBe(false);
    expect(r.firstCard).toBeDefined();
    expect('taskId' in r.firstCard! && r.firstCard.taskId).toBeTruthy();
    expect('status' in r.firstCard! && r.firstCard.status).toBe('todo');
  });

  it('超时 fail-open：返回 firstCard={pending:true}，不抛错', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr5-'))));
    const prev = { ...OPENSPEC_FIRST_CARD };
    OPENSPEC_FIRST_CARD.timeoutMs = 15; OPENSPEC_FIRST_CARD.pollIntervalMs = 2;
    try {
      const r = await handleOpenspecRoute('/openspec: 确认', svc, cfg, { workspaceDir: '/ws/main', checklist: freshChecklist(), checklistRef: 'projects/ws/checklists/session_main.md' }, 'session_main');
      expect(r.approved).not.toBe(false);
      expect(r.firstCard).toEqual({ pending: true });
    } finally { Object.assign(OPENSPEC_FIRST_CARD, prev); }
  });
});

describe('/openspec: 只读冻结的能力快照（不探测、不安装、不提问）', () => {
  afterEach(() => { Object.assign(OPENSPEC_FIRST_CARD, FIRST_CARD_DEFAULTS); });

  it('清单缺 capabilities → 拒绝建链（clarification-incomplete: capabilities），文案指回澄清', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr-cap0-'))));
    const { capabilities: _omit, ...legacy } = planChecklist();
    const r = await handleOpenspecRoute('/openspec: 确认', svc, cfg, {
      workspaceDir: '/ws', checklist: legacy as PlanningChecklist, checklistRef: 'projects/ws/checklists/s.md',
    }, 'session_main');
    expect(r.kind).toBe('openspec');
    expect(r.approved).toBe(false);
    expect(r.reason).toBe('clarification-incomplete: capabilities');
    expect(r.guidance).toContain('/plan:');
    expect(r.guidance).toContain('planning_checklist_save');
    const state = await svc.snapshot();
    expect(state.chains.size).toBe(0);
    expect(state.events.length).toBe(0);
  });

  it('degraded 快照 → 链照常建立并原子冻结，安装/降级动作不进链', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr-cap1-'))));
    const frozen = capabilitySnapshot({
      openspec: { layout: false, validator: 'local', state: 'degraded' },
      mcp: { tapd: true, semble: false, codegraph: false },
    });
    OPENSPEC_FIRST_CARD.timeoutMs = 20; OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    const r = await handleOpenspecRoute('/openspec: 确认', svc, cfg, {
      workspaceDir: '/ws', checklist: { ...planChecklist(), capabilities: frozen }, checklistRef: 'projects/ws/checklists/s.md',
    }, 'session_main');
    expect(r.approved).not.toBe(false);
    expect(r.capability).toEqual(frozen);
    const state = await svc.snapshot();
    const chain = state.chains.get(r.chainId!)!;
    expect(chain.capabilities).toEqual(frozen);
    expect(JSON.stringify(chain.capabilities)).not.toContain('actions');
    const created = state.events.find((e) => e.kind === 'chain/created' && e.chainId === r.chainId)!;
    expect(created.payload['capabilities']).toEqual(frozen);
    expect(vi.mocked(createCapabilityProbe)).not.toHaveBeenCalled();
  });

  it('hard 依赖缺失（blocked 快照）→ capability-required 且零副作用', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr-cap2-'))));
    const frozen = capabilitySnapshot({ presets: { registered: [], state: 'blocked' } });
    const r = await handleOpenspecRoute('/openspec: 确认', svc, cfg, {
      workspaceDir: '/ws', checklist: { ...planChecklist(), capabilities: frozen }, checklistRef: 'projects/ws/checklists/s.md',
    }, 'session_main');
    expect(r.kind).toBe('openspec');
    expect(r.approved).toBe(false);
    expect(r.reason).toBe('capability-required');
    expect(r.guidance).toContain('preset');
    const state = await svc.snapshot();
    expect(state.chains.size).toBe(0);
    expect(state.events.length).toBe(0);
    expect(vi.mocked(createCapabilityProbe)).not.toHaveBeenCalled();
  });

  it('建卡复制链快照到 Task.capabilities', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr-cap4-'))));
    OPENSPEC_FIRST_CARD.timeoutMs = 20; OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    const frozen = capabilitySnapshot();
    const r = await handleOpenspecRoute('/openspec: 确认', svc, cfg, {
      workspaceDir: '/ws', checklist: { ...planChecklist(), capabilities: frozen }, checklistRef: 'projects/ws/checklists/s.md',
    }, 'session_main');
    const task = await svc.createTask({ chainId: r.chainId!, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
    expect(task.capabilities).toEqual(frozen);
    const state = await svc.snapshot();
    expect(state.tasks.get(task.id)!.capabilities).toEqual(frozen);
  });
});

