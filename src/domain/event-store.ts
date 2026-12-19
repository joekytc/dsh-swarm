import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { KanbanEvent } from './types.js';

export interface EventTail<E> {
  /**
   * 'full' = 日志被重写或裁剪，事件列表不是旧列表的追加；
   * 调用方必须以这批全量事件重新投影，不能在旧状态上增量叠加。
   * 'tail' = 旧列表的追加，可增量应用。
   */
  kind: 'tail' | 'full';
  events: E[];
  /** 已消费到的字节偏移；下次增量读取从这里续读。 */
  offset: number;
}

export interface EventStore<E extends { seq: number } = KanbanEvent> {
  readonly coordinationKey?: string;
  withExclusive?<T>(operation: () => Promise<T>): Promise<T>;
  append(ev: Omit<E, 'seq'>): Promise<E>;
  /** Persist all events as one visible batch or leave the existing log untouched. */
  appendBatch(events: Omit<E, 'seq'>[]): Promise<E[]>;
  readAll(): Promise<E[]>;
  readAllSync(): E[]; // 服务构造时同步重投影用
  readSince(seq: number): Promise<E[]>;
  /**
   * 增量读取（可选能力）：返回 offset 之后追加的事件。
   * 不支持增量的实现留空，调用方退回全量读取。
   */
  readAppendedSince?(offset: number): EventTail<E>;
  /** 已消费字节偏移（可选能力）：全量读取后用于接续增量读取。 */
  consumedOffset?(): number;
  /** 物理移除匹配事件行；保留其余事件原 seq（空洞不回收，外部游标引用的 seq 不静默错位）。
   *  原子写：先写同目录临时文件再 rename 覆盖；覆盖前把当前文件备份为 .bak（单份覆盖式轮换）。 */
  purge?(predicate: (ev: E) => boolean): Promise<number>;
}

/** JSONL 事件存储：追加即持久化；batch 通过同目录 rename 提交；重启回放由 readAll 提供。 */
export class FileEventStore<E extends { seq: number } = KanbanEvent> implements EventStore<E> {
  private readonly file: string;
  readonly coordinationKey: string;
  private readonly lockFile: string;
  /** 已消费到的字节偏移；增量读取从这里续读。 */
  private cursor = 0;
  /** 已消费的最后一条事件 seq；追加时据此分配下一号。 */
  private lastSeq = -1;
  private observedFile: { dev: number; ino: number; size: number; mtimeMs: number } | null = null;
  private verifiedFile: ReturnType<typeof statSync> | null = null;

