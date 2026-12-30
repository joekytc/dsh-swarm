import { afterEach, describe, expect, it } from 'vitest';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PlanningScanJournal } from '../../src/services/planning-scan-journal.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { planningSessionPrincipal } from '../../src/tools/planning-tools.js';
import type { PlanningScope } from '../../src/domain/planning-journal.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'planning-journal-test-')); roots.push(root);
  const dir = join(root, 'planning');
  const make = () => new KanbanService(new FileEventStore(join(root, 'kanban')), undefined, new PlanningScanJournal(dir));
  const scope: PlanningScope = { sessionId: 'main-a', repoDir: '/repo', targetBranch: 'feature/tests', baselineSha: null };
  const sha256 = canonicalDigest({ scan: true });
  const ref = { path: `objects/${sha256}.json`, sha256, mediaType: 'application/json', complete: true };
  return { root, dir, make, scope, ref };
}

describe('trusted planning scan journal', () => {
  it('constructs the journal at the actual provider storage boundary without creating a chain', async () => {
    const f = fixture();
    const { Context } = await import('@deepseek-ai/cordis');
    const { Config } = await import('../../src/config.js');
    const { ConfigProvider } = await import('../../src/services/config-provider.js');
    const { KanbanProvider } = await import('../../src/services/kanban-provider.js');
    const context = new Context();
    const config = { ...Config({} as import('../../src/config.js').KanbanConfig), storageDir: f.root };
    const provider = new KanbanProvider(context, config, new ConfigProvider(context, config, f.root));
    await provider.service.recordPendingRunnerScan(f.scope, f.ref, f.scope.sessionId);
    expect(new PlanningScanJournal(join(f.root, 'planning-journal')).readAllSync()).toHaveLength(1);
    expect(provider.service.snapshotSync().chains.size).toBe(0);
  });
  it('replays a source-bound pending record without creating a chain or task', async () => {
    const f = fixture(); const service = f.make();
    await service.recordPendingRunnerScan(f.scope, f.ref, f.scope.sessionId);
    const restored = await f.make().readPendingRunnerScan(f.scope, f.scope.sessionId);
    expect(restored).toEqual({ scope: f.scope, ref: f.ref, approval: null, savedRef: null, writeIntent: null });
    expect(service.snapshotSync().chains.size).toBe(0);
    expect(service.snapshotSync().tasks.size).toBe(0);
    const event = JSON.parse(readFileSync(join(f.dir, 'events.jsonl'), 'utf8').trim());
    expect(event).toMatchObject({ chainId: null, taskId: null, author: 'system' });
  });

  it.each(['sessionId', 'repoDir', 'targetBranch', 'baselineSha'] as const)('isolates %s and rejects impersonating its owner', async field => {
    const f = fixture(); const service = f.make();
    await service.recordPendingRunnerScan(f.scope, f.ref, f.scope.sessionId);
    const other = { ...f.scope, [field]: 'other' };
    if (field === 'repoDir') other.repoDir = '/other';
    expect(await service.readPendingRunnerScan(other, other.sessionId)).toBeNull();
    await expect(service.readPendingRunnerScan(f.scope, 'wrong-session')).rejects.toThrow(/context/);
  });

  it('serializes duplicate requests and rejects changed same-scope content', async () => {
    const f = fixture(); const service = f.make();
    await Promise.all([service.recordPendingRunnerScan(f.scope, f.ref, f.scope.sessionId), service.recordPendingRunnerScan(f.scope, f.ref, f.scope.sessionId)]);
    expect(new PlanningScanJournal(f.dir).readAllSync()).toHaveLength(1);
    const sha256 = 'b'.repeat(64);
    await expect(service.recordPendingRunnerScan(f.scope, { ...f.ref, sha256, path: `objects/${sha256}.json` }, f.scope.sessionId)).rejects.toThrow(/conflict/);
    expect(new PlanningScanJournal(f.dir).readAllSync()).toHaveLength(1);
  });

  it('keeps an approved checkpoint distinct from consumption and replays exact once-only binding', async () => {
    const f = fixture(); const service = f.make();
    await service.recordPendingRunnerScan(f.scope, f.ref, f.scope.sessionId);
    const approval = { approvalRef: 'receipt-1', policyDigest: 'a'.repeat(64), checklistArtifact: f.ref };
    await service.approvePendingRunnerScan(f.scope, f.ref, approval, f.scope.sessionId);
    expect((await f.make().readPendingRunnerScan(f.scope, f.scope.sessionId))?.savedRef).toBeNull();
    await service.intendPendingRunnerScanWrite(f.scope, f.ref, { targetRef: 'projects/repo/checklist.md', contentDigest: 'f'.repeat(64), checklistArtifact: f.ref }, f.scope.sessionId);
    await service.consumePendingRunnerScan(f.scope, f.ref, approval.approvalRef, 'projects/repo/checklist.md', f.scope.sessionId, f.ref);
    await f.make().consumePendingRunnerScan(f.scope, f.ref, approval.approvalRef, 'projects/repo/checklist.md', f.scope.sessionId, f.ref);
    expect(new PlanningScanJournal(f.dir).readAllSync()).toHaveLength(4);
    await expect(service.consumePendingRunnerScan(f.scope, f.ref, approval.approvalRef, 'different', f.scope.sessionId, f.ref)).rejects.toThrow(/conflict/);
    const sha256 = 'd'.repeat(64);
    const changedRef = { ...f.ref, sha256, path: `objects/${sha256}.json` };
    await expect(service.approvePendingRunnerScan(f.scope, changedRef, approval, f.scope.sessionId)).rejects.toThrow(/conflict/);
    await expect(service.consumePendingRunnerScan(f.scope, changedRef, approval.approvalRef, 'projects/repo/checklist.md', f.scope.sessionId, f.ref)).rejects.toThrow(/conflict/);
    await expect(service.consumePendingRunnerScan(f.scope, f.ref, approval.approvalRef, 'projects/repo/checklist.md', f.scope.sessionId, changedRef)).rejects.toThrow(/conflict/);
    await expect(service.intendPendingRunnerScanWrite(f.scope, f.ref, { targetRef: 'different', contentDigest: 'f'.repeat(64), checklistArtifact: f.ref }, f.scope.sessionId)).rejects.toThrow(/conflict/);
  });

  it.each(['removed-journal', 'truncated', 'rewritten', 'removed-head', 'invalid-json'] as const)('fails closed after %s instead of treating history as first use', async failure => {
    const f = fixture(); await f.make().recordPendingRunnerScan(f.scope, f.ref, f.scope.sessionId);
    const file = join(f.dir, 'events.jsonl');
    if (failure === 'removed-journal') unlinkSync(file);
    else if (failure === 'removed-head') unlinkSync(join(f.dir, 'expected-head.json'));
    else if (failure === 'truncated') writeFileSync(file, '');
    else if (failure === 'invalid-json') writeFileSync(file, '{');
    else {
      const event = JSON.parse(readFileSync(file, 'utf8').trim()); delete event.payload.ref;
      writeFileSync(file, JSON.stringify(event) + '\n');
    }
    expect(() => f.make()).toThrow();
  });

  it('does not expose a partial new record after an event append fails', async () => {
    const f = fixture(); const service = f.make();
    // A directory occupying the atomic rename target causes a genuine filesystem error.
    mkdirSync(join(f.dir, 'events.jsonl.tmp'));
    await expect(service.recordPendingRunnerScan(f.scope, f.ref, f.scope.sessionId)).rejects.toThrow();
    expect(await service.readPendingRunnerScan(f.scope, f.scope.sessionId)).toBeNull();
    expect(await f.make().readPendingRunnerScan(f.scope, f.scope.sessionId)).toBeNull();
    rmSync(join(f.dir, 'events.jsonl.tmp'), { recursive: true });
    await f.make().recordPendingRunnerScan(f.scope, f.ref, f.scope.sessionId);
    expect(await f.make().readPendingRunnerScan(f.scope, f.scope.sessionId)).toMatchObject({ ref: f.ref, approval: null, savedRef: null });
  });

  it('finalizes an interrupted append when the complete next log was already committed', async () => {
    const f = fixture();
    f.make();
    const previous = JSON.parse(readFileSync(join(f.dir, 'expected-head.json'), 'utf8'));
    await f.make().recordPendingRunnerScan(f.scope, f.ref, f.scope.sessionId);
    const next = JSON.parse(readFileSync(join(f.dir, 'expected-head.json'), 'utf8'));
    writeFileSync(join(f.dir, 'expected-head.json'), JSON.stringify({ previous, next }));
    // The cursor records a drifted device, so the transition branch is the one
    // that has to finalize the head and then refresh the cursor.
    const cursor = JSON.parse(readFileSync(join(f.root, 'planning.cursor.json'), 'utf8'));
    writeFileSync(join(f.root, 'planning.cursor.json'), JSON.stringify({ ...cursor, dev: cursor.dev === 1 ? 2 : 1 }));
    expect(await f.make().readPendingRunnerScan(f.scope, f.scope.sessionId)).toMatchObject({ ref: f.ref });
    expect(JSON.parse(readFileSync(join(f.dir, 'expected-head.json'), 'utf8'))).toEqual(next);
    // The transition branch adopted the observed device after finalizing the head.
    const refreshed = JSON.parse(readFileSync(join(f.root, 'planning.cursor.json'), 'utf8'));
    expect(refreshed.dev).toBe(lstatSync(f.dir).dev);
    expect(refreshed.ino).toBe(cursor.ino);
    await f.make().recordPendingRunnerScan(f.scope, f.ref, f.scope.sessionId);
    expect(new PlanningScanJournal(f.dir).readAllSync()).toHaveLength(1);
  });

  it('requires an authenticated top-level execution session rather than logical route key', () => {
    const exec = (session: unknown) => ({ agent: { session } }) as never;
    expect(planningSessionPrincipal(exec({ id: 'actual-main', header: { origin: 'user', delegationDepth: 0 } }))).toBe('actual-main');
    expect(planningSessionPrincipal(exec({
      id: 'dsh:actual-main',
      header: { id: 'dsh:actual-main', origin: 'user', delegationDepth: 0 },
    }))).toBe('actual-main');
    expect(() => planningSessionPrincipal(exec({
      id: 'dsh:actual-main',
      header: { id: 'dsh:other-main', origin: 'user', delegationDepth: 0 },
    }))).toThrow(/context/);
    for (const session of [undefined, { id: 'session_main', header: {} }, { id: 'child', header: { origin: 'subagent' } }, { id: 'child', header: { delegationDepth: 1 } }, { id: 'unknown' }]) {
      expect(() => planningSessionPrincipal(exec(session))).toThrow(/context/);
    }
  });

  describe('cursor device drift', () => {
    const cursorPath = (root: string) => join(root, 'planning.cursor.json');
    it('recovers a valid journal whose cursor recorded a different device number', async () => {
      const f = fixture();
      await f.make().recordPendingRunnerScan(f.scope, f.ref, f.scope.sessionId);
      const cursor = JSON.parse(readFileSync(cursorPath(f.root), 'utf8'));
      const directory = lstatSync(f.dir);
      // Same inode, different device: the directory is reached through another mount.
      writeFileSync(cursorPath(f.root), JSON.stringify({ ...cursor, dev: cursor.dev === 1 ? 2 : 1 }));
      expect(JSON.parse(readFileSync(cursorPath(f.root), 'utf8')).ino).toBe(cursor.ino);
      const recovered = new PlanningScanJournal(f.dir);
      expect(recovered.readAllSync()).toHaveLength(1);
      expect(JSON.parse(readFileSync(cursorPath(f.root), 'utf8'))).toEqual({
        version: 1, directory: f.dir, dev: directory.dev, ino: directory.ino,
      });
      // The refreshed cursor keeps working for the next process.
      expect(new PlanningScanJournal(f.dir).readAllSync()).toHaveLength(1);
    });

    it('keeps failing closed when the journal directory inode changed', async () => {
      const f = fixture();
      await f.make().recordPendingRunnerScan(f.scope, f.ref, f.scope.sessionId);
      const cursor = JSON.parse(readFileSync(cursorPath(f.root), 'utf8'));
      writeFileSync(cursorPath(f.root), JSON.stringify({ ...cursor, ino: cursor.ino + 1 }));
      expect(() => f.make()).toThrow(/runner-scan-pending-corrupt/);
    });

    it('keeps failing closed when the head is missing or the log does not match it', async () => {
      const f = fixture();
      await f.make().recordPendingRunnerScan(f.scope, f.ref, f.scope.sessionId);
      const cursor = JSON.parse(readFileSync(cursorPath(f.root), 'utf8'));
      writeFileSync(cursorPath(f.root), JSON.stringify({ ...cursor, dev: cursor.dev === 1 ? 2 : 1 }));
      unlinkSync(join(f.dir, 'expected-head.json'));
      expect(() => f.make()).toThrow(/runner-scan-pending-corrupt/);

      const g = fixture();
      await g.make().recordPendingRunnerScan(g.scope, g.ref, g.scope.sessionId);
      const otherCursor = JSON.parse(readFileSync(cursorPath(g.root), 'utf8'));
      writeFileSync(cursorPath(g.root), JSON.stringify({ ...otherCursor, dev: otherCursor.dev === 1 ? 2 : 1 }));
      writeFileSync(join(g.dir, 'events.jsonl'), '');
      expect(() => g.make()).toThrow(/runner-scan-pending-corrupt/);
    });

    it('never rewrites the cursor when the journal does not match its head', async () => {
      const f = fixture();
      await f.make().recordPendingRunnerScan(f.scope, f.ref, f.scope.sessionId);
      const cursor = JSON.parse(readFileSync(cursorPath(f.root), 'utf8'));
      const drifted = { ...cursor, dev: cursor.dev === 1 ? 2 : 1 };
      writeFileSync(cursorPath(f.root), JSON.stringify(drifted));
      // The log no longer matches the retained head.
      writeFileSync(join(f.dir, 'events.jsonl'), '');
      expect(() => f.make()).toThrow(/runner-scan-pending-corrupt/);
      // The cursor keeps the recorded device: the device is adopted only after
      // the journal was verified against its head.
      expect(JSON.parse(readFileSync(cursorPath(f.root), 'utf8'))).toEqual(drifted);
    });

    it('never rewrites the cursor when an interrupted append matches neither retained head', async () => {
      const f = fixture();
      await f.make().recordPendingRunnerScan(f.scope, f.ref, f.scope.sessionId);
      const cursor = JSON.parse(readFileSync(cursorPath(f.root), 'utf8'));
      const drifted = { ...cursor, dev: cursor.dev === 1 ? 2 : 1 };
      writeFileSync(cursorPath(f.root), JSON.stringify(drifted));
      // A transition head whose previous and next both differ from the log.
      const head = JSON.parse(readFileSync(join(f.dir, 'expected-head.json'), 'utf8'));
      writeFileSync(join(f.dir, 'expected-head.json'), JSON.stringify({
        previous: { ...head, length: head.length + 1 },
        next: { ...head, length: head.length + 2 },
      }));
      expect(() => f.make()).toThrow(/runner-scan-pending-corrupt/);
      expect(JSON.parse(readFileSync(cursorPath(f.root), 'utf8'))).toEqual(drifted);
    });

    it('rejects a journal path that was replaced by a symlink', async () => {
      const f = fixture();
      await f.make().recordPendingRunnerScan(f.scope, f.ref, f.scope.sessionId);
      const cursor = JSON.parse(readFileSync(cursorPath(f.root), 'utf8'));
      writeFileSync(cursorPath(f.root), JSON.stringify({ ...cursor, dev: cursor.dev === 1 ? 2 : 1 }));
      const real = join(f.root, 'planning-real');
      renameSync(f.dir, real);
      symlinkSync(real, f.dir);
      expect(() => f.make()).toThrow(/runner-scan-pending-corrupt/);
    });
  });
});
