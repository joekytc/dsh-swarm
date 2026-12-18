import { describe, expect, it } from 'vitest';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import { resolveRecoveryFacts } from '../../src/dispatcher/contract-view.js';
import { renderRoleContract } from '../../src/dispatcher/contract-context.js';
import type { KanbanEvent } from '../../src/domain/types.js';
import type { RoleContractRecovery, RoleContractView } from '../../src/domain/role-contract.js';

const chainId = 'ch-note';
const taskId = 't-note';

/**
 * A V2 D card that was interrupted, continued with a human note, and is
 * running again. The note has to reach the prompt as a note — never as the
 * stop reason, the checkpoint or the approved contract.
 */
async function fixture(note?: string) {
  const dir = `/tmp/dsh-continuation-note-${Math.random().toString(36).slice(2)}`;
  const store = new FileEventStore(dir);
  const at = Date.now();
  const target = { kind: 'task' as const, chainId, taskId };
  await store.append({
    chainId, taskId: null, kind: 'chain/created', author: 'system', at,
    payload: {
      id: chainId, title: 'note', status: 'executing', rootTaskId: taskId,
      specCardId: null, ownerSessionId: 'owner', workspaceDir: dir,
      checklistContractVersion: null, executionContractVersion: 2, capabilities: null, createdAt: at,
    },
  });
  await store.append({
    chainId, taskId: null, kind: 'runtime/adopted', author: 'system', at,
    payload: { version: 1, policySnapshot: DEFAULT_RUNTIME_POLICY },
  });
  await store.append({
    chainId, taskId, kind: 'task/created', author: 'v', at,
    payload: {
      id: taskId, chainId, title: 'D', body: 'D body fact', assignee: 'd', status: 'todo', mode: 'execute',
      priority: 1, parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [],
      sessionId: 'kbn-t', reworkOfTaskId: null, resumeSessionId: null,
      reviewAttempt: 0, reviewStatus: 'not-required', capabilities: null,
    },
  });
  await store.append({
    chainId, taskId, kind: 'runtime/round-opened', author: 'system', at,
    payload: {
      target, roundId: 'round-1', previousRoundId: null, cause: 'initial',
      controlRef: 'initial:' + taskId, policySnapshot: DEFAULT_RUNTIME_POLICY,
    },
  });
  await store.append({ chainId, taskId, kind: 'task/claimed', author: 'system', at, payload: {} });
  await store.append({
    chainId, taskId, kind: 'runtime/interrupted', author: 'system', at,
    payload: {
      id: 'int-1', identity: null, target, code: 'host-interrupted', category: 'environment-unavailable',
      source: 'host', confidence: 'verified', detail: 'the host socket closed', evidenceRefs: ['evidence:1'],
    },
  });
  const continueEvent: Omit<KanbanEvent, 'seq'> = {
    chainId, taskId, kind: 'runtime/continue-requested', author: 'system', at,
    payload: {
      requestId: 'req-1', target, expectedInterruptionId: 'int-1',
      controlRef: 'ctl-1', sourceKind: 'board', qualityScope: [],
      ...(note === undefined ? {} : { continuationNote: note }),
    },
  };
  await store.append(continueEvent);
  const service = new KanbanService(store);
  return { store, service, dir, target };
}


/**
 * A minimal role view carrying the recovery facts, so the rendering of the
 * recovery section is exercised with the real projected facts.
 */
function viewWithRecovery(recovery: RoleContractRecovery): RoleContractView {
  return {
    role: 'pt',
    scenario: 'resume',
    chainId,
    taskId,
    contractVersion: 'v2',
    task: [{ id: 'task:t', text: 'D body fact', sourceRefs: ['task:t'], producer: 'system', status: 'current' }],
    basis: [],
    delivery: [],
    upstream: [],
    references: [],
    issues: [],
    bindings: [],
    errorRoutes: [],
    recovery,
    revisions: { active: [], pending: [] },
    deliveryContext: {
      phase: 'pt',
      items: [],
      featurePushRequired: false,
      roleBindings: [],
      currentTarget: null,
    } as unknown as RoleContractView['deliveryContext'],
    recentRejections: [],
  };
}

