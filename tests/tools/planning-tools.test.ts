import { afterAll, describe, it, expect, vi } from 'vitest';
import { ToolArgsError, ToolRuntime, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import { Context } from '@deepseek-ai/cordis';
import { buildPlanningTools as buildActualPlanningTools } from '../../src/tools/planning-tools.js';
import { registerMainSessionTools, planningBySession } from '../../src/tools/main-session-tools.js';
import { guardToolDefinition } from '../../src/tools/tool-call-guard.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { PlanningScanJournal } from "../../src/services/planning-scan-journal.js";
import { FileContractArtifactStore } from "../../src/services/contract-artifacts.js";
import { FileEventStore } from '../../src/domain/event-store.js';
import { collectPlanningSourceRefs, extractChecklistJson, formatChecklistBody, type PlanningChecklist } from '../../src/domain/planning-checklist.js';
import type { CapabilityInput, CapabilityInstaller, CapabilityProbe } from '../../src/domain/capability.js';
import { LocalWikiClient, LocalKbPageNotFoundError } from '../../src/wiki/local-kb-client.js';
import { WikiError, WikiVaultClient } from '../../src/wiki/wiki-vault-client.js';
import { Config, DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import { createPrefetchCacheState } from '../../src/tools/prefetch-cache.js';
import { canonicalDigest, type PolicyBody } from '../../src/domain/execution-contract.js';
import { diffPlanningChecklistSupplements, PlanningPolicyApprovalContinuationStore, verifyPlanningPolicyApproval } from '../../src/services/tdd-plan-confirmation.js';
import { planningFixture } from '../helpers/contract-planning-fixture.js';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, unlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const planningExec = { callId: 'planning-save-call', agent: { session: { id: "planning-root", header: { id: 'planning-root', origin: "user", delegationDepth: 0 } }, ctx: { get: (name: string) => name === "tools" ? { schemas: () => [] } : name === "agentPresets" ? { list: async () => [] } : undefined } }, signal: new AbortController().signal };
const successfulPreflight = () => ({
  ok: true as const, baseline: null, scope: null,
  source: { ok: true as const, path: null, anchor: null },
});
function buildPlanningTools(input: Parameters<typeof buildActualPlanningTools>[0]) {
  return buildActualPlanningTools(input).map(tool => {
    if (tool.name !== "planning_checklist_save") return tool;
    const execute = tool.execute!;
    return { ...tool, execute: (args: unknown, exec?: typeof planningExec) => (execute as Function)(args, exec ?? (input.tddPlanPreflight ? planningExec : undefined)) };
  }) as ReturnType<typeof buildActualPlanningTools>;
}

const TEST_REPO_BASE = mkdtempSync(join(tmpdir(), 'planning-tools-repos-'));
const TEST_REPO_PATH = join(TEST_REPO_BASE, 'repo');
const OTHER_TEST_REPO = join(TEST_REPO_BASE, 'other-repo');
mkdirSync(TEST_REPO_PATH);
mkdirSync(OTHER_TEST_REPO);
const TEST_REPO = realpathSync(TEST_REPO_PATH);

afterAll(() => rmSync(TEST_REPO_BASE, { recursive: true, force: true }));

const baseChecklist = {
  spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
  manifest: { repo: { localPath: TEST_REPO, dirtyFiles: [] }, files: [] },
  clarifications: [{ q: '目的?', a: '完整决策正文：采用方案 A，字段名 foo' }],
  doubts: [],
  sources: [{ type: 'TAPD' as const, url: 'https://tapd.cn/123', note: '需求单' }],
  prdCollection: [] as Array<{ url: string; status: 'collected' | 'blocked'; summary: string }>,
  hardMcpDependencies: [] as Array<'tapd' | 'semble' | 'codegraph'>,
  tddPlan: { version: 1 as const, mode: 'tdd' as const, existingRunner: {
    runner: 'vitest', command: ['npx', 'vitest', 'run', '{testFile}'],
    source: 'package.json#scripts.test', testPattern: ['tests/**/*.test.ts'], evidence: ['package.json#scripts.test'],
  } },
};

const capabilityInput = (over: Partial<CapabilityInput> = {}): CapabilityInput => ({
  workspaceDir: TEST_REPO,
  hasNodeToolchain: true,
  openspec: { cli: { present: false }, layout: true },
  installedSkills: ['llm-wiki-skill'],
  registeredPresets: ['kanban-v'],
  mcpServers: ['tapd'],
  requiredPresets: [],
  hardMcpDependencies: [],
  ocr: { cliPresent: true },
  ...over,
});

const fakeProbe = (over: Partial<CapabilityInput> = {}): CapabilityProbe => ({ probe: async () => capabilityInput(over) });

function deps(over: Partial<Parameters<typeof buildPlanningTools>[0]> = {}) {
  const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pt-'))), undefined, new PlanningScanJournal(mkdtempSync(join(tmpdir(), 'pt-journal-'))));
  const wiki = { write: vi.fn(async () => ({ path: 'projects/repo/checklists/s.md' })) } as unknown as WikiVaultClient;
  return {
    service: svc, wiki, getCaller: () => ({ actor: 'human' as const }),
    tempDir: () => '/tmp/checklists', prefixRoutes: DEFAULT_PREFIX_ROUTES,
    resolveWorkspaceDir: () => TEST_REPO, probe: fakeProbe(),
    runtimeUserInput: { resolveMessage: (sessionId: string, callId: string, toolName: string) => ({
      sessionId, callId, toolName, rpcId: 'rpc-planning-test', messageId: 'message-planning-test',
      text: '普通用户请求', userSeq: 1, callSeq: 2,
    }) },
    policyApprovalContinuations: new PlanningPolicyApprovalContinuationStore(),
    ...over,
  };
}

function makeMemoryWiki(baseUrl = 'https://kb.example/') {
  const pages = new Map<string, string>();
  const wiki = {
    baseUrl,
    write: vi.fn(async (path: string, body: string) => { pages.set(path, body); return { path }; }),
    read: vi.fn(async (path: string) => {
      const rawMd = pages.get(path);
      if (rawMd === undefined) throw new WikiError('kb-rejected', 404, `page not found: ${path}`);
      return { path, rawMd };
    }),
  } as unknown as WikiVaultClient;
  return { wiki, pages };
}

function planningArtifactStore() {
  const objects = new Map<string, unknown>();
  const store = {
    async putJson(value: unknown) {
      const sha256 = canonicalDigest(value);
      const ref = { path: `objects/${sha256}.json`, sha256, mediaType: 'application/json', complete: true };
      objects.set(ref.path, structuredClone(value));
      return ref;
    },
    async readJson(ref: { path: string }) {
      if (!objects.has(ref.path)) throw new Error('artifact not found');
      return structuredClone(objects.get(ref.path));
    },
    async putOutput() { throw new Error('not used'); },
  };
  return { store, objects };
}

function pendingRunnerScanHarness() {
  const root = mkdtempSync(join(tmpdir(), 'pending-runner-'));
  const artifactRoot = join(root, 'artifacts');
  mkdirSync(artifactRoot);
  const store = new FileContractArtifactStore(artifactRoot);
  const journalDir = join(root, 'planning');
  const makeService = () => new KanbanService(new FileEventStore(join(root, 'kanban')), undefined, new PlanningScanJournal(journalDir));
  const scope = { sessionId: 'planning-root', repoDir: TEST_REPO, targetBranch: 'feature/contracts', baselineSha: null };
  const pending = () => makeService().readPendingRunnerScan(scope, scope.sessionId);
  const pageBodies = new Map<string, string>();
  const wikiWrite = vi.fn(async (path: string, body: string) => { pageBodies.set(path, body); return { path }; });
  const wikiRead = vi.fn(async (path: string) => {
    const rawMd = pageBodies.get(path);
    if (rawMd === undefined) throw new WikiError('kb-rejected', 404, 'page not found');
    return { path, rawMd };
  });
  const wiki = {
    write: wikiWrite,
    read: wikiRead,
  } as unknown as WikiVaultClient;
  const scan = {
    complete: false,
    outcomes: [
      { path: 'package.json', status: 'observed' as const },
      { path: 'go.mod', status: 'unreadable' as const },
      { path: 'Cargo.toml', status: 'unexamined' as const },
    ],
    errors: [{ operation: 'read' as const, path: 'go.mod', code: 'EACCES' }],
  };
  const unavailable = {
    ok: false as const, code: 'tdd-scan-incomplete' as const, reason: 'scan incomplete', baseline: null,
    scan, evidence: ['package.json#scripts.test', 'scripts/check-ask.mjs'],
    customScriptFacts: [{ source: 'package.json#scripts.test', command: 'node scripts/check-ask.mjs', localTargets: ['scripts/check-ask.mjs'] }],
  };
  const tddPlanPreflight = vi.fn().mockResolvedValueOnce(unavailable).mockResolvedValue(successfulPreflight());
  const ask = vi.fn(async (_request?: { signal?: AbortSignal }) => ({ answers: [{ id: 'planning-policy-approval', selected: ['批准该执行策略'] }] }));
  const saved: Array<{ checklist: PlanningChecklist; ref: string; source: 'kb' | 'temp' }> = [];
  const agent = { session: { id: 'planning-root', header: { origin: 'user', delegationDepth: 0 } }, ctx: { get: (name: string) => name === 'tools'
    ? { schemas: () => [] } : name === 'agentPresets' ? { list: async () => [] } : undefined } };
  const exec = { agent, signal: new AbortController().signal };
  const makeSave = (over: Partial<Parameters<typeof buildPlanningTools>[0]> = {}) => buildPlanningTools(deps({
    service: makeService(), wiki, userQuestions: { ask }, contractArtifactStore: store as never,
    tddPlanPreflight, ownerSessionId: 'session_main',
    onChecklistSaved(value) { saved.push(value); }, ...over,
  })).find(tool => tool.name === 'planning_checklist_save')! as unknown as {
    execute(args: unknown, exec?: { agent: unknown; signal: AbortSignal }): Promise<Record<string, unknown>>;
  };
  const checklist = {
    ...baseChecklist, requirementName: 'Pending scan checkpoint', targetBranch: 'feature/contracts',
    tddPlan: { version: 1 as const, mode: 'unavailable' as const, unavailable: { reason: 'No runner is selected', evidence: ['README.md'] } },
  };
  const policyCandidate = {
    repo: { repoDir: TEST_REPO, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
    targets: [{ id: 'story-1', text: 'u', mandatory: true }],
    runnerConstraints: ['runner=vitest; source=package.json#scripts.test; command=["npx","vitest","run","{testFile}"]'],
    dependencyGrants: [], environmentEffects: [],
    verificationRequirements: [{ targetId: 'story-1', layer: 'unit', method: 'automated', gapId: null }],
    exactFiles: [], gaps: [], featurePushRequired: false,
  };
  return { store, root, artifactRoot, journalDir, makeService, pending, pageBodies, wikiWrite, wikiRead, ask, saved, exec, makeSave, checklist, policyCandidate, scan };
}

describe('planning tools', () => {
  it.each(['removed', 'recreated'] as const)('fails closed at the real planning save entry when the RunnerScan journal is %s', async failure => {
    const h = pendingRunnerScanHarness();
    try {
      await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
      expect(await h.pending()).toMatchObject({ ref: { sha256: expect.any(String) }, approval: null });

      // Losing the entire journal directory used to look like a fresh session,
      // allowing a later candidate to proceed without the earlier unknown scan.
      rmSync(h.journalDir, { recursive: true, force: true });
      if (failure === 'recreated') mkdirSync(h.journalDir);
      const retry = () => h.makeSave().execute({
        checklist: { ...h.checklist, tddPlan: baseChecklist.tddPlan },
        policyCandidate: h.policyCandidate,
      }, h.exec);
      await expect(Promise.resolve().then(retry)).rejects.toThrow(/runner-scan-pending-corrupt.*journal directory/i);
      expect(h.ask).not.toHaveBeenCalled();
      expect(h.wikiWrite).not.toHaveBeenCalled();
      expect(h.saved).toHaveLength(0);
      expect(new FileEventStore(join(h.root, 'kanban')).readAllSync()).toHaveLength(0);
    } finally {
      rmSync(h.root, { recursive: true, force: true });
    }
  });

  it.each(['solution', 'testing', 'out_of_scope'] as const)('rejects changed approved checklist %s and permits the original retry', async field => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    const first = await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    const before = h.pageBodies.get(String(first.ref));
    const writes = h.wikiWrite.mock.calls.length;
    await expect(h.makeSave().execute({ checklist: { ...checklist, spec: { ...checklist.spec, [field]: 'Changed after approval' } }, policyCandidate: h.policyCandidate }, h.exec))
      .rejects.toThrow(/pending-ref-conflict/);
    expect(h.pageBodies.get(String(first.ref))).toBe(before);
    expect(h.wikiWrite).toHaveBeenCalledTimes(writes);
    const retried = await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    expect(retried.ref).toBe(first.ref);
    expect(h.ask).toHaveBeenCalledTimes(1);
  });

  it('reconciles a successful external write with a lost response at its original destination', async () => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    h.wikiWrite.mockImplementationOnce(async (path, body) => { h.pageBodies.set(path, body); throw new Error('response lost after successful write'); });
    await expect(h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec)).rejects.toThrow('response lost');
    const before = [...h.pageBodies.entries()];
    const retried = await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    expect(h.pageBodies.size).toBe(1);
    expect([...h.pageBodies.entries()]).toEqual(before);
    expect(retried.ref).toBe(before[0]![0]);
    expect((await h.pending())?.savedRef).toBe(retried.ref);
    expect(h.wikiWrite).toHaveBeenCalledTimes(1);
    expect(h.ask).toHaveBeenCalledTimes(1);
  });

  it('retains an uncertain destination without writing, then resumes when readback is available', async () => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    h.wikiRead.mockRejectedValueOnce(new WikiError('kb-unreachable', undefined, 'read response lost'));
    await expect(h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec)).rejects.toThrow(/write-uncertain/);
    const intent = (await h.pending())!.writeIntent!;
    expect(intent.targetRef).toBeDefined();
    expect((await h.pending())?.savedRef).toBeNull();
    expect(h.wikiWrite).not.toHaveBeenCalled();
    const resumed = await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    expect(resumed.ref).toBe(intent.targetRef);
    expect(h.wikiWrite).toHaveBeenCalledTimes(1);
    expect(h.ask).toHaveBeenCalledTimes(1);
  });

  it('preserves conflicting remote content and resumes the original snapshot after correction', async () => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    h.wikiWrite.mockImplementationOnce(async (path, body) => { h.pageBodies.set(path, body); throw new Error('response lost'); });
    await expect(h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec)).rejects.toThrow('response lost');
    const [target, original] = [...h.pageBodies.entries()][0]!;
    h.pageBodies.set(target!, 'Later independently edited content');
    await expect(h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec)).rejects.toThrow(/write-conflict/);
    expect(h.pageBodies.get(target!)).toBe('Later independently edited content');
    expect((await h.pending())?.savedRef).toBeNull();
    expect(h.wikiWrite).toHaveBeenCalledTimes(1);
    h.pageBodies.set(target!, original!);
    const resumed = await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    expect(resumed.ref).toBe(target);
    expect(h.wikiWrite).toHaveBeenCalledTimes(1);
  });

  it('recovers a successful remote write after local consumption append fails without another write', async () => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    h.wikiWrite.mockImplementationOnce(async (path, body) => {
      h.pageBodies.set(path, body);
      mkdirSync(join(h.journalDir, 'events.jsonl.tmp'));
      return { path };
    });
    await expect(h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec)).rejects.toThrow();
    expect((await h.pending())?.savedRef).toBeNull();
    rmSync(join(h.journalDir, 'events.jsonl.tmp'), { recursive: true });
    const resumed = await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    expect(resumed.ref).toBe([...h.pageBodies.keys()][0]);
    expect((await h.pending())?.savedRef).toBe(resumed.ref);
    expect(h.pageBodies.size).toBe(1);
    expect(h.wikiWrite).toHaveBeenCalledTimes(1);
    expect(h.ask).toHaveBeenCalledTimes(1);
  });

  it('keeps a successful write uncertain after readback fails and reconciles it on restart', async () => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    h.wikiRead.mockRejectedValueOnce(new WikiError('kb-rejected', 404)).mockRejectedValueOnce(new WikiError('kb-unreachable'));
    await expect(h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec)).rejects.toThrow(/write-uncertain/);
    expect((await h.pending())?.savedRef).toBeNull();
    expect(h.saved).toHaveLength(0);
    const resumed = await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    expect(resumed.ref).toBe([...h.pageBodies.keys()][0]);
    expect(h.pageBodies.size).toBe(1);
    expect(h.wikiWrite).toHaveBeenCalledTimes(1);
    expect(h.ask).toHaveBeenCalledTimes(1);
  });

  it.each(['wrong-path', 'missing-path', 'invalid-body'] as const)('treats %s fixed-target readback as unknown rather than proof of absence', async failure => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    h.wikiRead.mockImplementationOnce(async path => failure === 'wrong-path' ? { path: 'unrelated-page', rawMd: 'unrelated content' }
      : failure === 'missing-path' ? { rawMd: 'body without identity' } as never : { path, rawMd: null } as never);
    await expect(h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec)).rejects.toThrow(/write-uncertain/);
    expect(h.wikiWrite).not.toHaveBeenCalled();
    expect((await h.pending())?.savedRef).toBeNull();
    const resumed = await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    expect((await h.pending())?.savedRef).toBe(resumed.ref);
    expect(h.ask).toHaveBeenCalledTimes(1);
  });

  it.each(['local', 'remote', 'temp'] as const)('retains the exact pending write identity across %s save and restart', async mode => {
    const h = pendingRunnerScanHarness();
    const tempDir = join(h.root, 'checklists');
    const localRoot = join(h.root, 'actual-local-kb');
    const over = { kbMode: mode === 'local' ? 'local' as const : 'remote' as const, tempDir: () => tempDir,
      ...(mode === 'local' ? { wiki: new LocalWikiClient(localRoot) as unknown as WikiVaultClient } : {}) };
    await expect(h.makeSave(over).execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    const restoreRef = mode === 'temp' ? join(tempDir, 'restored-checklist.md') : undefined;
    const args = { checklist, policyCandidate: h.policyCandidate, ...(restoreRef ? { restoreRef } : {}) };
    const first = await h.makeSave(over).execute(args, h.exec);
    const content = mode === 'remote' ? h.pageBodies.get(String(first.ref)) : readFileSync(mode === 'local' ? join(localRoot, String(first.ref)) : String(first.ref), 'utf8');
    const resumed = await h.makeSave(over).execute(args, h.exec);
    expect(resumed.ref).toBe(first.ref);
    expect(resumed.source).toBe(mode === 'temp' ? 'temp' : 'kb');
    expect((await h.pending())?.savedRef).toBe(first.ref);
    expect(mode === 'remote' ? h.pageBodies.get(String(first.ref)) : readFileSync(mode === 'local' ? join(localRoot, String(first.ref)) : String(first.ref), 'utf8')).toBe(content);
    expect(h.wikiWrite).toHaveBeenCalledTimes(mode === 'remote' ? 1 : 0);
    expect(h.ask).toHaveBeenCalledTimes(1);
  });

  it('saves and restores with the production local KB client at a first-use missing page', async () => {
    const h = pendingRunnerScanHarness();
    const local = new LocalWikiClient(join(h.root, 'actual-local-kb'));
    const over = { kbMode: 'local' as const, wiki: local as unknown as WikiVaultClient };
    await expect(h.makeSave(over).execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    const first = await h.makeSave(over).execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    const content = readFileSync(join(local.root, String(first.ref)), 'utf8');
    const resumed = await h.makeSave(over).execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    expect(resumed.ref).toBe(first.ref);
    expect(readFileSync(join(local.root, String(first.ref)), 'utf8')).toBe(content);
    expect((await h.pending())?.savedRef).toBe(first.ref);
    expect(h.ask).toHaveBeenCalledTimes(1);
    expect(h.wikiWrite).not.toHaveBeenCalled();
  });

  it('reads an existing real local page after an unavailable local root is corrected', async () => {
    const h = pendingRunnerScanHarness();
    const localRoot = join(h.root, 'actual-local-kb');
    writeFileSync(localRoot, 'A file blocks the configured KB directory');
    const local = new LocalWikiClient(localRoot);
    const over = { kbMode: 'local' as const, wiki: local as unknown as WikiVaultClient };
    await expect(h.makeSave(over).execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    await expect(h.makeSave(over).execute({ checklist, policyCandidate: h.policyCandidate }, h.exec)).rejects.toThrow(/write-uncertain/);
    const pending = (await h.pending())!;
    expect(pending.savedRef).toBeNull();
    expect(pending.approval).not.toBeNull();
    expect(readFileSync(localRoot, 'utf8')).toBe('A file blocks the configured KB directory');
    unlinkSync(localRoot);
    const approved = await h.store.readJson(pending.approval!.checklistArtifact) as PlanningChecklist;
    await local.write(pending.writeIntent!.targetRef, formatChecklistBody(approved));
    const resumed = await h.makeSave(over).execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    expect(resumed.ref).toBe(pending.writeIntent!.targetRef);
    expect((await h.pending())?.savedRef).toBe(resumed.ref);
    expect(h.ask).toHaveBeenCalledTimes(1);
    expect(h.wikiWrite).not.toHaveBeenCalled();
  });

  it('preserves a conflicting real local page and accepts the original bytes after correction', async () => {
    const h = pendingRunnerScanHarness();
    const local = new LocalWikiClient(join(h.root, 'actual-local-kb'));
    const over = { kbMode: 'local' as const, wiki: local as unknown as WikiVaultClient };
    await expect(h.makeSave(over).execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    const first = await h.makeSave(over).execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    const target = String(first.ref);
    const original = (await local.read(target)).rawMd;
    await local.write(target, 'Independent local edit');
    await expect(h.makeSave(over).execute({ checklist, policyCandidate: h.policyCandidate }, h.exec)).rejects.toThrow(/write-conflict/);
    expect((await local.read(target)).rawMd).toBe('Independent local edit');
    expect((await h.pending())?.savedRef).toBe(target);
    await local.write(target, original);
    const resumed = await h.makeSave(over).execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    expect(resumed.ref).toBe(target);
    expect((await local.read(target)).rawMd).toBe(original);
    expect(h.ask).toHaveBeenCalledTimes(1);
    expect(h.wikiWrite).not.toHaveBeenCalled();
  });

  it.each(['untyped-not-found', 'permission-denied', 'generic-enoent', 'local-error'] as const)('keeps remote %s uncertain without creating a page', async failure => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    h.wikiRead.mockRejectedValueOnce(failure === 'untyped-not-found' ? new WikiError('kb-rejected', undefined, 'page not found')
      : failure === 'permission-denied' ? new WikiError('kb-rejected', 403, 'forbidden')
        : failure === 'generic-enoent' ? Object.assign(new Error('ENOENT: page not found'), { code: 'ENOENT' })
          : new LocalKbPageNotFoundError('wiki/queries/checklists/missing.md'));
    await expect(h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec)).rejects.toThrow(/write-uncertain/);
    expect(h.wikiWrite).not.toHaveBeenCalled();
    expect((await h.pending())?.savedRef).toBeNull();
    const resumed = await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    expect((await h.pending())?.savedRef).toBe(resumed.ref);
    expect(h.ask).toHaveBeenCalledTimes(1);
  });

  it('records the SDK execution session through actual main tool registration and provider service port', async () => {
    const h = pendingRunnerScanHarness();
    const service = h.makeService();
    const registered = new Map<string, { execute(args: unknown, exec?: unknown): Promise<unknown> }>();
    const context = { get(name: string) {
      if (name === 'tools') return { register(tool: { name: string; execute(args: unknown, exec?: unknown): Promise<unknown> }) { registered.set(tool.name, tool); return () => undefined; } };
      if (name === 'kanban') return { service };
      if (name === 'wiki') return { write: h.wikiWrite };
      return undefined;
    } } as unknown as Context;
    const config = { ...Config({} as import('../../src/config.js').KanbanConfig), storageDir: h.root };
    planningBySession.set('session_main', { workspaceDir: TEST_REPO, sessionId: 'session_main', checklist: null, checklistRef: null, checklistSource: null, requirementName: null });
    try {
      registerMainSessionTools(context, { mode: 'remote', getEffective: () => config } as never, { contractArtifactStore: h.store });
      const agent = { session: { header: { id: 'sdk-main-session', agentPreset: 'swarm', origin: 'user', delegationDepth: 0 } } };
      await expect(registered.get('planning_checklist_save')!.execute({ checklist: h.checklist }, { agent, signal: h.exec.signal })).rejects.toThrow(/tdd-scan|tdd-runner/);
      const scope = { sessionId: 'sdk-main-session', repoDir: TEST_REPO, targetBranch: 'feature/contracts', baselineSha: null };
      expect(await service.readPendingRunnerScan(scope, scope.sessionId)).not.toBeNull();
      expect(await service.readPendingRunnerScan({ ...scope, sessionId: 'unrelated-session' }, 'unrelated-session')).toBeNull();
      expect(h.wikiWrite).not.toHaveBeenCalled();
    } finally { planningBySession.delete('session_main'); }
  });

  it('restores a consumed pending observation after service recreation without another policy question', async () => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    const first = await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    const approved = await h.pending();
    expect(approved?.savedRef).toBe(first.ref);
    expect(approved?.approval?.approvalRef).toBe((first.executionContract as { approvalRef: string }).approvalRef);
    const restored = await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    expect(restored.ref).toBe(first.ref);
    expect(restored.executionContract).toEqual(first.executionContract);
    expect(h.ask).toHaveBeenCalledTimes(1);
    const events = new PlanningScanJournal(h.journalDir).readAllSync();
    expect(events.map(event => event.kind)).toEqual(['planning/scan-recorded', 'planning/scan-approved', 'planning/write-intended', 'planning/scan-consumed']);
  });

  it('retains an approved but unconsumed checkpoint when checklist IO fails, then retries without reapproval', async () => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    h.wikiWrite.mockRejectedValueOnce(new Error('storage write unavailable'));
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    await expect(h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec)).rejects.toThrow('storage write unavailable');
    const interrupted = await h.pending();
    expect(interrupted?.approval).not.toBeNull();
    expect(interrupted?.savedRef).toBeNull();
    expect(h.saved).toHaveLength(0);
    await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    expect((await h.pending())?.savedRef).not.toBeNull();
    expect(h.ask).toHaveBeenCalledTimes(1);
  });

  it.each(['declined', 'question-error', 'cancelled'] as const)('does not consume a pending observation after %s approval', async failure => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    if (failure === 'declined') h.ask.mockResolvedValueOnce({ answers: [{ id: 'planning-policy-approval', selected: ['取消并保持阻塞'] }] });
    else if (failure === 'question-error') h.ask.mockRejectedValueOnce(new Error('question service failed'));
    else h.exec.signal = AbortSignal.abort();
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    await expect(h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec)).rejects.toThrow();
    expect(await h.pending()).toMatchObject({ approval: null, savedRef: null });
    expect(h.wikiWrite).not.toHaveBeenCalled();
    expect(h.saved).toHaveLength(0);
  });

  it('rejects a child executing an inherited planning entry before it can use the pending observation', async () => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const exec = { ...h.exec, agent: { session: { id: 'planning-root', header: { origin: 'subagent', delegationDepth: 1 } } } };
    await expect(h.makeSave().execute({ checklist: { ...h.checklist, tddPlan: baseChecklist.tddPlan }, policyCandidate: h.policyCandidate }, exec)).rejects.toThrow(/pending-context/);
    expect(h.ask).not.toHaveBeenCalled();
  });

  it('keeps the trusted pending record unconsumed when the actual approval timeout aborts its question', async () => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    h.ask.mockImplementationOnce(request => new Promise((_resolve, reject) => {
      request?.signal?.addEventListener('abort', () => reject(new Error('question aborted')), { once: true });
    }));
    vi.useFakeTimers();
    try {
      const operation = h.makeSave().execute({ checklist: { ...h.checklist, tddPlan: baseChecklist.tddPlan }, policyCandidate: h.policyCandidate }, h.exec);
      const rejected = expect(operation).rejects.toThrow(/approval timed out/i);
      await vi.waitFor(() => expect(h.ask).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(300_001);
      await rejected;
      expect(await h.pending()).toMatchObject({ approval: null, savedRef: null });
      expect(h.wikiWrite).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('does not save a checklist when cancellation arrives during the post-approval preflight recheck', async () => {
    const h = pendingRunnerScanHarness();
    const caller = new AbortController();
    h.exec.signal = caller.signal;
    try {
      await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
      h.wikiWrite.mockClear();
      const recheck = vi.fn()
        .mockResolvedValueOnce(successfulPreflight())
        .mockImplementationOnce(async () => {
          caller.abort(new Error('cancelled during post-approval recheck'));
          return successfulPreflight();
        });
      await expect(h.makeSave({ tddPlanPreflight: recheck }).execute({
        checklist: { ...h.checklist, tddPlan: baseChecklist.tddPlan }, policyCandidate: h.policyCandidate,
      }, h.exec)).rejects.toThrow(/cancel|aborted/i);
      expect(recheck).toHaveBeenCalledTimes(2);
      expect(h.wikiWrite).not.toHaveBeenCalled();
      expect(h.saved).toHaveLength(0);
      expect(await h.pending()).toMatchObject({ approval: null, savedRef: null });
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });

  it('recovers the server-persisted RunnerScan ref after tool recreation when a TDD candidate omits the caller ref', async () => {
    const h = pendingRunnerScanHarness();
    let blockedMessage = '';
    try { await h.makeSave().execute({ checklist: h.checklist }); }
    catch (error) { blockedMessage = String(error); }
    expect(blockedMessage).toContain('runnerScanRef=');
    const pendingRecord = await h.pending();
    expect(pendingRecord?.ref).toBeDefined();
    const ref = pendingRecord!.ref;
    const candidateChecklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };

    const result = await h.makeSave().execute({ checklist: candidateChecklist, policyCandidate: h.policyCandidate }, h.exec);
    const saved = h.saved.at(-1)!.checklist;
    expect(saved.runnerScanRef).toEqual(ref);
    expect(result.executionContract).toMatchObject({ policy: { sourceRefs: expect.arrayContaining([
      `runnerScan:${ref.sha256}`, 'package.json#scripts.test', 'scripts/check-ask.mjs',
    ]) } });
    expect(result.runnerScanArtifact).toMatchObject({ ref, record: { scan: h.scan } });
    const approvalRef = JSON.parse((result.executionContract as { approvalRef: string }).approvalRef) as { path: string };
    expect(JSON.parse(readFileSync(join(h.artifactRoot, approvalRef.path), 'utf8'))).toMatchObject({ runnerScanRef: ref, runnerScanDigest: ref.sha256 });
    expect(h.ask).toHaveBeenCalledTimes(1);
  });

  it('rejects a caller ref that conflicts with the server-owned pending RunnerScan ref', async () => {
    const h = pendingRunnerScanHarness();
    try { await h.makeSave().execute({ checklist: h.checklist }); } catch { /* expected blocked scan */ }
    const pendingRecord = await h.pending();
    expect(pendingRecord?.ref).toBeDefined();
    const stored = await h.store.readJson(pendingRecord!.ref) as Record<string, unknown>;
    const decoy = { ...stored, evidence: [...(stored.evidence as string[]), 'README.md'], sourceRefs: [...(stored.sourceRefs as string[]), 'README.md'].sort() };
    const wrongRef = await h.store.putJson(decoy);
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };

    await expect(h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate, runnerScanRef: wrongRef }, h.exec))
      .rejects.toThrow(/runner-scan-pending-ref-conflict/i);
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.saved).toHaveLength(0);
  });

  it.each(['removed-ref', 'rewritten-ref', 'missing-artifact', 'modified-artifact'] as const)(
    'blocks a TDD candidate when server-persisted pending RunnerScan is %s', async (failure) => {
      const h = pendingRunnerScanHarness();
      try { await h.makeSave().execute({ checklist: h.checklist }); } catch { /* expected blocked scan */ }
      const pendingRecord = await h.pending();
      expect(pendingRecord?.ref).toBeDefined();
      const ref = pendingRecord!.ref;
      if (failure === 'removed-ref' || failure === 'rewritten-ref') {
        const file = join(h.journalDir, 'events.jsonl');
        const event = JSON.parse(readFileSync(file, 'utf8').trim());
        if (failure === 'removed-ref') delete event.payload.ref;
        else event.payload.ref.sha256 = '0'.repeat(64);
        writeFileSync(file, JSON.stringify(event) + '\n');
      } else if (failure === 'missing-artifact') {
        unlinkSync(join(h.artifactRoot, ref.path));
      } else {
        const record = await h.store.readJson(ref) as Record<string, unknown>;
        writeFileSync(join(h.artifactRoot, ref.path), JSON.stringify({ ...record, evidence: [...(record.evidence as string[]), 'README.md'] }));
      }
      const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };

      await expect(Promise.resolve().then(() => h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec)))
        .rejects.toThrow(/runner-scan-pending-(?:corrupt|unavailable|invalid|context)|runner-scan-(?:invalid-ref|artifact-unavailable|artifact-invalid)/i);
      expect(h.ask).not.toHaveBeenCalled();
      expect(h.saved).toHaveLength(0);
      expect(h.wikiWrite).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      label: 'complete but unresolved', code: 'tdd-runner-undetermined',
      scan: { complete: true, outcomes: [
        { path: 'package.json', status: 'observed' as const }, { path: 'go.mod', status: 'absent' as const },
      ], errors: [] },
    },
    {
      label: 'incomplete', code: 'tdd-scan-incomplete',
      scan: { complete: false, outcomes: [
        { path: 'package.json', status: 'observed' as const }, { path: 'go.mod', status: 'unreadable' as const },
        { path: 'Cargo.toml', status: 'unexamined' as const },
      ], errors: [{ operation: 'read' as const, path: 'go.mod', code: 'EACCES' }] },
    },
  ])('persists a source-bound RunnerScan artifact before blocking an unavailable plan: $label', async ({ code, scan }) => {
    const { store, objects } = planningArtifactStore();
    const wikiWrite = vi.fn(async () => ({ path: 'projects/repo/checklists/should-not-save.md' }));
    const tddPlanPreflight = vi.fn(async () => ({
      ok: false as const, code, reason: 'Runner facts require a runnable user candidate', baseline: null,
      scan, evidence: ['package.json#scripts.test', 'scripts/check-ask.mjs'],
      customScriptFacts: [{ source: 'package.json#scripts.test', command: 'node scripts/check-ask.mjs', localTargets: ['scripts/check-ask.mjs'] }],
    }));
    const saved: unknown[] = [];
    const save = buildPlanningTools(deps({
      wiki: { write: wikiWrite } as unknown as WikiVaultClient,
      contractArtifactStore: store as never, tddPlanPreflight,
      onChecklistSaved(value) { saved.push(value); },
    })).find(tool => tool.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const plan = { version: 1, mode: 'unavailable', unavailable: { reason: 'No safe runner selected', evidence: ['README.md'] } };
    let message = '';
    try {
      await save.execute({ checklist: { ...baseChecklist, targetBranch: 'feature/contracts', tddPlan: plan } });
    } catch (error) { message = String(error); }

    expect(message).toContain(`[${code}]`);
    expect(message).toContain('runnerScanRef=');
    const refText = /runnerScanRef=(\{[^{}]+\})/.exec(message)?.[1];
    expect(refText).toBeDefined();
    const ref = JSON.parse(refText!) as { path: string; sha256: string };
    const artifact = objects.get(ref.path) as Record<string, unknown>;
    expect(ref.sha256).toBe(canonicalDigest(artifact));
    expect(artifact).toMatchObject({
      version: 1, kind: 'tdd-runner-scan',
      context: { repoDir: TEST_REPO, targetBranch: 'feature/contracts', baseline: null },
      scan, evidence: ['package.json#scripts.test', 'scripts/check-ask.mjs'],
      customScriptFacts: [{ source: 'package.json#scripts.test', command: 'node scripts/check-ask.mjs', localTargets: ['scripts/check-ask.mjs'] }],
    });
    expect(artifact.sourceRefs).toEqual(expect.arrayContaining([
      ...scan.outcomes.map(({ path }) => path), 'package.json#scripts.test', 'scripts/check-ask.mjs',
    ]));
    expect(wikiWrite).not.toHaveBeenCalled();
    expect(saved).toHaveLength(0);
  });

  it('binds a later approved candidate, receipt artifact, checklist save and restore to the same scan ref', async () => {
    const { store, objects } = planningArtifactStore();
    const scan = { complete: false, outcomes: [
      { path: 'package.json', status: 'observed' as const }, { path: 'go.mod', status: 'unreadable' as const },
      { path: 'Cargo.toml', status: 'unexamined' as const },
    ], errors: [{ operation: 'read' as const, path: 'go.mod', code: 'EACCES' }] };
    const unavailable = {
      ok: false as const, code: 'tdd-scan-incomplete' as const, reason: 'scan incomplete', baseline: null,
      scan, evidence: ['package.json#scripts.test', 'scripts/check-ask.mjs'],
      customScriptFacts: [{ source: 'package.json#scripts.test', command: 'node scripts/check-ask.mjs', localTargets: ['scripts/check-ask.mjs'] }],
    };
    const ok = successfulPreflight();
    const tddPlanPreflight = vi.fn().mockResolvedValueOnce(unavailable).mockResolvedValue(ok);
    const ask = vi.fn(async (request: { questions: Array<{ detail?: string }> }) => ({
      answers: [{ id: 'planning-policy-approval', selected: ['批准该执行策略'] }],
    }));
    const saved: Array<{ checklist: PlanningChecklist; ref: string; source: 'kb' | 'temp' }> = [];
    const pageBodies = new Map<string, string>();
    const wikiWrite = vi.fn(async (path: string, body: string) => { pageBodies.set(path, body); return { path }; });
    const agent = { session: { id: 'planning-root', header: { origin: 'user', delegationDepth: 0 } }, ctx: { get: (name: string) => name === 'tools'
      ? { schemas: () => [] } : name === 'agentPresets' ? { list: async () => [] } : undefined } };
    const save = buildPlanningTools(deps({
      wiki: { write: wikiWrite, async read(path: string) {
        const rawMd = pageBodies.get(path);
        if (rawMd === undefined) throw new WikiError('kb-rejected', 404, 'page not found');
        return { path, rawMd };
      } } as unknown as WikiVaultClient,
      userQuestions: { ask }, contractArtifactStore: store as never,
      tddPlanPreflight, ownerSessionId: 'session_main',
      onChecklistSaved(value) { saved.push(value); },
    })).find(tool => tool.name === 'planning_checklist_save')! as unknown as {
      execute(args: unknown, exec?: { agent: unknown; signal: AbortSignal }): Promise<Record<string, unknown>>;
    };
    const exec = { agent, signal: new AbortController().signal };
    const unavailablePlan = { version: 1, mode: 'unavailable', unavailable: { reason: 'No safe runner selected', evidence: ['README.md'] } };
    let message = '';
    try {
      await save.execute({ checklist: { ...baseChecklist, targetBranch: 'feature/contracts', tddPlan: unavailablePlan } }, exec);
    } catch (error) { message = String(error); }
    const refText = /runnerScanRef=(\{[^{}]+\})/.exec(message)?.[1];
    expect(refText).toBeDefined();
    const runnerScanRef = JSON.parse(refText!) as { path: string; sha256: string; mediaType: string; complete: boolean };
    const policyCandidate = {
      repo: { repoDir: TEST_REPO, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
      targets: [{ id: 'story-1', text: 'u', mandatory: true }],
      runnerConstraints: ['runner=vitest; source=package.json#scripts.test; command=["npx","vitest","run","{testFile}"]'],
      dependencyGrants: [], environmentEffects: [],
      verificationRequirements: [{ targetId: 'story-1', layer: 'unit', method: 'automated', gapId: null }],
      exactFiles: [], gaps: [], featurePushRequired: false,
    };

    const result = await save.execute({
      checklist: { ...baseChecklist, requirementName: 'Scan-bound planning', targetBranch: 'feature/contracts' }, policyCandidate, runnerScanRef,
    }, exec);
    const frozen = saved.at(-1)!.checklist;
    expect(frozen.runnerScanRef).toEqual(runnerScanRef);
    expect(result.executionContract).toMatchObject({ policy: { sourceRefs: expect.arrayContaining([
      `runnerScan:${runnerScanRef.sha256}`, 'package.json#scripts.test', 'scripts/check-ask.mjs',
    ]) } });
    const detailText = ask.mock.calls[0]![0].questions[0]!.detail ?? '';
    expect(detailText).toContain('自动化测试工具检查：扫描不完整');
    expect(detailText).toContain(runnerScanRef.sha256);
    expect(detailText).toContain('package\\.json');
    expect(detailText).toContain('node scripts\\/check\\-ask\\.mjs');
    expect(detailText).not.toContain('runnerScanArtifact');
    expect(detailText).not.toContain('```json');
    const approvalRef = JSON.parse((result.executionContract as { approvalRef: string }).approvalRef) as { path: string };
    expect(objects.get(approvalRef.path)).toMatchObject({
      version: 2, kind: 'planning-policy-delta-approval', runnerScanRef, runnerScanDigest: runnerScanRef.sha256,
    });

    const checklistPage = pageBodies.get(String(result.ref));
    expect(checklistPage).toBeDefined();
    const restoredChecklist = extractChecklistJson(checklistPage!);
    expect(restoredChecklist?.runnerScanRef).toEqual(runnerScanRef);
    const restoreResult = await save.execute({ checklist: restoredChecklist, restoreRef: String(result.ref) }, exec);
    expect(restoreResult.runnerScanArtifact).toMatchObject({ ref: runnerScanRef, record: { scan } });
    expect(saved.at(-1)!.checklist.runnerScanRef).toEqual(runnerScanRef);
    expect(objects.get(runnerScanRef.path)).toMatchObject({ scan });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(wikiWrite).toHaveBeenCalledTimes(1);

    const approvalArtifact = objects.get(approvalRef.path) as Record<string, unknown>;
    objects.set(approvalRef.path, { ...approvalArtifact, runnerScanDigest: '0'.repeat(64) });
    wikiWrite.mockClear();
    await expect(save.execute({ checklist: restoredChecklist, restoreRef: String(result.ref) }, exec)).rejects.toThrow(/policy-baseline-invalid-contract/i);
    expect(wikiWrite).not.toHaveBeenCalled();
  });

  it.each(['missing', 'modified'] as const)('refuses checklist restore when its RunnerScan artifact is %s', async (failure) => {
    const original = {
      version: 1, kind: 'tdd-runner-scan',
      context: { repoDir: TEST_REPO, targetBranch: 'feature/contracts', baseline: null },
      scan: { complete: false, outcomes: [{ path: 'Makefile', status: 'unexamined' }], errors: [] },
      evidence: ['Makefile#test'], recommendation: null,
      sourceRefs: ['Makefile', 'Makefile#test'],
    };
    const ref = { path: 'objects/runner-scan.json', sha256: canonicalDigest(original), mediaType: 'application/json', complete: true };
    const { store, objects } = planningArtifactStore();
    if (failure === 'modified') objects.set(ref.path, { ...original, scan: { complete: false, outcomes: [{ path: 'Makefile', status: 'absent' }], errors: [] } });
    const wikiWrite = vi.fn(async (path: string) => ({ path }));
    const save = buildPlanningTools(deps({
      wiki: { write: wikiWrite, read: async (path: string) => ({ path, rawMd: formatChecklistBody(baseChecklist) }) } as unknown as WikiVaultClient,
      contractArtifactStore: store as never,
      tddPlanPreflight: async () => (successfulPreflight()),
    })).find(tool => tool.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };

    await expect(save.execute({
      checklist: { ...baseChecklist, targetBranch: 'feature/contracts', runnerScanRef: ref },
      restoreRef: 'projects/repo/checklists/approved.md',
    })).rejects.toThrow(/runner-scan-(?:artifact-)?(?:missing|invalid|digest|unavailable)/i);
    expect(wikiWrite).not.toHaveBeenCalled();
  });

  it('T05 candidate approval, checklist save and adapter-only restore reuse one receipt without reasking', async () => {
    const f = await planningFixture();
    try {
      const approved = await f.planning.approvePolicy(f.policy.body);
      await f.planning.saveChecklist(approved);
      const restored = await f.planning.restartAndRestore(approved);
      expect(restored.policyRef).toEqual(approved.policyRef);
      expect(f.questions.askCount).toBe(1);
    } finally { await f.dispose(); }
  });

  it('shows a safe policy field path and repair action before requesting approval', async () => {
    const ask = vi.fn(async () => ({ answers: [{ id: 'planning-policy-approval', selected: ['批准该执行策略'] }] }));
    const wiki = { write: vi.fn(async () => ({ path: 'projects/repo/checklists/s.md' })) } as unknown as WikiVaultClient;
    const { store } = planningArtifactStore();
    const policyCandidate = {
      repo: { repoDir: TEST_REPO, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
      targets: [{ id: 'story-1', text: '', mandatory: true }],
      runnerConstraints: ['runner=vitest; source=package.json#scripts.test; command=["npx","vitest","run","{testFile}"]'],
      dependencyGrants: [], environmentEffects: [],
      verificationRequirements: [{ targetId: 'story-1', layer: 'unit', method: 'automated', gapId: null }],
      exactFiles: [], gaps: [], featurePushRequired: false,
    };
    const save = buildPlanningTools(deps({ wiki, userQuestions: { ask }, contractArtifactStore: store as never, tddPlanPreflight: async () => successfulPreflight() }))
      .find(tool => tool.name === 'planning_checklist_save')! as unknown as { execute(args: unknown, exec?: typeof planningExec): Promise<unknown> };

    await expect(save.execute({
      checklist: { ...baseChecklist, targetBranch: 'feature/contracts' }, policyCandidate,
    }, planningExec)).rejects.toThrow(/targets\[0\]\.text.*Correct the policy structure or explicit references/i);
    expect(ask).not.toHaveBeenCalled();
    expect(wiki.write).not.toHaveBeenCalled();
  });

  it('approves and stores an explicit policy candidate before saving the contract checklist', async () => {
    const objects = new Map<string, unknown>();
    const artifactStore = {
      async putJson(value: unknown) {
        const sha256 = canonicalDigest(value);
        const ref = { path: `objects/${sha256}.json`, sha256, mediaType: 'application/json', complete: true };
        objects.set(ref.path, structuredClone(value));
        return ref;
      },
      async readJson(ref: { path: string }) { return structuredClone(objects.get(ref.path)); },
      async putOutput() { throw new Error('not used'); },
    };
    const policyCandidate = {
      repo: { repoDir: TEST_REPO, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
      targets: [{ id: 'story-1', text: 'u', mandatory: true }],
      runnerConstraints: ['runner=vitest; source=package.json#scripts.test; command=["npx","vitest","run","{testFile}"]'], dependencyGrants: [], environmentEffects: [],
      verificationRequirements: [{ targetId: 'story-1', layer: 'unit', method: 'automated', gapId: null }],
      exactFiles: [], gaps: [], featurePushRequired: false,
    };
    const agent = { session: { id: 'planning-root', header: { origin: 'user', delegationDepth: 0 } }, ctx: { get: (name: string) => name === 'tools'
      ? { schemas: () => [] } : name === 'agentPresets' ? { list: async () => [] } : undefined } };
    let approvalRequest: { agent?: unknown; signal?: AbortSignal; questions: Array<{ id: string; detail?: string }> } | undefined;
    const ask = vi.fn(async (request: { agent?: unknown; signal?: AbortSignal; questions: Array<{ id: string; detail?: string }> }) => {
      approvalRequest = request;
      return { answers: [{ id: 'planning-policy-approval', selected: ['批准该执行策略'] }] };
    });
    const write = vi.fn(async () => ({ path: 'projects/repo/checklists/approved.md' }));
    const d = deps({
      wiki: { write } as unknown as WikiVaultClient,
      userQuestions: { ask },
      tddPlanPreflight: async () => successfulPreflight(),
      ownerSessionId: 'session_main',
      contractArtifactStore: artifactStore,
    } as unknown as Partial<Parameters<typeof buildPlanningTools>[0]>);
    const save = buildPlanningTools(d).find(x => x.name === 'planning_checklist_save')! as unknown as {
      execute(args: unknown, exec: { agent: unknown; signal: AbortSignal }): Promise<Record<string, unknown>>;
    };

    const result = await save.execute({ checklist: { ...baseChecklist, targetBranch: 'feature/contracts' }, policyCandidate } as never, {
      agent, signal: new AbortController().signal,
    });

    expect(ask).toHaveBeenCalledTimes(1);
    expect(approvalRequest?.agent).toBe(agent);
    expect(approvalRequest?.signal).toBeInstanceOf(AbortSignal);
    const approvalDetail = approvalRequest?.questions[0]?.detail ?? '';
    expect(approvalDetail).toContain('策略指纹（完整 SHA-256');
    expect(approvalDetail).toContain(canonicalDigest(policyCandidate));
    expect(approvalDetail).toContain('环境复检：通过');
    expect(approvalDetail).not.toContain('tddPreflight');
    expect(approvalDetail).not.toContain('```json');
    expect(result).toMatchObject({ ok: true, executionContract: {
      version: 2, policy: { ref: { digest: canonicalDigest(policyCandidate) }, body: policyCandidate }, approvalRef: expect.any(String),
    } });
    expect(write).toHaveBeenCalledTimes(1);
  });

  it.each(['kb-create', 'kb-restore', 'temp-fallback'])('does not approve unknown runner as unavailable or save after %s', async (storage) => {
    const plan = { version: 1 as const, mode: 'unavailable' as const, unavailable: { reason: 'offline toolchain policy', evidence: ['README.md'] } };
    const scan = { complete: true, outcomes: [{ path: 'package.json', status: 'absent' as const }], errors: [] };
    const evidence = ['README.md'];
    const preflight = { ok: false, code: 'tdd-runner-undetermined', reason: 'Do not accept unavailable; continue clarifying', scan, evidence };
    const write = storage === 'temp-fallback'
      ? vi.fn(async () => { throw Object.assign(new Error('kb-unreachable'), { code: 'kb-unreachable' }); })
      : vi.fn(async () => ({ path: 'projects/repo/checklists/confirmed.md' }));
    const agent = { session: { id: 'planning-root', header: { origin: 'user', delegationDepth: 0 } }, ctx: { get: (name: string) => name === 'tools'
      ? { schemas: () => [] } : name === 'agentPresets' ? { list: async () => [] } : undefined } };
    const ask = vi.fn(async (request: { agent?: unknown; signal?: AbortSignal }) => {
      if (request.agent !== agent || !request.signal) throw new Error('confirmation lost execution identity or cancellation');
      return { answers: [{ id: 'tdd-plan-approval', selected: ['批准本次修订'] }] };
    });
    const d = deps({ wiki: { write, read: async (path: string) => ({ path, rawMd: formatChecklistBody(baseChecklist) }) } as unknown as WikiVaultClient, tddPlanPreflight: async () => preflight, userQuestions: { ask } });
    const tool = buildPlanningTools(d).find(x => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown, exec: { agent: unknown; signal: AbortSignal }): Promise<{ ok: boolean; source: string; ref: string; tddPreflight: unknown }> };
    const restoreRef = 'projects/repo/checklists/confirmed.md';
    await expect(tool.execute({ checklist: { ...baseChecklist, tddPlan: plan }, ...(storage === 'kb-restore' ? { restoreRef } : {}) }, { agent, signal: new AbortController().signal }))
      .rejects.toThrow(/tdd-runner-undetermined.*not proof that no safe test path exists.*not saved/i);
    expect(ask).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it.each(['approve', 'cancel', 'missing-ui', 'incomplete', 'changed-scan', 'runner-found', 'ambiguous', 'unexpected-ok'])('keeps unavailable blocked until P supplies a runnable candidate: %s', async (scenario) => {
    const unresolved = { ok: false, code: 'tdd-runner-undetermined', reason: 'No runner', evidence: ['README.md'], scan: { complete: true, outcomes: [{ path: 'package.json', status: 'absent' as const }], errors: [] } };
    const first = scenario === 'unexpected-ok' ? { ok: true } : scenario === 'incomplete' ? { ...unresolved, code: 'tdd-scan-incomplete', scan: {
      complete: false, outcomes: [{ path: 'package.json', status: 'unexamined' as const }], errors: [],
    } }
      : scenario === 'ambiguous' ? { ...unresolved, code: 'tdd-test-pattern-ambiguous' } : unresolved;
    const second = scenario === 'changed-scan' ? { ...unresolved, scan: { ...unresolved.scan, outcomes: [{ path: 'package.json', status: 'observed' as const }] } }
      : scenario === 'runner-found' ? { ...unresolved, code: 'tdd-runner-already-available' } : unresolved;
    const tddPlanPreflight = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const ask = vi.fn(async () => ({ answers: [{ id: 'tdd-plan-approval', selected: [scenario === 'cancel' ? '取消并保持阻塞' : '批准本次修订'] }] }));
    const d = deps({ tddPlanPreflight, userQuestions: scenario === 'missing-ui' ? undefined : { ask } });
    const save = buildPlanningTools(d).find(x => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const result = save.execute({ checklist: { ...baseChecklist, tddPlan: { version: 1, mode: 'unavailable', unavailable: { reason: 'offline toolchain policy', evidence: ['README.md'] } } } });
    if (scenario === 'incomplete') await expect(result).rejects.toThrow(/tdd-scan-incomplete.*package.json/i);
    else if (scenario === 'unexpected-ok') await expect(result).rejects.toThrow(/unavailable conflicts/i);
    else if (scenario === 'runner-found') await expect(result).rejects.toThrow(/tdd-runner-undetermined/i);
    else await expect(result).rejects.toThrow(/tdd-runner-undetermined|tdd-test-pattern-ambiguous/i);
    expect(ask).not.toHaveBeenCalled();
    expect(d.wiki.write).not.toHaveBeenCalled();
  });

  it('fails closed for unavailable when the scan dependency is missing', async () => {
    const d = deps();
    const save = buildPlanningTools(d).find(x => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(save.execute({ checklist: { ...baseChecklist, tddPlan: { version: 1, mode: 'unavailable', unavailable: { reason: 'unknown runner', evidence: ['README.md'] } } } })).rejects.toThrow(/service-unavailable/);
    expect(d.wiki.write).not.toHaveBeenCalled();
  });

  it('TDD clarification preflight blocks an unverified plan before capability probes or KB writes', async () => {
    const tddPlanPreflight = vi.fn(async () => ({
      ok: false, code: 'tdd-source-unverified',
      reason: 'package.json baseline does not contain the declared runner source',
    }));
    const d = deps({ tddPlanPreflight });
    const probe = vi.fn(d.probe.probe);
    const save = buildPlanningTools({ ...d, probe: { probe } })
      .find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(save.execute({ checklist: baseChecklist })).rejects.toThrow(/tdd-source-unverified.*not saved/i);
    expect(tddPlanPreflight).toHaveBeenCalledWith(TEST_REPO, null, baseChecklist.tddPlan);
    expect(probe).not.toHaveBeenCalled();
    expect(d.wiki.write).not.toHaveBeenCalled();
  });

  it('planning_checklist_save: 合法清单写 KB 返回 ref', async () => {
    const tools = buildPlanningTools(deps());
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ checklist: baseChecklist }) as { ok: true; source: string; repoPath: string; ref: string };
    expect(res.ok).toBe(true);
    expect(res.source).toBe('kb');
    expect(res.repoPath).toBe(TEST_REPO);
    expect(res.ref).toMatch(/^projects\/repo\/checklists\/.+\.md$/); // localPath=TEST_REPO → repoSlug='repo'
  });
  it('planning_checklist_save: KB 不可达 → 重试一次后兜底临时目录，并显式回传 kbWriteFailed', async () => {
    const write = vi.fn(async () => { const e = new Error('kb-unreachable'); (e as { code?: string }).code = 'kb-unreachable'; throw e; });
    const wiki = { write } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ wiki }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ checklist: baseChecklist }) as { ok: true; source: 'temp'; ref: string; kbWriteFailed: boolean; attempts: number; kbError: { message: string } };
    expect(res.source).toBe('temp');
    expect(res.ref).toContain('/tmp/checklists/');
    expect(res.kbWriteFailed).toBe(true);
    expect(res.attempts).toBe(2);
    expect(res.kbError.message).toContain('kb-unreachable');
    expect(write).toHaveBeenCalledTimes(2);
  });
  it('planning_checklist_save: KB 首次失败、重试成功 → source kb（不落临时目录）', async () => {
    const write = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('kb-unreachable'), { code: 'kb-unreachable' }))
      .mockResolvedValueOnce({ path: 'projects/repo/checklists/s.md' });
    const tools = buildPlanningTools(deps({ wiki: { write } as unknown as WikiVaultClient }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ checklist: baseChecklist }) as { source: string; ref: string };
    expect(res.source).toBe('kb');
    expect(res.ref).toMatch(/^projects\/repo\/checklists\//);
    expect(write).toHaveBeenCalledTimes(2);
  });
  it('evidence 反查用服务端预取记录：提交的 manifest 没抄 findings 也能通过', async () => {
    const manifest = {
      repo: { localPath: TEST_REPO, dirtyFiles: [] },
      files: [],
      findings: [{ question: 'q', conclusion: 'c', evidence: [{ path: 'src/hooks/useFetch.js', lines: '45-46', excerpt: 'controller.value?.abort()' }] }],
    };
    const spawnPrefetch = vi.fn(async () => JSON.stringify(manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const pf = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<unknown> };
    await pf.execute({ scope: 'useFetch', repoPath: TEST_REPO });
    const save = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const cl = {
      ...baseChecklist,
      clarifications: [{ q: '防重复?', a: '完整决策：复用 useFetch 的 abort 语义，不新增节流', evidence: [{ path: 'src/hooks/useFetch.js', lines: '45-46' }] }],
    };
    await expect(save.execute({ checklist: cl })).resolves.toMatchObject({ source: 'kb' });
  });
  it('evidence 未预取且 manifest 也未声明 → 仍然拒收（无凭据引用）', async () => {
    const tools = buildPlanningTools(deps());
    const save = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const cl = {
      ...baseChecklist,
      clarifications: [{ q: 'q', a: '完整决策：复用 useFetch 的 abort 语义', evidence: [{ path: 'src/hooks/useFetch.js', lines: '45-46' }] }],
    };
    await expect(save.execute({ checklist: cl })).rejects.toThrow(/not backed by the prefetch manifest/);
  });
  it('planning_checklist_save: schema 非法 → 抛错拒绝', async () => {
    const tools = buildPlanningTools(deps());
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const bad = { ...baseChecklist, spec: { ...baseChecklist.spec, testing: '' } };
    await expect(t.execute({ checklist: bad })).rejects.toThrow(/spec.testing/);
  });
  it('planning_checklist_save: plan 模式必须显式列出 implementationFiles（无新增源码时为 []）', async () => {
    const t = buildPlanningTools(deps()).find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const plan = {
      version: 1,
      mode: 'tdd',
      plan: {
        runner: 'vitest', command: ['npx', 'vitest', 'run', '{testFile}'],
        source: 'package.json#devDependencies.vitest', devDependencies: { vitest: '3.2.4' },
        writeFiles: [], testFiles: ['tests/a.spec.ts'], testSkeleton: 'tests/a.spec.ts',
        installCommand: ['npm', 'install', '--save-dev', 'vitest@3.2.4'], probeCommand: ['npx', 'vitest', '--version'],
      },
    };
    await expect(t.execute({ checklist: { ...baseChecklist, tddPlan: plan } })).rejects.toThrow(/implementationFiles/);
  });
  it('planning_checklist_save: 落库 body 已格式化（标题【需求】+ 各段 markdown，非裸 JSON）', async () => {
    const wiki = { write: vi.fn(async () => ({ path: 'projects/repo/checklists/s.md' })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ wiki }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    await t.execute({ checklist: baseChecklist });
    const body = String((wiki.write as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] ?? '');
    expect(body.startsWith('# 【需求】p')).toBe(true);
    expect(body).toContain('## Spec');
    expect(body).toContain('## 澄清问答');
    // 非裸 JSON 断言限定人读段：机读段（页尾 checklist-json 注释）是设计内无损 JSON，不属"裸 dump"回归
    const human = body.slice(0, body.indexOf('<!-- dsh-swarm:checklist-json'));
    expect(human).not.toContain('"problem"');
  });
  it('planning_prefetch: 派只读子代理并返回 manifest', async () => {
    const spawnPrefetch = vi.fn(async (_prompt: string, _ws?: string, _parent?: unknown, _signal?: unknown) => JSON.stringify(baseChecklist.manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ scope: '登录模块', repoPath: TEST_REPO }) as { ok: true; manifest: unknown };
    expect(spawnPrefetch).toHaveBeenCalled();
    expect((res.manifest as { repo: { localPath: string } }).repo.localPath).toBe(TEST_REPO);
  });
  it('planning_prefetch: 未捕获 workspace → 结构化拒绝且不派发', async () => {
    const spawnPrefetch = vi.fn(async (_prompt: string, _workspaceDir?: string) => JSON.stringify(baseChecklist.manifest));
    const tools = buildPlanningTools(deps({ resolveWorkspaceDir: () => null, spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const result = await t.execute({ scope: '登录模块' });
    expect(result).toMatchObject({ ok: false, retriable: true, code: 'workspace-missing' });
    expect(String(result.nextAction)).toContain(DEFAULT_PREFIX_ROUTES.plan);
    expect(spawnPrefetch).not.toHaveBeenCalled();
  });
  it('planning_prefetch: repoPath 与捕获目标不符 → 指明目标并拒绝派发', async () => {
    const spawnPrefetch = vi.fn(async (_prompt: string, _workspaceDir?: string) => JSON.stringify(baseChecklist.manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const result = await t.execute({ scope: '登录模块', repoPath: OTHER_TEST_REPO });
    expect(result).toMatchObject({ ok: false, retriable: true, code: 'workspace-mismatch', expectedPath: TEST_REPO });
    expect(String(result.nextAction)).toContain(TEST_REPO);
    expect(spawnPrefetch).not.toHaveBeenCalled();
  });
  it('planning_prefetch: fan-out 携带的顶层 repoPath 与捕获目标不符 → 拒绝派发', async () => {
    const spawnPrefetch = vi.fn(async () => JSON.stringify(baseChecklist.manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const result = await t.execute({ repoPath: OTHER_TEST_REPO, tasks: [{ scope: '后端' }, { scope: '前端' }] });
    expect(result).toMatchObject({ ok: false, retriable: true, code: 'workspace-mismatch', expectedPath: TEST_REPO });
    expect(String(result.nextAction)).toContain(TEST_REPO);
    expect(spawnPrefetch).not.toHaveBeenCalled();
  });
  it('planning_prefetch: 显式空 task repoPath → 拒绝派发', async () => {
    const spawnPrefetch = vi.fn(async () => JSON.stringify(baseChecklist.manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const result = await t.execute({ tasks: [{ scope: '后端', repoPath: '' }] });
    expect(result).toMatchObject({ ok: false, retriable: true, code: 'requested-path-missing', expectedPath: TEST_REPO });
    expect(String(result.nextAction)).toContain(TEST_REPO);
    expect(spawnPrefetch).not.toHaveBeenCalled();
  });
  it('planning_prefetch: repoPath 省略时使用捕获目标派发', async () => {
    const spawnPrefetch = vi.fn(async (_prompt: string, _workspaceDir?: string) => JSON.stringify(baseChecklist.manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<unknown> };
    await t.execute({ scope: '登录模块' });
    expect(spawnPrefetch.mock.calls[0]?.[1]).toBe(TEST_REPO);
  });
  it('planning_prefetch: fan-out 的不同符号链接路径解析为同一目标后统一派发', async () => {
    const alias = join(TEST_REPO_BASE, 'repo-alias');
    symlinkSync(TEST_REPO, alias, 'dir');
    const spawnPrefetch = vi.fn(async (_prompt: string, _workspaceDir?: string) => JSON.stringify(baseChecklist.manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const result = await t.execute({ tasks: [
      { scope: '后端', repoPath: TEST_REPO },
      { scope: '前端', repoPath: alias },
    ] });
    expect(result.ok).toBe(true);
    expect(spawnPrefetch).toHaveBeenCalledTimes(2);
    expect(spawnPrefetch.mock.calls.map((call) => call[1])).toEqual([TEST_REPO, TEST_REPO]);
  });
  it('planning_prefetch: 任一 child 回报目标外仓库 → 整批拒绝且不记证据或写 KB', async () => {
    const foreignManifest = {
      repo: { localPath: OTHER_TEST_REPO, dirtyFiles: [] },
      files: Array.from({ length: 120 }, (_, index) => ({
        path: `src/foreign-${index}.ts`, expected: 'exists' as const, note: 'x'.repeat(500),
      })),
      findings: [{ question: 'foreign fact', conclusion: 'foreign evidence', evidence: [{
        path: 'src/foreign-secret.ts', lines: '1', excerpt: 'not from the captured target',
      }] }],
    };
    const spawnPrefetch = vi.fn(async () => JSON.stringify(foreignManifest));
    const wiki = { write: vi.fn(async (path: string) => ({ path })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ spawnPrefetch, wiki }));
    const prefetch = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const result = await prefetch.execute({ tasks: [{ scope: '一' }, { scope: '二' }] });
    expect(result).toMatchObject({ ok: false, retriable: true, code: 'workspace-mismatch', expectedPath: TEST_REPO });
    expect(wiki.write).not.toHaveBeenCalled();

    const save = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const checklist = {
      ...baseChecklist,
      clarifications: [{ q: '结论?', a: '完整决策正文：仅使用捕获仓库中的实现', evidence: [{ path: 'src/foreign-secret.ts', lines: '1' }] }],
    };
    await expect(save.execute({ checklist })).rejects.toThrow(/not backed by the prefetch manifest/);
  });
  it('planning_prefetch: facts 逐条写入 prompt，要求每点回一条 findings 证据', async () => {
    const spawnPrefetch = vi.fn(async (_prompt: string) => JSON.stringify({
      ...baseChecklist.manifest,
      findings: ['状态枚举在哪定义', '是否有现成 hook'].map(question => ({
        question, conclusion: '已从仓库源码核实。', evidence: [{ path: 'src/login.ts', lines: '1', excerpt: 'export const loginState = {};' }],
      })),
    }));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<unknown> };
    await t.execute({ scope: '登录模块', facts: ['状态枚举在哪定义', '是否有现成 hook'], repoPath: TEST_REPO });
    const prompt = String(spawnPrefetch.mock.calls[0]![0]);
    expect(prompt).toContain('1. 状态枚举在哪定义');
    expect(prompt).toContain('2. 是否有现成 hook');
    expect(prompt).toContain('待查证事实点（逐条必须回一条 findings）');
  });
  it('planning_prefetch: prompt 只含任务体，不重复规则/证据/输出契约（单源在 PREFETCH_PERSONA）', async () => {
    const spawnPrefetch = vi.fn(async (_prompt: string) => JSON.stringify({
      ...baseChecklist.manifest,
      findings: [{ question: '状态枚举在哪定义', conclusion: '已从仓库源码核实。', evidence: [{ path: 'src/login.ts', lines: '1', excerpt: 'export const loginState = {};' }] }],
    }));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<unknown> };
    await t.execute({ scope: '登录模块', facts: ['状态枚举在哪定义'], repoPath: TEST_REPO });
    const prompt = String(spawnPrefetch.mock.calls[0]![0]);
    expect(prompt).not.toContain('证据规则');
    expect(prompt).not.toContain('输出：仅输出一个 JSON 对象');
    expect(prompt).not.toContain('"findings":[{"question"');
  });
  it('planning_prefetch: 未给 facts 时提示按 scope 自行拆分事实点', async () => {
    const spawnPrefetch = vi.fn(async (_prompt: string) => JSON.stringify(baseChecklist.manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<unknown> };
    await t.execute({ scope: '登录模块', repoPath: TEST_REPO });
    expect(String(spawnPrefetch.mock.calls[0]![0])).toContain('按 scope 自行拆分');
  });
  it('planning_prefetch: tasks[] 扇出 N 个子代理（并发）并合并 files/findings', async () => {
    const spawnPrefetch = vi.fn(async (prompt: string) => {
      const scope = /scope: (.+)/.exec(prompt)?.[1]?.trim() ?? '';
      const path = scope === '后端' ? 'src/a.ts' : 'src/b.ts';
      const question = scope === '后端' ? '枚举在哪' : scope;
      return JSON.stringify({
        repo: { localPath: TEST_REPO, dirtyFiles: [] },
        files: [{ path, expected: 'exists' }],
        findings: [{ question, conclusion: `${scope} 结论`, evidence: [{ path, lines: '1-2', excerpt: 'x' }] }],
      });
    });
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ tasks: [{ scope: '后端', facts: ['枚举在哪'] }, { scope: '前端' }] }) as {
      ok: true;
      manifest: { files: Array<{ path: string }>; findings: Array<{ question: string }> };
      tasks: unknown[];
    };
    expect(spawnPrefetch).toHaveBeenCalledTimes(2);
    expect(res.manifest.files.map((f) => f.path)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(res.manifest.findings.map((f) => f.question)).toEqual(['枚举在哪', '前端']);
    expect(res.tasks).toHaveLength(2);
  });
  it('planning_prefetch: 子代理提供方失败不重试，其他 task 仍返回 partial + failedTasks', async () => {
    const spawnPrefetch = vi.fn(async (prompt: string) => {
      if (prompt.includes('scope: 前端')) throw new Error('child crashed');
      return JSON.stringify({ repo: { localPath: TEST_REPO, dirtyFiles: [] }, files: [] });
    });
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const res = await t.execute({ tasks: [{ scope: '后端' }, { scope: '前端' }] });
    expect(res.partial).toBe(true);
    expect(res.failedTasks).toEqual([expect.objectContaining({ scope: '前端', attempts: 1, error: expect.stringContaining('provider invocation failed: child crashed') })]);
    expect((res.tasks as unknown[])).toHaveLength(1);
    expect(spawnPrefetch).toHaveBeenCalledTimes(2);
  });
  it('planning_prefetch: 格式失败触发一次自纠重试，重试 prompt 带校验错误原文', async () => {
    let frontAttempts = 0;
    const spawnPrefetch = vi.fn(async (prompt: string) => {
      if (prompt.includes('scope: 前端')) {
        frontAttempts += 1;
        if (frontAttempts === 1) return JSON.stringify({ repo: { localPath: '', dirtyFiles: [] }, files: [] });
        expect(prompt).toContain('Retry after validation failure');
        expect(prompt).toContain('repo.localPath');
        return JSON.stringify({ repo: { localPath: TEST_REPO, dirtyFiles: [] }, files: [] });
      }
      return JSON.stringify({ repo: { localPath: TEST_REPO, dirtyFiles: [] }, files: [] });
    });
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const res = await t.execute({ tasks: [{ scope: '后端' }, { scope: '前端' }] });
    expect(res.partial).toBeUndefined();
    expect((res.tasks as unknown[])).toHaveLength(2);
    expect(frontAttempts).toBe(2);
  });
  it('planning_prefetch: cancelled child failure stops before self-correction retry', async () => {
    const controller = new AbortController();
    const spawnPrefetch = vi.fn(async () => {
      controller.abort(new Error('caller cancelled after first child error'));
      throw new Error('child stopped after cancellation');
    });
    const t = buildPlanningTools(deps({ spawnPrefetch })).find(tool => tool.name === 'planning_prefetch')! as unknown as {
      execute(args: unknown, exec?: typeof planningExec): Promise<unknown>;
    };
    await expect(t.execute({ scope: '登录入口', facts: ['登录字段在哪里'], repoPath: TEST_REPO }, {
      ...planningExec, signal: controller.signal,
    })).rejects.toThrow('caller cancelled after first child error');
    expect(spawnPrefetch).toHaveBeenCalledTimes(1);
  });
  it('planning_prefetch: provider capability failures are reported without a validation retry', async () => {
    const spawnPrefetch = vi.fn(async () => { throw new Error('host-tools-pending: no child tools registered'); });
    const t = buildPlanningTools(deps({ spawnPrefetch })).find(tool => tool.name === 'planning_prefetch')! as unknown as {
      execute(args: unknown): Promise<unknown>;
    };
    const error = await t.execute({ scope: '知识库索引', facts: ['索引入口在哪里'], repoPath: TEST_REPO }).then(
      () => undefined, value => value as AggregateError,
    );
    expect(error).toBeInstanceOf(AggregateError);
    expect(error?.errors[0]).toContain('scope="知识库索引"');
    expect(error?.errors[0]).toContain('host-tools-pending: no child tools registered');
    expect(spawnPrefetch).toHaveBeenCalledTimes(1);
  });
  it('planning_prefetch: requested facts get one repair then remain explicitly partial when still missing', async () => {
    let frontendAttempts = 0;
    const prompts: string[] = [];
    const spawnPrefetch = vi.fn(async (prompt: string) => {
      prompts.push(prompt);
      if (prompt.includes('scope: 后端')) return JSON.stringify({
        repo: { localPath: TEST_REPO, dirtyFiles: [] }, files: [{ path: 'src/backend.ts', expected: 'exists' }],
        findings: [{ question: '后端路由注册在哪里', conclusion: '在 router.ts 注册。', evidence: [{ path: 'src/backend.ts', lines: '1', excerpt: 'router.register' }] }],
      });
      frontendAttempts += 1;
      return JSON.stringify({ repo: { localPath: TEST_REPO, dirtyFiles: [] }, files: [] });
    });
    const t = buildPlanningTools(deps({ spawnPrefetch })).find(tool => tool.name === 'planning_prefetch')! as unknown as {
      execute(args: unknown): Promise<Record<string, unknown>>;
    };
    const result = await t.execute({ tasks: [
      { scope: '后端', facts: ['后端路由注册在哪里'] },
      { scope: '前端', facts: ['表单字段从哪里读取'] },
    ] });
    expect(frontendAttempts).toBe(2);
    expect(prompts[2]).toContain('Retry after validation failure');
    expect(result).toMatchObject({ partial: true, failedTasks: [expect.objectContaining({
      scope: '前端', attempts: 2, error: expect.stringContaining('requested facts[0]'),
    })] });
    expect((result.tasks as Array<{ scope: string }>).map(task => task.scope)).toEqual(['后端']);
    expect((result.manifest as { findings: Array<{ question: string }> }).findings.map(item => item.question)).toEqual(['后端路由注册在哪里']);
  });
  it('planning_prefetch: 两次格式校验失败后 AggregateError 点名每个 scope 与原因', async () => {
    const spawnPrefetch = vi.fn(async () => 'not JSON');
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<unknown> };
    const error = await t.execute({ tasks: [{ scope: '后端' }, { scope: '前端' }] }).then(
      () => undefined, value => value as AggregateError,
    );
    expect(error).toBeInstanceOf(AggregateError);
    expect(error?.message).toContain('Inspect the scope-specific causes');
    expect(error?.message).toContain('tasks[0] scope="后端"');
    expect(error?.message).toContain('manifest validation failed');
    expect(error?.message).toContain('tasks[1] scope="前端"');
    expect(error?.errors.join('\n')).toContain('tasks[0] scope="后端"');
    expect(error?.errors.join('\n')).toContain('tasks[1] scope="前端"');
    expect(error?.errors.join('\n')).toContain('manifest validation failed');
    expect(spawnPrefetch).toHaveBeenCalledTimes(4);
  });
  it('planning_prefetch: tasks[] 指向不同目录 → 按捕获目标拒绝且不派发', async () => {
    const spawnPrefetch = vi.fn(async () => JSON.stringify({ repo: { localPath: TEST_REPO, dirtyFiles: [] }, files: [] }));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const res = await t.execute({ tasks: [{ scope: 'a', repoPath: TEST_REPO }, { scope: 'b', repoPath: OTHER_TEST_REPO }] });
    expect(res).toMatchObject({ ok: false, retriable: true, code: 'workspace-mismatch', expectedPath: TEST_REPO });
    expect(String(res.nextAction)).toContain(TEST_REPO);
    expect(spawnPrefetch).not.toHaveBeenCalled();
  });
  it('planning_prefetch: scope 与 tasks 均缺 → 结构化 retriable（空参不自纠不返回）', async () => {
    const tools = buildPlanningTools(deps({ spawnPrefetch: vi.fn() }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const res = await t.execute({});
    expect(res).toMatchObject({ ok: false, retriable: true });
    expect(String(res.error)).toMatch(/non-empty scope/);
    expect(String(res.nextAction)).toContain('Do not treat this error as a result');
    expect(res.example).toHaveProperty('tasks');
  });
  it('planning_prefetch: 未给 category → 默认 code，单任务派发一次', async () => {
    const spawnPrefetch = vi.fn(async (_prompt: string) => JSON.stringify(baseChecklist.manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<unknown> };
    await t.execute({ scope: '登录模块', repoPath: TEST_REPO });
    expect(spawnPrefetch).toHaveBeenCalledTimes(1);
    expect(String(spawnPrefetch.mock.calls[0]![0])).toContain('category: code');
  });
  it('planning_prefetch: code 超过 2 个 → retriable，未派发任何子代理', async () => {
    const spawnPrefetch = vi.fn(async () => JSON.stringify(baseChecklist.manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const res = await t.execute({
      tasks: [
        { category: 'code', scope: 'a' }, { category: 'code', scope: 'b' }, { category: 'code', scope: 'c' },
      ],
    });
    expect(res).toMatchObject({ ok: false, retriable: true });
    expect(String(res.error)).toContain('code 3/2');
    expect(spawnPrefetch).not.toHaveBeenCalled();
  });
  it('planning_prefetch: 2 个 code + 2 个 doc → 正常派发 4 次', async () => {
    const spawnPrefetch = vi.fn(async (_prompt: string) => JSON.stringify({ repo: { localPath: TEST_REPO, dirtyFiles: [] }, files: [] }));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const res = await t.execute({
      tasks: [
        { category: 'code', scope: 'a' }, { category: 'code', scope: 'b' },
        { category: 'doc', scope: 'c' }, { category: 'doc', scope: 'd' },
      ],
    });
    expect(res.ok).toBe(true);
    expect(spawnPrefetch).toHaveBeenCalledTimes(4);
  });
  it('planning_prefetch: 总数超过 4 → retriable，未派发任何子代理', async () => {
    const spawnPrefetch = vi.fn(async () => JSON.stringify(baseChecklist.manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const res = await t.execute({
      tasks: [
        { category: 'code', scope: 'a' }, { category: 'code', scope: 'b' },
        { category: 'code', scope: 'c' }, { category: 'code', scope: 'd' },
        { category: 'doc', scope: 'e' },
      ],
    });
    expect(res).toMatchObject({ ok: false, retriable: true });
    expect(String(res.error)).toContain('total 5/4');
    expect(spawnPrefetch).not.toHaveBeenCalled();
  });
  it('planning_prefetch: 非法 category 被参数 schema 拒绝并点名索引与允许值', async () => {
    const spawnPrefetch = vi.fn(async () => JSON.stringify(baseChecklist.manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    await expect(t.execute({ tasks: [{ category: 'code', scope: 'a' }, { category: 'sql', scope: 'b' }] }))
      .rejects.toThrow(/tasks\[1\]\.category.*code.*doc/);
    expect(spawnPrefetch).not.toHaveBeenCalled();
  });
  it('planning_prefetch: doc child inspects repository documents and leaves KB reads to parent', async () => {
    const spawnPrefetch = vi.fn(async (_prompt: string) => JSON.stringify({ repo: { localPath: TEST_REPO, dirtyFiles: [] }, files: [] }));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<unknown> };
    await t.execute({ category: 'doc', scope: '验收说明', repoPath: TEST_REPO });
    const prompt = String(spawnPrefetch.mock.calls[0]![0]);
    expect(prompt).toContain('category: doc');
    expect(prompt).toContain('仓库文档');
    expect(prompt).not.toContain('wiki_search');
    expect(prompt).not.toContain('wiki_read');
    const description = String(tools.find((x) => x.name === 'planning_prefetch')?.description);
    expect(description).toContain('doc tasks inspect repository documents only');
    expect(description).toContain('KB evidence stays with the parent');
    expect(description).not.toContain('wiki_search/wiki_read');
  });
  it('planning_prefetch: exec.agent/signal 经 ToolRunContext 透传给 spawnPrefetch（子代理缝血缘+取消通道）', async () => {
    const spawnPrefetch = vi.fn(async (_prompt: string, _ws?: string, _parent?: unknown, _signal?: unknown) => JSON.stringify(baseChecklist.manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(args: unknown, exec?: unknown): Promise<unknown> };
    const parentAgent = { id: 'agent-main' };
    const signal = new AbortController().signal;
    await t.execute({ scope: 's', repoPath: TEST_REPO }, { agent: parentAgent, signal });
    // 位置参数：(prompt, workspaceDir, parentAgent, signal)
    const call = spawnPrefetch.mock.calls[0]!;
    expect(call[1]).toBe(TEST_REPO);
    expect(call[2]).toBe(parentAgent);
    expect(call[3]).toBe(signal);
  });
  it('planning_checklist_save: restoreRef（前缀内）覆盖原页，不产生重复页', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })), read: async (path: string) => ({ path, rawMd: formatChecklistBody(baseChecklist) }) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ wiki }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ checklist: baseChecklist, restoreRef: 'projects/repo/checklists/session_main-old.md' }) as { ok: true; ref: string; source: string };
    expect(res.ref).toBe('projects/repo/checklists/session_main-old.md'); // 覆盖原页
    expect(res.source).toBe('kb');
    expect((wiki.write as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1); // 仅一次写入（无重复页）
    expect((wiki.write as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toBe('projects/repo/checklists/session_main-old.md');
  });
  it('does not overwrite a restored page without machine-readable approval history', async () => {
    const write = vi.fn(async (path: string) => ({ path }));
    const wiki = { write, read: async (path: string) => ({ path, rawMd: '# Existing checklist without metadata' }) } as unknown as WikiVaultClient;
    const save = buildPlanningTools(deps({ wiki })).find(tool => tool.name === 'planning_checklist_save')!;
    const oldRef = 'projects/repo/checklists/session_main-old.md';
    const result = await (save.execute as Function)({ checklist: baseChecklist, restoreRef: oldRef }) as { ref: string };
    expect(result.ref).not.toBe(oldRef);
    expect(write).not.toHaveBeenCalledWith(oldRef, expect.anything(), expect.anything());
  });
  it('planning_checklist_save: restoreRef 在前缀外 → 忽略（新建页，slug 命名）', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ wiki }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ checklist: baseChecklist, restoreRef: 'evil/outside.md' }) as { ok: true; ref: string };
    // Q3&5: 新建页按需求名 slug 命名（problem='p' → slug 'p'），不再用 session_main- 时间戳
    expect(res.ref).toMatch(/^projects\/repo\/checklists\/p-[0-9a-z]+\.md$/);
    expect(res.ref).not.toBe('evil/outside.md');
  });
  it('planning_checklist_save: restoreRef + KB 不可达 → 拒绝覆盖未知的原审批', async () => {
    const write = vi.fn();
    const wiki = { write, read: async () => { throw new Error('kb-unreachable'); } } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ wiki }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(t.execute({ checklist: baseChecklist, restoreRef: 'projects/repo/checklists/session_main-old.md' })).rejects.toThrow('kb-unreachable');
    expect(write).not.toHaveBeenCalled();
  });
  it('planning_checklist_save: localPath 与 /plan: 工作区不一致 → [workspace-mismatch] 阻断（不可跳过）', async () => {
    const tools = buildPlanningTools(deps({ resolveWorkspaceDir: () => OTHER_TEST_REPO }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(t.execute({ checklist: baseChecklist })).rejects.toThrow(/\[workspace-mismatch\]/);
  });
  it('planning_checklist_save: 未捕获 workspace → 拒绝保存且不探测、不写入 KB', async () => {
    const wiki = { write: vi.fn(async (path: string) => ({ path })) } as unknown as WikiVaultClient;
    const probe = vi.fn(fakeProbe().probe);
    const tools = buildPlanningTools(deps({ resolveWorkspaceDir: () => null, wiki, probe: { probe } }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(t.execute({ checklist: baseChecklist })).rejects.toThrow(/\[workspace-missing\]/);
    expect(probe).not.toHaveBeenCalled();
    expect(wiki.write).not.toHaveBeenCalled();
  });
  it('planning_checklist_save: manifest 符号链接指向捕获目标 → 按 canonical target 保存', async () => {
    const alias = join(TEST_REPO_BASE, 'repo-save-alias');
    symlinkSync(TEST_REPO, alias, 'dir');
    const tools = buildPlanningTools(deps());
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const res = await t.execute({ checklist: {
      ...baseChecklist, manifest: { ...baseChecklist.manifest, repo: { ...baseChecklist.manifest.repo, localPath: alias } },
    } });
    expect(res).toMatchObject({ ok: true, repoPath: TEST_REPO });
  });
  it('planning_checklist_save: manifest 指向其他现存目录 → 拒绝且不写入 KB', async () => {
    const wiki = { write: vi.fn(async (path: string) => ({ path })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ wiki }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const checklist = {
      ...baseChecklist, manifest: { ...baseChecklist.manifest, repo: { ...baseChecklist.manifest.repo, localPath: OTHER_TEST_REPO } },
    };
    await expect(t.execute({ checklist })).rejects.toThrow(/\[workspace-mismatch\]/);
    expect(wiki.write).not.toHaveBeenCalled();
  });
  it('planning_learning_save: scope=chain → projects/<repoSlug>/<chainId>/learnings/ + ref', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'ptl-'))));
    const chain = await svc.createChain({ title: '【需求】A', ownerSessionId: 'session_main', workspaceDir: TEST_REPO }, 'human');
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ service: svc, wiki }));
    const t = tools.find((x) => x.name === 'planning_learning_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ learning: { title: '调度器需显式启动', lesson: '教训', evidence: chain.id, tags: ['dispatcher', 'reusable'] }, scope: 'chain', chainId: chain.id }) as { ok: true; ref: string; scope: string };
    expect(res.ok).toBe(true);
    expect(res.ref).toMatch(new RegExp(`^projects/repo/${chain.id}/learnings/.+\\.md$`));
    const body = String((wiki.write as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] ?? '');
    expect(body).toContain('type: learning');
  });
  it('planning_learning_save: scope=project → projects/<repoSlug>/learnings/', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'ptl2-'))));
    const chain = await svc.createChain({ title: '【需求】A', ownerSessionId: 'session_main', workspaceDir: '/ws/vueadmin' }, 'human');
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ service: svc, wiki }));
    const t = tools.find((x) => x.name === 'planning_learning_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ learning: { title: '经验', lesson: 'l', evidence: chain.id, tags: ['reusable'] }, scope: 'project', chainId: chain.id }) as { ok: true; ref: string };
    expect(res.ref).toMatch(/^projects\/vueadmin\/learnings\//);
  });
  it('planning_learning_save: 硬校验——非法 schema / 未知链 / 无 workspaceDir 均 throw', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'ptl3-'))));
    const chain = await svc.createChain({ title: '【需求】A', ownerSessionId: 'session_main' }, 'human');
    const tools = buildPlanningTools(deps({ service: svc, wiki: { write: vi.fn(async () => ({ path: 'x' })) } as never }));
    const t = tools.find((x) => x.name === 'planning_learning_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(t.execute({ learning: { title: '', lesson: 'l', evidence: 'e', tags: [] }, scope: 'chain', chainId: chain.id })).rejects.toThrow(/learning.title/);
    await expect(t.execute({ learning: { title: 't', lesson: 'l', evidence: 'e', tags: [] }, scope: 'chain', chainId: chain.id })).rejects.toThrow(/类别标签/); // 类别硬闸：tags 必含五类之一
    await expect(t.execute({ learning: { title: 't', lesson: 'l', evidence: 'e', tags: ['reusable'] }, scope: 'chain', chainId: 'ch_不存在' })).rejects.toThrow(/unknown chain/);
    await expect(t.execute({ learning: { title: 't', lesson: 'l', evidence: 'e', tags: ['reusable'] }, scope: 'project', chainId: chain.id })).rejects.toThrow(/workspaceDir/); // 该链无 workspaceDir
    const chainNoWs = await svc.createChain({ title: '【需求】B', ownerSessionId: 'session_main' }, 'human');
    await expect(t.execute({ learning: { title: 't', lesson: 'l', evidence: 'e', tags: ['reusable'] }, scope: 'chain', chainId: chainNoWs.id })).rejects.toThrow(/workspaceDir/);
    await expect(t.execute({ learning: { title: 't', lesson: 'l', evidence: 'e', tags: ['reusable'] }, scope: 'project', chainId: chainNoWs.id })).rejects.toThrow(/workspaceDir/);
  });
  it('planning_learning_save: mistake 标签 A 类硬复核——链信号累计 <2 throw，≥2 放行', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'ptl6-'))));
    const chain = await svc.createChain({ title: '【需求】A', ownerSessionId: 'session_main', workspaceDir: TEST_REPO }, 'human');
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ service: svc, wiki }));
    const t = tools.find((x) => x.name === 'planning_learning_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    // 0 信号：编造犯错教训被机械拦下
    await expect(t.execute({ learning: { title: '教训', lesson: 'l', evidence: chain.id, tags: ['mistake'] }, scope: 'chain', chainId: chain.id })).rejects.toThrow(/mistake-gate/);
    await svc.auditWarning(chain.id, [{ source: 's', detail: 'd', paths: ['/x'] }], 'system');
    await expect(t.execute({ learning: { title: '教训', lesson: 'l', evidence: chain.id, tags: ['mistake'] }, scope: 'chain', chainId: chain.id })).rejects.toThrow(/mistake-gate/); // 1 信号仍不够
    await svc.auditWarning(chain.id, [{ source: 's', detail: 'd2', paths: ['/x'] }], 'system');
    const res = await t.execute({ learning: { title: '教训', lesson: 'l', evidence: chain.id, tags: ['mistake'] }, scope: 'chain', chainId: chain.id }) as { ok: true };
    expect(res.ok).toBe(true);
  });
  it('planning_learning_save: KB 不可达 → {ok:false, reason:kb-unreachable}（不 throw、无临时兜底）', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'ptl4-'))));
    const chain = await svc.createChain({ title: '【需求】A', ownerSessionId: 'session_main', workspaceDir: TEST_REPO }, 'human');
    const wiki = { write: vi.fn(async () => { const e = new Error('kb-unreachable'); (e as { code?: string }).code = 'kb-unreachable'; throw e; }) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ service: svc, wiki }));
    const t = tools.find((x) => x.name === 'planning_learning_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ learning: { title: 't', lesson: 'l', evidence: chain.id, tags: ['reusable'] }, scope: 'chain', chainId: chain.id }) as { ok: false; reason: string };
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('kb-unreachable');
  });
  it('planning_memory_recall: path 默认返回首个 8000 code point chunk', async () => {
    const wiki = { read: vi.fn(async () => ({ path: 'projects/repo/learnings/a.md', rawMd: '# A\n' + 'x'.repeat(9000) })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ wiki }));
    const t = tools.find((x) => x.name === 'planning_memory_recall')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ path: 'projects/repo/learnings/a.md' }) as {
      ok: true; content: string; offset: number; limit: number; nextOffset: number; hasMore: boolean;
    };
    expect(res.ok).toBe(true);
    expect(res.content.length).toBe(8000);
    expect(res).toMatchObject({ offset: 0, limit: 8000, nextOffset: 8000, hasMore: true });
    await expect(t.execute({ path: 'evil/outside.md' })).rejects.toThrow(/kb-rejected|outside allowed/);
  });
  it('planning_memory_recall: chunks are exact, bounded, and non-overlapping', async () => {
    const wiki = { read: vi.fn(async () => ({ path: 'projects/repo/source-docs/prefetch-a.md', rawMd: 'abcdefghijklmn' })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ wiki }));
    const t = tools.find((x) => x.name === 'planning_memory_recall')! as unknown as { execute(args: unknown): Promise<unknown> };
    const path = 'projects/repo/source-docs/prefetch-a.md';
    const first = await t.execute({ path, offset: 3, limit: 4 }) as Record<string, unknown>;
    const secondOffset = typeof first.nextOffset === 'number' ? first.nextOffset : 7;
    const second = await t.execute({ path, offset: secondOffset, limit: 4 }) as Record<string, unknown>;
    const thirdOffset = typeof second.nextOffset === 'number' ? second.nextOffset : 11;
    const third = await t.execute({ path, offset: thirdOffset, limit: 4 }) as Record<string, unknown>;

    expect(first).toMatchObject({ ok: true, offset: 3, limit: 4, content: 'defg', nextOffset: 7, hasMore: true });
    expect(second).toMatchObject({ ok: true, offset: 7, limit: 4, content: 'hijk', nextOffset: 11, hasMore: true });
    expect(third).toMatchObject({ ok: true, offset: 11, limit: 4, content: 'lmn', nextOffset: 14, hasMore: false });
  });
  it('planning_memory_recall: offsets count Unicode code points and can start at end of page', async () => {
    const wiki = { read: vi.fn(async () => ({ path: 'projects/repo/source-docs/prefetch-emoji.md', rawMd: 'A😀B😀C' })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ wiki }));
    const t = tools.find((x) => x.name === 'planning_memory_recall')! as unknown as { execute(args: unknown): Promise<unknown> };
    const path = 'projects/repo/source-docs/prefetch-emoji.md';

    const emoji = await t.execute({ path, offset: 1, limit: 1 }) as Record<string, unknown>;
    const atEnd = await t.execute({ path, offset: 5, limit: 2 }) as Record<string, unknown>;

    expect(emoji).toMatchObject({ ok: true, offset: 1, limit: 1, content: '😀', nextOffset: 2, hasMore: true });
    expect(atEnd).toMatchObject({ ok: true, offset: 5, limit: 2, content: '', nextOffset: 5, hasMore: false });
  });
  it('planning_memory_recall: path chunks reject invalid explicit offsets and limits', async () => {
    const tools = buildPlanningTools(deps({ wiki: { read: vi.fn(async () => ({ path: 'projects/repo/a.md', rawMd: 'abc' })) } as unknown as WikiVaultClient }));
    const t = tools.find((x) => x.name === 'planning_memory_recall')! as unknown as { execute(args: unknown): Promise<unknown> };
    const path = 'projects/repo/source-docs/prefetch-a.md';

    await expect(t.execute({ path, offset: -1 })).rejects.toThrow(/offset/);
    await expect(t.execute({ path, offset: 1.5 })).rejects.toThrow(/offset/);
    await expect(t.execute({ path, limit: 0 })).rejects.toThrow(/limit/);
    await expect(t.execute({ path, limit: 8001 })).rejects.toThrow(/limit/);
  });
  it('planning_memory_recall: path 读取失败须显式返回未读与可行动指引', async () => {
    const path = 'projects/repo/source-docs/prefetch-a.md';
    const read = vi.fn(async () => { throw Object.assign(new Error('kb-unreachable'), { code: 'kb-unreachable' }); });
    const tools = buildPlanningTools(deps({ wiki: { read } as unknown as WikiVaultClient }));
    const t = tools.find((x) => x.name === 'planning_memory_recall')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ path }) as { ok: boolean; reason: string; guidance?: string };
    expect(read).toHaveBeenCalledWith(path);
    expect(res).toMatchObject({ ok: false, reason: 'kb-unreachable' });
    expect(res.guidance).toContain('not read');
    expect(res.guidance).toContain('Do not cite this page as read evidence');
  });
  it('planning_memory_recall: remote path 只读当前仓库证据页', async () => {
    const read = vi.fn(async (path: string) => ({ path, rawMd: '# Current evidence' }));
    const tools = buildPlanningTools(deps({ wiki: { read } as unknown as WikiVaultClient }));
    const t = tools.find((x) => x.name === 'planning_memory_recall')! as unknown as { execute(args: unknown): Promise<unknown> };
    const current = await t.execute({ path: 'projects/repo/checklists/current.md' }) as { ok: boolean; path: string };
    expect(current).toMatchObject({ ok: true, path: 'projects/repo/checklists/current.md' });
    await expect(t.execute({ path: 'projects/sibling/checklists/foreign.md' })).rejects.toThrow(/kb-rejected/);
    await expect(t.execute({ path: 'projects/global/memories/atomic.md' })).rejects.toThrow(/kb-rejected/);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith('projects/repo/checklists/current.md');
  });
  it('planning_memory_recall: remote query filters current repository before top-five selection', async () => {
    const search = vi.fn(async () => [
      { path: 'projects/sibling/checklists/a.md', title: 'Sibling A', score: 100, mtime: 1 },
      { path: 'projects/sibling/source-docs/b.md', title: 'Sibling B', score: 99, mtime: 1 },
      { path: 'projects/global/memories/atomic.md', title: 'Global memory', score: 98, mtime: 1 },
      { path: 'projects/sibling/ch_1/t_1.md', title: 'Sibling C', score: 97, mtime: 1 },
      { path: 'projects/sibling/ch_1/review/dt.md', title: 'Sibling D', score: 96, mtime: 1 },
      { path: 'projects/repo/checklists/current.md', title: 'Current checklist', score: 10, mtime: 1 },
      { path: 'projects/repo/source-docs/current.md', title: 'Current source', score: 9, mtime: 1 },
    ]);
    const tools = buildPlanningTools(deps({ wiki: { search } as unknown as WikiVaultClient }));
    const t = tools.find((x) => x.name === 'planning_memory_recall')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ query: 'login' }) as { ok: boolean; results: Array<{ path: string }> };
    expect(res.ok).toBe(true);
    expect(res.results.map((result) => result.path)).toEqual([
      'projects/repo/checklists/current.md',
      'projects/repo/source-docs/current.md',
    ]);
  });
  it('planning_memory_recall: remote recall without workspace returns before wiki access', async () => {
    const search = vi.fn(async () => []);
    const read = vi.fn(async (path: string) => ({ path, rawMd: '' }));
    const tools = buildPlanningTools(deps({ resolveWorkspaceDir: () => null, wiki: { search, read } as unknown as WikiVaultClient }));
    const t = tools.find((x) => x.name === 'planning_memory_recall')! as unknown as { execute(args: unknown): Promise<unknown> };
    expect(await t.execute({ query: 'login' })).toEqual({ ok: false, reason: 'workspace-missing' });
    expect(await t.execute({ path: 'projects/repo/checklists/current.md' })).toEqual({ ok: false, reason: 'workspace-missing' });
    expect(search).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
  it('local 模式：checklist 落 wiki/queries/checklists/ 前缀', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ kbMode: 'local', wiki }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ checklist: baseChecklist }) as { ok: true; source: string; ref: string };
    expect(res.source).toBe('kb');
    const writes = (wiki.write as ReturnType<typeof vi.fn>).mock.calls;
    expect(String(writes[0]![0]).startsWith('wiki/queries/checklists/')).toBe(true);
  });
  it('local 模式：learning scope=chain 落 wiki/synthesis/learnings/<chainId>/', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'ptl5-'))));
    const chain = await svc.createChain({ title: '【需求】A', ownerSessionId: 'session_main' }, 'human');
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ service: svc, wiki, kbMode: 'local' }));
    const t = tools.find((x) => x.name === 'planning_learning_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    await t.execute({ learning: { title: 't', lesson: 'l', evidence: chain.id, tags: ['reusable'] }, scope: 'chain', chainId: chain.id });
    const writes = (wiki.write as ReturnType<typeof vi.fn>).mock.calls;
    expect(String(writes[0]![0]).startsWith(`wiki/synthesis/learnings/${chain.id}/`)).toBe(true);
  });
  it('planning_memory_recall: local 模式 path=wiki/** 读回成功（local 白名单分支）', async () => {
    const wiki = { read: vi.fn(async (p: string) => ({ path: p, rawMd: '# checklist\n- x' })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ kbMode: 'local', wiki }));
    const t = tools.find((x) => x.name === 'planning_memory_recall')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ path: 'wiki/queries/checklists/x.md' }) as { ok: true; path: string; content: string };
    expect(res.ok).toBe(true);
    expect(res.path).toBe('wiki/queries/checklists/x.md');
    expect(res.content).toContain('# checklist');
    expect((wiki.read as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toBe('wiki/queries/checklists/x.md');
    // local 白名单外的 projects/ 页被拒
    await expect(t.execute({ path: 'projects/learnings/a.md' })).rejects.toThrow(/kb-rejected|outside wiki/);
  });
  it('planning_memory_recall: remote 模式 wiki/ path 仍拒（projects/ 白名单不因 local 修复而放宽）', async () => {
    const wiki = { read: vi.fn(async () => ({ path: 'x', rawMd: '' })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ kbMode: 'remote', wiki }));
    const t = tools.find((x) => x.name === 'planning_memory_recall')! as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(t.execute({ path: 'wiki/queries/checklists/x.md' })).rejects.toThrow(/kb-rejected|outside allowed/);
    expect((wiki.read as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
  });
  it('planning_memory_recall: query 模式 top5 + 不可达软失败 + disabled', async () => {
    const wiki = { search: vi.fn(async () => [{ path: 'projects/repo/checklists/p.md', title: 't', score: 1, mtime: 1 }]) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ wiki, memoryEnabled: false }));
    const t = tools.find((x) => x.name === 'planning_memory_recall')! as unknown as { execute(args: unknown): Promise<unknown> };
    expect(await t.execute({ query: 'x' })).toEqual({ ok: false, reason: 'disabled' });
    const tools2 = buildPlanningTools(deps({ wiki }));
    const t2 = tools2.find((x) => x.name === 'planning_memory_recall')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t2.execute({ query: 'x' }) as { ok: true; results: unknown[] };
    expect(res.ok).toBe(true);
    expect(res.results).toHaveLength(1);
  });
  it('planning_checklist_save: flowMode=swarm → 返回体带 nextStep 确认闸指引', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })), search: async () => [] } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ wiki, flowMode: () => 'swarm' }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const res = await t.execute({ checklist: baseChecklist });
    expect(res['ok']).toBe(true);
    expect(String(res['nextStep'])).toContain(SWARM_NEXT);
    expect(String(res['nextStep'])).toContain("intent:'openspec'");
  });
  it('planning_checklist_save: flowMode 缺省/prefix → 返回体无 nextStep（前缀兼容）', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })), search: async () => [] } as unknown as WikiVaultClient;
    for (const flowMode of [undefined, () => 'prefix' as const]) {
      const tools = buildPlanningTools(deps({ wiki, flowMode }));
      const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
      const res = await t.execute({ checklist: baseChecklist });
      expect(res['nextStep']).toBeUndefined();
    }
  });
  it('planning_checklist_save: 缺 sources → 硬闸拒收', async () => {
    const tools = buildPlanningTools(deps());
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const { sources: _s, ...bad } = baseChecklist;
    await expect(t.execute({ checklist: bad })).rejects.toThrow(/sources/);
  });
  it('planning_checklist_save: 澄清答案含禁词「同上」→ 硬闸拒收', async () => {
    const tools = buildPlanningTools(deps());
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const bad = { ...baseChecklist, clarifications: [{ q: 'q', a: '同上' }] };
    await expect(t.execute({ checklist: bad })).rejects.toThrow(/同上/);
  });
  it('planning_checklist_save: 采集登记悬空（status 缺失）→ 硬闸拒收', async () => {
    const tools = buildPlanningTools(deps());
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const bad = { ...baseChecklist, prdCollection: [{ url: 'https://modao.cc/x', summary: 's' }] };
    await expect(t.execute({ checklist: bad })).rejects.toThrow(/prdCollection\[0\]\.status/);
  });
  it('planning_checklist_save: 落库 body 含需求来源/采集记录/占位策略段', async () => {
    const wiki = { write: vi.fn(async () => ({ path: 'projects/repo/checklists/s.md' })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ wiki }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    await t.execute({ checklist: { ...baseChecklist, placeholders: [{ target: '字段 x', value: 'TBD', replace: '后端就绪替换' }] } });
    const body = String((wiki.write as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] ?? '');
    expect(body).toContain('## 需求来源');
    expect(body).toContain('## PRD 采集记录');
    expect(body).toContain('## 占位策略');
  });

  const collectedOutput = JSON.stringify({
    status: 'collected',
    summary: '采到登录模块 3 页 PRD',
    markdown: '# 登录\n账号密码登录\n# 注册\n手机号注册',
    screenshots: [{ name: 'login.png', base64: 'aGVsbG8=' }],
  });

  it('planning_prd_collect: same-origin authorized KB page uses native read and saves readable slices', async () => {
    const { wiki, pages } = makeMemoryWiki();
    const sourcePath = 'projects/repo/source-docs/spec.md';
    pages.set(sourcePath, '# Product spec\nNative KB body');
    const spawnPrdCollect = vi.fn(async () => collectedOutput);
    const tools = buildPlanningTools(deps({ wiki, spawnPrdCollect }));
    const tool = tools.find(x => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown, exec?: unknown): Promise<unknown> };

    const result = await tool.execute({ url: `https://kb.example/#/page/${sourcePath}` }) as { status: string; url: string; summary: string; pages: string[] };

    expect(result.status).toBe('collected');
    expect(result.url).toBe(`https://kb.example/#/page/${sourcePath}`);
    expect(result.summary).toContain(sourcePath);
    expect(spawnPrdCollect).not.toHaveBeenCalled();
    expect((wiki.read as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toBe(sourcePath);
    expect(result.pages.length).toBeGreaterThan(0);
    expect(result.pages.every(path => pages.has(path))).toBe(true);
    expect(result.pages.map(path => pages.get(path)).join('\n')).toContain('Native KB body');
    expect((wiki.write as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0]).toContain('manifest');
  });

  it('planning_prd_collect: external URL with the same path remains on the external collector', async () => {
    const { wiki } = makeMemoryWiki();
    const spawnPrdCollect = vi.fn(async () => collectedOutput);
    const tools = buildPlanningTools(deps({ wiki, spawnPrdCollect }));
    const tool = tools.find(x => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown, exec?: unknown): Promise<unknown> };

    const result = await tool.execute({ url: 'https://foreign.example/#/page/projects/repo/source-docs/spec.md' }) as { status: string };

    expect(result.status).toBe('collected');
    expect(spawnPrdCollect).toHaveBeenCalledTimes(1);
    expect((wiki.read as ReturnType<typeof vi.fn>).mock.calls.some(([path]) => path === 'projects/repo/source-docs/spec.md')).toBe(false);
  });

  it.each([
    ['sibling repository', 'https://kb.example/#/page/projects/dsh-dashboard-copy/checklists/spec.md'],
    ['encoded traversal', 'https://kb.example/#/page/projects/repo/source-docs/%2e%2e%2fsecrets.md'],
    ['invalid encoding', 'https://kb.example/#/page/projects/repo/source-docs/%ZZ.md'],
    ['extra route query', 'https://kb.example/#/page/projects/repo/source-docs/spec.md?next=/page/other'],
  ])('planning_prd_collect: rejects same-origin %s without external fallback', async (_name, url) => {
    const { wiki } = makeMemoryWiki();
    const spawnPrdCollect = vi.fn(async () => collectedOutput);
    const tools = buildPlanningTools(deps({ wiki, spawnPrdCollect }));
    const tool = tools.find(x => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown, exec?: unknown): Promise<unknown> };

    await expect(tool.execute({ url })).rejects.toThrow(/kb-rejected/);
    expect(spawnPrdCollect).not.toHaveBeenCalled();
    expect(wiki.read).not.toHaveBeenCalled();
    expect(wiki.write).not.toHaveBeenCalled();
  });

  it('planning_prd_collect: empty native KB content fails closed', async () => {
    const { wiki, pages } = makeMemoryWiki();
    const sourcePath = 'projects/repo/checklists/empty.md';
    pages.set(sourcePath, ' \n\t');
    const spawnPrdCollect = vi.fn(async () => collectedOutput);
    const tool = buildPlanningTools(deps({ wiki, spawnPrdCollect })).find(x => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown, exec?: unknown): Promise<unknown> };

    await expect(tool.execute({ url: `https://kb.example/#/page/${sourcePath}` })).rejects.toThrow(/kb-rejected/);
    expect(spawnPrdCollect).not.toHaveBeenCalled();
    expect(wiki.write).not.toHaveBeenCalled();
  });

  it('planning_prd_collect: malformed or NUL-bearing native read fails closed', async () => {
    const { wiki } = makeMemoryWiki();
    const sourcePath = 'projects/repo/source-docs/malformed.md';
    (wiki.read as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ path: sourcePath, content: '# wrong response shape' });
    const tool = buildPlanningTools(deps({ wiki })).find(x => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown, exec?: unknown): Promise<unknown> };

    await expect(tool.execute({ url: `https://kb.example/#/page/${sourcePath}` })).rejects.toThrow(/malformed source page read/);
    expect(wiki.write).not.toHaveBeenCalled();

    (wiki.read as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ path: sourcePath, rawMd: `invalid${String.fromCharCode(0)}markdown` });
    await expect(tool.execute({ url: `https://kb.example/#/page/${sourcePath}` })).rejects.toThrow(/malformed source page read/);
    expect(wiki.write).not.toHaveBeenCalled();
  });

  it('planning_prd_collect: external collector rejects actual NUL bytes in Markdown', async () => {
    const { wiki } = makeMemoryWiki();
    const spawnPrdCollect = vi.fn(async () => JSON.stringify({
      status: 'collected', summary: 's', markdown: `# Spec${String.fromCharCode(0)}invalid`,
    }));
    const tool = buildPlanningTools(deps({ wiki, spawnPrdCollect })).find(x => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown): Promise<unknown> };

    await expect(tool.execute({ url: 'https://modao.cc/app/nul-markdown' })).rejects.toThrow(/non-empty Markdown/);
    expect(wiki.write).not.toHaveBeenCalled();
  });

  it('planning_prd_collect: native source read failure returns blocked with the storage error', async () => {
    const { wiki } = makeMemoryWiki();
    (wiki.read as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new WikiError('kb-unreachable', 503, 'native page unavailable'));
    const spawnPrdCollect = vi.fn(async () => collectedOutput);
    const tool = buildPlanningTools(deps({ wiki, spawnPrdCollect })).find(x => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown, exec?: unknown): Promise<unknown> };

    const result = await tool.execute({ url: 'https://kb.example/#/page/projects/repo/source-docs/unavailable.md' }) as { status: string; summary: string; pages?: string[] };

    expect(result.status).toBe('blocked');
    expect(result.summary).toContain('native page unavailable');
    expect(result.pages).toEqual([]);
    expect(spawnPrdCollect).not.toHaveBeenCalled();
    expect(wiki.write).not.toHaveBeenCalled();
  });

  it('planning_prd_collect: cancellation during native read prevents all writes', async () => {
    const { wiki } = makeMemoryWiki();
    let resolveRead!: (value: { path: string; rawMd: string }) => void;
    (wiki.read as ReturnType<typeof vi.fn>).mockImplementation(() => new Promise(resolve => { resolveRead = resolve; }));
    const spawnPrdCollect = vi.fn(async () => collectedOutput);
    const tool = buildPlanningTools(deps({ wiki, spawnPrdCollect })).find(x => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown, exec?: unknown): Promise<unknown> };
    const controller = new AbortController();
    const pending = tool.execute({ url: 'https://kb.example/#/page/projects/repo/source-docs/spec.md' }, { signal: controller.signal });

    await Promise.resolve();
    controller.abort(new Error('planning collection cancelled'));

    await expect(pending).rejects.toThrow('planning collection cancelled');
    resolveRead({ path: 'projects/repo/source-docs/spec.md', rawMd: '# Spec\nbody' });
    expect(wiki.write).not.toHaveBeenCalled();
    expect(spawnPrdCollect).not.toHaveBeenCalled();
  });

  it('planning_prd_collect: cancellation during an in-flight slice write stops promptly without a manifest', async () => {
    const { wiki } = makeMemoryWiki();
    let resolveWrite!: (value: { path: string }) => void;
    let signalWriteStarted!: () => void;
    const writeStarted = new Promise<void>(resolve => { signalWriteStarted = resolve; });
    (wiki.write as ReturnType<typeof vi.fn>).mockImplementationOnce((path: string) => {
      signalWriteStarted();
      return new Promise(resolve => { resolveWrite = resolve; });
    });
    const spawnPrdCollect = vi.fn(async () => collectedOutput);
    const tool = buildPlanningTools(deps({ wiki, spawnPrdCollect })).find(x => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown, exec?: unknown): Promise<unknown> };
    const controller = new AbortController();
    const pending = tool.execute({ url: 'https://modao.cc/app/cancel-write' }, { signal: controller.signal });

    await writeStarted;
    controller.abort(new Error('planning collection cancelled'));
    const cancelledBeforeWriteSettled = await Promise.race([
      pending.then(() => true, () => true),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), 0)),
    ]);
    resolveWrite({ path: String((wiki.write as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]) });

    await expect(pending).rejects.toThrow('planning collection cancelled');
    expect(cancelledBeforeWriteSettled).toBe(true);
    expect(wiki.write).toHaveBeenCalledTimes(1);
    expect((wiki.write as ReturnType<typeof vi.fn>).mock.calls.some(([path]) => String(path).includes('manifest'))).toBe(false);
  });

  it('planning_prd_collect: URL prefix collisions and retries use distinct paths without overwriting history', async () => {
    const { wiki, pages } = makeMemoryWiki();
    const spawnPrdCollect = vi.fn(async () => collectedOutput);
    const tool = buildPlanningTools(deps({ wiki, spawnPrdCollect })).find(x => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown, exec?: unknown): Promise<unknown> };
    const urlA = `https://modao.cc/app/${'a'.repeat(48)}/one`;
    const urlB = `https://modao.cc/app/${'a'.repeat(48)}/two`;
    const first = await tool.execute({ url: urlA }) as { pages: string[] };
    const retry = await tool.execute({ url: urlA }) as { pages: string[] };
    const collision = await tool.execute({ url: urlB }) as { pages: string[] };
    const allPages = [...first.pages, ...retry.pages, ...collision.pages];

    expect(new Set(allPages).size).toBe(allPages.length);
    expect(first.pages.every(path => pages.has(path))).toBe(true);
    expect(retry.pages.some(path => first.pages.includes(path))).toBe(false);
    expect(collision.pages.some(path => first.pages.includes(path) || retry.pages.includes(path))).toBe(false);
  });

  it('planning_prd_collect: reconciles a committed slice when its write response is lost', async () => {
    const { wiki, pages } = makeMemoryWiki();
    let persistedPath = '';
    (wiki.write as ReturnType<typeof vi.fn>).mockImplementationOnce(async (path: string, content: string) => {
      persistedPath = path;
      pages.set(path, content);
      throw new WikiError('kb-unreachable', 503, 'response lost after server commit');
    });
    const spawnPrdCollect = vi.fn(async () => collectedOutput);
    const tool = buildPlanningTools(deps({ wiki, spawnPrdCollect })).find(x => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown): Promise<unknown> };

    const result = await tool.execute({ url: 'https://modao.cc/app/commit-then-error' }) as { status: string; pages?: string[]; summary: string };

    expect(result.status).toBe('collected');
    expect(result.pages).toContain(persistedPath);
    expect(pages.has(persistedPath)).toBe(true);
    expect((wiki.write as ReturnType<typeof vi.fn>).mock.calls.filter(([path]) => path === persistedPath)).toHaveLength(1);
    expect((wiki.write as ReturnType<typeof vi.fn>).mock.calls.some(([path]) => String(path).includes('manifest'))).toBe(true);
  });

  it('planning_prd_collect: later slice write failure reports written pages and error; retry is isolated', async () => {
    const { wiki, pages } = makeMemoryWiki();
    const body = `# First\n${'a'.repeat(40_000)}\n# Second\n${'b'.repeat(40_000)}`;
    const spawnPrdCollect = vi.fn(async () => JSON.stringify({ status: 'collected', summary: 'large spec', markdown: body }));
    let writeCount = 0;
    (wiki.write as ReturnType<typeof vi.fn>).mockImplementation(async (path: string, content: string) => {
      writeCount += 1;
      if (writeCount === 2) throw new WikiError('kb-unreachable', 503, 'second slice write failed');
      pages.set(path, content);
      return { path };
    });
    const tool = buildPlanningTools(deps({ wiki, spawnPrdCollect })).find(x => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown, exec?: unknown): Promise<unknown> };

    const failed = await tool.execute({ url: 'https://modao.cc/app/large-spec' }) as { status: string; pages?: string[]; summary: string };
    expect(failed.status).toBe('blocked');
    expect(failed.pages).toHaveLength(1);
    expect(failed.summary).toContain('second slice write failed');
    expect((wiki.write as ReturnType<typeof vi.fn>).mock.calls.some(([path]) => String(path).includes('manifest'))).toBe(false);
    const oldPartialPath = failed.pages![0]!;
    const oldPartialBody = pages.get(oldPartialPath);

    (wiki.write as ReturnType<typeof vi.fn>).mockImplementation(async (path: string, content: string) => {
      pages.set(path, content);
      return { path };
    });
    const retried = await tool.execute({ url: 'https://modao.cc/app/large-spec' }) as { status: string; pages: string[] };

    expect(retried.status).toBe('collected');
    expect(retried.pages).toHaveLength(2);
    expect(retried.pages).not.toContain(oldPartialPath);
    expect(pages.get(oldPartialPath)).toBe(oldPartialBody);
  });

  it('planning_prd_collect: mismatched slice readback blocks collection before completion manifest', async () => {
    const { wiki, pages } = makeMemoryWiki();
    (wiki.read as ReturnType<typeof vi.fn>).mockImplementationOnce(async (path: string) => ({ path, rawMd: 'tampered readback' }));
    const spawnPrdCollect = vi.fn(async () => collectedOutput);
    const tool = buildPlanningTools(deps({ wiki, spawnPrdCollect })).find(x => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown, exec?: unknown): Promise<unknown> };

    const result = await tool.execute({ url: 'https://modao.cc/app/verify' }) as { status: string; pages?: string[]; summary: string };

    expect(result.status).toBe('blocked');
    expect(result.pages).toEqual([]);
    expect(result.summary).toMatch(/readback|回读/i);
    expect(result.summary).toContain('写入状态不确定的页面：');
    expect((wiki.write as ReturnType<typeof vi.fn>).mock.calls.some(([path]) => String(path).includes('manifest'))).toBe(false);
    expect(pages.size).toBe(1);
  });

  it('planning_prd_collect: manifest readback mismatch blocks collected status', async () => {
    const { wiki, pages } = makeMemoryWiki();
    (wiki.read as ReturnType<typeof vi.fn>).mockImplementation(async (path: string) => {
      const rawMd = pages.get(path);
      if (rawMd === undefined) throw new WikiError('kb-rejected', 404, `page not found: ${path}`);
      return { path, rawMd: path.endsWith('-manifest.md') ? `${rawMd}tampered` : rawMd };
    });
    const spawnPrdCollect = vi.fn(async () => collectedOutput);
    const tool = buildPlanningTools(deps({ wiki, spawnPrdCollect })).find(x => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown, exec?: unknown): Promise<unknown> };

    const result = await tool.execute({ url: 'https://modao.cc/app/manifest-verify' }) as { status: string; pages?: string[]; summary: string };

    expect(result.status).toBe('blocked');
    expect(result.pages!.length).toBeGreaterThan(0);
    expect(result.pages!.every(path => !path.endsWith('-manifest.md'))).toBe(true);
    expect(result.summary).toContain('manifest readback mismatch');
    expect(result.summary).toContain('写入状态不确定的页面：');
    expect([...pages.keys()].some(path => path.endsWith('-manifest.md'))).toBe(true);
  });

  it('planning_prd_collect: collected → 切片写入并回读 source-docs 页', async () => {
    const { wiki } = makeMemoryWiki();
    const spawnPrdCollect = vi.fn(async () => collectedOutput);
    const tools = buildPlanningTools(deps({ wiki, spawnPrdCollect }));
    const t = tools.find((x) => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown, exec?: unknown): Promise<unknown> };
    const res = await t.execute({ url: 'https://modao.cc/app/x' }, { agent: { id: 'm' }, signal: new AbortController().signal }) as { ok: true; status: string; pages: string[] };
    expect(res.status).toBe('collected');
    expect((spawnPrdCollect.mock.calls[0] as unknown as unknown[])[2]).toBe('https://modao.cc/app/x');
    expect(res.pages.length).toBeGreaterThanOrEqual(1);
    expect(res.pages[0]).toMatch(/^projects\/repo\/source-docs\/.+\.md$/);
    const writes = (wiki.write as ReturnType<typeof vi.fn>).mock.calls;
    expect(String(writes[0]?.[1] ?? '')).toContain('https://modao.cc/app/x'); // 溯源（每片头部均带）
    expect(String(writes[writes.length - 2]?.[1] ?? '')).toContain('data:image/png;base64,aGVsbG8='); // 截图内嵌（末片）
    expect((wiki.read as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(res.pages.length);
  });
  it('planning_prd_collect: blocked（登录态）→ 返回分类引导，不写 KB', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const spawnPrdCollect = vi.fn(async () => JSON.stringify({ status: 'blocked', blockedReason: '登录态', summary: '页面要求登录' }));
    const tools = buildPlanningTools(deps({ wiki, spawnPrdCollect }));
    const t = tools.find((x) => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ url: 'https://ccnfn01oxywo.feishu.cn/docx/a' }) as { ok: true; status: string; blockedReason: string; guidance: string };
    expect(res.status).toBe('blocked');
    expect(res.blockedReason).toBe('登录态');
    expect(res.guidance).toContain('登录');
    expect((wiki.write as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
  });
  it('planning_prd_collect: 截图 >5MB → degraded 留痕，页仍写入', async () => {
    const big = 'A'.repeat(5 * 1024 * 1024 * 1.1); // base64 超 5MB
    const { wiki } = makeMemoryWiki();
    const spawnPrdCollect = vi.fn(async () => JSON.stringify({ status: 'collected', summary: 's', markdown: '# A\nx', screenshots: [{ name: 'big.png', base64: big }] }));
    const tools = buildPlanningTools(deps({ wiki, spawnPrdCollect }));
    const t = tools.find((x) => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ url: 'https://modao.cc/app/y' }) as { ok: true; degraded: boolean };
    expect(res.degraded).toBe(true);
    const body = String((wiki.write as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] ?? '');
    expect(body).not.toContain(big);
    expect(body).toContain('degraded');
  });
  it('planning_prd_collect: 子代理输出非法 JSON → 抛错', async () => {
    const spawnPrdCollect = vi.fn(async () => 'not json');
    const tools = buildPlanningTools(deps({ spawnPrdCollect }));
    const t = tools.find((x) => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(t.execute({ url: 'https://modao.cc/app/z' })).rejects.toThrow(/valid JSON/);
  });
  it('planning_prd_collect: 无规划会话工作区（resolveWorkspaceDir 缺失 → undefined）→ fail-loud 拒绝，不派子代理', async () => {
    const spawnPrdCollect = vi.fn(async () => collectedOutput);
    const { resolveWorkspaceDir: _rw, ...noWs } = deps({ spawnPrdCollect });
    const tools = buildPlanningTools(noWs);
    const t = tools.find((x) => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(t.execute({ url: 'https://modao.cc/app/x' })).rejects.toThrow(/workspace-missing|规划会话/);
    expect(spawnPrdCollect).not.toHaveBeenCalled(); // 派发前拦下
  });
  it('planning_prd_collect: KB 不可达（collected 产物无处落）→ 整条降级 blocked + 引导，不产生半截页', async () => {
    const wiki = { write: vi.fn(async () => { const e = new Error('kb-unreachable'); (e as { code?: string }).code = 'kb-unreachable'; throw e; }) } as unknown as WikiVaultClient;
    const spawnPrdCollect = vi.fn(async () => collectedOutput);
    const tools = buildPlanningTools(deps({ wiki, spawnPrdCollect }));
    const t = tools.find((x) => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ url: 'https://modao.cc/app/x' }) as { ok: true; status: string; blockedReason: string; summary: string; guidance: string; pages?: string[] };
    expect(res.status).toBe('blocked');
    expect(res.blockedReason).toBe('其他');
    expect(res.guidance).toContain('知识库不可达');
    expect(res.pages).toEqual([]); // 不返回半截片段，但显式报告已写入集合为空
  });
  it('planning_prd_collect: 缝未注入（spawnPrdCollect 缺失）→ not wired 硬失败', async () => {
    const tools = buildPlanningTools(deps());
    const t = tools.find((x) => x.name === 'planning_prd_collect')! as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(t.execute({ url: 'https://modao.cc/app/x' })).rejects.toThrow(/not wired/);
  });
});

