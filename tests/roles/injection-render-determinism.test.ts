// tests/roles/injection-render-determinism.test.ts
import { describe, it, expect } from 'vitest';
import { promptFixture } from '../helpers/contract-prompt-fixture.js';
import { renderRoleContractDetailed, renderRoleContract } from '../../src/dispatcher/contract-context.js';
import { LINE_RULES } from '../../src/dispatcher/injection-template.js';

describe('V2 injection determinism', () => {
  it('renders every one of the 21 cells with no dropped or duplicated kinds', () => {
    for (const row of promptFixture().matrix) {
      const result = renderRoleContractDetailed(row.view as never);
      expect(result.droppedKinds, row.role + '/' + row.scenario).toEqual([]);
      expect(result.duplicates, row.role + '/' + row.scenario).toEqual([]);
      expect(result.text.length).toBeGreaterThan(0);
    }
  });
  it('is byte-identical when the same state is rendered twice', () => {
    for (const row of promptFixture().matrix) {
      expect(renderRoleContract(row.view as never)).toBe(renderRoleContract(row.view as never));
    }
  });
  it('keeps the resume delta smaller than the first card (functional invariant, not an absolute budget)', () => {
    for (const row of promptFixture().matrix.filter(entry => entry.scenario === 'initial')) {
      const initial = renderRoleContract(row.view as never);
      const resumed = renderRoleContract(row.view as never, { resume: true });
      expect(resumed.length).toBeLessThan(initial.length);
      // 原来锁的是 `有效引用（去重）：`——F5 把多行 ref 合并成单行 `引用：…` 之后，
      // 那个前缀在渲染里根本不再出现，于是这条断言恒真、什么都没验。改成锁真正
      // 存在的那一行，并保留原本的意图（首卡有引用、续跑不重发）。
      expect(initial).toContain('引用：');
      expect(resumed).not.toContain('引用：');
      // The missing-field list and the delivery rules are cross-card rules, not
      // card facts: the first card carries them and the continuation does not
      // repeat them. Their authority on a later turn is the static rule layer,
      // so the first card must still render them — a role that never sees which
      // fields are still missing has no way to complete its delivery. Only a
      // role whose descriptor declares not-yet-known fields has such a list, so
      // the presence half is asserted on the delivery rules, which every role has.
      expect(initial).toContain('- delivery rules:');
      expect(resumed).not.toContain('- delivery rules:');
      expect(resumed).not.toContain('- 待补字段：');
      // The key set is a card fact (the receiver validates against it), so it
      // survives the continuation even though the rules do not.
      expect(resumed).toContain('delivery keys');
    }
  });
  it('never emits a kind that the resume cell forbids', () => {
    const firstOnly = new Set(LINE_RULES.filter(rule => !rule.scenarios.includes('resume')).map(rule => rule.kind));
    for (const row of promptFixture().matrix.filter(entry => entry.scenario === 'initial')) {
      const result = renderRoleContractDetailed(row.view as never, { resume: true });
      for (const kind of result.emittedKinds) expect(firstOnly.has(kind)).toBe(false);
    }
  });
});
