import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import type {
  ArtifactRef,
  CodeState,
  ContractArtifactStore,
  ReviewResult,
} from '../../src/domain/execution-contract.js';
import { resolveReviewDeliveryContext } from '../../src/dispatcher/contract-view.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import type { RuntimePhase } from '../../src/domain/runtime-execution.js';
import type { CapabilitySnapshot } from '../../src/domain/capability.js';
import { contractFixture } from './contract-fixtures.js';
import { taskCreatedEvent, reviewTask } from './contract-review-flow-fixture.js';

export class MemoryReviewArtifacts implements ContractArtifactStore {
  readonly json = new Map<string, unknown>();
  putJsonCalls = 0;

  async putJson(value: unknown): Promise<ArtifactRef> {
    this.putJsonCalls++;
    const sha256 = canonicalDigest(value);
    const ref = { path: `objects/${sha256}.json`, sha256, mediaType: 'application/json', complete: true };
    this.json.set(ref.path, structuredClone(value));
    return ref;
  }

  async readJson(ref: ArtifactRef): Promise<unknown> {
    if (ref.complete !== true || ref.mediaType !== 'application/json') {
      throw new Error('Invalid JSON artifact reference');
    }
    const value = this.json.get(ref.path);
    if (value === undefined || canonicalDigest(value) !== ref.sha256) {
      throw new Error('Artifact unavailable or corrupt');
    }
    return structuredClone(value);
  }

  async putOutput(): Promise<ArtifactRef> {
    throw new Error('Unexpected output artifact');
  }
}

let runtimePhaseFixtureSequence = 0;

async function createRuntimePhaseFixtureTask(
  service: KanbanService,
  chainId: string,
  phase: RuntimePhase,
  title: string,
  body?: string,
): Promise<ReturnType<typeof reviewTask>> {
  const target = { kind: 'orchestration' as const, chainId, phase };
  const round = await service.openRuntimeRound(target);
  const identity = await service.reserveRuntimeAttempt(target, round.id);
  await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
    roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
  });
  const receipts = [...service.snapshotSync().runtime.phaseCards.values()]
    .filter(receipt => receipt.target.chainId === chainId && receipt.target.phase === phase);
  const phaseRevision = Math.max(0, ...receipts.map(receipt => receipt.phaseRevision)) + 1;
  const sequence = ++runtimePhaseFixtureSequence;
  const createRequestId = `review-fixture:${chainId}:${phase}:${sequence}`;
  const callId = `review-fixture-call:${sequence}`;
  const admission = await service.issuePhaseCardAdmission({
    chainId, phase, phaseRevision, createRequestId, callId,
  });
  const task = await service.createPhaseTask({
    admission, chainId, title, ...(body === undefined ? {} : { body }), createRequestId, callId,
  }, 'v');
  await service.settleRuntimeAttempt(identity, 'success');
  return task;
}

export interface ReviewCompletionFixture {
  chainId: string;
  eventDir: string;
  store: FileEventStore;
  d: ReturnType<typeof reviewTask>;
  dt: ReturnType<typeof reviewTask>;
  worktreeDir: string;
  codeDigest: string;
  policyRef: ReturnType<typeof contractFixture>['policy']['ref'];
  planRef: ReturnType<typeof contractFixture>['plan']['ref'];
  planBody: unknown;
  specCardId: string | null;
  service: KanbanService;
  artifacts: MemoryReviewArtifacts;
  codeState: CodeState;
  appendRedRun(taskId: string, sessionId: string, before: CodeState): Promise<string>;
  appendRun(input?: {
    id?: string;
    taskId?: string;
    sessionId?: string;
    digest?: string;
    afterDigest?: string;
    assessment?: 'satisfied' | 'stale';
    origin?: 'd-gate' | 'red-capture' | 'dt-recheck';
    before?: (value: CodeState) => CodeState;
    after?: (value: CodeState) => CodeState;
  }): Promise<void>;
  accepted(overrides?: Partial<ReviewResult>): {
    summary: string;
    completedAt: number;
    metadata: { review_evidence: ReviewResult; reviewMode: Record<string, unknown> };
  };
  dispose(): Promise<void>;
}

