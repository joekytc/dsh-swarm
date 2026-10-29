import { describe, expect, it } from 'vitest';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { validateCurrentReviewCodeState } from '../../src/domain/review-completion.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { emptyContractIndex } from '../../src/domain/contract-projection.js';
import { selectCurrentReviewEvidence } from '../../src/domain/current-review-evidence.js';

describe('T09 current review CodeState receiver boundary', () => {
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
});
