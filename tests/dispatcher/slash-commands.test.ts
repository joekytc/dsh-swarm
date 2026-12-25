import { describe, expect, it } from 'vitest';
import {
  SWARM_COMMAND_IDS,
  SWARM_SLASH_COMMANDS,
  registerSwarmSlashCommands,
  swarmRouteMessage,
  swarmSlashHintRows,
} from '../../src/dispatcher/slash-commands.js';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import { activateMainSessionAgent, isMainSessionActivated } from '../../src/tools/main-session-activation.js';

function fakeCommands() {
  const registered = new Map<string, { definitionId?: string; name: string; handler: (inv: unknown) => unknown }>();
  const service = {
    register(definition: { name: string; definitionId?: string; handler: (inv: unknown) => unknown }) {
      registered.set(definition.name, definition);
      return () => { registered.delete(definition.name); };
    },
    find(_agent: unknown, name: string) { return registered.get(name); },
  };
  return {
    registered,
    ctx: { get: (name: string) => name === 'commands' ? service : undefined },
  };
}

describe('swarm slash commands', () => {
  it('maps colon-free command names to the configured prefix routes', () => {
    expect(swarmRouteMessage('plan', '实现撤回', DEFAULT_PREFIX_ROUTES)).toBe('/plan: 实现撤回');
    expect(swarmRouteMessage('openspec', 'ref-1', DEFAULT_PREFIX_ROUTES)).toBe('/openspec: ref-1');
    expect(swarmRouteMessage('learning', '', DEFAULT_PREFIX_ROUTES)).toBe('/learning');
    expect(swarmRouteMessage('sms', 'blocked ch_1', DEFAULT_PREFIX_ROUTES)).toBe('/sms blocked ch_1');
  });

  it('registers host-valid command names and steers the equivalent prefix message', async () => {
    const { ctx, registered } = fakeCommands();
    const steered: unknown[] = [];
    const agent = { session: { header: { id: 'session_top', agentPreset: 'standard' } }, steer: (message: unknown) => steered.push(message) };
    const dispose = registerSwarmSlashCommands(ctx as never, () => DEFAULT_PREFIX_ROUTES);
    for (const spec of SWARM_SLASH_COMMANDS) {
      expect(spec.name).toMatch(/^[a-z][a-z0-9_-]*$/);
      expect(registered.get(spec.name)?.definitionId).toBe(SWARM_COMMAND_IDS[spec.kind]);
    }
    const plan = registered.get('swarm-plan')!;
    await expect(plan.handler({ commandId: 'c1', agent, rawInput: ' 做需求 ' })).resolves.toMatchObject({ kind: 'success' });
    expect(steered).toHaveLength(1);
    expect((steered[0] as { content: Array<{ text: string }> }).content[0]!.text).toBe('/plan: 做需求');
    expect(isMainSessionActivated(agent)).toBe(true);
    dispose();
    expect(registered.size).toBe(0);
  });

  it('fails with an actionable error when the session cannot accept a message', async () => {
    const { ctx, registered } = fakeCommands();
    registerSwarmSlashCommands(ctx as never, () => DEFAULT_PREFIX_ROUTES);
    const outcome = await registered.get('swarm-plan')!.handler({
      commandId: 'c1',
      agent: { session: { header: { id: 'session_top', agentPreset: 'standard' } } },
      rawInput: '',
    }) as { kind: string; text: string };
    expect(outcome.kind).toBe('error');
    expect(outcome.text).toContain('无法把指令送入当前会话');
  });

  it('exposes hint rows that show the equivalent prefix for the / menu', () => {
    const rows = swarmSlashHintRows(DEFAULT_PREFIX_ROUTES);
    expect(rows.map(row => row.name)).toEqual(['swarm-plan', 'swarm-openspec', 'swarm-learning', 'swarm-sms']);
    expect(rows[0]).toMatchObject({ equivalent: '/plan:' });
  });

  it('activation is scoped to the exact agent object', () => {
    const first = { session: { header: { id: 'session_a', agentPreset: 'standard' } } };
    const second = { session: { header: { id: 'session_b', agentPreset: 'standard' } } };
    expect(isMainSessionActivated(first)).toBe(false);
    activateMainSessionAgent(first);
    expect(isMainSessionActivated(first)).toBe(true);
    expect(isMainSessionActivated(second)).toBe(false);
  });

  it('refuses role-card and subagent sessions (no main-session authority escalation)', async () => {
    const { ctx, registered } = fakeCommands();
    registerSwarmSlashCommands(ctx as never, () => DEFAULT_PREFIX_ROUTES);
    const handler = registered.get('swarm-plan')!.handler;
    for (const agent of [
      { session: { header: { id: 'kbn-t_1', agentPreset: 'kanban-d' } } },
      { session: { header: { id: 's1', agentPreset: 'standard', origin: 'subagent' } } },
      { session: { header: { id: 's2', agentPreset: 'standard', delegationDepth: 1 } } },
      { session: { header: { id: 's3', agentPreset: 'kanban-p' } } },
    ]) {
      const outcome = await handler({ commandId: 'c1', agent, rawInput: 'x' }) as { kind: string; text: string };
      expect(outcome.kind, JSON.stringify(agent)).toBe('error');
      expect(outcome.text).toContain('只能在顶层会话使用');
      expect(isMainSessionActivated(agent)).toBe(false);
    }
  });
});

