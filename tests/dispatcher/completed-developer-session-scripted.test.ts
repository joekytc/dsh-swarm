import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import type { JsonSchemaNode } from '@deepseek-ai/dsh-tools';
import { Config, type KanbanConfig } from '../../src/config.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { runtimeAttemptKey } from '../../src/domain/runtime-execution.js';
import { markRoleComposition } from '../../src/dispatcher/session-identity.js';
import { createTaskSetup } from '../../src/dispatcher/runner-setup.js';
import { ConfigProvider } from '../../src/services/config-provider.js';
import { prepareDeliveryWorktree } from '../../src/services/delivery-worktree.js';
import { KanbanProvider } from '../../src/services/kanban-provider.js';
import { buildContractTools } from '../../src/tools/contract-tools.js';
import { approvedPolicyAdmission, persistFixtureAcceptanceDecision } from '../helpers/v2-admission-fixture.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { canonicalDigest, type PlanBody, type PolicyBody } from '../../src/domain/execution-contract.js';

// The model decisions below are scripted, not produced by a real LLM. The D gate,
// its GREEN run and the completion tool are the production ones; only the host
// session adapter is minimal.
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function createRegisteredFixtureRepo(root: string): string {
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'fixture');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  mkdirSync(join(repo, 'tests'));
  writeFileSync(join(repo, 'tests', 'a.test.ts'), 'assert(true);\n');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'baseline');
  return repo;
}

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

