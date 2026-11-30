import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  classifyLegacyChain,
  type ChainClassBoardFacts,
  type ChainClassContractFacts,
  type ChainClassHistoryFacts,
  type ChainClassRuntimeFacts,
  type LegacyChainClassificationInput,
  type LegacyExecutionGateInput,
} from '../../src/domain/legacy-execution-gate.js';
import * as legacyExecutionGate from '../../src/domain/legacy-execution-gate.js';
import type { Chain, Task } from '../../src/domain/types.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { PlanningScanJournal } from '../../src/services/planning-scan-journal.js';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { approvedPolicyAdmission, persistFixtureAcceptanceDecision } from '../helpers/v2-admission-fixture.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';

function board(overrides: Partial<ChainClassBoardFacts> = {}): ChainClassBoardFacts {
  return {
    chainId: 'ch_1', finalStatus: 'completed', executionContractVersion: null,
    checklistContractVersion: null, v2Acceptance: null, finalStatusSeq: 100,
    finalStatusKind: 'chain/completed', tasks: [{ taskId: 't_1', finalStatus: 'done', heartbeats: [] }],
    acceptanceActivityPresent: false, ...overrides,
  };
}

function legacyFacts(overrides: Partial<LegacyChainClassificationInput> = {}): LegacyChainClassificationInput {
  return {
    board: board(),
    history: {
      creationProtocol: {
        executionContractVersion: null, checklistContractVersion: null,
        v2AcceptanceOnCreation: false, trustedAdmissionEvidence: false, legacyCreationProven: true,
      },
      terminalEvent: { seq: 100, kind: 'chain/completed' }, laterExecutionFacts: [],
      postTerminalHeartbeat: false, postTerminalAttempt: false, postTerminalSession: false,
      postTerminalPublication: false, postTerminalAcceptance: false,
      taskHistory: [{ taskId: 't_1', finalStatus: 'done', terminalHistory: [{ seq: 99, kind: 'task/completed' }], failureHistory: [] }],
      oldPolicyVersion: null,
    },
    ...overrides,
  };
}

function v2Facts(overrides: Partial<LegacyChainClassificationInput> = {}): LegacyChainClassificationInput {
  const base: LegacyChainClassificationInput = {
    board: board({
      finalStatus: 'planning', executionContractVersion: 2, checklistContractVersion: 1,
      v2Acceptance: null, finalStatusSeq: null, finalStatusKind: null,
      tasks: [{ taskId: 't_1', finalStatus: 'todo', heartbeats: [] }],
    }),
    history: {
      creationProtocol: {
        executionContractVersion: 2, checklistContractVersion: 1,
        v2AcceptanceOnCreation: false, trustedAdmissionEvidence: true,
        legacyCreationProven: false, openModeAdmission: true,
      },
      terminalEvent: null, laterExecutionFacts: [], postTerminalHeartbeat: false,
      postTerminalAttempt: false, postTerminalSession: false, postTerminalPublication: false,
      postTerminalAcceptance: false,
      taskHistory: [{ taskId: 't_1', finalStatus: 'todo', terminalHistory: [], failureHistory: [] }],
      oldPolicyVersion: 10,
    },
  };
  return { ...base, ...overrides, board: { ...base.board, ...overrides.board } };
}

interface LiveGateFixture {
  service: KanbanService;
  acceptedService: KanbanService;
  v2ChainId: string;
  v2TaskId: string;
  acceptedChainId: string;
  legacyChainId: string;
  terminalLegacyChainId: string;
  terminalLegacyTaskId: string;
  unknownChainId: string;
  dispose(): void;
}

