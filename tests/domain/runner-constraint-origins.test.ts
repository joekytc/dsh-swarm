import { describe, expect, it } from 'vitest';
import { validatePolicy } from '../../src/domain/contract-policy.js';
import { validatePolicyCandidateForChecklist, type PlanningChecklist } from '../../src/domain/planning-checklist.js';

const marker = 'runner=vitest; source=package.json#scripts.test; command=["npm","test"]';
const checklist = {
  spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
  manifest: { repo: { localPath: '/repo', dirtyFiles: [] }, files: [] },
  clarifications: [], doubts: [], sources: [], prdCollection: [], targetBranch: 'feature',
  tddPlan: { version: 1, mode: 'tdd', existingRunner: {
    runner: 'vitest', command: ['npm', 'test'], source: 'package.json#scripts.test',
    testPattern: ['tests/**/*.test.ts'], evidence: ['package.json#scripts.test'],
  } },
} as unknown as PlanningChecklist;
const policy = {
  repo: { repoDir: '/repo', commonGitDir: null, baselineSha: null, targetBranch: 'feature' },
  targets: [{ id: 'u', text: 'u', mandatory: true }], runnerConstraints: [marker, 'Do not use network'],
  dependencyGrants: [], environmentEffects: [],
  verificationRequirements: [{ targetId: 'u', layer: 'unit', method: 'automated', gapId: null }],
  exactFiles: [], gaps: [], featurePushRequired: false,
};

describe('runner constraint classification', () => {
  it('keeps historical policies readable and accepts aligned classifications', () => {
    expect(validatePolicy(policy).ok).toBe(true);
    const candidate = { ...policy, runnerConstraintKinds: ['project-recommendation', 'user-requirement'] };
    expect(validatePolicy(candidate).ok).toBe(true);
    expect(validatePolicyCandidateForChecklist(candidate, checklist, '/repo')).toEqual([]);
  });
  it('rejects missing or unsupported classifications', () => {
    expect(validatePolicy({ ...policy, runnerConstraintKinds: ['project-recommendation'] }).ok).toBe(false);
    expect(validatePolicy({ ...policy, runnerConstraintKinds: ['project-recommendation', 'other'] }).ok).toBe(false);
  });
  it('does not let an unrelated constraint masquerade as a project recommendation', () => {
    const candidate = { ...policy, runnerConstraintKinds: ['project-recommendation', 'project-recommendation'] };
    expect(validatePolicyCandidateForChecklist(candidate, checklist, '/repo').join(' ')).toContain('project recommendation');
  });
  it('does not label a newly approved bootstrap runner as a project recommendation', () => {
    const bootstrap = {
      ...checklist,
      tddPlan: { version: 1, mode: 'tdd', plan: {
        runner: 'vitest', command: ['npm', 'test'], source: 'package.json#scripts.test',
        devDependencies: {}, writeFiles: [], testFiles: ['tests/a.test.ts'], implementationFiles: [], installCommand: [],
      } },
    } as unknown as PlanningChecklist;
    const candidate = { ...policy, runnerConstraintKinds: ['project-recommendation', 'user-requirement'] };
    expect(validatePolicyCandidateForChecklist(candidate, bootstrap, '/repo').join(' ')).toContain('project recommendation');
  });
});
