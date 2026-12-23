import type { RuntimeHostQuiescenceEvidence, RuntimeIdentity } from '../domain/runtime-execution.js';
import { hasNoRuntimeIdentityBinding, isRuntimeAgentBeyondAttempt, markRuntimeAgentQuiescent } from './runtime-identity-binding.js';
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
      mode: 'one-shot' | 'continuable';
      activity: 'running' | 'inactive';
      hasChildren: boolean;
      parentId: string;
      depth: number;
    }
  | { kind: 'diagnostic'; id: string; reason: 'corrupt' | 'unsupported' | 'unavailable' };

export interface RuntimeQuiescenceHost {
  agents: {
    get(id: string): RuntimeQuiescenceAgent | undefined;
    list(): RuntimeQuiescenceAgent[];
    /** Hosts before subagents.rootOf; optional while the current API is present. */
    isOwnedBy?(id: string, owner: RuntimeQuiescenceAgent): boolean;
  };
  terminals?: {
    list(owner: RuntimeQuiescenceAgent): RuntimeQuiescenceTerminal[];
    kill(owner: RuntimeQuiescenceAgent, id: string, reason: string): Promise<boolean>;
    hasOwnerActivity(owner: RuntimeQuiescenceAgent): boolean;
  };
  jobs?: {
    list(owner: string): ReadonlyArray<{ id: string; owner?: string; status: string }>;
    kill(id: string, owner: string, reason?: string): 'requested' | 'already-finished';
    wait(id: string, timeoutMs: number, owner: string): Promise<{ id: string; owner?: string; status: string }>;
  };
  subagents: {
    drainChildren?(parent: RuntimeQuiescenceAgent, childIds: readonly string[]): Promise<void>;
    drainContinuableChildren?(parent: RuntimeQuiescenceAgent, childIds: readonly string[]): Promise<void>;
    listDescendants(rootSessionId: string): Promise<RuntimeQuiescenceDescendant[]>;
    /** Current Host API: top-level live tree root, or UNAUTHORIZED for an inaccessible candidate. */
    rootOf?(agent: RuntimeQuiescenceAgent): RuntimeQuiescenceAgent;
  };
}

export interface RuntimeHostQuiescenceOptions {
  reason: string;
  timeoutMs?: number;
  identity?: RuntimeIdentity;
  /**
   * The runtime persisted that this attempt already settled as a failure and
   * the Agent is no longer live. The Agent was stopped by the system, so its
   * terminals are no longer owned by a running Agent and cannot hold activity.
   */
  settledFailure?: boolean;
  /**
   * Durable session storage proved the session absent, so no terminal, job
   * or descendant can still be owned by it even without a live Agent object.
   */
  absentSession?: boolean;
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

function findLiveDescendantAgents(
  host: RuntimeQuiescenceHost,
  root: RuntimeQuiescenceAgent,
  catalog: readonly RuntimeQuiescenceDescendant[] = [],
): RuntimeQuiescenceAgent[] {
  const knownDescendantIds = new Set(catalog.map(entry => entry.id));
  const liveAgents = host.agents.list();
  if (!Array.isArray(liveAgents) || !liveAgents.includes(root)) {
    throw new Error('runtime host quiescence: live Agent inventory is unavailable or stale');
  }
  const descendants: RuntimeQuiescenceAgent[] = [];
  if (typeof host.subagents.rootOf === 'function') {
    // rootOf returns the tree root for every member, so compare against this
    // task's exact root once. UNAUTHORIZED means the candidate is outside the
    // accessible tree or vanished between list() and rootOf(); it is not ours.
    for (const candidate of liveAgents) {
      if (candidate === root) continue;
      let treeRoot: RuntimeQuiescenceAgent;
      try { treeRoot = host.subagents.rootOf(candidate); }
      catch (error) {
        if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'UNAUTHORIZED') {
          // UNAUTHORIZED also covers a non-managed delegated Agent. The scoped
          // durable catalog still proves whether that instance belongs to this
          // root; never mistake it for an unrelated process.
          if (knownDescendantIds.has(candidate.id)) descendants.push(candidate);
          continue;
        }
        throw new Error('runtime host quiescence: Agent ownership inventory is unavailable');
      }
      if (treeRoot === root) descendants.push(candidate);
    }
    return descendants;
  }
  if (typeof host.agents.isOwnedBy !== 'function') {
    throw new Error('runtime host quiescence: Agent ownership inventory is unavailable');
  }
  const queue = [root];
  const visited = new Set([root.id]);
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
        descendants.push(candidate);
        queue.push(candidate);
      }
    }
  }
  return descendants;
}

