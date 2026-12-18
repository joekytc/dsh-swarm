import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KanbanService } from "../../src/domain/kanban-service.js";
import { FileEventStore } from "../../src/domain/event-store.js";
import { canonicalDigest, type PolicyBody } from "../../src/domain/execution-contract.js";
import { extractPtPassSuggestions, formatIssues } from "../../src/dispatcher/phase-model.js";
import { approvedPolicyAdmission, createDownstreamFixtureTask, persistFixtureAcceptanceDecision } from "../helpers/v2-admission-fixture.js";
import { MemoryExecutionArtifacts } from "../helpers/contract-execution-fixture.js";
import { contractFixture } from "../helpers/contract-fixtures.js";
import { Context } from "@deepseek-ai/cordis";
import { markRoleComposition } from "../../src/dispatcher/session-identity.js";
import { createContractProductionExecution } from "../../src/services/contract-production.js";
import { prepareDeliveryWorktree } from "../../src/services/delivery-worktree.js";
import { buildContractTools } from "../../src/tools/contract-tools.js";
import { deliveryAnchorsForTask } from "../../src/domain/runtime-execution.js";
import { resolveTargetRepoDir } from "../../src/dispatcher/target-repo.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function redShell(): Context {
  const ctx = new Context();
  ctx.provide("shell" as never, {
    resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
    execute: async () => ({
      kill: () => true,
      result: async () => ({
        exitCode: 1, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
        stdout: { text: "AssertionError: expected RED", truncated: false },
        stderr: { text: "", truncated: false },
      }),
    }),
  } as never);
  return ctx;
}

const ADVICE_ISSUES = [{
  severity: "medium" as const,
  title: "补充边界条件",
  problem: "缺少空输入的处理",
  suggestion: "补一条空输入断言",
  resolved: false,
  refs: ["target-a"],
}];

/** A v2 chain whose PT review passed and left one non-blocking advice entry. */
async function adviceChain(withAdvice: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "advice-transfer-production-"));
  const repo = join(dir, "repo");
  const anchorStorage = join(dir, "anchor-storage");
  mkdirSync(repo);
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "fixture");
  git(repo, "config", "user.email", "fixture@example.invalid");
  mkdirSync(join(repo, "tests"));
  writeFileSync(join(repo, "tests/a.test.ts"), "assert(false);\n");
  writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { test: "node -e \"process.exit(1)\"" } }));
  git(repo, "add", ".");
  git(repo, "commit", "-m", "baseline");
  const service = new KanbanService(
    new FileEventStore(dir), undefined,
    new FileEventStore<never>(join(dir, "planning")),
    undefined, () => "acceptance",
  );
  const artifacts = new MemoryExecutionArtifacts();
  service.setContractArtifactStore(artifacts);
  const base = contractFixture();
  const policyBody: PolicyBody = {
    ...base.policy.body,
    repo: {
      ...base.policy.body.repo,
      repoDir: repo,
      baselineSha: git(repo, "rev-parse", "HEAD"),
      targetBranch: "main",
    },
  };
  const policyRef = { ...base.policy.ref, digest: canonicalDigest(policyBody) };
  const policy = { ...base.policy, ref: policyRef, body: policyBody };
  const approval = {
    ...base.index.approvals.get("approval-a")!,
    candidateDigest: policyRef.digest,
    context: { kind: "planning" as const, sessionId: "owner", repoDir: repo },
  };
  const approvedPolicy = { ...policy, sourceRefs: [approval.id] };
  const admitted = approvedPolicyAdmission(approvedPolicy, approval);
  await persistFixtureAcceptanceDecision(service, admitted.v2Admission, artifacts);
  const chain = await service.createChain({
    title: "v2 advice transfer", ownerSessionId: "owner", workspaceDir: repo,
    v2Admission: admitted.v2Admission,
    approvedPolicy: admitted.approvedPolicy,
  }, "human");
  const card = await service.createSpecCard(chain.id, {
    problem: "p", solution: "s", user_stories: [], impl_decisions: [],
    testing: "t", out_of_scope: "o",
  }, "human");
  await service.addSpecCardAttachment(card.id, { name: "approved repository", kind: "file-prefetch", ref: repo }, "v");
  await service.approveSpecCard(card.id, "human");

  const planBody = { ...base.plan.body, policyRef, items: [{ ...base.item, sourceRefs: ["tests/a.test.ts"] }] };
  const planRef = { ...base.plan.ref, digest: canonicalDigest(planBody) };
  const plan = { ...base.plan, ref: planRef, body: planBody };
  await service.appendContractEvent({
    type: "contract/policy-approved", chainId: chain.id, policy: approvedPolicy, approval,
  }, null);
  const p = await createDownstreamFixtureTask(service, {
    chainId: chain.id, title: "P", assignee: "p", mode: "openspec",
  }, "v");
  await service.appendContractEvent({
    type: "contract/plan-proposed", chainId: chain.id, plan, producerTaskId: p.id,
  }, p.id);
  await service.appendContractEvent({
    type: "contract/plan-adopted", chainId: chain.id, planRef,
    expectedPolicyRef: policyRef, expectedPlanRef: null, basisRefs: ["pt-pass"],
    budgetSnapshot: { [base.item.obligationIds[0]!]: 5 },
    obligationBindings: [{ itemId: base.item.id, obligationIds: base.item.obligationIds, basisRefs: ["approved"] }],
  }, null);

  let adviceLines: string[] = [];
  if (withAdvice) {
    const reviewEvidence = {
      target: { kind: "plan" as const, taskId: p.id, policyRef, planRef },
      verdict: "pass" as const,
      evidenceRefs: ["analysis-a"],
      gaps: [],
      issues: ADVICE_ISSUES,
    };
    const pt = await createDownstreamFixtureTask(service, {
      chainId: chain.id, title: "PT", assignee: "pt", mode: "review-plan", parents: [p.id],
    }, "v");
    await service.claimTask(pt.id, "system");
    await service.completeTask(pt.id, {
      summary: "plan reviewed",
      metadata: { review_evidence: reviewEvidence, reviewPage: "reviews/pt.md" },
      completedAt: Date.now(),
    }, "pt", { boundTaskId: pt.id });
    await service.recordReview(pt.id, p.id, { verdict: "pass", issues: ADVICE_ISSUES }, "system");
    const advice = extractPtPassSuggestions(service.snapshotSync(), chain.id);
    adviceLines = formatIssues(advice).split("\n").map(line => line.trim()).filter(Boolean);
  }
  return { dir, repo, anchorStorage, service, chain, p, base, adviceLines, artifacts };
}

