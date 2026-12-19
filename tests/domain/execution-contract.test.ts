import { afterEach, describe, expect, it } from 'vitest';
import { canonicalDigest } from '../../src/domain/execution-contract.js';

describe('canonicalDigest', () => {
  it('sorts object keys recursively', () => {
    expect(canonicalDigest({ b: { y: 2, x: 1 }, a: 0 })).toBe(canonicalDigest({ a: 0, b: { x: 1, y: 2 } }));
    expect(canonicalDigest(null)).toMatch(/^[a-f0-9]{64}$/);
  });
  it('preserves array order', () => {
    expect(canonicalDigest(['run', 'test'])).not.toBe(canonicalDigest(['test', 'run']));
  });
  it('rejects non JSON values and cycles', () => {
    const cycle: unknown[] = []; cycle.push(cycle);
    const sparse = Array(1);
    for (const value of [undefined, { a: undefined }, [undefined], NaN, Infinity, 1n, () => 1, Symbol('x'), new Date(), cycle, sparse]) {
      expect(() => canonicalDigest(value)).toThrow();
    }
  });
});

import { validatePolicy } from '../../src/domain/contract-policy.js';

describe('validatePolicy', () => {
  it('rejects absent policy data', () => {
    expect(validatePolicy(null)).toMatchObject({ ok: false, code: 'invalid-policy', paths: ['$'] });
  });
});

import { contractFixture as createFixture } from '../helpers/contract-fixtures.js';
const fixtures: ReturnType<typeof createFixture>[] = [];
function contractFixture() { const fixture = createFixture(); fixtures.push(fixture); return fixture; }
afterEach(async () => { for (const fixture of fixtures.splice(0)) await fixture.dispose(); });
it('validates policy structure and explicit boundary mappings', () => {
  const f = contractFixture();
  try {
    const b = f.policy.body;
    expect(validatePolicy(b)).toEqual({ ok: true, value: b });
    expect(validatePolicy({ ...b, repo: { ...b.repo, extra: true } })).toMatchObject({
      ok: false, code: 'invalid-policy', paths: ['repo.extra'],
    });
    const missingRepo: Record<string, unknown> = { ...b };
    delete missingRepo.repo;
    expect(validatePolicy(missingRepo)).toMatchObject({
      ok: false, code: 'invalid-policy', paths: ['repo'],
    });
    for (const bad of [
      { ...b, extra: true }, { ...b, targets: [] },
      { ...b, targets: [b.targets[0], b.targets[0]] },
      { ...b, exactFiles: ['../outside'] }, { ...b, exactFiles: ['/absolute'] },
      { ...b, verificationRequirements: [] },
      { ...b, verificationRequirements: [{ targetId: 'missing', layer: 'unit', method: 'automated', gapId: null }] },
      { ...b, verificationRequirements: [{ targetId: 'target-a', layer: 'unit', method: 'approved-gap', gapId: 'missing' }] },
      { ...b, dependencyGrants: [{ name: 'pkg', requestedRange: '*', scope: 'global', installDir: '.' }] },
      { ...b, dependencyGrants: [{ name: 'pkg', requestedRange: '*', scope: 'project-dev', installDir: '../outside' }] },
      { ...b, repo: { ...b.repo, extra: true } },
    ]) expect(validatePolicy(bad).ok).toBe(false);
    expect(validatePolicy({ ...b, dependencyGrants: [{ name: 'pkg', requestedRange: '^1', scope: 'project-dev', installDir: '.' }] }).ok).toBe(true);
  } finally { /* Cleanup is centralized in afterEach. */ }
});

