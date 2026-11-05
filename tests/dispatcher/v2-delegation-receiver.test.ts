import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileEventStore } from "../../src/domain/event-store.js";
import { KanbanService } from "../../src/domain/kanban-service.js";
import { canonicalDigest, type PlanBody, type PolicyBody } from "../../src/domain/execution-contract.js";
import { approvedPolicyAdmission, createDownstreamFixtureTask, persistFixtureAcceptanceDecision } from "../helpers/v2-admission-fixture.js";
import { MemoryExecutionArtifacts } from "../helpers/contract-execution-fixture.js";

const RISK_KEYS = [
  "security-data", "shared-contract", "state-concurrency",
  "runtime-impact", "unit-coupling", "verification",
] as const;

function clearRisk(policyRef: { id: string; revision: number; digest: string }, planRef: { id: string; revision: number; digest: string }) {
  return {
    policyRef,
    planRef,
    items: RISK_KEYS.map((key) => ({
      key,
      status: "clear" as const,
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
      reason: "The approved goal and existing verification scope are sufficient.",
    },
  };
}

const noRecovery = { status: "not-required", basisRefs: [], evidenceRefs: [], supportedEffort: null };
const noTakeover = { status: "not-taken-over", packageIds: [], evidenceRefs: [], preservedChangeRefs: [] };

function t12Delegation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    packages: [
      { id: "package-a", itemIds: ["item-a"], dependsOn: [], basisRefs: ["boundary-a"] },
      { id: "package-b", itemIds: ["item-b"], dependsOn: ["package-a"], basisRefs: ["boundary-b"] },
    ],
    attempts: [
      { sequence: 1, attemptId: "attempt-a", packageId: "package-a", status: "started", childTaskId: "child-a", effort: "high", evidenceRefs: ["child-a-created"], partialChangeRefs: [], selfCheckRefs: [] },
      { sequence: 2, attemptId: "attempt-a", packageId: "package-a", status: "completed", childTaskId: "child-a", effort: "high", evidenceRefs: ["child-a-diff"], partialChangeRefs: [], selfCheckRefs: ["child-a-self-check"] },
      { sequence: 3, attemptId: "attempt-b", packageId: "package-b", status: "started", childTaskId: "child-b", effort: "high", evidenceRefs: ["child-b-created"], partialChangeRefs: [], selfCheckRefs: [] },
      { sequence: 4, attemptId: "attempt-b", packageId: "package-b", status: "completed", childTaskId: "child-b", effort: "high", evidenceRefs: ["child-b-diff"], partialChangeRefs: [], selfCheckRefs: ["child-b-self-check"] },
    ],
    recovery: noRecovery,
    takeover: noTakeover,
    ...overrides,
  };
}

async function v2Chain(service: KanbanService, dir: string) {
  const artifacts = new MemoryExecutionArtifacts();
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
    title: "v2 delegation receiver", ownerSessionId: "owner", workspaceDir: dir,
    executionContractVersion: 2,
    v2Admission: admitted.v2Admission,
    approvedPolicy: admitted.approvedPolicy,
  }, "human");
  const card = await service.createSpecCard(chain.id, {
    problem: "p", solution: "s", user_stories: [], impl_decisions: [],
    testing: "t", out_of_scope: "o",
  }, "human");
  await service.approveSpecCard(card.id, "human");
  const item = (id: string, targetId: string): PlanBody["items"][number] => ({
    id, obligationIds: [`obligation-${id}`], targetIds: [targetId],
    method: "automated", layer: "unit", runner: "npm", argv: ["test", "--", `${id}.test.ts`],
    cwd: ".", sourceRefs: [`analysis-${id}`],
    selection: { kind: "files", values: [`${id}.test.ts`] },
    expectedAssertions: [`asserts ${id}`], evidenceRequirements: [`complete ${id} run evidence`],
    gapId: null,
  });
  const planBody: PlanBody = {
    policyRef,
    items: [item("item-a", "target-a"), item("item-b", "target-a")],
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
  return { chain, plan, planBody, planRef, policyRef, artifacts };
}

