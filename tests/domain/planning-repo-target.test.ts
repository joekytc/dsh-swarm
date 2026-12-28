import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { delimiter, join, win32 } from 'node:path';
import { resolveWorkspacePath } from '../../src/domain/path-containment.js';
import { tmpdir } from 'node:os';
import { resolvePlanningRepoTarget } from '../../src/domain/planning-repo-target.js';

const temporaryDirs: string[] = [];

it('resolves drive paths independently of the Desktop process directory', () => {
  const workspace = 'C:\\work\\sample';
  for (const target of ['repo-a', '.worktree/feature/repo-b']) {
    const expected = win32.join(workspace, target);
    for (const spelling of [target, expected, expected.replaceAll('\\', '/')]) {
      expect(resolveWorkspacePath(workspace, spelling, 'win32')).toBe(expected);
    }
  }
  for (const invalid of ['C:repo', '/repo', '\\repo', '\\\\server\\share', '//?/C:/repo', 'repo:stream', 'aux.txt', 'foo./file', 'bad\0path']) {
    expect(resolveWorkspacePath(workspace, invalid, 'win32')).toBeUndefined();
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirs.push(dir);
  return dir;
}

function initRepo(dir: string): void {
  execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'ignore' });
}

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('resolvePlanningRepoTarget', () => {
  it('uses the Git root when the captured workspace is the repo root', () => {
    const root = join(makeTempDir('planning-target-git-root-'), 'repo');
    mkdirSync(root);
    initRepo(root);

    expect(resolvePlanningRepoTarget(root)).toMatchObject({
      kind: 'resolved', targetDir: realpathSync(root), targetType: 'git',
    });
  });

  it.each([
    { name: 'GIT_DIR', value: (repo: string) => join(repo, '.git') },
    { name: 'GIT_WORK_TREE', value: (repo: string) => repo },
  ] as const)('ignores $name when it points at another repository', ({ name, value }) => {
    const base = makeTempDir(`planning-target-${name.toLowerCase()}-`);
    const target = join(base, 'target');
    const other = join(base, 'other');
    mkdirSync(target);
    mkdirSync(other);
    initRepo(target);
    initRepo(other);
    if (name === 'GIT_DIR') {
      execFileSync('git', ['config', '--file', join(other, '.git', 'config'), 'core.worktree', other], { stdio: 'ignore' });
    }

    const previousGitEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.startsWith('GIT_')),
    );
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('GIT_')) delete process.env[key];
    }
    process.env[name] = value(other);

    try {
      expect(resolvePlanningRepoTarget(target)).toMatchObject({
        kind: 'resolved', targetDir: realpathSync(target), targetType: 'git',
      });
    } finally {
      for (const key of Object.keys(process.env)) {
        if (key.startsWith('GIT_')) delete process.env[key];
      }
      Object.assign(process.env, previousGitEnv);
    }
  });

  it('does not pass Git config environment overrides into the root probe', () => {
    const base = makeTempDir('planning-target-git-config-');
    const target = join(base, 'target');
    const other = join(base, 'other');
    const bin = join(base, 'bin');
    mkdirSync(target);
    mkdirSync(other);
    mkdirSync(bin);
    const fakeGit = join(bin, 'git');
    writeFileSync(fakeGit, [
      '#!/bin/sh',
      'if [ -n "$GIT_CONFIG_COUNT" ]; then',
      '  printf "%s\\n" "$GIT_CONFIG_VALUE_0"',
      'else',
      '  printf "%s\\n" "$EXPECTED_GIT_ROOT"',
      'fi',
      '',
    ].join('\n'), 'utf8');
    chmodSync(fakeGit, 0o755);

    const previousPath = process.env.PATH;
    const previousExpectedGitRoot = process.env.EXPECTED_GIT_ROOT;
    const previousGitEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.startsWith('GIT_')),
    );
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('GIT_')) delete process.env[key];
    }
    process.env.PATH = `${bin}${delimiter}${previousPath ?? ''}`;
    process.env.EXPECTED_GIT_ROOT = realpathSync(target);
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'core.worktree';
    process.env.GIT_CONFIG_VALUE_0 = other;

    try {
      expect(resolvePlanningRepoTarget(target)).toMatchObject({
        kind: 'resolved', targetDir: realpathSync(target), targetType: 'git',
      });
    } finally {
      for (const key of Object.keys(process.env)) {
        if (key.startsWith('GIT_')) delete process.env[key];
      }
      Object.assign(process.env, previousGitEnv);
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousExpectedGitRoot === undefined) delete process.env.EXPECTED_GIT_ROOT;
      else process.env.EXPECTED_GIT_ROOT = previousExpectedGitRoot;
    }
  });

  it('resolves a nested captured cwd to its Git root', () => {
    const base = makeTempDir('planning-target-git-nested-');
    const root = join(base, 'repo');
    const nested = join(root, 'src', 'feature');
    mkdirSync(nested, { recursive: true });
    initRepo(root);

    expect(resolvePlanningRepoTarget(nested)).toMatchObject({
      kind: 'resolved', targetDir: realpathSync(root), targetType: 'git',
    });
  });

  it('accepts a symlink spelling that resolves to the captured Git root', () => {
    const base = makeTempDir('planning-target-git-symlink-');
    const root = join(base, 'repo');
    const alias = join(base, 'repo-alias');
    mkdirSync(root);
    initRepo(root);
    symlinkSync(root, alias, 'dir');

    expect(resolvePlanningRepoTarget(root, alias)).toMatchObject({
      kind: 'resolved', targetDir: realpathSync(root), targetType: 'git',
    });
  });

  it.each(['parent', 'sibling'] as const)('rejects a %s path outside the captured Git root', (kind) => {
    const base = makeTempDir(`planning-target-git-${kind}-`);
    const root = join(base, 'repo');
    const sibling = join(base, 'sibling');
    mkdirSync(root);
    initRepo(root);
    let requestedPath = base;
    if (kind === 'sibling') {
      mkdirSync(sibling);
      initRepo(sibling);
      requestedPath = sibling;
    }

    expect(resolvePlanningRepoTarget(root, requestedPath)).toMatchObject({
      kind: 'rejected', expectedPath: realpathSync(root),
    });
  });

  it('uses a canonical non-Git workspace directory as the greenfield target', () => {
    const root = join(makeTempDir('planning-target-greenfield-'), 'new-project');
    mkdirSync(root);

    expect(resolvePlanningRepoTarget(root)).toMatchObject({
      kind: 'resolved', targetDir: realpathSync(root), targetType: 'greenfield',
    });
  });

  it('rejects a different directory for a greenfield workspace', () => {
    const base = makeTempDir('planning-target-greenfield-mismatch-');
    const root = join(base, 'target');
    const other = join(base, 'other');
    mkdirSync(root);
    mkdirSync(other);

    expect(resolvePlanningRepoTarget(root, other)).toMatchObject({
      kind: 'rejected', expectedPath: realpathSync(root),
    });
  });

  it.each([null, '/path/that/does/not/exist/planning-workspace'])('rejects a missing captured workspace: %s', (workspaceDir) => {
    expect(resolvePlanningRepoTarget(workspaceDir)).toMatchObject({ kind: 'rejected' });
  });

  it('fails closed when the Git root probe times out', () => {
    const base = makeTempDir('planning-target-git-timeout-');
    const workspace = join(base, 'workspace');
    const bin = join(base, 'bin');
    mkdirSync(workspace);
    mkdirSync(bin);
    const fakeGit = join(bin, 'git');
    writeFileSync(fakeGit, '#!/usr/bin/env node\nwhile (true) {}\n', 'utf8');
    chmodSync(fakeGit, 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${previousPath ?? ''}`;
    try {
      const result = resolvePlanningRepoTarget(workspace);
      expect(result).toMatchObject({ kind: 'rejected' });
      if (result.kind === 'rejected') expect(result.reason).toMatch(/timed out|timeout/i);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });

  it('binds the alphabetically first child Git repository of a greenfield workspace', () => {
    const base = makeTempDir('planning-target-greenfield-children-');
    const workspace = join(base, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const bRepo = join(workspace, 'b-repo');
    const aRepo = join(workspace, 'a-repo');
    mkdirSync(bRepo);
    mkdirSync(aRepo);
    mkdirSync(join(workspace, 'plain'));
    initRepo(bRepo);
    initRepo(aRepo);

    expect(resolvePlanningRepoTarget(workspace)).toMatchObject({
      kind: 'resolved', targetDir: realpathSync(aRepo), targetType: 'git',
    });
  });

  it('accepts an explicitly requested child repository that is not alphabetically first', () => {
    const base = makeTempDir('planning-target-greenfield-explicit-');
    const workspace = join(base, 'workspace');
    const aRepo = join(workspace, 'a-repo');
    const bRepo = join(workspace, 'b-repo');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(aRepo);
    mkdirSync(bRepo);
    initRepo(aRepo);
    initRepo(bRepo);

    expect(resolvePlanningRepoTarget(workspace, bRepo)).toMatchObject({
      kind: 'resolved', targetDir: realpathSync(bRepo), targetType: 'git',
    });
    expect(resolvePlanningRepoTarget(workspace, aRepo)).toMatchObject({
      kind: 'resolved', targetDir: realpathSync(aRepo), targetType: 'git',
    });
  });

  it('rejects an explicit path that is a nested Git repository rather than an immediate child', () => {
    const base = makeTempDir('planning-target-greenfield-nested-');
    const workspace = join(base, 'workspace');
    const outerRepo = join(workspace, 'outer-repo');
    const nestedRepo = join(outerRepo, 'nested-repo');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(nestedRepo, { recursive: true });
    initRepo(outerRepo);
    initRepo(nestedRepo);

    const result = resolvePlanningRepoTarget(workspace, nestedRepo);
    expect(result.kind).toBe('rejected');
    if (result.kind === 'rejected') {
      expect(result.code).toBe('workspace-mismatch');
      expect(result.expectedPath).toBe(realpathSync(outerRepo));
    }
  });

  it('treats an explicit workspace path as the deterministic fallback when child repositories exist', () => {
    const base = makeTempDir('planning-target-greenfield-workspace-path-');
    const workspace = join(base, 'workspace');
    const aRepo = join(workspace, 'a-repo');
    const bRepo = join(workspace, 'b-repo');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(aRepo);
    mkdirSync(bRepo);
    initRepo(bRepo);
    initRepo(aRepo);

    expect(resolvePlanningRepoTarget(workspace, workspace)).toMatchObject({
      kind: 'resolved', targetDir: realpathSync(aRepo), targetType: 'git',
    });
  });

  it('keeps a greenfield workspace when no immediate child directory is a Git repository', () => {
    const base = makeTempDir('planning-target-greenfield-no-child-');
    const workspace = join(base, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const nested = join(workspace, 'nested');
    mkdirSync(join(nested, 'inner-repo'), { recursive: true });
    initRepo(join(nested, 'inner-repo'));
    mkdirSync(join(workspace, 'plain'));
    writeFileSync(join(workspace, 'README.md'), 'no child repo', 'utf8');

    expect(resolvePlanningRepoTarget(workspace)).toMatchObject({
      kind: 'resolved', targetDir: realpathSync(workspace), targetType: 'greenfield',
    });
  });

  it('resolves the same child Git repository on repeated runs', () => {
    const base = makeTempDir('planning-target-greenfield-stable-');
    const workspace = join(base, 'workspace');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(join(workspace, 'z-repo'));
    mkdirSync(join(workspace, 'y-repo'));
    initRepo(join(workspace, 'z-repo'));
    initRepo(join(workspace, 'y-repo'));

    const first = resolvePlanningRepoTarget(workspace);
    const second = resolvePlanningRepoTarget(workspace);
    expect(first).toEqual(second);
    expect(first).toMatchObject({
      kind: 'resolved', targetDir: realpathSync(join(workspace, 'y-repo')), targetType: 'git',
    });
  });

  it('fails closed on an unexpected Git root probe error', () => {
    const base = makeTempDir('planning-target-git-error-');
    const workspace = join(base, 'workspace');
    const bin = join(base, 'bin');
    mkdirSync(workspace);
    mkdirSync(bin);
    const fakeGit = join(bin, 'git');
    writeFileSync(fakeGit, '#!/bin/sh\nprintf "unexpected git failure\\n" >&2\nexit 42\n', 'utf8');
    chmodSync(fakeGit, 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${previousPath ?? ''}`;
    try {
      const result = resolvePlanningRepoTarget(workspace);
      expect(result).toMatchObject({ kind: 'rejected' });
      if (result.kind === 'rejected') expect(result.reason).toContain('unexpected git failure');
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });
});
