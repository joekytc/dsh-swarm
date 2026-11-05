import type { RuntimeHostQuiescenceEvidence, RuntimeIdentity } from '../domain/runtime-execution.js';
import { markRuntimeAgentQuiescent } from './runtime-identity-binding.js';
export type { RuntimeHostQuiescenceEvidence } from '../domain/runtime-execution.js';

export interface RuntimeQuiescenceAgent {
  readonly id: string;
  readonly status: string;
  cancel(cause: { kind: 'hook'; reason: string }, options?: { keepInbox?: boolean }): void;
  whenIdle(): Promise<void>;
}

export interface RuntimeQuiescenceTerminal {
  sessionId: string;
}

export type RuntimeQuiescenceDescendant =
  | {
      kind: 'child';
      id: string;
      mode: 'one-shot' | 'external' | 'continuable';
      activity: 'running' | 'inactive';
    }
  | { kind: 'diagnostic'; id: string; reason: 'corrupt' | 'unsupported' | 'unavailable' };

export interface RuntimeQuiescenceHost {
  agents: {
    get(id: string): RuntimeQuiescenceAgent | undefined;
    list(): RuntimeQuiescenceAgent[];
    isOwnedBy(id: string, owner: RuntimeQuiescenceAgent): boolean;
  };
  terminals: {
    list(owner: RuntimeQuiescenceAgent): RuntimeQuiescenceTerminal[];
    kill(owner: RuntimeQuiescenceAgent, id: string, reason: string): Promise<boolean>;
    hasOwnerActivity(owner: RuntimeQuiescenceAgent): boolean;
  };
  subagents: {
    waitForChildren(owner: RuntimeQuiescenceAgent): Promise<boolean>;
    listDescendants(rootSessionId: string): Promise<RuntimeQuiescenceDescendant[]>;
  };
}

export interface RuntimeHostQuiescenceOptions {
  reason: string;
  timeoutMs?: number;
  identity?: RuntimeIdentity;
}

const DEFAULT_QUIESCENCE_TIMEOUT_MS = 30_000;
const MAX_QUIESCENCE_TIMEOUT_MS = 60_000;

function requireText(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`runtime host quiescence: ${label} is required`);
}

async function settleWithin<T>(promise: Promise<T>, timeoutMs: number, operation: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`runtime host quiescence: ${operation} timed out`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function findLiveDescendantAgentIds(host: RuntimeQuiescenceHost, root: RuntimeQuiescenceAgent): string[] {
  const liveAgents = host.agents.list();
  if (!Array.isArray(liveAgents) || !liveAgents.includes(root)) {
    throw new Error('runtime host quiescence: live Agent inventory is unavailable or stale');
  }
  const queue = [root];
  const visited = new Set([root.id]);
  const descendantIds: string[] = [];
  while (queue.length > 0) {
    const owner = queue.shift()!;
    for (const candidate of liveAgents) {
      if (candidate.id === owner.id) {
        if (candidate !== owner) throw new Error('runtime host quiescence: Agent registry identity is ambiguous');
        continue;
      }
      if (visited.has(candidate.id)) continue;
      let owned: boolean;
      try { owned = host.agents.isOwnedBy(candidate.id, owner); }
      catch { throw new Error('runtime host quiescence: Agent ownership inventory is unavailable'); }
      if (owned) {
        if (typeof candidate.id !== 'string' || candidate.id.trim().length === 0) {
          throw new Error('runtime host quiescence: live descendant identity is invalid');
        }
        visited.add(candidate.id);
        descendantIds.push(candidate.id);
        queue.push(candidate);
      }
    }
  }
  return descendantIds;
}

/** Stop one live V2 task Agent and owned PTYs before any recovery round can be created. */
export async function quiesceRuntimeAgent(
  sessionId: string,
  host: RuntimeQuiescenceHost,
  options: RuntimeHostQuiescenceOptions,
): Promise<RuntimeHostQuiescenceEvidence> {
  requireText(sessionId, 'sessionId');
  requireText(options?.reason, 'reason');
  const timeoutMs = options.timeoutMs ?? DEFAULT_QUIESCENCE_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_QUIESCENCE_TIMEOUT_MS) {
    throw new Error('runtime host quiescence: timeoutMs is out of range');
  }

  const agent = host.agents.get(sessionId);
  if (!agent || agent.id !== sessionId) {
    throw new Error('runtime host quiescence: live Agent is unavailable; activity is unknown');
  }
  const requireAgentIdle = () => {
    if (host.agents.get(sessionId) !== agent || agent.status !== 'idle') {
      throw new Error('runtime host quiescence: Agent did not remain idle in the live registry');
    }
  };
  agent.cancel({ kind: 'hook', reason: options.reason.trim() }, { keepInbox: true });
  await settleWithin(agent.whenIdle(), timeoutMs, 'Agent.whenIdle');
  requireAgentIdle();

  const joinedProgressingChildren = await settleWithin(
    host.subagents.waitForChildren(agent), timeoutMs, 'subagent work',
  );
  if (typeof joinedProgressingChildren !== 'boolean') {
    throw new Error('runtime host quiescence: subagent wait result is invalid');
  }
  requireAgentIdle();
  const liveDescendantAgentIds = findLiveDescendantAgentIds(host, agent);
  if (liveDescendantAgentIds.length > 0) {
    throw new Error(`runtime host quiescence: owned descendant Agent activity is present: ${liveDescendantAgentIds.join(', ')}`);
  }
  const descendants = await settleWithin(host.subagents.listDescendants(sessionId), timeoutMs, 'subagent listing');
  const inactiveOneShotDescendantIds: string[] = [];
  for (const descendant of descendants) {
    if (descendant.kind === 'diagnostic') {
      throw new Error(`runtime host quiescence: subagent activity is ${descendant.reason}`);
    }
    if (descendant.mode === 'one-shot' && descendant.activity === 'inactive') {
      inactiveOneShotDescendantIds.push(descendant.id);
      continue;
    }
    throw new Error('runtime host quiescence: descendant activity cannot be verified');
  }

  const terminalSessionIds = host.terminals.list(agent).map(session => session.sessionId);
  for (const terminalSessionId of terminalSessionIds) {
    await settleWithin(
      host.terminals.kill(agent, terminalSessionId, 'V2 blocked task recovery quiescence'),
      timeoutMs,
      `terminal ${terminalSessionId} close`,
    );
  }
  if (host.terminals.hasOwnerActivity(agent) || host.terminals.list(agent).length > 0) {
    throw new Error('runtime host quiescence: owned terminal activity remains');
  }
  requireAgentIdle();
  if (options.identity && !markRuntimeAgentQuiescent(agent, options.identity)) {
    throw new Error('runtime host quiescence: identity binding does not match the blocked attempt');
  }

  return {
    sessionId,
    agentId: agent.id,
    joinedProgressingChildren,
    liveDescendantAgentIds,
    terminalSessionIds,
    inactiveOneShotDescendantIds,
  };
}
