import { canonicalDigest, type ArtifactRef, type ContractArtifactStore } from '../../src/domain/execution-contract.js';
import { collectPlanningSourceRefs, type PlanningChecklist } from '../../src/domain/planning-checklist.js';
import { buildPlanningPolicyCandidate } from '../../src/domain/planning-policy-candidate.js';
import { requestPlanningPolicyApproval } from '../../src/services/tdd-plan-confirmation.js';

/** In-memory ContractArtifactStore for route-level planning policy approvals. */
export function memoryPlanningArtifactStore(): ContractArtifactStore & { objects: Map<string, unknown> } {
  const objects = new Map<string, unknown>();
  return {
    objects,
    async putJson(value: unknown) {
      const sha256 = canonicalDigest(value);
      const ref: ArtifactRef = { path: `objects/${sha256}.json`, sha256, mediaType: 'application/json', complete: true };
      objects.set(ref.path, structuredClone(value));
      return ref;
    },
    async readJson(ref: { path: string }) {
      const value = objects.get(ref.path);
      if (value === undefined) throw new Error('missing artifact ' + ref.path);
      return structuredClone(value);
    },
    async putOutput() { throw new Error('not used'); },
  } as ContractArtifactStore & { objects: Map<string, unknown> };
}

/**
 * Attach an approved V2 planning executionContract to a checklist fixture.
 *
 * Route tests that exercise validation after the V2 admission gate need a
 * checklist whose executionContract can be re-verified from the same artifact
 * store passed to the route. This builds one through the production approval
 * service; it never bypasses the gate.
 */
export async function approvePlanningChecklist(
  checklist: PlanningChecklist,
  opts: {
    sessionId?: string;
    repoDir?: string;
    baselineSha?: string | null;
    additionalBaselines?: readonly (string | null)[];
    artifactStore?: ReturnType<typeof memoryPlanningArtifactStore>;
    capabilities?: PlanningChecklist['capabilities'];
  } = {},
): Promise<{ checklist: PlanningChecklist; artifactStore: ReturnType<typeof memoryPlanningArtifactStore> }> {
  const artifactStore = opts.artifactStore ?? memoryPlanningArtifactStore();
  const sessionId = opts.sessionId ?? 'session_main';
  const repoDir = opts.repoDir ?? checklist.manifest.repo.localPath;
  const policyCandidate = buildPlanningPolicyCandidate(checklist, opts.baselineSha ?? null, opts.additionalBaselines ?? []);
  const approval = await requestPlanningPolicyApproval({
    userQuestions: { ask: async () => ({ answers: [{ id: 'planning-policy-approval', selected: ['批准该执行策略'] }] }) },
    artifactStore,
    policyCandidate,
    context: { sessionId, repoDir },
    sourceRefs: collectPlanningSourceRefs(checklist), candidateChecklist: checklist,
    impact: {
      tddPlan: checklist.tddPlan ?? null,
      tddPreflight: null,
      runnerScanArtifact: null,
      capabilities: (opts.capabilities ?? checklist.capabilities ?? {
        openspec: { layout: true, validator: 'local', state: 'available' },
        skills: { installed: [], state: 'degraded' },
        presets: { registered: ['kanban-v'], state: 'available' },
        mcp: { tapd: false, semble: false, codegraph: false },
        ocr: { available: false, mode: 'degraded', state: 'degraded' },
      }) as NonNullable<PlanningChecklist['capabilities']>,
      capabilityActions: [],
      targetBranch: checklist.targetBranch ?? policyCandidate.repo.targetBranch,
    },
    execution: { agent: { session: { id: 'live-' + sessionId } } },
  });
  if (!approval.ok) throw new Error('planning policy approval fixture failed: ' + approval.reason);
  return {
    checklist: { ...checklist, executionContract: { version: 2, policy: approval.policy, approvalRef: approval.approvalRef } },
    artifactStore,
  };
}

/** Minimal userQuestions stub that accepts the V2 chain acceptance card. */
export const acceptingV2UserQuestions = {
  async ask() {
    return { answers: [{ id: 'v2-chain-acceptance', selected: ['确认创建本次受控验收链'] }] };
  },
};