  private prefixUnchanged(): boolean {
    const prior = this.verifiedFile;
    if (!prior) return false;
    const current = statSync(this.file, { throwIfNoEntry: false });
    return !!current && current.dev === prior.dev && current.ino === prior.ino
      && current.size === this.cursor && current.size === prior.size
      && current.mtimeMs === prior.mtimeMs && current.ctimeMs === prior.ctimeMs;
  }

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, 'events.jsonl');
    this.coordinationKey = resolve(realpathSync(dir), 'events.jsonl');
    this.lockFile = this.coordinationKey + '.lock';
    // 启动即校验事件流可解析：文件不存在（首次运行）或为空属合法；
    // 损坏时转存现场并抛错，避免以静默空看板启动。
    this.readAllSync();
  }

  async withExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + 30_000;
    let fd: number | null = null;
    let holderPid: number | null = null;
    while (fd === null) {
      try {
        fd = openSync(this.lockFile, 'wx');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        holderPid = this.reclaimStaleLock();
        if (Date.now() >= deadline) {
          throw new Error('event store exclusive lock timeout after 30000 ms; holder pid ' + (holderPid ?? 'unknown'));
        }
        await new Promise(resolveDelay => setTimeout(resolveDelay, 25));
      }
    }
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }));
      return await operation();
    } finally {
      try { closeSync(fd); } finally {
        try { unlinkSync(this.lockFile); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
    }
  }

  private reclaimStaleLock(): number | null {
    const guardPath = this.lockFile + '.reclaim';
    let guard: number;
    try { guard = openSync(guardPath, 'wx'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null;
      throw error;
    }
    try {
      const lock = JSON.parse(readFileSync(this.lockFile, 'utf8')) as { pid?: unknown; acquiredAt?: unknown };
      const pid = Number(lock.pid);
      const acquiredAt = Number(lock.acquiredAt);
      if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(acquiredAt)) return null;
      try { process.kill(pid, 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH' && Date.now() - acquiredAt > 30_000) {
          try { unlinkSync(this.lockFile); }
          catch (unlinkError) { if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkError; }
        }
      }
      return pid;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return null;
      throw error;
    } finally {
      closeSync(guard);
      unlinkSync(guardPath);
    }
  }

  async append(ev: Omit<E, 'seq'>): Promise<E> {
    // seq 每次从文件尾行重读分配：单实例串行追加安全；多进程并发追加同一事件日志不保证
    // seq 唯一（两个独立 OS 进程可能读到同一尾行而撞号）——部署约束为单实例单事件日志
    // （见 AGENTS.md：禁止开第二个实例）。
    // appendFileSync 单行 JSONL 追加在 POSIX 上原子（行 < 4KB，无锁无残留）。
    // 尾行 seq 用增量读取刷新（只读新增字节），不再为分配一个 seq 重放整份日志。
    const verified = this.prefixUnchanged();
    const tail = this.readAppendedSince(this.cursor);
    // 尾号取自刚读到的尾部事件：跨实例追加时内存里的 lastSeq 可能过期，
    // 直接用它会撞号（事件存储的 seq 唯一性契约）。
    const lastKnown = tail.events.length > 0
      ? tail.events[tail.events.length - 1]!.seq
      : (tail.kind === 'full' ? -1 : this.lastSeq);
    const seq = lastKnown + 1;
    const full = { ...ev, seq } as E;
    const line = JSON.stringify(full) + '\n';
    appendFileSync(this.file, line);
    this.cursor = tail.offset + Buffer.byteLength(line, 'utf8');
    this.lastSeq = seq;
    this.verifiedFile = verified || tail.kind === 'full' ? statSync(this.file) : null;
    return full;
  }

  async appendBatch(events: Omit<E, 'seq'>[]): Promise<E[]> {
    if (events.length === 0) return [];
    if (!this.prefixUnchanged()) this.readAllSync();
    const firstSeq = this.lastSeq + 1;
    const full = events.map((event, index) => ({ ...event, seq: firstSeq + index }) as E);
    const separator = this.cursor && !this.byteIsLineBreak(this.cursor - 1) ? '\n' : '';
    const contents = separator + full.map((event) => JSON.stringify(event)).join('\n') + '\n';
    const temp = this.file + '.tmp';
    try {
      this.commitBatch(temp, contents);
      const committed = statSync(this.file);
      this.verifiedFile = this.observedFile = committed;
      this.cursor = committed.size;
    } catch (error) {
      try { unlinkSync(temp); } catch { /* keep the original commit error */ }
      throw error;
    }
    this.lastSeq = full[full.length - 1]!.seq;
    return full;
  }

  /** Batch commit point: same-directory rename exposes either the old log or the complete replacement. */
  protected commitBatch(tempPath: string, contents: string): void {
    if (this.cursor > 0) {
      copyFileSync(this.file, tempPath);
      appendFileSync(tempPath, contents, 'utf8');
    } else {
      writeFileSync(tempPath, contents, 'utf8');
    }
    renameSync(tempPath, this.file);
  }

  async readAll(): Promise<E[]> {
    return this.readAllSync();
  }

  readAllSync(): E[] {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.cursor = 0;
        this.lastSeq = -1;
        this.observedFile = null;
        this.verifiedFile = null;
        return []; // 首次运行文件不存在属合法
      }
      throw this.quarantineCorrupt(error); // 其他 IO 错误同样响亮失败，不吞成空看板
    }
    try {
      const events = text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as E);
      this.cursor = Buffer.byteLength(text, 'utf8');
      this.lastSeq = events.length > 0 ? events[events.length - 1]!.seq : -1;
      this.verifiedFile = this.observedFile = statSync(this.file);
      return events;
    } catch (error) {
      throw this.quarantineCorrupt(error);
    }
  }

  consumedOffset(): number {
    return this.cursor;
  }

  /**
   * 增量读取：只解析 offset 之后追加的字节。日志被裁剪、重写或末行未写完时
   * 返回 kind='full'（全量事件），由调用方重新投影——不猜、不补、不丢事件。
   */
  readAppendedSince(offset: number): EventTail<E> {
    let current: ReturnType<typeof statSync>;
    try {
      current = statSync(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { kind: 'full', events: this.readAllSync(), offset: this.cursor };
      }
      throw this.quarantineCorrupt(error);
    }
    const size = current.size;
    if (offset > 0 && this.observedFile && (current.dev !== this.observedFile.dev
      || current.ino !== this.observedFile.ino
      || (size === offset && current.mtimeMs !== this.observedFile.mtimeMs))) return this.fullTail();
    if (size < offset) return this.fullTail(); // 日志被裁剪/重写
    if (size === offset) return { kind: 'tail', events: [], offset };
    if (offset > 0 && !this.byteIsLineBreak(offset - 1)) return this.fullTail();
    const fd = openSync(this.file, 'r');
    try {
      const length = size - offset;
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, offset);
      const text = buffer.toString('utf8');
      if (!text.endsWith('\n')) return this.fullTail(); // 末行未写完：等下一次读取
      const events = text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as E);
      this.observedFile = current;
      return { kind: 'tail', events, offset: size };
    } catch {
      // 解析失败交回全量读取：按既有规则转存现场并抛错，不静默吞事件。
      return this.fullTail();
    } finally {
      closeSync(fd);
    }
  }

  /** 偏移必须落在行尾换行之后，否则说明文件被重写过。 */
  private byteIsLineBreak(index: number): boolean {
    const fd = openSync(this.file, 'r');
    try {
      const buffer = Buffer.alloc(1);
      readSync(fd, buffer, 0, 1, index);
      return buffer[0] === 0x0a;
    } finally {
      closeSync(fd);
    }
  }

  private fullTail(): EventTail<E> {
    const events = this.readAllSync();
    return { kind: 'full', events, offset: this.cursor };
  }

  /** 损坏时把原文件转存为 .corrupt-<毫秒时间戳> 保留现场，再抛响亮错误；原文件保持原位不删，便于人工排查。 */
  private quarantineCorrupt(cause: unknown): Error {
    let saved = '';
    try {
      saved = `${this.file}.corrupt-${Date.now()}`;
      copyFileSync(this.file, saved);
    } catch {
      saved = ''; // 转存失败不掩盖原始错误
    }
    const where = saved ? `，已转存现场到 ${saved}` : '（转存现场失败）';
    return new Error(`事件流 ${this.file} 损坏或不可读，拒绝以空看板启动${where}`, { cause });
  }

  async readSince(seq: number): Promise<E[]> {
    const all = await this.readAll();
    return all.filter((e) => e.seq >= seq);
  }

  async purge(predicate: (ev: E) => boolean): Promise<number> {
    const all = this.readAllSync();
    // 不重排 seq：保留其余事件原编号（空洞不回收），外部持久化游标引用的 seq 不静默错位。
    const kept = all.filter((e) => !predicate(e));
    // 原子写：先写同目录临时文件再 rename 覆盖，写入中途崩溃不会截断事件流；
    // 覆盖前备份当前文件为 .bak（单份覆盖式轮换）。
    const tmp = this.file + '.tmp';
    const bak = this.file + '.bak';
    writeFileSync(tmp, kept.map((e) => JSON.stringify(e)).join('\n') + (kept.length > 0 ? '\n' : ''));
    if (existsSync(this.file)) copyFileSync(this.file, bak);
    renameSync(tmp, this.file);
    return all.length - kept.length;
  }
}
