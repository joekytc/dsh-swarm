import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { v2PDelivery } from '../helpers/contract-review-completion-fixture.js';
import { buildContext } from '../../src/dispatcher/task-context.js';
import type { Task } from '../../src/domain/types.js';
import { reviewCompletionFixture, type ReviewCompletionFixture } from '../helpers/contract-review-completion-fixture.js';
import { seedV2TaskStateForDownstreamTest } from '../helpers/v2-admission-fixture.js';
import { approvedPolicyAdmission, persistFixtureAcceptanceDecision } from '../helpers/v2-admission-fixture.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import type { PlanBody } from '../../src/domain/execution-contract.js';
import type { PolicyBody } from '../../src/domain/execution-contract.js';
import { handleReviewCompletion } from '../../src/dispatcher/review-convergence.js';
import { runtimeControlFor } from '../../src/services/runtime-control.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import type { RevisionCandidateRecord } from '../../src/domain/execution-contract.js';
import { ContractPublicationService, type PublicationWriter } from '../../src/services/contract-publication.js';
import { sha256Utf8 } from '../../src/domain/tdd-plan-fingerprint.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { resolveRecoveryFacts, resolveReviewDeliveryContext } from '../../src/dispatcher/contract-view.js';
import { prepareDeliveryWorktree } from '../../src/services/delivery-worktree.js';
import { buildContractTools } from '../../src/tools/contract-tools.js';
import { quiescenceHostStub } from '../helpers/v2-admission-fixture.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';

const config = { mode: 'remote', getEffective: () => ({}) } as never;
const fixtures: ReviewCompletionFixture[] = [];
const temporaryDirs: string[] = [];

