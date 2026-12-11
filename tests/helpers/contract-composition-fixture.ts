import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { Context } from '@deepseek-ai/cordis';
import { FileEventStore, type EventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import type { KanbanEvent, Task } from '../../src/domain/types.js';
import { registerGlobalRoleGuards } from '../../src/dispatcher/assembly.js';
import { buildRepoSlug } from '../../src/domain/memory.js';
import { markRoleComposition } from '../../src/dispatcher/session-identity.js';
import { installRoleTools } from '../../src/roles/toolsets.js';
import type { ConfigProvider } from '../../src/services/config-provider.js';
import { seedControlledV2Chain, seedV2TaskStateForDownstreamTest } from './v2-admission-fixture.js';

type ToolExecution = { name?: string; arguments?: unknown; agent?: unknown };
type ToolGuard = (execution: ToolExecution) => string | undefined;

class FixtureSnapshotStore implements EventStore {
  private readonly events: KanbanEvent[];

  constructor(events: KanbanEvent[]) {
    this.events = events;
  }

  async append(event: Omit<KanbanEvent, 'seq'>): Promise<KanbanEvent> {
    const appended = await this.appendBatch([event]);
    return appended[0]!;
  }

  async appendBatch(events: Omit<KanbanEvent, 'seq'>[]): Promise<KanbanEvent[]> {
    const first = this.events.length > 0 ? this.events[this.events.length - 1]!.seq + 1 : 0;
    const appended = events.map((event, index) => ({ ...event, seq: first + index }));
    this.events.push(...appended);
    return appended;
  }

  async readAll(): Promise<KanbanEvent[]> { return this.readAllSync(); }
  readAllSync(): KanbanEvent[] { return [...this.events]; }
  async readSince(seq: number): Promise<KanbanEvent[]> { return this.events.filter((event) => event.seq >= seq); }
}

/** Compose the actual dispatcher ToolGuards and W tool registry around external write sinks. */
export async function contractCompositionFixture(
  mode: 'remote' | 'local',
  version: 1 | 2 = 2,
  phase: 'w2' | 'w3' | 'unknown' = 'w2',
  options: { publicationPort?: boolean } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'contract-composition-'));
  const previousDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;

  const store = new FileEventStore(dir);
  const chain = await seedControlledV2Chain(store, {
    id: `ch_composition_${Date.now()}`,
    title: 'publication guard fixture',
    ownerSessionId: 'session_main',
    workspaceDir: dir,
  });
  const seedService = new KanbanService(store);
  const parent = phase === 'unknown' ? undefined : await seedV2TaskStateForDownstreamTest(seedService, {
    chainId: chain.id,
    title: phase === 'w2' ? 'P plan' : 'D delivery',
    assignee: phase === 'w2' ? 'p' : 'd',
    mode: phase === 'w2' ? 'openspec' : 'execute',
  }, 'v');
  const task = await seedV2TaskStateForDownstreamTest(seedService, {
    chainId: chain.id,
    title: phase === 'w2' ? 'W2 publication' : phase === 'w3' ? 'W3 publication' : 'W unknown phase',
    assignee: 'w',
    mode: 'kb',
    ...(parent ? { parents: [parent.id] } : {}),
  }, 'v');
  await seedService.claimTask(task.id, 'system');

  // T16 chain admission is not part of this fixture. Seed only the persisted contract-version marker;
  // no accepted review, source artifact, publication checkpoint, or expected pass is present.
  const events = seedService.snapshotSync().events.map((event) => {
    if (event.kind !== 'chain/created') return event;
    const payload = event.payload as Record<string, unknown>;
    const { executionContractVersion: _ignored, ...legacyPayload } = payload;
    return { ...event, payload: version === 2 ? { ...legacyPayload, executionContractVersion: 2 } : legacyPayload };
  });
  const kanban = new KanbanService(new FixtureSnapshotStore(events));

  const guards: ToolGuard[] = [];
  const toolsService = {
    guard(guard: ToolGuard) {
      guards.push(guard);
      return () => {
        const index = guards.indexOf(guard);
        if (index >= 0) guards.splice(index, 1);
      };
    },
  };
  const effects: Array<() => unknown> = [];
  const ctx = {
    root: undefined as unknown,
    get: (_name: string) => undefined,
    effect(run: () => () => unknown) {
      const cleanup = run();
      effects.push(cleanup);
      return cleanup;
    },
  } as unknown as Context & { root: Context };
  (ctx as unknown as { root: Context }).root = ctx;
  const publication = {
    publishForTask: async (
      taskId: string,
      content: string,
      writer: {
        baseUrl?: string;
        write(pagePath: string, text: string): Promise<{ path: string }>;
        read(pagePath: string): Promise<{ path: string; rawMd: string }>;
      },
    ) => {
      const pagePath = mode === 'local'
        ? `wiki/sources/${chain.id}/${taskId}_${'a'.repeat(64)}.md`
        : `projects/${buildRepoSlug(dir)}/${chain.id}/${taskId}_${'a'.repeat(64)}.md`;
      await writer.write(pagePath, content);
      await writer.read(pagePath);
      return {
        pagePath,
        kbUrl: mode === 'local' ? '' : `https://kb.invalid/#/page/${pagePath}`,
        publication: {
          taskId,
          phase: phase === 'w3' ? 'w3' : 'w2',
          sourceRefs: [],
          pagePath,
          contentDigest: 'a'.repeat(64),
          result: { path: pagePath, sha256: 'a'.repeat(64), mediaType: 'text/markdown', complete: true },
        },
        replayed: false,
      };
    },
  };
  (ctx as unknown as { get: (name: string) => unknown }).get = (name) => name === 'tools'
    ? toolsService
    : name === 'kanban' && options.publicationPort
      ? { contractPublicationService: () => publication }
      : undefined;

  const configProvider = {
    mode,
    getEffective: () => ({ wikiVault: { pagePrefix: 'projects/', baseUrl: 'https://kb.invalid' } }),
  } as unknown as ConfigProvider;
  registerGlobalRoleGuards(ctx, configProvider, kanban);

  const definitions = new Map<string, ToolDefinition>();
  const roleTools = {
    register(definition: unknown) {
      const tool = definition as ToolDefinition;
      definitions.set(tool.name, tool);
      return () => { definitions.delete(tool.name); };
    },
    get(name: string) { return definitions.get(name); },
  };
  const agentCtx = {
    tools: roleTools,
    get: (name: string) => name === 'kanban' && options.publicationPort
      ? { contractPublicationService: () => publication }
      : undefined,
  };

  const remote = { writes: 0, reads: 0 };
  const wiki = {
    baseUrl: 'https://kb.invalid',
    async search() { return []; },
    async read(pagePath: string) { remote.reads += 1; return { path: pagePath, content: 'readable' }; },
    async write(pagePath: string, content: string) { remote.writes += 1; return { path: pagePath, content }; },
  };
  await installRoleTools(agentCtx as never, 'w', {
    kanban,
    wiki: wiki as never,
    taskId: task.id,
    kbMode: mode,
    getPagePrefix: () => 'projects/',
  });

  const agent = {
    id: `kbn-${task.id}`,
    session: {
      header: { id: `kbn-${task.id}`, cwd: dir, agentPreset: 'kanban-w' },
    },
  };
  markRoleComposition(agent, { role: 'w', taskId: task.id });

  const runUnderRegisteredGuards = async <T>(
    name: string,
    args: unknown,
    callback: () => T | Promise<T>,
  ): Promise<T> => {
    const execution: ToolExecution = { name, arguments: args, agent };
    const denial = guards.map((guard) => guard(execution)).find((reason) => reason !== undefined);
    if (denial) throw new Error(denial);
    return await callback();
  };

  const invokeWTool = async (name: string, args: unknown): Promise<unknown> => {
    const tool = definitions.get(name);
    if (!tool) throw new Error(`W tool is not registered: ${name}`);
    return runUnderRegisteredGuards(name, args, () => tool.execute(args as never, { agent } as never));
  };

  const snapshotEvents = kanban.snapshotSync().events;
  const root = join(dir, 'storages', 'kanban', 'wiki');
  const dispose = async (): Promise<void> => {
    for (const cleanup of effects.splice(0).reverse()) await cleanup();
    if (previousDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousDshHome;
    rmSync(dir, { recursive: true, force: true });
  };

  return {
    mode,
    version,
    phase,
    dir,
    root,
    chain,
    task: task as Task,
    kanban,
    guards,
    definitions,
    agent,
    remote,
    snapshotEvents,
    publication,
    repoSlug: buildRepoSlug(dir),
    runUnderRegisteredGuards,
    invokeWTool,
    dispose,
  };
}
