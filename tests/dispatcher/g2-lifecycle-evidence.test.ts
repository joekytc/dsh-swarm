import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentRunner } from '../../src/dispatcher/agent-runner.js';
import { resolveReviewDeliveryContext } from '../../src/dispatcher/contract-view.js';
import { renderRoleContract } from '../../src/dispatcher/contract-context.js';
import { resolveRoleContractView } from '../../src/dispatcher/contract-view.js';
import { buildContext } from '../../src/dispatcher/task-context.js';
import { handleReviewCompletion } from '../../src/dispatcher/review-convergence.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { canonicalDigest, type PlanBody, type PolicyBody } from '../../src/domain/execution-contract.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { runtimeControlFor } from '../../src/services/runtime-control.js';
import { evaluateChecklistLifecycle } from '../../src/services/checklist-lifecycle.js';
import { ContractPublicationService, type PublicationWriter } from '../../src/services/contract-publication.js';
import { prepareDeliveryWorktree } from '../../src/services/delivery-worktree.js';
import { sha256Utf8 } from '../../src/domain/tdd-plan-fingerprint.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import {
  approvedPolicyAdmission,
  quiescenceHostStub,
} from '../helpers/v2-admission-fixture.js';
import {
  reviewCompletionFixture,
  v2PDelivery,
  type ReviewCompletionFixture,
} from '../helpers/contract-review-completion-fixture.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { reviewTask } from '../helpers/contract-review-flow-fixture.js';
import { emptyRuntimeIndex } from '../../src/domain/runtime-execution.js';
import type { RuntimeIdentity, RuntimePhase } from '../../src/domain/runtime-execution.js';
import { runtimeAttemptKey } from '../../src/domain/runtime-execution.js';
import type { BoardState, ReviewIssue, Task } from '../../src/domain/types.js';
import type { RevisionCandidateRecord } from '../../src/domain/execution-contract.js';
import type { RuntimeQuiescenceHost } from '../../src/services/runtime-host-quiescence.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import { bindRuntimeIdentity } from '../../src/services/runtime-identity-binding.js';
import { createTaskSetup } from '../../src/dispatcher/runner-setup.js';
import { createContractRecovery } from '../../src/services/contract-recovery.js';
import { createContractRecoveryPorts } from '../../src/services/contract-recovery-ports.js';
import { resolveRevisionCandidateProposal } from '../../src/domain/revision-candidate.js';

const temporaryDirs: string[] = [];
const sessionAdmissionProcessIdentity = vi.hoisted(() => ({ enabled: false }));

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFileSync: (file: string, args: string[], options: Record<string, unknown>) => {
      if (sessionAdmissionProcessIdentity.enabled && file === '/bin/ps'
        && args[0] === '-p' && args[1] === String(process.pid)
        && args[2] === '-o' && args[3] === 'lstart=') {
        return 'Wed Nov 25 00:00:00 2026';
      }
      return actual.execFileSync(file, args, options as never);
    },
  };
});

beforeEach(() => {
  sessionAdmissionProcessIdentity.enabled = true;
});

afterEach(() => {
  sessionAdmissionProcessIdentity.enabled = false;
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface ProductionFixture {
  root: string;
  workspace: string;
  tasksPath: string;
  service: KanbanService;
  artifacts: MemoryExecutionArtifacts;
  chainId: string;
  policyRef: { id: string; revision: number; digest: string };
  planBody: PlanBody;
  p: Task;
  w2?: Task;
  pt?: Task;
  reworkP?: Task;
  reviewPt?: Task;
}

const RISK_KEYS = [
  'security-data', 'shared-contract', 'state-concurrency',
  'runtime-impact', 'unit-coupling', 'verification',
] as const;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function createDeliveryRepo(root: string): { repo: string; baselineSha: string } {
  const repo = realpathSync(mkdtempSync(join(root, 'repo-')));
  git(repo, 'init', '--quiet', '-b', 'main');
  git(repo, 'config', 'user.name', 'g2-lifecycle-fixture');
  git(repo, 'config', 'user.email', 'g2-lifecycle-fixture@example.invalid');
  mkdirSync(join(repo, 'tests'));
  writeFileSync(join(repo, 'tests', 'a.test.ts'), 'assert(true);\n');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({
    scripts: { test: 'node -e "process.exit(0)"' },
  }));
  git(repo, 'add', 'package.json', 'tests/a.test.ts');
  git(repo, 'commit', '--quiet', '-m', 'baseline');
  return { repo, baselineSha: git(repo, 'rev-parse', 'HEAD') };
}

function planFor(policyRef: PlanBody['policyRef'], assertion = 'Preserve the approved behavior'): PlanBody {
  return {
    policyRef,
    constraintEvidence: [],
    artifactRefs: [],
    bootstrap: [],
    dependencies: [],
    items: [{
      id: 'item-a',
      obligationIds: ['obligation-a'],
      targetIds: ['target-a'],
      method: 'automated',
      layer: 'unit',
      runner: 'npm',
      argv: ['test', '--', 'tests/a.test.ts'],
      cwd: '.',
      sourceRefs: ['analysis-a'],
      selection: { kind: 'files', values: ['tests/a.test.ts'] },
      expectedAssertions: [assertion],
      evidenceRequirements: ['Complete persisted test report'],
      gapId: null,
    }],
  };
}

/**
 * F12: the rework guidance entry must carry the persisted review task as its
 * own source. The rendered reference line names both the source reference and
 * the origin that produced it, so this binding can only hold when the
 * guidance was derived from that exact persisted review relation.
 */
function expectGuidanceBoundToReview(
  prompt: string,
  reviewTaskId: string,
  origin: 'active-revision' | 'current-active-revision',
): void {
  const line = prompt.split('\n')
    .find(value => value.startsWith(`- task:${reviewTaskId} [`) && value.includes('revision:'));
  expect(line, `reference line for the persisted review ${reviewTaskId}`).toBeDefined();
  const origins = line!
    .slice(line!.indexOf('[') + 1, line!.lastIndexOf(']'))
    .split(', ')
    .map(value => value.trim());
  expect(origins, `origins bound to the persisted review ${reviewTaskId}`)
    .toContain(`${origin}:revision:${reviewTaskId}`);
}

async function createPhaseTask(
  service: KanbanService,
  chainId: string,
  phase: RuntimePhase,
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
  const createRequestId = `g2-lifecycle:${chainId}:${phase}:${revision}`;
  const callId = `g2-lifecycle-call:${chainId}:${phase}:${revision}`;
  const admission = await service.issuePhaseCardAdmission({
    chainId,
    phase,
    phaseRevision: revision,
    createRequestId,
    callId,
  });
  const task = await service.createPhaseTask({
    admission,
    chainId,
    title,
    body,
    createRequestId,
    callId,
  }, 'v');
  await service.settleRuntimeAttempt(identity, 'success');
  return task;
}

function riskDeclaration(
  policyRef: PlanBody['policyRef'],
  planRef: { id: string; revision: number; digest: string },
  needed: boolean,
) {
  return {
    policyRef,
    planRef,
    items: RISK_KEYS.map(key => ({
      key,
      status: needed && key === 'shared-contract' ? 'hit' as const : 'clear' as const,
      materialUnknown: false,
      basisRefs: [`fact-${key}`],
      reason: `${key} checked against the approved scope`,
    })),
    lowRisk: {
      goalClear: true,
      localized: !needed,
      noSharedImpact: !needed,
      verificationSufficient: true,
      noImportantUnknown: true,
      reason: needed
        ? 'A shared-contract change requires the persisted PT review.'
        : 'The approved goal and verification are sufficient.',
    },
  };
}

async function completeP(
  fixture: ProductionFixture,
  task: Task,
  planBody: PlanBody,
  needed: boolean,
  artifactsPath: string,
  tasksPath: string,
): Promise<void> {
  const planRef = {
    id: `plan-${task.id}`,
    revision: 1,
    digest: canonicalDigest(planBody),
  };
  if (fixture.service.snapshotSync().tasks.get(task.id)?.status !== 'running') {
    await fixture.service.claimTask(task.id, 'system');
  }
  await fixture.service.completeTask(task.id, {
    summary: needed ? 'P proposal for PT review' : 'P plan adopted',
    completedAt: Date.now(),
    metadata: {
      ...v2PDelivery({
        artifactsPath,
        tasksPath,
        planBody,
        policyRef: fixture.policyRef,
        planRef,
        needed,
      }),
      pt_risk: riskDeclaration(fixture.policyRef, planRef, needed),
    },
  }, 'p', { boundTaskId: task.id });
}

async function productionFixture(
  mode: 'initial' | 'rework',
  options: { stopBeforePComplete?: boolean } = {},
): Promise<ProductionFixture> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `g2-lifecycle-${mode}-`)));
  temporaryDirs.push(root);
  const workspace = join(root, 'workspace');
  const artifactsPath = join(workspace, 'openspec', 'changes', 'g2');
  const tasksPath = join(artifactsPath, 'tasks.md');
  mkdirSync(artifactsPath, { recursive: true });
  writeFileSync(tasksPath, '## target-a approved behavior\n- [ ] Preserve the approved behavior <!-- dsh-task:1.1 -->\n');

  const policyBody: PolicyBody = {
    repo: {
      repoDir: workspace,
      commonGitDir: null,
      baselineSha: null,
      targetBranch: 'feature/contracts',
    },
    targets: [{ id: 'target-a', text: 'Preserve the approved behavior', mandatory: true }],
    runnerConstraints: [],
    dependencyGrants: [],
    environmentEffects: [],
    verificationRequirements: [{ targetId: 'target-a', layer: 'unit', method: 'automated', gapId: null }],
    exactFiles: ['tests/a.test.ts'],
    gaps: [],
    featurePushRequired: false,
  };
  const policyRef = { id: 'policy-a', revision: 1, digest: canonicalDigest(policyBody) };
  const policy = { ref: policyRef, body: policyBody, previous: null, sourceRefs: ['approval-a'] };
  const approval = {
    id: 'approval-a',
    requestId: 'approval-request-a',
    candidateDigest: policyRef.digest,
    context: { kind: 'planning' as const, sessionId: 'owner', repoDir: workspace },
    decision: 'approved' as const,
    source: 'userQuestions' as const,
    answeredAt: 1,
  };
  const admitted = approvedPolicyAdmission(policy, approval, 'open');
  const service = new KanbanService(
    new FileEventStore(join(root, 'events')),
    undefined,
    new FileEventStore<never>(join(root, 'planning')),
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
    title: `G2 lifecycle ${mode}`,
    ownerSessionId: 'owner',
    workspaceDir: workspace,
    checklistContractVersion: 1,
    executionContractVersion: 2,
    v2Admission: admitted.v2Admission,
    approvedPolicy: admitted.approvedPolicy,
  }, 'human');
  const spec = await service.createSpecCard(chain.id, {
    problem: 'Prove the lifecycle prompt facts',
    solution: 'Use production admission and persisted service state',
    user_stories: [],
    impl_decisions: [],
    testing: 'Exact prompt values and fail-closed negatives',
    out_of_scope: 'Host-only tool inheritance',
  }, 'human');
  await service.approveSpecCard(spec.id, 'human');

  const planBody = planFor(policyRef);
  const p = await createPhaseTask(service, chain.id, 'p', 'G2 P', 'P_INITIAL_EXACT_BODY');
  const fixture: ProductionFixture = {
    root,
    workspace,
    tasksPath,
    service,
    artifacts,
    chainId: chain.id,
    policyRef,
    planBody,
    p: service.snapshotSync().tasks.get(p.id)!,
  };
  if (options.stopBeforePComplete) return fixture;
  await completeP(fixture, p, planBody, mode === 'rework', artifactsPath, tasksPath);

  if (mode === 'initial') {
    fixture.w2 = await createPhaseTask(
      service,
      chain.id,
      'w2',
      'G2 W2 initial',
      'W2_INITIAL_EXACT_BODY',
    );
    return fixture;
  }

  const proposal = [...service.snapshotSync().contracts!.planProposals.values()]
    .find(value => value.producerTaskId === p.id)!;
  const pt = await createPhaseTask(service, chain.id, 'pt', 'G2 PT initial review', 'PT_INITIAL_EXACT_BODY');
  const issue: ReviewIssue = {
    severity: 'high',
    title: 'Plan omits the exact boundary',
    resolved: false,
    location: 'openspec/changes/g2/tasks.md:2',
    basis: 'target-a approved behavior',
    problem: 'The plan does not name the boundary case.',
    suggestion: 'Name the boundary assertion in the revised plan.',
    refs: ['target-a'],
  };
  const resolvedIssue: ReviewIssue = {
    severity: 'high',
    title: 'Already fixed old issue',
    resolved: true,
    location: 'openspec/changes/g2/design.md:1',
    basis: 'target-a',
    problem: 'This old issue was already fixed.',
    suggestion: 'Keep the corrected design.',
    refs: ['target-a'],
  };
  await service.claimTask(pt.id, 'system');
  await service.completeTask(pt.id, {
    summary: 'PT rejected the proposed plan',
    completedAt: Date.now(),
    metadata: {
      review_evidence: {
        target: {
          kind: 'plan',
          taskId: p.id,
          policyRef,
          planRef: proposal.plan.ref,
        },
        verdict: 'fail',
        evidenceRefs: ['analysis-a'],
        gaps: [],
        issues: [issue, resolvedIssue],
      },
      reviewPage: 'reviews/g2-pt-initial.md',
    },
  }, 'pt', { boundTaskId: pt.id });
  const reviewed = service.snapshotSync();
  const outcome = await handleReviewCompletion({
    kanban: service,
    configProvider: {
      getEffective: () => ({ dispatcher: { maxReworksPerRole: { pt: 3, dt: 3 } } }),
    } as never,
  }, chain.id, {
    chainId: chain.id,
    phase: 'pt',
    sessionId: null,
    waitingOn: 'task/completed',
  }, reviewed.tasks.get(pt.id)!, reviewed);
  expect(outcome).toBe('rework');
  const reworkP = [...service.snapshotSync().tasks.values()]
    .find(task => task.reworkReviewTaskId === pt.id && task.assignee === 'p')!;
  const reviewPt = [...service.snapshotSync().tasks.values()]
    .find(task => task.parents.includes(reworkP.id) && task.assignee === 'pt')!;
  fixture.pt = reviewed.tasks.get(pt.id)!;
  fixture.reworkP = reworkP;
  fixture.reviewPt = reviewPt;
  return fixture;
}