import { validatePlan, validateProposedPlan } from '../../src/domain/contract-policy.js';
it('keeps historical plans readable but rejects empty test discovery at proposal time', () => {
 const f = contractFixture();
 const plan = { ...f.plan.body, items: [{ ...f.item, id: 'check', obligationIds: ['check'], verificationType: 'test', selection: { kind: 'discovery', values: [] } }, f.item] };
 expect(validatePlan(plan, f.policy).ok).toBe(true);
 expect(validateProposedPlan(plan, f.policy)).toMatchObject({ ok: false, paths: ['items[0].selection'] });
 expect(validateProposedPlan({ ...plan, items: [{ ...plan.items[0], verificationType: 'command', argv: ['git', 'status'] }, f.item] }, f.policy).ok).toBe(true);
 const body = { ...f.policy.body, exactFiles: [] };
 const policy = { ...f.policy, body, ref: { ...f.policy.ref, digest: canonicalDigest(body) } };
 const noAnchor = { ...plan, policyRef: policy.ref, items: [{ ...plan.items[0], verificationType: 'command', argv: ['git', 'status'], sourceRefs: ['spec:card'] }] };
 expect(validateProposedPlan(noAnchor, policy)).toMatchObject({ ok: false, paths: ['items[0].sourceRefs'] });
});
it.each(['other-repo', 'docs-files', 'docs-source', 'bare-runner'] as const)('binds command discovery to local snapshot inputs: %s', scenario => {
 const fixture = contractFixture();
 const body = { ...fixture.policy.body, additionalRepos: [{ ...fixture.policy.body.repo, repoDir: '/secondary' }],
   exactFiles: scenario === 'other-repo' ? fixture.policy.body.exactFiles : [],
   verificationRequirements: [...fixture.policy.body.verificationRequirements,
     ...(scenario.startsWith('docs') ? [{ ...fixture.policy.body.verificationRequirements[0]!, method: 'docs-only' as const }] : [])] };
 const policy = { ...fixture.policy, body, ref: { ...fixture.policy.ref, digest: canonicalDigest(body) } };
 const command = { ...fixture.item, id: 'check', obligationIds: ['check'], verificationType: 'command',
   repoIndex: scenario === 'other-repo' ? 1 : 0, sourceRefs: ['spec:card'], runner: 'vitest',
   argv: scenario === 'bare-runner' ? ['vitest'] : ['bash', '-lc', 'git rev-parse HEAD'],
   selection: { kind: 'discovery', values: [] } };
 const sibling = scenario.startsWith('docs')
   ? { ...fixture.item, method: 'docs-only', runner: null, argv: [],
       sourceRefs: scenario === 'docs-source' ? ['docs/source.md#section'] : ['spec:story'] }
   : fixture.item;
 const plan = { ...fixture.plan.body, policyRef: policy.ref, items: [command, sibling] };
 expect(validatePlan(plan, policy)).toMatchObject({ ok: true });
 const result = validateProposedPlan(plan, policy);
 if (scenario === 'docs-source') expect(result).toMatchObject({ ok: true });
 else expect(result).toMatchObject({ ok: false, paths: [scenario === 'bare-runner' ? 'items[0].selection' : 'items[0].sourceRefs'] });
});
it('identifies the unapproved target within the plan item', () => {
 const f = contractFixture();
 const bad = { ...f.plan.body, items: [{ ...f.item, targetIds: ['v13-1-1'] }] };
 expect(validatePlan(f.plan.body, f.policy).ok).toBe(true);
 expect(validatePlan(bad, f.policy)).toMatchObject({
  ok: false, paths: ['items[0].targetIds[0]'],
  nextAction: expect.stringContaining('target-a'),
 });
});
it('identifies the particular runner constraint and item selection that need correction', () => {
 const f = contractFixture();
 expect(validatePlan({ ...f.plan.body, constraintEvidence: [
  { constraintIndex: 99, sourceRefs: ['source'], explanation: 'runner' },
 ] }, f.policy)).toMatchObject({ ok: false, paths: ['constraintEvidence[0].constraintIndex'] });
 expect(validatePlan({ ...f.plan.body, items: [
  { ...f.item, selection: { kind: 'files', values: [] } },
 ] }, f.policy)).toMatchObject({ ok: false, paths: ['items[0].selection'] });
});
it('accepts an explicit V2 automated verification type without inferring it from the runner', () => {
 const f = contractFixture();
 const item = { ...f.item, verificationType: 'command' };
 expect(validatePlan({ ...f.plan.body, items: [item] }, f.policy)).toMatchObject({ ok: true });
 expect(validatePlan({ ...f.plan.body, items: [{ ...item, verificationType: 'unknown' }] }, f.policy)).toMatchObject({ ok: false });
 expect(validatePlan({ ...f.plan.body, items: [{ ...item, method: 'docs-only' }] }, f.policy)).toMatchObject({ ok: false });
});
it.each(['method', 'layer', 'gapId'] as const)('locates a mismatched verification %s for an approved target', field => {
 const f = contractFixture();
 const value = field === 'method' ? 'docs-only' : field === 'layer' ? 'integration' : 'unapproved-gap';
 const bad = { ...f.plan.body, items: [{ ...f.item, [field]: value }] };
 expect(validatePlan(bad, f.policy)).toMatchObject({ ok: false, paths: [`items[0].${field}`] });
});
it('binds plans to policy and enforces explicit limits', () => {
 const f = contractFixture();
 try {
  const b = f.plan.body;
  expect(validatePlan(b, f.policy)).toEqual({ ok: true, value: b });
  for (const bad of [
   { ...b, extra: true }, { ...b, items: [] },
   { ...b, policyRef: { ...b.policyRef, revision: 9 } },
   { ...b, items: [{ ...f.item, cwd: '../escape' }] },
   { ...b, items: [{ ...f.item, layer: 'integration' }] },
   { ...b, items: [{ ...f.item, method: 'docs-only' }] },
   { ...b, items: [{ ...f.item, selection: { kind: 'files', values: ['tests/other.ts'] } }] },
   { ...b, dependencies: [{ grant: { name: 'unapproved', requestedRange: '*', scope: 'project-dev', installDir: '.' }, observedVersion: null }] },
   { ...b, bootstrap: [{ argv: ['prepare'], writes: ['../escape'] }] },
   { ...b, items: [{ ...f.item, argv: ['test', '--files={testFiles}'] }] },
  ]) expect(validatePlan(bad, f.policy).ok).toBe(false);
  const policy = { ...f.policy, body: { ...f.policy.body, runnerConstraints: ['Use existing runner'] } };
  expect(validatePlan(b, policy)).toMatchObject({ ok: false, kind: 'needs-evidence' });
  expect(validatePlan({ ...b, constraintEvidence: [{ constraintIndex: 0, sourceRefs: ['analysis'], explanation: 'Uses the approved script' }] }, policy).ok).toBe(true);
 } finally { /* Cleanup is centralized in afterEach. */ }
});

