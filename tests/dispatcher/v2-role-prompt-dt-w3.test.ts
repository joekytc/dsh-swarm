import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { Config, type KanbanConfig } from "../../src/config.js";
import { FileEventStore } from "../../src/domain/event-store.js";
import { KanbanService } from "../../src/domain/kanban-service.js";
import { AgentRunner } from "../../src/dispatcher/agent-runner.js";
import { markRoleComposition } from "../../src/dispatcher/session-identity.js";
import { ConfigProvider } from "../../src/services/config-provider.js";
import { createContractProductionExecution } from "../../src/services/contract-production.js";
import { KanbanProvider } from "../../src/services/kanban-provider.js";
import { buildContractTools } from "../../src/tools/contract-tools.js";
import { buildKanbanTools } from "../../src/tools/kanban-tools.js";
import { resolveReviewDeliveryContext } from "../../src/dispatcher/contract-view.js";
import { canonicalDigest, type PlanBody, type PolicyBody } from "../../src/domain/execution-contract.js";
import { approvedPolicyAdmission, persistFixtureAcceptanceDecision } from "../helpers/v2-admission-fixture.js";
import { MemoryExecutionArtifacts } from "../helpers/contract-execution-fixture.js";
import { reviewCompletionFixture, type ReviewCompletionFixture } from "../helpers/contract-review-completion-fixture.js";

const RISK_KEYS = [
  "security-data", "shared-contract", "state-concurrency",
  "runtime-impact", "unit-coupling", "verification",
] as const;

const fixtures: ReviewCompletionFixture[] = [];

afterEach(async () => {
  while (fixtures.length > 0) await fixtures.pop()!.dispose();
});

type FakeAgent = {
  followup: ReturnType<typeof vi.fn>;
  whenIdle: ReturnType<typeof vi.fn>;
  session: { seq: number; snapshotEvents(fromSeq?: number): unknown[] };
};

function mockSession(events: unknown[]) {
  return {
    get seq(): number { return events.length; },
    snapshotEvents(fromSeq = 0): unknown[] { return events.slice(fromSeq); },
  };
}

function fakeCtx(agents: unknown, extra?: Record<string, unknown>) {
  return {
    get: (name: string) => {
      if (name === "agents") return agents;
      if (name === "sessionPersistence") return fakeSessionPersistence(agents);
      return extra?.[name];
    },
  };
}

/**
 * 宿主 sessionPersistence 的最小替身：create 之后 stat 立即可见（宿主契约：
 * 「a created session is observable through stat/list/open in this process from
 * the moment create resolves」），flush 是持久化屏障。
 * 会话的 cwd 取自 create 选项里的 meta.cwd——与宿主一致：runner 把会话建在链工作区。
 */
function fakeSessionPersistence(agents: unknown): {
  stat(id: string): Promise<{ header: { id: string; cwd: string } } | undefined>;
  flush(): Promise<void>;
} {
  return {
    async stat(id: string) {
      const cwd = createdSessions.get(agents as object)?.get(id);
      return cwd === undefined ? undefined : { header: { id, cwd } };
    },
    async flush() { /* 内存后端无需落盘 */ },
  };
}

/** 每个假 agents 实例的「已创建会话」账：sessionId → 创建时的 cwd。 */
const createdSessions = new WeakMap<object, Map<string, string>>();

const stubConfigProvider = (cfg: unknown = {}) => ({ getEffective: () => cfg }) as never;

function capturingAgents(): { agents: { create: ReturnType<typeof vi.fn>; resume: ReturnType<typeof vi.fn> }; captured: string[] } {
  const captured: string[] = [];
  const sessions = new Map<string, string>();
  const makeAgent = () => {
    const pending: Promise<void>[] = [];
    const followup = vi.fn((msg: unknown) => {
      const text = (msg as { content?: Array<{ type: string; text: string }> })?.content?.[0]?.text ?? "";
      captured.push(text);
      pending.push(Promise.resolve());
    });
    const whenIdle = vi.fn(async () => { await Promise.all(pending); });
    const agent: FakeAgent = { followup, whenIdle, session: mockSession([]) };
    return { agent };
  };
  const agents = {
    create: vi.fn(async (options: { sessionId?: string; meta?: { cwd?: string } } = {}) => {
      const id = options.sessionId;
      if (id) sessions.set(id, options.meta?.cwd ?? '');
      return makeAgent();
    }),
    // A resumed task reuses its role session, so the runner takes the resume
    // branch of the agent factory.
    resume: vi.fn(async () => makeAgent()),
  };
  createdSessions.set(agents as object, sessions);
  return { agents, captured };
}

const OCR_AVAILABLE = { probeOcrFn: async () => ({ installed: true, version: "v1", binPath: "/usr/local/bin/ocr" }) };

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function gitWithInput(cwd: string, input: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", input });
}

function createFixtureCommit(cwd: string, branch: string, message: string, parent?: string): string {
  const packageBlob = git(cwd, "hash-object", "-w", "package.json").trim();
  const testBlob = git(cwd, "hash-object", "-w", "tests/a.test.ts").trim();
  const testsTree = gitWithInput(cwd, `100644 blob ${testBlob}\ta.test.ts\n`, "mktree").trim();
  const rootTree = gitWithInput(
    cwd,
    `100644 blob ${packageBlob}\tpackage.json\n040000 tree ${testsTree}\ttests\n`,
    "mktree",
  ).trim();
  const commit = (parent
    ? git(cwd, "commit-tree", rootTree, "-p", parent, "-m", message)
    : git(cwd, "commit-tree", rootTree, "-m", message)).trim();
  git(cwd, "update-ref", `refs/heads/${branch}`, commit);
  git(cwd, "checkout", "--force", branch);
  return commit;
}

function createRegisteredFixtureRepo(root: string): { repo: string; worktree: string } {
  const repo = join(root, "repo");
  const worktree = join(root, "feature");
  mkdirSync(repo);
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "fixture");
  git(repo, "config", "user.email", "fixture@example.invalid");
  mkdirSync(join(repo, "tests"));
  writeFileSync(join(repo, "tests", "a.test.ts"), "assert(true);\n");
  writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { test: "node -e \\\"process.exit(0)\\\"" } }));
  createFixtureCommit(repo, "main", "baseline");
  git(repo, "worktree", "add", "-b", "feature/contracts", worktree);
  return { repo, worktree };
}

