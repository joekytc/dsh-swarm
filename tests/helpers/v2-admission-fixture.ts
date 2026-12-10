import {
  createV2AdmissionContext,
  decideV2Admission,
  type V2AdmissionMode,
  type V2AdmissionContext,
  type V2AcceptanceRequestBinding,
  v2AcceptanceRequestId,
  V2_ACCEPTANCE_TTL_MS,
} from '../../src/domain/execution-contract-version.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import type { EventStore } from '../../src/domain/event-store.js';
import { canonicalDigest, type ApprovalReceipt, type ContractArtifactStore, type PlanningPolicyReceipt, type PolicyBody, type Versioned } from '../../src/domain/execution-contract.js';
import type { Chain, Task } from '../../src/domain/types.js';
import type { ApprovedPolicy } from '../../src/domain/kanban-service.js';
import { MemoryExecutionArtifacts } from './contract-execution-fixture.js';

export function admissionContext(
  overrides: Partial<V2AdmissionContext> = {},
): V2AdmissionContext {
  const policyRef = overrides.acceptance?.policyRef ?? { id: 'policy', revision: 1, digest: 'a'.repeat(64) };
  const checklistIdentity = overrides.acceptance?.checklistIdentity ?? { ref: 'checklists/test.json', digest: 'd'.repeat(64) };
  return createV2AdmissionContext({
    mode: 'closed',
    ownerSessionId: 'owner',
    acceptance: null,
    readiness: null,
    expectedRepoDir: '/repo',
    expectedPolicyDigest: 'a'.repeat(64),
    expectedPolicyRefDigest: canonicalDigest(policyRef),
    expectedApprovalDigest: 'b'.repeat(64),
    expectedArtifactIdentity: 'c'.repeat(64),
    expectedChecklistIdentityDigest: overrides.acceptance ? canonicalDigest(checklistIdentity) : null,
    expectedAcceptanceRequestId: overrides.acceptance?.requestId ?? null,
    ...overrides,
  });
}

export function acceptanceAdmission(overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  const requestBinding: V2AcceptanceRequestBinding = {
    sessionId: 'owner',
    repoDir: '/repo',
    workspaceDir: '/repo',
    checklistIdentity: { ref: 'checklists/test.json', digest: 'd'.repeat(64) },
    requestText: 'confirm the controlled chain',
    policyRef: { id: 'policy', revision: 1, digest: 'a'.repeat(64) },
    policyDigest: 'a'.repeat(64),
    approvalDigest: 'b'.repeat(64),
    artifactIdentity: 'c'.repeat(64),
  };
  const bindingOverrides = { ...overrides };
  const requestIdOverride = bindingOverrides['requestId'];
  const receiptDigestOverride = bindingOverrides['receiptDigest'];
  const expiresAt = bindingOverrides['expiresAt'];
  delete bindingOverrides['requestId'];
  delete bindingOverrides['receiptDigest'];
  delete bindingOverrides['receiptRef'];
  delete bindingOverrides['expiresAt'];
  const request = { ...requestBinding, ...bindingOverrides } as V2AcceptanceRequestBinding;
  const receiptDigest = (receiptDigestOverride as string | undefined) ?? 'e'.repeat(64);
  return {
    ...request,
    requestId: (requestIdOverride as string | undefined) ?? v2AcceptanceRequestId(request),
    receiptDigest,
    receiptRef: {
      path: `objects/${receiptDigest}.json`, sha256: receiptDigest, mediaType: 'application/json', complete: true,
    },
    expiresAt: typeof expiresAt === 'number' ? expiresAt : now + 60_000,
  };
}

export function readinessAdmission(overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    policyDigest: 'a'.repeat(64),
    approvalDigest: 'b'.repeat(64),
    artifactIdentity: 'c'.repeat(64),
    currentArtifactDigest: 'c'.repeat(64),
    checkedAt: now,
    expiresAt: now + 60_000,
    complete: true,
    missingCapabilities: [] as string[],
    ...overrides,
  };
}

