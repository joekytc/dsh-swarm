import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventWaker } from '../../src/dispatcher/event-waker.js';
import { ChainStallWatchdog, STALL_WATCHDOG_REWAKE_LIMIT, STALL_WATCHDOG_TICKS } from '../../src/dispatcher/stall-watchdog.js';
import { VOrchestrator } from '../../src/dispatcher/v-orchestrator.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import type { ChainOrchestration } from '../../src/dispatcher/phase-model.js';
import type { RuntimePhase } from '../../src/domain/runtime-execution.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { approvedPolicyAdmission } from '../helpers/v2-admission-fixture.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function liveService(storageDir: string, mode: 'closed' | 'open' = 'closed'): KanbanService {
  const store = new FileEventStore(join(storageDir, 'events'));
  const service = new KanbanService(store, undefined, undefined, undefined, () => mode);
  return service;
}

async function createLegacyChain(service: KanbanService, complete = false) {
  const chain = await service.createChain({
    title: complete ? 'complete legacy history' : 'abnormal unfinished legacy',
    ownerSessionId: `owner-${complete ? 'complete' : 'abnormal'}`,
    workspaceDir: '/ws/legacy',
  }, 'human');
  const spec = await service.createSpecCard(chain.id, {
    problem: 'legacy problem',
    solution: 'legacy solution',
    user_stories: [],
    impl_decisions: [],
    testing: 'legacy testing',
    out_of_scope: 'legacy out of scope',
  }, 'human');
  await service.approveSpecCard(spec.id, 'human');
  if (complete) {
    const d = await service.createTask({
      chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute',
      body: 'TARGET_REPO=/repo\nTARGET_BRANCH=main',
    }, 'v');
    await service.claimTask(d.id, 'system');
    await service.completeTask(d.id, {
      summary: 'implementation',
      metadata: { changed_files: ['a.ts'], commit_hash: 'abc123', tdd: { test_files: ['a.test.ts'], test_first: true } },
      completedAt: Date.now(),
    }, 'd', { boundTaskId: d.id });
    const w3 = await service.createTask({ chainId: chain.id, title: 'W3', assignee: 'w', mode: 'kb', parents: [d.id] }, 'v');
    await service.claimTask(w3.id, 'system');
    await service.completeTask(w3.id, {
      summary: 'report', metadata: { kb_url: 'https://kb/report', page_path: 'projects/report.md' }, completedAt: Date.now(),
    }, 'w', { boundTaskId: w3.id });
  }
  return chain;
}

async function createV2Chain(service: KanbanService, suffix: string) {
  const fixture = contractFixture();
  const originalApproval = fixture.index.approvals.get('approval-a')!;
  const approval = {
    ...originalApproval,
    id: `approval-${suffix}`,
    requestId: `approval-request-${suffix}`,
    context: { kind: 'planning' as const, sessionId: `owner-${suffix}`, repoDir: fixture.tempDir },
  };
  const policy = {
    ...fixture.policy,
    ref: { ...fixture.policy.ref, id: `policy-${suffix}` },
    sourceRefs: [approval.id],
  };
  const admission = approvedPolicyAdmission(policy, approval, 'open');
  const chain = await service.createChain({
    title: `persisted V2 ${suffix}`,
    ownerSessionId: `owner-${suffix}`,
    workspaceDir: fixture.tempDir,
    checklistContractVersion: 1,
    executionContractVersion: 2,
    capabilities: {
      openspec: { layout: true, validator: 'local', state: 'available' },
      skills: { installed: [], state: 'available' },
      presets: { registered: ['kanban-v'], state: 'available' },
      mcp: { tapd: false, semble: false, codegraph: false },
      ocr: { available: false, mode: 'degraded', state: 'degraded' },
    },
    v2Admission: admission.v2Admission,
    approvedPolicy: admission.approvedPolicy,
  }, 'human');
  const idempotencyKey = `planning:${canonicalDigest(approval)}`;
  const card = await service.createSpecCard(chain.id, {
    problem: 'Persisted V2 wake fixture',
    solution: 'Create through service admission',
    user_stories: [],
    impl_decisions: [],
    testing: 'Wake through production entry',
    out_of_scope: 'No other behavior',
  }, 'human', undefined, undefined, undefined, idempotencyKey);
  await service.approveSpecCard(card.id, 'human', idempotencyKey);
  return { chain, dispose: fixture.dispose };
}