async function appendRedRuns(
  service: KanbanService,
  chainId: string,
  taskId: string,
  sessionId: string,
  items: PlanBody['items'],
  codeState: ReturnType<typeof syntheticCodeState>,
  stdoutRef: ReturnType<typeof syntheticOutputRef>,
) {
  const active = service.snapshotSync().contracts!.active.get(chainId)!;
  const result = new Map<string, string>();
  for (const [index, item] of items.entries()) {
    const requestId = `request-delegation-red-${taskId}-${index}`;
    const runId = `run-delegation-red-${taskId}-${index}`;
    const request = {
      request: {
        requestId, chainId, taskId, itemId: item.id, origin: 'red-capture' as const,
        expectedPolicyRef: active.policyRef, expectedPlanRef: active.planRef!,
        selectedFiles: item.selection.values,
      },
      argv: item.argv, cwd: codeState.worktreeDir, command: 'npm test',
      sourceArtifacts: [], selectedFiles: item.selection.values, environmentRef: stdoutRef,
    };
    await service.appendContractEvent({
      type: 'contract/run-requested', chainId, request,
      before: codeState, requestedAt: index + 1, effectiveTimeoutMs: 1000,
    }, taskId);
    const pending = service.snapshotSync().contracts!.pendingRuns.get(requestId)!;
    await service.appendContractEvent({
      type: 'contract/run-checkpoint', chainId,
      pending: { ...pending, state: 'running' },
    }, taskId);
    await service.appendContractEvent({
      type: 'contract/run-recorded', chainId,
      run: {
        id: runId, requestId, chainId, taskId, sessionId,
        policyRef: active.policyRef, planRef: active.planRef!, itemId: item.id,
        obligationIds: item.obligationIds, origin: 'red-capture',
        argv: item.argv, cwd: codeState.worktreeDir, before: codeState, after: codeState,
        startedAt: index + 1, endedAt: index + 2,
        process: { exitCode: 1, signal: null, timedOut: false, aborted: false, infrastructureError: null },
        stdout: stdoutRef, stderr: stdoutRef,
      },
    }, taskId);
    await service.appendContractEvent({
      type: 'contract/run-assessed', chainId,
      assessment: {
        id: `assessment-${runId}`, runId, category: 'expected-red',
        producer: 'system-adapter', failureObligationIds: [], authorTaskId: null,
        authorSessionId: sessionId, caseCount: 1, observedFiles: item.selection.values,
        evidenceRefs: [], explanation: 'The assertion failed before implementation.',
      },
    }, null);
    result.set(item.id, runId);
  }
  return result;
}

function syntheticOutputRef() {
  return { path: 'runs/v2-delegation/stdout.log', sha256: 'd'.repeat(64), mediaType: 'text/plain', complete: true };
}

