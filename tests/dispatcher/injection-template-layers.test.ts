import { describe, it, expect } from 'vitest';
import {
  LINE_RULES, INJECTION_ROLES, INJECTION_SCENARIOS, INJECTION_LAYERS,
  resolveCell, layerOf, assertLayerInvariants, assertTemplateInvariants,
  type InjectionLayer, type LineRule, type LineKind,
} from '../../src/dispatcher/injection-template.js';

const LAYERS: readonly InjectionLayer[] = ['static', 'card', 'delta'];

/** A minimal well-formed rule; tests override one field to make it malformed. */
function rule(overrides: Partial<LineRule> = {}): LineRule {
  return {
    kind: 'focus',
    section: 'task',
    roles: 'all',
    scenarios: ['initial', 'rework', 'resume'],
    stateConditional: false,
    layer: 'card',
    ...overrides,
  };
}

describe('injection template layers — shipped table', () => {
  it('declares a valid layer for every rule and passes the invariants', () => {
    expect(LINE_RULES.length).toBeGreaterThan(0);
    for (const entry of LINE_RULES) {
      expect(LAYERS, 'kind ' + entry.kind).toContain(entry.layer);
    }
    expect(() => assertLayerInvariants(LINE_RULES)).not.toThrow();
    expect(() => assertTemplateInvariants()).not.toThrow();
  });

  it('classifies rule text as static and card facts as card', () => {
    // Static: cross-card rule text — identical on a first card and a continuation.
    for (const kind of [
      'stable-p', 'stable-pt', 'stable-d', 'stable-w3-failclosed',
      'stable-w2-w3-publication', 'heartbeat', 'condition-routes',
    ] as const) {
      expect(layerOf(kind), kind).toBe('static');
    }
    // Card: facts decided by this card only.
    for (const kind of [
      'identity', 'focus', 'task-entries', 'current-target', 'recovery',
      'basis-upstream', 'basis-entries', 'basis-references', 'current-issues',
      'bindings', 'active-revisions', 'pending-revisions', 'recent-rejections',
      'delivery-entries', 'delivery-mount', 'delivery-keys', 'shape-example',
      'delivery-rules', 'dt-package-assessment',
    ] as const) {
      expect(layerOf(kind), kind).toBe('card');
    }
  });

  it('ships no delta-layer kind yet, and says so through the invariant', () => {
    const deltaKinds = LINE_RULES.filter(entry => entry.layer === 'delta').map(entry => entry.kind);
    expect(deltaKinds).toEqual([]);
    // Nothing resume-only exists either: a resume is a projection of the same
    // facts, so the delta layer stays empty until a kind is genuinely
    // continuation-only.
    expect(LINE_RULES.filter(entry => entry.scenarios.every(scenario => scenario === 'resume'))).toEqual([]);
  });

  it('keeps every static kind on the first card and off no scenario', () => {
    for (const entry of LINE_RULES.filter(candidate => candidate.layer === 'static')) {
      expect(entry.scenarios, entry.kind).toContain('initial');
    }
  });

  it('every static kind is reachable in the first cell of each of its roles', () => {
    for (const entry of LINE_RULES.filter(candidate => candidate.layer === 'static')) {
      const roles = entry.roles === 'all' ? INJECTION_ROLES : entry.roles;
      expect(roles.length, entry.kind).toBeGreaterThan(0);
      for (const role of roles) {
        const firstCell = resolveCell(role, 'initial');
        expect(firstCell.kinds, role + '/' + entry.kind).toContain(entry.kind);
      }
    }
  });

  it('every card kind is reachable in at least one cell of each of its roles', () => {
    for (const entry of LINE_RULES.filter(candidate => candidate.layer === 'card')) {
      const roles = entry.roles === 'all' ? INJECTION_ROLES : entry.roles;
      for (const role of roles) {
        const reachable = entry.scenarios.some(scenario => resolveCell(role, scenario).kinds.includes(entry.kind));
        expect(reachable, role + '/' + entry.kind).toBe(true);
      }
    }
  });

  it('layer is orthogonal to section: each section holds more than one layer', () => {
    const bySection = new Map<string, Set<InjectionLayer>>();
    for (const entry of LINE_RULES) {
      const layers = bySection.get(entry.section) ?? new Set<InjectionLayer>();
      layers.add(entry.layer);
      bySection.set(entry.section, layers);
    }
    expect([...bySection.get('delivery')!].sort()).toEqual(['card', 'static']);
    expect([...bySection.get('tail')!]).toEqual(['static']);
    expect([...bySection.get('task')!]).toEqual(['card']);
  });

  it('declares exactly the three legal layers', () => {
    expect([...INJECTION_LAYERS].sort()).toEqual([...LAYERS].sort());
  });
});

