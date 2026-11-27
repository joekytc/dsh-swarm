import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { admittedDCompletionFixture } from '../helpers/contract-review-completion-fixture.js';
import { VOrchestrator } from '../../src/dispatcher/v-orchestrator.js';
import type { ChainOrchestration } from '../../src/dispatcher/phase-model.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import type { CapabilitySnapshot } from '../../src/domain/capability.js';
import { runtimeTargetKey } from '../../src/domain/runtime-execution.js';
import { Context } from '@deepseek-ai/cordis';
import { Config, type KanbanConfig } from '../../src/config.js';
import { ConfigProvider } from '../../src/services/config-provider.js';
import { KanbanProvider } from '../../src/services/kanban-provider.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { buildContractTools } from '../../src/tools/contract-tools.js';
import { markRoleComposition } from '../../src/dispatcher/session-identity.js';

const capabilities: CapabilitySnapshot = {
  openspec: { layout: true, validator: 'local', state: 'available' },
  skills: { installed: [], state: 'available' },
  presets: { registered: ['kanban-v'], state: 'available' },
  mcp: { tapd: false, semble: false, codegraph: false },
  ocr: { available: false, mode: 'degraded', state: 'degraded' },
};

type Fixture = Awaited<ReturnType<typeof admittedDCompletionFixture>>;
type Tool = { name: string; execute(args: Record<string, unknown>, exec: unknown): Promise<unknown> };
type PreStep = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>;

// Test Host port backed by actual local processes. Neither output nor exit
// status is invented; production execution owns snapshots and assessments.
function processShell(commands: Array<{ command: string; workdir: string; exitCode: number | null }>) {
  return {
    resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
    execute: async (request: { command: string; workdir: string; timeoutMs: number; signal?: AbortSignal }) => {
      const trace = { command: request.command, workdir: request.workdir, exitCode: null as number | null };
      commands.push(trace);
      const child = spawn('/bin/sh', ['-c', request.command], {
        cwd: request.workdir, env: process.env, signal: request.signal,
      });
      let stdout = ''; let stderr = ''; let timedOut = false; let infrastructureError: string | null = null;
      child.stdout.on('data', value => { stdout += String(value); });
      child.stderr.on('data', value => { stderr += String(value); });
      child.on('error', error => { infrastructureError = String(error); });
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, request.timeoutMs);
      const result = new Promise(resolve => child.on('close', (exitCode, signal) => {
        clearTimeout(timer); trace.exitCode = exitCode;
        resolve({ exitCode, signal, timedOut, aborted: request.signal?.aborted ?? false,
          infrastructureError, timeoutMs: request.timeoutMs,
          stdout: { text: stdout, truncated: false }, stderr: { text: stderr, truncated: false } });
      }));
      return { kill: () => child.kill(), result: () => result };
    },
  };
}

// The adapter substitutes only Host scheduling/transport. Service, projection,
// phase selection, setup/pre-step, registered tools and admission are production.
function host(fixture: Fixture) {
  const handlers = new Map<string, unknown>();
  const tools = new Map<string, Tool>();
  const pending: Promise<unknown>[] = [];
  const toolAttempts: string[] = [];
  const errors: unknown[] = [];
  const signal = new AbortController().signal;
  const callId = `host-call:${fixture.chainId}:dt:1`;
  const args = {
    chainId: fixture.chainId, title: 'Review the completed D delivery',
    assignee: 'dt', mode: 'review-impl', parents: [fixture.d.id],
    body: '## 本轮任务\nReview the delivered implementation.\n## 依据与边界\nUse the current approved contract.',
  };
  const agent = {
    session: { header: { id: `kbn-v-${fixture.chainId}`, agentPreset: 'kanban-v' }, seq: 23, events: [], append: vi.fn() },
    followup: vi.fn((message: { content: Array<{ text: string }> }) => {
      pending.push((async () => {
        const text = message.content.map(block => block.text).join('\n');
        if (!text.includes('NEXT_TASK_ASSIGNEE=dt MODE=review-impl')) return;
        const messages = [{ id: 'dt-create-message', role: 'user', content: message.content, source: { kind: 'user' } }];
        await (handlers.get('agent/pre-step') as PreStep)({ agent, turn: 7, step: 3, signal, messages },
          async () => ({ kind: 'enter', messages }));
        await replay();
      })().catch(error => { errors.push(error); throw error; }));
    }),
    whenIdle: vi.fn(async () => { await Promise.all(pending.splice(0)); }),
  };
  const setup = async (options: { setup?: (ctx: unknown, agent: unknown) => Promise<void> }) => {
    await options.setup?.({
      on: (event: string, handler: unknown) => { handlers.set(event, handler); return () => {}; },
      get: (name: string) => name === 'agentPresets' ? { mount: async () => {} } : undefined,
      tools: { register: (tool: Tool) => { tools.set(tool.name, tool); return () => {}; } },
    }, agent);
    return { agent };
  };
  async function replay() {
    toolAttempts.push(callId);
    return tools.get('kanban_create')!.execute(args, { agent, callId, signal });
  }
  return { agent, toolAttempts, errors, replay, callId, agents: { create: vi.fn(setup), resume: vi.fn(setup) } };
}

