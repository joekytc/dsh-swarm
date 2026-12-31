import type { OperationResult, PolicyBody, PlanBody, Versioned, ContractIndex, ResolvedContract, RunRecord, RunAssessment, CodeState, RiskInput, PtDecision, RiskKey, RepoBinding, VerificationScope, VerificationItem } from './execution-contract.js';
export declare function executionSourceIssue(ref: string, repos: readonly string[], selected: number): string | null;
export declare function canonicalExecutionSourceRefs(refs: readonly string[], repoDir?: string): string[];
export declare function validatePolicy(raw: unknown): OperationResult<PolicyBody>;
export declare function validatePlan(raw: unknown, policy: Versioned<PolicyBody>): OperationResult<PlanBody>;
export declare function validateProposedPlan(raw: unknown, policy: Versioned<PolicyBody>): OperationResult<PlanBody>;
export declare function verificationScopeIssue(plan: PlanBody, policy: PolicyBody): Extract<OperationResult<never>, {
    ok: false;
}> | null;
export declare function verifiedItemScope(item: VerificationItem, policy: PolicyBody): VerificationScope | undefined;
/** Scoped nonzero passes are issued only for complete Vitest files with out-of-scope assertion failures. */
export declare function scopeNotice(assessment: RunAssessment | undefined): string | null;
export declare function acceptedVerificationExit(run: RunRecord, assessment: RunAssessment, item: VerificationItem, policy: PolicyBody): boolean;
export declare function commandSelectionFiles(items: PlanBody['items'], repoIndex?: number): string[];
export declare function repositorySnapshotFiles(items: PlanBody['items'], policy: PolicyBody, repoIndex: number): string[];
export declare function greenSelectionIssue(items: PlanBody['items'], policy?: PolicyBody, itemId?: string): {
    index: number;
    id: string;
    field: string;
    code: string;
    nextAction: string;
} | null;
export declare function resolveContract(index: ContractIndex, chainId: string): OperationResult<ResolvedContract>;
export type BranchSemantics = {
    targetBranch: string;
    baseBranch: string;
    mergeTarget: string | null;
    explicit: boolean;
};
export type ApprovedBranchSemantics = BranchSemantics & {
    repoDir: string;
};
/** The ordered repository bindings approved by one policy body. */
export declare function approvedRepoBindings(body: PolicyBody): readonly RepoBinding[];
/** The ordered repository bindings approved by the active policy of a chain. */
export declare function resolveApprovedRepoBindings(state: {
    contracts?: ContractIndex;
}, chainId: string): readonly RepoBinding[];
/** A delivery baseline is authorized only when repoDir and baseSha hit the same approved binding. */
export declare function matchesApprovedRepoBaseline(body: PolicyBody | undefined, repoDir: string, baseSha: string): boolean;
/** One branch interpretation for approval display, execution and recovery. */
export declare function branchSemanticsOf(repo: RepoBinding | undefined): BranchSemantics | undefined;
/**
 * The approved target branch of a chain.
 *
 * On a v2 chain the active policy's RepoBinding is the only branch authority
 * (the master plan defines `repo.targetBranch` there); the spec card field is
 * a planning-era value and the D body text is model-authored, so neither may
 * become a second source. A v1 chain keeps the spec card field.
 */
export declare function resolveChainBranchSemantics(input: {
    chainVersion: 1 | 2 | null | undefined;
    contracts: ContractIndex | undefined;
    chainId: string;
    specCardTargetBranch: string | null;
}): BranchSemantics | undefined;
/** The ordered branch semantics of every approved binding, derived from the same RepoBinding authority. */
export declare function resolveApprovedRepoBranchSemantics(state: {
    contracts?: ContractIndex;
}, chainId: string): ApprovedBranchSemantics[];
export declare function resolveChainTargetBranch(input: Parameters<typeof resolveChainBranchSemantics>[0]): string | null;
/** Explicit delivery semantics are independent of the checkout location. */
export declare function closeoutMode(branches: BranchSemantics, separateWorktree: boolean): "deliver-only" | "merge" | "publish";
/** Derive the closeout binding without changing historical legacy event shape. */
export declare function closeoutBinding(repoDir: string, worktreeDir: string, deliveryCommit: string, originDigest: string, branches: {
    targetBranch: string;
    baseBranch: string;
    mergeTarget: string | null;
    explicit: boolean;
}, legacyFeatureBranch: string): {
    repoDir: string;
    targetBranch: string;
    featureBranch: string;
    worktreeDir: string;
    deliveryCommit: string;
    originDigest: string;
};
/** The argv actually executed: the declared runner followed by its arguments. */
export declare function executionArgv(runner: string | null, argv: readonly string[]): string[];
/** Empty discovery denotes a complete, file-independent command only. */
export declare function greenSelectionMode(item: PlanBody['items'][number]): 'files' | 'patterns' | 'command' | 'invalid';
export declare function planExecutionArgv(item: PlanBody['items'][number], policy: PolicyBody, expanded?: readonly string[]): string[];
/** The approved argv forms of one plan item: the declared tokens and the executed form. */
export declare function approvedArgvForms(item: PlanBody['items'][number], policy: PolicyBody): string[][];
export declare function evidenceApplicability(run: RunRecord, current: ResolvedContract, code: CodeState): 'applicable' | 'stale' | 'needs-analysis';
/** The risk categories every P declaration must cover exactly once. */
export declare const PT_RISK_KEYS: readonly RiskKey[];
export declare function evaluatePtRisk(input: RiskInput): OperationResult<PtDecision>;
