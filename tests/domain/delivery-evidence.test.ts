import { describe, it, expect } from 'vitest';
import {
  hasAcceptableDeliveryEvidence, hasDeliveryEvidence, hasTddDeclaration, noCodeChangeEvidence,
  verifiedNoCodeChangeEvidence,
} from '../../src/domain/delivery-evidence.js';
import type { Handoff } from '../../src/domain/types.js';

const h = (metadata: Record<string, unknown>): Handoff => ({ summary: 's', metadata, completedAt: 1 });

describe('hasDeliveryEvidence (C1/C2 交付物证据判定)', () => {
  it('requires changed_files + (commit_hash | push)', () => {
    expect(hasDeliveryEvidence(h({ changed_files: ['a.ts'], commit_hash: 'abc', push: true }))).toBe(true);
    expect(hasDeliveryEvidence(h({ changed_files: ['a.ts'], commit_hash: 'abc' }))).toBe(true);
    expect(hasDeliveryEvidence(h({ changed_files: ['a.ts'], push: true }))).toBe(true);
    expect(hasDeliveryEvidence(h({ changed_files: 'README.md', commit_hash: 'abc' }))).toBe(true);
    expect(hasDeliveryEvidence(h({ changed_files: [] }))).toBe(false);
    expect(hasDeliveryEvidence(h({ changed_files: '' }))).toBe(false);
    expect(hasDeliveryEvidence(h({ changed_files: ['a.ts'] }))).toBe(false); // 无 commit/push
    expect(hasDeliveryEvidence(h({ commit_hash: 'abc', push: true }))).toBe(false); // 无 changed_files
    expect(hasDeliveryEvidence(h({}))).toBe(false);
    expect(hasDeliveryEvidence(undefined)).toBe(false);
  });
});

describe('no-code-change delivery evidence', () => {
  it('accepts a delivery that names the verified commit, the scenarios and the verification', () => {
    const bundle = {
      commit_hash: 'abc123',
      scenario_refs: ['S-1'],
      verification_refs: ['run:abc'],
    };

    expect(noCodeChangeEvidence(h({ no_code_change: bundle }))).toEqual({
      commitHash: 'abc123', scenarioRefs: ['S-1'], verificationRefs: ['run:abc'],
    });
    expect(hasAcceptableDeliveryEvidence(h({ no_code_change: bundle }))).toBe(true);
  });

  it('refuses a bare claim that nothing changed', () => {
    expect(noCodeChangeEvidence(h({ no_code_change: {} }))).toBeNull();
    expect(noCodeChangeEvidence(h({ no_code_change: { commit_hash: 'abc' } }))).toBeNull();
    expect(noCodeChangeEvidence(h({ no_code_change: { commit_hash: 'abc', scenario_refs: ['S-1'] } }))).toBeNull();
    expect(noCodeChangeEvidence(h({ no_code_change: { commit_hash: 'abc', verification_refs: ['run:abc'] } }))).toBeNull();
    expect(noCodeChangeEvidence(h({}))).toBeNull();
    expect(noCodeChangeEvidence(undefined)).toBeNull();
    expect(hasAcceptableDeliveryEvidence(h({ no_code_change: {} }))).toBe(false);
  });

  it('keeps the plain code-delivery rule intact', () => {
    expect(hasAcceptableDeliveryEvidence(h({ changed_files: ['a.ts'], commit_hash: 'abc' }))).toBe(true);
    expect(hasAcceptableDeliveryEvidence(h({ changed_files: [] }))).toBe(false);
  });

  it('verifies the bundle against the persisted facts before it counts as evidence', () => {
    const bundle = {
      commit_hash: 'abc123',
      scenario_refs: ['S-1'],
      verification_refs: ['run-abc'],
    };
    const facts = {
      headSha: 'abc123',
      approvedScenarioRefs: ['S-1', 'S-2'],
      verificationRunIds: ['run-abc', 'run-xyz'],
    };

    // The bundle holds up against the facts: it is evidence.
    expect(verifiedNoCodeChangeEvidence(h({ no_code_change: bundle }), facts)).not.toBeNull();
    // The commit is not the current head: the bundle is a claim, not evidence.
    expect(verifiedNoCodeChangeEvidence(h({ no_code_change: bundle }),
      { ...facts, headSha: 'other' })).toBeNull();
    // The scenario is not approved for this chain.
    expect(verifiedNoCodeChangeEvidence(h({ no_code_change: bundle }),
      { ...facts, approvedScenarioRefs: ['S-2'] })).toBeNull();
    // The verification is not a persisted run of this chain.
    expect(verifiedNoCodeChangeEvidence(h({ no_code_change: bundle }),
      { ...facts, verificationRunIds: ['run-xyz'] })).toBeNull();
    // The head could not be read: nothing is verified.
    expect(verifiedNoCodeChangeEvidence(h({ no_code_change: bundle }),
      { ...facts, headSha: null })).toBeNull();
  });
});

describe('hasTddDeclaration (D complete 的 TDD 声明)', () => {
  it('要求 tdd 存在且 test_files 非空 或 skipped.reason 非空', () => {
    expect(hasTddDeclaration(h({ tdd: { test_files: ['a.test.ts'], test_first: true } }))).toBe(true);
    expect(hasTddDeclaration(h({ tdd: { skipped: { reason: 'doc-only' } } }))).toBe(true);
    expect(hasTddDeclaration(h({ tdd: { test_files: [], test_first: true } }))).toBe(false);
    expect(hasTddDeclaration(h({ tdd: { skipped: {} } }))).toBe(false);
    expect(hasTddDeclaration(h({}))).toBe(false);
    expect(hasTddDeclaration(undefined)).toBe(false);
  });

  it('边界：tdd 非对象 / 纯空白 skipped.reason / skipped 与 test_files 并存（XOR 非法）→ false', () => {
    expect(hasTddDeclaration(h({ tdd: 'x' }))).toBe(false);
    expect(hasTddDeclaration(h({ tdd: 123 }))).toBe(false);
    expect(hasTddDeclaration(h({ tdd: { skipped: { reason: '   ' } } }))).toBe(false);
    expect(hasTddDeclaration(h({ tdd: { skipped: { reason: 'doc-only' }, test_files: ['a.test.ts'] } }))).toBe(false);
  });
});