async function dHandoff(
  fixture: Awaited<ReturnType<typeof adviceChain>>,
  taskId: string,
  delivery: DeliveryAnchorInfo,
) {
  const { service, artifacts, base } = fixture;
  const worktree = delivery.worktreeDir;
  const ctx = redShell();
  const redTool = buildContractTools({
    kanban: service,
    getCaller: () => ({ actor: "d", boundTaskId: taskId }),
    executionFor: input => createContractProductionExecution({ service, ctx, artifacts, timeoutMs: () => 60_000 }, input),
    createRequestId: () => `red-${taskId}`,
  }).find(tool => (tool as { name?: string }).name === "kanban_capture_tdd_red")!;
  const agent = { id: `kbn-${taskId}`, session: {
    header: { id: `kbn-${taskId}`, cwd: worktree, agentPreset: "kanban-d" },
    append: () => {},
  } };
  markRoleComposition(agent, { role: "d", taskId });
  const result = await (redTool as { execute(args: unknown, exec: unknown): Promise<unknown> }).execute({
    itemId: base.item.id, selectedFiles: base.item.selection.values,
    failureExplanation: "The test assertion fails before implementation.",
  }, { agent, signal: new AbortController().signal }) as { ok: boolean; value?: { id: string } };
  if (!result.ok || !result.value) throw new Error("production RED capture failed: " + JSON.stringify(result));
  return {
    summary: "implemented",
    metadata: {
      changed_files: ["tests/a.test.ts"], commit_hash: git(worktree, "rev-parse", "HEAD"),
      branch: delivery.branch, worktree_dir: worktree,
      tdd: { items: [{
        itemId: base.item.id,
        selectedFiles: base.item.selection.values,
        analysisEvidenceRefs: ["tests/a.test.ts# assertion inspected before implementation"],
        redRunRef: result.value.id,
      }] },
    },
    completedAt: Date.now(),
  };
}

type DeliveryAnchorInfo = { worktreeDir: string; branch: string };

/**
 * Opens a V2 runtime attempt. A D execute task must own a persisted delivery
 * worktree anchor before the attempt can start, so the anchor is prepared and
 * bound while the attempt is still reserved.
 */
