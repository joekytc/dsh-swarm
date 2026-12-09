import { describe, it, expect } from 'vitest';
import { can } from '../../src/domain/permissions.js';
import type { Task } from '../../src/domain/types.js';

const t: Task = { id: 't_1', chainId: 'ch_1', title: 'x', body: '', assignee: 'w', status: 'ready', mode: 'kb', priority: 1, parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [], sessionId: 'kbn-t_1', reworkOfTaskId: null, resumeSessionId: null, reviewAttempt: 0, reviewStatus: 'not-required' };

describe('permission matrix', () => {
  it('create-task only for v or human', () => {
    expect(can('create-task', 'v', null)).toBe(true);
    expect(can('create-task', 'human', null)).toBe(true);
    expect(can('create-task', 'p', null)).toBe(false);
    expect(can('create-task', 'w', null)).toBe(false);
    expect(can('create-task', 'd', null)).toBe(false);
  });
  it('complete only for bound task session or system (P1-4)', () => {
    expect(can('complete', 'w', t, { boundTaskId: 't_1' })).toBe(true);
    expect(can('complete', 'system', t)).toBe(true);
    // 同角色但未绑定本任务（如链上另一 W 任务的会话）→ 拒
    expect(can('complete', 'w', t)).toBe(false);
    expect(can('complete', 'w', t, { boundTaskId: 't_other' })).toBe(false);
    expect(can('complete', 'p', t, { boundTaskId: 't_1' })).toBe(false);
  });
  it('spec-edit only human; spec-attach for v/human', () => {
    expect(can('spec-edit', 'human', null)).toBe(true);
    expect(can('spec-edit', 'p', null)).toBe(false);
    expect(can('spec-attach', 'v', null)).toBe(true);
    expect(can('spec-attach', 'human', null)).toBe(true);
    expect(can('spec-attach', 'p', null)).toBe(false);
  });
  it('unblock only human', () => {
    expect(can('unblock', 'human', t)).toBe(true);
    expect(can('unblock', 'v', t)).toBe(false);
    expect(can('unblock', 'w', t)).toBe(false);
  });
  it('wiki-write only w and dt', () => {
    expect(can('wiki-write', 'w', t)).toBe(true);
    expect(can('wiki-write', 'dt', t)).toBe(true);
    expect(can('wiki-write', 'p', t)).toBe(false);
    expect(can('wiki-write', 'd', t)).toBe(false);
    expect(can('wiki-write', 'pt', t)).toBe(false);
    expect(can('wiki-write', 'human', t)).toBe(false);
    expect(can('wiki-write', 'v', t)).toBe(false);
    expect(can('wiki-write', 'system', t)).toBe(false);
  });
  it('wiki-read allows main human and existing reader roles', () => {
    for (const actor of ['human', 'p', 'w', 'd', 'dt'] as const) {
      expect(can('wiki-read', actor, t), actor).toBe(true);
    }
    for (const actor of ['pt', 'v', 'system'] as const) {
      expect(can('wiki-read', actor, t), actor).toBe(false);
    }
  });
  it('wiki-read allows P without granting wiki-write', () => {
    expect(can('wiki-read', 'p', t)).toBe(true);
    expect(can('wiki-read', 'pt', t)).toBe(false);
    expect(can('wiki-write', 'p', t)).toBe(false);
  });
  it('create-rework-task only for system', () => {
    expect(can('create-rework-task', 'system', null)).toBe(true);
    expect(can('create-rework-task', 'v', null)).toBe(false);
    expect(can('create-rework-task', 'human', null)).toBe(false);
  });
  it('spec-approve only human', () => {
    expect(can('spec-approve', 'human', null)).toBe(true);
    expect(can('spec-approve', 'v', null)).toBe(false);
  });
  it('delete-chain only human', () => {
    expect(can('delete-chain', 'human', null)).toBe(true);
    expect(can('delete-chain', 'v', null)).toBe(false);
    expect(can('delete-chain', 'system', null)).toBe(false);
    expect(can('delete-chain', 'w', null)).toBe(false);
  });
});

describe('人工恢复权限（reopen-chain / waive-review，2026-09-15）', () => {
  const others = ['v', 'p', 'w', 'd', 'pt', 'dt', 'system'] as const;
  it('reopen-chain 仅 human（角色与 system 全拒）', () => {
    expect(can('reopen-chain', 'human', null)).toBe(true);
    for (const actor of others) expect(can('reopen-chain', actor, null)).toBe(false);
  });
  it('waive-review 仅 human（角色与 system 全拒）', () => {
    expect(can('waive-review', 'human', null)).toBe(true);
    for (const actor of others) expect(can('waive-review', actor, null)).toBe(false);
  });
});
