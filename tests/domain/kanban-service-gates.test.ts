import { tddPlanSha256 } from '../../src/domain/tdd-plan.js';
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService, resolveDeclaredRunner } from '../../src/domain/kanban-service.js';
import { markRoleComposition } from '../../src/dispatcher/session-identity.js';
import type { Handoff, Task } from '../../src/domain/types.js';
import type { Actor } from '../../src/domain/permissions.js';
import { runTddCommand, type ShellRunExec } from '../../src/services/shell-runner.js';
import { evaluateTddGate } from '../../src/domain/gate-policy.js';
import { createContractProductionExecution } from '../../src/services/contract-production.js';
import { buildContractTools } from '../../src/tools/contract-tools.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { canonicalDigest, type PlanBody, type PolicyBody, type RunRecord } from '../../src/domain/execution-contract.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import {
  acceptanceAdmission,
  admittedV2Service,
  createV2AdmissionContext,
  approvedPolicyAdmission,
  persistFixtureAcceptanceDecision,
  seedControlledV2Chain,
} from '../helpers/v2-admission-fixture.js';
import { decideV2Admission, V2_ACCEPTANCE_TTL_MS, type V2AdmissionContext, type V2AcceptanceRequestBinding } from '../../src/domain/execution-contract-version.js';
import type { PlanningJournalEvent } from '../../src/domain/planning-journal.js';
import type { ApprovedPolicy } from '../../src/domain/kanban-service.js';

// P1 实测闸（Task 4）：completeTask 内嵌 gateHook（装配层注入；**human 无豁免**，2026-09-02 决议）。
// hook ok=false → 拒绝完成（卡留 running）+ task/gate-failed；ok=true → task/gate-passed 后正常完成；
// hook 返回 null / 未注入 → 零感知（无 gate 事件，向后兼容行为不变）。

