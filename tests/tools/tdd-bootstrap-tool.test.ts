import { describe, expect, it, vi } from 'vitest';
import { buildTddBootstrapTool, inferTddStack } from '../../src/tools/tdd-bootstrap-tool.js';
import type { TddPlanPayload, TddPlanV1 } from '../../src/domain/tdd-plan.js';
import type { BootstrapResult } from '../../src/services/tdd-bootstrap.js';

const payload: TddPlanPayload = {
  runner: 'vitest',
  command: ['npx', 'vitest', 'run', '{testFile}'],
  source: 'package.json#devDependencies.vitest',
  devDependencies: { vitest: '3.2.4', vue: '3.5.13' },
  writeFiles: [],
  testFiles: ['tests/unit/a.spec.ts'],
  testSkeleton: 'tests/unit/a.spec.ts',
  installCommand: ['npm', 'install', '--save-dev', 'vitest@3.2.4', 'vue@3.5.13'],
  probeCommand: ['npx', 'vitest', '--version'],
};

const ok: BootstrapResult = { ok: true, mode: 'verified', files: [], deps: ['vitest', 'vue'], rolledBack: false };

function tool(tddPlan: TddPlanV1 | null, opts: { run?: (p: TddPlanPayload, repo: string, meta: { stack?: string }) => Promise<BootstrapResult>; cwd?: string } = {}) {
  const kanban = {
    snapshot: async () => ({
      tasks: new Map([['t1', { id: 't1', chainId: 'c1' }]]),
      chains: new Map([['c1', { id: 'c1', specCardId: 's1' }]]),
      specCards: new Map([['s1', { id: 's1', tddPlan }]]),
    }),
  } as never;
  const run = vi.fn(opts.run ?? (async () => ok));
  return {
    run,
    tool: buildTddBootstrapTool({
      kanban,
      run,
      getCaller: () => ({ actor: 'd', boundTaskId: 't1' }),
    }),
  };
}

function exec(cwd = '/repo') {
  return { arguments: {}, agent: { session: { header: { cwd } } } } as never;
}

async function call(built: ReturnType<typeof tool>, args: Record<string, unknown> = {}, cwd = '/repo'): Promise<Record<string, unknown>> {
  return await (built.tool as unknown as { execute(a: unknown, e: unknown): Promise<Record<string, unknown>> }).execute(args, exec(cwd));
}

describe('tdd_bootstrap tool', () => {
  it('reports a missing frozen plan instead of running anything', async () => {
    const built = tool(null);
    expect(await call(built)).toEqual({ status: 'unavailable', reason: 'alarm-skip:tdd-plan-missing' });
    expect(built.run).not.toHaveBeenCalled();
  });

  it('skips unavailable plans and no-ops existing runners', async () => {
    const unavailable = tool({ version: 1, mode: 'unavailable', unavailable: { reason: 'no node', evidence: ['node missing'] } });
    expect(await call(unavailable)).toEqual({ status: 'skip', reason: 'tdd-unavailable' });
    const existing = tool({ version: 1, mode: 'tdd', existingRunner: { runner: 'vitest', command: ['npx', 'vitest'], source: 'package.json#scripts.test', testPattern: ['tests/**'], evidence: ['package.json'] } });
    expect(await call(existing)).toEqual({ status: 'noop', reason: 'existing-runner' });
    expect(existing.run).not.toHaveBeenCalled();
  });

  it('runs the frozen plan against the session cwd and infers the verified stack', async () => {
    const built = tool({ version: 1, mode: 'tdd', plan: payload });
    const result = await call(built);
    expect(result).toEqual(ok);
    expect(built.run).toHaveBeenCalledWith(payload, '/repo', { stack: 'vite-vue' });
  });

  it('accepts explicit repo/stack overrides', async () => {
    const built = tool({ version: 1, mode: 'tdd', plan: payload });
    await call(built, { repo: '/other', stack: 'vite-react' });
    expect(built.run).toHaveBeenCalledWith(payload, '/other', { stack: 'vite-react' });
  });

  it('blocks callers without a bound D task', async () => {
    const kanban = { snapshot: async () => ({ tasks: new Map(), chains: new Map(), specCards: new Map() }) } as never;
    const built = buildTddBootstrapTool({ kanban, getCaller: () => ({ actor: 'd' }) });
    const out = await (built as unknown as { execute(a: unknown, e: unknown): Promise<Record<string, unknown>> }).execute({}, exec());
    expect(out).toEqual({ status: 'blocked', reason: 'tdd_bootstrap requires a bound task' });
  });

  it('refuses to bootstrap the chain workspace without an explicit worktree', async () => {
    const kanban = {
      snapshot: async () => ({
        tasks: new Map([['t1', { id: 't1', chainId: 'c1' }]]),
        chains: new Map([['c1', { id: 'c1', specCardId: 's1', workspaceDir: '/repo' }]]),
        specCards: new Map([['s1', { id: 's1', tddPlan: { version: 1, mode: 'tdd', plan: payload } }]]),
      }),
    } as never;
    const run = vi.fn(async () => ok);
    const built = buildTddBootstrapTool({ kanban, run, getCaller: () => ({ actor: 'd', boundTaskId: 't1' }) });
    const out = await (built as unknown as { execute(a: unknown, e: unknown): Promise<Record<string, unknown>> })
      .execute({}, exec('/repo'));
    expect(out).toEqual({ status: 'blocked', reason: 'repo must be the task worktree (pass repo=<worktree path>); refusing to bootstrap the chain workspace' });
    expect(run).not.toHaveBeenCalled();
  });

  it('infers only the verified stacks', () => {
    expect(inferTddStack(payload)).toBe('vite-vue');
    expect(inferTddStack({ ...payload, devDependencies: { vitest: '3.2.4', react: '18.3.1' } })).toBe('vite-react');
    expect(inferTddStack({ ...payload, devDependencies: { vitest: '3.2.4' } })).toBeUndefined();
  });
});
