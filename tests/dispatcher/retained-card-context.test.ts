import { expect, it, vi } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import { createScope } from '@deepseek-ai/dsh-scope';
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt';
import { bindRuntimeIdentity, clearRuntimeIdentityForAgent, markRuntimeAgentQuiescent } from '../../src/services/runtime-identity-binding.js';
import { runtimeAttemptKey, type RuntimeIdentity } from '../../src/domain/runtime-execution.js';
import { clearRetainedCardContext, hasRetainedCardFacts, registerRetainedCardContext } from '../../src/dispatcher/retained-card-context.js';

const identity = (attemptId: string): RuntimeIdentity => ({
  target: { kind: 'task', chainId: 'chain', taskId: 'task' },
  roundId: 'round', attemptId, sessionId: 'session',
});

async function setupAgent(withPrompt = true, withRefresh = true) {
  const root = new Context();
  let plugin: unknown;
  if (withPrompt) {
    plugin = root.plugin(SystemPrompt, {});
    await plugin;
  }
  const agent = { id: 'session' } as { id: string; ctx: Context };
  const scope = createScope(root, agent);
  agent.ctx = scope.ctx;
  if (withPrompt && withRefresh) {
    const prompt = agent.ctx.get('systemPrompt') as unknown as {
      refreshContext: (assembly: { contexts: readonly { name: string; text: string }[] }, context: { scope: object }) => { contexts: readonly { name: string; text: string }[] };
    };
    prompt.refreshContext = vi.fn((assembly) => assembly);
  }
  return {
    agent,
    root,
    async close() {
      await scope.dispose();
      if (plugin) await (plugin as { dispose?: () => Promise<void> }).dispose?.();
    },
  };
}