const SWARM_NEXT = '向用户征求确认';

describe('planning_prefetch: 结果体积预算与 evidence 去重', () => {
  type Evidence = { path: string; lines?: string; excerpt?: string };
  type PrefetchRes = {
    ok: true;
    manifest: { files: Array<{ path: string }>; findings?: Array<{ question: string; conclusion: string; evidence: Evidence[] }> };
    tasks: Array<Record<string, unknown>>;
    truncated?: { excerptLimit: number; anchorsOnly: boolean; omittedExcerptChars: number; omittedFindings?: number; omittedFiles?: number; notice?: string; excerptsPerFinding?: number };
    partial?: boolean;
    failedTasks?: Array<{ scope: string; attempts: number; error: string }>;
    degraded?: string[];
    pagePath?: string;
    pagePathError?: string;
  };
  const makeManifest = (scope: string, findingCount: number, evidencePerFinding: number, excerptLen: number, pathPad = 0) => ({
    repo: { localPath: TEST_REPO, dirtyFiles: [] },
    files: [],
    findings: Array.from({ length: findingCount }, (_, i) => ({
      question: `${scope} Q${i}`,
      conclusion: `${scope} C${i}`,
      evidence: Array.from({ length: evidencePerFinding }, (_, j) => ({
        path: pathPad > 0 ? `src/${scope}/${'p'.repeat(pathPad)}-${i}-${j}.ts` : `src/${scope}/f-${i}-${j}.ts`,
        lines: `${j + 1}-${j + 5}`,
        excerpt: 'E'.repeat(excerptLen),
      })),
    })),
  });
  const runPrefetch = async (tools: ReturnType<typeof buildPlanningTools>, args: unknown): Promise<PrefetchRes> => {
    const t = tools.find((x) => x.name === 'planning_prefetch')! as unknown as { execute(a: unknown): Promise<PrefetchRes> };
    return t.execute(args);
  };
  const fanoutSpawn = (findingCount: number, evidencePerFinding: number, excerptLen: number, pathPad = 0) =>
    vi.fn(async (prompt: string) => {
      const scope = /scope: (.+)/.exec(prompt)?.[1]?.trim() ?? '';
      return JSON.stringify(makeManifest(scope, findingCount, evidencePerFinding, excerptLen, pathPad));
    });

  it('小结果：返回完整 manifest 和 task summary，无 truncated / pagePath', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const spawnPrefetch = vi.fn(async () => JSON.stringify(makeManifest('登录', 1, 1, 20)));
    const tools = buildPlanningTools(deps({ spawnPrefetch, wiki }));
    const res = await runPrefetch(tools, { scope: '登录', repoPath: TEST_REPO });
    expect(res.truncated).toBeUndefined();
    expect(res.pagePath).toBeUndefined();
    expect(res.tasks[0]).toEqual({ scope: '登录', files: 0, findings: 1, reusedFindings: 0 });
    expect(wiki.write).not.toHaveBeenCalled();
  });

  it('大结果：compact 级每 finding 留一条摘录、其余退锚点，tasks 计数化，并落 KB pagePath', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ spawnPrefetch: fanoutSpawn(3, 3, 2000), wiki }));
    const res = await runPrefetch(tools, { tasks: [{ scope: '后端' }, { scope: '前端' }] });
    expect(res.truncated).toBeDefined();
    expect([300, 200, 120]).toContain(res.truncated!.excerptLimit);
    expect(res.truncated!.anchorsOnly).toBe(false);
    expect(res.truncated!.excerptsPerFinding).toBe(1);
    expect(res.truncated!.notice).toContain('planning_memory_recall');
    expect(res.truncated!.notice).toContain('pagePath');
    expect(res.truncated!.notice).toMatch(/only if a required conclusion remains unsupported/i);
    expect(res.truncated!.notice).toContain('nextOffset');
    expect(res.truncated!.notice).not.toContain('wiki_read');
    expect(res.manifest.findings).toHaveLength(6);
    for (const finding of res.manifest.findings!) {
      // 每条 finding 只有第一条 evidence 带摘录，其余只留 path/lines
      expect(finding.evidence[0]).toHaveProperty('excerpt');
      expect((finding.evidence[0]!.excerpt ?? '').length).toBeLessThanOrEqual(res.truncated!.excerptLimit + 1);
      for (const anchor of finding.evidence.slice(1)) {
        expect(anchor).not.toHaveProperty('excerpt');
        expect(anchor.path).toBeTruthy();
        expect(anchor.lines).toBeTruthy();
      }
    }
    // tasks[] 降级为计数对象，不再携带完整 manifest
    expect(res.tasks[0]).not.toHaveProperty('manifest');
    expect(res.tasks[0]).toEqual({ scope: '后端', files: 0, findings: 3, reusedFindings: 0 });
    // 完整（未降级）结果落 source-docs 页
    const writes = (wiki.write as ReturnType<typeof vi.fn>).mock.calls;
    expect(writes).toHaveLength(1);
    expect(String(writes[0]![0])).toMatch(/source-docs\/prefetch-/);
    expect(res.pagePath).toBe(String(writes[0]![0]));
    expect(String(writes[0]![1])).toContain('# Prefetch evidence');
    expect(String(writes[0]![1])).toContain('E'.repeat(2000)); // 页内存完整 excerpt
    const canonicalJson = String(writes[0]![1]).split('```json\n')[1]?.split('\n```')[0];
    expect(JSON.parse(canonicalJson!).tasks[0]).toEqual({ scope: '后端', files: 0, findings: 3, reusedFindings: 0 });
  });

  it('near-budget compact response stays within budget after adding pagePath', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ spawnPrefetch: fanoutSpawn(4, 1, 3000, 7006), wiki }));
    const res = await runPrefetch(tools, { scope: 'near' });
    const withoutPagePath = { ...res };
    delete withoutPagePath.pagePath;

    expect(res.pagePath).toBe(String((wiki.write as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]));
    expect(JSON.stringify(withoutPagePath).length).toBeGreaterThan(29_000);
    expect(JSON.stringify(res).length).toBeLessThanOrEqual(30_000);
  });

  it('anchors 级：compact 仍超预算时 evidence 只保留 path/lines（anchorsOnly=true）', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ spawnPrefetch: fanoutSpawn(14, 6, 600, 200), wiki }));
    const res = await runPrefetch(tools, { tasks: [{ scope: '后端' }, { scope: '前端' }] });
    expect(res.truncated!.anchorsOnly).toBe(true);
    expect(res.truncated!.notice).toContain('planning_memory_recall');
    expect(res.truncated!.notice).toContain('pagePath');
    expect(res.truncated!.notice).toMatch(/only if a required conclusion remains unsupported/i);
    expect(res.truncated!.notice).toContain('nextOffset');
    expect(res.truncated!.notice).not.toContain('wiki_read');
    const finding = res.manifest.findings![0]!;
    expect(finding.question).toBeTruthy();
    expect(finding.conclusion).toBeTruthy();
    const ev = finding.evidence[0]!;
    expect(ev).toHaveProperty('path');
    expect(ev).not.toHaveProperty('excerpt');
  });

  it('pathological anchors payload stays bounded and points to the complete canonical page', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const pathological = {
      repo: { localPath: TEST_REPO, dirtyFiles: [] },
      files: Array.from({ length: 280 }, (_, i) => ({ path: `src/baseline-${i}-${'f'.repeat(40)}.ts`, expected: 'exists' as const })),
      findings: Array.from({ length: 360 }, (_, i) => ({
        question: `Question ${i} ${'q'.repeat(80)}`,
        conclusion: `Conclusion ${i} ${'c'.repeat(100)}`,
        evidence: [{ path: `src/path-${i}.ts`, lines: '1-2', excerpt: 'E'.repeat(1200) }],
      })),
    };
    const tools = buildPlanningTools(deps({ spawnPrefetch: vi.fn(async () => JSON.stringify(pathological)), wiki }));
    const res = await runPrefetch(tools, { scope: 'pathological' });
    const writes = (wiki.write as ReturnType<typeof vi.fn>).mock.calls;
    const canonicalJson = String(writes[0]?.[1]).split('```json\n')[1]?.split('\n```')[0];

    expect(writes).toHaveLength(1);
    expect(res.pagePath).toBe(String(writes[0]?.[0]));
    expect(JSON.stringify(res).length).toBeLessThanOrEqual(30_000);
    expect(JSON.parse(canonicalJson!).manifest.findings).toHaveLength(360);
    expect(String(writes[0]?.[1])).toContain('Question 359');
    expect(res.truncated?.anchorsOnly).toBe(true);
    expect(res.manifest.findings!.length).toBeGreaterThan(0);
    expect(res.manifest.findings!.length).toBeLessThan(360);
    expect(res.manifest.files.length).toBeGreaterThan(0);
    expect(res.manifest.files.length).toBeLessThan(280);
    expect(res.truncated?.omittedFindings).toBe(360 - res.manifest.findings!.length);
    expect(res.truncated?.omittedFiles).toBe(280 - res.manifest.files.length);
    expect(res.truncated?.notice).toContain('pagePath');
    expect(res.tasks[0]).not.toHaveProperty('manifest');
  });

  it('降级时保留 partial / failedTasks（不能把有缺口的预取当完整）', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const spawnPrefetch = vi.fn(async (prompt: string) => {
      if (prompt.includes('scope: 前端')) throw new Error('child crashed');
      return JSON.stringify(makeManifest('后端', 6, 3, 2000));
    });
    const tools = buildPlanningTools(deps({ spawnPrefetch, wiki }));
    const res = await runPrefetch(tools, { tasks: [{ scope: '后端' }, { scope: '前端' }] });
    expect(res.truncated).toBeDefined();
    expect(res.partial).toBe(true);
    expect(res.failedTasks).toEqual([expect.objectContaining({ scope: '前端', attempts: 1, error: expect.stringContaining('provider invocation failed') })]);
    expect(res.tasks[0]).toEqual({ scope: '后端', files: 0, findings: 6, reusedFindings: 0 });
  });

  it('KB 写入失败（kb-unreachable）→ 不抛错，返回降级结果且无 pagePath', async () => {
    const wiki = { write: vi.fn(async () => { const e = new Error('kb-unreachable'); (e as { code?: string }).code = 'kb-unreachable'; throw e; }) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ spawnPrefetch: fanoutSpawn(3, 3, 2000), wiki }));
    const res = await runPrefetch(tools, { tasks: [{ scope: '后端' }, { scope: '前端' }] });
    expect(res.truncated).toBeDefined();
    expect(res.pagePath).toBeUndefined();
    expect(res.pagePathError).toContain('kb-unreachable');
    // 没写出页面就不能让主 agent 按 pagePath 去找全文，notice 必须改写。
    expect(res.truncated!.notice).toContain('KB write failed');
    expect(res.truncated!.notice).not.toContain('wiki_read');
  });

  it('oversized result write observes cancellation and cannot report success afterward', async () => {
    const controller = new AbortController();
    let finishWrite!: (result: { path: string }) => void;
    const wiki = {
      write: vi.fn((_path: string, _body: string, _signal?: AbortSignal) => new Promise<{ path: string }>(resolve => {
        finishWrite = resolve;
      })),
    } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ spawnPrefetch: fanoutSpawn(14, 6, 600, 200), wiki }));
    const tool = tools.find(item => item.name === 'planning_prefetch')! as unknown as {
      execute(args: unknown, exec?: typeof planningExec): Promise<unknown>;
    };
    const pending = tool.execute({ tasks: [{ scope: '后端' }, { scope: '前端' }] }, {
      ...planningExec, signal: controller.signal,
    });
    await vi.waitFor(() => expect(wiki.write).toHaveBeenCalledOnce());
    expect((wiki.write as ReturnType<typeof vi.fn>).mock.calls[0]?.[2]).toBe(controller.signal);
    controller.abort(new Error('caller cancelled during overflow page write'));
    finishWrite({ path: String((wiki.write as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]) });
    await expect(pending).rejects.toThrow('caller cancelled during overflow page write');
  });

  it('evidence 去重：同一 finding 内 path+lines 相同只留第一条（excerpt 不同也算重复）', async () => {
    const manifest = {
      repo: { localPath: TEST_REPO, dirtyFiles: [] },
      files: [],
      findings: [{
        question: 'q', conclusion: 'c',
        evidence: [
          { path: 'src/a.ts', lines: '1-2', excerpt: 'first' },
          { path: 'src/a.ts', lines: '1-2', excerpt: 'second' },
          { path: 'src/a.ts', lines: '3-4', excerpt: 'third' },
        ],
      }],
    };
    const spawnPrefetch = vi.fn(async () => JSON.stringify(manifest));
    const tools = buildPlanningTools(deps({ spawnPrefetch }));
    const res = await runPrefetch(tools, { scope: 's', repoPath: TEST_REPO });
    expect(res.manifest.findings![0]!.evidence).toEqual([
      { path: 'src/a.ts', lines: '1-2', excerpt: 'first' },
      { path: 'src/a.ts', lines: '3-4', excerpt: 'third' },
    ]);
  });
});