import { resolveContract, evidenceApplicability } from '../../src/domain/contract-policy.js';
it('resolves exact versions and classifies input reuse', () => {
 const f = contractFixture();
 const current = { chainId: f.chainId, policy: f.policy, plan: f.plan };
 expect(resolveContract(f.index, f.chainId)).toEqual({ ok: true, value: current });
 expect(resolveContract(f.index, 'missing').ok).toBe(false);
 expect(evidenceApplicability(f.run, current, f.code)).toBe('applicable');
 expect(evidenceApplicability(f.run, current, { ...f.code, headSha: 'new-head' })).toBe('applicable');
 expect(evidenceApplicability({ ...f.run, after: { ...f.code, inputDigest: 'changed' } }, current, f.code)).toBe('stale');
 expect(evidenceApplicability(f.run, current, { ...f.code, inputCoverage: 'partial' })).toBe('needs-analysis');
 expect(evidenceApplicability(f.run, current, { ...f.code, inputDigest: 'changed' })).toBe('needs-analysis');
 f.index.active.set(f.chainId, { policyRef: { ...f.policy.ref, revision: 9 }, planRef: f.plan.ref });
 expect(resolveContract(f.index, f.chainId).ok).toBe(false);
});

it('rejects unapproved resolution and changed execution bindings', () => {
 const f = contractFixture();
 const current = { chainId: f.chainId, policy: f.policy, plan: f.plan };
 expect(evidenceApplicability({ ...f.run, argv: ['different'] }, current, f.code)).toBe('stale');
 expect(evidenceApplicability({ ...f.run, cwd: '/outside' }, current, f.code)).toBe('stale');
 f.index.consumedApprovals.clear();
 expect(resolveContract(f.index, f.chainId)).toMatchObject({ ok: false, kind: 'needs-evidence' });
 const receipt = f.index.approvals.get('approval-a')!;
 f.index.consumedApprovals.set('approval-a', canonicalDigest(receipt));
 f.index.approvals.set('approval-a', { ...receipt, candidateDigest: 'wrong' });
 expect(resolveContract(f.index, f.chainId).ok).toBe(false);
});

