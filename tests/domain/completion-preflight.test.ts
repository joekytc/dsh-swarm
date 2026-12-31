import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { completionPreflightRequiresAuthoritativeGate, KanbanService } from '../../src/domain/kanban-service.js';
import { buildKanbanTools } from '../../src/tools/kanban-tools.js';
import { evaluateChecklistLifecycle } from '../../src/services/checklist-lifecycle.js';
import { canonicalDigest, type PlanBody, type Ref } from '../../src/domain/execution-contract.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { approvedPolicyAdmission, seedV2TaskStateForDownstreamTest } from '../helpers/v2-admission-fixture.js';

const dirs: string[] = [];

async function pFixture(runnerConstraints: string[] = [], checklist: string | null = null) {
  const dir = mkdtempSync(join(tmpdir(), 'completion-preflight-'));
  dirs.push(dir);
  const fixture = contractFixture();
  const body = { ...fixture.policy.body, runnerConstraints };
  fixture.policy = { ...fixture.policy, body, ref: { ...fixture.policy.ref, digest: canonicalDigest(body) } };
  dirs.push(fixture.tempDir);
  const service = new KanbanService(new FileEventStore(join(dir, 'events')), undefined, undefined, undefined, () => 'open');
  service.setChecklistLifecycleHook((task, handoff, state) => evaluateChecklistLifecycle(task, handoff, state, {
    resolveExecutionDir: () => fixture.tempDir,
    readText: () => checklist,
    readCommitDiff: () => null,
  }));
  const approval = {
    ...fixture.index.approvals.get('approval-a')!, candidateDigest: fixture.policy.ref.digest,
    context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
  };
  const admission = approvedPolicyAdmission(fixture.policy, approval, 'open');
  const chain = await service.createChain({
    title: 'completion preflight', ownerSessionId: 'owner', workspaceDir: fixture.tempDir, checklistContractVersion: 1,
    v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
  }, 'human');
  const task = await seedV2TaskStateForDownstreamTest(service, {
    chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
  });
  await service.claimTask(task.id, 'system');
  return { service, chain, task, fixture };
}

afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function pMetadata(fixture: ReturnType<typeof contractFixture>, planBody: PlanBody) {
  const artifactsPath = fixture.tempDir;
  const riskItems = ['security-data', 'shared-contract', 'state-concurrency', 'runtime-impact', 'unit-coupling', 'verification']
    .map(key => ({ key, status: 'clear', materialUnknown: false, basisRefs: ['basis'], reason: 'checked' }));
  return {
    artifacts_path: artifactsPath,
    checklist_contract: {
      checklistContractVersion: 1, artifactsPath, tasksPath: join(artifactsPath, 'tasks.md'),
    },
    execution_plan: planBody,
    pt_risk: {
      items: riskItems,
      lowRisk: {
        goalClear: true, localized: true, noSharedImpact: true, verificationSufficient: true,
        noImportantUnknown: true, reason: 'The plan is clear and localized.',
      },
    },
    pt_decision: { needed: false, reason: 'All risk categories are clear.' },
  };
}

