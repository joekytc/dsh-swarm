import { tddPlanSha256 } from '../../src/domain/tdd-plan.js';
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';

async function fresh(kbUrlBase?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-svc-'));
  const svc = new KanbanService(new FileEventStore(dir), () => kbUrlBase);
  return { svc, dir };
}

async function createV1DtReview(svc: KanbanService, tddPlan?: Record<string, unknown>) {
  const chain = await svc.createChain({ title: 'v1 review refs', ownerSessionId: 's', workspaceDir: '/repo', checklistContractVersion: 1 }, 'human');
  if (tddPlan) {
    await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human', null, tddPlan as never);
  }
  const p = await svc.createTask({ chainId: chain.id, title: 'plan', assignee: 'p', mode: 'openspec' }, 'v');
  const contract = {
    checklistContractVersion: 1 as const,
    artifactsPath: '/repo/openspec/changes/a',
    tasksPath: '/repo/openspec/changes/a/tasks.md',
  };
  await svc.claimTask(p.id, 'system');
  await svc.completeTask(p.id, {
    summary: 'plan',
    metadata: { artifacts_path: contract.artifactsPath, pt_decision: { needed: false }, checklist_contract: contract },
    completedAt: Date.now(),
  }, 'p', { boundTaskId: p.id });
  const d = await svc.createTask({ chainId: chain.id, title: 'implementation', assignee: 'd', mode: 'execute', parents: [p.id] }, 'v');
  await svc.claimTask(d.id, 'system');
  await svc.completeTask(d.id, {
    summary: 'implementation',
    metadata: { worktree_dir: '/repo/.worktrees/feature', changed_files: ['src/model.ts'], commit_hash: 'abcd1234', tdd: { test_files: ['src/model.test.ts'], test_first: true } },
    completedAt: Date.now(),
  }, 'd', { boundTaskId: d.id });
  const review = await svc.createTask({ chainId: chain.id, title: 'implementation review', assignee: 'dt', mode: 'review-impl', parents: [d.id] }, 'v');
  await svc.claimTask(review.id, 'system');
  return { chain, d, review };
}

function dtFailHandoff(issue: Record<string, unknown>) {
  return {
    summary: 'DT review',
    metadata: { review_evidence: {
      verdict: 'fail', issues: [issue],
      test: { exit: 1, runner: 'vitest' }, build: { exit: 1 }, lint: { exit: 1 },
      diff: { files: ['src/model.ts'] }, git: { branch: 'feat/review-refs' },
      openCodeReview: { conclusion: 'fail' }, tdd: { test_files: ['src/model.test.ts'], test_first: false },
    } },
    completedAt: Date.now(),
  };
}

