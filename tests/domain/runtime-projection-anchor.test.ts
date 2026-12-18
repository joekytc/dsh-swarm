import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { canonicalDigest, type PolicyBody, type RepoBinding } from '../../src/domain/execution-contract.js';
import { project } from '../../src/domain/projection.js';
import {
  deliveryAnchorForRepo,
  deliveryAnchorSetIssue,
  runtimeIndexFromWire,
  runtimeIndexToWire,
  type RuntimeDeliveryAnchor,
  type RuntimeIdentity,
} from '../../src/domain/runtime-execution.js';
import type { KanbanEvent } from '../../src/domain/types.js';

const temporaryDirs: string[] = [];

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const policySnapshot = {
  maxAttemptsPerRound: 3,
  maxCallsPerToolPerRound: 10,
  unchangedFailureLimit: 3,
  closeoutReminders: 1,
  maxTrueGreenFailures: 5,
  maxReworksPerRole: { pt: 3, dt: 3 },
  probeTimeoutMs: 5_000,
  launchTimeoutMs: 60_000,
  retryDelaysMs: [5_000, 10_000],
  heartbeat: { minIntervalMs: 60_000, maxCountedCalls: 240, maxTotalCalls: 15_000 },
};
const deliveryPolicySnapshot = { ...policySnapshot, deliveryAnchorVersion: 1 as const };

const primaryRepo = { repoDir: '/repo-primary', commonGitDir: null, baselineSha: 'a'.repeat(40), targetBranch: 'main' };
const additionalRepo = { repoDir: '/repo-additional', commonGitDir: null, baselineSha: 'b'.repeat(40), targetBranch: 'main' };
const taskTarget = { kind: 'task' as const, chainId: 'ch_v2', taskId: 'task_v2' };
const identity: RuntimeIdentity = {
  target: taskTarget, roundId: 'round-1', attemptId: 'attempt-1', sessionId: 'kbn-task_v2',
};

type StoredEvent = Omit<KanbanEvent, 'seq'>;

function ev(
  seq: number,
  chainId: string,
  kind: string,
  payload: Record<string, unknown>,
  taskId: string | null = null,
): StoredEvent {
  return { chainId, taskId, kind: kind as KanbanEvent['kind'], payload, author: 'system', at: seq };
}

function projected(events: StoredEvent[]): KanbanEvent[] {
  return events.map(event => ({ seq: event.at, ...event }));
}

function policyBody(repos: readonly RepoBinding[] = [primaryRepo, additionalRepo]): PolicyBody {
  const [repo, ...additionalRepos] = repos;
  return {
    repo: repo!,
    ...(additionalRepos.length ? { additionalRepos } : {}),
    targets: [{ id: 'target-0', text: 'Behavior 0', mandatory: true }],
    runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
    verificationRequirements: [{ targetId: 'target-0', layer: 'unit', method: 'automated', gapId: null }],
    exactFiles: ['src/a.ts'], gaps: [], featurePushRequired: false,
  };
}

function policyApproved(seq: number, body: PolicyBody): StoredEvent {
  const approvalId = 'approval-anchor';
  const ref = { id: 'policy-anchor', revision: 1, digest: canonicalDigest(body) };
  return ev(seq, 'ch_v2', 'contract/policy-approved', {
    chainId: 'ch_v2',
    policy: { ref, body, previous: null, sourceRefs: [approvalId] },
    approval: {
      id: approvalId, requestId: `request-${approvalId}`, candidateDigest: ref.digest,
      context: { kind: 'planning', sessionId: 'owner', repoDir: body.repo.repoDir },
      decision: 'approved', source: 'userQuestions', answeredAt: 1,
    },
  });
}

