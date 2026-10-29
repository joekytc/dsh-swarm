import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TddPlanPayload } from '../../src/domain/tdd-plan.js';
import { createTddBootstrap, nodeBootstrapDeps, type BootstrapDeps } from '../../src/services/tdd-bootstrap.js';

const REPO = '/repo/app';
const CONFIG_PATH = join(REPO, 'vitest.config.ts');
const MANIFEST = join(REPO, 'package.json');
const LOCK = join(REPO, 'package-lock.json');

function sha(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

const CONFIG_CONTENT = 'export default { test: { include: ["src/**/*.spec.ts"] } };\n';
const MANIFEST_CONTENT = '{"name":"app","private":true,"devDependencies":{}}\n';

type ExecReply = { code: number; stdout?: string; stderr?: string };

function harness(initial: Record<string, string> = {}, reply: (argv: string[]) => ExecReply = () => ({ code: 0 })) {
  const files = new Map<string, string>(Object.entries(initial));
  const execCalls: Array<{ argv: string[]; cwd: string }> = [];
  const writes: string[] = [];
  const removed: string[] = [];
  const deps: BootstrapDeps = {
    async exec(argv, opts) {
      execCalls.push({ argv: [...argv], cwd: opts.cwd });
      const r = reply(argv);
      return { code: r.code, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    },
    async readFile(path) {
      return files.get(path) ?? null;
    },
    async writeFile(path, content) {
      writes.push(path);
      files.set(path, content);
    },
    async removeFile(path) {
      removed.push(path);
      files.delete(path);
    },
    async exists(path) {
      return files.has(path);
    },
  };
  return { deps, files, execCalls, writes, removed };
}

function plan(overrides: Partial<TddPlanPayload> = {}): TddPlanPayload {
  return {
    runner: 'vitest',
    command: ['npx', 'vitest', 'run', '{testFile}'],
    source: 'vitest.config.ts#test',
    devDependencies: { vitest: '3.2.4' },
    writeFiles: [{ path: 'vitest.config.ts', content: CONFIG_CONTENT, sha256: sha(CONFIG_CONTENT) }],
    testFiles: ['src/greeting.spec.ts'],
    testSkeleton: 'src/greeting.spec.ts',
    installCommand: ['npm', 'install', '--save-dev', 'vitest@3.2.4'],
    probeCommand: ['npx', 'vitest', '--version'],
    ...overrides,
  };
}

const freshRepo = () => ({ [MANIFEST]: MANIFEST_CONTENT });

describe('tdd bootstrap', () => {
  it('verified 栈按 writeFiles → install → probe 顺序执行', async () => {
    const h = harness(freshRepo());
    const r = await createTddBootstrap(h.deps).run(plan(), REPO, { stack: 'vite-vue' });

    expect(r).toEqual({
      ok: true,
      mode: 'verified',
      files: ['vitest.config.ts'],
      deps: ['vitest'],
      installCommand: ['npm', 'install', '--save-dev', 'vitest@3.2.4'],
      probeCommand: ['npx', 'vitest', '--version'],
      rolledBack: false,
    });
    expect(h.writes).toEqual([CONFIG_PATH]);
    expect(h.execCalls).toEqual([
      { argv: ['npm', 'install', '--save-dev', 'vitest@3.2.4'], cwd: REPO },
      { argv: ['npx', 'vitest', '--version'], cwd: REPO },
    ]);
    expect(h.files.get(CONFIG_PATH)).toBe(CONFIG_CONTENT);
  });

  it('文件 hash 相同且依赖已在 manifest → noop，零命令零写入', async () => {
    const h = harness({
      [CONFIG_PATH]: CONFIG_CONTENT,
      [MANIFEST]: '{"name":"app","devDependencies":{"vitest":"3.2.4"}}\n',
    });
    const r = await createTddBootstrap(h.deps).run(plan(), REPO, { stack: 'vite-react' });

    expect(r.ok).toBe(true);
    expect(r.mode).toBe('noop');
    expect(r.rolledBack).toBe(false);
    expect(h.execCalls).toEqual([]);
    expect(h.writes).toEqual([]);
  });

  it('安装失败 → 删除本次新增文件、恢复 manifest/lock，返回可读错误', async () => {
    const h = harness(freshRepo(), (argv) => {
      if (argv[0] === 'npm') {
        h.files.set(MANIFEST, '{"name":"app","devDependencies":{"vitest":"3.2.4"}}\n');
        h.files.set(LOCK, '{"lockfileVersion":3}\n');
        return { code: 1, stderr: 'npm ERR! network timeout' };
      }
      return { code: 0 };
    });
    const r = await createTddBootstrap(h.deps).run(plan(), REPO, { stack: 'vite-vue' });

    expect(r.ok).toBe(false);
    expect(r.mode).toBe('verified');
    expect(r.rolledBack).toBe(true);
    expect(r.error).toContain('installCommand');
    expect(r.error).toContain('network timeout');
    expect(h.files.has(CONFIG_PATH)).toBe(false);
    expect(h.files.get(MANIFEST)).toBe(MANIFEST_CONTENT);
    expect(h.files.has(LOCK)).toBe(false);
  });

  it('安装失败时不覆盖回滚窗口内发生的并发 manifest 修改', async () => {
    const concurrentManifest = '{"name":"app","private":true,"scripts":{"lint":"eslint ."}}\n';
    const h = harness(freshRepo());
    let afterInstallRead = false;
    const deps: BootstrapDeps = {
      ...h.deps,
      async exec(argv, opts) {
        h.execCalls.push({ argv: [...argv], cwd: opts.cwd });
        if (argv[0] === 'npm') {
          h.files.set(MANIFEST, '{"name":"app","devDependencies":{"vitest":"3.2.4"}}\n');
          afterInstallRead = true;
          return { code: 1, stdout: '', stderr: 'npm ERR! install failed' };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
      async readFile(path) {
        const value = h.files.get(path) ?? null;
        if (afterInstallRead && path === MANIFEST) h.files.set(MANIFEST, concurrentManifest);
        return value;
      },
    };

    const r = await createTddBootstrap(deps).run(plan(), REPO, { stack: 'vite-vue' });

    expect(r.ok).toBe(false);
    expect(r.rolledBack).toBe(false);
    expect(r.error).toContain('rollback-conflict');
    expect(h.files.get(MANIFEST)).toBe(concurrentManifest);
    expect(h.files.has(CONFIG_PATH)).toBe(false);
  });

  it('probe 失败 → 同样回滚（含已写入文件）', async () => {
    const h = harness(freshRepo(), (argv) => (argv[0] === 'npx' ? { code: 2, stderr: 'vitest: not found' } : { code: 0 }));
    const r = await createTddBootstrap(h.deps).run(plan(), REPO, { stack: 'vite-vue' });

    expect(r.ok).toBe(false);
    expect(r.rolledBack).toBe(true);
    expect(r.error).toContain('probeCommand');
    expect(h.files.has(CONFIG_PATH)).toBe(false);
    expect(h.files.get(MANIFEST)).toBe(MANIFEST_CONTENT);
  });

  it('安装失败 → 恢复此前已存在且由 bootstrap 覆盖的计划文件', async () => {
    const originalConfig = 'export default { test: { include: ["legacy/**/*.spec.ts"] } };\n';
    const h = harness(
      { [CONFIG_PATH]: originalConfig, [MANIFEST]: MANIFEST_CONTENT },
      (argv) => (argv[0] === 'npm' ? { code: 1, stderr: 'npm ERR! install failed' } : { code: 0 }),
    );

    const r = await createTddBootstrap(h.deps).run(plan(), REPO, { stack: 'vite-vue' });

    expect(r.ok).toBe(false);
    expect(r.rolledBack).toBe(true);
    expect(r.error).toContain('installCommand');
    expect(h.files.get(CONFIG_PATH)).toBe(originalConfig);
  });

  it('安装失败时保留第三方对既有计划文件的并发修改', async () => {
    const originalConfig = 'export default { test: { include: ["legacy/**/*.spec.ts"] } };\n';
    const concurrentConfig = 'export default { test: { include: ["concurrent/**/*.spec.ts"] } };\n';
    const h = harness(
      { [CONFIG_PATH]: originalConfig, [MANIFEST]: MANIFEST_CONTENT },
      (argv) => {
        if (argv[0] === 'npm') {
          h.files.set(CONFIG_PATH, concurrentConfig);
          return { code: 1, stderr: 'npm ERR! install failed' };
        }
        return { code: 0 };
      },
    );

    const r = await createTddBootstrap(h.deps).run(plan(), REPO, { stack: 'vite-vue' });

    expect(r.ok).toBe(false);
    expect(r.rolledBack).toBe(false);
    expect(r.error).toContain('rollback-conflict');
    expect(h.files.get(CONFIG_PATH)).toBe(concurrentConfig);
  });

  it('exec 抛错（可执行文件缺失）不抛出，转为 ok=false + 回滚', async () => {
    const h = harness(freshRepo());
    const boom: BootstrapDeps = { ...h.deps, exec: async () => { throw new Error('spawn npm ENOENT'); } };
    const r = await createTddBootstrap(boom).run(plan(), REPO, { stack: 'vite-vue' });

    expect(r.ok).toBe(false);
    expect(r.rolledBack).toBe(true);
    expect(r.error).toContain('ENOENT');
    expect(h.files.has(CONFIG_PATH)).toBe(false);
  });

  it('超集拒绝：installCommand 含计划外依赖 → 零执行', async () => {
    const h = harness(freshRepo());
    const r = await createTddBootstrap(h.deps).run(
      plan({ installCommand: ['npm', 'install', '--save-dev', 'vitest@3.2.4', 'jest@29.7.0'] }),
      REPO,
      { stack: 'vite-vue' },
    );

    expect(r.ok).toBe(false);
    expect(r.rolledBack).toBe(false);
    expect(r.error).toContain('jest');
    expect(h.execCalls).toEqual([]);
    expect(h.writes).toEqual([]);
  });

  it('writeFiles 路径重复 → 拒绝', async () => {
    const h = harness(freshRepo());
    const dup = plan({
      writeFiles: [
        { path: 'vitest.config.ts', content: CONFIG_CONTENT, sha256: sha(CONFIG_CONTENT) },
        { path: 'vitest.config.ts', content: CONFIG_CONTENT, sha256: sha(CONFIG_CONTENT) },
      ],
    });
    const r = await createTddBootstrap(h.deps).run(dup, REPO, { stack: 'vite-vue' });

    expect(r.ok).toBe(false);
    expect(r.error).toContain('duplicate');
    expect(h.writes).toEqual([]);
  });

  it('sha256 不匹配内容 → 拒绝，且目录不变', async () => {
    const h = harness(freshRepo());
    const bad = plan({ writeFiles: [{ path: 'vitest.config.ts', content: CONFIG_CONTENT, sha256: sha('other') }] });
    const r = await createTddBootstrap(h.deps).run(bad, REPO, { stack: 'vite-vue' });

    expect(r.ok).toBe(false);
    expect(r.rolledBack).toBe(false);
    expect(r.error).toContain('sha256');
    expect(h.writes).toEqual([]);
    expect([...h.files.keys()]).toEqual([MANIFEST]);
  });

  it('不安全路径与 shell 元字符/sudo → 拒绝', async () => {
    const h = harness(freshRepo());
    const badPath = plan({ writeFiles: [{ path: '../escape.ts', content: CONFIG_CONTENT, sha256: sha(CONFIG_CONTENT) }] });
    const meta = await createTddBootstrap(h.deps).run(badPath, REPO, { stack: 'vite-vue' });
    expect(meta.ok).toBe(false);
    expect(meta.error).toContain('path');

    const metaChar = await createTddBootstrap(h.deps).run(
      plan({ installCommand: ['npm', 'install', '--save-dev', 'vitest@3.2.4; rm -rf /'] }),
      REPO,
      { stack: 'vite-vue' },
    );
    expect(metaChar.ok).toBe(false);
    expect(metaChar.error).toContain('installCommand');

    const sudo = await createTddBootstrap(h.deps).run(
      plan({ installCommand: ['sudo', 'npm', 'install', '--save-dev', 'vitest@3.2.4'] }),
      REPO,
      { stack: 'vite-vue' },
    );
    expect(sudo.ok).toBe(false);
    expect(sudo.error).toContain('sudo');
    expect(h.execCalls).toEqual([]);
  });

  it('未 verified 的栈 → fallback，原样回填计划且零命令', async () => {
    const h = harness(freshRepo());
    const r = await createTddBootstrap(h.deps).run(plan(), REPO, { stack: 'python-pytest' });

    expect(r.ok).toBe(true);
    expect(r.mode).toBe('verified');
    expect(r.rolledBack).toBe(false);
    expect(h.writes).toEqual([CONFIG_PATH]);
    expect(h.execCalls.map(call => call.argv[0])).toEqual(['npm', 'npx']);
  });

  it('无 stack 仍使用批准计划执行；enabled=false 才 fallback', async () => {
    const h = harness(freshRepo());
    const noStack = await createTddBootstrap(h.deps).run(plan(), REPO);
    expect(noStack.mode).toBe('verified');
    expect(h.execCalls).toHaveLength(2);

    const off = await createTddBootstrap(h.deps, { enabled: false }).run(plan(), REPO, { stack: 'vite-vue' });
    expect(off.mode).toBe('fallback');
    expect(off.ok).toBe(true);
    expect(h.execCalls).toHaveLength(2); // only the first no-stack run executed
  });

  it('可自定义 verifiedStacks', async () => {
    const h = harness(freshRepo());
    const r = await createTddBootstrap(h.deps, { verifiedStacks: ['python-pytest'] }).run(plan(), REPO, { stack: 'python-pytest' });
    expect(r.mode).toBe('verified');
    expect(h.execCalls).toHaveLength(2);
  });

  it('仓库缺 package.json → 不安装', async () => {
    const h = harness({});
    const r = await createTddBootstrap(h.deps).run(plan(), REPO, { stack: 'vite-vue' });

    expect(r.ok).toBe(false);
    expect(r.error).toContain('package.json');
    expect(h.execCalls).toEqual([]);
    expect(h.writes).toEqual([]);
  });
});

describe('stack fixtures', () => {
  for (const stack of ['vite-vue', 'vite-react'] as const) {
    it(`${stack} 的 fixture 计划可直接执行（verified）`, async () => {
      const path = fileURLToPath(new URL(`../fixtures/${stack}/plan.json`, import.meta.url));
      const fixturePlan = JSON.parse(readFileSync(path, 'utf8')) as TddPlanPayload;
      const h = harness(freshRepo());
      const r = await createTddBootstrap(h.deps).run(fixturePlan, REPO, { stack });

      expect(r.ok).toBe(true);
      expect(r.mode).toBe('verified');
      expect(r.files).toEqual(['vitest.config.ts']);
      expect(r.deps).toEqual(Object.keys(fixturePlan.devDependencies).sort());
      expect(h.execCalls.map((call) => call.argv[0])).toEqual(['npm', 'npx']);
    });
  }
});

describe('node bootstrap deps', () => {
  it('提供 exec/readFile/writeFile/removeFile/exists 五项注入', () => {
    const deps = nodeBootstrapDeps();
    for (const key of ['exec', 'readFile', 'writeFile', 'removeFile', 'exists'] as const) {
      expect(typeof deps[key]).toBe('function');
    }
  });
});
