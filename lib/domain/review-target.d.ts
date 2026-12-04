import type { BoardState, Task } from './types.js';
import type { ReviewTarget } from './execution-contract.js';
export type DeliveryReviewTarget = Extract<ReviewTarget, {
    kind: 'delivery';
}>;
export type PlanReviewTarget = Extract<ReviewTarget, {
    kind: 'plan';
}>;
/** Structural validation only; it does not establish that a producer created the code digest. */
export declare function validateDeliveryReviewTargetShape(candidate: unknown): string[];
/** Structural validation only; proposal/adoption provenance belongs to projection and service. */
export declare function validatePlanReviewTargetShape(candidate: unknown): string[];
export declare function validatePlanReviewTarget(candidate: unknown, expected: PlanReviewTarget): string[];
/** Compares an already-derived current binding separately from ReviewResult validation. */
export declare function validateDeliveryReviewTarget(candidate: unknown, expected: DeliveryReviewTarget): string[];
/** 评审目标推导（PT/DT 共用，2026-09-15 由 v-orchestrator 内联逻辑下沉）：
 *  - currentTarget = 该评审卡实际评审的任务（复审卡经 reworkOfTaskId 指向返工卡；首评回退 parents[0] → 阶段源任务）；
 *  - root = 沿 reworkOfTaskId 链到顶（原任务），reviewStatus 落点。
 *  返回 null = 无法推导（调用方按原语义处理，如 gave-up）。
 *  编排层与恢复 service 共用同一份推导，消除双份逻辑漂移。 */
export declare function resolveReviewTarget(state: BoardState, reviewTask: Task, chainId: string): {
    currentTarget: Task;
    root: Task;
} | null;
/** Identifies v2 W3 from parent edges, publication state, or persisted task phase order. */
export declare function isV2W3Task(state: BoardState, task: Task): boolean;
/** Returns fail-closed W3 publication findings; contract review artifacts need a trusted T03 reader before use. */
export declare function contractW3PublicationBlockers(state: BoardState, w3TaskId: string): string[];
