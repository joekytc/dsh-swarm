/**
 * Production role-contract view fixtures.
 *
 * `dtViewFixture()` / `w3ViewFixture()` extract the D→DT done chain that
 * `tests/dispatcher/v2-role-prompt-dt-w3.test.ts` builds inline, so gate and
 * budget checks can resolve a real DT / W3 view without an agent runner.
 * `staticViewFixture()` builds the contract-fixture state used for the roles
 * whose prerequisites are already satisfiable (v / p / pt / d / w2).
 */
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { applyContractEvent, emptyContractIndex } from '../../src/domain/contract-projection.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import type { ContractIndex } from '../../src/domain/execution-contract.js';
import { emptyRuntimeIndex } from '../../src/domain/runtime-execution.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import type { RuntimeDeliveryAnchor } from '../../src/domain/runtime-execution.js';
import { applyTo } from '../../src/domain/projection.js';
import type { BoardState, KanbanEvent, Role, SpecCard, Task, TaskMode } from '../../src/domain/types.js';
import type { RoleContractRole, RoleContractView } from '../../src/domain/role-contract.js';
import type { KanbanService } from '../../src/domain/kanban-service.js';
import { resolveRoleContractView } from '../../src/dispatcher/contract-view.js';
import { buildV2VContext } from '../../src/dispatcher/v-orchestrator.js';
import { R20_PHASE_EXPECT } from '../../src/dispatcher/phase-model.js';
import { contractFixture } from './contract-fixtures.js';
import { reviewCompletionFixture, type ReviewCompletionFixture } from './contract-review-completion-fixture.js';

export interface RoleContractViewFixture {
  readonly role: RoleContractRole;
  readonly view: RoleContractView;
  readonly task: Task;
  readonly state: BoardState;
  readonly dAnchor?: { repoDir: string; worktreeDir: string; branch: string; baseSha: string };
  dispose(): Promise<void>;
}

/** Project a separate continued snapshot without changing the first-card fixture. */
export function recoveredTaskViewFixture(initial: RoleContractViewFixture): Pick<RoleContractViewFixture, 'view' | 'task' | 'state' | 'dAnchor'> {
  const { id: taskId, chainId } = initial.task;
  const target = { kind: 'task' as const, chainId, taskId };
  let state = initial.state;
  function append(kind: KanbanEvent['kind'], payload: KanbanEvent['payload'], eventTaskId: string | null = taskId): void {
    const seq = (state.events.at(-1)?.seq ?? 0) + 1;
    state = applyTo(state, { chainId, taskId: eventTaskId, kind, payload, author: 'system', seq, at: seq });
  }
  const policySnapshot = state.runtime.adoptedChains.get(chainId) ?? DEFAULT_RUNTIME_POLICY;
  if (!state.runtime.adoptedChains.has(chainId)) {
    append('runtime/adopted', { version: 1, policySnapshot }, null);
  }
  const prior = [...state.runtime.currentByTarget.values()].find(current =>
    current.target.kind === 'task' && current.target.chainId === chainId && current.target.taskId === taskId);
  const roundId = prior?.roundId ?? `initial:${taskId}`;
  if (!prior) {
    append('runtime/round-opened', { target, roundId, previousRoundId: null, cause: 'initial', controlRef: roundId, policySnapshot });
  }
  const interruptionId = `interruption:${taskId}`;
  const controlRef = `continue:${taskId}`;
  append('runtime/interrupted', {
    id: interruptionId, target, identity: null, code: 'host-interrupted', category: 'environment-unavailable',
    source: 'host', confidence: 'verified', detail: 'The host socket closed.', evidenceRefs: [],
  });
  append('runtime/continue-requested', {
    requestId: controlRef, target, expectedInterruptionId: interruptionId, controlRef, sourceKind: 'board',
    qualityScope: [], continuationNote: 'Recheck the same operation before continuing.',
  });
  append('runtime/round-opened', { target, roundId: controlRef, previousRoundId: roundId, cause: 'continue', controlRef, policySnapshot });
  append('task/claimed', {});
  const task = state.tasks.get(taskId)!;
  const view = resolved(resolveRoleContractView(state, task), initial.role);
  if (view.scenario !== 'resume' || !view.recovery?.runtimeInterruption) {
    throw new Error(`Projected continuation facts missing for ${initial.role}`);
  }
  return { state, task, view, ...(initial.dAnchor ? { dAnchor: initial.dAnchor } : {}) };
}

