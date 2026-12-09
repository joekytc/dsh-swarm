import type { BoardState, KanbanEvent } from './types.js';
export declare function applyTo(state: BoardState, ev: KanbanEvent): BoardState;
export declare function project(events: KanbanEvent[]): BoardState;
/**
 * 验收链必须有原子策略批准（V2 硬闸）。全量投影校验全部链；
 * 增量投影只校验本轮触及的链——没被触及的链此前已经过同一校验。
 */
export declare function assertAcceptancePolicyApproved(state: BoardState, chainIds?: Iterable<string>): void;
