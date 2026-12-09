/**
 * The recovery statistics of the new runtime protocol.
 *
 * The calculation rules are the ones the coverage report fixes in its
 * section 6, and this module is the only place that computes them. It reads
 * the persisted events and the runtime index, so it never keeps a second
 * ledger of its own.
 *
 * Every metric reports its own time range, sample size, pending count and
 * unknown count. A zero denominator produces no percentage at all: a metric
 * without samples is "unknown", never "0%" and never "100%".
 *
 * The scope is the new protocol only. A chain that never adopted the V2
 * protocol is reported as a historical sample and is never mixed into a
 * comparison.
 */
import type { BoardState } from './types.js';
/** One metric with an explicit denominator. */
export interface RuntimeMetric {
    /** The machine-readable metric id. */
    id: string;
    /** The numerator count. */
    numerator: number;
    /** The denominator count. */
    denominator: number;
    /** The percentage, or null when the denominator is zero. */
    percent: number | null;
    /** Observations whose result is not known yet. */
    pending: number;
    /** Observations whose classification is not known. */
    unknown: number;
    /** The first event seq this metric was computed from. */
    fromSeq: number;
    /** The last event seq this metric was computed from. */
    toSeq: number;
    /** The events that make up the denominator. */
    sampleRefs: readonly string[];
}
export interface RuntimeStatisticsScope {
    /** The chain the statistics belong to. */
    chainId: string;
    /** The event range the statistics were computed from. */
    fromSeq: number;
    toSeq: number;
    /** True when the chain adopted the new protocol. */
    v2: boolean;
}
export interface RuntimeStatistics {
    scope: RuntimeStatisticsScope;
    metrics: readonly RuntimeMetric[];
}
/**
 * Compute the recovery statistics of one chain.
 *
 * The rules, taken from the coverage report section 6:
 *
 * - classification coverage counts the facts that carry a credible explicit
 *   classification over the facts in the same scope; `reported` and
 *   `verified` are counted apart;
 * - the suspected false-blocked share is a **candidate** count, never a
 *   proven failure probability;
 * - the same-card correction rate only counts corrections that were formally
 *   accepted, and repeated rejections in one round count once;
 * - after a human disposition, an interruption is not a new block;
 * - the recovery start rate reports the start and the completion apart;
 * - the review failure rate only counts reviews with a credible plan or
 *   implementation conclusion, and the actual rework rounds are reported
 *   separately.
 */
export declare function computeRuntimeStatistics(state: BoardState, chainId: string): RuntimeStatistics;
