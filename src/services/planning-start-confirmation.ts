import { canonicalDigest, type ArtifactRef, type ContractArtifactStore, type PolicyBody, type PlanningPolicyReceipt } from '../domain/execution-contract.js';
import { canonicalChecklistSnapshot, collectPlanningSourceRefs, validatePolicyCandidateForChecklist, type PlanningChecklist } from '../domain/planning-checklist.js';
import { approvedRepoBindings, branchSemanticsOf } from '../domain/contract-policy.js';
import type { V2AcceptanceRequestBinding } from '../domain/execution-contract-version.js';
import { requestPlanningPolicyApproval, verifyPlanningPolicyApproval, type UserQuestionsLike } from './tdd-plan-confirmation.js';
import { approvedWorktreePath, planWorktreeMoves } from './worktree-bootstrap.js';
import { isPathInside } from '../dispatcher/target-repo.js';
import { readRunnerScanArtifact } from './tdd-plan-preflight.js';
import { baseCommitRefCandidates, originTrackingRef } from '../domain/branch-name.js';
import { execFileSync } from 'node:child_process';

export interface PlanningStartProof {
  sessionId: string;
  repoDir: string;
  checklistRef: string;
  checklistDigest: string;
  policyDigest: string;
  approvalDigest: string;
  artifactIdentity: string;
  answeredAt: number;
  worktreeMoves?: Readonly<Record<string, string>>;
  workspaceDir?: string;
}
const issuedProofs = new WeakSet<object>();

/** A model-supplied object cannot authorize a second approval scope. */
export function matchesPlanningStart(proof: PlanningStartProof | undefined, binding: V2AcceptanceRequestBinding): boolean {
  return !!proof && issuedProofs.has(proof) && proof.sessionId === binding.sessionId
    && (!proof.workspaceDir || proof.workspaceDir === binding.workspaceDir)
    && proof.repoDir === binding.repoDir && isPathInside(proof.repoDir, binding.workspaceDir)
    && proof.checklistRef === binding.checklistIdentity.ref && proof.checklistDigest === binding.checklistIdentity.digest
    && proof.policyDigest === binding.policyDigest && proof.approvalDigest === binding.approvalDigest
    && proof.artifactIdentity === binding.artifactIdentity;
}

export function planningDraftSnapshot(checklist: PlanningChecklist): PlanningChecklist {
  const copy = structuredClone(checklist);
  delete copy.executionContract;
  delete copy.startApprovalRef;
  copy.status = 'draft';
  return canonicalChecklistSnapshot(copy);
}

