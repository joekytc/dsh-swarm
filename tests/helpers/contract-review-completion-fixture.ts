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

export interface ReviewCompletionFixture {
  chainId: string;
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
  /** Leave the DT card in `todo` so a runner can dispatch it as a first card. */
  claimDt?: boolean;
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
    targets: [...base.policy.body.targets, { id: 'gap-target', text: 'Pending approved gap', mandatory: false }],
    verificationRequirements: [
      ...base.policy.body.verificationRequirements,
      { targetId: 'gap-target', layer: 'unit', method: 'approved-gap' as const, gapId: 'gap-approved' },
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
    ],
  };
  const planRef = { ...base.plan.ref, digest: canonicalDigest(planBody) };
  const plan = { ...base.plan, ref: planRef, body: planBody };
  const dir = mkdtempSync(join(tmpdir(), 'contract-review-completion-'));
  const artifacts = new MemoryReviewArtifacts();
  const d = reviewTask({
    id: 't_review_completion_d',
    chainId: base.chainId,
    assignee: 'd',
    mode: 'execute',
    parents: [],
    status: 'todo',
  });
  const dt = reviewTask({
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
      rootTaskId: d.id,
      specCardId: null,
      ownerSessionId: 'owner',
      workspaceDir: base.tempDir,
      checklistContractVersion: null,
      executionContractVersion: 2,
      capabilities: null,
      createdAt: 1,
    },
  });
  await store.append(taskCreatedEvent(d, 2));
  await store.append(taskCreatedEvent(dt, 3));
  await store.append({ chainId: base.chainId, taskId: d.id, kind: 'task/claimed', payload: {}, author: 'system', at: 4 });
  await store.append({
    chainId: base.chainId,
    taskId: null,
    kind: 'contract/policy-approved',
    author: 'system',
    at: 5,
    payload: {
      chainId: base.chainId,
      policy,
      approval,
    },
  });
  await store.append({
    chainId: base.chainId,
    taskId: d.id,
    kind: 'contract/plan-proposed',
    author: 'system',
    at: 6,
    payload: { chainId: base.chainId, plan, producerTaskId: d.id },
  });
  await store.append({
    chainId: base.chainId,
    taskId: null,
    kind: 'contract/plan-adopted',
    author: 'system',
    at: 7,
    payload: {
      chainId: base.chainId,
      planRef,
      expectedPolicyRef: policyRef,
      expectedPlanRef: null,
      basisRefs: ['pt-pass'],
      budgetSnapshot: { 'obligation-a': 5, 'obligation-gap': 5 },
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
      ],
    },
  });
  let service = new KanbanService(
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
  }
  if (options.claimDt !== false) await service.claimTask(dt.id, 'system');

  return {
    chainId: base.chainId,
    d,
    dt,
    worktreeDir: code.worktreeDir,
    codeDigest: code.inputDigest,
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
