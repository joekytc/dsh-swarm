import { canonicalDigest, type ArtifactRef, type ContractArtifactStore, type PolicyBody, type PlanningPolicyReceipt } from '../domain/execution-contract.js';
import { canonicalChecklistSnapshot, collectPlanningSourceRefs, validatePolicyCandidateForChecklist, type PlanningChecklist } from '../domain/planning-checklist.js';
import type { V2AcceptanceRequestBinding } from '../domain/execution-contract-version.js';
import { requestPlanningPolicyApproval, verifyPlanningPolicyApproval, type UserQuestionsLike } from './tdd-plan-confirmation.js';
import { readRunnerScanArtifact } from './tdd-plan-preflight.js';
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
}
const issuedProofs = new WeakSet<object>();

/** A model-supplied object cannot authorize a second approval scope. */
export function matchesPlanningStart(proof: PlanningStartProof | undefined, binding: V2AcceptanceRequestBinding): boolean {
  return !!proof && issuedProofs.has(proof) && proof.sessionId === binding.sessionId
    && proof.repoDir === binding.repoDir && binding.workspaceDir === proof.repoDir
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

export async function requestPlanningStart(input: {
  checklist: PlanningChecklist; checklistRef: string; sessionId: string;
  policyCandidate: PolicyBody; impact: unknown;
  store: ContractArtifactStore; userQuestions?: UserQuestionsLike;
  execution?: { agent?: unknown; signal?: AbortSignal };
}): Promise<{ ok: true; checklist: PlanningChecklist; startRef: ArtifactRef; receipt: PlanningPolicyReceipt } | { ok: false; reason: string; userFeedback?: string }> {
  const draft = planningDraftSnapshot(input.checklist);
  const errors = validatePolicyCandidateForChecklist(input.policyCandidate, draft, draft.manifest.repo.localPath);
  if (errors.length) return { ok: false, reason: errors.join('; ') };
  try {
    const liveBranch = execFileSync('git', ['-C', draft.manifest.repo.localPath, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { encoding: 'utf8', timeout: 5000 }).trim();
    if (!liveBranch || liveBranch !== input.policyCandidate.repo.targetBranch) return { ok: false, reason: 'planning-branch-changed' };
  } catch { return { ok: false, reason: 'planning-branch-changed' }; }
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
  // The real question service is called once. The full existing policy card is retained,
  // while its save-only semantics are replaced with the exact requested start scope.
  const result = await requestPlanningPolicyApproval({
    userQuestions: { async ask(request) {
      const response = await input.userQuestions!.ask({ ...request, questions: request.questions.map(question => {
        const detail = question.detail ?? '';
        const footer = detail.lastIndexOf('批准后会发生什么');
        return { ...question, header: '确认清单并开工',
          question: '是否确认以下完整需求清单和执行边界，并启动该清单对应的工作流？取消后草稿仍保留。',
          detail: `${footer < 0 ? detail : detail.slice(0, footer)}\n清单位置：${input.checklistRef}\n本次确认同时批准所展示的清单、执行策略与建链启动。系统核对内容未变化后才创建任务；后续角色按既定流程执行。`,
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
export async function verifyPlanningStart(input: {
  store: ContractArtifactStore; startRef: ArtifactRef; checklist: PlanningChecklist;
  checklistRef: string; sessionId: string;
}): Promise<PlanningStartProof | null> {
  try {
    const raw = await input.store.readJson(input.startRef) as Record<string, unknown>;
    if (input.startRef.sha256 !== canonicalDigest(raw) || raw.version !== 1 || raw.kind !== 'planning-start-approval'
      || raw.sessionId !== input.sessionId || raw.checklistRef !== input.checklistRef
      || raw.draftDigest !== canonicalDigest(planningDraftSnapshot(input.checklist))
      || canonicalDigest(raw.checklist) !== canonicalDigest((({ startApprovalRef: _ref, ...checklist }) => checklist)(input.checklist)) || !input.checklist.executionContract) return null;
    const contract = input.checklist.executionContract;
    const scanRef = input.checklist.runnerScanRef;
    const scanContext = { repoDir: input.checklist.manifest.repo.localPath,
      targetBranch: contract.policy.body.repo.targetBranch, baselineSha: contract.policy.body.repo.baselineSha };
    const sources = collectPlanningSourceRefs(input.checklist);
    if (scanRef) {
      const scan = await readRunnerScanArtifact(input.store, scanRef, scanContext);
      if (!scan.ok) return null;
      sources.push(`runnerScan:${scan.ref.sha256}`, ...scan.record.sourceRefs);
    }
    const verified = await verifyPlanningPolicyApproval(input.store, contract,
      { sessionId: input.sessionId, repoDir: input.checklist.manifest.repo.localPath },
      new Set(sources), scanRef ? { ref: scanRef, context: scanContext } : undefined, 0, planningDraftSnapshot(input.checklist));
    if (!verified.ok || canonicalDigest(raw.receipt) !== canonicalDigest(verified.receipt)) return null;
    const identity = canonicalChecklistSnapshot(input.checklist);
    const proof: PlanningStartProof = Object.freeze({ sessionId: input.sessionId, repoDir: input.checklist.manifest.repo.localPath,
      checklistRef: input.checklistRef,
      checklistDigest: canonicalDigest({ ...identity, targetBranch: input.checklist.targetBranch?.trim() || null }),
      policyDigest: verified.policy.ref.digest, approvalDigest: canonicalDigest(verified.receipt),
      artifactIdentity: canonicalDigest({ approvalRef: contract.approvalRef, policyRef: verified.policy.ref }), answeredAt: verified.receipt.answeredAt });
    issuedProofs.add(proof);
    return proof;
  } catch { return null; }
}
