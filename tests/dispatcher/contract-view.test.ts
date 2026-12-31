import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyContractEvent, emptyContractIndex } from '../../src/domain/contract-projection.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import type { ContractIndex, PlanBody, PolicyBody } from '../../src/domain/execution-contract.js';
import type { BoardState, Task } from '../../src/domain/types.js';
import { emptyRuntimeIndex } from '../../src/domain/runtime-execution.js';
import { resolveReviewDeliveryContext, resolveRoleContractView } from '../../src/dispatcher/contract-view.js';
import { currentReviewDeliveryCommit, selectCurrentReviewEvidence } from '../../src/domain/current-review-evidence.js';
import { renderCardFacts, renderRoleContract, renderSnapshotAction, renderTurnDelta } from '../../src/dispatcher/contract-context.js';
import { buildContext } from '../../src/dispatcher/task-context.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { resolveContract } from '../../src/domain/contract-policy.js';
import { project } from '../../src/domain/projection.js';
import { reviewTask, taskCreatedEvent, contractReviewEvent, reviewFailureFacts } from '../helpers/contract-review-flow-fixture.js';
import { validateV2RoleDelivery } from '../../src/domain/role-contract.js';
import { validateReviewEvidence } from '../../src/domain/review-evidence.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { MemoryReviewArtifacts } from '../helpers/contract-review-completion-fixture.js';

function adoptedIndex(policyOverrides?: Partial<PolicyBody>): { chainId: string; index: ContractIndex; pTaskId: string; fixture: ReturnType<typeof contractFixture> } {
  const fixture = contractFixture();
  const pTaskId = 't_contract_p';
  const policyBody = policyOverrides ? { ...fixture.policy.body, ...policyOverrides } : fixture.policy.body;
  const policyRef = policyOverrides
    ? { ...fixture.policy.ref, digest: canonicalDigest(policyBody) }
    : fixture.policy.ref;
  const policy = policyOverrides ? { ...fixture.policy, ref: policyRef, body: policyBody } : fixture.policy;
  const planBody = policyOverrides ? {
    ...fixture.plan.body,
    policyRef,
    constraintEvidence: policyBody.runnerConstraints.map((_, constraintIndex) => ({
      constraintIndex, sourceRefs: ['package.json'], explanation: 'Source-backed project test policy.',
    })),
  } : fixture.plan.body;
  const planRef = policyOverrides ? { ...fixture.plan.ref, digest: canonicalDigest(planBody) } : fixture.plan.ref;
  const plan = policyOverrides ? { ...fixture.plan, ref: planRef, body: planBody } : fixture.plan;
  const approval = { ...fixture.index.approvals.get('approval-a')!, candidateDigest: policyRef.digest };
  let index = applyContractEvent(emptyContractIndex(), {
    type: 'contract/policy-approved',
    chainId: fixture.chainId,
    policy,
    approval,
  });
  index = applyContractEvent(index, {
    type: 'contract/plan-proposed',
    chainId: fixture.chainId,
    plan,
    producerTaskId: pTaskId,
  });
  index = applyContractEvent(index, {
    type: 'contract/plan-adopted',
    chainId: fixture.chainId,
    planRef,
    expectedPolicyRef: policyRef,
    expectedPlanRef: null,
    basisRefs: ['pt-pass'],
    budgetSnapshot: { 'obligation-a': 5 },
    obligationBindings: [{
      itemId: fixture.item.id,
      obligationIds: fixture.item.obligationIds,
      basisRefs: ['approved-obligation'],
    }],
  });
  return { chainId: fixture.chainId, index, pTaskId, fixture };
}

function task(id: string, chainId: string, assignee: Task['assignee'], mode: Task['mode'], parents: string[] = []): Task {
  return {
    id, chainId, title: id, body: '', assignee, mode,
    status: 'running', priority: 1, parents, children: [],
    createdBy: 'v', attempts: 0, heartbeats: [],
    sessionId: `kbn-${id}`, reworkOfTaskId: null,
    resumeSessionId: null, reviewAttempt: 0,
    reviewStatus: 'not-required', capabilities: null,
  };
}

function stateWith(index: ContractIndex, tasks: Task[], pTaskId: string): BoardState {
  const openTask = tasks[0]!;
  return {
    chains: new Map([[
      openTask.chainId,
      {
        id: openTask.chainId,
        title: 'contract',
        status: 'executing',
        rootTaskId: null,
        specCardId: null,
        ownerSessionId: 'owner',
        workspaceDir: mkdtempSync(join(tmpdir(), 'contract-view-state-')),
        checklistContractVersion: 1,
        executionContractVersion: 2,
        capabilities: null,
        createdAt: 1,
      },
    ]]),
    tasks: new Map(tasks.map(value => [value.id, value])),
    specCards: new Map(),
    handoffs: new Map(),
    auditWarnings: new Map(),
    runtime: emptyRuntimeIndex(),
    events: [
      {
        seq: 1,
        chainId: openTask.chainId,
        taskId: pTaskId,
        kind: 'task/created',
        payload: {},
        author: 'v',
        at: 1,
      },
    ],
    contracts: index,
  };
}



function completeRunCode(f: ReturnType<typeof contractFixture>) {
  const inputs = [f.run.stdout];
  return {
    ...f.code, inputs, inputCoverage: 'complete' as const,
    inputDigest: canonicalDigest({
      repo: f.code.repo, worktreeDir: f.code.worktreeDir, branch: f.code.branch,
      inputs, inputCoverage: 'complete',
    }),
  };
}


function pushRecordedReview(state: BoardState, reviewTaskId: string): void {
  const review = state.contracts!.reviews.get(reviewTaskId)!;
  const chainId = state.tasks.get(reviewTaskId)?.chainId ?? [...state.chains.keys()][0]!;
  const seq = state.events.length + 1;
  state.events.push({ seq, chainId, taskId: reviewTaskId, kind: 'contract/review-recorded',
    payload: { chainId, review }, author: 'system', at: seq });
}

function bindDeliveryHandoff(state: BoardState, d: Task, code: { headSha: string | null; worktreeDir: string; branch: string }): void {
  state.handoffs.set(d.id, {
    summary: 'delivered', completedAt: 1,
    metadata: { commit_hash: code.headSha, worktree_dir: code.worktreeDir, branch: code.branch },
  });
}

function appendSatisfiedAssessment(
  state: BoardState,
  run: ContractIndex['runs'] extends Map<string, infer R> ? R : never,
  suffix: string,
): void {
  state.contracts!.assessments.set(`assessment-${suffix}`, {
    id: `assessment-${suffix}`,
    runId: run.id,
    category: 'satisfied',
    producer: 'system-adapter',
    failureObligationIds: [],
    authorTaskId: null,
    authorSessionId: run.sessionId,
    caseCount: 1,
    observedFiles: [],
    evidenceRefs: [],
    explanation: 'current delivery is satisfied',
  });
}

