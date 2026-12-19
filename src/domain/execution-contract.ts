import { sha256Utf8 } from './tdd-plan-fingerprint.js';
import type { ReviewIssue } from './types.js';
import type { RuntimeIdentity } from './runtime-execution.js';

export type Ref = Readonly<{ id: string; revision: number; digest: string }>;
export type ArtifactRef = Readonly<{
  path: string; sha256: string; mediaType: string; complete: boolean;
}>;
export type EvidenceRef = Readonly<{ id: string; artifact: ArtifactRef }>;
export type RepoBinding = Readonly<{
  repoDir: string; commonGitDir: string | null;
  baselineSha: string | null;
  /** Approved delivery branch; base and merge defaults apply only when omitted. */
  targetBranch: string;
  baseBranch?: string;
  mergeTarget?: string | null;
  executionDir?: string;
  executionMode?: 'checkout' | 'in-repo-worktree';
  worktreeName?: string;
}>;
export type BranchSemanticsInput = Readonly<{ targetBranch: string; baseBranch?: string; mergeTarget?: string | null }>;

/** Interpret absent legacy values without mutating a persisted binding. */
export function validateBranchSemantics(branches: BranchSemanticsInput): { code: string; nextAction: string } | null {
  if (branches.baseBranch !== undefined && branches.baseBranch !== branches.targetBranch && branches.mergeTarget === undefined) {
    return { code: 'branch-semantics-incomplete', nextAction: 'When baseBranch differs from targetBranch, explicitly provide mergeTarget or null and retry.' };
  }
  if (branches.mergeTarget === 'main' || branches.mergeTarget === 'master') {
    return { code: 'protected-merge-target', nextAction: 'Protected main/master mergeTarget requires manual review; select another mergeTarget or null and retry.' };
  }
  return null;
}

export type AcceptanceTarget = Readonly<{
  id: string; text: string; mandatory: boolean;
}>;
export type DependencyGrant = Readonly<{
  name: string; requestedRange: string;
  scope: 'project-dev' | 'project-prod'; installDir: string;
}>;
export type ApprovedGap = Readonly<{
  id: string; targetIds: readonly string[]; reason: string;
  alternatives: readonly string[]; remainingRisk: string;
  environment: readonly string[];
}>;
export type PolicyBody = Readonly<{
  repo: RepoBinding;
  /** Additional approved repositories delivered by the same D card; `repo` stays the primary binding. */
  additionalRepos?: readonly RepoBinding[];
  targets: readonly AcceptanceTarget[];
  /** Strict approved TDD auditing rejects automated items without a persisted expected-RED run. */
  strictRedAudit?: boolean;
  runnerConstraints: readonly string[];
  /** Proposed classifications confirmed with the policy; absent in historical policies. */
  runnerConstraintKinds?: readonly ('project-recommendation' | 'user-requirement')[];
  dependencyGrants: readonly DependencyGrant[];
  environmentEffects: readonly string[];
  verificationRequirements: readonly {
    targetId: string; layer: string;
    method: 'automated' | 'docs-only' | 'approved-gap'; gapId: string | null;
  }[];
  exactFiles: readonly string[];
  gaps: readonly ApprovedGap[];
  featurePushRequired: boolean;
}>;
export type Versioned<T> = Readonly<{
  ref: Ref; body: T; previous: Ref | null;
  sourceRefs: readonly string[];
}>;
export type VerificationItem = Readonly<{
  id: string; obligationIds: readonly string[]; targetIds: readonly string[];
  method: 'automated' | 'docs-only' | 'approved-gap'; layer: string;
  verificationType?: 'test' | 'command';
  runner: string | null; argv: readonly string[]; cwd: string;
  /** Approved repository index: 0/omitted = primary policy.repo, 1+ = additionalRepos[index-1]. */
  repoIndex?: number;
  sourceRefs: readonly string[];
  selection: { kind: 'files' | 'patterns' | 'discovery'; values: readonly string[] };
  expectedAssertions: readonly string[];
  evidenceRequirements: readonly string[]; gapId: string | null;
}>;
export type PlanBody = Readonly<{
  policyRef: Ref; items: readonly VerificationItem[];
  constraintEvidence: readonly {
    constraintIndex: number; sourceRefs: readonly string[]; explanation: string;
  }[];
  artifactRefs: readonly ArtifactRef[];
  bootstrap: readonly { argv: readonly string[]; writes: readonly string[] }[];
  dependencies: readonly { grant: DependencyGrant; observedVersion: string | null }[];
}>;
export type ApprovalContext =
  | { kind: 'planning'; sessionId: string; repoDir: string }
  | { kind: 'amendment'; chainId: string; taskId: string;
      policyRef: Ref; planRef: Ref; codeDigest: string }
  | { kind: 'budget-correction'; chainId: string; obligationId: string;
      debitIds: readonly string[] };