async function completeReworkProposal(fixture: ProductionFixture): Promise<{
  planBody: PlanBody;
  planRef: { id: string; revision: number; digest: string };
}> {
  const reworkP = fixture.reworkP!;
  const revisedPlan = planFor(
    fixture.policyRef,
    'Preserve the approved behavior and the exact boundary case',
  );
  const revisedPlanRef = {
    id: `plan-${reworkP.id}`,
    revision: 1,
    digest: canonicalDigest(revisedPlan),
  };
  await completeP(
    fixture,
    reworkP,
    revisedPlan,
    true,
    join(fixture.workspace, 'openspec', 'changes', 'g2'),
    fixture.tasksPath,
  );
  return { planBody: revisedPlan, planRef: revisedPlanRef };
}

async function acceptReworkPlan(
  fixture: ProductionFixture,
  revisedPlan: PlanBody,
  revisedPlanRef: { id: string; revision: number; digest: string },
): Promise<void> {
  const reworkP = fixture.reworkP!;
  const reviewPt = fixture.reviewPt!;
  await fixture.service.claimTask(reviewPt.id, 'system');
  await fixture.service.completeTask(reviewPt.id, {
    summary: 'PT accepted the revised plan',
    completedAt: Date.now(),
    metadata: {
      review_evidence: {
        target: {
          kind: 'plan',
          taskId: reworkP.id,
          policyRef: fixture.policyRef,
          planRef: revisedPlanRef,
        },
        verdict: 'pass',
        evidenceRefs: ['analysis-a'],
        gaps: [],
        issues: [],
      },
      reviewPage: 'reviews/g2-pt-rework.md',
    },
  }, 'pt', { boundTaskId: reviewPt.id });
}