/** 构造 service + 一张 d/execute running 卡（构造方式与 kanban-service.test.ts 一致）。 */
async function freshWithDTask(chainInput: { checklistContractVersion?: 1 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-gates-'));
  const svc = new KanbanService(new FileEventStore(dir));
  const chain = await svc.createChain({ title: 'c', ownerSessionId: 's', ...chainInput }, 'human');
  const d = await svc.createTask({ chainId: chain.id, title: 'd', assignee: 'd', mode: 'execute' }, 'v');
  await svc.claimTask(d.id, 'system');
  return { svc, dir, taskId: d.id, chainId: chain.id };
}

/** D(execute) 非 human 完成所需完整证据（过 C2 产物证据闸 + TDD 声明闸）。 */
function handoffWithTdd(): Handoff {
  return {
    summary: 'impl',
    metadata: { changed_files: ['a.ts'], commit_hash: 'deadbeef', push: true, worktree_dir: '/repo/.worktrees/feature', tdd: { test_files: ['a.test.ts'], test_first: true } },
    completedAt: Date.now(),
  };
}

/** 构造 service + 一张 dt/review-impl running 卡。 */
async function freshWithDtTask() {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-gates-dt-'));
  const svc = new KanbanService(new FileEventStore(dir));
  const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
  const dt = await svc.createTask({ chainId: chain.id, title: 'dt', assignee: 'dt', mode: 'review-impl' }, 'v');
  await svc.claimTask(dt.id, 'system');
  return { svc, dir, taskId: dt.id, chainId: chain.id };
}

async function freshWithContractV2DTask() {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-contract-gates-'));
  const store = new FileEventStore(dir);
  const chainId = 'contract-chain';
  const taskId = 'contract-d';
  const at = Date.now();
  await store.append({
    chainId, taskId: null, kind: 'chain/created', author: 'system', at,
    payload: {
      id: chainId, title: 'contract', status: 'planning', rootTaskId: null,
      specCardId: null, ownerSessionId: 'owner-session', workspaceDir: null,
      checklistContractVersion: null, executionContractVersion: 2,
      capabilities: null, createdAt: at,
    },
  });
  const task: Task = {
    id: taskId, chainId, title: 'D', body: '', assignee: 'd', status: 'todo', mode: 'execute',
    priority: 1, parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [],
    sessionId: 'kbn-' + taskId, reworkOfTaskId: null, resumeSessionId: null,
    reviewAttempt: 0, reviewStatus: 'not-required', capabilities: null,
  };
  await store.append({ chainId, taskId, kind: 'task/created', payload: { ...task }, author: 'v', at });
  await store.append({ chainId, taskId, kind: 'task/claimed', payload: {}, author: 'system', at });
  const svc = new KanbanService(store);
  svc.setContractArtifactStore(new MemoryExecutionArtifacts());
  return { svc, dir, taskId, chainId };
}

/** DT 卡完成所需合法证据（fail 评审：test 字段存在即可，fail 允许 test_first=false，对齐 review-evidence 既有口径）。 */
function dtHandoffWithEvidence(): Handoff {
  return {
    summary: 'review',
    metadata: {
      review_evidence: {
        verdict: 'fail',
        issues: [{ severity: 'high', title: 'i', detail: 'd', refs: ['1.1'], resolved: false }],
        test: { exit: 1, runner: 'vitest' }, build: { exit: 1 }, lint: { exit: 1 },
        diff: { files: ['a'] }, git: { branch: 'x' }, openCodeReview: { conclusion: 'fail' },
        tdd: { test_files: ['a.test.ts'], test_first: false },
      },
    },
    completedAt: Date.now(),
  };
}

const gateKindsOf = async (svc: KanbanService) =>
  (await svc.snapshot()).events.filter((e) => e.kind.startsWith('task/gate')).map((e) => e.kind);

async function persistAcceptance(svc: KanbanService, context: V2AdmissionContext): Promise<void> {
  const acceptance = context.acceptance;
  if (!acceptance) throw new Error('acceptance fixture required');
  const binding: V2AcceptanceRequestBinding = {
    sessionId: acceptance.sessionId, repoDir: acceptance.repoDir,
    workspaceDir: acceptance.workspaceDir, checklistIdentity: acceptance.checklistIdentity,
    requestText: acceptance.requestText, policyRef: acceptance.policyRef,
    policyDigest: acceptance.policyDigest, approvalDigest: acceptance.approvalDigest,
    artifactIdentity: acceptance.artifactIdentity,
  };
  const receipt = {
    version: 1 as const, kind: 'v2-chain-acceptance' as const,
    requestId: acceptance.requestId, binding, decision: 'approved' as const,
    source: 'userQuestions' as const,
    answeredAt: acceptance.expiresAt - V2_ACCEPTANCE_TTL_MS,
  };
  await svc.registerV2AcceptanceRequest(acceptance.requestId, binding);
  await svc.recordV2AcceptanceDecision(acceptance.requestId, receipt);
  const artifacts = new MemoryExecutionArtifacts();
  artifacts.json.set(acceptance.receiptRef.path, {
    version: 1, kind: 'v2-chain-acceptance', receipt,
  });
  svc.setContractArtifactStore(artifacts);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function fixtureGit(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function fixtureCommit(cwd: string, branch: string, message: string, parent?: string): string {
  const blobs = ['package.json', 'tests/a.test.ts', 'tests/second.test.ts']
    .map(path => [path, fixtureGit(cwd, 'hash-object', '-w', path).trim()] as const);
  const testsTree = execFileSync('git', ['mktree'], {
    cwd, encoding: 'utf8', input: blobs.slice(1)
      .map(([path, blob]) => `100644 blob ${blob}\t${path.split('/').at(-1)}\n`).join(''),
  }).trim();
  const rootTree = execFileSync('git', ['mktree'], {
    cwd, encoding: 'utf8', input: `100644 blob ${blobs[0]![1]}\tpackage.json\n040000 tree ${testsTree}\ttests\n`,
  }).trim();
  const commit = fixtureGit(cwd, 'commit-tree', rootTree,
    ...(parent ? ['-p', parent] : []), '-m', message).trim();
  fixtureGit(cwd, 'update-ref', `refs/heads/${branch}`, commit);
  fixtureGit(cwd, 'checkout', '--force', branch);
  return commit;
}

function fixtureShell(exitCode: number): Context {
  const ctx = new Context();
  ctx.provide('shell' as never, {
    resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
    execute: async () => ({
      kill: () => true,
      result: async () => ({
        exitCode, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
        stdout: { text: exitCode === 1 ? 'AssertionError: expected RED' : 'Tests: 1 passed', truncated: false },
        stderr: { text: '', truncated: false },
      }),
    }),
  } as never);
  return ctx;
}

async function realV2DGateFixture(itemCount: 1 | 2 = 1) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kanban-v2-real-gate-')));
  const repo = join(root, 'repo');
  const worktree = join(root, 'feature');
  mkdirSync(repo);
  fixtureGit(repo, 'init', '-b', 'main');
  fixtureGit(repo, 'config', 'user.name', 'fixture');
  fixtureGit(repo, 'config', 'user.email', 'fixture@example.invalid');
  mkdirSync(join(repo, 'tests'));
  for (const name of ['a', 'second']) writeFileSync(join(repo, 'tests', `${name}.test.ts`), 'assert(false);\n');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  fixtureCommit(repo, 'main', 'baseline');
  fixtureGit(repo, 'worktree', 'add', '-b', 'feature/contracts', worktree);

  const files = itemCount === 1 ? ['tests/a.test.ts'] : ['tests/a.test.ts', 'tests/second.test.ts'];
  const policyBody: PolicyBody = {
    repo: { repoDir: repo, commonGitDir: null, baselineSha: null, targetBranch: 'main' },
    targets: files.map((_, i) => ({ id: `target-${i}`, text: `Behavior ${i}`, mandatory: true })),
    runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
    verificationRequirements: files.map((_, i) => ({ targetId: `target-${i}`, layer: 'unit', method: 'automated', gapId: null })),
    exactFiles: files, gaps: [], featurePushRequired: false,
  };
  const policyRef = { id: 'policy-gate', revision: 1, digest: canonicalDigest(policyBody) };
  const approval = {
    id: 'approval-gate', requestId: 'approval-request-gate', candidateDigest: policyRef.digest,
    context: { kind: 'planning' as const, sessionId: 'owner', repoDir: repo },
    decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: Date.now(),
  };
  const policy = { ref: policyRef, body: policyBody, previous: null, sourceRefs: [approval.id] };
  const admitted = approvedPolicyAdmission(policy, approval);
  const artifacts = new MemoryExecutionArtifacts();
  const svc = new KanbanService(
    new FileEventStore(join(root, 'dsh')), undefined,
    new FileEventStore(join(root, 'planning')), undefined, () => 'acceptance',
  );
  svc.setContractArtifactStore(artifacts);
  await persistFixtureAcceptanceDecision(svc, admitted.v2Admission, artifacts);
  const chain = await svc.createChain({
    title: 'v2 gate', ownerSessionId: 'owner', workspaceDir: repo,
    executionContractVersion: 2, v2Admission: admitted.v2Admission,
    approvedPolicy: admitted.approvedPolicy,
  }, 'human');
  const card = await svc.createSpecCard(chain.id, {
    problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
    testing: 't', out_of_scope: 'o',
  }, 'human');
  await svc.addSpecCardAttachment(card.id, { name: 'approved repository', kind: 'file-prefetch', ref: repo }, 'v');
  await svc.approveSpecCard(card.id, 'human');
  const planBody: PlanBody = {
    policyRef,
    items: files.map((file, i) => ({
      id: `item-${i}`, obligationIds: [`obligation-${i}`], targetIds: [`target-${i}`],
      method: 'automated' as const, layer: 'unit', runner: 'npm', argv: ['test', '--', file], cwd: '.',
      sourceRefs: [file], selection: { kind: 'files' as const, values: [file] },
      expectedAssertions: [`Behavior ${i} fails before implementation`],
      evidenceRequirements: [`RED and GREEN for item ${i}`], gapId: null,
    })),
    constraintEvidence: [], artifactRefs: [], bootstrap: [], dependencies: [],
  };
  const planRef = { id: 'plan-gate', revision: 1, digest: canonicalDigest(planBody) };
  const p = await svc.createTask({ chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
  await svc.appendContractEvent({
    type: 'contract/plan-proposed', chainId: chain.id,
    plan: { ref: planRef, body: planBody, previous: null, sourceRefs: files }, producerTaskId: p.id,
  }, p.id);
  await svc.appendContractEvent({
    type: 'contract/plan-adopted', chainId: chain.id, planRef,
    expectedPolicyRef: policyRef, expectedPlanRef: null, basisRefs: ['pt-pass'],
    budgetSnapshot: Object.fromEntries(planBody.items.map(item => [item.obligationIds[0]!, 5])),
    obligationBindings: planBody.items.map(item => ({
      itemId: item.id, obligationIds: item.obligationIds, basisRefs: ['approved-obligation'],
    })),
  }, null);
  const task = await svc.createTask({
    chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute', body: `TARGET_REPO=${repo}`,
  }, 'v');
  await svc.claimTask(task.id, 'system');
  const redCtx = fixtureShell(1);
  let redRequestIndex = 0;
  const redTool = buildContractTools({
    kanban: svc,
    getCaller: () => ({ actor: 'd', boundTaskId: task.id }),
    executionFor: input => createContractProductionExecution({ service: svc, ctx: redCtx, artifacts, timeoutMs: () => 60_000 }, input),
    createRequestId: () => `request-red-${++redRequestIndex}`,
  }).find(tool => (tool as { name?: string }).name === 'kanban_capture_tdd_red')!;
  const agent = { id: `kbn-${task.id}`, session: {
    header: { id: `kbn-${task.id}`, cwd: worktree, agentPreset: 'kanban-d' },
    append: () => {},
  } };
  markRoleComposition(agent, { role: 'd', taskId: task.id });
  const redRuns: RunRecord[] = [];
  for (const item of planBody.items) {
    const result = await (redTool as { execute(args: unknown, exec: unknown): Promise<unknown> }).execute({
      itemId: item.id, selectedFiles: item.selection.values,
      failureExplanation: 'The test assertion fails before implementation.',
    }, { agent, signal: new AbortController().signal }) as { ok: boolean; value?: RunRecord };
    if (!result.ok || !result.value) throw new Error('production RED capture failed: ' + JSON.stringify(result));
    redRuns.push(result.value);
  }
  for (const file of files) writeFileSync(join(worktree, file), 'assert(true);\n');
  const branch = 'feature/contracts';
  const commitHash = fixtureCommit(worktree, branch, 'implementation', fixtureGit(worktree, 'rev-parse', 'HEAD').trim());
  const greenCtx = fixtureShell(0);
  let greenRequestIndex = 0;
  const produceGreen = async (item: PlanBody['items'][number]): Promise<RunRecord> => {
    const execution = await createContractProductionExecution({ service: svc, ctx: greenCtx, artifacts, timeoutMs: () => 60_000 }, {
      taskId: task.id, sessionId: `kbn-${task.id}`, agentCwd: worktree, action: 'd-gate',
    });
    try {
      const result = await execution.run({
        requestId: `request-green-${++greenRequestIndex}`, chainId: chain.id, taskId: task.id,
        itemId: item.id, origin: 'd-gate', expectedPolicyRef: policyRef, expectedPlanRef: planRef,
        selectedFiles: item.selection.values,
      });
      if (!result.ok) throw new Error('production GREEN run failed: ' + JSON.stringify(result));
      return result.value;
    } finally {
      await execution.dispose();
    }
  };
  const greenRuns: RunRecord[] = [];
  for (const item of planBody.items) {
    greenRuns.push(await produceGreen(item));
  }
  const handoff: Handoff = {
    summary: 'impl', completedAt: Date.now(),
    metadata: {
      changed_files: files, commit_hash: commitHash, branch, worktree_dir: worktree,
      tdd: { items: planBody.items.map((item, i) => ({
        itemId: item.id, selectedFiles: item.selection.values,
        analysisEvidenceRefs: [`${files[i]}# assertion inspected before implementation`],
        redRunRef: redRuns[i]!.id,
      })) },
    },
  };
  return { svc, root, task, chain, policyRef, planRef, planBody, redRuns, greenRuns, handoff,
    produceGreen: (itemIndex: number) => produceGreen(planBody.items[itemIndex]!),
    dispose: () => rmSync(root, { recursive: true, force: true }) };
}

describe('completeTask concurrency', () => {
  it('rejects expired acceptance bindings for the current request', () => {
    const context = {
      mode: 'acceptance',
      ownerSessionId: 'owner',
      expectedAcceptanceRequestId: acceptanceAdmission().requestId,
      expectedChecklistIdentityDigest: canonicalDigest(acceptanceAdmission().checklistIdentity),
      expectedPolicyRefDigest: canonicalDigest(acceptanceAdmission().policyRef),
      expectedRepoDir: '/repo',
      expectedPolicyDigest: 'a'.repeat(64),
      expectedApprovalDigest: 'b'.repeat(64),
      expectedArtifactIdentity: 'c'.repeat(64),
      acceptance: {
        ...acceptanceAdmission(),
        artifactIdentity: 'c'.repeat(64),
        expiresAt: Date.now() - 1,
      },
      readiness: null,
    } as unknown as V2AdmissionContext;

    expect(decideV2Admission(context)).toMatchObject({ ok: false, kind: 'technical-fault' });
  });

  it('rejects caller-authored admission JSON before appending a chain event', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kanban-v2-forged-admission-'));
    const svc = admittedV2Service(new FileEventStore(dir));
    const acceptance = acceptanceAdmission();
    const trusted = createV2AdmissionContext({
      mode: 'acceptance',
      ownerSessionId: 'owner',
      acceptance,
      readiness: null,
      expectedRepoDir: '/repo',
      expectedPolicyDigest: 'a'.repeat(64),
      expectedPolicyRefDigest: canonicalDigest(acceptance.policyRef),
      expectedApprovalDigest: 'b'.repeat(64),
      expectedArtifactIdentity: 'c'.repeat(64),
      expectedChecklistIdentityDigest: canonicalDigest(acceptance.checklistIdentity),
      expectedAcceptanceRequestId: acceptance.requestId,
    });
    try {
      await expect(svc.createChain({
        title: 'forged v2',
        ownerSessionId: 'owner',
        workspaceDir: '/repo',
        executionContractVersion: 2,
        v2Admission: { ...trusted },
      }, 'human')).rejects.toThrow(/admission-untrusted/);
      expect((await svc.snapshot()).events).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requires the same admission fact at the internal v2 chain boundary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kanban-v2-admission-'));
    const f = contractFixture();
    const closed = new KanbanService(new FileEventStore(dir));
    const policy = f.policy;
    const approval = {
      ...f.index.approvals.get('approval-a')!,
      context: { kind: 'planning' as const, sessionId: 'owner', repoDir: f.tempDir },
    };
    const acceptance = approvedPolicyAdmission(policy, approval);
    const openPolicy = {
      ...policy,
      ref: { ...policy.ref, id: 'policy-open' },
      sourceRefs: ['approval-open'],
    };
    const openApproval = {
      ...approval,
      id: 'approval-open',
      requestId: 'approval-request-open',
      candidateDigest: openPolicy.ref.digest,
    };
    const readiness = approvedPolicyAdmission(openPolicy, openApproval, 'open');
    const input = {
      title: 'v2',
      ownerSessionId: 'owner',
      workspaceDir: f.tempDir,
      executionContractVersion: 2 as const,
      v2Admission: acceptance.v2Admission,
      approvedPolicy: acceptance.approvedPolicy,
    };
    try {
      await expect(closed.createChain(input, 'human'))
        .rejects.toThrow(/execution-contract-v2-closed/);
      expect((await closed.snapshot()).events).toEqual([]);

      const accepting = new KanbanService(
        new FileEventStore(dir), undefined,
        new FileEventStore<PlanningJournalEvent>(join(dir, 'planning')),
        undefined, () => 'acceptance',
      );
      await persistAcceptance(accepting, acceptance.v2Admission);
      const accepted = await accepting.createChain(input, 'human');
      expect(accepted.executionContractVersion).toBe(2);

      const opening = admittedV2Service(new FileEventStore(dir), 'open');
      const ready = await opening.createChain({
        ...input,
        v2Admission: readiness.v2Admission,
        approvedPolicy: readiness.approvedPolicy,
      }, 'human');
      expect(ready.executionContractVersion).toBe(2);

      const replayed = await closed.snapshot();
      expect(replayed.chains.get(accepted.id)?.executionContractVersion).toBe(2);
      expect(replayed.chains.get(ready.id)?.executionContractVersion).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await f.dispose();
    }
  });

  it('rejects a locally issued acceptance context without a persisted user decision', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kanban-v2-unverified-acceptance-'));
    const f = contractFixture();
    const policy = f.policy;
    const approval = {
      ...f.index.approvals.get('approval-a')!,
      context: { kind: 'planning' as const, sessionId: 'owner', repoDir: f.tempDir },
    };
    const forged = approvedPolicyAdmission(policy, approval);
    const service = admittedV2Service(new FileEventStore(dir));
    try {
      await expect(service.createChain({
        title: 'forged acceptance',
        ownerSessionId: 'owner',
        workspaceDir: f.tempDir,
        executionContractVersion: 2,
        v2Admission: forged.v2Admission,
        approvedPolicy: forged.approvedPolicy,
      }, 'human')).rejects.toThrow(/acceptance.*(journal|artifact|unverified)/);
      expect((await service.snapshot()).events).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await f.dispose();
    }
  });

  it('persists chain creation and approved policy atomically for a newly admitted v2 chain', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kanban-v2-atomic-policy-'));
    const svc = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<PlanningJournalEvent>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    const f = contractFixture();
    const policy = f.policy;
    const approval = {
      ...f.index.approvals.get('approval-a')!,
      candidateDigest: policy.ref.digest,
      context: {
        kind: 'planning' as const,
        sessionId: 'owner',
        repoDir: f.tempDir,
      },
    };
    const approvalRef = 'planning/receipt-a.json';
    const artifactIdentity = canonicalDigest({ approvalRef, policyRef: policy.ref });
    const atomicAdmission = approvedPolicyAdmission(policy, approval, 'acceptance', approvalRef);
    const admission = atomicAdmission.v2Admission;
    const admittedPolicy: ApprovedPolicy = { ...atomicAdmission.approvedPolicy, artifactIdentity };
    try {
      await persistAcceptance(svc, admission);
      const chain = await svc.createChain({
        title: 'atomic v2',
        ownerSessionId: admission.ownerSessionId,
        workspaceDir: admission.expectedRepoDir,
        executionContractVersion: 2,
        v2Admission: admission,
        approvedPolicy: admittedPolicy,
      }, 'human');
      const state = svc.snapshotSync();
      const chainEvents = state.events.filter(event => event.chainId === chain.id);
      expect(chainEvents.map(event => event.kind)).toEqual([
        'chain/created',
        'contract/policy-approved',
      ]);
      expect(state.contracts?.active.get(chain.id)?.policyRef).toEqual(
        admittedPolicy.policy.ref,
      );
      expect(state.contracts?.approvals.get(approval.id)).toEqual(approval);

      await svc.appendContractEvent({
        type: 'contract/policy-approved', chainId: chain.id,
        policy: admittedPolicy.policy, approval: admittedPolicy.approval,
      }, null);
      const replayed = svc.snapshotSync();
      expect(replayed.contracts?.approvals.size).toBe(1);
      expect(replayed.contracts?.approvals.get(approval.id)).toEqual(approval);
      expect(replayed.contracts?.active.get(chain.id)?.policyRef).toEqual(policy.ref);

      await expect(svc.createChain({
        title: 'mismatch',
        ownerSessionId: admission.ownerSessionId,
        workspaceDir: admission.expectedRepoDir,
        executionContractVersion: 2,
        v2Admission: admission,
        approvedPolicy: {
          ...admittedPolicy,
          approval: { ...approval, candidateDigest: 'f'.repeat(64) },
        },
      }, 'human')).rejects.toThrow(/policy approval/i);
      expect((await svc.snapshot()).chains.has(chain.id)).toBe(true);
      expect((await svc.snapshot()).events.filter(event => event.kind === 'chain/created')).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await f.dispose();
    }
  });

  it('rejects a publicly issued acceptance context without persisted journal and artifact evidence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kanban-v2-public-factory-'));
    const f = contractFixture();
    const approval = {
      ...f.index.approvals.get('approval-a')!,
      context: { kind: 'planning' as const, sessionId: 'owner', repoDir: f.tempDir },
    };
    const issued = approvedPolicyAdmission(f.policy, approval);
    const service = admittedV2Service(new FileEventStore(dir));
    try {
      await expect(service.createChain({
        title: 'public factory forgery', ownerSessionId: 'owner', workspaceDir: f.tempDir,
        executionContractVersion: 2, ...issued,
      }, 'human')).rejects.toThrow(/acceptance|journal|artifact|untrusted/);
      const state = service.snapshotSync();
      expect(state.chains.size).toBe(0);
      expect(state.specCards.size).toBe(0);
      expect(state.tasks.size).toBe(0);
      expect(state.events).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await f.dispose();
    }
  });

  it('rejects duplicate completion before a second gate execution', async () => {
    const { svc, dir, taskId } = await freshWithDTask();
    const entered = deferred();
    const release = deferred();
    let executions = 0;
    const exec: ShellRunExec = async () => {
      executions += 1;
      if (executions === 1) { entered.resolve(); await release.promise; }
      return { exitCode: 0, signal: null, timedOut: false, output: 'PASS', durationMs: 1 };
    };
    svc.setGateHook(async () => {
      const run = await runTddCommand({ exec, timeoutMs: 1000 }, { command: 'npm test', workdir: '/wt' });
      return { ok: run.kind === 'pass', detail: run.reason };
    });
    const first = svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId });
    try {
      await entered.promise;
      await expect(svc.completeTask(taskId, handoffWithTdd(), 'human'))
        .rejects.toThrow(/completion.*in progress/i);
      expect(executions).toBe(1);
      release.resolve();
      await expect(first).resolves.toMatchObject({ status: 'done' });
      const events = (await svc.snapshot()).events.filter((e) => e.taskId === taskId);
      expect(events.filter((e) => e.kind === 'task/gate-passed')).toHaveLength(1);
      expect(events.filter((e) => e.kind === 'task/completed')).toHaveLength(1);
      await expect(svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId }))
        .rejects.not.toThrow(/in progress/i);
      expect(executions).toBe(1);
    } finally {
      release.resolve();
      await Promise.allSettled([first]);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['evidence', 'checklist'] as const)('keeps the guard while the %s hook is pending', async (stage) => {
    const { svc, dir, taskId } = await freshWithDtTask();
    const entered = deferred();
    const release = deferred();
    const calls = { gate: 0, evidence: 0, checklist: 0 };
    svc.setGateHook(async () => { calls.gate += 1; return null; });
    svc.setEvidenceCheckHook(async () => {
      calls.evidence += 1;
      if (stage === 'evidence' && calls.evidence === 1) { entered.resolve(); await release.promise; }
      return { results: [{ title: 'i', severity: 'high', state: 'matches', detail: 'replayed' }] };
    });
    svc.setChecklistLifecycleHook(async () => {
      calls.checklist += 1;
      if (stage === 'checklist' && calls.checklist === 1) { entered.resolve(); await release.promise; }
      return { ok: true, validator: 'local' };
    });
    const first = svc.completeTask(taskId, dtHandoffWithEvidence(), 'dt', { boundTaskId: taskId });
    try {
      await entered.promise;
      await expect(svc.completeTask(taskId, dtHandoffWithEvidence(), 'dt', { boundTaskId: taskId }))
        .rejects.toThrow(/completion.*in progress/i);
      expect(calls.gate).toBe(1);
      expect(calls.evidence).toBe(1);
      release.resolve();
      await expect(first).resolves.toMatchObject({ status: 'done' });
      expect(calls).toEqual({ gate: 1, evidence: 1, checklist: 1 });
      const events = (await svc.snapshot()).events.filter((e) => e.taskId === taskId);
      expect(events.filter((e) => e.kind === 'review/evidence-check')).toHaveLength(1);
      expect(events.filter((e) => e.kind === 'task/completed')).toHaveLength(1);
    } finally {
      release.resolve();
      await Promise.allSettled([first]);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['validation', 'gate verdict', 'gate exception'] as const)('releases the guard after %s failure', async (failure) => {
    const { svc, dir, taskId } = await freshWithDTask();
    try {
      svc.setGateHook(async () => {
        if (failure === 'gate exception') throw new Error('executor failed');
        return { ok: false, detail: 'exit 1' };
      });
      const invalid = handoffWithTdd();
      if (failure === 'validation') invalid.summary = '';
      const error = failure === 'validation' ? /handoff summary required/ : failure === 'gate verdict' ? /gate failed/ : /executor failed/;
      await expect(svc.completeTask(taskId, invalid, 'd', { boundTaskId: taskId })).rejects.toThrow(error);
      svc.setGateHook(async () => ({ ok: true, detail: 'exit 0' }));
      await expect(svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId }))
        .resolves.toMatchObject({ status: 'done' });
      expect((await svc.snapshot()).events.filter((e) => e.taskId === taskId && e.kind === 'task/completed')).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('allows another task to complete while the first gate is pending', async () => {
    const { svc, dir, taskId, chainId } = await freshWithDTask();
    const other = await svc.createTask({ chainId, title: 'other', assignee: 'd', mode: 'execute' }, 'v');
    await svc.claimTask(other.id, 'system');
    const entered = deferred();
    const release = deferred();
    const seen: string[] = [];
    svc.setGateHook(async (task) => {
      seen.push(task.id);
      if (task.id === taskId) { entered.resolve(); await release.promise; }
      return { ok: true, detail: 'exit 0' };
    });
    const first = svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId });
    try {
      await entered.promise;
      await expect(svc.completeTask(other.id, handoffWithTdd(), 'd', { boundTaskId: other.id }))
        .resolves.toMatchObject({ status: 'done' });
      expect((await svc.snapshot()).tasks.get(taskId)!.status).toBe('running');
      expect(seen).toEqual([taskId, other.id]);
      release.resolve();
      await expect(first).resolves.toMatchObject({ status: 'done' });
    } finally {
      release.resolve();
      await Promise.allSettled([first]);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('completeTask gateHook（实测闸）', () => {
  it('accepts a frozen package.json colon-script source through the real completion gate boundary', async () => {
    const { svc, dir, taskId, chainId } = await freshWithDTask();
    try {
      const card = await svc.createSpecCard(chainId, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
      }, 'human', null, {
        version: 1, mode: 'tdd',
        existingRunner: {
          runner: 'Vitest', command: ['pnpm', 'test:run'], source: 'package.json#scripts.test:run',
          testPattern: ['tests/**/*.test.js'], evidence: ['package.json#scripts.test:run'],
        },
      });
      await svc.approveSpecCard(card.id, 'human');
      const manifest = JSON.stringify({ scripts: { 'test:run': 'vitest run' } });
      svc.setGateHook(async (_task, handoff) => {
        const frozen = svc.snapshotSync().specCards.get(card.id)?.tddPlan;
        const verdict = evaluateTddGate(frozen ?? null, handoff.metadata as Record<string, unknown>, {
          baselineSha: 'base', baselineFileExists: p => p === 'package.json',
          baselineFileContains: () => false,
          baselineFileContent: p => p === 'package.json' ? manifest : null,
          currentFileContent: p => p === 'package.json' ? manifest : null,
          diff: [{ status: 'A', path: 'tests/a.test.js' }], isAncestor: () => true,
        });
        return verdict.ok ? { ok: true, detail: 'colon script gate passed' }
          : verdict.classification === 'plan-review-required'
            ? { planReviewRequired: true, detail: verdict.reason ?? 'plan review' }
            : { ok: false, detail: verdict.reason ?? 'gate failed' };
      });
      const done = await svc.completeTask(taskId, {
        summary: 'implemented', completedAt: Date.now(), metadata: {
          changed_files: ['src/a.ts'], commit_hash: 'abc123',
          tdd: { test_files: ['tests/a.test.js'], red: { commit: 'red', exit: 1, output: 'FAIL' }, green: { exit: 0 } },
        },
      }, 'd', { boundTaskId: taskId });
      expect(done.status).toBe('done');
      expect((await svc.snapshot()).events.some(e => e.taskId === taskId && e.kind === 'task/gate-passed')).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('v2 typed failures block without task/gate-skipped and preserve every failure field', async () => {
    const fixture = await realV2DGateFixture();
    const { svc, task, handoff } = fixture;
    try {
      const outcome = {
        ok: false as const, kind: 'needs-evidence' as const, code: 'green-source-changed',
        paths: ['sourceRefs'], evidenceRefs: ['evidence:1'], nextAction: 'Refresh sources and resubmit',
      };
      svc.setGateV2Hook(async () => ({ outcome, run: null }));
      await expect(svc.completeTask(task.id, handoff, 'd', { boundTaskId: task.id }))
        .rejects.toThrow(/needs-evidence.*green-source-changed.*Refresh sources/);
      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)?.status).toBe('blocked');
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/completed')).toHaveLength(0);
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/gate-skipped')).toHaveLength(0);
    } finally {
      fixture.dispose();
    }
  });

  it('v2 gate blocks final completion when the active plan changes while checklist validation is pending', async () => {
    const fixture = await realV2DGateFixture();
    const { svc, chain, task, handoff, policyRef, planRef, greenRuns } = fixture;
    const entered = deferred();
    const release = deferred();
    let first: Promise<Task> | undefined;
    try {
      const active = (svc as unknown as { state: ReturnType<KanbanService['snapshotSync']> }).state.contracts!.active;
      svc.setGateV2Hook(async () => ({
        run: greenRuns[0]!,
        outcome: {
          kind: 'ready-for-dt', runRefs: [greenRuns[0]!.id], semanticUnknowns: [],
          completionGuard: async () => true,
        },
      }));
      svc.setChecklistLifecycleHook(async () => {
        entered.resolve();
        await release.promise;
        return { ok: true, validator: 'local' };
      });
      first = svc.completeTask(task.id, handoff, 'd', { boundTaskId: task.id });
      await entered.promise;
      active.set(chain.id, {
        policyRef,
        planRef: { ...planRef, digest: 'c'.repeat(64) },
      });
      release.resolve();
      await expect(first).rejects.toThrow(/changed before completed/);
      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)?.status).toBe('blocked');
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/completed')).toHaveLength(0);
    } finally {
      release.resolve();
      if (first) await Promise.allSettled([first]);
      fixture.dispose();
    }
  });

  it('v2 appends completed only when the final serialized batch still matches the active refs and GREEN', async () => {
    const fixture = await realV2DGateFixture();
    const { svc, chain, task, handoff, policyRef, planRef, greenRuns } = fixture;
    const entered = deferred();
    const release = deferred();
    let first: Promise<Task> | undefined;
    try {
      const active = (svc as unknown as { state: ReturnType<KanbanService['snapshotSync']> }).state.contracts!.active;
      svc.setGateV2Hook(async () => ({
        run: greenRuns[0]!,
        outcome: {
          kind: 'ready-for-dt', runRefs: [greenRuns[0]!.id], semanticUnknowns: [],
          completionGuard: async () => true,
        },
      }));
      svc.setChecklistLifecycleHook(async () => {
        entered.resolve();
        await release.promise;
        return { ok: true, validator: 'local' };
      });
      first = svc.completeTask(task.id, handoff, 'd', { boundTaskId: task.id });
      await entered.promise;
      // The active refs and GREEN stay unchanged across the final serialization:
      // the completion must be appended, with the GREEN binding persisted on the handoff.
      release.resolve();
      const completed = await first;
      expect(completed.status).toBe('done');
      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)?.status).toBe('done');
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/completed')).toHaveLength(1);
      // The serialized batch must still carry the active refs the gate validated.
      expect(canonicalDigest(active.get(chain.id)!.policyRef)).toBe(canonicalDigest(policyRef));
      expect(canonicalDigest(active.get(chain.id)!.planRef)).toBe(canonicalDigest(planRef));
      const delivered = state.handoffs.get(task.id)!.metadata['tdd'] as {
        items: Array<Record<string, unknown>>;
      };
      expect(delivered.items[0]!['greenRunRef']).toBe(greenRuns[0]!.id);
    } finally {
      release.resolve();
      if (first) await Promise.allSettled([first]);
      fixture.dispose();
    }
  });

  it('binds each automated item to its own GREEN run when several items complete together', async () => {
    const fixture = await realV2DGateFixture(2);
    const { svc, task, handoff, planBody, redRuns, greenRuns } = fixture;
    try {
      expect(redRuns.map(run => run.itemId)).toEqual(['item-0', 'item-1']);
      expect(greenRuns.map(run => run.itemId)).toEqual(['item-0', 'item-1']);
      svc.setGateV2Hook(async () => ({
        run: greenRuns[1]!,
        outcome: {
          kind: 'ready-for-dt', runRefs: greenRuns.map(run => run.id), semanticUnknowns: [],
          completionGuard: async () => true,
        },
      }));

      await svc.completeTask(task.id, handoff, 'd', { boundTaskId: task.id });

      const completed = svc.snapshotSync().events.find(event =>
        event.taskId === task.id && event.kind === 'task/completed')!;
      expect((completed.payload['metadata'] as Record<string, unknown>)['tdd']).toMatchObject({
        items: [
          { itemId: planBody.items[0]!.id, greenRunRef: greenRuns[0]!.id },
          { itemId: planBody.items[1]!.id, greenRunRef: greenRuns[1]!.id },
        ],
      });
    } finally {
      fixture.dispose();
    }
  });

  it('blocks completion when the GREEN run set omits an active automated item', async () => {
    const fixture = await realV2DGateFixture(2);
    const { svc, task, handoff, greenRuns } = fixture;
    try {
      svc.setGateV2Hook(async () => ({
        run: greenRuns[0]!,
        outcome: {
          kind: 'ready-for-dt', runRefs: [greenRuns[0]!.id], semanticUnknowns: [],
          completionGuard: async () => true,
        },
      }));

      await expect(svc.completeTask(task.id, handoff, 'd', { boundTaskId: task.id }))
        .rejects.toThrow(/GREEN runs or TDD items do not cover the active plan/);
      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)?.status).toBe('blocked');
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/completed')).toHaveLength(0);
    } finally {
      fixture.dispose();
    }
  });

  it('blocks completion when two persisted GREEN runs bind the same automated item', async () => {
    const fixture = await realV2DGateFixture(2);
    const { svc, task, handoff, greenRuns } = fixture;
    try {
      const duplicate = await fixture.produceGreen(0);
      expect(duplicate.id).not.toBe(greenRuns[0]!.id);
      expect(duplicate.itemId).toBe(greenRuns[0]!.itemId);
      svc.setGateV2Hook(async () => ({
        run: duplicate,
        outcome: {
          kind: 'ready-for-dt', runRefs: [greenRuns[0]!.id, greenRuns[1]!.id, duplicate.id], semanticUnknowns: [],
          completionGuard: async () => true,
        },
      }));

      await expect(svc.completeTask(task.id, handoff, 'd', { boundTaskId: task.id }))
        .rejects.toThrow(/GREEN run set is not bound one-to-one to active automated items/);
      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)?.status).toBe('blocked');
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/completed')).toHaveLength(0);
    } finally {
      fixture.dispose();
    }
  });

  it('blocks completion when the GREEN run set repeats the same run reference', async () => {
    const fixture = await realV2DGateFixture(2);
    const { svc, task, handoff, greenRuns } = fixture;
    try {
      svc.setGateV2Hook(async () => ({
        run: greenRuns[0]!,
        outcome: {
          kind: 'ready-for-dt',
          // 同一个 run 被列两次：去重会把它洗成合法输入，一对一断言必须拒绝
          runRefs: [greenRuns[0]!.id, greenRuns[0]!.id, greenRuns[1]!.id],
          semanticUnknowns: [],
          completionGuard: async () => true,
        },
      }));

      await expect(svc.completeTask(task.id, handoff, 'd', { boundTaskId: task.id }))
        .rejects.toThrow(/GREEN run set repeats a run reference/);
      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)?.status).toBe('blocked');
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/completed')).toHaveLength(0);
    } finally {
      fixture.dispose();
    }
  });

  it('hook ok:false → throw + 卡留 running + task/gate-failed 事件（无 task/completed）', async () => {
    const { svc, dir, taskId } = await freshWithDTask();
    try {
      const seen: string[] = [];
      svc.setGateHook(async (task) => { seen.push(task.id); return { ok: false, detail: '退出码 1' }; });
      await expect(svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId }))
        .rejects.toThrow(/gate failed/);
      expect(seen).toEqual([taskId]); // hook 收到当前任务
      const state = await svc.snapshot();
      expect(state.tasks.get(taskId)!.status).toBe('running'); // 卡不被完成
      expect(state.events.filter((e) => e.kind === 'task/completed' && e.taskId === taskId)).toHaveLength(0);
      expect(await gateKindsOf(svc)).toEqual(['task/gate-failed']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('hook ok:true → task/gate-passed + task/completed 正常落，卡 done', async () => {
    const { svc, dir, taskId } = await freshWithDTask();
    try {
      svc.setGateHook(async () => ({ ok: true, detail: 'exit 0' }));
      const done = await svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId });
      expect(done.status).toBe('done');
      const kinds = (await svc.snapshot()).events.filter((e) => e.taskId === taskId).map((e) => e.kind);
      expect(kinds).toContain('task/gate-passed');
      expect(kinds).toContain('task/completed');
      expect(kinds.indexOf('task/gate-passed')).toBeLessThan(kinds.indexOf('task/completed')); // gate 先于 completed
      expect(await gateKindsOf(svc)).toEqual(['task/gate-passed']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('hook 返回 null → 无 gate 事件（向后兼容零感知）', async () => {
    const { svc, dir, taskId } = await freshWithDTask();
    try {
      let calls = 0;
      svc.setGateHook(async () => { calls += 1; return null; });
      const done = await svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId });
      expect(done.status).toBe('done');
      expect(calls).toBe(1);
      expect(await gateKindsOf(svc)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('hook 未注入（null）→ 行为不变、无 gate 事件', async () => {
    const { svc, dir, taskId } = await freshWithDTask();
    try {
      const done = await svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId });
      expect(done.status).toBe('done');
      expect(await gateKindsOf(svc)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('actor=human 同样触发 hook（无豁免，2026-09-02 决议）', async () => {
    const { svc, dir, taskId } = await freshWithDTask();
    try {
      let calls = 0;
      svc.setGateHook(async () => { calls += 1; return { ok: true, detail: 'exit 0' }; });
      // human 信任锚可豁免 C2/TDD 声明闸，但实测闸无豁免：hook 仍被调用
      const done = await svc.completeTask(taskId, { summary: 'impl', metadata: {}, completedAt: Date.now() }, 'human');
      expect(done.status).toBe('done');
      expect(calls).toBe(1);
      expect(await gateKindsOf(svc)).toEqual(['task/gate-passed']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('hook 返回 skipped → 先发 task/gate-skipped 再 completed，不 throw（PR1 警报放行）', async () => {
    const { svc, dir, taskId } = await freshWithDTask();
    try {
      svc.setGateHook(async () => ({ skipped: true, reason: 'tdd skipped by declaration: pure docs/config change' }));
      const done = await svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId });
      expect(done.status).toBe('done'); // 放行：照常完成
      const events = (await svc.snapshot()).events.filter((e) => e.taskId === taskId);
      const kinds = events.map((e) => e.kind);
      expect(kinds).toContain('task/gate-skipped');
      expect(kinds.indexOf('task/gate-skipped')).toBeLessThan(kinds.indexOf('task/completed')); // 警报先于 completed
      expect(await gateKindsOf(svc)).toEqual(['task/gate-skipped']); // 无 gate-passed/failed
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('TDD 计划边界冲突进入可恢复人工确认态，不记 gate-failed；批准修订后解锁 D 任务', async () => {
    const { svc, dir, taskId, chainId } = await freshWithDTask();
    try {
      const sections = { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' };
      const plan = {
        version: 1 as const, mode: 'tdd' as const,
        existingRunner: {
          runner: 'Vitest', command: ['pnpm', 'vitest', 'run', 'tests/a.test.ts'], source: 'package.json#vitest',
          testPattern: ['tests/**/*.test.ts'], evidence: ['package.json#vitest'],
        },
      };
      const card = await svc.createSpecCard(chainId, sections, 'human', null, plan);
      await svc.approveSpecCard(card.id, 'human');
      svc.setGateHook(async () => ({ planReviewRequired: true, detail: 'test scope differs from the approved plan' }));

      await expect(svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId }))
        .rejects.toThrow(/TDD plan revision required/i);
      let state = await svc.snapshot();
      expect(state.tasks.get(taskId)?.status).toBe('blocked');
      expect(state.events.filter((event) => event.taskId === taskId && event.kind === 'task/gate-failed')).toHaveLength(0);
      expect(state.events.findLast((event) => event.taskId === taskId && event.kind === 'task/blocked')?.payload['reason'])
        .toContain('tdd-plan-review-required:');

      const revised = {
        ...plan,
        existingRunner: { ...plan.existingRunner, command: ['pnpm', 'vitest', 'run', 'tests/b.test.ts'] },
      };
      const updated = await svc.amendSpecCardTddPlan(
        card.id, 0, revised, 'User confirmed the required test scope change', 'human', { resumeTaskId: taskId, approval: { source: 'userQuestions', chainId, specCardId: card.id, revision: 0, planSha256: tddPlanSha256(revised) } },
      );
      expect(updated.tddPlanRevision).toBe(1);
      state = await svc.snapshot();
      expect(state.tasks.get(taskId)?.status).toBe('ready');
      expect(state.events.at(-1)).toMatchObject({ kind: 'task/unblocked', author: 'human' });
      await svc.claimTask(taskId, 'system');
      expect((await svc.snapshot()).tasks.get(taskId)?.status).toBe('running');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('gate fail 连续 3 次 → 第 3 次 blockTask 转人工（MAX_GATE_BOUNCES）', async () => {
    const { svc, dir, taskId } = await freshWithDTask();
    try {
      let n = 0;
      svc.setGateHook(async () => ({ ok: false, detail: `第 ${++n} 次 bounce` }));
      for (let i = 1; i <= 3; i += 1) {
        await expect(svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId }))
          .rejects.toThrow(/gate failed/);
      }
      const state = await svc.snapshot();
      expect(state.tasks.get(taskId)!.status).toBe('blocked');
      const block = state.events.find((e) => e.kind === 'task/blocked' && e.taskId === taskId);
      expect(String(block?.payload['reason'] ?? '')).toContain('gave_up: gate bounced 3 times');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('approved TDD plan amendment 开启新 gate bounce 预算，旧失败留在审计流', async () => {
    const { svc, dir, taskId, chainId } = await freshWithDTask();
    try {
      const sections = { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' };
      const plan = {
        version: 1 as const, mode: 'tdd' as const,
        existingRunner: {
          runner: 'Vitest', command: ['pnpm', 'test:run'], source: 'package.json#scripts.test:run',
          testPattern: ['tests/**/*.test.js'], evidence: ['package.json#scripts.test:run'],
        },
      };
      const card = await svc.createSpecCard(chainId, sections, 'human', null, plan);
      await svc.approveSpecCard(card.id, 'human');
      let firstRevisionCalls = 0;
      svc.setGateHook(async (_task, _handoff, context) => ({ ok: false, detail: `revision ${context.tddPlanRevision} failure ${++firstRevisionCalls}` }));
      for (let i = 0; i < 3; i += 1) {
        await expect(svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId })).rejects.toThrow(/gate failed/);
      }
      expect((await svc.snapshot()).tasks.get(taskId)?.status).toBe('blocked');

      await svc.unblockTask(taskId, 'approved plan correction', 'human');
      await svc.claimTask(taskId, 'system');
      const nextPlan = {
        ...plan,
        existingRunner: { ...plan.existingRunner, command: ['pnpm', 'vitest', 'run', 'tests/a.test.js'], source: 'package.json#vitest' },
      };
      await svc.amendSpecCardTddPlan(card.id, 0, nextPlan, 'correct frozen plan', 'human', { approval: { source: 'userQuestions', chainId, specCardId: card.id, revision: 0, planSha256: tddPlanSha256(nextPlan) } });
      svc.setGateHook(async (_task, _handoff, context) => ({ ok: false, detail: 'new revision failure', tddPlanRevision: context.tddPlanRevision }));
      await expect(svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId })).rejects.toThrow(/gate failed/);
      const state = await svc.snapshot();
      expect(state.tasks.get(taskId)?.status).toBe('running');
      expect(state.events.filter((event) => event.taskId === taskId && event.kind === 'task/gate-failed')).toHaveLength(4);
      expect(state.events.filter((event) => event.taskId === taskId && event.kind === 'task/blocked' && String(event.payload.reason).includes('gave_up'))).toHaveLength(1);
      expect(state.events.filter((event) => event.taskId === taskId && event.kind === 'task/gate-failed').at(-1)?.payload['tddPlanRevision']).toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('completeTask contract-v2 gate boundary', () => {
  it('fails closed instead of treating a legacy green verdict as contract-v2 verification', async () => {
    const fixture = await realV2DGateFixture();
    const { svc, task, handoff } = fixture;
    const taskId = task.id;
    try {
      svc.setGateHook(async () => ({ ok: true, detail: 'legacy green' }));

      await expect(svc.completeTask(taskId, handoff, 'd', { boundTaskId: taskId }))
        .rejects.toThrow(/contract-v2 gate/i);

      const state = await svc.snapshot();
      expect(state.tasks.get(taskId)?.status).toBe('blocked');
      expect(state.events.filter((event) => event.taskId === taskId && event.kind === 'task/completed')).toHaveLength(0);
      expect(state.events.filter((event) => event.taskId === taskId && event.kind.startsWith('task/gate-'))).toHaveLength(0);
    } finally { fixture.dispose(); }
  });

  it('does not route a targetless legacy-valid review through legacy validation on a v2 chain, even for human', async () => {
    const { svc, dir, taskId: dTaskId, chainId } = await freshWithContractV2DTask();
    try {
      const dt = await svc.createTask({
        chainId, title: 'contract DT', assignee: 'dt', mode: 'review-impl', parents: [dTaskId],
      }, 'v');
      await svc.claimTask(dt.id, 'system');
      const before = await svc.snapshot();

      await expect(svc.completeTask(dt.id, dtHandoffWithEvidence(), 'human', { boundTaskId: dt.id }))
        .rejects.toThrow(/current-review-target-unavailable/i);

      const after = await svc.snapshot();
      expect(after).toEqual(before);
      expect(after.tasks.get(dt.id)?.status).toBe('running');
      expect(after.events.filter((event) => event.taskId === dt.id && event.kind === 'task/completed')).toHaveLength(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  async function assertDuplicateLegacyChainCannotCompleteAsHuman(
    assignee: 'pt' | 'dt',
    mode: 'review-plan' | 'review-impl',
  ): Promise<void> {
    const { svc, dir, taskId: dTaskId, chainId } = await freshWithContractV2DTask();
    const store = new FileEventStore(dir);
    try {
      const reviewTask = await svc.createTask({
        chainId, title: assignee + ' review', assignee, mode,
        parents: assignee === 'dt' ? [dTaskId] : [],
      }, 'v');
      await svc.claimTask(reviewTask.id, 'system');
      await store.append({
        chainId, taskId: null, kind: 'chain/created', author: 'system', at: Date.now(),
        payload: {
          id: chainId, title: 'duplicate legacy chain', ownerSessionId: 'owner-session',
          executionContractVersion: null,
        },
      });
      const eventCount = (await store.readAll()).length;

      let replayError: unknown;
      try { await svc.snapshot(); } catch (error) { replayError = error; }
      let completionError: unknown;
      try {
        await svc.completeTask(reviewTask.id, dtHandoffWithEvidence(), 'human', { boundTaskId: reviewTask.id });
      } catch (error) { completionError = error; }

      const events = await store.readAll();
      expect(String(replayError ?? '')).toMatch(/duplicate chain\/created id/);
      expect(String(completionError ?? '')).toMatch(/current-review-target-unavailable/i);
      expect(events).toHaveLength(eventCount);
      expect(events.some((event) => event.taskId === reviewTask.id && event.kind === 'task/completed')).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  it('keeps human PT completion v2-fail-closed when a duplicate legacy chain event is replayed', async () => {
    await assertDuplicateLegacyChainCannotCompleteAsHuman('pt', 'review-plan');
  });

  it('keeps human DT completion v2-fail-closed when a duplicate legacy chain event is replayed', async () => {
    await assertDuplicateLegacyChainCannotCompleteAsHuman('dt', 'review-impl');
  });

  it('fails closed for unsupported non-null chain markers for both human and role actors', async () => {
    const cases: ReadonlyArray<{ marker: unknown; actor: Actor }> = [
      { marker: 3, actor: 'human' },
      { marker: '2', actor: 'dt' },
      { marker: 1, actor: 'human' },
      { marker: false, actor: 'dt' },
    ];

    for (const { marker, actor } of cases) {
      const { svc, dir, taskId, chainId } = await freshWithDtTask();
      try {
        const before = await svc.snapshot();
        const chain = before.chains.get(chainId);
        if (!chain) throw new Error('test chain missing');
        Object.assign(chain, { executionContractVersion: marker });
        const eventCount = before.events.length;

        await expect(svc.completeTask(taskId, dtHandoffWithEvidence(), actor, { boundTaskId: taskId }))
          .rejects.toThrow(/unsupported executionContractVersion marker/);

        const after = await svc.snapshot();
        expect(after.tasks.get(taskId)?.status).toBe('running');
        expect(after.events).toHaveLength(eventCount);
        expect(after.events.some((event) => event.taskId === taskId && event.kind === 'task/completed')).toBe(false);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  });

  it('rejects orphan task completion without legacy downgrade for human and role actors', async () => {
    const actors: Actor[] = ['human', 'dt'];

    for (const actor of actors) {
      const { svc, dir, taskId, chainId } = await freshWithDtTask();
      try {
        const before = await svc.snapshot();
        if (!before.chains.delete(chainId)) throw new Error('test chain missing');
        const eventCount = before.events.length;

        await expect(svc.completeTask(taskId, dtHandoffWithEvidence(), actor, { boundTaskId: taskId }))
          .rejects.toThrow(/unknown chain/);

        const after = await svc.snapshot();
        expect(after.tasks.get(taskId)?.status).toBe('running');
        expect(after.events).toHaveLength(eventCount);
        expect(after.events.some((event) => event.taskId === taskId && event.kind === 'task/completed')).toBe(false);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  });
});

describe('completeTask legacy review override', () => {
  it('keeps the legacy human review completion path unchanged', async () => {
    const { svc, dir, taskId } = await freshWithDtTask();
    try {
      const done = await svc.completeTask(taskId, dtHandoffWithEvidence(), 'human', { boundTaskId: taskId });
      expect(done.status).toBe('done');
      expect((await svc.snapshot()).events.filter((event) => event.taskId === taskId && event.kind === 'task/completed')).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('completeTask evidenceCheckHook（PR2 评审证据核验，非阻塞）', () => {
  it('DT 卡 complete → 发 review/evidence-check 汇总事件（先于 completed）', async () => {
    const { svc, dir, taskId } = await freshWithDtTask();
    try {
      svc.setEvidenceCheckHook(async () => ({ results: [{ title: 'i', severity: 'high', state: 'differs', detail: 'x' }] }));
      const done = await svc.completeTask(taskId, dtHandoffWithEvidence(), 'dt', { boundTaskId: taskId });
      expect(done.status).toBe('done'); // 非阻塞：differs 不拒绝完成、不改 verdict
      const kinds = (await svc.snapshot()).events.filter((e) => e.taskId === taskId).map((e) => e.kind);
      expect(kinds).toContain('review/evidence-check');
      expect(kinds.indexOf('review/evidence-check')).toBeLessThan(kinds.indexOf('task/completed'));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('hook 未设置 → 无 review/evidence-check 事件（向后兼容）', async () => {
    const { svc, dir, taskId } = await freshWithDtTask();
    try {
      const done = await svc.completeTask(taskId, dtHandoffWithEvidence(), 'dt', { boundTaskId: taskId });
      expect(done.status).toBe('done');
      expect((await svc.snapshot()).events.filter((e) => e.kind === 'review/evidence-check')).toHaveLength(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('D 卡 complete 不触发 evidenceCheckHook', async () => {
    const { svc, dir, taskId } = await freshWithDTask();
    try {
      let calls = 0;
      svc.setEvidenceCheckHook(async () => { calls += 1; return { results: [{ title: 'x', severity: 'low', state: 'matches', detail: '' }] }; });
      svc.setGateHook(async () => null);
      const done = await svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId });
      expect(done.status).toBe('done');
      expect(calls).toBe(0); // 仅 DT 触发
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('completeTask checklistLifecycleHook（OpenSpec checklist 生命周期闸，独立单槽）', () => {
  it('D v1 hook ok:false → 先拒绝 complete（emit task/blocked + throw），不写 task/completed', async () => {
    const { svc, dir, taskId, chainId } = await freshWithDTask({ checklistContractVersion: 1 });
    try {
      svc.setChecklistLifecycleHook(async () => ({ ok: false, reason: 'checklist-incomplete: task-002' }));
      await expect(svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId }))
        .rejects.toThrow('checklist-incomplete');
      const state = await svc.snapshot();
      expect(state.tasks.get(taskId)!.status).toBe('blocked'); // task/blocked 事件置卡 blocked（可见可恢复）
      expect(state.events.some((e) => e.kind === 'task/completed' && e.taskId === taskId)).toBe(false);
      const blocked = state.events.find((e) => e.kind === 'task/blocked' && e.taskId === taskId);
      expect(String(blocked?.payload['reason'] ?? '')).toBe('checklist-incomplete: task-002');
      expect(blocked?.chainId).toBe(chainId);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('hook 异常 → 同样 fail-closed（task/blocked + throw）', async () => {
    const { svc, dir, taskId } = await freshWithDTask({ checklistContractVersion: 1 });
    try {
      svc.setChecklistLifecycleHook(async () => { throw new Error('fs boom'); });
      await expect(svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId }))
        .rejects.toThrow(/checklist lifecycle hook error.*fs boom/s);
      const state = await svc.snapshot();
      expect(state.events.some((e) => e.kind === 'task/blocked' && e.taskId === taskId)).toBe(true);
      expect(state.events.some((e) => e.kind === 'task/completed' && e.taskId === taskId)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('顺序：gateHook / evidenceCheckHook 之后、task/completed 之前（DT 卡）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kanban-gates-dt-'));
    const svc = new KanbanService(new FileEventStore(dir));
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's', workspaceDir: '/repo', checklistContractVersion: 1 }, 'human');
      const p = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(p.id, 'system');
      const artifactsPath = '/repo/openspec/changes/a';
      await svc.completeTask(p.id, {
        summary: 'plan',
        metadata: {
          artifacts_path: artifactsPath,
          pt_decision: { needed: false },
          checklist_contract: { checklistContractVersion: 1, artifactsPath, tasksPath: artifactsPath + '/tasks.md' },
        },
        completedAt: Date.now(),
      }, 'p', { boundTaskId: p.id });
      const dt = await svc.createTask({ chainId: chain.id, title: 'dt', assignee: 'dt', mode: 'review-impl', parents: [p.id] }, 'v');
      await svc.claimTask(dt.id, 'system');
      const order: string[] = [];
      svc.setGateHook(async () => { order.push('gate'); return null; });
      svc.setEvidenceCheckHook(async () => { order.push('evidence'); return { results: [] }; });
      svc.setChecklistLifecycleHook(async () => { order.push('checklist'); return { ok: true, validator: 'local' }; });
      const done = await svc.completeTask(dt.id, dtHandoffWithEvidence(), 'dt', { boundTaskId: dt.id });
      expect(done.status).toBe('done');
      expect(order).toEqual(['gate', 'evidence', 'checklist']);
      const kinds = (await svc.snapshot()).events.filter((e) => e.taskId === dt.id).map((e) => e.kind);
      expect(kinds.indexOf('task/completed')).toBeGreaterThan(kinds.indexOf('review/evidence-check'));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('legacy verdict → 放行 complete + chain/checklist-legacy 按链去重最多一次', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kanban-gates-dt-legacy-'));
    const svc = new KanbanService(new FileEventStore(dir));
    try {
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human'); // legacy：无版本标记
      const dt1 = await svc.createTask({ chainId: chain.id, title: 'dt1', assignee: 'dt', mode: 'review-impl' }, 'v');
      const dt2 = await svc.createTask({ chainId: chain.id, title: 'dt2', assignee: 'dt', mode: 'review-impl' }, 'v');
      await svc.claimTask(dt1.id, 'system');
      await svc.claimTask(dt2.id, 'system');
      svc.setChecklistLifecycleHook(async () => ({ legacy: true, warning: 'legacy chain skipped' }));
      await svc.completeTask(dt1.id, dtHandoffWithEvidence(), 'dt', { boundTaskId: dt1.id });
      await svc.completeTask(dt2.id, dtHandoffWithEvidence(), 'dt', { boundTaskId: dt2.id });
      const events = (await svc.snapshot()).events.filter((e) => e.kind === 'chain/checklist-legacy' && e.chainId === chain.id);
      expect(events).toHaveLength(1); // 去重
      expect(String(events[0]!.payload['warning'] ?? '')).toContain('legacy');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('hook 返回 null / 未注入 → 零感知，行为不变', async () => {
    const { svc, dir, taskId } = await freshWithDTask();
    try {
      let calls = 0;
      svc.setChecklistLifecycleHook(async () => { calls += 1; return null; });
      const done = await svc.completeTask(taskId, handoffWithTdd(), 'd', { boundTaskId: taskId });
      expect(done.status).toBe('done');
      expect(calls).toBe(1);
      expect((await svc.snapshot()).events.some((e) => e.kind === 'chain/checklist-legacy')).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
    const { svc: svc2, dir: dir2, taskId: taskId2 } = await freshWithDTask({ checklistContractVersion: 1 });
    try {
      const done = await svc2.completeTask(taskId2, handoffWithTdd(), 'd', { boundTaskId: taskId2 });
      expect(done.status).toBe('done');
    } finally { rmSync(dir2, { recursive: true, force: true }); }
  });
});

// F3 复审轮 runner 回溯：复审 DT 卡的 parents=[返工 D]，返工 D 常不重报 tdd.runner，
// 只沿直接 parents 取会让 DT 正确写的 go-unit 被误判不一致 → 纯函数层验证有界回溯语义。
describe('resolveDeclaredRunner（C7 + F3 复审轮回溯，纯函数）', () => {
  const handoff = (runner?: string): Handoff => ({ summary: 's', completedAt: 0, metadata: runner ? { tdd: { runner } } : {} });
  const task = (id: string, reworkOfTaskId: string | null = null) => ({ id, reworkOfTaskId }) as unknown as Task;

  it('直接 parents 有声明 → 取该 runner（首评卡父卡=D 交卡）', () => {
    const handoffs = new Map([['d1', handoff('go-unit')]]);
    expect(resolveDeclaredRunner(['d1'], handoffs, new Map([['d1', task('d1')]]))).toBe('go-unit');
  });
  it('复审卡 parents=[返工 D]（返工未重报）→ 沿 reworkOfTaskId 回溯原 D 卡取声明', () => {
    const handoffs = new Map([['d1', handoff('go-unit')], ['rw1', handoff()]]);
    const tasks = new Map([['rw1', task('rw1', 'd1')], ['d1', task('d1')]]);
    expect(resolveDeclaredRunner(['rw1'], handoffs, tasks)).toBe('go-unit');
  });
  it('返工卡重报 runner → 自身声明优先于溯源链', () => {
    const handoffs = new Map([['d1', handoff('vitest')], ['rw1', handoff('flutter')]]);
    const tasks = new Map([['rw1', task('rw1', 'd1')]]);
    expect(resolveDeclaredRunner(['rw1'], handoffs, tasks)).toBe('flutter');
  });
  it('回溯有界 ≤3 层：超出上限或成环 → null（调用方回落 vitest）', () => {
    // 声明在溯源链第 4 跳（rw1 → d2 → d3 → d4 → d5，d5 有声明）→ 超出 ≤3 层上限，不可达
    const chainHandoffs = new Map([['d5', handoff('go-unit')]]);
    const chainTasks = new Map([
      ['rw1', task('rw1', 'd2')], ['d2', task('d2', 'd3')], ['d3', task('d3', 'd4')], ['d4', task('d4', 'd5')], ['d5', task('d5')],
    ]);
    expect(resolveDeclaredRunner(['rw1'], chainHandoffs, chainTasks)).toBeNull();
    // 环 rw1 ↔ rw2：不得死循环，返回 null
    const cyclicHandoffs = new Map([['rw1', handoff()], ['rw2', handoff()]]);
    const cyclicTasks = new Map([['rw1', task('rw1', 'rw2')], ['rw2', task('rw2', 'rw1')]]);
    expect(resolveDeclaredRunner(['rw1'], cyclicHandoffs, cyclicTasks)).toBeNull();
  });
  it('空白/非字符串 runner 视为未声明；tasks 缺卡不炸', () => {
    const handoffs = new Map([['rw1', handoff('  ')], ['d1', handoff()]]);
    const tasks = new Map([['rw1', task('rw1', 'd1')]]);
    expect(resolveDeclaredRunner(['rw1'], handoffs, tasks)).toBeNull();
    expect(resolveDeclaredRunner(['ghost'], new Map(), new Map())).toBeNull();
  });
});
