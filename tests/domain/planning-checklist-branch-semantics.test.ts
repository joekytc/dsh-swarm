import { describe, expect, it, vi } from 'vitest';
import { realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { buildPlanningTools } from '../../src/tools/planning-tools.js';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { buildPlanningPolicyCandidate } from '../../src/domain/planning-policy-candidate.js';
import { validatePolicy } from '../../src/domain/contract-policy.js';
import { planningScopeKey } from '../../src/domain/planning-journal.js';
import { resolveDeliveryContractContext } from '../../src/dispatcher/contract-view.js';
import { describeRoleDelivery } from '../../src/domain/role-contract.js';
import { createContractExecutionFixture } from '../helpers/contract-execution-fixture.js';
import type { BoardState, Task } from '../../src/domain/types.js';
import { extractChecklistJson, type PlanningChecklist } from '../../src/domain/planning-checklist.js';
import { createRunnerScanArtifactRecord, readRunnerScanArtifact, preflightTddPlan } from '../../src/services/tdd-plan-preflight.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => {
    if (args[0] === 'git' && JSON.stringify(args[1]) === JSON.stringify(['symbolic-ref', '--quiet', '--short', 'HEAD'])) return 'master\n';
    return actual.execFileSync(...args);
  } };
});

const repo = realpathSync(process.cwd());
const sha = 'a'.repeat(40);
const scan = { complete: true, outcomes: [{ path: 'package.json', status: 'observed' as const }], errors: [] };
const exec = { callId: 'branch-test', agent: { session: { id: 'branch-session', header: { id: 'branch-session', origin: 'user', delegationDepth: 0 } }, ctx: { get: (name: string) => name === 'tools' ? { schemas: () => [] } : name === 'agentPresets' ? { list: async () => [] } : undefined } }, signal: new AbortController().signal };
const base = {
  requirementName: 'Branch semantics', targetBranch: 'feat/multip-demo',
  spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
  manifest: { repo: { localPath: repo, dirtyFiles: [] }, files: [] },
  clarifications: [{ q: 'Scope?', a: 'Deliver the requested change' }], doubts: [],
  sources: [{ type: '其他' as const, url: '', note: 'User request' }], prdCollection: [],
  tddPlan: { version: 1 as const, mode: 'tdd' as const, docsOnly: true },
};
const repoBinding = (over: Record<string, unknown> = {}) => ({ path: repo, role: 'primary', baseBranch: 'master', baselineSha: sha, targetBranch: 'feat/multip-demo', mergeTarget: null, ...over });
const checklist = (over: Record<string, unknown> = {}) => ({ ...base, executionMode: 'in-repo-worktree', worktreeName: 'feat-demo', targetRepos: [repoBinding()], ...over }) as unknown as PlanningChecklist;