describe('shared completion preflight', () => {
  it('shows P the actual constraint indexes without inventing evidence or asking for policyRef', async () => {
    const constraints = ['Run tests offline', 'No lockfile changes'];
    const { service, task, fixture } = await pFixture(constraints, '- [ ] Check target-a <!-- dsh-task:1.1 -->');
    const descriptor = await service.completionDescriptor(task.id, 'p', { boundTaskId: task.id });
    expect(descriptor).toMatchObject({
      systemFacts: { runnerConstraints: constraints, planGuidance: expect.stringContaining('policyRef') },
      skeleton: { execution_plan: { constraintEvidence: [
        { constraintIndex: 0, sourceRefs: [] }, { constraintIndex: 1, sourceRefs: [] },
      ] } },
    });
    const plan = { ...fixture.plan.body, policyRef: fixture.policy.ref };
    const check = (body: PlanBody) => service.preflightCompletion(task.id, {
      summary: 'plan', metadata: pMetadata(fixture, body), completedAt: Date.now(),
    }, 'p', { boundTaskId: task.id, recordRejection: false });
    expect((await check(plan)).errors.some(issue => issue.path.includes('constraintEvidence'))).toBe(true);
    const withoutPolicyRef = Object.fromEntries(
      Object.entries(plan).filter(([key]) => key !== 'policyRef'),
    );
    const fixed = await check({ ...withoutPolicyRef, constraintEvidence: constraints.map((text, constraintIndex) => ({
      constraintIndex, sourceRefs: ['analysis-a'], explanation: text,
    })) } as unknown as PlanBody);
    expect(fixed.ok, JSON.stringify(fixed.errors)).toBe(true);
  });

  it('reports the exact unapproved target through the P completion entry', async () => {
    const f = await pFixture();
    const body = f.fixture.plan.body;
    const metadata = pMetadata(f.fixture, { ...body, items: [
      { ...body.items[0]!, targetIds: ['unknown-target'] },
      ...body.items.slice(1),
    ] });
    const result = await f.service.preflightCompletion(f.task.id, {
      summary: 'plan target', metadata, completedAt: Date.now(),
    }, 'p', { boundTaskId: f.task.id, recordRejection: false });
    expect(result.ok).toBe(false);
    expect(result.readiness).toBe('not-ready');
    expect(result.pendingChecks).toContain('authoritative-gate');
    expect(result.errors).toEqual(expect.arrayContaining([expect.objectContaining({
      path: 'metadata.execution_plan.items[0].targetIds[0]',
      expected: expect.stringContaining(f.fixture.policy.body.targets[0]!.id),
      actual: '"unknown-target"',
    })]));
  });
  it('never reports a non-existent field name built from an error message (2026-11-26 P card)', async () => {
    // 真实事故：missingChecklistContractKeys 返回错误消息，代码把它当字段名拼路径，
    // 产出 `metadata.[checklist-contract] checklistContractVersion must be 1`。
    // 模型照着这个字段名补，永远补不上。
    const f = await pFixture();
    const result = await f.service.preflightCompletion(f.task.id, {
      summary: 'incident payload',
      metadata: {
        artifacts_path: f.fixture.tempDir,
        checklist_contract: { checklistContractVersion: '1', artifactsPath: f.fixture.tempDir, tasksPath: join(f.fixture.tempDir, 'tasks.md') },
      },
      completedAt: Date.now(),
    }, 'p', { boundTaskId: f.task.id, recordRejection: false });
    const paths = result.errors.map(error => error.path);
    for (const path of paths) {
      expect(path, path).not.toMatch(/metadata\.\[/);
      expect(path, path).not.toMatch(/metadata\.metadata\./);
    }
    // 字符串化的版本号被还原后，不该再报 checklist-contract
    expect(paths).not.toContain('metadata.checklist_contract');
  });

  it('the real incident payload collapses to field-level errors the model can act on', async () => {
    // 真实 payload（seq 367）：6 处字符串化 + items[0].cwd 传绝对路径。
    // 修复前 13 条错误（11 条来自类型漂移，1 条指向不存在的字段名）；
    // 修复后应只剩真实内容错误，且每条都指向真实字段。
    const f = await pFixture();
    const result = await f.service.preflightCompletion(f.task.id, {
      summary: 'incident payload',
      metadata: {
        artifacts_path: f.fixture.tempDir,
        checklist_contract: { checklistContractVersion: '1', artifactsPath: f.fixture.tempDir, tasksPath: join(f.fixture.tempDir, 'tasks.md') },
        execution_plan: {
          items: [{
            id: 'plan-story-1', obligationIds: ['story-1'], targetIds: ['story-1'],
            method: 'docs-only', layer: 'documentation', runner: 'shell',
            argv: ['tail', '-n', '1', 'README.md'],
            cwd: f.fixture.tempDir,
            sourceRefs: ['spec:sc'], selection: { kind: 'files', values: ['README.md'] },
            expectedAssertions: ['x'], evidenceRequirements: ['x'], gapId: '',
          }],
          constraintEvidence: [{ constraintIndex: '0', sourceRefs: ['spec:sc'], explanation: 'x' }],
          artifactRefs: [], bootstrap: '', dependencies: '',
        },
        pt_risk: {
          items: ['security-data', 'shared-contract', 'state-concurrency', 'runtime-impact', 'unit-coupling', 'verification']
            .map(key => ({ key, status: 'clear', materialUnknown: false, basisRefs: ['basis'], reason: 'checked' })),
          lowRisk: {
            goalClear: true, localized: true, noSharedImpact: true, verificationSufficient: true,
            noImportantUnknown: true, reason: 'clear',
          },
        },
        pt_decision: { needed: false, reason: 'all clear' },
      },
      completedAt: Date.now(),
    }, 'p', { boundTaskId: f.task.id, recordRejection: false });

    // 类型漂移不得再产生错误
    const paths = result.errors.map(error => error.path);
    expect(paths.filter(path => path.includes('checklistContractVersion'))).toEqual([]);
    expect(paths.filter(path => path.includes('constraintIndex'))).toEqual([]);
    expect(paths.filter(path => path.endsWith('.bootstrap') || path.endsWith('.dependencies'))).toEqual([]);
    // 唯一的内容错误必须可定位到具体字段
    expect(paths.some(path => path.includes('cwd'))).toBe(true);
    // 证据：修复前 13 条，修复后应显著收敛且全部指向真实字段
    console.log('[incident] errors after fix:', result.errors.length,
      '\n' + result.errors.map(error => `  [${error.layer}] ${error.path}`).join('\n'));
  });

  it('returns delivery, checklist, lifecycle and descriptor errors in one pass without advancing', async () => {
    const f = await pFixture();
    const before = f.service.snapshotSync();
    const handoff = {
      summary: 'incomplete plan',
      metadata: {
        checklist_contract: { checklistContractVersion: 1, artifactsPath: 'relative', tasksPath: 'relative/tasks.md' },
        execution_plan: {
          items: [], constraintEvidence: [], artifactRefs: [], bootstrap: {},
        },
        pt_risk: {
          items: ['security-data', 'shared-contract', 'state-concurrency', 'runtime-impact', 'unit-coupling']
            .map(key => ({ key, status: 'clear', materialUnknown: false, basisRefs: ['basis'], reason: 'checked' })),
          lowRisk: {
            goalClear: true, localized: true, noSharedImpact: true, verificationSufficient: true,
            noImportantUnknown: true, reason: '',
          },
        },
        pt_decision: { needed: false, reason: '' },
      },
      completedAt: Date.now(),
    };
    const result = await f.service.preflightCompletion(f.task.id, handoff, 'p', { boundTaskId: f.task.id });
    expect(result.ok).toBe(false);
    expect(new Set(result.errors.map(error => error.layer))).toEqual(new Set([
      'delivery-keys', 'checklist-contract', 'checklist-lifecycle', 'descriptor',
    ]));
    expect(result.errors.map(error => error.path)).toEqual(expect.arrayContaining([
      'metadata.artifacts_path',
      'metadata.execution_plan.bootstrap',
      'metadata.pt_risk.items',
      'metadata.pt_risk.lowRisk.reason',
      'metadata.pt_decision.reason',
    ]));
    const after = f.service.snapshotSync();
    expect(after.tasks.get(f.task.id)?.status).toBe(before.tasks.get(f.task.id)?.status);
    expect(after.events.some(event => event.taskId === f.task.id && event.kind === 'task/completed')).toBe(false);
    expect(after.events.some(event => event.taskId === f.task.id && event.kind === 'task/completion-rejected')).toBe(false);
  });

  it('records exactly one structured rejection when the formal preflight is asked to audit', async () => {
    const f = await pFixture();
    const result = await f.service.preflightCompletion(f.task.id, {
      summary: 'incomplete', metadata: { pt_decision: { needed: false, reason: '' } }, completedAt: Date.now(),
    }, 'p', { boundTaskId: f.task.id, recordRejection: true });
    expect(result.ok).toBe(false);
    const state = f.service.snapshotSync();
    const rejections = state.events.filter(event => event.taskId === f.task.id && event.kind === 'task/completion-rejected');
    expect(rejections).toHaveLength(1);
    expect(rejections[0]?.payload['code']).toBe('completion-preflight-failed');
    expect(rejections[0]?.payload['errors']).toEqual(result.errors);
    expect((rejections[0]?.payload['failureFact'] as { category?: string }).category).toBe('correctable-input');
    expect(state.tasks.get(f.task.id)?.status).toBe('running');
  });

  it('runs the P plan semantic validator, not just the descriptor schema', async () => {
    const f = await pFixture();
    const artifactsPath = f.fixture.tempDir;
    const riskItems = ['security-data', 'shared-contract', 'state-concurrency', 'runtime-impact', 'unit-coupling', 'verification']
      .map(key => ({ key, status: 'clear', materialUnknown: false, basisRefs: ['basis'], reason: 'checked' }));
    const result = await f.service.preflightCompletion(f.task.id, {
      summary: 'semantic preflight',
      metadata: {
        artifacts_path: artifactsPath,
        checklist_contract: {
          checklistContractVersion: 1, artifactsPath, tasksPath: join(artifactsPath, 'tasks.md'),
        },
        execution_plan: {
          items: [{
            id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a'],
            method: 'automated', layer: 'unit', runner: 'npm', argv: ['test', '--', 'tests/a.test.ts'],
            cwd: '.', sourceRefs: [], selection: { kind: 'files', values: ['tests/a.test.ts'] },
            expectedAssertions: ['preserves behavior'], evidenceRequirements: ['complete run'], gapId: null,
          }],
          constraintEvidence: [], artifactRefs: [], bootstrap: [], dependencies: [],
        },
        pt_risk: {
          items: riskItems,
          lowRisk: {
            goalClear: true, localized: true, noSharedImpact: true, verificationSufficient: true,
            noImportantUnknown: true, reason: 'The plan is clear and localized.',
          },
        },
        pt_decision: { needed: false, reason: 'All risk categories are clear.' },
      },
      completedAt: Date.now(),
    }, 'p', { boundTaskId: f.task.id });
    expect(result.ok).toBe(false);
    expect(result.errors.some(error => error.layer === 'descriptor' && error.path.startsWith('metadata.execution_plan'))).toBe(true);
  });

  it('rejects trusted-reference mismatches that only the formal P receiver used to catch', async () => {
    const f = await pFixture();
    const artifactsPath = f.fixture.tempDir;
    const wrongRef = { id: 'wrong', revision: 99, digest: 'f'.repeat(64) };
    const riskItems = ['security-data', 'shared-contract', 'state-concurrency', 'runtime-impact', 'unit-coupling', 'verification']
      .map(key => ({ key, status: 'clear', materialUnknown: false, basisRefs: ['basis'], reason: 'checked' }));
    const result = await f.service.preflightCompletion(f.task.id, {
      summary: 'trusted reference preflight',
      metadata: {
        artifacts_path: artifactsPath,
        checklist_contract: {
          checklistContractVersion: 1, artifactsPath, tasksPath: join(artifactsPath, 'tasks.md'),
        },
        execution_plan: {
          policyRef: wrongRef,
          items: [{
            id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a'],
            method: 'automated', layer: 'unit', runner: 'npm', argv: ['test', '--', 'tests/a.test.ts'],
            cwd: '.', sourceRefs: ['analysis-a'], selection: { kind: 'files', values: ['tests/a.test.ts'] },
            expectedAssertions: ['preserves behavior'], evidenceRequirements: ['complete run'], gapId: null,
          }],
          constraintEvidence: [], artifactRefs: [], bootstrap: [], dependencies: [],
        },
        pt_risk: {
          policyRef: wrongRef,
          planRef: wrongRef,
          items: riskItems,
          lowRisk: {
            goalClear: true, localized: true, noSharedImpact: true, verificationSufficient: true,
            noImportantUnknown: true, reason: 'The plan is clear and localized.',
          },
        },
        pt_decision: { needed: false, reason: 'All risk categories are clear.' },
      },
      completedAt: Date.now(),
    }, 'p', { boundTaskId: f.task.id });
    const paths = result.errors.map(error => error.path);
    expect(paths).toContain('metadata.execution_plan.policyRef');
    expect(paths).toContain('metadata.pt_risk.policyRef');
    expect(paths).toContain('metadata.pt_risk.planRef');
  });

  it('rejects a P delivery that would replace the effective plan outside the amendment path', async () => {
    const f = await pFixture();
    const otherTask = await seedV2TaskStateForDownstreamTest(f.service, {
      chainId: f.chain.id, title: 'P other', assignee: 'p', mode: 'openspec',
    });
    const otherPlan: PlanBody = {
      ...f.fixture.plan.body,
      items: f.fixture.plan.body.items.map(item => ({ ...item, expectedAssertions: ['previous approved behavior'] })),
    };
    const otherRef: Ref = { id: 'plan-other', revision: 1, digest: canonicalDigest(otherPlan) };
    await f.service.appendContractEvent({
      type: 'contract/plan-proposed',
      chainId: f.chain.id,
      plan: { ref: otherRef, body: otherPlan, previous: null, sourceRefs: ['analysis-other'] },
      producerTaskId: otherTask.id,
    }, otherTask.id);
    await f.service.appendContractEvent({
      type: 'contract/plan-adopted',
      chainId: f.chain.id,
      planRef: otherRef,
      expectedPolicyRef: f.fixture.policy.ref,
      expectedPlanRef: null,
      basisRefs: ['pt-pass'],
      budgetSnapshot: { 'obligation-a': 5 },
      obligationBindings: [{ itemId: f.fixture.item.id, obligationIds: f.fixture.item.obligationIds, basisRefs: ['approved'] }],
    }, null);

    const result = await f.service.preflightCompletion(f.task.id, {
      summary: 'plan replacement attempt',
      metadata: pMetadata(f.fixture, f.fixture.plan.body),
      completedAt: Date.now(),
    }, 'p', { boundTaskId: f.task.id });

    expect(result.ok).toBe(false);
    const replacement = result.errors.filter(error => error.path === 'metadata.execution_plan');
    expect(replacement.length).toBeGreaterThan(0);
    expect(replacement.map(error => error.expected).join(' ')).toContain('controlled amendment path');
  });

  it('requires the PT re-review when a P rework declares no PT need after a prior proposal', async () => {
    const f = await pFixture();
    const priorTask = await seedV2TaskStateForDownstreamTest(f.service, {
      chainId: f.chain.id, title: 'P prior', assignee: 'p', mode: 'openspec',
    });
    const priorPlan: PlanBody = {
      ...f.fixture.plan.body,
      items: f.fixture.plan.body.items.map(item => ({ ...item, expectedAssertions: ['prior behavior'] })),
    };
    await f.service.appendContractEvent({
      type: 'contract/plan-proposed',
      chainId: f.chain.id,
      plan: {
        ref: { id: 'plan-prior', revision: 1, digest: canonicalDigest(priorPlan) },
        body: priorPlan, previous: null, sourceRefs: ['analysis-prior'],
      },
      producerTaskId: priorTask.id,
    }, priorTask.id);

    const result = await f.service.preflightCompletion(f.task.id, {
      summary: 'rework without pt',
      metadata: pMetadata(f.fixture, f.fixture.plan.body),
      completedAt: Date.now(),
    }, 'p', { boundTaskId: f.task.id });

    expect(result.ok).toBe(false);
    const rework = result.errors.filter(error => error.path === 'metadata.pt_risk.needed');
    expect(rework).toHaveLength(1);
    expect(rework[0]?.expected).toContain('existing PT re-review');
  });

  it('exposes the descriptor schema, skeleton and system bindings, and dry-run returns the same preflight', async () => {
    const f = await pFixture();
    const descriptor = await f.service.completionDescriptor(f.task.id, 'p', { boundTaskId: f.task.id });
    expect(descriptor).toMatchObject({
      role: 'p', mode: 'openspec', contractVersion: 'v2', contractReady: true, readyToComplete: false,
    });
    expect(descriptor['required']).toEqual(expect.arrayContaining(['artifacts_path', 'checklist_contract', 'execution_plan', 'pt_risk', 'pt_decision']));
    expect(descriptor['skeleton']).toMatchObject({
      checklist_contract: { checklistContractVersion: 1 },
      execution_plan: { bootstrap: [] },
      pt_risk: { lowRisk: { reason: expect.any(String) } },
      pt_decision: { needed: false },
    });
    expect((descriptor['skeleton'] as { execution_plan?: Record<string, unknown> }).execution_plan)
      .not.toHaveProperty('policyRef');
    expect((descriptor['skeleton'] as { pt_risk?: Record<string, unknown> }).pt_risk)
      .not.toHaveProperty('planRef');
    expect((descriptor['systemFacts'] as Record<string, unknown>)['policyRef']).toMatchObject({ id: f.fixture.policy.ref.id });
    expect((descriptor['systemFacts'] as Record<string, unknown>)['taskId']).toBe(f.task.id);

    const tool = buildKanbanTools(f.service, () => ({ actor: 'p', boundTaskId: f.task.id }), undefined, 'p')
      .find(candidate => (candidate as { name?: string }).name === 'kanban_complete')!;
    const dry = await (tool as unknown as {
      execute(args: unknown): Promise<{ ok: boolean; errors: unknown[] }>;
    }).execute({ taskId: f.task.id, summary: 'dry', metadata: {}, dryRun: true });
    expect(dry.ok).toBe(false);
    expect(dry.errors.length).toBeGreaterThan(0);
    const state = f.service.snapshotSync();
    expect(state.tasks.get(f.task.id)?.status).toBe('running');
    expect(state.events.some(event => event.taskId === f.task.id && event.kind === 'task/completed')).toBe(false);
  });

  it('does not reveal another task status or existence while recovering a completion', async () => {
    const { service, task } = await pFixture();
    const other = buildKanbanTools(service, () => ({ actor: 'p', boundTaskId: 'other' }), undefined, 'p')
      .find(t => t.name === 'kanban_complete')! as unknown as { execute(args: unknown): Promise<unknown> };
    const before = service.snapshotSync().events.length;
    for (const taskId of [task.id, 'absent-card']) {
      await expect(other.execute({ taskId, summary: 'preview', metadata: {}, dryRun: true })).rejects.toMatchObject({
        code: 'permission-denied', recovery: { state: 'unknown', owner: 'system' },
      });
    }
    expect(service.snapshotSync().events).toHaveLength(before);
  });

  it('delivers actionable recovery on both completion paths, without writing on dry run', async () => {
    const { service, task, chain } = await pFixture();
    const tools = buildKanbanTools(service, () => ({ actor: 'p', boundTaskId: task.id }), undefined, 'p');
    const call = (name: string, args: object) => (tools.find(t => t.name === name)! as unknown as {
      execute(args: object): Promise<unknown>;
    }).execute(args);
    const args = { taskId: task.id, summary: 'plan', metadata: {} };
    const before = service.snapshotSync().events.length;
    await expect(call('kanban_complete', { ...args, dryRun: true })).resolves.toMatchObject({
      ok: false, recovery: { state: 'running', owner: 'p', nextAction: expect.stringContaining('kanban_completion_descriptor'),
        retryWhen: expect.stringContaining('dryRun'), doNot: expect.any(String) },
    });
    expect(service.snapshotSync().events).toHaveLength(before);
    await expect(call('kanban_complete', args)).rejects.toThrow(/recovery:completion-preflight-failed[\s\S]*running[\s\S]*dryRun/);
    expect(service.snapshotSync().events.filter(e => e.kind === 'task/completion-rejected')).toHaveLength(1);
    await expect(call('kanban_show', { taskId: task.id })).resolves.toMatchObject({ recovery: { code: 'completion-preflight-failed' } });
    await service.blockTask(task.id, 'external prerequisite unavailable', 'human');
    await expect(call('kanban_chain', { chainId: chain.id })).resolves.toMatchObject({ tasks: expect.arrayContaining([
      expect.objectContaining({ id: task.id, recovery: expect.objectContaining({ code: 'task-blocked', owner: 'human' }) }),
    ]) });
    await expect(call('kanban_complete', { ...args, dryRun: true })).resolves.toMatchObject({
      ok: false, recovery: { code: 'task-blocked', state: 'blocked', owner: 'human' },
    });
    const blockedCount = service.snapshotSync().events.length;
    await expect(call('kanban_complete', args)).rejects.toThrow(/recovery:task-blocked/);
    expect(service.snapshotSync().events).toHaveLength(blockedCount);
  });

  it('routes preflight failures that own a block gate back to the formal receiver', async () => {
    const base = {
      taskId: 't', role: 'd' as const, mode: 'execute' as const, ok: false,
      errors: [{
        layer: 'checklist-lifecycle' as const, path: 'checklist.tasks', expected: 'a valid tasks.md',
        actual: 'checklist-incomplete: 1.1', fix: 'Complete the items.', owner: 'd',
      }],
    };
    // D checklist and W3 checklist failures seal the task into `blocked` in the
    // formal receiver; a preflight-only return would downgrade that authority.
    expect(completionPreflightRequiresAuthoritativeGate(base)).toBe(true);
    expect(completionPreflightRequiresAuthoritativeGate({
      ...base, role: 'w', mode: 'kb',
    })).toBe(true);
    // P checklist problems are correctable authoring fields on the P card.
    expect(completionPreflightRequiresAuthoritativeGate({
      ...base, role: 'p', mode: 'openspec',
    })).toBe(false);
    // A plain delivery-key error stays a correction loop.
    expect(completionPreflightRequiresAuthoritativeGate({
      ...base,
      errors: [{ ...base.errors[0]!, layer: 'delivery-keys', path: 'metadata.kb_url' }],
    })).toBe(false);
    // W publication receipt failures are correctable in both paths.
    expect(completionPreflightRequiresAuthoritativeGate({
      ...base, role: 'w', mode: 'kb',
      errors: [{ ...base.errors[0]!, layer: 'descriptor', path: 'metadata.publication' }],
    })).toBe(false);
  });

  it('observes checklist identity across unrelated wording and refreshed content without charging attempts', async () => {
    const f = await pFixture();
    const d = await seedV2TaskStateForDownstreamTest(f.service, {chainId:f.chain.id,title:'D',assignee:'d',mode:'execute',parents:[f.task.id]});
    await f.service.claimTask(d.id,'system');
    const before = structuredClone(f.service.snapshotSync().events);
    let refs = ['1.2','1.1'];
    let contentDigest = canonicalDigest('initial');
    f.service.setChecklistLifecycleHook(async () => refs.length ? {
      ok:false as const, reason:'checklist-incomplete: ' + refs.join(', '), contentDigest,
    } : {ok:true as const, validator:'local' as const});
    const preview = (summary = 'original') => f.service.preflightCompletion(d.id,
      {summary,metadata:{},completedAt:Date.now()}, 'd', {boundTaskId:d.id});
    const first = await preview();
    expect(first.observedFingerprint).toBeTruthy();
    refs.reverse();
    expect((await preview('new wording')).observedFingerprint).toBe(first.observedFingerprint);
    contentDigest = canonicalDigest('new content');
    const revised = await preview();
    expect(revised.observedFingerprint).not.toBe(first.observedFingerprint);
    refs.pop();
    expect((await preview()).observedFingerprint).not.toBe(revised.observedFingerprint);
    refs = [];
    const resolved = await preview();
    expect(resolved.observedFingerprint).toBeUndefined();
    expect(resolved.errors.some(issue => issue.layer === 'checklist-lifecycle')).toBe(false);
    expect(f.service.snapshotSync().events).toEqual(before);
  });

  it('hands an authoritative-gate failure to completeTask instead of short-circuiting', async () => {
    const f = await pFixture();
    const dTask = await seedV2TaskStateForDownstreamTest(f.service, {
      chainId: f.chain.id, title: 'D', assignee: 'd', mode: 'execute', parents: [f.task.id],
    });
    await f.service.claimTask(dTask.id, 'system');
    const seen: string[] = [];
    const completeSpy = vi.spyOn(f.service, 'completeTask').mockImplementation(async (taskId) => {
      seen.push(taskId);
      throw new Error('formal receiver reached');
    });
    try {
      const tool = buildKanbanTools(f.service, () => ({ actor: 'd', boundTaskId: dTask.id }), undefined, 'd')
        .find(candidate => (candidate as { name?: string }).name === 'kanban_complete')!;
      await expect((tool as unknown as {
        execute(args: unknown): Promise<unknown>;
      }).execute({ taskId: dTask.id, summary: 'incomplete', metadata: { worktree_dir: f.fixture.tempDir } }))
        .rejects.toThrow('formal receiver reached');
      expect(seen).toEqual([dTask.id]);
    } finally {
      completeSpy.mockRestore();
    }
  });
});
