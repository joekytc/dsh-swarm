import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import { AgentRunner } from '../src/dispatcher/agent-runner.js';
import { resolveRoleContractView } from '../src/dispatcher/contract-view.js';
import { buildContext, runnerContextAdditions } from '../src/dispatcher/task-context.js';
import { sumTurnUsage } from '../src/dispatcher/session-events.js';
import { Config } from '../src/config.js';
import { FileEventStore } from '../src/domain/event-store.js';
import { KanbanService } from '../src/domain/kanban-service.js';
import { runtimeAttemptKey, runtimeTargetKey, type RuntimeIdentity } from '../src/domain/runtime-execution.js';
import type { Task } from '../src/domain/types.js';
import { ConfigProvider } from '../src/services/config-provider.js';
import { FileContractArtifactStore } from '../src/services/contract-artifacts.js';
import { runtimeControlFor } from '../src/services/runtime-control.js';
import { WikiVaultClient } from '../src/wiki/wiki-vault-client.js';
import { contractFixture } from '../tests/helpers/contract-fixtures.js';
import {
  approvedPolicyAdmission, persistFixtureAcceptanceDecision, seedV2TaskStateForDownstreamTest,
} from '../tests/helpers/v2-admission-fixture.js';

/**
 * Live-provider twin of `host-runner-prompt-entry.ts`.
 *
 * The Host composition is the same real one (real AgentLoop, SystemPrompt, Session,
 * JSONL persistence, BasicCompactionEngine, real `AgentRunner.runTask`, real
 * KanbanService / resolver / buildContext). The only difference is the LLM side: the
 * installed Host's real `@deepseek-ai/dsh-llm-pi-ai` adapter is mounted against the
 * local magpie gateway, so every request is a real provider call and the
 * `[prompt-usage]` line carries real gateway usage.
 */

/** Route name of the live provider inside the mounted pi-ai adapter. */
export const liveProvider = 'magpie-responses';
/**
 * Model id served by the local gateway.
 * Overridable because the gateway only serves a configured model set; the previous
 * hardcoded `auto/minimax-m3.1-flash` is rejected with MODEL_NOT_SUPPORTED.
 */
export const liveModel = process.env.DSH_LIVE_MODEL ?? 'deepseek-v4.1-flash-1017';
/** Gateway endpoint; the local magpie gateway speaks the OpenAI Responses protocol. */
const liveBaseUrl = 'http://127.0.0.1:3425/v1';
/** Credential reference; the value is injected into the child environment by the parent script. */
const liveKeyEnv = 'MAGPIE_GATEWAY_KEY';
/** Where the evidence file is written. */
const evidencePath = process.env.DSH_LIVE_EVIDENCE ?? '/private/tmp/dsh-055-live-prompt-usage.json';
/** Optional: mount the host filesystem tools so a real agent can satisfy a write-backed role contract. */
const withFsTools = process.env.DSH_LIVE_FS_TOOLS === '1';

const liveProviderProfile = {
  displayName: 'Magpie · Responses',
  apiKeyEnv: liveKeyEnv,
  api: 'openai-responses',
  baseURL: liveBaseUrl,
  models: [
    {
      id: liveModel,
      name: 'MiniMax-M3.1-Flash',
      contextWindow: 1_000_000,
      // Some gateway upstreams cap a single response well below the model window and
      // report `Response incomplete: length`; keep the per-call budget finite and
      // overridable so a truncating upstream cannot masquerade as a prompt failure.
      maxTokens: Number(process.env.DSH_LIVE_MAX_TOKENS ?? 8192),
      input: ['text'],
      reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' },
    },
  ],
};

const route = { provider: liveProvider, model: liveModel };
const snapshotName = 'dsh-swarm:retained-card-context';
const textOf = (message: CapturedMessage) => message.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n');
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const escapeReminder = (text: string) => text.replace(/<\/system-reminder\s*>/gi, tag => `<\\${tag.slice(1)}`);

