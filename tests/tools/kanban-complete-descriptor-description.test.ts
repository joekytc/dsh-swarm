import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { describeRoleDelivery } from '../../src/domain/role-contract.js';
import * as kanbanTools from '../../src/tools/kanban-tools.js';
import * as serviceModule from '../../src/domain/kanban-service.js';

const svc = () => new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'kb-desc-'))));

describe('kanban_complete carries descriptor-derived machine criteria', () => {
  it('points at the role descriptor instead of enumerating its fields', () => {
    const build = kanbanTools.buildKanbanTools as unknown as (...args: unknown[]) => Array<{ name?: string; parameters?: unknown }>;
    const complete = build(svc(), () => ({ actor: 'p' }), undefined, 'p').find(tool => tool.name === 'kanban_complete');
    expect(complete).toBeDefined();
    const descriptor = describeRoleDelivery('p', { phase: 'p', items: [], featurePushRequired: false });
    const declared = Object.keys(descriptor.schema.properties ?? {});
    const params = complete!.parameters as {
      properties?: { metadata?: { description?: string; properties?: Record<string, unknown> } };
    };
    const metaDescription = params.properties?.metadata?.description ?? '';
    // 引用式：指向 descriptor 工具，不复制它的字段清单。
    expect(metaDescription).toContain('role completion descriptor');
    expect(metaDescription).toContain('kanban_completion_descriptor');
    for (const key of declared) expect(metaDescription).not.toContain(key);
    expect(metaDescription).not.toContain('execution_plan.bootstrap must be an array');
    expect(metaDescription).not.toContain('six risk categories exactly once');
    // 键名仍由 descriptor 决定：声明集合 == descriptor 顶层键名集合。
    expect(Object.keys(params.properties?.metadata?.properties ?? {}).sort()).toEqual([...declared].sort());
  });

  it('keeps the descriptor as the single source of the declared key set for every role', () => {
    const build = kanbanTools.buildKanbanTools as unknown as (...args: unknown[]) => Array<{ name?: string; parameters?: unknown }>;
    const item = {
      id: '<plan item id>', obligationIds: [], targetIds: [], method: 'docs-only' as const, layer: '<layer>',
      runner: null, argv: [], cwd: '.', sourceRefs: [], selection: { kind: 'files' as const, values: [] },
      expectedAssertions: [], evidenceRequirements: [], gapId: null,
    };
    for (const role of ['p', 'pt', 'd', 'dt', 'w2', 'w3', 'v'] as const) {
      const complete = build(svc(), () => ({ actor: role }), undefined, role).find(tool => tool.name === 'kanban_complete');
      const descriptor = describeRoleDelivery(role, { phase: role, items: [item], featurePushRequired: false });
      const declared = Object.keys(descriptor.schema.properties ?? {});
      const params = complete!.parameters as { properties?: { metadata?: { properties?: Record<string, unknown> } } };
      expect(Object.keys(params.properties?.metadata?.properties ?? {}).sort(), role).toEqual([...declared].sort());
    }
  });

  it('reports field path, expectation, received value and fix for a missing delivery key', () => {
    const format = (serviceModule as unknown as {
      formatDeliveryRequiredReason?: (missing: string[], metadata: Record<string, unknown>) => string;
    }).formatDeliveryRequiredReason;
    expect(format).toBeTypeOf('function');
    const reason = format!(['kb_url', 'page_path'], { kb_url: '' });
    expect(reason).toContain('metadata.kb_url:');
    expect(reason).toContain('expected');
    expect(reason).toContain('received');
    expect(reason).toContain('fix:');
    expect(reason).toContain('metadata.page_path:');
  });
});
