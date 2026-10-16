import { describe, expect, it } from 'vitest';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { guardToolDefinition } from '../../src/tools/tool-call-guard.js';

describe('guardToolDefinition', () => {
  it('does not treat successful guidance as the last real tool error', async () => {
    const tool = defineTool({
      name: 'success_guidance_tool',
      description: 'Return a successful result with user guidance.',
      parameters: { value: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute() { return { guidance: 'Operation completed successfully.' }; },
    });
    const guarded = guardToolDefinition(tool);
    const exec = { agent: { session: { header: { id: 'success-guidance-session' } } } } as never;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await guarded.execute({ value: 'same' }, exec);
    }
    let message = '';
    try { await guarded.execute({ value: 'same' }, exec); }
    catch (error) { message = error instanceof Error ? error.message : String(error); }

    expect(message).toContain('前序调用未返回可识别的错误字段');
    expect(message).not.toContain('Operation completed successfully.');
  });

  it('starts a fresh tool budget after task recovery', async () => {
    let unblockSeq = 0;
    let limitBlocks = 0;
    let executions = 0;
    const tool = defineTool({
      name: 'recoverable_tool',
      description: 'A task-bound tool for recovery testing.',
      parameters: { value: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args) { executions += 1; return { value: args.value }; },
    });
    const guarded = guardToolDefinition(tool, {
      taskId: 't_recovery',
      getTaskUnblockSeq: async () => unblockSeq,
      onLimit: async () => { limitBlocks += 1; return { blocked: true, message: 'task blocked' }; },
    } as never);
    const comment = defineTool({
      name: 'kanban_comment',
      description: 'Relay the recovery result.',
      parameters: { value: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args) { return { value: args.value }; },
    });
    const guardedComment = guardToolDefinition(comment, {
      taskId: 't_recovery',
      getTaskUnblockSeq: async () => unblockSeq,
      onLimit: async () => { limitBlocks += 1; return { blocked: true, message: 'task blocked' }; },
    } as never);
    const exec = { agent: { session: { header: { id: 'recovery-session' } } } } as never;

    for (let attempt = 0; attempt < 3; attempt += 1) await guardedComment.execute({ value: 'same-comment' }, exec);
    for (let attempt = 0; attempt < 3; attempt += 1) await guarded.execute({ value: 'same' }, exec);
    await expect(guarded.execute({ value: 'same' }, exec)).rejects.toThrow('最多调用 3 次');
    await expect(guarded.execute({ value: 'changed' }, exec)).rejects.toThrow('因工具调用超限暂停');
    expect(executions).toBe(3);

    unblockSeq += 1;
    await guardedComment.execute({ value: 'same-comment' }, exec);
    await guarded.execute({ value: 'changed' }, exec);
    expect(executions).toBe(4);
    for (let attempt = 0; attempt < 3; attempt += 1) await guarded.execute({ value: 'same' }, exec);
    expect(limitBlocks).toBe(1);
    expect(executions).toBe(7);
  });

  it('starts a fresh budget after an ordinary task block is manually cleared', async () => {
    let unblockSeq = 0;
    let executions = 0;
    const tool = defineTool({
      name: 'business_gate_tool',
      description: 'A task tool for ordinary business-block recovery testing.',
      parameters: { value: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args) { executions += 1; return { value: args.value }; },
    });
    const comment = defineTool({
      name: 'kanban_comment',
      description: 'Record the user-facing explanation while the task is blocked.',
      parameters: { value: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args) { return { value: args.value }; },
    });
    const options = {
      taskId: 't_business_gate',
      getTaskUnblockSeq: async () => unblockSeq,
    };
    const guarded = guardToolDefinition(tool, options);
    const guardedComment = guardToolDefinition(comment, options);
    const exec = { agent: { session: { header: { id: 'business-gate-session' } } } } as never;

    for (let attempt = 0; attempt < 3; attempt += 1) await guarded.execute({ value: 'same' }, exec);
    // A business gate blocks/unblocks the task while the session remains idle.
    unblockSeq += 1;
    await guardedComment.execute({ value: 'recovered' }, exec); // The first post-recovery call may be a comment.
    await expect(guarded.execute({ value: 'same' }, exec)).resolves.toEqual({ value: 'same' });

    expect(executions).toBe(4);
  });

  it('resets counts when a task is blocked and unblocked while the role session is idle', async () => {
    let unblockSeq = 0;
    let executions = 0;
    const tool = defineTool({
      name: 'idle_recovery_tool',
      description: 'A task tool for recovery while the role session is idle.',
      parameters: { value: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args) { executions += 1; return { value: args.value }; },
    });
    const guarded = guardToolDefinition(tool, {
      taskId: 't_idle_recovery',
      getTaskUnblockSeq: async () => unblockSeq,
    });
    const exec = { agent: { session: { header: { id: 'idle-recovery-session' } } } } as never;

    for (let attempt = 0; attempt < 3; attempt += 1) await guarded.execute({ value: 'same' }, exec);
    unblockSeq = 1; // Durable task/unblocked event is newer than the session's last observed epoch.

    await expect(guarded.execute({ value: 'same' }, exec)).resolves.toEqual({ value: 'same' });
    expect(executions).toBe(4);
  });

  it('resets the 10-call tool budget only after task-level recovery', async () => {
    let unblockSeq = 0;
    let limitBlocks = 0;
    let executions = 0;
    const tool = defineTool({
      name: 'tool_budget',
      description: 'A tool for per-session total budget testing.',
      parameters: { value: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args) { executions += 1; return { value: args.value }; },
    });
    const guarded = guardToolDefinition(tool, {
      taskId: 't_tool_budget',
      getTaskUnblockSeq: async () => unblockSeq,
      onLimit: async () => { limitBlocks += 1; return { blocked: true, message: 'task blocked' }; },
    });
    const exec = { agent: { session: { header: { id: 'tool-budget-session' } } } } as never;

    for (let attempt = 0; attempt < 10; attempt += 1) await guarded.execute({ value: `v${attempt}` }, exec);
    let firstMessage = '';
    try { await guarded.execute({ value: 'v10' }, exec); }
    catch (error) { firstMessage = error instanceof Error ? error.message : String(error); }
    expect(firstMessage).toContain('每个工具在单个会话最多调用 10 次');
    expect(firstMessage).toContain('人工恢复后');
    expect(executions).toBe(10);

    unblockSeq += 1;
    await guarded.execute({ value: 'after-recovery' }, exec);
    expect(limitBlocks).toBe(1);
    expect(executions).toBe(11);
  });
});
