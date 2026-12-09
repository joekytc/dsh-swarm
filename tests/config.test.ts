import { describe, it, expect } from 'vitest';
import { Config, type KanbanConfig } from '../src/config.js';
import { diffOverride, mergeConfig, projectEditable } from '../src/domain/config-override.js';

describe('kanban config', () => {
  it('defaults v2 new-chain admission to closed and accepts only the exact tri-state', () => {
    expect(Config({} as KanbanConfig).contracts).toEqual({ v2Admission: 'closed' });
    for (const v2Admission of ['closed', 'acceptance', 'open'] as const) {
      expect(Config({ contracts: { v2Admission } } as never).contracts?.v2Admission).toBe(v2Admission);
    }
    for (const v2Admission of ['', 'enabled', 'disable', 2, true]) {
      expect(() => Config({ contracts: { v2Admission } } as never)).toThrow();
    }
  });

  it('dispatcher defaults maxProtocolViolations=2 maxReworksPerRole pt=3 dt=3', () => {
    const cfg = Config({} as KanbanConfig);
    expect(cfg.dispatcher.maxProtocolViolations).toBe(2);
    expect(cfg.dispatcher.maxReworksPerRole).toEqual({ pt: 3, dt: 3 });
  });

  it('gates defaults maxTrueGreenFailures=5 without changing PT/DT rework limits', () => {
    const cfg = Config({} as KanbanConfig);
    expect(cfg.gates).toEqual({
      enabled: true,
      timeoutMs: 600000,
      maxTrueGreenFailures: 5,
      forbidden: ['rm -rf /', 'git push'],
    });
    expect(cfg.dispatcher.maxReworksPerRole).toEqual({ pt: 3, dt: 3 });
  });

  it('preserves an explicit positive integer GREEN failure limit and rejects invalid limits', () => {
    const cfg = Config({ gates: { maxTrueGreenFailures: 4 } } as never);
    expect(cfg.gates.maxTrueGreenFailures).toBe(4);

    for (const maxTrueGreenFailures of [0, -1, 1.5]) {
      expect(() => Config({ gates: { maxTrueGreenFailures } } as never)).toThrow();
    }
  });

  it('keeps the GREEN failure limit outside panel projections and overrides', () => {
    const defaults = Config({} as KanbanConfig);
    const baseline = {
      ...defaults,
      gates: {
        ...defaults.gates,
        maxTrueGreenFailures: 7,
      },
    };
    const snapshot = projectEditable(baseline);
    const editedSnapshot = {
      ...snapshot,
      wikiVault: { ...snapshot.wikiVault, pagePrefix: 'changed/' },
    };
    const override = diffOverride(baseline, editedSnapshot);
    const merged = mergeConfig(baseline, override);

    expect(snapshot).not.toHaveProperty('gates');
    expect(override).not.toHaveProperty('gates');
    expect(merged.gates.maxTrueGreenFailures).toBe(7);
  });

  it('roles.models item defaults reasoningEffort high and empty fallbacks', () => {
    const cfg = Config({ roles: { models: { d: { provider: 'ark', model: 'deepseek-v4-flash' } } } } as KanbanConfig);
    expect(cfg.roles.models.d?.reasoningEffort).toBe('high');
    expect(cfg.roles.models.d?.fallbacks).toEqual([]);
  });

  it('roles.chainFallback 默认空（不启用官方兜底）；fallbacks 超 2 个拒绝', () => {
    const cfg = Config({} as KanbanConfig);
    expect(cfg.roles.chainFallback).toEqual({ provider: '', model: '', reasoningEffort: 'high' });
    expect(() => Config({
      roles: { models: { d: { provider: 'p', model: 'm', fallbacks: [
        { provider: 'a', model: 'm1' }, { provider: 'b', model: 'm2' }, { provider: 'c', model: 'm3' },
      ] } } },
    } as KanbanConfig)).toThrow();
    const ok = Config({ roles: { models: { d: { provider: 'p', model: 'm', fallbacks: [{ provider: 'a', model: 'm1' }] } } } } as KanbanConfig);
    expect(ok.roles.models.d?.fallbacks).toHaveLength(1);
  });

  it('memory defaults enabled=true maxIndexEntries=8; prefixRoutes.learning=/learning send=/sms', () => {
    const cfg = Config({} as KanbanConfig);
    expect(cfg.memory).toEqual({ enabled: true, maxIndexEntries: 8 });
    expect(cfg.prefixRoutes.learning).toBe('/learning');
    expect(cfg.prefixRoutes.send).toBe('/sms');
  });

  it('evidenceReplay 默认关（重放永不无授权执行）+ 白名单默认含已知工具前缀', () => {
    const cfg = Config({} as KanbanConfig);
    expect(cfg.evidenceReplay.enabled).toBe(false);
    expect(cfg.evidenceReplay.timeoutMs).toBe(600000);
    expect(cfg.evidenceReplay.allowPrefixes).toContain('npx --no-install vitest');
    expect(cfg.evidenceReplay.allowPrefixes).toContain('npm test');
  });
});
