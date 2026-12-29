import { describe, expect, it } from 'vitest';
import { canonicalDigest, type Ref } from '../../src/domain/execution-contract.js';
import { buildDeliverySkeleton, describeRoleDelivery, validateV2RoleDelivery } from '../../src/domain/role-contract.js';

const primary = '/ws/primary';
const extraA = '/ws/extra-a';
const extraB = '/ws/extra-b';
const sha = (letter: string) => letter.repeat(40);
const policyRef: Ref = { id: 'policy-multi', revision: 1, digest: 'a'.repeat(64) };
const planRef: Ref = { id: 'plan-multi', revision: 1, digest: 'b'.repeat(64) };
const item = {
  id: 'item-a', obligationIds: ['o-a'], targetIds: ['t-a'], method: 'automated', layer: 'unit',
  runner: 'vitest', argv: ['vitest'], cwd: '.', sourceRefs: ['analysis:a'],
  selection: { kind: 'files', values: ['src/a.ts'] }, expectedAssertions: ['works'],
  evidenceRequirements: ['report'], gapId: null,
};
const itemEntry = { itemId: 'item-a', selectedFiles: ['src/a.ts'], analysisEvidenceRefs: ['analysis:a'] };
const binding = (repoDir: string, targetBranch: string) => ({
  repoDir, commonGitDir: null, baselineSha: sha('a'), baseBranch: 'master',
  targetBranch, mergeTarget: null, executionMode: 'checkout',
});
function context(kind: 'd' | 'dt', overrides: Record<string, unknown> = {}) {
  return {
    phase: kind,
    items: [item],
    featurePushRequired: false,
    additionalRepos: [binding(extraA, 'feat/a'), binding(extraB, 'feat/b')],
    ...(kind === 'd' ? { deliveryWorktrees: { primary: '/wt/primary', additional: ['/wt/a', '/wt/b'] } } : {}),
    ...(kind === 'dt' ? {
      currentAdditionalDeliveries: dPayload().additional_deliveries,
      currentTarget: { taskId: 'd-1', policyRef, planRef, codeDigest: canonicalDigest('d-delivery') },
    } : {}),
    ...overrides,
  } as never;
}
function dPayload(overrides: Record<string, unknown> = {}) {
  return {
    changed_files: ['src/a.ts'], commit_hash: sha('1'), branch: 'feat/primary',
    worktree_dir: '/wt/primary',
    tdd: { items: [itemEntry] },
    additional_deliveries: [
      { repo: extraA, commit_hash: sha('2'), branch: 'feat/a', worktree_dir: '/wt/a', push: { status: 'not-required', evidenceRefs: [] } },
      { repo: extraB, commit_hash: sha('3'), branch: 'feat/b', worktree_dir: '/wt/b', push: { status: 'not-required', evidenceRefs: [] } },
    ],
    ...overrides,
  };
}
function dtPayload(overrides: Record<string, unknown> = {}) {
  return {
    review_evidence: {
      target: { kind: 'delivery', taskId: 'd-1', policyRef, planRef, codeDigest: canonicalDigest('d-delivery') },
      verdict: 'pass', acceptance: 'accepted', evidenceRefs: ['review:primary'], gaps: [], issues: [],
    },
    reviewMode: 'direct',
    additional_repo_reviews: [
      { repo: extraA, commit_hash: sha('2'), branch: 'feat/a', worktree_dir: '/wt/a', verified: true },
      { repo: extraB, commit_hash: sha('3'), branch: 'feat/b', worktree_dir: '/wt/b', verified: true },
    ],
    ...overrides,
  };
}
const has = (errors: string[], fragment: string) => errors.some(error => error.includes(fragment));

