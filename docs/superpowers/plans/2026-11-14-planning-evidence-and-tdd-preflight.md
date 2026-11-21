# Plan A — 仓库证据服务端核验与 TDD runner preflight

## Goal

在需求清单保存入口独立验证仓库引用，防止模型自报的 manifest 路径、行号或摘录被当作事实；稳定保存文件 SHA-256，后续复用前重新比较。新的 TDD bootstrap plan 在接受前必须先扫描目标基线：发现现有 runner 时推荐复用；扫描不完整时 fail closed。

本计划不改变 checklist、PrefetchManifest、公开工具参数或 KB 交付字段。Plan B 依赖本计划；Plan C 依赖 Plan B。此计划只写实施步骤，不包含提交操作。

## Architecture

- 新增内部 src/services/planning-evidence-verifier.ts。接口：verifyPlanningEvidence(repoDir: string, rawManifest: unknown): Promise<PlanningEvidenceVerification>。结果包含规范化 PrefetchManifest、只含服务端核验成功的 verifiedPaths、已核验行锚 verifiedAnchors、精确缺失路径 verifiedAbsentPaths 和逐项 issues。
- 先验证 manifest 形状，再由保存入口用捕获的 workspace 调 resolvePlanningRepoTarget 得到 canonical target；绝不从 child 自报的 repo.localPath 重新选择工作区。
- 对文件引用要求相对路径、realpath 落在目标仓库内、目标是普通可读文件、行范围有效且原文逐字匹配；比较摘录时只规范化行分隔，不 trim 行内容；SHA-256 对文件原始字节计算。
- 复用现有 PrefetchFileEntry.expected='content-hash' 与 note='sha256:' 后接 64 位小写 hex 保存服务端 hash；不加字段、不接受模型提供的 hash 为证明。带 hash 的证据每次重用都重算，变化即 stale-hash、unverified。
- 只把通过 verifier 的 finding 行锚加入允许引用集合。manifest.files[] 成员关系本身不是内容证据；未能服务端核验的宽泛搜索结论保持 unverified。可核验 absence 仅限精确相对路径：父目录 realpath 在 repo 内且目标明确为 ENOENT；权限错误、断链 symlink、范围不清的搜索失败都不得断言不存在。
- validatePlanningChecklist 保持纯 domain 层，不读取文件系统、不依赖 Node/DSH；调用者显式传入 server-verified paths。保存时另以私有 helper 要求源码 citation 的 {path, lines} 与 manifest 中成功核验的同一锚精确匹配。清单序列化形状不变。
- preflightTddPlan 的 plan 分支复用现有 scanRunnerEvidence。扫描不完整拒绝；发现 recommendation 或 scope ambiguity 时拒绝 bootstrap plan 并带回现有 runner 决策；只有完整扫描且没有 runner 时才继续现有 plan 校验。

## Tech Stack

TypeScript / NodeNext；Vitest；Node fs/promises、path、crypto；既有 PrefetchManifest / PlanningChecklist / TDD preflight 类型；无新依赖。

## Global Constraints

- 所有外部命令都通过 rtk。验证命令使用仓库既有脚本。
- 不修改 PrefetchManifest 或 checklist 的 wire schema；不注册新工具、不扩展调用者权限、不改 KB 字段。
- 不把 child ID、子代理回报、manifest path membership、模型 hash、读取失败当作验证。
- 全部路径按 captured workspace 约束；禁止越界 symlink、写入、安装或执行候选测试命令。
- 保留 src/domain/prefetch-manifest.ts 及其 schema/validator：planning-facts 和 planning-facts-store 仍使用这些类型。
- 不覆盖任何已有用户改动；不增加依赖；不手改生成目录 lib/。
- 只有按 A1–A7 实施并完成验证后才开始 Plan B；本计划不包含未授权提交步骤。

## File Map

