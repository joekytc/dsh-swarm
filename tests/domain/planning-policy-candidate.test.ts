import { expect, it } from 'vitest';
import { buildPlanningPolicyCandidate } from '../../src/domain/planning-policy-candidate.js';
import { validatePolicyCandidateForChecklist, type PlanningChecklist } from '../../src/domain/planning-checklist.js';

const checklist: PlanningChecklist = {
  requirementName: 'Customer search', targetBranch: 'feature/search',
  spec: { problem: 'Search customers', solution: 'Add search', user_stories: ['Find customers', 'Clear search'], impl_decisions: [], testing: 'Verify both interactions', out_of_scope: 'Backend changes' },
  manifest: { repo: { localPath: '/repo', dirtyFiles: [] }, files: [] },
  clarifications: [{ q: 'Scope?', a: 'Search and clear only' }], doubts: [], sources: [{ type: '其他', url: '', note: 'User request' }], prdCollection: [],
  tddPlan: { version: 1, mode: 'tdd', existingRunner: { runner: 'vitest', source: 'package.json#scripts.test', command: ['npm', 'test'], testPattern: ['tests/**/*.test.ts'], evidence: ['package.json#scripts.test'] } },
};

it('builds a deterministic unapproved policy proposal from the source checklist', () => {
  const policy = buildPlanningPolicyCandidate(checklist, 'baseline');
  expect(policy).toEqual(buildPlanningPolicyCandidate(checklist, 'baseline'));
  expect(validatePolicyCandidateForChecklist(policy, checklist, '/repo', 'baseline')).toEqual([]);
  expect(policy.targets.map(item => item.text)).toEqual(checklist.spec.user_stories);
  expect(policy.verificationRequirements).toHaveLength(2);
  expect(policy.runnerConstraintKinds).toEqual(['project-recommendation']);
  expect(policy.dependencyGrants).toEqual([]);
  expect(policy.exactFiles).toEqual([]);
  expect(policy.gaps).toEqual([]);
  expect(policy.featurePushRequired).toBe(false);
});

it('proposes documentation verification only for an explicit docs-only plan', () => {
  const docs: PlanningChecklist = { ...checklist, tddPlan: { version: 1, mode: 'tdd', docsOnly: true } };
  const policy = buildPlanningPolicyCandidate(docs, null);
  expect(policy.verificationRequirements.every(item => item.method === 'docs-only' && item.layer === 'documentation')).toBe(true);
  expect(validatePolicyCandidateForChecklist(policy, docs, '/repo', null)).toEqual([]);
});

it('rejects missing branch and unavailable test methods instead of granting exceptions', () => {
  expect(() => buildPlanningPolicyCandidate({ ...checklist, targetBranch: undefined }, null)).toThrow(/targetBranch/);
  expect(() => buildPlanningPolicyCandidate({ ...checklist, tddPlan: undefined }, null)).toThrow(/tddPlan/);
  expect(() => buildPlanningPolicyCandidate({ ...checklist, tddPlan: { version: 1, mode: 'unavailable', unavailable: { reason: 'Unavailable', evidence: ['README.md'] } } }, null)).toThrow(/tddPlan/);
});
