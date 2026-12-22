import type { Context } from '@deepseek-ai/cordis';
import type { GenerateOptions } from '@deepseek-ai/dsh-llm';
import { runtimeAttemptKey, type RuntimeIdentity } from '../domain/runtime-execution.js';
import {
  onRuntimeIdentityChange,
  runtimeIdentityForAgent,
} from '../services/runtime-identity-binding.js';

const CONTEXT_NAME = 'dsh-swarm:retained-card-context';
interface PromptService {
  getContextOrder(name: 'SUBAGENT_DELEGATION'): number;
  context(input: {
    name: string;
    order: number;
    text: (context: { scope?: object }) => string;
    required: true;
    interpolate: false;
  }): () => void;
  assemble(context: { scope: object }): Promise<{ contexts: readonly { name: string; text: string }[] }>;
  refreshContext(
    assembly: { contexts: readonly { name: string; text: string }[] }, context: { scope: object },
  ): { contexts: readonly { name: string; text: string }[] };
}

interface Entry {
  role: string;
  taskId: string;
  attemptKey: string;
  text: string;
  disposeContext?: () => void;
  disposeGuard?: () => void;
  disposeChange?: () => void;
  retired?: boolean;
  retiredContext?: boolean;
  retiredGuard?: boolean;
}

const entries = new WeakMap<object, Entry>();

interface RequestSurface {
  sessionId?: unknown;
  messages?: readonly unknown[];
}

function textBlocks(message: { content?: unknown }): string[] {
  return Array.isArray(message.content)
    ? message.content.flatMap(block => block?.type === 'text' && typeof block.text === 'string' ? [block.text] : [])
    : [];
}

function requestHasCurrentFacts(request: RequestSurface, agent: object, entry: Entry): boolean {
  const identity = runtimeIdentityForAgent(agent);
  if (entry.retired || !identity || runtimeAttemptKey(identity) !== entry.attemptKey || request.sessionId !== identity.sessionId
    || !Array.isArray(request.messages)) return false;
  const messages = request.messages.filter(message => message && typeof message === 'object') as Array<{
    source?: { kind?: unknown; form?: unknown; sections?: unknown };
    content?: unknown;
  }>;
  const latestSnapshot = messages.findLastIndex(message => message.source?.kind === 'runtime-context'
    && message.source.form === 'snapshot');
  // A newer runtime snapshot can supersede card facts from a previous request.
  if (messages.slice(latestSnapshot + 1).some(message => message.source?.kind === 'user'
    && textBlocks(message).includes(entry.text))) return true;
  const latest = messages[latestSnapshot];
  const sections = latest?.source?.sections;
  if (!latest || !Array.isArray(sections) || !sections.every(section => section && typeof section.text === 'string')) return false;
  if (!sections.some(section => section.name === CONTEXT_NAME && section.text === entry.text)) return false;
  // Source metadata is not model-visible. Verify the same contributions survived
  // projection into the actual Host snapshot text, including reminder escaping.
  const body = sections.map(section => section.text).join('\n\n')
    .replace(/<\/system-reminder\s*>/gi, tag => `<\\${tag.slice(1)}`);
  return textBlocks(latest).some(text => text.startsWith('<system-reminder>\n')
    && text.endsWith(`\n\n${body}\n</system-reminder>`));
}

export interface RetainedCardContextInput {
  role: string;
  taskId: string;
  attemptKey: string;
  /** Complete, immutable production L2 facts, including runner-added evidence. */
  text: string;
}

function warn(detail: string, role: string): void {
  console.warn(`[prompt-layer-degraded] ${detail}; keeping full card facts in task message role=${role}`);
}

function attemptKeyFor(agent: object): string | null {
  const identity: RuntimeIdentity | null = runtimeIdentityForAgent(agent);
  return identity ? runtimeAttemptKey(identity) : null;
}

/**
 * Register one required, agent-scoped Host runtime context and update its frozen
 * current-card snapshot. The Host's RuntimeContextProjection decides whether
 * that snapshot is still retained or must be reintroduced after compaction.
 */