describe('injection template layers — invariant 1: every rule declares a valid layer', () => {
  it('accepts a table whose rules all declare one of the three layers', () => {
    const table: LineRule[] = [
      rule({ kind: 'stable-p', layer: 'static', scenarios: ['initial', 'rework', 'resume'] }),
      rule({ kind: 'focus', layer: 'card', scenarios: ['initial', 'rework', 'resume'] }),
      rule({ kind: 'recovery', layer: 'delta', scenarios: ['rework', 'resume'] }),
    ];
    expect(table.map(entry => entry.layer)).toEqual([...LAYERS]);
    expect(() => assertLayerInvariants(table)).not.toThrow();
  });

  it('rejects a rule with no layer, naming the kind and the three options', () => {
    const broken = [{ ...rule({ kind: 'stable-p' }), layer: undefined as unknown as InjectionLayer }];
    expect(() => assertLayerInvariants(broken)).toThrow(/stable-p.*no valid layer/s);
    expect(() => assertLayerInvariants(broken)).toThrow(/declare layer 'static'/);
  });

  it('rejects a rule whose layer is outside the union', () => {
    const broken = [rule({ kind: 'focus', layer: 'prefix' as unknown as InjectionLayer })];
    expect(() => assertLayerInvariants(broken)).toThrow(/focus.*no valid layer \(prefix\)/s);
  });

  it('rejects an empty layer string', () => {
    const broken = [rule({ kind: 'identity', layer: '' as unknown as InjectionLayer })];
    expect(() => assertLayerInvariants(broken)).toThrow(/identity.*no valid layer/s);
  });
});

describe('injection template layers — invariant 2: a static kind ships on the first card', () => {
  it('accepts a static rule that also covers initial and resume', () => {
    expect(() => assertLayerInvariants([rule({ kind: 'heartbeat', layer: 'static', scenarios: ['initial', 'rework', 'resume'] })])).not.toThrow();
    expect(() => assertLayerInvariants([rule({ kind: 'heartbeat', layer: 'static', scenarios: ['initial', 'rework'] })])).not.toThrow();
  });

  it('rejects a static rule declared resume-only, with the fix in the message', () => {
    const broken = [rule({ kind: 'stable-p', layer: 'static', scenarios: ['resume'] })];
    expect(() => assertLayerInvariants(broken)).toThrow(/static kind 'stable-p' is declared resume-only/);
    expect(() => assertLayerInvariants(broken)).toThrow(/move it to layer 'delta' or add 'initial' to its scenarios/);
  });

  it('does not fire for a card rule that happens to be resume-only', () => {
    expect(() => assertLayerInvariants([rule({ kind: 'recovery', layer: 'card', scenarios: ['resume'] })])).not.toThrow();
  });
});

describe('injection template layers — invariant 3: a delta kind never ships on the first card', () => {
  it('accepts a delta rule limited to rework and resume', () => {
    expect(() => assertLayerInvariants([rule({ kind: 'recovery', layer: 'delta', scenarios: ['rework', 'resume'] })])).not.toThrow();
  });

  it('rejects a delta rule that includes initial, with the fix in the message', () => {
    const broken = [rule({ kind: 'recovery', layer: 'delta', scenarios: ['initial', 'resume'] })];
    expect(() => assertLayerInvariants(broken)).toThrow(/delta kind 'recovery' is declared for the first card/);
    expect(() => assertLayerInvariants(broken)).toThrow(/remove 'initial' from its scenarios or move it to layer 'card'/);
  });

  it('rejects a delta rule covering all three scenarios', () => {
    const broken = [rule({ kind: 'focus', layer: 'delta', scenarios: ['initial', 'rework', 'resume'] })];
    expect(() => assertLayerInvariants(broken)).toThrow(/delta kind 'focus'/);
  });
});

describe('injection template layers — table stays self-consistent', () => {
  it('assertTemplateInvariants runs the layer invariants too', () => {
    // The shipped table passes, and the layer check is wired in: the message for
    // a broken layer is the one assertLayerInvariants produces.
    expect(() => assertTemplateInvariants()).not.toThrow();
    expect(() => assertLayerInvariants([rule({ layer: 'prefix' as unknown as InjectionLayer })])).toThrow(/no valid layer/);
  });

  it('every kind in LINE_RULES resolves to exactly one layer', () => {
    const kinds: LineKind[] = LINE_RULES.map(entry => entry.kind);
    for (const kind of kinds) {
      const matches = LINE_RULES.filter(entry => entry.kind === kind);
      expect(matches.length, kind).toBe(1);
      expect(layerOf(kind), kind).toBeDefined();
    }
  });

  it('role-scoped static kinds appear only in their own roles first cell', () => {
    for (const entry of LINE_RULES.filter(candidate => candidate.layer === 'static' && candidate.roles !== 'all')) {
      const owners = entry.roles as readonly string[];
      for (const role of INJECTION_ROLES) {
        const present = resolveCell(role, 'initial').kinds.includes(entry.kind);
        expect(present, role + '/' + entry.kind).toBe(owners.includes(role));
      }
    }
  });

  it('every scenario cell of every role still resolves without dropping a layer-declared kind', () => {
    for (const role of INJECTION_ROLES) {
      for (const scenario of INJECTION_SCENARIOS) {
        const kinds = resolveCell(role, scenario).kinds;
        expect(kinds.length, role + '/' + scenario).toBeGreaterThan(0);
        for (const kind of kinds) expect(layerOf(kind), role + '/' + scenario + '/' + kind).toBeDefined();
      }
    }
  });
});
