import { describe, expect, it } from 'vitest';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { codeStateInputDigest } from '../../src/domain/code-state.js';
import { codeStateInputDigest as serviceDigest } from '../../src/services/contract-execution.js';
import { contractFixture } from '../helpers/contract-fixtures.js';

describe('codeStateInputDigest', () => {
  it('matches the historical formula field by field', () => {
    const fixture = contractFixture();
    const core = fixture.code;
    const historical = canonicalDigest({
      repo: core.repo, worktreeDir: core.worktreeDir, branch: core.branch,
      inputs: core.inputs, inputCoverage: core.inputCoverage,
    });
    expect(codeStateInputDigest(core)).toBe(historical);
    expect(serviceDigest(core)).toBe(historical);
  });

  it('changes when any bound code-state fact changes', () => {
    const fixture = contractFixture();
    const base = codeStateInputDigest(fixture.code);
    expect(codeStateInputDigest({ ...fixture.code, branch: 'feature/other' })).not.toBe(base);
    expect(codeStateInputDigest({ ...fixture.code, inputCoverage: 'partial' })).not.toBe(base);
    expect(codeStateInputDigest({ ...fixture.code, worktreeDir: '/different' })).not.toBe(base);
  });
});