async function startV2D(
  service: KanbanService,
  taskId: string,
  storageDir: string,
): Promise<DeliveryAnchorInfo | null> {
  const state = service.snapshotSync();
  const task = state.tasks.get(taskId);
  if (!task) throw new Error(`missing D task ${taskId}`);
  const target = { kind: "task" as const, chainId: task.chainId, taskId };
  const round = await service.openRuntimeRound(target);
  const identity = await service.reserveRuntimeAttempt(target, round.id);
  let delivery: DeliveryAnchorInfo | null = null;
  if (task.assignee === "d" && task.mode === "execute") {
    const active = state.contracts?.active.get(task.chainId);
    const policy = active
      ? state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`)
      : undefined;
    if (!policy) throw new Error(`missing approved policy for ${taskId}`);
    const baseSha = task.reworkOfTaskId
      ? state.handoffs.get(task.reworkOfTaskId)?.metadata?.["commit_hash"]
      : policy.body.repo.baselineSha;
    if (typeof baseSha !== "string") throw new Error("missing approved D base");
    const anchor = await prepareDeliveryWorktree({
      chainId: task.chainId,
      taskId,
      repoDir: policy.body.repo.repoDir,
      chainWorkspaceDir: policy.body.repo.repoDir,
      storageDir,
      baseSha,
      sourceTaskId: task.reworkOfTaskId,
    });
    await service.bindRuntimeDeliveryAnchor(identity, anchor);
    delivery = { worktreeDir: anchor.worktreeDir, branch: anchor.branch };
  }
  await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
    roleContextDigest: "a".repeat(64), taskFactsDigest: "b".repeat(64), contractRefs: [],
  });
  return delivery;
}

describe("PT pass advice reaches the D delivery receiver", () => {
  it("rejects a v2 D delivery whose body omits the PT pass advice section", async () => {
    const fixture = await adviceChain(true);
    const { dir, repo, anchorStorage, service, chain, p, adviceLines } = fixture;
    try {
      expect(adviceLines.length).toBeGreaterThan(0);
      const d = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: "D", assignee: "d", mode: "execute",
        body: "TARGET_REPO=" + repo, parents: [p.id],
      }, "v");
      const delivery = await startV2D(service, d.id, anchorStorage);
      if (!delivery) throw new Error("missing D delivery anchor");
      await expect(service.completeTask(d.id, await dHandoff(fixture, d.id, delivery), "d", { boundTaskId: d.id }))
        .rejects.toThrow(/advice-not-transferred/);
    } finally {
      rmSync(anchorStorage, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a v2 D delivery whose body rewrites the advice", async () => {
    const fixture = await adviceChain(true);
    const { dir, repo, anchorStorage, service, chain, p, adviceLines } = fixture;
    try {
      expect(adviceLines.length).toBeGreaterThan(0);
      const d = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: "D", assignee: "d", mode: "execute",
        body: ["TARGET_REPO=" + repo, "## 评审遗留建议", adviceLines[0]!.replace("缺少空输入的处理", "已自行处理")].join("\n"),
        parents: [p.id],
      }, "v");
      const delivery = await startV2D(service, d.id, anchorStorage);
      if (!delivery) throw new Error("missing D delivery anchor");
      await expect(service.completeTask(d.id, await dHandoff(fixture, d.id, delivery), "d", { boundTaskId: d.id }))
        .rejects.toThrow(/advice-not-transferred/);
    } finally {
      rmSync(anchorStorage, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a v2 D delivery that adds advice absent from the accepted PT output", async () => {
    const fixture = await adviceChain(true);
    const { dir, repo, anchorStorage, service, chain, p, adviceLines } = fixture;
    try {
      const d = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: "D", assignee: "d", mode: "execute",
        body: ["TARGET_REPO=" + repo, "## 评审遗留建议", ...adviceLines, "- [low] 新增建议 — 无 PT 来源"].join("\n"),
        parents: [p.id],
      }, "v");
      const delivery = await startV2D(service, d.id, anchorStorage);
      if (!delivery) throw new Error("missing D delivery anchor");
      await expect(service.completeTask(d.id, await dHandoff(fixture, d.id, delivery), "d", { boundTaskId: d.id }))
        .rejects.toThrow(/advice-not-transferred/);
      // S2: missing PT advice is a re-submittable input fault, not a block.
      expect(service.snapshotSync().events.some(event => event.taskId === d.id && event.kind === "task/blocked")).toBe(false);
      expect(service.snapshotSync().events.filter(event => event.taskId === d.id && event.kind === "task/completion-rejected"))
        .toContainEqual(expect.objectContaining({
          payload: expect.objectContaining({
            reason: expect.stringMatching(/advice-not-transferred/),
            failureFact: expect.objectContaining({ disposition: "correctable", category: "correctable-input" }),
          }),
        }));
    } finally {
      rmSync(anchorStorage, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["duplicates the section", (dir: string, line: string) => [
      "TARGET_REPO=" + dir, "## 评审遗留建议", line,
      "## 其它内容", "review notes", "## 评审遗留建议", line,
    ].join("\n"), /advice-section-duplicate/],
    ["puts advice before another section", (dir: string, line: string) => [
      "TARGET_REPO=" + dir, "## 评审遗留建议", line, "## 其它内容", "review notes",
    ].join("\n"), /advice-section-not-final/],
    ["changes surrounding whitespace", (dir: string, line: string) => [
      "TARGET_REPO=" + dir, "## 评审遗留建议", ` ${line} `,
    ].join("\n"), /advice-not-transferred/],
  ] as const)("blocks and records a delivery that $0", async (_name, makeBody, expectedError) => {
    const fixture = await adviceChain(true);
    const { dir, repo, anchorStorage, service, chain, p, adviceLines } = fixture;
    try {
      const d = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: "D", assignee: "d", mode: "execute",
        body: makeBody(repo, adviceLines[0]!), parents: [p.id],
      }, "v");
      const delivery = await startV2D(service, d.id, anchorStorage);
      if (!delivery) throw new Error("missing D delivery anchor");
      await expect(service.completeTask(d.id, await dHandoff(fixture, d.id, delivery), "d", { boundTaskId: d.id }))
        .rejects.toThrow(expectedError);
      // S2: advice-format errors are re-submittable input faults, not blocks.
      expect(service.snapshotSync().events.some(event => event.taskId === d.id && event.kind === "task/blocked")).toBe(false);
      expect(service.snapshotSync().events.filter(event => event.taskId === d.id && event.kind === "task/completion-rejected"))
        .toContainEqual(expect.objectContaining({
          payload: expect.objectContaining({
            reason: expect.stringMatching(expectedError),
            failureFact: expect.objectContaining({ disposition: "correctable", category: "correctable-input" }),
          }),
        }));
    } finally {
      rmSync(anchorStorage, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts a v2 D delivery whose body carries the advice verbatim", async () => {
    const fixture = await adviceChain(true);
    const { dir, repo, anchorStorage, service, chain, p, adviceLines } = fixture;
    try {
      expect(adviceLines.length).toBeGreaterThan(0);
      const d = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: "D", assignee: "d", mode: "execute",
        body: ["TARGET_REPO=" + repo, "## 评审遗留建议", ...adviceLines].join("\n"),
        parents: [p.id],
      }, "v");
      const delivery = await startV2D(service, d.id, anchorStorage);
      if (!delivery) throw new Error("missing D delivery anchor");
      let failure: unknown = null;
      try { await service.completeTask(d.id, await dHandoff(fixture, d.id, delivery), "d", { boundTaskId: d.id }); }
      catch (error) { failure = error; }
      const message = failure instanceof Error ? failure.message : String(failure);
      expect(message).not.toContain("advice-not-transferred");
      expect(message).not.toContain("advice-not-expected");
    } finally {
      rmSync(anchorStorage, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a v2 D delivery that carries an advice section when the chain has no advice", async () => {
    const fixture = await adviceChain(false);
    const { dir, repo, anchorStorage, service, chain, p } = fixture;
    try {
      const d = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: "D", assignee: "d", mode: "execute",
        body: ["TARGET_REPO=" + repo, "## 评审遗留建议", "- [medium] 无来源建议"].join("\n"),
        parents: [p.id],
      }, "v");
      const delivery = await startV2D(service, d.id, anchorStorage);
      if (!delivery) throw new Error("missing D delivery anchor");
      await expect(service.completeTask(d.id, await dHandoff(fixture, d.id, delivery), "d", { boundTaskId: d.id }))
        .rejects.toThrow(/advice-not-expected/);
    } finally {
      rmSync(anchorStorage, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("resolves a raw approved binding anchor when the normalized target repository path differs textually", async () => {
    const fixture = await adviceChain(false);
    const { dir, repo, anchorStorage, service, chain, p } = fixture;
    try {
      const d = await createDownstreamFixtureTask(service, {
        chainId: chain.id, title: "D", assignee: "d", mode: "execute",
        body: "TARGET_REPO=" + repo, parents: [p.id],
      }, "v");
      const delivery = await startV2D(service, d.id, anchorStorage);
      if (!delivery) throw new Error("missing D delivery anchor");
      const state = service.snapshotSync();
      const task = state.tasks.get(d.id);
      if (!task) throw new Error("missing D task");
      const target = resolveTargetRepoDir(task, state);
      if (target.kind !== "resolved") throw new Error("target repo unresolved: " + JSON.stringify(target));
      const active = state.contracts?.active.get(chain.id);
      const policy = active ? state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`) : undefined;
      if (!policy) throw new Error("missing approved policy");
      const anchor = deliveryAnchorsForTask(state.runtime, d.id)[0];
      expect(anchor?.repoDir).toBe(policy.body.repo.repoDir);
      expect(anchor?.repoDir).not.toBe(target.repoDir);
      await expect(dHandoff(fixture, d.id, delivery)).resolves.toMatchObject({
        metadata: { branch: delivery.branch },
      });
    } finally {
      rmSync(anchorStorage, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
