import { blockReviewState } from "../../src/dispatcher/v-session.js";
import { queueCardRevision, queueCardRevisionAnswer } from "../../src/services/card-revision-approval.js";
import { installRoleResumeCommand } from "../../src/dispatcher/role-resume-command.js";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FileEventStore } from "../../src/domain/event-store.js";
import { KanbanService } from "../../src/domain/kanban-service.js";
import { canonicalDigest, type PlanBody, type PolicyBody, type RevisionCandidateRecord } from "../../src/domain/execution-contract.js";
import { approvedPolicyAdmission, createDownstreamFixtureTask, persistFixtureAcceptanceDecision } from "../helpers/v2-admission-fixture.js";
import { MemoryExecutionArtifacts } from "../helpers/contract-execution-fixture.js";
import { createContractRecovery } from "../../src/services/contract-recovery.js";
import { createContractRecoveryPorts } from "../../src/services/contract-recovery-ports.js";
import { FileContractArtifactStore } from "../../src/services/contract-artifacts.js";
import { registerMainSessionTools } from "../../src/tools/main-session-tools.js";
import { DEFAULT_PREFIX_ROUTES } from "../../src/config.js";
import { AgentRunner } from "../../src/dispatcher/agent-runner.js";
import { tddPlanSha256 } from "../../src/domain/tdd-plan.js";
import { bindRuntimeIdentity } from "../../src/services/runtime-identity-binding.js";
import { runtimeControlFor } from "../../src/services/runtime-control.js";
import type { RuntimeQuiescenceHost } from "../../src/services/runtime-host-quiescence.js";
import { resolveRoleContractView } from "../../src/dispatcher/contract-view.js";
import { renderRoleContract } from "../../src/dispatcher/contract-context.js";
import { revisionRequestBlockEvent } from "../../src/domain/block-recovery.js";
import { buildRuntimeView } from "../../src/dispatcher/runtime-view.js";

const RISK_KEYS = [
  "security-data", "shared-contract", "state-concurrency",
  "runtime-impact", "unit-coupling", "verification",
] as const;

function clearRisk(policyRef: { id: string; revision: number; digest: string }, planRef: { id: string; revision: number; digest: string }) {
  return {
    policyRef, planRef,
    items: RISK_KEYS.map((key) => ({
      key, status: "clear" as const, materialUnknown: false,
      basisRefs: [`fact-${key}`], reason: `${key} was checked against the approved scope`,
    })),
    lowRisk: {
      goalClear: true, localized: true, noSharedImpact: true,
      verificationSufficient: true, noImportantUnknown: true,
      reason: "The approved goal and existing verification scope are sufficient.",
    },
  };
}

async function v2Chain(
  service: KanbanService,
  dir: string,
  artifacts: MemoryExecutionArtifacts = new MemoryExecutionArtifacts(),
  withRepoAttachment = false,
  claimDelivery = true,
) {
  service.setContractArtifactStore(artifacts);
  const policyBody: PolicyBody = {
    repo: { repoDir: dir, commonGitDir: null, baselineSha: null, targetBranch: "feature/contracts" },
    targets: [{ id: "target-a", text: "Preserve behavior", mandatory: true }],
    runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
    verificationRequirements: [{ targetId: "target-a", layer: "unit", method: "automated", gapId: null }],
    exactFiles: ["item-a.test.ts"], gaps: [], featurePushRequired: false,
  };
  const policyRef = { id: "policy-a", revision: 1, digest: canonicalDigest(policyBody) };
  const policy = { ref: policyRef, body: policyBody, previous: null, sourceRefs: ["approval-a"] };
  const approval = {
    id: "approval-a", requestId: "approval-request-a", candidateDigest: policyRef.digest,
    context: { kind: "planning" as const, sessionId: "owner", repoDir: dir },
    decision: "approved" as const, source: "userQuestions" as const, answeredAt: 1,
  };
  const admitted = approvedPolicyAdmission(policy, approval);
  await persistFixtureAcceptanceDecision(service, admitted.v2Admission, artifacts);
  const chain = await service.createChain({
    title: "v2 revision request", ownerSessionId: "owner", workspaceDir: dir,
    v2Admission: admitted.v2Admission,
    approvedPolicy: admitted.approvedPolicy,
  }, "human");
  const card = await service.createSpecCard(chain.id, {
    problem: "p", solution: "s", user_stories: [], impl_decisions: [],
    testing: "t", out_of_scope: "o",
  }, "human");
  if (withRepoAttachment) {
    await service.addSpecCardAttachment(card.id, { name: "target repository", kind: "file-prefetch", ref: dir }, "v");
  }
  await service.approveSpecCard(card.id, "human");
  const planBody: PlanBody = {
    policyRef,
    items: [{
      id: "item-a", obligationIds: ["obligation-a"], targetIds: ["target-a"],
      method: "automated", layer: "unit", runner: "npm", argv: ["test", "--", "item-a.test.ts"],
      cwd: ".", sourceRefs: ["analysis-a"],
      selection: { kind: "files", values: ["item-a.test.ts"] },
      expectedAssertions: ["asserts item-a"], evidenceRequirements: ["complete item-a run evidence"],
      gapId: null,
    }],
    constraintEvidence: [], artifactRefs: [], bootstrap: [], dependencies: [],
  };
  const plan = await createDownstreamFixtureTask(service, { chainId: chain.id, title: "P", assignee: "p", mode: "openspec" }, "v");
  await service.claimTask(plan.id, "system");
  const planRef = { id: "plan-" + plan.id, revision: 1, digest: canonicalDigest(planBody) };
  await service.completeTask(plan.id, {
    summary: "plan ready",
    metadata: {
      artifacts_path: join(dir, "openspec", "changes", "a"),
      pt_decision: { needed: false, reason: "All six risks are clear and low-risk conditions hold." },
      checklist_contract: {
        checklistContractVersion: 1 as const,
        artifactsPath: join(dir, "openspec", "changes", "a"),
        tasksPath: join(dir, "openspec", "changes", "a", "tasks.md"),
      },
      execution_plan: planBody,
      pt_risk: clearRisk(policyRef, planRef),
    },
    completedAt: Date.now(),
  }, "p", { boundTaskId: plan.id });
  const d = await createDownstreamFixtureTask(service, {
    chainId: chain.id, title: "D", assignee: "d", mode: "execute", parents: [plan.id],
    ...(withRepoAttachment ? { body: `TARGET_REPO=${dir}` } : {}),
  }, "v");
  if (claimDelivery) await service.claimTask(d.id, "system");
  else await service.openRuntimeRound({ kind: "task", chainId: chain.id, taskId: d.id });
  return { chain, plan, d, planBody, planRef, policyRef, policyBody, artifacts };
}

function neverLaunchedHost(): RuntimeQuiescenceHost {
  return {
    agents: { get: () => undefined, list: () => [], isOwnedBy: () => false },
    terminals: { list: () => [], kill: async () => true, hasOwnerActivity: () => false },
    jobs: { list: () => [], kill: () => 'already-finished' as const, wait: async (id: string) => ({ id, status: 'completed' as const }) },
    subagents: { listDescendants: async () => [] },
  };
}

async function persistDRun(
  service: KanbanService,
  dir: string,
  taskId: string,
  planBody: PlanBody,
  requestId: string,
  runId: string,
  inputDigest: string,
  exitCode = 0,
) {
  const task = service.snapshotSync().tasks.get(taskId)!;
  const active = service.snapshotSync().contracts!.active.get(task.chainId)!;
  const stdoutRef = {
    path: `runs/${runId}/stdout.log`,
    sha256: canonicalDigest({ runId, inputDigest }),
    mediaType: "text/plain", complete: true,
  };
  const codeState = {
    repo: { repoDir: dir, commonGitDir: null, baselineSha: null, targetBranch: "feature/contracts" },
    worktreeDir: dir, branch: "feature/contracts", headSha: "a".repeat(40),
    inputs: [stdoutRef], inputCoverage: "complete" as const, inputDigest,
  };
  const item = planBody.items[0]!;
  await service.appendContractEvent({
    type: "contract/run-requested", chainId: task.chainId,
    request: { request: {
      requestId, chainId: task.chainId, taskId,
      itemId: item.id, origin: "d-gate",
      expectedPolicyRef: active.policyRef, expectedPlanRef: active.planRef!,
      selectedFiles: item.selection.values,
    }, argv: item.argv, cwd: dir, command: "npm test", sourceArtifacts: [],
    selectedFiles: item.selection.values, environmentRef: stdoutRef },
    before: codeState, requestedAt: 1, effectiveTimeoutMs: 1000,
  }, taskId);
  const pending = service.snapshotSync().contracts!.pendingRuns.get(requestId)!;
  await service.appendContractEvent({
    type: "contract/run-checkpoint", chainId: task.chainId, pending: { ...pending, state: "running" },
  }, taskId);
  await service.appendContractEvent({
    type: "contract/run-recorded", chainId: task.chainId,
    run: {
      id: runId, requestId, chainId: task.chainId, taskId,
      sessionId: task.sessionId, policyRef: active.policyRef, planRef: active.planRef!,
      itemId: item.id, obligationIds: item.obligationIds,
      origin: "d-gate", argv: item.argv, cwd: dir,
      before: codeState, after: codeState, startedAt: 1, endedAt: 2,
      process: { exitCode, signal: null, timedOut: false, aborted: false, infrastructureError: null },
      stdout: stdoutRef, stderr: stdoutRef,
    },
  }, taskId);
  return codeState;
}

async function prepareRevisionControl(
  service: KanbanService,
  candidateId: string,
  approval: Parameters<ReturnType<typeof runtimeControlFor>["prepareRevisionApproval"]>[1],
) {
  const prepared = await runtimeControlFor(service).prepareRevisionApproval(candidateId, approval, neverLaunchedHost());
  if (!prepared.ok) throw new Error(`revision approval control unavailable: ${prepared.code} ${prepared.detail}`);
  return prepared.control;
}