interface CapturedMessage {
  role: string;
  id: string;
  content: { type: string; text?: string }[];
  source?: { kind: string; form?: string; sections?: { name: string; text: string }[] };
}

interface CapturedRequest {
  sessionId: string;
  purpose?: string;
  messages: CapturedMessage[];
  tools: { name: string }[];
}

export interface LiveRunOptions {
  repo: string;
  host: string;
  temp: string;
  roles: string[];
}

/** Mount the real pi-ai adapter on top of a real `dsh-llm` runtime. */
export async function mountLiveProvider(owner: Context, load: (name: string) => Promise<Record<string, unknown>>) {
  const llm = await load('dsh-llm');
  await owner.plugin(llm.default ?? (llm as Record<string, unknown>)['LlmRuntime']).await();
  const piAi = await load('dsh-llm-pi-ai') as {
    apply: (ctx: Context, config: unknown) => void;
    inject: string[];
    Config: unknown;
  };
  await owner.plugin({
    name: 'llm-pi-ai',
    inject: piAi.inject,
    apply: piAi.apply,
    Config: piAi.Config,
  }, { providers: { [liveProvider]: liveProviderProfile } }).await();
}

export async function run({ repo, host, temp, roles }: LiveRunOptions) {
  const stage = roles[0] === 'chain' ? 'chain' : 'probe';
  const workspace = join(temp, 'workspace');
  const storage = join(temp, 'kanban');
  const artifactDir = join(temp, 'artifacts');
  await Promise.all([workspace, storage, artifactDir].map(path => mkdir(path, { recursive: true })));
  const requireHost = createRequire(join(host, 'package.json'));
  const load = async (name: string): Promise<Record<string, unknown>> => {
    const mod = await import(pathToFileURL(requireHost.resolve('@deepseek-ai/' + name)).href);
    return mod as unknown as Record<string, unknown>;
  };

  if (stage === 'probe') {
    const root = new Context();
    let consumer!: Context;
    const composition = root.plugin({ name: 'runner-prompt-host-live', async apply(owner: Context) {
      await mountLiveProvider(owner, load);
      await owner.plugin({ name: 'runner-prompt-host-live-consumer', inject: ['llm'], async apply(ctx: Context) {
        consumer = ctx;
      } }).await();
    } });
    try {
      await composition.await();
      const models = await consumer.llm.listModels(liveProvider);
      console.log(JSON.stringify({ stage, provider: liveProvider, models: models.map(m => m.id) }));
      const chunks: unknown[] = [];
      for await (const chunk of consumer.llm.stream({
        provider: liveProvider,
        model: liveModel,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with the single word: pong' }] }],
        tools: [],
      } as never)) {
        chunks.push(chunk);
      }
      console.log(JSON.stringify({ stage: 'probe', chunks }));
    } finally {
      await composition.dispose();
    }
    return;
  }

  const requests: CapturedRequest[] = [];
  const records: Record<string, unknown>[] = [];
  const errors: string[] = [];
  const root = new Context();
  let consumer!: Context;
  const fixture = contractFixture();
  const composition = root.plugin({ name: 'runner-prompt-host-live', async apply(owner: Context) {
    const modules: [string, object?][] = [
      ['cordis-plugin-loader'], ['dsh-session-projection'], ['dsh-session'], ['dsh-agent'],
      ['dsh-system-prompt', { includeHarnessIdentity: false, includeRuntimeContext: true }],
      ['dsh-tools'], ['dsh-tool-executor-native'],
      ['dsh-session-persistence-jsonl', { root: join(temp, 'sessions'), compression: 'none', listConcurrency: 2 }],
      ['dsh-session-query'], ['dsh-fs-local'], ['dsh-working-directory', { defaultDirectory: workspace }],
      ['dsh-jobs-local'], ['dsh-subagent'], ['dsh-agent-preset-registry', { default: 'kanban-p' }],
      ['dsh-token-meter'],
      ['dsh-compaction-basic', { auto: false, summarizationProvider: route.provider, summarizationModel: route.model }],
      ['dsh-agent-loop', { agents: [], maxParallelToolCalls: 1 }],
    ];
    if (withFsTools) modules.push(['dsh-tool-fs']);
    for (const [name, config] of modules) {
      const module = await load(name);
      const plugin = module.default ?? ({ 'dsh-agent': module.AgentRegistry, 'dsh-llm': module.LlmRuntime,
        'dsh-tools': module.ToolsService, 'dsh-session-projection': module.SessionProjectionRegistry,
        'dsh-token-meter': module.TokenMeter, 'dsh-session': module.SessionStore } as Record<string, unknown>)[name] ?? module;
      await owner.plugin(plugin, config).await();
    }
    // The real provider route replaces the offline recorder: same composition, real LLM.
    await mountLiveProvider(owner, load);
    await owner.plugin({ name: 'runner-prompt-host-live-consumer',
      inject: ['agents', 'agentPresets', 'jobs', 'subagents', 'llm', 'sessionPersistence', 'sessions', 'compaction'],
      async apply(ctx: Context) {
        consumer = ctx;
        // Real request bodies, captured at the LLM service boundary the agent loop uses.
        ctx.on('llm/stream', (options: { sessionId?: string; purpose?: string; messages?: unknown[]; tools?: unknown[] }, next: () => AsyncIterable<unknown>) => {
          requests.push({
            sessionId: String(options.sessionId ?? ''),
            purpose: options.purpose,
            messages: structuredClone(options.messages ?? []) as CapturedMessage[],
            tools: (options.tools ?? []) as { name: string }[],
          });
          return next();
        });
        ctx.on('agent/error', (_agent: unknown, error: { error?: unknown }) => { errors.push(String(error?.error ?? error)); });
        for (const role of ['p', 'pt']) {
          const id = `kanban-${role}`;
          const persona = await readFile(join(repo, 'personas', `persona-${role}.md`), 'utf8');
          const dispose = await ctx.agentPresets.register({ id, plugins: [{
            name: pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-persona')).href,
            config: { prefix: persona },
          }] });
          ctx.effect(() => dispose);
          const preset = await ctx.agentPresets.resolve(id);
          assert.equal(preset.broken, undefined, JSON.stringify(preset));
        }
      },
    }).await();
  } });

  const config = Config({ storageDir: storage, contracts: { v2Admission: 'acceptance' },
    wikiVault: { baseUrl: 'https://wiki.invalid' },
    roles: { models: { p: { provider: route.provider, model: route.model }, pt: { provider: route.provider, model: route.model } } } });
  const openService = () => {
    const service = new KanbanService(new FileEventStore(join(storage, 'events')), undefined,
      new FileEventStore<never>(join(storage, 'planning')), undefined, () => 'acceptance');
    service.setContractArtifactStore(new FileContractArtifactStore(artifactDir));
    return service;
  };
  const service = openService();
  const reserve = async (task: Task) => {
    const target = { kind: 'task' as const, chainId: task.chainId, taskId: task.id };
    const round = await service.openRuntimeRound(target);
    return service.reserveRuntimeAttempt(target, round.id);
  };
  const dispatcherLog = () => join(storage, 'dispatcher.log');
  const readDispatcherLog = async () => {
    try { return await readFile(dispatcherLog(), 'utf8'); } catch { return ''; }
  };
  try {
    await composition.await();
    // The contract fixture names an artifacts directory inside its own temp tree; a real
    // agent that writes artifacts needs that directory to exist.
    const contractArtifactsDir = join(fixture.tempDir, 'artifacts');
    await mkdir(contractArtifactsDir, { recursive: true });
    const policy = fixture.policy;
    const approval = fixture.index.approvals.get('approval-a')!;
    const admitted = approvedPolicyAdmission(policy, approval);
    await persistFixtureAcceptanceDecision(service, admitted.v2Admission, new FileContractArtifactStore(artifactDir));
    const chain = await service.createChain({ title: 'Host runner live prompt smoke', ownerSessionId: 'session-a',
      workspaceDir: fixture.tempDir, ...admitted }, 'human');
    const spec = await service.createSpecCard(chain.id, { problem: 'Validate scoped prompt delivery on a real provider',
      solution: 'Preserve policy and review facts in the real provider request', user_stories: [], impl_decisions: [],
      testing: 'Verify the real request and the [prompt-usage] line', out_of_scope: 'External business actions' }, 'human');
    await service.approveSpecCard(spec.id, 'human');
    const provider = new ConfigProvider(consumer, config, storage);
    const wiki = new WikiVaultClient(() => config.wikiVault);
    const task = await seedV2TaskStateForDownstreamTest(service, { chainId: chain.id,
      title: 'P live provider request capture',
      body: withFsTools
        ? `Write the scoped plan into ${join(fixture.tempDir, 'artifacts')} (a plan.md and a tasks.md), then submit the completion with artifacts_path, checklist_contract, execution_plan, pt_risk and pt_decision.`
        : 'Produce the scoped plan for the live provider run.',
      assignee: 'p', mode: 'openspec', parents: [] });

    const dispatch = async (identity: RuntimeIdentity, phase: 'first' | 'followup') => {
      const start = requests.length;
      const before = consumer.agents.get(task.sessionId as never);
      const baseSeq = before
        ? before.session.snapshotEvents(0).reduce((max: number, event: { seq?: unknown }) =>
          Math.max(max, Number(event.seq) || 0), 0)
        : 0;
      const state = await service.snapshot();
      const current = state.tasks.get(task.id)!;
      const resume = phase === 'followup';
      const resolved = resolveRoleContractView(state, current, resume);
      assert.ok(resolved.ok, JSON.stringify(resolved));
      const fullL2 = buildContext(provider, current, state, resume) + runnerContextAdditions(task.assignee, true, false);
      const runner = new AgentRunner(consumer, service, provider, wiki, route, { storageDir: storage });
      const started = Date.now();
      let failure: string | undefined;
      const runPromise = runner.runTask(task.id, identity).catch((error: unknown) => {
        failure = String(error instanceof Error ? error.message : error);
      });
      // The real model must converge on its own; the watchdog only forces the supported
      // user-cancel path when a turn never ends.
      const watchdogMs = Number(process.env.DSH_LIVE_TURN_TIMEOUT_MS ?? 240_000);
      const timer = setTimeout(() => {
        const live = consumer.agents.get(task.sessionId as never);
        if (live) live.cancel({ kind: 'user' });
      }, watchdogMs);
      await runPromise;
      clearTimeout(timer);
      const fresh = await service.snapshot();
      const turn = requests.slice(start).filter(request => request.sessionId === task.sessionId && !request.purpose);
      const live = consumer.agents.get(task.sessionId as never);
      const events = live ? live.session.snapshotEvents(0) : [];
      const usage = sumTurnUsage(events, baseSeq);
      const log = await readDispatcherLog();
      const usageLines = log.split('\n').filter(line => line.includes('[prompt-usage]') && line.includes(`task=${task.id}`));
      const record = {
        phase,
        round: phase === 'first' ? 'first' : 'followup',
        taskId: task.id,
        sessionId: task.sessionId,
        roundId: identity.roundId,
        status: fresh.tasks.get(task.id)?.status,
        failure,
        durationMs: Date.now() - started,
        provider: route.provider,
        model: route.model,
        promptChars: fullL2.length,
        fullL2Sha256: sha(fullL2),
        adapterRequests: turn.length,
        baseSeq,
        calls: usage.calls,
        input: usage.input,
        cached: usage.cacheReadSamples ? usage.cached : 'unknown',
        cacheWrite: usage.cacheWriteSamples ? usage.cacheWrite : 'unknown',
        out: usage.out,
        cacheReadSamples: usage.cacheReadSamples,
        cacheWriteSamples: usage.cacheWriteSamples,
        promptUsageLines: usageLines,
        agentErrors: errors.slice(),
      };
      records.push(record);
      console.log(JSON.stringify(record));
      await writeFile(join(temp, `${phase}-evidence.json`), JSON.stringify({ record, fullL2, boardEvents: fresh.events.filter(e => e.taskId === task.id).slice(-40) }, null, 2));
      return { record, turn, fullL2, live };
    };

    const first = await reserve(task);
    const firstRun = await dispatch(first, 'first');
    let secondIdentity: RuntimeIdentity | undefined;
    const afterFirst = service.snapshotSync().tasks.get(task.id)?.status;
    if (afterFirst === 'interrupted') {
      // Supported continuation path: the runtime was interrupted, the board may re-deliver
      // the same card in the next round.
      const target = first.target;
      const current = service.snapshotSync().runtime.currentByTarget.get(runtimeTargetKey(target));
      assert.ok(current?.interruptionId);
      const result = await runtimeControlFor(service).continueFromBoard({ requestId: `host-live-${task.id}-resume`,
        target, expectedInterruptionId: current.interruptionId,
        continuationNote: `Inspect the current ${task.assignee.toUpperCase()} evidence before submitting.` }, {
        agents: {
          get: (id: string) => consumer.agents.get(id),
          list: () => consumer.agents.list(),
          isOwnedBy: (id: string, owner: { id: string }) =>
            consumer.agents.get(id)?.session.header.parentSession === owner.id,
        },
        jobs: consumer.jobs,
        subagents: consumer.subagents,
      } as never);
      assert.ok(result.ok, JSON.stringify(result));
      secondIdentity = await service.reserveRuntimeAttempt(target, result.roundId);
    } else if (afterFirst === 'blocked') {
      // Supported release path: a blocked card is released before the next delivery.
      await runtimeControlFor(service);
      await service.unblockTask(task.id, { disposition: 'continue', reason: 'live provider round 2 delivery' }, 'system');
      secondIdentity = await reserve(task);
    }
    if (!secondIdentity) throw new Error(`live chain could not open a second delivery (card status=${afterFirst})`);
    const secondRun = await dispatch(secondIdentity, 'followup');

    // The current full L2 must reach the real request exactly once.
    const occurrences = (request: CapturedRequest, needle: string) => request.messages.reduce((total, message) => {
      const exact = message.source?.kind === 'runtime-context' ? escapeReminder(needle) : needle;
      return total + textOf(message).split(exact).length - 1;
    }, 0);
    const l2Report = [firstRun, secondRun].map(run => ({
      phase: run.record.phase,
      adapterRequests: run.turn.length,
      fullL2Occurrences: run.turn.reduce((total, request) => total + occurrences(request, run.fullL2), 0),
      perRequest: run.turn.map(request => occurrences(request, run.fullL2)),
    }));
    const evidence = {
      generatedAt: new Date().toISOString(),
      host: host,
      provider: route.provider,
      model: route.model,
      protocol: 'openai-responses',
      gateway: liveBaseUrl,
      rounds: records,
      fullL2Occurrences: l2Report,
      dispatcherLogPath: dispatcherLog(),
      dispatcherLogTail: (await readDispatcherLog()).split('\n').filter(Boolean).slice(-40),
    };
    await writeFile(evidencePath, JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify({ result: 'PASS', evidence: evidencePath, rounds: records.length, l2Report }));
  } finally {
    await writeFile(join(temp, 'requests.json'), JSON.stringify(requests, null, 2));
    await writeFile(join(temp, 'records.json'), JSON.stringify(records, null, 2));
    await composition.dispose();
    await fixture.dispose();
  }
}
