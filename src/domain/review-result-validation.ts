import type {
  ContractReviewResult,
  OperationResult,
  PlanReviewResult,
  ReviewResult,
} from './execution-contract.js';
import type { ReviewIssue } from './types.js';
import {
  validateDeliveryReviewTarget,
  validatePlanReviewTarget,
} from './review-target.js';
import type { DeliveryReviewTarget } from './review-target.js';
import type { PlanReviewTarget } from './review-target.js';

export const DT_ACCEPTANCE_VERDICTS = {
  accepted: 'pass',
  'accepted-with-approved-gaps': 'pass',
  rejected: 'fail',
  'needs-evidence': null,
  'method-revision-required': null,
} as const;

// `historical_failures` records the trusted baseline failures the DT
// reproduced. It is optional, but when it is present it has to be a real
// entry list: a claimed historical failure names its case identity, the
// input it ran against and the baseline record it came from.
const REVIEW_RESULT_KEYS = ['target', 'verdict', 'acceptance', 'evidenceRefs', 'gaps', 'issues'];
// `historical_failures` is optional: a review that reports no baseline failure
// omits it. When it is present it is still an exact key set of its own.
const REVIEW_RESULT_OPTIONAL_KEYS = ['historical_failures'];
const PLAN_REVIEW_RESULT_KEYS = ['target', 'verdict', 'evidenceRefs', 'gaps', 'issues'];
const REVIEW_ISSUE_KEYS = [
  'severity', 'title', 'detail', 'location', 'resolved', 'basis', 'problem', 'fix',
  'suggestion', 'legacy', 'refs', 'evidence',
];
const REVIEW_EVIDENCE_KEYS = ['file', 'command', 'exit'];
const REVIEW_SEVERITIES = new Set(['critical', 'high', 'medium', 'low']);

/**
 * The unresolved blocking issues that justify a method-revision request.
 *
 * A method revision changes the approved verification method, so only a
 * blocking critical or high issue with a stated basis and problem can ask
 * for it. A medium or low evidence gap is a supplement or a rework problem
 * and must not open the human revision gate.
 */
export function methodRevisionBlockingIssues(review: unknown): readonly ReviewIssue[] {
  if (!isRecord(review)) return [];
  const issues = review['issues'];
  if (!Array.isArray(issues)) return [];
  return issues.filter(issue => isRecord(issue)
    && issue['resolved'] === false
    && (issue['severity'] === 'critical' || issue['severity'] === 'high')
    && typeof issue['basis'] === 'string' && issue['basis'].trim().length > 0
    && typeof issue['problem'] === 'string' && issue['problem'].trim().length > 0) as ReviewIssue[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Reflect.ownKeys(value);
  return keys.length === expected.length
    && keys.every(key => typeof key === 'string' && expected.includes(key));
}

/** The required key set plus the optional ones the review may carry. */
function hasExactKeysWithOptional(
  value: Record<string, unknown>,
  expected: readonly string[],
  optional: readonly string[],
): boolean {
  const keys = Reflect.ownKeys(value);
  if (!keys.every(key => typeof key === 'string'
    && (expected.includes(key) || optional.includes(key)))) return false;
  const present = keys.filter(key => typeof key === 'string' && expected.includes(key));
  return present.length === expected.length;
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateUniqueStringArray(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) return [`${path} must be an array`];
  if (Reflect.ownKeys(value).length !== value.length + 1) return [`${path} must be a dense JSON array`];
  const errors: string[] = [];
  const seen = new Set<string>();
  value.forEach((entry, index) => {
    if (!isNonBlankString(entry)) {
      errors.push(`${path}[${index}] must be a non-empty string`);
    } else if (seen.has(entry)) {
      errors.push(`${path}[${index}] must be unique`);
    } else {
      seen.add(entry);
    }
  });
  return errors;
}

function validateReviewIssue(value: unknown, index: number): string[] {
  const path = `review_evidence.issues[${index}]`;
  if (!isPlainRecord(value)) return [`${path} must be a plain object`];
  const errors: string[] = [];
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !REVIEW_ISSUE_KEYS.includes(key)) errors.push(`${path} contains an unknown field`);
  }
  if (typeof value['severity'] !== 'string' || !REVIEW_SEVERITIES.has(value['severity'])) errors.push(`${path}.severity is invalid`);
  if (!isNonBlankString(value['title'])) errors.push(`${path}.title must be non-empty`);
  if (typeof value['resolved'] !== 'boolean') errors.push(`${path}.resolved must be boolean`);

  for (const key of ['detail', 'location', 'basis', 'problem', 'fix', 'suggestion'] as const) {
    if (Object.prototype.hasOwnProperty.call(value, key) && typeof value[key] !== 'string') {
      errors.push(`${path}.${key} must be a string when supplied`);
    }
  }
  if (Object.prototype.hasOwnProperty.call(value, 'legacy') && typeof value['legacy'] !== 'boolean') {
    errors.push(`${path}.legacy must be boolean when supplied`);
  }
  if (Object.prototype.hasOwnProperty.call(value, 'refs')) {
    errors.push(...validateUniqueStringArray(value['refs'], `${path}.refs`));
  }
  if (Object.prototype.hasOwnProperty.call(value, 'evidence')) {
    const evidence = value['evidence'];
    if (!isPlainRecord(evidence) || !hasExactKeys(evidence, REVIEW_EVIDENCE_KEYS)) {
      errors.push(`${path}.evidence must contain exactly file, command, and exit`);
    } else {
      if (!isNonBlankString(evidence['file'])) errors.push(`${path}.evidence.file must be non-empty`);
      if (!isNonBlankString(evidence['command'])) errors.push(`${path}.evidence.command must be non-empty`);
      if (typeof evidence['exit'] !== 'number' || !Number.isFinite(evidence['exit'])) {
        errors.push(`${path}.evidence.exit must be finite`);
      }
    }
  }

  if (value['resolved'] === false && (value['severity'] === 'critical' || value['severity'] === 'high')) {
    for (const key of ['location', 'basis', 'problem'] as const) {
      if (!isNonBlankString(value[key])) errors.push(`${path}.${key} is required for an unresolved ${value['severity']} issue`);
    }
    if (!Array.isArray(value['refs']) || value['refs'].length === 0) {
      errors.push(`${path}.refs must identify at least one affected contract reference for an unresolved ${value['severity']} issue`);
    }
  }
  return errors;
}

