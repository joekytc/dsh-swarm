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
    /** Deadline for the host preset registry listing (the slowest startup stage). */
    presetListTimeoutMs?: number;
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
    /**
     * Startup probe stage durations in milliseconds.
     *
     * The startup snapshot runs on every host restart, so a slow stage here
     * delays the whole desktop boot. The breakdown makes that cost locatable
     * instead of guesswork.
     */
    probeMs?: {
        runtimeFacts: number;
        toolsSchemas: number;
        presets: number;
        /** Combined window of the two parallel CLI version probes. */
        cliProbes: number;
        total: number;
    };
    /** Stages that missed their startup deadline; the snapshot stays informational. */
    pending?: string[];
}
/** Stage timings collected while reading the runtime capability facts. */
export interface CapabilityProbeTimings {
    toolsSchemas?: number;
    presets?: number;
}
export declare function createCapabilityProbe(deps?: CapabilityProbeDeps): CapabilityProbe;
/** Read public, current-scope DSH registration facts; broken presets are never counted as available. */
export declare function readRuntimeCapabilityFacts(source: unknown, timings?: CapabilityProbeTimings): Promise<RuntimeCapabilityFacts>;
/** Startup snapshot is informational only; requirement hard gates run again in the clarification session. */
export declare function probeStartupCapabilities(source: unknown, deps?: CapabilityProbeDeps): Promise<StartupCapabilityTable>;
