// src/domain/delivery-contract.ts
import type { BoardState, Chain, Handoff, Role, TaskMode } from './types.js';
import { canonicalDigest } from './execution-contract.js';
import type { ArtifactRef, OperationResult, PendingPublicationRecord, PublicationRecord, Ref, RepoBinding, ReviewResult, VerificationItem } from './execution-contract.js';
import type { RoleContractView } from './role-contract.js';
import { validateOpenSpecChecklistContractV1 } from './openspec-checklist.js';
import { isAllowedWikiPagePath, isLocalKbPagePath, KB_PAGE_NAMESPACES_HINT } from '../wiki/page-path.js';
import { isAbsolute } from 'node:path';

export interface DeliveryContext {
  phase: RoleContractView['role'];
  items: readonly VerificationItem[];
  featurePushRequired: boolean;
  /** Affirmative binding derived from trusted chain protocol/recovery state; never read from a delivery payload. */
  fallbackEvidenceRequired?: true;
  /** Approved additional repositories from the active policy; dispatcher supplies canonical strings. */
  additionalRepos?: readonly RepoBinding[];
  /** Canonical D runtime worktrees in policy order; null means no matching anchor. */
  deliveryWorktrees?: { primary: string | null; additional: readonly (string | null)[] };
  /** Persisted handoff entries of the resolved D target, never supplied by DT. */
  currentAdditionalDeliveries?: readonly unknown[];
  /** Injected dispatcher path canonicalizer; the domain layer never imports node:* or calls realpath. */
  canonicalizeRepoDir?: (input: string) => string;
}

export interface DelegationPackage {
  id: string;
  itemIds: readonly string[];
  dependsOn: readonly string[];
  basisRefs: readonly string[];
}

export interface DelegationAttemptEvent {
  sequence: number;
  attemptId: string;
  packageId: string;
  status: 'unsupported-effort' | 'started' | 'completed' | 'failed' | 'stopped';
  childTaskId: string | null;
  effort: string | null;
  evidenceRefs: readonly string[];
  partialChangeRefs: readonly string[];
  selfCheckRefs: readonly string[];
}

export interface DelegationRecovery {
  status: 'not-required' | 'recovered' | 'exhausted';
  basisRefs: readonly string[];
  evidenceRefs: readonly string[];
  supportedEffort: string | null;
}

export interface DelegationTakeover {
  status: 'not-taken-over' | 'taken-over';
  packageIds: readonly string[];
  evidenceRefs: readonly string[];
  preservedChangeRefs: readonly string[];
}

export interface DelegationContract {
  packages: readonly DelegationPackage[];
  attempts: readonly DelegationAttemptEvent[];
  recovery: DelegationRecovery;
  takeover: DelegationTakeover;
}

export interface ReviewModeEvidence {
  actual: 'managed' | 'delegate' | 'direct';
  engineStatus: 'completed' | 'unavailable';
  evidenceRefs: readonly string[];
}

export type EvidenceRequirement = 'required' | 'optional' | 'not-applicable' | 'system-appended-after-gate';

export interface DeliveryItemCoverage {
  itemId: string;
  method: VerificationItem['method'];
  obligationIds: readonly string[];
  targetIds: readonly string[];
  evidence: {
    redRunRef: EvidenceRequirement;
    greenRunRef: EvidenceRequirement;
    analysisEvidenceRefs: 'required';
    approvedGapId: string | null;
    runRefsAllowed: boolean;
  };
}

export interface ReviewReferenceIndex {
  evidenceRefs: readonly string[];
  approvedGapIds: readonly string[];
  requirementRefs: readonly string[];
}

/** Checks reference membership only; callers must obtain this index from the bound source records. */
export function validateReviewReferences(
  review: Pick<ReviewResult, 'evidenceRefs' | 'gaps' | 'issues'>,
  available: ReviewReferenceIndex,
): string[];
export function validateReviewReferences(review: unknown, available: unknown): string[];
export function validateReviewReferences(
  review: unknown,
  available: unknown,
): string[] {
  const errors: string[] = [];
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
      && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
  const isValidList = (values: unknown, path: string): values is readonly string[] => {
    if (!Array.isArray(values) || Reflect.ownKeys(values).length !== values.length + 1
      || values.some(value => typeof value !== 'string' || !value.trim() || value !== value.trim())
      || new Set(values).size !== values.length) {
      errors.push(`${path} must be a unique list of non-empty strings`);
      return false;
    }
    return true;
  };

  if (!isRecord(available) || Reflect.ownKeys(available).length !== 3
    || !Object.prototype.hasOwnProperty.call(available, 'evidenceRefs')
    || !Object.prototype.hasOwnProperty.call(available, 'approvedGapIds')
    || !Object.prototype.hasOwnProperty.call(available, 'requirementRefs')) {
    return ['available review reference index must contain exactly evidenceRefs, approvedGapIds, and requirementRefs'];
  }
  if (!isRecord(review) || Reflect.ownKeys(review).length !== 3
    || !Object.prototype.hasOwnProperty.call(review, 'evidenceRefs')
    || !Object.prototype.hasOwnProperty.call(review, 'gaps')
    || !Object.prototype.hasOwnProperty.call(review, 'issues')) {
    return ['review reference projection must contain exactly evidenceRefs, gaps, and issues'];
  }

  const evidenceInventoryValid = isValidList(available['evidenceRefs'], 'available.evidenceRefs');
  const gapInventoryValid = isValidList(available['approvedGapIds'], 'available.approvedGapIds');
  const requirementInventoryValid = isValidList(available['requirementRefs'], 'available.requirementRefs');
  const reviewEvidenceValid = isValidList(review['evidenceRefs'], 'review.evidenceRefs');
  const reviewGapsValid = isValidList(review['gaps'], 'review.gaps');
  const issues = review['issues'];
  const issueRefsValid = Array.isArray(issues)
    && Reflect.ownKeys(issues).length === issues.length + 1
    && issues.every(issue => {
      if (!isRecord(issue)) return false;
      if (!Object.prototype.hasOwnProperty.call(issue, 'refs')) return true;
      return isValidList(issue['refs'], 'review.issues.refs');
    });
  if (!issueRefsValid) errors.push('review.issues must be a dense array of objects with valid refs when supplied');

  if (evidenceInventoryValid && reviewEvidenceValid) {
    const availableEvidence = new Set(available['evidenceRefs'] as readonly string[]);
    (review['evidenceRefs'] as readonly string[]).forEach((reference, index) => {
      if (!availableEvidence.has(reference)) errors.push(`review.evidenceRefs[${index}] is not available in the current evidence index`);
    });
  }
  if (gapInventoryValid && reviewGapsValid) {
    const approvedGaps = new Set(available['approvedGapIds'] as readonly string[]);
    (review['gaps'] as readonly string[]).forEach((gapId, index) => {
      if (!approvedGaps.has(gapId)) errors.push(`review.gaps[${index}] is not an approved gap in the current policy`);
    });
  }
  if (requirementInventoryValid && issueRefsValid) {
    const requirements = new Set(available['requirementRefs'] as readonly string[]);
    (issues as readonly Record<string, unknown>[]).forEach((issue, issueIndex) => {
      const refs = issue['refs'];
      if (!Array.isArray(refs)) return;
      (refs as readonly string[]).forEach((reference, refIndex) => {
        if (!requirements.has(reference)) {
          errors.push(`review.issues[${issueIndex}].refs[${refIndex}] is not available in the current requirement index`);
        }
      });
    });
  }
  return errors;
}

