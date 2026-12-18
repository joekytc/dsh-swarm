import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { createScope } from '@deepseek-ai/dsh-scope';
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt';
import { expect, it, vi } from 'vitest';
import { AgentRunner } from '../../src/dispatcher/agent-runner.js';
import { renderSnapshotAction } from '../../src/dispatcher/contract-context.js';
import { resolveRoleContractView } from '../../src/dispatcher/contract-view.js';
import { buildContext } from '../../src/dispatcher/task-context.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { runtimeControlFor } from '../../src/services/runtime-control.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import {
  approvedPolicyAdmission, persistFixtureAcceptanceDecision, quiescenceHostStub, seedV2TaskStateForDownstreamTest,
} from '../helpers/v2-admission-fixture.js';

function captureAgentBoundary(sessionId: string, cwd: string, root: Context) {
  const followup = vi.fn<(message: { content: { type: string; text: string }[] }) => void>();
  const agent = { id: sessionId, get ctx(): Context { return scope.ctx; }, followup, whenIdle: async () => {}, session: {
    header: { id: sessionId }, seq: 0, snapshotEvents: () => [], deriveMessages: () => [],
  } };
  const scope = createScope(root, agent);
  const registered = new Map<string, { name: string }>();
  const tools = {
    register(tool: { name: string }) {
      registered.set(tool.name, tool);
      return () => registered.delete(tool.name);
    },
    get: (name: string) => registered.get(name),
    schemas: () => [...registered.keys()].map(name => ({ name })),
    guard: () => () => {},
    restrict: () => () => {},
  };
  const agentCtx = Object.create(scope.ctx, {
    get: { value: (key: string) => key === 'agentPresets' ? { mount: async () => {} }
      : key === 'tools' ? tools : scope.ctx.get(key) },
    tools: { value: tools },
    on: { value: () => () => {} },
  });
  const agents = {
    create: vi.fn(),
    get: () => undefined,
    resume: vi.fn(async (options: { resumeSessionId: string; setup: (ctx: unknown, agent: unknown) => Promise<void> }) => {
      await options.setup(agentCtx, agent);
      return { agent };
    }),
  };
  const ctx = { get: (key: string) => key === 'agents' ? agents : key === 'sessionPersistence' ? {
    stat: async (id: string) => id === sessionId ? { header: { id, cwd } } : undefined,
    flush: async () => {},
  } : undefined };
  return { ctx, agents, followup, agent, dispose: scope.dispose };
}

