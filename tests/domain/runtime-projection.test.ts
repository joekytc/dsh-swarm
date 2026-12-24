import { describe, expect, it } from 'vitest';
import { project } from '../../src/domain/projection.js';
import { canonicalDigest, type PolicyBody } from '../../src/domain/execution-contract.js';
import {
  runtimeAutoRecoveryDue, runtimeBlockedDispositionActionDigest, runtimeBlockedDispositionQuiescenceDigest,
  type RuntimeContinueReceipt, type RuntimeHostQuiescenceEvidence,
} from '../../src/domain/runtime-execution.js';
import type { EventKind, KanbanEvent } from '../../src/domain/types.js';

const policySnapshot = {
  maxAttemptsPerRound: 3,
  maxCallsPerToolPerRound: 10,
  unchangedFailureLimit: 3,
  closeoutReminders: 1,
  maxTrueGreenFailures: 5,
  maxReworksPerRole: { pt: 3, dt: 3 },
  probeTimeoutMs: 5_000,
  launchTimeoutMs: 60_000,
  retryDelaysMs: [5_000, 10_000],
  heartbeat: { minIntervalMs: 60_000, maxCountedCalls: 240, maxTotalCalls: 15_000 },
};

function event(
  seq: number,
  chainId: string,
  kind: string,
  payload: Record<string, unknown>,
  taskId: string | null = null,
): KanbanEvent {
  return { seq, chainId, taskId, kind: kind as EventKind, payload, author: 'system', at: seq };
}

function chain(chainId: string, v2: boolean): KanbanEvent {
  return event(0, chainId, 'chain/created', {
    id: chainId,
    title: chainId,
    ownerSessionId: 'owner-session',
    ...(v2 ? { executionContractVersion: 2 } : {}),
  });
}

function adopted(chainId: string, seq = 1): KanbanEvent {
  return event(seq, chainId, 'runtime/adopted', { version: 1, policySnapshot });
}

const taskTarget = { kind: 'task' as const, chainId: 'ch_v2', taskId: 'task_v2' };
const firstIdentity = {
  target: taskTarget, roundId: 'round-1', attemptId: 'attempt-1', sessionId: 'kbn-task_v2',
};

function taskCreated(seq: number, status?: string): KanbanEvent {
  return event(seq, 'ch_v2', 'task/created', {
    id: 'task_v2', chainId: 'ch_v2', title: 'V2 task', assignee: 'd', mode: 'execute',
    ...(status === undefined ? {} : { status }),
  }, 'task_v2');
}

function roundOpened(seq: number, overrides: Record<string, unknown> = {}): KanbanEvent {
  return event(seq, 'ch_v2', 'runtime/round-opened', {
    target: taskTarget, roundId: 'round-1', previousRoundId: null,
    cause: 'initial', controlRef: 'initial:task_v2', policySnapshot,
    ...overrides,
  }, 'task_v2');
}

function attemptReserved(seq: number, identity = firstIdentity, ordinal = 1): KanbanEvent {
  return event(seq, 'ch_v2', 'runtime/attempt-reserved', {
    identity, ordinal, launchRequestId: `launch-${identity.attemptId}`,
  }, 'task_v2');
}

function activeTaskEvents(): KanbanEvent[] {
  return [
    chain('ch_v2', true),
    adopted('ch_v2'),
    taskCreated(2),
    roundOpened(3),
    attemptReserved(4),
    event(5, 'ch_v2', 'task/claimed', {}, 'task_v2'),
    event(6, 'ch_v2', 'runtime/attempt-started', {
      identity: firstIdentity, turn: 1, step: 1, sessionStartSeq: 0,
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    }, 'task_v2'),
  ];
}

function blockedDispositionEvents(evidence: RuntimeHostQuiescenceEvidence): KanbanEvent[] {
  const events = activeTaskEvents();
  const policy = { ...policySnapshot, blockedDispositionVersion: 1 };
  events[1] = event(1, 'ch_v2', 'runtime/adopted', { version: 1, policySnapshot: policy });
  const blockReason = 'environment-unavailable: stop the previous attempt before resuming';
  const blockEpochId = '11111111-1111-4111-8111-111111111111';
  events.push(event(7, 'ch_v2', 'runtime/attempt-ended', {
    identity: firstIdentity, outcome: 'cancelled',
    failure: { code: 'blocked-disposition', category: 'environment-unavailable', detail: blockReason }, evidenceRefs: [],
  }, 'task_v2'));
  events.push(event(8, 'ch_v2', 'task/blocked', {
    reason: blockReason,
    blockEpoch: { id: blockEpochId, identity: firstIdentity, reasonDigest: canonicalDigest(blockReason) },
  }, 'task_v2'));

  const requestId = 'resume-after-human-check';
  const reason = 'resume after stopping the prior D task and its children';
  const controlRef = `blocked-disposition:${requestId}`;
  const quiescence = { kind: 'host-agent' as const, evidence };
  const receipt = {
    requestId, taskId: 'task_v2', expectedBlockEpochId: blockEpochId, disposition: 'continue', reason,
    target: taskTarget, blockEpochId, previousIdentity: firstIdentity, ownerSessionId: 'owner-session',
    peerId: 'owner-session', controlRef,
    actionDigest: runtimeBlockedDispositionActionDigest({
      requestId, target: taskTarget, blockEpochId, disposition: 'continue', reason, peerId: 'owner-session',
    }),
    quiescence, blockedSeq: 8, previousRoundId: 'round-1', roundId: 'round-2',
    reasonDigest: canonicalDigest(reason), quiescenceDigest: runtimeBlockedDispositionQuiescenceDigest(quiescence),
  };
  events.push(event(9, 'ch_v2', 'task/unblocked', {
    reason, disposition: 'continue', blockedSeq: 8, blockEpochId, runtimeDisposition: receipt,
  }, 'task_v2'));
  events.push(event(10, 'ch_v2', 'runtime/round-opened', {
    target: taskTarget, roundId: 'round-2', previousRoundId: 'round-1',
    cause: 'blocked-disposition', controlRef, policySnapshot: policy,
  }, 'task_v2'));
  return events;
}