describe('KanbanService', () => {
  it('binds an explicitly supplied main SessionId to one legacy chain and replays the binding', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'legacy chain', ownerSessionId: 'session_main' }, 'human');
      const input = {
        chainId: chain.id,
        expectedTitle: chain.title,
        expectedOwnerSessionId: 'session_main',
        sessionId: 'session-real-main',
        peerId: 'human-peer',
      };

      const linked = await svc.bindLegacyChainSession(input, 'human');
      expect(linked.ownerSessionId).toBe(input.sessionId);
      expect(linked.status).toBe(chain.status);
      const events = (await svc.snapshot()).events.filter(event => event.chainId === chain.id);
      expect(events.filter(event => event.kind === 'chain/owner-session-bound')).toHaveLength(1);
      expect(events.at(-1)?.payload).toEqual({
        from: 'session_main', to: input.sessionId, expectedTitle: chain.title, peerId: input.peerId,
      });

      const replayed = await new KanbanService(new FileEventStore(dir)).snapshot();
      expect(replayed.chains.get(chain.id)?.ownerSessionId).toBe(input.sessionId);
      await svc.bindLegacyChainSession(input, 'human');
      expect((await svc.snapshot()).events.filter(event => event.chainId === chain.id && event.kind === 'chain/owner-session-bound')).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects owner-session binding without human authority or when the legacy target changed', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'legacy chain', ownerSessionId: 'session_main' }, 'human');
      const input = {
        chainId: chain.id,
        expectedTitle: chain.title,
        expectedOwnerSessionId: 'session_main',
        sessionId: 'session-real-main',
        peerId: 'human-peer',
      };
      const before = (await svc.snapshot()).events.length;
      await expect(svc.bindLegacyChainSession(input, 'v')).rejects.toThrow(/permission denied/i);
      await expect(svc.bindLegacyChainSession({ ...input, expectedTitle: 'different chain' }, 'human')).rejects.toThrow(/title changed/i);
      await expect(svc.bindLegacyChainSession({ ...input, expectedOwnerSessionId: 'other-owner' }, 'human')).rejects.toThrow(/owner session changed/i);
      await expect(svc.bindLegacyChainSession({ ...input, sessionId: 'session_main' }, 'human')).rejects.toThrow(/valid Host SessionId/i);
      await expect(svc.bindLegacyChainSession({ ...input, sessionId: 'bad\nid' }, 'human')).rejects.toThrow(/valid Host SessionId/i);
      await expect(svc.bindLegacyChainSession({ ...input, peerId: 'bad\npeer' }, 'human')).rejects.toThrow(/authenticated peerId/i);
      expect((await svc.snapshot()).events).toHaveLength(before);
      expect((await svc.snapshot()).chains.get(chain.id)?.ownerSessionId).toBe('session_main');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.each([
    ['missing', undefined],
    ['relative', 'worktrees/feature'],
    ['not a string', { path: '/repo/worktrees/feature' }],
  ])('rejects D v1 completion with %s worktree_dir without blocking the task', async (_case, worktreeDir) => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'v1 D completion', ownerSessionId: 's', workspaceDir: '/repo', checklistContractVersion: 1 }, 'human');
      const task = await svc.createTask({ chainId: chain.id, title: 'D execute', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(task.id, 'system');
      const metadata: Record<string, unknown> = {
        changed_files: ['src/model.ts'], commit_hash: 'abcd1234', tdd: { test_files: ['src/model.test.ts'], test_first: true },
      };
      if (worktreeDir !== undefined) metadata.worktree_dir = worktreeDir;

      await expect(svc.completeTask(task.id, { summary: 'implementation', metadata, completedAt: Date.now() }, 'd', { boundTaskId: task.id }))
        .rejects.toThrow(/metadata\.worktree_dir.*absolute.*task body.*status unchanged/i);
      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)?.status).toBe('running');
      expect(state.events.some((event) => event.taskId === task.id && event.kind === 'task/blocked')).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('allows D v1 completion after worktree_dir is supplied as an absolute path', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'v1 D completion', ownerSessionId: 's', workspaceDir: '/repo', checklistContractVersion: 1 }, 'human');
      const task = await svc.createTask({ chainId: chain.id, title: 'D execute', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(task.id, 'system');

      const done = await svc.completeTask(task.id, {
        summary: 'implementation',
        metadata: { worktree_dir: '/repo/.worktrees/feature', changed_files: ['src/model.ts'], commit_hash: 'abcd1234', tdd: { test_files: ['src/model.test.ts'], test_first: true } },
        completedAt: Date.now(),
      }, 'd', { boundTaskId: task.id });
      expect(done.status).toBe('done');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects complete on a blocked task before running completion hooks and gives recovery steps', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'blocked completion', ownerSessionId: 's' }, 'human');
      const task = await svc.createTask({ chainId: chain.id, title: 'D execute', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(task.id, 'system');
      await svc.blockTask(task.id, 'checklist execution dir unresolved', 'system');
      let gateCalls = 0;
      svc.setGateHook(async () => { gateCalls += 1; return { ok: true, detail: 'gate passed' }; });
      const eventCount = (await svc.snapshot()).events.length;

      await expect(svc.completeTask(task.id, {
        summary: 'implementation',
        metadata: { changed_files: ['src/model.ts'], commit_hash: 'abcd1234', tdd: { test_files: ['src/model.test.ts'], test_first: true } },
        completedAt: Date.now(),
      }, 'd', { boundTaskId: task.id })).rejects.toThrow(/illegal transition.*kanban_comment.*任务级人工恢复.*claim/i);
      expect(gateCalls).toBe(0);
      expect((await svc.snapshot()).events).toHaveLength(eventCount);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('unblockTask requires and persists a human reason', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'unblock reason', ownerSessionId: 's' }, 'human');
      const task = await svc.createTask({ chainId: chain.id, title: 'blocked', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(task.id, 'system');
      await svc.blockTask(task.id, 'waiting for dependency', 'human');

      await expect(svc.unblockTask(task.id, '   ', 'human')).rejects.toThrow(/reason required/);
      expect((await svc.snapshot()).tasks.get(task.id)?.status).toBe('blocked');

      await svc.unblockTask(task.id, 'Dependency is available', 'human');
      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)?.status).toBe('ready');
      expect(state.events.at(-1)).toMatchObject({ kind: 'task/unblocked', author: 'human', payload: { reason: 'Dependency is available' } });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('unblockTask cannot move a running task even when the human provides a reason', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'running unblock', ownerSessionId: 's' }, 'human');
      const task = await svc.createTask({ chainId: chain.id, title: 'running', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(task.id, 'system');

      await expect(svc.unblockTask(task.id, 'human approved resume', 'human')).rejects.toThrow(/only a blocked task/);
      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)?.status).toBe('running');
      expect(state.events.some((event) => event.taskId === task.id && event.kind === 'task/unblocked')).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('persists checklist contract version on new chains', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'v1', ownerSessionId: 's', checklistContractVersion: 1 }, 'human');
      expect(chain.checklistContractVersion).toBe(1);
      expect((await svc.snapshot()).chains.get(chain.id)?.checklistContractVersion).toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects v1 P openspec completion in place when checklist contract is missing', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'v1', ownerSessionId: 's', checklistContractVersion: 1 }, 'human');
      const p = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec', parents: [] }, 'v');
      await svc.claimTask(p.id, 'system');
      await expect(svc.completeTask(p.id, { summary: 'plan', metadata: { artifacts_path: '/repo/openspec/changes/a', pt_decision: { needed: false } }, completedAt: Date.now() }, 'p', { boundTaskId: p.id })).rejects.toThrow('checklist_contract');
      const state = await svc.snapshot();
      expect(state.tasks.get(p.id)?.status).toBe('running');
      expect(state.events.some((event) => event.taskId === p.id && event.kind === 'task/completion-rejected')).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('allows legacy P openspec completion and records one warning per chain', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'legacy', ownerSessionId: 's' }, 'human');
      const metadata = { artifacts_path: '/repo/openspec/changes/a', pt_decision: { needed: false } };
      const p1 = await svc.createTask({ chainId: chain.id, title: 'p1', assignee: 'p', mode: 'openspec', parents: [] }, 'v');
      await svc.claimTask(p1.id, 'system');
      await svc.completeTask(p1.id, { summary: 'plan', metadata, completedAt: Date.now() }, 'p', { boundTaskId: p1.id });
      const p2 = await svc.createTask({ chainId: chain.id, title: 'p2', assignee: 'p', mode: 'openspec', parents: [p1.id] }, 'v');
      await svc.claimTask(p2.id, 'system');
      await svc.completeTask(p2.id, { summary: 'plan', metadata, completedAt: Date.now() }, 'p', { boundTaskId: p2.id });
      expect((await svc.snapshot()).events.filter((event) => event.kind === 'chain/checklist-legacy')).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('creates chain and approves spec card then executes task flow', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's_1' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      // 阶段 0：预取（file）
      const w1 = await svc.createTask({ chainId: chain.id, title: 'w1', assignee: 'w', mode: 'file' }, 'v');
      await svc.claimTask(w1.id, 'system');
      await svc.completeTask(w1.id, { summary: 'repo facts', metadata: { ref: '/ws/w1' }, completedAt: Date.now() }, 'w', { boundTaskId: w1.id });
      // 中间阶段完成（P done，W2 尚未创建）不得误收链
      let state = await svc.snapshot();
      expect(state.chains.get(chain.id)!.status).toBe('executing');
      const p = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec', parents: [w1.id] }, 'v');
      await svc.claimTask(p.id, 'system');
      await svc.completeTask(p.id, { summary: 'plan', metadata: { artifacts_path: '/ws/plan.md', pt_decision: { needed: false } }, completedAt: Date.now() }, 'p', { boundTaskId: p.id });
      state = await svc.snapshot();
      expect(state.chains.get(chain.id)!.status).toBe('executing');
      const w2 = await svc.createTask({ chainId: chain.id, title: 'w2', assignee: 'w', mode: 'kb', parents: [p.id] }, 'v');
      await svc.claimTask(w2.id, 'system');
      await svc.completeTask(w2.id, { summary: 'synced', metadata: { kb_url: 'http://x/1', page_path: '/kb/1' }, completedAt: Date.now() }, 'w', { boundTaskId: w2.id });
      const d = await svc.createTask({ chainId: chain.id, title: 'd', assignee: 'd', mode: 'execute', parents: [w2.id] }, 'v');
      await svc.claimTask(d.id, 'system');
      // R20 D=执行者：完成必须带 git 产物证据（changed_files + commit_hash/push）
      await svc.completeTask(d.id, { summary: 'impl', metadata: { changed_files: ['a.ts'], commit_hash: 'deadbeef', push: true, tdd: { test_files: ['a.test.ts'], test_first: true } }, completedAt: Date.now() }, 'd', { boundTaskId: d.id });
      // W2 done（w/kb 无 D 父）不触发收链
      state = await svc.snapshot();
      expect(state.chains.get(chain.id)!.status).toBe('executing');
      const w3 = await svc.createTask({ chainId: chain.id, title: 'w3', assignee: 'w', mode: 'kb', parents: [d.id] }, 'v');
      await svc.claimTask(w3.id, 'system');
      const done = await svc.completeTask(w3.id, { summary: 'synced', metadata: { kb_url: 'http://x/2', page_path: '/kb/2' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
      expect(done.status).toBe('done');
      state = await svc.snapshot();
      // P0-3：W3 done 且无未终态任务 → 链完成机械规则自动推进 chain/completed
      expect(state.chains.get(chain.id)!.status).toBe('completed');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.each([
    ['missing refs', { severity: 'high', title: 'missing refs', detail: 'issue has no refs', resolved: false }],
    ['empty refs', { severity: 'high', title: 'empty refs', detail: 'issue has empty refs', refs: [], resolved: false }],
  ])('v1 DT rejects unresolved issues with %s before completing the review task', async (_label, issue) => {
    const { svc, dir } = await fresh();
    try {
      const { review } = await createV1DtReview(svc);
      const before = await svc.snapshot();

      await expect(svc.completeTask(review.id, dtFailHandoff(issue), 'dt', { boundTaskId: review.id }))
        .rejects.toThrow(/review_evidence\.issues\[0\]\.refs/);
      const after = await svc.snapshot();
      const appended = after.events.slice(before.events.length);
      expect(after.events).toEqual(before.events);
      expect(after.tasks.get(review.id)?.status).toBe('running');
      expect(appended.some((event) => event.kind === 'review/failed' || event.kind === 'task/completed')).toBe(false);
      expect([...after.tasks.values()].some((task) => task.reworkReviewTaskId === review.id)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('v1 DT leaves issue-ref scope to the tasks.md lifecycle gate', async () => {
    const { svc, dir } = await fresh();
    try {
      const { review } = await createV1DtReview(svc);
      const done = await svc.completeTask(review.id, dtFailHandoff({ severity: 'high', title: 'unknown ref', detail: 'checked against tasks.md by the lifecycle gate', refs: ['9.9'], resolved: false }), 'dt', { boundTaskId: review.id });
      expect(done.status).toBe('done');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('DT must explicitly approve an unavailable TDD plan', async () => {
    const { svc, dir } = await fresh();
    try {
      const { review } = await createV1DtReview(svc, { version: 1, mode: 'unavailable', unavailable: { reason: 'no node', evidence: ['node missing'] } });
      const evidence = {
        verdict: 'pass', issues: [],
        test: { exit: 0, runner: 'vitest' }, build: { exit: 0 }, lint: { exit: 0 },
        diff: { files: ['src/model.ts'] }, git: { branch: 'feat/x' }, openCodeReview: { conclusion: 'pass' },
        tdd: { test_files: ['src/model.test.ts'], test_first: true },
      };
      await expect(svc.completeTask(review.id, { summary: 'rev', metadata: { review_evidence: evidence }, completedAt: Date.now() }, 'dt', { boundTaskId: review.id }))
        .rejects.toThrow(/tddUnavailableApproved/);
      const done = await svc.completeTask(review.id, { summary: 'rev', metadata: { review_evidence: { ...evidence, tddUnavailableApproved: true } }, completedAt: Date.now() }, 'dt', { boundTaskId: review.id });
      expect(done.status).toBe('done');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('blocks v1 DT review completion when no P checklist contract exists', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'v1 without P', ownerSessionId: 's', workspaceDir: '/repo', checklistContractVersion: 1 }, 'human');
      const review = await svc.createTask({ chainId: chain.id, title: 'implementation review', assignee: 'dt', mode: 'review-impl' }, 'v');
      await svc.claimTask(review.id, 'system');
      const before = await svc.snapshot();
      const handoff = dtFailHandoff({ severity: 'high', title: 'x', detail: 'y', refs: ['1.1'], resolved: false });

      await expect(svc.completeTask(review.id, handoff, 'dt', { boundTaskId: review.id }))
        .rejects.toThrow(/checklist contract invalid/);
      const after = await svc.snapshot();
      const appended = after.events.slice(before.events.length);
      // S2: an invalid checklist contract is a correctable input, not a block.
      expect(after.tasks.get(review.id)?.status).toBe('running');
      expect(appended.map((event) => event.kind)).toEqual(['task/completion-rejected']);
      expect(appended.some((event) => event.kind === 'task/completed' || event.kind === 'review/failed')).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('holds a finished D chain for human merge confirmation and records the reason', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'merge confirm', ownerSessionId: 's' }, 'human');
      const spec = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(spec.id, 'human');
      const d = await svc.createTask({ chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute', body: 'TARGET_REPO=/repo\nTARGET_BRANCH=main' }, 'v');
      await svc.claimTask(d.id, 'system');
      await svc.completeTask(d.id, {
        summary: 'implementation',
        metadata: { branch: 'feat/change', changed_files: ['a.ts'], commit_hash: 'abc123', tdd: { test_files: ['a.test.ts'], test_first: true } },
        completedAt: Date.now(),
      }, 'd', { boundTaskId: d.id });
      const w3 = await svc.createTask({ chainId: chain.id, title: 'W3', assignee: 'w', mode: 'kb', parents: [d.id] }, 'v');
      await svc.claimTask(w3.id, 'system');
      await svc.completeTask(w3.id, { summary: 'report', metadata: { kb_url: 'https://kb/report', page_path: 'projects/report.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });

      let state = await svc.snapshot();
      expect(state.chains.get(chain.id)?.status).toBe('awaiting-merge-confirm');
      expect(state.events.map((event) => event.kind)).toContain('chain/merge-requested');
      expect(state.events.map((event) => event.kind)).not.toContain('chain/completed');

      await expect(svc.confirmMerge(chain.id, 'reason', 'd')).rejects.toThrow(/permission denied/);
      await expect(svc.confirmMerge(chain.id, '  ', 'human')).rejects.toThrow(/reason required/);
      const confirmation = await svc.confirmMerge(chain.id, 'Reviewed diff and accept merge', 'human');
      expect(confirmation.kind).toBe('chain/merge-confirmed');
      expect(confirmation.payload.reason).toBe('Reviewed diff and accept merge');
      expect((await svc.snapshot()).chains.get(chain.id)?.status).toBe('awaiting-merge-confirm');

      await svc.completeChainMerge(chain.id);
      state = await svc.snapshot();
      expect(state.chains.get(chain.id)?.status).toBe('completed');
      expect(state.events.at(-1)?.kind).toBe('chain/completed');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('completes without confirmation only when the D handoff has no feature branch', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'legacy no branch', ownerSessionId: 's' }, 'human');
      const spec = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(spec.id, 'human');
      const d = await svc.createTask({ chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(d.id, 'system');
      await svc.completeTask(d.id, {
        summary: 'implementation', metadata: { changed_files: ['a.ts'], commit_hash: 'abc123', tdd: { test_files: ['a.test.ts'], test_first: true } }, completedAt: Date.now(),
      }, 'd', { boundTaskId: d.id });
      const w3 = await svc.createTask({ chainId: chain.id, title: 'W3', assignee: 'w', mode: 'kb', parents: [d.id] }, 'v');
      await svc.claimTask(w3.id, 'system');
      await svc.completeTask(w3.id, { summary: 'report', metadata: { kb_url: 'https://kb/report', page_path: 'projects/report.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
      const state = await svc.snapshot();
      expect(state.chains.get(chain.id)?.status).toBe('completed');
      expect(state.events.map((event) => event.kind)).not.toContain('chain/merge-requested');
      expect(state.events.some((event) => event.kind === 'task/commented' && String(event.payload.body).startsWith('[merge-skip]'))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('C2: D(execute) complete without delivery evidence is rejected (non-human)', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const d = await svc.createTask({ chainId: chain.id, title: 'd', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(d.id, 'system');
      // 无 changed_files / commit_hash / push → 拒绝完成
      await expect(svc.completeTask(d.id, { summary: 'impl', metadata: {}, completedAt: Date.now() }, 'd', { boundTaskId: d.id })).rejects.toThrow(/delivery evidence/);
      await expect(svc.completeTask(d.id, { summary: 'impl', metadata: { changed_files: ['a.ts'] }, completedAt: Date.now() }, 'd', { boundTaskId: d.id })).rejects.toThrow(/delivery evidence/);
      // 只有 commit 而无 changed_files 也拒
      await expect(svc.completeTask(d.id, { summary: 'impl', metadata: { commit_hash: 'x', push: true }, completedAt: Date.now() }, 'd', { boundTaskId: d.id })).rejects.toThrow(/delivery evidence/);
      // 证据齐全（changed_files + push）→ 通过
      const done = await svc.completeTask(d.id, { summary: 'impl', metadata: { changed_files: ['a.ts'], push: true, tdd: { test_files: ['a.test.ts'], test_first: true } }, completedAt: Date.now() }, 'd', { boundTaskId: d.id });
      expect(done.status).toBe('done');
      // human 信任锚可豁免 C2（GUI 强制收尾）
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('D(execute) complete without tdd declaration is rejected (non-human)', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const d = await svc.createTask({ chainId: chain.id, title: 'd', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(d.id, 'system');
      // 有 git 产物证据（changed_files + commit_hash）但 metadata 无 tdd 声明 → 拒绝完成
      await expect(svc.completeTask(d.id, { summary: 'impl', metadata: { changed_files: ['a.ts'], commit_hash: 'deadbeef' }, completedAt: Date.now() }, 'd', { boundTaskId: d.id }))
        .rejects.toThrow(/tdd declaration required/);
      // tdd 声明结构非法（test_files 空）→ 同样拒绝
      await expect(svc.completeTask(d.id, { summary: 'impl', metadata: { changed_files: ['a.ts'], commit_hash: 'deadbeef', tdd: { test_files: [], test_first: true } }, completedAt: Date.now() }, 'd', { boundTaskId: d.id }))
        .rejects.toThrow(/tdd declaration required/);
      // 合法 tdd 声明（test_files 非空）→ 通过
      const done = await svc.completeTask(d.id, { summary: 'impl', metadata: { changed_files: ['a.ts'], commit_hash: 'deadbeef', tdd: { test_files: ['a.test.ts'], test_first: true } }, completedAt: Date.now() }, 'd', { boundTaskId: d.id });
      expect(done.status).toBe('done');
      // human 信任锚可豁免（GUI 强制收尾）：D(execute) 无 tdd 声明同样完成
      const dHuman = await svc.createTask({ chainId: chain.id, title: 'd-human', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(dHuman.id, 'system');
      const doneHuman = await svc.completeTask(dHuman.id, { summary: 'impl', metadata: { changed_files: ['a.ts'], commit_hash: 'deadbeef' }, completedAt: Date.now() }, 'human');
      expect(doneHuman.status).toBe('done');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('delegation（可选）：提供即严格校验——合法与缺省均通过（L2 领域层）', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const evidence = { changed_files: ['a.ts'], commit_hash: 'deadbeef', tdd: { test_files: ['a.test.ts'], test_first: true } };
      // 带合法 delegation → 通过（不阻断）
      const d = await svc.createTask({ chainId: chain.id, title: 'd-delegation-ok', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(d.id, 'system');
      const done = await svc.completeTask(d.id, { summary: 'impl', metadata: { ...evidence, delegation: { packages: 2, subagents: 1, reason: '两包并行' } }, completedAt: Date.now() }, 'd', { boundTaskId: d.id });
      expect(done.status).toBe('done');
      // 不带 delegation → 同样通过（缺省合法，D 卡不受影响）
      const d2 = await svc.createTask({ chainId: chain.id, title: 'd-no-delegation', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(d2.id, 'system');
      const done2 = await svc.completeTask(d2.id, { summary: 'impl', metadata: { ...evidence }, completedAt: Date.now() }, 'd', { boundTaskId: d2.id });
      expect(done2.status).toBe('done');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('delegation 非法（负数 / 额外键）→ 退回同一 running 卡，不 blocked', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const evidence = { changed_files: ['a.ts'], commit_hash: 'deadbeef', tdd: { test_files: ['a.test.ts'], test_first: true } };
      const d = await svc.createTask({ chainId: chain.id, title: 'd-delegation-bad', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(d.id, 'system');
      // 负数非负整数违规（DSL 表达不了，仅 L2 可拦）
      await expect(svc.completeTask(d.id, { summary: 'impl', metadata: { ...evidence, delegation: { packages: -1, subagents: 0 } }, completedAt: Date.now() }, 'd', { boundTaskId: d.id }))
        .rejects.toThrow(/delegation invalid/);
      const afterFirst = await svc.snapshot();
      expect(afterFirst.tasks.get(d.id)?.status).toBe('running');
      expect(afterFirst.events.filter((e) => e.taskId === d.id && e.kind === 'task/blocked')).toHaveLength(0);
      const rejection = afterFirst.events.find((e) => e.taskId === d.id && e.kind === 'task/completion-rejected');
      expect(rejection?.payload['code']).toBe('delegation-invalid');
      expect(String(rejection?.payload['reason'])).toContain('delegation.packages');
      await expect(svc.completeTask(d.id, { summary: 'impl', metadata: { ...evidence, delegation: { packages: 1, subagents: 0, foo: 1 } }, completedAt: Date.now() }, 'd', { boundTaskId: d.id }))
        .rejects.toThrow(/delegation invalid.*not a declared property/);
      expect((await svc.snapshot()).tasks.get(d.id)?.status).toBe('running');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('C1: chain does not complete when D(execute) lacks delivery evidence even after W3 done', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      const w1 = await svc.createTask({ chainId: chain.id, title: 'w1', assignee: 'w', mode: 'file' }, 'v');
      await svc.claimTask(w1.id, 'system');
      await svc.completeTask(w1.id, { summary: 'facts', metadata: { ref: '/ws' }, completedAt: Date.now() }, 'w', { boundTaskId: w1.id });
      const p = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec', parents: [w1.id] }, 'v');
      await svc.claimTask(p.id, 'system');
      await svc.completeTask(p.id, { summary: 'plan', metadata: { artifacts_path: '/ws/plan.md', pt_decision: { needed: false } }, completedAt: Date.now() }, 'p', { boundTaskId: p.id });
      const w2 = await svc.createTask({ chainId: chain.id, title: 'w2', assignee: 'w', mode: 'kb', parents: [p.id] }, 'v');
      await svc.claimTask(w2.id, 'system');
      await svc.completeTask(w2.id, { summary: 'sync', metadata: { kb_url: 'http://x', page_path: '/kb/x' }, completedAt: Date.now() }, 'w', { boundTaskId: w2.id });
      // D(execute) 由 human 强制收尾且无 commit/push 证据（信任锚豁免 C2，但 C1 机械门禁必须拦截）
      const d = await svc.createTask({ chainId: chain.id, title: 'd', assignee: 'd', mode: 'execute', parents: [w2.id] }, 'v');
      await svc.claimTask(d.id, 'system');
      await svc.completeTask(d.id, { summary: 'impl', metadata: { changed_files: ['a.ts'] }, completedAt: Date.now() }, 'human');
      const w3 = await svc.createTask({ chainId: chain.id, title: 'w3', assignee: 'w', mode: 'kb', parents: [d.id] }, 'v');
      await svc.claimTask(w3.id, 'system');
      await svc.completeTask(w3.id, { summary: 'sync', metadata: { kb_url: 'http://y', page_path: '/kb/y' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
      const state = await svc.snapshot();
      // 无 commit_hash/push 证据 → 链保持 executing，不判 completed（防漂移被掩盖）
      expect(state.chains.get(chain.id)!.status).toBe('executing');
      // 全链任务均已终态，但 D 证据缺失 → 仍不收链
      expect([...state.tasks.values()].filter((x) => x.status !== 'done' && x.status !== 'archived')).toHaveLength(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('M2(Q5): createChain persists workspaceDir and survives replay projection', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's', workspaceDir: '/Users/jc/Documents/dsh-dashboard' }, 'human');
      let state = await svc.snapshot();
      expect(state.chains.get(chain.id)!.workspaceDir).toBe('/Users/jc/Documents/dsh-dashboard');
      // 重放：旧事件无 workspaceDir → 归一化为 null，新事件保留
      const svc2 = new KanbanService(new FileEventStore(dir));
      state = await svc2.snapshot();
      expect(state.chains.get(chain.id)!.workspaceDir).toBe('/Users/jc/Documents/dsh-dashboard');
      const chainNoWs = await svc.createChain({ title: 'c2', ownerSessionId: 's' }, 'human');
      expect((await svc.snapshot()).chains.get(chainNoWs.id)!.workspaceDir).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects unauthorized create', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's_1' }, 'human');
      await expect(svc.createTask({ chainId: chain.id, title: 'x', assignee: 'd', mode: 'align' }, 'p')).rejects.toThrow(/denied/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects complete without summary', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's_1' }, 'human');
      const t = await svc.createTask({ chainId: chain.id, title: 'w', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(t.id, 'system');
      await expect(svc.completeTask(t.id, { summary: '', metadata: {}, completedAt: 0 }, 'w', { boundTaskId: t.id })).rejects.toThrow(/summary/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('does not persist an illegal transition', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's_1' }, 'human');
      const task = await svc.createTask({ chainId: chain.id, title: 'w', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(task.id, 'system');
      await svc.completeTask(task.id, { summary: 'done', metadata: { kb_url: 'http://x', page_path: '/kb/x' }, completedAt: Date.now() }, 'w', { boundTaskId: task.id });

      await expect(svc.unblockTask(task.id, 'test confirms readiness', 'human')).rejects.toThrow(/only a blocked task/);

      const events = new FileEventStore(dir).readAllSync();
      expect(events.at(-1)?.kind).toBe('task/completed');
      expect(() => new KanbanService(new FileEventStore(dir))).not.toThrow();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('publishes persisted events in seq order and disposes subscriptions', async () => {
    const { svc, dir } = await fresh();
    try {
      const seen: number[] = [];
      const stop = svc.subscribe((event) => seen.push(event.seq));
      const chain = await svc.createChain({ title: 'ui', ownerSessionId: 's' }, 'human');
      await svc.createTask({ chainId: chain.id, title: 'prefetch', assignee: 'w', mode: 'file' }, 'v');
      expect(seen).toEqual([0, 1, 2]);
      stop();
      await svc.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: ['d'], testing: 't', out_of_scope: 'o',
      }, 'human');
      expect(seen).toEqual([0, 1, 2]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps the committed transition when one listener throws', async () => {
    const { svc, dir } = await fresh();
    try {
      svc.subscribe(() => { throw new Error('listener failed'); });
      const chain = await svc.createChain({ title: 'safe', ownerSessionId: 's' }, 'human');
      expect((await svc.snapshot()).chains.has(chain.id)).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('Q3&5: onTaskCompleted hook fires on w:kb complete and does not block complete when it throws', async () => {
    const { svc, dir } = await fresh();
    try {
      const called: string[] = [];
      // 钩子抛错不阻断 completeTask（登记失败仅记 warning）
      svc.setOnTaskCompleted(async (taskId) => {
        called.push(taskId);
        throw new Error('linkage boom');
      });
      const chain = await svc.createChain({ title: 'link', ownerSessionId: 's' }, 'human');
      const w2 = await svc.createTask({ chainId: chain.id, title: 'w2', assignee: 'w', mode: 'kb', parents: [] }, 'v');
      await svc.claimTask(w2.id, 'system');
      const done = await svc.completeTask(w2.id, { summary: 's', metadata: { kb_url: 'http://x', page_path: '/kb/x' }, completedAt: Date.now() }, 'w', { boundTaskId: w2.id });
      expect(done.status).toBe('done'); // 钩子抛错不阻断
      expect(called).toEqual([w2.id]);
      // 非 w:kb 任务（P 完成）不触发
      const p = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec', parents: [] }, 'v');
      await svc.claimTask(p.id, 'system');
      await svc.completeTask(p.id, { summary: 's', metadata: { artifacts_path: '/x', pt_decision: { needed: false } }, completedAt: Date.now() }, 'p', { boundTaskId: p.id });
      expect(called).toEqual([w2.id]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });


  it('W3 execution-done hook records audit before the no-branch merge skip completes', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'audit', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      const d = await svc.createTask({ chainId: chain.id, title: 'd', assignee: 'd', mode: 'align' }, 'v');
      await svc.claimTask(d.id, 'system');
      await svc.completeTask(d.id, { summary: 'impl', metadata: { changed_files: ['a.ts'] }, completedAt: Date.now() }, 'd', { boundTaskId: d.id });
      const w3 = await svc.createTask({ chainId: chain.id, title: 'w3', assignee: 'w', mode: 'kb', parents: [d.id] }, 'v');
      await svc.claimTask(w3.id, 'system');
      // 链完成核对钩子：发现主会话越权写 → auditWarning
      svc.setOnChainExecutionDone(async (cid) => {
        if (cid === chain.id) {
          await svc.auditWarning(cid, [{ source: 'main-session-scan', detail: 'main wrote workspaces/x', paths: ['/storages/kanban/workspaces/x'] }], 'system');
        }
      });
      await svc.completeTask(w3.id, { summary: 'synced', metadata: { kb_url: 'http://x', page_path: '/kb/x' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
      let state = await svc.snapshot();
      expect(state.chains.get(chain.id)!.status).toBe('completed'); // audit 不改 Chain 状态
      const warn = state.events.find((e) => e.kind === 'chain/audit-warning');
      expect(warn).toBeTruthy();
      expect(state.auditWarnings.get(chain.id)!.confirmedAt).toBeNull();
      // 用户确认 → chain/audit-confirmed，放行
      await svc.confirmAudit(chain.id, 'human');
      state = await svc.snapshot();
      const conf = state.events.find((e) => e.kind === 'chain/audit-confirmed');
      expect(conf).toBeTruthy();
      expect(state.auditWarnings.get(chain.id)!.confirmedAt).toBeTruthy();
      expect(state.chains.get(chain.id)!.status).toBe('completed');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('auditWarning only by system; confirmAudit only by human; confirm without warning rejected', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'audit2', ownerSessionId: 's' }, 'human');
      await expect(svc.auditWarning(chain.id, [{ source: 'x', detail: 'x', paths: [] }], 'human')).rejects.toThrow(/permission/);
      await expect(svc.confirmAudit(chain.id, 'v')).rejects.toThrow(/permission/);
      await expect(svc.confirmAudit(chain.id, 'human')).rejects.toThrow(/no audit warning|no warning/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('replay rebuilds auditWarnings projection (audit events do not touch chain status)', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'audit3', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      const d = await svc.createTask({ chainId: chain.id, title: 'd', assignee: 'd', mode: 'align' }, 'v');
      await svc.claimTask(d.id, 'system');
      await svc.completeTask(d.id, { summary: 'impl', metadata: {}, completedAt: Date.now() }, 'd', { boundTaskId: d.id });
      const w3 = await svc.createTask({ chainId: chain.id, title: 'w3', assignee: 'w', mode: 'kb', parents: [d.id] }, 'v');
      await svc.claimTask(w3.id, 'system');
      await svc.completeTask(w3.id, { summary: 'synced', metadata: { kb_url: 'http://x', page_path: '/kb/x' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
      await svc.auditWarning(chain.id, [{ source: 's', detail: 'd', paths: ['p'] }], 'system');
      // 重放：新服务实例从事件日志重建投影
      const svc2 = new KanbanService(new FileEventStore(dir));
      const state = await svc2.snapshot();
      expect(state.chains.get(chain.id)!.status).toBe('completed');
      expect(state.auditWarnings.get(chain.id)!.evidence[0].detail).toBe('d');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('reads catch-up events from an inclusive seq', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'catch-up', ownerSessionId: 's' }, 'human');
      await svc.createTask({ chainId: chain.id, title: 't', assignee: 'w', mode: 'file' }, 'v');
      expect((await svc.eventsSince(1)).map((event) => event.seq)).toEqual([1, 2]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('createTask sets deterministic sessionId and default rework fields', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const t = await svc.createTask({ chainId: chain.id, title: 'w1', assignee: 'w', mode: 'file' }, 'v');
      expect(t.sessionId).toBe('kbn-' + t.id);
      expect(t.reworkOfTaskId).toBeNull(); expect(t.resumeSessionId).toBeNull();
      expect(t.reviewAttempt).toBe(0); expect(t.reviewStatus).toBe('not-required');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('PT/DT complete without valid ReviewEvidence is rejected', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const dt = await svc.createTask({ chainId: chain.id, title: 'dt', assignee: 'dt', mode: 'review-impl' }, 'v');
      await svc.claimTask(dt.id, 'system');
      // verdict=pass 但无 test/diff/git 证据 → 拒绝
      await expect(svc.completeTask(dt.id, { summary: 'rev', metadata: { review_evidence: { verdict: 'pass', issues: [] } }, completedAt: Date.now() }, 'dt', { boundTaskId: dt.id }))
        .rejects.toThrow(/review evidence/);
      // 完整证据 → done（含 Task2 DT 要求的 tdd 证据 + vitest runner）
      const done = await svc.completeTask(dt.id, {
        summary: 'rev', metadata: { review_evidence: {
          verdict: 'pass', issues: [],
          test: { exit: 0, runner: 'vitest' }, build: { exit: 0 }, lint: { exit: 0 }, diff: { files: ['a.ts'] },
          git: { branch: 'x' }, openCodeReview: { conclusion: 'pass' },
          tdd: { test_files: ['a.test.ts'], test_first: true },
        } }, completedAt: Date.now(),
      }, 'dt', { boundTaskId: dt.id });
      expect(done.status).toBe('done');
      // PT 缺 plan 结构 → 拒绝
      const pt = await svc.createTask({ chainId: chain.id, title: 'pt', assignee: 'pt', mode: 'review-plan' }, 'v');
      await svc.claimTask(pt.id, 'system');
      await expect(svc.completeTask(pt.id, { summary: 'rev', metadata: { review_evidence: { verdict: 'pass', issues: [] } }, completedAt: Date.now() }, 'pt', { boundTaskId: pt.id }))
        .rejects.toThrow(/review evidence/);
      await svc.completeTask(pt.id, {
        summary: 'rev', metadata: { artifacts_path: '/ws/plan.md', review_evidence: { verdict: 'pass', issues: [] } }, completedAt: Date.now(),
      }, 'pt', { boundTaskId: pt.id });
      expect((await svc.snapshot()).tasks.get(pt.id)!.status).toBe('done');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('T8 DT 一致性输入通道：从 DT 卡 parents 解析 D 声明的 tdd.runner（无声明回落 vitest）', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'dt runner', ownerSessionId: 's', workspaceDir: '/repo' }, 'human');
      // D 交卡声明 runner=go-unit（语言无关链）
      const d = await svc.createTask({ chainId: chain.id, title: 'impl', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(d.id, 'system');
      await svc.completeTask(d.id, {
        summary: 'impl',
        metadata: {
          branch: 'feat/x', changed_files: ['internal/store/store.go'], commit_hash: 'abc1234',
          tdd: { runner: 'go-unit', command: 'go test ./...', source: 'Makefile#test', test_files: ['internal/store/store_test.go'], test_first: true },
        },
        completedAt: Date.now(),
      }, 'd', { boundTaskId: d.id });
      const review = await svc.createTask({ chainId: chain.id, title: 'review', assignee: 'dt', mode: 'review-impl', parents: [d.id] }, 'v');
      await svc.claimTask(review.id, 'system');
      const evidence = (runner: unknown) => ({
        review_evidence: {
          verdict: 'pass' as const, issues: [],
          test: { exit: 0, runner }, build: { exit: 0 }, lint: { exit: 0 },
          diff: { files: ['internal/store/store.go'] }, git: { branch: 'feat/x' },
          openCodeReview: { conclusion: 'pass' },
          tdd: { test_files: ['internal/store/store_test.go'], test_first: true },
        },
      });
      // DT 沿用旧口径写 vitest → 拒（文案含期望 go-unit 与实际 vitest）
      await expect(svc.completeTask(review.id, { summary: 'review', metadata: evidence('vitest'), completedAt: Date.now() }, 'dt', { boundTaskId: review.id }))
        .rejects.toThrow(/test\.runner 必须为 'go-unit'.*实际值="vitest"/);
      // 与 D 声明一致 → 通过
      expect((await svc.completeTask(review.id, { summary: 'review', metadata: evidence('go-unit'), completedAt: Date.now() }, 'dt', { boundTaskId: review.id })).status).toBe('done');
      // 第二个 D 卡不声明 runner（legacy 口径）→ DT 写 vitest 仍通过（回落）
      const d2 = await svc.createTask({ chainId: chain.id, title: 'impl2', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(d2.id, 'system');
      await svc.completeTask(d2.id, {
        summary: 'impl2',
        metadata: { branch: 'feat/y', changed_files: ['src/model.ts'], commit_hash: 'def5678', tdd: { test_files: ['src/model.test.ts'], test_first: true } },
        completedAt: Date.now(),
      }, 'd', { boundTaskId: d2.id });
      const review2 = await svc.createTask({ chainId: chain.id, title: 'review2', assignee: 'dt', mode: 'review-impl', parents: [d2.id] }, 'v');
      await svc.claimTask(review2.id, 'system');
      expect((await svc.completeTask(review2.id, { summary: 'review', metadata: evidence('vitest'), completedAt: Date.now() }, 'dt', { boundTaskId: review2.id })).status).toBe('done');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('createReworkTask keeps source done and links rework fields', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const p = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec', parents: ['t_x'] }, 'v');
      await svc.claimTask(p.id, 'system');
      await svc.completeTask(p.id, { summary: 'plan', metadata: { artifacts_path: '/ws/plan.md', pt_decision: { needed: false } }, completedAt: Date.now() }, 'p', { boundTaskId: p.id });
      // recordReview(failed)：仅 system 可发；投影更新 target.reviewStatus
      const issue = { severity: 'high' as const, title: 'x', detail: 'legacy detail differs', location: 'tasks.md:3', basis: 'requirement 1', problem: 'missing edge case', suggestion: 'add validation', fix: 'legacy fix differs', refs: ['1.1'], resolved: false };
      await svc.recordReview('t_pt', p.id, { verdict: 'fail', issues: [issue] }, 'system');
      const st1 = await svc.snapshot();
      expect(st1.tasks.get(p.id)!.reviewStatus).toBe('failed');
      // createReworkTask：仅 system；原 task 保持 done；新 task 带 rework 字段
      const duplicateIssue = { severity: 'medium' as const, title: 'same text aliases', detail: 'same problem', problem: 'same problem', suggestion: 'same suggestion', fix: 'same suggestion', resolved: false };
      const rework = await svc.createReworkTask({ sourceTaskId: p.id, reviewTaskId: 't_pt', reason: 'review failed', issues: [issue, duplicateIssue] }, 'system');
      expect(rework.id).not.toBe(p.id);
      expect(rework.sessionId).toBe('kbn-' + rework.id);
      expect(rework.resumeSessionId).toBeNull(); // 2026-09-07：返工=独立会话，不继承源卡会话（reworkOfTaskId 溯源）
      expect(rework.reworkOfTaskId).toBe(p.id);
      expect(rework.reworkReviewTaskId).toBe('t_pt');
      expect(rework.reviewAttempt).toBe(p.reviewAttempt + 1);
      expect(rework.reviewStatus).toBe('pending');
      expect(rework.body).toContain('关联任务项: 1.1');
      expect(rework.body).toContain('tasks.md:3');
      expect(rework.body).toContain('requirement 1');
      expect(rework.body).toContain('missing edge case');
      expect(rework.body).toContain('legacy detail differs');
      expect(rework.body).toContain('add validation');
      expect(rework.body).toContain('legacy fix differs');
      expect(rework.body.match(/same problem/g)).toHaveLength(1);
      expect(rework.body.match(/same suggestion/g)).toHaveLength(1);
      expect(rework.parents).toEqual(['t_x']); // parents 继承
      const st2 = await svc.snapshot();
      expect(st2.tasks.get(p.id)!.status).toBe('done'); // 原任务保持 done
      expect(st2.tasks.get(rework.id)!.status).toBe('todo');
      expect(st2.tasks.get(rework.id)!.reworkReviewTaskId).toBe('t_pt');
      // 非 system 不能 createReworkTask
      await expect(svc.createReworkTask({ sourceTaskId: p.id, reviewTaskId: 't_pt', reason: 'x' }, 'v')).rejects.toThrow(/permission denied/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('delivery contract gate: non-human W(kb) complete without kb_url+page_path stays running for correction', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const w2 = await svc.createTask({ chainId: chain.id, title: 'w2', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(w2.id, 'system');
      // 缺 page_path 是可修正输入：当前卡保持 running，拒绝事件保留具体字段供同一角色重提。
      await expect(svc.completeTask(w2.id, { summary: 'sync', metadata: { kb_url: 'http://x' }, completedAt: Date.now() }, 'w', { boundTaskId: w2.id }))
        .rejects.toThrow(/delivery required/);
      const state = await svc.snapshot();
      expect(state.tasks.get(w2.id)!.status).toBe('running');
      expect(state.events.some((e) => e.taskId === w2.id && e.kind === 'task/blocked')).toBe(false);
      expect(state.events.at(-1)).toMatchObject({ kind: 'task/completion-rejected', payload: { fields: ['page_path'] } });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('correctable delivery rejection keeps the same task running and accepts a corrected completion', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'correctable delivery', ownerSessionId: 's' }, 'human');
      const task = await svc.createTask({ chainId: chain.id, title: 'publish plan', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(task.id, 'system');

      await expect(svc.completeTask(task.id, {
        summary: 'plan published', metadata: { kb_url: 'https://kb.example/page' }, completedAt: Date.now(),
      }, 'w', { boundTaskId: task.id })).rejects.toThrow(/delivery required:.*page_path/);

      let state = await svc.snapshot();
      expect(state.tasks.get(task.id)?.status).toBe('running');
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/blocked')).toHaveLength(0);
      expect(state.events.at(-1)).toMatchObject({
        kind: 'task/completion-rejected',
        payload: { code: 'delivery-required', fields: ['page_path'] },
      });

      const done = await svc.completeTask(task.id, {
        summary: 'plan published',
        metadata: { kb_url: 'https://kb.example/page', page_path: 'projects/repo/chain/task.md' },
        completedAt: Date.now(),
      }, 'w', { boundTaskId: task.id });
      state = await svc.snapshot();
      expect(done.status).toBe('done');
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/completion-rejected')).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('repeated correctable rejections never auto-block or auto-rebuild the task', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'unlimited correction', ownerSessionId: 's' }, 'human');
      const task = await svc.createTask({ chainId: chain.id, title: 'publish plan', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(task.id, 'system');

      for (let attempt = 0; attempt < 5; attempt += 1) {
        await expect(svc.completeTask(task.id, {
          summary: 'plan published', metadata: { kb_url: 'https://kb.example/page' }, completedAt: Date.now(),
        }, 'w', { boundTaskId: task.id })).rejects.toThrow(/delivery required:.*page_path/);
      }

      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)?.status).toBe('running');
      expect([...state.tasks.values()].filter(value => value.replacementOfTaskId === task.id)).toHaveLength(0);
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/completion-rejected')).toHaveLength(5);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('blocked diagnostics classify the human-facing reason and keep every block event', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'blocked diagnosis', ownerSessionId: 's' }, 'human');
      const task = await svc.createTask({ chainId: chain.id, title: 'blocked task', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(task.id, 'system');
      await svc.blockTask(task.id, 'model-unavailable: provider credential needs attention', 'system');

      const state = await svc.snapshot();
      const block = state.events.find(event => event.taskId === task.id && event.kind === 'task/blocked')!;
      expect(state.tasks.get(task.id)?.status).toBe('blocked');
      expect(block.payload).toMatchObject({
        reason: 'model-unavailable: provider credential needs attention',
        category: 'environment', owner: 'human-env',
        diagnosis: { failedChecks: ['model-unavailable: provider credential needs attention'], attempts: 0 },
      });
      expect(block.payload['diagnosis']).toMatchObject({ firstSeenSeq: block.seq });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('manual blocked cycles stay human-controlled past three blocks and record the selected disposition', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'manual blocked cycles', ownerSessionId: 's' }, 'human');
      const task = await svc.createTask({ chainId: chain.id, title: 'blocked task', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(task.id, 'system');

      for (let cycle = 1; cycle <= 4; cycle += 1) {
        await svc.blockTask(task.id, `human review ${cycle}`, 'human');
        const ready = await svc.unblockTask(task.id, { disposition: 'continue', reason: `continue after review ${cycle}` }, 'human');
        expect(ready.status).toBe('ready');
        await svc.claimTask(task.id, 'system');
      }

      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)?.status).toBe('running');
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/blocked')).toHaveLength(4);
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/unblocked')).toHaveLength(4);
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/unblocked')[3]?.payload)
        .toMatchObject({ disposition: 'continue', reason: 'continue after review 4' });
      expect([...state.tasks.values()].filter(value => value.replacementOfTaskId === task.id)).toHaveLength(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('human abandon-and-rebuild atomically archives the blocked task and creates one linked replacement', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'replacement', ownerSessionId: 's' }, 'human');
      const parent = await svc.createTask({ chainId: chain.id, title: 'parent', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(parent.id, 'system');
      await svc.completeTask(parent.id, { summary: 'parent done', metadata: { artifacts_path: '/repo/change', pt_decision: { needed: false, reason: 'No implementation review required for the fixture.' } }, completedAt: Date.now() }, 'p', { boundTaskId: parent.id });
      const task = await svc.createTask({ chainId: chain.id, title: 'implement', body: 'approved task body', assignee: 'd', mode: 'execute', parents: [parent.id] }, 'v');
      await svc.claimTask(task.id, 'system');
      await svc.blockTask(task.id, 'environment unavailable', 'system');

      await expect(svc.replaceBlockedTask(task.id, 'restart with recovered workspace', 'd')).rejects.toThrow(/permission denied/);
      const [replacement, concurrent] = await Promise.all([
        svc.replaceBlockedTask(task.id, 'restart with recovered workspace', 'human'),
        svc.replaceBlockedTask(task.id, 'double click', 'human'),
      ]);
      const duplicate = await svc.replaceBlockedTask(task.id, 'duplicate click', 'human');
      const state = await svc.snapshot();
      expect(concurrent.id).toBe(replacement.id);
      expect(duplicate.id).toBe(replacement.id);
      expect(state.tasks.get(task.id)).toMatchObject({ status: 'archived', replacedByTaskId: replacement.id });
      expect(replacement).toMatchObject({
        status: 'todo', title: 'implement', assignee: 'd', mode: 'execute', parents: [parent.id],
        body: expect.stringContaining('approved task body'), replacementOfTaskId: task.id,
      });
      expect(replacement.body).toContain('restart with recovered workspace');
      expect(state.events.filter(event => event.kind === 'task/created' && event.payload['replacementOfTaskId'] === task.id)).toHaveLength(1);
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/unblocked')).toHaveLength(0);
      expect(state.events.find(event => event.taskId === task.id && event.kind === 'task/archived')?.payload)
        .toMatchObject({ disposition: 'abandon', replacedByTaskId: replacement.id });
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/blocked')).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects abandon-and-rebuild unless the source is currently blocked', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'replacement state', ownerSessionId: 's' }, 'human');
      const task = await svc.createTask({ chainId: chain.id, title: 'blocked once', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(task.id, 'system');
      await svc.blockTask(task.id, 'environment unavailable', 'system');
      await svc.unblockTask(task.id, { disposition: 'external-fixed', reason: 'fixed' }, 'human');
      await expect(svc.replaceBlockedTask(task.id, 'must not archive a ready task', 'human'))
        .rejects.toThrow(/only a blocked task/);
      expect((await svc.snapshot()).tasks.get(task.id)?.status).toBe('ready');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('does not allow the generic archive action to bypass blocked disposition', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'archive guard', ownerSessionId: 's' }, 'human');
      const task = await svc.createTask({ chainId: chain.id, title: 'blocked', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(task.id, 'system');
      await svc.blockTask(task.id, 'needs decision', 'system');
      await expect(svc.archiveTask(task.id, 'human')).rejects.toThrow(/disposition/);
      expect((await svc.snapshot()).tasks.get(task.id)?.status).toBe('blocked');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('a corrected D tdd declaration error is returned to the same running card', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'd rejection', ownerSessionId: 's' }, 'human');
      const task = await svc.createTask({ chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(task.id, 'system');
      await expect(svc.completeTask(task.id, {
        summary: 'impl', metadata: { changed_files: ['a.ts'], commit_hash: 'abc123' }, completedAt: Date.now(),
      }, 'd', { boundTaskId: task.id })).rejects.toThrow(/tdd declaration/);
      expect((await svc.snapshot()).tasks.get(task.id)?.status).toBe('running');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('delivery contract gate: human force-complete W(kb) without page_path → rejected (no done-but-missing)', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const w2 = await svc.createTask({ chainId: chain.id, title: 'w2', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(w2.id, 'system');
      // human 强制收尾缺 page_path → 同样拒收且不产生 done-but-missing；可补齐后重提。
      await expect(svc.completeTask(w2.id, { summary: 'sync', metadata: { kb_url: 'http://x' }, completedAt: Date.now() }, 'human', { boundTaskId: w2.id }))
        .rejects.toThrow(/delivery required/);
      const state = await svc.snapshot();
      expect(state.tasks.get(w2.id)!.status).toBe('running');
      expect(state.events.some((e) => e.taskId === w2.id && e.kind === 'task/completed')).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('Q4: 注入 kbUrlBase 后 kb_url host 前缀错 → 交付闸拒收（防 LLM 手写 127.0.0.1:3080）', async () => {
    const base = 'http://kb.example.local:3000';
    const { svc, dir } = await fresh(base);
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const w2 = await svc.createTask({ chainId: chain.id, title: 'w2', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(w2.id, 'system');
      // 正确 host → 通过
      await svc.completeTask(w2.id, { summary: 'sync', metadata: { kb_url: base + '/#/page/projects/ws/ch_1/t_1.md', page_path: 'projects/ws/ch_1/t_1.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w2.id });
      let state = await svc.snapshot();
      expect(state.tasks.get(w2.id)!.status).toBe('done');
      // 错误 host（127.0.0.1:3080）→ 拒收，原因带可读说明
      const w3 = await svc.createTask({ chainId: chain.id, title: 'w3', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(w3.id, 'system');
      await expect(svc.completeTask(w3.id, { summary: 'sync', metadata: { kb_url: 'http://127.0.0.1:3080/#/page/projects/ws/ch_1/t_2.md', page_path: 'projects/ws/ch_1/t_2.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id }))
        .rejects.toThrow(/delivery required/);
      state = await svc.snapshot();
      expect(state.tasks.get(w3.id)!.status).toBe('running');
      expect(state.events.some((e) => e.taskId === w3.id && e.kind === 'task/completed')).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('kbUrlBase getter 热生效：改 getter 返回新 base 后，w:kb 完成校验用新 host 前缀', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kbs-'));
    try {
      let base = 'http://old';
      const svc = new KanbanService(new FileEventStore(dir), () => base);
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const w = await svc.createTask({ chainId: chain.id, title: 'w2', assignee: 'w', mode: 'kb' }, 'v');
      await svc.claimTask(w.id, 'system');
      base = 'http://new';
      await expect(
        svc.completeTask(w.id, { summary: 's', metadata: { kb_url: 'http://old/page', page_path: '/kb/x' }, completedAt: Date.now() }, 'w', { boundTaskId: w.id }),
      ).rejects.toThrow(/host 前缀必须为 http:\/\/new/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('P(openspec) complete 缺 pt_decision → 拒收并保留 running（hard gate）', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const p = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(p.id, 'system');
      // 缺 pt_decision → 拒收并保留 P 卡身份，补齐后可重提。
      await expect(svc.completeTask(p.id, { summary: 'plan', metadata: { artifacts_path: '/ws/p.md' }, completedAt: 0 }, 'p', { boundTaskId: p.id }))
        .rejects.toThrow(/pt_decision/i);
      const state = await svc.snapshot();
      expect(state.tasks.get(p.id)!.status).toBe('running');
      expect(state.events.some((e) => e.taskId === p.id && e.kind === 'task/completed')).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('P0: createTask 拒绝非终态语义上游（blocked P 后建 PT 被硬拦）', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's_1' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      const p = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
      // P 被阻塞（模拟事故：任务须先 running，task/blocked 才合法；P 角色绑定自身任务后可 block）
      await svc.claimTask(p.id, 'system');
      await svc.blockTask(p.id, 'kb-insufficient', 'p', { boundTaskId: p.id });
      // 无显式 parents 建 PT → 语义上游 p blocked → 拒绝
      await expect(svc.createTask({ chainId: chain.id, title: 'pt', assignee: 'pt', mode: 'review-plan' }, 'v'))
        .rejects.toThrow(/未终态/);
      // P 解除阻塞并完成（blocked 只能 unblock→ready，再 claim→running→complete）
      await svc.unblockTask(p.id, 'test confirms readiness', 'human');
      await svc.claimTask(p.id, 'system');
      await svc.completeTask(p.id, { summary: 'plan', metadata: { artifacts_path: '/ws/plan.md', pt_decision: { needed: true, reason: 'r' } }, completedAt: 0 }, 'p', { boundTaskId: p.id });
      const pt = await svc.createTask({ chainId: chain.id, title: 'pt', assignee: 'pt', mode: 'review-plan' }, 'v');
      expect(pt.assignee).toBe('pt');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('P0: 显式 parents（复审卡）不受非终态硬拦', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's_1' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      const p = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(p.id, 'system');
      await svc.completeTask(p.id, { summary: 'plan', metadata: { artifacts_path: '/ws/plan.md', pt_decision: { needed: true, reason: 'r' } }, completedAt: 0 }, 'p', { boundTaskId: p.id });
      // 返工 P（todo，非终态）+ 复审卡显式 parents=[rework.id] → 必须放行
      const rework = await svc.createTask({ chainId: chain.id, title: '[返工] p', assignee: 'p', mode: 'openspec' }, 'v');
      const review = await svc.createTask({ chainId: chain.id, title: '计划复审', assignee: 'pt', mode: 'review-plan', parents: [rework.id] }, 'v');
      expect(review.parents).toEqual([rework.id]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('P1: 仅 human 可改名（链标题 + 任务标题），V 改名被拒', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: '【需求】旧', ownerSessionId: 's_1' }, 'human');
      const t = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
      const c1 = await svc.updateChainTitle(chain.id, '【需求】新', 'human');
      expect(c1.title).toBe('【需求】新');
      const t1 = await svc.renameTask(t.id, 'p-新', 'human');
      expect(t1.title).toBe('p-新');
      await expect(svc.renameTask(t.id, 'p-v', 'v')).rejects.toThrow(/permission/);
      await expect(svc.updateChainTitle(chain.id, '【需求】v', 'v')).rejects.toThrow(/permission/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('createChain/createTask reject empty title at tool boundary', async () => {
    const { svc, dir } = await fresh();
    try {
      await expect(svc.createChain({ title: '  ', ownerSessionId: 's_1' }, 'human')).rejects.toThrow(/title required/);
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's_1' }, 'human');
      await expect(svc.createTask({ chainId: chain.id, title: '', assignee: 'w', mode: 'file' }, 'v')).rejects.toThrow(/title required/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('deleteChain purges chain events (human only) and survives reopen', async () => {
    const { svc, dir } = await fresh();
    try {
      const keep = await svc.createChain({ title: 'keep', ownerSessionId: 's_1' }, 'human');
      const gone = await svc.createChain({ title: 'gone', ownerSessionId: 's_1' }, 'human');
      const t = await svc.createTask({ chainId: gone.id, title: 'w1', assignee: 'w', mode: 'file' }, 'v');
      await svc.claimTask(t.id, 'system');
      await expect(svc.deleteChain(gone.id, 'v')).rejects.toThrow(/permission/);
      await svc.deleteChain(gone.id, 'human');
      let state = await svc.snapshot();
      expect(state.chains.has(gone.id)).toBe(false);
      expect(state.tasks.has(t.id)).toBe(false);
      expect(state.chains.get(keep.id)!.title).toBe('keep');
      // 重启重投影：purge 已落盘，空标题链不再复活
      const svc2 = new KanbanService(new FileEventStore(dir));
      state = await svc2.snapshot();
      expect(state.chains.has(gone.id)).toBe(false);
      expect(state.tasks.has(t.id)).toBe(false);
      await expect(svc2.deleteChain(gone.id, 'human')).rejects.toThrow(/unknown chain/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('createReworkTask replaces the original workflow with a focused repair card', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's_1' }, 'human');
      const p = await svc.createTask({ chainId: chain.id, title: 'p', body: '## P 阶段任务体要求（计划者，非执行者）…', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(p.id, 'system');
      await svc.completeTask(p.id, { summary: 'SOURCE_PLAN_SUMMARY_DUPLICATES_ARTIFACT_AND_SPEC '.repeat(20), metadata: { artifacts_path: '/ws/plan.md', pt_decision: { needed: false } }, completedAt: 0 }, 'p', { boundTaskId: p.id });
      const rework = await svc.createReworkTask({ sourceTaskId: p.id, reviewTaskId: 'x', reason: 'review failed' }, 'system');
      expect(rework.body).not.toContain(p.body);
      expect(rework.body).toContain('本轮修复清单');
      expect(rework.body).toContain('artifacts_path=/ws/plan.md');
      expect(rework.body).not.toContain('SOURCE_PLAN_SUMMARY_DUPLICATES_ARTIFACT_AND_SPEC');
      expect(rework.body.length).toBeGreaterThan(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('blockChain (防线A)', () => {
  it('executing 链 → 发 chain/blocked 事件，status 变 blocked', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'blkchain-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      await svc.blockChain(chain.id, 'stall-watchdog: no progress');
      const st = await svc.snapshot();
      expect(st.chains.get(chain.id)!.status).toBe('blocked');
      const ev = st.events.find((e) => e.kind === 'chain/blocked');
      expect(ev!.payload['reason']).toContain('stall-watchdog');
      expect(ev!.author).toBe('system');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('planning 链调用即抛（fail-closed）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'blkchain2-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      await expect(svc.blockChain(chain.id, 'x')).rejects.toThrow(/executing/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('reopenChain / waiveReview (人工恢复，2026-09-15)', () => {
  /** 建链 → 规格卡批准 → P 卡 done（reviewStatus 保持 pending，供豁免用例）。 */
  async function setup(svc: KanbanService) {
    const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
    const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
    await svc.approveSpecCard(card.id, 'human');
    const p = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
    await svc.claimTask(p.id, 'system');
    await svc.completeTask(p.id, { summary: 'plan', metadata: { artifacts_path: '/x/plan', pt_decision: { needed: true, reason: 'r' } }, completedAt: Date.now() }, 'p', { boundTaskId: p.id });
    return { chain, p };
  }

  it('blocked 链 → chain/reopened + [recovery] 评论；done 卡不被触碰；重放安全', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reopen-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const { chain, p } = await setup(svc);
      await svc.blockChain(chain.id, 'stall-watchdog');
      const ev = await svc.reopenChain(chain.id, '人工裁决恢复原链', 'human');
      expect(ev.kind).toBe('chain/reopened');
      expect(ev.author).toBe('human');
      const st = await svc.snapshot();
      expect(st.chains.get(chain.id)!.status).toBe('executing');
      expect(st.tasks.get(p.id)!.status).toBe('done'); // ERR-20260817-003：done 卡状态不变
      const comments = st.events.filter((e) => e.kind === 'task/commented' && String(e.payload['body']).includes('[recovery]'));
      expect(comments.length).toBe(1);
      expect(String(comments[0]!.payload['body'])).toContain('人工裁决恢复原链');
      // 重放安全：新实例从事件流重建仍为 executing
      const svc2 = new KanbanService(new FileEventStore(dir));
      const st2 = await svc2.snapshot();
      expect(st2.chains.get(chain.id)!.status).toBe('executing');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('非 blocked 链调用即抛（fail-closed）；非 human 拒；reason 必填', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reopen2-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const { chain } = await setup(svc); // executing 中
      await expect(svc.reopenChain(chain.id, 'x', 'human')).rejects.toThrow(/blocked/);
      await svc.blockChain(chain.id, 'stall');
      await expect(svc.reopenChain(chain.id, 'x', 'v')).rejects.toThrow(/permission/);
      await expect(svc.reopenChain(chain.id, 'x', 'system')).rejects.toThrow(/permission/);
      await expect(svc.reopenChain(chain.id, '  ', 'human')).rejects.toThrow(/reason required/);
      await expect(svc.reopenChain('ch_none', 'x', 'human')).rejects.toThrow(/unknown chain/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('waiveReview：目标 failed → waived + [recovery] 评论；非 failed/gave-up 目标拒', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'waive-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const { chain, p } = await setup(svc);
      const pt = await svc.createTask({ chainId: chain.id, title: '计划复审', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
      // 未评审（not-required，首轮卡默认；pending 仅返工卡）→ 拒（防误豁免）
      const st0 = await svc.snapshot();
      expect(st0.tasks.get(p.id)!.reviewStatus).toBe('not-required');
      await expect(svc.waiveReview(pt.id, p.id, 'x', 'human')).rejects.toThrow(/failed\|gave-up/);
      // 造 fail → 豁免
      await svc.recordReview(pt.id, p.id, { verdict: 'fail', issues: [{ severity: 'high', title: 'x', detail: 'y', resolved: false }] }, 'system');
      const st1 = await svc.snapshot();
      expect(st1.tasks.get(p.id)!.reviewStatus).toBe('failed');
      const ev = await svc.waiveReview(pt.id, p.id, 'PT 遗留问题非业务阻塞', 'human');
      expect(ev.kind).toBe('review/waived');
      const st2 = await svc.snapshot();
      expect(st2.tasks.get(p.id)!.reviewStatus).toBe('waived');
      expect(st2.tasks.get(p.id)!.status).toBe('done'); // done 卡状态不变
      const recovery = st2.events.filter((e) => e.kind === 'task/commented' && String(e.payload['body']).includes('[recovery]'));
      expect(recovery.length).toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects waiving a stale failed review after a later review of the same root fails', async () => {
    const { svc, dir } = await fresh();
    try {
      const { chain, p } = await setup(svc);
      const reviewA = await svc.createTask({ chainId: chain.id, title: 'first review', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
      const evidence = { verdict: 'fail' as const, issues: [{ severity: 'high' as const, title: 'x', detail: 'y', resolved: false }] };
      await svc.recordReview(reviewA.id, p.id, evidence, 'system');
      const cycle = await svc.createReworkCycle({
        sourceTaskId: p.id, reviewTaskId: reviewA.id, reason: 'first review failed', issues: evidence.issues,
        followup: { title: 'second review', assignee: 'pt', mode: 'review-plan', body: 'recheck' },
      }, 'system');
      expect(cycle).not.toBeNull();
      await svc.recordReview(cycle!.review.id, cycle!.rework.id, evidence, 'system');
      const before = (await svc.snapshot()).events;

      await expect(svc.waiveReview(reviewA.id, p.id, 'stale review', 'human')).rejects.toThrow(/latest.*review/i);
      const afterStaleAttempt = await svc.snapshot();
      expect(afterStaleAttempt.events).toEqual(before);
      expect(afterStaleAttempt.tasks.get(p.id)?.reviewStatus).toBe('failed');

      await expect(svc.waiveReview(cycle!.review.id, p.id, 'latest review', 'human')).resolves.toMatchObject({ kind: 'review/waived' });
      expect((await svc.snapshot()).tasks.get(p.id)?.reviewStatus).toBe('waived');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.each(['todo', 'ready', 'failed', 'blocked', 'running'] as const)(
    'waiveReview closes only its linked rework from %s with legal events',
    async (initialStatus) => {
      const { svc, dir } = await fresh();
      try {
        const { chain, p } = await setup(svc);
        const review = await svc.createTask({ chainId: chain.id, title: '计划复审', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
        const issue = { severity: 'high' as const, title: '缺项', detail: '需要修复', refs: ['1.1'], resolved: false };
        await svc.recordReview(review.id, p.id, { verdict: 'fail', issues: [issue] }, 'system');
        const rework = await svc.createReworkTask({ sourceTaskId: p.id, reviewTaskId: review.id, reason: 'review failed', issues: [issue] }, 'system');
        const unrelatedReview = await svc.createTask({ chainId: chain.id, title: '另一轮复审', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
        const unrelated = await svc.createReworkTask({ sourceTaskId: p.id, reviewTaskId: unrelatedReview.id, reason: 'other review' }, 'system');

        if (initialStatus !== 'todo') await svc.claimTask(rework.id, 'system');
        if (initialStatus === 'ready') {
          await svc.blockTask(rework.id, 'hold', 'human');
          await svc.unblockTask(rework.id, 'ready to resume', 'human');
        } else if (initialStatus === 'failed') {
          await svc.failTask(rework.id, 'implementation failed', 'system');
        } else if (initialStatus === 'blocked') {
          await svc.blockTask(rework.id, 'needs human input', 'human');
        }
        const before = (await svc.snapshot()).events.length;

        await svc.waiveReview(review.id, p.id, '已人工裁决', 'human');
        const state = await svc.snapshot();
        expect(state.tasks.get(p.id)?.status).toBe('done');
        expect(state.tasks.get(rework.id)?.status).toBe('archived');
        expect(state.tasks.get(unrelated.id)?.status).toBe('todo');
        expect(state.tasks.get(p.id)?.reviewStatus).toBe('waived');
        const appended = state.events.slice(before);
        expect(appended[0]).toMatchObject({ kind: 'review/waived', author: 'human', payload: { reason: '已人工裁决' } });
        const reworkEvents = state.events.slice(before).filter((event) => event.taskId === rework.id);
        expect(reworkEvents.map((event) => event.kind)).toEqual(
          initialStatus === 'running'
            ? ['task/blocked', 'task/archived', 'task/commented']
            : ['task/archived', 'task/commented'],
        );
        if (initialStatus === 'running') expect(reworkEvents[0]).toMatchObject({ author: 'system', payload: { reason: 'waived-rework-closed' } });
        expect(reworkEvents.at(-2)).toMatchObject({ author: 'human' });
        expect(reworkEvents.at(-1)).toMatchObject({ kind: 'task/commented', author: 'system', payload: { body: expect.stringContaining('[waived-rework-closed]') } });
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  );

  it('waiver committed before rework creation prevents the review flow from creating runnable work', async () => {
    const { svc, dir } = await fresh();
    try {
      const { chain, p } = await setup(svc);
      const review = await svc.createTask({ chainId: chain.id, title: '计划复审', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
      const evidence = { verdict: 'fail' as const, issues: [{ severity: 'high' as const, title: '缺项', detail: '补充细节', refs: ['1.1'], resolved: false }] };
      await svc.recordReview(review.id, p.id, evidence, 'system');
      await svc.waiveReview(review.id, p.id, '人工裁决通过', 'human');
      const before = (await svc.snapshot()).events.length;

      const cycle = await svc.createReworkCycle({
        sourceTaskId: p.id, reviewTaskId: review.id, reason: 'review failed', issues: evidence.issues,
        followup: { title: '计划复审', assignee: 'pt', mode: 'review-plan', body: 'recheck' },
      }, 'system');
      const state = await svc.snapshot();
      expect(cycle).toBeNull();
      expect([...state.tasks.values()].filter((task) => task.reworkReviewTaskId === review.id)).toHaveLength(0);
      expect(state.events).toHaveLength(before);
      expect(state.tasks.get(p.id)?.status).toBe('done');
      expect(state.tasks.get(p.id)?.reviewStatus).toBe('waived');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('creates the rework and its follow-up review in one batch for an active failed review', async () => {
    const { svc, dir } = await fresh();
    try {
      const { chain, p } = await setup(svc);
      const review = await svc.createTask({ chainId: chain.id, title: '计划复审', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
      const evidence = { verdict: 'fail' as const, issues: [{ severity: 'high' as const, title: '缺项', detail: '补充细节', refs: ['1.1'], resolved: false }] };
      await svc.recordReview(review.id, p.id, evidence, 'system');
      const before = (await svc.snapshot()).events.length;

      const cycle = await svc.createReworkCycle({
        sourceTaskId: p.id, reviewTaskId: review.id, reason: 'review failed', issues: evidence.issues,
        followup: { title: '计划复审', assignee: 'pt', mode: 'review-plan', body: 'recheck' },
      }, 'system');
      expect(cycle).not.toBeNull();
      expect(cycle!.rework.reworkReviewTaskId).toBe(review.id);
      expect(cycle!.rework.reworkOfTaskId).toBe(p.id);
      expect(cycle!.review.parents).toEqual([cycle!.rework.id]);
      expect(cycle!.review.body).toBe('recheck');
      const added = (await svc.snapshot()).events.slice(before);
      expect(added.map((event) => [event.kind, event.author])).toEqual([['task/created', 'system'], ['task/created', 'v']]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('waiver archives the exact pending follow-up review so V has no orphan latest review card', async () => {
    const { svc, dir } = await fresh();
    try {
      const { chain, p } = await setup(svc);
      const review = await svc.createTask({ chainId: chain.id, title: '计划复审', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
      const evidence = { verdict: 'fail' as const, issues: [{ severity: 'high' as const, title: '缺项', detail: '补充细节', refs: ['1.1'], resolved: false }] };
      await svc.recordReview(review.id, p.id, evidence, 'system');
      const cycle = await svc.createReworkCycle({
        sourceTaskId: p.id, reviewTaskId: review.id, reason: 'review failed', issues: evidence.issues,
        followup: { title: '计划复审', assignee: 'pt', mode: 'review-plan', body: 'recheck' },
      }, 'system');
      expect(cycle).not.toBeNull();
      const otherReview = await svc.createTask({ chainId: chain.id, title: '其他复审', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
      const otherRework = await svc.createReworkTask({ sourceTaskId: p.id, reviewTaskId: otherReview.id, reason: 'other' }, 'system');
      const otherFollowup = await svc.createTask({ chainId: chain.id, title: '其他后续复审', assignee: 'pt', mode: 'review-plan', parents: [otherRework.id], reviewAttempt: otherRework.reviewAttempt }, 'v');

      await svc.waiveReview(review.id, p.id, '人工接受原计划', 'human');
      const state = await svc.snapshot();
      expect(state.tasks.get(p.id)?.status).toBe('done');
      expect(state.tasks.get(cycle!.rework.id)?.status).toBe('archived');
      expect(state.tasks.get(cycle!.review.id)?.status).toBe('archived');
      expect(state.tasks.get(otherRework.id)?.status).toBe('todo');
      expect(state.tasks.get(otherFollowup.id)?.status).toBe('todo');
      expect([...state.tasks.values()].filter((task) => task.reworkReviewTaskId === review.id && task.status !== 'archived' && task.status !== 'done')).toHaveLength(0);
      expect(state.tasks.get(cycle!.review.id)?.parents).toEqual([cycle!.rework.id]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('waiver in a rework round archives the next rework but preserves its completed source', async () => {
    const { svc, dir } = await fresh();
    try {
      const { chain, p } = await setup(svc);
      const firstReview = await svc.createTask({ chainId: chain.id, title: '首轮复审', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
      const issue = { severity: 'high' as const, title: '缺项', detail: '补充细节', refs: ['1.1'], resolved: false };
      await svc.recordReview(firstReview.id, p.id, { verdict: 'fail', issues: [issue] }, 'system');
      const firstRework = await svc.createReworkTask({ sourceTaskId: p.id, reviewTaskId: firstReview.id, reason: 'first failed', issues: [issue] }, 'system');
      await svc.claimTask(firstRework.id, 'system');
      await svc.completeTask(firstRework.id, { summary: 'reworked plan', metadata: { artifacts_path: '/ws/reworked', pt_decision: { needed: false } }, completedAt: Date.now() }, 'p', { boundTaskId: firstRework.id });

      const review = await svc.createTask({ chainId: chain.id, title: '返工复审', assignee: 'pt', mode: 'review-plan', parents: [firstRework.id], reviewAttempt: firstRework.reviewAttempt }, 'v');
      await svc.recordReview(review.id, p.id, { verdict: 'fail', issues: [issue] }, 'system');
      const cycle = await svc.createReworkCycle({
        sourceTaskId: firstRework.id, reviewTaskId: review.id, reason: 'second failed', issues: [issue],
        followup: { title: '返工复审', assignee: 'pt', mode: 'review-plan', body: 'recheck' },
      }, 'system');
      expect(cycle).not.toBeNull();

      await svc.waiveReview(review.id, p.id, '接受当前返工产物', 'human');
      const state = await svc.snapshot();
      expect(state.tasks.get(p.id)?.status).toBe('done');
      expect(state.tasks.get(firstRework.id)?.status).toBe('done');
      expect(state.tasks.get(cycle!.rework.id)?.status).toBe('archived');
      expect(state.tasks.get(cycle!.review.id)?.status).toBe('archived');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('ambiguous rework links reject waiver before any event is appended', async () => {
    const { svc, dir } = await fresh();
    try {
      const { chain, p } = await setup(svc);
      const review = await svc.createTask({ chainId: chain.id, title: '计划复审', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
      await svc.recordReview(review.id, p.id, { verdict: 'fail', issues: [] }, 'system');
      const first = await svc.createReworkTask({ sourceTaskId: p.id, reviewTaskId: review.id, reason: 'first' }, 'system');
      const second = await svc.createReworkTask({ sourceTaskId: p.id, reviewTaskId: review.id, reason: 'second' }, 'system');
      const before = (await svc.snapshot()).events;

      await expect(svc.waiveReview(review.id, p.id, 'ambiguous relation', 'human')).rejects.toThrow(/multiple rework tasks/);
      const state = await svc.snapshot();
      expect(state.events).toEqual(before);
      expect(state.tasks.get(p.id)?.reviewStatus).toBe('failed');
      expect(state.tasks.get(first.id)?.status).toBe('todo');
      expect(state.tasks.get(second.id)?.status).toBe('todo');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('ambiguous legacy rework candidates reject waiver before any event is appended', async () => {
    const { svc, dir } = await fresh();
    try {
      const { chain, p } = await setup(svc);
      const review = await svc.createTask({ chainId: chain.id, title: '计划复审', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
      await svc.recordReview(review.id, p.id, { verdict: 'fail', issues: [] }, 'system');
      const first = await svc.createReworkTask({ sourceTaskId: p.id, reviewTaskId: review.id, reason: 'first' }, 'system');
      const second = await svc.createReworkTask({ sourceTaskId: p.id, reviewTaskId: review.id, reason: 'second' }, 'system');
      const legacyEvents = new FileEventStore(dir).readAllSync().map((event) => {
        if (event.kind !== 'task/created' || (event.taskId !== first.id && event.taskId !== second.id)) return event;
        const payload = { ...event.payload };
        delete payload['reworkReviewTaskId'];
        return { ...event, payload };
      });
      writeFileSync(join(dir, 'events.jsonl'), legacyEvents.map((event) => JSON.stringify(event)).join('\n') + '\n');
      const legacySvc = new KanbanService(new FileEventStore(dir));
      const before = (await legacySvc.snapshot()).events;

      await expect(legacySvc.waiveReview(review.id, p.id, 'ambiguous legacy relation', 'human')).rejects.toThrow(/multiple rework tasks/);
      const state = await legacySvc.snapshot();
      expect(state.events).toEqual(before);
      expect(state.tasks.get(p.id)?.reviewStatus).toBe('failed');
      expect(state.tasks.get(first.id)?.status).toBe('todo');
      expect(state.tasks.get(second.id)?.status).toBe('todo');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('waiver batch IO failure leaves the old event log and projection intact after restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'waive-atomic-'));
    try {
      class FailBatchBeforeRenameStore extends FileEventStore {
        protected commitBatch(tempPath: string, contents: string): void {
          writeFileSync(tempPath, contents);
          throw new Error('injected waiver batch failure');
        }
      }
      const svc = new KanbanService(new FailBatchBeforeRenameStore(dir));
      const { chain, p } = await setup(svc);
      const review = await svc.createTask({ chainId: chain.id, title: '计划复审', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
      await svc.recordReview(review.id, p.id, { verdict: 'fail', issues: [{ severity: 'high', title: 'x', detail: 'y', refs: ['1.1'], resolved: false }] }, 'system');
      const rework = await svc.createReworkTask({ sourceTaskId: p.id, reviewTaskId: review.id, reason: 'review failed' }, 'system');
      await svc.claimTask(rework.id, 'system');
      const original = new FileEventStore(dir).readAllSync();

      await expect(svc.waiveReview(review.id, p.id, '人工接受原计划', 'human')).rejects.toThrow('injected waiver batch failure');
      const live = await svc.snapshot();
      expect(live.tasks.get(p.id)?.reviewStatus).toBe('failed');
      expect(live.tasks.get(rework.id)?.status).toBe('running');
      expect(live.events.some((event) => event.kind === 'review/waived')).toBe(false);
      const current = new FileEventStore(dir).readAllSync();
      expect(current).toEqual(original);
      const replayed = await new KanbanService(new FileEventStore(dir)).snapshot();
      expect(replayed.tasks.get(p.id)?.reviewStatus).toBe('failed');
      expect(replayed.tasks.get(rework.id)?.status).toBe('running');
      expect(replayed.events.some((event) => event.kind === 'review/waived')).toBe(false);
      expect(replayed.events.some((event) => event.kind === 'task/archived' && event.taskId === rework.id)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('waiveReview：非 human 拒；未知目标任务抛', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'waive2-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const { p } = await setup(svc);
      await expect(svc.waiveReview('t_none', p.id, 'x', 'human')).rejects.toThrow(/unknown|failed\|gave-up/);
      await expect(svc.waiveReview('t_none', p.id, 'x', 'system')).rejects.toThrow(/permission/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('noteImDeliveryFailed (IM 投递失败留痕)', () => {
  it('仅 system 可发；事件落盘且不改链状态；重放安全', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imfail-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      await expect(svc.noteImDeliveryFailed(chain.id, 'x', 'v')).rejects.toThrow(/permission/);
      const ev = await svc.noteImDeliveryFailed(chain.id, '企微投递失败：bot-not-connected', 'system');
      expect(ev.kind).toBe('chain/im-delivery-failed');
      const st = await svc.snapshot();
      expect(st.chains.get(chain.id)!.status).toBe('planning'); // 非状态转换
      // 重放安全：projection 对该 kind 无 case（no-op），新实例不抛
      const svc2 = new KanbanService(new FileEventStore(dir));
      const st2 = await svc2.snapshot();
      expect(st2.events.some((e) => e.kind === 'chain/im-delivery-failed')).toBe(true);
      expect(st2.chains.get(chain.id)!.status).toBe('planning');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('未知链抛错', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imfail2-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      await expect(svc.noteImDeliveryFailed('ch_none', 'x', 'system')).rejects.toThrow(/unknown chain/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('SpecCard targetBranch（diff 基准真源）', () => {
  const SECTIONS = { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' };
  it('创建带 target_branch → 落库真源字段；specCardBranchOf 同步可读', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, SECTIONS, 'human', 'release/1.0');
      expect(card.targetBranch).toBe('release/1.0');
      const state = await svc.snapshot();
      expect(state.specCards.get(card.id)!.targetBranch).toBe('release/1.0');
      // 同步读取（gate hook 路径）：链 → 规格卡 → targetBranch
      expect(svc.specCardBranchOf(chain.id)).toBe('release/1.0');
      expect(svc.specCardBranchOf('ch_none')).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('创建不带 target_branch（缺省/空串）→ 落 null（存量兼容）', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const legacy = await svc.createSpecCard(chain.id, SECTIONS, 'human');
      expect(legacy.targetBranch).toBeNull();
      expect(svc.specCardBranchOf(chain.id)).toBeNull();
      const empty = await svc.createSpecCard(chain.id, SECTIONS, 'human', '  ');
      expect(empty.targetBranch).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('非法 targetBranch（旗标注入/非白名单字符）→ 拒绝建卡', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      await expect(svc.createSpecCard(chain.id, SECTIONS, 'human', '--upload-pack=/x')).rejects.toThrow(/invalid targetBranch/);
      await expect(svc.createSpecCard(chain.id, SECTIONS, 'human', 'main; rm -rf /')).rejects.toThrow(/invalid targetBranch/);
      await expect(svc.createSpecCard(chain.id, SECTIONS, 'human', 42 as unknown as string)).rejects.toThrow(/must be a string/);
      // 拒绝后链上无规格卡事件残留
      expect((await svc.snapshot()).events.filter((e) => e.kind === 'spec-card/created')).toHaveLength(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});


describe('SpecCard tddPlan（TDD 计划合同）', () => {
  const SECTIONS = { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' };
  const plan = {
    version: 1 as const, mode: 'tdd' as const,
    existingRunner: {
      runner: 'vitest', command: ['npx', 'vitest', 'run', '{testFile}'],
      source: 'package.json#devDependencies.vitest', testPattern: ['tests/**/*.spec.ts'],
      evidence: ['package.json#scripts.test'],
    },
  };
  const unavailable = {
    version: 1 as const, mode: 'unavailable' as const,
    unavailable: { reason: '目标仓库无 Node 环境', evidence: ['node --version 失败'] },
  };

  it('创建时带计划 → 落库并回放保留（含基线）', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, SECTIONS, 'human', null, plan, { ref: 'main', sha: 'abc123' });
      expect(card.tddPlan).toEqual(plan);
      expect(card.baselineSha).toBe('abc123');
      const state = await svc.snapshot();
      expect(state.specCards.get(card.id)!.tddPlan).toEqual(plan);
      expect(state.specCards.get(card.id)!.baselineRef).toBe('main');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('human 可修订已批准卡的 TDD 计划：保留卡片身份并追加 before/after 审计事件', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, SECTIONS, 'human', null, plan, { ref: 'main', sha: 'abc123' });
      await svc.approveSpecCard(card.id, 'human');
      const nextPlan = {
        ...plan,
        existingRunner: {
          ...plan.existingRunner,
          command: ['pnpm', 'vitest', 'run', 'tests/a.test.js'],
          source: 'package.json#vitest',
        },
      };

      const approval = { source: 'userQuestions' as const, chainId: chain.id, specCardId: card.id, revision: 0, planSha256: tddPlanSha256(nextPlan) };
      await expect(svc.amendSpecCardTddPlan(card.id, 0, nextPlan, 'reason', 'human', undefined as never)).rejects.toThrow(/approval/);
      for (const bad of [{ source: 'model' }, { chainId: 'wrong' }, { specCardId: 'wrong' }, { revision: 1 }, { planSha256: 'wrong' }]) {
        await expect(svc.amendSpecCardTddPlan(card.id, 0, nextPlan, 'reason', 'human', { approval: { ...approval, ...bad } as typeof approval })).rejects.toThrow(/approval/);
      }
      const updated = await svc.amendSpecCardTddPlan(card.id, 0, nextPlan, '确认命令与来源已实测', 'human', { approval });

      expect(updated).toMatchObject({
        status: 'approved',
        approvedBy: 'human',
        approvedAt: expect.any(Number),
        baselineSha: 'abc123',
        tddPlanRevision: 1,
        tddPlan: nextPlan,
      });
      expect(updated.sections).toEqual(SECTIONS);
      const amended = (await svc.snapshot()).events.at(-1)!;
      expect(amended).toMatchObject({
        kind: 'spec-card/tdd-plan-amended', author: 'human', chainId: chain.id,
        payload: {
          id: card.id, previousRevision: 0, revision: 1,
          tddPlan: nextPlan, reason: '确认命令与来源已实测',
        },
      });
      expect(amended.payload['previousPlanSha256']).toMatch(/^[a-f0-9]{64}$/);
      expect(amended.payload['tddPlanSha256']).toMatch(/^[a-f0-9]{64}$/);
      expect(amended.payload['previousPlanSha256']).not.toBe(amended.payload['tddPlanSha256']);

      const replayed = await new KanbanService(new FileEventStore(dir)).snapshot();
      expect(replayed.specCards.get(card.id)).toMatchObject({ status: 'approved', tddPlanRevision: 1, tddPlan: nextPlan });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.each(['blocked-chain', 'chain-context', 'revision'])('checks amendment preconditions inside the serialized mutation: %s', async (scenario) => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, SECTIONS, 'human', null, plan);
      await svc.approveSpecCard(card.id, 'human');
      const task = await svc.createTask({ chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
      await svc.claimTask(task.id, 'system');
      await svc.blockTask(task.id, 'tdd-plan-review-required: correct runner', 'system');
      const approved = await svc.snapshot();
      const expectedContext = { card: approved.specCards.get(card.id)!, chain: approved.chains.get(chain.id)! };
      const nextPlan = { version: 1 as const, mode: 'tdd' as const, docsOnly: true };
      const approval = { source: 'userQuestions' as const, chainId: chain.id, specCardId: card.id, revision: 0, planSha256: tddPlanSha256(nextPlan) };
      const queued = scenario === 'blocked-chain' ? svc.blockChain(chain.id, 'watchdog expired')
        : scenario === 'chain-context' ? svc.updateChainTitle(chain.id, 'changed requirement', 'human')
        : svc.amendSpecCardTddPlan(card.id, 0, nextPlan, 'first amendment', 'human', { approval });
      await Promise.resolve();
      const attempted = svc.amendSpecCardTddPlan(card.id, 0, nextPlan, 'stale approval', 'human', { approval, resumeTaskId: task.id, expectedContext });
      const [first, second] = await Promise.allSettled([queued, attempted]);
      expect(first.status).toBe('fulfilled');
      expect(second.status).toBe('rejected');
      if (second.status === 'rejected') expect(String(second.reason)).toMatch(/context|executing chain|revision/);
      const after = await svc.snapshot();
      expect(after.tasks.get(task.id)?.status).toBe('blocked');
      expect(after.events.filter(e => e.kind === 'spec-card/tdd-plan-amended')).toHaveLength(scenario === 'revision' ? 1 : 0);
      expect(after.events.filter(e => e.kind === 'task/unblocked')).toHaveLength(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('TDD 计划 amendment 拒绝非 human、草稿卡和 stale revision，且不追加事件', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const draft = await svc.createSpecCard(chain.id, SECTIONS, 'human', null, plan);
      await expect(svc.amendSpecCardTddPlan(draft.id, 0, plan, 'reason', 'human', undefined as never)).rejects.toThrow(/approved/);
      await svc.approveSpecCard(draft.id, 'human');
      const before = (await svc.snapshot()).events.length;
      await expect(svc.amendSpecCardTddPlan(draft.id, 0, plan, 'reason', 'd', undefined as never)).rejects.toThrow(/permission denied/);
      await expect(svc.amendSpecCardTddPlan(draft.id, 1, plan, 'reason', 'human', undefined as never)).rejects.toThrow(/revision/);
      await expect(svc.amendSpecCardTddPlan(draft.id, 0, plan, '   ', 'human', undefined as never)).rejects.toThrow(/reason required/);
      await expect(svc.amendSpecCardTddPlan(draft.id, 0, { version: 1, mode: 'tdd' }, 'reason', 'human', undefined as never)).rejects.toThrow(/invalid tdd plan/);
      expect((await svc.snapshot()).events).toHaveLength(before);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('非法计划 → 拒绝建卡（error 指向具体字段）', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      await expect(svc.createSpecCard(chain.id, SECTIONS, 'human', null, { version: 1, mode: 'tdd' } as never))
        .rejects.toThrow(/existingRunner/);
      expect((await svc.snapshot()).specCards.size).toBe(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('旧链无计划 → 允许创建与批准（兼容）', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, SECTIONS, 'human');
      expect(card.tddPlan).toBeNull();
      await expect(svc.approveSpecCard(card.id, 'human')).resolves.toMatchObject({ status: 'approved' });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('旧事件回放（payload 无 tddPlan）投影为 null', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kanban-svc-'));
    try {
      const store = new FileEventStore(dir);
      await store.append({ chainId: 'ch_legacy', taskId: null, kind: 'chain/created', author: 'human', at: 1, payload: { id: 'ch_legacy', title: 'legacy', status: 'planning', rootTaskId: null, specCardId: null, ownerSessionId: 's', workspaceDir: null, checklistContractVersion: null, createdAt: 1 } });
      await store.append({ chainId: 'ch_legacy', taskId: null, kind: 'spec-card/created', author: 'human', at: 2, payload: { id: 'sc_legacy', chainId: 'ch_legacy', status: 'draft', sections: SECTIONS, attachments: [], targetBranch: null, rawDialogueRef: null, approvedAt: null, approvedBy: null } });
      const state = await new KanbanService(store).snapshot();
      expect(state.specCards.get('sc_legacy')!.tddPlan).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('unavailable 计划批准通过；缺 reason/evidence 的已存计划批准前置校验拒绝', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const ok = await svc.createSpecCard(chain.id, SECTIONS, 'human', null, unavailable);
      await expect(svc.approveSpecCard(ok.id, 'human')).resolves.toMatchObject({ status: 'approved' });
      const broken = await svc.createSpecCard(chain.id, SECTIONS, 'human');
      const state = await svc.snapshot();
      state.specCards.set(broken.id, { ...state.specCards.get(broken.id)!, tddPlan: { version: 1, mode: 'unavailable' } as never });
      await expect(svc.approveSpecCard(broken.id, 'human')).rejects.toThrow(/unavailable/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('focused rework body', () => {
  it('copies only truthful execution environment and terminal facts into four sections', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'fix', ownerSessionId: 's' }, 'human');
      const approvedRepo = '/approved/workspace repo';
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human', 'develop');
      await svc.addSpecCardAttachment(card.id, { name: 'approved repository', kind: 'file-prefetch', ref: approvedRepo }, 'v');
      await svc.approveSpecCard(card.id, 'human');
      const source = await svc.createTask({ chainId: chain.id, title: 'd', assignee: 'd', mode: 'execute', body: `TARGET_REPO=${approvedRepo}\nTARGET_BRANCH=develop\nORIGINAL_WORKFLOW\n## 评审遗留建议\nKeep this original advice` }, 'v');
      await svc.claimTask(source.id, 'system');
      await svc.completeTask(source.id, { summary: 'baseline implementation', metadata: { changed_files: ['src/a.ts'], commit_hash: 'abcd', branch: 'feat/a', worktree_dir: '/repo-wt', tdd: { test_files: ['a.test.ts'] }, arbitrary: 'DO_NOT_COPY' }, completedAt: Date.now() }, 'd', { boundTaskId: source.id });
      const rework = await svc.createReworkTask({ sourceTaskId: source.id, reviewTaskId: 'dt', reason: 'failed validation', issues: [{ severity: 'high', title: 'fix state', resolved: false, detail: 'FULL_ISSUE_DETAIL', refs: ['1.1'], legacy: true, evidence: { file: '/evidence/fix.log', command: 'npm test', exit: 1 } }] }, 'system');
      expect(rework.body.replace(/```[\s\S]*?```/g, '').match(/^## /gm)).toHaveLength(4);
      expect(rework.body).toContain('\n## 评审遗留建议\nKeep this original advice');
      expect(rework.body).toContain(`TARGET_REPO=${approvedRepo}`);
      expect(rework.body).toContain('TARGET_BRANCH=develop');
      expect(rework.body).toContain('worktree_dir=/repo-wt');
      expect(rework.body).toContain('branch=feat/a');
      expect(rework.body).toContain('凭据由系统在会话装配期注入');
      expect(rework.body).toContain('baseline implementation');
      expect(rework.body).toContain('failed validation');
      expect(rework.body).toContain('Keep this original advice');
      expect(rework.body).toContain('TDD');
      expect(rework.body).toContain('FULL_ISSUE_DETAIL');
      expect(rework.body).toContain('refs: [\"1.1\"]');
      expect(rework.body).toContain('/evidence/fix.log');
      expect(rework.body).toContain('legacy: true');
      expect(rework.body).toContain('1.1');
      expect(rework.body).not.toContain('ORIGINAL_WORKFLOW');
      expect(rework.body).not.toContain('DO_NOT_COPY');
      await svc.claimTask(rework.id, 'system');
      await svc.completeTask(rework.id, { summary: 'fixed first round', metadata: { changed_files: ['src/a.ts'], commit_hash: 'abcd2', branch: 'feat/a', worktree_dir: '/repo-wt', tdd: { test_files: ['a.test.ts'] } }, completedAt: Date.now() }, 'd', { boundTaskId: rework.id });
      const second = await svc.createReworkTask({ sourceTaskId: rework.id, reviewTaskId: 'dt2', reason: 'another repair' }, 'system');
      expect(second.body.match(/```/g)).toHaveLength(2);
      expect(second.body).toContain('\n## 评审遗留建议\nKeep this original advice\n```');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('omits only explicitly nonblocking PT advice from a D rework card', async () => {
    const { svc, dir } = await fresh();
    try {
      const chain = await svc.createChain({ title: 'focused D rework', ownerSessionId: 's' }, 'human');
      const source = await svc.createTask({
        chainId: chain.id, title: 'D task', assignee: 'd', mode: 'execute',
        body: 'TARGET_REPO=/repo\nTARGET_BRANCH=feat/fix\n## 评审遗留建议\nOLD_NONBLOCKING_PT_ADVICE\n以上「评审遗留建议」为 PT pass 留档的非阻塞建议，已完整复制。',
      }, 'v');
      expect(source.assignee).toBe('d');
      expect(source.body).toContain('PT pass 留档的非阻塞建议');
      await svc.claimTask(source.id, 'system');
      await svc.completeTask(source.id, {
        summary: 'source implementation',
        metadata: { changed_files: ['src/a.ts'], commit_hash: 'abcd', branch: 'feat/fix', worktree_dir: '/repo-wt', tdd: { test_files: ['a.test.ts'], test_first: true } },
        completedAt: Date.now(),
      }, 'd', { boundTaskId: source.id });

      const rework = await svc.createReworkTask({
        sourceTaskId: source.id, reviewTaskId: 'dt-review', reason: 'current DT review failed',
        issues: [{ severity: 'medium', title: 'CURRENT_DT_ISSUE', detail: 'CURRENT_DT_ISSUE_DETAIL', refs: ['1.10'], resolved: false }],
      }, 'system');

      expect(rework.body).not.toContain('OLD_NONBLOCKING_PT_ADVICE');
      expect(rework.body).toContain('CURRENT_DT_ISSUE');
      expect(rework.body).toContain('CURRENT_DT_ISSUE_DETAIL');
      expect(rework.body).toContain('refs: ["1.10"]');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});


it('keeps embedded fenced examples and trailing review advice across repeated repairs', async () => {
  const { svc, dir } = await fresh();
  try {
    const chain = await svc.createChain({ title: 'repair advice', ownerSessionId: 's' }, 'human');
    const advice = '## 评审遗留建议\nKeep this advice verbatim.\n```ts\nconst example = true;\n## Heading inside example\n```\nTrailing advice must survive.\n~~~text\nMore fenced advice.\n~~~\nFinal advice sentence.';
    let source = await svc.createTask({ chainId: chain.id, title: 'd', assignee: 'd', mode: 'execute', body: advice + '\n## Unrelated source section\nDo not carry this section.' }, 'v');
    for (let round = 0; round < 3; round++) {
      await svc.claimTask(source.id, 'system');
      await svc.completeTask(source.id, { summary: 'baseline', metadata: { changed_files: ['src/a.ts'], commit_hash: 'abcd', branch: 'feat/advice', tdd: { test_files: ['a.test.ts'] } }, completedAt: Date.now() }, 'd', { boundTaskId: source.id });
      const repair = await svc.createReworkTask({ sourceTaskId: source.id, reviewTaskId: 'dt-' + round, reason: 'repair' }, 'system');
      expect(repair.body).toContain(advice);
      expect(repair.body).not.toContain('Do not carry this section.');
      expect(repair.body.split('## 评审遗留建议')).toHaveLength(2);
      const wrapper = repair.body.match(/\n(`{4,})markdown\n/);
      expect(wrapper).not.toBeNull();
      const outerText = repair.body.replace(new RegExp(wrapper![1] + 'markdown\\n[\\s\\S]*?\\n' + wrapper![1]), '');
      expect(outerText.match(/^## /gm)).toHaveLength(4);
      expect(repair.body).toContain('不得加载与本轮修复无关的 skill/KB');
      source = repair;
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
