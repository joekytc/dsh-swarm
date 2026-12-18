import { afterEach, describe, expect, it, vi } from 'vitest';
import { v2AcceptanceRequestId, type V2AcceptanceRequestBinding } from '../../src/domain/execution-contract-version.js';
import type { V2AcceptanceJournalRecord } from '../../src/domain/planning-journal.js';
import { requestV2ChainAcceptance } from '../../src/services/v2-chain-acceptance.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { PlanningScanJournal } from '../../src/services/planning-scan-journal.js';

afterEach(() => vi.useRealTimers());

describe('v2 chain acceptance request', () => {
  it('shows per-repository details on the acceptance card without changing the binding', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-acceptance-display-'));
    const binding: V2AcceptanceRequestBinding = {
      sessionId: 'main-session', repoDir: '/repo', workspaceDir: '/repo',
      checklistIdentity: { ref: 'checklists/req.json', digest: 'd'.repeat(64) },
      requestText: 'create the controlled acceptance chain',
      policyRef: { id: 'policy-a', revision: 1, digest: 'a'.repeat(64) },
      policyDigest: 'a'.repeat(64), approvalDigest: 'b'.repeat(64), artifactIdentity: 'c'.repeat(64),
    };
    const objects = new Map<string, unknown>();
    const artifacts = {
      async putJson(value: unknown) {
        const sha256 = canonicalDigest(value);
        const path = `objects/${sha256}.json`;
        objects.set(path, value);
        return { path, sha256, mediaType: 'application/json', complete: true };
      },
      async readJson(ref: { path: string }) { return objects.get(ref.path); },
      async putOutput() { throw new Error('unused'); },
    };
    let detail = '';
    const ask = vi.fn(async ({ questions }: { questions: readonly { detail?: string }[] }) => {
      detail = questions[0]?.detail ?? '';
      return { answers: [{ id: 'v2-chain-acceptance', selected: ['确认创建本次受控验收链'] }] };
    });
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new PlanningScanJournal(join(dir, 'planning-journal')),
    );
    try {
      const result = await requestV2ChainAcceptance({
        journal: service, artifactStore: artifacts, userQuestions: { ask },
        binding, execution: { agent: {} },
        repositoryDetails: ['逐仓仓库与三段分支', '- 第 2 仓 仓库路径：\\/repo-b'],
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const shown = JSON.parse(detail) as Record<string, unknown>;
      expect(shown.repositoryDetails).toEqual(['逐仓仓库与三段分支', '- 第 2 仓 仓库路径：\\/repo-b']);
      expect(shown.policyDigest).toBe(binding.policyDigest);
      expect(result.binding).not.toHaveProperty('repositoryDetails');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('replays renewed request identities from the persisted planning journal', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-27T00:00:00Z'));
    const dir = mkdtempSync(join(tmpdir(), 'v2-acceptance-renewal-'));
    const binding: V2AcceptanceRequestBinding = {
      sessionId: 'main-session', repoDir: '/repo', workspaceDir: '/repo',
      checklistIdentity: { ref: 'checklists/req.json', digest: 'd'.repeat(64) },
      requestText: 'same exact request',
      policyRef: { id: 'policy-a', revision: 1, digest: 'a'.repeat(64) },
      policyDigest: 'a'.repeat(64), approvalDigest: 'b'.repeat(64), artifactIdentity: 'c'.repeat(64),
    };
    const objects = new Map<string, unknown>();
    const artifacts = {
      async putJson(value: unknown) {
        const sha256 = canonicalDigest(value);
        const path = `objects/${sha256}.json`;
        objects.set(path, value);
        return { path, sha256, mediaType: 'application/json', complete: true };
      },
      async readJson(ref: { path: string }) { return objects.get(ref.path); },
      async putOutput() { throw new Error('unused'); },
    };
    const ask = vi.fn(async () => ({
      answers: [{ id: 'v2-chain-acceptance', selected: ['确认创建本次受控验收链'] }],
    }));
    const service = () => new KanbanService(
      new FileEventStore(dir), undefined,
      new PlanningScanJournal(join(dir, 'planning-journal')),
    );
    try {
      const first = await requestV2ChainAcceptance({
        journal: service(), artifactStore: artifacts, userQuestions: { ask },
        binding, execution: { agent: {} },
      });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      vi.setSystemTime(new Date('2026-10-27T00:16:00Z'));
      const second = await requestV2ChainAcceptance({
        journal: service(), artifactStore: artifacts, userQuestions: { ask },
        binding, execution: { agent: {} },
      });
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(second.binding.requestId).not.toBe(first.binding.requestId);
      expect(ask).toHaveBeenCalledTimes(2);
      const replay = service();
      expect((await replay.readV2AcceptanceRequest(first.binding.requestId))?.receipt?.requestId)
        .toBe(first.binding.requestId);
      expect((await replay.readV2AcceptanceRequest(second.binding.requestId))?.receipt?.requestId)
        .toBe(second.binding.requestId);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('asks again with a distinct request and receipt after an unconsumed approval expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-27T00:00:00Z'));
    const binding: V2AcceptanceRequestBinding = {
      sessionId: 'main-session', repoDir: '/repo', workspaceDir: '/repo',
      checklistIdentity: { ref: 'checklists/req.json', digest: 'd'.repeat(64) },
      requestText: 'same exact request',
      policyRef: { id: 'policy-a', revision: 1, digest: 'a'.repeat(64) },
      policyDigest: 'a'.repeat(64), approvalDigest: 'b'.repeat(64), artifactIdentity: 'c'.repeat(64),
    };
    const records = new Map<string, V2AcceptanceJournalRecord>();
    const objects = new Map<string, unknown>();
    const journal = {
      async readV2AcceptanceRequest(id: string) { return records.get(id) ?? null; },
      async registerV2AcceptanceRequest(id: string, target: V2AcceptanceRequestBinding) {
        const record = { requestId: id, binding: target, receipt: null }; records.set(id, record); return record;
      },
      async recordV2AcceptanceDecision(id: string, receipt: NonNullable<V2AcceptanceJournalRecord['receipt']>) {
        const record = { requestId: id, binding, receipt }; records.set(id, record); return record;
      },
      async latestV2AcceptanceRequest() { return [...records.values()].at(-1) ?? null; },
      isV2AcceptanceConsumed() { return false; },
    };
    const artifactStore = {
      async putJson(value: unknown) { const sha256 = canonicalDigest(value); const path = `objects/${sha256}.json`; objects.set(path, value); return { path, sha256, mediaType: 'application/json', complete: true }; },
      async readJson(ref: { path: string }) { return objects.get(ref.path); },
      async putOutput() { throw new Error('unused'); },
    };
    const ask = vi.fn(async () => ({ answers: [{ id: 'v2-chain-acceptance', selected: ['确认创建本次受控验收链'] }] }));
    const call = () => requestV2ChainAcceptance({ journal, artifactStore, userQuestions: { ask }, binding, execution: { agent: {} } });
    const first = await call();
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    vi.setSystemTime(new Date('2026-10-27T00:16:00Z'));
    const second = await call();
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(ask).toHaveBeenCalledTimes(2);
    expect(second.binding.requestId).not.toBe(first.binding.requestId);
    expect(second.receipt.requestId).toBe(second.binding.requestId);
    expect(records.get(first.binding.requestId)?.receipt).toEqual(first.receipt);
  });
  it('times out the actual user question and does not record an approval or artifact', async () => {
    vi.useFakeTimers();
    const binding: V2AcceptanceRequestBinding = {
      sessionId: 'main-session',
      repoDir: '/repo',
      workspaceDir: '/repo',
      checklistIdentity: { ref: 'checklists/req.json', digest: 'd'.repeat(64) },
      requestText: 'create the controlled acceptance chain',
      policyRef: { id: 'policy-a', revision: 1, digest: 'a'.repeat(64) },
      policyDigest: 'a'.repeat(64),
      approvalDigest: 'b'.repeat(64),
      artifactIdentity: 'c'.repeat(64),
    };
    const requestId = v2AcceptanceRequestId(binding);
    const persisted: { current: V2AcceptanceJournalRecord | null } = { current: null };
    const recordDecision = vi.fn(async (_id: string, receipt: NonNullable<V2AcceptanceJournalRecord['receipt']>) => {
      const next = { requestId, binding, receipt };
      persisted.current = next;
      return next;
    });
    const journal = {
      async readV2AcceptanceRequest() { return persisted.current; },
      async registerV2AcceptanceRequest(id: string, request: V2AcceptanceRequestBinding) {
        const next = { requestId: id, binding: request, receipt: null };
        persisted.current = next;
        return next;
      },
      recordV2AcceptanceDecision: recordDecision,
      async latestV2AcceptanceRequest() { return persisted.current; },
      isV2AcceptanceConsumed() { return false; },
    };
    const ask = vi.fn(async () => new Promise<never>(() => {}));
    const artifactStore = {
      putJson: vi.fn(async () => { throw new Error('must not write before approval'); }),
      readJson: vi.fn(async () => null),
      putOutput: vi.fn(async () => { throw new Error('must not write output'); }),
    };
    const pending = requestV2ChainAcceptance({
      journal,
      artifactStore,
      userQuestions: { ask },
      binding,
      execution: { agent: { session: { id: 'live-main' } }, signal: new AbortController().signal },
    });
    for (let turn = 0; turn < 6 && ask.mock.calls.length === 0; turn++) await Promise.resolve();
    expect(ask).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(120_000);
    await expect(pending).resolves.toEqual({ ok: false, reason: 'timeout' });
    expect(recordDecision).not.toHaveBeenCalled();
    expect(persisted.current).toEqual({ requestId, binding, receipt: null });
    expect(artifactStore.putJson).not.toHaveBeenCalled();
    expect(artifactStore.readJson).not.toHaveBeenCalled();
  });
});
