import { afterEach, describe, expect, it, vi } from 'vitest';
import { fork } from 'node:child_process';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import type { KanbanEvent } from '../../src/domain/types.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function marker(marker: string): Omit<KanbanEvent, 'seq'> {
  return {
    chainId: 'ch_1', taskId: null, kind: 'task/commented',
    payload: { body: marker, marker }, author: 'system', at: 1,
  };
}

function markersOf(events: KanbanEvent[]): string[] {
  return events
    .filter(event => typeof event.payload['marker'] === 'string')
    .map(event => String(event.payload['marker']))
    .sort();
}

/**
 * Makes the two writers read the same base before either writes.
 *
 * Both stores announce their read and wait for the peer's read. With the lock
 * held, the peer cannot read until the lock is released, so the wait times
 * out — the outcome does not depend on the timeout, only its duration.
 */
class ReadBarrier {
  private readonly cells = new Int32Array(new SharedArrayBuffer(4));

  arrive(): void {
    Atomics.add(this.cells, 0, 1);
    Atomics.notify(this.cells, 0);
  }

  waitForPeer(timeoutMs: number): void {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const arrived = Atomics.load(this.cells, 0);
      if (arrived >= 2) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      Atomics.wait(this.cells, 0, arrived, Math.min(50, remaining));
    }
  }
}

class BarrierStore extends FileEventStore<KanbanEvent> {
  private armed?: boolean;
  private arrived?: boolean;
  private barrier?: ReadBarrier;

  constructor(dir: string, barrier?: ReadBarrier) {
    super(dir);
    this.barrier = barrier;
  }

  arm(): void {
    this.armed = true;
  }

  override readAllSync(): KanbanEvent[] {
    const events = super.readAllSync();
    if (this.armed && !this.arrived && this.barrier) {
      this.arrived = true;
      this.barrier.arrive();
      this.barrier.waitForPeer(1500);
    }
    return events;
  }
}

/** Reads a snapshot frozen at construction time: the last-writer-wins hazard in isolation. */
class StaleReadStore extends FileEventStore<KanbanEvent> {
  private snapshot?: KanbanEvent[];

  freeze(events: KanbanEvent[]): void {
    this.snapshot = [...events];
  }

  override readAllSync(): KanbanEvent[] {
    return [...(this.snapshot ?? [])];
  }
}

/** Records whether a batch was appended while the cross-process lock was held. */
class RecordingStore extends FileEventStore<KanbanEvent> {
  private depth?: number;
  appendBatchLockDepth: number[] = [];
  purgeLockDepth: number[] = [];

  override async withExclusive<T>(operation: () => Promise<T>): Promise<T> {
    this.depth = (this.depth ?? 0) + 1;
    try {
      return await super.withExclusive(operation);
    } finally {
      this.depth = (this.depth ?? 1) - 1;
    }
  }

  override async appendBatch(events: Omit<KanbanEvent, 'seq'>[]): Promise<KanbanEvent[]> {
    this.appendBatchLockDepth.push(this.depth ?? 0);
    return super.appendBatch(events);
  }

  override async purge(predicate: (event: KanbanEvent) => boolean): Promise<number> {
    this.purgeLockDepth.push(this.depth ?? 0);
    return super.purge(predicate);
  }
}

/** The batch write path of the service, reached the way production reaches it. */
type BatchWriter = {
  emitBatchAfterPreflight: (
    preflight: (() => Promise<void>) | null,
    build: () => Omit<KanbanEvent, 'seq'>[],
  ) => Promise<KanbanEvent[] | null>;
};

function batchWriter(service: KanbanService): BatchWriter {
  return service as unknown as BatchWriter;
}