/** Measure V's separate chain-level builder without treating its full text as L3. */
export function orchestrationVFixture(initial: RoleContractViewFixture): { first: string; blockedReview: string } {
  const { chainId } = initial.view;
  let state = initial.state;
  const spec: SpecCard = {
    id: 'sc_prompt_budget', chainId, status: 'draft', attachments: [],
    sections: { problem: 'Preserve behavior', solution: 'Plan the changes', user_stories: [], impl_decisions: [], testing: 'Verify behavior', out_of_scope: 'Unrelated changes' },
    targetBranch: null, rawDialogueRef: null, approvedAt: null, approvedBy: null,
  };
  function append(kind: KanbanEvent['kind'], payload: KanbanEvent['payload'], author: KanbanEvent['author'], taskId: string | null = null): void {
    const seq = (state.events.at(-1)?.seq ?? 0) + 1;
    state = applyTo(state, { chainId, taskId, kind, payload, author, seq, at: seq });
  }
  append('spec-card/created', { ...spec }, 'human');
  append('spec-card/approved', { id: spec.id }, 'human');
  const base = {
    chainId, phase: 'p' as const, expect: R20_PHASE_EXPECT.p!, parents: [], ptReason: '', ptSuggestions: [],
    // The P-phase builder does not read the configuration provider.
    configProvider: { getEffective: () => ({}) } as Parameters<typeof buildV2VContext>[0]['configProvider'],
  };
  const orch = { chainId, phase: base.phase, sessionId: null, waitingOn: null };
  const first = buildV2VContext({ ...base, state, specCard: state.specCards.get(spec.id)!, orch });
  const p = state.tasks.get('t_contract_p')!;
  append('task/blocked', { reason: 'The planning input is unavailable.' }, 'system', p.id);
  const blockedReview = buildV2VContext({
    ...base, state, specCard: state.specCards.get(spec.id)!, orch,
    blockedTasks: [state.tasks.get(p.id)!],
  });
  return { first, blockedReview };
}

function resolved(view: ReturnType<typeof resolveRoleContractView>, role: RoleContractRole): RoleContractView {
  if (!view.ok) throw new Error('role contract view unavailable for ' + role + ': ' + view.code);
  return view.view;
}

/** Seed a V2 task fact through the service event stream (same contract as the inline test helper). */
async function seedV2Task(
  service: KanbanService,
  input: {
    chainId: string; title: string; assignee: Role; mode: TaskMode;
    parents?: string[]; body?: string; status?: Task['status'];
  },
): Promise<Task> {
  const chain = service.snapshotSync().chains.get(input.chainId);
  if (!chain || chain.executionContractVersion !== 2) throw new Error('fixture requires a V2 chain');
  const taskId = 'fixture-' + Math.random().toString(36).slice(2, 10) + '-' + Math.random().toString(36).slice(2, 10);
  const task: Task = {
    id: taskId, chainId: input.chainId, title: input.title, body: input.body ?? '',
    assignee: input.assignee, status: input.status ?? 'todo', mode: input.mode, priority: 1,
    parents: input.parents ?? [], children: [], createdBy: 'v', attempts: 0, heartbeats: [],
    sessionId: 'kbn-' + taskId, reworkOfTaskId: null, resumeSessionId: null,
    reviewAttempt: 0, reviewStatus: 'not-required', capabilities: chain.capabilities ?? null,
  };
  const emit = (service as unknown as { emit(event: Omit<KanbanEvent, 'seq'>): Promise<KanbanEvent> })
    .emit.bind(service);
  await emit({
    chainId: task.chainId, taskId: task.id, kind: 'task/created',
    payload: { ...task }, author: 'v', at: Date.now(),
  });
  if (chain.rootTaskId === null) {
    await emit({
      chainId: input.chainId, taskId: task.id, kind: 'chain/root-task-set',
      payload: { rootTaskId: task.id }, author: 'v', at: Date.now(),
    });
  }
  return task;
}

/**
 * DT first-card prerequisites: one done D parent whose handoff commit is bound
 * to persisted run evidence, exactly as `v2-role-prompt-dt-w3.test.ts:872` builds it.
 */
export async function dtViewFixture(): Promise<RoleContractViewFixture> {
  const fixture: ReviewCompletionFixture = await reviewCompletionFixture({
    claimDt: false, phaseReady: true, runtimePhaseReceipts: true,
  });
  try {
    const state = fixture.service.snapshotSync();
    const task = state.tasks.get(fixture.dt.id)!;
    return {
      role: 'dt',
      view: resolved(resolveRoleContractView(state, task), 'dt'),
      task,
      state,
      dispose: () => fixture.dispose(),
    };
  } catch (error) {
    await fixture.dispose();
    throw error;
  }
}

