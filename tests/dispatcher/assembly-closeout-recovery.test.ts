import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startDispatcher } from '../../src/dispatcher/assembly.js';
import { Dispatcher } from '../../src/dispatcher/dispatcher.js';
import { Watchdog } from '../../src/dispatcher/watchdog.js';
import { ChainAuditor } from '../../src/dispatcher/chain-auditor.js';
import * as proof from '../../src/dispatcher/merge-proof.js';
import * as gate from '../../src/dispatcher/merge-gate.js';
import * as publications from '../../src/services/contract-publication.js';
import { emptyRuntimeIndex } from '../../src/domain/runtime-execution.js';
import type { BoardState, KanbanEvent } from '../../src/domain/types.js';
import { createContractExecutionFixture } from '../helpers/contract-execution-fixture.js';

const cleanups: (() => void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'assembly-closeout-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const { index: contracts, request: { chainId, taskId } } = createContractExecutionFixture();
  const request: KanbanEvent = { chainId, taskId: null, seq: 1, at: 1, author: 'system', kind: 'chain/merge-requested', payload: { dTaskId: taskId } };
  const state = {
    chains: new Map([[chainId, { id: chainId, executionContractVersion: 2, status: 'awaiting-merge-confirm', workspaceDir: dir }]]),
    tasks: new Map([[taskId, { id: taskId, chainId, assignee: 'd', mode: 'execute', status: 'done' }]]),
    events: [request], contracts, auditWarnings: new Map(), runtime: emptyRuntimeIndex(),
  } as unknown as BoardState;
  const binding = { repoDir: '/repo', worktreeDir: dir, deliveryCommit: 'a'.repeat(40), originDigest: 'b'.repeat(64), targetBranch: 'main', featureBranch: 'feature' };
  const trail = (stage: string) => state.events.push({ ...request, taskId, seq: state.events.length + 1,
    kind: 'chain/closeout-stage', payload: { stage, binding } });
  const calls: string[] = [];
  vi.spyOn(Dispatcher.prototype, 'start').mockImplementation(() => {});
  vi.spyOn(Dispatcher.prototype, 'tick').mockResolvedValue();
  vi.spyOn(Watchdog.prototype, 'start').mockImplementation(() => {});
  vi.spyOn(publications, 'reconcileChainPublications').mockImplementation(async () => {
    calls.push('reconcile');
    return { restored: [], unrepairable: [] };
  });
  vi.spyOn(proof, 'closeoutAuditProof').mockImplementation(() => {
    calls.push('proof');
    return { chainId, taskId, publicationTaskId: 'w3', binding, evidenceDigest: 'c'.repeat(64) };
  });
  const check = vi.spyOn(ChainAuditor.prototype, 'check').mockImplementation(async () => { calls.push('audit'); return []; });
  const merge = vi.spyOn(gate, 'mergeDAfterReview').mockImplementation(async () => {
    calls.push('merge');
    state.chains.get(chainId)!.status = 'completed';
    return 'merged';
  });
  const service = {
    snapshot: async () => state, setOnChainExecutionDone: vi.fn(), setOnTaskCompleted: vi.fn(),
    settlePendingFinalizations: async () => ({}), auditWarning: vi.fn(),
    recordCloseoutStage: vi.fn(async (_id, _task, stage) => { calls.push(stage); trail(stage); }),
  };
  const provider = { service, onMergeConfirmed: undefined as undefined | ((id: string) => Promise<string>) };
  const tools = { guard: () => () => {}, register: () => () => {} };
  const services = { kanban: provider, agents: { list: () => [] }, tools };
  const get = (key: keyof typeof services) => services[key];
  const ctx = { root: { get }, get, effect: (install: () => () => void) => cleanups.push(install()), on: (event: string, listener: () => void) => {
    if (event === 'dispose') cleanups.push(listener);
    return () => true;
  } };
  const config = { mode: 'remote', getEffective: () => ({ storageDir: dir, dispatcher: { maxRetries: 3, heartbeatIntervalSeconds: 60 }, wikiVault: {} }) };
  const start = async () => {
    startDispatcher(ctx as never, config as never);
    expect(provider.onMergeConfirmed).toBeTypeOf('function');
    await setImmediate();
  };
  return { chainId, taskId, state, calls, start, check, merge, service, provider, request, trail };
}