function baseEvents(body: PolicyBody): StoredEvent[] {
  return [
    ev(0, 'ch_v2', 'chain/created', {
      id: 'ch_v2', title: 'anchor test', status: 'executing', ownerSessionId: 'owner',
      executionContractVersion: 2, createdAt: 1,
    }),
    policyApproved(1, body),
    ev(2, 'ch_v2', 'runtime/adopted', { version: 1, policySnapshot: deliveryPolicySnapshot }),
    ev(3, 'ch_v2', 'task/created', {
      id: 'task_v2', chainId: 'ch_v2', title: 'D', assignee: 'd', mode: 'execute', status: 'todo',
      sessionId: identity.sessionId, reworkOfTaskId: null, parents: [],
    }, 'task_v2'),
    ev(4, 'ch_v2', 'runtime/round-opened', {
      target: taskTarget, roundId: 'round-1', previousRoundId: null,
      cause: 'initial', controlRef: 'initial:task_v2', policySnapshot: deliveryPolicySnapshot,
    }, 'task_v2'),
    ev(5, 'ch_v2', 'runtime/attempt-reserved', {
      identity, ordinal: 1, launchRequestId: 'launch-attempt-1',
    }, 'task_v2'),
  ];
}

function anchorFields(
  repoDir: string,
  baseSha: string,
  sourceTaskId: string | null = null,
): Omit<RuntimeDeliveryAnchor, 'identity' | 'chainId' | 'taskId'> {
  return {
    repoDir, commonGitDir: `${repoDir}/.git`, worktreeDir: `${repoDir}/.dsh-worktrees/task_v2`,
    branch: 'main', baseSha, sourceTaskId,
    initialStatusSha256: 'c'.repeat(64), initialFiles: [],
  };
}

function anchorEvent(seq: number, repoDir: string, baseSha: string, sourceTaskId: string | null = null): StoredEvent {
  return ev(seq, 'ch_v2', 'runtime/delivery-anchor-bound', {
    identity, chainId: 'ch_v2', taskId: 'task_v2', ...anchorFields(repoDir, baseSha, sourceTaskId),
  }, 'task_v2');
}

function claimed(seq: number): StoredEvent {
  return ev(seq, 'ch_v2', 'task/claimed', {}, 'task_v2');
}

function attemptStarted(seq: number): StoredEvent {
  return ev(seq, 'ch_v2', 'runtime/attempt-started', {
    identity, turn: 1, step: 1, sessionStartSeq: 0,
    roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
  }, 'task_v2');
}

function sessionCreated(seq: number): StoredEvent {
  return ev(seq, 'ch_v2', 'task/session-created', {
    sessionId: identity.sessionId, runtimeIdentity: identity,
  }, 'task_v2');
}

async function serviceStore(events: StoredEvent[]): Promise<FileEventStore> {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-anchor-'));
  temporaryDirs.push(dir);
  const store = new FileEventStore(join(dir, 'events'));
  await store.appendBatch(events);
  return store;
}

