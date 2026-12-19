import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, existsSync, realpathSync } from 'node:fs';
import { project } from '../../src/domain/projection.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FileEventStore } from '../../src/domain/event-store.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import type { EventKind } from '../../src/domain/types.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import type { PolicyBody } from '../../src/domain/execution-contract.js';
import { recheckOcrBlock, matchesOcrBlockBinding } from '../../src/services/ocr-block-recheck.js';

async function fixture(options: { executable?: string; cwdMismatch?: boolean; author?: string; parent?: boolean; wrongIdentity?: boolean; wrongKind?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ocr-block-recheck-')));
  const workspace = join(root, 'workspace');
  const cwd = options.parent ? join(root, 'repo') : workspace;
  mkdirSync(workspace, { recursive: true });
  mkdirSync(join(cwd, 'node_modules', '.bin'), { recursive: true });
  const bin = join(cwd, 'node_modules', '.bin', 'ocr');
  writeFileSync(bin, options.executable ?? '#!/bin/sh\nprintf "1.2.3\\n"\n');
  chmodSync(bin, 0o755);
  const store = new FileEventStore(join(root, 'events'));
  const chainId = 'chain'; const taskId = 'dt';
  const target = { kind: 'task' as const, chainId, taskId };
  const identity = { target, roundId: 'round', attemptId: 'attempt', sessionId: 'session' };
  const policySnapshot = { ...DEFAULT_RUNTIME_POLICY, deliveryAnchorVersion: 1 as const };
  const add = (kind: string, payload: Record<string, unknown>, task: string | null = null, author = 'system') => ({ chainId, taskId: task, kind: kind as EventKind, payload, author, at: 1 });
  // On a v2 chain the approved policy is the only repository authority, so the
  // replay needs one that binds the same repository as the spec card.
  const policyBody: PolicyBody = {
    repo: { repoDir: cwd, commonGitDir: null, baselineSha: null, targetBranch: 'main', baseBranch: 'main' },
    targets: [{ id: 'target-tests', text: 'Run the approved checks', mandatory: true }],
    runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
    verificationRequirements: [{ targetId: 'target-tests', layer: 'unit', method: 'automated', gapId: null }],
    exactFiles: [], gaps: [], featurePushRequired: false,
  };
  const policyRef = { id: 'policy-ocr', revision: 1, digest: canonicalDigest(policyBody) };
  const approval = {
    id: 'approval-ocr', requestId: 'request-ocr', candidateDigest: policyRef.digest,
    context: { kind: 'planning' as const, sessionId: 'owner', repoDir: cwd },
    decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 1,
  };
  await store.appendBatch([
    add('chain/created', { id: chainId, title: 'chain', ownerSessionId: 'owner', executionContractVersion: 2, workspaceDir: workspace }),
    add('runtime/adopted', { version: 1, policySnapshot }),
    ...(options.parent ? [
      add('spec-card/created', { id: 'spec', chainId, status: 'approved', attachments: [{ kind: 'file-prefetch', ref: cwd }] }),
      add('task/created', { id: 'd', chainId, title: 'D', assignee: 'd', mode: 'execute', body: `TARGET_REPO=${cwd}`, parents: [] }, 'd'),
      add('contract/policy-approved', {
        chainId,
        policy: { ref: policyRef, body: policyBody, previous: null, sourceRefs: [approval.id] },
        approval,
      }),
    ] : []),
    add('task/created', { id: taskId, chainId, title: 'DT', assignee: 'dt', mode: 'review-impl', parents: options.parent ? ['d'] : [] }, taskId),
    add('runtime/round-opened', { target, roundId: 'round', previousRoundId: null, cause: 'initial', controlRef: 'initial:dt', policySnapshot }, taskId),
    add('runtime/attempt-reserved', { identity, ordinal: 1, launchRequestId: 'launch' }, taskId),
    add('runtime/attempt-ended', { identity: options.wrongIdentity ? { ...identity, sessionId: 'wrong-session' } : identity, outcome: 'failure', failure: { code: 'real-blocker', category: 'environment-unavailable', detail: 'old reason', blocker: { kind: options.wrongKind ? 'other' : 'ocr-preflight-unavailable', cwd: options.cwdMismatch ? root : cwd } }, evidenceRefs: [] }, taskId, options.author),
    add('task/blocked', { reason: 'old reason' }, taskId),
  ]);
  return { store, root, cwd, bin, identity, taskId };
}

describe('OCR blocker recheck', () => {
  it('replays persisted state and executes the actual local CLI', async () => {
    const f = await fixture();
    const before = await f.store.readAll();
    const result = await recheckOcrBlock(f.store, f.taskId);
    expect(result).toMatchObject({ ok: true, probe: { installed: true, version: '1.2.3', binPath: f.bin }, binding: { identity: f.identity, cwd: f.cwd, endedSeq: 5, blockedSeq: 6 } });
    expect(await f.store.readAll()).toEqual(before);
  });

  it('resolves the D parent repository instead of the chain workspace', async () => {
    const f = await fixture({ parent: true });
    expect(await recheckOcrBlock(f.store, f.taskId)).toMatchObject({ ok: true, binding: { cwd: f.cwd }, probe: { binPath: f.bin, version: '1.2.3' } });
  });

  it('reports a real failing executable without treating old reason as proof', async () => {
    const f = await fixture({ executable: '#!/bin/sh\nexit 7\n' });
    expect(await recheckOcrBlock(f.store, f.taskId)).toMatchObject({ ok: false, code: 'ocr-unavailable', probe: { installed: false, binPath: f.bin } });
  });

  it('rejects a changed target directory before executing it', async () => {
    const f = await fixture({ cwdMismatch: true });
    expect(await recheckOcrBlock(f.store, f.taskId)).toMatchObject({ ok: false, code: 'cwd-mismatch' });
  });

  it('invalidates the binding when the task is unblocked and blocked again', async () => {
    const f = await fixture();
    const result = await recheckOcrBlock(f.store, f.taskId);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected successful probe');
    expect(matchesOcrBlockBinding(project(await f.store.readAll()), result.binding)).toBe(true);
    await f.store.appendBatch([
      { chainId: 'chain', taskId: f.taskId, kind: 'task/unblocked', payload: {}, author: 'human', at: 2 },
      { chainId: 'chain', taskId: f.taskId, kind: 'task/blocked', payload: { reason: 'other' }, author: 'system', at: 3 },
    ]);
    expect(matchesOcrBlockBinding(project(await f.store.readAll()), result.binding)).toBe(false);
    expect(await recheckOcrBlock(f.store, f.taskId)).toMatchObject({ ok: false, code: 'invalid-block' });
  });

  it('rejects state changes while the real probe runs', async () => {
    const f = await fixture();
    const marker = join(f.root, 'started');
    const gate = join(f.root, 'continue');
    writeFileSync(f.bin, `#!/bin/sh\ntouch '${marker}'\nwhile [ ! -f '${gate}' ]; do sleep 0.02; done\necho 1.2.3\n`);
    const pending = recheckOcrBlock(f.store, f.taskId);
    for (let i = 0; i < 100 && !existsSync(marker); i++) await new Promise(resolve => setTimeout(resolve, 10));
    expect(existsSync(marker)).toBe(true);
    await f.store.append({ chainId: 'chain', taskId: f.taskId, kind: 'task/unblocked', payload: {}, author: 'human', at: 2 });
    writeFileSync(gate, '');
    expect(await pending).toMatchObject({ ok: false, code: 'stale' });
  });

  it.each([{ wrongIdentity: true }, { wrongKind: true }])('rejects mismatched persisted attempt or blocker: %j', async options => {
    const f = await fixture(options);
    expect(await recheckOcrBlock(f.store, f.taskId)).toMatchObject({ ok: false, code: 'invalid-block' });
  });

  it('rejects an untrusted attempt end', async () => {
    const f = await fixture({ author: 'human' });
    expect(await recheckOcrBlock(f.store, f.taskId)).toMatchObject({ ok: false });
  });
});