export async function registerRetainedCardContext(
  agent: object,
  input: RetainedCardContextInput,
): Promise<boolean> {
  if (attemptKeyFor(agent) !== input.attemptKey) {
    warn('retained card context belongs to a different or quiesced attempt', input.role);
    return false;
  }
  const previous = entries.get(agent);
  const entry: Entry = {
    ...input,
    disposeContext: previous?.disposeContext,
    disposeGuard: previous?.disposeGuard,
    disposeChange: previous?.disposeChange,
  };
  entries.set(agent, entry);
  const fallback = (detail: string): false => {
    if (entries.get(agent) === entry) {
      entries.delete(agent);
      entry.disposeContext?.();
      entry.disposeGuard?.();
      entry.disposeChange?.();
    }
    warn(detail, input.role);
    return false;
  };
  const owner = agent as { id?: unknown; ctx?: Context };
  const context = owner.ctx;
  const service = context?.get('systemPrompt') as PromptService | undefined;
  if (!service || typeof service.refreshContext !== 'function') {
    return fallback('systemPrompt required-context refresh unavailable for retained card context');
  }
  const ownerSessionId = owner.id;
  if (typeof ownerSessionId !== 'string' || ownerSessionId !== runtimeIdentityForAgent(agent)?.sessionId) {
    return fallback('retained card context cannot identify the owning Agent session');
  }
  if (!entry.disposeChange) {
    try {
      entry.disposeChange = onRuntimeIdentityChange(agent, identity => {
        const current = entries.get(agent);
        if (!current || current.retired) return;
        if (identity && current.attemptKey === runtimeAttemptKey(identity)) return;
        current.retired = true;
        current.text = '';
        if (entries.get(agent) === current) entries.delete(agent);
        if (!current.retiredContext) {
          current.retiredContext = true;
          current.disposeContext?.();
        }
        if (!current.retiredGuard) {
          current.retiredGuard = true;
          current.disposeGuard?.();
        }
      });
    } catch (error) {
      return fallback('retained card context identity observer registration failed: ' + String(error));
    }
  }
  if (!entry.disposeContext) {
    try {
      entry.disposeContext = service.context({
        name: CONTEXT_NAME,
        order: service.getContextOrder('SUBAGENT_DELEGATION') + 1,
        required: true,
        interpolate: false,
        text: ({ scope }) => {
          if (scope !== agent) return '';
          const active = entries.get(agent);
          const identity = attemptKeyFor(agent);
          if (!active || active.retired || !identity || active.attemptKey !== identity) return '';
          return active.text;
        },
      });
      if (entry.retiredContext) {
        entry.disposeContext();
        entry.disposeContext = undefined;
      }
    } catch (error) {
      return fallback('retained card context registration failed: ' + String(error));
    }
  }
  if (!entry.disposeGuard) {
    const scoped = context as unknown as {
      on(event: 'llm/stream', listener: (options: GenerateOptions, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>): () => void;
    };
    try {
      const disposeStreamGuard = scoped.on('llm/stream', (options, next) => {
        // Cordis event scope may inherit this listener into sibling agent scopes;
        // Agent.id identifies the owner even while its mutable attempt is fenced.
        if (options.sessionId !== ownerSessionId || options.purpose === 'compaction') return next();
        const current = entries.get(agent);
        if (!current || !requestHasCurrentFacts(options, agent, current)) {
          throw new Error('retained card context missing from the current Host request; refusing incremental-only prompt');
        }
        return next();
      });
      entry.disposeGuard = disposeStreamGuard;
      if (entry.retiredGuard) {
        entry.disposeGuard();
        entry.disposeGuard = undefined;
      }
    } catch (error) {
      return fallback('retained card context request guard registration failed: ' + String(error));
    }
  }
  try {
    const assembly = await service.assemble({ scope: agent });
    const refreshed = service.refreshContext(assembly, { scope: agent });
    const accepted = refreshed.contexts.find(item => item.name === CONTEXT_NAME);
    if (accepted?.text !== input.text || attemptKeyFor(agent) !== input.attemptKey || entries.get(agent) !== entry) {
      return fallback('retained card context is not effective for the current attempt');
    }
    return true;
  } catch (error) {
    return fallback('retained card context scoped assembly failed: ' + String(error));
  }
}

/** Preflight uses the derived message surface, never raw events shadowed by compaction.
 * The stream guard checks again on each frozen request, including retries. */
export function hasRetainedCardFacts(agent: object, input: RetainedCardContextInput): boolean {
  const entry = entries.get(agent);
  const session = (agent as { session?: { header?: { id?: unknown }; deriveMessages?(): readonly unknown[] } }).session;
  if (!entry?.disposeContext || !entry.disposeGuard || !session?.deriveMessages
    || entry.attemptKey !== input.attemptKey || entry.text !== input.text) return false;
  try {
    return requestHasCurrentFacts({ sessionId: session.header?.id, messages: session.deriveMessages() }, agent, entry);
  } catch {
    return false;
  }
}

/** Clear only the snapshot owned by the attempt that just finished. */
export function clearRetainedCardContext(agent: object, attemptKey: string): void {
  const entry = entries.get(agent);
  if (entry?.attemptKey === attemptKey) entry.text = '';
}
