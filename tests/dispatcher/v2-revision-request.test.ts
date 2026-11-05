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
    executionContractVersion: 2,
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
  return { chain, plan, d, planBody, planRef, policyRef, policyBody, artifacts };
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
      })).rejects.toThrow(/verified V2 blocked disposition control is unavailable/);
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
      const { chain, d, artifacts, policyRef, planRef, planBody, policyBody } = await v2Chain(service, dir);
      const artifact = await artifacts.putJson({ candidate: "narrower method" });
      const candidate: RevisionCandidateRecord = {
        id: "rev-approved",
        ref: { id: "rev-approved", revision: 1, digest: canonicalDigest("approved-candidate") },
        artifact,
        requestingTaskId: d.id,
        policyRef,
        planRef,
        codeDigest: "a".repeat(64),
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

      await service.approveRevision({
        candidateId: candidate.id,
        approval,
        // §4.10: an unchanged strategy reuses the original policy ref.
        policy: { ref: policyRef, body: policyBody, previous: null, sourceRefs: ["approval-a"] } as never,
        plan: newPlan,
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
      const { chain, d, artifacts, policyRef, planRef, planBody } = await v2Chain(service, dir);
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
      const approvalPorts = createContractRecoveryPorts({
        kanban: service, chainId: chain.id, taskId: d.id, role: "d",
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

  it("asks the top-level user about the exact persisted candidate and reuses its receipt after service restart", async () => {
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
          if (key === "kanban") return { service };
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

      let approve = false;
      const ask = vi.fn(async (request: { questions: Array<{ id: string; detail?: string }> }) => ({
        answers: [{ id: request.questions[0]!.id, selected: [approve ? "批准该方法修订" : "拒绝并保持阻塞"] }],
      }));
      const tool = buildTool({ ask })!;
      const exec = { agent: { session: { header: { id: "main-session", agentPreset: "swarm", cwd: dir } } } };
      const dExec = { agent: { session: { header: { id: d.sessionId, agentPreset: "kanban-d", cwd: dir } } } };
      await expect(tool.execute({ candidateId })).rejects.toThrow(/resolved top-level session/);
      await expect(tool.execute({ candidateId }, dExec)).rejects.toThrow(/main-session only/);
      expect(ask).not.toHaveBeenCalled();
      const declined = await tool.execute({ candidateId }, exec) as Record<string, unknown>;
      expect(declined).toMatchObject({ ok: false, code: "declined" });
      expect(service.snapshotSync().tasks.get(d.id)?.status).toBe("blocked");
      expect([...service.snapshotSync().contracts!.approvals.values()]
        .filter(value => value.candidateDigest === candidate.ref.digest)).toHaveLength(0);

      approve = true;
      const approved = await tool.execute({ candidateId }, exec) as Record<string, unknown>;

      expect(ask).toHaveBeenCalledTimes(2);
      const detail = ask.mock.calls[0]![0].questions[0]!.detail!;
      expect(detail).toContain(candidate.ref.digest);
      expect(detail).toContain("--narrow");
      expect(detail).toContain("the persisted run failed with exit code 1");
      expect(approved).toMatchObject({ ok: true, candidateId, taskId: d.id, approvalPersisted: true, activation: "pending" });
      const firstState = service.snapshotSync();
      const storedReceipt = [...firstState.contracts!.approvals.values()].find(value => value.candidateDigest === candidate.ref.digest)!;
      expect(firstState.contracts!.consumedApprovals.get(storedReceipt.id)).toBe(canonicalDigest(storedReceipt));
      expect(firstState.contracts!.recoveries.get(`revision:${candidateId}`)?.step).toBe("ready");
      expect(firstState.tasks.get(d.id)?.status).toBe("ready");

      // Reopen the same persisted event and artifact stores to model service restart.
      service = new KanbanService(
        new FileEventStore(dir), undefined,
        new FileEventStore<never>(join(dir, "planning")),
        undefined, () => "acceptance",
      );
      service.setContractArtifactStore(artifacts);
      const forbiddenAsk = vi.fn(async () => { throw new Error("a persisted approval must not ask again"); });
      const restartedTool = buildTool({ ask: forbiddenAsk })!;
      const resumed = await restartedTool.execute({ candidateId }, exec) as Record<string, unknown>;
      expect(resumed).toMatchObject({ ok: true, approvalPersisted: true, activation: "pending" });
      expect(forbiddenAsk).not.toHaveBeenCalled();
      const restartedState = service.snapshotSync();
      expect(restartedState.events.filter(event => event.kind === "contract/revision-approved")).toHaveLength(1);
      expect(restartedState.contracts!.recoveries.get(`revision:${candidateId}`)?.step).toBe("ready");
      expect(restartedState.tasks.get(d.id)?.status).toBe("ready");

      const idle: { release?: () => void } = {};
      const agent = {
        id: `kbn-${d.id}`,
        session: {
          header: { id: `kbn-${d.id}` },
          get seq() { return 0; },
          snapshotEvents() { return []; },
        },
        followup: vi.fn(),
        whenIdle: vi.fn(() => new Promise<void>(resolve => { idle.release = resolve; })),
      };
      const agents = {
        create: vi.fn(async () => ({ agent })),
        resume: vi.fn(async () => ({ agent })),
      };
      const runner = new AgentRunner(
        { get(key: string) { return key === "agents" ? agents : undefined; } } as never,
        service,
        { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never,
        {} as never,
      );
      const run = runner.runTask(d.id);
      for (let turn = 0; turn < 100
        && service.snapshotSync().contracts!.recoveries.get(`revision:${candidateId}`)?.step !== "activated"; turn += 1) {
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      expect(service.snapshotSync().contracts!.recoveries.get(`revision:${candidateId}`)?.step).toBe("activated");
      const activationEvents = service.snapshotSync().events;
      const readySeq = activationEvents.findLast(event => event.taskId === d.id
        && event.kind === "contract/recovery-checkpoint"
        && (event.payload as { checkpoint?: { step?: string } }).checkpoint?.step === "ready")!.seq;
      const activatedEvents = activationEvents.filter(event => event.taskId === d.id && event.seq > readySeq
        && (event.kind === "task/claimed" || (event.kind === "contract/recovery-checkpoint"
          && (event.payload as { checkpoint?: { step?: string } }).checkpoint?.step === "activated")));
      expect(activatedEvents.map(event => event.kind === "task/claimed" ? "task/claimed" : "activated"))
        .toEqual(["task/claimed", "activated"]);
      idle.release?.();
      await run;
      expect(service.snapshotSync().tasks.get(d.id)?.status).toBe("blocked");
      const execAfterRun = { agent: { session: { header: { id: "main-session-after-run", agentPreset: "swarm", cwd: dir } } } };
      const confirmedAfterTaskEnd = await restartedTool.execute({ candidateId }, execAfterRun) as Record<string, unknown>;
      expect(confirmedAfterTaskEnd).toMatchObject({ ok: true, approvalPersisted: true, activation: "activated" });
      expect(forbiddenAsk).not.toHaveBeenCalled();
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
      const { chain, d, artifacts, policyRef, planRef, planBody } = await v2Chain(service, dir);
      const artifact = await artifacts.putJson({ candidate: "rebind" });
      const candidate: RevisionCandidateRecord = {
        id: "rev-rebind",
        ref: { id: "rev-rebind", revision: 1, digest: canonicalDigest("rebind") },
        artifact,
        requestingTaskId: d.id,
        policyRef,
        planRef,
        codeDigest: "a".repeat(64),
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
      await service.approveRevision({
        candidateId: candidate.id, approval,
        policy: { ref: policyRef, body: JSON.parse(JSON.stringify(planBody)) as never, previous: null, sourceRefs: ["approval-rebind"] } as never,
        plan: newPlan,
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
      await expect(service.recordRevisionActivation({
        candidateId: candidate.id, outcome: "activated",
      }, "human")).rejects.toThrow(/request-bound current code digest/);
      // A claim without one matching persisted D run cannot certify this request's code.
      expect(service.snapshotSync().contracts!.recoveries.get("revision:rev-rebind")?.step).toBe("rebound");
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
      const { chain, d, artifacts, policyRef, planRef, planBody } = await v2Chain(service, dir);
      const artifact = await artifacts.putJson({ candidate: "perm" });
      const candidate: RevisionCandidateRecord = {
        id: "rev-perm",
        ref: { id: "rev-perm", revision: 1, digest: canonicalDigest("perm") },
        artifact,
        requestingTaskId: d.id,
        policyRef,
        planRef,
        codeDigest: "a".repeat(64),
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
      await service.approveRevision({
        candidateId: candidate.id,
        approval: {
          id: "approval-perm", requestId: "approval-request-perm",
          candidateDigest: candidate.ref.digest,
          context: {
            kind: "amendment" as const, chainId: chain.id, taskId: d.id,
            policyRef, planRef, codeDigest: candidate.codeDigest,
          },
          decision: "approved" as const, source: "userQuestions" as const, answeredAt: 10,
        },
        policy: { ref: policyRef, body: JSON.parse(JSON.stringify(planBody)) as never, previous: null, sourceRefs: ["approval-perm"] } as never,
        plan: newPlan,
      });

      // F1 (fixed): the rebind now happens inside the approval batch, which
      // only the human approval path reaches. A role cannot lift its own
      // block: the only way out is an approved amendment.
      expect(service.snapshotSync().tasks.get(d.id)?.status).toBe("ready");
      // The unblock is attributed to the human approval, not to the D role.
      const unblock = service.snapshotSync().events.find(e =>
        e.kind === "task/unblocked" && e.taskId === d.id);
      expect(unblock?.author).toBe("human");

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
      const { chain, d, artifacts, policyRef, planRef, planBody } = await v2Chain(service, dir);
      const artifact = await artifacts.putJson({ candidate: "failed" });
      const candidate: RevisionCandidateRecord = {
        id: "rev-failed",
        ref: { id: "rev-failed", revision: 1, digest: canonicalDigest("failed") },
        artifact,
        requestingTaskId: d.id,
        policyRef,
        planRef,
        codeDigest: "a".repeat(64),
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
      await service.approveRevision({
        candidateId: candidate.id,
        approval: {
          id: "approval-failed", requestId: "approval-request-failed",
          candidateDigest: candidate.ref.digest,
          context: {
            kind: "amendment" as const, chainId: chain.id, taskId: d.id,
            policyRef, planRef, codeDigest: candidate.codeDigest,
          },
          decision: "approved" as const, source: "userQuestions" as const, answeredAt: 10,
        },
        policy: { ref: policyRef, body: JSON.parse(JSON.stringify(planBody)) as never, previous: null, sourceRefs: ["approval-failed"] } as never,
        plan: newPlan,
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