it('rejects array methods in policy and plan', () => {
 const f = contractFixture();
 expect(validatePolicy({ ...f.policy.body, verificationRequirements: [{ ...f.policy.body.verificationRequirements[0], method: ['approved-gap'] }] }).ok).toBe(false);
 expect(validatePlan({ ...f.plan.body, items: [{ ...f.item, method: ['automated'] }] }, f.policy).ok).toBe(false);
});
it('resolves approved composite revisions only through persisted output bindings', () => {
 const f = contractFixture();
 const candidateRef = { id: 'candidate-a', revision: 1, digest: canonicalDigest({ policy: f.policy.ref, plan: f.plan.ref }) };
 const receipt = { ...f.index.approvals.get('approval-a')!, id: 'revision-approval', candidateDigest: candidateRef.digest, context: { kind: 'amendment' as const, chainId: f.chainId, taskId: 'task-a', policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: f.code.inputDigest } };
 f.index.approvals.clear(); f.index.approvals.set(receipt.id, receipt);
 f.index.consumedApprovals.clear(); f.index.consumedApprovals.set(receipt.id, canonicalDigest(receipt));
 const bindings = new Map([['revision-a', { chainId: f.chainId, candidateRef, approvalId: receipt.id, newPolicyRef: f.policy.ref, newPlanRef: f.plan.ref }]]);
 const index = { ...f.index, revisionApprovals: bindings };
 expect(resolveContract(index, f.chainId).ok).toBe(true);
 bindings.clear(); expect(resolveContract(index, f.chainId).ok).toBe(false);
 bindings.set('revision-a', { chainId: f.chainId, candidateRef: { ...candidateRef, digest: 'wrong' }, approvalId: receipt.id, newPolicyRef: f.policy.ref, newPlanRef: f.plan.ref });
 expect(resolveContract(index, f.chainId).ok).toBe(false);
 bindings.set('revision-a', { chainId: f.chainId, candidateRef, approvalId: receipt.id, newPolicyRef: { ...f.policy.ref, revision: 9 }, newPlanRef: f.plan.ref });
 expect(resolveContract(index, f.chainId).ok).toBe(false);
});

it('resolves composite revisions that change policy and plan', () => {
 const f = contractFixture();
 const body = { ...f.policy.body, environmentEffects: ['approved local artifact'] };
 const policy = { ...f.policy, body, ref: { ...f.policy.ref, revision: 2, digest: canonicalDigest(body) } };
 const planBody = { ...f.plan.body, policyRef: policy.ref };
 const plan = { ...f.plan, body: planBody, ref: { ...f.plan.ref, revision: 2, digest: canonicalDigest(planBody) } };
 const candidateRef = { id: 'candidate-new', revision: 1, digest: canonicalDigest({ policy, plan }) };
 const receipt = { ...f.index.approvals.get('approval-a')!, id: 'amendment-new', candidateDigest: candidateRef.digest, context: { kind: 'amendment' as const, chainId: f.chainId, taskId: 'task-a', policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: f.code.inputDigest } };
 f.index.policies.set(policy.ref.id, policy); f.index.plans.set(plan.ref.id, plan);
 f.index.active.set(f.chainId, { policyRef: policy.ref, planRef: plan.ref });
 f.index.approvals.set(receipt.id, receipt); f.index.consumedApprovals.set(receipt.id, canonicalDigest(receipt));
 f.index.revisionApprovals.set('revision-new', { chainId: f.chainId, candidateRef, approvalId: receipt.id, newPolicyRef: policy.ref, newPlanRef: plan.ref });
 expect(resolveContract(f.index, f.chainId)).toEqual({ ok: true, value: { chainId: f.chainId, policy, plan } });
});

it('bundles shared contract functions for browsers', async () => {
 const { build } = await import('esbuild');
 const result = await build({ stdin: { contents: "import { canonicalDigest } from './src/domain/execution-contract.ts'; import { resolveContract, evidenceApplicability } from './src/domain/contract-policy.ts'; console.log(canonicalDigest, resolveContract, evidenceApplicability);", resolveDir: process.cwd(), loader: 'ts' }, bundle: true, platform: 'browser', write: false, logLevel: 'silent' });
 expect(result.outputFiles.length).toBeGreaterThan(0);
});
it('matches SHA256 oracle for canonical UTF8 JSON', async () => {
 const { createHash } = await import('node:crypto');
 for (const value of [null, '中文😀', { a: 'é', b: [true, 1, null] }]) {
  expect(canonicalDigest(value)).toBe(createHash('sha256').update(JSON.stringify(value)).digest('hex'));
 }
});
