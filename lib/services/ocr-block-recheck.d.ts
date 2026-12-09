import type { EventStore } from '../domain/event-store.js';
import type { BoardState } from '../domain/types.js';
import type { RuntimeIdentity } from '../domain/runtime-execution.js';
import { probeOcr } from './ocr-cli.js';
export interface OcrBlockBinding {
    identity: RuntimeIdentity;
    endedSeq: number;
    blockedSeq: number;
    cwd: string;
    /** Digest of the persisted inputs used to derive this binding. */
    factsDigest: string;
}
export type OcrBlockRecheckResult = {
    ok: true;
    binding: OcrBlockBinding;
    probe: Awaited<ReturnType<typeof probeOcr>>;
} | {
    ok: false;
    code: 'invalid-block' | 'cwd-mismatch' | 'stale' | 'ocr-unavailable';
    probe?: Awaited<ReturnType<typeof probeOcr>>;
};
/** Recompute against the transaction's current projected state before using the evidence. */
export declare function matchesOcrBlockBinding(state: BoardState, binding: OcrBlockBinding): boolean;
/** A successful probe proves only that the selected executable responded at that time.
 * The caller must first authenticate the human action and must revalidate the binding
 * within its serialized commit; this result does not prove host quiescence or authorization. */
export declare function recheckOcrBlock(store: Pick<EventStore, 'readAllSync'>, taskId: string): Promise<OcrBlockRecheckResult>;
