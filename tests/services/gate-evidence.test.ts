// tests/services/gate-evidence.test.ts
// E10 执行闸证据落盘：追加写（每轮一条时间戳头，历史不被覆盖）、路径形态 `<dir>/gate-logs/<taskId>.log`、
// 字段齐全（exit/signal/超时/耗时/判据理由/输出尾部/留痕）；落盘失败抛错由调用方 try/catch 兜底（不影响 verdict）。
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeGateLog, type GateLogEntry } from '../../src/services/gate-evidence.js';

const entry = (over: Partial<GateLogEntry> = {}): GateLogEntry => ({
  command: 'go test ./...',
  exitCode: 1,
  signal: null,
  timedOut: false,
  durationMs: 42,
  reason: '退出码非 0：1',
  verdict: 'fail',
  outputTail: 'FAIL internal/store',
  sessionTrace: 'session-evidence: hit-ok (kbn-t1 seq 8)',
  workspaceDelta: '被跟踪文件变更 Makefile',
  ...over,
});

describe('writeGateLog（闸执行证据落盘）', () => {
  it('路径形态 `<dir>/gate-logs/<taskId>.log`，字段齐全', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-log-'));
    try {
      const path = await writeGateLog(dir, 'task-1', entry());
      expect(path).toBe(join(dir, 'gate-logs', 'task-1.log'));
      const text = readFileSync(path, 'utf8');
      expect(text).toContain('== ');
      expect(text).toContain('command=go test ./...');
      expect(text).toContain('verdict=fail');
      expect(text).toContain('exitCode=1');
      expect(text).toContain('signal=null');
      expect(text).toContain('timedOut=false');
      expect(text).toContain('durationMs=42');
      expect(text).toContain('reason=退出码非 0：1');
      expect(text).toContain('sessionTrace=session-evidence: hit-ok');
      expect(text).toContain('workspaceDelta=被跟踪文件变更 Makefile');
      expect(text).toContain('-- outputTail');
      expect(text).toContain('FAIL internal/store');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('追加写：多轮留档历史不被覆盖（每轮一条时间戳头）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-log-'));
    try {
      await writeGateLog(dir, 'task-2', entry({ verdict: 'pass', exitCode: 0, reason: '退出码 0 且输出无失败标记', outputTail: 'ok' }));
      await writeGateLog(dir, 'task-2', entry({ command: 'go vet ./...', verdict: 'env', exitCode: null, timedOut: true, reason: '命令超时被杀' }));
      const path = join(dir, 'gate-logs', 'task-2.log');
      const text = readFileSync(path, 'utf8');
      expect(text.match(/^== /gm)).toHaveLength(2);
      expect(text).toContain('command=go test ./...');
      expect(text).toContain('command=go vet ./...');
      expect(text).toContain('verdict=pass');
      expect(text).toContain('verdict=env');
      expect(text).toContain('exitCode=null');
      expect(text).toContain('timedOut=true');
      // 无留痕字段时不落空行（node=null 时不写 sessionTrace/workspaceDelta 行）
      const bare = readFileSync(await writeGateLog(dir, 'task-3', entry({ sessionTrace: undefined, workspaceDelta: undefined, outputTail: '' })), 'utf8');
      expect(bare).not.toContain('sessionTrace=');
      expect(bare).not.toContain('workspaceDelta=');
      expect(bare).not.toContain('-- outputTail');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('落盘失败（路径被文件占位）抛错，由调用方 try/catch 兜底：不影响 verdict', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gate-log-'));
    try {
      const file = join(root, 'not-a-dir');
      writeFileSync(file, 'x'); // 用文件占位 gate-logs 目录 → mkdir 失败
      await expect(writeGateLog(file, 'task-1', entry())).rejects.toThrow();
      // 调用方（kanban-provider.writeGateEvidence）以 `(log write failed)` 兜底值继续，verdict 不受影响
      const path = await writeGateLog(root, 'task-ok', entry()).catch(() => '(log write failed)');
      expect(path).toBe(join(root, 'gate-logs', 'task-ok.log'));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