export async function reviewCompletionFixture(options: {
  completeD?: boolean;
  artifactStore?: boolean;
  /** Include approved specification and persisted P → W2 facts for service phase-admission tests. */
  phaseReady?: boolean;
  /** Build P/W2/D/DT cards through V2 phase admission for startup orchestration tests. */
  runtimePhaseReceipts?: boolean;
  /** Internal staged-fixture option: retain the admitted D and never create DT. */
  stopAtD?: boolean;
  /** Let production execution create all run evidence after the staged D admission. */
  deferRunEvidence?: boolean;
  /** Explicit controlled input files for a real execution fixture. */
  verificationFiles?: string[];
  /** Capability snapshot required by VOrchestrator for a V2 chain. */
  capabilities?: CapabilitySnapshot;
  /** Leave the DT card in `todo` so a runner can dispatch it as a first card. */
  claimDt?: boolean;
  /** Add one mandatory docs-only target for human acceptance gate tests. */
  humanAcceptance?: boolean;
  /** Include approved nonempty policy and plan fields for resume rendering tests. */
  richContract?: boolean;
  /** Leave the initial D card unclaimed so a runtime attempt can reserve it. */
  claimD?: boolean;
  /** Persist an exact initial D task body for prompt evidence. */
  dBody?: string;
  /** Persist an exact initial DT task body for prompt evidence. */
  dtBody?: string;
  /** Keep the initial D task in todo; runtime tests then open and reserve its first round explicitly. */
  deferRuntimeRound?: boolean;
  /** Adopt the V2 runtime without creating phase-admitted cards. */
  adoptRuntime?: boolean;
  /** Persist a completed spec card without creating phase-admitted cards. */
  approvedSpec?: boolean;
  /** Approved spec-card greenfield fact used by the D contract. */
  greenfield?: boolean;
  /** Bind the fixture policy and D delivery to a real repository and commit. */
  deliveryRepo?: {
    repoDir: string;
    baselineSha: string;
    branch: string;
    sourceCommitSha?: string;
    worktreeDir?: string;
  };
  /** Persist checklist-v1 on the chain and in the completed P handoff. */
  checklistContract?: {
    artifactsPath: string;
    tasksPath: string;
  };
  /**
   * Chain-level checklist contract version. Production /openspec chains always
   * carry 1; the legacy execution gate only treats a chain as legal V2 when
   * both contract versions match, so fixtures that exercise the gate must opt
   * in explicitly instead of relying on the historical null default.
   */
  checklistContractVersion?: 1;
  /** Real runner and argv used by a production execution fixture. */
  executionRunner?: { runner: string; argv: readonly string[] };
} = {}): Promise<ReviewCompletionFixture> {
  const base = contractFixture();
  const deliveryRepo = options.deliveryRepo;
  const codeCore = {
    repo: deliveryRepo
      ? {
        ...base.code.repo,
        repoDir: deliveryRepo.repoDir,
        baselineSha: deliveryRepo.baselineSha,
        targetBranch: deliveryRepo.branch,
      }
      : base.code.repo,
    worktreeDir: deliveryRepo?.worktreeDir ?? deliveryRepo?.repoDir ?? base.code.worktreeDir,
    branch: deliveryRepo?.branch ?? base.code.branch,
    inputs: [base.run.stdout] as const,
    inputCoverage: 'complete' as const,
  };
  const code: CodeState = {
    ...base.code,
    headSha: deliveryRepo?.sourceCommitSha ?? base.code.headSha,
    repo: codeCore.repo,
    worktreeDir: codeCore.worktreeDir,
    branch: codeCore.branch,
    inputs: codeCore.inputs,
    inputCoverage: codeCore.inputCoverage,
    inputDigest: canonicalDigest({
      repo: codeCore.repo,
      worktreeDir: codeCore.worktreeDir,
      branch: codeCore.branch,
      inputs: codeCore.inputs,
      inputCoverage: codeCore.inputCoverage,
    }),
  };
  const policyBody = {
    ...base.policy.body,
    ...(options.verificationFiles ? { exactFiles: options.verificationFiles } : {}),
    ...(deliveryRepo ? {
      repo: {
        ...base.policy.body.repo,
        repoDir: deliveryRepo.repoDir,
        baselineSha: deliveryRepo.baselineSha,
        targetBranch: deliveryRepo.branch,
      },
    } : {}),
    ...(options.richContract ? {
      runnerConstraints: ['runner=vitest; source=package.json#scripts.test; command=["npm","test"]'],
      runnerConstraintKinds: ['project-recommendation' as const],
      dependencyGrants: [{ name: 'approved-dependency', requestedRange: '^1.0.0', scope: 'project-dev' as const, installDir: '.' }],
      environmentEffects: ['Approved \"test\" setup\n```sh\necho test\n```'],
    } : {}),
    gaps: [{
      id: 'gap-approved',
      targetIds: ['gap-target'],
      reason: 'Temporary platform gap',
      alternatives: ['manual evidence'],
      remainingRisk: 'Manual review required',
      environment: ['unit'],
    }],
    targets: [
      ...base.policy.body.targets,
      { id: 'gap-target', text: 'Pending approved gap', mandatory: false },
      ...(options.humanAcceptance ? [{ id: 'human-target', text: 'The human workflow remains usable', mandatory: true }] : []),
    ],
    verificationRequirements: [
      ...base.policy.body.verificationRequirements,
      { targetId: 'gap-target', layer: 'unit', method: 'approved-gap' as const, gapId: 'gap-approved' },
      ...(options.humanAcceptance ? [{ targetId: 'human-target', layer: 'ui', method: 'docs-only' as const, gapId: null }] : []),
    ],
  };
  const policyRef = { ...base.policy.ref, digest: canonicalDigest(policyBody) };
  const policy = { ...base.policy, ref: policyRef, body: policyBody, sourceRefs: ['approval-a'] };
  const approval = {
    ...base.index.approvals.get('approval-a')!,
    id: 'approval-a',
    candidateDigest: policyRef.digest,
    ...(deliveryRepo ? {
      context: {
        kind: 'planning' as const,
        sessionId: 'owner',
        repoDir: deliveryRepo.repoDir,
      },
    } : {}),
  };
  const planBody = {
    ...base.plan.body,
    policyRef,
    ...(options.richContract ? {
      constraintEvidence: [{ constraintIndex: 0, sourceRefs: ['package.json#scripts.test'], explanation: 'Approved runner constraint' }],
      artifactRefs: [{ path: 'artifacts/plan.json', sha256: 'a'.repeat(64), mediaType: 'application/json', complete: true }],
      bootstrap: [{ argv: ['npm', 'install'], writes: ['package.json'] }],
      dependencies: [{ grant: policyBody.dependencyGrants[0]!, observedVersion: '1.2.3' }],
    } : {}),
    items: [
      // The approved policy's exactFiles must be selectable by the plan.
      // Real execution verifies exactly these files, so the plan item has to
      // name them; otherwise validatePlan rejects the fixture itself.
      ...base.plan.body.items.map(item => (options.verificationFiles
        ? {
          ...item,
          // The approved policy's exactFiles must be selectable by the plan,
          // and the run request must name exactly this selection.
          selection: { ...item.selection, values: [...options.verificationFiles] },
          // The real execution runs this runner verbatim. The default fixture
          // runner ("npm test -- <file>") is not resolvable inside the
          // isolated temp repo, so a real execution fixture declares the
          // concrete vitest entry point of the host Node installation.
          ...(options.executionRunner
            ? { runner: options.executionRunner.runner, argv: options.executionRunner.argv }
            : {}),
        }
        : item)),
      {
        ...base.item,
        id: 'item-gap',
        obligationIds: ['obligation-gap'],
        targetIds: ['gap-target'],
        method: 'approved-gap' as const,
        runner: null,
        argv: [],
        gapId: 'gap-approved',
      },
      ...(options.humanAcceptance ? [{
        ...base.item,
        id: 'item-human',
        obligationIds: ['obligation-human'],
        targetIds: ['human-target'],
        method: 'docs-only' as const,
        layer: 'ui',
        runner: null,
        argv: [],
        cwd: '.',
        sourceRefs: ['approval-a'],
        selection: { kind: 'files' as const, values: ['tests/manual-acceptance.test.ts'] },
        expectedAssertions: ['The human workflow remains usable'],
        evidenceRequirements: ['A candidate-bound human acceptance'],
        gapId: null,
      }] : []),
    ],
  };
  const planRef = { ...base.plan.ref, digest: canonicalDigest(planBody) };
  const plan = { ...base.plan, ref: planRef, body: planBody };
  const dir = mkdtempSync(join(tmpdir(), 'contract-review-completion-'));
  const artifacts = new MemoryReviewArtifacts();
  let p = options.phaseReady || options.checklistContract ? reviewTask({
    id: 't_review_completion_p', chainId: base.chainId, assignee: 'p', mode: 'openspec',
    parents: [], status: 'todo',
  }) : null;
  let w2 = p ? reviewTask({
    id: 't_review_completion_w2', chainId: base.chainId, assignee: 'w', mode: 'kb',
    parents: [p.id], status: 'todo',
  }) : null;
  let d = reviewTask({
    id: 't_review_completion_d',
    chainId: base.chainId,
    assignee: 'd',
    mode: 'execute',
    body: options.dBody ?? '',
    parents: w2 ? [w2.id] : [],
    status: 'todo',
  });
  let dt = reviewTask({
    id: 't_review_completion_dt',
    chainId: base.chainId,
    assignee: 'dt',
    mode: 'review-impl',
    body: options.dtBody ?? '',
    parents: d ? [d.id] : [],
    status: 'todo',
  });
  const store = new FileEventStore(dir);
  await store.append({
    chainId: base.chainId,
    taskId: null,
    kind: 'chain/created',
    author: 'human',
    at: 1,
    payload: {
      id: base.chainId,
      title: 'review completion',
      status: 'planning',
      rootTaskId: options.runtimePhaseReceipts ? null : p?.id ?? d.id,
      specCardId: null,
      ownerSessionId: 'owner',
      workspaceDir: base.tempDir,
      checklistContractVersion: options.checklistContractVersion
        ?? (options.checklistContract ? 1 : null),
      executionContractVersion: 2,
      capabilities: options.capabilities ?? null,
      createdAt: 1,
    },
  });
  if (options.adoptRuntime && !options.runtimePhaseReceipts) {
    await store.append({
      chainId: base.chainId, taskId: null, kind: 'runtime/adopted', author: 'system', at: 2,
      payload: {
        version: 1,
        policySnapshot: {
          ...DEFAULT_RUNTIME_POLICY,
          deliveryAnchorVersion: 1,
          blockedDispositionVersion: 1,
          blockedConditionVersion: 1,
        },
      },
    });
  }
  let runtimePhaseService: KanbanService | null = null;
  if (options.runtimePhaseReceipts && (options.phaseReady !== true || options.completeD === false && !options.stopAtD)) {
    throw new Error('runtime phase receipts require phaseReady and a completed D fixture');
  }
  if ((options.phaseReady || options.checklistContract) && p && w2
    || options.greenfield === true || options.approvedSpec === true) {
    const specService = new KanbanService(store);
    const spec = await specService.createSpecCard(base.chainId, {
      problem: 'Review the approved delivery', solution: 'Preserve the delivered behavior',
      user_stories: [], impl_decisions: [], testing: 'Verify approved requirements', out_of_scope: 'None',
    }, 'human', null, null, null, undefined, options.greenfield);
    // The approved repository is read only from the single file-prefetch
    // attachment of the approved SpecCard, so a real delivery fixture has to
    // attach exactly one before approval.
    if (deliveryRepo) {
      await specService.addSpecCardAttachment(spec.id, {
        name: 'repository', kind: 'file-prefetch', ref: deliveryRepo.repoDir,
      }, 'human');
    }
    await specService.approveSpecCard(spec.id, 'human');
  }
  if (options.adoptRuntime && !options.phaseReady && !options.greenfield && !options.approvedSpec) {
    await store.append({
      chainId: base.chainId,
      taskId: null,
      kind: 'chain/executing',
      payload: {},
      author: 'human',
      at: 3,
    });
  }
  if ((options.phaseReady || options.checklistContract) && p && w2) {
    if (options.runtimePhaseReceipts) {
      await store.append({
        chainId: base.chainId, taskId: null, kind: 'runtime/adopted', author: 'system', at: 2,
        payload: { version: 1, policySnapshot: DEFAULT_RUNTIME_POLICY },
      });
      runtimePhaseService = new KanbanService(
        new FileEventStore(dir), undefined, undefined,
        (task, state) => resolveReviewDeliveryContext(state, task, 'dt'),
      );
      if (options.artifactStore !== false) runtimePhaseService.setContractArtifactStore(artifacts);
      await runtimePhaseService.appendContractEvent({
        type: 'contract/policy-approved', chainId: base.chainId, policy, approval,
      }, null);
      p = await createRuntimePhaseFixtureTask(runtimePhaseService, base.chainId, 'p', 'Plan ready');
      await runtimePhaseService.claimTask(p.id, 'system');
      await store.append({ chainId: base.chainId, taskId: p.id, kind: 'task/completed', payload: {
        summary: 'Plan ready', metadata: {
          artifacts_path: options.checklistContract?.artifactsPath ?? '/ws/plan.md',
          pt_decision: { needed: false },
          ...(options.checklistContract ? {
            checklist_contract: {
              checklistContractVersion: 1 as const,
              artifactsPath: options.checklistContract.artifactsPath,
              tasksPath: options.checklistContract.tasksPath,
            },
          } : {}),
        }, completedAt: 4,
      }, author: 'p', at: 4 });
      await runtimePhaseService.snapshot();
    } else {
      await store.append(taskCreatedEvent(p, 2));
      await store.append({ chainId: base.chainId, taskId: p.id, kind: 'task/claimed', payload: {}, author: 'system', at: 3 });
      await store.append({ chainId: base.chainId, taskId: p.id, kind: 'task/completed', payload: {
        summary: 'Plan ready', metadata: {
          artifacts_path: options.checklistContract?.artifactsPath ?? '/ws/plan.md',
          pt_decision: { needed: false },
          ...(options.checklistContract ? {
            checklist_contract: {
              checklistContractVersion: 1 as const,
              artifactsPath: options.checklistContract.artifactsPath,
              tasksPath: options.checklistContract.tasksPath,
            },
          } : {}),
        }, completedAt: 4,
      }, author: 'p', at: 4 });
      await store.append(taskCreatedEvent(w2, 5));
      await store.append({ chainId: base.chainId, taskId: w2.id, kind: 'task/claimed', payload: {}, author: 'system', at: 6 });
      await store.append({ chainId: base.chainId, taskId: w2.id, kind: 'task/completed', payload: {
        summary: 'Plan published', metadata: { page_path: 'docs/plan.md' }, completedAt: 7,
      }, author: 'w', at: 7 });
    }
  }
  if (!options.runtimePhaseReceipts) {
    await store.append(taskCreatedEvent(d, 8));
    await store.append(taskCreatedEvent(dt, 9));
    if (options.claimD !== false && !options.deferRuntimeRound) {
      await store.append({ chainId: base.chainId, taskId: d!.id, kind: 'task/claimed', payload: {}, author: 'system', at: 10 });
    }
  }
  if (!runtimePhaseService) {
    await store.append({
      chainId: base.chainId,
      taskId: null,
      kind: 'contract/policy-approved',
      author: 'system',
      at: 11,
      payload: {
        chainId: base.chainId,
        policy,
        approval,
      },
    });
  }
  // The initial GREEN quality windows are derived by the production event
  // path when the plan is adopted on an adopted runtime chain. Appending the
  // raw event would skip that derivation, so the real service entry is used.
  const contractService = runtimePhaseService ?? new KanbanService(
    new FileEventStore(dir),
    undefined,
    undefined,
    (task, state) => resolveReviewDeliveryContext(state, task, 'dt'),
  );
  await contractService.appendContractEvent({
    type: 'contract/plan-proposed',
    chainId: base.chainId,
    plan,
    producerTaskId: p?.id ?? d!.id,
  }, p?.id ?? d!.id);
  await contractService.appendContractEvent({
    type: 'contract/plan-adopted',
    chainId: base.chainId,
    planRef,
    expectedPolicyRef: policyRef,
    expectedPlanRef: null,
    basisRefs: ['pt-not-needed'],
    budgetSnapshot: {
      'obligation-a': 5, 'obligation-gap': 5,
      ...(options.humanAcceptance ? { 'obligation-human': 5 } : {}),
    },
    obligationBindings: [
      {
        itemId: base.item.id,
        obligationIds: base.item.obligationIds,
        basisRefs: ['approved-obligation'],
      },
      {
        itemId: 'item-gap',
        obligationIds: ['obligation-gap'],
        basisRefs: ['approved-gap'],
      },
      ...(options.humanAcceptance ? [{
        itemId: 'item-human', obligationIds: ['obligation-human'], basisRefs: ['approved-human'],
      }] : []),
    ],
  }, null);
  if (runtimePhaseService) {
    await runtimePhaseService.snapshot();
    w2 = await createRuntimePhaseFixtureTask(runtimePhaseService, base.chainId, 'w2', 'Plan published');
    await runtimePhaseService.claimTask(w2.id, 'system');
    await store.append({ chainId: base.chainId, taskId: w2.id, kind: 'task/completed', payload: {
      summary: 'Plan published', metadata: { page_path: 'docs/plan.md', kb_url: 'https://example.test/docs/plan' }, completedAt: 7,
    }, author: 'w', at: 7 });
    await runtimePhaseService.snapshot();
    d = await createRuntimePhaseFixtureTask(runtimePhaseService, base.chainId, 'd', 'Implementation', options.dBody);
    if (options.claimD !== false) await runtimePhaseService.claimTask(d!.id, 'system');
  }
  let service = runtimePhaseService ?? new KanbanService(
    new FileEventStore(dir),
    undefined,
    undefined,
    (task, state) => resolveReviewDeliveryContext(state, task, 'dt'),
  );
  if (options.artifactStore !== false) service.setContractArtifactStore(artifacts);
  const active = service.snapshotSync().contracts!.active.get(base.chainId)!;
  const pendingRequest: Extract<
    import('../../src/domain/execution-contract.js').ContractEvent,
    { type: 'contract/run-requested' }
  >['request'] = {
    request: {
      requestId: 'request-review-completion',
      chainId: base.chainId,
      taskId: d.id,
      itemId: base.item.id,
      origin: 'd-gate' as const,
      expectedPolicyRef: active.policyRef,
      expectedPlanRef: active.planRef!,
      selectedFiles: base.item.selection.values,
    },
    argv: base.item.argv,
    cwd: code.worktreeDir,
    command: 'npm test',
    sourceArtifacts: [],
    selectedFiles: base.item.selection.values,
    environmentRef: base.run.stdout,
  };
  if (!options.deferRunEvidence) await service.appendContractEvent({
    type: 'contract/run-requested',
    chainId: base.chainId,
    request: pendingRequest,
    before: code,
    requestedAt: 1,
    effectiveTimeoutMs: 1000,
  }, d.id);
  let redCounter = 0;
  const appendRedRun: ReviewCompletionFixture['appendRedRun'] = async (taskId, sessionId, before) => {
    const redId = `run-review-red-${++redCounter}`;
    const requestId = `request-${redId}`;
    const requestedAt = Date.now() + redCounter;
    await service.appendContractEvent({
      type: 'contract/run-requested',
      chainId: base.chainId,
      request: {
        ...pendingRequest,
        request: { ...pendingRequest.request, requestId, taskId, origin: 'red-capture' },
        cwd: before.worktreeDir,
      },
      before,
      requestedAt,
      effectiveTimeoutMs: 1000,
    }, taskId);
    const redPending = service.snapshotSync().contracts!.pendingRuns.get(requestId)!;
    await service.appendContractEvent({
      type: 'contract/run-checkpoint', chainId: base.chainId,
      pending: { ...redPending, state: 'running' },
    }, taskId);
    await service.appendContractEvent({
      type: 'contract/run-recorded', chainId: base.chainId,
      run: {
        ...base.run,
        id: redId, requestId, chainId: base.chainId, taskId, sessionId,
        policyRef: active.policyRef, planRef: active.planRef!, origin: 'red-capture',
        startedAt: requestedAt,
        endedAt: requestedAt,
        cwd: before.worktreeDir, before, after: before,
        process: { ...base.run.process, exitCode: 1 },
      },
    }, taskId);
    await service.appendContractEvent({
      type: 'contract/run-assessed', chainId: base.chainId,
      assessment: {
        id: `assessment-${redId}`, runId: redId, category: 'expected-red',
        producer: 'system-adapter', failureObligationIds: [],
        authorTaskId: null, authorSessionId: sessionId, caseCount: 1,
        observedFiles: base.item.selection.values, evidenceRefs: [],
        explanation: 'The assertion failed before implementation.',
      },
    }, null);
    return redId;
  };
  const pending = service.snapshotSync().contracts!.pendingRuns.get('request-review-completion')!;
  if (!options.deferRunEvidence) await service.appendContractEvent({
    type: 'contract/run-checkpoint',
    chainId: base.chainId,
    pending: { ...pending, state: 'running' },
  }, d.id);
  let runCounter = 0;
  const appendRun: ReviewCompletionFixture['appendRun'] = async overrides => {
    runCounter++;
    const id = overrides?.id ?? `run-review-${runCounter}`;
    const runTaskId = overrides?.taskId ?? d.id;
    const runSessionId = overrides?.sessionId ?? base.run.sessionId;
    const requestId = `request-${id}`;
    const requestedAt = Date.now() + runCounter;
    const pendingBefore = { ...code, inputDigest: overrides?.digest ?? code.inputDigest };
    const before = overrides?.before?.(pendingBefore) ?? pendingBefore;
    await service.appendContractEvent({
      type: 'contract/run-requested',
      chainId: base.chainId,
      request: {
        ...pendingRequest,
        request: {
          ...pendingRequest.request,
          requestId,
          taskId: runTaskId,
          origin: overrides?.origin ?? pendingRequest.request.origin,
        },
        cwd: before.worktreeDir,
      },
      before,
      requestedAt,
      effectiveTimeoutMs: 1000,
    }, runTaskId);
    const runPending = service.snapshotSync().contracts!.pendingRuns.get(requestId)!;
    await service.appendContractEvent({
      type: 'contract/run-checkpoint',
      chainId: base.chainId,
      pending: { ...runPending, state: 'running' },
    }, runTaskId);
    const digest = overrides?.digest ?? code.inputDigest;
    const pendingAfter = {
      ...code,
      inputDigest: overrides?.afterDigest ?? digest,
    };
    const after = overrides?.after?.(pendingAfter) ?? pendingAfter;
    await service.appendContractEvent({
      type: 'contract/run-recorded',
      chainId: base.chainId,
      run: {
        ...base.run,
        id,
        requestId,
        chainId: base.chainId,
        taskId: runTaskId,
        sessionId: runSessionId,
        startedAt: requestedAt,
        endedAt: requestedAt,
        policyRef: active.policyRef,
        planRef: active.planRef!,
        origin: overrides?.origin ?? base.run.origin,
        argv: base.item.argv,
        cwd: before.worktreeDir,
        before,
        after,
        stdout: {
          ...base.run.stdout,
          path: `runs/${id}/stdout.log`,
          sha256: canonicalDigest('giant stdout must remain in artifact store'),
        },
        stderr: {
          ...base.run.stderr,
          path: `runs/${id}/stderr.log`,
          sha256: canonicalDigest(''),
        },
      },
    }, runTaskId);
    await service.appendContractEvent({
      type: 'contract/run-assessed',
      chainId: base.chainId,
      assessment: {
        id: `assessment-${id}`,
        runId: id,
        category: overrides?.assessment ?? 'satisfied',
        producer: 'system-adapter',
        failureObligationIds: [],
        authorTaskId: null,
        authorSessionId: runSessionId,
        caseCount: 1,
        observedFiles: [],
        evidenceRefs: [],
        explanation: 'The system adapter completed the run.',
      },
    }, null);
  };
  if (!options.deferRunEvidence) await appendRun();
  if (options.completeD !== false) {
    if (!options.adoptRuntime) {
      await store.append({
        chainId: base.chainId,
        taskId: d.id,
        kind: 'task/blocked',
        payload: { reason: 'fixture history' },
        author: 'system',
        at: 8,
      });
      await store.append({
        chainId: base.chainId,
        taskId: d.id,
        kind: 'task/unblocked',
        payload: { reason: 'fixture history' },
        author: 'human',
        at: 9,
      });
    }
    if (!options.adoptRuntime) {
      await store.append({
        chainId: base.chainId,
        taskId: d.id,
        kind: 'task/claimed',
        payload: {},
        author: 'system',
        at: 10,
      });
    }
    await store.append({
      chainId: base.chainId,
      taskId: d.id,
      kind: 'task/completed',
      author: 'system',
      at: 11,
      payload: {
        summary: 'completed delivery',
        metadata: {
          changed_files: ['tests/a.test.ts'],
          commit_hash: deliveryRepo?.sourceCommitSha ?? 'a'.repeat(40),
          branch: code.branch,
          worktree_dir: code.worktreeDir,
          tdd: { items: [] },
        },
        completedAt: 11,
      },
    });
    service = new KanbanService(
      new FileEventStore(dir),
      undefined,
      undefined,
      (task, state) => resolveReviewDeliveryContext(state, task, 'dt'),
    );
    if (options.artifactStore !== false) service.setContractArtifactStore(artifacts);
    if (options.runtimePhaseReceipts) {
      dt = await createRuntimePhaseFixtureTask(
        service,
        base.chainId,
        'dt',
        'Delivery review',
        options.dtBody,
      );
    }
  }
  if (options.claimDt !== false && !options.adoptRuntime) await service.claimTask(dt.id, 'system');

  return {
    chainId: base.chainId,
    eventDir: dir,
    store,
    d,
    dt,
    worktreeDir: code.worktreeDir,
    codeDigest: code.inputDigest,
    policyRef,
    planRef,
    planBody,
    specCardId: service.snapshotSync().chains.get(base.chainId)?.specCardId ?? null,
    service,
    artifacts,
    codeState: code,
    appendRedRun,
    appendRun,
    accepted(overrides = {}) {
      const review: ReviewResult = {
        target: {
          kind: 'delivery',
          taskId: d.id,
          policyRef,
          planRef,
          codeDigest: code.inputDigest,
        },
        verdict: 'pass',
        acceptance: 'accepted',
        evidenceRefs: ['run:run-review-1'],
        gaps: [],
        issues: [],
        ...overrides,
      };
      return {
        summary: 'DT review',
        completedAt: 12,
        metadata: {
          review_evidence: review,
          reviewMode: {
            actual: 'managed',
            engineStatus: 'completed',
            evidenceRefs: ['run:run-review-1'],
          },
        },
      };
    },
    async dispose() {
      await base.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Test admission prerequisite, not production user approval. Policy/plan,
 * upstream completion and run evidence remain controlled fixture facts.
 * D interruption/completion and downstream creation are left to the caller.
 * The placeholder DT from the legacy helper is deliberately not exposed.
 */
export async function admittedDCompletionFixture(
  options: Pick<NonNullable<Parameters<typeof reviewCompletionFixture>[0]>,
    'capabilities' | 'deliveryRepo' | 'dBody' | 'verificationFiles' | 'executionRunner'> = {},
): Promise<Omit<ReviewCompletionFixture, 'dt' | 'accepted'>> {
  const { dt: _dt, accepted: _accepted, ...fixture } = await reviewCompletionFixture({
    ...options, phaseReady: true, runtimePhaseReceipts: true,
    stopAtD: true, completeD: false, claimD: false, claimDt: false, deferRunEvidence: true,
  });
  return fixture;
}

/**
 * Build a v2 P delivery that carries a real plan and a matching six-category
 * risk declaration. The v2 P path validates the plan against the approved
 * policy and persists the proposal, so fixtures must deliver the actual content
 * instead of only the legacy artifacts_path/pt_decision keys.
 */
export function v2PDelivery(input: {
  artifactsPath: string;
  tasksPath?: string;
  planBody: unknown;
  policyRef: { id: string; revision: number; digest: string };
  planRef: { id: string; revision: number; digest: string };
  needed?: boolean;
}): Record<string, unknown> {
  const artifactsPath = input.artifactsPath;
  const tasksPath = input.tasksPath ?? join(artifactsPath, 'tasks.md');
  const riskKeys = [
    'security-data', 'shared-contract', 'state-concurrency',
    'runtime-impact', 'unit-coupling', 'verification',
  ] as const;
  const hit = input.needed === true;
  const risk = {
    policyRef: input.policyRef,
    planRef: input.planRef,
    items: riskKeys.map((key) => ({
      key,
      status: hit && key === 'shared-contract' ? 'hit' : 'clear',
      materialUnknown: false,
      basisRefs: [`fact-${key}`],
      reason: hit && key === 'shared-contract'
        ? 'shared contract change needs a plan review'
        : `${key} was checked against the approved scope`,
    })),
    lowRisk: {
      goalClear: true,
      localized: !hit,
      noSharedImpact: !hit,
      verificationSufficient: true,
      noImportantUnknown: true,
      reason: hit
        ? 'A shared contract change requires an explicit plan review.'
        : 'The approved goal and existing verification scope are sufficient.',
    },
  };
  return {
    artifacts_path: artifactsPath,
    pt_decision: {
      needed: hit,
      reason: hit
        ? 'shared-contract risk was hit'
        : 'All six risks are clear and low-risk conditions hold.',
    },
    checklist_contract: {
      checklistContractVersion: 1,
      artifactsPath,
      tasksPath,
    },
    execution_plan: input.planBody,
    pt_risk: risk,
  };
}
