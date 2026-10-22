/** 能力三态快照：需求澄清阶段探测并冻结，/openspec 与角色会话只读。 */
export type CapabilityState = 'available' | 'degraded' | 'blocked';
export interface CapabilitySnapshot {
    openspec: {
        layout: boolean;
        validator: 'local' | 'cli';
        version?: string;
        state: CapabilityState;
    };
    skills: {
        installed: string[];
        state: CapabilityState;
    };
    presets: {
        registered: string[];
        state: CapabilityState;
    };
    mcp: {
        tapd: boolean;
        semble: boolean;
        codegraph: boolean;
    };
    ocr: {
        available: boolean;
        mode: 'managed' | 'degraded';
        state: CapabilityState;
    };
}
export interface CapabilityInput {
    workspaceDir: string | null;
    hasNodeToolchain: boolean;
    openspec: {
        cli: {
            present: boolean;
            version?: string;
        };
        layout: boolean;
    };
    installedSkills: string[];
    registeredPresets: string[];
    mcpServers: string[];
    requiredPresets: string[];
    hardMcpDependencies?: string[];
    ocr: {
        cliPresent: boolean;
    };
    /** OCR 安装包（配置提供）；缺省=不返回 install 动作，只降级。 */
    ocrPackage?: {
        packageName: string;
        version: string;
    } | null;
}
export type CapabilityAction = {
    kind: 'install';
    target: 'openspec' | 'ocr';
    packageName: string;
    version: string;
    scope: 'project';
} | {
    kind: 'scaffold';
    target: 'openspec';
    changeRoot: string;
} | {
    kind: 'configure';
    target: 'mcp';
    servers: string[];
} | {
    kind: 'continue-local';
    target: 'openspec';
} | {
    kind: 'cancel';
};
export interface CapabilityGateResult {
    snapshot: CapabilitySnapshot;
    actions: CapabilityAction[];
    blocked: boolean;
}
export interface CapabilityProbeOptions {
    workspaceDir?: string | null;
    mcpServers?: string[];
    registeredPresets?: string[];
    requiredPresets?: string[];
    hardMcpDependencies?: string[];
    ocrPackage?: {
        packageName: string;
        version: string;
    } | null;
}
export interface CapabilityProbe {
    probe(repo: string, opts?: CapabilityProbeOptions): Promise<CapabilityInput>;
}
export interface CapabilityInstaller {
    install(action: Extract<CapabilityAction, {
        kind: 'install';
    }>, repo: string): Promise<{
        ok: boolean;
        version?: string;
        error?: string;
    }>;
}
export declare const OPENSPEC_PACKAGE = "@fission-ai/openspec";
export declare const OPENSPEC_VERSION = "1.8.0";
export declare const MCP_SERVERS: readonly ["tapd", "semble", "codegraph"];
export type McpServer = typeof MCP_SERVERS[number];
/** 纯合并：由探测输入决定三态与可选动作，不执行任何安装或探测。 */
export declare function resolveCapabilities(input: CapabilityInput): CapabilityGateResult;
/** 冻结快照是否阻断建链：只有 hard 依赖缺失才 blocked，degraded 一律放行。 */
export declare function isCapabilitySnapshotBlocked(snapshot: CapabilitySnapshot): boolean;
/** 降级/阻断留痕：清单页与建链指引共用的缺口摘要；空数组=全部可用。 */
export declare function capabilityGaps(snapshot: CapabilitySnapshot): string[];
/** 清单页人读段：状态 + 缺口，保证降级不静默。 */
export declare function formatCapabilitySnapshot(snapshot: CapabilitySnapshot): string;
/** 快照结构校验：清单机读段往返后仍须是合法三态快照。 */
export declare function validateCapabilitySnapshot(value: unknown): string[];
