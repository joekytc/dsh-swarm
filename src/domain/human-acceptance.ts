// src/domain/human-acceptance.ts
import { canonicalDigest } from './execution-contract.js';
/**
 * Chain-level human acceptance for the V2 flow.
 *
 * The approved rules (unified-rules R15-R18) require that:
 * - waiting for a human is a planned chain state, not a second "interrupted"
 *   state and not a blocked task;
 * - a draft or a chat message never advances the state — only an explicit
 *   submission with a trusted human actor does;
 * - a submitted issue batch creates exactly one rework D card and one DT
 *   re-review, idempotently per batch id;
 * - an acceptance is bound to a candidate version, so a changed candidate
 *   invalidates it;
 * - W3 is only admitted after every mandatory scenario passed on the current
 *   candidate.
 *
 * This module is pure: it holds the record shapes, the validation rules and
 * the projection helpers. All writes go through the service boundary.
 */

export type AcceptanceScenarioStatus =
  | 'pending'      // 待验
  | 'passed'       // 通过
  | 'failed'       // 问题
  | 'unverifiable'; // 暂无法验证

export interface AcceptanceScenario {
  /** Stable reference into the approved expectation set. */
  ref: string;
  /** The approved expected behavior, quoted from the approved plan. */
  expected: string;
  /** The operation a human can perform to check the scenario. */
  operation: string;
  /** Whether the scenario must pass before W3 may be admitted. */
  mandatory: boolean;
}

export interface AcceptanceCandidate {
  chainId: string;
  /** Monotonic round number; a rework creates the next round. */
  round: number;
  /** Digest of the delivery candidate this acceptance applies to. */
  candidateDigest: string;
  /** The final D delivery the DT review accepted. */
  finalDTaskId: string;
  /** The DT review record that accepted the final D. */
  dtReviewTaskId: string;
  /** Code/input digest actually accepted by the named DT review. */
  codeDigest?: string;
  /** The approval/plan refs the scenarios came from. */
  contractRefs: readonly string[];
  scenarios: readonly AcceptanceScenario[];
}

export interface AcceptanceScenarioResult {
  ref: string;
  status: AcceptanceScenarioStatus;
  /** The human's own note for this scenario. */
  detail: string;
  evidenceRefs: readonly string[];
  updatedAt: number;
}

/** Proof supplied by a trusted human transport after the user confirms one exact action. */
export type AcceptanceHumanSource = Readonly<
  | { kind: 'userQuestions'; questionId: string; selected: string; actionDigest: string }
  | { kind: 'host-connection'; peerId: string; requestId: string; actionDigest: string }
>;

export function acceptanceIssuesActionDigest(input: {
  chainId: string; round: number; candidateDigest: string;
  issues: readonly { ref: string; detail: string }[];
}): string {
  const issues = input.issues.map(issue => [issue.ref, issue.detail] as const)
    .sort((left, right) => left[0] === right[0] ? left[1].localeCompare(right[1]) : left[0].localeCompare(right[0]));
  return canonicalDigest({ kind: 'issues', chainId: input.chainId, round: input.round,
    candidateDigest: input.candidateDigest, issues });
}

export function acceptancePassActionDigest(input: {
  chainId: string; round: number; candidateDigest: string;
  results: readonly AcceptanceScenarioResult[];
}): string {
  const results = input.results.map(result => ({
    ref: result.ref, status: result.status, detail: result.detail,
    evidenceRefs: [...result.evidenceRefs].sort(),
  })).sort((left, right) => left.ref.localeCompare(right.ref));
  return canonicalDigest({ kind: 'pass', chainId: input.chainId, round: input.round,
    candidateDigest: input.candidateDigest, results });
}

export function validAcceptanceHumanSource(
  source: unknown,
  action: 'issues' | 'pass',
  expectedActionDigest: string,
): source is AcceptanceHumanSource {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return false;
  const record = source as Record<string, unknown>;
  if (record['actionDigest'] !== expectedActionDigest) return false;
  if (record['kind'] === 'host-connection') {
    return typeof record['peerId'] === 'string' && record['peerId'].trim().length > 0
      && typeof record['requestId'] === 'string' && record['requestId'].trim().length > 0;
  }
  const expectedQuestion = action === 'issues'
    ? { questionId: 'human-acceptance-issues', selected: '提交这一批问题' }
    : { questionId: 'human-acceptance-pass', selected: '确认通过' };
  return record['kind'] === 'userQuestions'
    && record['questionId'] === expectedQuestion.questionId
    && record['selected'] === expectedQuestion.selected;
}

