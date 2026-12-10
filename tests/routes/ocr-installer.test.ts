import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';

type ExecFileCall = {
  file: string;
  args: readonly string[];
  options: Record<string, unknown>;
};

const { execFileCalls, childKill } = vi.hoisted(() => ({
  execFileCalls: [] as ExecFileCall[],
  childKill: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: (file: string, args: readonly string[], options: Record<string, unknown>, callback: (...values: unknown[]) => void) => {
      execFileCalls.push({ file, args, options });
      const child = Object.assign(new EventEmitter(), { kill: childKill });
      queueMicrotask(() => callback(null, 'installed', ''));
      return child;
    },
  };
});

const originalPlatform = process.platform;
const originalEnv = { ...process.env };

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

async function loadModule() {
  vi.resetModules();
  execFileCalls.length = 0;
  childKill.mockClear();
  const mod = await import('../../src/routes/kanban-http.js');
  return mod as typeof import('../../src/routes/kanban-http.js');
}

afterEach(() => {
  setPlatform(originalPlatform);
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
  vi.restoreAllMocks();
});

describe('default OCR installer', () => {
  it('uses npm-cli.js with the plugin Node executable when npm_execpath is available', async () => {
    setPlatform('win32');
    const npmCli = join('C:', 'tools', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    process.env.npm_execpath = npmCli;
    const mod = await loadModule();

    await mod.runDefaultOcrInstallerForTest();

    expect(execFileCalls).toHaveLength(1);
    expect(execFileCalls[0]!.file).toBe(process.execPath);
    expect(execFileCalls[0]!.args).toEqual([npmCli, 'install', '-g', expect.stringContaining('@alibaba-group/open-code-review@')]);
    expect(execFileCalls[0]!.options).toMatchObject({ timeout: 600_000, windowsHide: true });
  });

  it('falls back to cmd.exe / npm.cmd on Windows', async () => {
    setPlatform('win32');
    delete process.env.npm_execpath;
    process.env.ComSpec = 'C:\\Windows\\System32\\cmd.exe';
    const mod = await loadModule();

    await mod.runDefaultOcrInstallerForTest();

    expect(execFileCalls).toHaveLength(1);
    expect(execFileCalls[0]!.file).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(execFileCalls[0]!.args).toEqual(['/d', '/s', '/c', 'npm.cmd', 'install', '-g', expect.stringContaining('@alibaba-group/open-code-review@')]);
  });

  it('keeps direct npm execution on POSIX', async () => {
    setPlatform('linux');
    delete process.env.npm_execpath;
    const mod = await loadModule();

    await mod.runDefaultOcrInstallerForTest();

    expect(execFileCalls).toHaveLength(1);
    expect(execFileCalls[0]!.file).toBe('npm');
    expect(execFileCalls[0]!.args).toEqual(['install', '-g', expect.stringContaining('@alibaba-group/open-code-review@')]);
  });

  it('passes the spawned child to the cancellation callback', async () => {
    setPlatform('win32');
    process.env.npm_execpath = join('C:', 'tools', 'npm-cli.js');
    const mod = await loadModule();
    const onSpawn = vi.fn();

    await mod.runDefaultOcrInstallerForTest(onSpawn);

    expect(onSpawn).toHaveBeenCalledTimes(1);
    expect(typeof onSpawn.mock.calls[0]![0]?.kill).toBe('function');
  });
});
