import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { KanbanEvent } from './types.js';

export interface EventStore {
  append(ev: Omit<KanbanEvent, 'seq'>): Promise<KanbanEvent>;
  readAll(): Promise<KanbanEvent[]>;
  readAllSync(): KanbanEvent[]; // 服务构造时同步重投影用
  readSince(seq: number): Promise<KanbanEvent[]>;
  /** 物理移除匹配事件行并重排 seq（整链硬删除用；不可恢复）。 */
  purge?(predicate: (ev: KanbanEvent) => boolean): Promise<number>;
}

/** JSONL 事件存储：追加即持久化；重启回放由 readAll 提供。 */
export class FileEventStore implements EventStore {
  private readonly file: string;
  private seq = 0;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, 'events.jsonl');
    // 启动即校验事件流可解析：文件不存在（首次运行）或为空属合法；
    // 损坏时转存现场并抛错，避免以静默空看板启动。
    this.readAllSync();
  }

  async append(ev: Omit<KanbanEvent, 'seq'>): Promise<KanbanEvent> {
    // seq 每次从文件尾行重读分配（跨进程安全，多 dsh 实例并发追加时 seq 唯一）；
    // appendFileSync 单行 JSONL 追加在 POSIX 上原子（行 < 4KB，无锁无残留）。
    const all = this.readAllSync();
    const seq = all.length > 0 ? all[all.length - 1]!.seq + 1 : 0;
    const full: KanbanEvent = { ...ev, seq };
    const line = JSON.stringify(full) + '\n';
    appendFileSync(this.file, line);
    return full;
  }

  async readAll(): Promise<KanbanEvent[]> {
    return this.readAllSync();
  }

  readAllSync(): KanbanEvent[] {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; // 首次运行文件不存在属合法
      throw this.quarantineCorrupt(error); // 其他 IO 错误同样响亮失败，不吞成空看板
    }
    try {
      return text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as KanbanEvent);
    } catch (error) {
      throw this.quarantineCorrupt(error);
    }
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

  async readSince(seq: number): Promise<KanbanEvent[]> {
    const all = await this.readAll();
    return all.filter((e) => e.seq >= seq);
  }

  async purge(predicate: (ev: KanbanEvent) => boolean): Promise<number> {
    const all = this.readAllSync();
    const kept = all.filter((e) => !predicate(e)).map((e, i) => ({ ...e, seq: i }));
    writeFileSync(this.file, kept.map((e) => JSON.stringify(e)).join('\n') + (kept.length > 0 ? '\n' : ''));
    this.seq = kept.length;
    return all.length - kept.length;
  }
}
