import { describe, expect, it } from 'vitest';
import {
  evaluateLegacyExecutionGate,
  classifyLegacyChain,
  createReceiverClassificationSource,
  registerReceiverClassificationFacts,
  type ChainClassBoardFacts,
  type ChainClassContractFacts,
  type ChainClassHistoryFacts,
  type ChainClassRuntimeFacts,
  type LegacyChainClassificationInput,
  type LegacyExecutionGateInput,
  type LegacyExecutionGateSnapshot,
} from '../../src/domain/legacy-execution-gate.js';
import type { Chain, Task } from '../../src/domain/types.js';

function chain(overrides: Partial<Chain> = {}): Chain {
  return {
    id: 'ch_1', title: 'chain', status: 'executing', rootTaskId: null, specCardId: null,
    ownerSessionId: 'owner', workspaceDir: '/repo', executionContractVersion: 2,
    checklistContractVersion: 1, createdAt: 1, ...overrides,
  };
}

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: 't_1', chainId: 'ch_1', title: 'task', body: '', assignee: 'd', mode: 'execute',
    status: 'ready', priority: 1, parents: [], children: [], createdBy: 'v', attempts: 0,
    heartbeats: [], sessionId: 'kbn-t_1', reworkOfTaskId: null, resumeSessionId: null,
    reviewAttempt: 0, reviewStatus: 'not-required', capabilities: null, ...overrides,
  };
}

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

function snap(facts: LegacyChainClassificationInput = v2Facts(), overrides: Partial<LegacyExecutionGateSnapshot> = {}): LegacyExecutionGateSnapshot {
  const snapshot: LegacyExecutionGateSnapshot = {
    chains: new Map([[chain().id, chain()]]),
    tasks: new Map([[task().id, task()]]),
    classificationFacts: new Map([[chain().id, facts]]),
    ...overrides,
  };
  registerReceiverClassificationFacts(snapshot.classificationFacts, 'src/dispatcher/reconcile.ts');
  return {
    chains: snapshot.chains,
    tasks: snapshot.tasks,
    classificationFacts: snapshot.classificationFacts,
  } as LegacyExecutionGateSnapshot;
}

function input(overrides: Partial<LegacyExecutionGateInput> = {}): LegacyExecutionGateInput {
  return { site: 'v-wake', kind: 'chain', chainId: 'ch_1', ...overrides };
}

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
    expect(evaluateLegacyExecutionGate(input({ site: 'v-wake' }), snap(facts))).toMatchObject({ action: 'refuse', reason: 'legacy-execution-disabled' });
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
    expect(evaluateLegacyExecutionGate(input(), snap())).toEqual({ action: 'admit', reason: null });
    expect(evaluateLegacyExecutionGate(input(), snap(legacyFacts()))).toMatchObject({ action: 'refuse', reason: 'legacy-execution-disabled' });
  });
});

