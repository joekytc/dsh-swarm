/**
 * One place that decides how a blocked card can be released.
 *
 * The blocked-disposition protocol is fail-closed: a human release needs a
 * proof that the condition behind the block is resolved. Every block reason
 * the service can produce therefore needs a recovery kind, otherwise the card
 * can never leave `blocked`. This module is the single source for that
 * mapping; the runtime control, the human-facing diagnosis and the failure
 * classification all read it instead of repeating their own patterns.
 */

import { isReviewConclusionVoidBlockReason } from './runtime-review-conclusion-condition.js';

export type BlockRecoveryKind =
  | 'runtime-stale-reclaimed'
  | 'runtime-environment-continue-requested'
  | 'runtime-checklist-recheck-resolved'
  | 'runtime-review-conclusion-void'
  | 'runtime-author-disposition-release'
  | 'runtime-budget-window-release'
  | 'ocr-preflight-available'
  | 'unsupported';

const BUDGET_REASON = /^(retry-exhausted|gave_up|infra-retry-exhausted):/;
const GATE_BOUNCED_REASON = /gate bounced/;

/** The recovery kind of one blocked card. */
export function classifyBlockRecovery(reason: string, author: string): BlockRecoveryKind {
  if (author !== 'system') return 'runtime-author-disposition-release';
  if (reason.startsWith('stale-reclaim:')) return 'runtime-stale-reclaimed';
  if (/^(runner-interrupted|model-unavailable):/.test(reason)) return 'runtime-environment-continue-requested';
  if (/^checklist-/.test(reason)) return 'runtime-checklist-recheck-resolved';
  if (isReviewConclusionVoidBlockReason(reason)) return 'runtime-review-conclusion-void';
  // A retry or gate budget is a finite window the human may renew; the
  // release opens the next window instead of bypassing the quality gate.
  if (BUDGET_REASON.test(reason) || GATE_BOUNCED_REASON.test(reason)) return 'runtime-budget-window-release';
  return 'unsupported';
}

export interface BlockDiagnosis {
  category: string;
  owner: string;
}

/** The human-facing category and owner of one blocked card. */
export function classifyBlockDiagnosis(reason: string): BlockDiagnosis {
  if (/^tdd-plan-review-required:/.test(reason) || /^contract-v2 method-revision-required:/.test(reason)) {
    return { category: 'plan-revision-required', owner: 'human-decision' };
  }
  if (/^(retry-exhausted|gave_up|infra-retry-exhausted):/.test(reason) || GATE_BOUNCED_REASON.test(reason)) {
    return { category: 'guard-exhausted', owner: 'human-decision' };
  }
  if (/^(model-unavailable|workspace-unknown|target-repo-|review-tool-unavailable|runner-interrupted):/.test(reason)
    || /^kb-(unreachable|insufficient)/.test(reason)) {
    return { category: 'environment', owner: 'human-env' };
  }
  if (/^(delivery required|D delivery invalid|delegation invalid|PT pass advice not transferred|checklist|checklist_contract|review evidence required|publication receipt invalid|contract-v2 (correctable|needs-evidence))/.test(reason)) {
    return { category: 'correctable-exhausted', owner: 'agent' };
  }
  return { category: 'unknown', owner: 'unknown' };
}
