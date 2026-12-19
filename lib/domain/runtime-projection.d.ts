import type { BoardState, KanbanEvent } from './types.js';
export declare class RuntimeRetryDeferred extends Error {
}
/** Apply one strict runtime event to the replay index. Host/service identity is verified before append. */
export declare function applyRuntimeEvent(state: BoardState, event: KanbanEvent): BoardState;
