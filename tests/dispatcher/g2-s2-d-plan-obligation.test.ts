import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { resolveDeliveryContractContext, resolveRoleContractView } from '../../src/dispatcher/contract-view.js';
import { renderRoleContract } from '../../src/dispatcher/contract-context.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { resolveContract } from '../../src/domain/contract-policy.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { runtimeAttemptKey } from '../../src/domain/runtime-execution.js';
import { prepareDeliveryWorktree } from '../../src/services/delivery-worktree.js';
import { markRoleComposition } from '../../src/dispatcher/session-identity.js';
import { runtimeControlFor } from '../../src/services/runtime-control.js';
import { createContractProductionExecution } from '../../src/services/contract-production.js';
import { canonicalDigest, type PlanBody } from '../../src/domain/execution-contract.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { validateV2RoleDelivery } from '../../src/domain/role-contract.js';
import { quiescenceHostStub } from '../helpers/v2-admission-fixture.js';
import { buildContractTools } from '../../src/tools/contract-tools.js';
import { reviewCompletionFixture, type ReviewCompletionFixture } from '../helpers/contract-review-completion-fixture.js';

const fixtures: ReviewCompletionFixture[] = [];
const temporaryDirs: string[] = [];
const realRedMarker = 'REAL_RED_ASSERTION_MARKER';

function createAssertionRepo(root: string): { repoDir: string; baselineSha: string } {
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir);
  execFileSync('git', ['init', '--quiet', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'fixture'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'fixture@example.invalid'], { cwd: repoDir });
  mkdirSync(join(repoDir, 'tests'));
  writeFileSync(join(repoDir, 'tests', 'real-red.test.cjs'), [
    "const assert = require('node:assert/strict');",
    "const test = require('node:test');",
    `test('expected assertion fails before implementation', () => assert.equal('${realRedMarker}', 'implemented'));`,
    '',
  ].join('\n'));
  writeFileSync(join(repoDir, 'analysis-a'), 'Approved analysis source for the assertion test.\n');
  execFileSync('git', ['add', 'tests/real-red.test.cjs', 'analysis-a'], { cwd: repoDir });
  execFileSync('git', ['commit', '--quiet', '-m', 'baseline assertion test'], { cwd: repoDir });
  const baselineSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
  return { repoDir, baselineSha };
}