describe('completed developer session with scripted model output', () => {
  it('D completes through the production gate and stays read-only afterwards', { timeout: 90_000 }, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'completed-d-session-')));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const repo = createRegisteredFixtureRepo(root);
    const ctx = new Context();
    let shellCalls = 0;
    ctx.provide('shell' as never, {
      resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
      execute: async () => {
        const red = shellCalls++ === 0;
        return {
          kill: () => true,
          result: async () => ({
            exitCode: red ? 1 : 0, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
            stdout: { text: red ? 'AssertionError: expected the new assertion to fail' : 'Tests: 1 passed', truncated: false },
            stderr: { text: '', truncated: false },
          }),
        };
      },
    } as never);
    const storage = join(root, 'dsh');
    const config = Config({ storageDir: join(storage, 'kanban'), contracts: { v2Admission: 'acceptance' } } as KanbanConfig);
    const configProvider = new ConfigProvider(ctx, config, storage);
    const provider = new KanbanProvider(ctx, config, configProvider);
    const service = provider.service;
    const baseline = git(repo, 'rev-parse', 'HEAD').trim();
    const artifacts = new MemoryExecutionArtifacts();
    provider.setContractArtifactStore(artifacts);
    const policyBody: PolicyBody = {
      repo: { repoDir: repo, commonGitDir: null, baselineSha: baseline, targetBranch: 'main' },
      targets: [{ id: 'target-a', text: 'Preserve behavior', mandatory: true }],
      runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
      verificationRequirements: [{ targetId: 'target-a', layer: 'unit', method: 'automated', gapId: null }],
      exactFiles: ['tests/a.test.ts'], gaps: [], featurePushRequired: false,
    };
    const policyRef = { id: 'policy-a', revision: 1, digest: canonicalDigest(policyBody) };
    const policy = { ref: policyRef, body: policyBody, previous: null, sourceRefs: ['approval-a'] };
    const approval = { id: 'approval-a', requestId: 'approval-request-a', candidateDigest: policyRef.digest,
      context: { kind: 'planning' as const, sessionId: 'owner', repoDir: repo },
      decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 1 };
    const admitted = approvedPolicyAdmission(policy, approval);
    await persistFixtureAcceptanceDecision(service, admitted.v2Admission, artifacts);
    const chain = await service.createChain({ title: 'D session', ownerSessionId: 'owner', workspaceDir: repo, v2Admission: admitted.v2Admission,
      approvedPolicy: admitted.approvedPolicy }, 'human');
    const card = await service.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [],
      impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
    await service.addSpecCardAttachment(card.id, { name: 'approved repository', kind: 'file-prefetch', ref: repo }, 'v');
    await service.approveSpecCard(card.id, 'human');
    const planBody: PlanBody = {
      policyRef,
      items: [{
        id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a'], method: 'automated',
        layer: 'unit', runner: 'npm', argv: ['test', '--', 'tests/a.test.ts'], cwd: '.',
        sourceRefs: ['tests/a.test.ts'], selection: { kind: 'files', values: ['tests/a.test.ts'] },
        expectedAssertions: ['Preserves behavior'], evidenceRequirements: ['Complete report'], gapId: null,
      }],
      constraintEvidence: [], artifactRefs: [], bootstrap: [], dependencies: [],
    };
    const plan = await seedTask(service, { chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec' });
    await service.claimTask(plan.id, 'system');
    const planRef = { id: 'plan-' + plan.id, revision: 1, digest: canonicalDigest(planBody) };
    mkdirSync(join(repo, 'openspec', 'changes', 'a'), { recursive: true });
    writeFileSync(join(repo, 'openspec', 'changes', 'a', 'tasks.md'), '- [ ] Preserve behavior for target-a <!-- dsh-task:1.1 -->\n');
    const riskReason = 'All six risks are clear and low-risk conditions hold.';
    await service.completeTask(plan.id, { summary: 'plan ready', completedAt: Date.now(), metadata: {
      artifacts_path: join(repo, 'openspec', 'changes', 'a'),
      pt_decision: { needed: false, reason: riskReason },
      checklist_contract: { checklistContractVersion: 1 as const,
        artifactsPath: join(repo, 'openspec', 'changes', 'a'),
        tasksPath: join(repo, 'openspec', 'changes', 'a', 'tasks.md') },
      execution_plan: planBody,
      pt_risk: { policyRef, planRef, items: ['security-data', 'shared-contract', 'state-concurrency',
        'runtime-impact', 'unit-coupling', 'verification'].map(key => ({ key, status: 'clear' as const,
          materialUnknown: false, basisRefs: [`fact-${key}`], reason: `${key} was checked against the approved scope` })),
        lowRisk: { goalClear: true, localized: true, noSharedImpact: true, verificationSufficient: true,
          noImportantUnknown: true, reason: riskReason } },
    } }, 'p', { boundTaskId: plan.id });
    const d = await seedTask(service, { chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute',
      body: `TARGET_REPO=${repo}`, parents: [plan.id] });
    const target = { kind: 'task' as const, chainId: chain.id, taskId: d.id };
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    const anchor = await prepareDeliveryWorktree({ chainId: chain.id, taskId: d.id, repoDir: repo,
      chainWorkspaceDir: repo, storageDir: join(root, 'delivery-storage'), baseSha: baseline, sourceTaskId: null });
    await service.bindRuntimeDeliveryAnchor(identity, anchor);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });

    const redTool = buildContractTools({ kanban: service,
      getCaller: () => ({ actor: 'd', boundTaskId: d.id }),
      executionFor: input => provider.contractExecutionForTool(input),
      createRequestId: () => 'request-red-d-session' })
      .find(tool => (tool as { name?: string }).name === 'kanban_capture_tdd_red')!;
    const redResult = await (redTool as { execute(args: unknown, exec?: unknown): Promise<unknown> }).execute({
      itemId: 'item-a', selectedFiles: ['tests/a.test.ts'],
      failureExplanation: 'The assertion should fail before implementation.',
    }, { agent: dAgent(d.id, anchor.worktreeDir), signal: new AbortController().signal }) as { ok: boolean; value: { id: string } };
    expect(redResult, JSON.stringify(redResult)).toMatchObject({ ok: true });
    const redRunId = redResult.value.id;
    const active = service.snapshotSync().contracts!.active.get(chain.id)!;
    const execution = await provider.contractExecutionForTool({ taskId: d.id, sessionId: d.sessionId,
      agentCwd: anchor.worktreeDir, action: 'd-gate' });
    const green = await execution.run({ requestId: 'request-green-d-session', chainId: chain.id, taskId: d.id,
      itemId: 'item-a', origin: 'd-gate', expectedPolicyRef: active.policyRef,
      expectedPlanRef: active.planRef!, selectedFiles: ['tests/a.test.ts'] });
    await execution.dispose();
    expect(green, JSON.stringify(green)).toMatchObject({ ok: true });

    const commitHash = git(anchor.worktreeDir, 'rev-parse', 'HEAD').trim();
    const completion = {
      taskId: d.id, summary: 'D delivered the story',
      metadata: {
        changed_files: ['tests/a.test.ts'], commit_hash: commitHash,
        branch: git(anchor.worktreeDir, 'branch', '--show-current').trim(), worktree_dir: anchor.worktreeDir,
        tdd: { items: [{ itemId: 'item-a', selectedFiles: ['tests/a.test.ts'],
          analysisEvidenceRefs: ['tests/a.test.ts'], redRunRef: redRunId }] },
      },
    };

    type RegisteredTool = { name: string; parameters: JsonSchemaNode; execute(args: unknown, exec?: unknown): Promise<unknown> };
    const registered = new Map<string, RegisteredTool>();
    const handlers = new Map<string, (payload: never, next: () => Promise<unknown>) => Promise<unknown>>();
    const registry = {
      register(definition: RegisteredTool) {
        registered.set(definition.name, definition); return () => registered.delete(definition.name);
      },
      get(name: string) { return registered.get(name); }, guard() { return () => {}; }, restrict() { return () => {}; },
    };
    const agentCtx = { tools: registry,
      get: (name: string) => name === 'tools' ? registry : name === 'agentPresets' ? { mount: async () => {} } : undefined,
      on(name: string, handler: (payload: never, next: () => Promise<unknown>) => Promise<unknown>) {
        handlers.set(name, handler); return () => handlers.delete(name);
      },
      effect(register: () => () => void) { return register(); } };
    const agent = { id: identity.sessionId, status: 'idle',
      session: { header: { id: identity.sessionId, agentPreset: 'kanban-d', cwd: anchor.worktreeDir }, seq: 1, append() {} },
      cancel: vi.fn(), whenIdle: async () => {} };
    await createTaskSetup({ ctx: { get: () => undefined } as never, kanban: service, wiki: {} as never,
      configProvider: { getEffective: () => ({ roles: { models: {} } }), mode: 'remote' } as never },
    { task: d, taskId: d.id, isDExecute: true, dRepo: repo, sessionCwd: anchor.worktreeDir, runtimeIdentity: identity,
      getRuntimeActivationContext: () => ({ roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [] }) })
      (agentCtx as never, agent as never);
    const preStep = handlers.get('agent/pre-step')!;
    const execute = handlers.get('tools/execute')!;
    const signal = new AbortController().signal;
    const enter = (turn: number, step: number) => preStep({ agent, turn, step, signal, messages: [] } as never,
      async () => ({ kind: 'enter', messages: [] }));

    const call = (name: string, args: unknown, callId: string) => execute({ agent, name, arguments: args,
      callId, rootCallId: callId, signal } as never,
      async () => ({ isError: false, value: await registered.get(name)!.execute(args, { agent, signal }), content: [] }));

    expect(await enter(1, 1)).toMatchObject({ kind: 'enter' });
    const metadata = registered.get('kanban_complete')?.parameters.properties?.metadata;
    const descriptor = await call('kanban_completion_descriptor', {}, 'descriptor-d');
    expect(descriptor).toMatchObject({ isError: false, value: {
      taskId: d.id, role: 'd', contractReady: true, properties: expect.any(Object),
    } });
    expect(metadata).toMatchObject({ type: 'object', additionalProperties: false, properties: expect.any(Object) });
    const descriptorValue = (descriptor as { value: { properties: Record<string, unknown> } }).value;
    expect(Object.keys(metadata!.properties!).sort()).toEqual(Object.keys(descriptorValue.properties).sort());

    await expect(call('kanban_complete', {
      ...completion, metadata: { ...completion.metadata, unexpected_key: true },
    }, 'complete-extra-key-d')).rejects.toMatchObject({
      code: 'INVALID_ARGS', violations: expect.arrayContaining([
        expect.stringContaining('"metadata.unexpected_key" is not a declared property'),
        expect.stringContaining('请按上述字段路径修正对应参数'),
      ]),
    });
    await expect(call('kanban_complete', {
      ...completion, metadata: { ...completion.metadata, delegation: { packages: 1, attempts: [], recovery: {}, takeover: {} } },
    }, 'complete-malformed-delegation-d')).rejects.toMatchObject({
      code: 'INVALID_ARGS', violations: expect.arrayContaining([
        '"metadata.delegation.packages" must be an array',
        expect.stringContaining('请按上述字段路径修正对应参数'),
      ]),
    });
    expect(service.snapshotSync().tasks.get(d.id)?.status).toBe('running');
    expect(service.snapshotSync().handoffs.has(d.id)).toBe(false);
    const complete = await call('kanban_complete', completion, 'complete-d');
    expect(complete).toMatchObject({ isError: false, value: { id: d.id, status: 'done' } });
    const completed = structuredClone(service.snapshotSync().tasks.get(d.id));
    const handoff = structuredClone(service.snapshotSync().handoffs.get(d.id));
    const completedEvents = structuredClone(service.snapshotSync().events);
    expect(completed?.status).toBe('done');
    expect(completedEvents.filter(event => event.taskId === d.id && event.kind === 'task/completed')).toHaveLength(1);

    expect(await enter(1, 2)).toMatchObject({ kind: 'enter' });
    expect(await enter(2, 1)).toMatchObject({ kind: 'enter' });
    const show = await execute({ agent, name: 'kanban_show', arguments: { taskId: d.id }, callId: 'read-d',
      rootCallId: 'read-d', signal } as never,
      async () => ({ isError: false, value: await registered.get('kanban_show')!.execute({ taskId: d.id }, { agent, signal }), content: [] }));
    expect(show).toMatchObject({ isError: false });
    await expect(execute({ agent, name: 'kanban_complete', arguments: completion, callId: 'complete-d-again',
      rootCallId: 'complete-d-again', signal } as never,
      async () => ({ isError: false, value: {}, content: [] }))).rejects.toThrow(/任务已完成/);
    await expect(execute({ agent, name: 'kanban_comment', arguments: { taskId: d.id, body: 'must not be written' },
      callId: 'write-d', rootCallId: 'write-d', signal } as never,
      async () => ({ isError: false, value: {}, content: [] }))).rejects.toThrow(/任务已完成/);

    const state = await service.snapshot();
    expect(state.tasks.get(d.id)).toEqual(completed);
    expect(state.handoffs.get(d.id)).toEqual(handoff);
    expect(state.events).toEqual(completedEvents);
    expect(state.events.filter(event => event.taskId === d.id && event.kind === 'task/commented')).toHaveLength(0);
    expect(state.runtime.attempts.get(runtimeAttemptKey(identity))).toBeDefined();
    expect(agent.cancel).not.toHaveBeenCalled();
    const replayed = await new KanbanService(new FileEventStore(join(storage, 'kanban'))).snapshot();
    expect(replayed.tasks.get(d.id)).toEqual(completed);
    expect(replayed.events).toEqual(completedEvents);
  });
});

