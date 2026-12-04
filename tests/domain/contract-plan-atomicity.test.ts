import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { canonicalDigest, type PlanBody, type PolicyBody, type Ref } from '../../src/domain/execution-contract.js';
import { approvedPolicyAdmission, createDownstreamFixtureTask, persistFixtureAcceptanceDecision } from '../helpers/v2-admission-fixture.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import type { KanbanEvent } from '../../src/domain/types.js';

const riskKeys = [
  'security-data', 'shared-contract', 'state-concurrency',
  'runtime-impact', 'unit-coupling', 'verification',
] as const;

function clearRisk(policyRef: Ref, planRef: Ref) {
  return {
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

/**
 * Records how the service persists contract events so the test can prove the
 * §4.10 requirement: "revision-approved, the matching policy/plan objects,
 * adoption, approval consumption, task rebinding and the approved checkpoint
 * must form a self-consistent state in the same batch". A plan proposal that
 * lands without its adoption leaves an orphan candidate that no reviewer ever
 * accepted, so the two must be committed together or not at all.
 */
class RecordingEventStore extends FileEventStore {
  readonly batches: Array<Array<Omit<KanbanEvent, 'seq'>>> = [];
  failPlanBatch = false;
  injectHistoricalTdd = false;
  readonly singles: Array<Omit<KanbanEvent, 'seq'>> = [];

  override async append(event: Omit<KanbanEvent, 'seq'>): Promise<KanbanEvent> {
    this.singles.push(event);
    return super.append(event);
  }

  override async appendBatch(events: Omit<KanbanEvent, 'seq'>[]): Promise<KanbanEvent[]> {
    this.batches.push(events);
    if (this.injectHistoricalTdd) {
      events = events.map(event => event.kind === 'task/completed' ? { ...event, payload: { ...event.payload, metadata: { ...(event.payload['metadata'] as object), tdd: { items: [{ greenRunRef: 'old' }] } } } } : event);
    }
    if (this.failPlanBatch && events.some(event => event.kind === 'contract/plan-proposed')) {
      this.failPlanBatch = false;
      throw new Error('injected batch failure');
    }
    return super.appendBatch(events);
  }
}

describe('v2 P plan proposal and adoption batch atomicity', () => {
  it('commits the no-PT plan proposal and its adoption in one batch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-p-plan-atomicity-'));
    const store = new RecordingEventStore(dir);
    const service = new KanbanService(
      store, undefined,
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
        title: 'v2 plan batch atomicity', ownerSessionId: 'owner', workspaceDir: dir,
        executionContractVersion: 2,
        v2Admission: admitted.v2Admission,
        approvedPolicy: admitted.approvedPolicy,
      }, 'human');
      const card = await service.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await service.approveSpecCard(card.id, 'human');
      const p = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      }, 'v');
      await service.claimTask(p.id, 'system');

      const item: PlanBody['items'][number] = {
        id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a'],
        method: 'automated', layer: 'unit', runner: 'npm', argv: ['test', '--', 'tests/a.test.ts'],
        cwd: '.', sourceRefs: ['analysis-a'],
        selection: { kind: 'files', values: ['tests/a.test.ts'] },
        expectedAssertions: ['Preserves behavior'], evidenceRequirements: ['Complete report'],
        gapId: null,
      };
      const planBody: PlanBody = {
        policyRef,
        items: [item],
        constraintEvidence: [],
        artifactRefs: [],
        bootstrap: [],
        dependencies: [],
      };
      const planRef = { id: 'plan-a', revision: 1, digest: canonicalDigest(planBody) };
      const artifactsPath = join(dir, 'openspec', 'changes', 'a');
      const delivery = {
        summary: 'plan ready',
        metadata: {
          artifacts_path: artifactsPath,
          pt_decision: { needed: false, reason: 'All six risks are clear and low-risk conditions hold.' },
          checklist_contract: {
            checklistContractVersion: 1 as const,
            artifactsPath,
            tasksPath: join(artifactsPath, 'tasks.md'),
          },
          execution_plan: (({ policyRef: _policyRef, ...rest }) => rest)(planBody),
          pt_risk: clearRisk(policyRef, planRef),
        },
        completedAt: Date.now(),
      };
      const wrongPolicy = { ...delivery, metadata: { ...delivery.metadata, execution_plan: { ...planBody, policyRef: { ...policyRef, id: 'wrong' } } } };
      await expect(service.completeTask(p.id, wrongPolicy, 'p', { boundTaskId: p.id })).rejects.toThrow(/policyRef/);
      store.failPlanBatch = true;
      await expect(service.completeTask(p.id, delivery, 'p', { boundTaskId: p.id })).rejects.toThrow('injected batch failure');
      const failed = service.snapshotSync();
      expect(failed.tasks.get(p.id)?.status).toBe('running');
      expect(failed.contracts?.active.get(chain.id)?.planRef).toBeNull();
      expect([...failed.contracts!.planProposals.values()]).toHaveLength(0);
      const recovered = new KanbanService(store, undefined, new FileEventStore<never>(join(dir, 'planning')), undefined, () => 'acceptance');
      recovered.setContractArtifactStore(artifacts);
      await recovered.completeTask(p.id, delivery, 'p', { boundTaskId: p.id });
      await expect(recovered.completeTask(p.id, delivery, 'p', { boundTaskId: p.id })).resolves.toMatchObject({ status: 'done' });
      await expect(recovered.completeTask(p.id, { ...delivery, summary: 'changed delivery' }, 'p', { boundTaskId: p.id })).rejects.toThrow();
      const another = await createDownstreamFixtureTask(recovered, { chainId: chain.id, title: 'other P', assignee: 'p', mode: 'openspec' }, 'v');
      await recovered.claimTask(another.id, 'system');
      await expect(recovered.completeTask(another.id, delivery, 'p', { boundTaskId: another.id })).rejects.toThrow();

      // The plan candidate and its adoption are one logical state change.
      const planBatches = store.batches.filter(batch =>
        batch.some(event => event.kind === 'contract/plan-proposed')
        || batch.some(event => event.kind === 'contract/plan-adopted'));
      expect(planBatches).toHaveLength(2);
      expect(planBatches[1]!.map(event => event.kind)).toEqual(
        expect.arrayContaining(['contract/plan-proposed', 'contract/plan-adopted', 'task/completed']),
      );
      // A single-event append would leave the proposal without its adoption.
      const planSingles = store.singles.filter(event =>
        event.kind === 'contract/plan-proposed' || event.kind === 'contract/plan-adopted');
      expect(planSingles).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('requires PT re-review after a failed PT review even if rework declares low risk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-p-plan-atomicity-'));
    const store = new RecordingEventStore(dir);
    const service = new KanbanService(
      store, undefined,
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
        title: 'v2 plan batch atomicity', ownerSessionId: 'owner', workspaceDir: dir,
        executionContractVersion: 2,
        v2Admission: admitted.v2Admission,
        approvedPolicy: admitted.approvedPolicy,
      }, 'human');
      const card = await service.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await service.approveSpecCard(card.id, 'human');
      const p = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      }, 'v');
      await service.claimTask(p.id, 'system');

      const item: PlanBody['items'][number] = {
        id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a'],
        method: 'automated', layer: 'unit', runner: 'npm', argv: ['test', '--', 'tests/a.test.ts'],
        cwd: '.', sourceRefs: ['analysis-a'],
        selection: { kind: 'files', values: ['tests/a.test.ts'] },
        expectedAssertions: ['Preserves behavior'], evidenceRequirements: ['Complete report'],
        gapId: null,
      };
      const planBody: PlanBody = {
        policyRef,
        items: [item],
        constraintEvidence: [],
        artifactRefs: [],
        bootstrap: [],
        dependencies: [],
      };
      const planRef = { id: 'plan-a', revision: 1, digest: canonicalDigest(planBody) };
      const artifactsPath = join(dir, 'openspec', 'changes', 'a');
      const delivery = {
        summary: 'plan ready',
        metadata: {
          artifacts_path: artifactsPath,
          pt_decision: { needed: false, reason: 'All six risks are clear and low-risk conditions hold.' },
          checklist_contract: {
            checklistContractVersion: 1 as const,
            artifactsPath,
            tasksPath: join(artifactsPath, 'tasks.md'),
          },
          execution_plan: (({ policyRef: _policyRef, ...rest }) => rest)(planBody),
          pt_risk: clearRisk(policyRef, planRef),
        },
        completedAt: Date.now(),
      };
      const first = { ...delivery, metadata: { ...delivery.metadata,
        pt_decision: { needed: true, reason: 'Concurrency requires review.' },
        pt_risk: { ...delivery.metadata.pt_risk, items: delivery.metadata.pt_risk.items.map((item, index) => index === 0 ? { ...item, status: 'hit' } : item) },
      } };
      await service.completeTask(p.id, first, 'p', { boundTaskId: p.id });
      const firstBatch = store.batches.find(batch => batch.some(event => event.kind === 'contract/plan-proposed'));
      expect(firstBatch?.map(event => event.kind)).toEqual(expect.arrayContaining(['contract/plan-proposed', 'task/completed']));
      expect(firstBatch?.some(event => event.kind === 'contract/plan-adopted')).toBe(false);
      const pt = await createDownstreamFixtureTask(service, { chainId: chain.id, title: 'PT', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
      await service.recordReview(pt.id, p.id, { verdict: 'fail', issues: [{ severity: 'high', title: 'Fix plan', detail: 'Missing detail', resolved: false }] }, 'system');
      const cycle = await service.createReworkCycle({
        sourceTaskId: p.id,
        reviewTaskId: pt.id,
        reason: 'Fix plan',
        issues: [{ severity: 'high', title: 'Fix plan', detail: 'Missing detail', resolved: false }],
        followup: {
          title: 'PT re-review', assignee: 'pt', mode: 'review-plan',
          body: 'Review the revised plan against the persisted failed-review issue.',
        },
      }, 'system');
      expect(cycle).not.toBeNull();
      const rework = cycle!.rework;
      await service.claimTask(rework.id, 'system');
      await expect(service.completeTask(rework.id, delivery, 'p', { boundTaskId: rework.id })).rejects.toThrow(/re-review/);
      expect(service.snapshotSync().contracts?.active.get(chain.id)?.planRef).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects missing false decision reason', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-p-plan-atomicity-'));
    const store = new RecordingEventStore(dir);
    const service = new KanbanService(
      store, undefined,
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
        title: 'v2 plan batch atomicity', ownerSessionId: 'owner', workspaceDir: dir,
        executionContractVersion: 2,
        v2Admission: admitted.v2Admission,
        approvedPolicy: admitted.approvedPolicy,
      }, 'human');
      const card = await service.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await service.approveSpecCard(card.id, 'human');
      const p = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      }, 'v');
      await service.claimTask(p.id, 'system');

      const item: PlanBody['items'][number] = {
        id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a'],
        method: 'automated', layer: 'unit', runner: 'npm', argv: ['test', '--', 'tests/a.test.ts'],
        cwd: '.', sourceRefs: ['analysis-a'],
        selection: { kind: 'files', values: ['tests/a.test.ts'] },
        expectedAssertions: ['Preserves behavior'], evidenceRequirements: ['Complete report'],
        gapId: null,
      };
      const planBody: PlanBody = {
        policyRef,
        items: [item],
        constraintEvidence: [],
        artifactRefs: [],
        bootstrap: [],
        dependencies: [],
      };
      const planRef = { id: 'plan-a', revision: 1, digest: canonicalDigest(planBody) };
      const artifactsPath = join(dir, 'openspec', 'changes', 'a');
      const delivery = {
        summary: 'plan ready',
        metadata: {
          artifacts_path: artifactsPath,
          pt_decision: { needed: false, reason: 'All six risks are clear and low-risk conditions hold.' },
          checklist_contract: {
            checklistContractVersion: 1 as const,
            artifactsPath,
            tasksPath: join(artifactsPath, 'tasks.md'),
          },
          execution_plan: (({ policyRef: _policyRef, ...rest }) => rest)(planBody),
          pt_risk: clearRisk(policyRef, planRef),
        },
        completedAt: Date.now(),
      };
      const changed = { ...delivery, metadata: { ...delivery.metadata, pt_decision: { needed: false, reason: '   ' } } };
      await expect(service.completeTask(p.id, changed, 'p', { boundTaskId: p.id })).rejects.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('rejects conflicting self-reported risk references', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-p-plan-atomicity-'));
    const store = new RecordingEventStore(dir);
    const service = new KanbanService(
      store, undefined,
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
        title: 'v2 plan batch atomicity', ownerSessionId: 'owner', workspaceDir: dir,
        executionContractVersion: 2,
        v2Admission: admitted.v2Admission,
        approvedPolicy: admitted.approvedPolicy,
      }, 'human');
      const card = await service.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await service.approveSpecCard(card.id, 'human');
      const p = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      }, 'v');
      await service.claimTask(p.id, 'system');

      const item: PlanBody['items'][number] = {
        id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a'],
        method: 'automated', layer: 'unit', runner: 'npm', argv: ['test', '--', 'tests/a.test.ts'],
        cwd: '.', sourceRefs: ['analysis-a'],
        selection: { kind: 'files', values: ['tests/a.test.ts'] },
        expectedAssertions: ['Preserves behavior'], evidenceRequirements: ['Complete report'],
        gapId: null,
      };
      const planBody: PlanBody = {
        policyRef,
        items: [item],
        constraintEvidence: [],
        artifactRefs: [],
        bootstrap: [],
        dependencies: [],
      };
      const planRef = { id: 'plan-a', revision: 1, digest: canonicalDigest(planBody) };
      const artifactsPath = join(dir, 'openspec', 'changes', 'a');
      const delivery = {
        summary: 'plan ready',
        metadata: {
          artifacts_path: artifactsPath,
          pt_decision: { needed: false, reason: 'All six risks are clear and low-risk conditions hold.' },
          checklist_contract: {
            checklistContractVersion: 1 as const,
            artifactsPath,
            tasksPath: join(artifactsPath, 'tasks.md'),
          },
          execution_plan: (({ policyRef: _policyRef, ...rest }) => rest)(planBody),
          pt_risk: clearRisk(policyRef, planRef),
        },
        completedAt: Date.now(),
      };
      const changed = { ...delivery, metadata: { ...delivery.metadata, pt_risk: { ...delivery.metadata.pt_risk, policyRef: { ...policyRef, id: 'wrong' } } } };
      await expect(service.completeTask(p.id, changed, 'p', { boundTaskId: p.id })).rejects.toThrow(/policyRef/);
      const wrongPlan = { ...delivery, metadata: { ...delivery.metadata, pt_risk: { ...delivery.metadata.pt_risk, planRef } } };
      await expect(service.completeTask(p.id, wrongPlan, 'p', { boundTaskId: p.id })).rejects.toThrow(/planRef/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('rejects changed P historical tdd green reference on replay', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-p-plan-atomicity-'));
    const store = new RecordingEventStore(dir);
    const service = new KanbanService(
      store, undefined,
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
        title: 'v2 plan batch atomicity', ownerSessionId: 'owner', workspaceDir: dir,
        executionContractVersion: 2,
        v2Admission: admitted.v2Admission,
        approvedPolicy: admitted.approvedPolicy,
      }, 'human');
      const card = await service.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await service.approveSpecCard(card.id, 'human');
      const p = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      }, 'v');
      await service.claimTask(p.id, 'system');

      const item: PlanBody['items'][number] = {
        id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a'],
        method: 'automated', layer: 'unit', runner: 'npm', argv: ['test', '--', 'tests/a.test.ts'],
        cwd: '.', sourceRefs: ['analysis-a'],
        selection: { kind: 'files', values: ['tests/a.test.ts'] },
        expectedAssertions: ['Preserves behavior'], evidenceRequirements: ['Complete report'],
        gapId: null,
      };
      const planBody: PlanBody = {
        policyRef,
        items: [item],
        constraintEvidence: [],
        artifactRefs: [],
        bootstrap: [],
        dependencies: [],
      };
      const planRef = { id: 'plan-a', revision: 1, digest: canonicalDigest(planBody) };
      const artifactsPath = join(dir, 'openspec', 'changes', 'a');
      const delivery = {
        summary: 'plan ready',
        metadata: {
          artifacts_path: artifactsPath,
          pt_decision: { needed: false, reason: 'All six risks are clear and low-risk conditions hold.' },
          checklist_contract: {
            checklistContractVersion: 1 as const,
            artifactsPath,
            tasksPath: join(artifactsPath, 'tasks.md'),
          },
          execution_plan: (({ policyRef: _policyRef, ...rest }) => rest)(planBody),
          pt_risk: clearRisk(policyRef, planRef),
        },
        completedAt: Date.now(),
      };
      store.injectHistoricalTdd = true;
      await service.completeTask(p.id, delivery, 'p', { boundTaskId: p.id });
      const recovered = new KanbanService(store, undefined, new FileEventStore<never>(join(dir, 'planning')), undefined, () => 'acceptance');
      const replay = { ...delivery, metadata: { ...delivery.metadata, tdd: { items: [{ greenRunRef: 'changed' }] } } };
      await expect(recovered.completeTask(p.id, replay, 'p', { boundTaskId: p.id })).rejects.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('rejects unrelated P skipping an existing PT review', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-p-plan-atomicity-'));
    const store = new RecordingEventStore(dir);
    const service = new KanbanService(
      store, undefined,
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
        title: 'v2 plan batch atomicity', ownerSessionId: 'owner', workspaceDir: dir,
        executionContractVersion: 2,
        v2Admission: admitted.v2Admission,
        approvedPolicy: admitted.approvedPolicy,
      }, 'human');
      const card = await service.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await service.approveSpecCard(card.id, 'human');
      const p = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      }, 'v');
      await service.claimTask(p.id, 'system');

      const item: PlanBody['items'][number] = {
        id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a'],
        method: 'automated', layer: 'unit', runner: 'npm', argv: ['test', '--', 'tests/a.test.ts'],
        cwd: '.', sourceRefs: ['analysis-a'],
        selection: { kind: 'files', values: ['tests/a.test.ts'] },
        expectedAssertions: ['Preserves behavior'], evidenceRequirements: ['Complete report'],
        gapId: null,
      };
      const planBody: PlanBody = {
        policyRef,
        items: [item],
        constraintEvidence: [],
        artifactRefs: [],
        bootstrap: [],
        dependencies: [],
      };
      const planRef = { id: 'plan-a', revision: 1, digest: canonicalDigest(planBody) };
      const artifactsPath = join(dir, 'openspec', 'changes', 'a');
      const delivery = {
        summary: 'plan ready',
        metadata: {
          artifacts_path: artifactsPath,
          pt_decision: { needed: false, reason: 'All six risks are clear and low-risk conditions hold.' },
          checklist_contract: {
            checklistContractVersion: 1 as const,
            artifactsPath,
            tasksPath: join(artifactsPath, 'tasks.md'),
          },
          execution_plan: (({ policyRef: _policyRef, ...rest }) => rest)(planBody),
          pt_risk: clearRisk(policyRef, planRef),
        },
        completedAt: Date.now(),
      };
      const first = { ...delivery, metadata: { ...delivery.metadata, pt_decision: { needed: true, reason: 'Needs PT' }, pt_risk: { ...delivery.metadata.pt_risk, items: delivery.metadata.pt_risk.items.map((item, index) => index === 0 ? { ...item, status: 'hit' } : item) } } };
      await service.completeTask(p.id, first, 'p', { boundTaskId: p.id });
      const pt = await createDownstreamFixtureTask(service, { chainId: chain.id, title: 'PT', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
      await service.recordReview(pt.id, p.id, { verdict: 'fail', issues: [{ severity: 'high', title: 'Fix', detail: 'Missing', resolved: false }] }, 'system');
      const another = await createDownstreamFixtureTask(service, { chainId: chain.id, title: 'other P', assignee: 'p', mode: 'openspec' }, 'v');
      await service.claimTask(another.id, 'system');
      await expect(service.completeTask(another.id, delivery, 'p', { boundTaskId: another.id })).rejects.toThrow();
      expect(service.snapshotSync().contracts?.active.get(chain.id)?.planRef).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects unrelated P skipping a pending PT decision before PT task creation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-p-plan-atomicity-'));
    const store = new RecordingEventStore(dir);
    const service = new KanbanService(
      store, undefined,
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
        title: 'v2 plan batch atomicity', ownerSessionId: 'owner', workspaceDir: dir,
        executionContractVersion: 2,
        v2Admission: admitted.v2Admission,
        approvedPolicy: admitted.approvedPolicy,
      }, 'human');
      const card = await service.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await service.approveSpecCard(card.id, 'human');
      const p = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      }, 'v');
      await service.claimTask(p.id, 'system');

      const item: PlanBody['items'][number] = {
        id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a'],
        method: 'automated', layer: 'unit', runner: 'npm', argv: ['test', '--', 'tests/a.test.ts'],
        cwd: '.', sourceRefs: ['analysis-a'],
        selection: { kind: 'files', values: ['tests/a.test.ts'] },
        expectedAssertions: ['Preserves behavior'], evidenceRequirements: ['Complete report'],
        gapId: null,
      };
      const planBody: PlanBody = {
        policyRef,
        items: [item],
        constraintEvidence: [],
        artifactRefs: [],
        bootstrap: [],
        dependencies: [],
      };
      const planRef = { id: 'plan-a', revision: 1, digest: canonicalDigest(planBody) };
      const artifactsPath = join(dir, 'openspec', 'changes', 'a');
      const delivery = {
        summary: 'plan ready',
        metadata: {
          artifacts_path: artifactsPath,
          pt_decision: { needed: false, reason: 'All six risks are clear and low-risk conditions hold.' },
          checklist_contract: {
            checklistContractVersion: 1 as const,
            artifactsPath,
            tasksPath: join(artifactsPath, 'tasks.md'),
          },
          execution_plan: (({ policyRef: _policyRef, ...rest }) => rest)(planBody),
          pt_risk: clearRisk(policyRef, planRef),
        },
        completedAt: Date.now(),
      };
      const first = { ...delivery, metadata: { ...delivery.metadata, pt_decision: { needed: true, reason: 'Needs PT' }, pt_risk: { ...delivery.metadata.pt_risk, items: delivery.metadata.pt_risk.items.map((item, index) => index === 0 ? { ...item, status: 'hit' } : item) } } };
      await service.completeTask(p.id, first, 'p', { boundTaskId: p.id });
      const recovered = new KanbanService(store, undefined, new FileEventStore<never>(join(dir, 'planning')), undefined, () => 'acceptance');
      recovered.setContractArtifactStore(artifacts);
      const another = await createDownstreamFixtureTask(recovered, { chainId: chain.id, title: 'other P', assignee: 'p', mode: 'openspec' }, 'v');
      await recovered.claimTask(another.id, 'system');
      await expect(recovered.completeTask(another.id, delivery, 'p', { boundTaskId: another.id })).rejects.toThrow(/existing PT re-review/);
      const state = recovered.snapshotSync();
      expect(state.contracts?.active.get(chain.id)?.planRef).toBeNull();
      expect(state.events.filter(event => event.chainId === chain.id && event.kind === 'contract/plan-adopted')).toHaveLength(0);
      expect(state.events.filter(event => event.taskId === another.id && event.kind === 'contract/plan-proposed')).toHaveLength(0);
      expect(state.events.filter(event => event.taskId === another.id && event.kind === 'task/completed')).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects unrelated P skipping a persisted PT decision before PT task creation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-p-plan-atomicity-'));
    const store = new RecordingEventStore(dir);
    const service = new KanbanService(
      store, undefined,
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
        title: 'v2 persisted PT decision', ownerSessionId: 'owner', workspaceDir: dir,
        executionContractVersion: 2,
        v2Admission: admitted.v2Admission,
        approvedPolicy: admitted.approvedPolicy,
      }, 'human');
      const card = await service.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await service.approveSpecCard(card.id, 'human');
      const p = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      }, 'v');
      await service.claimTask(p.id, 'system');

      const item: PlanBody['items'][number] = {
        id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a'],
        method: 'automated', layer: 'unit', runner: 'npm', argv: ['test', '--', 'tests/a.test.ts'],
        cwd: '.', sourceRefs: ['analysis-a'],
        selection: { kind: 'files', values: ['tests/a.test.ts'] },
        expectedAssertions: ['Preserves behavior'], evidenceRequirements: ['Complete report'],
        gapId: null,
      };
      const planBody: PlanBody = {
        policyRef,
        items: [item],
        constraintEvidence: [],
        artifactRefs: [],
        bootstrap: [],
        dependencies: [],
      };
      const planRef = { id: 'plan-a', revision: 1, digest: canonicalDigest(planBody) };
      const artifactsPath = join(dir, 'openspec', 'changes', 'a');
      const delivery = {
        summary: 'plan ready',
        metadata: {
          artifacts_path: artifactsPath,
          pt_decision: { needed: false, reason: 'All six risks are clear and low-risk conditions hold.' },
          checklist_contract: {
            checklistContractVersion: 1 as const,
            artifactsPath,
            tasksPath: join(artifactsPath, 'tasks.md'),
          },
          execution_plan: (({ policyRef: _policyRef, ...rest }) => rest)(planBody),
          pt_risk: clearRisk(policyRef, planRef),
        },
        completedAt: Date.now(),
      };
      const first = { ...delivery, metadata: { ...delivery.metadata, pt_decision: { needed: true, reason: 'Needs PT' }, pt_risk: { ...delivery.metadata.pt_risk, items: delivery.metadata.pt_risk.items.map((item, index) => index === 0 ? { ...item, status: 'hit' } : item) } } };
      await service.completeTask(p.id, first, 'p', { boundTaskId: p.id });
      const recovered = new KanbanService(store, undefined, new FileEventStore<never>(join(dir, 'planning')), undefined, () => 'acceptance');
      recovered.setContractArtifactStore(artifacts);
      expect([...recovered.snapshotSync().tasks.values()].some(task => task.assignee === 'pt')).toBe(false);
      const another = await createDownstreamFixtureTask(recovered, { chainId: chain.id, title: 'other P', assignee: 'p', mode: 'openspec' }, 'v');
      await recovered.claimTask(another.id, 'system');
      await expect(recovered.completeTask(another.id, delivery, 'p', { boundTaskId: another.id })).rejects.toThrow(/existing PT re-review/);
      const state = recovered.snapshotSync();
      expect(state.contracts?.active.get(chain.id)?.planRef).toBeNull();
      expect(state.events.filter(event => event.chainId === chain.id && event.kind === 'contract/plan-adopted')).toHaveLength(0);
      expect(state.events.filter(event => event.taskId === another.id && event.kind === 'contract/plan-proposed')).toHaveLength(0);
      expect(state.events.filter(event => event.taskId === another.id && event.kind === 'task/completed')).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

});

