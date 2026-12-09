import { describe, expect, it, vi } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import { Config, type KanbanConfig } from '../../src/config.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import type { Task } from '../../src/domain/types.js';
import { ConfigProvider } from '../../src/services/config-provider.js';
import { KanbanProvider } from '../../src/services/kanban-provider.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { approvedPolicyAdmission, persistFixtureAcceptanceDecision, seedV2TaskStateForDownstreamTest } from '../helpers/v2-admission-fixture.js';

describe('V2 approved docs-only verification', () => {
  it('does not require an extra ESLint adapter for an approved documentation example', async () => {
    const fixture = contractFixture();
    try {
      const ctx = new Context();
      const config = Config({ storageDir: fixture.tempDir, contracts: { v2Admission: 'acceptance' } } as KanbanConfig);
      const provider = new KanbanProvider(ctx, config, new ConfigProvider(ctx, config, fixture.tempDir));
      const artifacts = new MemoryExecutionArtifacts();
      provider.setContractArtifactStore(artifacts);
      const body = {
        ...fixture.policy.body,
        repo: { ...fixture.policy.body.repo, repoDir: fixture.tempDir },
        exactFiles: ['example.js'],
        targets: [{ id: 'target-a', text: 'Document an example', mandatory: true }],
        verificationRequirements: [{ targetId: 'target-a', layer: 'documentation', method: 'docs-only' as const, gapId: null }],
        runnerConstraints: [],
      };
      const ref = { ...fixture.policy.ref, digest: canonicalDigest(body) };
      const approval = {
        ...fixture.index.approvals.get('approval-a')!, candidateDigest: ref.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
      };
      const policy = { ...fixture.policy, ref, body, sourceRefs: [approval.id] };
      const admission = approvedPolicyAdmission(policy, approval);
      await persistFixtureAcceptanceDecision(provider.service, admission.v2Admission, artifacts);
      const chain = await provider.service.createChain({
        title: 'approved documentation', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
        executionContractVersion: 2, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
      }, 'human');
      await provider.service.appendContractEvent({ type: 'contract/policy-approved', chainId: chain.id, policy, approval }, null);
      const producer = await seedV2TaskStateForDownstreamTest(provider.service, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      });
      const item = {
        ...fixture.item, method: 'docs-only' as const, layer: 'documentation', runner: null,
        argv: [], sourceRefs: ['spec_card:example'],
        selection: { kind: 'files' as const, values: ['example.js'] },
        expectedAssertions: ['The example is documented'], evidenceRequirements: ['The example diff'],
      };
      const planBody = { ...fixture.plan.body, policyRef: ref, items: [item], constraintEvidence: [] };
      const planRef = { ...fixture.plan.ref, digest: canonicalDigest(planBody) };
      await provider.service.appendContractEvent({
        type: 'contract/plan-proposed', chainId: chain.id,
        plan: { ...fixture.plan, ref: planRef, body: planBody, sourceRefs: ['spec_card:example'] },
        producerTaskId: producer.id,
      }, producer.id);
      await provider.service.appendContractEvent({
        type: 'contract/plan-adopted', chainId: chain.id, planRef, expectedPolicyRef: ref,
        expectedPlanRef: null, basisRefs: ['pt-pass'],
        budgetSnapshot: Object.fromEntries(item.obligationIds.map(id => [id, 5])),
        obligationBindings: [{ itemId: item.id, obligationIds: item.obligationIds, basisRefs: ['approved'] }],
      }, null);
      const task = await seedV2TaskStateForDownstreamTest(provider.service, {
        chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute',
      });
      await provider.service.claimTask(task.id, 'system');
      const gate = provider as unknown as {
        trustedChangedFiles: () => Promise<{ files: string[]; baseSha: string }>;
        evaluateGateV2: (task: Task, context: unknown) => Promise<{ outcome: { kind: string; docsVerificationIds?: string[] } }>;
      };
      vi.spyOn(gate, 'trustedChangedFiles').mockResolvedValue({ files: ['example.js'], baseSha: 'a'.repeat(40) });
      const result = await gate.evaluateGateV2(task, {
        protocol: 2, taskId: task.id, taskChainId: chain.id, sessionId: task.sessionId,
        worktreeDir: fixture.tempDir, branch: 'feature', commitHash: 'b'.repeat(40),
        policyRef: ref, planRef, selectedFiles: ['example.js'],
      });
      expect(result.outcome).toMatchObject({ kind: 'ready-for-dt' });
      expect(result.outcome.docsVerificationIds).toHaveLength(1);
    } finally {
      await fixture.dispose();
    }
  });
});

