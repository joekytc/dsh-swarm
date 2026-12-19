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
export interface EventStore<E extends {
    seq: number;
} = KanbanEvent> {
    readonly coordinationKey?: string;
    withExclusive?<T>(operation: () => Promise<T>): Promise<T>;
    append(ev: Omit<E, 'seq'>): Promise<E>;
    /** Persist all events as one visible batch or leave the existing log untouched. */
    appendBatch(events: Omit<E, 'seq'>[]): Promise<E[]>;
    readAll(): Promise<E[]>;
    readAllSync(): E[];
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
export declare class FileEventStore<E extends {
    seq: number;
} = KanbanEvent> implements EventStore<E> {
    private readonly file;
    readonly coordinationKey: string;
    private readonly lockFile;
    /** 已消费到的字节偏移；增量读取从这里续读。 */
    private cursor;
    /** 已消费的最后一条事件 seq；追加时据此分配下一号。 */
    private lastSeq;
    private observedFile;
    private verifiedFile;
    private prefixUnchanged;
    constructor(dir: string);
    withExclusive<T>(operation: () => Promise<T>): Promise<T>;
    private reclaimStaleLock;
    append(ev: Omit<E, 'seq'>): Promise<E>;
    appendBatch(events: Omit<E, 'seq'>[]): Promise<E[]>;
    /** Batch commit point: same-directory rename exposes either the old log or the complete replacement. */
    protected commitBatch(tempPath: string, contents: string): void;
    readAll(): Promise<E[]>;
    readAllSync(): E[];
    consumedOffset(): number;
    /**
     * 增量读取：只解析 offset 之后追加的字节。日志被裁剪、重写或末行未写完时
     * 返回 kind='full'（全量事件），由调用方重新投影——不猜、不补、不丢事件。
     */
    readAppendedSince(offset: number): EventTail<E>;
    /** 偏移必须落在行尾换行之后，否则说明文件被重写过。 */
    private byteIsLineBreak;
    private fullTail;
    /** 损坏时把原文件转存为 .corrupt-<毫秒时间戳> 保留现场，再抛响亮错误；原文件保持原位不删，便于人工排查。 */
    private quarantineCorrupt;
    readSince(seq: number): Promise<E[]>;
    purge(predicate: (ev: E) => boolean): Promise<number>;
}
