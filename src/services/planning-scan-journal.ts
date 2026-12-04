import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { FileEventStore, type EventStore } from '../domain/event-store.js';
import { canonicalDigest } from '../domain/execution-contract.js';
import { projectPlanningJournal, type PlanningJournalEvent } from '../domain/planning-journal.js';

/** A retained expected head makes missing/truncated/rewritten journal data fail closed.
 * A transition retains both exact heads before append. Recovery accepts only the
 * complete old or new log, then finalizes that head; no partial history is accepted.
 * A parent-directory cursor detects loss or replacement of the entire journal directory.
 * Erasing both the cursor and journal is outside this local integrity guarantee. */
export class PlanningScanJournal implements EventStore<PlanningJournalEvent> {
  private readonly store: FileEventStore<PlanningJournalEvent>;
  private readonly directory: string;
  private readonly head: string;
  private readonly cursor: string;
  private cursorInitialized = false;
  /** Device number observed for the journal directory while it differs from the device
   * recorded in the cursor. The cursor is refreshed only after the journal log has been
   * verified against its expected head, so a drifted device never widens what is trusted. */
  private pendingDeviceSync: number | null = null;
  constructor(dir: string) {
    this.directory = resolve(dir);
    this.head = join(this.directory, 'expected-head.json');
    this.cursor = join(dirname(this.directory), `${basename(this.directory)}.cursor.json`);
    const priorCursor = this.readCursor();
    if (priorCursor) this.cursorInitialized = true;
    else mkdirSync(this.directory, { recursive: true });
    const directoryStat = lstatSync(this.directory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
      throw new Error('[runner-scan-pending-corrupt] Planning journal path is not a regular directory');
    }
    const eventFile = join(this.directory, 'events.jsonl');
    if (!existsSync(this.head) && existsSync(eventFile)) throw new Error('[runner-scan-pending-corrupt] Planning journal head is missing');
    if (!existsSync(this.head)) this.writeHead([]);
    this.store = new FileEventStore<PlanningJournalEvent>(this.directory);
    this.readAllSync();
    if (!this.cursorInitialized) this.writeCursor();
  }
  /** Reads the trusted cursor and compares it with the journal directory.
   *  The directory identity is pinned by the inode. The device number records which mount
   *  reached the directory and may change without the directory itself changing, so a
   *  device difference alone is drift rather than identity loss.
   *  A changed inode, a missing head, or a non-regular directory still fails closed. */
  private readCursor(armDeviceSync = true): { recorded: { dev: number; ino: number }; observed: { dev: number; ino: number } } | null {
    let cursorStat;
    try { cursorStat = lstatSync(this.cursor); }
    catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return null;
      throw error;
    }
    if (!cursorStat.isFile() || cursorStat.isSymbolicLink()) {
      throw new Error('[runner-scan-pending-corrupt] Trusted planning cursor is not a regular file');
    }
    let value: unknown;
    try { value = JSON.parse(readFileSync(this.cursor, 'utf8')); }
    catch { throw new Error('[runner-scan-pending-corrupt] Trusted planning cursor is unreadable'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join(',') !== 'dev,directory,ino,version'
      || (value as { version?: unknown }).version !== 1
      || (value as { directory?: unknown }).directory !== this.directory
      || !Number.isSafeInteger((value as { dev?: unknown }).dev)
      || !Number.isSafeInteger((value as { ino?: unknown }).ino)) {
      throw new Error('[runner-scan-pending-corrupt] Trusted planning cursor has an invalid binding');
    }
    let directoryStat;
    try { directoryStat = lstatSync(this.directory); }
    catch { throw new Error('[runner-scan-pending-corrupt] Planning journal directory disappeared after cursor initialization'); }
    const recorded = { dev: (value as { dev: number }).dev, ino: (value as { ino: number }).ino };
    const observed = { dev: directoryStat.dev, ino: directoryStat.ino };
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()
      || observed.ino !== recorded.ino
      || !existsSync(this.head)) {
      throw new Error('[runner-scan-pending-corrupt] Planning journal directory or head changed after cursor initialization');
    }
    if (armDeviceSync && observed.dev !== recorded.dev) this.pendingDeviceSync = observed.dev;
    return { recorded, observed };
  }
  private assertCursorContinuity(): void {
    const cursor = this.readCursor(false);
    if (this.cursorInitialized && !cursor) {
      throw new Error('[runner-scan-pending-corrupt] Trusted planning cursor disappeared');
    }
    if (cursor) this.cursorInitialized = true;
  }
  private writeCursor(): void {
    const directoryStat = lstatSync(this.directory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
      throw new Error('[runner-scan-pending-corrupt] Planning journal directory is not a regular directory');
    }
    const value = { version: 1, directory: this.directory, dev: directoryStat.dev, ino: directoryStat.ino };
    try { writeFileSync(this.cursor, JSON.stringify(value), { flag: 'wx', mode: 0o600 }); }
    catch (error) {
      if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST')) throw error;
      // A cursor appeared concurrently: readCursor validates its recorded inode and the
      // retained head. A device difference is drift and is refreshed after verification.
      if (!this.readCursor()) {
        throw new Error('[runner-scan-pending-corrupt] Trusted planning cursor initialization conflicted');
      }
    }
    this.cursorInitialized = true;
  }
  /** Adopts the currently observed device number for the journal directory once the log has
   *  been verified against its expected head. The cursor file is replaced atomically, so an
   *  interrupted refresh leaves either the previous or the refreshed cursor behind. */
  private syncCursorDevice(): void {
    if (this.pendingDeviceSync === null) return;
    this.pendingDeviceSync = null;
    // Re-run the full cursor validation rather than a narrower read: the cursor may have
    // been replaced between the verification and the refresh, and only a cursor that still
    // carries the valid binding may be refreshed. The re-validation does not arm a
    // further device sync: this refresh already adopts the observed device.
    const cursor = this.readCursor(false);
    if (!cursor) throw new Error('[runner-scan-pending-corrupt] Trusted planning cursor disappeared');
    const recorded = cursor.recorded;
    const directoryStat = lstatSync(this.directory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()
      || directoryStat.ino !== recorded.ino) {
      throw new Error('[runner-scan-pending-corrupt] Planning journal directory changed before cursor refresh');
    }
    // The device may have drifted again while the journal was verified; the recorded
    // inode is what pins the identity, so the newest observed device is adopted.
    const temporary = this.cursor + '.tmp';
    try {
      writeFileSync(temporary, JSON.stringify({ version: 1, directory: this.directory, dev: directoryStat.dev, ino: directoryStat.ino }), { mode: 0o600 });
      renameSync(temporary, this.cursor);
    } catch (error) {
      try { unlinkSync(temporary); } catch { /* keep the original commit error */ }
      throw new Error(`[runner-scan-pending-corrupt] Trusted planning cursor could not be refreshed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  private summary(events: readonly PlanningJournalEvent[]) {
    return { length: events.length, digest: canonicalDigest(events) };
  }
  private writeHeadValue(head: unknown): void {
    const temporary = this.head + '.tmp';
    writeFileSync(temporary, JSON.stringify(head), { mode: 0o600 });
    renameSync(temporary, this.head);
  }
  private writeHead(events: readonly PlanningJournalEvent[]): void { this.writeHeadValue(this.summary(events)); }
  readAllSync(): PlanningJournalEvent[] {
    this.assertCursorContinuity();
    const events = this.store.readAllSync();
    let head: unknown;
    try { head = JSON.parse(readFileSync(this.head, 'utf8')); }
    catch { throw new Error('[runner-scan-pending-corrupt] Planning journal head is unreadable'); }
    const actual = this.summary(events);
    if (head && typeof head === 'object' && Object.keys(head).length === 2 && 'previous' in head && 'next' in head) {
      const transition = head as { previous: unknown; next: unknown };
      if (canonicalDigest(actual) !== canonicalDigest(transition.previous) && canonicalDigest(actual) !== canonicalDigest(transition.next)) {
        throw new Error('[runner-scan-pending-corrupt] Interrupted planning append matches neither retained head');
      }
      projectPlanningJournal(events);
      this.writeHead(events);
      this.syncCursorDevice();
      return events;
    }
    if (canonicalDigest(head) !== canonicalDigest(actual)) throw new Error('[runner-scan-pending-corrupt] Planning journal does not match its expected head');
    projectPlanningJournal(events);
    this.syncCursorDevice();
    return events;
  }
  async readAll(): Promise<PlanningJournalEvent[]> { return this.readAllSync(); }
  async readSince(seq: number): Promise<PlanningJournalEvent[]> { return this.readAllSync().filter(event => event.seq >= seq); }
  async append(event: Omit<PlanningJournalEvent, 'seq'>): Promise<PlanningJournalEvent> {
    const result = await this.appendBatch([event]);
    return result[0]!;
  }
  async appendBatch(inputs: Omit<PlanningJournalEvent, 'seq'>[]): Promise<PlanningJournalEvent[]> {
    const previous = this.readAllSync();
    const events = inputs.map((event, index) => ({ ...event, seq: previous.length + index }) as PlanningJournalEvent);
    const next = [...previous, ...events];
    projectPlanningJournal(next);
    this.writeHeadValue({ previous: this.summary(previous), next: this.summary(next) });
    const committed = await this.store.appendBatch(inputs);
    this.writeHead(next);
    return committed;
  }
}