| 文件 | 职责 |
|---|---|
| src/services/planning-evidence-verifier.ts | 新增服务端真实路径、普通文件、行摘录、hash 与精确 absence 核验。 |
| tests/services/planning-evidence-verifier.test.ts | 新增真实临时仓库测试：精确摘录、路径逃逸、非普通文件、变化 hash、absence 和 partial result。 |
| src/domain/planning-checklist.ts | 删除从提交 manifest 派生可信路径的 fallback；更新 citation 错误指引。 |
| tests/domain/planning-checklist.test.ts | 覆盖空 verified 集合不能让模型自报路径通过，以及显式 verified path 仍可通过。 |
| src/tools/planning-tools.ts | 先解析目标仓库、运行 verifier，再做 checklist 结构和逐锚校验；保存 verifier 返回的规范化 manifest。 |
| tests/tools/planning-tools.test.ts | 从真实临时仓库验证合法源码引用可保存；错误摘录在任何 KB 写入前被拒。 |
| src/services/tdd-plan-preflight.ts | 在新 plan 分支接受前运行现有 runner scan。 |
| tests/services/tdd-plan-preflight.test.ts | 覆盖 bootstrap 计划复用现有 runner和扫描不完整拒绝。 |
| tests/tools/prefetch-cache.test.ts | 仅参考现有临时仓库/hash/越界测试写法；本计划不移除 cache。 |

## Implementation Steps

### A1. 先定义 verifier 的成功与摘录失败测试

新增 tests/services/planning-evidence-verifier.test.ts；新增 src/services/planning-evidence-verifier.ts 的最小导出以使测试可编译。先写以下测试并运行红灯：

~~~ts
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { verifyPlanningEvidence } from '../../src/services/planning-evidence-verifier.js';

