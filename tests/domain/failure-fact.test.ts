import { describe, expect, it } from 'vitest';
import {
  dispositionOf, normalizeRoleReportedFact, type FailureFact,
} from '../../src/domain/failure-fact.js';

const fact = (overrides: Partial<FailureFact> = {}): FailureFact => ({
  category: 'correctable-input',
  source: 'system',
  confidence: 'verified',
  disposition: 'correctable',
  code: 'delivery-required',
  detail: 'delivery required: changed_files',
  owner: 'agent',
  supplyAt: 'changed_files',
  nextAction: 'Correct the listed fields and call kanban_complete again on this same task.',
  ...overrides,
});

describe('failure fact classification', () => {
  it('keeps a correctable input fact on the running card', () => {
    expect(dispositionOf(fact())).toBe('correctable');
    expect(dispositionOf(fact({ category: 'contract-evidence-missing' }))).toBe('correctable');
  });

  it('blocks a real quality failure and a permission denial', () => {
    expect(dispositionOf(fact({ category: 'real-quality-failure' }))).toBe('blocked');
    expect(dispositionOf(fact({ category: 'permission-denied' }))).toBe('blocked');
  });

  it('interrupts an environment, assembly or protocol failure', () => {
    expect(dispositionOf(fact({ category: 'environment-unavailable' }))).toBe('interrupted');
    expect(dispositionOf(fact({ category: 'runtime-assembly' }))).toBe('interrupted');
    expect(dispositionOf(fact({ category: 'session-protocol' }))).toBe('interrupted');
  });

  it('never lets a role-reported failure pass as a machine-proven fact', () => {
    const reported = normalizeRoleReportedFact(fact({ source: 'role-report', confidence: 'verified' }));

    expect(reported.source).toBe('role-report');
    expect(reported.confidence).toBe('reported');
    expect(reported.disposition).toBe('correctable');
  });

  it('does not let an unknown-confidence fact decide a terminal state', () => {
    expect(dispositionOf(fact({ confidence: 'unknown' }))).toBe('interrupted');
  });
});

