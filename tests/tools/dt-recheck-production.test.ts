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
import { KanbanProvider } from '../../src/services/kanban-provider.js';
import { prepareDeliveryWorktree } from '../../src/services/delivery-worktree.js';
import { installRoleTools } from '../../src/roles/toolsets.js';
import { buildContractTools } from '../../src/tools/contract-tools.js';
import type { WikiVaultClient } from '../../src/wiki/wiki-vault-client.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { applyContractEvent, emptyContractIndex } from '../../src/domain/contract-projection.js';
import { validatePlan } from '../../src/domain/contract-policy.js';
import { resolveContract } from '../../src/domain/contract-policy.js';
import type { PlanBody, PolicyBody } from '../../src/domain/execution-contract.js';
import { createTaskSetup } from '../../src/dispatcher/runner-setup.js';
import { markRoleComposition } from '../../src/dispatcher/session-identity.js';
import {
  admittedV2Service,
  approvedPolicyAdmission,
  createDownstreamFixtureTask,
  persistFixtureAcceptanceDecision,
  seedControlledV2Chain,
} from '../helpers/v2-admission-fixture.js';

import { spawn } from 'node:child_process';
import { resolveCaller } from '../../src/tools/tool-caller.js';

type DeliveryAnchorInfo = { worktreeDir: string; branch: string };

/**
 * Opens a V2 runtime attempt. A D execute task must own a persisted delivery
 * worktree anchor before the attempt can start, so the anchor is prepared and
 * bound while the attempt is still reserved. Reviewer tasks need no anchor.
 */