describe('planning_checklist_save: 官方参数 schema 防线（runtime ToolArgsError 在 execute 前拦截）', () => {
  // 三次历史失败载荷（2026-09-21 销服一体清单案例，7 轮失败）：{type:'json'} 时代运行时不设防，
  // 类型化 schema 后由 defineTool 包装的 execute 在调用 userExecute 前精确拦截。
  // tool.parameters = defineTool 注册时经 parameterSchemaSpecToJsonSchema 编译的 raw JSON Schema，
  // 校验入口与 defineTool 内部同源：validateJsonSchemaValue(parameters, args, '')。
  const getSchema = (): Parameters<typeof validateJsonSchemaValue>[0] => {
    const tools = buildPlanningTools(deps());
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { parameters: Parameters<typeof validateJsonSchemaValue>[0] };
    return t.parameters;
  };
  const violationsOf = (args: unknown): string[] => validateJsonSchemaValue(getSchema(), args, '');
  it('publishes all TddPlan v1 fields and nested payload contracts', () => {
    const schema = getSchema() as { properties: { checklist: { properties: Record<string, { required?: string[]; properties?: Record<string, unknown> }> } } };
    const fields = schema.properties.checklist.properties;
    expect(fields['requiredMcp']).toBeUndefined();
    const tdd = fields['tddPlan']!;
    expect(Object.keys(tdd.properties!)).toEqual(['version', 'mode', 'existingRunner', 'plan', 'docsOnly', 'unavailable']);
    expect(tdd.required).toEqual(['version', 'mode']);
    const plan = tdd.properties!['plan'] as { properties: Record<string, unknown> };
    expect(Object.keys(plan.properties)).toEqual(['runner', 'command', 'source', 'devDependencies', 'writeFiles', 'testFiles', 'implementationFiles', 'testSkeleton', 'installCommand', 'probeCommand']);
  });
  it('omitted TDD disposition is rejected by the required host schema contract', () => {
    const { tddPlan: _plan, ...checklist } = baseChecklist;
    expect(violationsOf({ checklist }).join('; ')).toContain('checklist.tddPlan');
  });
  it.each([
    { value: { mode: 'tdd', docsOnly: true }, path: 'checklist.tddPlan.version' },
    { value: { version: 2, mode: 'tdd', docsOnly: true }, path: 'checklist.tddPlan.version' },
    { value: { version: 1, mode: 'tdd', existingRunner: { runner: 'vitest' } }, path: 'checklist.tddPlan.existingRunner.command' },
  ])('schema rejects incomplete TDD contract at $path', ({ value, path }) => {
    expect(violationsOf({ checklist: { ...baseChecklist, tddPlan: value } }).join('; ')).toContain(path);
  });
  it.each([
    { version: 1, mode: 'tdd', docsOnly: true },
    baseChecklist.tddPlan,
    { version: 1, mode: 'unavailable', unavailable: { reason: 'compiler installation prohibited by offline host', evidence: ['CI image has no compiler; installation policy denies bootstrap'] } },
    { version: 1, mode: 'tdd', plan: {
      runner: 'vitest', command: ['npx', 'vitest', 'run', '{testFile}'], source: 'package.json#devDependencies.vitest',
      devDependencies: { vitest: '3.2.4' }, writeFiles: [], testFiles: ['tests/a.test.ts'], implementationFiles: [], testSkeleton: 'tests/a.test.ts',
      installCommand: ['npm', 'install', '--save-dev', 'vitest@3.2.4'], probeCommand: ['npx', 'vitest', '--version'],
    } },
  ])('complete TDD dispositions satisfy visible schema and save validator: %j', async (tddPlan) => {
    const args = { checklist: { ...baseChecklist, tddPlan } };
    expect(violationsOf(args)).toEqual([]);
    const tool = buildPlanningTools(deps()).find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    if (tddPlan.mode === 'unavailable') await expect(tool.execute(args)).rejects.toThrow(/service-unavailable/);
    else await expect(tool.execute(args)).resolves.toMatchObject({ ok: true });
  });

  it('历史失败1：spec 数组化 + files 误嵌 repo 内 → violations 精确点名路径与期望类型', () => {
    const bad = { checklist: {
      ...baseChecklist,
      spec: { ...baseChecklist.spec, solution: ['s'], testing: ['t'], out_of_scope: ['o'] },
      manifest: { repo: { branch: 'feat/x', localPath: TEST_REPO, files: [] } }, // files 误嵌 + 缺 dirtyFiles + 缺顶层 files
    } };
    const joined = violationsOf(bad).join('; ');
    expect(joined).toMatch(/spec\.solution/);
    expect(joined).toMatch(/must be a string/);
    expect(joined).toMatch(/manifest\.files/);
    expect(joined).toMatch(/dirtyFiles/);
  });
  it('历史失败2：整包双重编码（checklist=JSON 字符串）→ must be an object', () => {
    const joined = violationsOf({ checklist: JSON.stringify(baseChecklist) }).join('; ');
    expect(joined).toMatch(/checklist.*must be an object/);
  });
  it('real tool execution explains double encoding and accepts corrected object', async () => {
    const tool = buildPlanningTools(deps()).find(x => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(tool.execute({ checklist: JSON.stringify(baseChecklist) })).rejects.toThrow('checklist 必须是 JSON 对象，不要传 JSON 字符串');
    await expect(tool.execute({ checklist: baseChecklist })).resolves.toMatchObject({ ok: true });
  });
  it('reports received field lengths and actionable schema and semantic categories without echoing long material', async () => {
    const tool = buildPlanningTools(deps()).find(x => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const material = 'private-material-'.repeat(300);
    await expect(tool.execute({ checklist: { manifest: { findings: material } } })).rejects.toThrow(/缺少必填.*manifest.*超长/s);
    try {
      await tool.execute({ checklist: { ...baseChecklist, clarifications: [{ q: 'Q', a: '同上' }], extra: material } });
      throw new Error('expected rejection');
    } catch (error) {
      expect(String(error)).toContain('业务规则');
      expect(String(error)).toContain('extra');
      expect(String(error)).toContain('超长');
      expect(String(error)).not.toContain(material);
    }
  });
  it('publishes a placeholder example accepted by the real save after substituting the target repo', async () => {
    const tool = buildPlanningTools(deps()).find(x => x.name === 'planning_checklist_save')! as unknown as { description: string; execute(args: unknown): Promise<unknown> };
    const encoded = tool.description.split('MINIMAL_EXAMPLE: ')[1]?.split('\n')[0];
    expect(encoded).toBeTruthy();
    const args = JSON.parse(encoded!.replace('<replace with absolute repository path>', TEST_REPO));
    await expect(tool.execute(args)).rejects.toThrow('示例占位符');
    const replace = (value: unknown): unknown => typeof value === 'string' && /^<replace with .+>$/.test(value) ? 'actual decision' : Array.isArray(value) ? value.map(replace) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k,v]) => [k, replace(v)])) : value;
    const ready = replace(args);
    await expect(tool.execute(ready)).resolves.toMatchObject({ ok: true });
  });
  it('summarizes nested long evidence and reports domain error progress per session', async () => {
    const tool = buildPlanningTools(deps()).find(x => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown, exec: unknown): Promise<unknown> };
    const exec = { agent: { session: { header: { id: 'diagnostic-session' } } } };
    const secret = 'PRIVATE'.repeat(400);
    const input = { ...baseChecklist, spec: { ...baseChecklist.spec, problem: '' }, clarifications: [{ q:'q', a:'同上' }], manifest: { ...baseChecklist.manifest, findings: [{ question:'q', conclusion:'c', evidence:[{path:'a.ts', excerpt:secret}] }] } };
    let first = '';
    try { await tool.execute({ checklist: input }, exec); } catch (e) { first = String(e); }
    expect(first).toContain('findings[0].evidence[0].excerpt');
    expect(first).toContain('超长');
    expect(first).not.toContain(secret);
    let second = '';
    try { await tool.execute({ checklist: { ...input, spec: baseChecklist.spec } }, exec); } catch (e) { second = String(e); }
    expect(second).toContain('已解决');
    expect(second).toContain('仍存在');
    expect(second).toContain('业务规则');
    let other = '';
    try { await tool.execute({ checklist: { ...input, spec: baseChecklist.spec } }, { agent: { session: { header: { id: 'other-diagnostic-session' } } } }); } catch (e) { other = String(e); }
    expect(other).toContain('已解决: 无');
  });
  it('allows ordinary angle brackets and does not reject optional prose with a template-like phrase', async () => {
    const tool = buildPlanningTools(deps()).find(x => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const checklist = { ...baseChecklist, spec: { ...baseChecklist.spec, solution: 'render <Component>', impl_decisions: ['<replace with optional note>'] } };
    await expect(tool.execute({ checklist })).resolves.toMatchObject({ ok: true });
  });
  it('does not relabel a downstream ToolArgsError as a checklist schema error', async () => {
    const failure = new ToolArgsError(['downstream field invalid']);
    const tool = buildPlanningTools(deps({ getCaller: () => { throw failure; } })).find(x => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(tool.execute({ checklist: baseChecklist })).rejects.toBe(failure);
  });
  it('reports the type correction through ToolRuntime and accepts the corrected object', async () => {
    const root = new Context();
    root.provide('systemPrompt', { tools: () => () => {} } as never);
    root.provide('agentPresets', { list: async () => [] } as never);
    new ToolRuntime(root);
    const tool = buildPlanningTools(deps()).find(x => x.name === 'planning_checklist_save')!;
    const dispose = root.tools.register(guardToolDefinition(tool));
    const agent = { session: { header: { id: 'runtime-planning' } }, ctx: root };
    const call = (args: unknown) => root.tools.execute({ name: 'planning_checklist_save', arguments: args, agent, callId: 'planning-test', signal: new AbortController().signal } as never);
    try {
      const bad = await call({ checklist: JSON.stringify(baseChecklist) });
      expect(bad.isError).toBe(true);
      expect(bad.error?.info).toMatchObject({ code: 'INVALID_ARGS' });
      expect(JSON.stringify(bad)).toContain('checklist 必须是 JSON 对象，不要传 JSON 字符串');
      const good = await call({ checklist: baseChecklist });
      expect(good.isError, JSON.stringify(good)).not.toBe(true);
    } finally { dispose(); }
  });
  it('历史失败3：files[].expected 用 modify/create 词表 → enum violation 逐条点名', () => {
    const bad = { checklist: { ...baseChecklist,
      manifest: { repo: { localPath: TEST_REPO, dirtyFiles: [] }, files: [{ path: 'a.js', expected: 'modify' }, { path: 'b.js', expected: 'create' }] } } };
    const v = violationsOf(bad);
    expect(v.filter((x) => x.includes('expected'))).toHaveLength(2);
    expect(v.join('; ')).toMatch(/one of/);
  });
  it('修正后载荷（exists/absent + note 语义映射）→ 0 violations（domain 非空/键名闸仍保留）', () => {
    const good = { checklist: {
      ...baseChecklist,
      manifest: { repo: { localPath: TEST_REPO, dirtyFiles: [] },
        files: [{ path: 'a.js', expected: 'exists', note: '计划修改' }, { path: 'b.js', expected: 'absent', note: '计划新建' }] },
      risks: [{ description: 'd', source: 'Q1', mitigation: 'm' }],
    } };
    expect(violationsOf(good)).toEqual([]);
  });
});

