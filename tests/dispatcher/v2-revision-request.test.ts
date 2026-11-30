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
import { createTaskSetup } from "../../src/dispatcher/runner-setup.js";
import { runtimeAttemptKey, type RuntimeIdentity } from "../../src/domain/runtime-execution.js";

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
  baselineSha: string | null = null,
) {
  service.setContractArtifactStore(artifacts);
  const policyBody: PolicyBody = {
    repo: { repoDir: dir, commonGitDir: null, baselineSha, targetBranch: "feature/contracts" },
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

function neverLaunchedHost(): RuntimeQuiescenceHost {
  return {
    agents: { get: () => undefined, list: () => [], isOwnedBy: () => false },
    terminals: { list: () => [], kill: async () => true, hasOwnerActivity: () => false },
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
  const state = service.snapshotSync();
  const task = state.tasks.get(taskId)!;
  const active = state.contracts!.active.get(task.chainId)!;
  const activePolicy = state.contracts!.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`)!;
  const stdoutRef = {
    path: `runs/${runId}/stdout.log`,
    sha256: canonicalDigest({ runId, inputDigest }),
    mediaType: "text/plain", complete: true,
  };
  const codeState = {
    repo: activePolicy.body.repo,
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

async function revisionPreStepRuntime(service: KanbanService, dir: string, identity: RuntimeIdentity) {
  if (identity.target.kind !== "task") throw new Error("revision pre-step requires a task target");
  const task = service.snapshotSync().tasks.get(identity.target.taskId);
  if (!task) throw new Error("revision pre-step task is unavailable");
  const tools = new Map<string, unknown>();
  const toolRegistry = {
    register(definition: { name?: string }) {
      if (definition.name) tools.set(definition.name, definition);
      return () => tools.delete(definition.name ?? "");
    },
    get(name: string) {
      return tools.get(name);
    },
    schemas() {
      return [...tools.keys()].map(name => ({ name }));
    },
    guard() {
      return () => {};
    },
    restrict() {
      return () => {};
    },
  };
  const handlers = new Map<string, unknown>();
  const agentCtx = {
    tools: toolRegistry,
    get(name: string) {
      if (name === "tools") return toolRegistry;
      if (name === "agentPresets") return { mount: async () => undefined };
      return undefined;
    },
    on(name: string, handler: unknown) {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    effect(register: () => () => void) {
      return register();
    },
  };
  const setup = createTaskSetup({
    ctx: { get: () => undefined } as never,
    kanban: service,
    wiki: {} as never,
    configProvider: {
      getEffective: () => ({ roles: { models: {} }, mode: "remote", wikiVault: {} }),
      mode: "remote",
    } as never,
  }, {
    task,
    taskId: task.id,
    isDExecute: true,
    dRepo: dir,
    sessionCwd: dir,
    runtimeIdentity: identity,
    getRuntimeActivationContext: () => ({
      roleContextDigest: "a".repeat(64),
      taskFactsDigest: "b".repeat(64),
      contractRefs: [],
    }),
  });
  const agent = {
    id: identity.sessionId,
    status: "idle" as "idle" | "running",
    session: { header: { id: identity.sessionId }, seq: 20, append() {} },
    cancel() {
      this.status = "idle";
    },
    whenIdle: async () => undefined,
  };
  await setup(agentCtx as never, agent as never);
  const preStep = handlers.get("agent/pre-step");
  expect(preStep).toBeTypeOf("function");
  return {
    agent,
    preStep: preStep as (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>,
  };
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
        await expect(service.amendSpecCardTddPlan(card.id, card.tddPlanRevision ?? 0, plan, "confirmed", "human", { approval }))
          .rejects.toThrow(/legacy SpecCard TDD amendment is unavailable for V2 chains/i);
        const afterDirectAmendment = service.snapshotSync();
        expect(afterDirectAmendment.events).toEqual(before.events);
        expect(afterDirectAmendment.specCards.get(card.id)).toEqual(card);
        expect(afterDirectAmendment.tasks.get(d.id)?.status).toBe("blocked");
        const replayedAfterDirectAmendment = new KanbanService(new FileEventStore(dir)).snapshotSync();
        expect(replayedAfterDirectAmendment.events).toEqual(before.events);
        expect(replayedAfterDirectAmendment.specCards.get(card.id)).toEqual(card);
        expect(replayedAfterDirectAmendment.tasks.get(d.id)?.status).toBe("blocked");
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
      const { chain, d, artifacts, policyRef, planRef, planBody, policyBody } = await v2Chain(service, dir);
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

  it("drives the recovery service from production ports and activates only after Host pre-step (T08 D-3)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-recovery-ports-"));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")),
      undefined, () => "acceptance",
    );
    try {
      const baseSha = "c".repeat(40);
      const { chain, d, artifacts, policyRef, planRef, planBody } = await v2Chain(service, dir, undefined, false, true, baseSha);
      // The current code digest comes from a persisted run for this D task.
      const stdoutRef = {
        path: "runs/ports/stdout.log", sha256: "d".repeat(64),
        mediaType: "text/plain", complete: true,
      };
      const codeState = {
        repo: { repoDir: dir, commonGitDir: null, baselineSha: baseSha, targetBranch: "feature/contracts" },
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
          const target = { kind: "task" as const, chainId: request.chainId, taskId: request.taskId };
          const round = await service.openRuntimeRound(target);
          const identity = await service.reserveRuntimeAttempt(target, round.id);
          await service.bindRuntimeDeliveryAnchor(identity, {
            repoDir: dir,
            commonGitDir: join(dir, ".git"),
            worktreeDir: dir,
            branch: "feature/contracts",
            baseSha,
            sourceTaskId: d.reworkOfTaskId ?? null,
            initialStatusSha256: "f".repeat(64),
            initialFiles: [],
          });
          const runtime = await revisionPreStepRuntime(service, dir, identity);

          // Session setup creates the Agent but must not certify activation.
          expect(service.snapshotSync().tasks.get(d.id)?.status).toBe("ready");
          expect(service.snapshotSync().contracts!.recoveries.get(`revision:${candidate.id}`)?.step).toBe("ready");
          const signal = new AbortController().signal;
          const payload = { agent: runtime.agent, turn: 1, step: 1, signal, messages: [] };
          expect(await runtime.preStep(payload, async () => ({ kind: "reject" }))).toEqual({ kind: "reject" });
          expect(service.snapshotSync().contracts!.recoveries.get(`revision:${candidate.id}`)?.step).toBe("ready");
          const cancelled = new AbortController();
          cancelled.abort();
          await expect(runtime.preStep({ ...payload, signal: cancelled.signal }, async () => ({ kind: "enter", messages: [] })))
            .rejects.toThrow(/activation cancelled/);
          expect(service.snapshotSync().contracts!.recoveries.get(`revision:${candidate.id}`)?.step).toBe("ready");

          const entered = await Promise.all([
            runtime.preStep(payload, async () => ({ kind: "enter", messages: [] })),
            runtime.preStep({ ...payload, step: 2 }, async () => ({ kind: "enter", messages: [] })),
          ]);
          expect(entered).toEqual([
            expect.objectContaining({ kind: "enter" }),
            expect.objectContaining({ kind: "enter" }),
          ]);
          const activated = service.snapshotSync();
          expect(activated.tasks.get(d.id)?.status).toBe("running");
          expect(activated.runtime.attempts.get(runtimeAttemptKey(identity))?.status).toBe("active");
          expect(activated.events.filter(event => event.kind === "runtime/attempt-started")).toHaveLength(1);
          expect(activated.contracts!.recoveries.get(`revision:${candidate.id}`)?.step).toBe("activated");
          const activationEvents = activated.events.filter(event => event.kind === "contract/recovery-checkpoint"
            && (event.payload as { checkpoint?: { requestId?: string; step?: string } }).checkpoint?.requestId === `revision:${candidate.id}`
            && (event.payload as { checkpoint?: { step?: string } }).checkpoint?.step === "activated");
          expect(activationEvents).toHaveLength(1);

          expect(service.snapshotSync().events.filter(event => event.kind === "contract/recovery-checkpoint"
            && (event.payload as { checkpoint?: { requestId?: string; step?: string } }).checkpoint?.requestId === `revision:${candidate.id}`
            && (event.payload as { checkpoint?: { step?: string } }).checkpoint?.step === "activated")).toHaveLength(1);
          return { claimed: true };
        },
      });
      const approvalRecovery = createContractRecovery(approvalPorts);
      const approvalResult = await approvalRecovery.approveAndResume(candidate.id, approval);
      if (!approvalResult.ok) {
        throw new Error(`revision activation failed: ${approvalResult.code} ${approvalResult.nextAction}`);
      }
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

  it("keeps a ready checkpoint recoverable after activation failure and a late settled pre-step", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-revision-late-pre-step-"));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")),
      undefined, () => "acceptance",
    );
    try {
      const baseSha = "c".repeat(40);
      const { chain, d, artifacts, policyRef, planRef, planBody } = await v2Chain(service, dir, undefined, false, true, baseSha);
      const codeState = await persistDRun(service, dir, d.id, planBody, "request-late-pre-step", "run-late-pre-step", "a".repeat(64));
      const newBody: PlanBody = {
        ...planBody,
        items: [{ ...planBody.items[0]!, argv: ["test", "--", "item-a.test.ts", "--late"] }],
      };
      const revisionProposal = { version: 1 as const, planBody: newBody };
      const candidate: RevisionCandidateRecord = {
        id: "rev-late-pre-step",
        ref: { id: "rev-late-pre-step", revision: 1, digest: canonicalDigest(revisionProposal) },
        artifact: await artifacts.putJson({
          failureEvidence: "the approved method cannot be used after the late Host turn",
          candidate: revisionProposal,
          impact: "one verification command changes",
          reason: "preserve the exact Host activation boundary",
        }),
        requestingTaskId: d.id,
        policyRef,
        planRef,
        codeDigest: codeState.inputDigest,
      };
      await service.requestRevision({ taskId: d.id, candidate, reason: "method-failure" }, "d");
      const approval = {
        id: "approval-late-pre-step", requestId: "approval-request-late-pre-step",
        candidateDigest: candidate.ref.digest,
        context: {
          kind: "amendment" as const, chainId: chain.id, taskId: d.id,
          policyRef, planRef, codeDigest: candidate.codeDigest,
        },
        decision: "approved" as const, source: "userQuestions" as const, answeredAt: 10,
      };
      const runtimeDispositionControl = await prepareRevisionControl(service, candidate.id, approval);
      const ports = createContractRecoveryPorts({
        kanban: service,
        chainId: chain.id,
        taskId: d.id,
        role: "d",
        runtimeDispositionControl,
      });
      const pending = await createContractRecovery(ports).approveAndResume(candidate.id, approval);
      expect(pending).toMatchObject({ ok: false, code: "activation-pending" });
      expect(service.snapshotSync().tasks.get(d.id)?.status).toBe("ready");
      expect(service.snapshotSync().contracts!.recoveries.get(`revision:${candidate.id}`)?.step).toBe("ready");

      const target = { kind: "task" as const, chainId: chain.id, taskId: d.id };
      const round = await service.openRuntimeRound(target);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      await service.bindRuntimeDeliveryAnchor(identity, {
        repoDir: dir,
        commonGitDir: join(dir, ".git"),
        worktreeDir: dir,
        branch: "feature/contracts",
        baseSha,
        sourceTaskId: d.reworkOfTaskId ?? null,
        initialStatusSha256: "f".repeat(64),
        initialFiles: [],
      });
      const runtime = await revisionPreStepRuntime(service, dir, identity);
      expect(service.snapshotSync().tasks.get(d.id)?.status).toBe("ready");
      expect(service.snapshotSync().contracts!.recoveries.get(`revision:${candidate.id}`)?.step).toBe("ready");

      await persistDRun(
        service,
        dir,
        d.id,
        newBody,
        "request-late-pre-step-after-approval",
        "run-late-pre-step-after-approval",
        "d".repeat(64),
      );
      await expect(runtime.preStep({
        agent: runtime.agent, turn: 1, step: 1, signal: new AbortController().signal, messages: [],
      }, async () => ({ kind: "enter", messages: [] }))).rejects.toThrow(/request-bound current code digest/);
      const failedActivation = service.snapshotSync();
      expect(failedActivation.tasks.get(d.id)?.status).toBe("running");
      expect(failedActivation.runtime.attempts.get(runtimeAttemptKey(identity))?.status).toBe("active");
      expect(failedActivation.contracts!.recoveries.get(`revision:${candidate.id}`)?.step).toBe("ready");

      await service.interruptRuntime(identity, {
        id: "late-revision-pre-step",
        identity,
        target,
        code: "tool-limit",
        category: "session-protocol",
        source: "tool",
        confidence: "verified",
        detail: "revision activation must not follow a settled attempt",
        evidenceRefs: [],
      });
      expect(service.snapshotSync().runtime.attempts.get(runtimeAttemptKey(identity))?.status).toBe("settled");

      expect(await runtime.preStep({
        agent: runtime.agent, turn: 2, step: 1, signal: new AbortController().signal, messages: [],
      }, async () => ({ kind: "enter", messages: [] }))).toMatchObject({ kind: "enter" });
      const state = service.snapshotSync();
      expect(state.tasks.get(d.id)?.status).toBe("interrupted");
      expect(state.contracts!.recoveries.get(`revision:${candidate.id}`)?.step).toBe("ready");
      expect(state.events.filter(event => event.kind === "contract/recovery-checkpoint"
        && (event.payload as { checkpoint?: { requestId?: string; step?: string } }).checkpoint?.requestId === `revision:${candidate.id}`
        && (event.payload as { checkpoint?: { step?: string } }).checkpoint?.step === "activated")).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails loudly when multiple ready revision checkpoints target the same D task", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-revision-multiple-ready-"));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")),
      undefined, () => "acceptance",
    );
    try {
      const baseSha = "c".repeat(40);
      const { chain, d, artifacts, planBody } = await v2Chain(service, dir, undefined, false, true, baseSha);
      const codeState = await persistDRun(service, dir, d.id, planBody, "request-multiple-ready", "run-multiple-ready", "a".repeat(64));
      let currentPlanBody = planBody;
      const candidates: string[] = [];

      for (const label of ["one", "two"] as const) {
        const state = service.snapshotSync();
        const active = state.contracts!.active.get(chain.id)!;
        if (!active.planRef) throw new Error("multiple-ready fixture requires an active plan");
        const nextBody: PlanBody = {
          ...currentPlanBody,
          items: [{
            ...currentPlanBody.items[0]!,
            argv: ["test", "--", "item-a.test.ts", "--" + label],
          }],
        };
        const proposal = { version: 1 as const, planBody: nextBody };
        const candidate: RevisionCandidateRecord = {
          id: `rev-multiple-${label}`,
          ref: { id: `rev-multiple-${label}`, revision: 1, digest: canonicalDigest(proposal) },
          artifact: await artifacts.putJson({
            failureEvidence: `the ${label} method cannot continue`,
            candidate: proposal,
            impact: "one verification command changes",
            reason: "exercise multiple ready recovery checkpoints",
          }),
          requestingTaskId: d.id,
          policyRef: active.policyRef,
          planRef: active.planRef,
          codeDigest: codeState.inputDigest,
        };
        await service.requestRevision({ taskId: d.id, candidate, reason: "method-failure " + label }, "d");
        const approval = {
          id: `approval-multiple-${label}`, requestId: `approval-request-multiple-${label}`,
          candidateDigest: candidate.ref.digest,
          context: {
            kind: "amendment" as const,
            chainId: chain.id,
            taskId: d.id,
            policyRef: active.policyRef,
            planRef: active.planRef,
            codeDigest: candidate.codeDigest,
          },
          decision: "approved" as const,
          source: "userQuestions" as const,
          answeredAt: 10,
        };
        const runtimeDispositionControl = await prepareRevisionControl(service, candidate.id, approval);
        const ports = createContractRecoveryPorts({
          kanban: service,
          chainId: chain.id,
          taskId: d.id,
          role: "d",
          runtimeDispositionControl,
        });
        const pending = await createContractRecovery(ports).approveAndResume(candidate.id, approval);
        expect(pending).toMatchObject({ ok: false, code: "activation-pending" });
        expect(service.snapshotSync().contracts!.recoveries.get(`revision:${candidate.id}`)?.step).toBe("ready");
        candidates.push(candidate.id);
        const approved = service.snapshotSync().contracts!.active.get(chain.id)!;
        currentPlanBody = service.snapshotSync().contracts!.plans.get(
          `${approved.planRef!.id}:${approved.planRef!.revision}`,
        )!.body;
      }

      const target = { kind: "task" as const, chainId: chain.id, taskId: d.id };
      const round = await service.openRuntimeRound(target);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      await service.bindRuntimeDeliveryAnchor(identity, {
        repoDir: dir,
        commonGitDir: join(dir, ".git"),
        worktreeDir: dir,
        branch: "feature/contracts",
        baseSha,
        sourceTaskId: d.reworkOfTaskId ?? null,
        initialStatusSha256: "f".repeat(64),
        initialFiles: [],
      });
      const runtime = await revisionPreStepRuntime(service, dir, identity);
      await expect(runtime.preStep({
        agent: runtime.agent, turn: 1, step: 1, signal: new AbortController().signal, messages: [],
      }, async () => ({ kind: "enter", messages: [] }))).rejects.toThrow(/multiple ready revision activations/);

      const state = service.snapshotSync();
      expect(state.tasks.get(d.id)?.status).toBe("running");
      expect(state.runtime.attempts.get(runtimeAttemptKey(identity))?.status).toBe("active");
      for (const candidateId of candidates) {
        expect(state.contracts!.recoveries.get(`revision:${candidateId}`)?.step).toBe("ready");
        expect(state.events.filter(event => event.kind === "contract/recovery-checkpoint"
          && (event.payload as { checkpoint?: { requestId?: string; step?: string } }).checkpoint?.requestId === `revision:${candidateId}`
          && (event.payload as { checkpoint?: { step?: string } }).checkpoint?.step === "activated")).toHaveLength(0);
      }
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

  it.each([false, true])("asks the user through Ask Me and resumes the same anchored D task for a real scope change (earlier code=%s)", async hasEarlierCode => {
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
    const buildTool = (questions: { ask: (request: { questions: Array<{ id: string; header: string; question: string; detail?: string }> }) => Promise<unknown> }) => {
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      const ctx = {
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
        get status() { return agentStatus; },
        cancel: vi.fn(() => { agentStatus = "idle"; }),
        whenIdle: vi.fn(async () => {}),
      };
      bindRuntimeIdentity(hostAgent, identity);
      runtimeHost = {
        agents: {
          get: (id: string) => id === hostAgent.id ? hostAgent : undefined,
          list: () => [hostAgent],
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

      const ask = vi.fn(async (_request: { questions: Array<{ id: string; header: string; question: string; detail?: string }> }) => ({
        answers: [{ id: "tdd-revision-approval", selected: ["批准变更并继续原 D 卡"] }],
      }));
      const tool = buildTool({ ask })!;
      const exec = { agent: { session: { header: { id: "owner", agentPreset: "swarm", cwd: dir } } } };
      const result = await tool.execute({ candidateId }, exec) as Record<string, unknown>;

      expect(ask).toHaveBeenCalledTimes(1);
      const askRequest = ask.mock.calls[0]![0] as { questions: Array<{ id: string; header: string; question: string; detail?: string }> };
      expect(askRequest.questions).toHaveLength(1);
      expect(askRequest.questions[0]).toMatchObject({
        id: "tdd-revision-approval",
        header: "D 目标/权限变更确认",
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
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, candidateId, taskId: d.id, approvalPersisted: true });
      expect(hostAgent.cancel).toHaveBeenCalledTimes(1);
      expect(agentStatus).toBe("idle");

      const after = service.snapshotSync();
      expect(after.chains.has(chain.id)).toBe(true);
      expect([...after.tasks.values()].filter(task => task.chainId === chain.id && task.assignee === "d")).toHaveLength(1);
      expect(after.tasks.get(d.id)?.status).toBe("ready");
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
      }
      expect(after.contracts!.consumedApprovals.get(approval!.id)).toBe(canonicalDigest(approval));
    } finally {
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
      const { chain, d, planBody, planRef, policyRef, policyBody } = await v2Chain(service, dir, new MemoryExecutionArtifacts(), true);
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
      const { chain, d, artifacts, policyRef, planRef, planBody } = await v2Chain(service, dir);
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
      const { chain, d, artifacts, policyRef, planRef, planBody } = await v2Chain(service, dir);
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
      const { chain, d, artifacts, policyRef, planRef, planBody } = await v2Chain(service, dir);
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
