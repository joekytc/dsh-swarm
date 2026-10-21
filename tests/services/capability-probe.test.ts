import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { createCapabilityProbe, type CapabilityProbeDeps } from '../../src/services/capability-probe.js';

const REPO = '/repo/target';

type ExecCall = { cmd: string; args: string[] };

function fakeExec(handler: (cmd: string) => { err?: Error; stdout?: string }): { fn: CapabilityProbeDeps['execFileFn']; calls: ExecCall[] } {
  const calls: ExecCall[] = [];
  const fn = ((cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
    calls.push({ cmd, args: [...args] });
    const r = handler(cmd);
    cb(r.err ?? null, r.stdout ?? '');
  }) as unknown as CapabilityProbeDeps['execFileFn'];
  return { fn, calls };
}

function baseDeps(over: Partial<CapabilityProbeDeps> = {}): CapabilityProbeDeps {
  return {
    exists: (p) => p === join(REPO, 'openspec', 'changes') || p === join(REPO, 'package.json'),
    installedSkills: () => ['llm-wiki-skill'],
    installedPresets: () => ['kanban-v'],
    mcpServers: () => ['tapd', 'codegraph'],
    ocrCliPresent: () => false,
    requiredPresets: ['kanban-v'],
    requiredMcp: ['tapd'],
    ...over,
  };
}

describe('capability probe', () => {
  it('探测布局/工具链/skill/preset/mcp/ocr 并组装 CapabilityInput', async () => {
    const { fn } = fakeExec(() => ({ stdout: '1.8.0\n' }));
    const input = await createCapabilityProbe(baseDeps({ execFileFn: fn })).probe(REPO, { workspaceDir: '/ws' });
    expect(input.workspaceDir).toBe('/ws');
    expect(input.hasNodeToolchain).toBe(true);
    expect(input.openspec).toEqual({ cli: { present: true, version: '1.8.0' }, layout: true });
    expect(input.installedSkills).toEqual(['llm-wiki-skill']);
    expect(input.registeredPresets).toEqual(['kanban-v']);
    expect(input.mcpServers).toEqual(['tapd', 'codegraph']);
    expect(input.requiredPresets).toEqual(['kanban-v']);
    expect(input.requiredMcp).toEqual(['tapd']);
    expect(input.ocr).toEqual({ cliPresent: false });
  });

  it('CLI 缺失：execFile 报错 → present=false，不抛错', async () => {
    const { fn } = fakeExec(() => ({ err: new Error('ENOENT') }));
    const input = await createCapabilityProbe(baseDeps({ execFileFn: fn })).probe(REPO, { workspaceDir: '/ws' });
    expect(input.openspec.cli).toEqual({ present: false });
  });

  it('优先使用目标仓库本地 node_modules/.bin 的 CLI', async () => {
    const localBin = join(REPO, 'node_modules', '.bin', 'openspec');
    const { fn, calls } = fakeExec(() => ({ stdout: '1.8.0\n' }));
    await createCapabilityProbe(baseDeps({
      execFileFn: fn,
      exists: (p) => p === localBin || p === join(REPO, 'package.json'),
    })).probe(REPO, { workspaceDir: '/ws' });
    expect(calls[0]?.cmd).toBe(localBin);
    expect(calls[0]?.args).toEqual(['--version']);
  });

  it('无工作区 → workspaceDir=null（交由 resolveCapabilities 判 blocked）', async () => {
    const { fn } = fakeExec(() => ({ err: new Error('ENOENT') }));
    const input = await createCapabilityProbe(baseDeps({ execFileFn: fn })).probe(REPO);
    expect(input.workspaceDir).toBeNull();
  });

  it('未配置硬依赖 → requiredPresets/requiredMcp 为空（可选能力只降级）', async () => {
    const { fn } = fakeExec(() => ({ err: new Error('ENOENT') }));
    const input = await createCapabilityProbe({
      execFileFn: fn, exists: () => false, installedSkills: () => [], installedPresets: () => [],
      mcpServers: () => [], ocrCliPresent: () => false,
    }).probe(REPO, { workspaceDir: '/ws' });
    expect(input.requiredPresets).toEqual([]);
    expect(input.requiredMcp).toEqual([]);
  });
});