describe('澄清阶段能力探测（planning_checklist_save 冻结快照）', () => {
  const saveTool = (d: ReturnType<typeof deps>) =>
    buildPlanningTools(d).find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };

  it('落库时探测能力：快照写入清单人读段与机读段，安装/降级动作随返回体展示', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const res = await saveTool(deps({ wiki })).execute({ checklist: { ...baseChecklist, requirementName: '能力冻结' } });
    expect(res['ok']).toBe(true);
    const body = String((wiki.write as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] ?? '');
    expect(body).toContain('## 能力快照');
    const frozen = extractChecklistJson(body)!;
    expect(frozen.capabilities?.openspec.validator).toBe('local');
    expect(frozen.capabilities?.ocr.state).toBe('available');
    const capability = res['capabilities'] as { snapshot: { openspec: { state: string } }; actions: Array<{ kind: string; target?: string }> };
    expect(capability.snapshot).toEqual(frozen.capabilities);
    expect(capability.actions).toContainEqual({ kind: 'continue-local', target: 'openspec' });
    expect(capability.actions).toContainEqual(expect.objectContaining({ kind: 'install', target: 'openspec' }));
    // 安装动作只用于澄清阶段展示，不进入清单/链
    expect(JSON.stringify(frozen)).not.toContain('"actions"');
    expect(String(res['capabilityNotice'])).toContain('显式同意');
  });

  it('hard 依赖缺失 → 澄清阶段拒绝开干（可操作修法），不写 KB', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const d = deps({ wiki, probe: fakeProbe({ registeredPresets: [], requiredPresets: ['kanban-d'] }) });
    await expect(saveTool(d).execute({ checklist: baseChecklist })).rejects.toThrow(/capability-required/);
    await expect(saveTool(d).execute({ checklist: baseChecklist })).rejects.toThrow(/kanban-d/);
    expect(wiki.write).not.toHaveBeenCalled();
  });

  it.each([undefined, []])('omitted or empty hard MCP dependencies save canonically: %j', async (hardMcpDependencies) => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const { hardMcpDependencies: _hard, ...missing } = baseChecklist;
    const checklist = hardMcpDependencies === undefined ? missing : { ...missing, hardMcpDependencies };
    await expect(saveTool(deps({ wiki, probe: fakeProbe({ mcpServers: [] }) })).execute({ checklist }))
      .resolves.toMatchObject({ ok: true });
    const body = String((wiki.write as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] ?? '');
    expect(body).toContain('"hardMcpDependencies":[]');
    expect(body).not.toContain('"requiredMcp"');
  });

  it.each([
    { tddPlan: undefined, path: 'tddPlan' },
    { tddPlan: { version: 1, mode: 'tdd' }, path: 'tddPlan' },
    { tddPlan: { version: 1, mode: 'unavailable', unavailable: { reason: 'compiler cannot run', evidence: [] } }, path: 'unavailable.evidence' },
  ])('invalid new TDD disposition rejects before capability probe or write: $path', async ({ tddPlan, path }) => {
    const d = deps();
    const probe = vi.fn(d.probe.probe);
    const { tddPlan: _plan, ...withoutPlan } = baseChecklist;
    const checklist = tddPlan === undefined ? withoutPlan : { ...baseChecklist, tddPlan };
    await expect(saveTool({ ...d, probe: { probe } }).execute({ checklist }))
      .rejects.toThrow(new RegExp(path));
    expect(probe).not.toHaveBeenCalled();
    expect(d.wiki.write).not.toHaveBeenCalled();
  });

  it('rejects legacy input on new save with canonical field correction', async () => {
    const d = deps();
    await expect(saveTool(d).execute({ checklist: { ...baseChecklist, requiredMcp: ['tapd'] } }))
      .rejects.toThrow(/requiredMcp.*hardMcpDependencies/);
    expect(d.wiki.write).not.toHaveBeenCalled();
  });

  it('domain corrections include dotted field paths and unchanged-payload retry guidance', async () => {
    await expect(saveTool(deps()).execute({ checklist: { ...baseChecklist,
      tddPlan: { version: 1, mode: 'unavailable', unavailable: { reason: 'compiler missing', evidence: [] } },
    } })).rejects.toThrow(/checklist\.tddPlan\.unavailable\.evidence.*unchanged payload/);
  });

  it('按当前 agent 的工具 schema 探测 MCP，并用清单中的 hard MCP 阻断缺失项', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const seen: Array<Record<string, unknown>> = [];
    const probe: CapabilityProbe = {
      probe: async (_repo, rawOptions) => {
        const options = rawOptions as unknown as Record<string, unknown>;
        seen.push(options);
        return capabilityInput({
          mcpServers: (options['mcpServers'] as string[] | undefined) ?? [],
          registeredPresets: (options['registeredPresets'] as string[] | undefined) ?? [],
          requiredPresets: (options['requiredPresets'] as string[] | undefined) ?? [],
          hardMcpDependencies: (options['hardMcpDependencies'] as string[] | undefined) ?? [],
          ocr: { cliPresent: false },
        });
      },
    };
    const tools = buildPlanningTools(deps({ wiki, probe, requiredPresets: ['kanban-v'] }));
    const save = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as {
      execute(args: unknown, exec?: unknown): Promise<Record<string, unknown>>;
    };
    const exec = { agent: { ctx: {
      get(name: string) {
        if (name === 'tools') return { schemas: () => [{ name: 'mcp__semble__search' }, { name: 'mcp__chrome__open' }] };
        if (name === 'agentPresets') return { list: async () => [{ id: 'kanban-v' }, { id: 'kanban-d', broken: 'activation failed' }] };
        return undefined;
      },
    } } };

    await expect(save.execute({ checklist: { ...baseChecklist, hardMcpDependencies: ['tapd'] } }, exec))
      .rejects.toThrow(/capability-required.*tapd/);
    expect(seen[0]).toMatchObject({
      mcpServers: ['semble'],
      registeredPresets: ['kanban-v'],
      hardMcpDependencies: ['tapd'],
      requiredPresets: ['kanban-v'],
    });
    expect(wiki.write).not.toHaveBeenCalled();
  });

  it('re-probes live services on each save and blocks persistence when presets disappear', async () => {
    const context = new Context();
    context.provide('tools', { schemas: () => [] });
    const unregisterPresets = context.provide('agentPresets', { list: async () => [{ id: 'kanban-v' }] });
    const d = deps({ requiredPresets: ['kanban-v'] });
    const save = buildPlanningTools(d).find((x) => x.name === 'planning_checklist_save')! as unknown as {
      execute(args: unknown, exec?: unknown): Promise<Record<string, unknown>>;
    };
    const exec = { agent: { ctx: context } };

    await expect(save.execute({ checklist: baseChecklist }, exec)).resolves.toMatchObject({ ok: true, source: 'kb' });
    await unregisterPresets();
    await expect(save.execute({ checklist: baseChecklist }, exec))
      .rejects.toThrow('runtime capability probe requires agentPresets.list()');
    expect(d.wiki.write).toHaveBeenCalledTimes(1);
  });

  it('缺 OCR CLI 时把固定 OCR 包版本作为项目安装动作返回', async () => {
    const tools = buildPlanningTools(deps({
      requiredPresets: ['kanban-v'],
      probe: fakeProbe({ registeredPresets: ['kanban-v'], mcpServers: [], ocr: { cliPresent: false } }),
    }));
    const save = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const result = await save.execute({ checklist: baseChecklist });
    const capabilities = result['capabilities'] as { actions: Array<Record<string, unknown>> };
    expect(capabilities.actions).toContainEqual({
      kind: 'install', target: 'ocr', packageName: '@alibaba-group/open-code-review', version: '1.13.1', scope: 'project',
    });
  });

  it('optional 缺失 → degraded 留痕（清单字段 + 缺口段落），照常落库', async () => {
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const d = deps({ wiki, probe: fakeProbe({ installedSkills: [], ocr: { cliPresent: false }, mcpServers: [] }) });
    const res = await saveTool(d).execute({ checklist: { ...baseChecklist, requirementName: '降级留痕' } });
    expect(res['ok']).toBe(true);
    const body = String((wiki.write as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] ?? '');
    const frozen = extractChecklistJson(body)!;
    expect(frozen.capabilities?.skills.state).toBe('degraded');
    expect(frozen.capabilities?.ocr).toEqual({ available: false, mode: 'degraded', state: 'degraded' });
    expect(body).toContain('缺口');
  });
});

