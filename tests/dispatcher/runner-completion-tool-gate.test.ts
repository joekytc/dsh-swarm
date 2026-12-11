import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentRunner } from '../../src/dispatcher/agent-runner.js';
import { getSessionComposition } from '../../src/dispatcher/session-identity.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import type { Role } from '../../src/domain/types.js';
import type { WikiVaultClient } from '../../src/wiki/wiki-vault-client.js';
import { seedControlledV2Chain, seedV2TaskStateForDownstreamTest } from '../helpers/v2-admission-fixture.js';
import { createContractExecutionFixture } from '../helpers/contract-execution-fixture.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type RegistryOptions = {
  hiddenGet?: boolean;
  hiddenSchema?: boolean;
  omitSchemas?: boolean;
};

function completionRegistry(options: RegistryOptions = {}) {
  const registered: Array<{ name?: string }> = [];
  const registry: {
    registered: Array<{ name?: string }>;
    register(def: { name?: string }): () => void;
    get(name: string, scope?: unknown): unknown;
    schemas?(scope?: unknown): Array<{ name: string }>;
    guard(): () => void;
    restrict(): () => void;
  } = {
    registered,
    register(definition) { registered.push(definition); return () => {}; },
    get(name, _scope) { return options.hiddenGet || name !== 'kanban_complete' ? undefined : { name }; },
    guard() { return () => {}; },
    restrict() { return () => {}; },
  };
  if (!options.omitSchemas) {
    registry.schemas = (_scope) => options.hiddenSchema ? [] : registered.map((definition) => ({ name: String(definition.name) }));
  }
  return registry;
}

async function board(assignee: Role) {
  const dir = mkdtempSync(join(tmpdir(), 'completion-gate-'));
  tempDirs.push(dir);
  const store = new FileEventStore(dir);
  await seedControlledV2Chain(store, { id: 'ch_completion', title: 'c', ownerSessionId: 's', workspaceDir: dir });
  const service = new KanbanService(store);
  const chain = (await service.snapshot()).chains.get('ch_completion')!;
  const card = await service.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
  await service.approveSpecCard(card.id, 'human');
  const task = await seedV2TaskStateForDownstreamTest(service, { chainId: chain.id, title: assignee, assignee, mode: 'file' }, 'v');
  const index = createContractExecutionFixture().index;
  const active = index.active.get('chain-1');
  if (active) { index.active.delete('chain-1'); index.active.set(chain.id, active); }
  const budget = index.budgetLimits.get('chain-1:obligation-tests');
  if (budget) { index.budgetLimits.delete('chain-1:obligation-tests'); index.budgetLimits.set(chain.id + ':obligation-tests', budget); }
  for (const [key, value] of [...index.obligationBindings]) {
    if (key.startsWith('chain-1:')) { index.obligationBindings.delete(key); index.obligationBindings.set(chain.id + key.slice('chain-1'.length), value); }
  }
  const originalSnapshot = service.snapshot.bind(service);
  vi.spyOn(service, 'snapshot').mockImplementation(async () => {
    const state = await originalSnapshot();
    state.contracts = index;
    return state;
  });
  return { dir, service, task };
}

function contextsAndAgents(
  service: KanbanService,
  taskId: string,
  registry: ReturnType<typeof completionRegistry>,
  role: Role,
) {
  const metadata: Record<string, unknown> = { ref: '/ws' };
  if (role === 'pt' || role === 'dt') {
    const completionRef = 'completion-tool-gate:kanban_complete';
    metadata.review_evidence = {
      target: { kind: role === 'pt' ? 'plan' : 'delivery', taskId, policyRef: { id: 'policy-gate', revision: 1, digest: 'a'.repeat(64) } },
      verdict: 'pass',
      acceptance: 'accept',
      evidenceRefs: [completionRef],
      gaps: [],
      issues: [],
      test: { runner: 'vitest', exit: 0 },
      build: { ok: true },
      typecheck: { ok: true },
      lint: { ok: true },
      diff: { files: ['test diff'] },
      git: { branch: 'test', commit: 'abc' },
      openCodeReview: { fallback: 'test fallback' },
      tdd: { test_files: ['tests/example.test.ts'], test_first: true },
    };
    metadata.reviewMode = { actual: 'managed', engineStatus: 'completed', evidenceRefs: [completionRef] };
    metadata.artifacts_path = '/ws/openspec/changes/completion-gate';
    metadata.pt_decision = { needed: false };
  }
  const followup = vi.fn(async () => {
    await service.completeTask(taskId, { summary: 'ok', metadata, completedAt: Date.now() }, role, { boundTaskId: taskId });
  });
  const whenIdle = vi.fn(async () => { await Promise.resolve(); });
  const events: unknown[] = [];
  const agent = {
    followup,
    whenIdle,
    session: {
      header: { id: 'kbn-' + taskId },
      append() {},
      get seq() { return events.length; },
      snapshotEvents(fromSeq = 0) { return events.slice(fromSeq); },
    },
  };
  const agentCtx = {
    get(name: string) {
      if (name === 'agentPresets') return { mount: async () => {} };
      if (name === 'tools') return registry;
      return undefined;
    },
    tools: registry,
    on: () => () => {},
  };
  const agents = {
    create: vi.fn(async (options: { setup?: (ctx: unknown, agent?: unknown) => Promise<void> }) => {
      await options.setup?.(agentCtx, agent);
      return { agent };
    }),
  };
  return { followup, whenIdle, agent, agentCtx, agents };
}

