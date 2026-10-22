import { describe, it, expect } from 'vitest';
import {
  resolveCapabilities, validateCapabilitySnapshot, isCapabilitySnapshotBlocked, capabilityGaps, formatCapabilitySnapshot,
  type CapabilityInput, type CapabilitySnapshot,
} from '../../src/domain/capability.js';

const baseInput = (over: Partial<CapabilityInput> = {}): CapabilityInput => ({
  workspaceDir: '/ws/repo',
  hasNodeToolchain: true,
  openspec: { cli: { present: false }, layout: true },
  installedSkills: ['llm-wiki-skill'],
  registeredPresets: ['kanban-v'],
  mcpServers: ['tapd'],
  requiredPresets: [],
  hardMcpDependencies: [],
  ocr: { cliPresent: true },
  ...over,
});

const installActions = (input: CapabilityInput) =>
  resolveCapabilities(input).actions.filter((a) => a.kind === 'install');

describe('resolveCapabilities · openspec', () => {
  it('布局存在 + 无 CLI → available 且 validator=local，链可建', () => {
    const r = resolveCapabilities(baseInput());
    expect(r.snapshot.openspec).toMatchObject({ layout: true, validator: 'local', state: 'available' });
    expect(r.blocked).toBe(false);
  });

  it('布局存在 + 有 CLI → validator=cli 并记录版本', () => {
    const r = resolveCapabilities(baseInput({ openspec: { cli: { present: true, version: '1.8.0' }, layout: true } }));
    expect(r.snapshot.openspec.validator).toBe('cli');
    expect(r.snapshot.openspec.version).toBe('1.8.0');
    expect(r.snapshot.openspec.state).toBe('available');
    expect(r.actions.some((a) => a.kind === 'install' && a.target === 'openspec')).toBe(false);
  });

  it('布局缺失 + 工作区可用 → degraded + scaffold，链可建', () => {
    const r = resolveCapabilities(baseInput({ openspec: { cli: { present: false }, layout: false } }));
    expect(r.snapshot.openspec.state).toBe('degraded');
    expect(r.blocked).toBe(false);
    expect(r.actions).toContainEqual({ kind: 'scaffold', target: 'openspec', changeRoot: '/ws/repo/openspec/changes' });
  });

  it('无工作区 → blocked', () => {
    const r = resolveCapabilities(baseInput({ workspaceDir: null }));
    expect(r.snapshot.openspec.state).toBe('blocked');
    expect(r.blocked).toBe(true);
  });
});

describe('resolveCapabilities · presets / skills / mcp', () => {
  it('requiredPresets 缺失 → blocked；非必需缺失只降级', () => {
    const blocked = resolveCapabilities(baseInput({ registeredPresets: ['kanban-v'], requiredPresets: ['kanban-d'] }));
    expect(blocked.snapshot.presets.state).toBe('blocked');
    expect(blocked.blocked).toBe(true);
    const optional = resolveCapabilities(baseInput({ registeredPresets: ['kanban-v'], requiredPresets: [] }));
    expect(optional.snapshot.presets.state).toBe('available');
    expect(optional.blocked).toBe(false);
    const empty = resolveCapabilities(baseInput({ registeredPresets: [] }));
    expect(empty.snapshot.presets.state).toBe('degraded');
    expect(empty.blocked).toBe(false);
  });

  it('skills 为空 → degraded（可选加速）', () => {
    const r = resolveCapabilities(baseInput({ installedSkills: [] }));
    expect(r.snapshot.skills).toEqual({ installed: [], state: 'degraded' });
    expect(r.blocked).toBe(false);
  });

  it('hardMcpDependencies 缺失 → blocked + configure；非必需缺失只记录', () => {
    const blocked = resolveCapabilities(baseInput({ mcpServers: ['tapd'], hardMcpDependencies: ['semble'] }));
    expect(blocked.snapshot.mcp).toEqual({ tapd: true, semble: false, codegraph: false });
    expect(blocked.blocked).toBe(true);
    expect(blocked.actions).toContainEqual({ kind: 'configure', target: 'mcp', servers: ['semble'] });
    const optional = resolveCapabilities(baseInput({ mcpServers: ['tapd'], hardMcpDependencies: [] }));
    expect(optional.blocked).toBe(false);
    expect(optional.snapshot.mcp.semble).toBe(false);
  });
});

