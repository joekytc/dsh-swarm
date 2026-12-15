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

const route = { provider: 'recording', model: 'offline' };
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

export async function run({ repo, host, temp, roles }: { repo: string; host: string; temp: string; roles: string[] }) {
  const workspace = join(temp, 'workspace');
  const storage = join(temp, 'kanban');
  const artifactDir = join(temp, 'artifacts');
  await Promise.all([workspace, storage, artifactDir].map(path => mkdir(path, { recursive: true })));
  const requireHost = createRequire(join(host, 'package.json'));
  const load = (name: string) => import(pathToFileURL(requireHost.resolve('@deepseek-ai/' + name)).href);
  const { LlmAdapter } = await load('dsh-llm');
  const requestedRoles = roles.length ? roles : ['p', 'pt'];
  assert.ok(requestedRoles.every(role => role === 'p' || role === 'pt'), 'supported roles: p, pt');
  const requests: CapturedRequest[] = [];
  const records: Record<string, unknown>[] = [];
  const errors: string[] = [];
  const rejectOnFirstRequest = new Set<string>();
  class RecordingAdapter extends LlmAdapter {
    async resolveModel(provider: string, model: string) {
      assert.deepEqual({ provider, model }, route);
      return { provider, id: model, name: model, context: { contextWindow: 100_000 } };
    }
    async listModels(provider: string) {
      return [await this.resolveModel(provider, route.model)];
    }
    async *stream(options: CapturedRequest) {
      const { sessionId, purpose, messages, tools } = options;
      requests.push(structuredClone({ sessionId, purpose, messages, tools: tools ?? [] }));
      if (!purpose && rejectOnFirstRequest.delete(sessionId)) {
        const id = 'missing-delivery-fixture';
        const name = 'kanban_complete';
        const args = JSON.stringify({ taskId: sessionId.slice(4), summary: 'Smoke fixture: missing delivery fields', metadata: {} });
        yield { type: 'block-start', index: 0, blockType: 'tool-call' };
        yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args };
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        return;
      }
      const text = purpose ? 'Offline summary omits the card facts.' : 'Offline recorder stopped after the request.';
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  const root = new Context();
  let consumer!: Context;
  const fixture = contractFixture();
  const composition = root.plugin({ name: 'runner-prompt-host-smoke', async apply(owner: Context) {
    const modules: [string, object?][] = [
      ['cordis-plugin-loader'], ['dsh-session-projection'], ['dsh-session'], ['dsh-agent'],
      ['dsh-system-prompt', { includeHarnessIdentity: false, includeRuntimeContext: true }],
      ['dsh-llm'], ['dsh-tools'], ['dsh-tool-executor-native'],
      ['dsh-session-persistence-jsonl', { root: join(temp, 'sessions'), compression: 'none', listConcurrency: 2 }],
      ['dsh-session-query'], ['dsh-fs-local'], ['dsh-working-directory', { defaultDirectory: workspace }],
      ['dsh-jobs-local'], ['dsh-subagent'], ['dsh-agent-preset-registry', { default: 'kanban-p' }],
      ['dsh-token-meter'],
      ['dsh-compaction-basic', { auto: false, summarizationProvider: route.provider, summarizationModel: route.model }],
      ['dsh-agent-loop', { agents: [], maxParallelToolCalls: 1 }],
    ];
    for (const [name, config] of modules) {
      const module = await load(name);
      const plugin = module.default ?? ({ 'dsh-agent': module.AgentRegistry, 'dsh-llm': module.LlmRuntime,
        'dsh-tools': module.ToolsService, 'dsh-session-projection': module.SessionProjectionRegistry,
        'dsh-token-meter': module.TokenMeter, 'dsh-session': module.SessionStore } as Record<string, unknown>)[name] ?? module;
      await owner.plugin(plugin, config).await();
    }
    await owner.plugin({ name: 'runner-prompt-host-consumer',
      inject: ['agents', 'agentPresets', 'jobs', 'subagents', 'llm', 'sessionPersistence', 'sessions', 'compaction'],
      async apply(ctx: Context) {
        consumer = ctx;
        ctx.llm.registerAdapter(['recording'], new RecordingAdapter());
        ctx.on('agent/error', (_agent, error) => { errors.push(String(error.error ?? error)); });
        for (const role of ['p', 'pt']) {
          const id = `kanban-${role}`;
          const persona = await readFile(join(repo, 'personas', `persona-${role}.md`), 'utf8');
          // Actual Host preset registration and mount with the repository persona.
          // Extra preset rows that supply operational tools are outside this request smoke.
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
    wikiVault: { baseUrl: 'https://wiki.invalid' } });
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
  try {
    await composition.await();
    const policy = fixture.policy;
    // The policy fixture owns its isolated repository directory. Use it also as the task session cwd.
    const approval = fixture.index.approvals.get('approval-a')!;
    const admitted = approvedPolicyAdmission(policy, approval);
    await persistFixtureAcceptanceDecision(service, admitted.v2Admission, new FileContractArtifactStore(artifactDir));
    const chain = await service.createChain({ title: 'Host runner prompt smoke', ownerSessionId: 'session-a',
      workspaceDir: fixture.tempDir, ...admitted }, 'human');
    const spec = await service.createSpecCard(chain.id, { problem: 'Validate scoped prompt delivery',
      solution: 'Preserve policy and review facts in the recording request', user_stories: [], impl_decisions: [],
      testing: 'Verify the recorded request and events', out_of_scope: 'External business actions' }, 'human');
    await service.approveSpecCard(spec.id, 'human');
    const provider = new ConfigProvider(consumer, config, storage);
    const wiki = new WikiVaultClient(() => config.wikiVault);
    const seed = (role: 'p' | 'pt', title: string, body: string, parents: string[] = []) =>
      seedV2TaskStateForDownstreamTest(service, { chainId: chain.id, title, body, assignee: role,
        mode: role === 'p' ? 'openspec' : 'review-plan', parents });
    const planProducer = await seed('p', 'Prerequisite plan fixture', 'Produces the review target.');
    const planPath = join(fixture.tempDir, 'openspec', 'changes', 'smoke');
    const deliverPlan = async () => {
      await service.claimTask(planProducer.id, 'system');
      const riskKeys = ['security-data', 'shared-contract', 'state-concurrency', 'runtime-impact', 'unit-coupling', 'verification'];
      await service.completeTask(planProducer.id, { summary: 'Fixture plan for PT', completedAt: Date.now(), metadata: {
        artifacts_path: planPath,
        checklist_contract: { checklistContractVersion: 1, artifactsPath: planPath, tasksPath: join(planPath, 'tasks.md') },
        execution_plan: fixture.plan.body,
        pt_decision: { needed: true, reason: 'Review the shared policy boundary.' },
        pt_risk: {
          policyRef: policy.ref,
          planRef: { id: `plan-${planProducer.id}`, revision: 1, digest: fixture.plan.ref.digest },
          items: riskKeys.map(key => ({ key, status: key === 'shared-contract' ? 'hit' : 'clear', materialUnknown: false,
            basisRefs: [`fact-${key}`], reason: `${key} was checked against approved scope` })),
          lowRisk: { goalClear: true, localized: false, noSharedImpact: false, verificationSufficient: true,
            noImportantUnknown: true, reason: 'Review the shared policy boundary.' },
        },
      } }, 'p', { boundTaskId: planProducer.id });
    };

    const dispatch = async (task: Task, identity: RuntimeIdentity, phase: 'initial' | 'resume' | 'compacted') => {
      const start = requests.length;
      const state = await service.snapshot();
      const current = state.tasks.get(task.id)!;
      const resume = phase !== 'initial';
      const resolved = resolveRoleContractView(state, current, resume);
      assert.ok(resolved.ok, JSON.stringify(resolved));
      const fullL2 = buildContext(provider, current, state, resume) + runnerContextAdditions(task.assignee, true, false);
      const runner = new AgentRunner(consumer, service, provider, wiki, route, { storageDir: storage });
      await runner.runTask(task.id, identity);
      assert.equal(errors.length, 0, errors.join('\n'));
      const fresh = await service.snapshot();
      const boardEvents = fresh.events.filter(e => e.taskId === task.id);
      const attempt = fresh.runtime.attempts.get(runtimeAttemptKey(identity));
      const turn = requests.slice(start).filter(request => request.sessionId === task.sessionId && !request.purpose);
      assert.ok(turn.length, `No recorder request for ${task.assignee}/${phase}: ${JSON.stringify(boardEvents.slice(-6))}`);
      assert.ok(boardEvents.some(e => e.kind === 'runtime/attempt-started' && e.payload['identity'] &&
        runtimeAttemptKey(e.payload['identity'] as RuntimeIdentity) === runtimeAttemptKey(identity)));
      assert.equal(attempt?.status, 'settled');
      assert.equal(fresh.tasks.get(task.id)?.status, 'interrupted');
      assert.equal(boardEvents.filter(event => event.kind === 'task/session-created').length, 1);
      const live = consumer.agents.get(task.sessionId as never);
      assert.ok(live);
      assert.equal((await consumer.sessionPersistence.stat(task.sessionId as never))?.header.id, task.sessionId);

      const request = turn[0]!;
      const followup = request.messages.findLast(message => message.source?.kind === 'user');
      assert.ok(followup);
      const followupText = textOf(followup);
      const exact = escapeReminder(fullL2);
      const occurrencesIn = (message: CapturedMessage) => {
        const needle = message.source?.kind === 'runtime-context' ? exact : fullL2;
        return textOf(message).split(needle).length - 1;
      };
      const matches = request.messages.filter(message => occurrencesIn(message) > 0);
      const snapshots = matches.filter(message => message.source?.kind === 'runtime-context' && message.source.form === 'snapshot');
      // Metadata alone is insufficient. The complete matching body must be in the message text.
      assert.ok(matches.length, 'current full L2 is model-visible');
      assert.ok(snapshots.every(message => message.source?.sections?.some(section => section.name === snapshotName && section.text === fullL2)));
      assert.ok(turn.every(call => call.messages.some(message => textOf(message).includes(exact) || textOf(message).includes(fullL2))));
      assert.ok(request.tools.some(tool => tool.name === 'kanban_complete'));
      const modelText = matches.map(textOf).join('\n');
      const policyBinding = `${policy.ref.id}@${policy.ref.revision}:${policy.ref.digest}`;
      const facts = [task.body, policyBinding, policy.body.targets[0]!.id, policy.body.targets[0]!.text,
        ...(task.assignee === 'p' ? ['execution_plan', 'pt_decision'] : [planProducer.id,
          `plan-${planProducer.id}@1:${fixture.plan.ref.digest}`, 'review_evidence', fixture.item.expectedAssertions[0]!])];
      for (const fact of facts) assert.ok(modelText.includes(fact), `Missing ${JSON.stringify(fact)} in ${task.assignee}/${phase}`);
      const note = `Inspect the current ${task.assignee.toUpperCase()} evidence before submitting.`;
      if (resume) {
        assert.ok(boardEvents.some(event => event.kind === 'runtime/continue-requested' && event.payload['continuationNote'] === note));
        assert.ok(followupText.includes(note));
        if (task.assignee === 'p') {
          const rejected = boardEvents.findLast(event => event.kind === 'task/completion-rejected');
          assert.ok(rejected, 'real kanban_complete must persist the rejected delivery');
          assert.ok(followupText.includes(String(rejected.payload['nextAction'])));
        }
      }
      const record = { role: task.assignee, phase, taskId: task.id, sessionId: task.sessionId, roundId: identity.roundId,
        followupChars: followupText.length, fullL2Chars: fullL2.length, fullL2Sha256: sha(fullL2),
        fullL2Occurrences: matches.reduce((total, message) => total + occurrencesIn(message), 0),
        followupFullL2: matches.includes(followup),
        runtimeSnapshotFullL2: snapshots.reduce((total, message) => total + occurrencesIn(message), 0),
        historicalFullL2: matches.filter(message => message !== followup && !snapshots.includes(message))
          .reduce((total, message) => total + occurrencesIn(message), 0),
        requestTextChars: request.messages.reduce((total, message) => total + textOf(message).length, 0),
        requestMessages: request.messages.length, adapterRequests: turn.length, facts };
      records.push(record);
      console.log(JSON.stringify(record));
      await consumer.sessions.flush(live.session);
      await writeFile(join(temp, `${task.assignee}-${phase}-evidence.json`), JSON.stringify({
        record, fullL2, followupText, boardEvents, sessionEvents: live.session.snapshotEvents(0),
      }, null, 2));
      assert.equal(record.fullL2Occurrences, 1,
        `${task.assignee}/${phase}: current full L2 must occur exactly once in the real adapter request`);
      return live;
    };
    const continueTask = async (task: Task, identity: RuntimeIdentity, suffix: string) => {
      const target = identity.target;
      const current = service.snapshotSync().runtime.currentByTarget.get(runtimeTargetKey(target));
      assert.ok(current?.interruptionId);
      const result = await runtimeControlFor(service).continueFromBoard({ requestId: `host-smoke-${task.id}-${suffix}`, target,
        expectedInterruptionId: current.interruptionId,
        continuationNote: `Inspect the current ${task.assignee.toUpperCase()} evidence before submitting.`,
      }, {
        // This Host exposes get/list rather than the old isOwnedBy method. Read direct
        // ownership from its real Session headers; this composition starts no children.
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
      // Reconstruct the service projection from the file event store before checking the persisted note.
      // The live Agent's existing setup must keep its original service, so the reopened store is a separate read witness.
      const replay = await openService().snapshot();
      assert.equal(replay.tasks.get(task.id)?.status, 'ready');
      assert.equal(replay.runtime.currentByTarget.get(runtimeTargetKey(target))?.roundId, result.roundId);
      return service.reserveRuntimeAttempt(target, result.roundId);
    };
    if (requestedRoles.includes('pt')) await deliverPlan();
    for (const role of requestedRoles) {
      assert.ok(role === 'p' || role === 'pt');
      const task = await seed(role, `${role.toUpperCase()} request capture`, `Preserve the unique ${role.toUpperCase()} scope for the recorder.`,
        role === 'pt' ? [planProducer.id] : []);
      if (role === 'p') rejectOnFirstRequest.add(task.sessionId);
      const first = await reserve(task);
      const live = await dispatch(task, first, 'initial');
      const resumed = await continueTask(task, first, 'resume');
      assert.equal(resumed.sessionId, first.sessionId);
      assert.notEqual(resumed.attemptId, first.attemptId);
      assert.equal(await dispatch(task, resumed, 'resume'), live, 'same exact Host Agent on live continuation');
      const preCompact = live.session.deriveMessages();
      const oldSnapshot = preCompact.findLast(message => message.source?.kind === 'runtime-context' &&
        message.source.form === 'snapshot');
      assert.ok(oldSnapshot);
      const result = await consumer.compaction.compactNow(live, AbortSignal.timeout(10_000));
      assert.ok(result.shadowedSeqs.length > 0, 'real compaction must replace a message span');
      assert.equal(live.session.deriveMessages().some(message => message.id === oldSnapshot.id), false,
        'the latest prior snapshot must be absent from the derived surface');
      const compacted = await continueTask(task, resumed, 'compacted');
      const after = await dispatch(task, compacted, 'compacted');
      assert.equal(after, live);
      assert.equal(records.at(-1)?.fullL2Occurrences, 1, 'compacted current facts must be reintroduced exactly once');
      records.at(-1)!.compactionShadowedNodes = result.shadowedSeqs.length;
    }
    assert.equal(rejectOnFirstRequest.size, 0);
    console.log(JSON.stringify({ result: 'PASS', scenarios: records.length, adapterRequests: requests.length, artifacts: temp }));
  } finally {
    await writeFile(join(temp, 'requests.json'), JSON.stringify(requests, null, 2));
    await writeFile(join(temp, 'records.json'), JSON.stringify(records, null, 2));
    await composition.dispose();
    await fixture.dispose();
  }
}
