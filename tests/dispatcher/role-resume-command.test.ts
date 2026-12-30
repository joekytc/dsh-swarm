import { describe, expect, it } from 'vitest';
import {
  ROLE_RESUME_DEFINITION_ID,
  installRoleResumeCommand,
  parseRoleResumeDescription,
  registerRoleResumeCommands,
  roleResumeTaskForSession,
} from '../../src/dispatcher/role-resume-command.js';

type CommandDefinition = {
  definitionId?: string;
  name: string;
  description: string;
  input?: { hint?: string };
  handler: (invocation: unknown) => unknown;
};

function agentWithCommands(id: string) {
  const commands = new Map<string, CommandDefinition>();
  const service = {
    register(definition: CommandDefinition) {
      if (commands.has(definition.name)) {
        throw new Error(`command "${definition.name}" is already registered in this scope`);
      }
      commands.set(definition.name, definition);
      return () => { commands.delete(definition.name); };
    },
    find(_agent: unknown, name: string) { return commands.get(name); },
    list() { return [...commands.values()]; },
  };
  return {
    id,
    session: { header: { id } },
    ctx: { get(name: string) { return name === 'commands' ? service : undefined; } },
    commands,
  };
}

function fakeRoot(list: unknown[]) {
  const listeners = new Map<string, Array<(payload: unknown) => unknown>>();
  return {
    get(name: string) { return name === 'agents' ? { list: () => list } : undefined; },
    on(name: string, listener: (payload: unknown) => unknown) {
      const entries = listeners.get(name) ?? [];
      entries.push(listener);
      listeners.set(name, entries);
      return () => {};
    },
    emit(name: string, payload: unknown) {
      for (const listener of listeners.get(name) ?? []) listener(payload);
    },
  };
}

