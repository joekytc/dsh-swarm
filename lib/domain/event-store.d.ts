import type { KanbanEvent } from './types.js';
export interface EventStore {
    append(ev: Omit<KanbanEvent, 'seq'>): Promise<KanbanEvent>;
    /** Persist all events as one visible batch or leave the existing log untouched. */
    appendBatch(events: Omit<KanbanEvent, 'seq'>[]): Promise<KanbanEvent[]>;
    readAll(): Promise<KanbanEvent[]>;
    readAllSync(): KanbanEvent[];
    readSince(seq: number): Promise<KanbanEvent[]>;
    /** 物理移除匹配事件行；保留其余事件原 seq（空洞不回收，外部游标引用的 seq 不静默错位）。
     *  原子写：先写同目录临时文件再 rename 覆盖；覆盖前把当前文件备份为 .bak（单份覆盖式轮换）。 */
    purge?(predicate: (ev: KanbanEvent) => boolean): Promise<number>;
}
/** JSONL 事件存储：追加即持久化；batch 通过同目录 rename 提交；重启回放由 readAll 提供。 */
export declare class FileEventStore implements EventStore {
    private readonly file;
    constructor(dir: string);
    append(ev: Omit<KanbanEvent, 'seq'>): Promise<KanbanEvent>;
    appendBatch(events: Omit<KanbanEvent, 'seq'>[]): Promise<KanbanEvent[]>;
    /** Batch commit point: same-directory rename exposes either the old log or the complete replacement. */
    protected commitBatch(tempPath: string, contents: string): void;
    readAll(): Promise<KanbanEvent[]>;
    readAllSync(): KanbanEvent[];
    /** 损坏时把原文件转存为 .corrupt-<毫秒时间戳> 保留现场，再抛响亮错误；原文件保持原位不删，便于人工排查。 */
    private quarantineCorrupt;
    readSince(seq: number): Promise<KanbanEvent[]>;
    purge(predicate: (ev: KanbanEvent) => boolean): Promise<number>;
}
