import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildContext } from '../../src/dispatcher/task-context.js';
import { resolveReviewDeliveryContext } from '../../src/dispatcher/contract-view.js';
import { handleReviewCompletion } from '../../src/dispatcher/review-convergence.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { canonicalDigest, type PlanBody, type PolicyBody } from '../../src/domain/execution-contract.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import type { ReviewIssue, Task } from '../../src/domain/types.js';
import { runtimeControlFor } from '../../src/services/runtime-control.js';
import { evaluateChecklistLifecycle } from '../../src/services/checklist-lifecycle.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import {
  approvedPolicyAdmission,
  quiescenceHostStub,
  seedV2TaskStateForDownstreamTest,
} from '../helpers/v2-admission-fixture.js';
import { v2PDelivery } from '../helpers/contract-review-completion-fixture.js';

const temporaryDirs: string[] = [];

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const riskKeys = [
  'security-data', 'shared-contract', 'state-concurrency',
  'runtime-impact', 'unit-coupling', 'verification',
] as const;

function planFor(policyRef: PlanBody['policyRef'], assertion: string): PlanBody {
  return {
    policyRef,
    constraintEvidence: [],
    artifactRefs: [],
    bootstrap: [],
    dependencies: [],
    items: [{
      id: 'item-p-target',
      obligationIds: ['obligation-p-target'],
      targetIds: ['target-p'],
      method: 'automated',
      layer: 'unit',
      runner: 'npm',
      argv: ['test', '--', 'tests/p-target.test.ts'],
      cwd: '.',
      sourceRefs: ['analysis-a'],
      selection: { kind: 'files', values: ['tests/p-target.test.ts'] },
      expectedAssertions: [assertion],
      evidenceRequirements: ['Persisted focused test report'],
      gapId: null,
    }],
  };
}

function riskDeclaration(
  policyRef: PlanBody['policyRef'],
  planRef: { id: string; revision: number; digest: string },
  needed: boolean,
) {
  return {
    policyRef,
    planRef,
    items: riskKeys.map(key => ({
      key,
      status: needed && key === 'shared-contract' ? 'hit' as const : 'clear' as const,
      materialUnknown: false,
      basisRefs: [`basis-${key}`],
      reason: `${key} was checked against the approved scope`,
    })),
    lowRisk: {
      goalClear: true,
      localized: !needed,
      noSharedImpact: !needed,
      verificationSufficient: true,
      noImportantUnknown: true,
      reason: needed ? 'The shared contract requires PT plan review.' : 'The approved scope is low risk.',
    },
  };
}

async function createPhaseTask(
  service: KanbanService,
  chainId: string,
  phase: 'p' | 'pt',
  title: string,
  body: string,
): Promise<Task> {
  const target = { kind: 'orchestration' as const, chainId, phase };
  const round = await service.openRuntimeRound(target);
  const identity = await service.reserveRuntimeAttempt(target, round.id);
  await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
    roleContextDigest: 'a'.repeat(64),
    taskFactsDigest: 'b'.repeat(64),
    contractRefs: [],
  });
  const revision = Math.max(0, ...[...service.snapshotSync().runtime.phaseCards.values()]
    .filter(receipt => receipt.target.chainId === chainId && receipt.target.phase === phase)
    .map(receipt => receipt.phaseRevision)) + 1;
  const createRequestId = `g2-p-lifecycle:${phase}:${revision}`;
  const callId = `g2-p-lifecycle-call:${phase}:${revision}`;
  const admission = await service.issuePhaseCardAdmission({
    chainId, phase, phaseRevision: revision, createRequestId, callId,
  });
  const task = await service.createPhaseTask({
    admission, chainId, title, body, createRequestId, callId,
  }, 'v');
  await service.settleRuntimeAttempt(identity, 'success');
  return task;
}

