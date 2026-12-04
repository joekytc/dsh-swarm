import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import type { KanbanEvent } from '../domain/types.js';

export interface AcceptanceWake {
  seq: number;
  chainId: string;
  kind: 'acceptance/passed' | 'acceptance/failed';
  eventDigest: string;
}

export function acceptanceWakeFromEvent(event: KanbanEvent): AcceptanceWake {
  if (event.kind !== 'acceptance/passed' && event.kind !== 'acceptance/failed') {
    throw new Error('Event is not an acceptance outcome');
  }
  const canonical = JSON.stringify(event, (_key, value: unknown) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
  return parseWake({ seq: event.seq, chainId: event.chainId, kind: event.kind,
    eventDigest: createHash('sha256').update(canonical).digest('hex') });
}

export interface AcceptanceWakeState {
  lastSeq: number;
  pending: AcceptanceWake[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseWake(value: unknown): AcceptanceWake {
  if (!isObject(value) || Object.keys(value).some(key => !['seq', 'chainId', 'kind', 'eventDigest'].includes(key))
    || !Number.isSafeInteger(value.seq) || (value.seq as number) < 0
    || typeof value.chainId !== 'string' || !value.chainId.trim()
    || typeof value.eventDigest !== 'string' || !/^[0-9a-f]{64}$/.test(value.eventDigest)
    || (value.kind !== 'acceptance/passed' && value.kind !== 'acceptance/failed')) {
    throw new Error('Invalid acceptance wake identity');
  }
  return { seq: value.seq as number, chainId: value.chainId, kind: value.kind, eventDigest: value.eventDigest };
}

function parseState(value: unknown): AcceptanceWakeState {
  if (!isObject(value) || Object.keys(value).some(key => !['lastSeq', 'pending'].includes(key))
    || !Number.isSafeInteger(value.lastSeq) || (value.lastSeq as number) < -1
    || ('pending' in value && !Array.isArray(value.pending))) {
    throw new Error('Invalid acceptance wake state');
  }
  const lastSeq = value.lastSeq as number;
  const pending = ((value.pending ?? []) as unknown[]).map(parseWake);
  const seen = new Set<number>();
  for (const wake of pending) {
    if (wake.seq > lastSeq || seen.has(wake.seq)) throw new Error('Invalid acceptance wake sequence');
    seen.add(wake.seq);
  }
  return { lastSeq, pending };
}

function sameWake(a: AcceptanceWake, b: AcceptanceWake): boolean {
  return a.seq === b.seq && a.chainId === b.chainId && a.kind === b.kind && a.eventDigest === b.eventDigest;
}

/**
 * Synchronous operations serialize on one JavaScript thread. Every shared
 * stateFile requires one writer across processes and worker threads: rename is not CAS.
 * Atomic rename prevents partial JSON visibility; it does not guarantee power-loss durability.
 */
export class AcceptanceWakeJournal {
  private readonly stateFile: string;

  constructor(stateFile: string) {
    if (typeof stateFile !== 'string' || !stateFile.trim()) throw new Error('stateFile is required');
    this.stateFile = stateFile;
  }

  read(): AcceptanceWakeState {
    let raw: string;
    try {
      raw = readFileSync(this.stateFile, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { lastSeq: -1, pending: [] };
      throw error;
    }
    return parseState(JSON.parse(raw) as unknown);
  }

  record(lastSeq: number, entries: readonly AcceptanceWake[]): AcceptanceWakeState {
    if (!Number.isSafeInteger(lastSeq) || lastSeq < -1 || !Array.isArray(entries)) {
      throw new Error('Invalid acceptance wake update');
    }
    const additions = entries.map(parseWake);
    if (additions.some(entry => entry.seq > lastSeq)) throw new Error('Wake exceeds scan cursor');
    const state = this.read();
    for (const entry of additions) {
      const existing = state.pending.find(wake => wake.seq === entry.seq);
      if (existing && !sameWake(existing, entry)) throw new Error('Conflicting acceptance wake sequence');
      if (!existing) state.pending.push(entry);
    }
    state.lastSeq = Math.max(state.lastSeq, lastSeq);
    return this.write(state);
  }

  acknowledge(entries: readonly AcceptanceWake[]): AcceptanceWakeState {
    if (!Array.isArray(entries)) throw new Error('Invalid acceptance wake acknowledgement');
    const acknowledgements = entries.map(parseWake);
    const state = this.read();
    state.pending = state.pending.filter(wake => !acknowledgements.some(entry => sameWake(wake, entry)));
    return this.write(state);
  }

  private write(state: AcceptanceWakeState): AcceptanceWakeState {
    const valid = parseState(state);
    const temp = `${this.stateFile}.${randomUUID()}.tmp`;
    let created = false;
    try {
      writeFileSync(temp, JSON.stringify(valid), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      created = true;
      parseState(JSON.parse(readFileSync(temp, 'utf8')) as unknown);
      renameSync(temp, this.stateFile);
      created = false;
      return this.read();
    } finally {
      if (created) unlinkSync(temp);
    }
  }
}
