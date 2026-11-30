import { describe, expect, it } from 'vitest';
import { deliveryFieldName, validateGitDelivery } from '../../src/domain/delivery-contract.js';
import { validateV2RoleDelivery } from '../../src/domain/role-contract.js';
import { contractDeliveryFixture } from '../helpers/contract-delivery-fixture.js';

/**
 * A delivery key entry may carry a parenthetical explanation, for example
 * `kb_url (host prefix must be https://kb.example)`. When the whole entry is
 * used as a field name, the resulting path names a field that does not exist
 * and the model can never satisfy it. The delivery contract must also point
 * at the field the model actually submitted: the git contract reports
 * camelCase paths while the delivery payload uses snake_case keys.
 */
describe('deliveryFieldName', () => {
  it('returns the bare field name for plain entries', () => {
    for (const entry of ['artifacts_path', 'page_path', 'kb_url', 'pt_decision.needed']) {
      expect(deliveryFieldName(entry)).toBe(entry);
    }
  });

  it('strips the parenthesised explanation so no fake field name is produced', () => {
    expect(deliveryFieldName('kb_url (host prefix must be https://kb.example)')).toBe('kb_url');
    expect(deliveryFieldName('page_path (must live in the projects/ namespace)')).toBe('page_path');
    expect(deliveryFieldName('artifacts_path (found under metadata.handoff — it must be a top-level key of metadata)'))
      .toBe('artifacts_path');
  });

  it('never yields a bracketed or spaced pseudo-field', () => {
    for (const entry of [
      'kb_url (host prefix must be x)',
      'artifacts_path (metadata must be an object, got array)',
    ]) {
      const name = deliveryFieldName(entry);
      expect(name).not.toContain('(');
      expect(name).not.toContain(' ');
      expect(name).not.toContain('[');
    }
  });
});

describe('git delivery diagnostics name the exact field', () => {
  const base = {
    commitHash: 'commit-current',
    branch: 'feature/current',
    worktreeDir: '/workspace/current',
    push: { required: false, status: 'not-required', evidenceRefs: [] },
  };

  it('reports the failing commit hash field instead of a generic git path', () => {
    const result = validateGitDelivery({ ...base, commitHash: '' }, false);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.paths).toContain('commitHash');
    expect(result.paths).not.toContain('git');
  });

  it('reports the failing branch field', () => {
    const result = validateGitDelivery({ ...base, branch: '  ' }, false);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.paths).toContain('branch');
  });

  it('reports the failing worktree field', () => {
    const result = validateGitDelivery({ ...base, worktreeDir: 'relative/path' }, false);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.paths).toContain('worktreeDir');
  });

  it('keeps the shape path for a structurally wrong delivery', () => {
    const result = validateGitDelivery({ commitHash: 'c' }, false);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.paths).toEqual(['$']);
  });
});

describe('D delivery errors point at the submitted metadata key', () => {
  const fixture = contractDeliveryFixture();

  it('names metadata.commit_hash when the commit hash is missing', () => {
    const delivery = fixture.normalSequentialD();
    delete delivery['commit_hash'];
    const errors = validateV2RoleDelivery('d', delivery, fixture.dContext);
    expect(errors.some(error => error.includes('commit_hash'))).toBe(true);
    expect(errors.some(error => error.includes('commitHash'))).toBe(false);
  });

  it('names metadata.branch when the branch is missing', () => {
    const delivery = fixture.normalSequentialD();
    delete delivery['branch'];
    const errors = validateV2RoleDelivery('d', delivery, fixture.dContext);
    expect(errors.some(error => error.includes('branch'))).toBe(true);
  });

  it('names metadata.worktree_dir when the worktree directory is not absolute', () => {
    const delivery = fixture.normalSequentialD();
    delivery['worktree_dir'] = 'relative/worktree';
    const errors = validateV2RoleDelivery('d', delivery, fixture.dContext);
    expect(errors.some(error => error.includes('worktree_dir'))).toBe(true);
    expect(errors.some(error => error.includes('worktreeDir'))).toBe(false);
  });
});
