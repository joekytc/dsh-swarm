import { afterAll, describe, it, expect, vi } from 'vitest';
import { ToolArgsError, ToolRuntime, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import { Context } from '@deepseek-ai/cordis';
import { buildPlanningTools as buildActualPlanningTools } from '../../src/tools/planning-tools.js';
import { preflightTddPlan } from '../../src/services/tdd-plan-preflight.js';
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
import { buildPlanningPolicyCandidate } from '../../src/domain/planning-policy-candidate.js';
import { requestPlanningStart, verifyPlanningStart } from '../../src/services/planning-start-confirmation.js';
import { canonicalDigest, type PolicyBody } from '../../src/domain/execution-contract.js';
import { diffPlanningChecklistSupplements, PlanningPolicyApprovalContinuationStore, verifyPlanningPolicyApproval } from '../../src/services/tdd-plan-confirmation.js';
import { planningFixture } from '../helpers/contract-planning-fixture.js';
import { seedControlledV2Chain } from '../helpers/v2-admission-fixture.js';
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

it('saves a recoverable unapproved checklist draft when approval is unavailable', async () => {
  const { wiki, pages } = makeMemoryWiki();
  const save = buildPlanningTools(deps({
    wiki, v2AdmissionMode: () => 'acceptance',
    tddPlanPreflight: async () => successfulPreflight(),
  })).find(tool => tool.name === 'planning_checklist_save')!;
  const result = await (save.execute as Function)({
    checklist: { ...baseChecklist, requirementName: 'Draft', targetBranch: 'feature/contracts',
      tddPlan: { version: 1, mode: 'tdd', docsOnly: true } },
  }, planningExec) as Record<string, unknown>;
  expect(result).toMatchObject({ ok: true, source: 'kb', status: 'draft' });
  const saved = extractChecklistJson(pages.get(String(result.ref))!);
  expect(saved).toBeTruthy();
  expect(saved?.executionContract).toBeUndefined();
});

it('updates a legacy checklist ref without an .md suffix in place', async () => {
  const { wiki, pages } = makeMemoryWiki();
  const legacyRef = 'projects/repo/checklists/旧清单标题';
  const original = formatChecklistBody({ ...baseChecklist, requirementName: '旧清单标题', targetBranch: 'feature/contracts',
    tddPlan: { version: 1, mode: 'tdd', docsOnly: true } });
  pages.set(legacyRef, original);
  wiki.read = vi.fn(async (path: string) => ({ path, rawMd: pages.get(path)! })) as never;
  const save = buildPlanningTools(deps({
    wiki, v2AdmissionMode: () => 'acceptance', tddPlanPreflight: async () => successfulPreflight(),
  })).find(tool => tool.name === 'planning_checklist_save')!;
  const result = await (save.execute as Function)({
    requirementName: '旧清单标题', draft: {
      problem: 'p2', solution: 's2', outOfScope: 'o2', acceptance: ['u2'], testing: 't2',
      docsOnly: true, sources: [{ type: '其他', url: '', note: '无来源原因' }], prdCollection: [],
      clarifications: [{ q: '目的?', a: '完整决策正文：采用方案 B，字段名 bar' }],
      targetBranch: 'feature/contracts',
    }, restoreRef: legacyRef,
  }, planningExec) as Record<string, unknown>;
  expect(result).toMatchObject({ ok: true, source: 'kb', kbBackend: 'remote', ref: legacyRef });
  expect(pages.get(legacyRef)).toContain('p2');
  expect(pages.get(legacyRef)).toContain('u2');
});

it('freezes a semantic draft’s acceptance scope and separate user-required gate for approval', async () => {
  const { wiki } = makeMemoryWiki();
  const save = buildPlanningTools(deps({
    wiki, v2AdmissionMode: () => 'acceptance',
    tddPlanPreflight: async () => successfulPreflight(),
  })).find(tool => tool.name === 'planning_checklist_save')!;
  const result = await (save.execute as Function)({ requirementName: 'Scoped draft', draft: {
    problem: 'p', solution: 's', outOfScope: 'o', acceptance: ['Refund status'], testing: 'Refund test and mandatory full gate',
    existingRunner: { runner: 'vitest', command: ['pnpm', 'test'], source: 'package.json#scripts.test',
      testPattern: ['tests/**/*.test.ts'], evidence: ['package.json#scripts.test'] },
    verificationScopes: [
      { acceptanceIndex: 0, scope: { kind: 'files', repoIndex: 0, cwd: '.', files: ['tests/refund.test.ts'] } },
      { acceptanceIndex: 0, scope: { kind: 'repository', repoIndex: 0, cwd: '.' },
        requiredCheck: { runner: 'vitest', source: 'package.json', argv: ['vitest', 'run'] } },
    ],
    sources: [{ type: '其他', url: '', note: 'User decision' }], prdCollection: [],
    clarifications: [{ q: 'Full check?', a: 'Required' }], targetBranch: 'feature/contracts',
  } }, planningExec);
  expect(result).toMatchObject({ ok: true });
  const rendered = String((wiki.write as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] ?? '');
  const checklist = extractChecklistJson(rendered);
  expect(checklist?.policyCandidate).toMatchObject({
    runnerConstraintKinds: ['project-recommendation', 'user-requirement'],
    verificationRequirements: [
      { targetId: 'story-1', scope: { kind: 'files', files: ['tests/refund.test.ts'] } },
      { targetId: 'story-1', scope: { kind: 'repository', constraintIndex: 1 } },
    ],
  });
  expect(checklist?.executionContract).toBeUndefined();
});

it('semantic draft uses research-derived target repositories instead of alphabetical fallback', async () => {
  const { wiki } = makeMemoryWiki();
  const base = mkdtempSync(join(tmpdir(), 'planning-multi-repo-'));
  try {
    const workspace = join(base, 'workspace');
    const firstRepo = join(workspace, 'a-repo');
    const intendedRepo = join(workspace, 'wecom-sidebar');
    const unrelated = join(base, 'unrelated');
    mkdirSync(firstRepo, { recursive: true });
    mkdirSync(intendedRepo, { recursive: true });
    mkdirSync(unrelated, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: firstRepo, stdio: 'ignore' });
    execFileSync('git', ['init', '--quiet'], { cwd: intendedRepo, stdio: 'ignore' });
    const git = (args: string[]) => execFileSync('git', args, {
      cwd: intendedRepo, stdio: 'ignore',
      env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' },
    });
    writeFileSync(join(intendedRepo, 'README.md'), 'fixture', 'utf8');
    git(['add', 'README.md']);
    git(['commit', '--quiet', '-m', 'init']);
    git(['checkout', '--quiet', '-b', 'feature/test']);

    const save = buildPlanningTools(deps({
      wiki,
      resolveWorkspaceDir: () => workspace,
      v2AdmissionMode: () => 'acceptance',
      tddPlanPreflight: async () => ({ ...successfulPreflight(), baseline: { ref: 'refs/heads/feature/test', sha: 'test-baseline' } }),
    })).find(tool => tool.name === 'planning_checklist_save')! as unknown as { execute(args: unknown, exec?: unknown): Promise<Record<string, unknown>> };
    const draft = {
      problem: 'p', solution: 's', outOfScope: 'o', acceptance: ['u'], testing: 't',
      docsOnly: true, sources: [{ type: '其他', url: '', note: 'No source' }], prdCollection: [],
      clarifications: [{ q: 'Primary repo?', a: 'wecom-sidebar' }], targetBranch: 'feature/test',
      repoPaths: [intendedRepo, firstRepo],
    };
    const result = await save.execute({ requirementName: 'Multi repo planning', draft }, planningExec);
    expect(result).toMatchObject({ ok: true, repoPath: realpathSync(intendedRepo) });
    const body = String((wiki.write as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] ?? '');
    const frozen = extractChecklistJson(body)!;
    expect(frozen.manifest.repo.localPath).toBe(realpathSync(intendedRepo));
    expect(frozen.targetRepoPaths).toEqual([realpathSync(intendedRepo), realpathSync(firstRepo)]);
    expect(body).toContain('目标仓库:');

    await expect(save.execute({ requirementName: 'Bad repo planning', draft: { ...draft, repoPaths: [unrelated] } }, planningExec))
      .rejects.toThrow(/child Git repository/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

it('saves distinct origin/master baselines from workspace-relative repository paths', async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'dual-baseline-')));
  try {
    const { wiki, pages } = makeMemoryWiki();
    const save = buildPlanningTools(deps({ wiki, resolveWorkspaceDir: () => workspace, v2AdmissionMode: () => 'acceptance',
      tddPlanPreflight: preflightTddPlan,
    })).find(tool => tool.name === 'planning_checklist_save')!;
    const repoPaths = ['repo-b', 'repo-a'];
    const targetRepos = repoPaths.map((name, index) => {
      const path = join(workspace, name);
      mkdirSync(path);
      const git = (...args: string[]) => execFileSync('git', ['-C', path, ...args], { encoding: 'utf8' }).trim();
      git('init', '-q', '-b', 'master');
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', name);
      const baselineSha = git('rev-parse', 'HEAD');
      git('update-ref', 'refs/remotes/origin/master', baselineSha);
      return { path: name, role: index ? 'additional' : 'primary', baseBranch: 'origin/master', baselineSha,
        targetBranch: 'fix-windows-repro', mergeTarget: null, executionDir: '.worktree/fix-windows-repro/' + name };
    });
    const draft = { problem: 'p', solution: 's', outOfScope: 'o', acceptance: ['u'], testing: 't', docsOnly: true,
      sources: [{ type: '其他', url: '', note: 'No source' }], prdCollection: [], clarifications: [{ q: 'Scope?', a: 'Local only' }],
      targetBranch: 'fix-windows-repro', repoPaths, targetRepos };
    for (const executionDir of ['repo-a/future', '.worktree/fix-windows-repro', '.GIT/objects']) {
      const conflict = { ...draft, targetRepos: [{ ...targetRepos[0], executionDir }, targetRepos[1]] };
      await expect((save.execute as Function)({ requirementName: 'Windows planning', draft: conflict }, planningExec))
        .rejects.toThrow(/targetRepos\[0\].executionDir/);
      expect(pages.size).toBe(0);
    }
    const result = await (save.execute as Function)({ requirementName: 'Windows planning', draft }, planningExec);
    const restored = extractChecklistJson(pages.get(result.ref)!)!;
    expect(restored.targetRepos).toMatchObject(targetRepos.map(repo => ({ ...repo,
      path: join(workspace, repo.path), executionDir: join(workspace, repo.executionDir) })));
    expect(restored.policyCandidate?.repo.baselineSha).toBe(targetRepos[0]!.baselineSha);
    expect(restored.policyCandidate?.additionalRepos?.[0]?.baselineSha).toBe(targetRepos[1]!.baselineSha);
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});

it.each(['draft', 'checklist'] as const)('persists approved workspace execution paths from %s', async entry => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'planning-execution-paths-')));
  const repo = join(workspace, 'wecom-sidebar');
  mkdirSync(repo);
  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'master']);
  writeFileSync(join(repo, 'fixture.txt'), 'baseline');
  execFileSync('git', ['-C', repo, 'add', 'fixture.txt']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'baseline']);
  const sha = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const { wiki, pages } = makeMemoryWiki();
  const save = buildPlanningTools(deps({ wiki, resolveWorkspaceDir: () => workspace, v2AdmissionMode: () => 'acceptance',
    tddPlanPreflight: async () => ({ ...successfulPreflight(), baseline: { ref: 'refs/heads/master', sha } }),
  })).find(tool => tool.name === 'planning_checklist_save')!;
  const target = { path: repo, role: 'primary', baseBranch: 'master', targetBranch: 'feature/login', baselineSha: null, mergeTarget: null };
  let sequence = 0;
  const saveWith = async (override: Record<string, unknown>, mode?: 'checkout' | 'in-repo-worktree', worktreeName?: string) => {
    const targetRepos = [{ ...target, ...override }];
    const common = { targetRepos, ...(mode ? { executionMode: mode } : {}), ...(worktreeName ? { worktreeName } : {}) };
    const input = entry === 'draft'
      ? { requirementName: `Path test ${++sequence}`, draft: { problem: 'p', solution: 's', outOfScope: 'o', acceptance: ['u'], testing: 't', docsOnly: true, sources: [{ type: '其他', url: '', note: 'No source' }], prdCollection: [], clarifications: [{ q: 'Path?', a: 'Confirmed' }], ...common } }
      : { checklist: { ...baseChecklist, manifest: { ...baseChecklist.manifest, repo: { localPath: repo, dirtyFiles: [] } }, targetRepoPaths: [repo], tddPlan: { version: 1, mode: 'tdd', docsOnly: true }, ...common } };
    const result = await (save.execute as Function)(input, planningExec) as { ref: string };
    return extractChecklistJson(pages.get(result.ref)!)!;
  };
  if (entry === 'draft') {
    for (const path of ['C:repo', '\\repo', 'repo\0name']) {
      await expect(saveWith({ executionDir: path })).rejects.toThrow(/executionDir/);
    }
    const sibling = join(workspace, 'other');
    execFileSync('git', ['clone', '--quiet', '--local', repo, sibling]);
    await expect(saveWith({ executionDir: sibling })).rejects.toThrow(/executionDir/);
    const recovered = await saveWith({ path: 'wecom-sidebar', executionDir: '.worktree/retry' });
    expect(recovered.targetRepos?.[0]).toMatchObject({ path: repo, executionDir: join(workspace, '.worktree/retry') });
  }
  const relative = await saveWith({ executionDir: '.worktree/dev_123/wecom-sidebar' });
  expect(relative.targetRepos?.[0]?.executionDir).toBe(join(workspace, '.worktree/dev_123/wecom-sidebar'));
  expect(relative.policyCandidate?.repo.executionDir).toBe(join(workspace, '.worktree/dev_123/wecom-sidebar'));
  const absolute = await saveWith({ executionDir: join(workspace, '.worktree/wecom-sidebar-xyz') });
  expect(absolute.policyCandidate?.repo.executionDir).toBe(join(workspace, '.worktree/wecom-sidebar-xyz'));
  const automatic = await saveWith({});
  expect(automatic.policyCandidate?.repo.executionDir).toBe(join(workspace, '.worktree/wecom-sidebar/feature-login'));
  expect(automatic.executionMode).toBeUndefined();
  const checkout = await saveWith({}, 'checkout');
  expect(checkout.policyCandidate?.repo.executionDir).toBeUndefined();
  const inRepo = await saveWith({}, 'in-repo-worktree', 'isolated');
  expect(inRepo.policyCandidate?.repo.executionDir).toBeUndefined();
  await expect(saveWith({ executionDir: '../outside' })).rejects.toThrow(/executionDir.*workspace/i);
  await expect(saveWith({ executionDir: join(workspace, '.worktree/custom') }, 'checkout')).rejects.toThrow(/executionDir.*checkout/i);
});

