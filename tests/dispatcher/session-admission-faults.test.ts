import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { acquireCreationAdmission } from '../../src/dispatcher/session-admission.js';

const faults = vi.hoisted(() => ({ lease: false, inspector: false }));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      if (faults.lease && String(args[0]).includes('.lease.')) throw new Error('injected lease failure');
      return actual.openSync(...args);
    },
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      if (faults.lease && String(args[0]).includes('.lease.')) throw new Error('injected lease failure');
      return actual.writeFileSync(...args);
    },
  };
});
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

afterEach(() => { faults.lease = false; faults.inspector = false; vi.restoreAllMocks(); });

describe('session admission owner establishment failures', () => {
  it('treats EPERM as an existing owner and does not block its shared task with an infrastructure error', () => {
    const dir = mkdtempSync(join(tmpdir(), 'admission-owner-eperm-'));
    try {
      const held = acquireCreationAdmission(dir, 't_owner');
      expect(held.acquired).toBe(true);
      const stale = new Date(Date.now() - 3_600_000);
      utimesSync(held.path, stale, stale);
      vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('not permitted to inspect owner'), { code: 'EPERM' });
      });
      expect(acquireCreationAdmission(dir, 't_owner', 0)).toMatchObject({ acquired: false, reason: 'busy' });
      expect(held.verify()).toBe(true);
      held.release();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('does not acquire or leave a public lock when the owner record cannot be created', () => {
    const dir = mkdtempSync(join(tmpdir(), 'admission-owner-write-'));
    try {
      faults.lease = true;
      expect(acquireCreationAdmission(dir, 't_fault')).toMatchObject({ acquired: false, reason: 'error' });
      expect(readdirSync(join(dir, 'session-admission'))).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.skipIf(process.platform === 'linux')('does not acquire when process birth identity is unavailable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'admission-owner-inspect-'));
    try {
      faults.inspector = true;
      expect(acquireCreationAdmission(dir, 't_fault')).toMatchObject({ acquired: false, reason: 'error' });
      expect(readdirSync(join(dir, 'session-admission'))).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
