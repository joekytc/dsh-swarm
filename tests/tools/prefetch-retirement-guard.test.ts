import { describe, it, expect } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import { assertNoRetiredPlanningTools, registerMainSessionTools } from '../../src/tools/main-session-tools.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { WikiVaultClient } from '../../src/wiki/wiki-vault-client.js';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const RETIRED_PLANNING_TOOLS = ['planning_prefetch', 'planning_prd_collect'] as const;

/** A tool definition shaped like a residual legacy registration (stale installed lib or leftover persona asset). */
function residualTool(name: string): { name: string; description: string; parameters: Record<string, never>; output: { schema: { type: 'object' }; render: () => [] }; execute: () => Promise<Record<string, never>> } {
  return {
    name,
    description: `residual legacy registration of ${name}`,
    parameters: {},
    output: { schema: { type: 'object' as const }, render: () => [] },
    execute: async () => ({}),
  };
}

/** Host-shaped tools service: register() plus schemas() enumeration, like the dsh-tools runtime. */
function guardToolsService() {
  const defs: Array<{ name?: string }> = [];
  const tools = {
    register(def: { name?: string }): () => void { defs.push(def); return () => {}; },
    schemas(): Array<{ name: string }> {
      return defs.filter((def) => typeof def.name === 'string').map((def) => ({ name: def.name as string }));
    },
  };
  return { tools, visibleNames: () => defs.map((def) => def.name).filter((name): name is string => typeof name === 'string') };
}

function guardCtx(svc: KanbanService, tools: ReturnType<typeof guardToolsService>['tools']): Context {
  return {
    get(key: string) {
      if (key === 'tools') return tools;
      if (key === 'kanban') return { service: svc };
      if (key === 'wiki') return new WikiVaultClient(() => ({ baseUrl: 'http://mock', pagePrefix: 'projects/' }));
      return undefined;
    },
  } as unknown as Context;
}

function tempKanbanService(): { svc: KanbanService; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'prefetch-guard-'));
  return { svc: new KanbanService(new FileEventStore(dir)), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe('prefetch retirement guard', () => {
  it('production main-session tool set excludes retired planning tools', () => {
    const { svc, cleanup } = tempKanbanService();
    try {
      const { tools, visibleNames } = guardToolsService();
      expect(() => registerMainSessionTools(guardCtx(svc, tools), { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never)).not.toThrow();
      const names = visibleNames();
      // Registration sanity: the assembly actually produced the official surface.
      expect(names).toContain('kanban_route');
      expect(names).toContain('planning_checklist_save');
      for (const retired of RETIRED_PLANNING_TOOLS) {
        expect(names, retired).not.toContain(retired);
      }
    } finally {
      cleanup();
    }
  });

  for (const retired of RETIRED_PLANNING_TOOLS) {
    it(`simulated residual registration of ${retired} fails closed with recovery guidance`, () => {
      const { svc, cleanup } = tempKanbanService();
      try {
        const { tools, visibleNames } = guardToolsService();
        tools.register(residualTool(retired)); // stale persona asset registers before the plugin assembles
        let caught: unknown;
        try {
          registerMainSessionTools(guardCtx(svc, tools), { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never);
        } catch (error) { caught = error; }
        expect(caught).toBeInstanceOf(Error);
        const message = (caught as Error).message;
        expect(message).toContain(retired);
        expect(message).toContain('retired in 0.5.4');
        expect(message).toContain('>=0.5.4');
        expect(message).toContain('residual persona registration');
        expect(message).toContain('planning_research_code');
        // Fail closed: assembly aborted before any main-session scope registration.
        expect(visibleNames()).not.toContain('planning_checklist_save');
      } finally {
        cleanup();
      }
    });
  }

  it('assertNoRetiredPlanningTools denies retired names and passes the official surface', () => {
    expect(() => assertNoRetiredPlanningTools(['kanban_route', 'planning_checklist_save', 'sms_send'])).not.toThrow();
    expect(() => assertNoRetiredPlanningTools(['planning_checklist_save', 'planning_prefetch']))
      .toThrow(/planning_prefetch.*retired in 0\.5\.4/s);
    expect(() => assertNoRetiredPlanningTools(['planning_prd_collect'])).toThrow(/planning_prd_collect/);
  });
});