describe('planning evidence verifier', () => {
  it('verifies exact file lines and persists a server-computed hash', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'planning-evidence-'));
    const source = 'export const runner = "vitest";\n';
    try {
      mkdirSync(join(repo, 'src'));
      writeFileSync(join(repo, 'src/runner.ts'), source);
      const result = await verifyPlanningEvidence(repo, {
        repo: { localPath: repo, dirtyFiles: [] },
        files: [{ path: 'src/runner.ts', expected: 'exists' }],
        findings: [{ question: 'runner', conclusion: 'Vitest', evidence: [
          { path: 'src/runner.ts', lines: '1', excerpt: 'export const runner = "vitest";' },
        ] }],
      });
      const digest = createHash('sha256').update(source).digest('hex');
      expect(result.verifiedPaths.has('src/runner.ts')).toBe(true);
      expect(result.verifiedAnchors).toContainEqual({ path: 'src/runner.ts', lines: '1' });
      expect(result.manifest.files).toContainEqual({ path: 'src/runner.ts', expected: 'content-hash', note: 'sha256:' + digest });
      expect(result.issues).toEqual([]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('does not verify a paraphrased or wrong line excerpt', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'planning-evidence-'));
    try {
      mkdirSync(join(repo, 'src'));
      writeFileSync(join(repo, 'src/runner.ts'), 'export const runner = "vitest";\n');
      const result = await verifyPlanningEvidence(repo, {
        repo: { localPath: repo, dirtyFiles: [] }, files: [],
        findings: [{ question: 'runner', conclusion: 'Vitest', evidence: [
          { path: 'src/runner.ts', lines: '1', excerpt: 'runner is vitest' },
        ] }],
      });
      expect(result.verifiedPaths.has('src/runner.ts')).toBe(false);
      expect(result.issues).toContainEqual(expect.objectContaining({ code: 'excerpt-mismatch' }));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
~~~

Run rtk npm test -- tests/services/planning-evidence-verifier.test.ts. Expected before implementation: FAIL because the verifier module/export does not exist. Preserve the failure as the red result for this step.

### A2. Implement bounded path verification, partial results, and stale-hash rejection

Extend tests/services/planning-evidence-verifier.test.ts with the regression below; add symlinkSync to the fs import before running it:

~~~ts
it('rejects an outside symlink and refuses to reuse evidence after the file changes', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'planning-evidence-'));
  const outside = mkdtempSync(join(tmpdir(), 'planning-evidence-outside-'));
  try {
    mkdirSync(join(repo, 'src'));
    writeFileSync(join(repo, 'src/runner.ts'), 'export const runner = "vitest";\n');
    writeFileSync(join(outside, 'secret.ts'), 'export const secret = true;\n');
    symlinkSync(join(outside, 'secret.ts'), join(repo, 'src/secret.ts'));
    const input = {
      repo: { localPath: repo, dirtyFiles: [] },
      files: [{ path: 'src/runner.ts', expected: 'exists' }, { path: 'src/secret.ts', expected: 'exists' }],
      findings: [{ question: 'runner', conclusion: 'Vitest', evidence: [
        { path: 'src/runner.ts', lines: '1', excerpt: 'export const runner = "vitest";' },
        { path: 'src/secret.ts', lines: '1', excerpt: 'export const secret = true;' },
      ] }],
    };
    const first = await verifyPlanningEvidence(repo, input);
    expect(first.verifiedPaths.has('src/runner.ts')).toBe(true);
    expect(first.verifiedPaths.has('src/secret.ts')).toBe(false);
    expect(first.issues).toContainEqual(expect.objectContaining({ code: 'path-outside-repo' }));
    writeFileSync(join(repo, 'src/runner.ts'), 'export const runner = "jest";\n');
    const reused = await verifyPlanningEvidence(repo, first.manifest);
    expect(reused.verifiedPaths.has('src/runner.ts')).toBe(false);
    expect(reused.issues).toContainEqual(expect.objectContaining({ code: 'stale-hash' }));
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
~~~

Run rtk npm test -- tests/services/planning-evidence-verifier.test.ts. Expected red: containment/stale-hash assertions fail before implementation. Implement verifyPlanningEvidence with these rules:

1. Validate raw manifest before property access; canonicalize repoDir; accept only safe repository-relative paths; resolve each candidate with realpath and require containment under canonical root; accept only readable regular files.
2. Verify each finding independently. Parse line numbers as positive, ordered, bounded integers; match excerpt to the exact selected line range without trimming; keep valid neighboring findings when one fails and return one issue per failed anchor.
3. For an exists file entry, replace it with expected content-hash and a service-computed sha256 note. When a supplied prior hash exists, recompute and compare before marking any anchor verified; stale hash adds an issue and withholds that path.
4. Verify absent only for a precise safe relative target whose real parent directory is inside the repository and whose target is confirmed ENOENT; EACCES, invalid parent, directory, symlink loop, or a broad search failure remain unverified.
5. Never write to the repository, follow a path outside canonical root, or let a file entry alone create a verified citation.

Run the focused test command again; expected PASS for exact excerpt/hash, partial results, escape and stale hash.

Add the absence/unreadable regression below. In tests/services/planning-evidence-verifier.test.ts import `readFile` from `node:fs/promises` and `vi` from Vitest, and install this module mock before importing the verifier; this matches the wrapper pattern in tests/services/tdd-plan-preflight.test.ts:6-13:

~~~ts
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});
~~~

Use this test. Also import `symlinkSync` from `node:fs` and restore the mocked `readFile` implementation in `finally`, as shown:

~~~ts
it('confirms only an exact missing path and never treats EACCES as absence', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'planning-evidence-'));
  const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  try {
    mkdirSync(join(repo, 'src'));
    writeFileSync(join(repo, 'src/runner.ts'), 'export const runner = "vitest";\n');
    vi.mocked(readFile).mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
    const unreadable = await verifyPlanningEvidence(repo, {
      repo: { localPath: repo, dirtyFiles: [] },
      files: [{ path: 'src/runner.ts', expected: 'exists' }],
      findings: [{ question: 'runner', conclusion: 'Vitest', evidence: [
        { path: 'src/runner.ts', lines: '1', excerpt: 'export const runner = "vitest";' },
      ] }],
    });
    expect(unreadable.verifiedPaths.has('src/runner.ts')).toBe(false);
    expect(unreadable.issues).toContainEqual(expect.objectContaining({ code: 'file-unreadable' }));

    const absent = await verifyPlanningEvidence(repo, {
      repo: { localPath: repo, dirtyFiles: [] },
      files: [{ path: 'src/missing.ts', expected: 'absent' }],
      findings: [{ question: 'missing file', conclusion: 'absent', evidence: [] }],
    });
    expect(absent.verifiedAbsentPaths).toContain('src/missing.ts');
    expect(absent.issues).toEqual([]);
  } finally {
    vi.mocked(readFile).mockImplementation(real.readFile);
    rmSync(repo, { recursive: true, force: true });
  }
});
~~~

