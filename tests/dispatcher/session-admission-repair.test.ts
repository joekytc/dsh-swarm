import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
import { join } from 'node:path';
import { hostname, tmpdir } from 'node:os';
import {
  acquireCreationAdmission,
  repairAdmission,
} from '../../src/dispatcher/session-admission.js';

const faults = vi.hoisted(() => ({ inspector: false }));
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFileSync: (...args: Parameters<typeof actual.execFileSync>) => {
      if (faults.inspector) throw new Error('injected process inspection failure');
      return actual.execFileSync(...args);
    },
  };
});

const stale = new Date(Date.now() - 3_600_000);
const originalDshHome = process.env.DSH_HOME;

afterEach(() => {
  faults.inspector = false;
  if (originalDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = originalDshHome;
});

function isolatedDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const dshHome = join(dir, 'dsh-home');
  mkdirSync(dshHome, { recursive: true });
  process.env.DSH_HOME = dshHome;
  return dir;
}

function admissionFiles(dir: string): string[] {
  return readdirSync(join(dir, 'session-admission')).sort();
}

function brokenTicket(dir: string, taskId: string, token: string): { lock: string; ticket: string; lease: string } {
  const admission = join(dir, 'session-admission');
  mkdirSync(admission, { recursive: true });
  const lock = join(admission, `${taskId}.lock`);
  const ticket = join(admission, `${taskId}.ticket.${token}`);
  const lease = join(admission, `${taskId}.lease.${token}`);
  writeFileSync(lock, token);
  writeFileSync(ticket, '{broken-json');
  writeFileSync(lease, JSON.stringify({ token: 'another-token', pid: process.pid, host: 'somewhere', startId: 'x' }));
  return { lock, ticket, lease };
}

function locklessBrokenTicket(dir: string, taskId: string, token: string): string {
  const admission = join(dir, 'session-admission');
  mkdirSync(admission, { recursive: true });
  const ticket = join(admission, `${taskId}.ticket.${token}`);
  writeFileSync(ticket, '{broken-json');
  return ticket;
}

