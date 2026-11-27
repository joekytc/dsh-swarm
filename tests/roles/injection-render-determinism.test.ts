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
      expect(resumed).not.toContain('有效引用（去重）：');
      if (row.role === 'v') {
        expect(resumed).not.toContain('- shape example:');
        expect(resumed).not.toContain('- delivery rules:');
        expect(resumed).toContain('CURRENT_DELIVERY_v_initial');
      } else {
        expect(resumed).toContain('- shape example:');
        expect(resumed).toContain('- delivery rules:');
      }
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
