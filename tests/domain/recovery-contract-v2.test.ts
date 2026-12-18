import { expect, it } from 'vitest';
import * as recovery from '../../src/domain/kanban-recovery.js';
import type { Task } from '../../src/domain/types.js';
it('observes only known blockers and canonicalizes their order', () => {
  const key = (ids: string[], revision = 1) => recovery.failureFingerprint('card', 'checklist-incomplete', { revision }, ids);
  expect(key(['a','b'])).toBeTruthy();
  expect(key(['a','b'])).toBe(key(['b','a','a']));
  expect(key(['a'])).not.toBe(key(['a','b']));
  expect(key(['a'])).not.toBe(key(['a'],2));
  expect(key([])).toBeNull();
  expect(recovery.failureFingerprint('card','',{},['x'])).toBeNull();
});
const running = {status:'running',assignee:'d'} as Task;
it('keeps decision ownership and ignores empty stable codes', () => {
  const fact = { code:'approval-expired', owner:'human-decision' as const, nextAction:'Refresh approval' };
  expect(recovery.recoveryFor('kanban_complete', running, '', fact).owner).toBe('human-decision');
  expect(recovery.stableFailureCode({code:'  '})).toBeNull();
  expect(recovery.stableFailureCode({code:'approval-expired'})).toBe('approval-expired');
});
it('keeps terminal control and treats unknown outcomes conservatively', () => {
  expect(recovery.recoveryFor('kanban_complete',{...running,status:'done'}).code).toBe('task-terminal');
  expect(recovery.recoveryFor('kanban_complete',running,'lost reply').code).toBe('outcome-unknown');
});
