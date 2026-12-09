import type { ContractReviewResult, OperationResult, PlanReviewResult, ReviewResult } from './execution-contract.js';
import type { DeliveryReviewTarget } from './review-target.js';
import type { PlanReviewTarget } from './review-target.js';
export declare const DT_ACCEPTANCE_VERDICTS: {
    readonly accepted: "pass";
    readonly 'accepted-with-approved-gaps': "pass";
    readonly rejected: "fail";
    readonly 'needs-evidence': null;
    readonly 'method-revision-required': null;
};
/** Validates the canonical v2 plan result against a proposed or active plan target. */
export declare function validatePlanReviewResult(candidate: unknown, expectedTarget: PlanReviewTarget): OperationResult<PlanReviewResult>;
/** Validates either canonical review target branch without coercing plan output into delivery acceptance. */
export declare function validateContractReview(candidate: unknown, expectedTarget: ContractReviewResult['target']): OperationResult<ContractReviewResult>;
/** Validates the canonical v2 ReviewResult shape, conclusion, and trusted current target. */
export declare function validateContractReviewResult(candidate: unknown, expectedTarget: DeliveryReviewTarget): OperationResult<ReviewResult>;
