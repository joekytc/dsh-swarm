import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import type { Task } from '../../src/domain/types.js';
import { canonicalDigest, type PlanBody, type PolicyBody, type Ref, type RiskInput } from '../../src/domain/execution-contract.js';
import { approvedPolicyAdmission, persistFixtureAcceptanceDecision } from '../helpers/v2-admission-fixture.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';

const riskKeys = [
  'security-data', 'shared-contract', 'state-concurrency',
  'runtime-impact', 'unit-coupling', 'verification',
] as const;

function clearRisk(policyRef: Ref, planRef: Ref): RiskInput {
  return {
    policyRef,
    planRef,
    items: riskKeys.map((key) => ({
      key,
      status: 'clear' as const,
      materialUnknown: false,
      basisRefs: [`fact-${key}`],
      reason: `${key} was checked against the approved scope`,
    })),
    lowRisk: {
      goalClear: true,
      localized: true,
      noSharedImpact: true,
      verificationSufficient: true,
      noImportantUnknown: true,
      reason: 'The approved goal and existing verification scope are sufficient.',
    },
  };
}

function planBodyFor(policy: { ref: Ref; body: PolicyBody }, item: PlanBody['items'][number]): PlanBody {
  return {
    policyRef: policy.ref,
    items: [item],
    constraintEvidence: [],
    artifactRefs: [],
    bootstrap: [],
    dependencies: [],
  };
}

async function createAdmittedPhaseTask(service: KanbanService, chainId: string, phase: 'p' | 'pt', title: string) {
  const target = { kind: 'orchestration' as const, chainId, phase };
  const round = await service.openRuntimeRound(target);
  const identity = await service.reserveRuntimeAttempt(target, round.id);
  await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
    roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
  });
  const createRequestId = `phase-test:${chainId}:${phase}:${title}`;
  const callId = `call:${createRequestId}`;
  const admission = await service.issuePhaseCardAdmission({
    chainId, phase, phaseRevision: 1, createRequestId, callId,
  });
  return service.createPhaseTask({
    admission, chainId, title, createRequestId, callId,
  }, 'v');
}

async function createAdmittedP(service: KanbanService, chainId: string, title: string) {
  return createAdmittedPhaseTask(service, chainId, 'p', title);
}

