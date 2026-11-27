import { describe, expect, it } from 'vitest';
import { renderRoleContract } from '../../src/dispatcher/contract-context.js';
import { promptFixture } from '../helpers/contract-prompt-fixture.js';

const fixture = promptFixture();
const viewOf = (role: string, scenario: string) =>
  fixture.matrix.find(item => item.role === role && item.scenario === scenario)!.view;
const render = renderRoleContract as unknown as (v: unknown, o?: { resume?: boolean }) => string;

const ROLES = ['p', 'pt', 'w2', 'd', 'dt', 'w3'] as const;

describe('V2 role contract continuation delta (design: 续跑增加本次恢复)', () => {
  it.each(ROLES)('%s resume renders a delta, not a replay of the whole contract', role => {
    const initial = render(viewOf(role, 'initial'));
    const resumed = render(viewOf(role, 'resume'), { resume: true });
    expect(resumed.length).toBeLessThan(initial.length);
    expect(resumed).toContain('本次恢复');
    expect(resumed).not.toContain('### 长任务心跳');
    expect(resumed).not.toContain('有效上游：');
    expect(resumed).not.toContain('有效引用（去重）：');
    expect(initial).toContain('### 长任务心跳');
    expect(initial).toContain('有效上游：');
  });

  it('keeps the three sections in the same order in both rounds', () => {
    const headings = (text: string) => text.match(/^## .+$/gm);
    expect(headings(render(viewOf('p', 'initial')))).toEqual(['## 本轮任务', '## 依据与边界', '## 交付与受阻处理']);
    expect(headings(render(viewOf('p', 'resume'), { resume: true }))).toEqual(['## 本轮任务', '## 依据与边界', '## 交付与受阻处理']);
  });

  it('replays the delivery shape, rules and stable role rules on a continuation', () => {
    const p = render(viewOf('p', 'resume'), { resume: true });
    expect(p).toContain('- shape example:');
    expect(p).toContain('- delivery rules:');
    expect(p).toContain('### OpenSpec 变更规格');
    expect(render(viewOf('pt', 'resume'), { resume: true })).toContain('### OpenSpec 变更规格审查');
    expect(render(viewOf('d', 'resume'), { resume: true })).toContain('### 包拆分与委派门槛');
  });
});