async function completeReworkPlan(fixture: ProductionFixture): Promise<{
  planBody: PlanBody;
  planRef: { id: string; revision: number; digest: string };
}> {
  const completed = await completeReworkProposal(fixture);
  await acceptReworkPlan(fixture, completed.planBody, completed.planRef);
  return completed;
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

function neverLaunchedHost(): RuntimeQuiescenceHost {
  return {
    agents: {
      get: () => undefined,
      list: () => [],
      isOwnedBy: () => false,
    },
    terminals: {
      list: () => [],
      kill: async () => true,
      hasOwnerActivity: () => false,
    },
    subagents: { listDescendants: async () => [] },
  };
}

function activeRuntimeHost(sessionId: string) {
  const agent = {
    id: sessionId,
    status: 'running' as string,
    cancel() {
      this.status = 'idle';
    },
    async whenIdle() {},
  };
  const host: RuntimeQuiescenceHost = {
    agents: {
      get: id => id === agent.id ? agent : undefined,
      list: () => [agent],
      isOwnedBy: () => false,
    },
    terminals: {
      list: () => [],
      kill: async () => true,
      hasOwnerActivity: () => false,
    },
    subagents: { listDescendants: async () => [] },
  };
  return { host, agent };
}

async function revisionActivationBoundary(
  service: KanbanService,
  repoDir: string,
  identity: RuntimeIdentity,
) {
  const task = service.snapshotSync().tasks.get(
    identity.target.kind === 'task' ? identity.target.taskId : '',
  );
  if (!task) throw new Error('revision activation boundary requires a task');
  const handlers = new Map<string, unknown>();
  const tools = {
    register: () => () => {},
    get: () => undefined,
    schemas: () => [],
    guard: () => () => {},
    restrict: () => () => {},
  };
  const agentCtx = {
    tools,
    get: (name: string) => name === 'tools'
      ? tools
      : name === 'agentPresets'
        ? { mount: async () => {} }
        : undefined,
    on: (name: string, handler: unknown) => {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    effect: (register: () => () => void) => register(),
  };
  const liveTask = service.snapshotSync().tasks.get(task.id)!;
  const setup = createTaskSetup({
    ctx: { get: () => undefined } as never,
    kanban: service,
    wiki: {} as never,
    configProvider: {
      getEffective: () => ({
        roles: { models: {} },
        mode: 'remote',
        wikiVault: {},
      }),
      mode: 'remote',
    } as never,
  }, {
    task: liveTask,
    taskId: liveTask.id,
    isDExecute: true,
    dRepo: repoDir,
    sessionCwd: repoDir,
    runtimeIdentity: identity,
    getRuntimeActivationContext: () => ({
      roleContextDigest: 'e'.repeat(64),
      taskFactsDigest: 'f'.repeat(64),
      contractRefs: [],
    }),
  });
  const agent = {
    id: identity.sessionId,
    status: 'idle' as 'idle' | 'running',
    session: {
      header: { id: identity.sessionId },
      seq: 20,
      append() {},
    },
    cancel() {
      this.status = 'idle';
    },
    whenIdle: async () => {},
  };
  bindRuntimeIdentity(agent, identity);
  agent.status = 'running';
  await setup(agentCtx as never, agent as never);
  const preStep = handlers.get('agent/pre-step');
  if (typeof preStep !== 'function') {
    throw new Error('revision activation boundary did not register agent/pre-step');
  }
  return {
    agent,
    preStep: preStep as (
      payload: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>,
  };
}

function capturingAgents(options: { invokePreStep?: boolean } = {}) {
  const captured: string[] = [];
  const sessions = new Map<string, string>();
  const tools = new Map<string, unknown>();
  const makeAgent = async (spawn: { sessionId?: string; meta?: { cwd?: string }; setup?: (ctx: unknown, agent: unknown) => Promise<void> }) => {
    if (spawn.sessionId) sessions.set(spawn.sessionId, spawn.meta?.cwd ?? '');
    const pending: Promise<void>[] = [];
    let preStep: ((payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined;
    const agent = {
      followup: vi.fn((message: unknown) => {
        const text = (message as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? '';
        captured.push(text);
        pending.push((async () => {
          if (options.invokePreStep && preStep) {
            await preStep({
              agent,
              turn: 1,
              step: 1,
              signal: new AbortController().signal,
              messages: [],
            }, async () => ({ kind: 'enter', messages: [] }));
          }
        })());
      }),
      whenIdle: vi.fn(async () => { await Promise.all(pending); }),
      session: {
        seq: 0,
        header: { id: spawn.sessionId ?? '' },
        snapshotEvents: () => [],
        append: () => {},
      },
    };
    const agentCtx = {
      get: (name: string) => name === 'agentPresets'
        ? { mount: async () => {} }
        : undefined,
      tools: {
        register: (definition: { name?: string }) => {
          if (definition.name) tools.set(definition.name, definition);
          return () => {};
        },
        get: (name: string) => tools.get(name),
        guard: () => () => {},
        restrict: () => () => {},
      },
      on: (name: string, handler: unknown) => {
        if (name === 'agent/pre-step') {
          preStep = handler as typeof preStep;
        }
        return () => {};
      },
    };
    await spawn.setup?.(agentCtx, agent);
    return { agent };
  };
  const agents = {
    create: vi.fn(makeAgent),
    resume: vi.fn(makeAgent),
    get: vi.fn(() => undefined),
  };
  return {
    agents,
    captured,
    persistence: {
      async stat(id: string) {
        const cwd = sessions.get(id);
        return cwd === undefined ? undefined : { header: { id, cwd } };
      },
      async flush() {},
    },
  };
}

function runner(service: KanbanService, capture: ReturnType<typeof capturingAgents>, storageDir: string) {
  return new AgentRunner({
    get: (name: string) => name === 'agents'
      ? capture.agents
      : name === 'sessionPersistence'
        ? capture.persistence
        : undefined,
  } as never, service, {
    getEffective: () => ({ storageDir }),
  } as never, {} as never, { provider: 'test', model: 'test-model' });
}

function recoveryCheckpointSteps(snapshot: BoardState, requestId: string): string[] {
  return snapshot.events
    .filter(event => event.kind === 'contract/recovery-checkpoint'
      && (event.payload['checkpoint'] as { requestId?: string } | null)?.requestId === requestId)
    .map(event => (event.payload['checkpoint'] as { step: string }).step);
}

async function activateG2Revision(
  service: KanbanService,
  chainId: string,
  candidate: RevisionCandidateRecord,
  approval: {
    id: string;
    requestId: string;
    candidateDigest: string;
    context: {
      kind: 'amendment';
      chainId: string;
      taskId: string;
      policyRef: { id: string; revision: number; digest: string };
      planRef: { id: string; revision: number; digest: string };
      codeDigest: string;
    };
    decision: 'approved';
    source: 'userQuestions';
    answeredAt: number;
  },
  activation: () => Promise<void>,
) {
  const blockEpoch = [...service.snapshotSync().events]
    .reverse()
    .find(event => event.taskId === candidate.requestingTaskId && event.kind === 'task/blocked')
    ?.payload['blockEpoch'] as { identity?: RuntimeIdentity } | undefined;
  if (!blockEpoch?.identity) throw new Error('revision approval requires the blocked D session identity');
  const quiescence = activeRuntimeHost(blockEpoch.identity.sessionId);
  bindRuntimeIdentity(quiescence.agent, blockEpoch.identity);
  const prepared = await runtimeControlFor(service).prepareRevisionApproval(
    candidate.id,
    approval,
    quiescence.host,
  );
  if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`);
  const ports = createContractRecoveryPorts({
    kanban: service,
    chainId,
    taskId: candidate.requestingTaskId,
    role: 'd',
    runtimeDispositionControl: prepared.control,
    activate: async () => {
      await activation();
      return { claimed: true };
    },
  });
  const recovery = createContractRecovery(ports);
  const result = await recovery.approveAndResume(candidate.id, approval);
  if (!result.ok) throw new Error(`${result.code}: ${result.nextAction}`);
  return result.value;
}

async function interruptAndContinue(
  service: KanbanService,
  chainId: string,
  taskId: string,
): Promise<RuntimeIdentity> {
  const target = { kind: 'task' as const, chainId, taskId };
  const state = service.snapshotSync();
  const targetKey = JSON.stringify(['task', chainId, taskId]);
  const current = state.runtime.currentByTarget.get(targetKey);
  const existing = [...state.runtime.attempts.values()].find(attempt =>
    attempt.identity.target.kind === 'task'
    && attempt.identity.target.chainId === chainId
    && attempt.identity.target.taskId === taskId
    && attempt.identity.roundId === current?.roundId
    && (attempt.status === 'reserved' || attempt.status === 'active'));
  let identity: RuntimeIdentity;
  const currentAttempt = current?.attemptId
    ? [...state.runtime.attempts.values()].find(attempt =>
      attempt.identity.target.kind === 'task'
      && attempt.identity.target.chainId === chainId
      && attempt.identity.target.taskId === taskId
      && attempt.identity.roundId === current.roundId
      && attempt.identity.attemptId === current.attemptId)
    : undefined;
  if (currentAttempt?.status === 'active') {
    identity = currentAttempt.identity;
  } else if (existing?.status === 'active') {
    identity = existing.identity;
  } else if (existing) {
    identity = existing.identity;
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'c'.repeat(64),
      taskFactsDigest: 'd'.repeat(64),
      contractRefs: [],
    });
  } else {
    const round = await service.openRuntimeRound(target);
    identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'c'.repeat(64),
      taskFactsDigest: 'd'.repeat(64),
      contractRefs: [],
    });
  }
  await service.interruptRuntime(identity, {
    id: `g2-lifecycle-interruption:${taskId}`,
    identity,
    target,
    code: 'runtime-unavailable',
    category: 'runtime-assembly',
    source: 'host',
    confidence: 'verified',
    detail: `G2 lifecycle interruption for ${taskId}`,
    evidenceRefs: [],
  });
  const continued = await runtimeControlFor(service).continueFromBoard({
    requestId: `g2-lifecycle-continuation:${taskId}`,
    target,
    expectedInterruptionId: `g2-lifecycle-interruption:${taskId}`,
    continuationNote: `Continue ${taskId} from the persisted lifecycle facts.`,
  }, quiescenceHostStub());
  if (!continued.ok) throw new Error(`continuation failed: ${continued.code}: ${continued.detail}`);
  return service.reserveRuntimeAttempt(target, continued.roundId);
}

describe('G2 production lifecycle evidence', () => {
  it('binds production-created P initial and resume cells to the exact persisted body, adopted plan and checkpoint', async () => {
    const fixture = await productionFixture('initial', { stopBeforePComplete: true });
    const p = fixture.p;
    const initialPrompt = buildContext(
      { mode: 'remote', getEffective: () => ({}) } as never,
      p,
      fixture.service.snapshotSync(),
      false,
    );
    expect(initialPrompt).toContain(
      `role=p; kernel=p; phase=p; chainId=${fixture.chainId}; taskId=${p.id}; contractVersion=v2; scenario=首卡`,
    );
    expect(initialPrompt).toContain('- 当前任务 body（任务说明，非合同）：\nP_INITIAL_EXACT_BODY');
    expect(initialPrompt).toContain('activePlan=missing');

    const plan = fixture.planBody;
    const planRef = {
      id: `plan-${p.id}`,
      revision: 1,
      digest: canonicalDigest(plan),
    };
    const pHandoff = {
      summary: 'P completed through the formal receiver',
      completedAt: Date.now(),
      metadata: {
        ...v2PDelivery({
          artifactsPath: join(fixture.workspace, 'openspec', 'changes', 'g2'),
          tasksPath: fixture.tasksPath,
          planBody: plan,
          policyRef: fixture.policyRef,
          planRef,
          needed: false,
        }),
        pt_risk: riskDeclaration(fixture.policyRef, planRef, false),
      },
    };
    const completedTarget = {
      kind: 'task' as const,
      chainId: fixture.chainId,
      taskId: p.id,
    };
    const completedRound = await fixture.service.openRuntimeRound(completedTarget);
    const completedIdentity = await fixture.service.reserveRuntimeAttempt(
      completedTarget,
      completedRound.id,
    );
    await fixture.service.interruptRuntime(completedIdentity, {
      id: `g2-lifecycle-interruption:${p.id}`,
      identity: completedIdentity,
      target: completedTarget,
      code: 'runtime-unavailable',
      category: 'runtime-assembly',
      source: 'host',
      confidence: 'verified',
      detail: `G2 lifecycle interruption for ${p.id}`,
      evidenceRefs: [],
    });
    const continued = await runtimeControlFor(fixture.service).continueFromBoard({
      requestId: `g2-lifecycle-continuation:${p.id}`,
      target: completedTarget,
      expectedInterruptionId: `g2-lifecycle-interruption:${p.id}`,
      continuationNote: `Continue ${p.id} from the persisted lifecycle facts.`,
    }, quiescenceHostStub());
    if (!continued.ok) throw new Error(`${continued.code}: ${continued.detail}`);
    const identity = await fixture.service.reserveRuntimeAttempt(completedTarget, continued.roundId);

    await completeP(
      fixture,
      p,
      plan,
      false,
      join(fixture.workspace, 'openspec', 'changes', 'g2'),
      fixture.tasksPath,
    );
    const completed = fixture.service.snapshotSync();
    expect(completed.tasks.get(p.id)?.status).toBe('done');
    expect(completed.handoffs.get(p.id)?.metadata).toMatchObject({
      artifacts_path: join(fixture.workspace, 'openspec', 'changes', 'g2'),
      checklist_contract: {
        checklistContractVersion: 1,
        artifactsPath: join(fixture.workspace, 'openspec', 'changes', 'g2'),
        tasksPath: fixture.tasksPath,
      },
    });
    const active = completed.contracts!.active.get(fixture.chainId)!;
    const activePlan = completed.contracts!.plans.get(
      `${active.planRef!.id}:${active.planRef!.revision}`,
    )!;
    expect(activePlan.ref).toEqual(planRef);
    expect(activePlan.body).toEqual(plan);
    const resumed = fixture.service.snapshotSync();
    const resumedPrompt = buildContext(
      { mode: 'remote', getEffective: () => ({}) } as never,
      resumed.tasks.get(p.id)!,
      resumed,
      false,
    );
    expect(resumedPrompt).toContain(
      `role=p; kernel=p; phase=p; chainId=${fixture.chainId}; taskId=${p.id}; contractVersion=v2; scenario=续跑`,
    );
    expect(resumedPrompt).toContain('- 当前任务 body（任务说明，非合同）：\nP_INITIAL_EXACT_BODY');
    expect(resumedPrompt).toContain(
      `activePlan=${planRef.id}@${planRef.revision}:${planRef.digest}`,
    );
    expect(resumedPrompt).toContain('checkpoint=continue:g2-lifecycle-continuation:' + p.id);
    const persistedArtifactsPath = (
      pHandoff.metadata as unknown as Record<string, unknown>
    )['artifacts_path'];
    expect(resumedPrompt).not.toContain(`artifactsPath: ${String(persistedArtifactsPath)}`);
    expect(resumedPrompt).not.toContain(`tasksPath: ${fixture.tasksPath}`);
    expect(resumedPrompt).toContain('missingFields":["artifacts_path","checklist_contract.tasksPath"');
    expect(resumedPrompt).not.toContain('checkpoint=unknown');
    expect(resumedPrompt).not.toContain('checkpoint=interruption:' + `g2-lifecycle-interruption:${p.id}`);
    expect(identity.sessionId).toBe(p.sessionId);
  });

  it('binds a production-created P rework and resume prompt to persisted body, issue, checklist and checkpoint facts', async () => {
    const fixture = await productionFixture('rework');
    const reworkP = fixture.reworkP!;
    const reviewPt = fixture.reviewPt!;
    const created = fixture.service.snapshotSync().events.find(event =>
      event.taskId === reworkP.id && event.kind === 'task/created')!;
    expect(created.author).toBe('system');
    expect(created.payload).toMatchObject({
      reworkOfTaskId: fixture.p.id,
      reworkReviewTaskId: fixture.pt!.id,
    });

    const initialReworkPrompt = buildContext(
      { mode: 'remote', getEffective: () => ({}) } as never,
      reworkP,
      fixture.service.snapshotSync(),
      false,
    );
    const persistedReworkBody = fixture.service.snapshotSync().tasks.get(reworkP.id)!.body;
    expect(initialReworkPrompt).toContain('- 当前任务 body（任务说明，非合同）：');
    expect(initialReworkPrompt).toContain(persistedReworkBody.split('\n')[1]);
    expect(initialReworkPrompt).toContain('Plan omits the exact boundary');
    expect(initialReworkPrompt).toContain('target-a approved behavior');
    expect(initialReworkPrompt).toContain(`revision:${fixture.pt!.id}`);
    expect(initialReworkPrompt).toContain('Current review guidance is bound to this rework.');
    // F12: the guidance entry's own sourceRefs must bind the persisted review
    // task. The reference line names the source and the origin that produced
    // it, so a foreign or stale review cannot satisfy this assertion.
    expectGuidanceBoundToReview(initialReworkPrompt, fixture.pt!.id, 'active-revision');
    expect(initialReworkPrompt).toContain('activePlan=missing');
    expect(initialReworkPrompt).toContain('Proposal reviewed by linked PT');
    expect(initialReworkPrompt).not.toContain('same as current adopted plan above');

    const revisedPlan = planFor(
      fixture.policyRef,
      'Preserve the approved behavior and the exact boundary case',
    );
    const revisedRef = {
      id: `plan-${reworkP.id}`,
      revision: 1,
      digest: canonicalDigest(revisedPlan),
    };
    const handoff = {
      summary: 'P rework delivery',
      completedAt: Date.now(),
      metadata: {
        ...v2PDelivery({
          artifactsPath: join(fixture.workspace, 'openspec', 'changes', 'g2'),
          tasksPath: fixture.tasksPath,
          planBody: revisedPlan,
          policyRef: fixture.policyRef,
          planRef: revisedRef,
          needed: true,
        }),
        pt_risk: riskDeclaration(fixture.policyRef, revisedRef, true),
      },
    };
    const valid = await evaluateChecklistLifecycle(
      reworkP,
      handoff,
      fixture.service.snapshotSync(),
      {
        resolveExecutionDir: () => fixture.workspace,
        readText: () => '## target-a approved behavior\n- [ ] Preserve the approved behavior <!-- dsh-task:1.1 -->\n',
        readCommitDiff: () => null,
      },
    );
    expect(valid).toMatchObject({ ok: true });
    const proseOnly = await evaluateChecklistLifecycle(
      reworkP,
      handoff,
      fixture.service.snapshotSync(),
      {
        resolveExecutionDir: () => fixture.workspace,
        readText: () => 'Background mentions target-a but binds no task.\n- [ ] Other work <!-- dsh-task:1.1 -->\n',
        readCommitDiff: () => null,
      },
    );
    expect(proseOnly).toMatchObject({ ok: false });
    expect((proseOnly as { reason: string }).reason).toContain('checklist-target-coverage-missing');

    const identity = await interruptAndContinue(fixture.service, fixture.chainId, reworkP.id);
    const capture = capturingAgents();
    await runner(fixture.service, capture, join(fixture.root, 'storage')).runTask(reworkP.id, identity);
    expect(capture.captured).toHaveLength(1);
    const resumedPrompt = capture.captured[0]!;
    expect(resumedPrompt).toContain(
      `role=p; kernel=p; phase=p; chainId=${fixture.chainId}; taskId=${reworkP.id}; contractVersion=v2; scenario=续跑`,
    );
    expect(resumedPrompt).toContain('- 当前任务 body（任务说明，非合同）：');
    expect(resumedPrompt).toContain(persistedReworkBody.split('\n')[1]);
    expect(resumedPrompt).toContain('Plan omits the exact boundary');
    expect(resumedPrompt).toContain('Already fixed old issue');
    expect(resumedPrompt).toContain('This old issue was already fixed.');
    expect(resumedPrompt).toContain(`revision:${fixture.pt!.id}`);
    expect(resumedPrompt).toContain('Current review guidance is bound to this rework.');
    // F12: the resumed prompt keeps the same persisted review binding, and the
    // continuation reference line names the source of the guidance entry.
    expectGuidanceBoundToReview(resumedPrompt, fixture.pt!.id, 'current-active-revision');
    expect(resumedPrompt).toContain(
      `checkpoint=continue:g2-lifecycle-continuation:${reworkP.id}`,
    );
    expect(resumedPrompt).not.toContain(
      `checkpoint=interruption:g2-lifecycle-interruption:${reworkP.id}`,
    );
    expect(resumedPrompt).toContain('activePlan=missing');
    expect(reviewPt.body).toContain('上一轮评审未通过 issues');
  });

  it('binds the exact persisted body of a production P rework card to its initial and resumed prompts', async () => {
    const fixture = await productionFixture('rework');
    const reworkP = fixture.reworkP!;
    const state = fixture.service.snapshotSync();
    const persistedReworkBody = state.tasks.get(reworkP.id)!.body;
    const originalPBody = fixture.p.body;
    expect(originalPBody).toBe('P_INITIAL_EXACT_BODY');
    expect(persistedReworkBody).not.toBe(originalPBody);
    // The system-created rework card carries its own structured body: the
    // rework nature, the environment declaration and the rejected reason of
    // the source card.
    expect(persistedReworkBody).toContain('## 返工性质');
    expect(persistedReworkBody).toContain('上轮被拒原因:');
    expect(persistedReworkBody).toContain(`source=${fixture.p.id}`);

    // The renderer keeps task-authored body lines verbatim but demotes its
    // headings, so the persisted body is compared line by line: plain lines
    // must be identical and ordered, headings may only gain depth.
    const bodyLines = persistedReworkBody.split('\n');
    const plainBodyLines = bodyLines.filter(line => !/^ {0,3}#{1,6}(?=\s|$)/.test(line));
    const headingBodyLines = bodyLines.filter(line => /^ {0,3}#{1,6}(?=\s|$)/.test(line));
    const renderedBodyLines = (prompt: string): string[] => {
      const lines = prompt.split('\n');
      const start = lines.findIndex(line => line === '- 当前任务 body（任务说明，非合同）：');
      if (start < 0) throw new Error('rendered prompt has no task body section');
      const collected: string[] = [];
      // The body block ends with the last persisted plain line: what follows
      // in the prompt (current target, recovery checkpoint) is not body.
      let plain = 0;
      for (const line of lines.slice(start + 1)) {
        collected.push(line);
        if (!/^ {0,3}#{1,6}(?=\s|$)/.test(line)) {
          plain += 1;
          if (plain === plainBodyLines.length) break;
        }
      }
      return collected;
    };
    const headingDepth = (line: string): number => /^ {0,3}(#{1,6})(?=\s|$)/.exec(line)![1]!.length;
    const headingText = (line: string): string => line.replace(/^ {0,3}#{1,6}\s*/, '');
    const expectPersistedHeadings = (rendered: string[], scenario: string) => {
      for (const heading of headingBodyLines) {
        const match = rendered.find(line =>
          /^ {0,3}#{1,6}(?=\s|$)/.test(line)
          && headingDepth(line) === Math.min(6, headingDepth(heading) + 3)
          && headingText(line) === headingText(heading));
        expect(match, `rendered body heading for ${headingText(heading)} in ${scenario}`).toBeDefined();
      }
    };

    const initialPrompt = buildContext(
      { mode: 'remote', getEffective: () => ({}) } as never,
      reworkP,
      state,
      false,
    );
    expect(initialPrompt).toContain(
      `role=p; kernel=p; phase=p; chainId=${fixture.chainId}; taskId=${reworkP.id}; contractVersion=v2; scenario=返工`,
    );
    const renderedInitialBody = renderedBodyLines(initialPrompt);
    expect(renderedInitialBody.filter(line => !/^ {0,3}#{1,6}(?=\s|$)/.test(line)))
      .toEqual(plainBodyLines);
    expectPersistedHeadings(renderedInitialBody, 'initial');
    // F07: the earlier P card body must not appear in the rework prompt, and
    // the rendered body must not be satisfiable by that foreign body.
    expect(initialPrompt).not.toContain(originalPBody);
    expect(renderedInitialBody.filter(line => !/^ {0,3}#{1,6}(?=\s|$)/.test(line)))
      .not.toEqual(originalPBody.split('\n').filter(line => !/^ {0,3}#{1,6}(?=\s|$)/.test(line)));

    const identity = await interruptAndContinue(fixture.service, fixture.chainId, reworkP.id);
    const capture = capturingAgents();
    await runner(fixture.service, capture, join(fixture.root, 'storage')).runTask(reworkP.id, identity);
    expect(capture.captured).toHaveLength(1);
    const resumedPrompt = capture.captured[0]!;
    expect(resumedPrompt).toContain(
      `role=p; kernel=p; phase=p; chainId=${fixture.chainId}; taskId=${reworkP.id}; contractVersion=v2; scenario=续跑`,
    );
    const renderedResumedBody = renderedBodyLines(resumedPrompt);
    expect(renderedResumedBody).toEqual(renderedInitialBody);
    expect(renderedResumedBody.filter(line => !/^ {0,3}#{1,6}(?=\s|$)/.test(line)))
      .toEqual(plainBodyLines);
    expectPersistedHeadings(renderedResumedBody, 'resume');
    expect(resumedPrompt).not.toContain(originalPBody);
    expect(fixture.service.snapshotSync().tasks.get(reworkP.id)!.body).toBe(persistedReworkBody);
  });

  it('binds production-created PT rework and resume prompts to the exact body, open issue, review target and checkpoint', async () => {
    const fixture = await productionFixture('rework');
    const reviewPt = fixture.reviewPt!;
    const revised = await completeReworkProposal(fixture);
    const state = fixture.service.snapshotSync();
    const persistedReview = state.tasks.get(reviewPt.id)!;
    expect(fixture.pt!.body).not.toBe(persistedReview.body);
    // The renderer keeps task-authored body lines verbatim but demotes its
    // headings, so the persisted body is compared line by line: plain lines
    // must be identical and ordered, headings may only gain depth.
    const bodyLines = persistedReview.body.split('\n');
    const plainBodyLines = bodyLines.filter(line => !/^ {0,3}#{1,6}(?=\s|$)/.test(line));
    const headingBodyLines = bodyLines.filter(line => /^ {0,3}#{1,6}(?=\s|$)/.test(line));
    const renderedBodyLines = (prompt: string): string[] => {
      const lines = prompt.split('\n');
      const start = lines.findIndex(line => line === '- 当前任务 body（任务说明，非合同）：');
      if (start < 0) throw new Error('rendered prompt has no task body section');
      const collected: string[] = [];
      for (const line of lines.slice(start + 1)) {
        if (/^- currentTarget\./.test(line)) break;
        if (/^#{1,3} /.test(line)) break;
        collected.push(line);
      }
      return collected;
    };
    const headingDepth = (line: string): number => /^ {0,3}(#{1,6})(?=\s|$)/.exec(line)![1]!.length;
    const headingText = (line: string): string => line.replace(/^ {0,3}#{1,6}\s*/, '');
    const reviewPrompt = buildContext(
      { mode: 'remote', getEffective: () => ({}) } as never,
      persistedReview,
      state,
      false,
    );
    expect(reviewPrompt).toContain(
      `role=pt; kernel=pt; phase=pt; chainId=${fixture.chainId}; taskId=${reviewPt.id}; contractVersion=v2; scenario=返工`,
    );
    const renderedReviewBody = renderedBodyLines(reviewPrompt);
    expect(renderedReviewBody.filter(line => !/^ {0,3}#{1,6}(?=\s|$)/.test(line)))
      .toEqual(plainBodyLines);
    const expectPersistedHeadings = (rendered: string[], scenario: string) => {
      for (const heading of headingBodyLines) {
        const match = rendered.find(line =>
          /^ {0,3}#{1,6}(?=\s|$)/.test(line)
          && headingDepth(line) === Math.min(6, headingDepth(heading) + 3)
          && headingText(line) === headingText(heading));
        expect(match, `rendered body heading for ${headingText(heading)} in ${scenario}`).toBeDefined();
      }
    };
    expectPersistedHeadings(renderedReviewBody, 'initial');
    expect(reviewPrompt).not.toContain(fixture.pt!.body);
    expect(reviewPrompt).toContain('- 当前任务 body（任务说明，非合同）：');
    expect(reviewPrompt).toContain('上一轮评审未通过 issues');
    expect(reviewPrompt).toContain('Plan omits the exact boundary');
    expect(reviewPrompt).toContain('target-a approved behavior');
    expect(reviewPrompt).toContain(`currentTarget.taskId=${fixture.reworkP!.id}`);
    expect(reviewPrompt).toContain(
      `currentTarget.planRef=${revised.planRef.id}@${revised.planRef.revision}:${revised.planRef.digest}`,
    );
    expect(reviewPrompt).toContain(`revision:${fixture.pt!.id}`);
    expect(reviewPrompt).toContain('Current review guidance is bound to this rework.');
    // F12: the PT re-review card derives its guidance from the persisted
    // review relation of its rework parent, so the sourceRefs must bind that
    // exact review task.
    expectGuidanceBoundToReview(reviewPrompt, fixture.pt!.id, 'active-revision');
    expect(reviewPrompt).toContain(
      `artifactsPath=${join(fixture.workspace, 'openspec', 'changes', 'g2')}`,
    );
    expect(reviewPrompt).not.toContain('reviewPage or artifactsPath');

    const identity = await interruptAndContinue(
      fixture.service,
      fixture.chainId,
      reviewPt.id,
    );
    const capture = capturingAgents();
    await runner(fixture.service, capture, join(fixture.root, 'storage'))
      .runTask(reviewPt.id, identity);
    expect(capture.captured).toHaveLength(1);
    const resumedPrompt = capture.captured[0]!;
    expect(resumedPrompt).toContain(
      `role=pt; kernel=pt; phase=pt; chainId=${fixture.chainId}; taskId=${reviewPt.id}; contractVersion=v2; scenario=续跑`,
    );
    const renderedResumedBody = renderedBodyLines(resumedPrompt);
    expect(renderedResumedBody).toEqual(renderedReviewBody);
    expect(renderedResumedBody.filter(line => !/^ {0,3}#{1,6}(?=\s|$)/.test(line)))
      .toEqual(plainBodyLines);
    expectPersistedHeadings(renderedResumedBody, 'resume');
    expect(resumedPrompt).not.toContain(fixture.pt!.body);
    expect(fixture.service.snapshotSync().tasks.get(reviewPt.id)!.body)
      .toBe(persistedReview.body);
    expect(resumedPrompt).toContain('Plan omits the exact boundary');
    expect(resumedPrompt).toContain('target-a approved behavior');
    expect(resumedPrompt).toContain(`currentTarget.taskId=${fixture.reworkP!.id}`);
    expect(resumedPrompt).toContain(
      `currentTarget.planRef=${revised.planRef.id}@${revised.planRef.revision}:${revised.planRef.digest}`,
    );
    expect(resumedPrompt).toContain(`revision:${fixture.pt!.id}`);
    expect(resumedPrompt).toContain('Current review guidance is bound to this rework.');
    expectGuidanceBoundToReview(resumedPrompt, fixture.pt!.id, 'current-active-revision');
    expect(resumedPrompt).toContain(
      `checkpoint=continue:g2-lifecycle-continuation:${reviewPt.id}`,
    );
    expect(resumedPrompt).not.toContain(
      `checkpoint=interruption:g2-lifecycle-interruption:${reviewPt.id}`,
    );
    expect(resumedPrompt).toContain(
      `artifactsPath=${join(fixture.workspace, 'openspec', 'changes', 'g2')}`,
    );
    expect(resumedPrompt).not.toContain('reviewPage or artifactsPath');
    expect(reviewPrompt).not.toContain(`currentTarget.taskId=${fixture.p.id}`);
  });

  it('keeps a PT resume at the current producer instead of borrowing a prior review artifact path', async () => {
    const fixture = await productionFixture('rework');
    const p = fixture.reworkP!;
    const pt = fixture.reviewPt!;
    await completeReworkProposal(fixture);
    const state = fixture.service.snapshotSync();
    const proposal = [...state.contracts!.planProposals.values()]
      .find(value => value.producerTaskId === p.id)!;
    const prompt = buildContext(
      { mode: 'remote', getEffective: () => ({}) } as never,
      state.tasks.get(pt.id)!,
      state,
      false,
    );
    expect(prompt).toContain(
      `role=pt; kernel=pt; phase=pt; chainId=${fixture.chainId}; taskId=${pt.id}; contractVersion=v2; scenario=返工`,
    );
    expect(prompt).toContain('- 当前任务 body（任务说明，非合同）：');
    expect(prompt).toContain('PT 复审任务体要求');
    expect(prompt).toContain(`currentTarget.taskId=${p.id}`);
    expect(prompt).toContain(
      `currentTarget.planRef=${proposal.plan.ref.id}@${proposal.plan.ref.revision}:${proposal.plan.ref.digest}`,
    );
    expect(prompt).toContain(
      `artifactsPath=${join(fixture.workspace, 'openspec', 'changes', 'g2')}`,
    );
    expect(prompt).not.toContain('reviewPage or artifactsPath');

    const identity = await interruptAndContinue(
      fixture.service,
      fixture.chainId,
      pt.id,
    );
    const capture = capturingAgents();
    await runner(fixture.service, capture, join(fixture.root, 'storage'))
      .runTask(pt.id, identity);
    expect(capture.captured).toHaveLength(1);
    const resumed = capture.captured[0]!;
    expect(resumed).toContain(
      `role=pt; kernel=pt; phase=pt; chainId=${fixture.chainId}; taskId=${pt.id}; contractVersion=v2; scenario=续跑`,
    );
    expect(resumed).toContain(`currentTarget.taskId=${p.id}`);
    expect(resumed).toContain(
      `currentTarget.planRef=${proposal.plan.ref.id}@${proposal.plan.ref.revision}:${proposal.plan.ref.digest}`,
    );
    expect(resumed).toContain(
      `checkpoint=continue:g2-lifecycle-continuation:${pt.id}`,
    );
    expect(resumed).toContain(
      `artifactsPath=${join(fixture.workspace, 'openspec', 'changes', 'g2')}`,
    );
    expect(resumed).not.toContain('reviewPage or artifactsPath');
    expect(resumed).not.toContain(
      `checkpoint=interruption:g2-lifecycle-interruption:${pt.id}`,
    );
  });

  it('binds a production-admitted W3 rework to the exact accepted review, body, open issue and guidance', async () => {
    const fixture = await reviewCompletionFixture({
      artifactStore: true,
      claimDt: false,
      phaseReady: true,
      richContract: true,
      adoptRuntime: true,
    });
    const { service, chainId, d, dt, planRef, policyRef } = fixture;
    const issue = {
      severity: 'high' as const,
      title: 'W3 production rework issue',
      resolved: false,
      location: 'tests/a.test.ts',
      basis: 'approved target target-a',
      problem: 'The first delivery needs the controlled W3 rework.',
      suggestion: 'Carry the accepted review and exact issue into W3.',
      refs: ['target-a'],
    };
    const failed = fixture.accepted({
      verdict: 'fail',
      acceptance: 'rejected',
      issues: [issue],
    });
    failed.metadata.reviewMode = {
      actual: 'managed',
      engineStatus: 'completed',
      evidenceRefs: ['run:run-review-1'],
    };
    await service.claimTask(dt.id, 'system');
    await service.completeTask(dt.id, failed, 'dt', { boundTaskId: dt.id });
    await service.recordReview(dt.id, d.id, { verdict: 'fail', issues: [issue] }, 'system');
    const cycle = await service.createReworkCycle({
      sourceTaskId: d.id,
      reviewTaskId: dt.id,
      reason: 'create the production W3 rework',
      issues: [issue],
      followup: {
        title: 'W3 DT re-review',
        assignee: 'dt',
        mode: 'review-impl',
        body: 'W3_REWORK_DT_REVIEW_BODY',
      },
    }, 'system');
    if (!cycle) throw new Error('production rework cycle was not created');
    const reworkD = cycle.rework;
    await service.claimTask(reworkD.id, 'system');
    const code = {
      ...fixture.codeState,
      worktreeDir: fixture.worktreeDir,
      headSha: 'b'.repeat(40),
    };
    const redRunId = await fixture.appendRedRun(reworkD.id, reworkD.sessionId, code);
    const runId = 'run-g2-w3-production-rework';
    await fixture.appendRun({
      id: runId,
      taskId: reworkD.id,
      sessionId: reworkD.sessionId,
      digest: code.inputDigest,
    });
    const contracts = service.snapshotSync().contracts!;
    const run = contracts.runs.get(runId)!;
    const assessment = [...contracts.assessments.values()]
      .find(value => value.runId === runId)!;
    service.setGateV2Hook(async task => ({
      run,
      outcome: {
        kind: 'ready-for-dt',
        runRefs: [runId],
        semanticUnknowns: [],
        completionGuard: async guard =>
          guard.taskId === task.id && guard.runRefs.length === 1
          && guard.runRefs[0] === runId,
      },
    }));
    const planItems = (fixture.planBody as PlanBody).items;
    await service.completeTask(reworkD.id, {
      summary: 'W3 production rework delivery',
      completedAt: Date.now(),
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

    const resumedTask = service.snapshotSync().tasks.get(cycle.review.id)!;
    if (resumedTask.status !== 'running') {
      await service.claimTask(cycle.review.id, 'system');
    }
    const accepted = fixture.accepted({
      target: {
        kind: 'delivery',
        taskId: reworkD.id,
        policyRef,
        planRef,
        codeDigest: run.after.inputDigest,
      },
      evidenceRefs: [`run:${runId}`, assessment.id],
    });
    accepted.metadata.reviewMode = {
      actual: 'managed',
      engineStatus: 'completed',
      evidenceRefs: [`run:${runId}`, assessment.id],
    };
    await service.completeTask(
      cycle.review.id,
      accepted,
      'dt',
      { boundTaskId: cycle.review.id },
    );

    const target = { kind: 'orchestration' as const, chainId, phase: 'w3' as const };
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64),
      taskFactsDigest: 'b'.repeat(64),
      contractRefs: [],
    });
    const revision = Math.max(0, ...[...service.snapshotSync().runtime.phaseCards.values()]
      .filter(receipt => receipt.target.chainId === chainId && receipt.target.phase === 'w3')
      .map(receipt => receipt.phaseRevision)) + 1;
    const createRequestId = `g2-w3-production-rework:${reworkD.id}`;
    const callId = `g2-w3-production-rework-call:${reworkD.id}`;
    const admission = await service.issuePhaseCardAdmission({
      chainId,
      phase: 'w3',
      phaseRevision: revision,
      createRequestId,
      callId,
    });
    const w3 = await service.createPhaseTask({
      admission,
      chainId,
      title: 'G2 production W3 rework',
      body: 'W3_PRODUCTION_REWORK_BODY',
      createRequestId,
      callId,
    }, 'v');
    await service.settleRuntimeAttempt(identity, 'success');
    const state = service.snapshotSync();
    const acceptedRecord = state.contracts!.reviews.get(cycle.review.id)!;
    const prompt = buildContext(
      { mode: 'remote', getEffective: () => ({}) } as never,
      state.tasks.get(w3.id)!,
      state,
      false,
    );
    expect(prompt).toContain(
      `role=w3; kernel=w; phase=w3; chainId=${chainId}; taskId=${w3.id}; contractVersion=v2; scenario=返工`,
    );
    expect(prompt).toContain('- 当前任务 body（任务说明，非合同）：\nW3_PRODUCTION_REWORK_BODY');
    expect(prompt).toContain('W3 production rework issue');
    expect(prompt).toContain('The first delivery needs the controlled W3 rework.');
    expect(prompt).toContain(`revision:${cycle.review.id}`);
    expect(prompt).toContain('Current review guidance is bound to this rework.');
    expect(prompt).toContain(`acceptedReview=review:${cycle.review.id}`);
    expect(prompt).toContain(acceptedRecord.result.path);
    expect(prompt).not.toContain(`acceptedReview=review:${dt.id}`);
    expect(prompt).not.toContain(`revision:${dt.id}`);
    expect(prompt).not.toContain('Foreign W3 rework guidance');
    expect(prompt).not.toContain('Foreign accepted review');
    expect(prompt).not.toContain(`acceptedReview=review:${cycle.rework.id}`);
  });

  it('does not project rework guidance when a W3 rework has no accepted review', () => {
    const fixture = contractFixture();
    const chainId = fixture.chainId;
    const d = reviewTask({
      id: 't_fail_closed_d', chainId, assignee: 'd', mode: 'execute', status: 'done',
    });
    const failedDt = reviewTask({
      id: 't_fail_closed_old_dt', chainId, assignee: 'dt', mode: 'review-impl', status: 'done',
      parents: [d.id],
    });
    const reworkD = reviewTask({
      id: 't_fail_closed_rework_d', chainId, assignee: 'd', mode: 'execute', status: 'done',
      reworkOfTaskId: d.id, reworkReviewTaskId: failedDt.id,
    });
    const pendingDt = reviewTask({
      id: 't_fail_closed_new_dt', chainId, assignee: 'dt', mode: 'review-impl', status: 'done',
      parents: [reworkD.id],
    });
    const w3 = reviewTask({
      id: 't_fail_closed_w3', chainId, assignee: 'w', mode: 'kb', status: 'running',
      parents: [reworkD.id],
    });
    const index = structuredClone(fixture.index);
    const chain = {
      id: chainId, title: 'contract', status: 'executing' as const, rootTaskId: null,
      specCardId: null, ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
      checklistContractVersion: null, executionContractVersion: 2 as const,
      capabilities: null, createdAt: 1,
    };
    const state: BoardState = {
      chains: new Map([[chainId, chain]]),
      tasks: new Map([d, failedDt, reworkD, pendingDt, w3].map(task => [task.id, task])),
      specCards: new Map(), handoffs: new Map([
        [failedDt.id, {
          summary: 'failed DT review',
          metadata: {
            review_evidence: {
              issues: [{
                title: 'Fail-closed W3 issue', resolved: false, refs: ['target-a'],
                problem: 'The old failed review must not fabricate W3 guidance.',
              }],
            },
          },
          completedAt: 1,
        }],
      ]),
      auditWarnings: new Map(), runtime: emptyRuntimeIndex(),
      events: [], contracts: index,
    };
    const view = resolveRoleContractView(state, w3);
    expect(view.ok).toBe(true);
    if (!view.ok) return;
    expect(view.view.bindings).toContainEqual({ name: 'acceptedReview', status: 'missing' });
    expect(view.view.revisions.active).toEqual([]);
    const prompt = renderRoleContract(view.view, {
      resume: false, task: { title: w3.title, body: w3.body, status: w3.status },
    });
    expect(prompt).toContain('acceptedReview=missing');
    expect(prompt).toContain('The old failed review must not fabricate W3 guidance.');
    expect(prompt).not.toContain(`revision:${failedDt.id}`);
    expect(prompt).not.toContain(`revision:${pendingDt.id}`);
    expect(prompt).not.toContain('Current review guidance is bound to this rework.');
  });

  it('does not fabricate rework guidance without a persisted review relation', () => {
    const fixture = contractFixture();
    const chainId = fixture.chainId;
    const d = reviewTask({
      id: 't_f12_no_review_d', chainId, assignee: 'd', mode: 'execute', status: 'done',
    });
    // The card claims a rework lineage, but the review task it names was never
    // persisted. The guidance must stay empty instead of borrowing the source
    // card or any other review that happens to exist in the chain.
    const reworkD = reviewTask({
      id: 't_f12_no_review_rework_d', chainId, assignee: 'd', mode: 'execute', status: 'running',
      reworkOfTaskId: d.id,
      reworkReviewTaskId: 't_f12_missing_review',
    });
    const unrelatedReview = reviewTask({
      id: 't_f12_unrelated_review', chainId, assignee: 'dt', mode: 'review-impl', status: 'done',
      parents: [d.id],
    });
    const index = structuredClone(fixture.index);
    const chain = {
      id: chainId, title: 'contract', status: 'executing' as const, rootTaskId: null,
      specCardId: null, ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
      checklistContractVersion: null, executionContractVersion: 2 as const,
      capabilities: null, createdAt: 1,
    };
    const state: BoardState = {
      chains: new Map([[chainId, chain]]),
      tasks: new Map([d, reworkD, unrelatedReview].map(task => [task.id, task])),
      specCards: new Map(),
      handoffs: new Map([
        [unrelatedReview.id, {
          summary: 'an unrelated review',
          metadata: {
            review_evidence: {
              issues: [{
                title: 'Unrelated issue', resolved: false, refs: ['target-a'],
                problem: 'This review must not become the rework guidance.',
              }],
            },
          },
          completedAt: 1,
        }],
      ]),
      auditWarnings: new Map(), runtime: emptyRuntimeIndex(),
      events: [], contracts: index,
    };
    const view = resolveRoleContractView(state, reworkD);
    expect(view.ok).toBe(true);
    if (!view.ok) return;
    expect(view.view.revisions.active).toEqual([]);
    const prompt = renderRoleContract(view.view, {
      resume: false, task: { title: reworkD.title, body: reworkD.body, status: reworkD.status },
    });
    expect(prompt).not.toContain('Current review guidance is bound to this rework.');
    expect(prompt).not.toContain(`revision:${unrelatedReview.id}`);
    expect(prompt).not.toContain('revision:t_f12_missing_review');
    expect(prompt).not.toContain('This review must not become the rework guidance.');
  });

  it('does not treat an identical issue ref as shared W3 guidance provenance', async () => {
    const fixture = await reviewCompletionFixture({
      artifactStore: true,
      claimDt: false,
      phaseReady: true,
      richContract: true,
      adoptRuntime: true,
    });
    const { service, chainId, d, dt, planRef, policyRef } = fixture;
    const issue = {
      severity: 'high' as const,
      title: 'W3 shared-ref guidance provenance',
      resolved: false,
      location: 'tests/a.test.ts',
      basis: 'approved target target-a',
      problem: 'Identical issue text must not make the old review the current source.',
      suggestion: 'Bind guidance to the accepted review task id.',
      refs: ['target-a'],
    };
    const failed = fixture.accepted({ verdict: 'fail', acceptance: 'rejected', issues: [issue] });
    failed.metadata.reviewMode = {
      actual: 'managed', engineStatus: 'completed', evidenceRefs: ['run:run-review-1'],
    };
    await service.claimTask(dt.id, 'system');
    await service.completeTask(dt.id, failed, 'dt', { boundTaskId: dt.id });
    await service.recordReview(dt.id, d.id, { verdict: 'fail', issues: [issue] }, 'system');
    const cycle = await service.createReworkCycle({
      sourceTaskId: d.id,
      reviewTaskId: dt.id,
      reason: 'create a same-issue W3 rework',
      issues: [issue],
      followup: {
        title: 'W3 same-issue DT re-review',
        assignee: 'dt',
        mode: 'review-impl',
        body: 'W3_SAME_ISSUE_DT_REVIEW_BODY',
      },
    }, 'system');
    if (!cycle) throw new Error('same-issue rework cycle was not created');
    const reworkD = cycle.rework;
    await service.claimTask(reworkD.id, 'system');
    const code = {
      ...fixture.codeState,
      worktreeDir: fixture.worktreeDir,
      headSha: 'd'.repeat(40),
    };
    const redRunId = await fixture.appendRedRun(reworkD.id, reworkD.sessionId, code);
    const runId = 'run-g2-w3-same-issue-rework';
    await fixture.appendRun({
      id: runId,
      taskId: reworkD.id,
      sessionId: reworkD.sessionId,
      digest: code.inputDigest,
    });
    const contracts = service.snapshotSync().contracts!;
    const run = contracts.runs.get(runId)!;
    const assessment = [...contracts.assessments.values()].find(value => value.runId === runId)!;
    service.setGateV2Hook(async task => ({
      run,
      outcome: {
        kind: 'ready-for-dt',
        runRefs: [runId],
        semanticUnknowns: [],
        completionGuard: async guard => guard.taskId === task.id
          && guard.runRefs.length === 1 && guard.runRefs[0] === runId,
      },
    }));
    await service.completeTask(reworkD.id, {
      summary: 'W3 same-issue rework delivery',
      completedAt: Date.now(),
      metadata: {
        changed_files: ['tests/a.test.ts'],
        commit_hash: code.headSha,
        branch: code.branch,
        worktree_dir: fixture.worktreeDir,
        tdd: {
          items: (fixture.planBody as PlanBody).items.map(item => ({
            itemId: item.id,
            selectedFiles: item.selection.values,
            analysisEvidenceRefs: [`analysis:${item.id}`],
            ...(item.method === 'automated' ? { redRunRef: redRunId } : {}),
          })),
        },
      },
    }, 'd', { boundTaskId: reworkD.id });
    const resumedTask = service.snapshotSync().tasks.get(cycle.review.id)!;
    if (resumedTask.status !== 'running') await service.claimTask(cycle.review.id, 'system');
    const accepted = fixture.accepted({
      target: {
        kind: 'delivery',
        taskId: reworkD.id,
        policyRef,
        planRef,
        codeDigest: run.after.inputDigest,
      },
      evidenceRefs: [`run:${runId}`, assessment.id],
      issues: [{ ...issue, resolved: true }],
    });
    accepted.metadata.reviewMode = {
      actual: 'managed', engineStatus: 'completed', evidenceRefs: [`run:${runId}`, assessment.id],
    };
    await service.completeTask(cycle.review.id, accepted, 'dt', { boundTaskId: cycle.review.id });
    const w3 = await createPhaseTask(
      service,
      chainId,
      'w3',
      'G3 same-issue W3 rework',
      'W3_SAME_ISSUE_REWORK_BODY',
    );
    const state = service.snapshotSync();
    const acceptedRecord = state.contracts!.reviews.get(cycle.review.id)!;
    const prompt = buildContext(
      { mode: 'remote', getEffective: () => ({}) } as never,
      state.tasks.get(w3.id)!,
      state,
      false,
    );
    expect(prompt).toContain('Identical issue text must not make the old review the current source.');
    expect(prompt).toContain(`revision:${cycle.review.id}`);
    expect(prompt).toContain(`acceptedReview=review:${cycle.review.id}`);
    expect(prompt).toContain(acceptedRecord.result.path);
    expect(prompt).not.toContain(`revision:${dt.id}`);
    expect(prompt).not.toContain(`acceptedReview=review:${dt.id}`);
  });

  it('binds production-created DT rework and resume prompts to exact guidance, issue content and recovery checkpoint', async () => {
    const fixture = await reviewCompletionFixture({
      artifactStore: true,
      claimDt: false,
      phaseReady: true,
      richContract: true,
      adoptRuntime: true,
    });
    const { service, chainId, d, dt } = fixture;
    const issue = {
      severity: 'high' as const,
      title: 'DT production rework issue',
      resolved: false,
      location: 'tests/a.test.ts',
      basis: 'approved target target-a',
      problem: 'The first delivery omitted the exact DT rework obligation.',
      suggestion: 'Carry the persisted DT issue into the re-review.',
      refs: ['target-a'],
    };
    const resolvedIssue = {
      severity: 'high' as const,
      title: 'Already resolved DT issue',
      resolved: true,
      location: 'tests/a.test.ts',
      basis: 'target-a',
      problem: 'This old DT issue was resolved.',
      refs: ['target-a'],
    };
    const failed = fixture.accepted({
      verdict: 'fail',
      acceptance: 'rejected',
      issues: [issue, resolvedIssue],
    });
    failed.metadata.reviewMode = {
      actual: 'managed',
      engineStatus: 'completed',
      evidenceRefs: ['run:run-review-1'],
    };
    await service.claimTask(dt.id, 'system');
    await service.completeTask(dt.id, failed, 'dt', { boundTaskId: dt.id });
    await service.recordReview(dt.id, d.id, { verdict: 'fail', issues: [issue, resolvedIssue] }, 'system');
    const cycle = await service.createReworkCycle({
      sourceTaskId: d.id,
      reviewTaskId: dt.id,
      reason: 'create the production DT rework',
      issues: [issue, resolvedIssue],
      followup: {
        title: 'DT production re-review',
        assignee: 'dt',
        mode: 'review-impl',
        body: 'DT_PRODUCTION_REWORK_BODY',
      },
    }, 'system');
    if (!cycle) throw new Error('production DT rework cycle was not created');
    await service.claimTask(cycle.rework.id, 'system');
    const code = {
      ...fixture.codeState,
      worktreeDir: fixture.worktreeDir,
      headSha: 'c'.repeat(40),
    };
    const redRunId = await fixture.appendRedRun(
      cycle.rework.id,
      cycle.rework.sessionId,
      code,
    );
    const runId = 'run-g2-dt-production-rework';
    await fixture.appendRun({
      id: runId,
      taskId: cycle.rework.id,
      sessionId: cycle.rework.sessionId,
      digest: code.inputDigest,
    });
    const contracts = service.snapshotSync().contracts!;
    const run = contracts.runs.get(runId)!;
    service.setGateV2Hook(async task => ({
      run,
      outcome: {
        kind: 'ready-for-dt',
        runRefs: [runId],
        semanticUnknowns: [],
        completionGuard: async guard =>
          guard.taskId === task.id && guard.runRefs.length === 1
          && guard.runRefs[0] === runId,
      },
    }));
    const planItems = (fixture.planBody as PlanBody).items;
    await service.completeTask(cycle.rework.id, {
      summary: 'production DT rework delivery',
      completedAt: Date.now(),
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
    }, 'd', { boundTaskId: cycle.rework.id });
    const reworkPrompt = buildContext(
      { mode: 'remote', getEffective: () => ({}) } as never,
      cycle.review,
      service.snapshotSync(),
      false,
    );
    expect(reworkPrompt).toContain(
      `role=dt; kernel=dt; phase=dt; chainId=${chainId}; taskId=${cycle.review.id}; contractVersion=v2; scenario=返工`,
    );
    expect(reworkPrompt).toContain('- 当前任务 body（任务说明，非合同）：\nDT_PRODUCTION_REWORK_BODY');
    expect(reworkPrompt).toContain('DT production rework issue');
    expect(reworkPrompt).toContain('The first delivery omitted the exact DT rework obligation.');
    expect(reworkPrompt).toContain('resolved issue ref=target-a');
    expect(reworkPrompt).not.toContain('This old DT issue was resolved.');
    expect(reworkPrompt).toContain(`revision:${dt.id}`);
    expect(reworkPrompt).toContain('Current review guidance is bound to this rework.');
    // F12: the DT re-review card binds its guidance to the persisted failed
    // DT review, not to the rework card itself.
    expectGuidanceBoundToReview(reworkPrompt, dt.id, 'active-revision');

    const identity = await interruptAndContinue(
      service,
      chainId,
      cycle.review.id,
    );
    const capture = capturingAgents();
    await runner(service, capture, join(fixture.eventDir, 'storage'))
      .runTask(cycle.review.id, identity);
    expect(capture.captured).toHaveLength(1);
    const resumedPrompt = capture.captured[0]!;
    expect(resumedPrompt).toContain(
      `role=dt; kernel=dt; phase=dt; chainId=${chainId}; taskId=${cycle.review.id}; contractVersion=v2; scenario=续跑`,
    );
    expect(resumedPrompt).toContain('DT production rework issue');
    expect(resumedPrompt).toContain('The first delivery omitted the exact DT rework obligation.');
    expect(resumedPrompt).toContain(`revision:${dt.id}`);
    expect(resumedPrompt).toContain('Current review guidance is bound to this rework.');
    expectGuidanceBoundToReview(resumedPrompt, dt.id, 'current-active-revision');
    expect(resumedPrompt).toContain(
      `checkpoint=continue:g2-lifecycle-continuation:${cycle.review.id}`,
    );
    expect(resumedPrompt).not.toContain(
      `checkpoint=interruption:g2-lifecycle-interruption:${cycle.review.id}`,
    );
    expect(resumedPrompt).not.toContain('checkpoint=unknown');
  });

  it('binds a production-created D rework prompt to the exact persisted review guidance', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'g2-lifecycle-d-rework-')));
    temporaryDirs.push(root);
    const { repo, baselineSha } = createDeliveryRepo(root);
    const fixture = await reviewCompletionFixture({
      artifactStore: true,
      claimDt: false,
      phaseReady: true,
      richContract: true,
      adoptRuntime: true,
      deliveryRepo: { repoDir: repo, baselineSha, branch: 'main', sourceCommitSha: baselineSha },
    });
    const { service, chainId, d, dt } = fixture;
    const issue = {
      severity: 'high' as const,
      title: 'D production rework issue',
      resolved: false,
      location: 'tests/a.test.ts',
      basis: 'approved target target-a',
      problem: 'The first delivery omitted the exact D rework obligation.',
      suggestion: 'Carry the persisted D issue into the repair.',
      refs: ['target-a'],
    };
    const failed = fixture.accepted({
      verdict: 'fail',
      acceptance: 'rejected',
      issues: [issue],
    });
    failed.metadata.reviewMode = {
      actual: 'managed',
      engineStatus: 'completed',
      evidenceRefs: ['run:run-review-1'],
    };
    await service.claimTask(dt.id, 'system');
    await service.completeTask(dt.id, failed, 'dt', { boundTaskId: dt.id });
    await service.recordReview(dt.id, d.id, { verdict: 'fail', issues: [issue] }, 'system');
    const cycle = await service.createReworkCycle({
      sourceTaskId: d.id,
      reviewTaskId: dt.id,
      reason: 'create the production D rework',
      issues: [issue],
      followup: {
        title: 'D production rework re-review',
        assignee: 'dt',
        mode: 'review-impl',
        body: 'D_PRODUCTION_REWORK_REVIEW_BODY',
      },
    }, 'system');
    if (!cycle) throw new Error('production D rework cycle was not created');
    const reworkD = cycle.rework;
    expect(reworkD).toMatchObject({
      assignee: 'd',
      mode: 'execute',
      reworkOfTaskId: d.id,
      reworkReviewTaskId: dt.id,
    });
    const created = service.snapshotSync().events.find(event =>
      event.taskId === reworkD.id && event.kind === 'task/created')!;
    expect(created.author).toBe('system');
    expect(created.payload).toMatchObject({
      reworkOfTaskId: d.id,
      reworkReviewTaskId: dt.id,
    });

    // The D card only accepts a prompt with a persisted delivery anchor, so
    // the rework card needs its own real worktree bound to the completed
    // source D commit.
    const target = { kind: 'task' as const, chainId, taskId: reworkD.id };
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    const sourceCommit = service.snapshotSync().handoffs.get(d.id)!.metadata['commit_hash'];
    if (typeof sourceCommit !== 'string') throw new Error('missing persisted source D commit');
    const anchor = await prepareDeliveryWorktree({
      chainId,
      taskId: reworkD.id,
      repoDir: repo,
      storageDir: join(root, 'delivery-storage'),
      baseSha: sourceCommit,
      sourceTaskId: d.id,
    });
    await service.bindRuntimeDeliveryAnchor(identity, anchor);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64),
      taskFactsDigest: 'b'.repeat(64),
      contractRefs: [],
    });

    const state = service.snapshotSync();
    const reworkPrompt = buildContext(
      { mode: 'remote', getEffective: () => ({}) } as never,
      state.tasks.get(reworkD.id)!,
      state,
      false,
    );
    expect(reworkPrompt).toContain(
      `role=d; kernel=d; phase=d; chainId=${chainId}; taskId=${reworkD.id}; contractVersion=v2; scenario=返工`,
    );
    expect(reworkPrompt).toContain('D production rework issue');
    expect(reworkPrompt).toContain('The first delivery omitted the exact D rework obligation.');
    expect(reworkPrompt).toContain(`revision:${dt.id}`);
    expect(reworkPrompt).toContain('Current review guidance is bound to this rework.');
    // F12: the D rework card's guidance sourceRefs bind the persisted failed
    // DT review that created the rework.
    expectGuidanceBoundToReview(reworkPrompt, dt.id, 'active-revision');
    expect(reworkPrompt).toContain(`worktreeDir=${anchor.worktreeDir}`);
  });

  it('binds production-created DT and W3 resume prompts to current review issues and recovery checkpoints', async () => {
    const fixture = await reviewCompletionFixture({
      artifactStore: true,
      claimDt: false,
      phaseReady: true,
      richContract: true,
      adoptRuntime: true,
    });
    const { service, chainId, d, dt } = fixture;
    const issue = {
      severity: 'high' as const,
      title: 'DT resume current issue',
      resolved: false,
      location: 'tests/a.test.ts',
      basis: 'approved target target-a',
      problem: 'The resumed DT must see this exact persisted issue.',
      suggestion: 'Keep this issue as current work.',
      refs: ['target-a'],
    };
    const resolvedIssue = {
      severity: 'high' as const,
      title: 'DT resolved history',
      resolved: true,
      location: 'tests/a.test.ts',
      basis: 'target-a',
      problem: 'This resolved DT issue detail must not be current work.',
      refs: ['target-a'],
    };
    const failed = fixture.accepted({
      verdict: 'fail',
      acceptance: 'rejected',
      issues: [issue, resolvedIssue],
    });
    failed.metadata.reviewMode = {
      actual: 'managed',
      engineStatus: 'completed',
      evidenceRefs: ['run:run-review-1'],
    };
    await service.claimTask(dt.id, 'system');
    await service.completeTask(dt.id, failed, 'dt', { boundTaskId: dt.id });
    await service.recordReview(
      dt.id,
      d.id,
      { verdict: 'fail', issues: [issue, resolvedIssue] },
      'system',
    );
    const cycle = await service.createReworkCycle({
      sourceTaskId: d.id,
      reviewTaskId: dt.id,
      reason: 'create the persisted DT resume issue chain',
      issues: [issue, resolvedIssue],
      followup: {
        title: 'DT resume issue re-review',
        assignee: 'dt',
        mode: 'review-impl',
        body: 'DT_RESUME_ISSUE_BODY',
      },
    }, 'system');
    if (!cycle) throw new Error('DT resume issue cycle was not created');
    await service.claimTask(cycle.rework.id, 'system');
    const code = {
      ...fixture.codeState,
      worktreeDir: fixture.worktreeDir,
      headSha: 'd'.repeat(40),
    };
    const redRunId = await fixture.appendRedRun(
      cycle.rework.id,
      cycle.rework.sessionId,
      code,
    );
    const runId = 'run-g2-dt-resume-issue';
    await fixture.appendRun({
      id: runId,
      taskId: cycle.rework.id,
      sessionId: cycle.rework.sessionId,
      digest: code.inputDigest,
    });
    const contracts = service.snapshotSync().contracts!;
    const run = contracts.runs.get(runId)!;
    service.setGateV2Hook(async task => ({
      run,
      outcome: {
        kind: 'ready-for-dt',
        runRefs: [runId],
        semanticUnknowns: [],
        completionGuard: async guard =>
          guard.taskId === task.id && guard.runRefs.length === 1
          && guard.runRefs[0] === runId,
      },
    }));
    const planItems = (fixture.planBody as PlanBody).items;
    await service.completeTask(cycle.rework.id, {
      summary: 'persisted DT resume issue delivery',
      completedAt: Date.now(),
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
    }, 'd', { boundTaskId: cycle.rework.id });
    const dtTarget = { kind: 'task' as const, chainId, taskId: cycle.review.id };
    const dtIdentity = await interruptAndContinue(
      service,
      chainId,
      cycle.review.id,
    );
    const dtCapture = capturingAgents();
    await runner(service, dtCapture, join(fixture.eventDir, 'storage'))
      .runTask(cycle.review.id, dtIdentity);
    expect(dtCapture.captured).toHaveLength(1);
    const dtPrompt = dtCapture.captured[0]!;
    expect(dtPrompt).toContain(
      `role=dt; kernel=dt; phase=dt; chainId=${chainId}; taskId=${cycle.review.id}; contractVersion=v2; scenario=续跑`,
    );
    expect(dtPrompt).toContain('DT resume current issue');
    expect(dtPrompt).toContain('The resumed DT must see this exact persisted issue.');
    expect(dtPrompt).toContain('resolved issue ref=target-a');
    expect(dtPrompt).not.toContain('This resolved DT issue detail must not be current work.');
    expect(dtPrompt).toContain(
      `checkpoint=continue:g2-lifecycle-continuation:${cycle.review.id}`,
    );
    expect(dtPrompt).not.toContain(
      `checkpoint=interruption:g2-lifecycle-interruption:${cycle.review.id}`,
    );

    const assessment = [...contracts.assessments.values()]
      .find(value => value.runId === runId)!;
    const accepted = fixture.accepted({
      target: {
        kind: 'delivery',
        taskId: cycle.rework.id,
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
    const w3Fixture = await reviewCompletionFixture({
      artifactStore: true,
      claimDt: false,
      phaseReady: true,
      richContract: true,
      adoptRuntime: true,
    });
    await w3Fixture.service.claimTask(w3Fixture.dt.id, 'system');
    await w3Fixture.service.completeTask(
      w3Fixture.dt.id,
      w3Fixture.accepted(),
      'dt',
      { boundTaskId: w3Fixture.dt.id },
    );
    const w3 = await createPhaseTask(
      w3Fixture.service,
      w3Fixture.chainId,
      'w3',
      'W3 persisted resume issue',
      'W3_RESUME_ISSUE_BODY',
    );
    const w3Identity = await interruptAndContinue(
      w3Fixture.service,
      w3Fixture.chainId,
      w3.id,
    );
    const w3Capture = capturingAgents();
    await runner(w3Fixture.service, w3Capture, join(w3Fixture.eventDir, 'storage'))
      .runTask(w3.id, w3Identity);
    expect(w3Capture.captured).toHaveLength(1);
    const w3Prompt = w3Capture.captured[0]!;
    expect(w3Prompt).toContain(
      `role=w3; kernel=w; phase=w3; chainId=${w3Fixture.chainId}; taskId=${w3.id}; contractVersion=v2; scenario=续跑`,
    );
    expect(w3Prompt).toContain('no current issue details in this scenario');
    expect(w3Prompt).toContain(
      `checkpoint=continue:g2-lifecycle-continuation:${w3.id}`,
    );
    expect(w3Prompt).not.toContain(
      `checkpoint=interruption:g2-lifecycle-interruption:${w3.id}`,
    );
    expect(w3Prompt).not.toContain('publicationCheckpoint=verified:');
  });

  it('binds a production D revision chain to requested, rebound, pre-step activation boundary and activated checkpoints', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'g2-lifecycle-d-revision-')));
    temporaryDirs.push(root);
    const { repo, baselineSha } = createDeliveryRepo(root);
    const fixture = await reviewCompletionFixture({
      artifactStore: true,
      claimD: false,
      completeD: false,
      phaseReady: true,
      richContract: true,
      adoptRuntime: true,
      deliveryRepo: { repoDir: repo, baselineSha, branch: 'main' },
    });
    const { service, chainId, d, planRef, policyRef } = fixture;
    const planBody = fixture.planBody as PlanBody;
    const target = { kind: 'task' as const, chainId, taskId: d.id };
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    const anchor = await prepareDeliveryWorktree({
      chainId,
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
    const code = {
      ...fixture.codeState,
      worktreeDir: fixture.worktreeDir,
      headSha: 'a'.repeat(40),
    };
    const redRunId = await fixture.appendRedRun(d.id, d.sessionId, code);
    const newBody: PlanBody = {
      ...planBody,
      items: planBody.items.map(item => ({
        ...item,
        argv: item.method === 'automated'
          ? ['test', '--', 'tests/a.test.ts', '--narrow']
          : item.argv,
      })),
    };
    const revisionProposal = { version: 1 as const, planBody: newBody };
    const candidate: RevisionCandidateRecord = {
      id: 'g2-production-revision',
      ref: {
        id: 'g2-production-revision',
        revision: 1,
        digest: canonicalDigest(revisionProposal),
      },
      artifact: await fixture.artifacts.putJson({
        failureEvidence: 'the approved method cannot run unchanged',
        candidate: revisionProposal,
        impact: 'one verification command changes',
        reason: 'narrow the approved runner',
      }),
      requestingTaskId: d.id,
      policyRef,
      planRef,
      codeDigest: code.inputDigest,
    };
    const storedCandidate = await service.readRevisionCandidateContent(candidate);
    expect(storedCandidate).toEqual({
      failureEvidence: 'the approved method cannot run unchanged',
      candidate: { version: 1, planBody: newBody },
      impact: 'one verification command changes',
      reason: 'narrow the approved runner',
    });
    const storedEnvelope = storedCandidate as {
      candidate: { version: 1; planBody: PlanBody; policyBody?: PolicyBody };
    };
    const currentPolicy = fixture.service.snapshotSync().contracts!.policies.get(
      `${policyRef.id}:${policyRef.revision}`,
    )!;
    const currentPlan = fixture.service.snapshotSync().contracts!.plans.get(
      `${planRef.id}:${planRef.revision}`,
    )!;
    const resolvedCandidate = resolveRevisionCandidateProposal(
      storedEnvelope.candidate,
      currentPolicy,
      currentPlan,
      candidate.artifact.sha256,
    );
    expect(resolvedCandidate).toEqual({
      ok: true,
      value: expect.any(Object),
    });
    if (resolvedCandidate.ok) {
      expect(resolvedCandidate.value.candidateDigest).toBe(candidate.ref.digest);
    }
    await service.requestRevision({
      taskId: d.id,
      candidate,
      reason: 'G2 production D revision request',
    }, 'd');
    const requested = service.snapshotSync();
    const requestedPrompt = buildContext(
      { mode: 'remote', getEffective: () => ({}) } as never,
      requested.tasks.get(d.id)!,
      requested,
      true,
    );
    expect(requestedPrompt).toContain('scenario=续跑');
    expect(requestedPrompt).toContain('checkpoint=requested');
    expect(requestedPrompt).toContain(`recovery:revision:${candidate.id}`);
    expect(requestedPrompt).toContain('Continue from the persisted recovery checkpoint.');
    expect(requestedPrompt).not.toContain('checkpoint=unknown');

    const approval = {
      id: 'approval-g2-production-revision',
      requestId: 'approval-request-g2-production-revision',
      candidateDigest: candidate.ref.digest,
      context: {
        kind: 'amendment' as const,
        chainId,
        taskId: d.id,
        policyRef,
        planRef,
        codeDigest: candidate.codeDigest,
      },
      decision: 'approved' as const,
      source: 'userQuestions' as const,
      answeredAt: Date.now(),
    };
    const quiescence = activeRuntimeHost(identity.sessionId);
    bindRuntimeIdentity(quiescence.agent, identity);
    const prepared = await runtimeControlFor(service).prepareRevisionApproval(
      candidate.id,
      approval,
      quiescence.host,
    );
    if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`);
    const recoveryPorts = createContractRecoveryPorts({
      kanban: service,
      chainId,
      taskId: d.id,
      role: 'd',
      runtimeDispositionControl: prepared.control,
      activate: async request => {
        const activationTarget = {
          kind: 'task' as const,
          chainId: request.chainId,
          taskId: request.taskId,
        };
        const round = await service.openRuntimeRound(activationTarget);
        const activationIdentity = await service.reserveRuntimeAttempt(
          activationTarget,
          round.id,
        );
        await service.bindRuntimeDeliveryAnchor(activationIdentity, anchor);
        const boundary = await revisionActivationBoundary(service, repo, activationIdentity);
        const readyState = service.snapshotSync();
        expect(readyState.tasks.get(d.id)?.status).toBe('ready');
        expect(
          readyState.contracts!.recoveries.get(`revision:${candidate.id}`)?.step,
        ).toBe('ready');
        const readyBoundarySnapshot = buildContext(
          { mode: 'remote', getEffective: () => ({}) } as never,
          readyState.tasks.get(d.id)!,
          readyState,
          true,
        );
        expect(readyBoundarySnapshot).toContain('checkpoint=ready');
        expect(readyBoundarySnapshot).toContain(`recovery:revision:${candidate.id}`);
        expect(recoveryCheckpointSteps(readyState, `revision:${candidate.id}`)).toEqual([
          'requested', 'approved', 'rebound', 'ready',
        ]);
        await boundary.preStep(
          {
            agent: boundary.agent,
            turn: 1,
            step: 1,
            signal: new AbortController().signal,
            messages: [],
          },
          async () => ({ kind: 'enter', messages: [] }),
        );
        return { claimed: true };
      },
    });
    const recovery = createContractRecovery(recoveryPorts);
    const recoveryResult = await recovery.approveAndResume(candidate.id, approval);
    if (!recoveryResult.ok) {
      throw new Error(`${recoveryResult.code}: ${recoveryResult.nextAction}`);
    }
    expect(recoveryResult.value.step).toBe('activated');
    const rebound = service.snapshotSync();
    const reboundPrompt = buildContext(
      { mode: 'remote', getEffective: () => ({}) } as never,
      rebound.tasks.get(d.id)!,
      rebound,
      true,
    );
    expect(reboundPrompt).toContain('checkpoint=activated');
    expect(reboundPrompt).toContain(`recovery:revision:${candidate.id}`);
    const readyState = service.snapshotSync();
    expect(readyState.tasks.get(d.id)?.status).toBe('running');
    expect(
      readyState.contracts!.recoveries.get(`revision:${candidate.id}`)?.step,
    ).toBe('activated');
    const activationEvents = readyState.events.filter(event =>
      event.kind === 'contract/recovery-checkpoint'
      && event.payload['checkpoint'] !== null
      && typeof event.payload['checkpoint'] === 'object'
      && (event.payload['checkpoint'] as Record<string, unknown>)['requestId']
        === `revision:${candidate.id}`);
    expect(activationEvents.map(event =>
      (event.payload['checkpoint'] as Record<string, unknown>)['step'],
    )).toEqual(['requested', 'approved', 'rebound', 'ready', 'activated']);
    expect(recoveryCheckpointSteps(service.snapshotSync(), `revision:${candidate.id}`)).toEqual([
      'requested', 'approved', 'rebound', 'ready', 'activated',
    ]);
    const activated = service.snapshotSync();
    const activatedPrompt = buildContext(
      { mode: 'remote', getEffective: () => ({}) } as never,
      activated.tasks.get(d.id)!,
      activated,
      true,
    );
    const checkpoint = activated.contracts!.recoveries.get(`revision:${candidate.id}`)!;
    expect(checkpoint).toMatchObject({
      requestId: `revision:${candidate.id}`,
      taskId: d.id,
      step: 'activated',
      candidateRef: candidate.ref,
      errorRef: null,
    });
    expect(activatedPrompt).toContain('checkpoint=activated');
    expect(activatedPrompt).toContain(`recovery:revision:${candidate.id}`);
    const activePlanRef = service.snapshotSync().contracts!.active.get(chainId)!.planRef!;
    expect(activatedPrompt).toContain(
      `activePlan=${activePlanRef.id}@${activePlanRef.revision}:${activePlanRef.digest}`,
    );
    expect(activatedPrompt).not.toContain('checkpoint=requested');
    expect(activatedPrompt).not.toContain('checkpoint=rebound');
    expect(activatedPrompt).not.toContain('checkpoint=unknown');
    expect(activated.contracts!.runs.get(redRunId)?.taskId).toBe(d.id);
  });

  it('keeps a newer requested revision visible over an older activated checkpoint and ignores foreign candidates', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'g2-lifecycle-d-revision-selector-')));
    temporaryDirs.push(root);
    const { repo, baselineSha } = createDeliveryRepo(root);
    const fixture = await reviewCompletionFixture({
      artifactStore: true,
      claimD: false,
      completeD: false,
      phaseReady: true,
      richContract: true,
      adoptRuntime: true,
      deliveryRepo: { repoDir: repo, baselineSha, branch: 'main' },
    });
    const { service, chainId, d, planRef, policyRef } = fixture;
    const planBody = fixture.planBody as PlanBody;
    const target = { kind: 'task' as const, chainId, taskId: d.id };
    const initialRound = await service.openRuntimeRound(target);
    const initialIdentity = await service.reserveRuntimeAttempt(target, initialRound.id);
    const anchor = await prepareDeliveryWorktree({
      chainId,
      taskId: d.id,
      repoDir: repo,
      storageDir: join(root, 'delivery-storage'),
      baseSha: baselineSha,
      sourceTaskId: null,
    });
    await service.bindRuntimeDeliveryAnchor(initialIdentity, anchor);
    await service.activateRuntimeAttempt(initialIdentity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64),
      taskFactsDigest: 'b'.repeat(64),
      contractRefs: [],
    });
    const code = { ...fixture.codeState, worktreeDir: fixture.worktreeDir, headSha: 'a'.repeat(40) };
    await fixture.appendRedRun(d.id, d.sessionId, code);

    const oldProposal = { version: 1 as const, planBody: {
      ...planBody,
      items: planBody.items.map(item => ({
        ...item,
        argv: item.method === 'automated'
          ? ['test', '--', 'tests/a.test.ts', '--old']
          : item.argv,
      })),
    } };
    const oldCandidate: RevisionCandidateRecord = {
      id: 'g2-selector-old',
      ref: { id: 'g2-selector-old', revision: 1, digest: canonicalDigest(oldProposal) },
      artifact: await fixture.artifacts.putJson({
        failureEvidence: 'old method failed',
        candidate: oldProposal,
        impact: 'old runner changes',
        reason: 'activate the old revision first',
      }),
      requestingTaskId: d.id,
      policyRef,
      planRef,
      codeDigest: code.inputDigest,
    };
    await service.requestRevision({ taskId: d.id, candidate: oldCandidate, reason: 'old revision' }, 'd');
    const oldApproval = {
      id: 'approval-g2-selector-old',
      requestId: 'approval-request-g2-selector-old',
      candidateDigest: oldCandidate.ref.digest,
      context: {
        kind: 'amendment' as const,
        chainId,
        taskId: d.id,
        policyRef,
        planRef,
        codeDigest: code.inputDigest,
      },
      decision: 'approved' as const,
      source: 'userQuestions' as const,
      answeredAt: 20,
    };
    await activateG2Revision(service, chainId, oldCandidate, oldApproval, async () => {
      const round = await service.openRuntimeRound(target);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      await service.bindRuntimeDeliveryAnchor(identity, anchor);
      const boundary = await revisionActivationBoundary(service, repo, identity);
      await boundary.preStep(
        { agent: boundary.agent, turn: 1, step: 1, signal: new AbortController().signal, messages: [] },
        async () => ({ kind: 'enter', messages: [] }),
      );
    });
    expect(service.snapshotSync().contracts!.recoveries.get(`revision:${oldCandidate.id}`)?.step).toBe('activated');

    const activeRefs = service.snapshotSync().contracts!.active.get(chainId)!;
    const activePlanBody = service.snapshotSync().contracts!.plans.get(
      `${activeRefs.planRef!.id}:${activeRefs.planRef!.revision}`,
    )!.body;
    const newProposal = { version: 1 as const, planBody: {
      ...activePlanBody,
      items: activePlanBody.items.map(item => ({
        ...item,
        argv: item.method === 'automated'
          ? ['test', '--', 'tests/a.test.ts', '--new']
          : item.argv,
      })),
    } };
    const newCandidate: RevisionCandidateRecord = {
      id: 'g2-selector-new',
      ref: { id: 'g2-selector-new', revision: 1, digest: canonicalDigest(newProposal) },
      artifact: await fixture.artifacts.putJson({
        failureEvidence: 'new method failed',
        candidate: newProposal,
        impact: 'new runner changes',
        reason: 'request a newer revision after activation',
      }),
      requestingTaskId: d.id,
      policyRef: activeRefs.policyRef,
      planRef: activeRefs.planRef!,
      codeDigest: code.inputDigest,
    };
    await service.requestRevision({ taskId: d.id, candidate: newCandidate, reason: 'new revision' }, 'd');

    const foreignProposal = { version: 1 as const, planBody: {
      ...activePlanBody,
      items: activePlanBody.items.map(item => ({
        ...item,
        argv: item.method === 'automated'
          ? ['test', '--', 'tests/a.test.ts', '--foreign']
          : item.argv,
      })),
    } };
    const foreignCandidate: RevisionCandidateRecord = {
      id: 'g2-selector-foreign',
      ref: { id: 'g2-selector-foreign', revision: 1, digest: canonicalDigest(foreignProposal) },
      artifact: await fixture.artifacts.putJson({
        failureEvidence: 'foreign method failed',
        candidate: foreignProposal,
        impact: 'foreign runner changes',
        reason: 'a candidate from another task must not leak',
      }),
      requestingTaskId: d.id,
      policyRef: activeRefs.policyRef,
      planRef: activeRefs.planRef!,
      codeDigest: code.inputDigest,
    };
    await service.appendContractEvent({
      type: 'contract/revision-requested',
      chainId,
      taskId: d.id,
      candidate: foreignCandidate,
      oldRefs: { policyRef: activeRefs.policyRef, planRef: activeRefs.planRef! },
      codeDigest: code.inputDigest,
    }, d.id);

    const state = service.snapshotSync();
    const prompt = buildContext(
      { mode: 'remote', getEffective: () => ({}) } as never,
      state.tasks.get(d.id)!,
      state,
      true,
    );
    expect(prompt).toContain('checkpoint=requested');
    expect(prompt).toContain(`recovery:revision:${newCandidate.id}`);
    expect(prompt).not.toContain(`recovery:revision:${foreignCandidate.id}`);
    expect(prompt).not.toContain('checkpoint=activated');
    expect(prompt).not.toContain(`recovery:revision:${oldCandidate.id}`);
    expect(prompt).not.toContain(`recovery:revision:${foreignCandidate.id}`);
  });

  it('projects the current interruption over an older terminal revision checkpoint', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'g2-lifecycle-d-revision-interruption-')));
    temporaryDirs.push(root);
    const { repo, baselineSha } = createDeliveryRepo(root);
    const fixture = await reviewCompletionFixture({
      artifactStore: true,
      claimD: false,
      completeD: false,
      phaseReady: true,
      richContract: true,
      adoptRuntime: true,
      deliveryRepo: { repoDir: repo, baselineSha, branch: 'main' },
    });
    const { service, chainId, d, planRef, policyRef } = fixture;
    const planBody = fixture.planBody as PlanBody;
    const target = { kind: 'task' as const, chainId, taskId: d.id };
    const initialRound = await service.openRuntimeRound(target);
    const initialIdentity = await service.reserveRuntimeAttempt(target, initialRound.id);
    const anchor = await prepareDeliveryWorktree({
      chainId,
      taskId: d.id,
      repoDir: repo,
      storageDir: join(root, 'delivery-storage'),
      baseSha: baselineSha,
      sourceTaskId: null,
    });
    await service.bindRuntimeDeliveryAnchor(initialIdentity, anchor);
    await service.activateRuntimeAttempt(initialIdentity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64),
      taskFactsDigest: 'b'.repeat(64),
      contractRefs: [],
    });
    const code = { ...fixture.codeState, worktreeDir: fixture.worktreeDir, headSha: 'a'.repeat(40) };
    await fixture.appendRedRun(d.id, d.sessionId, code);

    const proposal = { version: 1 as const, planBody: {
      ...planBody,
      items: planBody.items.map(item => ({
        ...item,
        argv: item.method === 'automated'
          ? ['test', '--', 'tests/a.test.ts', '--terminal']
          : item.argv,
      })),
    } };
    const candidate: RevisionCandidateRecord = {
      id: 'g2-terminal-old',
      ref: { id: 'g2-terminal-old', revision: 1, digest: canonicalDigest(proposal) },
      artifact: await fixture.artifacts.putJson({
        failureEvidence: 'terminal method failed',
        candidate: proposal,
        impact: 'terminal runner changes',
        reason: 'leave a terminal checkpoint before a later interruption',
      }),
      requestingTaskId: d.id,
      policyRef,
      planRef,
      codeDigest: code.inputDigest,
    };
    await service.requestRevision({ taskId: d.id, candidate, reason: 'terminal revision' }, 'd');
    const approval = {
      id: 'approval-g2-terminal-old',
      requestId: 'approval-request-g2-terminal-old',
      candidateDigest: candidate.ref.digest,
      context: {
        kind: 'amendment' as const,
        chainId,
        taskId: d.id,
        policyRef,
        planRef,
        codeDigest: code.inputDigest,
      },
      decision: 'approved' as const,
      source: 'userQuestions' as const,
      answeredAt: 30,
    };
    let activatedIdentity: RuntimeIdentity | null = null;
    await activateG2Revision(service, chainId, candidate, approval, async () => {
      const round = await service.openRuntimeRound(target);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      await service.bindRuntimeDeliveryAnchor(identity, anchor);
      const boundary = await revisionActivationBoundary(service, repo, identity);
      await boundary.preStep(
        { agent: boundary.agent, turn: 1, step: 1, signal: new AbortController().signal, messages: [] },
        async () => ({ kind: 'enter', messages: [] }),
      );
      activatedIdentity = identity;
    });
    expect(service.snapshotSync().contracts!.recoveries.get(`revision:${candidate.id}`)?.step).toBe('activated');
    if (!activatedIdentity) throw new Error('revision activation did not expose its runtime identity');

    const interruptedState = service.snapshotSync();
    expect(interruptedState.runtime.attempts.get(runtimeAttemptKey(activatedIdentity))?.status).toBe('active');
    const interruptionId = 'g2-current-interruption-after-revision';
    await service.interruptRuntime(activatedIdentity, {
      id: interruptionId,
      identity: activatedIdentity,
      target,
      code: 'runtime-unavailable',
      category: 'runtime-assembly',
      source: 'host',
      confidence: 'verified',
      detail: 'current interruption must outrank an older terminal revision',
      evidenceRefs: [],
    });
    const state = service.snapshotSync();
    expect(state.runtime.currentByTarget.get(JSON.stringify(['task', chainId, d.id]))?.interruptionId).toBe(interruptionId);
    const prompt = buildContext(
      { mode: 'remote', getEffective: () => ({}) } as never,
      state.tasks.get(d.id)!,
      state,
      true,
    );
    expect(prompt).toContain(`checkpoint=interruption:${interruptionId}`);
    expect(prompt).toContain(`interruption:${interruptionId}`);
    const interruptionEvent = state.events.find(event =>
      event.kind === 'runtime/interrupted' && event.payload['id'] === interruptionId);
    expect(prompt).toContain(`event:${interruptionEvent?.seq}`);
    expect(prompt).not.toContain('checkpoint=activated');
    expect(prompt).not.toContain(`recovery:revision:${candidate.id}`);
  });

  it('publishes production-admitted W2 initial and rework cards with exact page and receipt facts', async () => {
    const initial = await productionFixture('initial');
    const initialW2 = initial.w2!;
    await initial.service.claimTask(initialW2.id, 'system');
    const initialSink = publicationWriter();
    const initialContent = '# W2 initial\n\nG2 initial publication.\n';
    const initialResult = await new ContractPublicationService({
      kanban: initial.service,
      artifacts: initial.artifacts,
      mode: 'remote',
    }).publishForTask(initialW2.id, initialContent, initialSink.writer);
    const initialState = initial.service.snapshotSync();
    const initialRecord = initialState.contracts!.publications.get(initialW2.id)!;
    expect(initialRecord).toMatchObject({
      phase: 'w2',
      pagePath: initialResult.pagePath,
      contentDigest: sha256Utf8(initialSink.pages.get(initialResult.pagePath)!),
    });
    const initialPrompt = buildContext(
      { mode: 'remote', getEffective: () => ({}) } as never,
      initialState.tasks.get(initialW2.id)!,
      initialState,
      false,
    );
    expect(initialPrompt).toContain(
      `role=w2; kernel=w; phase=w2; chainId=${initial.chainId}; taskId=${initialW2.id}; contractVersion=v2; scenario=首卡`,
    );
    expect(initialPrompt).toContain('- 当前任务 body（任务说明，非合同）：\nW2_INITIAL_EXACT_BODY');
    expect(initialPrompt).toContain(`pagePath=${initialRecord.pagePath}`);
    expect(initialPrompt).toContain(`publicationCheckpoint=verified:${initialRecord.contentDigest}`);
    expect(initialPrompt).not.toContain('publicationCheckpoint=missing');

    const rework = await productionFixture('rework');
    await completeReworkPlan(rework);
    const w2 = await createPhaseTask(
      rework.service,
      rework.chainId,
      'w2',
      'G2 W2 rework',
      'W2_REWORK_EXACT_BODY',
    );
    await rework.service.claimTask(w2.id, 'system');
    const reworkSink = publicationWriter();
    const reworkContent = '# W2 rework\n\nG2 rework publication.\n';
    const reworkResult = await new ContractPublicationService({
      kanban: rework.service,
      artifacts: rework.artifacts,
      mode: 'remote',
    }).publishForTask(w2.id, reworkContent, reworkSink.writer);
    const reworkState = rework.service.snapshotSync();
    const reworkRecord = reworkState.contracts!.publications.get(w2.id)!;
    expect(reworkRecord).toMatchObject({
      phase: 'w2',
      pagePath: reworkResult.pagePath,
      contentDigest: sha256Utf8(reworkSink.pages.get(reworkResult.pagePath)!),
    });
    const reworkPrompt = buildContext(
      { mode: 'remote', getEffective: () => ({}) } as never,
      reworkState.tasks.get(w2.id)!,
      reworkState,
      false,
    );
    expect(reworkPrompt).toContain(
      `role=w2; kernel=w; phase=w2; chainId=${rework.chainId}; taskId=${w2.id}; contractVersion=v2; scenario=返工`,
    );
    expect(reworkPrompt).toContain('- 当前任务 body（任务说明，非合同）：\nW2_REWORK_EXACT_BODY');
    expect(reworkPrompt).toContain('Plan omits the exact boundary');
    expect(reworkPrompt).toContain('resolved issue ref=target-a');
    expect(reworkPrompt).not.toContain('This old issue was already fixed.');
    expect(reworkPrompt).toContain('target-a approved behavior');
    expect(reworkPrompt).toContain(`revision:${rework.pt!.id}`);
    expect(reworkPrompt).toContain('Current review guidance is bound to this rework.');
    // F12: the W2 rework card reaches its review through the persisted rework
    // parent relation, so the guidance sourceRefs bind that review task.
    expectGuidanceBoundToReview(reworkPrompt, rework.pt!.id, 'active-revision');
    expect(reworkPrompt).toContain(`pagePath=${reworkRecord.pagePath}`);
    expect(reworkPrompt).toContain(`publicationCheckpoint=verified:${reworkRecord.contentDigest}`);
    expect(reworkPrompt).not.toContain(`pagePath=${initialRecord.pagePath}`);
    expect(reworkPrompt).not.toContain(`publicationCheckpoint=verified:${initialRecord.contentDigest}`);
  });
});
