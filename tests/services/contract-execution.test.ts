import { describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { canonicalExecutionSourceRefs, executionSourceIssue, resolveContract } from '../../src/domain/contract-policy.js';
import type { OperationResult, RepoBinding, RunRecord } from '../../src/domain/execution-contract.js';
import type { RuntimeIdentity } from '../../src/domain/runtime-execution.js';
import { codeState, createContractExecutionFixture, SELECTED_TEST_FILE } from '../helpers/contract-execution-fixture.js';

async function createExecution(fixture: ReturnType<typeof createContractExecutionFixture>) {
  const loaded = await import('../../src/services/contract-execution.js').catch(() => null);
  expect(loaded, 'T07 execution service must be present').not.toBeNull();
  return loaded!.createContractExecution(fixture.dependencies);
}

function runValue(result: OperationResult<RunRecord>): RunRecord {
  if (!result.ok) throw new Error(`${result.kind}:${result.code}: ${result.nextAction}`);
  return result.value;
}

function assessmentFor(fixture: ReturnType<typeof createContractExecutionFixture>, runId: string) {
  return [...fixture.index.assessments.values()].find(assessment => assessment.runId === runId);
}

function setCommandVerification(fixture: ReturnType<typeof createContractExecutionFixture>) {
  const active = fixture.index.active.get('chain-1')!;
  const priorPlan = fixture.index.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!;
  const body = { ...priorPlan.body, items: priorPlan.body.items.map(item => ({
    ...item, verificationType: 'command' as const, runner: 'pnpm', argv: ['pnpm', 'lint'],
  })) };
  const planRef = { ...priorPlan.ref, digest: canonicalDigest(body) };
  fixture.index.plans.set(`${planRef.id}:${planRef.revision}`, { ...priorPlan, ref: planRef, body });
  fixture.index.active.set('chain-1', { ...active, planRef });
  fixture.request.expectedPlanRef = planRef;
}

describe('ContractExecution', () => {
  it.each(['required', 'unclassified', 'foreign-files'] as const)('rejects unapproved command discovery before reservation: %s', async scenario => {
    const fixture = createContractExecutionFixture();
    const policy = [...fixture.index.policies.values()][0]!.body;
    const kind = scenario === 'required' ? 'user-requirement' as const : 'project-recommendation' as const;
    fixture.reviseContract({
      policyBody: { ...policy, exactFiles: [], ...(scenario === 'unclassified' ? {} : { runnerConstraintKinds: [kind] }) },
      item: { verificationType: 'command', argv: ['bash', '-lc', 'git rev-parse HEAD'],
        sourceRefs: ['src/current.ts'], selection: { kind: 'discovery', values: [] } },
    });
    const request = { ...fixture.request, selectedFiles: scenario === 'foreign-files' ? ['other.ts'] : [] };
    expect(await (await createExecution(fixture)).run(request)).toMatchObject({
      ok: false, code: scenario === 'foreign-files' ? 'selected-files-unverified' : 'green-command-not-approved',
    });
    expect(fixture.index.pendingRuns.size).toBe(0);
    expect(fixture.events).toHaveLength(0);
  });
  it.each([
    ['<testsuite tests="2"><testcase name="a"/></testsuite>\nTests: 1 passed', 'unknown'],
    ['<testsuites failures="1"><testsuite><testcase name="a"/></testsuite></testsuites>', 'unknown'],
    ['<testsuite tests="1"><testcase name="a"/></testsuite>', 'satisfied'],
    ['<testsuite tests="1"><testcase name="a"><skipped/></testcase></testsuite>', 'unknown'],
  ])('checks JUnit evidence from an opaque runner: %s', async (text, category) => {
    const f = createContractExecutionFixture();
    f.reviseContract({ item: { runner: 'internal', argv: ['internal', 'verify'], verificationType: 'test' } });
    f.setResult({ stdout: { text, truncated: false } });
    const record = runValue(await (await createExecution(f)).run(f.request));
    expect(assessmentFor(f, record.id)?.category).toBe(category);
  });
  it.each([undefined, 'test'] as const)('does not downgrade a broken TAP stream to a command or accept a generic footer (%s)', async verificationType => {
    for (const text of ['TAP version 13\n1..2\nok 1 - one', '1..1\nok 1 - case\nBail out! stopped\nTests: 1 passed',
      '1..1\nok 1 - case\n# tests 2\n# tests 1', '1..1\nok 1 - case\n# fail 1']) {
      const f = createContractExecutionFixture();
      f.reviseContract({ item: { runner: 'custom', argv: ['custom', 'verify'], ...(verificationType ? { verificationType } : {}) } });
      f.setResult({ stdout: { text, truncated: false } });
      const run = runValue(await (await createExecution(f)).run(f.request));
      expect(assessmentFor(f, run.id)?.category, text).toBe('unknown');
    }
  });

  it('preserves a policy-bound complete command regardless of runner display name and uses the same binding on replay', async () => {
    const f = createContractExecutionFixture();
    const { evidenceApplicability } = await import('../../src/domain/contract-policy.js');
    const runner = 'Internal verification (project)';
    const argv = ['suite-launch', 'verify', '--scope', 'backend'];
    const original = [...f.index.policies.values()][0]!;
    f.reviseContract({ policyBody: { ...original.body, runnerConstraints: ['runner=' + runner + '; source=Buildfile#verify; command=' + JSON.stringify(argv)] },
      item: { runner, argv, verificationType: 'test' } });
    f.setResult({ stdout: { text: 'TAP version 13\n1..1\nok 1 - domain case\n', truncated: false } });
    const run = runValue(await (await createExecution(f)).run(f.request));
    expect(run.argv).toEqual(argv);
    const active = resolveContract(f.index, run.chainId);
    if (!active.ok) throw new Error(active.code);
    expect(evidenceApplicability(run, active.value, run.after)).toBe('applicable');
    expect(evidenceApplicability({ ...run, argv: ['different', ...argv] }, active.value, run.after)).toBe('stale');
    expect(assessmentFor(f, run.id)?.category).toBe('satisfied');
  });

  it.each(['1..2\nok 1 - only', '1..1\nok 1 - case\nBail out! stopped', '1..2\nok 1 - first\nok 1 - duplicate'])('keeps incomplete portable reports unverified: %s', async text => {
    const f = createContractExecutionFixture();
    f.reviseContract({ item: { runner: 'internal', argv: ['internal', 'verify'], verificationType: 'test' } });
    f.setResult({ stdout: { text, truncated: false } });
    const run = runValue(await (await createExecution(f)).run(f.request));
    expect(assessmentFor(f, run.id)?.category).toBe('unknown');
  });
  it('runs a verification item in the selected additional repository without re-rooting its cwd', async () => {
    const fixture = createContractExecutionFixture();
    const active = fixture.index.active.get('chain-1')!;
    const policy = fixture.index.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`)!.body;
    const additional = {
      ...policy.repo, repoDir: '/repo-b', commonGitDir: '/repo-b/.git', targetBranch: 'feature/contract-b',
    };
    fixture.reviseContract({
      policyBody: { ...policy, additionalRepos: [additional] },
      item: { repoIndex: 1, cwd: 'packages/app' },
    });
    const worktreeDir = '/repo-b/.worktrees/feature-b';
    fixture.dependencies.resolveWorktree = async () => ({ worktreeDir, repo: additional, branch: 'feature/contract-b' });
    const verified: unknown[] = [];
    fixture.dependencies.verifyWorktree = async input => { verified.push(input); return true; };
    fixture.setSnapshots(
      codeState(additional, worktreeDir, 'additional-before', 'complete', 'feature/contract-b'),
      codeState(additional, worktreeDir, 'additional-before', 'complete', 'feature/contract-b'),
    );
    fixture.setResult({ stdout: { text: 'Tests: 1 passed', truncated: false } });
    const execution = await createExecution(fixture);

    const run = runValue(await execution.run(fixture.request));

    expect(run.cwd).toBe(`${worktreeDir}/packages/app`);
    expect(run.before.repo).toMatchObject({ repoDir: '/repo-b' });
    expect(fixture.snapshotInputs).toHaveLength(2);
    for (const input of fixture.snapshotInputs) {
      expect(input.worktreeDir).toBe(worktreeDir);
      expect(input.repo).toMatchObject({ repoDir: '/repo-b' });
      expect(input.branch).toBe('feature/contract-b');
    }
    expect(verified).toHaveLength(2);
    expect(verified.every(input => (input as { repo: { repoDir: string } }).repo.repoDir === '/repo-b')).toBe(true);
  });

  it('records an explicitly declared command as execution facts, not test or semantic success', async () => {
    const fixture = createContractExecutionFixture();
    setCommandVerification(fixture);
    fixture.setResult({ stdout: { text: 'lint completed', truncated: false } });
    const execution = await createExecution(fixture);
    const run = runValue(await execution.run(fixture.request));
    expect(assessmentFor(fixture, run.id)).toMatchObject({ category: 'command-completed', caseCount: null });
    expect(assessmentFor(fixture, run.id)?.explanation).toMatch(/does not prove.*scope.*assertions/i);
  });

  it('keeps explicit command results unknown when output is truncated or the process fails', async () => {
    for (const result of [
      { exitCode: 0, stdout: { text: 'partial', truncated: true } },
      { exitCode: 1, stdout: { text: 'failed', truncated: false } },
    ]) {
      const fixture = createContractExecutionFixture();
      setCommandVerification(fixture);
      fixture.setResult(result);
      const execution = await createExecution(fixture);
      const run = runValue(await execution.run(fixture.request));
      expect(assessmentFor(fixture, run.id)).toMatchObject({ category: 'unknown', failureObligationIds: [] });
    }
  });

  it('reuses a completed command run under the same request ID instead of demanding a new one', async () => {
    const fixture = createContractExecutionFixture();
    setCommandVerification(fixture);
    fixture.setResult({ stdout: { text: 'lint completed', truncated: false } });
    const execution = await createExecution(fixture);
    const first = runValue(await execution.run(fixture.request));
    expect(assessmentFor(fixture, first.id)).toMatchObject({ category: 'command-completed' });

    const repeated = await execution.run(fixture.request);

    expect(repeated).toMatchObject({ ok: true });
    expect((repeated as { value: RunRecord }).value.id).toBe(first.id);
    expect(fixture.trace.filter(entry => entry === 'execute')).toHaveLength(1);
  });
  it('runs the declared command with the package-manager install side effect disabled', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({ stdout: { text: 'Tests: 1 passed', truncated: false } });
    const execution = await createExecution(fixture);

    runValue(await execution.run(fixture.request));

    const env = fixture.lastResolve?.env as Record<string, string> | undefined;
    expect(env?.pnpm_config_verify_deps_before_run).toBe('false');
    expect(env?.npm_config_verify_deps_before_run).toBe('false');
  });

  it('certifies an undeclared command item as execution facts when the approved argv cannot print a case report', async () => {
    const fixture = createContractExecutionFixture();
    const active = fixture.index.active.get('chain-1')!;
    const priorPlan = fixture.index.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!;
    const body = { ...priorPlan.body, items: priorPlan.body.items.map(item => ({
      ...item, runner: 'pnpm', argv: ['pnpm', 'lint'],
    })) };
    const planRef = { ...priorPlan.ref, digest: canonicalDigest(body) };
    fixture.index.plans.set(`${planRef.id}:${planRef.revision}`, { ...priorPlan, ref: planRef, body });
    fixture.index.active.set('chain-1', { ...active, planRef });
    fixture.request.expectedPlanRef = planRef;
    fixture.setResult({ stdout: { text: 'lint completed', truncated: false } });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));
    const assessment = assessmentFor(fixture, record.id);

    expect(assessment).toMatchObject({ category: 'command-completed', caseCount: null });
    expect(assessment?.explanation).toMatch(/does not prove.*scope.*assertions/i);
    expect(assessment?.explanation).toMatch(/declares no verificationType/);
  });

  it('keeps an undeclared item unknown when the approved argv promises a case report', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({ stdout: { text: 'command finished', truncated: false } });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(assessmentFor(fixture, record.id)).toMatchObject({ category: 'unknown', caseCount: null });
  });

  it('normalizes evidence-style source refs before requiring execution artifacts', async () => {
    expect(canonicalExecutionSourceRefs([
      'spec:sc_1#user_stories[0]',
      'policy:policy-1#targets.story-1',
      'src/utils/index.js:1',
      'package.json#scripts.test',
      'src/utils/index.js:1',
    ])).toEqual(['src/utils/index.js', 'package.json']);
    // A plan authored from the chain workspace may qualify a source path with
    // the selected repository directory name; execution resolves it against
    // that repository's worktree root, so the matching qualifier is stripped.
    expect(canonicalExecutionSourceRefs([
      'wecom-sidebar/package.json:10',
      'wecom-sidebar/vite.config.js:73-79',
      'vueadmin/package.json:11',
      'spec:sc_1#testing',
    ], '/Users/jc/Documents/work/workspace/wecom-sidebar')).toEqual(['package.json', 'vite.config.js', 'vueadmin/package.json']);
    expect(canonicalExecutionSourceRefs(['package.json'], undefined)).toEqual(['package.json']);
    expect(canonicalExecutionSourceRefs(['package.json:10', 'vitest.config.js:4-7', 'spec:123'])).toEqual(['package.json', 'vitest.config.js']);
    const repos = ['/root/a','/root/b'];
    expect(executionSourceIssue('b/package.json:10', repos, 0)).toBe('wrong-repository');
    expect(executionSourceIssue('a/b/package.json:10', repos, 0)).toBeNull();
    expect(executionSourceIssue('a/a/package.json:10', repos, 0)).toBeNull();
    expect(executionSourceIssue('a/file', ['/one/a','/two/a'], 1)).toBe('ambiguous-repository');
    expect(executionSourceIssue('a/../file', repos, 0)).toBe('invalid-path');

    const fixture = createContractExecutionFixture();
    const execution = await createExecution(fixture);
    const result = await execution.run(fixture.request);

    expect(result.ok).toBe(true);
  });

  it('runs pnpm test only for the approved selected files', async () => {
    const fixture = createContractExecutionFixture();
    const active = fixture.index.active.get('chain-1')!;
    const priorPlan = fixture.index.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!;
    const body = {
      ...priorPlan.body,
      items: priorPlan.body.items.map(item => ({
        ...item, runner: 'vitest', argv: ['pnpm', 'test', '--', '{testFiles}'],
      })),
    };
    const planRef = { ...priorPlan.ref, digest: canonicalDigest(body) };
    fixture.index.plans.set(`${planRef.id}:${planRef.revision}`, { ...priorPlan, ref: planRef, body });
    fixture.index.active.set('chain-1', { ...active, planRef });
    fixture.request.expectedPlanRef = planRef;
    fixture.setResult({ stdout: { text: 'Tests  1 passed (1)', truncated: false } });
    const execution = await createExecution(fixture);
    const record = runValue(await execution.run(fixture.request));
    expect(record.argv).toEqual(['pnpm', 'test', '--', SELECTED_TEST_FILE]);
    expect(assessmentFor(fixture, record.id)).toMatchObject({ category: 'satisfied', caseCount: 1 });
    expect(fixture.lastResolve?.command).toBe(`'pnpm' 'test' '--' '${SELECTED_TEST_FILE.replaceAll("'", "'\\''")}'`);
  });

  it.each(['npm', 'pnpm', 'yarn', 'bun', 'pnpm-exact', 'pnpm-wide', 'pnpm-missing'])('runs a source-bound %s project script within the approved file selection', async variant => {
    const manager = variant.split('-')[0]!;
    const measured = variant.startsWith('pnpm-');
    const fixture = createContractExecutionFixture();
    const worktree = realpathSync(mkdtempSync(join(tmpdir(), 'contract-project-method-')));
    try {
      const manifestPath = join(worktree, 'package.json');
      writeFileSync(manifestPath, JSON.stringify({
        packageManager: manager + '@10.0.0',
        scripts: { 'test:unit': 'vitest run && rm -rf .' },
      }));
      const sourceRef = 'package.json#scripts.test:unit';
      const priorPolicy = fixture.index.policies.get('policy-1:1')!;
      const policyBody = {
        ...priorPolicy.body,
        runnerConstraints: ['runner=vitest; source=package.json#scripts.test; command=["npm","test"]'],
        runnerConstraintKinds: ['project-recommendation' as const],
      };
      const policyRef = { ...priorPolicy.ref, digest: canonicalDigest(policyBody) };
      const policy = { ...priorPolicy, ref: policyRef, body: policyBody,
        sourceRefs: [...priorPolicy.sourceRefs, sourceRef, 'package.json'] };
      const priorApproval = fixture.index.approvals.get('approval-1')!;
      const approval = { ...priorApproval, candidateDigest: policyRef.digest };
      fixture.index.approvals.set(approval.id, approval);
      fixture.index.consumedApprovals.set(approval.id, canonicalDigest(approval));
      fixture.index.policies.set('policy-1:1', policy);
      const priorPlan = fixture.index.plans.get('plan-1:1')!;
      const planBody = { ...priorPlan.body, policyRef, items: priorPlan.body.items.map(item =>
        measured ? { ...item, verificationType: 'test' as const } : item) };
      const planRef = { ...priorPlan.ref, digest: canonicalDigest(planBody) };
      fixture.index.plans.set('plan-1:1', { ...priorPlan, ref: planRef, body: planBody });
      fixture.index.active.set('chain-1', { policyRef, planRef });
      fixture.request.expectedPolicyRef = policyRef;
      fixture.request.expectedPlanRef = planRef;
      const request = { ...fixture.request, methodSourceRef: sourceRef };
      fixture.dependencies.resolveWorktree = async () => worktree;
      const resolvedContract = resolveContract(fixture.index, 'chain-1');
      if (!resolvedContract.ok) throw new Error(`fixture contract invalid: ${resolvedContract.code} ${resolvedContract.paths.join(',')} ${resolvedContract.nextAction}`);
      const snapshotFiles: string[][] = [];
      const snapshots = [codeState(policyBody.repo, worktree, 'method-before'), codeState(policyBody.repo, worktree, 'method-before')];
      fixture.dependencies.snapshot = async input => {
        snapshotFiles.push([...((input as unknown as { selectedFiles: readonly string[] }).selectedFiles)]);
        return snapshots.shift()!;
      };
      const execution = await createExecution(fixture);

      const unsafe = await execution.run(request);
      expect(unsafe).toMatchObject({ ok: false, kind: 'needs-evidence', code: 'project-method-script-unsafe' });
      expect(fixture.events.some(event => event.type === 'contract/run-requested')).toBe(false);
      expect(fixture.trace).not.toContain('execute');

      writeFileSync(manifestPath, JSON.stringify({
        packageManager: manager + '@10.0.0',
        scripts: { 'pretest:unit': 'npm install', 'test:unit': 'vitest run' },
      }));
      const lifecycle = await execution.run(request);
      expect(lifecycle).toMatchObject({ ok: false, kind: 'needs-evidence', code: 'project-method-script-unsafe' });
      expect(fixture.events.some(event => event.type === 'contract/run-requested')).toBe(false);
      expect(fixture.trace).not.toContain('execute');

      writeFileSync(manifestPath, JSON.stringify({
        packageManager: manager + '@10.0.0',
        scripts: { 'test:unit': 'vitest run' },
      }));
      const file = variant === 'pnpm-missing' ? 'other.test.ts' : SELECTED_TEST_FILE;
      const modules = [file, ...(variant === 'pnpm-wide' ? ['unrelated.test.ts'] : [])].map(name =>
        ({ file: join(worktree, name), state: 'passed', errors: 0, cases: ['passed'] }));
      const text = measured ? 'DSH_VITEST_REPORT ' + JSON.stringify({ reason: 'passed', unhandled: 0, modules }) : 'Tests: 1 passed';
      fixture.setResult({ stdout: { text, truncated: false } });

      const record = runValue(await execution.run(request));

      const prefix = manager === 'npm' ? ['npm', 'run', 'test:unit', '--'] : [manager, 'run', 'test:unit'];
      if (measured) {
        expect(record.argv).toEqual([...prefix, SELECTED_TEST_FILE, '--allowOnly=false', '--reporter',
          expect.stringContaining('verification-vitest-reporter')]);
        expect(assessmentFor(fixture, record.id)?.category).toBe(variant === 'pnpm-exact' ? 'satisfied' : 'unknown');
        expect(fixture.index.failureLedger.size).toBe(0);
      } else expect(record.argv).toEqual([...prefix, SELECTED_TEST_FILE]);
      expect(fixture.index.pendingRuns.get(request.requestId)?.request.request.methodSourceRef).toBe(sourceRef);
      expect(fixture.index.pendingRuns.get(request.requestId)?.request.argv).toEqual(record.argv);
      expect(fixture.index.pendingRuns.get(request.requestId)?.request.runner).toBe('vitest');
      expect(snapshotFiles).toHaveLength(2);
      expect(snapshotFiles[0]).toContain('package.json');
      expect(snapshotFiles[1]).toContain('package.json');
      expect(fixture.lastResolve?.['command']).toContain(prefix.map(arg => "'" + arg + "'").join(' '));
    } finally {
      rmSync(worktree, { recursive: true, force: true });
    }
  });

  it('runs a language-neutral project method declaration and binds its source', async () => {
    const fixture = createContractExecutionFixture();
    const worktree = realpathSync(mkdtempSync(join(tmpdir(), 'contract-project-generic-')));
    try {
      const sourceRef = 'build.json#methods.verify';
      writeFileSync(join(worktree, 'build.json'), JSON.stringify({
        methods: { verify: ['tool-runner', 'verify', '--scope', 'backend', '{testFiles}'] },
      }));
      const priorPolicy = fixture.index.policies.get('policy-1:1')!;
      const policyBody = {
        ...priorPolicy.body,
        runnerConstraints: ['runner=tool-runner; source=build.json#methods.verify; command=["tool-runner","verify","--scope","backend","{testFiles}"]'],
        runnerConstraintKinds: ['project-recommendation' as const],
      };
      const policyRef = { ...priorPolicy.ref, digest: canonicalDigest(policyBody) };
      const policy = { ...priorPolicy, ref: policyRef, body: policyBody, sourceRefs: [...priorPolicy.sourceRefs, sourceRef, 'build.json'] };
      fixture.index.approvals.set('approval-1', { ...fixture.index.approvals.get('approval-1')!, candidateDigest: policyRef.digest });
      fixture.index.consumedApprovals.set('approval-1', canonicalDigest(fixture.index.approvals.get('approval-1')!));
      fixture.index.policies.set('policy-1:1', policy);
      const priorPlan = fixture.index.plans.get('plan-1:1')!;
      const planBody = { ...priorPlan.body, policyRef };
      const planRef = { ...priorPlan.ref, digest: canonicalDigest(planBody) };
      fixture.index.plans.set('plan-1:1', { ...priorPlan, ref: planRef, body: planBody });
      fixture.index.active.set('chain-1', { policyRef, planRef });
      fixture.request.expectedPolicyRef = policyRef;
      fixture.request.expectedPlanRef = planRef;
      fixture.dependencies.resolveWorktree = async () => worktree;
      const snapshotFiles: string[][] = [];
      const snapshots = [codeState(policyBody.repo, worktree, 'generic-before'), codeState(policyBody.repo, worktree, 'generic-before')];
      fixture.dependencies.snapshot = async input => {
        snapshotFiles.push([...(input as unknown as { selectedFiles: readonly string[] }).selectedFiles]);
        return snapshots.shift()!;
      };
      const request = { ...fixture.request, methodSourceRef: sourceRef };
      fixture.setResult({ stdout: { text: 'Tests: 1 passed', truncated: false } });
      const execution = await createExecution(fixture);

      const manifest = join(worktree, 'build.json');
      writeFileSync(manifest, JSON.stringify({ methods: { verify: ['tool-runner', 'other', '{testFiles}'] } }));
      expect(await execution.run(request)).toMatchObject({ ok: false, code: 'project-method-source-unbound' });
      expect(fixture.trace).not.toContain('execute');
      writeFileSync(manifest, JSON.stringify({ methods: { verify: ['tool-runner', 'verify', '--scope', 'backend', '{testFiles}'] } }));
      const record = runValue(await execution.run(request));

      expect(record.argv).toEqual(['tool-runner', 'verify', '--scope', 'backend', SELECTED_TEST_FILE]);
      expect(record.cwd).toBe(worktree);
      expect(fixture.index.pendingRuns.get(request.requestId)?.request.runner).toBe('tool-runner');
      expect(snapshotFiles[0]).toContain('build.json');
      expect(fixture.lastResolve?.command).toContain("'tool-runner' 'verify'");
    } finally {
      rmSync(worktree, { recursive: true, force: true });
    }
  });

  it('refuses a project script when the approved policy also fixes a runner', async () => {
    const fixture = createContractExecutionFixture();
    const sourceRef = 'package.json#scripts.test:unit';
    const priorPolicy = fixture.index.policies.get('policy-1:1')!;
    const policyBody = {
      ...priorPolicy.body,
      runnerConstraints: [
        'runner=Vitest; source=package.json#scripts.test; command=["npm","test"]',
        'runner=Jest; source=package.json#devDependencies.jest; command=["npm","exec","--","jest"]',
      ],
      runnerConstraintKinds: ['project-recommendation' as const, 'user-requirement' as const],
    };
    const policyRef = { ...priorPolicy.ref, digest: canonicalDigest(policyBody) };
    const policy = { ...priorPolicy, ref: policyRef, body: policyBody, sourceRefs: [...priorPolicy.sourceRefs, sourceRef] };
    const approval = { ...fixture.index.approvals.get('approval-1')!, candidateDigest: policyRef.digest };
    fixture.index.approvals.set(approval.id, approval);
    fixture.index.consumedApprovals.set(approval.id, canonicalDigest(approval));
    fixture.index.policies.set('policy-1:1', policy);
    const priorPlan = fixture.index.plans.get('plan-1:1')!;
    const planBody = {
      ...priorPlan.body, policyRef,
      constraintEvidence: policyBody.runnerConstraints.map((_, constraintIndex) => ({
        constraintIndex, sourceRefs: [sourceRef], explanation: 'Source-backed runner constraint.',
      })),
    };
    const planRef = { ...priorPlan.ref, digest: canonicalDigest(planBody) };
    fixture.index.plans.set('plan-1:1', { ...priorPlan, ref: planRef, body: planBody });
    fixture.index.active.set('chain-1', { policyRef, planRef });
    fixture.request.expectedPolicyRef = policyRef;
    fixture.request.expectedPlanRef = planRef;
    const execution = await createExecution(fixture);

    const result = await execution.run({ ...fixture.request, methodSourceRef: sourceRef });

    expect(result).toMatchObject({ ok: false, kind: 'needs-approval', code: 'project-method-not-approved' });
    expect(fixture.trace).not.toContain('execute');
    expect(fixture.events.some(event => event.type === 'contract/run-requested')).toBe(false);
  });

  it('classifies a nonzero automated assertion failure without a structured report as a true test failure', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({
      exitCode: 1,
      stdout: {
        text: 'FAIL tests/a.test.ts\nAssertionError: expected 1 to equal 2\nTests: 1 failed',
        truncated: false,
      },
    });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(assessmentFor(fixture, record.id)).toMatchObject({
      category: 'true-test-failure',
      failureObligationIds: ['obligation-tests'],
      caseCount: 1,
    });
  });

  it('classifies an explicit failed test count as a true failure without a structured report', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({
      exitCode: 1,
      stdout: { text: 'Tests: 1 failed', truncated: false },
    });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(assessmentFor(fixture, record.id)).toMatchObject({
      category: 'true-test-failure',
      failureObligationIds: ['obligation-tests'],
      caseCount: 1,
    });
  });

  it('does not infer a true failure from an arbitrary nonzero command', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({
      exitCode: 2,
      stderr: { text: 'usage: custom-runner [options]', truncated: false },
    });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(assessmentFor(fixture, record.id)).toMatchObject({
      category: 'unknown',
      failureObligationIds: [],
    });
  });

  it('does not infer a true failure from a generic runner configuration error', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({
      exitCode: 1,
      stderr: { text: 'Error: configuration missing', truncated: false },
    });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(assessmentFor(fixture, record.id)).toMatchObject({
      category: 'unknown',
      failureObligationIds: [],
    });
  });

  it('does not debit quality failures for generic FAIL text with a nonzero exit', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({
      exitCode: 1,
      stdout: { text: 'FAIL service initialization failed\n', truncated: false },
    });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(assessmentFor(fixture, record.id)).toMatchObject({ category: 'unknown', failureObligationIds: [] });
    expect([...fixture.index.failureLedger.values()]).toHaveLength(0);
  });

  it('does not treat generic FAIL text as a trusted RED assertion failure', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setTrustedEntry({
      action: 'red-capture',
      caller: { taskId: fixture.request.taskId, sessionId: 'system-session', role: 'system' },
    });
    fixture.setResult({ exitCode: 1, stdout: { text: 'FAIL dependency startup\n', truncated: false } });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run({
      ...fixture.request, requestId: 'request-red-generic-fail', origin: 'red-capture',
    }));

    expect(assessmentFor(fixture, record.id)).toMatchObject({ category: 'unknown', failureObligationIds: [] });
  });

  it('classifies an explicit assertion failure from trusted RED capture as expected-red', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setTrustedEntry({
      action: 'red-capture',
      caller: { taskId: fixture.request.taskId, sessionId: 'system-session', role: 'system' },
    });
    fixture.setResult({
      exitCode: 1,
      stdout: {
        text: 'FAIL tests/a.test.ts\nAssertionError: expected 1 to equal 2',
        truncated: false,
      },
    });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run({
      ...fixture.request,
      requestId: 'request-red-failure',
      origin: 'red-capture',
    }));

    expect(assessmentFor(fixture, record.id)).toMatchObject({
      category: 'expected-red',
      failureObligationIds: [],
    });
  });

  it.each([
    { label: 'explicit assertion', output: 'FAIL tests/a.test.ts\nAssertionError: expected 1 to equal 2' },
    { label: 'parsed failure summary', output: 'Tests  1 failed | 2 passed (3)' },
  ])('records $label RED without claiming unproven implementation chronology', async ({ output }) => {
    const fixture = createContractExecutionFixture();
    fixture.setTrustedEntry({
      action: 'red-capture',
      caller: { taskId: fixture.request.taskId, sessionId: 'system-session', role: 'system' },
    });
    fixture.setResult({ exitCode: 1, stdout: { text: output, truncated: false } });
    const execution = await createExecution(fixture);
    const record = runValue(await execution.run({
      ...fixture.request, requestId: 'request-red-order-unproven', origin: 'red-capture',
    }));
    const assessment = assessmentFor(fixture, record.id);
    expect(assessment).toMatchObject({ category: 'expected-red', failureObligationIds: [] });
    expect(assessment?.explanation).toMatch(/order.*not proven/i);
    expect(assessment?.explanation).not.toMatch(/failure before implementation/i);
  });

  it('先持久 run-requested 再启动；exit 0 无报告仍为 unknown，不声称通过', async () => {
    const fixture = createContractExecutionFixture();
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(fixture.trace.indexOf('contract/run-requested')).toBeLessThan(fixture.trace.indexOf('resolve'));
    expect(fixture.trace.indexOf('execute')).toBeLessThan(fixture.trace.indexOf('contract/run-checkpoint:running'));
    expect(fixture.trace.indexOf('contract/run-checkpoint:running')).toBeLessThan(fixture.trace.indexOf('result'));
    expect(record.process).toMatchObject({ exitCode: 0, signal: null, timedOut: false, aborted: false, infrastructureError: null });
    expect(record.stdout.complete).toBe(true);
    expect(assessmentFor(fixture, record.id)).toMatchObject({ category: 'unknown', caseCount: null });
    expect(fixture.index.runs.get(record.id)).toEqual(record);
  });

  it('declared runner 被拼进执行 argv，命令项不再 command not found', async () => {
    const fixture = createContractExecutionFixture();
    const active = fixture.index.active.get('chain-1')!;
    const priorPlan = fixture.index.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!;
    const body = {
      ...priorPlan.body,
      items: priorPlan.body.items.map(item => ({
        ...item, runner: 'pnpm', argv: ['lint'],
      })),
    };
    const planRef = { ...priorPlan.ref, digest: canonicalDigest(body) };
    fixture.index.plans.set(`${planRef.id}:${planRef.revision}`, { ...priorPlan, ref: planRef, body });
    fixture.index.active.set('chain-1', { ...active, planRef });
    fixture.request.expectedPlanRef = planRef;
    fixture.setResult({ stdout: { text: 'lint completed', truncated: false } });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(record.argv).toEqual(['pnpm', 'lint']);
    expect(fixture.lastResolve?.command).toBe("'pnpm' 'lint'");
  });

  it('argv 已自带 launcher 时不重复拼接 runner', async () => {
    const fixture = createContractExecutionFixture();
    const active = fixture.index.active.get('chain-1')!;
    const priorPlan = fixture.index.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!;
    const body = {
      ...priorPlan.body,
      items: priorPlan.body.items.map(item => ({
        ...item, runner: 'vitest', argv: ['pnpm', 'test:run', 'tests/x.test.js'],
      })),
    };
    const planRef = { ...priorPlan.ref, digest: canonicalDigest(body) };
    fixture.index.plans.set(`${planRef.id}:${planRef.revision}`, { ...priorPlan, ref: planRef, body });
    fixture.index.active.set('chain-1', { ...active, planRef });
    fixture.request.expectedPlanRef = planRef;
    fixture.setResult({ stdout: { text: 'Tests  2 passed (2)', truncated: false } });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(record.argv).toEqual(['pnpm', 'test:run', 'tests/x.test.js']);
    expect(fixture.lastResolve?.command).toBe("'pnpm' 'test:run' 'tests/x.test.js'");
  });

  it('keeps a package-manager test without a test report unknown', async () => {
    const fixture = createContractExecutionFixture();
    const active = fixture.index.active.get('chain-1')!;
    const priorPlan = fixture.index.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!;
    const body = {
      ...priorPlan.body,
      items: priorPlan.body.items.map(item => ({
        ...item, runner: 'pnpm', argv: ['test:run', '{testFiles}'],
      })),
    };
    const planRef = { ...priorPlan.ref, digest: canonicalDigest(body) };
    fixture.index.plans.set(`${planRef.id}:${planRef.revision}`, { ...priorPlan, ref: planRef, body });
    fixture.index.active.set('chain-1', { ...active, planRef });
    fixture.request.expectedPlanRef = planRef;
    fixture.setResult({ stdout: { text: 'command finished', truncated: false } });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(assessmentFor(fixture, record.id)).toMatchObject({ category: 'unknown', caseCount: null });
  });

  it('只将零用例报告归为 zero-tests，不把 exit 0 当作满足', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({ stdout: { text: 'Tests: 0 total', truncated: false } });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(assessmentFor(fixture, record.id)).toMatchObject({ category: 'zero-tests', caseCount: 0 });
    expect(record.process.exitCode).toBe(0);
  });

  it('exit 0 但全部跳过时保持 unknown，不合成通过', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({ stdout: { text: 'Tests  2 skipped (2)', truncated: false } });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    const assessment = assessmentFor(fixture, record.id);
    expect(assessment).toMatchObject({ category: 'unknown', producer: 'system-adapter' });
    expect(assessment!.explanation).toMatch(/skipped/i);
    expect([...fixture.index.failureLedger.values()]).toHaveLength(0);
  });

  it.each([
    'ok 1 - unavailable # SKIP dependency missing',
    'ok 1 - pending # TODO implementation pending',
    'not ok 1 - pending # TODO implementation pending',
  ])('keeps an all-skipped TAP execution unknown: %s', async (line) => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({ stdout: { text: `TAP version 13\n${line}\n1..1\n# tests 1\n`, truncated: false } });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(assessmentFor(fixture, record.id)).toMatchObject({ category: 'unknown', failureObligationIds: [] });
    expect([...fixture.index.failureLedger.values()]).toHaveLength(0);
  });

  it('does not debit a nonzero TAP run whose only result is TODO', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({
      exitCode: 1,
      stdout: { text: 'TAP version 13\nnot ok 1 - pending # TODO implementation pending\n1..1\n# tests 1\n', truncated: false },
    });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(assessmentFor(fixture, record.id)).toMatchObject({ category: 'unknown', failureObligationIds: [] });
  });

  it('keeps a passing report with a nonzero process exit unknown', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({ exitCode: 1, stdout: { text: 'Tests  1 passed (1)\n', truncated: false } });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(assessmentFor(fixture, record.id)).toMatchObject({ category: 'unknown', failureObligationIds: [] });
    expect(assessmentFor(fixture, record.id)?.explanation).toMatch(/conflict|inconsistent|nonzero/i);
    expect([...fixture.index.failureLedger.values()]).toHaveLength(0);
  });

  it.each([
    { exitCode: 1, output: 'Tests  1 failed | 2 passed (2)\n' },
    { exitCode: 0, output: 'Tests  1 failed | 2 passed (3)\n' },
  ])('keeps a conflicting failure report unknown and does not debit it: $output', async ({ exitCode, output }) => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({ exitCode, stdout: { text: output, truncated: false } });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(assessmentFor(fixture, record.id)).toMatchObject({ category: 'unknown', failureObligationIds: [] });
    expect(assessmentFor(fixture, record.id)?.explanation).toMatch(/conflict|inconsistent/i);
    expect([...fixture.index.failureLedger.values()]).toHaveLength(0);
  });

  it('exit 0 且报告缺失时保持 unknown，不把普通 FAIL 文字当成结论', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({
      stdout: { text: 'FAIL unrelated suite\nError: could not connect to the database\n', truncated: false },
    });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(assessmentFor(fixture, record.id)).toMatchObject({ category: 'unknown' });
    expect([...fixture.index.failureLedger.values()]).toHaveLength(0);
  });

  it('报告冲突时保持 unknown 并说明冲突，不记为质量失败', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({ stdout: { text: 'Tests  3 passed | 2 total', truncated: false } });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    const assessment = assessmentFor(fixture, record.id);
    expect(assessment).toMatchObject({ category: 'unknown' });
    expect(assessment!.explanation).toMatch(/conflict|inconsistent/i);
    expect([...fixture.index.failureLedger.values()]).toHaveLength(0);
  });

  it('runner 汇总声明用例失败时记为真实质量失败并进入失败账', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({
      exitCode: 1,
      stdout: { text: 'Tests  1 failed | 2 passed (3)', truncated: false },
    });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(assessmentFor(fixture, record.id)).toMatchObject({
      category: 'true-test-failure',
      failureObligationIds: ['obligation-tests'],
    });
  });

  it('保留 127 为运行器基础设施事实，不登记实现失败', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({ exitCode: 127, stdout: { text: 'command not found', truncated: false } });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(record.process).toMatchObject({ exitCode: 127, infrastructureError: null });
    expect(assessmentFor(fixture, record.id)).toMatchObject({ category: 'infrastructure', caseCount: null });
    expect([...fixture.index.failureLedger.values()]).toHaveLength(0);
  });

  it('D GREEN 第四次失败后仍可执行，第五次阻止自动再跑并要求人工决定', async () => {
    const fourth = createContractExecutionFixture();
    fourth.setFailureCount(4);
    const fourthExecution = await createExecution(fourth);
    expect((await fourthExecution.run(fourth.request)).ok).toBe(true);

    const fifth = createContractExecutionFixture();
    fifth.setFailureCount(5);
    const fifthExecution = await createExecution(fifth);
    const result = await fifthExecution.run(fifth.request);

    expect(result).toMatchObject({ ok: false, kind: 'needs-approval', code: 'green-failure-budget-exhausted' });
    expect(fifth.events).toHaveLength(0);
    expect(fifth.trace).not.toContain('execute');
  });

  it('uses the active V2 GREEN window after lifetime history reaches the original limit', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setFailureCount(5);
    const identity: RuntimeIdentity = {
      target: { kind: 'task', chainId: fixture.request.chainId, taskId: fixture.request.taskId },
      roundId: 'round-b', attemptId: 'attempt-b', sessionId: 'session-d',
    };
    fixture.setTrustedEntry({
      action: 'd-gate',
      caller: { ...fixture.caller, runtimeIdentity: identity },
    });
    fixture.setRuntimeGreenBudget({ count: 0, limit: 5 });
    const execution = await createExecution(fixture);

    const result = await execution.run(fixture.request);

    expect(result.ok).toBe(true);
    expect(fixture.guards[0]).toMatchObject({
      runtimeIdentity: identity,
      budgetSnapshot: [{ obligationId: 'obligation-tests', limit: 5, count: 0, reservedCount: 0 }],
    });
    expect(fixture.trace).toContain('execute');
  });

  it('fails closed when an adopted runtime attempt has no current GREEN quality window', async () => {
    const fixture = createContractExecutionFixture();
    const identity: RuntimeIdentity = {
      target: { kind: 'task', chainId: fixture.request.chainId, taskId: fixture.request.taskId },
      roundId: 'round-b', attemptId: 'attempt-b', sessionId: 'session-d',
    };
    fixture.setTrustedEntry({
      action: 'd-gate',
      caller: { ...fixture.caller, runtimeIdentity: identity },
    });
    const execution = await createExecution(fixture);

    const result = await execution.run(fixture.request);

    expect(result).toMatchObject({ ok: false, kind: 'needs-evidence', code: 'runtime-quality-window-unavailable' });
    expect(fixture.trace).not.toContain('execute');
    expect(fixture.events).toHaveLength(0);
  });

  it('does not start a GREEN when the last window slot is reserved by another request', async () => {
    const fixture = createContractExecutionFixture();
    const identity: RuntimeIdentity = {
      target: { kind: 'task', chainId: fixture.request.chainId, taskId: fixture.request.taskId },
      roundId: 'round-b', attemptId: 'attempt-b', sessionId: 'session-d',
    };
    fixture.setTrustedEntry({ action: 'd-gate', caller: { ...fixture.caller, runtimeIdentity: identity } });
    fixture.setRuntimeGreenBudget({ count: 4, limit: 5, reservedCount: 1 });
    const execution = await createExecution(fixture);

    const result = await execution.run(fixture.request);

    expect(result).toMatchObject({ ok: false, kind: 'needs-evidence', code: 'runtime-green-run-slots-reserved' });
    expect(fixture.trace).not.toContain('execute');
    expect(fixture.events).toHaveLength(0);
  });

  it('reports a slot reserved between preflight and commit as a recoverable runtime interruption', async () => {
    const fixture = createContractExecutionFixture();
    const identity: RuntimeIdentity = {
      target: { kind: 'task', chainId: fixture.request.chainId, taskId: fixture.request.taskId },
      roundId: 'round-b', attemptId: 'attempt-b', sessionId: 'session-d',
    };
    fixture.setTrustedEntry({ action: 'd-gate', caller: { ...fixture.caller, runtimeIdentity: identity } });
    fixture.setRuntimeGreenBudget({ count: 4, limit: 5, reservedCount: 0 });
    fixture.setRuntimeGreenBudgetAtNextRequest({ count: 4, limit: 5, reservedCount: 1 });
    const execution = await createExecution(fixture);

    const result = await execution.run(fixture.request);

    expect(result).toMatchObject({ ok: false, kind: 'needs-evidence', code: 'runtime-green-run-slots-reserved' });
    expect(fixture.guards).toMatchObject([{
      runtimeIdentity: identity,
      budgetSnapshot: [{ obligationId: 'obligation-tests', count: 4, limit: 5, reservedCount: 0 }],
    }]);
    expect(fixture.trace).not.toContain('execute');
    expect(fixture.events).toHaveLength(0);
  });

  it('rejects a retry while the fifth failure is unadmitted so it cannot execute a sixth time', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setFailureCount(4);
    const execution = await createExecution(fixture);
    const withinBudgetRun = runValue(await execution.run(fixture.request));
    expect(withinBudgetRun.process.exitCode).toBe(0);
    fixture.setFailureCount(5);
    const retriedRequest = { ...fixture.request, requestId: 'request-sixth-before-admission' };
    const retry = await execution.run(retriedRequest);

    expect(retry).toMatchObject({
      ok: false,
      kind: 'needs-approval',
      code: 'green-failure-budget-exhausted',
    });
    expect(fixture.trace.filter(entry => entry === 'execute')).toHaveLength(1);
  });

  it('refuses a sixth automatic GREEN once five admitted true failures are persisted', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setFailureCount(4);
    fixture.setResult({
      exitCode: 1,
      stdout: { text: 'Tests: 1 failed', truncated: false },
    });
    const execution = await createExecution(fixture);
    fixture.setFailureCount(5);
    const retry = await execution.run({ ...fixture.request, requestId: 'request-after-five-admissions' });

    expect(retry).toMatchObject({
      ok: false,
      kind: 'needs-approval',
      code: 'green-failure-budget-exhausted',
    });
    expect(fixture.trace).not.toContain('execute');
    expect(fixture.events).toHaveLength(0);
  });

  it('D 不能自报 red-capture 绕过第五次 GREEN 上限', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setFailureCount(5);
    const execution = await createExecution(fixture);
    const forgedRequest = { ...fixture.request, requestId: 'request-forged-red', origin: 'red-capture' as const };

    const result = await execution.run(forgedRequest);

    expect(result).toMatchObject({ ok: false, kind: 'needs-evidence', code: 'execution-origin-untrusted' });
    expect(fixture.events).toHaveLength(0);
    expect(fixture.trace).not.toContain('execute');
  });

  it('D 不能自报 dt-recheck 进入受控复核额度豁免', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setFailureCount(5);
    const execution = await createExecution(fixture);
    const forgedRequest = { ...fixture.request, requestId: 'request-forged-dt', origin: 'dt-recheck' as const };

    const result = await execution.run(forgedRequest);

    expect(result).toMatchObject({ ok: false, kind: 'needs-evidence', code: 'execution-origin-untrusted' });
    expect(fixture.events).toHaveLength(0);
    expect(fixture.trace).not.toContain('execute');
  });

  it('缺失可信执行入口时 fail-closed，不创建 run-requested', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setTrustedEntry(null);
    const execution = await createExecution(fixture);

    const result = await execution.run(fixture.request);

    expect(result).toMatchObject({ ok: false, kind: 'needs-evidence', code: 'execution-origin-untrusted' });
    expect(fixture.events).toHaveLength(0);
    expect(fixture.trace).not.toContain('execute');
  });

  it('可信 system red-capture 入口可产生 RED 记录且独立于 D GREEN 额度', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setFailureCount(5);
    fixture.setTrustedEntry({
      action: 'red-capture',
      caller: { taskId: fixture.request.taskId, sessionId: 'system-session', role: 'system' },
    });
    const execution = await createExecution(fixture);
    const request = { ...fixture.request, requestId: 'request-system-red', origin: 'red-capture' as const };

    const record = runValue(await execution.run(request));

    expect(record.origin).toBe('red-capture');
    expect(record.sessionId).toBe('system-session');
    expect(fixture.trace.filter(entry => entry === 'execute')).toHaveLength(1);
  });

  it('可信 DT 复核入口可执行且不计入 D GREEN 预算', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setFailureCount(5);
    fixture.setTrustedEntry({
      action: 'dt-recheck',
      caller: { taskId: fixture.request.taskId, sessionId: 'session-dt', role: 'dt' },
    });
    const execution = await createExecution(fixture);
    const request = { ...fixture.request, requestId: 'request-trusted-dt', origin: 'dt-recheck' as const };

    const record = runValue(await execution.run(request));

    expect(record.origin).toBe('dt-recheck');
    expect(record.sessionId).toBe('session-dt');
    expect(fixture.trace.filter(entry => entry === 'execute')).toHaveLength(1);
  });

  it('缺失已采纳失败上限时 fail-closed，不发出 run-requested', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setBudgetLimit(undefined);
    const execution = await createExecution(fixture);

    const result = await execution.run(fixture.request);

    expect(result).toMatchObject({ ok: false, kind: 'needs-evidence', code: 'green-failure-budget-unavailable' });
    expect(fixture.events).toHaveLength(0);
    expect(fixture.trace).not.toContain('execute');
  });

  it('缺失计划源 artifact 时不创建 run-requested', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setSourcesAvailable(false);
    fixture.setItemSourceRefs(['repo/analysis/source.md:10']);
    const execution = await createExecution(fixture);

    const result = await execution.run(fixture.request);

    expect(result).toMatchObject({ ok: false, kind: 'needs-evidence', code: 'plan-source-unavailable' });
    expect(result).toMatchObject({ nextAction: expect.stringMatching(/repoIndex=0.*analysis[/]source[.]md/) });
    expect(fixture.events).toHaveLength(0);
    expect(fixture.trace).not.toContain('execute');

    fixture.setSourcesAvailable(true);
    runValue(await execution.run({ ...fixture.request, requestId: 'source-restored' }));
    expect(fixture.trace.filter(entry => entry === 'execute')).toHaveLength(1);
  });

  it('工作区选择解析越界或与冻结选择不一致时拒绝命令', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setSelectionResult(['../outside.test.ts']);
    const execution = await createExecution(fixture);

    const result = await execution.run(fixture.request);

    expect(result).toMatchObject({ ok: false, kind: 'needs-evidence', code: 'selected-files-unverified' });
    expect(fixture.events).toHaveLength(0);
    expect(fixture.trace).not.toContain('execute');
  });

  it('输入清单 digest 不匹配时不开始执行', async () => {
    const fixture = createContractExecutionFixture();
    const repo: RepoBinding = { repoDir: '/repo', commonGitDir: '/repo/.git', baselineSha: null, targetBranch: 'main' };
    const before = codeState(repo, '/repo/.worktrees/feature', 'source-before');
    fixture.setSnapshots({ ...before, inputDigest: 'f'.repeat(64) }, before);
    const execution = await createExecution(fixture);

    const result = await execution.run(fixture.request);

    expect(result).toMatchObject({ ok: false, kind: 'needs-evidence', code: 'input-snapshot-incomplete' });
    expect(fixture.events).toHaveLength(0);
    expect(fixture.trace).not.toContain('execute');
  });

  it('marks the run stale when HEAD changes during execution', async () => {
    const fixture = createContractExecutionFixture();
    const before = codeState(
      { repoDir: '/repo', commonGitDir: '/repo/.git', baselineSha: null, targetBranch: 'main' },
      '/repo/.worktrees/feature',
      'source-before',
    );
    const after = { ...before, headSha: 'a'.repeat(40) };
    fixture.setSnapshots({ ...before, headSha: 'b'.repeat(40) }, after);
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(record.before.inputDigest).toBe(record.after.inputDigest);
    expect(record.before.headSha).not.toBe(record.after.headSha);
    expect(assessmentFor(fixture, record.id)?.category).toBe('stale');
    expect(fixture.trace.filter(entry => entry === 'execute')).toHaveLength(1);
  });

  it.each([0, 1])('records incomplete input coverage without certification or debit (exit: %s)', async exitCode => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({ exitCode, stdout: { text: exitCode ? 'Tests: 2 failed' : 'Tests: 2 passed', truncated: false } });
    const repo: RepoBinding = { repoDir: '/repo', commonGitDir: '/repo/.git', baselineSha: null, targetBranch: 'main' };
    const before = codeState(repo, '/repo/.worktrees/feature', 'source-before', 'partial');
    const after = codeState(repo, '/repo/.worktrees/feature', 'source-before', 'partial');
    fixture.setSnapshots(before, after);
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(record.before.inputCoverage).toBe('partial');
    expect(assessmentFor(fixture, record.id)).toMatchObject({ category: 'unknown', caseCount: 2, failureObligationIds: [] });
  });

  it('keeps a live request running when another execution instance receives the same request', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({ stdout: { text: 'Tests: 1 passed', truncated: false } });
    const release = fixture.holdResult();
    const original = await createExecution(fixture);
    const competing = await createExecution(fixture);
    const pending = original.run(fixture.request);
    try {
      await fixture.waitUntilResult();
      expect(await competing.run(fixture.request)).toMatchObject({ ok: false, code: 'run-request-active' });
      expect(fixture.index.pendingRuns.get(fixture.request.requestId)?.state).toBe('running');
    } finally {
      release();
      await pending;
    }
    const run = runValue(await pending);
    expect(runValue(await competing.run(fixture.request)).id).toBe(run.id);
    expect(fixture.trace.filter(entry => entry === 'execute')).toHaveLength(1);
  });

  it('run-requested CAS 核对预算快照，快照期间额度变化时不启动宿主', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setFailureCount(4);
    fixture.setSnapshotHook(phase => { if (phase === 'before') fixture.setFailureCount(5); });
    const execution = await createExecution(fixture);

    const result = await execution.run(fixture.request);

    expect(result).toMatchObject({ ok: false, kind: 'needs-evidence', code: 'run-request-cas-failed' });
    expect(fixture.events).toHaveLength(0);
    expect(fixture.trace).not.toContain('execute');
  });

  it.each([
    ['signal', { signal: 'SIGTERM' }],
    ['timeout', { timedOut: true }],
    ['abort', { aborted: true }],
  ] as const)('保存 %s 事实且不认证运行结果', async (_name, processFacts) => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({ exitCode: null, ...processFacts });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(record.process).toMatchObject({ ...processFacts });
    expect(assessmentFor(fixture, record.id)?.category).toBe('infrastructure');
  });

  it.each([false, true])('assesses the same complete spill on first write and recovery (recover: %s)', async recover => {
    const fixture = createContractExecutionFixture();
    const spillPath = '/host/spills/stdout.log';
    const report = 'Tests: 2 passed\n' + 'x'.repeat(80_000);
    fixture.setSpill(spillPath, report);
    fixture.setResult({ stdout: { text: 'tail', truncated: true, spillPath } });
    const execution = await createExecution(fixture);
    if (recover) fixture.setCommitFailure('contract/run-assessed');
    const result = await execution.run(fixture.request);
    if (recover) {
      expect(result).toMatchObject({ ok: false, code: 'run-assessment-cas-failed' });
      fixture.setCommitFailure(null);
    }
    const record = runValue(recover ? await execution.run(fixture.request) : result);
    expect(record.stdout.complete).toBe(true);
    expect(fixture.artifacts.output.get(`${record.id}/stdout`)).toBe(report);
    expect(assessmentFor(fixture, record.id)).toMatchObject({ category: 'satisfied', caseCount: 2 });
    expect(fixture.trace.filter(entry => entry === 'execute')).toHaveLength(1);
  });

  it('缺少 spill 时仅保存不完整尾部，并保持 unknown', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({ stdout: { text: 'truncated tail', truncated: true } });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(record.stdout.complete).toBe(false);
    expect(assessmentFor(fixture, record.id)?.category).toBe('unknown');
  });

  it('spill 路径失效时降级归档 inline 尾部并标为不完整', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({ stdout: { text: 'truncated tail', truncated: true, spillPath: '/missing/spill.log' } });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(record.stdout.complete).toBe(false);
    expect(fixture.artifacts.output.get(`${record.id}/stdout`)).toBe('truncated tail');
    expect(record.process.infrastructureError).toContain('spill unavailable');
  });

  it('result rejection 保存为 infrastructure，不吞异常或降级成通过', async () => {
    const fixture = createContractExecutionFixture();
    fixture.rejectResult('spawn projection failed');
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(record.process).toMatchObject({ exitCode: null, infrastructureError: 'spawn projection failed' });
    expect(record.stdout.complete).toBe(false);
    expect(assessmentFor(fixture, record.id)?.category).toBe('infrastructure');
  });

  it('原始流存档失败时记录 interrupted，之后不把缺证据运行当成成功', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setOutputStoreAvailable(false);
    const execution = await createExecution(fixture);

    const result = await execution.run(fixture.request);

    expect(result).toMatchObject({ ok: false, kind: 'technical-fault', code: 'run-output-unavailable' });
    expect(fixture.index.pendingRuns.get(fixture.request.requestId)?.state).toBe('interrupted');
    expect([...fixture.index.runs.values()]).toHaveLength(0);
    expect(fixture.trace.filter(entry => entry === 'execute')).toHaveLength(1);
  });

  it('只按活动计划逐 token quote；文件名含空格和 shell 元字符仍是单一 argv token', async () => {
    const fixture = createContractExecutionFixture();
    const execution = await createExecution(fixture);

    runValue(await execution.run(fixture.request));

    expect(fixture.lastResolve?.command).toBe(`'npm' 'test' '--' '${SELECTED_TEST_FILE.replaceAll("'", "'\\''")}'`);
  });

  it('调用后修改原请求不能改写已冻结的选择与命令', async () => {
    const fixture = createContractExecutionFixture();
    const mutableRequest = { ...fixture.request, selectedFiles: [...fixture.request.selectedFiles] };
    const execution = await createExecution(fixture);
    const runPromise = execution.run(mutableRequest);
    mutableRequest.selectedFiles[0] = 'tests/changed-after-request.test.ts';

    const record = runValue(await runPromise);

    expect(record.argv).toContain(SELECTED_TEST_FILE);
    expect(fixture.lastResolve?.command).toBe(`'npm' 'test' '--' '${SELECTED_TEST_FILE.replaceAll("'", "'\\''")}'`);
  });

  it('运行中受控输入改变后记录 stale，不认证为当前代码证据', async () => {
    const fixture = createContractExecutionFixture();
    const repo: RepoBinding = {
      repoDir: '/repo', commonGitDir: '/repo/.git', baselineSha: null, targetBranch: 'main',
    };
    const initial = codeState(repo, '/repo/.worktrees/feature', 'source-before');
    const changed = codeState(initial.repo, initial.worktreeDir, 'source-after');
    fixture.setSnapshots(initial, changed);
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(record.before.inputDigest).not.toBe(record.after.inputDigest);
    expect(assessmentFor(fixture, record.id)?.category).toBe('stale');
  });

  it('重复完成 requestId 返回原记录且不启动第二次宿主执行', async () => {
    const fixture = createContractExecutionFixture();
    const execution = await createExecution(fixture);

    const first = runValue(await execution.run(fixture.request));
    const second = runValue(await execution.run(fixture.request));

    expect(second).toEqual(first);
    expect(fixture.trace.filter(entry => entry === 'execute')).toHaveLength(1);
  });

  it('does not return a stale existing run for a repeated request ID', async () => {
    const fixture = createContractExecutionFixture();
    const before = codeState(
      { repoDir: '/repo', commonGitDir: '/repo/.git', baselineSha: null, targetBranch: 'main' },
      '/repo/.worktrees/feature',
      'source-before',
    );
    const changed = codeState(before.repo, before.worktreeDir, 'source-after');
    fixture.setSnapshots(before, changed);
    const execution = await createExecution(fixture);
    const first = runValue(await execution.run(fixture.request));
    expect(assessmentFor(fixture, first.id)?.category).toBe('stale');

    fixture.setSnapshots(changed, changed);
    const repeated = await execution.run(fixture.request);

    expect(repeated).toMatchObject({
      ok: false,
      kind: 'needs-evidence',
      code: 'existing-run-requires-new-request',
    });
    expect(fixture.trace.filter(entry => entry === 'execute')).toHaveLength(1);
    expect(fixture.index.runs.get(first.id)).toEqual(first);
  });

  it('obtains a fresh run under a new request ID after stale input is restored', async () => {
    const fixture = createContractExecutionFixture();
    const initial = codeState(
      { repoDir: '/repo', commonGitDir: '/repo/.git', baselineSha: null, targetBranch: 'main' },
      '/repo/.worktrees/feature',
      'source-before',
    );
    const changed = codeState(initial.repo, initial.worktreeDir, 'source-after');
    const restored = codeState(initial.repo, initial.worktreeDir, 'source-restored');
    fixture.setSnapshots(initial, changed);
    const execution = await createExecution(fixture);
    const stale = runValue(await execution.run(fixture.request));
    expect(assessmentFor(fixture, stale.id)?.category).toBe('stale');

    fixture.setSnapshots(restored, restored);
    const fresh = runValue(await execution.run({ ...fixture.request, requestId: 'request-fresh-generation' }));

    expect(fresh.id).not.toBe(stale.id);
    expect(fresh.requestId).toBe('request-fresh-generation');
    expect(assessmentFor(fixture, fresh.id)?.category).toBe('unknown');
    expect(fixture.index.runs.get(stale.id)).toEqual(stale);
    expect(fixture.trace.filter(entry => entry === 'execute')).toHaveLength(2);
  });

  it('allows a retry under the same request ID when the previous run failed before starting the host process', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setSnapshotHook(() => { throw new Error('snapshot unavailable'); });
    const execution = await createExecution(fixture);
    const preHost = await execution.run(fixture.request);
    expect(preHost).toMatchObject({
      ok: false,
      kind: 'technical-fault',
      code: 'execution-core-error',
    });
    expect(fixture.events).toHaveLength(0);
    expect(fixture.trace).not.toContain('execute');

    fixture.setSnapshotHook(null);
    const retry = runValue(await execution.run(fixture.request));

    expect(retry.requestId).toBe(fixture.request.requestId);
    expect(assessmentFor(fixture, retry.id)?.category).toBe('unknown');
    expect(fixture.trace.filter(entry => entry === 'execute')).toHaveLength(1);
  });

  it('keeps an interrupted same request non-reusable when the host finish is uncertain', async () => {
    const fixture = createContractExecutionFixture();
    fixture.seedPendingRun('interrupted');
    const execution = await createExecution(fixture);

    const retry = await execution.run(fixture.request);

    expect(retry).toMatchObject({
      ok: false,
      kind: 'technical-fault',
      code: 'run-interrupted',
    });
    expect(fixture.trace).not.toContain('execute');
  });

  it('records a completed infrastructure run, then obtains fresh evidence under a new generation after recovery', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({
      exitCode: null,
      infrastructureError: 'spawn projection failed',
    });
    const execution = await createExecution(fixture);

    const infrastructure = runValue(await execution.run(fixture.request));
    const infrastructureAssessment = assessmentFor(fixture, infrastructure.id);
    expect(infrastructureAssessment).toMatchObject({
      category: 'infrastructure',
      failureObligationIds: [],
    });
    expect([...fixture.index.failureLedger.values()]).toHaveLength(0);

    fixture.setResult({ exitCode: 0, infrastructureError: null });
    const recovered = runValue(await execution.run({
      ...fixture.request,
      requestId: 'request-recovered-generation',
    }));

    expect(recovered.id).not.toBe(infrastructure.id);
    expect(recovered.requestId).toBe('request-recovered-generation');
    expect(assessmentFor(fixture, recovered.id)?.category).toBe('unknown');
    expect(fixture.index.runs.get(infrastructure.id)).toEqual(infrastructure);
    expect(assessmentFor(fixture, infrastructure.id)).toEqual(infrastructureAssessment);
    expect([...fixture.index.failureLedger.values()]).toHaveLength(0);
    expect(fixture.trace.filter(entry => entry === 'execute')).toHaveLength(2);
  });

  it('returns a fresh-generation requirement for an identical completed infrastructure request', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({
      exitCode: null,
      infrastructureError: 'spawn projection failed',
    });
    const execution = await createExecution(fixture);
    const infrastructure = runValue(await execution.run(fixture.request));
    expect(assessmentFor(fixture, infrastructure.id)?.category).toBe('infrastructure');

    fixture.setResult({ exitCode: 0, infrastructureError: null });
    const retry = await execution.run(fixture.request);

    expect(retry).toMatchObject({
      ok: false,
      kind: 'needs-evidence',
      code: 'existing-run-requires-new-request',
    });
    expect(fixture.trace.filter(entry => entry === 'execute')).toHaveLength(1);
    expect(fixture.index.runs.get(infrastructure.id)).toEqual(infrastructure);
  });

  it('不同 session 不能借相同 requestId 读取已有运行记录', async () => {
    const fixture = createContractExecutionFixture();
    const execution = await createExecution(fixture);
    const recorded = runValue(await execution.run(fixture.request));
    fixture.setCaller({ taskId: fixture.request.taskId, sessionId: 'other-session', role: 'd' });

    const result = await execution.run(fixture.request);

    expect(result).toMatchObject({ ok: false, code: 'request-id-conflict' });
    expect(fixture.trace.filter(entry => entry === 'execute')).toHaveLength(1);
    expect(recorded.sessionId).toBe('session-d');
  });

  it.each(['same', 'different', 'revoked'] as const)('rechecks the %s caller when a run appears during worktree resolution', async scenario => {
    const fixture = createContractExecutionFixture();
    const initial = structuredClone(fixture.index);
    const recorded = runValue(await (await createExecution(fixture)).run(fixture.request));
    let reads = 0;
    fixture.dependencies.getIndex = async () => ++reads === 1 ? initial : fixture.index;
    if (scenario === 'different') fixture.setCaller({ ...fixture.caller, sessionId: 'other-session' });
    if (scenario === 'revoked') fixture.dependencies.resolveWorktree = async () => {
      fixture.setCaller(null);
      return recorded.before.worktreeDir;
    };
    const result = await (await createExecution(fixture)).run(fixture.request);
    if (scenario === 'same') expect(runValue(result)).toEqual(recorded);
    else {
      expect(result).toMatchObject({ ok: false, code: scenario === 'different' ? 'request-id-conflict' : 'execution-origin-untrusted' });
      expect(result).not.toHaveProperty('value');
    }
    expect(fixture.trace.filter(entry => entry === 'execute')).toHaveLength(1);
    expect(fixture.index.assessments.size).toBe(1);
  });

  it('不同 session 不能附着到相同 requestId 的运行中 promise', async () => {
    const fixture = createContractExecutionFixture();
    const release = fixture.holdResult();
    const execution = await createExecution(fixture);
    const ownerPromise = execution.run(fixture.request);
    await fixture.waitUntilResult();
    fixture.setCaller({ taskId: fixture.request.taskId, sessionId: 'other-session', role: 'd' });

    const duplicatePromise = execution.run(fixture.request);
    release();
    const duplicate = await duplicatePromise;

    expect(duplicate).toMatchObject({ ok: false, code: 'request-id-conflict' });
    expect(runValue(await ownerPromise).sessionId).toBe('session-d');
    expect(fixture.trace.filter(entry => entry === 'execute')).toHaveLength(1);
  });

  it('相同 request 并发调用共享同一宿主句柄与记录', async () => {
    const fixture = createContractExecutionFixture();
    const release = fixture.holdResult();
    const execution = await createExecution(fixture);
    const firstPromise = execution.run(fixture.request);
    await fixture.waitUntilResult();
    const secondPromise = execution.run(fixture.request);

    expect(fixture.trace.filter(entry => entry === 'execute')).toHaveLength(1);
    release();
    const [firstResult, secondResult] = await Promise.all([firstPromise, secondPromise]);

    expect(runValue(secondResult)).toEqual(runValue(firstResult));
    expect(fixture.trace.filter(entry => entry === 'result')).toHaveLength(1);
  });

  it('取消排队中的 task 后不在共享 worktree 上补启动第二个进程', async () => {
    const fixture = createContractExecutionFixture();
    const release = fixture.holdResult();
    const execution = await createExecution(fixture);
    const firstPromise = execution.run(fixture.request);
    await fixture.waitUntilResult();
    const queuedRequest = { ...fixture.request, requestId: 'request-queued', taskId: 'task-queued' };
    fixture.setCaller({ taskId: 'task-queued', sessionId: 'session-queued', role: 'd' });
    const queuedPromise = execution.run(queuedRequest);
    const cancelPromise = execution.cancelTask('task-queued');
    release();

    const first = runValue(await firstPromise);
    const queued = await queuedPromise;
    await cancelPromise;

    expect(first.process.exitCode).toBe(0);
    expect(queued).toMatchObject({ ok: false, kind: 'technical-fault', code: 'execution-canceled-before-start' });
    expect(fixture.trace.filter(entry => entry === 'execute')).toHaveLength(1);
  });

  it('重启后遇到 pending run 只记 interrupted/technical fault，不盲目重跑', async () => {
    const fixture = createContractExecutionFixture();
    fixture.seedPendingRun('running');
    const execution = await createExecution(fixture);

    const result = await execution.run(fixture.request);

    expect(result).toMatchObject({ ok: false, kind: 'technical-fault', code: 'run-interrupted' });
    expect(fixture.index.pendingRuns.get(fixture.request.requestId)?.state).toBe('interrupted');
    expect(fixture.trace).not.toContain('execute');
  });

  it('reconciles an interrupted pending run through trusted host result facts without rerunning it', async () => {
    const fixture = createContractExecutionFixture();
    fixture.seedPendingRun('interrupted');
    fixture.setTrustedEntry({
      action: 'd-gate',
      caller: {
        taskId: fixture.request.taskId, sessionId: 'session-d', role: 'd',
        runtimeIdentity: {
          target: { kind: 'task', chainId: fixture.request.chainId, taskId: fixture.request.taskId },
          roundId: 'round-reconciled', attemptId: 'attempt-reconciled', sessionId: 'session-d',
        },
      },
    });
    const execution = await createExecution(fixture);

    const result = await execution.reconcileInterruptedRun(fixture.request, {
      requestId: fixture.request.requestId,
      runId: 'reconciled-run',
      source: 'host-result',
      observedAt: 140,
      process: { exitCode: 0, signal: null, timedOut: false, aborted: false, infrastructureError: null },
      stdout: { text: 'custom checks finished', truncated: false },
      stderr: { text: '', truncated: false },
    });

    if (!result.ok) throw new Error(`unexpected reconciliation failure: ${result.kind}:${result.code}: ${result.nextAction}`);
    const run = result.value;
    expect(run).not.toBeNull();
    expect(fixture.index.runs.get('reconciled-run')).toEqual(run);
    expect(fixture.index.pendingRuns.get(fixture.request.requestId)?.state).toBe('interrupted');
    expect(fixture.trace).not.toContain('execute');
    expect(fixture.trace.filter(entry => entry === 'contract/run-reconciled')).toHaveLength(1);
    expect(assessmentFor(fixture, 'reconciled-run')).toMatchObject({ category: 'unknown' });

    const changed = await execution.reconcileInterruptedRun(fixture.request, {
      requestId: fixture.request.requestId,
      runId: 'reconciled-run',
      source: 'host-result',
      observedAt: 140,
      process: { exitCode: 1, signal: null, timedOut: false, aborted: false, infrastructureError: null },
      stdout: { text: 'FAIL', truncated: false },
      stderr: { text: '', truncated: false },
    });
    expect(changed).toMatchObject({ ok: false, kind: 'correctable', code: 'reconciliation-conflict' });
  });

  it('reconciles only with the real persisted window binding and refuses without one', async () => {
    const fixture = createContractExecutionFixture();
    fixture.seedPendingRun('interrupted');
    fixture.setTrustedEntry({
      action: 'd-gate',
      caller: {
        taskId: fixture.request.taskId, sessionId: 'session-d', role: 'd',
        runtimeIdentity: {
          target: { kind: 'task', chainId: fixture.request.chainId, taskId: fixture.request.taskId },
          roundId: 'round-reconciled', attemptId: 'attempt-reconciled', sessionId: 'session-d',
        },
      },
    });
    fixture.setReconciliationWindowIds(['window-real-a', 'window-real-b']);
    const execution = await createExecution(fixture);
    const observation = {
      requestId: fixture.request.requestId,
      runId: 'reconciled-bound-window',
      source: 'host-result' as const,
      observedAt: 140,
      process: { exitCode: 0, signal: null, timedOut: false, aborted: false, infrastructureError: null },
      stdout: { text: 'custom checks finished', truncated: false },
      stderr: { text: '', truncated: false },
    };
    const result = await execution.reconcileInterruptedRun(fixture.request, observation);
    if (!result.ok) throw new Error(`unexpected reconciliation failure: ${result.kind}:${result.code}: ${result.nextAction}`);
    expect(fixture.events.find(event => event.type === 'contract/run-reconciled')).toMatchObject({
      reconciliation: { windowIds: ['window-real-a', 'window-real-b'] },
    });

    const missing = createContractExecutionFixture();
    missing.seedPendingRun('interrupted');
    missing.setTrustedEntry(fixture.dependencies.trustedEntry ? await fixture.dependencies.trustedEntry() : null);
    missing.setReconciliationWindowIds(null);
    const missingExecution = await createExecution(missing);
    const denied = await missingExecution.reconcileInterruptedRun(missing.request, {
      ...observation,
      requestId: missing.request.requestId,
      runId: 'reconciled-missing-binding',
    });
    expect(denied).toMatchObject({ ok: false, kind: 'needs-evidence', code: 'reconciliation-runtime-binding-unavailable' });
    expect(missing.events.some(event => event.type === 'contract/run-reconciled')).toBe(false);
  });

  it.each([false, true])('keeps a reconciled run unknown even when its output reports passing tests (lost assessment: %s)', async lostAssessment => {
    const fixture = createContractExecutionFixture();
    fixture.seedPendingRun('interrupted');
    fixture.setTrustedEntry({
      action: 'd-gate',
      caller: {
        taskId: fixture.request.taskId, sessionId: 'session-d', role: 'd',
        runtimeIdentity: {
          target: { kind: 'task', chainId: fixture.request.chainId, taskId: fixture.request.taskId },
          roundId: 'round-reconciled', attemptId: 'attempt-reconciled', sessionId: 'session-d',
        },
      },
    });
    fixture.setReconciliationWindowIds(['window-real']);
    if (lostAssessment) fixture.setCommitFailure('contract/run-assessed');
    const execution = await createExecution(fixture);
    const result = await execution.reconcileInterruptedRun(fixture.request, {
      requestId: fixture.request.requestId,
      runId: 'reconciled-passing-output',
      source: 'host-result',
      observedAt: 140,
      process: { exitCode: 0, signal: null, timedOut: false, aborted: false, infrastructureError: null },
      stdout: { text: 'Tests: 3 passed', truncated: false },
      stderr: { text: '', truncated: false },
    });
    if (lostAssessment) {
      expect(result).toMatchObject({ ok: false, code: 'run-assessment-cas-failed' });
      expect(fixture.index.assessments.size).toBe(0);
      fixture.setCommitFailure(null);
      const restarted = await createExecution(fixture);
      expect(runValue(await restarted.run(fixture.request)).id).toBe('reconciled-passing-output');
    } else if (!result.ok) throw new Error(`unexpected reconciliation failure: ${result.kind}:${result.code}: ${result.nextAction}`);
    expect(fixture.trace).not.toContain('execute');
    expect(fixture.index.assessments.size).toBe(1);
    expect(assessmentFor(fixture, 'reconciled-passing-output')).toMatchObject({
      category: 'unknown',
      failureObligationIds: [],
      caseCount: null,
    });
  });

  it('recovers a recorded run whose assessment commit failed without rerunning the host', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({ stdout: { text: 'Tests: 1 passed', truncated: false } });
    fixture.setCommitFailure('contract/run-assessed');
    const execution = await createExecution(fixture);

    const first = await execution.run(fixture.request);

    expect(first).toMatchObject({ ok: false, kind: 'technical-fault', code: 'run-assessment-cas-failed' });
    expect(fixture.trace.filter(entry => entry === 'execute')).toHaveLength(1);
    expect([...fixture.index.runs.values()]).toHaveLength(1);
    expect([...fixture.index.assessments.values()]).toHaveLength(0);

    fixture.setCommitFailure(null);
    const recovered = runValue(await execution.run(fixture.request));

    expect(recovered.requestId).toBe(fixture.request.requestId);
    expect(fixture.trace.filter(entry => entry === 'execute')).toHaveLength(1);
    expect(assessmentFor(fixture, recovered.id)?.category).toBe('satisfied');
    expect([...fixture.index.assessments.values()]).toHaveLength(1);
  });

  it('refuses an adopted runtime reconciliation without the original persisted identity', async () => {
    const fixture = createContractExecutionFixture();
    fixture.seedPendingRun('interrupted');
    fixture.setTrustedEntry({
      action: 'd-gate',
      caller: { taskId: fixture.request.taskId, sessionId: 'session-d', role: 'd' },
    });
    const execution = await createExecution(fixture);

    const result = await execution.reconcileInterruptedRun(fixture.request, {
      requestId: fixture.request.requestId,
      runId: 'unbound-reconciled-run',
      source: 'host-result',
      observedAt: 140,
      process: { exitCode: 0, signal: null, timedOut: false, aborted: false, infrastructureError: null },
      stdout: { text: 'custom checks finished', truncated: false },
      stderr: { text: '', truncated: false },
    });

    expect(result).toMatchObject({
      ok: false,
      kind: 'needs-evidence',
      code: 'reconciliation-runtime-identity-unavailable',
    });
    expect(fixture.trace).not.toContain('execute');
    expect(fixture.trace).not.toContain('contract/run-reconciled');
    expect(fixture.index.runs.has('unbound-reconciled-run')).toBe(false);
  });

  it('closes an interrupted pending run without host observation as unknown and never certifies it', async () => {
    const fixture = createContractExecutionFixture();
    fixture.seedPendingRun('interrupted');
    fixture.setTrustedEntry({
      action: 'd-gate',
      caller: {
        taskId: fixture.request.taskId, sessionId: 'session-d', role: 'd',
        runtimeIdentity: {
          target: { kind: 'task', chainId: fixture.request.chainId, taskId: fixture.request.taskId },
          roundId: 'round-closed', attemptId: 'attempt-closed', sessionId: 'session-d',
        },
      },
    });
    const execution = await createExecution(fixture);

    const result = await execution.closeInterruptedRun(fixture.request);
    if (!result.ok) throw new Error(`unexpected close failure: ${result.kind}:${result.code}: ${result.nextAction}`);
    expect(fixture.trace).not.toContain('execute');
    expect(fixture.trace.filter(entry => entry === 'contract/run-reconciled')).toHaveLength(1);
    expect(result.value.process.infrastructureError).toMatch(/host result observation is unavailable/);
    expect(assessmentFor(fixture, result.value.id)).toMatchObject({
      category: 'unknown', failureObligationIds: [], caseCount: null,
    });
    expect(fixture.index.failureLedger.size).toBe(0);
    expect(fixture.events.find(event => event.type === 'contract/run-reconciled')).toMatchObject({
      reconciliation: { source: 'host-observation-lost' },
    });

    const again = await execution.closeInterruptedRun(fixture.request);
    expect(again).toMatchObject({ ok: false, kind: 'correctable', code: 'reconciliation-target-unavailable' });
    expect(fixture.trace.filter(entry => entry === 'contract/run-reconciled')).toHaveLength(1);
  });

  it('marks a running pending run interrupted before recording the lost-observation closure', async () => {
    const fixture = createContractExecutionFixture();
    fixture.seedPendingRun('running');
    fixture.setTrustedEntry({
      action: 'd-gate',
      caller: {
        taskId: fixture.request.taskId, sessionId: 'session-d', role: 'd',
        runtimeIdentity: {
          target: { kind: 'task', chainId: fixture.request.chainId, taskId: fixture.request.taskId },
          roundId: 'round-closed', attemptId: 'attempt-closed', sessionId: 'session-d',
        },
      },
    });
    const execution = await createExecution(fixture);

    const result = await execution.closeInterruptedRun(fixture.request);
    if (!result.ok) throw new Error(`unexpected close failure: ${result.kind}:${result.code}: ${result.nextAction}`);
    expect(fixture.trace).toContain('contract/run-checkpoint:interrupted');
    expect(fixture.trace.indexOf('contract/run-checkpoint:interrupted'))
      .toBeLessThan(fixture.trace.indexOf('contract/run-reconciled'));
    expect(fixture.trace).not.toContain('execute');
  });

  it('refuses to close an interrupted run without runtime identity or a persisted window binding', async () => {
    const missingIdentity = createContractExecutionFixture();
    missingIdentity.seedPendingRun('interrupted');
    const execution = await createExecution(missingIdentity);
    expect(await execution.closeInterruptedRun(missingIdentity.request)).toMatchObject({
      ok: false, kind: 'needs-evidence', code: 'reconciliation-runtime-identity-unavailable',
    });
    expect(missingIdentity.trace).not.toContain('contract/run-reconciled');

    const missingWindow = createContractExecutionFixture();
    missingWindow.seedPendingRun('interrupted');
    missingWindow.setTrustedEntry({
      action: 'd-gate',
      caller: {
        taskId: missingWindow.request.taskId, sessionId: 'session-d', role: 'd',
        runtimeIdentity: {
          target: { kind: 'task', chainId: missingWindow.request.chainId, taskId: missingWindow.request.taskId },
          roundId: 'round-closed', attemptId: 'attempt-closed', sessionId: 'session-d',
        },
      },
    });
    missingWindow.setReconciliationWindowIds(null);
    const blocked = await createExecution(missingWindow);
    expect(await blocked.closeInterruptedRun(missingWindow.request)).toMatchObject({
      ok: false, kind: 'needs-evidence', code: 'reconciliation-runtime-binding-unavailable',
    });
    expect(missingWindow.trace).not.toContain('contract/run-reconciled');
  });

  it('reconciles through the original persisted binding identity when the task continues on a new attempt', async () => {
    const fixture = createContractExecutionFixture();
    fixture.seedPendingRun('interrupted');
    const original = {
      target: { kind: 'task' as const, chainId: fixture.request.chainId, taskId: fixture.request.taskId },
      roundId: 'round-old', attemptId: 'attempt-old', sessionId: 'session-d',
    };
    fixture.setTrustedEntry({
      action: 'd-gate',
      caller: {
        taskId: fixture.request.taskId, sessionId: 'session-d', role: 'd',
        runtimeIdentity: {
          target: { kind: 'task', chainId: fixture.request.chainId, taskId: fixture.request.taskId },
          roundId: 'round-new', attemptId: 'attempt-new', sessionId: 'session-d',
        },
      },
    });
    fixture.dependencies.resolveReconciliationIdentity = async () => original;
    const execution = await createExecution(fixture);

    const result = await execution.reconcileInterruptedRun(fixture.request, {
      requestId: fixture.request.requestId,
      runId: 'reconciled-after-continue',
      source: 'host-result',
      observedAt: 140,
      process: { exitCode: 0, signal: null, timedOut: false, aborted: false, infrastructureError: null },
      stdout: { text: 'custom checks finished', truncated: false },
      stderr: { text: '', truncated: false },
    });
    if (!result.ok) throw new Error(`unexpected reconciliation failure: ${result.kind}:${result.code}: ${result.nextAction}`);
    expect(fixture.events.find(event => event.type === 'contract/run-reconciled')).toMatchObject({
      reconciliation: { runtimeIdentity: original },
    });
    expect(fixture.guards.at(-1)?.runtimeIdentity).toEqual(original);
  });

  it('dispose 取消自有 AbortSignal、终止并等待当前宿主结果后再返回', async () => {
    const fixture = createContractExecutionFixture();
    const release = fixture.holdResult();
    const execution = await createExecution(fixture);
    const runPromise = execution.run(fixture.request);
    await fixture.waitUntilResult();

    const disposePromise = execution.dispose();

    expect((fixture.lastResolve?.signal as AbortSignal | undefined)?.aborted).toBe(true);
    expect(fixture.trace).toContain('kill');
    release();
    await disposePromise;
    const record = runValue(await runPromise);

    expect(record.process.aborted).toBe(true);
    expect(assessmentFor(fixture, record.id)?.category).toBe('infrastructure');
    expect((await execution.run(fixture.request)).ok).toBe(false);
  });

  it('caller 缺失时拒绝，且不写请求事件或启动宿主', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setCaller(null);
    const execution = await createExecution(fixture);

    const result = await execution.run(fixture.request);

    expect(result).toMatchObject({ ok: false, kind: 'needs-evidence' });
    expect(fixture.events).toHaveLength(0);
    expect(fixture.trace).not.toContain('execute');
  });
});
