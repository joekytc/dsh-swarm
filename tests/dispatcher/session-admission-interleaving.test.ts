import { describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { acquireCreationAdmission, type CreationAdmission } from '../../src/dispatcher/session-admission.js';

const moduleUrl = new URL('../../src/dispatcher/session-admission.ts', import.meta.url).href;

async function waitFor(predicate: () => boolean): Promise<void> {
  const until = performance.now() + 10_000;
  while (!predicate()) {
    if (performance.now() > until) throw new Error('process handshake timed out');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function receipt(child: ChildProcessWithoutNullStreams): Promise<{ acquired: boolean; verified: boolean }> {
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error('child receipt timed out')), 10_000);
    child.stdout.on('data', data => {
      output += String(data);
      if (output.includes('\n')) {
        clearTimeout(timer);
        try { resolve(JSON.parse(output.trim())); } catch (error) { reject(error); }
      }
    });
    child.once('error', error => { clearTimeout(timer); reject(error); });
  });
}

function deadOwner(dir: string): void {
  const child = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e',
    `import { acquireCreationAdmission } from ${JSON.stringify(moduleUrl)};
    const held = acquireCreationAdmission(${JSON.stringify(dir)}, 't_interleaving', 0);
    console.log(JSON.stringify({ acquired: held.acquired, verified: held.verify() }));`],
  { encoding: 'utf8', timeout: 10_000 });
  expect(child.status, child.stderr).toBe(0);
  expect(JSON.parse(child.stdout.trim())).toEqual({ acquired: true, verified: true });
  for (const name of readdirSync(join(dir, 'session-admission'))) {
    utimesSync(join(dir, 'session-admission', name), new Date(0), new Date(0));
  }
}

