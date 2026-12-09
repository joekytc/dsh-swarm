import { Context } from '@deepseek-ai/cordis';
import { createScope } from '@deepseek-ai/dsh-scope';
import { ToolRuntime, defineTool } from '@deepseek-ai/dsh-tools';
import { describe, expect, it } from 'vitest';
import {
  installReadOnlyConversationGuard,
  READ_ONLY_CONVERSATION_DENIAL,
} from '../../src/roles/read-only-conversation.js';

describe('read-only conversation guard', () => {
  it('fails closed if the host lacks an execution guard', () => {
    expect(() => installReadOnlyConversationGuard(new Context()))
      .toThrow('read-only conversation requires a tool execution guard');
  });

  it('denies tools in the guarded agent while leaving another agent unaffected', async () => {
    const root = new Context();
    root.provide('systemPrompt', { tools: () => () => {} } as never);
    new ToolRuntime(root);
    const guarded = { ctx: undefined as Context | undefined };
    const other = { ctx: undefined as Context | undefined };
    const guardedScope = createScope(root, guarded);
    const otherScope = createScope(root, other);
    guarded.ctx = guardedScope.ctx;
    other.ctx = otherScope.ctx;
    let writes = 0;
    const disposeTool = root.tools.register(defineTool({
      name: 'write_fixture',
      description: 'Write fixture',
      parameters: {},
      output: { schema: { type: 'json' }, render: () => [] },
      async execute() { writes++; return {}; },
    }));
    const disposeGuard = installReadOnlyConversationGuard(guardedScope.ctx);
    const call = (agent: typeof guarded, callId: string) => root.tools.execute({
      name: 'write_fixture', arguments: {}, agent, callId, signal: new AbortController().signal,
    } as never);
    try {
      const denied = await call(guarded, 'guarded');
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied)).toContain(READ_ONLY_CONVERSATION_DENIAL);
      expect(writes).toBe(0);
      expect((await call(other, 'other')).isError).toBe(false);
      expect(writes).toBe(1);
    } finally {
      disposeGuard();
      disposeTool();
      await guardedScope.dispose();
      await otherScope.dispose();
    }
  });
});
