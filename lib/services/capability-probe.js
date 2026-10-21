// src/services/capability-probe.ts
/** 建链 preflight 探测：只读环境事实，不安装、不联网（execFile 可注入，测试不真 spawn）。 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { listInstalledSkills } from '../roles/skill-installer.js';
import { listInstalledPresets } from '../roles/preset-installer.js';
import { probeOcr } from './ocr-cli.js';
const firstLine = (text) => (text.split('\n')[0] ?? '').trim();
function probeCli(bin, deps) {
    const exec = deps.execFileFn ?? execFile;
    return new Promise((resolve) => {
        try {
            exec(bin, ['--version'], { timeout: deps.versionTimeoutMs ?? 5_000 }, (err, stdout) => {
                if (err) {
                    resolve({ present: false });
                    return;
                }
                const version = firstLine(String(stdout));
                resolve(version ? { present: true, version } : { present: true });
            });
        }
        catch {
            resolve({ present: false });
        }
    });
}
export function createCapabilityProbe(deps = {}) {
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
            const input = {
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
