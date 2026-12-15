import { describe, it, expect } from 'vitest';
import {
  LINE_RULES, INJECTION_ROLES, INJECTION_SCENARIOS, resolveCell,
  effectiveScenario, allowedKinds, assertTemplateInvariants, KERNEL_BY_ROLE, layerOf,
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
  it('recent-rejections is a card fact for every task-bound role, on every scenario', () => {
    const rule = LINE_RULES.find(entry => entry.kind === 'recent-rejections');
    expect(rule).toBeDefined();
    expect(rule!.section).toBe('basis');
    expect(rule!.stateConditional).toBe(true);
    expect(rule!.layer).toBe('card');
    expect(layerOf('recent-rejections')).toBe('card');
    expect(rule!.roles).toEqual(['p', 'pt', 'w2', 'd', 'dt', 'w3']);
    for (const role of ['p', 'pt', 'w2', 'd', 'dt', 'w3'] as const) {
      for (const scenario of INJECTION_SCENARIOS) {
        // The rejection history must reach the role that was refused, on a first
        // card, a rework and a continuation alike.
        expect(allowedKinds(role, scenario).has('recent-rejections'), role + '/' + scenario).toBe(true);
      }
    }
  });
  it('recent-rejections is isolated from V, which holds no bound card', () => {
    // V has no taskId, so "this card was rejected" is not a fact V can hold. The
    // isolation lives in the template (roles list), not in an empty array at the
    // call site, so a future V cell cannot silently start carrying it.
    for (const scenario of INJECTION_SCENARIOS) {
      expect(allowedKinds('v', scenario).has('recent-rejections'), 'v/' + scenario).toBe(false);
      expect(resolveCell('v', scenario).kinds).not.toContain('recent-rejections');
    }
    for (const role of ['p', 'pt', 'w2', 'd', 'dt', 'w3'] as const) {
      for (const scenario of ['initial', 'resume'] as const) {
        expect(resolveCell(role, scenario).kinds, role + '/' + scenario).toContain('recent-rejections');
      }
    }
  });
});
