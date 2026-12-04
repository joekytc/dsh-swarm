import { describe, expect, it } from 'vitest';
import { fork, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildSync } from 'esbuild';
import { acquireCloseoutLock } from '../../src/dispatcher/merge-lock.js';
import { realGitRun } from '../../src/dispatcher/merge-git.js';

describe('stale closeout lock recovery', () => {
  it('does not reclaim an old lock when the owner cannot be verified', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-closeout-unverified-'));
    try {
      const repo = join(root, 'repo');
      realGitRun(['init', repo], root);
      const lock = join(repo, '.git', 'dsh-swarm-closeout.lock');
      mkdirSync(lock);
      const old = new Date(Date.now() - 60 * 60_000);
      utimesSync(lock, old, old);
      expect(() => acquireCloseoutLock(repo)).toThrow(/without a verifiable owner/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves the original lock while another recovery owns the guard', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-closeout-reclaim-'));
    try {
      const repo = join(root, 'repo');
      realGitRun(['init', repo], root);
      const lock = join(repo, '.git', 'dsh-swarm-closeout.lock');
      mkdirSync(lock);
      const owner = JSON.stringify({ pid: 999_999, hostname: hostname(), acquiredAt: 1 });
      writeFileSync(join(lock, 'owner.json'), owner);
      mkdirSync(`${lock}.reclaim`);

      expect(() => acquireCloseoutLock(repo)).toThrow(/recovery.*inspection/);
      expect(readFileSync(join(lock, 'owner.json'), 'utf8')).toBe(owner);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('admits exactly one process when stale recovery races across processes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-closeout-reclaim-race-'));
    const children: ChildProcess[] = [];
    try {
      const repo = join(root, 'repo');
      realGitRun(['init', repo], root);
      const lock = join(repo, '.git', 'dsh-swarm-closeout.lock');
      mkdirSync(lock);
      writeFileSync(join(lock, 'owner.json'), JSON.stringify({
        pid: 999_999, hostname: hostname(), acquiredAt: 1,
      }));
      const bundle = join(root, 'merge-lock.cjs');
      buildSync({
        entryPoints: [resolve('src/dispatcher/merge-lock.ts')],
        bundle: true,
        platform: 'node',
        format: 'cjs',
        outfile: bundle,
      });
      const worker = join(root, 'worker.cjs');
      writeFileSync(worker, `
        const { acquireCloseoutLock } = require(${JSON.stringify(bundle)});
        let release;
        process.on('message', message => {
          if (message === 'start') {
            try {
              release = acquireCloseoutLock(${JSON.stringify(repo)});
              process.send('acquired');
            } catch {
              process.send('rejected');
            }
          } else if (message === 'stop') {
            if (release) release();
            process.exit(0);
          }
        });
        process.send('ready');
      `);

      const outcomes = Array.from({ length: 8 }, () => {
        const child = fork(worker, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
        children.push(child);
        return new Promise<string>((resolveOutcome, reject) => {
          child.on('message', message => {
            if (message === 'ready') child.send('start');
            else resolveOutcome(String(message));
          });
          child.on('error', reject);
          child.on('exit', code => {
            if (code !== 0 && code !== null) reject(new Error(`worker exited ${code}`));
          });
        });
      });
      const results = await Promise.all(outcomes);
      expect(results.filter(result => result === 'acquired')).toHaveLength(1);
      expect(results.filter(result => result === 'rejected')).toHaveLength(7);
      await Promise.all(children.map(child => new Promise<void>((resolveExit, reject) => {
        child.once('exit', code => code === 0 ? resolveExit() : reject(new Error(`worker exited ${code}`)));
        child.send('stop');
      })));
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
