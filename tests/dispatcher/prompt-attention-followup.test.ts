import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { VOrchestrator } from '../../src/dispatcher/v-orchestrator.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { canonicalDigest, type PolicyBody, type Versioned } from '../../src/domain/execution-contract.js';
import type { CapabilitySnapshot } from '../../src/domain/capability.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import { R20_PHASE_EXPECT, type ChainOrchestration } from '../../src/dispatcher/phase-model.js';
import { renderProductionFollowup } from '../../scripts/prompt-attention-report.mjs';
import type { WikiVaultClient } from '../../src/wiki/wiki-vault-client.js';
import { contractFixture } from '../helpers/contract-fixtures.js';

const capabilities: CapabilitySnapshot = {
  openspec: { layout: true, validator: 'local', state: 'available' },
  skills: { installed: [], state: 'available' },
  presets: { registered: ['kanban-v'], state: 'available' },
  mcp: { tapd: false, semble: false, codegraph: false },
  ocr: { available: false, mode: 'degraded', state: 'degraded' },
};

describe('V2 initial P followup context', () => {
  it('sends the approved spec and complete active policy through wakeV', async () => {
    const fixture = contractFixture();
    const chainId = 'chain-first-plan-followup-v2';
    const repoDir = fixture.tempDir;
    const commonGitDir = join(fixture.tempDir, 'common-git-dir-first-plan-marker');
    const spec = {
      problem: 'approved-spec-problem-first-plan-marker',
      solution: 'approved-spec-solution-first-plan-marker',
      user_stories: ['approved-spec-story-first-plan-marker'],
      impl_decisions: ['approved-spec-decision-first-plan-marker'],
      testing: 'approved-spec-testing-first-plan-marker',
      out_of_scope: 'approved-spec-out-of-scope-first-plan-marker',
    };
    const policyBody: PolicyBody = {
      repo: {
        repoDir,
        commonGitDir,
        baselineSha: '0123456789abcdef0123456789abcdef01234567',
        targetBranch: 'approved-target-branch-first-plan-marker',
      },
      targets: [{
        id: 'approved-target-first-plan-marker',
        text: 'approved-acceptance-target-first-plan-marker',
        mandatory: true,
      }],
      strictRedAudit: true,
      runnerConstraints: ['approved-runner-constraint-first-plan-marker'],
      dependencyGrants: [{
        name: '@synthetic/first-plan-dependency',
        requestedRange: '~7.3.1',
        scope: 'project-dev',
        installDir: 'approved-dependency-install-dir-first-plan-marker',
      }],
      environmentEffects: ['approved-environment-effect-first-plan-marker'],
      verificationRequirements: [{
        targetId: 'approved-target-first-plan-marker',
        layer: 'approved-verification-layer-first-plan-marker',
        method: 'automated',
        gapId: null,
      }],
      exactFiles: ['src/approved-exact-file-first-plan-marker.ts'],
      gaps: [{
        id: 'approved-gap-first-plan-marker',
        targetIds: ['approved-target-first-plan-marker'],
        reason: 'approved-gap-reason-first-plan-marker',
        alternatives: ['approved-gap-alternative-first-plan-marker'],
        remainingRisk: 'approved-gap-risk-first-plan-marker',
        environment: ['approved-gap-environment-first-plan-marker'],
      }],
      featurePushRequired: true,
    };
    const approvalId = 'approved-policy-receipt-first-plan-marker';
    const policy: Versioned<PolicyBody> = {
      ...fixture.policy,
      ref: {
        id: 'approved-policy-ref-first-plan-marker',
        revision: 1,
        digest: canonicalDigest(policyBody),
      },
      body: policyBody,
      previous: null,
      sourceRefs: [approvalId, 'approved-policy-source-first-plan-marker'],
    };
    const approval = {
      ...fixture.index.approvals.get('approval-a')!,
      id: approvalId,
      candidateDigest: policy.ref.digest,
      context: { kind: 'planning' as const, sessionId: 'planning-session-first-plan-marker', repoDir },
    };
    const eventStore = new FileEventStore(join(fixture.tempDir, 'v2-followup-events'));
    const service = new KanbanService(eventStore);
    const workspace = { id: 'workspace-first-plan-marker', attachSession: async () => {} };
    let setupCompleted = false;
    let setupFailure: unknown;
    let orchestrator: VOrchestrator | undefined;

    try {
      await eventStore.append({
        chainId,
        taskId: null,
        kind: 'chain/created',
        payload: {
          id: chainId,
          title: 'First plan followup fixture',
          status: 'planning',
          rootTaskId: null,
          specCardId: null,
          ownerSessionId: 'owner-first-plan-marker',
          workspaceDir: repoDir,
          checklistContractVersion: null,
          executionContractVersion: 2,
          capabilities,
          createdAt: 1,
        },
        author: 'human',
        at: 1,
      });
      await service.snapshot();
      const card = await service.createSpecCard(chainId, spec, 'human');
      const specAttachment = { name: 'approved spec source', kind: 'kb' as const, ref: 'approved-spec-attachment-ref-first-plan-marker' };
      await service.addSpecCardAttachment(card.id, specAttachment, 'human');
      await service.approveSpecCard(card.id, 'human');
      await service.appendContractEvent({
        type: 'contract/policy-approved',
        chainId,
        policy,
        approval,
      }, null);
      await eventStore.append({
        chainId,
        taskId: null,
        kind: 'runtime/adopted',
        author: 'system',
        at: 2,
        payload: { version: 1, policySnapshot: DEFAULT_RUNTIME_POLICY },
      });
      const prepared = await service.snapshot();
      expect(prepared.chains.get(chainId)).toMatchObject({ executionContractVersion: 2, status: 'executing' });
      expect(prepared.specCards.get(card.id)?.status).toBe('approved');
      expect(prepared.contracts?.active.get(chainId)?.policyRef).toEqual(policy.ref);
      expect(prepared.runtime.adoptedChains.has(chainId)).toBe(true);

      const followup = vi.fn();
      const agent = { followup, whenIdle: vi.fn(async () => {}), session: { events: [] } };
      const context = {
        on: () => () => {},
        get: (name: string) => name === 'agentPresets'
          ? { mount: async () => {} }
          : name === 'workspaceRegistry'
            ? {
                resolveByPath: async () => workspace,
                create: async () => workspace,
              }
            : undefined,
        tools: { register: () => () => {} },
      };
      const agents = {
        create: vi.fn(async (options: unknown) => {
          const setup = (options as { setup?: (ctx: unknown, agent?: unknown) => Promise<void> }).setup;
          try {
            await setup?.(context, agent);
            setupCompleted = true;
          } catch (error) {
            setupFailure = error;
            throw error;
          }
          return { agent };
        }),
        resume: vi.fn(async () => ({ agent })),
      };
      const orchMap = new Map<string, ChainOrchestration>([[chainId, {
        chainId, phase: 'p', sessionId: null, waitingOn: null, stallCount: 0,
      }]]);
      const configProvider = { getEffective: () => ({}) } as never;
      orchestrator = new VOrchestrator(
        context as never,
        service,
        agents as never,
        configProvider,
        orchMap,
        {} as unknown as WikiVaultClient,
      );

      await orchestrator.wakeV(chainId);

      expect(setupFailure).toBeUndefined();
      expect(setupCompleted).toBe(true);
      expect(agents.create).toHaveBeenCalledTimes(1);
      expect(followup).toHaveBeenCalledTimes(1);
      const submitted = followup.mock.calls[0]?.[0] as {
        role?: unknown;
        source?: unknown;
        content?: Array<{ type?: unknown; text?: unknown }>;
      };
      expect(submitted).toMatchObject({ role: 'user', source: { kind: 'user' } });
      expect(submitted.content).toHaveLength(1);
      expect(submitted.content?.[0]?.type).toBe('text');
      const text = typeof submitted.content?.[0]?.text === 'string' ? submitted.content[0].text : '';

      // Task 5 step 1 — production prompt boundary: intercepted payload must equal the
      // context rendered by the same report-measured builder, with the focus block first.
      const boundaryState = await service.snapshot();
      const boundaryOrch = orchMap.get(chainId)!;
      // getVAgent stamps sessionId and the wake path increments stallCount after the
      // boundary text was built; reconstruct the pre-turn snapshot state for equality.
      const boundaryOrchAtCapture = { ...boundaryOrch, sessionId: null, stallCount: 0 };
      const boundaryExpect = R20_PHASE_EXPECT[boundaryOrch.phase];
      if (!boundaryExpect) throw new Error('Missing phase expectation for boundary comparison');
      const measured = renderProductionFollowup({
        state: boundaryState,
        chainId,
        phase: boundaryOrch.phase,
        expect: boundaryExpect,
        parents: [],
        specCard: boundaryState.specCards.get(card.id) ?? null,
        orch: boundaryOrchAtCapture,
        configProvider,
        ptReason: '',
        ptSuggestions: [],
      });
      expect(text).toBe(measured.text);
      const firstNonEmpty = text.split(/\r?\n/).filter(line => line.trim().length > 0).slice(0, 8);
      expect(firstNonEmpty.some(line => line.trim() === '### 本轮焦点'), 'focus block must appear in first 8 non-empty lines').toBe(true);
      expect(measured.metrics.focusPosition).not.toBeNull();
      expect(measured.metrics.focusPosition!).toBeLessThanOrEqual(8);

      const expectedFields: Array<[string, string]> = [
        ['V phase action', 'NEXT_TASK_ASSIGNEE=p MODE=openspec'],
        ['approved spec id', 'spec.id=' + card.id],
        ['approved spec status', 'spec.status=approved'],
        ['spec attachment kind', 'spec.attachments[0].kind=' + specAttachment.kind],
        ['spec attachment ref', 'spec.attachments[0].ref=' + specAttachment.ref],
        ['spec problem', 'spec.problem=' + spec.problem],
        ['spec solution', 'spec.solution=' + spec.solution],
        ['spec user story', 'spec.user_stories[0]=' + spec.user_stories[0]],
        ['spec implementation decision', 'spec.impl_decisions[0]=' + spec.impl_decisions[0]],
        ['spec testing requirements', 'spec.testing=' + spec.testing],
        ['spec out of scope', 'spec.out_of_scope=' + spec.out_of_scope],
        ['spec source ref', 'spec:' + card.id + ' [task:spec-state, view]'],
        ['policy ref and digest', 'policy.ref=' + policy.ref.id + '@' + policy.ref.revision + ':' + policy.ref.digest],
        ['policy source receipt', 'policy.sourceRefs[0]=' + policy.sourceRefs[0]],
        ['policy source ref', 'policy.sourceRefs[1]=' + policy.sourceRefs[1]],
        ['commonGitDir', 'policy.repo.commonGitDir=' + commonGitDir],
        ['repoDir', 'policy.repo.repoDir=' + policyBody.repo.repoDir],
        ['baselineSha', 'policy.repo.baselineSha=' + policyBody.repo.baselineSha],
        ['targetBranch', 'policy.repo.targetBranch=' + policyBody.repo.targetBranch],
        ['target id', 'policy.targets[0].id=' + policyBody.targets[0]!.id],
        ['target text', 'policy.targets[0].text=' + policyBody.targets[0]!.text],
        ['target mandatory', 'policy.targets[0].mandatory=true'],
        ['strictRedAudit', 'policy.strictRedAudit=true'],
        ['runner constraint', 'policy.runnerConstraints[0]=' + policyBody.runnerConstraints[0]],
        ['dependency name', 'policy.dependencyGrants[0].name=' + policyBody.dependencyGrants[0]!.name],
        ['dependency range', 'policy.dependencyGrants[0].requestedRange=' + policyBody.dependencyGrants[0]!.requestedRange],
        ['dependency scope', 'policy.dependencyGrants[0].scope=' + policyBody.dependencyGrants[0]!.scope],
        ['dependency install directory', 'policy.dependencyGrants[0].installDir=' + policyBody.dependencyGrants[0]!.installDir],
        ['environment effect', 'policy.environmentEffects[0]=' + policyBody.environmentEffects[0]],
        ['verification target', 'policy.verificationRequirements[0].targetId=' + policyBody.verificationRequirements[0]!.targetId],
        ['verification layer', 'policy.verificationRequirements[0].layer=' + policyBody.verificationRequirements[0]!.layer],
        ['verification method', 'policy.verificationRequirements[0].method=automated'],
        ['verification gap', 'policy.verificationRequirements[0].gapId=null'],
        ['exact file', 'policy.exactFiles[0]=' + policyBody.exactFiles[0]],
        ['approved gap id', 'policy.gaps[0].id=' + policyBody.gaps[0]!.id],
        ['approved gap target', 'policy.gaps[0].targetIds[0]=' + policyBody.gaps[0]!.targetIds[0]],
        ['approved gap reason', 'policy.gaps[0].reason=' + policyBody.gaps[0]!.reason],
        ['approved gap alternative', 'policy.gaps[0].alternatives[0]=' + policyBody.gaps[0]!.alternatives[0]],
        ['approved gap risk', 'policy.gaps[0].remainingRisk=' + policyBody.gaps[0]!.remainingRisk],
        ['approved gap environment', 'policy.gaps[0].environment[0]=' + policyBody.gaps[0]!.environment[0]],
        ['featurePushRequired', 'policy.featurePushRequired=true'],
      ];
      const promptLines = text.split(/\r?\n/);
      expect(expectedFields.filter(([, expected]) => !promptLines.some(line => line.includes(expected))).map(([label]) => label)).toEqual([]);
      expect(text).not.toContain('verificationRequirements=[{');
      expect(text).not.toContain('targets=[{');
      expect(text).not.toContain('dependencyGrants=[{');
      expect(text).not.toContain('gaps=[{');
    } finally {
      orchestrator?.dispose();
      await fixture.dispose();
    }
  });
});