describe('v2 P plan production', () => {
  it.each([
    { kind: 'clear', key: 'none', needed: false },
    ...riskKeys.map(key => ({ kind: 'hit', key, needed: true })),
    ...riskKeys.map(key => ({ kind: 'unknown', key, needed: true })),
    ...['goalClear', 'localized', 'noSharedImpact', 'verificationSufficient'].map(key => ({ kind: 'insufficient', key, needed: true })),
    ...['missing-category', 'missing-basis', 'missing-reason', 'inconsistent-unknown', 'stale-policy'].map(key => ({ kind: 'invalid', key, needed: false })),
  ])('persists only an admissible P proposal: $kind / $key', async ({ kind, key, needed }) => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-p-plan-production-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    const artifacts = new MemoryExecutionArtifacts();
    service.setContractArtifactStore(artifacts);
    try {
      const policyBody: PolicyBody = {
        repo: { repoDir: dir, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
        targets: [{ id: 'target-a', text: 'Preserve behavior', mandatory: true }],
        runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
        verificationRequirements: [{ targetId: 'target-a', layer: 'unit', method: 'automated', gapId: null }],
        exactFiles: ['tests/a.test.ts'], gaps: [], featurePushRequired: false,
      };
      const policyRef = { id: 'policy-a', revision: 1, digest: canonicalDigest(policyBody) };
      const policy = { ref: policyRef, body: policyBody, previous: null, sourceRefs: ['approval-a'] };
      const approval = {
        id: 'approval-a', requestId: 'approval-request-a', candidateDigest: policyRef.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: dir },
        decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 1,
      };
      const admitted = approvedPolicyAdmission(policy, approval);
      await persistFixtureAcceptanceDecision(service, admitted.v2Admission, artifacts);
      const chain = await service.createChain({
        title: 'v2 plan producer', ownerSessionId: 'owner', workspaceDir: dir,
        executionContractVersion: 2,
        v2Admission: admitted.v2Admission,
        approvedPolicy: admitted.approvedPolicy,
      }, 'human');
      const card = await service.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await service.approveSpecCard(card.id, 'human');
      const p = await createAdmittedP(service, chain.id, 'P');
      await service.claimTask(p.id, 'system');

      const item: PlanBody['items'][number] = {
        id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a'],
        method: 'automated', layer: 'unit', runner: 'npm', argv: ['test', '--', 'tests/a.test.ts'],
        cwd: '.', sourceRefs: ['analysis-a'],
        selection: { kind: 'files', values: ['tests/a.test.ts'] },
        expectedAssertions: ['Preserves behavior'], evidenceRequirements: ['Complete report'],
        gapId: null,
      };
      const planBody = planBodyFor(policy, item);
      const planRef = { id: 'plan-' + p.id, revision: 1, digest: canonicalDigest(planBody) };
      const plan = { ref: planRef, body: planBody, previous: null, sourceRefs: ['analysis-a'] };
      const artifactsPath = join(dir, 'openspec', 'changes', 'a');
      const checklistContract = {
        checklistContractVersion: 1 as const,
        artifactsPath,
        tasksPath: join(artifactsPath, 'tasks.md'),
      };

      const risk = clearRisk(policyRef, planRef);
      expect(risk.items.map(item => item.key)).toEqual(riskKeys);
      expect(Object.keys(risk.lowRisk)).toEqual([
        'goalClear', 'localized', 'noSharedImpact', 'verificationSufficient', 'noImportantUnknown', 'reason',
      ]);
      if (kind === 'hit' || kind === 'unknown') {
        risk.items = risk.items.map(item => item.key === key
          ? { ...item, status: kind === 'hit' ? 'hit' : 'unknown', materialUnknown: kind === 'unknown' }
          : item);
        risk.lowRisk = { ...risk.lowRisk, noImportantUnknown: kind !== 'unknown' };
      }
      if (kind === 'insufficient') risk.lowRisk = { ...risk.lowRisk, [key]: false };
      if (key === 'missing-category') risk.items = risk.items.slice(0, -1);
      if (key === 'missing-basis') risk.items = risk.items.map((item, i) => i === 0 ? { ...item, basisRefs: [] } : item);
      if (key === 'missing-reason') risk.lowRisk = { ...risk.lowRisk, reason: '' };
      if (key === 'inconsistent-unknown') risk.lowRisk = { ...risk.lowRisk, noImportantUnknown: false };
      if (key === 'stale-policy') risk.policyRef = { ...policyRef, revision: 2 };
      const handoff = {
        summary: 'plan ready; implementationPackageCount=3; directories=2; alternatives=2; specs/spec.md=3; tasks=8',

        metadata: {
          artifacts_path: artifactsPath,
          pt_decision: { needed, reason: 'Risk declarations and low-risk sufficiency determine this result.' },
          checklist_contract: checklistContract,
          execution_plan: planBody,
          pt_risk: risk,
        },
        completedAt: Date.now(),
      };
      if (kind === 'invalid') {
        await expect(service.completeTask(p.id, handoff, 'p', { boundTaskId: p.id })).rejects.toThrow();
        const rejected = service.snapshotSync();
        expect(rejected.tasks.get(p.id)?.status).toBe('running');
        expect([...rejected.contracts!.planProposals.values()]).toEqual([]);
        expect(rejected.events.filter(event => event.kind === 'task/completed' && event.taskId === p.id)).toEqual([]);
        return;
      }
      await service.completeTask(p.id, handoff, 'p', { boundTaskId: p.id });

      const state = service.snapshotSync();
      const proposal = [...(state.contracts?.planProposals.values() ?? [])]
        .find(value => value.chainId === chain.id);
      expect(proposal).toBeDefined();
      expect(proposal?.producerTaskId).toBe(p.id);
      expect(proposal?.plan.ref.digest).toBe(canonicalDigest(planBody));
      expect(proposal?.plan.ref.revision).toBe(1);
      expect(proposal?.plan.body).toEqual(planBody);
      expect(state.handoffs.get(p.id)?.metadata['pt_decision']).toMatchObject({ needed });
      expect(state.contracts!.active.get(chain.id)?.planRef).toEqual(needed ? null : planRef);
      const replayed = new KanbanService(new FileEventStore(dir)).snapshotSync();
      expect(replayed.contracts!.active.get(chain.id)?.planRef).toEqual(needed ? null : planRef);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('adopts the exact proposed plan only after the matching PT review is accepted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-p-plan-adoption-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    const artifacts = new MemoryExecutionArtifacts();
    service.setContractArtifactStore(artifacts);
    try {
      const policyBody: PolicyBody = {
        repo: { repoDir: dir, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
        targets: [{ id: 'target-a', text: 'Preserve behavior', mandatory: true }],
        runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
        verificationRequirements: [{ targetId: 'target-a', layer: 'unit', method: 'automated', gapId: null }],
        exactFiles: ['tests/a.test.ts'], gaps: [], featurePushRequired: false,
      };
      const policyRef = { id: 'policy-a', revision: 1, digest: canonicalDigest(policyBody) };
      const policy = { ref: policyRef, body: policyBody, previous: null, sourceRefs: ['approval-a'] };
      const approval = {
        id: 'approval-a', requestId: 'approval-request-a', candidateDigest: policyRef.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: dir },
        decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 1,
      };
      const admitted = approvedPolicyAdmission(policy, approval);
      await persistFixtureAcceptanceDecision(service, admitted.v2Admission, artifacts);
      const chain = await service.createChain({
        title: 'v2 plan adoption', ownerSessionId: 'owner', workspaceDir: dir,
        executionContractVersion: 2,
        v2Admission: admitted.v2Admission,
        approvedPolicy: admitted.approvedPolicy,
      }, 'human');
      const card = await service.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await service.approveSpecCard(card.id, 'human');
      const p = await createAdmittedP(service, chain.id, 'P');
      await service.claimTask(p.id, 'system');

      const item: PlanBody['items'][number] = {
        id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a'],
        method: 'automated', layer: 'unit', runner: 'npm', argv: ['test', '--', 'tests/a.test.ts'],
        cwd: '.', sourceRefs: ['analysis-a'],
        selection: { kind: 'files', values: ['tests/a.test.ts'] },
        expectedAssertions: ['Preserves behavior'], evidenceRequirements: ['Complete report'],
        gapId: null,
      };
      const planBody = planBodyFor(policy, item);
      const planRef = { id: 'plan-' + p.id, revision: 1, digest: canonicalDigest(planBody) };
      const artifactsPath = join(dir, 'openspec', 'changes', 'a');
      const risk = clearRisk(policyRef, planRef);
      const hitRisk = {
        ...risk,
        items: risk.items.map(entry => entry.key === 'shared-contract'
          ? { ...entry, status: 'hit' as const, reason: 'shared contract changes' }
          : entry),
      };
      const handoff = {
        summary: 'plan ready',
        metadata: {
          artifacts_path: artifactsPath,
          pt_decision: { needed: true, reason: 'shared-contract risk was hit' },
          checklist_contract: {
            checklistContractVersion: 1 as const,
            artifactsPath,
            tasksPath: join(artifactsPath, 'tasks.md'),
          },
          execution_plan: planBody,
          pt_risk: hitRisk,
        },
        completedAt: Date.now(),
      };
      await service.completeTask(p.id, handoff, 'p', { boundTaskId: p.id });
      const proposed = [...(service.snapshotSync().contracts?.planProposals.values() ?? [])]
        .find(value => value.chainId === chain.id);
      expect(proposed).toBeDefined();
      const proposalRef = proposed!.plan.ref;

      const pt = await createAdmittedPhaseTask(service, chain.id, 'pt', 'PT');
      await service.claimTask(pt.id, 'system');

      const resultArtifact = await artifacts.putJson({
        version: 1, kind: 'v2-contract-review-result',
        review: {
          target: {
            kind: 'plan', taskId: p.id, policyRef, planRef: proposalRef,
          },
          verdict: 'pass', acceptance: 'accepted', evidenceRefs: ['analysis-a'],
          gaps: [], issues: [],
        },
      });
      await service.appendContractEvent({
        type: 'contract/review-recorded',
        chainId: chain.id,
        review: {
          reviewTaskId: pt.id,
          target: { kind: 'plan', taskId: p.id, policyRef, planRef: proposalRef },
          result: resultArtifact,
          reasonKind: 'accepted',
        },
      }, pt.id);

      const adopted = await service.adoptProposedPlan(chain.id, pt.id);
      expect(adopted).toBe(true);
      const state = service.snapshotSync();
      expect(state.contracts?.active.get(chain.id)?.planRef).toEqual(proposalRef);
      expect(state.contracts?.budgetLimits.get(`${chain.id}:obligation-a`)).toBe(5);
      expect(state.contracts?.obligationBindings.get(
        `${chain.id}:${proposalRef.id}:${proposalRef.revision}:item-a`,
      )).toMatchObject({ itemId: 'item-a', obligationIds: ['obligation-a'] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses adoption when the review is not accepted for the exact proposal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-p-plan-adoption-refusal-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    const artifacts = new MemoryExecutionArtifacts();
    service.setContractArtifactStore(artifacts);
    try {
      const policyBody: PolicyBody = {
        repo: { repoDir: dir, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
        targets: [{ id: 'target-a', text: 'Preserve behavior', mandatory: true }],
        runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
        verificationRequirements: [{ targetId: 'target-a', layer: 'unit', method: 'automated', gapId: null }],
        exactFiles: ['tests/a.test.ts'], gaps: [], featurePushRequired: false,
      };
      const policyRef = { id: 'policy-a', revision: 1, digest: canonicalDigest(policyBody) };
      const policy = { ref: policyRef, body: policyBody, previous: null, sourceRefs: ['approval-a'] };
      const approval = {
        id: 'approval-a', requestId: 'approval-request-a', candidateDigest: policyRef.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: dir },
        decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 1,
      };
      const admitted = approvedPolicyAdmission(policy, approval);
      await persistFixtureAcceptanceDecision(service, admitted.v2Admission, artifacts);
      const chain = await service.createChain({
        title: 'v2 plan adoption refusal', ownerSessionId: 'owner', workspaceDir: dir,
        executionContractVersion: 2,
        v2Admission: admitted.v2Admission,
        approvedPolicy: admitted.approvedPolicy,
      }, 'human');
      const card = await service.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await service.approveSpecCard(card.id, 'human');
      const p = await createAdmittedP(service, chain.id, 'P');
      await service.claimTask(p.id, 'system');

      const item: PlanBody['items'][number] = {
        id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a'],
        method: 'automated', layer: 'unit', runner: 'npm', argv: ['test', '--', 'tests/a.test.ts'],
        cwd: '.', sourceRefs: ['analysis-a'],
        selection: { kind: 'files', values: ['tests/a.test.ts'] },
        expectedAssertions: ['Preserves behavior'], evidenceRequirements: ['Complete report'],
        gapId: null,
      };
      const planBody = planBodyFor(policy, item);
      const planRef = { id: 'plan-' + p.id, revision: 1, digest: canonicalDigest(planBody) };
      const artifactsPath = join(dir, 'openspec', 'changes', 'a');
      const risk = clearRisk(policyRef, planRef);
      await service.completeTask(p.id, {
        summary: 'plan ready',
        metadata: {
          artifacts_path: artifactsPath,
          pt_decision: { needed: true, reason: 'shared-contract risk was hit' },
          checklist_contract: {
            checklistContractVersion: 1 as const,
            artifactsPath,
            tasksPath: join(artifactsPath, 'tasks.md'),
          },
          execution_plan: planBody,
          pt_risk: {
            ...risk,
            items: risk.items.map(entry => entry.key === 'shared-contract'
              ? { ...entry, status: 'hit' as const, reason: 'shared contract changes' }
              : entry),
          },
        },
        completedAt: Date.now(),
      }, 'p', { boundTaskId: p.id });
      const proposal = [...(service.snapshotSync().contracts?.planProposals.values() ?? [])]
        .find(value => value.chainId === chain.id);
      expect(proposal).toBeDefined();

      const pt = await createAdmittedPhaseTask(service, chain.id, 'pt', 'PT');
      await service.claimTask(pt.id, 'system');
      const resultArtifact = await artifacts.putJson({
        version: 1, kind: 'v2-contract-review-result',
        review: {
          target: { kind: 'plan', taskId: p.id, policyRef, planRef: proposal!.plan.ref },
          verdict: 'fail', acceptance: 'rejected', evidenceRefs: ['analysis-a'],
          gaps: [], issues: [],
        },
      });
      await service.appendContractEvent({
        type: 'contract/review-recorded',
        chainId: chain.id,
        review: {
          reviewTaskId: pt.id,
          target: { kind: 'plan', taskId: p.id, policyRef, planRef: proposal!.plan.ref },
          result: resultArtifact,
          reasonKind: 'plan-failure',
        },
      }, pt.id);

      await expect(service.adoptProposedPlan(chain.id, pt.id))
        .rejects.toThrow(/accepted PT review/);
      expect(service.snapshotSync().contracts?.active.get(chain.id)?.planRef).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('adopts the plan from the compliant P itself when no PT is required', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-p-plan-no-pt-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    const artifacts = new MemoryExecutionArtifacts();
    service.setContractArtifactStore(artifacts);
    try {
      const policyBody: PolicyBody = {
        repo: { repoDir: dir, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
        targets: [{ id: 'target-a', text: 'Preserve behavior', mandatory: true }],
        runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
        verificationRequirements: [{ targetId: 'target-a', layer: 'unit', method: 'automated', gapId: null }],
        exactFiles: ['tests/a.test.ts'], gaps: [], featurePushRequired: false,
      };
      const policyRef = { id: 'policy-a', revision: 1, digest: canonicalDigest(policyBody) };
      const policy = { ref: policyRef, body: policyBody, previous: null, sourceRefs: ['approval-a'] };
      const approval = {
        id: 'approval-a', requestId: 'approval-request-a', candidateDigest: policyRef.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: dir },
        decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 1,
      };
      const admitted = approvedPolicyAdmission(policy, approval);
      await persistFixtureAcceptanceDecision(service, admitted.v2Admission, artifacts);
      const chain = await service.createChain({
        title: 'v2 plan without PT', ownerSessionId: 'owner', workspaceDir: dir,
        executionContractVersion: 2,
        v2Admission: admitted.v2Admission,
        approvedPolicy: admitted.approvedPolicy,
      }, 'human');
      const card = await service.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await service.approveSpecCard(card.id, 'human');
      const p = await createAdmittedP(service, chain.id, 'P');
      await service.claimTask(p.id, 'system');

      const item: PlanBody['items'][number] = {
        id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a'],
        method: 'automated', layer: 'unit', runner: 'npm', argv: ['test', '--', 'tests/a.test.ts'],
        cwd: '.', sourceRefs: ['analysis-a'],
        selection: { kind: 'files', values: ['tests/a.test.ts'] },
        expectedAssertions: ['Preserves behavior'], evidenceRequirements: ['Complete report'],
        gapId: null,
      };
      const planBody = planBodyFor(policy, item);
      const planRef = { id: 'plan-' + p.id, revision: 1, digest: canonicalDigest(planBody) };
      const artifactsPath = join(dir, 'openspec', 'changes', 'a');
      await service.completeTask(p.id, {
        summary: 'plan ready',
        metadata: {
          artifacts_path: artifactsPath,
          pt_decision: { needed: false, reason: 'All six risks are clear and low-risk conditions hold.' },
          checklist_contract: {
            checklistContractVersion: 1 as const,
            artifactsPath,
            tasksPath: join(artifactsPath, 'tasks.md'),
          },
          execution_plan: planBody,
          pt_risk: clearRisk(policyRef, planRef),
        },
        completedAt: Date.now(),
      }, 'p', { boundTaskId: p.id });

      const state = service.snapshotSync();
      expect(state.contracts?.active.get(chain.id)?.planRef).not.toBeNull();
      expect(state.contracts?.budgetLimits.get(`${chain.id}:obligation-a`)).toBe(5);
      const adopted = state.events.find(event => event.kind === 'contract/plan-adopted');
      expect(adopted).toBeDefined();
      expect((adopted?.payload['basisRefs'] as string[] | undefined) ?? [])
        .toContain(`p-completed:${p.id}`);
      expect(state.events.filter(event => event.kind === 'contract/plan-proposed')).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a rework P that declares no PT after a PT card already exists on the chain', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-p-rework-pt-bypass-'));
    const eventStore = new FileEventStore(dir);
    let service = new KanbanService(
      eventStore, undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    const artifacts = new MemoryExecutionArtifacts();
    service.setContractArtifactStore(artifacts);
    try {
      const policyBody: PolicyBody = {
        repo: { repoDir: dir, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
        targets: [{ id: 'target-a', text: 'Preserve behavior', mandatory: true }],
        runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
        verificationRequirements: [{ targetId: 'target-a', layer: 'unit', method: 'automated', gapId: null }],
        exactFiles: ['tests/a.test.ts'], gaps: [], featurePushRequired: false,
      };
      const policyRef = { id: 'policy-a', revision: 1, digest: canonicalDigest(policyBody) };
      const policy = { ref: policyRef, body: policyBody, previous: null, sourceRefs: ['approval-a'] };
      const approval = {
        id: 'approval-a', requestId: 'approval-request-a', candidateDigest: policyRef.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: dir },
        decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 1,
      };
      const admitted = approvedPolicyAdmission(policy, approval);
      await persistFixtureAcceptanceDecision(service, admitted.v2Admission, artifacts);
      const chain = await service.createChain({
        title: 'v2 P rework cannot skip PT', ownerSessionId: 'owner', workspaceDir: dir,
        executionContractVersion: 2,
        v2Admission: admitted.v2Admission,
        approvedPolicy: admitted.approvedPolicy,
      }, 'human');
      const card = await service.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await service.approveSpecCard(card.id, 'human');

      // Seed pre-existing chain facts; this test isolates the completion guard.
      const seededTask = (id: string, title: string, assignee: 'p' | 'pt', mode: 'openspec' | 'review-plan'): Task => ({
        id, chainId: chain.id, title, body: '', assignee, status: 'todo', mode, priority: 1,
        parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [], sessionId: 'kbn-' + id,
        reworkOfTaskId: assignee === 'p' ? 'previous-p' : null, resumeSessionId: null,
        reviewAttempt: 1, reviewStatus: 'not-required',
      });
      const existingPt = seededTask('existing-pt', 'PT', 'pt', 'review-plan');
      const p = seededTask('p-rework', 'P rework', 'p', 'openspec');
      await eventStore.appendBatch([
        { chainId: chain.id, taskId: existingPt.id, kind: 'task/created', payload: { ...existingPt }, author: 'v', at: Date.now() },
        { chainId: chain.id, taskId: p.id, kind: 'task/created', payload: { ...p }, author: 'v', at: Date.now() },
      ]);
      service = new KanbanService(
        eventStore, undefined,
        new FileEventStore<never>(join(dir, 'planning')),
        undefined, () => 'acceptance',
      );
      service.setContractArtifactStore(artifacts);
      await service.claimTask(p.id, 'system');
      const item: PlanBody['items'][number] = {
        id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a'],
        method: 'automated', layer: 'unit', runner: 'npm', argv: ['test', '--', 'tests/a.test.ts'],
        cwd: '.', sourceRefs: ['analysis-a'],
        selection: { kind: 'files', values: ['tests/a.test.ts'] },
        expectedAssertions: ['Preserves behavior'], evidenceRequirements: ['Complete report'],
        gapId: null,
      };
      const planBody = planBodyFor(policy, item);
      const planRef = { id: 'plan-' + p.id, revision: 1, digest: canonicalDigest(planBody) };
      const artifactsPath = join(dir, 'openspec', 'changes', 'a');
      const handoff = {
        summary: 'plan ready',
        metadata: {
          artifacts_path: artifactsPath,
          pt_decision: { needed: false, reason: 'The rework looks low risk.' },
          checklist_contract: {
            checklistContractVersion: 1 as const,
            artifactsPath,
            tasksPath: join(artifactsPath, 'tasks.md'),
          },
          execution_plan: planBody,
          pt_risk: clearRisk(policyRef, planRef),
        },
        completedAt: Date.now(),
      };
      // A rework P may not drop the PT that this chain already requires.
      await expect(service.completeTask(p.id, handoff, 'p', { boundTaskId: p.id }))
        .rejects.toThrow(/existing PT re-review/);
      const state = service.snapshotSync();
      expect(state.tasks.get(p.id)?.status).toBe('running');
      expect([...(state.contracts?.planProposals.values() ?? [])]).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses the P rework card created by a failed PT review when it declares no PT', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-p-rework-after-pt-fail-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    const artifacts = new MemoryExecutionArtifacts();
    service.setContractArtifactStore(artifacts);
    try {
      const policyBody: PolicyBody = {
        repo: { repoDir: dir, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
        targets: [{ id: 'target-a', text: 'Preserve behavior', mandatory: true }],
        runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
        verificationRequirements: [{ targetId: 'target-a', layer: 'unit', method: 'automated', gapId: null }],
        exactFiles: ['tests/a.test.ts'], gaps: [], featurePushRequired: false,
      };
      const policyRef = { id: 'policy-a', revision: 1, digest: canonicalDigest(policyBody) };
      const policy = { ref: policyRef, body: policyBody, previous: null, sourceRefs: ['approval-a'] };
      const approval = {
        id: 'approval-a', requestId: 'approval-request-a', candidateDigest: policyRef.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: dir },
        decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 1,
      };
      const admitted = approvedPolicyAdmission(policy, approval);
      await persistFixtureAcceptanceDecision(service, admitted.v2Admission, artifacts);
      const chain = await service.createChain({
        title: 'v2 P rework after PT failure', ownerSessionId: 'owner', workspaceDir: dir,
        executionContractVersion: 2,
        v2Admission: admitted.v2Admission,
        approvedPolicy: admitted.approvedPolicy,
      }, 'human');
      const card = await service.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await service.approveSpecCard(card.id, 'human');

      const item: PlanBody['items'][number] = {
        id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a'],
        method: 'automated', layer: 'unit', runner: 'npm', argv: ['test', '--', 'tests/a.test.ts'],
        cwd: '.', sourceRefs: ['analysis-a'],
        selection: { kind: 'files', values: ['tests/a.test.ts'] },
        expectedAssertions: ['Preserves behavior'], evidenceRequirements: ['Complete report'],
        gapId: null,
      };
      const planBody = planBodyFor(policy, item);
      const artifactsPath = join(dir, 'openspec', 'changes', 'a');
      const checklistContract = {
        checklistContractVersion: 1 as const,
        artifactsPath,
        tasksPath: join(artifactsPath, 'tasks.md'),
      };
      // First P: the shared-contract risk requires PT, so only a proposal lands.
      const p = await createAdmittedP(service, chain.id, 'P');
      await service.claimTask(p.id, 'system');
      // The service owns the plan reference; the risk declaration must match it.
      const planRef = { id: 'plan-' + p.id, revision: 1, digest: canonicalDigest(planBody) };
      const risky = clearRisk(policyRef, planRef);
      risky.items = risky.items.map(entry => entry.key === 'shared-contract'
        ? { ...entry, status: 'hit' as const, materialUnknown: false }
        : entry);
      await service.completeTask(p.id, {
        summary: 'plan ready',
        metadata: {
          artifacts_path: artifactsPath,
          pt_decision: { needed: true, reason: 'shared-contract risk requires PT.' },
          checklist_contract: checklistContract,
          execution_plan: planBody,
          pt_risk: risky,
        },
        completedAt: Date.now(),
      }, 'p', { boundTaskId: p.id });
      expect(service.snapshotSync().contracts?.active.get(chain.id)?.planRef).toBeNull();

      // The PT review fails; the system creates the P rework card.
      const pt = await createAdmittedPhaseTask(service, chain.id, 'pt', 'PT');
      const failure = {
        verdict: 'fail' as const,
        issues: [{ severity: 'high' as const, title: 'plan gap', detail: 'missing step', resolved: false }],
      };
      await service.recordReview(pt.id, p.id, failure, 'system');
      const cycle = await service.createReworkCycle({
        sourceTaskId: p.id, reviewTaskId: pt.id, reason: 'review failed', issues: failure.issues,
        followup: { title: '计划复审', assignee: 'pt', mode: 'review-plan', body: 'recheck' },
      }, 'system');
      expect(cycle).not.toBeNull();
      const rework = cycle!.rework;
      expect(rework.reworkReviewTaskId).toBe(pt.id);
      await service.claimTask(rework.id, 'system');

      // The rework P may not drop the PT that failed it.
      const reworkPlanBody = { ...planBody, items: [{ ...item, id: 'item-b' }] };
      const reworkPlanRef = { id: 'plan-' + rework.id, revision: 1, digest: canonicalDigest(reworkPlanBody) };
      await expect(service.completeTask(rework.id, {
        summary: 'plan ready after rework',
        metadata: {
          artifacts_path: artifactsPath,
          pt_decision: { needed: false, reason: 'The rework looks low risk.' },
          checklist_contract: checklistContract,
          execution_plan: reworkPlanBody,
          pt_risk: clearRisk(policyRef, reworkPlanRef),
        },
        completedAt: Date.now(),
      }, 'p', { boundTaskId: rework.id })).rejects.toThrow(/existing PT re-review/);
      const state = service.snapshotSync();
      expect(state.tasks.get(rework.id)?.status).toBe('running');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