describe('session admission adversarial interleavings', () => {
  it('uses the token as the deterministic tie-breaker for equal ticket numbers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'admission-equal-number-'));
    let first: CreationAdmission | undefined;
    let second: CreationAdmission | undefined;
    try {
      first = acquireCreationAdmission(dir, 't_tie', 0, event => {
        if (event.phase !== 'ticket-selected' || second) return;
        second = acquireCreationAdmission(dir, 't_tie', 0, nested => {
          if (nested.phase !== 'ticket-selected') return;
          const admission = join(dir, 'session-admission');
          const firstPath = join(admission, `t_tie.ticket.${event.token}`);
          const secondPath = join(admission, `t_tie.ticket.${nested.token}`);
          const firstTicket = JSON.parse(readFileSync(firstPath, 'utf8'));
          const secondTicket = JSON.parse(readFileSync(secondPath, 'utf8'));
          // Force the two live contenders into the same-number branch while
          // preserving their real owner and process-incarnation records.
          writeFileSync(firstPath, JSON.stringify({ ...firstTicket, number: secondTicket.number }));
        });
      });
      const contenders = [first, second].filter((item): item is CreationAdmission => !!item);
      expect(contenders).toHaveLength(2);
      expect(contenders.filter(item => item.acquired), JSON.stringify(contenders)).toHaveLength(1);
      const winner = contenders.find(item => item.acquired)!;
      expect(winner.verify()).toBe(true);
      winner.release();
    } finally {
      first?.release(); second?.release(); rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns a bounded result under higher-number competition', () => {
    const dir = mkdtempSync(join(tmpdir(), 'admission-nonstarvation-'));
    try {
      const started = performance.now();
      const result = acquireCreationAdmission(dir, 't_fairness', 0, event => {
        if (event.phase === 'choosing') return;
        if (event.phase !== 'ticket-selected') return;
        const admission = join(dir, 'session-admission');
        const own = JSON.parse(readFileSync(join(admission, `t_fairness.ticket.${event.token}`), 'utf8'));
        for (let i = 0; i < 8; i++) {
          writeFileSync(join(admission, `t_fairness.ticket.higher-${i}`), JSON.stringify({
            owner: { ...own.owner, token: `higher-${i}` }, number: i + 2,
          }));
        }
      });
      expect(result.acquired || result.reason === 'busy').toBe(true);
      if (result.acquired) expect(result.verify()).toBe(true);
      expect(performance.now() - started).toBeLessThan(5_000);
      result.release();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['choosing', 'ticket-selected'] as const)('recovers after SIGKILL at the %s doorway boundary', phase => {
    const dir = mkdtempSync(join(tmpdir(), 'admission-doorway-crash-'));
    try {
      const child = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e',
        `import { acquireCreationAdmission } from ${JSON.stringify(moduleUrl)};
        acquireCreationAdmission(${JSON.stringify(dir)}, 't_crash', 0, event => {
          if (event.phase === ${JSON.stringify(phase)}) process.kill(process.pid, 'SIGKILL');
        });`], { encoding: 'utf8', timeout: 10_000 });
      expect(child.signal, child.stderr).toBe('SIGKILL');
      const recovered = acquireCreationAdmission(dir, 't_crash', 0);
      expect(recovered.acquired).toBe(true);
      expect(recovered.verify()).toBe(true);
      recovered.release();
      expect(readdirSync(join(dir, 'session-admission'))).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('yields to a live choosing owner until its doorway has finished', () => {
    const dir = mkdtempSync(join(tmpdir(), 'admission-choosing-owner-'));
    let competitor: CreationAdmission | undefined;
    try {
      const holder = acquireCreationAdmission(dir, 't_choosing', 0, event => {
        if (event.phase === 'choosing') competitor = acquireCreationAdmission(dir, 't_choosing', 0);
      });
      expect(holder.acquired).toBe(true);
      expect(competitor).toMatchObject({ acquired: false, reason: 'busy' });
      expect(holder.verify()).toBe(true);
      holder.release();
      expect(readdirSync(join(dir, 'session-admission'))).toEqual([]);
    } finally { competitor?.release(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('admits exactly one of six numbered processes released by an explicit handshake', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'admission-numbered-processes-'));
    const children: ChildProcessWithoutNullStreams[] = [];
    try {
      for (let i = 0; i < 6; i++) {
        children.push(spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e',
          `import { acquireCreationAdmission } from ${JSON.stringify(moduleUrl)};
          import { existsSync, writeFileSync } from 'node:fs';
          const held = acquireCreationAdmission(${JSON.stringify(dir)}, 't_numbered', 0, event => {
            if (event.phase !== 'ticket-selected') return;
            writeFileSync(${JSON.stringify(join(dir, `ready-${i}`))}, 'ready');
            const deadline = Date.now() + 10000;
            while (!existsSync(${JSON.stringify(join(dir, 'go'))})) {
              if (Date.now() > deadline) throw new Error('handshake timed out');
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
            }
          });
          console.log(JSON.stringify({ acquired: held.acquired, verified: held.verify() }));
          process.stdin.on('data', () => { held.release(); process.exit(0); });`],
        { stdio: ['pipe', 'pipe', 'pipe'] }));
      }
      const receipts = children.map(receipt);
      await waitFor(() => children.every((_, i) => existsSync(join(dir, `ready-${i}`))));
      writeFileSync(join(dir, 'go'), 'go');
      const results = await Promise.all(receipts);
      expect(results.filter(result => result.acquired), JSON.stringify(results)).toHaveLength(1);
      expect(results.filter(result => result.verified)).toHaveLength(1);
      for (const child of children) child.stdin.write('release\n');
      await waitFor(() => children.every(child => child.exitCode !== null));
      expect(readdirSync(join(dir, 'session-admission'))).toEqual([]);
    } finally {
      await Promise.all(children.map(child => new Promise<void>(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
        child.once('exit', () => resolve()); child.kill('SIGKILL');
      })));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it('prevents a delayed dead-owner reclaimer from admitting two live creators', () => {
    const dir = mkdtempSync(join(tmpdir(), 'admission-delayed-reclaim-'));
    let b: CreationAdmission | undefined;
    let c: CreationAdmission | undefined;
    let bVerifiedBeforeCreate = false;
    let before = 0;
    let after = 0;
    try {
      deadOwner(dir);
      const a = acquireCreationAdmission(dir, 't_interleaving', 0, event => {
        if (event.phase === 'before-reclaim') {
          before++;
          // A already observed the dead owner before B enters the production API.
          b = acquireCreationAdmission(dir, 't_interleaving', 0);
          bVerifiedBeforeCreate = b.acquired && b.verify();
        } else if (event.phase === 'after-reclaim') {
          after++;
          c = acquireCreationAdmission(dir, 't_interleaving', 0);
        }
      });
      expect(before).toBe(1);
      expect(after).toBe(1);
      const admitted = [a.acquired, bVerifiedBeforeCreate, c?.acquired ?? false].filter(Boolean);
      expect(admitted, JSON.stringify({ a: a.acquired, b: bVerifiedBeforeCreate, c: c?.acquired })).toHaveLength(1);
      expect(a.acquired).toBe(true);
      expect(b).toMatchObject({ acquired: false, reason: 'busy' });
      expect(c).toMatchObject({ acquired: false, reason: 'busy' });
      expect(a.verify()).toBe(true);
      a.release();
      expect(readdirSync(join(dir, 'session-admission'))).toEqual([]);
    } finally {
      b?.release(); c?.release();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
