import { describe, it, expect, vi, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerKanbanHttp } from '../../src/routes/kanban-http.js';
import { INSTALL_GUIDANCE } from '../../src/services/ocr-cli.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { ConfigProvider } from '../../src/services/config-provider.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { approvedPolicyAdmission, persistFixtureAcceptanceDecision } from '../helpers/v2-admission-fixture.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { humanAcceptanceScenariosOf } from '../../src/domain/human-acceptance.js';
import { prepareDeliveryWorktree } from '../../src/services/delivery-worktree.js';
import { bindRuntimeIdentity } from '../../src/services/runtime-identity-binding.js';
import type { PlanningJournalEvent } from '../../src/domain/planning-journal.js';
import type { KanbanProvider } from '../../src/services/kanban-provider.js';
import type { LlmRuntimeLike } from '../../src/services/llm-catalog.js';
import type { KanbanConfig } from '../../src/config.js';
import type { KanbanEvent, Role, Task, TaskMode } from '../../src/domain/types.js';
import type { IncomingMessage, ServerResponse } from 'node:http';

const tempDirs: string[] = [];
function newTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => { for (const d of tempDirs) rmSync(d, { recursive: true, force: true }); });

function baseConfig(storageDir = '/tmp/kb'): KanbanConfig {
  return {
    storageDir, wikiVault: { baseUrl: 'http://10.0.0.1:3000', pagePrefix: 'projects/' },
    roles: { models: {}, chainFallback: { provider: '', model: '', reasoningEffort: 'high' } }, dispatcher: { staleTimeoutSeconds: 1, maxRetries: 1, heartbeatIntervalSeconds: 1, maxProtocolViolations: 2, maxReworksPerRole: { pt: 2, dt: 3 } },
    prefixRoutes: { plan: '/plan:', openspec: '/openspec:', learning: '/learning', send: '/sms' },
    memory: { enabled: true, maxIndexEntries: 8 }, ui: { sseHeartbeatSeconds: 20 },
    gates: { enabled: true, timeoutMs: 600000, maxTrueGreenFailures: 5, forbidden: ['rm -rf /', 'git push'] },
    evidenceReplay: { enabled: false, timeoutMs: 600000, allowPrefixes: [] },
    imDelivery: { enabled: false, botId: '', targetId: '', dmTargetId: '', fallbackBotId: '' },
    reviewEngine: { mode: 'delegate', managed: { provider: '', model: '' } },
    wikiWritePresets: ['swarm', 'kanban-w', 'ptc'],
    tddBootstrap: { enabled: true, verifiedStacks: ['vite-vue', 'vite-react'] },
  };
}

function stubConfigProvider(storageDir?: string, wikiBaseUrl = 'http://10.0.0.1:3000'): ConfigProvider {
  const fakeCtx = { on: () => {}, off: () => {}, set: () => {}, get: () => undefined, reflect: { provide: () => {} } } as never;
  const cfg = { ...baseConfig(storageDir), wikiVault: { baseUrl: wikiBaseUrl, pagePrefix: 'projects/' } };
  return new ConfigProvider(fakeCtx, cfg, storageDir ?? newTempDir('cfg-stub-'));
}

function stubLlm(): LlmRuntimeLike {
  return { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) };
}

/** Seed phase facts for runtime-control tests; actual phase creation is tested through admission separately. */
async function seedV2TaskFact(
  service: KanbanService,
  input: { chainId: string; id: string; title: string; assignee: Role; mode: TaskMode },
): Promise<Task> {
  const chain = service.snapshotSync().chains.get(input.chainId);
  if (!chain || chain.executionContractVersion !== 2) throw new Error('fixture requires a V2 chain');
  const task: Task = {
    ...input, body: '', status: 'todo', priority: 1, parents: [], children: [], createdBy: 'v',
    attempts: 0, heartbeats: [], sessionId: `kbn-${input.id}`, reworkOfTaskId: null,
    resumeSessionId: null, reviewAttempt: 0, reviewStatus: 'not-required', capabilities: chain.capabilities ?? null,
  };
  await (service as unknown as { emit(event: Omit<KanbanEvent, 'seq'>): Promise<KanbanEvent> }).emit({
    chainId: task.chainId, taskId: task.id, kind: 'task/created', payload: { ...task }, author: 'v', at: Date.now(),
  });
  return task;
}