describe('production role contract view resolver', () => {
  it('shows D docs-only verification state without conflating it with a command run', async () => {
    const f = contractFixture();
    const policyBody: PolicyBody = {
      ...f.policy.body,
      verificationRequirements: f.policy.body.verificationRequirements.map(requirement => ({
        ...requirement, layer: 'documentation', method: 'docs-only' as const,
      })),
    };
    const approval = { ...f.index.approvals.get('approval-a')!, candidateDigest: canonicalDigest(policyBody) };
    const policy = { ...f.policy, body: policyBody, ref: { ...f.policy.ref, digest: canonicalDigest(policyBody) } };
    const item = { ...f.item, method: 'docs-only' as const, layer: 'documentation', runner: null, argv: [] };
    const planBody: PlanBody = { ...f.plan.body, policyRef: policy.ref, items: [item] };
    const plan = { ...f.plan, body: planBody, ref: { ...f.plan.ref, digest: canonicalDigest(planBody) } };
    let index = applyContractEvent(emptyContractIndex(), { type: 'contract/policy-approved', chainId: f.chainId, policy, approval });
    index = applyContractEvent(index, { type: 'contract/plan-proposed', chainId: f.chainId, plan, producerTaskId: 't_contract_p' });
    index = applyContractEvent(index, { type: 'contract/plan-adopted', chainId: f.chainId, planRef: plan.ref,
      expectedPolicyRef: policy.ref, expectedPlanRef: null, basisRefs: ['pt-pass'], budgetSnapshot: { 'obligation-a': 5 },
      obligationBindings: [{ itemId: item.id, obligationIds: item.obligationIds, basisRefs: ['approved'] }] });
    const developer = task('t_d_docs', f.chainId, 'd', 'execute');
    const state = stateWith(index, [developer], 't_contract_p');
    const delivery = () => {
      const resolved = resolveRoleContractView(state, developer, true);
      if (!resolved.ok) throw new Error(resolved.code);
      return resolved.view.delivery.map(value => value.text).join('\n');
    };
    try {
      expect(delivery()).toContain('DOCS item=item-a status=missing');
      index.docsVerifications.set('docs-verify', {
        id: 'docs-verify', chainId: f.chainId, taskId: developer.id, sessionId: developer.sessionId,
        policyRef: policy.ref, planRef: plan.ref, itemId: item.id, category: 'satisfied',
        changedFiles: ['README.md'], approvedFiles: ['README.md'], expectedAssertions: ['Badge updated'],
        commitHash: 'a'.repeat(40), baseSha: 'b'.repeat(40), evidenceRefs: [], explanation: 'within scope',
      });
      expect(delivery()).toContain('DOCS item=item-a recordId=docs-verify category=satisfied');
    } finally {
      await f.dispose();
      rmSync(state.chains.get(f.chainId)!.workspaceDir!, { recursive: true, force: true });
    }
  });

  it.each([false, true])('shows only this D card’s active GREEN facts and unresolved requests (resume=%s)', async resume => {
    const { chainId, index, pTaskId, fixture } = adoptedIndex();
    const developer = task('developer', chainId, 'd', 'execute');
    const state = stateWith(index, [developer], pTaskId);
    const render = () => {
      const resolved = resolveRoleContractView(state, developer, resume);
      if (!resolved.ok) throw new Error(resolved.code);
      const options = { resume, task: developer };
      expect(renderTurnDelta(resolved.view, { ...options, retainedCard: true })).not.toContain('GREEN item=');
      expect(renderSnapshotAction(resolved.view, options)).not.toContain('GREEN item=');
      return [renderCardFacts(resolved.view, options), renderTurnDelta(resolved.view, options)];
    };
    try {
      const run = { ...fixture.run, taskId: developer.id, sessionId: developer.sessionId };
      for (const prompt of render()) {
        expect(prompt).toContain('GREEN item=item-a status=missing');
        expect(prompt).toContain('kanban_verify');
        expect(prompt).toContain('greenRunRef');
      }
      index.runs.set(run.id, run);
      appendSatisfiedAssessment(state, run, 'first');
      for (const prompt of render()) {
        expect(prompt).toContain('GREEN item=item-a runId=run-a assessment=satisfied');
        expect(prompt).toContain('不代表当前版本可交付');
      }
      const request = { taskId: developer.id, chainId, itemId: run.itemId, requestId: 'pending-next', origin: 'd-gate' as const,
        expectedPolicyRef: run.policyRef, expectedPlanRef: run.planRef, selectedFiles: ['tests/a.test.ts'] };
      const pending = { request: { request, argv: run.argv, cwd: run.cwd, command: 'hidden-command', sourceArtifacts: [],
        selectedFiles: request.selectedFiles, environmentRef: run.stdout }, before: run.before, requestedAt: 3,
        effectiveTimeoutMs: 1000, state: 'interrupted' as const };
      index.pendingRuns.set(request.requestId, pending);
      for (const prompt of render()) {
        expect(prompt).toContain('requestId=pending-next');
        expect(prompt).toContain('不得重复启动');
        expect(prompt).not.toContain('assessment=satisfied');
        expect(prompt).not.toContain('hidden-command');
      }
      const next = { ...run, id: 'newer', requestId: request.requestId };
      index.runs.set(next.id, next);
      appendSatisfiedAssessment(state, next, 'second');
      const assessment = index.assessments.get('assessment-second')!;
      index.assessments.set(assessment.id, { ...assessment, category: 'unknown', caseCount: null });
      for (const foreign of [
        { ...next, id: 'foreign-task', taskId: 'unrelated' },
        { ...next, id: 'old-plan', planRef: { ...next.planRef, revision: 99 } },
        { ...next, id: 'red-capture', origin: 'red-capture' as const },
      ]) index.runs.set(foreign.id, foreign);
      for (const prompt of render()) {
        expect(prompt).toContain('GREEN item=item-a runId=newer assessment=unknown');
        expect(prompt).not.toMatch(/runId=(?:run-a|foreign-task|old-plan|red-capture)|requestId=pending-next/);
        expect(prompt).not.toContain(run.stdout.path);
      }
    } finally {
      await fixture.dispose();
      rmSync(state.chains.get(chainId)!.workspaceDir!, { recursive: true, force: true });
    }
  });

  it('shows D each runner constraint origin and treats unmarked historical constraints as user requirements', () => {
    const runner = 'runner=vitest; source=package.json#scripts.test; command=["npm","test"]';
    const { chainId, index, pTaskId } = adoptedIndex({
      runnerConstraints: [runner, 'Do not use network'],
      runnerConstraintKinds: ['project-recommendation', 'user-requirement'],
    });
    const d = task('t_method_origin_d', chainId, 'd', 'execute');
    const resolved = resolveRoleContractView(stateWith(index, [d], pTaskId), d, false);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    const view = renderRoleContract(resolved.view, { task: { title: d.title, body: d.body, status: d.status } });
    expect(view).toContain(`1. project-recommendation: ${runner}`);
    expect(view).toContain('2. user-requirement: Do not use network');

    const historical = adoptedIndex({ runnerConstraints: [runner] });
    const historicalD = task('t_method_origin_legacy_d', historical.chainId, 'd', 'execute');
    const historicalView = resolveRoleContractView(stateWith(historical.index, [historicalD], historical.pTaskId), historicalD, false);
    expect(historicalView.ok).toBe(true);
    if (!historicalView.ok) return;
    expect(renderRoleContract(historicalView.view, {
      task: { title: historicalD.title, body: historicalD.body, status: historicalD.status },
    })).toContain(`1. user-requirement: ${runner}`);
  });

  it('renders the approved targets and verification requirements instead of the policy body JSON', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const p = task(pTaskId, chainId, 'p', 'openspec');
    const pt = task('t_policy_targets_pt', chainId, 'pt', 'review-plan', [p.id]);
    const d = task('t_policy_targets_d', chainId, 'd', 'execute');
    const state = stateWith(index, [pt, p, d], pTaskId);

    const ptView = resolveRoleContractView(state, pt);
    expect(ptView.ok).toBe(true);
    if (!ptView.ok) return;
    const ptText = renderRoleContract(ptView.view, { task: { title: pt.title, body: pt.body, status: pt.status } });
    // The ids a delivery must name, the acceptance text and the layer each
    // target is verified at have to be in the prompt: without them the role
    // could only guess a targetId and was refused for guessing wrong.
    expect(ptText).toContain('approved targets:');
    expect(ptText).toContain('- target-a=Preserve behavior (mandatory)');
    expect(ptText).toContain('verification requirements:');
    expect(ptText).toContain('- targetId=target-a; layer=unit');
    expect(ptText).not.toContain('body={"policyRef"');
    expect(ptText).not.toContain('"runnerConstraints"');

    const dView = resolveRoleContractView(state, d);
    expect(dView.ok).toBe(true);
    if (!dView.ok) return;
    const dText = renderRoleContract(dView.view, { task: { title: d.title, body: d.body, status: d.status } });
    expect(dText).toContain('approved targets:');
    expect(dText).toContain('- target-a=Preserve behavior (mandatory)');
    expect(dText).toContain('- targetId=target-a; layer=unit');
    expect(dText).not.toContain('body={"policyRef"');
    expect(dText).not.toContain('"runnerConstraints"');
  });

  it('derives recovery status from the latest persisted recovery event', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const cases = [
      { kinds: ['task/blocked'] as const, expected: 'blocked' },
      { kinds: ['task/failed'] as const, expected: 'failed' },
      { kinds: ['task/blocked', 'task/unblocked'] as const, expected: 'unblocked' },
      { kinds: [] as const, expected: 'unknown', resumeOverride: true },
    ];

    for (const [indexInCases, scenario] of cases.entries()) {
      const d = task(`t_recovery_status_${indexInCases}`, chainId, 'd', 'execute');
      const state = stateWith(index, [d], pTaskId);
      let seq = 2;
      for (const kind of scenario.kinds) {
        state.events.push({
          seq: seq++, chainId, taskId: d.id, kind, payload: { reason: kind }, author: 'system', at: seq,
        });
      }
      state.events.push({
        seq, chainId, taskId: d.id, kind: 'task/claimed', payload: {}, author: 'system', at: seq,
      });

      const result = resolveRoleContractView(state, d, scenario.resumeOverride ?? false);
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(d.status).toBe('running');
      expect(result.view.recovery?.status).toBe(scenario.expected);
    }
  });

  it('sets current recovery issue refs to open and unknown issues only', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const d = task('t_recovery_issue_refs', chainId, 'd', 'execute');
    const review = task('t_recovery_issue_review', chainId, 'dt', 'review-impl');
    d.reworkReviewTaskId = review.id;
    const state = stateWith(index, [d, review], pTaskId);
    state.handoffs.set(review.id, {
      summary: 'review evidence',
      completedAt: 1,
      metadata: {
        review_evidence: {
          issues: [
            { refs: ['issue-open'], resolved: false },
            { refs: ['issue-unknown'] },
            { refs: ['issue-resolved'], resolved: true },
          ],
        },
      },
    });

    const result = resolveRoleContractView(state, d, true);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.view.issues.map(issue => [issue.ref, issue.status])).toEqual([
      ['issue-open', 'open'],
      ['issue-unknown', 'unknown'],
      ['issue-resolved', 'resolved'],
    ]);
    expect(result.view.recovery?.currentIssueRefs).toEqual(['issue-open', 'issue-unknown']);
  });

  it('projects replacement recovery facts when resume is not overridden', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const d = task('t_replacement_resume', chainId, 'd', 'execute');
    const replaced = task('t_replaced_source', chainId, 'd', 'execute');
    replaced.status = 'blocked';
    d.replacementOfTaskId = replaced.id;
    const state = stateWith(index, [d, replaced], pTaskId);
    state.events.push(
      { seq: 2, chainId, taskId: replaced.id, kind: 'task/blocked', payload: { reason: 'source stop' }, author: 'system', at: 2 },
      { seq: 3, chainId, taskId: replaced.id, kind: 'task/archived', payload: {
        reason: 'replacement archived', blockReason: 'source blocker', disposition: 'redirect', replacedByTaskId: d.id,
      }, author: 'system', at: 3 },
    );

    const result = resolveRoleContractView(state, d, false);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.view.scenario).toBe('resume');
    expect(result.view.recovery).toMatchObject({
      status: 'unknown', blockReason: 'source blocker', disposition: 'redirect', userComment: 'replacement archived',
    });
    expect(result.view.recovery?.sourceRefs).toEqual(expect.arrayContaining(['event:2', 'event:3']));
    const rendered = renderRoleContract(result.view, { task: { title: d.title, body: d.body, status: d.status } });
    for (const fact of ['recovery.status=unknown', 'recovery.blockReason=source blocker', 'recovery.disposition=redirect', 'userComment=replacement archived']) {
      expect(rendered).toContain(fact);
    }
  });

  it('keeps tasks with recovery events in resume scenario when resume is not overridden', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const d = task('t_recovery_event_resume', chainId, 'd', 'execute');
    const state = stateWith(index, [d], pTaskId);
    state.events.push({
      seq: 2, chainId, taskId: d.id, kind: 'task/blocked', payload: { reason: 'needs recovery' },
      author: 'system', at: 2,
    });

    const result = resolveRoleContractView(state, d, false);

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.view.scenario).toBe('resume');
  });

  it('binds the D view to the approved greenfield fact and the approved target branch', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const p = task(pTaskId, chainId, 'p', 'openspec');
    const d = task('t_contract_d', chainId, 'd', 'execute', [pTaskId]);
    const state = stateWith(index, [d, p], pTaskId);
    state.specCards = new Map([[
      'sc_greenfield',
      {
        id: 'sc_greenfield',
        chainId,
        status: 'approved' as const,
        sections: { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' },
        attachments: [],
        targetBranch: 'planning-era-branch',
        greenfield: true,
        tddPlanRevision: 0,
        rawDialogueRef: null,
        approvedAt: 1,
        approvedBy: 'human',
      },
    ]]);
    state.chains.set(chainId, { ...state.chains.get(chainId)!, specCardId: 'sc_greenfield' });

    const result = resolveRoleContractView(state, d);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The approved policy is the only target-branch authority; the spec card
    // field is a planning-era value and must not become a second source.
    expect(result.view.bindings).toContainEqual(expect.objectContaining({
      name: 'targetBranch', status: 'bound', value: 'feature/contracts',
    }));
    expect(result.view.bindings).toContainEqual(expect.objectContaining({
      name: 'greenfield', status: 'bound', value: 'true',
    }));
    // The approved fact must also tell the D role what to do: a greenfield
    // target needs the repository scaffolded before the implementation work.
    const greenfieldEntries = result.view.basis.filter(entry => entry.id.includes('greenfield'));
    expect(greenfieldEntries.length).toBeGreaterThan(0);
    expect(greenfieldEntries.map(entry => entry.text).join('\n')).toContain('git init');
    expect(greenfieldEntries.map(entry => entry.text).join('\n')).toContain('GREENFIELD=1');
    // The system injects the marker; the role must not write it by itself.
    expect(greenfieldEntries.map(entry => entry.text).join('\n')).toContain('系统');
    // The approved scaffold procedure (v-to-d-actual-context.md:55) keeps the
    // directory creation and the TDD declaration for the initial commit.
    expect(greenfieldEntries.map(entry => entry.text).join('\n')).toContain('mkdir -p');
    expect(greenfieldEntries.map(entry => entry.text).join('\n')).toContain('greenfield scaffold');
    // The obligation must reach the rendered prompt, not only the view object.
    const rendered = renderRoleContract(result.view);
    expect(rendered).toContain('git init');
    expect(rendered).toContain('GREENFIELD=1');
    expect(rendered).toContain('greenfield=true');
  });

  it('routes D and DT through the system-gate execution evidence rule', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const p = task(pTaskId, chainId, 'p', 'openspec');
    const d = task('t_contract_d2', chainId, 'd', 'execute', [pTaskId]);
    const dView = resolveRoleContractView(stateWith(index, [d, p], pTaskId), d);
    expect(dView.ok).toBe(true);
    if (!dView.ok) return;
    expect(dView.view.errorRoutes.map(route => route.condition)).toContain('execution-evidence-unavailable');
    expect(dView.view.errorRoutes.map(route => route.condition)).not.toContain('target-branch-unresolved');
  });

  it('derives a PT plan target from the persisted adopted plan and actual P producer', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const p = task(pTaskId, chainId, 'p', 'openspec');
    const pt = task('t_contract_pt', chainId, 'pt', 'review-plan', [p.id]);
    const result = resolveRoleContractView(stateWith(index, [pt, p], pTaskId), pt);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.view.deliveryContext.currentTarget).toMatchObject({
      taskId: pTaskId,
      codeDigest: null,
      policyRef: index.active.get(chainId)!.policyRef,
      planRef: index.active.get(chainId)!.planRef,
    });
    expect(result.view.contractVersion).toBe('v2');
    // The reviewTarget binding is a prompt label (kind + target task). The
    // authoritative versioned refs live in deliveryContext.currentTarget,
    // which the PT receiver validates against; they are asserted above.
    expect(result.view.bindings).toContainEqual(expect.objectContaining({
      name: 'reviewTarget', status: 'bound', value: `plan:${pTaskId}`,
    }));
  });

  it('rejects a PT task whose parent is not the persisted plan producer', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const foreign = task('t_other_p', chainId, 'p', 'openspec');
    const pt = task('t_wrong_pt', chainId, 'pt', 'review-plan', [foreign.id]);
    const result = resolveRoleContractView(stateWith(index, [pt, foreign], pTaskId), pt);

    expect(result).toMatchObject({
      ok: false,
      code: 'plan-producer-mismatch',
      paths: ['planRef'],
    });
  });

  it('rejects a PT view before any plan adoption instead of fabricating a current target', () => {
    const f = contractFixture();
    let index = applyContractEvent(emptyContractIndex(), {
      type: 'contract/policy-approved',
      chainId: f.chainId,
      policy: f.policy,
      approval: f.index.approvals.get('approval-a')!,
    });
    const p = task('t_p_without_adoption', f.chainId, 'p', 'openspec');
    const pt = task('t_pt_without_adoption', f.chainId, 'pt', 'review-plan', [p.id]);
    const result = resolveRoleContractView(stateWith(index, [pt, p], p.id), pt);

    expect(result).toMatchObject({
      ok: false,
      code: 'active-plan-adoption-required',
      paths: ['planRef'],
    });
  });

  it('requires a unique recorded code digest for DT instead of reusing a PlanBody digest', () => {
    const f = contractFixture();
    const d = task('t_d_digest', f.chainId, 'd', 'execute');
    d.status = 'done';
    const dt = task('t_dt_digest', f.chainId, 'dt', 'review-impl', [d.id]);
    const { index, pTaskId } = adoptedIndex();
    const result = resolveRoleContractView(stateWith(index, [dt, d], pTaskId), dt);

    expect(result).toMatchObject({
      ok: false,
      code: 'delivery-code-digest-unavailable',
      paths: ['codeDigest'],
    });
    expect(canonicalDigest(index.active.get(f.chainId)?.planRef)).not.toBe('codeDigest');
  });

  it('uses the recorded commit digest for a docs-only DT delivery target', () => {
    const f = contractFixture();
    const docsPolicyBody: PolicyBody = {
      ...f.policy.body,
      verificationRequirements: f.policy.body.verificationRequirements.map(requirement => ({
        ...requirement, layer: 'documentation', method: 'docs-only' as const,
      })),
    };
    const docsApproval = {
      ...f.index.approvals.get('approval-a')!,
      candidateDigest: canonicalDigest(docsPolicyBody),
    };
    const docsPolicy = {
      ...f.policy, body: docsPolicyBody,
      ref: { ...f.policy.ref, digest: canonicalDigest(docsPolicyBody) },
    };
    const docsItem = { ...f.item, method: 'docs-only' as const, layer: 'documentation', runner: null, argv: [] };
    const docsPlanBody: PlanBody = {
      ...f.plan.body, policyRef: docsPolicy.ref, items: [docsItem],
    };
    const docsPlan = {
      ...f.plan, body: docsPlanBody,
      ref: { ...f.plan.ref, digest: canonicalDigest(docsPlanBody) },
    };
    let index = applyContractEvent(emptyContractIndex(), {
      type: 'contract/policy-approved', chainId: f.chainId,
      policy: docsPolicy, approval: docsApproval,
    });
    index = applyContractEvent(index, {
      type: 'contract/plan-proposed', chainId: f.chainId,
      plan: docsPlan, producerTaskId: 't_contract_p',
    });
    index = applyContractEvent(index, {
      type: 'contract/plan-adopted', chainId: f.chainId, planRef: docsPlan.ref,
      expectedPolicyRef: docsPolicy.ref, expectedPlanRef: null, basisRefs: ['pt-pass'],
      budgetSnapshot: { 'obligation-a': 5 },
      obligationBindings: [{ itemId: docsItem.id, obligationIds: docsItem.obligationIds, basisRefs: ['approved-obligation'] }],
    });
    index.docsVerifications.set('docs-verify', {
      id: 'docs-verify', chainId: f.chainId, taskId: 't_d_docs_digest',
      sessionId: 'kbn-t_d_docs_digest', policyRef: docsPolicy.ref, planRef: docsPlan.ref,
      itemId: docsItem.id, category: 'satisfied',
      changedFiles: ['README.md'], approvedFiles: ['README.md'],
      expectedAssertions: ['README ends with the badge line'],
      commitHash: 'a'.repeat(40), baseSha: 'b'.repeat(40),
      evidenceRefs: [], explanation: 'docs only change stays inside approved files',
    });
    const d = task('t_d_docs_digest', f.chainId, 'd', 'execute');
    d.status = 'done';
    const dt = task('t_dt_docs_digest', f.chainId, 'dt', 'review-impl', [d.id]);
    const state = stateWith(index, [dt, d], 't_contract_p');
    state.handoffs.set(d.id, {
      summary: 'docs delivered',
      metadata: { commit_hash: 'a'.repeat(40), worktree_dir: f.code.worktreeDir, branch: 'feature/contracts' },
      completedAt: 1,
    });

    const result = resolveRoleContractView(state, dt);
    expect(result).toMatchObject({
      ok: true,
      view: { deliveryContext: { currentTarget: { taskId: d.id, codeDigest: 'a'.repeat(40) } } },
    });
  });

  it('does not turn handoff review prose into accepted history for W3', () => {
    const { index, pTaskId, fixture: f } = adoptedIndex();
    const d = task('t_d_w3', f.chainId, 'd', 'execute');
    d.status = 'done';
    const dt = task('t_dt_w3', f.chainId, 'dt', 'review-impl', [d.id]);
    dt.status = 'done';
    const w3 = task('t_w3_view', f.chainId, 'w', 'kb', [dt.id, d.id]);
    const state = stateWith(index, [w3, dt, d], pTaskId);
    state.handoffs.set(dt.id, {
      summary: 'accepted',
      metadata: { review_evidence: { acceptance: 'accepted' } },
      completedAt: 1,
    });
    const result = resolveRoleContractView(state, w3);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.view.role).toBe('w3');
    expect(result.view.delivery).toEqual([]);
    expect(result.view.references).not.toContain(`task:${dt.id}`);
    const rendered = buildContext({ mode: 'remote', getEffective: () => ({}) } as never, w3, state, false);
    // identity 行只留角色/任务/场景；contractVersion=v2 是默认值，偏离时才出现。
    expect(rendered).toMatch(/^- w3 · /m);
    expect(rendered).toContain('· 首卡');
    expect(rendered).toContain('accepted contract D/DT review');
    expect(rendered).not.toContain('pagePath=auto');
    expect(rendered).toContain('等待有效 DT 评审');
    expect(rendered).toContain('reasonCode=publication-blocked');
    expect(rendered).toContain('### W3 publication fail-closed');
    expect(rendered).not.toContain('kanban_block(');
  });

  it('keeps a P-parented W card at w2 even when the chain already contains a historical completed D', () => {
    const { index, pTaskId, fixture: f } = adoptedIndex();
    const p = task(pTaskId, f.chainId, 'p', 'openspec');
    p.status = 'done';
    const d = task('t_d_history', f.chainId, 'd', 'execute');
    d.status = 'done';
    const w = task('t_w2_history', f.chainId, 'w', 'kb', [p.id]);
    const state = stateWith(index, [w, p, d], pTaskId);
    state.events = [
      { seq: 1, chainId: f.chainId, taskId: w.id, kind: 'task/created', payload: {}, author: 'v', at: 1 },
      { seq: 2, chainId: f.chainId, taskId: d.id, kind: 'task/created', payload: {}, author: 'v', at: 2 },
      { seq: 3, chainId: f.chainId, taskId: d.id, kind: 'task/completed', payload: {}, author: 'd', at: 3 },
    ];
    const result = resolveRoleContractView(state, w);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.view.role).toBe('w2');
  });

  it('keeps a P-parented W card at w2 even when a D completed before the card was created', () => {
    const { index, pTaskId, fixture: f } = adoptedIndex();
    const p = task(pTaskId, f.chainId, 'p', 'openspec');
    p.status = 'done';
    const d = task('t_d_before_w', f.chainId, 'd', 'execute');
    d.status = 'done';
    const w = task('t_w2_after_d', f.chainId, 'w', 'kb', [p.id]);
    const state = stateWith(index, [w, d, p], pTaskId);
    state.events = [
      { seq: 1, chainId: f.chainId, taskId: d.id, kind: 'task/created', payload: {}, author: 'v', at: 1 },
      { seq: 2, chainId: f.chainId, taskId: d.id, kind: 'task/completed', payload: {}, author: 'd', at: 2 },
      { seq: 3, chainId: f.chainId, taskId: w.id, kind: 'task/created', payload: {}, author: 'v', at: 3 },
    ];
    const result = resolveRoleContractView(state, w);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.view.role).toBe('w2');
  });

  it('rejects a history-identified W3 that has no final D parent', () => {
    const f = contractFixture();
    const { chainId, index, pTaskId } = adoptedIndex();
    const d = task('t_d_historical_w3', chainId, 'd', 'execute');
    d.status = 'done';
    const w3 = task('t_w3_history_without_final', chainId, 'w', 'kb');
    const state = stateWith(index, [w3, d], pTaskId);
    state.events = [
      { seq: 1, chainId, taskId: d.id, kind: 'task/created', payload: {}, author: 'v', at: 1 },
      { seq: 2, chainId, taskId: d.id, kind: 'task/completed', payload: {}, author: 'd', at: 2 },
      { seq: 3, chainId, taskId: w3.id, kind: 'task/created', payload: {}, author: 'v', at: 3 },
    ];

    expect(resolveRoleContractView(state, w3)).toMatchObject({
      ok: false,
      code: 'w3-final-delivery-required',
      paths: ['parents'],
    });
  });

  it('excludes same-chain accepted plan reviews from the current W3 delivery context', () => {
    const { index, pTaskId, fixture: f } = adoptedIndex();
    const p = task(pTaskId, f.chainId, 'p', 'openspec');
    p.status = 'done';
    const pt = task('t_pt_unrelated_accepted', f.chainId, 'pt', 'review-plan', [p.id]);
    pt.status = 'done';
    const d = task('t_d_final', f.chainId, 'd', 'execute');
    d.status = 'done';
    const dt = task('t_dt_final', f.chainId, 'dt', 'review-impl', [d.id]);
    dt.status = 'done';
    const w3 = task('t_w3_exact', f.chainId, 'w', 'kb', [dt.id, d.id]);
    const state = stateWith(index, [w3, pt, p, dt, d], pTaskId);
    const active = index.active.get(f.chainId)!;
    state.contracts!.reviews.set(pt.id, {
      reviewTaskId: pt.id,
      target: { kind: 'plan', taskId: p.id, policyRef: active.policyRef, planRef: active.planRef! },
      result: { path: 'reviews/pt-unrelated.json', sha256: 'c'.repeat(64), mediaType: 'application/json', complete: true },
      reasonKind: 'accepted',
    });
    state.events.push(contractReviewEvent('pt', 'accepted', pt.id, {
      chainId: f.chainId, targetTaskId: p.id, seq: state.events.length + 1,
    }));

    const result = resolveRoleContractView(state, w3);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.view.delivery).toEqual([]);
    expect(result.view.references).not.toContain(`task:${pt.id}`);
  });

  it('includes only the accepted DT review bound to the current final D', () => {
    const { index, pTaskId, fixture: f } = adoptedIndex();
    const p = task(pTaskId, f.chainId, 'p', 'openspec');
    p.status = 'done';
    const pt = task('t_pt_other_accepted', f.chainId, 'pt', 'review-plan', [p.id]);
    pt.status = 'done';
    const d = task('t_d_current', f.chainId, 'd', 'execute');
    d.status = 'done';
    const dt = task('t_dt_current', f.chainId, 'dt', 'review-impl', [d.id]);
    dt.status = 'done';
    const w3 = task('t_w3_positive', f.chainId, 'w', 'kb', [dt.id, d.id]);
    const state = stateWith(index, [w3, pt, p, dt, d], pTaskId);
    const active = index.active.get(f.chainId)!;
    const code = completeRunCode(f);
    const currentRun = { ...f.run, id: 'run-current', taskId: d.id, policyRef: active.policyRef, planRef: active.planRef!, before: code, after: code };
    state.contracts!.runs.set('run-current', currentRun);
    appendSatisfiedAssessment(state, currentRun, 'w3-current');
    state.contracts!.reviews.set(pt.id, {
      reviewTaskId: pt.id,
      target: { kind: 'plan', taskId: p.id, policyRef: active.policyRef, planRef: active.planRef! },
      result: { path: 'reviews/pt-other.json', sha256: 'c'.repeat(64), mediaType: 'application/json', complete: true },
      reasonKind: 'accepted',
    });
    state.contracts!.reviews.set(dt.id, {
      reviewTaskId: dt.id,
      target: {
        kind: 'delivery', taskId: d.id, policyRef: active.policyRef, planRef: active.planRef!,
        codeDigest: f.run.after.headSha!,
      },
      result: { path: 'reviews/dt-current.json', sha256: 'd'.repeat(64), mediaType: 'application/json', complete: true },
      reasonKind: 'accepted',
    });
    bindDeliveryHandoff(state, d, code);
    state.events.push(contractReviewEvent('pt', 'accepted', pt.id, {
      chainId: f.chainId, targetTaskId: p.id, seq: state.events.length + 1,
    }));
    pushRecordedReview(state, dt.id);

    console.log('CV', JSON.stringify({ commit: currentReviewDeliveryCommit(state, f.chainId, d.id, active.policyRef, active.planRef!), ev: selectCurrentReviewEvidence(state, f.chainId, d.id, active.policyRef, active.planRef!), handoff: state.handoffs.get(d.id)?.metadata }));
    const result = resolveRoleContractView(state, w3);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.view.delivery).toContainEqual(expect.objectContaining({ id: `review:${dt.id}` }));
    expect(result.view.delivery).not.toContainEqual(expect.objectContaining({ id: `review:${pt.id}` }));
    expect(result.view.references).toContain(`task:${dt.id}`);
    expect(result.view.references).not.toContain(`task:${pt.id}`);
  });

  it('ignores a stale historical run when W3 binds the later satisfied current delivery', () => {
    const { index, pTaskId, fixture: f } = adoptedIndex();
    const d = task('t_d_w3_stale_recovery', f.chainId, 'd', 'execute');
    d.status = 'done';
    const dt = task('t_dt_w3_stale_recovery', f.chainId, 'dt', 'review-impl', [d.id]);
    dt.status = 'done';
    const w3 = task('t_w3_stale_recovery', f.chainId, 'w', 'kb', [dt.id, d.id]);
    const state = stateWith(index, [w3, dt, d], pTaskId);
    const active = index.active.get(f.chainId)!;
    const code = completeRunCode(f);
    const currentRun = {
      ...f.run,
      id: 'run-w3-current',
      taskId: d.id,
      policyRef: active.policyRef,
      planRef: active.planRef!,
      before: code,
      after: code,
    };
    const historicalRun = {
      ...currentRun,
      id: 'run-w3-history-stale',
      after: { ...currentRun.after, inputDigest: 'e'.repeat(64) },
    };
    state.contracts!.runs.set(historicalRun.id, historicalRun);
    state.contracts!.runs.set(currentRun.id, currentRun);
    appendSatisfiedAssessment(state, currentRun, 'w3-stale-current');
    state.contracts!.assessments.set('assessment-w3-history-stale', {
      id: 'assessment-w3-history-stale',
      runId: historicalRun.id,
      category: 'stale',
      producer: 'system-adapter',
      failureObligationIds: [],
      authorTaskId: null,
      authorSessionId: historicalRun.sessionId,
      caseCount: 1,
      observedFiles: [],
      evidenceRefs: [],
      explanation: 'historical run was superseded',
    });
    state.contracts!.reviews.set(dt.id, {
      reviewTaskId: dt.id,
      target: {
        kind: 'delivery',
        taskId: d.id,
        policyRef: active.policyRef,
        planRef: active.planRef!,
        codeDigest: currentRun.after.headSha!,
      },
      result: { path: 'reviews/dt-stale-recovery.json', sha256: 'd'.repeat(64), mediaType: 'application/json', complete: true },
      reasonKind: 'accepted',
    });
    bindDeliveryHandoff(state, d, currentRun.after);
    pushRecordedReview(state, dt.id);

    const result = resolveRoleContractView(state, w3);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.view.delivery).toContainEqual(expect.objectContaining({ id: `review:${dt.id}` }));
    expect(result.view.references).toContain(`task:${dt.id}`);
    expect(result.view.deliveryContext).toEqual({
      phase: 'w3',
      items: active.planRef ? index.plans.get(`${active.planRef.id}:${active.planRef.revision}`)!.body.items : [],
      featurePushRequired: index.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`)!.body.featurePushRequired,
    });
  });

  it('fails closed when multiple accepted DT reviews match the current final D', () => {
    const { index, pTaskId, fixture: f } = adoptedIndex();
    const d = task('t_d_ambiguous', f.chainId, 'd', 'execute');
    d.status = 'done';
    const dtOne = task('t_dt_ambiguous_one', f.chainId, 'dt', 'review-impl', [d.id]);
    dtOne.status = 'done';
    const dtTwo = task('t_dt_ambiguous_two', f.chainId, 'dt', 'review-impl', [d.id]);
    dtTwo.status = 'done';
    const w3 = task('t_w3_ambiguous', f.chainId, 'w', 'kb', [dtOne.id, dtTwo.id, d.id]);
    const state = stateWith(index, [w3, dtOne, dtTwo, d], pTaskId);
    const active = index.active.get(f.chainId)!;
    const code = completeRunCode(f);
    const ambiguousRun = {
      ...f.run, id: 'run-ambiguous', taskId: d.id,
      policyRef: active.policyRef, planRef: active.planRef!, before: code, after: code,
    };
    state.contracts!.runs.set('run-ambiguous', ambiguousRun);
    appendSatisfiedAssessment(state, ambiguousRun, 'w3-review-ambiguous');
    bindDeliveryHandoff(state, d, ambiguousRun.after);
    for (const [reviewTaskId, digest] of [[dtOne.id, 'd'], [dtTwo.id, 'e']] as const) {
      state.contracts!.reviews.set(reviewTaskId, {
        reviewTaskId,
        target: {
          kind: 'delivery', taskId: d.id, policyRef: active.policyRef, planRef: active.planRef!,
          codeDigest: f.run.after.headSha!,
        },
        result: { path: `reviews/${reviewTaskId}.json`, sha256: digest.repeat(64), mediaType: 'application/json', complete: true },
        reasonKind: 'accepted',
      });
    }

    expect(resolveRoleContractView(state, w3)).toMatchObject({
      ok: false,
      code: 'w3-review-ambiguous',
      paths: ['reviews'],
    });
  });

  it('lets a real service with the provider resolver use the same persisted PT target only after adoption', async () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const root = mkdtempSync(join(tmpdir(), 'contract-pt-service-'));
    const initial = task('t_contract_pt_service', chainId, 'pt', 'review-plan');
    const state = stateWith(index, [initial], pTaskId);
    state.chains.clear();
    state.tasks.clear();
    state.contracts = index;
    const p = task(pTaskId, chainId, 'p', 'openspec');
    p.status = 'done';
    const pt = task('t_contract_pt_service', chainId, 'pt', 'review-plan', [p.id]);
    state.chains.set(chainId, {
      id: chainId,
      title: 'contract',
      status: 'executing',
      rootTaskId: p.id,
      specCardId: null,
      ownerSessionId: 'owner',
      workspaceDir: root,
      checklistContractVersion: 1,
      executionContractVersion: 2,
      capabilities: null,
      createdAt: 1,
    });
    state.tasks.set(p.id, p);
    state.tasks.set(pt.id, pt);

    expect(resolveRoleContractView(state, {
      ...pt,
      parents: ['t_other_p'],
    })).toMatchObject({ ok: false, code: 'plan-producer-mismatch' });
    expect(resolveRoleContractView(state, pt)).toMatchObject({ ok: true });
  });

  it('matches the active PT plan reference regardless of persisted key order', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const p = task(pTaskId, chainId, 'p', 'openspec');
    p.status = 'done';
    const pt = task('t_contract_pt_key_order', chainId, 'pt', 'review-plan', [p.id]);
    const active = index.active.get(chainId)!;
    const reordered = {
      digest: active.planRef!.digest,
      revision: active.planRef!.revision,
      id: active.planRef!.id,
    };
    const reorderedIndex: ContractIndex = {
      ...index,
      active: new Map(index.active).set(chainId, { ...active, planRef: reordered }),
    };
    const state = stateWith(reorderedIndex, [pt, p], pTaskId);

    expect(resolveRoleContractView(state, pt)).toMatchObject({ ok: true });
  });

  it('rejects a stale PT ReviewResult with the same current-target validator used by the prompt', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const p = task(pTaskId, chainId, 'p', 'openspec');
    p.status = 'done';
    const pt = task('t_pt_stale_receiver', chainId, 'pt', 'review-plan', [p.id]);
    const state = stateWith(index, [pt, p], pTaskId);
    const view = resolveRoleContractView(state, pt);
    expect(view.ok).toBe(true);
    if (!view.ok) return;
    const active = index.active.get(chainId)!;
    const review = {
      review_evidence: {
        target: {
          kind: 'plan',
          taskId: pTaskId,
          policyRef: { ...active.policyRef, digest: '0'.repeat(64) },
          planRef: active.planRef,
        },
        verdict: 'needs-evidence',
        acceptance: 'needs-evidence',
        evidenceRefs: [],
        gaps: [],
        issues: [],
      },
      reviewPage: 'reviews/pt.md',
    };
    expect(validateV2RoleDelivery('pt', review, view.view.deliveryContext))
      .toContain('[contract-v2] review target does not match current context');
    const handoff = { summary: 'PT review', metadata: review, completedAt: 1 };
    expect(validateReviewEvidence('pt', handoff, { context: view.view.deliveryContext }))
      .toContain('[contract-v2] review target does not match current context');
  });

  it('persists an exact production DT ReviewResult before completing and exposes the accepted relation', async () => {
    const f = contractFixture();
    const dir = mkdtempSync(join(tmpdir(), 'contract-dt-complete-'));
    const store = new FileEventStore(dir);
    const artifacts = new Map<string, unknown>();
    const reviewArtifacts = {
      putOutput: async () => ({ path: 'unused', sha256: canonicalDigest(''), mediaType: 'text/plain', complete: true }),
      putJson: async (value: unknown) => {
        const sha256 = canonicalDigest(value);
        const ref = { path: `objects/${sha256}.json`, sha256, mediaType: 'application/json', complete: true as const };
        artifacts.set(ref.path, structuredClone(value));
        return ref;
      },
      readJson: async (ref: { path: string; sha256: string; mediaType: string; complete: boolean }) => {
        if (!ref.complete || !artifacts.has(ref.path)) throw new Error('artifact unavailable');
        const value = artifacts.get(ref.path);
        if (canonicalDigest(value) !== ref.sha256) throw new Error('artifact digest mismatch');
        return structuredClone(value);
      },
    };
    let stateForRun: BoardState | null = null;
    try {
      const p = task('t_dt_source_p', f.chainId, 'p', 'openspec');
      p.status = 'done';
      const d = task('t_dt_actual_d', f.chainId, 'd', 'execute', [p.id]);
      d.status = 'done';
      const dt = task('t_dt_actual_review', f.chainId, 'dt', 'review-impl', [d.id]);
      await store.append({
        chainId: f.chainId, taskId: null, kind: 'chain/created', author: 'human', at: 1,
        payload: {
          id: f.chainId, title: 'real DT receiver', status: 'planning', rootTaskId: p.id,
          specCardId: null, ownerSessionId: 'owner', workspaceDir: f.tempDir,
          checklistContractVersion: null, executionContractVersion: 2, capabilities: null, createdAt: 1,
        },
      });
      await store.append(taskCreatedEvent(p, 2));
      await store.append(taskCreatedEvent(d, 3));
      await store.append(taskCreatedEvent(dt, 4));
      await store.append({ chainId: f.chainId, taskId: d.id, kind: 'task/claimed', payload: {}, author: 'system', at: 4 });
      await store.append({ chainId: f.chainId, taskId: d.id, kind: 'task/gate-passed', payload: { protocol: 2 }, author: 'system', at: 4 });
      await store.append({ chainId: f.chainId, taskId: d.id, kind: 'task/blocked', payload: { reason: 'fixture' }, author: 'system', at: 4 });
      await store.append({ chainId: f.chainId, taskId: d.id, kind: 'task/unblocked', payload: { reason: 'fixture' }, author: 'human', at: 4 });
      await store.append({ chainId: f.chainId, taskId: d.id, kind: 'task/claimed', payload: {}, author: 'system', at: 4 });
      await store.append({
        chainId: f.chainId, taskId: null, kind: 'contract/policy-approved', author: 'system', at: 5,
        payload: { chainId: f.chainId, policy: f.policy, approval: f.index.approvals.get('approval-a')! },
      });
      await store.append({
        chainId: f.chainId, taskId: p.id, kind: 'contract/plan-proposed', author: 'system', at: 6,
        payload: { chainId: f.chainId, plan: f.plan, producerTaskId: p.id },
      });
      await store.append({
        chainId: f.chainId, taskId: null, kind: 'contract/plan-adopted', author: 'system', at: 7,
        payload: {
          chainId: f.chainId, planRef: f.plan.ref, expectedPolicyRef: f.policy.ref,
          expectedPlanRef: null, basisRefs: ['pt-pass'],
          budgetSnapshot: { 'obligation-a': 5 },
          obligationBindings: [{ itemId: f.item.id, obligationIds: f.item.obligationIds, basisRefs: ['approved-obligation'] }],
        },
      });
      let svc = new KanbanService(new FileEventStore(dir), undefined, undefined,
        (reviewTask, board) => resolveReviewDeliveryContext(board, reviewTask, 'dt'));
      svc.setContractArtifactStore(reviewArtifacts);
      svc.setReviewCompletionPreflight(async () => null);
      stateForRun = svc.snapshotSync();
      const active = stateForRun.contracts!.active.get(f.chainId)!;
      const codeCore = {
        repo: f.code.repo,
        worktreeDir: f.code.worktreeDir,
        branch: f.code.branch,
        inputs: [f.run.stdout],
        inputCoverage: 'complete' as const,
      };
      const code = {
        ...f.code,
        inputs: codeCore.inputs,
        inputCoverage: codeCore.inputCoverage,
        inputDigest: canonicalDigest(codeCore),
      };
      const pendingRequest = {
        request: {
          requestId: 'request-dt-current', chainId: f.chainId, taskId: d.id, itemId: f.item.id,
          origin: 'd-gate' as const, expectedPolicyRef: active.policyRef, expectedPlanRef: active.planRef!,
          selectedFiles: f.item.selection.values,
        },
        argv: f.item.argv, cwd: code.worktreeDir, command: 'npm test',
        sourceArtifacts: [], selectedFiles: f.item.selection.values, environmentRef: f.run.stdout,
      };
      await svc.appendContractEvent({
        type: 'contract/run-requested', chainId: f.chainId,
        request: pendingRequest, before: code, requestedAt: 1, effectiveTimeoutMs: 1000,
      }, d.id);
      const pending = svc.snapshotSync().contracts!.pendingRuns.get('request-dt-current')!;
      await svc.appendContractEvent({
        type: 'contract/run-checkpoint', chainId: f.chainId,
        pending: { ...pending, state: 'running' },
      }, d.id);
      await svc.appendContractEvent({
        type: 'contract/run-recorded', chainId: f.chainId,
        run: {
          ...f.run, id: 'run-dt-current', requestId: 'request-dt-current', chainId: f.chainId,
          taskId: d.id, policyRef: active.policyRef, planRef: active.planRef!,
          before: code, after: code,
        },
      }, d.id);
      await svc.appendContractEvent({
        type: 'contract/run-assessed', chainId: f.chainId,
        assessment: {
          id: 'assessment-dt-current', runId: 'run-dt-current', category: 'satisfied',
          producer: 'system-adapter', failureObligationIds: [], authorTaskId: null,
          authorSessionId: f.run.sessionId, caseCount: 1, observedFiles: [],
          evidenceRefs: [], explanation: 'The bound system run completed successfully.',
        },
      }, null);
      await store.append({
        chainId: f.chainId,
        taskId: d.id,
        kind: 'task/completed',
        author: 'system',
        at: 8,
        payload: {
          summary: 'delivery complete',
          metadata: {
            changed_files: ['tests/a.test.ts'],
            commit_hash: 'a'.repeat(40),
            branch: code.branch,
            worktree_dir: code.worktreeDir,
            tdd: { items: [] },
          },
          completedAt: 8,
        },
      });
      svc = new KanbanService(new FileEventStore(dir), undefined, undefined,
        (reviewTask, board) => resolveReviewDeliveryContext(board, reviewTask, 'dt'));
      svc.setContractArtifactStore(reviewArtifacts);
      svc.setReviewCompletionPreflight(async () => null);
      const fixtureProjection = project(new FileEventStore(dir).readAllSync());
      expect(fixtureProjection.tasks.get(d.id)?.status).toBe('done');
      expect(fixtureProjection.contracts?.runs.get('run-dt-current')?.after.inputDigest).toBe(code.inputDigest);
      expect(resolveReviewDeliveryContext(fixtureProjection, fixtureProjection.tasks.get(dt.id)!, 'dt')).toMatchObject({
        phase: 'dt',
        currentTarget: { taskId: d.id, codeDigest: code.headSha! },
      });
      await svc.claimTask(dt.id, 'system');
      const serviceProjection = svc.snapshotSync();
      expect(serviceProjection.tasks.get(d.id)?.status).toBe('done');
      expect(serviceProjection.tasks.get(dt.id)?.status).toBe('running');
      expect(resolveReviewDeliveryContext(serviceProjection, serviceProjection.tasks.get(dt.id)!, 'dt')).toMatchObject({
        phase: 'dt',
        currentTarget: { taskId: d.id, codeDigest: code.headSha! },
      });
      expect(resolveReviewDeliveryContext(svc.snapshotSync(), svc.snapshotSync().tasks.get(dt.id)!, 'dt')).toMatchObject({
        phase: 'dt',
        currentTarget: { taskId: d.id, codeDigest: code.headSha! },
      });
      const currentTarget = {
        kind: 'delivery' as const, taskId: d.id,
        policyRef: f.policy.ref, planRef: f.plan.ref,
        codeDigest: code.headSha!,
      };
      const staleReview = {
        summary: 'stale review', completedAt: 10,
        metadata: { review_evidence: {
          target: { ...currentTarget, codeDigest: '0'.repeat(64) },
          verdict: 'pass', acceptance: 'accepted', evidenceRefs: ['run:run-dt-current'], gaps: [], issues: [],
        }, reviewMode: { actual: 'managed', engineStatus: 'completed', evidenceRefs: ['run:run-dt-current'] } },
      };
      await expect(svc.completeTask(dt.id, staleReview, 'dt', { boundTaskId: dt.id }))
        .rejects.toThrow(/target does not match the current delivery binding/);
      let state = await svc.snapshot();
      expect(state.tasks.get(dt.id)?.status).toBe('running');
      expect(state.events.filter(event => event.taskId === dt.id && event.kind === 'task/completed')).toHaveLength(0);
      expect(state.contracts?.reviews.has(dt.id)).toBe(false);

      const accepted = {
        summary: 'accepted review', completedAt: 11,
        metadata: { review_evidence: {
          target: currentTarget, verdict: 'pass', acceptance: 'accepted',
          evidenceRefs: ['run:run-dt-current'], gaps: [], issues: [],
        }, reviewMode: { actual: 'managed', engineStatus: 'completed', evidenceRefs: ['run:run-dt-current'] } },
      };
      const completed = await svc.completeTask(dt.id, accepted, 'dt', { boundTaskId: dt.id });
      expect(completed.status).toBe('done');
      state = await svc.snapshot();
      const record = state.contracts?.reviews.get(dt.id);
      expect(record).toMatchObject({ reviewTaskId: dt.id, reasonKind: 'accepted', target: currentTarget });
      expect(record?.result.complete).toBe(true);
      expect(await reviewArtifacts.readJson(record!.result)).toEqual(accepted.metadata.review_evidence);
      expect(state.events.filter(event => event.taskId === dt.id && event.kind === 'task/completed')).toHaveLength(1);
      expect(state.events.filter(event => {
        if (event.kind !== 'contract/review-recorded') return false;
        const recorded = event.payload['review'];
        return typeof recorded === 'object' && recorded !== null
          && (recorded as Record<string, unknown>)['reviewTaskId'] === dt.id;
      })).toHaveLength(1);
      const w3 = task('t_dt_actual_w3', f.chainId, 'w', 'kb', [d.id]);
      const w3View = resolveRoleContractView(state, w3);
      expect(w3View.ok).toBe(true);
      if (w3View.ok) expect(w3View.view.delivery).toContainEqual(expect.objectContaining({ id: `review:${dt.id}` }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await f.dispose();
    }
  });

  it('rejects a wrong PT target without completing, then accepts the same card after correction through KanbanService', async () => {
    const f = contractFixture();
    const dir = mkdtempSync(join(tmpdir(), 'contract-pt-complete-'));
    const store = new FileEventStore(dir);
    let resolverCalls = 0;
    try {
      const p = task('t_real_p', f.chainId, 'p', 'openspec');
      const pt = task('t_real_pt', f.chainId, 'pt', 'review-plan', [p.id]);
      await store.append({
        chainId: f.chainId, taskId: null, kind: 'chain/created', author: 'human', at: 1,
        payload: {
          id: f.chainId, title: 'real PT receiver', status: 'planning', rootTaskId: null,
          specCardId: null, ownerSessionId: 'owner', workspaceDir: f.tempDir,
          checklistContractVersion: null, executionContractVersion: 2, capabilities: null, createdAt: 1,
        },
      });
      await store.append(taskCreatedEvent(p, 2));
      await store.append(taskCreatedEvent(pt, 3));
      await store.append({
        chainId: f.chainId, taskId: null, kind: 'contract/policy-approved', author: 'system', at: 4,
        payload: { chainId: f.chainId, policy: f.policy, approval: f.index.approvals.get('approval-a')! },
      });
      await store.append({
        chainId: f.chainId, taskId: p.id, kind: 'contract/plan-proposed', author: 'system', at: 5,
        payload: { chainId: f.chainId, plan: f.plan, producerTaskId: p.id },
      });
      await store.append({
        chainId: f.chainId, taskId: null, kind: 'contract/plan-adopted', author: 'system', at: 6,
        payload: {
          chainId: f.chainId,
          planRef: f.plan.ref,
          expectedPolicyRef: f.policy.ref,
          expectedPlanRef: null,
          basisRefs: ['pt-pass'],
          budgetSnapshot: { 'obligation-a': 5 },
          obligationBindings: [{ itemId: f.item.id, obligationIds: f.item.obligationIds, basisRefs: ['approved-obligation'] }],
        },
      });

      const svc = new KanbanService(new FileEventStore(dir), undefined, undefined, (reviewTask, board) => {
        resolverCalls += 1;
        return resolveReviewDeliveryContext(board, reviewTask, 'pt');
      });
      svc.setContractArtifactStore(new MemoryReviewArtifacts());
      await svc.claimTask(pt.id, 'system');
      const review = (taskId: string) => ({
        summary: 'PT review',
        completedAt: 10,
        metadata: {
          review_evidence: {
            target: { kind: 'plan', taskId, policyRef: f.policy.ref, planRef: f.plan.ref },
            verdict: 'pass', evidenceRefs: ['analysis-a'], gaps: [], issues: [],
          },
          reviewPage: 'reviews/pt-real.md',
        },
      });

      await expect(svc.completeTask(pt.id, {
        summary: 'PT review without evidence',
        completedAt: 10,
        metadata: {
          review_evidence: {
            target: { kind: 'plan', taskId: p.id, policyRef: f.policy.ref, planRef: f.plan.ref },
            verdict: 'pass', evidenceRefs: [], gaps: [], issues: [],
          },
          reviewPage: 'reviews/pt-real.md',
        },
      }, 'pt', { boundTaskId: pt.id })).rejects.toThrow(/conclusive plan review requires at least one evidence reference/);
      await expect(svc.completeTask(pt.id, {
        summary: 'PT fail without a blocking issue',
        completedAt: 10,
        metadata: {
          review_evidence: {
            target: { kind: 'plan', taskId: p.id, policyRef: f.policy.ref, planRef: f.plan.ref },
            verdict: 'fail', evidenceRefs: ['analysis-a'], gaps: [], issues: [],
          },
          reviewPage: 'reviews/pt-real.md',
        },
      }, 'pt', { boundTaskId: pt.id })).rejects.toThrow(/fail plan review requires at least one unresolved critical or high issue/);

      await expect(svc.completeTask(pt.id, review('wrong-producer'), 'pt', { boundTaskId: pt.id }))
        .rejects.toThrow(/review target does not match current context/);
      let state = await svc.snapshot();
      expect(state.tasks.get(pt.id)?.status).toBe('running');
      expect(state.events.filter(event => event.taskId === pt.id && event.kind === 'task/completed')).toHaveLength(0);

      const completed = await svc.completeTask(pt.id, review(p.id), 'pt', { boundTaskId: pt.id });
      expect(completed.status).toBe('done');
      await expect(svc.completeTask(pt.id, review(p.id), 'pt', { boundTaskId: pt.id }))
        .resolves.toMatchObject({ status: 'done' });
      await expect(svc.completeTask(pt.id, { ...review(p.id), summary: 'changed' }, 'pt', { boundTaskId: pt.id }))
        .rejects.toThrow(/already completed with a different delivery request/);
      state = await svc.snapshot();
      expect(resolverCalls).toBeGreaterThanOrEqual(4);
      expect(resolverCalls).toBeLessThanOrEqual(6);
      expect(state.tasks.get(pt.id)?.status).toBe('done');
      expect(state.events.filter(event => event.taskId === pt.id && event.kind === 'task/completed')).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await f.dispose();
    }
  });
});
