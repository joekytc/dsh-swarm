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
    const rendered = render(view);
    expect(rendered).not.toContain(JSON.stringify(descriptor.schema));
    expect(rendered).not.toContain('- exact output schema:');
    if (declared.length > 0) expect(rendered).toContain(declared.join(', '));
  });
});