describe('V2 approved automated verification', () => {
  it('uses current GREEN evidence without requiring a separate lint adapter and rejects stale inputs', async () => {
    const fixture = contractFixture();
    try {
      const ctx = new Context();
      const config = Config({ storageDir: fixture.tempDir, contracts: { v2Admission: 'acceptance' } } as KanbanConfig);
      const provider = new KanbanProvider(ctx, config, new ConfigProvider(ctx, config, fixture.tempDir));
      const commitHash = 'a'.repeat(40);
      const code = { ...fixture.code, headSha: commitHash };
      const run = { ...fixture.run, before: code, after: code };
      const task = { id: run.taskId, chainId: run.chainId, sessionId: run.sessionId, status: 'running' } as Task;
      fixture.index.plans.set(`${fixture.plan.ref.id}:${fixture.plan.ref.revision}`, fixture.plan);
      fixture.index.runs.set(run.id, run);
      fixture.index.assessments.set('assessment', {
        id: 'assessment', runId: run.id, category: 'satisfied', producer: 'system-adapter',
        failureObligationIds: [], authorTaskId: null, authorSessionId: run.sessionId,
        caseCount: 1, observedFiles: null, evidenceRefs: [], explanation: 'One case passed',
      });
      const state = { contracts: fixture.index, tasks: new Map([[task.id, task]]) };
      Object.defineProperty(provider, 'service', {
        value: {
          snapshotSync: () => state,
          currentGreenFailureBudget: () => ({ count: 0, limit: 5, reservedCount: 0 }),
        },
        configurable: true,
      });
      const gate = provider as unknown as {
        evaluateDeliveryLint: () => Promise<unknown>;
        verifyCompletionContractInputs: () => Promise<boolean>;
        contractExecutionForTool: () => Promise<{
          run: () => Promise<unknown>;
          dispose: () => Promise<void>;
        }>;
        evaluateGateV2: (task: Task, context: unknown) => Promise<{ outcome: {
          kind: string; code?: string; runRefs: string[]; completionGuard: (input: unknown) => Promise<boolean>;
        } }>;
      };
      const lint = vi.spyOn(gate, 'evaluateDeliveryLint').mockRejectedValue(new Error('lint adapter unavailable'));
      const verify = vi.spyOn(gate, 'verifyCompletionContractInputs').mockResolvedValue(true);
      const context = {
        protocol: 2, taskId: task.id, taskChainId: task.chainId, sessionId: task.sessionId,
        worktreeDir: code.worktreeDir, branch: code.branch, commitHash,
        policyRef: fixture.policy.ref, planRef: fixture.plan.ref, selectedFiles: ['tests/a.test.ts'],
      };
      const result = await gate.evaluateGateV2(task, context);
      expect(result.outcome.kind).toBe('ready-for-dt');
      expect(result.outcome.runRefs).toEqual([run.id]);
      expect(lint).not.toHaveBeenCalled();
      await expect(result.outcome.completionGuard({ ...context, chainId: task.chainId, runRefs: [run.id] })).resolves.toBe(true);
      verify.mockResolvedValue(false);
      await expect(result.outcome.completionGuard({ ...context, chainId: task.chainId, runRefs: [run.id] })).resolves.toBe(false);
      fixture.index.assessments.set('assessment', { ...fixture.index.assessments.get('assessment')!, category: 'unknown' });
      vi.spyOn(gate, 'contractExecutionForTool').mockResolvedValue({
        run: async () => ({
          ok: false, kind: 'needs-evidence', code: 'execution-unavailable',
          paths: [], evidenceRefs: [], nextAction: 'Restore the approved verification',
        }),
        dispose: async () => {},
      });
      const missing = await gate.evaluateGateV2(task, context);
      expect(missing.outcome).toMatchObject({ kind: 'needs-evidence', code: 'execution-unavailable' });
    } finally {
      await fixture.dispose();
    }
  });
});