describe('per-repository runtime delivery anchors', () => {
  it('binds two retained anchors for one D task on two different approved repositories in approved order', () => {
    const events = [
      ...baseEvents(policyBody()),
      anchorEvent(6, additionalRepo.repoDir, additionalRepo.baselineSha),
      anchorEvent(7, primaryRepo.repoDir, primaryRepo.baselineSha),
    ];
    const state = project(projected(events));
    expect(state.runtime.deliveryAnchors.get('task_v2')).toHaveLength(2);
    expect(state.runtime.deliveryAnchors.get('task_v2')).toMatchObject([
      { repoDir: primaryRepo.repoDir, baseSha: primaryRepo.baselineSha, identity },
      { repoDir: additionalRepo.repoDir, baseSha: additionalRepo.baselineSha, identity },
    ]);
  });

  it('rejects a duplicate delivery anchor for the same repository on one D task', () => {
    const duplicate = [
      ...baseEvents(policyBody()),
      anchorEvent(6, primaryRepo.repoDir, primaryRepo.baselineSha),
      anchorEvent(7, primaryRepo.repoDir, primaryRepo.baselineSha),
    ];
    expect(() => project(projected(duplicate))).toThrow(/anchor-duplicate-for-repo/);
    const distinct = [
      ...baseEvents(policyBody()),
      anchorEvent(6, primaryRepo.repoDir, primaryRepo.baselineSha),
      anchorEvent(7, additionalRepo.repoDir, additionalRepo.baselineSha),
    ];
    expect(project(projected(distinct)).runtime.deliveryAnchors.get('task_v2')).toHaveLength(2);
  });

  it('rejects an anchor for an unapproved repository and recovers after the approved binding is added', async () => {
    const primaryOnly = policyBody([primaryRepo]);
    const fullPolicy = policyBody([primaryRepo, additionalRepo]);
    const unapproved = anchorEvent(6, additionalRepo.repoDir, additionalRepo.baselineSha);
    expect(() => project(projected([...baseEvents(primaryOnly), unapproved])))
      .toThrow(/approved repository baseline/);
    const recovered = project(projected([...baseEvents(fullPolicy), unapproved]));
    expect(recovered.runtime.deliveryAnchors.get('task_v2')).toHaveLength(1);
    expect(recovered.runtime.deliveryAnchors.get('task_v2')?.[0]?.repoDir).toBe(additionalRepo.repoDir);

    const rejectedService = new KanbanService(await serviceStore(baseEvents(primaryOnly)));
    await expect(rejectedService.bindRuntimeDeliveryAnchor(identity, anchorFields(additionalRepo.repoDir, additionalRepo.baselineSha)))
      .rejects.toThrow(/approved repository baseline/);
    expect(rejectedService.snapshotSync().runtime.deliveryAnchors.get('task_v2')).toBeUndefined();

    const recoveredService = new KanbanService(await serviceStore(baseEvents(fullPolicy)));
    await recoveredService.bindRuntimeDeliveryAnchor(identity, anchorFields(additionalRepo.repoDir, additionalRepo.baselineSha));
    expect(recoveredService.snapshotSync().runtime.deliveryAnchors.get('task_v2')).toHaveLength(1);
    expect(recoveredService.snapshotSync().runtime.deliveryAnchors.get('task_v2')).toMatchObject([
      { repoDir: additionalRepo.repoDir, baseSha: additionalRepo.baselineSha },
    ]);
  });

  it('requires one anchor for every approved repository before the D attempt starts', async () => {
    const body = policyBody();
    const missing = [
      ...baseEvents(body),
      anchorEvent(6, primaryRepo.repoDir, primaryRepo.baselineSha),
      claimed(7), attemptStarted(8),
    ];
    expect(() => project(projected(missing))).toThrow(/anchor-missing-for-repo/);
    const recoveredEvents = [
      ...baseEvents(body),
      anchorEvent(6, primaryRepo.repoDir, primaryRepo.baselineSha),
      anchorEvent(7, additionalRepo.repoDir, additionalRepo.baselineSha),
      claimed(8), attemptStarted(9),
    ];
    const recovered = project(projected(recoveredEvents));
    expect(recovered.runtime.deliveryAnchors.get('task_v2')).toHaveLength(2);
    expect([...recovered.tasks.values()].filter(task => task.assignee === 'd' && task.mode === 'execute')).toHaveLength(1);

    const service = new KanbanService(await serviceStore(baseEvents(body)));
    await service.bindRuntimeDeliveryAnchor(identity, anchorFields(primaryRepo.repoDir, primaryRepo.baselineSha));
    const activation = { roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [] };
    await expect(service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, activation))
      .rejects.toThrow(/anchor-missing-for-repo/);
    await service.bindRuntimeDeliveryAnchor(identity, anchorFields(additionalRepo.repoDir, additionalRepo.baselineSha));
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, activation);
    expect(service.snapshotSync().runtime.deliveryAnchors.get('task_v2')).toHaveLength(2);
  });

  it('rejects a divergent same-repository anchor, then recovers by reusing the bound anchor and starting the attempt', async () => {
    const body = policyBody([primaryRepo]);
    const service = new KanbanService(await serviceStore(baseEvents(body)));
    const original = anchorFields(primaryRepo.repoDir, primaryRepo.baselineSha);
    await service.bindRuntimeDeliveryAnchor(identity, original);
    const divergent = { ...original, worktreeDir: primaryRepo.repoDir + '/.dsh-worktrees/divergent' };
    let message = '';
    try {
      await service.bindRuntimeDeliveryAnchor(identity, divergent);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/anchor-duplicate-for-repo/);
    expect(message).toMatch(/reuse the existing anchor unchanged/);
    expect(message).not.toMatch(/fresh attempt/i);
    expect(service.snapshotSync().runtime.deliveryAnchors.get('task_v2')).toMatchObject([original]);
    await expect(service.bindRuntimeDeliveryAnchor(identity, original)).resolves.toBeUndefined();
    const activation = { roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [] };
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, activation);
    expect(service.snapshotSync().runtime.deliveryAnchors.get('task_v2')).toMatchObject([original]);
  });

  it('round-trips the new anchor wire shape and normalizes a legacy single-anchor entry', () => {
    const single = policyBody([primaryRepo]);
    const events = [
      ...baseEvents(single),
      anchorEvent(6, primaryRepo.repoDir, primaryRepo.baselineSha),
      sessionCreated(7), claimed(8), attemptStarted(9),
    ];
    const state = project(projected(events));
    const anchors = state.runtime.deliveryAnchors.get('task_v2');
    expect(anchors).toHaveLength(1);
    const wire = runtimeIndexToWire(state.runtime);
    expect(wire.deliveryAnchors).toEqual([['task_v2', [expect.objectContaining({
      repoDir: primaryRepo.repoDir, baseSha: primaryRepo.baselineSha,
    })]]]);
    const restored = runtimeIndexFromWire(wire);
    expect(restored.deliveryAnchors.get('task_v2')).toEqual(anchors);
    const anchor = anchors![0]!;
    const legacyWire: typeof wire = {
      ...wire,
      deliveryAnchors: [['task_v2', anchor] as [string, RuntimeDeliveryAnchor]],
    };
    const legacyRestored = runtimeIndexFromWire(legacyWire);
    expect(legacyRestored.deliveryAnchors.get('task_v2')).toEqual([anchor]);
  });

  it('rejects missing source evidence for a multi-repository rework and retains primary-only recovery', async () => {
    const sourceTaskId = 'task_source';
    const sourceCommit = 'e'.repeat(40);
    const reworkBase = (body: PolicyBody): StoredEvent[] => [
      ev(0, 'ch_v2', 'chain/created', {
        id: 'ch_v2', title: 'rework anchor test', status: 'executing', ownerSessionId: 'owner',
        executionContractVersion: 2, createdAt: 1,
      }),
      policyApproved(1, body),
      ev(2, 'ch_v2', 'runtime/adopted', { version: 1, policySnapshot: deliveryPolicySnapshot }),
      ev(3, 'ch_v2', 'task/created', {
        id: sourceTaskId, chainId: 'ch_v2', title: 'completed D', assignee: 'd', mode: 'execute',
        status: 'todo', sessionId: 'kbn-task_source', reworkOfTaskId: null, parents: [],
      }, sourceTaskId),
      ev(4, 'ch_v2', 'task/claimed', {}, sourceTaskId),
      ev(5, 'ch_v2', 'task/completed', {
        summary: 'accepted source delivery', metadata: { commit_hash: sourceCommit }, completedAt: 2,
      }, sourceTaskId),
      ev(6, 'ch_v2', 'task/created', {
        id: 'task_v2', chainId: 'ch_v2', title: 'D rework', assignee: 'd', mode: 'execute',
        status: 'todo', sessionId: identity.sessionId, reworkOfTaskId: sourceTaskId, parents: [sourceTaskId],
      }, 'task_v2'),
      ev(7, 'ch_v2', 'runtime/round-opened', {
        target: taskTarget, roundId: 'round-1', previousRoundId: null,
        cause: 'initial', controlRef: 'initial:task_v2', policySnapshot: deliveryPolicySnapshot,
      }, 'task_v2'),
      ev(8, 'ch_v2', 'runtime/attempt-reserved', {
        identity, ordinal: 1, launchRequestId: 'launch-attempt-1',
      }, 'task_v2'),
    ];
    const reworkAnchor = anchorEvent(9, primaryRepo.repoDir, sourceCommit, sourceTaskId);
    const fullPolicy = policyBody([primaryRepo, additionalRepo]);
    const primaryOnly = policyBody([primaryRepo]);
    expect(() => project(projected([...reworkBase(fullPolicy), reworkAnchor])))
      .toThrow(/rework-source/);
    const recovered = project(projected([...reworkBase(primaryOnly), reworkAnchor]));
    expect(recovered.runtime.deliveryAnchors.get('task_v2')).toHaveLength(1);

    const rejectedService = new KanbanService(await serviceStore(reworkBase(fullPolicy)));
    await expect(rejectedService.bindRuntimeDeliveryAnchor(identity, anchorFields(primaryRepo.repoDir, sourceCommit, sourceTaskId)))
      .rejects.toThrow(/rework-source/);
    expect(rejectedService.snapshotSync().runtime.deliveryAnchors.get('task_v2')).toBeUndefined();
    const recoveredService = new KanbanService(await serviceStore(reworkBase(primaryOnly)));
    await recoveredService.bindRuntimeDeliveryAnchor(identity, anchorFields(primaryRepo.repoDir, sourceCommit, sourceTaskId));
    expect(recoveredService.snapshotSync().runtime.deliveryAnchors.get('task_v2')).toHaveLength(1);
  });

  it('binds rework only to ordered source anchors and delivered commits, then replays the same facts', async () => {
    const sourceId = 'source';
    const sourceTarget = { ...taskTarget, taskId: sourceId };
    const sourceIdentity = { ...identity, target: sourceTarget, sessionId: 'kbn-source', roundId: 'source-round', attemptId: 'source-attempt' };
    const repos = [primaryRepo, additionalRepo, { ...additionalRepo, repoDir: '/third', targetBranch: 'feature/third' }];
    const body = policyBody(repos);
    const commits = ['d', 'e', 'f'].map(digit => digit.repeat(40));
    const deliveries = repos.map((repo, i) => ({ repo: repo.repoDir, branch: repo.targetBranch, commit_hash: commits[i]!,
      worktree_dir: anchorFields(repo.repoDir, repo.baselineSha).worktreeDir }));
    const [primary, ...extras] = deliveries;
    const events = (additional = extras, omitLast = false): StoredEvent[] => {
      const base = baseEvents(body);
      base[3]!.payload.reworkOfTaskId = sourceId;
      const stream = [...base.slice(0, 3),
        ev(3, 'ch_v2', 'task/created', { ...base[3]!.payload, id: sourceId, sessionId: sourceIdentity.sessionId, reworkOfTaskId: null }, sourceId),
        ev(4, 'ch_v2', 'runtime/round-opened', { ...base[4]!.payload, target: sourceTarget, roundId: sourceIdentity.roundId, controlRef: 'initial:source' }, sourceId),
        ev(5, 'ch_v2', 'runtime/attempt-reserved', { identity: sourceIdentity, ordinal: 1, launchRequestId: 'source-launch' }, sourceId),
        ...repos.slice(0, omitLast ? 2 : 3).map((repo, i) => ev(6 + i, 'ch_v2', 'runtime/delivery-anchor-bound', {
          identity: sourceIdentity, chainId: 'ch_v2', taskId: sourceId, ...anchorFields(repo.repoDir, repo.baselineSha), branch: repo.targetBranch,
        }, sourceId)),
        ev(9, 'ch_v2', 'task/claimed', {}, sourceId),
        ev(10, 'ch_v2', 'task/completed', { summary: 'delivered', metadata: { ...primary, additional_deliveries: additional }, completedAt: 10 }, sourceId),
        ...base.slice(3)];
      return stream.map((event, at) => ({ ...event, at }));
    };
    const fields = repos.map((repo, i) => ({ ...anchorFields(repo.repoDir, commits[i]!, sourceId), branch: repo.targetBranch }));
    const first = anchorEvent(14, primaryRepo.repoDir, commits[0]!, sourceId);
    for (const invalid of [events(extras.slice(0, 1)), events([...extras].reverse()), events(extras, true),
      events([{ ...extras[0]!, branch: 'wrong' }, extras[1]!]), events([{ ...extras[0]!, worktree_dir: '/elsewhere' }, extras[1]!])]) {
      expect(() => project(projected([...invalid, first]))).toThrow(/rework-source/);
      const service = new KanbanService(await serviceStore(invalid));
      await expect(service.bindRuntimeDeliveryAnchor(identity, fields[0]!)).rejects.toThrow(/rework-source/);
      expect(service.snapshotSync().runtime.deliveryAnchors.has(taskTarget.taskId)).toBe(false);
    }
    const service = new KanbanService(await serviceStore(events()));
    await service.bindRuntimeDeliveryAnchor(identity, fields[0]!);
    for (const mismatch of [{ baseSha: commits[0]! }, { branch: 'wrong' }, { commonGitDir: '/other' }, { worktreeDir: '/other' }, { repoDir: '/other' }]) {
      await expect(service.bindRuntimeDeliveryAnchor(identity, { ...fields[1]!, ...mismatch })).rejects.toThrow(/rework-source/);
      expect(() => project(projected([...events(), first, ev(15, 'ch_v2', 'runtime/delivery-anchor-bound', {
        identity, chainId: taskTarget.chainId, taskId: taskTarget.taskId, ...fields[1]!, ...mismatch,
      }, taskTarget.taskId)]))).toThrow(/rework-source/);
    }
    for (const item of fields) await service.bindRuntimeDeliveryAnchor(identity, item);
    const state = service.snapshotSync();
    expect(state.runtime.deliveryAnchors.get(taskTarget.taskId)).toMatchObject(fields);
    expect(project(state.events).runtime.deliveryAnchors.get(taskTarget.taskId)).toMatchObject(fields);
  });

  it('keeps the legacy single-anchor fallback when the only anchor omits repoDir', () => {
    const legacy = {
      identity, chainId: 'ch_v2', taskId: 'task_v2',
      ...anchorFields(primaryRepo.repoDir, primaryRepo.baselineSha), repoDir: undefined,
    } as unknown as RuntimeDeliveryAnchor;
    const runtime = {
      deliveryAnchors: new Map<string, readonly RuntimeDeliveryAnchor[]>([['task_v2', [legacy]]]),
    };
    expect(deliveryAnchorForRepo(runtime, 'task_v2', primaryRepo.repoDir)).toBe(legacy);
  });

  it('does not fall back to a repoDir-less anchor when multiple anchors exist', () => {
    const legacy = {
      identity, chainId: 'ch_v2', taskId: 'task_v2',
      ...anchorFields(primaryRepo.repoDir, primaryRepo.baselineSha), repoDir: undefined,
    } as unknown as RuntimeDeliveryAnchor;
    const additional: RuntimeDeliveryAnchor = {
      identity, chainId: 'ch_v2', taskId: 'task_v2',
      ...anchorFields(additionalRepo.repoDir, additionalRepo.baselineSha),
    };
    const anchors = [legacy, additional] as const;
    const runtime = {
      deliveryAnchors: new Map<string, readonly RuntimeDeliveryAnchor[]>([['task_v2', anchors]]),
    };
    expect(deliveryAnchorForRepo(runtime, 'task_v2', primaryRepo.repoDir)).toBeUndefined();
    expect(deliveryAnchorForRepo(runtime, 'task_v2', additionalRepo.repoDir)).toBe(additional);
    expect(deliveryAnchorSetIssue({
      anchors, chainId: 'ch_v2', taskId: 'task_v2',
      approvedRepoDirs: [primaryRepo.repoDir, additionalRepo.repoDir],
      target: taskTarget, sessionId: identity.sessionId,
    })).toMatchObject({ code: 'anchor-missing-for-repo', missingRepoDirs: [primaryRepo.repoDir] });
  });
});
