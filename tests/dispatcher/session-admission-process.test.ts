import { describe, it, expect } from 'vitest';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireCreationAdmission, admissionToken, purgeAdmissionLeftovers } from '../../src/dispatcher/session-admission.js';
import { withTaskOwnership } from '../../src/dispatcher/reconcile.js';

const moduleUrl = new URL('../../src/dispatcher/session-admission.ts', import.meta.url).href;
const staleTime = new Date(Date.now() - 3_600_000);

function program(dir: string, mode: 'exit' | 'hold' | 'crash'): string {
  return `
    import { acquireCreationAdmission } from ${JSON.stringify(moduleUrl)};
    const admission = acquireCreationAdmission(${JSON.stringify(dir)}, 't_process', 0);
    console.log(JSON.stringify({ acquired: admission.acquired, reason: admission.reason, verified: admission.verify() }));
    ${mode === 'hold' ? `process.stdin.on('data', () => {
      console.log(JSON.stringify({ verified: admission.verify() }));
    });` : mode === 'crash' ? `process.kill(process.pid, 'SIGKILL');` : ''}
  `;
}

function exitedHolder(dir: string, mode: 'exit' | 'crash' = 'exit'): void {
  const child = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', program(dir, mode)], { encoding: 'utf8', timeout: 10_000 });
  expect(child.error).toBeUndefined();
  expect(JSON.parse(child.stdout.trim())).toMatchObject({ acquired: true, verified: true });
  if (mode === 'exit') expect(child.status).toBe(0);
  else expect(child.signal).toBe('SIGKILL');
}

function nextLine(child: ChildProcessWithoutNullStreams): Promise<string> {
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => { cleanup(); reject(new Error('child output timed out')); }, 10_000);
    const onData = (data: Buffer) => {
      output += data.toString();
      if (output.includes('\n')) { cleanup(); resolve(output.trim()); }
    };
    const onExit = (code: number | null) => { cleanup(); reject(new Error(`child exited before receipt: ${code}`)); };
    function cleanup() { clearTimeout(timer); child.stdout.off('data', onData); child.off('exit', onExit); }
    child.stdout.on('data', onData);
    child.on('exit', onExit);
  });
}

