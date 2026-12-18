#!/usr/bin/env node
/** Offline real-Host composition; run with the installed Electron Node runtime. */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const host = process.env.DSH_SMOKE_HOST ?? '/Applications/DeepSeek Harness.app/Contents/Resources/app/dsh';
const requireHost = createRequire(join(host, 'package.json'));
const localRequire = createRequire(join(repo, 'package.json'));
const load = name => import(pathToFileURL(requireHost.resolve(name)).href);
const contextName = 'dsh-swarm:retained-card-context';
const sessionId = 'retained-card-host-proof';
const peerId = 'retained-card-peer-proof';
const textA = 'CARD-A literal {{not_a_variable}} </system-reminder> first facts';
const textB = 'CARD-B literal {{not_a_variable}} </system-reminder> changed facts\n'
  + Array.from({ length: 900 }, (_, i) => 'Verification obligation ' + i + ': preserve source and target.').join('\n')
  + '\nMandatory final condition: preserve the review target.';
const textC = 'CARD-C new attempt facts';
const identity = (id = sessionId, attemptId = 'attempt-1') => ({
  target: { kind: 'task', chainId: 'chain-host-smoke', taskId: 'task-host-smoke' },
  roundId: 'round-host-smoke', attemptId, sessionId: id,
});
const snapshots = session => session.snapshotEvents(0).filter(event =>
  event.type === 'user/message' && event.data.source?.kind === 'runtime-context');
const requestSnapshot = request => request.messages.findLast(message =>
  message.source?.kind === 'runtime-context' && message.source?.form === 'snapshot');
const body = message => message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
const escaped = text => text.replace(/<\/system-reminder\s*>/gi, tag => `<\\${tag.slice(1)}`);

