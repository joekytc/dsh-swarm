import { describe, expect, it } from 'vitest';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { validateCurrentReviewCodeState } from '../../src/domain/review-completion.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { emptyContractIndex } from '../../src/domain/contract-projection.js';
import { redExecutionHistory, currentReviewDeliveryCommit, currentReviewEvidenceDigests, selectCurrentReviewEvidence } from '../../src/domain/current-review-evidence.js';
import { codeStateInputDigest } from '../../src/services/contract-execution.js';

describe('T09 current review CodeState receiver boundary', () => {
  it('keeps prior RED separate from current executions, sessions and review credit', async () => {
    const f = contractFixture();
    try {
      const run = { ...f.run, origin: 'red-capture' as const };
      f.index.runs.set(run.id, run);
      const fact = { id: 'red', runId: run.id, category: 'expected-red' as const,
        producer: 'system-adapter' as const, authorTaskId: null, authorSessionId: run.sessionId,
        evidenceRefs: [], failureObligationIds: [], caseCount: 1, observedFiles: null, explanation: 'assertion' };
      f.index.assessments.set(fact.id, fact);
      const history = (revision: number) => redExecutionHistory(f.index, f.chainId, run.taskId,
        run.policyRef, { ...run.planRef, revision });
      expect(history(run.planRef.revision)).toMatchObject([{ sameContract: true }]);
      expect(history(run.planRef.revision + 1)).toMatchObject([{ sameContract: false, runId: run.id }]);
      expect(redExecutionHistory(f.index, f.chainId, 'another', run.policyRef, run.planRef)).toEqual([]);
      f.index.assessments.set(fact.id, { ...fact, authorSessionId: 'wrong' });
      expect(history(1)).toEqual([]);
    } finally { await f.dispose(); }
  });

  it('treats reordered identical inputs as one delivery and rejects actual changes', () => {
    const f = contractFixture();
    try {
      const inputs = [f.run.stdout, { ...f.run.stderr, path: 'other-input', sha256: 'd'.repeat(64) }];
      const createState = (values: typeof inputs) => {
        const value = { ...f.code, headSha: 'a'.repeat(40), inputs: values, inputCoverage: 'complete' as const };
        return { ...value, inputDigest: codeStateInputDigest(value) };
      };
      const first = createState(inputs);
      const reversed = createState([...inputs].reverse());
      const firstRun = { ...f.run, before: first, after: first };
      const secondRun = { ...f.run, id: 'second-run', before: reversed, after: reversed };
      const selected = { runs: [firstRun, secondRun], assessments: [] };
      const digests = currentReviewEvidenceDigests(selected);
      expect(digests).toHaveLength(1);
      expect(validateCurrentReviewCodeState(firstRun, digests[0]!)).toEqual([]);
      expect(validateCurrentReviewCodeState(secondRun, digests[0]!)).toEqual([]);
      const changed = createState([{ ...inputs[0]!, sha256: 'e'.repeat(64) }, inputs[1]!]);
      expect(currentReviewEvidenceDigests({
        runs: [firstRun, { ...secondRun, before: changed, after: changed }], assessments: [],
      })).toHaveLength(2);
      const otherCommit = { ...reversed, headSha: 'b'.repeat(40) };
      expect(currentReviewEvidenceDigests({
        runs: [firstRun, { ...secondRun, before: otherCommit, after: otherCommit }], assessments: [],
      })).toHaveLength(2);
      const sameInputsOtherCommit = { ...first, headSha: 'b'.repeat(40) };
      expect(currentReviewEvidenceDigests({
        runs: [firstRun, { ...secondRun, before: sameInputsOtherCommit, after: sameInputsOtherCommit }], assessments: [],
      })).toHaveLength(0);
      expect(validateCurrentReviewCodeState({
        ...firstRun, after: sameInputsOtherCommit,
      }, first.inputDigest)).toContain('run.commitBinding');
      const missingCommit = { ...first, headSha: null };
      expect(currentReviewEvidenceDigests({
        runs: [{ ...firstRun, before: missingCommit, after: missingCommit }], assessments: [],
      })).toEqual([]);
      expect(validateCurrentReviewCodeState({
        ...firstRun, before: missingCommit, after: missingCommit,
      }, first.inputDigest)).toContain('run.commitBinding');
    } finally {
      void f.dispose();
    }
  });

  it('accepts the exact navigable state produced for a run', () => {
    const f = contractFixture();
    try {
      const code = {
        ...f.code,
        inputs: [f.run.stdout],
        inputCoverage: 'complete' as const,
      };
      const core = {
        repo: code.repo,
        worktreeDir: code.worktreeDir,
        branch: code.branch,
        inputs: code.inputs,
        inputCoverage: code.inputCoverage,
      };
      const state = { ...code, inputDigest: canonicalDigest(core) };
      const run = { ...f.run, before: state, after: state };
      expect(validateCurrentReviewCodeState(run, state.inputDigest)).toEqual([]);
    } finally {
      void f.dispose();
    }
  });

  it('rejects forged digest and complete-coverage mutation independently of target parsing', () => {
    const f = contractFixture();
    try {
      const valid = {
        ...f.code,
        inputs: [f.run.stdout],
        inputCoverage: 'complete' as const,
      };
      const core = {
        repo: valid.repo,
        worktreeDir: valid.worktreeDir,
        branch: valid.branch,
        inputs: valid.inputs,
        inputCoverage: valid.inputCoverage,
      };
      const state = { ...valid, inputDigest: canonicalDigest(core) };
      const run = { ...f.run, before: state, after: state };
      expect(validateCurrentReviewCodeState({
        ...run,
        after: { ...state, inputDigest: 'f'.repeat(64) },
      }, state.inputDigest)).toContain('run.after.inputDigest');
      expect(validateCurrentReviewCodeState(run, 'e'.repeat(64)))
        .toContain('target.codeDigest');
    } finally {
      void f.dispose();
    }
  });

  it('rejects mutated after/before snapshots and incomplete inputs', () => {
    const f = contractFixture();
    try {
      const valid = {
        ...f.code,
        inputs: [f.run.stdout],
        inputCoverage: 'complete' as const,
      };
      const core = {
        repo: valid.repo,
        worktreeDir: valid.worktreeDir,
        branch: valid.branch,
        inputs: valid.inputs,
        inputCoverage: valid.inputCoverage,
      };
      const state = { ...valid, inputDigest: canonicalDigest(core) };
      const run = { ...f.run, before: state, after: state };
      expect(validateCurrentReviewCodeState({
        ...run,
        before: { ...state, branch: `${state.branch}-changed` },
      }, state.inputDigest)).toContain('run.before.inputDigest');
      expect(validateCurrentReviewCodeState({
        ...run,
        after: { ...state, worktreeDir: `${state.worktreeDir}-changed` },
      }, state.inputDigest)).toContain('run.after.inputDigest');
      const partialCore = { ...core, inputCoverage: 'partial' as const };
      const partial = { ...valid, inputCoverage: 'partial' as const };
      expect(validateCurrentReviewCodeState({
        ...run,
        before: partial,
        after: { ...partial, inputDigest: canonicalDigest(partialCore) },
      }, canonicalDigest(partialCore))).toContain('run.before.inputs');
    } finally {
      void f.dispose();
    }
  });
});

