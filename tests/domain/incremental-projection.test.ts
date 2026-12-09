import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { project } from '../../src/domain/projection.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { approvedPolicyAdmission, seedV2TaskStateForDownstreamTest } from '../helpers/v2-admission-fixture.js';

const dirs: string[] = [];

afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function v2Service() {
  const dir = mkdtempSync(join(tmpdir(), 'incremental-projection-'));
  dirs.push(dir);
  const eventsDir = join(dir, 'events');
  const fixture = contractFixture();
  dirs.push(fixture.tempDir);
  const store = new FileEventStore(eventsDir);
  const service = new KanbanService(store, undefined, undefined, undefined, () => 'open');
  const approval = {
    ...fixture.index.approvals.get('approval-a')!, candidateDigest: fixture.policy.ref.digest,
    context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
  };
  const admission = approvedPolicyAdmission(fixture.policy, approval, 'open');
  const chain = await service.createChain({
    title: 'incremental', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
    executionContractVersion: 2, checklistContractVersion: 1,
    v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
  }, 'human');
  const task = await seedV2TaskStateForDownstreamTest(service, {
    chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
  });
  return { service, store, chain, task, eventsDir };
}

describe('incremental projection', () => {
  it('matches a full re-projection after in-process emits', async () => {
    const { service, store, chain, task } = await v2Service();
    await service.claimTask(task.id, 'system');
    const incremental = await service.snapshot();
    const full = project(store.readAllSync());
    expect(incremental.events.length).toBe(full.events.length);
    expect(incremental.chains.size).toBe(full.chains.size);
    expect(incremental.tasks.size).toBe(full.tasks.size);
    expect(incremental.chains.get(chain.id)?.status).toBe(full.chains.get(chain.id)?.status);
    expect(incremental.tasks.get(task.id)?.status).toBe(full.tasks.get(task.id)?.status);
  });

  it('picks up an event appended by another writer to the same log', async () => {
    const { service, chain, eventsDir } = await v2Service();
    const other = new FileEventStore(eventsDir);
    await other.append({
      chainId: chain.id, taskId: null, kind: 'chain/title-updated',
      payload: { from: 'incremental', to: 'incremental-renamed' }, author: 'human', at: Date.now(),
    });
    const state = await service.snapshot();
    expect(state.chains.get(chain.id)?.title).toBe('incremental-renamed');
  });

  it('re-projects from scratch after the log is purged', async () => {
    const { service, store, chain } = await v2Service();
    expect((await service.snapshot()).chains.has(chain.id)).toBe(true);
    await store.purge!(event => event.chainId === chain.id);
    const state = await service.snapshot();
    expect(state.chains.has(chain.id)).toBe(false);
    expect(state.events.length).toBe(0);
  });

  it('keeps appending unique seq numbers after an incremental projection', async () => {
    const { service, store, chain } = await v2Service();
    await service.snapshot();
    const before = store.readAllSync();
    const lastSeq = before[before.length - 1]!.seq;
    await otherAppend(store, chain.id);
    const after = store.readAllSync();
    expect(after[after.length - 1]!.seq).toBe(lastSeq + 1);
  });
});

async function otherAppend(store: FileEventStore, chainId: string): Promise<void> {
  await store.append({
    chainId, taskId: null, kind: 'chain/title-updated',
    payload: { from: 'a', to: 'b' }, author: 'human', at: Date.now(),
  });
}
