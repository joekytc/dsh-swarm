import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { readBlockedCompletionInput } from '../../src/services/blocked-completion-input.js';
import { encodeSessionDirName, sessionSlugForCwd } from '../../src/services/session-tree.js';

describe('readBlockedCompletionInput', () => {
  it('reads the last delivery attempt of a card from the role session log', async () => {
    const root = mkdtempSync(join(tmpdir(), 'blocked-input-'));
    try {
      const cwd = '/workspace/repo';
      const sessionId = 'kbn-task-1';
      const bucket = join(root, sessionSlugForCwd(cwd), encodeSessionDirName(sessionId));
      mkdirSync(bucket, { recursive: true });
      const lines = [
        JSON.stringify({ type: 'assistant/message', seq: 1, data: { message: { role: 'assistant', content: [] } } }),
        JSON.stringify({
          type: 'tool/call', seq: 2, time: 1,
          data: {
            callId: 'c1', name: 'kanban_complete',
            arguments: JSON.stringify({ taskId: 'other', summary: 'wrong card', metadata: {}, completedAt: 1 }),
          },
        }),
        JSON.stringify({
          type: 'tool/call', seq: 3, time: 2,
          data: {
            callId: 'c2', name: 'kanban_complete',
            arguments: JSON.stringify({ taskId: 'task-1', summary: 'DT 复审完成', metadata: { review_evidence: { verdict: 'pass' } }, completedAt: 7 }),
          },
        }),
      ].join('\n');
      writeFileSync(join(bucket, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(lines + '\n', 'utf8')));

      const handoff = await readBlockedCompletionInput({ sessionId, taskId: 'task-1', sessionsRoot: root, cwd });
      expect(handoff).toEqual({
        summary: 'DT 复审完成',
        metadata: { review_evidence: { verdict: 'pass' } },
        completedAt: 7,
      });
      expect(await readBlockedCompletionInput({ sessionId, taskId: 'missing', sessionsRoot: root, cwd })).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('ignores dry-run probes and keeps the last real delivery', async () => {
    const root = mkdtempSync(join(tmpdir(), 'blocked-input-dry-'));
    try {
      const cwd = '/workspace/repo';
      const sessionId = 'kbn-task-2';
      const bucket = join(root, sessionSlugForCwd(cwd), encodeSessionDirName(sessionId));
      mkdirSync(bucket, { recursive: true });
      const lines = [
        JSON.stringify({
          type: 'tool/call', seq: 1, time: 1,
          data: { callId: 'c1', name: 'kanban_complete', arguments: JSON.stringify({ taskId: 'task-2', summary: 'probe', dryRun: true, metadata: {} }) },
        }),
        JSON.stringify({
          type: 'tool/call', seq: 2, time: 2,
          data: { callId: 'c2', name: 'kanban_complete', arguments: JSON.stringify({ taskId: 'task-2', summary: 'real delivery', metadata: { a: 1 } }) },
        }),
        JSON.stringify({
          type: 'tool/call', seq: 3, time: 3,
          data: { callId: 'c3', name: 'kanban_complete', arguments: JSON.stringify({ taskId: 'task-2', summary: 'later probe', dryRun: true, metadata: {} }) },
        }),
      ].join('\n');
      writeFileSync(join(bucket, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(lines + '\n', 'utf8')));
      const handoff = await readBlockedCompletionInput({ sessionId, taskId: 'task-2', sessionsRoot: root, cwd });
      expect(handoff?.summary).toBe('real delivery');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('finds the session without a working directory hint', async () => {
    const root = mkdtempSync(join(tmpdir(), 'blocked-input-bucket-'));
    try {
      const cwd = '/workspace/other-repo';
      const sessionId = 'kbn-task-3';
      const bucket = join(root, sessionSlugForCwd(cwd), encodeSessionDirName(sessionId));
      mkdirSync(bucket, { recursive: true });
      const line = JSON.stringify({
        type: 'tool/call', seq: 1, time: 1,
        data: {
          callId: 'c1', name: 'kanban_complete',
          arguments: JSON.stringify({ taskId: 'task-3', summary: 'delivery', metadata: { x: 1 } }),
        },
      });
      writeFileSync(join(bucket, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(line + '\n', 'utf8')));
      // No cwd hint: the buckets are scanned because a blocked card does not
      // record the session working directory.
      const handoff = await readBlockedCompletionInput({ sessionId, taskId: 'task-3', sessionsRoot: root });
      expect(handoff?.summary).toBe('delivery');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
