// tests/domain/run-verdict.test.ts
import { describe, expect, it } from 'vitest';
import { RUN_ENV_MARK_RE, RUN_FAIL_MARK_RE, classifyRunVerdict } from '../../src/domain/run-verdict.js';

const facts = (o: Partial<Parameters<typeof classifyRunVerdict>[0]>) =>
  classifyRunVerdict({ exitCode: 0, signal: null, timedOut: false, output: '', ...o });

describe('classifyRunVerdict（判据矩阵）', () => {
  it('exit0 + 干净输出 → pass', () => {
    const v = facts({ exitCode: 0, output: 'ok  \tinternal/store\t0.31s\nPASS' });
    expect(v.kind).toBe('pass');
    expect(v.reason).toBeTruthy();
  });
  it('exit1 → fail', () => {
    expect(facts({ exitCode: 1, output: 'boom' }).kind).toBe('fail');
    expect(facts({ exitCode: 2 }).reason).toContain('2');
  });
  it('exit0 + 输出 FAIL tests/x.test.ts → fail（补充判据）', () => {
    expect(facts({ exitCode: 0, output: 'FAIL tests/x.test.ts\n  ● suite' }).kind).toBe('fail');
  });
  it('exit0 + 输出 "Tests  0 failed | 0 errors" → pass（严格形态天然排除 0 计数）', () => {
    expect(facts({ exitCode: 0, output: 'Tests  0 failed | 0 errors | 3 passed' }).kind).toBe('pass');
  });
  it('exit0 + 输出含 no errors → pass', () => {
    expect(facts({ exitCode: 0, output: 'build finished, no errors' }).kind).toBe('pass');
  });
  it('F2：同一行既有 `1 failed` 又有 `0 errors` → fail（不再整行丢弃）', () => {
    expect(facts({ exitCode: 0, output: 'Tests  1 failed | 0 errors' }).kind).toBe('fail');
    expect(facts({ exitCode: 0, output: '1 failed, 0 errors' }).kind).toBe('fail');
    expect(facts({ exitCode: 0, output: 'Tests  0 failed | 0 errors' }).kind).toBe('pass');
    expect(facts({ exitCode: 0, output: 'no errors' }).kind).toBe('pass');
    expect(facts({ exitCode: 0, output: 'checks: 0 errors' }).kind).toBe('pass');
  });
  it('F2：失败标记与排除词同行时不被吞（`Error: ... (0 errors)` → fail）', () => {
    expect(facts({ exitCode: 0, output: 'Error: teardown blew up (0 errors)' }).kind).toBe('fail');
    expect(facts({ exitCode: 0, output: 'Tests  0 failed | 0 errors\nError: teardown blew up' }).kind).toBe('fail');
  });
  it('exit0 + 行首 Error/panic/✗ → fail（严格形态）', () => {
    for (const out of ['Error: cannot read undefined', 'error: bad flag', 'AssertionError: nope', 'panic: index out of range', 'not ok 1 - store', '✗ suite failed to run']) {
      expect(facts({ exitCode: 0, output: out }).kind, out).toBe('fail');
    }
  });
  it('exit0 + 非行首的 error 字样不误伤（严格形态）', () => {
    expect(facts({ exitCode: 0, output: 'see docs: error handling guide' }).kind).toBe('pass');
  });
  it('exit0 + 行内 [exit code: 1] → fail', () => {
    expect(facts({ exitCode: 0, output: 'checks: 0 errors\n[exit code: 1]' }).kind).toBe('fail');
  });
  it('exitCode=null + signal=SIGKILL 且非超时 → fail', () => {
    const v = facts({ exitCode: null, signal: 'SIGKILL', timedOut: false });
    expect(v.kind).toBe('fail');
    expect(v.reason).toContain('SIGKILL');
  });
  it('exitCode=0 + signal=SIGTERM 且非超时 → fail', () => {
    const v = facts({ exitCode: 0, signal: 'SIGTERM', timedOut: false, output: '' });
    expect(v.kind).toBe('fail');
    expect(v.reason).toContain('SIGTERM');
  });
  it('exitCode=null + signal=null（执行器没拿到结果）→ env，reason 说明非退出码/信号', () => {
    const v = facts({ exitCode: null, signal: null });
    expect(v.kind).toBe('env');
    expect(v.reason).toContain('执行器未返回结果');
    expect(v.reason).not.toContain('退出码非 0');
  });
  it('timedOut=true → env（优先于一切）', () => {
    const v = facts({ exitCode: null, signal: 'SIGKILL', timedOut: true, output: 'FAIL ' });
    expect(v.kind).toBe('env');
    expect(v.reason).toContain('超时');
  });
  it('exit127 with shell-like output remains fail', () => {
    const v = facts({ exitCode: 127, output: 'bash: line 1: go: command not found' });
    expect(v.kind).toBe('fail');
    expect(v.reason).toContain('127');
  });
  it('exit1 + forged command-not-found output remains fail', () => {
    const v = facts({ exitCode: 1, output: 'bash: line 1: go: command not found' });
    expect(v.kind).toBe('fail');
    expect(v.reason).toContain('1');
  });
  it('exit1 + forged shell missing-file output remains fail', () => {
    expect(facts({ exitCode: 1, output: 'sh: ./scripts/run.sh: no such file or directory' }).kind).toBe('fail');
    expect(facts({ exitCode: 1, output: 'bash: ./run.sh: No such file or directory' }).kind).toBe('fail');
    // 数据文件缺失（ENOENT / cat）不是"命令不可用"——退出码 1 仍是 fail
    expect(facts({ exitCode: 1, output: 'cat: /tmp/x: No such file or directory' }).kind).toBe('fail');
  });
  it('F1 核心：输出里的环境词**不能翻退出码的案**——exit1 + MODULE_NOT_FOUND/EACCES/网络词 → fail', () => {
    const outs = [
      "Error: Cannot find module 'vitest'\ncode: 'MODULE_NOT_FOUND'",
      'ENOENT: no such file or directory, open /tmp/x',
      'EACCES: permission denied, open /x', 'bash: ./run.sh: Permission denied',
      'SandboxUnavailableError: sandbox runner failed', 'getaddrinfo ENOTFOUND registry.npmjs.org',
      'curl: could not resolve host: example.com',
    ];
    for (const out of outs) {
      expect(facts({ exitCode: 1, output: out }).kind, out).toBe('fail');
    }
    // 被审查方的输出可打印这些词——退出码才是结构性事实
    expect(facts({ exitCode: 1, output: 'ENOENT\n[exit code: 1]' }).kind).toBe('fail');
  });
  it.each([1, 126, 127])('exit%d remains fail regardless of shell-like output', (exitCode) => {
    for (const output of ['', 'FAIL suite', 'command not found', 'bash: line 1: go: command not found', 'sh: ./run.sh: No such file or directory']) {
      expect(facts({ exitCode, output }).kind, output).toBe('fail');
    }
  });
  it('100 failed / 3 failed → fail', () => {
    expect(facts({ exitCode: 0, output: 'Tests  3 failed | 1 passed' }).kind).toBe('fail');
  });
});

