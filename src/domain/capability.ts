// src/domain/capability.ts
/** 能力三态快照：需求澄清阶段探测并冻结，/openspec 与角色会话只读。 */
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
  hardMcpDependencies?: string[];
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

export interface CapabilityProbeOptions {
  workspaceDir?: string | null;
  mcpServers?: string[];
  registeredPresets?: string[];
  requiredPresets?: string[];
  hardMcpDependencies?: string[];
  ocrPackage?: { packageName: string; version: string } | null;
}

export interface CapabilityProbe {
  probe(repo: string, opts?: CapabilityProbeOptions): Promise<CapabilityInput>;
}

export interface CapabilityInstaller {
  install(action: Extract<CapabilityAction, { kind: 'install' }>, repo: string): Promise<{ ok: boolean; version?: string; error?: string }>;
}

export const OPENSPEC_PACKAGE = '@fission-ai/openspec';
export const OPENSPEC_VERSION = '1.8.0';
export const MCP_SERVERS = ['tapd', 'semble', 'codegraph'] as const;
export type McpServer = typeof MCP_SERVERS[number];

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
  const hardMcpDependencies = unique(input.hardMcpDependencies ?? []).filter((name) => (MCP_SERVERS as readonly string[]).includes(name));
  const missingMcp = hardMcpDependencies.filter((name) => !mcp[name as keyof typeof mcp]);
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

/** 冻结快照是否阻断建链：只有 hard 依赖缺失才 blocked，degraded 一律放行。 */
export function isCapabilitySnapshotBlocked(snapshot: CapabilitySnapshot): boolean {
  return snapshot.openspec.state === 'blocked' || snapshot.presets.state === 'blocked';
}

/** 降级/阻断留痕：清单页与建链指引共用的缺口摘要；空数组=全部可用。 */
export function capabilityGaps(snapshot: CapabilitySnapshot): string[] {
  const gaps: string[] = [];
  if (snapshot.openspec.state === 'blocked') gaps.push('OpenSpec 工作区不可用（blocked）');
  else if (snapshot.openspec.state === 'degraded') gaps.push('OpenSpec 布局缺失（degraded）：建链时由 P 创建 openspec/changes/<change>/ 三件套');
  if (snapshot.presets.state === 'blocked') gaps.push('必需 preset 未注册（blocked）');
  else if (snapshot.presets.state === 'degraded') gaps.push('preset 未注册（degraded）');
  if (snapshot.skills.state === 'degraded') gaps.push('skill 未安装（degraded）：仅影响效率');
  const missingMcp = MCP_SERVERS.filter((name) => !snapshot.mcp[name]);
  if (missingMcp.length > 0) gaps.push('MCP 未注册：' + missingMcp.join('、') + '（按任务降级）');
  if (snapshot.ocr.state === 'degraded') gaps.push('OCR CLI 缺失（degraded）：直接依据 diff、源码和验证证据独立审查，记录 OCR 未执行');
  return gaps;
}

/** 清单页人读段：状态 + 缺口，保证降级不静默。 */
export function formatCapabilitySnapshot(snapshot: CapabilitySnapshot): string {
  const lines = ['## 能力快照', ''];
  lines.push(`- OpenSpec：layout=${snapshot.openspec.layout}，validator=${snapshot.openspec.validator}${snapshot.openspec.version ? '@' + snapshot.openspec.version : ''}，state=${snapshot.openspec.state}`);
  lines.push(`- skills：${snapshot.skills.installed.join('、') || '（无）'}（${snapshot.skills.state}）`);
  lines.push(`- presets：${snapshot.presets.registered.join('、') || '（无）'}（${snapshot.presets.state}）`);
  lines.push(`- MCP：${MCP_SERVERS.map((name) => `${name}=${snapshot.mcp[name] ? '✓' : '✗'}`).join(' / ')}`);
  lines.push(`- OCR：${snapshot.ocr.available ? 'available' : 'missing'}（${snapshot.ocr.mode}，${snapshot.ocr.state}）`);
  const gaps = capabilityGaps(snapshot);
  lines.push(`- 缺口：${gaps.length > 0 ? gaps.join('；') : '（无）'}`);
  return lines.join('\n');
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isState = (v: unknown): v is CapabilityState => v === 'available' || v === 'degraded' || v === 'blocked';
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** 快照结构校验：清单机读段往返后仍须是合法三态快照。 */
export function validateCapabilitySnapshot(value: unknown): string[] {
  if (!isObject(value)) return ['capabilities must be an object'];
  const errors: string[] = [];
  const openspec = value['openspec'];
  if (!isObject(openspec)) {
    errors.push('capabilities.openspec must be an object');
  } else {
    if (typeof openspec['layout'] !== 'boolean') errors.push('capabilities.openspec.layout must be a boolean');
    if (openspec['validator'] !== 'local' && openspec['validator'] !== 'cli') errors.push('capabilities.openspec.validator must be "local" or "cli"');
    if (!isState(openspec['state'])) errors.push('capabilities.openspec.state must be available|degraded|blocked');
    if (openspec['version'] !== undefined && typeof openspec['version'] !== 'string') errors.push('capabilities.openspec.version must be a string when present');
  }
  for (const key of ['skills', 'presets'] as const) {
    const section = value[key];
    const field = key === 'skills' ? 'installed' : 'registered';
    if (!isObject(section)) errors.push(`capabilities.${key} must be an object`);
    else {
      if (!isStringArray(section[field])) errors.push(`capabilities.${key}.${field} must be an array of strings`);
      if (!isState(section['state'])) errors.push(`capabilities.${key}.state must be available|degraded|blocked`);
    }
  }
  const mcp = value['mcp'];
  if (!isObject(mcp)) {
    errors.push('capabilities.mcp must be an object');
  } else {
    for (const name of MCP_SERVERS) {
      if (typeof mcp[name] !== 'boolean') errors.push(`capabilities.mcp.${name} must be a boolean`);
    }
  }
  const ocr = value['ocr'];
  if (!isObject(ocr)) {
    errors.push('capabilities.ocr must be an object');
  } else {
    if (typeof ocr['available'] !== 'boolean') errors.push('capabilities.ocr.available must be a boolean');
    if (ocr['mode'] !== 'managed' && ocr['mode'] !== 'degraded') errors.push('capabilities.ocr.mode must be "managed" or "degraded"');
    if (!isState(ocr['state'])) errors.push('capabilities.ocr.state must be available|degraded|blocked');
  }
  return errors;
}
