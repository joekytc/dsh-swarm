// tests/domain/gate-policy.test.ts
import { describe, expect, it } from 'vitest';
import {
  classifySkippedDeclaration, classifyTestFilesDeclaration, deriveGatePlan, resolveDiffBase, branchMatches,
  resolveGateVerdict, evaluateVerificationGate, type ExecutePlan, type GateRunFact, type VerificationGateFacts,
} from '../../src/domain/gate-policy.js';
import type { VerificationDeclarationV1 } from '../../src/domain/verification.js';

const base = { assignee: 'd', mode: 'execute', config: { enabled: true } };
const wt = { worktree_dir: '/wt/x' };

describe('classifySkippedDeclaration（④ 互证）', () => {
  it('diff 不可得 → 保守放行+警报', () => {
    expect(classifySkippedDeclaration(null)).toEqual({ action: 'allow-alarm', reason: expect.stringContaining('diff unavailable') });
  });
  it('diff 含测试文件 → bounce 改声明', () => {
    expect(classifySkippedDeclaration(['src/a.ts', 'tests/a.test.ts']))
      .toEqual({ action: 'bounce', reason: expect.stringContaining('改声明 tdd.test_files') });
  });
  it('无测试 + 含代码 → bounce tdd 先行', () => {
    expect(classifySkippedDeclaration(['src/a.ts', 'README.md']))
      .toEqual({ action: 'bounce', reason: expect.stringContaining('tdd 先行') });
  });
  it('无测试 + 纯文档/配置 → 放行+警报', () => {
    expect(classifySkippedDeclaration(['README.md', 'config.json']))
      .toEqual({ action: 'allow-alarm', reason: expect.stringContaining('pure docs/config') });
  });
});

describe('classifyTestFilesDeclaration（对称核验）', () => {
  it('diff 不可得 → allow-alarm（不再静默 proceed）', () => {
    expect(classifyTestFilesDeclaration(null))
      .toEqual({ action: 'allow-alarm', reason: expect.stringContaining('diff 基准不可得') });
  });
  it('diff 含测试变更 → proceed', () => {
    expect(classifyTestFilesDeclaration(['tests/a.test.ts'])).toEqual({ action: 'proceed' });
  });
  it('diff 零测试变更 → bounce（拿旧测试交差）', () => {
    expect(classifyTestFilesDeclaration(['src/a.ts']))
      .toEqual({ action: 'bounce', reason: expect.stringContaining('未包含测试文件') });
  });
});

describe('resolveDiffBase（body TARGET_BRANCH 解析）', () => {
  it('命中声明行', () => {
    expect(resolveDiffBase('第一行 TARGET_REPO=/repo\nTARGET_BRANCH=main 其他')).toBe('main');
  });
  it('缺失 → null', () => {
    expect(resolveDiffBase('no marker')).toBeNull();
  });
  it('upstreamBranch（规格卡字段）优先于 body 文本', () => {
    expect(resolveDiffBase('TARGET_BRANCH=bodyb', 'specb')).toBe('specb');
    expect(resolveDiffBase('no marker', 'specb')).toBe('specb');
  });
  it('upstreamBranch 缺失/null → 回落 body 解析（存量兼容）', () => {
    expect(resolveDiffBase('TARGET_BRANCH=main', null)).toBe('main');
    expect(resolveDiffBase('TARGET_BRANCH=main')).toBe('main');
    expect(resolveDiffBase('no marker', null)).toBeNull();
  });
  it('upstreamBranch 白名单拒坏值（旗标注入）→ 忽略并回落 body', () => {
    expect(resolveDiffBase('TARGET_BRANCH=main', '--upload-pack=/x')).toBe('main');
    expect(resolveDiffBase('no marker', '-oProxyCommand=x')).toBeNull();
    expect(resolveDiffBase('no marker', 'bad branch')).toBeNull();
  });
});