async function captureRealRed(
  fixture: ReviewCompletionFixture,
  taskId: string,
  storageDir: string,
  artifacts: MemoryExecutionArtifacts,
  resumedDelivery?: { anchor: Awaited<ReturnType<typeof prepareDeliveryWorktree>> },
): Promise<{ runId: string; requestId: string; argv: string[]; stdout: string; anchor: Awaited<ReturnType<typeof prepareDeliveryWorktree>> }> {
  const service = fixture.service;
  for (const [path, value] of fixture.artifacts.json) artifacts.json.set(path, structuredClone(value));
  service.setContractArtifactStore(artifacts);
  let childResult: ReturnType<typeof spawnSync> | undefined;
  let expectedCommand = '';
  let executionCwd = '';
  const ctx = new Context();
  ctx.provide('shell' as never, {
    resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
    execute: async (spec: { command: string; workdir: string; timeoutMs: number }) => {
      expectedCommand = spec.command;
      executionCwd = realpathSync(spec.workdir);
      const planState = service.snapshotSync();
      const task = planState.tasks.get(taskId);
      const active = task && planState.contracts!.active.get(task.chainId)!;
      const plan = active && planState.contracts!.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!;
      const item = plan?.body.items.find(value => value.method === 'automated');
      if (!item) throw new Error('real RED harness cannot resolve the active automated item');
      const argv = item.argv.map(token => token === '{testFiles}' ? 'tests/real-red.test.cjs' : token);
      if (item.runner !== process.execPath || argv[0] !== '--test'
        || spec.command !== argv.map(token => `'${token.replaceAll("'", "'\\''")}'`).join(' ')) {
        throw new Error(`host shell command does not match controlled argv: ${spec.command}`);
      }
      childResult = spawnSync(item.runner, argv, {
        cwd: executionCwd,
        encoding: 'utf8',
        timeout: spec.timeoutMs,
      });
      const stdout = childResult.stdout ?? '';
      const stderr = childResult.stderr ?? '';
      return {
        kill: () => true,
        result: async () => ({
          exitCode: childResult!.status,
          signal: childResult!.signal,
          timedOut: (childResult!.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT',
          aborted: false,
          timeoutMs: spec.timeoutMs,
          stdout: { text: stdout, truncated: false },
          stderr: { text: stderr, truncated: false },
        }),
      };
    },
  } as never);

  let state = service.snapshotSync();
  let task = state.tasks.get(taskId);
  if (!task) throw new Error(`real RED harness cannot find task ${taskId}`);
  const target = { kind: 'task' as const, chainId: task.chainId, taskId };
  const initialRound = !resumedDelivery && task.status === 'todo'
    ? await service.openRuntimeRound(target)
    : null;
  state = service.snapshotSync();
  task = state.tasks.get(taskId)!;
  const active = state.contracts!.active.get(task.chainId)!;
  const policy = state.contracts!.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`)!;
  const source = task.reworkOfTaskId ? state.tasks.get(task.reworkOfTaskId) : undefined;
  const baseSha = source
    ? state.handoffs.get(source.id)?.metadata?.['commit_hash']
    : policy.body.repo.baselineSha;
  if (typeof baseSha !== 'string') throw new Error('real RED harness cannot find the task base commit');
  const anchor = resumedDelivery?.anchor ?? await prepareDeliveryWorktree({
    chainId: task.chainId, taskId, repoDir: policy.body.repo.repoDir, storageDir,
    baseSha, sourceTaskId: source?.id ?? null,
  });
  if (!resumedDelivery) {
    const round = initialRound ?? await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.bindRuntimeDeliveryAnchor(identity, anchor);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64),
      taskFactsDigest: 'b'.repeat(64),
      contractRefs: [],
    });
  }
  const agent = {
    id: task.sessionId,
    session: {
      header: { id: task.sessionId, cwd: realpathSync(anchor.worktreeDir), agentPreset: 'kanban-d' },
      append: () => {},
    },
  };
  markRoleComposition(agent as never, { role: 'd', taskId });
  const tool = buildContractTools({
    kanban: service,
    getCaller: () => ({ actor: 'd', boundTaskId: taskId }),
    executionFor: input => createContractProductionExecution({
      service, ctx, artifacts, timeoutMs: () => 60_000,
    }, input),
    createRequestId: () => `real-red-${taskId}-${Date.now()}`,
  }).find(value => value.name === 'kanban_capture_tdd_red');
  if (!tool) throw new Error('registered kanban_capture_tdd_red tool is unavailable');
  const result = await tool.execute({
    itemId: (planItemFor(service, taskId)).id,
    selectedFiles: ['tests/real-red.test.cjs'],
    failureExplanation: 'The controlled node assertion test fails before implementation.',
  }, { agent: agent as never, signal: new AbortController().signal } as never) as {
    ok: boolean;
    value?: { id: string; requestId: string; argv: string[]; stdout: { path: string } };
    code?: string;
    detail?: string;
  };
  if (!result.ok || !result.value) throw new Error(`registered RED capture failed: ${JSON.stringify(result)}`);
  if (!childResult || childResult.status !== 1 || !String(childResult.stdout).includes(realRedMarker)) {
    throw new Error('controlled assertion subprocess did not produce the expected real failure');
  }
  if (!expectedCommand || executionCwd !== realpathSync(anchor.worktreeDir)) {
    throw new Error('controlled subprocess did not receive the registered worktree command context');
  }
  return {
    runId: result.value.id,
    requestId: result.value.requestId,
    argv: result.value.argv,
    stdout: artifacts.output.get(`${result.value.id}/stdout`) ?? '',
    anchor,
  };
}

function planItemFor(service: KanbanService, taskId: string) {
  const state = service.snapshotSync();
  const task = state.tasks.get(taskId);
  if (!task) throw new Error(`missing task ${taskId}`);
  const active = state.contracts!.active.get(task.chainId)!;
  const plan = state.contracts!.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!;
  const item = plan.body.items.find(value => value.method === 'automated');
  if (!item) throw new Error('active plan has no automated item');
  return item;
}

afterEach(async () => {
  while (fixtures.length > 0) await fixtures.pop()!.dispose();
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('G2 S2 D plan and execution bindings', () => {
  it('renders exact active plan-item coverage and the persisted expected-RED run assessment', async () => {
    const root = mkdtempSync(join(tmpdir(), 'g2-s2-d-plan-'));
    temporaryDirs.push(root);
    const repo = createAssertionRepo(root);
    const fixture = await reviewCompletionFixture({
      artifactStore: true,
      completeD: false,
      claimD: false,
      claimDt: false,
      adoptRuntime: true,
      richContract: true,
      approvedSpec: true,
      dBody: `TARGET_REPO=${repo.repoDir}`,
      deliveryRepo: { ...repo, branch: 'main', sourceCommitSha: repo.baselineSha },
      verificationFiles: ['tests/real-red.test.cjs'],
      executionRunner: { runner: process.execPath, argv: ['--test', '{testFiles}'] },
    });
    fixtures.push(fixture);

    const executionArtifacts = new MemoryExecutionArtifacts();
    const realRed = await captureRealRed(fixture, fixture.d.id, join(root, 'delivery-storage'), executionArtifacts);
    const runId = realRed.runId;
    const state = new KanbanService(new FileEventStore(fixture.eventDir)).snapshotSync();
    const active = state.contracts!.active.get(fixture.chainId)!;
    const plan = state.contracts!.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!;
    const policy = state.contracts!.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`)!;
    const item = (plan.body as PlanBody).items[0]!;
    const requiredVerification = policy.body.verificationRequirements.filter(requirement =>
      item.targetIds.includes(requirement.targetId));
    const redRun = state.contracts!.runs.get(runId)!;
    const assessment = [...state.contracts!.assessments.values()].find(value => value.runId === runId)!;
    expect({
      taskId: redRun.taskId,
      sessionId: redRun.sessionId,
      policyRef: redRun.policyRef,
      planRef: redRun.planRef,
      itemId: redRun.itemId,
      obligationIds: redRun.obligationIds,
      origin: redRun.origin,
      requestId: redRun.requestId,
    }).toEqual({
      taskId: fixture.d.id,
      sessionId: fixture.d.sessionId,
      policyRef: active.policyRef,
      planRef: plan.ref,
      itemId: item.id,
      obligationIds: item.obligationIds,
      origin: 'red-capture',
      requestId: realRed.requestId,
    });
    expect({
      runId: assessment.runId,
      producer: assessment.producer,
      category: assessment.category,
      failureObligationIds: assessment.failureObligationIds,
    }).toEqual({
      runId,
      producer: 'system-adapter',
      category: 'expected-red',
      failureObligationIds: [],
    });
    expect(redRun.argv).toEqual(['--test', 'tests/real-red.test.cjs']);
    expect(redRun.process).toMatchObject({ exitCode: 1, signal: null, timedOut: false, infrastructureError: null });
    expect(realRed.stdout).toContain(realRedMarker);
    expect(executionArtifacts.output.get(`${runId}/stderr`)).toBe('');

    const resolved = resolveRoleContractView(state, state.tasks.get(fixture.d.id)!);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    const prompt = renderRoleContract(resolved.view, {
      task: { title: fixture.d.title, body: fixture.d.body, status: fixture.d.status },
    });

    expect(prompt).toContain(
      `plan-item-coverage item=${item.id}; method=${item.method}; obligationIds=${item.obligationIds.join(',')}; `
      + `targetIds=${item.targetIds.join(',')}; verificationRequirements=${JSON.stringify(requiredVerification)}; `
      + 'tdd.items coverage=required',
    );
    expect(prompt).toContain(
      `execution-obligation item=${item.id}; run=${redRun.id}; assessment=${assessment.id}; `
      + `category=${assessment.category}; plan=${redRun.planRef.id}@${redRun.planRef.revision}:${redRun.planRef.digest}`,
    );
    expect(prompt).toContain('execution-obligation item=' + item.id);
  });

  it('renders exact plan coverage and a new persisted RED obligation for a system-created D rework', async () => {
    const root = mkdtempSync(join(tmpdir(), 'g2-s2-d-rework-'));
    temporaryDirs.push(root);
    const repo = createAssertionRepo(root);
    const fixture = await reviewCompletionFixture({
      artifactStore: true,
      completeD: true,
      claimD: true,
      claimDt: false,
      adoptRuntime: true,
      richContract: true,
      approvedSpec: true,
      dBody: `TARGET_REPO=${repo.repoDir}`,
      deliveryRepo: { ...repo, branch: 'main', sourceCommitSha: repo.baselineSha },
      verificationFiles: ['tests/real-red.test.cjs'],
      executionRunner: { runner: process.execPath, argv: ['--test', '{testFiles}'] },
    });
    fixtures.push(fixture);
    const issue = {
      severity: 'high' as const,
      title: 'D plan obligation rework issue',
      location: 'tests/a.test.ts',
      basis: 'approved target target-a',
      problem: 'The initial delivery failed its persisted review.',
      suggestion: 'Bind a new D run to the rework card.',
      refs: ['target-a'],
      resolved: false,
    };
    const failedReview = fixture.accepted({
      verdict: 'fail',
      acceptance: 'rejected',
      issues: [issue],
    });
    failedReview.metadata.reviewMode = {
      actual: 'managed',
      engineStatus: 'completed',
      evidenceRefs: ['run:run-review-1'],
    };
    await fixture.service.claimTask(fixture.dt.id, 'system');
    await fixture.service.completeTask(fixture.dt.id, failedReview, 'dt', { boundTaskId: fixture.dt.id });
    await fixture.service.recordReview(fixture.dt.id, fixture.d.id, { verdict: 'fail', issues: [issue] }, 'system');
    const cycle = await fixture.service.createReworkCycle({
      sourceTaskId: fixture.d.id,
      reviewTaskId: fixture.dt.id,
      reason: 'create the D rework for S2 binding evidence',
      issues: [issue],
      followup: {
        title: 'D rework review',
        assignee: 'dt',
        mode: 'review-impl',
        body: 'D_REWORK_REVIEW_BODY',
      },
    }, 'system');
    if (!cycle) throw new Error('D rework cycle was not created');

    const persisted = new KanbanService(new FileEventStore(fixture.eventDir)).snapshotSync();
    const reworkD = persisted.tasks.get(cycle.rework.id);
    expect(reworkD).toMatchObject({
      id: cycle.rework.id,
      sessionId: cycle.rework.sessionId,
      reworkOfTaskId: fixture.d.id,
    });
    if (!reworkD) return;

    const executionArtifacts = new MemoryExecutionArtifacts();
    const realRed = await captureRealRed(fixture, reworkD.id, join(root, 'delivery-storage'), executionArtifacts);
    const reworkRedRunId = realRed.runId;
    const state = new KanbanService(new FileEventStore(fixture.eventDir)).snapshotSync();
    const active = state.contracts!.active.get(fixture.chainId)!;
    const plan = state.contracts!.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!;
    const policy = state.contracts!.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`)!;
    const item = (plan.body as PlanBody).items[0]!;
    const requiredVerification = policy.body.verificationRequirements.filter(requirement =>
      item.targetIds.includes(requirement.targetId));
    const redRun = state.contracts!.runs.get(reworkRedRunId)!;
    const assessment = [...state.contracts!.assessments.values()].find(value => value.runId === reworkRedRunId)!;
    expect({
      taskId: redRun.taskId,
      sessionId: redRun.sessionId,
      policyRef: redRun.policyRef,
      planRef: redRun.planRef,
      itemId: redRun.itemId,
      obligationIds: redRun.obligationIds,
      origin: redRun.origin,
      requestId: redRun.requestId,
    }).toEqual({
      taskId: reworkD.id,
      sessionId: reworkD.sessionId,
      policyRef: active.policyRef,
      planRef: plan.ref,
      itemId: item.id,
      obligationIds: item.obligationIds,
      origin: 'red-capture',
      requestId: realRed.requestId,
    });
    expect({
      runId: assessment.runId,
      producer: assessment.producer,
      category: assessment.category,
      failureObligationIds: assessment.failureObligationIds,
    }).toEqual({
      runId: reworkRedRunId,
      producer: 'system-adapter',
      category: 'expected-red',
      failureObligationIds: [],
    });
    expect(redRun.argv).toEqual(['--test', 'tests/real-red.test.cjs']);
    expect(redRun.process.exitCode).toBe(1);
    expect(realRed.stdout).toContain(realRedMarker);
    expect(executionArtifacts.output.get(`${reworkRedRunId}/stderr`)).toBe('');

    const resolved = resolveRoleContractView(state, reworkD, false);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.view.scenario).toBe('rework');
    const prompt = renderRoleContract(resolved.view, {
      task: { title: reworkD.title, body: reworkD.body, status: reworkD.status },
    });
    expect(prompt).toContain(
      `plan-item-coverage item=${item.id}; method=${item.method}; obligationIds=${item.obligationIds.join(',')}; `
      + `targetIds=${item.targetIds.join(',')}; verificationRequirements=${JSON.stringify(requiredVerification)}; `
      + 'tdd.items coverage=required',
    );
    expect(prompt).toContain(
      `execution-obligation item=${item.id}; run=${reworkRedRunId}; assessment=${assessment.id}; `
      + `category=${assessment.category}; plan=${plan.ref.id}@${plan.ref.revision}:${plan.ref.digest}`,
    );
  });

  it('keeps execution obligations unknown when no exact current-task evidence exists', async () => {
    const fixture = await reviewCompletionFixture({
      artifactStore: true,
      completeD: false,
      claimD: false,
      claimDt: false,
      adoptRuntime: true,
      richContract: true,
    });
    fixtures.push(fixture);
    const state = fixture.service.snapshotSync();
    const active = state.contracts!.active.get(fixture.chainId)!;
    const plan = state.contracts!.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!;
    const resolved = resolveRoleContractView(state, state.tasks.get(fixture.d.id)!);

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    for (const item of (plan.body as PlanBody).items) {
      expect(resolved.view.bindings).toContainEqual({
        name: `executionObligation:${item.id}`,
        status: 'unknown',
        value: expect.stringContaining('no exact persisted current-task RED run and assessment'),
      });
    }
  });

  it('does not reuse an initial expected-RED run after the task enters resume', async () => {
    const fixture = await reviewCompletionFixture({
      artifactStore: true,
      completeD: false,
      claimD: false,
      claimDt: false,
      adoptRuntime: true,
      richContract: true,
    });
    fixtures.push(fixture);
    const runId = await fixture.appendRedRun(fixture.d.id, fixture.d.sessionId, fixture.codeState);
    await fixture.service.claimTask(fixture.d.id, 'system');
    const state = fixture.service.snapshotSync();
    const active = state.contracts!.active.get(fixture.chainId)!;
    const plan = state.contracts!.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!;
    const item = (plan.body as PlanBody).items[0]!;
    const resolved = resolveRoleContractView(state, state.tasks.get(fixture.d.id)!, true);

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.view.scenario).toBe('resume');
    expect(resolved.view.bindings).toContainEqual({
      name: `executionObligation:${item.id}`,
      status: 'unknown',
      value: expect.stringContaining('no exact persisted current-task RED run and assessment'),
    });
    expect(resolved.view.basis.some(entry => entry.id === `execution-obligation:${item.id}:${runId}`)).toBe(false);
  });

  it('binds D resume coverage and execution obligation after a real interrupt and continuation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'g2-s2-d-resume-'));
    temporaryDirs.push(root);
    const repo = createAssertionRepo(root);
    const { repoDir, baselineSha } = repo;
    const fixture = await reviewCompletionFixture({
      artifactStore: true,
      completeD: false,
      claimD: false,
      claimDt: false,
      adoptRuntime: true,
      richContract: true,
      approvedSpec: true,
      dBody: `TARGET_REPO=${repoDir}`,
      deliveryRepo: { repoDir, baselineSha, branch: 'main' },
      verificationFiles: ['tests/real-red.test.cjs'],
      executionRunner: { runner: process.execPath, argv: ['--test', '{testFiles}'] },
    });
    fixtures.push(fixture);
    const executionArtifacts = new MemoryExecutionArtifacts();
    const initialRed = await captureRealRed(fixture, fixture.d.id, join(root, 'delivery-storage'), executionArtifacts);
    const initialRedRunId = initialRed.runId;
    const target = { kind: 'task' as const, chainId: fixture.chainId, taskId: fixture.d.id };
    const initialIdentity = [...fixture.service.snapshotSync().runtime.attempts.values()]
      .find(attempt => attempt.identity.target.kind === 'task'
        && attempt.identity.target.taskId === fixture.d.id && attempt.status === 'active')?.identity;
    if (!initialIdentity) throw new Error('real RED harness did not activate the initial D runtime attempt');
    const anchor = initialRed.anchor;
    await fixture.service.interruptRuntime(initialIdentity, {
      id: 'g2-s2-d-resume-interruption',
      identity: initialIdentity,
      target,
      code: 'runtime-unavailable',
      category: 'runtime-assembly',
      source: 'host',
      confidence: 'verified',
      detail: 'Interrupt the active D attempt before continuation.',
      evidenceRefs: [],
    });
    const continued = await runtimeControlFor(fixture.service).continueFromBoard({
      requestId: 'g2-s2-d-resume-continue',
      target,
      expectedInterruptionId: 'g2-s2-d-resume-interruption',
      continuationNote: 'Continue the same D task and use new current-round evidence.',
    }, quiescenceHostStub());
    if (!continued.ok) throw new Error(`D continuation failed: ${continued.code}: ${continued.detail}`);

    const resumedIdentity = await fixture.service.reserveRuntimeAttempt(target, continued.roundId);
    expect(resumedIdentity.attemptId).not.toBe(initialIdentity.attemptId);
    await fixture.service.bindRuntimeDeliveryAnchor(resumedIdentity, anchor);
    await fixture.service.activateRuntimeAttempt(resumedIdentity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'c'.repeat(64),
      taskFactsDigest: 'd'.repeat(64),
      contractRefs: [],
    });
    const resumedRed = await captureRealRed(
      fixture, fixture.d.id, join(root, 'delivery-storage'), executionArtifacts, { anchor },
    );
    const resumedRedRunId = resumedRed.runId;
    expect(resumedRedRunId).not.toBe(initialRedRunId);

    const state = new KanbanService(new FileEventStore(fixture.eventDir)).snapshotSync();
    const task = state.tasks.get(fixture.d.id)!;
    const active = state.contracts!.active.get(fixture.chainId)!;
    const plan = state.contracts!.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!;
    const item = (plan.body as PlanBody).items[0]!;
    expect(state.runtime.currentByTarget.get(JSON.stringify(['task', fixture.chainId, task.id])))
      .toMatchObject({ roundId: continued.roundId, attemptId: resumedIdentity.attemptId });
    expect(state.runtime.attempts.get(runtimeAttemptKey(resumedIdentity))?.status).toBe('active');
    const redRun = state.contracts!.runs.get(resumedRedRunId)!;
    const assessment = [...state.contracts!.assessments.values()].find(value => value.runId === resumedRedRunId)!;
    expect({
      taskId: redRun.taskId,
      sessionId: redRun.sessionId,
      policyRef: redRun.policyRef,
      planRef: redRun.planRef,
      itemId: redRun.itemId,
      obligationIds: redRun.obligationIds,
      origin: redRun.origin,
      requestId: redRun.requestId,
    }).toEqual({
      taskId: task.id,
      sessionId: task.sessionId,
      policyRef: active.policyRef,
      planRef: plan.ref,
      itemId: item.id,
      obligationIds: item.obligationIds,
      origin: 'red-capture',
      requestId: resumedRed.requestId,
    });
    expect({
      runId: assessment.runId,
      producer: assessment.producer,
      category: assessment.category,
      failureObligationIds: assessment.failureObligationIds,
    }).toEqual({
      runId: resumedRedRunId,
      producer: 'system-adapter',
      category: 'expected-red',
      failureObligationIds: [],
    });
    expect(redRun.requestId).toBe(resumedRed.requestId);
    expect(state.runtime.qualityRunBindings.get(redRun.requestId)?.identity).toMatchObject({
      target: { kind: 'task', chainId: fixture.chainId, taskId: task.id },
      attemptId: resumedIdentity.attemptId,
      roundId: continued.roundId,
      sessionId: task.sessionId,
    });
    const actualResumedHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: resumedRed.anchor.worktreeDir,
      encoding: 'utf8',
    }).trim();
    expect(redRun.after.headSha).toBe(actualResumedHead);
    expect(redRun.argv).toEqual(['--test', 'tests/real-red.test.cjs']);
    expect(redRun.process.exitCode).toBe(1);
    expect(resumedRed.stdout).toContain(realRedMarker);
    expect(executionArtifacts.output.get(`${resumedRedRunId}/stderr`)).toBe('');

    const resolved = resolveRoleContractView(state, task);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.view.scenario).toBe('resume');
    const prompt = renderRoleContract(resolved.view, {
      task: { title: task.title, body: task.body, status: task.status },
    });
    expect(prompt).toContain(`execution-obligation item=${item.id}; run=${resumedRedRunId}; assessment=${assessment.id};`);
    expect(prompt).not.toContain(`execution-obligation item=${item.id}; run=${initialRedRunId};`);
    const policy = state.contracts!.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`)!;
    const requiredVerification = policy.body.verificationRequirements.filter(requirement =>
      item.targetIds.includes(requirement.targetId));
    expect(prompt).toContain(
      `plan-item-coverage item=${item.id}; method=${item.method}; obligationIds=${item.obligationIds.join(',')}; `
      + `targetIds=${item.targetIds.join(',')}; verificationRequirements=${JSON.stringify(requiredVerification)}; `
      + 'tdd.items coverage=required',
    );
  });

  it('uses the active-plan receiver context to reject missing, duplicate, and unbound item coverage', async () => {
    const fixture = await reviewCompletionFixture({
      artifactStore: true,
      completeD: false,
      claimD: false,
      claimDt: false,
      adoptRuntime: true,
      richContract: true,
    });
    fixtures.push(fixture);
    const state = fixture.service.snapshotSync();
    const task = state.tasks.get(fixture.d.id)!;
    const context = resolveDeliveryContractContext(state, task);
    expect(context?.phase).toBe('d');
    if (!context) return;
    const entries = context.items.map(item => ({
      itemId: item.id,
      selectedFiles: [...item.selection.values],
      analysisEvidenceRefs: [`analysis:${item.id}`],
    }));
    const delivery = (tddItems: unknown[]) => ({
      changed_files: ['src/change.ts'],
      commit_hash: '0123456789abcdef',
      branch: 'feature/s2',
      worktree_dir: fixture.worktreeDir,
      tdd: { items: tddItems },
    });

    expect(validateV2RoleDelivery('d', delivery(entries), context)).toEqual([]);
    expect(validateV2RoleDelivery('d', delivery(entries.slice(1)), context))
      .toContain(`tdd.items missing planned item ${context.items[0]!.id}`);
    expect(validateV2RoleDelivery('d', delivery([...entries, entries[0]]), context)
      .some(error => error.includes(`tdd.items duplicates item ${context.items[0]!.id}`))).toBe(true);
    expect(validateV2RoleDelivery('d', delivery([
      { ...entries[0], itemId: 'unbound-item' }, ...entries.slice(1),
    ]), context).some(error => error.includes('tdd.items contains unbound item unbound-item'))).toBe(true);
  });

  it('rejects a D plan item whose target is outside the approved policy relation', async () => {
    const fixture = await reviewCompletionFixture({
      artifactStore: true,
      completeD: false,
      claimD: false,
      claimDt: false,
      adoptRuntime: true,
      richContract: true,
    });
    fixtures.push(fixture);
    const state = fixture.service.snapshotSync();
    const contracts = state.contracts!;
    const active = contracts.active.get(fixture.chainId)!;
    const planKey = `${active.planRef!.id}:${active.planRef!.revision}`;
    const plan = contracts.plans.get(planKey)!;
    expect(resolveContract(contracts, fixture.chainId).ok).toBe(true);

    const wrongPlanBody: PlanBody = {
      ...(plan.body as PlanBody),
      items: (plan.body as PlanBody).items.map((item, index) =>
        index === 0 ? { ...item, targetIds: ['wrong-target'] } : item),
    };
    const wrongPlanRef = { ...plan.ref, digest: canonicalDigest(wrongPlanBody) };
    const wrongIndex = {
      ...contracts,
      active: new Map(contracts.active),
      plans: new Map(contracts.plans),
    };
    wrongIndex.active.set(fixture.chainId, { ...active, planRef: wrongPlanRef });
    wrongIndex.plans.set(planKey, { ...plan, ref: wrongPlanRef, body: wrongPlanBody });
    expect(resolveContract(wrongIndex, fixture.chainId).ok).toBe(false);

    const task = state.tasks.get(fixture.d.id)!;
    const context = resolveDeliveryContractContext(state, task);
    expect(context?.phase).toBe('d');
    if (!context) return;
    const legalDelivery = {
      changed_files: ['src/change.ts'],
      commit_hash: '0123456789abcdef',
      branch: 'feature/s2',
      worktree_dir: fixture.worktreeDir,
      tdd: {
        items: context.items.map(item => ({
          itemId: item.id,
          selectedFiles: [...item.selection.values],
          analysisEvidenceRefs: [`analysis:${item.id}`],
        })),
      },
    };
    expect(validateV2RoleDelivery('d', legalDelivery, context)).toEqual([]);
  });
});