Add the following table-driven regression too. It proves a directory is not accepted as a regular file, line `0` is rejected before file verification, and a dangling symlink is not treated as an exact absence. Use issue codes `not-regular-file`, `invalid-line-range`, and `broken-symlink` respectively; each case must leave `verifiedPaths` without the supplied path.

~~~ts
it.each([
  {
    name: 'directory supplied as a file', path: 'src/directory', lines: '1', excerpt: 'anything',
    prepare: (repo: string) => mkdirSync(join(repo, 'src/directory')), issue: 'not-regular-file',
  },
  {
    name: 'zero line number', path: 'src/runner.ts', lines: '0', excerpt: 'export const runner = "vitest";',
    prepare: (repo: string) => writeFileSync(join(repo, 'src/runner.ts'), 'export const runner = "vitest";\n'), issue: 'invalid-line-range',
  },
  {
    name: 'broken symlink', path: 'src/missing-link.ts', lines: '1', excerpt: 'export const missing = true;',
    prepare: (repo: string) => symlinkSync(join(repo, 'src/does-not-exist.ts'), join(repo, 'src/missing-link.ts')), issue: 'broken-symlink',
  },
])('$name is not verified', async ({ path, lines, excerpt, prepare, issue }) => {
  const repo = mkdtempSync(join(tmpdir(), 'planning-evidence-'));
  try {
    mkdirSync(join(repo, 'src'), { recursive: true });
    prepare(repo);
    const result = await verifyPlanningEvidence(repo, {
      repo: { localPath: repo, dirtyFiles: [] }, files: [],
      findings: [{ question: 'source', conclusion: 'observed', evidence: [{ path, lines, excerpt }] }],
    });
    expect(result.verifiedPaths.has(path)).toBe(false);
    expect(result.issues).toContainEqual(expect.objectContaining({ code: issue }));
  } finally { rmSync(repo, { recursive: true, force: true }); }
});
~~~

Run rtk npm test -- tests/services/planning-evidence-verifier.test.ts. Expected red until EACCES is classified as `file-unreadable`, exact ENOENT alone populates `verifiedAbsentPaths`, and the three table cases return their named issues.

### A3. Remove the domain validator's model-manifest trust fallback

In tests/domain/planning-checklist.test.ts, replace the current manifest-membership-only success expectations and add this regression before changing implementation:

~~~ts
it('rejects a model-declared path when the server verified set is empty', () => {
  const candidate = {
    ...base,
    manifest: { repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [
      { path: 'src/x.ts', expected: 'exists' },
    ] },
    clarifications: [{ q: '复用哪个枚举?', a: '复用 src/x.ts 中的 STATUS', evidence: [
      { path: 'src/x.ts', lines: '12-18' },
    ] }],
  };
  expect(validatePlanningChecklist(candidate, { verifiedPaths: new Set() }).join('; '))
    .toContain('server-verified');
  expect(validatePlanningChecklist(candidate, { verifiedPaths: new Set(['src/x.ts']) })).toEqual([]);
});
~~~

Run rtk npm test -- tests/domain/planning-checklist.test.ts; expected red because an empty set currently falls back to collectManifestPaths.

Change the citation authority to a tri-state rule, not `?? new Set()`. Existing consumers validate checklists that were already authorized at save time and have no verifier context, so they must keep passing:

