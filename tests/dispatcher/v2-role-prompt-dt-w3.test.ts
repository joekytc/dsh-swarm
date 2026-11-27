import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { Config, type KanbanConfig } from "../../src/config.js";
import { FileEventStore } from "../../src/domain/event-store.js";
import { KanbanService } from "../../src/domain/kanban-service.js";
import { project } from "../../src/domain/projection.js";
import { AgentRunner } from "../../src/dispatcher/agent-runner.js";
import { buildContext } from "../../src/dispatcher/task-context.js";
import { markRoleComposition } from "../../src/dispatcher/session-identity.js";
import { ConfigProvider } from "../../src/services/config-provider.js";
import { createContractProductionExecution } from "../../src/services/contract-production.js";
import { prepareDeliveryWorktree } from "../../src/services/delivery-worktree.js";
import { KanbanProvider } from "../../src/services/kanban-provider.js";
import { runtimeControlFor } from "../../src/services/runtime-control.js";
import { bindRuntimeIdentity } from "../../src/services/runtime-identity-binding.js";
import { recheckOcrBlock } from "../../src/services/ocr-block-recheck.js";
import { buildContractTools } from "../../src/tools/contract-tools.js";
import { buildKanbanTools } from "../../src/tools/kanban-tools.js";
import { resolveReviewDeliveryContext } from "../../src/dispatcher/contract-view.js";
import { parseContractBody } from "../../src/dispatcher/contract-body-render.js";
import type { KanbanEvent, Role, Task, TaskMode } from "../../src/domain/types.js";
import { canonicalDigest, type PlanBody, type PolicyBody } from "../../src/domain/execution-contract.js";
import { approvedPolicyAdmission, persistFixtureAcceptanceDecision } from "../helpers/v2-admission-fixture.js";
import { MemoryExecutionArtifacts } from "../helpers/contract-execution-fixture.js";
import { reviewCompletionFixture, type ReviewCompletionFixture } from "../helpers/contract-review-completion-fixture.js";
import { quiescenceHostStub } from '../helpers/v2-admission-fixture.js';

/** Controlled checklist projection; no service or persisted events are mutated. */
function withControlledChecklist(state: ReturnType<KanbanService["snapshotSync"]>, chainId: string) {
  const chain = state.chains.get(chainId)!;
  const p = [...state.tasks.values()].find(task => task.chainId === chainId && task.assignee === "p" && task.mode === "openspec" && task.status === "done")!;
  if (!p) throw new Error("fixture requires completed P");
  const handoff = state.handoffs.get(p.id)!;
  if (!handoff) throw new Error("fixture requires P handoff");
  const artifactsPath = "/approved/repo/openspec/changes/a";
  const tasksPath = artifactsPath + "/tasks.md";
  const chains = new Map(state.chains); chains.set(chainId, { ...chain, checklistContractVersion: 1 });
  const handoffs = new Map(state.handoffs); handoffs.set(p.id, { ...handoff, metadata: { ...handoff.metadata, checklist_contract: { checklistContractVersion: 1, artifactsPath, tasksPath } } });
  return { state: { ...state, chains, handoffs }, artifactsPath, tasksPath };
}

const RISK_KEYS = [
  "security-data", "shared-contract", "state-concurrency",
  "runtime-impact", "unit-coupling", "verification",
] as const;

const fixtures: ReviewCompletionFixture[] = [];

/** Seed V2 phase facts for prompt/gate tests; admission behavior is tested separately. */
async function seedV2TaskFact(service: KanbanService, input: {
  chainId: string; title: string; assignee: Role; mode: TaskMode; parents?: string[]; body?: string; status?: Task['status'];
}): Promise<Task> {
  const chain = service.snapshotSync().chains.get(input.chainId);
  if (!chain || chain.executionContractVersion !== 2) throw new Error('fixture requires a V2 chain');
  const taskId = `fixture-${randomUUID()}`;
  const task: Task = {
    id: taskId, chainId: input.chainId, title: input.title, body: input.body ?? '',
    assignee: input.assignee, status: input.status ?? 'todo', mode: input.mode, priority: 1,
    parents: input.parents ?? [], children: [], createdBy: 'v', attempts: 0, heartbeats: [],
    sessionId: `kbn-${taskId}`, reworkOfTaskId: null, resumeSessionId: null,
    reviewAttempt: 0, reviewStatus: 'not-required', capabilities: chain.capabilities ?? null,
  };
  const emit = (service as unknown as { emit(event: Omit<KanbanEvent, 'seq'>): Promise<KanbanEvent> }).emit.bind(service);
  await emit({ chainId: task.chainId, taskId: task.id, kind: 'task/created', payload: { ...task }, author: 'v', at: Date.now() });
  if (chain.rootTaskId === null) {
    await emit({ chainId: input.chainId, taskId: task.id, kind: 'chain/root-task-set', payload: { rootTaskId: task.id }, author: 'v', at: Date.now() });
  }
  return task;
}

beforeEach(() => { sessionAdmissionProcessIdentity.enabled = true; });
afterEach(async () => {
  sessionAdmissionProcessIdentity.enabled = false;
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

const sessionAdmissionProcessIdentity = vi.hoisted(() => ({ enabled: false }));
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: (file: string, args: string[], options: Record<string, unknown>) => {
      if (sessionAdmissionProcessIdentity.enabled && file === "/bin/ps"
        && args[0] === "-p" && args[1] === String(process.pid)
        && args[2] === "-o" && args[3] === "lstart=") {
        return "Wed Nov 25 00:00:00 2026";
      }
      return actual.execFileSync(file, args, options as never);
    },
  };
});

const stubConfigProvider = (cfg: unknown = {}) => ({ getEffective: () => cfg }) as never;

async function reservePromptRuntime(service: KanbanService, taskId: string) {
  const state = service.snapshotSync();
  const task = state.tasks.get(taskId);
  if (!task) throw new Error(`prompt fixture cannot find task ${taskId}`);
  const target = { kind: 'task' as const, chainId: task.chainId, taskId };
  const targetKey = JSON.stringify(['task', task.chainId, taskId]);
  const current = state.runtime.currentByTarget.get(targetKey);
  if (current?.interruptionId) {
    const continuation = await runtimeControlFor(service).continueFromBoard({
      requestId: `prompt-continue-${taskId}-${current.interruptionId}`,
      target,
      expectedInterruptionId: current.interruptionId,
    }, quiescenceHostStub());
    if (!continuation.ok) throw new Error(`prompt fixture continuation failed: ${continuation.code}: ${continuation.detail}`);
    return service.reserveRuntimeAttempt(target, continuation.roundId);
  }
  const active = [...state.runtime.attempts.values()].find(attempt =>
    attempt.identity.target.kind === 'task'
    && attempt.identity.target.chainId === task.chainId
    && attempt.identity.target.taskId === taskId
    && attempt.identity.roundId === current?.roundId
    && (attempt.status === 'reserved' || attempt.status === 'active'));
  if (active) return active.identity;
  const round = await service.openRuntimeRound(target);
  return service.reserveRuntimeAttempt(target, round.id);
}

function capturingAgents(onCreate?: (options: { sessionId?: string; meta?: { cwd?: string } }) => void): { agents: { create: ReturnType<typeof vi.fn>; resume: ReturnType<typeof vi.fn> }; captured: string[] } {
  const captured: string[] = [];
  const sessions = new Map<string, string>();
  const toolDefs = new Map<string, { name?: string }>();
  const makeAgent = async (options: { setup?: (ctx: unknown, agent: unknown) => Promise<void> }) => {
    const pending: Promise<void>[] = [];
    const followup = vi.fn((msg: unknown) => {
      const text = (msg as { content?: Array<{ type: string; text: string }> })?.content?.[0]?.text ?? "";
      captured.push(text);
      pending.push(Promise.resolve());
    });
    const whenIdle = vi.fn(async () => { await Promise.all(pending); });
    const agent: FakeAgent = { followup, whenIdle, session: mockSession([]) };
    const agentCtx = {
      get: (name: string) => name === "agentPresets" ? { mount: async () => {} } : undefined,
      tools: {
        register: (def: { name?: string }) => { if (def.name) toolDefs.set(def.name, def); return () => {}; },
        get: (name: string) => toolDefs.get(name),
        guard: () => () => {},
        restrict: () => () => {},
      },
      on: () => () => {},
    };
    await options.setup?.(agentCtx, agent);
    return { agent };
  };
  const agents = {
    create: vi.fn(async (options: { sessionId?: string; meta?: { cwd?: string }; setup?: (ctx: unknown, agent: unknown) => Promise<void> } = {}) => {
      onCreate?.(options);
      const id = options.sessionId;
      if (id) sessions.set(id, options.meta?.cwd ?? '');
      return makeAgent(options);
    }),
    // A resumed task reuses its role session, so the runner takes the resume
    // branch of the agent factory.
    resume: vi.fn(makeAgent),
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
  writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: {
    test: "node -e \\\"process.exit(0)\\\"",
    lint: "echo 0 errors; echo 0 warnings",
  } }));
  createFixtureCommit(repo, "main", "baseline");
  git(repo, "worktree", "add", "-b", "feature/contracts", worktree);
  return { repo, worktree };
}

