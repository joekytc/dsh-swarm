// tests/dispatcher/v2-injection-projection.test.ts
import { describe, it, expect } from 'vitest';
import { promptFixture } from '../helpers/contract-prompt-fixture.js';
import { renderRoleContractDetailed } from '../../src/dispatcher/contract-context.js';

const STABLE_OWNER: Readonly<Record<string, readonly string[]>> = {
  'stable-p': ['p'],
  'stable-pt': ['pt'],
  'stable-d': ['d'],
  'stable-w3-failclosed': ['w3'],
  'stable-w2-w3-publication': ['w2', 'w3'],
};

describe('per-role stable block projection', () => {
  it('each initial cell emits only stable kinds owned by its own role', () => {
    for (const row of promptFixture().matrix.filter(entry => entry.scenario === 'initial')) {
      const result = renderRoleContractDetailed(row.view as never);
      const stable = result.emittedKinds.filter(kind => kind.startsWith('stable-'));
      for (const kind of stable) {
        const owners = STABLE_OWNER[kind];
        expect(owners, 'unregistered stable kind ' + kind).toBeDefined();
        expect(owners!.includes(row.role), row.role + '/' + kind).toBe(true);
      }
      expect(stable.length).toBe(new Set(stable).size);
    }
  });
  it('p, pt and d each receive their own unconditional stable block', () => {
    for (const role of ['p', 'pt', 'd'] as const) {
      const row = promptFixture().matrix.find(entry => entry.role === role && entry.scenario === 'initial')!;
      const result = renderRoleContractDetailed(row.view as never);
      expect(result.emittedKinds).toContain('stable-' + role);
    }
  });
  it('every emitted kind appears at most once', () => {
    for (const row of promptFixture().matrix) {
      const result = renderRoleContractDetailed(row.view as never);
      expect(new Set(result.emittedKinds).size).toBe(result.emittedKinds.length);
    }
  });
  it('keeps the three section headings in order', () => {
    for (const row of promptFixture().matrix) {
      const text = renderRoleContractDetailed(row.view as never).text;
      const a = text.indexOf('## 本轮任务');
      const b = text.indexOf('## 依据与边界');
      const c = text.indexOf('## 交付与受阻处理');
      expect(a).toBeGreaterThanOrEqual(0);
      expect(b).toBeGreaterThan(a);
      expect(c).toBeGreaterThan(b);
    }
  });
});
