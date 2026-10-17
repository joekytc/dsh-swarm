// tests/services/evidence-replay.test.ts
// E9：L3 重放与执行闸共用一套执行器（shell-runner.runTddCommand）——假 exec 计数证明"走注入执行器"，
// 且 replay 特有的安全门（allowPrefixes 白名单 / forbidden 黑名单）仍在本层先校验（不执行）。
import { describe, expect, it } from 'vitest';
import { checkIssueEvidence, resolveTargetWorktree } from '../../src/services/evidence-replay.js';
import type { ShellRunExec } from '../../src/services/shell-runner.js';

const cfg = { replayEnabled: true, timeoutMs: 1234, allowPrefixes: ['npx --no-install vitest'] };
const issues = (ev: unknown) => [{ severity: 'high', title: 'i1', resolved: false, evidence: ev }];
const claimed = (exit: number) => ({ file: '/f.log', command: 'npx --no-install vitest run x', exit });

/** 假执行器：记录调用并返回预设事实（形态与 ShellRunExec 一致）。 */
function fakeExec(result: { exitCode: number | null; signal?: string | null; timedOut?: boolean; output?: string }) {
  const calls: Array<{ command: string; workdir: string; timeoutMs: number }> = [];
  const exec: ShellRunExec = async (req) => {
    calls.push({ command: req.command, workdir: req.workdir, timeoutMs: req.timeoutMs });
    return {
      exitCode: result.exitCode, signal: result.signal ?? null, timedOut: result.timedOut ?? false,
      output: result.output ?? '', durationMs: 1,
    };
  };
  return { exec, calls };
}

