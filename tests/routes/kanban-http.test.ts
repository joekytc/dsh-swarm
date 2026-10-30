import { describe, it, expect, vi, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerKanbanHttp } from '../../src/routes/kanban-http.js';
import { INSTALL_GUIDANCE } from '../../src/services/ocr-cli.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { ConfigProvider } from '../../src/services/config-provider.js';
import type { KanbanProvider } from '../../src/services/kanban-provider.js';
import type { LlmRuntimeLike } from '../../src/services/llm-catalog.js';
import type { KanbanConfig } from '../../src/config.js';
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
) {
  const provider = { service: svc, runner, onChainDeleted: onChainDeleted ?? null, onMergeConfirmed: onMergeConfirmed ?? null } as unknown as KanbanProvider;
  let route: { handler(req: IncomingMessage, res: ServerResponse): Promise<void> } | undefined;
  const webServerObj = { register(r: { handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) { route = r; return () => {}; } };
  const { ctx: fakeCtx } = stubEffectCtx({ webServer: webServerObj, agents });
  registerKanbanHttp(fakeCtx, provider, stubConfigProvider(), stubLlm());
  return route!;
}

async function postAction(route: { handler(req: IncomingMessage, res: ServerResponse): Promise<void> }, payload: unknown) {
  const { res, body } = mockRes();
  await route.handler(mockReq('POST', '/kanban/action', JSON.stringify(payload)), res);
  return { status: res.statusCode, body: JSON.parse(body()) };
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
