import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { createScope } from '@deepseek-ai/dsh-scope';
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt';
import type { UserMessage } from '@deepseek-ai/dsh-session';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentRunner } from '../../src/dispatcher/agent-runner.js';
import { renderRoleContractStatic } from '../../src/dispatcher/contract-context.js';
import { installRoleContractSection, roleContractFallbackFor } from '../../src/dispatcher/runner-setup.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { seedControlledV2Chain, seedV2TaskStateForDownstreamTest } from '../helpers/v2-admission-fixture.js';
import { createContractExecutionFixture } from '../helpers/contract-execution-fixture.js';

const name = 'dsh-swarm:role-contract-static:p';
const rules = renderRoleContractStatic('p');
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

async function promptScope() {
  const root = new Context();
  const plugin = root.plugin(SystemPrompt, {});
  cleanups.push(async () => { await plugin.dispose(); });
  await plugin;
  const agent = {} as { ctx: Context };
  const scope = createScope(root, agent);
  agent.ctx = scope.ctx;
  cleanups.push(scope.dispose);
  const prompt = root.get('systemPrompt')!;
  const sections = async (key?: object) => (await prompt.assemble({ scope: key })).sections.filter(section => section.name === name);
  return { agent, scope, sections };
}

async function dispatchWithPrompt(options: { error?: string; complete?: boolean; available?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'role-static-fallback-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new FileEventStore(dir);
  const chain = await seedControlledV2Chain(store, { id: 'ch_static', title: 'static', ownerSessionId: 'owner', workspaceDir: dir });
  const board = new KanbanService(store);
  const card = await board.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
  await board.approveSpecCard(card.id, 'human');
  const taskTitle = 'Preserve the role contract when prompt registration fails';
  const task = await seedV2TaskStateForDownstreamTest(board, { chainId: chain.id, title: taskTitle, assignee: 'p', mode: 'file' }, 'v');
  const index = createContractExecutionFixture().index;
  const active = index.active.get('chain-1')!;
  index.active.set(chain.id, active);
  const snapshot = board.snapshot.bind(board);
  vi.spyOn(board, 'snapshot').mockImplementation(async () => {
    const state = await snapshot();
    state.contracts = index;
    return state;
  });

  const events: { type: string; data: unknown }[] = [];
  const agent = {
    ctx: undefined as Context | undefined,
    followup: vi.fn((message: UserMessage) => { events.push({ type: 'user/message', data: message }); }),
    whenIdle: async () => {},
    session: {
      header: { id: 'kbn-' + task.id },
      append: (type: string, data: unknown) => { events.push({ type, data }); },
      get seq() { return events.length; },
      snapshotEvents: (fromSeq = 0) => events.slice(fromSeq),
    },
  };
  const registered = new Map<string, unknown>();
  const tools = {
    register(def: { name: string }) { registered.set(def.name, def); return () => registered.delete(def.name); },
    get: (name: string) => registered.get(name),
    schemas: () => [...registered.keys()].map(name => ({ name })),
    guard: () => () => {},
  };
  const root = new Context();
  if (options.complete || options.available) {
    const promptPlugin = root.plugin(SystemPrompt, {});
    cleanups.push(async () => { await promptPlugin.dispose(); });
    await promptPlugin;
  }
  const scope = createScope(root, agent);
  cleanups.push(scope.dispose);
  const scopedPrompt = scope.ctx.get('systemPrompt');
  if (options.complete) scopedPrompt!.section({ name: 'fixture:complete', order: 1, text: 'complete', complete: true });
  const section = vi.fn(() => { throw new Error(options.error); });
  const prompt = options.error ? { getSectionOrder: () => 600, section } : scopedPrompt;
  const services: Record<string, unknown> = { agentPresets: { mount: async () => {} }, tools, systemPrompt: prompt };
  const agentCtx: Context = Object.create(scope.ctx, {
    get: { value: (name: string) => services[name] },
    tools: { value: tools },
    systemPrompt: { value: prompt },
    on: { value: () => () => {} },
  });
  agent.ctx = agentCtx;
  let sessionId: string | undefined;
  const agents = {
    async create(options: { sessionId: string; setup: (ctx: Context, agent: object) => Promise<void> }) {
      await options.setup(agentCtx, agent);
      sessionId = options.sessionId;
      return { agent };
    },
  };
  const host = {
    get(name: string) {
      if (name === 'agents') return agents;
      if (name === 'sessionPersistence') return {
        stat: async (id: string) => sessionId === id ? { header: { id, cwd: dir } } : undefined,
        flush: async () => {},
      };
    },
  };
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await new AgentRunner(host as never, board, { getEffective: () => ({}), mode: 'remote' } as never, {} as never).runTask(task.id);
  return { events, followup: agent.followup, section, taskTitle, warn };
}

describe('scoped static role prompt', () => {
  it('registers exactly once for that agent and disposes with its scope', async () => {
    const { agent, scope, sections } = await promptScope();
    await expect(installRoleContractSection(agent, 'p')).resolves.toBeUndefined();
    await expect(installRoleContractSection(agent, 'p')).resolves.toBeUndefined();
    expect(await sections(agent)).toEqual([{ name, text: rules, interpolate: false }]);
    expect(await sections({})).toEqual([]);
    expect(await sections()).toEqual([]);
    await scope.dispose();
    expect(await sections(agent)).toEqual([]);
  });

  it('keeps a preexisting same-agent rule without a warning or duplicate', async () => {
    const { agent, scope, sections } = await promptScope();
    scope.ctx.get('systemPrompt')!.section({ name, text: rules, order: 600, interpolate: false });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(roleContractFallbackFor(agent, 'p')).resolves.toBeUndefined();
    expect(await sections(agent)).toEqual([{ name, text: rules, interpolate: false }]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('delivers only card facts to the session when the scoped section is effective', async () => {
    const { followup, taskTitle, warn } = await dispatchWithPrompt({ available: true });
    expect(followup).toHaveBeenCalledOnce();
    expect(followup.mock.calls[0]![0].content).toEqual([
      { type: 'text', text: expect.stringContaining(taskTitle) },
    ]);
    expect(warn.mock.calls.flat().join(' ')).not.toContain('[prompt-layer-degraded]');
  });

  it.each([
    { options: {}, diagnostic: 'systemPrompt service unavailable' },
    { options: { error: 'registry could not attach scope' }, diagnostic: 'registry could not attach scope' },
    { options: { complete: true }, diagnostic: 'static section not effective in agent scope' },
  ])('records static rules in the existing task message: $diagnostic', async ({ options, diagnostic }) => {
    const { events, followup, section, taskTitle, warn } = await dispatchWithPrompt(options);
    expect(followup).toHaveBeenCalledTimes(1);
    const message = events.find(event => event.type === 'user/message')?.data as UserMessage;
    expect(message.content).toEqual([
      { type: 'text', text: expect.stringContaining(taskTitle) },
      { type: 'text', text: expect.stringContaining(rules.trim()) },
    ]);
    if (options.error) expect(section).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.flat().join(' ')).toContain(diagnostic);
  });
});