describe('D multi-repository delivery contract', () => {
  it('requires one delivery per approved additional repository and recovers when supplied', () => {
    const missing = validateV2RoleDelivery('d', dPayload({ additional_deliveries: [dPayload().additional_deliveries[0]] }), context('d'));
    expect(has(missing, 'additional_deliveries')).toBe(true);
    expect(validateV2RoleDelivery('d', dPayload(), context('d'))).toEqual([]);
  });

  it('rejects unapproved, duplicate, missing and reordered additional deliveries', () => {
    const valid = dPayload() as { additional_deliveries: unknown[] };
    const wrongRepo = valid.additional_deliveries.map((entry, index) => index === 1
      ? { ...(entry as Record<string, unknown>), repo: '/ws/unapproved' } : entry);
    expect(has(validateV2RoleDelivery('d', dPayload({ additional_deliveries: wrongRepo }), context('d')), 'additional_deliveries[1].repo')).toBe(true);
    const duplicate = [valid.additional_deliveries[0], { ...(valid.additional_deliveries[0] as Record<string, unknown>) }];
    expect(has(validateV2RoleDelivery('d', dPayload({ additional_deliveries: duplicate }), context('d')), 'additional_deliveries[1].repo')).toBe(true);
    expect(has(validateV2RoleDelivery('d', dPayload({ additional_deliveries: [valid.additional_deliveries[0]] }), context('d')), 'additional_deliveries')).toBe(true);
    const reversed = [...valid.additional_deliveries].reverse();
    expect(has(validateV2RoleDelivery('d', dPayload({ additional_deliveries: reversed }), context('d')), 'additional_deliveries[0].repo')).toBe(true);
    expect(validateV2RoleDelivery('d', dPayload(), context('d'))).toEqual([]);
  });

  it('validates every additional delivery with the Git delivery contract', () => {
    const valid = dPayload() as { additional_deliveries: Record<string, unknown>[] };
    const cases: Array<[string, Record<string, unknown>]> = [
      ['commit_hash', { commit_hash: '' }],
      ['branch', { branch: '' }],
      ['worktree_dir', { worktree_dir: 'relative/wt' }],
      ['push', { push: { status: 'succeeded', evidenceRefs: [] } }],
    ];
    for (const [field, patch] of cases) {
      const entries = valid.additional_deliveries.map((entry, index) => index === 0 ? { ...entry, ...patch } : entry);
      const errors = validateV2RoleDelivery('d', dPayload({ additional_deliveries: entries }), context('d'));
      expect(has(errors, 'additional_deliveries[0]') || has(errors, field)).toBe(true);
    }
    expect(validateV2RoleDelivery('d', dPayload(), context('d'))).toEqual([]);
  });

  it('requires the actual D worktree of each approved repository, even without an explicit executionDir', () => {
    const payload = dPayload();
    const ctx = context('d');
    expect(has(validateV2RoleDelivery('d', dPayload({ worktree_dir: '/wt/other' }), ctx), '[contract-v2] worktree_dir')).toBe(true);
    payload.additional_deliveries[1]!.worktree_dir = '/wt/a';
    expect(has(validateV2RoleDelivery('d', payload, ctx), 'additional_deliveries[1].worktree_dir')).toBe(true);
    expect(has(validateV2RoleDelivery('d', dPayload(), context('d', { deliveryWorktrees: undefined })), 'additional_deliveries[0].worktree_dir')).toBe(true);
    expect(validateV2RoleDelivery('d', dPayload(), ctx)).toEqual([]);
  });

  it('requires per-repository push evidence when featurePushRequired is true', () => {
    const ctx = context('d', { featurePushRequired: true });
    const entries = (dPayload() as { additional_deliveries: Record<string, unknown>[] }).additional_deliveries;
    const missingPush = entries.map(({ push: _push, ...entry }) => entry);
    expect(has(validateV2RoleDelivery('d', dPayload({ push: { status: 'succeeded', evidenceRefs: ['push:primary'] }, additional_deliveries: missingPush }), ctx), 'additional_deliveries')).toBe(true);
    const failedPush = entries.map(entry => ({ ...entry, push: { status: 'failed', evidenceRefs: ['push:bad'] } }));
    expect(has(validateV2RoleDelivery('d', dPayload({ push: { status: 'succeeded', evidenceRefs: ['push:primary'] }, additional_deliveries: failedPush }), ctx), 'additional_deliveries[0].push')).toBe(true);
    const corrected = entries.map((entry, index) => ({ ...entry, push: { status: 'succeeded', evidenceRefs: [`push:${index}`] } }));
    expect(validateV2RoleDelivery('d', dPayload({ push: { status: 'succeeded', evidenceRefs: ['push:primary'] }, additional_deliveries: corrected }), ctx)).toEqual([]);
  });

  it('keeps legacy single-repo delivery unchanged and rejects forged extras', () => {
    const legacy = { changed_files: ['src/a.ts'], commit_hash: sha('1'), branch: 'feat/primary', worktree_dir: '/wt/primary', tdd: { items: [itemEntry] } };
    const single = context('d', { additionalRepos: [] });
    expect(validateV2RoleDelivery('d', legacy, single)).toEqual([]);
    const forged = dPayload({ additional_deliveries: [{ repo: extraA, commit_hash: sha('2'), branch: 'feat/a', worktree_dir: '/wt/a', push: { status: 'not-required', evidenceRefs: [] } }] });
    expect(has(validateV2RoleDelivery('d', forged, single), 'additional_deliveries')).toBe(true);
  });

  it('exposes conditional multi-repo fields in the descriptor and example without a fake copyable payload', () => {
    const multi = describeRoleDelivery('d', context('d'));
    const skeleton = buildDeliverySkeleton('d', context('d'), multi);
    expect(JSON.stringify(skeleton)).not.toContain('greenRunRef');
    expect(JSON.stringify(multi.schema)).toContain('additional_deliveries');
    expect(multi.schema.required).toContain('additional_deliveries');
    expect(buildDeliverySkeleton('d', context('d'), multi).additional_deliveries).toMatchObject([
      { repo: extraA, branch: 'feat/a', worktree_dir: '/wt/a' }, { repo: extraB, branch: 'feat/b', worktree_dir: '/wt/b' },
    ]);
    expect(JSON.stringify(multi.examples[0])).toContain('additional_deliveries');
    const single = describeRoleDelivery('d', context('d', { additionalRepos: [] }));
    expect(JSON.stringify(single.examples[0])).not.toContain('additional_deliveries');
  });
});