afterEach(async () => {
  while (fixtures.length > 0) await fixtures.pop()!.dispose();
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function evidenceFixture(options: { phaseReady?: boolean; adoptRuntime?: boolean } = {}) {
  const fixture = await reviewCompletionFixture({
    artifactStore: true,
    claimDt: false,
    phaseReady: options.phaseReady,
    adoptRuntime: options.adoptRuntime,
    richContract: true,
  });
  fixtures.push(fixture);
  return fixture;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function createDeliveryRepo(root: string): { repo: string; baselineSha: string } {
  const repo = realpathSync(mkdtempSync(join(root, 'repo-')));
  git(repo, 'init', '--quiet', '-b', 'main');
  git(repo, 'config', 'user.name', 'g2-fixture');
  git(repo, 'config', 'user.email', 'g2-fixture@example.invalid');
  mkdirSync(join(repo, 'tests'));
  writeFileSync(join(repo, 'tests', 'a.test.ts'), 'assert(true);\n');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({
    scripts: { test: 'node -e "process.exit(0)"' },
  }));
  git(repo, 'add', 'package.json', 'tests/a.test.ts');
  git(repo, 'commit', '--quiet', '-m', 'baseline');
  return { repo, baselineSha: git(repo, 'rev-parse', 'HEAD') };
}

async function readContractTool(service: KanbanService, taskId: string) {
  const inspect = buildContractTools({
    kanban: service,
    getCaller: () => ({ actor: 'd', boundTaskId: taskId }),
  }).find(tool => (tool as { name?: string }).name === 'kanban_get_execution_contract')!;
  return await (inspect as unknown as {
    execute(input: unknown, exec: unknown): Promise<{
      ok: boolean;
      policy: { body: PolicyBody };
      plan: { body: PlanBody };
      runs: Array<{ id: string; after: { inputDigest: string } }>;
      assessments: Array<{ id: string; runId: string; category: string }>;
    }>;
  }).execute({}, {
    agent: { id: `kbn-${taskId}`, session: { header: { id: `kbn-${taskId}` }, append: () => {} } },
    signal: new AbortController().signal,
  });
}

function publicationWriter() {
  const pages = new Map<string, string>();
  const writer: PublicationWriter = {
    baseUrl: 'https://kb.example.test',
    async write(pagePath, content) {
      pages.set(pagePath, content);
      return { path: pagePath };
    },
    async read(pagePath) {
      const rawMd = pages.get(pagePath);
      if (rawMd === undefined) throw new Error(`missing page: ${pagePath}`);
      return { path: pagePath, rawMd };
    },
  };
  return { writer, pages };
}

async function reviewedProposalFixture(dir: string) {
  const policyBody: PolicyBody = {
    repo: { repoDir: dir, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
    targets: [{ id: 'target-a', text: 'Preserve behavior', mandatory: true }],
    runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
    verificationRequirements: [{ targetId: 'target-a', layer: 'unit', method: 'automated', gapId: null }],
    exactFiles: ['tests/a.test.ts'], gaps: [], featurePushRequired: false,
  };
  const policyRef = { id: 'policy-a', revision: 1, digest: canonicalDigest(policyBody) };
  const policy = { ref: policyRef, body: policyBody, previous: null, sourceRefs: ['approval-a'] };
  const base = {
    policy, policyRef,
    plan: {
      body: {
        policyRef, constraintEvidence: [], artifactRefs: [], bootstrap: [], dependencies: [],
        items: [{
          id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a'],
          method: 'automated' as const, layer: 'unit', runner: 'npm', argv: ['test', '--', 'tests/a.test.ts'],
          cwd: '.', sourceRefs: ['analysis-a'],
          selection: { kind: 'files' as const, values: ['tests/a.test.ts'] },
          expectedAssertions: ['Preserves behavior'], evidenceRequirements: ['Complete report'], gapId: null,
        }],
      },
    },
    index: { approvals: new Map([['approval-a', {
      id: 'approval-a', requestId: 'approval-request-a', candidateDigest: policyRef.digest,
      context: { kind: 'planning' as const, sessionId: 'owner', repoDir: dir },
      decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 1,
    }]]) },
  };
  const service = new KanbanService(
    new FileEventStore(join(dir, 'events')), undefined,
    new FileEventStore<never>(join(dir, 'planning')),
    (task, state) => resolveReviewDeliveryContext(state, task, 'pt'),
    () => 'acceptance',
  );
  const artifacts = new MemoryExecutionArtifacts();
  service.setContractArtifactStore(artifacts);
  artifacts.json.set('objects/acceptance.json', { version: 1, kind: 'v2-chain-acceptance', receipt: { accepted: true } });
  const approval = base.index.approvals.get('approval-a')!;
  const admission = approvedPolicyAdmission(base.policy, approval, 'acceptance');
  await persistFixtureAcceptanceDecision(service, admission.v2Admission, artifacts);
  const chain = await service.createChain({
    title: 'G2 reviewed proposal', ownerSessionId: 'owner', workspaceDir: dir,
    executionContractVersion: 2, v2Admission: admission.v2Admission,
    approvedPolicy: admission.approvedPolicy,
  }, 'human');
  const spec = await service.createSpecCard(chain.id, {
    problem: 'G2', solution: 'Bind a real PT plan-failure review',
    user_stories: [], impl_decisions: [], testing: 'persisted prompt binding', out_of_scope: 'None',
  }, 'human');
  await service.approveSpecCard(spec.id, 'human');
  const sourceP = await seedV2TaskStateForDownstreamTest(service, {
    chainId: chain.id, title: 'G2 source P', assignee: 'p', mode: 'openspec',
    body: 'G2 reviewed proposal source', parents: [],
  });
  await service.claimTask(sourceP.id, 'system');
  const planBody: PlanBody = base.plan.body;
  const planRef = { id: `plan-${sourceP.id}`, revision: 1, digest: canonicalDigest(planBody) };
  await service.completeTask(sourceP.id, {
    summary: 'plan ready', completedAt: 20,
    metadata: {
      artifacts_path: join(dir, 'openspec', 'changes', 'g2'),
      checklist_contract: {
        checklistContractVersion: 1,
        artifactsPath: join(dir, 'openspec', 'changes', 'g2'),
        tasksPath: join(dir, 'openspec', 'changes', 'g2', 'tasks.md'),
      },
      execution_plan: planBody,
      pt_risk: {
    policyRef, planRef,
        items: ['security-data', 'shared-contract', 'state-concurrency', 'runtime-impact', 'unit-coupling', 'verification'].map(key => ({
          key, status: 'clear', materialUnknown: false, basisRefs: [`fact-${key}`], reason: `${key} checked`,
        })),
        lowRisk: {
          goalClear: true, localized: true, noSharedImpact: true,
          verificationSufficient: true, noImportantUnknown: true, reason: 'G2 reviewed proposal',
        },
      },
      pt_decision: { needed: false, reason: 'All six risks clear' },
    },
  }, 'p', { boundTaskId: sourceP.id });
  return { service, chain, sourceP, planBody, planRef, policyRef: base.policy.ref };
}

async function taskFor(fixture: ReviewCompletionFixture, role: 'p' | 'pt' | 'w' | 'd' | 'dt', mode: Task['mode'], body: string): Promise<Task> {
  return seedV2TaskStateForDownstreamTest(fixture.service, {
    chainId: fixture.chainId,
    title: `G2 ${role}`,
    assignee: role,
    mode,
    body,
    parents: [fixture.d.id],
  });
}

async function createAcceptedReworkW3(fixture: ReviewCompletionFixture, body: string): Promise<Task> {
  const firstD = fixture.service.snapshotSync().tasks.get(fixture.d.id)!;
  const issue = {
    severity: 'high' as const,
    title: 'W3 rework body evidence',
    detail: 'create a real downstream W3 rework',
    location: 'tests/a.test.ts',
    basis: 'approved target target-a',
    problem: 'the first delivery needs a controlled rework',
    refs: ['target-a'],
    resolved: false,
  };
  const failedReview = fixture.accepted({
    acceptance: 'rejected',
    verdict: 'fail',
    evidenceRefs: ['run:run-review-1', 'assessment-run-review-1'],
  });
  failedReview.metadata.reviewMode = {
    actual: 'managed',
    engineStatus: 'completed',
    evidenceRefs: ['run:run-review-1', 'assessment-run-review-1'],
  };
  await fixture.service.claimTask(fixture.dt.id, 'system');
  await fixture.service.completeTask(fixture.dt.id, failedReview, 'dt', { boundTaskId: fixture.dt.id });
  await fixture.service.recordReview(fixture.dt.id, firstD.id, { verdict: 'fail', issues: [issue] }, 'system');
  const cycle = await fixture.service.createReworkCycle({
    sourceTaskId: firstD.id,
    reviewTaskId: fixture.dt.id,
    reason: 'produce a real W3 rework',
    issues: [issue],
    followup: {
      title: 'G2 rework DT review',
      assignee: 'dt',
      mode: 'review-impl',
      body: 'G2_W3_REWORK_DT_REVIEW',
    },
  }, 'system');
  if (!cycle) throw new Error('production rework cycle was not created');
  const { rework: reworkD, review: reviewDt } = cycle;
  await fixture.service.claimTask(reworkD.id, 'system');

  const code = { ...fixture.codeState, worktreeDir: fixture.worktreeDir, headSha: 'b'.repeat(40) };
  const redRunId = await fixture.appendRedRun(reworkD.id, reworkD.sessionId, code);
  const runId = 'run-g2-w3-rework-green';
  await fixture.appendRun({
    id: runId,
    taskId: reworkD.id,
    sessionId: reworkD.sessionId,
    digest: code.inputDigest,
  });
  const persisted = fixture.service.snapshotSync().contracts!;
  const run = persisted.runs.get(runId)!;
  const assessment = [...persisted.assessments.values()].find(value => value.runId === runId)!;
  fixture.service.setGateV2Hook(async (task, _handoff, context) => {
    expect(task.id).toBe(reworkD.id);
    expect(context).toMatchObject({
      taskId: reworkD.id,
      sessionId: reworkD.sessionId,
      worktreeDir: fixture.worktreeDir,
      branch: code.branch,
      commitHash: code.headSha,
    });
    return {
      run,
      outcome: {
        kind: 'ready-for-dt' as const,
        runRefs: [runId],
        semanticUnknowns: [],
        completionGuard: async guard =>
          guard.runRefs.length === 1 && guard.runRefs[0] === runId,
      },
    };
  });
  const planItems = (fixture.planBody as { items: Array<{
    id: string;
    method: string;
    selection: { values: readonly string[] };
  }> }).items;
  await fixture.service.completeTask(reworkD.id, {
    summary: 'real rework delivery',
    completedAt: 21,
    metadata: {
      changed_files: ['tests/a.test.ts'],
      commit_hash: code.headSha,
      branch: code.branch,
      worktree_dir: fixture.worktreeDir,
      tdd: {
        items: planItems.map(item => ({
          itemId: item.id,
          selectedFiles: item.selection.values,
          analysisEvidenceRefs: [`analysis:${item.id}`],
          ...(item.method === 'automated' ? { redRunRef: redRunId } : {}),
        })),
      },
    },
  }, 'd', { boundTaskId: reworkD.id });

  await fixture.service.claimTask(reviewDt.id, 'system');
  const accepted = fixture.accepted({
    target: {
      kind: 'delivery',
      taskId: reworkD.id,
      policyRef: fixture.policyRef,
      planRef: fixture.planRef,
      codeDigest: run.after.inputDigest,
    },
    evidenceRefs: [`run:${runId}`, assessment.id],
  });
  accepted.metadata.reviewMode = {
    actual: 'managed',
    engineStatus: 'completed',
    evidenceRefs: [`run:${runId}`, assessment.id],
  };
  await fixture.service.completeTask(reviewDt.id, accepted, 'dt', { boundTaskId: reviewDt.id });

  const state = fixture.service.snapshotSync();
  if (!state.runtime.adoptedChains.has(fixture.chainId)) {
    await fixture.store.append({
      chainId: fixture.chainId,
      taskId: null,
      kind: 'runtime/adopted',
      author: 'system',
      at: Date.now(),
      payload: { version: 1, policySnapshot: DEFAULT_RUNTIME_POLICY },
    });
    await fixture.service.snapshot();
  }
  const target = { kind: 'orchestration' as const, chainId: fixture.chainId, phase: 'w3' as const };
  const round = await fixture.service.openRuntimeRound(target);
  const identity = await fixture.service.reserveRuntimeAttempt(target, round.id);
  await fixture.service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
    roleContextDigest: 'a'.repeat(64),
    taskFactsDigest: 'b'.repeat(64),
    contractRefs: [],
  });
  const revision = Math.max(0, ...[...fixture.service.snapshotSync().runtime.phaseCards.values()]
    .filter(receipt => receipt.target.chainId === fixture.chainId && receipt.target.phase === 'w3')
    .map(receipt => receipt.phaseRevision)) + 1;
  const createRequestId = `g2-w3-rework:${reworkD.id}`;
  const callId = `g2-w3-rework-call:${reworkD.id}`;
  const admission = await fixture.service.issuePhaseCardAdmission({
    chainId: fixture.chainId,
    phase: 'w3',
    phaseRevision: revision,
    createRequestId,
    callId,
  });
  const w3 = await fixture.service.createPhaseTask({
    admission,
    chainId: fixture.chainId,
    title: 'G2 W3 after accepted rework',
    body,
    createRequestId,
    callId,
  }, 'v');
  await fixture.service.settleRuntimeAttempt(identity, 'success');
  return w3;
}

describe('G2 non-Host production evidence gaps', () => {
  it('binds a real D execute anchor and resumed lifecycle values', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'g2-d-anchor-')));
    temporaryDirs.push(root);
    const { repo, baselineSha } = createDeliveryRepo(root);
    const storageDir = join(root, 'delivery-storage');
    const fixture = await reviewCompletionFixture({
      artifactStore: true,
      claimD: false,
      completeD: false,
      adoptRuntime: true,
      approvedSpec: true,
      richContract: true,
      greenfield: true,
      dBody: 'G2_D_EXECUTE_BODY',
      deliveryRepo: { repoDir: repo, baselineSha, branch: 'main' },
    });
    fixtures.push(fixture);
    const task = fixture.service.snapshotSync().tasks.get(fixture.d.id)!;
    const redRunId = await fixture.appendRedRun(task.id, task.sessionId, fixture.codeState);
    const target = { kind: 'task' as const, chainId: fixture.chainId, taskId: task.id };
    const round = await fixture.service.openRuntimeRound(target);
    const identity = await fixture.service.reserveRuntimeAttempt(target, round.id);
    const anchor = await prepareDeliveryWorktree({
      chainId: fixture.chainId,
      taskId: task.id,
      repoDir: repo,
      storageDir,
      baseSha: baselineSha,
      sourceTaskId: null,
    });
    await fixture.service.bindRuntimeDeliveryAnchor(identity, anchor);

    const initialState = fixture.service.snapshotSync();
    const initialPrompt = buildContext(config, initialState.tasks.get(task.id)!, initialState, false);
    const active = initialState.contracts!.active.get(fixture.chainId)!;
    const plan = initialState.contracts!.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!;
    const specId = initialState.chains.get(fixture.chainId)!.specCardId!;
    expect(initialPrompt).toContain('scenario=首卡');
    expect(initialPrompt).toContain('- 当前任务 body（任务说明，非合同）：\nG2_D_EXECUTE_BODY');
    expect(initialPrompt).toContain(`activePlan=${active.planRef!.id}@${active.planRef!.revision}:${plan.ref.digest}`);
    expect(initialPrompt).toContain(`greenfield=true`);
    expect(initialPrompt).toContain(`spec:${specId}`);
    expect(initialPrompt).toContain(`itemIds=${plan.body.items.map(item => item.id).join(',')}`);
    expect(initialPrompt).toContain('kanban_get_execution_contract');
    const initialContract = await readContractTool(fixture.service, task.id);
    expect(initialContract.runs.map(run => run.id)).toContain(redRunId);
    expect(initialContract.assessments).toContainEqual(expect.objectContaining({
      runId: redRunId,
      category: 'expected-red',
    }));

    await fixture.service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64),
      taskFactsDigest: 'b'.repeat(64),
      contractRefs: [],
    });

    const persisted = new KanbanService(new FileEventStore(fixture.eventDir), undefined, undefined,
      (review, state) => resolveReviewDeliveryContext(state, review, 'dt')).snapshotSync();
    expect(persisted.runtime.deliveryAnchors.get(task.id)).toMatchObject({
      repoDir: repo,
      worktreeDir: anchor.worktreeDir,
      branch: anchor.branch,
      baseSha: baselineSha,
    });

    await fixture.service.interruptRuntime(identity, {
      id: 'g2-d-resume-interruption',
      identity,
      target,
      code: 'runtime-unavailable',
      category: 'runtime-assembly',
      source: 'host',
      confidence: 'verified',
      detail: 'G2 D anchor resume proof',
      evidenceRefs: [],
    });
    const continued = await runtimeControlFor(fixture.service).continueFromBoard({
      requestId: 'g2-d-resume-continue',
      target,
      expectedInterruptionId: 'g2-d-resume-interruption',
      continuationNote: 'Keep the persisted worktree anchor.',
    }, quiescenceHostStub());
    if (!continued.ok) throw new Error(`G2 D continuation failed: ${continued.code}: ${continued.detail}`);
    const resumedTask = fixture.service.snapshotSync().tasks.get(task.id)!;
    const prompt = buildContext(config, resumedTask, fixture.service.snapshotSync(), true);
    expect(prompt).toContain('scenario=续跑');
    expect(prompt).toContain(`repoDir=${repo}`);
    expect(prompt).toContain(`worktreeDir=${anchor.worktreeDir}`);
    expect(prompt).toContain(`branch=${anchor.branch}`);
    expect(prompt).toContain(`baseSha=${baselineSha}`);
    expect(prompt).toContain('greenfield=true');
    expect(prompt).toContain('greenfield 目标（已批准事实）');
    expect(prompt).toContain(`spec:${specId}`);
    expect(prompt).toContain(`activePlan=${active.planRef!.id}@${active.planRef!.revision}:${plan.ref.digest}`);
    expect(prompt).toContain(`itemIds=${plan.body.items.map(item => item.id).join(',')}`);
    expect(prompt).toContain('- 当前任务 body（任务说明，非合同）：\nG2_D_EXECUTE_BODY');
    expect(prompt).toContain('kanban_get_execution_contract');
    expect(prompt).toContain('tdd.items[].redRunRef');
    expect(prompt).toContain('只有系统闸记录（contract runs/assessments）能证明命令已运行');

    const contract = await readContractTool(fixture.service, task.id);
    expect(contract.ok).toBe(true);
    expect(contract.runs.map(run => run.id)).toContain(redRunId);
    expect(contract.assessments).toContainEqual(expect.objectContaining({
      runId: redRunId,
      category: 'expected-red',
    }));
  });

  it('binds a persisted checklist-v1 P handoff to the D execute prompt', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'g2-d-checklist-')));
    temporaryDirs.push(root);
    const { repo, baselineSha } = createDeliveryRepo(root);
    const artifactsPath = join(root, 'openspec', 'changes', 'd-checklist');
    const tasksPath = join(artifactsPath, 'tasks.md');
    const fixture = await reviewCompletionFixture({
      artifactStore: true,
      claimD: false,
      completeD: false,
      adoptRuntime: true,
      phaseReady: true,
      richContract: true,
      greenfield: true,
      dBody: 'G2_D_CHECKLIST_RESUME_BODY',
      checklistContract: { artifactsPath, tasksPath },
      deliveryRepo: { repoDir: repo, baselineSha, branch: 'main' },
    });
    fixtures.push(fixture);
    const p = [...fixture.service.snapshotSync().tasks.values()].find(task =>
      task.chainId === fixture.chainId && task.assignee === 'p' && task.mode === 'openspec')!;
    const pHandoff = fixture.service.snapshotSync().handoffs.get(p.id)!;
    expect(fixture.service.snapshotSync().chains.get(fixture.chainId)?.checklistContractVersion).toBe(1);
    expect(pHandoff.metadata['artifacts_path']).toBe(artifactsPath);
    expect(pHandoff.metadata['checklist_contract']).toEqual({
      checklistContractVersion: 1,
      artifactsPath,
      tasksPath,
    });
    const events = structuredClone(fixture.service.snapshotSync().events);
    const eventDir = join(root, 'events');
    const store = new FileEventStore(eventDir);
    await store.appendBatch(events.map(({ seq: _seq, ...event }) => event as never));
    const service = new KanbanService(store, undefined, undefined,
      (task, state) => resolveReviewDeliveryContext(state, task, 'dt'));
    service.setContractArtifactStore(fixture.artifacts);
    const d = service.snapshotSync().tasks.get(fixture.d.id)!;
    const target = { kind: 'task' as const, chainId: fixture.chainId, taskId: d.id };
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    const anchor = await prepareDeliveryWorktree({
      chainId: fixture.chainId,
      taskId: d.id,
      repoDir: repo,
      storageDir: join(root, 'delivery-storage'),
      baseSha: baselineSha,
      sourceTaskId: null,
    });
    await service.bindRuntimeDeliveryAnchor(identity, anchor);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64),
      taskFactsDigest: 'b'.repeat(64),
      contractRefs: [],
    });
    await service.interruptRuntime(identity, {
      id: 'g2-d-checklist-interruption',
      identity,
      target,
      code: 'runtime-unavailable',
      category: 'runtime-assembly',
      source: 'host',
      confidence: 'verified',
      detail: 'G2 checklist resume proof',
      evidenceRefs: [],
    });
    const continued = await runtimeControlFor(service).continueFromBoard({
      requestId: 'g2-d-checklist-continue',
      target,
      expectedInterruptionId: 'g2-d-checklist-interruption',
    }, quiescenceHostStub());
    if (!continued.ok) throw new Error(`G2 checklist continuation failed: ${continued.code}: ${continued.detail}`);
    const prompt = buildContext(config, service.snapshotSync().tasks.get(d.id)!, service.snapshotSync(), false);
    expect(prompt).toContain('scenario=续跑');
    expect(prompt).toContain('- 当前任务 body（任务说明，非合同）：\nG2_D_CHECKLIST_RESUME_BODY');
    expect(prompt).toContain(`artifactsPath: ${artifactsPath}`);
    expect(prompt).toContain(`tasksPath: ${tasksPath}`);
    expect(prompt).toContain('续跑纪律：先只读核对工作树中的 change 目录和 tasks.md');
  });

  it('fails closed when a V2 D execute prompt has no persisted worktree anchor', async () => {
    const fixture = await evidenceFixture();
    const d = await taskFor(fixture, 'd', 'execute', 'D_WITHOUT_ANCHOR');
    expect(() => buildContext(config, d, fixture.service.snapshotSync(), false))
      .toThrow('delivery-anchor-unavailable: refusing V2 D prompt without a persisted worktree anchor');
  });

  it('binds persisted task bodies without claiming rework or resume lifecycle coverage', async () => {
    const fixture = await evidenceFixture();
    const cases = [
      ['p', 'rework', 'p-rework-task-body', undefined],
      ['p', 'resume', 'p-resume-task-body', undefined],
      ['pt', 'rework', 'pt-rework-task-body', 'review-plan'],
      ['pt', 'resume', 'pt-resume-task-body', 'review-plan'],
      ['w', 'rework', 'w2-rework-task-body', 'kb'],
      ['d', 'rework', 'd-rework-task-body', 'review-impl'],
      ['d', 'resume', 'd-resume-task-body', 'review-impl'],
      ['dt', 'initial', 'dt-initial-task-body', 'review-impl'],
      ['dt', 'rework', 'dt-rework-task-body', 'review-impl'],
      ['dt', 'resume', 'dt-resume-task-body', 'review-impl'],
      ['w', 'initial', 'w3-initial-task-body', 'kb'],
      ['w', 'rework', 'w3-rework-task-body', 'kb'],
      ['w', 'resume', 'w3-resume-task-body', 'kb'],
    ] as const satisfies readonly (readonly ['p' | 'pt' | 'w' | 'd' | 'dt', 'initial' | 'rework' | 'resume', string, Task['mode'] | undefined])[];

    for (const [role, scenario, body, explicitMode] of cases) {
      const mode = explicitMode ?? 'openspec';
      const task = await taskFor(fixture, role, mode, body);
      const persisted = fixture.service.snapshotSync().tasks.get(task.id)!;
      expect(persisted.body, `${role}/${scenario} persisted body`).toBe(body);
      const state = fixture.service.snapshotSync();
      const prompt = buildContext(config, persisted, fixture.service.snapshotSync(), scenario === 'resume');
      expect(prompt, `${role}/${scenario} rendered body`).toContain(`- 当前任务 body（任务说明，非合同）：\n${body}`);
    }
  });

  it('checks policy targetIds against the persisted plan without claiming tasks.md prompt coverage', async () => {
    const fixture = await evidenceFixture();
    const state = fixture.service.snapshotSync();
    const active = state.contracts!.active.get(fixture.chainId)!;
    const policy = state.contracts!.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`)!;
    const plan = state.contracts!.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!;
    const approvedTargets = new Set(policy.body.targets.map(target => target.id));
    const coveredTargets = new Set(plan.body.items.flatMap(item => item.targetIds));
    expect([...coveredTargets].sort()).toEqual([...approvedTargets].sort());

    for (const scenario of ['initial', 'rework', 'resume'] as const) {
      const task = await taskFor(fixture, 'p', 'openspec', `P_PLAN_COVERAGE_${scenario}`);
      const prompt = buildContext(config, task, fixture.service.snapshotSync(), scenario === 'resume');
      for (const target of approvedTargets) {
        expect(prompt, `p/${scenario} approved target ${target}`).toContain(`id=${target}; text=`);
        expect(prompt, `p/${scenario} plan target ${target}`).toContain(`targetIds=[${target}]`);
      }
      expect(prompt).toContain('plan-coverage: 交付与当前计划项及其验证要求对齐。');
    }
  });

  it('binds the PT prompt to the current reviewed P producer artifact location', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'g2-pt-artifact-current-producer-'));
    temporaryDirs.push(dir);
    const fixture = await reviewedProposalFixture(dir);
    const state = fixture.service.snapshotSync();
    const active = state.contracts!.active.get(fixture.chain.id)!;
    const proposal = state.contracts!.planProposals.get(
      `${active.planRef!.id}:${active.planRef!.revision}`,
    )!;
    expect(proposal.producerTaskId).toBe(fixture.sourceP.id);
    const artifactsPath = join(dir, 'openspec', 'changes', 'g2');
    expect(state.handoffs.get(fixture.sourceP.id)?.metadata['artifacts_path']).toBe(artifactsPath);
    const pt = await seedV2TaskStateForDownstreamTest(fixture.service, {
      chainId: fixture.chain.id,
      title: 'G2 PT current producer',
      assignee: 'pt',
      mode: 'review-plan',
      body: 'PT_CURRENT_PRODUCER_ARTIFACT',
      parents: [fixture.sourceP.id],
    });
    const prompt = buildContext(config, pt, state, false);
    expect(prompt).toContain(`currentTarget.taskId=${fixture.sourceP.id}`);
    expect(prompt).toContain(`artifactsPath=${artifactsPath}`);
    expect(prompt).toContain(`"artifacts_path":"${artifactsPath}"`);
    expect(prompt).not.toContain('reviewPage or artifactsPath');
    expect(prompt).not.toContain('"unknownBindings"');
  });

  it('binds the persisted active plan and worktree anchor to D resume', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'g2-d-plan-anchor-')));
    temporaryDirs.push(root);
    const { repo, baselineSha } = createDeliveryRepo(root);
    const fixture = await reviewCompletionFixture({
      artifactStore: true,
      claimDt: false,
      adoptRuntime: true,
      richContract: true,
      deliveryRepo: { repoDir: repo, baselineSha, branch: 'main' },
    });
    fixtures.push(fixture);
    const state = fixture.service.snapshotSync();
    const active = state.contracts!.active.get(fixture.chainId)!;
    const plan = state.contracts!.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!;
    const task = await seedV2TaskStateForDownstreamTest(fixture.service, {
      chainId: fixture.chainId,
      title: 'G2 D adopted plan resume',
      assignee: 'd',
      mode: 'execute',
      body: 'D_PLAN_ADOPTED_RESUME',
      parents: [fixture.d.id],
    });
    const anchor = await prepareDeliveryWorktree({
      chainId: fixture.chainId,
      taskId: task.id,
      repoDir: repo,
      storageDir: join(root, 'delivery-storage'),
      baseSha: baselineSha,
      sourceTaskId: null,
    });
    const target = { kind: 'task' as const, chainId: fixture.chainId, taskId: task.id };
    const round = await fixture.service.openRuntimeRound(target);
    const identity = await fixture.service.reserveRuntimeAttempt(target, round.id);
    await fixture.service.bindRuntimeDeliveryAnchor(identity, anchor);
    await fixture.service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64),
      taskFactsDigest: 'b'.repeat(64),
      contractRefs: [],
    });
    await fixture.service.interruptRuntime(identity, {
      id: 'g2-d-plan-resume-interruption',
      identity,
      target,
      code: 'runtime-unavailable',
      category: 'runtime-assembly',
      source: 'host',
      confidence: 'verified',
      detail: 'G2 D plan resume evidence',
      evidenceRefs: [],
    });
    const continued = await runtimeControlFor(fixture.service).continueFromBoard({
      requestId: 'g2-d-plan-resume-continue',
      target,
      expectedInterruptionId: 'g2-d-plan-resume-interruption',
    }, quiescenceHostStub());
    if (!continued.ok) throw new Error(`G2 D plan continuation failed: ${continued.code}: ${continued.detail}`);
    const persisted = fixture.service.snapshotSync();
    expect(persisted.runtime.deliveryAnchors.get(task.id)).toMatchObject({
      repoDir: repo,
      worktreeDir: anchor.worktreeDir,
      branch: anchor.branch,
      baseSha: baselineSha,
    });
    const prompt = buildContext(config, persisted.tasks.get(task.id)!, persisted, false);
    expect(prompt).toContain('scenario=续跑');
    expect(prompt).toContain('- 当前任务 body（任务说明，非合同）：\nD_PLAN_ADOPTED_RESUME');
    expect(prompt).toContain(`activePlan=${active.planRef!.id}@${active.planRef!.revision}:${plan.ref.digest}`);
    expect(prompt).toContain('plan:');
    expect(prompt).toContain(`repoDir=${repo}`);
    expect(prompt).toContain(`worktreeDir=${anchor.worktreeDir}`);
    expect(prompt).toContain('delivery keys (handoff.metadata; derived from describeRoleDelivery)');
  });

  it('keeps D execution obligation coverage open while checking persisted run data', async () => {
    const fixture = await evidenceFixture();
    const redRunId = await fixture.appendRedRun(fixture.d.id, fixture.d.sessionId, fixture.codeState);
    const state = fixture.service.snapshotSync();
    const spec = await fixture.service.createSpecCard(fixture.chainId, {
      problem: 'G2 greenfield', solution: 'Bind the approved greenfield fact', user_stories: [],
      impl_decisions: [], testing: 'D prompt binding', out_of_scope: 'None',
    }, 'human', null, null, null, undefined, true);
    await fixture.service.approveSpecCard(spec.id, 'human');
    const persistedSpec = fixture.service.snapshotSync().specCards.get(spec.id)!;
    const greenfield = persistedSpec.greenfield === true;
    expect(greenfield).toBe(true);
    const runs = [...state.contracts!.runs.values()];
    const assessments = [...state.contracts!.assessments.values()];
    const redRun = runs.find(run => run.origin === 'red-capture')!;
    const redAssessment = assessments.find(a => a.category === 'expected-red' && a.runId === redRun.id)!;
    expect(redRun).toBeDefined();
    expect(redAssessment).toBeDefined();
    expect(persistedSpec.greenfield).toBe(true);
    expect(redRun.taskId).toBe(fixture.d.id);
    expect(redAssessment.runId).toBe(redRun.id);
  });

  it('binds the persisted accepted DT review to W3 initial and production-admitted rework cells', async () => {
    const fixture = await reviewCompletionFixture({
      artifactStore: true,
      claimDt: false,
      phaseReady: true,
      richContract: true,
    });
    fixtures.push(fixture);
    await fixture.service.claimTask(fixture.dt.id, 'system');
    await fixture.service.completeTask(fixture.dt.id, fixture.accepted(), 'dt', { boundTaskId: fixture.dt.id });
    const state = fixture.service.snapshotSync();
    const record = state.contracts!.reviews.get(fixture.dt.id)!;
    expect(record).toBeDefined();
    const initial = await taskFor(fixture, 'w', 'kb', 'W3_ACCEPTED_REVIEW_initial');
    const initialPrompt = buildContext(config, initial, state, false);
    expect(initialPrompt).toContain('scenario=首卡');
    expect(initialPrompt).toContain(`accepted review ${fixture.dt.id}`);
    expect(initialPrompt).toContain(`review:${fixture.dt.id}`);
    expect(initialPrompt).toContain(record.result.path);
    expect(initialPrompt).toContain(`acceptedReview=review:${fixture.dt.id}`);

    const reworkFixture = await reviewCompletionFixture({
      artifactStore: true,
      claimDt: false,
      phaseReady: true,
      richContract: true,
    });
    fixtures.push(reworkFixture);
    const rework = await createAcceptedReworkW3(reworkFixture, 'W3_ACCEPTED_REVIEW_rework');
    const reworkState = reworkFixture.service.snapshotSync();
    const reworkCreated = reworkState.events.find(event =>
      event.taskId === rework.id && event.kind === 'task/created')!;
    const reworkReceipt = [...reworkState.runtime.phaseCards.values()]
      .find(receipt => receipt.taskId === rework.id)!;
    expect(reworkReceipt).toMatchObject({
      target: { kind: 'orchestration', chainId: reworkFixture.chainId, phase: 'w3' },
      taskId: rework.id,
      assignee: 'w',
      mode: 'kb',
    });
    expect(reworkCreated.payload['phaseCardCommit']).toMatchObject({
      phase: 'w3',
      createRequestId: reworkReceipt.createRequestId,
      callId: reworkReceipt.callId,
      parentTaskIds: rework.parents,
    });
    const reworkPrompt = buildContext(config, rework, reworkState, false);
    expect(reworkPrompt).toContain('scenario=返工');
    expect(reworkPrompt).toContain('- 当前任务 body（任务说明，非合同）：\nW3_ACCEPTED_REVIEW_rework');
    const reworkReview = [...reworkState.contracts!.reviews.values()]
      .find(value => value.reasonKind === 'accepted'
        && value.target.kind === 'delivery'
        && value.target.taskId === rework.parents[0])!;
    expect(reworkPrompt).toContain(`accepted review ${reworkReview.reviewTaskId}`);
    expect(reworkPrompt).toContain(`review:${reworkReview.reviewTaskId}`);
    expect(reworkPrompt).toContain(reworkReview.result.path);
    expect(reworkPrompt).toContain(`acceptedReview=review:${reworkReview.reviewTaskId}`);
  });

  it('binds a W3 accepted review after a persisted claim, block and unblock resume history', async () => {
    const fixture = await evidenceFixture();
    await fixture.service.claimTask(fixture.dt.id, 'system');
    await fixture.service.completeTask(fixture.dt.id, fixture.accepted(), 'dt', { boundTaskId: fixture.dt.id });
    const w3 = await seedV2TaskStateForDownstreamTest(fixture.service, {
      chainId: fixture.chainId,
      title: 'W3 persisted resume',
      assignee: 'w',
      mode: 'kb',
      body: 'W3_PERSISTED_RESUME',
      parents: [fixture.d.id],
    });
    await fixture.service.claimTask(w3.id, 'system');
    await fixture.service.blockTask(w3.id, 'publication paused for resume evidence', 'system');
    await fixture.service.unblockTask(w3.id, 'human resumed publication', 'human');
    const persisted = fixture.service.snapshotSync();
    const task = persisted.tasks.get(w3.id)!;
    expect(task.status).toBe('ready');
    expect(persisted.events.filter(event =>
      event.taskId === w3.id
      && (event.kind === 'task/claimed' || event.kind === 'task/blocked' || event.kind === 'task/unblocked')))
      .toHaveLength(3);
    const record = persisted.contracts!.reviews.get(fixture.dt.id)!;
    const prompt = buildContext(config, task, persisted, false);
    expect(prompt).toContain('scenario=续跑');
    expect(prompt).toContain(`accepted review ${fixture.dt.id}`);
    expect(prompt).toContain(`review:${fixture.dt.id}`);
    expect(prompt).toContain(record.result.path);
    expect(prompt).toContain(`acceptedReview=review:${fixture.dt.id}`);
  });

  it('binds the persisted recovery checkpoint to D resume without inventing an interruption', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'g2-recovery-checkpoint-')));
    temporaryDirs.push(root);
    const { repo, baselineSha } = createDeliveryRepo(root);
    const fixture = await reviewCompletionFixture({
      artifactStore: true,
      claimD: false,
      completeD: false,
      adoptRuntime: true,
      approvedSpec: true,
      richContract: true,
      deferRuntimeRound: true,
      deliveryRepo: { repoDir: repo, baselineSha, branch: 'main' },
    });
    fixtures.push(fixture);
    const d = fixture.service.snapshotSync().tasks.get(fixture.d.id)!;
    const target = { kind: 'task' as const, chainId: fixture.chainId, taskId: d.id };
    const round = await fixture.service.openRuntimeRound(target);
    const identity = await fixture.service.reserveRuntimeAttempt(target, round.id);
    const anchor = await prepareDeliveryWorktree({
      chainId: fixture.chainId,
      taskId: d.id,
      repoDir: repo,
      storageDir: join(root, 'delivery-storage'),
      baseSha: baselineSha,
      sourceTaskId: null,
    });
    await fixture.service.bindRuntimeDeliveryAnchor(identity, anchor);
    await fixture.service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64),
      taskFactsDigest: 'b'.repeat(64),
      contractRefs: [],
    });
    await fixture.service.interruptRuntime(identity, {
      id: 'g2-revision-priority-interruption',
      identity,
      target,
      code: 'runtime-unavailable',
      category: 'runtime-assembly',
      source: 'host',
      confidence: 'verified',
      detail: 'G2 revision checkpoint priority interruption',
      evidenceRefs: [],
    });
    const continued = await runtimeControlFor(fixture.service).continueFromBoard({
      requestId: 'g2-revision-priority-continuation',
      target,
      expectedInterruptionId: 'g2-revision-priority-interruption',
    }, quiescenceHostStub());
    if (!continued.ok) throw new Error(`G2 revision priority continuation failed: ${continued.code}: ${continued.detail}`);
    const resumedIdentity = await fixture.service.reserveRuntimeAttempt(target, continued.roundId);
    await fixture.service.activateRuntimeAttempt(resumedIdentity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'c'.repeat(64),
      taskFactsDigest: 'd'.repeat(64),
      contractRefs: [],
    });
    const artifact = await fixture.artifacts.putJson({
      candidate: 'narrow the approved runner method',
      reason: 'G2 recovery checkpoint fixture',
    });
    const candidate: RevisionCandidateRecord = {
      id: 'g2-recovery-candidate',
      ref: { id: 'g2-recovery-candidate', revision: 1, digest: canonicalDigest('g2-recovery-candidate') },
      artifact,
      requestingTaskId: d.id,
      policyRef: fixture.policyRef,
      planRef: fixture.planRef,
      codeDigest: 'a'.repeat(64),
    };
    await fixture.service.requestRevision({
      taskId: d.id,
      candidate,
      reason: 'G2 persisted revision recovery checkpoint',
    }, 'd');
    const blocked = fixture.service.snapshotSync();
    const checkpoint = blocked.contracts!.recoveries.get(`revision:${candidate.id}`)!;
    expect(checkpoint).toMatchObject({
      requestId: `revision:${candidate.id}`,
      taskId: d.id,
      step: 'requested',
      candidateRef: candidate.ref,
      errorRef: null,
    });
    const persistedAnchor = blocked.runtime.deliveryAnchors.get(d.id);
    expect(persistedAnchor).toMatchObject({
      repoDir: repo,
      worktreeDir: anchor.worktreeDir,
      branch: anchor.branch,
      baseSha: baselineSha,
      identity,
      chainId: fixture.chainId,
      taskId: d.id,
    });
    const prompt = buildContext(config, blocked.tasks.get(d.id)!, blocked, true);
    const recovery = resolveRecoveryFacts(blocked, blocked.tasks.get(d.id)!)[0]!;
    const block = blocked.events.find(event => event.taskId === d.id && event.kind === 'task/blocked')!;
    const comment = blocked.events.find(event => event.taskId === d.id && event.kind === 'task/commented')!;
    expect(prompt).toContain('scenario=续跑');
    expect(prompt).toContain('checkpoint=requested');
    expect(prompt).toContain('Continue from the persisted recovery checkpoint.');
    expect(prompt).toContain(`recovery:${checkpoint.requestId}`);
    expect(recovery.status).toBe('blocked');
    expect(recovery.sourceRefs).toEqual([
      `event:${block.seq}`,
      `event:${comment.seq}`,
      `recovery:${checkpoint.requestId}`,
    ]);
    expect(prompt).not.toContain('checkpoint=continue:g2-revision-priority-continuation');
    expect(prompt).not.toContain('checkpoint=interruption:g2-revision-priority-interruption');
    expect(prompt).not.toContain('checkpoint=unknown');
  });

  it('derives checkpoint facts from a real interrupted and continued task', async () => {
    const fixture = await evidenceFixture({ adoptRuntime: true });
    const task = await seedV2TaskStateForDownstreamTest(fixture.service, {
      chainId: fixture.chainId,
      title: 'G2 recovery fallback',
      assignee: 'dt',
      mode: 'review-impl',
      body: 'G2_RECOVERY_FALLBACK',
      parents: [fixture.d.id],
    });
    const target = { kind: 'task' as const, chainId: fixture.chainId, taskId: task.id };
    const round = await fixture.service.openRuntimeRound(target);
    const identity = await fixture.service.reserveRuntimeAttempt(target, round.id);
    await fixture.service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64),
      taskFactsDigest: 'b'.repeat(64),
      contractRefs: [],
    });
    await fixture.service.interruptRuntime(identity, {
      id: 'g2-recovery-current-interruption',
      identity,
      target,
      code: 'runtime-unavailable',
      category: 'runtime-assembly',
      source: 'host',
      confidence: 'verified',
      detail: 'G2 current interruption checkpoint',
      evidenceRefs: [],
    });

    const interrupted = fixture.service.snapshotSync();
    const interruptedPrompt = buildContext(config, interrupted.tasks.get(task.id)!, interrupted, true);
    const interruptedRecovery = resolveRecoveryFacts(interrupted, interrupted.tasks.get(task.id)!)[0]!;
    const interruptedEvent = interrupted.events.find(event =>
      event.taskId === task.id && event.kind === 'runtime/interrupted'
      && event.payload['id'] === 'g2-recovery-current-interruption')!;
    expect(interruptedRecovery.status).toBe('unknown');
    expect(interruptedRecovery.sourceRefs).toEqual([
      `event:${interruptedEvent.seq}`,
      'interruption:g2-recovery-current-interruption',
    ]);
    expect(interruptedPrompt).toContain('recovery.status=unknown');
    expect(interruptedPrompt).toContain('checkpoint=interruption:g2-recovery-current-interruption');
    expect(interruptedPrompt).toContain('Continue from the recorded current runtime interruption.');
    expect(interruptedPrompt).toContain('interruption:g2-recovery-current-interruption');

    const continued = await runtimeControlFor(fixture.service).continueFromBoard({
      requestId: 'g2-recovery-current-continuation',
      target,
      expectedInterruptionId: 'g2-recovery-current-interruption',
    }, quiescenceHostStub());
    if (!continued.ok) throw new Error(`G2 recovery continuation failed: ${continued.code}: ${continued.detail}`);

    const resumed = fixture.service.snapshotSync();
    const resumedPrompt = buildContext(config, resumed.tasks.get(task.id)!, resumed, true);
    const resumedRecovery = resolveRecoveryFacts(resumed, resumed.tasks.get(task.id)!)[0]!;
    const continuationEvent = resumed.events.find(event =>
      event.taskId === task.id && event.kind === 'runtime/continue-requested'
      && event.payload['requestId'] === 'g2-recovery-current-continuation')!;
    expect(resumedRecovery.status).toBe('unknown');
    expect(resumedRecovery.sourceRefs).toEqual([
      `event:${interruptedEvent.seq}`,
      `event:${continuationEvent.seq}`,
      'continue:g2-recovery-current-continuation',
    ]);
    expect(resumedPrompt).toContain('checkpoint=continue:g2-recovery-current-continuation');
    expect(resumedPrompt).toContain('Continue from the granted continuation receipt.');
    expect(resumedPrompt).toContain('continue:g2-recovery-current-continuation');
    expect(resumedPrompt).not.toContain('checkpoint=interruption:g2-recovery-current-interruption');
  });

  it('does not use a previous interruption as the current recovery checkpoint', async () => {
    const fixture = await evidenceFixture({ adoptRuntime: true });
    const task = await seedV2TaskStateForDownstreamTest(fixture.service, {
      chainId: fixture.chainId,
      title: 'G2 previous interruption',
      assignee: 'dt',
      mode: 'review-impl',
      body: 'G2_PREVIOUS_INTERRUPTION',
      parents: [fixture.d.id],
    });
    const target = { kind: 'task' as const, chainId: fixture.chainId, taskId: task.id };
    const round = await fixture.service.openRuntimeRound(target);
    const identity = await fixture.service.reserveRuntimeAttempt(target, round.id);
    await fixture.service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64),
      taskFactsDigest: 'b'.repeat(64),
      contractRefs: [],
    });
    await fixture.service.interruptRuntime(identity, {
      id: 'g2-previous-interruption',
      identity,
      target,
      code: 'runtime-unavailable',
      category: 'runtime-assembly',
      source: 'host',
      confidence: 'verified',
      detail: 'G2 previous interruption must not become current',
      evidenceRefs: [],
    });
    const continued = await runtimeControlFor(fixture.service).continueFromBoard({
      requestId: 'g2-previous-continuation',
      target,
      expectedInterruptionId: 'g2-previous-interruption',
    }, quiescenceHostStub());
    if (!continued.ok) throw new Error(`G2 previous continuation failed: ${continued.code}: ${continued.detail}`);
    const continuedIdentity = await fixture.service.reserveRuntimeAttempt(target, continued.roundId);
    await fixture.service.activateRuntimeAttempt(continuedIdentity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'c'.repeat(64),
      taskFactsDigest: 'd'.repeat(64),
      contractRefs: [],
    });
    await fixture.service.interruptRuntime(continuedIdentity, {
      id: 'g2-newer-interruption',
      identity: continuedIdentity,
      target,
      code: 'runtime-unavailable',
      category: 'runtime-assembly',
      source: 'host',
      confidence: 'verified',
      detail: 'G2 newer current interruption',
      evidenceRefs: [],
    });

    const state = fixture.service.snapshotSync();
    const recovery = resolveRecoveryFacts(state, state.tasks.get(task.id)!)[0]!;
    const newerInterruptionEvent = state.events.find(event =>
      event.taskId === task.id && event.kind === 'runtime/interrupted'
      && event.payload['id'] === 'g2-newer-interruption')!;
    expect(recovery.runtimeInterruption).toMatchObject({ id: 'g2-newer-interruption', scope: 'current' });
    expect(recovery.checkpoint).toBe('interruption:g2-newer-interruption');
    expect(recovery.sourceRefs).toEqual([
      `event:${newerInterruptionEvent.seq}`,
      'interruption:g2-newer-interruption',
    ]);
  });

  it('uses the valid continuation receipt without promoting its previous interruption', async () => {
    const fixture = await evidenceFixture({ adoptRuntime: true });
    const task = await seedV2TaskStateForDownstreamTest(fixture.service, {
      chainId: fixture.chainId,
      title: 'G2 receipt previous interruption',
      assignee: 'dt',
      mode: 'review-impl',
      body: 'G2_RECEIPT_PREVIOUS_INTERRUPTION',
      parents: [fixture.d.id],
    });
    const target = { kind: 'task' as const, chainId: fixture.chainId, taskId: task.id };
    const round = await fixture.service.openRuntimeRound(target);
    const identity = await fixture.service.reserveRuntimeAttempt(target, round.id);
    await fixture.service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64),
      taskFactsDigest: 'b'.repeat(64),
      contractRefs: [],
    });
    await fixture.service.interruptRuntime(identity, {
      id: 'g2-previous-only-interruption',
      identity,
      target,
      code: 'runtime-unavailable',
      category: 'runtime-assembly',
      source: 'host',
      confidence: 'verified',
      detail: 'G2 previous-only interruption',
      evidenceRefs: [],
    });
    const continued = await runtimeControlFor(fixture.service).continueFromBoard({
      requestId: 'g2-previous-only-continuation',
      target,
      expectedInterruptionId: 'g2-previous-only-interruption',
    }, quiescenceHostStub());
    if (!continued.ok) throw new Error(`G2 previous-only continuation failed: ${continued.code}: ${continued.detail}`);

    const state = fixture.service.snapshotSync();
    const receipt = state.runtime.continueReceipts.get('g2-previous-only-continuation')!;
    const interruptionEvent = state.events.find(event =>
      event.taskId === task.id && event.kind === 'runtime/interrupted'
      && event.payload['id'] === 'g2-previous-only-interruption')!;
    const continuationEvent = state.events.find(event =>
      event.taskId === task.id && event.kind === 'runtime/continue-requested'
      && event.payload['requestId'] === 'g2-previous-only-continuation')!;
    expect(receipt.roundId).toBe(state.runtime.currentByTarget.get(
      JSON.stringify(['task', fixture.chainId, task.id]),
    )?.roundId);
    const recovery = resolveRecoveryFacts(state, state.tasks.get(task.id)!)[0]!;
    expect(recovery.runtimeInterruption).toMatchObject({ id: 'g2-previous-only-interruption', scope: 'previous' });
    expect(recovery.checkpoint).toBe('continue:g2-previous-only-continuation');
    expect(recovery.nextAction).toBe('Continue from the granted continuation receipt.');
    expect(recovery.status).toBe('unknown');
    expect(recovery.sourceRefs).toEqual([
      `event:${interruptionEvent.seq}`,
      `event:${continuationEvent.seq}`,
      'continue:g2-previous-only-continuation',
    ]);
    expect(buildContext(config, state.tasks.get(task.id)!, state, true))
      .toContain('checkpoint=continue:g2-previous-only-continuation');
  });

  it('reuses the active continuation round without treating the round API as a new receipt', async () => {
    const fixture = await evidenceFixture({ adoptRuntime: true });
    const task = await seedV2TaskStateForDownstreamTest(fixture.service, {
      chainId: fixture.chainId,
      title: 'G2 stale receipt',
      assignee: 'dt',
      mode: 'review-impl',
      body: 'G2_STALE_RECEIPT',
      parents: [fixture.d.id],
    });
    const target = { kind: 'task' as const, chainId: fixture.chainId, taskId: task.id };
    const round = await fixture.service.openRuntimeRound(target);
    const identity = await fixture.service.reserveRuntimeAttempt(target, round.id);
    await fixture.service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64),
      taskFactsDigest: 'b'.repeat(64),
      contractRefs: [],
    });
    await fixture.service.interruptRuntime(identity, {
      id: 'g2-stale-receipt-interruption',
      identity,
      target,
      code: 'runtime-unavailable',
      category: 'runtime-assembly',
      source: 'host',
      confidence: 'verified',
      detail: 'G2 stale receipt interruption',
      evidenceRefs: [],
    });
    const continued = await runtimeControlFor(fixture.service).continueFromBoard({
      requestId: 'g2-stale-receipt-continuation',
      target,
      expectedInterruptionId: 'g2-stale-receipt-interruption',
    }, quiescenceHostStub());
    if (!continued.ok) throw new Error(`G2 stale receipt continuation failed: ${continued.code}: ${continued.detail}`);
    const currentBeforeLater = fixture.service.snapshotSync().runtime.currentByTarget.get(
      JSON.stringify(['task', fixture.chainId, task.id]),
    )!;
    const later = await fixture.service.openRuntimeRound(target);
    expect(later.id).toBe(currentBeforeLater.roundId);

    const state = fixture.service.snapshotSync();
    const current = state.runtime.currentByTarget.get(JSON.stringify(['task', fixture.chainId, task.id]))!;
    expect(current.roundId).toBe(later.id);
    expect(state.runtime.continueReceipts.get('g2-stale-receipt-continuation')?.roundId).toBe(continued.roundId);
    const recovery = resolveRecoveryFacts(state, state.tasks.get(task.id)!)[0]!;
    const interruptionEvent = state.events.find(event =>
      event.taskId === task.id && event.kind === 'runtime/interrupted'
      && event.payload['id'] === 'g2-stale-receipt-interruption')!;
    const continuationEvent = state.events.find(event =>
      event.taskId === task.id && event.kind === 'runtime/continue-requested'
      && event.payload['requestId'] === 'g2-stale-receipt-continuation')!;
    expect(recovery.checkpoint).toBe('continue:g2-stale-receipt-continuation');
    expect(recovery.runtimeInterruption).toMatchObject({ id: 'g2-stale-receipt-interruption', scope: 'previous' });
    expect(recovery.sourceRefs).toEqual([
      `event:${interruptionEvent.seq}`,
      `event:${continuationEvent.seq}`,
      'continue:g2-stale-receipt-continuation',
    ]);
  });

  it('does not project another card interruption or continuation as this card checkpoint', async () => {
    const fixture = await evidenceFixture({ adoptRuntime: true });
    const source = await seedV2TaskStateForDownstreamTest(fixture.service, {
      chainId: fixture.chainId,
      title: 'G2 recovery source',
      assignee: 'dt',
      mode: 'review-impl',
      body: 'G2_RECOVERY_SOURCE',
      parents: [fixture.d.id],
    });
    const target = await seedV2TaskStateForDownstreamTest(fixture.service, {
      chainId: fixture.chainId,
      title: 'G2 recovery target',
      assignee: 'dt',
      mode: 'review-impl',
      body: 'G2_RECOVERY_TARGET',
      parents: [fixture.d.id],
    });
    const sourceTarget = { kind: 'task' as const, chainId: fixture.chainId, taskId: source.id };
    const round = await fixture.service.openRuntimeRound(sourceTarget);
    const identity = await fixture.service.reserveRuntimeAttempt(sourceTarget, round.id);
    await fixture.service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64),
      taskFactsDigest: 'b'.repeat(64),
      contractRefs: [],
    });
    await fixture.service.interruptRuntime(identity, {
      id: 'g2-foreign-card-interruption',
      identity,
      target: sourceTarget,
      code: 'runtime-unavailable',
      category: 'runtime-assembly',
      source: 'host',
      confidence: 'verified',
      detail: 'G2 source-card interruption',
      evidenceRefs: [],
    });
    const continued = await runtimeControlFor(fixture.service).continueFromBoard({
      requestId: 'g2-foreign-card-continuation',
      target: sourceTarget,
      expectedInterruptionId: 'g2-foreign-card-interruption',
    }, quiescenceHostStub());
    if (!continued.ok) throw new Error(`G2 source continuation failed: ${continued.code}: ${continued.detail}`);

    const state = fixture.service.snapshotSync();
    const recovery = resolveRecoveryFacts(state, state.tasks.get(target.id)!)[0]!;
    expect(recovery.checkpoint).toBeNull();
    expect(recovery.runtimeInterruption ?? null).toBeNull();
    expect(recovery.sourceRefs).toEqual([]);
  });

  it('keeps the recovery checkpoint null when no permitted source exists', async () => {
    const fixture = await evidenceFixture({ adoptRuntime: true });
    const task = await seedV2TaskStateForDownstreamTest(fixture.service, {
      chainId: fixture.chainId,
      title: 'G2 no recovery source',
      assignee: 'dt',
      mode: 'review-impl',
      body: 'G2_NO_RECOVERY_SOURCE',
      parents: [fixture.d.id],
    });
    const state = fixture.service.snapshotSync();
    const recovery = resolveRecoveryFacts(state, state.tasks.get(task.id)!)[0]!;
    expect(recovery.checkpoint).toBeNull();
    expect(recovery.runtimeInterruption ?? null).toBeNull();
    expect(recovery.status).toBe('unknown');
    expect(recovery.sourceRefs).toEqual([]);
  });

  it('does not treat a blocked and unblocked task as an interruption checkpoint', async () => {
    const fixture = await evidenceFixture();
    const task = await seedV2TaskStateForDownstreamTest(fixture.service, {
      chainId: fixture.chainId,
      title: 'G2 block recovery without interruption',
      assignee: 'dt',
      mode: 'review-impl',
      body: 'G2_BLOCK_RECOVERY',
      parents: [fixture.d.id],
    });
    await fixture.service.claimTask(task.id, 'system');
    await fixture.service.blockTask(task.id, 'review paused for evidence', 'system');
    await fixture.service.unblockTask(task.id, 'human resumed the review', 'human');
    const state = fixture.service.snapshotSync();
    const recovery = resolveRecoveryFacts(state, state.tasks.get(task.id)!)[0]!;
    const block = state.events.find(event => event.taskId === task.id && event.kind === 'task/blocked')!;
    const unblock = state.events.find(event => event.taskId === task.id && event.kind === 'task/unblocked')!;
    expect(recovery.status).toBe('unblocked');
    expect(recovery.unblockReason).toBe('human resumed the review');
    expect(recovery.checkpoint).toBeNull();
    expect(recovery.runtimeInterruption ?? null).toBeNull();
    expect(recovery.sourceRefs).toEqual([`event:${block.seq}`, `event:${unblock.seq}`]);
  });


  it('binds the persisted DT run and assessment evidence to DT resume', async () => {
    const fixture = await evidenceFixture();
    const task = await seedV2TaskStateForDownstreamTest(fixture.service, {
      chainId: fixture.chainId,
      title: 'G2 DT persisted resume',
      assignee: 'dt',
      mode: 'review-impl',
      body: 'DT_EXECUTION_RUNS_RESUME',
      parents: [fixture.d.id],
    });
    await fixture.service.claimTask(task.id, 'system');
    await fixture.service.blockTask(task.id, 'review interrupted for resume evidence', 'system');
    await fixture.service.unblockTask(task.id, 'human resumed the persisted review', 'human');
    const state = fixture.service.snapshotSync();
    const runs = [...state.contracts!.runs.values()].filter(run => run.taskId === fixture.d.id);
    const assessments = [...state.contracts!.assessments.values()]
      .filter(assessment => runs.some(run => run.id === assessment.runId));
    expect(runs).toHaveLength(1);
    expect(assessments).toHaveLength(1);
    const persisted = state.tasks.get(task.id)!;
    expect(persisted.status).toBe('ready');
    expect(state.events.filter(event => event.taskId === task.id
      && (event.kind === 'task/claimed' || event.kind === 'task/blocked' || event.kind === 'task/unblocked')))
      .toHaveLength(3);
    const prompt = buildContext(config, persisted, state, false);
    expect(prompt).toContain('scenario=续跑');
    expect(prompt).toContain('- 当前任务 body（任务说明，非合同）：\nDT_EXECUTION_RUNS_RESUME');
    for (const run of runs) expect(prompt).toContain(`run:${run.id}`);
    for (const assessment of assessments) expect(prompt).toContain(`assessment:${assessment.id}`);
  });

  it('binds persisted review issue content without claiming persistent rework card coverage', async () => {
    const fixture = await evidenceFixture();
    const reviewTask = fixture.dt;
    const issues = [{
      refs: ['target-a'],
      severity: 'high' as const,
      resolved: false,
      title: 'G2 issue title',
      location: 'src/dispatcher/example.ts:12',
      problem: 'G2 issue problem',
      basis: 'G2 acceptance criterion',
      fix: 'G2 suggested fix',
    }];
    await fixture.service.claimTask(reviewTask.id, 'system');
    await fixture.service.completeTask(reviewTask.id,
      fixture.accepted({ verdict: 'fail', acceptance: 'rejected', issues }),
      'dt', { boundTaskId: reviewTask.id });
    const state = fixture.service.snapshotSync();
    const recorded = state.handoffs.get(reviewTask.id)!.metadata['review_evidence'] as { issues: typeof issues };
    expect(recorded.issues[0]).toMatchObject(issues[0]);

    const cells = [
      ['p', 'resume'], ['pt', 'resume'], ['w', 'rework'],
      ['d', 'resume'], ['dt', 'resume'], ['w', 'resume'],
    ] as const satisfies readonly (readonly ['p' | 'pt' | 'w' | 'd' | 'dt', 'rework' | 'resume'])[];
    for (const [role, scenario] of cells) {
      const task = await taskFor(fixture, role, role === 'w' ? 'kb' : 'review-impl', `REVIEW_CONTENT_${role}_${scenario}`);
      const rework = {
        ...task,
        reworkOfTaskId: fixture.d.id,
        reworkReviewTaskId: reviewTask.id,
        parents: [...task.parents, reviewTask.id],
      };
      const prompt = buildContext(config, rework, fixture.service.snapshotSync(), scenario === 'resume');
      expect(prompt, `${role}/${scenario} issue ref`).toContain('target-a');
      expect(prompt, `${role}/${scenario} issue criterion`).toContain('G2 acceptance criterion');
      expect(prompt, `${role}/${scenario} issue detail`).toContain('G2 issue problem');
      expect(prompt, `${role}/${scenario} issue suggestion`).toContain('G2 suggested fix');
      if (scenario === 'rework') {
        if (role === 'w') {
          expect(prompt, `${role}/${scenario} missing accepted review`).toContain('acceptedReview=missing');
          expect(prompt, `${role}/${scenario} no unbound revision`).not.toContain(`revision:${reviewTask.id}`);
          expect(prompt, `${role}/${scenario} no unbound guidance`).not.toContain('Current review guidance is bound to this rework.');
        } else {
          expect(prompt, `${role}/${scenario} active revision`).toContain(`revision:${reviewTask.id}`);
          expect(prompt, `${role}/${scenario} review guidance`).toContain('Current review guidance is bound to this rework.');
        }
      }
    }
  });

  it('binds two distinct W2 publication records through the trusted publication service', async () => {
    const fixture = await reviewCompletionFixture({ artifactStore: true, claimDt: false, completeD: false, richContract: true });
    fixtures.push(fixture);
    const dir = mkdtempSync(join(tmpdir(), 'g2-w2-publication-'));
    temporaryDirs.push(dir);
    const eventDir = join(dir, 'events');
    const events = JSON.parse(JSON.stringify(fixture.service.snapshotSync().events)
      .replaceAll(fixture.chainId, 'ch_g2_publication')) as Array<Record<string, unknown>>;
    const chainId = 'ch_g2_publication';
    const pTaskId = 't_review_completion_p';
    const proposalEvent = events.find(event => event['kind'] === 'contract/plan-proposed')!;
    proposalEvent['taskId'] = pTaskId;
    proposalEvent['chainId'] = chainId;
    proposalEvent['payload'] = { ...(proposalEvent['payload'] as Record<string, unknown>), producerTaskId: pTaskId, chainId };
    const proposalIndex = events.indexOf(proposalEvent);
    events.splice(proposalIndex, 0, {
      chainId, taskId: pTaskId, kind: 'task/created', author: 'v', at: 2,
      payload: {
        id: pTaskId, chainId, title: 'P plan', body: '', assignee: 'p', status: 'todo', mode: 'openspec',
        priority: 1, parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [],
        sessionId: `kbn-${pTaskId}`, reworkOfTaskId: null, resumeSessionId: null,
        reviewAttempt: 0, reviewStatus: 'not-required', capabilities: null,
      },
    });
    const store = new FileEventStore(eventDir);
    await store.appendBatch(events.map(({ seq: _seq, ...event }) => event as never));
    const service = new KanbanService(
      store, undefined, undefined,
      (task, state) => resolveReviewDeliveryContext(state, task, 'dt'),
    );
    service.setContractArtifactStore(fixture.artifacts);
    const pTask = service.snapshotSync().tasks.get(pTaskId)!;
    await service.claimTask(pTask.id, 'system');
    const completion = await service.completeTask(pTask.id, {
      summary: 'plan', completedAt: 20,
      metadata: v2PDelivery({
        artifactsPath: fixture.codeState.worktreeDir,
        planBody: fixture.planBody,
        policyRef: fixture.policyRef,
        planRef: fixture.planRef,
      }) as Record<string, unknown>,
    }, 'p', { boundTaskId: pTask.id });
    expect(completion).toMatchObject({ status: 'done' });

    const publications = [];
    for (const suffix of ['first', 'second']) {
      const w2 = await seedV2TaskStateForDownstreamTest(service, {
        chainId, title: `G2 W2 ${suffix}`, assignee: 'w', mode: 'kb',
        body: `W2_PUBLICATION_${suffix}`, parents: [pTask.id],
      }, 'v');
      await service.claimTask(w2.id, 'system');
      const sink = publicationWriter();
      const content = `# W2 ${suffix}\n\nG2 durable publication ${suffix}\n`;
      const result = await new ContractPublicationService({
        kanban: service, artifacts: fixture.artifacts, mode: 'remote',
      }).publishForTask(w2.id, content, sink.writer);
      const persisted = service.snapshotSync();
      const record = persisted.contracts!.publications.get(w2.id)!;
      expect(record, `${suffix} persisted publication record`).toMatchObject({
        phase: 'w2', pagePath: result.pagePath, contentDigest: sha256Utf8(sink.pages.get(result.pagePath)!),
      });
      const prompt = buildContext(config, w2, persisted, true);
      expect(prompt, `${suffix} W2 page path`).toContain(`pagePath=${record.pagePath}`);
      expect(prompt, `${suffix} W2 publication checkpoint`).toContain(`publicationCheckpoint=verified:${record.contentDigest}`);
      expect(prompt, `${suffix} W2 publication result`).toContain(`publicationCheckpoint=verified:${record.contentDigest}`);
      expect(prompt, `${suffix} W2 publication must not be missing`).not.toContain('publicationCheckpoint=missing');
      publications.push(record);
    }
    expect(publications[0]!.pagePath).not.toBe(publications[1]!.pagePath);
    expect(publications[0]!.contentDigest).not.toBe(publications[1]!.contentDigest);
  });

  it('keeps D checklist initial/rework coverage open while binding the real resume lifecycle', async () => {
    const fixture = await evidenceFixture();
    const state = fixture.service.snapshotSync();
    const task = await taskFor(fixture, 'd', 'review-impl', 'D_CHECKLIST_LIFECYCLE');
    const prompt = buildContext(config, task, fixture.service.snapshotSync(), true);
    expect(prompt).toContain('scenario=续跑');
    expect(prompt).toContain('delivery rules: plan-coverage, git-commit-real, method-evidence');
    expect(prompt).toContain('plan-coverage: 交付与当前计划项及其验证要求对齐。');
    expect(prompt).toContain('只有系统闸记录（contract runs/assessments）能证明命令已运行');
    expect(state.contracts!.active.has(fixture.chainId)).toBe(true);
  });

  it('binds the reviewed P proposal ref and digest for rework P through a persisted PT plan-failure review chain', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'g2-reviewed-proposal-'));
    temporaryDirs.push(dir);
    const { service, chain, sourceP, policyRef } = await reviewedProposalFixture(dir);
    expect(service.snapshotSync().tasks.get(sourceP.id)?.status).toBe('done');
    const sourceCompletion = service.snapshotSync().events.find(event =>
      event.taskId === sourceP.id && event.kind === 'task/completed')!;
    const proposalEvent = [...service.snapshotSync().events].find(event =>
      event.kind === 'contract/plan-proposed' && event.taskId === sourceP.id
      && event.seq < sourceCompletion.seq)!;
    expect(proposalEvent, 'persisted proposal from completed source P').toBeDefined();
    const proposedPlan = proposalEvent.payload['plan'] as { ref: { id: string; revision: number; digest: string } };
    const planRef = proposedPlan.ref;
    const ptReview = await seedV2TaskStateForDownstreamTest(service, {
      chainId: chain.id, title: 'G2 PT plan review', assignee: 'pt', mode: 'review-plan',
      body: 'P_REVIEWED_PROPOSAL_PT_REVIEW', parents: [sourceP.id],
    });
    await service.claimTask(ptReview.id, 'system');
    await service.completeTask(ptReview.id, {
      summary: 'PT rejected the persisted proposal',
      completedAt: 50,
      metadata: {
        review_evidence: {
          target: { kind: 'plan', taskId: sourceP.id, policyRef, planRef: proposedPlan.ref },
          verdict: 'fail',
          evidenceRefs: ['analysis-a'],
          gaps: [],
          issues: [{
            severity: 'high', title: 'G2 reviewed proposal gap', resolved: false,
            location: 'docs/plan.md:1', basis: 'target-a',
            problem: 'The persisted proposal omits the required verification.', refs: ['target-a'],
          }],
        },
        reviewPage: 'reviews/g2-pt-plan-failure.md',
      },
    }, 'pt', { boundTaskId: ptReview.id });
    const reviewed = service.snapshotSync();
    const reviewRecord = reviewed.contracts!.reviews.get(ptReview.id)!;
    expect(reviewRecord, 'persisted PT plan-failure review').toMatchObject({
      reviewTaskId: ptReview.id, reasonKind: 'plan-failure',
    });
    expect(reviewRecord.target).toMatchObject({
      kind: 'plan', taskId: sourceP.id, planRef,
    });
    const failedEvent = [...reviewed.events].reverse().find(event => event.taskId === ptReview.id && event.kind === 'review/failed')!;
    expect(failedEvent, 'persisted system review/failed event').toBeDefined();
    expect(failedEvent).toMatchObject({
      author: 'system',
      payload: { reviewTaskId: ptReview.id, targetTaskId: sourceP.id },
    });
    const outcome = await handleReviewCompletion({
      kanban: service,
      configProvider: { getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }) } as never,
    }, chain.id, {
      chainId: chain.id, phase: 'pt', sessionId: null, waitingOn: 'task/completed',
    }, reviewed.tasks.get(ptReview.id)!, reviewed);
    expect(outcome).toBe('rework');
    const rework = [...service.snapshotSync().tasks.values()].find(task =>
      task.chainId === chain.id && task.assignee === 'p' && task.mode === 'openspec'
      && task.reworkReviewTaskId === ptReview.id)!;
    expect(rework, 'persisted P rework card').toBeDefined();
    const created = service.snapshotSync().events.find(event =>
      event.taskId === rework.id && event.kind === 'task/created')!;
    expect(created).toMatchObject({
      author: 'system',
      payload: { reworkOfTaskId: sourceP.id, reworkReviewTaskId: ptReview.id },
    });
    expect(created.seq).toBeGreaterThan(failedEvent.seq);
    const prompt = buildContext(config, rework, service.snapshotSync(), false);
    expect(prompt, 'a linked PT plan-failure review is required to bind a reviewed proposal')
      .toContain(`Proposal reviewed by linked PT ref=${proposedPlan.ref.id}@${proposedPlan.ref.revision} digest=${proposedPlan.ref.digest}`);
    const activePlan = service.snapshotSync().contracts!.active.get(chain.id)!.planRef!;
    expect(activePlan).toEqual(proposedPlan.ref);
    expect(prompt).toContain('same as current adopted plan above');
    expect(prompt).not.toContain('not asserted as active');
    expect(prompt).toContain(`reviewed-proposal:${proposedPlan.ref.id}`);
  });
});