async function createLiveGateFixture(): Promise<LiveGateFixture> {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-gate-live-'));
  const store = new FileEventStore(dir);
  const service = new KanbanService(store, undefined, undefined, undefined, () => 'open');
  const contract = contractFixture();
  const originalApproval = contract.index.approvals.get('approval-a')!;
  const approval = {
    ...originalApproval,
    context: { kind: 'planning' as const, sessionId: 'gate-owner', repoDir: contract.tempDir },
  };
  const policy = {
    ...contract.policy,
    ref: { ...contract.policy.ref, id: 'gate-policy' },
    sourceRefs: [approval.id],
  };
  const admission = approvedPolicyAdmission(policy, approval, 'open');
  const v2Chain = await service.createChain({
    title: 'persisted legal V2',
    ownerSessionId: 'gate-owner',
    workspaceDir: contract.tempDir,
    checklistContractVersion: 1,
    executionContractVersion: 2,
    v2Admission: admission.v2Admission,
    approvedPolicy: admission.approvedPolicy,
  }, 'human');
  const idempotencyKey = `planning:${canonicalDigest(approval)}`;
  const specCard = await service.createSpecCard(v2Chain.id, {
    problem: 'Persisted V2 gate fixture',
    solution: 'Create from formal open-mode admission',
    user_stories: [],
    impl_decisions: [],
    testing: 'Exercise the live gate',
    out_of_scope: 'No other behavior',
  }, 'human', undefined, undefined, undefined, idempotencyKey);
  await service.approveSpecCard(specCard.id, 'human', idempotencyKey);

  const legacyChain = await service.createChain({
    title: 'persisted legacy',
    ownerSessionId: 'legacy-owner',
    workspaceDir: contract.tempDir,
  }, 'human');
  const legacyCard = await service.createSpecCard(legacyChain.id, {
    problem: 'Legacy gate fixture',
    solution: 'Use the legacy lifecycle',
    user_stories: [],
    impl_decisions: [],
    testing: 'Exercise refusal',
    out_of_scope: 'No other behavior',
  }, 'human');
  await service.approveSpecCard(legacyCard.id, 'human');
  const v2Task: Task = {
    id: 't_gate_v2', chainId: v2Chain.id, title: 'persisted legal V2 task', body: '',
    assignee: 'd', status: 'todo', mode: 'execute', priority: 1, parents: [], children: [],
    createdBy: 'human', attempts: 0, heartbeats: [], sessionId: 'kbn-t_gate_v2',
    reworkOfTaskId: null, resumeSessionId: null, reviewAttempt: 0,
    reviewStatus: 'not-required', capabilities: null,
  };
  await store.append({
    chainId: v2Chain.id, taskId: v2Task.id, kind: 'task/created',
    payload: v2Task as unknown as Record<string, unknown>, author: 'human', at: Date.now(),
  });
  const terminalLegacyChainId = 'ch_gate_terminal_legacy';
  const terminalLegacyTaskId = 't_gate_terminal_legacy';
  await store.append({
    chainId: terminalLegacyChainId, taskId: null, kind: 'chain/created',
    payload: {
      id: terminalLegacyChainId, title: 'terminal legacy', ownerSessionId: 'legacy-owner',
      workspaceDir: contract.tempDir, rootTaskId: terminalLegacyTaskId, specCardId: null,
      createdAt: 1,
    },
    author: 'human', at: 1,
  });
  await store.append({
    chainId: terminalLegacyChainId, taskId: null, kind: 'chain/executing',
    payload: {}, author: 'human', at: 2,
  });
  const terminalTask: Task = {
    id: terminalLegacyTaskId, chainId: terminalLegacyChainId, title: 'terminal task', body: '',
    assignee: 'd', status: 'running', mode: 'execute', priority: 1, parents: [], children: [],
    createdBy: 'human', attempts: 0, heartbeats: [], sessionId: 'kbn-t_gate_terminal_legacy',
    reworkOfTaskId: null, resumeSessionId: null, reviewAttempt: 0,
    reviewStatus: 'not-required', capabilities: null,
  };
  await store.append({
    chainId: terminalLegacyChainId, taskId: terminalTask.id, kind: 'task/created',
    payload: terminalTask as unknown as Record<string, unknown>, author: 'human', at: 3,
  });
  await store.append({
    chainId: terminalLegacyChainId, taskId: terminalTask.id, kind: 'task/completed',
    payload: { summary: 'completed', metadata: {}, completedAt: 4 }, author: 'd', at: 4,
  });
  await store.append({
    chainId: terminalLegacyChainId, taskId: null, kind: 'chain/completed',
    payload: { mergeSkipped: true }, author: 'system', at: 5,
  });

  const unknownChainId = 'ch_gate_unknown_protocol';
  await store.append({
    chainId: unknownChainId, taskId: null, kind: 'chain/created',
    payload: {
      id: unknownChainId, title: 'unknown protocol', ownerSessionId: 'unknown-owner',
      workspaceDir: contract.tempDir, executionContractVersion: 2, checklistContractVersion: null,
      createdAt: 6,
    },
    author: 'human', at: 6,
  });
  await store.append({
    chainId: unknownChainId, taskId: null, kind: 'chain/executing',
    payload: {}, author: 'human', at: 7,
  });
  await service.snapshot();

  const acceptedDir = mkdtempSync(join(tmpdir(), 'legacy-gate-accepted-v2-'));
  const acceptedStore = new FileEventStore(acceptedDir);
  const acceptedArtifacts = new MemoryExecutionArtifacts();
  const acceptedService = new KanbanService(
    acceptedStore, undefined, new PlanningScanJournal(join(acceptedDir, 'planning-journal')),
    undefined, () => 'acceptance',
  );
  acceptedService.setContractArtifactStore(acceptedArtifacts);
  const acceptedContract = contractFixture();
  const acceptedOriginalApproval = acceptedContract.index.approvals.get('approval-a')!;
  const acceptedApproval = {
    ...acceptedOriginalApproval,
    context: { kind: 'planning' as const, sessionId: 'accepted-gate-owner', repoDir: acceptedContract.tempDir },
  };
  const acceptedPolicy = {
    ...acceptedContract.policy,
    ref: { ...acceptedContract.policy.ref, id: 'accepted-gate-policy' },
    sourceRefs: [acceptedApproval.id],
  };
  const acceptedAdmission = approvedPolicyAdmission(acceptedPolicy, acceptedApproval, 'acceptance');
  await persistFixtureAcceptanceDecision(acceptedService, acceptedAdmission.v2Admission, acceptedArtifacts);
  const acceptedChain = await acceptedService.createChain({
    title: 'persisted acceptance V2',
    ownerSessionId: 'accepted-gate-owner',
    workspaceDir: acceptedContract.tempDir,
    checklistContractVersion: 1,
    executionContractVersion: 2,
    v2Admission: acceptedAdmission.v2Admission,
    approvedPolicy: acceptedAdmission.approvedPolicy,
  }, 'human');
  const acceptedIdempotencyKey = acceptedAdmission.v2Admission.acceptance!.requestId;
  const acceptedCard = await acceptedService.createSpecCard(acceptedChain.id, {
    problem: 'Persisted acceptance V2 gate fixture',
    solution: 'Create from formal acceptance-mode admission',
    user_stories: [],
    impl_decisions: [],
    testing: 'Exercise accepted V2 gate',
    out_of_scope: 'No other behavior',
  }, 'human', undefined, undefined, undefined, acceptedIdempotencyKey);
  await acceptedService.approveSpecCard(acceptedCard.id, 'human', acceptedIdempotencyKey);

  return {
    service,
    acceptedService,
    v2ChainId: v2Chain.id,
    v2TaskId: v2Task.id,
    acceptedChainId: acceptedChain.id,
    legacyChainId: legacyChain.id,
    terminalLegacyChainId,
    terminalLegacyTaskId,
    unknownChainId,
    dispose() {
      rmSync(dir, { recursive: true, force: true });
      rmSync(acceptedDir, { recursive: true, force: true });
      void contract.dispose();
      void acceptedContract.dispose();
    },
  };
}