/** Derives evidence obligations independently; an approved gap never covers another item. */
export function deriveDeliveryCoverage(context: DeliveryContext): readonly DeliveryItemCoverage[] {
  return context.items.map(item => {
    const automated = item.method === 'automated';
    const approvedGap = item.method === 'approved-gap';
    return {
      itemId: item.id,
      method: item.method,
      obligationIds: [...item.obligationIds],
      targetIds: [...item.targetIds],
      evidence: {
        redRunRef: automated ? 'optional' : 'not-applicable',
        greenRunRef: automated ? 'system-appended-after-gate' : 'not-applicable',
        analysisEvidenceRefs: 'required',
        approvedGapId: approvedGap ? item.gapId : null,
        runRefsAllowed: automated,
      },
    };
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function stringList(value: unknown): value is readonly string[] {
  return Array.isArray(value)
    && Reflect.ownKeys(value).length === value.length + 1
    && value.every(entry => typeof entry === 'string' && entry.trim().length > 0)
    && new Set(value).size === value.length;
}

function referenceListErrors(value: unknown, path: string, requireOne = false): string[] {
  if (!Array.isArray(value)) return [`${path} must be an array`];
  const errors: string[] = [];
  if (Reflect.ownKeys(value).length !== value.length + 1) errors.push(`${path} must be a dense array`);
  const seen = new Set<string>();
  value.forEach((entry, index) => {
    if (typeof entry !== 'string' || !entry.trim()) {
      errors.push(`${path}[${index}] must be a non-empty string`);
    } else if (seen.has(entry)) {
      errors.push(`${path}[${index}] must be unique`);
    } else {
      seen.add(entry);
    }
  });
  if (requireOne && value.length === 0) errors.push(`${path} requires at least one reference`);
  return errors;
}

function addMissingReferences(errors: string[], actual: readonly string[], required: readonly string[], path: string): void {
  const seen = new Set(actual);
  required.forEach(reference => {
    if (!seen.has(reference)) errors.push(`${path} is missing required evidence ${reference}`);
  });
}

/**
 * Checks ordered delegation events against the current plan item boundaries.
 *
 * A malformed delegation is reported, never accepted: the payload is a model
 * claim about child work, so an unreadable shape must not read as "nothing to
 * check". Every rejected shape names the offending path and the shape it
 * expects, which is also what the role has to correct before resubmitting.
 */
export function validateDelegationContract(value: unknown, plannedItems: readonly VerificationItem[]): string[] {
  if (!isPlainRecord(value)) return ['delegation must be an object'];
  const errors: string[] = [];
  const packagesValue = value['packages'];
  const attemptsValue = value['attempts'];
  const recoveryValue = value['recovery'];
  const takeoverValue = value['takeover'];
  if (!Array.isArray(packagesValue)) errors.push('delegation.packages must be an array');
  if (!Array.isArray(attemptsValue)) errors.push('delegation.attempts must be an array');
  if (!isPlainRecord(recoveryValue)) errors.push('delegation.recovery must be an object');
  if (!isPlainRecord(takeoverValue)) errors.push('delegation.takeover must be an object');
  if (errors.length > 0) return errors;

  const packages = packagesValue as readonly Record<string, unknown>[];
  const attempts = attemptsValue as readonly Record<string, unknown>[];
  const recovery = recoveryValue as Record<string, unknown>;
  const takeover = takeoverValue as Record<string, unknown>;
  if (packages.length === 0) return ['delegation.packages requires at least one current package boundary'];

  const packageIndex = new Map<string, number>();
  const packageItemIds = new Set<string>();
  packages.forEach((entry, index) => {
    if (!isPlainRecord(entry)) {
      errors.push(`delegation.packages[${index}] must be an object`);
      return;
    }
    errors.push(...referenceListErrors(entry['itemIds'], `delegation.packages[${index}].itemIds`, true));
    errors.push(...referenceListErrors(entry['dependsOn'], `delegation.packages[${index}].dependsOn`));
    errors.push(...referenceListErrors(entry['basisRefs'], `delegation.packages[${index}].basisRefs`, true));
  });
  attempts.forEach((entry, index) => {
    if (!isPlainRecord(entry)) {
      errors.push(`delegation.attempts[${index}] must be an object`);
      return;
    }
    errors.push(...referenceListErrors(entry['evidenceRefs'], `delegation.attempts[${index}].evidenceRefs`));
    errors.push(...referenceListErrors(entry['partialChangeRefs'], `delegation.attempts[${index}].partialChangeRefs`));
    errors.push(...referenceListErrors(entry['selfCheckRefs'], `delegation.attempts[${index}].selfCheckRefs`));
  });
  errors.push(...referenceListErrors(recovery['basisRefs'], 'delegation.recovery.basisRefs'));
  errors.push(...referenceListErrors(recovery['evidenceRefs'], 'delegation.recovery.evidenceRefs'));
  errors.push(...referenceListErrors(takeover['packageIds'], 'delegation.takeover.packageIds'));
  errors.push(...referenceListErrors(takeover['evidenceRefs'], 'delegation.takeover.evidenceRefs'));
  errors.push(...referenceListErrors(takeover['preservedChangeRefs'], 'delegation.takeover.preservedChangeRefs'));
  const plannedIds = new Set(plannedItems.map(item => item.id));
  if (plannedIds.size !== plannedItems.length) return ['[contract-v2] current plan has duplicate item id'];
  packages.forEach((entry, index) => {
    const id = entry['id'];
    const itemIds = entry['itemIds'];
    const dependsOn = entry['dependsOn'];
    const basisRefs = entry['basisRefs'];
    if (typeof id !== 'string' || !id.trim() || !stringList(itemIds) || !Array.isArray(dependsOn) || !stringList(basisRefs)) {
      errors.push(`delegation.packages[${index}] must name an id, a unique itemIds list and a unique basisRefs list`);
      return;
    }
    if (packageIndex.has(id)) errors.push(`delegation.packages[${index}].id must be unique`);
    else packageIndex.set(id, index);
    itemIds.forEach((itemId, itemIndex) => {
      if (!plannedIds.has(itemId)) errors.push(`delegation.packages[${index}].itemIds[${itemIndex}] is not in the current plan`);
      if (packageItemIds.has(itemId)) errors.push(`delegation.packages duplicates current plan item ${itemId}`);
      packageItemIds.add(itemId);
    });
    dependsOn.forEach((dependency, dependencyIndex) => {
      if (typeof dependency !== 'string' || packageIndex.get(dependency) === undefined || packageIndex.get(dependency)! >= index) {
        errors.push(`delegation.packages[${index}].dependsOn[${dependencyIndex}] must name an earlier package`);
      }
    });
  });
  plannedItems.forEach(item => {
    if (!packageItemIds.has(item.id)) errors.push(`delegation.packages missing current plan item ${item.id}`);
  });
  if (packageIndex.size !== packages.length) return [...new Set(errors)];

  const started = new Map<string, { packageId: string; childTaskId: string; effort: string }>();
  const terminal = new Set<string>();
  const childByPackage = new Map<string, string>();
  const completedPackages = new Set<string>();
  const failedEvents: Record<string, unknown>[] = [];
  const unsupportedEvents: Record<string, unknown>[] = [];
  let activeAttempt: string | null = null;

  attempts.forEach((entry, index) => {
    const path = `delegation.attempts[${index}]`;
    if (entry['sequence'] !== index + 1) errors.push(`${path}.sequence must be contiguous and one-based`);
    const attemptId = entry['attemptId'];
    const packageId = entry['packageId'];
    const status = entry['status'];
    const childTaskId = entry['childTaskId'];
    const effort = entry['effort'];
    const evidenceRefs = entry['evidenceRefs'];
    const partialChangeRefs = entry['partialChangeRefs'];
    const selfCheckRefs = entry['selfCheckRefs'];
    if (typeof attemptId !== 'string' || !attemptId.trim() || typeof packageId !== 'string'
      || !packageIndex.has(packageId) || !stringList(evidenceRefs)
      || !stringList(partialChangeRefs) || !stringList(selfCheckRefs)) return;

    const currentPackageIndex = packageIndex.get(packageId)!;
    if (status === 'unsupported-effort') {
      if (activeAttempt) errors.push(`${path} cannot record unsupported effort while a child is active`);
      if (childTaskId !== null || typeof effort !== 'string' || !effort.trim() || evidenceRefs.length === 0) {
        errors.push(`${path} unsupported-effort requires the rejected effort, no child task, and failure evidence`);
      }
      if (started.has(attemptId) || unsupportedEvents.some(event => event['attemptId'] === attemptId)) {
        errors.push(`${path}.attemptId must identify one attempt event`);
      }
      unsupportedEvents.push(entry);
      return;
    }

    if (status === 'started') {
      if (activeAttempt) errors.push(`${path} started while child attempt ${activeAttempt} is still active`);
      for (let priorIndex = 0; priorIndex < currentPackageIndex; priorIndex += 1) {
        const prior = packages[priorIndex];
        const priorId = isPlainRecord(prior) ? prior['id'] : undefined;
        if (typeof priorId === 'string' && !completedPackages.has(priorId)) {
          errors.push(`${path} started before the prior package completed`);
          break;
        }
      }
      if (typeof childTaskId !== 'string' || !childTaskId.trim() || typeof effort !== 'string' || !effort.trim()) {
        errors.push(`${path} started requires childTaskId and effort`);
        return;
      }
      if (evidenceRefs.length === 0) errors.push(`${path}.evidenceRefs requires child creation evidence`);
      if (started.has(attemptId) || unsupportedEvents.some(event => event['attemptId'] === attemptId)) {
        errors.push(`${path}.attemptId must identify one attempt event`);
      }
      const priorChild = childByPackage.get(packageId);
      if (priorChild && priorChild !== childTaskId) errors.push(`${path} violates one-child-per-package`);
      if (priorChild) errors.push(`${path} creates a second child for one package`);
      childByPackage.set(packageId, childTaskId);
      started.set(attemptId, { packageId, childTaskId, effort });
      activeAttempt = attemptId;
      return;
    }

    if (status !== 'completed' && status !== 'failed' && status !== 'stopped') return;
    const start = started.get(attemptId);
    if (!start || terminal.has(attemptId)) {
      errors.push(`${path} must close one previously started child attempt exactly once`);
      return;
    }
    if (activeAttempt !== attemptId || start.packageId !== packageId || start.childTaskId !== childTaskId || start.effort !== effort) {
      errors.push(`${path} must match the active child attempt`);
      return;
    }
    if (evidenceRefs.length === 0) errors.push(`${path}.evidenceRefs requires terminal child evidence`);
    if (status === 'completed') {
      if (selfCheckRefs.length === 0) errors.push(`${path}.selfCheckRefs requires completed package self-check evidence`);
      completedPackages.add(packageId);
    } else {
      failedEvents.push(entry);
    }
    terminal.add(attemptId);
    activeAttempt = null;
  });

  const recoveryStatus = recovery['status'];
  const recoveryBasis = recovery['basisRefs'];
  const recoveryEvidence = recovery['evidenceRefs'];
  const supportedEffort = recovery['supportedEffort'];
  if (!stringList(recoveryBasis) || !stringList(recoveryEvidence)) return [...new Set(errors)];
  const hasFaults = unsupportedEvents.length > 0 || failedEvents.length > 0;
  const faultRefs = [...unsupportedEvents, ...failedEvents].flatMap(event =>
    Array.isArray(event['evidenceRefs']) ? event['evidenceRefs'] as string[] : []);
  const unsupportedRetries = unsupportedEvents.map(unsupported => {
    const unsupportedIndex = attempts.indexOf(unsupported);
    const retry = attempts.slice(unsupportedIndex + 1).find(event => event['status'] === 'started'
      && event['packageId'] === unsupported['packageId']);
    return { unsupported, retry };
  });
  unsupportedRetries.forEach(({ unsupported, retry }) => {
    if (!retry) return;
    const retryIndex = attempts.indexOf(retry);
    if (typeof unsupported['effort'] === 'string' && retry['effort'] === unsupported['effort']) {
      errors.push(`delegation.attempts[${retryIndex}].effort cannot repeat unsupported effort ${unsupported['effort']}`);
    }
    if (recoveryStatus === 'exhausted') {
      errors.push(`delegation.attempts[${retryIndex}] cannot start after exhausted recovery`);
    }
  });
  if (!hasFaults) {
    if (recoveryStatus !== 'not-required' || recoveryBasis.length > 0 || recoveryEvidence.length > 0 || supportedEffort !== null) {
      errors.push('delegation.recovery must be not-required when no delegation fault occurred');
    }
  } else if (recoveryStatus === 'recovered') {
    if (failedEvents.length > 0 || unsupportedEvents.length === 0 || typeof supportedEffort !== 'string' || !supportedEffort.trim() || recoveryEvidence.length === 0) {
      errors.push('delegation.recovery.recovered requires supported-effort evidence and a retryable unsupported-effort attempt');
    }
    addMissingReferences(errors, recoveryBasis, faultRefs, 'delegation.recovery.basisRefs');
    unsupportedRetries.forEach(({ retry, unsupported }) => {
      if (!retry || retry['effort'] !== supportedEffort) {
        const unsupportedIndex = attempts.indexOf(unsupported);
        const retryIndex = retry ? attempts.indexOf(retry) : unsupportedIndex + 1;
        errors.push(`delegation.attempts[${retryIndex}].effort must match the recovered supportedEffort`);
      }
    });
  } else if (recoveryStatus === 'exhausted') {
    if (!hasFaults || recoveryEvidence.length === 0 || supportedEffort !== null) {
      errors.push('delegation.recovery.exhausted requires fault and recovery evidence');
    }
    addMissingReferences(errors, recoveryBasis, faultRefs, 'delegation.recovery.basisRefs');
  } else {
    errors.push('delegation.recovery status does not match recorded delegation attempts');
  }

  const takeoverStatus = takeover['status'];
  const takeoverPackages = takeover['packageIds'];
  const takeoverEvidence = takeover['evidenceRefs'];
  const preservedChanges = takeover['preservedChangeRefs'];
  if (!stringList(takeoverPackages) || !stringList(takeoverEvidence) || !stringList(preservedChanges)) {
    return [...new Set(errors)];
  }
  if (takeoverStatus === 'not-taken-over') {
    if (takeoverPackages.length > 0 || takeoverEvidence.length > 0 || preservedChanges.length > 0) {
      errors.push('delegation.takeover must not include takeover evidence when status is not-taken-over');
    }
    if (recoveryStatus === 'exhausted') errors.push('delegation.takeover is required when recovery is exhausted');
  } else if (takeoverStatus === 'taken-over') {
    if (activeAttempt) errors.push('delegation.takeover cannot begin while a child attempt is active');
    if (!hasFaults || recoveryStatus !== 'exhausted') errors.push('delegation.takeover requires exhausted recovery after a recorded fault');
    if (takeoverEvidence.length === 0) errors.push('delegation.takeover.evidenceRefs requires actual D work evidence');
    if (takeoverPackages.length === 0) errors.push('delegation.takeover.packageIds requires packages completed by D');
    const expectedTakeoverPackages = packages.flatMap(entry => {
      const id = isPlainRecord(entry) ? entry['id'] : undefined;
      return typeof id === 'string' && !completedPackages.has(id) ? [id] : [];
    });
    if (takeoverPackages.length !== expectedTakeoverPackages.length
      || expectedTakeoverPackages.some(id => !takeoverPackages.includes(id))) {
      errors.push('delegation.takeover.packageIds must match the remaining uncompleted packages');
    }
    const actualPartialChanges = failedEvents.flatMap(event =>
      Array.isArray(event['partialChangeRefs']) ? event['partialChangeRefs'] as string[] : []);
    if (actualPartialChanges.some(reference => !preservedChanges.includes(reference))) {
      errors.push('delegation.takeover must preserve every recorded partial change');
    }
    preservedChanges.forEach(reference => {
      if (!actualPartialChanges.includes(reference)) errors.push(`delegation.takeover.preservedChangeRefs contains unrecorded change ${reference}`);
    });
  } else {
    errors.push('delegation.takeover status is invalid');
  }

  if (activeAttempt && !errors.some(error => error === 'delegation.takeover cannot begin while a child attempt is active')) {
    errors.push('delegation.attempts contains an unfinished child attempt');
  }
  if (packages.length > 1 && takeoverStatus !== 'taken-over') {
    packages.forEach(entry => {
      const id = isPlainRecord(entry) ? entry['id'] : undefined;
      if (typeof id === 'string' && !completedPackages.has(id)) errors.push(`delegation.package ${id} has no completed child or D takeover evidence`);
    });
  }
  return [...new Set(errors)];
}

/** Ensures a stated review mode and its evidence are part of the current DT result. */
export function validateReviewModeEvidence(value: unknown, reviewEvidence: unknown): string[] {
  if (!isPlainRecord(value) || !isPlainRecord(reviewEvidence)) return [];
  const actual = value['actual'];
  const engineStatus = value['engineStatus'];
  const modeEvidence = value['evidenceRefs'];
  const reviewEvidenceRefs = reviewEvidence['evidenceRefs'];
  const errors: string[] = [
    ...referenceListErrors(modeEvidence, 'reviewMode.evidenceRefs', true),
    ...referenceListErrors(reviewEvidenceRefs, 'review_evidence.evidenceRefs', true),
  ];
  if (!Array.isArray(modeEvidence) || !Array.isArray(reviewEvidenceRefs)) return [...new Set(errors)];
  if (actual === 'direct' && engineStatus !== 'unavailable') {
    errors.push('reviewMode.actual=direct requires engineStatus=unavailable');
  }
  if (engineStatus === 'unavailable' && actual !== 'direct') {
    errors.push('reviewMode.engineStatus=unavailable requires actual=direct');
  }
  modeEvidence.forEach((reference, index) => {
    if (typeof reference !== 'string') return;
    if (!reviewEvidenceRefs.includes(reference)) {
      errors.push(`reviewMode.evidenceRefs[${index}] must be present in review_evidence.evidenceRefs`);
    }
  });
  return errors;
}

/**
 * 上游交付契约（「上游对下游负责」宗旨）：每阶段任务完成交接 metadata 必须产出的键。
 * key = `${assignee}:${mode}`；仅列出「下游实际读取」的硬交付物——
 *   - w:kb（W2/W3）：kb_url + page_path = KB 同步页（下游 wiki_read 读原文 / 收尾）
 *   - p:openspec（P）：artifacts_path = openspec 实施计划产物路径（W2 读取同步 KB）；
 *     pt_decision = P 判定是否需要计划评审的硬键（v2：needed 布尔必填，needed=true 时 reason 必填）
 * d:execute 的 git 产物证据由 hasDeliveryEvidence 单独判定；pt/dt 由 validateReviewEvidence 判定，
 * 二者不重复登记。
 * 未列出的 mode（w:external 可选、align 旧兼容等）无硬交付约束。
 * v2 断代：w:file 交付键随旧 w1 预取阶段已删除。
 */
const REQUIRED_DELIVERY: Record<string, string[]> = {
  'w:kb': ['kb_url', 'page_path'],
  'p:openspec': ['artifacts_path', 'pt_decision'],
};

export function requiredDeliveryKeys(assignee: Role, mode: TaskMode): string[] {
  return REQUIRED_DELIVERY[`${assignee}:${mode}`] ?? [];
}

/** v2：pt_decision 结构校验（needed 布尔必填；needed=true 时 reason 必填）。返回缺失键列表。
 *  2026-09-21：metadata 非对象（双重编码字符串）时报类型真因，不产生误导性 'pt_decision' 缺键文案。 */
/**
 * 取一条缺失项对应的**字段名**。
 *
 * `missingDeliveryKeys` / `missingChecklistContractKeys` 的返回值可能是
 * 「字段名」也可能是「字段名 + 括号说明」（如 `kb_url (host 前缀必须为 …)`），
 * 历史上调用方把整个字符串当字段名拼进 `metadata.${key}`，产出不存在的字段，
 * 模型照着补永远补不上（2026-11-26 P 卡）。这里只切出真实字段名。
 */
export function deliveryFieldName(entry: string): string {
  const match = /^[A-Za-z_](?:[\w.]|\[\d+\])*/.exec(entry.trim());
  return match ? match[0] : entry.trim();
}

export function missingPtDecisionKeys(handoff: Handoff | undefined): string[] {
  const rawMeta: unknown = handoff?.metadata ?? {};
  if (typeof rawMeta !== 'object' || rawMeta === null) {
    return [`pt_decision (metadata must be an object, got ${Array.isArray(rawMeta) ? 'array' : typeof rawMeta})`];
  }
  const d = (rawMeta as Record<string, unknown>)['pt_decision'];
  if (typeof d !== 'object' || d === null) return ['pt_decision'];
  const o = d as Record<string, unknown>;
  if (typeof o['needed'] !== 'boolean') return ['pt_decision.needed'];
  if (o['needed'] === true && (typeof o['reason'] !== 'string' || o['reason'].trim().length === 0)) {
    return ['pt_decision.reason'];
  }
  return [];
}

/** 缺失的交付键（存在但为空的字符串/非字符串均视为缺失；pt_decision 走结构校验透传细粒度键）。
 *  可选 kbUrlBase：提供时对 w:kb 的 kb_url 做 host 前缀硬校验（防 LLM 手写错域名）、对 page_path 做
 *  命名空间格式校验（防 LLM 自造路径/拼错层级）——未提供则仅非空校验（兼容旧调用/测试）。 */
export function missingDeliveryKeys(assignee: Role, mode: TaskMode, handoff: Handoff | undefined, kbUrlBase?: string): string[] {
  const keys = requiredDeliveryKeys(assignee, mode);
  if (keys.length === 0) return [];
  if (!handoff) return keys.slice();
  // 2026-09-21：metadata 非对象（模型双重编码字符串穿透 {type:'json'} 宽参数）时，m[k] 对字符串
  // 索引静默 undefined → 误导性 "delivery required" 缺键报错。此处报类型真因（纵深防线）。
  const rawMeta: unknown = handoff.metadata ?? {};
  const metaOk = typeof rawMeta === 'object' && rawMeta !== null && !Array.isArray(rawMeta);
  const m = metaOk ? (rawMeta as Record<string, unknown>) : null;
  // 推导修正：kbUrlBase === undefined 才是宽松；'' 是 local strict
  const hasBase = kbUrlBase !== undefined;
  const base = hasBase ? kbUrlBase.replace(/\/$/, '') : null;
  const strict = base !== null;
  const missing: string[] = [];
  for (const k of keys) {
    if (k === 'pt_decision') {
      missing.push(...missingPtDecisionKeys(handoff));
      continue;
    }
    if (!metaOk) {
      missing.push(`${k} (metadata must be an object, got ${Array.isArray(rawMeta) ? 'array' : typeof rawMeta})`);
      continue;
    }
    const v = m![k];
    if (strict && k === 'kb_url' && base === '') {
      // local 模式：kb_url 必须显式空串（非缺失键）
      if (typeof v !== 'string' || v.trim() !== '') {
        // local 模式同样要先区分「层级错」与「真缺键」：模型把 kb_url 放进 metadata.handoff
        // 时，报「本地模式 kb_url 必须为空串」会把真因（挂载位置）掩盖成值域问题。
        const nested = findNestedDeliveryKey(m!, k);
        missing.push(nested
          ? `${k} (found under metadata.${nested} — it must be a top-level key of metadata)`
          : `${k} (本地模式 kb_url 必须为空串)`);
      }
      continue;
    }
    if (typeof v !== 'string' || v.trim().length === 0) {
      // 层级错误与真缺键要区分开：模型把字段放进 metadata.handoff 等嵌套层时，
      // 读到的仍是 undefined，但真因是挂载位置错而不是没给这个字段。
      // 不区分就会给出「缺键」这种误导性结论（2026-10-29 t_7_mvsg59r7 实测）。
      // 只有顶层键**不存在**时才查嵌套层：顶层键存在但为空是「值不合法」，
      // 报「found under ...」会误导模型去改层级而不是补值。
      const nested = Object.prototype.hasOwnProperty.call(m!, k)
        ? undefined
        : findNestedDeliveryKey(m!, k);
      missing.push(nested
        ? `${k} (found under metadata.${nested} — it must be a top-level key of metadata)`
        : k);
    } else if (strict && k === 'kb_url' && !v.startsWith(base)) {
      missing.push(`${k} (host 前缀必须为 ${base})`);
    } else if (strict && k === 'page_path' && base === '') {
      if (!isLocalKbPagePath(v)) missing.push(`${k} (本地模式必须为本地库 wiki/** 相对路径)`);
    } else if (strict && k === 'page_path' && !isAllowedWikiPagePath(v)) {
      missing.push(`${k} (必须为 ${KB_PAGE_NAMESPACES_HINT} 命名空间)`);
    }
  }
  return missing;
}

/**
 * 在 metadata 的常见嵌套层里找同名交付键（用于识别「层级错」而非「缺键」）。
 * 只查一层常见容器，避免深搜把无关同名键当成命中。
 */
function findNestedDeliveryKey(m: Record<string, unknown>, key: string): string | undefined {
  const containers = ['handoff', 'delivery', 'report', 'result', 'output', 'payload'];
  for (const name of containers) {
    const nested = m[name];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)
      && Object.prototype.hasOwnProperty.call(nested, key)) {
      return name;
    }
  }
  return undefined;
}

export function missingChecklistContractKeys(chain: Chain, handoff: Handoff | undefined): string[] {
  if (chain.checklistContractVersion !== 1) return [];
  const result = validateOpenSpecChecklistContractV1(handoff?.metadata?.['checklist_contract']);
  return result.ok ? [] : result.errors;
}

export function hasRequiredDelivery(assignee: Role, mode: TaskMode, handoff: Handoff | undefined): boolean {
  return missingDeliveryKeys(assignee, mode, handoff).length === 0;
}

export interface GitDelivery {
  commitHash: string;
  branch: string;
  worktreeDir: string;
  push: {
    required: boolean;
    status: 'not-required' | 'succeeded' | 'failed';
    evidenceRefs: readonly string[];
  };
}

/** Local KB pages never expose a remote URL; remote URLs must use the configured wiki-vault base. */
export function publicationKbUrl(kbMode: 'remote' | 'local', configuredBaseUrl: string, pagePath: string): string {
  if (kbMode === 'local') return '';
  let parsed: URL;
  try { parsed = new URL(configuredBaseUrl); }
  catch { throw new Error('wiki-vault base URL is missing or invalid'); }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname || parsed.username || parsed.password) {
    throw new Error('wiki-vault base URL is missing or invalid');
  }
  return configuredBaseUrl.replace(/\/+$/, '') + '/#/page/' + pagePath;
}