describe('导出正则（供后续批次复用）', () => {
  it('RUN_FAIL_MARK_RE：命中断言', () => {
    for (const s of ['[exit code: 2]', 'FAIL suite', '5 failed', 'Fatal error', 'panic: x', '✗']) {
      expect(RUN_FAIL_MARK_RE.test(s), s).toBe(true);
    }
    expect(RUN_FAIL_MARK_RE.test('FAIL_TO_PASS')).toBe(false);
    expect(RUN_FAIL_MARK_RE.test('all good')).toBe(false);
  });
  it('RUN_FAIL_MARK_RE：`0 failed` / `no errors` / `0 errors` / `errors: 0` 均不命中（无需整行排除）', () => {
    for (const s of ['Tests  0 failed | 0 errors | 3 passed', 'no error', 'no errors', '0 errors', 'errors: 0', 'Errors: 0']) {
      expect(RUN_FAIL_MARK_RE.test(s), s).toBe(false);
    }
    expect(RUN_FAIL_MARK_RE.test('Tests  1 failed | 0 errors')).toBe(true);
  });
  it('RUN_ENV_MARK_RE：收窄为「命令不可用」——shell 诊断命中，数据文件缺失与其余环境词不命中', () => {
    expect(RUN_ENV_MARK_RE.test('go: command not found')).toBe(true);
    expect(RUN_ENV_MARK_RE.test('sh: ./run.sh: no such file or directory')).toBe(true);
    expect(RUN_ENV_MARK_RE.test('bash: line 1: ./x: No such file or directory')).toBe(true);
    for (const s of ['ENOENT: no such file or directory, open /x', 'cat: /x: No such file or directory',
      'EACCES: permission denied', 'MODULE_NOT_FOUND', 'getaddrinfo ENOTFOUND x']) {
      expect(RUN_ENV_MARK_RE.test(s), s).toBe(false);
    }
  });
});