function orchestrator(
  service: KanbanService,
  storageDir: string,
  orchestrations = new Map<string, ChainOrchestration>(),
  taskChainId?: string,
) {
  const pending: Promise<unknown>[] = [];
  const agent = {
    followup: vi.fn((message: { content: Array<{ text: string }> }) => {
      const text = message.content.map(part => part.text).join('\n');
      const match = text.match(/NEXT_TASK_ASSIGNEE=(\w+) MODE=([\w-]+)/);
      if (!match) return;
      pending.push(createV2PhaseCard(
        service,
        taskChainId ?? text.match(/chain=([^\s]+)/)?.[1] ?? '',
        match[2] === 'openspec' ? 'p' : match[2] as RuntimePhase,
      ));
    }),
    whenIdle: vi.fn(async () => { await Promise.all(pending); }),
    session: { events: [] },
  };
  const agents = {
    create: vi.fn(async () => ({ agent })),
    resume: vi.fn(async () => ({ agent })),
  };
  const configProvider = { getEffective: () => ({ storageDir, wikiVault: { pagePrefix: 'projects/' } }) };
  const ctx = {
    get: (name: string) => name === 'workspaceRegistry'
      ? {
          resolveByPath: async () => ({ id: 'workspace', attachSession: async () => {} }),
          create: async () => ({ id: 'workspace', attachSession: async () => {} }),
        }
      : undefined,
  };
  return {
    orchestrator: new VOrchestrator(ctx as never, service, agents as never, configProvider as never, orchestrations, {} as never),
    agents,
  };
}

async function createV2PhaseCard(
  service: KanbanService,
  chainId: string,
  phase: RuntimePhase,
): Promise<unknown> {
  const target = { kind: 'orchestration' as const, chainId, phase };
  const round = await service.openRuntimeRound(target);
  const identity = await service.reserveRuntimeAttempt(target, round.id);
  await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
    roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
  });
  const phaseRevision = Math.max(0, ...[...service.snapshotSync().runtime.phaseCards.values()]
    .filter(receipt => receipt.target.chainId === chainId && receipt.target.phase === phase)
    .map(receipt => receipt.phaseRevision)) + 1;
  const createRequestId = `w3-g0:${chainId}:${phase}:${phaseRevision}`;
  const callId = `w3-g0-call:${chainId}:${phase}:${phaseRevision}`;
  const admission = await service.issuePhaseCardAdmission({ chainId, phase, phaseRevision, createRequestId, callId });
  return service.createPhaseTask({
    admission, chainId, title: `phase-${phase}`, createRequestId, callId,
  }, 'v');
}

