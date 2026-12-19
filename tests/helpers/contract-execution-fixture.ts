import { createHash } from 'node:crypto';
import type {
  ArtifactRef, ApprovalReceipt, CodeState, ContractArtifactStore, ContractEvent,
  ContractIndex, PlanBody, PolicyBody, Ref, RepoBinding, RunOrigin, RunRequest, VerificationItem, Versioned,
} from '../../src/domain/execution-contract.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { emptyContractIndex, applyContractEvent } from '../../src/domain/contract-projection.js';
import { countTrueGreenFailures } from '../../src/domain/contract-budget.js';
import { shellExecFrom } from '../../src/services/shell-runner.js';
import type { ContractExecutionCommitGuard, ContractExecutionDependencies } from '../../src/services/contract-execution.js';
import type { RuntimeIdentity } from '../../src/domain/runtime-execution.js';

const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
const equal = (left: unknown, right: unknown): boolean => canonicalDigest(left) === canonicalDigest(right);
export const SELECTED_TEST_FILE = 'tests/odd name;$(touch forbidden).test.ts';

type FakeExecutionEntry = {
  action: RunOrigin;
  caller: { taskId: string; sessionId: string; role: 'd' | 'dt' | 'system'; runtimeIdentity?: RuntimeIdentity };
};

export interface FakeShellResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  aborted: boolean;
  infrastructureError?: string | null;
  timeoutMs: number;
  stdout: { text: string; truncated: boolean; spillPath?: string };
  stderr: { text: string; truncated: boolean; spillPath?: string };
}

export class MemoryExecutionArtifacts implements ContractArtifactStore {
  readonly json = new Map<string, unknown>();
  readonly output = new Map<string, string>();
  readonly spillContent = new Map<string, string>();
  failOutputWrites = false;

  async verifyOutput(runId: string, stream: 'stdout' | 'stderr', ref: ArtifactRef): Promise<boolean> {
    const value = this.output.get(`${runId}/${stream}`);
    return value !== undefined && ref.path === `runs/${runId}/${stream}.log`
      && ref.complete && ref.mediaType === 'text/plain' && hash(value) === ref.sha256;
  }

  async putJson(value: unknown): Promise<ArtifactRef> {
    // The production artifact store addresses canonical JSON, so the sha256
    // must be the canonical digest. Using plain JSON.stringify here made every
    // stored artifact unreadable to the production integrity check.
    const sha256 = canonicalDigest(value);
    const ref = { path: `objects/${sha256}.json`, sha256, mediaType: 'application/json', complete: true };
    this.json.set(ref.path, structuredClone(value));
    return ref;
  }

  async readJson(ref: ArtifactRef): Promise<unknown> {
    const value = this.json.get(ref.path);
    if (value === undefined) throw new Error('Unknown JSON artifact');
    return structuredClone(value);
  }

  async putOutput(runId: string, stream: 'stdout' | 'stderr', input: {
    text: string; truncated: boolean; spillPath?: string;
  }): Promise<ArtifactRef> {
    if (this.failOutputWrites) throw new Error('artifact output storage unavailable');
    let text = input.text;
    let complete = !input.truncated;
    if (input.spillPath) {
      const content = this.spillContent.get(input.spillPath);
      if (content === undefined) throw new Error('spill unavailable');
      text = content;
      complete = true;
    }
    const key = `${runId}/${stream}`;
    this.output.set(key, text);
    return {
      path: `runs/${runId}/${stream}.log`, sha256: hash(text),
      mediaType: 'text/plain', complete,
    };
  }

  async readOutput(runId: string, stream: 'stdout' | 'stderr', ref: ArtifactRef): Promise<string> {
    const value = this.output.get(`${runId}/${stream}`);
    if (value === undefined || ref.path !== `runs/${runId}/${stream}.log`
      || !ref.complete || ref.mediaType !== 'text/plain' || hash(value) !== ref.sha256) {
      throw new Error('bound output is unavailable');
    }
    return value;
  }
}

