import {
  canonicalDigest,
  type OperationResult,
  type PlanBody,
  type PolicyBody,
  type Ref,
  type Versioned,
} from './execution-contract.js';
import { evaluatePtRisk, validateProposedPlan } from './contract-policy.js';

export interface PPlanProposalFacts {
  policyRef: Ref;
  activePlanRef: Ref | null;
  activePlanBody: PlanBody | null;
  activePlanProducerTaskId: string | null;
  priorProposalRequiresPt: boolean;
  reworkRequiresPt: boolean;
  hasPtCard: boolean;
}

export interface PPlanProposalInput {
  taskId: string;
  policy: Versioned<PolicyBody>;
  policyRef: Ref;
  facts: PPlanProposalFacts;
  metadata: Record<string, unknown>;
}

export interface PPlanProposalDecision {
  body: PlanBody;
  planRef: Ref;
  sourceRefs: string[];
  ptNeeded: boolean;
  adoptsImmediately: boolean;
  unchangedAdoption: boolean;
}

export interface PPlanProposalIssue {
  path: string;
  message: string;
}

export type PPlanProposalResult =
  | { ok: true; value: PPlanProposalDecision }
  | {
      ok: false;
      kind: 'correctable' | 'needs-evidence';
      code: 'p-plan-invalid';
      paths: string[];
      issues: PPlanProposalIssue[];
      nextAction: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(
  issues: PPlanProposalIssue[],
  nextAction = 'Correct the P plan declaration against the active policy and the listed fields, then submit again.',
): PPlanProposalResult {
  const rework = issues.some(issue => issue.message.includes('existing PT re-review'));
  const replace = issues.some(issue => issue.message.includes('cannot replace the effective plan'));
  return {
    ok: false,
    kind: 'correctable',
    code: 'p-plan-invalid',
    paths: [...new Set(issues.map(issue => issue.path))],
    issues,
    nextAction: rework
      ? 'Declare pt_risk.needed=true so the existing PT re-review is preserved, then submit again.'
      : replace
        ? 'A revised plan must use the controlled amendment path; submit a new plan proposal through that path.'
        : nextAction,
  };
}

/**
 * Single pure decision for a P plan proposal. Dry-run preflight and the formal
 * receiver both consume this result; neither re-derives plan validity, risk
 * evaluation, or the rework re-review restriction.
 */
export function evaluatePPlanProposal(input: PPlanProposalInput): PPlanProposalResult {
  const { metadata, facts, policy, policyRef, taskId } = input;
  const rawPlan = metadata['execution_plan'];
  const candidate = isRecord(rawPlan) ? rawPlan : null;
  const issues: PPlanProposalIssue[] = [];
  if (candidate?.['policyRef'] !== undefined
    && canonicalDigest(candidate['policyRef']) !== canonicalDigest(policyRef)) {
    issues.push({ path: 'execution_plan.policyRef', message: 'execution_plan.policyRef does not match the active policy' });
  }
  const planInput = candidate ? { ...candidate, policyRef } : rawPlan;
  const validated = validateProposedPlan(planInput, policy);
  if (!validated.ok) {
    return invalid([...issues, ...validated.paths.map(path => ({
      path: `execution_plan.${path}`,
      message: `execution_plan.${path} is invalid (${validated.code}). ${validated.nextAction}`,
    }))], validated.nextAction);
  }
  const body = validated.value;
  const planRef: Ref = { id: 'plan-' + taskId, revision: 1, digest: canonicalDigest(body) };

  if (facts.activePlanRef) {
    const sameProducer = facts.activePlanProducerTaskId === taskId;
    const sameBody = facts.activePlanBody !== null && canonicalDigest(body) === canonicalDigest(facts.activePlanBody);
    if (sameProducer && sameBody) {
      return {
        ok: true,
        value: {
          body,
          planRef: facts.activePlanRef,
          sourceRefs: [],
          ptNeeded: false,
          adoptsImmediately: false,
          unchangedAdoption: true,
        },
      };
    }
    return invalid([{
      path: 'execution_plan',
      message: 'execution_plan cannot replace the effective plan; a revised plan must use the controlled amendment path',
    }]);
  }

  const sourceRefs = Array.from(new Set([
    ...body.items.flatMap(item => item.sourceRefs),
    ...body.constraintEvidence.flatMap(entry => entry.sourceRefs),
  ]));
  if (sourceRefs.length === 0) {
    issues.push({
      path: 'execution_plan.sourceRefs',
      message: 'execution_plan.sourceRefs is required (plan items or constraint evidence must cite a source)',
    });
  }

  const rawRisk = metadata['pt_risk'];
  let ptNeeded: boolean | null = null;
  if (!isRecord(rawRisk)) {
    issues.push({ path: 'pt_risk', message: 'pt_risk declaration is required' });
  } else {
    for (const [key, expected] of [['policyRef', policyRef], ['planRef', planRef]] as const) {
      if (rawRisk[key] !== undefined && canonicalDigest(rawRisk[key]) !== canonicalDigest(expected)) {
        issues.push({ path: `pt_risk.${key}`, message: `pt_risk.${key} does not match the trusted reference` });
      }
    }
    const risk = evaluatePtRisk({ ...rawRisk, policyRef, planRef } as never);
    if (!risk.ok) {
      issues.push({
        path: `pt_risk.${risk.paths[0] ?? '$'}`,
        message: `pt_risk.${risk.paths[0] ?? '$'} is invalid (${risk.code})`,
      });
    } else {
      ptNeeded = risk.value.needed;
    }
  }
  if (ptNeeded === false && (facts.priorProposalRequiresPt || facts.reworkRequiresPt || facts.hasPtCard)) {
    issues.push({
      path: 'pt_risk.needed',
      message: 'pt_risk.needed is false but this P rework requires the existing PT re-review',
    });
  }
  const declared = metadata['pt_decision'];
  if (!isRecord(declared) || typeof declared['needed'] !== 'boolean'
    || typeof declared['reason'] !== 'string' || !declared['reason'].trim()) {
    issues.push({ path: 'pt_decision', message: 'a valid pt_decision with needed and reason is required' });
  } else if (ptNeeded !== null && declared['needed'] !== ptNeeded) {
    issues.push({
      path: 'pt_decision.needed',
      message: 'pt_decision.needed is inconsistent with the declared risk assessment',
    });
  }

  if (issues.length > 0) return invalid(issues);
  return {
    ok: true,
    value: {
      body,
      planRef,
      sourceRefs,
      ptNeeded: ptNeeded ?? false,
      adoptsImmediately: ptNeeded === false,
      unchangedAdoption: false,
    },
  };
}