function orchestrator(fixture: Fixture, adapter: ReturnType<typeof host>) {
  const cursor: ChainOrchestration = {
    chainId: fixture.chainId, phase: 'dt', sessionId: null, waitingOn: 'task/completed', stallCount: 0,
  };
  const cursors = new Map([[fixture.chainId, cursor]]);
  const instance = new VOrchestrator({
    get: (name: string) => name === 'workspaceRegistry' ? {
      resolveByPath: async () => ({ id: 'test-workspace', attachSession: async () => {} }),
    } : undefined,
  } as never, fixture.service, adapter.agents as never, { getEffective: () => ({}) } as never, cursors, {} as never);
  return { instance, cursor };
}

async function activateD(fixture: Fixture) {
  const target = { kind: 'task' as const, chainId: fixture.chainId, taskId: fixture.d.id };
  const round = await fixture.service.openRuntimeRound(target);
  const identity = await fixture.service.reserveRuntimeAttempt(target, round.id);
  await fixture.service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
    roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
  });
  return identity;
}

function dtFacts(service: KanbanService) {
  const state = service.snapshotSync();
  return {
    tasks: [...state.tasks.values()].filter(task => task.assignee === 'dt'),
    receipts: [...state.runtime.phaseCards.values()].filter(receipt => receipt.target.phase === 'dt'),
  };
}

