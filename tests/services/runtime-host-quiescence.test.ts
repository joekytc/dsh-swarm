import { describe, expect, it } from 'vitest';
import type { RuntimeIdentity } from '../../src/domain/runtime-execution.js';
import { bindRuntimeIdentity, runtimeIdentityForAgent } from '../../src/services/runtime-identity-binding.js';
import { quiesceRuntimeAgent, type RuntimeQuiescenceHost } from '../../src/services/runtime-host-quiescence.js';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('runtime host quiescence', () => {
  it('waits for the exact Agent to become idle, closes its terminals, then returns evidence', async () => {
    const idle = deferred<void>();
    let status = 'running';
    const cancelCalls: Array<[unknown, unknown]> = [];
    const agent = {
      id: 'kbn-task-runtime-stop',
      get status() { return status; },
      cancel(cause: unknown, options?: unknown) { cancelCalls.push([cause, options]); },
      whenIdle: () => idle.promise,
    };
    const terminalSessions = [{ sessionId: 'pty-task-shell' }];
    const killed: string[] = [];
    const host = {
      agents: {
        get: (id: string) => id === agent.id ? agent : undefined,
        list: () => [agent],
        isOwnedBy: () => false,
      },
      terminals: {
        list: (owner: unknown) => owner === agent ? [...terminalSessions] : [],
        kill: async (owner: unknown, id: string) => {
          if (owner !== agent) throw new Error('wrong owner');
          killed.push(id);
          const index = terminalSessions.findIndex(session => session.sessionId === id);
          if (index >= 0) terminalSessions.splice(index, 1);
          return true;
        },
        hasOwnerActivity: (owner: unknown) => owner === agent && terminalSessions.length > 0,
      },
      subagents: { waitForChildren: async () => false, listDescendants: async () => [] },
    };

    const pending = quiesceRuntimeAgent(agent.id, host, { reason: 'V2 task blocked', timeoutMs: 1000 });
    expect(cancelCalls).toEqual([[{ kind: 'hook', reason: 'V2 task blocked' }, { keepInbox: true }]]);
    expect(killed).toEqual([]);

    status = 'idle';
    idle.resolve();
    await expect(pending).resolves.toMatchObject({
      sessionId: agent.id,
      agentId: agent.id,
      joinedProgressingChildren: false,
      liveDescendantAgentIds: [],
      terminalSessionIds: ['pty-task-shell'],
      inactiveOneShotDescendantIds: [],
    });
    expect(killed).toEqual(['pty-task-shell']);
    expect(terminalSessions).toEqual([]);
  });

  it('waits for progressing child work before inspecting descendant catalogs', async () => {
    const idle = deferred<void>();
    const childWork = deferred<boolean>();
    let status = 'running';
    let listed = false;
    let settled = false;
    const agent = {
      id: 'kbn-task-runtime-wait-child',
      get status() { return status; },
      cancel() { status = 'idle'; },
      whenIdle: () => idle.promise,
    };
    const host = {
      agents: {
        get: (id: string) => id === agent.id ? agent : undefined,
        list: () => [agent],
        isOwnedBy: () => false,
      },
      terminals: { list: () => [], kill: async () => true, hasOwnerActivity: () => false },
      subagents: {
        waitForChildren: () => childWork.promise,
        listDescendants: async () => { listed = true; return []; },
      },
    };

    const pending = quiesceRuntimeAgent(agent.id, host, { reason: 'V2 task blocked', timeoutMs: 1000 })
      .then(() => { settled = true; });
    idle.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(settled).toBe(false);
    expect(listed).toBe(false);
    childWork.resolve(true);
    await pending;
    expect(listed).toBe(true);
  });

  it('fails closed when a live descendant Agent is omitted from the parent catalog', async () => {
    let rootStatus = 'running';
    const root = {
      id: 'kbn-task-runtime-root',
      get status() { return rootStatus; },
      cancel() { rootStatus = 'idle'; },
      whenIdle: async () => {},
    };
    const child = {
      id: 'kbn-task-runtime-child',
      status: 'idle',
      cancel() {},
      whenIdle: async () => {},
    };
    const host = {
      agents: {
        get: (id: string) => id === root.id ? root : undefined,
        list: () => [root, child],
        isOwnedBy: (id: string, owner: unknown) => id === child.id && owner === root,
      },
      terminals: { list: () => [], kill: async () => true, hasOwnerActivity: () => false },
      subagents: { waitForChildren: async () => false, listDescendants: async () => [] },
    };

    await expect(quiesceRuntimeAgent(root.id, host, { reason: 'V2 task blocked', timeoutMs: 1000 }))
      .rejects.toThrow(/owned descendant Agent activity is present/i);
  });

  it('fails closed when the Agent is absent from the live registry', async () => {
    let terminalCalls = 0;
    const host = {
      agents: { get: () => undefined, list: () => [], isOwnedBy: () => false },
      terminals: {
        list: () => { terminalCalls++; return []; },
        kill: async () => { terminalCalls++; return true; },
        hasOwnerActivity: () => { terminalCalls++; return false; },
      },
      subagents: { waitForChildren: async () => false, listDescendants: async () => [] },
    };

    await expect(quiesceRuntimeAgent('kbn-task-missing', host, { reason: 'V2 task blocked', timeoutMs: 1000 }))
      .rejects.toThrow(/live Agent is unavailable/i);
    expect(terminalCalls).toBe(0);
  });

  it('marks only the quiesced attempt safe for a later identity rebind', async () => {
    const identity: RuntimeIdentity = {
      target: { kind: 'task', chainId: 'chain-bind', taskId: 'task-bind' },
      roundId: 'round-1', attemptId: 'attempt-1', sessionId: 'kbn-task-bind',
    };
    const nextIdentity: RuntimeIdentity = { ...identity, roundId: 'round-2', attemptId: 'attempt-2' };
    const agent = {
      id: identity.sessionId,
      status: 'running' as 'running' | 'idle',
      cancel() { agent.status = 'idle'; },
      whenIdle: async () => undefined,
    };
    const host: RuntimeQuiescenceHost = {
      agents: {
        get: (id: string) => id === agent.id ? agent : undefined,
        list: () => [agent],
        isOwnedBy: () => false,
      },
      terminals: { list: () => [], kill: async () => true, hasOwnerActivity: () => false },
      subagents: { waitForChildren: async () => false, listDescendants: async () => [] },
    };
    bindRuntimeIdentity(agent, identity);

    await quiesceRuntimeAgent(agent.id, host, { reason: 'V2 task blocked', identity });
    expect(runtimeIdentityForAgent(agent)).toBeNull();
    expect(bindRuntimeIdentity(agent, nextIdentity)).toBe(2);
    expect(runtimeIdentityForAgent(agent)).toEqual(nextIdentity);
  });

  it('fails closed when a descendant cannot be stopped with an awaited local Agent', async () => {
    let status = 'running';
    const agent = {
      id: 'kbn-task-runtime-stop',
      get status() { return status; },
      cancel() { status = 'idle'; },
      whenIdle: async () => {},
    };
    const host: RuntimeQuiescenceHost = {
      agents: {
        get: (id: string) => id === agent.id ? agent : undefined,
        list: () => [agent],
        isOwnedBy: () => false,
      },
      terminals: { list: () => [], kill: async () => true, hasOwnerActivity: () => false },
      subagents: {
        waitForChildren: async () => false,
        listDescendants: async () => [{ kind: 'child', id: 'external-run', mode: 'external', activity: 'inactive' }],
      },
    };

    await expect(quiesceRuntimeAgent(agent.id, host, { reason: 'V2 task blocked', timeoutMs: 1000 }))
      .rejects.toThrow(/descendant activity cannot be verified/i);
  });
});