async function pLifecycleFixture() {
  const root = mkdtempSync(join(tmpdir(), 'g2-p-lifecycle-'));
  temporaryDirs.push(root);
  const workspace = join(root, 'workspace');
  const artifactsPath = join(workspace, 'openspec', 'changes', 'g2-p');
  const tasksPath = join(artifactsPath, 'tasks.md');
  mkdirSync(artifactsPath, { recursive: true });
  const exactTasks = [
    '# P implementation checklist',
    '',
    '## target-p approved behavior',
    '- [ ] Preserve the target-p boundary behavior <!-- dsh-task:1.1 -->',
    '',
  ].join('\n');
  writeFileSync(tasksPath, exactTasks);
  writeFileSync(join(artifactsPath, 'background.md'),
    'This prose mentions target-p but is outside tasks.md.\n');

  const policyBody: PolicyBody = {
    repo: {
      repoDir: workspace, commonGitDir: null, baselineSha: null, targetBranch: 'feature/g2-p',
    },
    targets: [{ id: 'target-p', text: 'Preserve the target-p boundary behavior', mandatory: true }],
    runnerConstraints: [],
    dependencyGrants: [],
    environmentEffects: [],
    verificationRequirements: [{ targetId: 'target-p', layer: 'unit', method: 'automated', gapId: null }],
    exactFiles: ['tests/p-target.test.ts'],
    gaps: [],
    featurePushRequired: false,
  };
  const policyRef = { id: 'policy-g2-p', revision: 1, digest: canonicalDigest(policyBody) };
  const policy = { ref: policyRef, body: policyBody, previous: null, sourceRefs: ['approval-g2-p'] };
  const approval = {
    id: 'approval-g2-p',
    requestId: 'approval-request-g2-p',
    candidateDigest: policyRef.digest,
    context: { kind: 'planning' as const, sessionId: 'owner-g2-p', repoDir: workspace },
    decision: 'approved' as const,
    source: 'userQuestions' as const,
    answeredAt: Date.now(),
  };
  const admitted = approvedPolicyAdmission(policy, approval, 'open');
  const eventDir = join(root, 'events');
  const planningDir = join(root, 'planning');
  const service = new KanbanService(
    new FileEventStore(eventDir),
    undefined,
    new FileEventStore<never>(planningDir),
    (task, state) => resolveReviewDeliveryContext(state, task, 'pt'),
    () => 'open',
  );
  const artifacts = new MemoryExecutionArtifacts();
  service.setContractArtifactStore(artifacts);
  service.setChecklistLifecycleHook((task, handoff, state) => evaluateChecklistLifecycle(task, handoff, state, {
    resolveExecutionDir: () => workspace,
    readText: path => {
      try {
        return readFileSync(path, 'utf8');
      } catch {
        return null;
      }
    },
    readCommitDiff: () => null,
  }));
  const chain = await service.createChain({
    title: 'G2 P lifecycle',
    ownerSessionId: approval.context.sessionId,
    workspaceDir: workspace,
    checklistContractVersion: 1,
    executionContractVersion: 2,
    v2Admission: admitted.v2Admission,
    approvedPolicy: admitted.approvedPolicy,
  }, 'human');
  const spec = await service.createSpecCard(chain.id, {
    problem: 'Prove the P lifecycle facts',
    solution: 'Persist plan, checklist and review bindings',
    user_stories: [],
    impl_decisions: [],
    testing: 'Exact prompt values and fail-closed checklist coverage',
    out_of_scope: 'Host-only tool inheritance',
  }, 'human');
  await service.approveSpecCard(spec.id, 'human');

  const initialBody = 'P_INITIAL_BODY_exact_from_admitted_card';
  const p = await createPhaseTask(service, chain.id, 'p', 'P initial lifecycle', initialBody);
  const planBody = planFor(policyRef, 'Preserve the target-p boundary and approved behavior');
  const planRef = { id: `plan-${p.id}`, revision: 1, digest: canonicalDigest(planBody) };
  const initialMetadata = {
    ...v2PDelivery({
      artifactsPath, tasksPath, planBody, policyRef, planRef, needed: false,
    }),
    pt_risk: riskDeclaration(policyRef, planRef, false),
  };
  await service.claimTask(p.id, 'system');
  for (const rejectedTasks of [
    '# No bound target\n- [ ] Background item <!-- dsh-task:1.1 -->\n',
    'Background prose mentions target-p outside the checklist item.\n- [ ] Complete unrelated setup <!-- dsh-task:1.1 -->\n',
  ]) {
    writeFileSync(tasksPath, rejectedTasks);
    await expect(service.completeTask(p.id, {
      summary: 'P completion rejected by the persisted tasks.md coverage gate',
      completedAt: Date.now(),
      metadata: initialMetadata,
    }, 'p', { boundTaskId: p.id })).rejects.toThrow('checklist-target-coverage-missing');
    const rejectedState = service.snapshotSync();
    expect(rejectedState.tasks.get(p.id)?.status).toBe('running');
    expect(rejectedState.handoffs.has(p.id)).toBe(false);
    expect([...rejectedState.contracts!.planProposals.values()]
      .filter(value => value.producerTaskId === p.id)).toHaveLength(0);
    expect(rejectedState.events.some(event => event.taskId === p.id && event.kind === 'task/completed')).toBe(false);
  }
  writeFileSync(tasksPath, exactTasks);
  await service.completeTask(p.id, {
    summary: 'P persisted the initial plan proposal',
    completedAt: Date.now(),
    metadata: initialMetadata,
  }, 'p', { boundTaskId: p.id });

  const proposal = [...service.snapshotSync().contracts!.planProposals.values()]
    .find(value => value.producerTaskId === p.id);
  if (!proposal) throw new Error('P plan proposal was not persisted');
  const pt = await seedV2TaskStateForDownstreamTest(service, {
    chainId: chain.id,
    title: 'PT reject the persisted P plan',
    assignee: 'pt',
    mode: 'review-plan',
    body: 'PT_REJECTED_PROPOSAL_exact',
    parents: [p.id],
  });
  const openIssue: ReviewIssue = {
    severity: 'high',
    title: 'P target-p boundary is missing',
    resolved: false,
    location: 'openspec/changes/g2-p/tasks.md:4',
    basis: 'target-p approved behavior',
    problem: 'The proposal must preserve the target-p boundary behavior.',
    suggestion: 'Add the boundary assertion to the revised plan.',
    refs: ['target-p'],
  };
  const resolvedIssue: ReviewIssue = {
    severity: 'high',
    title: 'P old target naming issue resolved',
    resolved: true,
    location: 'openspec/changes/g2-p/design.md:1',
    basis: 'target-p',
    problem: 'The earlier target naming issue has already been resolved.',
    suggestion: 'Keep the corrected target name.',
    refs: ['target-p'],
  };
  await service.claimTask(pt.id, 'system');
  await service.completeTask(pt.id, {
    summary: 'PT rejected the P proposal',
    completedAt: Date.now(),
    metadata: {
      review_evidence: {
        target: { kind: 'plan', taskId: p.id, policyRef, planRef: proposal.plan.ref },
        verdict: 'fail',
        evidenceRefs: ['analysis-a'],
        gaps: [],
        issues: [openIssue, resolvedIssue],
      },
      reviewPage: 'reviews/g2-p-rejected-proposal.md',
    },
  }, 'pt', { boundTaskId: pt.id });
  const reviewed = service.snapshotSync();
  const reviewRecord = reviewed.contracts!.reviews.get(pt.id);
  if (!reviewRecord) throw new Error('PT review record was not persisted');
  const convergence = await handleReviewCompletion({
    kanban: service,
    configProvider: {
      getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }),
    } as never,
  }, chain.id, {
    chainId: chain.id, phase: 'pt', sessionId: null, waitingOn: 'task/completed',
  }, reviewed.tasks.get(pt.id)!, reviewed);
  if (convergence !== 'rework') throw new Error(`PT review did not produce P rework: ${convergence}`);

  const afterRework = service.snapshotSync();
  const reworkP = [...afterRework.tasks.values()].find(task =>
    task.assignee === 'p' && task.reworkReviewTaskId === pt.id);
  if (!reworkP) throw new Error('PT review failure did not create the P rework task');
  const reworkBody = reworkP.body;
  const active = afterRework.contracts!.active.get(chain.id);
  const activePlan = active?.planRef
    ? afterRework.contracts!.plans.get(`${active.planRef.id}:${active.planRef.revision}`)
    : undefined;
  if (!activePlan || activePlan.ref.digest !== active?.planRef?.digest) {
    throw new Error('persisted current active plan was unavailable after PT rejection');
  }
  const reloadedService = new KanbanService(
    new FileEventStore(eventDir),
    undefined,
    new FileEventStore<never>(planningDir),
    (task, state) => resolveReviewDeliveryContext(state, task, 'pt'),
    () => 'open',
  );
  const reloaded = reloadedService.snapshotSync();
  reloadedService.setContractArtifactStore(artifacts);
  reloadedService.setChecklistLifecycleHook((task, handoff, state) => evaluateChecklistLifecycle(task, handoff, state, {
    resolveExecutionDir: () => workspace,
    readText: path => {
      try {
        return readFileSync(path, 'utf8');
      } catch {
        return null;
      }
    },
    readCommitDiff: () => null,
  }));
  return {
    root, workspace, artifactsPath, tasksPath, eventDir, planningDir, exactTasks,
    service, reloadedService, chain, p, pt, reworkP, reworkBody, planBody,
    policyRef, proposal, activePlan, openIssue, resolvedIssue, initialMetadata,
    reloaded,
  };
}