export function codeState(repo: CodeState['repo'], worktreeDir: string, input: string, coverage: CodeState['inputCoverage'] = 'complete', branch = 'feature/contract'): CodeState {
  const inputs = [{ path: `inputs/${input}.txt`, sha256: hash(input), mediaType: 'text/plain', complete: true }];
  const state = {
    repo, worktreeDir, branch, headSha: null,
    inputs, inputCoverage: coverage,
  };
  return { ...state, inputDigest: canonicalDigest({
    repo: state.repo, worktreeDir: state.worktreeDir, branch: state.branch,
    inputs: state.inputs, inputCoverage: state.inputCoverage,
  }) };
}

export function createContractExecutionFixture() {
  const repo = {
    repoDir: '/repo', commonGitDir: '/repo/.git', baselineSha: null, targetBranch: 'main',
  };
  const policyBody: PolicyBody = {
    repo,
    targets: [{ id: 'target-tests', text: 'Run selected tests', mandatory: true }],
    runnerConstraints: ['Use the declared test runner'],
    dependencyGrants: [], environmentEffects: [],
    verificationRequirements: [{ targetId: 'target-tests', layer: 'unit', method: 'automated', gapId: null }],
    exactFiles: [SELECTED_TEST_FILE], gaps: [], featurePushRequired: false,
  };
  const policyRef: Ref = { id: 'policy-1', revision: 1, digest: canonicalDigest(policyBody) };
  const approval: ApprovalReceipt = {
    id: 'approval-1', requestId: 'approval-request-1', candidateDigest: policyRef.digest,
    context: { kind: 'planning', sessionId: 'session-d', repoDir: repo.repoDir },
    decision: 'approved', source: 'userQuestions', answeredAt: 1,
  };
  const policy: Versioned<PolicyBody> = {
    ref: policyRef, body: policyBody, previous: null, sourceRefs: [approval.id],
  };
  const sourceRef = `source:${SELECTED_TEST_FILE}`;
  const sourceArtifact: ArtifactRef = {
    path: 'inputs/spec-test', sha256: hash('source bytes'), mediaType: 'text/plain', complete: true,
  };
  const planBody: PlanBody = {
    policyRef,
    items: [{
      id: 'verify-selected-tests', obligationIds: ['obligation-tests'], targetIds: ['target-tests'],
      method: 'automated', layer: 'unit', runner: 'vitest',
      argv: ['npm', 'test', '--', '{testFiles}'], cwd: '.', sourceRefs: [sourceRef],
      selection: { kind: 'files', values: [SELECTED_TEST_FILE] },
      expectedAssertions: ['The selected assertions execute'], evidenceRequirements: ['raw stdout and stderr'], gapId: null,
    }],
    constraintEvidence: [{ constraintIndex: 0, sourceRefs: [sourceRef], explanation: 'The declared runner satisfies the constraint' }],
    artifactRefs: [sourceArtifact], bootstrap: [], dependencies: [],
  };
  const planRef: Ref = { id: 'plan-1', revision: 1, digest: canonicalDigest(planBody) };
  const plan: Versioned<PlanBody> = { ref: planRef, body: planBody, previous: null, sourceRefs: [sourceRef] };
  const chainId = 'chain-1';
  const initial = emptyContractIndex();
  initial.active.set(chainId, { policyRef, planRef });
  initial.budgetLimits.set(`${chainId}:obligation-tests`, 5);
  initial.policies.set(`${policyRef.id}:${policyRef.revision}`, policy);
  initial.plans.set(`${planRef.id}:${planRef.revision}`, plan);
  initial.obligationBindings.set(`${chainId}:${planRef.id}:${planRef.revision}:${planBody.items[0]!.id}`, {
    itemId: planBody.items[0]!.id,
    obligationIds: planBody.items[0]!.obligationIds,
    basisRefs: ['approved-obligation'],
  });
  initial.approvals.set(approval.id, approval);
  initial.consumedApprovals.set(approval.id, canonicalDigest(approval));

  const request: RunRequest = {
    requestId: 'request-1', chainId, taskId: 'task-d', itemId: 'verify-selected-tests',
    origin: 'd-gate', expectedPolicyRef: policyRef, expectedPlanRef: planRef,
    selectedFiles: [SELECTED_TEST_FILE],
  };
  const before = codeState(repo, '/repo/.worktrees/feature', 'source-before');
  const after = codeState(repo, '/repo/.worktrees/feature', 'source-before');
  const snapshots: CodeState[] = [before, after];
  const trace: string[] = [];
  const events: ContractEvent[] = [];
  let index: ContractIndex = initial;
  let currentResult: FakeShellResult = {
    exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 10_000,
    stdout: { text: 'custom checks finished', truncated: false },
    stderr: { text: '', truncated: false },
  };
  let resultError: string | null = null;
  let selectionOverride: readonly string[] | null = null;
  let sourcesAvailable = true;
  let resultGate: Promise<void> | null = null;
  let releaseResult: (() => void) | null = null;
  let resolveExecuted!: () => void;
  let resolveResultStarted!: () => void;
  const executed = new Promise<void>(resolve => { resolveExecuted = resolve; });
  const resultStarted = new Promise<void>(resolve => { resolveResultStarted = resolve; });
  let idCounter = 0;
  let time = 100;
  let lastResolve: Record<string, unknown> | null = null;

  const shell = {
    resolve(req: Record<string, unknown>) {
      trace.push('resolve');
      lastResolve = { ...req };
      return { stdoutMaxBytes: 65536, onExpiry: 'kill', ...req };
    },
    async execute(_spec: unknown) {
      trace.push('execute');
      resolveExecuted();
      return {
        kill() { trace.push('kill'); return true; },
        async result() {
          trace.push('result');
          resolveResultStarted();
          if (resultGate) await resultGate;
          if (resultError !== null) throw new Error(resultError);
          const aborted = Boolean((lastResolve?.signal as AbortSignal | undefined)?.aborted);
          return structuredClone({ ...currentResult, ...(aborted ? { aborted: true } : {}) });
        },
      };
    },
  };
  const artifacts = new MemoryExecutionArtifacts();
  const caller = { taskId: request.taskId, sessionId: 'session-d', role: 'd' as const };
  let currentCaller: typeof caller | null = caller;
  let currentEntry: FakeExecutionEntry | null = { action: 'd-gate', caller };
  let currentAction: RunOrigin = 'd-gate';
  let failCommitType: string | null = null;
  let runtimeGreenBudget: { count: number; limit: number; reservedCount: number } | null = null;
  let reconciliationWindowIds: readonly string[] | null = ['window-reconciled'];
  let runtimeGreenBudgetAtNextRequest: { count: number; limit: number; reservedCount: number } | null = null;
  const guards: ContractExecutionCommitGuard[] = [];
  let snapshotHook: ((phase: 'before' | 'after') => void) | null = null;
  const snapshotInputs: Parameters<ContractExecutionDependencies['snapshot']>[0][] = [];
  const dependencies: ContractExecutionDependencies = {
    getIndex: async () => index,
    commit: async (event: ContractEvent, guard: ContractExecutionCommitGuard) => {
      guards.push(structuredClone(guard));
      if (failCommitType === event.type) return false;
      if (event.type === 'contract/run-requested' && runtimeGreenBudgetAtNextRequest) {
        runtimeGreenBudget = runtimeGreenBudgetAtNextRequest;
        runtimeGreenBudgetAtNextRequest = null;
      }
      const active = index.active.get(guard.chainId);
      if (!active || !equal(active.policyRef, guard.policyRef) || !equal(active.planRef, guard.planRef)) {
        return false;
      }
      if (guard.budgetSnapshot) {
        const actual = guard.budgetSnapshot.map(({ obligationId }) => ({
          obligationId,
          limit: guard.runtimeIdentity ? runtimeGreenBudget?.limit ?? null
            : index.budgetLimits.get(`${guard.chainId}:${obligationId}`) ?? null,
          count: guard.runtimeIdentity ? runtimeGreenBudget?.count ?? null
            : countTrueGreenFailures([...index.failureLedger.values()], guard.chainId, obligationId),
          reservedCount: guard.runtimeIdentity ? runtimeGreenBudget?.reservedCount ?? null : 0,
        }));
        if (!equal(actual, guard.budgetSnapshot)) return false;
      }
      try { index = applyContractEvent(index, event); }
      catch { return false; }
      events.push(structuredClone(event));
      trace.push(event.type + (event.type === 'contract/run-checkpoint' ? `:${event.pending.state}` : ''));
      return true;
    },
    trustedEntry: async () => currentEntry,
    resolveWorktree: async () => '/repo/.worktrees/feature',
    verifyWorktree: async () => true,
    resolveSelection: async (_item: PlanBody['items'][number], selected: readonly string[]) => selectionOverride ?? selected,
    resolveSources: async (refs: readonly string[]) => new Map((sourcesAvailable ? refs : []).map(ref => [ref, sourceArtifact] as const)),
    snapshot: async input => {
      snapshotInputs.push(input);
      snapshotHook?.(input.phase);
      return snapshots.shift() ?? after;
    },
    exec: shellExecFrom({ get: () => shell })!,
    artifacts,
    timeoutMs: async () => 10_000,
    resolveRuntimeGreenBudget: async () => runtimeGreenBudget,
    resolveReconciliationWindowIds: async () => reconciliationWindowIds,
    now: () => time++,
    createId: () => `run-${++idCounter}`,
  };

  return {
    request, dependencies, caller, artifacts, shell, trace, events, guards, snapshotInputs,
    get index() { return index; },
    get lastResolve() { return lastResolve; },
    waitUntilExecuted: () => executed,
    waitUntilResult: () => resultStarted,
    holdResult() {
      resultGate = new Promise<void>(resolve => { releaseResult = resolve; });
      return () => { const current = releaseResult; releaseResult = null; resultGate = null; current?.(); };
    },
    setResult(result: Partial<FakeShellResult>) { currentResult = { ...currentResult, ...result }; },
    rejectResult(message: string) { resultError = message; },
    setSnapshots(...values: CodeState[]) { snapshots.splice(0, snapshots.length, ...values); },
    setSelectionResult(values: readonly string[] | null) { selectionOverride = values; },
    setSourcesAvailable(value: boolean) { sourcesAvailable = value; },
    reviseContract(input: { policyBody?: PolicyBody; item?: Partial<VerificationItem> } = {}) {
      const active = index.active.get('chain-1')!;
      const previousPolicy = index.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`)!;
      const policyBody = input.policyBody ?? previousPolicy.body;
      const policyRef = { ...previousPolicy.ref, digest: canonicalDigest(policyBody) };
      const policy = { ...previousPolicy, ref: policyRef, body: policyBody };
      index.policies.set(`${policyRef.id}:${policyRef.revision}`, policy);
      for (const sourceRef of previousPolicy.sourceRefs) {
        const approval = index.approvals.get(sourceRef);
        if (!approval) continue;
        const revised = { ...approval, candidateDigest: policyRef.digest };
        index.approvals.set(sourceRef, revised);
        index.consumedApprovals.set(sourceRef, canonicalDigest(revised));
      }
      const previousPlan = index.plans.get(`${active.planRef!.id}:${active.planRef!.revision}`)!;
      const planBody = {
        ...previousPlan.body,
        policyRef,
        items: previousPlan.body.items.map((item, itemIndex) => itemIndex === 0 ? { ...item, ...input.item } : item),
      };
      const planRef = { ...previousPlan.ref, digest: canonicalDigest(planBody) };
      index.plans.set(`${planRef.id}:${planRef.revision}`, { ...previousPlan, ref: planRef, body: planBody });
      for (const item of planBody.items) {
        index.obligationBindings.set(`chain-1:${planRef.id}:${planRef.revision}:${item.id}`, {
          itemId: item.id, obligationIds: item.obligationIds, basisRefs: ['approved-obligation'],
        });
      }
      index.active.set('chain-1', { policyRef, planRef });
      request.expectedPolicyRef = policyRef;
      request.expectedPlanRef = planRef;
      return { policy, planBody };
    },
    setItemSourceRefs(refs: readonly string[]) {
      const active = index.active.get('chain-1')!;
      const previousPlanRef = active.planRef;
      if (!previousPlanRef) throw new Error('fixture requires an active plan');
      const planKey = `${previousPlanRef.id}:${previousPlanRef.revision}`;
      const plan = index.plans.get(planKey)!;
      const planBody = {
        ...plan.body,
        items: plan.body.items.map(item => ({ ...item, sourceRefs: [...refs] })),
      };
      const planRef = { ...previousPlanRef, digest: canonicalDigest(planBody) };
      index.plans.set(planKey, { ...plan, ref: planRef, body: planBody });
      index.active.set('chain-1', { ...active, planRef });
      index.obligationBindings.set(`chain-1:${planRef.id}:${planRef.revision}:${planBody.items[0]!.id}`,
        index.obligationBindings.get(`chain-1:${previousPlanRef.id}:${previousPlanRef.revision}:${planBody.items[0]!.id}`)!);
      request.expectedPlanRef = planRef;
    },
    setOutputStoreAvailable(value: boolean) { artifacts.failOutputWrites = !value; },
    setSpill(path: string, content: string) { artifacts.spillContent.set(path, content); },
    setCaller(value: typeof caller | null) {
      currentCaller = value;
      currentEntry = value ? { action: currentAction, caller: value } : null;
    },
    setTrustedAction(action: RunOrigin) {
      currentAction = action;
      if (currentCaller) currentEntry = { action, caller: currentCaller };
    },
    setTrustedEntry(value: FakeExecutionEntry | null) { currentEntry = value; },
    setReconciliationWindowIds(value: readonly string[] | null) { reconciliationWindowIds = value; },
    setCommitFailure(type: ContractEvent['type'] | null) { failCommitType = type; },
    setRuntimeGreenBudget(value: { count: number; limit: number; reservedCount?: number } | null) {
      runtimeGreenBudget = value ? { ...value, reservedCount: value.reservedCount ?? 0 } : null;
    },
    setRuntimeGreenBudgetAtNextRequest(value: { count: number; limit: number; reservedCount: number } | null) {
      runtimeGreenBudgetAtNextRequest = value;
    },
    setBudgetLimit(value: number | undefined) {
      if (value === undefined) index.budgetLimits.delete(`${chainId}:obligation-tests`);
      else index.budgetLimits.set(`${chainId}:obligation-tests`, value);
    },
    setFailureCount(count: number) {
      index.failureLedger.clear();
      for (let n = 0; n < count; n++) {
        const id = `debit-${n + 1}`;
        index.failureLedger.set(id, {
          id, chainId, obligationId: 'obligation-tests', runId: `historical-run-${n + 1}`,
          action: 'debit', debitId: null, assessmentId: `assessment-${n + 1}`,
          basisRefs: [`basis-${n + 1}`], correctionApprovalId: null,
        });
      }
    },
    setSnapshotHook(hook: ((phase: 'before' | 'after') => void) | null) { snapshotHook = hook; },
    seedPendingRun(state: 'requested' | 'running' | 'interrupted' = 'running') {
      const environmentRef: ArtifactRef = {
        path: 'objects/environment.json', sha256: hash('environment'),
        mediaType: 'application/json', complete: true,
      };
      index.pendingRuns.set(request.requestId, {
        request: {
          request, argv: ['npm', 'test', '--', SELECTED_TEST_FILE],
          cwd: '/repo/.worktrees/feature',
          command: `'npm' 'test' '--' '${SELECTED_TEST_FILE}'`,
          sourceArtifacts: [sourceArtifact], selectedFiles: request.selectedFiles, environmentRef,
        },
        before, requestedAt: 100, effectiveTimeoutMs: 10_000, state,
      });
    },
  };
}
