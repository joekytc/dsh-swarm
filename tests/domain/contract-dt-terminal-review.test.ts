import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { canonicalDigest, type PlanBody, type PolicyBody, type Ref, type RunRecord } from '../../src/domain/execution-contract.js';
import { approvedPolicyAdmission, createDownstreamFixtureTask, persistFixtureAcceptanceDecision } from '../helpers/v2-admission-fixture.js';
import { nextContractAction } from '../../src/dispatcher/phase-model.js';
import type { ChainOrchestration } from '../../src/dispatcher/phase-model.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';

const riskKeys = [
  'security-data', 'shared-contract', 'state-concurrency',
  'runtime-impact', 'unit-coupling', 'verification',
] as const;

function clearRisk(policyRef: Ref, planRef: Ref) {
  return {
    policyRef,
    planRef,
    items: riskKeys.map((key) => ({
      key,
      status: 'clear' as const,
      materialUnknown: false,
      basisRefs: [`fact-${key}`],
      reason: `${key} was checked against the approved scope`,
    })),
    lowRisk: {
      goalClear: true,
      localized: true,
      noSharedImpact: true,
      verificationSufficient: true,
      noImportantUnknown: true,
      reason: 'The approved goal and existing verification scope are sufficient.',
    },
  };
}

/**
 * A v2 DT completion must leave the orchestration able to advance to W3.
 *
 * The contract review record is the authoritative proof of a DT verdict in
 * v2, and the phase model reads it through `boundContractReviewOf`. That helper
 * additionally requires a terminal review event, so a DT completion that
 * records only `contract/review-recorded` leaves the chain parked at the DT
 * phase forever. The test therefore asserts the production completion path
 * itself produces the terminal review event — no synthetic event is injected
 * into the projected state.
 */
