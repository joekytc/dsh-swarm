import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { pendingPlanPublication } from '../domain/kanban-recovery.js';
import { contractW3PublicationBlockers } from '../domain/review-target.js';
import { validateContractReviewResult } from '../domain/review-result-validation.js';
import { verifyReferencedRecheckOutputs } from '../domain/review-completion.js';
import { verifiedNoCodeChangeEvidence, sourceLikeChangedFiles } from '../domain/delivery-evidence.js';
import { currentReviewDeliveryCommit, selectCurrentReviewEvidence } from '../domain/current-review-evidence.js';
import { resolveContract, scopeNotice } from '../domain/contract-policy.js';
import { selectFinalDParent } from '../domain/w3-parent-selection.js';
import {
  canonicalDigest,
  type ArtifactRef,
  type ContractArtifactStore,
  type ContractReviewRecord,
  type PublicationRecord,
  type PendingPublicationRecord,
  type Ref,
  type RunRecord,
} from '../domain/execution-contract.js';
import { deliveryAnchorForRepo } from '../domain/runtime-execution.js';
import { chainRepoSlug } from '../domain/memory.js';
import {
  publicationKbUrl,
  validateGitDelivery,
  versionedPublicationPagePath,
  type GitDelivery,
} from '../domain/delivery-contract.js';
import { isLocalKbPagePath } from '../wiki/page-path.js';
import { LocalKbPageNotFoundError } from '../wiki/local-kb-client.js';
import { WikiError } from '../wiki/wiki-vault-client.js';
import { resolveChecklistLinkPath, stripLinkedBlock, withChecklistBackLink } from '../wiki/kb-linkage.js';
import { sha256Utf8 } from '../domain/tdd-plan-fingerprint.js';
import { publicationBodyDigests } from '../domain/publication-body.js';
import { isSafeBranchName } from '../domain/branch-name.js';
import { redactGitError, samePath } from '../dispatcher/merge-git.js';
import { isPathInside, resolveApprovedBranchSemantics, resolveTargetRepoDir } from '../dispatcher/target-repo.js';
import { checkRegisteredWorktree } from './worktree-binding.js';
import type { BoardState, Task } from '../domain/types.js';
import type { KanbanService } from '../domain/kanban-service.js';

export type PublicationPhase = 'w2' | 'w3';

/**
 * 远端 KB writer 回读时可能在正文末尾补一个换行。比较写目标与回读正文时，
 * 只容忍最多一个末尾 \n 差异；不 trim 空格/其它字符，避免掩盖真实内容改动。
 */
function samePublicationBody(written: string, readback: string): boolean {
  if (written === readback) return true;
  return written + '\n' === readback || written === readback + '\n';
}

/** 查找某次请求已落库的 written 检查点。 */
function writtenPublicationOf(state: BoardState, taskId: string, requestId: string): PendingPublicationRecord | null {
  const event = [...state.events].reverse().find(candidate =>
    candidate.taskId === taskId
    && candidate.kind === 'contract/publication-checkpoint'
    && isRecord(candidate.payload)
    && isRecord(candidate.payload['publication'])
    && candidate.payload['publication']['requestId'] === requestId
    && candidate.payload['publication']['step'] === 'written');
  if (!event || !isRecord(event.payload) || !isRecord(event.payload['publication'])) return null;
  const publication = event.payload['publication'] as unknown as PendingPublicationRecord;
  const result = publication.result;
  if (result?.complete !== true || result.path !== publication.pagePath || result.sha256 !== publication.contentDigest) return null;
  return publication;
}

export interface PublicationWriter {
  readonly requireExactRequest?: boolean;
  readonly baseUrl?: string;
  write(pagePath: string, content: string): Promise<{ path: string }>;
  read(pagePath: string): Promise<{ path: string; rawMd: string }>;
}

export interface TrustedGitEvidence {
  delivery: GitDelivery;
  resolvedCommit: string;
  headSha: string;
  branchMatchesHead: boolean;
  commitInHead: boolean;
  targetRepo: string;
  targetBranch: string | null;
  featureBranch: string;
  targetRepoBound: boolean;
  featureBranchVerified: boolean;
  headExact: boolean;
  changeSetExact: boolean;
  remoteFeatureRef: string | null;
  remoteCommit: string | null;
  remoteFeatureExact: boolean | null;
  chainBound: boolean;
  remoteContainsCommit: boolean | null;
}

export type GitEvidenceReader = (input: {
  state: BoardState;
  chainId: string;
  finalD: Task;
  metadata: Readonly<Record<string, unknown>>;
  requiredPush: boolean;
}) => Promise<TrustedGitEvidence>;

export interface TrustedPublicationContext {
  task: Task;
  phase: PublicationPhase;
  sourceRefs: readonly Ref[];
  pagePath: string;
  contentDigest: string;
}

export interface PublicationResult {
  pagePath: string;
  kbUrl: string;
  publication: PublicationRecord;
  replayed: boolean;
}

export interface ContractPublicationDependencies {
  kanban: Pick<KanbanService, 'snapshot' | 'appendContractEvent'>;
  artifacts: ContractArtifactStore | null;
  mode: 'remote' | 'local';
  pagePrefix?: string;
  readGitEvidence?: GitEvidenceReader;
  verifyRunInputs?: (run: RunRecord) => Promise<boolean>;
}

