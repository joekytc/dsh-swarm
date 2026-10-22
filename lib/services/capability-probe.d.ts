/** 建链 preflight 探测：只读环境事实，不安装、不联网（execFile 可注入，测试不真 spawn）。 */
import { execFile } from 'node:child_process';
import type { CapabilityProbe } from '../domain/capability.js';
export interface CapabilityProbeDeps {
    execFileFn?: typeof execFile;
    exists?: (path: string) => boolean;
    installedSkills?: () => string[];
    registeredPresets?: () => string[];
    mcpServers?: (repo: string) => string[] | Promise<string[]>;
    ocrCliPresent?: (repo: string) => boolean | Promise<boolean>;
    requiredPresets?: string[];
    hardMcpDependencies?: string[];
    ocrPackage?: {
        packageName: string;
        version: string;
    } | null;
    versionTimeoutMs?: number;
}
export interface RuntimeCapabilityFacts {
    mcpServers: string[];
    registeredPresets: string[];
    failedPresets: string[];
}
export interface StartupCapabilityTable extends RuntimeCapabilityFacts {
    openspecCli: {
        present: boolean;
        version?: string;
    };
    ocrCli: {
        installed: boolean;
        version: string;
    };
}
export declare function createCapabilityProbe(deps?: CapabilityProbeDeps): CapabilityProbe;
/** Read public, current-scope DSH registration facts; broken presets are never counted as available. */
export declare function readRuntimeCapabilityFacts(source: unknown): Promise<RuntimeCapabilityFacts>;
/** Startup snapshot is informational only; requirement hard gates run again in the clarification session. */
export declare function probeStartupCapabilities(source: unknown, deps?: CapabilityProbeDeps): Promise<StartupCapabilityTable>;