/**
 * W3 final-delivery prerequisites: exactly one done D parent plus one accepted
 * delivery review whose reviewer is a done DT, as `v2-role-prompt-dt-w3.test.ts:1186` builds it.
 */
export async function w3ViewFixture(): Promise<RoleContractViewFixture> {
  const fixture: ReviewCompletionFixture = await reviewCompletionFixture({
    phaseReady: true, runtimePhaseReceipts: true,
  });
  try {
    await fixture.service.completeTask(fixture.dt.id, fixture.accepted(), 'dt', { boundTaskId: fixture.dt.id });
    const w3 = await seedV2Task(fixture.service, {
      chainId: fixture.chainId, title: 'W3 publish', assignee: 'w', mode: 'kb', parents: [fixture.d.id],
    });
    const state = fixture.service.snapshotSync();
    const task = state.tasks.get(w3.id)!;
    return {
      role: 'w3' as RoleContractRole,
      view: resolved(resolveRoleContractView(state, task), 'w3'),
      task,
      state,
      dispose: () => fixture.dispose(),
    };
  } catch (error) {
    await fixture.dispose();
    throw error;
  }
}

/**
 * Storage state per rendered role. `Role` has no `w2` / `w3`: those are render
 * derivations of a `w` card (`roleForTask` + phase), so the fixture stores a
 * plain `w` card and lets the production resolver decide.
 */
const STATIC_ROLE_TASKS: Readonly<Record<'v' | 'p' | 'pt' | 'd' | 'w2', { assignee: Role; mode: TaskMode }>> = {
  v: { assignee: 'v', mode: 'file' },
  p: { assignee: 'p', mode: 'openspec' },
  pt: { assignee: 'pt', mode: 'review-plan' },
  d: { assignee: 'd', mode: 'execute' },
  w2: { assignee: 'w', mode: 'kb' },
};