/** 模拟宿主 webServer 的路由表：同路径重复注册即抛错（与 dsh-host-webserver 行为一致）。 */
function stubWebServer(): {
  register(route: { kind: string; path: string; handler?: unknown; owner?: string }): () => void;
  paths: Set<string>;
  prefixes: Map<string, unknown>;
} {
  const paths = new Set<string>();
  const prefixes = new Map<string, unknown>();
  return {
    paths,
    prefixes,
    register(route) {
      if (prefixes.has(route.path)) throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`);
      prefixes.set(route.path, route);
      paths.add(route.path);
      return () => { prefixes.delete(route.path); paths.delete(route.path); };
    },
  };
}

/** 模拟 cordis fiber 的 effect：execute 立即执行，返回的 disposer 随 fiber 卸载执行。 */
function stubEffectCtx(services: Record<string, unknown>): { ctx: never; disposers: Array<() => void> } {
  const disposers: Array<() => void> = [];
  const ctx = {
    get: (name: string) => services[name],
    effect: (execute: () => unknown) => {
      const disposer = execute();
      if (typeof disposer === 'function') disposers.push(disposer as () => void);
      return () => { if (typeof disposer === 'function') (disposer as () => void)(); };
    },
  } as never;
  return { ctx, disposers };
}

function mockRes() {
  const chunks: Buffer[] = [];
  const res: ServerResponse = {
    statusCode: 0,
    setHeader(k: string, v: unknown) { (this as unknown as { h: Record<string, unknown> }).h[k] = v; },
    end(s?: unknown) { chunks.push(Buffer.isBuffer(s) ? s : Buffer.from(String(s ?? ''))); },
    h: {},
  } as unknown as ServerResponse;
  return { res, body: () => chunks.join('') };
}

function mockReq(method: string, url: string, body?: string): IncomingMessage {
  const req = new EventEmitter() as unknown as IncomingMessage;
  (req as { method?: string }).method = method;
  (req as { url?: string }).url = url;
  if (body !== undefined) {
    setTimeout(() => {
      req.emit('data', Buffer.from(body));
      req.emit('end');
    }, 0);
  }
  return req;
}

async function routeFor(
  svc: KanbanService,
  runner?: { runTask(taskId: string): Promise<void> } | null,
  onChainDeleted?: (chainId: string) => Promise<void> | void,
  onMergeConfirmed?: (chainId: string) => Promise<'merged' | 'failed' | 'skipped'>,
  agents?: { get(id: string): { cancel(reason: string): void | Promise<void> } | undefined },
  connection?: { operator?: { id: string }; browserPeer?: { id: string }; admit(request: unknown): unknown },
  runtimeServices?: { agents?: unknown; terminals?: unknown; jobs?: unknown; subagents?: unknown },
) {
  const provider = { service: svc, runner, onChainDeleted: onChainDeleted ?? null, onMergeConfirmed: onMergeConfirmed ?? null } as unknown as KanbanProvider;
  let route: { handler(req: IncomingMessage, res: ServerResponse): Promise<void> } | undefined;
  const webServerObj = { register(r: { handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) { route = r; return () => {}; } };
  const { ctx: fakeCtx } = stubEffectCtx({ webServer: webServerObj, agents, connection, ...runtimeServices });
  registerKanbanHttp(fakeCtx, provider, stubConfigProvider(), stubLlm());
  return route!;
}

async function postAction(route: { handler(req: IncomingMessage, res: ServerResponse): Promise<void> }, payload: unknown) {
  const { res, body } = mockRes();
  await route.handler(mockReq('POST', '/kanban/action', JSON.stringify(payload)), res);
  return { status: res.statusCode, body: JSON.parse(body()) };
}

async function humanAcceptanceRouteFixture() {
  const dir = newTempDir('kb-http-human-acceptance-v2-');
  const base = contractFixture();
  const store = new FileEventStore(join(dir, 'events'));
  const planningStore = new FileEventStore<PlanningJournalEvent>(join(dir, 'planning'));
  const artifacts = new MemoryExecutionArtifacts();
  let service = new KanbanService(store, undefined, planningStore, undefined, () => 'acceptance');
  service.setContractArtifactStore(artifacts);
  const policyBody = {
    ...base.policy.body,
    targets: [...base.policy.body.targets, { id: 'S-UI', text: 'The tab opens', mandatory: true }],
    verificationRequirements: [
      ...base.policy.body.verificationRequirements,
      { targetId: 'S-UI', layer: 'ui', method: 'docs-only' as const, gapId: null },
    ],
  };
  const policyRef = { ...base.policy.ref, digest: canonicalDigest(policyBody) };
  const policy = { ...base.policy, ref: policyRef, body: policyBody };
  const approval = {
    ...base.index.approvals.get('approval-a')!, candidateDigest: policyRef.digest,
    context: { kind: 'planning' as const, sessionId: 'owner', repoDir: policyBody.repo.repoDir },
  };
  const admitted = approvedPolicyAdmission(policy, approval);
  await persistFixtureAcceptanceDecision(service, admitted.v2Admission, artifacts);
  const chain = await service.createChain({
    title: 'HTTP human acceptance', ownerSessionId: 'owner', workspaceDir: policyBody.repo.repoDir,
    executionContractVersion: 2, v2Admission: admitted.v2Admission, approvedPolicy: admitted.approvedPolicy,
  }, 'human');
  const card = await service.createSpecCard(chain.id, {
    problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
  }, 'human');
  await service.approveSpecCard(card.id, 'human');

  const item = { ...base.plan.body.items[0]!, targetIds: ['target-a'] };
  const manualItem = {
    id: 'item-ui', obligationIds: ['obligation-ui'], targetIds: ['S-UI'],
    method: 'docs-only' as const, layer: 'ui', runner: null, argv: [], cwd: '.',
    sourceRefs: ['analysis/ui'], selection: { kind: 'files' as const, values: ['tests/a.test.ts'] },
    expectedAssertions: ['The tab opens'], evidenceRequirements: ['human acceptance'], gapId: null,
  };
  const planBody = {
    ...base.plan.body, policyRef, items: [item, manualItem],
    constraintEvidence: [], artifactRefs: [], bootstrap: [], dependencies: [],
  };
  const planRef = { ...base.plan.ref, digest: canonicalDigest(planBody) };
  const plan = { ...base.plan, ref: planRef, body: planBody, sourceRefs: ['analysis/plan'] };
  const producer: Task = {
    id: 'p-http-human', chainId: chain.id, title: 'P', body: '', assignee: 'p', status: 'todo', mode: 'openspec',
    priority: 1, parents: [], children: [], createdBy: 'v', attempts: 1, heartbeats: [],
    sessionId: 'kbn-p-http-human', reworkOfTaskId: null, resumeSessionId: null,
    reviewAttempt: 0, reviewStatus: 'not-required', capabilities: null,
  };
  await store.appendBatch([
    { chainId: chain.id, taskId: producer.id, kind: 'task/created', author: 'v', at: Date.now(), payload: { ...producer } },
    { chainId: chain.id, taskId: producer.id, kind: 'task/claimed', author: 'system', at: Date.now(), payload: {} },
    { chainId: chain.id, taskId: producer.id, kind: 'task/completed', author: 'p', at: Date.now(), payload: {
      summary: 'approved plan', metadata: { pt_decision: { needed: false, reason: 'no review required' } }, completedAt: Date.now(),
    } },
  ]);
  service = new KanbanService(store, undefined, planningStore, undefined, () => 'acceptance');
  await service.appendContractEvent({
    type: 'contract/plan-proposed', chainId: chain.id, plan, producerTaskId: producer.id,
  }, producer.id);
  await service.appendContractEvent({
    type: 'contract/plan-adopted', chainId: chain.id, planRef,
    expectedPolicyRef: policyRef, expectedPlanRef: null, basisRefs: ['pt-not-needed'],
    budgetSnapshot: Object.fromEntries(planBody.items.map(value => [value.obligationIds[0]!, 5])),
    obligationBindings: planBody.items.map(value => ({ itemId: value.id, obligationIds: value.obligationIds, basisRefs: ['approved'] })),
  }, null);
  const active = service.snapshotSync().contracts!.active.get(chain.id)!;
  const codeDigest = 'c'.repeat(64);
  const delivery: Task = {
    id: 'd-http-human', chainId: chain.id, title: 'D', body: '', assignee: 'd', status: 'todo', mode: 'execute',
    priority: 1, parents: [producer.id], children: [], createdBy: 'v', attempts: 1, heartbeats: [],
    sessionId: 'kbn-d-http-human', reworkOfTaskId: null, resumeSessionId: null,
    reviewAttempt: 0, reviewStatus: 'passed', capabilities: null,
  };
  const reviewer: Task = {
    id: 'dt-http-human', chainId: chain.id, title: 'DT', body: '', assignee: 'dt', status: 'todo', mode: 'review-impl',
    priority: 1, parents: [delivery.id], children: [], createdBy: 'v', attempts: 1, heartbeats: [],
    sessionId: 'kbn-dt-http-human', reworkOfTaskId: null, resumeSessionId: null,
    reviewAttempt: 0, reviewStatus: 'not-required', capabilities: null,
  };
  await store.appendBatch([
    { chainId: chain.id, taskId: delivery.id, kind: 'task/created', author: 'v', at: Date.now(), payload: { ...delivery } },
    { chainId: chain.id, taskId: delivery.id, kind: 'task/claimed', author: 'system', at: Date.now(), payload: {} },
    { chainId: chain.id, taskId: delivery.id, kind: 'task/completed', author: 'd', at: Date.now(), payload: {
      summary: 'delivery', metadata: { changed_files: ['src/a.ts'], commit_hash: 'a'.repeat(40) }, completedAt: Date.now(),
    } },
    { chainId: chain.id, taskId: reviewer.id, kind: 'task/created', author: 'v', at: Date.now(), payload: { ...reviewer } },
    { chainId: chain.id, taskId: reviewer.id, kind: 'task/claimed', author: 'system', at: Date.now(), payload: {} },
  ]);
  service = new KanbanService(store, undefined, planningStore, undefined, () => 'acceptance');
  await service.appendContractEvent({
    type: 'contract/review-recorded', chainId: chain.id,
    review: {
      reviewTaskId: reviewer.id,
      target: { kind: 'delivery', taskId: delivery.id, policyRef: active.policyRef, planRef: active.planRef!, codeDigest },
      result: { path: 'objects/dt-http.json', sha256: 'b'.repeat(64), mediaType: 'application/json', complete: true },
      reasonKind: 'accepted',
    },
  }, reviewer.id);
  const scenarios = humanAcceptanceScenariosOf({ policy, plan }).map(scenario => ({
    ...scenario, operation: `按批准预期验证 ${scenario.ref}`, mandatory: true,
  }));
  const candidate = {
    chainId: chain.id, round: 1, finalDTaskId: delivery.id, dtReviewTaskId: reviewer.id, codeDigest,
    contractRefs: [active.policyRef.digest, active.planRef!.digest], scenarios,
    candidateDigest: canonicalDigest({
      finalDTaskId: delivery.id, dtReviewTaskId: reviewer.id, codeDigest,
      policyRef: active.policyRef, planRef: active.planRef,
    }),
  };
  await service.requestHumanAcceptance({ chainId: chain.id, candidate }, 'system');
  return { service, chainId: chain.id, candidate };
}

async function awaitingMergeService(svc: KanbanService) {
  const chain = await svc.createChain({ title: 'awaiting merge', ownerSessionId: 's' }, 'human');
  const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
  await svc.approveSpecCard(card.id, 'human');
  const d = await svc.createTask({ chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
  await svc.claimTask(d.id, 'system');
  await svc.completeTask(d.id, { summary: 'impl', metadata: { branch: 'feat/confirm', changed_files: ['a.ts'], commit_hash: 'abc123', tdd: { test_files: ['a.test.ts'], test_first: true } }, completedAt: Date.now() }, 'd', { boundTaskId: d.id });
  const w3 = await svc.createTask({ chainId: chain.id, title: 'W3', assignee: 'w', mode: 'kb', parents: [d.id] }, 'v');
  await svc.claimTask(w3.id, 'system');
  await svc.completeTask(w3.id, { summary: 'report', metadata: { kb_url: 'https://kb/report', page_path: 'projects/report.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
  return chain;
}

describe('kanban HTTP bridge', () => {
  it.each(['acceptance-submit', 'acceptance-pass'])(
    'rejects an admitted peer that is not the authenticated operator for %s',
    async type => {
      const svc = new KanbanService(new FileEventStore(newTempDir('kb-http-acceptance-confirm-')));
      const before = svc.snapshotSync().events.length;
      const route = await routeFor(svc, undefined, undefined, undefined, undefined,
        { operator: { id: 'operator' }, admit: () => ({ peer: { id: 'other-peer' } }) });
      const response = await postAction(route, {
        type, chainId: 'chain-a', round: 1, candidateDigest: 'digest',
      });
      expect(response.status).toBe(403);
      expect(svc.snapshotSync().events).toHaveLength(before);
    },
  );

  it.each(['acceptance-submit', 'acceptance-pass'])(
    'passes authenticated operator proof to the domain boundary for %s',
    async type => {
      const svc = new KanbanService(new FileEventStore(newTempDir('kb-http-acceptance-domain-')));
      const route = await routeFor(svc, undefined, undefined, undefined, undefined,
        { operator: { id: 'operator' }, admit: () => ({ peer: { id: 'operator' } }) });
      const response = await postAction(route, {
        type, chainId: 'chain-a', round: 1, candidateDigest: 'digest',
      });
      expect(response.status).toBe(409);
      expect(response.body.error).toMatch(/candidate|acceptance/);
      expect(svc.snapshotSync().events).toHaveLength(0);
    },
  );

  it('persists the authenticated operator proof on an HTTP issue batch', async () => {
    const { service, chainId, candidate } = await humanAcceptanceRouteFixture();
    const route = await routeFor(service, undefined, undefined, undefined, undefined, {
      operator: { id: 'operator-1' }, admit: () => ({ peer: { id: 'operator-1' } }),
    });
    const result = await postAction(route, {
      type: 'acceptance-submit', chainId, round: candidate.round,
      candidateDigest: candidate.candidateDigest,
      issues: [
        { ref: 'S-UI', detail: 'the tab does not open' },
        { ref: 'S-UI', detail: 'keyboard focus is lost when the tab opens' },
      ],
      reworkTitle: 'unbound D title', reworkBody: 'unconfirmed D instructions',
      dtTitle: 'unbound DT title', dtBody: 'unconfirmed DT instructions',
    });

    expect(result.status).toBe(200);
    const state = service.snapshotSync();
    const batch = state.acceptances?.batches.get(chainId)?.[0];
    expect(batch?.source).toMatchObject({
      kind: 'host-connection', peerId: 'operator-1', actionDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(state.tasks.get(batch!.reworkTaskId)?.title).toBe('D 返工（人工验收问题）');
    expect(state.tasks.get(batch!.reReviewTaskId)?.title).toBe('DT 复审（人工验收问题）');
    expect(state.tasks.get(batch!.reworkTaskId)?.body).toContain('S-UI: the tab does not open');
    expect(state.tasks.get(batch!.reworkTaskId)?.body).toContain('S-UI: keyboard focus is lost when the tab opens');
    expect(state.tasks.get(batch!.reReviewTaskId)?.body).toContain('S-UI: the tab does not open');
    expect(state.tasks.get(batch!.reReviewTaskId)?.body).toContain('S-UI: keyboard focus is lost when the tab opens');
    expect(state.tasks.get(batch!.reworkTaskId)?.body).not.toContain('unconfirmed D instructions');
    expect(state.tasks.get(batch!.reReviewTaskId)?.body).not.toContain('unconfirmed DT instructions');
  });

  it('accepts the admitted official browserPeer and persists its identity', async () => {
    const { service, chainId, candidate } = await humanAcceptanceRouteFixture();
    const route = await routeFor(service, undefined, undefined, undefined, undefined, {
      browserPeer: { id: 'owner-browser' }, admit: () => ({ peer: { id: 'owner-browser' } }),
    });
    const results = candidate.scenarios.map(scenario => ({
      ref: scenario.ref, status: 'passed', detail: 'verified by the browser owner',
    }));
    const result = await postAction(route, {
      type: 'acceptance-pass', chainId, round: candidate.round,
      candidateDigest: candidate.candidateDigest, results,
    });
    expect(result.status).toBe(200);
    expect(service.snapshotSync().acceptances?.acceptances.get(chainId)?.source)
      .toMatchObject({ kind: 'host-connection', peerId: 'owner-browser' });
  });

  it('does not let a legacy operator override a different official browserPeer', async () => {
    const service = new KanbanService(new FileEventStore(newTempDir('kb-http-browser-peer-')));
    const route = await routeFor(service, undefined, undefined, undefined, undefined, {
      browserPeer: { id: 'owner-browser' }, operator: { id: 'other-peer' },
      admit: () => ({ peer: { id: 'other-peer' } }),
    });
    const before = service.snapshotSync().events;
    const result = await postAction(route, {
      type: 'acceptance-pass', chainId: 'chain-a', round: 1, candidateDigest: 'digest',
    });
    expect(result.status).toBe(403);
    expect(service.snapshotSync().events).toEqual(before);
  });

  it('records HTTP pass only with the authenticated operator and exact scenario results', async () => {
    const { service, chainId, candidate } = await humanAcceptanceRouteFixture();
    const route = await routeFor(service, undefined, undefined, undefined, undefined, {
      operator: { id: 'operator-2' }, admit: () => ({ peer: { id: 'operator-2' } }),
    });
    const results = candidate.scenarios.map(scenario => ({
      ref: scenario.ref, status: 'passed', detail: 'checked by the operator',
    }));
    const result = await postAction(route, {
      type: 'acceptance-pass', chainId, round: candidate.round,
      candidateDigest: candidate.candidateDigest, results,
    });

    expect(result.status).toBe(200);
    const state = service.snapshotSync();
    expect(state.acceptances?.acceptances.get(chainId)?.source).toMatchObject({
      kind: 'host-connection', peerId: 'operator-2', actionDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(state.events.some(event => event.kind === 'acceptance/confirmation-granted'
      && event.payload['source'] && (event.payload['source'] as Record<string, unknown>)['peerId'] === 'operator-2')).toBe(true);
  });

  it('replays an identical authenticated HTTP pass without duplicating acceptance events', async () => {
    const { service, chainId, candidate } = await humanAcceptanceRouteFixture();
    const route = await routeFor(service, undefined, undefined, undefined, undefined, {
      operator: { id: 'operator-3' }, admit: () => ({ peer: { id: 'operator-3' } }),
    });
    const results = candidate.scenarios.map(scenario => ({
      ref: scenario.ref, status: 'passed', detail: 'checked by the operator',
    }));
    const input = {
      type: 'acceptance-pass', chainId, round: candidate.round,
      candidateDigest: candidate.candidateDigest, results,
    };
    const first = await postAction(route, input);
    expect(first.status).toBe(200);
    const before = service.snapshotSync().events.length;

    const replay = await postAction(route, input);

    expect(replay.status).toBe(200);
    const state = service.snapshotSync();
    expect(state.events).toHaveLength(before);
    expect(state.events.filter(event => event.kind === 'acceptance/confirmation-granted')).toHaveLength(1);
    expect(state.events.filter(event => event.kind === 'acceptance/passed')).toHaveLength(1);
  });

  it('does not issue an HTTP pass confirmation while the submitted issue batch is open', async () => {
    const { service, chainId, candidate } = await humanAcceptanceRouteFixture();
    const route = await routeFor(service, undefined, undefined, undefined, undefined, {
      operator: { id: 'operator-4' }, admit: () => ({ peer: { id: 'operator-4' } }),
    });
    const issue = await postAction(route, {
      type: 'acceptance-submit', chainId, round: candidate.round,
      candidateDigest: candidate.candidateDigest,
      issues: [{ ref: candidate.scenarios[0]!.ref, detail: 'the page does not work' }],
    });
    expect(issue.status).toBe(200);
    const before = service.snapshotSync().events.length;
    const results = candidate.scenarios.map(scenario => ({
      ref: scenario.ref, status: 'passed', detail: 'checked by the operator',
    }));

    const pass = await postAction(route, {
      type: 'acceptance-pass', chainId, round: candidate.round,
      candidateDigest: candidate.candidateDigest, results,
    });

    expect(pass.status).toBe(409);
    expect(pass.body.error).toMatch(/issue batch.*still open/i);
    const state = service.snapshotSync();
    expect(state.events).toHaveLength(before);
    expect(state.events.some(event => event.kind === 'acceptance/confirmation-granted')).toBe(false);
    expect(state.events.some(event => event.kind === 'acceptance/passed')).toBe(false);
  });

  it.each(['acceptance-draft', 'acceptance-submit', 'acceptance-pass'])(
    'refuses %s without a host-authenticated operator',
    async type => {
      const svc = new KanbanService(new FileEventStore(newTempDir('kb-http-acceptance-auth-')));
      const before = svc.snapshotSync().events.length;
      const body = { type, chainId: 'chain-a', round: 1, candidateDigest: 'digest' };
      const missing = await postAction(await routeFor(svc), body);
      expect(missing.status).toBe(503);
      const denied = await postAction(await routeFor(svc, undefined, undefined, undefined, undefined,
        { admit: () => ({ rejection: 401 }) }), body);
      expect(denied.status).toBe(401);
      const rejectedOrigin = await postAction(await routeFor(svc, undefined, undefined, undefined, undefined,
        { admit: () => ({ rejection: 403 }) }), body);
      expect(rejectedOrigin.status).toBe(403);
      expect(svc.snapshotSync().events).toHaveLength(before);
    },
  );

  it('reopen-chain：blocked → 200；非 blocked → 409；缺 reason → 400（2026-09-15 恢复能力）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-reopen-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      const route = await routeFor(svc);
      // 非 blocked → 409（fail-closed）
      let r = await postAction(route!, { type: 'reopen-chain', chainId: chain.id, reason: 'x' });
      expect(r.status).toBe(409);
      // 缺 reason → 400
      r = await postAction(route!, { type: 'reopen-chain', chainId: chain.id });
      expect(r.status).toBe(400);
      // blocked → 200 + 状态恢复
      await svc.blockChain(chain.id, 'stall-watchdog');
      r = await postAction(route!, { type: 'reopen-chain', chainId: chain.id, reason: '人工裁决恢复' });
      expect(r.status).toBe(200);
      const st = await svc.snapshot();
      expect(st.chains.get(chain.id)!.status).toBe('executing');
      expect(st.events.some((e) => e.kind === 'chain/reopened')).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('unblock：缺处置或理由返回 400 且不变更状态；有效处置与理由入事件', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-unblock-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      const task = await svc.createTask({ chainId: chain.id, title: 'blocked task', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(task.id, 'system');
      await svc.blockTask(task.id, 'dependency unavailable', 'human');
      const route = await routeFor(svc);

      const missing = await postAction(route, { type: 'unblock', taskId: task.id, reason: '   ' });
      expect(missing.status).toBe(400);
      expect((await svc.snapshot()).tasks.get(task.id)?.status).toBe('blocked');

      const noDisposition = await postAction(route, { type: 'unblock', taskId: task.id, reason: 'dependency recovered' });
      expect(noDisposition.status).toBe(400);
      expect((await svc.snapshot()).tasks.get(task.id)?.status).toBe('blocked');

      const result = await postAction(route, { type: 'unblock', taskId: task.id, reason: 'dependency recovered', disposition: 'external-fixed' });
      expect(result.status).toBe(200);
      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)?.status).toBe('ready');
      expect(state.events.at(-1)).toMatchObject({ kind: 'task/unblocked', payload: { reason: 'dependency recovered', disposition: 'external-fixed' } });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('unblock records the human disposition and reject-and-rebuild archives the blocked task', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-replace-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'replacement route', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      const task = await svc.createTask({ chainId: chain.id, title: 'blocked task', body: 'original body', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(task.id, 'system');
      await svc.blockTask(task.id, 'environment unavailable', 'human');
      const route = await routeFor(svc);

      const genericArchive = await postAction(route, { type: 'archive', taskId: task.id });
      expect(genericArchive.status).toBe(500);
      expect((await svc.snapshot()).tasks.get(task.id)?.status).toBe('blocked');

      const invalid = await postAction(route, { type: 'unblock', taskId: task.id, reason: 'x', disposition: 'invented' });
      expect(invalid.status).toBe(400);

      const replaced = await postAction(route, { type: 'unblock', taskId: task.id, reason: 'rebuild after environment repair', disposition: 'abandon' });
      expect(replaced.status).toBe(200);
      const state = await svc.snapshot();
      const source = state.tasks.get(task.id)!;
      const replacement = source.replacedByTaskId ? state.tasks.get(source.replacedByTaskId)! : null;
      expect(source.status).toBe('archived');
      expect(replacement).toMatchObject({ assignee: 'd', mode: 'execute', status: 'todo', replacementOfTaskId: task.id });
      expect(replacement!.body).toContain('original body');
      expect(replacement!.body).toContain('rebuild after environment repair');
      expect(state.events.some(event => event.taskId === task.id && event.kind === 'task/unblocked' && event.payload['disposition'] === 'abandon')).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('TDD 计划不能通过无 caller 身份的 HTTP action 修订', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-tdd-amend-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const plan = {
        version: 1 as const, mode: 'tdd' as const,
        existingRunner: {
          runner: 'Vitest', command: ['pnpm', 'test:run'], source: 'package.json#scripts.test:run',
          testPattern: ['tests/**/*.test.js'], evidence: ['package.json#scripts.test:run'],
        },
      };
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human', null, plan);
      await svc.approveSpecCard(card.id, 'human');
      const route = await routeFor(svc);
      const nextPlan = { ...plan, existingRunner: { ...plan.existingRunner, command: ['pnpm', 'vitest', 'run', 'tests/a.test.js'], source: 'package.json#vitest' } };

      const result = await postAction(route, { type: 'amend-tdd-plan', cardId: card.id, expectedRevision: 0, reason: 'manual edit', tddPlan: nextPlan });
      expect(result.status).toBe(400);
      expect((await svc.snapshot()).specCards.get(card.id)?.tddPlan).toEqual(plan);
      expect((await svc.snapshot()).events.some((event) => event.kind === 'spec-card/tdd-plan-amended')).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('waive-review：未知任务 404 / 未评审目标 409 / fail 后 200 成功豁免', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-waive-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      const p = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(p.id, 'system');
      await svc.completeTask(p.id, { summary: 'plan', metadata: { artifacts_path: '/x/plan', pt_decision: { needed: true, reason: 'r' } }, completedAt: Date.now() }, 'p', { boundTaskId: p.id });
      const pt = await svc.createTask({ chainId: chain.id, title: '计划复审', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
      const route = await routeFor(svc);
      // 未知评审任务 → 404
      let r = await postAction(route!, { type: 'waive-review', taskId: 't_none', reason: 'x' });
      expect(r.status).toBe(404);
      // 目标未处于 failed/gave-up → 409（防误豁免）
      r = await postAction(route!, { type: 'waive-review', taskId: pt.id, reason: 'x' });
      expect(r.status).toBe(409);
      // 造 fail → 200
      await svc.recordReview(pt.id, p.id, { verdict: 'fail', issues: [{ severity: 'high', title: 'x', detail: 'y', resolved: false }] }, 'system');
      r = await postAction(route!, { type: 'waive-review', taskId: pt.id, reason: 'PT 遗留问题非业务阻塞' });
      expect(r.status).toBe(200);
      const st = await svc.snapshot();
      expect(st.tasks.get(p.id)!.reviewStatus).toBe('waived');
      expect(st.tasks.get(p.id)!.status).toBe('done'); // done 卡状态不变
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('waive-review cancels only its archived rework and follow-up agents after service success', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-waive-cancel-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      const p = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(p.id, 'system');
      await svc.completeTask(p.id, { summary: 'plan', metadata: { artifacts_path: '/x/plan', pt_decision: { needed: true, reason: 'r' } }, completedAt: Date.now() }, 'p', { boundTaskId: p.id });

      const pendingReview = await svc.createTask({ chainId: chain.id, title: 'pending review', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
      const unrelatedRework = await svc.createReworkTask({ sourceTaskId: p.id, reviewTaskId: pendingReview.id, reason: 'unrelated' }, 'system');
      const cancelled: string[] = [];
      const agentTasks = new Map([unrelatedRework].map((task) => [
        'kbn-' + task.id,
        { cancel: async (reason: string) => {
          const state = await svc.snapshot();
          expect(state.tasks.get(task.id)?.status).toBe('archived');
          expect(reason).toBe('waived-rework-closed');
          cancelled.push(task.id);
        } },
      ]));
      const agents = { get: (id: string) => agentTasks.get(id) };
      const route = await routeFor(svc, null, undefined, undefined, agents);

      const failedWaiver = await postAction(route, { type: 'waive-review', taskId: pendingReview.id, reason: 'not failed yet' });
      expect(failedWaiver.status).toBe(409);
      expect(cancelled).toEqual([]);

      const review = await svc.createTask({ chainId: chain.id, title: 'failed review', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
      const issues = [{ severity: 'high' as const, title: 'x', detail: 'y', refs: ['1.1'], resolved: false }];
      await svc.recordReview(review.id, p.id, { verdict: 'fail', issues }, 'system');
      const cycle = await svc.createReworkCycle({
        sourceTaskId: p.id, reviewTaskId: review.id, reason: 'review failed', issues,
        followup: { title: 'follow-up review', assignee: 'pt', mode: 'review-plan', body: 'recheck' },
      }, 'system');
      expect(cycle).not.toBeNull();
      for (const task of [cycle!.rework, cycle!.review]) {
        agentTasks.set('kbn-' + task.id, { cancel: async (reason: string) => {
          const state = await svc.snapshot();
          expect(state.tasks.get(task.id)?.status).toBe('archived');
          expect(reason).toBe('waived-rework-closed');
          cancelled.push(task.id);
        } });
      }

      const success = await postAction(route, { type: 'waive-review', taskId: review.id, reason: 'accept original plan' });
      expect(success.status).toBe(200);
      expect(cancelled).toEqual([cycle!.rework.id, cycle!.review.id]);
      expect((await svc.snapshot()).tasks.get(unrelatedRework.id)?.status).toBe('todo');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.each(['sync', 'async'] as const)('waive-review stays committed when first cancellation fails (%s)', async (failure) => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-waive-failure-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const p = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(p.id, 'system');
      await svc.completeTask(p.id, { summary: 'plan', metadata: { artifacts_path: '/x/plan', pt_decision: { needed: true, reason: 'r' } }, completedAt: Date.now() }, 'p', { boundTaskId: p.id });
      const review = await svc.createTask({ chainId: chain.id, title: 'review', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
      const issues = [{ severity: 'high' as const, title: 'x', detail: 'y', refs: ['1.1'], resolved: false }];
      await svc.recordReview(review.id, p.id, { verdict: 'fail', issues }, 'system');
      const cycle = (await svc.createReworkCycle({ sourceTaskId: p.id, reviewTaskId: review.id, reason: 'fix', issues,
        followup: { title: 'followup', assignee: 'pt', mode: 'review-plan', body: 'recheck' } }, 'system'))!;
      const attempted: string[] = [];
      const route = await routeFor(svc, null, undefined, undefined, { get: (id) => ({ cancel: () => {
        attempted.push(id);
        if (id === 'kbn-' + cycle.rework.id) {
          if (failure === 'sync') throw new Error('cancel unavailable');
          return Promise.reject(new Error('cancel unavailable'));
        }
      } }) });
      const result = await postAction(route, { type: 'waive-review', taskId: review.id, reason: 'accept plan' });
      expect(attempted).toEqual(['kbn-' + cycle.rework.id, 'kbn-' + cycle.review.id]);
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ kind: 'review/waived', committed: true,
        cancellationFailures: [{ taskId: cycle.rework.id, sessionId: 'kbn-' + cycle.rework.id, code: 'cancel-failed' }] });
      expect(result.body.warning).toMatch(/committed.*may still be running.*stop/i);
      const state = await svc.snapshot();
      expect(state.tasks.get(p.id)?.reviewStatus).toBe('waived');
      expect(state.tasks.get(cycle.rework.id)?.status).toBe('archived');
      expect(state.tasks.get(cycle.review.id)?.status).toBe('archived');
      expect(state.events.filter(e => e.kind === 'review/waived')).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('waive-review closes and cancels legacy rework and follow-up tasks without stored review links', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-waive-legacy-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const p = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(p.id, 'system');
      await svc.completeTask(p.id, { summary: 'plan', metadata: { artifacts_path: '/x/plan', pt_decision: { needed: true, reason: 'r' } }, completedAt: Date.now() }, 'p', { boundTaskId: p.id });
      const review = await svc.createTask({ chainId: chain.id, title: 'failed review', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
      const issues = [{ severity: 'high' as const, title: 'x', detail: 'y', refs: ['1.1'], resolved: false }];
      await svc.recordReview(review.id, p.id, { verdict: 'fail', issues }, 'system');
      const cycle = await svc.createReworkCycle({
        sourceTaskId: p.id, reviewTaskId: review.id, reason: 'review failed', issues,
        followup: { title: 'follow-up review', assignee: 'pt', mode: 'review-plan', body: 'recheck' },
      }, 'system');
      expect(cycle).not.toBeNull();

      const legacyEvents = new FileEventStore(dir).readAllSync().map((event) => {
        if (event.kind !== 'task/created' || event.taskId !== cycle!.rework.id) return event;
        const payload = { ...event.payload };
        delete payload['reworkReviewTaskId'];
        return { ...event, payload };
      });
      writeFileSync(join(dir, 'events.jsonl'), legacyEvents.map((event) => JSON.stringify(event)).join('\n') + '\n');

      const legacySvc = new KanbanService(new FileEventStore(dir));
      const before = await legacySvc.snapshot();
      expect(before.tasks.get(cycle!.rework.id)).not.toHaveProperty('reworkReviewTaskId');
      const cancelled: string[] = [];
      const agents = {
        get: (id: string) => id === 'kbn-' + cycle!.rework.id || id === 'kbn-' + cycle!.review.id
          ? { cancel: async () => {
            const state = await legacySvc.snapshot();
            const taskId = id.slice('kbn-'.length);
            expect(state.tasks.get(taskId)?.status).toBe('archived');
            cancelled.push(taskId);
          } }
          : undefined,
      };
      const route = await routeFor(legacySvc, null, undefined, undefined, agents);

      const result = await postAction(route, { type: 'waive-review', taskId: review.id, reason: 'accept legacy review result' });
      expect(result.status).toBe(200);
      expect(cancelled).toEqual([cycle!.rework.id, cycle!.review.id]);
      const state = await legacySvc.snapshot();
      expect(state.tasks.get(cycle!.rework.id)?.status).toBe('archived');
      expect(state.tasks.get(cycle!.review.id)?.status).toBe('archived');
      expect(state.events.find((event) => event.kind === 'review/waived')?.payload).toMatchObject({
        reworkTaskId: cycle!.rework.id,
        followupReviewTaskId: cycle!.review.id,
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects a matching legacy rework alongside a linked rework without appending or cancelling', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-waive-mixed-links-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const p = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(p.id, 'system');
      await svc.completeTask(p.id, { summary: 'plan', metadata: { artifacts_path: '/x/plan', pt_decision: { needed: true, reason: 'r' } }, completedAt: Date.now() }, 'p', { boundTaskId: p.id });
      const review = await svc.createTask({ chainId: chain.id, title: 'failed review', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
      await svc.recordReview(review.id, p.id, { verdict: 'fail', issues: [{ severity: 'high', title: 'x', detail: 'y', refs: ['1.1'], resolved: false }] }, 'system');
      const legacyRework = await svc.createReworkTask({ sourceTaskId: p.id, reviewTaskId: review.id, reason: 'legacy first' }, 'system');

      const legacyEvents = new FileEventStore(dir).readAllSync().map((event) => {
        if (event.kind !== 'task/created' || event.taskId !== legacyRework.id) return event;
        const payload = { ...event.payload };
        delete payload['reworkReviewTaskId'];
        return { ...event, payload };
      });
      writeFileSync(join(dir, 'events.jsonl'), legacyEvents.map((event) => JSON.stringify(event)).join('\n') + '\n');

      const replayedSvc = new KanbanService(new FileEventStore(dir));
      const linkedRework = await replayedSvc.createReworkTask({ sourceTaskId: p.id, reviewTaskId: review.id, reason: 'linked second' }, 'system');
      const before = await replayedSvc.snapshot();
      expect(before.tasks.get(legacyRework.id)).not.toHaveProperty('reworkReviewTaskId');
      expect(before.tasks.get(linkedRework.id)?.reworkReviewTaskId).toBe(review.id);
      const cancelled: string[] = [];
      const taskIds = new Set([legacyRework.id, linkedRework.id]);
      const agents = { get: (id: string) => {
        const taskId = id.slice('kbn-'.length);
        return taskIds.has(taskId) ? { cancel: async () => { cancelled.push(taskId); } } : undefined;
      } };
      const route = await routeFor(replayedSvc, null, undefined, undefined, agents);

      const result = await postAction(route, { type: 'waive-review', taskId: review.id, reason: 'reject ambiguous mixed records' });
      expect(result.status).toBe(409);
      const after = await replayedSvc.snapshot();
      expect(after.events).toEqual(before.events);
      expect(after.tasks.get(legacyRework.id)?.status).toBe('todo');
      expect(after.tasks.get(linkedRework.id)?.status).toBe('todo');
      expect(cancelled).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('serves board snapshot on GET /kanban/board', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      await svc.createTask({ chainId: chain.id, title: 't1', assignee: 'w', mode: 'kb' }, 'v');
      const route = await routeFor(svc);
      const { res, body } = mockRes();
      await route!.handler(mockReq('GET', '/kanban/board'), res);
      const data = JSON.parse(body());
      expect(data.tasks).toHaveLength(1);
      expect(data.tasks[0].title).toBe('t1');
      expect(data.chains[0].id).toBe(chain.id);
      expect(data.lastSeq).toBe(data.events.at(-1).seq);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('delete chain purges events and fires onChainDeleted hook (E/F)', async () => {
    const svc = new KanbanService(new FileEventStore(newTempDir('kb-http-del-')));
    const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
    await svc.createTask({ chainId: chain.id, title: 't', assignee: 'p', mode: 'openspec' }, 'v');
    const deleted: string[] = [];
    const route = await routeFor(svc, null, (id) => { deleted.push(id); });
    const r = await postAction(route!, { type: 'delete', chainId: chain.id });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true });
    expect(deleted).toEqual([chain.id]);
    const state = await svc.snapshot();
    expect(state.chains.size).toBe(0);
    expect(state.tasks.size).toBe(0);
    expect(state.events.length).toBe(0); // purge 物理移除全部链事件
  });

  it('blocks a task via POST /kanban/action', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const t = await svc.createTask({ chainId: chain.id, title: 't1', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(t.id, 'system'); // todo→running，block 才合法
      const route = await routeFor(svc);
      const { res, body } = mockRes();
      await route!.handler(mockReq('POST', '/kanban/action', JSON.stringify({ type: 'block', taskId: t.id, reason: 'GUI block' })), res);
      expect(JSON.parse(body())).toEqual({ ok: true });
      const state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('blocked');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('authenticates new V2 board writes using the actual target chain before any mutation', async () => {
    const dir = newTempDir('runtime-board-write-admission-');
    const fixture = contractFixture();
    try {
      const store = new FileEventStore(join(dir, 'events'));
      let service = new KanbanService(store, undefined, undefined, undefined, () => 'open');
      const approval = {
        ...fixture.index.approvals.get('approval-a')!, candidateDigest: fixture.policy.ref.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
      };
      const admission = approvedPolicyAdmission(fixture.policy, approval, 'open');
      const chain = await service.createChain({
        title: 'board writes', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
        executionContractVersion: 2, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
      }, 'human');
      await store.appendBatch([{
        chainId: chain.id, taskId: null, kind: 'chain/executing', payload: {}, author: 'system', at: Date.now(),
      }]);
      service = new KanbanService(store);
      const task = await seedV2TaskFact(service, {
        chainId: chain.id, id: 'board-write-task', title: 'worker', assignee: 'w', mode: 'execute',
      });
      const target = { kind: 'task' as const, chainId: chain.id, taskId: task.id };
      const round = await service.openRuntimeRound(target);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      });
      const original = service.snapshotSync().events;
      const payloads = [
        { type: 'block', taskId: task.id, reason: 'stop' },
        { type: 'block', taskId: task.id, chainId: 'unrelated-chain', reason: 'stop' },
        { type: 'unblock', taskId: task.id, reason: 'fixed', disposition: 'continue' },
        { type: 'waive-review', taskId: task.id, reason: 'requested' },
        { type: 'retry', taskId: task.id },
        { type: 'complete', taskId: task.id, summary: 'done' },
        { type: 'archive', taskId: task.id },
        { type: 'comment', taskId: task.id, body: 'note' },
        { type: 'rename', taskId: task.id, title: 'renamed' },
        { type: 'rename', taskId: [task.id], title: 'renamed' },
        { type: 'rename', chainId: chain.id, title: 'renamed' },
        { type: 'confirm-audit', chainId: chain.id },
        { type: 'confirm-merge', chainId: chain.id, reason: 'approved' },
        { type: 'reopen-chain', chainId: chain.id, reason: 'fixed' },
        { type: 'delete', chainId: chain.id },
        { type: 'delete', chainId: ` ${chain.id} ` },
        { type: 'delete', chainId: [chain.id] },
      ];
      const cases = [
        { connection: undefined, status: 503 },
        { connection: { browserPeer: { id: 'owner' }, admit: () => ({ rejection: 401 }) }, status: 401 },
        { connection: { browserPeer: { id: 'owner' }, admit: () => ({ rejection: 403 }) }, status: 403 },
        { connection: { browserPeer: { id: 'owner' }, admit: () => ({ peer: { id: 'other' } }) }, status: 403 },
        { connection: { browserPeer: { id: 'owner' }, operator: { id: 'other' }, admit: () => ({ peer: { id: 'other' } }) }, status: 403 },
        { connection: { browserPeer: { id: 'owner' }, admit: () => { throw new Error('unavailable'); } }, status: 503 },
        { connection: { browserPeer: { id: 'owner' }, admit: () => ({ peer: { id: 'owner' }, rejection: 499 }) }, status: 503 },
      ];
      for (const testCase of cases) {
        const route = await routeFor(service, undefined, undefined, undefined, undefined, testCase.connection);
        for (const payload of payloads) {
          const result = await postAction(route, payload);
          expect(result.status, `${payload.type} should reject missing or incorrect admission`).toBe(testCase.status);
          expect(service.snapshotSync().events).toEqual(original);
        }
      }
      const authorized = await routeFor(service, undefined, undefined, undefined, undefined, {
        browserPeer: { id: 'owner' }, admit: () => ({ peer: { id: 'owner' } }),
      });
      expect((await postAction(authorized, payloads[0])).status).toBe(200);
      expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('blocked');
      const replayed = new KanbanService(new FileEventStore(join(dir, 'events'))).snapshotSync();
      expect(replayed.tasks.get(task.id)?.status).toBe('blocked');
    } finally {
      await fixture.dispose();
    }
  });

  it('continues an epoch-bound V2 blocker through the admitted board disposition service', async () => {
    const dir = newTempDir('runtime-board-unblock-');
    const fixture = contractFixture();
    const priorBin = process.env.OCR_OCR_BIN;
    try {
      // The only environment obstacle with a verified release condition is the
      // OCR preflight: the service re-probes the executable and binds the proof
      // to the current facts. A generic environment obstacle is an
      // interruption, not a blocked card.
      const cli = join(dir, 'ocr-unavailable');
      writeFileSync(cli, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      process.env.OCR_OCR_BIN = cli;
      const store = new FileEventStore(join(dir, 'events'));
      let service = new KanbanService(store, undefined, undefined, undefined, () => 'open');
      const approval = {
        ...fixture.index.approvals.get('approval-a')!, candidateDigest: fixture.policy.ref.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
      };
      const admission = approvedPolicyAdmission(fixture.policy, approval, 'open');
      const chain = await service.createChain({
        title: 'board blocked disposition', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
        executionContractVersion: 2, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
      }, 'human');
      await store.appendBatch([{
        chainId: chain.id, taskId: null, kind: 'chain/executing', payload: {}, author: 'system', at: Date.now(),
      }]);
      service = new KanbanService(store);
      const task = await seedV2TaskFact(service, {
        chainId: chain.id, id: 'board-unblock-task', title: 'DT reviewer', assignee: 'dt', mode: 'review-impl',
      });
      const target = { kind: 'task' as const, chainId: chain.id, taskId: task.id };
      const round = await service.openRuntimeRound(target);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      // The OCR preflight blocker is recorded while the attempt is still
      // reserved: the review never started, so no session exists yet.
      await service.blockRuntimeTask(identity, 'review-tool-unavailable: ocr preflight unavailable',
        'environment-unavailable', { kind: 'ocr-preflight-unavailable', cwd: fixture.tempDir });
      const blocked = service.snapshotSync().tasks.get(task.id)!;
      expect(blocked.status).toBe('blocked');
      expect(blocked.blockedEpochId).toEqual(expect.any(String));

      const hostAgent = {
        id: identity.sessionId,
        status: 'running' as 'running' | 'idle',
        cancel: vi.fn(() => { hostAgent.status = 'idle'; }),
        whenIdle: vi.fn(async () => undefined),
      };
      bindRuntimeIdentity(hostAgent, identity);
      const host = {
        agents: {
          get: vi.fn((id: string) => id === identity.sessionId ? hostAgent : undefined),
          list: vi.fn(() => [hostAgent]),
          isOwnedBy: vi.fn(() => false),
        },
        terminals: {
          list: vi.fn(() => []),
          hasOwnerActivity: vi.fn(() => false),
          kill: vi.fn(async () => true),
        },
        subagents: {
          listDescendants: vi.fn(() => []),
        },
      };
      const admit = vi.fn(() => ({ peer: { id: 'owner' } }));
      const route = await routeFor(service, undefined, undefined, undefined, undefined, {
        browserPeer: { id: 'owner' }, admit,
      }, host);
      const request = {
        type: 'unblock', taskId: task.id, reason: 'verified continuation', disposition: 'continue',
        requestId: 'board-blocked-disposition-1', expectedBlockEpochId: blocked.blockedEpochId,
      };

      const missingBinding = await postAction(route, { ...request, requestId: '', expectedBlockEpochId: '' });
      expect(missingBinding.status).toBe(400);
      expect(hostAgent.cancel).not.toHaveBeenCalled();
      // The condition is not proven yet, so the board must not release the card.
      const unproven = await postAction(route, request);
      expect(unproven.status).toBe(409);
      expect(unproven.body).toMatchObject({ error: 'condition-unverified' });
      expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('blocked');
      expect(hostAgent.cancel).not.toHaveBeenCalled();

      // The OCR executable now responds, so the system re-probes it and the
      // release is bound to that exact proof.
      writeFileSync(cli, '#!/bin/sh\nprintf "1.13.1\\n"\n', { mode: 0o755 });
      const result = await postAction(route, request);
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ ok: true, disposition: 'continue' });
      expect(admit).toHaveBeenCalledTimes(3);
      expect(hostAgent.cancel).toHaveBeenCalledOnce();
      const afterFirst = service.snapshotSync();
      expect(afterFirst.tasks.get(task.id)?.status).toBe('ready');
      expect(afterFirst.runtime.rounds.size).toBe(2);
      expect(afterFirst.events.filter(event => event.kind === 'task/unblocked' && event.taskId === task.id)).toHaveLength(1);
      expect(afterFirst.events.filter(event => event.kind === 'runtime/round-opened'
        && event.payload['cause'] === 'blocked-disposition')).toHaveLength(1);
      expect(afterFirst.events.find(event => event.kind === 'task/unblocked' && event.taskId === task.id)
        ?.payload['runtimeDisposition']).toMatchObject({
        requestId: request.requestId, blockEpochId: blocked.blockedEpochId, peerId: 'owner',
        condition: { kind: 'ocr-preflight-available', version: '1.13.1', binPath: cli },
      });

      const replay = await postAction(route, request);
      expect(replay.status).toBe(200);
      expect(replay.body.roundId).toBe(result.body.roundId);
      expect(hostAgent.cancel).toHaveBeenCalledOnce();
      expect(service.snapshotSync().events).toHaveLength(afterFirst.events.length);
      const reusedRequestId = await postAction(route, { ...request, reason: 'different body' });
      expect(reusedRequestId.status).toBe(403);
      const staleEpoch = await postAction(route, {
        ...request, requestId: 'board-blocked-disposition-stale', expectedBlockEpochId: 'stale-epoch',
      });
      expect(staleEpoch.status).toBe(409);
      expect(hostAgent.cancel).toHaveBeenCalledOnce();
      expect(service.snapshotSync().events).toHaveLength(afterFirst.events.length);
      const reopened = new KanbanService(new FileEventStore(join(dir, 'events'))).snapshotSync();
      expect(reopened.tasks.get(task.id)?.status).toBe('ready');
      expect(reopened.events.filter(event => event.kind === 'task/unblocked' && event.taskId === task.id)).toHaveLength(1);
    } finally {
      if (priorBin === undefined) delete process.env.OCR_OCR_BIN;
      else process.env.OCR_OCR_BIN = priorBin;
      await fixture.dispose();
    }
  });

  it('continues one interrupted V2 task once through the controlled board entry', async () => {
    const dir = newTempDir('runtime-board-continue-');
    const fixture = contractFixture();
    const svc = new KanbanService(
      new FileEventStore(join(dir, 'events')), undefined, undefined, undefined, () => 'open',
    );
    try {
      const git = (...args: string[]) => execFileSync('git', ['-C', fixture.tempDir, ...args], { encoding: 'utf8' }).trim();
      git('init', '--quiet', '-b', 'main');
      git('config', 'user.name', 'test');
      git('config', 'user.email', 'test@example.invalid');
      fixture.write('baseline.txt', 'approved baseline\n');
      git('add', 'baseline.txt');
      git('commit', '--quiet', '-m', 'baseline');
      const baseSha = git('rev-parse', 'HEAD');
      const policyBody = { ...fixture.policy.body, repo: { ...fixture.policy.body.repo, baselineSha: baseSha } };
      const policy = { ...fixture.policy, body: policyBody, ref: { ...fixture.policy.ref, digest: canonicalDigest(policyBody) } };
      const approval = {
        ...fixture.index.approvals.get('approval-a')!,
        candidateDigest: policy.ref.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
      };
      const admitted = approvedPolicyAdmission(policy, approval, 'open');
      const chain = await svc.createChain({
        title: 'board continue', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
        executionContractVersion: 2, v2Admission: admitted.v2Admission,
        approvedPolicy: admitted.approvedPolicy,
      }, 'human');
      const card = await svc.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
      }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      const task = await seedV2TaskFact(svc, {
        chainId: chain.id, id: 'continue-d-fixture', title: 'D', assignee: 'd', mode: 'execute',
      });
      const target = { kind: 'task' as const, chainId: chain.id, taskId: task.id };
      const round = await svc.openRuntimeRound(target);
      const identity = await svc.reserveRuntimeAttempt(target, round.id);
      const anchor = await prepareDeliveryWorktree({
        chainId: chain.id, taskId: task.id, repoDir: fixture.tempDir,
        storageDir: join(dir, 'storage'), baseSha, sourceTaskId: null,
      });
      await svc.bindRuntimeDeliveryAnchor(identity, anchor);
      await svc.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      });
      const interruption = {
        id: 'board-interruption', identity, target, code: 'user-cancelled' as const,
        category: 'environment-unavailable' as const, source: 'host' as const,
        confidence: 'verified' as const, detail: 'user cancelled', evidenceRefs: [],
      };
      await svc.interruptRuntime(identity, interruption);
      const continuationHost = {
        agents: { get: () => undefined, list: () => [], isOwnedBy: () => false },
        jobs: { list: () => [], kill: () => 'already-finished' as const, wait: async (id: string) => ({ id, status: 'completed' }) },
        subagents: { listDescendants: async () => [] },
      };
      const route = await routeFor(svc, undefined, undefined, undefined, undefined, {
        browserPeer: { id: 'owner-browser' }, admit: () => ({ peer: { id: 'owner-browser' } }),
      }, continuationHost);
      const snapshot = mockRes();
      await route!.handler(mockReq('GET', '/kanban/board'), snapshot.res);
      const wire = JSON.parse(snapshot.body());
      expect(wire.runtime.adoptedChains).toContainEqual([chain.id, expect.any(Object)]);
      expect(wire.runtime.interruptions).toContainEqual([interruption.id, interruption]);
      const request = {
        type: 'continue', requestId: 'board-request-1', target,
        expectedInterruptionId: interruption.id, continuationNote: '',
        actor: 'v',
      };

      const noAdmission = await routeFor(svc);
      const deniedAdmission = await routeFor(svc, undefined, undefined, undefined, undefined, {
        browserPeer: { id: 'owner-browser' }, admit: () => ({ rejection: 403 }),
      });
      const otherPeer = await routeFor(svc, undefined, undefined, undefined, undefined, {
        browserPeer: { id: 'owner-browser' }, admit: () => ({ peer: { id: 'other-browser' } }),
      });
      expect((await postAction(noAdmission, { ...request, actor: 'human' })).status).toBe(503);
      expect((await postAction(deniedAdmission, { ...request, actor: 'human' })).status).toBe(403);
      expect((await postAction(otherPeer, { ...request, actor: 'human' })).status).toBe(403);
      expect((await svc.snapshot()).runtime.rounds.size).toBe(1);
      expect((await svc.snapshot()).tasks.get(task.id)?.status).toBe('interrupted');
      const results = await Promise.all(Array.from({ length: 10 }, () => postAction(route, request)));

      expect(results.every(result => result.status === 200)).toBe(true);
      expect(new Set(results.map(result => result.body.roundId)).size).toBe(1);
      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)?.status).toBe('ready');
      expect(state.events.filter(event => event.kind === 'runtime/continue-requested'
        && event.payload['expectedInterruptionId'] === interruption.id)).toHaveLength(1);
      expect(state.events.filter(event => event.kind === 'runtime/round-opened'
        && event.payload['previousRoundId'] === round.id)).toHaveLength(1);
      expect(state.events.some(event => event.kind === 'task/unblocked' && event.taskId === task.id)).toBe(false);

      const duplicateWithNewRequestId = await postAction(route, {
        ...request, requestId: 'board-request-2',
      });
      expect(duplicateWithNewRequestId.status).toBe(409);
      expect((await svc.snapshot()).runtime.rounds.size).toBe(2);
    } finally {
      await fixture.dispose();
    }
  });

  it('does not let ordinary runtime continue bypass a real blocked task', async () => {
    const dir = newTempDir('runtime-board-blocked-');
    const fixture = contractFixture();
    const svc = new KanbanService(
      new FileEventStore(join(dir, 'events')), undefined, undefined, undefined, () => 'open',
    );
    try {
      const approval = {
        ...fixture.index.approvals.get('approval-a')!,
        candidateDigest: fixture.policy.ref.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
      };
      const admitted = approvedPolicyAdmission(fixture.policy, approval, 'open');
      const chain = await svc.createChain({
        title: 'blocked V2 chain', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
        executionContractVersion: 2, v2Admission: admitted.v2Admission,
        approvedPolicy: admitted.approvedPolicy,
      }, 'human');
      const card = await svc.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
      }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      const task = await seedV2TaskFact(svc, {
        chainId: chain.id, id: 'blocked-d-fixture', title: 'Blocked D', assignee: 'd', mode: 'execute',
      });
      await svc.claimTask(task.id, 'system');
      await svc.blockTask(task.id, 'approval required', 'human');
      const route = await routeFor(svc, undefined, undefined, undefined, undefined, {
        browserPeer: { id: 'owner-browser' }, admit: () => ({ peer: { id: 'owner-browser' } }),
      });

      const result = await postAction(route, {
        type: 'continue', requestId: 'blocked-continue', actor: 'human',
        target: { kind: 'task', chainId: chain.id, taskId: task.id },
        expectedInterruptionId: 'not-a-runtime-interruption',
      });

      expect(result.status).toBe(409);
      expect(result.body).toMatchObject({ error: 'real-blocker' });
      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)?.status).toBe('blocked');
      expect(state.runtime.rounds.size).toBe(0);
    } finally {
      await fixture.dispose();
    }
  });

  it('keeps legacy targets read-only through the board continue action', async () => {
    const dir = newTempDir('runtime-board-legacy-');
    const svc = new KanbanService(new FileEventStore(join(dir, 'events')));
    const chain = await svc.createChain({ title: 'legacy chain', ownerSessionId: 'owner' }, 'human');
    const route = await routeFor(svc, undefined, undefined, undefined, undefined, {
      browserPeer: { id: 'owner-browser' }, admit: () => ({ peer: { id: 'owner-browser' } }),
    });

    const result = await postAction(route, {
      type: 'continue', requestId: 'legacy-continue',
      target: { kind: 'task', chainId: chain.id, taskId: 't_legacy' },
      expectedInterruptionId: 'legacy-interruption',
    });

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ error: 'historical-target' });
    expect((await svc.snapshot()).runtime.rounds.size).toBe(0);
  });

  it('does not reopen a completed V2 task through the board continue action', async () => {
    const dir = newTempDir('runtime-board-done-');
    const fixture = contractFixture();
    const svc = new KanbanService(
      new FileEventStore(join(dir, 'events')), undefined, undefined, undefined, () => 'open',
    );
    try {
      const approval = {
        ...fixture.index.approvals.get('approval-a')!,
        candidateDigest: fixture.policy.ref.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
      };
      const admitted = approvedPolicyAdmission(fixture.policy, approval, 'open');
      const chain = await svc.createChain({
        title: 'done V2 chain', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
        executionContractVersion: 2, v2Admission: admitted.v2Admission,
        approvedPolicy: admitted.approvedPolicy,
      }, 'human');
      const card = await svc.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
      }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      const task = await svc.createTask({ chainId: chain.id, title: 'W external', assignee: 'w', mode: 'external' }, 'v');
      await svc.claimTask(task.id, 'system');
      await svc.completeTask(task.id, { summary: 'done', metadata: {}, completedAt: Date.now() }, 'w', { boundTaskId: task.id });
      expect((await svc.snapshot()).tasks.get(task.id)?.status).toBe('done');
      const route = await routeFor(svc, undefined, undefined, undefined, undefined, {
        browserPeer: { id: 'owner-browser' }, admit: () => ({ peer: { id: 'owner-browser' } }),
      });

      const result = await postAction(route, {
        type: 'continue', requestId: 'done-continue',
        target: { kind: 'task', chainId: chain.id, taskId: task.id },
        expectedInterruptionId: 'stale-interruption',
      });

      expect(result.status).toBe(409);
      expect(result.body).toMatchObject({ error: 'terminal-target' });
      expect((await svc.snapshot()).tasks.get(task.id)?.status).toBe('done');
    } finally {
      await fixture.dispose();
    }
  });

  it('does not register when webServer absent (CLI/headless)', () => {
    const fakeCtx = { get: () => undefined } as never; // 无 webServer 服务
    expect(() => registerKanbanHttp(fakeCtx, { service: {} } as unknown as KanbanProvider, stubConfigProvider(), stubLlm())).not.toThrow();
  });

  // 回归：插件热重载后旧实例的 /kanban prefix 路由若留在宿主路由表里，新实例注册同路径即撞
  // "webserver: duplicate prefix route /kanban"，整条插件激活失败。路由必须随 fiber 卸载注销。
  it('route registration is released on plugin unload, so a reload can re-register /kanban', () => {
    const webServer = stubWebServer();
    const provider = { service: {} } as unknown as KanbanProvider;
    const first = stubEffectCtx({ webServer });
    registerKanbanHttp(first.ctx, provider, stubConfigProvider(), stubLlm());
    expect(webServer.paths.has('/kanban')).toBe(true);

    // 插件卸载：fiber effect 的 disposer 执行 → 路由从宿主表注销
    for (const dispose of first.disposers) dispose();
    expect(webServer.paths.has('/kanban')).toBe(false);

    // 新实例重新挂载同一路径不再撞 duplicate
    const second = stubEffectCtx({ webServer });
    expect(() => registerKanbanHttp(second.ctx, provider, stubConfigProvider(), stubLlm())).not.toThrow();
    expect(webServer.paths.has('/kanban')).toBe(true);
  });

  // 回归：上一实例的 disposer 丢失时，它的路由条目会永久留在宿主表里（无人回收），
  // 新实例注册同路径必撞 duplicate prefix route → 整个插件激活失败。dsh-swarm 独占 /kanban，
  // 故接管无主标记的孤儿条目，让热重载不依赖宿主重启即可自愈。
  it('reclaims an orphan /kanban route left by an instance whose disposer never ran', () => {
    const webServer = stubWebServer();
    const provider = { service: {} } as unknown as KanbanProvider;
    // 旧实例的条目：带本插件 owner 标记（当前代码路径），disposer 已丢失
    webServer.prefixes.set('/kanban', { kind: 'prefix', path: '/kanban', owner: '@joekytc/dsh-swarm', handler: () => {} });

    const { ctx } = stubEffectCtx({ webServer });
    expect(() => registerKanbanHttp(ctx, provider, stubConfigProvider(), stubLlm())).not.toThrow();
    expect(webServer.paths.has('/kanban')).toBe(true);
  });

  it('does not reclaim a /kanban route owned by another plugin', () => {
    const webServer = stubWebServer();
    const provider = { service: {} } as unknown as KanbanProvider;
    webServer.prefixes.set('/kanban', { kind: 'prefix', path: '/kanban', owner: 'other-plugin', handler: () => {} });

    const { ctx } = stubEffectCtx({ webServer });
    expect(() => registerKanbanHttp(ctx, provider, stubConfigProvider(), stubLlm())).toThrow(/duplicate prefix route/);
  });

  it('does not reclaim an unmarked /kanban route whose handler is not this plugin', () => {
    const webServer = stubWebServer();
    const provider = { service: {} } as unknown as KanbanProvider;
    // 无 owner 标记、handler 也不是本插件的条目：与本插件无关，不得删除
    webServer.prefixes.set('/kanban', { kind: 'prefix', path: '/kanban', handler: () => {} });

    const { ctx } = stubEffectCtx({ webServer });
    expect(() => registerKanbanHttp(ctx, provider, stubConfigProvider(), stubLlm())).toThrow(/duplicate prefix route/);
  });

  it('does not swallow a non-duplicate registration error', () => {
    const webServer = stubWebServer();
    const provider = { service: {} } as unknown as KanbanProvider;
    webServer.register = () => { throw new Error('webserver: route handler rejected'); };

    const { ctx } = stubEffectCtx({ webServer });
    expect(() => registerKanbanHttp(ctx, provider, stubConfigProvider(), stubLlm())).toThrow(/route handler rejected/);
  });

  it('validates and records a human comment action', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const t = await svc.createTask({ chainId: chain.id, title: 't1', assignee: 'w', mode: 'kb' }, 'v');
      const route = await routeFor(svc);
      const result = await postAction(route, { type: 'comment', taskId: t.id, body: '请补充失败路径' });
      expect(result.status).toBe(200);
      expect(result.body).toEqual({ ok: true });
      expect((await svc.snapshot()).events.at(-1)?.kind).toBe('task/commented');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('records a human complete action with summary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const t = await svc.createTask({ chainId: chain.id, title: 't1', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(t.id, 'system');
      const route = await routeFor(svc);
      const result = await postAction(route, { type: 'complete', taskId: t.id, summary: 'GUI done', metadata: { note: 'x', kb_url: 'http://x', page_path: '/kb/x' } });
      expect(result.status).toBe(200);
      expect(result.body).toEqual({ ok: true });
      expect((await svc.snapshot()).tasks.get(t.id)!.status).toBe('done');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('dispatches retry for a failed task through the runner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const t = await svc.createTask({ chainId: chain.id, title: 't1', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(t.id, 'system');
      await svc.failTask(t.id, 'boom', 'system');
      const runTask = vi.fn(async () => {});
      const route = await routeFor(svc, { runTask });
      const result = await postAction(route, { type: 'retry', taskId: t.id });
      expect(result.status).toBe(200);
      expect(result.body).toEqual({ ok: true });
      expect(runTask).toHaveBeenCalledWith(t.id);
      expect((await svc.snapshot()).tasks.get(t.id)!.status).toBe('failed'); // claim 由 runner 异步执行
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects retry for non-failed tasks with a friendly error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const t = await svc.createTask({ chainId: chain.id, title: 't1', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(t.id, 'system'); // running，非 failed
      const runTask = vi.fn(async () => {});
      const result = await postAction(await routeFor(svc, { runTask }), { type: 'retry', taskId: t.id });
      expect(result.status).toBe(409);
      expect(result.body.error).toContain('invalid state');
      expect(result.body.error).toContain('running');
      expect(runTask).not.toHaveBeenCalled();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects retry with a friendly error when the dispatcher runner is not ready', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const t = await svc.createTask({ chainId: chain.id, title: 't1', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(t.id, 'system');
      await svc.failTask(t.id, 'boom', 'system');
      const result = await postAction(await routeFor(svc), { type: 'retry', taskId: t.id });
      expect(result.status).toBe(503);
      expect(result.body.error).toContain('dispatcher not ready');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects retry for an unknown task with 404', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const runTask = vi.fn(async () => {});
      const result = await postAction(await routeFor(svc, { runTask }), { type: 'retry', taskId: 't_does_not_exist' });
      expect(result.status).toBe(404);
      expect(result.body.error).toContain('unknown task');
      expect(runTask).not.toHaveBeenCalled();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });


  it('confirms chain audit via POST /kanban/action {type:confirm-audit, chainId}', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      await svc.auditWarning(chain.id, [{ source: 's', detail: 'd', paths: ['p'] }], 'system');
      const route = await routeFor(svc);
      const ok = await postAction(route, { type: 'confirm-audit', chainId: chain.id });
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ ok: true });
      const state = await svc.snapshot();
      expect(state.events.at(-1)?.kind).toBe('chain/audit-confirmed');
      expect(state.auditWarnings.get(chain.id)!.confirmedAt).toBeTruthy();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects confirm-audit without chainId', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const route = await routeFor(svc);
      const res = await postAction(route, { type: 'confirm-audit' });
      expect(res.status).toBe(400);
      expect(res.body.error).toContain('chainId required');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('retries V2 closeout without recording a new human merge confirmation', async () => {
    const confirmMerge = vi.fn();
    const state = {
      chains: new Map([['chain', { status: 'awaiting-merge-confirm', executionContractVersion: 2 }]]),
      tasks: new Map(), runtime: { adoptedChains: new Map() },
    };
    const svc = {
      snapshot: async () => state,
      snapshotSync: () => state,
      confirmMerge,
    } as unknown as KanbanService;
    const merge = vi.fn(async () => 'merged' as const);
    const route = await routeFor(svc, undefined, undefined, merge, undefined, {
      operator: { id: 'operator' }, admit: () => ({ peer: { id: 'operator' } }),
    });
    const response = await postAction(route, { type: 'retry-closeout', chainId: 'chain' });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, result: 'merged' });
    expect(merge).toHaveBeenCalledWith('chain');
    expect(confirmMerge).not.toHaveBeenCalled();
  });

  it.each([
    { status: 'completed', executionContractVersion: 2 },
    { status: 'awaiting-merge-confirm', executionContractVersion: null },
  ])('rejects closeout retry for non-awaiting or legacy chains', async chain => {
    const state = { chains: new Map([['chain', chain]]), tasks: new Map(), runtime: { adoptedChains: new Map() } };
    const svc = { snapshot: async () => state, snapshotSync: () => state } as unknown as KanbanService;
    const merge = vi.fn(async () => 'merged' as const);
    const route = await routeFor(svc, undefined, undefined, merge, undefined, {
      operator: { id: 'operator' }, admit: () => ({ peer: { id: 'operator' } }),
    });
    const response = await postAction(route, { type: 'retry-closeout', chainId: 'chain' });
    expect(response.status).toBe(409);
    expect(merge).not.toHaveBeenCalled();
  });

  it('returns an error when the closeout retry remains blocked', async () => {
    const state = {
      chains: new Map([['chain', { status: 'awaiting-merge-confirm', executionContractVersion: 2 }]]),
      tasks: new Map(), runtime: { adoptedChains: new Map() },
    };
    const svc = {
      snapshot: async () => state,
      snapshotSync: () => state,
    } as unknown as KanbanService;
    const route = await routeFor(svc, undefined, undefined, async () => 'failed', undefined, {
      operator: { id: 'operator' }, admit: () => ({ peer: { id: 'operator' } }),
    });
    const response = await postAction(route, { type: 'retry-closeout', chainId: 'chain' });
    expect(response.status).toBe(409);
    expect(response.body.error).toContain('closeout remains incomplete');
  });

  it.each([true, false])('requires the authenticated browser peer for V2 retry (adopted=%s)', async adopted => {
    const state = {
      chains: new Map([['chain', { status: 'awaiting-merge-confirm', executionContractVersion: 2 }]]),
      tasks: new Map(),
      runtime: { adoptedChains: new Map(adopted ? [['chain', { deliveryAnchorVersion: 1 }]] : []) },
    };
    const svc = { snapshot: async () => state, snapshotSync: () => state } as unknown as KanbanService;
    const merge = vi.fn(async () => 'merged' as const);
    const route = await routeFor(svc, undefined, undefined, merge, undefined, {
      operator: { id: 'operator' }, admit: () => ({ peer: { id: 'other' } }),
    });
    const response = await postAction(route, { type: 'retry-closeout', chainId: 'chain' });
    expect(response.status).toBe(403);
    expect(merge).not.toHaveBeenCalled();
  });

  it('requires an authenticated browser peer for the legacy confirmation route', async () => {
    const state = {
      chains: new Map([['chain', { status: 'awaiting-merge-confirm', executionContractVersion: 2 }]]),
      tasks: new Map(), runtime: { adoptedChains: new Map() },
    };
    const svc = { snapshot: async () => state, snapshotSync: () => state } as unknown as KanbanService;
    const merge = vi.fn(async () => 'merged' as const);
    const route = await routeFor(svc, undefined, undefined, merge, undefined, {
      operator: { id: 'operator' }, admit: () => ({ peer: { id: 'other' } }),
    });
    const response = await postAction(route, { type: 'confirm-merge', chainId: 'chain', reason: 'reviewed' });
    expect(response.status).toBe(403);
    expect(merge).not.toHaveBeenCalled();
  });

  it('confirm-merge requires a reason, records it, and completes only after the injected merge succeeds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-merge-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await awaitingMergeService(svc);
      const merge = vi.fn(async (chainId: string) => { await svc.completeChainMerge(chainId); return 'merged' as const; });
      const route = await routeFor(svc, undefined, undefined, merge);
      let res = await postAction(route, { type: 'confirm-merge', chainId: chain.id });
      expect(res.status).toBe(400);
      expect(merge).not.toHaveBeenCalled();
      res = await postAction(route, { type: 'confirm-merge', chainId: chain.id, reason: 'reviewed diff' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ ok: true, result: 'merged' });
      const state = await svc.snapshot();
      expect(state.events.filter((event) => event.kind === 'chain/merge-confirmed').map((event) => event.payload.reason)).toEqual(['reviewed diff']);
      expect(state.chains.get(chain.id)?.status).toBe('completed');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('confirm-merge coalesces concurrent requests for one chain into a single merge execution', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-merge-flight-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await awaitingMergeService(svc);
      const merge = vi.fn(async (chainId: string) => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        await svc.completeChainMerge(chainId);
        return 'merged' as const;
      });
      const route = await routeFor(svc, undefined, undefined, merge);
      const [a, b] = await Promise.all([
        postAction(route, { type: 'confirm-merge', chainId: chain.id, reason: 'first review' }),
        postAction(route, { type: 'confirm-merge', chainId: chain.id, reason: 'duplicate click' }),
      ]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect(merge).toHaveBeenCalledTimes(1);
      expect((await svc.snapshot()).events.filter((event) => event.kind === 'chain/merge-confirmed')).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('confirm-merge failure leaves chain awaiting and permits a later human retry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-merge-retry-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await awaitingMergeService(svc);
      let attempt = 0;
      const merge = vi.fn(async (chainId: string) => {
        attempt++;
        if (attempt === 1) return 'failed' as const;
        await svc.completeChainMerge(chainId);
        return 'merged' as const;
      });
      const route = await routeFor(svc, undefined, undefined, merge);
      const failed = await postAction(route, { type: 'confirm-merge', chainId: chain.id, reason: 'first review' });
      expect(failed.status).toBe(409);
      expect((await svc.snapshot()).chains.get(chain.id)?.status).toBe('awaiting-merge-confirm');
      const retry = await postAction(route, { type: 'confirm-merge', chainId: chain.id, reason: 'rechecked after repair' });
      expect(retry.status).toBe(200);
      expect(merge).toHaveBeenCalledTimes(2);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('binds a legacy chain owner SessionId only through admitted browser action', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-owner-session-bind-'));
    try {
      const svc = new KanbanService(new FileEventStore(join(dir, 'events')));
      const chain = await svc.createChain({
        title: '【需求】指定旧链', ownerSessionId: 'session_main',
      }, 'human');
      const browserPeer = { id: 'browser-peer' };
      const admittedRoute = await routeFor(svc, undefined, undefined, undefined, undefined, {
        browserPeer,
        admit: () => ({ peer: browserPeer }),
      });
      const mismatchedRoute = await routeFor(svc, undefined, undefined, undefined, undefined, {
        browserPeer,
        admit: () => ({ peer: { id: 'different-peer' } }),
      });
      const payload = {
        type: 'bind-owner-session',
        chainId: chain.id,
        expectedTitle: chain.title,
        expectedOwnerSessionId: 'session_main',
        sessionId: 'session-real-main',
      };

      const denied = await postAction(await routeFor(svc), payload);
      expect(denied.status).toBe(503);
      const mismatched = await postAction(mismatchedRoute, payload);
      expect(mismatched.status).toBe(403);
      expect((await svc.snapshot()).chains.get(chain.id)?.ownerSessionId).toBe('session_main');

      const linked = await postAction(admittedRoute, payload);
      expect(linked).toEqual({ status: 200, body: { ok: true } });
      expect((await svc.snapshot()).chains.get(chain.id)?.ownerSessionId).toBe('session-real-main');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('renames a chain and a task via POST /kanban/action {type:rename}', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: '【需求】旧', ownerSessionId: 's' }, 'human');
      const t = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'w', mode: 'kb' }, 'v');
      const route = await routeFor(svc);
      const r1 = await postAction(route, { type: 'rename', chainId: chain.id, title: '【需求】新' });
      expect(r1.status).toBe(200);
      expect(r1.body).toEqual({ ok: true });
      const r2 = await postAction(route, { type: 'rename', taskId: t.id, title: 'p-新' });
      expect(r2.status).toBe(200);
      const state = await svc.snapshot();
      expect(state.chains.get(chain.id)!.title).toBe('【需求】新');
      expect(state.tasks.get(t.id)!.title).toBe('p-新');
      expect(state.events.at(-1)?.kind).toBe('task/renamed');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects rename without chainId/taskId or with empty title', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const route = await routeFor(svc);
      const r1 = await postAction(route, { type: 'rename', title: 'x' });
      expect(r1.status).toBe(400);
      expect(r1.body.error).toContain('chainId or taskId');
      const r2 = await postAction(route, { type: 'rename', chainId: 'ch_x', title: '   ' });
      expect(r2.status).toBe(400);
      expect(r2.body.error).toContain('title required');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects unknown actions and empty required fields', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const t = await svc.createTask({ chainId: chain.id, title: 't1', assignee: 'w', mode: 'kb' }, 'v');
      const route = await routeFor(svc);
      expect((await postAction(route, { type: 'nope', taskId: t.id })).body.error).toContain('unknown action');
      expect((await postAction(route, { type: 'block', taskId: t.id, reason: '  ' })).body.error).toContain('reason required');
      expect((await postAction(route, { type: 'complete', taskId: t.id, summary: '' })).body.error).toContain('summary required');
      expect((await postAction(route, { type: 'comment', taskId: t.id, body: '' })).body.error).toContain('body required');
      expect((await postAction(route, { type: 'archive' })).body.error).toContain('taskId required');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

function configRoute(svc: KanbanService): { route: { handler(req: IncomingMessage, res: ServerResponse): Promise<void> }; cp: ConfigProvider; dir: string } {
  const dir = newTempDir('cfg-route-');
  const cp = stubConfigProvider(dir);
  const llm: LlmRuntimeLike = {
    listProviders: () => [{ id: 'openai', name: 'OpenAI' }],
    listModels: async () => [{ id: 'gpt-test', name: 'GPT Test' }],
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'high', name: 'High' }] } }),
  };
  let route: { handler(req: IncomingMessage, res: ServerResponse): Promise<void> } | undefined;
  const webServerObj = { register(r: { handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) { route = r; return () => {}; } };
  const { ctx: fakeCtx } = stubEffectCtx({ webServer: webServerObj });
  registerKanbanHttp(fakeCtx, { service: svc } as never, cp, llm);
  return { route: route!, cp, dir };
}

describe('config HTTP', () => {
  it('GET /kanban/config 返回 effective + sources', async () => {
    const dir = newTempDir('cfg-http-');
    const svc = new KanbanService(new FileEventStore(dir));
    const { route } = configRoute(svc);
    const { res, body } = mockRes();
    await route.handler(mockReq('GET', '/kanban/config'), res);
    expect(res.statusCode).toBe(200);
    const d = JSON.parse(body());
    expect(d.effective.wikiVault.baseUrl).toBe('http://10.0.0.1:3000');
    expect(d.sources['wikiVault.baseUrl']).toBe('inherited');
  });

  it('PUT /kanban/config 非法 baseUrl → 400 + fields', async () => {
    const dir = newTempDir('cfg-http-');
    const svc = new KanbanService(new FileEventStore(dir));
    const { route } = configRoute(svc);
    const { res, body } = mockRes();
    await route.handler(mockReq('PUT', '/kanban/config', JSON.stringify({ wikiVault: { baseUrl: 'bad', pagePrefix: 'x/' }, roles: { models: {} } })), res);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(body()).fields).toContain('wikiVault.baseUrl');
  });

  it('PUT /kanban/config 模型组合与 LLM 目录不匹配 → 400 + 明细（保存口堵源头）', async () => {
    const dir = newTempDir('cfg-http-');
    const svc = new KanbanService(new FileEventStore(dir));
    const { route, cp } = configRoute(svc);
    const { res, body } = mockRes();
    const snap = { wikiVault: { baseUrl: 'http://9.9.9.9:1', pagePrefix: 'projects/' }, roles: { models: { w: { provider: 'openai', model: 'no-such-model', reasoningEffort: 'high' } } } };
    await route.handler(mockReq('PUT', '/kanban/config', JSON.stringify(snap)), res);
    expect(res.statusCode).toBe(400);
    const fields = JSON.parse(body()).fields as string[];
    expect(fields.some((f) => f.includes('no-such-model'))).toBe(true);
    // 拒绝保存 → 配置不落盘（热生效读取仍为旧值）
    expect(cp.getEffective().roles.models?.w).toBeUndefined();
  });

  it('PUT /kanban/config 合法模型组合 → 200 热生效', async () => {
    const dir = newTempDir('cfg-http-');
    const svc = new KanbanService(new FileEventStore(dir));
    const { route, cp } = configRoute(svc);
    const { res } = mockRes();
    const snap = { wikiVault: { baseUrl: 'http://9.9.9.9:1', pagePrefix: 'projects/' }, roles: { models: { w: { provider: 'openai', model: 'gpt-test', reasoningEffort: 'high' } } } };
    await route.handler(mockReq('PUT', '/kanban/config', JSON.stringify(snap)), res);
    expect(res.statusCode).toBe(200);
    expect(cp.getEffective().roles.models?.w?.model).toBe('gpt-test');
  });

  it('PUT /kanban/config 带降级链 → effective 热生效；死降级组合 → 400 拦截', async () => {
    const svc = new KanbanService(new FileEventStore(newTempDir('cfg-http-')));
    const { route, cp } = configRoute(svc);
    const ok = { wikiVault: { baseUrl: 'http://9.9.9.9:1', pagePrefix: 'projects/' }, roles: { models: { w: { provider: 'openai', model: 'gpt-test', reasoningEffort: 'high', fallbacks: [{ provider: 'openai', model: 'gpt-test' }] } } } };
    const r1 = mockRes();
    await route.handler(mockReq('PUT', '/kanban/config', JSON.stringify(ok)), r1.res);
    expect(r1.res.statusCode).toBe(200);
    expect(cp.getEffective().roles.models?.w?.fallbacks).toEqual([{ provider: 'openai', model: 'gpt-test', reasoningEffort: 'high' }]);

    const dead = { wikiVault: ok.wikiVault, roles: { models: { w: { ...ok.roles.models.w, fallbacks: [{ provider: 'openai', model: 'no-such-model', reasoningEffort: 'high' }] } } } };
    const r2 = mockRes();
    await route.handler(mockReq('PUT', '/kanban/config', JSON.stringify(dead)), r2.res);
    expect(r2.res.statusCode).toBe(400);
    expect((JSON.parse(r2.body()).fields as string[]).some((f) => f.includes('no-such-model'))).toBe(true);
    // 400 → 上一条降级链不被半套覆盖
    expect(cp.getEffective().roles.models?.w?.fallbacks).toEqual([{ provider: 'openai', model: 'gpt-test', reasoningEffort: 'high' }]);
  });

  it('PUT /kanban/config 未带 fallbacks 字段（旧客户端）→ 回填当前链不清空；GET 快照含 chainFallback', async () => {
    const svc = new KanbanService(new FileEventStore(newTempDir('cfg-http-')));
    const { route, cp } = configRoute(svc);
    // 先经服务层配好一条降级链
    cp.applyOverride({
      ...cp.snapshot().effective,
      roles: { models: { w: { provider: 'openai', model: 'gpt-test', reasoningEffort: 'high', fallbacks: [{ provider: 'openai', model: 'gpt-test', reasoningEffort: 'high' }] } } },
    });
    const staleBody = { wikiVault: { baseUrl: 'http://9.9.9.9:1', pagePrefix: 'projects/' }, roles: { models: { w: { provider: 'openai', model: 'gpt-test', reasoningEffort: 'high' } } } };
    const r = mockRes();
    await route.handler(mockReq('PUT', '/kanban/config', JSON.stringify(staleBody)), r.res);
    expect(r.res.statusCode).toBe(200);
    expect(cp.getEffective().roles.models?.w?.fallbacks).toEqual([{ provider: 'openai', model: 'gpt-test', reasoningEffort: 'high' }]);
    const get = mockRes();
    await route.handler(mockReq('GET', '/kanban/config'), get.res);
    const d = JSON.parse(get.body());
    expect(d.effective.chainFallback).toEqual({ provider: '', model: '', reasoningEffort: 'high' });
    expect(d.effective.roles.models.w.fallbacks).toEqual([{ provider: 'openai', model: 'gpt-test', reasoningEffort: 'high' }]);
  });

  it('PUT /kanban/config 合法 → 200 ok + 热生效 + GET 可见', async () => {
    const dir = newTempDir('cfg-http-');
    const svc = new KanbanService(new FileEventStore(dir));
    const { route } = configRoute(svc);
    const put = await (() => {
      const { res, body } = mockRes();
      return route.handler(mockReq('PUT', '/kanban/config', JSON.stringify({ wikiVault: { baseUrl: 'http://9.9.9.9:1', pagePrefix: 'projects/' }, roles: { models: {} } })), res).then(() => ({ status: res.statusCode, body: JSON.parse(body()) }));
    })();
    expect(put.status).toBe(200);
    expect(put.body.ok).toBe(true);
    expect(put.body.effective.wikiVault.baseUrl).toBe('http://9.9.9.9:1');
    expect(put.body.sources['wikiVault.baseUrl']).toBe('override');
    const get = await (() => {
      const { res, body } = mockRes();
      return route.handler(mockReq('GET', '/kanban/config'), res).then(() => ({ status: res.statusCode, body: JSON.parse(body()) }));
    })();
    expect(get.body.effective.wikiVault.baseUrl).toBe('http://9.9.9.9:1');
  });

  // 旧客户端 bundle 不带 imDelivery：面板保存不得清空交互里刚设的默认机器人。
  it('PUT /kanban/config 未带 imDelivery → 保留当前默认机器人；面板 GET 快照含该字段', async () => {
    const svc = new KanbanService(new FileEventStore(newTempDir('cfg-http-')));
    const { route, cp, dir } = configRoute(svc);
    cp.applyOverride({
      ...cp.snapshot().effective,
      imDelivery: { fallbackBotId: 'wecom_keep' },
    });
    const put = await (() => {
      const { res, body } = mockRes();
      return route.handler(mockReq('PUT', '/kanban/config', JSON.stringify({ wikiVault: { baseUrl: 'http://9.9.9.9:1', pagePrefix: 'projects/' }, roles: { models: {} } })), res)
        .then(() => ({ status: res.statusCode, body: JSON.parse(body()) }));
    })();
    expect(put.status).toBe(200);
    expect(put.body.effective.imDelivery.fallbackBotId).toBe('wecom_keep');
    // 重载（同目录新建 Provider）后仍保留：确认是落盘而非内存态
    expect(stubConfigProvider(dir).getEffective().imDelivery.fallbackBotId).toBe('wecom_keep');
    const get = await (() => {
      const { res, body } = mockRes();
      return route.handler(mockReq('GET', '/kanban/config'), res).then(() => ({ body: JSON.parse(body()) }));
    })();
    expect(get.body.effective.imDelivery).toEqual({ fallbackBotId: 'wecom_keep' });
  });

  it('GET /kanban/llm-catalog 返回 providers/models/efforts', async () => {
    const dir = newTempDir('cfg-http-');
    const svc = new KanbanService(new FileEventStore(dir));
    const { route } = configRoute(svc);
    const { res, body } = mockRes();
    await route.handler(mockReq('GET', '/kanban/llm-catalog'), res);
    expect(res.statusCode).toBe(200);
    const d = JSON.parse(body());
    expect(d.providers).toEqual([{ id: 'openai', name: 'OpenAI' }]);
    expect(d.models['openai'][0].id).toBe('gpt-test');
    expect(d.models['openai'][0].efforts).toEqual([{ id: 'high', name: 'High' }]);
  });
});

describe('ocr HTTP', () => {
  type KanbanHttpMod = typeof import('../../src/routes/kanban-http.js');
  type OcrDeps = NonNullable<Parameters<KanbanHttpMod['registerKanbanHttp']>[5]>;

  // installJob 是模块级单飞任务态：每个用例重载模块隔离，互不串状态
  const freshModule = async (): Promise<KanbanHttpMod> => {
    vi.resetModules();
    return import('../../src/routes/kanban-http.js');
  };

  interface OcrRouteOpts {
    probe?: { installed: boolean; version: string; binPath?: string | null };
    managedReady?: boolean;
    installer?: OcrDeps['installer'];
    wirer?: OcrDeps['wirer'];
    settingsValue?: unknown;
    settingsDescribe?: () => Array<{ value: unknown }>;
    /** 注入 ctx.credentials（managed store 通路）：resolve 接受任意 ref 字符串，undefined 表示未配置 */
    credentialsResolve?: (ref: string) => Promise<{ value: string; source?: string } | undefined>;
    kbMode?: 'remote' | 'local';
  }

  function ocrRoute(mod: KanbanHttpMod, opts: OcrRouteOpts): { route: { handler(req: IncomingMessage, res: ServerResponse): Promise<void> }; cp: ConfigProvider } {
    const cp = stubConfigProvider(newTempDir('ocr-route-'), opts.kbMode === 'local' ? '' : undefined);
    let route: { handler(req: IncomingMessage, res: ServerResponse): Promise<void> } | undefined;
    const webServerObj = { register(r: { handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) { route = r; return () => {}; } };
    const { ctx: fakeCtx } = stubEffectCtx({
      webServer: webServerObj,
      settings: (opts.settingsValue !== undefined || opts.settingsDescribe) ? { describe: opts.settingsDescribe ?? (() => [{ ns: 'llm-pi-ai', value: opts.settingsValue }]) } : undefined,
      credentials: opts.credentialsResolve ? { resolve: opts.credentialsResolve } : undefined,
    });
    mod.registerKanbanHttp(fakeCtx, { service: {} } as unknown as KanbanProvider, cp, stubLlm(), undefined, {
      probeFn: async () => (opts.probe ? { binPath: null, ...opts.probe } : { installed: true, version: 'ocr 1.0.0', binPath: null }),
      managedReadyFn: () => opts.managedReady ?? false,
      installer: opts.installer,
      wirer: opts.wirer,
    });
    return { route: route!, cp };
  }

  async function httpJson(
    route: { handler(req: IncomingMessage, res: ServerResponse): Promise<void> },
    method: string,
    url: string,
    payload?: unknown,
  ) {
    const { res, body } = mockRes();
    await route.handler(mockReq(method, url, payload === undefined ? undefined : JSON.stringify(payload ?? {})), res);
    return { status: res.statusCode, body: JSON.parse(body() || '{}') as Record<string, unknown> };
  }

  it('GET /kanban/ocr/status 返回 probe 结果 + 评审模式 + kbMode + 托管就绪', async () => {
    const mod = await freshModule();
    const { route } = ocrRoute(mod, { probe: { installed: true, version: 'ocr 1.2.3' }, managedReady: true });
    const r = await httpJson(route, 'GET', '/kanban/ocr/status');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ installed: true, version: 'ocr 1.2.3', mode: 'delegate', kbMode: 'remote', managedReady: true });
  });

  it('GET /kanban/ocr/status kbMode 随 wikiVault.baseUrl 派生（空 baseUrl → local）', async () => {
    const mod = await freshModule();
    const { route } = ocrRoute(mod, { kbMode: 'local' });
    const r = await httpJson(route, 'GET', '/kanban/ocr/status');
    expect(r.status).toBe(200);
    expect(r.body.kbMode).toBe('local');
  });

  it('POST /kanban/ocr/install 启动单飞安装；进行中重复请求 409', async () => {
    const mod = await freshModule();
    let release!: (v: { ok: boolean; log: string }) => void;
    const installer = vi.fn(() => new Promise<{ ok: boolean; log: string }>((resolve) => { release = resolve; }));
    const { route } = ocrRoute(mod, { installer: installer as never });
    const first = await httpJson(route, 'POST', '/kanban/ocr/install');
    expect(first.status).toBe(200);
    expect(first.body.ok).toBe(true);
    expect(typeof first.body.id).toBe('string');
    expect(installer).toHaveBeenCalledTimes(1);
    const second = await httpJson(route, 'POST', '/kanban/ocr/install');
    expect(second.status).toBe(409);
    expect(second.body).toEqual({ error: 'install-in-progress' });
    release({ ok: true, log: 'added 1 package' });
    await vi.waitFor(async () => {
      const done = await httpJson(route, 'GET', '/kanban/ocr/install/state');
      expect(done.body).toMatchObject({ running: false, result: 'ok', version: 'ocr 1.0.0' });
    });
  });

  it('GET /kanban/ocr/install/state 反映 running→ok 流转（fake installer 手动 resolve）', async () => {
    const mod = await freshModule();
    let release!: (v: { ok: boolean; log: string }) => void;
    const installer = () => new Promise<{ ok: boolean; log: string }>((resolve) => { release = resolve; });
    const { route } = ocrRoute(mod, { installer, probe: { installed: true, version: 'ocr 9.9.9' } });
    const empty = await httpJson(route, 'GET', '/kanban/ocr/install/state');
    expect(empty.body).toEqual({ running: false, log: '' });
    await httpJson(route, 'POST', '/kanban/ocr/install');
    const running = await httpJson(route, 'GET', '/kanban/ocr/install/state');
    expect(running.body.running).toBe(true);
    release({ ok: true, log: 'added 1 package' });
    await vi.waitFor(async () => {
      const done = await httpJson(route, 'GET', '/kanban/ocr/install/state');
      expect(done.body).toEqual({ running: false, result: 'ok', version: 'ocr 9.9.9', log: 'added 1 package' });
    });
  });

  it('fake installer reject → 终态 failed（running=false，log=错误串）', async () => {
    const mod = await freshModule();
    const installer = () => Promise.reject(new Error('npm-registry-unreachable'));
    const { route } = ocrRoute(mod, { installer });
    const start = await httpJson(route, 'POST', '/kanban/ocr/install');
    expect(start.status).toBe(200);
    await vi.waitFor(async () => {
      const state = await httpJson(route, 'GET', '/kanban/ocr/install/state');
      expect(state.body).toEqual({ running: false, result: 'failed', log: 'Error: npm-registry-unreachable' });
    });
  });

  it('POST /kanban/ocr/install/cancel 杀掉安装子进程并置 cancelled；迟到的安装结果不覆盖终态', async () => {
    const mod = await freshModule();
    let release!: (v: { ok: boolean; log: string }) => void;
    const kill = vi.fn();
    const installer = (onSpawn?: (child: { kill(sig?: string): boolean }) => void) =>
      new Promise<{ ok: boolean; log: string }>((resolve) => {
        release = resolve;
        onSpawn?.({ kill });
      });
    const { route } = ocrRoute(mod, { installer });
    await httpJson(route, 'POST', '/kanban/ocr/install');
    const cancelled = await httpJson(route, 'POST', '/kanban/ocr/install/cancel');
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toEqual({ ok: true });
    expect(kill).toHaveBeenCalledWith('SIGTERM');
    const state = await httpJson(route, 'GET', '/kanban/ocr/install/state');
    expect(state.body.running).toBe(false);
    expect(state.body.result).toBe('cancelled');
    // 安装进程在 SIGTERM 后自行退出（失败收场）：终态保持 cancelled 不被覆盖
    release({ ok: false, log: 'terminated' });
    await vi.waitFor(async () => {
      const after = await httpJson(route, 'GET', '/kanban/ocr/install/state');
      expect(after.body.result).toBe('cancelled');
      expect(after.body.running).toBe(false);
    });
  });

  it('POST /kanban/ocr/install/cancel 无进行中任务返回 no-install-running', async () => {
    const mod = await freshModule();
    const { route } = ocrRoute(mod, {});
    const r = await httpJson(route, 'POST', '/kanban/ocr/install/cancel');
    expect(r.body).toEqual({ ok: false, error: 'no-install-running' });
  });

  it('POST /kanban/ocr/wire 解析到接入信息 → 调 wirer 并透传结果', async () => {
    const mod = await freshModule();
    const wirer = vi.fn(async () => ({ ok: true, log: 'ocr managed provider wired: dsh-managed' }));
    const { route } = ocrRoute(mod, {
      wirer,
      settingsValue: { providers: { gpt: { apiKey: 'sk-test', api: 'openai-responses', baseURL: 'https://api.example.com' } } },
    });
    const r = await httpJson(route, 'POST', '/kanban/ocr/wire', { provider: 'gpt', model: 'm1' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, log: 'ocr managed provider wired: dsh-managed' });
    expect(wirer).toHaveBeenCalledWith({ provider: 'gpt', model: 'm1' });
  });

  it('POST /kanban/ocr/wire 解析不到接入信息 → 降级固定文案且不写半套配置', async () => {
    const mod = await freshModule();
    const wirer = vi.fn();
    const { route } = ocrRoute(mod, { wirer });
    const r = await httpJson(route, 'POST', '/kanban/ocr/wire', { provider: 'gpt', model: 'm1' });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(false);
    expect(String(r.body.log)).toContain('未能从 dsh 解析该提供方的接入信息');
    expect(wirer).not.toHaveBeenCalled();
  });

  it('POST /kanban/ocr/wire profile 只有 apiKeyEnv 且进程 env 无该变量 → 经 ctx.credentials managed store 解析到 key → wire 成功', async () => {
    const mod = await freshModule();
    delete process.env.KANBAN_TEST_CRED_VAR;
    const resolve = vi.fn(async (_ref: string) => ({ value: 'k-123', source: 'file' }));
    const wirer = vi.fn(async () => ({ ok: true, log: 'wired' }));
    const { route } = ocrRoute(mod, {
      wirer,
      credentialsResolve: resolve,
      settingsValue: { providers: { gpt: { apiKeyEnv: 'KANBAN_TEST_CRED_VAR', api: 'openai-responses', baseURL: 'https://api.example.com' } } },
    });
    const r = await httpJson(route, 'POST', '/kanban/ocr/wire', { provider: 'gpt', model: 'm1' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, log: 'wired' });
    expect(resolve).toHaveBeenCalledWith('KANBAN_TEST_CRED_VAR');
    expect(wirer).toHaveBeenCalledWith({ provider: 'gpt', model: 'm1' });
  });

  it('POST /kanban/ocr/wire apiKeyEnv 在进程 env 与 ctx.credentials 均解析不到 → 降级且不写半套配置', async () => {
    const mod = await freshModule();
    delete process.env.KANBAN_TEST_CRED_VAR;
    const resolve = vi.fn(async (_ref: string) => undefined);
    const wirer = vi.fn();
    const { route } = ocrRoute(mod, {
      wirer,
      credentialsResolve: resolve,
      settingsValue: { providers: { gpt: { apiKeyEnv: 'KANBAN_TEST_CRED_VAR', api: 'openai-responses', baseURL: 'https://api.example.com' } } },
    });
    const r = await httpJson(route, 'POST', '/kanban/ocr/wire', { provider: 'gpt', model: 'm1' });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(false);
    expect(String(r.body.log)).toContain('未能从 dsh 解析该提供方的接入信息');
    expect(wirer).not.toHaveBeenCalled();
  });

  it('POST /kanban/ocr/wire 多 descriptor：首个 profile 字段不全 → 跳过取下一个完整 profile（勿误降级）', async () => {
    const mod = await freshModule();
    const wirer = vi.fn(async () => ({ ok: true, log: 'wired' }));
    const { route } = ocrRoute(mod, {
      wirer,
      settingsDescribe: () => [
        { value: { providers: { gpt: { apiKey: 'sk-a', api: 'openai', baseURL: '' } } } },
        { value: { providers: { gpt: { apiKey: 'sk-b', api: 'openai-responses', baseURL: 'https://api2.example.com' } } } },
      ],
    });
    const r = await httpJson(route, 'POST', '/kanban/ocr/wire', { provider: 'gpt', model: 'm1' });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(wirer).toHaveBeenCalledWith({ provider: 'gpt', model: 'm1' });
  });

  it('POST /kanban/ocr/wire 全部 descriptor 字段不全 → 仍走降级（不回传半套配置）', async () => {
    const mod = await freshModule();
    const wirer = vi.fn();
    const { route } = ocrRoute(mod, {
      wirer,
      settingsDescribe: () => [
        { value: { providers: { gpt: { apiKey: 'sk-a', api: 'openai', baseURL: '' } } } },
        { value: { providers: { gpt: { apiKey: '', api: 'openai', baseURL: 'https://api2.example.com' } } } },
      ],
    });
    const r = await httpJson(route, 'POST', '/kanban/ocr/wire', { provider: 'gpt', model: 'm1' });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(false);
    expect(String(r.body.log)).toContain('未能从 dsh 解析该提供方的接入信息');
    expect(wirer).not.toHaveBeenCalled();
  });

  it('POST /kanban/ocr/wire ocr 未安装 → 返回安装指引', async () => {
    const mod = await freshModule();
    const wirer = vi.fn();
    const { route } = ocrRoute(mod, {
      wirer,
      probe: { installed: false, version: '' },
      settingsValue: { providers: { gpt: { apiKey: 'sk-test', api: 'openai-responses', baseURL: 'https://api.example.com' } } },
    });
    const r = await httpJson(route, 'POST', '/kanban/ocr/wire', { provider: 'gpt', model: 'm1' });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(false);
    expect(r.body.log).toBe(INSTALL_GUIDANCE);
    expect(wirer).not.toHaveBeenCalled();
  });
});