function invalidReviewResult(paths: readonly string[]): OperationResult<ReviewResult> {
  return {
    ok: false,
    kind: 'correctable',
    code: 'invalid-review-result',
    paths,
    evidenceRefs: [],
    nextAction: 'Correct review_evidence to match the v2 ReviewResult contract.',
  };
}

function invalidPlanReviewResult(paths: readonly string[]): OperationResult<PlanReviewResult> {
  return {
    ok: false,
    kind: 'correctable',
    code: 'invalid-plan-review-result',
    paths,
    evidenceRefs: [],
    nextAction: 'Correct review_evidence to match the v2 plan ReviewResult contract.',
  };
}

function validateIssues(value: unknown): string[] {
  const errors: string[] = [];
  if (!Array.isArray(value)) {
    return ['review_evidence.issues must be an array'];
  }
  if (Reflect.ownKeys(value).length !== value.length + 1) {
    return ['review_evidence.issues must be a dense JSON array'];
  }
  value.forEach((issue, index) => errors.push(...validateReviewIssue(issue, index)));
  return errors;
}

/** Validates the canonical v2 plan result against a proposed or active plan target. */
export function validatePlanReviewResult(
  candidate: unknown,
  expectedTarget: PlanReviewTarget,
): OperationResult<PlanReviewResult> {
  if (!isPlainRecord(candidate) || !hasExactKeys(candidate, PLAN_REVIEW_RESULT_KEYS)) {
    return invalidPlanReviewResult(['review_evidence must contain exactly target, verdict, evidenceRefs, gaps, and issues']);
  }
  const errors = validatePlanReviewTarget(candidate['target'], expectedTarget);
  if (candidate['verdict'] !== 'pass'
    && candidate['verdict'] !== 'fail'
    && candidate['verdict'] !== 'needs-evidence') {
    errors.push('review_evidence.verdict is invalid');
  }
  errors.push(...validateUniqueStringArray(candidate['evidenceRefs'], 'review_evidence.evidenceRefs'));
  errors.push(...validateUniqueStringArray(candidate['gaps'], 'review_evidence.gaps'));
  errors.push(...validateIssues(candidate['issues']));
  if (Array.isArray(candidate['gaps']) && candidate['gaps'].length > 0) {
    errors.push('a plan review cannot carry delivery-only approved gaps');
  }
  if (candidate['verdict'] !== 'needs-evidence'
    && Array.isArray(candidate['evidenceRefs'])
    && candidate['evidenceRefs'].length === 0) {
    errors.push('a conclusive plan review requires at least one evidence reference');
  }
  if (candidate['verdict'] === 'fail'
    && Array.isArray(candidate['issues'])
    && !candidate['issues'].some(issue => isRecord(issue)
      && issue['resolved'] === false
      && (issue['severity'] === 'critical' || issue['severity'] === 'high'))) {
    errors.push('a fail plan review requires at least one unresolved critical or high issue');
  }
  if (candidate['verdict'] === 'pass'
    && Array.isArray(candidate['issues'])
    && candidate['issues'].some(issue => isRecord(issue)
      && issue['resolved'] === false
      && (issue['severity'] === 'critical' || issue['severity'] === 'high'))) {
    errors.push('a passed plan review cannot retain unresolved critical or high issues');
  }
  if (errors.length > 0) return invalidPlanReviewResult([...new Set(errors)]);
  return { ok: true, value: candidate as unknown as PlanReviewResult };
}