/** Immutable W2/W3 paths include the full content digest so a later version cannot overwrite history. */
export function versionedPublicationPagePath(
  pagePrefix: string,
  repoSlug: string,
  chainId: string,
  taskId: string,
  contentDigest: string,
): string {
  if (!/^[a-z0-9-]+$/.test(repoSlug) || !/^ch_[0-9a-z_]+$/.test(chainId)
    || !/^t_[0-9a-z_]+$/.test(taskId) || !/^[a-f0-9]{64}$/.test(contentDigest)) {
    throw new Error('invalid versioned publication identity');
  }
  const pagePath = `${pagePrefix}${repoSlug}/${chainId}/${taskId}_${contentDigest}.md`;
  if (!isAllowedWikiPagePath(pagePath, pagePrefix)) throw new Error('versioned publication path is outside allowed KB namespaces');
  return pagePath;
}

function invalidGitDelivery(path: string): OperationResult<never> {
  return {
    ok: false, kind: 'correctable', code: 'invalid-git-delivery', paths: [path], evidenceRefs: [],
    nextAction: 'Provide a commit-bound GitDelivery and a push result matching the active policy',
  };
}

/** Validates the system projection of a D handoff; push policy is supplied by the active contract. */
export function validateGitDelivery(value: unknown, requiredPush: boolean): OperationResult<GitDelivery> {
  const exact = (record: Record<string, unknown>, keys: readonly string[]) => {
    const ownKeys = Reflect.ownKeys(record);
    return ownKeys.length === keys.length && ownKeys.every(key => typeof key === 'string' && keys.includes(key));
  };
  const text = (candidate: unknown): candidate is string => typeof candidate === 'string'
    && candidate.length > 0 && candidate.trim() === candidate && !/[\u0000-\u001f\u007f]/.test(candidate);
  if (!isPlainRecord(value) || !exact(value, ['commitHash', 'branch', 'worktreeDir', 'push'])) return invalidGitDelivery('$');
  if (!text(value['commitHash'])) return invalidGitDelivery('commitHash');
  if (!text(value['branch'])) return invalidGitDelivery('branch');
  if (!text(value['worktreeDir']) || !isAbsolute(value['worktreeDir'])) return invalidGitDelivery('worktreeDir');
  const push = value['push'];
  if (!isPlainRecord(push) || !exact(push, ['required', 'status', 'evidenceRefs'])) return invalidGitDelivery('push');
  if (push['required'] !== requiredPush) return invalidGitDelivery('push.required');
  if (push['status'] !== 'not-required' && push['status'] !== 'succeeded' && push['status'] !== 'failed') {
    return invalidGitDelivery('push.status');
  }
  const refs = push['evidenceRefs'];
  if (!Array.isArray(refs) || Reflect.ownKeys(refs).length !== refs.length + 1
    || refs.some(reference => !text(reference)) || new Set(refs).size !== refs.length) {
    return invalidGitDelivery('push.evidenceRefs');
  }
  if (requiredPush && push['status'] !== 'succeeded') return invalidGitDelivery('push.status');
  if (push['status'] === 'not-required' && refs.length !== 0) return invalidGitDelivery('push.evidenceRefs');
  if (push['status'] !== 'not-required' && refs.length === 0) return invalidGitDelivery('push.evidenceRefs');
  return {
    ok: true,
    value: {
      commitHash: value['commitHash'], branch: value['branch'], worktreeDir: value['worktreeDir'],
      push: { required: requiredPush, status: push['status'], evidenceRefs: [...refs] },
    },
  };
}