describe('cross-entry D completion controls DT creation', () => {
  it('makes zero DT tool/admission/create attempts after production D interruption', async () => {
    const fixture = await admittedDCompletionFixture({ capabilities });
    const adapter = host(fixture);
    const { instance, cursor } = orchestrator(fixture, adapter);
    const admission = vi.spyOn(fixture.service, 'issuePhaseCardAdmission');
    const create = vi.spyOn(fixture.service, 'createPhaseTask');
    try {
      expect(dtFacts(fixture.service)).toEqual({ tasks: [], receipts: [] });
      expect(fixture.service.snapshotSync().tasks.get(fixture.d.id)?.status).toBe('todo');
      const identity = await activateD(fixture);
      const interruption = {
        id: 'host-interrupted-D', identity, target: identity.target, code: 'host-interrupted' as const,
        category: 'environment-unavailable' as const, source: 'host' as const, confidence: 'verified' as const,
        detail: 'The test Host stopped the active D turn.', evidenceRefs: ['test-host:turn-1'],
      };
      await fixture.service.interruptRuntime(identity, interruption);
      const reloaded = new KanbanService(new FileEventStore(fixture.eventDir));
      const state = await reloaded.snapshot();
      expect(state.tasks.get(fixture.d.id)?.status).toBe('interrupted');
      expect(state.runtime.currentByTarget.get(runtimeTargetKey(identity.target))?.interruptionId).toBe(interruption.id);
      expect([...state.runtime.interruptions.values()]).toContainEqual(interruption);
      const before = state.events.length;

      await instance.wakeV(fixture.chainId);
      await instance.wakeV(fixture.chainId);

      // Count failed attempts too: service refusal alone cannot make this pass.
      expect.soft(adapter.toolAttempts).toHaveLength(0);
      expect.soft(admission).toHaveBeenCalledTimes(0);
      expect.soft(create).toHaveBeenCalledTimes(0);
      expect.soft(adapter.agent.followup).toHaveBeenCalledTimes(0);
      expect.soft(adapter.errors).toEqual([]);
      expect.soft(cursor.stallCount).toBe(0);
      expect.soft(dtFacts(fixture.service)).toEqual({ tasks: [], receipts: [] });
      const after = await reloaded.snapshot();
      expect(after.tasks.get(fixture.d.id)?.status).toBe('interrupted');
      expect(after.runtime.currentByTarget.get(runtimeTargetKey(identity.target))?.interruptionId).toBe(interruption.id);
      expect(after.events.slice(before).filter(event => event.kind === 'runtime/round-opened')).toEqual([]);
    } finally {
      instance.dispose();
      admission.mockRestore(); create.mockRestore();
      await fixture.dispose();
    }
  });

  it('creates one parent-correct DT and callId receipt after real production RED/GREEN and D completion; replay and wake add none', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'd-wait-repo-')));
    const repo = join(root, 'repo'); const worktree = join(root, 'delivery');
    mkdirSync(repo); mkdirSync(join(repo, 'tests'));
    const git = (cwd: string, ...args: string[]) => execFileSync('/usr/bin/git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
    git(repo, 'init', '-b', 'test/d-wait');
    git(repo, 'config', 'user.name', 'Fixture'); git(repo, 'config', 'user.email', 'fixture@example.test');
    writeFileSync(join(repo, '.gitignore'), 'node_modules\n');
    writeFileSync(join(repo, 'README.md'), 'pending\n');
    writeFileSync(join(repo, 'analysis-a'), 'Read README.md and verify that the approved delivery is present.\n');
    writeFileSync(join(repo, 'tests/a.test.ts'), [
      "import { readFileSync } from 'node:fs';",
      "import { expect, it } from 'vitest';",
      "it('preserves the approved delivery', () => expect(readFileSync('README.md', 'utf8')).toBe('delivered\\n'));",
    ].join('\n'));
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run --config vitest.config.mjs' } }));
    writeFileSync(join(repo, 'vitest.config.mjs'), 'export default { test: { maxWorkers: 1, minWorkers: 1 } };\n');
    git(repo, 'add', '.'); git(repo, 'commit', '-m', 'Create real execution baseline');
    const baseline = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'worktree', 'add', '-b', 'test/d-delivery', worktree);
    symlinkSync(join(process.cwd(), 'node_modules'), join(worktree, 'node_modules'), 'dir');
    // The real execution runs this runner verbatim inside the isolated
    // worktree. The default fixture runner ("npm test") is not resolvable
    // there, so the approved plan names the concrete vitest entry point.
    const vitestEntry = require.resolve('vitest/vitest.mjs');
    const executionRunner = {
      runner: 'vitest',
      argv: [vitestEntry, 'run', '--config', 'vitest.config.mjs', 'tests/a.test.ts'],
    };
    const prerequisite = await admittedDCompletionFixture({ capabilities,
      deliveryRepo: { repoDir: repo, baselineSha: baseline, branch: 'test/d-wait', worktreeDir: worktree },
      dBody: `TARGET_REPO=${repo}`, verificationFiles: ['tests/a.test.ts', 'README.md'],
      executionRunner,
    });
    const commands: Array<{ command: string; workdir: string; exitCode: number | null }> = [];
    const ctx = new Context();
    ctx.provide('shell' as never, processShell(commands) as never);
    const config = Config({ storageDir: prerequisite.eventDir, contracts: { v2Admission: 'acceptance' } } as KanbanConfig);
    const configProvider = new ConfigProvider(ctx, config, join(root, 'config'));
    const artifacts = new MemoryExecutionArtifacts();
    const provider = new KanbanProvider(ctx, config, configProvider, artifacts);
    await provider.service.snapshot();
    const fixture = { ...prerequisite, service: provider.service };
    const adapter = host(fixture);
    const { instance } = orchestrator(fixture, adapter);
    const admission = vi.spyOn(fixture.service, 'issuePhaseCardAdmission');
    const create = vi.spyOn(fixture.service, 'createPhaseTask');
    try {
      expect(dtFacts(fixture.service)).toEqual({ tasks: [], receipts: [] });
      expect(fixture.service.snapshotSync().contracts!.runs.size).toBe(0);
      const identity = await activateD(fixture);
      const dAgent = { session: { header: { id: identity.sessionId, cwd: worktree, agentPreset: 'kanban-d' } } };
      markRoleComposition(dAgent, { role: 'd', taskId: fixture.d.id });
      const redTool = buildContractTools({
        kanban: fixture.service, getCaller: () => ({ actor: 'd', boundTaskId: fixture.d.id }),
        executionFor: input => provider.contractExecutionForTool(input), createRequestId: () => 'real-red-D',
      }).find(tool => tool.name === 'kanban_capture_tdd_red')!;
      const captured = await (redTool as unknown as Tool).execute({
        itemId: 'item-a', selectedFiles: ['tests/a.test.ts', 'README.md'],
        failureExplanation: 'The approved README delivery assertion fails before implementation.',
      }, { agent: dAgent, signal: new AbortController().signal }) as { ok: boolean; value?: { id: string } };
      expect(captured, JSON.stringify(captured)).toMatchObject({ ok: true });
      const red = captured.value!.id;
      const redRun = fixture.service.snapshotSync().contracts!.runs.get(red)!;
      // The real runner exit code is evidence; show it when the RED phase
      // does not fail for the expected reason.
      expect(redRun.process.exitCode, JSON.stringify({
        stdout: artifacts.output.get(`${red}/stdout`),
        stderr: artifacts.output.get(`${red}/stderr`),
      })).toBe(1);
      expect(redRun).toMatchObject({ origin: 'red-capture', process: { exitCode: 1 }, before: { worktreeDir: worktree, headSha: baseline } });
      expect([...fixture.service.snapshotSync().contracts!.assessments.values()].find(value => value.runId === red))
        .toMatchObject({ category: 'expected-red', producer: 'system-adapter', caseCount: 1 });
      writeFileSync(join(worktree, 'README.md'), 'delivered\n');
      git(worktree, 'add', 'README.md'); git(worktree, 'commit', '-m', 'Implement approved README delivery');
      const commit = git(worktree, 'rev-parse', 'HEAD');
      const items = (fixture.planBody as { items: Array<{ id: string; method: string; selection: { values: string[] } }> }).items;
      await fixture.service.completeTask(fixture.d.id, {
        summary: 'D delivery verified by real project execution', completedAt: Date.now(),
        metadata: {
          changed_files: ['README.md'], commit_hash: commit, branch: 'test/d-delivery', worktree_dir: worktree,
          tdd: { items: items.map(item => ({ itemId: item.id, selectedFiles: item.selection.values,
            analysisEvidenceRefs: ['analysis-a'], ...(item.method === 'automated' ? { redRunRef: red } : {}),
          })) },
        },
      }, 'd', { boundTaskId: fixture.d.id });
      expect(fixture.service.snapshotSync().tasks.get(fixture.d.id)?.status).toBe('done');
      const runs = [...fixture.service.snapshotSync().contracts!.runs.values()];
      const green = runs.find(run => run.origin === 'd-gate')!;
      const runId = green.id;
      expect(runs).toHaveLength(2);
      expect(green).toMatchObject({ taskId: fixture.d.id, sessionId: identity.sessionId,
        process: { exitCode: 0 }, before: { headSha: commit, inputCoverage: 'complete' }, after: { headSha: commit, inputCoverage: 'complete' } });
      expect([...fixture.service.snapshotSync().contracts!.assessments.values()].find(value => value.runId === runId))
        .toMatchObject({ category: 'satisfied', producer: 'system-adapter', caseCount: 1 });
      expect(commands.map(command => command.exitCode)).toEqual([1, 0]);
      expect(commands.every(command => command.workdir === worktree)).toBe(true);
      expect(artifacts.output.get(`${red}/stdout`)).toContain('1 failed');
      expect(artifacts.output.get(`${runId}/stdout`)).toContain('1 passed');
      const inputSnapshots = await Promise.all(green.before.inputs.map(ref => artifacts.readJson(ref)));
      expect(JSON.stringify(inputSnapshots)).toContain('analysis-a');
      expect(JSON.stringify(inputSnapshots)).toContain('README.md');
      expect(fixture.service.snapshotSync().handoffs.get(fixture.d.id)?.metadata['tdd']).toMatchObject({
        items: [expect.objectContaining({ greenRunRef: runId }), expect.anything()],
      });
      await instance.wakeV(fixture.chainId);
      expect(adapter.errors).toEqual([]);
      expect(adapter.toolAttempts).toEqual([adapter.callId]);
      expect(admission).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledTimes(1);
      const initial = dtFacts(fixture.service);
      expect(initial.tasks).toHaveLength(1);
      expect(initial.tasks[0]?.parents).toEqual([fixture.d.id]);
      expect(initial.receipts).toHaveLength(1);
      const admitted = await admission.mock.results[0]!.value;
      expect(initial.receipts[0]).toMatchObject({ taskId: initial.tasks[0]!.id, callId: adapter.callId,
        target: { kind: 'orchestration', chainId: fixture.chainId, phase: 'dt' },
        admissionId: admitted.admissionId, parentTaskIds: [fixture.d.id] });
      expect(admitted.identity.sessionId).toBe(adapter.agent.session.header.id);
      expect(fixture.service.snapshotSync().events.find(event => event.kind === 'runtime/attempt-started'
        && (event.payload['identity'] as { target?: { phase?: string } })?.target?.phase === 'dt')?.payload)
        .toMatchObject({ identity: admitted.identity, turn: 7, step: 3, sessionStartSeq: 23 });
      await expect(adapter.replay()).resolves.toMatchObject({ id: initial.tasks[0]!.id });
      await instance.wakeV(fixture.chainId);
      await instance.wakeV(fixture.chainId);
      const reloaded = new KanbanService(new FileEventStore(fixture.eventDir));
      await reloaded.snapshot();
      expect(dtFacts(reloaded)).toEqual(initial);
      expect(adapter.agent.followup).toHaveBeenCalledTimes(1);
    } finally {
      instance.dispose();
      admission.mockRestore(); create.mockRestore();
      await fixture.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
