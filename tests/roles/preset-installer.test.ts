// tests/roles/preset-installer.test.ts
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include';
import { installRolePresets, userPresetsRoot, mountOrRecompose, packagePresetsDir } from '../../src/roles/preset-installer.js';

describe('installRolePresets (swarm)', () => {
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'presets-')); process.env.DSH_HOME = home; });
  afterEach(() => { delete process.env.DSH_HOME; rmSync(home, { recursive: true, force: true }); });

  it('安装 swarm preset：agent.cordis.yml + preset.yml 落用户根，幂等可重复', async () => {
    const first = await installRolePresets({}, { registerWaitMs: 5 });
    expect(first.dirWritten).toContain('swarm');
    const dir = join(userPresetsRoot(), 'swarm');
    expect(existsSync(join(dir, 'agent.cordis.yml'))).toBe(true);
    expect(existsSync(join(dir, 'preset.yml'))).toBe(true);
    // 幂等：重复安装不抛错、仍成功
    const again = await installRolePresets({}, { registerWaitMs: 5 });
    expect(again.dirWritten).toContain('swarm');
  }, 15000);

  it('preset.yml 声明显示名与描述（GUI 选择器文案）', async () => {
    await installRolePresets({}, { registerWaitMs: 5 });
    const raw = readFileSync(join(userPresetsRoot(), 'swarm', 'preset.yml'), 'utf8');
    expect(raw).toContain('name: 蜂群模式');
    expect(raw).toContain('一句话需求直达交付');
  }, 15000);

  it('swarm preset 把讨论需求实现与中途开发动作归到 kanban_route intent=plan', async () => {
    const raw = readFileSync(join(packagePresetsDir(), 'swarm', 'agent.cordis.yml'), 'utf8');
    expect(raw).toContain('讨论需求实现');
    expect(raw).toContain('对话中途出现实现/改代码/建分支/worktree/提交等开发动作');
    expect(raw).toContain("kanban_route{intent:'plan'}");
  });

  it('Windows 角色 preset 挂载 pwsh（与 bash 同一平台条件）', async () => {
    for (const role of ['kanban-d', 'kanban-dt', 'kanban-p', 'kanban-pt', 'kanban-w']) {
      const raw = readFileSync(join(packagePresetsDir(), role, 'agent.cordis.yml'), 'utf8');
      expect(raw, role).toContain("name: '@deepseek-ai/dsh-tool-pwsh'");
      expect(raw, role).toContain("disabled: !!js process.platform !== 'win32'");
    }
  });

  it('安装产物的子代理派发深度上限为 1：kanban-d 双工具、kanban-dt 单工具', async () => {
    await installRolePresets({}, { registerWaitMs: 5 });
    // 产物路径来源：安装器路径一目录写目标 = $DSH_HOME/.agent-presets/<presetId>/agent.cordis.yml（userPresetsRoot()）
    const d = readFileSync(join(userPresetsRoot(), 'kanban-d', 'agent.cordis.yml'), 'utf8');
    const dt = readFileSync(join(userPresetsRoot(), 'kanban-dt', 'agent.cordis.yml'), 'utf8');
    expect((d.match(/maxDepth: 1/g) ?? []).length).toBe(2); // tool-subagent + tool-subagent-fork
    expect((dt.match(/maxDepth: 1/g) ?? []).length).toBe(1); // tool-subagent
    expect(d).not.toContain('maxDepth: 3');
    expect(dt).not.toContain('maxDepth: 3');
  }, 15000);

  it('取消中的插件不会在 dispose 后迟到注册 role presets', async () => {
    vi.useFakeTimers();
    try {
      const definitions: unknown[] = [];
      let registryReady = false;
      const registry = { register: async (definition: unknown) => { definitions.push(definition); return async () => {}; } };
      const controller = new AbortController();
      const pending = installRolePresets({ get: () => registryReady ? registry : undefined } as never, {
        registerWaitMs: 60_000,
        signal: controller.signal,
      });

      controller.abort();
      registryReady = true;
      await vi.advanceTimersByTimeAsync(500);
      const report = await pending;
      expect(report.runtimeMode).toBe('aborted');
      expect(report.runtimeRegistered).toEqual([]);
      expect(definitions).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('卸载等待并清理运行时注册的所有 preset', async () => {
    let unregistered = 0;
    let disposeLifecycle!: () => Promise<void>;
    const registry = {
      register: async () => async () => { await Promise.resolve(); unregistered += 1; },
    };
    const ctx = {
      get: (name: string) => name === 'agentPresets' ? registry : undefined,
      effect(execute: () => () => unknown) {
        const cleanup = execute();
        disposeLifecycle = async () => { await cleanup(); };
        return disposeLifecycle;
      },
    };

    const report = await installRolePresets(ctx as never, { registerWaitMs: 5 });
    expect(report.runtimeMode).toBe('runtime');
    expect(report.runtimeRegistered).toContain('swarm');

    await disposeLifecycle();

    expect(unregistered).toBe(report.runtimeRegistered.length);
  });
});

describe('角色 preset 提示词变量', () => {
  // 宿主 0.2.1 起 agent-loop 只注册 provider/model；引用其它变量会在首次组装时 fail-loud。
  const HOST_VARIABLES = new Set(['provider', 'model']);

  it('只用宿主已注册的提示词变量（未知变量会让角色会话起不来）', () => {
    const root = packagePresetsDir();
    const offenders: string[] = [];
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = join(root, entry.name, 'agent.cordis.yml');
      if (!existsSync(file)) continue;
      for (const match of readFileSync(file, 'utf8').matchAll(/\{\{([^{}]*)\}\}/g)) {
        if (!HOST_VARIABLES.has(match[1]!)) offenders.push(`${entry.name}: {{${match[1]}}}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('角色会话关闭技能目录（P0-2：无 available_skills 注入；P1：office 角色挂 tool-skill/tool-office）', () => {
  const ROLE_PRESETS = ['kanban-v', 'kanban-p', 'kanban-w', 'kanban-d', 'kanban-pt', 'kanban-dt'];
  // P1 office 蜂群：d/p/pt/dt 挂 tool-skill（激活 office 技能）+ tool-office（office_render/convert/recalculate）；v/w 保持不挂。
  const OFFICE_ROLES = ['kanban-d', 'kanban-p', 'kanban-pt', 'kanban-dt'];
  const NO_SKILL_ROLES = ['kanban-v', 'kanban-w'];

  it('角色 preset 不挂技能目录：无 skill-filesystem / available_skills（全部角色）', () => {
    for (const id of ROLE_PRESETS) {
      const raw = readFileSync(join(packagePresetsDir(), id, 'agent.cordis.yml'), 'utf8');
      expect(raw, id + ' must not mount the skill provider').not.toContain('dsh-skill-filesystem');
      expect(raw, id + ' must not render a skill catalog').not.toContain('<available_skills>');
    }
  });

  it('tool-skill/tool-office 按角色分化：v/w 不挂；d/p/pt/dt 挂 tool-skill + tool-office', () => {
    for (const id of NO_SKILL_ROLES) {
      const raw = readFileSync(join(packagePresetsDir(), id, 'agent.cordis.yml'), 'utf8');
      expect(raw, id + ' must not mount the skill loader').not.toContain('dsh-tool-skill');
      expect(raw, id + ' must not mount office tools').not.toContain('dsh-tool-office');
    }
    for (const id of OFFICE_ROLES) {
      const raw = readFileSync(join(packagePresetsDir(), id, 'agent.cordis.yml'), 'utf8');
      expect(raw, id + ' must mount the skill loader').toContain('dsh-tool-skill');
      expect(raw, id + ' must mount office tools').toContain('dsh-tool-office');
    }
  });

  it('首 3 条 user 消息静态部分 <20K 字符（persona 前缀，无技能目录）', () => {
    for (const id of ROLE_PRESETS) {
      const rows = load(readFileSync(join(packagePresetsDir(), id, 'agent.cordis.yml'), 'utf8'), {
        schema: entryListSchema,
      }) as Array<{ id?: string; config?: { prefix?: string } }>;
      const prefix = rows.find((row) => row.id === 'persona')?.config?.prefix ?? '';
      expect(prefix.length, id + ' persona prefix').toBeGreaterThan(0);
      expect(prefix.length, id + ' persona prefix must stay under 20K chars').toBeLessThan(20_000);
    }
  });
});

describe('mountOrRecompose（2026-09-21 scope 一次性绑定事故修复）', () => {
  const ctx = { marker: 'agent-ctx' };
  it('首次挂载：mount 成功 → 不触达 recompose', async () => {
    const mount = vi.fn(async () => undefined);
    const recompose = vi.fn(async () => undefined);
    await mountOrRecompose({ mount, recompose }, ctx, 'kanban-p');
    expect(mount).toHaveBeenCalledWith(ctx, 'kanban-p');
    expect(recompose).not.toHaveBeenCalled();
  });
  it('同 agentKey 二次挂载：mount 抛 already bound → 收敛为 recompose 官方重链', async () => {
    const mount = vi.fn(async () => { throw new Error('dsh-scope: scope key is already bound to a parent; re-linking requires the binding returned by the original bind'); });
    const recompose = vi.fn(async () => undefined);
    await mountOrRecompose({ mount, recompose }, ctx, 'kanban-p');
    expect(mount).toHaveBeenCalledTimes(1);
    expect(recompose).toHaveBeenCalledWith(ctx, 'kanban-p');
  });
  it('宿主缺 recompose 能力时 already-bound 原样上抛（不静默吞）', async () => {
    const mount = vi.fn(async () => { throw new Error('dsh-scope: scope key is already bound to a parent'); });
    await expect(mountOrRecompose({ mount }, ctx, 'kanban-p')).rejects.toThrow(/already bound to a parent/);
  });
  it('其它挂载错误（组合不可用等）原样上抛，不误走 recompose', async () => {
    const mount = vi.fn(async () => { throw new Error('agent-presets: refusing to compose an unscoped context'); });
    const recompose = vi.fn(async () => undefined);
    await expect(mountOrRecompose({ mount, recompose }, ctx, 'kanban-p')).rejects.toThrow(/unscoped context/);
    expect(recompose).not.toHaveBeenCalled();
  });
});