describe('v2 DT completion leaves an advanceable terminal review', () => {
  it('records a terminal review event for the DT verdict so the phase model can advance to W3', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-dt-terminal-review-'));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, 'planning')),
      undefined, () => 'acceptance',
    );
    // Content-addressed canonical JSON, matching the production artifact store.
    const artifacts = new MemoryExecutionArtifacts();
    service.setContractArtifactStore(artifacts);
    try {
      const policyBody: PolicyBody = {
        repo: { repoDir: dir, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
        targets: [{ id: 'target-a', text: 'Preserve behavior', mandatory: true }],
        runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
        verificationRequirements: [{ targetId: 'target-a', layer: 'unit', method: 'automated', gapId: null }],
        exactFiles: ['tests/a.test.ts'], gaps: [], featurePushRequired: false,
      };
      const policyRef = { id: 'policy-a', revision: 1, digest: canonicalDigest(policyBody) };
      const policy = { ref: policyRef, body: policyBody, previous: null, sourceRefs: ['approval-a'] };
      const approval = {
        id: 'approval-a', requestId: 'approval-request-a', candidateDigest: policyRef.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: dir },
        decision: 'approved' as const, source: 'userQuestions' as const, answeredAt: 1,
      };
      const admitted = approvedPolicyAdmission(policy, approval);
      await persistFixtureAcceptanceDecision(service, admitted.v2Admission, artifacts);
      const chain = await service.createChain({
        title: 'v2 dt terminal review', ownerSessionId: 'owner', workspaceDir: dir,
        executionContractVersion: 2,
        v2Admission: admitted.v2Admission,
        approvedPolicy: admitted.approvedPolicy,
      }, 'human');
      const card = await service.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [],
        testing: 't', out_of_scope: 'o',
      }, 'human');
      await service.approveSpecCard(card.id, 'human');

      const item: PlanBody['items'][number] = {
        id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a'],
        method: 'automated', layer: 'unit', runner: 'npm', argv: ['test', '--', 'tests/a.test.ts'],
        cwd: '.', sourceRefs: ['analysis-a'],
        selection: { kind: 'files', values: ['tests/a.test.ts'] },
        expectedAssertions: ['Preserves behavior'], evidenceRequirements: ['Complete report'],
        gapId: null,
      };
      const planBody: PlanBody = {
        policyRef,
        items: [item],
        constraintEvidence: [],
        artifactRefs: [],
        bootstrap: [],
        dependencies: [],
      };
      const artifactsPath = join(dir, 'openspec', 'changes', 'a');

      const p = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      }, 'v');
      await service.claimTask(p.id, 'system');
      // The P delivery declares its risk against the plan it is about to
      // propose. The service stamps the plan ref from the producing task id,
      // so the declaration has to name that exact ref.
      const proposedPlanRef = { id: 'plan-' + p.id, revision: 1, digest: canonicalDigest(planBody) };
      await service.completeTask(p.id, {
        summary: 'plan ready',
        metadata: {
          artifacts_path: artifactsPath,
          pt_decision: { needed: false, reason: 'All six risks are clear and low-risk conditions hold.' },
          checklist_contract: {
            checklistContractVersion: 1 as const,
            artifactsPath,
            tasksPath: join(artifactsPath, 'tasks.md'),
          },
          execution_plan: planBody,
          pt_risk: clearRisk(policyRef, proposedPlanRef),
        },
        completedAt: Date.now(),
      }, 'p', { boundTaskId: p.id });

      // The compliant P adopts its own plan, so the active plan ref is the one
      // the P delivery produced — not a pre-declared id.
      const activeAfterP = service.snapshotSync().contracts!.active.get(chain.id)!;
      expect(activeAfterP.planRef).not.toBeNull();
      const planRef: Ref = activeAfterP.planRef!;

      // The D delivery needs a persisted GREEN run for the DT review target to
      // resolve a current code digest.
      const w2 = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'W2', assignee: 'w', mode: 'kb', parents: [p.id],
      }, 'v');
      await service.claimTask(w2.id, 'system');
      // W2 的交付必须与**持久 publication 记录**一致（v2 publication-receipt-matches）：
      // 先写真实的 publication 记录，再让 handoff 与它逐字段对齐。
      const pagePath = 'kb/context.md';
      const resultRef = await artifacts.putJson({ pagePath, taskId: w2.id });
      // W2 发布绑定当前激活的计划（生产发布服务写的就是 active plan ref），
      // 不是一个占位 ref。
      const sourceRefs = [planRef] as const;
      const contentDigest = canonicalDigest({ pagePath, sourceRefs });
      // 发布走完整的三段 checkpoint（requested → written → verified），
      // 再落 publication-recorded —— 与生产发布服务同一条持久路径。
      const requestId = 'publication-request-w2';
      const checkpoint = {
        requestId, taskId: w2.id, phase: 'w2' as const, sourceRefs, pagePath, contentDigest,
      };
      await service.appendContractEvent({
        type: 'contract/publication-checkpoint', chainId: chain.id,
        publication: { ...checkpoint, step: 'requested', result: null },
      }, w2.id);
      await service.appendContractEvent({
        type: 'contract/publication-checkpoint', chainId: chain.id,
        publication: { ...checkpoint, step: 'written', result: resultRef },
      }, w2.id);
      await service.appendContractEvent({
        type: 'contract/publication-checkpoint', chainId: chain.id,
        publication: { ...checkpoint, step: 'verified', result: resultRef },
      }, w2.id);
      await service.appendContractEvent({
        type: 'contract/publication-recorded', chainId: chain.id,
        publication: {
          taskId: w2.id, phase: 'w2', sourceRefs, pagePath, contentDigest, result: resultRef,
        },
      }, w2.id);
      await service.completeTask(w2.id, {
        summary: 'kb synchronized',
        metadata: {
          page_path: pagePath,
          kb_url: 'kb://context/#/page/kb/context.md',
          publication: { sourceRefs, contentDigest, resultRef },
        },
        completedAt: Date.now(),
      }, 'w', { boundTaskId: w2.id });

      const d = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute', parents: [w2.id],
      }, 'v');
      await service.claimTask(d.id, 'system');

      const code = {
        repo: policyBody.repo,
        worktreeDir: dir,
        branch: 'feature/contracts',
        headSha: 'a'.repeat(40),
        inputDigest: canonicalDigest([]),
        inputs: [],
        inputCoverage: 'complete' as const,
      };
      const environmentRef = { path: 'runs/env.log', sha256: canonicalDigest(''), mediaType: 'text/plain', complete: true };
      const codeWithInputs = {
        ...code,
        inputs: [environmentRef],
        inputDigest: canonicalDigest({
          repo: code.repo, worktreeDir: code.worktreeDir, branch: code.branch,
          inputs: [environmentRef], inputCoverage: 'complete',
        }),
      };
      const selectedFiles = [...item.selection.values];
      const request = {
        request: {
          requestId: 'request-dt-terminal',
          chainId: chain.id,
          taskId: d.id,
          itemId: item.id,
          origin: 'd-gate' as const,
          expectedPolicyRef: policyRef,
          expectedPlanRef: planRef,
          selectedFiles,
        },
        argv: item.argv,
        cwd: dir,
        command: 'npm test',
        sourceArtifacts: [],
        selectedFiles,
        environmentRef,
      };
      const redRequestId = 'request-dt-terminal-red';
      const redRunId = 'run-dt-terminal-red';
      await service.appendContractEvent({
        type: 'contract/run-requested', chainId: chain.id,
        request: {
          ...request,
          request: { ...request.request, requestId: redRequestId, origin: 'red-capture' },
        },
        before: codeWithInputs, requestedAt: 0, effectiveTimeoutMs: 1000,
      }, d.id);
      const redPending = service.snapshotSync().contracts!.pendingRuns.get(redRequestId)!;
      await service.appendContractEvent({
        type: 'contract/run-checkpoint', chainId: chain.id,
        pending: { ...redPending, state: 'running' },
      }, d.id);
      await service.appendContractEvent({
        type: 'contract/run-recorded', chainId: chain.id,
        run: {
          id: redRunId, requestId: redRequestId, chainId: chain.id,
          taskId: d.id, sessionId: d.sessionId, policyRef, planRef,
          itemId: item.id, obligationIds: [...item.obligationIds], origin: 'red-capture',
          argv: item.argv, cwd: dir, before: codeWithInputs, after: codeWithInputs,
          startedAt: 0, endedAt: 1,
          process: { exitCode: 1, signal: null, timedOut: false, aborted: false, infrastructureError: null },
          stdout: environmentRef, stderr: environmentRef,
        },
      }, d.id);
      await service.appendContractEvent({
        type: 'contract/run-assessed', chainId: chain.id,
        assessment: {
          id: 'assessment-dt-terminal-red', runId: redRunId, category: 'expected-red',
          producer: 'system-adapter', failureObligationIds: [], authorTaskId: null,
          authorSessionId: d.sessionId, caseCount: 1, observedFiles: selectedFiles,
          evidenceRefs: [], explanation: 'The assertion failed before implementation.',
        },
      }, null);
      await service.appendContractEvent({
        type: 'contract/run-requested',
        chainId: chain.id,
        request,
        before: codeWithInputs,
        requestedAt: 1,
        effectiveTimeoutMs: 1000,
      }, d.id);
      const pending = service.snapshotSync().contracts!.pendingRuns.get('request-dt-terminal')!;
      await service.appendContractEvent({
        type: 'contract/run-checkpoint',
        chainId: chain.id,
        pending: { ...pending, state: 'running' },
      }, d.id);
      await service.appendContractEvent({
        type: 'contract/run-recorded',
        chainId: chain.id,
        run: {
          id: 'run-dt-terminal',
          requestId: 'request-dt-terminal',
          chainId: chain.id,
          taskId: d.id,
          sessionId: d.sessionId,
          policyRef,
          planRef,
          itemId: item.id,
          obligationIds: [...item.obligationIds],
          origin: 'd-gate',
          argv: item.argv,
          cwd: dir,
          before: codeWithInputs,
          after: codeWithInputs,
          startedAt: 1,
          endedAt: 2,
          process: { exitCode: 0, signal: null, timedOut: false, aborted: false, infrastructureError: null },
          stdout: environmentRef,
          stderr: environmentRef,
        },
      }, d.id);
      await service.appendContractEvent({
        type: 'contract/run-assessed',
        chainId: chain.id,
        assessment: {
          id: 'assessment-dt-terminal',
          runId: 'run-dt-terminal',
          category: 'satisfied',
          producer: 'system-adapter',
          failureObligationIds: [],
          authorTaskId: null,
          authorSessionId: d.sessionId,
          caseCount: 1,
          observedFiles: selectedFiles,
          evidenceRefs: [],
          explanation: 'The scoped verification passed.',
        },
      }, null);

      // The provider's real D gate lives in `KanbanProvider.evaluateGateV2`.
      // This test cannot boot the whole provider (host shell, workspace
      // registry, contract execution), so it wires a faithful stand-in that
      // reproduces the production GREEN binding verdict exactly: the same
      // active-contract equality, the same task status, the same headSha and
      // before/after equality, the same one-run-per-automated-item rule, and
      // the same "assessment must exist and must not be stale" rule. It is a
      // stand-in for the provider's side effects, not a weakening of the
      // service's own completion checks: the service still refuses a
      // completion whose run set is not persisted and one-to-one bound to the
      // active automated items.
      service.setReviewCompletionPreflight(async () => null);
      service.setGateV2Hook(async (task, _handoff, context) => {
        const current = service.snapshotSync();
        const contracts = current.contracts!;
        const activeContract = contracts.active.get(task.chainId);
        if (!activeContract
          || canonicalDigest(activeContract.policyRef) !== canonicalDigest(context.policyRef)
          || canonicalDigest(activeContract.planRef) !== canonicalDigest(context.planRef)) {
          return { run: null, outcome: {
            ok: false as const, kind: 'correctable' as const, code: 'active-contract-changed',
            paths: ['policyRef', 'planRef'], evidenceRefs: [],
            nextAction: 'Refresh the current contract and resubmit the completion request',
          } };
        }
        const activePlan = contracts.plans.get(
          `${activeContract.planRef!.id}:${activeContract.planRef!.revision}`,
        )!;
        const runRefs: string[] = [];
        let lastRun: RunRecord | null = null;
        for (const planItem of activePlan.body.items.filter(value => value.method === 'automated')) {
          const run = [...contracts.runs.values()].find(candidate =>
            candidate.chainId === task.chainId && candidate.taskId === task.id
            && candidate.origin === 'd-gate' && candidate.itemId === planItem.id
            && canonicalDigest(candidate.policyRef) === canonicalDigest(context.policyRef)
            && canonicalDigest(candidate.planRef) === canonicalDigest(context.planRef)
            && candidate.before.worktreeDir === context.worktreeDir
            && candidate.before.branch === context.branch
            && candidate.before.headSha === context.commitHash
            && candidate.before.inputDigest === candidate.after.inputDigest);
          if (!run) {
            return { run: null, outcome: {
              ok: false as const, kind: 'needs-evidence' as const, code: 'green-evidence-unavailable',
              paths: ['run'], evidenceRefs: [],
              nextAction: 'Provide a current persisted GREEN run for every automated item',
            } };
          }
          const assessment = [...contracts.assessments.values()].find(value => value.runId === run.id);
          if (!assessment) {
            return { run, outcome: {
              ok: false as const, kind: 'needs-evidence' as const, code: 'run-assessment-unavailable',
              paths: ['assessment'], evidenceRefs: [],
              nextAction: 'Restore the persisted assessment for this GREEN run',
            } };
          }
          if (assessment.category === 'stale' || assessment.category === 'infrastructure'
            || assessment.category === 'zero-tests' || assessment.category === 'true-test-failure') {
            return { run, outcome: {
              ok: false as const, kind: 'needs-evidence' as const, code: `green-${assessment.category}`,
              paths: ['run', 'assessment'], evidenceRefs: [],
              nextAction: 'Correct the execution precondition and obtain a new verified GREEN run',
            } };
          }
          if (current.tasks.get(task.id)?.status !== 'running'
            || run.before.headSha !== context.commitHash
            || run.after.headSha !== context.commitHash
            || canonicalDigest(run.before) !== canonicalDigest(run.after)) {
            return { run, outcome: {
              ok: false as const, kind: 'needs-evidence' as const, code: 'green-binding-stale',
              paths: ['activeContract', 'task', 'run'], evidenceRefs: [],
              nextAction: 'Refresh the active contract, task state, worktree and commit before retrying completion',
            } };
          }
          runRefs.push(run.id);
          lastRun = run;
        }
        return { run: lastRun, outcome: {
          kind: 'ready-for-dt' as const, runRefs, semanticUnknowns: [],
          completionGuard: async () => true,
        } };
      });

      await service.completeTask(d.id, {
        summary: 'delivered',
        metadata: {
          changed_files: ['tests/a.test.ts'],
          commit_hash: 'a'.repeat(40),
          branch: 'feature/contracts',
          worktree_dir: dir,
          tdd: {
            items: [{
              itemId: item.id,
              selectedFiles: item.selection.values,
              analysisEvidenceRefs: ['tests/a.test.ts# assertion inspected before implementation'],
              redRunRef: redRunId,
            }],
          },
        },
        completedAt: Date.now(),
      }, 'd', { boundTaskId: d.id });

      const dt = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: 'DT', assignee: 'dt', mode: 'review-impl', parents: [d.id],
      }, 'v');
      await service.claimTask(dt.id, 'system');
      await service.completeTask(dt.id, {
        summary: 'delivery accepted',
        metadata: {
          review_evidence: {
            target: {
              kind: 'delivery',
              taskId: d.id,
              policyRef,
              planRef,
              codeDigest: codeWithInputs.headSha,
            },
            verdict: 'pass',
            acceptance: 'accepted',
            evidenceRefs: ['run:run-dt-terminal'],
            gaps: [],
            issues: [],
          },
          reviewMode: {
            actual: 'managed',
            engineStatus: 'completed',
            evidenceRefs: ['run:run-dt-terminal'],
          },
        },
        completedAt: Date.now(),
      }, 'dt', { boundTaskId: dt.id });

      const state = await service.snapshot();
      const terminalReviews = state.events.filter(event =>
        event.taskId === dt.id
        && (event.kind === 'review/passed' || event.kind === 'review/failed'
          || event.kind === 'review/gave-up' || event.kind === 'review/waived'));
      expect(terminalReviews).toHaveLength(1);
      expect(terminalReviews[0]!.kind).toBe('review/passed');
      expect(terminalReviews[0]!.payload['targetTaskId']).toBe(d.id);
      expect(state.contracts?.reviews.get(dt.id)?.reasonKind).toBe('accepted');
      // The service stores the canonical review result itself in the artifact store.
      const storedResult = state.contracts?.reviews.get(dt.id)?.result;
      expect(storedResult?.complete).toBe(true);
      expect(storedResult?.mediaType).toBe('application/json');

      // The phase model must be able to advance the chain from the persisted
      // production state alone.
      const cursor: ChainOrchestration = {
        chainId: chain.id,
        phase: 'dt',
        sessionId: 'kbn-v-' + chain.id,
        waitingOn: 'task/completed',
      };
      const action = nextContractAction({ board: state, cursor }, chain.id);
      expect(action).toMatchObject({
        kind: 'coordinate',
        phase: 'dt',
        nextPhase: 'w3',
        reason: 'review-accepted',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

