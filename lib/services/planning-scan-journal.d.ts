import { type EventStore } from '../domain/event-store.js';
import { type PlanningJournalEvent } from '../domain/planning-journal.js';
/** A retained expected head makes missing/truncated/rewritten journal data fail closed.
 * A transition retains both exact heads before append. Recovery accepts only the
 * complete old or new log, then finalizes that head; no partial history is accepted.
 * A parent-directory cursor detects loss or replacement of the entire journal directory.
 * Erasing both the cursor and journal is outside this local integrity guarantee. */
export declare class PlanningScanJournal implements EventStore<PlanningJournalEvent> {
    private readonly store;
    private readonly directory;
    private readonly head;
    private readonly cursor;
    private cursorInitialized;
    /** Device number observed for the journal directory while it differs from the device
     * recorded in the cursor. The cursor is refreshed only after the journal log has been
     * verified against its expected head, so a drifted device never widens what is trusted. */
    private pendingDeviceSync;
    constructor(dir: string);
    /** Reads the trusted cursor and compares it with the journal directory.
     *  The directory identity is pinned by the inode. The device number records which mount
     *  reached the directory and may change without the directory itself changing, so a
     *  device difference alone is drift rather than identity loss.
     *  A changed inode, a missing head, or a non-regular directory still fails closed. */
    private readCursor;
    private assertCursorContinuity;
    private writeCursor;
    /** Adopts the currently observed device number for the journal directory once the log has
     *  been verified against its expected head. The cursor file is replaced atomically, so an
     *  interrupted refresh leaves either the previous or the refreshed cursor behind. */
    private syncCursorDevice;
    private summary;
    private writeHeadValue;
    private writeHead;
    readAllSync(): PlanningJournalEvent[];
    readAll(): Promise<PlanningJournalEvent[]>;
    readSince(seq: number): Promise<PlanningJournalEvent[]>;
    append(event: Omit<PlanningJournalEvent, 'seq'>): Promise<PlanningJournalEvent>;
    appendBatch(inputs: Omit<PlanningJournalEvent, 'seq'>[]): Promise<PlanningJournalEvent[]>;
}
