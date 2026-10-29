import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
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
  private readCursor(): { dev: number; ino: number } | null {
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
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()
      || directoryStat.dev !== (value as { dev: number }).dev
      || directoryStat.ino !== (value as { ino: number }).ino
      || !existsSync(this.head)) {
      throw new Error('[runner-scan-pending-corrupt] Planning journal directory or head changed after cursor initialization');
    }
    return { dev: directoryStat.dev, ino: directoryStat.ino };
  }
  private assertCursorContinuity(): void {
    const cursor = this.readCursor();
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
      const prior = this.readCursor();
      if (!prior || prior.dev !== value.dev || prior.ino !== value.ino) {
        throw new Error('[runner-scan-pending-corrupt] Trusted planning cursor initialization conflicted');
      }
    }
    this.cursorInitialized = true;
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
      return events;
    }
    if (canonicalDigest(head) !== canonicalDigest(actual)) throw new Error('[runner-scan-pending-corrupt] Planning journal does not match its expected head');
    projectPlanningJournal(events);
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