export type ApprovalReceipt = Readonly<{
  id: string; requestId: string; candidateDigest: string;
  context: ApprovalContext; decision: 'approved';
  source: 'userQuestions'; answeredAt: number;
}>;
/** Planning-only v2 receipt source; legacy receipts and all other approval domains stay userQuestions-only. */
export type PlanningPolicyReceipt = ApprovalReceipt | Readonly<Omit<ApprovalReceipt, 'source'> & { source: 'userMessage' }>;
export type GreenFailureEntry = Readonly<{
  id: string; chainId: string; obligationId: string; runId: string;
  action: 'debit' | 'void'; debitId: string | null;
  assessmentId: string; basisRefs: readonly string[];
  correctionApprovalId: string | null;
}>;
export type TechnicalRecoveryRecord = Readonly<{
  rootId: string; taskId: string;
  operation: 'execution'|'publication'|'delegation'|'review-engine';
  attempt: number; limit: number; progressDigest: string;
  state: 'pending'|'recovered'|'exhausted';
  basisRefs: readonly string[]; lastErrorRef: string | null;
}>;
export type ReviewTarget = Readonly<
  | { kind: 'plan'; taskId: string; policyRef: Ref; planRef: Ref }
  | { kind: 'delivery'; taskId: string; policyRef: Ref; planRef: Ref; codeDigest: string }
>;
export type CodeState = Readonly<{
  repo: RepoBinding; worktreeDir: string; branch: string;
  headSha: string | null; inputDigest: string;
  inputs: readonly ArtifactRef[];
  inputCoverage: 'complete' | 'partial';
}>;
export type RunOrigin = 'd-gate' | 'red-capture' | 'dt-recheck';
export type ProcessFacts = Readonly<{
  exitCode: number | null; signal: string | null;
  timedOut: boolean; aborted: boolean;
  infrastructureError: string | null;
}>;
export type RunRecord = Readonly<{
  id: string; requestId: string; chainId: string; taskId: string;
  sessionId: string; policyRef: Ref; planRef: Ref;
  itemId: string; obligationIds: readonly string[]; origin: RunOrigin;
  argv: readonly string[]; cwd: string;
  before: CodeState; after: CodeState;
  startedAt: number; endedAt: number;
  process: ProcessFacts;
  stdout: ArtifactRef; stderr: ArtifactRef;
}>;
export type RunAssessment = Readonly<{
  id: string; runId: string;
  category: 'satisfied' | 'command-completed' | 'true-test-failure' | 'expected-red'
    | 'infrastructure' | 'zero-tests' | 'stale' | 'unknown';
  producer: 'system-adapter' | 'agent-analysis';
  failureObligationIds: readonly string[];
  authorTaskId: string | null; authorSessionId: string;
  caseCount: number | null; observedFiles: readonly string[] | null;
  evidenceRefs: readonly EvidenceRef[]; explanation: string;
}>;