let gateFixture: LiveGateFixture;
beforeEach(async () => { gateFixture = await createLiveGateFixture(); });
afterEach(() => { gateFixture?.dispose(); });

describe('classifyLegacyChain', () => {
  it('T01 classifies complete terminal legacy from durable facts', () => {
    expect(classifyLegacyChain(legacyFacts())).toMatchObject({ class: 'complete-terminal-read-only', reason: 'legacy-complete-terminal' });
  });
  it('T02 treats an unresolved task as abnormal unfinished legacy', () => {
    const facts = legacyFacts({
      board: board({ tasks: [{ taskId: 't_1', finalStatus: 'running', heartbeats: [] }] }),
      history: { ...legacyFacts().history!, taskHistory: [{ taskId: 't_1', finalStatus: 'running', terminalHistory: [], failureHistory: [] }] },
    });
    expect(classifyLegacyChain(facts).class).toBe('abnormal-unfinished');
  });
  it('T03 treats a later execution fact as abnormal unfinished legacy', () => {
    expect(classifyLegacyChain(legacyFacts({ history: { ...legacyFacts().history!, laterExecutionFacts: [{ seq: 101, kind: 'task/claimed' }] } })).class).toBe('abnormal-unfinished');
  });
  it('T04 treats a post-terminal heartbeat as abnormal unfinished legacy', () => {
    expect(classifyLegacyChain(legacyFacts({ history: { ...legacyFacts().history!, postTerminalHeartbeat: true } })).class).toBe('abnormal-unfinished');
  });
  it('T05 treats a current active attempt as abnormal unfinished legacy', () => {
    const runtime: ChainClassRuntimeFacts = { adopted: false, activeAttempts: ['at_1'], reservedAttempts: [], launches: [], currentTargets: [], interruptions: [], retrySchedules: [], finalizationPending: false, completionIntentsPending: false, deliveryAnchorsActive: false };
    expect(classifyLegacyChain(legacyFacts({ runtime })).class).toBe('abnormal-unfinished');
  });
  it('T06 treats a current interruption as abnormal unfinished legacy', () => {
    const runtime: ChainClassRuntimeFacts = { adopted: false, activeAttempts: [], reservedAttempts: [], launches: [], currentTargets: [], interruptions: ['int_1'], retrySchedules: [], finalizationPending: false, completionIntentsPending: false, deliveryAnchorsActive: false };
    expect(classifyLegacyChain(legacyFacts({ runtime })).class).toBe('abnormal-unfinished');
  });
  it('T07 treats an uncertain publication as abnormal unfinished legacy', () => {
    const contracts: ChainClassContractFacts = { adopted: false, activePolicyRef: null, activePlanRef: null, publicationRecords: [{ taskId: 't_1', resultKnown: false, uncertain: true }], pendingPublicationUncertain: true, pendingRunsPresent: false, technicalRecoveryPresent: false };
    expect(classifyLegacyChain(legacyFacts({ contracts })).class).toBe('abnormal-unfinished');
  });
  it('T08 treats post-terminal acceptance as abnormal unfinished legacy', () => {
    expect(classifyLegacyChain(legacyFacts({ board: board({ acceptanceActivityPresent: true }), history: { ...legacyFacts().history!, postTerminalAcceptance: true } })).class).toBe('abnormal-unfinished');
  });
  it('T09 classifies awaiting merge confirmation legacy as abnormal', () => {
    expect(classifyLegacyChain(legacyFacts({ board: board({ finalStatus: 'awaiting-merge-confirm' }), history: { ...legacyFacts().history!, terminalEvent: null } })).class).toBe('abnormal-unfinished');
  });
  it('T10 classifies executing legacy as abnormal and never wakes V2', () => {
    const facts = legacyFacts({ board: board({ finalStatus: 'executing' }), history: { ...legacyFacts().history!, terminalEvent: null } });
    expect(classifyLegacyChain(facts).class).toBe('abnormal-unfinished');
  });
  it('T11 classifies acceptance-created V2 as old V2 legal', () => {
    const facts = v2Facts({
      board: board({ finalStatus: 'planning', executionContractVersion: 2, checklistContractVersion: 1, v2Acceptance: { requestId: 'req' } as never, finalStatusSeq: null, finalStatusKind: null, tasks: [{ taskId: 't_1', finalStatus: 'todo', heartbeats: [] }] }),
      history: { ...v2Facts().history!, creationProtocol: { executionContractVersion: 2, checklistContractVersion: 1, v2AcceptanceOnCreation: true, trustedAdmissionEvidence: true, legacyCreationProven: false, openModeAdmission: false }, oldPolicyVersion: 10 },
    });
    expect(classifyLegacyChain(facts)).toMatchObject({ class: 'old-v2-legal', reason: 'v2-creation-protocol' });
  });
  it('T12 classifies open-mode V2 without acceptance as old V2 legal', () => {
    expect(classifyLegacyChain(v2Facts())).toMatchObject({ class: 'old-v2-legal', reason: 'v2-creation-protocol' });
  });
  it('T13 ignores old policy=10 when classifying V2', () => {
    expect(classifyLegacyChain(v2Facts()).class).toBe('old-v2-legal');
  });
  it('T14 keeps V2 class when current interruptions exist', () => {
    const runtime: ChainClassRuntimeFacts = { adopted: true, activeAttempts: [], reservedAttempts: [], launches: [], currentTargets: [], interruptions: ['int_1'], retrySchedules: [], finalizationPending: false, completionIntentsPending: false, deliveryAnchorsActive: false };
    expect(classifyLegacyChain(v2Facts({ runtime })).class).toBe('old-v2-legal');
  });
  it('T15 refuses incomplete V2 creation proof as unknown', () => {
    const facts = v2Facts({
      board: board({ executionContractVersion: 2, checklistContractVersion: null, finalStatus: 'planning', finalStatusSeq: null, finalStatusKind: null, tasks: [{ taskId: 't_1', finalStatus: 'todo', heartbeats: [] }] }),
      history: { ...v2Facts().history!, creationProtocol: { executionContractVersion: 2, checklistContractVersion: null, v2AcceptanceOnCreation: false, trustedAdmissionEvidence: false, legacyCreationProven: false, openModeAdmission: false } },
    });
    expect(classifyLegacyChain(facts)).toMatchObject({ class: 'unknown', reason: 'unknown-insufficient-facts' });
  });
  it('T16 refuses missing creation proof as unknown', () => {
    const facts = v2Facts({ history: { ...v2Facts().history!, creationProtocol: { executionContractVersion: null, checklistContractVersion: null, v2AcceptanceOnCreation: false, trustedAdmissionEvidence: false, legacyCreationProven: false, openModeAdmission: false } } });
    expect(classifyLegacyChain(facts).class).toBe('unknown');
  });
  it('T17 rejects contradictory task identity as unknown', () => {
    const facts = legacyFacts({ board: board({ tasks: [{ taskId: 't_2', finalStatus: 'done', heartbeats: [] }] }), history: { ...legacyFacts().history!, taskHistory: [{ taskId: 't_2', finalStatus: 'done', terminalHistory: [], failureHistory: [] }] }, identity: { chainId: 'ch_1', taskId: 't_1', taskChainId: 'ch_other' } });
    const result = classifyLegacyChain(facts);
    expect(result.class).toBe('unknown');
    expect(result.evidence.contradictory).toContain('task-chain-identity');
  });
  it('T18 ignores caller-supplied class and execution surface strings', () => {
    const facts = legacyFacts({ class: 'complete-terminal-read-only', executionSurface: 'historical-read-only' });
    expect(classifyLegacyChain(facts).class).toBe('complete-terminal-read-only');
  });
});

