import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unchangedSourceTree } from '../../src/services/source-tree.js';

describe('unchangedSourceTree', () => {
  let root: string;
  let repo: string;
  let baseline: string;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'source-tree-'));
    repo = join(root, 'repo');
    execFileSync('git', ['init', '-b', 'main', repo]);
    git(repo, 'config', 'user.name', 'tester');
    git(repo, 'config', 'user.email', 'tester@test');
    writeFileSync(join(repo, 'src.ts'), 'export const value = 1;\n');
    git(repo, 'add', 'src.ts');
    git(repo, 'commit', '-m', 'baseline');
    baseline = git(repo, 'rev-parse', 'HEAD').trim();
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('accepts an unchanged tree at the baseline commit', async () => {
    expect(await unchangedSourceTree({ worktreeDir: repo, baselineSha: baseline, commit: baseline })).toBe(true);
  });

  it('rejects an uncommitted source edit and accepts an unrelated untracked note', async () => {
    writeFileSync(join(repo, 'note.md'), 'just a note\n');
    expect(await unchangedSourceTree({ worktreeDir: repo, baselineSha: baseline, commit: baseline })).toBe(true);
    writeFileSync(join(repo, 'src.ts'), 'export const value = 2;\n');
    expect(await unchangedSourceTree({ worktreeDir: repo, baselineSha: baseline, commit: baseline })).toBe(false);
  });

  it('rejects a committed source change and a missing commit', async () => {
    writeFileSync(join(repo, 'src.ts'), 'export const value = 3;\n');
    git(repo, 'add', 'src.ts');
    git(repo, 'commit', '-m', 'change');
    const changed = git(repo, 'rev-parse', 'HEAD').trim();
    expect(await unchangedSourceTree({ worktreeDir: repo, baselineSha: baseline, commit: changed })).toBe(false);
    expect(await unchangedSourceTree({ worktreeDir: repo, baselineSha: baseline, commit: 'f'.repeat(40) })).toBe(false);
  });

  it('fails closed on cancellation and missing worktree', async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await unchangedSourceTree({
      worktreeDir: repo, baselineSha: baseline, commit: baseline, signal: controller.signal,
    })).toBe(false);
    expect(await unchangedSourceTree({
      worktreeDir: join(root, 'missing'), baselineSha: baseline, commit: baseline,
    })).toBe(false);
  });

  it('ignores a removed non-source file', async () => {
    writeFileSync(join(repo, 'assets.png'), 'binary');
    git(repo, 'add', 'assets.png');
    git(repo, 'commit', '-m', 'asset');
    unlinkSync(join(repo, 'assets.png'));
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    expect(await unchangedSourceTree({ worktreeDir: repo, baselineSha: head, commit: head })).toBe(true);
  });
});
