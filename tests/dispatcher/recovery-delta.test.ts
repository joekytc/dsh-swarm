import { expect, it } from 'vitest';
import { recentRejections } from '../../src/domain/role-contract.js';
import type { KanbanEvent } from '../../src/domain/types.js';

function event(seq: number, kind: KanbanEvent['kind'], taskId = 'card'): KanbanEvent {
  return { seq, kind, taskId, chainId: 'chain', author: 'system', at: seq, payload: {} };
}

it('clears descriptor feedback only on same-card completion and keeps later attempts', () => {
  const events = [event(1, 'task/completion-rejected'), event(2, 'task/completed', 'other')];
  expect(recentRejections(events, 'card')).toMatchObject([{ attempt: 1 }]);
  events.push(event(3, 'task/completed'));
  expect(recentRejections(events, 'card')).toEqual([]);
  events.push(event(4, 'task/completion-rejected'));
  expect(recentRejections(events, 'card')).toMatchObject([{ attempt: 2 }]);
});

it('uses the structured exit when the top-level action is blank, preserving explicit gate guidance', () => {
  const rejection = event(1, 'task/completion-rejected');
  rejection.payload = { nextAction: ' ', failureFact: { nextAction: 'Check the receipt before retrying' } };
  expect(recentRejections([rejection], 'card')[0]?.nextAction).toBe('Check the receipt before retrying');
  rejection.payload['nextAction'] = 'Read the current descriptor';
  expect(recentRejections([rejection], 'card')[0]?.nextAction).toBe('Read the current descriptor');
});