it.each([true, false])('sends the latest three persisted rejection exits (required card snapshot available: %s)', async snapshot => {
  const dir = mkdtempSync(join(tmpdir(), 'recent-rejection-followup-'));
  const fixture = contractFixture();
  const artifacts = new MemoryExecutionArtifacts();
  function openService() {
    const service = new KanbanService(new FileEventStore(join(dir, 'events')), undefined,
      new FileEventStore<never>(join(dir, 'planning')), undefined, () => 'acceptance');
    service.setContractArtifactStore(artifacts);
    return service;
  }
  try {
    const service = openService();
    const approval = fixture.index.approvals.get('approval-a')!;
    const admitted = approvedPolicyAdmission(fixture.policy, approval);
    await persistFixtureAcceptanceDecision(service, admitted.v2Admission, artifacts);
    const chain = await service.createChain({ title: 'Completion recovery', ownerSessionId: 'session-a',
      workspaceDir: fixture.tempDir, ...admitted }, 'human');
    const spec = await service.createSpecCard(chain.id, { problem: 'Missing plan delivery fields', solution: 'Supply valid plan fields',
      user_stories: [], impl_decisions: [], testing: 'Verify handoff fields', out_of_scope: 'Other deliveries' }, 'human');
    await service.approveSpecCard(spec.id, 'human');
    const body = 'Preserve the scoped plan acceptance criteria.';
    const plan = await seedV2TaskStateForDownstreamTest(service, {
      chainId: chain.id, title: 'P delivery recovery', body, assignee: 'p', mode: 'openspec',
    });
    const other = await seedV2TaskStateForDownstreamTest(service, {
      chainId: chain.id, title: 'Unrelated W delivery', assignee: 'w', mode: 'kb',
    });
    const target = { kind: 'task' as const, chainId: chain.id, taskId: plan.id };
    const priorRound = await service.openRuntimeRound(target);
    const prior = await service.reserveRuntimeAttempt(target, priorRound.id);
    await service.recordSessionCreated(plan.id, prior.sessionId, 'system', prior);
    await service.activateRuntimeAttempt(prior, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });

    const artifactsPath = join(fixture.tempDir, 'openspec', 'changes', 'delivery');
    const submissions = [
      { metadata: {}, fields: ['artifacts_path', 'pt_decision'] },
      { metadata: { artifacts_path: artifactsPath, pt_decision: {} }, fields: ['pt_decision.needed'] },
      { metadata: { artifacts_path: artifactsPath, pt_decision: { needed: true } }, fields: ['pt_decision.reason'] },
      { metadata: { pt_decision: { needed: false } }, fields: ['artifacts_path'] },
    ];
    for (const { metadata, fields } of submissions) {
      await expect(service.completeTask(plan.id, { summary: 'Proposed plan', completedAt: Date.now(), metadata },
        'p', { boundTaskId: plan.id })).rejects.toThrow(`delivery required: ${fields.join(', ')}`);
      expect(service.snapshotSync().tasks.get(plan.id)?.status).toBe('running');
    }
    await service.claimTask(other.id, 'system');
    await expect(service.completeTask(other.id, { summary: 'Unrelated publication', completedAt: Date.now(), metadata: {} },
      'w', { boundTaskId: other.id })).rejects.toThrow('delivery required:');

    const interruptionId = 'initial-plan-turn-interrupted';
    const detail = 'The first session stopped before correcting the submitted delivery.';
    const note = 'Check the original plan artifacts before retrying.';
    await service.interruptRuntime(prior, { id: interruptionId, identity: prior, target,
      code: 'closeout-missing', category: 'session-protocol', source: 'host', confidence: 'verified', detail, evidenceRefs: [] });
    const continued = await runtimeControlFor(service).continueFromBoard({ requestId: 'retry-plan-delivery', target,
      expectedInterruptionId: interruptionId, continuationNote: note }, quiescenceHostStub());
    if (!continued.ok) throw new Error(`Fixture continuation failed: ${continued.code}`);
    const identity = await service.reserveRuntimeAttempt(target, continued.roundId);
    expect(identity.sessionId).toBe(prior.sessionId);

    const reopened = openService();
    const state = await reopened.snapshot();
    const events = state.events.filter(event => event.kind === 'task/completion-rejected');
    expect(events.map(event => event.taskId)).toEqual([plan.id, plan.id, plan.id, plan.id, other.id]);
    expect(events.slice(0, 4).map(event => event.payload)).toMatchObject(submissions.map(({ fields }, index) => ({
      code: 'delivery-required', fields, attempt: index + 1,
      nextAction: `Correct metadata.${fields.join(', metadata.')} and call kanban_complete again on this same task.`,
    })));
    expect(events[4]?.payload).toMatchObject({ code: 'delivery-required', fields: ['kb_url', 'page_path'], attempt: 1 });

    const expectedLines = events.slice(1, 4).reverse().map(({ payload }) =>
      `- 第 ${payload.attempt} 次被拒（delivery-required）：字段=${(payload.fields as string[]).join(', ')}；规则=${payload.reason}；下一步=${payload.nextAction}`);
    const checkRejections = (text: string) => {
      const lines = text.split('\n');
      expect(lines.filter(line => line === '最近被拒：')).toHaveLength(1);
      expect(lines.filter(line => /^- 第 \d+ 次被拒/.test(line))).toEqual(expectedLines);
      expect(text).not.toContain(String(events[0]!.payload.nextAction));
      expect(text).not.toContain(String(events[4]!.payload.nextAction));
    };
    const root = new Context();
    const promptPlugin = root.plugin(SystemPrompt, {});
    const task = state.tasks.get(plan.id)!;
    const cfg = { getEffective: () => ({ storageDir: dir }) } as never;
    const fullCard = buildContext(cfg, task, state, true);
    const host = captureAgentBoundary(plan.sessionId, fixture.tempDir, root);
    let retainedCard: string | undefined;
    try {
      await promptPlugin;
      // The repository pins an older Host package; supply only the missing refresh API.
      // Scope registration, board projection and runner followup are production code.
      const promptService = host.agent.ctx.get('systemPrompt')!;
      if (snapshot) Object.assign(promptService, { refreshContext: (assembly: unknown) => assembly });
      const runner = new AgentRunner(host.ctx as never, reopened, cfg,
        {} as never, { provider: 'test', model: 'test-model' });
      await runner.runTask(plan.id, identity);
      const assembled = await root.get('systemPrompt')!.assemble({ scope: host.agent });
      expect(assembled.sections).toContainEqual(expect.objectContaining({ name: 'dsh-swarm:role-contract-static:p' }));
      retainedCard = (assembled.contexts ?? []).find(item => item.name === 'dsh-swarm:retained-card-context')?.text;
    } finally {
      await host.dispose();
      await promptPlugin.dispose();
    }

    expect(host.agents.create).not.toHaveBeenCalled();
    expect(host.agents.resume).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ resumeSessionId: plan.sessionId }));
    expect(host.followup).toHaveBeenCalledOnce();
    const { content } = host.followup.mock.calls[0]![0];
    expect(content).toHaveLength(1);
    const prompt = content[0]!.text;
    // Identity is a card fact: the retained snapshot owns it on the continuation,
    // the action followup must not restate it. Without a snapshot the followup is
    // the only surface, so it carries identity itself.
    const identityText = `- p · ${plan.id} · 续跑`;
    expect(fullCard).toContain(identityText);
    expect(fullCard).toContain(body);
    expect(fullCard).toContain('activePolicy=');
    if (snapshot) {
      // The required Host snapshot carries the complete current L2 exactly once;
      // the followup only frames this turn's action and never repeats card facts.
      expect(retainedCard).toContain(body);
      expect(retainedCard).toContain('activePolicy=');
      expect(retainedCard).toContain('交付键：');
      expect(retainedCard!.length).toBeGreaterThan(prompt.length);
      expect(prompt).toMatch(/^## 续跑\n/);
      expect(prompt).not.toContain('## 本轮任务');
      expect(prompt).not.toContain(body);
      expect(prompt).not.toContain('activePolicy=');
      expect(prompt).not.toContain('交付键：');
      expect(retainedCard).toContain(identityText);
      expect(prompt).not.toContain(identityText);
      expect(prompt).toContain('Task.status=ready');
      expect(prompt).toContain('本轮只做：先读本请求中最后一条系统卡事实快照');
    } else {
      expect(retainedCard).toBeUndefined();
      expect(prompt).toContain(identityText);
      expect(prompt).toMatch(/^## 本轮任务\n/);
      expect(prompt).toContain(body);
      expect(prompt).toContain('activePolicy=');
      expect(prompt).toContain('交付键：');
    }
    expect(prompt).toContain(note);
    expect(prompt).toContain(detail);
    checkRejections(prompt);
    expect([retainedCard, prompt].join(' ')).toContain('续跑后尚未观察到正式提交');
    expect(prompt).toContain('历史记录（非本轮结果');

    // Verify the same facts independently on the projection that produced the action.
    const resolved = resolveRoleContractView(state, task, true);
    if (!resolved.ok) throw new Error(`Fixture view unavailable: ${resolved.code}`);
    checkRejections(renderSnapshotAction(resolved.view, { task }));
  } finally {
    await fixture.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