function syntheticCodeState(dir: string, stdoutRef: ReturnType<typeof syntheticOutputRef>) {
  return {
    repo: { repoDir: dir, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
    worktreeDir: dir, branch: 'feature/contracts', headSha: 'a'.repeat(40),
    inputs: [stdoutRef], inputCoverage: 'complete' as const, inputDigest: 'e'.repeat(64),
  };
}

describe("D completion delegation shape follows the chain contract version", () => {
  it("keeps accepting the legacy delegation shape on a v1 chain", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v1-delegation-legacy-"));
    const service = new KanbanService(new FileEventStore(dir));
    try {
      const chain = await service.createChain({
        title: "v1 legacy delegation", ownerSessionId: "owner", workspaceDir: dir,
      }, "human");
      expect(chain.executionContractVersion).toBeNull();
      const d = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: "D", assignee: "d", mode: "execute",
      }, "v");
      await service.claimTask(d.id, "system");
      // The legacy shape stays legal on a v1 chain: the v2 descriptor must not
      // be applied to chains that never opted into the v2 contract.
      const completed = await service.completeTask(d.id, {
        summary: "legacy delivery",
        metadata: {
          changed_files: ["src/a.ts"],
          commit_hash: "a".repeat(40),
          branch: "main",
          worktree_dir: dir,
          tdd: { test_files: ["a.test.ts"], test_first: true },
          delegation: { packages: 2, subagents: 2 },
        },
        completedAt: Date.now(),
      }, "d", { boundTaskId: d.id });
      expect(completed.status).toBe("done");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("v2 D completion consumes the shared delegation contract", () => {
  it("rejects a T12 delegation whose second package has no completed child", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-delegation-receiver-"));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")),
      undefined, () => "acceptance",
    );
    try {
      const { chain, planBody } = await v2Chain(service, dir);
      const planTask = [...service.snapshotSync().tasks.values()].find(t => t.assignee === "p")!;
      const d = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: "D", assignee: "d", mode: "execute", parents: [planTask.id],
      }, "v");
      await service.claimTask(d.id, "system");
      // The second package never completed: package-b has no completed child and
      // there is no D takeover. T12 Step 3 requires it to be rejected.
      const incomplete = t12Delegation({
        attempts: [
          { sequence: 1, attemptId: "attempt-a", packageId: "package-a", status: "started", childTaskId: "child-a", effort: "high", evidenceRefs: ["child-a-created"], partialChangeRefs: [], selfCheckRefs: [] },
          { sequence: 2, attemptId: "attempt-a", packageId: "package-a", status: "completed", childTaskId: "child-a", effort: "high", evidenceRefs: ["child-a-diff"], partialChangeRefs: [], selfCheckRefs: ["child-a-self-check"] },
          { sequence: 3, attemptId: "attempt-b", packageId: "package-b", status: "started", childTaskId: "child-b", effort: "high", evidenceRefs: ["child-b-created"], partialChangeRefs: [], selfCheckRefs: [] },
        ],
      });
      const stdoutRef = syntheticOutputRef();
      const redRuns = await appendRedRuns(service, chain.id, d.id, d.sessionId, planBody.items,
        syntheticCodeState(dir, stdoutRef), stdoutRef);
      await expect(service.completeTask(d.id, {
        summary: "delivery",
        metadata: {
          changed_files: ["src/a.ts"],
          commit_hash: "a".repeat(40),
          branch: "feature/contracts",
          worktree_dir: dir,
          tdd: { items: planBody.items.map(item => ({
            itemId: item.id, selectedFiles: item.selection.values,
            analysisEvidenceRefs: [`analysis:${item.id}`], redRunRef: redRuns.get(item.id)!,
          })) },
          delegation: incomplete,
        },
        completedAt: Date.now(),
      }, "d", { boundTaskId: d.id })).rejects.toThrow(
        /D delivery invalid:.*package-b has no completed child or D takeover evidence/i,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts a T12 delegation whose packages each have a completed child", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-delegation-accept-"));
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")),
      undefined, () => "acceptance",
    );
    try {
      const { chain } = await v2Chain(service, dir);
      const planTask = [...service.snapshotSync().tasks.values()].find(t => t.assignee === "p")!;
      const d = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: "D", assignee: "d", mode: "execute", parents: [planTask.id],
      }, "v");
      await service.claimTask(d.id, "system");
      // The GateV2 hook is the executor adapter; it is not the subject of this
      // test, so it reports the delivery as ready for DT against the persisted
      // GREEN run the receiver requires.
      const active = service.snapshotSync().contracts!.active.get(chain.id)!;
      const planRecord = service.snapshotSync().contracts!.plans.get(
        `${active.planRef!.id}:${active.planRef!.revision}`,
      )!;
      const automated = planRecord.body.items.filter(i => i.method === "automated");
      const stdoutRef = syntheticOutputRef();
      const codeState = syntheticCodeState(dir, stdoutRef);
      const redRuns = await appendRedRuns(service, chain.id, d.id, d.sessionId, automated, codeState, stdoutRef);
      const runIds: string[] = [];
      for (const [index, planItem] of automated.entries()) {
        const requestId = `request-v2-delegation-accept-${index}`;
        const runId = `run-v2-delegation-accept-${index}`;
        await service.appendContractEvent({
          type: "contract/run-requested",
          chainId: chain.id,
          request: {
            request: {
              requestId, chainId: chain.id, taskId: d.id, itemId: planItem.id,
              origin: "d-gate", expectedPolicyRef: active.policyRef,
              expectedPlanRef: active.planRef!, selectedFiles: planItem.selection.values,
            },
            argv: planItem.argv, cwd: dir, command: "npm test",
            sourceArtifacts: [], selectedFiles: planItem.selection.values,
            environmentRef: stdoutRef,
          },
          before: codeState, requestedAt: 1, effectiveTimeoutMs: 1000,
        }, d.id);
        const pending = service.snapshotSync().contracts!.pendingRuns.get(requestId)!;
        await service.appendContractEvent({
          type: "contract/run-checkpoint", chainId: chain.id,
          pending: { ...pending, state: "running" },
        }, d.id);
        await service.appendContractEvent({
          type: "contract/run-recorded",
          chainId: chain.id,
          run: {
            id: runId, requestId, chainId: chain.id, taskId: d.id, sessionId: d.sessionId,
            policyRef: active.policyRef, planRef: active.planRef!, itemId: planItem.id,
            obligationIds: planItem.obligationIds, origin: "d-gate",
            argv: planItem.argv, cwd: dir, before: codeState, after: codeState,
            startedAt: 1, endedAt: 2,
            process: { exitCode: 0, signal: null, timedOut: false, aborted: false, infrastructureError: null },
            stdout: stdoutRef, stderr: stdoutRef,
          },
        }, d.id);
        await service.appendContractEvent({
          type: "contract/run-assessed",
          chainId: chain.id,
          assessment: {
            id: `assessment-v2-delegation-accept-${index}`, runId, category: "satisfied",
            producer: "system-adapter", failureObligationIds: [], authorTaskId: null,
            authorSessionId: d.sessionId, caseCount: 1, observedFiles: [], evidenceRefs: [],
            explanation: "The persisted GREEN run passed the active automated item.",
          },
        }, null);
        runIds.push(runId);
      }
      service.setGateV2Hook(async () => {
        const persisted = service.snapshotSync().contracts!.runs.get(runIds[0]!)!;
        return {
          run: persisted,
          outcome: {
            kind: "ready-for-dt",
            runRefs: runIds,
            semanticUnknowns: [],
            completionGuard: async () => true,
          },
        };
      });
      const completed = await service.completeTask(d.id, {
        summary: "delivery",
        metadata: {
          changed_files: ["src/a.ts"],
          commit_hash: "a".repeat(40),
          branch: "feature/contracts",
          worktree_dir: dir,
          tdd: {
            items: automated.map(i => ({ itemId: i.id, selectedFiles: i.selection.values,
              analysisEvidenceRefs: [`analysis:${i.id}`], redRunRef: redRuns.get(i.id)! })),
          },
          delegation: t12Delegation(),
        },
        completedAt: Date.now(),
      }, "d", { boundTaskId: d.id });
      expect(completed.status).toBe("done");
      // The accepted delegation is the T12 shape the shared contract defines.
      const stored = service.snapshotSync().handoffs.get(d.id)?.metadata?.["delegation"];
      expect(Array.isArray((stored as { packages?: unknown })?.packages)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
