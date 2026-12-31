import { FileContractArtifactStore } from '../../src/services/contract-artifacts.js';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import { ToolRuntime } from '@deepseek-ai/dsh-tools';
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope';
import { Config, type KanbanConfig } from '../../src/config.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { ConfigProvider } from '../../src/services/config-provider.js';
import { prepareDeliveryWorktree } from '../../src/services/delivery-worktree.js';
import { KanbanProvider } from '../../src/services/kanban-provider.js';
import { installRoleTools } from '../../src/roles/toolsets.js';
import { buildContractTools, kanbanVerifyTool } from '../../src/tools/contract-tools.js';
import type { WikiVaultClient } from '../../src/wiki/wiki-vault-client.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { reviewCompletionFixture } from '../helpers/contract-review-completion-fixture.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { applyContractEvent, emptyContractIndex } from '../../src/domain/contract-projection.js';
import { validatePlan } from '../../src/domain/contract-policy.js';
import { resolveContract } from '../../src/domain/contract-policy.js';
import type { PlanBody, PolicyBody } from '../../src/domain/execution-contract.js';
import { createTaskSetup } from '../../src/dispatcher/runner-setup.js';
import { bindRuntimeIdentity } from '../../src/services/runtime-identity-binding.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import { markRoleComposition } from '../../src/dispatcher/session-identity.js';
import {
  admittedV2Service,
  approvedPolicyAdmission,
  createDownstreamFixtureTask,
  persistFixtureAcceptanceDecision,
  seedControlledV2Chain,
} from '../helpers/v2-admission-fixture.js';

function makeAgent(taskId: string) {
  const session = {
    header: {
      id: `kbn-${taskId}`,
      cwd: '/chain/workspace',
      agentPreset: 'kanban-d',
    },
    append: (_type: string, _data: unknown) => {},
  };
  const agent = { id: `kbn-${taskId}`, session };
  markRoleComposition(agent, { role: 'd', taskId });
  return agent;
}