function liveRepositoryDrift(policy: PolicyBody): string | null {
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    for (const repo of approvedRepoBindings(policy)) {
      const git = (...args: string[]) => execFileSync('git', ['-C', repo.repoDir, ...args],
        { env, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      const base = branchSemanticsOf(repo)?.baseBranch;
      if (approvedWorktreePath(repo)) {
        // Worktree execution checks out baselineSha itself; the main checkout's
        // current branch is not part of the contract. Prove the approved base
        // ref still resolves to that exact commit instead of demanding a
        // master checkout (a bare `master` base used to fail here).
        let actual: string | null = null;
        for (const ref of baseCommitRefCandidates(base)) {
          try {
            actual = git('rev-parse', '--verify', '--quiet', '--end-of-options', ref + '^{commit}');
            break;
          } catch { /* try the next candidate ref */ }
        }
        if (!repo.baselineSha || actual !== repo.baselineSha) return 'planning-baseline-review-required';
        continue;
      }
      if (git('symbolic-ref', '--quiet', '--short', 'HEAD') !== base) return 'planning-branch-changed';
      if (policy.additionalRepos?.length && repo.baselineSha && git('rev-parse', '--verify', 'HEAD^{commit}') !== repo.baselineSha) {
        return 'planning-baseline-review-required';
      }
    }
    return null;
  } catch { return 'planning-branch-changed'; }
}

export async function requestPlanningStart(input: {
  checklist: PlanningChecklist; checklistRef: string; sessionId: string;
  policyCandidate: PolicyBody; impact: unknown; workspaceDir?: string;
  store: ContractArtifactStore; userQuestions?: UserQuestionsLike;
  execution?: { agent?: unknown; signal?: AbortSignal };
}): Promise<{ ok: true; checklist: PlanningChecklist; startRef: ArtifactRef; receipt: PlanningPolicyReceipt } | { ok: false; reason: string; userFeedback?: string }> {
  const draft = planningDraftSnapshot(input.checklist);
  const errors = validatePolicyCandidateForChecklist(input.policyCandidate, draft, draft.manifest.repo.localPath);
  if (errors.length) return { ok: false, reason: errors.join('; ') };
  const drift = liveRepositoryDrift(input.policyCandidate);
  if (drift) return { ok: false, reason: drift };
  if (!input.userQuestions) return { ok: false, reason: 'service-unavailable' };
  const sourceRefs = collectPlanningSourceRefs(draft);
  let impact = input.impact;
  if (draft.runnerScanRef) {
    const scan = await readRunnerScanArtifact(input.store, draft.runnerScanRef, { repoDir: draft.manifest.repo.localPath,
      targetBranch: input.policyCandidate.repo.targetBranch, baselineSha: input.policyCandidate.repo.baselineSha });
    if (!scan.ok) return { ok: false, reason: `runner-scan-${scan.reason}` };
    sourceRefs.push(`runnerScan:${scan.ref.sha256}`, ...scan.record.sourceRefs);
    impact = { ...(input.impact as Record<string, unknown>), runnerScanArtifact: { ref: scan.ref, record: scan.record } };
  }
  const bindings = approvedRepoBindings(input.policyCandidate);
  const worktreeMoves = input.workspaceDir && bindings.some(approvedWorktreePath)
    ? await planWorktreeMoves(bindings, input.workspaceDir, input.execution?.signal) : {};
  const preparation = bindings.flatMap(binding => {
    const path = approvedWorktreePath(binding);
    if (!path) return [];
    const source = worktreeMoves[binding.repoDir];
    return [source ? `迁移工作树 ${JSON.stringify(source)} → ${JSON.stringify(path)}`
      : `创建、绑定或复用工作树 ${JSON.stringify(path)}`];
  });
  // The real question service is called once. The full existing policy card is retained,
  // while its save-only semantics are replaced with the exact requested start scope.
  const result = await requestPlanningPolicyApproval({
    userQuestions: { async ask(request) {
      const response = await input.userQuestions!.ask({ ...request, questions: request.questions.map(question => {
        const detail = question.detail ?? '';
        const footer = detail.lastIndexOf('批准后会发生什么');
        return { ...question, header: '确认清单并开工',
          question: '是否确认以下完整需求清单和执行边界，并启动该清单对应的工作流？取消后草稿仍保留。',
          detail: `${footer < 0 ? detail : detail.slice(0, footer)}\n清单位置：${input.checklistRef}\n${preparation.join('\n')}\n本次确认同时批准所展示的清单、执行策略、工作树操作与建链启动。系统复核并准备全部工作树后再建链。若部分仓库失败，保留已完成的操作供重试。`,
          options: [{ label: '确认清单并开工' }, { label: '取消并保留草稿' }],
        };
      }) });
      return { ...response, answers: response.answers.map(answer => ({ ...answer,
        selected: answer.selected.map(label => label === '确认清单并开工' ? '批准该执行策略'
          : label === '取消并保留草稿' ? '取消并保持阻塞' : 'invalid-start-answer'),
      })) };
    } },
    artifactStore: input.store, policyCandidate: input.policyCandidate,
    context: { sessionId: input.sessionId, repoDir: draft.manifest.repo.localPath },
    sourceRefs: [...new Set(sourceRefs)], candidateChecklist: draft, runnerScanRef: draft.runnerScanRef,
    impact, execution: input.execution,
  });
  if (!result.ok) return result.reason === 'custom'
    ? { ok: false, reason: 'custom', userFeedback: result.userFeedback }
    : { ok: false, reason: result.reason === 'pending' ? 'timeout' : result.reason };
  const checklist: PlanningChecklist = { ...draft, executionContract: { version: 2, policy: result.policy, approvalRef: result.approvalRef } };
  delete checklist.status;
  const artifact = { version: 1, kind: 'planning-start-approval', sessionId: input.sessionId,
    ...(input.workspaceDir && preparation.length ? { workspaceDir: input.workspaceDir, worktreeMoves } : {}),
    checklistRef: input.checklistRef, draftDigest: canonicalDigest(draft), checklist, receipt: result.receipt };
  try {
    const startRef = await input.store.putJson(artifact);
    const readback = await input.store.readJson(startRef);
    if (startRef.sha256 !== canonicalDigest(artifact) || canonicalDigest(readback) !== startRef.sha256) return { ok: false, reason: 'store-failed' };
    if (input.execution?.signal?.aborted) return { ok: false, reason: 'cancelled' };
    return { ok: true, checklist, startRef, receipt: result.receipt };
  } catch { return { ok: false, reason: 'store-failed' }; }
}

/** Reconstruct trusted in-memory start evidence only after immutable approval readback. */
interface PlanningStartInput {
  store: ContractArtifactStore; startRef: ArtifactRef; checklist: PlanningChecklist;
  checklistRef: string; sessionId: string;
}

export async function verifyPlanningStart(input: PlanningStartInput): Promise<PlanningStartProof | null> {
  const result = await inspectPlanningStart(input);
  return 'failure' in result ? null : result;
}

/** Only successful checks issue a proof. Failure labels never contain storage errors or approval data. */
export async function inspectPlanningStart(input: PlanningStartInput): Promise<PlanningStartProof | { failure: string }> {
  let raw: Record<string, unknown>;
  try {
    raw = await input.store.readJson(input.startRef) as Record<string, unknown>;
  } catch { return { failure: 'artifact-unavailable' }; }
  try {
    const { startApprovalRef: _ref, ...checkpoint } = input.checklist;
    // Page parsing materializes null for an omitted top-level branch. Preserve every other byte of the approval input.
    if (checkpoint.targetBranch === null) delete checkpoint.targetBranch;
    if (!raw || input.startRef.sha256 !== canonicalDigest(raw) || raw.version !== 1 || raw.kind !== 'planning-start-approval') {
      return { failure: 'artifact-invalid' };
    }
    if (raw.sessionId !== input.sessionId) return { failure: 'session-mismatch' };
    if (raw.checklistRef !== input.checklistRef) return { failure: 'ref-mismatch' };
    if (raw.draftDigest !== canonicalDigest(planningDraftSnapshot(input.checklist))
      || canonicalDigest(raw.checklist) !== canonicalDigest(checkpoint) || !input.checklist.executionContract) return { failure: 'checkpoint-mismatch' };
    const contract = input.checklist.executionContract;
    if (contract.policy.body.additionalRepos?.length || originTrackingRef(contract.policy.body.repo.baseBranch)
      || approvedWorktreePath(contract.policy.body.repo)) {
      const drift = liveRepositoryDrift(contract.policy.body);
      if (drift) return { failure: drift };
    }
    const scanRef = input.checklist.runnerScanRef;
    const scanContext = { repoDir: input.checklist.manifest.repo.localPath,
      targetBranch: contract.policy.body.repo.targetBranch, baselineSha: contract.policy.body.repo.baselineSha };
    const sources = collectPlanningSourceRefs(input.checklist);
    if (scanRef) {
      const scan = await readRunnerScanArtifact(input.store, scanRef, scanContext);
      if (!scan.ok) return { failure: 'scan-invalid' };
      sources.push(`runnerScan:${scan.ref.sha256}`, ...scan.record.sourceRefs);
    }
    const verified = await verifyPlanningPolicyApproval(input.store, contract,
      { sessionId: input.sessionId, repoDir: input.checklist.manifest.repo.localPath },
      new Set(sources), scanRef ? { ref: scanRef, context: scanContext } : undefined, 0, planningDraftSnapshot(input.checklist));
    if (!verified.ok || canonicalDigest(raw.receipt) !== canonicalDigest(verified.receipt)) return { failure: 'policy-invalid' };
    const identity = canonicalChecklistSnapshot(input.checklist);
    if (raw.worktreeMoves !== undefined && (typeof raw.workspaceDir !== 'string'
      || !raw.worktreeMoves || typeof raw.worktreeMoves !== 'object' || Array.isArray(raw.worktreeMoves)
      || Object.values(raw.worktreeMoves).some(path => typeof path !== 'string'))) return { failure: 'moves-invalid' };
    const proof: PlanningStartProof = Object.freeze({ sessionId: input.sessionId, repoDir: input.checklist.manifest.repo.localPath,
      ...(raw.worktreeMoves ? { workspaceDir: raw.workspaceDir as string,
        worktreeMoves: Object.freeze({ ...raw.worktreeMoves as Record<string, string> }) } : {}),
      checklistRef: input.checklistRef,
      checklistDigest: canonicalDigest({ ...identity, targetBranch: input.checklist.targetBranch?.trim() || null }),
      policyDigest: verified.policy.ref.digest, approvalDigest: canonicalDigest(verified.receipt),
      artifactIdentity: canonicalDigest({ approvalRef: contract.approvalRef, policyRef: verified.policy.ref }), answeredAt: verified.receipt.answeredAt });
    issuedProofs.add(proof);
    return proof;
  } catch { return { failure: 'verification-failed' }; }
}
