import { describe, expect, it } from 'vitest';
import type { RuntimeIdentity } from '../../src/domain/runtime-execution.js';
import { bindRuntimeIdentity, markRuntimeAgentQuiescent, runtimeIdentityForAgent } from '../../src/services/runtime-identity-binding.js';
import { quiesceMissingRuntimeAgent, quiesceRuntimeAgent, type RuntimeQuiescenceHost } from '../../src/services/runtime-host-quiescence.js';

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
  it('uses DSH jobs and descendant catalogs when the optional terminal service is absent', async () => {
    const identity: RuntimeIdentity = {
      target: { kind: 'task', chainId: 'chain-host-api', taskId: 'task-host-api' },
      roundId: 'round-host-api', attemptId: 'attempt-host-api', sessionId: 'kbn-task-host-api',
    };
    const agent = {
      id: identity.sessionId,
      status: 'running' as 'running' | 'idle',
      cancel() { agent.status = 'idle'; },
      whenIdle: async () => undefined,
    };
    const jobs = [{ id: 'bash-1', owner: identity.sessionId, status: 'running' }];
    const killed: string[] = [];
    const host = {
      agents: {
        get: (id: string) => id === agent.id ? agent : undefined,
        list: () => [agent],
        isOwnedBy: () => false,
      },
      jobs: {
        list: (owner: string) => jobs.filter(job => job.owner === owner).map(job => ({ ...job })),
        kill: (id: string, owner: string) => {
          const job = jobs.find(value => value.id === id && value.owner === owner);
          if (!job) throw new Error('wrong job owner');
          killed.push(id);
          job.status = 'stopping';
          return 'requested';
        },
        wait: async (id: string, _timeout: number, owner: string) => {
          const job = jobs.find(value => value.id === id && value.owner === owner);
          if (!job) throw new Error('wrong job owner');
          job.status = 'killed';
          return { ...job };
        },
      },
      subagents: { listDescendants: async () => [] },
    };
    bindRuntimeIdentity(agent, identity);

    const evidence = await quiesceRuntimeAgent(agent.id, host as unknown as RuntimeQuiescenceHost, {
      reason: 'approved same-card revision', identity, timeoutMs: 1000,
    });
    expect(killed).toEqual(['bash-1']);
    expect(evidence).toMatchObject({
      sessionId: identity.sessionId,
      agentId: identity.sessionId,
      agentPresence: 'present',
      stoppedJobIds: ['bash-1'],
      terminalSessionIds: [],
      liveDescendantAgentIds: [],
    });
    expect(runtimeIdentityForAgent(agent)).toBeNull();
  });

  it('uses the current subagents.rootOf ownership API without the removed agents.isOwnedBy', async () => {
    const root = {
      id: 'kbn-task-root-of', status: 'running' as 'running' | 'idle',
      cancel() { root.status = 'idle'; }, whenIdle: async () => undefined,
    };
    const unrelated = {
      id: 'kbn-unrelated-root', status: 'idle' as 'running' | 'idle',
      cancel() {}, whenIdle: async () => undefined,
    };
    const host = {
      agents: {
        get: (id: string) => [root, unrelated].find(agent => agent.id === id),
        list: () => [root, unrelated],
      },
      jobs: { list: () => [], kill: () => 'already-finished' as const, wait: async (id: string) => ({ id, status: 'completed' }) },
      subagents: {
        listDescendants: async () => [],
        rootOf: (agent: unknown) => agent === root || agent === unrelated ? agent : (() => {
          const error = new Error('not an accessible tree member') as Error & { code: string };
          error.code = 'UNAUTHORIZED';
          throw error;
        })(),
      },
    };

    const evidence = await quiesceRuntimeAgent(root.id, host as unknown as RuntimeQuiescenceHost, {
      reason: 'continue after host upgrade', timeoutMs: 1000,
    });

    expect(evidence.liveDescendantAgentIds).toEqual([]);
  });

  it('uses the scoped descendant catalog for non-managed delegated Agents denied by rootOf', async () => {
    const root = {
      id: 'kbn-task-root-catalog', status: 'running' as 'running' | 'idle',
      cancel() { root.status = 'idle'; }, whenIdle: async () => undefined,
    };
    let child: {
      id: string; status: 'running' | 'idle'; cancel(): void; whenIdle(): Promise<void>;
    };
    const unrelated = {
      id: 'kbn-unrelated-catalog', status: 'idle' as const,
      cancel() {}, whenIdle: async () => undefined,
    };
    let liveAgents: unknown[];
    child = {
      id: 'kbn-nonmanaged-child', status: 'running',
      cancel() { child.status = 'idle'; liveAgents = liveAgents.filter(agent => agent !== child); },
      whenIdle: async () => undefined,
    };
    liveAgents = [root, child, unrelated];
    let catalogReads = 0;
    const host = {
      agents: {
        get: (id: string) => liveAgents.find(agent => (agent as { id: string }).id === id),
        list: () => liveAgents,
      },
      jobs: { list: () => [], kill: () => 'already-finished' as const, wait: async (id: string) => ({ id, status: 'completed' }) },
      subagents: {
        listDescendants: async () => {
          catalogReads += 1;
          return [{
            kind: 'child' as const, id: child.id, mode: 'one-shot' as const,
            activity: catalogReads === 1 ? 'running' as const : 'inactive' as const,
            hasChildren: false, parentId: root.id, depth: 1,
          }];
        },
        rootOf: (agent: unknown) => {
          if (agent === root || agent === unrelated) return agent;
          const error = new Error('non-managed delegation') as Error & { code: string };
          error.code = 'UNAUTHORIZED';
          throw error;
        },
      },
    };

    await expect(quiesceRuntimeAgent(root.id, host as unknown as RuntimeQuiescenceHost, {
      reason: 'continue after host upgrade', timeoutMs: 1000,
    })).resolves.toMatchObject({ agentPresence: 'present' });
    expect(child.status).toBe('idle');
  });

  it('accepts quiescence when the same Agent has already rebound to a newer attempt', async () => {
    const oldIdentity: RuntimeIdentity = {
      target: { kind: 'task', chainId: 'chain-rebind', taskId: 'task-rebind' },
      roundId: 'round-old', attemptId: 'attempt-old', sessionId: 'kbn-task-rebind',
    };
    const newIdentity: RuntimeIdentity = { ...oldIdentity, roundId: 'round-new', attemptId: 'attempt-new' };
    const agent = {
      id: oldIdentity.sessionId,
      status: 'idle' as 'running' | 'idle',
      cancel() { agent.status = 'idle'; },
      whenIdle: async () => undefined,
    };
    const host = {
      agents: {
        get: (id: string) => id === agent.id ? agent : undefined,
        list: () => [agent],
        isOwnedBy: () => false,
      },
      jobs: { list: () => [], kill: () => 'already-finished' as const, wait: async (id: string) => ({ id, status: 'completed' }) },
      subagents: { listDescendants: async () => [] },
    };
    bindRuntimeIdentity(agent, oldIdentity);
    expect(markRuntimeAgentQuiescent(agent, oldIdentity)).toBe(true);
    bindRuntimeIdentity(agent, newIdentity);

    const evidence = await quiesceRuntimeAgent(agent.id, host as unknown as RuntimeQuiescenceHost, {
      reason: 'continue after stale interrupted attempt', identity: oldIdentity, timeoutMs: 1000,
    });

    expect(evidence.sessionId).toBe(oldIdentity.sessionId);
    expect(runtimeIdentityForAgent(agent)).toEqual(newIdentity);
  });

  it('accepts quiescence when plugin reload lost the in-memory identity binding but the Host Agent is idle and clean', async () => {
    const identity: RuntimeIdentity = {
      target: { kind: 'task', chainId: 'chain-reload', taskId: 'task-reload' },
      roundId: 'round-reload', attemptId: 'attempt-reload', sessionId: 'kbn-task-reload',
    };
    const agent = {
      id: identity.sessionId,
      status: 'idle' as 'running' | 'idle',
      cancel() { agent.status = 'idle'; },
      whenIdle: async () => undefined,
    };
    const host = {
      agents: {
        get: (id: string) => id === agent.id ? agent : undefined,
        list: () => [agent],
        isOwnedBy: () => false,
      },
      jobs: { list: () => [], kill: () => 'already-finished' as const, wait: async (id: string) => ({ id, status: 'completed' }) },
      subagents: { listDescendants: async () => [] },
    };

    const evidence = await quiesceRuntimeAgent(agent.id, host as unknown as RuntimeQuiescenceHost, {
      reason: 'continue after plugin reload', identity, timeoutMs: 1000,
    });

    expect(evidence.sessionId).toBe(identity.sessionId);
    expect(runtimeIdentityForAgent(agent)).toBeNull();
  });

  it('checks and settles jobs owned by an Agent that has left the live registry', async () => {
    const sessionId = 'kbn-task-missing-agent';
    const jobs = [{ id: 'bash-orphan', owner: sessionId, status: 'running' }];
    const killed: string[] = [];
    const host: RuntimeQuiescenceHost = {
      agents: { get: () => undefined, list: () => [], isOwnedBy: () => false },
      jobs: {
        list: owner => jobs.filter(job => job.owner === owner).map(job => ({ ...job })),
        kill: (id, owner) => {
          const job = jobs.find(value => value.id === id && value.owner === owner);
          if (!job) throw new Error('wrong job owner');
          killed.push(id);
          job.status = 'stopping';
          return 'requested';
        },
        wait: async (id, _timeout, owner) => {
          const job = jobs.find(value => value.id === id && value.owner === owner);
          if (!job) throw new Error('wrong job owner');
          job.status = 'killed';
          return { ...job };
        },
      },
      subagents: { listDescendants: async () => [] },
    };

    const evidence = await quiesceMissingRuntimeAgent(sessionId, host, {
      reason: 'continue interrupted task', timeoutMs: 1000,
    });

    expect(killed).toEqual(['bash-orphan']);
    expect(evidence).toMatchObject({
      sessionId,
      agentId: sessionId,
      agentPresence: 'absent',
      stoppedJobIds: ['bash-orphan'],
      terminalSessionIds: [],
      liveDescendantAgentIds: [],
    });
  });

  it('does not certify a missing Agent while its descendant catalog reports live work', async () => {
    const sessionId = 'kbn-task-missing-parent';
    const host: RuntimeQuiescenceHost = {
      agents: { get: () => undefined, list: () => [], isOwnedBy: () => false },
      jobs: { list: () => [], kill: () => 'already-finished', wait: async id => ({ id, status: 'completed' }) },
      subagents: {
        listDescendants: async () => [{
          kind: 'child', id: 'kbn-live-child', mode: 'continuable', activity: 'running',
          hasChildren: false, parentId: sessionId, depth: 1,
        }],
      },
    };

    await expect(quiesceMissingRuntimeAgent(sessionId, host, {
      reason: 'continue interrupted task', timeoutMs: 1000,
    })).rejects.toThrow(/descendant activity remains/i);
  });

  it('certifies a missing Agent whose session was never persisted', async () => {
    const sessionId = 'kbn-task-never-created';
    const host: RuntimeQuiescenceHost = {
      agents: { get: () => undefined, list: () => [], isOwnedBy: () => false },
      jobs: { list: () => [], kill: () => 'already-finished', wait: async id => ({ id, status: 'completed' }) },
      subagents: {
        listDescendants: async () => {
          const error = new Error(`session "${sessionId}" not found`) as Error & { code?: string };
          error.code = 'SESSION_QUERY_SESSION_NOT_FOUND';
          throw error;
        },
      },
    };

    const evidence = await quiesceMissingRuntimeAgent(sessionId, host, {
      reason: 'continue interrupted task', timeoutMs: 1000,
    });

    expect(evidence).toMatchObject({
      sessionId,
      agentId: sessionId,
      agentPresence: 'absent',
      terminalSessionIds: [],
      liveDescendantAgentIds: [],
      stoppedJobIds: [],
    });
  });

  it('refuses to certify a missing Agent when the descendant catalog is unavailable for another reason', async () => {
    const sessionId = 'kbn-task-catalog-unavailable';
    const host: RuntimeQuiescenceHost = {
      agents: { get: () => undefined, list: () => [], isOwnedBy: () => false },
      jobs: { list: () => [], kill: () => 'already-finished', wait: async id => ({ id, status: 'completed' }) },
      subagents: {
        listDescendants: async () => {
          const error = new Error('session persistence listing failed') as Error & { code?: string };
          error.code = 'SESSION_QUERY_PERSISTENCE_FAILED';
          throw error;
        },
      },
    };

    await expect(quiesceMissingRuntimeAgent(sessionId, host, {
      reason: 'continue interrupted task', timeoutMs: 1000,
    })).rejects.toThrow(/session persistence listing failed/);
  });

  it.each(['drainChildren', 'drainContinuableChildren'] as const)('uses %s on the exact live parent and records released child ids', async method => {
    const root = {
      id: 'kbn-task-runtime-parent',
      status: 'running' as 'running' | 'idle',
      cancel() { root.status = 'idle'; },
      whenIdle: async () => undefined,
    };
    const child = {
      id: 'kbn-task-runtime-old-child',
      status: 'running' as 'running' | 'idle',
      cancel() { child.status = 'idle'; },
      whenIdle: async () => undefined,
    };
    let liveAgents = [root, child];
    let descendants: Array<Record<string, unknown>> = [{
      kind: 'child', id: child.id, mode: 'continuable', activity: 'running',
      hasChildren: false, parentId: root.id, depth: 1,
    }];
    const drained: Array<{ parent: unknown; childIds: string[] }> = [];
    const host = {
      agents: {
        get: (id: string) => liveAgents.find(agent => agent.id === id),
        list: () => [...liveAgents],
        isOwnedBy: (id: string, owner: unknown) => id === child.id && owner === root,
      },
      jobs: {
        list: () => [],
        kill: () => 'already-finished' as const,
        wait: async (id: string) => ({ id, owner: root.id, status: 'completed' }),
      },
      subagents: {
        listDescendants: async () => descendants.map(entry => ({ ...entry })),
        [method]: async function (parent: unknown, childIds: string[]) {
          expect(this).toBe(host.subagents);
          drained.push({ parent, childIds: [...childIds] });
          liveAgents = [root];
          descendants = descendants.map(entry => ({ ...entry, activity: 'inactive' }));
        },
      },
    };

    const evidence = await quiesceRuntimeAgent(root.id, host as unknown as RuntimeQuiescenceHost, {
      reason: 'approved same-card revision', timeoutMs: 1000,
    });

    expect(drained).toEqual([{ parent: root, childIds: [child.id] }]);
    expect(evidence).toMatchObject({
      sessionId: root.id,
      agentId: root.id,
      drainedContinuableChildIds: [child.id],
      liveDescendantAgentIds: [],
    });
  });

  it('drains nested continuable children deepest-first without closing the resumed parent', async () => {
    const root = {
      id: 'kbn-task-runtime-nested-parent',
      status: 'running' as 'running' | 'idle',
      cancel() { root.status = 'idle'; },
      whenIdle: async () => undefined,
    };
    const child = { id: 'kbn-task-runtime-nested-child', status: 'idle', cancel() {}, whenIdle: async () => undefined };
    const grandchild = { id: 'kbn-task-runtime-nested-grandchild', status: 'idle', cancel() {}, whenIdle: async () => undefined };
    let liveAgents = [root, child, grandchild];
    let descendants: Array<Record<string, unknown>> = [
      { kind: 'child', id: child.id, mode: 'continuable', activity: 'running', hasChildren: true, parentId: root.id, depth: 1 },
      { kind: 'child', id: grandchild.id, mode: 'continuable', activity: 'running', hasChildren: false, parentId: child.id, depth: 2 },
    ];
    const drains: Array<{ parent: unknown; childIds: string[] }> = [];
    const host = {
      agents: {
        get: (id: string) => liveAgents.find(agent => agent.id === id),
        list: () => [...liveAgents],
        isOwnedBy: (id: string, owner: unknown) =>
          (id === child.id && owner === root)
          || (id === grandchild.id && (owner === child || owner === root)),
      },
      terminals: { list: () => [], kill: async () => true, hasOwnerActivity: () => false },
      subagents: {
        listDescendants: async () => descendants.map(entry => ({ ...entry })),
        drainContinuableChildren: async (parent: unknown, childIds: string[]) => {
          drains.push({ parent, childIds: [...childIds] });
          if (parent === child) liveAgents = [root, child];
          if (parent === root) {
            liveAgents = [root];
            descendants = descendants.map(entry => ({ ...entry, activity: 'inactive' }));
          }
        },
      },
    };

    const evidence = await quiesceRuntimeAgent(root.id, host as unknown as RuntimeQuiescenceHost, {
      reason: 'approved same-card revision', timeoutMs: 1000,
    });

    expect(drains).toEqual([
      { parent: child, childIds: [grandchild.id] },
      { parent: root, childIds: [child.id] },
    ]);
    expect(evidence.drainedContinuableChildIds).toEqual([grandchild.id, child.id]);
  });

  it('cancels a still-running one-shot descendant before accepting quiescence', async () => {
    const root = {
      id: 'kbn-task-runtime-one-shot-parent',
      status: 'running' as 'running' | 'idle',
      cancel() { root.status = 'idle'; },
      whenIdle: async () => undefined,
    };
    const child = {
      id: 'kbn-task-runtime-one-shot-child',
      status: 'running' as 'running' | 'idle',
      cancelCalls: 0,
      cancel(_cause: unknown, options?: { keepInbox?: boolean }) {
        child.cancelCalls++;
        expect(options).toEqual({ keepInbox: false });
        child.status = 'idle';
        activity = 'inactive';
      },
      whenIdle: async () => { liveAgents = [root]; },
    };
    let liveAgents = [root, child];
    let activity: 'running' | 'inactive' = 'running';
    const host = {
      agents: {
        get: (id: string) => liveAgents.find(agent => agent.id === id),
        list: () => [...liveAgents],
        isOwnedBy: (id: string, owner: unknown) => id === child.id && owner === root,
      },
      terminals: { list: () => [], kill: async () => true, hasOwnerActivity: () => false },
      subagents: {
        listDescendants: async () => [{
          kind: 'child', id: child.id, mode: 'one-shot', activity,
          hasChildren: false, parentId: root.id, depth: 1,
        }],
      },
    };

    const evidence = await quiesceRuntimeAgent(root.id, host as unknown as RuntimeQuiescenceHost, {
      reason: 'approved same-card revision', timeoutMs: 1000,
    });

    expect(child.cancelCalls).toBe(1);
    expect(evidence).toMatchObject({
      drainedContinuableChildIds: [],
      inactiveOneShotDescendantIds: [child.id],
      liveDescendantAgentIds: [],
    });
  });

  it('fails closed when a continuable child exists but the Host cannot drain it', async () => {
    const root = {
      id: 'kbn-task-runtime-no-drain',
      status: 'running' as 'running' | 'idle',
      cancel() { root.status = 'idle'; },
      whenIdle: async () => undefined,
    };
    const host = {
      agents: {
        get: (id: string) => id === root.id ? root : undefined,
        list: () => [root],
        isOwnedBy: () => false,
      },
      terminals: { list: () => [], kill: async () => true, hasOwnerActivity: () => false },
      subagents: {
        listDescendants: async () => [{
          kind: 'child', id: 'kbn-task-runtime-unavailable-child', mode: 'continuable', activity: 'inactive',
          hasChildren: false, parentId: root.id, depth: 1,
        }],
      },
    };

    await expect(quiesceRuntimeAgent(root.id, host as unknown as RuntimeQuiescenceHost, {
      reason: 'approved same-card revision', timeoutMs: 1000,
    })).rejects.toThrow(/continuable child drain is unavailable/i);
  });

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
      subagents: { listDescendants: async () => [] },
    };

    const pending = quiesceRuntimeAgent(agent.id, host, { reason: 'V2 task blocked', timeoutMs: 1000 });
    expect(cancelCalls).toEqual([[{ kind: 'hook', reason: 'V2 task blocked' }, { keepInbox: true }]]);
    expect(killed).toEqual([]);

    status = 'idle';
    idle.resolve();
    await expect(pending).resolves.toMatchObject({
      sessionId: agent.id,
      agentId: agent.id,
      drainedContinuableChildIds: [],
      liveDescendantAgentIds: [],
      terminalSessionIds: ['pty-task-shell'],
      inactiveOneShotDescendantIds: [],
    });
    expect(killed).toEqual(['pty-task-shell']);
    expect(terminalSessions).toEqual([]);
  });

  it('waits for continuation drain before verifying the final descendant catalog', async () => {
    const idle = deferred<void>();
    const childDrain = deferred<void>();
    let status = 'running';
    let descendantListings = 0;
    let drainStarted = false;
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
        listDescendants: async () => {
          descendantListings++;
          return descendantListings === 1
            ? [{ kind: 'child', id: 'kbn-child', mode: 'continuable', activity: 'running', hasChildren: false, parentId: agent.id, depth: 1 }]
            : [{ kind: 'child', id: 'kbn-child', mode: 'continuable', activity: 'inactive', hasChildren: false, parentId: agent.id, depth: 1 }];
        },
        drainContinuableChildren: async (parent: unknown, childIds: readonly string[]) => {
          expect(parent).toBe(agent);
          expect(childIds).toEqual(['kbn-child']);
          drainStarted = true;
          await childDrain.promise;
        },
      },
    };

    const pending = quiesceRuntimeAgent(agent.id, host as unknown as RuntimeQuiescenceHost, { reason: 'V2 task blocked', timeoutMs: 1000 })
      .then(() => { settled = true; });
    idle.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(settled).toBe(false);
    expect(drainStarted).toBe(true);
    expect(descendantListings).toBe(1);
    childDrain.resolve();
    await pending;
    expect(descendantListings).toBe(2);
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
      subagents: { listDescendants: async () => [] },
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
      subagents: { listDescendants: async () => [] },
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
      subagents: { listDescendants: async () => [] },
    };
    bindRuntimeIdentity(agent, identity);

    await quiesceRuntimeAgent(agent.id, host, { reason: 'V2 task blocked', identity });
    expect(runtimeIdentityForAgent(agent)).toBeNull();
    expect(bindRuntimeIdentity(agent, nextIdentity)).toBe(2);
    expect(runtimeIdentityForAgent(agent)).toEqual(nextIdentity);
  });

  it('fails closed when DSH marks a descendant catalog branch unsupported', async () => {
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
        listDescendants: async () => [{ kind: 'diagnostic', id: 'unknown-child', reason: 'unsupported' }],
      },
    };

    await expect(quiesceRuntimeAgent(agent.id, host, { reason: 'V2 task blocked', timeoutMs: 1000 }))
      .rejects.toThrow(/subagent activity is unsupported/i);
  });
});
