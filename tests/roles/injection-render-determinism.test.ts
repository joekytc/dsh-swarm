// tests/roles/injection-render-determinism.test.ts
import { describe, it, expect } from 'vitest';
import { promptFixture } from '../helpers/contract-prompt-fixture.js';
import { renderCardFacts, renderRoleContract, renderRoleContractDetailed, renderRoleContractStatic, renderTurnDelta } from '../../src/dispatcher/contract-context.js';
import { LINE_RULES } from '../../src/dispatcher/injection-template.js';
import { DELIVERY_RULE_GLOSS, DELIVERY_RULE_IDS, describeRoleDelivery } from '../../src/domain/role-contract.js';

describe('V2 injection determinism', () => {
  it('renders exactly the applicable delivery rules with their domain glosses', () => {
    expect(Object.keys(DELIVERY_RULE_GLOSS).sort()).toEqual([...DELIVERY_RULE_IDS].sort());
    for (const id of DELIVERY_RULE_IDS) expect(DELIVERY_RULE_GLOSS[id]).toMatch(/\p{Script=Han}/u);
    for (const row of promptFixture().matrix.filter(entry => entry.scenario === 'initial')) {
      const { view } = row;
      const { ruleIds } = describeRoleDelivery(view.role, { ...view.deliveryContext, roleBindings: view.bindings });
      const rules = ruleIds.map(id => id + '（' + DELIVERY_RULE_GLOSS[id] + '）').join('；');
      expect(renderRoleContract(view).split('\n').filter(line => line.startsWith('- delivery rules: ')))
        .toEqual(['- delivery rules: ' + (rules || 'none applicable')]);
    }
  });
  it('keeps review target and publication glosses aligned with role checks', () => {
    expect(DELIVERY_RULE_GLOSS['review-target-current']).toContain('DT 须匹配 codeDigest，PT 无 codeDigest');
    expect(DELIVERY_RULE_GLOSS['publication-receipt-matches']).toContain('publication 的 sourceRefs、contentDigest、resultRef；W3 提供 report 时五项齐全');
  });

  it('preserves the card ID list and delivers each gloss and completion instruction once', () => {
    for (const row of promptFixture().matrix.filter(entry => entry.scenario === 'initial')) {
      const { view } = row;
      if (view.role === 'v') continue;
      const { ruleIds } = describeRoleDelivery(view.role, { ...view.deliveryContext, roleBindings: view.bindings });
      const card = renderCardFacts(view);
      expect(card).toContain('- delivery rules: ' + ruleIds.join(', '));
      const request = renderRoleContractStatic(view.role) + '\n' + card;
      for (const id of DELIVERY_RULE_IDS) {
        expect(request.split(DELIVERY_RULE_GLOSS[id]).length - 1).toBe(ruleIds.includes(id) ? 1 : 0);
      }
      expect(request.match(/正式完成成功后，在当前对话/g)).toHaveLength(1);
    }
  });
  it('keeps each goal in the static rules section only', () => {
    expect(renderRoleContractStatic('v')).toBe('');
    for (const row of promptFixture().matrix) {
      const { view } = row;
      if (view.role === 'v') continue;
      const text = renderRoleContractStatic(view.role);
      const rules = text.split(/^## 规则$/m)[1]?.split(/^## /m)[0];
      expect(rules).toContain('提交前自检：');
      expect(text.match(/提交前自检：/g)).toHaveLength(1);
      expect(renderCardFacts(view)).not.toContain('提交前自检：');
      expect(renderTurnDelta(view)).not.toContain('提交前自检：');
    }
  });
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