async function captureProductionRed(
  service: KanbanService, taskId: string, worktreeDir: string,
  artifacts = new MemoryExecutionArtifacts(),
): Promise<string> {
  const ctx = new Context();
  ctx.provide("shell" as never, {
    resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
    execute: async () => ({
      kill: () => true,
      result: async () => ({
        exitCode: 1, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
        stdout: { text: "AssertionError: expected D RED before implementation", truncated: false },
        stderr: { text: "", truncated: false },
      }),
    }),
  } as never);
  service.setContractArtifactStore(artifacts);
  const redTool = buildContractTools({
    kanban: service,
    getCaller: () => ({ actor: "d", boundTaskId: taskId }),
    executionFor: input => createContractProductionExecution({
      service, ctx, artifacts, timeoutMs: () => 60_000,
    }, input),
    createRequestId: () => `request-red-${taskId}`,
  }).find(tool => (tool as { name?: string }).name === "kanban_capture_tdd_red")!;
  const result = await invokeTool(redTool, {
    itemId: "item-a", selectedFiles: ["tests/a.test.ts"],
    failureExplanation: "The test assertion fails before implementation.",
  }, dToolAgent(taskId, worktreeDir)) as { ok: true; value: { id: string; origin: string } };
  expect(result.ok, JSON.stringify(result)).toBe(true);
  expect(result).toMatchObject({ ok: true, value: { origin: "red-capture" } });
  const state = service.snapshotSync();
  expect(state.contracts!.runs.get(result.value.id)?.origin).toBe("red-capture");
  expect([...state.contracts!.assessments.values()].find(value => value.runId === result.value.id)?.category)
    .toBe("expected-red");
  return result.value.id;
}