/**
 * The assessment categories that certify one adopted verification item.
 *
 * A `command` item records process facts only, so its assessment is
 * `command-completed`; a `test` item keeps the stricter `satisfied`
 * requirement that the runner report names the executed cases. An item that
 * declares no type is certified by either category: the plan predates the
 * explicit field, so the system cannot know in advance whether the runner
 * prints a case report, and refusing the process-fact category would make
 * such an item unverifiable forever.
 */
export function expectedAssessmentCategories(
  verificationType: 'test' | 'command' | undefined,
): readonly RunAssessment['category'][] {
  if (verificationType === 'command') return ['command-completed'];
  if (verificationType === 'test') return ['satisfied'];
  return ['satisfied', 'command-completed'];
}

/**
 * The assessment category that certifies one adopted verification item.
 *
 * Prefer {@link expectedAssessmentCategories}: an untyped item accepts either
 * certifying category, so a single-value comparison rejects valid evidence.
 */
export function expectedAssessmentCategory(
  verificationType: 'test' | 'command' | undefined,
): RunAssessment['category'] {
  return verificationType === 'command' ? 'command-completed' : 'satisfied';
}

/** Whether one assessment category certifies the item's declared verification type. */
export function certifiesAssessmentCategory(
  verificationType: 'test' | 'command' | undefined,
  category: RunAssessment['category'],
): boolean {
  return expectedAssessmentCategories(verificationType).includes(category);
}
export type OperationResult<T> =
  | { ok: true; value: T }
  | { ok: false; kind: 'correctable' | 'needs-evidence'
      | 'needs-approval' | 'technical-fault'; code: string;
      paths: readonly string[]; evidenceRefs: readonly string[]; nextAction: string };

/**
 * System-side verification of a docs-only plan item.
 *
 * A docs-only item has no command to execute, so it produces no RunRecord.
 * This record is the separate evidence type for that case: the trusted Git
 * difference of the bound commit, the approved scope it stayed inside, and
 * the assertions the plan declared. It never claims a command ran.
 */
export type DocsVerificationRecord = Readonly<{
  id: string;
  chainId: string;
  taskId: string;
  sessionId: string;
  policyRef: Ref;
  planRef: Ref;
  itemId: string;
  category: 'satisfied' | 'scope-violation' | 'unverifiable';
  changedFiles: readonly string[];
  approvedFiles: readonly string[];
  expectedAssertions: readonly string[];
  commitHash: string;
  baseSha: string;
  evidenceRefs: readonly string[];
  explanation: string;
}>;


export interface RevisionApprovalBinding {
  chainId: string;
  candidateRef: Ref;
  approvalId: string;
  newPolicyRef: Ref;
  newPlanRef: Ref;
}

export type PlanProposalRecord = Extract<ContractEvent, { type: 'contract/plan-proposed' }>;
export type PlanAdoptionRecord = Extract<ContractEvent, { type: 'contract/plan-adopted' }>;

export interface ContractIndex {
  revisionRequests: Map<string, Extract<ContractEvent, { type: 'contract/revision-requested' }>>;
  planProposals: Map<string, PlanProposalRecord>;
  planAdoptions: Map<string, PlanAdoptionRecord>;
  revisionApprovals: Map<string, RevisionApprovalBinding>;
  policies: Map<string, Versioned<PolicyBody>>;
  plans: Map<string, Versioned<PlanBody>>;
  approvals: Map<string, ApprovalReceipt>;
  /** Planning-only chat confirmations stay separate from globally consumed approvals. */
  policyApprovals: Map<string, Extract<ContractEvent, { type: 'contract/policy-delta-approved' }>>;
  active: Map<string, { policyRef: Ref; planRef: Ref | null }>;
  runs: Map<string, RunRecord>;
  assessments: Map<string, RunAssessment>;
  /** System-side verification of docs-only items; separate from command runs. */
  docsVerifications: Map<string, DocsVerificationRecord>;
  /** Approval id -> canonical digest of the exact consumed ApprovalReceipt. */
  consumedApprovals: Map<string, string>;
  failureLedger: Map<string, GreenFailureEntry>;
  budgetLimits: Map<string, number>;
  obligationBindings: Map<string, { itemId: string; obligationIds: readonly string[]; basisRefs: readonly string[] }>;
  revisionCandidates: Map<string, RevisionCandidateRecord>;
  recoveries: Map<string, RecoveryCheckpoint>;
  reviews: Map<string, ContractReviewRecord>;
  publications: Map<string, PublicationRecord>;
  pendingRuns: Map<string, PendingRunRecord>;
  pendingPublications: Map<string, PendingPublicationRecord>;
  technicalRecoveries: Map<string, TechnicalRecoveryRecord>;
}
export interface ResolvedContract {
  chainId: string; policy: Versioned<PolicyBody>;
  plan: Versioned<PlanBody> | null;
}