function fail(message: string): Error {
  return new Error('contract-v2 publication blocked: ' + message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sameRef(left: Ref, right: Ref): boolean {
  return left.id === right.id
    && left.revision === right.revision
    && left.digest === right.digest;
}

function sameRefs(left: readonly Ref[], right: readonly Ref[]): boolean {
  return left.length === right.length
    && left.every((value, index) => sameRef(value, right[index]!));
}

function requireRunningW(k: Task, state: BoardState): void {
  if (k.chainId !== state.chains.get(k.chainId)?.id) throw fail('task belongs to a different chain');
  if (state.chains.get(k.chainId)?.executionContractVersion !== 2) {
    throw fail('trusted publication requires execution-contract-v2');
  }
  if (k.assignee !== 'w' || k.mode !== 'kb') throw fail('trusted publication requires a W/kb task');
  if (k.status !== 'running') throw fail('publication requires a running task bound to W. Check the current task status before retrying.');
}

function publicationPhase(state: BoardState, task: Task): PublicationPhase {
  const parents = task.parents.map(parentId => state.tasks.get(parentId));
  if (parents.some((parent): parent is undefined => !parent)) {
    throw fail('publication parent task is unavailable');
  }
  const planParents = parents.filter(parent => parent?.assignee === 'p' && parent.mode === 'openspec');
  const deliveryParents = parents.filter(parent => parent?.assignee === 'd' && parent.mode === 'execute');
  if (planParents.length === 1 && deliveryParents.length === 0 && parents.length === 1) {
    const plan = planParents[0]!;
    if (plan.chainId !== task.chainId || (plan.status !== 'done' && plan.status !== 'archived')
      || !state.handoffs.has(plan.id)) {
      throw fail('exactly one terminal P plan parent is required');
    }
    return 'w2';
  }
  const dtParents = parents.filter(parent => parent?.assignee === 'dt' && parent.mode === 'review-impl');
  if (deliveryParents.length === 1 && dtParents.length > 1) {
    throw fail('multiple direct DT parents are ambiguous');
  }
  if (deliveryParents.length === 1
    && (parents.length === 1 || (parents.length === 2 && dtParents.length === 1))) {
    const finalD = deliveryParents[0]!;
    const directDt = dtParents[0];
    if (finalD.chainId !== task.chainId
      || (finalD.status !== 'done' && finalD.status !== 'archived')
      || !state.handoffs.has(finalD.id)) {
      throw fail('W3 requires exactly one completed final D parent');
    }
    if (directDt && (directDt.chainId !== task.chainId
      || (directDt.status !== 'done' && directDt.status !== 'archived')
      || !state.handoffs.has(directDt.id))) {
      throw fail('W3 direct DT parent is not a completed same-chain review');
    }
    return 'w3';
  }
  if (deliveryParents.length === 1) {
    throw fail('W3 parent set contains an unexpected or ambiguous task');
  }
  throw fail('task parents do not identify exactly one W2 plan or W3 delivery phase');
}

function requireW2PlanProducer(state: BoardState, task: Task): void {
  const planTask = task.parents
    .map(parentId => state.tasks.get(parentId))
    .find(parent => parent?.assignee === 'p' && parent.mode === 'openspec');
  const active = state.contracts?.active.get(task.chainId);
  if (!planTask || !active?.planRef || !state.contracts) {
    throw fail('exactly one terminal P plan parent is required');
  }
  const key = `${active.planRef.id}:${active.planRef.revision}`;
  const proposal = state.contracts.planProposals.get(key);
  if (!proposal || proposal.chainId !== task.chainId
    || proposal.producerTaskId !== planTask.id) {
    throw fail('active plan producer does not match the terminal P parent');
  }
}

function remotePagePath(
  pagePrefix: string,
  state: BoardState,
  task: Task,
  contentDigest: string,
): string {
  const workspaceDir = state.chains.get(task.chainId)?.workspaceDir;
  if (!workspaceDir) throw fail('chain workspaceDir is unavailable');
  return versionedPublicationPagePath(
    pagePrefix,
    chainRepoSlug(state, task.chainId, workspaceDir),
    task.chainId,
    task.id,
    contentDigest,
  );
}

function localPagePath(task: Task, contentDigest: string): string {
  const pagePath = `wiki/sources/${task.chainId}/${task.id}_${contentDigest}.md`;
  if (!isLocalKbPagePath(pagePath)) throw fail('derived local page path is outside wiki/**');
  return pagePath;
}

function recordForW3(state: BoardState, task: Task): {
  record: ContractReviewRecord;
  eventSeq: number;
} {
  const contracts = state.contracts;
  const active = contracts?.active.get(task.chainId);
  const finalD = task.parents
    .map(parentId => state.tasks.get(parentId))
    .find(parent => parent?.assignee === 'd' && parent.mode === 'execute');
  if (!contracts || !active?.policyRef || !active.planRef || !finalD) {
    throw fail('active contract or final D binding is unavailable');
  }
  const codeDigest = currentReviewDeliveryCommit(
    state,
    task.chainId,
    finalD.id,
    active.policyRef,
    active.planRef,
  );
  if (!codeDigest) throw fail('current final D delivery commit is required');
  const matching = [...contracts.reviews.values()].filter(record =>
    record.reasonKind === 'accepted'
    && record.target.kind === 'delivery'
    && record.target.taskId === finalD.id
    && sameRef(record.target.policyRef, active.policyRef)
    && sameRef(record.target.planRef, active.planRef!)
    && record.target.codeDigest === codeDigest);
  if (matching.length !== 1) {
    throw fail('exactly one accepted contract delivery review is required');
  }
  const record = matching[0]!;
  const reviewTaskId = record.reviewTaskId;
  if (!record.result || record.result.complete !== true) {
    throw fail('accepted contract review record is missing');
  }
  const stored = record.result;
  const event = [...state.events].reverse().find(candidate =>
    candidate.chainId === task.chainId
    && candidate.kind === 'contract/review-recorded'
    && candidate.taskId === reviewTaskId
    && candidate.payload
    && typeof candidate.payload === 'object'
    && !Array.isArray(candidate.payload)
    && (candidate.payload as Record<string, unknown>)['review']
    && typeof (candidate.payload as Record<string, unknown>)['review'] === 'object'
    && (candidate.payload as { review?: { reviewTaskId?: unknown } }).review?.reviewTaskId === reviewTaskId);
  if (!event) throw fail('accepted contract review event is missing');
  const eventRecord = (event.payload as { review?: ContractReviewRecord }).review;
  if (!eventRecord || canonicalDigest(eventRecord) !== canonicalDigest(record)) {
    throw fail('accepted contract review event does not match its persisted record');
  }
  return { record, eventSeq: event.seq };
}

async function resolveW3Sources(
  state: BoardState,
  task: Task,
  artifacts: ContractArtifactStore | null,
  requiredPush: boolean,
  readGitEvidence: GitEvidenceReader,
  verifyRunInputs?: (run: RunRecord) => Promise<boolean>,
): Promise<Ref[]> {
  if (!artifacts) throw fail('safe ReviewResult artifact reader is unavailable');
  const dParents = task.parents
    .map(parentId => state.tasks.get(parentId))
    .filter((parent): parent is Task => parent?.assignee === 'd' && parent.mode === 'execute');
  if (dParents.length !== 1) throw fail('exactly one final D parent is required');
  const finalD = dParents[0]!;
  const active = state.contracts?.active.get(task.chainId);
  const commit = active?.planRef && currentReviewDeliveryCommit(state, task.chainId, finalD.id, active.policyRef, active.planRef);
  if (!commit || !active?.planRef) throw fail('current final D delivery commit is required');
  const plan = state.contracts?.plans.get(`${active.planRef.id}:${active.planRef.revision}`);
  const docsOnly = !!plan?.body.items.length && plan.body.items.every(item => item.method === 'docs-only');
  const selected = selectCurrentReviewEvidence(state, task.chainId, finalD.id, active.policyRef, active.planRef);
  if (!docsOnly && (!verifyRunInputs || !selected?.runs.length)) throw fail('run input verification is unavailable');
  const selectedRuns = selected?.runs ?? [];
  const verified = await Promise.all(selectedRuns.map(async run => {
    try { return await verifyRunInputs!(run); } catch { return false; }
  }));
  const invalidIndex = verified.findIndex(valid => !valid);
  if (invalidIndex >= 0) throw fail('run input verification failed for ' + selectedRuns[invalidIndex]!.id);
  const dtParents = task.parents
    .map(parentId => state.tasks.get(parentId))
    .filter((parent): parent is Task => parent?.assignee === 'dt' && parent.mode === 'review-impl');
  if (dtParents.length > 1) throw fail('multiple direct DT parents are ambiguous');
  // The accepted ReviewResult artifact readability is enforced by the readback
  // below: this function cannot succeed unless that readback matches the
  // accepted record digest. Only the structural conditions are decided here.
  const blockers = contractW3PublicationBlockers(state, task.id, 'enforced-by-caller');
  if (blockers.length > 0) throw fail(blockers.join('; '));
  const accepted = recordForW3(state, task);
  const dt = state.tasks.get(accepted.record.reviewTaskId);
  if (!dt || dt.chainId !== task.chainId || dt.assignee !== 'dt'
    || dt.mode !== 'review-impl' || dt.status !== 'done'
    || (dtParents.length === 1 && dtParents[0]!.id !== dt.id)) {
    throw fail('W3 DT parent does not match the accepted DT review');
  }
  const artifact = await artifacts.readJson(accepted.record.result);
  if (canonicalDigest(artifact) !== accepted.record.result.sha256) {
    throw fail('safe ReviewResult readback does not match the accepted artifact');
  }
  const reviewTarget = accepted.record.target;
  if (reviewTarget.kind !== 'delivery') {
    throw fail('W3 publication requires a delivery review target');
  }
  const validatedReview = validateContractReviewResult(artifact, reviewTarget);
  if (!validatedReview.ok) throw fail('accepted contract review artifact is invalid');
  if (!await verifyReferencedRecheckOutputs(state, dt.id, validatedReview.value.evidenceRefs, artifacts)) {
    throw fail('referenced DT recheck output is unavailable or changed');
  }

  const handoff = state.handoffs.get(finalD.id);
  const completed = [...state.events].reverse().find(event =>
    event.chainId === task.chainId && event.taskId === finalD.id && event.kind === 'task/completed');
  if (!handoff || !completed) throw fail('final D delivery completion evidence is unavailable');

  const git = await readGitEvidence({
    state,
    chainId: task.chainId,
    finalD,
    metadata: (handoff.metadata ?? {}) as Readonly<Record<string, unknown>>,
    requiredPush,
  });
  const validatedGit = validateGitDelivery(git.delivery, requiredPush);
  if (!validatedGit.ok) throw fail('authoritative Git delivery is invalid: ' + validatedGit.paths.join(', '));
  if (!git.resolvedCommit || !git.headSha || !git.branchMatchesHead || !git.commitInHead) {
    throw fail('recorded Git delivery is not verified in the D worktree and feature branch');
  }
  if (!git.chainBound || !git.targetRepoBound || !git.featureBranchVerified
    || !git.headExact || !git.changeSetExact) {
    throw fail('recorded Git delivery is not bound to the trusted chain, repository, feature, accepted HEAD, and change set');
  }
  if (requiredPush && git.remoteFeatureExact !== true) {
    throw fail('required feature push is not visible at the configured remote feature ref');
  }

  return [
    {
      id: `delivery:${finalD.id}`,
      revision: completed.seq,
      digest: canonicalDigest(handoff),
    },
    {
      id: `review:${accepted.record.reviewTaskId}`,
      revision: accepted.eventSeq,
      digest: accepted.record.result.sha256,
    },
    {
      id: `git-delivery:${finalD.id}`,
      revision: completed.seq,
      digest: canonicalDigest(git),
    },
  ];
}

export async function resolveTrustedPublicationContext(input: {
  state: BoardState;
  taskId: string;
  content: string;
  mode: 'remote' | 'local';
  pagePrefix?: string;
  artifacts: ContractArtifactStore | null;
  readGitEvidence?: GitEvidenceReader;
  verifyRunInputs?: (run: RunRecord) => Promise<boolean>;
}): Promise<TrustedPublicationContext> {
  const { state, taskId, content, mode, artifacts } = input;
  if (typeof taskId !== 'string' || !taskId.trim()) throw fail('trusted bound taskId is required');
  const task = state.tasks.get(taskId);
  if (!task) throw fail('trusted bound task is unavailable');
  requireRunningW(task, state);
  const phase = publicationPhase(state, task);
  const contentDigest = sha256Utf8(content);
  const pagePrefix = input.pagePrefix ?? 'projects/';
  const pagePath = mode === 'local'
    ? localPagePath(task, contentDigest)
    : remotePagePath(pagePrefix, state, task, contentDigest);

  if (phase === 'w2') {
    const contracts = state.contracts;
    if (!contracts) throw fail('contract index is unavailable');
    const resolved = resolveContract(contracts, task.chainId);
    if (!resolved.ok || !resolved.value.plan) {
      throw fail('active adopted plan is unavailable');
    }
    requireW2PlanProducer(state, task);
    return {
      task,
      phase,
      sourceRefs: [resolved.value.plan.ref],
      pagePath,
      contentDigest,
    };
  }

  const contracts = state.contracts;
  const active = contracts?.active.get(task.chainId);
  const resolved = contracts ? resolveContract(contracts, task.chainId) : null;
  if (!resolved?.ok || !resolved.value.plan) throw fail('active adopted plan is unavailable');
  const requiredPush = resolved.value.policy.body.featurePushRequired;
  return {
    task,
    phase,
    sourceRefs: await resolveW3Sources(
      state,
      task,
      artifacts,
      requiredPush,
      input.readGitEvidence ?? readAuthoritativeGitDelivery,
      input.verifyRunInputs,
    ),
    pagePath,
    contentDigest,
  };
}

/**
 * 已完成的 W3 发布需要独立复核：发布记录绑定正式 D/DT 评审来源，且发布页面当前可读、内容未变。
 * 审计与自动收尾用它证明发布事实，不再把「无法读取」当成评审缺失。
 */
export async function verifyCompletedW3Publication(input: {
  state: BoardState;
  taskId: string;
  artifacts: ContractArtifactStore | null;
  readPage: (pagePath: string) => Promise<{ path: string; rawMd: string }>;
  readGitEvidence?: GitEvidenceReader;
  verifyRunInputs?: (run: RunRecord) => Promise<boolean>;
}): Promise<boolean> {
  const task = input.state.tasks.get(input.taskId);
  const publication = input.state.contracts?.publications.get(input.taskId);
  if (!task || task.status !== 'done' || task.assignee !== 'w' || task.mode !== 'kb'
    || !publication || publication.taskId !== task.id || publication.phase !== 'w3'
    || !publication.result.complete || publication.result.path !== publication.pagePath
    || publication.result.sha256 !== publication.contentDigest) return false;
  const resolved = input.state.contracts ? resolveContract(input.state.contracts, task.chainId) : null;
  if (!resolved?.ok || !resolved.value.plan) return false;
  try {
    const page = await input.readPage(publication.pagePath);
    if (page.path !== publication.pagePath || typeof page.rawMd !== 'string') return false;
    if (!publicationBodyDigests(page.rawMd).includes(publication.contentDigest)) return false;
    const sources = await resolveW3Sources(input.state, task, input.artifacts,
      resolved.value.policy.body.featurePushRequired, input.readGitEvidence ?? readAuthoritativeGitDelivery, input.verifyRunInputs);
    return canonicalDigest(sources) === canonicalDigest(publication.sourceRefs);
  } catch {
    return false;
  }
}

/** 回执正文的候选形态：去掉尾部换行后的正文、加一个换行、加两个换行。 */
function receiptBodyCandidates(base: string): string[] {
  const trimmed = base.replace(/\n+$/, '');
  return [trimmed, `${trimmed}\n`, `${trimmed}\n\n`];
}

/**
 * 把被互链钩子改写的发布页还原成回执正文。
 * 还原只认摘要证明：候选正文的摘要必须等于回执 contentDigest，否则不动页面。
 */
export async function reconcilePublishedPage(input: {
  state: BoardState;
  taskId: string;
  readPage: (pagePath: string) => Promise<{ path: string; rawMd: string }>;
  writePage: (pagePath: string, content: string) => Promise<unknown>;
}): Promise<'unchanged' | 'restored' | 'unrepairable'> {
  const publication = input.state.contracts?.publications.get(input.taskId);
  if (!publication) return 'unchanged';
  let page: { path: string; rawMd: string };
  try {
    page = await input.readPage(publication.pagePath);
  } catch {
    return 'unrepairable';
  }
  if (page.path !== publication.pagePath) return 'unrepairable';
  if (publicationBodyDigests(page.rawMd).includes(publication.contentDigest)) return 'unchanged';
  const base = stripLinkedBlock(page.rawMd);
  if (base === null) return 'unrepairable';
  const restored = receiptBodyCandidates(base)
    .find(candidate => sha256Utf8(candidate) === publication.contentDigest);
  if (!restored) return 'unrepairable';
  try {
    await input.writePage(publication.pagePath, restored);
  } catch {
    return 'unrepairable';
  }
  return 'restored';
}

/** 收尾前把链上已盖章的发布页对齐回执正文（只按摘要证明，不猜内容）。 */
export async function reconcileChainPublications(input: {
  state: BoardState;
  chainId: string;
  readPage: (pagePath: string) => Promise<{ path: string; rawMd: string }>;
  writePage: (pagePath: string, content: string) => Promise<unknown>;
}): Promise<{ restored: string[]; unrepairable: string[] }> {
  const restored: string[] = [];
  const unrepairable: string[] = [];
  const publications = input.state.contracts?.publications;
  if (!publications) return { restored, unrepairable };
  for (const taskId of publications.keys()) {
    const task = input.state.tasks.get(taskId);
    if (!task || task.chainId !== input.chainId) continue;
    const outcome = await reconcilePublishedPage({ ...input, taskId });
    if (outcome === 'restored') restored.push(taskId);
    if (outcome === 'unrepairable') unrepairable.push(taskId);
  }
  return { restored, unrepairable };
}

function diagnosticArtifact(
  pagePath: string,
  expectedSha256: string,
  detail: string,
  observed: string | null,
): ArtifactRef {
  const sha256 = canonicalDigest({ pagePath, expectedSha256, detail, observed });
  return {
    path: `objects/${sha256}.json`,
    sha256,
    mediaType: 'application/json',
    complete: false,
  };
}

async function probeGit(worktreeDir: string, args: readonly string[]): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
  classification: 'ok' | 'nonzero' | 'timeout' | 'spawn';
}> {
  return await new Promise(resolve => {
    try {
      execFile('git', ['-C', worktreeDir, ...args], {
        encoding: 'utf8',
        timeout: 5_000,
        maxBuffer: 64 * 1024,
        killSignal: 'SIGKILL',
      }, (error, stdout, stderr) => {
        const timedOut = !!error && typeof error === 'object'
          && (('killed' in error && error.killed === true) || ('signal' in error && error.signal === 'SIGKILL'));
        resolve({
          code: error ? (typeof error.code === 'number' ? error.code : null) : 0,
          stdout: redactGitError(stdout),
          stderr: redactGitError(stderr || (error ? error.message : '')),
          classification: !error ? 'ok' : timedOut ? 'timeout' : 'nonzero',
        });
      });
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: redactGitError(error), classification: 'spawn' });
    }
  });
}