it.each(['local', 'remote-fallback'] as const)('updates an exact local checklist ref in %s mode without weakening boundaries', async mode => {
  const local = new LocalWikiClient(mkdtempSync(join(tmpdir(), 'planning-local-restore-')));
  const remote = {
    read: async () => { throw new WikiError('kb-unreachable', 503, 'remote down'); },
    write: async () => { throw new WikiError('kb-unreachable', 503, 'remote down'); },
  } as unknown as WikiVaultClient;
  const save = buildPlanningTools(deps({
    wiki: mode === 'local' ? local as unknown as WikiVaultClient : remote,
    ...(mode === 'local' ? { kbMode: 'local' as const } : { localWiki: local as unknown as WikiVaultClient }),
    v2AdmissionMode: () => 'acceptance', tddPlanPreflight: async () => successfulPreflight(),
  })).find(tool => tool.name === 'planning_checklist_save')!;
  const draft = {
    problem: 'p', solution: 's', outOfScope: 'o', acceptance: ['u'], testing: 't',
    docsOnly: true, sources: [{ type: '其他', url: '', note: 'No source' }], prdCollection: [],
    clarifications: [{ q: 'Purpose?', a: 'Original decision' }], targetBranch: 'feature/contracts',
  };
  const first = await (save.execute as Function)({ requirementName: 'Local draft', draft }, planningExec) as { ref: string; kbBackend: string };
  expect(first).toMatchObject({ ref: 'wiki/queries/checklists/repo/Local draft.md', kbBackend: 'local' });
  const edited = { ...draft, solution: 'Updated solution' };
  await expect((save.execute as Function)({ requirementName: 'Local draft', draft: edited }, planningExec)).rejects.toThrow('[draft-write-conflict]');
  for (const restoreRef of ['wiki/queries/checklists/other-repo/Local draft.md', 'wiki/queries/checklists/repo/../other-repo/Local draft.md']) {
    await expect((save.execute as Function)({ requirementName: 'Local draft', draft: edited, restoreRef }, planningExec))
      .rejects.toThrow('[draft-ref-invalid]');
  }
  const result = await (save.execute as Function)({ requirementName: 'Local draft', draft: edited, restoreRef: first.ref }, planningExec);
  expect(result).toMatchObject({ ok: true, ref: first.ref, kbBackend: 'local' });
  expect((await local.read(first.ref)).rawMd).toContain('Updated solution');
});

it('falls back to local KB when remote KB write is unavailable', async () => {
  const { wiki } = makeMemoryWiki();
  const remote = wiki as unknown as WikiVaultClient;
  remote.write = vi.fn(async () => { throw new WikiError('kb-unreachable', 503, 'remote down'); }) as never;
  remote.read = vi.fn(async () => { throw new WikiError('kb-unreachable', 503, 'remote down'); }) as never;
  const localPages = new Map<string, string>();
  const localWiki = {
    write: vi.fn(async (path: string, body: string) => { localPages.set(path, body); return { path }; }),
    read: vi.fn(async (path: string) => ({ path, rawMd: localPages.get(path)! })),
  } as unknown as WikiVaultClient;
  const save = buildPlanningTools(deps({
    wiki: remote, localWiki, v2AdmissionMode: () => 'acceptance', tddPlanPreflight: async () => successfulPreflight(),
  })).find(tool => tool.name === 'planning_checklist_save')!;
  const result = await (save.execute as Function)({
    checklist: { ...baseChecklist, requirementName: 'Fallback', targetBranch: 'feature/contracts',
      tddPlan: { version: 1, mode: 'tdd', docsOnly: true } },
  }, planningExec) as Record<string, unknown>;
  expect(result).toMatchObject({ ok: true, source: 'kb', kbBackend: 'local', remotePending: true });
  expect(String(result.ref)).toContain('wiki/queries/checklists/');
  expect(localPages.has(String(result.ref))).toBe(true);
});

