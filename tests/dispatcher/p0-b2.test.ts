import { expect, it } from 'vitest';
import { buildContext } from '../../src/dispatcher/task-context.js';
import { renderCardFacts } from '../../src/dispatcher/contract-context.js';
import { dtViewFixture, recoveredTaskViewFixture, staticViewFixture, w3ViewFixture } from '../helpers/role-contract-view-fixture.js';

it.each(['p', 'w2', 'd', 'dt', 'w3'] as const)('%s aligns snapshot action with card history', async role => {
  const fixture = role === 'dt' ? await dtViewFixture() : role === 'w3' ? await w3ViewFixture() : staticViewFixture(role);
  try {
    for (const resume of [false, true]) {
      const { task, state } = resume ? recoveredTaskViewFixture(fixture) : fixture;
      const card = buildContext({} as never, task, state, resume);
      const action = buildContext({} as never, task, state, resume, 'snapshot-action');
      expect(card).toContain(resume ? '· 续跑' : '· 首卡');
      expect(action.split('\n')[0]).toBe(resume ? '## 续跑' : '## 本轮行动');
    }
  } finally { await fixture.dispose(); }
});

it('wraps complete lookup IDs without projecting audit payloads or changing their source', async () => {
  const fixture = staticViewFixture('p');
  try {
    const ids = Array.from({ length: 35 }, (_, i) => 'run:verification-' + i);
    const references = [...ids, 'task:t_1', 't_1', 'ref:anchor', 'plan:plan-2@3:abc', 'policy:policy-3@2:def',
      '/tmp/report.md', 'ref:docs/a.md', 'summary with details', '{"item":"raw"}', 'ref:' + 'z'.repeat(220)];
    const view = { ...fixture.view, references };
    const before = structuredClone(view);
    const lines = renderCardFacts(view).split('\n').filter(line => line.startsWith('引用：'));
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(200);
    const labels = lines.flatMap(line => line.slice(3).split(', '));
    expect(labels).toEqual(expect.arrayContaining([...ids, 'task:t_1', 'ref:anchor', 'plan-2', 'policy-3']));
    expect(labels).not.toContain('t_1');
    expect(lines.join('')).not.toMatch(/report|docs|summary|raw|zzz/);
    expect(view).toEqual(before);
  } finally { await fixture.dispose(); }
});
