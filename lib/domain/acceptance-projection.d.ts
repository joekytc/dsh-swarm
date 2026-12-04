import type { HumanAcceptanceIndex, KanbanEvent } from './types.js';
export declare function emptyAcceptanceIndex(): HumanAcceptanceIndex;
/**
 * Apply one acceptance event to the index.
 *
 * Only a verified human actor may submit a batch or record an acceptance; a
 * model claiming the user passed is not a credential and is refused here.
 */
export declare function applyAcceptanceEvent(index: HumanAcceptanceIndex | undefined, event: KanbanEvent): HumanAcceptanceIndex;
