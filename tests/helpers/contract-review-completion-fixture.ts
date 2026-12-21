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

  async verifyOutput(): Promise<boolean> { return true; }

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
    admission, chainId, title, createRequestId, callId,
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
  service: KanbanService;
  artifacts: MemoryReviewArtifacts;
  codeState: CodeState;
  appendRedRun(taskId: string, sessionId: string, before: CodeState): Promise<string>;
  appendRun(input?: {
    id?: string;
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
  /** Capability snapshot required by VOrchestrator for a V2 chain. */
  capabilities?: CapabilitySnapshot;
  /** Leave the DT card in `todo` so a runner can dispatch it as a first card. */
  claimDt?: boolean;
  reviewBlockRecovery?: boolean;
  /** Add one mandatory docs-only target for human acceptance gate tests. */
  humanAcceptance?: boolean;
} = {}): Promise<ReviewCompletionFixture> {
  const base = contractFixture();
  const codeCore = {
    repo: base.code.repo,
    worktreeDir: base.code.worktreeDir,
    branch: base.code.branch,
    inputs: [base.run.stdout] as const,
    inputCoverage: 'complete' as const,
  };
  const code: CodeState = {
    ...base.code,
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
  };
  const planBody = {
    ...base.plan.body,
    policyRef,
    items: [
      ...base.plan.body.items,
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
  let p = options.phaseReady ? reviewTask({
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
    parents: w2 ? [w2.id] : [],
    status: 'todo',
  });
  let dt = reviewTask({
    id: 't_review_completion_dt',
    chainId: base.chainId,
    assignee: 'dt',
    mode: 'review-impl',
    parents: [d.id],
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
      checklistContractVersion: null,
      executionContractVersion: 2,
      capabilities: options.capabilities ?? null,
      createdAt: 1,
    },
  });
  let runtimePhaseService: KanbanService | null = null;
  if (options.runtimePhaseReceipts && (options.phaseReady !== true || options.completeD === false)) {
    throw new Error('runtime phase receipts require phaseReady and a completed D fixture');
  }
  if (options.phaseReady && p && w2) {
    const specService = new KanbanService(store);
    const spec = await specService.createSpecCard(base.chainId, {
      problem: 'Review the approved delivery', solution: 'Preserve the delivered behavior',
      user_stories: [], impl_decisions: [], testing: 'Verify approved requirements', out_of_scope: 'None',
    }, 'human');
    await specService.approveSpecCard(spec.id, 'human');
    if (options.runtimePhaseReceipts) {
      await store.append({
        chainId: base.chainId, taskId: null, kind: 'runtime/adopted', author: 'system', at: 2,
        payload: { version: 1, policySnapshot: options.reviewBlockRecovery
          ? { ...DEFAULT_RUNTIME_POLICY, blockedDispositionVersion: 1, blockedConditionVersion: 1 }
          : DEFAULT_RUNTIME_POLICY },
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
        summary: 'Plan ready', metadata: { artifacts_path: '/ws/plan.md', pt_decision: { needed: false } }, completedAt: 4,
      }, author: 'p', at: 4 });
      await runtimePhaseService.snapshot();
    } else {
      await store.append(taskCreatedEvent(p, 2));
      await store.append({ chainId: base.chainId, taskId: p.id, kind: 'task/claimed', payload: {}, author: 'system', at: 3 });
      await store.append({ chainId: base.chainId, taskId: p.id, kind: 'task/completed', payload: {
        summary: 'Plan ready', metadata: { pt_decision: { needed: false } }, completedAt: 4,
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
    await store.append({ chainId: base.chainId, taskId: d.id, kind: 'task/claimed', payload: {}, author: 'system', at: 10 });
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
  await store.append({
    chainId: base.chainId,
    taskId: p?.id ?? d.id,
    kind: 'contract/plan-proposed',
    author: 'system',
    at: 12,
    payload: { chainId: base.chainId, plan, producerTaskId: p?.id ?? d.id },
  });
  await store.append({
    chainId: base.chainId,
    taskId: null,
    kind: 'contract/plan-adopted',
    author: 'system',
    at: 13,
    payload: {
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
    },
  });
  if (runtimePhaseService) {
    await runtimePhaseService.snapshot();
    w2 = await createRuntimePhaseFixtureTask(runtimePhaseService, base.chainId, 'w2', 'Plan published');
    await runtimePhaseService.claimTask(w2.id, 'system');
    await store.append({ chainId: base.chainId, taskId: w2.id, kind: 'task/completed', payload: {
      summary: 'Plan published', metadata: { page_path: 'docs/plan.md', kb_url: 'https://example.test/docs/plan' }, completedAt: 7,
    }, author: 'w', at: 7 });
    await runtimePhaseService.snapshot();
    d = await createRuntimePhaseFixtureTask(runtimePhaseService, base.chainId, 'd', 'Implementation');
    await runtimePhaseService.claimTask(d.id, 'system');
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
  await service.appendContractEvent({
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
    await service.appendContractEvent({
      type: 'contract/run-requested',
      chainId: base.chainId,
      request: {
        ...pendingRequest,
        request: { ...pendingRequest.request, requestId, taskId, origin: 'red-capture' },
        cwd: before.worktreeDir,
      },
      before,
      requestedAt: redCounter,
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
  await service.appendContractEvent({
    type: 'contract/run-checkpoint',
    chainId: base.chainId,
    pending: { ...pending, state: 'running' },
  }, d.id);
  let runCounter = 0;
  const appendRun: ReviewCompletionFixture['appendRun'] = async overrides => {
    runCounter++;
    const id = overrides?.id ?? `run-review-${runCounter}`;
    const requestId = `request-${id}`;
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
          origin: overrides?.origin ?? pendingRequest.request.origin,
        },
      },
      before,
      requestedAt: 1,
      effectiveTimeoutMs: 1000,
    }, d.id);
    const runPending = service.snapshotSync().contracts!.pendingRuns.get(requestId)!;
    await service.appendContractEvent({
      type: 'contract/run-checkpoint',
      chainId: base.chainId,
      pending: { ...runPending, state: 'running' },
    }, d.id);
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
        taskId: d.id,
        policyRef: active.policyRef,
        planRef: active.planRef!,
        origin: overrides?.origin ?? base.run.origin,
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
    }, d.id);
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
        authorSessionId: base.run.sessionId,
        caseCount: 1,
        observedFiles: [],
        evidenceRefs: [],
        explanation: 'The system adapter completed the run.',
      },
    }, null);
  };
  await appendRun();
  if (options.completeD !== false) {
    if (!options.reviewBlockRecovery) {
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
          commit_hash: 'a'.repeat(40),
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
      dt = await createRuntimePhaseFixtureTask(service, base.chainId, 'dt', 'Delivery review');
    }
  }
  // Domain fixtures exercise review logic; production input verification is tested separately.
  service.setReviewCompletionPreflight(async () => null);
  if (options.claimDt !== false) await service.claimTask(dt.id, 'system');

  return {
    chainId: base.chainId,
    eventDir: dir,
    store,
    d,
    dt,
    worktreeDir: code.worktreeDir,
    codeDigest: code.headSha!,
    policyRef,
    planRef,
    planBody,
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
          codeDigest: code.headSha!,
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
