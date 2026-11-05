import type { KanbanEvent } from '../domain/types.js';
export interface AcceptanceWake {
    seq: number;
    chainId: string;
    kind: 'acceptance/passed' | 'acceptance/failed';
    eventDigest: string;
}
export declare function acceptanceWakeFromEvent(event: KanbanEvent): AcceptanceWake;
export interface AcceptanceWakeState {
    lastSeq: number;
    pending: AcceptanceWake[];
}
/**
 * Synchronous operations serialize on one JavaScript thread. Every shared
 * stateFile requires one writer across processes and worker threads: rename is not CAS.
 * Atomic rename prevents partial JSON visibility; it does not guarantee power-loss durability.
 */
export declare class AcceptanceWakeJournal {
    private readonly stateFile;
    constructor(stateFile: string);
    read(): AcceptanceWakeState;
    record(lastSeq: number, entries: readonly AcceptanceWake[]): AcceptanceWakeState;
    acknowledge(entries: readonly AcceptanceWake[]): AcceptanceWakeState;
    private write;
}
