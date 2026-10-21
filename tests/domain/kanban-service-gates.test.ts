import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService, resolveDeclaredRunner } from '../../src/domain/kanban-service.js';
import type { Handoff, Task } from '../../src/domain/types.js';
import { runTddCommand, type ShellRunExec } from '../../src/services/shell-runner.js';

// P1 实测闸（Task 4）：completeTask 内嵌 gateHook（装配层注入；**human 无豁免**，2026-09-02 决议）。
// hook ok=false → 拒绝完成（卡留 running）+ task/gate-failed；ok=true → task/gate-passed 后正常完成；
// hook 返回 null / 未注入 → 零感知（无 gate 事件，向后兼容行为不变）。

/** 构造 service + 一张 d/execute running 卡（构造方式与 kanban-service.test.ts 一致）。 */
async function freshWithDTask(chainInput: { checklistContractVersion?: 1 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-gates-'));
  const svc = new KanbanService(new FileEventStore(dir));
  const chain = await svc.createChain({ title: 'c', ownerSessionId: 's', ...chainInput }, 'human');
  const d = await svc.createTask({ chainId: chain.id, title: 'd', assignee: 'd', mode: 'execute' }, 'v');
  await svc.claimTask(d.id, 'system');
  return { svc, dir, taskId: d.id, chainId: chain.id };
}

/** D(execute) 非 human 完成所需完整证据（过 C2 产物证据闸 + TDD 声明闸）。 */
function handoffWithTdd(): Handoff {
  return {
    summary: 'impl',
    metadata: { changed_files: ['a.ts'], commit_hash: 'deadbeef', push: true, worktree_dir: '/repo/.worktrees/feature', tdd: { test_files: ['a.test.ts'], test_first: true } },
    completedAt: Date.now(),
  };
}

/** 构造 service + 一张 dt/review-impl running 卡。 */
async function freshWithDtTask() {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-gates-dt-'));
  const svc = new KanbanService(new FileEventStore(dir));
  const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
  const dt = await svc.createTask({ chainId: chain.id, title: 'dt', assignee: 'dt', mode: 'review-impl' }, 'v');
  await svc.claimTask(dt.id, 'system');
  return { svc, dir, taskId: dt.id };
}

/** DT 卡完成所需合法证据（fail 评审：test 字段存在即可，fail 允许 test_first=false，对齐 review-evidence 既有口径）。 */
function dtHandoffWithEvidence(): Handoff {
  return {
    summary: 'review',
    metadata: {
      review_evidence: {
        verdict: 'fail',
        issues: [{ severity: 'high', title: 'i', detail: 'd', refs: ['1.1'], resolved: false }],
        test: { exit: 1, runner: 'vitest' }, build: { exit: 1 }, lint: { exit: 1 },
        diff: { files: ['a'] }, git: { branch: 'x' }, openCodeReview: { conclusion: 'fail' },
        tdd: { test_files: ['a.test.ts'], test_first: false },
      },
    },
    completedAt: Date.now(),
  };
}

const gateKindsOf = async (svc: KanbanService) =>
  (await svc.snapshot()).events.filter((e) => e.kind.startsWith('task/gate')).map((e) => e.kind);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('completeTask concurrency', () => {
  it('rejects duplicate completion before a second gate execution', async () => {
    const { svc, dir, taskId } = await freshWithDTask();
    const entered = deferred();
    const release = deferred();
    let executions = 0;
    const exec: ShellRunExec = async () => {
      executions += 1;
      if (executions === 1) { entered.resolve(); await release.promise; }
      return { exitCode: 0, signal: null, timedOut: false, output: 'PASS', durationMs: 1 };
    };
    svc.setGateHook(async () => {
      const run = await runTddCommand({ exec, timeoutMs: 1000 }, { command: 'npm test', workdir: '/wt' });
      return { ok: run.kind === 'pass', detail: run.reason };
    });
    const first = svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId });
    try {
      await entered.promise;
      await expect(svc.completeTask(taskId, handoffWithTdd(), 'human'))
        .rejects.toThrow(/completion.*in progress/i);
      expect(executions).toBe(1);
      release.resolve();
      await expect(first).resolves.toMatchObject({ status: 'done' });
      const events = (await svc.snapshot()).events.filter((e) => e.taskId === taskId);
      expect(events.filter((e) => e.kind === 'task/gate-passed')).toHaveLength(1);
      expect(events.filter((e) => e.kind === 'task/completed')).toHaveLength(1);
      await expect(svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId }))
        .rejects.not.toThrow(/in progress/i);
      expect(executions).toBe(1);
    } finally {
      release.resolve();
      await Promise.allSettled([first]);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['evidence', 'checklist'] as const)('keeps the guard while the %s hook is pending', async (stage) => {
    const { svc, dir, taskId } = await freshWithDtTask();
    const entered = deferred();
    const release = deferred();
    const calls = { gate: 0, evidence: 0, checklist: 0 };
    svc.setGateHook(async () => { calls.gate += 1; return null; });
    svc.setEvidenceCheckHook(async () => {
      calls.evidence += 1;
      if (stage === 'evidence' && calls.evidence === 1) { entered.resolve(); await release.promise; }
      return { results: [{ title: 'i', severity: 'high', state: 'matches', detail: 'replayed' }] };
    });
    svc.setChecklistLifecycleHook(async () => {
      calls.checklist += 1;
      if (stage === 'checklist' && calls.checklist === 1) { entered.resolve(); await release.promise; }
      return { ok: true, validator: 'local' };
    });
    const first = svc.completeTask(taskId, dtHandoffWithEvidence(), 'dt', { boundTaskId: taskId });
    try {
      await entered.promise;
      await expect(svc.completeTask(taskId, dtHandoffWithEvidence(), 'dt', { boundTaskId: taskId }))
        .rejects.toThrow(/completion.*in progress/i);
      expect(calls.gate).toBe(1);
      expect(calls.evidence).toBe(1);
      release.resolve();
      await expect(first).resolves.toMatchObject({ status: 'done' });
      expect(calls).toEqual({ gate: 1, evidence: 1, checklist: 1 });
      const events = (await svc.snapshot()).events.filter((e) => e.taskId === taskId);
      expect(events.filter((e) => e.kind === 'review/evidence-check')).toHaveLength(1);
      expect(events.filter((e) => e.kind === 'task/completed')).toHaveLength(1);
    } finally {
      release.resolve();
      await Promise.allSettled([first]);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['validation', 'gate verdict', 'gate exception'] as const)('releases the guard after %s failure', async (failure) => {
    const { svc, dir, taskId } = await freshWithDTask();
    try {
      svc.setGateHook(async () => {
        if (failure === 'gate exception') throw new Error('executor failed');
        return { ok: false, detail: 'exit 1' };
      });
      const invalid = handoffWithTdd();
      if (failure === 'validation') invalid.summary = '';
      const error = failure === 'validation' ? /handoff summary required/ : failure === 'gate verdict' ? /gate failed/ : /executor failed/;
      await expect(svc.completeTask(taskId, invalid, 'd', { boundTaskId: taskId })).rejects.toThrow(error);
      svc.setGateHook(async () => ({ ok: true, detail: 'exit 0' }));
      await expect(svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId }))
        .resolves.toMatchObject({ status: 'done' });
      expect((await svc.snapshot()).events.filter((e) => e.taskId === taskId && e.kind === 'task/completed')).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('allows another task to complete while the first gate is pending', async () => {
    const { svc, dir, taskId, chainId } = await freshWithDTask();
    const other = await svc.createTask({ chainId, title: 'other', assignee: 'd', mode: 'execute' }, 'v');
    await svc.claimTask(other.id, 'system');
    const entered = deferred();
    const release = deferred();
    const seen: string[] = [];
    svc.setGateHook(async (task) => {
      seen.push(task.id);
      if (task.id === taskId) { entered.resolve(); await release.promise; }
      return { ok: true, detail: 'exit 0' };
    });
    const first = svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId });
    try {
      await entered.promise;
      await expect(svc.completeTask(other.id, handoffWithTdd(), 'd', { boundTaskId: other.id }))
        .resolves.toMatchObject({ status: 'done' });
      expect((await svc.snapshot()).tasks.get(taskId)!.status).toBe('running');
      expect(seen).toEqual([taskId, other.id]);
      release.resolve();
      await expect(first).resolves.toMatchObject({ status: 'done' });
    } finally {
      release.resolve();
      await Promise.allSettled([first]);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('completeTask gateHook（实测闸）', () => {
  it('hook ok:false → throw + 卡留 running + task/gate-failed 事件（无 task/completed）', async () => {
    const { svc, dir, taskId } = await freshWithDTask();
    try {
      const seen: string[] = [];
      svc.setGateHook(async (task) => { seen.push(task.id); return { ok: false, detail: '退出码 1' }; });
      await expect(svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId }))
        .rejects.toThrow(/gate failed/);
      expect(seen).toEqual([taskId]); // hook 收到当前任务
      const state = await svc.snapshot();
      expect(state.tasks.get(taskId)!.status).toBe('running'); // 卡不被完成
      expect(state.events.filter((e) => e.kind === 'task/completed' && e.taskId === taskId)).toHaveLength(0);
      expect(await gateKindsOf(svc)).toEqual(['task/gate-failed']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('hook ok:true → task/gate-passed + task/completed 正常落，卡 done', async () => {
    const { svc, dir, taskId } = await freshWithDTask();
    try {
      svc.setGateHook(async () => ({ ok: true, detail: 'exit 0' }));
      const done = await svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId });
      expect(done.status).toBe('done');
      const kinds = (await svc.snapshot()).events.filter((e) => e.taskId === taskId).map((e) => e.kind);
      expect(kinds).toContain('task/gate-passed');
      expect(kinds).toContain('task/completed');
      expect(kinds.indexOf('task/gate-passed')).toBeLessThan(kinds.indexOf('task/completed')); // gate 先于 completed
      expect(await gateKindsOf(svc)).toEqual(['task/gate-passed']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('hook 返回 null → 无 gate 事件（向后兼容零感知）', async () => {
    const { svc, dir, taskId } = await freshWithDTask();
    try {
      let calls = 0;
      svc.setGateHook(async () => { calls += 1; return null; });
      const done = await svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId });
      expect(done.status).toBe('done');
      expect(calls).toBe(1);
      expect(await gateKindsOf(svc)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('hook 未注入（null）→ 行为不变、无 gate 事件', async () => {
    const { svc, dir, taskId } = await freshWithDTask();
    try {
      const done = await svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId });
      expect(done.status).toBe('done');
      expect(await gateKindsOf(svc)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('actor=human 同样触发 hook（无豁免，2026-09-02 决议）', async () => {
    const { svc, dir, taskId } = await freshWithDTask();
    try {
      let calls = 0;
      svc.setGateHook(async () => { calls += 1; return { ok: true, detail: 'exit 0' }; });
      // human 信任锚可豁免 C2/TDD 声明闸，但实测闸无豁免：hook 仍被调用
      const done = await svc.completeTask(taskId, { summary: 'impl', metadata: {}, completedAt: Date.now() }, 'human');
      expect(done.status).toBe('done');
      expect(calls).toBe(1);
      expect(await gateKindsOf(svc)).toEqual(['task/gate-passed']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('hook 返回 skipped → 先发 task/gate-skipped 再 completed，不 throw（PR1 警报放行）', async () => {
    const { svc, dir, taskId } = await freshWithDTask();
    try {
      svc.setGateHook(async () => ({ skipped: true, reason: 'tdd skipped by declaration: pure docs/config change' }));
      const done = await svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId });
      expect(done.status).toBe('done'); // 放行：照常完成
      const events = (await svc.snapshot()).events.filter((e) => e.taskId === taskId);
      const kinds = events.map((e) => e.kind);
      expect(kinds).toContain('task/gate-skipped');
      expect(kinds.indexOf('task/gate-skipped')).toBeLessThan(kinds.indexOf('task/completed')); // 警报先于 completed
      expect(await gateKindsOf(svc)).toEqual(['task/gate-skipped']); // 无 gate-passed/failed
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('gate fail 连续 3 次 → 第 3 次 blockTask 转人工（MAX_GATE_BOUNCES）', async () => {
    const { svc, dir, taskId } = await freshWithDTask();
    try {
      let n = 0;
      svc.setGateHook(async () => ({ ok: false, detail: `第 ${++n} 次 bounce` }));
      for (let i = 1; i <= 3; i += 1) {
        await expect(svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId }))
          .rejects.toThrow(/gate failed/);
      }
      const state = await svc.snapshot();
      expect(state.tasks.get(taskId)!.status).toBe('blocked');
      const block = state.events.find((e) => e.kind === 'task/blocked' && e.taskId === taskId);
      expect(String(block?.payload['reason'] ?? '')).toContain('gave_up: gate bounced 3 times');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('completeTask evidenceCheckHook（PR2 评审证据核验，非阻塞）', () => {
  it('DT 卡 complete → 发 review/evidence-check 汇总事件（先于 completed）', async () => {
    const { svc, dir, taskId } = await freshWithDtTask();
    try {
      svc.setEvidenceCheckHook(async () => ({ results: [{ title: 'i', severity: 'high', state: 'differs', detail: 'x' }] }));
      const done = await svc.completeTask(taskId, dtHandoffWithEvidence(), 'dt', { boundTaskId: taskId });
      expect(done.status).toBe('done'); // 非阻塞：differs 不拒绝完成、不改 verdict
      const kinds = (await svc.snapshot()).events.filter((e) => e.taskId === taskId).map((e) => e.kind);
      expect(kinds).toContain('review/evidence-check');
      expect(kinds.indexOf('review/evidence-check')).toBeLessThan(kinds.indexOf('task/completed'));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('hook 未设置 → 无 review/evidence-check 事件（向后兼容）', async () => {
    const { svc, dir, taskId } = await freshWithDtTask();
    try {
      const done = await svc.completeTask(taskId, dtHandoffWithEvidence(), 'dt', { boundTaskId: taskId });
      expect(done.status).toBe('done');
      expect((await svc.snapshot()).events.filter((e) => e.kind === 'review/evidence-check')).toHaveLength(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('D 卡 complete 不触发 evidenceCheckHook', async () => {
    const { svc, dir, taskId } = await freshWithDTask();
    try {
      let calls = 0;
      svc.setEvidenceCheckHook(async () => { calls += 1; return { results: [{ title: 'x', severity: 'low', state: 'matches', detail: '' }] }; });
      svc.setGateHook(async () => null);
      const done = await svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId });
      expect(done.status).toBe('done');
      expect(calls).toBe(0); // 仅 DT 触发
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('completeTask checklistLifecycleHook（OpenSpec checklist 生命周期闸，独立单槽）', () => {
  it('D v1 hook ok:false → 先拒绝 complete（emit task/blocked + throw），不写 task/completed', async () => {
    const { svc, dir, taskId, chainId } = await freshWithDTask({ checklistContractVersion: 1 });
    try {
      svc.setChecklistLifecycleHook(async () => ({ ok: false, reason: 'checklist-incomplete: task-002' }));
      await expect(svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId }))
        .rejects.toThrow('checklist-incomplete');
      const state = await svc.snapshot();
      expect(state.tasks.get(taskId)!.status).toBe('blocked'); // task/blocked 事件置卡 blocked（可见可恢复）
      expect(state.events.some((e) => e.kind === 'task/completed' && e.taskId === taskId)).toBe(false);
      const blocked = state.events.find((e) => e.kind === 'task/blocked' && e.taskId === taskId);
      expect(String(blocked?.payload['reason'] ?? '')).toBe('checklist-incomplete: task-002');
      expect(blocked?.chainId).toBe(chainId);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('hook 异常 → 同样 fail-closed（task/blocked + throw）', async () => {
    const { svc, dir, taskId } = await freshWithDTask({ checklistContractVersion: 1 });
    try {
      svc.setChecklistLifecycleHook(async () => { throw new Error('fs boom'); });
      await expect(svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId }))
        .rejects.toThrow(/checklist lifecycle hook error.*fs boom/s);
      const state = await svc.snapshot();
      expect(state.events.some((e) => e.kind === 'task/blocked' && e.taskId === taskId)).toBe(true);
      expect(state.events.some((e) => e.kind === 'task/completed' && e.taskId === taskId)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('顺序：gateHook / evidenceCheckHook 之后、task/completed 之前（DT 卡）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kanban-gates-dt-'));
    const svc = new KanbanService(new FileEventStore(dir));
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's', workspaceDir: '/repo', checklistContractVersion: 1 }, 'human');
      const p = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(p.id, 'system');
      const artifactsPath = '/repo/openspec/changes/a';
      await svc.completeTask(p.id, {
        summary: 'plan',
        metadata: {
          artifacts_path: artifactsPath,
          pt_decision: { needed: false },
          checklist_contract: { checklistContractVersion: 1, artifactsPath, tasksPath: artifactsPath + '/tasks.md' },
        },
        completedAt: Date.now(),
      }, 'p', { boundTaskId: p.id });
      const dt = await svc.createTask({ chainId: chain.id, title: 'dt', assignee: 'dt', mode: 'review-impl', parents: [p.id] }, 'v');
      await svc.claimTask(dt.id, 'system');
      const order: string[] = [];
      svc.setGateHook(async () => { order.push('gate'); return null; });
      svc.setEvidenceCheckHook(async () => { order.push('evidence'); return { results: [] }; });
      svc.setChecklistLifecycleHook(async () => { order.push('checklist'); return { ok: true, validator: 'local' }; });
      const done = await svc.completeTask(dt.id, dtHandoffWithEvidence(), 'dt', { boundTaskId: dt.id });
      expect(done.status).toBe('done');
      expect(order).toEqual(['gate', 'evidence', 'checklist']);
      const kinds = (await svc.snapshot()).events.filter((e) => e.taskId === dt.id).map((e) => e.kind);
      expect(kinds.indexOf('task/completed')).toBeGreaterThan(kinds.indexOf('review/evidence-check'));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('legacy verdict → 放行 complete + chain/checklist-legacy 按链去重最多一次', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kanban-gates-dt-legacy-'));
    const svc = new KanbanService(new FileEventStore(dir));
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human'); // legacy：无版本标记
      const dt1 = await svc.createTask({ chainId: chain.id, title: 'dt1', assignee: 'dt', mode: 'review-impl' }, 'v');
      const dt2 = await svc.createTask({ chainId: chain.id, title: 'dt2', assignee: 'dt', mode: 'review-impl' }, 'v');
      await svc.claimTask(dt1.id, 'system');
      await svc.claimTask(dt2.id, 'system');
      svc.setChecklistLifecycleHook(async () => ({ legacy: true, warning: 'legacy chain skipped' }));
      await svc.completeTask(dt1.id, dtHandoffWithEvidence(), 'dt', { boundTaskId: dt1.id });
      await svc.completeTask(dt2.id, dtHandoffWithEvidence(), 'dt', { boundTaskId: dt2.id });
      const events = (await svc.snapshot()).events.filter((e) => e.kind === 'chain/checklist-legacy' && e.chainId === chain.id);
      expect(events).toHaveLength(1); // 去重
      expect(String(events[0]!.payload['warning'] ?? '')).toContain('legacy');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('hook 返回 null / 未注入 → 零感知，行为不变', async () => {
    const { svc, dir, taskId } = await freshWithDTask();
    try {
      let calls = 0;
      svc.setChecklistLifecycleHook(async () => { calls += 1; return null; });
      const done = await svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId });
      expect(done.status).toBe('done');
      expect(calls).toBe(1);
      expect((await svc.snapshot()).events.some((e) => e.kind === 'chain/checklist-legacy')).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
    const { svc: svc2, dir: dir2, taskId: taskId2 } = await freshWithDTask({ checklistContractVersion: 1 });
    try {
      const done = await svc2.completeTask(taskId2, handoffWithTdd(), 'd', { boundTaskId: taskId2 });
      expect(done.status).toBe('done');
    } finally { rmSync(dir2, { recursive: true, force: true }); }
  });
});

// F3 复审轮 runner 回溯：复审 DT 卡的 parents=[返工 D]，返工 D 常不重报 tdd.runner，
// 只沿直接 parents 取会让 DT 正确写的 go-unit 被误判不一致 → 纯函数层验证有界回溯语义。
describe('resolveDeclaredRunner（C7 + F3 复审轮回溯，纯函数）', () => {
  const handoff = (runner?: string): Handoff => ({ summary: 's', completedAt: 0, metadata: runner ? { tdd: { runner } } : {} });
  const task = (id: string, reworkOfTaskId: string | null = null) => ({ id, reworkOfTaskId }) as unknown as Task;

  it('直接 parents 有声明 → 取该 runner（首评卡父卡=D 交卡）', () => {
    const handoffs = new Map([['d1', handoff('go-unit')]]);
    expect(resolveDeclaredRunner(['d1'], handoffs, new Map([['d1', task('d1')]]))).toBe('go-unit');
  });
  it('复审卡 parents=[返工 D]（返工未重报）→ 沿 reworkOfTaskId 回溯原 D 卡取声明', () => {
    const handoffs = new Map([['d1', handoff('go-unit')], ['rw1', handoff()]]);
    const tasks = new Map([['rw1', task('rw1', 'd1')], ['d1', task('d1')]]);
    expect(resolveDeclaredRunner(['rw1'], handoffs, tasks)).toBe('go-unit');
  });
  it('返工卡重报 runner → 自身声明优先于溯源链', () => {
    const handoffs = new Map([['d1', handoff('vitest')], ['rw1', handoff('flutter')]]);
    const tasks = new Map([['rw1', task('rw1', 'd1')]]);
    expect(resolveDeclaredRunner(['rw1'], handoffs, tasks)).toBe('flutter');
  });
  it('回溯有界 ≤3 层：超出上限或成环 → null（调用方回落 vitest）', () => {
    // 声明在溯源链第 4 跳（rw1 → d2 → d3 → d4 → d5，d5 有声明）→ 超出 ≤3 层上限，不可达
    const chainHandoffs = new Map([['d5', handoff('go-unit')]]);
    const chainTasks = new Map([
      ['rw1', task('rw1', 'd2')], ['d2', task('d2', 'd3')], ['d3', task('d3', 'd4')], ['d4', task('d4', 'd5')], ['d5', task('d5')],
    ]);
    expect(resolveDeclaredRunner(['rw1'], chainHandoffs, chainTasks)).toBeNull();
    // 环 rw1 ↔ rw2：不得死循环，返回 null
    const cyclicHandoffs = new Map([['rw1', handoff()], ['rw2', handoff()]]);
    const cyclicTasks = new Map([['rw1', task('rw1', 'rw2')], ['rw2', task('rw2', 'rw1')]]);
    expect(resolveDeclaredRunner(['rw1'], cyclicHandoffs, cyclicTasks)).toBeNull();
  });
  it('空白/非字符串 runner 视为未声明；tasks 缺卡不炸', () => {
    const handoffs = new Map([['rw1', handoff('  ')], ['d1', handoff()]]);
    const tasks = new Map([['rw1', task('rw1', 'd1')]]);
    expect(resolveDeclaredRunner(['rw1'], handoffs, tasks)).toBeNull();
    expect(resolveDeclaredRunner(['ghost'], new Map(), new Map())).toBeNull();
  });
});
