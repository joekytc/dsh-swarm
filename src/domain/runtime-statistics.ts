// src/domain/runtime-statistics.ts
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
import type { RuntimeFailureCategory, RuntimePhase, RuntimeTarget } from './runtime-execution.js';
import { runtimeTargetKey } from './runtime-execution.js';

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

function metric(
  id: string,
  numerator: number,
  denominator: number,
  sampleRefs: readonly string[],
  pending = 0,
  unknown = 0,
  range: { fromSeq: number; toSeq: number } = { fromSeq: 0, toSeq: 0 },
): RuntimeMetric {
  return {
    id,
    numerator,
    denominator,
    percent: denominator > 0 ? Math.round((numerator / denominator) * 1000) / 10 : null,
    pending,
    unknown,
    fromSeq: range.fromSeq,
    toSeq: range.toSeq,
    sampleRefs,
  };
}


/** The seq range of the events a metric was computed from. */
function rangeOf(refs: readonly string[]): { fromSeq: number; toSeq: number } {
  const seqs = refs
    .map(ref => /^event:(\d+)$/.exec(ref))
    .filter((match): match is RegExpExecArray => Boolean(match))
    .map(match => Number.parseInt(match[1]!, 10));
  if (!seqs.length) return { fromSeq: 0, toSeq: 0 };
  return { fromSeq: Math.min(...seqs), toSeq: Math.max(...seqs) };
}