export type GateV2Outcome =
  | {
      kind: 'ready-for-dt';
      runRefs: readonly string[];
      semanticUnknowns: readonly string[];
      /** Content-addressed lint report refs produced by the verified delivery gate. */
      lintEvidenceRefs?: readonly string[];
      /** System-side verification records for docs-only items; no command ran. */
      docsVerificationIds?: readonly string[];
      completionGuard?: GateV2CompletionGuard;
    }
  | {
      kind: 'true-failure';
      runId: string;
      failures: readonly { obligationId: string; count: number; limit: number }[];
    }
  | { ok: false; kind: 'correctable' | 'needs-evidence' | 'needs-approval' | 'technical-fault';
      code: string; paths: readonly string[]; evidenceRefs: readonly string[]; nextAction: string };

export type GateV2CompletionGuard = (input: {
  signal?: AbortSignal;
  chainId: string;
  taskId: string;
  worktreeDir: string;
  branch: string;
  commitHash: string;
  policyRef: Ref;
  planRef: Ref;
  runRefs: readonly string[];
}) => Promise<boolean>;





export type RiskKey = 'security-data' | 'shared-contract'
  | 'state-concurrency' | 'runtime-impact' | 'unit-coupling' | 'verification';
export interface RiskInput {
  policyRef: Ref; planRef: Ref;
  items: readonly { key: RiskKey; status: 'hit'|'clear'|'unknown';
    materialUnknown: boolean; basisRefs: readonly string[]; reason: string }[];
  lowRisk: { goalClear: boolean; localized: boolean;
    noSharedImpact: boolean; verificationSufficient: boolean;
    noImportantUnknown: boolean; reason: string };
}
export interface PtDecision {
  needed: boolean; reason: string; policyRef: Ref; planRef: Ref;
}



export interface ContractArtifactStore {
  putJson(value: unknown): Promise<ArtifactRef>;
  readJson(ref: ArtifactRef): Promise<unknown>;
  verifyOutput?(runId: string, stream: 'stdout' | 'stderr', ref: ArtifactRef): Promise<boolean>;
  readOutput?(runId: string, stream: 'stdout' | 'stderr', ref: ArtifactRef): Promise<string>;
  putOutput(runId: string, stream: 'stdout' | 'stderr',
    input: { text: string; truncated: boolean; spillPath?: string }
  ): Promise<ArtifactRef>;
}
export interface RunRequest {
  requestId: string; chainId: string; taskId: string;
  itemId: string; origin: RunOrigin;
  expectedPolicyRef: Ref; expectedPlanRef: Ref;
  selectedFiles: readonly string[];
  /** Source-backed existing project test script, permitted only by project-recommendation policy. */
  methodSourceRef?: string;
}
export interface RecoveryCheckpoint {
  requestId: string; taskId: string;
  step: 'requested' | 'approved' | 'rebound' | 'ready'
    | 'activated' | 'activation-failed';
  candidateRef: Ref; errorRef: string | null;
}
export interface PendingRunRecord {
  request: ResolvedRunRequest; before: CodeState; requestedAt: number;
  effectiveTimeoutMs: number;
  state: 'requested'|'running'|'interrupted';
}
/** Trusted host-side settlement for a pending run whose original handle was lost.
 *  The source proves the observed process facts; the model may never submit it. */