describe("v2 D method revision request (T08 D-1)", () => {
  it.each(["tdd-plan-review-required: scope changed", "gave_up: gate bounced 3 times"]) (
    "does not recover an adopted V2 blocker through TDD amendment: %s",
    async reason => {
      const dir = mkdtempSync(join(tmpdir(), "v2-tdd-amend-blocked-"));
      const service = new KanbanService(new FileEventStore(dir), undefined, new FileEventStore<never>(join(dir, "planning")), undefined, () => "acceptance");
      try {
        const { chain, d } = await v2Chain(service, dir, undefined, false, false);
        const target = { kind: "task" as const, chainId: chain.id, taskId: d.id };
        const round = await service.openRuntimeRound(target);
        const identity = await service.reserveRuntimeAttempt(target, round.id);
        await service.blockRuntimeTask(identity, reason);
        const before = service.snapshotSync();
        const card = before.specCards.get(before.chains.get(chain.id)!.specCardId!)!;
        const plan = { version: 1 as const, mode: "unavailable" as const, unavailable: { reason: "confirmed changed scope", evidence: ["policy"] } };
        const approval = { source: "userQuestions" as const, chainId: chain.id, specCardId: card.id, revision: card.tddPlanRevision ?? 0, planSha256: tddPlanSha256(plan) };
        await expect(service.amendSpecCardTddPlan(card.id, card.tddPlanRevision ?? 0, plan, "confirmed", "human", { resumeTaskId: d.id, approval }))
          .rejects.toThrow(/verified V2 blocked disposition/i);
        const after = service.snapshotSync();
        expect(after.events).toEqual(before.events);
        expect(after.specCards.get(card.id)).toEqual(card);
        expect(after.tasks.get(d.id)?.status).toBe("blocked");
        const replayed = new KanbanService(new FileEventStore(dir)).snapshotSync();
        expect(replayed.events).toEqual(before.events);
        expect(replayed.tasks.get(d.id)?.status).toBe("blocked");
        const amended = await service.amendSpecCardTddPlan(card.id, card.tddPlanRevision ?? 0, plan, "confirmed", "human", { approval });
        expect(amended.tddPlanRevision).toBe(1);
        expect(service.snapshotSync().tasks.get(d.id)?.status).toBe("blocked");
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  );
  it("persists the revision request and the task/blocked in one batch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-revision-request-"));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")),
      undefined, () => "acceptance",
    );
    try {
      const { chain, d, artifacts, policyRef, planRef } = await v2Chain(service, dir);
      // The candidate content is archived through the real artifact store.
      const artifact = await artifacts.putJson({
        candidate: "replace the frozen test method with a narrower one",
        reason: "the approved method cannot run in this environment",
      });
      const candidate: RevisionCandidateRecord = {
        id: "rev-candidate-a",
        ref: { id: "rev-candidate-a", revision: 1, digest: canonicalDigest("candidate-a") },
        artifact,
        requestingTaskId: d.id,
        policyRef,
        planRef,
        codeDigest: "a".repeat(64),
      };
      const stored = await service.requestRevision({
        taskId: d.id,
        candidate,
        reason: "method-failure: the approved test command cannot run",
      }, "d");

      expect(stored.id).toBe("rev-candidate-a");
      const state = service.snapshotSync();
      const requestEvent = state.events.find(event =>
        event.kind === "contract/revision-requested" && event.taskId === d.id);
      expect(requestEvent).toBeDefined();
      // The request, the requested checkpoint and the block land in one
      // contiguous batch: no other event may be interleaved between them.
      const blockedEvent = state.events.find(event =>
        event.kind === "task/blocked" && event.taskId === d.id);
      expect(blockedEvent).toBeDefined();
      const requestSeq = requestEvent!.seq as number;
      const blockedSeq = blockedEvent!.seq as number;
      expect(blockedSeq - requestSeq).toBe(2);
      expect(state.events.filter(event =>
        event.seq > requestSeq && event.seq < blockedSeq)).toHaveLength(1);
      // The requested checkpoint is part of the same batch.
      expect(state.events.some(event =>
        event.kind === "contract/recovery-checkpoint" && event.taskId === d.id
        && (event.payload as { checkpoint?: { step?: string } }).checkpoint?.step === "requested")).toBe(true);
      expect(state.tasks.get(d.id)?.status).toBe("blocked");
      // The candidate is bound to the persisted active contract.
      expect(state.contracts!.revisionCandidates.get("rev-candidate-a")).toBeDefined();
      const active = state.contracts!.active.get(chain.id)!;
      expect(canonicalDigest(active.policyRef)).toBe(canonicalDigest(policyRef));
      expect(canonicalDigest(active.planRef)).toBe(canonicalDigest(planRef));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("commits only one pending revision when different candidates race inside the write transaction", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-revision-concurrent-"));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")), undefined, () => "acceptance",
    );
    try {
      const { d, artifacts, policyRef, planRef } = await v2Chain(service, dir);
      const makeCandidate = async (id: string): Promise<RevisionCandidateRecord> => ({
        id,
        ref: { id, revision: 1, digest: canonicalDigest("candidate-" + id) },
        artifact: await artifacts.putJson({ candidate: id }),
        requestingTaskId: d.id, policyRef, planRef, codeDigest: "a".repeat(64),
      });
      const first = await makeCandidate("rev-race-a");
      const second = await makeCandidate("rev-race-b");
      const results = await Promise.allSettled([
        service.requestRevision({ taskId: d.id, candidate: first, reason: "first method gap" }, "d"),
        service.requestRevision({ taskId: d.id, candidate: second, reason: "second method gap" }, "d"),
      ]);
      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
      const rejected = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
      expect(rejected).toHaveLength(1);
      expect(String(rejected[0]!.reason)).toMatch(/pending revision/);
      const state = service.snapshotSync();
      expect(state.events.filter(event => event.kind === "contract/revision-requested" && event.taskId === d.id)).toHaveLength(1);
      expect(state.events.filter(event => event.kind === "task/blocked" && event.taskId === d.id)).toHaveLength(1);
      expect(state.events.filter(event => event.kind === "contract/recovery-checkpoint"
        && (event.payload.checkpoint as { step?: string } | undefined)?.step === "requested")).toHaveLength(1);
      expect(state.tasks.get(d.id)?.status).toBe("blocked");
      expect([...state.contracts!.recoveries.values()].filter(value => value.step === "requested")
        .filter(value => value.taskId === d.id)).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("binds revision approval to the request block and keeps ordinary recovery closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-revision-block-binding-"));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")), undefined, () => "acceptance",
    );
    try {
      const { d, artifacts, policyRef, planRef } = await v2Chain(service, dir);
      const candidate: RevisionCandidateRecord = {
        id: "rev-bound-block",
        ref: { id: "rev-bound-block", revision: 1, digest: canonicalDigest("bound-block") },
        artifact: await artifacts.putJson({ candidate: "bound-block" }),
        requestingTaskId: d.id, policyRef, planRef, codeDigest: "a".repeat(64),
      };
      await service.requestRevision({ taskId: d.id, candidate, reason: "method cannot execute" }, "d");
      const state = service.snapshotSync();
      const requestBlock = revisionRequestBlockEvent(state, candidate.id);
      const latestBlock = [...state.events].reverse().find(event => event.taskId === d.id && event.kind === "task/blocked");
      expect(requestBlock).toBeDefined();
      expect(requestBlock!.seq).toBe(latestBlock!.seq);
      expect(requestBlock!.payload.failureFact).toMatchObject({
        code: "revision-approval-required", disposition: "blocked", owner: "human-decision",
      });
      expect(buildRuntimeView(state, state.tasks.get(d.id)!).actions.some(action => action.kind === "disposition")).toBe(false);
      const laterUnrelated = {
        chainId: d.chainId, taskId: d.id, kind: "task/blocked" as const,
        payload: { reason: "unrelated condition", failureFact: { disposition: "blocked" } }, author: "system" as const, at: Date.now(),
      };
      const changed = {
        ...state,
        events: [...state.events, { ...laterUnrelated, seq: state.events.at(-1)!.seq + 1 }],
      };
      expect(revisionRequestBlockEvent(changed, candidate.id)?.seq).toBe(requestBlock!.seq);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps new runtime revision blocks unchanged until verified recovery is available", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-revision-blocked-control-"));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")), undefined, () => "acceptance",
    );
    try {
      const { chain, d, artifacts, policyRef, planRef, planBody, policyBody } = await v2Chain(service, dir);
      expect(service.snapshotSync().runtime.adoptedChains.get(chain.id)?.deliveryAnchorVersion).toBe(1);
      const candidate: RevisionCandidateRecord = {
        id: "rev-blocked-control",
        ref: { id: "rev-blocked-control", revision: 1, digest: canonicalDigest("blocked-control") },
        artifact: await artifacts.putJson({ candidate: "narrower method" }),
        requestingTaskId: d.id, policyRef, planRef, codeDigest: "a".repeat(64),
      };
      await service.requestRevision({ taskId: d.id, candidate, reason: "method-failure" }, "d");
      const body: PlanBody = {
        ...planBody, items: [{ ...planBody.items[0]!, argv: ["test", "--", "item-a.test.ts", "--narrow"] }],
      };
      const approval = {
        id: "approval-blocked-control", requestId: "approval-request-blocked-control",
        candidateDigest: candidate.ref.digest,
        context: { kind: "amendment" as const, chainId: chain.id, taskId: d.id, policyRef, planRef, codeDigest: candidate.codeDigest },
        decision: "approved" as const, source: "userQuestions" as const, answeredAt: 10,
      };
      const before = structuredClone(service.snapshotSync().events);
      const active = structuredClone(service.snapshotSync().contracts!.active.get(chain.id));
      await expect(service.approveRevision({
        candidateId: candidate.id, approval,
        policy: { ref: policyRef, body: policyBody, previous: null, sourceRefs: ["approval-a"] } as never,
        plan: { ref: { id: planRef.id, revision: planRef.revision + 1, digest: canonicalDigest(body) }, body, previous: planRef, sourceRefs: ["analysis-a"] },
      })).rejects.toThrow(/verified Ask Me and Host.quiescence control/);
      const state = service.snapshotSync();
      expect(state.events).toEqual(before);
      expect(state.tasks.get(d.id)?.status).toBe("blocked");
      expect(state.contracts!.active.get(chain.id)).toEqual(active);
      expect(state.contracts!.consumedApprovals.has(approval.id)).toBe(false);
      expect(state.contracts!.recoveries.get(`revision:${candidate.id}`)?.step).toBe("requested");
      const restarted = new KanbanService(new FileEventStore(dir), undefined, new FileEventStore<never>(join(dir, "planning")), undefined, () => "acceptance");
      expect(restarted.snapshotSync().tasks.get(d.id)?.status).toBe("blocked");
      expect(restarted.snapshotSync().events).toEqual(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applies the approved revision as one self-consistent batch (T08 D-2)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-revision-approve-"));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")),
      undefined, () => "acceptance",
    );
    try {
      const { chain, d, artifacts, policyRef, planRef, planBody, policyBody } = await v2Chain(service, dir, undefined, false, false);
      const codeState = await persistDRun(service, dir, d.id, planBody, "request-approved", "run-approved", "a".repeat(64));
      const artifact = await artifacts.putJson({ candidate: "narrower method" });
      const candidate: RevisionCandidateRecord = {
        id: "rev-approved",
        ref: { id: "rev-approved", revision: 1, digest: canonicalDigest("approved-candidate") },
        artifact,
        requestingTaskId: d.id,
        policyRef,
        planRef,
        codeDigest: codeState.inputDigest,
      };
      await service.requestRevision({
        taskId: d.id, candidate, reason: "method-failure",
      }, "d");

      // The replacement plan chains from the plan it replaces (plan.previous).
      const newBody: PlanBody = {
        ...planBody,
        items: [{ ...planBody.items[0]!, argv: ["test", "--", "item-a.test.ts", "--narrow"] }],
      };
      const newPlan = {
        ref: { id: planRef.id, revision: planRef.revision + 1, digest: canonicalDigest(newBody) },
        body: newBody,
        previous: planRef,
        sourceRefs: ["analysis-a"],
      };
      const approval = {
        id: "approval-amendment-1",
        requestId: "approval-request-amendment-1",
        candidateDigest: candidate.ref.digest,
        context: {
          kind: "amendment" as const,
          chainId: chain.id,
          taskId: d.id,
          policyRef,
          planRef,
          codeDigest: candidate.codeDigest,
        },
        decision: "approved" as const,
        source: "userQuestions" as const,
        answeredAt: 10,
      };
      const pending = service.snapshotSync();
      const block = pending.events.findLast(event => event.taskId === d.id && event.kind === "task/blocked")!;
      const other = { ...candidate, id: 'other-revision', ref: { ...candidate.ref, id: 'other-revision' } };
      await expect(service.requestRevision({ taskId: d.id, candidate: other, reason: 'another change' }, 'd'))
        .rejects.toThrow(/pending revision/);
      expect(service.snapshotSync().events).toEqual(pending.events);
      const ordinary = await runtimeControlFor(service).applyBlockedDispositionFromBoard({
        requestId: "ordinary-continue", taskId: d.id,
        expectedBlockEpochId: (block.payload.blockEpoch as { id: string }).id,
        disposition: "continue", reason: "continue without amendment approval",
      }, "board-peer", neverLaunchedHost());
      expect(service.snapshotSync().contracts!.active.get(chain.id)?.planRef).toEqual(planRef);
      expect(service.snapshotSync().contracts!.revisionApprovals.has(candidate.id)).toBe(false);
      expect(ordinary).toMatchObject({ ok: false, code: "condition-unverified" });
      expect((ordinary as { detail?: string }).detail).toContain(candidate.id);
      expect((ordinary as { detail?: string }).detail).toContain("D card session");
      expect(service.snapshotSync().tasks.get(d.id)?.status).toBe("blocked");
      expect(service.snapshotSync().events).toEqual(pending.events);
      expect(block.payload.failureFact).toMatchObject({ disposition: "blocked", owner: "human-decision" });
      const orphan = { ...neverLaunchedHost(), jobs: {
        list: () => [{ id: 'owned', owner: d.sessionId, status: 'running' }],
        kill: () => 'already-finished' as const, wait: async (id: string) => ({ id, status: 'completed' }),
      } };
      expect(await runtimeControlFor(service).prepareRevisionApproval(candidate.id, approval, orphan))
        .toMatchObject({ ok: false, code: 'activity-unknown' });
      expect(service.snapshotSync().events).toEqual(pending.events);
      const runtimeDispositionControl = await prepareRevisionControl(service, candidate.id, approval);

      await service.approveRevision({
        candidateId: candidate.id,
        approval,
        // §4.10: an unchanged strategy reuses the original policy ref.
        policy: { ref: policyRef, body: policyBody, previous: null, sourceRefs: ["approval-a"] } as never,
        plan: newPlan,
        runtimeDispositionControl,
      });

      const state = service.snapshotSync();
      // The new plan is active and chains from the old one.
      const active = state.contracts!.active.get(chain.id)!;
      expect(canonicalDigest(active.planRef)).toBe(canonicalDigest(newPlan.ref));
      expect(canonicalDigest(active.policyRef)).toBe(canonicalDigest(policyRef));
      // The whole batch landed together.
      // §4.10: the whole revision is one self-consistent batch. The proposal
      // lands first, the approval binds it, the adoption activates it and the
      // approved checkpoint closes the request.
      // The approval batch is the contiguous run of events after the request.
      const approvalSeq = state.events.find(e =>
        e.kind === "contract/revision-approved")!.seq as number;
      const batchKinds = state.events
        .filter(e => e.chainId === chain.id
          && (e.seq as number) >= approvalSeq - 1
          && ["contract/revision-approved", "contract/plan-proposed", "contract/plan-adopted", "contract/recovery-checkpoint"].includes(e.kind))
        .map(e => e.kind);
      // §4.10: the proposal, the approval, the adoption, the approved
      // checkpoint and the task rebind are one self-consistent batch.
      expect(batchKinds).toEqual([
        "contract/plan-proposed",
        "contract/revision-approved",
        "contract/plan-adopted",
        "contract/recovery-checkpoint",
        "contract/recovery-checkpoint",
      ]);
      // The rebind is in the same batch, so the task is claimable again.
      const rebound = state.events.find(e =>
        e.kind === "task/unblocked" && e.taskId === d.id);
      expect(rebound).toBeDefined();
      expect(rebound?.author).toBe("system");
      expect(rebound?.payload["runtimeDisposition"]).toMatchObject({
        requestId: `revision:${candidate.id}`,
        disposition: "continue",
        revisionApproval: { candidateId: candidate.id, approvalId: approval.id },
        quiescence: { kind: "never-launched" },
      });
      expect(state.tasks.get(d.id)?.status).toBe("ready");
      // The earlier P delivery is what produced the first proposal/adoption:
      // the revision batch is the only one that carries the approval.
      expect(state.events.filter(e => e.kind === "contract/revision-approved")).toHaveLength(1);
      // The approval was consumed exactly once.
      expect(state.contracts!.consumedApprovals.has("approval-amendment-1")).toBe(true);
      expect(state.contracts!.consumedApprovals.get("approval-amendment-1")).toBe(canonicalDigest(approval));
      // The revision approval is recorded against the persisted candidate.
      expect(state.contracts!.revisionApprovals.get(candidate.id)).toBeDefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("drives the recovery service from the production ports (T08 D-3)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-recovery-ports-"));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")),
      undefined, () => "acceptance",
    );
    try {
      const { chain, d, artifacts, policyRef, planRef, planBody } = await v2Chain(service, dir, undefined, false, false);
      // The current code digest comes from a persisted run for this D task.
      const stdoutRef = {
        path: "runs/ports/stdout.log", sha256: "d".repeat(64),
        mediaType: "text/plain", complete: true,
      };
      const codeState = {
        repo: { repoDir: dir, commonGitDir: null, baselineSha: null, targetBranch: "feature/contracts" },
        worktreeDir: dir, branch: "feature/contracts", headSha: "a".repeat(40),
        inputs: [stdoutRef], inputCoverage: "complete" as const,
        inputDigest: "e".repeat(64),
      };
      const active = service.snapshotSync().contracts!.active.get(chain.id)!;
      await service.appendContractEvent({
        type: "contract/run-requested", chainId: chain.id,
        request: {
          request: {
            requestId: "request-ports", chainId: chain.id, taskId: d.id,
            itemId: planBody.items[0]!.id, origin: "d-gate",
            expectedPolicyRef: active.policyRef, expectedPlanRef: active.planRef!,
            selectedFiles: planBody.items[0]!.selection.values,
          },
          argv: planBody.items[0]!.argv, cwd: dir, command: "npm test",
          sourceArtifacts: [], selectedFiles: planBody.items[0]!.selection.values,
          environmentRef: stdoutRef,
        },
        before: codeState, requestedAt: 1, effectiveTimeoutMs: 1000,
      }, d.id);
      const pending = service.snapshotSync().contracts!.pendingRuns.get("request-ports")!;
      await service.appendContractEvent({
        type: "contract/run-checkpoint", chainId: chain.id,
        pending: { ...pending, state: "running" },
      }, d.id);
      await service.appendContractEvent({
        type: "contract/run-recorded", chainId: chain.id,
        run: {
          id: "run-ports", requestId: "request-ports", chainId: chain.id, taskId: d.id,
          sessionId: d.sessionId, policyRef: active.policyRef, planRef: active.planRef!,
          itemId: planBody.items[0]!.id, obligationIds: planBody.items[0]!.obligationIds,
          origin: "d-gate", argv: planBody.items[0]!.argv, cwd: dir,
          before: codeState, after: codeState, startedAt: 1, endedAt: 2,
          process: { exitCode: 0, signal: null, timedOut: false, aborted: false, infrastructureError: null },
          stdout: stdoutRef, stderr: stdoutRef,
        },
      }, d.id);
      const revisionPlanBody: PlanBody = {
        ...planBody,
        items: [{ ...planBody.items[0]!, argv: ["test", "--", "item-a.test.ts", "--narrow"] }],
      };
      const revisionProposal = { version: 1 as const, planBody: revisionPlanBody };
      const artifact = await artifacts.putJson({
        failureEvidence: "the approved method cannot run",
        candidate: revisionProposal,
        impact: "one verification command changes",
        reason: "use the maintained test runner invocation",
      });
      const candidate: RevisionCandidateRecord = {
        id: "rev-ports",
        ref: { id: "rev-ports", revision: 1, digest: canonicalDigest(revisionProposal) },
        artifact,
        requestingTaskId: d.id,
        policyRef,
        planRef,
        // The candidate must bind the CURRENT code digest, which the
        // production ports read from the persisted run.
        codeDigest: codeState.inputDigest,
      };
      // The candidate is stored before the request: the recovery service
      // validates a request against the stored candidate, so the production
      // ports must be able to read it back from the archive.
      await service.requestRevision({
        taskId: d.id, candidate, reason: "method-failure",
      }, "d");
      // The production ports read the persisted contract; the recovery
      // service drives them exactly like the host would.
      const ports = createContractRecoveryPorts({
        kanban: service, chainId: chain.id, taskId: d.id, role: "d",
      });
      // The complete versioned replacement must be derived from the persisted
      // candidate archive, not inferred as activePlan.revision + 1.
      const amendment = await ports.resolveAmendment(candidate);
      expect(amendment).not.toBeNull();
      expect(amendment).toMatchObject({
        candidateDigest: candidate.ref.digest,
        policy: { ref: policyRef },
        plan: {
          body: revisionPlanBody,
          previous: planRef,
          sourceRefs: [`artifact:${artifact.sha256}`],
          ref: {
          id: planRef.id, revision: planRef.revision + 1,
          digest: canonicalDigest(revisionPlanBody),
          },
        },
      });
      const recovery = createContractRecovery(ports);
      const result = await recovery.requestFromD(candidate);
      // The request either lands or reports a typed, actionable failure —
      // it never fabricates a success.
      // A single positive assertion: the production ports must actually
      // complete one request, not merely report a typed failure.
      expect(result.ok).toBe(true);
      if (!result.ok) {
        throw new Error(`unexpected recovery failure: ${result.code} ${result.nextAction}`);
      }
      expect(result.value.step).toBe("requested");
      expect(service.snapshotSync().contracts!.revisionCandidates.has("rev-ports")).toBe(true);
      // The request was persisted, not merely acknowledged.
      expect(service.snapshotSync().contracts!.revisionRequests.has("rev-ports")).toBe(true);
      // The snapshot the ports build comes from persisted facts.
      const snapshot = await ports.load();
      expect(snapshot.chainId).toBe(chain.id);
      expect(snapshot.caller?.taskId).toBe(d.id);
      expect(snapshot.caller?.role).toBe("d");
      expect(canonicalDigest(snapshot.active.policyRef)).toBe(canonicalDigest(policyRef));
      expect(snapshot.revision).toBeGreaterThan(0);
      const approval = {
        id: "approval-ports-revision", requestId: "approval-request-ports-revision",
        candidateDigest: candidate.ref.digest,
        context: {
          kind: "amendment" as const, chainId: chain.id, taskId: d.id,
          policyRef, planRef, codeDigest: codeState.inputDigest,
        },
        decision: "approved" as const, source: "userQuestions" as const, answeredAt: 12,
      };
      const runtimeDispositionControl = await prepareRevisionControl(service, candidate.id, approval);
      const approvalPorts = createContractRecoveryPorts({
        kanban: service, chainId: chain.id, taskId: d.id, role: "d",
        runtimeDispositionControl,
        activate: async request => {
          // Stand in for the dispatcher's persisted claim event; the callback
          // reports success only after KanbanService confirms the running task.
          await service.claimTask(request.taskId, "system");
          await service.recordRevisionActivation({ candidateId: candidate.id, outcome: "activated" }, "system");
          return { claimed: service.snapshotSync().tasks.get(request.taskId)?.status === "running" };
        },
      });
      const approvalRecovery = createContractRecovery(approvalPorts);
      const approvalResult = await approvalRecovery.approveAndResume(candidate.id, approval);
      expect(approvalResult).toMatchObject({ ok: true, value: { step: "activated" } });

      // The approval batch rebinds the blocked task to a claimable state.
      const rebound = await approvalPorts.load();
      expect(rebound.taskStatus).toBe("running");
      const activationRequest = {
        requestId: `revision:${candidate.id}`, chainId: chain.id, taskId: d.id,
        candidateRef: candidate.ref, policyRef, planRef: { ...planRef, revision: planRef.revision + 1, digest: canonicalDigest(revisionPlanBody) },
      };
      expect(await approvalPorts.readActivationStatus(activationRequest)).toEqual({
        kind: "claimed", activation: activationRequest,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a runner-only amendment before asking Ask Me on an anchored V2 D task", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-revision-main-approval-"));
    const artifactDir = join(dir, "contract-artifacts");
    mkdirSync(artifactDir);
    const artifacts = new FileContractArtifactStore(artifactDir);
    let service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")),
      undefined, () => "acceptance",
    );
    const buildTool = (questions: { ask: (request: { questions: Array<{ id: string; detail?: string }> }) => Promise<unknown> }) => {
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      const ctx = {
        get(key: string) {
          if (key === "tools") return { register(def: { name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }) { registry.push(def); return () => {}; } };
          if (key === "kanban") return { service, contractExecutionForTool: async () => ({ verifyRevisionSnapshot: async () => true, dispose: async () => {} }) };
          if (key === "userQuestions") return questions;
          if (key === "wiki") return { search: async () => [], write: async (path: string) => ({ path }) };
          return undefined;
        },
      };
      registerMainSessionTools(ctx as never, { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never, { contractArtifactStore: artifacts });
      return registry.find(tool => tool.name === "kanban_approve_tdd_revision")!;
    };
    try {
      const acceptanceArtifacts = new MemoryExecutionArtifacts();
      const { chain, d, planBody, planRef, policyRef } = await v2Chain(service, dir, acceptanceArtifacts, true);
      service.setContractArtifactStore(artifacts);
      const stdoutRef = { path: "runs/main-approval/stdout.log", sha256: "d".repeat(64), mediaType: "text/plain", complete: true };
      const codeState = {
        repo: { repoDir: dir, commonGitDir: null, baselineSha: null, targetBranch: "feature/contracts" },
        worktreeDir: dir, branch: "feature/contracts", headSha: "a".repeat(40),
        inputs: [stdoutRef], inputCoverage: "complete" as const, inputDigest: "e".repeat(64),
      };
      const active = service.snapshotSync().contracts!.active.get(chain.id)!;
      await service.appendContractEvent({
        type: "contract/run-requested", chainId: chain.id,
        request: { request: {
          requestId: "request-main-approval", chainId: chain.id, taskId: d.id,
          itemId: planBody.items[0]!.id, origin: "d-gate",
          expectedPolicyRef: active.policyRef, expectedPlanRef: active.planRef!,
          selectedFiles: planBody.items[0]!.selection.values,
        }, argv: planBody.items[0]!.argv, cwd: dir, command: "npm test", sourceArtifacts: [],
        selectedFiles: planBody.items[0]!.selection.values, environmentRef: stdoutRef },
        before: codeState, requestedAt: 1, effectiveTimeoutMs: 1000,
      }, d.id);
      const pending = service.snapshotSync().contracts!.pendingRuns.get("request-main-approval")!;
      await service.appendContractEvent({ type: "contract/run-checkpoint", chainId: chain.id, pending: { ...pending, state: "running" } }, d.id);
      await service.appendContractEvent({
        type: "contract/run-recorded", chainId: chain.id,
        run: {
          id: "run-main-approval", requestId: "request-main-approval", chainId: chain.id, taskId: d.id,
          sessionId: d.sessionId, policyRef: active.policyRef, planRef: active.planRef!,
          itemId: planBody.items[0]!.id, obligationIds: planBody.items[0]!.obligationIds,
          origin: "d-gate", argv: planBody.items[0]!.argv, cwd: dir,
          before: codeState, after: codeState, startedAt: 1, endedAt: 2,
          process: { exitCode: 1, signal: null, timedOut: false, aborted: false, infrastructureError: null },
          stdout: stdoutRef, stderr: stdoutRef,
        },
      }, d.id);

      const revisedPlanBody: PlanBody = {
        ...planBody,
        items: [{ ...planBody.items[0]!, argv: ["test", "--", "item-a.test.ts", "--narrow"] }],
      };
      const proposal = { version: 1 as const, planBody: revisedPlanBody };
      const candidateId = "rev-main-approval";
      const artifact = await artifacts.putJson({
        failureEvidence: "the persisted run failed with exit code 1",
        candidate: proposal,
        impact: "one verification command changes within the same selected file",
        reason: "the original runner arguments cannot isolate the failing case",
      });
      const candidate: RevisionCandidateRecord = {
        id: candidateId,
        ref: { id: candidateId, revision: 1, digest: canonicalDigest(proposal) },
        artifact, requestingTaskId: d.id, policyRef, planRef, codeDigest: codeState.inputDigest,
      };
      await service.requestRevision({ taskId: d.id, candidate, reason: "method-failure" }, "d");

      const ask = vi.fn(async () => { throw new Error("anchored amendment must not ask the user"); });
      const tool = buildTool({ ask })!;
      const exec = { agent: { session: { header: { id: "owner", agentPreset: "swarm", cwd: dir } } } };
      const result = await tool.execute({ candidateId }, exec) as Record<string, unknown>;
      expect(result).toMatchObject({ ok: false, code: "runner-only-amendment-not-required" });
      expect(result["guidance"]).toMatch(/runner or command.*project method/i);
      expect(ask).not.toHaveBeenCalled();
      expect(service.snapshotSync().tasks.get(d.id)?.status).toBe("blocked");
      expect([...service.snapshotSync().contracts!.approvals.values()]
        .filter(value => value.candidateDigest === candidate.ref.digest)).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["owner", "owner-earlier", "card", "reopen", "decline-retry", "disposed", "replaced", "reload"] as const)("asks through Ask Me and resumes the same anchored D task (%s)", async entry => {
    const cardEntry = entry !== "owner" && entry !== "owner-earlier";
    const hasEarlierCode = entry === "owner-earlier";
    const dir = mkdtempSync(join(tmpdir(), "v2-revision-main-ask-me-"));
    const artifactDir = join(dir, "contract-artifacts");
    mkdirSync(artifactDir);
    const artifacts = new FileContractArtifactStore(artifactDir);
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")),
      undefined, () => "acceptance",
    );
    let runtimeHost: {
      agents: { get(id: string): unknown; list(): unknown[]; isOwnedBy(id: string, owner: unknown): boolean };
      terminals: { list(owner: unknown): Array<{ sessionId: string }>; kill(owner: unknown, id: string, reason: string): Promise<boolean>; hasOwnerActivity(owner: unknown): boolean };
      subagents: { listDescendants(id: string): Promise<unknown[]> };
    } | undefined;
    const listeners = new Map<string, Array<(payload: unknown) => void>>();
    const cleanups: Array<() => void> = [];
    const buildTool = (questions: { ask: (request: { questions: Array<{ id: string; header: string; question: string; detail?: string }> }) => Promise<unknown> }) => {
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      const ctx = {
        ...(cardEntry ? {
          on(name: string, listener: (payload: unknown) => void) {
            listeners.set(name, [...(listeners.get(name) ?? []), listener]);
          },
          effect(setup: () => () => void) { cleanups.push(setup()); },
        } : {}),
        get(key: string) {
          if (key === "tools") return { register(def: { name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }) { registry.push(def); return () => {}; } };
          if (key === "kanban") return { service, contractExecutionForTool: async () => ({ verifyRevisionSnapshot: async () => true, dispose: async () => {} }) };
          if (key === "userQuestions") return questions;
          if (key === "agents") return runtimeHost?.agents;
          if (key === "terminals") return runtimeHost?.terminals;
          if (key === "subagents") return runtimeHost?.subagents;
          if (key === "wiki") return { search: async () => [], write: async (path: string) => ({ path }) };
          return undefined;
        },
      };
      registerMainSessionTools(ctx as never, { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never, { contractArtifactStore: artifacts });
      return registry.find(tool => tool.name === "kanban_approve_tdd_revision")!;
    };
    try {
      const acceptanceArtifacts = new MemoryExecutionArtifacts();
      const { chain, d, planBody, planRef, policyRef, policyBody } = await v2Chain(service, dir, acceptanceArtifacts, true, false);
      const target = { kind: "task" as const, chainId: chain.id, taskId: d.id };
      const round = await service.openRuntimeRound(target);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      await service.claimTask(d.id, "system");
      let agentStatus = "running";
      const hostAgent = {
        id: identity.sessionId,
        session: { header: { id: identity.sessionId } },
        get status() { return agentStatus; },
        cancel: vi.fn(() => { agentStatus = "idle"; }),
        whenIdle: vi.fn(async () => {}),
      };
      if (entry !== "reopen") bindRuntimeIdentity(hostAgent, identity);
      let liveAgent = hostAgent;
      let registered = !cardEntry || entry === "reload";
      runtimeHost = {
        agents: {
          get: (id: string) => registered && id === hostAgent.id ? liveAgent : undefined,
          list: () => registered ? [liveAgent] : [],
          isOwnedBy: () => false,
        },
        terminals: { list: () => [], kill: async () => true, hasOwnerActivity: () => false },
        subagents: { listDescendants: async () => [] },
      };
      service.setContractArtifactStore(artifacts);
      const stdoutRef = { path: "runs/ask-me/stdout.log", sha256: "d".repeat(64), mediaType: "text/plain", complete: true };
      const codeState = {
        repo: { repoDir: dir, commonGitDir: null, baselineSha: null, targetBranch: "feature/contracts" },
        worktreeDir: dir, branch: "feature/contracts", headSha: "a".repeat(40),
        inputs: [stdoutRef], inputCoverage: "complete" as const, inputDigest: "e".repeat(64),
      };
      const active = service.snapshotSync().contracts!.active.get(chain.id)!;
      await service.appendContractEvent({
        type: "contract/run-requested", chainId: chain.id,
        request: { request: {
          requestId: "request-ask-me", chainId: chain.id, taskId: d.id,
          itemId: planBody.items[0]!.id, origin: "d-gate",
          expectedPolicyRef: active.policyRef, expectedPlanRef: active.planRef!,
          selectedFiles: planBody.items[0]!.selection.values,
        }, argv: planBody.items[0]!.argv, cwd: dir, command: "npm test", sourceArtifacts: [],
        selectedFiles: planBody.items[0]!.selection.values, environmentRef: stdoutRef },
        before: codeState, requestedAt: 1, effectiveTimeoutMs: 1000,
      }, d.id);
      const pending = service.snapshotSync().contracts!.pendingRuns.get("request-ask-me")!;
      await service.appendContractEvent({ type: "contract/run-checkpoint", chainId: chain.id, pending: { ...pending, state: "running" } }, d.id);
      await service.appendContractEvent({
        type: "contract/run-recorded", chainId: chain.id,
        run: {
          id: "run-ask-me", requestId: "request-ask-me", chainId: chain.id, taskId: d.id,
          sessionId: d.sessionId, policyRef: active.policyRef, planRef: active.planRef!,
          itemId: planBody.items[0]!.id, obligationIds: planBody.items[0]!.obligationIds,
          origin: "d-gate", argv: planBody.items[0]!.argv, cwd: dir,
          before: codeState, after: codeState, startedAt: 1, endedAt: 2,
          process: { exitCode: 1, signal: null, timedOut: false, aborted: false, infrastructureError: null },
          stdout: stdoutRef, stderr: stdoutRef,
        },
      }, d.id);
      if (hasEarlierCode) {
        await persistDRun(service, dir, d.id, planBody, "request-ask-me-earlier", "run-ask-me-earlier", "d".repeat(64));
        await persistDRun(service, dir, d.id, planBody, "request-ask-me-current", "run-ask-me-current", codeState.inputDigest);
      }

      const changedPolicyBody: PolicyBody = {
        ...policyBody,
        targets: [{ ...policyBody.targets[0]!, text: "Preserve behavior for the newly confirmed requirement" }],
      };
      const changedPolicyRef = {
        ...policyRef, revision: policyRef.revision + 1, digest: canonicalDigest(changedPolicyBody),
      };
      const changedPlanBody: PlanBody = { ...planBody, policyRef: changedPolicyRef };
      const proposal = { version: 1 as const, policyBody: changedPolicyBody, planBody: changedPlanBody };
      const candidateId = "rev-main-ask-me";
      const artifact = await artifacts.putJson({
        failureEvidence: "The current delivery review found a newly confirmed target requirement.",
        candidate: proposal,
        impact: "The same D task must preserve the new target requirement and its acceptance evidence.",
        reason: "The approved target text no longer describes the confirmed requirement.",
      });
      const candidate: RevisionCandidateRecord = {
        id: candidateId,
        ref: { id: candidateId, revision: 1, digest: canonicalDigest(proposal) },
        artifact, requestingTaskId: d.id, policyRef, planRef, codeDigest: codeState.inputDigest,
      };
      await service.requestRevision({ taskId: d.id, candidate, reason: "confirmed target drift" }, "d");

      let releaseAnswer!: () => void;
      const waiting = new Promise<void>(resolve => { releaseAnswer = resolve; });
      let attempts = 0;
      const ask = vi.fn(async (_request: { questions: Array<{ id: string; header: string; question: string; detail?: string }> }) => {
        attempts++;
        if (entry === "disposed" || entry === "replaced") await waiting;
        const reject = entry === "decline-retry" && attempts === 1;
        return { answers: [{ id: "tdd-revision-approval", selected: [reject ? "拒绝并保持原卡阻塞" : "批准变更并继续原 D 卡"] }] };
      });
      const tool = buildTool({ ask })!;
      const exec = { agent: { session: { header: { id: "owner", agentPreset: "swarm", cwd: dir } } } };
      if (cardEntry) {
        expect(blockReviewState(service.snapshotSync(), d.id).awaitingApproval).toBe(true);
        registered = true;
        expect(queueCardRevision(service, d.id, candidateId, { ...hostAgent })).toBe(false);
        expect(queueCardRevision(service, d.id, "wrong-candidate", hostAgent)).toBe(false);
        if (entry === "card") {
          hostAgent.whenIdle.mockImplementationOnce(() => waiting);
          expect(queueCardRevision(service, d.id, candidateId)).toBe(true);
          expect(queueCardRevision(service, d.id, candidateId)).toBe(true);
          // Mira renders user-questions only while a turn is active: the dialog
          // must be presented before the requesting turn goes idle, while the
          // apply still waits for that turn to finish.
          await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
          expect(hostAgent.cancel).not.toHaveBeenCalled();
          releaseAnswer();
        }
        agentStatus = "idle";
        if (entry !== "card" && entry !== "reload") {
          for (const listener of listeners.get("agent/created") ?? []) listener({ agent: hostAgent });
        }
        await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
        expect(ask.mock.calls[0]?.[0]).toMatchObject({ agent: hostAgent });
        if (entry === "disposed" || entry === "replaced") {
          if (entry === "disposed") {
            for (const listener of listeners.get("agent/disposed") ?? []) listener({ agent: hostAgent });
          } else liveAgent = { ...hostAgent };
          releaseAnswer();
          await new Promise(resolve => setImmediate(resolve));
          expect(hostAgent.cancel).not.toHaveBeenCalled();
          expect(service.snapshotSync().tasks.get(d.id)?.status).toBe("blocked");
          expect(service.snapshotSync().contracts!.revisionApprovals.has(candidateId)).toBe(false);
          return;
        }
        if (entry === "decline-retry") {
          await vi.waitFor(() => expect(service.snapshotSync().events.some(e =>
            e.taskId === d.id && e.kind === "task/commented" && String(e.payload.body).includes("declined"))).toBe(true));
          expect(service.snapshotSync().tasks.get(d.id)?.status).toBe("blocked");
          expect(service.snapshotSync().contracts!.revisionApprovals.has(candidateId)).toBe(false);
          type Command = { handler(input: unknown): Promise<{ kind: string; text: string }> };
          let command!: Command;
          const commands = { register(def: Command) { command = def; } };
          installRoleResumeCommand({ agent: hostAgent, agentCtx: { get: () => commands },
            taskId: d.id, kanban: service, ctx: {} as never });
          const retry = await command.handler({ commandId: "retry", agent: hostAgent, rawInput: "批准" });
          expect(retry.kind).toBe("success");
          expect(retry.text).toContain("Ask Me");
        }
        await vi.waitFor(() => expect(service.snapshotSync().tasks.get(d.id)?.status).toBe("ready"));
      } else {
        const result = await tool.execute({ candidateId }, exec) as Record<string, unknown>;
        expect(result, JSON.stringify(result)).toMatchObject({ ok: true, candidateId, taskId: d.id, approvalPersisted: true });
      }
      expect(ask).toHaveBeenCalledTimes(entry === "decline-retry" ? 2 : 1);
      const askRequest = ask.mock.calls[0]![0] as { questions: Array<{ id: string; header: string; question: string; detail?: string }> };
      expect(askRequest.questions).toHaveLength(1);
      expect(askRequest.questions[0]).toMatchObject({
        id: "tdd-revision-approval",
        header: "D 目标/权限变更确认",
        intent: { kind: "approval", approve: "批准变更并继续原 D 卡", reject: "拒绝并保持原卡阻塞" },
      });
      expect(askRequest.questions[0]!.question).toContain("原 D 卡");
      const presented = JSON.parse(askRequest.questions[0]!.detail!);
      expect(presented).toMatchObject({
        chainId: chain.id,
        task: { id: d.id, status: "blocked" },
        candidateDigest: candidate.ref.digest,
        previous: { policy: { body: { targets: [{ text: policyBody.targets[0]!.text }] } } },
        proposed: { policy: { body: { targets: [{ text: changedPolicyBody.targets[0]!.text }] } } },
      });
      expect(hostAgent.cancel).toHaveBeenCalledTimes(1);
      expect(agentStatus).toBe("idle");

      const after = service.snapshotSync();
      expect(after.chains.has(chain.id)).toBe(true);
      expect([...after.tasks.values()].filter(task => task.chainId === chain.id && task.assignee === "d")).toHaveLength(1);
      expect(after.tasks.get(d.id)?.status).toBe("ready");
      expect(blockReviewState(after, d.id).awaitingApproval).toBe(false);
      expect(after.contracts!.active.get(chain.id)?.policyRef).toEqual(changedPolicyRef);
      const approval = [...after.contracts!.approvals.values()].find(value => value.candidateDigest === candidate.ref.digest);
      expect(approval).toMatchObject({ source: "userQuestions", decision: "approved", context: { taskId: d.id, chainId: chain.id, codeDigest: codeState.inputDigest } });
      if (!approval) throw new Error("persisted Ask Me approval is missing");
      const resumedView = resolveRoleContractView(after, after.tasks.get(d.id)!);
      expect(resumedView.ok).toBe(true);
      if (resumedView.ok) {
        const amendmentEvidence = resumedView.view.revisions.active.find(entry => entry.id === `approved-plan-revision:${candidate.id}`);
        expect(amendmentEvidence?.text).toContain("Ask Me");
        expect(amendmentEvidence?.text).toContain(`approval=${approval.id}`);
        expect(amendmentEvidence?.sourceRefs).toContain(`approval:${approval.id}`);
        expect(amendmentEvidence?.sourceRefs).toContain(`event:${after.events.find(event => event.kind === "task/unblocked" && event.taskId === d.id)!.seq}`);
        const prompt = renderRoleContract(resumedView.view, { resume: true });
        expect(prompt).toContain(changedPolicyBody.targets[0]!.text);
        expect(prompt).toContain(`approval=${approval.id}`);
        // The approved-revision line names what to execute, not a serialized
        // copy of the bodies: the digests on the same line already prove which
        // policy/plan this is, and a JSON dump made one prompt line unbounded.
        // Targets, verification requirements, grants and the plan must all still
        // be readable — as semantics, not as JSON.
        expect(prompt).toContain('approved targets:');
        expect(prompt).toContain('verification requirements:');
        expect(prompt).toContain('生效计划：');
        expect(prompt).toContain('依赖授权');
        expect(prompt).toContain('环境影响');
        expect(prompt, '策略体不得以 JSON 形态进入提示词').not.toContain('{"policyRef"');
        expect(prompt).not.toContain('"targetIds"');
        const revisionLine = amendmentEvidence!.text;
        expect(revisionLine).not.toContain('{"');
        expect(revisionLine.length, '批准修订行必须保持单行可读').toBeLessThan(1200);
      }
      expect(after.contracts!.consumedApprovals.get(approval!.id)).toBe(canonicalDigest(approval));
      if (cardEntry) {
        expect(after.events.filter(e => e.kind === "task/unblocked" && e.taskId === d.id)).toHaveLength(1);
        expect(queueCardRevision(service, d.id, candidateId)).toBe(false);
        await service.claimTask(d.id, "system");
        await service.recordRevisionActivation({ candidateId, outcome: "activated" }, "system");
        const activated = service.snapshotSync();
        expect(activated.tasks.get(d.id)?.status).toBe("running");
        expect(activated.contracts!.recoveries.get("revision:" + candidateId)?.step).toBe("activated");
      }
    } finally {
      for (const cleanup of cleanups) cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("presents Ask Me in the active D turn and reopens it from a Mira user message", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-revision-mira-card-"));
    const artifactDir = join(dir, "contract-artifacts");
    mkdirSync(artifactDir);
    const artifacts = new FileContractArtifactStore(artifactDir);
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")),
      undefined, () => "acceptance",
    );
    const listeners = new Map<string, Array<(payload: unknown, event?: unknown) => void>>();
    const cleanups: Array<() => void> = [];
    try {
      const { chain, d, planBody, planRef, policyRef, policyBody } = await v2Chain(
        service, dir, new MemoryExecutionArtifacts(), true, false,
      );
      const target = { kind: "task" as const, chainId: chain.id, taskId: d.id };
      const round = await service.openRuntimeRound(target);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      await service.claimTask(d.id, "system");
      let agentStatus = "running";
      const hostAgent = {
        id: identity.sessionId,
        session: { header: { id: identity.sessionId } },
        get status() { return agentStatus; },
        cancel: vi.fn(() => { agentStatus = "idle"; }),
        whenIdle: vi.fn(async () => {}),
      };
      bindRuntimeIdentity(hostAgent, identity);
      service.setContractArtifactStore(artifacts);
      const codeState = await persistDRun(service, dir, d.id, planBody, "request-mira", "run-mira", "e".repeat(64));

      let releaseAnswer!: () => void;
      const answerGate = new Promise<void>(resolve => { releaseAnswer = resolve; });
      let firstEntered!: () => void;
      const firstAsked = new Promise<void>(resolve => { firstEntered = resolve; });
      let secondEntered!: () => void;
      const secondAsked = new Promise<void>(resolve => { secondEntered = resolve; });
      let askCount = 0;
      const ask = vi.fn(async () => {
        askCount += 1;
        if (askCount === 1) {
          firstEntered();
          return new Promise<never>(() => {});
        }
        secondEntered();
        await answerGate;
        return { answers: [{ id: "tdd-revision-approval", selected: ["批准变更并继续原 D 卡"] }] };
      });
      const agents = {
        get: (id: string) => id === identity.sessionId ? hostAgent : undefined,
        list: () => [hostAgent],
        isOwnedBy: () => false,
      };
      const ctx = {
        on(name: string, listener: (payload: unknown, event?: unknown) => void) {
          listeners.set(name, [...(listeners.get(name) ?? []), listener]);
        },
        effect(setup: () => () => void) { cleanups.push(setup()); },
        get(key: string) {
          if (key === "tools") return { register: () => () => {} };
          if (key === "kanban") return {
            service,
            contractExecutionForTool: async () => ({ verifyRevisionSnapshot: async () => true, dispose: async () => {} }),
          };
          if (key === "userQuestions") return { ask };
          if (key === "agents") return agents;
          if (key === "terminals") return { list: () => [], kill: async () => true, hasOwnerActivity: () => false };
          if (key === "subagents") return { listDescendants: async () => [] };
          return undefined;
        },
      };
      registerMainSessionTools(ctx as never, { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never, { contractArtifactStore: artifacts });
      // Let the startup restore pass see the pre-request state, as in production.
      await new Promise(resolve => setImmediate(resolve));

      const changedPolicyBody: PolicyBody = {
        ...policyBody,
        targets: [{ ...policyBody.targets[0]!, text: "Preserve behavior after the newly confirmed requirement" }],
      };
      const changedPolicyRef = { ...policyRef, revision: policyRef.revision + 1, digest: canonicalDigest(changedPolicyBody) };
      const proposal = { version: 1 as const, policyBody: changedPolicyBody, planBody: { ...planBody, policyRef: changedPolicyRef } };
      const candidateId = "rev-mira-card";
      const artifact = await artifacts.putJson({
        failureEvidence: "D found a newly confirmed target requirement.",
        candidate: proposal,
        impact: "The same D task must preserve the newly confirmed target.",
        reason: "The approved target text is incomplete.",
      });
      const candidate: RevisionCandidateRecord = {
        id: candidateId,
        ref: { id: candidateId, revision: 1, digest: canonicalDigest(proposal) },
        artifact, requestingTaskId: d.id, policyRef, planRef, codeDigest: codeState.inputDigest,
      };
      await service.requestRevision({ taskId: d.id, candidate, reason: "confirmed requirement drift" }, "d");
      expect(service.snapshotSync().tasks.get(d.id)?.status).toBe("blocked");

      // A startup/restore Ask Me asked outside any turn can be invisible to
      // Mira. It must not make the next active turn wait for its timeout.
      for (const listener of listeners.get("agent/created") ?? []) listener({ agent: hostAgent });
      await firstAsked;
      expect(ask).toHaveBeenCalledTimes(1);

      // Non-user messages (for example the system revision notice) must not open Ask Me.
      for (const listener of listeners.get("session/event") ?? []) {
        listener({ id: identity.sessionId }, { type: "user/message", data: { source: { kind: "dsh-swarm-revision-notice" } } });
      }
      await new Promise(resolve => setImmediate(resolve));
      expect(ask).toHaveBeenCalledTimes(1);

      // Mira delivers `/resume` or typed agreement as an ordinary user message
      // while the card's turn is active; Ask Me must open inside that turn.
      for (const listener of listeners.get("session/event") ?? []) {
        listener({ id: identity.sessionId }, { type: "user/message", data: { source: { kind: "user" } } });
      }
      await secondAsked;
      expect(ask).toHaveBeenCalledTimes(2);
      expect(hostAgent.cancel).not.toHaveBeenCalled();
      releaseAnswer();

      await vi.waitFor(() => expect(service.snapshotSync().tasks.get(d.id)?.status).toBe("ready"));
      expect(hostAgent.cancel).toHaveBeenCalledTimes(1);
      expect([...service.snapshotSync().contracts!.approvals.values()]
        .filter(value => value.candidateDigest === candidate.ref.digest)).toHaveLength(1);
    } finally {
      for (const cleanup of cleanups) cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not apply an Ask Me approval if live D worktree inputs no longer match the recorded run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-revision-stale-worktree-"));
    const artifactDir = join(dir, "contract-artifacts");
    mkdirSync(artifactDir);
    const artifacts = new FileContractArtifactStore(artifactDir);
    const service = new KanbanService(new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")), undefined, () => "acceptance");
    try {
      const { chain, d, planBody, planRef, policyRef, policyBody } = await v2Chain(service, dir, new MemoryExecutionArtifacts(), true, false);
      service.setContractArtifactStore(artifacts);
      const codeState = await persistDRun(service, dir, d.id, planBody, "request-stale-worktree", "run-stale-worktree", "a".repeat(64));
      const changedPolicyBody: PolicyBody = {
        ...policyBody, targets: [{ ...policyBody.targets[0]!, text: "Changed target needs user confirmation" }],
      };
      const changedPolicyRef = { ...policyRef, revision: policyRef.revision + 1, digest: canonicalDigest(changedPolicyBody) };
      const proposal = { version: 1 as const, policyBody: changedPolicyBody, planBody: { ...planBody, policyRef: changedPolicyRef } };
      const candidateId = "rev-stale-worktree";
      const artifact = await artifacts.putJson({ failureEvidence: "target changed", candidate: proposal, impact: "target changed", reason: "target changed" });
      const candidate: RevisionCandidateRecord = {
        id: candidateId, ref: { id: candidateId, revision: 1, digest: canonicalDigest(proposal) },
        artifact, requestingTaskId: d.id, policyRef, planRef, codeDigest: codeState.inputDigest,
      };
      await service.requestRevision({ taskId: d.id, candidate, reason: "target change" }, "d");
      const before = service.snapshotSync();
      const ask = vi.fn(async () => ({ answers: [{ id: "tdd-revision-approval", selected: ["批准变更并继续原 D 卡"] }] }));
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      const ctx = { get(key: string) {
        if (key === "tools") return { register(def: { name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }) { registry.push(def); return () => {}; } };
        if (key === "kanban") return { service, contractExecutionForTool: async () => ({ verifyRevisionSnapshot: async () => false, dispose: async () => {} }) };
        if (key === "userQuestions") return { ask };
        if (key === "agents") return neverLaunchedHost().agents;
        if (key === "terminals") return neverLaunchedHost().terminals;
        if (key === "subagents") return neverLaunchedHost().subagents;
        if (key === "jobs") return neverLaunchedHost().jobs;
        return undefined;
      } };
      registerMainSessionTools(ctx as never, { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never, { contractArtifactStore: artifacts });
      const tool = registry.find(value => value.name === "kanban_approve_tdd_revision")!;
      const exec = { agent: { session: { header: { id: "owner", agentPreset: "swarm", cwd: dir } } } };
      const result = await tool.execute({ candidateId }, exec);
      expect(result).toMatchObject({ ok: false, code: "revision-code-stale", approvalPersisted: false });
      expect(ask).toHaveBeenCalledTimes(1);
      expect(service.snapshotSync().events).toEqual(before.events);
      expect(service.snapshotSync().tasks.get(d.id)?.status).toBe("blocked");
      expect(service.snapshotSync().contracts!.active.get(chain.id)).toEqual(before.contracts!.active.get(chain.id));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects approval from a different top-level session before invoking Ask Me", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-revision-wrong-owner-"));
    const artifactDir = join(dir, "contract-artifacts");
    mkdirSync(artifactDir);
    const artifacts = new FileContractArtifactStore(artifactDir);
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")), undefined, () => "acceptance",
    );
    try {
      const acceptanceArtifacts = new MemoryExecutionArtifacts();
      const { chain, d, planBody, planRef, policyRef, policyBody } = await v2Chain(service, dir, acceptanceArtifacts, true);
      service.setContractArtifactStore(artifacts);
      const codeState = await persistDRun(service, dir, d.id, planBody, "request-wrong-owner", "run-wrong-owner", "a".repeat(64));
      const changedPolicyBody: PolicyBody = {
        ...policyBody,
        targets: [{ ...policyBody.targets[0]!, text: "Changed target requires the real chain owner" }],
      };
      const changedPolicyRef = { ...policyRef, revision: policyRef.revision + 1, digest: canonicalDigest(changedPolicyBody) };
      const proposal = { version: 1 as const, policyBody: changedPolicyBody, planBody: { ...planBody, policyRef: changedPolicyRef } };
      const candidateId = "rev-wrong-owner";
      const artifact = await artifacts.putJson({ failureEvidence: "requirement changed", candidate: proposal, impact: "target changed", reason: "user decision needed" });
      const candidate: RevisionCandidateRecord = {
        id: candidateId, ref: { id: candidateId, revision: 1, digest: canonicalDigest(proposal) },
        artifact, requestingTaskId: d.id, policyRef, planRef, codeDigest: codeState.inputDigest,
      };
      await service.requestRevision({ taskId: d.id, candidate, reason: "target change" }, "d");
      const before = service.snapshotSync();
      const ask = vi.fn(async () => ({ answers: [{ id: "tdd-revision-approval", selected: ["批准变更并继续原 D 卡"] }] }));
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      const ctx = { get(key: string) {
        if (key === "tools") return { register(def: { name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }) { registry.push(def); return () => {}; } };
        if (key === "kanban") return { service };
        if (key === "userQuestions") return { ask };
        return undefined;
      } };
      registerMainSessionTools(ctx as never, { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never, { contractArtifactStore: artifacts });
      const tool = registry.find(value => value.name === "kanban_approve_tdd_revision")!;
      const exec = { agent: { session: { header: { id: "other-top-level-session", agentPreset: "swarm", cwd: dir } } } };
      const result = await tool.execute({ candidateId }, exec);
      expect(result).toMatchObject({ ok: false, code: "permission-denied" });
      expect(ask).not.toHaveBeenCalled();
      expect(service.snapshotSync().events).toEqual(before.events);
      expect(service.snapshotSync().chains.get(chain.id)?.ownerSessionId).toBe("owner");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires request-bound persisted code before activation can be recorded (T08 rebind)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-revision-rebind-"));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")),
      undefined, () => "acceptance",
    );
    try {
      const { chain, d, artifacts, policyRef, planRef, planBody } = await v2Chain(service, dir, undefined, false, false);
      const requestCode = await persistDRun(service, dir, d.id, planBody, "request-rebind", "run-rebind-old-code", "a".repeat(64));
      const artifact = await artifacts.putJson({ candidate: "rebind" });
      const candidate: RevisionCandidateRecord = {
        id: "rev-rebind",
        ref: { id: "rev-rebind", revision: 1, digest: canonicalDigest("rebind") },
        artifact,
        requestingTaskId: d.id,
        policyRef,
        planRef,
        codeDigest: requestCode.inputDigest,
      };
      await service.requestRevision({ taskId: d.id, candidate, reason: "method-failure" }, "d");
      expect(service.snapshotSync().tasks.get(d.id)?.status).toBe("blocked");

      const newBody: PlanBody = {
        ...planBody,
        items: [{ ...planBody.items[0]!, argv: ["test", "--", "item-a.test.ts", "--narrow"] }],
      };
      const newPlan = {
        ref: { id: planRef.id, revision: planRef.revision + 1, digest: canonicalDigest(newBody) },
        body: newBody,
        previous: planRef,
        sourceRefs: ["analysis-a"],
      };
      const approval = {
        id: "approval-rebind",
        requestId: "approval-request-rebind",
        candidateDigest: candidate.ref.digest,
        context: {
          kind: "amendment" as const,
          chainId: chain.id, taskId: d.id, policyRef, planRef,
          codeDigest: candidate.codeDigest,
        },
        decision: "approved" as const,
        source: "userQuestions" as const,
        answeredAt: 10,
      };
      const runtimeDispositionControl = await prepareRevisionControl(service, candidate.id, approval);
      await service.approveRevision({
        candidateId: candidate.id, approval,
        policy: { ref: policyRef, body: JSON.parse(JSON.stringify(planBody)) as never, previous: null, sourceRefs: ["approval-rebind"] } as never,
        plan: newPlan,
        runtimeDispositionControl,
      });
      // §4.10: the rebind is part of the approval batch, so the task is
      // claimable again right after the approval.
      const state = service.snapshotSync();
      expect(state.tasks.get(d.id)?.status).toBe("ready");
      expect(state.contracts!.recoveries.get("revision:rev-rebind")?.step).toBe("rebound");

      // Activation cannot be recorded before the task is really running.
      await expect(service.recordRevisionActivation({
        candidateId: candidate.id, outcome: "activated",
      }, "human")).rejects.toThrow(/really running/);

      await service.claimTask(d.id, "system");
      await persistDRun(service, dir, d.id, newBody, "request-rebind-new-code", "run-rebind-new-code", "b".repeat(64));
      await expect(service.recordRevisionActivation({
        candidateId: candidate.id, outcome: "activated",
      }, "human")).rejects.toThrow(/request-bound current code digest/);
      // A claim without one matching persisted D run cannot certify this request's code.
      expect(service.snapshotSync().contracts!.recoveries.get("revision:rev-rebind")?.step).toBe("rebound");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([true, false])("bounds absent-D-Agent revision quiescence by settled failure (%s)", async settledFailure => {
    const dir = mkdtempSync(join(tmpdir(), "v2-revision-absent-agent-"));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")), undefined, () => "acceptance",
    );
    try {
      const { chain, d, artifacts, policyRef, planRef, planBody } = await v2Chain(service, dir, undefined, false, false);
      const codeState = await persistDRun(service, dir, d.id, planBody, "request-absent-agent", "run-absent-agent", "a".repeat(64));
      const target = { kind: "task" as const, chainId: chain.id, taskId: d.id };
      const round = await service.openRuntimeRound(target);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      if (settledFailure) {
        await service.settleRuntimeAttempt(identity, "failure", [], {
          code: "runtime-unavailable", category: "environment-unavailable", detail: "the D Agent exited",
        });
      }
      const candidateId = settledFailure ? "rev-absent-settled" : "rev-absent-unsettled";
      const candidate: RevisionCandidateRecord = {
        id: candidateId,
        ref: { id: candidateId, revision: 1, digest: canonicalDigest(candidateId) },
        artifact: await artifacts.putJson({ candidate: candidateId }),
        requestingTaskId: d.id, policyRef, planRef, codeDigest: codeState.inputDigest,
      };
      await service.requestRevision({ taskId: d.id, candidate, reason: "target change" }, "d");
      const approval = {
        id: "approval-" + candidateId, requestId: "revision:" + candidateId,
        candidateDigest: candidate.ref.digest,
        context: { kind: "amendment" as const, chainId: chain.id, taskId: d.id, policyRef, planRef, codeDigest: candidate.codeDigest },
        decision: "approved" as const, source: "userQuestions" as const, answeredAt: 10,
      };
      const host: RuntimeQuiescenceHost = {
        agents: { get: () => undefined, list: () => [], isOwnedBy: () => false },
        terminals: { list: () => [], kill: async () => true, hasOwnerActivity: () => false },
        jobs: {
          list: () => [], kill: () => "already-finished",
          wait: async (id, _timeout, owner) => ({ id, owner, status: "completed" }),
        },
        subagents: { listDescendants: async () => [] },
      };

      const prepared = await runtimeControlFor(service).prepareRevisionApproval(candidateId, approval, host);

      if (settledFailure) {
        expect(prepared).toMatchObject({
          ok: true,
          control: { quiescence: { kind: "host-agent", evidence: { agentPresence: "absent" } } },
        });
      } else {
        expect(prepared).toMatchObject({
          ok: false, code: "activity-unknown",
          detail: expect.stringContaining("terminal owner cannot be verified without its Agent"),
        });
        const getErrorHost: RuntimeQuiescenceHost = {
          ...host,
          agents: {
            get: () => { throw new Error("Agent inventory failed"); },
            list: () => [], isOwnedBy: () => false,
          },
        };
        expect(await runtimeControlFor(service).prepareRevisionApproval(candidateId, approval, getErrorHost))
          .toMatchObject({ ok: false, code: "activity-unknown", detail: "Agent inventory failed" });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects an Ask Me approval when the latest recorded code changed after the request", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-revision-stale-current-run-"));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")), undefined, () => "acceptance",
    );
    try {
      const { d, artifacts, policyRef, planRef, planBody } = await v2Chain(service, dir);
      const codeState = await persistDRun(service, dir, d.id, planBody, "request-stale-before", "run-stale-before", "a".repeat(64));
      const candidate: RevisionCandidateRecord = {
        id: "rev-stale-current-run",
        ref: { id: "rev-stale-current-run", revision: 1, digest: canonicalDigest("candidate") },
        artifact: await artifacts.putJson({ candidate: "candidate" }),
        requestingTaskId: d.id, policyRef, planRef, codeDigest: codeState.inputDigest,
      };
      await service.requestRevision({ taskId: d.id, candidate, reason: "target change" }, "d");
      const before = service.snapshotSync();
      const approval = {
        id: "approval-stale-current-run", requestId: "revision:rev-stale-current-run",
        candidateDigest: candidate.ref.digest,
        context: { kind: "amendment" as const, chainId: d.chainId, taskId: d.id, policyRef, planRef, codeDigest: candidate.codeDigest },
        decision: "approved" as const, source: "userQuestions" as const, answeredAt: 10,
      };
      await persistDRun(service, dir, d.id, planBody, "request-stale-after", "run-stale-after", "b".repeat(64));
      const prepared = await runtimeControlFor(service).prepareRevisionApproval(candidate.id, approval, neverLaunchedHost());
      expect(prepared).toMatchObject({ ok: false, code: "stale-block" });
      const after = service.snapshotSync();
      expect(after.tasks.get(d.id)?.status).toBe("blocked");
      expect(after.contracts!.active.get(d.chainId)).toEqual(before.contracts!.active.get(d.chainId));
      expect(after.contracts!.consumedApprovals.has(approval.id)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a rebind or activation record that does not come from the trust anchor", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-revision-perm-"));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")),
      undefined, () => "acceptance",
    );
    try {
      const { chain, d, artifacts, policyRef, planRef, planBody } = await v2Chain(service, dir, undefined, false, false);
      const codeState = await persistDRun(service, dir, d.id, planBody, "request-perm", "run-perm", "a".repeat(64));
      const artifact = await artifacts.putJson({ candidate: "perm" });
      const candidate: RevisionCandidateRecord = {
        id: "rev-perm",
        ref: { id: "rev-perm", revision: 1, digest: canonicalDigest("perm") },
        artifact,
        requestingTaskId: d.id,
        policyRef,
        planRef,
        codeDigest: codeState.inputDigest,
      };
      await service.requestRevision({ taskId: d.id, candidate, reason: "method-failure" }, "d");
      const newBody: PlanBody = {
        ...planBody,
        items: [{ ...planBody.items[0]!, argv: ["test", "--", "item-a.test.ts", "--narrow"] }],
      };
      const newPlan = {
        ref: { id: planRef.id, revision: planRef.revision + 1, digest: canonicalDigest(newBody) },
        body: newBody,
        previous: planRef,
        sourceRefs: ["analysis-a"],
      };
      const approval = {
        id: "approval-perm", requestId: "approval-request-perm",
        candidateDigest: candidate.ref.digest,
        context: {
          kind: "amendment" as const, chainId: chain.id, taskId: d.id,
          policyRef, planRef, codeDigest: candidate.codeDigest,
        },
        decision: "approved" as const, source: "userQuestions" as const, answeredAt: 10,
      };
      const runtimeDispositionControl = await prepareRevisionControl(service, candidate.id, approval);
      await service.approveRevision({
        candidateId: candidate.id,
        approval,
        policy: { ref: policyRef, body: JSON.parse(JSON.stringify(planBody)) as never, previous: null, sourceRefs: ["approval-perm"] } as never,
        plan: newPlan,
        runtimeDispositionControl,
      });

      // F1 (fixed): the rebind now happens inside the approval batch, which
      // only the human approval path reaches. A role cannot lift its own
      // block: the only way out is an approved amendment.
      expect(service.snapshotSync().tasks.get(d.id)?.status).toBe("ready");
      // The system applies only the exact Ask Me approval and stopped-host proof.
      const unblock = service.snapshotSync().events.find(e =>
        e.kind === "task/unblocked" && e.taskId === d.id);
      expect(unblock?.author).toBe("system");
      expect(unblock?.payload["runtimeDisposition"]).toMatchObject({
        revisionApproval: { candidateId: candidate.id, approvalId: approval.id },
        quiescence: { kind: "never-launched" },
      });

      // F2: the activation record is a host-side fact, not a role decision.
      await expect(service.recordRevisionActivation({
        candidateId: candidate.id, outcome: "activated",
      }, "d")).rejects.toThrow(/host or the human trust anchor/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the failure reason when the activation fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-revision-activation-failed-"));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")),
      undefined, () => "acceptance",
    );
    try {
      const { chain, d, artifacts, policyRef, planRef, planBody } = await v2Chain(service, dir, undefined, false, false);
      const codeState = await persistDRun(service, dir, d.id, planBody, "request-activation-failure", "run-activation-failure", "a".repeat(64));
      const artifact = await artifacts.putJson({ candidate: "failed" });
      const candidate: RevisionCandidateRecord = {
        id: "rev-failed",
        ref: { id: "rev-failed", revision: 1, digest: canonicalDigest("failed") },
        artifact,
        requestingTaskId: d.id,
        policyRef,
        planRef,
        codeDigest: codeState.inputDigest,
      };
      await service.requestRevision({ taskId: d.id, candidate, reason: "method-failure" }, "d");
      const newBody: PlanBody = {
        ...planBody,
        items: [{ ...planBody.items[0]!, argv: ["test", "--", "item-a.test.ts", "--narrow"] }],
      };
      const newPlan = {
        ref: { id: planRef.id, revision: planRef.revision + 1, digest: canonicalDigest(newBody) },
        body: newBody,
        previous: planRef,
        sourceRefs: ["analysis-a"],
      };
      const approval = {
        id: "approval-failed", requestId: "approval-request-failed",
        candidateDigest: candidate.ref.digest,
        context: {
          kind: "amendment" as const, chainId: chain.id, taskId: d.id,
          policyRef, planRef, codeDigest: candidate.codeDigest,
        },
        decision: "approved" as const, source: "userQuestions" as const, answeredAt: 10,
      };
      const runtimeDispositionControl = await prepareRevisionControl(service, candidate.id, approval);
      await service.approveRevision({
        candidateId: candidate.id,
        approval,
        policy: { ref: policyRef, body: JSON.parse(JSON.stringify(planBody)) as never, previous: null, sourceRefs: ["approval-failed"] } as never,
        plan: newPlan,
        runtimeDispositionControl,
      });
      await service.recordRevisionActivation({
        candidateId: candidate.id, outcome: "activation-failed", errorRef: "host-refused-1",
      }, "system");
      const checkpoint = service.snapshotSync().contracts!.recoveries.get("revision:rev-failed");
      // The failure is recorded, not silently dropped.
      expect(checkpoint?.step).toBe("activation-failed");
      expect(checkpoint?.errorRef).toBe("host-refused-1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed when the candidate names a different contract than the active one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-revision-stale-"));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")),
      undefined, () => "acceptance",
    );
    try {
      const { d, artifacts, planRef, policyRef } = await v2Chain(service, dir);
      const artifact = await artifacts.putJson({ candidate: "stale" });
      const stale = {
        id: "rev-stale",
        ref: { id: "rev-stale", revision: 1, digest: canonicalDigest("stale") },
        artifact,
        requestingTaskId: d.id,
        // A plan ref that is not the active one.
        policyRef: { id: "policy-a", revision: 1, digest: canonicalDigest(policyRef) },
        planRef: { ...planRef, digest: "f".repeat(64) },
        codeDigest: "a".repeat(64),
      };
      await expect(service.requestRevision({
        taskId: d.id, candidate: stale as never,
        reason: "method-failure",
      }, "d")).rejects.toThrow(/does not bind the current active contract/);
      // Nothing was persisted: a refused request must not leave a candidate behind.
      expect(service.snapshotSync().contracts!.revisionCandidates.size).toBe(0);
      expect(service.snapshotSync().tasks.get(d.id)?.status).toBe("running");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed when the candidate has no complete immutable artifact reference", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-revision-noartifact-"));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")),
      undefined, () => "acceptance",
    );
    try {
      const { d, policyRef, planRef } = await v2Chain(service, dir);
      const candidate = {
        id: "rev-no-artifact",
        ref: { id: "rev-no-artifact", revision: 1, digest: canonicalDigest("no-artifact") },
        artifact: { path: "objects/x.json", sha256: "a".repeat(64), mediaType: "application/json", complete: false },
        requestingTaskId: d.id,
        policyRef, planRef,
        codeDigest: "a".repeat(64),
      };
      await expect(service.requestRevision({
        taskId: d.id, candidate: candidate as never,
        reason: "method-failure",
      }, "d")).rejects.toThrow(/complete immutable artifact reference/);
      expect(service.snapshotSync().contracts!.revisionCandidates.size).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed when a different D task claims the request", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-revision-wrongtask-"));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")),
      undefined, () => "acceptance",
    );
    try {
      const { d, artifacts, policyRef, planRef } = await v2Chain(service, dir);
      const artifact = await artifacts.putJson({ candidate: "x" });
      const candidate = {
        id: "rev-wrong-task",
        ref: { id: "rev-wrong-task", revision: 1, digest: canonicalDigest("wrong-task") },
        artifact,
        requestingTaskId: "t_someone_else",
        policyRef, planRef,
        codeDigest: "a".repeat(64),
      };
      await expect(service.requestRevision({
        taskId: d.id, candidate: candidate as never,
        reason: "method-failure",
      }, "d")).rejects.toThrow(/must be requested by the bound D task/);
      expect(service.snapshotSync().contracts!.revisionCandidates.size).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
