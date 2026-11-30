import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const scriptPath = join(process.cwd(), 'scripts', 'collect-v2-evidence.mjs');

function runCollector(dshHome: string, chainId: string, taskId?: string): Record<string, any> {
  const stdout = execFileSync('node', [scriptPath, chainId, ...(taskId ? [taskId] : [])], {
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: 'utf8',
  });
  return JSON.parse(stdout);
}

describe('W5 evidence collector', () => {
  it('collects the chain, task, rejection and runtime facts from a read-only event log', () => {
    const root = mkdtempSync(join(tmpdir(), 'v2-evidence-'));
    try {
      const kanbanDir = join(root, 'storages', 'kanban');
      mkdirSync(kanbanDir, { recursive: true });
      const events = [
        {
          seq: 1, chainId: 'ch_1_test', taskId: null, kind: 'chain/created', author: 'human', at: 1,
          payload: {
            title: 'evidence', executionContractVersion: 2, checklistContractVersion: 1,
            v2Acceptance: { requestId: 'r' }, ownerSessionId: 'owner',
          },
        },
        {
          seq: 2, chainId: 'ch_1_test', taskId: 't_1_test', kind: 'task/created', author: 'system', at: 2,
          payload: { title: 'P', assignee: 'p', mode: 'openspec', sessionId: 'kbn-t_1_test' },
        },
        {
          seq: 3, chainId: 'ch_1_test', taskId: 't_1_test', kind: 'task/completion-rejected', author: 'system', at: 3,
          payload: { code: 'checklist-preflight-invalid', fields: [], reason: 'checklist-tasks-invalid' },
        },
        {
          seq: 4, chainId: 'ch_1_test', taskId: 't_1_test', kind: 'runtime/interrupted', author: 'system', at: 4,
          payload: { id: 'i_1', code: 'closeout-missing', category: 'session-protocol', detail: 'idle' },
        },
        {
          seq: 5, chainId: 'ch_1_test', taskId: 't_1_test', kind: 'task/completed', author: 'p', at: 5,
          payload: {
            summary: 'done',
            metadata: { commit_hash: 'abc123', branch: 'feature/x', worktree_dir: '/repo/.worktrees/x' },
          },
        },
      ];
      writeFileSync(
        join(kanbanDir, 'events.jsonl'),
        events.map(event => JSON.stringify(event)).join('\n') + '\n',
      );

      const bundle = runCollector(root, 'ch_1_test');
      expect(bundle.chain).toMatchObject({
        executionContractVersion: 2,
        checklistContractVersion: 1,
        hasV2Acceptance: true,
        ownerSessionId: 'owner',
      });
      expect(bundle.events.total).toBe(5);
      expect(bundle.events.chainCount).toBe(5);
      expect(bundle.tasks).toHaveLength(1);
      const task = bundle.tasks[0];
      expect(task.taskId).toBe('t_1_test');
      expect(task.assignee).toBe('p');
      expect(task.rejections).toEqual([
        { seq: 3, code: 'checklist-preflight-invalid', fields: [], reason: 'checklist-tasks-invalid' },
      ]);
      expect(task.interruptions).toEqual([
        { seq: 4, code: 'closeout-missing', category: 'session-protocol', detail: 'idle' },
      ]);
      expect(task.completedSeq).toBe(5);
      expect(bundle.deliveries).toHaveLength(1);
      expect(bundle.deliveries[0].delivery).toMatchObject({
        commit_hash: 'abc123', branch: 'feature/x', worktree_dir: '/repo/.worktrees/x',
      });

      const filtered = runCollector(root, 'ch_1_test', 't_1_test');
      expect(filtered.events.filteredCount).toBe(4);
      expect(filtered.tasks).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('never writes to the storage it reads', () => {
    const root = mkdtempSync(join(tmpdir(), 'v2-evidence-readonly-'));
    try {
      const kanbanDir = join(root, 'storages', 'kanban');
      mkdirSync(kanbanDir, { recursive: true });
      const eventsPath = join(kanbanDir, 'events.jsonl');
      writeFileSync(eventsPath, '');
      const before = execFileSync('stat', ['-f', '%m %z', eventsPath], { encoding: 'utf8' });
      runCollector(root, 'ch_missing');
      const after = execFileSync('stat', ['-f', '%m %z', eventsPath], { encoding: 'utf8' });
      expect(after).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