describe('role /resume command registration', () => {
  it('parses only the optional text description', () => {
    expect(parseRoleResumeDescription('')).toEqual({ ok: true });
    expect(parseRoleResumeDescription('   ')).toEqual({ ok: true });
    expect(parseRoleResumeDescription(' 服务已恢复，请继续本卡 ')).toEqual({ ok: true, description: '服务已恢复，请继续本卡' });
    expect(parseRoleResumeDescription('/resume')).toEqual({ ok: true, description: '/resume' });
    expect(parseRoleResumeDescription(null)).toEqual({ ok: false });
    expect(parseRoleResumeDescription(12)).toEqual({ ok: false });
  });

  it('resolves a task only through the exact bound session incarnation', () => {
    const tasks = new Map<string, { id: string; sessionId: string; resumeSessionId: string | null }>([
      ['t_1', { id: 't_1', sessionId: 'kbn-t_1', resumeSessionId: null }],
      ['t_2', { id: 't_2', sessionId: 'kbn-t_2-r1', resumeSessionId: null }],
      ['t_3', { id: 't_3', sessionId: 'kbn-t_3', resumeSessionId: 'kbn-t_old' }],
      ['t_4', { id: 't_4', sessionId: 'kbn-t_4', resumeSessionId: 'kbn-t_shared' }],
      ['t_5', { id: 't_5', sessionId: 'kbn-t_5', resumeSessionId: 'kbn-t_shared' }],
    ]);
    const kanban = { snapshotSync: () => ({ tasks }) };
    expect(roleResumeTaskForSession(kanban as never, 'kbn-t_1')).toBe('t_1');
    expect(roleResumeTaskForSession(kanban as never, 'dsh:kbn-t_1')).toBe('t_1');
    expect(roleResumeTaskForSession(kanban as never, 'kbn-t_2-r1')).toBe('t_2');
    expect(roleResumeTaskForSession(kanban as never, 'dsh:kbn-t_2-r1')).toBe('t_2');
    expect(roleResumeTaskForSession(kanban as never, 'kbn-t_2')).toBeNull();
    expect(roleResumeTaskForSession(kanban as never, 'kbn-t_2-r2')).toBeNull();
    expect(roleResumeTaskForSession(kanban as never, 'kbn-t_old')).toBe('t_3');
    expect(roleResumeTaskForSession(kanban as never, 'kbn-t_shared')).toBeNull();
    expect(roleResumeTaskForSession(kanban as never, 'kbn-v-ch_1')).toBeNull();
    expect(roleResumeTaskForSession(kanban as never, 'session-main')).toBeNull();
  });

  it('installs the scoped command once on its task agent', () => {
    const agent = agentWithCommands('kbn-t_1');
    const args = {
      agentCtx: agent.ctx, agent, taskId: 't_1',
      kanban: { snapshotSync: () => ({ tasks: new Map() }) } as never,
      ctx: { get: () => undefined } as never,
    };
    expect(installRoleResumeCommand(args)).toBe(true);
    expect(installRoleResumeCommand(args)).toBe(false);
    const command = agent.commands.get('resume');
    expect(command).toMatchObject({
      definitionId: ROLE_RESUME_DEFINITION_ID,
      name: 'resume',
      input: { hint: '[描述]' },
    });
    expect(command?.description).toContain('中断');
    expect(command?.description).toContain('阻塞');
    expect(agent.commands.size).toBe(1);
  });

  it('skips installation when the Host has no command service', () => {
    const agent = { id: 'kbn-t_1', session: { header: { id: 'kbn-t_1' } }, ctx: { get: () => undefined } };
    expect(installRoleResumeCommand({
      agentCtx: agent.ctx, agent, taskId: 't_1',
      kanban: { snapshotSync: () => ({ tasks: new Map() }) } as never,
      ctx: { get: () => undefined } as never,
    })).toBe(false);
  });

  it('covers live and Host-resumed role sessions, including rotated incarnations, and cleans up', () => {
    const tasks = new Map<string, { id: string; sessionId: string; resumeSessionId: string | null }>([
      ['t_1', { id: 't_1', sessionId: 'kbn-t_1', resumeSessionId: null }],
      ['t_2', { id: 't_2', sessionId: 'kbn-t_2-r1', resumeSessionId: null }],
    ]);
    const kanban = { snapshotSync: () => ({ tasks }) } as never;
    const live = agentWithCommands('kbn-t_1');
    const root = fakeRoot([live]);
    const dispose = registerRoleResumeCommands({ ctx: root as never, kanban });
    expect(live.commands.get('resume')?.definitionId).toBe(ROLE_RESUME_DEFINITION_ID);

    const resumed = agentWithCommands('kbn-t_2-r1');
    root.emit('agent/created', { agent: resumed, source: 'resume' });
    expect(resumed.commands.get('resume')?.definitionId).toBe(ROLE_RESUME_DEFINITION_ID);

    const main = agentWithCommands('session-main');
    const staleIncarnation = agentWithCommands('kbn-t_2-r2');
    const orchestration = agentWithCommands('kbn-v-ch_1');
    root.emit('agent/created', { agent: main, source: 'resume' });
    root.emit('agent/created', { agent: staleIncarnation, source: 'resume' });
    root.emit('agent/created', { agent: orchestration, source: 'resume' });
    expect(main.commands.size).toBe(0);
    expect(staleIncarnation.commands.size).toBe(0);
    expect(orchestration.commands.size).toBe(0);

    root.emit('agent/disposed', { agent: live });
    expect(live.commands.size).toBe(0);
    expect(resumed.commands.size).toBe(1);
    dispose();
    expect(resumed.commands.size).toBe(0);
  });

  it('never throws from the global hook when the task store is unavailable', () => {
    const root = fakeRoot([]);
    const kanban = { snapshotSync: () => { throw new Error('store offline'); } };
    const dispose = registerRoleResumeCommands({ ctx: root as never, kanban: kanban as never });
    const agent = agentWithCommands('kbn-t_1');
    expect(() => root.emit('agent/created', { agent })).not.toThrow();
    expect(agent.commands.size).toBe(0);
    expect(() => dispose()).not.toThrow();
  });

  it('retries a transient snapshot failure on the next agent lifecycle event', () => {
    const tasks = new Map<string, { id: string; sessionId: string; resumeSessionId: string | null }>([
      ['t_1', { id: 't_1', sessionId: 'kbn-t_1', resumeSessionId: null }],
    ]);
    let fail = true;
    const kanban = {
      snapshotSync: () => {
        if (fail) throw new Error('store temporarily offline');
        return { tasks };
      },
    };
    const root = fakeRoot([]);
    const dispose = registerRoleResumeCommands({ ctx: root as never, kanban: kanban as never });
    const agent = agentWithCommands('kbn-t_1');
    root.emit('agent/created', { agent });
    expect(agent.commands.size).toBe(0);

    fail = false;
    root.emit('agent/status', { agent, status: 'idle' });
    expect(agent.commands.get('resume')?.definitionId).toBe(ROLE_RESUME_DEFINITION_ID);
    dispose();
  });
});
