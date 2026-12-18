import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readdir, readFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { preflightTddPlan } from '../../src/services/tdd-plan-preflight.js';

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, readdir: vi.fn(fs.readdir), readFile: vi.fn(fs.readFile) };
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

async function withRepo(run: (repo: string) => Promise<void>): Promise<void> {
  const repo = mkdtempSync(join(tmpdir(), 'tdd-plan-preflight-'));
  try {
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'test');
    mkdirSync(join(repo, 'tests'), { recursive: true });
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'repo', devDependencies: { vitest: '3.0.0' } }) + '\n');
    writeFileSync(join(repo, 'tests/a.test.js'), 'it("a", () => {});\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'baseline');
    await run(repo);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

const unavailablePlan = {
  version: 1 as const,
  mode: 'unavailable' as const,
  unavailable: { reason: 'no runner detected', evidence: ['planning scan'] },
};

const existingRunnerPlan = (source: string) => ({
  version: 1 as const,
  mode: 'tdd' as const,
  existingRunner: {
    runner: 'Vitest',
    command: ['pnpm', 'vitest', 'run', 'tests/a.test.js'],
    source,
    testPattern: ['tests/**/*.test.js'],
    evidence: ['package.json#vitest'],
  },
});

it('binds opaque methods to exact baseline argv independently of display names', async () => {
  await withRepo(async repo => {
    const command = ['suite-launch', 'verify', '{testFiles}'];
    writeFileSync(join(repo, 'build.json'), JSON.stringify({ methods: { verify: command } }));
    git(repo, 'add', 'build.json');
    git(repo, 'commit', '-qm', 'declare method');
    const plan = existingRunnerPlan('build.json#methods.verify');
    plan.existingRunner.runner = 'Internal suite';
    plan.existingRunner.evidence = [plan.existingRunner.source];
    for (const argv of [[...command, '--extra'], ['other', 'verify', '{testFiles}'], command]) {
      plan.existingRunner.command = argv;
      expect(await preflightTddPlan(repo, null, plan)).toMatchObject(argv === command ? { ok: true } : { ok: false, code: 'tdd-source-unverified' });
    }
  });
});

it('uses concrete declared scope and preserves ambiguity for competing methods', async () => {
  await withRepo(async repo => {
    writeFileSync(join(repo, 'package.json'), '{}');
    writeFileSync(join(repo, 'tests/check.opaque'), 'fixture');
    const command = ['opaque-check', 'tests/check.opaque'];
    for (const multiple of [false, true]) {
      const methods = multiple ? { verify: command, second: ['other', '{testFiles}'] } : { verify: command };
      writeFileSync(join(repo, 'build.json'), JSON.stringify({ methods }));
      git(repo, 'add', '.');
      git(repo, 'commit', '-qm', 'method discovery');
      expect(await preflightTddPlan(repo, null, unavailablePlan)).toMatchObject(multiple
        ? { ok: false, code: 'tdd-test-pattern-ambiguous', evidence: expect.arrayContaining(['build.json#methods.second']) }
        : { ok: false, code: 'tdd-runner-already-available', recommendation: {
          command, source: 'build.json#methods.verify', testPattern: ['tests/check.opaque'],
        } });
    }
  });
});

const bootstrapPlan = {
  version: 1 as const,
  mode: 'tdd' as const,
  plan: {
    runner: 'Vitest',
    command: ['pnpm', 'vitest', 'run', 'tests/a.test.js'],
    source: 'package.json#devDependencies.vitest',
    devDependencies: { vitest: '3.0.0' },
    writeFiles: [],
    testFiles: ['tests/a.test.js'],
    implementationFiles: [],
    testSkeleton: 'tests/a.test.js',
    installCommand: ['pnpm', 'add', '-D', 'vitest@3.0.0'],
    probeCommand: ['pnpm', 'vitest', '--version'],
  },
};

describe('planning TDD preflight', () => {
  it('recommends the evidenced runner instead of accepting a new bootstrap plan', async () => {
    await withRepo(async (repo) => {
      expect(await preflightTddPlan(repo, null, bootstrapPlan)).toMatchObject({
        ok: false,
        code: 'tdd-runner-already-available',
        recommendation: { runner: 'Vitest', testPattern: ['tests/**/*.test.js'] },
      });
    });
  });

  it('fails closed for a bootstrap plan when runner enumeration is incomplete', async () => {
    await withRepo(async (repo) => {
      const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      vi.mocked(readdir).mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
      try {
        expect(await preflightTddPlan(repo, null, bootstrapPlan, null)).toMatchObject({
          ok: false, code: 'tdd-scan-incomplete', scan: { complete: false },
        });
      } finally {
        vi.mocked(readdir).mockImplementation(real.readdir);
      }
    });
  });

  it('does not auto-pass unavailable when no runner is detected', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'tdd-preflight-empty-'));
    try {
      expect(await preflightTddPlan(repo, null, unavailablePlan)).toMatchObject({
        ok: false, code: 'tdd-runner-undetermined', scan: { complete: true, outcomes: expect.arrayContaining([{ path: 'package.json', status: 'absent' }, { path: 'Makefile', status: 'absent' }]) },
      });
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it('preserves nested package test boundaries', async () => {
    await withRepo(async (repo) => {
      rmSync(join(repo, 'tests'), { recursive: true });
      for (const name of ['a', 'b']) {
        mkdirSync(join(repo, `packages/${name}/tests`), { recursive: true });
        writeFileSync(join(repo, `packages/${name}/tests/${name}.test.ts`), '// test');
      }
      git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'nested suites');
      expect(await preflightTddPlan(repo, null, unavailablePlan)).toMatchObject({
        ok: false, code: 'tdd-test-pattern-ambiguous', evidence: expect.arrayContaining(['packages/a/tests/a.test.ts', 'packages/b/tests/b.test.ts']),
      });
    });
  });

  it.each(['default', 'include', 'unrelated-ci'])('recommends a single scope with compatible %s configuration evidence', async (kind) => {
    await withRepo(async (repo) => {
      if (kind === 'unrelated-ci') {
        mkdirSync(join(repo, '.github/workflows'), { recursive: true });
        writeFileSync(join(repo, '.github/workflows/lint.yml'), 'jobs:\n  lint:\n    steps:\n      - run: npm run lint\n');
      } else writeFileSync(join(repo, 'vitest.config.ts'), kind === 'include'
        ? "export default { test: { include: ['tests/**/*.test.js'] } };"
        : 'export default { test: { environment: "node" } };');
      git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'compatible config');
      expect(await preflightTddPlan(repo, null, unavailablePlan)).toMatchObject({
        ok: false, code: 'tdd-runner-already-available', recommendation: { testPattern: ['tests/**/*.test.js'],
          evidence: expect.arrayContaining([kind === 'unrelated-ci' ? '.github/workflows/lint.yml' : 'vitest.config.ts']),
        },
      });
    });
  });

  it('keeps imported configuration unresolved instead of assuming default scope', async () => {
    await withRepo(async (repo) => {
      writeFileSync(join(repo, 'vitest.config.ts'), "import config from './shared-config'; export default config;");
      writeFileSync(join(repo, 'shared-config.ts'), "export default { test: { include: ['integration/**/*.test.js'] } };");
      git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'imported config');
      expect(await preflightTddPlan(repo, null, unavailablePlan)).toMatchObject({ ok: false, code: 'tdd-test-pattern-ambiguous' });
    });
  });

  it.each(['test', 'unrelated'])('reconciles multiline CI %s commands', async (kind) => {
    await withRepo(async (repo) => {
      mkdirSync(join(repo, '.github/workflows'), { recursive: true });
      writeFileSync(join(repo, '.github/workflows/check.yml'), [
        'jobs:', '  check:', '    steps:', '      - run: |',
        kind === 'test' ? '          pnpm vitest run tests/unit' : '          npm run lint',
        '          echo done', '',
      ].join(String.fromCharCode(10)));
      git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'multiline commands');
      expect(await preflightTddPlan(repo, null, unavailablePlan)).toMatchObject({ ok: false,
        code: kind === 'test' ? 'tdd-test-pattern-ambiguous' : 'tdd-runner-already-available',
      });
    });
  });

  it('keeps a conflicting explicit include unresolved', async () => {
    await withRepo(async (repo) => {
      writeFileSync(join(repo, 'vitest.config.ts'), "export default { test: { include: ['integration/**/*.test.js'] } };");
      git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'conflicting config');
      expect(await preflightTddPlan(repo, null, unavailablePlan)).toMatchObject({ ok: false, code: 'tdd-test-pattern-ambiguous' });
    });
  });

  it('keeps independently configured suites unresolved even with one filename convention', async () => {
    await withRepo(async (repo) => {
      for (const suite of ['unit', 'integration']) {
        writeFileSync(join(repo, `vitest.${suite}.config.ts`), `export default { test: { include: ['tests/${suite}/**/*.test.js'] } };`);
      }
      writeFileSync(join(repo, 'package.json'), JSON.stringify({ devDependencies: { vitest: '3.0.0' }, scripts: {
        'test:unit': 'vitest run --config vitest.unit.config.ts', 'test:integration': 'vitest run --config vitest.integration.config.ts',
      } }));
      git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'independent configs');
      expect(await preflightTddPlan(repo, null, unavailablePlan)).toMatchObject({
        ok: false, code: 'tdd-test-pattern-ambiguous', evidence: expect.arrayContaining(['vitest.unit.config.ts', 'vitest.integration.config.ts', 'package.json#scripts.test:unit']),
      });
    });
  });

  it('records absent manifests separately from observed evidence and reads beyond the first runner', async () => {
    await withRepo(async (repo) => {
      writeFileSync(join(repo, 'Makefile'), 'test:\n\t@echo custom\n');
      git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'make target');
      const result = await preflightTddPlan(repo, null, unavailablePlan);
      expect(result).toMatchObject({ scan: { complete: true, outcomes: expect.arrayContaining([
        { path: 'package.json', status: 'observed' }, { path: 'go.mod', status: 'absent' }, { path: 'Makefile', status: 'observed' },
      ]) } });
      expect('recommendation' in result ? result.recommendation?.evidence : []).not.toContain('go.mod');
    });
  });

  it.each(['root', 'nested'])('fails closed on %s enumeration errors', async (level) => {
    const repo = mkdtempSync(join(tmpdir(), 'tdd-preflight-scan-error-'));
    const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    try {
      mkdirSync(join(repo, 'tests'));
      writeFileSync(join(repo, 'tests/a.test.js'), '// test');
      writeFileSync(join(repo, 'package.json'), JSON.stringify({ devDependencies: { vitest: '3.0.0' } }));
      vi.mocked(readdir).mockImplementation(((path: string, options: unknown) => {
        if (String(path) === `${repo}/${level === 'root' ? '' : 'tests/'}`) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return real.readdir(path, options as { withFileTypes: true });
      }) as typeof readdir);
      expect(await preflightTddPlan(repo, null, unavailablePlan)).toMatchObject({
        ok: false, code: 'tdd-scan-incomplete', scan: { complete: false, errors: expect.arrayContaining([expect.objectContaining({ operation: 'enumerate', path: level === 'root' ? '.' : 'tests/' })]) },
      });
    } finally { vi.mocked(readdir).mockImplementation(real.readdir); rmSync(repo, { recursive: true, force: true }); }
  });

  it('fails closed when an enumerated manifest cannot be read', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'tdd-preflight-read-error-'));
    const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    try {
      writeFileSync(join(repo, 'package.json'), '{}');
      vi.mocked(readFile).mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
      expect(await preflightTddPlan(repo, null, unavailablePlan)).toMatchObject({
        ok: false, code: 'tdd-scan-incomplete', scan: { complete: false, outcomes: expect.arrayContaining([{ path: 'package.json', status: 'unreadable' }]) },
      });
    } finally { vi.mocked(readFile).mockImplementation(real.readFile); rmSync(repo, { recursive: true, force: true }); }
  });

  it('includes a repository-derived testPattern in a known recommendation', async () => {
    await withRepo(async (repo) => {
      expect(await preflightTddPlan(repo, null, unavailablePlan)).toMatchObject({
        recommendation: { runner: 'Vitest', testPattern: ['tests/**/*.test.js'], evidence: expect.arrayContaining(['tests/a.test.js']) },
      });
    });
  });

  it('keeps a known runner without test-scope evidence unresolved', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'tdd-preflight-no-scope-'));
    try {
      writeFileSync(join(repo, 'package.json'), JSON.stringify({ devDependencies: { vitest: '3.0.0' } }));
      expect(await preflightTddPlan(repo, null, unavailablePlan)).toMatchObject({
        ok: false, code: 'tdd-runner-undetermined', evidence: expect.arrayContaining(['package.json#devDependencies.vitest']),
      });
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it('retains an unrecognized package test script target as evidence without inventing a runner', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'tdd-preflight-custom-script-'));
    try {
      mkdirSync(join(repo, 'scripts'), { recursive: true });
      mkdirSync(join(repo, 'tests'), { recursive: true });
      writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node scripts/check-ask.mjs' } }));
      writeFileSync(join(repo, 'scripts/check-ask.mjs'), 'import assert from "node:assert/strict";\nassert.equal(1, 1);\n');
      writeFileSync(join(repo, 'tests/ask.test.js'), '// evidence for a local suite\n');

      const result = await preflightTddPlan(repo, null, unavailablePlan);

      expect(result).toMatchObject({ ok: false, code: 'tdd-runner-undetermined' });
      expect('recommendation' in result ? result.recommendation : undefined).toBeUndefined();
      expect('evidence' in result ? result.evidence : []).toContain('scripts/check-ask.mjs');
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it('rejects ambiguous test conventions with both files as evidence', async () => {
    await withRepo(async (repo) => {
      writeFileSync(join(repo, 'tests/b.spec.js'), 'it("b", () => {});');
      git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'second convention');
      expect(await preflightTddPlan(repo, null, unavailablePlan)).toMatchObject({
        ok: false, code: 'tdd-test-pattern-ambiguous', evidence: expect.arrayContaining(['tests/a.test.js', 'tests/b.spec.js']),
      });
    });
  });

  it('preflights existingRunner when both branches are present', async () => {
    await withRepo(async (repo) => {
      const both = { ...existingRunnerPlan('package.json#vitest'), plan: {
        runner: 'Vitest', command: ['pnpm', 'vitest', 'run', 'tests/a.test.js'], source: 'missing.json#runner',
        devDependencies: { vitest: '3.0.0' }, writeFiles: [{ path: 'missing.json', content: 'runner', sha256: createHash('sha256').update('runner').digest('hex') }], testFiles: ['tests/a.test.js'], implementationFiles: [],
        testSkeleton: 'tests/a.test.js', installCommand: ['pnpm', 'add', '-D', 'vitest'], probeCommand: ['pnpm', 'vitest', '--version'],
      } };
      expect(await preflightTddPlan(repo, null, both)).toMatchObject({
        ok: true, source: { path: 'package.json', anchor: 'vitest' }, scope: { kind: 'explicit-files', files: ['tests/a.test.js'] },
      });
      both.existingRunner.source = 'missing.json#runner';
      both.plan.source = 'package.json#devDependencies.vitest';
      expect(await preflightTddPlan(repo, null, both)).toMatchObject({ ok: false, code: 'tdd-source-unverified' });
    });
  });

  it.each(['Makefile', 'node-script', 'unknown-layout'])('surfaces unresolved %s test evidence', async (kind) => {
    await withRepo(async (repo) => {
      writeFileSync(join(repo, 'package.json'), JSON.stringify(kind === 'node-script' ? { scripts: { test: 'node --test' } } : {}));
      if (kind === 'Makefile') writeFileSync(join(repo, 'Makefile'), 'test:\n\t@node --test\n');
      if (kind === 'unknown-layout') writeFileSync(join(repo, 'tests/custom-check.js'), '// custom check');
      git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'custom test evidence');
      expect(await preflightTddPlan(repo, null, unavailablePlan)).toMatchObject({
        ok: false, code: 'tdd-runner-undetermined', evidence: expect.arrayContaining([
          kind === 'Makefile' ? 'Makefile#test' : kind === 'node-script' ? 'package.json#scripts.test' : 'tests/custom-check.js',
        ]),
      });
    });
  });

  it('checks the candidate source against the target repo base commit and returns the exact approved scope', async () => {
    await withRepo(async (repo) => {
      const result = await preflightTddPlan(repo, null, existingRunnerPlan('package.json#vitest'));
      expect(result).toMatchObject({
        ok: true,
        scope: { kind: 'explicit-files', files: ['tests/a.test.js'] },
        source: { ok: true },
      });
    });
  });

  it('rejects an unprovable source before a checklist can be frozen into a spec card', async () => {
    await withRepo(async (repo) => {
      const result = await preflightTddPlan(repo, null, existingRunnerPlan('package.json#scripts.test:run'));
      expect(result).toMatchObject({
        ok: false,
        code: 'tdd-source-unverified',
      });
      expect('reason' in result ? result.reason : '').toContain('source');
    });
  });

  it('does not accept unavailable when package.json already declares Vitest; returns a minimal confirmation candidate', async () => {
    await withRepo(async (repo) => {
      const result = await preflightTddPlan(repo, null, unavailablePlan);
      expect(result).toMatchObject({
        ok: false,
        code: 'tdd-runner-already-available',
        recommendation: {
          runner: 'Vitest',
          command: ['npm', 'exec', '--', 'vitest', 'run'],
          source: 'package.json#devDependencies.vitest',
        },
      });
    });
  });

  it('detects a declared runner in a greenfield workspace without inventing a Git baseline', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'tdd-plan-preflight-greenfield-'));
    try {
      writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'repo', packageManager: 'pnpm@9', devDependencies: { vitest: '3.0.0' } }) + '\n');
      mkdirSync(join(repo, 'tests'));
      writeFileSync(join(repo, 'tests/a.test.js'), 'it("a", () => {});');
      const result = await preflightTddPlan(repo, null, unavailablePlan);
      expect(result).toMatchObject({
        ok: false,
        code: 'tdd-runner-already-available',
        baseline: null,
        recommendation: { runner: 'Vitest', command: ['pnpm', 'vitest', 'run'], source: 'package.json#devDependencies.vitest' },
      });
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it('recognizes Go standard-library tests instead of accepting unavailable', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'tdd-plan-preflight-go-'));
    try {
      git(repo, 'init', '-q');
      git(repo, 'config', 'user.email', 'test@example.com');
      git(repo, 'config', 'user.name', 'test');
      writeFileSync(join(repo, 'app_test.go'), 'package app\n');
      writeFileSync(join(repo, 'go.mod'), 'module example.com/app\n\ngo 1.23\n');
      git(repo, 'add', '.');
      git(repo, 'commit', '-qm', 'baseline');
      const result = await preflightTddPlan(repo, null, unavailablePlan);
      expect(result).toMatchObject({
        ok: false,
        code: 'tdd-runner-already-available',
        recommendation: { runner: 'Go test (standard library)', command: ['go', 'test', './...'], source: 'go.mod#module' },
      });
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it('recognizes .NET test projects instead of accepting unavailable', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'tdd-plan-preflight-dotnet-'));
    try {
      git(repo, 'init', '-q');
      git(repo, 'config', 'user.email', 'test@example.com');
      git(repo, 'config', 'user.name', 'test');
      mkdirSync(join(repo, 'tests'), { recursive: true });
      writeFileSync(join(repo, 'tests/App.Tests.csproj'), '<PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.0.0" />\n<PackageReference Include="xunit" Version="2.0.0" />\n');
      git(repo, 'add', '.');
      git(repo, 'commit', '-qm', 'baseline');
      const result = await preflightTddPlan(repo, null, unavailablePlan);
      expect(result).toMatchObject({
        ok: false,
        code: 'tdd-runner-already-available',
        recommendation: {
          runner: '.NET test (xUnit)',
          command: ['dotnet', 'test', 'tests/App.Tests.csproj'],
          source: 'tests/App.Tests.csproj#Microsoft.NET.Test.Sdk',
        },
      });
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });
});
