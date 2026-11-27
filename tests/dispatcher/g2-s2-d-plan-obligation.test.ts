import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveDeliveryContractContext, resolveRoleContractView } from '../../src/dispatcher/contract-view.js';
import { renderRoleContract } from '../../src/dispatcher/contract-context.js';
import type { PlanBody } from '../../src/domain/execution-contract.js';
import { validateV2RoleDelivery } from '../../src/domain/role-contract.js';
import { reviewCompletionFixture, type ReviewCompletionFixture } from '../helpers/contract-review-completion-fixture.js';

const fixtures: ReviewCompletionFixture[] = [];
const temporaryDirs: string[] = [];

afterEach(async () => {
  while (fixtures.length > 0) await fixtures.pop()!.dispose();
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('G2 S2 D plan and execution bindings', () => {
  it('renders exact active plan-item coverage and the persisted expected-RED run assessment', async () => {
    const root = mkdtempSync(join(tmpdir(), 'g2-s2-d-plan-'));
    temporaryDirs.push(root);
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
    const state = fixture.service.snapshotSync();
    const active = state.contracts!.active.get(fixture.chainId)!;
    const plan = state.contracts!.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!;
    const policy = state.contracts!.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`)!;
    const item = (plan.body as PlanBody).items[0]!;
    const requiredVerification = policy.body.verificationRequirements.filter(requirement =>
      item.targetIds.includes(requirement.targetId));
    const redRun = state.contracts!.runs.get(runId)!;
    const assessment = [...state.contracts!.assessments.values()].find(value => value.runId === runId)!;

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
});
