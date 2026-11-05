import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
export function acceptanceWakeFromEvent(event) {
    if (event.kind !== 'acceptance/passed' && event.kind !== 'acceptance/failed') {
        throw new Error('Event is not an acceptance outcome');
    }
    const canonical = JSON.stringify(event, (_key, value) => {
        if (typeof value !== 'object' || value === null || Array.isArray(value))
            return value;
        return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    });
    return parseWake({ seq: event.seq, chainId: event.chainId, kind: event.kind,
        eventDigest: createHash('sha256').update(canonical).digest('hex') });
}
function isObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function parseWake(value) {
    if (!isObject(value) || Object.keys(value).some(key => !['seq', 'chainId', 'kind', 'eventDigest'].includes(key))
        || !Number.isSafeInteger(value.seq) || value.seq < 0
        || typeof value.chainId !== 'string' || !value.chainId.trim()
        || typeof value.eventDigest !== 'string' || !/^[0-9a-f]{64}$/.test(value.eventDigest)
        || (value.kind !== 'acceptance/passed' && value.kind !== 'acceptance/failed')) {
        throw new Error('Invalid acceptance wake identity');
    }
    return { seq: value.seq, chainId: value.chainId, kind: value.kind, eventDigest: value.eventDigest };
}
function parseState(value) {
    if (!isObject(value) || Object.keys(value).some(key => !['lastSeq', 'pending'].includes(key))
        || !Number.isSafeInteger(value.lastSeq) || value.lastSeq < -1
        || ('pending' in value && !Array.isArray(value.pending))) {
        throw new Error('Invalid acceptance wake state');
    }
    const lastSeq = value.lastSeq;
    const pending = (value.pending ?? []).map(parseWake);
    const seen = new Set();
    for (const wake of pending) {
        if (wake.seq > lastSeq || seen.has(wake.seq))
            throw new Error('Invalid acceptance wake sequence');
        seen.add(wake.seq);
    }
    return { lastSeq, pending };
}
function sameWake(a, b) {
    return a.seq === b.seq && a.chainId === b.chainId && a.kind === b.kind && a.eventDigest === b.eventDigest;
}
/**
 * Synchronous operations serialize on one JavaScript thread. Every shared
 * stateFile requires one writer across processes and worker threads: rename is not CAS.
 * Atomic rename prevents partial JSON visibility; it does not guarantee power-loss durability.
 */
export class AcceptanceWakeJournal {
    stateFile;
    constructor(stateFile) {
        if (typeof stateFile !== 'string' || !stateFile.trim())
            throw new Error('stateFile is required');
        this.stateFile = stateFile;
    }
    read() {
        let raw;
        try {
            raw = readFileSync(this.stateFile, 'utf8');
        }
        catch (error) {
            if (error.code === 'ENOENT')
                return { lastSeq: -1, pending: [] };
            throw error;
        }
        return parseState(JSON.parse(raw));
    }
    record(lastSeq, entries) {
        if (!Number.isSafeInteger(lastSeq) || lastSeq < -1 || !Array.isArray(entries)) {
            throw new Error('Invalid acceptance wake update');
        }
        const additions = entries.map(parseWake);
        if (additions.some(entry => entry.seq > lastSeq))
            throw new Error('Wake exceeds scan cursor');
        const state = this.read();
        for (const entry of additions) {
            const existing = state.pending.find(wake => wake.seq === entry.seq);
            if (existing && !sameWake(existing, entry))
                throw new Error('Conflicting acceptance wake sequence');
            if (!existing)
                state.pending.push(entry);
        }
        state.lastSeq = Math.max(state.lastSeq, lastSeq);
        return this.write(state);
    }
    acknowledge(entries) {
        if (!Array.isArray(entries))
            throw new Error('Invalid acceptance wake acknowledgement');
        const acknowledgements = entries.map(parseWake);
        const state = this.read();
        state.pending = state.pending.filter(wake => !acknowledgements.some(entry => sameWake(wake, entry)));
        return this.write(state);
    }
    write(state) {
        const valid = parseState(state);
        const temp = `${this.stateFile}.${randomUUID()}.tmp`;
        let created = false;
        try {
            writeFileSync(temp, JSON.stringify(valid), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
            created = true;
            parseState(JSON.parse(readFileSync(temp, 'utf8')));
            renameSync(temp, this.stateFile);
            created = false;
            return this.read();
        }
        finally {
            if (created)
                unlinkSync(temp);
        }
    }
}