const config = { mode: 'remote', getEffective: () => ({}) } as never;

function projectedTaskBody(body: string): string {
  let fence: { marker: string; length: number } | null = null;
  return body.split('\n').map(line => {
    const opening = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (opening && opening[1]![0] === fence.marker && opening[1]!.length >= fence.length
        && /^\s*$/.test(opening[2]!)) fence = null;
      return line;
    }
    if (opening) {
      fence = { marker: opening[1]![0]!, length: opening[1]!.length };
      return line;
    }
    return line.replace(/^( {0,3})(#{1,6})(?=\s|$)/, (_match, indent: string, hashes: string) =>
      indent + '#'.repeat(Math.min(6, hashes.length + 3)));
  }).join('\n');
}

function currentIssueSection(prompt: string): string {
  const start = prompt.indexOf('当前问题：');
  if (start < 0) return '';
  const next = prompt.indexOf('\n 绑定：', start);
  return prompt.slice(start, next < 0 ? prompt.length : next);
}

describe('G2 P lifecycle evidence', () => {
  it('validates initial P target coverage from the actual tasks.md file', async () => {
    const fixture = await pLifecycleFixture();
    const persisted = fixture.reloaded;
    const initialTask = persisted.tasks.get(fixture.p.id)!;
    expect(persisted.handoffs.get(initialTask.id)?.metadata).toMatchObject({
      checklist_contract: {
        checklistContractVersion: 1,
        artifactsPath: fixture.artifactsPath,
        tasksPath: fixture.tasksPath,
      },
    });
    const initialPrompt = buildContext(config, initialTask, persisted, false);
    expect(initialPrompt).toContain(
      `role=p; kernel=p; phase=p; chainId=${fixture.chain.id}; taskId=${fixture.p.id}; contractVersion=v2; scenario=首卡`,
    );
    expect(initialPrompt).toContain('- 当前任务 body（任务说明，非合同）：\nP_INITIAL_BODY_exact_from_admitted_card');
    expect(initialPrompt).toContain('id=target-p; text=Preserve the target-p boundary behavior');
    expect(initialPrompt).toContain('targetIds=[target-p]');

    const valid = await evaluateChecklistLifecycle(
      initialTask,
      persisted.handoffs.get(initialTask.id)!,
      persisted,
      {
        resolveExecutionDir: () => fixture.workspace,
        readText: path => readFileSync(path, 'utf8'),
        readCommitDiff: () => null,
      },
    );
    expect(valid).toMatchObject({ ok: true });

    const originalTasks = readFileSync(fixture.tasksPath, 'utf8');
    writeFileSync(fixture.tasksPath, '# No bound target\n- [ ] Background item <!-- dsh-task:1.1 -->\n');
    const missingTarget = await evaluateChecklistLifecycle(
      initialTask,
      persisted.handoffs.get(initialTask.id)!,
      persisted,
      {
        resolveExecutionDir: () => fixture.workspace,
        readText: path => readFileSync(path, 'utf8'),
        readCommitDiff: () => null,
      },
    );
    expect(missingTarget).toMatchObject({ ok: false });
    expect((missingTarget as { reason: string }).reason).toContain('checklist-target-coverage-missing');

    writeFileSync(fixture.tasksPath, [
      'Background prose mentions target-p outside the checklist item.',
      '',
      '- [ ] Complete unrelated setup <!-- dsh-task:1.1 -->',
      '',
    ].join('\n'));
    const proseOnly = await evaluateChecklistLifecycle(
      initialTask,
      persisted.handoffs.get(initialTask.id)!,
      persisted,
      {
        resolveExecutionDir: () => fixture.workspace,
        readText: path => readFileSync(path, 'utf8'),
        readCommitDiff: () => null,
      },
    );
    expect(proseOnly).toMatchObject({ ok: false });
    expect((proseOnly as { reason: string }).reason).toContain('checklist-target-coverage-missing');
    expect(readFileSync(join(fixture.artifactsPath, 'background.md'), 'utf8')).toContain('target-p');
    expect(fixture.tasksPath).toBe(join(fixture.artifactsPath, 'tasks.md'));
    writeFileSync(fixture.tasksPath, originalTasks);
  });

  it('binds P rework and resumed P to the persisted PT failure, active plan and checklist handoff', async () => {
    const fixture = await pLifecycleFixture();
    const reloaded = fixture.reloaded;
    const persistedRework = reloaded.tasks.get(fixture.reworkP.id)!;
    const creation = reloaded.events.find(event =>
      event.taskId === fixture.reworkP.id && event.kind === 'task/created')!;
    expect(creation.author).toBe('system');
    expect(creation.payload).toMatchObject({
      reworkOfTaskId: fixture.p.id,
      reworkReviewTaskId: fixture.pt.id,
    });
    expect(persistedRework.body).toBe(fixture.reworkBody);
    expect(persistedRework).toMatchObject({
      assignee: 'p',
      mode: 'openspec',
      reworkOfTaskId: fixture.p.id,
      reworkReviewTaskId: fixture.pt.id,
    });

    const reworkPrompt = buildContext(config, persistedRework, reloaded, false);
    expect(reworkPrompt).toContain(
      `role=p; kernel=p; phase=p; chainId=${fixture.chain.id}; taskId=${persistedRework.id}; contractVersion=v2; scenario=返工`,
    );
    expect(reworkPrompt).toContain(`- 当前任务 body（任务说明，非合同）：\n${projectedTaskBody(persistedRework.body)}`);
    expect(reworkPrompt).toContain('Current review guidance is bound to this rework.');
    expect(reworkPrompt).toContain(`revision:${fixture.pt.id}`);
    expect(currentIssueSection(reworkPrompt)).toContain(fixture.openIssue.problem);
    expect(currentIssueSection(reworkPrompt)).not.toContain(fixture.resolvedIssue.problem);
    expect(reworkPrompt).toContain('已修复（不需再改，保持现状）');
    expect(reworkPrompt).toContain(
      `activePlan=${fixture.activePlan.ref.id}@${fixture.activePlan.ref.revision}:${fixture.activePlan.ref.digest}`,
    );
    expect(reworkPrompt).toContain('- delivery keys (handoff.metadata; derived from describeRoleDelivery):');
    expect(reworkPrompt).toContain('checklist_contract');

    const target = { kind: 'task' as const, chainId: fixture.chain.id, taskId: persistedRework.id };
    const round = await fixture.reloadedService.openRuntimeRound(target);
    const interruptedIdentity = await fixture.reloadedService.reserveRuntimeAttempt(target, round.id);
    await fixture.reloadedService.activateRuntimeAttempt(
      interruptedIdentity, 1, 1, 0, new AbortController().signal,
      { roleContextDigest: 'c'.repeat(64), taskFactsDigest: 'd'.repeat(64), contractRefs: [] },
    );
    const interruptionId = `g2-p-current-interruption:${persistedRework.id}`;
    await fixture.reloadedService.interruptRuntime(interruptedIdentity, {
      id: interruptionId,
      identity: interruptedIdentity,
      target,
      code: 'runtime-unavailable',
      category: 'runtime-assembly',
      source: 'host',
      confidence: 'verified',
      detail: 'Current P rework interruption with persisted review facts.',
      evidenceRefs: [],
    });
    const continuationRequestId = `g2-p-continue:${persistedRework.id}`;
    const continued = await runtimeControlFor(fixture.reloadedService).continueFromBoard({
      requestId: continuationRequestId,
      target,
      expectedInterruptionId: interruptionId,
      continuationNote: 'Continue the current P rework using its persisted active plan and checklist.',
    }, quiescenceHostStub());
    if (!continued.ok) throw new Error(`P continueFromBoard failed: ${continued.code}: ${continued.detail}`);
    const resumedState = fixture.reloadedService.snapshotSync();
    const resumedTask = resumedState.tasks.get(persistedRework.id)!;
    const resumedPrompt = buildContext(config, resumedTask, resumedState, false);
    expect(resumedPrompt).toContain(
      `role=p; kernel=p; phase=p; chainId=${fixture.chain.id}; taskId=${persistedRework.id}; contractVersion=v2; scenario=续跑`,
    );
    expect(resumedPrompt).toContain(`- 当前任务 body（任务说明，非合同）：\n${projectedTaskBody(resumedTask.body)}`);
    expect(resumedPrompt).toContain(fixture.openIssue.title);
    expect(resumedPrompt).toContain(fixture.openIssue.location);
    expect(resumedPrompt).toContain(fixture.openIssue.basis);
    expect(currentIssueSection(resumedPrompt)).toContain(fixture.openIssue.problem);
    expect(currentIssueSection(resumedPrompt)).not.toContain(fixture.resolvedIssue.problem);
    expect(resumedPrompt).toContain('已修复（不需再改，保持现状）');
    expect(resumedPrompt).toContain('已修复（不需再改，保持现状）');
    expect(resumedPrompt).toContain('Current review guidance is bound to this rework.');
    expect(resumedPrompt).toContain(
      `activePlan=${fixture.activePlan.ref.id}@${fixture.activePlan.ref.revision}:${fixture.activePlan.ref.digest}`,
    );
    expect(resumedPrompt).toContain('checklist_contract');
    expect(resumedPrompt).not.toContain('scenario=首卡');
    expect(resumedPrompt).not.toContain('scenario=返工');

    const reworkPlan = planFor(
      fixture.policyRef,
      'Preserve the target-p boundary and the PT-requested verification',
    );
    const reworkPlanRef = {
      id: `plan-${persistedRework.id}`,
      revision: 1,
      digest: canonicalDigest(reworkPlan),
    };
    const handoff = {
      summary: 'P rework checklist and revised plan handoff',
      completedAt: Date.now(),
      metadata: {
        ...v2PDelivery({
          artifactsPath: fixture.artifactsPath,
          tasksPath: fixture.tasksPath,
          planBody: reworkPlan,
          policyRef: fixture.policyRef,
          planRef: reworkPlanRef,
          needed: true,
        }),
        pt_risk: riskDeclaration(fixture.policyRef, reworkPlanRef, true),
      },
    };
    const verdict = await evaluateChecklistLifecycle(
      resumedTask,
      handoff,
      resumedState,
      {
        resolveExecutionDir: () => fixture.workspace,
        readText: path => readFileSync(path, 'utf8'),
        readCommitDiff: () => null,
      },
    );
    expect(verdict).toMatchObject({ ok: true });
    expect(reworkPrompt).toContain(fixture.artifactsPath);
    expect(reworkPrompt).toContain(fixture.tasksPath);
    expect(resumedPrompt).toContain(fixture.artifactsPath);
    expect(resumedPrompt).toContain(fixture.tasksPath);

    // The frozen rows require receiver acceptance of a P rework handoff. This
    // fixture has an already adopted current plan, and the production receiver
    // correctly refuses a replacement through ordinary completion; retain this
    // as explicit unresolved evidence rather than bypassing amendment/adoption.
    await fixture.reloadedService.claimTask(persistedRework.id, 'system');
    await expect(fixture.reloadedService.completeTask(
      persistedRework.id,
      handoff,
      'p',
      { boundTaskId: persistedRework.id },
    )).rejects.toThrow('cannot replace the effective plan');
    const afterRejectedHandoff = new KanbanService(
      new FileEventStore(fixture.eventDir),
      undefined,
      new FileEventStore<never>(fixture.planningDir),
      (task, state) => resolveReviewDeliveryContext(state, task, 'pt'),
      () => 'open',
    ).snapshotSync();
    expect(afterRejectedHandoff.tasks.get(persistedRework.id)?.status).toBe('running');
    expect(afterRejectedHandoff.handoffs.has(persistedRework.id)).toBe(false);
  });
});