function readOwnedJobs(host: RuntimeQuiescenceHost, sessionId: string): Array<{ id: string; owner?: string; status: string }> {
  if (!host.jobs || typeof host.jobs.list !== 'function'
    || typeof host.jobs.kill !== 'function' || typeof host.jobs.wait !== 'function') {
    throw new Error('runtime host quiescence: owned job registry is unavailable');
  }
  const values = host.jobs.list(sessionId);
  if (!Array.isArray(values) || values.some(job => !job || typeof job.id !== 'string'
    || !job.id.trim() || (job.owner !== undefined && job.owner !== sessionId)
    || !['running', 'stopping', 'completed', 'killed', 'failed'].includes(job.status))) {
    throw new Error('runtime host quiescence: owned job inventory is invalid');
  }
  return values.filter(job => job.owner === sessionId);
}

async function stopOwnedJobs(
  host: RuntimeQuiescenceHost,
  sessionId: string,
  reason: string,
  timeoutMs: number,
): Promise<string[]> {
  const stoppedJobIds: string[] = [];
  for (const job of readOwnedJobs(host, sessionId).filter(value => value.status === 'running' || value.status === 'stopping')) {
    host.jobs!.kill(job.id, sessionId, reason);
    const settled = await settleWithin(host.jobs!.wait(job.id, timeoutMs, sessionId), timeoutMs, `job ${job.id} close`);
    if (!settled || settled.id !== job.id || settled.owner !== sessionId
      || !['completed', 'killed', 'failed'].includes(settled.status)) {
      throw new Error('runtime host quiescence: owned job did not settle');
    }
    stoppedJobIds.push(job.id);
  }
  if (readOwnedJobs(host, sessionId).some(value => value.status === 'running' || value.status === 'stopping')) {
    throw new Error('runtime host quiescence: owned job activity remains');
  }
  return stoppedJobIds;
}

async function readDescendants(
  host: RuntimeQuiescenceHost,
  rootSessionId: string,
  timeoutMs: number,
): Promise<Extract<RuntimeQuiescenceDescendant, { kind: 'child' }>[]> {
  if (!host.subagents || typeof host.subagents.listDescendants !== 'function') {
    throw new Error('runtime host quiescence: descendant catalog is unavailable');
  }
  const values = await settleWithin(host.subagents.listDescendants(rootSessionId), timeoutMs, 'subagent listing');
  if (!Array.isArray(values)) throw new Error('runtime host quiescence: subagent catalog is invalid');
  const ids = new Set<string>();
  const children: Extract<RuntimeQuiescenceDescendant, { kind: 'child' }>[] = [];
  for (const descendant of values) {
    if (!descendant || typeof descendant !== 'object') {
      throw new Error('runtime host quiescence: subagent catalog entry is invalid');
    }
    if (descendant.kind === 'diagnostic') {
      throw new Error(`runtime host quiescence: subagent activity is ${descendant.reason}`);
    }
    if (descendant.kind !== 'child' || typeof descendant.id !== 'string' || !descendant.id.trim()
      || ids.has(descendant.id) || !['one-shot', 'continuable'].includes(descendant.mode)
      || !['running', 'inactive'].includes(descendant.activity) || typeof descendant.hasChildren !== 'boolean'
      || typeof descendant.parentId !== 'string' || !descendant.parentId.trim()
      || !Number.isSafeInteger(descendant.depth) || descendant.depth < 1) {
      throw new Error('runtime host quiescence: subagent catalog entry is invalid');
    }
    ids.add(descendant.id);
    children.push(descendant);
  }
  return children;
}

/**
 * The Host reports an absent durable session with a stable query code.
 *
 * A task whose session was never created has no descendant catalog at all.
 * That is a proven absence of descendant activity, not an unknown one, so the
 * catalog read must not be reported as an unverified activity state. Every
 * other catalog failure stays unknown and keeps the continuation fail-closed.
 */
function isAbsentSessionCatalog(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    && (error as { code?: unknown }).code === 'SESSION_QUERY_SESSION_NOT_FOUND';
}

function readAgents(host: RuntimeQuiescenceHost): RuntimeQuiescenceAgent[] {
    const values = host.agents.list();
    if (!Array.isArray(values) || values.some(agent => !agent || typeof agent.id !== 'string' || !agent.id.trim())) {
      throw new Error('runtime host quiescence: live Agent inventory is invalid');
    }
    return values;
}

/** Read-only: a job or child without a verified owner must never be stopped here. */
export async function emptyHostHistory(sessionId: string, host: RuntimeQuiescenceHost): Promise<boolean> {
  // Terminal sessions are owned by an exact live Agent object. With no live
  // owner and no persisted launch/claim history, no terminal can belong to
  // this session. Requiring the terminal capability itself to be absent makes
  // the never-launched path unreachable on hosts that always register it.
  const empty = () => !host.agents.get(sessionId) && !readAgents(host).some(agent => agent.id === sessionId)
    && readOwnedJobs(host, sessionId).length === 0;
  if (!empty()) return false;
  try {
    if ((await readDescendants(host, sessionId, DEFAULT_QUIESCENCE_TIMEOUT_MS)).length) return false;
  } catch (error) {
    if (!isAbsentSessionCatalog(error)) throw error;
  }
  return empty();
}

