import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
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

afterEach(() => { faults.inspector = false; });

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

describe('session admission recovery', () => {
  it('automatically quarantines a broken ticket only when its public lock is stale', () => {
    const dir = mkdtempSync(join(tmpdir(), 'admission-repair-stale-'));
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
    const dir = mkdtempSync(join(tmpdir(), 'admission-repair-fresh-'));
    try {
      const files = brokenTicket(dir, 't_broken', 'broken');
      utimesSync(files.ticket, stale, stale);
      utimesSync(files.lease, stale, stale);

      expect(acquireCreationAdmission(dir, 't_broken', 60_000)).toMatchObject({ acquired: false, reason: 'error' });
      expect(admissionFiles(dir)).toContain('t_broken.ticket.broken');
      expect(readFileSync(files.ticket, 'utf8')).toBe('{broken-json');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps a permanent-unknown ticket fail-closed without mutating it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'admission-repair-unknown-'));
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
    const dir = mkdtempSync(join(tmpdir(), 'admission-repair-force-'));
    try {
      const held = acquireCreationAdmission(dir, 't_unknown');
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
    const dir = mkdtempSync(join(tmpdir(), 'admission-repair-broken-'));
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
});
