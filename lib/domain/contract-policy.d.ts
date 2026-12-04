import type { OperationResult, PolicyBody, PlanBody, Versioned, ContractIndex, ResolvedContract, RunRecord, CodeState, RiskInput, PtDecision } from './execution-contract.js';
export declare function canonicalExecutionSourceRefs(refs: readonly string[]): string[];
export declare function validatePolicy(raw: unknown): OperationResult<PolicyBody>;
export declare function validatePlan(raw: unknown, policy: Versioned<PolicyBody>): OperationResult<PlanBody>;
export declare function resolveContract(index: ContractIndex, chainId: string): OperationResult<ResolvedContract>;
/**
 * The approved target branch of a chain.
 *
 * On a v2 chain the active policy's RepoBinding is the only branch authority
 * (the master plan defines `repo.targetBranch` there); the spec card field is
 * a planning-era value and the D body text is model-authored, so neither may
 * become a second source. A v1 chain keeps the spec card field.
 */
export declare function resolveChainTargetBranch(input: {
    chainVersion: 1 | 2 | null | undefined;
    contracts: ContractIndex | undefined;
    chainId: string;
    specCardTargetBranch: string | null;
}): string | null;
export declare function evidenceApplicability(run: RunRecord, current: ResolvedContract, code: CodeState): 'applicable' | 'stale' | 'needs-analysis';
export declare function evaluatePtRisk(input: RiskInput): OperationResult<PtDecision>;
