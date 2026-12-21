import { describe, expect, it } from 'vitest';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { evidenceApplicability, planExecutionArgv } from '../../src/domain/contract-policy.js';

describe('approved argv applicability', () => {
 it('scopes a test item to its approved files when argv omits a placeholder', () => {
  const f = contractFixture();
  const item = { ...f.item, argv: ['pnpm', 'test:run'], verificationType: 'test' as const,
    selection: { kind: 'files' as const, values: ['tests/a.test.ts'] } };
  const executed = planExecutionArgv(item, f.policy.body);
  expect(executed).toEqual(['pnpm', 'test:run', 'tests/a.test.ts']);
 });

 it('preserves an approved complete command without appending selected files', () => {
  const f = contractFixture();
  const argv = ['suite-launch', 'verify', '--scope', 'backend'];
  const runner = 'Internal verification (project)';
  const policyBody = { ...f.policy.body, runnerConstraints: [
    'runner=' + runner + '; source=Buildfile#verify; command=' + JSON.stringify(argv),
  ] };
  const item = { ...f.item, runner, argv, verificationType: 'test' as const };
  expect(planExecutionArgv(item, policyBody)).toEqual(argv);
 });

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