describe('startup closeout reconciliation', () => {
  it('rechecks the complete audit before resuming a requested V2 chain with no stage', async () => {
    const f = fixture();
    await f.start();
    expect(f.calls).toEqual(['proof', 'reconcile', 'audit', 'proof', 'audit-verified', 'merge']);
    expect(f.state.chains.get(f.chainId)?.status).toBe('completed');
  });

  it.each(['missing request', 'non-system request', 'different D', 'missing approval', 'legacy', 'cancelled', 'unknown remote', 'unknown finalization', 'unresolved warning'])(
    'does not auto-replay %s', async scenario => {
      const f = fixture();
      if (scenario === 'missing request') f.state.events.length = 0;
      if (scenario === 'non-system request') f.request.author = 'human';
      if (scenario === 'different D') {
        f.state.tasks.set('other', { ...f.state.tasks.get(f.taskId)!, id: 'other' });
        f.request.payload['dTaskId'] = 'other';
      }
      if (scenario === 'missing approval') f.state.contracts!.consumedApprovals.clear();
      if (scenario === 'legacy') f.state.chains.get(f.chainId)!.executionContractVersion = null;
      if (scenario === 'cancelled') {
        f.trail('audit-verified');
        const target = { kind: 'task' as const, chainId: f.chainId, taskId: f.taskId };
        f.state.runtime.currentByTarget.set('d', { target, interruptionId: 'stop', roundId: 'r', attemptId: null });
        f.state.runtime.interruptions.set('stop', { target, code: 'user-cancelled' } as never);
      }
      if (scenario === 'unknown remote') { f.trail('remote-uncertain'); f.trail('audit-verified'); }
      if (scenario === 'unknown finalization') f.state.runtime.finalization.set('external', {
        operationKey: 'external', kind: 'external', completionRequestId: 'req', evidenceRefs: [], result: 'unknown',
        target: { kind: 'task', chainId: f.chainId, taskId: f.taskId },
      });
      if (scenario === 'unresolved warning') f.state.auditWarnings.set(f.chainId, { confirmedAt: null, resolvedAt: null } as never);
      await f.start();
      expect(f.check).not.toHaveBeenCalled();
      expect(f.service.recordCloseoutStage).not.toHaveBeenCalled();
      expect(f.merge).not.toHaveBeenCalled();
    });

  it('does not settle an unknown result with a receipt from a different repository', async () => {
    const f = fixture();
    f.trail('remote-uncertain');
    f.trail('remote-verified');
    const receipt = f.state.events.at(-1)!;
    receipt.payload['binding'] = { ...(receipt.payload['binding'] as object), repoDir: '/sibling' };
    await f.start();
    expect(f.check).not.toHaveBeenCalled();
    expect(f.merge).not.toHaveBeenCalled();
  });

  it('accepts a later verified remote receipt for the same binding', async () => {
    const f = fixture();
    f.trail('remote-uncertain');
    f.trail('remote-verified');
    await f.start();
    expect(f.merge).toHaveBeenCalledOnce();
  });

  it('checks the approval again if it is withdrawn during audit', async () => {
    const f = fixture();
    f.check.mockImplementationOnce(async () => { f.state.contracts!.consumedApprovals.clear(); return []; });
    await f.start();
    expect(f.check).toHaveBeenCalledOnce();
    expect(f.service.recordCloseoutStage).not.toHaveBeenCalled();
    expect(f.merge).not.toHaveBeenCalled();
  });

  it('blocks a new audit finding and permits a clean explicit retry', async () => {
    const f = fixture();
    f.check.mockResolvedValueOnce([{ source: 'audit', detail: 'changed', paths: [] }]);
    await f.start();
    expect(f.service.auditWarning).toHaveBeenCalledOnce();
    expect(f.merge).not.toHaveBeenCalled();
    expect(await f.provider.onMergeConfirmed!(f.chainId)).toBe('merged');
    expect(f.merge).toHaveBeenCalledOnce();
  });

  it('coalesces a concurrent HTTP retry with startup before the audit receipt', async () => {
    const f = fixture();
    f.trail('audit-verified');
    let resume!: () => void;
    const held = new Promise<void>(resolve => { resume = resolve; });
    f.check.mockImplementation(async () => { await held; return []; });
    await f.start();
    const retry = f.provider.onMergeConfirmed!(f.chainId);
    resume();
    expect(await retry).toBe('merged');
    await setImmediate();
    expect(f.check).toHaveBeenCalledOnce();
    expect(f.service.recordCloseoutStage).toHaveBeenCalledOnce();
    expect(f.merge).toHaveBeenCalledOnce();
  });
});