async function startV2D(service: KanbanService, taskId: string, storageDir: string): Promise<DeliveryAnchorInfo | null> {
  const state = service.snapshotSync();
  const task = state.tasks.get(taskId);
  if (!task) throw new Error(`missing D task ${taskId}`);
  const target = { kind: 'task' as const, chainId: task.chainId, taskId };
  const round = await service.openRuntimeRound(target);
  const identity = await service.reserveRuntimeAttempt(target, round.id);
  let delivery: DeliveryAnchorInfo | null = null;
  if (task.assignee === 'd' && task.mode === 'execute') {
    const active = state.contracts?.active.get(task.chainId);
    const policy = active
      ? state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`)
      : undefined;
    if (!policy) throw new Error(`missing approved policy for ${taskId}`);
    const baseSha = task.reworkOfTaskId
      ? state.handoffs.get(task.reworkOfTaskId)?.metadata?.['commit_hash']
      : policy.body.repo.baselineSha;
    if (typeof baseSha !== 'string') throw new Error('missing approved D base');
    const anchor = await prepareDeliveryWorktree({
      chainId: task.chainId,
      taskId,
      repoDir: policy.body.repo.repoDir,
      chainWorkspaceDir: policy.body.repo.repoDir,
      storageDir,
      baseSha,
      sourceTaskId: task.reworkOfTaskId,
    });
    await service.bindRuntimeDeliveryAnchor(identity, anchor);
    delivery = { worktreeDir: anchor.worktreeDir, branch: anchor.branch };
  }
  await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
    roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
  });
  return delivery;
}

describe('production DT recheck', () => {
  it.each(['passing', 'failing', 'late', 'restart-pending', 'canceled', 'changed-during-run', 'unapproved-pattern', 'approved-pattern', 'unbounded-discovery'] as const)('records a %s DT recheck without consuming GREEN capacity', { timeout: 20_000 }, async (outcome) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'contract-tools-e2e-')));
    const repo = join(root, 'repo');
    const anchorStorage = join(root, 'anchor-storage');
    mkdirSync(repo);
    const repoDir = realpathSync(repo);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', 'fixture');
    git(repo, 'config', 'user.email', 'fixture@example.invalid');
    mkdirSync(join(repo, 'tests'));
    writeFileSync(join(repo, 'tests', 'example.test.ts'), 'throw new Error("RED");\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({
      scripts: { test: outcome === 'failing'
        ? 'node -e "console.error(\'AssertionError: RED\'); process.exit(1)"'
        : (outcome === 'late' || outcome === 'restart-pending' || outcome === 'canceled' || outcome === 'changed-during-run') ? 'node -e "setTimeout(() => console.log(\'Tests: 1 passed\'), 1000)"'
          : 'node -e "console.log(\'Tests: 1 passed\')"' },
    }, null, 2));
    git(repo, 'add', 'package.json', 'tests/example.test.ts');
    git(repo, 'commit', '-m', 'initial');

    const ctx = new Context();
    const data = join(root, 'dsh');
    const config = Config({
      storageDir: join(data, 'kanban'), contracts: { v2Admission: 'acceptance' },
    } as KanbanConfig);
    const configProvider = new ConfigProvider(ctx, config, data);
    let shellStarts = 0;
    // Interleave cancellation/restart with a real host execution, not a wall-clock guess.
    let notifyStarted!: () => void;
    const started = new Promise<void>(resolve => { notifyStarted = resolve; });
    let release!: () => void;
    const interleaved = ['late', 'restart-pending', 'canceled', 'changed-during-run'].includes(outcome);
    const releaseResult = new Promise<void>(resolve => { release = resolve; if (!interleaved) resolve(); });
    let hostAbortSeen = false;
    ctx.provide('shell' as never, {
      resolve: (request: Record<string, unknown>) => request,
      execute: async (spec: Record<string, unknown>) => {
        shellStarts++;
        const child = spawn(String(spec.command), { cwd: String(spec.workdir), shell: true });
        const signal = spec.signal as AbortSignal | undefined;
        const abort = () => { hostAbortSeen = true; child.kill(); };
        if (signal?.aborted) abort();
        else signal?.addEventListener('abort', abort, { once: true });
        let stdout = ''; let stderr = '';
        child.stdout?.on('data', chunk => { stdout += String(chunk); });
        child.stderr?.on('data', chunk => { stderr += String(chunk); });
        const result = new Promise<Record<string, unknown>>((resolve, reject) => {
          child.once('error', reject);
          child.once('close', (exitCode, processSignal) => {
            signal?.removeEventListener('abort', abort);
            resolve({
              exitCode, signal: processSignal, timedOut: false, aborted: hostAbortSeen, timeoutMs: 60_000,
              stdout: { text: stdout, truncated: false }, stderr: { text: stderr, truncated: false },
            });
          });
        });
        return { kill: () => child.kill(), result: async () => { await releaseResult; return result; } };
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
      const delivery = await startV2D(service, task.id, anchorStorage);
      if (!delivery) throw new Error('missing D delivery anchor');
      const worktree = realpathSync(delivery.worktreeDir);

      const sourceRef = 'analysis:red-test';
      const item: PlanBody['items'][number] = {
        id: 'item-red', obligationIds: ['obligation-red'], targetIds: ['target-1'],
        method: 'automated', layer: 'unit', runner: 'npm',
        argv: ['npm', 'test'], cwd: '.',
        sourceRefs: ['package.json'],
        selection: outcome === 'unbounded-discovery'
          ? { kind: 'discovery', values: [] }
          : outcome === 'unapproved-pattern' || outcome === 'approved-pattern'
            ? { kind: 'patterns', values: [outcome === 'unapproved-pattern' ? 'tests/**/*.spec.ts' : 'tests/**/*.test.ts'] }
            : { kind: 'files', values: ['tests/example.test.ts'] },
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
      const store = (service as unknown as { store: FileEventStore }).store;
      await store.append({ chainId: chain.id, taskId: task.id, kind: 'task/completed', author: 'system', at: Date.now(),
        payload: { summary: 'fixture delivery', completedAt: Date.now(), metadata: {
          worktree_dir: realpathSync(worktree), branch: delivery.branch,
          commit_hash: git(worktree, 'rev-parse', 'HEAD').trim(),
        } } });
      await service.snapshot();
      const dt = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'DT', assignee: 'dt', mode: 'review-impl', parents: [task.id],
      }, 'v');
      await startV2D(service, dt.id, anchorStorage);
      const agent = { id: dt.sessionId, session: { header: { id: dt.sessionId, cwd: repoDir, agentPreset: 'kanban-dt' } } };
      const tool = buildContractTools({
        kanban: service,
        getCaller: exec => resolveCaller(exec!, dt.id),
        executionFor: input => provider.contractExecutionForTool(input),
        createRequestId: () => 'dt-recheck-production-request',
      }).find(value => (value as { name?: string }).name === 'kanban_dt_recheck')!;
      const execute = (tool as unknown as { execute: (args: unknown, exec: unknown) => Promise<unknown> }).execute;
      const args = {
        itemId: item.id, selectedFiles: ['tests/example.test.ts'], doubt: 'Validate assertion in the delivered worktree',
      };
      const budgetBefore = service.currentGreenFailureBudget(chain.id, 'obligation-red');
      expect(budgetBefore).toEqual({ count: 0, limit: 5, reservedCount: 0 });
      if (outcome === 'unapproved-pattern' || outcome === 'unbounded-discovery') {
        const rejected = await execute(args, { agent, signal: new AbortController().signal });
        expect(rejected).toMatchObject({ ok: false, code: 'selected-files-unverified', nextAction: expect.stringMatching(/selectedFiles.*kanban_get_execution_contract.*Retry only.*Stop/i) });
        expect(shellStarts).toBe(0);
        expect(service.snapshotSync().contracts?.pendingRuns.has('dt-recheck-production-request')).toBe(false);
        expect([...service.snapshotSync().contracts!.runs.values()]
          .some(run => run.requestId === 'dt-recheck-production-request')).toBe(false);
        return;
      }
      await expect(execute(args, { agent: { ...agent, session: { header: { ...agent.session.header, id: 'kbn-forged' } } } }))
        .rejects.toThrow('host session is not bound to this task');
      if (outcome === 'passing') {
        // The P checklist copy in the delivery worktree is untracked by design;
        // it is not part of the delivered commit and must not invalidate the
        // targeted re-verification.
        mkdirSync(join(worktree, 'openspec', 'changes', 'a'), { recursive: true });
        writeFileSync(join(worktree, 'openspec', 'changes', 'a', 'tasks.md'), '- [ ] verified\n');
      }
      const controller = new AbortController();
      const unsubscribe = service.subscribe(() => {
        if (service.snapshotSync().contracts?.pendingRuns.get('dt-recheck-production-request')?.state === 'running') notifyStarted();
      });
      const executionPromise = execute(args, { agent, signal: controller.signal });
      if (interleaved) {
        await Promise.race([started, executionPromise.then(result => {
          throw new Error('DT recheck ended before its running checkpoint: ' + JSON.stringify(result));
        })]).finally(unsubscribe);
        expect(service.snapshotSync().contracts?.pendingRuns.get('dt-recheck-production-request')?.state).toBe('running');
        const identity = service.currentDtRecheckRuntimeIdentityForTask(dt.id, dt.sessionId)!;
        expect(identity).toBeTruthy();
        if (outcome === 'changed-during-run') {
          // A tracked change during the review invalidates the binding. An
          // untracked file — the P checklist copy — is not part of the
          // delivered commit and does not.
          writeFileSync(join(worktree, 'tests', 'example.test.ts'), 'changed while review ran\n');
        } else if (outcome === 'canceled') {
          controller.abort();
        } else if (outcome === 'late') {
          await service.interruptRuntime(identity, {
            id: 'late-test-interruption', identity, target: identity.target, code: 'host-interrupted',
            category: 'session-protocol', source: 'host', confidence: 'verified', detail: 'test interruption', evidenceRefs: [],
          });
        } else {
          const reopened = new KanbanService(new FileEventStore(config.storageDir));
          const pending = reopened.snapshotSync().contracts!.pendingRuns.get('dt-recheck-production-request')!;
          const other = await createDownstreamFixtureTask(reopened, {
            chainId: chain.id, title: 'different reviewer', assignee: 'dt', mode: 'review-impl', parents: [task.id],
          }, 'v');
          await startV2D(reopened, other.id, anchorStorage);
          const otherIdentity = reopened.currentDtRecheckRuntimeIdentityForTask(other.id, other.sessionId)!;
          await expect(reopened.appendContractEvent({
            type: 'contract/run-checkpoint', chainId: chain.id, pending: { ...pending, state: 'interrupted' },
          }, other.id, { identity: otherIdentity, requestId: 'dt-recheck-production-request' }))
            .rejects.toThrow('runtime contract result does not belong to its guarded request');
          const resumedTool = buildContractTools({
            kanban: reopened, getCaller: exec => resolveCaller(exec!, dt.id),
            executionFor: async input => {
              const { createContractProductionExecution } = await import('../../src/services/contract-production.js');
              return createContractProductionExecution({ service: reopened, ctx, artifacts: acceptanceArtifacts, timeoutMs: () => 60_000 }, input);
            },
            createRequestId: () => 'dt-recheck-production-request',
          }).find(value => (value as { name?: string }).name === 'kanban_dt_recheck')!;
          const resume = (resumedTool as unknown as { execute: (args: unknown, exec: unknown) => Promise<unknown> }).execute;
          expect(await resume(args, { agent, signal: new AbortController().signal })).toMatchObject({ ok: false, code: 'run-interrupted', nextAction: expect.stringMatching(/reconcile.*Retry only.*Stop/i) });
          expect(reopened.snapshotSync().contracts?.pendingRuns.get('dt-recheck-production-request')?.state).toBe('interrupted');
          release();
          const interruptedResult = await executionPromise;
          expect(interruptedResult).toMatchObject({ ok: false, code: 'run-record-cas-failed' });
          await reopened.snapshot();
          expect([...reopened.snapshotSync().contracts!.runs.values()].some(run => run.requestId === 'dt-recheck-production-request')).toBe(false);
          expect(reopened.currentGreenFailureBudget(chain.id, 'obligation-red')).toEqual(budgetBefore);
          expect(shellStarts).toBe(1);
          return;
        }
      }
      if (!interleaved) unsubscribe();
      release();
      const result = await executionPromise;
      if (outcome === 'changed-during-run') {
        expect(result).toMatchObject({ ok: false, code: 'post-run-binding-unverified' });
        expect(service.snapshotSync().contracts?.pendingRuns.get('dt-recheck-production-request')?.state).toBe('interrupted');
        expect(service.snapshotSync().contracts!.runs.size).toBe(0);
        expect(service.currentGreenFailureBudget(chain.id, 'obligation-red')).toEqual(budgetBefore);
        expect(shellStarts).toBe(1);
        return;
      }
      if (!(result as { ok: boolean }).ok) throw new Error(JSON.stringify(result));
      expect(result).toMatchObject({ ok: true, value: { taskId: dt.id, sessionId: dt.sessionId, origin: 'dt-recheck', cwd: worktree } });
      const state = service.snapshotSync();
      expect(state.contracts?.pendingRuns.get('dt-recheck-production-request')?.state).toBe('running');
      expect(state.runtime.dtRecheckRunBindings.get('dt-recheck-production-request')?.identity.target).toMatchObject({ taskId: dt.id, chainId: chain.id });
      expect(state.runtime.qualityRunBindings.has('dt-recheck-production-request')).toBe(false);
      expect([...state.contracts!.failureLedger.values()]).toHaveLength(0);
      const record = (result as { value: { id: string; process: { aborted: boolean } } }).value;
      const assessment = [...state.contracts!.assessments.values()].find(value => value.runId === record.id);
      expect(assessment?.category).toBe(outcome === 'failing' ? 'true-test-failure' : outcome === 'canceled' ? 'infrastructure' : 'satisfied');
      expect(result).toMatchObject({ assessment: { category: assessment!.category, runRef: 'run:' + record.id,
        nextAction: expect.stringContaining(outcome === 'failing' ? 'finding' : outcome === 'canceled' ? 'restore' : 'review') } });
      if (outcome === 'canceled') {
        expect(hostAbortSeen).toBe(true);
        expect(record.process.aborted).toBe(true);
      }
      expect(service.currentGreenFailureBudget(chain.id, 'obligation-red')).toEqual(budgetBefore);
      await service.snapshot();
      expect(service.snapshotSync().runtime.dtRecheckRunBindings.get('dt-recheck-production-request')?.deliveryTaskId).toBe(task.id);
      const restarted = new KanbanService(new FileEventStore(config.storageDir));
      expect(restarted.snapshotSync().runtime.dtRecheckRunBindings.get('dt-recheck-production-request')?.identity.target)
        .toMatchObject({ taskId: dt.id, chainId: chain.id });
      const restartTool = buildContractTools({
        kanban: restarted,
        getCaller: exec => resolveCaller(exec!, dt.id),
        executionFor: async input => {
          const { createContractProductionExecution } = await import('../../src/services/contract-production.js');
          return createContractProductionExecution({ service: restarted, ctx, artifacts: acceptanceArtifacts, timeoutMs: () => 60_000 }, input);
        },
        createRequestId: () => 'dt-recheck-production-request',
      }).find(value => (value as { name?: string }).name === 'kanban_dt_recheck')!;
      const restartExecute = (restartTool as unknown as { execute: (args: unknown, exec: unknown) => Promise<unknown> }).execute;
      const replay = await restartExecute(args, { agent, signal: new AbortController().signal });
      expect(replay).toMatchObject(outcome === 'passing' || outcome === 'approved-pattern'
        ? { ok: true, value: { id: record.id, taskId: dt.id, sessionId: dt.sessionId } }
        : { ok: false, code: outcome === 'late' ? 'execution-origin-untrusted' : 'existing-run-requires-new-request' });
      expect(shellStarts).toBe(1);
      expect(service.currentGreenFailureBudget(chain.id, 'obligation-red')).toEqual(budgetBefore);
      const extraD = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'ambiguous D', assignee: 'd', mode: 'execute',
      }, 'v');
      await seedControlledV2Chain(store, { id: `other-${outcome}`, title: 'other chain', ownerSessionId: 'owner' });
      await service.snapshot();
      const otherD = await createDownstreamFixtureTask(service, {
        chainId: `other-${outcome}`, title: 'foreign D', assignee: 'd', mode: 'execute',
      }, 'v');
      for (const [label, parents] of [
        ['ambiguous', [task.id, extraD.id]],
        ['cross-chain', [task.id, otherD.id]],
        ['missing', [task.id, 'missing-task']],
      ] as const) {
        const reviewer = await createDownstreamFixtureTask(service, {
          chainId: chain.id, title: label, assignee: 'dt', mode: 'review-impl', parents: [...parents],
        }, 'v');
        await startV2D(service, reviewer.id, anchorStorage);
        const rejectedTool = buildContractTools({
          kanban: service,
          getCaller: exec => resolveCaller(exec!, reviewer.id),
          executionFor: input => provider.contractExecutionForTool(input),
          createRequestId: () => `dt-rejected-${label}`,
        }).find(value => (value as { name?: string }).name === 'kanban_dt_recheck')!;
        const reviewerAgent = { session: { header: { id: reviewer.sessionId, cwd: repoDir, agentPreset: 'kanban-dt' } } };
        const reject = (rejectedTool as unknown as { execute: (args: unknown, exec: unknown) => Promise<unknown> }).execute;
        expect(await reject(args, { agent: reviewerAgent, signal: new AbortController().signal }))
          .toMatchObject({ ok: false, code: 'review-delivery-unavailable', nextAction: expect.stringMatching(/same-chain D.*kanban_chain.*Retry only.*Stop/i) });
        expect(service.snapshotSync().runtime.dtRecheckRunBindings.has(`dt-rejected-${label}`)).toBe(false);
      }
      if (outcome === 'passing' || outcome === 'approved-pattern') {
        ctx.provide('systemPrompt', { tools: () => () => {} } as never);
        ctx.provide('agentPresets', { mount: async () => {} } as never);
        new ToolRuntime(ctx);
        const runtimeAgent = {
          ...agent,
          ctx: undefined as Context | undefined,
          session: { ...agent.session, append: () => {} },
        };
        const scope = createScope(ctx, runtimeAgent);
        runtimeAgent.ctx = scope.ctx;
        try {
          await ctx.serial(scopeTarget(runtimeAgent, runtimeAgent) as never, 'agent/created', {
            agent: runtimeAgent, source: 'fresh',
          } as never);
          const setup = createTaskSetup({
            ctx, kanban: service, wiki: {} as WikiVaultClient,
            configProvider: {
              mode: 'remote',
              getEffective: () => ({ wikiVault: { pagePrefix: 'projects/' } }),
            } as never,
          }, {
            task: dt, taskId: dt.id, isDExecute: false, dRepo: repoDir, sessionCwd: repoDir,
          });
          await setup(scope.ctx, runtimeAgent);
          const registered = await ctx.tools.execute({
            name: 'kanban_dt_recheck', arguments: args, agent: runtimeAgent,
            callId: 'registered-dt-recheck', signal: new AbortController().signal,
          } as never);
          expect(registered, JSON.stringify(registered)).toMatchObject({
            isError: false,
            value: { ok: true, value: { taskId: dt.id, sessionId: dt.sessionId, origin: 'dt-recheck', cwd: worktree } },
          });
          expect(shellStarts).toBe(2);
          expect(service.currentGreenFailureBudget(chain.id, 'obligation-red')).toEqual(budgetBefore);
        } finally {
          await scope.dispose();
        }
      }
      writeFileSync(join(worktree, 'tests', 'example.test.ts'), 'tampered after delivery\n');
      expect(await execute(args, { agent, signal: new AbortController().signal }))
        .toMatchObject({ ok: false, code: 'worktree-binding-unverified' });
      expect(shellStarts).toBe(outcome === 'passing' || outcome === 'approved-pattern' ? 2 : 1);
      expect(service.currentGreenFailureBudget(chain.id, 'obligation-red')).toEqual(budgetBefore);
    } finally {
      release();
      // The test's temporary directory is owned by the isolated TMPDIR.
      rmSync(anchorStorage, { recursive: true, force: true });
    }
  });
});
