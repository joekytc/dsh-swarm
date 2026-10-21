import { describe, it, expect } from 'vitest';
import { resolveCapabilities, type CapabilityInput } from '../../src/domain/capability.js';

const baseInput = (over: Partial<CapabilityInput> = {}): CapabilityInput => ({
  workspaceDir: '/ws/repo',
  hasNodeToolchain: true,
  openspec: { cli: { present: false }, layout: true },
  installedSkills: ['llm-wiki-skill'],
  registeredPresets: ['kanban-v'],
  mcpServers: ['tapd'],
  requiredPresets: [],
  requiredMcp: [],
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

  it('requiredMcp 缺失 → blocked + configure；非必需缺失只记录', () => {
    const blocked = resolveCapabilities(baseInput({ mcpServers: ['tapd'], requiredMcp: ['semble'] }));
    expect(blocked.snapshot.mcp).toEqual({ tapd: true, semble: false, codegraph: false });
    expect(blocked.blocked).toBe(true);
    expect(blocked.actions).toContainEqual({ kind: 'configure', target: 'mcp', servers: ['semble'] });
    const optional = resolveCapabilities(baseInput({ mcpServers: ['tapd'], requiredMcp: [] }));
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
