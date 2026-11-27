import { describe, expect, it } from 'vitest';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import { runtimeTargetKey } from '../../src/domain/runtime-execution.js';
import { resolveRecoveryFacts } from '../../src/dispatcher/contract-view.js';
import { renderRoleContract, renderRoleContractDetailed } from '../../src/dispatcher/contract-context.js';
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
  };
}

describe('human continuation note', () => {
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

  it('prefers the active interruption over a previous continuation receipt', async () => {
    const { store, service, target } = await fixture('old note');
    const at = Date.now();
    await store.append({ chainId, taskId, kind: 'runtime/round-opened', author: 'system', at,
      payload: { target, roundId: 'round-2', previousRoundId: 'round-1', cause: 'continue',
        controlRef: 'ctl-1', policySnapshot: DEFAULT_RUNTIME_POLICY } });
    await store.append({ chainId, taskId, kind: 'runtime/interrupted', author: 'system', at,
      payload: { id: 'int-2', identity: null, target, code: 'host-interrupted', category: 'runtime-assembly',
        source: 'host', confidence: 'verified', detail: 'new failure', evidenceRefs: ['evidence:2'] } });
    const state = await service.snapshot();
    const recovery = resolveRecoveryFacts(state, state.tasks.get(taskId)!)[0]!;
    expect(recovery.runtimeInterruption).toMatchObject({ id: 'int-2', detail: 'new failure' });
    expect(recovery.status).toBe('unknown');
    expect(renderRoleContract(viewWithRecovery(recovery))).toContain('new failure');
  });

  it('labels a receipt-bound interruption as previous after a new round', async () => {
    const { store, service, target } = await fixture();
    await store.append({ chainId, taskId, kind: 'runtime/round-opened', author: 'system', at: Date.now(),
      payload: { target, roundId: 'round-2', previousRoundId: 'round-1', cause: 'continue',
        controlRef: 'ctl-1', policySnapshot: DEFAULT_RUNTIME_POLICY } });
    const state = await service.snapshot();
    const recovery = resolveRecoveryFacts(state, state.tasks.get(taskId)!)[0]!;
    expect(recovery.runtimeInterruption).toMatchObject({ id: 'int-1', scope: 'previous' });
    expect(renderRoleContract(viewWithRecovery(recovery))).toContain('上次系统中断原因');
  });

  it('includes the current interruption event as a recovery source', async () => {
    const { store, service, target } = await fixture();
    await store.append({ chainId, taskId, kind: 'runtime/round-opened', author: 'system', at: Date.now(),
      payload: { target, roundId: 'round-2', previousRoundId: 'round-1', cause: 'continue',
        controlRef: 'ctl-1', policySnapshot: DEFAULT_RUNTIME_POLICY } });
    await store.append({ chainId, taskId, kind: 'runtime/interrupted', author: 'system', at: Date.now(),
      payload: { id: 'int-2', identity: null, target, code: 'host-interrupted', category: 'runtime-assembly',
        source: 'host', confidence: 'verified', detail: 'new failure', evidenceRefs: ['evidence:2'] } });
    const state = await service.snapshot();
    const event = state.events.find(event => event.kind === 'runtime/interrupted' && event.payload['id'] === 'int-2')!;
    const recovery = resolveRecoveryFacts(state, state.tasks.get(taskId)!)[0]!;
    expect(recovery.sourceRefs).toContain(`event:${event.seq}`);
  });

  it('follows two legitimate interruptions and displays the receipt bound to the newest continuation round', async () => {
    const { store, service, target } = await fixture('first note');
    const at = Date.now();
    await store.append({ chainId, taskId, kind: 'runtime/round-opened', author: 'system', at,
      payload: { target, roundId: 'round-2', previousRoundId: 'round-1', cause: 'continue',
        controlRef: 'ctl-1', policySnapshot: DEFAULT_RUNTIME_POLICY } });
    await store.append({ chainId, taskId, kind: 'runtime/interrupted', author: 'system', at,
      payload: { id: 'int-2', identity: null, target, code: 'host-interrupted', category: 'runtime-assembly',
        source: 'host', confidence: 'verified', detail: 'second stop', evidenceRefs: ['evidence:2'] } });
    await store.append({ chainId, taskId, kind: 'runtime/continue-requested', author: 'system', at,
      payload: { requestId: 'req-2', target, expectedInterruptionId: 'int-2', controlRef: 'ctl-2',
        sourceKind: 'board', qualityScope: [], continuationNote: 'second note' } });
    await store.append({ chainId, taskId, kind: 'runtime/round-opened', author: 'system', at,
      payload: { target, roundId: 'round-3', previousRoundId: 'round-2', cause: 'continue',
        controlRef: 'ctl-2', policySnapshot: DEFAULT_RUNTIME_POLICY } });
    const state = await service.snapshot();
    expect(state.runtime.continueReceipts.get('req-1')?.roundId).toBe('round-2');
    expect(state.runtime.continueReceipts.get('req-2')?.roundId).toBe('round-3');
    const recovery = resolveRecoveryFacts(state, state.tasks.get(taskId)!)[0]!;
    expect(recovery.runtimeInterruption).toMatchObject({ id: 'int-2', scope: 'previous', detail: 'second stop' });
    expect(recovery.continuationNote).toBe('second note');
    const rendered = renderRoleContract(viewWithRecovery(recovery));
    expect(rendered).toContain('上次系统中断原因');
    expect(rendered).toContain('second stop');
    expect(rendered).not.toContain('the host socket closed');
    expect(rendered).not.toContain('first note');
  });

  it.each(['task', 'chain'] as const)(
    'does not project a foreign %s interruption or receipt, even with forged cross-target pointers', async difference => {
      const { service, target } = await fixture('local note');
      const state = await service.snapshot();
      // Controlled projection corruption: production event replay rejects these
      // forged cross-target pointers, so this is a defensive resolver test.
      const foreignTarget = { ...target, ...(difference === 'task' ? { taskId: 'another-task' } : { chainId: 'another-chain' }) };
      const localInterruption = state.runtime.interruptions.get('int-1')!;
      state.runtime.interruptions = new Map([['foreign-int', { ...localInterruption, id: 'foreign-int', target: foreignTarget, detail: 'foreign stop' }]]);
      const localReceipt = state.runtime.continueReceipts.get('req-1')!;
      state.runtime.continueReceipts = new Map([['foreign-request', { ...localReceipt, requestId: 'foreign-request', target: foreignTarget,
        expectedInterruptionId: 'foreign-int', continuationNote: 'foreign note' }]]);
      const key = runtimeTargetKey(target);
      const current = state.runtime.currentByTarget.get(key)!;
      state.runtime.currentByTarget = new Map([[key, { ...current, interruptionId: 'foreign-int' }]]);
      const recovery = resolveRecoveryFacts(state, state.tasks.get(taskId)!)[0]!;
      expect(recovery.runtimeInterruption ?? null).toBeNull();
      expect(recovery.continuationNote ?? null).toBeNull();
      const rendered = renderRoleContract(viewWithRecovery(recovery));
      expect(rendered).not.toContain('foreign stop');
      expect(rendered).not.toContain('foreign note');
    });

  it.each(['task', 'chain'] as const)(
    'does not borrow an interruption from another %s through a matching local receipt', async difference => {
      const { service, target } = await fixture();
      const state = await service.snapshot();
      // Controlled projection corruption, not a possible accepted event sequence.
      const foreignTarget = { ...target, ...(difference === 'task' ? { taskId: 'another-task' } : { chainId: 'another-chain' }) };
      const localInterruption = state.runtime.interruptions.get('int-1')!;
      state.runtime.interruptions = new Map([['int-1', { ...localInterruption, target: foreignTarget, detail: 'foreign stop' }]]);
      const key = runtimeTargetKey(target);
      const current = state.runtime.currentByTarget.get(key)!;
      state.runtime.currentByTarget = new Map([[key, { ...current, interruptionId: null }]]);
      const receipt = state.runtime.continueReceipts.get('req-1')!;
      state.runtime.continueReceipts = new Map([['req-1', { ...receipt, roundId: current.roundId }]]);
      const recovery = resolveRecoveryFacts(state, state.tasks.get(taskId)!)[0]!;
      expect(recovery.runtimeInterruption ?? null).toBeNull();
      expect(renderRoleContract(viewWithRecovery(recovery))).not.toContain('foreign stop');
    });

  it('does not present an old receipt from a different round as the previous stop', async () => {
    const { service, target } = await fixture();
    const state = await service.snapshot();
    // Controlled projection negative: preserve the receipt's actual bound
    // round while presenting a different current round without an interruption.
    const key = runtimeTargetKey(target);
    const current = state.runtime.currentByTarget.get(key)!;
    state.runtime.currentByTarget = new Map([[key, { ...current, roundId: 'later-round', interruptionId: null }]]);
    const receipt = state.runtime.continueReceipts.get('req-1')!;
    state.runtime.continueReceipts = new Map([['req-1', { ...receipt, roundId: 'earlier-continuation-round' }]]);
    const recovery = resolveRecoveryFacts(state, state.tasks.get(taskId)!)[0]!;
    expect(recovery.runtimeInterruption ?? null).toBeNull();
  });

  it.each(['task', 'chain'] as const)(
    'keeps the current local stop when a foreign %s continuation receipt is newer', async difference => {
      const { service, target } = await fixture('local note');
      const state = await service.snapshot();
      // Controlled projection with another target's receipt ordered last.
      const foreignTarget = { ...target, ...(difference === 'task' ? { taskId: 'another-task' } : { chainId: 'another-chain' }) };
      const receipt = state.runtime.continueReceipts.get('req-1')!;
      state.runtime.continueReceipts.set('foreign-request', { ...receipt, requestId: 'foreign-request', target: foreignTarget,
        continuationNote: 'foreign note', expectedInterruptionId: 'foreign-int' });
      const recovery = resolveRecoveryFacts(state, state.tasks.get(taskId)!)[0]!;
      expect(recovery.runtimeInterruption).toMatchObject({ id: 'int-1', scope: 'current', detail: 'the host socket closed' });
      expect(recovery.continuationNote).toBe('local note');
      expect(renderRoleContract(viewWithRecovery(recovery))).not.toContain('foreign note');
    });

  it('demotes task body headings without changing fenced content or exact paths', async () => {
    const { service } = await fixture();
    const state = await service.snapshot();
    const recovery = resolveRecoveryFacts(state, state.tasks.get(taskId)!)[0]!;
    const body = ['# Task heading', '## Nested risk', 'Do not alter /tmp/a#b or abc123.',
      '```md', '# sample heading', '```', '~~~sh', '## literal command', '~~~'].join('\n');
    const rendered = renderRoleContract(viewWithRecovery(recovery), { task: { title: 'D', body, status: 'running' } });
    expect(rendered).toContain('任务说明，非合同');
    expect(rendered).toContain('#### Task heading\n##### Nested risk');
    expect(rendered).toContain('```md\n# sample heading\n```');
    expect(rendered).toContain('~~~sh\n## literal command\n~~~');
    expect(rendered).toContain('Do not alter /tmp/a#b or abc123.');
  });

  it('removes only the known copied V delivery contract while preserving task-specific lines', async () => {
    const { service } = await fixture();
    const state = await service.snapshot();
    const recovery = resolveRecoveryFacts(state, state.tasks.get(taskId)!)[0]!;
    const copied = '- 交付对象挂载位置：handoff.metadata 的顶层键（键名见 schema；不要放进 metadata.handoff 或其它嵌套层）；delivery keys required=[goal, increment]; declared=[goal, increment]；goal/increment 按上方绑定值原样挂载。';
    const body = ['## 本轮任务', '- identity: role=w; kernel=v; phase=w2; chainId=ch-note; contractVersion=v2; scenario=initial; V taskId=null',
      '## 交付与受阻处理', copied, '- 独有风险：不要覆盖 /work/exact sha256=abc123', '```', copied, '```'].join('\n');
    const rendered = renderRoleContract({ ...viewWithRecovery(recovery), role: 'w2', deliveryContext: { ...viewWithRecovery(recovery).deliveryContext, phase: 'w2' } }, { task: { title: 'D', body, status: 'running' } });
    expect(rendered.split(copied)).toHaveLength(2);
    expect(rendered).toContain('- 独有风险：不要覆盖 /work/exact sha256=abc123');
    expect(rendered).toContain('```\n' + copied + '\n```');
    expect(rendered).toContain('chainId=ch-note');
  });

  it('removes the historical P copied V delivery directives but keeps the P task and unique facts', async () => {
    const { service } = await fixture();
    const state = await service.snapshot();
    const recovery = resolveRecoveryFacts(state, state.tasks.get(taskId)!)[0]!;
    const copied = '- 交付对象挂载位置：handoff.metadata 的顶层键（键名见 schema；不要放进 metadata.handoff 或其它嵌套层）；delivery keys required=[goal, increment]; declared=[goal, increment]。';
    const body = ['## 本轮任务', '- identity: role=p; kernel=v; phase=p; chainId=ch-note; contractVersion=v2; scenario=initial',
      '- 阶段任务：完成计划。', '## 交付与受阻处理', copied,
      '- P 阶段交付：按本轮 P 角色合同形成计划与风险判定；goal 与 increment 按上方绑定值原样挂载。',
      '- 独有验收：pnpm test:run tests/exact.ts /repo/a abc123', '```', copied, '```'].join('\n');
    const rendered = renderRoleContract({ ...viewWithRecovery(recovery), role: 'p', deliveryContext: { ...viewWithRecovery(recovery).deliveryContext, phase: 'p' } },
      { task: { title: 'P', body, status: 'running' } });
    expect(rendered.split(copied)).toHaveLength(2);
    expect(rendered).not.toContain('goal 与 increment 按上方绑定值原样挂载');
    expect(rendered).toContain('P 阶段交付：按本轮 P 角色合同形成计划与风险判定');
    expect(rendered).toContain('pnpm test:run tests/exact.ts /repo/a abc123');
    expect(rendered).toContain('```\n' + copied + '\n```');
  });

  it('preserves copied-looking P text from another chain or role and inside tilde fences', async () => {
    const { service } = await fixture();
    const state = await service.snapshot();
    const recovery = resolveRecoveryFacts(state, state.tasks.get(taskId)!)[0]!;
    const copied = '- 交付对象挂载位置：handoff.metadata 的顶层键（键名见 schema；不要放进 metadata.handoff 或其它嵌套层）；delivery keys required=[goal, increment]; declared=[goal, increment]。';
    const view = { ...viewWithRecovery(recovery), role: 'p' as const,
      deliveryContext: { ...viewWithRecovery(recovery).deliveryContext, phase: 'p' as const } };
    const render = (identity: string) => renderRoleContract(view, { task: { title: 'P', status: 'running',
      body: ['## 本轮任务', identity, '## 交付与受阻处理', copied].join('\n') } });
    // The delivery contract is owned by the system rendering, so a body copy
    // of it is a restatement of the contract, not a task-only fact: it is
    // dropped for every chain and role, and the authoritative contract is
    // rendered instead. Task-authored content around it is kept verbatim.
    for (const identity of [
      '- identity: role=p; kernel=v; phase=p; chainId=another-chain; contractVersion=v2; scenario=initial',
      '- identity: role=pt; kernel=v; phase=pt; chainId=ch-note; contractVersion=v2; scenario=initial; V taskId=null',
    ]) {
      const rendered = render(identity);
      expect(rendered).not.toContain(copied);
      expect(rendered).toContain(identity);
      expect(rendered).toContain('- 交付对象挂载位置：handoff.metadata 的**顶层键**');
      expect(rendered).toContain('- delivery keys (handoff.metadata; derived from describeRoleDelivery):');
    }
    const fenced = renderRoleContract(view, { task: { title: 'P', status: 'running', body: [
      '## 本轮任务', '- identity: role=p; kernel=v; phase=p; chainId=ch-note; contractVersion=v2; scenario=initial',
      '## 交付与受阻处理', '~~~text', copied, '~~~',
    ].join('\n') } });
    expect(fenced).toContain('~~~text\n' + copied + '\n~~~');
  });

  it('removes the known copied V delivery contract from a historical PT task', async () => {
    const { service } = await fixture();
    const state = await service.snapshot();
    const recovery = resolveRecoveryFacts(state, state.tasks.get(taskId)!)[0]!;
    const copied = '- 交付对象挂载位置：handoff.metadata 的顶层键（键名见 schema；不要放进 metadata.handoff 或其它嵌套层）；delivery keys required=[goal, increment]; declared=[goal, increment]；goal/increment 按上方绑定值原样挂载。';
    const body = ['## 本轮任务', '- identity: role=pt; kernel=v; phase=pt; chainId=ch-note; contractVersion=v2; scenario=initial; V taskId=null',
      '## 交付与受阻处理', copied, '- PT 评审：保留完整建议 /repo/exact', '~~~', copied, '~~~'].join('\n');
    const rendered = renderRoleContract(viewWithRecovery(recovery), { task: { title: 'PT', body, status: 'running' } });
    expect(rendered.split(copied)).toHaveLength(2);
    expect(rendered).toContain('PT 评审：保留完整建议 /repo/exact');
    expect(rendered).toContain('~~~\n' + copied + '\n~~~');
  });

  it('keeps focus field provenance in diagnostics instead of model prose', async () => {
    const { service } = await fixture();
    const state = await service.snapshot();
    const recovery = resolveRecoveryFacts(state, state.tasks.get(taskId)!)[0]!;
    const result = renderRoleContractDetailed(viewWithRecovery(recovery),
      { task: { title: 'D', body: 'Risk and /path/abc', status: 'running' } });
    const focus = result.text.split('### 本轮焦点')[1]!.split('### 当前任务详细上下文')[0]!;
    expect(focus).not.toMatch(/sourceField=|MATRIX_NAVIGATION_CUES|RoleContractView/);
    expect(result.focusDiagnostics.some(fact => fact.sourceFields?.includes('MATRIX_NAVIGATION_CUES.pt.resume'))).toBe(true);
    expect(result.focusDiagnostics.some(fact => fact.sourceRefs.includes(`task:${taskId}`))).toBe(true);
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