describe('deriveGatePlan（执行语义：前置门 → execute）', () => {
  const declared = { ...wt, tdd: { runner: 'go-unit', command: 'go test ./...', source: 'Makefile#test', test_files: ['internal/store/store_test.go'] } };
  const sourceOk = { ok: true };
  const plan = (over: Record<string, unknown>) => deriveGatePlan({
    ...base, handoff: { metadata: declared }, diffFiles: ['src/a.ts', 'tests/a.test.go'],
    sourceCheck: sourceOk, ...over,
  } as Parameters<typeof deriveGatePlan>[0]);

  it('gates disabled → silent-skip', () => {
    expect(deriveGatePlan({ ...base, config: { enabled: false }, handoff: { metadata: wt }, diffFiles: ['src/a.ts'] }))
      .toEqual({ kind: 'silent-skip', reason: 'gates disabled' });
  });
  it('非 D/execute → silent-skip', () => {
    expect(deriveGatePlan({ assignee: 'dt', mode: 'review-impl', config: { enabled: true }, handoff: { metadata: wt }, diffFiles: ['src/a.ts'] }))
      .toEqual({ kind: 'silent-skip', reason: 'not d/execute' });
  });
  it('旧卡无 worktree → silent-skip（兼容红线）', () => {
    expect(deriveGatePlan({ ...base, handoff: { metadata: {} }, diffFiles: ['src/a.ts'] }))
      .toEqual({ kind: 'silent-skip', reason: expect.stringContaining('legacy card') });
  });
  it('tdd.skipped + 纯文档 → alarm-skip 放行', () => {
    const r = deriveGatePlan({ ...base, handoff: { metadata: { ...wt, tdd: { skipped: { reason: 'docs' } } } }, diffFiles: ['README.md'] });
    expect(r.kind).toBe('alarm-skip');
  });
  it('tdd.skipped + 含代码 → bounce', () => {
    const r = deriveGatePlan({ ...base, handoff: { metadata: { ...wt, tdd: { skipped: { reason: 'docs' } } } }, diffFiles: ['src/a.ts'] });
    expect(r.kind).toBe('bounce');
  });
  it('T7 legacy 卡（无 command/source）→ alarm-skip 留痕放行（不执行、不失流也不 bounce）', () => {
    const r = deriveGatePlan({ ...base, handoff: { metadata: { ...wt, tdd: { test_files: ['tests/old.test.ts'] } } }, diffFiles: ['src/a.ts'] });
    expect(r).toEqual({ kind: 'alarm-skip', reason: expect.stringContaining('legacy 声明缺 tdd.command/source') });
  });
  it('无 tdd 声明（更老卡）→ alarm-skip（不回退到 bounce）', () => {
    expect(deriveGatePlan({ ...base, handoff: { metadata: wt }, diffFiles: ['src/a.ts'] }).kind).toBe('alarm-skip');
  });
  it('T1 命令含 shell 构造 → bounce（不可核验 + 注入面，未执行）', () => {
    const r = plan({ handoff: { metadata: { ...wt, tdd: { command: 'go test ./... && echo ok', source: 'Makefile#test' } } } });
    expect(r.kind).toBe('bounce');
    expect((r as { reason: string }).reason).toContain('不可核验');
    expect((r as { reason: string }).reason).toContain('拆成单条 argv 命令');
  });
  it('test_files 路径违规（含 .. 段/元字符）→ bounce', () => {
    expect(plan({ handoff: { metadata: { ...wt, tdd: { ...(declared.tdd as object), test_files: ['../esc.ts'] } } } }).kind).toBe('bounce');
    expect(plan({ handoff: { metadata: { ...wt, tdd: { ...(declared.tdd as object), test_files: ['a;git push'] } } } }).kind).toBe('bounce');
  });
  it('T2/T3 source 锚不成立 → bounce（理由=命令出处不可证实，带期望/实际）', () => {
    const r = plan({ sourceCheck: { ok: false, reason: "source 文件不可读：期望 /wt/x/Makefile（worktree /wt/x 内的 'Makefile'）" } });
    expect(r).toEqual({ kind: 'bounce', reason: expect.stringContaining('命令出处不可证实') });
    expect((r as { reason: string }).reason).toContain('/wt/x/Makefile');
  });
  it('source 核验事实缺失 → alarm-skip（不阻断、不执行）', () => {
    expect(plan({ sourceCheck: null }).kind).toBe('alarm-skip');
  });
  it('前置门全过 → execute：产出执行计划（命令/出处/runner/testFiles/workdir）', () => {
    expect(plan({})).toEqual({
      kind: 'execute',
      plan: {
        command: 'go test ./...', source: 'Makefile#test', runner: 'go-unit',
        testFiles: ['internal/store/store_test.go'], workdir: '/wt/x',
      },
    });
  });
  it('runner/test_files 缺省 → null（不阻断执行）', () => {
    const r = plan({ handoff: { metadata: { ...wt, tdd: { command: 'make test', source: 'Makefile#test' } } } });
    expect(r).toEqual({ kind: 'execute', plan: { command: 'make test', source: 'Makefile#test', runner: null, testFiles: null, workdir: '/wt/x' } });
  });
  it('diff 不可得不再阻断（仅 tdd.skipped 分支受影响）', () => {
    expect(plan({ diffFiles: null }).kind).toBe('execute');
  });
});

