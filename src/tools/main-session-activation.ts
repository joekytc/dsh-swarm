import { hostSessionId } from '../domain/session-rotation.js';

/**
 * Explicit swarm activation for sessions outside the `swarm` preset.
 *
 * The host locks a session's preset after its first turn, so a colon-free
 * slash command (`/swarm-plan`) cannot switch the preset. Instead the command
 * marks the exact live agent as swarm-activated; the caller resolver and the
 * per-agent main-tool scope treat that agent as a top-level main session.
 * Activation is process-local and dies with the agent object.
 */
const activatedAgents = new WeakSet<object>();
const listeners = new Set<(agent: object) => void>();

interface AgentHeaderLike {
  origin?: unknown;
  delegationDepth?: unknown;
  id?: unknown;
}

/** Only a top-level conversation session may gain main-session authority. */
export function isTopLevelConversationAgent(agent: unknown): boolean {
  if (!agent || typeof agent !== 'object') return false;
  const header = (agent as { session?: { header?: AgentHeaderLike } }).session?.header;
  if (!header || typeof header !== 'object') return false;
  if (header.origin === 'subagent') return false;
  if (header.delegationDepth !== undefined && header.delegationDepth !== 0) return false;
  const sessionId = hostSessionId(typeof header.id === 'string' ? header.id : '') ?? '';
  if (sessionId.startsWith('kbn-')) return false;
  const preset = typeof (header as { agentPreset?: unknown }).agentPreset === 'string' ? (header as { agentPreset: string }).agentPreset : '';
  if (preset.startsWith('kanban-') || preset === 'dt' || preset === 'pt') return false;
  return true;
}

export function activateMainSessionAgent(agent: unknown): boolean {
  if (!agent || typeof agent !== 'object') return false;
  if (!isTopLevelConversationAgent(agent)) return false;
  if (activatedAgents.has(agent)) return true;
  activatedAgents.add(agent);
  for (const listener of [...listeners]) {
    try { listener(agent); } catch { /* one observer must not block activation */ }
  }
  return true;
}

export function isMainSessionActivated(agent: unknown): boolean {
  return !!agent && typeof agent === 'object' && activatedAgents.has(agent);
}

/** Subscribe to activation so tool scopes can register main tools on that exact agent. */
export function onMainSessionActivated(listener: (agent: object) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