describe('T09 current review assessment provenance', () => {
  it('resolves a docs-only delivery from its own current verification records', () => {
    const f = contractFixture();
    try {
      const item = { ...f.item, method: 'docs-only' as const, runner: null, argv: [] };
      const plan = { ...f.plan, body: { ...f.plan.body, items: [item] } };
      const contracts = emptyContractIndex();
      contracts.active.set(f.chainId, { policyRef: f.policy.ref, planRef: plan.ref });
      contracts.policies.set(`${f.policy.ref.id}:${f.policy.ref.revision}`, f.policy);
      contracts.plans.set(`${plan.ref.id}:${plan.ref.revision}`, plan);
      const commit = f.code.headSha!;
      contracts.docsVerifications.set('docs', { id: 'docs', chainId: f.chainId, taskId: f.run.taskId,
        sessionId: f.run.sessionId, policyRef: f.policy.ref, planRef: plan.ref, itemId: item.id,
        category: 'satisfied', changedFiles: ['tests/a.test.ts'], approvedFiles: ['tests/a.test.ts'],
        expectedAssertions: item.expectedAssertions, commitHash: commit, baseSha: commit, evidenceRefs: [], explanation: 'verified' });
      const state = { contracts, tasks: new Map([[f.run.taskId, { id: f.run.taskId, chainId: f.chainId,
        assignee: 'd', mode: 'execute', status: 'done', sessionId: f.run.sessionId }]]), handoffs: new Map([[f.run.taskId,
        { metadata: { commit_hash: commit, worktree_dir: f.code.worktreeDir, branch: f.code.branch } }]]) } as never;
      expect(currentReviewDeliveryCommit(state, f.chainId, f.run.taskId, f.policy.ref, plan.ref)).toBe(commit);
      contracts.docsVerifications.clear();
      expect(currentReviewDeliveryCommit(state, f.chainId, f.run.taskId, f.policy.ref, plan.ref)).toBeNull();
    } finally { void f.dispose(); }
  });
  it('does not use an older success when a later run for the same item fails', () => {
    const f = contractFixture();
    try {
      const contracts = emptyContractIndex();
      contracts.plans.set(`${f.plan.ref.id}:${f.plan.ref.revision}`, f.plan);
      const latest = { ...f.run, id: 'later-failure' };
      contracts.runs.set(f.run.id, f.run);
      contracts.runs.set(latest.id, latest);
      const assessment = { id: 'success', runId: f.run.id, category: 'satisfied' as const,
        producer: 'system-adapter' as const, failureObligationIds: [], authorTaskId: null,
        authorSessionId: f.run.sessionId, caseCount: 1, observedFiles: [], evidenceRefs: [], explanation: 'executed' };
      contracts.assessments.set(assessment.id, assessment);
      contracts.assessments.set('failure', { ...assessment, id: 'failure', runId: latest.id, category: 'true-test-failure' });
      const state = { contracts, handoffs: new Map([[f.run.taskId, { metadata: { commit_hash: f.run.after.headSha } }]]) } as never;
      expect(selectCurrentReviewEvidence(state, f.chainId, f.run.taskId, f.policy.ref, f.plan.ref)).toBeNull();
      contracts.assessments.delete('failure');
      expect(selectCurrentReviewEvidence(state, f.chainId, f.run.taskId, f.policy.ref, f.plan.ref)).toBeNull();
      contracts.assessments.set('stale', { ...assessment, id: 'stale', runId: latest.id, category: 'stale' });
      expect(selectCurrentReviewEvidence(state, f.chainId, f.run.taskId, f.policy.ref, f.plan.ref)).toBeNull();
      contracts.runs.set(latest.id, { ...latest, before: { ...latest.before, headSha: 'b'.repeat(40) },
        after: { ...latest.after, headSha: 'b'.repeat(40) } });
      contracts.assessments.set('stale', { ...assessment, id: 'stale', runId: latest.id, category: 'unknown' });
      expect(selectCurrentReviewEvidence(state, f.chainId, f.run.taskId, f.policy.ref, f.plan.ref)).toBeNull();
    } finally { void f.dispose(); }
  });
  it('excludes a satisfied run after it has been marked stale', () => {
    const f = contractFixture();
    try {
      const contracts = emptyContractIndex();
      contracts.plans.set(`${f.plan.ref.id}:${f.plan.ref.revision}`, f.plan);
      contracts.runs.set(f.run.id, f.run);
      const assessment = {
        id: 'assessment-satisfied', runId: f.run.id, category: 'satisfied' as const,
        producer: 'system-adapter' as const, failureObligationIds: [], authorTaskId: null,
        authorSessionId: f.run.sessionId, caseCount: 1, observedFiles: [],
        evidenceRefs: [], explanation: 'executed',
      };
      contracts.assessments.set(assessment.id, assessment);
      const state = {
        contracts,
        handoffs: new Map([[f.run.taskId, { metadata: { commit_hash: f.run.after.headSha } }]]),
      } as never;
      expect(selectCurrentReviewEvidence(state, f.chainId, f.run.taskId, f.policy.ref, f.plan.ref)?.runs)
        .toHaveLength(1);
      const wrongDelivery = {
        contracts, handoffs: new Map([[f.run.taskId, { metadata: { commit_hash: 'b'.repeat(40) } }]]),
      } as never;
      expect(selectCurrentReviewEvidence(wrongDelivery, f.chainId, f.run.taskId, f.policy.ref, f.plan.ref)).toBeNull();
      contracts.assessments.set('assessment-stale', { ...assessment, id: 'assessment-stale', category: 'stale' });
      expect(selectCurrentReviewEvidence(state, f.chainId, f.run.taskId, f.policy.ref, f.plan.ref)).toBeNull();
    } finally {
      void f.dispose();
    }
  });

  it('rejects an agent assessment whose author task/session does not own the run', () => {
    const f = contractFixture();
    try {
      const contracts = emptyContractIndex();
      const chainId = f.chainId;
      contracts.active.set(chainId, {
        policyRef: f.policy.ref,
        planRef: f.plan.ref,
      });
      contracts.policies.set(`${f.policy.ref.id}:${f.policy.ref.revision}`, f.policy);
      contracts.plans.set(`${f.plan.ref.id}:${f.plan.ref.revision}`, f.plan);
      contracts.runs.set(f.run.id, f.run);
      contracts.assessments.set('assessment-forged-author', {
        id: 'assessment-forged-author',
        runId: f.run.id,
        category: 'satisfied',
        producer: 'agent-analysis',
        failureObligationIds: [],
        authorTaskId: 'other-task',
        authorSessionId: 'other-session',
        caseCount: 1,
        observedFiles: [],
        evidenceRefs: [],
        explanation: 'claimed satisfied by another role session',
      });
      const state = {
        ...({} as ReturnType<typeof emptyContractIndex>),
        chains: new Map([[chainId, {
          id: chainId,
          title: 'chain',
          status: 'executing' as const,
          rootTaskId: f.run.taskId,
          specCardId: null,
          ownerSessionId: 'owner',
          workspaceDir: f.code.worktreeDir,
          checklistContractVersion: null,
          executionContractVersion: 2 as const,
          capabilities: null,
          createdAt: 1,
        }]]),
        tasks: new Map(),
        specCards: new Map(),
        handoffs: new Map(),
        events: [],
        contracts,
      };
      expect(selectCurrentReviewEvidence(
        state as never,
        chainId,
        f.run.taskId,
        f.policy.ref,
        f.plan.ref,
      )).toBeNull();
    } finally {
      void f.dispose();
    }
  });

  it('validates every selected run against its own approved repository and delivery commit', () => {
    const f = contractFixture();
    try {
      const repoB = { ...f.policy.body.repo, repoDir: '/repo-b', targetBranch: 'feature/b' };
      const policy = { ...f.policy, body: { ...f.policy.body, additionalRepos: [repoB] } };
      const itemB = { ...f.item, id: 'item-b', obligationIds: ['obligation-b'], repoIndex: 1 };
      const plan = { ...f.plan, body: { ...f.plan.body, items: [f.item, itemB] } };
      const commitA = 'a'.repeat(40);
      const commitB = 'b'.repeat(40);
      const makeCode = (repo: typeof f.code.repo, worktreeDir: string, branch: string, headSha: string) => {
        const code = { ...f.code, repo, worktreeDir, branch, headSha,
          inputs: [f.run.stdout], inputCoverage: 'complete' as const };
        return { ...code, inputDigest: codeStateInputDigest(code) };
      };
      const codeA = makeCode(f.policy.body.repo, '/repo-a-wt', 'feature/a', commitA);
      const codeB = makeCode(repoB, '/repo-b-wt', 'feature/b', commitB);
      const runA = { ...f.run, id: 'run-a', itemId: f.item.id, before: codeA, after: codeA };
      const runB = { ...f.run, id: 'run-b', requestId: 'request-b', itemId: itemB.id,
        obligationIds: itemB.obligationIds, before: codeB, after: codeB };
      const contracts = emptyContractIndex();
      contracts.active.set(f.chainId, { policyRef: f.policy.ref, planRef: plan.ref });
      contracts.policies.set(`${f.policy.ref.id}:${f.policy.ref.revision}`, policy);
      contracts.plans.set(`${plan.ref.id}:${plan.ref.revision}`, plan);
      contracts.runs.set(runA.id, runA);
      contracts.runs.set(runB.id, runB);
      for (const run of [runA, runB]) {
        contracts.assessments.set(`assessment-${run.id}`, {
          id: `assessment-${run.id}`, runId: run.id, category: 'satisfied', producer: 'system-adapter',
          failureObligationIds: [], authorTaskId: null, authorSessionId: run.sessionId,
          caseCount: 1, observedFiles: [], evidenceRefs: [], explanation: 'verified',
        });
      }
      const handoffs = new Map([[f.run.taskId, { metadata: {
        commit_hash: commitA, worktree_dir: '/repo-a-wt', branch: 'feature/a',
        additional_deliveries: [{ repo: repoB.repoDir, commit_hash: commitB,
          worktree_dir: '/repo-b-wt', branch: 'feature/b' }],
      } }]]);
      const state = { contracts, handoffs,
        tasks: new Map([[f.run.taskId, { id: f.run.taskId, chainId: f.chainId,
          assignee: 'd', mode: 'execute', status: 'done', sessionId: f.run.sessionId }]]),
      } as never;
      expect(selectCurrentReviewEvidence(state, f.chainId, f.run.taskId, f.policy.ref, plan.ref)?.runs
        .map(run => run.id)).toEqual(['run-a', 'run-b']);
      expect(currentReviewDeliveryCommit(state, f.chainId, f.run.taskId, f.policy.ref, plan.ref)).toBe(commitA);
      const metadata = handoffs.get(f.run.taskId)!.metadata as Record<string, unknown>;
      const additional = metadata['additional_deliveries'] as Record<string, unknown>[];
      additional[0] = { ...additional[0], commit_hash: 'c'.repeat(40) };
      expect(currentReviewDeliveryCommit(state, f.chainId, f.run.taskId, f.policy.ref, plan.ref)).toBeNull();
    } finally { void f.dispose(); }
  });
});