/** Validates either canonical review target branch without coercing plan output into delivery acceptance. */
export function validateContractReview(
  candidate: unknown,
  expectedTarget: ContractReviewResult['target'],
): OperationResult<ContractReviewResult> {
  if (expectedTarget.kind === 'delivery') {
    return validateContractReviewResult(candidate, expectedTarget) as OperationResult<ContractReviewResult>;
  }
  return validatePlanReviewResult(candidate, expectedTarget);
}

/** Validates the canonical v2 ReviewResult shape, conclusion, and trusted current target. */
export function validateContractReviewResult(
  candidate: unknown,
  expectedTarget: DeliveryReviewTarget,
): OperationResult<ReviewResult> {
  if (!isPlainRecord(candidate)
    || !hasExactKeysWithOptional(candidate, REVIEW_RESULT_KEYS, REVIEW_RESULT_OPTIONAL_KEYS)) {
    return invalidReviewResult(['review_evidence must contain exactly target, verdict, acceptance, evidenceRefs, gaps, and issues']);
  }
  const errors = validateDeliveryReviewTarget(candidate['target'], expectedTarget);
  const historicalFailures = candidate['historical_failures'];
  if (historicalFailures !== undefined) {
    if (!Array.isArray(historicalFailures)) {
      errors.push('review_evidence.historical_failures must be an array');
    } else {
      historicalFailures.forEach((entry, index) => {
        if (!isPlainRecord(entry)
          || !hasExactKeys(entry, ['case_id', 'input_digest', 'baseline_ref'])) {
          errors.push(`review_evidence.historical_failures[${index}] must contain exactly case_id, input_digest, and baseline_ref`);
          return;
        }
        if (!isNonBlankString(entry['case_id'])
          || !isNonBlankString(entry['input_digest'])
          || !isNonBlankString(entry['baseline_ref'])) {
          errors.push(`review_evidence.historical_failures[${index}] needs a non-empty case_id, input_digest and baseline_ref`);
        }
      });
    }
  }
  if (candidate['verdict'] !== 'pass' && candidate['verdict'] !== 'fail' && candidate['verdict'] !== null) {
    errors.push('review_evidence.verdict is invalid');
  }
  const acceptance = candidate['acceptance'];
  if (typeof acceptance !== 'string' || !Object.prototype.hasOwnProperty.call(DT_ACCEPTANCE_VERDICTS, acceptance)) {
    errors.push('review_evidence.acceptance is invalid');
  } else if (candidate['verdict'] !== DT_ACCEPTANCE_VERDICTS[acceptance as keyof typeof DT_ACCEPTANCE_VERDICTS]) {
    errors.push('review_evidence.acceptance and verdict do not match');
  }

  errors.push(...validateUniqueStringArray(candidate['evidenceRefs'], 'review_evidence.evidenceRefs'));
  errors.push(...validateUniqueStringArray(candidate['gaps'], 'review_evidence.gaps'));
  const issueList = candidate['issues'];
  if (!Array.isArray(issueList)) {
    errors.push('review_evidence.issues must be an array');
  } else if (Reflect.ownKeys(issueList).length !== issueList.length + 1) {
    errors.push('review_evidence.issues must be a dense JSON array');
  } else {
    issueList.forEach((issue, index) => errors.push(...validateReviewIssue(issue, index)));
  }

  if (acceptance === 'accepted' && Array.isArray(candidate['gaps']) && candidate['gaps'].length > 0) {
    errors.push('accepted review cannot retain approved gaps');
  }
  if (acceptance === 'accepted-with-approved-gaps' && Array.isArray(candidate['gaps']) && candidate['gaps'].length === 0) {
    errors.push('accepted-with-approved-gaps requires at least one approved gap reference');
  }
  if (acceptance !== 'needs-evidence'
    && Array.isArray(candidate['evidenceRefs'])
    && candidate['evidenceRefs'].length === 0) {
    errors.push('a conclusive review result requires at least one evidence reference');
  }
  if (acceptance === 'method-revision-required') {
    if (methodRevisionBlockingIssues(candidate).length === 0) {
      errors.push('method-revision-required needs at least one unresolved critical or high issue with basis and problem');
    }
  }
  if ((acceptance === 'accepted' || acceptance === 'accepted-with-approved-gaps')
    && Array.isArray(candidate['issues'])
    && candidate['issues'].some(issue => isRecord(issue)
      && issue['resolved'] === false
      && (issue['severity'] === 'critical' || issue['severity'] === 'high'))) {
    errors.push('an accepted review cannot retain unresolved critical or high issues');
  }

  if (errors.length > 0) return invalidReviewResult([...new Set(errors)]);
  return { ok: true, value: candidate as unknown as ReviewResult };
}