export function controlledAcceptanceContext(
  ownerSessionId = 'owner',
): V2AdmissionContext {
  const acceptance = acceptanceAdmission({ sessionId: ownerSessionId });
  return createV2AdmissionContext({
    mode: 'acceptance',
    ownerSessionId,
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
}

export function controlledReadinessContext(
  ownerSessionId = 'owner',
): V2AdmissionContext {
  return createV2AdmissionContext({
    mode: 'open',
    ownerSessionId,
    acceptance: null,
    readiness: readinessAdmission(),
    expectedRepoDir: '/repo',
    expectedPolicyDigest: 'a'.repeat(64),
    expectedPolicyRefDigest: canonicalDigest({ id: 'policy', revision: 1, digest: 'a'.repeat(64) }),
    expectedApprovalDigest: 'b'.repeat(64),
    expectedArtifactIdentity: 'c'.repeat(64),
    expectedChecklistIdentityDigest: null,
    expectedAcceptanceRequestId: null,
  });
}

export function approvedPolicyAdmission(
  policy: Versioned<PolicyBody>,
  approval: ApprovalReceipt | Extract<PlanningPolicyReceipt, { source: 'userMessage' }>,
  mode: 'acceptance' | 'open' = 'acceptance',
  approvalRef = `planning/${approval.id}.json`,
): { approvedPolicy: ApprovedPolicy; v2Admission: V2AdmissionContext } {
  if (approval.context.kind !== 'planning') throw new Error('a planning approval is required for a v2 chain fixture');
  const repoDir = policy.body.repo.repoDir;
  const approvalDigest = canonicalDigest(approval);
  const artifactIdentity = canonicalDigest({ approvalRef, policyRef: policy.ref });
  const now = Date.now();
  const approvedPolicy: ApprovedPolicy = approval.source === 'userMessage'
    ? { policy, approval, approvalRef, artifactIdentity, deltaDigest: 'd'.repeat(64) }
    : { policy, approval, approvalRef, artifactIdentity };
  const requestBinding: V2AcceptanceRequestBinding = {
    sessionId: approval.context.sessionId,
    repoDir,
    workspaceDir: repoDir,
    checklistIdentity: { ref: 'checklists/test.json', digest: canonicalDigest({ repoDir, policyRef: policy.ref }) },
    requestText: 'test controlled acceptance chain',
    policyRef: policy.ref,
    policyDigest: policy.ref.digest,
    approvalDigest,
    artifactIdentity,
  };
  const requestId = v2AcceptanceRequestId(requestBinding);
  const receipt = {
    version: 1 as const, kind: 'v2-chain-acceptance' as const, requestId, binding: requestBinding,
    decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: now,
  };
  const receiptArtifact = { version: 1 as const, kind: 'v2-chain-acceptance' as const, receipt };
  const receiptDigest = canonicalDigest(receiptArtifact);
  const v2Admission = createV2AdmissionContext({
    mode,
    ownerSessionId: approval.context.sessionId,
    acceptance: mode === 'acceptance'
      ? {
          ...requestBinding,
          requestId,
          receiptDigest,
          receiptRef: { path: `objects/${receiptDigest}.json`, sha256: receiptDigest, mediaType: 'application/json', complete: true },
          expiresAt: now + V2_ACCEPTANCE_TTL_MS,
        }
      : null,
    readiness: mode === 'open'
      ? {
          policyDigest: policy.ref.digest,
          approvalDigest,
          artifactIdentity,
          currentArtifactDigest: artifactIdentity,
          checkedAt: now,
          expiresAt: now + 60_000,
          complete: true,
          missingCapabilities: [],
        }
      : null,
    expectedRepoDir: repoDir,
    expectedPolicyDigest: policy.ref.digest,
    expectedPolicyRefDigest: canonicalDigest(policy.ref),
    expectedApprovalDigest: approvalDigest,
    expectedArtifactIdentity: artifactIdentity,
    expectedChecklistIdentityDigest: mode === 'acceptance' ? canonicalDigest(requestBinding.checklistIdentity) : null,
    expectedAcceptanceRequestId: mode === 'acceptance' ? requestId : null,
  });
  return { approvedPolicy, v2Admission };
}

/** Fixture for downstream gates; admission behavior itself is covered through the route. */
export async function persistFixtureAcceptanceDecision(
  service: KanbanService,
  context: V2AdmissionContext,
  artifacts: ContractArtifactStore,
): Promise<void> {
  const acceptance = context.acceptance;
  if (!acceptance) throw new Error('acceptance fixture required');
  const binding: V2AcceptanceRequestBinding = {
    sessionId: acceptance.sessionId,
    repoDir: acceptance.repoDir,
    workspaceDir: acceptance.workspaceDir,
    checklistIdentity: acceptance.checklistIdentity,
    requestText: acceptance.requestText,
    policyRef: acceptance.policyRef,
    policyDigest: acceptance.policyDigest,
    approvalDigest: acceptance.approvalDigest,
    artifactIdentity: acceptance.artifactIdentity,
  };
  const receipt = {
    version: 1 as const,
    kind: 'v2-chain-acceptance' as const,
    requestId: acceptance.requestId,
    binding,
    decision: 'approved' as const,
    source: 'userQuestions' as const,
    answeredAt: acceptance.expiresAt - V2_ACCEPTANCE_TTL_MS,
  };
  await service.registerV2AcceptanceRequest(acceptance.requestId, binding);
  await service.recordV2AcceptanceDecision(acceptance.requestId, receipt);
  await artifacts.putJson({
    version: 1, kind: 'v2-chain-acceptance', receipt,
  });
}

/** Downstream tests seed chain identity directly; admission behavior is tested through createChain. */
export async function seedControlledV2Chain(
  store: EventStore,
  input: {
    id: string;
    title: string;
    ownerSessionId: string;
    workspaceDir?: string | null;
    checklistContractVersion?: 1 | null;
  },
): Promise<Chain> {
  const at = Date.now();
  const chain: Chain = {
    id: input.id,
    title: input.title,
    status: 'planning',
    rootTaskId: null,
    specCardId: null,
    ownerSessionId: input.ownerSessionId,
    workspaceDir: input.workspaceDir ?? null,
    checklistContractVersion: input.checklistContractVersion === 1 ? 1 : null,
    executionContractVersion: 2,
    capabilities: null,
    createdAt: at,
  };
  await store.append({
    chainId: chain.id,
    taskId: null,
    kind: 'chain/created',
    payload: { ...chain },
    author: 'system',
    at,
  });
  return chain;
}

export function admittedV2Service(
  store: EventStore,
  mode: V2AdmissionMode = 'acceptance',
): KanbanService {
  let currentMode = mode;
  const service = new KanbanService(store, undefined, undefined, undefined, () => currentMode);
  return service;
}

let historicalV2TaskSequence = 0;

/**
 * Seed task state for downstream service tests. This does not issue a phase
 * admission or prove a production creation path; admission tests must use
 * issuePhaseCardAdmission/createPhaseTask.
 */
export async function seedV2TaskStateForDownstreamTest(
  service: KanbanService,
  input: Parameters<KanbanService['createTask']>[0],
  actor: 'v' | 'human' = 'v',
): Promise<Task> {
  const state = service.snapshotSync();
  const chain = state.chains.get(input.chainId);
  if (!chain || chain.executionContractVersion !== 2) {
    throw new Error('seedV2TaskStateForDownstreamTest requires a V2 chain fixture');
  }
  const id = `t_v2_history_${++historicalV2TaskSequence}`;
  if (state.tasks.has(id)) throw new Error('historical V2 fixture task id already exists: ' + id);
  const task: Task = {
    id,
    chainId: input.chainId,
    title: input.title,
    body: input.body ?? '',
    assignee: input.assignee,
    status: 'todo',
    mode: input.mode,
    priority: 1,
    parents: [...(input.parents ?? [])],
    children: [],
    createdBy: actor,
    attempts: 0,
    heartbeats: [],
    sessionId: 'kbn-' + id,
    reworkOfTaskId: null,
    resumeSessionId: null,
    reviewAttempt: 0,
    reviewStatus: 'not-required',
    capabilities: chain.capabilities,
  };
  const store = (service as unknown as { store: EventStore }).store;
  await store.append({
    chainId: input.chainId, taskId: id, kind: 'task/created',
    payload: task as unknown as Record<string, unknown>, author: actor, at: Date.now(),
  });
  await service.snapshot();
  return structuredClone(service.snapshotSync().tasks.get(id)!);
}

/**
 * Keep legacy fixtures on the public creation path, but represent V2 cards as
 * persisted historical facts unless the test is explicitly exercising stage
 * admission. Adopted V2 chains must use the production phase-card boundary.
 */
export async function createDownstreamFixtureTask(
  service: KanbanService,
  input: Parameters<KanbanService['createTask']>[0],
  actor: 'v' | 'human' = 'v',
): Promise<Task> {
  const chain = service.snapshotSync().chains.get(input.chainId);
  if (chain?.executionContractVersion === 2) return seedV2TaskStateForDownstreamTest(service, input, actor);
  return service.createTask(input, actor);
}

export { createV2AdmissionContext, decideV2Admission };

/**
 * Host stub for runtime continuations.
 *
 * A continuation stops the previous Host activity before it opens the next
 * round. Most fixtures have no live Agent; the stub provides the current DSH
 * job and descendant inventories and omits the unsupported terminal service.
 * A fixture that really ran an Agent passes its own host instead.
 */
export function quiescenceHostStub(): import('../../src/services/runtime-host-quiescence.js').RuntimeQuiescenceHost {
  return {
    agents: {
      get: () => undefined,
      list: () => [],
      isOwnedBy: () => false,
    },
    jobs: { list: () => [], kill: () => 'already-finished' as const, wait: async (id: string) => ({ id, status: 'completed' as const }) },
    subagents: { listDescendants: async () => [] },
  };
}