export interface RunReconciliation {
  requestId: string;
  runtimeIdentity: RuntimeIdentity;
  windowIds: readonly string[];
  runId: string;
  source: 'host-result';
  evidence: readonly { id: string; kind: 'stdout' | 'stderr'; artifact: ArtifactRef }[];
  observedAt: number;
}
export interface RevisionCandidateRecord {
  id: string; ref: Ref; artifact: ArtifactRef; requestingTaskId: string;
  policyRef: Ref; planRef: Ref; codeDigest: string;
}
export interface ReviewResult {
  target: Extract<ReviewTarget, { kind: 'delivery' }>;
  verdict: 'pass'|'fail'|null;
  acceptance: 'accepted'|'accepted-with-approved-gaps'|'rejected'
    |'needs-evidence'|'method-revision-required';
  evidenceRefs: readonly string[]; gaps: readonly string[];
  issues: readonly ReviewIssue[];
}
export interface PlanReviewResult {
  target: Extract<ReviewTarget, { kind: 'plan' }>;
  verdict: 'pass'|'fail'|'needs-evidence';
  evidenceRefs: readonly string[]; gaps: readonly string[];
  issues: readonly ReviewIssue[];
}
export type ContractReviewResult = ReviewResult | PlanReviewResult;
export function isDeliveryReviewResult(review: ContractReviewResult): review is ReviewResult {
  return review.target.kind === 'delivery';
}
export function isPlanReviewResult(review: ContractReviewResult): review is PlanReviewResult {
  return review.target.kind === 'plan';
}
export interface ContractReviewRecord {
  reviewTaskId: string; target: ReviewTarget; result: ArtifactRef;
  reasonKind: 'plan-failure'|'implementation-failure'|'method-revision'
    |'evidence-supplement'|'technical-recovery'|'accepted';
}
export interface ResolvedRunRequest {
  request: RunRequest; argv: readonly string[]; cwd: string;
  command: string; sourceArtifacts: readonly ArtifactRef[];
  selectedFiles: readonly string[]; environmentRef: ArtifactRef;
  runner?: string;
}
export interface PendingPublicationRecord {
  requestId: string; taskId: string; phase: 'w2'|'w3';
  sourceRefs: readonly Ref[]; pagePath: string; contentDigest: string;
  step: 'requested'|'written'|'verified'|'uncertain';
  result: ArtifactRef | null;
}
export interface PublicationRecord {
  taskId: string; phase: 'w2'|'w3'; sourceRefs: readonly Ref[];
  pagePath: string; contentDigest: string; result: ArtifactRef;
}
export interface ContractExecution {
  run(request: RunRequest, signal?: AbortSignal): Promise<OperationResult<RunRecord>>;
}
export interface ContractRecovery {
  approveAndResume(candidateId: string, receipt: ApprovalReceipt,
    signal?: AbortSignal): Promise<OperationResult<RecoveryCheckpoint>>;
}
export interface ContentEntry {
  id: string; text: string; sourceRefs: readonly string[];
  producer: 'system' | 'agent' | 'user';
  status: 'current' | 'historical' | 'unknown';
}
export interface RoleContractView {
  role: 'p' | 'pt' | 'w2' | 'd' | 'dt' | 'w3' | 'v';
  scenario: 'initial' | 'rework' | 'resume';
  chainId: string; taskId: string | null;
  task: readonly ContentEntry[]; basis: readonly ContentEntry[];
  delivery: readonly ContentEntry[];
}