export interface AcceptanceDraft {
  chainId: string;
  round: number;
  candidateDigest: string;
  /** Free-form issue text the human has not submitted yet. */
  notes: readonly string[];
  /** Unsubmitted issue batch collected in the panel. */
  issues?: readonly { ref: string; detail: string }[];
  /** Scenario-level results the human has recorded but not submitted. */
  results: readonly AcceptanceScenarioResult[];
  updatedAt: number;
}

export interface AcceptanceIssueBatch {
  batchId: string;
  chainId: string;
  round: number;
  candidateDigest: string;
  /** The issues the human explicitly submitted. */
  issues: readonly { ref: string; detail: string }[];
  /** The rework D card this batch created. */
  reworkTaskId: string;
  /** The DT re-review card this batch created. */
  reReviewTaskId: string;
  submittedBy: string;
  submittedAt: number;
  /** Authenticated human channel bound to this exact issue set; absent on historical batches. */
  source?: AcceptanceHumanSource;
  /**
   * When the batch was closed.
   *
   * A batch is closed when the rework it created was accepted again — the
   * human accepted the new candidate. An open batch means the rework round is
   * still in flight; a second batch for the same round is refused while it is
   * open.
   */
  closedAt?: number | null;
}

export interface AcceptanceAcceptance {
  chainId: string;
  round: number;
  candidateDigest: string;
  results: readonly AcceptanceScenarioResult[];
  acceptedBy: string;
  acceptedAt: number;
  /** Authenticated human channel bound to the accepted scenario results. */
  source?: AcceptanceHumanSource;
}

export type HumanAcceptanceEventKind =
  | 'acceptance/requested'
  | 'acceptance/draft-saved'
  | 'acceptance/submitted'
  | 'acceptance/passed'
  | 'acceptance/failed';

export interface HumanAcceptanceEvent {
  kind: HumanAcceptanceEventKind;
  chainId: string;
  round: number;
  candidateDigest: string;
  /** The trusted actor. Only a real human may advance the state. */
  actor: string;
  at: number;
  /** Drafts carry the unsaved notes and results. */
  draft?: AcceptanceDraft;
  /** A submitted issue batch carries the batch record. */
  batch?: AcceptanceIssueBatch;
  /** An acceptance carries the final per-scenario results. */
  acceptance?: AcceptanceAcceptance;
}

/** The only actor kind that can advance a human acceptance state. */
export const HUMAN_ACCEPTANCE_ACTOR = 'human';

export function isHumanAcceptanceActor(actor: string): boolean {
  return actor === HUMAN_ACCEPTANCE_ACTOR;
}

/**
 * Decide the chain-level acceptance outcome from the recorded results.
 *
 * A pending or unverifiable mandatory scenario keeps the chain waiting. It is
 * never silently treated as a pass, and it never blocks a task.
 */
export type AcceptanceOutcome =
  | { kind: 'accepted'; acceptance: AcceptanceAcceptance }
  | { kind: 'waiting'; pendingRefs: readonly string[]; reason: string }
  | { kind: 'failed'; failedRefs: readonly string[]; reason: string }
  | { kind: 'rejected'; reason: string };

export function decideAcceptanceOutcome(input: {
  candidate: AcceptanceCandidate;
  results: readonly AcceptanceScenarioResult[];
  actor: string;
  at: number;
}): AcceptanceOutcome {
  if (!isHumanAcceptanceActor(input.actor)) {
    return {
      kind: 'rejected',
      reason: 'acceptance can only be recorded by a verified human actor',
    };
  }
  const byRef = new Map(input.results.map(result => [result.ref, result]));
  const failedRefs = input.candidate.scenarios
    .filter(scenario => byRef.get(scenario.ref)?.status === 'failed')
    .map(scenario => scenario.ref);
  if (failedRefs.length > 0) {
    return {
      kind: 'failed',
      failedRefs,
      reason: 'the human reported problems in ' + failedRefs.join(', '),
    };
  }
  const pendingRefs = input.candidate.scenarios
    .filter(scenario => scenario.mandatory)
    .filter(scenario => {
      const status = byRef.get(scenario.ref)?.status;
      return status !== 'passed';
    })
    .map(scenario => scenario.ref);
  if (pendingRefs.length > 0) {
    return {
      kind: 'waiting',
      pendingRefs,
      reason: 'the mandatory scenarios ' + pendingRefs.join(', ') + ' are not confirmed yet',
    };
  }
  return {
    kind: 'accepted',
    acceptance: {
      chainId: input.candidate.chainId,
      round: input.candidate.round,
      candidateDigest: input.candidate.candidateDigest,
      results: [...input.results],
      acceptedBy: input.actor,
      acceptedAt: input.at,
    },
  };
}

