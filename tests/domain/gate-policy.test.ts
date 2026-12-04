// tests/domain/gate-policy.test.ts
import { describe, expect, it } from 'vitest';
import {
  classifySkippedDeclaration, classifyTestFilesDeclaration, deriveGatePlan, resolveDiffBase, branchMatches,
  resolveGateVerdict, evaluateTddGate, type ExecutePlan, type GateRunFact, type TddGateFacts,
} from '../../src/domain/gate-policy.js';
import type { TddPlanV1 } from '../../src/domain/tdd-plan.js';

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

describe('evaluateTddGate（TDD 计划闸：一致性 + 基线 source + 禁自建）', () => {
  const plan: TddPlanV1 = {
    version: 1,
    mode: 'tdd',
    existingRunner: {
      runner: 'go-unit', command: ['go', 'test', './...'], source: 'Makefile#test',
      testPattern: ['tests/**/*.test.ts'], evidence: ['Makefile#test'],
    },
  };
  const meta = (tdd: unknown) => ({ commit_hash: 'commit-impl', tdd }) as Record<string, unknown>;
  const aligned = {
    runner: 'go-unit', command: 'go test ./...', source: 'Makefile#test', test_files: ['tests/a.test.ts'],
    red: { commit: 'commit-impl', exit: 1, output: 'FAIL tests/a.test.ts' },
    green: { exit: 0 },
  };
  const facts = (over: Partial<TddGateFacts> = {}): TddGateFacts => ({
    baselineSha: 'abc123',
    baselineFileExists: (p) => p === 'Makefile',
    baselineFileContains: (p, needle) => p === 'Makefile' && needle === 'go test ./...',
    diff: [{ status: 'M', path: 'src/a.ts' }, { status: 'A', path: 'tests/a.test.ts' }],
    baselineFileContent: (p) => (p === 'package.json' ? '{"name":"x"}' : null),
    currentFileContent: (p) => (p === 'package.json' ? '{"name":"x"}' : null),
    isAncestor: (a, b) => a === b || (a === 'commit-red' && b === 'commit-impl'),
    ...over,
  });

  it('旧链无计划 → ok + alarm-skip:tdd-plan-missing（不阻断）', () => {
    expect(evaluateTddGate(null, meta(aligned), facts())).toEqual({ ok: true, alarms: ['alarm-skip:tdd-plan-missing'] });
  });

  it('计划与 tdd 逐字一致 + 基线 source 成立 → ok', () => {
    expect(evaluateTddGate(plan, meta(aligned), facts())).toEqual({ ok: true, alarms: [] });
  });

  it('agent 上报的命令/source 文本不同不改变冻结计划；执行层使用冻结命令', () => {
    const r = evaluateTddGate(plan, meta({ ...aligned, command: 'go test -count=1 ./...', source: 'go.mod#module' }), facts());
    expect(r).toEqual({ ok: true, alarms: [] });
  });

  it('runner/command/source 的 agent 回报不参与授权；系统以冻结计划执行并回填规范值', () => {
    const r = evaluateTddGate(plan, meta({ ...aligned, runner: 'vitest' }), facts());
    expect(r).toEqual({ ok: true, alarms: [] });
  });

  it('显式测试文件超出冻结范围要求用户确认修订', () => {
    const scoped: TddPlanV1 = {
      version: 1, mode: 'tdd',
      existingRunner: {
        runner: 'vitest', command: ['pnpm', 'vitest', 'run', 'tests/a.test.ts'], source: 'package.json#vitest',
        testPattern: ['tests/**/*.test.ts'], evidence: ['package.json#vitest'],
      },
    };
    const r = evaluateTddGate(scoped, meta({ ...aligned, runner: 'vitest', test_files: ['tests/b.test.ts'] }), facts({
      baselineFileExists: () => true,
      baselineFileContains: () => true,
      baselineFileContent: (p) => (p === 'package.json' ? '{"devDependencies":{"vitest":"^3"}}' : null),
      currentFileContent: (p) => (p === 'package.json' ? '{"devDependencies":{"vitest":"^3"}}' : null),
    }));
    expect(r.ok).toBe(false);
    expect(r.classification).toBe('plan-review-required');
    expect(r.reason).toContain('tests/a.test.ts');
    expect(r.reason).toContain('tests/b.test.ts');
  });

  it('GREEN 由系统实跑结果裁决，不要求 agent 自报 green.exit', () => {
    const { green: _green, ...withoutGreen } = aligned;
    expect(evaluateTddGate(plan, meta(withoutGreen), facts())).toEqual({ ok: true, alarms: [] });
  });

  it('existingRunner 无基线 → bounce', () => {
    expect(evaluateTddGate(plan, meta(aligned), facts({ baselineSha: null })).ok).toBe(false);
  });

  it('source 文件在基线不存在 → bounce', () => {
    const r = evaluateTddGate(plan, meta(aligned), facts({ baselineFileExists: () => false }));
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('Makefile');
  });

  it('基线内容不含命令/脚本名 → bounce', () => {
    expect(evaluateTddGate(plan, meta(aligned), facts({ baselineFileContains: () => false })).ok).toBe(false);
  });

  it('package.json 锚指向含冒号的 scripts 单键 → 放行（结构化解析，不靠裸文本包含）', () => {
    const colonScript: TddPlanV1 = {
      version: 1, mode: 'tdd',
      existingRunner: {
        runner: 'Vitest', command: ['pnpm', 'test:run'], source: 'package.json#scripts.test:run',
        testPattern: ['tests/**/*.test.js'], evidence: ['package.json#scripts.test:run'],
      },
    };
    const manifest = JSON.stringify({
      name: 'x',
      scripts: { test: 'vitest', 'test:run': 'vitest run' },
    });
    const colonFacts = (over: Partial<TddGateFacts> = {}): TddGateFacts => facts({
      baselineFileExists: (p) => p === 'package.json',
      baselineFileContains: () => false,
      baselineFileContent: (p) => (p === 'package.json' ? manifest : null),
      currentFileContent: (p) => (p === 'package.json' ? manifest : null),
      ...over,
    });
    const alignedColon = {
      runner: 'Vitest', command: 'pnpm test:run', source: 'package.json#scripts.test:run',
      test_files: ['tests/a.test.js'],
      red: { commit: 'commit-impl', exit: 1, output: 'FAIL tests/a.test.js' },
      green: { exit: 0 },
    };
    expect(evaluateTddGate(colonScript, meta(alignedColon), colonFacts())).toEqual({ ok: true, alarms: [] });
  });

  it('package.json 锚命中含冒号脚本键但命令没调用该脚本 → bounce（锚与命令必须对账）', () => {
    const colonScript: TddPlanV1 = {
      version: 1, mode: 'tdd',
      existingRunner: {
        runner: 'Vitest', command: ['pnpm', 'other:run'], source: 'package.json#scripts.test:run',
        testPattern: ['tests/**/*.test.js'], evidence: ['package.json#scripts.test:run'],
      },
    };
    const manifest = JSON.stringify({
      name: 'x',
      scripts: { test: 'vitest', 'test:run': 'vitest run' },
    });
    const r = evaluateTddGate(colonScript, meta({
      runner: 'Vitest', command: 'pnpm other:run', source: 'package.json#scripts.test:run',
      test_files: ['tests/a.test.js'],
      red: { commit: 'commit-impl', exit: 1, output: 'FAIL' },
      green: { exit: 0 },
    }), facts({
      baselineFileExists: (p) => p === 'package.json',
      baselineFileContains: () => false,
      baselineFileContent: (p) => (p === 'package.json' ? manifest : null),
      currentFileContent: (p) => (p === 'package.json' ? manifest : null),
    }));
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('scripts.test:run');
  });

  it('package.json 锚在基线 manifest 里不存在 → 仍 bounce（结构化解析不放水）', () => {
    const colonScript: TddPlanV1 = {
      version: 1, mode: 'tdd',
      existingRunner: {
        runner: 'Vitest', command: ['pnpm', 'test:run'], source: 'package.json#scripts.missing:run',
        testPattern: ['tests/**/*.test.js'], evidence: ['package.json#scripts.missing:run'],
      },
    };
    const manifest = JSON.stringify({
      name: 'x',
      scripts: { test: 'vitest', 'test:run': 'vitest run' },
    });
    const r = evaluateTddGate(colonScript, meta({
      runner: 'Vitest', command: 'pnpm test:run', source: 'package.json#scripts.missing:run',
      test_files: ['tests/a.test.js'],
      red: { commit: 'commit-impl', exit: 1, output: 'FAIL' },
      green: { exit: 0 },
    }), facts({
      baselineFileExists: (p) => p === 'package.json',
      baselineFileContains: () => false,
      baselineFileContent: (p) => (p === 'package.json' ? manifest : null),
      currentFileContent: (p) => (p === 'package.json' ? manifest : null),
    }));
    expect(r.ok).toBe(false);
  });

  it('package.json 锚不存在时即使命令文本出现在别处也 fail-closed', () => {
    const bad: TddPlanV1 = {
      version: 1, mode: 'tdd',
      existingRunner: {
        runner: 'Vitest', command: ['pnpm', 'test:run'], source: 'package.json#scripts.missing:run',
        testPattern: ['tests/**/*.test.js'], evidence: ['package.json#scripts.missing:run'],
      },
    };
    const manifest = JSON.stringify({ name: 'x', scripts: { 'test:run': 'vitest run' } });
    const r = evaluateTddGate(bad, meta({
      runner: 'Vitest', command: 'pnpm test:run', source: 'package.json#scripts.missing:run',
      test_files: ['tests/a.test.js'], red: { commit: 'commit-impl', exit: 1, output: 'FAIL' }, green: { exit: 0 },
    }), facts({
      baselineFileExists: (p) => p === 'package.json', baselineFileContains: () => true,
      baselineFileContent: (p) => (p === 'package.json' ? manifest : null),
      currentFileContent: (p) => (p === 'package.json' ? manifest : null),
    }));
    expect(r.ok).toBe(false);
  });

  it('package.json 锚为依赖名（非段.键形式）且命令逐字命中基线 → 仍放行（旧锚口径不回归）', () => {
    const vitestAnchor: TddPlanV1 = {
      version: 1, mode: 'tdd',
      existingRunner: {
        runner: 'Vitest', command: ['npx', 'vitest', 'run'], source: 'package.json#vitest',
        testPattern: ['tests/**/*.test.js'], evidence: ['package.json#vitest'],
      },
    };
    const manifest = JSON.stringify({
      name: 'x',
      devDependencies: { vitest: '^3.0.0' },
      scripts: { 'test:run': 'vitest run' },
    });
    const r = evaluateTddGate(vitestAnchor, meta({
      runner: 'Vitest', command: 'npx vitest run', source: 'package.json#vitest',
      test_files: ['tests/a.test.js'],
      red: { commit: 'commit-impl', exit: 1, output: 'FAIL' },
      green: { exit: 0 },
    }), facts({
      baselineFileExists: (p) => p === 'package.json',
      baselineFileContains: (p, needle) => p === 'package.json' && manifest.includes(needle),
      baselineFileContent: (p) => (p === 'package.json' ? manifest : null),
      currentFileContent: (p) => (p === 'package.json' ? manifest : null),
    }));
    expect(r).toEqual({ ok: true, alarms: [] });
  });

  it('依赖段锚的段名只剥前缀：依赖声明在另一依赖段也算命中（与执行层同口径）', () => {
    const depAnchor: TddPlanV1 = {
      version: 1, mode: 'tdd',
      existingRunner: {
        runner: 'Vitest', command: ['npx', 'vitest', 'run'], source: 'package.json#dependencies.vitest',
        testPattern: ['tests/**/*.test.js'], evidence: ['package.json#dependencies.vitest'],
      },
    };
    const manifest = JSON.stringify({
      name: 'x',
      devDependencies: { vitest: '^3.0.0' },
      scripts: { 'test:run': 'vitest run' },
    });
    const r = evaluateTddGate(depAnchor, meta({
      runner: 'Vitest', command: 'npx vitest run', source: 'package.json#dependencies.vitest',
      test_files: ['tests/a.test.js'],
      red: { commit: 'commit-impl', exit: 1, output: 'FAIL' },
      green: { exit: 0 },
    }), facts({
      baselineFileExists: (p) => p === 'package.json',
      baselineFileContains: (p, needle) => p === 'package.json' && manifest.includes(needle),
      baselineFileContent: (p) => (p === 'package.json' ? manifest : null),
      currentFileContent: (p) => (p === 'package.json' ? manifest : null),
    }));
    expect(r).toEqual({ ok: true, alarms: [] });
  });

  it('计划声明的 test_files 未出现在当前 diff/worktree → bounce', () => {
    const planned: TddPlanV1 = {
      version: 1, mode: 'tdd',
      plan: {
        runner: 'vitest', command: ['npx', 'vitest', 'run', '{testFile}'],
        source: 'package.json#devDependencies.vitest', devDependencies: { vitest: '^3' }, writeFiles: [],
        testFiles: ['tests/a.test.ts'], testSkeleton: 'tests/a.test.ts',
        installCommand: ['npm', 'install', '--save-dev', 'vitest@^3'], probeCommand: ['npx', 'vitest', '--version'],
      },
    };
    const alignedPlan = {
      command: 'npx vitest run {testFile}', source: 'package.json#devDependencies.vitest', test_files: ['tests/a.test.ts'],
      red: { commit: 'commit-impl', exit: 1, output: 'FAIL' }, green: { exit: 0 },
    };
    const r = evaluateTddGate(planned, meta(alignedPlan), facts({ baselineSha: null, diff: [{ status: 'M', path: 'src/a.ts' }] }));
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('tests/a.test.ts');
  });

  it('既有 runner 下新增测试文件（基线不存在）→ 通过', () => {
    const r = evaluateTddGate(plan, meta({ ...aligned, test_files: ['tests/new.test.ts'] }),
      facts({ diff: [{ status: 'A', path: 'tests/new.test.ts' }] }));
    expect(r).toEqual({ ok: true, alarms: [] });
  });

  it('新增依赖锁文件 / runner 配置 → bounce', () => {
    for (const path of ['package-lock.json', 'vitest.config.ts', 'pnpm-lock.yaml']) {
      const r = evaluateTddGate(plan, meta(aligned), facts({ diff: [{ status: 'A', path }, { status: 'A', path: 'tests/a.test.ts' }] }));
      expect(r.ok, path).toBe(false);
    }
  });

  it('新增 Makefile 且基线无对应 source → bounce', () => {
    const r = evaluateTddGate(plan, meta(aligned), facts({
      baselineFileExists: () => false, diff: [{ status: 'A', path: 'Makefile' }],
    }));
    expect(r.ok).toBe(false);
  });

  it('修改既有 package.json 但不引入新依赖/脚本 → 允许', () => {
    const r = evaluateTddGate(plan, meta(aligned), facts({ diff: [{ status: 'M', path: 'package.json' }, { status: 'A', path: 'tests/a.test.ts' }] }));
    expect(r.ok).toBe(true);
  });

  it('docsOnly：reason=docs-only + 纯文档 → ok；缺失/不等 → bounce；新增基建 → bounce', () => {
    const docsPlan: TddPlanV1 = { version: 1, mode: 'tdd', docsOnly: true };
    expect(evaluateTddGate(docsPlan, meta({ skipped: { reason: 'docs-only' } }), facts({ diff: [{ status: 'M', path: 'README.md' }] })))
      .toEqual({ ok: true, alarms: [] });
    expect(evaluateTddGate(docsPlan, meta({}), facts()).ok).toBe(false);
    expect(evaluateTddGate(docsPlan, meta({ skipped: { reason: 'other' } }), facts()).ok).toBe(false);
    expect(evaluateTddGate(docsPlan, meta({ skipped: { reason: 'docs-only' } }), facts({ diff: [{ status: 'A', path: 'package.json' }] })).ok).toBe(false);
  });

  it('unavailable：reason + evidence 齐备即放行，审批交给 DT', () => {
    const unavailable: TddPlanV1 = { version: 1, mode: 'unavailable', unavailable: { reason: '无 Node 环境', evidence: ['node --version 失败'] } };
    expect(evaluateTddGate(unavailable, meta({}), facts()))
      .toEqual({ ok: true, alarms: ['alarm-verify:tdd-unavailable-pending-dt'] });
    expect(evaluateTddGate(unavailable, meta({ unavailableApproved: true }), facts()))
      .toEqual({ ok: true, alarms: ['alarm-skip:tdd-unavailable'] });
    const bare: TddPlanV1 = { version: 1, mode: 'unavailable', unavailable: { reason: '', evidence: [] } };
    expect(evaluateTddGate(bare, meta({ unavailableApproved: true }), facts()).ok).toBe(false);
  });

  it('代码变更声明 tdd.skipped → bounce', () => {
    expect(evaluateTddGate(plan, meta({ ...aligned, skipped: { reason: 'docs-only' } }), facts()).ok).toBe(false);
  });

  it('plan 形态：source 由 bootstrap 创建，无基线也通过；新增基建超出 writeFiles → bounce', () => {
    const bootstrap: TddPlanV1 = {
      version: 1, mode: 'tdd',
      plan: {
        runner: 'vitest', command: ['npx', 'vitest', 'run', '{testFile}'],
        source: 'package.json#devDependencies.vitest', devDependencies: { vitest: '^3' },
        writeFiles: [{ path: 'vitest.config.ts', content: 'export default {};', sha256: 'a'.repeat(64) }],
        testFiles: ['tests/a.spec.ts'], testSkeleton: 'tests/a.spec.ts',
        installCommand: ['npm', 'install', '--save-dev', 'vitest@^3'], probeCommand: ['npx', 'vitest', '--version'],
      },
    };
    const bootstrapMeta = {
      command: 'npx vitest run {testFile}', source: 'package.json#devDependencies.vitest', test_files: ['tests/a.spec.ts'],
      red: { commit: 'commit-impl', exit: 1, output: 'FAIL' }, green: { exit: 0 },
    };
    const ok = evaluateTddGate(bootstrap, meta(bootstrapMeta), facts({
      baselineSha: null,
      diff: [{ status: 'A', path: 'vitest.config.ts' }, { status: 'A', path: 'tests/a.spec.ts' }],
    }));
    expect(ok).toEqual({ ok: true, alarms: [] });
    const superset = evaluateTddGate(bootstrap, meta(bootstrapMeta), facts({
      baselineSha: null,
      diff: [{ status: 'A', path: 'vitest.config.ts' }, { status: 'A', path: 'jest.config.ts' }, { status: 'A', path: 'tests/a.spec.ts' }],
    }));
    expect(superset.ok).toBe(false);

    const withImplementation = {
      ...bootstrap,
      plan: { ...bootstrap.plan!, implementationFiles: ['src/new-feature.ts'] },
    } as TddPlanV1;
    const plannedSource = evaluateTddGate(withImplementation, meta(bootstrapMeta), facts({
      baselineSha: null,
      diff: [
        { status: 'A', path: 'vitest.config.ts' },
        { status: 'A', path: 'tests/a.spec.ts' },
        { status: 'A', path: 'src/new-feature.ts' },
      ],
    }));
    expect(plannedSource).toEqual({ ok: true, alarms: [] });

    const unplannedSource = evaluateTddGate(withImplementation, meta(bootstrapMeta), facts({
      baselineSha: null,
      diff: [
        { status: 'A', path: 'vitest.config.ts' },
        { status: 'A', path: 'tests/a.spec.ts' },
        { status: 'A', path: 'src/extra.ts' },
      ],
    }));
    expect(unplannedSource.ok).toBe(false);
  });

  it('闸不执行命令：纯函数只消费事实（无 spawn 依赖）', () => {
    const r = evaluateTddGate(plan, meta(aligned), facts());
    expect(Object.keys(r).sort()).toEqual(['alarms', 'ok']);
  });

  const bootstrapPlan = (source: string): TddPlanV1 => ({
    version: 1, mode: 'tdd',
    plan: {
      runner: 'vitest', command: ['npx', 'vitest', 'run', '{testFile}'], source,
      devDependencies: { vitest: '^3' },
      writeFiles: [{ path: 'vitest.config.ts', content: 'export default {};', sha256: 'a'.repeat(64) }],
      testFiles: ['tests/a.spec.ts'], testSkeleton: 'tests/a.spec.ts',
      installCommand: ['npm', 'install', '--save-dev', 'vitest@^3'], probeCommand: ['npx', 'vitest', '--version'],
    },
  });
  const bootstrapDiff = [{ status: 'A', path: 'vitest.config.ts' }, { status: 'A', path: 'tests/a.spec.ts' }];
  const bootstrapDecl = (source: string) => ({
    command: 'npx vitest run {testFile}', source, test_files: ['tests/a.spec.ts'],
    red: { commit: 'commit-impl', exit: 1, output: 'FAIL' }, green: { exit: 0 },
  });

  it('plan.source 必须属于 writeFiles 或 devDependencies', () => {
    const r = evaluateTddGate(bootstrapPlan('scripts/run.sh#test'), meta(bootstrapDecl('scripts/run.sh#test')),
      facts({ baselineSha: null, diff: bootstrapDiff }));
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('writeFiles');
    expect(evaluateTddGate(bootstrapPlan('package.json#devDependencies.vitest'), meta(bootstrapDecl('package.json#devDependencies.vitest')),
      facts({ baselineSha: null, diff: bootstrapDiff }))).toEqual({ ok: true, alarms: [] });
  });

  it('bootstrap 依赖超集 / 计划外 scripts → bounce（计划内依赖放行）', () => {
    const declared = bootstrapDecl('package.json#devDependencies.vitest');
    const withContent = (current: string) => facts({
      baselineSha: null, diff: bootstrapDiff,
      baselineFileContent: () => '{"name":"x"}', currentFileContent: () => current,
    });
    expect(evaluateTddGate(bootstrapPlan('package.json#devDependencies.vitest'), meta(declared),
      withContent('{"name":"x","devDependencies":{"vitest":"^3"}}'))).toEqual({ ok: true, alarms: [] });
    const extraDep = evaluateTddGate(bootstrapPlan('package.json#devDependencies.vitest'), meta(declared),
      withContent('{"name":"x","devDependencies":{"vitest":"^3","jest":"^29"}}'));
    expect(extraDep.ok).toBe(false);
    expect(extraDep.reason).toContain('jest');
    const extraScript = evaluateTddGate(bootstrapPlan('package.json#devDependencies.vitest'), meta(declared),
      withContent('{"name":"x","devDependencies":{"vitest":"^3"},"scripts":{"test":"vitest"}}'));
    expect(extraScript.ok).toBe(false);
    expect(extraScript.reason).toContain('scripts');
  });

  it('existingRunner 声明的 test_files 不匹配 testPattern → bounce', () => {
    const r = evaluateTddGate(plan, meta({ ...aligned, test_files: ['src/a.ts'] }), facts());
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('冻结测试范围');
  });

  it('RED ①：测试提交早于实现提交 → 通过', () => {
    expect(evaluateTddGate(plan, meta({ ...aligned, red: { commit: 'commit-red', exit: 0 } }), facts()))
      .toEqual({ ok: true, alarms: [] });
  });

  it('RED ②：同提交 + exit 非 0 + 失败输出 → 通过', () => {
    expect(evaluateTddGate(plan, meta(aligned), facts())).toEqual({ ok: true, alarms: [] });
  });

  it('RED ③：无提交顺序可判定 → alarm-verify:tdd-red-dt 留痕放行', () => {
    const r = evaluateTddGate(plan, meta({ ...aligned, red: { commit: 'unknown', exit: 1, output: 'FAIL' } }),
      facts({ isAncestor: undefined }));
    expect(r.ok).toBe(true);
    expect(r.alarms).toContain('alarm-verify:tdd-red-dt');
  });

  it('RED 三种形态都不成立 → bounce 且 reason 列出合法形态', () => {
    const { red: _red, ...withoutRed } = aligned;
    const r = evaluateTddGate(plan, meta(withoutRed), facts());
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('测试提交早于实现提交');
    expect(r.reason).toContain('red.exit');
    expect(r.reason).toContain('DT');
    const noOutput = evaluateTddGate(plan, meta({ ...aligned, red: { commit: 'commit-impl', exit: 1, output: '  ' } }), facts());
    expect(noOutput.ok).toBe(false);
    const later = evaluateTddGate(plan, meta({ ...aligned, red: { commit: 'commit-later', exit: 1, output: 'FAIL' } }), facts());
    expect(later.ok).toBe(false);
  });

  it('GREEN 缺失或 agent 自报 exit 非 0 不覆盖系统的实跑裁决', () => {
    const { green: _green, ...withoutGreen } = aligned;
    expect(evaluateTddGate(plan, meta(withoutGreen), facts()).ok).toBe(true);
    const failed = evaluateTddGate(plan, meta({ ...aligned, green: { exit: 1 } }), facts());
    expect(failed.ok).toBe(true);
  });

  it('docsOnly 只允许纯文档/配置；代码文件或 package.json scripts 变更 → bounce', () => {
    const docsPlan: TddPlanV1 = { version: 1, mode: 'tdd', docsOnly: true };
    const docsMeta = { skipped: { reason: 'docs-only' } };
    expect(evaluateTddGate(docsPlan, meta(docsMeta), facts({ diff: [{ status: 'M', path: 'src/a.ts' }] })).ok).toBe(false);
    expect(evaluateTddGate(docsPlan, meta(docsMeta),
      facts({ diff: [{ status: 'M', path: 'docs/a.md' }, { status: 'M', path: 'config.yml' }] })).ok).toBe(true);
    expect(evaluateTddGate(docsPlan, meta(docsMeta), facts({
      diff: [{ status: 'M', path: 'package.json' }],
      baselineFileContent: () => '{"name":"x"}',
      currentFileContent: () => '{"name":"x","scripts":{"test":"vitest"}}',
    })).ok).toBe(false);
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
