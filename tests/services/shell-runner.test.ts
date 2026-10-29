// tests/services/shell-runner.test.ts
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTddCommand, shellExecFrom, type ShellRunExec } from '../../src/services/shell-runner.js';

type ExecResult = Awaited<ReturnType<ShellRunExec>>;
const ok = (o: Partial<ExecResult> = {}): ExecResult =>
  ({ exitCode: 0, signal: null, timedOut: false, output: '', durationMs: 12, ...o });

describe('runTddCommand', () => {
  it('执行器不可用（exec=null）→ env 留痕放行，不抛异常', async () => {
    const out = await runTddCommand({ exec: null, timeoutMs: 60_000 }, { command: 'go test ./...', workdir: '/wt' });
    expect(out.kind).toBe('env');
    expect(out.reason).toContain('执行器不可用');
    expect(out.command).toBe('go test ./...');
    expect(out.outputTail).toBe('');
  });
  it('exec 抛异常 → env（不抛出，错误文本进 outputTail）', async () => {
    const out = await runTddCommand(
      { exec: async () => { throw new Error('spawn ENOENT'); }, timeoutMs: 1000 },
      { command: 'x', workdir: '/wt' },
    );
    expect(out.kind).toBe('env');
    expect(out.reason).toContain('spawn ENOENT');
    expect(out.outputTail).toContain('spawn ENOENT');
  });
  it('透传 exitCode/signal/timedOut/durationMs 并按判据出结论', async () => {
    const out = await runTddCommand(
      { exec: async () => ok({ exitCode: 1, output: 'FAIL tests/a.test.ts', durationMs: 4321 }), timeoutMs: 1000 },
      { command: 'npx vitest run', workdir: '/wt' },
    );
    expect(out).toMatchObject({ kind: 'fail', exitCode: 1, signal: null, timedOut: false, durationMs: 4321, command: 'npx vitest run' });
    expect(out.outputTail).toContain('FAIL');
  });
  it('deps.timeoutMs / stdoutMaxBytes 传给执行器，且命令只执行一次', async () => {
    let calls = 0;
    let seen: { command: string; workdir: string; timeoutMs: number; stdoutMaxBytes?: number } | null = null;
    const out = await runTddCommand(
      {
        timeoutMs: 9000, stdoutMaxBytes: 4096,
        exec: async (req) => { calls += 1; seen = req; return ok(); },
      },
      { command: 'flutter test', workdir: '/wt/feat' },
    );
    expect(calls).toBe(1);
    expect(seen).toEqual({ command: 'flutter test', workdir: '/wt/feat', timeoutMs: 9000, stdoutMaxBytes: 4096 });
    expect(out.kind).toBe('pass');
  });
  it('未指定 stdoutMaxBytes 时不传该键（用宿主默认上限）', async () => {
    let has = true;
    await runTddCommand(
      { exec: async (req) => { has = 'stdoutMaxBytes' in req; return ok(); }, timeoutMs: 1000 },
      { command: 'make test', workdir: '/wt' },
    );
    expect(has).toBe(false);
  });
  it('outputTail 截断到尾部 2000 字符', async () => {
    const output = 'HEAD'.repeat(1500) + 'THE-TAIL-MARK';
    const out = await runTddCommand({ exec: async () => ok({ output }), timeoutMs: 1000 }, { command: 'x', workdir: '/wt' });
    expect(out.outputTail.length).toBe(2000);
    expect(out.outputTail).toBe(output.slice(-2000));
    expect(out.outputTail.endsWith('THE-TAIL-MARK')).toBe(true);
  });
  it('短输出原样保留 outputTail', async () => {
    const out = await runTddCommand({ exec: async () => ok({ output: 'ok ./...\t0.2s\n' }), timeoutMs: 1000 }, { command: 'go test ./...', workdir: '/wt' });
    expect(out.outputTail).toBe('ok ./...\t0.2s\n');
  });
});

