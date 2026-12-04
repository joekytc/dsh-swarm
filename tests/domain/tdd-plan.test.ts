// tests/domain/tdd-plan.test.ts
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  deriveTddTestScope, validateTddPlan, formatTddPlanCompact, formatTddPlanFull, formatTddPlanSummary, splitTddSource,
  type TddPlanPayload,
} from '../../src/domain/tdd-plan.js';
import { sha256Utf8 } from '../../src/domain/tdd-plan-fingerprint.js';

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

describe('TDD plan audit fingerprint', () => {
  it('computes portable SHA-256 values', () => {
    expect(sha256Utf8('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Utf8('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

const existingRunner = {
  runner: 'vitest',
  command: ['npx', 'vitest', 'run', '{testFile}'],
  source: 'package.json#devDependencies.vitest',
  testPattern: ['tests/unit/**/*.spec.ts'],
  evidence: ['package.json#scripts.test', 'vitest.config.ts'],
};

const configContent = 'export default {};\n';
const planPayload: TddPlanPayload = {
  runner: 'vitest',
  command: ['npx', 'vitest', 'run', '{testFile}'],
  source: 'package.json#devDependencies.vitest',
  devDependencies: { vitest: '^3', jsdom: '^26' },
  writeFiles: [{ path: 'vitest.config.ts', content: configContent, sha256: sha(configContent) }],
  testFiles: ['tests/unit/list.spec.ts'],
  implementationFiles: ['src/new-feature.ts'],
  testSkeleton: 'tests/unit/list.spec.ts',
  installCommand: ['npm', 'install', '--save-dev', 'vitest@^3', 'jsdom@^26'],
  probeCommand: ['npx', 'vitest', '--version'],
};

const all = (r: { ok: boolean; errors?: string[] }) => (r.ok ? '' : (r.errors ?? []).join('; '));

describe('TDD test scope', () => {
  it('derives explicit file scope from the frozen argv and runner-default scope otherwise', () => {
    expect(deriveTddTestScope({
      runner: 'Vitest',
      command: ['pnpm', 'vitest', 'run', 'tests/a.test.js', 'tests/b.test.js'],
      source: 'package.json#vitest',
      testPattern: ['tests/**/*.test.js'],
      evidence: ['package.json#vitest'],
    })).toEqual({ kind: 'explicit-files', files: ['tests/a.test.js', 'tests/b.test.js'] });

    expect(deriveTddTestScope({
      runner: 'Vitest', command: ['pnpm', 'test:run'], source: 'package.json#scripts.test:run',
      testPattern: ['tests/**/*.test.js'], evidence: ['package.json#scripts.test:run'],
    })).toEqual({ kind: 'runner-default', patterns: ['tests/**/*.test.js'] });
  });
});

describe('validateTddPlan（三态合同）', () => {
  it('existingRunner 形态通过并归一化', () => {
    const r = validateTddPlan({ version: 1, mode: 'tdd', existingRunner });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toEqual({ version: 1, mode: 'tdd', existingRunner });
  });

  it('plan 形态通过（source 落在 devDependencies）', () => {
    const r = validateTddPlan({ version: 1, mode: 'tdd', plan: planPayload });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toEqual({ version: 1, mode: 'tdd', plan: planPayload });
  });

  it('plan.source 允许落在 writeFiles', () => {
    const value = { ...planPayload, source: 'vitest.config.ts#test' };
    expect(validateTddPlan({ version: 1, mode: 'tdd', plan: value }).ok).toBe(true);
  });

  it('existingRunner 与 plan 并存 → 接受（闸侧按 existingRunner 优先）', () => {
    expect(validateTddPlan({ version: 1, mode: 'tdd', existingRunner, plan: planPayload }).ok).toBe(true);
  });

  it('mode=tdd 既无 existingRunner 也无 plan → 拒绝', () => {
    const r = validateTddPlan({ version: 1, mode: 'tdd' });
    expect(r.ok).toBe(false);
    expect(all(r)).toContain('existingRunner');
  });

  it('unavailable 需要 reason + evidence', () => {
    const ok = { version: 1, mode: 'unavailable', unavailable: { reason: '无 Node 环境', evidence: ['node --version 失败'] } };
    expect(validateTddPlan(ok).ok).toBe(true);
    expect(all(validateTddPlan({ version: 1, mode: 'unavailable', unavailable: { reason: '', evidence: ['x'] } }))).toContain('reason');
    expect(all(validateTddPlan({ version: 1, mode: 'unavailable', unavailable: { reason: 'r', evidence: [] } }))).toContain('evidence');
    expect(all(validateTddPlan({ version: 1, mode: 'unavailable' }))).toContain('unavailable');
  });

  it('unavailable 禁止同时给 existingRunner/plan', () => {
    const r = validateTddPlan({
      version: 1, mode: 'unavailable', existingRunner,
      unavailable: { reason: 'r', evidence: ['e'] },
    });
    expect(r.ok).toBe(false);
  });

  it('docsOnly 只允许 mode=tdd 且无计划体', () => {
    expect(validateTddPlan({ version: 1, mode: 'tdd', docsOnly: true }).ok).toBe(true);
    expect(validateTddPlan({ version: 1, mode: 'tdd', docsOnly: true, existingRunner }).ok).toBe(false);
    expect(validateTddPlan({ version: 1, mode: 'unavailable', docsOnly: true, unavailable: { reason: 'r', evidence: ['e'] } }).ok).toBe(false);
  });

  it('version 必须为 1；mode 必须合法', () => {
    expect(validateTddPlan({ version: 2, mode: 'tdd', existingRunner }).ok).toBe(false);
    expect(validateTddPlan({ version: 1, mode: 'auto' }).ok).toBe(false);
    expect(validateTddPlan(null).ok).toBe(false);
  });

  it('未知字段拒绝（顶层 / existingRunner / plan）', () => {
    expect(all(validateTddPlan({ version: 1, mode: 'tdd', existingRunner, extra: 1 }))).toContain('extra');
    expect(all(validateTddPlan({ version: 1, mode: 'tdd', existingRunner: { ...existingRunner, manual: [] } }))).toContain('manual');
    expect(all(validateTddPlan({ version: 1, mode: 'tdd', plan: { ...planPayload, scripts: {} } }))).toContain('scripts');
  });
});

describe('validateTddPlan（existingRunner 形状）', () => {
  it('source 必须形如 <安全相对路径>#<锚>', () => {
    for (const source of ['package.json', '#anchor', '../package.json#x', '/abs#x', '-pkg#x']) {
      expect(validateTddPlan({ version: 1, mode: 'tdd', existingRunner: { ...existingRunner, source } }).ok, source).toBe(false);
    }
  });

  it('command 必须是非空 argv 且无 shell 元字符', () => {
    for (const command of [[], ['npx', ''], ['npx', 'vitest', '&&', 'echo'], "npx vitest run" as never]) {
      expect(validateTddPlan({ version: 1, mode: 'tdd', existingRunner: { ...existingRunner, command } }).ok, JSON.stringify(command)).toBe(false);
    }
  });

  it('evidence / testPattern 必须为非空字符串数组', () => {
    expect(validateTddPlan({ version: 1, mode: 'tdd', existingRunner: { ...existingRunner, evidence: [] } }).ok).toBe(false);
    expect(validateTddPlan({ version: 1, mode: 'tdd', existingRunner: { ...existingRunner, testPattern: [] } }).ok).toBe(false);
  });
});

describe('validateTddPlan（plan 形状）', () => {
  it('writeFiles.sha256 必须等于 content 的实际 sha256', () => {
    const bad = { ...planPayload, writeFiles: [{ ...planPayload.writeFiles[0]!, sha256: sha('other') }] };
    const r = validateTddPlan({ version: 1, mode: 'tdd', plan: bad });
    expect(r.ok).toBe(false);
    expect(all(r)).toContain('sha256');
  });

  it('writeFiles.sha256 必须是 64 位小写 hex', () => {
    const upper = { ...planPayload, writeFiles: [{ ...planPayload.writeFiles[0]!, sha256: sha(configContent).toUpperCase() }] };
    expect(validateTddPlan({ version: 1, mode: 'tdd', plan: upper }).ok).toBe(false);
    const short = { ...planPayload, writeFiles: [{ ...planPayload.writeFiles[0]!, sha256: 'abc' }] };
    expect(validateTddPlan({ version: 1, mode: 'tdd', plan: short }).ok).toBe(false);
  });

  it('writeFiles 路径必须安全相对路径、content 非空', () => {
    const badPath = { ...planPayload, writeFiles: [{ path: '../x.ts', content: 'x', sha256: sha('x') }] };
    expect(validateTddPlan({ version: 1, mode: 'tdd', plan: badPath }).ok).toBe(false);
    const empty = { ...planPayload, writeFiles: [{ path: 'a.ts', content: '', sha256: sha('') }] };
    expect(validateTddPlan({ version: 1, mode: 'tdd', plan: empty }).ok).toBe(false);
  });

  it('accepts implementationFiles=[] when bootstrap adds no business source and preserves it', () => {
    const result = validateTddPlan({ version: 1, mode: 'tdd', plan: { ...planPayload, implementationFiles: [] } });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.plan?.implementationFiles).toEqual([]);
  });

  it('implementationFiles 单独声明新业务源码；路径安全且不与 setup/test 文件重叠', () => {
    expect(validateTddPlan({ version: 1, mode: 'tdd', plan: planPayload }).ok).toBe(true);
    const unsafe = { ...planPayload, implementationFiles: ['../escape.ts'] };
    expect(validateTddPlan({ version: 1, mode: 'tdd', plan: unsafe }).ok).toBe(false);
    const overlap = { ...planPayload, implementationFiles: ['tests/unit/list.spec.ts'] };
    expect(validateTddPlan({ version: 1, mode: 'tdd', plan: overlap }).ok).toBe(false);
  });

  it('installCommand 依赖集合必须与 devDependencies 键一致', () => {
    const missing = { ...planPayload, installCommand: ['npm', 'install', '--save-dev', 'vitest@^3'] };
    expect(all(validateTddPlan({ version: 1, mode: 'tdd', plan: missing }))).toContain('devDependencies');
    const extra = { ...planPayload, installCommand: [...planPayload.installCommand, 'mocha@^10'] };
    expect(all(validateTddPlan({ version: 1, mode: 'tdd', plan: extra }))).toContain('devDependencies');
  });

  it('installCommand 必须是项目本地 argv（禁 sudo / -g / --global）', () => {
    for (const extra of [['sudo'], ['-g'], ['--global']]) {
      const plan = { ...planPayload, installCommand: ['npm', 'install', ...extra, 'vitest@^3', 'jsdom@^26'] };
      expect(validateTddPlan({ version: 1, mode: 'tdd', plan }).ok, extra.join(' ')).toBe(false);
    }
  });

  it('plan.source 必须属于 writeFiles 或 devDependencies', () => {
    const outside = { ...planPayload, source: 'src/unknown.ts#x' };
    const r = validateTddPlan({ version: 1, mode: 'tdd', plan: outside });
    expect(r.ok).toBe(false);
    expect(all(r)).toContain('source');
  });

  it('testFiles / testSkeleton / probeCommand 必填', () => {
    const { testFiles: _t, ...noTests } = planPayload;
    expect(validateTddPlan({ version: 1, mode: 'tdd', plan: noTests }).ok).toBe(false);
    expect(validateTddPlan({ version: 1, mode: 'tdd', plan: { ...planPayload, testSkeleton: '' } }).ok).toBe(false);
    expect(validateTddPlan({ version: 1, mode: 'tdd', plan: { ...planPayload, probeCommand: [] } }).ok).toBe(false);
  });
});

describe('splitTddSource', () => {
  it('拆分路径与锚；非法形态返回 null', () => {
    expect(splitTddSource('package.json#devDependencies.vitest')).toEqual({ path: 'package.json', anchor: 'devDependencies.vitest' });
    expect(splitTddSource('package.json')).toBeNull();
    expect(splitTddSource('#x')).toBeNull();
    expect(splitTddSource('../x#y')).toBeNull();
  });
});

describe('TddPlan 投影文案', () => {
  const existingPlan = { version: 1 as const, mode: 'tdd' as const, existingRunner };
  const bootstrapPlan = { version: 1 as const, mode: 'tdd' as const, plan: planPayload };
  const unavailablePlan = { version: 1 as const, mode: 'unavailable' as const, unavailable: { reason: '无 Node 环境', evidence: ['node --version 失败'] } };

  it('D 紧凑块：保留批准目标与范围，区分方法建议和用户硬要求', () => {
    const text = formatTddPlanCompact(existingPlan);
    expect(text).toContain('project-recommendation');
    expect(text).toContain('user-requirement');
    expect(text).toContain('测试目标、验证层次与批准范围保持不变');
    expect(text).toContain('受控执行工具不能安全运行候选方法');
    expect(text).toContain('运行时中断');
    expect(text).toContain('mode=tdd runner=vitest command="npx vitest run {testFile}" source=package.json#devDependencies.vitest');
    expect(text).not.toContain('kanban_block(reason=tdd-plan-review-required)');
    expect(text).not.toContain('不能据此换 runner');
    expect(text).toContain('新增业务源码必须在 implementation_files');
    expect(text).toContain('计划外依赖/scripts/测试配置/构建文件会被拒绝');
    const unavailable = formatTddPlanCompact(unavailablePlan);
    expect(unavailable).toContain('不要因 unavailable 自行 kanban_block');
    expect(unavailable).not.toContain('kanban_block(reason=');
  });

  it('D 紧凑块 plan 形态带 bootstrap 摘要', () => {
    const text = formatTddPlanCompact(bootstrapPlan);
    expect(text).toContain('bootstrap=writeFiles(1)');
    expect(text).toContain('implementation_files=src/new-feature.ts');
    expect(text).toContain('install=npm install --save-dev vitest@^3 jsdom@^26');
  });

  it('完整投影含命令/source/测试文件/unavailable 证据', () => {
    const text = formatTddPlanFull(existingPlan);
    expect(text).toContain('command=npx vitest run {testFile}');
    expect(text).toContain('source=package.json#devDependencies.vitest');
    expect(formatTddPlanFull(unavailablePlan)).toContain('无 Node 环境');
    expect(formatTddPlanFull(bootstrapPlan)).toContain('implementation_files=src/new-feature.ts');
  });

  it('W3 摘要给 runner + RED/GREEN，缺证据时只给 runner', () => {
    const text = formatTddPlanSummary(existingPlan);
    expect(text).toContain('## TddPlan');
    expect(text).toContain('- runner=vitest');
    expect(text).not.toContain('must execute verbatim');
    const withRuns = formatTddPlanSummary(existingPlan, {
      red: { exit: 1, commit: 'aaa1111' }, green: { exit: 0, commit: 'bbb2222' },
    });
    expect(withRuns).toContain('- D-reported red: exit=1 commit=aaa1111');
    expect(withRuns).toContain('- D-reported green: exit=0 commit=bbb2222');
  });
});
