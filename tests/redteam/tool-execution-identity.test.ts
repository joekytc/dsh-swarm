import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerMainSessionTools } from '../../src/tools/main-session-tools.js';
import { installRoleTools, registerStandaloneReviewerTools } from '../../src/roles/toolsets.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import { Context } from '@deepseek-ai/cordis';
import { ToolRuntime } from '@deepseek-ai/dsh-tools';
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope';
import { resolveCaller } from '../../src/tools/tool-caller.js';
import { canonicalDigest, type PlanBody, type PolicyBody } from '../../src/domain/execution-contract.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { seedControlledV2Chain, seedV2TaskStateForDownstreamTest } from '../helpers/v2-admission-fixture.js';

type Tool = { name: string; execute(args: unknown, exec?: unknown): Promise<unknown> };
const roles = ['p', 'pt', 'dt', 'w', 'd', 'v'] as const;
const execution = (preset = 'swarm') => ({ agent: { session: { header: { agentPreset: preset, cwd: '/repo' } } } });
const mainOnly = ['planning_checklist_save', 'planning_capability_install', 'planning_learning_save', 'planning_memory_recall', 'kanban_route', 'sms_send', 'kanban_waive_review', 'kanban_reopen_chain', 'kanban_continue', 'kanban_submit_acceptance', 'spec_card_tdd_preflight', 'spec_card_amend_tdd_plan', 'kanban_approve_tdd_revision'];
/** Read-only kanban is main-session-only as well: same identity floor, scoped like mainOnly. */
const mainReadOnly = ['kanban_show', 'kanban_chain', 'kanban_list', 'kanban_comment'];

