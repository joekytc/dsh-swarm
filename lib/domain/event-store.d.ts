import type { KanbanEvent } from './types.js';
export interface EventStore<E extends {
    seq: number;
} = KanbanEvent> {
    readonly coordinationKey?: string;
    append(ev: Omit<E, 'seq'>): Promise<E>;
    /** Persist all events as one visible batch or leave the existing log untouched. */
    appendBatch(events: Omit<E, 'seq'>[]): Promise<E[]>;
    readAll(): Promise<E[]>;
    readAllSync(): E[];
    readSince(seq: number): Promise<E[]>;
    /** 物理移除匹配事件行；保留其余事件原 seq（空洞不回收，外部游标引用的 seq 不静默错位）。
     *  原子写：先写同目录临时文件再 rename 覆盖；覆盖前把当前文件备份为 .bak（单份覆盖式轮换）。 */
    purge?(predicate: (ev: E) => boolean): Promise<number>;
}
/** JSONL 事件存储：追加即持久化；batch 通过同目录 rename 提交；重启回放由 readAll 提供。 */
export declare class FileEventStore<E extends {
    seq: number;
} = KanbanEvent> implements EventStore<E> {
    private readonly file;
    readonly coordinationKey: string;
    constructor(dir: string);
    append(ev: Omit<E, 'seq'>): Promise<E>;
    appendBatch(events: Omit<E, 'seq'>[]): Promise<E[]>;
    /** Batch commit point: same-directory rename exposes either the old log or the complete replacement. */
    protected commitBatch(tempPath: string, contents: string): void;
    readAll(): Promise<E[]>;
    readAllSync(): E[];
    /** 损坏时把原文件转存为 .corrupt-<毫秒时间戳> 保留现场，再抛响亮错误；原文件保持原位不删，便于人工排查。 */
    private quarantineCorrupt;
    readSince(seq: number): Promise<E[]>;
    purge(predicate: (ev: E) => boolean): Promise<number>;
}
