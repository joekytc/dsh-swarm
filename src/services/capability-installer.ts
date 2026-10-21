// src/services/capability-installer.ts
/** 外部 CLI 项目本地安装：只由需求澄清阶段动作在人类显式同意后调用，
 *  角色会话与闸不得调用；固定版本、装后校验，失败不抛。 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { CapabilityAction, CapabilityInstaller } from '../domain/capability.js';

export interface CapabilityInstallerDeps {
  execFileFn?: typeof execFile;
  exists?: (path: string) => boolean;
  installTimeoutMs?: number;
  versionTimeoutMs?: number;
}

type InstallAction = Extract<CapabilityAction, { kind: 'install' }>;

function run(bin: string, args: string[], opts: { cwd?: string; timeout: number }, deps: CapabilityInstallerDeps): Promise<{ error?: string; stdout: string }> {
  const exec = deps.execFileFn ?? execFile;
  return new Promise((resolve) => {
    try {
      exec(bin, args, opts, (err, stdout) => {
        if (err) { resolve({ error: err.message, stdout: '' }); return; }
        resolve({ stdout: String(stdout) });
      });
    } catch (err) {
      resolve({ error: String(err), stdout: '' });
    }
  });
}

export function createCapabilityInstaller(deps: CapabilityInstallerDeps = {}): CapabilityInstaller {
  const exists = deps.exists ?? existsSync;
  return {
    async install(action: InstallAction, repo: string) {
      if (!action.packageName || !action.version) return { ok: false, error: 'packageName and version are required' };
      if (!exists(join(repo, 'package.json'))) {
        return { ok: false, error: 'target repository has no package.json; local install skipped' };
      }
      const spec = action.packageName + '@' + action.version;
      const installed = await run('npm', ['install', '--save-dev', '--save-exact', spec], { cwd: repo, timeout: deps.installTimeoutMs ?? 600_000 }, deps);
      if (installed.error) return { ok: false, error: installed.error };
      const name = action.target === 'openspec' ? 'openspec' : 'ocr';
      const localBin = join(repo, 'node_modules', '.bin', name);
      const checked = await run(exists(localBin) ? localBin : name, ['--version'], { cwd: repo, timeout: deps.versionTimeoutMs ?? 10_000 }, deps);
      if (checked.error) return { ok: false, error: 'version check failed: ' + checked.error };
      const version = (checked.stdout.split('\n')[0] ?? '').trim();
      return version ? { ok: true, version } : { ok: true };
    },
  };
}
