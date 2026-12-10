// tests/services/ocr-cli.test.ts
import { describe, it, expect } from 'vitest';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OCR_PACKAGE,
  OCR_MANAGED_PROVIDER_NAME,
  INSTALL_GUIDANCE,
  probeOcr,
  runOcr,
  managedProviderReady,
  wireManagedProvider,
} from '../../src/services/ocr-cli.js';

type ExecCb = (
  err: (Error & { stdout?: string; stderr?: string }) | null,
  out?: { stdout: string; stderr: string },
) => void;

/** 真 execFile 是回调风格（探活实现侧经 promisify 包装），fake 必须提供回调签名才兼容 promisify。 */
const fakeExec = (handler: (bin: string, args: readonly string[], opts: unknown, cb: ExecCb) => void) =>
  ((bin: unknown, args: unknown, opts: unknown, cb: ExecCb) => {
    handler(bin as string, args as readonly string[], opts, cb);
  }) as unknown as typeof execFile;

interface FakeChild extends EventEmitter {
  pid: number;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: () => void;
}

function fakeChild(pid = 4321): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  return child;
}

const fakeSpawn = (handler: (bin: string, args: readonly string[], opts: Record<string, unknown>) => FakeChild) =>
  ((bin: unknown, args: unknown, opts: unknown) =>
    handler(bin as string, args as readonly string[], opts as Record<string, unknown>)) as unknown as typeof spawn;

/** 可注入计时器：测试不真实等待 30s/2s。 */
function manualTimers() {
  let now = 0;
  let seq = 0;
  const timeouts = new Map<number, { due: number; fn: () => void }>();
  const intervals = new Map<number, { due: number; every: number; fn: () => void }>();
  return {
    setTimeout(fn: () => void, ms: number) {
      const id = ++seq;
      timeouts.set(id, { due: now + ms, fn });
      return id;
    },
    clearTimeout(h: unknown) {
      timeouts.delete(h as number);
    },
    setInterval(fn: () => void, ms: number) {
      const id = ++seq;
      intervals.set(id, { due: now + ms, every: ms, fn });
      return id;
    },
    clearInterval(h: unknown) {
      intervals.delete(h as number);
    },
    advance(ms: number) {
      now += ms;
      for (const [id, t] of [...timeouts]) {
        if (t.due <= now) {
          timeouts.delete(id);
          t.fn();
        }
      }
      for (const t of [...intervals.values()]) {
        if (t.due <= now) {
          t.due = now + t.every;
          t.fn();
        }
      }
    },
  };
}

const tmpHome = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