export function canonicalDigest(value: unknown): string {
  const ancestors = new Set<object>();
  function encode(input: unknown): string {
    if (input === null) return 'null';
    if (typeof input === 'string' || typeof input === 'boolean') return JSON.stringify(input);
    if (typeof input === 'number' && Number.isFinite(input)) return JSON.stringify(input);
    if (typeof input !== 'object') throw new TypeError('Expected a JSON value');
    if (ancestors.has(input)) throw new TypeError('Cyclic JSON value');
    const prototype = Object.getPrototypeOf(input);
    if (!Array.isArray(input) && prototype !== Object.prototype && prototype !== null) throw new TypeError('Expected a plain JSON object');
    ancestors.add(input);
    try {
      if (Array.isArray(input)) {
        if (Reflect.ownKeys(input).length !== input.length + 1) throw new TypeError('Invalid JSON array properties');
        return '[' + Array.from({ length: input.length }, (_, i) => {
          if (!Object.hasOwn(input, i)) throw new TypeError('Sparse JSON array');
          return encode(input[i]);
        }).join(',') + ']';
      }
      const keys = Reflect.ownKeys(input);
      if (keys.some(key => typeof key !== 'string')) throw new TypeError('Invalid JSON object key');
      return '{' + (keys as string[]).sort().map(key => {
        const descriptor = Object.getOwnPropertyDescriptor(input, key)!;
        if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) throw new TypeError('Invalid JSON property');
        return JSON.stringify(key) + ':' + encode(descriptor.value);
      }).join(',') + '}';
    } finally { ancestors.delete(input); }
  }
  return sha256Utf8(encode(value));
}

export type ContractEvent =
  | { type: 'contract/policy-approved'; chainId: string; policy: Versioned<PolicyBody>; approval: ApprovalReceipt }
  | { type: 'contract/policy-delta-approved'; chainId: string; policy: Versioned<PolicyBody>; approval: PlanningPolicyReceipt; approvalRef: string; deltaDigest: string }
  | { type: 'contract/plan-proposed'; chainId: string; plan: Versioned<PlanBody>; producerTaskId: string }
  | { type: 'contract/plan-adopted'; chainId: string; planRef: Ref; expectedPolicyRef: Ref; expectedPlanRef: Ref | null; basisRefs: readonly string[]; budgetSnapshot: Readonly<Record<string, number>>; obligationBindings: readonly { itemId: string; obligationIds: readonly string[]; basisRefs: readonly string[] }[] }
  | { type: 'contract/revision-requested'; chainId: string; taskId: string; candidate: RevisionCandidateRecord; oldRefs: { policyRef: Ref; planRef: Ref }; codeDigest: string }
  | { type: 'contract/revision-approved'; chainId: string; candidateRef: Ref; approval: ApprovalReceipt; newPolicyRef: Ref; newPlanRef: Ref }
  | { type: 'contract/run-requested'; chainId: string; request: ResolvedRunRequest; before: CodeState; requestedAt: number; effectiveTimeoutMs: number }
  | { type: 'contract/run-checkpoint'; chainId: string; pending: PendingRunRecord }
  | { type: 'contract/run-reconciled'; chainId: string; run: RunRecord; reconciliation: RunReconciliation }
  | { type: 'contract/run-recorded'; chainId: string; run: RunRecord }
  | { type: 'contract/run-assessed'; chainId: string; assessment: RunAssessment }
  | { type: 'contract/docs-verified'; chainId: string; verification: DocsVerificationRecord }
  | { type: 'contract/failure-correction-approved'; chainId: string; approval: ApprovalReceipt; debitIds: readonly string[] }
  | { type: 'contract/failure-ledger-recorded'; chainId: string; entry: GreenFailureEntry }
  | { type: 'contract/publication-checkpoint'; chainId: string; publication: PendingPublicationRecord }
  | { type: 'contract/technical-recovery-recorded'; chainId: string; recovery: TechnicalRecoveryRecord }
  | { type: 'contract/recovery-checkpoint'; chainId: string; checkpoint: RecoveryCheckpoint }
  | { type: 'contract/review-recorded'; chainId: string; review: ContractReviewRecord }
  | { type: 'contract/publication-recorded'; chainId: string; publication: PublicationRecord };
