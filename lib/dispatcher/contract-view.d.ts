import type { ReviewTarget } from '../domain/execution-contract.js';
import type { RoleContractRecovery, RoleContractRole, RoleContractView, RoleDeliveryContext } from '../domain/role-contract.js';
import type { BoardState, Task } from '../domain/types.js';
export interface ContractViewFailure {
    ok: false;
    code: string;
    paths: readonly string[];
    message: string;
}
export interface ContractViewSuccess {
    ok: true;
    view: RoleContractView;
}
export type ContractViewResult = ContractViewSuccess | ContractViewFailure;
/** Read a trusted review context without mutating projected task state. */
export declare function resolveReviewDeliveryContext(state: BoardState, task: Task, role: 'pt' | 'dt'): RoleDeliveryContext | null;
/**
 * The D delivery context for the shared role contract.
 *
 * The D receiver must validate its delivery against the same descriptor the
 * prompt was rendered from, so the items, the push requirement and the
 * fallback-evidence requirement all come from the persisted active contract —
 * never from the delivery itself.
 */
export declare function resolveDeliveryContractContext(state: BoardState, task: Task): RoleDeliveryContext | null;
/**
 * The single authoritative rendering of a contract body for one role.
 *
 * Roles with a read path get a summary plus the tool name; roles without one
 * get the complete body in the compact, field-by-field rendering.
 */
export declare function renderContractBasisBody(role: RoleContractRole, body: unknown, options?: {
    extra?: string;
}): string;
export declare function resolveCurrentReviewTarget(state: BoardState, task: Task, role: 'pt' | 'dt'): {
    target: ReviewTarget;
    refs: readonly string[];
} | ContractViewFailure;
/**
 * The recovery facts of one card.
 *
 * The recovery section of the role contract reads this one projection, so
 * the prompt, the board and the conversation cannot disagree about what the
 * recovery carried.
 */
export declare function resolveRecoveryFacts(state: BoardState, task: Task, currentIssueRefs?: readonly string[]): readonly RoleContractRecovery[];
/** Resolve a role view from persisted state. All accepted facts are read from ContractIndex. */
export declare function resolveRoleContractView(state: BoardState, task: Task, resumeOverride?: boolean): ContractViewResult;
/**
 * A W3 stop contract is still renderable when the approved ContractIndex is absent.
 * This path states that publication and accepted-review facts are unavailable; it
 * does not synthesize a plan, review, or successful publication.
 */
export declare function resolveW3StopContractView(state: BoardState, task: Task, resumeOverride?: boolean): ContractViewResult;
