import { describe, expect, it, vi } from 'vitest';
import { requestTddPlanConfirmation, type UserQuestionsLike } from '../../src/services/tdd-plan-confirmation.js';
import { tddPlanSha256 } from '../../src/domain/tdd-plan.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
const plan = { version: 1 as const, mode: 'tdd' as const, existingRunner: { runner: 'Vitest', command: ['pnpm', 'vitest', 'run', 'tests/a.test.js'], source: 'package.json#vitest', testPattern: ['tests/**/*.test.js'], evidence: ['package.json#vitest'] } };
const request = { plan, context: { kind: 'spec-card' as const, chainId: 'ch_test', specCardId: 'sc_test', revision: 0 } };
describe('scoped TDD approval', () => {
  it('routes the request to the exact executing agent', async () => {
    const agent = { session: { id: 'live-root' } };
    const ask = vi.fn<UserQuestionsLike['ask']>(async (received) => {
      expect(received.agent).toBe(agent);
      expect(received.signal).toBeInstanceOf(AbortSignal);
      return { answers: [{ id: 'tdd-plan-approval', selected: ['批准本次修订'] }] };
    });
    await expect(requestTddPlanConfirmation({ ask }, request, { agent })).resolves.toMatchObject({ ok: true });
  });
  it.each(['timeout', 'caller-abort', 'already-aborted'])('cancels the outstanding question on %s', async (scenario) => {
    vi.useFakeTimers();
    try {
      const caller = new AbortController();
      let outstanding = 0;
      let receivedSignal: AbortSignal | undefined;
      const ask: UserQuestionsLike['ask'] = async ({ signal }) => {
        receivedSignal = signal;
        outstanding++;
        try {
          return await new Promise<never>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
            if (signal?.aborted) reject(signal.reason);
          });
        } finally { outstanding--; }
      };
      if (scenario === 'already-aborted') caller.abort(new Error('cancelled'));
      const pending = requestTddPlanConfirmation({ ask }, request, { signal: caller.signal });
      if (scenario === 'timeout') await vi.advanceTimersByTimeAsync(120000);
      else {
        caller.abort(new Error('cancelled'));
        await vi.advanceTimersByTimeAsync(120000);
      }
      await expect(pending).resolves.toMatchObject({ ok: false, reason: scenario === 'timeout' ? 'timeout' : 'cancelled' });
      expect(outstanding).toBe(0);
      if (receivedSignal) expect(receivedSignal.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it('binds an explicit UI answer to normalized plan and context', async () => {
    const ask = vi.fn(async () => ({ answers: [{ id: 'tdd-plan-approval', selected: ['批准本次修订'] }] }));
    await expect(requestTddPlanConfirmation({ ask }, request)).resolves.toEqual({ ok: true, planSha256: tddPlanSha256(plan), context: request.context });
    expect(ask.mock.calls[0]).toBeDefined();
  });
  it('waits for the answerer cancellation cleanup before settling the tool confirmation', async () => {
    vi.useFakeTimers();
    try {
      const caller = new AbortController();
      let cleanedUp = false;
      let settled = false;
      const ask: UserQuestionsLike['ask'] = ({ signal }) => new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          setTimeout(() => { cleanedUp = true; reject(signal.reason); }, 25);
        }, { once: true });
      });
      const pending = requestTddPlanConfirmation({ ask }, request, { signal: caller.signal }).then(result => { settled = true; return result; });
      caller.abort(new Error('cancelled'));
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(25);
      await expect(pending).resolves.toMatchObject({ ok: false, reason: 'cancelled' });
      expect(cleanedUp).toBe(true);
    } finally { vi.useRealTimers(); }
  });
  it('fails closed without a service or on cancellation', async () => {
    await expect(requestTddPlanConfirmation(undefined, request)).resolves.toMatchObject({ ok: false, reason: 'service-unavailable' });
    await expect(requestTddPlanConfirmation({ ask: async () => ({ answers: [{ id: 'tdd-plan-approval', selected: ['取消并保持阻塞'] }] }) }, request)).resolves.toMatchObject({ ok: false, reason: 'declined' });
  });
  it.each([
    { answers: [] }, { answers: [{ id: 'wrong', selected: ['批准本次修订'] }] },
    { answers: [{ id: 'tdd-plan-approval', selected: ['批准本次修订'], custom: 'approve' }] },
    { answers: [{ id: 'tdd-plan-approval', selected: ['批准本次修订', '取消并保持阻塞'] }] },
  ])('rejects malformed answers %j', async (answer) => {
    await expect(requestTddPlanConfirmation({ ask: async () => answer }, request)).resolves.toMatchObject({ ok: false, reason: 'invalid-answer' });
  });
  it('rejects a null UI response as malformed rather than a timeout', async () => {
    await expect(requestTddPlanConfirmation({ ask: async () => null as never }, request)).resolves.toMatchObject({ ok: false, reason: 'invalid-answer' });
  });
  it('times out after 120 seconds', async () => {
    vi.useFakeTimers();
    try {
      const pending = requestTddPlanConfirmation({ ask: ({ signal }) => new Promise<never>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      }) }, request);
      await vi.advanceTimersByTimeAsync(120000);
      await expect(pending).resolves.toMatchObject({ ok: false, reason: 'timeout' });
    } finally { vi.useRealTimers(); }
  });

  it('returns a store-backed receipt only for the exact planning policy UI answer', async () => {
    const api = await import('../../src/services/tdd-plan-confirmation.js') as typeof import('../../src/services/tdd-plan-confirmation.js') & {
      requestPlanningPolicyApproval?: (request: unknown) => Promise<unknown>;
    };
    const approve = api.requestPlanningPolicyApproval;
    expect(approve).toBeTypeOf('function');
    if (!approve) return;

    const policyCandidate = {
      repo: { repoDir: '/workspace/repo', commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
      targets: [{ id: 'story-1', text: 'Preserve behavior', mandatory: true }],
      runnerConstraints: ['vitest run tests/a.test.ts'], dependencyGrants: [], environmentEffects: [],
      verificationRequirements: [{ targetId: 'story-1', layer: 'unit', method: 'automated', gapId: null }],
      exactFiles: ['tests/a.test.ts'], gaps: [], featurePushRequired: false,
    };
    const objects = new Map<string, unknown>();
    const artifactStore = {
      async putJson(value: unknown) {
        const sha256 = canonicalDigest(value);
        const ref = { path: `objects/${sha256}.json`, sha256, mediaType: 'application/json', complete: true };
        objects.set(ref.path, structuredClone(value));
        return ref;
      },
      async readJson(ref: { path: string }) {
        if (!objects.has(ref.path)) throw new Error('missing artifact');
        return structuredClone(objects.get(ref.path));
      },
      async putOutput() { throw new Error('not used'); },
    };
    const agent = { session: { id: 'live-main' } };
    let captured: Parameters<UserQuestionsLike['ask']>[0] | undefined;
    const ask = vi.fn<UserQuestionsLike['ask']>(async (received) => {
      captured = received;
      return { answers: [{ id: 'planning-policy-approval', selected: ['批准该执行策略'] }] };
    });

    const result = await approve({
      userQuestions: { ask }, artifactStore, policyCandidate,
      context: { sessionId: 'session_main', repoDir: '/workspace/repo' },
      sourceRefs: ['requirements.md'],
      execution: { agent },
    });

    expect(captured?.agent).toBe(agent);
    expect(captured?.signal).toBeInstanceOf(AbortSignal);
    expect(captured?.questions).toHaveLength(1);
    expect(captured?.questions[0]?.detail).toContain('"candidateDigest"');
    expect(JSON.parse(captured?.questions[0]?.detail ?? '{}').policyCandidate.runnerConstraints).toEqual(policyCandidate.runnerConstraints);
    expect(result).toMatchObject({ ok: true, receipt: {
      candidateDigest: canonicalDigest(policyCandidate), source: 'userQuestions', decision: 'approved',
      context: { kind: 'planning', sessionId: 'session_main', repoDir: '/workspace/repo' },
    }, approvalRef: expect.any(String), policy: { body: policyCandidate, previous: null } });
    expect(ask).toHaveBeenCalledTimes(1);
    const approvalRef = JSON.parse((result as { approvalRef: string }).approvalRef) as { path: string };
    expect(await artifactStore.readJson(approvalRef)).toEqual({
      version: 1, kind: 'planning-policy-approval', receipt: (result as { receipt: unknown }).receipt,
      runnerScanRef: null, runnerScanDigest: null,
    });
  });

  it('does not persist a policy receipt after cancellation, malformed answer, or store absence', async () => {
    const api = await import('../../src/services/tdd-plan-confirmation.js') as typeof import('../../src/services/tdd-plan-confirmation.js') & {
      requestPlanningPolicyApproval?: (request: unknown) => Promise<unknown>;
    };
    const approve = api.requestPlanningPolicyApproval;
    expect(approve).toBeTypeOf('function');
    if (!approve) return;

    const policyCandidate = {
      repo: { repoDir: '/workspace/repo', commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
      targets: [{ id: 'story-1', text: 'Preserve behavior', mandatory: true }],
      runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
      verificationRequirements: [{ targetId: 'story-1', layer: 'docs', method: 'docs-only', gapId: null }],
      exactFiles: [], gaps: [], featurePushRequired: false,
    };
    const writes = vi.fn(async () => ({ path: 'objects/a.json', sha256: 'a'.repeat(64), mediaType: 'application/json', complete: true }));
    const artifactStore = { putJson: writes, readJson: async () => ({}), putOutput: async () => { throw new Error('not used'); } };
    for (const answer of [
      { answers: [{ id: 'planning-policy-approval', selected: ['取消并保持阻塞'] }] },
      { answers: [{ id: 'wrong', selected: ['批准该执行策略'] }] },
    ]) {
      const result = await approve({
        userQuestions: { ask: async () => answer }, artifactStore, policyCandidate,
        context: { sessionId: 'session_main', repoDir: '/workspace/repo' },
        execution: { agent: { session: { id: 'live-main' } } },
      });
      expect(result).toMatchObject({ ok: false });
    }
    const unavailable = await approve({
      userQuestions: { ask: async () => ({ answers: [] }) }, artifactStore: undefined, policyCandidate,
      context: { sessionId: 'session_main', repoDir: '/workspace/repo' },
      execution: { agent: { session: { id: 'live-main' } } },
    });
    expect(unavailable).toMatchObject({ ok: false });
    expect(writes).not.toHaveBeenCalled();
  });

  it.each(['caller-cancel', 'timeout'] as const)('keeps planning approval fail-closed after %s', async (scenario) => {
    vi.useFakeTimers();
    try {
      const policyCandidate = {
        repo: { repoDir: '/workspace/repo', commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
        targets: [{ id: 'story-1', text: 'Preserve behavior', mandatory: true }],
        runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
        verificationRequirements: [{ targetId: 'story-1', layer: 'docs', method: 'docs-only', gapId: null }],
        exactFiles: [], gaps: [], featurePushRequired: false,
      };
      const writes = vi.fn(async () => ({ path: 'objects/a.json', sha256: 'a'.repeat(64), mediaType: 'application/json', complete: true }));
      const artifactStore = { putJson: writes, readJson: async () => ({}), putOutput: async () => { throw new Error('not used'); } };
      const caller = new AbortController();
      let receivedSignal: AbortSignal | undefined;
      const ask = vi.fn<UserQuestionsLike['ask']>(({ signal }) => new Promise((_resolve, reject) => {
        receivedSignal = signal;
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      }));
      const pending = (await import('../../src/services/tdd-plan-confirmation.js')).requestPlanningPolicyApproval({
        userQuestions: { ask }, artifactStore, policyCandidate,
        context: { sessionId: 'session_main', repoDir: '/workspace/repo' },
        sourceRefs: ['requirements.md'], execution: { agent: { session: { id: 'live-main' } }, signal: caller.signal },
      });
      if (scenario === 'caller-cancel') caller.abort(new Error('caller cancelled'));
      else await vi.advanceTimersByTimeAsync(120_000);
      await expect(pending).resolves.toMatchObject({ ok: false, reason: scenario === 'timeout' ? 'timeout' : 'cancelled' });
      expect(receivedSignal?.aborted).toBe(true);
      expect(writes).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('does not create a receipt when the UI service or artifact write fails', async () => {
    const api = await import('../../src/services/tdd-plan-confirmation.js');
    const policyCandidate = {
      repo: { repoDir: '/workspace/repo', commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
      targets: [{ id: 'story-1', text: 'Preserve behavior', mandatory: true }],
      runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
      verificationRequirements: [{ targetId: 'story-1', layer: 'docs', method: 'docs-only', gapId: null }],
      exactFiles: [], gaps: [], featurePushRequired: false,
    };
    const writes = vi.fn(async () => { throw new Error('durable store unavailable'); });
    const artifactStore = { putJson: writes, readJson: async () => ({}), putOutput: async () => { throw new Error('not used'); } };
    const base = {
      artifactStore, policyCandidate, context: { sessionId: 'session_main', repoDir: '/workspace/repo' },
      sourceRefs: ['requirements.md'], execution: { agent: { session: { id: 'live-main' } } },
    };
    await expect(api.requestPlanningPolicyApproval({ ...base, userQuestions: { ask: async () => { throw new Error('UI service failed'); } } }))
      .resolves.toMatchObject({ ok: false, reason: 'service-unavailable' });
    await expect(api.requestPlanningPolicyApproval({ ...base, userQuestions: { ask: async () => ({ answers: [{ id: 'planning-policy-approval', selected: ['批准该执行策略'] }] }) } }))
      .resolves.toMatchObject({ ok: false, reason: 'store-failed' });
    expect(writes).toHaveBeenCalledTimes(1);
  });
});
