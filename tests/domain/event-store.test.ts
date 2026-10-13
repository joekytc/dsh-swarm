import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import type { KanbanEvent } from '../../src/domain/types.js';

function ev(seq: number): KanbanEvent {
  return { seq, chainId: 'ch_1', taskId: null, kind: 'chain/created', payload: {}, author: 'v', at: 1000 + seq };
}

describe('FileEventStore', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'kanban-ev-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('assigns monotonic seq and persists across reopen', async () => {
    const s1 = new FileEventStore(dir);
    await s1.append(ev(0)); // seq 忽略入参，由存储分配
    const got = await s1.append(ev(0));
    expect(got.seq).toBe(1);
    const s2 = new FileEventStore(dir);
    const all = await s2.readAll();
    expect(all).toHaveLength(2);
    expect(all[0].seq).toBe(0);
    expect(all[1].seq).toBe(1);
  });

  it('readSince returns only newer events', async () => {
    const s = new FileEventStore(dir);
    await s.append(ev(0)); await s.append(ev(0));
    const tail = await s.readSince(1);
    expect(tail.map(e => e.seq)).toEqual([1]);
  });
  it('purge removes matching lines and renumbers seq', async () => {
    const s = new FileEventStore(dir);
    await s.append({ ...ev(0), chainId: 'ch_a' });
    await s.append({ ...ev(0), chainId: 'ch_b' });
    await s.append({ ...ev(0), chainId: 'ch_a' });
    const removed = await s.purge((e) => e.chainId === 'ch_a');
    expect(removed).toBe(2);
    const all = await s.readAll();
    expect(all.map((e) => e.seq)).toEqual([0]);
    expect(all[0]!.chainId).toBe('ch_b');
    // 重开后 seq 续接重排后的尾
    const s2 = new FileEventStore(dir);
    const next = await s2.append({ ...ev(0), chainId: 'ch_c' });
    expect(next.seq).toBe(1);
  });

  it('readAllSync returns [] when file missing (first run)', () => {
    const s = new FileEventStore(dir);
    expect(s.readAllSync()).toEqual([]);
  });

  it('readAllSync fails loud on corrupted JSONL and preserves corrupt copy', async () => {
    const s = new FileEventStore(dir);
    await s.append(ev(0));
    // 模拟 IO/磁盘事故导致的部分损坏行
    const corrupt = readFileSync(join(dir, 'events.jsonl'), 'utf8') + '{broken json\n';
    writeFileSync(join(dir, 'events.jsonl'), corrupt);
    expect(() => s.readAllSync()).toThrow(/损坏或不可读/);
    // 现场保留：恰好一份 .corrupt-<时间戳> 副本，内容与损坏原文件一致；原文件未被删改
    const copies = readdirSync(dir).filter((f) => f.startsWith('events.jsonl.corrupt-'));
    expect(copies).toHaveLength(1);
    expect(readFileSync(join(dir, copies[0]!), 'utf8')).toBe(corrupt);
    expect(readFileSync(join(dir, 'events.jsonl'), 'utf8')).toBe(corrupt);
    // 后续读取/走 append 分配 seq 同样响亮失败（内部经 readAllSync），不静默写坏数据
    expect(() => s.readAllSync()).toThrow(/已转存现场到/);
    await expect(s.append(ev(0))).rejects.toThrow(/损坏或不可读/);
  });

  it('constructor fails loud on corrupted event file', () => {
    writeFileSync(join(dir, 'events.jsonl'), '{"seq":0,"kind":"chain/created"\n');
    expect(() => new FileEventStore(dir)).toThrow(/损坏或不可读/);
    // 构造失败同样转存现场
    const copies = readdirSync(dir).filter((f) => f.startsWith('events.jsonl.corrupt-'));
    expect(copies).toHaveLength(1);
  });

  it('concurrent appends from two store instances yield unique seq (P1-8)', async () => {
    const s1 = new FileEventStore(dir);
    const s2 = new FileEventStore(dir); // 模拟多进程/多实例同写同一事件日志
    const results = await Promise.all([
      s1.append(ev(0)), s2.append(ev(0)), s1.append(ev(0)), s2.append(ev(0)),
    ]);
    const seqs = results.map((e) => e.seq);
    expect(new Set(seqs).size).toBe(4); // seq 全部唯一（无内存缓存冲突）
  });
});