const phaseTarget = { kind: 'orchestration' as const, chainId: 'ch_v2', phase: 'd' as const };
const phaseIdentity = {
  target: phaseTarget, roundId: 'd-round', attemptId: 'd-attempt', sessionId: 'kbn-v-ch_v2',
};

function phaseReceiptEvents(attempt: 'none' | 'reserved' | 'active' | 'settled', admissionId = `phase:${canonicalDigest(phaseIdentity)}`): KanbanEvent[] {
  const events = [
    chain('ch_v2', true),
    adopted('ch_v2'),
    event(2, 'ch_v2', 'task/created', {
      id: 'task_w2', chainId: 'ch_v2', title: 'W2', assignee: 'w', mode: 'kb', status: 'done',
    }, 'task_w2'),
    event(3, 'ch_v2', 'runtime/round-opened', {
      target: phaseTarget, roundId: 'd-round', previousRoundId: null,
      cause: 'initial', controlRef: 'initial:d', policySnapshot,
    }),
  ];
  if (attempt !== 'none') events.push(event(events.length, 'ch_v2', 'runtime/attempt-reserved', {
    identity: phaseIdentity, ordinal: 1, launchRequestId: 'd-launch',
  }));
  if (attempt === 'active' || attempt === 'settled') events.push(event(events.length, 'ch_v2', 'runtime/attempt-started', {
    identity: phaseIdentity, turn: 1, step: 1, sessionStartSeq: 0,
    roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
  }));
  if (attempt === 'settled') events.push(event(events.length, 'ch_v2', 'runtime/attempt-ended', {
    identity: phaseIdentity, outcome: 'success', failure: null, evidenceRefs: [],
  }));
  const commit = {
    admissionId, createRequestId: 'create-d', callId: 'call-d',
    phase: 'd', phaseRevision: 1, parentTaskIds: ['task_w2'],
  };
  events.push(event(events.length, 'ch_v2', 'task/created', {
    id: 'task_d', chainId: 'ch_v2', title: 'D', assignee: 'd', mode: 'execute',
    parents: ['task_w2'], phaseCardCommit: commit,
  }, 'task_d'));
  events.push(event(events.length, 'ch_v2', 'runtime/phase-card-created', {
    target: phaseTarget, admissionId, phaseRevision: 1, createRequestId: 'create-d',
    callId: 'call-d', taskId: 'task_d', assignee: 'd', mode: 'execute', parentTaskIds: ['task_w2'],
  }, 'task_d'));
  return events;
}

