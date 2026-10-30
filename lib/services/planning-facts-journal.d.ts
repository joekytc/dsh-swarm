import { type ArtifactRef } from '../domain/execution-contract.js';
import type { PlanningFactsScope } from './planning-facts-store.js';
type Entry = {
    scope: PlanningFactsScope;
    refs: ArtifactRef[];
};
/** Local durable registry. A lock collision fails closed; callers may retry after the active writer finishes. */
export declare class PlanningFactsJournal {
    private readonly root;
    constructor(root: string);
    private locked;
    private read;
    private write;
    begin(sessionId: string, repoDir: string): Promise<PlanningFactsScope>;
    record(scope: PlanningFactsScope, ref: ArtifactRef): Promise<void>;
    current(sessionId: string, repoDir: string): Promise<Entry | null>;
}
export {};