describe('evaluateVerificationGate（验证声明闸：一致性 + 基线 source + 禁自建）', () => {
  const declaration: VerificationDeclarationV1 = {
    version: 1, mode: 'command', command: 'go test ./...', source: 'Makefile#test',
    testFiles: ['tests/a.test.ts'], baselineRef: 'main', baselineSha: 'abc123',
  };
  const meta = (tdd: unknown) => ({ tdd }) as Record<string, unknown>;
  const aligned = { runner: 'go-unit', command: 'go test ./...', source: 'Makefile#test', test_files: ['tests/a.test.ts'] };
  const facts = (over: Partial<VerificationGateFacts> = {}): VerificationGateFacts => ({
    baselineSha: 'abc123',
    baselineFileExists: (p) => p === 'Makefile',
    baselineFileContains: (p, needle) => p === 'Makefile' && needle === 'go test ./...',
    diff: [{ status: 'M', path: 'src/a.ts' }, { status: 'A', path: 'tests/a.test.ts' }],
    ...over,
  });

  it('旧链无声明 → ok + alarm-skip:verification-missing（不阻断）', () => {
    expect(evaluateVerificationGate(null, meta(aligned), facts())).toEqual({ ok: true, alarms: ['alarm-skip:verification-missing'] });
  });

  it('command 声明与 tdd 逐字一致 + 基线 source 成立 → ok', () => {
    expect(evaluateVerificationGate(declaration, meta(aligned), facts())).toEqual({ ok: true, alarms: [] });
  });

  it('命令不一致 → bounce（带期望与实际）', () => {
    const r = evaluateVerificationGate(declaration, meta({ ...aligned, command: 'npm test' }), facts());
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('go test ./...');
    expect(r.reason).toContain('npm test');
  });

  it('source 不一致 → bounce', () => {
    expect(evaluateVerificationGate(declaration, meta({ ...aligned, source: 'package.json#scripts.test' }), facts()).ok).toBe(false);
  });

  it('baselineSha 为空 → bounce（command 必须有基线）', () => {
    expect(evaluateVerificationGate(declaration, meta(aligned), facts({ baselineSha: null })).ok).toBe(false);
  });

  it('source 文件在基线不存在 → bounce', () => {
    const r = evaluateVerificationGate(declaration, meta(aligned), facts({ baselineFileExists: () => false }));
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('Makefile');
  });

  it('基线内容不含命令/脚本名 → bounce', () => {
    expect(evaluateVerificationGate(declaration, meta(aligned), facts({ baselineFileContains: () => false })).ok).toBe(false);
  });

  it('test_files 未出现在当前 diff/worktree → bounce', () => {
    const r = evaluateVerificationGate(declaration, meta(aligned), facts({ diff: [{ status: 'M', path: 'src/a.ts' }] }));
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('tests/a.test.ts');
  });

  it('既有 runner 下新增测试文件（基线不存在）→ 通过', () => {
    const decl = { ...declaration, testFiles: ['tests/new.test.ts'] };
    const r = evaluateVerificationGate(decl, meta({ ...aligned, test_files: ['tests/new.test.ts'] }),
      facts({ diff: [{ status: 'A', path: 'tests/new.test.ts' }] }));
    expect(r).toEqual({ ok: true, alarms: [] });
  });

  it('新增依赖锁文件 / runner 配置 → bounce', () => {
    for (const path of ['package-lock.json', 'vitest.config.ts', 'pnpm-lock.yaml']) {
      const r = evaluateVerificationGate(declaration, meta(aligned), facts({ diff: [{ status: 'A', path }, { status: 'A', path: 'tests/a.test.ts' }] }));
      expect(r.ok, path).toBe(false);
    }
  });

  it('新增 Makefile 且基线无对应 source → bounce', () => {
    const r = evaluateVerificationGate(declaration, meta(aligned), facts({
      baselineFileExists: () => false, diff: [{ status: 'A', path: 'Makefile' }],
    }));
    expect(r.ok).toBe(false);
  });

  it('修改既有 package.json 但不引入新依赖/脚本 → 允许', () => {
    const r = evaluateVerificationGate(declaration, meta(aligned), facts({ diff: [{ status: 'M', path: 'package.json' }, { status: 'A', path: 'tests/a.test.ts' }] }));
    expect(r.ok).toBe(true);
  });

  it('manual 声明：reason 匹配 + skipped → ok；无 skipped 或 reason 不等 → bounce', () => {
    const manual: VerificationDeclarationV1 = { version: 1, mode: 'manual', reason: '无验证设施', manual: ['人工核对'] };
    expect(evaluateVerificationGate(manual, meta({ skipped: { reason: '无验证设施' } }), facts({ baselineSha: 'abc123' })))
      .toEqual({ ok: true, alarms: [] });
    expect(evaluateVerificationGate(manual, meta({}), facts()).ok).toBe(false);
    const mismatch = evaluateVerificationGate(manual, meta({ skipped: { reason: '其他原因' } }), facts());
    expect(mismatch.ok).toBe(false);
    expect(mismatch.reason).toContain('无验证设施');
  });

  it('manual 基线不可解析 → ok + alarm-skip:baseline-unresolved', () => {
    const manual: VerificationDeclarationV1 = { version: 1, mode: 'manual', reason: '无验证设施', manual: ['人工核对'] };
    expect(evaluateVerificationGate(manual, meta({ skipped: { reason: '无验证设施' } }), facts({ baselineSha: null })))
      .toEqual({ ok: true, alarms: ['alarm-skip:baseline-unresolved'] });
  });

  it('manual 新增基建 → bounce', () => {
    const manual: VerificationDeclarationV1 = { version: 1, mode: 'manual', reason: '无验证设施', manual: ['人工核对'] };
    for (const path of ['package.json', 'Makefile', 'tests/harness/verify.py']) {
      const r = evaluateVerificationGate(manual, meta({ skipped: { reason: '无验证设施' } }), facts({ diff: [{ status: 'A', path }] }));
      if (path === 'tests/harness/verify.py') expect(r.ok, path).toBe(true);
      else expect(r.ok, path).toBe(false);
    }
  });

  it('闸不执行命令：纯函数只消费事实（无 spawn 依赖）', () => {
    const r = evaluateVerificationGate(declaration, meta(aligned), facts());
    expect(Object.keys(r).sort()).toEqual(['alarms', 'ok']);
  });
});

