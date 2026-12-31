import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { acquireCreationAdmission } from '../../src/dispatcher/session-admission.js';

const faults = vi.hoisted(() => ({ lease: false, inspector: false, inspectorCalls: 0 }));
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
      faults.inspectorCalls += 1;
      if (faults.inspector) throw new Error('injected process inspection failure');
      if (String(args[0]).endsWith('powershell.exe')) {
        expect(args[1]).toContain('-NonInteractive');
        expect(args[1]).toContainEqual(expect.stringContaining('GetProcessById(' + process.pid + ')'));
        return '133804387800000000\r\n';
      }
      if (process.platform === 'win32') throw new Error('unexpected Windows process inspector');
      return actual.execFileSync(...args);
    },
  };
});

afterEach(() => { faults.lease = false; faults.inspector = false; faults.inspectorCalls = 0; vi.restoreAllMocks(); });

describe('session admission owner establishment failures', () => {
  it('checks Windows process birth before allowing a second owner', () => {
    const dir = mkdtempSync(join(tmpdir(), 'admission-windows-'));
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      const first = acquireCreationAdmission(dir, 't_windows');
      expect(first.acquired).toBe(true);
      expect(acquireCreationAdmission(dir, 't_windows', 0)).toMatchObject({ acquired: false, reason: 'busy' });
      expect(first.verify()).toBe(true);
      first.release();
    } finally {
      Object.defineProperty(process, 'platform', platform);
      rmSync(dir, { recursive: true, force: true });
    }
  });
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

  it.skipIf(process.platform === 'linux')('reuses one process birth identity per admission', () => {
    const dir = mkdtempSync(join(tmpdir(), 'admission-owner-once-'));
    try {
      const held = acquireCreationAdmission(dir, 't_once');
      expect(held.acquired).toBe(true);
      // One explicit resolution plus the purge scan of the just-written lease;
      // the lock placement no longer spawns a third inspector.
      expect(faults.inspectorCalls).toBeLessThanOrEqual(2);
      held.release();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