describe('shellExecFrom（宿主执行器包装）', () => {
  it('ctx.get(\'shell\') 缺失/形状不合法 → null（上层 fail-open）', () => {
    expect(shellExecFrom({ get: () => undefined })).toBeNull();
    expect(shellExecFrom({ get: () => ({}) })).toBeNull();
    expect(shellExecFrom({ get: () => ({ resolve: () => ({}) }) })).toBeNull();
  });

  it('resolve 收到 workdir/timeoutMs/onExpiry=kill/danger-full-access 策略，并合并 stdout+stderr', async () => {
    let spec: Record<string, unknown> | null = null;
    const ctx = {
      get: () => ({
        resolve: (req: Record<string, unknown>) => {
          spec = req;
          return { stdoutMaxBytes: 65536, onExpiry: 'kill', ...req };
        },
        execute: async () => ({
          result: async () => ({
            exitCode: 1, signal: null, timedOut: false, timeoutMs: 60_000, aborted: false,
            stdout: { text: 'stdout line', truncated: false }, stderr: { text: 'stderr line', truncated: false },
          }),
        }),
      }),
    };
    const exec = shellExecFrom(ctx)!;
    expect(exec).not.toBeNull();
    const r = await exec({ command: 'go test ./...', workdir: '/wt/feat', timeoutMs: 60_000, stdoutMaxBytes: 8192 });
    expect(spec).toMatchObject({
      command: 'go test ./...', workdir: '/wt/feat', timeoutMs: 60_000, onExpiry: 'kill', stdoutMaxBytes: 8192,
      sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: '/wt/feat' },
    });
    expect(r.exitCode).toBe(1);
    expect(r.timedOut).toBe(false);
    expect(r.output).toBe('stdout line\nstderr line');
    expect(typeof r.durationMs).toBe('number');
  });

  it('保留宿主 stdout/stderr 原始流、截断/spill 与 aborted 事实', async () => {
    const stdout = { text: 'stdout tail', truncated: true, spillPath: '/tmp/host-stdout.log' };
    const stderr = { text: 'stderr complete', truncated: false };
    const controller = new AbortController();
    let resolvedSignal: AbortSignal | undefined;
    const ctx = {
      get: () => ({
        resolve: (req: Record<string, unknown>) => {
          resolvedSignal = req.signal as AbortSignal;
          return { stdoutMaxBytes: 65536, onExpiry: 'kill', ...req };
        },
        execute: async () => ({
          result: async () => ({
            exitCode: null, signal: 'SIGTERM', timedOut: false, timeoutMs: 1000, aborted: true,
            stdout, stderr,
          }),
        }),
      }),
    };

    const result = await shellExecFrom(ctx)!({
      command: 'npm test', workdir: '/wt', timeoutMs: 1000, signal: controller.signal,
    });

    expect(resolvedSignal).toBe(controller.signal);
    expect(result).toMatchObject({
      aborted: true,
      stdout,
      stderr,
    });
  });

  it('result() rejection is returned as infrastructure fact with unavailable streams', async () => {
    const ctx = {
      get: () => ({
        resolve: (req: Record<string, unknown>) => ({ stdoutMaxBytes: 65536, onExpiry: 'kill', ...req }),
        execute: async () => ({
          result: async () => { throw new Error('spawn projection failed'); },
        }),
      }),
    };

    const result = await shellExecFrom(ctx)!({ command: 'npm test', workdir: '/wt', timeoutMs: 1000 });

    expect(result).toMatchObject({
      infrastructureError: 'spawn projection failed',
      stdout: { text: '', truncated: true },
      stderr: { text: '', truncated: true },
    });
  });

  it('输出溢出时取 spill 文件尾部（长于内联 text 时用它）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shell-runner-'));
    const spillPath = join(dir, 'spill.txt');
    writeFileSync(spillPath, `${'x'.repeat(3000)}\n[exit code: 1]\n`);
    const ctx = {
      get: () => ({
        resolve: (req: Record<string, unknown>) => ({ stdoutMaxBytes: 65536, onExpiry: 'kill', ...req }),
        execute: async () => ({
          result: async () => ({
            exitCode: 0, signal: null, timedOut: false, timeoutMs: 1000, aborted: false,
            stdout: { text: 'short tail', truncated: true, spillPath },
            stderr: { text: '   ', truncated: false },
          }),
        }),
      }),
    };
    const r = await shellExecFrom(ctx)!({ command: 'x', workdir: '/wt', timeoutMs: 1000 });
    expect(r.output).toContain('[exit code: 1]');
  });

  it('spill 不可读时退回内联 text（判据不因 IO 失败失真）', async () => {
    const ctx = {
      get: () => ({
        resolve: (req: Record<string, unknown>) => ({ stdoutMaxBytes: 65536, onExpiry: 'kill', ...req }),
        execute: async () => ({
          result: async () => ({
            exitCode: 0, signal: null, timedOut: false, timeoutMs: 1000, aborted: false,
            stdout: { text: 'inline tail', truncated: true, spillPath: '/no/such/file' },
            stderr: undefined,
          }),
        }),
      }),
    };
    const r = await shellExecFrom(ctx)!({ command: 'x', workdir: '/wt', timeoutMs: 1000 });
    expect(r.output).toBe('inline tail');
  });

  it('端到端接判据：经包装后的非零退出 + FAIL 输出 → fail', async () => {
    const ctx = {
      get: () => ({
        resolve: (req: Record<string, unknown>) => ({ stdoutMaxBytes: 65536, onExpiry: 'kill', ...req }),
        execute: async () => ({
          result: async () => ({
            exitCode: 0, signal: null, timedOut: false, timeoutMs: 1000, aborted: false,
            stdout: { text: 'FAIL internal/store', truncated: false }, stderr: { text: '', truncated: false },
          }),
        }),
      }),
    };
    const out = await runTddCommand(
      { exec: shellExecFrom(ctx), timeoutMs: 1000 },
      { command: 'go test ./...', workdir: '/wt' },
    );
    expect(out.kind).toBe('fail');
  });
});