it('saves an explicit policy proposal without an approval service or approval store', async () => {
  const { wiki, pages } = makeMemoryWiki();
  const ask = vi.fn(async () => { throw new Error('approval must happen only at start'); });
  const checklist: PlanningChecklist = { ...baseChecklist, requirementName: 'Explicit proposal', targetBranch: 'feature/contracts', tddPlan: { version: 1, mode: 'tdd', docsOnly: true } };
  const policyCandidate = buildPlanningPolicyCandidate(checklist, null);
  const save = buildPlanningTools(deps({ wiki, userQuestions: { ask }, v2AdmissionMode: () => 'acceptance', tddPlanPreflight: async () => successfulPreflight() }))
    .find(tool => tool.name === 'planning_checklist_save')!;
  const result = await (save.execute as Function)({ checklist, policyCandidate }, planningExec) as Record<string, unknown>;
  expect(result).toMatchObject({ ok: true, status: 'draft', source: 'kb' });
  const restored = extractChecklistJson(pages.get(String(result.ref))!);
  expect(restored?.policyCandidate).toEqual(policyCandidate);
  expect(restored?.executionContract).toBeUndefined();
  expect(ask).not.toHaveBeenCalled();
});

it('reconciles a draft write with a lost response at the same content-addressed KB page', async () => {
  const { wiki, pages } = makeMemoryWiki();
  const write = vi.mocked(wiki.write);
  write.mockImplementationOnce(async (path, body) => { pages.set(path, body); throw new Error('response lost'); });
  const save = buildPlanningTools(deps({ wiki })).find(tool => tool.name === 'planning_checklist_save')!;
  const first = await (save.execute as Function)({ checklist: baseChecklist }) as { ref: string; source: string };
  const ref = [...pages.keys()][0]!;
  expect(first).toMatchObject({ ref, source: 'kb' });
  const result = await (save.execute as Function)({ checklist: baseChecklist }) as { ref: string };
  expect(result.ref).toBe(ref);
  expect(pages.size).toBe(1);
  expect(write).toHaveBeenCalledTimes(1);
  pages.set(ref, 'independent edit');
  await expect((save.execute as Function)({ checklist: baseChecklist })).rejects.toThrow(/draft-write-conflict/);
  expect(pages.get(ref)).toBe('independent edit');
  expect(write).toHaveBeenCalledTimes(1);
});