describe('planning_capability_install（仅澄清阶段、需人类显式同意）', () => {
  const installAction = { kind: 'install' as const, target: 'openspec' as const, packageName: '@fission-ai/openspec', version: '1.8.0', scope: 'project' as const };
  const installTool = (d: ReturnType<typeof deps>) =>
    buildPlanningTools(d).find((x) => x.name === 'planning_capability_install')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };

  it('未显式同意 → 拒绝且不调用安装器', async () => {
    const install = vi.fn(async () => ({ ok: true, version: '1.8.0' }));
    const d = deps({ installer: { install } as unknown as CapabilityInstaller });
    await expect(installTool(d).execute({ target: 'openspec', confirm: false })).rejects.toThrow(/consent/);
    expect(install).not.toHaveBeenCalled();
  });

  it('同意后按固定版本装到项目本地，并返回重新探测的快照', async () => {
    let installedNow = false;
    const install = vi.fn(async () => { installedNow = true; return { ok: true, version: '1.8.0' }; });
    const probe: CapabilityProbe = {
      probe: async () => capabilityInput(installedNow
        ? { openspec: { cli: { present: true, version: '1.8.0' }, layout: true } }
        : {}),
    };
    const d = deps({ installer: { install } as unknown as CapabilityInstaller, probe });
    const res = await installTool(d).execute({ target: 'openspec', confirm: true });
    expect(res['ok']).toBe(true);
    expect(install).toHaveBeenCalledWith(installAction, TEST_REPO);
    const capability = res['capabilities'] as { snapshot: { openspec: { validator: string } } };
    expect(capability.snapshot.openspec.validator).toBe('cli');
    expect(String(res['nextStep'])).toContain('planning_checklist_save');
  });

  it('当前无安装动作（已可用/无 Node）→ 返回 no-install-action，不调用安装器', async () => {
    const install = vi.fn(async () => ({ ok: true }));
    const d = deps({ installer: { install } as unknown as CapabilityInstaller, probe: fakeProbe({ hasNodeToolchain: false }) });
    const res = await installTool(d).execute({ target: 'openspec', confirm: true });
    expect(res['ok']).toBe(false);
    expect(res['reason']).toBe('no-install-action');
    expect(install).not.toHaveBeenCalled();
  });
});