describe('session admission recovery', () => {
  it('automatically quarantines a broken ticket only when its public lock is stale', () => {
    const dir = isolatedDir('admission-repair-stale-');
    try {
      const files = brokenTicket(dir, 't_broken', 'broken');
      utimesSync(files.lock, stale, stale);
      utimesSync(files.ticket, stale, stale);
      utimesSync(files.lease, stale, stale);

      const recovered = acquireCreationAdmission(dir, 't_broken', 0);
      expect(recovered.acquired).toBe(true);
      recovered.release();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('does not quarantine a broken ticket while its public lock is fresh', () => {
    const dir = isolatedDir('admission-repair-fresh-');
    try {
      const files = brokenTicket(dir, 't_broken', 'broken');
      utimesSync(files.ticket, stale, stale);
      utimesSync(files.lease, stale, stale);

      expect(acquireCreationAdmission(dir, 't_broken', 60_000)).toMatchObject({ acquired: false, reason: 'error' });
      expect(repairAdmission(dir, 't_broken', {
        actor: 'ops-on-call', force: true, reason: 'Requested recovery while the public lock is still fresh.',
      })).toMatchObject({ repaired: false, reason: 'fresh-public-lock' });
      expect(admissionFiles(dir)).toContain('t_broken.ticket.broken');
      expect(readFileSync(files.ticket, 'utf8')).toBe('{broken-json');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps a permanent-unknown ticket fail-closed without mutating it', () => {
    const dir = isolatedDir('admission-repair-unknown-');
    try {
      const held = acquireCreationAdmission(dir, 't_unknown');
      expect(held.acquired).toBe(true);
      const lease = admissionFiles(dir).find(name => name.includes('.lease.'))!;
      faults.inspector = true;
      utimesSync(held.path, new Date(0), new Date(0));

      expect(acquireCreationAdmission(dir, 't_unknown', 0)).toMatchObject({ acquired: false, reason: 'error' });
      expect(admissionFiles(dir)).toContain(lease);
      faults.inspector = false;
      held.release();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('requires explicit force and a reason for unknown tickets and writes durable audit evidence', () => {
    const dir = isolatedDir('admission-repair-force-');
    try {
      const held = acquireCreationAdmission(dir, 't_unknown');
      expect(held.acquired, `initial admission failed: ${JSON.stringify(held)}`).toBe(true);
      const leaseName = admissionFiles(dir).find(name => name.includes('.lease.'))!;
      const token = leaseName.split('.lease.')[1]!;
      const ticketName = `t_unknown.ticket.${token}`;
      const leasePath = join(dir, 'session-admission', leaseName);
      faults.inspector = true;
      utimesSync(held.path, new Date(0), new Date(0));

      expect(repairAdmission(dir, 't_unknown', {
        actor: 'ops', reason: 'Owner probe unavailable; requesting manual disposition.', staleAfterMs: 0,
      })).toMatchObject({ repaired: false, reason: 'confirmation-required' });
      expect(admissionFiles(dir)).toContain(ticketName);

      expect(repairAdmission(dir, 't_unknown', {
        actor: 'ops-on-call', force: true, reason: 'Owner host is retired; process identity cannot be inspected.', staleAfterMs: 0,
      })).toMatchObject({ repaired: true, disposition: 'unknown-forced' });
      const audit = readFileSync(join(dir, 'session-admission-repair.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        taskId: 't_unknown', token, actor: 'ops-on-call', disposition: 'unknown-forced', deathProof: false,
        reason: 'Owner host is retired; process identity cannot be inspected.',
      });
      expect(audit[0].ownerSnapshot).toBeTruthy();
      expect(typeof audit[0].time).toBe('string');
      expect(admissionFiles(dir)).not.toContain(ticketName);
      faults.inspector = false;
      held.release();
      const recovered = acquireCreationAdmission(dir, 't_unknown', 0);
      expect(recovered.acquired).toBe(true);
      recovered.release();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('repairs a proven-broken stale ticket without force and records the evidence', () => {
    const dir = isolatedDir('admission-repair-broken-');
    try {
      const files = brokenTicket(dir, 't_broken', 'broken');
      utimesSync(files.lock, stale, stale);
      utimesSync(files.ticket, stale, stale);
      utimesSync(files.lease, stale, stale);

      expect(repairAdmission(dir, 't_broken', { actor: 'ops', reason: 'Bad ticket JSON.' })).toMatchObject({
        repaired: true, disposition: 'broken-json', deathProof: false,
      });
      const audit = JSON.parse(readFileSync(join(dir, 'session-admission-repair.jsonl'), 'utf8').trim());
      expect(audit).toMatchObject({ taskId: 't_broken', token: 'broken', actor: 'ops', disposition: 'broken-json', deathProof: false });
      const recovered = acquireCreationAdmission(dir, 't_broken', 0);
      expect(recovered.acquired).toBe(true);
      recovered.release();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('forces a lockless broken ticket, records the lack of death proof, and reacquires admission', () => {
    const dir = isolatedDir('admission-repair-lockless-broken-');
    try {
      const ticketName = 't_orphan.ticket.orphan-token';
      locklessBrokenTicket(dir, 't_orphan', 'orphan-token');

      expect(acquireCreationAdmission(dir, 't_orphan', 0)).toMatchObject({ acquired: false, reason: 'error' });
      expect(admissionFiles(dir)).toContain(ticketName);

      const reason = 'No public lock exists; the malformed ticket is the only admission artifact.';
      expect(repairAdmission(dir, 't_orphan', {
        actor: 'ops-on-call', force: true, reason,
      })).toMatchObject({ repaired: true, tokens: ['orphan-token'], reason: 'repaired', disposition: 'broken-json' });

      const audit = JSON.parse(readFileSync(join(dir, 'session-admission-repair.jsonl'), 'utf8').trim());
      expect(audit).toMatchObject({
        taskId: 't_orphan', token: 'orphan-token', actor: 'ops-on-call', reason,
        disposition: 'broken-json', deathProof: false, force: true,
        forcedWithoutDeathProof: true, publicLock: null,
      });
      expect(typeof audit.time).toBe('string');
      expect(audit.ownerSnapshot).toEqual({ raw: '{broken-json' });
      expect(admissionFiles(dir)).not.toContain(ticketName);

      const recovered = acquireCreationAdmission(dir, 't_orphan', 0);
      expect(recovered).toMatchObject({ acquired: true });
      expect(recovered.verify()).toBe(true);
      recovered.release();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('forces recovery when the public lock path is present but unreadable', () => {
    const dir = isolatedDir('admission-repair-unreadable-lock-');
    try {
      const files = brokenTicket(dir, 't_orphan', 'orphan-token');
      rmSync(files.lock);
      mkdirSync(files.lock);

      expect(acquireCreationAdmission(dir, 't_orphan', 0)).toMatchObject({ acquired: false, reason: 'error' });
      expect(repairAdmission(dir, 't_orphan', {
        actor: 'ops-on-call', reason: 'The public lock path cannot be read.',
      })).toMatchObject({ repaired: false, reason: 'confirmation-required' });
      expect(admissionFiles(dir)).toContain('t_orphan.lock');
      expect(repairAdmission(dir, 't_orphan', {
        actor: 'ops-on-call', force: true, reason: 'The public lock path cannot be read.',
      })).toMatchObject({ repaired: true, tokens: ['orphan-token'] });

      const audit = JSON.parse(readFileSync(join(dir, 'session-admission-repair.jsonl'), 'utf8').trim());
      expect(audit.publicLock).toMatchObject({ ino: expect.any(Number), dev: expect.any(Number) });
      expect(admissionFiles(dir)).not.toContain('t_orphan.lock');

      const recovered = acquireCreationAdmission(dir, 't_orphan', 0);
      expect(recovered).toMatchObject({ acquired: true });
      recovered.release();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('requires force for a lockless unknown owner and audits that no death proof exists', () => {
    const dir = isolatedDir('admission-repair-lockless-unknown-');
    try {
      const ticketName = 't_orphan.ticket.unknown-token';
      const ticket = locklessBrokenTicket(dir, 't_orphan', 'unknown-token');
      writeFileSync(ticket, JSON.stringify({
        owner: { token: 'unknown-token', pid: process.pid, host: hostname(), startId: 'unknown-start-identity' },
        number: 1,
      }));
      faults.inspector = true;

      expect(acquireCreationAdmission(dir, 't_orphan', 0)).toMatchObject({ acquired: false, reason: 'error' });
      expect(repairAdmission(dir, 't_orphan', {
        actor: 'ops-on-call', reason: 'Owner identity is present but cannot be inspected.',
      })).toMatchObject({ repaired: false, reason: 'confirmation-required' });
      expect(admissionFiles(dir)).toContain(ticketName);

      expect(repairAdmission(dir, 't_orphan', {
        actor: 'ops-on-call', force: true, reason: 'Manual recovery without a death proof.',
      })).toMatchObject({ repaired: true, disposition: 'unknown-forced', deathProof: false });
      const audit = JSON.parse(readFileSync(join(dir, 'session-admission-repair.jsonl'), 'utf8').trim());
      expect(audit).toMatchObject({
        token: 'unknown-token', disposition: 'unknown-forced', deathProof: false,
        force: true, forcedWithoutDeathProof: true, publicLock: null,
      });
      expect(audit.ownerSnapshot).toMatchObject({
        token: 'unknown-token', pid: process.pid, host: hostname(), startId: 'unknown-start-identity',
      });
      faults.inspector = false;

      const recovered = acquireCreationAdmission(dir, 't_orphan', 0);
      expect(recovered).toMatchObject({ acquired: true });
      recovered.release();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('reports the residual ticket when a forced repair cannot safely remove it', () => {
    const dir = isolatedDir('admission-repair-remaining-');
    try {
      const held = acquireCreationAdmission(dir, 't_orphan');
      expect(held.acquired).toBe(true);
      const liveTicket = admissionFiles(dir).find(name => name.startsWith('t_orphan.ticket.'))!;
      const brokenName = 't_orphan.ticket.orphan-token';
      writeFileSync(join(dir, 'session-admission', brokenName), '{broken-json');
      rmSync(held.path);

      expect(repairAdmission(dir, 't_orphan', {
        actor: 'ops-on-call', force: true, reason: 'Attempted recovery while another owner remains live.',
      })).toMatchObject({
        repaired: false, reason: 'unsafe-evidence', remaining: [brokenName, liveTicket].sort(),
      });
      expect(admissionFiles(dir)).toEqual(expect.arrayContaining([brokenName, liveTicket]));
      held.release();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('restores the successor public lock when the owner swaps during quarantine', () => {
    const dir = isolatedDir('admission-repair-successor-');
    const taskId = 't_successor';
    const admission = join(dir, 'session-admission');
    const originalRename = fs.renameSync;
    try {
      const first = acquireCreationAdmission(dir, taskId, 0);
      expect(first.acquired).toBe(true);
      // 损坏持有者的票据，并把它的公开锁做成陈旧 —— repair 会走 force 隔离路径。
      const ticketName = readdirSync(admission).find(name => name.startsWith(`${taskId}.ticket.`))!;
      writeFileSync(join(admission, ticketName), '{broken-json');
      utimesSync(first.path, new Date(0), new Date(0));

      let successor: ReturnType<typeof acquireCreationAdmission> | undefined;
      let verifiedBefore = false;
      let armed = true;
      // 在真实的 rename 边界上完成「持有者释放 → 继任者取得新鲜准入」的交错。
      // 这里不替换任何源码行为：改的是文件系统原语，交错通过真实 API 发生。
      (fs as { renameSync: typeof fs.renameSync }).renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
        if (armed && from === first.path && String(to).includes('/quarantine/')) {
          armed = false;
          first.release();
          successor = acquireCreationAdmission(dir, taskId, 30_000);
          verifiedBefore = successor.verify();
        }
        return originalRename(from, to);
      }) as typeof fs.renameSync;
      syncBuiltinESMExports();

      const result = repairAdmission(dir, taskId, {
        actor: 'ops-on-call',
        force: true,
        reason: 'deterministic successor identity replacement',
        staleAfterMs: 0,
      });

      expect(successor?.acquired).toBe(true);
      expect(verifiedBefore).toBe(true);
      // 核心断言：继任者的公开锁不能被 repair 移走后留在隔离区里。
      // 修复前这里会变成 false（锁被挪走而继任者毫不知情）。
      expect(successor?.verify()).toBe(true);
      expect(existsSync(first.path)).toBe(true);
      // 失败必须 fail-closed：不得宣称已修复。
      expect(result.repaired).toBe(false);
      expect(result.reason).toBe('unsafe-evidence');
      successor?.release();
    } finally {
      (fs as { renameSync: typeof fs.renameSync }).renameSync = originalRename;
      syncBuiltinESMExports();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
