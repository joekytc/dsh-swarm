import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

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
});