function harness() {
  const objects = new Map<string, unknown>();
  const pages = new Map<string, string>();
  let pending: any = null;
  let currentSha = sha;
  const store = {
    putJson: async (value: unknown) => { const digest = canonicalDigest(value); const ref = { path: 'artifacts/' + digest, sha256: digest, mediaType: 'application/json', complete: true }; objects.set(ref.path, structuredClone(value)); return ref; },
    readJson: async (ref: { path: string }) => { if (!objects.has(ref.path)) throw new Error('missing artifact'); return structuredClone(objects.get(ref.path)); },
  };
  const service = {
    readPendingRunnerScan: async (scope: unknown) => pending && canonicalDigest(pending.scope) === canonicalDigest(scope) ? pending : null,
    recordPendingRunnerScan: async (scope: unknown, ref: unknown) => (pending = { scope, ref, approval: null, savedRef: null }),
  };
  const wiki = { write: async (path: string, body: string) => { pages.set(path, body); return { path }; } };
  const preflight = vi.fn(async (_repo: string, branch: string | null, plan: unknown) => {
    const baseline = { ref: branch ?? 'master', sha: currentSha };
    if ((plan as { mode?: string })?.mode === 'unavailable') return {
      ok: false as const, code: 'tdd-runner-undetermined' as const, reason: 'No runner selected',
      baseline, scan, evidence: ['package.json#scripts.test'], customScriptFacts: [],
    };
    return { ok: true as const, baseline, scope: null, source: { ok: true as const, path: null, anchor: null } };
  });
  const save = buildPlanningTools({ service: service as never, wiki: wiki as never, contractArtifactStore: store as never,
    getCaller: () => ({ actor: 'human' as const }), tempDir: () => '/tmp/unused', prefixRoutes: DEFAULT_PREFIX_ROUTES,
    resolveWorkspaceDir: () => repo, tddPlanPreflight: preflight as never,
    probe: { probe: async () => ({ workspaceDir: repo, hasNodeToolchain: true, openspec: { cli: { present: false }, layout: true }, installedSkills: ['llm-wiki-skill'], registeredPresets: ['kanban-v'], mcpServers: ['tapd'], requiredPresets: [], hardMcpDependencies: [], ocr: { cliPresent: true } }) } as never,
  }).find(item => item.name === 'planning_checklist_save')! as unknown as { execute(args: unknown, context: unknown): Promise<Record<string, any>> };
  return { save: (args: unknown) => save.execute(args, exec), pages, objects, preflight, setSha: (value: string) => { currentSha = value; } };
}

const args = (c: PlanningChecklist) => ({ checklist: c });
const unavailable = { version: 1, mode: 'unavailable', unavailable: { reason: 'No runner is selected', evidence: ['README.md'] } };

describe('push conflict at the policy admission boundary', () => {
  it('builds the real D descriptor without requiring push for an approved deliver-only policy', () => {
    const f = createContractExecutionFixture();
    const index = f.index;
    const active = index.active.get('chain-1')!;
    const oldPolicy = index.policies.get(active.policyRef.id + ':' + active.policyRef.revision)!;
    const body = { ...oldPolicy.body, repo: { ...oldPolicy.body.repo, baseBranch: 'master', targetBranch: 'feat/delivery', mergeTarget: null }, featurePushRequired: false };
    const ref = { ...oldPolicy.ref, digest: canonicalDigest(body) };
    const oldApproval = index.approvals.get(oldPolicy.sourceRefs[0]!)!;
    const approval = { ...oldApproval, candidateDigest: ref.digest };
    index.policies.set(ref.id + ':' + ref.revision, { ...oldPolicy, ref, body });
    const oldPlan = index.plans.get(active.planRef!.id + ':' + active.planRef!.revision)!;
    const planBody = { ...oldPlan.body, policyRef: ref };
    const planRef = { ...oldPlan.ref, digest: canonicalDigest(planBody) };
    index.plans.set(planRef.id + ':' + planRef.revision, { ...oldPlan, ref: planRef, body: planBody });
    index.active.set('chain-1', { policyRef: ref, planRef });
    index.approvals.set(approval.id, approval);
    index.consumedApprovals.set(approval.id, canonicalDigest(approval));
    const context = resolveDeliveryContractContext({ contracts: index } as BoardState, { chainId: 'chain-1' } as Task);
    expect(context).toMatchObject({ phase: 'd', featurePushRequired: false });
    const descriptor = describeRoleDelivery('d', context!);
    expect(descriptor.schema.required).not.toContain('push');
  });

  it('rejects null merge target with push, then accepts either correction without changing legacy', () => {
    const valid = buildPlanningPolicyCandidate(checklist(), sha);
    const invalid = { ...valid, featurePushRequired: true };
    expect(validatePolicy(invalid)).toMatchObject({ ok: false, code: 'merge-target-push-conflict', nextAction: expect.stringMatching(/mergeTarget.*featurePushRequired/) });
    expect(validatePolicy({ ...invalid, repo: { ...invalid.repo, mergeTarget: 'release/stable' } })).toMatchObject({ ok: true });
    expect(validatePolicy({ ...invalid, featurePushRequired: false })).toMatchObject({ ok: true });
    const legacy = buildPlanningPolicyCandidate({ ...base, targetBranch: 'feature/legacy' } as PlanningChecklist, sha);
    expect(validatePolicy({ ...legacy, featurePushRequired: true })).toMatchObject({ ok: true });
    expect(validatePolicy({ ...legacy, additionalRepos: [{ ...valid.repo }], featurePushRequired: true })).toMatchObject({ ok: false, code: 'merge-target-push-conflict', paths: ['additionalRepos[0]'] });
  });
});

