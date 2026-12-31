import { describe, expect, it } from 'vitest';
import { recoveryFor, recoveryText, completionAction } from '../../src/domain/kanban-recovery.js';
import type { Task, TaskStatus } from '../../src/domain/types.js';

const task = (status: TaskStatus) => ({ id: 't1', status, assignee: 'd' } as Task);

describe('kanban failure routing', () => {
  it.each([
    ['kanban_create', 'phase card admission has no expected card for phase dt', 'phase-not-ready', '父交付'],
    ['kanban_create', 'phase card request does not match the admitted parents', 'binding-mismatch', '准入'],
    ['kanban_create', 'timeout', 'creation-unconfirmed', '无卡'],
    ['kanban_complete', 'permission denied', 'permission-denied', '权限'],
    ['kanban_complete', 'task completion already in progress: t1', 'completion-in-progress', '在途'],
    ['kanban_complete', 'contract-v2 needs-approval: budget', 'approval-required', '审批'],
    ['kanban_complete', 'contract-v2 needs-evidence: missing', 'evidence-missing', '证据'],
    ['kanban_complete', 'contract-v2 review target: mismatch', 'review-target', '目标'],
    ['kanban_complete', 'timeout', 'outcome-unknown', '未生效'],
    ['kanban_block', 'timeout', 'block-unconfirmed', '未生效'],
    ['kanban_comment', 'timeout', 'comment-unconfirmed', '未写入'],
    ['kanban_unblock', 'unknown outcome', 'human-disposition', '人工'],
    ['kanban_heartbeat', 'timeout', 'heartbeat-unconfirmed', '身份'],
    ['kanban_completion_descriptor', 'missing context', 'descriptor-unavailable', '合同'],
  ])('%s %s', (name, error, code, retry) => {
    const result = recoveryFor(name, task('running'), error);
    expect(result.code).toBe(code);
    expect(result.retryWhen).toContain(retry);
    expect(recoveryText(result)).toContain('[recovery:' + code + ']');
    expect(result.nextAction.length).toBeGreaterThan(0);
    expect(result.doNot.length).toBeGreaterThan(0);
  });

  it.each(['interrupted', 'archived', 'done', 'blocked', 'failed'] as const)('prioritizes %s over stale field repair', status => {
    const result = recoveryFor('kanban_complete', task(status), '', { code: 'delivery-required', nextAction: 'old' });
    expect(result.nextAction).not.toBe('old');
    expect(result.state).toBe(status);
    expect(result.nextAction).not.toContain('dryRun');
  });
  it('never suggests a fabricated metadata key for a checklist ref', () => {
    const action = completionAction('checklist-incomplete', ['1.1']);
    expect(action).toContain('1.1');
    expect(action).not.toContain('metadata.');
    expect(completionAction('contract-v2-true-failure', ['a'])).toContain('重验');
  });

  it('points a refused unblock at the exact Ask Me approval instead of a dead end', () => {
    const result = recoveryFor('kanban_unblock', task('blocked'),
      'Revision rev-t_a_1-abcd awaits Ask Me approval in the owning top-level session (owner). '
      + 'Ordinary continuation cannot approve it; call kanban_approve_tdd_revision(rev-t_a_1-abcd) in that session');
    expect(result.code).toBe('revision-approval-required');
    expect(result.owner).toBe('human');
    expect(result.nextAction).toContain('rev-t_a_1-abcd');
    expect(result.nextAction).toContain('本 D 卡会话');
    expect(result.nextAction).toContain('/resume');
    expect(result.nextAction).toContain('Ask Me');
    expect(result.doNot).toContain('绕过');
  });
});