describe("/swarm-sms direct delivery", () => {
  it("delivers the latest completed chain report without steering the model", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { FileEventStore } = await import("../../src/domain/event-store.js");
    const { v2FixtureService } = await import("../helpers/v2-chain-fixture.js");
    const dir = mkdtempSync(join(tmpdir(), "swarm-sms-"));
    try {
      const store = new FileEventStore(dir);
      const svc = v2FixtureService(store);
      const chain = await svc.createChain({ title: "【需求】完成链", ownerSessionId: "s" }, "human");
      const card = await svc.createSpecCard(chain.id, { problem: "p", solution: "s", user_stories: ["u"], impl_decisions: [], testing: "t", out_of_scope: "o" }, "human");
      await svc.approveSpecCard(card.id, "human");
      const d = await svc.createTask({ chainId: chain.id, title: "d 实施", assignee: "d", mode: "execute" }, "v");
      await svc.claimTask(d.id, "system");
      await store.append({ chainId: chain.id, taskId: d.id, kind: "task/completed", author: "system", at: Date.now(), payload: { summary: "i", metadata: { changed_files: ["a.ts"], commit_hash: "h", push: true, tdd: { test_files: ["t.ts"], test_first: true } }, completedAt: Date.now() } } as never);
      await svc.snapshot();
      const w3 = await svc.createTask({ chainId: chain.id, title: "w3 沉淀", assignee: "w", mode: "kb", parents: [d.id] }, "v");
      await svc.claimTask(w3.id, "system");
      const refs = [{ id: "publication-source", revision: 1, digest: "a".repeat(64) }];
      const result = { path: "pages/p.md", sha256: "c".repeat(64), mediaType: "text/markdown", complete: true as const };
      const base = { requestId: "publication-" + w3.id, taskId: w3.id, phase: "w3" as const, sourceRefs: refs, pagePath: "p.md", contentDigest: "b".repeat(64) };
      const seed = (kind: string, publication: Record<string, unknown>) => ({ chainId: chain.id, taskId: w3.id, kind, payload: { chainId: chain.id, publication }, author: "system", at: Date.now() });
      await store.appendBatch([
        seed("contract/publication-checkpoint", { ...base, step: "requested", result: null }),
        seed("contract/publication-checkpoint", { ...base, step: "written", result }),
        seed("contract/publication-checkpoint", { ...base, step: "verified", result }),
        seed("contract/publication-recorded", { taskId: w3.id, phase: "w3", sourceRefs: refs, pagePath: "p.md", contentDigest: "b".repeat(64), result }),
      ] as never);
      await svc.snapshot();
      await svc.completeTask(w3.id, { summary: "s", metadata: { kb_url: "http://kb/#/page/p.md", page_path: "p.md" }, completedAt: Date.now() }, "w", { boundTaskId: w3.id });

      const calls: Array<{ botId: string; targetId: string; text: string }> = [];
      const im = {
        async send(botId: string, targetId: string, text: string) { calls.push({ botId, targetId, text }); return { sent: true }; },
        async listBots() { return [{ botId: "wecom_a", channel: "wecom" }]; },
        async listTargets() { return [{ targetId: "tgt_g", kind: "group", route: {} }]; },
      };
      const steered: unknown[] = [];
      const agent = { session: { header: { id: "session_top", agentPreset: "standard" } }, steer: (m: unknown) => steered.push(m) };
      const commands = new Map<string, { handler: (inv: unknown) => Promise<{ kind: string; text?: string }> }>();
      const ctx = {
        get(name: string) {
          if (name === "commands") return { register: (d: { name: string; handler: never }) => { commands.set(d.name, d); return () => commands.delete(d.name); } };
          if (name === "kanban") return { service: svc };
          if (name === "dshIm") return im;
          return undefined;
        },
      };
      const configProvider = { getEffective: () => ({ storageDir: dir, wikiVault: { baseUrl: "http://mock", pagePrefix: "projects/" }, prefixRoutes: { ...DEFAULT_PREFIX_ROUTES }, imDelivery: { enabled: false, botId: "", targetId: "" } }) };
      registerSwarmSlashCommands(ctx as never, () => DEFAULT_PREFIX_ROUTES, { configProvider: configProvider as never, service: svc });
      const outcome = await commands.get("swarm-sms")!.handler({ commandId: "c1", agent, rawInput: "" });
      expect(outcome.kind).toBe("success");
      expect(outcome.text).toContain("完成汇报已投递群聊");
      expect(calls).toHaveLength(1);
      expect(calls[0]!.text).toContain("【DSH 需求完成】");
      expect(steered).toHaveLength(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("hands free-form intent to the model and keeps the -s target kind", async () => {
    const { ctx, registered } = fakeCommands();
    const steered: unknown[] = [];
    const agent = { session: { header: { id: "session_top", agentPreset: "standard" } }, steer: (m: unknown) => steered.push(m) };
    const service = { snapshot: async () => ({ chains: new Map(), tasks: new Map(), events: [] }) };
    registerSwarmSlashCommands(ctx as never, () => DEFAULT_PREFIX_ROUTES, { configProvider: { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES }, imDelivery: {} }) } as never, service: service as never });
    const outcome = await registered.get("swarm-sms")!.handler({ commandId: "c1", agent, rawInput: "总结一下进度 -s" });
    expect(outcome.kind).toBe("success");
    expect((steered[0] as { content: Array<{ text: string }> }).content[0]!.text).toBe("/sms 总结一下进度 -s");
  });
});
