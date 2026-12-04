import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
/** JSONL 事件存储：追加即持久化；batch 通过同目录 rename 提交；重启回放由 readAll 提供。 */
export class FileEventStore {
    file;
    coordinationKey;
    constructor(dir) {
        mkdirSync(dir, { recursive: true });
        this.file = join(dir, 'events.jsonl');
        this.coordinationKey = resolve(realpathSync(dir), 'events.jsonl');
        // 启动即校验事件流可解析：文件不存在（首次运行）或为空属合法；
        // 损坏时转存现场并抛错，避免以静默空看板启动。
        this.readAllSync();
    }
    async append(ev) {
        // seq 每次从文件尾行重读分配：单实例串行追加安全；多进程并发追加同一事件日志不保证
        // seq 唯一（两个独立 OS 进程可能读到同一尾行而撞号）——部署约束为单实例单事件日志
        // （见 AGENTS.md：禁止开第二个实例）。
        // appendFileSync 单行 JSONL 追加在 POSIX 上原子（行 < 4KB，无锁无残留）。
        const all = this.readAllSync();
        const seq = all.length > 0 ? all[all.length - 1].seq + 1 : 0;
        const full = { ...ev, seq };
        const line = JSON.stringify(full) + '\n';
        appendFileSync(this.file, line);
        return full;
    }
    async appendBatch(events) {
        if (events.length === 0)
            return [];
        const all = this.readAllSync();
        const firstSeq = all.length > 0 ? all[all.length - 1].seq + 1 : 0;
        const full = events.map((event, index) => ({ ...event, seq: firstSeq + index }));
        const contents = [...all, ...full].map((event) => JSON.stringify(event)).join('\n') + '\n';
        const temp = this.file + '.tmp';
        try {
            this.commitBatch(temp, contents);
        }
        catch (error) {
            try {
                unlinkSync(temp);
            }
            catch { /* keep the original commit error */ }
            throw error;
        }
        return full;
    }
    /** Batch commit point: same-directory rename exposes either the old log or the complete replacement. */
    commitBatch(tempPath, contents) {
        writeFileSync(tempPath, contents, 'utf8');
        renameSync(tempPath, this.file);
    }
    async readAll() {
        return this.readAllSync();
    }
    readAllSync() {
        let text;
        try {
            text = readFileSync(this.file, 'utf8');
        }
        catch (error) {
            if (error.code === 'ENOENT')
                return []; // 首次运行文件不存在属合法
            throw this.quarantineCorrupt(error); // 其他 IO 错误同样响亮失败，不吞成空看板
        }
        try {
            return text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
        }
        catch (error) {
            throw this.quarantineCorrupt(error);
        }
    }
    /** 损坏时把原文件转存为 .corrupt-<毫秒时间戳> 保留现场，再抛响亮错误；原文件保持原位不删，便于人工排查。 */
    quarantineCorrupt(cause) {
        let saved = '';
        try {
            saved = `${this.file}.corrupt-${Date.now()}`;
            copyFileSync(this.file, saved);
        }
        catch {
            saved = ''; // 转存失败不掩盖原始错误
        }
        const where = saved ? `，已转存现场到 ${saved}` : '（转存现场失败）';
        return new Error(`事件流 ${this.file} 损坏或不可读，拒绝以空看板启动${where}`, { cause });
    }
    async readSince(seq) {
        const all = await this.readAll();
        return all.filter((e) => e.seq >= seq);
    }
    async purge(predicate) {
        const all = this.readAllSync();
        // 不重排 seq：保留其余事件原编号（空洞不回收），外部持久化游标引用的 seq 不静默错位。
        const kept = all.filter((e) => !predicate(e));
        // 原子写：先写同目录临时文件再 rename 覆盖，写入中途崩溃不会截断事件流；
        // 覆盖前备份当前文件为 .bak（单份覆盖式轮换）。
        const tmp = this.file + '.tmp';
        const bak = this.file + '.bak';
        writeFileSync(tmp, kept.map((e) => JSON.stringify(e)).join('\n') + (kept.length > 0 ? '\n' : ''));
        if (existsSync(this.file))
            copyFileSync(this.file, bak);
        renameSync(tmp, this.file);
        return all.length - kept.length;
    }
}