/** A V2 contract run is only admitted for the current active runtime attempt. */
async function startV2D(service: KanbanService, taskId: string, storageDir: string, agent?: object): Promise<{ worktreeDir: string; identity: unknown }> {
  const state = service.snapshotSync();
  const task = state.tasks.get(taskId);
  if (!task) throw new Error(`missing D task ${taskId}`);
  const active = state.contracts?.active.get(task.chainId);
  const policy = active && state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`);
  if (!policy?.body.repo.baselineSha) throw new Error('missing approved delivery baseline');
  const target = { kind: 'task' as const, chainId: task.chainId, taskId };
  const round = await service.openRuntimeRound(target);
  const identity = await service.reserveRuntimeAttempt(target, round.id);
  const fields = await prepareDeliveryWorktree({
    chainId: task.chainId,
    taskId,
    repoDir: policy.body.repo.repoDir,
    chainWorkspaceDir: policy.body.repo.repoDir,
    storageDir,
    baseSha: policy.body.repo.baselineSha,
    sourceTaskId: task.reworkOfTaskId,
  });
  await service.bindRuntimeDeliveryAnchor(identity, fields);
  expect(service.snapshotSync().runtime.deliveryAnchors.get(taskId)).toMatchObject([{
    identity, chainId: task.chainId, taskId, ...fields,
  }]);
  await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
    roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
  });
  if (agent) bindRuntimeIdentity(agent, identity);
  return { worktreeDir: fields.worktreeDir, identity };
}

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'contract-tools-'));
  const store = new FileEventStore(dir);
  const chain = await seedControlledV2Chain(store, {
    id: 'contract-tool-fixture',
    title: 'contract tool fixture',
    ownerSessionId: 'owner',
    workspaceDir: '/chain/workspace',
  });
  const service = admittedV2Service(store);
  const task = await createDownstreamFixtureTask(service, {
    chainId: chain.id,
    title: 'D execution',
    body: 'TARGET_REPO=/approved/repo\nTARGET_BRANCH=main',
    assignee: 'd',
    mode: 'execute',
  }, 'v');
  await service.claimTask(task.id, 'system');
  const agent = makeAgent(task.id);
  return {
    dir,
    service,
    chain,
    task,
    agent,
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function callTool(
  tool: ReturnType<typeof buildContractTools>[number],
  args: unknown,
  agent: ReturnType<typeof makeAgent>,
) {
  return (tool as unknown as {
    execute: (input: unknown, exec: unknown) => Promise<unknown>;
  }).execute(args, { agent, signal: new AbortController().signal });
}

/**
 * Seed the approved policy, the adopted plan and one recorded run of the
 * current task, so the read contract tool has a whole contract to return and
 * a bound run output to read.
 */
async function seedContractWithRun(f: Awaited<ReturnType<typeof fixture>>) {
  const base = contractFixture();
  const approval = {
    id: 'approval-contract-read', requestId: 'approval-request-contract-read',
    candidateDigest: base.policy.ref.digest,
    context: { kind: 'planning' as const, sessionId: 'owner', repoDir: base.policy.body.repo.repoDir },
    decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 1,
  };
  const policyWithRef = { ...base.policy, sourceRefs: [approval.id] };
  const planRef = base.plan.ref;
  const proposalTask = await createDownstreamFixtureTask(f.service, {
    chainId: f.chain.id, title: 'P', assignee: 'p', mode: 'openspec',
  }, 'v');
  await f.service.appendContractEvent({
    type: 'contract/policy-approved', chainId: f.chain.id, policy: policyWithRef as never, approval,
  }, null);
  await f.service.appendContractEvent({
    type: 'contract/plan-proposed', chainId: f.chain.id, plan: base.plan as never,
    producerTaskId: proposalTask.id,
  }, proposalTask.id);
  await f.service.appendContractEvent({
    type: 'contract/plan-adopted', chainId: f.chain.id, planRef,
    expectedPolicyRef: base.policy.ref, expectedPlanRef: null, basisRefs: ['pt-pass'],
    budgetSnapshot: { 'obligation-a': 5 },
    obligationBindings: [{
      itemId: base.item.id, obligationIds: base.item.obligationIds,
      basisRefs: ['approved-obligation'],
    }],
  }, null);
  const store = new FileContractArtifactStore(f.dir);
  const stdout = await store.putOutput(base.run.id, 'stdout', { text: 'bound stdout content', truncated: false });
  const run = { ...base.run, stdout, chainId: f.chain.id, taskId: f.task.id };
  await f.service.appendContractEvent({
    type: 'contract/run-requested', chainId: f.chain.id,
    request: {
      request: {
        requestId: run.requestId, chainId: f.chain.id, taskId: f.task.id,
        itemId: run.itemId, origin: run.origin,
        expectedPolicyRef: run.policyRef, expectedPlanRef: run.planRef,
        selectedFiles: base.item.selection.values,
      },
      argv: run.argv, cwd: run.cwd, command: 'npm test',
      sourceArtifacts: [], selectedFiles: base.item.selection.values,
      environmentRef: run.stdout,
    },
    before: run.before, requestedAt: 1, effectiveTimeoutMs: 1000,
  }, f.task.id);
  const pending = f.service.snapshotSync().contracts!.pendingRuns.get(run.requestId)!;
  await f.service.appendContractEvent({
    type: 'contract/run-checkpoint', chainId: f.chain.id,
    pending: { ...pending, state: 'running' },
  }, f.task.id);
  await f.service.appendContractEvent({
    type: 'contract/run-recorded', chainId: f.chain.id, run,
  }, f.task.id);
  await base.dispose();
  const reads: string[] = [];
  const readRunOutput: NonNullable<import('../../src/tools/contract-tools.js').ContractToolDeps['readRunOutput']> = ({ runId, stream, ref }) => {
    reads.push(runId + ':' + stream);
    return store.readOutput(runId, stream, ref);
  };
  return { run, reads, readRunOutput };
}

function readContractTool(
  tools: ReturnType<typeof buildContractTools>,
): ReturnType<typeof buildContractTools>[number] {
  const tool = tools.find(candidate =>
    (candidate as { name?: string }).name === 'kanban_get_execution_contract');
  if (!tool) throw new Error('kanban_get_execution_contract is not registered');
  return tool;
}

describe('contract tools', () => {
  it('kanban_verify validates the D identity and delegates only the selected automated items', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'contract-verify-'));
    const store = new FileEventStore(dir);
    const chain = await seedControlledV2Chain(store, {
      id: 'contract-verify-fixture', title: 'verify fixture', ownerSessionId: 'owner', workspaceDir: '/chain/workspace',
    });
    const service = admittedV2Service(store);
    const task = await createDownstreamFixtureTask(service, {
      chainId: chain.id, title: 'D execution', assignee: 'd', mode: 'execute',
    }, 'v');
    const f = {
      dir, service, chain, task, agent: makeAgent(task.id),
      dispose: () => rmSync(dir, { recursive: true, force: true }),
    };
    try {
      await seedContractWithRun(f);
      const agent = makeAgent(f.task.id);
      await new FileEventStore(f.dir).append({
        chainId: f.chain.id, taskId: null, kind: 'runtime/adopted', author: 'system', at: 5,
        payload: { version: 1, policySnapshot: DEFAULT_RUNTIME_POLICY },
      });
      await new FileEventStore(f.dir).append({
        chainId: f.chain.id, taskId: null, kind: 'chain/executing', author: 'system', at: 6, payload: {},
      });
      await f.service.snapshot();
      const target = { kind: 'task' as const, chainId: f.chain.id, taskId: f.task.id };
      const round = await f.service.openRuntimeRound(target);
      const identity = await f.service.reserveRuntimeAttempt(target, round.id);
      await f.service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      });
      bindRuntimeIdentity(agent, identity);
      const calls: unknown[] = [];
      const tool = kanbanVerifyTool({
        kanban: f.service,
        getCaller: () => ({ actor: 'd', boundTaskId: f.task.id }),
        verifyDItems: async input => {
          calls.push(input);
          return { ok: true, items: input.itemIds, completed: false } as never;
        },
      });
      const item = f.service.snapshotSync().contracts!.plans.values().next().value?.body.items[0];
      if (!item) throw new Error('missing plan item');
      await expect(callTool(tool, { itemIds: [item.id] }, agent)).resolves.toMatchObject({
        ok: true, completed: false,
      });
      expect(calls).toHaveLength(1);
      expect((calls[0] as { itemIds: string[] }).itemIds).toEqual([item.id]);
      await expect(callTool(tool, { itemIds: [] }, agent)).rejects.toThrow(/non-empty/);
      await expect(callTool(tool, { itemIds: [item.id, item.id] }, agent)).rejects.toThrow(/duplicates/);
      await expect(callTool(tool, { itemIds: ['unknown'] }, agent)).resolves.toMatchObject({
        ok: false, code: 'verification-item-not-executable',
      });
      void identity;
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('kanban_verify rejects non-D and completed cards before invoking the adapter', async () => {
    const f = await fixture();
    try {
      const agent = makeAgent(f.task.id);
      const calls = vi.fn(async () => ({ ok: true }) as never);
      const tool = kanbanVerifyTool({
        kanban: f.service, getCaller: () => ({ actor: 'dt', boundTaskId: f.task.id }), verifyDItems: calls,
      });
      await expect(callTool(tool, { itemIds: ['item-a'] }, agent)).rejects.toThrow(/permission denied/);
      expect(calls).not.toHaveBeenCalled();
      const task = f.service.snapshotSync().tasks.get(f.task.id)!;
      task.status = 'done';
      await expect(callTool(tool, { itemIds: ['item-a'] }, agent)).rejects.toThrow(/permission denied/);
      expect(calls).not.toHaveBeenCalled();
    } finally { f.dispose(); }
  });

  it('exposes the read contract and refuses to invent active plan fields', async () => {
    const f = await fixture();
    try {
      const onRevisionRequested = vi.fn(async () => true);
      const tools = buildContractTools({
        kanban: f.service,
        getCaller: () => ({ actor: 'd', boundTaskId: f.task.id }),
        onRevisionRequested,
      });
      const names = tools.map(tool => (tool as { name?: string }).name);
      expect(names).toEqual(expect.arrayContaining([
        'kanban_get_execution_contract',
        'kanban_capture_tdd_red',
      ]));

      const inspect = tools.find(tool =>
        (tool as { name?: string }).name === 'kanban_get_execution_contract')!;
      await expect(callTool(inspect, {}, f.agent)).resolves.toMatchObject({
        ok: false,
        kind: 'needs-evidence',
        code: 'contract-index-unavailable',
      });
    } finally {
      f.dispose();
    }
  });

  it('directs D to persisted assessments instead of repeating a forbidden output read', async () => {
    const f = await fixture();
    try {
      const { run } = await seedContractWithRun(f);
      const inspect = readContractTool(buildContractTools({
        kanban: f.service, getCaller: () => ({ actor: 'd', boundTaskId: f.task.id }),
        readRunOutput: async () => { throw new Error('permission denied'); },
        verifyDItems: vi.fn(),
      }));
      expect(await callTool(inspect, {}, f.agent)).toMatchObject({ nextAction: expect.stringContaining('assessments') });
      const rejected = await callTool(inspect, { runId: run.id, stream: 'stdout' }, f.agent);
      expect(rejected).toMatchObject({ ok: false, code: 'run-output-unavailable', nextAction: expect.stringContaining('assessments') });
      expect(JSON.stringify(rejected)).not.toContain('Retry only the read');
    } finally { f.dispose(); }
  });

  it('reads the whole execution contract when the read tool is called with empty arguments', async () => {
    const f = await fixture();
    try {
      const { run, reads, readRunOutput } = await seedContractWithRun(f);
      const tools = buildContractTools({
        kanban: f.service,
        getCaller: () => ({ actor: 'd', boundTaskId: f.task.id }),
        readRunOutput,
      });
      const inspect = readContractTool(tools);
      const contract = await callTool(inspect, {}, f.agent) as Record<string, unknown>;
      expect(contract).toMatchObject({
        ok: true,
        chainId: f.chain.id,
        task: { id: f.task.id },
      });
      expect(contract['policy']).toBeDefined();
      expect(contract['plan']).toBeDefined();
      expect((contract['runs'] as Array<{ id: string }>).map(value => value.id)).toContain(run.id);
      expect(contract['assessments']).toBeDefined();
      // An empty argument object reads the contract; it must not read a run.
      expect(reads).toEqual([]);
    } finally {
      f.dispose();
    }
  });

  it('returns the current delivery runs to a DT contract read instead of an empty list', async () => {
    const f = await reviewCompletionFixture();
    try {
      const inspect = readContractTool(buildContractTools({
        kanban: f.service,
        getCaller: () => ({ actor: 'dt', boundTaskId: f.dt.id }),
      }));
      const contract = await callTool(inspect, {}, makeAgent(f.dt.id)) as Record<string, unknown>;
      expect(contract).toMatchObject({ ok: true, chainId: f.chainId });
      expect((contract['runs'] as Array<{ id: string }>).map(run => run.id)).toContain('run-review-1');
      expect((contract['reviewRuns'] as Array<{ id: string }>).map(run => run.id)).toContain('run-review-1');
      expect(contract['nextAction']).toMatch(/kanban_dt_recheck/);
      expect(contract['nextAction']).toMatch(/plugin-private paths/i);
    } finally {
      await f.dispose();
    }
  });

  it('tells a DT with no current evidence to recheck or report, not to read plugin-private paths', async () => {
    const f = await reviewCompletionFixture();
    try {
      await f.appendRun({ id: 'stale-run', assessment: 'stale' });
      const inspect = readContractTool(buildContractTools({
        kanban: f.service,
        getCaller: () => ({ actor: 'dt', boundTaskId: f.dt.id }),
      }));
      const contract = await callTool(inspect, {}, makeAgent(f.dt.id)) as Record<string, unknown>;
      expect(contract).toMatchObject({ ok: true, chainId: f.chainId });
      expect(contract['runs']).toEqual([]);
      expect(contract['nextAction']).toMatch(/kanban_dt_recheck/);
      expect(contract['nextAction']).toMatch(/plugin-private paths/i);
    } finally {
      await f.dispose();
    }
  });

  it('resolves the reviewed delivery output only for the current DT parent run', async () => {
    const f = await reviewCompletionFixture();
    try {
      const store = new FileContractArtifactStore(f.eventDir);
      const runId = 'run-review-1';
      const text = JSON.stringify('giant stdout must remain in artifact store');
      await store.putOutput(runId, 'stdout', { text, truncated: false });
      const inspect = readContractTool(buildContractTools({
        kanban: f.service,
        getCaller: () => ({ actor: 'dt', boundTaskId: f.dt.id }),
        readRunOutput: input => store.readOutput(input.runId, input.stream, input.ref),
      }));
      const agent = makeAgent(f.dt.id);
      await expect(callTool(inspect, { runId, stream: 'stdout' }, agent))
        .resolves.toMatchObject({ ok: true, runId, content: text });
      await f.appendRun({ id: 'next-run' });
      await expect(callTool(inspect, { runId, stream: 'stdout' }, agent))
        .resolves.toMatchObject({ ok: false, code: 'run-output-unavailable' });
    } finally {
      await f.dispose();
    }
  });

  it('reads one bound run output when runId and stream are supplied together', async () => {
    const f = await fixture();
    try {
      const { run, reads, readRunOutput } = await seedContractWithRun(f);
      const tools = buildContractTools({
        kanban: f.service,
        getCaller: () => ({ actor: 'd', boundTaskId: f.task.id }),
        readRunOutput,
      });
      const inspect = readContractTool(tools);
      const output = await callTool(inspect, { runId: run.id, stream: 'stdout' }, f.agent) as Record<string, unknown>;
      expect(output).toMatchObject({
        ok: true,
        chainId: f.chain.id,
        runId: run.id,
        stream: 'stdout',
        content: 'bound stdout content',
      });
      expect(reads).toEqual([run.id + ':stdout']);
    } finally {
      f.dispose();
    }
  });

  it('refuses a half-supplied run request and unknown keys with the rule and the next step', async () => {
    const f = await fixture();
    try {
      const { run, readRunOutput } = await seedContractWithRun(f);
      const tools = buildContractTools({
        kanban: f.service,
        getCaller: () => ({ actor: 'd', boundTaskId: f.task.id }),
        readRunOutput,
      });
      const inspect = readContractTool(tools);
      // A run request is only complete with both keys.
      await expect(callTool(inspect, { runId: run.id }, f.agent)).rejects.toThrow(
        /incomplete contract run output request: stream is missing.*Rule:.*Next step:/s,
      );
      await expect(callTool(inspect, { stream: 'stdout' }, f.agent)).rejects.toThrow(
        /incomplete contract run output request: runId is missing.*Rule:.*Next step:/s,
      );
      // An unknown key is refused, and the refusal names the legal shapes.
      await expect(callTool(inspect, { runId: run.id, stream: 'stdout', extra: 'x' }, f.agent)).rejects.toThrow(
        /unexpected contract tool argument \(unknown key\(s\): extra\).*Rule:.*Next step:/s,
      );
      // The sibling contract tools keep their strict argument sets.
      const capture = tools.find(tool =>
        (tool as { name?: string }).name === 'kanban_capture_tdd_red')!;
      await expect(callTool(capture, { itemId: 'item-a' }, f.agent)).rejects.toThrow(
        /missing required property "selectedFiles".*missing required property "failureExplanation"/,
      );
    } finally {
      f.dispose();
    }
  });

  it('rejects a runner-only plan revision and keeps the bound D task on the source-backed method path', async () => {
    const f = await fixture();
    try {
      const artifacts = new MemoryExecutionArtifacts();
      f.service.setContractArtifactStore(artifacts);
      // Seed the approved policy and the adopted plan the request binds to.
      const base = contractFixture();
      const approval = {
        id: 'approval-tool-revision', requestId: 'approval-request-tool-revision',
        candidateDigest: base.policy.ref.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: base.policy.body.repo.repoDir },
        decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 1,
      };
      const policyRef = base.policy.ref;
      // The approved policy must reference the approval that consumed it.
      const policyWithRef = {
        ...base.policy,
        sourceRefs: [approval.id],
      };
      const plan = base.plan;
      const planRef = plan.ref;
      const proposalTask = await createDownstreamFixtureTask(f.service, {
        chainId: f.chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      }, 'v');
      await f.service.appendContractEvent({
        type: 'contract/policy-approved', chainId: f.chain.id, policy: policyWithRef as never, approval,
      }, null);
      await f.service.appendContractEvent({
        type: 'contract/plan-proposed', chainId: f.chain.id, plan: plan as never,
        producerTaskId: proposalTask.id,
      }, proposalTask.id);
      await f.service.appendContractEvent({
        type: 'contract/plan-adopted', chainId: f.chain.id, planRef,
        expectedPolicyRef: policyRef, expectedPlanRef: null, basisRefs: ['pt-pass'],
        budgetSnapshot: { 'obligation-a': 5 },
        obligationBindings: [{
          itemId: base.item.id, obligationIds: base.item.obligationIds,
          basisRefs: ['approved-obligation'],
        }],
      }, null);
      const onRevisionRequested = vi.fn(async () => true);
      const tools = buildContractTools({
        kanban: f.service,
        getCaller: () => ({ actor: 'd', boundTaskId: f.task.id }),
        onRevisionRequested,
      });
      const names = tools.map(tool => (tool as { name?: string }).name);
      expect(names).toContain('kanban_request_tdd_revision');
      const request = tools.find(tool =>
        (tool as { name?: string }).name === 'kanban_request_tdd_revision')!;

      // The identity comes from the session; the arguments may only describe
      // the candidate content and the reason.
      // The current code digest comes from the persisted run, not from arguments.
      const run = { ...base.run, chainId: f.chain.id, taskId: f.task.id };
      await f.service.appendContractEvent({
        type: 'contract/run-requested', chainId: f.chain.id,
        request: {
          request: {
            requestId: run.requestId, chainId: f.chain.id, taskId: f.task.id,
            itemId: run.itemId, origin: run.origin,
            expectedPolicyRef: run.policyRef, expectedPlanRef: run.planRef,
            selectedFiles: base.item.selection.values,
          },
          argv: run.argv, cwd: run.cwd, command: 'npm test',
          sourceArtifacts: [], selectedFiles: base.item.selection.values,
          environmentRef: run.stdout,
        },
        before: run.before, requestedAt: 1, effectiveTimeoutMs: 1000,
      }, f.task.id);
      const pending = f.service.snapshotSync().contracts!.pendingRuns.get(run.requestId)!;
      await f.service.appendContractEvent({
        type: 'contract/run-checkpoint', chainId: f.chain.id,
        pending: { ...pending, state: 'running' },
      }, f.task.id);
      await f.service.appendContractEvent({
        type: 'contract/run-recorded', chainId: f.chain.id, run,
      }, f.task.id);

      const runnerOnlyPlan = {
        ...base.plan.body,
        items: base.plan.body.items.map(item => ({
          ...item,
          runner: 'vitest',
          argv: ['vitest', 'run', ...item.selection.values],
        })),
      };
      await expect(callTool(request, {
        failureEvidence: 'the approved test command cannot run in this environment',
        candidate: { version: 1, planBody: runnerOnlyPlan },
        impact: 'the runner command differs while verification scope remains the same',
        reason: 'requesting an unnecessary runner-only plan revision',
      }, f.agent)).rejects.toThrow(/runner-only changes.*do not require a plan revision/i);
      const state = f.service.snapshotSync();
      expect(state.tasks.get(f.task.id)?.status).toBe('running');
      expect(state.events.some(event => event.taskId === f.task.id && event.kind === 'task/blocked')).toBe(false);
      expect(state.contracts!.revisionCandidates.size).toBe(0);
      expect(onRevisionRequested).not.toHaveBeenCalled();

      const changedPolicyBody = {
        ...policyWithRef.body,
        targets: policyWithRef.body.targets.map(target => ({ ...target, text: 'Preserve behavior under newly confirmed scope' })),
      };
      const changedPolicyRef = { ...policyRef, revision: policyRef.revision + 1, digest: canonicalDigest(changedPolicyBody) };
      const changedPlanBody = { ...base.plan.body, policyRef: changedPolicyRef };
      const approvedScopeChange = await callTool(request, {
        failureEvidence: 'The confirmed acceptance target differs from the approved policy.',
        candidate: { version: 1, policyBody: changedPolicyBody, planBody: changedPlanBody },
        impact: 'The original acceptance target is no longer sufficient.',
        reason: 'The implementation must satisfy the newly confirmed target.',
      }, f.agent) as Record<string, unknown>;
      expect(approvedScopeChange).toMatchObject({
        status: 'blocked-awaiting-approval', ownerNoticeQueued: false, cardApprovalQueued: true,
      });
      expect(onRevisionRequested).toHaveBeenCalledWith(expect.objectContaining({
        chainId: f.chain.id, taskId: f.task.id,
      }));
      const pendingState = f.service.snapshotSync();
      expect(pendingState.tasks.get(f.task.id)?.status).toBe('blocked');
      expect(pendingState.events.find(event => event.taskId === f.task.id
        && event.kind === 'task/commented')?.payload['body']).toContain('[revision-request]');
    } finally {
      f.dispose();
    }
  });

  it('refuses a method revision request that carries its own identity arguments', async () => {
    const f = await fixture();
    try {
      const artifacts = new MemoryExecutionArtifacts();
      f.service.setContractArtifactStore(artifacts);
      const tools = buildContractTools({
        kanban: f.service,
        getCaller: () => ({ actor: 'd', boundTaskId: f.task.id }),
      });
      const request = tools.find(tool =>
        (tool as { name?: string }).name === 'kanban_request_tdd_revision')!;
      // A forged taskId must be rejected at the tool boundary: the identity is
      // never taken from the arguments.
      await expect(callTool(request, {
        taskId: 'other-task',
        failureEvidence: 'forged',
        candidate: { version: 1, planBody: {} },
        impact: 'forged',
        reason: 'forged',
      }, f.agent)).rejects.toThrow(/unexpected contract tool argument/);
    } finally {
      f.dispose();
    }
  });

  it('rejects forged task, role and plan arguments before execution', async () => {
    const f = await fixture();
    try {
      const tools = buildContractTools({
        kanban: f.service,
        getCaller: exec => {
          const session = (exec?.agent as { session?: { header?: { id?: unknown } } } | undefined)?.session;
          return session?.header?.id === `kbn-${f.task.id}`
            ? { actor: 'd', boundTaskId: f.task.id }
            : { actor: 'dt', boundTaskId: 'other-task' };
        },
      });
      const capture = tools.find(tool =>
        (tool as { name?: string }).name === 'kanban_capture_tdd_red')!;
      await expect(callTool(capture, {
        taskId: 'other-task',
        itemId: 'verify-item',
        selectedFiles: ['tests/example.test.ts'],
        failureExplanation: 'The assertion should fail before implementation.',
      }, f.agent)).rejects.toThrow(/unexpected|taskId/i);
    } finally {
      f.dispose();
    }
  });

  it('registers v2 contract tools on the D tool surface only through the real registry path', async () => {
    const f = await fixture();
    try {
      const root = new Context();
      root.provide('systemPrompt', { tools: () => () => {} } as never);
      new ToolRuntime(root);
      const ctx = { tools: root.tools, get: (name: string) => name === 'tools' ? root.tools : undefined };
      const agent = makeAgent(f.task.id) as ReturnType<typeof makeAgent> & { ctx?: Context };
      const scope = createScope(root, agent);
      agent.ctx = scope.ctx;
      root.provide('kanban', {
        installContractToolsForAgent: (role: string, target: Context, taskId: string, getCaller: () => unknown) => {
          if (role !== 'd') return;
          for (const tool of buildContractTools({
            kanban: f.service,
            getCaller: getCaller as never,
          })) target.tools.register(tool);
        },
      } as never);
      await installRoleTools(scope.ctx, 'd', {
        kanban: f.service,
        wiki: {} as WikiVaultClient,
        taskId: f.task.id,
      });
      (root.get('kanban') as {
        installContractToolsForAgent(role: string, ctx: Context, taskId: string, caller: () => unknown): void;
      }).installContractToolsForAgent('d', scope.ctx, f.task.id, () => ({ actor: 'd', boundTaskId: f.task.id }));
      const tool = root.tools.get('kanban_get_execution_contract', agent as never);
      expect(tool).toBeDefined();
      await scope.dispose();
    } finally {
      f.dispose();
    }
  });

  it('registers kanban_verify on D and keeps it off DT through the production provider adapter', async () => {
    const f = await fixture();
    try {
      const root = new Context();
      root.provide('systemPrompt', { tools: () => () => {} } as never);
      new ToolRuntime(root);
      const provider = Object.assign(Object.create(KanbanProvider.prototype), {
        service: f.service,
      }) as KanbanProvider;
      provider.installContractToolsForAgent('d', root, f.task.id, () => ({ actor: 'd', boundTaskId: f.task.id }));
      expect(root.tools.get('kanban_verify', makeAgent(f.task.id) as never)).toBeDefined();
      const dtRoot = new Context();
      dtRoot.provide('systemPrompt', { tools: () => () => {} } as never);
      new ToolRuntime(dtRoot);
      provider.installContractToolsForAgent('dt', dtRoot, f.task.id, () => ({ actor: 'dt', boundTaskId: f.task.id }));
      expect(dtRoot.tools.get('kanban_verify', makeAgent(f.task.id) as never)).toBeUndefined();
    } finally {
      f.dispose();
    }
  });

  it.each([
    ['v', []],
    ['p', []],
    ['pt', []],
    ['w', []],
    ['d', ['kanban_get_execution_contract', 'kanban_capture_tdd_red', 'kanban_request_tdd_revision', 'kanban_verify']],
    ['dt', ['kanban_get_execution_contract', 'kanban_dt_recheck']],
  ] as const)('keeps the V12 six-role contract-tool surface exact for %s', (role, allowed) => {
    const root = new Context();
    root.provide('systemPrompt', { tools: () => () => {} } as never);
    new ToolRuntime(root);
    const provider = Object.assign(Object.create(KanbanProvider.prototype), { service: {} as never }) as KanbanProvider;
    provider.installContractToolsForAgent(role, root, 'task-surface', () => ({ actor: role, boundTaskId: 'task-surface' }));
    const agent = makeAgent('task-surface') as unknown as never;
    const all = ['kanban_get_execution_contract', 'kanban_capture_tdd_red', 'kanban_dt_recheck', 'kanban_request_tdd_revision', 'kanban_verify'];
    for (const name of all) {
      const tool = root.tools.get(name, agent);
      if ((allowed as readonly string[]).includes(name)) expect(tool, role + ' should expose ' + name).toBeDefined();
      else expect(tool, role + ' must not expose ' + name).toBeUndefined();
    }
  });

  it('constructs a v2 production execution entry from the same persisted task and session', async () => {
    const ctx = new Context();
    const dir = mkdtempSync(join(tmpdir(), 'contract-tool-provider-'));
    try {
      const config = Config({ storageDir: join(dir, 'kanban') } as KanbanConfig);
      const configProvider = new ConfigProvider(ctx, config, dir);
      const provider = new KanbanProvider(ctx, config, configProvider);
      provider.setContractArtifactStore(new MemoryExecutionArtifacts());
      const detail = await provider.contractExecutionForTool({
        taskId: 'task-d',
        sessionId: 'kbn-task-d',
        agentCwd: null,
        action: 'd-gate',
      });
      const result = await detail.run({
        requestId: 'request-1',
        chainId: 'chain-1',
        taskId: 'task-d',
        itemId: 'item-1',
        origin: 'd-gate',
        expectedPolicyRef: { id: 'policy-1', revision: 1, digest: 'a'.repeat(64) },
        expectedPlanRef: { id: 'plan-1', revision: 1, digest: 'b'.repeat(64) },
        selectedFiles: ['tests/example.test.ts'],
      });
      expect(result).toMatchObject({ ok: false, kind: 'needs-evidence', code: 'task-binding-unavailable' });
      expect(config.storageDir).toContain(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when no reviewed artifact store is injected', async () => {
    const ctx = new Context();
    const dir = mkdtempSync(join(tmpdir(), 'contract-tool-no-store-'));
    try {
      const config = Config({ storageDir: join(dir, 'kanban') } as KanbanConfig);
      const configProvider = new ConfigProvider(ctx, config, dir);
      const provider = new KanbanProvider(ctx, config, configProvider);
      const execution = await provider.contractExecutionForTool({
        taskId: 'task-d',
        sessionId: 'kbn-task-d',
        agentCwd: null,
        action: 'd-gate',
      });
      const result = await execution.run({
        requestId: 'request-no-store',
        chainId: 'chain-1',
        taskId: 'task-d',
        itemId: 'item-1',
        origin: 'd-gate',
        expectedPolicyRef: { id: 'policy-1', revision: 1, digest: 'a'.repeat(64) },
        expectedPlanRef: { id: 'plan-1', revision: 1, digest: 'b'.repeat(64) },
        selectedFiles: ['tests/example.test.ts'],
      });
      expect(result).toMatchObject({
        ok: false,
        kind: 'needs-evidence',
        code: 'artifact-store-unavailable',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs approved D red capture through the host shell and persists the RunRecord', { timeout: 20_000 }, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'contract-tools-e2e-')));
    const repo = join(root, 'repo');
    mkdirSync(repo);
    const repoDir = realpathSync(repo);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', 'fixture');
    git(repo, 'config', 'user.email', 'fixture@example.invalid');
    mkdirSync(join(repo, 'tests'));
    writeFileSync(join(repo, 'tests', 'example.test.ts'), 'throw new Error("RED");\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({
      scripts: { test: 'node -e "console.error(\'AssertionError: RED\'); process.exit(1)"' },
    }, null, 2));
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'initial');

    const ctx = new Context();
    const data = join(root, 'dsh');
    const config = Config({
      storageDir: join(data, 'kanban'), contracts: { v2Admission: 'acceptance' },
    } as KanbanConfig);
    const configProvider = new ConfigProvider(ctx, config, data);
    let calls = 0;
    ctx.provide('shell' as never, {
      resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
      execute: async (spec: Record<string, unknown>) => {
        calls += 1;
        return {
          kill: () => true,
          result: async () => ({
            exitCode: 1, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
            stdout: { text: 'AssertionError: RED', truncated: false },
            stderr: { text: '', truncated: false },
          }),
        };
      },
    } as never);
    const provider = new KanbanProvider(ctx, config, configProvider);
    const acceptanceArtifacts = new MemoryExecutionArtifacts();
    provider.setContractArtifactStore(acceptanceArtifacts);
    const service = provider.service;
    try {
      const policyBody: PolicyBody = {
        repo: {
          repoDir, commonGitDir: join(repoDir, '.git'),
          baselineSha: git(repo, 'rev-parse', 'HEAD').trim(), targetBranch: 'main',
        },
        targets: [{ id: 'target-1', text: 'Red assertion', mandatory: true }],
        runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
        verificationRequirements: [{ targetId: 'target-1', layer: 'unit', method: 'automated', gapId: null }],
        exactFiles: [], gaps: [], featurePushRequired: false,
      };
      const policyRef = { id: 'policy-1', revision: 1, digest: canonicalDigest(policyBody) };
      const policy = {
        ref: policyRef, body: policyBody, previous: null, sourceRefs: ['approval-1'],
      } as const;
      const approval = {
        id: 'approval-1', requestId: 'approval-request-1', candidateDigest: policyRef.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir },
        decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: Date.now(),
      };
      const admitted = approvedPolicyAdmission(policy, approval);
      await persistFixtureAcceptanceDecision(service, admitted.v2Admission, acceptanceArtifacts);
      const chain = await service.createChain({
        title: 'production red',
        ownerSessionId: 'owner',
        workspaceDir: repoDir,
        v2Admission: admitted.v2Admission,
        approvedPolicy: admitted.approvedPolicy,
      }, 'human');
      const card = await service.createSpecCard(
        chain.id,
        { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' },
        'human',
        'main',
        { version: 1, mode: 'tdd', existingRunner: {
          runner: 'npm',
          command: ['npm', 'test'],
          source: 'package.json#scripts.test',
          testPattern: ['tests/**/*.test.ts'],
          evidence: ['package.json#scripts.test'],
        } },
        { ref: 'main', sha: git(repo, 'rev-parse', 'HEAD').trim() },
      );
      await service.addSpecCardAttachment(card.id, {
        name: 'repository', kind: 'file-prefetch', ref: repoDir,
      }, 'v');
      await service.approveSpecCard(card.id, 'human');
      const task = await createDownstreamFixtureTask(service, {
        chainId: chain.id,
        title: 'D',
        body: `TARGET_REPO=${repoDir}\nTARGET_BRANCH=main`,
        assignee: 'd',
        mode: 'execute',
      }, 'v');
      const worktree = (await startV2D(service, task.id, data, makeAgent(task.id))).worktreeDir;

      const sourceRef = 'analysis:red-test';
      const item: PlanBody['items'][number] = {
        id: 'item-red', obligationIds: ['obligation-red'], targetIds: ['target-1'],
        method: 'automated', layer: 'unit', runner: 'npm',
        argv: ['npm', 'test'], cwd: '.',
        sourceRefs: ['package.json'],
        selection: { kind: 'files', values: ['tests/example.test.ts'] },
        expectedAssertions: ['Executes the red test'],
        evidenceRequirements: ['raw stdout and stderr'], gapId: null,
      };
      const planBody: PlanBody = {
        policyRef, items: [item], constraintEvidence: [], artifactRefs: [],
        bootstrap: [], dependencies: [],
      };
      const planRef = { id: 'plan-1', revision: 1, digest: canonicalDigest(planBody) };
      const plan = {
        ref: planRef, body: planBody, previous: null, sourceRefs: ['package.json'],
      } as const;
      expect(validatePlan(planBody, policy)).toEqual({ ok: true, value: planBody });
    const proposalTask = await createDownstreamFixtureTask(service, {
      chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
    }, 'v');
    await service.appendContractEvent({
        type: 'contract/policy-approved', chainId: chain.id, policy: policy as never, approval,
    }, null);
    await service.appendContractEvent({
        type: 'contract/plan-proposed', chainId: chain.id, plan: plan as never,
        producerTaskId: proposalTask.id,
    }, proposalTask.id);
    await service.appendContractEvent({
        type: 'contract/plan-adopted', chainId: chain.id, planRef: planRef as never,
        expectedPolicyRef: policyRef as never, expectedPlanRef: null, basisRefs: ['pt-pass'],
        budgetSnapshot: { 'obligation-red': 5 },
        obligationBindings: [{
          itemId: item.id, obligationIds: item.obligationIds,
          basisRefs: ['approved-obligation'],
        }],
    }, null);
      expect(resolveContract(service.snapshotSync().contracts!, chain.id)).toMatchObject({
        ok: true, value: { plan: { ref: planRef } },
      });
      const mode = process.env.DSH_HOME;
      process.env.DSH_HOME = data;
      try {
        const tool = buildContractTools({
          kanban: service,
          getCaller: () => ({ actor: 'd', boundTaskId: task.id }),
          executionFor: input => provider.contractExecutionForTool(input),
          createRequestId: () => 'request-red-e2e',
        }).find(value => (value as { name?: string }).name === 'kanban_capture_tdd_red')!;
        const agent = makeAgent(task.id);
        (agent.session.header as Record<string, unknown>).cwd = worktree;
        const result = await callTool(tool, {
          itemId: item.id,
          selectedFiles: ['tests/example.test.ts'],
          failureExplanation: 'The assertion should fail before implementation.',
        }, agent) as { ok: true; value: { id: string; origin: string }; failureExplanation: string };
        expect(result).toMatchObject({
          ok: true,
          value: { origin: 'red-capture' },
          assessment: { category: 'expected-red', nextAction: expect.stringContaining('redRunRef') },
          failureExplanation: 'The assertion should fail before implementation.',
        });
        expect(calls).toBe(1);
        const persisted = service.snapshotSync();
        expect(persisted.events.filter(event => event.chainId === chain.id
          && event.kind.startsWith('contract/')).map(event => event.kind)).toEqual(expect.arrayContaining([
          'contract/run-requested', 'contract/run-checkpoint',
          'contract/run-recorded', 'contract/run-assessed',
        ]));
        expect(persisted.contracts?.runs.get(result.value.id)).toMatchObject({
          origin: 'red-capture',
          taskId: task.id,
          itemId: item.id,
          sessionId: `kbn-${task.id}`,
        });
        expect(persisted.contracts?.pendingRuns.get('request-red-e2e')).toMatchObject({ state: 'running' });
      } finally {
        if (mode === undefined) delete process.env.DSH_HOME;
        else process.env.DSH_HOME = mode;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('persists every source artifact once and marks a two-source snapshot complete', { timeout: 20_000 }, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'contract-tools-multi-source-')));
    const repo = join(root, 'repo');
    mkdirSync(repo);
    const repoDir = realpathSync(repo);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', 'fixture');
    git(repo, 'config', 'user.email', 'fixture@example.invalid');
    mkdirSync(join(repo, 'tests'));
    mkdirSync(join(repo, 'analysis'));
    writeFileSync(join(repo, 'tests', 'example.test.ts'), 'throw new Error("RED");\n');
    writeFileSync(join(repo, 'analysis', 'one.md'), 'First approved source\n');
    writeFileSync(join(repo, 'analysis', 'two.md'), 'Second approved source\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({
      scripts: { test: 'node -e "console.error(\'AssertionError: RED\'); process.exit(1)"' },
    }, null, 2));
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'initial');

    const ctx = new Context();
    const data = join(root, 'dsh');
    const config = Config({
      storageDir: join(data, 'kanban'), contracts: { v2Admission: 'acceptance' },
    } as KanbanConfig);
    const configProvider = new ConfigProvider(ctx, config, data);
    ctx.provide('shell' as never, {
      resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
      execute: async () => ({
        kill: () => true,
        result: async () => ({
          exitCode: 1, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
          stdout: { text: 'AssertionError: RED', truncated: false },
          stderr: { text: '', truncated: false },
        }),
      }),
    } as never);
    const provider = new KanbanProvider(ctx, config, configProvider);
    const acceptanceArtifacts = new MemoryExecutionArtifacts();
    provider.setContractArtifactStore(acceptanceArtifacts);
    const service = provider.service;
    try {
      const policyBody: PolicyBody = {
        repo: {
          repoDir, commonGitDir: null,
          baselineSha: git(repo, 'rev-parse', 'HEAD').trim(), targetBranch: 'main',
        },
        targets: [{ id: 'target-1', text: 'Both source-backed assertions', mandatory: true }],
        runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
        verificationRequirements: [{ targetId: 'target-1', layer: 'unit', method: 'automated', gapId: null }],
        exactFiles: [], gaps: [], featurePushRequired: false,
      };
      const policyRef = { id: 'policy-multi', revision: 1, digest: canonicalDigest(policyBody) };
      const policy = { ref: policyRef, body: policyBody, previous: null, sourceRefs: ['approval-multi'] };
      const approval = {
        id: 'approval-multi', requestId: 'approval-request-multi', candidateDigest: policyRef.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir },
        decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: Date.now(),
      };
      const admitted = approvedPolicyAdmission(policy, approval);
      await persistFixtureAcceptanceDecision(service, admitted.v2Admission, acceptanceArtifacts);
      const chain = await service.createChain({
        title: 'multi-source', ownerSessionId: 'owner',
        workspaceDir: repoDir,
        v2Admission: admitted.v2Admission,
        approvedPolicy: admitted.approvedPolicy,
      }, 'human');
      const card = await service.createSpecCard(
        chain.id,
        { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' },
        'human',
        'main',
        { version: 1, mode: 'tdd', existingRunner: {
          runner: 'npm',
          command: ['npm', 'test'],
          source: 'package.json#scripts.test',
          testPattern: ['tests/**/*.test.ts'],
          evidence: ['package.json#scripts.test'],
        } },
        { ref: 'main', sha: git(repo, 'rev-parse', 'HEAD').trim() },
      );
      await service.addSpecCardAttachment(card.id, {
        name: 'repository', kind: 'file-prefetch', ref: repoDir,
      }, 'v');
      await service.approveSpecCard(card.id, 'human');
      const task = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'D', body: `TARGET_REPO=${repoDir}\nTARGET_BRANCH=main`,
        assignee: 'd', mode: 'execute',
      }, 'v');
      const worktree = (await startV2D(service, task.id, data, makeAgent(task.id))).worktreeDir;
      const item: PlanBody['items'][number] = {
        id: 'item-multi', obligationIds: ['obligation-multi'], targetIds: ['target-1'],
        method: 'automated', layer: 'unit', runner: 'npm',
        argv: ['npm', 'test'], cwd: '.',
        sourceRefs: ['analysis/one.md', 'analysis/two.md'],
        selection: { kind: 'files', values: ['tests/example.test.ts'] },
        expectedAssertions: ['Executes both source-backed assertions'],
        evidenceRequirements: ['raw stdout and stderr'], gapId: null,
      };
      const planBody: PlanBody = {
        policyRef, items: [item], constraintEvidence: [], artifactRefs: [],
        bootstrap: [], dependencies: [],
      };
      const planRef = { id: 'plan-multi', revision: 1, digest: canonicalDigest(planBody) };
      const plan = {
        ref: planRef, body: planBody, previous: null,
        sourceRefs: ['analysis/one.md', 'analysis/two.md'],
      };
      await service.appendContractEvent({
        type: 'contract/policy-approved', chainId: chain.id, policy, approval,
      }, null);
      const producer = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      }, 'v');
      await service.appendContractEvent({
        type: 'contract/plan-proposed', chainId: chain.id, plan, producerTaskId: producer.id,
      }, producer.id);
      await service.appendContractEvent({
        type: 'contract/plan-adopted', chainId: chain.id, planRef,
        expectedPolicyRef: policyRef, expectedPlanRef: null, basisRefs: ['pt-pass'],
        budgetSnapshot: { 'obligation-multi': 5 },
        obligationBindings: [{
          itemId: item.id, obligationIds: item.obligationIds, basisRefs: ['approved-obligation'],
        }],
      }, null);

      const mode = process.env.DSH_HOME;
      process.env.DSH_HOME = data;
      try {
        let requestNumber = 0;
        const tool = buildContractTools({
          kanban: service,
          getCaller: () => ({ actor: 'd', boundTaskId: task.id }),
          executionFor: input => provider.contractExecutionForTool(input),
          createRequestId: () => `request-multi-source-${++requestNumber}`,
        }).find(value => (value as { name?: string }).name === 'kanban_capture_tdd_red')!;
        const agent = makeAgent(task.id);
        (agent.session.header as Record<string, unknown>).cwd = worktree;
        const result = await callTool(tool, {
          itemId: item.id,
          selectedFiles: ['tests/example.test.ts'],
          failureExplanation: 'Both source-backed assertions fail before implementation.',
        }, agent) as { ok: boolean; kind?: string; code?: string; nextAction?: string };
        expect(result).toEqual(expect.objectContaining({ ok: true }));
        const state = service.snapshotSync();
        const run = state.contracts?.runs.get(
          [...(state.contracts?.runs.values() ?? [])][0]!.id,
        )!;
        expect(run.before.inputCoverage).toBe('complete');
        expect(run.before.inputs).toHaveLength(3);
        expect(new Set(run.before.inputs.map(input => input.path)).size).toBe(3);

        const outside = join(root, 'outside-source.md');
        writeFileSync(outside, 'Outside source\n');
        unlinkSync(join(worktree, 'analysis', 'two.md'));
        symlinkSync(outside, join(worktree, 'analysis', 'two.md'));
        const rejected = await callTool(tool, {
          itemId: item.id,
          selectedFiles: ['tests/example.test.ts'],
          failureExplanation: 'A symlinked source must not become execution evidence.',
        }, agent) as { ok: boolean; kind?: string; code?: string };
        expect(rejected).toMatchObject({
          ok: false,
          kind: 'needs-evidence',
          code: 'worktree-binding-unverified',
        });
        expect([...(service.snapshotSync().contracts?.runs.values() ?? [])]).toHaveLength(1);
      } finally {
        if (mode === undefined) delete process.env.DSH_HOME;
        else process.env.DSH_HOME = mode;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes the production execution factory from task setup into the real D tool registry', async () => {
    const f = await fixture();
    const contract = contractFixture();
    const item = contract.item;
    const policy = { ...contract.policy, body: {
      ...contract.policy.body,
      repo: { ...contract.policy.body.repo, repoDir: f.dir },
    } };
    const policyRef = { ...contract.policy.ref, digest: canonicalDigest(policy.body) };
    const approvedPolicy = { ...policy, ref: policyRef };
    const planBody = { ...contract.plan.body, policyRef };
    const plan = {
      ...contract.plan,
      ref: { ...contract.plan.ref, digest: canonicalDigest(planBody) },
      body: planBody,
    };
    const approval = {
      ...contract.index.approvals.values().next().value!,
      candidateDigest: policyRef.digest,
      context: { ...contract.index.approvals.values().next().value!.context, repoDir: f.dir },
    };
    await f.service.appendContractEvent({
      type: 'contract/policy-approved', chainId: f.chain.id, policy: approvedPolicy, approval,
    }, null);
    const producer = await createDownstreamFixtureTask(f.service, {
      chainId: f.chain.id, title: 'P producer', assignee: 'p', mode: 'openspec',
    }, 'v');
    await f.service.appendContractEvent({
      type: 'contract/plan-proposed', chainId: f.chain.id, plan,
      producerTaskId: producer.id,
    }, producer.id);
    await f.service.appendContractEvent({
      type: 'contract/plan-adopted', chainId: f.chain.id, planRef: plan.ref,
      expectedPolicyRef: policyRef, expectedPlanRef: null, basisRefs: ['fixture-basis'],
      budgetSnapshot: { [item.obligationIds[0]!]: 5 },
      obligationBindings: [{
        itemId: item.id, obligationIds: item.obligationIds, basisRefs: ['fixture-basis'],
      }],
    }, null);
    expect(resolveContract(f.service.snapshotSync().contracts!, f.chain.id))
      .toMatchObject({ ok: true, value: { plan: { ref: plan.ref } } });
    const root = new Context();
    root.provide('systemPrompt', { tools: () => () => {} } as never);
    new ToolRuntime(root);
    const base = makeAgent(f.task.id);
    const agent = {
      ...base,
      ctx: undefined as Context | undefined,
      session: {
        ...base.session,
        append: () => {},
      },
    };
    const scope = createScope(root, agent);
    agent.ctx = scope.ctx;
    let requested: unknown = null;
    const provider = {
      contractExecutionForTool(input: unknown) {
        requested = input;
        return { run: async () => ({ ok: false, kind: 'needs-evidence', code: 'fixture-stop' }) };
      },
    };
    Object.assign(provider, {
      service: f.service,
      installContractToolsForAgent: KanbanProvider.prototype.installContractToolsForAgent,
    });
    root.provide('shell' as never, {
      resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
      execute: async () => ({
        kill: () => true,
        result: async () => ({
          exitCode: 1, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
          stdout: { text: 'AssertionError: RED', truncated: false },
          stderr: { text: '', truncated: false },
        }),
      }),
    } as never);
    root.provide('kanban', provider as never);
    root.provide('agentPresets', { mount: async () => {} } as never);
    await root.serial(scopeTarget(agent, agent) as never, 'agent/created', { agent, source: 'fresh' } as never);
    const setup = createTaskSetup(
      {
        ctx: root,
        kanban: f.service,
        wiki: {} as WikiVaultClient,
        configProvider: {
          mode: 'remote',
          getEffective: () => ({ wikiVault: { pagePrefix: 'projects/' } }),
        } as never,
      },
      {
        task: f.task,
        taskId: f.task.id,
        isDExecute: true,
        dRepo: '/approved/repo',
        sessionCwd: '/chain/workspace',
      },
    );
    try {
      await setup(scope.ctx, agent);
      const tool = root.tools.get('kanban_capture_tdd_red', agent as never) as unknown as {
        execute: (args: unknown, exec: unknown) => Promise<unknown>;
      };
      expect(tool).toBeDefined();
      const result = await tool.execute({
        itemId: item.id,
        selectedFiles: item.selection.values,
        failureExplanation: 'RED',
      }, { agent, signal: new AbortController().signal });
      expect(result).toEqual({
        ok: false, kind: 'needs-evidence', code: 'fixture-stop',
      });
      expect(requested).toMatchObject({
        taskId: f.task.id,
        sessionId: `kbn-${f.task.id}`,
        action: 'red-capture',
      });
    } finally {
      await scope.dispose();
      f.dispose();
      await contract.dispose();
    }
  });
});
