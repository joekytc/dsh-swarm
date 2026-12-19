import { canonicalDigest, type PlanBody, type PolicyBody, type Ref, type Versioned } from './execution-contract.js';
import { validateProposedPlan, validatePolicy } from './contract-policy.js';

export interface RevisionCandidateProposal {
  version: 1;
  planBody: PlanBody;
  policyBody?: PolicyBody;
}

export interface ResolvedRevisionCandidate {
  candidateDigest: string;
  policy: Versioned<PolicyBody>;
  plan: Versioned<PlanBody>;
}

export type RevisionCandidateResolution =
  | { ok: true; value: ResolvedRevisionCandidate }
  | { ok: false; reason: string };

function runnerMethodShape(plan: PlanBody): string {
  const stablePlan = { ...plan } as Record<string, unknown>;
  delete stablePlan['policyRef'];
  return canonicalDigest({
    ...stablePlan,
    items: plan.items.map(item => {
      const stable = { ...item } as Record<string, unknown>;
      delete stable['runner'];
      delete stable['argv'];
      delete stable['cwd'];
      return stable;
    }),
  });
}

export function isRunnerOnlyPlanChange(current: PlanBody, candidate: PlanBody): boolean {
  return canonicalDigest(current) !== canonicalDigest(candidate)
    && runnerMethodShape(current) === runnerMethodShape(candidate);
}

function policyExceptRunnerConstraints(policy: PolicyBody): string {
  const stable = { ...policy } as Record<string, unknown>;
  delete stable['runnerConstraints'];
  return canonicalDigest(stable);
}

function runnerConstraintChangesAreProjectRecommendations(current: PolicyBody, candidate: PolicyBody): boolean {
  const length = Math.max(current.runnerConstraints.length, candidate.runnerConstraints.length);
  for (let index = 0; index < length; index++) {
    if (current.runnerConstraints[index] === candidate.runnerConstraints[index]) continue;
    if (current.runnerConstraintKinds?.[index] !== 'project-recommendation'
      || candidate.runnerConstraintKinds?.[index] !== 'project-recommendation') return false;
  }
  return true;
}

/** Only classify a complete policy/plan amendment as runner-only when every changed constraint is an explicit project recommendation. */
export function isRunnerOnlyAmendment(
  currentPolicy: Versioned<PolicyBody>,
  currentPlan: PlanBody,
  candidatePolicy: Versioned<PolicyBody>,
  candidatePlan: PlanBody,
): boolean {
  const changed = canonicalDigest(currentPolicy) !== canonicalDigest(candidatePolicy)
    || canonicalDigest(currentPlan) !== canonicalDigest(candidatePlan);
  return changed
    && policyExceptRunnerConstraints(currentPolicy.body) === policyExceptRunnerConstraints(candidatePolicy.body)
    && runnerConstraintChangesAreProjectRecommendations(currentPolicy.body, candidatePolicy.body)
    && runnerMethodShape(currentPlan) === runnerMethodShape(candidatePlan);
}

function exactObject(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(value).length === keys.length
    && Reflect.ownKeys(value).every(key => typeof key === 'string' && keys.includes(key)
      && Object.hasOwn(descriptors[key as string]!, 'value'));
}

/** Resolve a complete method proposal against the exact active policy and plan. */
export function resolveRevisionCandidateProposal(
  raw: unknown,
  currentPolicy: Versioned<PolicyBody>,
  currentPlan: Versioned<PlanBody>,
  artifactSha256?: string,
): RevisionCandidateResolution {
  try {
    const keys = exactObject(raw, ['version', 'planBody', 'policyBody'])
      ? ['version', 'planBody', 'policyBody']
      : ['version', 'planBody'];
    if (!exactObject(raw, keys) || raw.version !== 1) {
      return { ok: false, reason: 'candidate must be version 1 with a complete planBody and optional policyBody' };
    }
    if (currentPolicy.ref.digest !== canonicalDigest(currentPolicy.body)
      || currentPlan.ref.digest !== canonicalDigest(currentPlan.body)
      || canonicalDigest(currentPlan.body.policyRef) !== canonicalDigest(currentPolicy.ref)) {
      return { ok: false, reason: 'active policy or plan is not internally consistent' };
    }

    let policy = currentPolicy;
    if (Object.hasOwn(raw, 'policyBody')) {
      const checkedPolicy = validatePolicy(raw.policyBody);
      if (!checkedPolicy.ok) return { ok: false, reason: `invalid policyBody at ${checkedPolicy.paths.join(', ')}` };
      const policyDigest = canonicalDigest(checkedPolicy.value);
      if (policyDigest !== currentPolicy.ref.digest) {
        policy = {
          ref: {
            id: currentPolicy.ref.id,
            revision: currentPolicy.ref.revision + 1,
            digest: policyDigest,
          },
          body: structuredClone(checkedPolicy.value),
          previous: structuredClone(currentPolicy.ref),
          sourceRefs: [...new Set([
            ...currentPolicy.sourceRefs,
            ...(artifactSha256 ? [`artifact:${artifactSha256}`] : []),
          ])],
        };
      }
    }

    const checkedPlan = validateProposedPlan(raw.planBody, policy);
    if (!checkedPlan.ok) return { ok: false, reason: `invalid planBody at ${checkedPlan.paths.join(', ')}. ${checkedPlan.nextAction}` };
    const planBody = structuredClone(checkedPlan.value);
    const plan: Versioned<PlanBody> = {
      ref: {
        id: currentPlan.ref.id,
        revision: currentPlan.ref.revision + 1,
        digest: canonicalDigest(planBody),
      },
      body: planBody,
      previous: structuredClone(currentPlan.ref),
      sourceRefs: artifactSha256 ? [`artifact:${artifactSha256}`] : [],
    };
    return {
      ok: true,
      value: {
        candidateDigest: canonicalDigest(raw),
        policy: structuredClone(policy),
        plan,
      },
    };
  } catch (error) {
    return { ok: false, reason: `candidate content could not be validated: ${error instanceof Error ? error.message : String(error)}` };
  }
}
