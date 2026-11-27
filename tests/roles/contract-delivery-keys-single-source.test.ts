import { describe, expect, it } from 'vitest';
import { describeRoleDelivery } from '../../src/domain/role-contract.js';
import { renderRoleContract } from '../../src/dispatcher/contract-context.js';
import { promptFixture } from '../helpers/contract-prompt-fixture.js';

const fixture = promptFixture();
const render = renderRoleContract as unknown as (v: unknown, o?: { resume?: boolean }) => string;

describe('delivery keys are derived from the descriptor, not a copied schema blob', () => {
  it.each(fixture.matrix)('$role / $scenario renders descriptor key names without the full schema JSON', ({ view, role }) => {
    const descriptor = describeRoleDelivery(role, view.deliveryContext as never);
    const declared = Object.keys(descriptor.schema.properties ?? {});
    const rendered = render(role === 'v' ? { ...view, bindings: [...view.bindings,
      { name: 'goal', status: 'bound', value: 'V_GOAL_CONTEXT' },
      { name: 'increment', status: 'bound', value: 'V_INCREMENT_CONTEXT' },
    ] } : view);
    expect(rendered).not.toContain(JSON.stringify(descriptor.schema));
    expect(rendered).not.toContain('- exact output schema:');
    if (role === 'v') {
      expect(rendered).toContain('goal=V_GOAL_CONTEXT');
      expect(rendered).toContain('increment=V_INCREMENT_CONTEXT');
      expect(rendered).not.toContain('- delivery keys');
      expect(rendered).not.toContain('交付对象挂载位置');
    } else if (declared.length > 0) expect(rendered).toContain(declared.join(', '));
  });
});
