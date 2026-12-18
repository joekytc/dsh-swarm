import { defineTool } from '@deepseek-ai/dsh-tools';
import { describe, expect, it, vi } from 'vitest';
import { clearToolCallSession, guardToolDefinition } from '../../src/tools/tool-call-guard.js';

const hint = '停止重复尝试';
const failure = 'missing metadata.report [recovery:FIELD_MISSING]';
function fixture(id: string, getTaskUnblockSeq?: () => Promise<number>) {
  const validate = vi.fn(async () => ({ ok: true }));
  const tool = guardToolDefinition(defineTool({
    name: 'kanban_complete', description: 'Complete',
    parameters: { taskId: { type: 'string', required: true }, summary: { type: 'string' }, dryRun: { type: 'boolean' } },
    output: { schema: { type: 'json' }, render: (_, result) => [{ type: 'text', text: JSON.stringify(result) }] },
    async execute() { return validate(); },
  }), { runtimeManaged: true, taskId: 'bound', getTaskUnblockSeq });
  const call = (summary: string, taskId = 'bound', session = id, dryRun = false) => tool.execute({ taskId, summary, dryRun },
    { agent: { session: { header: { id: session } } } } as never);
  return { validate, call };
}

describe('live recovery feedback', () => {
  it('reports repeated facts across argument edits only after a fresh failure and clears on success', async () => {
    const { validate, call } = fixture('live');
    validate.mockRejectedValueOnce(new Error(failure)).mockRejectedValueOnce(new Error(failure));
    await expect(call('first')).rejects.toThrow(new Error(failure));
    await expect(call('edited')).rejects.toThrow(hint);
    await expect(call('edited')).resolves.toEqual({ ok: true });
    validate.mockRejectedValueOnce(new Error(failure));
    await expect(call('edited')).rejects.toThrow(new Error(failure));
    expect(validate).toHaveBeenCalledTimes(4);
  });

  it('compares full facts beyond the limit diagnostic and isolates task, session and teardown', async () => {
    const { validate, call } = fixture('scope');
    const prefix = 'x'.repeat(1600);
    validate.mockRejectedValueOnce(new Error(prefix + 'a' + failure)).mockRejectedValue(new Error(prefix + failure));
    await expect(call('same')).rejects.toThrow(new Error(prefix + 'a' + failure));
    await expect(call('same')).rejects.toThrow(new Error(prefix + failure));
    await expect(call('same', 'other')).rejects.toThrow(new Error(prefix + failure));
    await expect(call('same', 'other', 'different')).rejects.toThrow(new Error(prefix + failure));
    clearToolCallSession('scope');
    await expect(call('same', 'other')).rejects.toThrow(new Error(prefix + failure));
    await expect(call('same', 'other')).rejects.toThrow(hint);
  });

  it('keeps dry run errors structured and compares the complete list and recovery state', async () => {
    const { validate, call: invoke } = fixture('dry');
    const call = (summary: string) => invoke(summary, 'bound', 'dry', true);
    const result = { ok: false, errors: [{ path: 'metadata.report', actual: 'absent' }],
      recovery: { code: 'FIELD_MISSING', state: 'running', nextAction: 'fix report' } };
    validate.mockResolvedValue(result);
    await expect(call('first')).resolves.toEqual(result);
    await expect(call('edited')).resolves.toMatchObject({ errors: result.errors,
      recovery: { nextAction: expect.stringContaining(hint) } });
    expect(result.recovery.nextAction).toBe('fix report');
    result.errors[0].path = 'metadata.tests';
    await expect(call('edited')).resolves.toEqual(result);
    result.recovery.state = 'blocked';
    await expect(call('edited')).resolves.toEqual(result);
    expect(validate).toHaveBeenCalledTimes(4);
  });

  it('does not carry feedback across V2 recovery or missing epoch evidence', async () => {
    const epoch = vi.fn(async () => 2).mockResolvedValueOnce(1).mockRejectedValueOnce(new Error('unavailable'));
    const { validate, call } = fixture('epoch', epoch);
    validate.mockRejectedValue(new Error(failure));
    for (let i = 0; i < 3; i++) await expect(call('same')).rejects.toThrow(new Error(failure));
    await expect(call('same')).rejects.toThrow(hint);
    epoch.mockResolvedValue(3);
    await expect(call('same')).rejects.toThrow(new Error(failure));
    expect(validate).toHaveBeenCalledTimes(5);
  });

  it('ignores a late failure after a successful retry and never infers a fact from the code alone', async () => {
    const { validate, call } = fixture('late');
    let reject!: (error: Error) => void;
    validate.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    const pending = call('late');
    await expect(call('current')).resolves.toEqual({ ok: true });
    reject(new Error(failure));
    await expect(pending).rejects.toThrow(new Error(failure));
    validate.mockRejectedValueOnce(new Error(failure));
    await expect(call('retry')).rejects.toThrow(new Error(failure));
    const code = '[recovery:FIELD_MISSING]';
    validate.mockRejectedValue(new Error(code));
    for (let i = 0; i < 2; i++) await expect(call('empty')).rejects.toThrow(new Error(code));
  });
});