async function startV2D(service: KanbanService, taskId: string, storageDir: string): Promise<string> {
  const state = service.snapshotSync();
  const task = state.tasks.get(taskId);
  if (!task) throw new Error(`missing D task ${taskId}`);
  const active = state.contracts!.active.get(task.chainId)!;
  const policy = state.contracts!.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`)!;
  const baseSha = task.reworkOfTaskId
    ? state.handoffs.get(task.reworkOfTaskId)?.metadata?.["commit_hash"]
    : policy.body.repo.baselineSha;
  if (typeof baseSha !== "string") throw new Error("missing approved D base");
  const target = { kind: "task" as const, chainId: task.chainId, taskId };
  const round = await service.openRuntimeRound(target);
  const identity = await service.reserveRuntimeAttempt(target, round.id);
  const anchor = await prepareDeliveryWorktree({
    chainId: task.chainId, taskId, repoDir: policy.body.repo.repoDir, storageDir,
    baseSha, sourceTaskId: task.reworkOfTaskId,
  });
  await service.bindRuntimeDeliveryAnchor(identity, anchor);
  await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
    roleContextDigest: "a".repeat(64), taskFactsDigest: "b".repeat(64), contractRefs: [],
  });
  return anchor.worktreeDir;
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

/**
 * The contract body the prompt inlines for a role without a contract read
 * path, parsed back into the persisted value.
 */
function inlineContractBody(prompt: string, marker: string): unknown {
  const position = prompt.indexOf(marker);
  expect(position).toBeGreaterThanOrEqual(0);
  const start = prompt.indexOf("body=", position) + "body=".length;
  const end = prompt.indexOf("\n}", start) + 2;
  expect(end).toBeGreaterThan(start);
  return parseContractBody(prompt.slice(start, end));
}

/**
 * Read the persisted contract through the registered read path of D and DT.
 * When the prompt only carries a summary, this call has to supply the gate
 * facts (argv, cwd, sourceRefs, digests) that the card needs.
 */
async function readContractThroughTool(
  service: KanbanService,
  taskId: string,
  actor: "d" | "dt" = "d",
): Promise<{
  ok: boolean;
  policy: { body: PolicyBody; ref: { id: string; revision: number; digest: string } };
  plan: { body: PlanBody; ref: { id: string; revision: number; digest: string } };
}> {
  const inspect = buildContractTools({
    kanban: service,
    getCaller: () => ({ actor, boundTaskId: taskId }),
  }).find(tool => (tool as { name?: string }).name === "kanban_get_execution_contract")!;
  const agent = { id: `kbn-${taskId}`, session: { header: { id: `kbn-${taskId}` }, append: () => {} } };
  return await (inspect as unknown as {
    execute: (input: unknown, exec: unknown) => Promise<never>;
  }).execute({}, { agent, signal: new AbortController().signal });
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
  greenfield?: boolean;
}) {
  const artifacts = new MemoryExecutionArtifacts();
  service.setContractArtifactStore(artifacts);
  const baselineSha = (() => {
    try { return git(repoDir, "rev-parse", "HEAD").trim(); }
    catch { return null; }
  })();
  const policyBody: PolicyBody = {
    repo: {
      repoDir, commonGitDir: null, baselineSha,
      targetBranch: opts.targetBranch ?? "feature/contracts",
    },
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
    }, "human", null, null, null, undefined, opts.greenfield);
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
  const plan = await seedV2TaskFact(service, {
    chainId: chain.id, title: "P", assignee: "p", mode: "openspec",
  });
  await service.claimTask(plan.id, "system");
  const planRef = { id: "plan-" + plan.id, revision: 1, digest: canonicalDigest(planBody) };
  // The plan author owns the checklist: the P card is rejected unless the
  // declared checklist artifact really exists and names the plan targets.
  mkdirSync(join(repoDir, "openspec", "changes", "a"), { recursive: true });
  writeFileSync(
    join(repoDir, "openspec", "changes", "a", "tasks.md"),
    "- [ ] Preserve behavior for target-a <!-- dsh-task:1.1 -->\n",
  );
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
  it("rejects a new V2 role dispatch without a reserved runtime identity before any side effect", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-role-identity-"));
    try {
      const service = new KanbanService(
        new FileEventStore(dir), undefined,
        new FileEventStore<never>(join(dir, "planning")),
        (review, state) => resolveReviewDeliveryContext(state, review, "dt"),
        () => "acceptance",
      );
      const { chain } = await v2Chain(service, dir, {});
      const task = await seedV2TaskFact(service, {
        chainId: chain.id, title: "W3", assignee: "w", mode: "kb", status: "ready",
      });
      const { agents } = capturingAgents();
      const runner = new AgentRunner(fakeCtx(agents) as never, service, stubConfigProvider(), {} as never);
      const before = service.snapshotSync().events.length;
      await expect(runner.runTask(task.id)).rejects.toThrow(/reserved runtime identity/i);
      expect(service.snapshotSync().events).toHaveLength(before);
      expect(agents.create).not.toHaveBeenCalled();
      expect(agents.resume).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it.each([
    { label: "service missing", persistence: undefined },
    { label: "stat missing", persistence: { flush: async () => {} } },
    { label: "flush missing", persistence: { stat: async () => undefined } },
  ])("does not create a new V2 session when session persistence is unavailable: $label", async ({ persistence }) => {
    const dir = mkdtempSync(join(tmpdir(), "v2-role-persistence-"));
    try {
      const service = new KanbanService(
        new FileEventStore(dir), undefined,
        new FileEventStore<never>(join(dir, "planning")),
        (review, state) => resolveReviewDeliveryContext(state, review, "dt"),
        () => "acceptance",
      );
      const { chain } = await v2Chain(service, dir, {});
      const task = await seedV2TaskFact(service, {
        chainId: chain.id, title: "W3", assignee: "w", mode: "kb", status: "ready",
      });
      const target = { kind: "task" as const, chainId: chain.id, taskId: task.id };
      const round = await service.openRuntimeRound(target);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      const { agents } = capturingAgents();
      const ctx = { get: (name: string) => name === "agents" ? agents : name === "sessionPersistence" ? persistence : undefined };
      const runner = new AgentRunner(ctx as never, service, stubConfigProvider(), {} as never);
      await runner.runTask(task.id, identity);
      expect(agents.create).not.toHaveBeenCalled();
      expect(agents.resume).not.toHaveBeenCalled();
      const state = new KanbanService(new FileEventStore(dir)).snapshotSync();
      expect(state.tasks.get(task.id)?.status).toBe("interrupted");
      expect(state.events.some(event => event.taskId === task.id && event.kind === "task/blocked")).toBe(false);
      expect(state.events.find(event => event.taskId === task.id && event.kind === "runtime/interrupted")?.payload.detail)
        .toMatch(/session.*persistence.*unavailable/i);
      const ended = state.events.find(event => event.taskId === task.id && event.kind === "runtime/attempt-ended");
      expect(ended?.payload.failure).toMatchObject({ code: "runtime-unavailable", category: "runtime-assembly" });
      const interruption = state.events.find(event => event.taskId === task.id && event.kind === "runtime/interrupted");
      const resumed = await runtimeControlFor(service).continueFromBoard({
        requestId: `continue-${task.id}`, target, expectedInterruptionId: String(interruption?.payload.id),
      }, quiescenceHostStub());
      expect(resumed.ok).toBe(true);
      expect(service.snapshotSync().tasks.get(task.id)?.status).toBe("ready");
      expect(service.snapshotSync().tasks.get(task.id)?.sessionId).toBe(task.sessionId);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it.each(["model catalog mismatch", "session admission storage failure"])(
    "interrupts a new V2 task without creating a session on %s", async failure => {
      const dir = mkdtempSync(join(tmpdir(), "v2-runtime-preflight-"));
      try {
        const service = new KanbanService(new FileEventStore(dir), undefined,
          new FileEventStore<never>(join(dir, "planning")), undefined, () => "acceptance");
        const { chain } = await v2Chain(service, dir, {});
        const task = await seedV2TaskFact(service, {
          chainId: chain.id, title: "W", assignee: "w", mode: "file", status: "ready",
        });
        const target = { kind: "task" as const, chainId: chain.id, taskId: task.id };
        const round = await service.openRuntimeRound(target);
        const identity = await service.reserveRuntimeAttempt(target, round.id);
        const { agents } = capturingAgents();
        const storage = join(dir, "unusable-storage");
        if (failure === "session admission storage failure") writeFileSync(storage, "not a directory");
        const llm = {
          listProviders: () => [{ id: "openai", name: "OpenAI" }],
          listModels: async () => [{ id: "gpt-test", name: "GPT Test" }],
          resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: "high", name: "High" }] } }),
        };
        const ctx = fakeCtx(agents, { llm });
        const config = stubConfigProvider({
          storageDir: failure === "session admission storage failure" ? storage : dir,
          roles: { models: { w: { provider: "missing", model: "missing", reasoningEffort: "high" } } },
        });
        await new AgentRunner(ctx as never, service, config, {} as never).runTask(task.id, identity);
        const state = service.snapshotSync();
        expect(agents.create).not.toHaveBeenCalled();
        expect(agents.resume).not.toHaveBeenCalled();
        expect(state.tasks.get(task.id)?.status).toBe("interrupted");
        expect(state.events.some(event => event.taskId === task.id && event.kind === "task/blocked")).toBe(false);
        const interrupted = state.events.find(event => event.taskId === task.id && event.kind === "runtime/interrupted");
        expect(interrupted?.payload)
          .toMatchObject({ code: failure === "model catalog mismatch" ? "model-unavailable" : "runtime-unavailable" });
        const resumed = await runtimeControlFor(service).continueFromBoard({
          requestId: `continue-${task.id}`, target, expectedInterruptionId: String(interrupted?.payload.id),
        }, quiescenceHostStub());
        expect(resumed.ok).toBe(true);
        expect(service.snapshotSync().tasks.get(task.id)?.status).toBe("ready");
        expect(service.snapshotSync().tasks.get(task.id)?.sessionId).toBe(task.sessionId);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  );
  it("interrupts a V2 model configuration failure after dispatch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-model-turn-error-"));
    try {
      const service = new KanbanService(new FileEventStore(dir), undefined,
        new FileEventStore<never>(join(dir, "planning")), undefined, () => "acceptance");
      const { chain } = await v2Chain(service, dir, {});
      const task = await seedV2TaskFact(service, {
        chainId: chain.id, title: "W", assignee: "w", mode: "file", status: "ready",
      });
      const target = { kind: "task" as const, chainId: chain.id, taskId: task.id };
      const round = await service.openRuntimeRound(target);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      const runner = new AgentRunner({} as never, service, stubConfigProvider(), {} as never);
      await (runner as unknown as { stopRuntimeForError(id: typeof identity, error: Error): Promise<void> })
        .stopRuntimeForError(identity, new Error("UNKNOWN_MODEL: missing model"));
      const state = service.snapshotSync();
      expect(state.tasks.get(task.id)?.status).toBe("interrupted");
      expect(state.events.some(event => event.taskId === task.id && event.kind === "task/blocked")).toBe(false);
      expect(state.events.find(event => event.taskId === task.id && event.kind === "runtime/interrupted")?.payload)
        .toMatchObject({ code: "model-unavailable", category: "environment-unavailable" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("recovers a historically persisted DT OCR preflight blocker", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-dt-ocr-fact-"));
    const priorBin = process.env.OCR_OCR_BIN;
    try {
      const cli = join(dir, "ocr-unavailable");
      writeFileSync(cli, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      process.env.OCR_OCR_BIN = cli;
      const service = new KanbanService(new FileEventStore(dir), undefined,
        new FileEventStore<never>(join(dir, "planning")),
        (review, state) => resolveReviewDeliveryContext(state, review, "dt"), () => "acceptance");
      const { chain } = await v2Chain(service, dir, {});
      const task = await seedV2TaskFact(service, {
        chainId: chain.id, title: "DT", assignee: "dt", mode: "review-impl", status: "ready",
      });
      const target = { kind: "task" as const, chainId: chain.id, taskId: task.id };
      const round = await service.openRuntimeRound(target);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      const { agents } = capturingAgents();
      await service.blockRuntimeTask(identity, 'historical OCR preflight failure', 'environment-unavailable',
        { kind: 'ocr-preflight-unavailable', cwd: dir });
      expect(agents.create).not.toHaveBeenCalled();
      const replay = new KanbanService(new FileEventStore(dir)).snapshotSync();
      expect(replay.tasks.get(task.id)?.status).toBe("blocked");
      const ended = replay.events.find(event => event.taskId === task.id && event.kind === "runtime/attempt-ended");
      expect(ended?.payload).toMatchObject({ identity, failure: {
        code: "real-blocker", category: "environment-unavailable",
        blocker: { kind: "ocr-preflight-unavailable", cwd: dir },
      } });
      expect(await recheckOcrBlock(new FileEventStore(dir), task.id)).toMatchObject({ ok: false, code: "ocr-unavailable" });
      const block = replay.events.find(event => event.taskId === task.id && event.kind === "task/blocked");
      const epoch = (block?.payload.blockEpoch as { id: string } | undefined)?.id;
      expect(epoch).toBeTruthy();
      // The Host is a controlled stub; the unavailable OCR executable and the
      // persisted blocker are real. Quiescence alone does not fix the blocker.
      let onIdle: () => Promise<void> = async () => {};
      const hostAgent = {
        id: identity.sessionId, status: "running",
        cancel() { this.status = "idle"; }, whenIdle: async () => { await onIdle(); },
      };
      bindRuntimeIdentity(hostAgent, identity);
      const host = {
        agents: { get: () => hostAgent, list: () => [hostAgent], isOwnedBy: () => false },
        terminals: { list: () => [], kill: async () => true, hasOwnerActivity: () => false },
        subagents: { listDescendants: async () => [] },
      };
      const before = service.snapshotSync().events.length;
      const disposition = await runtimeControlFor(service).applyBlockedDispositionFromBoard({
        requestId: "unfixed-ocr", taskId: task.id, expectedBlockEpochId: epoch!,
        disposition: "continue", reason: "Continue despite the unavailable OCR preflight",
      }, "admitted-test-peer", host);
      expect(disposition).toMatchObject({ ok: false, code: "condition-unverified" });
      const after = new KanbanService(new FileEventStore(dir)).snapshotSync();
      expect(after.tasks.get(task.id)?.status).toBe("blocked");
      expect(after.events).toHaveLength(before);

      // A changed temporary executable now passes the same real preflight; the
      // service must persist the specific condition evidence with the new round.
      writeFileSync(cli, "#!/bin/sh\nprintf '1.13.1\\n'\n", { mode: 0o755 });
      expect(await recheckOcrBlock(new FileEventStore(dir), task.id)).toMatchObject({
        ok: true, probe: { installed: true, version: "1.13.1", binPath: cli },
      });
      const fixedInput = {
        requestId: "fixed-ocr", taskId: task.id, expectedBlockEpochId: epoch!,
        disposition: "continue" as const, reason: "The OCR preflight now responds",
      };
      let changedDuringQuiescence = false;
      onIdle = async () => {
        if (!changedDuringQuiescence) {
          changedDuringQuiescence = true;
          await service.updateChainTitle(chain.id, "Changed while OCR proof was pending", "human");
        }
      };
      const stale = await runtimeControlFor(service).applyBlockedDispositionFromBoard({
        ...fixedInput, requestId: "stale-ocr-proof",
      }, "admitted-test-peer", host);
      expect(stale).toMatchObject({ ok: false, code: "condition-unverified" });
      expect(changedDuringQuiescence).toBe(true);
      const staleState = new KanbanService(new FileEventStore(dir)).snapshotSync();
      expect(staleState.tasks.get(task.id)?.status).toBe("blocked");
      expect(staleState.events.some(event => event.taskId === task.id && event.kind === "task/unblocked")).toBe(false);
      onIdle = async () => {};
      const accepted = await runtimeControlFor(service).applyBlockedDispositionFromBoard(fixedInput, "admitted-test-peer", host);
      expect(accepted).toMatchObject({ ok: true, roundId: expect.any(String), disposition: "continue" });
      const recovered = new KanbanService(new FileEventStore(dir)).snapshotSync();
      expect(recovered.tasks.get(task.id)?.status).toBe("ready");
      expect(recovered.runtime.adoptedChains.get(chain.id)).toMatchObject({ blockedConditionVersion: 1 });
      const receipt = recovered.events.findLast(event => event.taskId === task.id && event.kind === "task/unblocked");
      expect(receipt?.payload.runtimeDisposition).toMatchObject({
        blockEpochId: epoch, requestId: fixedInput.requestId,
        condition: { kind: "ocr-preflight-available", version: "1.13.1", binPath: cli },
      });
      const withoutCondition = structuredClone(recovered.events);
      const altered = withoutCondition.findLast(event => event.taskId === task.id && event.kind === "task/unblocked")!;
      delete (altered.payload.runtimeDisposition as Record<string, unknown>).condition;
      expect(() => project(withoutCondition)).toThrow(/condition.*required/i);
      const alteredCondition = structuredClone(recovered.events);
      const changed = alteredCondition.findLast(event => event.taskId === task.id && event.kind === "task/unblocked")!;
      const proof = (changed.payload.runtimeDisposition as { condition: { binding: { factsDigest: string } } }).condition;
      proof.binding.factsDigest = "0".repeat(64);
      expect(() => project(alteredCondition)).toThrow(/condition.*invalid|condition.*stale/i);
      const eventCount = recovered.events.length;
      expect(await runtimeControlFor(service).applyBlockedDispositionFromBoard(fixedInput, "admitted-test-peer", host)).toEqual(accepted);
      expect(new KanbanService(new FileEventStore(dir)).snapshotSync().events).toHaveLength(eventCount);
    } finally {
      if (priorBin === undefined) delete process.env.OCR_OCR_BIN;
      else process.env.OCR_OCR_BIN = priorBin;
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("persists the D package assessment through completeTask and renders valid values; malformed values stay unknown", { timeout: 120_000 }, async () => {
    for (const testCase of [
      { label: "valid", assessment: { package_count: 3, basis: "three independently deployable implementation packages" }, expected: "declared package count=3; basis=three independently deployable implementation packages" },
      { label: "missing", assessment: undefined, expected: "declared package count=unknown; basis=unknown" },
      { label: "invalid", assessment: { package_count: "3", basis: "bad count type" }, expected: "declared package count=unknown; basis=unknown" },
    ]) {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "g25-package-assessment-")));
      const { repo } = createRegisteredFixtureRepo(root);

      const ctx = new Context();
      const shellCommands: string[] = [];
      let shellCalls = 0;
      ctx.provide("shell" as never, {
        resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
        execute: async (request: { command: string }) => {
          shellCommands.push(request.command);
          if (request.command.includes("'lint'")) {
            return {
              kill: () => true,
              result: async () => ({
                exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
                stdout: { text: "0 errors", truncated: false },
                stderr: { text: "0 warnings", truncated: false },
              }),
            };
          }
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
        const d = await seedV2TaskFact(provider.service, {
          chainId: chain.id, title: `D ${testCase.label}`, assignee: "d", mode: "execute",
          body: `TARGET_REPO=${repo}`, parents: [plan.id],
        });
        const dt = await seedV2TaskFact(provider.service, {
          chainId: chain.id, title: "DT", assignee: "dt", mode: "review-impl", parents: [d.id],
        });
        const worktree = await startV2D(provider.service, d.id, join(root, "delivery-storage"));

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
        expect(redResult, JSON.stringify(redResult)).toMatchObject({ ok: true, value: { origin: "red-capture" } });
        const redRun = provider.service.snapshotSync().contracts!.runs.get(redResult.value.id)!;
        expect([...provider.service.snapshotSync().contracts!.assessments.values()].find(value => value.runId === redRun.id)?.category).toBe("expected-red");
        const active = provider.service.snapshotSync().contracts!.active.get(chain.id)!;
        const execution = await provider.contractExecutionForTool({
          taskId: d.id, sessionId: d.sessionId, agentCwd: worktree, action: "d-gate",
        });
        const greenResult = await execution.run({
          requestId: `request-green-${testCase.label}`, chainId: chain.id, taskId: d.id,
          itemId: "item-a", origin: "d-gate", expectedPolicyRef: active.policyRef,
          expectedPlanRef: active.planRef!, selectedFiles: ["tests/a.test.ts"],
        });
        await execution.dispose();
        expect(greenResult, JSON.stringify(greenResult)).toMatchObject({ ok: true });
        if (!greenResult.ok) throw new Error("D no-code GREEN fixture failed: " + greenResult.code);
        const commitHash = git(worktree, "rev-parse", "HEAD").trim();
        const completionTool = buildKanbanTools(provider.service, () => ({ actor: "d", boundTaskId: d.id }))
          .find(tool => (tool as { name?: string }).name === "kanban_complete")!;
        await invokeTool(completionTool, {
          taskId: d.id,
          summary: `D completed (${testCase.label})`,
          metadata: {
            changed_files: [], commit_hash: commitHash, branch: git(worktree, "branch", "--show-current").trim(),
            worktree_dir: worktree,
            tdd: { items: [{ itemId: "item-a", redRunRef: redRun.id, analysisEvidenceRefs: ["tests/a.test.ts"], selectedFiles: ["tests/a.test.ts"] }] },
            no_code_change: {
              commit_hash: commitHash, scenario_refs: ["target-a"], verification_refs: [greenResult.value.id],
            },
            ...(testCase.assessment === undefined ? {} : { package_assessment: testCase.assessment }),
          },
        });
        const state = provider.service.snapshotSync();
        expect(state.tasks.get(d.id)?.status).toBe("done");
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
        expect(shellCommands.filter(command => command.includes("'test'")).length).toBe(2);
        expect(shellCommands.some(command => command.includes("'lint'"))).toBe(false);
        const { agents, captured } = capturingAgents();
        const dtTarget = { kind: "task" as const, chainId: chain.id, taskId: dt.id };
        const dtRound = await provider.service.openRuntimeRound(dtTarget);
        const dtIdentity = await provider.service.reserveRuntimeAttempt(dtTarget, dtRound.id);
        await new AgentRunner(fakeCtx(agents) as never, provider.service, stubConfigProvider(config), {} as never, undefined, OCR_AVAILABLE).runTask(dt.id, dtIdentity);
        expect(captured[0]).toContain(testCase.expected);
        expect(captured[0]).toContain(`plan:${planRef.id}@${planRef.revision}:${planRef.digest}`);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it("rejects D completion when automated RED refs or analysis evidence are not bound", { timeout: 120_000 }, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "d-receiver-evidence-")));
    const { repo } = createRegisteredFixtureRepo(root);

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
        "missing-analysis", "nonexistent-red-run", "cross-task-red-run", "wrong-origin", "non-expected-red",
      ] as const) {
        const d = await seedV2TaskFact(provider.service, {
          chainId: chain.id, title: `D ${invalid}`, assignee: "d", mode: "execute",
          body: `TARGET_REPO=${repo}`, parents: [plan.id],
        });
        const worktree = await startV2D(provider.service, d.id, join(root, "delivery-storage"));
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
        const redRunId = invalid === "wrong-origin"
          ? wrongOriginRunId!
          : invalid === "nonexistent-red-run"
          ? "run:not-present"
          : invalid === "cross-task-red-run" ? priorRedRunId! : redResult.value.id;
        if (invalid === "missing-analysis") priorRedRunId = redResult.value.id;
        writeFileSync(join(worktree, "tests", "a.test.ts"), `assert(true); // ${invalid} delivery\n`);
        const branch = git(worktree, "branch", "--show-current").trim();
        createFixtureCommit(worktree, branch, `${invalid} delivery`, git(worktree, "rev-parse", "HEAD").trim());
        const completionTool = buildKanbanTools(provider.service, () => ({ actor: "d", boundTaskId: d.id }))
          .find(tool => (tool as { name?: string }).name === "kanban_complete")!;
        const metadata = {
          changed_files: ["tests/a.test.ts"], commit_hash: git(worktree, "rev-parse", "HEAD").trim(),
          branch, worktree_dir: worktree,
          tdd: { items: [{
            itemId: "item-a", redRunRef: redRunId, selectedFiles: ["tests/a.test.ts"],
            ...(invalid === "missing-analysis" ? {} : { analysisEvidenceRefs: ["tests/a.test.ts"] }),
          }] },
        };

        await expect(invokeTool(completionTool, {
          taskId: d.id, summary: `D invalid ${invalid}`, metadata,
        })).rejects.toThrow(invalid === "missing-analysis" ? /analysisEvidenceRefs/ : /redRunRef|true-failure/);
        const state = provider.service.snapshotSync();
        // A missing or untrusted RED run is not a blocker: it is recorded as
        // the unproven TDD order for the DT to verify (R16).
        const evidenceEvent = invalid === "missing-analysis"
          ? "task/completion-rejected"
          : "task/tdd-order-assessed";
        expect(state.events.some(event => event.taskId === d.id && event.kind === evidenceEvent)).toBe(true);
        if (invalid === "missing-analysis") {
          // A missing analysis reference is a delivery error: the card is
          // rejected and stays on its own path.
          expect(state.events.some(event => event.taskId === d.id && event.kind === "task/blocked")).toBe(false);
        } else {
          // The unproven order does not block the card. The delivery continued
          // into the system GREEN, which the fixture makes fail — that failure
          // is a test failure, not a RED binding refusal.
          expect(state.events.some(event => event.taskId === d.id && event.kind === "task/tdd-order-assessed")).toBe(true);
        }
        expect(state.events.some(event => event.taskId === d.id && event.kind === "task/completed")).toBe(false);
        expect(state.contracts!.runs.size).toBeGreaterThan(0);
        // An unproven RED order lets the delivery continue into the system
        // GREEN, so a d-gate run is started for it. A missing analysis
        // reference refuses the delivery before the GREEN.
        const expectedGateRuns = invalid === "missing-analysis" ? 0
          : invalid === "wrong-origin" ? 2 : 1;
        expect([...state.contracts!.runs.values()].filter(run => run.taskId === d.id && run.origin === "d-gate")).toHaveLength(expectedGateRuns);
        // A missing analysis reference refuses the delivery, so no GREEN ran
        // and nothing entered the quality ledger. An unproven RED order lets
        // the delivery continue into the system GREEN, whose failing test is a
        // real quality fact and is recorded in the ledger.
        expect(state.contracts!.failureLedger.size).toBeGreaterThanOrEqual(invalid === "missing-analysis" ? 0 : 1);
      }
      // Five RED captures, plus the wrong-origin persisted GREEN run, plus the
      // system GREEN of every delivery whose TDD order was merely unproven:
      // that order is a fact for the DT, not a refusal, so the delivery
      // continues into the GREEN.
      expect(shellCommands.length).toBeGreaterThanOrEqual(7);
      expect(shellCommands.every(command => command === "'test' '--' 'tests/a.test.ts'")).toBe(true);
      expect(shellCalls).toBeGreaterThanOrEqual(7);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("sends the persisted D delivery evidence and DT review duties to a DT first-card followup", async () => {
    const fixture = await reviewCompletionFixture({ claimDt: false, phaseReady: true, runtimePhaseReceipts: true });
    fixtures.push(fixture);
    const { chainId, dt, d, service, codeDigest, planRef, policyRef, worktreeDir } = fixture;
    const { agents, captured } = capturingAgents();
    const runner = new AgentRunner(
      fakeCtx(agents) as never,
      service,
      stubConfigProvider({ storageDir: fixture.eventDir }),
      {} as never,
      undefined,
      OCR_AVAILABLE,
    );
    await runner.runTask(dt.id, await reservePromptRuntime(service, dt.id));

    const dtState = service.snapshotSync();
    expect(captured, JSON.stringify({
      taskStatus: dtState.tasks.get(dt.id)?.status,
      interruptions: [...dtState.runtime.interruptions.values()].filter(value => value.target.kind === 'task' && value.target.taskId === dt.id),
      comments: dtState.events.filter(event => event.taskId === dt.id && event.kind === 'task/commented')
        .map(event => event.payload['body']),
    })).toHaveLength(1);
    const prompt = captured[0]!;
    const contractState = service.snapshotSync().contracts!;
    const activePlan = contractState.active.get(chainId)!.planRef!;
    const planBody = contractState.plans.get(`${activePlan.id}:${activePlan.revision}`)!.body;
    const activePolicy = contractState.active.get(chainId)!.policyRef;
    const policyBody = contractState.policies.get(`${activePolicy.id}:${activePolicy.revision}`)!.body;
    // DT has a contract read path: the prompt states the approved scope and
    // names the tool, the tool output has to supply the full body.
    expect(prompt).toContain("kanban_get_execution_contract");
    expect(prompt).toContain(`Approved active policy ref=${activePolicy.id}@${activePolicy.revision} digest=${activePolicy.digest}`);
    expect(prompt).toContain(`Adopted active plan ref=${activePlan.id}@${activePlan.revision} digest=${activePlan.digest}`);
    expect(prompt).not.toContain(planBody.items[0]!.expectedAssertions[0]!);
    expect(prompt).not.toContain(JSON.stringify(policyBody));
    expect(prompt).not.toContain(JSON.stringify(planBody));
    const contract = await readContractThroughTool(service, dt.id, "dt");
    expect(contract.ok).toBe(true);
    expect(contract.policy.body).toEqual(policyBody);
    expect(contract.plan.body).toEqual(planBody);
    expect(contract.plan.body.items[0]!.argv).toEqual(planBody.items[0]!.argv);

    const checklistProjection = withControlledChecklist(service.snapshotSync(), chainId);
    const checklistPrompt = buildContext(stubConfigProvider(), dt, checklistProjection.state, false);
    expect(checklistPrompt).toContain("scenario=首卡");
    expect(checklistPrompt).toContain(checklistProjection.artifactsPath);
    expect(checklistPrompt).toContain(checklistProjection.tasksPath);
    expect(checklistPrompt).toContain("只读不得代勾");

    expect(prompt).toContain(`role=dt; kernel=dt; phase=dt; chainId=${chainId}; taskId=${dt.id}; contractVersion=v2; scenario=首卡`);
    expect(prompt).toContain("## 本轮任务");
    expect(prompt).toContain("## 依据与边界");
    expect(prompt).toContain("## 交付与受阻处理");
    expect(prompt).toContain("DT package assessment check");
    expect(prompt).toContain("declared package count=unknown");
    expect(prompt).toContain("verify package count from the current plan and implementation evidence");
    expect(prompt).not.toMatch(/declared package count=\d+; basis=unknown/);
    expect(prompt).toContain("- delivery keys (handoff.metadata; derived from describeRoleDelivery):");
    expect(prompt).toContain("review_evidence");
    expect(prompt).toContain("reviewMode");
    expect(prompt).toContain(d.id);
    expect(prompt).toContain(planRef.id);
    expect(prompt).toContain(policyRef.id);
    expect(prompt).toContain(codeDigest);
    expect(prompt).toContain(worktreeDir);
    expect(prompt).toContain("delivery rules: plan-coverage, review-target-current, method-evidence");
    expect(prompt).not.toContain("## Legacy execution contract");
    expect(prompt).not.toContain("## Legacy execution duties");
  });

  it("injects the persisted unproven TDD-order assessment into the DT prompt", async () => {
    const fixture = await reviewCompletionFixture({ claimDt: false, phaseReady: true, runtimePhaseReceipts: true });
    fixtures.push(fixture);
    const { service, dt, d, chainId, policyRef, planRef } = fixture;
    const state = service.snapshotSync();
    const handoff = state.handoffs.get(d.id);
    if (!handoff) throw new Error('fixture requires a completed D handoff');
    const append = (service as unknown as {
      emit(event: Omit<KanbanEvent, 'seq'>): Promise<KanbanEvent>;
    }).emit.bind(service);
    await append({
      chainId, taskId: d.id, kind: 'task/tdd-order-assessed', author: 'system', at: Date.now(),
      payload: {
        unprovenItemIds: ['item-a'], policyRef, planRef,
        commitHash: String(handoff.metadata['commit_hash']),
        branch: String(handoff.metadata['branch']),
        worktreeDir: String(handoff.metadata['worktree_dir']),
      },
    });
    const prompt = buildContext(stubConfigProvider(), dt, service.snapshotSync(), false);
    expect(prompt).toContain('TDD顺序未证实');
    expect(prompt).toContain('item-a');
    expect(prompt).toContain(`event:${service.snapshotSync().events.at(-1)?.seq}`);
  });

  it("dispatches V2 DT without OCR and supplies an evidence-based fallback", async () => {
    const fixture = await reviewCompletionFixture({ claimDt: false, phaseReady: true, runtimePhaseReceipts: true });
    fixtures.push(fixture);
    const { agents, captured } = capturingAgents();
    const runner = new AgentRunner(fakeCtx(agents) as never, fixture.service, stubConfigProvider({ storageDir: fixture.eventDir }), {} as never,
      undefined, { probeOcrFn: async () => ({ installed: false, version: '', binPath: null }) });
    await runner.runTask(fixture.dt.id, await reservePromptRuntime(fixture.service, fixture.dt.id));
    expect(captured).toHaveLength(1);
    expect(captured[0]).toContain('OCR 本轮不可用');
    expect(captured[0]).toContain('证据不足不得自动通过');
    expect(fixture.service.snapshotSync().events.some(event => event.taskId === fixture.dt.id
      && event.kind === 'task/blocked' && String(event.payload['reason']).includes('review-tool-unavailable'))).toBe(false);
  });

  it("binds the approved repository to a persisted D worktree before session creation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-role-d-first-"));
    const repo = mkdtempSync(join(tmpdir(), "v2-role-d-repo-"));
    const storageDir = join(dir, "storage");
    mkdirSync(storageDir, { recursive: true });
    try {
      git(repo, "init", "--quiet", "-b", "main");
      git(repo, "config", "user.name", "test");
      git(repo, "config", "user.email", "test@example.invalid");
      writeFileSync(join(repo, "README.md"), "baseline\n");
      git(repo, "add", "README.md");
      git(repo, "commit", "--quiet", "-m", "baseline");
      const baselineSha = git(repo, "rev-parse", "HEAD").trim();
      const service = new KanbanService(
        new FileEventStore(dir), undefined,
        new FileEventStore<never>(join(dir, "planning")),
        (review, state) => resolveReviewDeliveryContext(state, review, "dt"),
        () => "acceptance",
      );
      const { chain, policyRef, planBody } = await v2Chain(service, repo, {});
      const d = await seedV2TaskFact(service, {
        chainId: chain.id, title: "D first card", assignee: "d", mode: "execute",
        body: `TARGET_REPO=${repo}`,
        parents: [chain.id], status: "ready",
      });
      const target = { kind: "task" as const, chainId: chain.id, taskId: d.id };
      expect(service.snapshotSync().runtime.adoptedChains.get(chain.id)?.deliveryAnchorVersion).toBe(1);
      const round = await service.openRuntimeRound(target);
      expect(round.policySnapshot.deliveryAnchorVersion).toBe(1);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      const { agents, captured } = capturingAgents((options) => {
        const anchor = service.snapshotSync().runtime.deliveryAnchors.get(d.id);
        expect(anchor, "D anchor must be durable before agents.create").toBeDefined();
        expect(options.meta?.cwd).toBe(anchor?.worktreeDir);
      });
      const runner = new AgentRunner(
        fakeCtx(agents) as never,
        service,
        stubConfigProvider(),
        {} as never,
        undefined,
        { storageDir } as never,
      );
      await runner.runTask(d.id, identity);

      const afterRun = service.snapshotSync();
      const anchor = afterRun.runtime.deliveryAnchors.get(d.id);
      expect(anchor, JSON.stringify({ status: afterRun.tasks.get(d.id)?.status, interruptions: [...afterRun.runtime.interruptions.values()] })).toBeDefined();
      expect(anchor).toMatchObject({
        identity,
        chainId: chain.id,
        taskId: d.id,
        repoDir: repo,
        baseSha: baselineSha,
        sourceTaskId: null,
        initialStatusSha256: createHash("sha256").update("").digest("hex"),
        initialFiles: [],
      });
      expect(createdSessions.get(agents as object)?.get(d.sessionId)).toBe(anchor?.worktreeDir);
      const worktreeRelative = relative(realpathSync(storageDir), realpathSync(anchor!.worktreeDir));
      expect(worktreeRelative.startsWith(`delivery-worktrees${sep}`)).toBe(true);
      expect(git(anchor!.worktreeDir, "rev-parse", "HEAD").trim()).toBe(baselineSha);
      expect(git(anchor!.worktreeDir, "status", "--porcelain").trim()).toBe("");

      expect(captured).toHaveLength(1);
      const prompt = captured[0]!;
      expect(prompt).toContain(`role=d; kernel=d; phase=d; chainId=${chain.id}; taskId=${d.id}; contractVersion=v2; scenario=首卡`);
      expect(prompt).toContain("## D delivery worktree anchor");
      expect(prompt).toContain(anchor!.worktreeDir);
      expect(prompt).toContain("## 本轮任务");
      expect(prompt).toContain("## 依据与边界");
      expect(prompt).toContain("## 交付与受阻处理");
      expect(prompt).toContain(repo);
      expect(prompt).toContain("feature/contracts");
      expect(prompt).toContain(policyRef.digest);
      // D has a contract read path: the prompt names the tool instead of
      // inlining the plan body, and the tool output carries the argv, cwd
      // and sourceRefs that the delivery has to execute.
      expect(prompt).toContain("kanban_get_execution_contract");
      expect(prompt).not.toContain(JSON.stringify(planBody));
      expect(prompt).not.toContain(planBody.items[0]!.expectedAssertions[0]!);
      const contract = await readContractThroughTool(service, d.id, "d");
      expect(contract.ok).toBe(true);
      expect(contract.plan.body).toEqual(planBody);
      expect(contract.plan.body.items[0]!.argv).toEqual(planBody.items[0]!.argv);
      expect(contract.plan.body.items[0]!.cwd).toEqual(planBody.items[0]!.cwd);
      expect(prompt).toContain("- delivery keys (handoff.metadata; derived from describeRoleDelivery):");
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

  it("does not create a D session when the task is blocked after anchor binding", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "v2-anchor-late-block-")));
    const repo = join(root, "repo");
    mkdirSync(repo);
    let release!: () => void;
    let notify!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { notify = resolve; });
    let running: Promise<void> | undefined;
    try {
      git(repo, "init", "--quiet", "-b", "main");
      git(repo, "config", "user.name", "test");
      git(repo, "config", "user.email", "test@example.invalid");
      writeFileSync(join(repo, "README.md"), "baseline\n");
      git(repo, "add", "README.md");
      git(repo, "commit", "--quiet", "-m", "baseline");
      const service = new KanbanService(new FileEventStore(join(root, "events")), undefined,
        new FileEventStore<never>(join(root, "planning")), undefined, () => "acceptance");
      const { chain } = await v2Chain(service, repo, {});
      const d = await seedV2TaskFact(service, { chainId: chain.id, title: "D late block", assignee: "d",
        mode: "execute", body: `TARGET_REPO=${repo}`, parents: [chain.id], status: "ready" });
      const target = { kind: "task" as const, chainId: chain.id, taskId: d.id };
      const round = await service.openRuntimeRound(target);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      const { agents } = capturingAgents();
      const persistence = { stat: async () => { notify(); await waiting; return undefined; }, flush: async () => {} };
      const ctx = { get: (name: string) => name === "agents" ? agents : name === "sessionPersistence" ? persistence : undefined };
      const runner = new AgentRunner(ctx as never, service, stubConfigProvider(), {} as never, undefined,
        { storageDir: join(root, "storage") });
      running = runner.runTask(d.id, identity);
      await entered;
      expect(service.snapshotSync().runtime.deliveryAnchors.has(d.id)).toBe(true);
      await service.blockTask(d.id, "human requested stop", "human");
      release();
      await running;
      expect(agents.create).not.toHaveBeenCalled();
      expect(agents.resume).not.toHaveBeenCalled();
      expect(service.snapshotSync().events.filter(event => event.taskId === d.id && event.kind === "task/session-created")).toHaveLength(0);
      expect(service.snapshotSync().tasks.get(d.id)?.status).toBe("blocked");
    } finally {
      release();
      await running?.catch(() => undefined);
      rmSync(root, { recursive: true, force: true });
    }
  }, 15000);

  it("stops D worktree preparation after the human blocks the reserved task", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "v2-anchor-block-")));
    const repo = join(root, "repo");
    const release = join(root, "release");
    let running: Promise<string> | undefined;
    mkdirSync(repo);
    try {
      git(repo, "init", "--quiet", "-b", "main");
      git(repo, "config", "user.name", "test");
      git(repo, "config", "user.email", "test@example.invalid");
      writeFileSync(join(repo, "README.md"), "baseline\n");
      git(repo, "add", "README.md");
      git(repo, "commit", "--quiet", "-m", "baseline");
      const entered = join(root, "entered");
      const late = join(root, "late");
      writeFileSync(join(repo, ".git", "hooks", "post-checkout"),
        `#!/bin/sh\nprintf ready > ${JSON.stringify(entered)}\nwhile [ ! -f ${JSON.stringify(release)} ]; do /bin/sleep 0.05; done\nprintf late > ${JSON.stringify(late)}\n`, { mode: 0o755 });
      const service = new KanbanService(new FileEventStore(join(root, "events")), undefined,
        new FileEventStore<never>(join(root, "planning")), undefined, () => "acceptance");
      const { chain } = await v2Chain(service, repo, {});
      const d = await seedV2TaskFact(service, {
        chainId: chain.id, title: "D blocked during preparation", assignee: "d", mode: "execute",
        body: `TARGET_REPO=${repo}`, parents: [chain.id], status: "ready",
      });
      const target = { kind: "task" as const, chainId: chain.id, taskId: d.id };
      const round = await service.openRuntimeRound(target);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      const { agents } = capturingAgents();
      const runner = new AgentRunner(fakeCtx(agents) as never, service, stubConfigProvider(), {} as never,
        undefined, { storageDir: join(root, "storage") });
      running = runner.runTask(d.id, identity).then(() => "settled", error => `error: ${String(error)}`);
      await vi.waitFor(() => expect(existsSync(entered)).toBe(true), { timeout: 5000, interval: 10 });
      await service.blockTask(d.id, "human requested stop", "human");
      expect(await Promise.race([
        running, new Promise<string>(resolve => setTimeout(() => resolve("preparation still running"), 1000)),
      ])).toBe("settled");
      expect(service.snapshotSync().tasks.get(d.id)?.status).toBe("blocked");
      expect(service.snapshotSync().runtime.deliveryAnchors.has(d.id)).toBe(false);
      expect(agents.create).not.toHaveBeenCalled();
      writeFileSync(release, "release");
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(existsSync(late)).toBe(false);
    } finally {
      writeFileSync(release, "release");
      await running;
      rmSync(root, { recursive: true, force: true });
    }
  }, 15000);

  it("rejects contract execution from a different registered D worktree", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "v2-anchor-contract-")));
    try {
      const { repo, worktree: otherWorktree } = createRegisteredFixtureRepo(root);
      const service = new KanbanService(
        new FileEventStore(join(root, "events")), undefined,
        new FileEventStore<never>(join(root, "planning")), undefined, () => "acceptance",
      );
      const { chain, plan, artifacts } = await v2Chain(service, repo, { targetBranch: "main" });
      service.setContractArtifactStore(artifacts);
      const d = await seedV2TaskFact(service, {
        chainId: chain.id, title: "D anchored", assignee: "d", mode: "execute",
        body: `TARGET_REPO=${repo}`, parents: [plan.id],
      });
      const target = { kind: "task" as const, chainId: chain.id, taskId: d.id };
      const round = await service.openRuntimeRound(target);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      const baseSha = git(repo, "rev-parse", "HEAD").trim();
      const anchor = await prepareDeliveryWorktree({
        chainId: chain.id, taskId: d.id, repoDir: repo, storageDir: join(root, "storage"),
        baseSha, sourceTaskId: null,
      });
      await service.bindRuntimeDeliveryAnchor(identity, anchor);
      await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
        roleContextDigest: "a".repeat(64), taskFactsDigest: "b".repeat(64), contractRefs: [],
      });
      const state = service.snapshotSync();
      const active = state.contracts!.active.get(chain.id)!;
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
      const execution = await createContractProductionExecution({
        service, ctx, artifacts, timeoutMs: () => 60_000,
      }, { taskId: d.id, sessionId: d.sessionId, agentCwd: otherWorktree, action: "d-gate" });
      try {
        const result = await execution.run({
          requestId: "wrong-worktree", chainId: chain.id, taskId: d.id, itemId: "item-a", origin: "d-gate",
          expectedPolicyRef: active.policyRef, expectedPlanRef: active.planRef!, selectedFiles: ["tests/a.test.ts"],
        });
        expect(result).toMatchObject({ ok: false, code: "delivery-anchor-mismatch" });
        expect(service.snapshotSync().contracts!.runs.size).toBe(0);
      } finally {
        await execution.dispose();
      }
      const anchoredExecution = await createContractProductionExecution({
        service, ctx, artifacts, timeoutMs: () => 60_000,
      }, { taskId: d.id, sessionId: d.sessionId, agentCwd: anchor.worktreeDir, action: "d-gate" });
      try {
        const result = await anchoredExecution.run({
          requestId: "anchored-worktree", chainId: chain.id, taskId: d.id, itemId: "item-a", origin: "d-gate",
          expectedPolicyRef: active.policyRef, expectedPlanRef: active.planRef!, selectedFiles: ["tests/a.test.ts"],
        });
        expect(result.ok, JSON.stringify(result)).toBe(true);
        if (!result.ok) throw new Error(JSON.stringify(result));
        expect(result.value.before.worktreeDir).toBe(anchor.worktreeDir);
        expect(await anchoredExecution.verifyCurrentInputs(result.value)).toBe(true);
      } finally {
        await anchoredExecution.dispose();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("sends the publication fail-closed view to a W3 first-card followup", async () => {
    // W3 creation requires a final D that carries a real accepted delivery
    // review, so the fixture completes a genuine DT review through the
    // production completion path before the W3 card can exist.
    const fixture = await reviewCompletionFixture({ phaseReady: true, runtimePhaseReceipts: true });
    fixtures.push(fixture);
    const { chainId, d, dt, service } = fixture;
    await service.completeTask(dt.id, fixture.accepted(), "dt", { boundTaskId: dt.id });
    const w3 = await seedV2TaskFact(service, {
      chainId, title: "W3 publish", assignee: "w", mode: "kb", parents: [d.id],
    });
    expect(w3.parents).toEqual([d.id]);
    const { agents, captured } = capturingAgents();
    const runner = new AgentRunner(
      fakeCtx(agents) as never,
      service,
      stubConfigProvider({ storageDir: fixture.eventDir }),
      {} as never,
    );
    await runner.runTask(w3.id, await reservePromptRuntime(service, w3.id));

    expect(captured).toHaveLength(1);
    const prompt = captured[0]!;
    const contractState = service.snapshotSync().contracts!;
    const activePlan = contractState.active.get(chainId)!.planRef!;
    const planBody = contractState.plans.get(`${activePlan.id}:${activePlan.revision}`)!.body;
    const activePolicy = contractState.active.get(chainId)!.policyRef;
    const policyBody = contractState.policies.get(`${activePolicy.id}:${activePolicy.revision}`)!.body;
    // W3 has no contract read path, so the approved policy and the adopted
    // plan stay inline and have to stay complete.
    expect(prompt).not.toContain("kanban_get_execution_contract");
    expect(inlineContractBody(prompt, "Approved active policy ref=")).toEqual(policyBody);
    expect(inlineContractBody(prompt, "Adopted active plan ref=")).toEqual(planBody);

    const checklistProjection = withControlledChecklist(service.snapshotSync(), chainId);
    const checklistPrompt = buildContext(stubConfigProvider(), w3, checklistProjection.state, false);
    expect(checklistPrompt).toContain("scenario=首卡");
    expect(checklistPrompt).toContain(checklistProjection.artifactsPath);
    expect(checklistPrompt).toContain(checklistProjection.tasksPath);
    expect(checklistPrompt).toContain("只读不得代勾");

    expect(prompt).toContain(`role=w3; kernel=w; phase=w3; chainId=${chainId}; taskId=${w3.id}; contractVersion=v2; scenario=首卡`);
    expect(prompt).toContain("## 本轮任务");
    expect(prompt).toContain("## 依据与边界");
    expect(prompt).toContain("## 交付与受阻处理");
    expect(prompt).toContain("publicationCheckpoint=missing");
    expect(prompt).toContain("publication-blocked");
    expect(prompt).toContain(`acceptedReview=review:${dt.id}`);
    expect(prompt).toContain("- delivery keys (handoff.metadata; derived from describeRoleDelivery):");
    expect(prompt).not.toContain("## Legacy execution contract");
  });

  it("sends the rejected delivery issues and the rework D to a DT rework followup", async () => {
    // The rework DT card is a new card whose parent is the rework D, not the
    // rejected root D. The prompt must carry the open issues of the failed
    // review and bind the rework delivery as the current review target.
    const root = realpathSync(mkdtempSync(join(tmpdir(), "v2-dt-rework-prompt-")));
    const dir = join(root, "dsh");
    const { repo } = createRegisteredFixtureRepo(root);
    const ctx = new Context();
    let greenCalls = 0;
    ctx.provide("shell" as never, {
      resolve: (request: Record<string, unknown>) => ({ ...request, stdoutMaxBytes: 65536 }),
      execute: async (request: { command: string }) => {
        if (request.command.includes("'lint'")) {
          return {
            kill: () => true,
            result: async () => ({
              exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
              stdout: { text: "0 errors", truncated: false },
              stderr: { text: "0 warnings", truncated: false },
            }),
          };
        }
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
      const d = await seedV2TaskFact(service, {
        chainId, title: "D delivery", assignee: "d", mode: "execute",
        body: `TARGET_REPO=${repo}`, parents: [plan.id],
      });
      const dt = await seedV2TaskFact(service, {
        chainId, title: "DT review", assignee: "dt", mode: "review-impl", parents: [d.id],
      });
      const issue = {
        severity: "high" as const, title: "repair required", detail: "repair the rejected delivery",
        location: "tests/a.test.ts", basis: "approved target target-a", problem: "delivery was rejected",
        refs: ["target-a"], resolved: false,
      };
      const completeD = async (taskId: string, title: string) => {
        const worktree = await startV2D(service, taskId, join(root, "delivery-storage"));
        const redRunId = await captureProductionRed(service, taskId, worktree, artifacts);
        const greenRun = await executeProductionGreen(
          service, taskId, worktree, artifacts, `request-green-${taskId}`,
        );
        const branch = git(worktree, "branch", "--show-current").trim();
        const commitHash = git(worktree, "rev-parse", "HEAD").trim();
        const completionTool = buildKanbanTools(service, () => ({ actor: "d", boundTaskId: taskId }))
          .find(tool => (tool as { name?: string }).name === "kanban_complete")!;
        await invokeTool(completionTool, {
          taskId, summary: title,
          metadata: {
            changed_files: [], commit_hash: commitHash, branch, worktree_dir: worktree,
            no_code_change: {
              commit_hash: commitHash, scenario_refs: ["target-a"], verification_refs: [greenRun.id],
            },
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
        expect(greenRunRef).toBe(greenRun.id);
        return greenRun;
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
        followup: { title: "DT re-review", assignee: "dt", mode: "review-impl", body: "DT_REWORK_PERSISTED_BODY" },
      }, "system");
      expect(cycle).not.toBeNull();
      const reworkD = cycle!.rework;
      const reviewDt = cycle!.review;
      expect(reworkD).toMatchObject({ reworkOfTaskId: d.id, assignee: "d", mode: "execute" });
      expect(reviewDt).toMatchObject({ parents: [reworkD.id], assignee: "dt", mode: "review-impl" });
      const reworkGreen = await completeD(reworkD.id, "rework D delivery");

      const checklistProjection = withControlledChecklist(service.snapshotSync(), chainId);
      const checklistPrompt = buildContext(stubConfigProvider(), reviewDt, checklistProjection.state, false);
      expect(checklistPrompt).toContain("scenario=返工");
      expect(checklistPrompt).toContain(checklistProjection.tasksPath);
      expect(checklistPrompt).toContain("只读不得代勾");

      const { agents, captured } = capturingAgents();
      const runner = new AgentRunner(fakeCtx(agents) as never, service, stubConfigProvider(), {} as never, undefined, OCR_AVAILABLE);
      const dtTarget = { kind: "task" as const, chainId, taskId: reviewDt.id };
      const dtRound = await service.openRuntimeRound(dtTarget);
      const dtIdentity = await service.reserveRuntimeAttempt(dtTarget, dtRound.id);
      await runner.runTask(reviewDt.id, dtIdentity);

      expect(captured).toHaveLength(1);
      const prompt = captured[0]!;
      const auditContracts = service.snapshotSync().contracts!;
      const auditActive = auditContracts.active.get(chainId)!;
      // The rework DT card has a contract read path: the prompt names the
      // tool, the tool output carries the policy and the plan it re-reviews.
      expect(prompt).toContain("kanban_get_execution_contract");
      const auditPolicy = auditContracts.policies.get(`${auditActive.policyRef.id}:${auditActive.policyRef.revision}`)!.body;
      const auditPlan = auditContracts.plans.get(`${auditActive.planRef!.id}:${auditActive.planRef!.revision}`)!.body;
      expect(prompt).not.toContain(JSON.stringify(auditPolicy));
      expect(prompt).not.toContain(JSON.stringify(auditPlan));
      const auditContract = await readContractThroughTool(service, reviewDt.id, "dt");
      expect(auditContract.ok).toBe(true);
      expect(auditContract.policy.body).toEqual(auditPolicy);
      expect(auditContract.plan.body).toEqual(auditPlan);

      expect(prompt).toContain(`role=dt; kernel=dt; phase=dt; chainId=${chainId}; taskId=${reviewDt.id}; contractVersion=v2; scenario=返工`);
      expect(prompt).toContain("## 本轮任务");
      expect(prompt).toContain("- 当前任务 body（任务说明，非合同）：\nDT_REWORK_PERSISTED_BODY");
      expect(prompt).toContain("## 依据与边界");
      expect(prompt).toContain("## 交付与受阻处理");
      expect(prompt).toContain(`currentTarget.taskId=${reworkD.id}`);
      expect(prompt).toContain(reworkGreen.after.inputDigest);
      expect(prompt).toContain(planRef.id);
      expect(prompt).toContain(service.snapshotSync().contracts!.active.get(chainId)!.policyRef.id);
      expect(prompt).toContain("repair required");
      expect(prompt).not.toContain("## Legacy execution contract");
      expect(greenCalls).toBe(0);
      expect([...service.snapshotSync().contracts!.runs.values()]
        .filter(run => run.origin === "d-gate" && (run.taskId === d.id || run.taskId === reworkD.id))).toHaveLength(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("sends the pending publication checkpoint and the user recovery direction to a W3 resume followup", async () => {
    // A W3 that was already claimed and then blocked is a resume, not a first
    // card. The pending publication checkpoint is the durable fact that says
    // a write may already exist, so the prompt has to carry its step.
    const fixture = await reviewCompletionFixture({ phaseReady: true, runtimePhaseReceipts: true, richContract: true });
    fixtures.push(fixture);
    const { chainId, d, dt, service, planRef, policyRef } = fixture;
    await service.completeTask(dt.id, fixture.accepted(), "dt", { boundTaskId: dt.id });
    const acceptedReview = service.snapshotSync().contracts!.reviews.get(dt.id)!;
    const w3 = await seedV2TaskFact(service, {
      chainId, title: "W3 publish", assignee: "w", mode: "kb", parents: [d.id],
      body: "W3_PERSISTED_RESUME_BODY",
    });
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
      stubConfigProvider({ storageDir: fixture.eventDir }),
      {} as never,
    );
    await runner.runTask(w3.id, await reservePromptRuntime(service, w3.id));

    expect(captured).toHaveLength(1);
    const prompt = captured[0]!;
    const checklistProjection = withControlledChecklist(service.snapshotSync(), chainId);
    const checklistPrompt = buildContext(stubConfigProvider(), w3, checklistProjection.state, true);
    expect(checklistPrompt).toContain(checklistProjection.artifactsPath);
    expect(checklistPrompt).toContain(checklistProjection.tasksPath);
    expect(checklistPrompt).toContain("只读不得代勾");

    const contractState = service.snapshotSync().contracts!;
    const active = contractState.active.get(chainId)!;
    const currentPolicy = contractState.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`)!;
    const currentPlan = contractState.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!;
    for (const [marker, expected] of [["Approved active policy ref=", currentPolicy.body], ["Adopted active plan ref=", currentPlan.body]] as const) {
      // W3 has no contract read path: the resumed prompt has to carry the
      // current policy and plan inline, field by field and complete.
      expect(inlineContractBody(prompt, marker)).toEqual(expected);
    }
    expect(currentPolicy.body.gaps.length).toBeGreaterThan(0);
    expect(currentPolicy.body.dependencyGrants.length).toBeGreaterThan(0);
    expect(currentPlan.body.artifactRefs.length).toBeGreaterThan(0);
    expect(currentPlan.body.bootstrap.length).toBeGreaterThan(0);
    expect(currentPlan.body.dependencies.length).toBeGreaterThan(0);

    expect(prompt).toContain(`role=w3; kernel=w; phase=w3; chainId=${chainId}; taskId=${w3.id}; contractVersion=v2; scenario=续跑`);
    expect(prompt).toContain("## 本轮任务");
    expect(prompt).toContain("## 依据与边界");
    expect(prompt).toContain("## 交付与受阻处理");
    // The pending checkpoint is bound, so the W3 does not publish blind.
    expect(prompt).toContain(`publicationCheckpoint=requested:${contentDigest}`);
    expect(prompt).toContain("Read the original page before writing again.");
    expect(prompt).toContain("publication-blocked");
    expect(prompt).toContain("pagePath=projects/repo/ch_chain/t_task.md");
    expect(prompt).toContain("- 当前任务 body（任务说明，非合同）：\nW3_PERSISTED_RESUME_BODY");
    expect(prompt).toContain(`- ${acceptedReview.result.path} [`);
    expect(prompt).toContain(`accepted review ${dt.id}`);
    expect(prompt).toContain(`review:${dt.id}`);
    expect(prompt).toContain(acceptedReview.result.path);
    expect(prompt).toContain(`acceptedReview=review:${dt.id}`);
    expect(prompt).not.toContain("## Legacy execution contract");
  });

  it("sends the rejected delivery issues and the active plan to a D rework followup", async () => {
    // The rework D card is the only executor of the fix. It must see the
    // open issues of the failed DT review, the still-active plan it has to
    // implement, and the environment it works in.
    const root = realpathSync(mkdtempSync(join(tmpdir(), "v2-role-d-rework-")));
    const dir = join(root, "dsh");
    const { repo } = createRegisteredFixtureRepo(root);
    const service = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")),
      (review, state) => resolveReviewDeliveryContext(state, review, "dt"),
      () => "acceptance",
    );
    const { chain, plan, artifacts } = await v2Chain(service, repo, {
      targetBranch: "feature/contracts", withApprovedGap: true, greenfield: true,
    });
    service.setContractArtifactStore(artifacts);
    const chainId = chain.id;
    const d = await seedV2TaskFact(service, {
      chainId, title: "D delivery", assignee: "d", mode: "execute",
      body: `TARGET_REPO=${repo}`,
      parents: [plan.id],
    });
    const dt = await seedV2TaskFact(service, {
      chainId, title: "DT review", assignee: "dt", mode: "review-impl", parents: [d.id],
    });
    const worktree = await startV2D(service, d.id, join(root, "delivery-storage"));
    const taskBranch = git(worktree, "branch", "--show-current").trim();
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
    const commitHash = git(worktree, "rev-parse", "HEAD").trim();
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
        changed_files: [], commit_hash: commitHash, branch: taskBranch, worktree_dir: worktree,
        no_code_change: {
          commit_hash: commitHash, scenario_refs: ["target-a"], verification_refs: [runId],
        },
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
      followup: { title: "DT re-review", assignee: "dt", mode: "review-impl", body: "DT_REWORK_PERSISTED_BODY" },
    }, "system");
    expect(cycle).not.toBeNull();
    const reworkD = cycle!.rework;
    expect(reworkD).toMatchObject({
      reworkOfTaskId: d.id,
      reworkReviewTaskId: dt.id,
      assignee: "d",
      mode: "execute",
    });
    const persistedChain = service.snapshotSync().chains.get(chainId)!;
    const persistedSpec = service.snapshotSync().specCards.get(persistedChain.specCardId!)!;
    expect(persistedSpec.greenfield).toBe(true);

    expect(reworkD.reworkOfTaskId).toBe(d.id);
    expect(reworkD.reworkReviewTaskId).toBe(dt.id);
    expect(reworkD.parents).toEqual([plan.id]);
    const reworkTarget = { kind: "task" as const, chainId, taskId: reworkD.id };
    const reworkRound = await service.openRuntimeRound(reworkTarget);
    const reworkIdentity = await service.reserveRuntimeAttempt(reworkTarget, reworkRound.id);
    const sourceCommit = service.snapshotSync().handoffs.get(d.id)!.metadata["commit_hash"];
    if (typeof sourceCommit !== "string") throw new Error("missing persisted source D commit");
    const reworkAnchor = await prepareDeliveryWorktree({
      chainId, taskId: reworkD.id, repoDir: repo, storageDir: join(root, "delivery-storage"),
      baseSha: sourceCommit, sourceTaskId: d.id,
    });
    await service.bindRuntimeDeliveryAnchor(reworkIdentity, reworkAnchor);
    const replayed = new KanbanService(
      new FileEventStore(dir), undefined,
      new FileEventStore<never>(join(dir, "planning")),
      (review, state) => resolveReviewDeliveryContext(state, review, "dt"),
      () => "acceptance",
    ).snapshotSync();
    expect(replayed.runtime.deliveryAnchors.get(reworkD.id)).toMatchObject({
      repoDir: repo,
      worktreeDir: reworkAnchor.worktreeDir,
      branch: reworkAnchor.branch,
      baseSha: sourceCommit,
      sourceTaskId: d.id,
    });
    const prompt = buildContext(stubConfigProvider(), replayed.tasks.get(reworkD.id)!, replayed, false);
    expect(prompt).toContain(`role=d; kernel=d; phase=d; chainId=${chainId}; taskId=${reworkD.id}; contractVersion=v2; scenario=返工`);
    expect(prompt).toContain("greenfield=true");
    expect(prompt).toContain("greenfield 目标（已批准事实）");
    expect(prompt).toContain(`spec:${persistedSpec.id}`);
    expect(prompt).toContain("repair required");
    expect(prompt).toContain(`repoDir=${repo}`);
    expect(prompt).toContain(`worktreeDir=${reworkAnchor.worktreeDir}`);
    expect(prompt).toContain(`baseSha=${sourceCommit}`);
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  it("sends the user's continuation direction to a D interrupted-task followup", async () => {
    // A moved worktree is a runtime interruption. The owner continues the same
    // task with an explicit note; the note does not replace the system stop fact.
    const dir = mkdtempSync(join(tmpdir(), "v2-role-d-resume-"));
    const repo = mkdtempSync(join(tmpdir(), "v2-role-d-resume-repo-"));
    try {
      git(repo, "init", "--quiet", "-b", "main");
      git(repo, "config", "user.name", "fixture");
      git(repo, "config", "user.email", "fixture@example.invalid");
      writeFileSync(join(repo, "README.md"), "baseline\n");
      git(repo, "add", "README.md");
      git(repo, "commit", "--quiet", "-m", "baseline");
      const service = new KanbanService(
        new FileEventStore(dir), undefined,
        new FileEventStore<never>(join(dir, "planning")),
        (review, state) => resolveReviewDeliveryContext(state, review, "dt"),
        () => "acceptance",
      );
      const { chain, plan } = await v2Chain(service, repo, {});
      const d = await seedV2TaskFact(service, {
        chainId: chain.id, title: "D resume card", assignee: "d", mode: "execute",
        body: `TARGET_REPO=${repo}`,
        parents: [plan.id],
      });
      const target = { kind: "task" as const, chainId: chain.id, taskId: d.id };
      await startV2D(service, d.id, join(dir, "delivery-storage"));
      const interruptedIdentity = service.currentRuntimeIdentityForTask(d.id, d.sessionId);
      if (!interruptedIdentity) throw new Error("D fixture did not activate its anchored runtime attempt");
      const interruptionId = randomUUID();
      await service.interruptRuntime(interruptedIdentity, {
        id: interruptionId, identity: interruptedIdentity, target,
        code: "runtime-unavailable", category: "environment-unavailable",
        source: "host", confidence: "verified",
        detail: "execution interrupted: the worktree was moved", evidenceRefs: [],
      });
      const continuation = await runtimeControlFor(service).continueFromBoard({
        requestId: `continue-${d.id}`,
        target,
        expectedInterruptionId: interruptionId,
        continuationNote: "Keep the existing worktree; do not recreate it.",
      }, quiescenceHostStub());
      if (!continuation.ok) throw new Error(`D continuation failed: ${continuation.code}: ${continuation.detail}`);

      const { agents, captured } = capturingAgents();
      const runner = new AgentRunner(
        fakeCtx(agents) as never,
        service,
        stubConfigProvider(),
        {} as never,
        undefined,
        { storageDir: join(dir, "delivery-storage") } as never,
      );
      const identity = await service.reserveRuntimeAttempt(target, continuation.roundId);
      await runner.runTask(d.id, identity);

      expect(captured).toHaveLength(1);
      const prompt = captured[0]!;
      const auditContracts = service.snapshotSync().contracts!;
      const auditActive = auditContracts.active.get(chain.id)!;
      const expectedPolicy = auditContracts.policies.get(`${auditActive.policyRef.id}:${auditActive.policyRef.revision}`)!.body;
      const expectedPlan = auditContracts.plans.get(`${auditActive.planRef!.id}:${auditActive.planRef!.revision}`)!.body;
      for (const [marker, expected] of [["Approved active policy ref=", expectedPolicy], ["Adopted active plan ref=", expectedPlan]] as const) {
        // D has a contract read path: the resumed prompt names the tool and
        // the tool output carries the current policy and plan.
        const position = prompt.indexOf(marker);
        expect(position).toBeGreaterThanOrEqual(0);
        expect(prompt).toContain("kanban_get_execution_contract");
        expect(prompt).not.toContain(JSON.stringify(expected));
      }
      const resumedContract = await readContractThroughTool(service, d.id, "d");
      expect(resumedContract.ok).toBe(true);
      expect(resumedContract.policy.body).toEqual(expectedPolicy);
      expect(resumedContract.plan.body).toEqual(expectedPlan);

      expect(prompt).toContain(`role=d; kernel=d; phase=d; chainId=${chain.id}; taskId=${d.id}; contractVersion=v2; scenario=续跑`);
      expect(prompt).toContain("## 本轮任务");
      expect(prompt).toContain("Keep the existing worktree; do not recreate it.");
      expect(prompt).toContain("execution interrupted: the worktree was moved");
      expect(prompt).toContain("human continuation note（人工续跑说明，非授权、非停因、非合同）：Keep the existing worktree; do not recreate it.");
      expect(prompt).toContain("环境复审由你结合本项目规范判断；插件不做自动探测，也不推断环境已恢复。");
      expect(prompt).toContain("若无法核实，说明缺少的条件或证据；只继续不依赖该条件的工作，不要把推测当成恢复结论或绕过完成闸门。");
      expect(prompt).toContain("- 当前任务 body（任务说明，非合同）：\nTARGET_REPO=" + repo);
      expect(prompt).not.toContain("阻塞原因=");
      expect(prompt).not.toContain("解阻记录=");
      expect(prompt).toContain("nextAction=");
      expect(prompt).toContain("- delivery keys (handoff.metadata; derived from describeRoleDelivery):");
      expect(prompt).not.toContain("## Legacy execution contract");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("sends the user recovery direction to a DT resume followup", async () => {
    // A DT card that was blocked and released by a human resumes on the same
    // card and has to see both the block reason and the human direction.
    const fixture = await reviewCompletionFixture({
      claimDt: false,
      phaseReady: true,
      runtimePhaseReceipts: true,
      richContract: true,
      dBody: `TARGET_REPO=${join(tmpdir(), 'v2-dt-resume-repo')}`,
      dtBody: "DT_RESUME_EXACT_BODY",
    });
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
      stubConfigProvider({ storageDir: fixture.eventDir }),
      {} as never,
      undefined,
      OCR_AVAILABLE,
    );
    await runner.runTask(dt.id, await reservePromptRuntime(service, dt.id));

    expect(captured).toHaveLength(1);
    const prompt = captured[0]!;
    const checklistProjection = withControlledChecklist(service.snapshotSync(), chainId);
    const checklistPrompt = buildContext(stubConfigProvider(), dt, checklistProjection.state, true);
    expect(checklistPrompt).toContain(checklistProjection.artifactsPath);
    expect(checklistPrompt).toContain(checklistProjection.tasksPath);
    expect(checklistPrompt).toContain("只读不得代勾");

    const contractState = service.snapshotSync().contracts!;
    const active = contractState.active.get(chainId)!;
    const currentPolicy = contractState.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`)!;
    const currentPlan = contractState.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!;
    for (const [marker, expected] of [["Approved active policy ref=", currentPolicy.body], ["Adopted active plan ref=", currentPlan.body]] as const) {
      const position = prompt.indexOf(marker);
      expect(position).toBeGreaterThanOrEqual(0);
      // DT has a contract read path: the resumed prompt names the tool and
      // the tool output carries the current policy and plan.
      expect(prompt).toContain("kanban_get_execution_contract");
      expect(prompt).not.toContain(JSON.stringify(expected));
    }
    const resumedContract = await readContractThroughTool(service, dt.id, "dt");
    expect(resumedContract.ok).toBe(true);
    expect(resumedContract.policy.body).toEqual(currentPolicy.body);
    expect(resumedContract.plan.body).toEqual(currentPlan.body);
    expect(currentPolicy.body.gaps.length).toBeGreaterThan(0);
    expect(currentPolicy.body.dependencyGrants.length).toBeGreaterThan(0);
    expect(currentPlan.body.artifactRefs.length).toBeGreaterThan(0);
    expect(currentPlan.body.bootstrap.length).toBeGreaterThan(0);
    expect(currentPlan.body.dependencies.length).toBeGreaterThan(0);

    expect(prompt).toContain(`role=dt; kernel=dt; phase=dt; chainId=${chainId}; taskId=${dt.id}; contractVersion=v2; scenario=续跑`);
    expect(prompt).toContain("## 本轮任务");
    expect(prompt).toContain("- 当前任务 body（任务说明，非合同）：\nDT_RESUME_EXACT_BODY");
    expect(prompt).toContain("ocr is installed now; continue the same review.");
    expect(prompt).toContain("recovery.blockReason=review-tool-unavailable: ocr was not installed");
    expect(prompt).toContain("recovery.unblockReason=Human approved resuming the DT review.");
    expect(prompt).toContain("nextAction=");
    expect(prompt).toContain("- delivery keys (handoff.metadata; derived from describeRoleDelivery):");
    expect(prompt).not.toContain("## Legacy execution contract");
  });
});