/**
 * Decide whether a recorded acceptance still applies to a candidate.
 *
 * An acceptance is bound to one candidate digest. When the candidate changed,
 * the acceptance no longer applies; the scenarios that the system can prove
 * are unaffected may be carried over by the caller, everything else has to be
 * verified again.
 */
export function acceptanceAppliesTo(
  acceptance: AcceptanceAcceptance,
  candidate: AcceptanceCandidate,
): boolean {
  return acceptance.chainId === candidate.chainId
    && acceptance.round === candidate.round
    && acceptance.candidateDigest === candidate.candidateDigest;
}

/** The scenarios that must be verified again after a candidate change. */
export function scenariosRequiringReverification(
  previous: readonly AcceptanceScenarioResult[],
  candidate: AcceptanceCandidate,
): readonly string[] {
  const byRef = new Map(previous.map(result => [result.ref, result]));
  return candidate.scenarios
    .filter(scenario => byRef.get(scenario.ref)?.status !== 'passed')
    .map(scenario => scenario.ref);
}

/**
 * Build the issue batch for one explicit human submission.
 *
 * The batch id is derived from the chain, round and candidate, so a repeated
 * submission of the same batch is idempotent, and two different batches in
 * the same round are refused rather than silently merged.
 */
export function acceptanceBatchId(input: {
  chainId: string;
  round: number;
  candidateDigest: string;
  issues: readonly { ref: string; detail: string }[];
}): string {
  // The issues belong in the batch identity: two different problem batches in
  // the same round are two different batches and must never be merged.
  const issueDigest = JSON.stringify(input.issues
    .map(issue => [issue.ref, issue.detail])
    .sort((left, right) => (left[0] === right[0]
      ? left[1].localeCompare(right[1])
      : left[0].localeCompare(right[0]))));
  return `acceptance-batch:${input.chainId}:${input.round}:${input.candidateDigest}:${issueDigest}`;
}

/**
 * Validate one explicit issue submission.
 *
 * A submission with no issues is not a failure batch: it is a legal "nothing
 * to report" and must not create a rework card.
 */
export function validateIssueSubmission(input: {
  chainId: string;
  round: number;
  candidateDigest: string;
  issues: readonly { ref: string; detail: string }[];
  scenarioRefs: readonly string[];
}): { ok: true } | { ok: false; reason: string } {
  if (!input.chainId.trim()) return { ok: false, reason: 'acceptance submission requires a chain' };
  if (!Number.isSafeInteger(input.round) || input.round < 1) {
    return { ok: false, reason: 'acceptance submission requires a positive round' };
  }
  if (!input.candidateDigest.trim()) {
    return { ok: false, reason: 'acceptance submission requires a candidate digest' };
  }
  for (const issue of input.issues) {
    if (!issue.ref.trim()) return { ok: false, reason: 'each acceptance issue requires a scenario ref' };
    if (!issue.detail.trim()) return { ok: false, reason: 'each acceptance issue requires a detail' };
    if (input.scenarioRefs.length > 0 && !input.scenarioRefs.includes(issue.ref)) {
      return { ok: false, reason: `acceptance issue ${issue.ref} is not an approved scenario` };
    }
  }
  return { ok: true };
}

/**
 * The approved mandatory targets that include any non-automated verification.
 *
 * A target may have both automated and human requirements at different
 * layers. Automated coverage does not erase an approved docs-only or approved
 * gap requirement for the same target. The policy's verification methods are
 * approval-bound and shared by the service gate, phase model and orchestrator.
 */
export function humanAcceptanceScenariosOf(input: {
  policy: { body: { targets: readonly { id: string; text: string; mandatory: boolean }[]; verificationRequirements: readonly { targetId: string; method: string }[] } };
  plan: { body: { items: readonly { method: string; targetIds: readonly string[] }[] } };
}): readonly { ref: string; expected: string }[] {
  const manual = new Set(input.policy.body.verificationRequirements
    .filter((requirement) => requirement.method !== 'automated')
    .map((requirement) => requirement.targetId));
  return input.policy.body.targets
    .filter((target) => target.mandatory && manual.has(target.id))
    .map((target) => ({ ref: target.id, expected: target.text }));
}

