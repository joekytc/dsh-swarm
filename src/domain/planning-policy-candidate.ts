import type { PolicyBody } from './execution-contract.js';
import { resolveChecklistDeliveryBranch, validatePolicyCandidateForChecklist, type PlanningChecklist } from './planning-checklist.js';
import { activeTddCommand } from './tdd-plan.js';

/** Propose explicit defaults for human review; this function never issues approval. */
export function buildPlanningPolicyCandidate(
  checklist: PlanningChecklist,
  baselineSha: string | null,
  additionalBaselines: readonly (string | null)[] = [],
): PolicyBody {
  const targetBranch = resolveChecklistDeliveryBranch(checklist);
  if (!targetBranch) throw new Error('checklist.targetBranch is required before proposing an execution policy');
  const primary = checklist.targetRepos?.[0];
  const plan = checklist.tddPlan;
  if (!plan || plan.mode !== 'tdd') throw new Error('checklist.tddPlan must describe a runnable verification method');
  const runner = activeTddCommand(plan);
  if (!plan.docsOnly && !runner) throw new Error('checklist.tddPlan must describe a runnable verification method');
  const targets = checklist.spec.user_stories.map((text, index) => ({ id: `story-${index + 1}`, text, mandatory: true }));
  const repoBinding = (path: string, baseline: string | null, item: NonNullable<PlanningChecklist['targetRepos']>[number]) => ({
    repoDir: path, commonGitDir: null, baselineSha: baseline, targetBranch: item.targetBranch.trim(),
    baseBranch: item.baseBranch.trim(),
    ...(item.mergeTarget !== undefined ? { mergeTarget: item.mergeTarget } : {}),
    ...(item.executionDir ? { executionDir: item.executionDir } : {}),
    ...(checklist.executionMode ? { executionMode: checklist.executionMode } : {}),
    ...(checklist.worktreeName ? { worktreeName: checklist.worktreeName.trim() } : {}),
  });
  const additionalRepos = checklist.targetRepos?.slice(1).map((item, index) =>
    repoBinding(item.path, additionalBaselines[index] === undefined ? item.baselineSha : additionalBaselines[index], item));
  const policy: PolicyBody = {
    repo: { repoDir: checklist.manifest.repo.localPath, commonGitDir: null, baselineSha, targetBranch,
      ...(primary ? { baseBranch: primary.baseBranch.trim(), ...(primary.mergeTarget !== undefined ? { mergeTarget: primary.mergeTarget } : {}), ...(primary.executionDir ? { executionDir: primary.executionDir } : {}) } : {}),
      ...(checklist.executionMode ? { executionMode: checklist.executionMode } : {}), ...(checklist.worktreeName ? { worktreeName: checklist.worktreeName.trim() } : {}) },
    ...(additionalRepos?.length ? { additionalRepos } : {}),
    targets,
    runnerConstraints: [plan.docsOnly ? 'tddPlan.docsOnly=true' : `runner=${runner!.runner}; source=${runner!.source}; command=${JSON.stringify(runner!.command)}`],
    runnerConstraintKinds: [plan.existingRunner && !plan.docsOnly ? 'project-recommendation' : 'user-requirement'],
    dependencyGrants: Object.entries(plan.plan?.devDependencies ?? {}).map(([name, requestedRange]) => ({ name, requestedRange, scope: 'project-dev', installDir: '.' })),
    environmentEffects: [
      ...(plan.plan?.writeFiles.map(file => `writeFile:${file.path}`) ?? []),
      ...(plan.plan?.installCommand.length ? [`installCommand:${JSON.stringify(plan.plan.installCommand)}`] : []),
    ],
    verificationRequirements: targets.map(target => ({ targetId: target.id, layer: plan.docsOnly ? 'documentation' : 'acceptance', method: plan.docsOnly ? 'docs-only' : 'automated', gapId: null })),
    exactFiles: [], gaps: [], featurePushRequired: false,
  };
  const errors = validatePolicyCandidateForChecklist(policy, checklist, checklist.manifest.repo.localPath, baselineSha, additionalBaselines);
  if (errors.length) throw new Error(errors.join('; '));
  return policy;
}