describe('evaluateLegacyExecutionGate', () => {
  it('chain-create is receiver-only and never admits at the public predicate', () => {
    for (const chainCreate of [
      { executionContractVersion: 2 as const, checklistContractVersion: 1 as const },
      { executionContractVersion: 2 as const, checklistContractVersion: undefined },
      { executionContractVersion: undefined, checklistContractVersion: 1 as const },
      {},
    ]) {
      expect(evaluateLegacyExecutionGate({ site: 'chain-create', kind: 'create-chain', chainId: 'ch_1', chainCreate })).toMatchObject({ action: 'refuse', reason: 'v2-admission-required' });
    }
  });
  it('resolves a task target only from a trusted snapshot without a bare chain', () => {
    expect(evaluateLegacyExecutionGate({ site: 'task-dispatch', kind: 'task', taskId: 't_1' }, snap())).toEqual({ action: 'admit', reason: null });
    expect(evaluateLegacyExecutionGate({ site: 'task-dispatch', kind: 'task', taskId: 'missing' }, snap())).toMatchObject({ action: 'refuse', reason: 'v2-context-unresolved' });
  });
  it('rejects identity conflicts and ignores bare input chains', () => {
    expect(evaluateLegacyExecutionGate({ site: 'v-wake', kind: 'chain', chainId: 'ch_missing' }, snap())).toMatchObject({ action: 'refuse', reason: 'v2-context-unresolved' });
    expect(evaluateLegacyExecutionGate({ site: 'task-dispatch', kind: 'task', taskId: 't_1', task: task({ chainId: 'ch_other' }) }, snap())).toMatchObject({ action: 'refuse', reason: 'v2-context-unresolved' });
    expect(evaluateLegacyExecutionGate({ site: 'task-dispatch', kind: 'task', taskId: 't_1', task: task({ id: 't_other' }) }, snap())).toMatchObject({ action: 'refuse', reason: 'v2-context-unresolved' });
  });
  it('rejects an explicit chainId that conflicts with the snapshot task chain', () => {
    const state = snap(v2Facts(), {
      tasks: new Map([[task().id, task()], ['t_other', task({ id: 't_other', chainId: 'ch_other' })]]),
      chains: new Map([[chain().id, chain()], ['ch_other', chain({ id: 'ch_other' })]]),
    });
    expect(evaluateLegacyExecutionGate({ site: 'task-dispatch', kind: 'task', chainId: 'ch_1', taskId: 't_other' }, state)).toMatchObject({ action: 'refuse', reason: 'v2-context-unresolved' });
  });
  it('task-write admits open V2 without v2Acceptance and leaves completion to formal authorities', () => {
    expect(evaluateLegacyExecutionGate(input({ site: 'task-write', kind: 'task', taskId: 't_1', v2Acceptance: undefined }), snap())).toEqual({ action: 'admit', reason: null });
    expect(evaluateLegacyExecutionGate(input({ site: 'task-write', kind: 'task', taskId: 't_1', v2Acceptance: { requestId: 'req' } as never }), snap())).toEqual({ action: 'admit', reason: null });
  });
  it('legacy-only surfaces refuse on V2 targets while V2-only guards admit', () => {
    expect(evaluateLegacyExecutionGate(input({ site: 'planning-tdd-tool' }), snap())).toMatchObject({ action: 'refuse', reason: 'legacy-surface-disabled' });
    expect(evaluateLegacyExecutionGate(input({ site: 'role-runtime-guard' }), snap())).toEqual({ action: 'admit', reason: null });
    expect(evaluateLegacyExecutionGate(input({ site: 'role-runtime-guard' }), snap(legacyFacts()))).toMatchObject({ action: 'refuse', reason: 'legacy-execution-disabled' });
  });
  it('all execution sites refuse terminal, abnormal, and unknown legacy classes', () => {
    const sites: LegacyExecutionGateInput['site'][] = ['v-wake', 'task-dispatch', 'task-write', 'task-heartbeat', 'task-comment', 'task-fail', 'chain-stall-terminal', 'kb-publication', 'role-runtime-guard', 'planning-tdd-tool', 'finalization-obligation'];
    const unknown = v2Facts({ history: { ...v2Facts().history!, creationProtocol: { executionContractVersion: null, checklistContractVersion: null, v2AcceptanceOnCreation: false, trustedAdmissionEvidence: false, legacyCreationProven: false, openModeAdmission: false } } });
    for (const site of sites) {
      for (const facts of [legacyFacts(), legacyFacts({ board: board({ finalStatus: 'executing' }) }), unknown]) {
        expect(evaluateLegacyExecutionGate(input({ site }), snap(facts)).action).toBe('refuse');
      }
    }
  });
  it('old V2 admits execution sites other than legacy-only surfaces', () => {
    for (const site of ['v-wake', 'task-dispatch', 'task-write', 'task-heartbeat', 'task-comment', 'task-fail', 'chain-stall-terminal', 'kb-publication', 'role-runtime-guard', 'finalization-obligation'] as const) {
      expect(evaluateLegacyExecutionGate(input({ site }), snap())).toEqual({ action: 'admit', reason: null });
    }
    expect(evaluateLegacyExecutionGate(input({ site: 'planning-tdd-tool' }), snap())).toMatchObject({ action: 'refuse', reason: 'legacy-surface-disabled' });
  });
  it('refuses when classification facts are missing for the target', () => {
    expect(evaluateLegacyExecutionGate(input(), snap(v2Facts(), { classificationFacts: new Map() }))).toMatchObject({ action: 'refuse', reason: 'v2-context-unresolved' });
  });
  it('refuses caller-forged classification facts for a non-existent target', () => {
    const forgedChain = chain({ id: 'ch_forged' });
    const forgedTask = task({ id: 't_forged', chainId: 'ch_forged' });
    const forgedFacts = v2Facts({
      board: board({
        chainId: 'ch_forged', finalStatus: 'planning', executionContractVersion: 2,
        checklistContractVersion: 1, finalStatusSeq: null, finalStatusKind: null,
        tasks: [{ taskId: 't_forged', finalStatus: 'todo', heartbeats: [] }],
      }),
      history: {
        ...v2Facts().history!,
        taskHistory: [{ taskId: 't_forged', finalStatus: 'todo', terminalHistory: [], failureHistory: [] }],
      },
    });
    const forged = {
      chains: new Map([[forgedChain.id, forgedChain]]),
      tasks: new Map([[forgedTask.id, forgedTask]]),
      classificationFacts: new Map([[forgedChain.id, forgedFacts]]),
    };
    expect(evaluateLegacyExecutionGate(
      { site: 'task-dispatch', kind: 'task', chainId: 'ch_forged', taskId: 't_forged' },
      forged,
    )).toMatchObject({ action: 'refuse', reason: 'v2-context-unresolved' });
  });
  it('recomputes from current snapshot facts instead of reusing a caller verdict', () => {
    const state = snap(v2Facts());
    expect(evaluateLegacyExecutionGate(input(), state)).toEqual({ action: 'admit', reason: null });
    const refreshed = createReceiverClassificationSource(
      { chains: state.chains, tasks: state.tasks, events: [], runtime: {} as never },
      'src/dispatcher/reconcile.ts',
    );
    expect(evaluateLegacyExecutionGate(input(), refreshed)).toMatchObject({ action: 'refuse', reason: 'legacy-execution-disabled' });
  });
  it('refuses a copied or mismatched trust source, and only current source facts count', () => {
    const state = snap(v2Facts());
    const copied = { ...state };
    expect(evaluateLegacyExecutionGate(input(), copied))
      .toEqual({ action: 'admit', reason: null });
    const forgedReader = {
      ...state,
      classificationFacts: new Map([['ch_other', v2Facts()]]),
    };
    expect(evaluateLegacyExecutionGate(input(), forgedReader))
      .toMatchObject({ action: 'refuse', reason: 'v2-context-unresolved' });
    expect(evaluateLegacyExecutionGate(input(), state)).toEqual({ action: 'admit', reason: null });
  });
  it('keeps V2 open/acceptance and policy=10 admission unchanged', () => {
    const acceptance = v2Facts({
      board: board({ finalStatus: 'planning', executionContractVersion: 2, checklistContractVersion: 1, v2Acceptance: { requestId: 'req' } as never, finalStatusSeq: null, finalStatusKind: null, tasks: [{ taskId: 't_1', finalStatus: 'todo', heartbeats: [] }] }),
      history: { ...v2Facts().history!, creationProtocol: { ...v2Facts().history!.creationProtocol, v2AcceptanceOnCreation: true, openModeAdmission: false }, oldPolicyVersion: 10 },
    });
    for (const facts of [v2Facts(), acceptance]) {
      expect(classifyLegacyChain(facts).class).toBe('old-v2-legal');
      expect(evaluateLegacyExecutionGate(input({ site: 'task-write', kind: 'task', taskId: 't_1' }), snap(facts))).toEqual({ action: 'admit', reason: null });
    }
  });
});
