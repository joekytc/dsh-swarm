import { describe, expect, it, vi } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import { createScope } from '@deepseek-ai/dsh-scope';
import { ToolRuntime, defineTool } from '@deepseek-ai/dsh-tools';
import { installRoleTools } from '../../src/roles/toolsets.js';
import { registerScopedToolIdempotent, isScopedToolDuplicateError, brandScopedTool } from '../../src/roles/scoped-tool-registration.js';
import { resumeOrReuse, markRoleComposition, getSessionComposition } from '../../src/dispatcher/session-identity.js';

function runtimeFixture() {
  const root = new Context();
  root.provide('systemPrompt', { tools: () => () => {} } as never);
  new ToolRuntime(root);
  const agent: { ctx?: Context; session: unknown; followup?: unknown; whenIdle?: unknown } = { session: { header: {} } };
  const scope = createScope(root, agent);
  agent.ctx = scope.ctx;
  return { root, agent, scope };
}

describe('scoped tool registration idempotency (hot-reload resume repair)', () => {
  it('installRoleTools twice on the same agent scope does not throw duplicate and keeps kanban_complete visible', async () => {
    const { root, agent, scope } = runtimeFixture();
    try {
      await installRoleTools(agent.ctx!, 'd', { kanban: {} as never, wiki: {} as never });
      const firstNames = root.tools.schemas(agent).map(s => s.name).sort();
      expect(firstNames).toContain('kanban_show');
      expect(firstNames).toContain('kanban_complete');
      await expect(installRoleTools(agent.ctx!, 'd', { kanban: {} as never, wiki: {} as never })).resolves.toBeUndefined();
      const secondNames = root.tools.schemas(agent).map(s => s.name).sort();
      expect(secondNames).toEqual(firstNames);
      expect(root.tools.get('kanban_show', agent)).toBeDefined();
      expect(root.tools.get('kanban_complete', agent)).toBeDefined();
    } finally { await scope.dispose(); }
  });

  it('registerScopedToolIdempotent skips a tool already visible in the scope and registers a new one once', async () => {
    const { root, agent, scope } = runtimeFixture();
    try {
      const registry = { register: vi.fn((def: { name: string }) => root.tools.register(def as never)), get: (n: string, s?: unknown) => root.tools.get(n, s as never) };
      const tool = (name: string) => defineTool({ name, description: name, parameters: {}, output: { schema: { type: 'json' }, render: () => [] }, async execute() { return {}; } });
      const owned = () => brandScopedTool(tool('kanban_show'), { role: 'd', taskId: 't_d' });
      expect(registerScopedToolIdempotent(agent.ctx, registry, owned())).toBe(true);
      expect(registerScopedToolIdempotent(agent.ctx, registry, owned())).toBe(false);
      // a different owner must not silently take over the same tool name in one scope
      expect(() => registerScopedToolIdempotent(agent.ctx, registry, brandScopedTool(tool('kanban_show'), { role: 'd', taskId: 't_other' })))
        .toThrow(/already registered in this scope for role=d task=t_d/);
      expect(registry.register).toHaveBeenCalledTimes(1);
      expect(root.tools.get('kanban_show', agent)).toBeDefined();
    } finally { await scope.dispose(); }
  });

  it('falls back to treating the host duplicate error as already registered, and rethrows other errors', async () => {
    const { agent, scope } = runtimeFixture();
    try {
    expect(isScopedToolDuplicateError(new Error('tool "kanban_show" is already registered in this scope'))).toBe(true);
    expect(isScopedToolDuplicateError(new Error('boom'))).toBe(false);
    const registry = { register: vi.fn(() => { throw new Error('tool "x" is already registered in this scope'); }) };
    // pre-fix same-layer registration (no owner brand) counts as already registered
    expect(registerScopedToolIdempotent({}, registry, { name: 'x' })).toBe(false);
    // same owner brand also counts as already registered
    const ownedRegistry = { register: vi.fn(() => { throw new Error('tool "y" is already registered in this scope'); }), get: () => ({ name: 'y', [Symbol.for('dsh-swarm.scoped-tool-owner')]: { role: 'd', taskId: 't_d' } }) };
    expect(registerScopedToolIdempotent(agent.ctx, ownedRegistry, brandScopedTool({ name: 'y' }, { role: 'd', taskId: 't_d' }))).toBe(false);
    // a different owner in the same layer is a real conflict
    expect(() => registerScopedToolIdempotent(agent.ctx, ownedRegistry, brandScopedTool({ name: 'y' }, { role: 'd', taskId: 't_other' }))).toThrow(/already registered in this scope for role=d task=t_d/);
    const failing = { register: vi.fn(() => { throw new Error('boom'); }) };
    expect(() => registerScopedToolIdempotent(agent.ctx, failing, brandScopedTool({ name: 'x' }, { role: 'd', taskId: 't' }))).toThrow('boom');
    } finally { await scope.dispose(); }
  });

  it('resumeOrReuse repairs a live session whose composition marker was lost after module reload', async () => {
    const { root, agent, scope } = runtimeFixture();
    try {
      // live incarnation has no marker (WeakMap reset by hot reload) and no role tools yet
      expect(getSessionComposition(agent)).toBeUndefined();
      const setup = vi.fn(async (c: Context, a?: unknown) => {
        await installRoleTools(c, 'd', { kanban: {} as never, wiki: {} as never });
        if (a) markRoleComposition(a, { role: 'd', taskId: 't_d' });
      });
      const agents = { get: (id: string) => (id === 'kbn-t_d' ? agent as never : undefined), resume: vi.fn() };
      const reused = await resumeOrReuse(agents as never, 'kbn-t_d', { setup, role: 'd', taskId: 't_d' });
      expect(reused).toBe(agent);
      expect(setup).toHaveBeenCalledTimes(1);
      expect(root.tools.get('kanban_complete', agent)).toBeDefined();
      expect(getSessionComposition(agent)).toEqual({ role: 'd', taskId: 't_d' });
      // a second resume with the marker present reuses without re-running setup
      await resumeOrReuse(agents as never, 'kbn-t_d', { setup, role: 'd', taskId: 't_d' });
      expect(setup).toHaveBeenCalledTimes(1);
    } finally { await scope.dispose(); }
  });

  it('resumeOrReuse with a complete tool surface and no marker reuses without re-running setup', async () => {
    const { agent, scope } = runtimeFixture();
    try {
      await installRoleTools(agent.ctx!, 'd', { kanban: {} as never, wiki: {} as never });
      const setup = vi.fn();
      const agents = { get: () => agent as never, resume: vi.fn() };
      await resumeOrReuse(agents as never, 'kbn-t_d', { setup, role: 'd', taskId: 't_d' });
      expect(setup).not.toHaveBeenCalled();
    } finally { await scope.dispose(); }
  });
});
