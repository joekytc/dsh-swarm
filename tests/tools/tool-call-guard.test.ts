import { describe, expect, it, vi } from 'vitest';
import { defineTool, ToolRuntime } from '@deepseek-ai/dsh-tools';
import { Context } from '@deepseek-ai/cordis';
import { clearToolCallSession, guardToolDefinition } from '../../src/tools/tool-call-guard.js';
import { Watchdog } from '../../src/dispatcher/watchdog.js';
import { v2FixtureService } from '../helpers/v2-chain-fixture.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * 心跳策略的运行时预算参数（与 src/tools/tool-call-guard.ts 保持同源）。
 * 这里显式写出是为了让测试不依赖实现内部常量，同时锁定「最小间隔 + 有界总预算」这个语义。
 */
const HEARTBEAT_MIN_INTERVAL_MS = 60_000;
const HEARTBEAT_MAX_COUNTED_CALLS = 240;

describe('guardToolDefinition', () => {
  it('does not execute an aborted queued planning call through ToolRuntime', async () => {
    const root = new Context();
    root.provide('systemPrompt', { tools: () => () => {} } as never);
    root.provide('agentPresets', { list: async () => [] } as never);
    new ToolRuntime(root);
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let writes = 0;
    const tool = defineTool({ name: 'planning_checklist_save', description: 'Save',
      parameters: { value: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args) { writes++; if (args.value === 'first') { entered(); await gate; } return args; } });
    const dispose = root.tools.register(guardToolDefinition(tool));
    const agent = { session: { header: { id: 'planning-abort-queued' } }, ctx: root };
    const call = (value: string, signal: AbortSignal) => root.tools.execute({ name: 'planning_checklist_save', arguments: { value }, agent, callId: value, signal } as never);
    try {
      const first = call('first', new AbortController().signal);
      await started;
      const controller = new AbortController();
      const second = call('second', controller.signal);
      await new Promise(resolve => setTimeout(resolve, 10));
      controller.abort();
      release();
      await first;
      const result = await second;
      expect(result.isError).toBe(true);
      expect(writes).toBe(1);
    } finally { release(); dispose(); }
  });
  it('waits for delayed planning failures before admitting the fourth concurrent call', async () => {
    const base = defineTool({ name: 'planning_checklist_save', description: 'Save',
      parameters: { value: { type: 'string', required: true }, n: { type: 'number' } },
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args) { return args; } });
    let active = 0;
    let peak = 0;
    const delayed = { ...base, async execute(args: never, exec: never) {
      active++; peak = Math.max(peak, active);
      try { await new Promise(resolve => setTimeout(resolve, 5)); return await base.execute(args, exec); }
      finally { active--; }
    } };
    const guarded = guardToolDefinition(delayed);
    const exec = { agent: { session: { header: { id: 'planning-delayed' } } } } as never;
    const results = await Promise.allSettled([1, 2, 3, 4].map(n => guarded.execute({ n }, exec)));
    expect(peak).toBe(1);
    expect(results[3].status === 'rejected' && String(results[3].reason)).toContain('连续 3 次');
  });
  it('serializes concurrent planning attempts and preserves correction after repeated rejects', async () => {
    let writes = 0;
    const tool = defineTool({ name: 'planning_checklist_save', description: 'Save',
      parameters: { value: { type: 'string', required: true }, n: { type: 'number' } },
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args) { writes++; return args; } });
    const guarded = guardToolDefinition(tool);
    const exec = { agent: { session: { header: { id: 'planning-concurrent-four' } } } } as never;
    const results = await Promise.allSettled([1, 2, 3, 4].map(n => guarded.execute({ n }, exec)));
    expect(results[3].status === 'rejected' && String(results[3].reason)).toContain('连续 3 次');
    for (let n = 5; n < 40; n++) await expect(guarded.execute({ n }, exec)).rejects.toThrow('连续 3 次');
    for (let i = 0; i < 4; i++) await expect(guarded.execute({ value: 'valid' }, exec)).resolves.toEqual({ value: 'valid' });
    expect(writes).toBe(4);
  });
  it('accounts for concurrent enum failures and permits a corrected call', async () => {
    const tool = defineTool({
      name: 'planning_checklist_save', description: 'Save a checklist',
      parameters: { value: { type: 'string', required: true, enum: ['exists', 'absent'] }, n: { type: 'number' } },
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args) { return args; },
    });
    const guarded = guardToolDefinition(tool);
    const exec = { agent: { session: { header: { id: 'planning-concurrent-enum' } } } } as never;
    const results = await Promise.allSettled([1, 2, 3].map(n => guarded.execute({ value: 'bad', n }, exec)));
    expect(results.every(r => r.status === 'rejected')).toBe(true);
    await expect(guarded.execute({ value: 'bad', n: 4 }, exec)).rejects.toThrow('连续 3 次');
    await expect(guarded.execute({ value: 'exists', n: 5 }, exec)).resolves.toEqual({ value: 'exists', n: 5 });
  });
  it('allows corrected planning arguments after repeated schema failures', async () => {
    const tool = defineTool({
      name: 'planning_checklist_save', description: 'Save a checklist',
      parameters: { value: { type: 'string', required: true }, other: { type: 'string' } },
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args) { return args; },
    });
    const guarded = guardToolDefinition(tool);
    const exec = { agent: { session: { header: { id: 'planning-schema-fingerprint' } } } } as never;
    for (const other of ['a', 'b', 'c']) {
      await expect(guarded.execute({ other }, exec)).rejects.toThrow('missing required property');
    }
    await expect(guarded.execute({ other: 'd' }, exec)).rejects.toThrow('连续 3 次');
    await expect(guarded.execute({ other: 'e' }, exec)).rejects.toThrow('第 2 次拦截');
    await expect(guarded.execute({ value: 'fixed' }, exec)).resolves.toEqual({ value: 'fixed' });
  });
  it('allows reducing multiple schema errors and bounds alternating errors by total budget', async () => {
    const tool = defineTool({
      name: 'planning_checklist_save', description: 'Save a checklist',
      parameters: { a: { type: 'string', required: true }, b: { type: 'string', required: true }, n: { type: 'number' } },
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args) { return args; },
    });
    const guarded = guardToolDefinition(tool);
    const exec = { agent: { session: { header: { id: 'planning-schema-progress' } } } } as never;
    for (let n = 0; n < 3; n++) await expect(guarded.execute({ n }, exec)).rejects.toThrow('missing required');
    await expect(guarded.execute({ a: 'fixed', n: 3 }, exec)).rejects.toThrow('missing required property "b"');
    for (let n = 4; n < 30; n++) {
      await expect(guarded.execute(n % 2 ? { a: 'a', n } : { b: 'b', n }, exec)).rejects.toThrow('missing required');
    }
    await expect(guarded.execute({ a: 'a', n: 30 }, exec)).rejects.toThrow('30 次');
    await expect(guarded.execute({ a: 'a', n: 31 }, exec)).rejects.toThrow('新建会话');
    clearToolCallSession('planning-schema-progress');
    await expect(guarded.execute({ a: 'a', b: 'b', n: 32 }, exec)).resolves.toEqual({ a: 'a', b: 'b', n: 32 });
  });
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

    for (let attempt = 0; attempt < 50; attempt += 1) {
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

    for (let attempt = 0; attempt < 50; attempt += 1) await guardedComment.execute({ value: `c${attempt}` }, exec);
    for (let attempt = 0; attempt < 50; attempt += 1) await guarded.execute({ value: 'same' }, exec);
    await expect(guarded.execute({ value: 'same' }, exec)).rejects.toThrow('最多调用 50 次');
    await expect(guarded.execute({ value: 'changed' }, exec)).rejects.toThrow('因工具调用超限暂停');
    expect(executions).toBe(50);

    unblockSeq += 1;
    await guardedComment.execute({ value: 'recovered-comment' }, exec);
    await guarded.execute({ value: 'changed' }, exec);
    expect(executions).toBe(51);
    // The recovery starts a fresh 50-call budget; the post-recovery call already used one.
    for (let attempt = 0; attempt < 49; attempt += 1) await guarded.execute({ value: 'same' }, exec);
    await expect(guarded.execute({ value: 'same' }, exec)).rejects.toThrow('最多调用 50 次');
    // Each exhausted budget raises exactly one task-level block: before and after recovery.
    expect(limitBlocks).toBe(2);
    expect(executions).toBe(100);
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

  it('resets the 50-call tool budget only after task-level recovery', async () => {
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

    for (let attempt = 0; attempt < 50; attempt += 1) await guarded.execute({ value: `v${attempt}` }, exec);
    let firstMessage = '';
    try { await guarded.execute({ value: 'v50' }, exec); }
    catch (error) { firstMessage = error instanceof Error ? error.message : String(error); }
    expect(firstMessage).toContain('每个工具在单个会话最多调用 50 次');
    expect(firstMessage).toContain('人工恢复后');
    expect(executions).toBe(50);

    unblockSeq += 1;
    await guarded.execute({ value: 'after-recovery' }, exec);
    expect(limitBlocks).toBe(1);
    expect(executions).toBe(51);
  });

  it('does not apply protocol-loop budgets to host-supplied DSH tools', async () => {
    let executions = 0;
    const readTool = defineTool({
      name: 'read',
      description: 'Host-supplied read tool.',
      parameters: { path: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args) { executions += 1; return { path: args.path }; },
    });
    const guarded = guardToolDefinition(readTool);
    const exec = { agent: { session: { header: { id: 'native-read-session' } } } } as never;
    for (let attempt = 0; attempt < 25; attempt += 1) {
      await expect(guarded.execute({ path: `/tmp/file-${attempt}` }, exec)).resolves.toEqual({ path: `/tmp/file-${attempt}` });
    }
    expect(executions).toBe(25);
  });

  it('treats pwsh as a host-supplied DSH tool (no protocol-loop budgets on Windows shell)', async () => {
    let executions = 0;
    const pwsh = defineTool({
      name: 'pwsh',
      description: 'Host-supplied PowerShell tool.',
      parameters: { command: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args) { executions += 1; return { command: args.command }; },
    });
    const guarded = guardToolDefinition(pwsh);
    const exec = { agent: { session: { header: { id: 'native-pwsh-session' } } } } as never;
    for (let attempt = 0; attempt < 25; attempt += 1) {
      await expect(guarded.execute({ command: `Get-Content file-${attempt}.ts` }, exec)).resolves.toEqual({ command: `Get-Content file-${attempt}.ts` });
    }
    expect(executions).toBe(25);
  });

  it('keeps accepting kanban_heartbeat after 3 identical calls because heartbeat arguments are constant', async () => {
    let limitBlocks = 0;
    let executions = 0;
    const heartbeat = defineTool({
      name: 'kanban_heartbeat',
      description: 'Signal liveness during a long task.',
      parameters: { taskId: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args) { executions += 1; return { taskId: args.taskId }; },
    });
    const guarded = guardToolDefinition(heartbeat, {
      taskId: 't_heartbeat',
      getTaskUnblockSeq: async () => 0,
      onLimit: async () => { limitBlocks += 1; return { blocked: true, message: 'task blocked' }; },
    });
    const exec = { agent: { session: { header: { id: 'heartbeat-signature-session' } } } } as never;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(guarded.execute({ taskId: 't_heartbeat' }, exec)).resolves.toEqual({ taskId: 't_heartbeat' });
    }
    // The 4th identical heartbeat must not be rejected by the per-signature limit.
    await expect(guarded.execute({ taskId: 't_heartbeat' }, exec)).resolves.toEqual({ taskId: 't_heartbeat' });

    expect(executions).toBe(4);
    expect(limitBlocks).toBe(0);
  });

  it('still bounds kanban_heartbeat by a counted-call budget after the minimum interval elapses', async () => {
    vi.useFakeTimers();
    let limitBlocks = 0;
    let executions = 0;
    const heartbeat = defineTool({
      name: 'kanban_heartbeat',
      description: 'Signal liveness during a long task.',
      parameters: { taskId: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args) { executions += 1; return { taskId: args.taskId }; },
    });
    const guarded = guardToolDefinition(heartbeat, {
      taskId: 't_heartbeat_budget',
      getTaskUnblockSeq: async () => 0,
      onLimit: async () => { limitBlocks += 1; return { blocked: true, message: 'task blocked' }; },
    });
    const exec = { agent: { session: { header: { id: 'heartbeat-budget-session' } } } } as never;

    // Each counted call is separated by the minimum interval, so every call consumes budget.
    const start = Date.now();
    for (let attempt = 0; attempt < HEARTBEAT_MAX_COUNTED_CALLS; attempt += 1) {
      vi.setSystemTime(start + attempt * HEARTBEAT_MIN_INTERVAL_MS);
      await guarded.execute({ taskId: 't_heartbeat_budget' }, exec);
    }
    let message = '';
    try {
      vi.setSystemTime(start + HEARTBEAT_MAX_COUNTED_CALLS * HEARTBEAT_MIN_INTERVAL_MS);
      await guarded.execute({ taskId: 't_heartbeat_budget' }, exec);
    }
    catch (error) { message = error instanceof Error ? error.message : String(error); }

    expect(message).toContain('kanban_heartbeat');
    expect(message).toContain('上限');
    expect(executions).toBe(HEARTBEAT_MAX_COUNTED_CALLS);
    expect(limitBlocks).toBe(1);
    vi.useRealTimers();
  });

  it('keeps the per-signature and per-tool limits for tools outside the exemption list', async () => {
    let limitBlocks = 0;
    let executions = 0;
    const tool = defineTool({
      name: 'ordinary_tool',
      description: 'A tool that is not exempt from the per-signature limit.',
      parameters: { value: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args) { executions += 1; return { value: args.value }; },
    });
    const guarded = guardToolDefinition(tool, {
      taskId: 't_ordinary',
      getTaskUnblockSeq: async () => 0,
      onLimit: async () => { limitBlocks += 1; return { blocked: true, message: 'task blocked' }; },
    });
    const exec = { agent: { session: { header: { id: 'ordinary-limit-session' } } } } as never;

    for (let attempt = 0; attempt < 50; attempt += 1) await guarded.execute({ value: 'same' }, exec);
    let message = '';
    try { await guarded.execute({ value: 'same' }, exec); }
    catch (error) { message = error instanceof Error ? error.message : String(error); }
    expect(message).toContain('最多调用 50 次');

    expect(executions).toBe(50);
    expect(limitBlocks).toBe(1);
  });

  it('still allows kanban_comment after the task has been blocked by the tool limit', async () => {
    let limitBlocks = 0;
    let commentExecutions = 0;
    const tool = defineTool({
      name: 'blocking_tool',
      description: 'A tool that trips the per-signature limit.',
      parameters: { value: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args) { return { value: args.value }; },
    });
    const comment = defineTool({
      name: 'kanban_comment',
      description: 'Relay the reason to the user while blocked.',
      parameters: { body: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args) { commentExecutions += 1; return { body: args.body }; },
    });
    const options = {
      taskId: 't_comment_exemption',
      getTaskUnblockSeq: async () => 0,
      onLimit: async () => { limitBlocks += 1; return { blocked: true, message: 'task blocked' }; },
    };
    const guarded = guardToolDefinition(tool, options);
    const guardedComment = guardToolDefinition(comment, options);
    const exec = { agent: { session: { header: { id: 'comment-exemption-session' } } } } as never;

    for (let attempt = 0; attempt < 50; attempt += 1) await guarded.execute({ value: 'same' }, exec);
    await expect(guarded.execute({ value: 'same' }, exec)).rejects.toThrow('最多调用 50 次');

    await expect(guardedComment.execute({ body: 'relay' }, exec)).resolves.toEqual({ body: 'relay' });
    expect(commentExecutions).toBe(1);
    expect(limitBlocks).toBe(1);
  });

  it('keeps a long task alive: 12 identical heartbeats succeed and the watchdog does not reclaim the task', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'heartbeat-guard-'));
    try {
      const svc = v2FixtureService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'long task chain', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: '', out_of_scope: '' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      const task = await svc.createTask({ chainId: chain.id, title: 'long task', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(task.id, 'system');

      let limitBlocks = 0;
      const heartbeat = defineTool({
        name: 'kanban_heartbeat',
        description: 'Signal liveness during a long task.',
        parameters: { taskId: { type: 'string', required: true } },
        output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
        async execute(args) {
          const beat = await svc.heartbeat(args.taskId, 'w', { boundTaskId: args.taskId });
          return JSON.parse(JSON.stringify(beat)) as never;
        },
      });
      const guarded = guardToolDefinition(heartbeat, {
        taskId: task.id,
        getTaskUnblockSeq: async () => 0,
        onLimit: async () => { limitBlocks += 1; return { blocked: true, message: 'task blocked' }; },
      });
      const exec = { agent: { session: { header: { id: 'long-task-heartbeat-session' } } } } as never;

      for (let attempt = 0; attempt < 12; attempt += 1) {
        await expect(guarded.execute({ taskId: task.id }, exec)).resolves.toBeDefined();
      }
      expect(limitBlocks).toBe(0);

      // Inside the stale window the running task must survive: the heartbeats above kept it alive.
      const watchdog = new Watchdog(svc, { staleTimeoutSeconds: 14400, maxRetries: 3 });
      await watchdog.tick(Date.now() + 14399_000);
      let state = await svc.snapshot();
      expect(state.tasks.get(task.id)!.status).toBe('running');

      // Past the stale window the watchdog still reclaims the task, so the guard change does not
      // weaken the reclaim path.
      await watchdog.tick(Date.now() + 14401_000);
      state = await svc.snapshot();
      expect(state.tasks.get(task.id)!.status).toBe('blocked');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gives an actionable error when a failing write tool is called 50 times with the same arguments', async () => {
    let limitBlocks = 0;
    const failingWrite = defineTool({
      name: 'kanban_complete',
      description: 'A write tool whose repeated identical call keeps failing.',
      parameters: { taskId: { type: 'string', required: true }, payload: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args) { return { error: 'targetBranch is missing on the spec card', guidance: 'set targetBranch before completing' }; },
    });
    const guarded = guardToolDefinition(failingWrite, {
      taskId: 't_failing_write',
      getTaskUnblockSeq: async () => 0,
      onLimit: async () => { limitBlocks += 1; return { blocked: true, message: 'task blocked' }; },
    });
    const exec = { agent: { session: { header: { id: 'failing-write-session' } } } } as never;

    for (let attempt = 0; attempt < 50; attempt += 1) await guarded.execute({ taskId: 't_failing_write', payload: 'same' }, exec);
    let message = '';
    try { await guarded.execute({ taskId: 't_failing_write', payload: 'same' }, exec); }
    catch (error) { message = error instanceof Error ? error.message : String(error); }

    expect(message).toContain('最多调用 50 次');
    // The error must name the real tool failure so the model can fix the field instead of retrying.
    expect(message).toContain('targetBranch is missing on the spec card');
    expect(message).toContain('set targetBranch before completing');
    expect(message).toContain('修正字段/操作');
    expect(message).toContain('等待任务级恢复');
    expect(limitBlocks).toBe(1);
  });

  it('isolates heartbeat replies and retains intervening writes without cloning board history', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'heartbeat-reply-'));
    try {
      const store = new FileEventStore(dir);
      const svc = v2FixtureService(store);
      const chain = await svc.createChain({ title: 'heartbeat', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: '', out_of_scope: '' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      const task = await svc.createTask({ chainId: chain.id, title: 'long task', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(task.id, 'system');
      const beat = () => svc.heartbeat(task.id, 'w', { boundTaskId: task.id });
      const first = await beat();
      const expected = [...first.heartbeats];
      first.heartbeats.push(-1);
      const other = v2FixtureService(new FileEventStore(dir));
      await other.heartbeat(task.id, 'w', { boundTaskId: task.id });
      const last = await beat();
      expect(last.heartbeats.slice(0, -2)).toEqual(expected);
      expect(last.heartbeats).toHaveLength(expected.length + 2);
      expect(svc.snapshotSync().tasks.get(task.id)).toEqual(other.snapshotSync().tasks.get(task.id));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps a long task alive across a full stale window at the fastest observed heartbeat cadence', async () => {
    // Real-chain measurement (ch_1_mvt6kobf / t_8_mvt6xuax, 35 within-task intervals):
    // min 3.335s, p25 4.675s, median 12.395s, p75 44.11s. The guard must not reclaim a legal
    // long task at ANY observed cadence, so the window is replayed at the fastest one.
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), 'heartbeat-window-'));
    try {
      const svc = v2FixtureService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'stale window chain', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: '', out_of_scope: '' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      const task = await svc.createTask({ chainId: chain.id, title: 'long task', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(task.id, 'system');

      let limitBlocks = 0;
      const heartbeat = defineTool({
        name: 'kanban_heartbeat',
        description: 'Signal liveness during a long task.',
        parameters: { taskId: { type: 'string', required: true } },
        output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
        async execute(args) {
          const beat = await svc.heartbeat(args.taskId, 'w', { boundTaskId: args.taskId });
          return JSON.parse(JSON.stringify(beat)) as never;
        },
      });
      const guarded = guardToolDefinition(heartbeat, {
        taskId: task.id,
        getTaskUnblockSeq: async () => 0,
        onLimit: async () => { limitBlocks += 1; return { blocked: true, message: 'task blocked' }; },
      });
      const exec = { agent: { session: { header: { id: 'stale-window-heartbeat-session' } } } } as never;

      const STALE_WINDOW_SECONDS = 14400;
      const FASTEST_OBSERVED_INTERVAL_MS = 3335;
      const start = Date.now();
      vi.setSystemTime(start);
      let calls = 0;
      // Replay the whole stale window at the fastest cadence ever observed in the real chain.
      while (Date.now() - start < STALE_WINDOW_SECONDS * 1000) {
        vi.setSystemTime(Date.now() + FASTEST_OBSERVED_INTERVAL_MS);
        await expect(guarded.execute({ taskId: task.id }, exec)).resolves.toBeDefined();
        calls += 1;
      }

      // Every heartbeat in a full stale window succeeded: the task was never blocked.
      expect(calls).toBeGreaterThan(4000);
      expect(calls).toBe(Math.ceil(STALE_WINDOW_SECONDS * 1000 / FASTEST_OBSERVED_INTERVAL_MS));
      expect(new FileEventStore(dir).readAllSync().filter(event => event.kind === 'task/heartbeat' && event.taskId === task.id)).toHaveLength(calls);
      expect(limitBlocks).toBe(0);

      // And the watchdog still reclaims a task that stops heartbeating after that window.
      const watchdog = new Watchdog(svc, { staleTimeoutSeconds: STALE_WINDOW_SECONDS, maxRetries: 3 });
      await watchdog.tick(Date.now() + (STALE_WINDOW_SECONDS + 1) * 1000);
      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)!.status).toBe('blocked');
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('does not count heartbeats that arrive inside the minimum interval', async () => {
    vi.useFakeTimers();
    let limitBlocks = 0;
    let executions = 0;
    const heartbeat = defineTool({
      name: 'kanban_heartbeat',
      description: 'Signal liveness during a long task.',
      parameters: { taskId: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args) { executions += 1; return { taskId: args.taskId }; },
    });
    const guarded = guardToolDefinition(heartbeat, {
      taskId: 't_heartbeat_burst',
      getTaskUnblockSeq: async () => 0,
      onLimit: async () => { limitBlocks += 1; return { blocked: true, message: 'task blocked' }; },
    });
    const exec = { agent: { session: { header: { id: 'heartbeat-burst-session' } } } } as never;

    const start = Date.now();
    vi.setSystemTime(start);
    // A burst inside one interval must not consume the budget: the model may poll freely.
    for (let attempt = 0; attempt < 50; attempt += 1) {
      vi.setSystemTime(start + attempt * 100);
      await expect(guarded.execute({ taskId: 't_heartbeat_burst' }, exec)).resolves.toBeDefined();
    }

    expect(executions).toBe(50);
    expect(limitBlocks).toBe(0);
    vi.useRealTimers();
  });

  it('keeps an absolute ceiling on total heartbeat executions so the cost stays bounded', async () => {
    // Rate gating alone would let an unbounded number of sub-interval heartbeats through;
    // each one writes a persistent event and re-reads the whole event log. The absolute
    // ceiling bounds that cost without being the safety property (the rate limit is).
    vi.useFakeTimers();
    let limitBlocks = 0;
    let executions = 0;
    const heartbeat = defineTool({
      name: 'kanban_heartbeat',
      description: 'Signal liveness during a long task.',
      parameters: { taskId: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args) { executions += 1; return { taskId: args.taskId }; },
    });
    const guarded = guardToolDefinition(heartbeat, {
      taskId: 't_heartbeat_total',
      getTaskUnblockSeq: async () => 0,
      onLimit: async () => { limitBlocks += 1; return { blocked: true, message: 'task blocked' }; },
    });
    const exec = { agent: { session: { header: { id: 'heartbeat-total-session' } } } } as never;

    const TOTAL_CEILING = 15_000;
    const start = Date.now();
    vi.setSystemTime(start);
    for (let attempt = 0; attempt < TOTAL_CEILING; attempt += 1) {
      // All inside one minimum interval: none of these consume the counted budget,
      // so only the absolute ceiling can stop them.
      vi.setSystemTime(start + attempt);
      await guarded.execute({ taskId: 't_heartbeat_total' }, exec);
    }
    let message = '';
    try {
      vi.setSystemTime(start + TOTAL_CEILING);
      await guarded.execute({ taskId: 't_heartbeat_total' }, exec);
    }
    catch (error) { message = error instanceof Error ? error.message : String(error); }

    expect(message).toContain('总量上限');
    expect(message).toContain('kanban_heartbeat');
    expect(executions).toBe(TOTAL_CEILING);
    expect(limitBlocks).toBe(1);
    vi.useRealTimers();
  });

  it('resets repeated failure feedback on unblock and still enforces the execution limit', async () => {
    let epoch = 0;
    const message = 'missing parent t_2 [recovery:PARENT]';
    const execute = vi.fn(async (): Promise<never> => { throw new Error(message); });
    const tool = guardToolDefinition(defineTool({
      name: 'kanban_create', description: 'Create', parameters: {},
      output: { schema: { type: 'json' }, render: () => [] }, execute,
    }), { taskId: 'bound', getTaskUnblockSeq: async () => epoch });
    const exec = { agent: { session: { header: { id: 'feedback-epoch' } } } } as never;
    await expect(tool.execute({}, exec)).rejects.toThrow(new Error(message));
    await expect(tool.execute({}, exec)).rejects.toThrow('停止重复尝试');
    epoch++;
    await expect(tool.execute({}, exec)).rejects.toThrow(new Error(message));
    for (let i = 1; i < 50; i++) await expect(tool.execute({}, exec)).rejects.toThrow('停止重复尝试');
    await expect(tool.execute({}, exec)).rejects.toThrow('上限');
    expect(execute).toHaveBeenCalledTimes(52);
  });

  it('defers runtime-identified V2 calls to the persisted per-round execution guard', async () => {
    let executions = 0;
    let legacyLimitCalls = 0;
    const base = defineTool({
      name: 'kanban_comment', description: 'Comment',
      parameters: { body: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args) { executions++; return args; },
    });
    const guarded = guardToolDefinition(base, {
      taskId: 't_runtime-managed', runtimeManaged: true,
      onLimit: async () => { legacyLimitCalls++; return { blocked: true, message: 'legacy limit' }; },
    });
    const exec = { agent: { session: { header: { id: 'runtime-managed-session' } } } } as never;

    for (let index = 0; index < 12; index++) await guarded.execute({ body: `call-${index}` }, exec);

    expect(executions).toBe(12);
    expect(legacyLimitCalls).toBe(0);
  });
});
