import { describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { resolveReviewDeliveryContext } from '../../src/dispatcher/contract-view.js';
import { extractPtPassSuggestions, nextContractAction, type ChainOrchestration } from '../../src/dispatcher/phase-model.js';
import { MemoryReviewArtifacts } from '../helpers/contract-review-completion-fixture.js';
import { reviewTask, taskCreatedEvent } from '../helpers/contract-review-flow-fixture.js';
import { VOrchestrator } from '../../src/dispatcher/v-orchestrator.js';

describe('T11 production PT review completion', () => {
    it('materializes a proposed-plan ReviewResult and adopts that exact plan with the accepted review', async () => {
    const base = contractFixture();
    const dir = join(base.tempDir, 'pt-production-events');
    const store = new FileEventStore(dir);
    const artifacts = new MemoryReviewArtifacts();
    const p = reviewTask({
      id: 'p-production-plan',
      chainId: base.chainId,
      assignee: 'p',
      mode: 'openspec',
      status: 'done',
    });
    const pt = reviewTask({
      id: 'pt-production-review',
      chainId: base.chainId,
      assignee: 'pt',
      mode: 'review-plan',
      parents: [p.id],
      status: 'todo',
    });
    try {
      await store.append({
        chainId: base.chainId,
        taskId: null,
        kind: 'chain/created',
        author: 'human',
        at: 1,
        payload: {
          id: base.chainId,
          title: 'PT production review',
          status: 'executing',
          rootTaskId: p.id,
          specCardId: 'spec-pt',
          ownerSessionId: 'owner',
          workspaceDir: base.tempDir,
          checklistContractVersion: null,
          executionContractVersion: 2,
          capabilities: { openspec: { layout: true, validator: 'local', state: 'available' }, skills: { installed: [], state: 'available' }, presets: { registered: ['kanban-v'], state: 'available' }, mcp: { tapd: false, semble: false, codegraph: false }, ocr: { available: false, mode: 'degraded', state: 'degraded' } },
          createdAt: 1,
        },
      });
      await store.append({ chainId: base.chainId, taskId: null, kind: 'spec-card/created', author: 'human', at: 1, payload: { id: 'spec-pt', chainId: base.chainId, status: 'draft', sections: { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, attachments: [], targetBranch: null, rawDialogueRef: null, approvedAt: null, approvedBy: null } });
      await store.append({ chainId: base.chainId, taskId: null, kind: 'spec-card/approved', author: 'human', at: 1, payload: { id: 'spec-pt' } });
      await store.append({ chainId: base.chainId, taskId: null, kind: 'chain/executing', author: 'human', at: 1, payload: {} });
      await store.append(taskCreatedEvent(p, 2));
      await store.append(taskCreatedEvent(pt, 3));
      await store.append({
        chainId: base.chainId,
        taskId: p.id,
        kind: 'task/claimed',
        author: 'system',
        at: 4,
        payload: {},
      });

      const w2 = reviewTask({ id: 'w2-production', chainId: base.chainId, assignee: 'w', mode: 'kb', parents: [p.id] });
      await store.append(taskCreatedEvent(w2, 8));
      await store.append({ chainId: base.chainId, taskId: w2.id, kind: 'task/claimed', author: 'system', at: 9, payload: {} });
      await store.append({ chainId: base.chainId, taskId: w2.id, kind: 'task/completed', author: 'w', at: 10, payload: { summary: 'plan published', completedAt: 10, metadata: { page_path: 'projects/plan.md', kb_url: 'https://kb.example/plan' } } });
      await store.append({
        chainId: base.chainId,
        taskId: p.id,
        kind: 'task/completed',
        author: 'p',
        at: 5,
        payload: {
          summary: 'plan proposed',
          metadata: {
            artifacts_path: join(base.tempDir, 'plan.md'),
            pt_decision: { needed: true, reason: 'cross-module plan' },
          },
          completedAt: 5,
        },
      });
      await store.append({
        chainId: base.chainId,
        taskId: null,
        kind: 'contract/policy-approved',
        author: 'system',
        at: 6,
        payload: {
          chainId: base.chainId,
          policy: base.policy,
          approval: base.index.approvals.get('approval-a')!,
        },
      });
      await store.append({
        chainId: base.chainId,
        taskId: p.id,
        kind: 'contract/plan-proposed',
        author: 'system',
        at: 7,
        payload: {
          chainId: base.chainId,
          plan: base.plan,
          producerTaskId: p.id,
        },
      });

      const service = new KanbanService(
        new FileEventStore(dir),
        undefined,
        undefined,
        (review, state) => resolveReviewDeliveryContext(state, review, 'pt'),
      );
      service.setContractArtifactStore(artifacts);
      await service.claimTask(pt.id, 'system');
      const review = {
        target: {
          kind: 'plan',
          taskId: p.id,
          policyRef: base.policy.ref,
          planRef: base.plan.ref,
        },
        verdict: 'pass',
        evidenceRefs: ['analysis-a'],
        gaps: [],
        issues: [
          { severity: 'medium', title: 'Check coverage', resolved: false, location: 'plan', basis: 'analysis-a', problem: 'Coverage could be clearer', suggestion: 'Explain coverage', refs: ['target-a'] },
          { severity: 'low', title: 'Optional detail', resolved: false, suggestion: 'Clarify wording', refs: ['target-a'] },
          { severity: 'high', title: 'Prior issue resolved', resolved: true, suggestion: 'Old fix', refs: ['target-a'] },
        ],
      };
      await service.completeTask(pt.id, {
        summary: 'plan accepted',
        completedAt: 7,
        metadata: {
          review_evidence: review,
          reviewPage: 'reviews/pt-production.md',
        },
      }, 'pt', { boundTaskId: pt.id });

      const state = await service.snapshot();
      const recorded = state.events.filter(event =>
        event.taskId === pt.id && event.kind === 'contract/review-recorded');
      const completed = state.events.filter(event =>
        event.taskId === pt.id && event.kind === 'task/completed');
      expect(recorded).toHaveLength(1);
      expect(completed).toHaveLength(1);
      expect(recorded[0]!.seq).toBeLessThan(completed[0]!.seq);
      const contract = state.contracts!.reviews.get(pt.id)!;
      expect(contract).toMatchObject({
        reviewTaskId: pt.id,
        target: review.target,
        reasonKind: 'accepted',
      });
      expect(await artifacts.readJson(contract.result)).toEqual(review);
      expect(canonicalDigest(await artifacts.readJson(contract.result)))
        .toBe(contract.result.sha256);

      const actionState = {
        ...state,
        chains: new Map(state.chains),
        tasks: new Map(state.tasks),
        handoffs: new Map(state.handoffs),
      };
      actionState.chains.set(base.chainId, {
        ...actionState.chains.get(base.chainId)!,
        status: 'executing',
      });
      const cursor: ChainOrchestration = {
        chainId: base.chainId,
        phase: 'pt',
        sessionId: 'kbn-v-' + base.chainId,
        waitingOn: 'task/completed',
      };
      expect(nextContractAction({ board: actionState, cursor }, base.chainId)).toMatchObject({
        kind: 'coordinate',
        phase: 'pt',
        reason: 'review-accepted',
      });
      const terminal = state.events.find(event => event.taskId === pt.id && event.kind === 'review/passed')!;
      const unrelated = { ...pt, id: 'unrelated-pt' };
      const contaminated = {
        ...state,
        tasks: new Map([...state.tasks, [unrelated.id, unrelated]]),
        events: [...state.events, { ...terminal, chainId: 'foreign-chain', taskId: 'foreign-task', payload: { ...terminal.payload, reviewTaskId: unrelated.id }, seq: terminal.seq + 100 }],
      };
      expect(extractPtPassSuggestions(contaminated, base.chainId)).toEqual(review.issues.slice(0, 2));
      expect(extractPtPassSuggestions(state, base.chainId)).toEqual(review.issues.slice(0, 2));
      const altered = { ...state, handoffs: new Map(state.handoffs) };
      const handoff = altered.handoffs.get(pt.id)!;
      altered.handoffs.set(pt.id, {
        ...handoff,
        metadata: { ...handoff.metadata, review_evidence: { ...review, issues: [] } },
      });
      expect(extractPtPassSuggestions(altered, base.chainId)).toEqual([]);
      const followup = vi.fn();
      const agent = { followup, whenIdle: async () => {}, session: { events: [] } };
      const agents = { create: async () => ({ agent }), resume: async () => ({ agent }) };
      const ctx = { get: (name: string) => name === 'workspaceRegistry' ? { resolveByPath: async () => ({ id: 'ws', attachSession: async () => {} }) } : undefined };
      expect(nextContractAction({ board: state, cursor: { ...cursor, phase: 'd' } }, base.chainId)).toMatchObject({ kind: 'create', phase: 'd' });
      const orchestrator = new VOrchestrator(ctx as never, service, agents as never, { getEffective: () => ({}) } as never,
        new Map([[base.chainId, { chainId: base.chainId, phase: 'd', sessionId: null, waitingOn: 'task/completed' }]]), {} as never);
      await orchestrator.wakeV(base.chainId);
      expect(followup).toHaveBeenCalled();
      const prompt = followup.mock.calls[0]![0].content.map((part: { text: string }) => part.text).join('\n');
      expect(prompt).toContain('Optional detail');
      expect(prompt).toContain('target-a');
      expect(prompt).not.toContain('Prior issue resolved');
      expect(prompt).toContain('原文完整复制');
      // The v2 delivery entry must carry the same copy duty as the legacy
      // wording: the D task body keeps the PT pass advice verbatim.
      expect(prompt).toContain('不得删改省略');
      expect(state.contracts!.active.get(base.chainId)?.planRef).toEqual(base.plan.ref);
      expect(state.events.filter(event => event.kind === 'contract/plan-adopted')).toHaveLength(1);
      expect(state.events.filter(event =>
        event.taskId === pt.id && event.kind === 'review/passed')).toHaveLength(1);
    } finally {
      await base.dispose();
    }
  });
});