describe('planning_prefetch: current-plan finding reuse', () => {
  type TestFinding = { question: string; conclusion: string; evidence: Array<{ path: string; lines?: string; excerpt: string }> };
  type TestManifest = {
    repo: { localPath: string; branch?: string; dirtyFiles: string[] };
    files: Array<{ path: string; expected: 'exists' | 'absent' | 'content-hash'; note?: string }>;
    findings: TestFinding[];
  };
  type TestResult = {
    ok: true;
    manifest: TestManifest;
    tasks: Array<{ scope: string; files: number; findings: number; reusedFindings: number } & Record<string, unknown>>;
    partial?: boolean;
    failedTasks?: Array<{ scope: string; attempts: number; error: string }>;
  };

  const makeTarget = () => realpathSync(mkdtempSync(join(TEST_REPO_BASE, 'prefetch-cache-target-')));
  const writeEvidence = (root: string, path: string, contents = 'const proof = true;') => {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, contents);
  };
  const finding = (question: string, path: string, conclusion = `verified ${question}`): TestFinding => ({
    question,
    conclusion,
    evidence: path ? [{ path, lines: '1', excerpt: `source for ${question}` }] : [],
  });
  const manifest = (root: string, findings: TestFinding[], files: TestManifest['files'] = []): TestManifest => ({
    repo: { localPath: root, dirtyFiles: [] }, files, findings,
  });
  const prefetchTool = (tools: ReturnType<typeof buildPlanningTools>) =>
    tools.find((tool) => tool.name === 'planning_prefetch')! as unknown as { execute(args: unknown): Promise<TestResult> };
  const initGitTarget = (root: string) => {
    execFileSync('git', ['-C', root, 'init', '-q']);
    execFileSync('git', ['-C', root, 'config', 'user.name', 'Prefetch Test']);
    execFileSync('git', ['-C', root, 'config', 'user.email', 'prefetch-test@example.invalid']);
    writeEvidence(root, 'src/proof.ts');
    execFileSync('git', ['-C', root, 'add', 'src/proof.ts']);
    execFileSync('git', ['-C', root, 'commit', '--quiet', '-m', 'initial']);
  };

  it('stores an exact explicit finding and reuses it without starting another child', async () => {
    const repo = makeTarget();
    writeEvidence(repo, 'src/hook.ts');
    const cache = createPrefetchCacheState();
    const spawnPrefetch = vi.fn(async () => JSON.stringify(manifest(repo, [finding('Where is the hook?', 'src/hook.ts')])));
    const tools = buildPlanningTools(deps({ resolveWorkspaceDir: () => repo, resolvePrefetchCache: () => cache, spawnPrefetch }));
    const run = prefetchTool(tools);

    await run.execute({ scope: 'hook lookup', facts: ['Where is the hook?'] });
    const reused = await run.execute({ scope: 'hook lookup', facts: ['Where is the hook?'] });

    expect(spawnPrefetch).toHaveBeenCalledTimes(1);
    expect(cache.findings.size).toBe(1);
    expect(reused.manifest.findings).toEqual([finding('Where is the hook?', 'src/hook.ts')]);
    expect(reused.manifest.files).toContainEqual({ path: 'src/hook.ts', expected: 'exists' });
    expect(reused.manifest.repo).toMatchObject({ localPath: repo, dirtyFiles: [] });
    expect(reused.tasks).toEqual([{ scope: 'hook lookup', files: 1, findings: 1, reusedFindings: 1 }]);
    expect(reused.tasks[0]).not.toHaveProperty('manifest');
  });

  it('normalizes whitespace for matching but instructs children to repeat each fact verbatim', async () => {
    const repo = makeTarget();
    writeEvidence(repo, 'src/hook.ts');
    const cache = createPrefetchCacheState();
    const spawnPrefetch = vi.fn(async (_prompt: string) => JSON.stringify(manifest(repo, [finding('  Where   is the hook?  ', 'src/hook.ts')])));
    const tools = buildPlanningTools(deps({ resolveWorkspaceDir: () => repo, resolvePrefetchCache: () => cache, spawnPrefetch }));
    const run = prefetchTool(tools);

    await run.execute({ scope: 'hook lookup', facts: ['Where is the hook?'] });
    const prompt = String(spawnPrefetch.mock.calls[0]?.[0]);
    await run.execute({ scope: 'hook lookup', facts: ['  Where   is the hook?  '] });

    expect(prompt).toContain('findings[].question');
    expect(prompt).toContain('原文');
    expect(prompt).toContain('折叠连续空白');
    expect(spawnPrefetch).toHaveBeenCalledTimes(1);
  });

  it('rejects paraphrased findings for an explicit fact and never caches them', async () => {
    const repo = makeTarget();
    writeEvidence(repo, 'src/hook.ts');
    const cache = createPrefetchCacheState();
    const paraphrase = finding('The hook is declared here', 'src/hook.ts');
    const spawnPrefetch = vi.fn(async () => JSON.stringify(manifest(repo, [paraphrase])));
    const tools = buildPlanningTools(deps({ resolveWorkspaceDir: () => repo, resolvePrefetchCache: () => cache, spawnPrefetch }));
    const run = prefetchTool(tools);

    const error = await run.execute({ scope: 'hook lookup', facts: ['Where is the hook?'] }).then(
      () => undefined, value => value as AggregateError,
    );

    expect(error).toBeInstanceOf(AggregateError);
    expect(error?.errors.join('\\n')).toContain('requested facts[0]');
    expect(error?.errors.join('\\n')).toContain('expected 1 finding(s); received 0');
    expect(cache.findings.size).toBe(0);
    expect(spawnPrefetch).toHaveBeenCalledTimes(2);
  });

  it('dispatches only uncached facts in a mixed request and merges both findings', async () => {
    const repo = makeTarget();
    writeEvidence(repo, 'src/a.ts');
    writeEvidence(repo, 'src/b.ts');
    const cache = createPrefetchCacheState();
    const spawnPrefetch = vi.fn(async (prompt: string) => {
      if (prompt.includes('1. Fact A')) return JSON.stringify(manifest(repo, [finding('Fact A', 'src/a.ts')]));
      return JSON.stringify(manifest(repo, [finding('Fact B', 'src/b.ts')], [
        { path: 'src/a.ts', expected: 'content-hash', note: 'same file was in the child baseline' },
        { path: 'src/b.ts', expected: 'exists' },
      ]));
    });
    const tools = buildPlanningTools(deps({ resolveWorkspaceDir: () => repo, resolvePrefetchCache: () => cache, spawnPrefetch }));
    const run = prefetchTool(tools);

    await run.execute({ scope: 'facts', facts: ['Fact A'] });
    const mixed = await run.execute({ scope: 'facts', facts: ['Fact A', 'Fact B'] });

    expect(spawnPrefetch).toHaveBeenCalledTimes(2);
    expect(spawnPrefetch.mock.calls[1]?.[0]).toContain('1. Fact B');
    expect(spawnPrefetch.mock.calls[1]?.[0]).not.toContain('Fact A');
    expect(mixed.manifest.findings?.map((item) => item.question)).toEqual(expect.arrayContaining(['Fact A', 'Fact B']));
    expect(mixed.manifest.files.map((file) => file.path)).toEqual(expect.arrayContaining(['src/a.ts', 'src/b.ts']));
    expect(mixed.manifest.files).toContainEqual({ path: 'src/a.ts', expected: 'exists' });
    expect(mixed.tasks).toEqual([{ scope: 'facts', files: 2, findings: 2, reusedFindings: 1 }]);
  });

  it('re-fetches only a finding whose evidence content changed', async () => {
    const repo = makeTarget();
    writeEvidence(repo, 'src/a.ts', 'original A');
    writeEvidence(repo, 'src/b.ts', 'original B');
    const cache = createPrefetchCacheState();
    const spawnPrefetch = vi.fn(async (prompt: string) => {
      if (spawnPrefetch.mock.calls.length === 1) {
        return JSON.stringify(manifest(repo, [finding('Fact A', 'src/a.ts'), finding('Fact B', 'src/b.ts') ]));
      }
      return JSON.stringify(manifest(repo, [finding('Fact A', 'src/a.ts', 'refreshed A')], [{ path: 'src/a.ts', expected: 'exists' }]));
    });
    const tools = buildPlanningTools(deps({ resolveWorkspaceDir: () => repo, resolvePrefetchCache: () => cache, spawnPrefetch }));
    const run = prefetchTool(tools);

    await run.execute({ scope: 'facts', facts: ['Fact A', 'Fact B'] });
    writeEvidence(repo, 'src/a.ts', 'changed A');
    const refreshed = await run.execute({ scope: 'facts', facts: ['Fact A', 'Fact B'] });

    expect(spawnPrefetch).toHaveBeenCalledTimes(2);
    expect(spawnPrefetch.mock.calls[1]?.[0]).toContain('1. Fact A');
    expect(spawnPrefetch.mock.calls[1]?.[0]).not.toContain('Fact B');
    expect(refreshed.manifest.findings).toEqual(expect.arrayContaining([
      finding('Fact A', 'src/a.ts', 'refreshed A'), finding('Fact B', 'src/b.ts'),
    ]));
    expect(refreshed.tasks[0]).toMatchObject({ findings: 2, reusedFindings: 1 });
  });

  it.each(['empty', 'unreadable', 'outside'] as const)('%s evidence is fetched again instead of cached', async (evidenceKind) => {
    const repo = makeTarget();
    const evidencePath = evidenceKind === 'empty' ? '' : evidenceKind === 'outside' ? '../outside-proof.ts' : 'missing.ts';
    if (evidenceKind === 'outside') writeEvidence(join(repo, '..'), 'outside-proof.ts');
    const resultFinding = finding('Fact A', evidencePath);
    const cache = createPrefetchCacheState();
    const spawnPrefetch = vi.fn(async () => JSON.stringify(manifest(repo, [resultFinding])));
    const run = prefetchTool(buildPlanningTools(deps({ resolveWorkspaceDir: () => repo, resolvePrefetchCache: () => cache, spawnPrefetch })));

    await run.execute({ scope: 'facts', facts: ['Fact A'] });
    await run.execute({ scope: 'facts', facts: ['Fact A'] });

    expect(spawnPrefetch).toHaveBeenCalledTimes(2);
    expect(cache.findings.size).toBe(0);
  });

  it('clears all findings when the captured target changes', async () => {
    const firstRepo = makeTarget();
    const secondRepo = makeTarget();
    writeEvidence(firstRepo, 'src/proof.ts');
    writeEvidence(secondRepo, 'src/proof.ts');
    let activeRepo = firstRepo;
    const cache = createPrefetchCacheState();
    const spawnPrefetch = vi.fn(async () => JSON.stringify(manifest(activeRepo, [finding('Fact A', 'src/proof.ts', `from ${activeRepo}`)])));
    const run = prefetchTool(buildPlanningTools(deps({ resolveWorkspaceDir: () => activeRepo, resolvePrefetchCache: () => cache, spawnPrefetch })));

    await run.execute({ scope: 'facts', facts: ['Fact A'] });
    activeRepo = secondRepo;
    const second = await run.execute({ scope: 'facts', facts: ['Fact A'] });
    activeRepo = firstRepo;
    const third = await run.execute({ scope: 'facts', facts: ['Fact A'] });

    expect(spawnPrefetch).toHaveBeenCalledTimes(3);
    expect(second.manifest.findings?.[0]?.conclusion).toBe(`from ${secondRepo}`);
    expect(third.manifest.findings?.[0]?.conclusion).toBe(`from ${firstRepo}`);
    expect(cache.targetDir).toBe(firstRepo);
    expect(cache.findings.size).toBe(1);
  });

  it('does not cache findings when facts[] was omitted', async () => {
    const repo = makeTarget();
    writeEvidence(repo, 'src/proof.ts');
    const cache = createPrefetchCacheState();
    const spawnPrefetch = vi.fn(async () => JSON.stringify(manifest(repo, [finding('Fact split from scope', 'src/proof.ts')])));
    const run = prefetchTool(buildPlanningTools(deps({ resolveWorkspaceDir: () => repo, resolvePrefetchCache: () => cache, spawnPrefetch })));

    await run.execute({ scope: 'inspect the current behavior' });
    await run.execute({ scope: 'inspect the current behavior' });

    expect(spawnPrefetch).toHaveBeenCalledTimes(2);
    expect(cache.findings.size).toBe(0);
  });

  it('keys findings by category as well as normalized fact', async () => {
    const repo = makeTarget();
    writeEvidence(repo, 'src/proof.ts');
    const cache = createPrefetchCacheState();
    const spawnPrefetch = vi.fn(async () => JSON.stringify(manifest(repo, [finding('Fact A', 'src/proof.ts')])));
    const run = prefetchTool(buildPlanningTools(deps({ resolveWorkspaceDir: () => repo, resolvePrefetchCache: () => cache, spawnPrefetch })));

    await run.execute({ scope: 'source', category: 'code', facts: ['Fact A'] });
    await run.execute({ scope: 'docs', category: 'doc', facts: ['Fact A'] });
    await run.execute({ scope: 'source', category: 'code', facts: ['Fact A'] });

    expect(spawnPrefetch).toHaveBeenCalledTimes(2);
    expect(cache.findings.size).toBe(2);
  });

  it('refreshes branch and dirty-file metadata for cache-only results', async () => {
    const repo = makeTarget();
    initGitTarget(repo);
    const branch = execFileSync('git', ['-C', repo, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim();
    const cache = createPrefetchCacheState();
    const spawnPrefetch = vi.fn(async () => JSON.stringify(manifest(repo, [finding('Fact A', 'src/proof.ts')])));
    const run = prefetchTool(buildPlanningTools(deps({ resolveWorkspaceDir: () => repo, resolvePrefetchCache: () => cache, spawnPrefetch })));

    await run.execute({ scope: 'facts', facts: ['Fact A'] });
    writeEvidence(repo, 'unrelated.txt', 'unrelated dirty file');
    const cached = await run.execute({ scope: 'facts', facts: ['Fact A'] });

    expect(spawnPrefetch).toHaveBeenCalledTimes(1);
    expect(cached.manifest.repo.branch).toBe(branch);
    expect(cached.manifest.repo.dirtyFiles).toContain('unrelated.txt');
    expect(cached.manifest.repo.dirtyFiles).not.toContain('src/proof.ts');
  });

  it('fails closed when Git metadata for a cached-only repository cannot be read', async () => {
    const repo = makeTarget();
    initGitTarget(repo);
    const cache = createPrefetchCacheState();
    const spawnPrefetch = vi.fn(async () => JSON.stringify(manifest(repo, [finding('Fact A', 'src/proof.ts')])));
    const run = prefetchTool(buildPlanningTools(deps({ resolveWorkspaceDir: () => repo, resolvePrefetchCache: () => cache, spawnPrefetch })));
    await run.execute({ scope: 'facts', facts: ['Fact A'] });

    // Keep repo-root validation healthy while making the status/index probe unreadable.
    writeFileSync(join(repo, '.git', 'index'), 'invalid Git index');
    const cached = await run.execute({ scope: 'facts', facts: ['Fact A'] }).then((value) => value, () => null);
    expect(cached && (cached as unknown as { ok?: boolean }).ok).not.toBe(true);
    expect(spawnPrefetch).toHaveBeenCalledTimes(1);
  });

  it('rejects missing workspaces and mismatched repositories before looking up cached facts', async () => {
    const repo = makeTarget();
    writeEvidence(repo, 'src/proof.ts');
    const cache = createPrefetchCacheState();
    const spawnPrefetch = vi.fn(async () => JSON.stringify(manifest(repo, [finding('Fact A', 'src/proof.ts')])));
    const validRun = prefetchTool(buildPlanningTools(deps({ resolveWorkspaceDir: () => repo, resolvePrefetchCache: () => cache, spawnPrefetch })));
    await validRun.execute({ scope: 'facts', facts: ['Fact A'] });
    const lookup = vi.spyOn(cache.findings, 'get');

    const missingRun = prefetchTool(buildPlanningTools(deps({ resolveWorkspaceDir: () => null, resolvePrefetchCache: () => cache, spawnPrefetch })));
    const missing = await missingRun.execute({ scope: 'facts', facts: ['Fact A'] });
    const mismatchRun = prefetchTool(buildPlanningTools(deps({ resolveWorkspaceDir: () => repo, resolvePrefetchCache: () => cache, spawnPrefetch })));
    const mismatch = await mismatchRun.execute({ scope: 'facts', facts: ['Fact A'], repoPath: OTHER_TEST_REPO });

    expect(missing).toMatchObject({ ok: false, code: 'workspace-missing' });
    expect(mismatch).toMatchObject({ ok: false, code: 'workspace-mismatch' });
    expect(lookup).not.toHaveBeenCalled();
    expect(spawnPrefetch).toHaveBeenCalledTimes(1);
  });

  it('rejects checklist differences that render as identical text', () => {
    const before = { ...baseChecklist, spec: { ...baseChecklist.spec, solution: '保留旧数据\n删除账户' } };
    const after = { ...baseChecklist, spec: { ...baseChecklist.spec, solution: '保留旧数据 ↵ 删除账户' } };
    expect(() => diffPlanningChecklistSupplements(before, after)).toThrow(/checklist-delta-ambiguous/);
  });

  it('includes a changed user story in checklist supplements', () => {
    const after = structuredClone(baseChecklist);
    after.spec.user_stories.push('A new outcome');
    expect(diffPlanningChecklistSupplements(baseChecklist, after)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'added', section: '业务目标', after: 'A new outcome' }),
    ]));
  });

  it('preserves duplicate checklist rows when calculating approval deltas', () => {
    const before = { ...baseChecklist, prdCollection: [
      { url: 'https://example.invalid/spec', status: 'collected' as const, summary: 'First capture' },
      { url: 'https://example.invalid/spec', status: 'collected' as const, summary: 'Second capture' },
    ] };
    const after = structuredClone(before);
    after.prdCollection[0]!.summary = 'Changed first capture';
    expect(diffPlanningChecklistSupplements(before, after)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'changed', section: '产品文档采集', before: expect.stringContaining('First capture'), after: expect.stringContaining('Changed first capture') }),
    ]));
  });

  it('includes changed research conclusions in checklist supplements', () => {
    const before = { ...baseChecklist, manifest: { ...baseChecklist.manifest, findings: [{ question: 'Existing behavior?', conclusion: 'Old result', evidence: [{ path: 'src/a.ts', lines: '1', excerpt: 'old' }] }] } };
    const after = structuredClone(before);
    after.manifest.findings[0].conclusion = 'New result';
    expect(diffPlanningChecklistSupplements(before, after)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'changed', section: '调查发现', before: expect.stringContaining('Old result'), after: expect.stringContaining('New result') }),
    ]));
  });

  it('asks only about a new checklist clarification when the approved policy is unchanged', async () => {
    const { wiki, pages } = makeMemoryWiki();
    const { store, objects } = planningArtifactStore();
    const details: string[] = [];
    let capabilitiesChanged = false;
    const ask = vi.fn(async (request: { questions: Array<{ detail?: string }> }) => {
      details.push(request.questions[0]?.detail ?? '');
      return { answers: [{ id: 'planning-policy-approval', selected: [details.length === 1 ? '批准该执行策略' : '批准本次策略变化'] }] };
    });
    const save = buildPlanningTools(deps({
      wiki, contractArtifactStore: store as never, userQuestions: { ask }, tddPlanPreflight: async () => successfulPreflight(),
      probe: { probe: async () => capabilityInput({ installedSkills: capabilitiesChanged ? ['llm-wiki-skill', 'new-skill'] : ['llm-wiki-skill'] }) },
    })).find(tool => tool.name === 'planning_checklist_save')!;
    const policyCandidate: PolicyBody = {
      repo: { repoDir: TEST_REPO, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
      targets: [{ id: 'story-1', text: 'u', mandatory: true }],
      runnerConstraints: ['runner=vitest; source=package.json#scripts.test; command=["npx","vitest","run","{testFile}"]'], dependencyGrants: [],
      environmentEffects: [], verificationRequirements: [{ targetId: 'story-1', layer: 'docs', method: 'docs-only', gapId: null }],
      exactFiles: [], gaps: [], featurePushRequired: false,
    };
    const checklist = { ...baseChecklist, requirementName: 'Baseline requirements', targetBranch: 'feature/contracts' };
    const first = await (save.execute as Function)({ checklist, policyCandidate }, planningExec) as Record<string, unknown>;
    expect(details[0]).toContain('Baseline requirements');
    expect(details[0]).toContain('完整决策正文：采用方案 A');
    const firstArtifact = JSON.parse(String((first.executionContract as { approvalRef: string }).approvalRef)) as { path: string };
    expect(objects.get(firstArtifact.path)).toMatchObject({ version: 2, kind: 'planning-policy-delta-approval' });
    const restoreRef = String(first.ref);
    const saved = extractChecklistJson(pages.get(restoreRef)!)!;
    const { executionContract: _modelOmittedContract, ...withoutContract } = saved;
    const supplemented = {
      ...withoutContract,
      clarifications: [...saved.clarifications, { q: '补充字段说明', a: '保存 tag_name，用于显示并随请求提交' }],
    };
    capabilitiesChanged = true;

    const second = await (save.execute as Function)({ checklist: supplemented, restoreRef }, planningExec) as Record<string, unknown>;

    expect(ask).toHaveBeenCalledTimes(2);
    expect(details[1]).toContain('本次新增需求补充');
    expect(details[1]).toContain('补充字段说明');
    expect(details[1]).toContain('保存 tag\\_name，用于显示并随请求提交');
    expect(details[1]).not.toContain('目标：story-1');
    expect(details[1]).not.toContain('完整 JSON');
    expect(details[1]).not.toContain('预检、RunnerScan');
    expect((second.executionContract as { policy: { ref: { digest: string } } }).policy.ref.digest)
      .toBe((first.executionContract as { policy: { ref: { digest: string } } }).policy.ref.digest);
    expect((second.executionContract as { policy: { ref: { id: string } } }).policy.ref.id)
      .not.toBe((first.executionContract as { policy: { ref: { id: string } } }).policy.ref.id);
    const artifactRef = JSON.parse(String((second.executionContract as { approvalRef: string }).approvalRef)) as { path: string };
    expect(objects.get(artifactRef.path)).toMatchObject({ version: 2, kind: 'planning-policy-delta-approval' });
    expect(wiki.read).toHaveBeenCalledWith(restoreRef, expect.any(AbortSignal));
    expect(extractChecklistJson(pages.get(restoreRef)!)?.clarifications).toContainEqual(supplemented.clarifications[1]);
    const tampered = extractChecklistJson(pages.get(restoreRef)!)!;
    tampered.risks = [{ description: 'Unapproved change', source: 'Q1', mitigation: 'none' }];
    pages.set(restoreRef, formatChecklistBody(tampered));
    await expect((save.execute as Function)({ checklist: tampered, policyCandidate, restoreRef }, planningExec))
      .rejects.toThrow(/policy-baseline/);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('requires one full current-checklist approval when restoring an unbound legacy v1 receipt', async () => {
    const { wiki, pages } = makeMemoryWiki();
    const { store } = planningArtifactStore();
    const details: string[] = [];
    let askCount = 0;
    const ask = vi.fn(async (request: { questions: Array<{ detail?: string }> }) => {
      details.push(request.questions[0]?.detail ?? '');
      return { answers: [{ id: 'planning-policy-approval', selected: [askCount++ === 0 ? '批准该执行策略' : '批准本次策略变化'] }] };
    });
    const save = buildPlanningTools(deps({ wiki, contractArtifactStore: store as never, userQuestions: { ask }, tddPlanPreflight: async () => successfulPreflight() }))
      .find(tool => tool.name === 'planning_checklist_save')!;
    const policyCandidate: PolicyBody = {
      repo: { repoDir: TEST_REPO, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
      targets: [{ id: 'story-legacy', text: 'u', mandatory: true }],
      runnerConstraints: ['runner=vitest; source=package.json#scripts.test; command=["npx","vitest","run","{testFile}"]'],
      dependencyGrants: [], environmentEffects: [],
      verificationRequirements: [{ targetId: 'story-legacy', layer: 'docs', method: 'docs-only', gapId: null }],
      exactFiles: [], gaps: [], featurePushRequired: false,
    };
    const checklist = { ...baseChecklist, requirementName: 'Legacy requirements', targetBranch: 'feature/contracts' };
    const first = await (save.execute as Function)({ checklist, policyCandidate }, planningExec) as Record<string, unknown>;
    const restoreRef = String(first.ref);
    const saved = extractChecklistJson(pages.get(restoreRef)!)!;
    const contract = first.executionContract as { policy: { ref: { id: string; revision: number; digest: string }; body: PolicyBody; previous: null; sourceRefs: string[] } };
    const receipt = { id: 'legacy-v1-receipt', requestId: 'legacy-request', candidateDigest: contract.policy.ref.digest,
      context: { kind: 'planning' as const, sessionId: 'planning-root', repoDir: TEST_REPO }, decision: 'approved' as const,
      source: 'userQuestions' as const, answeredAt: 1 };
    const sourceRefs = [...new Set([...collectPlanningSourceRefs(saved), receipt.id])].sort();
    const policy = { ...contract.policy, sourceRefs };
    const receiptRef = await store.putJson({ version: 1, kind: 'planning-policy-approval', receipt, runnerScanRef: null, runnerScanDigest: null });
    saved.executionContract = { version: 2, policy, approvalRef: JSON.stringify(receiptRef) } as never;
    pages.set(restoreRef, formatChecklistBody(saved));
    const { executionContract: _omitted, ...withoutContract } = saved;

    const resaved = await (save.execute as Function)({ checklist: withoutContract, restoreRef }, planningExec) as Record<string, unknown>;

    expect(ask).toHaveBeenCalledTimes(2);
    expect(details[1]).toContain('Legacy requirements');
    expect(details[1]).toContain('当前完整需求清单');
    expect(details[1]).toContain('策略正文保持不变');
    expect(details[1]).not.toContain('目标：story-legacy');
    expect((resaved.executionContract as { policy: { ref: { digest: string } } }).policy.ref.digest).toBe(contract.policy.ref.digest);
    expect((resaved.executionContract as { approvalRef: string }).approvalRef).not.toBe(JSON.stringify(receiptRef));
    const newReceiptRef = JSON.parse(String((resaved.executionContract as { approvalRef: string }).approvalRef)) as { path: string };
    expect((await store.readJson(newReceiptRef) as { version?: unknown }).version).toBe(2);
  });

  it('continues the legacy checklist rebind after timeout from the exact later same-session phrase', async () => {
    const { wiki, pages } = makeMemoryWiki();
    const { store } = planningArtifactStore();
    let askCount = 0;
    let proofText = 'ordinary user request';
    let proofSeq = 1;
    const runtimeUserInput = { resolveMessage: (sessionId: string, callId: string, toolName: string) => ({
      sessionId, callId, toolName, rpcId: `rpc-${callId}`, messageId: `message-${proofSeq}`,
      text: proofText, userSeq: proofSeq, callSeq: proofSeq + 1,
    }) };
    const policyApprovalContinuations = new PlanningPolicyApprovalContinuationStore();
    const ask = vi.fn((request: { signal?: AbortSignal }) => {
      askCount += 1;
      if (askCount === 1) return Promise.resolve({ answers: [{ id: 'planning-policy-approval', selected: ['批准该执行策略'] }] });
      return new Promise<{ answers: { id: string; selected: string[] }[] }>((_resolve, reject) => {
        request.signal?.addEventListener('abort', () => reject(new Error('question aborted')), { once: true });
      });
    });
    const save = buildPlanningTools(deps({ wiki, contractArtifactStore: store as never, userQuestions: { ask },
      runtimeUserInput, policyApprovalContinuations, tddPlanPreflight: async () => successfulPreflight() }))
      .find(tool => tool.name === 'planning_checklist_save')!;
    const policyCandidate: PolicyBody = {
      repo: { repoDir: TEST_REPO, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
      targets: [{ id: 'story-legacy', text: 'u', mandatory: true }],
      runnerConstraints: ['runner=vitest; source=package.json#scripts.test; command=["npx","vitest","run","{testFile}"]'],
      dependencyGrants: [], environmentEffects: [],
      verificationRequirements: [{ targetId: 'story-legacy', layer: 'docs', method: 'docs-only', gapId: null }],
      exactFiles: [], gaps: [], featurePushRequired: false,
    };
    const checklist = { ...baseChecklist, requirementName: 'Legacy requirements', targetBranch: 'feature/contracts' };
    const first = await (save.execute as Function)({ checklist, policyCandidate }, planningExec) as Record<string, unknown>;
    const restoreRef = String(first.ref);
    const saved = extractChecklistJson(pages.get(restoreRef)!)!;
    const contract = first.executionContract as { policy: { ref: { id: string; revision: number; digest: string }; body: PolicyBody; previous: null; sourceRefs: string[] } };
    const receipt = { id: 'legacy-v1-chat-receipt', requestId: 'legacy-chat-request', candidateDigest: contract.policy.ref.digest,
      context: { kind: 'planning' as const, sessionId: 'planning-root', repoDir: TEST_REPO }, decision: 'approved' as const,
      source: 'userQuestions' as const, answeredAt: 1 };
    const sourceRefs = [...new Set([...collectPlanningSourceRefs(saved), receipt.id])].sort();
    const policy = { ...contract.policy, sourceRefs };
    const receiptRef = await store.putJson({ version: 1, kind: 'planning-policy-approval', receipt, runnerScanRef: null, runnerScanDigest: null });
    saved.executionContract = { version: 2, policy, approvalRef: JSON.stringify(receiptRef) } as never;
    pages.set(restoreRef, formatChecklistBody(saved));
    const { executionContract: _omitted, ...withoutContract } = saved;
    vi.useFakeTimers();
    try {
      const pendingOperation = (save.execute as Function)({ checklist: withoutContract, restoreRef },
        { ...planningExec, callId: 'legacy-bind-timeout' }) as Promise<Record<string, unknown>>;
      await vi.waitFor(() => expect(askCount).toBe(2));
      await vi.advanceTimersByTimeAsync(300_001);
      const pending = await pendingOperation;
      expect(pending).toMatchObject({ code: 'policy-approval-pending', confirmationPhrase: '确认本次策略补充' });
      expect(wiki.write).toHaveBeenCalledTimes(1);

      proofText = '确认本次策略补充';
      proofSeq = 3;
      const resaved = await (save.execute as Function)({ checklist: withoutContract, restoreRef },
        { ...planningExec, callId: 'legacy-bind-resume' }) as Record<string, unknown>;
      expect(askCount).toBe(2);
      expect((resaved.executionContract as { policy: { ref: { digest: string } } }).policy.ref.digest).toBe(contract.policy.ref.digest);
      const newReceiptRef = JSON.parse(String((resaved.executionContract as { approvalRef: string }).approvalRef)) as { path: string };
      expect((await store.readJson(newReceiptRef) as { version?: unknown }).version).toBe(2);
    } finally { vi.useRealTimers(); }
  });

  it('verifies more than twelve separately approved checklist supplements', async () => {
    const { wiki, pages } = makeMemoryWiki();
    const { store } = planningArtifactStore();
    let askCount = 0;
    const ask = vi.fn(async () => ({ answers: [{ id: 'planning-policy-approval', selected: [askCount++ === 0 ? '批准该执行策略' : '批准本次策略变化'] }] }));
    const save = buildPlanningTools(deps({ wiki, contractArtifactStore: store as never, userQuestions: { ask }, tddPlanPreflight: async () => successfulPreflight() }))
      .find(tool => tool.name === 'planning_checklist_save')!;
    const policyCandidate: PolicyBody = {
      repo: { repoDir: TEST_REPO, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
      targets: [{ id: 'story-1', text: 'u', mandatory: true }],
      runnerConstraints: ['runner=vitest; source=package.json#scripts.test; command=["npx","vitest","run","{testFile}"]'],
      dependencyGrants: [], environmentEffects: [],
      verificationRequirements: [{ targetId: 'story-1', layer: 'docs', method: 'docs-only', gapId: null }],
      exactFiles: [], gaps: [], featurePushRequired: false,
    };
    let current = await (save.execute as Function)({ checklist: { ...baseChecklist, requirementName: 'Repeated supplements', targetBranch: 'feature/contracts' }, policyCandidate }, planningExec) as Record<string, unknown>;
    for (let index = 1; index <= 13; index += 1) {
      const restoreRef = String(current.ref);
      const saved = extractChecklistJson(pages.get(restoreRef)!)!;
      const { executionContract: _omitted, ...withoutContract } = saved;
      const checklist = { ...withoutContract, clarifications: [...saved.clarifications, { q: `Supplement ${index}`, a: `Approved addition ${index}` }] };
      current = await (save.execute as Function)({ checklist, policyCandidate, restoreRef }, planningExec) as Record<string, unknown>;
    }
    expect(ask).toHaveBeenCalledTimes(14);
    expect(current.executionContract).toBeTruthy();
  });

  it.each([false, true])('binds timeout chat confirmation to preflight facts (changed=%s)', async (changed) => {
    const { wiki, pages } = makeMemoryWiki();
    const { store } = planningArtifactStore();
    let proofText = '普通需求';
    let proofSeq = 1;
    const runtimeUserInput = { resolveMessage: vi.fn((sessionId: string, callId: string, toolName: string) => ({
      sessionId, callId, toolName, rpcId: `rpc-${callId}`, messageId: `message-${proofSeq}`,
      text: proofText, userSeq: proofSeq, callSeq: proofSeq + 1,
    })) };
    const policyApprovalContinuations = new PlanningPolicyApprovalContinuationStore();
    let preflightChanged = false;
    const ask = vi.fn((request: { signal?: AbortSignal }) => {
      if (preflightChanged) return Promise.resolve({ answers: [{ id: 'planning-policy-approval', selected: ['批准该执行策略'] }] });
      return new Promise<{ answers: { id: string; selected: string[] }[] }>((_resolve, reject) => {
        request.signal?.addEventListener('abort', () => reject(new Error('question aborted')), { once: true });
      });
    });
    const save = buildPlanningTools(deps({
      wiki, contractArtifactStore: store as never, userQuestions: { ask }, runtimeUserInput,
      policyApprovalContinuations, tddPlanPreflight: async () => ({ ...successfulPreflight(), source: { ok: true as const, path: null, anchor: preflightChanged ? 'different-evidence' : null } }),
    })).find(tool => tool.name === 'planning_checklist_save')!;
    const policyCandidate: PolicyBody = {
      repo: { repoDir: TEST_REPO, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
      targets: [{ id: 'story-1', text: 'u', mandatory: true }],
      runnerConstraints: ['runner=vitest; source=package.json#scripts.test; command=["npx","vitest","run","{testFile}"]'],
      dependencyGrants: [], environmentEffects: [],
      verificationRequirements: [{ targetId: 'story-1', layer: 'docs', method: 'docs-only', gapId: null }],
      exactFiles: [], gaps: [], featurePushRequired: false,
    };
    const checklist = { ...baseChecklist, requirementName: 'Baseline requirements', targetBranch: 'feature/contracts' };
    const firstExec = { ...planningExec, callId: 'timeout-call-1' };
    vi.useFakeTimers();
    try {
      const firstOperation = (save.execute as Function)({ checklist, policyCandidate }, firstExec) as Promise<Record<string, unknown>>;
      await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(300_001);
      const pending = await firstOperation;
      expect(pending).toMatchObject({ code: 'policy-approval-pending', pending: true, confirmationPhrase: '确认本次策略' });
      expect(String(pending.message)).toContain('尚未批准，也未写入审批收据或需求清单');
      expect(wiki.write).not.toHaveBeenCalled();

      proofText = '确认本次策略\n';
      proofSeq = 3;
      preflightChanged = changed;
      const secondExec = { ...planningExec, callId: 'timeout-call-2' };
      const saved = await (save.execute as Function)({ checklist, policyCandidate }, secondExec) as Record<string, unknown>;
      expect(ask).toHaveBeenCalledTimes(changed ? 2 : 1);
      expect(saved.executionContract).toBeTruthy();
      const verified = await verifyPlanningPolicyApproval(store as never, saved.executionContract, {
        sessionId: 'planning-root', repoDir: TEST_REPO,
      }, new Set(collectPlanningSourceRefs(checklist)), undefined, 0, extractChecklistJson(pages.get(String(saved.ref))!)!);
      expect(verified).toMatchObject({ ok: true, approvalVersion: 2, receipt: { source: changed ? 'userQuestions' : 'userMessage' } });
      if (!verified.ok) throw new Error(`Continuation receipt verification failed: ${verified.reason}`);
      if (!changed) expect(verified.deltaDigest).toMatch(/^[a-f0-9]{64}$/);
    } finally { vi.useRealTimers(); }
  });

  it('asks only about deterministic policy additions when a restored checklist adds a new requirement', async () => {
    const { wiki, pages } = makeMemoryWiki();
    const { store, objects } = planningArtifactStore();
    const details: string[] = [];
    const ask = vi.fn(async (request: { questions: Array<{ detail?: string }> }) => {
      details.push(request.questions[0]?.detail ?? '');
      const selected = details.length === 1 ? '批准该执行策略' : '批准本次策略变化';
      return { answers: [{ id: 'planning-policy-approval', selected: [selected] }] };
    });
    const save = buildPlanningTools(deps({
      wiki, contractArtifactStore: store as never, userQuestions: { ask }, tddPlanPreflight: async () => successfulPreflight(),
    })).find(tool => tool.name === 'planning_checklist_save')!;
    const runnerConstraint = 'runner=vitest; source=package.json#scripts.test; command=["npx","vitest","run","{testFile}"]';
    const firstPolicy: PolicyBody = {
      repo: { repoDir: TEST_REPO, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
      targets: [{ id: 'story-1', text: 'Existing customer sync flow', mandatory: true }], runnerConstraints: [runnerConstraint], dependencyGrants: [],
      environmentEffects: [], verificationRequirements: [{ targetId: 'story-1', layer: 'docs', method: 'docs-only', gapId: null }],
      exactFiles: [], gaps: [], featurePushRequired: false,
    };
    const firstChecklist = { ...baseChecklist, sources: [...baseChecklist.sources, { type: 'TAPD' as const, url: 'https://tapd.cn/456', note: '补充来源' }], requirementName: 'Customer sync', targetBranch: 'feature/contracts', spec: {
      ...baseChecklist.spec, user_stories: ['Existing customer sync flow'],
    } };
    const first = await (save.execute as Function)({ checklist: firstChecklist, policyCandidate: firstPolicy }, planningExec) as Record<string, unknown>;
    const restoreRef = String(first.ref);
    const saved = extractChecklistJson(pages.get(restoreRef)!)!;
    const { executionContract: _modelOmittedContract, ...withoutContract } = saved;
    const newStory = 'Display returned tag name';
    const updatedChecklist = {
      ...withoutContract,
      sources: saved.sources.slice(0, 1),
      spec: { ...saved.spec, user_stories: [...saved.spec.user_stories, newStory] },
      clarifications: [...saved.clarifications, { q: '补充字段说明', a: '保存 tag_name，用于显示并随请求提交' }],
    };
    const changedPolicy: PolicyBody = {
      ...firstPolicy,
      targets: [...firstPolicy.targets, { id: 'story-2', text: newStory, mandatory: true }],
      verificationRequirements: [...firstPolicy.verificationRequirements,
        { targetId: 'story-2', layer: 'docs', method: 'docs-only', gapId: null }],
    };

    const second = await (save.execute as Function)({ checklist: updatedChecklist, policyCandidate: changedPolicy, restoreRef }, planningExec) as Record<string, unknown>;

    expect(ask).toHaveBeenCalledTimes(2);
    expect(details[1]).toContain('本次新增');
    expect(details[1]).toContain(newStory);
    expect(details[1]).not.toContain('Existing customer sync flow');
    expect(details[1]).not.toContain('"targets"');
    const contract = second.executionContract as { policy: { ref: { digest: string } }; approvalRef: string };
    expect(contract.policy.ref.digest).toBe(canonicalDigest(changedPolicy));
    const artifactRef = JSON.parse(contract.approvalRef) as { path: string };
    expect(objects.get(artifactRef.path)).toMatchObject({ version: 2, kind: 'planning-policy-delta-approval' });
    const verified = await verifyPlanningPolicyApproval(store as never, contract, {
      sessionId: 'planning-root', repoDir: TEST_REPO,
    }, new Set(collectPlanningSourceRefs(updatedChecklist)), undefined, 0, extractChecklistJson(pages.get(restoreRef)!)!);
    expect(verified).toMatchObject({ ok: true, approvalVersion: 2, receipt: { source: 'userQuestions' } });
    if (!verified.ok) throw new Error(`Delta receipt verification failed: ${verified.reason}`);
    expect(verified.deltaDigest).toMatch(/^[a-f0-9]{64}$/);
    const secondSaved = extractChecklistJson(pages.get(restoreRef)!)!;
    const { executionContract: _secondContract, ...thirdChecklist } = secondSaved;
    const third = await (save.execute as Function)({
      checklist: { ...thirdChecklist, clarifications: [...thirdChecklist.clarifications, { q: '后续补充', a: '说明' }] },
      policyCandidate: changedPolicy, restoreRef,
    }, planningExec) as Record<string, unknown>;
    expect(third.executionContract).toBeTruthy();
    expect(ask).toHaveBeenCalledTimes(3);
  });
});