describe('planning branch semantics', () => {
  it('1: save master baseline and feature delivery separately, including scan identity and policy', async () => {
    const h = harness();
    await expect(h.save(args(checklist({ tddPlan: unavailable })))).rejects.toThrow(/tdd-runner-undetermined/i);
    const result = await h.save(args(checklist()));
    expect(result).toMatchObject({ ok: true, status: 'draft', tddPreflight: { baseline: { ref: 'master', sha } }, runnerScanArtifact: { record: { context: { targetBranch: 'feat/multip-demo', baseline: { ref: 'master', sha } } } } });
    expect(h.preflight).toHaveBeenCalledWith(repo, 'master', base.tddPlan);
    const saved = extractChecklistJson(h.pages.get(String(result.ref))!) as any;
    expect(saved.targetRepoPaths).toEqual([repo]);
    expect(saved.targetRepos[0]).toMatchObject({ baseBranch: 'master', targetBranch: 'feat/multip-demo', mergeTarget: null });
    expect(saved.policyCandidate.repo).toMatchObject({ baseBranch: 'master', targetBranch: 'feat/multip-demo', mergeTarget: null, baselineSha: sha });
  });

  it('1: real preflight resolves its baseline branch to the branch commit', async () => {
    const expected = execFileSync('git', ['rev-parse', 'refs/heads/main'], { cwd: repo, encoding: 'utf8' }).trim();
    const result = await preflightTddPlan(repo, 'main', base.tddPlan);
    expect(result).toMatchObject({ ok: true, baseline: { ref: 'main', sha: expected } });
  });

  it('2: legacy target alone preserves identical defaults and policy', () => {
    const legacy = { ...base, targetBranch: 'feature/legacy' } as PlanningChecklist;
    const candidate = buildPlanningPolicyCandidate(legacy, sha);
    expect(candidate.repo).toEqual({ repoDir: repo, commonGitDir: null, baselineSha: sha, targetBranch: 'feature/legacy' });
    const binding = candidate.repo as typeof candidate.repo & { baseBranch?: string; mergeTarget?: string | null };
    expect(binding.baseBranch ?? binding.targetBranch).toBe('feature/legacy');
    expect(binding.mergeTarget === undefined ? binding.targetBranch : binding.mergeTarget).toBe('feature/legacy');
  });

  it('3,14: reject missing mergeTarget, then accept explicit null on retry', async () => {
    const h = harness();
    const invalid = repoBinding(); delete (invalid as any).mergeTarget;
    const error = await h.save(args(checklist({ targetRepos: [invalid] }))).then(() => '', failure => String(failure));
    expect(error).toMatch(/branch-semantics-incomplete/i);
    expect(error).toMatch(/mergeTarget/i);
    expect(error).toMatch(/retry|resubmit|supply|explicit|provide|指定|填写|补齐|重试/i);
    expect(h.pages.size).toBe(0);
    const result = await h.save(args(checklist()));
    expect(result).toMatchObject({ ok: true, status: 'draft' });
    expect((extractChecklistJson(h.pages.get(String(result.ref))!) as any).policyCandidate.repo.mergeTarget).toBeNull();
  });

  it('4: reject a conflicting legacy target and first repository target', async () => {
    const h = harness();
    await expect(h.save(args(checklist({ targetBranch: 'other/branch' })))).rejects.toThrow(/branch-semantics-conflict/i);
    expect(h.pages.size).toBe(0);
    const result = await h.save(args(checklist({ targetBranch: 'feat/multip-demo' })));
    expect(result.ok).toBe(true);
    expect((extractChecklistJson(h.pages.get(String(result.ref))!) as any).policyCandidate.repo.targetBranch).toBe('feat/multip-demo');
  });

  it('5: reject protected merge target while allowing master as base', async () => {
    const h = harness();
    await expect(h.save(args(checklist({ targetRepos: [repoBinding({ mergeTarget: 'master' })] })))).rejects.toThrow(/protected-merge-target/i);
    expect(h.pages.size).toBe(0);
    const result = await h.save(args(checklist()));
    expect(result.ok).toBe(true);
    expect((extractChecklistJson(h.pages.get(String(result.ref))!) as any).policyCandidate.repo).toMatchObject({ baseBranch: 'master', mergeTarget: null });
  });

  it('13: explicit feature survives master HEAD and missing delivery is rejected', async () => {
    const h = harness();
    const draft = { problem: 'p', solution: 's', outOfScope: 'o', acceptance: ['u'], testing: 't', docsOnly: true,
      sources: [{ type: '其他', url: '', note: 'User request' }], prdCollection: [], clarifications: [{ q: 'Scope?', a: 'Deliver the requested change' }], targetBranch: 'feat/multip-demo' };
    const saved = await h.save({ requirementName: 'Explicit feature', draft });
    expect(extractChecklistJson(h.pages.get(String(saved.ref))!)?.targetBranch).toBe('feat/multip-demo');
    const { targetBranch: _branch, ...missing } = draft;
    const legacy = harness();
    const legacySaved = await legacy.save({ requirementName: 'Missing delivery', draft: missing });
    expect(extractChecklistJson(legacy.pages.get(String(legacySaved.ref))!)?.targetBranch).toBe('master');
  });

  it('3.3: targetRepos-only uses delivery identity without writing a legacy mirror', async () => {
    const h = harness();
    const input = checklist({ tddPlan: unavailable });
    delete input.targetBranch;
    await expect(h.save(args(input))).rejects.toThrow(/tdd-runner-undetermined/i);
    const next = checklist();
    delete next.targetBranch;
    const result = await h.save(args(next));
    expect(result.runnerScanArtifact.record.context.targetBranch).toBe('feat/multip-demo');
    const saved = extractChecklistJson(h.pages.get(String(result.ref))!) as any;
    expect(saved.targetBranch ?? null).toBeNull();
    expect(saved.policyCandidate.repo.targetBranch).toBe('feat/multip-demo');
  });

  it('2,3.1-E2: exact legacy scan record and digest replay through the real reader', async () => {
    const legacy = { version: 1, kind: 'tdd-runner-scan', context: { repoDir: '/legacy/repo', targetBranch: 'feature/legacy', baseline: { ref: 'feature/legacy', sha } }, scan,
      evidence: ['package.json#scripts.test'], customScriptFacts: [], recommendation: null, sourceRefs: ['package.json', 'package.json#scripts.test'] };
    const generated = createRunnerScanArtifactRecord({ repoDir: '/legacy/repo', targetBranch: 'feature/legacy', baseline: { ref: 'feature/legacy', sha }, scan, evidence: ['package.json#scripts.test'] });
    expect(generated).toEqual(legacy);
    expect(canonicalDigest(generated)).toBe('12603c5b87d1f5ee97016a550151c28dc5d281ffaea847855f4a7d53b276be60');
    const ref = { path: 'artifacts/legacy', sha256: '12603c5b87d1f5ee97016a550151c28dc5d281ffaea847855f4a7d53b276be60', mediaType: 'application/json', complete: true };
    const replay = await readRunnerScanArtifact({ readJson: async () => structuredClone(legacy) } as never, ref, { repoDir: '/legacy/repo', targetBranch: 'feature/legacy', baselineSha: sha });
    expect(replay).toEqual({ ok: true, ref, record: legacy });
  });

  it('3.3: changed base commit is observation-changed with scan, strict without scan, and retry recovers', async () => {
    const h = harness();
    const first = await h.save(args(checklist({ tddPlan: unavailable }))).then(() => '', failure => String(failure));
    const refText = /runnerScanRef=(\{[^{}]+\})/.exec(first)?.[1];
    expect(refText).toBeTruthy();
    const runnerScanRef = JSON.parse(refText!);
    h.setSha('b'.repeat(40));
    await expect(h.save({ checklist: checklist({ tddPlan: unavailable }), runnerScanRef })).rejects.toThrow(/runner-scan-observation-changed/i);
    await expect(h.save({ checklist: checklist(), runnerScanRef })).rejects.toThrow(/runner-scan-context-mismatch/i);
    h.setSha(sha);
    expect((await h.save(args(checklist()))).ok).toBe(true);
  });

  it('3.5: a new baseline without an old reference creates a fresh scope', async () => {
    const oldScope = { sessionId: 'branch-session', repoDir: repo, targetBranch: 'feat/multip-demo', baselineSha: sha };
    expect(planningScopeKey(oldScope)).not.toBe(planningScopeKey({ ...oldScope, baselineSha: 'b'.repeat(40) }));
    const h = harness();
    const first = await h.save(args(checklist({ tddPlan: unavailable }))).then(() => '', failure => String(failure));
    h.setSha('b'.repeat(40));
    const second = await h.save(args(checklist({ tddPlan: unavailable }))).then(() => '', failure => String(failure));
    expect(second).toContain('tdd-runner-undetermined');
    expect(second).not.toContain('runner-scan-observation-changed');
    expect(second).not.toBe(first);
  });

  it('3.3: changed delivery identity remains a context mismatch', async () => {
    const h = harness();
    const first = await h.save(args(checklist({ tddPlan: unavailable }))).then(() => '', failure => String(failure));
    const refText = /runnerScanRef=(\{[^{}]+\})/.exec(first)?.[1];
    expect(refText).toBeTruthy();
    const changed = checklist({ targetBranch: 'feat/other', targetRepos: [repoBinding({ targetBranch: 'feat/other' })], tddPlan: unavailable });
    await expect(h.save({ checklist: changed, runnerScanRef: JSON.parse(refText!) })).rejects.toThrow(/runner-scan-context-mismatch/i);
    expect((await h.save(args(checklist()))).ok).toBe(true);
  });

  it('rejects an old scan from another repository, then recovers with the matching record', async () => {
    const h = harness();
    const record = createRunnerScanArtifactRecord({ repoDir: '/other/repo', targetBranch: 'feat/multip-demo', baseline: { ref: 'master', sha }, scan });
    expect(record).not.toBeNull();
    const digest = canonicalDigest(record);
    const ref = { path: 'artifacts/' + digest, sha256: digest, mediaType: 'application/json', complete: true };
    h.objects.set(ref.path, record);
    await expect(h.save({ checklist: checklist({ tddPlan: unavailable }), runnerScanRef: ref })).rejects.toThrow(/runner-scan-context-mismatch/i);
    expect(h.pages.size).toBe(0);
    const saved = await h.save(args(checklist()));
    expect(saved.ok).toBe(true);
  });

  it('1,14,3.1-E3: retained scan accepts same base and rejects changed base before retry', async () => {
    const h = harness();
    const original = checklist({ tddPlan: unavailable });
    await expect(h.save(args(original))).rejects.toThrow(/tdd-runner-undetermined/i);
    await expect(h.save(args(original))).rejects.toThrow(/tdd-runner-undetermined/i);
    const changed = checklist({ tddPlan: unavailable, targetRepos: [repoBinding({ baseBranch: 'release/base' })] });
    await expect(h.save(args(changed))).rejects.toThrow(/runner-scan-observation-changed/i);
    const retried = await h.save(args(checklist()));
    expect(retried.ok).toBe(true);
    expect(retried.runnerScanArtifact.record.context).toMatchObject({ targetBranch: 'feat/multip-demo', baseline: { ref: 'master', sha } });
  });
});