describe('kanban cross-process write lock', () => {
  it('serializes writers in separate processes', async () => {
    const dir = tempDir('kanban-write-process-');
    const source = readFileSync(join(process.cwd(), 'src/domain/event-store.ts'), 'utf8');
    const module = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText;
    writeFileSync(join(dir, 'event-store.mjs'), module);
    writeFileSync(join(dir, 'writer.mjs'), `
      import { FileEventStore } from './event-store.mjs';
      const store = new FileEventStore(process.argv[2]);
      process.send('ready');
      await store.withExclusive(async () => {
        process.send('entered');
        await new Promise(resolve => process.once('message', resolve));
        await store.appendBatch([{ marker: process.argv[3] }]);
      });
      process.send('done');
      process.disconnect();
    `);
    const first = fork(join(dir, 'writer.mjs'), [dir, 'first'], { silent: true });
    const firstMessages: unknown[] = [];
    first.on('message', message => firstMessages.push(message));
    const waitFor = async (messages: unknown[], value: string) => {
      const deadline = Date.now() + 10_000;
      while (!messages.includes(value)) {
        if (Date.now() >= deadline) throw new Error(`child process did not report ${value}`);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    };
    try {
      await waitFor(firstMessages, 'entered');
      const second = fork(join(dir, 'writer.mjs'), [dir, 'second'], { silent: true });
      const secondMessages: unknown[] = [];
      second.on('message', message => secondMessages.push(message));
      try {
        await waitFor(secondMessages, 'ready');
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(secondMessages).not.toContain('entered');
        first.send('release');
        await waitFor(secondMessages, 'entered');
        second.send('release');
        await waitFor(firstMessages, 'done');
        await waitFor(secondMessages, 'done');
        const events = new FileEventStore<{ seq: number; marker: string }>(dir).readAllSync();
        expect(events.map(event => event.marker)).toEqual(['first', 'second']);
        expect(events.map(event => event.seq)).toEqual([0, 1]);
      } finally {
        if (second.connected) second.disconnect();
        second.kill();
      }
    } finally {
      if (first.connected) first.disconnect();
      first.kill();
    }
  }, 20_000);

  it('keeps both concurrent batches when the write path holds the cross-process lock', async () => {
    const dir = tempDir('kanban-write-lock-');
    const barrier = new ReadBarrier();
    const first = new BarrierStore(dir, barrier);
    const second = new BarrierStore(dir, barrier);
    await first.append({ ...marker('seed'), payload: { body: 'seed' } });
    first.arm();
    second.arm();

    await Promise.all([
      first.withExclusive!(() => first.appendBatch([marker('a')])),
      second.withExclusive!(() => second.appendBatch([marker('b')])),
    ]);

    const final = new FileEventStore<KanbanEvent>(dir).readAllSync();
    expect(markersOf(final)).toEqual(['a', 'b']);
    expect(final.map(event => event.seq)).toEqual([0, 1, 2]);
  }, 20_000);

  it('drops the other writer batch when the write is built on a stale read', async () => {
    // Hazard model: appendBatch rewrites the whole log from the base it read.
    // A writer that reads a stale base overwrites the batch written since.
    const dir = tempDir('kanban-write-hazard-');
    const seed = new FileEventStore<KanbanEvent>(dir);
    await seed.append({ ...marker('seed'), payload: { body: 'seed' } });
    const stale = seed.readAllSync();

    const first = new StaleReadStore(dir);
    const second = new StaleReadStore(dir);
    first.freeze(stale);
    second.freeze(stale);

    await first.appendBatch([marker('a')]);
    await second.appendBatch([marker('b')]);

    const final = new FileEventStore<KanbanEvent>(dir).readAllSync();
    expect(markersOf(final)).toHaveLength(1);
  });

  it('writes service batches inside the cross-process lock', async () => {
    const dir = tempDir('kanban-write-lock-service-');
    const store = new RecordingStore(dir);
    const service = new KanbanService(store);

    await batchWriter(service).emitBatchAfterPreflight(null, () => [marker('a')]);

    expect(store.appendBatchLockDepth).toEqual([1]);
    expect(store.readAllSync()).toHaveLength(1);
  });

  it('holds the write lock when deleting a chain', async () => {
    const dir = tempDir('kanban-purge-lock-');
    const store = new RecordingStore(dir);
    await store.append({
      chainId: 'ch_delete', taskId: null, kind: 'chain/created', author: 'human', at: 1,
      payload: { id: 'ch_delete', title: 'test', ownerSessionId: 'owner', executionContractVersion: 2 },
    });
    const service = new KanbanService(store);
    await service.deleteChain('ch_delete', 'human');
    expect(store.purgeLockDepth).toEqual([1]);
    expect((await service.snapshot()).chains.has('ch_delete')).toBe(false);
  });

  it('builds each service batch from the latest persisted state', async () => {
    const dir = tempDir('kanban-write-fresh-state-');
    const first = new KanbanService(new FileEventStore<KanbanEvent>(dir));
    const second = new KanbanService(new FileEventStore<KanbanEvent>(dir));
    const seen: number[] = [];
    const firstWriter = first as unknown as { emitBatchAfterPreflight: (preflight: null, build: (state: { events: KanbanEvent[] }) => Omit<KanbanEvent, 'seq'>[]) => Promise<unknown> };
    const secondWriter = second as unknown as typeof firstWriter;

    await firstWriter.emitBatchAfterPreflight(null, state => { seen.push(state.events.length); return [marker('a')]; });
    await secondWriter.emitBatchAfterPreflight(null, state => { seen.push(state.events.length); return [marker('b')]; });

    expect(seen).toEqual([0, 1]);
    expect(markersOf((await second.snapshot()).events)).toEqual(['a', 'b']);
    expect(markersOf((await first.snapshot()).events)).toEqual(['a', 'b']);
  });

  it('isolates snapshots from callers mutating events and maps', async () => {
    const dir = tempDir('kanban-snapshot-isolation-');
    const store = new FileEventStore<KanbanEvent>(dir);
    const service = new KanbanService(store);
    await batchWriter(service).emitBatchAfterPreflight(null, () => [marker('a')]);

    const first = await service.snapshot();
    first.events[0]!.payload['marker'] = 'changed';
    first.specCards.set('injected', {} as never);
    const second = await service.snapshot();

    expect(second.events[0]!.payload['marker']).toBe('a');
    expect(second.specCards.has('injected')).toBe(false);
  });

  it('reloads a same-size replacement of the event log', async () => {
    const dir = tempDir('kanban-log-replacement-');
    const store = new FileEventStore<{ seq: number; marker: string }>(dir);
    await store.append({ marker: 'first' });
    store.readAllSync();
    const offset = store.consumedOffset();
    writeFileSync(join(dir, 'replacement.jsonl'), JSON.stringify({ marker: 'other', seq: 0 }) + '\n');
    renameSync(join(dir, 'replacement.jsonl'), join(dir, 'events.jsonl'));
    expect(store.readAppendedSince(offset)).toMatchObject({ kind: 'full', events: [{ marker: 'other', seq: 0 }] });
  });

  it('serializes independent operations on the same store instance', async () => {
    const dir = tempDir('kanban-write-same-instance-');
    const store = new FileEventStore<KanbanEvent>(dir);
    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const firstReady = new Promise<void>(resolve => { firstEntered = resolve; });
    const release = new Promise<void>(resolve => { releaseFirst = resolve; });
    const order: string[] = [];
    const first = store.withExclusive!(async () => {
      order.push('first-enter');
      firstEntered();
      await release;
      order.push('first-exit');
    });
    await firstReady;
    const second = store.withExclusive!(async () => { order.push('second-enter'); });
    await new Promise(resolve => setImmediate(resolve));
    expect(order).toEqual(['first-enter']);
    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(['first-enter', 'first-exit', 'second-enter']);
  }, 10_000);

  it('reclaims a stale lock only after the owner is known to be gone', async () => {
    const dir = tempDir('kanban-stale-lock-');
    const store = new FileEventStore<KanbanEvent>(dir);
    writeFileSync(store.coordinationKey + '.lock', JSON.stringify({ pid: 12345, acquiredAt: 1 }));
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
    try {
      await store.withExclusive!(async () => { await store.appendBatch([marker('a')]); });
      expect(store.readAllSync()).toHaveLength(1);
    } finally { kill.mockRestore(); }
  });

  it('keeps a lock when checking the owner returns EPERM', async () => {
    const dir = tempDir('kanban-inaccessible-owner-');
    const store = new FileEventStore<KanbanEvent>(dir);
    writeFileSync(store.coordinationKey + '.lock', JSON.stringify({ pid: 12345, acquiredAt: 1 }));
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
    const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValue(30_001);
    try {
      await expect(store.withExclusive!(async () => undefined)).rejects.toThrow('exclusive lock timeout');
      expect(readFileSync(store.coordinationKey + '.lock', 'utf8')).toContain('12345');
    } finally { clock.mockRestore(); kill.mockRestore(); }
  });

  it('reports whether the event log can coordinate writes across processes', () => {
    const dir = tempDir('kanban-write-lock-capability-');
    expect(new KanbanService(new FileEventStore<KanbanEvent>(dir)).crossProcessWriteLockEnabled).toBe(true);
  });
});