- `opts.verifiedPaths === undefined` — shape/structure validation only; skip the citation-backing check entirely. The authorization point is the save boundary (A4), which always passes an explicit set.
- `opts.verifiedPaths` present, including an empty set — the set is the only authority; no manifest fallback, no `size > 0` shortcut.

An unconditional empty-set default would make `/openspec:` admission reject every persisted checklist that carries evidence anchors, because these callers pass no set: src/routes/prefix-router.ts:97, src/domain/planning-checklist.ts:814 (`extractChecklistJson`), src/services/tdd-plan-confirmation.ts:630, :664, :1032, :1093, :1095. Audit each of those call sites and record in the commit-less plan notes that they stay shape-only.

Add this regression so the no-opts consumers cannot silently regress:

~~~ts
it('keeps persisted-checklist consumers shape-only when no verified set is supplied', () => {
  const candidate = {
    ...base,
    clarifications: [{ q: '复用哪个枚举?', a: '复用 src/x.ts 中的 STATUS', evidence: [
      { path: 'src/x.ts', lines: '12-18' },
    ] }],
  };
  expect(validatePlanningChecklist(candidate)).toEqual([]);
  expect(validatePlanningChecklist(candidate, { verifiedPaths: new Set() }).join('; ')).toContain('server-verified');
});
~~~

Update the citation error to name server-verified evidence and the child-research flow; remove every planning_prefetch instruction from this domain error. Re-run; expected PASS, including malformed line syntax rejection and the shape-only regression.

### A4. Verify source anchors at the actual save boundary before any KB write

Add this integration case to tests/tools/planning-tools.test.ts, using existing imports/helpers and a unique temporary repo so the shared TEST_REPO fixture is unchanged:

~~~ts
it('planning_checklist_save verifies submitted source text before writing KB', async () => {
  const repo = mkdtempSync(join(TEST_REPO_BASE, 'evidence-save-'));
  try {
    mkdirSync(join(repo, 'src/hooks'), { recursive: true });
    writeFileSync(join(repo, 'src/hooks/useFetch.js'), 'const ready = true;\ncontroller.value?.abort();\n');
    const evidence = { path: 'src/hooks/useFetch.js', lines: '2', excerpt: 'controller.value?.abort();' };
    const checklist = {
      ...baseChecklist,
      manifest: { ...baseChecklist.manifest, repo: { localPath: repo, dirtyFiles: [] }, files: [
        { path: evidence.path, expected: 'exists' },
      ], findings: [
        { question: 'abort behavior', conclusion: 'reuse abort', evidence: [evidence] },
      ] },
      clarifications: [{ q: '如何避免重复请求?', a: '复用 useFetch 的 abort 语义', evidence: [
        { path: evidence.path, lines: evidence.lines },
      ] }],
    };
    const write = vi.fn(async (path: string) => ({ path }));
    const tool = buildPlanningTools(deps({
      resolveWorkspaceDir: () => repo,
      wiki: { write } as unknown as WikiVaultClient,
      tddPlanPreflight: async () => successfulPreflight(),
    })).find(item => item.name === 'planning_checklist_save')! as unknown as {
      execute(args: unknown): Promise<unknown>;
    };
    await expect(tool.execute({ checklist })).resolves.toMatchObject({ ok: true, source: 'kb' });
    expect(write).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
~~~

Run rtk npm test -- tests/tools/planning-tools.test.ts. Before wiring the verifier, expected red because save cannot establish a server-verified anchor. Implement ordering as: validate manifest shape sufficiently to safely obtain localPath (a shape-only check so structural errors keep precedence over `[workspace-mismatch]`/`[workspace-missing]`); resolve captured target; verify manifest against target.targetDir; run the full validatePlanningChecklist with the verifier's explicit set (even when empty, so citations cannot fall back to the model manifest); privately compare each clarification {path, lines} to verifiedAnchors or an exact verified-absence entry; only then proceed to TDD/capability/persistence. Persist the verifier-normalized manifest with the hash note. Add this exact wrong-excerpt case beside the successful case above; it must reject before persistence:

~~~ts
it('planning_checklist_save rejects a wrong source excerpt before writing KB', async () => {
  const repo = mkdtempSync(join(TEST_REPO_BASE, 'evidence-save-wrong-'));
  const write = vi.fn(async (path: string) => ({ path }));
  try {
    mkdirSync(join(repo, 'src/hooks'), { recursive: true });
    writeFileSync(join(repo, 'src/hooks/useFetch.js'), 'const ready = true;\ncontroller.value?.abort();\n');
    const path = 'src/hooks/useFetch.js';
    const checklist = {
      ...baseChecklist,
      manifest: { ...baseChecklist.manifest, repo: { localPath: repo, dirtyFiles: [] }, files: [
        { path, expected: 'exists' as const },
      ], findings: [{ question: 'abort behavior', conclusion: 'reuse abort', evidence: [
        { path, lines: '2', excerpt: 'controller.abort();' },
      ] }] },
      clarifications: [{ q: '如何避免重复请求?', a: '复用 useFetch 的 abort 语义', evidence: [
        { path, lines: '2' },
      ] }],
    };
    const save = buildPlanningTools(deps({
      resolveWorkspaceDir: () => repo,
      wiki: { write } as unknown as WikiVaultClient,
      tddPlanPreflight: async () => successfulPreflight(),
    })).find(item => item.name === 'planning_checklist_save')! as unknown as {
      execute(args: unknown): Promise<unknown>;
    };
    await expect(save.execute({ checklist })).rejects.toThrow(/\[planning-evidence-unverified\]/);
    expect(write).not.toHaveBeenCalled();
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
~~~

Run rtk npm test -- tests/tools/planning-tools.test.ts again; expected PASS for the valid evidence case and rejection-before-write for the wrong excerpt and existing workspace mismatch tests.

### A5. Add the TDD bootstrap-plan existing-runner regression

Add a valid bootstrap plan fixture and test to tests/services/tdd-plan-preflight.test.ts:

~~~ts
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

it('recommends the evidenced runner instead of accepting a new bootstrap plan', async () => {
  await withRepo(async repo => {
    expect(await preflightTddPlan(repo, null, bootstrapPlan)).toMatchObject({
      ok: false,
      code: 'tdd-runner-already-available',
      recommendation: { runner: 'Vitest', testPattern: ['tests/**/*.test.js'] },
    });
  });
});
~~~

Run rtk npm test -- tests/services/tdd-plan-preflight.test.ts; expected red because the current plan branch returns ok:true without scanning.

### A6. Gate bootstrap acceptance on a complete runner scan

In src/services/tdd-plan-preflight.ts, after the docs-only early return and before returning plan success, call scanRunnerEvidence(repoDir, baselineRead, baseline). Incomplete scan returns tdd-scan-incomplete; a discovered recommendation returns tdd-runner-already-available with the existing recommendation object; ambiguous test scope returns tdd-test-pattern-ambiguous; otherwise use the existing explicit plan test file scope/source result. Do not install, write, or execute the proposed command.

Add this test using the existing withRepo helper and imported readdir mock:

~~~ts
it('fails closed for a bootstrap plan when runner enumeration is incomplete', async () => {
  await withRepo(async repo => {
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
~~~

Run rtk npm test -- tests/services/tdd-plan-preflight.test.ts; expected PASS for the new cases plus existing unavailable, baseline, ambiguity, and explicit-runner cases.

### A7. Run Plan A verification

Run in order:

1. rtk npm test -- tests/services/planning-evidence-verifier.test.ts tests/domain/planning-checklist.test.ts tests/services/tdd-plan-preflight.test.ts tests/tools/planning-tools.test.ts
2. rtk npm run typecheck
3. rtk npm run build

Expected: all selected Vitest cases pass; typecheck and build exit 0. Inspect the final diff and confirm PrefetchManifest schema has no added public field, no file under lib/ was edited directly, and no user-owned change was overwritten before starting Plan B.

## Plan Dependencies

- Predecessor: none.
- Plan B: blocked until A1–A7 are implemented and verified.
- Plan C: blocked by Plan B.
