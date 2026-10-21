/** 建链 preflight 探测：只读环境事实，不安装、不联网（execFile 可注入，测试不真 spawn）。 */
import { execFile } from 'node:child_process';
import type { CapabilityProbe } from '../domain/capability.js';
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
export declare function createCapabilityProbe(deps?: CapabilityProbeDeps): CapabilityProbe;