describe('probeOcr', () => {
  it('win32 跳过同名目录，继续寻找真正的 ocr shim', async () => {
    const root = tmpHome('ocr-win32-dir-');
    const windowsDir = join(root, 'Windows');
    const globalBin = join(root, 'AppData', 'Roaming', 'npm');
    mkdirSync(join(windowsDir, 'ocr'), { recursive: true });
    mkdirSync(globalBin, { recursive: true });
    writeFileSync(join(globalBin, 'ocr.cmd'), '@echo off\r\n');
    const packageRoot = join(globalBin, 'node_modules', '@alibaba-group', 'open-code-review');
    mkdirSync(join(packageRoot, 'bin'), { recursive: true });
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: OCR_PACKAGE, bin: { ocr: 'bin/ocr.js' } }));
    writeFileSync(join(packageRoot, 'bin', 'ocr.js'), '');
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    try {
      const deps = {
        env: { PATH: windowsDir, NPM_CONFIG_PREFIX: globalBin },
        homedirFn: () => root,
        platform: 'win32' as const,
        execFileFn: fakeExec((b, args, _o, cb) => {
          calls.push({ command: b, args });
          cb(null, { stdout: 'ocr from global bin\n', stderr: '' });
        }),
      };
      const r = await probeOcr(deps as never);
      expect(r.installed).toBe(true);
      expect(r.binPath).toBe(join(globalBin, 'ocr.cmd'));
      expect(calls).toHaveLength(1);
      expect(calls[0]!.command).toBe(process.execPath);
      expect(calls[0]!.args).toEqual([
        join(packageRoot, 'bin', 'ocr.js'),
        '--version',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('win32 npm .cmd shim executes the package Node entry without a shell', async () => {
    const root = tmpHome('ocr-win32-shim-');
    const globalBin = join(root, 'AppData', 'Roaming', 'npm');
    const packageRoot = join(globalBin, 'node_modules', '@alibaba-group', 'open-code-review');
    mkdirSync(globalBin, { recursive: true });
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(join(globalBin, 'ocr.cmd'), '@echo off\r\n');
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({
      name: OCR_PACKAGE,
      bin: { ocr: 'bin/ocr.js' },
    }));
    mkdirSync(join(packageRoot, 'bin'), { recursive: true });
    writeFileSync(join(packageRoot, 'bin', 'ocr.js'), '');
    const calls: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = [];
    try {
      const r = await probeOcr({
        env: { PATH: globalBin },
        homedirFn: () => root,
        platform: 'win32',
        execFileFn: fakeExec((b, args, opts, cb) => {
          calls.push({ command: b, args, options: opts as Record<string, unknown> });
          cb(null, { stdout: 'ocr windows\n', stderr: '' });
        }),
      } as never);
      expect(r.installed).toBe(true);
      expect(r.version).toBe('ocr windows');
      expect(calls).toHaveLength(1);
      expect(calls[0]!.command).toBe(process.execPath);
      expect(calls[0]!.args).toEqual([join(packageRoot, 'bin', 'ocr.js'), '--version']);
      expect(calls[0]!.options).toMatchObject({ windowsHide: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('env OCR_OCR_BIN 优先定位且 --version 探活成功（取 stdout 首行）', async () => {
    const bin = join(tmpHome('ocr-cli-bin-'), 'ocr');
    const calls: string[][] = [];
    const r = await probeOcr({
      env: { OCR_OCR_BIN: bin },
      execFileFn: fakeExec((b, args, _o, cb) => {
        calls.push([b, ...args]);
        cb(null, { stdout: 'ocr 1.2.3\nmore\n', stderr: '' });
      }),
    });
    expect(r).toEqual({ installed: true, version: 'ocr 1.2.3', binPath: bin });
    expect(calls).toEqual([[bin, '--version']]);
  });

  it('定位不到 → installed=false 且 binPath=null', async () => {
    const home = tmpHome('ocr-cli-none-');
    const r = await probeOcr({ env: {}, homedirFn: () => home });
    expect(r).toEqual({ installed: false, version: '', binPath: null });
  });

  it('目标仓库 node_modules/.bin/ocr 优先于全局安装', async () => {
    const root = tmpHome('ocr-project-local-');
    const repo = join(root, 'repo');
    const bin = join(repo, 'node_modules', '.bin', 'ocr');
    mkdirSync(join(repo, 'node_modules', '.bin'), { recursive: true });
    writeFileSync(bin, '');
    const calls: string[][] = [];
    try {
      const r = await probeOcr({
        cwd: repo,
        env: { PATH: '' },
        homedirFn: () => join(root, 'no-global-install'),
        execFileFn: fakeExec((b, args, _o, cb) => {
          calls.push([b, ...args]);
          cb(null, { stdout: 'ocr 1.13.1\n', stderr: '' });
        }),
      } as never);
      expect(r).toEqual({ installed: true, version: 'ocr 1.13.1', binPath: bin });
      expect(calls).toEqual([[bin, '--version']]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('--version 探活抛错（含 ENOENT）→ installed=false 且保留 binPath', async () => {
    const bin = join(tmpHome('ocr-cli-enoent-'), 'ocr');
    const r = await probeOcr({
      env: { OCR_OCR_BIN: bin },
      execFileFn: fakeExec((_b, _a, _o, cb) => cb(Object.assign(new Error('ENOENT'), { stdout: '', stderr: '' }))),
    });
    expect(r).toEqual({ installed: false, version: '', binPath: bin });
  });

  it('扫描定位按 homedir 隔离缓存，不同 home 不串路径', async () => {
    const home1 = tmpHome('ocr-cache-a-');
    mkdirSync(join(home1, '.local', 'bin'), { recursive: true });
    const ocrPath = join(home1, '.local', 'bin', 'ocr');
    writeFileSync(ocrPath, '#!/bin/sh\n');
    const fake = fakeExec((_b, _a, _o, cb) => cb(null, { stdout: 'v1\n', stderr: '' }));
    const hit = await probeOcr({ env: {}, homedirFn: () => home1, execFileFn: fake });
    expect(hit).toEqual({ installed: true, version: 'v1', binPath: ocrPath });
    const home2 = tmpHome('ocr-cache-b-');
    const miss = await probeOcr({ env: {}, homedirFn: () => home2, execFileFn: fake });
    expect(miss).toEqual({ installed: false, version: '', binPath: null });
  });

  // 回归：GUI 安装成功但状态仍判未安装——标准 nvm 布局是 versions/node/<ver>/bin，而非 current 软链
  it('标准 nvm versions 布局（无 current 软链）→ 定位成功', async () => {
    const home = tmpHome('ocr-nvm-layout-');
    const ocrPath = join(home, '.nvm', 'versions', 'node', 'v22.22.2', 'bin', 'ocr');
    mkdirSync(join(ocrPath, '..'), { recursive: true });
    writeFileSync(ocrPath, '#!/bin/sh\n');
    const fake = fakeExec((_b, _a, _o, cb) => cb(null, { stdout: 'ocr 0.4.2\n', stderr: '' }));
    const r = await probeOcr({ env: {}, homedirFn: () => home, execFileFn: fake });
    expect(r).toEqual({ installed: true, version: 'ocr 0.4.2', binPath: ocrPath });
  });

  it('多版本共存 → 按版本号数值序取最新（非字符串序）', async () => {
    const home = tmpHome('ocr-nvm-multi-');
    const newDir = join(home, '.nvm', 'versions', 'node', 'v22.22.2', 'bin');
    const oldDir = join(home, '.nvm', 'versions', 'node', 'v9.1.0', 'bin');
    mkdirSync(newDir, { recursive: true });
    mkdirSync(oldDir, { recursive: true });
    writeFileSync(join(newDir, 'ocr'), '#!/bin/sh\n');
    writeFileSync(join(oldDir, 'ocr'), '#!/bin/sh\n');
    const fake = fakeExec((_b, _a, _o, cb) => cb(null, { stdout: 'new\n', stderr: '' }));
    const r = await probeOcr({ env: {}, homedirFn: () => home, execFileFn: fake });
    expect(r.binPath).toBe(join(newDir, 'ocr'));
  });

  it('PATH 环境目录兜底定位（home 下无任何 nvm/固定目录）', async () => {
    const home = tmpHome('ocr-path-home-');
    const pathDir = tmpHome('ocr-path-bin-');
    const ocrPath = join(pathDir, 'ocr');
    writeFileSync(ocrPath, '#!/bin/sh\n');
    const fake = fakeExec((_b, _a, _o, cb) => cb(null, { stdout: 'via-path\n', stderr: '' }));
    const r = await probeOcr({ env: { PATH: pathDir }, homedirFn: () => home, execFileFn: fake });
    expect(r).toEqual({ installed: true, version: 'via-path', binPath: ocrPath });
  });
});

describe('runOcr', () => {
  it('uses the target repository local CLI when launching ocr', async () => {
    const root = tmpHome('ocr-run-project-local-');
    const repo = join(root, 'repo');
    const bin = join(repo, 'node_modules', '.bin', 'ocr');
    mkdirSync(join(repo, 'node_modules', '.bin'), { recursive: true });
    writeFileSync(bin, '');
    const child = fakeChild();
    const calls: string[][] = [];
    try {
      const resultPromise = runOcr(['--version'], { cwd: repo }, {
        env: { PATH: '' },
        homedirFn: () => join(root, 'no-global-install'),
        spawnFn: fakeSpawn((command, args) => {
          calls.push([command, ...args]);
          queueMicrotask(() => {
            child.stdout.end('ocr 1.13.1');
            child.stderr.end();
            child.emit('close', 0, null);
          });
          return child;
        }),
      });
      const result = await resultPromise;
      expect(calls).toEqual([[bin, '--version']]);
      expect(result).toEqual({ stdout: 'ocr 1.13.1', stderr: '' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('独立进程组启动，透传 args 并返回 stdout/stderr，默认超时 120s', async () => {
    const bin = join(tmpHome('ocr-run-bin-'), 'ocr');
    const seen: { bin: string; args: readonly string[]; opts: Record<string, unknown> }[] = [];
    const child = fakeChild();
    const r = await runOcr(['chat', '--flag'], { cwd: '/tmp/wd' }, {
      env: { OCR_OCR_BIN: bin },
      spawnFn: fakeSpawn((b, args, opts) => {
        seen.push({ bin: b, args, opts });
        setImmediate(() => {
          child.stdout.write('hello\n');
          child.stderr.write('warn\n');
          child.emit('close', 0, null);
        });
        return child;
      }),
    });
    expect(r).toEqual({ stdout: 'hello\n', stderr: 'warn\n' });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.bin).toBe(bin);
    expect(seen[0]!.args).toEqual(['chat', '--flag']);
    expect(seen[0]!.opts).toMatchObject({ cwd: '/tmp/wd', detached: true, windowsHide: true });
  });

  it('非零退出 → 绝不抛出，error 含退出码且保留部分输出', async () => {
    const bin = join(tmpHome('ocr-run-err-'), 'ocr');
    const child = fakeChild();
    const r = await runOcr(['x'], { cwd: '/tmp' }, {
      env: { OCR_OCR_BIN: bin },
      spawnFn: fakeSpawn(() => {
        setImmediate(() => {
          child.stdout.write('partial-out');
          child.stderr.write('partial-err');
          child.emit('close', 2, null);
        });
        return child;
      }),
    });
    expect(r.error).toContain('code 2');
    expect(r.stdout).toBe('partial-out');
    expect(r.stderr).toBe('partial-err');
  });

  it('定位失败 → error=ocr-not-installed 且 stderr 为安装指引', async () => {
    const home = tmpHome('ocr-run-none-');
    const r = await runOcr(['x'], { cwd: home }, { env: {}, homedirFn: () => home });
    expect(r).toEqual({ stdout: '', stderr: INSTALL_GUIDANCE, error: 'ocr-not-installed' });
    expect(INSTALL_GUIDANCE).toContain(`npm install --save-dev ${OCR_PACKAGE}@1.13.1`);
    expect(INSTALL_GUIDANCE).toContain('推荐在目标仓库经用户同意后项目本地安装');
    expect(INSTALL_GUIDANCE).toContain('GUI 配置面板「安装 ocr」');
    expect(INSTALL_GUIDANCE).toContain('固定版本全局 CLI 作为兼容回退');
    expect(INSTALL_GUIDANCE).toContain(OCR_PACKAGE);
    expect(INSTALL_GUIDANCE).toContain('ocr --version');
  });

  it('cancel：abort 先 SIGTERM 整组，2s 后升级 SIGKILL，返回 cancelled 不抛错', async () => {
    const kills: Array<[number, string]> = [];
    const timers = manualTimers();
    const controller = new AbortController();
    const child = fakeChild(4321);
    const p = runOcr(['review'], { cwd: '/tmp', signal: controller.signal }, {
      env: { OCR_OCR_BIN: '/fake-ocr' },
      spawnFn: fakeSpawn(() => child),
      killFn: (pid, signal) => kills.push([pid, signal]),
      timers,
    });
    controller.abort();
    expect(kills).toEqual([[-4321, 'SIGTERM']]);
    timers.advance(2_000);
    expect(kills).toEqual([[-4321, 'SIGTERM'], [-4321, 'SIGKILL']]);
    await expect(p).resolves.toMatchObject({ status: 'cancelled' });
  });

  it('progress：每 30s 回调已读文件数/请求数', async () => {
    const timers = manualTimers();
    const progress: Array<{ filesRead: number; requests: number }> = [];
    const child = fakeChild();
    const p = runOcr(['review'], { cwd: '/tmp', onProgress: (e) => progress.push(e) }, {
      env: { OCR_OCR_BIN: '/fake-ocr' },
      spawnFn: fakeSpawn(() => child),
      timers,
    });
    child.stdout.write('{"request_no": 2}\nfile_read src/a.ts\n');
    await new Promise((r) => setImmediate(r));
    timers.advance(30_000);
    expect(progress[0]).toMatchObject({ requests: 2, filesRead: 1 });
    child.emit('close', 0, null);
    await p;
  });
});

describe('managedProviderReady', () => {
  const withConfig = (content: string | null): { env: NodeJS.ProcessEnv; homedirFn: () => string } => {
    const home = tmpHome('ocr-ready-');
    if (content !== null) {
      mkdirSync(join(home, '.opencodereview'), { recursive: true });
      writeFileSync(join(home, '.opencodereview', 'config.json'), content);
    }
    return { env: {}, homedirFn: () => home };
  };

  it('provider=dsh-managed 且 model 非空 → true', () => {
    const deps = withConfig(JSON.stringify({ provider: OCR_MANAGED_PROVIDER_NAME, model: 'glm-5' }));
    expect(managedProviderReady(deps)).toBe(true);
  });

  it('provider 为其他值 → false', () => {
    const deps = withConfig(JSON.stringify({ provider: 'official', model: 'glm-5' }));
    expect(managedProviderReady(deps)).toBe(false);
  });

  it('provider=dsh-managed 且模型在 custom_providers.<name>.model（ocr config set 的真实落点）→ true', () => {
    const deps = withConfig(JSON.stringify({
      provider: OCR_MANAGED_PROVIDER_NAME,
      custom_providers: { [OCR_MANAGED_PROVIDER_NAME]: { url: 'https://gw.example.com/v1', protocol: 'openai', model: 'glm-5.3' } },
    }));
    expect(managedProviderReady(deps)).toBe(true);
  });

  it('custom provider 命中但 model 缺失/空串 → false', () => {
    expect(managedProviderReady(withConfig(JSON.stringify({
      provider: OCR_MANAGED_PROVIDER_NAME,
      custom_providers: { [OCR_MANAGED_PROVIDER_NAME]: { url: 'https://gw.example.com/v1' } },
    })))).toBe(false);
    expect(managedProviderReady(withConfig(JSON.stringify({
      provider: OCR_MANAGED_PROVIDER_NAME,
      custom_providers: { [OCR_MANAGED_PROVIDER_NAME]: { model: '' } },
    })))).toBe(false);
  });

  it('model 为空串 → false', () => {
    const deps = withConfig(JSON.stringify({ provider: OCR_MANAGED_PROVIDER_NAME, model: '' }));
    expect(managedProviderReady(deps)).toBe(false);
  });

  it('配置文件不存在 → false', () => {
    const deps = withConfig(null);
    expect(managedProviderReady(deps)).toBe(false);
  });

  it('JSON 解析失败 → false', () => {
    const deps = withConfig('not-json{');
    expect(managedProviderReady(deps)).toBe(false);
  });
});

describe('wireManagedProvider', () => {
  const input = { baseUrl: 'https://gw.example.com/v1', protocol: 'openai' as const, apiKey: 'sk-test', model: 'glm-5' };

  it('五组 config set 依次执行且全部成功 → ok=true', async () => {
    const calls: string[][] = [];
    const r = await wireManagedProvider(input, {
      env: { OCR_OCR_BIN: '/fake-ocr' },
      spawnFn: fakeSpawn((_b, args) => {
        calls.push([...args]);
        const child = fakeChild();
        setImmediate(() => child.emit('close', 0, null));
        return child;
      }),
    });
    expect(r).toEqual({ ok: true, log: 'ocr managed provider wired: dsh-managed' });
    expect(calls).toEqual([
      ['config', 'set', 'provider', 'dsh-managed'],
      ['config', 'set', 'model', 'glm-5'],
      ['config', 'set', 'providers.dsh-managed.url', 'https://gw.example.com/v1'],
      ['config', 'set', 'providers.dsh-managed.protocol', 'openai'],
      ['config', 'set', 'providers.dsh-managed.api_key', 'sk-test'],
    ]);
  });

  it('第 3 步失败 → ok=false，后续两步未执行，log 含步骤名/error/stderr 截 500', async () => {
    const calls: string[][] = [];
    const r = await wireManagedProvider(input, {
      env: { OCR_OCR_BIN: '/fake-ocr' },
      spawnFn: fakeSpawn((_b, args) => {
        calls.push([...args]);
        const child = fakeChild();
        setImmediate(() => {
          if (args[2] === 'providers.dsh-managed.url') {
            child.stderr.write('refused-' + 'x'.repeat(600));
            child.emit('close', 2, null);
          } else {
            child.emit('close', 0, null);
          }
        });
        return child;
      }),
    });
    expect(r.ok).toBe(false);
    expect(r.log).toContain('providers.dsh-managed.url');
    expect(r.log).toContain('code 2');
    expect(r.log).toContain('refused');
    expect(r.log.length).toBeLessThan(800);
    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual(['config', 'set', 'providers.dsh-managed.url', 'https://gw.example.com/v1']);
  });
});