export type PublicationObservation = {
  state: 'not-checked' | 'read-failed' | 'matching' | 'missing' | 'mismatch' | 'unknown';
  result: ArtifactRef | null;
};

export interface PublicationRecoveryPlan {
  action: 'write' | 'read-original' | 'verified' | 'uncertain';
  checkpoint: PendingPublicationRecord;
  publication: PublicationRecord | null;
}

const SHA256 = /^[a-f0-9]{64}$/;

function isPublicationRef(value: unknown): value is Ref {
  return isPlainRecord(value)
    && Reflect.ownKeys(value).length === 3
    && typeof value['id'] === 'string' && value['id'].trim() === value['id'] && value['id'].length > 0
    && Number.isSafeInteger(value['revision']) && Number(value['revision']) > 0
    && typeof value['digest'] === 'string' && SHA256.test(value['digest']);
}

function isPublicationArtifact(value: unknown): value is ArtifactRef {
  return isPlainRecord(value)
    && Reflect.ownKeys(value).length === 4
    && typeof value['path'] === 'string' && value['path'].trim() === value['path'] && value['path'].length > 0
    && typeof value['sha256'] === 'string' && SHA256.test(value['sha256'])
    && typeof value['mediaType'] === 'string' && value['mediaType'].trim() === value['mediaType'] && value['mediaType'].length > 0
    && typeof value['complete'] === 'boolean';
}

