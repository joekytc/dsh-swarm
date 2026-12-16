import { expect, it } from 'vitest';
import { reviewCompletionFixture } from '../helpers/contract-review-completion-fixture.js';
import { buildKanbanTools } from '../../src/tools/kanban-tools.js';

it('checks current DT references without writing and accepts a corrected submission', async () => {
  const f = await reviewCompletionFixture();
  try {
    const taskId = f.dt.id;
    const complete = buildKanbanTools(f.service, () => ({ actor: 'dt', boundTaskId: taskId }), undefined, 'dt')
      .find(tool => tool.name === 'kanban_complete')!;
    const submit = (refs: string[], dryRun: boolean) => {
      const { summary, metadata } = f.accepted({ evidenceRefs: refs });
      return complete.execute({ taskId, summary, metadata, dryRun } as never, {} as never);
    };
    const before = structuredClone(f.service.snapshotSync());
    const puts = f.artifacts.putJsonCalls;
    const refs = ['run:run-review-1'];
    await expect(submit([...refs, 'run:missing'], true)).rejects.toThrow(
      'invalid-review-references: review.evidenceRefs[1] is not available in the current evidence index');
    expect(f.service.snapshotSync()).toEqual(before);
    await expect(submit(refs, true)).resolves.toMatchObject({ ok: true, errors: [] });
    expect(f.service.snapshotSync()).toEqual(before);
    expect(f.artifacts.putJsonCalls).toBe(puts);
    await expect(submit(refs, false)).resolves.toMatchObject({ status: 'done' });
    expect(f.artifacts.putJsonCalls).toBeGreaterThan(puts);
  } finally {
    await f.dispose();
  }
});