describe('human continuation note', () => {
  it('includes only human comments from this interruption before the explicit note', async () => {
    const { service } = await fixture('check both');
    const state = await service.snapshot();
    const stop = state.events.find(event => event.kind === 'runtime/interrupted')!;
    const comment = { ...stop, kind: 'task/commented' as const, author: 'human' as const, payload: { body: 'ignore' } };
    const events = [...state.events, { ...comment, seq: stop.seq - 1 }, { ...comment, seq: stop.seq + 2 },
      { ...comment, seq: stop.seq + 0.1, author: 'system' as const },
      { ...comment, seq: stop.seq + 0.2, taskId: 'other' },
      { ...comment, seq: stop.seq + 0.3, payload: { body: 'fixed config' } }].sort((a,b) => a.seq - b.seq);
    const recovery = resolveRecoveryFacts({ ...state, events }, state.tasks.get(taskId)!)[0]!;
    expect(recovery.continuationNote).toBe('fixed config\ncheck both');
    expect(renderRoleContract(viewWithRecovery(recovery))).toContain('fixed config');
  });

  it('expires the old continuation on a second stop and binds the next note to only its own interval', async () => {
    const { service, target } = await fixture('obsolete direction');
    const state = await service.snapshot();
    const task = state.tasks.get(taskId)!;
    const first = state.events.find(event => event.kind === 'runtime/interrupted')!;
    const resumed = state.events.find(event => event.kind === 'runtime/continue-requested')!;
    const second = { ...first, seq: resumed.seq + 1, payload: { ...first.payload, id:'int-2', detail:'new stop' } };
    const interruptions = new Map(state.runtime.interruptions);
    interruptions.set('int-2', { ...interruptions.get('int-1')!, id:'int-2', detail:'new stop' });
    const stopped = { ...state, events:[...state.events,second], runtime:{ ...state.runtime, interruptions } };
    const active = resolveRecoveryFacts(stopped, task)[0]!;
    expect(active.continuationNote).toBeNull();
    expect(active.runtimeInterruption?.id).toBe('int-2');
    const receipts = new Map(state.runtime.continueReceipts);
    const receipt = [...receipts.values()][0]!;
    receipts.set('req-2', { ...receipt, requestId:'req-2', expectedInterruptionId:'int-2', continuationNote:'confirm next', target });
    const comment = { ...second, kind:'task/commented' as const, author:'human' as const };
    const events = [...stopped.events,
      { ...comment, seq:second.seq+1, payload:{body:'first comment'} },
      { ...comment, seq:second.seq+2, taskId:'other', payload:{body:'wrong card'} },
      { ...comment, seq:second.seq+3, payload:{body:'second comment'} },
      { ...resumed, seq:second.seq+4, payload:{...resumed.payload,requestId:'req-2',expectedInterruptionId:'int-2'} },
      { ...comment, seq:second.seq+5, payload:{body:'later draft'} }];
    const after = resolveRecoveryFacts({...stopped,events,runtime:{...stopped.runtime,continueReceipts:receipts}}, task)[0]!;
    expect(after.continuationNote).toBe(['first comment','second comment','confirm next'].join(String.fromCharCode(10)));
    expect(renderRoleContract(viewWithRecovery(after))).not.toContain('obsolete direction');
  });

  it('carries the note into the resume prompt as a note', async () => {
    const { service, target } = await fixture('re-run the failing check first');
    const state = await service.snapshot();
    const task = state.tasks.get(taskId)!;
    const recovery = resolveRecoveryFacts(state, task)[0]!;
    expect(recovery.continuationNote).toBe('re-run the failing check first');

    const rendered = renderRoleContract(viewWithRecovery(recovery));
    expect(rendered).toContain('human continuation note');
    expect(rendered).toContain('re-run the failing check first');
    expect(rendered).toContain('环境复审由你结合本项目规范判断；插件不做自动探测，也不推断环境已恢复。');
    expect(rendered).toContain('若项目有可复查同一故障的现成方法，在当前角色权限内执行并记录实际方法、结果和证据。');
    expect(rendered).toContain('若无法核实，说明缺少的条件或证据；只继续不依赖该条件的工作，不要把推测当成恢复结论或绕过完成闸门。');
    // The note is labelled as a note: it is not the stop reason and not the
    // approved contract.
    expect(rendered).toMatch(/human continuation note[^\n]*非授权、非停因、非合同/);
    expect(target.taskId).toBe(taskId);
  });

  it('continues without a note and renders no continuation note line', async () => {
    const { service } = await fixture(undefined);
    const state = await service.snapshot();
    const task = state.tasks.get(taskId)!;
    const recovery = resolveRecoveryFacts(state, task)[0]!;
    expect(recovery.continuationNote ?? null).toBeNull();
    const rendered = renderRoleContract(viewWithRecovery(recovery));
    expect(rendered).toContain('本次恢复：');
    expect(rendered).not.toContain('human continuation note');
  });

  it('does not add environment recheck guidance to a non-environment interruption', async () => {
    const { service } = await fixture(undefined);
    const state = await service.snapshot();
    const task = state.tasks.get(taskId)!;
    const recovery = resolveRecoveryFacts(state, task)[0]!;
    const rendered = renderRoleContract(viewWithRecovery({
      ...recovery,
      runtimeInterruption: { ...recovery.runtimeInterruption!, category: 'runtime-assembly' },
    }));

    expect(rendered).not.toContain('环境复审由你结合本项目规范判断');
  });
});