describe('resolveGateVerdict（执行闸裁决：三态映射）', () => {
  const plan: ExecutePlan = {
    command: 'go test ./...', source: 'Makefile#test', runner: 'go-unit',
    testFiles: ['internal/store/store_test.go'], workdir: '/wt/x',
  };
  const hooks = { sessionTrace: 'session-evidence: hit-ok (kbn-t1 seq 12)', workspaceDelta: '被跟踪文件变更 Makefile' };
  const withHooks = (h: typeof hooks | undefined) => (h === undefined ? {} : { hooks: h });
  const fact = (over: Partial<GateRunFact> = {}): GateRunFact => ({
    kind: 'pass', reason: '退出码 0 且输出无失败标记', exitCode: 0, signal: null, timedOut: false,
    durationMs: 42, outputTail: 'ok  \tproject\t0.31s', ...over,
  });

  it('run=null（执行器不可用/未执行）→ skipped 留痕放行', () => {
    expect(resolveGateVerdict({ plan, run: null })).toEqual({ skipped: true, reason: '执行器不可用/未执行——留痕放行' });
    expect(resolveGateVerdict({ plan, run: null, ...withHooks(hooks) })).toEqual({ skipped: true, reason: '执行器不可用/未执行——留痕放行' });
  });
  it('env（环境类）→ skipped：理由带原因且明示不计 D 的账', () => {
    const run = fact({ kind: 'env', reason: '命令超时被杀（环境类：不计 D 的账）', exitCode: null, timedOut: true, outputTail: '' });
    const r = resolveGateVerdict({ plan, run, ...withHooks(hooks) });
    expect(r).toEqual({ skipped: true, reason: '环境类：命令超时被杀（环境类：不计 D 的账）——不计 D 的账，留痕放行' });
  });
  it('fail → ok:false：detail 含命令 / 退出码 / 判据理由 / 输出尾部', () => {
    const run = fact({ kind: 'fail', reason: '退出码非 0：1', exitCode: 1, durationMs: 7, outputTail: 'FAIL internal/store\n[exit code: 1]' });
    const r = resolveGateVerdict({ plan, run, ...withHooks(hooks) });
    expect(r).toMatchObject({ ok: false });
    const detail = (r as { ok: false; detail: string }).detail;
    expect(detail).toContain('go test ./...');
    expect(detail).toContain('退出码 1');
    expect(detail).toContain('退出码非 0：1');
    expect(detail).toContain('FAIL internal/store');
    expect(detail).toContain('工作区告警：被跟踪文件变更 Makefile');
  });
  it('fail 带信号（无退出码）→ detail 含信号名', () => {
    const run = fact({ kind: 'fail', reason: '无退出码（进程被信号杀死：SIGKILL）', exitCode: null, signal: 'SIGKILL', outputTail: 'killed' });
    const detail = (resolveGateVerdict({ plan, run }) as { detail: string }).detail;
    expect(detail).toContain('退出码 null');
    expect(detail).toContain('SIGKILL');
  });
  it('pass → ok:true：detail 含命令 / 退出码 0 / 日志闸留痕与工作区告警', () => {
    const r = resolveGateVerdict({ plan, run: fact(), ...withHooks(hooks) });
    expect(r).toMatchObject({ ok: true });
    const detail = (r as { ok: true; detail: string }).detail;
    expect(detail).toContain('go test ./...');
    expect(detail).toContain('退出码 0');
    expect(detail).toContain('session-evidence: hit-ok (kbn-t1 seq 12)');
    expect(detail).toContain('工作区告警：被跟踪文件变更 Makefile');
  });
  it('无 hooks → detail 显式写 session-evidence: unavailable（留痕缺省，不影响判定）', () => {
    expect((resolveGateVerdict({ plan, run: fact() }) as { detail: string }).detail).toContain('session-evidence: unavailable');
  });
  it('矩阵：四种执行事实 ×（有/无 hooks）——日志闸留痕绝不改变裁决', () => {
    const facts: Array<{ run: GateRunFact | null; expect: 'skipped' | 'fail' | 'pass' }> = [
      { run: null, expect: 'skipped' },
      { run: fact({ kind: 'env', reason: '执行器异常（spawn ENOENT）', exitCode: null }), expect: 'skipped' },
      { run: fact({ kind: 'fail', reason: '退出码非 0：2', exitCode: 2, outputTail: 'FAIL' }), expect: 'fail' },
      { run: fact(), expect: 'pass' },
    ];
    for (const h of [undefined, hooks]) {
      for (const { run, expect: want } of facts) {
        const r = resolveGateVerdict({ plan, run, ...withHooks(h) });
        if (want === 'skipped') expect(r).toHaveProperty('skipped', true);
        else expect(r).toMatchObject({ ok: want === 'pass' });
      }
    }
  });
  it('日志闸命中/缺失（hit-failed/none）只进 detail：verdict 仍由执行结果决定', () => {
    const pass = fact();
    const hitFailed = resolveGateVerdict({ plan, run: pass, hooks: { sessionTrace: 'session-evidence: hit-failed (kbn-t1 seq 12)' } });
    const none = resolveGateVerdict({ plan, run: pass, hooks: { sessionTrace: 'session-evidence: none' } });
    expect(hitFailed).toMatchObject({ ok: true });
    expect(none).toMatchObject({ ok: true });
    expect((hitFailed as { detail: string }).detail).toContain('session-evidence: hit-failed');
    expect((none as { detail: string }).detail).toContain('session-evidence: none');
  });
});

describe('branchMatches（⑦ 保留函数）', () => {
  it('真值表', () => {
    expect(branchMatches('feature/x', 'feature/x')).toBe(true);
    expect(branchMatches('main', 'feature/x')).toBe(false);
    expect(branchMatches(null, 'feature/x')).toBe(false);
    expect(branchMatches('feature/x', '')).toBe(false);
  });
});