it('retains a temporary draft when the real KB read interface is unreachable', async () => {
  const temporary = mkdtempSync(join(tmpdir(), 'planning-draft-fallback-'));
  const read = vi.fn(async () => { throw new WikiError('kb-unreachable'); });
  const write = vi.fn(async () => { throw new Error('must not write an unreadable destination'); });
  try {
    const save = buildPlanningTools(deps({ wiki: { read, write } as unknown as WikiVaultClient, tempDir: () => temporary }))
      .find(tool => tool.name === 'planning_checklist_save')!;
    const result = await (save.execute as Function)({ checklist: baseChecklist }) as Record<string, unknown>;
    expect(result).toMatchObject({ ok: true, status: 'draft', source: 'temp', kbWriteFailed: true, attempts: 2 });
    expect(extractChecklistJson(readFileSync(String(result.ref), 'utf8'))?.status).toBe('draft');
    expect(write).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(2);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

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
  it('planning tool surface retains checklist and human-only recall but removes legacy dispatchers', () => {
    const names = buildPlanningTools(deps()).map(tool => tool.name);
    expect(names).toContain('planning_checklist_save');
    expect(names).toContain('planning_memory_recall');
    expect(names).not.toContain('planning_prefetch');
    expect(names).not.toContain('planning_prd_collect');
  });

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

  it.each(['solution', 'testing', 'out_of_scope'] as const)('requires an exact restore ref to change unapproved checklist %s', async field => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    const first = await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    const before = h.pageBodies.get(String(first.ref));
    const writes = h.wikiWrite.mock.calls.length;
    const edited = { checklist: { ...checklist, spec: { ...checklist.spec, [field]: 'Changed before confirmation' } }, policyCandidate: h.policyCandidate };
    await expect(h.makeSave().execute(edited, h.exec)).rejects.toThrow('[draft-write-conflict]');
    expect(h.pageBodies.get(String(first.ref))).toBe(before);
    expect(h.wikiWrite).toHaveBeenCalledTimes(writes);
    const retried = await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    expect(retried.ref).toBe(first.ref);
    const changed = await h.makeSave().execute({ ...edited, restoreRef: String(first.ref) }, h.exec);
    expect(changed).toMatchObject({ status: 'draft', ref: first.ref });
    expect(extractChecklistJson(h.pageBodies.get(String(first.ref))!)?.spec[field]).toBe('Changed before confirmation');
    expect(h.wikiWrite).toHaveBeenCalledTimes(writes + 1);
    expect(h.ask).not.toHaveBeenCalled();
  });

  it('reconciles a successful external write with a lost response at its original destination', async () => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    h.wikiWrite.mockImplementationOnce(async (path, body) => { h.pageBodies.set(path, body); throw new Error('response lost after successful write'); });
    const first = await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    expect(first.source).toBe('kb');
    const before = [...h.pageBodies.entries()];
    const retried = await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    expect(h.pageBodies.size).toBe(1);
    expect([...h.pageBodies.entries()]).toEqual(before);
    expect(retried.ref).toBe(before[0]![0]);
    expect((await h.pending())?.savedRef).toBeNull();
    expect(h.wikiWrite).toHaveBeenCalledTimes(1);
    expect(h.ask).not.toHaveBeenCalled();
  });

  it('retries a transient KB outage and writes only after the destination is readable', async () => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    h.wikiRead.mockRejectedValueOnce(new WikiError('kb-unreachable', undefined, 'read response lost'));
    await expect(h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec)).resolves.toMatchObject({ status: 'draft', source: 'kb' });
    const intent = { targetRef: h.wikiRead.mock.calls.at(-1)![0] };
    expect(intent.targetRef).toBeDefined();
    expect((await h.pending())?.savedRef).toBeNull();
    expect(h.wikiWrite).toHaveBeenCalledTimes(1);
    const resumed = await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    expect(resumed.ref).toBe(intent.targetRef);
    expect(h.wikiWrite).toHaveBeenCalledTimes(1);
    expect(h.ask).not.toHaveBeenCalled();
  });

  it('preserves conflicting remote content and resumes the original snapshot after correction', async () => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    h.wikiWrite.mockImplementationOnce(async (path, body) => { h.pageBodies.set(path, body); throw new Error('response lost'); });
    expect((await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec)).source).toBe('kb');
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

  it('saves drafts without approval or consumption transitions in the planning journal', async () => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    const first = await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    const repeated = await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    expect(repeated.ref).toBe(first.ref);
    expect(repeated.status).toBe('draft');
    expect((await h.pending())?.approval).toBeNull();
    expect(new PlanningScanJournal(h.journalDir).readAllSync().map(event => event.kind)).toEqual(['planning/scan-recorded']);
    expect(h.wikiWrite).toHaveBeenCalledTimes(1);
    expect(h.ask).not.toHaveBeenCalled();
  });

  it('reconciles a successful write after a transient readback failure without writing twice', async () => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    h.wikiRead.mockRejectedValueOnce(new WikiError('kb-rejected', 404)).mockRejectedValueOnce(new WikiError('kb-unreachable'));
    await expect(h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec)).resolves.toMatchObject({ status: 'draft' });
    expect((await h.pending())?.savedRef).toBeNull();
    expect(h.saved).toHaveLength(1);
    const resumed = await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    expect(resumed.ref).toBe([...h.pageBodies.keys()][0]);
    expect(h.pageBodies.size).toBe(1);
    expect(h.wikiWrite).toHaveBeenCalledTimes(1);
    expect(h.ask).not.toHaveBeenCalled();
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
    expect((await h.pending())?.savedRef).toBeNull();
    expect(h.ask).not.toHaveBeenCalled();
  });

  it.each(['local', 'remote', 'temp'] as const)('retains the exact pending write identity across %s save and restart', async mode => {
    const h = pendingRunnerScanHarness();
    const tempDir = join(h.root, 'checklists');
    const localRoot = join(h.root, 'actual-local-kb');
    const over = { kbMode: mode === 'local' ? 'local' as const : 'remote' as const, tempDir: () => tempDir,
      ...(mode === 'local' ? { wiki: new LocalWikiClient(localRoot) as unknown as WikiVaultClient } : mode === 'temp' ? { wiki: { write: async () => { throw new WikiError('kb-unreachable'); } } as unknown as WikiVaultClient } : {}) };
    await expect(h.makeSave(over).execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    const restoreRef = mode === 'temp' ? join(tempDir, 'restored-checklist.md') : undefined;
    const args = { checklist, policyCandidate: h.policyCandidate, ...(restoreRef ? { restoreRef } : {}) };
    const first = await h.makeSave(over).execute(args, h.exec);
    const content = mode === 'remote' ? h.pageBodies.get(String(first.ref)) : readFileSync(mode === 'local' ? join(localRoot, String(first.ref)) : String(first.ref), 'utf8');
    const resumed = await h.makeSave(over).execute(args, h.exec);
    expect(resumed.ref).toBe(first.ref);
    expect(resumed.source).toBe(mode === 'temp' ? 'temp' : 'kb');
    expect((await h.pending())?.savedRef).toBeNull();
    expect(mode === 'remote' ? h.pageBodies.get(String(first.ref)) : readFileSync(mode === 'local' ? join(localRoot, String(first.ref)) : String(first.ref), 'utf8')).toBe(content);
    expect(h.wikiWrite).toHaveBeenCalledTimes(mode === 'remote' ? 1 : 0);
    expect(h.ask).not.toHaveBeenCalled();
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
    expect((await h.pending())?.savedRef).toBeNull();
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.wikiWrite).not.toHaveBeenCalled();
  });

  it('retains a temporary draft while the local root is unavailable and saves to KB after correction', async () => {
    const h = pendingRunnerScanHarness();
    const localRoot = join(h.root, 'actual-local-kb');
    writeFileSync(localRoot, 'A file blocks the configured KB directory');
    const local = new LocalWikiClient(localRoot);
    const over = { kbMode: 'local' as const, wiki: local as unknown as WikiVaultClient };
    await expect(h.makeSave(over).execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    await expect(h.makeSave(over).execute({ checklist, policyCandidate: h.policyCandidate }, h.exec)).resolves.toMatchObject({ status: 'draft', source: 'temp', kbWriteFailed: true });
    const pending = (await h.pending())!;
    expect(pending.savedRef).toBeNull();
    expect(pending.approval).toBeNull();
    expect(readFileSync(localRoot, 'utf8')).toBe('A file blocks the configured KB directory');
    unlinkSync(localRoot);
    const resumed = await h.makeSave(over).execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    expect(resumed.source).toBe('kb');
    expect((await local.read(String(resumed.ref))).rawMd).toContain('未确认草稿');
    expect((await h.pending())?.savedRef).toBeNull();
    expect(h.ask).not.toHaveBeenCalled();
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
    expect((await h.pending())?.savedRef).toBeNull();
    await local.write(target, original);
    const resumed = await h.makeSave(over).execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    expect(resumed.ref).toBe(target);
    expect((await local.read(target)).rawMd).toBe(original);
    expect(h.ask).not.toHaveBeenCalled();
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
    expect((await h.pending())?.savedRef).toBeNull();
    expect(h.ask).not.toHaveBeenCalled();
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
    planningBySession.set('sdk-main-session', { workspaceDir: TEST_REPO, sessionId: 'session_main', checklist: null, checklistRef: null, checklistSource: null, requirementName: null });
    try {
      registerMainSessionTools(context, { mode: 'remote', getEffective: () => config } as never, { contractArtifactStore: h.store });
      const agent = { session: { header: { id: 'sdk-main-session', agentPreset: 'swarm', origin: 'user', delegationDepth: 0 } } };
      await expect(registered.get('planning_checklist_save')!.execute({ checklist: h.checklist }, { agent, signal: h.exec.signal })).rejects.toThrow(/tdd-scan|tdd-runner/);
      const scope = { sessionId: 'sdk-main-session', repoDir: TEST_REPO, targetBranch: 'feature/contracts', baselineSha: null };
      expect(await service.readPendingRunnerScan(scope, scope.sessionId)).not.toBeNull();
      expect(await service.readPendingRunnerScan({ ...scope, sessionId: 'unrelated-session' }, 'unrelated-session')).toBeNull();
      expect(h.wikiWrite).not.toHaveBeenCalled();
    } finally { planningBySession.delete('sdk-main-session'); }
  });

  it('restores a retained observation and the same draft after service recreation without approval', async () => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    const first = await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    const restored = await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    expect(restored.ref).toBe(first.ref);
    expect(restored.status).toBe('draft');
    expect((await h.pending())?.approval).toBeNull();
    expect(h.ask).not.toHaveBeenCalled();
    expect(new PlanningScanJournal(h.journalDir).readAllSync().map(event => event.kind)).toEqual(['planning/scan-recorded']);
  });

  it('retains an unapproved observation when draft IO fails and retries without asking', async () => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    h.wikiWrite.mockRejectedValueOnce(new Error('storage write unavailable'));
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    await expect(h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec)).rejects.toThrow('storage write unavailable');
    const interrupted = await h.pending();
    expect(interrupted?.approval).toBeNull();
    expect(interrupted?.savedRef).toBeNull();
    expect(h.saved).toHaveLength(0);
    await h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec);
    expect((await h.pending())?.savedRef).toBeNull();
    expect(h.saved).toHaveLength(1);
    expect(h.ask).not.toHaveBeenCalled();
  });

  it.each(['declined', 'question-error', 'cancelled'] as const)('does not use an unavailable or declining approval answerer while saving a draft: %s', async failure => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    if (failure === 'declined') h.ask.mockResolvedValueOnce({ answers: [{ id: 'planning-policy-approval', selected: ['取消并保持阻塞'] }] });
    else if (failure === 'question-error') h.ask.mockRejectedValueOnce(new Error('question service failed'));
    else h.exec.signal = AbortSignal.abort();
    const checklist = { ...h.checklist, tddPlan: baseChecklist.tddPlan };
    if (failure === 'cancelled') {
      await expect(h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec)).rejects.toThrow();
      expect(h.wikiWrite).not.toHaveBeenCalled();
      expect(h.saved).toHaveLength(0);
    } else {
      await expect(h.makeSave().execute({ checklist, policyCandidate: h.policyCandidate }, h.exec)).resolves.toMatchObject({ status: 'draft' });
      expect(h.wikiWrite).toHaveBeenCalledTimes(1);
    }
    expect(await h.pending()).toMatchObject({ approval: null, savedRef: null });
    expect(h.ask).not.toHaveBeenCalled();
  });

  it('rejects a child executing an inherited planning entry before it can use the pending observation', async () => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    const exec = { ...h.exec, agent: { session: { id: 'planning-root', header: { origin: 'subagent', delegationDepth: 1 } } } };
    await expect(h.makeSave().execute({ checklist: { ...h.checklist, tddPlan: baseChecklist.tddPlan }, policyCandidate: h.policyCandidate }, exec)).rejects.toThrow(/pending-context/);
    expect(h.ask).not.toHaveBeenCalled();
  });

  it('does not wait for a non-answering approval service while saving a draft', async () => {
    const h = pendingRunnerScanHarness();
    await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
    h.ask.mockImplementationOnce(() => new Promise(() => {}));
    const result = await h.makeSave().execute({ checklist: { ...h.checklist, tddPlan: baseChecklist.tddPlan }, policyCandidate: h.policyCandidate }, h.exec);
    expect(result.status).toBe('draft');
    expect(h.ask).not.toHaveBeenCalled();
    expect(await h.pending()).toMatchObject({ approval: null, savedRef: null });
  });

  it('does not save a draft when cancellation arrives during its repository preflight', async () => {
    const h = pendingRunnerScanHarness();
    const caller = new AbortController();
    h.exec.signal = caller.signal;
    try {
      await expect(h.makeSave().execute({ checklist: h.checklist }, h.exec)).rejects.toThrow(/scan-incomplete/);
      h.wikiWrite.mockClear();
      const recheck = vi.fn().mockImplementationOnce(async () => {
          caller.abort(new Error('cancelled during post-approval recheck'));
          return successfulPreflight();
        });
      await expect(h.makeSave({ tddPlanPreflight: recheck }).execute({
        checklist: { ...h.checklist, tddPlan: baseChecklist.tddPlan }, policyCandidate: h.policyCandidate,
      }, h.exec)).rejects.toThrow(/cancel|aborted/i);
      expect(recheck).toHaveBeenCalledTimes(1);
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
    expect(result.executionContract).toBeUndefined();
    expect(saved.policyCandidate).toEqual(h.policyCandidate);
    expect(result.runnerScanArtifact).toMatchObject({ ref, record: { scan: h.scan } });
    expect(await h.store.readJson(ref)).toMatchObject({ scan: h.scan });
    expect(h.ask).not.toHaveBeenCalled();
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
      answers: [{ id: 'planning-policy-approval', selected: ['确认清单并开工'] }],
    }));
    const saved: Array<{ checklist: PlanningChecklist; ref: string; source: 'kb' | 'temp' }> = [];
    const pageBodies = new Map<string, string>();
    const branchRepo = realpathSync(mkdtempSync(join(tmpdir(), 'planning-branch-repo-')));
    execFileSync('git', ['init', '-b', 'feature/contracts', branchRepo], { stdio: 'ignore' });
    execFileSync('git', ['-C', branchRepo, '-c', 'user.email=test@test', '-c', 'user.name=test', 'commit', '--allow-empty', '-m', 'init'], { stdio: 'ignore' });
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
      tddPlanPreflight, ownerSessionId: 'session_main', resolveWorkspaceDir: () => branchRepo,
      onChecklistSaved(value) { saved.push(value); },
    })).find(tool => tool.name === 'planning_checklist_save')! as unknown as {
      execute(args: unknown, exec?: { agent: unknown; signal: AbortSignal }): Promise<Record<string, unknown>>;
    };
    const exec = { agent, signal: new AbortController().signal };
    const unavailablePlan = { version: 1, mode: 'unavailable', unavailable: { reason: 'No safe runner selected', evidence: ['README.md'] } };
    let message = '';
    try {
      await save.execute({ checklist: { ...baseChecklist, targetBranch: 'feature/contracts', manifest: { ...baseChecklist.manifest, repo: { ...baseChecklist.manifest.repo, localPath: branchRepo } }, tddPlan: unavailablePlan } }, exec);
    } catch (error) { message = String(error); }
    const refText = /runnerScanRef=(\{[^{}]+\})/.exec(message)?.[1];
    expect(refText).toBeDefined();
    const runnerScanRef = JSON.parse(refText!) as { path: string; sha256: string; mediaType: string; complete: boolean };
    const policyCandidate = {
      repo: { repoDir: branchRepo, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
      targets: [{ id: 'story-1', text: 'u', mandatory: true }],
      runnerConstraints: ['runner=vitest; source=package.json#scripts.test; command=["npx","vitest","run","{testFile}"]'],
      dependencyGrants: [], environmentEffects: [],
      verificationRequirements: [{ targetId: 'story-1', layer: 'unit', method: 'automated', gapId: null }],
      exactFiles: [], gaps: [], featurePushRequired: false,
    };

    const result = await save.execute({
      checklist: { ...baseChecklist, requirementName: 'Scan-bound planning', targetBranch: 'feature/contracts', manifest: { ...baseChecklist.manifest, repo: { ...baseChecklist.manifest.repo, localPath: branchRepo } } }, policyCandidate, runnerScanRef,
    }, exec);
    const frozen = saved.at(-1)!.checklist;
    expect(frozen.runnerScanRef).toEqual(runnerScanRef);
    expect(ask).not.toHaveBeenCalled();
    const started = await requestPlanningStart({ checklist: frozen, checklistRef: String(result.ref), sessionId: 'planning-root',
      policyCandidate: policyCandidate as PolicyBody, store: store as never, userQuestions: { ask }, execution: exec,
      impact: { tddPlan: frozen.tddPlan, tddPreflight: ok, runnerScanArtifact: null, capabilities: frozen.capabilities,
        capabilityActions: [], targetBranch: frozen.targetBranch } });
    if (!started.ok) throw new Error(started.reason);
    const approved = { ...started.checklist, startApprovalRef: started.startRef };
    pageBodies.set(String(result.ref), formatChecklistBody(approved));
    expect(approved.executionContract).toMatchObject({ policy: { sourceRefs: expect.arrayContaining([
      `runnerScan:${runnerScanRef.sha256}`, 'package.json#scripts.test', 'scripts/check-ask.mjs',
    ]) } });
    const detailText = ask.mock.calls[0]![0].questions[0]!.detail ?? '';
    expect(detailText).toContain('自动化测试工具检查：扫描不完整');
    expect(detailText).toContain(runnerScanRef.sha256);
    expect(detailText).toContain('package\\.json');
    expect(detailText).toContain('node scripts\\/check\\-ask\\.mjs');
    expect(detailText).not.toContain('runnerScanArtifact');
    expect(detailText).not.toContain('```json');
    const approvalRef = JSON.parse((approved.executionContract as { approvalRef: string }).approvalRef) as { path: string };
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

  it('retains an explicit policy proposal and its runner classification without issuing approval', async () => {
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
      runnerConstraints: ['runner=vitest; source=package.json#scripts.test; command=["npx","vitest","run","{testFile}"]'],
      runnerConstraintKinds: ['project-recommendation'], dependencyGrants: [], environmentEffects: [],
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

    expect(ask).not.toHaveBeenCalled();
    expect(approvalRequest).toBeUndefined();
    expect(objects.size).toBe(0);
    expect(result).toMatchObject({ ok: true, status: 'draft' });
    expect(result.executionContract).toBeUndefined();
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

  it('captures omitted dirty paths per approved repo and preserves explicit baselines', async () => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'planning-multirepo-')));
    const repoA = join(workspace, 'repo-a');
    const repoB = join(workspace, 'repo-b');
    for (const dir of [repoA, repoB]) {
      mkdirSync(dir, { recursive: true });
      execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'master']);
      execFileSync('git', ['-C', dir, 'config', 'user.name', 'fixture']);
      execFileSync('git', ['-C', dir, 'config', 'user.email', 'fixture@example.invalid']);
      writeFileSync(join(dir, 'file.txt'), 'baseline\n');
      execFileSync('git', ['-C', dir, 'add', 'file.txt']);
      execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'baseline']);
    }
    const shaA = execFileSync('git', ['-C', repoA, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const shaB = execFileSync('git', ['-C', repoB, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const tddPlanPreflight = vi.fn(async (repoDir: string) => ({
      ...successfulPreflight(), baseline: { ref: 'refs/heads/master', sha: repoDir === repoA ? shaA : shaB },
    }));
    const { wiki, pages } = makeMemoryWiki();
    const d = deps({ wiki, tddPlanPreflight, resolveWorkspaceDir: () => workspace });
    const save = buildPlanningTools(d).find(x => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const checklist = {
      ...baseChecklist,
      manifest: { ...baseChecklist.manifest, repo: { ...baseChecklist.manifest.repo, localPath: repoA } },
      targetBranch: 'feature/a',
      targetRepos: [
        { path: repoA, role: 'primary', baselineSha: null, runner: { runner: 'vitest', source: 'package.json#scripts.test', command: ['npx', 'vitest', 'run', '{testFile}'] }, dirtyFiles: [], baseBranch: 'master', targetBranch: 'feature/a', mergeTarget: null },
        { path: repoB, role: 'additional', baselineSha: null, runner: { runner: 'vitest', source: 'package.json#scripts.test', command: ['npx', 'vitest', 'run', '{testFile}'] }, dirtyFiles: [], baseBranch: 'master', targetBranch: 'feature/b', mergeTarget: null },
      ],
      targetRepoPaths: [repoA, repoB],
    };

    writeFileSync(join(repoB, 'local note.txt'), 'untracked');
    writeFileSync(join(repoB, 'file.txt'), 'edited');
    const targets = checklist.targetRepos.map(({ dirtyFiles, ...target }) => target);
    const saved = await save.execute({ checklist: { ...checklist, targetRepos: targets } });
    const frozen = extractChecklistJson(pages.get(String(saved.ref))!)!;
    expect(frozen.targetRepos?.map(r => r.dirtyFiles)).toEqual([[], ['file.txt', 'local note.txt']]);
    const explicit = await save.execute({ checklist });
    expect(extractChecklistJson(pages.get(String(explicit.ref))!)!.targetRepos?.[1]?.dirtyFiles).toEqual([]);
  });

  it('runs preflight for every approved repository and exposes only non-persistent perRepo facts', async () => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'planning-multirepo-')));
    const repoA = join(workspace, 'repo-a');
    const repoB = join(workspace, 'repo-b');
    for (const dir of [repoA, repoB]) {
      mkdirSync(dir, { recursive: true });
      execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'master']);
      execFileSync('git', ['-C', dir, 'config', 'user.name', 'fixture']);
      execFileSync('git', ['-C', dir, 'config', 'user.email', 'fixture@example.invalid']);
      writeFileSync(join(dir, 'file.txt'), 'baseline\n');
      execFileSync('git', ['-C', dir, 'add', 'file.txt']);
      execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'baseline']);
    }
    const shaA = execFileSync('git', ['-C', repoA, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const shaB = execFileSync('git', ['-C', repoB, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const tddPlanPreflight = vi.fn(async (repoDir: string) => ({
      ...successfulPreflight(), baseline: { ref: 'refs/heads/master', sha: repoDir === repoA ? shaA : shaB },
    }));
    const d = deps({ tddPlanPreflight, resolveWorkspaceDir: () => workspace });
    const save = buildPlanningTools(d).find(x => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<Record<string, unknown>> };
    const checklist = {
      ...baseChecklist,
      manifest: { ...baseChecklist.manifest, repo: { ...baseChecklist.manifest.repo, localPath: repoA } },
      targetBranch: 'feature/a',
      targetRepos: [
        { path: repoA, role: 'primary', baselineSha: null, runner: { runner: 'vitest', source: 'package.json#scripts.test', command: ['npx', 'vitest', 'run', '{testFile}'] }, dirtyFiles: [], baseBranch: 'master', targetBranch: 'feature/a', mergeTarget: null },
        { path: repoB, role: 'additional', baselineSha: null, runner: { runner: 'vitest', source: 'package.json#scripts.test', command: ['npx', 'vitest', 'run', '{testFile}'] }, dirtyFiles: [], baseBranch: 'master', targetBranch: 'feature/b', mergeTarget: null },
      ],
      targetRepoPaths: [repoA, repoB],
    };
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'unrelated-repo-')));
    const foreign = { ...checklist, targetRepos: [checklist.targetRepos[0], { ...checklist.targetRepos[1], path: outside }], targetRepoPaths: [repoA, outside] };
    await expect(save.execute({ checklist: foreign })).rejects.toThrow(/workspace-mismatch/);
    expect(tddPlanPreflight).not.toHaveBeenCalled();
    const result = await save.execute({ checklist });
    expect(tddPlanPreflight.mock.calls.map(call => call[0])).toEqual([repoA, repoB]);
    expect(result.perRepo).toMatchObject([
      { repoDir: repoA, baseBranch: 'master', targetBranch: 'feature/a', baselineSha: shaA },
      { repoDir: repoB, baseBranch: 'master', targetBranch: 'feature/b', baselineSha: shaB },
    ]);
  });

  it('describes V2 admission without claiming it is universally blocked', () => {
    const tool = buildPlanningTools(deps()).find(x => x.name === 'planning_checklist_save')!;
    expect(tool.description).not.toContain('until T16');
    expect(tool.description).toContain('acceptance');
    expect(tool.description).toContain('readiness');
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

  it('does not save a final checklist with an explicitly blocked PRD', async () => {
    const d = deps();
    const tool = buildPlanningTools(d).find(x => x.name === 'planning_checklist_save')!;
    const checklist = { ...baseChecklist, prdCollection: [{ url: 'https://example.invalid/prd', status: 'blocked', summary: 'Section unavailable', blockedReason: 'login' }] };
    await expect(tool.execute!({ checklist }, planningExec as never)).rejects.toThrow(/prdCollection\[0\].*(blocked|未解决)/i);
    expect(d.wiki.write).not.toHaveBeenCalled();
  });

  it('stores collected PRD coverage and summary in the checklist KB page', async () => {
    const d = deps();
    const tool = buildPlanningTools(d).find(x => x.name === 'planning_checklist_save')!;
    const checklist = { ...baseChecklist, prdCollection: [{ url: 'https://example.invalid/prd', status: 'collected', summary: 'Coverage: sections 2-3; key requirement: export CSV; missing details were reread.' }] };
    await tool.execute!({ checklist }, planningExec as never);
    expect(d.wiki.write).toHaveBeenCalledTimes(1);
    const content = vi.mocked(d.wiki.write).mock.calls[0]![1];
    expect(content).toContain('https://example.invalid/prd');
    expect(content).toContain('Coverage: sections 2-3; key requirement: export CSV');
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
  it('planning_checklist_save verifies submitted source text before writing KB', async () => {
    const repo = mkdtempSync(join(TEST_REPO_BASE, 'evidence-save-'));
    try {
      mkdirSync(join(repo, 'src/hooks'), { recursive: true });
      writeFileSync(join(repo, 'src/hooks/useFetch.js'), 'const ready = true;\ncontroller.value?.abort();\n');
      const evidence = { path: 'src/hooks/useFetch.js', lines: '2', excerpt: 'controller.value?.abort();' };
      const checklist = {
        ...baseChecklist,
        manifest: { ...baseChecklist.manifest, repo: { localPath: repo, dirtyFiles: [] }, files: [
          { path: evidence.path, expected: 'exists' },
        ], findings: [
          { question: 'abort behavior', conclusion: 'reuse abort', evidence: [evidence] },
        ] },
        clarifications: [{ q: '如何避免重复请求?', a: '复用 useFetch 的 abort 语义', evidence: [
          { path: evidence.path, lines: evidence.lines },
        ] }],
      };
      const write = vi.fn(async (path: string) => ({ path }));
      const tool = buildPlanningTools(deps({
        resolveWorkspaceDir: () => repo,
        wiki: { write } as unknown as WikiVaultClient,
        tddPlanPreflight: async () => successfulPreflight(),
      })).find(item => item.name === 'planning_checklist_save')! as unknown as {
        execute(args: unknown): Promise<unknown>;
      };
      await expect(tool.execute({ checklist })).resolves.toMatchObject({ ok: true, source: 'kb' });
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
  it('planning_checklist_save rejects a wrong source excerpt before writing KB', async () => {
    const repo = mkdtempSync(join(TEST_REPO_BASE, 'evidence-save-wrong-'));
    const write = vi.fn(async (path: string) => ({ path }));
    try {
      mkdirSync(join(repo, 'src/hooks'), { recursive: true });
      writeFileSync(join(repo, 'src/hooks/useFetch.js'), 'const ready = true;\ncontroller.value?.abort();\n');
      const path = 'src/hooks/useFetch.js';
      const checklist = {
        ...baseChecklist,
        manifest: { ...baseChecklist.manifest, repo: { localPath: repo, dirtyFiles: [] }, files: [
          { path, expected: 'exists' as const },
        ], findings: [{ question: 'abort behavior', conclusion: 'reuse abort', evidence: [
          { path, lines: '2', excerpt: 'controller.abort();' },
        ] }] },
        clarifications: [{ q: '如何避免重复请求?', a: '复用 useFetch 的 abort 语义', evidence: [
          { path, lines: '2' },
        ] }],
      };
      const save = buildPlanningTools(deps({
        resolveWorkspaceDir: () => repo,
        wiki: { write } as unknown as WikiVaultClient,
        tddPlanPreflight: async () => successfulPreflight(),
      })).find(item => item.name === 'planning_checklist_save')! as unknown as {
        execute(args: unknown): Promise<unknown>;
      };
      await expect(save.execute({ checklist })).rejects.toThrow(/\[planning-evidence-unverified\]/);
      expect(write).not.toHaveBeenCalled();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
  it.each(['excerpt-mismatch', 'stale-hash', 'absent-existing'] as const)(
    'planning_checklist_save rejects unreferenced verification issue %s before any KB write',
    async (kind) => {
      const repo = mkdtempSync(join(TEST_REPO_BASE, 'evidence-unreferenced-'));
      const write = vi.fn(async (path: string) => ({ path }));
      try {
        mkdirSync(join(repo, 'src'), { recursive: true });
        writeFileSync(join(repo, 'src/example.ts'), 'export const ready = true;\n');
        const path = 'src/example.ts';
        const files = kind === 'stale-hash'
          ? [{ path, expected: 'content-hash' as const, note: 'sha256:' + '0'.repeat(64) }]
          : [{ path, expected: kind === 'absent-existing' ? 'absent' as const : 'exists' as const }];
        const findings = kind === 'excerpt-mismatch'
          ? [{ question: 'ready?', conclusion: 'yes', evidence: [{ path, lines: '1', excerpt: 'incorrect' }] }]
          : [];
        const checklist = {
          ...baseChecklist,
          manifest: { ...baseChecklist.manifest, repo: { localPath: repo, dirtyFiles: [] }, files, findings },
          clarifications: [{ q: '如何处理?', a: '按实际仓库内容处理' }],
        };
        const save = buildPlanningTools(deps({
          resolveWorkspaceDir: () => repo,
          wiki: { write } as unknown as WikiVaultClient,
          tddPlanPreflight: async () => successfulPreflight(),
        })).find(item => item.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
        await expect(save.execute({ checklist })).rejects.toThrow(/\[planning-evidence-unverified\]/);
        expect(write).not.toHaveBeenCalled();
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    },
  );
  it('evidence 必须由服务端核验的仓库锚点支撑：manifest findings 与源码逐字一致', async () => {
    const repo = mkdtempSync(join(TEST_REPO_BASE, 'evidence-manifest-'));
    try {
      mkdirSync(join(repo, 'src/hooks'), { recursive: true });
      writeFileSync(join(repo, 'src/hooks/useFetch.js'), 'export const useFetch = () => {};\n');
      const evidence = { path: 'src/hooks/useFetch.js', lines: '1', excerpt: 'export const useFetch = () => {};' };
      const tools = buildPlanningTools(deps({ resolveWorkspaceDir: () => repo }));
      const save = tools.find((x) => x.name === "planning_checklist_save")! as unknown as { execute(args: unknown): Promise<unknown> };
      const cl = {
        ...baseChecklist,
        manifest: { ...baseChecklist.manifest, repo: { localPath: repo, dirtyFiles: [] }, files: [
          { path: evidence.path, expected: 'exists' },
        ], findings: [{ question: "hook", conclusion: "存在 useFetch", evidence: [evidence] }] },
        clarifications: [{ q: '防重复?', a: '完整决策：复用 useFetch 的 abort 语义，不新增节流', evidence: [{ path: evidence.path, lines: evidence.lines }] }],
      };
      await expect(save.execute({ checklist: cl })).resolves.toMatchObject({ source: "kb" });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
  it('evidence 未预取且 manifest 也未声明 → 仍然拒收（无凭据引用）', async () => {
    const tools = buildPlanningTools(deps());
    const save = tools.find((x) => x.name === "planning_checklist_save")! as unknown as { execute(args: unknown): Promise<unknown> };
    const cl = {
      ...baseChecklist,
      clarifications: [{ q: 'q', a: '完整决策：复用 useFetch 的 abort 语义', evidence: [{ path: 'src/hooks/useFetch.js', lines: '45-46' }] }],
    };
    await expect(save.execute({ checklist: cl })).rejects.toThrow(/server-verified/);
  });
  it('planning_checklist_save rejects a citation whose path is verified but line anchor is not', async () => {
    const repo = mkdtempSync(join(TEST_REPO_BASE, 'evidence-anchor-'));
    const write = vi.fn(async (path: string) => ({ path }));
    try {
      mkdirSync(join(repo, 'src/hooks'), { recursive: true });
      writeFileSync(join(repo, 'src/hooks/useFetch.js'), 'const ready = true;\ncontroller.value?.abort();\n');
      const verified = { path: 'src/hooks/useFetch.js', lines: '1', excerpt: 'const ready = true;' };
      const checklist = {
        ...baseChecklist,
        manifest: { ...baseChecklist.manifest, repo: { localPath: repo, dirtyFiles: [] }, files: [
          { path: verified.path, expected: 'exists' },
        ], findings: [{ question: "ready flag", conclusion: "verified", evidence: [verified] }] },
        clarifications: [{ q: '如何避免重复请求?', a: '复用 useFetch 的 abort 语义', evidence: [{ path: verified.path, lines: '2' }] }],
      };
      const save = buildPlanningTools(deps({
        resolveWorkspaceDir: () => repo,
        wiki: { write } as unknown as WikiVaultClient,
        tddPlanPreflight: async () => successfulPreflight(),
      })).find(item => item.name === "planning_checklist_save")! as unknown as { execute(args: unknown): Promise<unknown> };
      await expect(save.execute({ checklist })).rejects.toThrow(/\[planning-evidence-unverified\]/);
      expect(write).not.toHaveBeenCalled();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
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
  it('planning_checklist_save: restoreRef（前缀内）覆盖原页，不产生重复页', async () => {
    const { wiki, pages } = makeMemoryWiki();
    pages.set('projects/repo/checklists/session_main-old.md', formatChecklistBody(baseChecklist));
    const tools = buildPlanningTools(deps({ wiki }));
    const t = tools.find((x) => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ checklist: baseChecklist, restoreRef: 'projects/repo/checklists/session_main-old.md' }) as { ok: true; ref: string; source: string };
    expect(res.ref).toBe('projects/repo/checklists/session_main-old.md'); // 覆盖原页
    expect(res.source).toBe('kb');
    expect((wiki.write as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1); // 仅一次写入（无重复页）
    expect((wiki.write as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toBe('projects/repo/checklists/session_main-old.md');
    expect(extractChecklistJson(pages.get(res.ref)!)?.status).toBe('draft');
  });
  it('does not overwrite a restored page without machine-readable approval history', async () => {
    const pages = new Map<string, string>([['projects/repo/checklists/session_main-old.md', '# Existing checklist without metadata']]);
    const write = vi.fn(async (path: string, body: string) => { pages.set(path, body); return { path }; });
    const wiki = { write, read: async (path: string) => {
      if (!pages.has(path)) throw new WikiError('kb-rejected', 404);
      return { path, rawMd: pages.get(path) };
    } } as unknown as WikiVaultClient;
    const save = buildPlanningTools(deps({ wiki })).find(tool => tool.name === 'planning_checklist_save')!;
    const oldRef = 'projects/repo/checklists/session_main-old.md';
    const result = await (save.execute as Function)({ checklist: baseChecklist, restoreRef: oldRef }) as { ref: string };
    expect(result.ref).not.toBe(oldRef);
    expect(pages.get(oldRef)).toBe('# Existing checklist without metadata');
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
    const store = new FileEventStore(mkdtempSync(join(tmpdir(), 'ptl-')));
    const svc = new KanbanService(store);
    const chain = await seedControlledV2Chain(store, { id: 'ch_learn_scope_chain', title: '【需求】A', ownerSessionId: 'session_main', workspaceDir: TEST_REPO });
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
    const store = new FileEventStore(mkdtempSync(join(tmpdir(), 'ptl2-')));
    const svc = new KanbanService(store);
    const chain = await seedControlledV2Chain(store, { id: 'ch_learn_scope_project', title: '【需求】A', ownerSessionId: 'session_main', workspaceDir: '/ws/vueadmin' });
    const wiki = { write: vi.fn(async (p: string) => ({ path: p })) } as unknown as WikiVaultClient;
    const tools = buildPlanningTools(deps({ service: svc, wiki }));
    const t = tools.find((x) => x.name === 'planning_learning_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    const res = await t.execute({ learning: { title: '经验', lesson: 'l', evidence: chain.id, tags: ['reusable'] }, scope: 'project', chainId: chain.id }) as { ok: true; ref: string };
    expect(res.ref).toMatch(/^projects\/vueadmin\/learnings\//);
  });
  it('planning_learning_save: 硬校验——非法 schema / 未知链 / 无 workspaceDir 均 throw', async () => {
    const store = new FileEventStore(mkdtempSync(join(tmpdir(), 'ptl3-')));
    const svc = new KanbanService(store);
    const chain = await seedControlledV2Chain(store, { id: 'ch_learn_checks', title: '【需求】A', ownerSessionId: 'session_main' });
    const tools = buildPlanningTools(deps({ service: svc, wiki: { write: vi.fn(async () => ({ path: 'x' })) } as never }));
    const t = tools.find((x) => x.name === 'planning_learning_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(t.execute({ learning: { title: '', lesson: 'l', evidence: 'e', tags: [] }, scope: 'chain', chainId: chain.id })).rejects.toThrow(/learning.title/);
    await expect(t.execute({ learning: { title: 't', lesson: 'l', evidence: 'e', tags: [] }, scope: 'chain', chainId: chain.id })).rejects.toThrow(/类别标签/); // 类别硬闸：tags 必含五类之一
    await expect(t.execute({ learning: { title: 't', lesson: 'l', evidence: 'e', tags: ['reusable'] }, scope: 'chain', chainId: 'ch_不存在' })).rejects.toThrow(/unknown chain/);
    await expect(t.execute({ learning: { title: 't', lesson: 'l', evidence: 'e', tags: ['reusable'] }, scope: 'project', chainId: chain.id })).rejects.toThrow(/workspaceDir/); // 该链无 workspaceDir
    const chainNoWs = await seedControlledV2Chain(store, { id: 'ch_learn_nows', title: '【需求】B', ownerSessionId: 'session_main' });
    await expect(t.execute({ learning: { title: 't', lesson: 'l', evidence: 'e', tags: ['reusable'] }, scope: 'chain', chainId: chainNoWs.id })).rejects.toThrow(/workspaceDir/);
    await expect(t.execute({ learning: { title: 't', lesson: 'l', evidence: 'e', tags: ['reusable'] }, scope: 'project', chainId: chainNoWs.id })).rejects.toThrow(/workspaceDir/);
  });
  it('planning_learning_save: mistake 标签 A 类硬复核——链信号累计 <2 throw，≥2 放行', async () => {
    const store = new FileEventStore(mkdtempSync(join(tmpdir(), 'ptl6-')));
    const svc = new KanbanService(store);
    const chain = await seedControlledV2Chain(store, { id: 'ch_learn_mistake', title: '【需求】A', ownerSessionId: 'session_main', workspaceDir: TEST_REPO });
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
    const store = new FileEventStore(mkdtempSync(join(tmpdir(), 'ptl4-')));
    const svc = new KanbanService(store);
    const chain = await seedControlledV2Chain(store, { id: 'ch_learn_kbdown', title: '【需求】A', ownerSessionId: 'session_main', workspaceDir: TEST_REPO });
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
    const store = new FileEventStore(mkdtempSync(join(tmpdir(), 'ptl5-')));
    const svc = new KanbanService(store);
    const chain = await seedControlledV2Chain(store, { id: 'ch_learn_local', title: '【需求】A', ownerSessionId: 'session_main' });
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
    expect(String(res['nextStep'])).toContain('intent:"openspec"');
    expect(String(res['nextStep'])).toContain('一次');
    expect(String(res['nextStep'])).toContain('不要先要求用户发聊天确认');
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

});

const SWARM_NEXT = '向用户征求确认';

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
  const violationsOf = (args: unknown): string[] => {
    const schema = getSchema();
    const violations = validateJsonSchemaValue(schema, args, '');
    const checklist = (args as { checklist?: unknown }).checklist;
    if (violations.length && checklist && typeof checklist === 'object') {
      const branch = (schema as any).properties.checklist.oneOf.find((item: any) => item.type === 'object');
      return validateJsonSchemaValue(branch, checklist, 'checklist');
    }
    return violations;
  };
  it('publishes all TddPlan v1 fields and nested payload contracts', () => {
    const schema = getSchema() as { properties: { checklist: { oneOf: Array<{ properties?: Record<string, { required?: string[]; properties?: Record<string, unknown> }> }> } } };
    const fields = schema.properties.checklist.oneOf.find(branch => branch.properties)!.properties!;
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
  it('accepts a single JSON encoding at the host schema boundary', () => {
    expect(violationsOf({ checklist: JSON.stringify(baseChecklist) })).toEqual([]);
  });
  it('real tool execution explains double encoding and accepts corrected object', async () => {
    const tool = buildPlanningTools(deps()).find(x => x.name === 'planning_checklist_save')! as unknown as { execute(args: unknown): Promise<unknown> };
    await expect(tool.execute({ checklist: JSON.stringify(baseChecklist) })).resolves.toMatchObject({ ok: true });
    await expect(tool.execute({ checklist: baseChecklist })).resolves.toMatchObject({ ok: true });
  });
  it('decodes the original encoded envelope once and rejects conflicting metadata', async () => {
    const { wiki, pages } = makeMemoryWiki();
    const tool = buildPlanningTools(deps({ wiki })).find(x => x.name === 'planning_checklist_save')!;
    const result = await (tool.execute as Function)({ checklist: JSON.stringify({ checklist: baseChecklist }) }) as { ref: string };
    expect(extractChecklistJson(pages.get(result.ref)!)?.spec).toEqual(baseChecklist.spec);
    await expect((tool.execute as Function)({ checklist: JSON.stringify({ checklist: baseChecklist, restoreRef: 'a' }), restoreRef: 'b' })).rejects.toThrow(/restoreRef conflicts/);
    await expect((tool.execute as Function)({ checklist: JSON.stringify(JSON.stringify(baseChecklist)) })).rejects.toThrow(/decode to an object/);
  });
  it('rejects malformed and oversized JSON before any KB write', async () => {
    const d = deps();
    const tool = buildPlanningTools(d).find(x => x.name === 'planning_checklist_save')!;
    await expect((tool.execute as Function)({ checklist: '{broken' })).rejects.toThrow(/valid JSON/);
    await expect((tool.execute as Function)({ checklist: 'x'.repeat(1_000_001) })).rejects.toThrow(/limit/);
    expect(d.wiki.write).not.toHaveBeenCalled();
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
      const bad = await call({ checklist: '{invalid JSON' });
      expect(bad.isError).toBe(true);
      expect(bad.error?.info).toMatchObject({ code: 'INVALID_ARGS' });
      expect(JSON.stringify(bad)).toContain('valid JSON');
      const good = await call({ checklist: JSON.stringify(baseChecklist) });
      expect(good.isError, JSON.stringify(good)).not.toBe(true);
    } finally { dispose(); }
  });
  it('keeps a Git status read failure out of INVALID_ARGS and allows recovery after repair', async () => {
    const repo = mkdtempSync(join(TEST_REPO_BASE, 'broken-git-'));
    const git = (args: string[]) => execFileSync('git', args, {
      cwd: repo, stdio: 'ignore',
      env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' },
    });
    git(['init', '--quiet']);
    writeFileSync(join(repo, 'README.md'), 'fixture', 'utf8');
    git(['add', 'README.md']);
    git(['commit', '--quiet', '-m', 'init']);
    const indexPath = join(repo, '.git', 'index');
    writeFileSync(indexPath, 'broken index', 'utf8');
    const { wiki } = makeMemoryWiki();
    const root = new Context();
    root.provide('systemPrompt', { tools: () => () => {} } as never);
    root.provide('agentPresets', { list: async () => [] } as never);
    new ToolRuntime(root);
    const tool = buildPlanningTools(deps({
      wiki, resolveWorkspaceDir: () => repo,
      tddPlanPreflight: async () => ({
        ...successfulPreflight(),
        baseline: { ref: 'refs/heads/feature/contracts', sha: 'a'.repeat(40) },
      }),
    })).find(item => item.name === 'planning_checklist_save')!;
    const dispose = root.tools.register(guardToolDefinition(tool));
    const agent = { session: { header: { id: 'runtime-planning-git' } }, ctx: root };
    const call = (callId: string) => root.tools.execute({
      name: 'planning_checklist_save', callId, agent, signal: new AbortController().signal,
      arguments: {
        requirementName: 'Git status boundary',
        draft: {
          problem: 'p', solution: 's', outOfScope: 'o', acceptance: ['u'], testing: 't', docsOnly: true,
          sources: [{ type: '其他', url: '', note: 'No source' }], prdCollection: [],
          clarifications: [{ q: 'Goal?', a: 'Preserve repository' }],
          targetBranch: 'feature/contracts', repoPath: repo,
        },
      },
    } as never);
    try {
      const broken = await call('planning-git-broken');
      expect(broken).toMatchObject({
        isError: true,
        error: { message: expect.stringContaining('[git-status-unavailable]') },
      });
      expect(broken.error?.info).toBeUndefined();
      expect(wiki.write).not.toHaveBeenCalled();
      unlinkSync(indexPath);
      git(['read-tree', 'HEAD']);
      const recovered = await call('planning-git-recovered');
      expect(recovered.isError, JSON.stringify(recovered)).not.toBe(true);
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

describe('planning_checklist_save: checklist 差异补充确认', () => {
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

  function draftFlow() {
    const { wiki, pages } = makeMemoryWiki();
    const { store } = planningArtifactStore();
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'planning-draft-repo-')));
    execFileSync('git', ['init', '-b', 'feature/contracts', repo], { stdio: 'ignore' });
    execFileSync('git', ['-C', repo, '-c', 'user.email=test@test', '-c', 'user.name=test', 'commit', '--allow-empty', '-m', 'init'], { stdio: 'ignore' });
    const ask = vi.fn(async () => ({ answers: [{ id: 'planning-policy-approval', selected: ['确认清单并开工'] }] }));
    const save = buildPlanningTools(deps({ wiki, contractArtifactStore: store as never, userQuestions: { ask },
      resolveWorkspaceDir: () => repo,
      tddPlanPreflight: async () => successfulPreflight() })).find(tool => tool.name === 'planning_checklist_save')!;
    const initial: PlanningChecklist = { ...baseChecklist, requirementName: 'Requirements', targetBranch: 'feature/contracts', manifest: { ...baseChecklist.manifest, repo: { ...baseChecklist.manifest.repo, localPath: repo } }, tddPlan: { version: 1, mode: 'tdd', docsOnly: true } };
    const read = (ref: string) => extractChecklistJson(pages.get(ref)!)!;
    const persist = async (checklist: PlanningChecklist, restoreRef?: string) => (save.execute as Function)({ checklist, ...(restoreRef ? { restoreRef } : {}) }, planningExec) as Promise<Record<string, unknown>>;
    const start = async (ref: string) => {
      const draft = read(ref);
      const result = await requestPlanningStart({ checklist: draft, checklistRef: ref, sessionId: 'planning-root',
        store: store as never, userQuestions: { ask }, execution: planningExec,
        policyCandidate: draft.policyCandidate!, impact: { tddPlan: draft.tddPlan, tddPreflight: successfulPreflight(),
          capabilities: draft.capabilities, capabilityActions: [], runnerScanArtifact: null, targetBranch: draft.targetBranch } });
      if (!result.ok) throw new Error(result.reason);
      const checkpoint = { ...result.checklist, startApprovalRef: result.startRef };
      pages.set(ref, formatChecklistBody(checkpoint));
      return checkpoint;
    };
    return { store, pages, ask, initial, read, persist, start };
  }

  it('returns an edited approved checklist to draft without asking and invalidates the old start scope', async () => {
    const f = draftFlow();
    const first = await f.persist(f.initial);
    expect(f.ask).not.toHaveBeenCalled();
    const ref = String(first.ref);
    const approved = await f.start(ref);
    const changed = { ...approved, clarifications: [...approved.clarifications, { q: 'New field?', a: 'Include tag_name in requests' }] };
    const saved = await f.persist(changed, ref);
    expect(saved).toMatchObject({ ok: true, status: 'draft', ref });
    expect(f.read(ref).executionContract).toBeUndefined();
    expect(f.read(ref).startApprovalRef).toBeUndefined();
    expect(f.ask).toHaveBeenCalledTimes(1);
    expect(await verifyPlanningStart({ store: f.store as never, checklist: changed, checklistRef: ref,
      sessionId: 'planning-root', startRef: approved.startApprovalRef! })).toBeNull();
    const final = await f.start(ref);
    expect(final.clarifications).toContainEqual(changed.clarifications.at(-1));
    expect(f.ask).toHaveBeenCalledTimes(2);
  });

  it('preserves an unchanged approved checkpoint without another confirmation', async () => {
    const f = draftFlow();
    const ref = String((await f.persist(f.initial)).ref);
    const approved = await f.start(ref);
    const resaved = await f.persist(approved, ref);
    expect(resaved.executionContract).toEqual(approved.executionContract);
    expect(await verifyPlanningStart({ store: f.store as never, checklist: f.read(ref), checklistRef: ref,
      sessionId: 'planning-root', startRef: approved.startApprovalRef! })).not.toBeNull();
    expect(f.ask).toHaveBeenCalledTimes(1);
  });

  it('retains fourteen draft supplements and confirms the complete final checklist once', async () => {
    const f = draftFlow();
    let ref = String((await f.persist(f.initial)).ref);
    for (let index = 1; index <= 14; index++) {
      const draft = f.read(ref);
      ref = String((await f.persist({ ...draft, clarifications: [...draft.clarifications,
        { q: `Supplement ${index}`, a: `Include documented behavior ${index}` }] }, ref)).ref);
    }
    expect(f.ask).not.toHaveBeenCalled();
    const approved = await f.start(ref);
    expect(approved.clarifications).toHaveLength(15);
    expect(f.ask).toHaveBeenCalledTimes(1);
  });

  it('requires a new content-bound confirmation for a historical policy-only receipt', async () => {
    const f = draftFlow();
    const ref = String((await f.persist(f.initial)).ref);
    const approved = await f.start(ref);
    const contract = approved.executionContract!;
    const originalArtifact = await f.store.readJson(JSON.parse(contract.approvalRef)) as { receipt: unknown };
    const legacyRef = await f.store.putJson({ version: 1, kind: 'planning-policy-approval', receipt: originalArtifact.receipt,
      runnerScanRef: null, runnerScanDigest: null });
    const legacy: PlanningChecklist = { ...approved, executionContract: { ...contract, approvalRef: JSON.stringify(legacyRef) } };
    delete legacy.startApprovalRef;
    f.pages.set(ref, formatChecklistBody(legacy));
    const saved = await f.persist(legacy, ref);
    expect(saved).toMatchObject({ status: 'draft', ref });
    expect(f.ask).toHaveBeenCalledTimes(1);
    expect(f.read(ref).executionContract).toBeUndefined();
    await f.start(ref);
    expect(f.ask).toHaveBeenCalledTimes(2);
  });
});
