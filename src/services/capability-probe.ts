// src/services/capability-probe.ts
/** 建链 preflight 探测：只读环境事实，不安装、不联网（execFile 可注入，测试不真 spawn）。 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { CapabilityInput, CapabilityProbe } from '../domain/capability.js';
import { listInstalledSkills } from '../roles/skill-installer.js';
import { listInstalledPresets } from '../roles/preset-installer.js';
import { probeOcr } from './ocr-cli.js';

export interface CapabilityProbeDeps {
  execFileFn?: typeof execFile;
  exists?: (path: string) => boolean;
  installedSkills?: () => string[];
  installedPresets?: () => string[];
  mcpServers?: (repo: string) => string[] | Promise<string[]>;
  ocrCliPresent?: () => boolean | Promise<boolean>;
  requiredPresets?: string[];
  requiredMcp?: string[];
  versionTimeoutMs?: number;
}

const firstLine = (text: string): string => (text.split('\n')[0] ?? '').trim();

function probeCli(bin: string, deps: CapabilityProbeDeps): Promise<{ present: boolean; version?: string }> {
  const exec = deps.execFileFn ?? execFile;
  return new Promise((resolve) => {
    try {
      exec(bin, ['--version'], { timeout: deps.versionTimeoutMs ?? 5_000 }, (err, stdout) => {
        if (err) { resolve({ present: false }); return; }
        const version = firstLine(String(stdout));
        resolve(version ? { present: true, version } : { present: true });
      });
    } catch {
      resolve({ present: false });
    }
  });
}

export function createCapabilityProbe(deps: CapabilityProbeDeps = {}): CapabilityProbe {
  const exists = deps.exists ?? existsSync;
  const listSkills = deps.installedSkills ?? (() => listInstalledSkills());
  const listPresets = deps.installedPresets ?? (() => listInstalledPresets());
  const mcpServers = deps.mcpServers ?? (() => []);
  const ocrPresent = deps.ocrCliPresent ?? (async () => (await probeOcr()).installed);
  return {
    async probe(repo, opts = {}) {
      const workspaceDir = opts.workspaceDir ?? null;
      // 项目本地安装优先：装到 devDependencies 后 CLI 不在 PATH 上
      const localBin = join(repo, 'node_modules', '.bin', 'openspec');
      const cli = await probeCli(exists(localBin) ? localBin : 'openspec', deps);
      const input: CapabilityInput = {
        workspaceDir,
        hasNodeToolchain: exists(join(repo, 'package.json')),
        openspec: { cli, layout: exists(join(repo, 'openspec', 'changes')) },
        installedSkills: listSkills(),
        registeredPresets: listPresets(),
        mcpServers: [...(await mcpServers(repo))],
        requiredPresets: [...(deps.requiredPresets ?? [])],
        requiredMcp: [...(deps.requiredMcp ?? [])],
        ocr: { cliPresent: await ocrPresent() },
      };
      return input;
    },
  };
}