describe('tool execution identity authorization floor', () => {
  let dir: string;
  let service: KanbanService;
  let tools: Map<string, Tool>;
  let writes: string[];
  let ctx: ReturnType<typeof context>;
  const config = { mode: 'remote', getEffective: () => ({ prefixRoutes: DEFAULT_PREFIX_ROUTES, memory: { enabled: false }, wikiVault: { pagePrefix: 'projects/' } }) };
  const registry = (target: Map<string, Tool>) => ({ register(def: Tool) { target.set(def.name, def); return () => { target.delete(def.name); }; } });
  function context() {
    const wiki = { baseUrl: 'http://wiki', search: async () => [], read: async () => ({ content: 'x' }), write: async (path: string) => { writes.push(path); return { path }; } };
    const services: Record<string, unknown> = { tools: registry(tools), kanban: { service }, wiki };
    return { get: (name: string) => services[name], wiki };
  }
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tool-identity-'));
    service = new KanbanService(new FileEventStore(dir));
    tools = new Map(); writes = []; ctx = context();
    registerMainSessionTools(ctx as never, config as never);
    registerStandaloneReviewerTools(ctx as never, config as never);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.each(roles)('%s cannot execute any main-session-only tool inherited from the global registry', async (role) => {
    const runtimeReads: string[] = [];
    const exec = { agent: { ...execution('kanban-' + role).agent, ctx: { get(name: string) {
      runtimeReads.push(name);
      throw new Error('runtime capability probe must not run');
    } } } };
    for (const name of mainOnly) {
      await expect(tools.get(name)!.execute({ taskId: 't', chainId: 'ch', cardId: 'sc', expectedRevision: 0, reason: 'override', humanConfirmation: 'approved', tddPlan: { version: 1, mode: 'tdd', docsOnly: true }, message: '/plan: x', text: 'x', scope: 'chain', url: 'http://example.test/prd', learning: {}, target: 'openspec', confirm: true, checklist: { spec: { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, manifest: { repo: { localPath: '/repo', dirtyFiles: [] }, files: [] }, clarifications: [], doubts: [], sources: [], prdCollection: [], tddPlan: { version: 1, mode: 'tdd', docsOnly: true } } }, exec), name).rejects.toThrow(/permission denied/);
    }
    expect(runtimeReads).toEqual([]);
    expect(writes).toEqual([]);
  });
  it.each(['swarm', 'ptc'])('%s missing TddPlan fails in host schema before runtime probing or writing', async (preset) => {
    const runtimeReads: string[] = [];
    const exec = { agent: { ...execution(preset).agent, ctx: { get(name: string) {
      runtimeReads.push(name);
      throw new Error('runtime capability probe must not run');
    } } } };
    const checklist = {
      spec: { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' },
      manifest: { repo: { localPath: '/repo', dirtyFiles: [] }, files: [] },
      clarifications: [], doubts: [], sources: [], prdCollection: [],
    };
    await expect(tools.get('planning_checklist_save')!.execute({ checklist }, exec))
      .rejects.toThrow(/invalid arguments:.*checklist.*tddPlan/s);
    expect(runtimeReads).toEqual([]);
    expect(writes).toEqual([]);
  });
  it.each(['kanban-pt', 'kanban-v'])('%s cannot read through standalone reviewer global wiki tools', async (preset) => {
    await expect(tools.get('wiki_read')!.execute({ pagePath: 'projects/repo/reviews/topic-2026-10-15/report.md' }, execution(preset))).rejects.toThrow(/permission denied/);
  });
  it('P can read/search through global wiki tools but cannot write', async () => {
    const p = execution('kanban-p');
    await expect(tools.get('wiki_read')!.execute({ pagePath: 'projects/repo/checklists/requirements.md' }, p)).resolves.toMatchObject({ content: 'x' });
    await expect(tools.get('wiki_search')!.execute({ q: 'requirements' }, p)).resolves.toEqual([]);
    await expect(tools.get('wiki_write')!.execute({ pagePath: 'projects/repo/checklists/requirements.md', content: 'x' }, p)).rejects.toThrow(/permission denied/);
    expect(writes).toEqual([]);
  });
  it.each(['swarm', 'ptc'])('main preset %s can read/search KB without wiki write permission', async (preset) => {
    const main = execution(preset);
    await expect(tools.get('wiki_read')!.execute({ pagePath: 'projects/repo/checklists/requirements.md' }, main)).resolves.toMatchObject({ content: 'x' });
    await expect(tools.get('wiki_search')!.execute({ q: 'requirements' }, main)).resolves.toEqual([]);
    await expect(tools.get('wiki_write')!.execute({ pagePath: 'projects/repo/checklists/requirements.md', content: 'x' }, main)).rejects.toThrow(/permission denied/);
    expect(writes).toEqual([]);
  });
  it('W retains wiki write permission', async () => {
    await expect(tools.get('wiki_write')!.execute({ pagePath: 'projects/repo/checklists/requirements.md', content: 'x' }, execution('kanban-w'))).resolves.toMatchObject({ path: 'projects/repo/checklists/requirements.md' });
    expect(writes).toEqual(['projects/repo/checklists/requirements.md']);
  });
  it('D cannot write through the global DT tool', async () => {
    await expect(tools.get('wiki_write')!.execute({ pagePath: 'projects/repo/reviews/topic-2026-10-15/report.md', content: 'x' }, execution('kanban-d'))).rejects.toThrow(/permission denied/);
    expect(writes).toEqual([]);
  });
  it.each(['swarm', 'ptc'])('main preset %j can execute planning', async (preset) => {
    await expect(tools.get('planning_memory_recall')!.execute({}, execution(preset))).resolves.toMatchObject({ reason: 'disabled' });
  });
  it.each(['', 'custom-main', 'kanban-unknown'])('unresolved or unknown preset %j is denied even for read-only tools', async (preset) => {
    for (const name of ['planning_memory_recall', 'kanban_list', 'spec_card_view', 'wiki_read', 'wiki_search', 'wiki_write', 'ocr_review']) {
      await expect(tools.get(name)!.execute({ cardId: 'sc', sub: 'preview', pagePath: 'projects/repo/x', q: 'requirements', content: 'x' }, execution(preset)), name).rejects.toThrow(/permission denied/);
    }
  });
  it('missing agent is rejected rather than inheriting the registration caller', async () => {
    await expect(tools.get('planning_memory_recall')!.execute({}, {})).rejects.toThrow(/permission denied/);
    await expect(tools.get('planning_memory_recall')!.execute({}, { agent: { ctx: {} } })).rejects.toThrow(/permission denied/);
  });
  it.each(['swarm', 'ptc'])('empty session preset cannot inherit human authority from defaultId %s', (defaultId) => {
    const defaults = { get: (name: string) => name === 'agentPresets' ? { defaultId } : undefined };
    expect(() => resolveCaller(execution(''), undefined, defaults)).toThrow(/permission denied/);
  });
  it.each(['swarm', 'ptc'])('inherited %s preset cannot grant main authority to a child session', async (preset) => {
    for (const header of [{ origin: 'subagent', delegationDepth: 1 }, { origin: 'subagent', delegationDepth: 0 }, { delegationDepth: 1 }]) {
      const child = execution(preset);
      Object.assign(child.agent.session.header, header);
      await expect(tools.get('wiki_read')!.execute({ pagePath: 'projects/repo/checklists/requirements.md' }, child)).rejects.toThrow(/permission denied/);
      await expect(tools.get('wiki_search')!.execute({ q: 'requirements' }, child)).rejects.toThrow(/permission denied/);
      await expect(tools.get('planning_memory_recall')!.execute({}, child)).rejects.toThrow(/permission denied/);
    }
  });
  it.each(['swarm', 'ptc'])('top-level %s preset with explicit zero depth retains KB read permission', async (preset) => {
    const root = execution(preset);
    Object.assign(root.agent.session.header, { delegationDepth: 0 });
    await expect(tools.get('wiki_read')!.execute({ pagePath: 'projects/repo/checklists/requirements.md' }, root)).resolves.toMatchObject({ content: 'x' });
  });
  it('standalone dt retains wiki write in its review namespace', async () => {
    await expect(tools.get('wiki_write')!.execute({ pagePath: 'projects/repo/reviews/topic-2026-10-15/report.md', content: 'x' }, execution('dt'))).resolves.toMatchObject({ path: 'projects/repo/reviews/topic-2026-10-15/report.md' });
    expect(writes).toEqual(['projects/repo/reviews/topic-2026-10-15/report.md']);
  });
  it.each(['kanban-p', 'kanban-d', 'kanban-w', 'kanban-v', 'kanban-pt'])('%s cannot execute standalone ocr_review', async (preset) => {
    await expect(tools.get('ocr_review')!.execute({ sub: 'preview' }, execution(preset))).rejects.toThrow(/permission denied/);
  });
  it('uses the live composed preset before the creation header', async () => {
    const scoped = { ...ctx, get: (key: string) => key === 'agentPresets' ? { composedPreset: () => 'kanban-p' } : ctx.get(key) };
    tools.clear(); registerMainSessionTools(scoped as never, config as never);
    const exec = execution('swarm'); Object.assign(exec.agent, { ctx: {} });
    await expect(tools.get('planning_memory_recall')!.execute({}, exec)).rejects.toThrow(/permission denied/);
  });
  it('role completion keeps closure binding and ignores forged execution task IDs', async () => {
    // Admission is not the subject: seed persisted V2 facts, then keep the real role completion boundary.
    const chain = await seedControlledV2Chain(new FileEventStore(dir), { id: 'ch_binding', title: 'binding', ownerSessionId: 's', workspaceDir: dir });
    const own = await seedV2TaskStateForDownstreamTest(service, { chainId: chain.id, title: 'own', assignee: 'd', mode: 'align' });
    const other = await seedV2TaskStateForDownstreamTest(service, { chainId: chain.id, title: 'other', assignee: 'd', mode: 'align' });
    await service.claimTask(own.id, 'system'); await service.claimTask(other.id, 'system');
    // An alignment document needs docs verification, not an invented automated GREEN run.
    const policyBody: PolicyBody = {
      repo: { repoDir: dir, commonGitDir: null, baselineSha: 'a'.repeat(40), targetBranch: 'binding' },
      targets: [{ id: 'alignment', text: 'Record the alignment', mandatory: true }],
      runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
      verificationRequirements: [{ targetId: 'alignment', layer: 'docs', method: 'docs-only', gapId: null }],
      exactFiles: ['alignment.md'], gaps: [], featurePushRequired: false,
    };
    const policyRef = { id: 'binding-policy', revision: 1, digest: canonicalDigest(policyBody) };
    const planBody: PlanBody = {
      policyRef, items: [{
        id: 'alignment-doc', obligationIds: ['alignment-obligation'], targetIds: ['alignment'],
        method: 'docs-only', layer: 'docs', runner: null, argv: [], cwd: '.', sourceRefs: ['alignment-source'],
        selection: { kind: 'files', values: ['alignment.md'] }, expectedAssertions: ['Alignment recorded'],
        evidenceRequirements: ['Verified alignment diff'], gapId: null,
      }], constraintEvidence: [], artifactRefs: [], bootstrap: [], dependencies: [],
    };
    const planRef = { id: 'binding-plan', revision: 1, digest: canonicalDigest(planBody) };
    service.setContractArtifactStore(new MemoryExecutionArtifacts());
    await service.appendContractEvent({
      type: 'contract/policy-approved', chainId: chain.id,
      policy: { ref: policyRef, body: policyBody, previous: null, sourceRefs: ['binding-approval'] },
      approval: {
        id: 'binding-approval', requestId: 'binding-request', candidateDigest: policyRef.digest,
        context: { kind: 'planning', sessionId: 's', repoDir: dir }, decision: 'approved', source: 'userQuestions', answeredAt: 1,
      },
    }, null);
    await service.appendContractEvent({
      type: 'contract/plan-proposed', chainId: chain.id, producerTaskId: own.id,
      plan: { ref: planRef, body: planBody, previous: null, sourceRefs: ['alignment-source'] },
    }, own.id);
    await service.appendContractEvent({
      type: 'contract/plan-adopted', chainId: chain.id, planRef, expectedPolicyRef: policyRef, expectedPlanRef: null,
      basisRefs: ['accepted-alignment-plan'], budgetSnapshot: { 'alignment-obligation': 5 },
      obligationBindings: [{ itemId: 'alignment-doc', obligationIds: ['alignment-obligation'], basisRefs: ['accepted-alignment-plan'] }],
    }, null);
    const metadata = {
      changed_files: ['alignment.md'], worktree_dir: dir, branch: 'binding', commit_hash: 'b'.repeat(40),
      tdd: { items: [{ itemId: 'alignment-doc', selectedFiles: ['alignment.md'] }] },
    };
    const verificationId = 'binding-doc-verification';
    await service.recordDocsVerification({
      id: verificationId, chainId: chain.id, taskId: own.id, sessionId: own.sessionId!, policyRef, planRef,
      itemId: 'alignment-doc', category: 'satisfied', changedFiles: metadata.changed_files, approvedFiles: ['alignment.md'],
      expectedAssertions: ['Alignment recorded'], commitHash: metadata.commit_hash, baseSha: policyBody.repo.baselineSha!,
      evidenceRefs: ['verified-alignment-diff'], explanation: 'The approved alignment document was verified.',
    });
    let gateCalls = 0;
    service.setGateV2Hook(async (task, handoff, gateContext) => {
      gateCalls += 1;
      expect(task.id).toBe(own.id);
      expect(handoff).toMatchObject({ summary: 'done', metadata });
      expect(gateContext).toEqual({
        protocol: 2, taskId: own.id, taskChainId: chain.id, sessionId: own.sessionId,
        policyRef, planRef, worktreeDir: dir, branch: metadata.branch, commitHash: metadata.commit_hash,
        selectedFiles: ['alignment.md'],
      });
      expect(service.snapshotSync().contracts?.docsVerifications.get(verificationId)).toMatchObject({
        taskId: own.id, chainId: chain.id, policyRef, planRef, category: 'satisfied', commitHash: metadata.commit_hash,
      });
      return { run: null, outcome: {
        kind: 'ready-for-dt', runRefs: [], semanticUnknowns: [], docsVerificationIds: [verificationId],
        completionGuard: async (binding) => {
          expect(binding).toEqual({
            signal: expect.any(AbortSignal),
            chainId: chain.id, taskId: own.id, worktreeDir: dir, branch: metadata.branch,
            commitHash: metadata.commit_hash, policyRef, planRef, runRefs: [],
          });
          expect(binding.signal?.aborted).toBe(false);
          return true;
        },
      } };
    });
    const scoped = new Map<string, Tool>();
    await installRoleTools({ tools: registry(scoped), get: ctx.get } as never, 'd', { kanban: service, wiki: ctx.wiki as never, taskId: own.id });
    const tool = scoped.get('kanban_complete')!;
    const forged = { ...execution('kanban-d'), boundTaskId: other.id, taskId: other.id };
    const beforeDenied = structuredClone(service.snapshotSync());
    await expect(tool.execute({ taskId: other.id, summary: 'wrong' }, forged)).rejects.toThrow(/permission denied/);
    await expect(tool.execute({ taskId: own.id, summary: 'done' }, execution('kanban-p'))).rejects.toThrow(/permission denied/);
    expect(service.snapshotSync()).toEqual(beforeDenied);
    expect(gateCalls).toBe(0);
    await expect(tool.execute({ taskId: own.id, summary: 'done', metadata }, forged)).resolves.toMatchObject({ id: own.id, status: 'done' });
    const completed = service.snapshotSync();
    expect(gateCalls).toBe(1);
    expect(completed.tasks.get(other.id)?.status).toBe('running');
    expect(completed.events.filter(event => event.kind === 'task/completed').map(event => event.taskId)).toEqual([own.id]);
    expect(completed.handoffs.has(other.id)).toBe(false);
  });
  it('W prefetch tools reject execution by another role', async () => {
    const scoped = new Map<string, Tool>();
    await installRoleTools({ tools: registry(scoped), get: ctx.get } as never, 'w', { kanban: service, wiki: ctx.wiki as never, taskId: 'own' });
    for (const name of ['prefetch_file', 'prefetch_external', 'prefetch_kb']) {
      await expect(scoped.get(name)!.execute({ taskId: 'own', source: '/repo/file' }, execution('kanban-p'))).rejects.toThrow(/permission denied/);
    }
  });

  it('agent/created binds main tools to its scope, survives repeats, and clears on dispose', async () => {
    tools.clear();
    const listeners = new Map<string, (event: { agent: unknown; source?: string }) => void | Promise<unknown>>();
    let cleanup: (() => void) | undefined;
    const lifecycle = { ...ctx, effect: (fn: () => () => void) => { cleanup = fn(); }, on: (name: string, fn: (event: { agent: unknown; source?: string }) => void) => { listeners.set(name, fn); return () => {}; } };
    registerMainSessionTools(lifecycle as never, config as never);
    const scopedNames = [...mainOnly, ...mainReadOnly];
    expect(scopedNames.filter((name) => tools.has(name))).toEqual([]);
    const own = new Map<string, Tool>();
    const agent = { ...execution().agent, ctx: { tools: registry(own) } };
    const created = listeners.get('agent/created')!;
    await created({ agent, source: 'fresh' });
    expect(scopedNames.filter((name) => own.has(name))).toEqual(scopedNames);
    const boundSize = own.size;
    await created({ agent, source: 'resume' }); await created({ agent, source: 'compaction' });
    expect(own.size).toBe(boundSize);
    const roleTools = new Map<string, Tool>();
    await created({ agent: { ...execution('kanban-p').agent, ctx: { tools: registry(roleTools) } }, source: 'fresh' });
    expect(roleTools.size).toBe(0);
    listeners.get('agent/disposed')!({ agent });
    expect(own.size).toBe(0);
    listeners.get('agent/disposed')!({ agent });
    await created({ agent, source: 'clear' });
    expect(own.size).toBe(boundSize);
    cleanup!();
    expect(own.size).toBe(0);
  });

  it('host scoped registry hides main capabilities from global and role scopes', async () => {
    const root = new Context();
    root.provide('systemPrompt', { tools: () => () => {} } as never);
    new ToolRuntime(root);
    root.provide('kanban', { service } as never);
    root.provide('wiki' as never, ctx.wiki as never);
    registerMainSessionTools(root, config as never);
    const main = execution().agent as { session: unknown; ctx?: Context };
    const role = execution('kanban-p').agent as { session: unknown; ctx?: Context };
    const mainScope = createScope(root, main);
    const roleScope = createScope(root, role);
    main.ctx = mainScope.ctx; role.ctx = roleScope.ctx;
    try {
      await root.serial(scopeTarget(main, main) as never, 'agent/created', { agent: main, source: 'fresh' } as never);
      await root.serial(scopeTarget(role, role) as never, 'agent/created', { agent: role, source: 'fresh' } as never);
      for (const name of mainOnly) {
        expect(root.tools.get(name), name).toBeUndefined();
        expect(root.tools.get(name, role), name).toBeUndefined();
        expect(root.tools.get(name, main)?.name, name).toBe(name);
      }
      await root.serial(scopeTarget(main, main) as never, 'agent/created', { agent: main, source: 'compaction' } as never);
      await mainScope.dispose();
      root.emit(scopeTarget(main, main) as never, 'agent/disposed', { agent: main } as never);
      for (const name of mainOnly) expect(root.tools.get(name, main), name).toBeUndefined();
    } finally {
      await mainScope.dispose(); await roleScope.dispose();
    }
  });

  it.each([
    ['agent-preset/selected', 'custom-main', 'swarm'],
    ['agent-preset/selected', 'swarm', 'dt'],
    ['tools/change', 'custom-main', 'swarm'],
    ['tools/change', 'swarm', 'kanban-p'],
  ])('%s synchronizes live preset changes from %s to %s without a created event', async (event, initial, selected) => {
    const root = new Context();
    root.provide('systemPrompt', { tools: () => () => {} } as never);
    new ToolRuntime(root);
    root.provide('kanban', { service } as never);
    root.provide('wiki' as never, ctx.wiki as never);
    let livePreset = initial;
    root.provide('agentPresets', { composedPreset: () => livePreset } as never);
    const agent = { id: 'live-main', ...execution(initial).agent, ctx: undefined as Context | undefined };
    const scope = createScope(root, agent);
    agent.ctx = scope.ctx;
    root.provide('agents', { list: () => [agent] } as never);
    const plugin = root.plugin({
      inject: ['tools', 'kanban', 'wiki', 'agents', 'agentPresets'],
      apply(pluginCtx) { registerMainSessionTools(pluginCtx, config as never); },
    });
    await plugin;
    const notify = () => event === 'tools/change'
      ? root.emit('tools/change')
      : (root as unknown as { emit(event: 'agent-preset/selected', sessionId: string, preset: string): void })
        .emit('agent-preset/selected', agent.id, livePreset!);
    const assertVisible = (visible: boolean) => {
      for (const name of mainOnly) {
        expect(root.tools.get(name, agent) !== undefined, name).toBe(visible);
        expect(root.tools.get(name), name).toBeUndefined();
      }
    };
    try {
      assertVisible(initial === 'swarm');
      livePreset = selected;
      notify();
      assertVisible(selected === 'swarm');
      notify(); // Same-mode notification must not duplicate same-layer registrations.
      assertVisible(selected === 'swarm');
      livePreset = 'swarm'; notify(); assertVisible(true);
      livePreset = 'custom-main'; notify(); assertVisible(false);
      livePreset = 'swarm'; notify(); assertVisible(true);
      if (event === 'agent-preset/selected') {
        await plugin.dispose(); // Unload while the main incarnation still owns its scope.
        assertVisible(false);
        notify();
        assertVisible(false);
      }
      await scope.dispose();
      root.emit(scopeTarget(agent, agent) as never, 'agent/disposed', { agent } as never);
      notify(); // A dead incarnation must not be repopulated from the live-agent fixture.
      assertVisible(false);
      await plugin.dispose();
      notify();
      assertVisible(false);
    } finally {
      await plugin.dispose(); await scope.dispose();
    }
  });
});
