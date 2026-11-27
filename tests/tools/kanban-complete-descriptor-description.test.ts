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
  it('derives delivery keys from describeRoleDelivery for a role-scoped toolset', () => {
    const build = kanbanTools.buildKanbanTools as unknown as (...args: unknown[]) => Array<{ name?: string; description?: string }>;
    const tools = build(svc(), () => ({ actor: 'p' }), undefined, 'p');
    const complete = tools.find(tool => tool.name === 'kanban_complete');
    expect(complete).toBeDefined();
    const descriptor = describeRoleDelivery('p', { phase: 'p', items: [], featurePushRequired: false });
    const declared = Object.keys(descriptor.schema.properties ?? {});
    const params = (complete as unknown as { parameters?: { properties?: { metadata?: { description?: string } } } }).parameters;
    const metaDescription = params?.properties?.metadata?.description ?? '';
    expect(metaDescription).toContain(declared.join(', '));
    expect(metaDescription).toContain('execution_plan.bootstrap must be an array');
    expect(metaDescription).toContain('six risk categories exactly once');
    expect(metaDescription).toContain('pt_risk.lowRisk must declare goalClear/localized/noSharedImpact/verificationSufficient/noImportantUnknown');
    expect(metaDescription).toContain('pt_decision.needed must agree with pt_risk');
    expect(metaDescription).toContain('pt_decision.reason must be non-empty');
    expect(metaDescription).not.toContain('Machine-readable handoff: changed_files/verification/kb_url...');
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
