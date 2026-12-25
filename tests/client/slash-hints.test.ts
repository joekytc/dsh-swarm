import { describe, expect, it } from 'vitest';
import { SWARM_SLASH_HINTS, registerSwarmSlashHints, swarmSlashCandidates } from '../../client/slash-hints.js';

function captureSource() {
  let source: {
    candidates: Function;
    onPick: Function;
    matchSpace: Function;
    matchEnter: Function;
  } | undefined;
  const ctx = {
    get: (name: string) => name === 'inputTriggers'
      ? { registerSource: (value: never) => { source = value; return () => { source = undefined; }; } }
      : undefined,
  };
  return { ctx, source: () => source };
}

describe('client slash hints for swarm prefix routes', () => {
  it('shows /plan: and /openspec: menu rows mapped to colon-free host commands', () => {
    expect(SWARM_SLASH_HINTS.map(row => `${row.name}->${row.command}`)).toEqual([
      'plan:->swarm-plan', 'openspec:->swarm-openspec', 'learning->swarm-learning', 'sms->swarm-sms',
    ]);
  });

  it('filters by query and only shows in leading position', () => {
    expect(swarmSlashCandidates('pl', 'leading').map(row => row.name)).toEqual(['plan:']);
    expect(swarmSlashCandidates('', 'leading')).toHaveLength(4);
    expect(swarmSlashCandidates('pl', 'inline')).toEqual([]);
  });

  it('picks and submits the equivalent colon-free host command with the user args', async () => {
    const { ctx, source } = captureSource();
    const sent: string[] = [];
    (ctx as { sessions?: unknown }).sessions = {
      binding: () => ({ session: { command: async (line: string) => { sent.push(line); return { ok: true, value: { matched: true } }; } } }),
    };
    const dispose = registerSwarmSlashHints(ctx);
    const trigger = source()!;
    const outcome = trigger.onPick({ candidate: { name: 'plan:' }, session: { sessionId: 's1' }, span: {}, position: 'leading', via: 'menu', action: 'pick' }) as { claim: { token: string; submit(args: string): Promise<{ kind: string }> } };
    expect(outcome.claim.token).toBe('/plan: ');
    await expect(outcome.claim.submit('做撤回需求')).resolves.toEqual({ kind: 'success' });
    expect(sent).toEqual(['/swarm-plan 做撤回需求']);
    dispose();
    expect(source()).toBeUndefined();
  });

  it('surfaces a clear error when the host command is unavailable or fails', async () => {
    const { ctx, source } = captureSource();
    (ctx as { sessions?: unknown }).sessions = {
      binding: () => ({ session: { command: async () => ({ ok: true, value: { matched: false } }) } }),
    };
    registerSwarmSlashHints(ctx);
    const outcome = source()!.matchSpace({ sessionId: 's1' }, '/openspec:') as { claim: { submit(args: string): Promise<{ kind: string; text?: string }> } };
    const result = await outcome.claim.submit('');
    expect(result.kind).toBe('error');
    expect(result.text).toContain('/swarm-openspec');
  });

  it('is a no-op when the host has no input trigger service', () => {
    expect(registerSwarmSlashHints({ get: () => undefined })()).toBeUndefined();
  });
});