function dAgent(taskId: string, cwd: string) {
  const agent = { id: `kbn-${taskId}`,
    session: { header: { id: `kbn-${taskId}`, cwd, agentPreset: 'kanban-d' }, append() {} } };
  markRoleComposition(agent, { role: 'd', taskId });
  return agent;
}

/** Seed a V2 task fact directly; phase admission is covered by other suites. */
async function seedTask(service: KanbanService, input: {
  chainId: string; title: string; assignee: 'p' | 'w' | 'd' | 'pt' | 'dt';
  mode: 'openspec' | 'kb' | 'execute' | 'review-plan' | 'review-impl';
  body?: string; parents?: string[];
}) {
  const taskId = `fixture-${Math.random().toString(36).slice(2)}`;
  const task = { id: taskId, chainId: input.chainId, title: input.title, body: input.body ?? '',
    assignee: input.assignee, status: 'todo' as const, mode: input.mode, priority: 1,
    parents: input.parents ?? [], children: [], createdBy: 'v' as const, attempts: 0, heartbeats: [],
    sessionId: `kbn-${taskId}`, reworkOfTaskId: null, resumeSessionId: null,
    reviewAttempt: 0, reviewStatus: 'not-required' as const, capabilities: null };
  const emit = (service as unknown as { emit(event: { chainId: string; taskId: string | null; kind: string;
    payload: unknown; author: string; at: number }): Promise<unknown> }).emit.bind(service);
  await emit({ chainId: input.chainId, taskId, kind: 'task/created', payload: { ...task }, author: 'v', at: Date.now() });
  return task;
}