describe('resolveCapabilities · 安装动作', () => {
  it('无 Node/package.json → 不返回 install 动作，只允许 continue-local', () => {
    const input = baseInput({
      hasNodeToolchain: false,
      openspec: { cli: { present: false }, layout: false },
      ocr: { cliPresent: false },
      ocrPackage: { packageName: '@alibaba-group/open-code-review', version: '1.0.0' },
    });
    const r = resolveCapabilities(input);
    expect(installActions(input)).toEqual([]);
    expect(r.actions).toContainEqual({ kind: 'continue-local', target: 'openspec' });
    expect(r.blocked).toBe(false);
  });

  it('CLI 缺失 + 有 Node → 返回固定版本的项目本地 install', () => {
    const installs = installActions(baseInput());
    expect(installs).toContainEqual({
      kind: 'install', target: 'openspec', packageName: '@fission-ai/openspec', version: '1.8.0', scope: 'project',
    });
  });

  it('ocr 缺失 → degraded/degraded 且不阻断；未配置包名不返回 install', () => {
    const r = resolveCapabilities(baseInput({ ocr: { cliPresent: false } }));
    expect(r.snapshot.ocr).toEqual({ available: false, mode: 'degraded', state: 'degraded' });
    expect(r.blocked).toBe(false);
    expect(r.actions.some((a) => a.kind === 'install' && a.target === 'ocr')).toBe(false);
  });

  it('ocr 缺失 + 配置包名 → 返回 ocr install', () => {
    const r = resolveCapabilities(baseInput({
      ocr: { cliPresent: false },
      ocrPackage: { packageName: '@alibaba-group/open-code-review', version: '1.0.0' },
    }));
    expect(r.actions).toContainEqual({
      kind: 'install', target: 'ocr', packageName: '@alibaba-group/open-code-review', version: '1.0.0', scope: 'project',
    });
  });
});

const snapshot = (over: Partial<CapabilitySnapshot> = {}): CapabilitySnapshot => ({
  openspec: { layout: true, validator: 'local', state: 'available' },
  skills: { installed: ['llm-wiki-skill'], state: 'available' },
  presets: { registered: ['kanban-v'], state: 'available' },
  mcp: { tapd: true, semble: true, codegraph: true },
  ocr: { available: true, mode: 'managed', state: 'available' },
  ...over,
});

describe('capability snapshot · 冻结与校验', () => {
  it('合法快照 JSON 往返后通过校验（清单机读段无损）', () => {
    const frozen = JSON.parse(JSON.stringify(snapshot({ openspec: { layout: false, validator: 'local', state: 'degraded' } })));
    expect(validateCapabilitySnapshot(frozen)).toEqual([]);
    expect(frozen).toEqual(snapshot({ openspec: { layout: false, validator: 'local', state: 'degraded' } }));
  });

  it('缺段/状态非法/validator 非法 → 逐条报错', () => {
    expect(validateCapabilitySnapshot(null).join('; ')).toContain('capabilities must be an object');
    const errors = validateCapabilitySnapshot({
      openspec: { layout: 'yes', validator: 'remote', state: 'ok' },
      skills: { installed: 'x', state: 'available' },
      presets: { registered: [], state: 'available' },
      mcp: { tapd: true },
      ocr: null,
    }).join('; ');
    expect(errors).toContain('capabilities.openspec.layout');
    expect(errors).toContain('capabilities.openspec.validator');
    expect(errors).toContain('capabilities.openspec.state');
    expect(errors).toContain('capabilities.skills.installed');
    expect(errors).toContain('capabilities.mcp.semble');
    expect(errors).toContain('capabilities.ocr');
  });

  it('只有 hard 依赖缺失才算 blocked（degraded 不阻断）', () => {
    expect(isCapabilitySnapshotBlocked(snapshot())).toBe(false);
    expect(isCapabilitySnapshotBlocked(snapshot({ openspec: { layout: true, validator: 'local', state: 'blocked' } }))).toBe(true);
    expect(isCapabilitySnapshotBlocked(snapshot({ presets: { registered: [], state: 'blocked' } }))).toBe(true);
    expect(isCapabilitySnapshotBlocked(snapshot({ ocr: { available: false, mode: 'degraded', state: 'degraded' } }))).toBe(false);
  });

  it('缺口摘要逐项留痕（降级不静默），全可用时为空', () => {
    expect(capabilityGaps(snapshot())).toEqual([]);
    const gaps = capabilityGaps(snapshot({
      openspec: { layout: false, validator: 'local', state: 'degraded' },
      skills: { installed: [], state: 'degraded' },
      mcp: { tapd: true, semble: false, codegraph: false },
      ocr: { available: false, mode: 'degraded', state: 'degraded' },
    }));
    expect(gaps.length).toBeGreaterThanOrEqual(4);
    expect(gaps.join('\n')).toContain('OpenSpec');
    expect(gaps.join('\n')).toContain('semble');
    expect(gaps.join('\n')).toContain('OCR');
  });

  it('人读段含 ## 能力快照 与各能力状态/缺口', () => {
    const text = formatCapabilitySnapshot(snapshot({ mcp: { tapd: true, semble: false, codegraph: true } }));
    expect(text.startsWith('## 能力快照')).toBe(true);
    expect(text).toContain('validator=local');
    expect(text).toContain('semble');
    expect(text).toContain('缺口');
  });
});