describe('W3-G0 wake convergence gate', () => {
  it('I04 EventWaker re-wakes an admitted V2 chain through V and creates its phase card', async () => {
    const dir = tempDir('w3-g0-i04-');
    const service = liveService(dir, 'open');
    const v2 = await createV2Chain(service, 'i04');
    try {
      const { orchestrator: orch, agents } = orchestrator(service, dir, new Map(), v2.chain.id);
      const decision = vi.spyOn(service, 'evaluateLegacyExecution');
      const waker = new EventWaker(undefined, {} as never);
      waker.setWakeImpl(chainId => orch.wakeV(chainId));
      await waker.onEvent({
        seq: 9999, at: Date.now(), kind: 'spec-card/approved', chainId: v2.chain.id,
        taskId: null, author: 'human', payload: {},
      } as never);
      const state = await service.snapshot();
      expect([...state.tasks.values()].some(task => task.chainId === v2.chain.id && task.assignee === 'p' && task.mode === 'openspec')).toBe(true);
      expect(decision).toHaveBeenCalledTimes(1);
    } finally {
      v2.dispose();
    }
  });

  it('I04 EventWaker refusal preserves every persisted dimension and complete legacy history', async () => {
    const dir = tempDir('w3-g0-i04-legacy-');
    const service = liveService(dir);
    const chain = await createLegacyChain(service);
    const complete = await createLegacyChain(service, true);
    const before = await service.snapshot();
    try {
      const { orchestrator: orch, agents } = orchestrator(service, dir);
      const waker = new EventWaker(undefined, {} as never);
      waker.setWakeImpl(chainId => orch.wakeV(chainId));
      await waker.onEvent({
        seq: 9999, at: Date.now(), kind: 'spec-card/approved', chainId: chain.id,
        taskId: null, author: 'human', payload: {},
      } as never);
      const after = await service.snapshot();
      expect(after).toEqual(before);
      // No V session may be created for a refused chain.
      expect(agents.create).not.toHaveBeenCalled();
      expect(agents.resume).not.toHaveBeenCalled();
      expect(after.chains.get(complete.id)?.status).toBe('completed');
      expect(after.events.some(event => event.chainId === complete.id && event.kind === 'chain/completed')).toBe(true);
      expect(readFileSync(join(dir, 'dispatcher.log'), 'utf8'))
        .toContain(`[v-wake] refused chain=${chain.id} reason=legacy-execution-disabled`);
      const beforeTerminalWake = await service.snapshot();
      await waker.onEvent({
        seq: 10000, at: Date.now(), kind: 'spec-card/approved', chainId: complete.id,
        taskId: null, author: 'human', payload: {},
      } as never);
      expect(await service.snapshot()).toEqual(beforeTerminalWake);
      expect(readFileSync(join(dir, 'dispatcher.log'), 'utf8'))
        .toContain(`[v-wake] refused chain=${complete.id} reason=legacy-execution-disabled`);
    } finally {
      // Services own only temporary stores; the afterEach cleanup removes them.
    }
  });

  it('I05 direct V wake admits V2 and refuses abnormal legacy before persistent or orchestration changes', async () => {
    const dir = tempDir('w3-g0-i05-');
    const service = liveService(dir, 'open');
    const legacy = await createLegacyChain(service);
    const v2 = await createV2Chain(service, 'i05');
    try {
      const orchestrations = new Map<string, ChainOrchestration>();
      const { orchestrator: orch, agents } = orchestrator(service, dir, orchestrations);
      const before = await service.snapshot();
      const logsBefore = existsSync(join(dir, 'dispatcher.log')) ? readFileSync(join(dir, 'dispatcher.log'), 'utf8') : '';
      await orch.wakeV(legacy.id);
      expect(orchestrations.has(legacy.id)).toBe(false);
      expect(agents.create).not.toHaveBeenCalled();
      expect(agents.resume).not.toHaveBeenCalled();
      const after = await service.snapshot();
      expect(after).toEqual(before);
      const logs = readFileSync(join(dir, 'dispatcher.log'), 'utf8');
      expect(logs.slice(logsBefore.length)).toContain(`[v-wake] refused chain=${legacy.id} reason=legacy-execution-disabled`);

      const complete = await createLegacyChain(service, true);
      const beforeComplete = await service.snapshot();
      await orch.wakeV(complete.id);
      expect(agents.create).not.toHaveBeenCalled();
      expect(agents.resume).not.toHaveBeenCalled();
      expect(await service.snapshot()).toEqual(beforeComplete);
      expect(readFileSync(join(dir, 'dispatcher.log'), 'utf8'))
        .toContain(`[v-wake] refused chain=${complete.id} reason=legacy-execution-disabled`);
      expect((await service.snapshot()).events.some(event => event.chainId === complete.id && event.kind === 'chain/completed')).toBe(true);

      const { orchestrator: v2Orch } = orchestrator(service, dir, new Map(), v2.chain.id);
      await v2Orch.wakeV(v2.chain.id);
      const v2After = await service.snapshot();
      expect([...v2After.tasks.values()].some(task => task.chainId === v2.chain.id && task.assignee === 'p' && task.mode === 'openspec')).toBe(true);
    } finally {
      v2.dispose();
    }
  });

  it('I12 stall watchdog skips abnormal legacy without re-wake, comment, block, or snapshot change', async () => {
    const dir = tempDir('w3-g0-i12-');
    const service = liveService(dir, 'open');
    const legacy = await createLegacyChain(service);
    const anchor = await service.createTask({
      chainId: legacy.id, title: 'finished legacy phase', assignee: 'p', mode: 'openspec',
    }, 'v');
    await service.claimTask(anchor.id, 'system');
    await service.completeTask(anchor.id, {
      summary: 'legacy phase complete',
      metadata: { artifacts_path: '/ws/legacy/openspec', pt_decision: { needed: true, reason: 'legacy anchor' } },
      completedAt: Date.now(),
    }, 'p', { boundTaskId: anchor.id });
    expect((await service.snapshot()).chains.get(legacy.id)?.status).toBe('executing');
    try {
      const stallProbe = {
        orchestrationOf: (chainId: string) => ({ chainId, phase: 'p' as const, sessionId: null, waitingOn: null }),
        isWakeInFlight: () => false,
        wake: vi.fn(async () => {}),
      };
      const watchdog = new ChainStallWatchdog({ kanban: service, logFile: join(dir, 'watchdog.log'), stallProbe });
      const state = await service.snapshot();
      for (let round = 0; round < STALL_WATCHDOG_REWAKE_LIMIT + 1; round++) {
        for (let tick = 0; tick < STALL_WATCHDOG_TICKS; tick++) await watchdog.tick(state);
      }
      expect(stallProbe.wake).not.toHaveBeenCalledWith(legacy.id);
      expect(await service.snapshot()).toEqual(state);
      expect((await service.snapshot()).tasks.get(anchor.id)?.status).toBe('done');
      expect((await service.snapshot()).events.some(event =>
        event.taskId === anchor.id && event.kind === 'task/commented'
        && String(event.payload['body']).startsWith('[create-failed]'))).toBe(false);
      const log = (await import('node:fs')).readFileSync(join(dir, 'watchdog.log'), 'utf8');
      expect(log).toContain(`[stall-watchdog] refused chain=${legacy.id} reason=legacy-execution-disabled`);
    } finally {}
  });

  it('I12 stall watchdog leaves complete legacy history readable', async () => {
    const dir = tempDir('w3-g0-i12-terminal-');
    const service = liveService(dir);
    const complete = await createLegacyChain(service, true);
    const before = await service.snapshot();
    const probe = {
      orchestrationOf: (chainId: string) => ({ chainId, phase: 'p' as const, sessionId: null, waitingOn: null }),
      isWakeInFlight: () => false,
      wake: vi.fn(async () => {}),
    };
    const watchdog = new ChainStallWatchdog({ kanban: service, logFile: join(dir, 'watchdog-terminal.log'), stallProbe: probe });
    await watchdog.tick(before);
    const after = await service.snapshot();
    expect(after).toEqual(before);
    expect(after.chains.get(complete.id)?.status).toBe('completed');
    expect(after.events.some(event => event.chainId === complete.id && event.kind === 'chain/completed')).toBe(true);
    expect(probe.wake).not.toHaveBeenCalled();
  });

  it('I12 stall watchdog still re-wakes an admitted V2 chain', async () => {
    const dir = tempDir('w3-g0-i12-v2-');
    const service = liveService(dir, 'open');
    const v2 = await createV2Chain(service, 'i12-positive');
    try {
      const wakePromises: Promise<void>[] = [];
      const { orchestrator: orch, agents } = orchestrator(service, dir, new Map(), v2.chain.id);
      const probe = {
        orchestrationOf: (chainId: string) => ({ chainId, phase: 'p' as const, sessionId: null, waitingOn: null }),
        isWakeInFlight: () => false,
        wake: vi.fn((chainId: string) => {
          const promise = orch.wakeV(chainId);
          wakePromises.push(promise);
          return promise;
        }),
      };
      const watchdog = new ChainStallWatchdog({ kanban: service, logFile: join(dir, 'watchdog-v2.log'), stallProbe: probe });
      const state = await service.snapshot();
      for (let tick = 0; tick < STALL_WATCHDOG_TICKS; tick++) await watchdog.tick(state);
      await Promise.all(wakePromises);
      expect(probe.wake).toHaveBeenCalledWith(v2.chain.id);
      expect([...((await service.snapshot()).tasks.values())].some(task => task.chainId === v2.chain.id && task.assignee === 'p')).toBe(true);
    } finally {
      v2.dispose();
    }
  });
});
