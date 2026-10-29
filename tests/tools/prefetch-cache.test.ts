import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cachePrefetchFinding,
  createPrefetchCacheState,
  findReusablePrefetchFinding,
  normalizePrefetchFact,
} from '../../src/tools/prefetch-cache.js';
import type { PrefetchFinding } from '../../src/domain/prefetch-manifest.js';

const TEST_ROOT = mkdtempSync(join(tmpdir(), 'prefetch-cache-'));
const REPO = join(TEST_ROOT, 'repo');
const OUTSIDE = join(TEST_ROOT, 'outside');

beforeEach(() => {
  rmSync(TEST_ROOT, { recursive: true, force: true });
  mkdirSync(REPO, { recursive: true });
  mkdirSync(OUTSIDE, { recursive: true });
  writeFileSync(join(REPO, 'facts.ts'), 'export const answer = 42;\n');
  writeFileSync(join(OUTSIDE, 'secret.ts'), 'export const secret = true;\n');
});

afterAll(() => rmSync(TEST_ROOT, { recursive: true, force: true }));

function finding(question: string, paths: string[] = ['facts.ts']): PrefetchFinding {
  return {
    question,
    conclusion: 'The source defines the requested behavior.',
    evidence: paths.map((path) => ({ path, lines: '1', excerpt: 'export const answer = 42;' })),
  };
}

describe('per-plan prefetch cache evidence validation', () => {
  it('normalizes only surrounding and repeated whitespace while preserving case and wording', () => {
    expect(normalizePrefetchFact('  Is\tLogin  Case\nSensitive?  ')).toBe('Is Login Case Sensitive?');
    expect(normalizePrefetchFact('is Login Case Sensitive?')).toBe('is Login Case Sensitive?');
    expect(normalizePrefetchFact('Is Login Sensitive?')).toBe('Is Login Sensitive?');
  });

  it('does not cache a finding without evidence', async () => {
    const state = createPrefetchCacheState();
    expect(await cachePrefetchFinding(state, REPO, 'code', 'Does answer exist?', finding('Does answer exist?', []))).toBe(false);
    expect(state.findings.size).toBe(0);
  });

  it('does not cache a finding whose question differs from the requested fact', async () => {
    const state = createPrefetchCacheState();
    expect(await cachePrefetchFinding(state, REPO, 'code', 'Does answer exist?', finding('Does another answer exist?'))).toBe(false);
    expect(state.findings.size).toBe(0);
  });

  it.each(['../outside/secret.ts', join(OUTSIDE, 'secret.ts')])('rejects unsafe or out-of-repository evidence path %s', async (path) => {
    const state = createPrefetchCacheState();
    expect(await cachePrefetchFinding(state, REPO, 'code', 'Is this source safe?', finding('Is this source safe?', [path]))).toBe(false);
    expect(state.findings.size).toBe(0);
  });

  it('rejects evidence paths for files that no longer exist', async () => {
    const state = createPrefetchCacheState();
    expect(await cachePrefetchFinding(state, REPO, 'code', 'Does a missing file exist?', finding('Does a missing file exist?', ['missing.ts']))).toBe(false);
    expect(state.findings.size).toBe(0);
  });

  it('rejects a repository symlink whose resolved file is outside the repository', async () => {
    symlinkSync(join(OUTSIDE, 'secret.ts'), join(REPO, 'escape.ts'));
    const state = createPrefetchCacheState();
    expect(await cachePrefetchFinding(state, REPO, 'code', 'Can this symlink be reused?', finding('Can this symlink be reused?', ['escape.ts']))).toBe(false);
    expect(state.findings.size).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('rejects FIFO evidence without reading or caching a special file', async () => {
    const fifoPath = join(REPO, 'evidence.pipe');
    execFileSync('mkfifo', [fifoPath]);
    const writerScript = [
      "const fs = require('node:fs');",
      'const path = process.argv[1];',
      'const deadline = Date.now() + 5000;',
      'let fd;',
      'while (fd === undefined && Date.now() < deadline) {',
      '  try { fd = fs.openSync(path, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK); }',
      "  catch (error) { if (error.code !== 'ENXIO') throw error; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); }",
      '}',
      'if (fd === undefined) process.exit(2);',
      "fs.writeSync(fd, 'special-file evidence');",
      'fs.closeSync(fd);',
    ].join('\n');
    const writer = spawn(process.execPath, ['--input-type=commonjs', '-e', writerScript, fifoPath], { stdio: 'ignore' });
    const writerExited = new Promise<void>((resolve) => writer.once('exit', () => resolve()));
    const state = createPrefetchCacheState();
    try {
      expect(await cachePrefetchFinding(state, REPO, 'code', 'Can a FIFO be cached?', finding('Can a FIFO be cached?', ['evidence.pipe']))).toBe(false);
      expect(state.findings.size).toBe(0);
    } finally {
      if (writer.exitCode === null && writer.signalCode === null) writer.kill('SIGKILL');
      await writerExited;
    }
  });

  it('reuses an exact normalized fact while every evidence file keeps the same bytes', async () => {
    const state = createPrefetchCacheState();
    const original = finding('  Does   answer exist?  ');
    expect(await cachePrefetchFinding(state, REPO, 'code', 'Does answer exist?', original)).toBe(true);

    const reused = await findReusablePrefetchFinding(state, REPO, 'code', '  Does\tanswer exist? ');
    expect(reused?.finding).toBe(original);
    expect(reused?.fact).toBe('Does answer exist?');
    expect(reused?.evidenceHashes).toEqual([{ path: 'facts.ts', sha256: 'a2098bd92b10bf8b816d24b7556b1ce8c49a879d130489065ef1051c17e042f6' }]);
  });

  it('invalidates a finding after any evidence file changes', async () => {
    const state = createPrefetchCacheState();
    expect(await cachePrefetchFinding(state, REPO, 'code', 'Does answer exist?', finding('Does answer exist?'))).toBe(true);
    writeFileSync(join(REPO, 'facts.ts'), 'export const answer = 43;\n');

    expect(await findReusablePrefetchFinding(state, REPO, 'code', 'Does answer exist?')).toBeNull();
    expect(state.findings.size).toBe(0);
  });

  it('clears prior findings when the canonical repository target changes', async () => {
    const state = createPrefetchCacheState();
    expect(await cachePrefetchFinding(state, REPO, 'code', 'Does answer exist?', finding('Does answer exist?'))).toBe(true);

    expect(await findReusablePrefetchFinding(state, OUTSIDE, 'code', 'Does answer exist?')).toBeNull();
    expect(state.findings.size).toBe(0);
    expect(state.targetDir).toBe(realpathSync(OUTSIDE));
  });
});
