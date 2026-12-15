import { expect, it } from 'vitest';
import { renderCardFacts, renderTurnDelta } from '../../src/dispatcher/contract-context.js';
import { dtViewFixture, recoveredTaskViewFixture, staticViewFixture, w3ViewFixture } from '../helpers/role-contract-view-fixture.js';

it('renders recovery as one delta block without replaying first-card sections', async () => {
  const fixture = staticViewFixture('pt');
  try {
    const { view, task } = recoveredTaskViewFixture(fixture);
    const text = renderTurnDelta(view, { task });
    expect(text.match(/^#{2,3} .+$/gm)).toEqual(['## 续跑']);
    expect(text).toContain('The host socket closed.');
    expect(text).toContain('Recheck the same operation before continuing.');
    expect(text).toContain('非授权');
    expect(text).toContain('currentTarget.taskId=t_contract_p');
    const target = view.deliveryContext.currentTarget!;
    expect(text).toContain(`${target.planRef.id}@${target.planRef.revision}:${target.planRef.digest}`);
    expect(text).toContain('review_evidence');
    expect(text).toContain('当前问题：无');
  } finally {
    await fixture.dispose();
  }
});

it('uses a small reminder only with independent proof that the exact current card remains visible', async () => {
  const fixtures = [staticViewFixture('v'), staticViewFixture('p'), staticViewFixture('pt'), staticViewFixture('d'),
    staticViewFixture('w2'), await dtViewFixture(), await w3ViewFixture()];
  try {
    for (const fixture of fixtures) {
      const { view, task, dAnchor } = recoveredTaskViewFixture(fixture);
      const initial = renderCardFacts(fixture.view, { task: fixture.task, dAnchor: fixture.dAnchor });
      const current = renderCardFacts(view, { task, dAnchor });
      const text = renderTurnDelta(view, { task, dAnchor, retainedCard: true });
      expect(current).toContain('The host socket closed.');
      expect(text).toContain('The host socket closed.');
      expect(text).toContain('Recheck the same operation before continuing.');
      expect(text).toContain('非授权');
      expect(text).toContain('Task.status=running');
      expect(text.length, fixture.role).toBeLessThanOrEqual(initial.length * 0.45);
      expect(text.length, fixture.role).toBeLessThanOrEqual(1250);
      expect(text).not.toContain('currentTarget.policyRef=');
      expect(text).not.toContain('交付键：');
      expect(text).not.toContain('当前任务 body');
    }
  } finally {
    for (const fixture of fixtures) await fixture.dispose();
  }
});

it('keeps conditional route codes and actions without repeating the heading on every rule', async () => {
  const fixture = staticViewFixture('v');
  try {
    const text = renderCardFacts(fixture.view, { task: fixture.task });
    expect(text).toContain('条件路由（仅命中时生效；owner=system）：');
    expect(text).toContain('reasonCode=contract-context-unavailable：如实报告当前缺失的绑定事实');
    expect(text).toContain('reasonCode=review-target-stale：重读当前计划与交付绑定并如实报告当前事实');
    expect(text.match(/仅命中时生效|仅当命中/g)).toHaveLength(1);
  } finally {
    await fixture.dispose();
  }
});

it('keeps full bound refs readable on every recovery line', async () => {
  const fixtures = [staticViewFixture('pt'), staticViewFixture('d'), await dtViewFixture(), await w3ViewFixture()];
  try {
    for (const fixture of fixtures) {
      const { view, task, dAnchor } = recoveredTaskViewFixture(fixture);
      for (const render of [renderCardFacts, renderTurnDelta]) {
        const text = render(view, { task, dAnchor });
        expect(Math.max(...text.split('\n').map(line => line.length)), fixture.role).toBeLessThanOrEqual(200);
        for (const binding of view.bindings.filter(binding => binding.status === 'bound' && binding.value)) {
          expect(text, `${fixture.role}/${binding.name}`).toContain(binding.value!);
        }
        const target = view.deliveryContext.currentTarget;
        if (target) {
          for (const key of ['policyRef', 'planRef'] as const) {
            const ref = target[key];
            expect(text).toContain(`currentTarget.${key}=${ref.id}@${ref.revision}:${ref.digest}`);
          }
        }
      }
    }
  } finally {
    for (const fixture of fixtures) await fixture.dispose();
  }
});

it('prints identical review and active policy bindings once, without dropping a different active plan', async () => {
  const fixture = staticViewFixture('pt');
  try {
    const target = fixture.view.deliveryContext.currentTarget!;
    const toText = (ref: typeof target.planRef) => `${ref.id}@${ref.revision}:${ref.digest}`;
    const otherPlan = 'other-plan@1:' + 'a'.repeat(64);
    const view = { ...fixture.view, bindings: fixture.view.bindings.map(binding =>
      binding.name === 'activePlan' ? { ...binding, value: otherPlan } : binding) };
    for (const render of [renderCardFacts, renderTurnDelta]) {
      const text = render(view, { task: fixture.task });
      expect(text).toContain(`currentTarget.policyRef=${toText(target.policyRef)}`);
      expect(text.split(target.policyRef.digest)).toHaveLength(2);
      expect(text).toContain(`currentTarget.planRef=${toText(target.planRef)}`);
      expect(text).toContain(`activePlan=${otherPlan}`);
    }
  } finally {
    await fixture.dispose();
  }
});
