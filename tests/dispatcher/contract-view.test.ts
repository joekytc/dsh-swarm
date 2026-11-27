import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyContractEvent, emptyContractIndex } from '../../src/domain/contract-projection.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import type { ContractIndex, PlanBody, PolicyBody } from '../../src/domain/execution-contract.js';
import type { BoardState, Task } from '../../src/domain/types.js';
import { emptyRuntimeIndex } from '../../src/domain/runtime-execution.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import { resolveReviewDeliveryContext, resolveRoleContractView } from '../../src/dispatcher/contract-view.js';
import { renderRoleContract } from '../../src/dispatcher/contract-context.js';
import { parseContractBody, renderContractBody } from '../../src/dispatcher/contract-body-render.js';
import { buildContext } from '../../src/dispatcher/task-context.js';
import { checklistStageOf as lifecycleChecklistStage, evaluateChecklistLifecycle } from '../../src/services/checklist-lifecycle.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { resolveContract } from '../../src/domain/contract-policy.js';
import { project } from '../../src/domain/projection.js';
import { reviewTask, taskCreatedEvent, contractReviewEvent, reviewFailureFacts } from '../helpers/contract-review-flow-fixture.js';
import { validateV2RoleDelivery } from '../../src/domain/role-contract.js';
import { validateReviewEvidence } from '../../src/domain/review-evidence.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { MemoryReviewArtifacts } from '../helpers/contract-review-completion-fixture.js';
import { buildContractTools } from '../../src/tools/contract-tools.js';

function adoptedIndex(policyOverrides?: Partial<PolicyBody>): { chainId: string; index: ContractIndex; pTaskId: string } {
  const fixture = contractFixture();
  const pTaskId = 't_contract_p';
  const policyBody = policyOverrides ? { ...fixture.policy.body, ...policyOverrides } : fixture.policy.body;
  const policyRef = policyOverrides
    ? { ...fixture.policy.ref, digest: canonicalDigest(policyBody) }
    : fixture.policy.ref;
  const policy = policyOverrides ? { ...fixture.policy, ref: policyRef, body: policyBody } : fixture.policy;
  const planBody = policyOverrides ? {
    ...fixture.plan.body,
    policyRef,
    constraintEvidence: policyBody.runnerConstraints.map((_, constraintIndex) => ({
      constraintIndex, sourceRefs: ['package.json'], explanation: 'Source-backed project test policy.',
    })),
  } : fixture.plan.body;
  const planRef = policyOverrides ? { ...fixture.plan.ref, digest: canonicalDigest(planBody) } : fixture.plan.ref;
  const plan = policyOverrides ? { ...fixture.plan, ref: planRef, body: planBody } : fixture.plan;
  const approval = { ...fixture.index.approvals.get('approval-a')!, candidateDigest: policyRef.digest };
  let index = applyContractEvent(emptyContractIndex(), {
    type: 'contract/policy-approved',
    chainId: fixture.chainId,
    policy,
    approval,
  });
  index = applyContractEvent(index, {
    type: 'contract/plan-proposed',
    chainId: fixture.chainId,
    plan,
    producerTaskId: pTaskId,
  });
  index = applyContractEvent(index, {
    type: 'contract/plan-adopted',
    chainId: fixture.chainId,
    planRef,
    expectedPolicyRef: policyRef,
    expectedPlanRef: null,
    basisRefs: ['pt-pass'],
    budgetSnapshot: { 'obligation-a': 5 },
    obligationBindings: [{
      itemId: fixture.item.id,
      obligationIds: fixture.item.obligationIds,
      basisRefs: ['approved-obligation'],
    }],
  });
  return { chainId: fixture.chainId, index, pTaskId };
}

function task(id: string, chainId: string, assignee: Task['assignee'], mode: Task['mode'], parents: string[] = []): Task {
  return {
    id, chainId, title: id, body: '', assignee, mode,
    status: 'running', priority: 1, parents, children: [],
    createdBy: 'v', attempts: 0, heartbeats: [],
    sessionId: `kbn-${id}`, reworkOfTaskId: null,
    resumeSessionId: null, reviewAttempt: 0,
    reviewStatus: 'not-required', capabilities: null,
  };
}

function stateWith(index: ContractIndex, tasks: Task[], pTaskId: string): BoardState {
  const openTask = tasks[0]!;
  return {
    chains: new Map([[
      openTask.chainId,
      {
        id: openTask.chainId,
        title: 'contract',
        status: 'executing',
        rootTaskId: null,
        specCardId: null,
        ownerSessionId: 'owner',
        workspaceDir: mkdtempSync(join(tmpdir(), 'contract-view-state-')),
        checklistContractVersion: 1,
        executionContractVersion: 2,
        capabilities: null,
        createdAt: 1,
      },
    ]]),
    tasks: new Map(tasks.map(value => [value.id, value])),
    specCards: new Map(),
    handoffs: new Map(),
    auditWarnings: new Map(),
    runtime: emptyRuntimeIndex(),
    events: [
      {
        seq: 1,
        chainId: openTask.chainId,
        taskId: pTaskId,
        kind: 'task/created',
        payload: {},
        author: 'v',
        at: 1,
      },
    ],
    contracts: index,
  };
}

/**
 * Read the persisted contract through the registered read path.
 *
 * `kanban_get_execution_contract` is the only place a D or DT card can read
 * the approved policy and the adopted plan. When the prompt only carries a
 * summary, this is the call that has to supply the missing execution facts.
 */
async function readContractThroughTool(state: BoardState, taskId: string): Promise<{
  ok: boolean;
  policy: { body: PolicyBody; ref: { id: string; revision: number; digest: string } };
  plan: { body: PlanBody; ref: { id: string; revision: number; digest: string } };
}> {
  const tools = buildContractTools({
    kanban: { snapshotSync: () => state } as never,
    getCaller: () => ({ actor: 'd', boundTaskId: taskId }),
  });
  const inspect = tools.find(tool => (tool as { name?: string }).name === 'kanban_get_execution_contract')!;
  const agent = { id: `kbn-${taskId}`, session: { header: { id: `kbn-${taskId}` } } };
  return await (inspect as unknown as {
    execute: (input: unknown, exec: unknown) => Promise<never>;
  }).execute({}, { agent, signal: new AbortController().signal });
}

/**
 * Extract the contract body that the prompt inlines for a role without a
 * contract read path and parse it back into the persisted value.
 */
function inlineContractBody(prompt: string, marker: string): unknown {
  const position = prompt.indexOf(marker);
  expect(position).toBeGreaterThanOrEqual(0);
  const start = prompt.indexOf('body=', position) + 'body='.length;
  const end = prompt.indexOf('\n}', start) + 2;
  expect(end).toBeGreaterThan(start);
  return parseContractBody(prompt.slice(start, end));
}

function appendSatisfiedAssessment(
  state: BoardState,
  run: ContractIndex['runs'] extends Map<string, infer R> ? R : never,
  suffix: string,
): void {
  state.contracts!.assessments.set(`assessment-${suffix}`, {
    id: `assessment-${suffix}`,
    runId: run.id,
    category: 'satisfied',
    producer: 'system-adapter',
    failureObligationIds: [],
    authorTaskId: null,
    authorSessionId: run.sessionId,
    caseCount: 1,
    observedFiles: [],
    evidenceRefs: [],
    explanation: 'current delivery is satisfied',
  });
}

