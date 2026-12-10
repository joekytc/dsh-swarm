import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimRuntimeSlot, releaseRuntimeSlot, type DispatcherTeardown } from '../../src/dispatcher/assembly.js';

const SLOT = Symbol.for('dsh-swarm.dispatcher.runtime');
const dirs: string[] = [];
function tempDir() { const dir = mkdtempSync(join(tmpdir(), 'slot-')); dirs.push(dir); return dir; }
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  delete (globalThis as unknown as Record<symbol, unknown>)[SLOT];
});

function counter(): DispatcherTeardown & { stops: number } {
  return { stops: 0, stop() { this.stops += 1; } };
}

describe('dispatcher runtime slot', () => {
  /** A plugin reload re-imports the module and starts a second dispatcher while the
   *  first one's timers keep running. Both then compete for the same delivery-anchor
   *  admission and the stale watchdog of the old build reclaims the new attempt. */
  it('stops the previous dispatcher before installing the replacement', () => {
    const logFile = join(tempDir(), 'dispatcher.log');
    const first = counter();
    const second = counter();

    claimRuntimeSlot(first, logFile);
    expect((globalThis as unknown as Record<symbol, unknown>)[SLOT]).toBe(first);

    claimRuntimeSlot(second, logFile);
    expect(first.stops).toBe(1);
    expect(second.stops).toBe(0);
    expect((globalThis as unknown as Record<symbol, unknown>)[SLOT]).toBe(second);
    expect(readFileSync(logFile, 'utf8')).toContain('previous dispatcher instance stopped before replacement');
  });

  it('does not stop the live instance when it re-claims its own slot', () => {
    const logFile = join(tempDir(), 'dispatcher.log');
    const only = counter();
    claimRuntimeSlot(only, logFile);
    claimRuntimeSlot(only, logFile);
    expect(only.stops).toBe(0);
  });

  /** A disposed plugin must free the slot, otherwise the next start would try to stop
   *  an already disposed instance and never install its own teardown. */
  it('clears the slot on release so a later instance does not stop a disposed one', () => {
    const logFile = join(tempDir(), 'dispatcher.log');
    const first = counter();
    claimRuntimeSlot(first, logFile);
    releaseRuntimeSlot(first);
    expect((globalThis as unknown as Record<symbol, unknown>)[SLOT]).toBeUndefined();

    const second = counter();
    claimRuntimeSlot(second, logFile);
    expect(first.stops).toBe(0);
    expect((globalThis as unknown as Record<symbol, unknown>)[SLOT]).toBe(second);
  });
});
