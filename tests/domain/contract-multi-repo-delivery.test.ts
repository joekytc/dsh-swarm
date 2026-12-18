import { afterEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { resolveDtReviewRepoRoots } from '../../src/domain/dt-recheck.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { validateV2RoleDelivery } from '../../src/domain/role-contract.js';
import { resolveDeliveryContractContext, resolveReviewDeliveryContext } from '../../src/dispatcher/contract-view.js';
import { canonicalizeAuthorizationPath } from '../../src/dispatcher/target-repo.js';

const fixtures: Array<{ dispose: () => Promise<void> }> = [];
afterEach(async () => {
  while (fixtures.length) await fixtures.pop()!.dispose();
});

function stateWithPolicy(extra: boolean) {
  const fixture = contractFixture();
  fixtures.push(fixture);
  const extraRepo = extra ? [{
    ...fixture.policy.body.repo,
    repoDir: join(fixture.tempDir, 'extra'),
    targetBranch: 'feat/extra',
  }] : [];
  const body = { ...fixture.policy.body, ...(extra ? { additionalRepos: extraRepo } : {}) };
  const policy = { ...fixture.policy, ref: { ...fixture.policy.ref, digest: canonicalDigest(body) }, body };
  const planBody = { ...fixture.plan.body, policyRef: policy.ref };
  const plan = { ...fixture.plan, ref: { ...fixture.plan.ref, digest: canonicalDigest(planBody) }, body: planBody };
  const approvals = new Map(fixture.index.approvals);
  const originalApproval = approvals.get('approval-a')!;
  const approval = { ...originalApproval, candidateDigest: policy.ref.digest };
  approvals.set('approval-a', approval);
  const consumedApprovals = new Map(fixture.index.consumedApprovals);
  consumedApprovals.set('approval-a', canonicalDigest(approval));
  const index = {
    ...fixture.index,
    policies: new Map([[`${policy.ref.id}:${policy.ref.revision}`, policy]]),
    plans: new Map([[`${plan.ref.id}:${plan.ref.revision}`, plan]]),
    approvals,
    consumedApprovals,
    active: new Map([[fixture.chainId, { policyRef: policy.ref, planRef: plan.ref }]]),
  };
  const task = { id: 'd-current', chainId: fixture.chainId, assignee: 'd', mode: 'execute', status: 'pending' };
  const anchors = [
    { repoDir: body.repo.repoDir, worktreeDir: '/wt/primary' },
    ...extraRepo.map(repo => ({ repoDir: repo.repoDir, worktreeDir: '/wt/extra' })),
  ].map(anchor => ({ ...anchor, taskId: task.id, chainId: fixture.chainId }));
  const runtime = { deliveryAnchors: new Map([[task.id, anchors]]) };
  const state = { contracts: index, runtime } as never;
  return { fixture, state, task: task as never, extraRepo, runtime, index, policy, plan, source: task };
}

function dHandoff(extraRepoDir?: string, withExtra = true, extraCommit = '2'.repeat(40)) {
  const item = {
    itemId: 'item-a', selectedFiles: ['tests/a.test.ts'], analysisEvidenceRefs: ['analysis:a'],
  };
  const base = {
    changed_files: ['src/a.ts'], commit_hash: '1'.repeat(40), branch: 'feat/primary',
    worktree_dir: '/wt/primary', tdd: { items: [item] },
  };
  if (!withExtra) return base;
  return {
    ...base,
    additional_deliveries: [{
      repo: extraRepoDir ?? '/not-approved',
      commit_hash: extraCommit, branch: 'feat/extra', worktree_dir: '/wt/extra',
      push: { status: 'not-required', evidenceRefs: [] },
    }],
  };
}

describe('dispatcher-backed multi-repo delivery context', () => {
  it('derives approved additional repositories from the persisted policy and blocks missing delivery evidence', () => {
    const { state, task, extraRepo } = stateWithPolicy(true);
    const context = resolveDeliveryContractContext(state, task);
    expect(context).not.toBeNull();
    if (!context) return;
    expect(context.additionalRepos).toHaveLength(1);
    const canonicalExtra = canonicalizeAuthorizationPath(extraRepo[0]!.repoDir);
    expect(context.additionalRepos?.[0]?.repoDir).toBe(canonicalExtra);
    expect(typeof context.canonicalizeRepoDir).toBe('function');
    const missing = validateV2RoleDelivery('d', dHandoff(canonicalExtra, false), context);
    expect(missing.some(error => error.includes('additional_deliveries'))).toBe(true);
    expect(validateV2RoleDelivery('d', dHandoff(canonicalExtra), context)).toEqual([]);
  });

  it('rejects a handoff-supplied repository that is not in the approved policy', () => {
    const { state, task } = stateWithPolicy(true);
    const context = resolveDeliveryContractContext(state, task);
    expect(context).not.toBeNull();
    if (!context) return;
    const errors = validateV2RoleDelivery('d', dHandoff('/ws/forged'), context);
    expect(errors.some(error => error.includes('additional_deliveries[0].repo'))).toBe(true);
    expect(errors.some(error => error.includes('/ws/forged'))).toBe(false);
  });

  it('protects each original checkout and its linked worktree during DT review', () => {
    const { source, runtime, policy, extraRepo } = stateWithPolicy(true);
    const state = { runtime, tasks: new Map([[source.id, { ...source, status: 'done' }]]) };
    const reviewer = { assignee: 'dt', mode: 'review-impl', parents: [source.id], chainId: source.chainId };
    const roots = resolveDtReviewRepoRoots(state as never, reviewer as never, '/fallback');
    expect(new Set(roots)).toEqual(new Set([policy.body.repo.repoDir, extraRepo[0]!.repoDir, '/wt/primary', '/wt/extra']));
  });

  it('binds D to its own per-repo runtime anchors and fails closed if an anchor disappears', () => {
    const { state, task, extraRepo, runtime, source } = stateWithPolicy(true);
    const payload = dHandoff(extraRepo[0]!.repoDir);
    const anchors = runtime.deliveryAnchors.get(source.id)!;
    const validate = () => validateV2RoleDelivery('d', payload, resolveDeliveryContractContext(state, task)!);
    const mismatch = () => expect(validate()).toContainEqual(expect.stringContaining('additional_deliveries[0].worktree_dir'));
    runtime.deliveryAnchors.set('other-d', anchors);
    runtime.deliveryAnchors.set(source.id, [anchors[0]!]);
    mismatch();
    runtime.deliveryAnchors.set(source.id, [anchors[0]!, { ...anchors[1]!, worktreeDir: '/other' }]);
    mismatch();
    runtime.deliveryAnchors.set(source.id, anchors);
    expect(validate()).toEqual([]);
  });

  it('binds DT to the resolved D handoff, not another D with the same primary commit', () => {
    const { fixture, index, policy, plan, runtime, source, extraRepo } = stateWithPolicy(true);
    const metadata = dHandoff(extraRepo[0]!.repoDir);
    const inputs = [{ path: 'src/a.ts', sha256: canonicalDigest('input'), complete: true }];
    const code = { repo: policy.body.repo, worktreeDir: metadata.worktree_dir, branch: metadata.branch, inputs, inputCoverage: 'complete' };
    const snapshot = { ...code, headSha: metadata.commit_hash, inputDigest: canonicalDigest(code) };
    const run = { ...fixture.run, taskId: source.id, policyRef: policy.ref, planRef: plan.ref, before: snapshot, after: snapshot };
    const assessment = { runId: run.id, category: 'satisfied', authorSessionId: run.sessionId, producer: 'agent-analysis', authorTaskId: source.id };
    const handoffs = new Map([[source.id, { metadata }], ['other-d', { metadata: dHandoff(extraRepo[0]!.repoDir) }]]);
    const state = {
      runtime, handoffs, tasks: new Map([[source.id, { ...source, status: 'done' }]]),
      contracts: { ...index, runs: new Map([[run.id, run]]), assessments: new Map([['assessment', assessment]]) },
    } as never;
    const task = { chainId: source.chainId, parents: [source.id], assignee: 'dt', mode: 'review-impl' } as never;
    const target = { kind: 'delivery', taskId: source.id, policyRef: policy.ref, planRef: plan.ref, codeDigest: metadata.commit_hash };
    const review = {
      review_evidence: { target, verdict: 'pass', acceptance: 'accepted', evidenceRefs: ['review:primary'], gaps: [], issues: [] },
      reviewMode: 'direct',
      additional_repo_reviews: [{ repo: extraRepo[0]!.repoDir, commit_hash: '2'.repeat(40), branch: 'feat/extra', worktree_dir: '/wt/extra', verified: true }],
    };
    const validate = () => validateV2RoleDelivery('dt', review, resolveReviewDeliveryContext(state, task, 'dt')!);
    expect(validate()).toEqual([]);
    handoffs.set(source.id, { metadata: dHandoff(extraRepo[0]!.repoDir, true, '9'.repeat(40)) });
    expect(validate()).toContainEqual(expect.stringContaining('additional_repo_reviews[0].commit_hash'));
    review.additional_repo_reviews[0]!.commit_hash = '9'.repeat(40);
    expect(validate()).toEqual([]);
  });

  it('keeps single-repo context and legacy D handoff unchanged', () => {
    const { state, task } = stateWithPolicy(false);
    const context = resolveDeliveryContractContext(state, task);
    expect(context).not.toBeNull();
    if (!context) return;
    expect(context.additionalRepos).toBeUndefined();
    expect(context.canonicalizeRepoDir).toBeUndefined();
    expect(validateV2RoleDelivery('d', dHandoff(undefined, false), context)).toEqual([]);
  });
});
