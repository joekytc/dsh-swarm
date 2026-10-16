// tests/services/session-tree.test.ts
import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import {
  collectSessionTreeEvents, defaultSessionsRoot, encodeSessionDirName, sessionSlugForCwd,
} from '../../src/services/session-tree.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'session-tree-'));

/** 落盘会话 fixture：多帧拼接 zstd（header 一帧 + 事件一帧），与宿主落盘形态一致。 */
function writeSession(root: string, slug: string, header: Record<string, unknown>, events: unknown[] = []): string {
  return writeSessionBody(root, slug, header, events.map((e) => JSON.stringify(e)).join('\n') + (events.length > 0 ? '\n' : ''));
}

/** 同款 fixture，但正文内容可控（用于构造「header 可读→可被发现」+「正文坏行→读不全」）。 */
function writeSessionBody(root: string, slug: string, header: Record<string, unknown>, bodyText: string): string {
  const file = join(root, slug, encodeSessionDirName(String(header['id'])), 'session.v4.jsonl.zstd');
  mkdirSync(dirname(file), { recursive: true });
  const frames = [zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n'))];
  if (bodyText) frames.push(zstdCompressSync(Buffer.from(bodyText)));
  writeFileSync(file, Buffer.concat(frames));
  return file;
}

const header = (id: string, cwd: string, parentSession?: string) => ({
  type: 'session', version: 4, id, cwd, isSeeded: false, delegationDepth: parentSession ? 1 : 0,
  ...(parentSession ? { parentSession, origin: 'subagent' } : {}),
});

const bashCall = (command: string, seq: number) => ({
  type: 'tool/call', seq, time: 1, data: { name: 'bash', callId: `c${seq}`, arguments: JSON.stringify({ command }) },
});

describe('slug / 目录名转义（对齐宿主落盘命名，T14）', () => {
  it('projectKey：ASCII 路径', () => {
    expect(sessionSlugForCwd('/Users/jc/Documents/awsome-dsh-plugins')).toBe('--Users-jc-Documents-awsome-dsh-plugins--');
    expect(sessionSlugForCwd('/private/tmp/dsh-ev-ask')).toBe('--private-tmp-dsh-ev-ask--');
  });
  it('projectKey：非 ASCII 码元转 ~HEX4（实测宿主目录名）', () => {
    expect(sessionSlugForCwd('/Users/jc/Documents/评估')).toBe('--Users-jc-Documents-~8BC4~4F30--');
  });
  it('projectKey：空格/点等非允许码元转义、连续分隔符折叠', () => {
    expect(sessionSlugForCwd('/tmp/a b.c')).toBe('--tmp-a~0020b.c--');
    expect(sessionSlugForCwd('//tmp//x')).toBe('--tmp-x--');
  });
  it('会话目录名：仅允许 [A-Za-z0-9._-]，其余转 ~HEX4', () => {
    expect(encodeSessionDirName('kbn-t_1_mswsuo4n')).toBe('kbn-t_1_mswsuo4n');
    expect(encodeSessionDirName('a/b')).toBe('a~002Fb');
  });
});

describe('collectSessionTreeEvents（内存优先 + 落盘兜底，T13/T14）', () => {
  it('活会话命中根 → 直取内存事件（不读落盘）；落盘根不可列举 → 标记不完整', async () => {
    const events = [bashCall('go test ./...', 5)];
    const r = await collectSessionTreeEvents({
      rootSessionId: 'kbn-t1',
      liveAgents: [{ id: 'kbn-t1', session: { snapshotEvents: () => events } }],
      sessionsRoot: tmp(),
    });
    expect(r).toMatchObject({ complete: true, sessionIds: ['kbn-t1'] });
    expect(r!.events).toHaveLength(1);
    const missingRoot = await collectSessionTreeEvents({
      rootSessionId: 'kbn-t1',
      liveAgents: [{ id: 'kbn-t1', session: { snapshotEvents: () => events } }],
      sessionsRoot: join(tmp(), 'absent'),
    });
    expect(missingRoot).toMatchObject({ complete: false, sessionIds: ['kbn-t1'] });
  });
  it('T13 落盘兜底：多帧 zstd 解压命中（仅 cwd 提示定位）', async () => {
    const root = tmp();
    const cwd = '/Users/jc/Documents/评估';
    const sessionId = 'kbn-t_9_abc';
    writeSession(root, sessionSlugForCwd(cwd), header(sessionId, cwd), [bashCall('go test ./...', 3)]);
    const r = await collectSessionTreeEvents({ rootSessionId: sessionId, cwd, sessionsRoot: root });
    expect(r).toMatchObject({ complete: true, sessionIds: [sessionId] });
    expect(r!.events).toHaveLength(1);
  });
  it('T13 落盘兜底：会话文件非 zstd（解压/解析失败）→ null（调用方降级 alarm-skip）', async () => {
    const root = tmp();
    const cwd = '/tmp/proj';
    const file = join(root, sessionSlugForCwd(cwd), 'kbn-t2', 'session.v4.jsonl.zstd');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, Buffer.from('not-a-zstd-frame'));
    const r = await collectSessionTreeEvents({ rootSessionId: 'kbn-t2', cwd, sessionsRoot: root });
    expect(r).toBeNull();
  });
  it('定位失败（既无活会话也无落盘）→ null（调用方降级 alarm-skip）', async () => {
    const r = await collectSessionTreeEvents({ rootSessionId: 'kbn-missing', sessionsRoot: tmp() });
    expect(r).toBeNull();
  });
  it('空 rootSessionId → null', async () => {
    expect(await collectSessionTreeEvents({ rootSessionId: '  ', sessionsRoot: tmp() })).toBeNull();
  });
  it('T12 跨 slug 递归收集子孙委派会话（parentSession 链）', async () => {
    const root = tmp();
    writeSession(root, sessionSlugForCwd('/tmp/d-root'), header('kbn-t3', '/tmp/d-root'));
    writeSession(root, sessionSlugForCwd('/elsewhere/child'), header('child-1', '/elsewhere/child', 'kbn-t3'), [
      bashCall('flutter test integration_test', 8),
    ]);
    writeSession(root, sessionSlugForCwd('/elsewhere/grandchild'), header('grand-1', '/elsewhere/grandchild', 'child-1'), [
      bashCall('flutter test integration_test', 2),
    ]);
    writeSession(root, sessionSlugForCwd('/other'), header('unrelated', '/other', 'someone-else'));
    const r = await collectSessionTreeEvents({ rootSessionId: 'kbn-t3', sessionsRoot: root });
    expect(r!.sessionIds.sort()).toEqual(['child-1', 'grand-1', 'kbn-t3']);
    expect(r!.complete).toBe(true);
    expect(r!.events).toHaveLength(2);
  });
  it('已发现子孙会话读不全（header 可读 → 正文坏行）→ complete=false（不得据此 bounce）', async () => {
    const root = tmp();
    writeSession(root, sessionSlugForCwd('/tmp/d-root'), header('kbn-t4', '/tmp/d-root'));
    // 子孙 header 可读 → 链路可发现；正文含坏行（torn tail）→ 内容读不全
    writeSessionBody(root, sessionSlugForCwd('/tmp/child'), header('child-9', '/tmp/child', 'kbn-t4'), '{"type":"tool/call","seq":1\n');
    const r = await collectSessionTreeEvents({ rootSessionId: 'kbn-t4', sessionsRoot: root });
    expect(r!.sessionIds).toContain('child-9');
    expect(r!.complete).toBe(false);
  });
  it('F1 无关 slug 的坏会话文件不降级 complete（只记 scanPartial 诊断）', async () => {
    const root = tmp();
    const cwd = '/tmp/d-root';
    writeSession(root, sessionSlugForCwd(cwd), header('kbn-t6', cwd), [bashCall('go test ./...', 4)]);
    // 实测落盘根含数十个 cwd 分桶：无关桶里的坏文件（header 读不出）不得让全链永久 fail-open
    const broken = join(root, sessionSlugForCwd('/other/proj'), 'unrelated-1', 'session.v4.jsonl.zstd');
    mkdirSync(dirname(broken), { recursive: true });
    writeFileSync(broken, Buffer.from('garbage'));
    const r = await collectSessionTreeEvents({ rootSessionId: 'kbn-t6', cwd, sessionsRoot: root });
    expect(r!.complete).toBe(true);
    expect(r!.scanPartial).toBe(true);
    expect(r!.sessionIds).toEqual(['kbn-t6']);
  });
  it('F2 未落盘的活子会话按 header.parentSession 并入会话树（不误 bounce）', async () => {
    const r = await collectSessionTreeEvents({
      rootSessionId: 'kbn-t7',
      liveAgents: [
        { id: 'kbn-t7', session: { snapshotEvents: () => [bashCall('ls', 1)], header: { id: 'kbn-t7', cwd: '/tmp/d-root' } } },
        { id: 'child-live-1', session: { snapshotEvents: () => [bashCall('go test ./...', 9)], header: { id: 'child-live-1', parentSession: 'kbn-t7' } } },
      ],
      sessionsRoot: tmp(),
    });
    expect(r!.complete).toBe(true);
    expect(r!.scanPartial).toBe(false);
    expect(r!.sessionIds.sort()).toEqual(['child-live-1', 'kbn-t7']);
    expect(r!.events).toHaveLength(2);
  });
  it('F2 已发现关系的活子会话读不出（快照抛错且无落盘）→ complete=false', async () => {
    const r = await collectSessionTreeEvents({
      rootSessionId: 'kbn-t8',
      liveAgents: [
        { id: 'kbn-t8', session: { snapshotEvents: () => [], header: { id: 'kbn-t8' } } },
        {
          id: 'child-live-2',
          session: {
            header: { id: 'child-live-2', parentSession: 'kbn-t8' },
            snapshotEvents: () => { throw new Error('session closed'); },
          },
        },
      ],
      sessionsRoot: tmp(),
    });
    expect(r!.sessionIds).toEqual(['kbn-t8']);
    expect(r!.complete).toBe(false);
  });
  it('sessionsRoot 不可列举但活会话命中 → 可读且不完整', async () => {
    const r = await collectSessionTreeEvents({
      rootSessionId: 'kbn-t5',
      liveAgents: [{ id: 'kbn-t5', session: { events: [bashCall('go test ./...', 1)] } }],
      sessionsRoot: join(tmp(), 'no-such-root'),
    });
    expect(r).toMatchObject({ complete: false, sessionIds: ['kbn-t5'] });
    expect(r!.events).toHaveLength(1);
  });
});

describe('defaultSessionsRoot（DSH_HOME 语义）', () => {
  it('读 $DSH_HOME/sessions（缺省 ~/.dsh/sessions）', () => {
    const prev = process.env.DSH_HOME;
    try {
      process.env.DSH_HOME = '/tmp/dsh-home-x';
      expect(defaultSessionsRoot()).toBe('/tmp/dsh-home-x/sessions');
      delete process.env.DSH_HOME;
      expect(defaultSessionsRoot().endsWith('/.dsh/sessions')).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prev;
    }
  });
});
