import { describe, it, vi, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import type { KanbanEvent } from '../../src/domain/types.js';
import type { ContractEvent } from '../../src/domain/execution-contract.js';
import { contractFixture } from '../helpers/contract-fixtures.js';

function ev(seq: number): KanbanEvent {
  return { seq, chainId: 'ch_1', taskId: null, kind: 'chain/created', payload: {}, author: 'v', at: 1000 + seq };
}

describe('FileEventStore', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'kanban-ev-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('releases its lock when writing owner metadata fails', async () => {
    const store = new FileEventStore(dir);
    const serialize = vi.spyOn(JSON, 'stringify').mockImplementationOnce(() => { throw new Error('owner write failed'); });
    let failed: Promise<number>;
    try { failed = store.withExclusive(async () => 1); } finally { serialize.mockRestore(); }
    await expect(failed).rejects.toThrow('owner write failed');
    expect(existsSync(store.coordinationKey + '.lock')).toBe(false);
    await expect(new FileEventStore(dir).withExclusive(async () => 2)).resolves.toBe(2);
  });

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

  it('preserves a verified prefix byte for byte without replaying it and sees external batches', async () => {
    const file = join(dir, 'events.jsonl');
    const prefix = '  ' + JSON.stringify(ev(7)) + '\r\n';
    writeFileSync(file, prefix);
    const store = new FileEventStore(dir);
    const replay = vi.spyOn(store, 'readAllSync');
    await store.withExclusive(() => store.appendBatch([ev(8)]));
    await store.withExclusive(() => store.appendBatch([ev(9)]));
    expect(replay).not.toHaveBeenCalled();
    expect(readFileSync(file, 'utf8')).toBe(prefix + JSON.stringify(ev(8)) + '\n' + JSON.stringify(ev(9)) + '\n');
    const other = new FileEventStore(dir);
    await other.withExclusive(() => other.appendBatch([ev(10)]));
    await store.withExclusive(() => store.appendBatch([ev(11)]));
    expect(new FileEventStore(dir).readAllSync()).toEqual([7, 8, 9, 10, 11].map(ev));
  });

  it('rejects a corrupt external rewrite before a batch and recovers after repair', async () => {
    const file = join(dir, 'events.jsonl');
    const original = JSON.stringify(ev(3)) + '\n';
    writeFileSync(file, original);
    const store = new FileEventStore(dir);
    writeFileSync(file, '!' + original.slice(1));
    await expect(store.withExclusive(() => store.appendBatch([ev(4)]))).rejects.toThrow('事件流');
    expect(readFileSync(file, 'utf8')).toBe('!' + original.slice(1));
    writeFileSync(file, original.trimEnd());
    await store.withExclusive(() => store.appendBatch([ev(4)]));
    expect(store.readAllSync()).toEqual([ev(3), ev(4)]);
  });

  it('appends a batch with contiguous sequence numbers and replays the full batch', async () => {
    const store = new FileEventStore(dir);
    await store.append(ev(0));
    const added = await store.appendBatch([
      { chainId: 'ch_1', taskId: 't_1', kind: 'task/blocked', payload: { reason: 'hold' }, author: 'system', at: 2 },
      { chainId: 'ch_1', taskId: 't_1', kind: 'task/archived', payload: {}, author: 'human', at: 3 },
    ]);
    expect(added.map((event) => event.seq)).toEqual([1, 2]);
    const reopened = new FileEventStore(dir);
    expect((await reopened.readAll()).map((event) => [event.seq, event.kind])).toEqual([
      [0, 'chain/created'], [1, 'task/blocked'], [2, 'task/archived'],
    ]);
  });

  it('keeps the old log intact when batch commit fails before rename, including after restart', async () => {
    class FailBeforeRenameStore extends FileEventStore {
      protected commitBatch(tempPath: string, contents: string): void {
        writeFileSync(tempPath, contents);
        throw new Error('injected failure before rename');
      }
    }
    const store = new FileEventStore(dir);
    await store.append(ev(0));
    const failing = new FailBeforeRenameStore(dir);
    await expect(failing.appendBatch([
      { chainId: 'ch_1', taskId: 't_1', kind: 'task/blocked', payload: {}, author: 'system', at: 2 },
      { chainId: 'ch_1', taskId: 't_1', kind: 'task/archived', payload: {}, author: 'human', at: 3 },
    ])).rejects.toThrow('injected failure before rename');
    expect(new FileEventStore(dir).readAllSync()).toEqual([ev(0)]);
    expect(existsSync(join(dir, 'events.jsonl.tmp'))).toBe(false);
  });

  it('does not expose a v2 contract batch when append fails before rename', async () => {
    class FailBeforeRenameStore extends FileEventStore {
      protected commitBatch(tempPath: string, contents: string): void {
        writeFileSync(tempPath, contents);
        throw new Error('injected contract batch failure before rename');
      }
    }
    const fixture = contractFixture();
    try {
      const store = new FileEventStore(dir);
      await store.append({
        chainId: fixture.chainId,
        taskId: null,
        kind: 'chain/created',
        payload: { id: fixture.chainId, title: 'v2', ownerSessionId: 'session-a', executionContractVersion: 2 },
        author: 'human',
        at: 1,
      });
      const before = store.readAllSync();
      const contract: ContractEvent = {
        type: 'contract/policy-approved',
        chainId: fixture.chainId,
        policy: fixture.policy,
        approval: fixture.index.approvals.get('approval-a')!,
      };
      const { type, ...payload } = contract;
      const failing = new FailBeforeRenameStore(dir);

      await expect(failing.appendBatch([{
        chainId: fixture.chainId,
        taskId: null,
        kind: type as KanbanEvent['kind'],
        payload,
        author: 'human',
        at: 2,
      }])).rejects.toThrow('injected contract batch failure before rename');
      expect(new FileEventStore(dir).readAllSync()).toEqual(before);
      expect(existsSync(join(dir, 'events.jsonl.tmp'))).toBe(false);
    } finally {
      await fixture.dispose();
    }
  });

  it('readSince returns only newer events', async () => {
    const s = new FileEventStore(dir);
    await s.append(ev(0)); await s.append(ev(0));
    const tail = await s.readSince(1);
    expect(tail.map(e => e.seq)).toEqual([1]);
  });
  it('purge removes matching lines, keeps remaining seq (holes), atomic write with .bak', async () => {
    const s = new FileEventStore(dir);
    await s.append({ ...ev(0), chainId: 'ch_a' });
    await s.append({ ...ev(0), chainId: 'ch_b' });
    await s.append({ ...ev(0), chainId: 'ch_a' });
    const removed = await s.purge((e) => e.chainId === 'ch_a');
    expect(removed).toBe(2);
    const all = await s.readAll();
    // 不重排 seq：保留事件维持原编号（seq 空洞 0/2 不回收），外部游标引用不失效
    expect(all.map((e) => e.seq)).toEqual([1]);
    expect(all[0]!.chainId).toBe('ch_b');
    // 原子写后主文件完整可解析，临时文件已 rename 消费不残留
    expect(existsSync(join(dir, 'events.jsonl.tmp'))).toBe(false);
    expect(readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
    // 覆盖前已备份 .bak，内容为 purge 前全部 3 行
    const bak = readFileSync(join(dir, 'events.jsonl.bak'), 'utf8').trim().split('\n');
    expect(bak).toHaveLength(3);
    // 重开后新事件续接现存尾 seq（跨空洞）：尾 seq 1 → 新 seq 2
    const s2 = new FileEventStore(dir);
    const next = await s2.append({ ...ev(0), chainId: 'ch_c' });
    expect(next.seq).toBe(2);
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

  it('serial appends across store instances yield unique seq (P1-8: single-process)', async () => {
    // 本用例覆盖单进程内多 store 实例串行追加；真多进程并发不在保证范围
    // （见 event-store.ts append 注释：多进程并发追加同一事件日志可能撞号）。
    // 注意：append 函数体无 await，Promise.all 不会产生真正并发，此处实际为串行执行。
    const s1 = new FileEventStore(dir);
    const s2 = new FileEventStore(dir);
    const results = await Promise.all([
      s1.append(ev(0)), s2.append(ev(0)), s1.append(ev(0)), s2.append(ev(0)),
    ]);
    const seqs = results.map((e) => e.seq);
    expect(new Set(seqs).size).toBe(4); // 串行追加下 seq 全部唯一（无内存缓存冲突）
  });
});