describe('DT multi-repository review contract', () => {
  it('requires one review per approved additional repository and recovers when supplied', () => {
    const missing = validateV2RoleDelivery('dt', dtPayload({ additional_repo_reviews: [dtPayload().additional_repo_reviews[0]] }), context('dt'));
    expect(has(missing, 'additional_repo_reviews')).toBe(true);
    expect(validateV2RoleDelivery('dt', dtPayload(), context('dt'))).toEqual([]);
  });

  it('rejects unapproved, duplicate, missing and reordered additional reviews', () => {
    const valid = dtPayload().additional_repo_reviews as Record<string, unknown>[];
    const unapproved = valid.map((entry, index) => index === 1 ? { ...entry, repo: '/ws/unapproved' } : entry);
    expect(has(validateV2RoleDelivery('dt', dtPayload({ additional_repo_reviews: unapproved }), context('dt')), 'additional_repo_reviews[1].repo')).toBe(true);
    const duplicate = [valid[0], { ...valid[0] }];
    expect(has(validateV2RoleDelivery('dt', dtPayload({ additional_repo_reviews: duplicate }), context('dt')), 'additional_repo_reviews[1].repo')).toBe(true);
    expect(has(validateV2RoleDelivery('dt', dtPayload({ additional_repo_reviews: [valid[0]] }), context('dt')), 'additional_repo_reviews')).toBe(true);
    const reversed = [...valid].reverse();
    expect(has(validateV2RoleDelivery('dt', dtPayload({ additional_repo_reviews: reversed }), context('dt')), 'additional_repo_reviews[0].repo')).toBe(true);
    expect(validateV2RoleDelivery('dt', dtPayload(), context('dt'))).toEqual([]);
  });

  it.each([
    ['repo', extraA], ['commit_hash', sha('9')], ['branch', 'feat/other'], ['worktree_dir', '/wt/other'],
  ])('compares %s against the current D delivery at the same index, not just the policy', (field, stale) => {
    const deliveries = dPayload().additional_deliveries;
    deliveries[1] = { ...deliveries[1]!, [field]: stale };
    const errors = validateV2RoleDelivery('dt', dtPayload(), context('dt', { currentAdditionalDeliveries: deliveries }));
    expect(has(errors, 'additional_repo_reviews[1].' + field)).toBe(true);
    expect(validateV2RoleDelivery('dt', dtPayload(), context('dt'))).toEqual([]);
  });

  it('rejects missing, malformed, incomplete, excessive or reordered D evidence and recovers', () => {
    const entries = dPayload().additional_deliveries;
    for (const currentAdditionalDeliveries of [undefined, [null, entries[1]], entries.slice(0, 1), [...entries, entries[1]], [...entries].reverse()]) {
      const errors = validateV2RoleDelivery('dt', dtPayload(), context('dt', { currentAdditionalDeliveries }));
      expect(has(errors, 'additional_deliveries')).toBe(true);
    }
    expect(validateV2RoleDelivery('dt', dtPayload(), context('dt'))).toEqual([]);
  });

  it('validates each review commit, branch, worktree and verified flag while preserving primary review', () => {
    const valid = dtPayload().additional_repo_reviews as Record<string, unknown>[];
    const cases: Array<[string, Record<string, unknown>]> = [
      ['verified', { verified: false }],
      ['commit_hash', { commit_hash: '' }],
      ['branch', { branch: '' }],
      ['worktree_dir', { worktree_dir: 'relative/wt' }],
    ];
    for (const [field, patch] of cases) {
      const entries = valid.map((entry, index) => index === 0 ? { ...entry, ...patch } : entry);
      const errors = validateV2RoleDelivery('dt', dtPayload({ additional_repo_reviews: entries }), context('dt'));
      expect(has(errors, 'additional_repo_reviews[0]') || has(errors, field)).toBe(true);
    }
    expect(validateV2RoleDelivery('dt', dtPayload(), context('dt'))).toEqual([]);
  });

  it('keeps legacy single-repo review unchanged and exposes DT descriptor fields only when needed', () => {
    const legacy = dtPayload();
    delete (legacy as Record<string, unknown>).additional_repo_reviews;
    const single = context('dt', { additionalRepos: [] });
    expect(validateV2RoleDelivery('dt', legacy, single)).toEqual([]);
    const forged = dtPayload({ additional_repo_reviews: [(dtPayload().additional_repo_reviews as unknown[])[0]] });
    expect(has(validateV2RoleDelivery('dt', forged, single), 'additional_repo_reviews')).toBe(true);
    const multi = describeRoleDelivery('dt', context('dt'));
    expect(JSON.stringify(multi.schema)).toContain('additional_repo_reviews');
    expect(buildDeliverySkeleton('dt', context('dt'), multi).additional_repo_reviews).toMatchObject([
      { repo: extraA, verified: false }, { repo: extraB, verified: false },
    ]);
    expect(JSON.stringify(multi.examples[0])).toContain('additional_repo_reviews');
    expect(JSON.stringify(describeRoleDelivery('dt', single).examples[0])).not.toContain('additional_repo_reviews');
  });
});
