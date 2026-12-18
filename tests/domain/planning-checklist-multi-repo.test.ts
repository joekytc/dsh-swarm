import { describe, expect, it } from 'vitest';
import { validatePlanningChecklist, validatePolicyCandidateForChecklist, type PlanningChecklist } from '../../src/domain/planning-checklist.js';
import { buildPlanningPolicyCandidate } from '../../src/domain/planning-policy-candidate.js';
import { validatePolicy } from '../../src/domain/contract-policy.js';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const repo = (path: string, role: 'primary' | 'additional', sha: string, target: string) => ({
  path, role, baseBranch: 'master', baselineSha: sha, targetBranch: target, mergeTarget: null,
});
const base = (repos: ReturnType<typeof repo>[], paths = repos.map(item => item.path)): PlanningChecklist => ({
  spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
  manifest: { repo: { localPath: repos[0]!.path, dirtyFiles: [] }, files: [] },
  targetRepoPaths: paths,
  targetRepos: repos,
  clarifications: [{ q: 'Scope?', a: 'Both repositories are approved' }], doubts: [],
  sources: [{ type: '其他', url: '', note: 'User request' }], prdCollection: [],
  tddPlan: { version: 1, mode: 'tdd', docsOnly: true },
});

describe('planning multi-repo authorization truth', () => {
  it('accepts ordered primary/additional repositories', () => {
    expect(validatePlanningChecklist(base([repo('/repo-a', 'primary', SHA_A, 'feat/a'), repo('/repo-b', 'additional', SHA_B, 'feat/b')]))).toEqual([]);
  });
  it('rejects an empty explicit targetRepos list', () => {
    const c = base([repo('/repo-a', 'primary', SHA_A, 'feat/a')]);
    expect(validatePlanningChecklist({ ...c, targetRepos: [], targetRepoPaths: [] }).join(' ')).toContain('target-repos-missing');
  });
  it('rejects duplicate repository paths', () => {
    expect(validatePlanningChecklist(base([repo('/repo-a', 'primary', SHA_A, 'feat/a'), repo('/repo-a', 'additional', SHA_A, 'feat/a')])).join(' ')).toContain('target-repos-duplicate');
  });
  it('rejects a non-primary first entry and duplicated primary roles', () => {
    const c = base([repo('/repo-a', 'additional', SHA_A, 'feat/a'), repo('/repo-b', 'primary', SHA_B, 'feat/b')]);
    expect(validatePlanningChecklist(c).join(' ')).toContain('target-repos-primary-first');
    const dup = base([repo('/repo-a', 'primary', SHA_A, 'feat/a'), repo('/repo-b', 'primary', SHA_B, 'feat/b')]);
    expect(validatePlanningChecklist(dup).join(' ')).toContain('target-repos-primary-first');
  });
  it('rejects targetRepoPaths drift from targetRepos order', () => {
    const c = base([repo('/repo-a', 'primary', SHA_A, 'feat/a'), repo('/repo-b', 'additional', SHA_B, 'feat/b')], ['/repo-b', '/repo-a']);
    expect(validatePlanningChecklist(c).join(' ')).toContain('target-repos-order');
  });

  it('derives policy.repo and additionalRepos in checklist order', () => {
    const c = base([repo('/repo-a', 'primary', SHA_A, 'feat/a'), repo('/repo-b', 'additional', SHA_B, 'feat/b')]);
    const policy = buildPlanningPolicyCandidate(c, SHA_A, [SHA_B]);
    expect(policy.repo.repoDir).toBe('/repo-a');
    expect(policy.additionalRepos?.map(item => item.repoDir)).toEqual(['/repo-b']);
    expect(policy.additionalRepos?.[0]).toMatchObject({ baselineSha: SHA_B, targetBranch: 'feat/b' });
    expect(validatePolicyCandidateForChecklist(policy, c, '/repo-a', SHA_A, [SHA_B])).toEqual([]);
  });
  it('rejects omitted, extra and reordered policy additional repositories', () => {
    const c = base([repo('/repo-a', 'primary', SHA_A, 'feat/a'), repo('/repo-b', 'additional', SHA_B, 'feat/b')]);
    const good = buildPlanningPolicyCandidate(c, SHA_A, [SHA_B]);
    expect(validatePolicyCandidateForChecklist({ ...good, additionalRepos: [] }, c, '/repo-a', SHA_A, [SHA_B]).join(' ')).toContain('policy-additional-mismatch');
    expect(validatePolicyCandidateForChecklist({ ...good, additionalRepos: [{ ...good.repo, repoDir: '/repo-c' }] }, c, '/repo-a', SHA_A, [SHA_B]).join(' ')).toContain('policy-additional-mismatch');
    const three = base([
      repo('/repo-a', 'primary', SHA_A, 'feat/a'),
      repo('/repo-b', 'additional', SHA_B, 'feat/b'),
      repo('/repo-c', 'additional', SHA_C, 'feat/c'),
    ]);
    const good3 = buildPlanningPolicyCandidate(three, SHA_A, [SHA_B, SHA_C]);
    const reordered = { ...good3, additionalRepos: [good3.additionalRepos![1]!, good3.additionalRepos![0]!] };
    expect(validatePolicyCandidateForChecklist(reordered, three, '/repo-a', SHA_A, [SHA_B, SHA_C]).join(' ')).toContain('policy-additional-mismatch');
  });
  it('rejects per-repository branch and baseline drift, then accepts the corrected candidate', () => {
    const c = base([repo('/repo-a', 'primary', SHA_A, 'feat/a'), repo('/repo-b', 'additional', SHA_B, 'feat/b')]);
    const good = buildPlanningPolicyCandidate(c, SHA_A, [SHA_B]);
    const drifted = { ...good, additionalRepos: [{ ...good.additionalRepos![0]!, targetBranch: 'feat/wrong', baselineSha: SHA_A }] };
    const errors = validatePolicyCandidateForChecklist(drifted, c, '/repo-a', SHA_A, [SHA_B]);
    expect(errors.join(' ')).toContain('policy-additional-mismatch');
    expect(validatePolicyCandidateForChecklist(good, c, '/repo-a', SHA_A, [SHA_B])).toEqual([]);
  });
  it('rejects a duplicate additional repo and a primary repo repeated as additional in validatePolicy', () => {
    const c = base([repo('/repo-a', 'primary', SHA_A, 'feat/a'), repo('/repo-b', 'additional', SHA_B, 'feat/b')]);
    const good = buildPlanningPolicyCandidate(c, SHA_A, [SHA_B]);
    expect(validatePolicy({ ...good, additionalRepos: [good.additionalRepos![0]!, good.additionalRepos![0]!] }).ok).toBe(false);
    expect(validatePolicy({ ...good, additionalRepos: [good.repo] }).ok).toBe(false);
    const replayed = JSON.parse(JSON.stringify({ ...good, additionalRepos: [good.additionalRepos![0], good.additionalRepos![0]] }));
    expect(validatePolicy(replayed)).toMatchObject({ ok: false, code: 'invalid-policy', paths: ['additionalRepos[1].repoDir'] });
    replayed.additionalRepos.pop();
    expect(validatePolicy(replayed).ok).toBe(true);
  });
  it('rejects malformed target lists as validation errors, not exceptions', () => {
    const c = base([repo('/repo-a', 'primary', SHA_A, 'feat/a')]);
    for (const targetRepos of [null, {}, [null]]) {
      expect(validatePlanningChecklist({ ...c, targetRepos }).join(' ')).toContain('targetRepos');
    }
  });
  it('never approves paths-only multi-repo drafts or a mismatched legacy primary', () => {
    const c = { ...base([repo('/repo-a', 'primary', SHA_A, 'feat/a')]), targetRepos: undefined, targetBranch: 'feat/a' };
    const policy = buildPlanningPolicyCandidate(c, SHA_A);
    for (const targetRepoPaths of [['/repo-a', '/repo-b'], ['/repo-b']]) {
      expect(validatePolicyCandidateForChecklist(policy, { ...c, targetRepoPaths }, '/repo-a').join(' ')).toContain('targetRepoPaths');
    }
  });
  it('does not let omitted branch fields replace an approved deliver-only binding', () => {
    const c = base([repo('/repo-a', 'primary', SHA_A, 'feat/a'), repo('/repo-b', 'additional', SHA_B, 'feat/b')]);
    const good = buildPlanningPolicyCandidate(c, SHA_A, [SHA_B]);
    const { baseBranch, mergeTarget, ...other } = good.additionalRepos![0]!;
    const errors = validatePolicyCandidateForChecklist({ ...good, additionalRepos: [other] }, c, '/repo-a');
    expect(errors.join(' ')).toContain('additionalRepos[0].baseBranch');
    expect(errors.join(' ')).toContain('additionalRepos[0].mergeTarget');
  });
  it('requires exact additional execution settings and refuses invented Git directories', () => {
    const c = base([repo('/repo-a', 'primary', SHA_A, 'feat/a'), repo('/repo-b', 'additional', SHA_B, 'feat/b')]);
    const good = buildPlanningPolicyCandidate(c, SHA_A, [SHA_B]);
    for (const patch of [{ executionMode: 'in-repo-worktree' }, { worktreeName: 'other' }, { commonGitDir: '/other' }]) {
      const candidate = { ...good, additionalRepos: [{ ...good.additionalRepos![0]!, ...patch }] };
      expect(validatePolicyCandidateForChecklist(candidate, c, '/repo-a').join(' ')).toContain('policy-additional-mismatch');
      expect(validatePolicyCandidateForChecklist(good, c, '/repo-a')).toEqual([]);
    }
  });
  it('rejects stale or missing preflight evidence and replayed primary baseline drift', () => {
    const c = base([repo('/repo-a', 'primary', SHA_A, 'feat/a'), repo('/repo-b', 'additional', SHA_B, 'feat/b')]);
    for (const sha of [null, SHA_C]) expect(() => buildPlanningPolicyCandidate(c, SHA_A, [sha])).toThrow(/baselineSha/);
    const good = buildPlanningPolicyCandidate(c, SHA_A, [SHA_B]);
    expect(validatePolicyCandidateForChecklist({ ...good, repo: { ...good.repo, baselineSha: SHA_C } }, c, '/repo-a').join(' ')).toContain('baselineSha');
  });
  it('keeps legacy targetRepoPaths-only checklists single-repo', () => {
    const c: PlanningChecklist = { ...base([repo('/repo-a', 'primary', SHA_A, 'feat/a')]), targetRepos: undefined, targetBranch: 'feat/a' };
    const policy = buildPlanningPolicyCandidate(c, SHA_A);
    expect(policy.additionalRepos).toBeUndefined();
    expect(validatePolicyCandidateForChecklist(policy, c, '/repo-a', SHA_A)).toEqual([]);
  });
});
