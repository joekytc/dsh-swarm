import { describe, expect, it } from 'vitest';
import { reviewCompletionFixture } from '../helpers/contract-review-completion-fixture.js';
import { createDownstreamFixtureTask } from '../helpers/v2-admission-fixture.js';

describe('v2 W3 creation boundary', () => {
  it('rejects direct W3 creation even when an accepted final D exists', async () => {
    const f = await reviewCompletionFixture();
    try {
      await f.service.completeTask(f.dt.id, f.accepted(), 'dt', { boundTaskId: f.dt.id });
      await expect(f.service.createTask({ chainId: f.chainId, title: 'W3', assignee: 'w', mode: 'kb' }, 'v'))
        .rejects.toThrow(/server-issued admission/);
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
      const another = await createDownstreamFixtureTask(f.service, {
        chainId: f.chainId, title: 'rework', assignee: 'd', mode: 'execute', parents: [f.d.id],
      }, 'v');
      await f.service.claimTask(another.id, 'system');
      await expect(f.service.createTask({ chainId: f.chainId, title: 'W3', assignee: 'w', mode: 'kb', parents: [f.d.id] }, 'v')).rejects.toThrow();
    } finally { await f.dispose(); }
  });
});
