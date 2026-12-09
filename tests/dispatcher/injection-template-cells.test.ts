import { describe, it, expect } from 'vitest';
import {
  LINE_RULES, INJECTION_ROLES, INJECTION_SCENARIOS, resolveCell,
  effectiveScenario, allowedKinds, assertTemplateInvariants, KERNEL_BY_ROLE,
} from '../../src/dispatcher/injection-template.js';

describe('injection template cells', () => {
  it('covers exactly 21 role x scenario cells', () => {
    expect(INJECTION_ROLES.length * INJECTION_SCENARIOS.length).toBe(21);
    for (const role of INJECTION_ROLES) {
      for (const scenario of INJECTION_SCENARIOS) {
        const cell = resolveCell(role, scenario);
        expect(cell.role).toBe(role);
        expect(cell.scenario).toBe(scenario);
        expect(new Set(cell.kinds).size).toBe(cell.kinds.length);
        expect(cell.kinds.length).toBeGreaterThan(0);
      }
    }
  });
  it('focus is allowed for every role and scenario', () => {
    for (const role of INJECTION_ROLES) {
      for (const scenario of INJECTION_SCENARIOS) expect(allowedKinds(role, scenario).has('focus')).toBe(true);
    }
  });
  it('assertTemplateInvariants passes on the literal table', () => {
    expect(() => assertTemplateInvariants()).not.toThrow();
  });
  it('effectiveScenario honours resume even when view scenario is initial or rework', () => {
    expect(effectiveScenario('initial', true)).toBe('resume');
    expect(effectiveScenario('rework', true)).toBe('resume');
    expect(effectiveScenario('resume', false)).toBe('resume');
    expect(effectiveScenario('initial', false)).toBe('initial');
    expect(effectiveScenario('rework', undefined)).toBe('rework');
  });
  it('resume cells exclude first-card-only kinds', () => {
    const firstOnly = LINE_RULES.filter(rule => !rule.scenarios.includes('resume')).map(rule => rule.kind);
    expect(firstOnly.length).toBeGreaterThan(0);
    for (const role of INJECTION_ROLES) {
      const allowed = allowedKinds(role, 'resume');
      for (const kind of firstOnly) expect(allowed.has(kind)).toBe(false);
    }
  });
  it('w2 and w3 share one kernel id', () => {
    expect(KERNEL_BY_ROLE.w2).toBe('kanban-w');
    expect(KERNEL_BY_ROLE.w3).toBe('kanban-w');
    expect(KERNEL_BY_ROLE.w2).toBe(KERNEL_BY_ROLE.w3);
  });
});