describe('runtime projection', () => {
  it('replays duplicate reservations from a split-brain writer without breaking startup', () => {
    const duplicate = { ...firstIdentity, attemptId: 'attempt-duplicate' };
    const state = project([
      chain('ch_v2', true),
      adopted('ch_v2'),
      taskCreated(2, 'ready'),
      roundOpened(3),
      attemptReserved(4),
      attemptReserved(5, duplicate),
    ]);

    expect(state.runtime.currentByTarget.get(JSON.stringify(['task', 'ch_v2', 'task_v2']))?.attemptId).toBe('attempt-1');
    expect([...state.runtime.attempts.values()]).toHaveLength(1);
  });

  it('retains the review target bound when an attempt started', () => {
    const events = activeTaskEvents();
    const reviewTarget = {
      kind: 'delivery', taskId: 'source-d',
      policyRef: { id: 'policy', revision: 1, digest: 'a'.repeat(64) },
      planRef: { id: 'plan', revision: 1, digest: 'b'.repeat(64) },
      codeDigest: 'c'.repeat(40),
    };
    events[6] = { ...events[6]!, payload: { ...events[6]!.payload, reviewTarget } };
    const state = project(events);
    expect([...state.runtime.attempts.values()][0]).toMatchObject({ reviewTarget });
  });

  it('rejects a malformed persisted review target', () => {
    const events = activeTaskEvents();
    events[6] = { ...events[6]!, payload: { ...events[6]!.payload, reviewTarget: { kind: 'delivery' } } };
    expect(() => project(events)).toThrow(/invalid review target/);
  });
  it('replays blocked disposition with current child-drain evidence', () => {
    const evidence = {
      sessionId: firstIdentity.sessionId, agentId: firstIdentity.sessionId,
      drainedContinuableChildIds: ['old-child'], liveDescendantAgentIds: [],
      terminalSessionIds: [], inactiveOneShotDescendantIds: [],
    };
    expect(project(blockedDispositionEvents(evidence)).tasks.get('task_v2')?.status).toBe('ready');
  });

  it('rejects blocked disposition evidence without the drained child set', () => {
    const evidence = {
      sessionId: firstIdentity.sessionId, agentId: firstIdentity.sessionId,
      joinedProgressingChildren: false, liveDescendantAgentIds: [],
      terminalSessionIds: [], inactiveOneShotDescendantIds: [],
    };
    expect(() => project(blockedDispositionEvents(evidence as unknown as RuntimeHostQuiescenceEvidence)))
      .toThrow(/blocked disposition Host evidence is not bound to the stopped Agent/);
  });

  it.each(['none', 'reserved', 'settled'] as const)(
    'rejects a phase card when its orchestration attempt is %s',
    attempt => {
      expect(() => project(phaseReceiptEvents(attempt))).toThrow(/active.*attempt|attempt.*active/i);
    },
  );

  it('rejects a phase card whose admission does not bind the active attempt', () => {
    expect(() => project(phaseReceiptEvents('active', 'phase:' + 'f'.repeat(64))))
      .toThrow(/admission.*attempt|attempt.*admission/i);
  });

  it('adopts the immutable runtime policy only for a new V2 chain', () => {
    const state = project([chain('ch_v2', true), adopted('ch_v2')]);

    expect(state.runtime.adoptedChains.get('ch_v2')).toEqual(policySnapshot);
    expect(state.runtime.rounds.size).toBe(0);
    expect(state.runtime.currentByTarget.size).toBe(0);
  });

  it('rejects runtime adoption on a legacy chain', () => {
    expect(() => project([chain('ch_legacy', false), adopted('ch_legacy')]))
      .toThrow(/runtime.*V2|V2.*runtime/i);
  });

  it('rejects unknown runtime payload keys instead of projecting untrusted fields', () => {
    const malformed = event(1, 'ch_v2', 'runtime/adopted', {
      version: 1,
      policySnapshot,
      actor: 'human',
    });

    expect(() => project([chain('ch_v2', true), malformed])).toThrow(/unknown|unexpected|schema/i);
  });

  it('requires disposition epochs only for newly marked V2 blocks', () => {
    const newV2Blocked = [
      chain('ch_v2', true),
      event(1, 'ch_v2', 'runtime/adopted', {
        version: 1, policySnapshot: { ...policySnapshot, blockedDispositionVersion: 1 },
      }),
      taskCreated(2, 'ready'),
      event(3, 'ch_v2', 'task/blocked', { reason: 'blocked without epoch' }, 'task_v2'),
    ];
    expect(() => project(newV2Blocked)).toThrow(/requires a valid disposition epoch/);

    const reason = 'blocked with a valid epoch';
    const epoch = {
      id: '11111111-1111-4111-8111-111111111111',
      identity: null,
      reasonDigest: canonicalDigest(reason),
    };
    expect(() => project([
      chain('ch_v2', true),
      event(1, 'ch_v2', 'runtime/adopted', {
        version: 1, policySnapshot: { ...policySnapshot, blockedDispositionVersion: 1 },
      }),
      taskCreated(2, 'ready'),
      event(3, 'ch_v2', 'task/blocked', {
        reason, blockEpoch: { ...epoch, id: 'not-a-uuid' },
      }, 'task_v2'),
    ])).toThrow(/requires a valid disposition epoch/);
    expect(() => project([
      chain('ch_v2', true),
      event(1, 'ch_v2', 'runtime/adopted', {
        version: 1, policySnapshot: { ...policySnapshot, blockedDispositionVersion: 1 },
      }),
      taskCreated(2, 'ready'),
      event(3, 'ch_v2', 'task/blocked', { reason, blockEpoch: epoch }, 'task_v2'),
      event(4, 'ch_v2', 'task/unblocked', { reason: 'unverified release' }, 'task_v2'),
    ])).toThrow('projection: epoch-bound V2 unblock requires a system disposition receipt');

    const historicalV2Blocked = [
      chain('ch_old_v2', true),
      event(1, 'ch_old_v2', 'runtime/adopted', {
        version: 1, policySnapshot: { ...policySnapshot, deliveryAnchorVersion: 1 },
      }),
      event(2, 'ch_old_v2', 'task/created', {
        id: 'task_old_v2', chainId: 'ch_old_v2', title: 'historical blocked task',
        assignee: 'd', status: 'ready', mode: 'execute', attempts: 4,
      }, 'task_old_v2'),
      event(3, 'ch_old_v2', 'task/blocked', { reason: 'historical block without epoch' }, 'task_old_v2'),
      event(4, 'ch_old_v2', 'task/unblocked', { reason: 'historical unblock without epoch' }, 'task_old_v2'),
    ];
    const historicalState = project(historicalV2Blocked);
    expect(historicalState.tasks.get('task_old_v2')?.status).toBe('ready');
    expect(historicalState.tasks.get('task_old_v2')?.attempts).toBe(0);
  });

  it('binds each disposition epoch to the current runtime owner and keeps epoch ids unique', () => {
    const active = activeTaskEvents();
    active[1] = event(1, 'ch_v2', 'runtime/adopted', {
      version: 1, policySnapshot: { ...policySnapshot, blockedDispositionVersion: 1 },
    });
    const reason = 'owner-bound block';
    const wrongOwnerEpoch = {
      id: '22222222-2222-4222-8222-222222222222',
      identity: { ...firstIdentity, attemptId: 'different-attempt' },
      reasonDigest: canonicalDigest(reason),
    };
    expect(() => project([
      ...active,
      event(7, 'ch_v2', 'task/blocked', { reason, blockEpoch: wrongOwnerEpoch }, 'task_v2'),
    ])).toThrow(/block epoch must bind the current runtime owner/);

    const sharedEpoch = {
      id: '33333333-3333-4333-8333-333333333333', identity: null, reasonDigest: canonicalDigest(reason),
    };
    expect(() => project([
      chain('ch_v2', true),
      event(1, 'ch_v2', 'runtime/adopted', {
        version: 1, policySnapshot: { ...policySnapshot, blockedDispositionVersion: 1 },
      }),
      taskCreated(2, 'ready'),
      event(3, 'ch_v2', 'task/blocked', { reason, blockEpoch: sharedEpoch }, 'task_v2'),
      event(4, 'ch_v2', 'task/created', {
        id: 'task_other', chainId: 'ch_v2', title: 'Other task', assignee: 'pt', status: 'ready', mode: 'review-plan',
      }, 'task_other'),
      event(5, 'ch_v2', 'task/blocked', { reason, blockEpoch: sharedEpoch }, 'task_other'),
    ])).toThrow(/block epoch id is already in use/);
  });

  it('continues to read historical task/failed events without adopting old chains', () => {
    const events = [
      chain('ch_legacy', false),
      event(1, 'ch_legacy', 'task/created', {
        id: 'task_old', chainId: 'ch_legacy', title: 'old task', assignee: 'd', mode: 'execute',
      }, 'task_old'),
      event(2, 'ch_legacy', 'task/claimed', {}, 'task_old'),
      event(3, 'ch_legacy', 'task/failed', { reason: 'historical failure' }, 'task_old'),
    ];

    const state = project(events);

    expect(state.tasks.get('task_old')?.status).toBe('failed');
    expect(state.runtime.adoptedChains.size).toBe(0);
  });

  it('does not infer adoption or migrate a historical V2 chain missing runtime/adopted', () => {
    const events = [
      chain('ch_old_v2', true),
      event(1, 'ch_old_v2', 'task/created', {
        id: 'task_old_v2', chainId: 'ch_old_v2', title: 'historical V2 task', assignee: 'd', mode: 'execute',
      }, 'task_old_v2'),
      event(2, 'ch_old_v2', 'task/claimed', {}, 'task_old_v2'),
      event(3, 'ch_old_v2', 'task/failed', { reason: 'pre-runtime V2 failure' }, 'task_old_v2'),
    ];

    const state = project(events);

    expect(state.tasks.get('task_old_v2')?.status).toBe('failed');
    expect(state.runtime.adoptedChains.has('ch_old_v2')).toBe(false);
    expect(state.runtime.currentByTarget.size).toBe(0);
  });

  it('does not let new V2 writers return to task/failed after runtime adoption', () => {
    const events = [
      chain('ch_v2', true),
      adopted('ch_v2'),
      event(2, 'ch_v2', 'task/created', {
        id: 'task_new', chainId: 'ch_v2', title: 'new task', assignee: 'd', mode: 'execute',
      }, 'task_new'),
      event(3, 'ch_v2', 'task/claimed', {}, 'task_new'),
      event(4, 'ch_v2', 'task/failed', { reason: 'runner failure' }, 'task_new'),
    ];

    expect(() => project(events)).toThrow(/runtime|task\/failed/i);
  });

  it('replays a historical continuation without quiescence evidence and continues the same card', () => {
    const interrupted = event(8, 'ch_v2', 'runtime/interrupted', {
      id: 'interrupt-1', identity: firstIdentity, target: taskTarget,
      code: 'host-interrupted', category: 'environment-unavailable', source: 'host',
      confidence: 'verified', detail: 'host ended the active turn', evidenceRefs: ['host:turn-1'],
    }, 'task_v2');
    const continued = event(9, 'ch_v2', 'runtime/continue-requested', {
      requestId: 'continue-1', target: taskTarget, expectedInterruptionId: 'interrupt-1',
      controlRef: 'control:continue-1', sourceKind: 'board', continuationNote: '',
    }, 'task_v2');
    const nextRound = event(10, 'ch_v2', 'runtime/round-opened', {
      target: taskTarget, roundId: 'round-2', previousRoundId: 'round-1',
      cause: 'continue', controlRef: 'control:continue-1', policySnapshot,
    }, 'task_v2');

    const state = project([
      ...activeTaskEvents(),
      event(7, 'ch_v2', 'runtime/attempt-ended', {
        identity: firstIdentity, outcome: 'cancelled', failure: null, evidenceRefs: [],
      }, 'task_v2'),
      interrupted,
      continued,
      nextRound,
    ]);

    expect(state.tasks.get('task_v2')?.status).toBe('ready');
    expect(state.runtime.interruptions.get('interrupt-1')?.detail).toBe('host ended the active turn');
    expect(state.runtime.currentByTarget.get(JSON.stringify(['task', 'ch_v2', 'task_v2']))).toMatchObject({
      roundId: 'round-2', attemptId: null, interruptionId: null,
    });
    expect(state.runtime.continueReceipts.get('continue-1')?.roundId).toBe('round-2');
    expect(state.runtime.continueReceipts.get('continue-1')?.quiescence).toBeUndefined();
  });

  it('records a late interruption without reviving a completed task', () => {
    const stale = event(4, 'ch_v2', 'runtime/interrupted', {
      id: 'late-interrupt', identity: null, target: taskTarget,
      code: 'host-interrupted', category: 'environment-unavailable', source: 'host',
      confidence: 'verified', detail: 'late host callback', evidenceRefs: [],
    }, 'task_v2');
    const state = project([
      chain('ch_v2', true),
      adopted('ch_v2'),
      taskCreated(2),
      event(3, 'ch_v2', 'task/claimed', {}, 'task_v2'),
      event(4, 'ch_v2', 'task/completed', { summary: 'done', metadata: {}, completedAt: 4 }, 'task_v2'),
      { ...stale, seq: 5 },
    ]);

    expect(state.tasks.get('task_v2')?.status).toBe('done');
    expect(state.runtime.interruptions.has('late-interrupt')).toBe(true);
  });

  it('refuses to open a runtime round over a real blocked task', () => {
    const events = [
      chain('ch_v2', true),
      adopted('ch_v2'),
      taskCreated(2),
      event(3, 'ch_v2', 'task/claimed', {}, 'task_v2'),
      event(4, 'ch_v2', 'task/blocked', { reason: 'approval-required' }, 'task_v2'),
      event(5, 'ch_v2', 'runtime/round-opened', {
        target: taskTarget, roundId: 'round-1', previousRoundId: null,
        cause: 'initial', controlRef: 'control:fake-continue', policySnapshot,
      }, 'task_v2'),
    ];

    expect(() => project(events)).toThrow(/blocked task/i);
  });

  it('refuses a finalization obligation that follows neither a completion intent nor a completed card', () => {
    const events = [
      chain('ch_v2', true),
      adopted('ch_v2'),
      taskCreated(2),
      event(3, 'ch_v2', 'task/claimed', {}, 'task_v2'),
      event(4, 'ch_v2', 'runtime/finalization-pending', {
        completionRequestId: 'completion:task_v2', operationKey: 'linkage:task_v2',
        kind: 'linkage', target: taskTarget, evidenceRefs: [],
      }, 'task_v2'),
    ];

    expect(() => project(events)).toThrow(/finalization requires a completion intent or a completed task/);
  });

  it('accepts a finalization obligation that follows the completion fact of the same card', () => {
    const events = [
      chain('ch_v2', true),
      adopted('ch_v2'),
      taskCreated(2),
      event(3, 'ch_v2', 'task/claimed', {}, 'task_v2'),
      event(4, 'ch_v2', 'task/completed', { summary: 'published', metadata: {}, completedAt: 4 }, 'task_v2'),
      event(5, 'ch_v2', 'runtime/finalization-pending', {
        completionRequestId: 'completion:task_v2', operationKey: 'linkage:task_v2',
        kind: 'linkage', target: taskTarget, evidenceRefs: [],
      }, 'task_v2'),
    ];

    const state = project(events);
    expect(state.runtime.finalization.get('linkage:task_v2')).toMatchObject({
      completionRequestId: 'completion:task_v2', result: 'pending',
    });
  });

  it('rejects an unverified blocked-disposition round on a newly adopted V2 chain', () => {
    const historicalPolicy = { ...policySnapshot, deliveryAnchorVersion: 1 as const };
    const policy = { ...historicalPolicy, blockedDispositionVersion: 1 as const };
    const events = [
      chain('ch_v2', true),
      event(1, 'ch_v2', 'runtime/adopted', { version: 1, policySnapshot: policy }),
      taskCreated(2),
      roundOpened(3, { policySnapshot: policy }),
      attemptReserved(4),
      roundOpened(5, {
        roundId: 'round-unverified', previousRoundId: 'round-1', cause: 'blocked-disposition',
        controlRef: 'invented-control', policySnapshot: policy,
      }),
    ];
    expect(() => project(events)).toThrow('runtime projection: blocked-disposition round requires its adjacent persisted unblock receipt');
    const historical = events.map(entry => entry.kind === 'runtime/adopted' || entry.kind === 'runtime/round-opened'
      ? { ...entry, payload: { ...entry.payload, policySnapshot } }
      : entry);
    expect(project(historical).runtime.rounds.has('round-unverified')).toBe(true);
    const anchorOnly = events.map(entry => entry.kind === 'runtime/adopted' || entry.kind === 'runtime/round-opened'
      ? { ...entry, payload: { ...entry.payload, policySnapshot: historicalPolicy } }
      : entry);
    expect(project(anchorOnly).runtime.rounds.has('round-unverified')).toBe(true);
  });

  it('rejects OCR preflight facts on a non-DT attempt during replay', () => {
    const events = [
      chain('ch_v2', true), adopted('ch_v2'), taskCreated(2), roundOpened(3), attemptReserved(4),
      event(5, 'ch_v2', 'runtime/attempt-ended', {
        identity: firstIdentity, outcome: 'failure',
        failure: { code: 'real-blocker', category: 'environment-unavailable', detail: 'unavailable',
          blocker: { kind: 'ocr-preflight-unavailable', cwd: '/tmp/repo' } }, evidenceRefs: [],
      }, 'task_v2'),
    ];
    expect(() => project(events)).toThrow(/OCR preflight.*reserved DT/i);
    const dtTask = { ...events[2]!, payload: { ...events[2]!.payload, assignee: 'dt', mode: 'review-impl' } };
    const failure = events[5]!;
    const valid = [...events.slice(0, 2), dtTask, ...events.slice(3)];
    expect(project(valid).runtime.attempts.size).toBe(1);
    expect(() => project([...valid.slice(0, 5), { ...failure, author: 'human' }]))
      .toThrow(/OCR preflight.*reserved DT/i);
    expect(() => project([...valid.slice(0, 5), { ...failure, payload: {
      ...failure.payload, failure: { code: 'real-blocker', category: 'environment-unavailable', detail: 'unavailable',
        blocker: { kind: 'ocr-preflight-unavailable', cwd: 'relative' } },
    } }])).toThrow(/OCR preflight.*reserved DT/i);
  });

  it('rejects a concurrent second reservation for the same target round', () => {
    const secondIdentity = { ...firstIdentity, attemptId: 'attempt-2' };
    const events = [
      chain('ch_v2', true),
      adopted('ch_v2'),
      taskCreated(2),
      roundOpened(3),
      attemptReserved(4),
      attemptReserved(5, secondIdentity, 2),
    ];

    expect(() => project(events)).toThrow(/occupied/i);
  });

  it('moves a new task to ready when its first runtime round opens', () => {
    const state = project([
      chain('ch_v2', true),
      adopted('ch_v2'),
      taskCreated(2),
      roundOpened(3),
    ]);

    expect(state.tasks.get('task_v2')?.status).toBe('ready');
  });

  it('rejects early retry reservations and accepts the same attempt at the scheduled time', () => {
    const history = [
      ...activeTaskEvents(),
      event(7, 'ch_v2', 'runtime/attempt-ended', {
        identity: firstIdentity, outcome: 'failure', evidenceRefs: ['host:timeout'],
        failure: { code: 'MODEL_TIMEOUT', category: 'environment-unavailable', detail: 'temporary timeout' },
      }, 'task_v2'),
      event(8, 'ch_v2', 'runtime/retry-scheduled', {
        target: taskTarget, roundId: 'round-1', previousAttemptId: 'attempt-1',
        nextOrdinal: 2, notBefore: 100, causeRefs: ['host:timeout'],
      }, 'task_v2'),
    ];
    const retry = attemptReserved(9, { ...firstIdentity, attemptId: 'attempt-2' }, 2);
    expect(() => project([...history, { ...retry, at: 99 }])).toThrow(/not due/);
    expect(project([...history, { ...retry, at: 100 }]).runtime.attempts.size).toBe(2);
  });

  it('auto-continues only system-managed interruptions and keeps the budget cumulative across separate cycles', () => {
    const base = activeTaskEvents();
    const executing = event(2, 'ch_v2', 'chain/executing', {});
    const shifted = base.slice(2).map(entry => ({ ...entry, seq: entry.seq + 1, at: entry.at + 1 }));
    const interrupted = event(9, 'ch_v2', 'runtime/interrupted', {
      id: 'stop-recover', identity: firstIdentity, target: taskTarget, code: 'runtime-unavailable',
      category: 'environment-unavailable', source: 'host', confidence: 'verified',
      detail: 'temporary runtime failure', evidenceRefs: ['host:temporary'],
    }, 'task_v2');
    const history = [
      base[0]!, base[1]!, executing, ...shifted,
      event(8, 'ch_v2', 'runtime/attempt-ended', {
        identity: firstIdentity, outcome: 'failure',
        failure: { code: 'runtime-unavailable', category: 'environment-unavailable', detail: 'temporary' },
        evidenceRefs: ['host:temporary'],
      }, 'task_v2'),
      interrupted,
    ];
    const state = project(history);
    const task = state.tasks.get('task_v2')!;
    expect(task.status).toBe('interrupted');
    expect(runtimeAutoRecoveryDue(state, task, 5008)).toBeNull();
    expect(runtimeAutoRecoveryDue(state, task, 5009)).toEqual({
      target: taskTarget, interruptionId: 'stop-recover', requestId: 'auto:stop-recover', autoCount: 0,
    });

    const receipts = new Map<string, RuntimeContinueReceipt>();
    for (let index = 0; index < 3; index++) {
      receipts.set(`auto:${index}`, {
        requestId: `auto:${index}`, target: taskTarget, expectedInterruptionId: `old-${index}`,
        controlRef: `board:auto:${index}`, sourceKind: 'board', roundId: 'round-1', qualityScope: [],
      });
      if (index === 1) {
        expect(runtimeAutoRecoveryDue({ ...state, runtime: { ...state.runtime, continueReceipts: receipts } }, task, 5009))
          .toMatchObject({ interruptionId: 'stop-recover', autoCount: 2 });
      }
    }
    expect(runtimeAutoRecoveryDue({ ...state, runtime: { ...state.runtime, continueReceipts: receipts } }, task, 5009)).toBeNull();

    for (const [code, category] of [
      ['user-cancelled', 'session-protocol'],
      ['activity-unknown', 'session-protocol'],
      ['runtime-unavailable', 'permission-denied'],
      ['closeout-missing', 'real-quality-failure'],
    ] as const) {
      const blockedState = project([
        ...history.slice(0, -1),
        event(9, 'ch_v2', 'runtime/interrupted', {
          id: 'stop-denied', identity: firstIdentity, target: taskTarget, code, category,
          source: 'host', confidence: 'verified', detail: 'not auto recoverable', evidenceRefs: [],
        }, 'task_v2'),
      ]);
      expect(runtimeAutoRecoveryDue(blockedState, blockedState.tasks.get('task_v2')!, 5009)).toBeNull();
    }
    const approvalState = project([
      ...history.slice(0, -1),
      event(9, 'ch_v2', 'runtime/interrupted', {
        id: 'stop-approval', identity: firstIdentity, target: taskTarget, code: 'runtime-unavailable',
        category: 'environment-unavailable', source: 'host', confidence: 'verified',
        detail: 'approval required before retry', evidenceRefs: [],
      }, 'task_v2'),
    ]);
    expect(runtimeAutoRecoveryDue(approvalState, approvalState.tasks.get('task_v2')!, 5009)).toBeNull();
    const restarted = project([
      ...history.slice(0, -1),
      event(9, 'ch_v2', 'runtime/interrupted', {
        id: 'stop-restart', identity: firstIdentity, target: taskTarget, code: 'host-interrupted',
        category: 'environment-unavailable', source: 'host', confidence: 'verified',
        detail: 'runner-interrupted: process restarted', evidenceRefs: [],
      }, 'task_v2'),
    ]);
    expect(runtimeAutoRecoveryDue(restarted, restarted.tasks.get('task_v2')!, 5009)).toMatchObject({
      interruptionId: 'stop-restart', requestId: 'auto:stop-restart',
    });
    const occupied = project([
      ...history.slice(0, -1),
      event(9, 'ch_v2', 'runtime/interrupted', {
        id: 'stop-slots', identity: firstIdentity, target: taskTarget, code: 'runtime-unavailable',
        category: 'runtime-assembly', source: 'gate', confidence: 'verified',
        detail: 'contract-v2 needs-evidence: runtime-green-run-slots-reserved — wait for the original GREEN run',
        evidenceRefs: [],
      }, 'task_v2'),
    ]);
    expect(runtimeAutoRecoveryDue(occupied, occupied.tasks.get('task_v2')!, 5009)).toBeNull();
    for (const detail of [
      'workspace-unknown: chain has no workspaceDir',
      'target-repo-path-unresolved: symlink cannot be resolved',
      'target-repo-chain-unavailable: chain has no approved repository',
      'session-identity-unknown: stored header conflicts with task',
      'session-admission-unsupported: storage filesystem cannot guarantee exclusive creation',
    ]) {
      const persistent = project([
        ...history.slice(0, -1),
        event(9, 'ch_v2', 'runtime/interrupted', {
          id: 'stop-persistent', identity: firstIdentity, target: taskTarget, code: 'runtime-unavailable',
          category: 'runtime-assembly', source: 'host', confidence: 'verified',
          detail, evidenceRefs: [],
        }, 'task_v2'),
      ]);
      expect(runtimeAutoRecoveryDue(persistent, persistent.tasks.get('task_v2')!, 5009), detail).toBeNull();
    }
    const transientRead = project([
      ...history.slice(0, -1),
      event(9, 'ch_v2', 'runtime/interrupted', {
        id: 'stop-transient-read', identity: firstIdentity, target: taskTarget, code: 'runtime-unavailable',
        category: 'runtime-assembly', source: 'host', confidence: 'verified',
        detail: 'session-admission-failed: cannot create the cross-instance session admission placeholder',
        evidenceRefs: [],
      }, 'task_v2'),
    ]);
    expect(runtimeAutoRecoveryDue(transientRead, transientRead.tasks.get('task_v2')!, 5009))
      .toMatchObject({ interruptionId: 'stop-transient-read' });
    const sessionMissing = project([
      ...history.slice(0, -1),
      event(9, 'ch_v2', 'runtime/interrupted', {
        id: 'stop-session-missing', identity: firstIdentity, target: taskTarget, code: 'activity-unknown',
        category: 'session-protocol', source: 'host', confidence: 'verified',
        detail: 'session-missing: creation receipt exists but stored session is absent. Reconcile the stored session binding before continuing.',
        evidenceRefs: [],
      }, 'task_v2'),
    ]);
    expect(runtimeAutoRecoveryDue(sessionMissing, sessionMissing.tasks.get('task_v2')!, 5009)).toMatchObject({
      interruptionId: 'stop-session-missing', requestId: 'auto:stop-session-missing',
    });
  });

  it('interrupts a cancelled scheduled retry and cannot leave the task ready to be revived', () => {
    const events = [
      ...activeTaskEvents(),
      event(7, 'ch_v2', 'runtime/attempt-ended', {
        identity: firstIdentity, outcome: 'failure',
        failure: { code: 'MODEL_TIMEOUT', category: 'environment-unavailable', detail: 'temporary timeout' },
        evidenceRefs: ['host:request-1'],
      }, 'task_v2'),
      event(8, 'ch_v2', 'runtime/retry-scheduled', {
        target: taskTarget, roundId: 'round-1', previousAttemptId: 'attempt-1',
        nextOrdinal: 2, notBefore: 100, causeRefs: ['host:request-1'],
      }, 'task_v2'),
      event(9, 'ch_v2', 'runtime/retry-cancelled', {
        target: taskTarget, roundId: 'round-1', scheduledOrdinal: 2, controlRef: 'cancel:retry',
      }, 'task_v2'),
      event(10, 'ch_v2', 'runtime/interrupted', {
        id: 'retry-cancelled', identity: firstIdentity, target: taskTarget,
        code: 'user-cancelled', category: 'environment-unavailable', source: 'host',
        confidence: 'verified', detail: 'user cancelled while retry was waiting', evidenceRefs: [],
      }, 'task_v2'),
    ];

    const state = project(events);

    expect(state.tasks.get('task_v2')?.status).toBe('interrupted');
    expect(state.runtime.retrySchedules.get(JSON.stringify([
      JSON.stringify(['task', 'ch_v2', 'task_v2']), 'round-1', 2,
    ]))?.cancelled).toBe(true);
  });

  it('accepts a phase-card receipt only when it matches the just-created task and admission commit', () => {
    const events = phaseReceiptEvents('active');

    const state = project(events);

    expect(state.runtime.phaseCards.get('create-d')).toMatchObject({
      admissionId: `phase:${canonicalDigest(phaseIdentity)}`, taskId: 'task_d', parentTaskIds: ['task_w2'],
    });
    expect(Object.hasOwn(state.tasks.get('task_d')!, 'phaseCardCommit')).toBe(false);
  });

  it('rejects a phase-card receipt whose canonical parents differ from the persisted task', () => {
    const events = phaseReceiptEvents('active');
    events.at(-1)!.payload['parentTaskIds'] = [];

    expect(() => project(events)).toThrow(/phase receipt does not match task creation commit|parents do not match/i);
  });

  it('rejects caller-supplied fields inside the persisted phase admission commit', () => {
    const events = phaseReceiptEvents('active');
    const commit = events.at(-2)!.payload['phaseCardCommit'] as Record<string, unknown>;
    commit['actor'] = 'human';

    expect(() => project(events)).toThrow(/phase admission commit.*key|unexpected.*commit/i);
  });

  it('keeps reading historical session-created events without runtime identities', () => {
    const historical = [
      chain('ch_v2', true), taskCreated(1),
      event(2, 'ch_v2', 'task/session-created', { sessionId: 'kbn-task_v2' }, 'task_v2'),
    ];
    expect(project(historical).events.at(-1)?.kind).toBe('task/session-created');
  });

  it('persists only a session-created receipt bound to the reserved V2 attempt', () => {
    const valid = [
      chain('ch_v2', true), adopted('ch_v2'), taskCreated(2, 'ready'), roundOpened(3), attemptReserved(4),
      event(5, 'ch_v2', 'task/session-created', {
        sessionId: firstIdentity.sessionId, runtimeIdentity: firstIdentity,
      }, 'task_v2'),
    ];
    const state = project(valid);
    expect(state.events.at(-1)?.payload['runtimeIdentity']).toEqual(firstIdentity);

    const staleIdentity = { ...firstIdentity, attemptId: 'stale-attempt' };
    const stale = [...valid.slice(0, -1), event(5, 'ch_v2', 'task/session-created', {
      sessionId: firstIdentity.sessionId, runtimeIdentity: staleIdentity,
    }, 'task_v2')];
    expect(() => project(stale)).toThrow(/session creation receipt/i);
  });

  it('requires a persisted pre-write D worktree anchor for newly adopted V2 delivery chains', () => {
    const deliveryAnchorPolicySnapshot = { ...policySnapshot, deliveryAnchorVersion: 1 as const };
    const newAdoption = event(1, 'ch_v2', 'runtime/adopted', {
      version: 1, policySnapshot: deliveryAnchorPolicySnapshot,
    });
    const unanchored = [
      chain('ch_v2', true), newAdoption, taskCreated(2),
      roundOpened(3, { policySnapshot: deliveryAnchorPolicySnapshot }), attemptReserved(4),
      event(5, 'ch_v2', 'task/claimed', {}, 'task_v2'),
      event(6, 'ch_v2', 'runtime/attempt-started', {
        identity: firstIdentity, turn: 1, step: 1, sessionStartSeq: 0,
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      }, 'task_v2'),
    ];

    expect(() => project(unanchored)).toThrow(/delivery worktree anchor/i);

  });

  it('accepts only a human-authored policy upgrade and rewrites only the adopted policy', () => {
    const next = { ...policySnapshot, maxCallsPerToolPerRound: 50 };
    const policyUpgrade = (author: KanbanEvent['author']) => ({
      ...event(2, 'ch_v2', 'runtime/policy-upgraded', {
        previousPolicySnapshot: policySnapshot, policySnapshot: next,
        reason: 'reviewed fifty budget', requestId: 'upgrade-1',
      }),
      author,
    });
    expect(() => project([chain('ch_v2', true), adopted('ch_v2'), policyUpgrade('system')]))
      .toThrow(/human-authored/);
    const state = project([chain('ch_v2', true), adopted('ch_v2'), policyUpgrade('human')]);
    expect(state.runtime.adoptedChains.get('ch_v2')?.maxCallsPerToolPerRound).toBe(50);
    expect(state.events.at(-1)?.payload['previousPolicySnapshot']).toMatchObject({ maxCallsPerToolPerRound: 10 });
  });

  it('binds a policy upgrade to the exact current interruption when the chain is interrupted', () => {
    const next = { ...policySnapshot, maxCallsPerToolPerRound: 50 };
    const base = activeTaskEvents();
    base.push(event(7, 'ch_v2', 'runtime/attempt-ended', {
      identity: firstIdentity, outcome: 'failure',
      failure: { code: 'host-interrupted', category: 'environment-unavailable', detail: 'stopped' }, evidenceRefs: [],
    }, 'task_v2'));
    base.push(event(8, 'ch_v2', 'runtime/interrupted', {
      id: 'interruption-1', identity: firstIdentity, target: taskTarget, code: 'host-interrupted',
      category: 'environment-unavailable', source: 'host', confidence: 'verified',
      detail: 'stopped', evidenceRefs: [],
    }, 'task_v2'));
    const upgrade = (interruptionId?: string) => ({
      ...event(9, 'ch_v2', 'runtime/policy-upgraded', {
        previousPolicySnapshot: policySnapshot, policySnapshot: next,
        reason: 'reviewed fifty budget', requestId: 'upgrade-interrupted',
        ...(interruptionId ? { interruptionId } : {}),
      }),
      author: 'human' as const,
    });
    expect(() => project([...base, upgrade()])).toThrow(/current interruption/);
    expect(() => project([...base, upgrade('wrong-interruption')])).toThrow(/current interruption/);
    expect(project([...base, upgrade('interruption-1')]).runtime.adoptedChains.get('ch_v2')?.maxCallsPerToolPerRound)
      .toBe(50);
  });

  it('ignores a stale tool-use event emitted after its attempt ended', () => {
    const base = activeTaskEvents();
    base.push(event(7, 'ch_v2', 'runtime/attempt-ended', {
      identity: firstIdentity, outcome: 'failure',
      failure: { code: 'closeout-missing', category: 'session-protocol', detail: 'idle' }, evidenceRefs: [],
    }, 'task_v2'));
    base.push(event(8, 'ch_v2', 'runtime/tool-used', {
      identity: firstIdentity, callId: 'stale-call', tool: 'run_code',
      signatureDigest: 'c'.repeat(64), contextDigest: 'b'.repeat(64), counterClass: 'ordinary',
    }, 'task_v2'));
    base.push(event(9, 'ch_v2', 'runtime/tool-result', {
      identity: firstIdentity, callId: 'stale-call', stage: 'dispatch',
      outcome: 'failure', stableCode: 'UNKNOWN_TOOL', evidenceRefs: [],
    }, 'task_v2'));
    base.push(event(10, 'ch_v2', 'runtime/tool-finalized', {
      identity: firstIdentity, callId: 'stale-call',
      finalResult: { outcome: 'failure', stableCode: 'UNKNOWN_TOOL' }, evidenceRefs: [],
    }, 'task_v2'));

    const state = project(base);
    expect(state.runtime.toolUses.size).toBe(0);
    expect(state.runtime.toolResults.size).toBe(0);
    expect(state.events).toHaveLength(base.length);
  });

  const anchorPrimaryRepo = { repoDir: '/repo-primary', commonGitDir: null, baselineSha: 'a'.repeat(40), targetBranch: 'main' };
  const anchorAdditionalRepo = { repoDir: '/repo-additional', commonGitDir: null, baselineSha: 'b'.repeat(40), targetBranch: 'main' };

  function anchorPolicyBody(): PolicyBody {
    return {
      repo: anchorPrimaryRepo,
      additionalRepos: [anchorAdditionalRepo],
      targets: [{ id: 'target-0', text: 'Behavior 0', mandatory: true }],
      runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
      verificationRequirements: [{ targetId: 'target-0', layer: 'unit', method: 'automated', gapId: null }],
      exactFiles: ['src/a.ts'], gaps: [], featurePushRequired: false,
    };
  }

  function policyApprovedEvent(seq: number, body: PolicyBody, approvalId: string): KanbanEvent {
    const ref = { id: 'policy-anchor', revision: 1, digest: canonicalDigest(body) };
    return event(seq, 'ch_v2', 'contract/policy-approved', {
      chainId: 'ch_v2',
      policy: { ref, body, previous: null, sourceRefs: [approvalId] },
      approval: {
        id: approvalId, requestId: `request-${approvalId}`, candidateDigest: ref.digest,
        context: { kind: 'planning', sessionId: 'owner', repoDir: body.repo.repoDir },
        decision: 'approved', source: 'userQuestions', answeredAt: 1,
      },
    });
  }

  function deliveryAnchorAdopted(seq: number): KanbanEvent {
    return event(seq, 'ch_v2', 'runtime/adopted', { version: 1, policySnapshot: { ...policySnapshot, deliveryAnchorVersion: 1 } });
  }

  function anchorBound(seq: number, repoDir: string, baseSha: string): KanbanEvent {
    return event(seq, 'ch_v2', 'runtime/delivery-anchor-bound', {
      identity: firstIdentity, chainId: 'ch_v2', taskId: 'task_v2',
      repoDir, commonGitDir: `${repoDir}/.git`, worktreeDir: `${repoDir}/.dsh-worktrees/task_v2`,
      branch: 'main', baseSha, sourceTaskId: null,
      initialStatusSha256: 'c'.repeat(64), initialFiles: [],
    }, 'task_v2');
  }

  function anchorEvents(body: PolicyBody, repoDir: string, baseSha: string): KanbanEvent[] {
    return [
      chain('ch_v2', true),
      policyApprovedEvent(1, body, 'approval-anchor'),
      deliveryAnchorAdopted(2),
      taskCreated(3, 'ready'),
      roundOpened(4, { policySnapshot: { ...policySnapshot, deliveryAnchorVersion: 1 } }),
      attemptReserved(5),
      anchorBound(6, repoDir, baseSha),
    ];
  }

  it('binds an initial delivery anchor on the primary approved repository', () => {
    const state = project(anchorEvents(anchorPolicyBody(), anchorPrimaryRepo.repoDir, anchorPrimaryRepo.baselineSha));
    expect(state.runtime.deliveryAnchors.get('task_v2')).toMatchObject([{
      repoDir: anchorPrimaryRepo.repoDir, baseSha: anchorPrimaryRepo.baselineSha,
    }]);
  });

  it('binds an initial delivery anchor on an approved additional repository', () => {
    const state = project(anchorEvents(anchorPolicyBody(), anchorAdditionalRepo.repoDir, anchorAdditionalRepo.baselineSha));
    expect(state.runtime.deliveryAnchors.get('task_v2')).toMatchObject([{
      repoDir: anchorAdditionalRepo.repoDir, baseSha: anchorAdditionalRepo.baselineSha,
    }]);
  });

  it('rejects an initial anchor whose additional-repo baseline changed', () => {
    expect(() => project(anchorEvents(anchorPolicyBody(), anchorAdditionalRepo.repoDir, 'c'.repeat(40))))
      .toThrow(/approved repository baseline/);
  });

  it('rejects an initial anchor on a repository outside the approved bindings', () => {
    expect(() => project(anchorEvents(anchorPolicyBody(), '/repo-unbound', anchorAdditionalRepo.baselineSha)))
      .toThrow(/approved repository baseline/);
  });
});
