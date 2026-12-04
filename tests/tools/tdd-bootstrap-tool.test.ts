import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildTddBootstrapTool, inferTddStack } from '../../src/tools/tdd-bootstrap-tool.js';
import type { TddPlanPayload, TddPlanV1 } from '../../src/domain/tdd-plan.js';
import type { BootstrapResult } from '../../src/services/tdd-bootstrap.js';

const payload: TddPlanPayload = {
  runner: 'vitest',
  command: ['npx', 'vitest', 'run', '{testFile}'],
  source: 'package.json#devDependencies.vitest',
  devDependencies: { vitest: '3.2.4', vite: '6.0.0', vue: '3.5.13' },
  writeFiles: [],
  testFiles: ['tests/unit/a.spec.ts'],
  testSkeleton: 'tests/unit/a.spec.ts',
  installCommand: ['npm', 'install', '--save-dev', 'vitest@3.2.4', 'vite@6.0.0', 'vue@3.5.13'],
  probeCommand: ['npx', 'vitest', '--version'],
};

const ok: BootstrapResult = { ok: true, mode: 'verified', files: [], deps: ['vite', 'vitest', 'vue'], rolledBack: false };

function tool(tddPlan: TddPlanV1 | null, opts: {
  run?: (p: TddPlanPayload, repo: string, meta: { stack?: string }) => Promise<BootstrapResult>;
  targetRepo?: string;
  workspaceDir?: string;
} = {}) {
  const kanban = {
    snapshot: async () => ({
      tasks: new Map([['t1', { id: 't1', chainId: 'c1', body: opts.targetRepo ? `TARGET_REPO=${opts.targetRepo}\nTARGET_BRANCH=main` : '' }]]),
      chains: new Map([['c1', { id: 'c1', specCardId: 's1', workspaceDir: opts.workspaceDir ?? '/session' }]]),
      specCards: new Map([['s1', opts.targetRepo
        ? {
            id: 's1', chainId: 'c1', status: 'approved', targetBranch: 'main',
            attachments: [{ name: 'target', kind: 'file-prefetch', ref: opts.targetRepo }], tddPlan,
          }
        : { id: 's1', tddPlan }]]),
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

function makeTargetWorktree(): { root: string; repo: string; worktree: string } {
  const root = mkdtempSync(join(tmpdir(), 'dsh-tdd-bootstrap-'));
  const repo = join(root, 'repo');
  const worktree = join(root, 'feature');
  mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 10_000 });
  git(repo, 'init', '-b', 'main');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'initial');
  git(repo, 'worktree', 'add', '-b', 'feature', worktree);
  return { root, repo, worktree };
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

  it('runs only in an approved linked worktree and infers the verified stack', async () => {
    const fixture = makeTargetWorktree();
    try {
      const built = tool({ version: 1, mode: 'tdd', plan: payload }, { targetRepo: fixture.repo });
      const result = await call(built, { repo: fixture.worktree }, '/session');
      expect(result).toEqual(ok);
      expect(built.run).toHaveBeenCalledWith(payload, realpathSync(fixture.worktree), { stack: 'vite-vue' });
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('rejects a repository outside the approved target worktrees', async () => {
    const fixture = makeTargetWorktree();
    const outside = mkdtempSync(join(tmpdir(), 'dsh-tdd-outside-'));
    try {
      const built = tool({ version: 1, mode: 'tdd', plan: payload }, { targetRepo: fixture.repo });
      const result = await call(built, { repo: outside, stack: 'vite-vue' }, '/session');
      expect(result).toMatchObject({ status: 'blocked' });
      expect(built.run).not.toHaveBeenCalled();
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('rejects the target repository root and unregistered directories within it', async () => {
    const fixture = makeTargetWorktree();
    const nested = join(fixture.repo, 'src');
    mkdirSync(nested);
    try {
      for (const repo of [fixture.repo, nested]) {
        const built = tool({ version: 1, mode: 'tdd', plan: payload }, { targetRepo: fixture.repo });
        expect(await call(built, { repo, stack: 'vite-vue' }, '/session')).toMatchObject({ status: 'blocked' });
        expect(built.run).not.toHaveBeenCalled();
      }
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('rejects a stack override that conflicts with the frozen plan', async () => {
    const fixture = makeTargetWorktree();
    try {
      const built = tool({ version: 1, mode: 'tdd', plan: payload }, { targetRepo: fixture.repo });
      const result = await call(built, { repo: fixture.worktree, stack: 'vite-react' }, '/session');
      expect(result).toMatchObject({ status: 'blocked' });
      expect(built.run).not.toHaveBeenCalled();
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('blocks callers without a bound D task', async () => {
    const kanban = { snapshot: async () => ({ tasks: new Map(), chains: new Map(), specCards: new Map() }) } as never;
    const built = buildTddBootstrapTool({ kanban, getCaller: () => ({ actor: 'd' }) });
    const out = await (built as unknown as { execute(a: unknown, e: unknown): Promise<Record<string, unknown>> }).execute({}, exec());
    expect(out).toEqual({ status: 'blocked', reason: 'tdd_bootstrap requires a bound task' });
  });

  it('refuses to bootstrap the chain workspace without an explicit worktree', async () => {
    const fixture = makeTargetWorktree();
    try {
      const built = tool({ version: 1, mode: 'tdd', plan: payload }, { targetRepo: fixture.repo, workspaceDir: fixture.worktree });
      const out = await call(built, {}, fixture.worktree);
      expect(out).toEqual({ status: 'blocked', reason: 'repo resolves to the chain workspace; refusing to bootstrap it' });
      expect(built.run).not.toHaveBeenCalled();
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('infers only the verified stacks', () => {
    expect(inferTddStack(payload)).toBe('vite-vue');
    expect(inferTddStack({ ...payload, devDependencies: { vitest: '3.2.4', vite: '6.0.0', react: '18.3.1' } })).toBe('vite-react');
    expect(inferTddStack({ ...payload, devDependencies: { vitest: '3.2.4', vue: '3.5.13' } })).toBeUndefined();
    expect(inferTddStack({ ...payload, devDependencies: { vitest: '3.2.4' } })).toBeUndefined();
  });
});
