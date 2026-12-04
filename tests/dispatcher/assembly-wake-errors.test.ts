import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildDispatcherRuntime } from '../../src/dispatcher/assembly.js';

function runtime(dir: string, chainExists: boolean) {
  const kanban = {
    snapshot: async () => ({ chains: new Map(chainExists ? [['ch_test', { status: 'completed' }]] : []), specCards: new Map() }),
  };
  const ctx = { get: () => undefined };
  const config = { mode: 'remote', getEffective: () => ({ dispatcher: { maxRetries: 3 }, wikiVault: {} }) };
  return buildDispatcherRuntime(ctx as never, config as never, dir, join(dir, 'dispatcher.log'), { service: kanban } as never, {});
}

const acceptance = { kind: 'acceptance/passed', chainId: 'ch_test' } as never;
const dirs: string[] = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'assembly-wake-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('production wake assembly', () => {
  it('persists orchestration state after a successful acceptance wake', async () => {
    const dir = tempDir();
    const built = runtime(dir, true);
    await expect(built.waker.onEvent(acceptance)).resolves.toBeUndefined();
    expect(JSON.parse(readFileSync(join(dir, 'orchestration.json'), 'utf8'))).toEqual(expect.any(Array));
  });

  it('propagates an orchestrator error from an acceptance wake', async () => {
    const dir = tempDir();
    const built = runtime(dir, false);
    await expect(built.waker.onEvent(acceptance)).rejects.toThrow('unknown chain: ch_test');
  });

  it('retains historical non-acceptance error handling', async () => {
    const dir = tempDir();
    const built = runtime(dir, false);
    await expect(built.waker.onEvent({ kind: 'task/completed', chainId: 'ch_test' } as never)).resolves.toBeUndefined();
  });

  it('propagates orchestration write failure from an acceptance wake', async () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'orchestration.json'));
    const built = runtime(dir, true);
    await expect(built.waker.onEvent(acceptance)).rejects.toMatchObject({ code: 'EISDIR' });
  });
});
