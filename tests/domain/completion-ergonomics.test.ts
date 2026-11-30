import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { evaluateChecklistLifecycle } from '../../src/services/checklist-lifecycle.js';
import type { PlanBody } from '../../src/domain/execution-contract.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { approvedPolicyAdmission, seedV2TaskStateForDownstreamTest } from '../helpers/v2-admission-fixture.js';

const dirs: string[] = [];

async function pFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'completion-ergonomics-'));
  dirs.push(dir);
  const fixture = contractFixture();
  dirs.push(fixture.tempDir);
  const service = new KanbanService(new FileEventStore(join(dir, 'events')), undefined, undefined, undefined, () => 'open');
  service.setChecklistLifecycleHook((task, handoff, state) => evaluateChecklistLifecycle(task, handoff, state, {
    resolveExecutionDir: () => fixture.tempDir,
    readText: () => null,
    readCommitDiff: () => null,
  }));
  const approval = {
    ...fixture.index.approvals.get('approval-a')!, candidateDigest: fixture.policy.ref.digest,
    context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
  };
  const admission = approvedPolicyAdmission(fixture.policy, approval, 'open');
  const chain = await service.createChain({
    title: 'completion ergonomics', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
    executionContractVersion: 2, checklistContractVersion: 1,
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

describe('completion receiver ergonomics', () => {
  it('does not blame the model for a stringified checklist contract version', async () => {
    const f = await pFixture();
    const metadata = pMetadata(f.fixture, f.fixture.plan.body) as Record<string, any>;
    metadata['checklist_contract'] = { ...metadata['checklist_contract'], checklistContractVersion: '1' };

    const result = await f.service.preflightCompletion(f.task.id, {
      summary: 'stringified contract version', metadata, completedAt: Date.now(),
    }, 'p', { boundTaskId: f.task.id });

    expect(result.errors.filter(error => error.path.startsWith('metadata.checklist_contract'))).toEqual([]);
    // The checklist lifecycle must judge the same restored delivery the
    // formal receiver judges: it may not complain about the transport fact.
    const lifecycleErrors = result.errors.filter(error => error.layer === 'checklist-lifecycle');
    expect(lifecycleErrors.map(error => `${error.path}: ${error.actual}`).join(' | '))
      .not.toContain('checklistContractVersion');
  });

  it('restores a stringified empty array in the plan body', async () => {
    const f = await pFixture();
    const metadata = pMetadata(f.fixture, f.fixture.plan.body) as Record<string, any>;
    metadata['execution_plan'] = { ...metadata['execution_plan'], bootstrap: '' };

    const result = await f.service.preflightCompletion(f.task.id, {
      summary: 'stringified empty array', metadata, completedAt: Date.now(),
    }, 'p', { boundTaskId: f.task.id });

    expect(result.errors.filter(error => error.path.startsWith('metadata.execution_plan'))).toEqual([]);
  });

  it('still rejects a value that the declared type does not allow', async () => {
    const f = await pFixture();
    const metadata = pMetadata(f.fixture, f.fixture.plan.body) as Record<string, any>;
    metadata['checklist_contract'] = { ...metadata['checklist_contract'], checklistContractVersion: '2' };

    const result = await f.service.preflightCompletion(f.task.id, {
      summary: 'wrong contract version', metadata, completedAt: Date.now(),
    }, 'p', { boundTaskId: f.task.id });

    expect(result.errors.some(error => error.path.startsWith('metadata.checklist_contract'))).toBe(true);
  });

  it('reports a real field path when the delivery metadata is not an object', async () => {
    const f = await pFixture();
    const result = await f.service.preflightCompletion(f.task.id, {
      summary: 'metadata is not an object', metadata: 'not-an-object' as never, completedAt: Date.now(),
    }, 'p', { boundTaskId: f.task.id });

    expect(result.errors.some(error => error.path === 'metadata.artifacts_path')).toBe(true);
    for (const error of result.errors) {
      expect(error.path).not.toContain('(');
      expect(error.path).not.toContain(' ');
    }
  });

  it('records only real field paths in a completion rejection', async () => {
    const f = await pFixture();
    await f.service.preflightCompletion(f.task.id, {
      summary: 'incomplete', metadata: { pt_decision: { needed: false, reason: '' } }, completedAt: Date.now(),
    }, 'p', { boundTaskId: f.task.id, recordRejection: true });

    const rejection = f.service.snapshotSync().events
      .findLast(event => event.taskId === f.task.id && event.kind === 'task/completion-rejected');
    const fields = (rejection?.payload['fields'] as string[] | undefined) ?? [];
    expect(fields.length).toBeGreaterThan(0);
    for (const field of fields) expect(field).toMatch(/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/);
  });

  it('does not blame the model for a stringified contract version on the formal receiver', async () => {
    const f = await pFixture();
    const metadata = pMetadata(f.fixture, f.fixture.plan.body) as Record<string, any>;
    metadata['checklist_contract'] = { ...metadata['checklist_contract'], checklistContractVersion: '1' };

    let thrown: unknown = null;
    try {
      await f.service.completeTask(f.task.id, {
        summary: 'stringified contract version', metadata, completedAt: Date.now(),
      }, 'p', { boundTaskId: f.task.id });
    } catch (error) {
      thrown = error;
    }

    const rejection = f.service.snapshotSync().events
      .findLast(event => event.taskId === f.task.id && event.kind === 'task/completion-rejected');
    const reported = [thrown ? String(thrown) : '', JSON.stringify(rejection?.payload ?? {})].join('\n');
    expect(reported).not.toContain('checklistContractVersion must be 1');
    const fields = (rejection?.payload['fields'] as string[] | undefined) ?? [];
    for (const field of fields) expect(field).toMatch(/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/);
  });
});