/** Verify a vanished Agent's jobs and descendant catalog before recording quiescence. */
export async function quiesceMissingRuntimeAgent(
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
  if (host.agents.get(sessionId)) {
    throw new Error('runtime host quiescence: Agent is present; live-Agent quiescence is required');
  }
  if (readAgents(host).some(agent => agent.id === sessionId)) {
    throw new Error('runtime host quiescence: Agent registry is inconsistent');
  }
  if (host.terminals && !options.settledFailure && !options.absentSession) {
    throw new Error('runtime host quiescence: terminal owner cannot be verified without its Agent');
  }

  const stoppedJobIds = await stopOwnedJobs(host, sessionId, options.reason.trim(), timeoutMs);
  let descendants: Extract<RuntimeQuiescenceDescendant, { kind: 'child' }>[] = [];
  try {
    descendants = await readDescendants(host, sessionId, timeoutMs);
  } catch (error) {
    if (!isAbsentSessionCatalog(error)) throw error;
    // The session has no durable log, so it has no descendant catalog and
    // therefore no descendant activity. Proceed with the absence proof.
  }
  const descendantIds = new Set(descendants.map(descendant => descendant.id));
  if (descendants.some(descendant => descendant.activity === 'running')) {
    throw new Error('runtime host quiescence: descendant activity remains');
  }
  const liveDescendantAgentIds = readAgents(host).filter(agent => descendantIds.has(agent.id)).map(agent => agent.id);
  if (liveDescendantAgentIds.length > 0) {
    throw new Error(`runtime host quiescence: descendant Agent activity remains: ${liveDescendantAgentIds.join(', ')}`);
  }
  if (host.agents.get(sessionId) || readAgents(host).some(agent => agent.id === sessionId)) {
    throw new Error('runtime host quiescence: Agent reappeared during verification');
  }
  let finalDescendants: Extract<RuntimeQuiescenceDescendant, { kind: 'child' }>[] = [];
  try {
    finalDescendants = await readDescendants(host, sessionId, timeoutMs);
  } catch (error) {
    if (!isAbsentSessionCatalog(error)) throw error;
  }
  if (finalDescendants.some(descendant => descendant.activity === 'running')) {
    throw new Error('runtime host quiescence: descendant activity remains');
  }
  const finalDescendantIds = new Set(finalDescendants.map(descendant => descendant.id));
  const finalLiveDescendantAgentIds = readAgents(host).filter(agent => finalDescendantIds.has(agent.id)).map(agent => agent.id);
  if (finalLiveDescendantAgentIds.length > 0) {
    throw new Error(`runtime host quiescence: descendant Agent activity remains: ${finalLiveDescendantAgentIds.join(', ')}`);
  }
  if (readOwnedJobs(host, sessionId).some(job => job.status === 'running' || job.status === 'stopping')) {
    throw new Error('runtime host quiescence: owned job activity remains');
  }

  return {
    sessionId,
    agentId: sessionId,
    agentPresence: 'absent',
    drainedContinuableChildIds: [],
    liveDescendantAgentIds: [],
    stoppedJobIds,
    terminalSessionIds: [],
    inactiveOneShotDescendantIds: finalDescendants
      .filter(descendant => descendant.mode === 'one-shot' && descendant.activity === 'inactive')
      .map(descendant => descendant.id),
  };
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
  // When supported by the Host, stop background work before waiting for Agent
  // idle so a tool waiting on a background job cannot deadlock cancellation.
  const stoppedJobIds: string[] = [];
  if (host.jobs) {
    stoppedJobIds.push(...await stopOwnedJobs(host, sessionId, options.reason.trim(), timeoutMs));
  } else if (!host.terminals) {
    throw new Error('runtime host quiescence: owned process inventory is unavailable');
  }
  agent.cancel({ kind: 'hook', reason: options.reason.trim() }, { keepInbox: true });
  await settleWithin(agent.whenIdle(), timeoutMs, 'Agent.whenIdle');
  requireAgentIdle();

  const beforeDrain = await readDescendants(host, sessionId, timeoutMs);
  const liveDescendantAgents = findLiveDescendantAgents(host, agent, beforeDrain);
  const descendantsById = new Map(beforeDrain.map(descendant => [descendant.id, descendant]));
  for (const liveDescendant of liveDescendantAgents) {
    if (!descendantsById.has(liveDescendant.id)) {
      throw new Error(`runtime host quiescence: owned descendant Agent activity is present outside the catalog: ${liveDescendant.id}`);
    }
  }

  const continuableChildrenByParent = new Map<string, Extract<RuntimeQuiescenceDescendant, { kind: 'child' }>[] >();
  for (const descendant of beforeDrain) {
    if (descendant.mode !== 'continuable') continue;
    const children = continuableChildrenByParent.get(descendant.parentId) ?? [];
    children.push(descendant);
    continuableChildrenByParent.set(descendant.parentId, children);
  }
  const drainChildren = host.subagents.drainChildren ?? host.subagents.drainContinuableChildren;
  if (continuableChildrenByParent.size > 0 && typeof drainChildren !== 'function') {
    throw new Error('runtime host quiescence: continuable child drain is unavailable');
  }
  const agentById = new Map([[agent.id, agent], ...liveDescendantAgents.map(child => [child.id, child] as const)]);
  const drainGroups = [...continuableChildrenByParent.entries()].sort((left, right) =>
    Math.max(...right[1].map(child => child.depth)) - Math.max(...left[1].map(child => child.depth)));
  const drainedContinuableChildIds: string[] = [];
  for (const [parentId, children] of drainGroups) {
    const parent = agentById.get(parentId);
    if (!parent) {
      if (children.some(child => child.activity === 'running')) {
        throw new Error(`runtime host quiescence: active continuable child parent is unavailable: ${parentId}`);
      }
      continue;
    }
    const childIds = children.map(child => child.id);
    await settleWithin(
      drainChildren!.call(host.subagents, parent, childIds),
      timeoutMs,
      `continuable children of ${parentId} close`,
    );
    drainedContinuableChildIds.push(...childIds);
  }

  for (const descendantAgent of liveDescendantAgents) {
    if (host.agents.get(descendantAgent.id) !== descendantAgent) continue;
    const descendant = descendantsById.get(descendantAgent.id)!;
    if (descendant.mode === 'one-shot' && descendantAgent.status !== 'idle') {
      descendantAgent.cancel({ kind: 'hook', reason: options.reason.trim() }, { keepInbox: false });
      await settleWithin(descendantAgent.whenIdle(), timeoutMs, `one-shot descendant ${descendantAgent.id} idle`);
      if (descendantAgent.status !== 'idle') {
        throw new Error(`runtime host quiescence: one-shot descendant did not become idle: ${descendantAgent.id}`);
      }
    }
  }

  requireAgentIdle();
  const descendants = await readDescendants(host, sessionId, timeoutMs);
  const progressingDescendantIds = descendants
    .filter(descendant => descendant.activity === 'running')
    .map(descendant => descendant.id);
  if (progressingDescendantIds.length > 0) {
    throw new Error(`runtime host quiescence: descendant activity remains: ${progressingDescendantIds.join(', ')}`);
  }
  const remainingDescendantAgentIds = findLiveDescendantAgents(host, agent, descendants).map(descendant => descendant.id);
  if (remainingDescendantAgentIds.length > 0) {
    throw new Error(`runtime host quiescence: owned descendant Agent activity is present: ${remainingDescendantAgentIds.join(', ')}`);
  }
  const liveDescendantAgentIds: string[] = [];
  const inactiveOneShotDescendantIds: string[] = [];
  for (const descendant of descendants) {
    if (descendant.mode === 'one-shot' && descendant.activity === 'inactive') {
      inactiveOneShotDescendantIds.push(descendant.id);
    }
  }

  const terminalSessionIds: string[] = [];
  if (host.terminals) {
    for (const terminalSessionId of host.terminals.list(agent).map(session => session.sessionId)) {
      await settleWithin(
        host.terminals.kill(agent, terminalSessionId, 'V2 blocked task recovery quiescence'),
        timeoutMs,
        `terminal ${terminalSessionId} close`,
      );
      terminalSessionIds.push(terminalSessionId);
    }
    if (host.terminals.hasOwnerActivity(agent) || host.terminals.list(agent).length > 0) {
      throw new Error('runtime host quiescence: owned terminal activity remains');
    }
  }
  if (host.jobs && readOwnedJobs(host, sessionId).some(value => value.status === 'running' || value.status === 'stopping')) {
    throw new Error('runtime host quiescence: owned job activity remains');
  }
  requireAgentIdle();
  if (options.identity && !markRuntimeAgentQuiescent(agent, options.identity)
    && !isRuntimeAgentBeyondAttempt(agent, options.identity)
    && !hasNoRuntimeIdentityBinding(agent)) {
    throw new Error('runtime host quiescence: identity binding does not match the blocked attempt');
  }

  return {
    sessionId,
    agentId: agent.id,
    agentPresence: 'present',
    drainedContinuableChildIds,
    liveDescendantAgentIds,
    stoppedJobIds,
    terminalSessionIds,
    inactiveOneShotDescendantIds,
  };
}