if (!process.argv.includes('--phase')) {
  const temp = await mkdtemp(join(tmpdir(), 'dsh-swarm-retained-card-'));
  const esbuild = localRequire('esbuild');
  const entry = [
    `export * from ${JSON.stringify(join(repo, 'src/dispatcher/retained-card-context.ts'))};`,
    `export * from ${JSON.stringify(join(repo, 'src/services/runtime-identity-binding.ts'))};`,
    `export {runtimeAttemptKey} from ${JSON.stringify(join(repo, 'src/domain/runtime-execution.ts'))};`,
  ].join('\n');
  const bundled = join(temp, 'retained-module.mjs');
  await esbuild.build({ stdin: { contents: entry, resolveDir: repo, loader: 'ts' }, outfile: bundled,
    bundle: true, platform: 'node', format: 'esm', target: 'node24', metafile: true,
    write: true, logLevel: 'silent' }).then(result => writeFile(join(temp, 'bundle-metafile.json'), JSON.stringify(result.metafile, null, 2)));
  let passed = 0;
  for (const phase of ['live', 'cold']) {
    const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--phase', phase, temp], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: join(temp, 'home') },
      encoding: 'utf8', timeout: 45000,
    });
    process.stdout.write(result.stdout ?? '');
    process.stderr.write(result.stderr ?? '');
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `${phase} child exit=${result.status}; artifacts=${temp}`);
    passed += JSON.parse(result.stdout.trim().split('\n').findLast(line => line.startsWith('{'))).passed;
  }
  console.log(JSON.stringify({ result: 'PASS', passed, failed: 0, temp, node: process.versions.node,
    hostVersion: JSON.parse(await readFile(requireHost.resolve('@deepseek-ai/dsh/package.json'), 'utf8')).version,
    networkCalls: 0, sourceModule: 'src/dispatcher/retained-card-context.ts' }));
} else {
  const index = process.argv.indexOf('--phase');
  const phase = process.argv[index + 1];
  const temp = process.argv[index + 2];
  const module = await import(pathToFileURL(join(temp, 'retained-module.mjs')).href);
  const [{ Context }, { AgentLoop }, { SystemPrompt }, { SessionStore }, { AgentRegistry },
    { LlmRuntime, LlmAdapter, createUserMessage }, { ToolsService }, { SessionProjectionRegistry },
    jsonl, { TokenMeter }, { BasicCompactionEngine }, nativeExecutor] = await Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-agent-loop'), load('@deepseek-ai/dsh-system-prompt'),
    load('@deepseek-ai/dsh-session'), load('@deepseek-ai/dsh-agent'), load('@deepseek-ai/dsh-llm'),
    load('@deepseek-ai/dsh-tools'), load('@deepseek-ai/dsh-session-projection'),
    load('@deepseek-ai/dsh-session-persistence-jsonl'), load('@deepseek-ai/dsh-token-meter'),
    load('@deepseek-ai/dsh-compaction-basic'), load('@deepseek-ai/dsh-tool-executor-native'),
  ]);
  // No remote-capable adapter or networking plugin is composed.
  const requests = [];
  const errors = [];
  let truncateSummary = false;
  let passed = 0;
  const check = (name, fn) => { fn(); passed++; console.log(`PASS ${name}`); };
  class RecordingAdapter extends LlmAdapter {
    async resolveModel(provider, model) {
      return { provider, id: model, name: model, context: { contextWindow: 100000 } };
    }
    async *stream(options) {
      requests.push({ sessionId: options.sessionId, purpose: options.purpose,
        messages: structuredClone(options.messages) });
      const truncated = truncateSummary && options.purpose === 'compaction';
      const text = truncated ? 'Incomplete checkpoint.' : options.purpose ? 'Offline summary.' : 'recorded';
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } };
      yield { type: 'finish', reason: { kind: truncated ? 'max-tokens' : 'stop' } };
    }
  }
  const ctx = new Context();
  const handles = [];
  let world;
  let coldState;
  const composition = ctx.plugin({ name: 'retained-card-host-smoke', async apply(owner) {
    world = owner;
    const mount = async (plugin, config) => { const fiber = owner.plugin(plugin, config); await fiber.await(); return fiber; };
    await mount(SessionProjectionRegistry);
    await mount(SessionStore);
    await mount(AgentRegistry);
    await mount(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: true });
    await mount(LlmRuntime);
    await mount(ToolsService);
    await mount(nativeExecutor);
    await mount(jsonl, { root: join(temp, 'sessions'), compression: 'none', listConcurrency: 2 });
    await mount(TokenMeter);
    await mount(BasicCompactionEngine, { auto: false, summarizationProvider: 'recording', summarizationModel: 'offline' });
    await mount(AgentLoop, { agents: [], maxParallelToolCalls: 1 });
    await mount({ name: 'retained-card-host-consumer',
      inject: ['agentLoop', 'systemPrompt', 'llm', 'sessions', 'compaction'],
      apply(consumer) {
        world = consumer;
        consumer.llm.registerAdapter(['recording'], new RecordingAdapter());
        consumer.on('agent/error', (_agent, error) => { errors.push(String(error.error ?? error)); });
      },
    });
  } });
  try {
    await composition.await();
    const route = { provider: 'recording', model: 'offline' };
    const cardInput = (text, attempt) => ({
      role: 'w', taskId: 'task-host-smoke', attemptKey: module.runtimeAttemptKey(attempt), text,
    });
    const card = (agent, text, attempt = identity(agent.id)) =>
      module.registerRetainedCardContext(agent, cardInput(text, attempt));
    const hasFacts = (agent, text, attempt = identity(agent.id)) =>
      module.hasRetainedCardFacts(agent, cardInput(text, attempt));
    const setup = text => async (_scope, agent) => {
      module.bindRuntimeIdentity(agent, identity(agent.id));
      assert.equal(await card(agent, text), true);
    };
    const drive = async (agent, text = 'next request') => {
      const start = requests.length;
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }));
      await Promise.race([agent.whenIdle(), new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('agent did not become idle within 10s')), 10000); timer.unref();
      })]);
      assert.equal(errors.length, 0, errors.join('\n'));
      const request = requests.slice(start).findLast(item => item.sessionId === agent.id && !item.purpose);
      assert.ok(request, `real AgentLoop must reach recording adapter; errors=${JSON.stringify(errors)} requests=${JSON.stringify(requests.slice(start))}`);
      return request;
    };
    const assertSnapshot = (request, text) => {
      const snapshot = requestSnapshot(request);
      assert.ok(snapshot, 'request runtime-context snapshot');
      assert.equal(snapshot.source.sections.find(section => section.name === contextName)?.text, text);
      assert.ok(body(snapshot).includes(escaped(text)), 'request content preserves literal text and escapes closing tags');
    };
    if (phase === 'live') {
      const handle = await world.agentLoop.createAgent(world, { sessionId, meta: { cwd: repo }, agentOptions: route, setup: setup(textA) });
      handles.push(handle);
      const agent = handle.agent;
      const peer = await world.agentLoop.createAgent(world, { sessionId: peerId, meta: { cwd: repo }, agentOptions: route });
      handles.push(peer);
      const rootAssembly = await world.systemPrompt.assemble();
      const scopedAssembly = await agent.ctx.systemPrompt.assemble({ scope: agent });
      check('exact Agent scope excludes root assembly', () => {
        assert.equal(rootAssembly.contexts.some(section => section.name === contextName), false);
        assert.equal(scopedAssembly.contexts.find(section => section.name === contextName)?.text, textA);
      });
      let scopedStreamCalls = 0;
      let globalStreamCalls = 0;
      agent.ctx.on('llm/stream', (_options, next) => { scopedStreamCalls++; return next(); });
      world.on('llm/stream', (_options, next) => { globalStreamCalls++; return next(); });
      check('refreshContext exists on installed Host', () => assert.equal(typeof agent.ctx.systemPrompt.refreshContext, 'function'));
      check('scoped registration alone is not a retained surface', () => assert.equal(hasFacts(agent, textA), false));
      assertSnapshot(await drive(agent, 'initial request\n' + 'retained facts. '.repeat(800)), textA);
      check('real request contains literal snapshot', () => assert.equal(snapshots(agent.session).length, 1));
      check('actual retained surface can substantiate the same card facts', () => assert.equal(hasFacts(agent, textA), true));
      console.log(JSON.stringify({ observation: 'llm-stream-scope', scopedStreamCalls, globalStreamCalls }));
      const count = snapshots(agent.session).length;
      assert.equal(await card(agent, textA), true);
      assertSnapshot(await drive(agent), textA);
      check('same snapshot does not append', () => assert.equal(snapshots(agent.session).length, count));
      assert.equal(await card(agent, textB), true);
      check('changed current facts are absent until reloaded', () => assert.equal(hasFacts(agent, textB), false));
      assertSnapshot(await drive(agent), textB);
      check('changed snapshot appends once', () => assert.equal(snapshots(agent.session).length, count + 1));
      const peerRequest = await drive(peer.agent);
      check('cross-agent isolation', () => assert.equal(requestSnapshot(peerRequest)?.source.sections.some(section => section.name === contextName), undefined));
      const before = snapshots(agent.session).length;
      const generation = agent.session.surface.replaceGeneration;
      const requestCount = requests.length;
      truncateSummary = true;
      await assert.rejects(world.compaction.compactNow(agent, AbortSignal.timeout(10000)), error => {
        assert.equal(error.code, 'summary');
        assert.equal(error.cause?.code, 'MAX_TOKENS');
        return true;
      });
      truncateSummary = false;
      check('truncated summary preserves the complete current card without a checkpoint', () => {
        assert.equal(requests.length, requestCount + 1);
        assert.equal(requests.at(-1).purpose, 'compaction');
        assert.equal(agent.session.surface.replaceGeneration, generation);
        assert.equal(agent.session.snapshotEvents(0).some(event => event.type === 'compaction/summary'), false);
        assert.equal(hasFacts(agent, textB), true);
      });
      const restored = await drive(agent);
      check('next request still carries the last mandatory condition', () => assertSnapshot(restored, textB));
      const shortened = structuredClone(restored.messages);
      const snapshot = requestSnapshot({ messages: shortened });
      for (const block of snapshot.content) {
        if (block.type === 'text') block.text = block.text.replace(textB.slice(textB.lastIndexOf('\n')), '');
      }
      const calls = requests.length;
      check('missing final condition stops the action before the adapter', () => {
        assert.ok(!body(snapshot).includes('Mandatory final condition:'));
        assert.throws(() => agent.ctx.llm.stream({ ...route, sessionId, messages: shortened,
          toolHistory: agent.session.toolHistory() }), /missing from the current Host request/);
        assert.equal(requests.length, calls);
      });
      const compacted = await world.compaction.compactNow(agent, AbortSignal.timeout(10000));
      check('real compaction shadows retained snapshot', () => {
        assert.ok(compacted.shadowedSeqs.includes(snapshots(agent.session).at(-1).seq));
        assert.equal(agent.session.snapshotEvents(0).filter(event => event.type === 'compaction/summary').length, 1);
      });
      check('shadowed snapshots are absent from the derived surface', () => assert.equal(hasFacts(agent, textB), false));
      assertSnapshot(await drive(agent), textB);
      check('post-compaction snapshot replay', () => assert.equal(snapshots(agent.session).length, before + 1));
      const nextIdentity = identity(sessionId, 'attempt-2');
      module.bindRuntimeIdentity(agent, nextIdentity, { priorAttemptTerminal: true });
      assert.equal(await card(agent, textC, nextIdentity), true);
      module.clearRetainedCardContext(agent, module.runtimeAttemptKey(identity()));
      assertSnapshot(await drive(agent), textC);
      check('stale clear preserves new attempt', () => assert.equal(snapshots(agent.session).at(-1).data.source.sections[0].text, textC));
      await world.sessions.flush(agent.session);
      coldState = { session: agent.session, text: textC };
    } else {
      const prior = JSON.parse(await readFile(join(temp, 'live-state.json'), 'utf8'));
      const handle = await world.agentLoop.resume(world, { resumeSessionId: sessionId, agentOptions: route, setup: async (_scope, agent) => {
        module.bindRuntimeIdentity(agent, identity(sessionId, 'attempt-2'));
        assert.equal(await card(agent, textC, identity(sessionId, 'attempt-2')), true);
      } });
      handles.push(handle);
      const agent = handle.agent;
      check('cold process restores JSONL events', () => {
        assert.equal(snapshots(agent.session).length, prior.snapshots);
        assert.deepEqual(agent.session.snapshotEvents(0).slice(0, prior.events.length), prior.events);
        const restoredSuffix = agent.session.snapshotEvents(0).slice(prior.events.length);
        assert.ok(restoredSuffix.every(event => event.type === 'session/end-seed'));
        console.log(JSON.stringify({ observation: 'cold-restore', durableEvents: prior.events.length,
          restoredEvents: agent.session.seq, seedBoundaryEvents: restoredSuffix.length }));
      });
      check('cold process recognizes the current retained card after binding the attempt', () => {
        assert.equal(hasFacts(agent, textC, identity(sessionId, 'attempt-2')), true);
      });
      assertSnapshot(await drive(agent), textC);
      check('cold retained snapshot avoids duplicate', () => assert.equal(snapshots(agent.session).length, prior.snapshots));
      await world.sessions.flush(agent.session);
    }
    for (const handle of handles.reverse()) await handle.dispose();
    if (coldState) await writeFile(join(temp, 'live-state.json'), JSON.stringify({
      snapshots: snapshots(coldState.session).length, events: coldState.session.snapshotEvents(0), text: coldState.text,
    }));
    const files = [];
    async function logs(dir) { for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name); if (entry.isDirectory()) await logs(path); else if (entry.name.endsWith('.jsonl')) files.push(path);
    } }
    await logs(join(temp, 'sessions'));
    let rows = 0;
    for (const file of files) { const events = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line)); rows += events.length; }
    await writeFile(join(temp, `${phase}-requests.json`), JSON.stringify(requests, null, 2));
    console.log(JSON.stringify({ phase, passed, failed: 0, adapterRequests: requests.length,
      summaryRequests: requests.filter(request => request.purpose).length, jsonlFiles: files.length, jsonlRows: rows }));
  } finally {
    for (const handle of handles) await handle.dispose().catch(() => {});
    await composition.dispose();
  }
}