describe('production role contract view resolver', () => {
  it('shows D each runner constraint origin through the contract read path and treats unmarked historical constraints as user requirements', async () => {
    const runner = 'runner=vitest; source=package.json#scripts.test; command=["npm","test"]';
    const { chainId, index, pTaskId } = adoptedIndex({
      runnerConstraints: [runner, 'Do not use network'],
      runnerConstraintKinds: ['project-recommendation', 'user-requirement'],
    });
    const d = task('t_method_origin_d', chainId, 'd', 'execute');
    const state = stateWith(index, [d], pTaskId);
    const resolved = resolveRoleContractView(state, d, false);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    const view = renderRoleContract(resolved.view, { task: { title: d.title, body: d.body, status: d.status } });
    // D has a contract read path: the prompt carries the counts and the tool
    // name, never a second copy of the persisted constraint text.
    expect(view).toContain('kanban_get_execution_contract');
    expect(view).toContain('runnerConstraints=2');
    expect(view).toContain('runnerConstraintKinds=project-recommendation,user-requirement');
    expect(view).not.toContain(runner);
    expect(view).not.toContain('Do not use network');
    // The read path has to supply the origin of every constraint.
    const contract = await readContractThroughTool(state, d.id);
    expect(contract.ok).toBe(true);
    expect(contract.policy.body.runnerConstraints).toEqual([runner, 'Do not use network']);
    expect(contract.policy.body.runnerConstraintKinds).toEqual(['project-recommendation', 'user-requirement']);

    const historical = adoptedIndex({ runnerConstraints: [runner] });
    const historicalD = task('t_method_origin_legacy_d', historical.chainId, 'd', 'execute');
    const historicalState = stateWith(historical.index, [historicalD], historical.pTaskId);
    const historicalView = resolveRoleContractView(historicalState, historicalD, false);
    expect(historicalView.ok).toBe(true);
    if (!historicalView.ok) return;
    const historicalRendered = renderRoleContract(historicalView.view, {
      task: { title: historicalD.title, body: historicalD.body, status: historicalD.status },
    });
    // An unmarked historical constraint is classified inline, because the
    // classification decides what the card may do.
    expect(historicalRendered).toContain('runnerConstraintEffectiveKinds[0]=user-requirement (default)');
    const historicalContract = await readContractThroughTool(historicalState, historicalD.id);
    expect(historicalContract.ok).toBe(true);
    expect(historicalContract.policy.body.runnerConstraints).toEqual([runner]);
  });

  it.each([
    { kinds: undefined, effective: 'runnerConstraintEffectiveKinds[0]=user-requirement (default)' },
    { kinds: ['project-recommendation'] as const, effective: 'runnerConstraintKinds=project-recommendation' },
  ])('retains runner classification without repeating its value on D resume', ({ kinds, effective }) => {
    const runner = 'runner=vitest; source=package.json#scripts.test';
    const { chainId, index, pTaskId } = adoptedIndex({ runnerConstraints: [runner], ...(kinds ? { runnerConstraintKinds: [...kinds] } : {}) });
    const d = task('t_resume_runner', chainId, 'd', 'execute');
    const resolved = resolveRoleContractView(stateWith(index, [d], pTaskId), d, true);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    const basis = resolved.view.basis.map(entry => entry.text).join('\n');
    // The constraint value is never repeated: D reads it through the
    // registered contract read path instead of a second inline copy.
    expect(basis.split(runner).length - 1).toBe(0);
    expect(basis).toContain(effective);
    expect(basis).toContain('runnerConstraints=1');
    expect(basis).toContain('kanban_get_execution_contract');
  });

  it('exposes approved policy targets and bounds on a D first card', () => {
    const { chainId, index, pTaskId } = adoptedIndex({
      runnerConstraints: ['Approved runner'], runnerConstraintKinds: ['project-recommendation'],
      dependencyGrants: [{ name: 'approved-dependency', requestedRange: '^1.0.0', scope: 'project-dev', installDir: '.' }],
      environmentEffects: ['approved isolated environment'],
    });
    const d = task('t_first_policy_d', chainId, 'd', 'execute');
    const resolved = resolveRoleContractView(stateWith(index, [d], pTaskId), d, false);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    const active = index.active.get(chainId)!;
    const policy = index.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`)!;
    const basis = resolved.view.basis.map(entry => entry.text).join('\n');
    // The D prompt states the approved scope and bounds and names the read
    // path; the persisted body itself stays in the contract record.
    expect(basis).toContain('kanban_get_execution_contract');
    expect(basis).toContain('targets=target-a');
    expect(basis).toContain('verificationRequirements=1');
    expect(basis).toContain('runnerConstraints=1');
    expect(basis).toContain('dependencyGrants=1');
    expect(basis).toContain('environmentEffects=1');
    expect(basis.split('Approved runner').length - 1).toBe(0);
    expect(policy.body.targets.map(target => target.id)).toEqual(['target-a']);
    expect(policy.body.dependencyGrants).toHaveLength(1);
    expect(policy.body.environmentEffects).toHaveLength(1);
  });

  it.each([false, true])('exposes the current persisted checklist for a V2 D projection (resume=%s)', resume => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const p = task(pTaskId, chainId, 'p', 'openspec'); p.status = 'done';
    const d = task('t_checklist_d', chainId, 'd', 'execute', [p.id]);
    const state = stateWith(index, [d, p], pTaskId);
    const artifactsPath = '/approved/repo/openspec/changes/a';
    const tasksPath = artifactsPath + '/tasks.md';
    state.handoffs.set(p.id, { summary: 'approved plan', completedAt: 1, metadata: { artifacts_path: artifactsPath, checklist_contract: { checklistContractVersion: 1, artifactsPath, tasksPath } } });
    state.runtime.deliveryAnchors.set(d.id, { repoDir: '/approved/repo', worktreeDir: '/approved/worktree', branch: 'feature/a', baseSha: 'base', initialStatusSha256: 'status', initialFiles: [] } as never);
    const prompt = buildContext({ mode: 'remote', getEffective: () => ({}) } as never, d, state, resume);
    expect(prompt).toContain('## OpenSpec checklist contract');
    expect(prompt).toContain(artifactsPath);
    expect(prompt).toContain(tasksPath);
    if (resume) {
      expect(prompt).toContain('先只读核对');
      expect(prompt).toContain('保留现有文件');
      expect(prompt).not.toContain('开工先把 change 目录');
    } else {
      expect(prompt).toContain('仅确认目标缺失时复制');
      expect(prompt).toContain('目标已存在则保留并核验');
      expect(prompt).toContain('禁止改任务文本与 dsh-task marker');
    }
  });

  it.each([
    { existing: false, rework: false }, { existing: true, rework: false },
    { existing: false, rework: true }, { existing: true, rework: true },
  ])('preserves actual worktree files when preparing checklist guidance: $existing/$rework', ({ existing, rework }) => {
    const root = mkdtempSync(join(tmpdir(), 'v2-checklist-target-'));
    try {
      const { chainId, index, pTaskId } = adoptedIndex();
      const p = task(pTaskId, chainId, 'p', 'openspec'); p.status = 'done';
      const d = { ...task('t_checklist_target_d', chainId, 'd', 'execute', [p.id]), ...(rework ? { reworkReviewTaskId: 'review-1' } : {}) };
      const state = stateWith(index, [d, p], pTaskId);
      const artifactsPath = join(root, 'repo/openspec/changes/a');
      const tasksPath = join(artifactsPath, 'tasks.md');
      const worktree = join(root, 'worktree');
      const target = join(worktree, 'openspec/changes/a/tasks.md');
      if (existing) { mkdirSync(join(worktree, 'openspec/changes/a'), { recursive: true }); writeFileSync(target, 'existing checklist'); }
      state.handoffs.set(p.id, { summary: 'plan', completedAt: 1, metadata: { checklist_contract: { checklistContractVersion: 1, artifactsPath, tasksPath } } });
      state.runtime.deliveryAnchors.set(d.id, { repoDir: join(root, 'repo'), worktreeDir: worktree, branch: 'feature/a', baseSha: 'base', initialStatusSha256: 'status', initialFiles: [] } as never);
      const prompt = buildContext({ mode: 'remote', getEffective: () => ({}) } as never, d, state, false);
      if (rework) expect(prompt).toContain('先只读核对工作树中的 change 目录并保留现有文件');
      else {
        expect(prompt).toContain('仅确认目标缺失时复制');
        expect(prompt).toContain('目标已存在则保留并核验');
      }
      expect(existsSync(target)).toBe(existing);
      if (existing) expect(readFileSync(target, 'utf8')).toBe('existing checklist');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each([false, true])('uses the latest completed P checklist without falling back when invalid: invalid=%s', invalid => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const oldP = task(pTaskId, chainId, 'p', 'openspec'); oldP.status = 'done';
    const newP = task('t_newer_p', chainId, 'p', 'openspec'); newP.status = 'done';
    const d = task('t_latest_p_d', chainId, 'd', 'execute', [oldP.id]);
    const state = stateWith(index, [d, oldP, newP], pTaskId);
    const oldPath = '/approved/old/openspec/changes/a';
    const newPath = '/approved/new/openspec/changes/b';
    state.handoffs.set(oldP.id, { summary: 'old', completedAt: 1, metadata: { checklist_contract: { checklistContractVersion: 1, artifactsPath: oldPath, tasksPath: oldPath + '/tasks.md' } } });
    state.handoffs.set(newP.id, { summary: 'new', completedAt: 2, metadata: { checklist_contract: invalid ? {} : { checklistContractVersion: 1, artifactsPath: newPath, tasksPath: newPath + '/tasks.md' } } });
    state.runtime.deliveryAnchors.set(d.id, { repoDir: '/approved/repo', worktreeDir: '/approved/worktree', branch: 'feature/a', baseSha: 'base', initialStatusSha256: 'status', initialFiles: [] } as never);
    const prompt = buildContext({ mode: 'remote', getEffective: () => ({}) } as never, d, state, false);
    expect(prompt).not.toContain(oldPath);
    if (invalid) { expect(prompt).toContain('checklist contract=unknown'); expect(prompt).not.toContain(newPath); }
    else { expect(prompt).toContain(newPath); expect(prompt).toContain('与当前 plan 的绑定尚未核实'); }
  });

  it('marks an unresolved V2 D checklist as unknown rather than guessing a path', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const d = task('t_missing_checklist_d', chainId, 'd', 'execute');
    const state = stateWith(index, [d], pTaskId);
    state.runtime.deliveryAnchors.set(d.id, { repoDir: '/approved/repo', worktreeDir: '/approved/worktree', branch: 'feature/a', baseSha: 'base', initialStatusSha256: 'status', initialFiles: [] } as never);
    const prompt = buildContext({ mode: 'remote', getEffective: () => ({}) } as never, d, state, false);
    expect(prompt).toContain('checklist contract=unknown');
    expect(prompt).not.toContain('tasksPath=/');
  });

  it.each([
    { role: 'p', mode: 'openspec' }, { role: 'pt', mode: 'review-plan' }, { role: 'w', mode: 'kb' },
  ] as const)('does not assign D/DT/W3 checklist duties to $role', ({ role, mode }) => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const parent = task(pTaskId, chainId, 'p', 'openspec'); parent.status = 'done';
    const current = task('t_nonduty_' + role, chainId, role, mode, [parent.id]);
    const state = stateWith(index, [current, parent], pTaskId);
    const artifactsPath = '/approved/repo/openspec/changes/a';
    state.handoffs.set(parent.id, { summary: 'plan', completedAt: 1, metadata: { checklist_contract: { checklistContractVersion: 1, artifactsPath, tasksPath: artifactsPath + '/tasks.md' } } });
    const prompt = buildContext({ mode: 'remote', getEffective: () => ({}) } as never, current, state, false);
    expect(prompt).not.toContain('## OpenSpec checklist contract');
  });

  it('does not invent checklist-v1 instructions for an unmarked V2 D chain', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const d = task('t_unmarked_d', chainId, 'd', 'execute');
    const state = stateWith(index, [d], pTaskId);
    state.chains.set(chainId, { ...state.chains.get(chainId)!, checklistContractVersion: null });
    state.runtime.deliveryAnchors.set(d.id, { repoDir: '/approved/repo', worktreeDir: '/approved/worktree', branch: 'feature/a', baseSha: 'base', initialStatusSha256: 'status', initialFiles: [] } as never);
    const prompt = buildContext({ mode: 'remote', getEffective: () => ({}) } as never, d, state, false);
    expect(prompt).not.toContain('## OpenSpec checklist contract');
    expect(prompt).not.toContain('checklist contract=unknown');
  });

  it('documents W2 identity and checklist gate divergence after a later D completion', async () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const w2 = task('t_earlier_w2', chainId, 'w', 'kb');
    const d = task('t_later_d', chainId, 'd', 'execute');
    const state = stateWith(index, [w2, d], pTaskId);
    state.events.push({ seq: 2, chainId, taskId: w2.id, kind: 'task/created', payload: {}, author: 'v', at: 2 });
    expect(resolveRoleContractView(state, w2)).toMatchObject({ ok: true, view: { role: 'w2' } });
    expect(lifecycleChecklistStage(w2, state)).toBeNull();
    const handoff = { summary: 'publication', completedAt: 1, metadata: {} };
    const deps = { resolveExecutionDir: () => null, readText: () => null, readCommitDiff: () => null };
    expect(await evaluateChecklistLifecycle(w2, handoff, state, deps)).toBeNull();
    d.status = 'done';
    state.events.push({ seq: 3, chainId, taskId: d.id, kind: 'task/completed', payload: {}, author: 'd', at: 3 });
    expect(resolveRoleContractView(state, w2)).toMatchObject({ ok: true, view: { role: 'w2' } });
    expect(lifecycleChecklistStage(w2, state)).toBe('w3');
    expect(await evaluateChecklistLifecycle(w2, handoff, state, deps)).toMatchObject({ ok: false, reason: expect.stringContaining('checklist contract invalid') });
  });

  it('does not duplicate a reviewed P proposal that equals the active plan', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const review = task('t_linked_pt', chainId, 'pt', 'review-plan', [pTaskId]); review.status = 'done';
    const source = task(pTaskId, chainId, 'p', 'openspec'); source.status = 'done';
    const p = { ...task('t_rework_p', chainId, 'p', 'openspec'), reworkOfTaskId: pTaskId, reworkReviewTaskId: review.id };
    const state = stateWith(index, [p, review, source], pTaskId);
    state.events.push({ seq: 3, chainId, taskId: source.id, kind: 'task/completed', author: 'p', at: 3, payload: {} });
    state.events.push({ seq: 4, chainId, taskId: review.id, kind: 'task/completed', author: 'pt', at: 4, payload: {} });
    state.events.push({ seq: 9, chainId, taskId: review.id, kind: 'review/failed', author: 'system', at: 9, payload: { reviewTaskId: review.id, targetTaskId: pTaskId, evidence: { verdict: 'fail', issues: [] } } });
    state.events.push({ seq: 10, chainId, taskId: p.id, kind: 'task/created', author: 'system', at: 10, payload: { ...p } });
    const active = index.active.get(chainId)!;
    const plan = index.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!;
    index.reviews.set(review.id, { reviewTaskId: review.id, target: { kind: 'plan', taskId: pTaskId, policyRef: active.policyRef, planRef: active.planRef! }, result: { path: 'reviews/pt.json', sha256: 'a'.repeat(64), mediaType: 'application/json', complete: true }, reasonKind: 'plan-failure' });
    const result = resolveRoleContractView(state, p, false);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const basis = result.view.basis.map(entry => entry.text).join('\n');
    // P has no contract read path, so the adopted plan stays inline; the
    // reviewed proposal must not add a second copy of the same body.
    expect(basis.split(renderContractBody(plan.body)).length - 1).toBe(1);
    expect(inlineContractBody(basis, 'Adopted active plan ref=')).toEqual(plan.body);
    expect(basis).toContain('same as current adopted plan');
  });

  it.each(['wrong-source', 'wrong-role', 'wrong-mode', 'cross-chain', 'record-id', 'accepted', 'wrong-parent', 'wrong-source-role', 'review-running', 'source-running', 'incomplete-result', 'wrong-target', 'no-failed-event', 'wrong-event-chain', 'wrong-event-target', 'wrong-event-review', 'later-waived', 'missing-creation', 'wrong-created-link', 'wrong-policy-ref', 'wrong-plan-ref', 'extra-ref-field', 'duplicate-proposal'] as const)(
    'does not select a P rework proposal for invalid association: %s', scenario => {
      const { chainId, index, pTaskId } = adoptedIndex();
      const source = task(pTaskId, chainId, scenario === 'wrong-source-role' ? 'd' : 'p', scenario === 'wrong-source-role' ? 'execute' : 'openspec'); source.status = scenario === 'source-running' ? 'running' : 'done';
      const review = task('t_association_pt', scenario === 'cross-chain' ? 'foreign-chain' : chainId,
        scenario === 'wrong-role' ? 'dt' : 'pt', scenario === 'wrong-mode' ? 'review-impl' : 'review-plan', scenario === 'wrong-parent' ? ['other'] : [pTaskId]);
      review.status = scenario === 'review-running' ? 'running' : 'done';
      const p = { ...task('t_association_rework', chainId, 'p', 'openspec'), reworkOfTaskId: scenario === 'wrong-source' ? 'other' : pTaskId, reworkReviewTaskId: review.id };
      const state = stateWith(index, [p, review, source], pTaskId);
      state.events.push({ seq: 3, chainId, taskId: source.id, kind: 'task/completed', author: 'p', at: 3, payload: {} });
      state.events.push({ seq: 4, chainId, taskId: review.id, kind: 'task/completed', author: 'pt', at: 4, payload: {} });
      if (scenario !== 'no-failed-event') state.events.push({ seq: 9, chainId: scenario === 'wrong-event-chain' ? 'foreign-chain' : chainId, taskId: review.id, kind: 'review/failed', author: 'system', at: 9, payload: { reviewTaskId: scenario === 'wrong-event-review' ? 'different' : review.id, targetTaskId: scenario === 'wrong-event-target' ? 'other' : pTaskId, evidence: { verdict: 'fail', issues: [] } } });
      if (scenario === 'later-waived') state.events.push({ seq: 10, chainId, taskId: review.id, kind: 'review/waived', author: 'system', at: 10, payload: {} });
      if (scenario !== 'missing-creation') state.events.push({ seq: 11, chainId, taskId: p.id, kind: 'task/created', author: 'system', at: 11, payload: { ...p, ...(scenario === 'wrong-created-link' ? { reworkReviewTaskId: 'other' } : {}) } });
      const active = index.active.get(chainId)!;
      // A ref carrying an unexpected property must not be treated as the adopted
      // ref; the extra key is deliberately outside the persisted ref shape.
      const extraFieldRef = { ...active.planRef!, extra: 'unexpected' } as unknown as NonNullable<typeof active.planRef>;
      index.reviews.set(review.id, { reviewTaskId: scenario === 'record-id' ? 'different' : review.id, target: { kind: 'plan', taskId: scenario === 'wrong-target' ? 'other' : pTaskId, policyRef: scenario === 'wrong-policy-ref' ? { ...active.policyRef, digest: 'f'.repeat(64) } : active.policyRef, planRef: scenario === 'wrong-plan-ref' ? { ...active.planRef!, digest: 'f'.repeat(64) } : scenario === 'extra-ref-field' ? extraFieldRef : active.planRef! }, result: { path: 'reviews/pt.json', sha256: 'a'.repeat(64), mediaType: 'application/json', complete: scenario !== 'incomplete-result' }, reasonKind: scenario === 'accepted' ? 'accepted' : 'plan-failure' });
      if (scenario === 'duplicate-proposal') index.planProposals.set('duplicate-fixture-key', [...index.planProposals.values()][0]!);
      const result = resolveRoleContractView(state, p, false);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const basis = result.view.basis.map(entry => entry.text).join('\n');
      expect(basis).toContain('Reviewed proposal=unknown');
      expect(basis).not.toContain('same as current adopted plan');
    },
  );

  it('recognizes the same ref with a different property order in a linked PT review', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const source = task(pTaskId, chainId, 'p', 'openspec'); source.status = 'done';
    const review = task('t_ordered_pt', chainId, 'pt', 'review-plan', [pTaskId]); review.status = 'done';
    const p = { ...task('t_ordered_rework', chainId, 'p', 'openspec'), reworkOfTaskId: pTaskId, reworkReviewTaskId: review.id };
    const state = stateWith(index, [p, review, source], pTaskId);
    state.events.push({ seq: 3, chainId, taskId: source.id, kind: 'task/completed', author: 'p', at: 3, payload: {} });
    state.events.push({ seq: 4, chainId, taskId: review.id, kind: 'task/completed', author: 'pt', at: 4, payload: {} });
    state.events.push({ seq: 9, chainId, taskId: review.id, kind: 'review/failed', author: 'system', at: 9, payload: { reviewTaskId: review.id, targetTaskId: pTaskId, evidence: { verdict: 'fail', issues: [] } } });
    state.events.push({ seq: 10, chainId, taskId: p.id, kind: 'task/created', author: 'system', at: 10, payload: { ...p } });
    const active = index.active.get(chainId)!;
    const planRef = { digest: active.planRef!.digest, revision: active.planRef!.revision, id: active.planRef!.id };
    const policyRef = { digest: active.policyRef.digest, revision: active.policyRef.revision, id: active.policyRef.id };
    index.reviews.set(review.id, { reviewTaskId: review.id, target: { kind: 'plan', taskId: pTaskId, policyRef, planRef }, result: { path: 'reviews/pt.json', sha256: 'a'.repeat(64), mediaType: 'application/json', complete: true }, reasonKind: 'plan-failure' });
    const result = resolveRoleContractView(state, p, false);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.view.basis.map(entry => entry.text).join('\n')).toContain('same as current adopted plan');
  });

  it('keeps a missing or foreign P rework review proposal unknown', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const foreign = task('t_foreign_pt', 'other-chain', 'pt', 'review-plan');
    const p = { ...task('t_rework_p_unknown', chainId, 'p', 'openspec'), reworkReviewTaskId: foreign.id };
    const state = stateWith(index, [p, foreign], pTaskId);
    const result = resolveRoleContractView(state, p, false);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.view.basis.map(entry => entry.text).join('\n')).toContain('Reviewed proposal=unknown');
  });

  it.each(['valid', 'missing-block', 'foreign-archive', 'wrong-replacement', 'wrong-created-author', 'wrong-inherited-review', 'archive-before-block', 'newer-block', 'later-unblock', 'missing-adoption', 'anchor-v1', 'upgrade-before', 'upgrade-after'] as const)(
    'classifies an explicitly controlled historical human replacement: %s', scenario => {
      const { chainId, index, pTaskId } = adoptedIndex();
      const source = task(pTaskId, chainId, 'p', 'openspec'); source.status = 'done';
      const review = task('t_replacement_pt', chainId, 'pt', 'review-plan', [pTaskId]); review.status = 'done';
      const original = { ...task('t_original_rework', chainId, 'p', 'openspec'), status: 'archived' as const,
        reworkOfTaskId: source.id, reworkReviewTaskId: review.id, replacedByTaskId: 't_human_replacement' };
      const replacement = { ...task('t_human_replacement', chainId, 'p', 'openspec'), replacementOfTaskId: original.id,
        reworkOfTaskId: source.id, reworkReviewTaskId: review.id };
      const state = stateWith(index, [replacement, original, review, source], pTaskId);
      const oldPolicy = structuredClone(DEFAULT_RUNTIME_POLICY);
      const anchoredPolicy = { ...oldPolicy, deliveryAnchorVersion: 1 as const };
      if (scenario !== 'missing-adoption') state.events.push({ seq: 2, chainId, taskId: null, kind: 'runtime/adopted', author: 'system', at: 2, payload: { version: 1, policySnapshot: scenario === 'anchor-v1' ? anchoredPolicy : oldPolicy } });
      if (scenario === 'upgrade-before' || scenario === 'upgrade-after') state.events.push({ seq: scenario === 'upgrade-before' ? 5 : 15, chainId, taskId: null, kind: 'runtime/policy-upgraded', author: 'human', at: 15, payload: { previousPolicySnapshot: oldPolicy, policySnapshot: anchoredPolicy, reason: 'approved upgrade', requestId: 'upgrade-1' } });
      const active = index.active.get(chainId)!;
      index.reviews.set(review.id, { reviewTaskId: review.id, target: { kind: 'plan', taskId: source.id, policyRef: active.policyRef, planRef: active.planRef! }, result: { path: 'reviews/pt.json', sha256: 'a'.repeat(64), mediaType: 'application/json', complete: true }, reasonKind: 'plan-failure' });
      state.events.push({ seq: 3, chainId, taskId: source.id, kind: 'task/completed', author: 'p', at: 3, payload: {} });
      state.events.push({ seq: 4, chainId, taskId: review.id, kind: 'task/completed', author: 'pt', at: 4, payload: {} });
      state.events.push({ seq: 9, chainId, taskId: review.id, kind: 'review/failed', author: 'system', at: 9, payload: { reviewTaskId: review.id, targetTaskId: source.id } });
      state.events.push({ seq: 10, chainId, taskId: original.id, kind: 'task/created', author: 'system', at: 10, payload: { ...original } });
      if (scenario !== 'missing-block') state.events.push({ seq: 11, chainId, taskId: original.id, kind: 'task/blocked', author: 'system', at: 11, payload: { reason: 'blocked' } });
      if (scenario === 'newer-block') state.events.push({ seq: 12, chainId, taskId: original.id, kind: 'task/blocked', author: 'system', at: 12, payload: { reason: 'newer block' } });
      if (scenario === 'later-unblock') state.events.push({ seq: 12, chainId, taskId: original.id, kind: 'task/unblocked', author: 'human', at: 12, payload: { reason: 'released' } });
      state.events.push({ seq: scenario === 'archive-before-block' ? 10 : 13, chainId: scenario === 'foreign-archive' ? 'foreign' : chainId, taskId: original.id, kind: 'task/archived', author: 'human', at: 12, payload: { disposition: 'abandon', reason: 'Human request', replacedByTaskId: scenario === 'wrong-replacement' ? 'other' : replacement.id, blockedSeq: 11, blockReason: 'blocked' } });
      state.events.push({ seq: 14, chainId, taskId: replacement.id, kind: 'task/created', author: scenario === 'wrong-created-author' ? 'v' : 'human', at: 13, payload: { ...replacement, ...(scenario === 'wrong-inherited-review' ? { reworkReviewTaskId: 'other' } : {}) } });
      const result = resolveRoleContractView(state, replacement, false);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const basis = result.view.basis.map(entry => entry.text).join('\n');
      expect(basis).toContain('Reviewed proposal=unknown');
    },
  );

  it('uses the latest persisted W2 publication checkpoint for this task', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const w2 = task('w2-checkpoint', chainId, 'w', 'kb');
    const state = stateWith(index, [w2], pTaskId);
    const ref = index.active.get(chainId)!.planRef!;
    const base = { taskId: w2.id, phase: 'w2' as const, sourceRefs: [ref], pagePath: 'wiki/plan', contentDigest: 'a'.repeat(64) };
    const older = { ...base, requestId: 'old', step: 'written' as const,
      result: { path: 'wiki/plan', sha256: 'a'.repeat(64), mediaType: 'text/markdown', complete: true } };
    const newer = { ...base, requestId: 'new', step: 'uncertain' as const, result: null };
    state.contracts!.pendingPublications.set('new', newer);
    state.contracts!.pendingPublications.set('old', older);
    state.events.push({ seq: 2, chainId, taskId: w2.id, kind: 'contract/publication-checkpoint', author: 'system', at: 2,
      payload: { publication: older } });
    state.events.push({ seq: 3, chainId, taskId: w2.id, kind: 'contract/publication-checkpoint', author: 'system', at: 3,
      payload: { publication: newer } });
    const result = resolveRoleContractView(state, w2, true);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.view.bindings.find(value => value.name === 'publicationCheckpoint')).toMatchObject({
      status: 'bound', value: `uncertain:${'a'.repeat(64)}`,
    });
  });

  it('preserves persisted write evidence and tells W2 to inspect it before retrying an uncertain publication', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const w2 = task('w2-uncertain', chainId, 'w', 'kb');
    const state = stateWith(index, [w2], pTaskId);
    const checkpoint = { requestId: 'uncertain', taskId: w2.id, phase: 'w2' as const,
      sourceRefs: [index.active.get(chainId)!.planRef!], pagePath: 'wiki/exact', contentDigest: 'b'.repeat(64),
      step: 'uncertain' as const, result: { path: 'objects/diagnostic.json', sha256: 'c'.repeat(64), mediaType: 'application/json', complete: false } };
    const written = { ...checkpoint, step: 'written' as const, result: { path: checkpoint.pagePath, sha256: checkpoint.contentDigest, mediaType: 'text/markdown', complete: true } };
    index.pendingPublications.set(checkpoint.requestId, checkpoint);
    state.events.push({ seq: 2, chainId, taskId: w2.id, kind: 'contract/publication-checkpoint', author: 'system', at: 2,
      payload: { publication: written } });
    state.events.push({ seq: 3, chainId, taskId: w2.id, kind: 'contract/publication-checkpoint', author: 'system', at: 3,
      payload: { publication: checkpoint } });
    const result = resolveRoleContractView(state, w2, true);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const rendered = renderRoleContract(result.view);
    expect(rendered).toContain('wiki/exact');
    expect(rendered).toContain('c'.repeat(64));
    expect(rendered).toContain('核对持久 result 和当前页面 digest');
  });

  it.each(['request', 'chain', 'task', 'phase', 'digest', 'result'] as const)(
    'does not borrow a written receipt with a mismatched %s', mismatch => {
      const { chainId, index, pTaskId } = adoptedIndex();
      const w2 = task('w2-uncertain-negative', chainId, 'w', 'kb');
      const state = stateWith(index, [w2], pTaskId);
      const pending = { requestId: 'correct', taskId: w2.id, phase: 'w2' as const,
        sourceRefs: [index.active.get(chainId)!.planRef!], pagePath: 'wiki/exact', contentDigest: 'b'.repeat(64),
        step: 'uncertain' as const, result: { path: 'objects/diagnostic.json', sha256: 'c'.repeat(64), mediaType: 'application/json', complete: false } };
      index.pendingPublications.set(pending.requestId, pending);
      const written = { ...pending, step: 'written',
        requestId: mismatch === 'request' ? 'different' : pending.requestId,
        taskId: mismatch === 'task' ? 'other-task' : pending.taskId,
        phase: mismatch === 'phase' ? 'w3' : pending.phase,
        contentDigest: mismatch === 'digest' ? 'd'.repeat(64) : pending.contentDigest,
        result: { path: mismatch === 'result' ? 'objects/not-a-page' : pending.pagePath,
          sha256: pending.contentDigest, mediaType: 'text/markdown', complete: true } };
      state.events.push({ seq: 2, chainId: mismatch === 'chain' ? 'other-chain' : chainId,
        taskId: mismatch === 'task' ? 'other-task' : w2.id, kind: 'contract/publication-checkpoint', author: 'system', at: 2,
        payload: { publication: written } });
      state.events.push({ seq: 3, chainId, taskId: w2.id, kind: 'contract/publication-checkpoint', author: 'system', at: 3,
        payload: { publication: pending } });
      const view = resolveRoleContractView(state, w2, true);
      expect(view.ok).toBe(true);
      if (!view.ok) return;
      expect(view.view.bindings.find(binding => binding.name === 'publicationResult')).toBeUndefined();
      expect(view.view.bindings.find(binding => binding.name === 'publicationDiagnostic')?.value).toContain('objects/diagnostic.json');
    });

  it('derives recovery status from the latest persisted recovery event', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const cases = [
      { kinds: ['task/blocked'] as const, expected: 'blocked' },
      { kinds: ['task/failed'] as const, expected: 'failed' },
      { kinds: ['task/blocked', 'task/unblocked'] as const, expected: 'unblocked' },
      { kinds: [] as const, expected: 'unknown', resumeOverride: true },
    ];

    for (const [indexInCases, scenario] of cases.entries()) {
      const d = task(`t_recovery_status_${indexInCases}`, chainId, 'd', 'execute');
      const state = stateWith(index, [d], pTaskId);
      let seq = 2;
      for (const kind of scenario.kinds) {
        state.events.push({
          seq: seq++, chainId, taskId: d.id, kind, payload: { reason: kind }, author: 'system', at: seq,
        });
      }
      state.events.push({
        seq, chainId, taskId: d.id, kind: 'task/claimed', payload: {}, author: 'system', at: seq,
      });

      const result = resolveRoleContractView(state, d, scenario.resumeOverride ?? false);
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(d.status).toBe('running');
      expect(result.view.recovery?.status).toBe(scenario.expected);
    }
  });

  it('sets current recovery issue refs to open and unknown issues only', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const d = task('t_recovery_issue_refs', chainId, 'd', 'execute');
    const review = task('t_recovery_issue_review', chainId, 'dt', 'review-impl');
    d.reworkReviewTaskId = review.id;
    const state = stateWith(index, [d, review], pTaskId);
    state.handoffs.set(review.id, {
      summary: 'review evidence',
      completedAt: 1,
      metadata: {
        review_evidence: {
          issues: [
            { refs: ['issue-open'], resolved: false },
            { refs: ['issue-unknown'] },
            { refs: ['issue-resolved'], resolved: true },
          ],
        },
      },
    });

    const result = resolveRoleContractView(state, d, true);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.view.issues.map(issue => [issue.ref, issue.status])).toEqual([
      ['issue-open', 'open'],
      ['issue-unknown', 'unknown'],
      ['issue-resolved', 'resolved'],
    ]);
    expect(result.view.recovery?.currentIssueRefs).toEqual(['issue-open', 'issue-unknown']);
  });

  it('projects replacement recovery facts when resume is not overridden', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const d = task('t_replacement_resume', chainId, 'd', 'execute');
    const replaced = task('t_replaced_source', chainId, 'd', 'execute');
    replaced.status = 'blocked';
    d.replacementOfTaskId = replaced.id;
    const state = stateWith(index, [d, replaced], pTaskId);
    state.events.push(
      { seq: 2, chainId, taskId: replaced.id, kind: 'task/blocked', payload: { reason: 'source stop' }, author: 'system', at: 2 },
      { seq: 3, chainId, taskId: replaced.id, kind: 'task/archived', payload: {
        reason: 'replacement archived', blockReason: 'source blocker', disposition: 'redirect', replacedByTaskId: d.id,
      }, author: 'system', at: 3 },
    );

    const result = resolveRoleContractView(state, d, false);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.view.scenario).toBe('resume');
    expect(result.view.recovery).toMatchObject({
      status: 'unknown', blockReason: 'source blocker', disposition: 'redirect', userComment: 'replacement archived',
    });
    expect(result.view.recovery?.sourceRefs).toEqual(expect.arrayContaining(['event:2', 'event:3']));
    const rendered = renderRoleContract(result.view, { task: { title: d.title, body: d.body, status: d.status } });
    for (const fact of ['recovery.status=unknown', 'recovery.blockReason=source blocker', 'recovery.disposition=redirect', 'userComment=replacement archived']) {
      expect(rendered).toContain(fact);
    }
  });

  it('keeps tasks with recovery events in resume scenario when resume is not overridden', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const d = task('t_recovery_event_resume', chainId, 'd', 'execute');
    const state = stateWith(index, [d], pTaskId);
    state.events.push({
      seq: 2, chainId, taskId: d.id, kind: 'task/blocked', payload: { reason: 'needs recovery' },
      author: 'system', at: 2,
    });

    const result = resolveRoleContractView(state, d, false);

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.view.scenario).toBe('resume');
  });

  it('binds the D view to the approved greenfield fact and the approved target branch', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const p = task(pTaskId, chainId, 'p', 'openspec');
    const d = task('t_contract_d', chainId, 'd', 'execute', [pTaskId]);
    const state = stateWith(index, [d, p], pTaskId);
    state.specCards = new Map([[
      'sc_greenfield',
      {
        id: 'sc_greenfield',
        chainId,
        status: 'approved' as const,
        sections: { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' },
        attachments: [],
        targetBranch: 'planning-era-branch',
        greenfield: true,
        tddPlanRevision: 0,
        rawDialogueRef: null,
        approvedAt: 1,
        approvedBy: 'human',
      },
    ]]);
    state.chains.set(chainId, { ...state.chains.get(chainId)!, specCardId: 'sc_greenfield' });

    const result = resolveRoleContractView(state, d);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The approved policy is the only target-branch authority; the spec card
    // field is a planning-era value and must not become a second source.
    expect(result.view.bindings).toContainEqual(expect.objectContaining({
      name: 'targetBranch', status: 'bound', value: 'feature/contracts',
    }));
    expect(result.view.bindings).toContainEqual(expect.objectContaining({
      name: 'greenfield', status: 'bound', value: 'true',
    }));
    // The approved fact must also tell the D role what to do: a greenfield
    // target needs the repository scaffolded before the implementation work.
    const greenfieldEntries = result.view.basis.filter(entry => entry.id.includes('greenfield'));
    expect(greenfieldEntries.length).toBeGreaterThan(0);
    expect(greenfieldEntries.map(entry => entry.text).join('\n')).toContain('git init');
    expect(greenfieldEntries.map(entry => entry.text).join('\n')).toContain('GREENFIELD=1');
    // The system injects the marker; the role must not write it by itself.
    expect(greenfieldEntries.map(entry => entry.text).join('\n')).toContain('系统');
    // The approved scaffold procedure (v-to-d-actual-context.md:55) keeps the
    // directory creation and the TDD declaration for the initial commit.
    expect(greenfieldEntries.map(entry => entry.text).join('\n')).toContain('mkdir -p');
    expect(greenfieldEntries.map(entry => entry.text).join('\n')).toContain('greenfield scaffold');
    // The obligation must reach the rendered prompt, not only the view object.
    const rendered = renderRoleContract(result.view);
    expect(rendered).toContain('git init');
    expect(rendered).toContain('GREENFIELD=1');
    expect(rendered).toContain('greenfield=true');
  });

  it('routes D and DT through the system-gate execution evidence rule', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const p = task(pTaskId, chainId, 'p', 'openspec');
    const d = task('t_contract_d2', chainId, 'd', 'execute', [pTaskId]);
    const dView = resolveRoleContractView(stateWith(index, [d, p], pTaskId), d);
    expect(dView.ok).toBe(true);
    if (!dView.ok) return;
    expect(dView.view.errorRoutes.map(route => route.condition)).toContain('execution-evidence-unavailable');
    expect(dView.view.errorRoutes.map(route => route.condition)).not.toContain('target-branch-unresolved');
  });

  it('derives a PT plan target from the persisted adopted plan and actual P producer', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const p = task(pTaskId, chainId, 'p', 'openspec');
    const pt = task('t_contract_pt', chainId, 'pt', 'review-plan', [p.id]);
    const result = resolveRoleContractView(stateWith(index, [pt, p], pTaskId), pt);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.view.deliveryContext.currentTarget).toMatchObject({
      taskId: pTaskId,
      codeDigest: null,
      policyRef: index.active.get(chainId)!.policyRef,
      planRef: index.active.get(chainId)!.planRef,
    });
    expect(result.view.contractVersion).toBe('v2');
    // The reviewTarget binding is a prompt label (kind + target task). The
    // authoritative versioned refs live in deliveryContext.currentTarget,
    // which the PT receiver validates against; they are asserted above.
    expect(result.view.bindings).toContainEqual(expect.objectContaining({
      name: 'reviewTarget', status: 'bound', value: `plan:${pTaskId}`,
    }));
  });

  it('rejects a PT task whose parent is not the persisted plan producer', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const foreign = task('t_other_p', chainId, 'p', 'openspec');
    const pt = task('t_wrong_pt', chainId, 'pt', 'review-plan', [foreign.id]);
    const result = resolveRoleContractView(stateWith(index, [pt, foreign], pTaskId), pt);

    expect(result).toMatchObject({
      ok: false,
      code: 'plan-producer-mismatch',
      paths: ['planRef'],
    });
  });

  it('rejects a PT view before any plan adoption instead of fabricating a current target', () => {
    const f = contractFixture();
    let index = applyContractEvent(emptyContractIndex(), {
      type: 'contract/policy-approved',
      chainId: f.chainId,
      policy: f.policy,
      approval: f.index.approvals.get('approval-a')!,
    });
    const p = task('t_p_without_adoption', f.chainId, 'p', 'openspec');
    const pt = task('t_pt_without_adoption', f.chainId, 'pt', 'review-plan', [p.id]);
    const result = resolveRoleContractView(stateWith(index, [pt, p], p.id), pt);

    expect(result).toMatchObject({
      ok: false,
      code: 'active-plan-adoption-required',
      paths: ['planRef'],
    });
  });

  it('requires a unique recorded code digest for DT instead of reusing a PlanBody digest', () => {
    const f = contractFixture();
    const d = task('t_d_digest', f.chainId, 'd', 'execute');
    d.status = 'done';
    const dt = task('t_dt_digest', f.chainId, 'dt', 'review-impl', [d.id]);
    const { index, pTaskId } = adoptedIndex();
    const result = resolveRoleContractView(stateWith(index, [dt, d], pTaskId), dt);

    expect(result).toMatchObject({
      ok: false,
      code: 'delivery-code-digest-unavailable',
      paths: ['codeDigest'],
    });
    expect(canonicalDigest(index.active.get(f.chainId)?.planRef)).not.toBe('codeDigest');
  });

  it('does not turn handoff review prose into accepted history for W3', () => {
    const f = contractFixture();
    const { index, pTaskId } = adoptedIndex();
    const d = task('t_d_w3', f.chainId, 'd', 'execute');
    d.status = 'done';
    const dt = task('t_dt_w3', f.chainId, 'dt', 'review-impl', [d.id]);
    dt.status = 'done';
    const w3 = task('t_w3_view', f.chainId, 'w', 'kb', [dt.id, d.id]);
    const state = stateWith(index, [w3, dt, d], pTaskId);
    state.handoffs.set(dt.id, {
      summary: 'accepted',
      metadata: { review_evidence: { acceptance: 'accepted' } },
      completedAt: 1,
    });
    const result = resolveRoleContractView(state, w3);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.view.role).toBe('w3');
    expect(result.view.delivery).toEqual([]);
    expect(result.view.references).not.toContain(`task:${dt.id}`);
    const rendered = buildContext({ mode: 'remote', getEffective: () => ({}) } as never, w3, state, false);
    expect(rendered).toContain('contractVersion=v2');
    expect(rendered).toContain('accepted contract D/DT review');
    expect(rendered).toContain('reasonCode=publication-blocked');
    expect(rendered).toContain('### W3 publication fail-closed');
    expect(rendered).not.toContain('kanban_block(');
  });

  it('rejects a history-identified W3 that has no final D parent', () => {
    const f = contractFixture();
    const { chainId, index, pTaskId } = adoptedIndex();
    const d = task('t_d_historical_w3', chainId, 'd', 'execute');
    d.status = 'done';
    const w3 = task('t_w3_history_without_final', chainId, 'w', 'kb');
    const state = stateWith(index, [w3, d], pTaskId);
    state.events = [
      { seq: 1, chainId, taskId: d.id, kind: 'task/created', payload: {}, author: 'v', at: 1 },
      { seq: 2, chainId, taskId: d.id, kind: 'task/completed', payload: {}, author: 'd', at: 2 },
      { seq: 3, chainId, taskId: w3.id, kind: 'task/created', payload: {}, author: 'v', at: 3 },
    ];

    expect(resolveRoleContractView(state, w3)).toMatchObject({
      ok: false,
      code: 'w3-final-delivery-required',
      paths: ['parents'],
    });
  });

  it('excludes same-chain accepted plan reviews from the current W3 delivery context', () => {
    const f = contractFixture();
    const { index, pTaskId } = adoptedIndex();
    const p = task(pTaskId, f.chainId, 'p', 'openspec');
    p.status = 'done';
    const pt = task('t_pt_unrelated_accepted', f.chainId, 'pt', 'review-plan', [p.id]);
    pt.status = 'done';
    const d = task('t_d_final', f.chainId, 'd', 'execute');
    d.status = 'done';
    const dt = task('t_dt_final', f.chainId, 'dt', 'review-impl', [d.id]);
    dt.status = 'done';
    const w3 = task('t_w3_exact', f.chainId, 'w', 'kb', [dt.id, d.id]);
    const state = stateWith(index, [w3, pt, p, dt, d], pTaskId);
    const active = index.active.get(f.chainId)!;
    state.contracts!.reviews.set(pt.id, {
      reviewTaskId: pt.id,
      target: { kind: 'plan', taskId: p.id, policyRef: active.policyRef, planRef: active.planRef! },
      result: { path: 'reviews/pt-unrelated.json', sha256: 'c'.repeat(64), mediaType: 'application/json', complete: true },
      reasonKind: 'accepted',
    });
    state.events.push(contractReviewEvent('pt', 'accepted', pt.id, {
      chainId: f.chainId, targetTaskId: p.id, seq: state.events.length + 1,
    }));

    const result = resolveRoleContractView(state, w3);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.view.delivery).toEqual([]);
    expect(result.view.references).not.toContain(`task:${pt.id}`);
  });

  it('includes only the accepted DT review bound to the current final D', () => {
    const f = contractFixture();
    const { index, pTaskId } = adoptedIndex();
    const p = task(pTaskId, f.chainId, 'p', 'openspec');
    p.status = 'done';
    const pt = task('t_pt_other_accepted', f.chainId, 'pt', 'review-plan', [p.id]);
    pt.status = 'done';
    const d = task('t_d_current', f.chainId, 'd', 'execute');
    d.status = 'done';
    const dt = task('t_dt_current', f.chainId, 'dt', 'review-impl', [d.id]);
    dt.status = 'done';
    const w3 = task('t_w3_positive', f.chainId, 'w', 'kb', [dt.id, d.id]);
    const state = stateWith(index, [w3, pt, p, dt, d], pTaskId);
    const active = index.active.get(f.chainId)!;
    const currentRun = { ...f.run, id: 'run-current', taskId: d.id, policyRef: active.policyRef, planRef: active.planRef! };
    state.contracts!.runs.set('run-current', currentRun);
    appendSatisfiedAssessment(state, currentRun, 'w3-current');
    state.contracts!.reviews.set(pt.id, {
      reviewTaskId: pt.id,
      target: { kind: 'plan', taskId: p.id, policyRef: active.policyRef, planRef: active.planRef! },
      result: { path: 'reviews/pt-other.json', sha256: 'c'.repeat(64), mediaType: 'application/json', complete: true },
      reasonKind: 'accepted',
    });
    state.contracts!.reviews.set(dt.id, {
      reviewTaskId: dt.id,
      target: {
        kind: 'delivery', taskId: d.id, policyRef: active.policyRef, planRef: active.planRef!,
        codeDigest: f.run.after.inputDigest,
      },
      result: { path: 'reviews/dt-current.json', sha256: 'd'.repeat(64), mediaType: 'application/json', complete: true },
      reasonKind: 'accepted',
    });
    state.events.push(contractReviewEvent('pt', 'accepted', pt.id, {
      chainId: f.chainId, targetTaskId: p.id, seq: state.events.length + 1,
    }));
    state.events.push(contractReviewEvent('dt', 'accepted', dt.id, {
      chainId: f.chainId, targetTaskId: d.id, seq: state.events.length + 2,
    }));

    const result = resolveRoleContractView(state, w3);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.view.delivery).toContainEqual(expect.objectContaining({ id: `review:${dt.id}` }));
    expect(result.view.delivery).not.toContainEqual(expect.objectContaining({ id: `review:${pt.id}` }));
    expect(result.view.references).toContain(`task:${dt.id}`);
    expect(result.view.references).not.toContain(`task:${pt.id}`);

    const basePublication = { requestId: 'w3-publish', taskId: w3.id, phase: 'w3' as const,
      sourceRefs: [active.planRef!], pagePath: 'wiki/w3', contentDigest: 'e'.repeat(64),
      result: { path: 'wiki/w3', sha256: 'f'.repeat(64), mediaType: 'text/markdown', complete: true } };
    for (const step of ['requested', 'written', 'uncertain', 'verified'] as const) {
      const publication = { ...basePublication, step, result: step === 'requested' ? null : basePublication.result };
      state.contracts!.pendingPublications.set(publication.requestId, publication);
      state.events.push({ seq: state.events.length + 1, chainId: f.chainId, taskId: w3.id,
        kind: 'contract/publication-checkpoint', payload: { publication }, author: 'system', at: Date.now() });
      const checkpointView = resolveRoleContractView(state, w3, true);
      expect(checkpointView.ok).toBe(true);
      if (!checkpointView.ok) continue;
      expect(checkpointView.view.bindings.find(binding => binding.name === 'publicationCheckpoint'))
        .toMatchObject({ status: 'bound', value: `${step}:${'e'.repeat(64)}` });
    }
    state.events.push({ seq: state.events.length + 1, chainId: f.chainId, taskId: dt.id,
      kind: 'contract/publication-checkpoint', payload: { publication: { ...basePublication, taskId: dt.id, step: 'uncertain' } },
      author: 'system', at: Date.now() });
    const afterOtherTask = resolveRoleContractView(state, w3, true);
    expect(afterOtherTask.ok).toBe(true);
    if (afterOtherTask.ok) expect(afterOtherTask.view.bindings.find(binding => binding.name === 'publicationCheckpoint')?.value)
      .toBe(`verified:${'e'.repeat(64)}`);
  });

  it('ignores a stale historical run when W3 binds the later satisfied current delivery', () => {
    const f = contractFixture();
    const { index, pTaskId } = adoptedIndex();
    const d = task('t_d_w3_stale_recovery', f.chainId, 'd', 'execute');
    d.status = 'done';
    const dt = task('t_dt_w3_stale_recovery', f.chainId, 'dt', 'review-impl', [d.id]);
    dt.status = 'done';
    const w3 = task('t_w3_stale_recovery', f.chainId, 'w', 'kb', [dt.id, d.id]);
    const state = stateWith(index, [w3, dt, d], pTaskId);
    const active = index.active.get(f.chainId)!;
    const currentRun = {
      ...f.run,
      id: 'run-w3-current',
      taskId: d.id,
      policyRef: active.policyRef,
      planRef: active.planRef!,
    };
    const historicalRun = {
      ...currentRun,
      id: 'run-w3-history-stale',
      after: { ...currentRun.after, inputDigest: 'e'.repeat(64) },
    };
    state.contracts!.runs.set(currentRun.id, currentRun);
    state.contracts!.runs.set(historicalRun.id, historicalRun);
    appendSatisfiedAssessment(state, currentRun, 'w3-stale-current');
    state.contracts!.assessments.set('assessment-w3-history-stale', {
      id: 'assessment-w3-history-stale',
      runId: historicalRun.id,
      category: 'stale',
      producer: 'system-adapter',
      failureObligationIds: [],
      authorTaskId: null,
      authorSessionId: historicalRun.sessionId,
      caseCount: 1,
      observedFiles: [],
      evidenceRefs: [],
      explanation: 'historical run was superseded',
    });
    state.contracts!.reviews.set(dt.id, {
      reviewTaskId: dt.id,
      target: {
        kind: 'delivery',
        taskId: d.id,
        policyRef: active.policyRef,
        planRef: active.planRef!,
        codeDigest: currentRun.after.inputDigest,
      },
      result: { path: 'reviews/dt-stale-recovery.json', sha256: 'd'.repeat(64), mediaType: 'application/json', complete: true },
      reasonKind: 'accepted',
    });
    state.events.push(contractReviewEvent('dt', 'accepted', dt.id, {
      chainId: f.chainId, targetTaskId: d.id, seq: state.events.length + 1,
    }));

    const result = resolveRoleContractView(state, w3);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.view.delivery).toContainEqual(expect.objectContaining({ id: `review:${dt.id}` }));
    expect(result.view.references).toContain(`task:${dt.id}`);
    expect(result.view.deliveryContext).toEqual({
      phase: 'w3',
      items: active.planRef ? index.plans.get(`${active.planRef.id}:${active.planRef.revision}`)!.body.items : [],
      featurePushRequired: index.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`)!.body.featurePushRequired,
    });
  });

  it('fails closed when multiple accepted DT reviews match the current final D', () => {
    const f = contractFixture();
    const { index, pTaskId } = adoptedIndex();
    const d = task('t_d_ambiguous', f.chainId, 'd', 'execute');
    d.status = 'done';
    const dtOne = task('t_dt_ambiguous_one', f.chainId, 'dt', 'review-impl', [d.id]);
    dtOne.status = 'done';
    const dtTwo = task('t_dt_ambiguous_two', f.chainId, 'dt', 'review-impl', [d.id]);
    dtTwo.status = 'done';
    const w3 = task('t_w3_ambiguous', f.chainId, 'w', 'kb', [dtOne.id, dtTwo.id, d.id]);
    const state = stateWith(index, [w3, dtOne, dtTwo, d], pTaskId);
    const active = index.active.get(f.chainId)!;
    const ambiguousRun = {
      ...f.run, id: 'run-ambiguous', taskId: d.id,
      policyRef: active.policyRef, planRef: active.planRef!,
    };
    state.contracts!.runs.set('run-ambiguous', ambiguousRun);
    appendSatisfiedAssessment(state, ambiguousRun, 'w3-review-ambiguous');
    for (const [reviewTaskId, digest] of [[dtOne.id, 'd'], [dtTwo.id, 'e']] as const) {
      state.contracts!.reviews.set(reviewTaskId, {
        reviewTaskId,
        target: {
          kind: 'delivery', taskId: d.id, policyRef: active.policyRef, planRef: active.planRef!,
          codeDigest: f.run.after.inputDigest,
        },
        result: { path: `reviews/${reviewTaskId}.json`, sha256: digest.repeat(64), mediaType: 'application/json', complete: true },
        reasonKind: 'accepted',
      });
    }

    expect(resolveRoleContractView(state, w3)).toMatchObject({
      ok: false,
      code: 'w3-review-ambiguous',
      paths: ['reviews'],
    });
  });

  it('lets a real service with the provider resolver use the same persisted PT target only after adoption', async () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const root = mkdtempSync(join(tmpdir(), 'contract-pt-service-'));
    const initial = task('t_contract_pt_service', chainId, 'pt', 'review-plan');
    const state = stateWith(index, [initial], pTaskId);
    state.chains.clear();
    state.tasks.clear();
    state.contracts = index;
    const p = task(pTaskId, chainId, 'p', 'openspec');
    p.status = 'done';
    const pt = task('t_contract_pt_service', chainId, 'pt', 'review-plan', [p.id]);
    state.chains.set(chainId, {
      id: chainId,
      title: 'contract',
      status: 'executing',
      rootTaskId: p.id,
      specCardId: null,
      ownerSessionId: 'owner',
      workspaceDir: root,
      checklistContractVersion: 1,
      executionContractVersion: 2,
      capabilities: null,
      createdAt: 1,
    });
    state.tasks.set(p.id, p);
    state.tasks.set(pt.id, pt);

    expect(resolveRoleContractView(state, {
      ...pt,
      parents: ['t_other_p'],
    })).toMatchObject({ ok: false, code: 'plan-producer-mismatch' });
    expect(resolveRoleContractView(state, pt)).toMatchObject({ ok: true });
  });

  it('rejects a stale PT ReviewResult with the same current-target validator used by the prompt', () => {
    const { chainId, index, pTaskId } = adoptedIndex();
    const p = task(pTaskId, chainId, 'p', 'openspec');
    p.status = 'done';
    const pt = task('t_pt_stale_receiver', chainId, 'pt', 'review-plan', [p.id]);
    const state = stateWith(index, [pt, p], pTaskId);
    const view = resolveRoleContractView(state, pt);
    expect(view.ok).toBe(true);
    if (!view.ok) return;
    const active = index.active.get(chainId)!;
    const review = {
      review_evidence: {
        target: {
          kind: 'plan',
          taskId: pTaskId,
          policyRef: { ...active.policyRef, digest: '0'.repeat(64) },
          planRef: active.planRef,
        },
        verdict: 'needs-evidence',
        acceptance: 'needs-evidence',
        evidenceRefs: [],
        gaps: [],
        issues: [],
      },
      reviewPage: 'reviews/pt.md',
    };
    expect(validateV2RoleDelivery('pt', review, view.view.deliveryContext))
      .toContain('[contract-v2] review target does not match current context');
    const handoff = { summary: 'PT review', metadata: review, completedAt: 1 };
    expect(validateReviewEvidence('pt', handoff, false, undefined, false, {
      executionContractVersion: 2,
      context: view.view.deliveryContext,
    })).toContain('[contract-v2] review target does not match current context');
  });

  it('persists an exact production DT ReviewResult before completing and exposes the accepted relation', async () => {
    const f = contractFixture();
    const dir = mkdtempSync(join(tmpdir(), 'contract-dt-complete-'));
    const store = new FileEventStore(dir);
    const artifacts = new Map<string, unknown>();
    const reviewArtifacts = {
      putOutput: async () => ({ path: 'unused', sha256: canonicalDigest(''), mediaType: 'text/plain', complete: true }),
      putJson: async (value: unknown) => {
        const sha256 = canonicalDigest(value);
        const ref = { path: `objects/${sha256}.json`, sha256, mediaType: 'application/json', complete: true as const };
        artifacts.set(ref.path, structuredClone(value));
        return ref;
      },
      readJson: async (ref: { path: string; sha256: string; mediaType: string; complete: boolean }) => {
        if (!ref.complete || !artifacts.has(ref.path)) throw new Error('artifact unavailable');
        const value = artifacts.get(ref.path);
        if (canonicalDigest(value) !== ref.sha256) throw new Error('artifact digest mismatch');
        return structuredClone(value);
      },
    };
    let stateForRun: BoardState | null = null;
    try {
      const p = task('t_dt_source_p', f.chainId, 'p', 'openspec');
      p.status = 'done';
      const d = task('t_dt_actual_d', f.chainId, 'd', 'execute', [p.id]);
      d.status = 'done';
      const dt = task('t_dt_actual_review', f.chainId, 'dt', 'review-impl', [d.id]);
      await store.append({
        chainId: f.chainId, taskId: null, kind: 'chain/created', author: 'human', at: 1,
        payload: {
          id: f.chainId, title: 'real DT receiver', status: 'planning', rootTaskId: p.id,
          specCardId: null, ownerSessionId: 'owner', workspaceDir: f.tempDir,
          checklistContractVersion: null, executionContractVersion: 2, capabilities: null, createdAt: 1,
        },
      });
      await store.append(taskCreatedEvent(p, 2));
      await store.append(taskCreatedEvent(d, 3));
      await store.append(taskCreatedEvent(dt, 4));
      await store.append({ chainId: f.chainId, taskId: d.id, kind: 'task/claimed', payload: {}, author: 'system', at: 4 });
      await store.append({ chainId: f.chainId, taskId: d.id, kind: 'task/gate-passed', payload: { protocol: 2 }, author: 'system', at: 4 });
      await store.append({ chainId: f.chainId, taskId: d.id, kind: 'task/blocked', payload: { reason: 'fixture' }, author: 'system', at: 4 });
      await store.append({ chainId: f.chainId, taskId: d.id, kind: 'task/unblocked', payload: { reason: 'fixture' }, author: 'human', at: 4 });
      await store.append({ chainId: f.chainId, taskId: d.id, kind: 'task/claimed', payload: {}, author: 'system', at: 4 });
      await store.append({
        chainId: f.chainId, taskId: null, kind: 'contract/policy-approved', author: 'system', at: 5,
        payload: { chainId: f.chainId, policy: f.policy, approval: f.index.approvals.get('approval-a')! },
      });
      await store.append({
        chainId: f.chainId, taskId: p.id, kind: 'contract/plan-proposed', author: 'system', at: 6,
        payload: { chainId: f.chainId, plan: f.plan, producerTaskId: p.id },
      });
      await store.append({
        chainId: f.chainId, taskId: null, kind: 'contract/plan-adopted', author: 'system', at: 7,
        payload: {
          chainId: f.chainId, planRef: f.plan.ref, expectedPolicyRef: f.policy.ref,
          expectedPlanRef: null, basisRefs: ['pt-pass'],
          budgetSnapshot: { 'obligation-a': 5 },
          obligationBindings: [{ itemId: f.item.id, obligationIds: f.item.obligationIds, basisRefs: ['approved-obligation'] }],
        },
      });
      let svc = new KanbanService(new FileEventStore(dir), undefined, undefined,
        (reviewTask, board) => resolveReviewDeliveryContext(board, reviewTask, 'dt'));
      svc.setContractArtifactStore(reviewArtifacts);
      stateForRun = svc.snapshotSync();
      const active = stateForRun.contracts!.active.get(f.chainId)!;
      const codeCore = {
        repo: f.code.repo,
        worktreeDir: f.code.worktreeDir,
        branch: f.code.branch,
        inputs: [f.run.stdout],
        inputCoverage: 'complete' as const,
      };
      const code = {
        ...f.code,
        inputs: codeCore.inputs,
        inputCoverage: codeCore.inputCoverage,
        inputDigest: canonicalDigest(codeCore),
      };
      const pendingRequest = {
        request: {
          requestId: 'request-dt-current', chainId: f.chainId, taskId: d.id, itemId: f.item.id,
          origin: 'd-gate' as const, expectedPolicyRef: active.policyRef, expectedPlanRef: active.planRef!,
          selectedFiles: f.item.selection.values,
        },
        argv: f.item.argv, cwd: code.worktreeDir, command: 'npm test',
        sourceArtifacts: [], selectedFiles: f.item.selection.values, environmentRef: f.run.stdout,
      };
      await svc.appendContractEvent({
        type: 'contract/run-requested', chainId: f.chainId,
        request: pendingRequest, before: code, requestedAt: 1, effectiveTimeoutMs: 1000,
      }, d.id);
      const pending = svc.snapshotSync().contracts!.pendingRuns.get('request-dt-current')!;
      await svc.appendContractEvent({
        type: 'contract/run-checkpoint', chainId: f.chainId,
        pending: { ...pending, state: 'running' },
      }, d.id);
      await svc.appendContractEvent({
        type: 'contract/run-recorded', chainId: f.chainId,
        run: {
          ...f.run, id: 'run-dt-current', requestId: 'request-dt-current', chainId: f.chainId,
          taskId: d.id, policyRef: active.policyRef, planRef: active.planRef!,
          before: code, after: code,
        },
      }, d.id);
      await svc.appendContractEvent({
        type: 'contract/run-assessed', chainId: f.chainId,
        assessment: {
          id: 'assessment-dt-current', runId: 'run-dt-current', category: 'satisfied',
          producer: 'system-adapter', failureObligationIds: [], authorTaskId: null,
          authorSessionId: f.run.sessionId, caseCount: 1, observedFiles: [],
          evidenceRefs: [], explanation: 'The bound system run completed successfully.',
        },
      }, null);
      await store.append({
        chainId: f.chainId,
        taskId: d.id,
        kind: 'task/completed',
        author: 'system',
        at: 8,
        payload: {
          summary: 'delivery complete',
          metadata: {
            changed_files: ['tests/a.test.ts'],
            commit_hash: 'a'.repeat(40),
            branch: code.branch,
            worktree_dir: code.worktreeDir,
            tdd: { items: [] },
          },
          completedAt: 8,
        },
      });
      svc = new KanbanService(new FileEventStore(dir), undefined, undefined,
        (reviewTask, board) => resolveReviewDeliveryContext(board, reviewTask, 'dt'));
      svc.setContractArtifactStore(reviewArtifacts);
      const fixtureProjection = project(new FileEventStore(dir).readAllSync());
      expect(fixtureProjection.tasks.get(d.id)?.status).toBe('done');
      expect(fixtureProjection.contracts?.runs.get('run-dt-current')?.after.inputDigest).toBe(code.inputDigest);
      expect(resolveReviewDeliveryContext(fixtureProjection, fixtureProjection.tasks.get(dt.id)!, 'dt')).toMatchObject({
        phase: 'dt',
        currentTarget: { taskId: d.id, codeDigest: code.inputDigest },
      });
      await svc.claimTask(dt.id, 'system');
      const serviceProjection = svc.snapshotSync();
      expect(serviceProjection.tasks.get(d.id)?.status).toBe('done');
      expect(serviceProjection.tasks.get(dt.id)?.status).toBe('running');
      expect(resolveReviewDeliveryContext(serviceProjection, serviceProjection.tasks.get(dt.id)!, 'dt')).toMatchObject({
        phase: 'dt',
        currentTarget: { taskId: d.id, codeDigest: code.inputDigest },
      });
      expect(resolveReviewDeliveryContext(svc.snapshotSync(), svc.snapshotSync().tasks.get(dt.id)!, 'dt')).toMatchObject({
        phase: 'dt',
        currentTarget: { taskId: d.id, codeDigest: code.inputDigest },
      });
      const currentTarget = {
        kind: 'delivery' as const, taskId: d.id,
        policyRef: f.policy.ref, planRef: f.plan.ref,
        codeDigest: code.inputDigest,
      };
      const staleReview = {
        summary: 'stale review', completedAt: 10,
        metadata: { review_evidence: {
          target: { ...currentTarget, codeDigest: '0'.repeat(64) },
          verdict: 'pass', acceptance: 'accepted', evidenceRefs: ['run:run-dt-current'], gaps: [], issues: [],
        }, reviewMode: { actual: 'managed', engineStatus: 'completed', evidenceRefs: ['run:run-dt-current'] } },
      };
      await expect(svc.completeTask(dt.id, staleReview, 'dt', { boundTaskId: dt.id }))
        .rejects.toThrow(/target does not match the current delivery binding/);
      let state = await svc.snapshot();
      expect(state.tasks.get(dt.id)?.status).toBe('running');
      expect(state.events.filter(event => event.taskId === dt.id && event.kind === 'task/completed')).toHaveLength(0);
      expect(state.contracts?.reviews.has(dt.id)).toBe(false);

      const accepted = {
        summary: 'accepted review', completedAt: 11,
        metadata: { review_evidence: {
          target: currentTarget, verdict: 'pass', acceptance: 'accepted',
          evidenceRefs: ['run:run-dt-current'], gaps: [], issues: [],
        }, reviewMode: { actual: 'managed', engineStatus: 'completed', evidenceRefs: ['run:run-dt-current'] } },
      };
      const completed = await svc.completeTask(dt.id, accepted, 'dt', { boundTaskId: dt.id });
      expect(completed.status).toBe('done');
      state = await svc.snapshot();
      const record = state.contracts?.reviews.get(dt.id);
      expect(record).toMatchObject({ reviewTaskId: dt.id, reasonKind: 'accepted', target: currentTarget });
      expect(record?.result.complete).toBe(true);
      expect(await reviewArtifacts.readJson(record!.result)).toEqual(accepted.metadata.review_evidence);
      expect(state.events.filter(event => event.taskId === dt.id && event.kind === 'task/completed')).toHaveLength(1);
      expect(state.events.filter(event => {
        if (event.kind !== 'contract/review-recorded') return false;
        const recorded = event.payload['review'];
        return typeof recorded === 'object' && recorded !== null
          && (recorded as Record<string, unknown>)['reviewTaskId'] === dt.id;
      })).toHaveLength(1);
      const w3 = task('t_dt_actual_w3', f.chainId, 'w', 'kb', [d.id]);
      const w3View = resolveRoleContractView(state, w3);
      expect(w3View.ok).toBe(true);
      if (w3View.ok) expect(w3View.view.delivery).toContainEqual(expect.objectContaining({ id: `review:${dt.id}` }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await f.dispose();
    }
  });

  it('rejects a wrong PT target without completing, then accepts the same card after correction through KanbanService', async () => {
    const f = contractFixture();
    const dir = mkdtempSync(join(tmpdir(), 'contract-pt-complete-'));
    const store = new FileEventStore(dir);
    let resolverCalls = 0;
    try {
      const p = task('t_real_p', f.chainId, 'p', 'openspec');
      const pt = task('t_real_pt', f.chainId, 'pt', 'review-plan', [p.id]);
      await store.append({
        chainId: f.chainId, taskId: null, kind: 'chain/created', author: 'human', at: 1,
        payload: {
          id: f.chainId, title: 'real PT receiver', status: 'planning', rootTaskId: null,
          specCardId: null, ownerSessionId: 'owner', workspaceDir: f.tempDir,
          checklistContractVersion: null, executionContractVersion: 2, capabilities: null, createdAt: 1,
        },
      });
      await store.append(taskCreatedEvent(p, 2));
      await store.append(taskCreatedEvent(pt, 3));
      await store.append({
        chainId: f.chainId, taskId: null, kind: 'contract/policy-approved', author: 'system', at: 4,
        payload: { chainId: f.chainId, policy: f.policy, approval: f.index.approvals.get('approval-a')! },
      });
      await store.append({
        chainId: f.chainId, taskId: p.id, kind: 'contract/plan-proposed', author: 'system', at: 5,
        payload: { chainId: f.chainId, plan: f.plan, producerTaskId: p.id },
      });
      await store.append({
        chainId: f.chainId, taskId: null, kind: 'contract/plan-adopted', author: 'system', at: 6,
        payload: {
          chainId: f.chainId,
          planRef: f.plan.ref,
          expectedPolicyRef: f.policy.ref,
          expectedPlanRef: null,
          basisRefs: ['pt-pass'],
          budgetSnapshot: { 'obligation-a': 5 },
          obligationBindings: [{ itemId: f.item.id, obligationIds: f.item.obligationIds, basisRefs: ['approved-obligation'] }],
        },
      });

      const svc = new KanbanService(new FileEventStore(dir), undefined, undefined, (reviewTask, board) => {
        resolverCalls += 1;
        return resolveReviewDeliveryContext(board, reviewTask, 'pt');
      });
      svc.setContractArtifactStore(new MemoryReviewArtifacts());
      await svc.claimTask(pt.id, 'system');
      const review = (taskId: string) => ({
        summary: 'PT review',
        completedAt: 10,
        metadata: {
          review_evidence: {
            target: { kind: 'plan', taskId, policyRef: f.policy.ref, planRef: f.plan.ref },
            verdict: 'pass', evidenceRefs: ['analysis-a'], gaps: [], issues: [],
          },
          reviewPage: 'reviews/pt-real.md',
        },
      });

      await expect(svc.completeTask(pt.id, {
        summary: 'PT review without evidence',
        completedAt: 10,
        metadata: {
          review_evidence: {
            target: { kind: 'plan', taskId: p.id, policyRef: f.policy.ref, planRef: f.plan.ref },
            verdict: 'pass', evidenceRefs: [], gaps: [], issues: [],
          },
          reviewPage: 'reviews/pt-real.md',
        },
      }, 'pt', { boundTaskId: pt.id })).rejects.toThrow(/conclusive plan review requires at least one evidence reference/);
      await expect(svc.completeTask(pt.id, {
        summary: 'PT fail without a blocking issue',
        completedAt: 10,
        metadata: {
          review_evidence: {
            target: { kind: 'plan', taskId: p.id, policyRef: f.policy.ref, planRef: f.plan.ref },
            verdict: 'fail', evidenceRefs: ['analysis-a'], gaps: [], issues: [],
          },
          reviewPage: 'reviews/pt-real.md',
        },
      }, 'pt', { boundTaskId: pt.id })).rejects.toThrow(/fail plan review requires at least one unresolved critical or high issue/);

      await expect(svc.completeTask(pt.id, review('wrong-producer'), 'pt', { boundTaskId: pt.id }))
        .rejects.toThrow(/review target does not match current context/);
      let state = await svc.snapshot();
      expect(state.tasks.get(pt.id)?.status).toBe('running');
      expect(state.events.filter(event => event.taskId === pt.id && event.kind === 'task/completed')).toHaveLength(0);

      const completed = await svc.completeTask(pt.id, review(p.id), 'pt', { boundTaskId: pt.id });
      expect(completed.status).toBe('done');
      state = await svc.snapshot();
      expect(resolverCalls).toBeGreaterThanOrEqual(4);
      expect(resolverCalls).toBeLessThanOrEqual(6);
      expect(state.tasks.get(pt.id)?.status).toBe('done');
      expect(state.events.filter(event => event.taskId === pt.id && event.kind === 'task/completed')).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await f.dispose();
    }
  });
});