describe('checkIssueEvidence 三级递进', () => {
  it('replays a shared command once and compares each issue against its own claimed exit', async () => {
    const { exec, calls } = fakeExec({ exitCode: 2 });
    const files: string[] = [];
    const r = await checkIssueEvidence({
      ...cfg, worktreeDir: '/wt', exec,
      issues: [
        { title: 'first', severity: 'high', evidence: { ...claimed(0), file: '/first.log' } },
        { title: 'second', severity: 'critical', evidence: { ...claimed(2), file: '/second.log' } },
        { title: 'third', severity: 'low', evidence: { ...claimed(1), file: '/third.log' } },
      ],
      readFile: async (file) => { files.push(file); return null; },
    });
    expect(calls).toEqual([{ command: 'npx --no-install vitest run x', workdir: '/wt', timeoutMs: 1234 }]);
    expect(files).toEqual(['/first.log', '/second.log', '/third.log']);
    expect(r).toEqual([
      { title: 'first', severity: 'high', state: 'differs', detail: expect.stringContaining('claimed 0') },
      { title: 'second', severity: 'critical', state: 'matches', detail: 'replay confirmed exit 2' },
      { title: 'third', severity: 'low', state: 'differs', detail: expect.stringContaining('claimed 1') },
    ]);
  });

  it('executes different commands separately within one invocation', async () => {
    const { exec, calls } = fakeExec({ exitCode: 0 });
    const r = await checkIssueEvidence({
      ...cfg, worktreeDir: '/wt', exec, readFile: async () => null,
      issues: [
        { title: 'first', evidence: claimed(0) },
        { title: 'second', evidence: { ...claimed(0), command: 'npx --no-install vitest run y' } },
        { title: 'third', evidence: claimed(0) },
      ],
    });
    expect(calls.map((call) => call.command)).toEqual(['npx --no-install vitest run x', 'npx --no-install vitest run y']);
    expect(r.map((result) => result.state)).toEqual(['matches', 'matches', 'matches']);
  });

  it.each(['/wt/first', '/wt/second'])('does not share replay results with a later invocation in %s', async (worktreeDir) => {
    const calls: string[] = [];
    const exec: ShellRunExec = async (req) => {
      calls.push(req.workdir);
      return { exitCode: calls.length - 1, signal: null, timedOut: false, output: '', durationMs: 1 };
    };
    const input = { ...cfg, issues: issues(claimed(0)), readFile: async () => null, exec };
    const first = await checkIssueEvidence({ ...input, worktreeDir: '/wt/first' });
    const second = await checkIssueEvidence({ ...input, worktreeDir });
    expect(calls).toEqual(['/wt/first', worktreeDir]);
    expect(first[0]!.state).toBe('matches');
    expect(second[0]!.state).toBe('differs');
  });

  it.each(['timeout', 'exception'] as const)('reuses an unavailable replay result after %s without retrying for duplicate issues', async (failure) => {
    let calls = 0;
    const exec: ShellRunExec = async () => {
      calls += 1;
      if (failure === 'exception') throw new Error('executor unavailable');
      return { exitCode: null, signal: null, timedOut: true, output: '', durationMs: 1 };
    };
    const r = await checkIssueEvidence({
      ...cfg, worktreeDir: '/wt', exec, readFile: async () => null,
      issues: [{ title: 'first', evidence: claimed(0) }, { title: 'second', evidence: claimed(1) }],
    });
    expect(calls).toBe(1);
    expect(r.map((result) => result.state)).toEqual(['could-not-replay', 'could-not-replay']);
    expect(r.map((result) => result.title)).toEqual(['first', 'second']);
    expect(r.every((result) => result.detail.includes('replay env'))).toBe(true);
  });

  it('still checks each paper record independently of a cached command result', async () => {
    const { exec, calls } = fakeExec({ exitCode: 0 });
    const r = await checkIssueEvidence({
      ...cfg, worktreeDir: '/wt', exec,
      issues: [
        { title: 'replay', evidence: claimed(0) },
        { title: 'paper', evidence: { ...claimed(1), file: '/paper.log' } },
        { title: 'cached', evidence: claimed(1) },
      ],
      readFile: async (file) => file === '/paper.log' ? '[exit code: 1]' : null,
    });
    expect(calls).toHaveLength(1);
    expect(r.map((result) => result.state)).toEqual(['matches', 'matches', 'differs']);
    expect(r[1]!.detail).toBe('paper check ok: /paper.log');
  });

  it('L1 无 evidence → not-provided（不执行任何东西；low 严重度）', async () => {
    const { exec, calls } = fakeExec({ exitCode: 0 });
    const r = await checkIssueEvidence({ issues: [{ severity: 'low', title: 'i1', resolved: false, evidence: undefined }], ...cfg, worktreeDir: '/wt', readFile: async () => null, exec });
    expect(r[0]!.state).toBe('not-provided');
    expect(calls).toEqual([]);
  });
  it('L2 纸面 matches → matches（零执行）', async () => {
    const { exec, calls } = fakeExec({ exitCode: 0 });
    const r = await checkIssueEvidence({ issues: issues(claimed(0)), ...cfg, worktreeDir: '/wt', readFile: async () => '[exit code: 0]\nPASS', exec });
    expect(r[0]!.state).toBe('matches');
    expect(calls).toEqual([]);
  });
  it('L2 纸面对不上 + 开关关 → could-not-replay（重放未授权，零执行）', async () => {
    const { exec, calls } = fakeExec({ exitCode: 0 });
    const r = await checkIssueEvidence({ issues: issues(claimed(0)), replayEnabled: false, timeoutMs: 1000, allowPrefixes: ['npx --no-install vitest'], worktreeDir: '/wt', readFile: async () => '[exit code: 1]\nFAIL', exec });
    expect(r[0]!.state).toBe('could-not-replay');
    expect(r[0]!.detail).toContain('replay disabled');
    expect(calls).toEqual([]);
  });
  it('L3 重放走注入执行器：命令/执行目录/超时透传，exit 与声明一致 → matches', async () => {
    const { exec, calls } = fakeExec({ exitCode: 0, output: 'PASS' });
    const r = await checkIssueEvidence({ issues: issues(claimed(0)), ...cfg, worktreeDir: '/wt/feature', readFile: async () => '[exit code: 1]\nFAIL', exec });
    expect(r[0]!.state).toBe('matches');
    expect(r[0]!.detail).toContain('replay confirmed exit 0');
    expect(calls).toEqual([{ command: 'npx --no-install vitest run x', workdir: '/wt/feature', timeoutMs: 1234 }]);
  });
  it('signal termination never matches a claimed exit even when the exit codes agree', async () => {
    const { exec, calls } = fakeExec({ exitCode: 0, signal: 'SIGTERM' });
    const r = await checkIssueEvidence({ issues: issues(claimed(0)), ...cfg, worktreeDir: '/wt', readFile: async () => '[exit code: 1]\nFAIL', exec });
    expect(r[0]!.state).toBe('differs');
    expect(calls).toHaveLength(1);
  });
  it('L3 重放 exit 不一致 → differs（假证据实锤，不阻塞仅留痕）', async () => {
    const { exec, calls } = fakeExec({ exitCode: 2, output: 'x' });
    const r = await checkIssueEvidence({ issues: issues(claimed(0)), ...cfg, worktreeDir: '/wt', readFile: async () => '[exit code: 1]\nFAIL', exec });
    expect(r[0]!.state).toBe('differs');
    expect(calls).toHaveLength(1);
  });
  it('命令不在白名单 → could-not-replay（不执行）', async () => {
    const { exec, calls } = fakeExec({ exitCode: 0 });
    const r = await checkIssueEvidence({ issues: issues({ file: '/f.log', command: 'curl http://evil', exit: 0 }), ...cfg, worktreeDir: '/wt', readFile: async () => '[exit code: 1]', exec });
    expect(r[0]!.state).toBe('could-not-replay');
    expect(r[0]!.detail).toContain('not allowlisted');
    expect(calls).toEqual([]);
  });
  it('黑名单子串命中（白名单已过）→ could-not-replay（纵深防御，不执行）', async () => {
    const { exec, calls } = fakeExec({ exitCode: 0 });
    const r = await checkIssueEvidence({
      issues: issues({ file: '/f.log', command: 'npx --no-install vitest run --dangerouslyIgnoreUnhandledErrors', exit: 0 }),
      ...cfg, forbidden: ['--dangerously'], worktreeDir: '/wt', readFile: async () => '[exit code: 1]', exec,
    });
    expect(r[0]!.state).toBe('could-not-replay');
    expect(r[0]!.detail).toContain('FORBIDDEN');
    expect(calls).toEqual([]);
  });
  it('判 env（超时/环境不可用）→ could-not-replay（不误判 differs）', async () => {
    const { exec, calls } = fakeExec({ exitCode: null, timedOut: true, output: 'go: command not found' });
    const r = await checkIssueEvidence({ issues: issues(claimed(0)), ...cfg, worktreeDir: '/wt', readFile: async () => '[exit code: 1]\nFAIL', exec });
    expect(r[0]!.state).toBe('could-not-replay');
    expect(r[0]!.detail).toContain('replay env');
    expect(calls).toHaveLength(1);
  });
  it('执行器抛错（宿主机基建故障）→ could-not-replay（runTddCommand 归 env 不抛）', async () => {
    const exec: ShellRunExec = async () => { throw new Error('sandbox boom'); };
    const r = await checkIssueEvidence({ issues: issues(claimed(0)), ...cfg, worktreeDir: '/wt', readFile: async () => '[exit code: 1]\nFAIL', exec });
    expect(r[0]!.state).toBe('could-not-replay');
    expect(r[0]!.detail).toContain('replay env');
  });
  it('exec === null（宿主执行器不可用）→ could-not-replay（不阻断）', async () => {
    const r = await checkIssueEvidence({ issues: issues(claimed(0)), ...cfg, worktreeDir: '/wt', readFile: async () => '[exit code: 1]\nFAIL', exec: null });
    expect(r[0]!.state).toBe('could-not-replay');
    expect(r[0]!.detail).toContain('executor unavailable');
  });
  it('severity critical/high 缺证 → could-not-replay + needs-human 提示', async () => {
    const r = await checkIssueEvidence({ issues: [{ severity: 'critical', title: 'i', resolved: false }], ...cfg, worktreeDir: '/wt', readFile: async () => null, exec: null });
    expect(r[0]!.state).toBe('could-not-replay');
    expect(r[0]!.detail).toContain('needs-human');
  });
  it('severity low/medium 缺证 → not-provided（不转人工）', async () => {
    const r = await checkIssueEvidence({ issues: [{ severity: 'low', title: 'i', resolved: false }], ...cfg, worktreeDir: '/wt', readFile: async () => null, exec: null });
    expect(r[0]!.state).toBe('not-provided');
  });
  it('issues 含 null 元素 → 该条 could-not-replay（不吞整批核验）', async () => {
    const r = await checkIssueEvidence({ issues: [null, { severity: 'low', title: 'ok', resolved: false }], ...cfg, worktreeDir: '/wt', readFile: async () => null, exec: null });
    expect(r).toHaveLength(2);
    expect(r[0]!.state).toBe('could-not-replay');
    expect(r[0]!.detail).toContain('needs-human');
    expect(r[1]!.state).toBe('not-provided');
  });
  it('未解析出目标 worktree → could-not-replay（不执行）', async () => {
    const { exec, calls } = fakeExec({ exitCode: 0 });
    const r = await checkIssueEvidence({ issues: issues(claimed(0)), ...cfg, worktreeDir: null, readFile: async () => '[exit code: 1]\nFAIL', exec });
    expect(r[0]!.state).toBe('could-not-replay');
    expect(r[0]!.detail).toContain('no target worktree');
    expect(calls).toEqual([]);
  });
});

describe('resolveTargetWorktree（沿父链找最近 execute 卡）', () => {
  it('命中 D 卡 worktree_dir', () => {
    expect(resolveTargetWorktree([
      { assignee: 'w', mode: 'kb', metadata: { page_path: 'x' } },
      { assignee: 'd', mode: 'execute', metadata: { worktree_dir: '/wt/feature' } },
    ])).toBe('/wt/feature');
  });
  it('无 execute 卡 → null', () => {
    expect(resolveTargetWorktree([{ assignee: 'w', mode: 'kb', metadata: {} }])).toBeNull();
  });
});
