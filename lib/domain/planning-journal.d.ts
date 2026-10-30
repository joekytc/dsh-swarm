import { type ArtifactRef } from './execution-contract.js';
import { type V2AcceptanceRequestBinding, type V2ChainAcceptanceReceipt } from './execution-contract-version.js';
export interface PlanningFactsScope {
    sessionId: string;
    repoDir: string;
    generation: string;
}
export interface PlanningFactsRecord {
    scope: PlanningFactsScope;
    refs: ArtifactRef[];
}
export interface PlanningScope {
    sessionId: string;
    repoDir: string;
    targetBranch: string | null;
    baselineSha: string | null;
}
export interface PlanningApprovalBinding {
    approvalRef: string;
    policyDigest: string;
    checklistArtifact: ArtifactRef;
}
export interface PlanningWriteIntent {
    targetRef: string;
    contentDigest: string;
    checklistArtifact: ArtifactRef;
}
export interface PendingRunnerScan {
    scope: PlanningScope;
    ref: ArtifactRef;
    approval: PlanningApprovalBinding | null;
    savedRef: string | null;
    writeIntent: PlanningWriteIntent | null;
}
type PlanningJournalEnvelope<K extends string, P> = {
    seq: number;
    chainId: null;
    taskId: null;
    author: 'system';
    at: number;
    kind: K;
    payload: P;
};
export type PlanningJournalEvent = PlanningJournalEnvelope<'planning/facts-begun', {
    scope: PlanningFactsScope;
}> | PlanningJournalEnvelope<'planning/facts-recorded', {
    scope: PlanningFactsScope;
    ref: ArtifactRef;
}> | PlanningJournalEnvelope<'planning/scan-recorded', {
    scope: PlanningScope;
    ref: ArtifactRef;
}> | PlanningJournalEnvelope<'planning/scan-approved', {
    scope: PlanningScope;
    ref: ArtifactRef;
    approval: PlanningApprovalBinding;
}> | PlanningJournalEnvelope<'planning/write-intended', {
    scope: PlanningScope;
    ref: ArtifactRef;
    intent: PlanningWriteIntent;
}> | PlanningJournalEnvelope<'planning/scan-consumed', {
    scope: PlanningScope;
    ref: ArtifactRef;
    approvalRef: string;
    savedRef: string;
    checklistArtifact: ArtifactRef;
}> | PlanningJournalEnvelope<'planning/acceptance-requested', {
    requestId: string;
    binding: V2AcceptanceRequestBinding;
}> | PlanningJournalEnvelope<'planning/acceptance-decided', {
    requestId: string;
    receipt: V2ChainAcceptanceReceipt;
}>;
export type PlanningJournalInput = PlanningJournalEvent extends infer E ? E extends PlanningJournalEvent ? Omit<E, 'seq'> : never : never;
export interface V2AcceptanceJournalRecord {
    requestId: string;
    binding: V2AcceptanceRequestBinding;
    receipt: V2ChainAcceptanceReceipt | null;
}
export declare function validPlanningScope(raw: unknown): raw is PlanningScope;
export declare function validScanRef(raw: unknown): raw is ArtifactRef;
export declare function projectPlanningFactsJournal(events: readonly PlanningJournalEvent[]): Map<string, PlanningFactsRecord>;
export declare function planningScopeKey(scope: PlanningScope): string;
export declare function projectV2AcceptanceJournal(events: readonly PlanningJournalEvent[]): Map<string, V2AcceptanceJournalRecord>;
export declare function projectPlanningJournal(events: readonly PlanningJournalEvent[]): Map<string, PendingRunnerScan>;
export {};