export function bindProductionDAnchor(state: BoardState, task: Task): { state: BoardState; task: Task; anchor: RuntimeDeliveryAnchor } {
  const active = state.contracts?.active.get(task.chainId);
  const policy = active && state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`);
  const repoDir = policy?.body.repo.repoDir;
  if (!repoDir || !policy || !policy.body.repo.baselineSha) {
    throw new Error('D anchor fixture requires the approved repository baseline');
  }
  const taskTarget = { kind: 'task' as const, chainId: task.chainId, taskId: task.id };
  let projected = { ...state, tasks: new Map(state.tasks).set(task.id, { ...task, status: 'todo' as const }) };
  let seq = projected.events.at(-1)?.seq ?? 0;
  const append = (kind: KanbanEvent['kind'], payload: KanbanEvent['payload'], taskId: string | null = task.id): void => {
    seq += 1;
    projected = applyTo(projected, {
      chainId: task.chainId, taskId, kind, payload, author: 'system', seq, at: seq,
    });
  };
  const policySnapshot = { ...DEFAULT_RUNTIME_POLICY, deliveryAnchorVersion: 1 as const };
  append('runtime/adopted', { version: 1, policySnapshot }, null);
  const roundId = `initial:${task.id}`;
  append('runtime/round-opened', {
    target: taskTarget, roundId, previousRoundId: null, cause: 'initial', controlRef: roundId, policySnapshot,
  });
  const identity = {
    target: taskTarget, roundId, attemptId: `attempt:${task.id}`, sessionId: task.sessionId,
  };
  append('runtime/attempt-reserved', { identity, ordinal: 1, launchRequestId: `launch:${task.id}` });
  const anchor: RuntimeDeliveryAnchor = {
    identity,
    chainId: task.chainId,
    taskId: task.id,
    repoDir,
    commonGitDir: join(repoDir, '.git'),
    worktreeDir: join(dirname(repoDir), 'worktrees', task.id),
    branch: 'feat/prompt-budget/role-d-execution',
    baseSha: policy.body.repo.baselineSha,
    sourceTaskId: null,
    initialStatusSha256: createHash('sha256').update(' M src/dispatcher/task-context.ts\n M tests/dispatcher/task-context.test.ts\n').digest('hex'),
    initialFiles: [
      { path: 'src/dispatcher/task-context.ts', status: ' M', sha256: createHash('sha256').update('production D anchor fixture').digest('hex') },
      { path: 'tests/dispatcher/task-context.test.ts', status: ' M', sha256: createHash('sha256').update('runtime-bound fixture').digest('hex') },
    ],
    executionMode: 'in-repo-worktree',
  };
  append('runtime/delivery-anchor-bound', { ...anchor });
  append('task/claimed', {});
  const boundTask = projected.tasks.get(task.id)!;
  if (!projected.runtime.deliveryAnchors.has(task.id)) throw new Error('D anchor fixture event did not project');
  return { state: projected, task: boundTask, anchor };
}

/**
 * Approved policy + proposed + adopted plan for one chain, so v / p / pt / d / w2
 * resolve against a real ContractIndex (PT needs a plan proposal produced by its P parent).
 */
export function staticViewFixture(role: 'v' | 'p' | 'pt' | 'd' | 'w2'): RoleContractViewFixture {
  const fixture = contractFixture();
  const pTaskId = 't_contract_p';
  const baselineSha = 'a'.repeat(40);
  const policyBody = { ...fixture.policy.body, repo: { ...fixture.policy.body.repo, baselineSha } };
  const policy = { ...fixture.policy, body: policyBody, ref: { ...fixture.policy.ref, digest: canonicalDigest(policyBody) } };
  const approval = {
    ...fixture.index.approvals.get('approval-a')!,
    candidateDigest: policy.ref.digest,
    context: { ...fixture.index.approvals.get('approval-a')!.context, repoDir: policyBody.repo.repoDir },
  };
  const planBody = { ...fixture.plan.body, policyRef: policy.ref };
  const plan = { ...fixture.plan, body: planBody, ref: { ...fixture.plan.ref, digest: canonicalDigest(planBody) } };
  let index = applyContractEvent(emptyContractIndex(), {
    type: 'contract/policy-approved',
    chainId: fixture.chainId,
    policy,
    approval,
  } as Parameters<typeof applyContractEvent>[1]);
  index = applyContractEvent(index, {
    type: 'contract/plan-proposed',
    chainId: fixture.chainId,
    plan,
    producerTaskId: pTaskId,
  } as Parameters<typeof applyContractEvent>[1]);
  index = applyContractEvent(index, {
    type: 'contract/plan-adopted',
    chainId: fixture.chainId,
    planRef: plan.ref,
    expectedPolicyRef: policy.ref,
    expectedPlanRef: null,
    basisRefs: ['pt-pass'],
    budgetSnapshot: { 'obligation-a': 5 },
    obligationBindings: [{
      itemId: fixture.item.id,
      obligationIds: fixture.item.obligationIds,
      basisRefs: ['approved-obligation'],
    }],
  } as Parameters<typeof applyContractEvent>[1]);
  const contracts: ContractIndex = index;
  const mk = (id: string, assignee: Role, mode: TaskMode, parents: string[] = []): Task => ({
    id, chainId: fixture.chainId, title: 'T', body: 'B', assignee, mode,
    status: role === 'd' ? 'todo' : 'running', priority: 1, parents, children: [], createdBy: 'v', attempts: 0, heartbeats: [],
    sessionId: 'k' + id, reworkOfTaskId: null, resumeSessionId: null, reviewAttempt: 0,
    reviewStatus: 'not-required', capabilities: null,
  });
  const shape = STATIC_ROLE_TASKS[role];
  const task = mk('t_' + role, shape.assignee, shape.mode, role === 'pt' ? [pTaskId] : []);
  const state: BoardState = {
    chains: new Map([[fixture.chainId, {
      id: fixture.chainId, title: 'contract', status: 'executing', rootTaskId: null, specCardId: null,
      ownerSessionId: 'owner', workspaceDir: mkdtempSync(join(tmpdir(), 'role-contract-view-')),
      checklistContractVersion: 1, executionContractVersion: 2, capabilities: null, createdAt: 1,
    }]]),
    tasks: new Map([[task.id, task], [pTaskId, mk(pTaskId, 'p', 'openspec')]]),
    specCards: new Map(),
    handoffs: new Map(),
    auditWarnings: new Map(),
    runtime: emptyRuntimeIndex(),
    events: [{ seq: 1, chainId: fixture.chainId, taskId: pTaskId, kind: 'task/created', payload: {}, author: 'v', at: 1 }],
    contracts,
  };
  const bound = role === 'd' ? bindProductionDAnchor(state, task) : undefined;
  const fixtureState = bound?.state ?? state;
  const fixtureTask = bound?.task ?? task;
  return {
    role,
    view: resolved(resolveRoleContractView(fixtureState, fixtureTask), role),
    task: fixtureTask,
    state: fixtureState,
    ...(bound ? { dAnchor: {
      repoDir: bound.anchor.repoDir, worktreeDir: bound.anchor.worktreeDir,
      branch: bound.anchor.branch, baseSha: bound.anchor.baseSha,
    } } : {}),
    dispose: () => fixture.dispose(),
  };
}
