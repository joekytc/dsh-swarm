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
    constructor(dir: string);
    private readCursor;
    private assertCursorContinuity;
    private writeCursor;
    private summary;
    private writeHeadValue;
    private writeHead;
    readAllSync(): PlanningJournalEvent[];
    readAll(): Promise<PlanningJournalEvent[]>;
    readSince(seq: number): Promise<PlanningJournalEvent[]>;
    append(event: Omit<PlanningJournalEvent, 'seq'>): Promise<PlanningJournalEvent>;
    appendBatch(inputs: Omit<PlanningJournalEvent, 'seq'>[]): Promise<PlanningJournalEvent[]>;
}