function runner(service: KanbanService, agents: unknown) {
  // V2 派发要经宿主 sessionPersistence 核对会话：create 解析后 stat 必须可见。
  const created = new Map<string, string | undefined>();
  const observableAgents = agents && typeof (agents as { create?: unknown }).create === 'function'
    ? {
      create: async (options: { sessionId?: unknown; meta?: { cwd?: string }; setup?: unknown }) => {
        const result = await (agents as { create(o: unknown): Promise<unknown> }).create(options);
        created.set(String(options.sessionId), options.meta?.cwd);
        return result;
      },
    }
    : agents;
  const sessionPersistence = {
    stat: async (id: unknown) => (created.has(String(id)) ? { header: { id: String(id), cwd: created.get(String(id)) } } : undefined),
    flush: async () => {},
  };
  return new AgentRunner(
    { get: (name: string) => (name === 'agents' ? observableAgents : name === 'sessionPersistence' ? sessionPersistence : undefined) } as never,
    service,
    { getEffective: () => ({}), mode: 'remote' } as never,
    {} as unknown as WikiVaultClient,
  );
}

describe('runner completion tool gate', () => {
  for (const role of ['p', 'w'] as const) {
    it(`${role}: setup 后 get 与 schemas 均可见 kanban_complete，任务可完成`, async () => {
      const { service, task } = await board(role);
      const registry = completionRegistry();
      const harness = contextsAndAgents(service, task.id, registry, role);
      await runner(service, harness.agents).runTask(task.id);
      expect(registry.registered.map((definition) => definition.name)).toContain('kanban_complete');
      expect(registry.get('kanban_complete', harness.agent)).toBeDefined();
      expect(registry.schemas!(harness.agent).map((schema) => schema.name)).toContain('kanban_complete');
      expect(getSessionComposition(harness.agent)).toEqual({ role, taskId: task.id });
      expect(harness.followup).toHaveBeenCalledTimes(1);
      expect(harness.whenIdle).toHaveBeenCalledTimes(1);
      expect((await service.snapshot()).tasks.get(task.id)!.status).toBe('done');
    });
  }

  it('schemas 不含 kanban_complete 时 fail-closed：无 marker、无 followup、任务未完成', async () => {
    const { service, task } = await board('p');
    const registry = completionRegistry({ hiddenSchema: true });
    const harness = contextsAndAgents(service, task.id, registry, 'p');
    await runner(service, harness.agents).runTask(task.id);
    expect(getSessionComposition(harness.agent)).toBeUndefined();
    expect(harness.followup).not.toHaveBeenCalled();
    expect(harness.whenIdle).not.toHaveBeenCalled();
    expect((await service.snapshot()).tasks.get(task.id)!.status).not.toBe('done');
  });

  it('get 不可见时 fail-closed：无 marker、无 followup、任务未完成', async () => {
    const { service, task } = await board('p');
    const registry = completionRegistry({ hiddenGet: true });
    const harness = contextsAndAgents(service, task.id, registry, 'p');
    await runner(service, harness.agents).runTask(task.id);
    expect(getSessionComposition(harness.agent)).toBeUndefined();
    expect(harness.followup).not.toHaveBeenCalled();
    expect(harness.whenIdle).not.toHaveBeenCalled();
    expect((await service.snapshot()).tasks.get(task.id)!.status).not.toBe('done');
  });
});