it('guards the actual request surface by attempt, session, and exact retained facts', async () => {
  const { agent, close } = await setupAgent();
  try {
    const current = identity('attempt-guard');
    bindRuntimeIdentity(agent, current);
    const listeners: Array<(options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>> = [];
    const ctx = agent.ctx as unknown as { on: (event: string, listener: (options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) => unknown };
    const originalOn = ctx.on.bind(agent.ctx);
    ctx.on = ((event, listener) => {
      if (event === 'llm/stream') listeners.push(listener);
      return originalOn(event, listener);
    }) as typeof ctx.on;
    const text = 'exact current card facts';
    await expect(registerRetainedCardContext(agent, {
      role: 'pt', taskId: 'task', attemptKey: runtimeAttemptKey(current), text,
    })).resolves.toBe(true);
    expect(listeners).toHaveLength(1);
    const listener = listeners[0]!;
    const stream = (async function* () { yield { chunk: true }; })();
    const next = vi.fn(() => stream);
    const fullL2 = { sessionId: current.sessionId, messages: [{ source: { kind: 'user' }, content: [{ type: 'text', text }] }] };
    expect(listener(fullL2, next)).toBe(stream);
    expect(next).toHaveBeenCalledTimes(1);
    expect(() => listener({ ...fullL2, messages: [] }, next)).toThrow(/missing from the current Host request/);
    const snapshot = { role: 'user', source: { kind: 'runtime-context', form: 'snapshot', sections: [
      { name: 'dsh-swarm:retained-card-context', text },
    ] }, content: [{ type: 'text', text: `<system-reminder>\nCurrent facts\n\n${text}\n</system-reminder>` }] };
    expect(() => listener({ ...fullL2, messages: [{ ...snapshot, content: [{ type: 'text', text: 'compacted body' }] }] }, next))
      .toThrow(/missing from the current Host request/);
    expect(listener({ ...fullL2, messages: [snapshot] }, next)).toBe(stream);
    const changed = { ...snapshot, source: { ...snapshot.source, sections: [
      { name: 'dsh-swarm:retained-card-context', text: 'superseding facts' },
    ] }, content: [{ type: 'text', text: '<system-reminder>\nCurrent facts\n\nsuperseding facts\n</system-reminder>' }] };
    expect(() => listener({ ...fullL2, messages: [...fullL2.messages, changed] }, next))
      .toThrow(/missing from the current Host request/);
    expect(listener({ ...fullL2, messages: [changed, ...fullL2.messages] }, next)).toBe(stream);
    expect(listener({ ...fullL2, sessionId: 'other-session' }, next)).toBe(stream);
    // Host compaction summarizes a prefix; it is not an AgentLoop action request
    // and may legitimately omit the latest card snapshot.
    expect(listener({ sessionId: current.sessionId, purpose: 'compaction', messages: [] }, next)).toBe(stream);
    expect(next).toHaveBeenCalledTimes(5);
    const stale = identity('attempt-stale');
    bindRuntimeIdentity(agent, stale, { priorAttemptTerminal: true });
    expect(() => listener(fullL2, next)).toThrow(/missing from the current Host request/);
    expect(next).toHaveBeenCalledTimes(5);
  } finally {
    await close();
  }
});

it('requires current facts on the derived surface rather than a raw session log', async () => {
  const { agent, close } = await setupAgent();
  try {
    const current = identity('attempt-derived-surface');
    bindRuntimeIdentity(agent, current);
    const text = 'current immutable card facts';
    const input = { role: 'pt', taskId: 'task', attemptKey: runtimeAttemptKey(current), text };
    await expect(registerRetainedCardContext(agent, input)).resolves.toBe(true);
    const message = { source: { kind: 'user' }, content: [{ type: 'text', text }] };
    const raw = [{ type: 'user/message', data: message }];
    const session = { header: { id: agent.id }, snapshotEvents: () => raw, deriveMessages: () => [message] };
    Object.assign(agent, { session });
    expect(hasRetainedCardFacts(agent, input)).toBe(true);
    expect(hasRetainedCardFacts(agent, { ...input, text: 'different approved facts' })).toBe(false);
    session.deriveMessages = () => [];
    expect(hasRetainedCardFacts(agent, input)).toBe(false);
    expect(session.snapshotEvents()).toHaveLength(1);
  } finally {
    await close();
  }
});

it('fails closed for the owner session when runtime identity has been cleared', async () => {
  const { agent, close } = await setupAgent();
  try {
    const current = identity('attempt-cleared');
    const generation = bindRuntimeIdentity(agent, current);
    const listeners: Array<(options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>> = [];
    const ctx = agent.ctx as unknown as { on: (event: string, listener: (options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) => unknown };
    const originalOn = ctx.on.bind(agent.ctx);
    ctx.on = ((event, listener) => {
      if (event === 'llm/stream') listeners.push(listener);
      return originalOn(event, listener);
    }) as typeof ctx.on;
    const text = 'frozen facts required for this attempt';
    await expect(registerRetainedCardContext(agent, {
      role: 'p', taskId: 'task', attemptKey: runtimeAttemptKey(current), text,
    })).resolves.toBe(true);
    const clear = clearRuntimeIdentityForAgent(agent, current, generation);
    expect(clear).toBe(true);
    const listener = listeners[0]!;
    const stream = (async function* () { yield 'continued'; })();
    const next = vi.fn(() => stream);
    expect(() => listener({ sessionId: agent.id, messages: [] }, next))
      .toThrow(/missing from the current Host request/);
    expect(next).not.toHaveBeenCalled();
    expect(listener({ sessionId: 'peer-session', messages: [] }, next)).toBe(stream);
    expect(next).toHaveBeenCalledTimes(1);
  } finally {
    await close();
  }
});

it('projects the current frozen card facts from the exact agent scope and refreshes on live reuse', async () => {
  const { agent, close } = await setupAgent();
  try {
    const first = identity('attempt-1');
    bindRuntimeIdentity(agent, first);
    await expect(registerRetainedCardContext(agent, {
      role: 'pt', taskId: 'task', attemptKey: runtimeAttemptKey(first), text: 'approved target + verification layer',
    })).resolves.toBe(true);
    const prompt = agent.ctx.get('systemPrompt')!;
    const own = await prompt.assemble({ scope: agent });
    expect(own.contexts).toContainEqual(expect.objectContaining({
      name: 'dsh-swarm:retained-card-context', text: 'approved target + verification layer',
    }));
    expect((await prompt.assemble({})).contexts).not.toContainEqual(expect.objectContaining({ name: 'dsh-swarm:retained-card-context' }));

    const next = identity('attempt-2');
    bindRuntimeIdentity(agent, next, { priorAttemptTerminal: true });
    await expect(registerRetainedCardContext(agent, {
      role: 'pt', taskId: 'task', attemptKey: runtimeAttemptKey(next), text: 'new approved target + changed plan digest',
    })).resolves.toBe(true);
    const refreshed = await prompt.assemble({ scope: agent });
    expect(refreshed.contexts.filter(section => section.name === 'dsh-swarm:retained-card-context'))
      .toEqual([{ name: 'dsh-swarm:retained-card-context', text: 'new approved target + changed plan digest' }]);
    expect((prompt as unknown as { refreshContext: ReturnType<typeof vi.fn> }).refreshContext).toHaveBeenCalledTimes(2);
  } finally {
    await close();
  }
});

it('fails closed for stale attempt evidence and degrades visibly without the service', async () => {
  const { agent, close } = await setupAgent();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const old = identity('attempt-old');
    bindRuntimeIdentity(agent, old);
    await expect(registerRetainedCardContext(agent, {
      role: 'd', taskId: 'task', attemptKey: runtimeAttemptKey(old), text: 'old workspace anchor',
    })).resolves.toBe(true);
    const current = identity('attempt-current');
    bindRuntimeIdentity(agent, current, { priorAttemptTerminal: true });
    await expect(registerRetainedCardContext(agent, {
      role: 'd', taskId: 'task', attemptKey: runtimeAttemptKey(old), text: 'stale anchor',
    })).resolves.toBe(false);
    expect((await agent.ctx.get('systemPrompt')!.assemble({ scope: agent })).contexts)
      .not.toContainEqual(expect.objectContaining({ name: 'dsh-swarm:retained-card-context' }));

    const missing = await setupAgent(false);
    const oldHost = await setupAgent(true, false);
    try {
      bindRuntimeIdentity(missing.agent, current);
      await expect(registerRetainedCardContext(missing.agent, {
        role: 'd', taskId: 'task', attemptKey: runtimeAttemptKey(current), text: 'full L2 fallback remains in followup',
      })).resolves.toBe(false);
      bindRuntimeIdentity(oldHost.agent, current);
      await expect(registerRetainedCardContext(oldHost.agent, {
        role: 'd', taskId: 'task', attemptKey: runtimeAttemptKey(current), text: 'full L2 fallback remains in followup',
      })).resolves.toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('required-context refresh unavailable'));
      expect((await oldHost.agent.ctx.get('systemPrompt')!.assemble({ scope: oldHost.agent })).contexts)
        .not.toContainEqual(expect.objectContaining({ name: 'dsh-swarm:retained-card-context' }));
    } finally {
      await missing.close();
      await oldHost.close();
    }
  } finally {
    warn.mockRestore();
    await close();
  }
});

it('retires the retained required context when the Agent rebinds to a new attempt', async () => {
  const { agent, close } = await setupAgent();
  try {
    const old = identity('attempt-host-incarnation-old');
    bindRuntimeIdentity(agent, old);
    await expect(registerRetainedCardContext(agent, {
      role: 'd', taskId: 'task', attemptKey: runtimeAttemptKey(old), text: 'old retained card facts',
    })).resolves.toBe(true);
    const prompt = agent.ctx.get('systemPrompt')!;

    const current = identity('attempt-host-incarnation-new');
    bindRuntimeIdentity(agent, current, { priorAttemptTerminal: true });
    expect((await prompt.assemble({ scope: agent })).contexts)
      .not.toContainEqual(expect.objectContaining({ name: 'dsh-swarm:retained-card-context' }));
    await expect(registerRetainedCardContext(agent, {
      role: 'd', taskId: 'task', attemptKey: runtimeAttemptKey(current), text: 'new retained card facts',
    })).resolves.toBe(true);
    expect((await prompt.assemble({ scope: agent })).contexts).toContainEqual({
      name: 'dsh-swarm:retained-card-context', text: 'new retained card facts',
    });
  } finally {
    await close();
  }
});

it('retires retained facts on quiescence and serves only the rotated attempt after rebind', async () => {
  const { agent, close } = await setupAgent();
  try {
    const old = identity('attempt-before-rotation');
    bindRuntimeIdentity(agent, old);
    const prompt = agent.ctx.get('systemPrompt')!;
    const disposers: Array<ReturnType<typeof vi.fn>> = [];
    const ctx = agent.ctx as unknown as { on: (event: string, listener: (options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) => () => void };
    const originalOn = ctx.on.bind(agent.ctx);
    ctx.on = ((event, listener) => {
      const dispose = originalOn(event, listener);
      if (event !== 'llm/stream') return dispose;
      const wrapped = vi.fn(dispose);
      disposers.push(wrapped);
      return wrapped;
    }) as typeof ctx.on;
    const input = { role: 'd', taskId: 'task', attemptKey: runtimeAttemptKey(old), text: 'old session card facts' };
    await expect(registerRetainedCardContext(agent, input)).resolves.toBe(true);
    expect(disposers).toHaveLength(1);
    expect(disposers[0]).not.toHaveBeenCalled();

    expect(markRuntimeAgentQuiescent(agent, old)).toBe(true);
    expect((await prompt.assemble({ scope: agent })).contexts)
      .not.toContainEqual(expect.objectContaining({ name: 'dsh-swarm:retained-card-context' }));
    expect(disposers[0]).toHaveBeenCalledTimes(1);

    const rotated = { ...old, attemptId: 'attempt-after-rotation', sessionId: 'session-r1' };
    agent.id = rotated.sessionId;
    bindRuntimeIdentity(agent, rotated);
    await expect(registerRetainedCardContext(agent, {
      role: 'd', taskId: 'task', attemptKey: runtimeAttemptKey(rotated), text: 'rotated session card facts',
    })).resolves.toBe(true);
    expect((await prompt.assemble({ scope: agent })).contexts).toContainEqual({
      name: 'dsh-swarm:retained-card-context', text: 'rotated session card facts',
    });
    expect(hasRetainedCardFacts(agent, {
      role: 'd', taskId: 'task', attemptKey: runtimeAttemptKey(old), text: 'old session card facts',
    })).toBe(false);
  } finally {
    await close();
  }
});

it('keeps complete followup when the Agent cannot identify the stream it owns', async () => {
  const { agent, close } = await setupAgent();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const current = identity('attempt-owner-mismatch');
    bindRuntimeIdentity(agent, current);
    agent.id = 'different-session';
    await expect(registerRetainedCardContext(agent, {
      role: 'pt', taskId: 'task', attemptKey: runtimeAttemptKey(current), text: 'approved review facts',
    })).resolves.toBe(false);
    expect((await agent.ctx.get('systemPrompt')!.assemble({ scope: agent })).contexts)
      .not.toContainEqual(expect.objectContaining({ name: 'dsh-swarm:retained-card-context' }));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('keeping full card facts'));
  } finally {
    warn.mockRestore();
    await close();
  }
});

it('removes a failed registration so the complete followup can recover without a retained section', async () => {
  const { agent, close } = await setupAgent();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const current = identity('attempt-fallback');
    bindRuntimeIdentity(agent, current);
    const prompt = agent.ctx.get('systemPrompt')!;
    const refresh = (prompt as unknown as { refreshContext: ReturnType<typeof vi.fn> }).refreshContext;
    refresh.mockImplementationOnce(() => { throw new Error('Host assembly unavailable'); });
    const input = { role: 'pt', taskId: 'task', attemptKey: runtimeAttemptKey(current), text: 'approved review facts' };
    await expect(registerRetainedCardContext(agent, input)).resolves.toBe(false);
    expect((await prompt.assemble({ scope: agent })).contexts).not.toContainEqual(expect.objectContaining({
      name: 'dsh-swarm:retained-card-context',
    }));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Host assembly unavailable'));
    await expect(registerRetainedCardContext(agent, input)).resolves.toBe(true);
    expect((await prompt.assemble({ scope: agent })).contexts).toContainEqual({
      name: 'dsh-swarm:retained-card-context', text: input.text,
    });
  } finally {
    warn.mockRestore();
    await close();
  }
});

