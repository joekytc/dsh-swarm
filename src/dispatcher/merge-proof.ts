// src/dispatcher/merge-proof.ts
// 收尾证明：把一次链的交付绑定（W3 发布、DT 评审、交付提交、远端身份）固定成可复算的摘要，
// 并在重启恢复时重新读取评审产物与发布页面，确认事实未变。
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { canonicalDigest, type ArtifactRef, type ContractReviewRecord } from '../domain/execution-contract.js';
import { resolveContract } from '../domain/contract-policy.js';
import { publicationBodyDigests } from '../domain/publication-body.js';
import { validateContractReviewResult } from '../domain/review-result-validation.js';
import { selectFinalDParent } from '../domain/w3-parent-selection.js';
import { sha256Utf8 } from '../domain/tdd-plan-fingerprint.js';
import { realGitRun, safeRun } from './merge-git.js';
import { resolveMergeInput } from './merge-gate.js';
import type { BoardState } from '../domain/types.js';

export interface CloseoutAuditProof {
  chainId: string;
  taskId: string;
  publicationTaskId: string;
  evidenceDigest: string;
  binding: {
    repoDir: string; targetBranch: string; featureBranch: string; worktreeDir: string; deliveryCommit: string; originDigest: string;
  };
}

export function closeoutAuditProof(state: BoardState, chainId: string): CloseoutAuditProof | null {
  const publications = [...state.tasks.values()].filter(task => task.chainId === chainId && task.status === 'done'
    && task.assignee === 'w' && task.mode === 'kb' && state.contracts?.publications.get(task.id)?.phase === 'w3');
  if (publications.length !== 1) return null;
  const w3 = publications[0]!;
  const selected = selectFinalDParent(state, chainId, w3.parents);
  if (!selected.ok) return null;
  const task = selected.finalD;
  const input = resolveMergeInput(task, state);
  const anchor = state.runtime.deliveryAnchors.get(task.id);
  const active = state.contracts?.active.get(chainId);
  const publication = state.contracts?.publications.get(w3.id);
  if (!input?.deliveryCommit || !input.worktreeDir || !anchor || !active || !publication
    || anchor.repoDir !== input.repoDir || anchor.worktreeDir !== input.worktreeDir || anchor.branch !== input.featureBranch) return null;
  const reviews = [...(state.contracts?.reviews.values() ?? [])].filter(review =>
    review.reasonKind === 'accepted' && review.target.kind === 'delivery' && review.target.taskId === task.id);
  if (reviews.length !== 1) return null;
  try {
    const origin = safeRun(realGitRun, ['remote', 'get-url', 'origin'], input.repoDir);
    if (!origin || safeRun(realGitRun, ['remote', 'get-url', '--push', 'origin'], input.repoDir) !== origin) return null;
    const binding = {
      repoDir: input.repoDir, targetBranch: input.targetBranch, featureBranch: input.featureBranch,
      worktreeDir: input.worktreeDir, deliveryCommit: input.deliveryCommit, originDigest: sha256Utf8(origin),
    };
    return {
      chainId, taskId: task.id, publicationTaskId: w3.id, binding,
      evidenceDigest: canonicalDigest({ chainId, taskId: task.id, publicationTaskId: w3.id, binding,
        active, review: reviews[0], publication, handoff: state.handoffs.get(task.id) }),
    };
  } catch { return null; }
}

export async function verifyCloseoutAuditRecovery(
  state: BoardState, taskId: string,
  readPage: (pagePath: string) => Promise<{ path: string; rawMd: string }>,
  readReview: (ref: ArtifactRef) => Promise<unknown>,
): Promise<boolean> {
  const task = state.tasks.get(taskId);
  if (!task) return false;
  const proof = closeoutAuditProof(state, task.chainId);
  const separateWorktree = proof
    ? proof.binding.worktreeDir !== proof.binding.repoDir
      && resolve(proof.binding.worktreeDir) !== resolve(proof.binding.repoDir)
    : false;
  if (!proof || proof.publicationTaskId !== taskId) return false;
  if (separateWorktree && existsSync(proof.binding.worktreeDir)) return false;
  const contract = state.contracts ? resolveContract(state.contracts, task.chainId) : null;
  if (!contract?.ok) return false;
  const localOnly = !separateWorktree && !contract.value.policy.body.featurePushRequired;
  const binding = JSON.stringify(proof.binding);
  const audit = [...state.events].reverse().find(event => event.chainId === task.chainId && event.taskId === proof.taskId
    && event.author === 'system' && event.kind === 'chain/closeout-stage' && event.payload['stage'] === 'audit-verified'
    && event.payload['evidenceDigest'] === proof.evidenceDigest && JSON.stringify(event.payload['binding']) === binding);
  if (!audit || !state.events.some(event => event.seq > audit.seq && event.chainId === task.chainId
    && event.taskId === proof.taskId && event.author === 'system' && event.kind === 'chain/closeout-stage'
    && event.payload['stage'] === (localOnly ? 'workspace-synced' : 'remote-verified')
    && JSON.stringify(event.payload['binding']) === binding)) return false;
  try {
    const reviews = [...(state.contracts?.reviews.values() ?? [])].filter(review =>
      review.reasonKind === 'accepted' && review.target.kind === 'delivery' && review.target.taskId === proof.taskId);
    if (reviews.length !== 1 || !await verifyCloseoutReviewArtifact(reviews[0]!, readReview)) return false;
    const publication = state.contracts?.publications.get(taskId);
    if (!publication) return false;
    const page = await readPage(publication.pagePath);
    if (page.path !== publication.pagePath) return false;
    if (!publicationBodyDigests(page.rawMd).includes(publication.contentDigest)) return false;
    const origin = safeRun(realGitRun, ['remote', 'get-url', 'origin'], proof.binding.repoDir);
    if (sha256Utf8(origin) !== proof.binding.originDigest) return false;
    if (localOnly) {
      safeRun(realGitRun, ['merge-base', '--is-ancestor', proof.binding.deliveryCommit,
        `refs/heads/${proof.binding.targetBranch}`], proof.binding.repoDir);
      return true;
    }
    const remote = safeRun(realGitRun, ['ls-remote', '--heads', origin, `refs/heads/${proof.binding.targetBranch}`], proof.binding.repoDir);
    const [remoteSha, remoteRef] = remote.split(/\s+/);
    if (!remoteSha || !/^[a-f0-9]{40}([a-f0-9]{24})?$/i.test(remoteSha)
      || remoteRef !== `refs/heads/${proof.binding.targetBranch}`) return false;
    safeRun(realGitRun, ['merge-base', '--is-ancestor', proof.binding.deliveryCommit, remoteSha], proof.binding.repoDir);
    return true;
  } catch { return false; }
}

export async function verifyCloseoutReviewArtifact(
  review: ContractReviewRecord, readReview: (ref: ArtifactRef) => Promise<unknown>,
): Promise<boolean> {
  if (review.reasonKind !== 'accepted' || review.target.kind !== 'delivery' || !review.result?.complete) return false;
  try {
    const artifact = await readReview(review.result);
    if (canonicalDigest(artifact) !== review.result.sha256) return false;
    const result = validateContractReviewResult(artifact, review.target);
    return result.ok && (result.value.acceptance === 'accepted' || result.value.acceptance === 'accepted-with-approved-gaps');
  } catch { return false; }
}