describe('session admission across real processes', () => {
  it('admits only one live creator when six processes recover the same exited owner', async () => {
    for (let round = 0; round < 6; round++) {
      const dir = mkdtempSync(join(tmpdir(), 'admission-process-race-'));
      const children: ChildProcessWithoutNullStreams[] = [];
      try {
        exitedHolder(dir);
        utimesSync(join(dir, 'session-admission', 't_process.lock'), staleTime, staleTime);
        for (let i = 0; i < 6; i++) children.push(spawn(process.execPath,
          ['--experimental-strip-types', '--input-type=module', '-e', program(dir, 'hold')]));
        const receipts = await Promise.all(children.map(async child => JSON.parse(await nextLine(child))));
        expect(receipts.filter(receipt => receipt.acquired), `round ${round}: ${JSON.stringify(receipts)}`).toHaveLength(1);
        const winner = children[receipts.findIndex(receipt => receipt.acquired)]!;
        const verified = nextLine(winner);
        winner.stdin.write('verify\n');
        expect(JSON.parse(await verified)).toEqual({ verified: true });
      } finally {
        await Promise.all(children.map(child => new Promise<void>(resolve => {
          child.once('exit', () => resolve()); child.kill('SIGKILL');
        })));
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 20_000);

  it.each(['exit', 'crash'] as const)('recovers a stale admission after an owner %s without release', mode => {
    const dir = mkdtempSync(join(tmpdir(), 'admission-process-dead-'));
    try {
      exitedHolder(dir, mode);
      const admissionDir = join(dir, 'session-admission');
      const originalToken = admissionToken(dir, 't_process');
      expect(readdirSync(admissionDir).some(name => name.includes('.lease.'))).toBe(true);
      utimesSync(join(admissionDir, 't_process.lock'), staleTime, staleTime);
      const recovered = acquireCreationAdmission(dir, 't_process', 0);
      expect(recovered.acquired).toBe(true);
      expect(recovered.verify()).toBe(true);
      expect(readdirSync(admissionDir).some(name => name.endsWith(`.${originalToken}`))).toBe(false);
      recovered.release();
      expect(readdirSync(admissionDir)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('takes over a task run lock immediately after its owner is proven dead', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-owner-dead-'));
    const logFile = join(dir, 'dispatcher.log');
    const storageDir = join(dir, 'task-runs');
    const taskId = 't_dead_owner';
    const childCode = `
      import { acquireCreationAdmission } from ${JSON.stringify(moduleUrl)};
      const admission = acquireCreationAdmission(${JSON.stringify(storageDir)}, ${JSON.stringify(taskId)});
      console.log(JSON.stringify({ acquired: admission.acquired, verified: admission.verify() }));
      if (!admission.acquired) process.exit(1);
      setInterval(() => {}, 1000);
    `;
    const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', childCode]);
    try {
      expect(JSON.parse(await nextLine(child))).toEqual({ acquired: true, verified: true });
      child.kill('SIGKILL');
      await new Promise<void>(resolve => child.once('exit', () => resolve()));
      let ran = false;
      await withTaskOwnership(logFile, taskId, async () => { ran = true; });
      expect(ran).toBe(true);
      expect(readdirSync(join(storageDir, 'session-admission'))).toEqual([]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await new Promise<void>(resolve => child.once('exit', () => resolve()));
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([false, true])('preserves a live owner with a malformed task ticket (aged lock: %s)', async aged => {
    const dir = mkdtempSync(join(tmpdir(), 'task-owner-corrupt-'));
    const logFile = join(dir, 'dispatcher.log');
    const storageDir = join(dir, 'task-runs');
    const taskId = 't_live_corrupt';
    const childCode = `
      import { acquireCreationAdmission } from ${JSON.stringify(moduleUrl)};
      const admission = acquireCreationAdmission(${JSON.stringify(storageDir)}, ${JSON.stringify(taskId)});
      console.log(JSON.stringify({ acquired: admission.acquired, verified: admission.verify() }));
      if (!admission.acquired) process.exit(1);
      setInterval(() => {}, 1000);
    `;
    const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', childCode]);
    try {
      expect(JSON.parse(await nextLine(child))).toEqual({ acquired: true, verified: true });
      const token = admissionToken(storageDir, taskId);
      expect(token).toBeTruthy();
      const ticket = join(storageDir, 'session-admission', `${taskId}.ticket.${token}`);
      writeFileSync(ticket, '{broken-json');
      if (aged) utimesSync(join(storageDir, 'session-admission', `${taskId}.lock`), staleTime, staleTime);
      let ran = false;
      await withTaskOwnership(logFile, taskId, async () => { ran = true; });
      expect(ran).toBe(false);
      expect(readFileSync(ticket, 'utf8')).toBe('{broken-json');
      expect(admissionToken(storageDir, taskId)).toBe(token);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await new Promise<void>(resolve => child.once('exit', () => resolve()));
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not reclaim an old admission held by a live child and preserves its verification', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'admission-process-live-'));
    const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', program(dir, 'hold')]);
    try {
      expect(JSON.parse(await nextLine(child))).toMatchObject({ acquired: true, verified: true });
      utimesSync(join(dir, 'session-admission', 't_process.lock'), staleTime, staleTime);
      const competitor = acquireCreationAdmission(dir, 't_process', 0);
      expect(competitor).toMatchObject({ acquired: false, reason: 'busy' });
      const response = nextLine(child);
      child.stdin.write('verify\n');
      expect(JSON.parse(await response)).toEqual({ verified: true });
    } finally {
      child.kill('SIGKILL');
      await new Promise<void>(resolve => child.once('exit', () => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores an unrelated lease while recovering the dead lock owner', () => {
    const dir = mkdtempSync(join(tmpdir(), 'admission-process-token-'));
    try {
      exitedHolder(dir);
      const admissionDir = join(dir, 'session-admission');
      writeFileSync(join(admissionDir, 't_process.lease.unrelated'), JSON.stringify({ token: 'unrelated', pid: process.pid }));
      utimesSync(join(admissionDir, 't_process.lock'), staleTime, staleTime);
      const recovered = acquireCreationAdmission(dir, 't_process', 0);
      expect(recovered.acquired).toBe(true);
      recovered.release();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('fails closed on an unreadable owner record instead of treating it as a dead owner', () => {
    const dir = mkdtempSync(join(tmpdir(), 'admission-process-unknown-'));
    try {
      exitedHolder(dir);
      const admissionDir = join(dir, 'session-admission');
      const lease = readdirSync(admissionDir).find(name => name.includes('.lease.'))!;
      writeFileSync(join(admissionDir, lease), 'invalid-owner-record');
      utimesSync(join(admissionDir, 't_process.lock'), staleTime, staleTime);
      expect(acquireCreationAdmission(dir, 't_process', 0)).toMatchObject({ acquired: false, reason: 'error' });
      expect(readFileSync(join(admissionDir, lease), 'utf8')).toBe('invalid-owner-record');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('distinguishes a reused live PID from the recorded process birth identity', () => {
    const dir = mkdtempSync(join(tmpdir(), 'admission-process-reuse-'));
    try {
      exitedHolder(dir);
      const admissionDir = join(dir, 'session-admission');
      const lease = readdirSync(admissionDir).find(name => name.includes('.lease.'))!;
      const raw = readFileSync(join(admissionDir, lease), 'utf8');
      const owner = raw ? JSON.parse(raw) : {};
      writeFileSync(join(admissionDir, lease), JSON.stringify({ ...owner, pid: process.pid, startId: 'a different process incarnation' }));
      utimesSync(join(admissionDir, 't_process.lock'), staleTime, staleTime);
      const recovered = acquireCreationAdmission(dir, 't_process', 0);
      expect(recovered.acquired).toBe(true);
      recovered.release();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('cleans dead orphan owner files but preserves live owner files during acquisition', () => {
    const dir = mkdtempSync(join(tmpdir(), 'admission-process-purge-'));
    try {
      exitedHolder(dir);
      const admissionDir = join(dir, 'session-admission');
      rmSync(join(admissionDir, 't_process.lock'));
      for (const name of readdirSync(admissionDir)) utimesSync(join(admissionDir, name), staleTime, staleTime);
      const live = acquireCreationAdmission(dir, 't_other', 0);
      expect(live.acquired).toBe(true);
      expect(readdirSync(admissionDir).some(name => name.startsWith('t_process.'))).toBe(false);
      expect(purgeAdmissionLeftovers(dir, 0)).toBe(0);
      expect(live.verify()).toBe(true);
      live.release();
      expect(readdirSync(admissionDir)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
