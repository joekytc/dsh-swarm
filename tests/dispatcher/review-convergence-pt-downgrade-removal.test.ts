import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import type { BoardState, ReviewIssue, Task } from '../../src/domain/types.js';
import { VOrchestrator } from '../../src/dispatcher/v-orchestrator.js';
import type { ChainOrchestration } from '../../src/dispatcher/phase-model.js';

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

async function fixture(role: 'pt' | 'dt' = 'pt') {
  const dir = mkdtempSync(join(tmpdir(), 'pt-downgrade-removal-'));
  const previousHome = process.env['DSH_HOME'];
  process.env['DSH_HOME'] = join(dir, 'dsh-home');
  cleanups.push(() => {
    if (previousHome === undefined) delete process.env['DSH_HOME'];
    else process.env['DSH_HOME'] = previousHome;
    rmSync(dir, { recursive: true, force: true });
  });
  const service = new KanbanService(new FileEventStore(join(dir, 'events')));
  const chain = await service.createChain({ title: 'Legacy review chain', ownerSessionId: 'test', workspaceDir: dir }, 'human');
  const spec = await service.createSpecCard(chain.id, {
    problem: 'Preserve approved behavior', solution: 'Review before advancing', user_stories: ['Review failures block delivery'],
    impl_decisions: [], testing: 'Targeted integration tests', out_of_scope: 'Unrelated behavior',
  }, 'human');
  await service.approveSpecCard(spec.id, 'human');
  const source = await service.createTask({
    chainId: chain.id, title: 'Reviewed source', assignee: role === 'pt' ? 'p' : 'd', mode: role === 'pt' ? 'openspec' : 'execute',
  }, 'v');
  const review = await service.createTask({
    chainId: chain.id, title: 'Review', assignee: role, mode: role === 'pt' ? 'review-plan' : 'review-impl', parents: [source.id],
  }, 'v');
  const cursor: ChainOrchestration = { chainId: chain.id, phase: role, sessionId: null, waitingOn: 'task/completed' };
  const pending: Promise<unknown>[] = [];
  const events: Array<{ name: string; arguments: Record<string, string> }> = [];
  // Only the external model is scripted; card creation and advancement remain production code.
  const agent = {
    session: { events },
    followup: (message: { content: Array<{ text: string }> }) => {
      const text = message.content.map(block => block.text).join('\n');
      const next = text.match(/NEXT_TASK_ASSIGNEE=(\w+) MODE=([\w-]+)/);
      if (next) pending.push(service.createTask({
        chainId: chain.id, title: 'Downstream task', assignee: next[1] as never, mode: next[2] as never,
      }, 'v').then(() => events.push({ name: 'kanban_create', arguments: { assignee: next[1]!, mode: next[2]! } })));
    },
    whenIdle: async () => { await Promise.all(pending); },
  };
  const entity = { id: 'test-workspace', attachSession: async () => {} };
  const orchestrator = new VOrchestrator({ get: (name: string) => name === 'workspaceRegistry'
    ? { resolveByPath: async () => entity, create: async () => entity } : undefined } as never,
  service, { create: async () => ({ agent }), resume: async () => ({ agent }) } as never,
  { getEffective: () => ({}) } as never, new Map([[chain.id, cursor]]), {} as never);

  async function completeSource(task: Task) {
    await service.claimTask(task.id, 'system');
    await service.completeTask(task.id, {
      summary: 'Source ready for review', completedAt: Date.now(), metadata: role === 'pt'
        ? { artifacts_path: join(dir, 'plan'), pt_decision: { needed: true, reason: 'Shared contract risk' } }
        : { changed_files: ['src/example.ts'], commit_hash: 'abc123', tdd: { skipped: { reason: 'Documentation only' } } },
    }, task.assignee, { boundTaskId: task.id });
  }
  async function failReview(task: Task, issues: ReviewIssue[]) {
    await service.claimTask(task.id, 'system');
    await service.completeTask(task.id, {
      summary: 'Review rejected', completedAt: Date.now(), metadata: {
        artifacts_path: join(dir, 'plan'), review_evidence: {
          verdict: 'fail', issues,
          ...(role === 'dt' ? {
            test: { exit: 1, runner: 'vitest' }, build: { exit: 1 }, lint: { exit: 1 },
            diff: { files: ['src/example.ts'] }, git: { branch: 'feature/test' }, openCodeReview: { conclusion: 'fail' },
            tdd: { test_files: ['example.test.ts'], test_first: false },
          } : {}),
        },
      },
    }, role, { boundTaskId: task.id });
    await orchestrator.wakeV(chain.id);
    return service.snapshot();
  }
  await completeSource(source);
  expect((await service.snapshot()).chains.get(chain.id)?.executionContractVersion).not.toBe(2);
  return { service, source, review, cursor, completeSource, failReview };
}

function issue(legacy = false, severity: ReviewIssue['severity'] = 'high'): ReviewIssue {
  return { severity, title: 'Unresolved production base path', detail: 'The approved base path has no unique source.', resolved: false, legacy };
}

function cycle(state: BoardState, reviewId: string) {
  const source = [...state.tasks.values()].find(task => task.reworkReviewTaskId === reviewId)!;
  expect(source).toBeDefined();
  const review = [...state.tasks.values()].find(task => task.parents.includes(source.id) && (task.assignee === 'pt' || task.assignee === 'dt'))!;
  expect(review).toBeDefined();
  return { source, review };
}

function expectNoFabricatedPass(state: BoardState) {
  expect(state.events.filter(event => event.kind === 'review/passed')).toHaveLength(0);
  expect(JSON.stringify(state.events)).not.toContain('"downgraded"');
  expect(state.events.filter(event => event.kind === 'task/commented')
    .some(event => String(event.payload['body']).includes('按通过处理'))).toBe(false);
}

describe('PT failed reviews preserve the model verdict', () => {

  it('keeps DT fail blocking even for a medium-only issue in a re-review', async () => {
    const f = await fixture('dt');
    const first = await f.failReview(f.review, [issue(false, 'medium')]);
    const rework = cycle(first, f.review.id);
    await f.completeSource(rework.source);
    const state = await f.failReview(rework.review, [issue(false, 'medium')]);
    expect(cycle(state, rework.review.id).source.reviewAttempt).toBe(2);
    expect(state.tasks.get(f.source.id)?.reviewStatus).toBe('failed');
    expect(f.cursor.phase).toBe('dt');
    expect([...state.tasks.values()].some(task => task.assignee === 'w')).toBe(false);
    expectNoFabricatedPass(state);
  });
});