/**
 * The decision is produced by the receiver that owns the persisted facts:
 * the service exposes it as its own method, and no exported gate accepts a
 * caller-provided service, snapshot or source.
 */
const liveGate = (
  input: LegacyExecutionGateInput,
  service: Pick<KanbanService, 'evaluateLegacyExecution'>,
): ReturnType<KanbanService['evaluateLegacyExecution']> => service.evaluateLegacyExecution(input);

describe('the receiver-owned legacy execution gate', () => {
  const executionSites: LegacyExecutionGateInput['site'][] = [
    'v-wake', 'task-dispatch', 'task-write', 'task-heartbeat', 'task-comment',
    'task-fail', 'chain-stall-terminal', 'kb-publication', 'role-runtime-guard',
    'planning-tdd-tool', 'finalization-obligation',
  ];
  const v2AdmissionSites = executionSites.filter(site => site !== 'planning-tdd-tool');
  const liveInput = (site: LegacyExecutionGateInput['site'], chainId: string, taskId?: string) => ({
    site,
    kind: taskId ? 'task' as const : 'chain' as const,
    chainId,
    ...(taskId ? { taskId } : {}),
  });

  it('does not export a gate that accepts caller-owned classification snapshots', () => {
    expect('evaluateLegacyExecutionGate' in legacyExecutionGate).toBe(false);
  });

  it('admits persisted open-mode V2 through the real service receiver', () => {
    expect(liveGate({
      site: 'v-wake', kind: 'chain', chainId: gateFixture.v2ChainId,
    }, gateFixture.service)).toEqual({ action: 'admit', reason: null });
  });

  it('admits persisted acceptance-created V2 through the live service gate', () => {
    expect(liveGate({
      site: 'v-wake', kind: 'chain', chainId: gateFixture.acceptedChainId,
    }, gateFixture.acceptedService)).toEqual({ action: 'admit', reason: null });
  });

  it('keeps chain creation receiver-only', () => {
    expect(liveGate({
      site: 'chain-create', kind: 'create-chain', chainId: gateFixture.v2ChainId,
    }, gateFixture.service)).toMatchObject({ action: 'refuse', reason: 'v2-admission-required' });
    expect(liveGate({
      site: 'chain-create', kind: 'create-chain', v2Acceptance: { requestId: 'caller' } as never,
    }, gateFixture.service)).toMatchObject({ action: 'refuse', reason: 'v2-admission-required' });
  });

  it('resolves tasks by ID and refuses missing task or chain IDs', () => {
    expect(liveGate({
      site: 'task-dispatch', kind: 'task', taskId: gateFixture.v2TaskId,
    }, gateFixture.service)).toEqual({ action: 'admit', reason: null });
    expect(liveGate({
      site: 'v-wake', kind: 'chain', chainId: 'missing-chain',
    }, gateFixture.service)).toMatchObject({ action: 'refuse', reason: 'v2-context-unresolved' });
    expect(liveGate({
      site: 'task-dispatch', kind: 'task', taskId: 'missing-task',
    }, gateFixture.service)).toMatchObject({ action: 'refuse', reason: 'v2-context-unresolved' });
  });

  it('refuses input task whose ID does not match taskId', () => {
    expect(liveGate({
      site: 'task-dispatch', kind: 'task', taskId: gateFixture.v2TaskId,
      task: { id: 't_other', chainId: gateFixture.v2ChainId },
    }, gateFixture.service)).toMatchObject({ action: 'refuse', reason: 'v2-context-unresolved' });
  });

  it('refuses input task whose chain does not match the persisted task', () => {
    expect(liveGate({
      site: 'task-dispatch', kind: 'task', taskId: gateFixture.v2TaskId,
      task: { id: gateFixture.v2TaskId, chainId: gateFixture.legacyChainId },
    }, gateFixture.service)).toMatchObject({ action: 'refuse', reason: 'v2-context-unresolved' });
  });

  it('refuses explicit chainId that conflicts with the persisted task chain', () => {
    expect(liveGate({
      site: 'task-dispatch', kind: 'task',
      chainId: gateFixture.legacyChainId, taskId: gateFixture.v2TaskId,
    }, gateFixture.service)).toMatchObject({ action: 'refuse', reason: 'v2-context-unresolved' });
  });

  it('admits task writes for open and acceptance-created V2 with or without acceptance input', () => {
    for (const [service, chainId] of [
      [gateFixture.service, gateFixture.v2ChainId],
      [gateFixture.acceptedService, gateFixture.acceptedChainId],
    ] as const) {
      expect(liveGate({
        site: 'task-write', kind: 'chain', chainId,
      }, service)).toEqual({ action: 'admit', reason: null });
      expect(liveGate({
        site: 'task-write', kind: 'chain', chainId,
        v2Acceptance: { requestId: 'untrusted-input' } as never,
      }, service)).toEqual({ action: 'admit', reason: null });
    }
  });

  it('admits legal V2 execution sites and blocks the legacy TDD surface', () => {
    for (const site of v2AdmissionSites) {
      expect(liveGate(
        liveInput(site, gateFixture.v2ChainId,
          site === 'v-wake' || site === 'chain-stall-terminal' ? undefined : gateFixture.v2TaskId),
        gateFixture.service,
      )).toEqual({ action: 'admit', reason: null });
    }
    expect(liveGate({
      site: 'planning-tdd-tool', kind: 'task', taskId: gateFixture.v2TaskId,
    }, gateFixture.service)).toMatchObject({ action: 'refuse', reason: 'legacy-surface-disabled' });
  });

  it('refuses every execution site for complete-terminal legacy', () => {
    for (const site of executionSites) {
      expect(liveGate(
        liveInput(site, gateFixture.terminalLegacyChainId,
          site === 'v-wake' || site === 'chain-stall-terminal' ? undefined : gateFixture.terminalLegacyTaskId),
        gateFixture.service,
      )).toMatchObject({ action: 'refuse', reason: 'legacy-execution-disabled' });
    }
  });

  it('refuses every execution site for abnormal legacy and unknown protocol', () => {
    for (const site of executionSites) {
      expect(liveGate(liveInput(site, gateFixture.legacyChainId), gateFixture.service))
        .toMatchObject({ action: 'refuse', reason: 'legacy-execution-disabled' });
      // The unknown-protocol fixture declares the V2 contract but cannot prove
      // its creation protocol: its V2 context is unresolved, which is a
      // different (and truthful) reason than a legacy chain being retired.
      expect(liveGate(liveInput(site, gateFixture.unknownChainId), gateFixture.service))
        .toMatchObject({ action: 'refuse', reason: 'v2-context-unresolved' });
    }
  });

  it('refuses unresolved chain identities for every execution site', () => {
    for (const site of executionSites) {
      expect(liveGate(liveInput(site, 'missing-chain'), gateFixture.service).action)
        .toBe('refuse');
    }
  });

  it('exports no gate that accepts a caller-provided service, snapshot or source', () => {
    // The decision is the receiver's own method: a caller cannot hand the
    // gate a source it built itself, because there is no entry point that
    // takes one.
    expect('evaluateLiveLegacyExecutionGate' in legacyExecutionGate).toBe(false);
    expect('evaluateLegacyExecutionGate' in legacyExecutionGate).toBe(false);
    expect('createReceiverClassificationSource' in legacyExecutionGate).toBe(false);
    // The module must not export any decision function either: an admission
    // may only be produced by the receiver that owns the persisted facts.
    expect('decideLegacyExecution' in legacyExecutionGate).toBe(false);
    // The only functions the module may export are the two pure helpers:
    // classifying one chain's facts and deriving facts from a projection.
    const exportedFunctions = Object.entries(legacyExecutionGate)
      .filter(([, value]) => typeof value === 'function')
      .map(([name]) => name)
      .sort();
    expect(exportedFunctions).toEqual(['buildLegacyClassificationFacts', 'classifyLegacyChain']);
  });

  it('has exactly one production call site: the receiver-owned decision', () => {
    // The pure helpers stay exported for the receiver, but no other production
    // code may call them: a foreign source must never decide an admission.
    const srcDir = join(process.cwd(), 'src');
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(path);
          continue;
        }
        if (!entry.name.endsWith('.ts')) continue;
        if (path.endsWith(join('domain', 'legacy-execution-gate.ts'))) continue;
        if (path.endsWith(join('domain', 'kanban-service.ts'))) continue;
        const source = readFileSync(path, 'utf8');
        if (source.includes('decideLegacyExecution(') || source.includes('buildLegacyClassificationFacts(')) {
          offenders.push(path);
        }
      }
    };
    walk(srcDir);
    expect(offenders).toEqual([]);
  });

  it('refuses a foreign object that cannot answer as the receiver at all', () => {
    const forged = {
      chains: new Map(),
      tasks: new Map(),
      classificationFacts: new Map(),
      snapshotSync: () => gateFixture.service.snapshotSync(),
    };
    const input = { site: 'v-wake', kind: 'chain', chainId: gateFixture.v2ChainId } as const;

    // A plain object is not a receiver: it has no decision method at all.
    expect(() => liveGate(input, forged as never)).toThrow();
  });

  it('reads through the base prototype reader, so an instance override cannot change it', () => {
    const subclass = new class extends KanbanService {
      override snapshotSync() { return gateFixture.service.snapshotSync(); }
    }(new FileEventStore(mkdtempSync(join(tmpdir(), 'legacy-gate-subclass-'))));
    const overridden = Object.assign(Object.create(KanbanService.prototype), {
      snapshotSync: () => gateFixture.service.snapshotSync(),
    });
    const input = { site: 'v-wake', kind: 'chain', chainId: gateFixture.v2ChainId } as const;

    // The overridden reader is bypassed: the decision comes from the private
    // store of the instance itself, which knows no chain here.
    expect(liveGate(input, subclass).action).toBe('refuse');
    expect(liveGate(input, overridden as never))
      .toMatchObject({ action: 'refuse', reason: 'v2-context-unresolved' });
  });

  it('refuses an object that forges the KanbanService prototype and a fake store', () => {
    const counterfeit = Object.create(KanbanService.prototype) as KanbanService;
    Object.defineProperty(counterfeit, 'store', {
      value: { readAllSync: () => gateFixture.service.snapshotSync().events },
    });

    expect(liveGate({
      site: 'v-wake', kind: 'chain', chainId: gateFixture.v2ChainId,
    }, counterfeit)).toMatchObject({ action: 'refuse', reason: 'v2-context-unresolved' });
  });

  it('refuses a forged service shell backed by a real caller FileEventStore with legal V2 events', () => {
    const callerDir = mkdtempSync(join(tmpdir(), 'legacy-gate-caller-store-'));
    try {
      const events = gateFixture.service.snapshotSync().events;
      writeFileSync(join(callerDir, 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n');
      const counterfeit = Object.create(KanbanService.prototype) as KanbanService;
      Object.defineProperty(counterfeit, 'store', { value: new FileEventStore(callerDir) });

      expect(liveGate({
        site: 'v-wake', kind: 'chain', chainId: gateFixture.v2ChainId,
      }, counterfeit)).toMatchObject({ action: 'refuse', reason: 'v2-context-unresolved' });
    } finally {
      rmSync(callerDir, { recursive: true, force: true });
    }
  });

  it('decides from its own store, so a caller-copied event log cannot steer the receiver', () => {
    const callerDir = mkdtempSync(join(tmpdir(), 'legacy-gate-caller-real-store-'));
    try {
      const events = gateFixture.service.snapshotSync().events;
      const foreignChainId = 'ch_1_caller_only';
      // The caller copies the receiver's legal V2 chain under a new identity,
      // so the copy is a self-consistent legal chain in the caller's store.
      const copied = events
        .filter(event => event.chainId === gateFixture.v2ChainId)
        .map(event => JSON.parse(
          JSON.stringify(event).split(gateFixture.v2ChainId).join(foreignChainId),
        ) as { kind: string; payload?: Record<string, unknown> })
        .map(event => event.kind === 'chain/created'
          ? { ...event, payload: { ...event.payload, id: foreignChainId } }
          : event)
        .map(event => JSON.stringify(event));
      writeFileSync(join(callerDir, 'events.jsonl'), copied.join('\n') + '\n');

      // A caller-constructed service answers about ITS OWN store, which now
      // holds a chain the receiver has never seen.
      const foreign = new KanbanService(new FileEventStore(callerDir));
      expect(foreign.evaluateLegacyExecution({
        site: 'v-wake', kind: 'chain', chainId: foreignChainId,
      })).toEqual({ action: 'admit', reason: null });

      // The receiver is unaffected: it decides from its own persisted facts
      // and knows nothing about the caller's chain.
      expect(gateFixture.service.evaluateLegacyExecution({
        site: 'v-wake', kind: 'chain', chainId: foreignChainId,
      })).toMatchObject({ action: 'refuse', reason: 'v2-context-unresolved' });
      expect(gateFixture.service.evaluateLegacyExecution({
        site: 'v-wake', kind: 'chain', chainId: gateFixture.v2ChainId,
      })).toEqual({ action: 'admit', reason: null });
    } finally {
      rmSync(callerDir, { recursive: true, force: true });
    }
  });
});
