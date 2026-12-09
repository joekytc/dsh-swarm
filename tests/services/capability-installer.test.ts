import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import type { CapabilityAction } from '../../src/domain/capability.js';
import { createCapabilityInstaller, type CapabilityInstallerDeps } from '../../src/services/capability-installer.js';

const REPO = '/repo/target';

const OPENSPEC_INSTALL: Extract<CapabilityAction, { kind: 'install' }> = {
  kind: 'install', target: 'openspec', packageName: '@fission-ai/openspec', version: '1.8.0', scope: 'project',
};

type ExecCall = { cmd: string; args: string[]; cwd?: string };

function fakeExec(handler: (args: string[]) => { err?: Error; stdout?: string }): { fn: CapabilityInstallerDeps['execFileFn']; calls: ExecCall[] } {
  const calls: ExecCall[] = [];
  const fn = ((cmd: string, args: string[], opts: { cwd?: string }, cb: (err: Error | null, stdout: string) => void) => {
    calls.push({ cmd, args: [...args], cwd: opts?.cwd });
    const r = handler(args);
    cb(r.err ?? null, r.stdout ?? '');
  }) as unknown as CapabilityInstallerDeps['execFileFn'];
  return { fn, calls };
}

describe('capability installer', () => {
  it('用户确认后项目本地安装固定版本，并校验 --version', async () => {
    const { fn, calls } = fakeExec((args) => (args[0] === 'install' ? {} : { stdout: '1.8.0\n' }));
    const installer = createCapabilityInstaller({ execFileFn: fn, exists: () => true });
    const r = await installer.install(OPENSPEC_INSTALL, REPO);
    expect(r).toEqual({ ok: true, version: '1.8.0' });
    expect(calls[0]).toMatchObject({ cmd: 'npm', cwd: REPO });
    expect(calls[0]?.args).toEqual(['install', '--save-dev', '--save-exact', '@fission-ai/openspec@1.8.0']);
    expect(calls[1]?.cmd).toBe(join(REPO, 'node_modules', '.bin', 'openspec'));
    expect(calls[1]?.args).toEqual(['--version']);
  });

  it('安装失败不抛出：返回 ok=false 与错误信息，不写 available', async () => {
    const { fn } = fakeExec(() => ({ err: new Error('npm ERR! 402'), stdout: '' }));
    const r = await createCapabilityInstaller({ execFileFn: fn, exists: () => true }).install(OPENSPEC_INSTALL, REPO);
    expect(r.ok).toBe(false);
    expect(r.version).toBeUndefined();
    expect(r.error).toContain('402');
  });

  it('目标仓库无 package.json → 不安装（零子进程）', async () => {
    const { fn, calls } = fakeExec(() => ({}));
    const r = await createCapabilityInstaller({ execFileFn: fn, exists: () => false }).install(OPENSPEC_INSTALL, REPO);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('package.json');
    expect(calls).toEqual([]);
  });
});
