import { describe, expect, it } from 'vitest';
import { reviewCompletionFixture } from '../helpers/contract-review-completion-fixture.js';

describe('v2 W3 creation boundary', () => {
  it('persists exactly the accepted final D when parents are omitted', async () => {
    const f = await reviewCompletionFixture();
    try {
      await f.service.completeTask(f.dt.id, f.accepted(), 'dt', { boundTaskId: f.dt.id });
      const w = await f.service.createTask({ chainId: f.chainId, title: 'W3', assignee: 'w', mode: 'kb' }, 'v');
      expect(w.parents).toEqual([f.d.id]);
      expect(f.service.snapshotSync().tasks.get(w.id)?.parents).toEqual([f.d.id]);
    } finally { await f.dispose(); }
  });

  it('rejects explicit unrelated parents after a delivery', async () => {
    const f = await reviewCompletionFixture();
    try {
      await f.service.completeTask(f.dt.id, f.accepted(), 'dt', { boundTaskId: f.dt.id });
      await expect(f.service.createTask({ chainId: f.chainId, title: 'W3', assignee: 'w', mode: 'kb', parents: ['missing'] }, 'v')).rejects.toThrow();
    } finally { await f.dispose(); }
  });

  it('rejects explicit old D while another D is running', async () => {
    const f = await reviewCompletionFixture();
    try {
      await f.service.completeTask(f.dt.id, f.accepted(), 'dt', { boundTaskId: f.dt.id });
      const another = await f.service.createTask({ chainId: f.chainId, title: 'rework', assignee: 'd', mode: 'execute', parents: [f.d.id] }, 'v');
      await f.service.claimTask(another.id, 'system');
      await expect(f.service.createTask({ chainId: f.chainId, title: 'W3', assignee: 'w', mode: 'kb', parents: [f.d.id] }, 'v')).rejects.toThrow();
    } finally { await f.dispose(); }
  });
});