function targetOf(raw: unknown): RuntimeTarget | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as { kind?: unknown; chainId?: unknown; taskId?: unknown; phase?: unknown };
  if (candidate.kind !== 'task' && candidate.kind !== 'orchestration') return null;
  if (typeof candidate.chainId !== 'string') return null;
  if (candidate.kind === 'task') {
    return { kind: 'task', chainId: candidate.chainId, taskId: String(candidate.taskId ?? '') };
  }
  // An orchestration target is keyed by (chainId, phase). Reconstructing it
  // without phase produced a phase-less RuntimeTarget that runtimeTargetKey
  // then rejected with "runtime schema: target is missing phase", aborting
  // the whole kanban_chain read for otherwise valid persisted events.
  const phase = String(candidate.phase);
  if (!['p', 'pt', 'w2', 'd', 'dt', 'w3'].includes(phase)) return null;
  return { kind: 'orchestration', chainId: candidate.chainId, phase: phase as RuntimePhase };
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
export function computeRuntimeStatistics(state: BoardState, chainId: string): RuntimeStatistics {
  const chain = state.chains.get(chainId);
  const v2 = Boolean(chain?.executionContractVersion === 2 && state.runtime.adoptedChains.has(chainId));
  const events = state.events.filter(event => event.chainId === chainId);
  const fromSeq = events.length > 0 ? events[0]!.seq : 0;
  const toSeq = events.length > 0 ? events[events.length - 1]!.seq : 0;
  const scope: RuntimeStatisticsScope = { chainId, fromSeq, toSeq, v2 };
  if (!v2) return { scope, metrics: [] };

  const metrics: RuntimeMetric[] = [];

  // 1. classification coverage of the interruption and block facts.
  const classified = new Map<string, { confidence: string; category: RuntimeFailureCategory }>();
  for (const event of events) {
    if (event.kind === 'runtime/interrupted') {
      const confidence = String(event.payload['confidence'] ?? 'unknown');
      const category = String(event.payload['category'] ?? 'unknown') as RuntimeFailureCategory;
      classified.set(`event:${event.seq}`, { confidence, category });
    } else if (event.kind === 'task/blocked') {
      const fact = event.payload['failureFact'];
      const record = fact && typeof fact === 'object' && !Array.isArray(fact)
        ? fact as Record<string, unknown> : null;
      classified.set(`event:${event.seq}`, {
        confidence: String(record?.['confidence'] ?? 'unknown'),
        category: String(record?.['category'] ?? 'unknown') as RuntimeFailureCategory,
      });
    }
  }
  const verifiedFacts = [...classified.entries()].filter(([, value]) => value.confidence === 'verified');
  const reportedFacts = [...classified.entries()].filter(([, value]) => value.confidence === 'reported');
  const unknownFacts = [...classified.entries()].filter(([, value]) => value.confidence === 'unknown');
  const factRefs = [...classified.keys()];
  metrics.push(metric('classification-coverage-verified', verifiedFacts.length, factRefs.length, factRefs, 0, unknownFacts.length, rangeOf(factRefs)));
  metrics.push(metric('classification-coverage-reported', reportedFacts.length, factRefs.length, factRefs, 0, unknownFacts.length, rangeOf(factRefs)));

  // 2. suspected false blocked share. A candidate is a block whose persisted
  //    diagnosis points at the plugin rather than at the delivery. The
  //    persisted diagnosis carries `category` and `owner`; a plugin-caused
  //    candidate is an owner of "agent" or "unknown" that was never a
  //    delivery-quality verdict. This stays a candidate count.
  const blockEvents = events.filter(event => event.kind === 'task/blocked');
  const suspected = blockEvents.filter(event => {
    const owner = event.payload['owner'];
    const category = event.payload['category'];
    if (typeof owner !== 'string' || typeof category !== 'string') return false;
    return (owner === 'agent' || owner === 'unknown') && category !== 'plan-revision-required';
  });
  const blockRefs = blockEvents.map(event => `event:${event.seq}`);
  // A block whose persisted diagnosis carries no owner or category was never
  // classified; it is an unknown observation, not a candidate.
  const unclassifiedBlocks = blockEvents.filter(event =>
    typeof event.payload['owner'] !== 'string' || typeof event.payload['category'] !== 'string').length;
  metrics.push(metric('suspected-false-blocked-candidates', suspected.length, blockEvents.length,
    blockRefs, 0, unclassifiedBlocks, rangeOf(blockRefs)));

  // 3. same-card correction rate. A unit is a rejected completion that was
  //    later formally accepted on the **same card**; repeated rejections
  //    inside one round count once. The correction has to come after the
  //    rejection: a card that was accepted first and rejected later was not
  //    corrected.
  const rejectionRounds = new Map<string, { count: number; firstSeq: number }>();
  for (const event of events) {
    if (event.kind !== 'task/completion-rejected') continue;
    const taskId = event.taskId ?? '';
    const prior = rejectionRounds.get(taskId);
    rejectionRounds.set(taskId, prior
      ? { count: prior.count + 1, firstSeq: prior.firstSeq }
      : { count: 1, firstSeq: event.seq });
  }
  const corrected = new Set<string>();
  for (const event of events) {
    if (event.kind !== 'task/completed') continue;
    const taskId = event.taskId ?? '';
    const rejection = rejectionRounds.get(taskId);
    if (rejection && event.seq > rejection.firstSeq) corrected.add(taskId);
  }
  const rejectedRefs = events.filter(event => event.kind === 'task/completion-rejected').map(event => `event:${event.seq}`);
  // A rejection without a later acceptance is still pending: its result is
  // not known yet, so it is not counted as a failure either.
  const pendingCorrections = [...rejectionRounds.keys()].filter(taskId => !corrected.has(taskId)).length;
  metrics.push(metric('same-card-correction-rate', corrected.size, rejectionRounds.size, rejectedRefs,
    pendingCorrections, 0, rangeOf(rejectedRefs)));

  // 4. after a human disposition, an interruption is not a new block. A
  //    disposition segment is the task's block, its unblock and everything
  //    that followed; a segment only counts when it has a next clear result.
  const dispositionSegments: string[] = [];
  const pendingSegments: string[] = [];
  let reblocked = 0;
  for (const taskId of new Set(events
    .filter(event => event.kind === 'task/unblocked')
    .map(event => event.taskId ?? ''))) {
    const unblock = events.find(event => event.kind === 'task/unblocked' && (event.taskId ?? '') === taskId)!;
    const nextBlock = events.find(event => event.kind === 'task/blocked'
      && (event.taskId ?? '') === taskId && event.seq > unblock.seq);
    const nextResult = events.find(event => (event.kind === 'task/completed' || event.kind === 'task/failed')
      && (event.taskId ?? '') === taskId && event.seq > unblock.seq);
    if (!nextResult) {
      // The segment has no next clear result yet: it is pending, not a
      // success and not a re-block.
      pendingSegments.push(`event:${unblock.seq}`);
      continue;
    }
    dispositionSegments.push(`event:${unblock.seq}`);
    if (nextBlock) reblocked += 1;
  }
  metrics.push(metric('reblocked-after-human-disposition', reblocked, dispositionSegments.length, dispositionSegments,
    pendingSegments.length, 0, rangeOf(dispositionSegments)));

  // 5. recovery start rate. The unit is one recovery segment — one
  //    continuation of one interrupted target — and only an **environment**
  //    interruption counts, because an interruption of a different category
  //    is not the environment recovery this metric measures. The start and
  //    the final completion are reported apart: a continuation that never
  //    launched is pending, not failed. A start only counts when the attempt
  //    began **after** the continuation request, so an attempt of the
  //    interrupted round never counts as the recovery.
  const continuations = events.filter(event => event.kind === 'runtime/continue-requested');
  const startedTargets = new Set<string>();
  for (const event of events) {
    if (event.kind !== 'runtime/attempt-started') continue;
    // The attempt event carries its target inside the execution identity.
    const identity = event.payload['identity'];
    const target = identity && typeof identity === 'object' && !Array.isArray(identity)
      ? targetOf((identity as Record<string, unknown>)['target'])
      : null;
    if (!target) continue;
    startedTargets.add(runtimeTargetKey(target) + '@' + event.seq);
  }
  // One segment per continuation of an environment interruption.
  const continuationSegments = new Map<string, number>();
  const interruptionCategory = new Map<string, string>();
  for (const event of events) {
    if (event.kind !== 'runtime/interrupted') continue;
    const target = targetOf(event.payload['target']);
    if (!target) continue;
    interruptionCategory.set(String(event.payload['id'] ?? ''), String(event.payload['category'] ?? 'unknown'));
    interruptionCategory.set(runtimeTargetKey(target) + '@' + event.payload['id'], String(event.payload['category'] ?? 'unknown'));
  }
  for (const event of continuations) {
    const target = targetOf(event.payload['target']);
    if (!target) continue;
    const interruptionId = String(event.payload['expectedInterruptionId'] ?? '');
    const category = interruptionCategory.get(interruptionId) ?? 'unknown';
    if (category !== 'environment-unavailable') continue;
    const key = runtimeTargetKey(target);
    // Each continuation is its own segment, so a target that was continued
    // twice contributes two segments.
    continuationSegments.set(key + '@' + event.seq, event.seq);
  }
  let startedContinuations = 0;
  let pendingContinuations = 0;
  for (const [key, seq] of continuationSegments) {
    const targetKey = key.slice(0, key.lastIndexOf('@'));
    const started = [...startedTargets].some(entry => entry.startsWith(key + '@')
      && Number(entry.slice(key.length + 1)) > seq);
    const targetStarted = [...startedTargets].some(entry => entry.startsWith(targetKey + '@')
      && Number(entry.slice(targetKey.length + 1)) > seq);
    if (started || targetStarted) startedContinuations += 1;
    else pendingContinuations += 1;
  }
  const continuationRefs = continuations.map(event => `event:${event.seq}`);
  metrics.push(metric('recovery-start-rate', startedContinuations, continuationSegments.size,
    continuationRefs, pendingContinuations, 0, rangeOf(continuationRefs)));

  // 6. review failure rate. Only reviews with a credible conclusion count.
  //    In the V2 protocol the verdict lives in the persisted contract review
  //    record, not in the board event: an accepted review and a
  //    plan/implementation failure are both a recorded conclusion, while a
  //    technical recovery and an evidence supplement are not a quality
  //    verdict and stay out of the denominator.
  const contractReviews = [...(state.contracts?.reviews.values() ?? [])]
    .filter(record => record.target.kind === 'delivery' || record.target.kind === 'plan');
  const qualityVerdicts = contractReviews.filter(record =>
    record.reasonKind === 'accepted'
    || record.reasonKind === 'plan-failure'
    || record.reasonKind === 'implementation-failure');
  const failedReviews = qualityVerdicts.filter(record =>
    record.reasonKind === 'plan-failure' || record.reasonKind === 'implementation-failure');
  const reviewRefs = qualityVerdicts.map(record => `review:${record.reviewTaskId}:${record.reasonKind}`);
  metrics.push(metric('review-failure-rate', failedReviews.length, qualityVerdicts.length,
    reviewRefs, 0, 0, rangeOf(reviewRefs)));

  // The actual rework rounds are a separate number, not a part of the rate.
  const reworkWindows = [...state.runtime.qualityWindows.values()]
    .filter(window => window.chainId === chainId && window.scope.kind === 'rework');
  // It is a count, not a rate: a percentage would always read 100% and say
  // nothing. The denominator is the number of windows, and the percentage is
  // therefore not applicable.
  metrics.push({
    ...metric('rework-rounds', reworkWindows.length, reworkWindows.length,
      reworkWindows.map(window => `window:${window.id}`)),
    percent: null,
  });

  return { scope, metrics };
}