it('releases the retained context when the owning agent scope is disposed', async () => {
  const { agent, root, close } = await setupAgent();
  const current = identity('attempt-dispose');
  bindRuntimeIdentity(agent, current);
  await expect(registerRetainedCardContext(agent, {
    role: 'p', taskId: 'task', attemptKey: runtimeAttemptKey(current), text: 'scoped policy target',
  })).resolves.toBe(true);
  const prompt = agent.ctx.get('systemPrompt')!;
  await close();
  expect((await prompt.assemble({ scope: agent })).contexts)
    .not.toContainEqual(expect.objectContaining({ name: 'dsh-swarm:retained-card-context' }));
});

it('clears only the matching attempt snapshot', async () => {
  const { agent, close } = await setupAgent();
  try {
    const current = identity('attempt-1');
    bindRuntimeIdentity(agent, current);
    const attemptKey = runtimeAttemptKey(current);
    await registerRetainedCardContext(agent, { role: 'p', taskId: 'task', attemptKey, text: 'current approved plan facts' });
    clearRetainedCardContext(agent, 'wrong-attempt');
    expect((await agent.ctx.get('systemPrompt')!.assemble({ scope: agent })).contexts
      .find(section => section.name === 'dsh-swarm:retained-card-context')?.text).toBe('current approved plan facts');
    clearRetainedCardContext(agent, attemptKey);
    const cleared = await agent.ctx.get('systemPrompt')!.assemble({ scope: agent });
    expect(cleared.contexts.find(section => section.name === 'dsh-swarm:retained-card-context')?.text).toBe('');
  } finally {
    await close();
  }
});
