import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const faults = vi.hoisted(() => ({ rename: false }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, renameSync: (...args: Parameters<typeof fs.renameSync>) => {
    if (faults.rename) throw new Error('injected rename failure');
    return fs.renameSync(...args);
  } };
});

import { AcceptanceWakeJournal, acceptanceWakeFromEvent } from '../../src/dispatcher/acceptance-wake-journal.js';
import type { KanbanEvent } from '../../src/domain/types.js';

const first = { seq: 1, chainId: 'chain-a', kind: 'acceptance/passed', eventDigest: 'a'.repeat(64) } as const;
const next = { seq: 2, chainId: 'chain-a', kind: 'acceptance/failed', eventDigest: 'b'.repeat(64) } as const;
const other = { seq: 3, chainId: 'chain-b', kind: 'acceptance/passed', eventDigest: 'c'.repeat(64) } as const;
let dir: string;
let path: string;
let oldHome: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wake-journal-'));
  path = join(dir, 'state.json');
  oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = join(dir, 'home');
});
afterEach(() => {
  if (oldHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = oldHome;
  rmSync(dir, { recursive: true, force: true });
});

describe('acceptance wake journal', () => {
  it('persists cursor and pending events across instances and deduplicates repeats', () => {
    const journal = new AcceptanceWakeJournal(path);
    expect(journal.read()).toEqual({ lastSeq: -1, pending: [] });
    journal.record(1, [first]);
    new AcceptanceWakeJournal(path).record(3, [first, next, other]);
    expect(new AcceptanceWakeJournal(path).read()).toEqual({ lastSeq: 3, pending: [first, next, other] });
  });

  it('acknowledges the exact identity without removing newer or other chain events', () => {
    const a = new AcceptanceWakeJournal(path);
    const b = new AcceptanceWakeJournal(path);
    a.record(1, [first]);
    const stale = a.read();
    b.record(3, [next, other]);
    a.acknowledge(stale.pending);
    expect(b.read()).toEqual({ lastSeq: 3, pending: [next, other] });
    a.acknowledge([first, { ...next, kind: 'acceptance/passed' }]);
    expect(b.read().pending).toEqual([next, other]);
    b.record(1, [first]);
    expect(a.read().lastSeq).toBe(3);
  });

  it('derives identity from a persisted acceptance event, including its entire content', () => {
    const event: KanbanEvent = { seq: 1, chainId: 'chain-a', taskId: null, kind: 'acceptance/passed',
      payload: { acceptance: { candidateDigest: 'original' } }, author: 'human', at: 1 };
    const original = acceptanceWakeFromEvent(event);
    expect(original).toMatchObject({ seq: 1, chainId: 'chain-a', kind: 'acceptance/passed' });
    expect(original.eventDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(acceptanceWakeFromEvent(JSON.parse(JSON.stringify(event)) as KanbanEvent)).toEqual(original);
    expect(acceptanceWakeFromEvent({ at: 1, author: 'human', payload: { acceptance: { candidateDigest: 'original' } },
      kind: 'acceptance/passed', taskId: null, chainId: 'chain-a', seq: 1 })).toEqual(original);
    expect(acceptanceWakeFromEvent({ ...event, author: 'system' }).eventDigest).not.toBe(original.eventDigest);
    expect(acceptanceWakeFromEvent({ ...event, payload: { acceptance: { candidateDigest: 'new' } } }).eventDigest)
      .not.toBe(original.eventDigest);
    expect(() => acceptanceWakeFromEvent({ ...event, kind: 'task/completed' })).toThrow();
  });

  it('does not acknowledge a different event that reused the same sequence and chain', () => {
    const journal = new AcceptanceWakeJournal(path);
    const oldEvent = { ...first, eventDigest: 'a'.repeat(64) };
    const newEvent = { ...first, eventDigest: 'b'.repeat(64) };
    journal.record(1, [newEvent]);
    journal.acknowledge([oldEvent]);
    expect(journal.read().pending).toEqual([newEvent]);
  });

  it('reads legacy cursor without inventing pending events', () => {
    writeFileSync(path, '{"lastSeq":17}');
    const journal = new AcceptanceWakeJournal(path);
    expect(journal.read()).toEqual({ lastSeq: 17, pending: [] });
    expect(readFileSync(path, 'utf8')).toBe('{"lastSeq":17}');
    journal.record(18, [{ ...first, seq: 18 }]);
    expect(journal.read()).toEqual({ lastSeq: 18, pending: [{ ...first, seq: 18 }] });
  });

  it.each([
    '{', '{}', '{"lastSeq":-2}', '{"lastSeq":1.5}', '{"lastSeq":1,"pending":null}',
    '{"lastSeq":1,"pending":[{"seq":2,"chainId":"a","kind":"acceptance/passed"}]}',
    '{"lastSeq":1,"pending":[{"seq":1,"chainId":"","kind":"acceptance/passed"}]}',
    '{"lastSeq":1,"pending":[{"seq":1,"chainId":"a","kind":"task/completed"}]}',
    '{"lastSeq":1,"pending":[{"seq":1,"chainId":"a","kind":"acceptance/passed"},{"seq":1,"chainId":"b","kind":"acceptance/failed"}]}',
  ])('rejects corrupt persisted state without overwriting it: %s', raw => {
    writeFileSync(path, raw);
    const journal = new AcceptanceWakeJournal(path);
    expect(() => journal.read()).toThrow();
    expect(() => journal.record(4, [other])).toThrow();
    expect(readFileSync(path, 'utf8')).toBe(raw);
  });

  it('rejects invalid inputs and conflicting event identities without changing state', () => {
    const journal = new AcceptanceWakeJournal(path);
    journal.record(1, [first]);
    const before = readFileSync(path, 'utf8');
    expect(() => journal.record(0, [next])).toThrow();
    expect(() => journal.record(2, [{ ...first, chainId: 'chain-b' }])).toThrow();
    expect(() => journal.acknowledge([{ ...first, seq: -1 }])).toThrow();
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  it('preserves committed state when atomic rename fails', () => {
    const journal = new AcceptanceWakeJournal(path);
    journal.record(1, [first]);
    const before = readFileSync(path, 'utf8');
    faults.rename = true;
    try {
      expect(() => journal.record(2, [next])).toThrow('injected rename failure');
    } finally {
      faults.rename = false;
    }
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(journal.read()).toEqual({ lastSeq: 1, pending: [first] });
  });

  it('propagates read and write errors without treating them as empty state', () => {
    mkdirSync(path);
    const unreadable = new AcceptanceWakeJournal(path);
    expect(() => unreadable.read()).toThrow();
    expect(() => unreadable.record(1, [first])).toThrow();
    const missingParent = new AcceptanceWakeJournal(join(dir, 'missing', 'state.json'));
    expect(() => missingParent.record(1, [first])).toThrow();
    expect(missingParent.read()).toEqual({ lastSeq: -1, pending: [] });
  });
});
