import { describe, expect, it } from 'vitest';
import type { OperationResult, RepoBinding, RunRecord } from '../../src/domain/execution-contract.js';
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

describe('ContractExecution', () => {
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

  it('只将零用例报告归为 zero-tests，不把 exit 0 当作满足', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({ stdout: { text: 'Tests: 0 total', truncated: false } });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(assessmentFor(fixture, record.id)).toMatchObject({ category: 'zero-tests', caseCount: 0 });
    expect(record.process.exitCode).toBe(0);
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
    const execution = await createExecution(fixture);

    const result = await execution.run(fixture.request);

    expect(result).toMatchObject({ ok: false, kind: 'needs-evidence', code: 'plan-source-unavailable' });
    expect(fixture.events).toHaveLength(0);
    expect(fixture.trace).not.toContain('execute');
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

  it('partial input coverage can record a run but never upgrades an explicit report to acceptance', async () => {
    const fixture = createContractExecutionFixture();
    fixture.setResult({ stdout: { text: 'Tests: 2 passed', truncated: false } });
    const repo: RepoBinding = { repoDir: '/repo', commonGitDir: '/repo/.git', baselineSha: null, targetBranch: 'main' };
    const before = codeState(repo, '/repo/.worktrees/feature', 'source-before', 'partial');
    const after = codeState(repo, '/repo/.worktrees/feature', 'source-before', 'partial');
    fixture.setSnapshots(before, after);
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(record.before.inputCoverage).toBe('partial');
    expect(assessmentFor(fixture, record.id)).toMatchObject({ category: 'unknown', caseCount: 2 });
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

  it('保存可复制的完整 spill，同时保留裁尾 inline 不构成报告结论', async () => {
    const fixture = createContractExecutionFixture();
    const spillPath = '/host/spills/stdout.log';
    fixture.setSpill(spillPath, 'complete report: Tests: 2 passed\n');
    fixture.setResult({ stdout: { text: 'tail', truncated: true, spillPath } });
    const execution = await createExecution(fixture);

    const record = runValue(await execution.run(fixture.request));

    expect(record.stdout.complete).toBe(true);
    expect(fixture.artifacts.output.get(`${record.id}/stdout`)).toBe('complete report: Tests: 2 passed\n');
    expect(assessmentFor(fixture, record.id)).toMatchObject({ category: 'unknown', caseCount: null });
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
