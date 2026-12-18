import { describe, expect, it } from 'vitest';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { evidenceApplicability, planExecutionArgv } from '../../src/domain/contract-policy.js';

describe('approved argv applicability', () => {
 it('accepts the executed launcher form of the approved argv', () => {
  const f = contractFixture();
  const current = { chainId: f.chainId, policy: f.policy, plan: f.plan };
  const executed = planExecutionArgv(f.item, f.policy.body);
  expect(executed).toEqual(['npm', 'test', '--', 'tests/a.test.ts']);
  expect(evidenceApplicability({ ...f.run, argv: executed }, current, f.code)).toBe('applicable');
 });

 it('accepts the declared token form recorded before the launcher form existed', () => {
  const f = contractFixture();
  const current = { chainId: f.chainId, policy: f.policy, plan: f.plan };
  expect(evidenceApplicability(f.run, current, f.code)).toBe('applicable');
 });

 it('keeps an unrelated argv stale', () => {
  const f = contractFixture();
  const current = { chainId: f.chainId, policy: f.policy, plan: f.plan };
  expect(evidenceApplicability({ ...f.run, argv: ['different'] }, current, f.code)).toBe('stale');
  expect(evidenceApplicability({ ...f.run, argv: ['npm', 'test', '--', 'other.test.ts'] }, current, f.code)).toBe('stale');
 });
});