async function executeProductionGreen(
  service: KanbanService, taskId: string, worktreeDir: string,
  artifacts: MemoryExecutionArtifacts, requestId: string,
) {
  const ctx = new Context();
  ctx.provide("shell" as never, {
    resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
    execute: async () => ({
      kill: () => true,
      result: async () => ({
        exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
        stdout: { text: "Tests: 1 passed", truncated: false },
        stderr: { text: "", truncated: false },
      }),
    }),
  } as never);
  service.setContractArtifactStore(artifacts);
  const state = service.snapshotSync();
  const task = state.tasks.get(taskId)!;
  const active = state.contracts!.active.get(task.chainId)!;
  const plan = state.contracts!.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!;
  const item = plan.body.items.find(value => value.method === "automated")!;
  const execution = await createContractProductionExecution({
    service, ctx, artifacts, timeoutMs: () => 60_000,
  }, { taskId, sessionId: `kbn-${taskId}`, agentCwd: worktreeDir, action: "d-gate" });
  try {
    const result = await execution.run({
      requestId, chainId: task.chainId, taskId, itemId: item.id, origin: "d-gate",
      expectedPolicyRef: active.policyRef, expectedPlanRef: active.planRef!,
      selectedFiles: item.selection.values,
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) throw new Error("production D GREEN run failed: " + JSON.stringify(result));
    return result.value;
  } finally {
    await execution.dispose();
  }
}

function invokeTool(tool: unknown, args: unknown, agent?: unknown): Promise<unknown> {
  return (tool as { execute(args: unknown, exec?: unknown): Promise<unknown> }).execute(args, {
    ...(agent ? { agent } : {}),
    signal: new AbortController().signal,
  });
}

function dToolAgent(taskId: string, cwd: string) {
  const agent = {
    id: `kbn-${taskId}`,
    session: {
      header: { id: `kbn-${taskId}`, cwd, agentPreset: "kanban-d" },
      append: (_type: string, _data: unknown) => {},
    },
  };
  markRoleComposition(agent, { role: "d", taskId });
  return agent;
}

async function v2Chain(service: KanbanService, repoDir: string, opts: {
  ptNeeded?: boolean;
  withSpecCard?: boolean;
  targetBranch?: string;
  withApprovedGap?: boolean;
}) {
  const artifacts = new MemoryExecutionArtifacts();
  service.setContractArtifactStore(artifacts);
  const policyBody: PolicyBody = {
    repo: { repoDir, commonGitDir: null, baselineSha: null, targetBranch: opts.targetBranch ?? "feature/contracts" },
    targets: [
      { id: "target-a", text: "Preserve behavior", mandatory: true },
      ...(opts.withApprovedGap ? [{ id: "gap-target", text: "Approved verification gap", mandatory: false }] : []),
    ],
    runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
    verificationRequirements: [
      { targetId: "target-a", layer: "unit", method: "automated", gapId: null },
      ...(opts.withApprovedGap ? [{ targetId: "gap-target", layer: "unit", method: "approved-gap" as const, gapId: "gap-approved" }] : []),
    ],
    exactFiles: ["tests/a.test.ts"],
    gaps: opts.withApprovedGap ? [{
      id: "gap-approved", targetIds: ["gap-target"], reason: "Temporary verification gap",
      alternatives: ["manual evidence"], remainingRisk: "DT must review the declared gap", environment: ["unit"],
    }] : [],
    featurePushRequired: false,
  };
  const policyRef = { id: "policy-a", revision: 1, digest: canonicalDigest(policyBody) };
  const policy = { ref: policyRef, body: policyBody, previous: null, sourceRefs: ["approval-a"] };
  const approval = {
    id: "approval-a", requestId: "approval-request-a", candidateDigest: policyRef.digest,
    context: { kind: "planning" as const, sessionId: "owner", repoDir },
    decision: "approved" as const, source: "userQuestions" as const, answeredAt: 1,
  };
  const admitted = approvedPolicyAdmission(policy, approval);
  await persistFixtureAcceptanceDecision(service, admitted.v2Admission, artifacts);
  const chain = await service.createChain({
    title: "v2 role prompt", ownerSessionId: "owner", workspaceDir: repoDir,
    executionContractVersion: 2,
    v2Admission: admitted.v2Admission,
    approvedPolicy: admitted.approvedPolicy,
  }, "human");
  if (opts.withSpecCard !== false) {
    const card = await service.createSpecCard(chain.id, {
      problem: "p", solution: "s", user_stories: [], impl_decisions: [],
      testing: "t", out_of_scope: "o",
    }, "human");
    await service.addSpecCardAttachment(card.id, {
      name: "approved repository", kind: "file-prefetch", ref: repoDir,
    }, "v");
    await service.approveSpecCard(card.id, "human");
  }
  const item: PlanBody["items"][number] = {
    id: "item-a", obligationIds: ["obligation-a"], targetIds: ["target-a"],
    method: "automated", layer: "unit", runner: "npm", argv: ["test", "--", "tests/a.test.ts"],
    cwd: ".", sourceRefs: ["tests/a.test.ts"],
    selection: { kind: "files", values: ["tests/a.test.ts"] },
    expectedAssertions: ["Preserves behavior"], evidenceRequirements: ["Complete report"],
    gapId: null,
  };
  const planBody: PlanBody = {
    policyRef,
    items: [item, ...(opts.withApprovedGap ? [{
      id: "item-gap", obligationIds: ["obligation-gap"], targetIds: ["gap-target"],
      method: "approved-gap" as const, layer: "unit" as const, runner: null, argv: [], cwd: ".",
      sourceRefs: ["tests/a.test.ts"], selection: { kind: "discovery" as const, values: [] },
      expectedAssertions: ["DT reviews the approved verification gap"],
      evidenceRequirements: ["Review approved gap"], gapId: "gap-approved",
    }] : [])],
    constraintEvidence: [], artifactRefs: [], bootstrap: [], dependencies: [],
  };
  const plan = await service.createTask({ chainId: chain.id, title: "P", assignee: "p", mode: "openspec" }, "v");
  await service.claimTask(plan.id, "system");
  const planRef = { id: "plan-" + plan.id, revision: 1, digest: canonicalDigest(planBody) };
  const ptNeeded = opts.ptNeeded === true;
  const riskReason = ptNeeded
    ? "The plan touches a shared contract and requires PT review."
    : "All six risks are clear and low-risk conditions hold.";
  await service.completeTask(plan.id, {
    summary: "plan ready",
    completedAt: Date.now(),
    metadata: {
      artifacts_path: join(repoDir, "openspec", "changes", "a"),
      pt_decision: { needed: ptNeeded, reason: riskReason },
      checklist_contract: {
        checklistContractVersion: 1 as const,
        artifactsPath: join(repoDir, "openspec", "changes", "a"),
        tasksPath: join(repoDir, "openspec", "changes", "a", "tasks.md"),
      },
      execution_plan: planBody,
      pt_risk: {
        policyRef,
        planRef,
        items: RISK_KEYS.map((key) => ({
          key,
          status: ptNeeded && key === "shared-contract" ? "hit" as const : "clear" as const,
          materialUnknown: false,
          basisRefs: [`fact-${key}`],
          reason: `${key} was checked against the approved scope`,
        })),
        lowRisk: {
          goalClear: true,
          localized: !ptNeeded,
          noSharedImpact: !ptNeeded,
          verificationSufficient: true,
          noImportantUnknown: true,
          reason: riskReason,
        },
      },
    },
  }, "p", { boundTaskId: plan.id });
  return { chain, plan, policyRef, planRef, planBody, artifacts };
}

describe("v2 role contract reaches the real model prompt (D, DT, W3)", () => {
  it("persists the D package assessment through completeTask and renders valid values; malformed values stay unknown", async () => {
    for (const testCase of [
      { label: "valid", assessment: { package_count: 3, basis: "three independently deployable implementation packages" }, expected: "declared package count=3; basis=three independently deployable implementation packages" },
      { label: "missing", assessment: undefined, expected: "declared package count=unknown; basis=unknown" },
      { label: "invalid", assessment: { package_count: "3", basis: "bad count type" }, expected: "declared package count=unknown; basis=unknown" },
    ]) {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "g25-package-assessment-")));
      const { repo, worktree } = createRegisteredFixtureRepo(root);

      const ctx = new Context();
      const shellCommands: string[] = [];
      let shellCalls = 0;
      ctx.provide("shell" as never, {
        resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
        execute: async (request: { command: string }) => {
          shellCommands.push(request.command);
          const red = shellCalls++ === 0;
          return {
            kill: () => true,
            result: async () => ({
              exitCode: red ? 1 : 0, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
              stdout: { text: red ? "AssertionError: expected the new assertion to fail before implementation" : "Tests: 1 passed", truncated: false },
              stderr: { text: "", truncated: false },
            }),
          };
        },
      } as never);
      const storage = join(root, "dsh");
      const config = Config({ storageDir: join(storage, "kanban"), contracts: { v2Admission: "acceptance" } } as KanbanConfig);
      const configProvider = new ConfigProvider(ctx, config, storage);
      const provider = new KanbanProvider(ctx, config, configProvider);
      try {
        const { chain, plan, planRef, artifacts } = await v2Chain(provider.service, repo, { targetBranch: "main" });
        provider.setContractArtifactStore(artifacts);
        expect(provider.service.snapshotSync().contracts?.active.get(chain.id)?.planRef).toEqual(planRef);
        const pEvents = provider.service.snapshotSync().events.filter(event => event.chainId === chain.id);
        expect(pEvents.map(event => event.kind)).toContain("contract/plan-adopted");
        const d = await provider.service.createTask({
          chainId: chain.id, title: `D ${testCase.label}`, assignee: "d", mode: "execute",
          body: `TARGET_REPO=${repo}`, parents: [plan.id],
        }, "v");
        const dt = await provider.service.createTask({
          chainId: chain.id, title: "DT", assignee: "dt", mode: "review-impl", parents: [d.id],
        }, "v");
        await provider.service.claimTask(d.id, "system");

        const redTool = buildContractTools({
          kanban: provider.service,
          getCaller: () => ({ actor: "d", boundTaskId: d.id }),
          executionFor: input => provider.contractExecutionForTool(input),
          createRequestId: () => `request-red-${testCase.label}`,
        }).find(tool => (tool as { name?: string }).name === "kanban_capture_tdd_red")!;
        const redResult = await invokeTool(redTool, {
          itemId: "item-a",
          selectedFiles: ["tests/a.test.ts"],
          failureExplanation: "The assertion should fail before implementation.",
        }, dToolAgent(d.id, worktree)) as { ok: true; value: { id: string; origin: string } };
        expect(redResult).toMatchObject({ ok: true, value: { origin: "red-capture" } });
        const redRun = provider.service.snapshotSync().contracts!.runs.get(redResult.value.id)!;
        expect([...provider.service.snapshotSync().contracts!.assessments.values()].find(value => value.runId === redRun.id)?.category).toBe("expected-red");

        writeFileSync(join(worktree, "tests", "a.test.ts"), "assert(true); // D delivery\n");
        createFixtureCommit(worktree, "feature/contracts", "D delivery", git(worktree, "rev-parse", "HEAD").trim());
        const completionTool = buildKanbanTools(provider.service, () => ({ actor: "d", boundTaskId: d.id }))
          .find(tool => (tool as { name?: string }).name === "kanban_complete")!;
        await invokeTool(completionTool, {
          taskId: d.id,
          summary: `D completed (${testCase.label})`,
          metadata: {
            changed_files: ["tests/a.test.ts"], commit_hash: git(worktree, "rev-parse", "HEAD").trim(), branch: "feature/contracts",
            worktree_dir: worktree,
            tdd: { items: [{ itemId: "item-a", redRunRef: redRun.id, analysisEvidenceRefs: ["tests/a.test.ts"], selectedFiles: ["tests/a.test.ts"] }] },
            ...(testCase.assessment === undefined ? {} : { package_assessment: testCase.assessment }),
          },
        });
        const state = provider.service.snapshotSync();
        expect(state.handoffs.get(d.id)?.metadata["delegation"]).toBeUndefined();
        expect(state.handoffs.get(d.id)?.metadata["package_assessment"]).toEqual(testCase.assessment);
        const greenRun = [...state.contracts!.runs.values()].find(run => run.taskId === d.id && run.origin === "d-gate");
        expect(greenRun).toBeDefined();
        const completedItem = ((state.handoffs.get(d.id)?.metadata["tdd"] as { items: Array<Record<string, unknown>> }).items)[0]!;
        expect(completedItem["greenRunRef"]).toBe(greenRun!.id);
        expect([...state.contracts!.assessments.values()].some(assessment => state.contracts!.runs.get(assessment.runId)?.taskId === d.id)).toBe(true);
        expect(state.events.filter(event => event.taskId === d.id).map(event => event.kind)).toEqual(expect.arrayContaining([
          "contract/run-requested", "contract/run-checkpoint", "contract/run-recorded", "task/completed",
        ]));
        expect(state.events.some(event => event.chainId === chain.id && event.kind === "contract/run-assessed")).toBe(true);
        expect(shellCommands).toEqual(["'test' '--' 'tests/a.test.ts'", "'test' '--' 'tests/a.test.ts'"]);
        const { agents, captured } = capturingAgents();
        await new AgentRunner(fakeCtx(agents) as never, provider.service, stubConfigProvider(), {} as never, undefined, OCR_AVAILABLE).runTask(dt.id);
        expect(captured[0]).toContain(testCase.expected);
        expect(captured[0]).toContain(`plan:${planRef.id}@${planRef.revision}:${planRef.digest}`);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it("rejects D completion when automated RED refs or analysis evidence are not bound", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "d-receiver-evidence-")));
    const { repo, worktree } = createRegisteredFixtureRepo(root);

    const ctx = new Context();
    const shellCommands: string[] = [];
    let shellCalls = 0;
    let shellOutput: "assertion" | "passed" = "assertion";
    ctx.provide("shell" as never, {
      resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
      execute: async (request: { command: string }) => {
        shellCommands.push(request.command);
        const output = shellOutput;
        shellCalls += 1;
        return {
          kill: () => true,
          result: async () => ({
            exitCode: output === "assertion" ? 1 : 0, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
            stdout: { text: output === "assertion" ? "AssertionError: expected red assertion" : "Tests: 1 passed", truncated: false },
            stderr: { text: "", truncated: false },
          }),
        };
      },
    } as never);
    const storage = join(root, "dsh");
    const config = Config({ storageDir: join(storage, "kanban"), contracts: { v2Admission: "acceptance" } } as KanbanConfig);
    const configProvider = new ConfigProvider(ctx, config, storage);
    const provider = new KanbanProvider(ctx, config, configProvider);
    try {
      const { chain, plan, artifacts } = await v2Chain(provider.service, repo, { targetBranch: "main" });
      provider.setContractArtifactStore(artifacts);
      let priorRedRunId: string | null = null;
      for (const invalid of [
        "missing-analysis", "nonexistent-red-run", "cross-task-red-run", "wrong-origin", "non-expected-red", "stale-plan-red-run",
      ] as const) {
        const d = await provider.service.createTask({
          chainId: chain.id, title: `D ${invalid}`, assignee: "d", mode: "execute",
          body: `TARGET_REPO=${repo}`, parents: [plan.id],
        }, "v");
        await provider.service.claimTask(d.id, "system");
        let wrongOriginRunId: string | null = null;
        if (invalid === "wrong-origin") {
          const active = provider.service.snapshotSync().contracts!.active.get(chain.id)!;
          const planRef = active.planRef!;
          const item = provider.service.snapshotSync().contracts!.plans.get(`${planRef.id}:${planRef.revision}`)!.body.items[0]!;
          shellOutput = "passed";
          const execution = await provider.contractExecutionForTool({
            taskId: d.id, sessionId: d.sessionId, agentCwd: worktree, action: "d-gate",
          });
          const gateResult = await execution.run({
            requestId: `request-gate-${invalid}`, chainId: chain.id, taskId: d.id,
            itemId: item.id, origin: "d-gate", expectedPolicyRef: active.policyRef,
            expectedPlanRef: planRef, selectedFiles: ["tests/a.test.ts"],
          }, new AbortController().signal);
          expect(gateResult.ok).toBe(true);
          wrongOriginRunId = gateResult.ok ? gateResult.value.id : null;
          expect(wrongOriginRunId).not.toBeNull();
          shellOutput = "assertion";
        }
        const redTool = buildContractTools({
          kanban: provider.service,
          getCaller: () => ({ actor: "d", boundTaskId: d.id }),
          executionFor: input => provider.contractExecutionForTool(input),
          createRequestId: () => `request-red-${invalid}`,
        }).find(tool => (tool as { name?: string }).name === "kanban_capture_tdd_red")!;
        if (invalid === "non-expected-red") shellOutput = "passed";
        const redResult = await invokeTool(redTool, {
          itemId: "item-a", selectedFiles: ["tests/a.test.ts"],
          failureExplanation: "The assertion should fail before implementation.",
        }, dToolAgent(d.id, worktree)) as { ok: true; value: { id: string } };
        const redRun = provider.service.snapshotSync().contracts!.runs.get(redResult.value.id)!;
        const redAssessment = [...provider.service.snapshotSync().contracts!.assessments.values()]
          .find(value => value.runId === redRun.id);
        if (invalid === "non-expected-red") {
          expect(redAssessment?.category).not.toBe("expected-red");
          shellOutput = "assertion";
        }
        if (invalid === "stale-plan-red-run") {
          const beforeRevision = provider.service.snapshotSync().contracts!;
          const oldRefs = beforeRevision.active.get(chain.id)!;
          const oldPlan = beforeRevision.plans.get(`${oldRefs.planRef!.id}:${oldRefs.planRef!.revision}`)!;
          const newPlanBody = { ...oldPlan.body };
          const newPlanRef = {
            id: oldRefs.planRef!.id, revision: oldRefs.planRef!.revision + 1,
            digest: canonicalDigest(newPlanBody),
          };
          const newPlan = {
            ref: newPlanRef, body: newPlanBody, previous: oldRefs.planRef, sourceRefs: oldPlan.sourceRefs,
          };
          const candidateId = `candidate-stale-plan-${d.id}`;
          const candidate = {
            id: candidateId,
            ref: { id: candidateId, revision: 1, digest: canonicalDigest({ candidateId, redRun: redRun.id }) },
            artifact: await artifacts.putJson({ candidateId, reason: "Adopt a revised plan after RED capture." }),
            requestingTaskId: d.id,
            policyRef: oldRefs.policyRef,
            planRef: oldRefs.planRef!,
            codeDigest: redRun.after.inputDigest,
          };
          await provider.service.requestRevision({
            taskId: d.id, candidate, reason: "The active plan changed after RED capture.",
          }, "d");
          const approval = {
            id: `approval-${candidateId}`, requestId: `revision:${candidateId}`,
            candidateDigest: candidate.ref.digest,
            context: {
              kind: "amendment" as const, chainId: chain.id, taskId: d.id,
              policyRef: oldRefs.policyRef, planRef: oldRefs.planRef!, codeDigest: redRun.after.inputDigest,
            },
            decision: "approved" as const, source: "userQuestions" as const, answeredAt: 1,
          };
          await provider.service.approveRevision({
            candidateId, approval,
            policy: beforeRevision.policies.get(`${oldRefs.policyRef.id}:${oldRefs.policyRef.revision}`)!,
            plan: newPlan,
          });
          await provider.service.claimTask(d.id, "system");
          expect(provider.service.snapshotSync().contracts!.active.get(chain.id)?.planRef).toEqual(newPlanRef);
        }
        const redRunId = invalid === "wrong-origin"
          ? wrongOriginRunId!
          : invalid === "nonexistent-red-run"
          ? "run:not-present"
          : invalid === "cross-task-red-run" ? priorRedRunId! : redResult.value.id;
        if (invalid === "missing-analysis") priorRedRunId = redResult.value.id;
        writeFileSync(join(worktree, "tests", "a.test.ts"), `assert(true); // ${invalid} delivery\n`);
        createFixtureCommit(worktree, "feature/contracts", `${invalid} delivery`, git(worktree, "rev-parse", "HEAD").trim());
        const completionTool = buildKanbanTools(provider.service, () => ({ actor: "d", boundTaskId: d.id }))
          .find(tool => (tool as { name?: string }).name === "kanban_complete")!;
        const metadata = {
          changed_files: ["tests/a.test.ts"], commit_hash: git(worktree, "rev-parse", "HEAD").trim(),
          branch: "feature/contracts", worktree_dir: worktree,
          tdd: { items: [{
            itemId: "item-a", redRunRef: redRunId, selectedFiles: ["tests/a.test.ts"],
            ...(invalid === "missing-analysis" ? {} : { analysisEvidenceRefs: ["tests/a.test.ts"] }),
          }] },
        };

        await expect(invokeTool(completionTool, {
          taskId: d.id, summary: `D invalid ${invalid}`, metadata,
        })).rejects.toThrow(invalid === "missing-analysis" ? /analysisEvidenceRefs/ : /redRunRef/);
        const state = provider.service.snapshotSync();
        const evidenceEvent = invalid === "missing-analysis" ? "task/completion-rejected" : "task/blocked";
        expect(state.events.some(event => event.taskId === d.id && event.kind === evidenceEvent)).toBe(true);
        expect(state.events.some(event => event.taskId === d.id && event.kind === "task/completed")).toBe(false);
        expect(state.contracts!.runs.size).toBeGreaterThan(0);
        expect([...state.contracts!.runs.values()].filter(run => run.taskId === d.id && run.origin === "d-gate")).toHaveLength(invalid === "wrong-origin" ? 1 : 0);
        expect(state.contracts!.failureLedger.size).toBe(0);
      }
      expect(shellCommands).toHaveLength(7);
      expect(shellCommands.every(command => command === "'test' '--' 'tests/a.test.ts'")).toBe(true);
      expect(shellCalls).toBeGreaterThanOrEqual(7); // RED captures only, plus the wrong-origin persisted GREEN run; refusals start no new D GREEN.
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("sends the persisted D delivery evidence and DT review duties to a DT first-card followup", async () => {
    const fixture = await reviewCompletionFixture({ claimDt: false });
    fixtures.push(fixture);
    const { chainId, dt, d, service, codeDigest, planRef, policyRef, worktreeDir } = fixture;
    const { agents, captured } = capturingAgents();
    const runner = new AgentRunner(
      fakeCtx(agents) as never,
      service,
      stubConfigProvider(),
      {} as never,
      undefined,
      OCR_AVAILABLE,
    );
    await runner.runTask(dt.id);

    expect(captured).toHaveLength(1);
    const prompt = captured[0]!;
    expect(prompt).toContain(`role=dt; kernel=dt; phase=dt; chainId=${chainId}; taskId=${dt.id}; contractVersion=v2; scenario=首卡`);
    expect(prompt).toContain("## 本轮任务");
    expect(prompt).toContain("## 依据与边界");
    expect(prompt).toContain("## 交付与受阻处理");
    expect(prompt).toContain("DT package assessment check");
    expect(prompt).toContain("declared package count=unknown");
    expect(prompt).toContain("verify package count from the current plan and implementation evidence");
    expect(prompt).not.toMatch(/declared package count=\d+; basis=unknown/);
    expect(prompt).toContain("- exact output schema:");
    expect(prompt).toContain("review_evidence");
    expect(prompt).toContain("reviewMode");
    expect(prompt).toContain(d.id);
    expect(prompt).toContain(planRef.id);
    expect(prompt).toContain(policyRef.id);
    expect(prompt).toContain(codeDigest);
    expect(prompt).toContain(worktreeDir);
    expect(prompt).toContain("needs-evidence");
    expect(prompt).toContain("method-revision-required");
    expect(prompt).not.toContain("## Legacy execution contract");
    expect(prompt).not.toContain("## Legacy execution duties");
  });

  it("sends the approved repository and branch to a D first-card followup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-role-d-first-"));
    const repo = mkdtempSync(join(tmpdir(), "v2-role-d-repo-"));
    try {
      const service = new KanbanService(
        new FileEventStore(dir), undefined,
        new FileEventStore<never>(join(dir, "planning")),
        (review, state) => resolveReviewDeliveryContext(state, review, "dt"),
        () => "acceptance",
      );
      const { chain, policyRef } = await v2Chain(service, repo, {});
      const d = await service.createTask({
        chainId: chain.id, title: "D first card", assignee: "d", mode: "execute",
        body: `TARGET_REPO=${repo}`,
        parents: [chain.id],
      }, "v");
      const { agents, captured } = capturingAgents();
      const runner = new AgentRunner(
        fakeCtx(agents) as never,
        service,
        stubConfigProvider(),
        {} as never,
      );
      await runner.runTask(d.id);

      expect(captured).toHaveLength(1);
      const prompt = captured[0]!;
      expect(prompt).toContain(`role=d; kernel=d; phase=d; chainId=${chain.id}; taskId=${d.id}; contractVersion=v2; scenario=首卡`);
      expect(prompt).toContain("## 本轮任务");
      expect(prompt).toContain("## 依据与边界");
      expect(prompt).toContain("## 交付与受阻处理");
      expect(prompt).toContain(repo);
      expect(prompt).toContain("feature/contracts");
      expect(prompt).toContain(policyRef.digest);
      expect(prompt).toContain("- exact output schema:");
      expect(prompt).toContain("changed_files");
      expect(prompt).toContain("commit_hash");
      expect(prompt).toContain("worktree_dir");
      expect(prompt).toContain("tdd");
      expect(prompt).toContain("execution-evidence-unavailable");
      expect(prompt).not.toContain("## Legacy execution contract");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("sends the publication fail-closed view to a W3 first-card followup", async () => {
    // W3 creation requires a final D that carries a real accepted delivery
    // review, so the fixture completes a genuine DT review through the
    // production completion path before the W3 card can exist.
    const fixture = await reviewCompletionFixture();
    fixtures.push(fixture);
    const { chainId, d, dt, service } = fixture;
    await service.completeTask(dt.id, fixture.accepted(), "dt", { boundTaskId: dt.id });
    const w3 = await service.createTask({
      chainId, title: "W3 publish", assignee: "w", mode: "kb",
    }, "v");
    expect(w3.parents).toEqual([d.id]);
    const { agents, captured } = capturingAgents();
    const runner = new AgentRunner(
      fakeCtx(agents) as never,
      service,
      stubConfigProvider(),
      {} as never,
    );
    await runner.runTask(w3.id);

    expect(captured).toHaveLength(1);
    const prompt = captured[0]!;
    expect(prompt).toContain(`role=w3; kernel=w; phase=w3; chainId=${chainId}; taskId=${w3.id}; contractVersion=v2; scenario=首卡`);
    expect(prompt).toContain("## 本轮任务");
    expect(prompt).toContain("## 依据与边界");
    expect(prompt).toContain("## 交付与受阻处理");
    expect(prompt).toContain("publicationCheckpoint=missing");
    expect(prompt).toContain("publication-blocked");
    expect(prompt).toContain(`acceptedReview=review:${dt.id}`);
    expect(prompt).toContain("- exact output schema:");
    expect(prompt).not.toContain("## Legacy execution contract");
  });

  it("sends the rejected delivery issues and the rework D to a DT rework followup", async () => {
    // The rework DT card is a new card whose parent is the rework D, not the
    // rejected root D. The prompt must carry the open issues of the failed
    // review and bind the rework delivery as the current review target.
    const root = realpathSync(mkdtempSync(join(tmpdir(), "v2-dt-rework-prompt-")));
    const dir = join(root, "dsh");
    const { repo, worktree } = createRegisteredFixtureRepo(root);
    const ctx = new Context();
    let greenCalls = 0;
    ctx.provide("shell" as never, {
      resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
      execute: async () => {
        greenCalls += 1;
        return {
          kill: () => true,
          result: async () => ({
            exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
            stdout: { text: "Tests: 1 passed", truncated: false },
            stderr: { text: "", truncated: false },
          }),
        };
      },
    } as never);
    const config = Config({ storageDir: join(dir, "kanban"), contracts: { v2Admission: "acceptance" } } as KanbanConfig);
    const configProvider = new ConfigProvider(ctx, config, dir);
    const provider = new KanbanProvider(ctx, config, configProvider);
    const service = provider.service;
    try {
      const { chain, plan, planRef, artifacts } = await v2Chain(service, repo, {
        targetBranch: "main", withApprovedGap: true,
      });
      provider.setContractArtifactStore(artifacts);
      const chainId = chain.id;
      const d = await service.createTask({
        chainId, title: "D delivery", assignee: "d", mode: "execute",
        body: `TARGET_REPO=${repo}`, parents: [plan.id],
      }, "v");
      const dt = await service.createTask({
        chainId, title: "DT review", assignee: "dt", mode: "review-impl", parents: [d.id],
      }, "v");
      const issue = {
        severity: "high" as const, title: "repair required", detail: "repair the rejected delivery",
        location: "tests/a.test.ts", basis: "approved target target-a", problem: "delivery was rejected",
        refs: ["target-a"], resolved: false,
      };
      const completeD = async (taskId: string, title: string) => {
        await service.claimTask(taskId, "system");
        const redRunId = await captureProductionRed(service, taskId, worktree, artifacts);
        writeFileSync(join(worktree, "tests", "a.test.ts"), `assert(true); // ${title}\n`);
        const branch = git(worktree, "branch", "--show-current").trim();
        const commitHash = createFixtureCommit(worktree, branch, title, git(worktree, "rev-parse", "HEAD").trim());
        const completionTool = buildKanbanTools(service, () => ({ actor: "d", boundTaskId: taskId }))
          .find(tool => (tool as { name?: string }).name === "kanban_complete")!;
        await invokeTool(completionTool, {
          taskId, summary: title,
          metadata: {
            changed_files: ["tests/a.test.ts"], commit_hash: commitHash, branch, worktree_dir: worktree,
            tdd: { items: [
              {
                itemId: "item-a", selectedFiles: ["tests/a.test.ts"],
                analysisEvidenceRefs: ["tests/a.test.ts# assertion inspected before implementation"], redRunRef: redRunId,
              },
              { itemId: "item-gap", selectedFiles: [], analysisEvidenceRefs: ["approved-gap:gap-approved"] },
            ] },
          },
        });
        const delivered = service.snapshotSync().handoffs.get(taskId)!;
        const completedItems = (delivered.metadata["tdd"] as { items: Array<Record<string, unknown>> }).items;
        const greenRunRef = completedItems.find(value => value["itemId"] === "item-a")?.["greenRunRef"];
        expect(typeof greenRunRef).toBe("string");
        return service.snapshotSync().contracts!.runs.get(greenRunRef as string)!;
      };

      const rootGreen = await completeD(d.id, "root D delivery");
      const rootAssessment = [...service.snapshotSync().contracts!.assessments.values()]
        .find(value => value.runId === rootGreen.id)!;
      const reviewEvidenceRefs = [`run:${rootGreen.id}`, rootAssessment.id];
      await service.claimTask(dt.id, "system");
      await service.completeTask(dt.id, {
        summary: "DT rejected the root D delivery", completedAt: Date.now(),
        metadata: {
          review_evidence: {
            target: {
              kind: "delivery", taskId: d.id, policyRef: rootGreen.policyRef,
              planRef: rootGreen.planRef, codeDigest: rootGreen.after.inputDigest,
            },
            verdict: "fail", acceptance: "rejected", evidenceRefs: reviewEvidenceRefs,
            gaps: ["gap-approved"], issues: [issue],
          },
          reviewMode: { actual: "managed", engineStatus: "completed", evidenceRefs: reviewEvidenceRefs },
        },
      }, "dt", { boundTaskId: dt.id });
      expect(service.snapshotSync().contracts!.reviews.get(dt.id)?.reasonKind).toBe("implementation-failure");
      await service.recordReview(dt.id, d.id, { verdict: "fail", issues: [issue] }, "system");
      const cycle = await service.createReworkCycle({
        sourceTaskId: d.id, reviewTaskId: dt.id, reason: "repair the rejected delivery", issues: [issue],
        followup: { title: "DT re-review", assignee: "dt", mode: "review-impl", body: "review the rework D" },
      }, "system");
      expect(cycle).not.toBeNull();
      const reworkD = cycle!.rework;
      const reviewDt = cycle!.review;
      expect(reworkD).toMatchObject({ reworkOfTaskId: d.id, assignee: "d", mode: "execute" });
      expect(reviewDt).toMatchObject({ parents: [reworkD.id], assignee: "dt", mode: "review-impl" });
      const reworkGreen = await completeD(reworkD.id, "rework D delivery");

      const { agents, captured } = capturingAgents();
      const runner = new AgentRunner(fakeCtx(agents) as never, service, stubConfigProvider(), {} as never, undefined, OCR_AVAILABLE);
      await runner.runTask(reviewDt.id);

      expect(captured).toHaveLength(1);
      const prompt = captured[0]!;
      expect(prompt).toContain(`role=dt; kernel=dt; phase=dt; chainId=${chainId}; taskId=${reviewDt.id}; contractVersion=v2; scenario=返工`);
      expect(prompt).toContain("## 本轮任务");
      expect(prompt).toContain("## 依据与边界");
      expect(prompt).toContain("## 交付与受阻处理");
      expect(prompt).toContain(`currentTarget.taskId=${reworkD.id}`);
      expect(prompt).toContain(reworkGreen.after.inputDigest);
      expect(prompt).toContain(planRef.id);
      expect(prompt).toContain(service.snapshotSync().contracts!.active.get(chainId)!.policyRef.id);
      expect(prompt).toContain("repair required");
      expect(prompt).not.toContain("## Legacy execution contract");
      expect(greenCalls).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("sends the pending publication checkpoint and the user recovery direction to a W3 resume followup", async () => {
    // A W3 that was already claimed and then blocked is a resume, not a first
    // card. The pending publication checkpoint is the durable fact that says
    // a write may already exist, so the prompt has to carry its step.
    const fixture = await reviewCompletionFixture();
    fixtures.push(fixture);
    const { chainId, d, dt, service, planRef, policyRef } = fixture;
    await service.completeTask(dt.id, fixture.accepted(), "dt", { boundTaskId: dt.id });
    const w3 = await service.createTask({
      chainId, title: "W3 publish", assignee: "w", mode: "kb",
    }, "v");
    await service.claimTask(w3.id, "system");
    const contentDigest = "e".repeat(64);
    await service.appendContractEvent({
      type: "contract/publication-checkpoint",
      chainId,
      publication: {
        requestId: "publication-request-w3",
        taskId: w3.id,
        phase: "w3",
        sourceRefs: [planRef],
        pagePath: "projects/repo/ch_chain/t_task.md",
        contentDigest,
        step: "requested",
        result: null,
      },
    }, w3.id);
    await service.blockTask(w3.id, "wiki_write interrupted: publication result is unknown", "system");
    await service.comment(w3.id, "Read the original page before writing again.", "human");
    await service.unblockTask(w3.id, "Human approved resuming the publication.", "human");

    const { agents, captured } = capturingAgents();
    const runner = new AgentRunner(
      fakeCtx(agents) as never,
      service,
      stubConfigProvider(),
      {} as never,
    );
    await runner.runTask(w3.id);

    expect(captured).toHaveLength(1);
    const prompt = captured[0]!;
    expect(prompt).toContain(`role=w3; kernel=w; phase=w3; chainId=${chainId}; taskId=${w3.id}; contractVersion=v2; scenario=续跑`);
    expect(prompt).toContain("## 本轮任务");
    expect(prompt).toContain("## 依据与边界");
    expect(prompt).toContain("## 交付与受阻处理");
    // The pending checkpoint is bound, so the W3 does not publish blind.
    expect(prompt).toContain(`publicationCheckpoint=requested:${contentDigest}`);
    expect(prompt).toContain("Read the original page before writing again.");
    expect(prompt).toContain("publication-blocked");
    expect(prompt).toContain("pagePath=projects/repo/ch_chain/t_task.md");
    expect(prompt).not.toContain("## Legacy execution contract");
  });

  it("sends the rejected delivery issues and the active plan to a D rework followup", async () => {
    // The rework D card is the only executor of the fix. It must see the
    // open issues of the failed DT review, the still-active plan it has to
    // implement, and the environment it works in.
    const root = realpathSync(mkdtempSync(join(tmpdir(), "v2-role-d-rework-")));
    const dir = join(root, "dsh");
    const { repo } = createRegisteredFixtureRepo(root);
    const worktree = join(root, "task-feature");
    const taskBranch = "feature/d-rework";
    git(repo, "worktree", "add", "-b", taskBranch, worktree, "feature/contracts");
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")),
      (review, state) => resolveReviewDeliveryContext(state, review, "dt"),
      () => "acceptance",
    );
    const { chain, plan, artifacts } = await v2Chain(service, repo, {
      targetBranch: "feature/contracts", withApprovedGap: true,
    });
    service.setContractArtifactStore(artifacts);
    const chainId = chain.id;
    const d = await service.createTask({
      chainId, title: "D delivery", assignee: "d", mode: "execute",
      body: `TARGET_REPO=${repo}`,
      parents: [plan.id],
    }, "v");
    const dt = await service.createTask({
      chainId, title: "DT review", assignee: "dt", mode: "review-impl", parents: [d.id],
    }, "v");
    await service.claimTask(d.id, "system");
    const active = service.snapshotSync().contracts!.active.get(chainId)!;
    const planItems = service.snapshotSync().contracts!.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!.body.items;
    expect(planItems.map(({ id, method }) => [id, method])).toEqual([
      ["item-a", "automated"], ["item-gap", "approved-gap"],
    ]);
    const item = planItems[0]!;
    const redRunId = await captureProductionRed(service, d.id, worktree);
    const redRun = service.snapshotSync().contracts!.runs.get(redRunId)!;
    expect(redRun).toMatchObject({
      taskId: d.id, chainId, itemId: item.id, sessionId: d.sessionId, origin: "red-capture",
      policyRef: active.policyRef, planRef: active.planRef,
      before: { branch: taskBranch, worktreeDir: worktree },
      after: { branch: taskBranch, worktreeDir: worktree },
    });
    writeFileSync(join(worktree, "tests", "a.test.ts"), "assert(true); // D delivery\n");
    const commitHash = createFixtureCommit(worktree, taskBranch, "D delivery", git(worktree, "rev-parse", "HEAD").trim());
    const greenRun = await executeProductionGreen(service, d.id, worktree, artifacts, `request-green-${d.id}`);
    const runId = greenRun.id;
    const assessment = [...service.snapshotSync().contracts!.assessments.values()]
      .find(value => value.runId === runId)!;
    service.setGateV2Hook(async () => {
      const currentRun = service.snapshotSync().contracts!.runs.get(runId)!;
      return {
        run: currentRun,
        outcome: {
          kind: "ready-for-dt" as const, runRefs: [runId], semanticUnknowns: [],
          completionGuard: async guard => guard.runRefs.length === 1 && guard.runRefs[0] === runId,
        },
      };
    });
    const completionTool = buildKanbanTools(service, () => ({ actor: "d", boundTaskId: d.id }))
      .find(tool => (tool as { name?: string }).name === "kanban_complete")!;
    await invokeTool(completionTool, {
      taskId: d.id, summary: "delivery completed",
      metadata: {
        changed_files: item.selection.values, commit_hash: commitHash, branch: taskBranch, worktree_dir: worktree,
        tdd: { items: [
          {
            itemId: item.id, selectedFiles: item.selection.values,
            analysisEvidenceRefs: ["tests/a.test.ts# assertion inspected before implementation"], redRunRef: redRunId,
          },
          { itemId: "item-gap", selectedFiles: [], analysisEvidenceRefs: ["approved-gap:gap-approved"] },
        ] },
      },
    });
    const deliveredItems = (service.snapshotSync().handoffs.get(d.id)!.metadata["tdd"] as {
      items: Array<Record<string, unknown>>;
    }).items;
    expect(deliveredItems).toMatchObject([
      { itemId: "item-a", redRunRef: redRunId, greenRunRef: runId },
      { itemId: "item-gap", selectedFiles: [], analysisEvidenceRefs: ["approved-gap:gap-approved"] },
    ]);
    expect(deliveredItems[1]).not.toHaveProperty("greenRunRef");
    const issue = {
      severity: "high" as const,
      title: "repair required",
      detail: "repair the rejected delivery",
      location: "tests/a.test.ts",
      basis: "approved target target-a",
      problem: "delivery was rejected",
      refs: ["target-a"],
      resolved: false,
    };
    const failed = {
      summary: "DT review",
      completedAt: 4,
      metadata: {
        review_evidence: {
          target: {
            kind: "delivery" as const, taskId: d.id,
            policyRef: active.policyRef, planRef: active.planRef!,
            codeDigest: greenRun.after.inputDigest,
          },
          verdict: "fail" as const,
          acceptance: "rejected" as const,
          evidenceRefs: [`run:${runId}`, assessment.id],
          gaps: ["gap-approved"],
          issues: [issue],
        },
        reviewMode: {
          actual: "managed" as const, engineStatus: "completed" as const,
          evidenceRefs: [`run:${runId}`, assessment.id],
        },
      },
    };
    await service.claimTask(dt.id, "system");
    await service.completeTask(dt.id, failed, "dt", { boundTaskId: dt.id });
    await service.recordReview(dt.id, d.id, { verdict: "fail", issues: [issue] }, "system");
    const cycle = await service.createReworkCycle({
      sourceTaskId: d.id,
      reviewTaskId: dt.id,
      reason: "repair the rejected delivery",
      issues: [issue],
      followup: { title: "DT re-review", assignee: "dt", mode: "review-impl", body: "review the rework D" },
    }, "system");
    expect(cycle).not.toBeNull();
    const reworkD = cycle!.rework;
    expect(reworkD).toMatchObject({
      reworkOfTaskId: d.id,
      reworkReviewTaskId: dt.id,
      assignee: "d",
      mode: "execute",
    });

    const { agents, captured } = capturingAgents();
    const runner = new AgentRunner(
      fakeCtx(agents) as never,
      service,
      stubConfigProvider(),
      {} as never,
    );
    await runner.runTask(reworkD.id);

    expect(captured).toHaveLength(1);
    const prompt = captured[0]!;
    expect(prompt).toContain(`role=d; kernel=d; phase=d; chainId=${chainId}; taskId=${reworkD.id}; contractVersion=v2; scenario=返工`);
    expect(prompt).toContain("## 本轮任务");
    expect(prompt).toContain("## 依据与边界");
    expect(prompt).toContain("## 交付与受阻处理");
    // The failed review's open issue is the repair duty.
    expect(prompt).toContain("repair required");
    expect(prompt).toContain("location=tests/a.test.ts");
    // The rework implements the same active plan version.
    expect(prompt).toMatch(/activePlan=plan-[^@]+@1:[0-9a-f]{64}/);
    expect(prompt).toContain("repoDir=");
    expect(prompt).toContain("targetBranch=feature/contracts");
    expect(prompt).toContain("- exact output schema:");
    expect(prompt).not.toContain("## Legacy execution contract");
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  it("sends the user recovery direction to a D resume followup", async () => {
    // A D card that was claimed and then blocked is resumed on the same card.
    // The resumed prompt has to carry the user's own words and the block
    // reason, not just the task title.
    const dir = mkdtempSync(join(tmpdir(), "v2-role-d-resume-"));
    const repo = mkdtempSync(join(tmpdir(), "v2-role-d-resume-repo-"));
    try {
      const service = new KanbanService(
        new FileEventStore(dir), undefined,
        new FileEventStore<never>(join(dir, "planning")),
        (review, state) => resolveReviewDeliveryContext(state, review, "dt"),
        () => "acceptance",
      );
      const { chain, plan } = await v2Chain(service, repo, {});
      const d = await service.createTask({
        chainId: chain.id, title: "D resume card", assignee: "d", mode: "execute",
        body: `TARGET_REPO=${repo}`,
        parents: [plan.id],
      }, "v");
      await service.claimTask(d.id, "system");
      await service.blockTask(d.id, "execution interrupted: the worktree was moved", "system");
      await service.comment(d.id, "Keep the existing worktree; do not recreate it.", "human");
      await service.unblockTask(d.id, "Human approved resuming from the saved D phase.", "human");

      const { agents, captured } = capturingAgents();
      const runner = new AgentRunner(
        fakeCtx(agents) as never,
        service,
        stubConfigProvider(),
        {} as never,
      );
      await runner.runTask(d.id);

      expect(captured).toHaveLength(1);
      const prompt = captured[0]!;
      expect(prompt).toContain(`role=d; kernel=d; phase=d; chainId=${chain.id}; taskId=${d.id}; contractVersion=v2; scenario=续跑`);
      expect(prompt).toContain("## 本轮任务");
      expect(prompt).toContain("Keep the existing worktree; do not recreate it.");
      // The block reason and the unblock decision are separate facts.
      expect(prompt).toContain("- 阻塞原因=execution interrupted: the worktree was moved");
      expect(prompt).toContain("- 解阻记录=Human approved resuming from the saved D phase.");
      expect(prompt).toContain("nextAction=");
      expect(prompt).toContain("- exact output schema:");
      expect(prompt).not.toContain("## Legacy execution contract");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("sends the user recovery direction to a DT resume followup", async () => {
    // A DT card that was blocked and released by a human resumes on the same
    // card and has to see both the block reason and the human direction.
    const fixture = await reviewCompletionFixture({ claimDt: false });
    fixtures.push(fixture);
    const { chainId, dt, service } = fixture;
    await service.claimTask(dt.id, "system");
    await service.blockTask(dt.id, "review-tool-unavailable: ocr was not installed", "system");
    await service.comment(dt.id, "ocr is installed now; continue the same review.", "human");
    await service.unblockTask(dt.id, "Human approved resuming the DT review.", "human");

    const { agents, captured } = capturingAgents();
    const runner = new AgentRunner(
      fakeCtx(agents) as never,
      service,
      stubConfigProvider(),
      {} as never,
      undefined,
      OCR_AVAILABLE,
    );
    await runner.runTask(dt.id);

    expect(captured).toHaveLength(1);
    const prompt = captured[0]!;
    expect(prompt).toContain(`role=dt; kernel=dt; phase=dt; chainId=${chainId}; taskId=${dt.id}; contractVersion=v2; scenario=续跑`);
    expect(prompt).toContain("## 本轮任务");
    expect(prompt).toContain("ocr is installed now; continue the same review.");
      expect(prompt).toContain("- 阻塞原因=review-tool-unavailable: ocr was not installed");
      expect(prompt).toContain("- 解阻记录=Human approved resuming the DT review.");
    expect(prompt).toContain("nextAction=");
    expect(prompt).toContain("- exact output schema:");
    expect(prompt).not.toContain("## Legacy execution contract");
  });
});
