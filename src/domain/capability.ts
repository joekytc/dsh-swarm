// src/domain/capability.ts
/** 能力三态快照：建链 preflight 冻结，角色与闸只读。 */
export type CapabilityState = 'available' | 'degraded' | 'blocked';

export interface CapabilitySnapshot {
  openspec: { layout: boolean; validator: 'local' | 'cli'; version?: string; state: CapabilityState };
  skills: { installed: string[]; state: CapabilityState };
  presets: { registered: string[]; state: CapabilityState };
  mcp: { tapd: boolean; semble: boolean; codegraph: boolean };
  ocr: { available: boolean; mode: 'managed' | 'degraded'; state: CapabilityState };
}

export interface CapabilityInput {
  workspaceDir: string | null;
  hasNodeToolchain: boolean;
  openspec: { cli: { present: boolean; version?: string }; layout: boolean };
  installedSkills: string[];
  registeredPresets: string[];
  mcpServers: string[];
  requiredPresets: string[];
  requiredMcp: string[];
  ocr: { cliPresent: boolean };
  /** OCR 安装包（配置提供）；缺省=不返回 install 动作，只降级。 */
  ocrPackage?: { packageName: string; version: string } | null;
}

export type CapabilityAction =
  | { kind: 'install'; target: 'openspec' | 'ocr'; packageName: string; version: string; scope: 'project' }
  | { kind: 'scaffold'; target: 'openspec'; changeRoot: string }
  | { kind: 'configure'; target: 'mcp'; servers: string[] }
  | { kind: 'continue-local'; target: 'openspec' }
  | { kind: 'cancel' };

export interface CapabilityGateResult {
  snapshot: CapabilitySnapshot;
  actions: CapabilityAction[];
  blocked: boolean;
}

export interface CapabilityProbe {
  probe(repo: string, opts?: { workspaceDir?: string | null }): Promise<CapabilityInput>;
}

export interface CapabilityInstaller {
  install(action: Extract<CapabilityAction, { kind: 'install' }>, repo: string): Promise<{ ok: boolean; version?: string; error?: string }>;
}

export const OPENSPEC_PACKAGE = '@fission-ai/openspec';
export const OPENSPEC_VERSION = '1.8.0';
export const MCP_SERVERS = ['tapd', 'semble', 'codegraph'] as const;

const hasValue = (v: string | null | undefined): v is string => typeof v === 'string' && v.trim().length > 0;
const unique = (xs: readonly string[]): string[] => [...new Set(xs)];

/** 纯合并：由探测输入决定三态与可选动作，不执行任何安装或探测。 */
export function resolveCapabilities(input: CapabilityInput): CapabilityGateResult {
  const actions: CapabilityAction[] = [];
  const workspaceDir = hasValue(input.workspaceDir) ? input.workspaceDir.trim() : null;
  const canInstall = workspaceDir !== null && input.hasNodeToolchain;

  let openspecState: CapabilityState;
  let openspecAction: CapabilityAction | null = null;
  if (workspaceDir === null) {
    openspecState = 'blocked';
  } else if (input.openspec.layout) {
    openspecState = 'available';
  } else {
    openspecState = 'degraded';
    actions.push({ kind: 'scaffold', target: 'openspec', changeRoot: workspaceDir.replace(/[\\/]+$/, '') + '/openspec/changes' });
  }
  const validator: 'local' | 'cli' = input.openspec.cli.present ? 'cli' : 'local';
  if (workspaceDir !== null && !input.openspec.cli.present) {
    actions.push({ kind: 'continue-local', target: 'openspec' });
    if (canInstall) openspecAction = { kind: 'install', target: 'openspec', packageName: OPENSPEC_PACKAGE, version: OPENSPEC_VERSION, scope: 'project' };
  }
  if (openspecAction) actions.push(openspecAction);

  const requiredPresets = unique(input.requiredPresets);
  const missingPresets = requiredPresets.filter((id) => !input.registeredPresets.includes(id));
  const presetsState: CapabilityState = missingPresets.length > 0
    ? 'blocked'
    : input.registeredPresets.length > 0 ? 'available' : 'degraded';

  const installedSkills = unique(input.installedSkills);
  const skillsState: CapabilityState = installedSkills.length > 0 ? 'available' : 'degraded';

  const mcp = {
    tapd: input.mcpServers.includes('tapd'),
    semble: input.mcpServers.includes('semble'),
    codegraph: input.mcpServers.includes('codegraph'),
  };
  const requiredMcp = unique(input.requiredMcp).filter((name) => (MCP_SERVERS as readonly string[]).includes(name));
  const missingMcp = requiredMcp.filter((name) => !mcp[name as keyof typeof mcp]);
  if (missingMcp.length > 0) actions.push({ kind: 'configure', target: 'mcp', servers: missingMcp });

  const ocrAvailable = input.ocr.cliPresent;
  const ocrState: CapabilityState = ocrAvailable ? 'available' : 'degraded';
  const ocrPackage = input.ocrPackage;
  if (!ocrAvailable && canInstall && ocrPackage && hasValue(ocrPackage.packageName) && hasValue(ocrPackage.version)) {
    actions.push({ kind: 'install', target: 'ocr', packageName: ocrPackage.packageName, version: ocrPackage.version, scope: 'project' });
  }

  const snapshot: CapabilitySnapshot = {
    openspec: {
      layout: input.openspec.layout,
      validator,
      ...(input.openspec.cli.version ? { version: input.openspec.cli.version } : {}),
      state: openspecState,
    },
    skills: { installed: installedSkills, state: skillsState },
    presets: { registered: unique(input.registeredPresets), state: presetsState },
    mcp,
    ocr: { available: ocrAvailable, mode: ocrAvailable ? 'managed' : 'degraded', state: ocrState },
  };

  const blocked = openspecState === 'blocked' || presetsState === 'blocked' || missingMcp.length > 0;
  return { snapshot, actions, blocked };
}
