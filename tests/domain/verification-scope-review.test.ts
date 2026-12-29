import { describe, expect, it } from 'vitest';
import { canonicalDigest, type PolicyBody } from '../../src/domain/execution-contract.js';
import { planExecutionArgv, validatePlan, validateProposedPlan } from '../../src/domain/contract-policy.js';
import { contractFixture } from '../helpers/contract-fixtures.js';

describe('approved verification scope review', () => {
  it('binds the exact file scope while retaining source inputs', async () => {
    const fixture = contractFixture();
    try {
      const body: PolicyBody = { ...fixture.policy.body, verificationRequirements: [{
        ...fixture.policy.body.verificationRequirements[0]!,
        scope: { kind: 'files', repoIndex: 0, cwd: '.', files: ['tests/a.test.ts'] },
      }] };
      const policy = { ...fixture.policy, body, ref: { ...fixture.policy.ref, digest: canonicalDigest(body) } };
      const item = { ...fixture.item, runner: 'vitest', verificationType: 'test' as const,
        argv: ['vitest', 'run', 'tests/a.test.ts'],
        selection: { kind: 'files' as const, values: ['tests/a.test.ts', 'src/input.ts'] } };
      const plan = { ...fixture.plan.body, policyRef: policy.ref, items: [item] };
      expect(validateProposedPlan(plan, policy)).toMatchObject({ ok: true });
      expect(planExecutionArgv(item, body)).toEqual(item.argv);
      const widened = { ...plan, items: [{ ...item, argv: ['vitest', 'run'] }] };
      expect(validatePlan(widened, policy)).toMatchObject({ ok: false, code: 'verification-scope-mismatch' });
      expect(validateProposedPlan(widened, policy)).toMatchObject({ ok: false, code: 'verification-scope-mismatch' });
    } finally { await fixture.dispose(); }
  });

  it('keeps a user-approved full gate and a Go package check separate', async () => {
    const fixture = contractFixture();
    try {
      const broad = ['go', 'test', '-json', './...'];
      const scoped = ['go', 'test', '-json', './internal/refund'];
      const verification = fixture.policy.body.verificationRequirements[0]!;
      const body: PolicyBody = { ...fixture.policy.body, exactFiles: [],
        additionalRepos: [{ ...fixture.policy.body.repo, repoDir: '/audit/another' }],
        runnerConstraints: ['runner=go; source=go.mod; command=' + JSON.stringify(broad)],
        runnerConstraintKinds: ['user-requirement'], verificationRequirements: [
          { ...verification, scope: { kind: 'go-packages', packages: ['./internal/refund'], repoIndex: 0, cwd: '.' } },
          { ...verification, scope: { kind: 'repository', constraintIndex: 0, repoIndex: 0, cwd: '.' } },
        ] };
      const policy = { ...fixture.policy, body, ref: { ...fixture.policy.ref, digest: canonicalDigest(body) } };
      const item = { ...fixture.item, runner: 'go', verificationType: 'test' as const, argv: scoped,
        selection: { kind: 'files' as const, values: ['go.mod'] } };
      const full = { ...item, id: 'required-full', obligationIds: ['full-budget'], argv: broad };
      const plan = { ...fixture.plan.body, policyRef: policy.ref, items: [item, full],
        constraintEvidence: [{ constraintIndex: 0, sourceRefs: ['go.mod'], explanation: 'User-approved full gate' }] };
      expect(validateProposedPlan(plan, policy)).toMatchObject({ ok: true });
      expect(planExecutionArgv(item, body)).toEqual(scoped);
      expect(validateProposedPlan({ ...plan, items: [item] }, policy)).toMatchObject({ ok: false, code: 'verification-scope-mismatch' });
      expect(validateProposedPlan({ ...plan, items: [item, { ...full, repoIndex: 1 }] }, policy))
        .toMatchObject({ ok: false, code: 'verification-scope-mismatch' });
      expect(validateProposedPlan({ ...plan, items: [item, { ...full, obligationIds: item.obligationIds }] }, policy))
        .toMatchObject({ ok: false, code: 'verification-scope-mismatch' });
      expect(validateProposedPlan({ ...plan, items: [item, { ...full, verificationType: 'command' }] }, policy))
        .toMatchObject({ ok: false, code: 'verification-scope-mismatch' });
      expect(validateProposedPlan({ ...plan, items: [item, full, { ...full, id: 'unapproved-extra', argv: ['go', 'test', './...'] }] }, policy))
        .toMatchObject({ ok: false, code: 'verification-scope-mismatch' });
    } finally { await fixture.dispose(); }
  });
});