function exactRemoteRef(stdout: string, expectedRef: string): string | null {
  const rows = stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (rows.length !== 1) return null;
  const match = rows[0]!.match(/^([0-9a-f]{40,64})\t(.+)$/);
  return match?.[2] === expectedRef ? match[1]! : null;
}

export async function readAuthoritativeGitDelivery(input: {
  state: BoardState;
  chainId: string;
  finalD: Task;
  metadata: Readonly<Record<string, unknown>>;
  requiredPush: boolean;
}): Promise<TrustedGitEvidence> {
  const metadata = input.metadata;
  const commitHash = typeof metadata['commit_hash'] === 'string' ? metadata['commit_hash'].trim() : '';
  const branch = typeof metadata['branch'] === 'string' ? metadata['branch'].trim() : '';
  const worktreeDir = typeof metadata['worktree_dir'] === 'string' ? metadata['worktree_dir'].trim() : '';
  const rawPush = metadata['push'];
  const push = rawPush && typeof rawPush === 'object' && !Array.isArray(rawPush)
    ? rawPush as Record<string, unknown>
    : {};
  const delivery: GitDelivery = {
    commitHash,
    branch,
    worktreeDir,
    push: {
      required: input.requiredPush,
      status: push['status'] === 'succeeded' || push['status'] === 'failed'
        ? push['status']
        : 'not-required',
      evidenceRefs: Array.isArray(push['evidenceRefs'])
        ? push['evidenceRefs'].filter((value): value is string => typeof value === 'string')
        : [],
    },
  };
  const target = resolveTargetRepoDir(input.finalD, input.state);
  if (target.kind !== 'resolved') throw fail('trusted target repository is unavailable: ' + target.reason);
  const semantics = resolveApprovedBranchSemantics(input.state, input.chainId);
  if (!semantics) throw fail('trusted target branch is missing or invalid');
  const requiredPush = input.requiredPush;
  delivery.push.required = requiredPush;
  const valid = validateGitDelivery(delivery, requiredPush);
  if (!valid.ok) throw fail('invalid Git handoff metadata: ' + valid.paths.join(', '));
  if (!/^[0-9a-f]{4,64}$/i.test(commitHash)) throw fail('invalid Git commit hash');

  const chain = input.state.chains.get(input.chainId);
  const activePolicyRef = input.state.contracts?.active.get(input.chainId)?.policyRef;
  const activePolicy = activePolicyRef ? input.state.contracts?.policies.get(`${activePolicyRef.id}:${activePolicyRef.revision}`) : undefined;
  const configuredExecutionMode = activePolicy?.body.repo.executionMode;
  const executionMode = configuredExecutionMode ?? 'checkout';
  const targetBranch = semantics.targetBranch;
  const mergeTarget = semantics.mergeTarget;
  if (!isSafeBranchName(targetBranch) || (mergeTarget !== null && !isSafeBranchName(mergeTarget))) {
    throw fail('trusted branch semantics are invalid');
  }
  if (!isSafeBranchName(branch)) throw fail('declared feature branch is invalid');
  // Older isolated deliveries used their anchor branch independently of the policy.
  const bindingBranch = !semantics.explicit && executionMode === 'in-repo-worktree' ? branch : targetBranch;
  const binding = await checkRegisteredWorktree({
    targetRepoDir: target.repoDir,
    worktreeDir,
    targetBranch: bindingBranch,
    executionMode,
    ...(activePolicy?.body.repo.baseBranch !== undefined ? { baseBranch: activePolicy.body.repo.baseBranch, workspaceDir: chain?.workspaceDir ?? undefined } : {}),
    ...(activePolicy?.body.repo.executionDir ? { executionDir: activePolicy.body.repo.executionDir } : {}),
    ...(activePolicy?.body.repo.worktreeName ? { worktreeName: activePolicy.body.repo.worktreeName } : {}),
  });
  if (binding.kind !== 'registered') throw fail('worktree is not registered to the trusted repository: ' + binding.reason);
  if (binding.branch !== branch) throw fail('registered worktree feature branch does not match the accepted delivery');
  const bindingCanonical = realpathSync(binding.workdir);
  const repoCanonical = realpathSync(target.repoDir);
  // Pre-V2 policies did not persist executionMode and historically used a
  // registered delivery worktree. Keep those immutable handoffs publishable.
  // Explicit checkout mode must stay inside the chain workspace.
  const chainWorkspaceDir = chain?.workspaceDir;
  if (configuredExecutionMode === 'checkout'
    && (!chainWorkspaceDir || !isPathInside(bindingCanonical, chainWorkspaceDir))) {
    throw fail('checkout delivery execution directory must be inside the chain workspace directory');
  }
  if (executionMode === 'in-repo-worktree') {
    const expectedName = activePolicy?.body.repo.worktreeName;
    const rel = relative(repoCanonical, bindingCanonical).split(sep);
    if (!expectedName || rel.length !== 2 || rel[0] !== '.worktree' || rel[1] !== expectedName) {
      throw fail('in-repo-worktree delivery directory must equal the approved .worktree/<name> path');
    }
  }

  const resolved = await probeGit(binding.workdir, ['rev-parse', '--verify', '--quiet', `${commitHash}^{commit}`]);
  const head = await probeGit(binding.workdir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  const currentBranch = await probeGit(binding.workdir, ['branch', '--show-current']);
  if (resolved.classification !== 'ok' || head.classification !== 'ok' || currentBranch.classification !== 'ok') {
    const failed = [resolved, head, currentBranch].find(value => value.classification !== 'ok')!;
    throw fail(`Git probe ${failed.classification}: ${failed.stderr || failed.stdout}`);
  }
  const resolvedCommit = resolved.code === 0 ? resolved.stdout.trim() : '';
  const headSha = head.code === 0 ? head.stdout.trim() : '';
  const headExact = resolvedCommit === headSha;
  if (!headExact) throw fail('recorded Git commit is not the exact accepted HEAD');
  // The accepted commit defines the delivery. Untracked planning artifacts may
  // legitimately be materialized in the bound worktree after that commit, while
  // tracked modifications would change the delivered code and must still fail.
  const status = await probeGit(binding.workdir, ['status', '--porcelain=v1', '--untracked-files=no']);
  if (status.classification !== 'ok' || status.stdout.length > 0) {
    throw fail('delivery worktree contains uncommitted changes or cannot be verified');
  }

  let targetRemoteCommit: string | null = null;
  if (mergeTarget !== null) {
    const targetRef = `refs/heads/${mergeTarget}`;
    const targetRemote = await probeGit(target.repoDir, ['ls-remote', '--heads', 'origin', targetRef]);
    if (targetRemote.classification !== 'ok') {
      throw fail(`Git probe ${targetRemote.classification}: ${targetRemote.stderr || targetRemote.stdout}`);
    }
    targetRemoteCommit = exactRemoteRef(targetRemote.stdout, targetRef);
    if (!targetRemoteCommit) throw fail('configured remote target ref is missing or ambiguous');
  }

  const changedFiles = Array.isArray(metadata['changed_files'])
    ? metadata['changed_files'].filter((value): value is string => typeof value === 'string')
    : [];
  let verifiedNoCode = false;
  if (!changedFiles.length && metadata['no_code_change']) {
    const active = input.state.contracts?.active.get(input.chainId);
    const accepted = input.state.handoffs.get(input.finalD.id);
    const selected = active?.planRef && selectCurrentReviewEvidence(input.state, input.chainId,
      input.finalD.id, active.policyRef, active.planRef);
    verifiedNoCode = !!accepted && !!selected && !!activePolicy && input.finalD.status === 'done'
      && canonicalDigest(accepted.metadata) === canonicalDigest(metadata)
      && verifiedNoCodeChangeEvidence(accepted, {
        headSha, approvedScenarioRefs: activePolicy.body.targets.map(target => target.id),
        verificationRunIds: selected.runs.map(run => run.id),
      }) !== null;
  }
  if ((!changedFiles.length && !verifiedNoCode)
    || (metadata['changed_files'] !== undefined && (!Array.isArray(metadata['changed_files']) || metadata['changed_files'].length !== changedFiles.length))
    || changedFiles.some(path => !path || path.startsWith('/')
    || path.split('/').includes('..'))) {
    throw fail('accepted changed_files are missing or invalid');
  }
  // A rework delivery starts at the source D commit recorded by the runtime
  // anchor. Its changed_files describe that increment, while the approved
  // target branch still contains the earlier delivery rounds.
  const deliveryAnchor = deliveryAnchorForRepo(input.state.runtime, input.finalD.id, target.repoDir, samePath);
  const anchorBaseSha = deliveryAnchor?.taskId === input.finalD.id
    && deliveryAnchor.chainId === input.chainId
    ? deliveryAnchor.baseSha.trim()
    : '';
  if (!targetRemoteCommit && !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(anchorBaseSha)) {
    throw fail('delivery baseline anchor is missing; restore the delivery anchor before retrying');
  }
  const base = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(anchorBaseSha)
    ? await probeGit(binding.workdir, ['rev-parse', '--verify', '--quiet', `${anchorBaseSha}^{commit}`])
    : await probeGit(binding.workdir, ['merge-base', headSha, targetRemoteCommit!]);
  const changed = base.classification === 'ok'
    ? await probeGit(binding.workdir, ['diff', '--name-only', '--no-renames', `${base.stdout.trim()}...${headSha}`])
    : base;
  if (changed.classification !== 'ok') {
    throw fail(`Git probe ${changed.classification}: ${changed.stderr || changed.stdout}`);
  }
  const observed = changed.stdout.split(/\r?\n/).map(value => value.trim()).filter(Boolean).sort();
  const expected = [...new Set(changedFiles)].sort();
  const changeSetExact = verifiedNoCode ? sourceLikeChangedFiles(observed).length === 0
    : observed.length === expected.length && observed.every((path, index) => path === expected[index]);
  if (!changeSetExact) throw fail('accepted changed_files do not match the exact feature change set');

  let remoteFeatureRef: string | null = null;
  let remoteCommit: string | null = null;
  let remoteFeatureExact: boolean | null = null;
  if (requiredPush) {
    remoteFeatureRef = `refs/heads/${branch}`;
    const remote = await probeGit(target.repoDir, ['ls-remote', '--heads', 'origin', remoteFeatureRef]);
    if (remote.classification !== 'ok') {
      throw fail(`Git probe ${remote.classification}: ${remote.stderr || remote.stdout}`);
    }
    remoteCommit = exactRemoteRef(remote.stdout, remoteFeatureRef);
    remoteFeatureExact = remoteCommit === resolvedCommit;
    if (!remoteFeatureExact) throw fail('required push did not publish the exact accepted commit to the configured remote feature ref');
  }
  return {
    delivery: valid.value,
    resolvedCommit,
    headSha,
    branchMatchesHead: currentBranch.stdout.trim() === delivery.branch,
    commitInHead: headExact,
    targetRepo: target.repoDir,
    targetBranch: mergeTarget,
    featureBranch: semantics.explicit ? targetBranch : branch,
    targetRepoBound: true,
    featureBranchVerified: true,
    headExact,
    changeSetExact,
    remoteFeatureRef,
    remoteCommit,
    remoteFeatureExact,
    chainBound: input.finalD.chainId === input.chainId && chain?.id === input.chainId,
    remoteContainsCommit: remoteFeatureExact,
  };
}

// Each role installation gets a coordinator. Serialize writers by board and task,
// while allowing independent boards to reuse task IDs without sharing state.
const publicationQueues = new WeakMap<ContractPublicationDependencies['kanban'], Map<string, Promise<unknown>>>();

export class ContractPublicationService {
  private readonly queues: Map<string, Promise<unknown>>;
  private readonly deps: ContractPublicationDependencies;

  constructor(deps: ContractPublicationDependencies) {
    this.deps = deps;
    this.queues = publicationQueues.get(deps.kanban) ?? new Map<string, Promise<unknown>>();
    publicationQueues.set(deps.kanban, this.queues);
  }

  async verifyForCompletion(taskId: string, read: PublicationWriter['read']): Promise<void> {
    return this.serialized(taskId, () => this.verifyOrRecover(taskId, read));
  }

  private async verifyOrRecover(taskId: string, read: PublicationWriter['read']): Promise<void> {
    const state = await this.deps.kanban.snapshot();
    const task = state.tasks.get(taskId);
    const pending = pendingPlanPublication(state, taskId);
    if (task && pending) {
      requireRunningW(task, state);
      const path = this.deps.mode === 'local' ? localPagePath(task, pending.contentDigest)
        : remotePagePath(this.deps.pagePrefix ?? 'projects/', state, task, pending.contentDigest);
      if (path !== pending.pagePath || pending.requestId !== `publication:${taskId}:w2:${pending.contentDigest}`
        || publicationPhase(state, task) !== 'w2') throw fail('publication checkpoint identity changed');
      const page = await read(path);
      if (page.path !== path || !publicationBodyDigests(page.rawMd).includes(pending.contentDigest)) {
        throw fail('publication readback mismatched; restore the original page before completing without content');
      }
      await this.verifyReadbackSources(taskId, page.rawMd, pending);
      const result: ArtifactRef = { path, sha256: pending.contentDigest, mediaType: 'text/markdown', complete: true };
      if (pending.step !== 'verified') {
        await this.deps.kanban.appendContractEvent({
          type: 'contract/publication-checkpoint', chainId: task.chainId,
          publication: { ...pending, step: 'verified', result },
        }, taskId);
      }
      await this.deps.kanban.appendContractEvent({
        type: 'contract/publication-recorded', chainId: task.chainId,
        publication: { taskId, phase: 'w2', pagePath: path, contentDigest: pending.contentDigest,
          sourceRefs: pending.sourceRefs, result },
      }, taskId);
      return;
    }
    const record = state.contracts?.publications.get(taskId);
    if (!task || !record || record.taskId !== taskId || !record.result.complete
      || record.result.path !== record.pagePath || record.result.sha256 !== record.contentDigest) throw fail('publication receipt unavailable');
    requireRunningW(task, state);
    const page = await read(record.pagePath);
    if (page.path !== record.pagePath || !publicationBodyDigests(page.rawMd).includes(record.contentDigest)) {
      throw fail('publication readback is unknown or mismatched');
    }
    await this.verifyReadbackSources(taskId, page.rawMd, record);
  }

  // Reading the page can outlive the approval or the accepted delivery.
  private async verifyReadbackSources(taskId: string, content: string, record: Pick<PublicationRecord, 'phase' | 'sourceRefs'>): Promise<void> {
    const context = await resolveTrustedPublicationContext({
      state: await this.deps.kanban.snapshot(), taskId, content, mode: this.deps.mode,
      artifacts: this.deps.artifacts, pagePrefix: this.deps.pagePrefix,
      readGitEvidence: this.deps.readGitEvidence, verifyRunInputs: this.deps.verifyRunInputs,
    });
    if (context.phase !== record.phase || !sameRefs(record.sourceRefs, context.sourceRefs)) throw fail('publication sources changed');
  }

  publishForTask(taskId: string, content: string, writer: PublicationWriter): Promise<PublicationResult> {
    return this.serialized(taskId, () => this.publishOnce(taskId, content, writer));
  }

  private serialized<Result>(taskId: string, work: () => Promise<Result>): Promise<Result> {
    const previous = this.queues.get(taskId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(work);
    this.queues.set(taskId, current);
    return current.finally(() => {
      if (this.queues.get(taskId) === current) this.queues.delete(taskId);
    });
  }

  private async publishOnce(taskId: string, content: string, writer: PublicationWriter): Promise<PublicationResult> {
    const state = await this.deps.kanban.snapshot();
    if (this.deps.mode === 'remote') {
      publicationKbUrl('remote', writer.baseUrl ?? '', 'projects/placeholder.md');
    }
    // 清单页链接随正文一起落盘：回执摘要必须覆盖最终正文，
    // 否则发布后再补链接会改写已盖章的页面，收尾审计将无法自证。
    const task = state.tasks.get(taskId);
    const active = task && state.contracts?.active.get(task.chainId);
    if (task && active?.planRef && publicationPhase(state, task) === 'w3') {
      const source = selectFinalDParent(state, task.chainId, task.parents);
      const evidence = source.ok ? selectCurrentReviewEvidence(state, task.chainId, source.finalD.id, active.policyRef, active.planRef) : null;
      const notices = [...new Set((evidence?.assessments ?? []).map(scopeNotice).filter(Boolean))];
      if (notices.length) {
        const block = '\n\n## 验收范围外的失败（系统记录）\n\n' + notices.map(value => '- ' + value).join('\n') + '\n';
        if (!content.includes(block)) content = content.trimEnd() + block;
      }
    }
    content = this.withChecklistBackLink(state, taskId, content);
    let context = await resolveTrustedPublicationContext({
      state,
      taskId,
      content,
      mode: this.deps.mode,
      pagePrefix: this.deps.pagePrefix,
      artifacts: this.deps.artifacts,
      readGitEvidence: this.deps.readGitEvidence,
      verifyRunInputs: this.deps.verifyRunInputs,
    });
    if (context.phase === 'w2') {
      const prior = state.contracts?.publications.get(taskId);
      // 幂等判据：同一正文摘要与同一来源集已发布过（或已登记待发布）就不再重写页面。
      const priorRequest = `publication:${taskId}:w2:${context.contentDigest}`;
      const priorPending = state.contracts?.pendingPublications.get(priorRequest);
      const alreadyPublished = (prior?.phase === 'w2' && prior.contentDigest === context.contentDigest
        && sameRefs(prior.sourceRefs, context.sourceRefs))
        || (priorPending?.phase === 'w2' && priorPending.taskId === taskId
          && sameRefs(priorPending.sourceRefs, context.sourceRefs));
      if (!alreadyPublished) {
        const resolved = state.contracts ? resolveContract(state.contracts, context.task.chainId) : null;
        if (!resolved?.ok || !resolved.value.plan) throw fail('active adopted plan is unavailable');
        const plan = resolved.value.plan;
        const body = JSON.stringify(plan.body, null, 2).split('\n').map(line => `    ${line}`).join('\n');
        content += `\n\n## 已采纳结构化计划（系统快照）\n\n- plan: ${plan.ref.id}@${plan.ref.revision}\n- digest: ${plan.ref.digest}\n\n${body}\n`;
        context = await resolveTrustedPublicationContext({
          state, taskId, content, mode: this.deps.mode, pagePrefix: this.deps.pagePrefix,
          artifacts: this.deps.artifacts, readGitEvidence: this.deps.readGitEvidence,
        });
      }
    }
    {
      const expectedRequest = `publication:${taskId}:${context.phase}:${context.contentDigest}`;
      const otherPending = [...(state.contracts?.pendingPublications.values() ?? [])].find(pending =>
        pending.taskId === taskId && pending.phase === context.phase && pending.requestId !== expectedRequest);
      if (otherPending) {
        if (writer.requireExactRequest) throw fail('a different publication is pending; reconcile the original request');
        // 同一阶段的在途发布若来源不同，就是一次真正的冲突发布，必须停下让用户核对；
        // 来源相同则说明是同一次发布的重试，可以按已落库的检查点恢复。
        if (!sameRefs(otherPending.sourceRefs, context.sourceRefs)) {
          throw fail('pending publication sources do not match the current task contract');
        }
        // 已写入的发布页带有系统补充的持久内容。重试只带原始笔记时摘要会不同，
        // 不能据此判定为冲突发布：只要先前检查点确实写过且页面仍可读，就恢复那次发布，
        // 而不是再写一次。
        const page = await this.observeOriginal(writer, otherPending.pagePath);
        const writtenEvent = [...state.events].reverse().find(event =>
          event.taskId === taskId && event.kind === 'contract/publication-checkpoint'
          && isRecord(event.payload)
          && isRecord(event.payload['publication'])
          && event.payload['publication']['requestId'] === otherPending.requestId
          && event.payload['publication']['step'] === 'written');
        const writtenPublication = writtenEvent && isRecord(writtenEvent.payload)
          && isRecord(writtenEvent.payload['publication'])
          ? writtenEvent.payload['publication'] as unknown as PendingPublicationRecord
          : null;
        const durableResult = writtenPublication?.result?.complete === true
          && writtenPublication.result.path === writtenPublication.pagePath
          && writtenPublication.result.sha256 === writtenPublication.contentDigest
          ? writtenPublication.result
          : null;
        // 回读正文允许最多一个末尾换行差异，与写入侧的容忍规则一致。
        const exactDigestMatch = page.kind === 'matching'
          && sha256Utf8(page.rawMd) === durableResult?.sha256;
        const oneTrailingNewlineDigestMatch = page.kind === 'matching'
          && page.rawMd.endsWith('\n')
          && sha256Utf8(page.rawMd.slice(0, -1)) === durableResult?.sha256;
        const pageMatchesWrittenDigest = exactDigestMatch || oneTrailingNewlineDigestMatch;
        if (pageMatchesWrittenDigest && durableResult && writtenPublication) {
          await this.verifyReadbackSources(taskId, content, otherPending);
          const verified: PendingPublicationRecord = { ...otherPending, step: 'verified', result: durableResult };
          await this.deps.kanban.appendContractEvent({
            type: 'contract/publication-checkpoint',
            chainId: context.task.chainId,
            publication: verified,
          }, taskId);
          const publication: PublicationRecord = {
            taskId,
            phase: otherPending.phase,
            sourceRefs: otherPending.sourceRefs,
            pagePath: otherPending.pagePath,
            contentDigest: otherPending.contentDigest,
            result: durableResult,
          };
          await this.deps.kanban.appendContractEvent({
            type: 'contract/publication-recorded',
            chainId: context.task.chainId,
            publication,
          }, taskId);
          return {
            pagePath: publication.pagePath,
            kbUrl: publicationKbUrl(this.deps.mode, writer.baseUrl ?? '', publication.pagePath),
            publication,
            replayed: true,
          };
        }
        throw fail(`a different ${context.phase.toUpperCase()} publication is already pending; reconcile the original page before retrying`);
      }
    }
    const existing = state.contracts?.publications.get(taskId);
    if (existing) {
      if (existing.phase !== context.phase
        || existing.pagePath !== context.pagePath
        || existing.contentDigest !== context.contentDigest
        || !sameRefs(existing.sourceRefs, context.sourceRefs)) {
        throw fail('a different publication is already recorded for this task');
      }
      if (writer.requireExactRequest) {
        await this.requireMatchingPage(writer, existing.pagePath, existing.contentDigest);
        await this.verifyReadbackSources(taskId, content, existing);
      }
      return {
        pagePath: existing.pagePath,
        kbUrl: publicationKbUrl(this.deps.mode, writer.baseUrl ?? '', existing.pagePath),
        publication: existing,
        replayed: true,
      };
    }

    const requestId = `publication:${taskId}:${context.phase}:${context.contentDigest}`;
    const requested: PendingPublicationRecord = {
      requestId,
      taskId,
      phase: context.phase,
      sourceRefs: context.sourceRefs,
      pagePath: context.pagePath,
      contentDigest: context.contentDigest,
      step: 'requested',
      result: null,
    };
    let pending = state.contracts?.pendingPublications.get(requestId);
    if (pending && (pending.taskId !== taskId || pending.phase !== context.phase
      || pending.pagePath !== context.pagePath
      || pending.contentDigest !== context.contentDigest
      || !sameRefs(pending.sourceRefs, context.sourceRefs))) {
      throw fail('requestId is bound to different publication content');
    }

    if (!pending) {
      await this.deps.kanban.appendContractEvent({
        type: 'contract/publication-checkpoint',
        chainId: context.task.chainId,
        publication: requested,
      }, taskId);
      pending = requested;
    } else {
      if (pending.step === 'verified') {
        await this.requireMatchingPage(writer, pending.pagePath, pending.contentDigest);
        await this.verifyReadbackSources(taskId, content, pending);
        const publication: PublicationRecord = {
          taskId,
          phase: context.phase,
          sourceRefs: context.sourceRefs,
          pagePath: context.pagePath,
          contentDigest: context.contentDigest,
          result: pending.result!,
        };
        await this.deps.kanban.appendContractEvent({
          type: 'contract/publication-recorded',
          chainId: context.task.chainId,
          publication,
        }, taskId);
        return {
          pagePath: context.pagePath,
          kbUrl: publicationKbUrl(this.deps.mode, writer.baseUrl ?? '', context.pagePath),
          publication,
          replayed: true,
        };
      }
      let observed: Awaited<ReturnType<ContractPublicationService['observeOriginal']>> | null = null;
      // 不确定的在途发布以页面为准：重试可能带着不同的交接渲染（例如完整的 W2 笔记正文），
      // 不能要求它复现写入时的摘要。先看已落库的 written 检查点与页面是否一致。
      if (pending.step === 'uncertain') {
        const writtenPublication = writtenPublicationOf(state, taskId, pending.requestId);
        observed = await this.observeOriginal(writer, pending.pagePath);
        const pageMatchesWritten = writtenPublication !== null
          && observed.kind === 'matching'
          && (sha256Utf8(observed.rawMd) === writtenPublication.contentDigest
            || (observed.rawMd.endsWith('\n')
              && sha256Utf8(observed.rawMd.slice(0, -1)) === writtenPublication.contentDigest));
        if (pageMatchesWritten && writtenPublication) {
          await this.verifyReadbackSources(taskId, content, pending);
          const verified: PendingPublicationRecord = { ...pending, step: 'verified', result: writtenPublication.result };
          await this.deps.kanban.appendContractEvent({
            type: 'contract/publication-checkpoint',
            chainId: context.task.chainId,
            publication: verified,
          }, taskId);
          const publication: PublicationRecord = {
            taskId,
            phase: pending.phase,
            sourceRefs: pending.sourceRefs,
            pagePath: pending.pagePath,
            contentDigest: pending.contentDigest,
            result: writtenPublication.result!,
          };
          await this.deps.kanban.appendContractEvent({
            type: 'contract/publication-recorded',
            chainId: context.task.chainId,
            publication,
          }, taskId);
          return {
            pagePath: publication.pagePath,
            kbUrl: publicationKbUrl(this.deps.mode, writer.baseUrl ?? '', publication.pagePath),
            publication,
            replayed: true,
          };
        }
      }
      observed ??= await this.observeOriginal(writer, context.pagePath);
      if (observed.kind === 'read-failed') {
        await this.markUncertain(context.task.chainId, taskId, pending,
          'publication read result is unknown; retry must inspect the fixed page before writing', observed.detail);
        throw fail('pending publication is uncertain; read the original page before retrying');
      }
      if (observed.kind === 'mismatch') {
        await this.markUncertain(context.task.chainId, taskId, pending,
          'existing publication did not match; no repeated write was attempted', observed.rawMd);
        throw fail('pending publication is uncertain; read the original page before retrying');
      }
      if (observed.kind === 'matching'
        && (observed.rawMd === content || samePublicationBody(content, observed.rawMd))) {
        const observedReceipt: ArtifactRef = {
          path: context.pagePath,
          sha256: context.contentDigest,
          mediaType: 'text/markdown',
          complete: true,
        };
        if (pending.step === 'requested') {
          await this.deps.kanban.appendContractEvent({
            type: 'contract/publication-checkpoint',
            chainId: context.task.chainId,
            publication: { ...pending, step: 'written', result: observedReceipt },
          }, taskId);
          pending = { ...pending, step: 'written', result: observedReceipt };
        } else if (pending.step === 'uncertain') {
          pending = { ...pending, result: observedReceipt };
        }
      } else if (observed.kind === 'matching') {
        if (pending.step !== 'uncertain') {
          await this.markUncertain(context.task.chainId, taskId, pending,
            'existing publication did not match; no repeated write was attempted', observed.rawMd);
        }
        throw fail('pending publication is uncertain; read the original page before retrying');
      } else if (pending.step === 'written') {
        await this.markUncertain(context.task.chainId, taskId, pending,
          'written checkpoint page is missing; no repeated write was attempted', null);
        throw fail('pending publication is uncertain; read the original page before retrying');
      }
    }

    if (!pending.result) {
      let writeResult: { path: string };
      try {
        writeResult = await writer.write(context.pagePath, content);
      } catch (error) {
        await this.deps.kanban.appendContractEvent({
          type: 'contract/publication-checkpoint',
          chainId: context.task.chainId,
          publication: {
            ...pending,
            step: 'uncertain',
            result: diagnosticArtifact(
              context.pagePath,
              context.contentDigest,
              'publication write result is unknown',
              String(error),
            ),
          },
        }, taskId);
        throw error;
      }
      if (writeResult.path !== context.pagePath) {
        const abnormalReceipt: ArtifactRef = {
          path: writeResult.path,
          sha256: context.contentDigest,
          mediaType: 'text/markdown',
          complete: false,
        };
        await this.deps.kanban.appendContractEvent({
          type: 'contract/publication-checkpoint',
          chainId: context.task.chainId,
          publication: {
            ...pending,
            step: 'uncertain',
            result: abnormalReceipt,
          },
        }, taskId);
        throw fail('publication writer returned a different page path');
      }
      const receipt: ArtifactRef = {
        path: context.pagePath,
        sha256: context.contentDigest,
        mediaType: 'text/markdown',
        complete: true,
      };
      try {
        await this.deps.kanban.appendContractEvent({
          type: 'contract/publication-checkpoint',
          chainId: context.task.chainId,
          publication: { ...pending, step: 'written', result: receipt },
        }, taskId);
      } catch (error) {
        await this.deps.kanban.appendContractEvent({
          type: 'contract/publication-checkpoint',
          chainId: context.task.chainId,
          publication: {
            ...pending,
            step: 'uncertain',
            result: diagnosticArtifact(
              context.pagePath,
              context.contentDigest,
              'publication write succeeded but written receipt was not durably recorded',
              redactGitError(error),
            ),
          },
        }, taskId);
        throw fail('publication written receipt was lost; fixed page must be read before retry');
      }
      pending = { ...pending, step: 'written', result: receipt };
    }

    const readback = await this.observeOriginal(writer, context.pagePath);
    if (readback.kind !== 'matching' || !publicationBodyDigests(readback.rawMd).includes(context.contentDigest)) {
      await this.markUncertain(context.task.chainId, taskId, pending,
        'publication readback did not match',
        readback.kind === 'mismatch' || readback.kind === 'matching' ? readback.rawMd : readback.kind === 'read-failed' ? readback.detail : null);
      throw fail('publication readback is unknown or mismatched');
    }

    await this.verifyReadbackSources(taskId, readback.rawMd, pending);
    const verified: PendingPublicationRecord = { ...pending, step: 'verified' };
    await this.deps.kanban.appendContractEvent({
      type: 'contract/publication-checkpoint',
      chainId: context.task.chainId,
      publication: verified,
    }, taskId);
    const publication: PublicationRecord = {
      taskId,
      phase: context.phase,
      sourceRefs: context.sourceRefs,
      pagePath: context.pagePath,
      contentDigest: context.contentDigest,
      result: verified.result!,
    };
    await this.deps.kanban.appendContractEvent({
      type: 'contract/publication-recorded',
      chainId: context.task.chainId,
      publication,
    }, taskId);
    return {
      pagePath: context.pagePath,
      kbUrl: publicationKbUrl(this.deps.mode, writer.baseUrl ?? '', context.pagePath),
      publication,
      replayed: false,
    };
  }

  /** 把清单页链接写进待发布正文（V2 的 W:kb 任务）。其它任务原样返回。 */
  private withChecklistBackLink(state: BoardState, taskId: string, content: string): string {
    const task = state.tasks.get(taskId);
    if (!task || task.assignee !== 'w' || task.mode !== 'kb') return content;
    if (state.chains.get(task.chainId)?.executionContractVersion !== 2) return content;
    const checklistPath = resolveChecklistLinkPath(state, task, this.deps.pagePrefix ?? 'projects/');
    if (!checklistPath) return content;
    return withChecklistBackLink(content, checklistPath);
  }

  private async markUncertain(
    chainId: string,
    taskId: string,
    pending: PendingPublicationRecord,
    detail: string,
    observed: string | null,
  ): Promise<void> {
    if (pending.step === 'uncertain') return;
    await this.deps.kanban.appendContractEvent({
      type: 'contract/publication-checkpoint',
      chainId,
      publication: {
        ...pending,
        step: 'uncertain',
        result: diagnosticArtifact(pending.pagePath, pending.contentDigest, detail, observed),
      },
    }, taskId);
  }

  private async requireMatchingPage(writer: PublicationWriter, path: string, digest: string): Promise<void> {
    const observed = await this.observeOriginal(writer, path);
    if (observed.kind !== 'matching' || !publicationBodyDigests(observed.rawMd).includes(digest)) {
      throw fail('publication readback is unknown or mismatched');
    }
  }

  private async observeOriginal(writer: PublicationWriter, pagePath: string): Promise<
    | { kind: 'matching'; rawMd: string }
    | { kind: 'missing' }
    | { kind: 'mismatch'; rawMd: string }
    | { kind: 'read-failed'; detail: string }
  > {
    try {
      const page = await writer.read(pagePath);
      if (page.path !== pagePath) return { kind: 'mismatch', rawMd: `unexpected path: ${page.path}` };
      return { kind: 'matching', rawMd: page.rawMd };
    } catch (error) {
      if (error instanceof LocalKbPageNotFoundError && error.pagePath === pagePath) {
        return { kind: 'missing' };
      }
      if (error instanceof WikiError && error.code === 'kb-unreachable' && error.status === 404) {
        return { kind: 'missing' };
      }
      return { kind: 'read-failed', detail: redactGitError(error) };
    }
  }
}