function invalidPublication(path: string, kind: 'correctable' | 'needs-evidence' = 'correctable'): OperationResult<never> {
  return {
    ok: false, kind, code: 'invalid-publication-checkpoint', paths: [path], evidenceRefs: [],
    nextAction: kind === 'needs-evidence' ? 'Read the existing fixed page and preserve an uncertain checkpoint when its result is unknown' : 'Use the same request identity and exact publication content',
  };
}

/** Pure checkpoint transition planner. It does not persist events or perform wiki IO. */
export function resolvePublicationCheckpoint(
  current: PendingPublicationRecord | null,
  request: Omit<PendingPublicationRecord, 'step' | 'result'>,
  observation: PublicationObservation,
): OperationResult<PublicationRecoveryPlan> {
  const requestKeys = ['requestId', 'taskId', 'phase', 'sourceRefs', 'pagePath', 'contentDigest'];
  if (!isPlainRecord(request) || Reflect.ownKeys(request).length !== requestKeys.length
    || Reflect.ownKeys(request).some(key => typeof key !== 'string' || !requestKeys.includes(key))) return invalidPublication('request');
  const text = (value: unknown) => typeof value === 'string' && value.length > 0 && value.trim() === value;
  if (!text(request.requestId) || !text(request.taskId) || (request.phase !== 'w2' && request.phase !== 'w3')
    || !text(request.pagePath) || typeof request.contentDigest !== 'string' || !SHA256.test(request.contentDigest)
    || !Array.isArray(request.sourceRefs) || request.sourceRefs.length === 0
    || Reflect.ownKeys(request.sourceRefs).length !== request.sourceRefs.length + 1
    || !request.sourceRefs.every(isPublicationRef)
    || new Set(request.sourceRefs.map(ref => `${ref.id}:${ref.revision}`)).size !== request.sourceRefs.length) {
    return invalidPublication('request');
  }
  if (!isPlainRecord(observation) || Reflect.ownKeys(observation).length !== 2
    || !['not-checked', 'read-failed', 'matching', 'missing', 'mismatch', 'unknown'].includes(String(observation.state))
    || (observation.result !== null && !isPublicationArtifact(observation.result))) return invalidPublication('observation');

  const identity = {
    requestId: request.requestId, taskId: request.taskId, phase: request.phase,
    sourceRefs: request.sourceRefs, pagePath: request.pagePath, contentDigest: request.contentDigest,
  };
  const requestedCheckpoint: PendingPublicationRecord = { ...identity, step: 'requested', result: null };
  const plan = (action: PublicationRecoveryPlan['action'], checkpoint: PendingPublicationRecord, publication: PublicationRecord | null = null): OperationResult<PublicationRecoveryPlan> => ({
    ok: true, value: { action, checkpoint, publication },
  });
  if (current === null) {
    if (observation.state !== 'not-checked' || observation.result !== null) return invalidPublication('checkpoint', 'needs-evidence');
    return plan('write', requestedCheckpoint);
  }
  if (!isPlainRecord(current) || Reflect.ownKeys(current).length !== 8
    || canonicalDigest({
      requestId: current.requestId, taskId: current.taskId, phase: current.phase,
      sourceRefs: current.sourceRefs, pagePath: current.pagePath, contentDigest: current.contentDigest,
    }) !== canonicalDigest(identity)) return invalidPublication('requestId/content binding');
  if (!['requested', 'written', 'verified', 'uncertain'].includes(current.step)
    || (current.result !== null && !isPublicationArtifact(current.result))
    || (current.step === 'requested' && current.result !== null)
    || (current.step === 'written' && current.result === null)
    || (current.step === 'verified' && current.result?.complete !== true)) return invalidPublication('checkpoint');
  if (current.step === 'verified') {
    const publication: PublicationRecord = {
      taskId: current.taskId, phase: current.phase, sourceRefs: current.sourceRefs,
      pagePath: current.pagePath, contentDigest: current.contentDigest, result: current.result!,
    };
    return plan('verified', current, publication);
  }
  if (observation.state === 'read-failed' || observation.state === 'not-checked') return plan('read-original', current);
  const result = observation.result;
  if (observation.state === 'matching' && isPublicationArtifact(result)
    && result.path === request.pagePath && result.sha256 === request.contentDigest
    && result.mediaType === 'text/markdown' && result.complete) {
    const checkpoint: PendingPublicationRecord = { ...identity, step: 'verified', result };
    const publication: PublicationRecord = {
      taskId: request.taskId, phase: request.phase, sourceRefs: request.sourceRefs,
      pagePath: request.pagePath, contentDigest: request.contentDigest, result,
    };
    return plan('verified', checkpoint, publication);
  }
  const checkpoint: PendingPublicationRecord = {
    ...identity, step: 'uncertain', result: current.result,
  };
  return plan('uncertain', checkpoint);
}

/** 交付契约缺失的父卡项（供 V 建下游卡前的前置校验）。 */
export interface MissingParentDelivery {
  taskId: string;
  assignee: Role;
  mode: TaskMode;
  missing: string[];
}

/** 对一组父任务 id 做交付契约校验，返回缺关键交付物的父卡清单（无缺失返回空数组）。
 *  kbUrlBase 可选透传 missingDeliveryKeys（与上方 kbUrlBase 推导修正配套——local 模式传 '' 走 strict local 分支）。 */
export function missingParentDelivery(state: BoardState, parentIds: string[], kbUrlBase?: string): MissingParentDelivery[] {
  const out: MissingParentDelivery[] = [];
  for (const pid of parentIds) {
    const pt = state.tasks.get(pid);
    if (!pt) continue;
    const missing = missingDeliveryKeys(pt.assignee, pt.mode, state.handoffs.get(pid), kbUrlBase);
    if (missing.length > 0) out.push({ taskId: pid, assignee: pt.assignee, mode: pt.mode, missing });
  }
  return out;
}
